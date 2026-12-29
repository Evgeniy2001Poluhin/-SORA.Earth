from io import BytesIO
from types import SimpleNamespace

import pytest
from pypdf import PdfReader
from app.services.evaluation_comparison import comparison_evidence
from app.services.evaluation_report import render_saved_comparison, render_saved_evaluation


def test_report_keeps_zeroes_and_does_not_invent_missing_values():
    row = SimpleNamespace(id=42,saved_at_utc=None,created_at=None,name="Zero budget",budget=0,
        co2_reduction=None,social_impact=0,duration_months=0,region=None,
        total_score=0,environment_score=0,social_score=0,economic_score=0,
        risk_level=None,success_probability=0,recommendation=None)
    document=render_saved_evaluation(row)
    assert document.startswith(b"%PDF")
    text="\n".join(page.extract_text() for page in PdfReader(BytesIO(document)).pages)
    assert "Budget (USD): 0" in text
    assert "Success probability (%): 0" in text
    assert "Risk: Not recorded" in text
    assert "CO2 reduction (t/year): Not recorded" in text
    assert "Prediction: Success" not in text


def test_long_unicode_input_is_rendered_as_data_across_pages():
    row = SimpleNamespace(id=7,saved_at_utc=None,created_at="2026-10-29",name="Солнечный проект Ω / <script>",budget=10,
        co2_reduction=10,social_impact=7,duration_months=24,region="Europe",
        total_score=60,environment_score=60,social_score=60,economic_score=60,
        risk_level="Medium",success_probability=50,recommendation="Stored recommendation. "*500)
    reader=PdfReader(BytesIO(render_saved_evaluation(row)))
    assert row.name in "\n".join(page.extract_text() for page in reader.pages)
    assert len(reader.pages)>1
    assert "Stored recommendation." in "\n".join(page.extract_text() for page in reader.pages)


def _example_record(value):
    return SimpleNamespace(
        id=1, name="Original", saved_at_utc=None, created_at=None, budget=1000,
        co2_reduction=10, social_impact=7, duration_months=12, region="Europe",
        total_score=60, environment_score=60, social_score=60, economic_score=60,
        risk_level="Medium", success_probability=value, recommendation=None,
        calculation_provenance={},
    )


@pytest.mark.parametrize("weights, expected", [
    ({"economic": 0.25, "social": 0.75, "environment": 0},
     "Environment 0 · Social 0.75 · Economic 0.25"),
    ({"environment": 0.125, "economic": None},
     "Environment 0.125 · Social Not recorded · Economic Not recorded"),
    ({"environment": True, "social": "private-marker", "economic": float("inf")},
     "Environment Invalid weight · Social Invalid weight · Economic Invalid weight"),
    (None, "Not recorded"),
])
def test_saved_pdf_prints_recorded_weights_without_filling_gaps(weights, expected):
    row = _example_record(60)
    row.calculation_provenance = {
        "schema_version": 1,
        "methodology": {"id": "test-version", "weights": weights},
    }
    pages = PdfReader(BytesIO(render_saved_evaluation(row))).pages
    text = " ".join(" ".join(page.extract_text() for page in pages).split())
    assert f"ESG weights: {expected}" in text
    assert "private-marker" not in text
    assert "Environment 0.4" not in text
    assert "Total ESG score: 60" in text


@pytest.mark.parametrize("reverse", [False, True])
def test_repeated_values_keep_their_sources_without_choosing_a_submitted_value(reverse):
    row = _example_record(0)
    inputs = [dict(name="co2_per_capita", value=v) for v in (0, 19)]
    references = [dict(name="hdi", value=0.6, source="Archive A", period=2023),
                  dict(name="hdi", value=0.8, source="Archive B", period=2024)]
    if reverse:
        inputs.reverse()
        references.reverse()
    row.calculation_provenance = {
        "inputs": inputs,
        "calculation_values": [
            dict(name="co2_per_capita", value=7.5, source="SORA.Earth methodology default"),
            *references,
        ],
    }
    reader = PdfReader(BytesIO(render_saved_evaluation(row)))
    text = " ".join(" ".join(page.extract_text() for page in reader.pages).split())
    assert "Default applied (submitted:" not in text
    assert "Default applied (multiple submitted entries)" in text
    assert "Repeated input names. Check all entries for co2_per_capita." in text
    assert "Repeated calculation names. Check all entries for hdi." in text
    assert "co2_per_capita: 0" in text and "co2_per_capita: 19" in text
    assert "hdi: 0.6; Archive A; 2023" in text and "hdi: 0.8; Archive B; 2024" in text


@pytest.mark.parametrize("conflicts", [(), ("original",), ("variant",), ("original", "variant")])
def test_risk_conflicts_are_visible_in_the_brief_even_with_other_review_points(conflicts):
    original, variant = _example_record(60), _example_record(65)
    variant.id, variant.name = 2, "Variant"
    # Several method changes already fill the three visible lines in the brief.
    for row, weights in ((original, [0.4, 0.3, 0.3]), (variant, [0.5, 0.4, 0.1])):
        row.calculation_provenance = {
            "schema_version": 1,
            "methodology": {
                "id": "test", "calculation_kind": "project",
                "weights": dict(zip(("environment", "social", "economic"), weights)),
            },
        }
    before = comparison_evidence(original, variant)
    assert len(before.review_points) > 3
    original.risk_advice_conflict = "original" in conflicts
    variant.risk_advice_conflict = "variant" in conflicts
    after = comparison_evidence(original, variant)
    assert after.scores == before.scores
    assert after.method_status == before.method_status == "different"
    messages = [f"Review the {side}. Stored risk and recommendation disagree." for side in conflicts]
    assert after.review_points == messages + before.review_points
    pages = PdfReader(BytesIO(render_saved_comparison(original, variant))).pages
    assert len(pages) == 1
    text = " ".join(pages[0].extract_text().split())
    assert text.count("Stored risk and recommendation disagree.") == len(messages)
    for message in messages:
        assert message in text
    assert "See the saved comparison for all checks." in text


@pytest.mark.parametrize("status, identity, source", [
    ("not_applicable", "seed:wrong", "unknown"),
    ("confirmed", "formula:macro", "unknown"),
    ("unknown", "formula:macro", "unknown"),
    ("confirmed", " unknown ", "unknown"),
    ("confirmed", "UNKNOWN", "unknown"),
    ("not_applicable", None, "formula"),
    ("not_applicable", "formula:macro", "formula"),
    ("confirmed", "seed:verified", "model"),
])
def test_snapshot_model_identity_requires_consistent_status_in_both_pdfs(status, identity, source):
    original, variant = _example_record(0), _example_record(60)
    original.calculation_provenance = {"schema_version": 1, "model": {"status": status, "identity": identity}}
    variant.calculation_provenance = {"schema_version": 1, "model": {"status": "not_applicable", "identity": None}}
    variant.id, variant.name = 2, "Variant"
    single = " ".join(PdfReader(BytesIO(render_saved_evaluation(original))).pages[0].extract_text().split())
    comparison = " ".join(PdfReader(BytesIO(render_saved_comparison(original, variant))).pages[0].extract_text().split())
    assert "unvalidated" in single and "unvalidated" in comparison
    if source == "unknown":
        assert "Not recorded for this calculation" in single
        assert "Formula-based success probability" not in single
        assert "Model identity unavailable" in comparison
        assert "A shared model identity could not be verified." in comparison
        assert "The probability sources differ" not in comparison
        assert "formula:macro" not in single + comparison
        assert "seed:wrong" not in single + comparison
    elif source == "formula":
        assert "Not used (formula-based probability)" in single
        assert comparison.count("Formula-based estimate") == 2
        assert "The probability sources differ" not in comparison
        assert "A shared model identity" not in comparison
    else:
        assert "Bundled seed model: seed:verified" in single
        assert "seed:verified" in comparison
        assert "The probability sources differ" in comparison


@pytest.mark.parametrize("comparison", [False, True])
@pytest.mark.parametrize("value, expected", [
    (-0.01, "Invalid probability"), (100.01, "Invalid probability"),
    ("70", "Invalid probability"), (False, "Invalid probability"),
    (float("nan"), "Invalid probability"), (None, "Not recorded"),
    (0, "0"), (100, "100"), (51.25, "51.25"),
])
def test_both_pdfs_validate_probability_before_formatting(value, expected, comparison):
    original = _example_record(value)
    if not comparison:
        saved = PdfReader(BytesIO(render_saved_evaluation(original))).pages[0].extract_text()
        assert f"Success probability (%): {expected}" in saved.splitlines()
        assert "Total ESG score: 60" in saved
        return

    variant = SimpleNamespace(**{**vars(original), "id": 2, "name": "Variant", "success_probability": 68})
    pages = PdfReader(BytesIO(render_saved_comparison(original, variant))).pages
    assert len(pages) == 1
    text = " ".join(pages[0].extract_text().split())
    first = expected + " %" if expected[0].isdigit() else expected
    assert f"Success probability {first} 68 %" in text


@pytest.mark.parametrize("value, cell, change", [
    (100.001, "Invalid score", None), (-0.01, "Invalid score", None),
    ("70", "Invalid score", None), (False, "Invalid score", None),
    (float("inf"), "Invalid score", None), (None, "Not recorded", None),
    (0, "0.00", "-60.00"), (100, "100.00", "+40.00"),
])
def test_scores_checked_before_rounding_in_both_pdfs_and_decision(value, cell, change):
    original, variant = _example_record(0), _example_record(60)
    original.calculation_provenance = variant.calculation_provenance = {
        "schema_version": 1,
        "methodology": {
            "id": "sora-esg-project-v1", "calculation_kind": "project_formula_with_experimental_model",
            "weights": {"environment": 0.4, "social": 0.3, "economic": 0.3},
        },
    }
    variant.id, variant.total_score, variant.social_score = 2, value, value
    evidence = comparison_evidence(original, variant)
    assert evidence.method_status == "matching"
    for score in (evidence.scores[0], evidence.scores[2]):
        assert score.variant == cell
        assert score.change == change
    assert evidence.scores[1].change == "0.00"

    single = PdfReader(BytesIO(render_saved_evaluation(variant))).pages[0].extract_text()
    expected = str(value) if change is not None else cell
    assert f"Total ESG score: {expected}" in single.splitlines()
    assert f"Social score: {expected}" in single.splitlines()
    brief = PdfReader(BytesIO(render_saved_comparison(original, variant))).pages
    assert len(brief) == 1
    text = " ".join(brief[0].extract_text().split())
    assert f"Total ESG index: 60.00 to {cell}" in text
    assert f"Social 60.00 {cell} {change or '—'}" in text
    if change is None:
        assert "Change:" not in text
    else:
        assert f"Change: {change} points" in text


@pytest.mark.parametrize("version, comparable", [(1, True), (True, False), ("1", False), (None, False)])
def test_snapshot_version_must_support_score_comparison_in_summary_and_pdf(version, comparable):
    original, variant = _example_record(60), _example_record(65)
    variant.id, variant.name, variant.total_score = 2, "Variant", 65
    method = {
        "id": "sora-esg-project-v1", "calculation_kind": "project_formula_with_experimental_model",
        "weights": {"environment": 0.4, "social": 0.3, "economic": 0.3},
    }
    original.calculation_provenance = {"schema_version": 1, "methodology": method}
    variant.calculation_provenance = {"schema_version": version, "methodology": method}
    evidence = comparison_evidence(original, variant)
    pages = PdfReader(BytesIO(render_saved_comparison(original, variant))).pages
    assert len(pages) == 1
    text = " ".join(pages[0].extract_text().split())
    assert "Total ESG index: 60.00 to 65.00" in text
    if comparable:
        assert evidence.method_status == "matching"
        assert evidence.scores[0].change == "+5.00"
        assert "Change: +5.00 points" in text
    else:
        assert evidence.method_status == "unavailable"
        assert all(cell.change is None for cell in evidence.scores)
        assert "Score changes are withheld" in text
        assert "+5.00" not in text


def _macro_record(submitted, applied, source):
    row = _example_record(60)
    unit = "tCO2e/person/year"
    row.calculation_provenance = {
        "schema_version": 1,
        "methodology": {
            "id": "sora-esg-macro-v1", "calculation_kind": "macro_formula",
            "weights": {"environment": 0.4, "social": 0.3, "economic": 0.3},
        },
        "inputs": [dict(name="co2_per_capita", value=submitted, unit=unit)],
        "calculation_values": [
            dict(name="co2_per_capita", value=applied, source=source, unit=unit, status="known"),
        ],
    }
    return row


@pytest.mark.parametrize("version, submitted, expected", [
    (1, "0", '"0"'), (1, 0, "0"), (2, "0", "0"),
])
def test_macro_input_type_in_individual_pdf(version, submitted, expected):
    row = _macro_record(submitted, 0 if submitted else 7.5,
                        "request" if submitted else "SORA.Earth methodology default")
    snapshot = row.calculation_provenance
    snapshot["schema_version"] = version
    snapshot["inputs"].append(dict(name="category", value="Solar Energy"))
    pages = PdfReader(BytesIO(render_saved_evaluation(row))).pages
    text = " ".join(" ".join(page.extract_text() for page in pages).split())
    inputs, used = text.split("Values used in the calculation")
    assert f"co2_per_capita: {expected} tCO2e/person/year" in inputs
    assert "category: Solar Energy" in inputs
    assert "co2_per_capita: " + ("0" if submitted else "7.5") + " tCO2e/person/year" in used
    assert snapshot["inputs"][0]["value"] == submitted


def test_macro_zero_comparison_preserves_input_type_and_explains_the_applied_pair():
    a = _macro_record(0, 7.5, "SORA.Earth methodology default")
    b = _macro_record("0", 0, "request")
    b.id = 2
    evidence = comparison_evidence(a, b)
    assert [(item.original, item.variant) for item in evidence.changes] == [
        ("0 tCO2e/person/year", '"0" tCO2e/person/year'),
    ]
    assert not evidence.reference_changes
    expected = "CO₂ per capita used 7.5 tCO2e/person/year (default) then 0 tCO2e/person/year (submitted)."
    assert evidence.review_points[0] == expected
    pages = PdfReader(BytesIO(render_saved_comparison(a, b))).pages
    assert len(pages) == 1
    text = " ".join(pages[0].extract_text().split())
    assert 'CO₂ per capita 0 tCO2e/person/year "0" tCO2e/person/year' in text
    assert expected in text
    assert b.calculation_provenance["inputs"][0]["value"] == "0"


def test_identical_effective_macro_value_can_come_from_different_sources():
    a = _macro_record(7.5, 7.5, "request")
    b = _macro_record(0, 7.5, "SORA.Earth methodology default")
    assert comparison_evidence(a, b).review_points[0] == (
        "CO₂ per capita used 7.5 tCO2e/person/year (submitted) then 7.5 tCO2e/person/year (default)."
    )


@pytest.mark.parametrize("case", ["missing", "unknown", "wrong_source", "wrong_unit", "duplicate",
                                   "wrong_method", "invalid", "unchanged"])
def test_no_unsupported_macro_pair(case):
    a = _macro_record(0, 7.5, "SORA.Earth methodology default")
    b = _macro_record("0", 0, "request")
    data = b.calculation_provenance
    value = data["calculation_values"][0]
    if case == "missing":
        data["calculation_values"].clear()
    elif case == "unknown":
        value["status"] = "unknown"
    elif case == "wrong_source":
        value["source"] = "Archive"
    elif case == "wrong_unit":
        value["unit"] = "%"
    elif case == "duplicate":
        data["calculation_values"].append({**value, "name": " co2_per_capita "})
    elif case == "wrong_method":
        for row in (a, b):
            row.calculation_provenance["methodology"]["id"] = "other"
    elif case == "invalid":
        value["value"] = False
    elif case == "unchanged":
        b = _macro_record(0, 7.5, "SORA.Earth methodology default")
    assert not any("per capita used" in p for p in comparison_evidence(a, b).review_points)


def _project_factors(months, duration, env=1.1, social=1.05, economic=1.0, bonus=0.05):
    row = _example_record(60)
    row.duration_months = months
    row.calculation_provenance = {
        "schema_version": 1,
        "methodology": {
            "id": "sora-esg-project-v1", "calculation_kind": "project_formula_with_experimental_model",
            "weights": {"environment": 0.4, "social": 0.3, "economic": 0.3},
        },
        "calculation_values": [
            dict(name="duration_factor", value=duration, unit="multiplier",
                 source="SORA.Earth methodology", status="known"),
            dict(name="regional_factors", value=dict(env_mult=env, soc_mult=social,
                 eco_mult=economic, renewable_bonus=bonus), unit=None,
                 source="SORA.Earth methodology", status="known"),
        ],
    }
    return row


def test_recorded_multipliers_are_distinct_from_inputs_and_reference_changes():
    original = _project_factors(36, 1.0)
    variant = _project_factors(49, 0.9, env=0.9, social=0.95, economic=1.05, bonus=0.02)
    variant.id, variant.total_score = 2, 54
    evidence = comparison_evidence(original, variant)
    assert [row.label for row in evidence.changes] == ["Duration"]
    assert not evidence.reference_changes
    assert evidence.scores[0].change == "-6.00"
    assert evidence.review_points == [
        "Duration multiplier changed from 1 to 0.9.",
        "Regional environment multiplier changed from 1.1 to 0.9.",
        "Regional social multiplier changed from 1.05 to 0.95.",
        "Regional economic multiplier changed from 1 to 1.05.",
    ]
    doc = PdfReader(BytesIO(render_saved_comparison(original, variant, "Confirm inputs")))
    assert len(doc.pages) == 1
    text = " ".join(doc.pages[0].extract_text().split())
    assert "Duration 36 months 49 months" in text
    assert all(point in text for point in evidence.review_points[:3])
    assert "See the saved comparison for all checks." in text
    assert "Confirm inputs" in text and "Probability estimates are unvalidated." in text


def test_saved_factors_are_read_from_evidence_not_inferred_from_duration_or_catalogue():
    original = _project_factors(60, 0.91, env=0)
    variant = _project_factors(60, 0.93, env=0.8)
    evidence = comparison_evidence(original, variant)
    assert not evidence.changes and not evidence.reference_changes
    assert evidence.review_points == [
        "Duration multiplier changed from 0.91 to 0.93.",
        "Regional environment multiplier changed from 0 to 0.8.",
    ]


@pytest.mark.parametrize("case", ["missing", "unknown", "wrong_source", "wrong_unit", "duplicate",
                                   "wrong_method", "invalid", "bonus_only"])
def test_do_not_claim_unsupported_multiplier_changes(case):
    a, b = _project_factors(24, 1), _project_factors(24, 1, bonus=0.08)
    snapshot = b.calculation_provenance
    duration, regional = snapshot["calculation_values"]
    if case != "bonus_only":
        duration["value"] = 0.9
    if case == "missing":
        snapshot["calculation_values"].remove(duration)
    elif case == "unknown":
        duration["status"] = "unknown"
    elif case == "wrong_source":
        duration["source"] = "request"
    elif case == "wrong_unit":
        duration["unit"] = "%"
    elif case == "duplicate":
        snapshot["calculation_values"].append({**duration, "name": " duration_factor "})
    elif case == "wrong_method":
        snapshot["methodology"]["calculation_kind"] = "macro_formula"
    elif case == "invalid":
        duration["value"] = False
        regional["value"].update(env_mult=float("inf"), soc_mult="0.5", eco_mult=None)
    evidence = comparison_evidence(a, b)
    assert not any("multiplier changed" in point for point in evidence.review_points)
    assert not evidence.reference_changes


@pytest.mark.parametrize("case", ["archive", "current", "unknown_method", "unknown_schema"])
def test_regional_bonus_disclosure_is_specific_to_archived_project_v1(case):
    from copy import deepcopy

    row = _project_factors(36, 1, bonus=0)
    snapshot = row.calculation_provenance
    if case == "current":
        del snapshot["calculation_values"][1]["value"]["renewable_bonus"]
    elif case == "unknown_method":
        snapshot["methodology"]["id"] = "another-method"
    elif case == "unknown_schema":
        snapshot["schema_version"] = True
    before = deepcopy(snapshot)
    pages = PdfReader(BytesIO(render_saved_evaluation(row))).pages
    text = " ".join(" ".join(page.extract_text() for page in pages).split())
    assert ("Archived renewable_bonus did not enter the project score." in text) == (case == "archive")
    assert ("'renewable_bonus': 0" in text) == (case != "current")
    assert "'env_mult': 1.1" in text
    assert row.calculation_provenance == before


def test_saved_points_use_the_captured_multiplier_and_leave_the_scores_intact():
    a, b = _project_factors(36, 1), _project_factors(49, 0.9)
    b.id, b.total_score = 2, 54
    text = " ".join(" ".join(page.extract_text() for page in PdfReader(
        BytesIO(render_saved_evaluation(b))).pages).split())
    assert "Environment 21.60, Social 16.20, Economic 16.20" in text
    assert "Total ESG score: 54" in text
    pages = PdfReader(BytesIO(render_saved_comparison(a, b))).pages
    assert len(pages) == 1
    text = " ".join(pages[0].extract_text().split())
    assert "Approx. pts Original · Env 24.00 Social 18.00 Econ 18.00" in text
    assert "Variant · Env 21.60 Social 16.20 Econ 16.20" in text
    assert "Duration factors ×1 and ×0.9." in text
    assert "Check cost effectiveness separately." in text


@pytest.mark.parametrize("case", ["missing", "ambiguous", "source", "weight", "score", "schema", "method"])
def test_no_points_from_unsupported_or_conflicting_snapshots(case):
    a = _project_factors(36, 1)
    p = a.calculation_provenance
    if case == "missing":
        p["calculation_values"] = []
    elif case == "ambiguous":
        p["calculation_values"].append(dict(name=" duration_factor ", value=1))
    elif case == "source":
        p["calculation_values"][0]["source"] = "request"
    elif case == "weight":
        p["methodology"]["weights"]["economic"] = 0.33
    elif case == "score":
        a.total_score = 61
    elif case == "schema":
        p["schema_version"] = True
    else:
        p["methodology"]["id"] = "different"
    text = " ".join(page.extract_text() for page in PdfReader(BytesIO(render_saved_evaluation(a))).pages)
    assert "Approximate points" not in text

@pytest.mark.parametrize("case", ["wrong_factor", "disagree", "unit", "duplicate", "boolean", "missing", "fraction"])
def test_duration_conflicts_hide_only_the_explanation(case):
    a, b = _project_factors(36, 1), _project_factors(49, 0.9)
    b.id, b.total_score = 2, 54
    months = {"name": "duration_months", "unit": "months", "value": 49}
    snapshot = b.calculation_provenance
    snapshot["inputs"] = [months]
    if case == "wrong_factor":
        months["value"] = b.duration_months = 36
    elif case == "disagree":
        months["value"] = 50
    elif case == "unit":
        months["unit"] = "years"
    elif case == "duplicate":
        snapshot["inputs"].append(dict(months, name=" duration_months "))
    elif case == "boolean":
        months["value"] = True
    elif case == "missing":
        b.duration_months, snapshot["inputs"] = None, []
    else:
        months["value"] = b.duration_months = 49.5

    def text(data):
        return " ".join(page.extract_text() for page in PdfReader(BytesIO(data)).pages)

    saved = text(render_saved_evaluation(b))
    assert "Total ESG score: 54" in saved
    assert "Approximate points" not in saved
    assert "Approx. pts" not in text(render_saved_comparison(a, b))

@pytest.mark.parametrize("case", ["missing", "ambiguous", "conflict", "unit", "macro", "changed_method"])
def test_no_physical_claims_for_unsupported_pairs(case):
    a, b = _project_factors(36, 1), _project_factors(36, 1)
    b.budget = 5000
    item = dict(name="co2_reduction", value=10, unit="tCO2e/year")
    p = b.calculation_provenance
    p["inputs"] = [item]
    if case == "missing":
        a.co2_reduction = None
    elif case == "ambiguous":
        p["inputs"].append(dict(item, name=" co2_reduction "))
    elif case == "conflict":
        b.co2_reduction = 12
    elif case == "unit":
        item["unit"] = "kg"
    elif case == "macro":
        for row in (a, b):
            row.calculation_provenance["methodology"].update(
                id="sora-esg-macro-v1", calculation_kind="macro_formula")
    else:
        p["methodology"]["weights"]["economic"] = 0.2
    checks = comparison_evidence(a, b).review_points
    assert not any("Budget changed." in check for check in checks)
