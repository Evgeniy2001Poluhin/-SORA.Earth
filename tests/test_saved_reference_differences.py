"""Saved reference changes are distinct from the project inputs and score deltas."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from io import BytesIO
from types import SimpleNamespace

import pytest
from pypdf import PdfReader

from app import country_benchmarks, external_data
from app.services.evaluation_comparison import comparison_evidence
from app.services.evaluation_report import render_saved_comparison
from tests._auth_tokens import bearer
from tests.test_saved_evaluation_variants import detail, save


def test_comparison_reports_only_saved_reference_metadata_changes(client, make_account, monkeypatch):
    import app.main as main

    monkeypatch.setattr(external_data, "get_country_context", lambda _: None)
    owner = make_account(prefix="reference-diff-owner")
    stranger = make_account(prefix="reference-diff-stranger")
    headers = bearer(owner.username)
    original_id = save(client, owner).json()["evaluation_id"]
    original = detail(client, owner, original_id)

    # Keep the actual value identical. Only change the reference metadata between saves.
    source = country_benchmarks.SOURCES["co2_per_capita"]
    monkeypatch.setitem(source, "series", "TEST.CO2.SECOND")
    monkeypatch.setitem(source, "year", 2023)
    variant_id = save(client, owner, source=original_id).json()["evaluation_id"]
    variant = detail(client, owner, variant_id)
    monkeypatch.setitem(source, "series", "TEST.NEVER.USED")
    monkeypatch.setitem(source, "year", 1999)

    def unexpected_call(*args, **kwargs):
        pytest.fail("A comparison must use its recorded evidence")

    monkeypatch.setattr(main, "calculate_esg", unexpected_call)
    monkeypatch.setattr(external_data, "get_country_context", unexpected_call)
    path = f"/api/v1/history/{variant_id}/comparison"
    opened = client.get(path, headers=headers)
    assert opened.status_code == 200 and opened.headers["cache-control"] == "private, no-store"
    evidence = opened.json()["evidence"]
    assert evidence["changes"] == []
    assert evidence["reference_changes"] == [
        {"label": "CO₂ per capita · Series", "original": "EN.GHG.CO2.PC.CE.AR5", "variant": "TEST.CO2.SECOND"},
        {"label": "CO₂ per capita · Period", "original": "2024", "variant": "2023"},
    ]
    assert evidence["scores"][0]["change"] == "0.00"
    response = client.get(path + ".pdf", headers=headers)
    assert response.status_code == 200 and response.headers["cache-control"] == "private, no-store"
    pages = PdfReader(BytesIO(response.content)).pages
    assert len(pages) == 1
    text = " ".join(pages[0].extract_text().split())
    for change in evidence["reference_changes"]:
        assert " ".join((change["label"], change["original"], change["variant"])) in text
    assert "TEST.NEVER.USED" not in text and "1999" not in text
    assert detail(client, owner, original_id) == original
    assert detail(client, owner, variant_id) == variant
    for url in (path, path + ".pdf"):
        assert client.get(url).status_code == 401
        assert client.get(url, headers=bearer(stranger.username)).status_code == 404


def _assessment():
    values = [dict(name="co2_per_capita", value=0, unit="tCO2e/person/year", source="World Bank",
                   period=2024, series="SAMPLE.A", retrieved_at="2026-09-29", status="known")]
    return SimpleNamespace(
        id=1, name="Test", budget=100000, co2_reduction=150, social_impact=7, duration_months=24,
        total_score=60, environment_score=60, social_score=60, economic_score=60,
        success_probability=None,
        calculation_provenance={"schema_version": 1, "calculation_values": values, "inputs": [],
                                "methodology": {"id": "test", "calculation_kind": "project",
                                                "weights": {"environment": .4, "social": .3, "economic": .3}}},
    )


@pytest.mark.parametrize("field,new,label,before,after", [
    ("series", None, "Series", "SAMPLE.A", "Not recorded"),
    ("period", "2011-2021", "Period", "2024", "2011-2021"),
    ("source", "Regional archive", "Source", "World Bank", "Regional archive"),
    ("retrieved_at", "2026-10-28", "Retrieved", "2026-09-29", "2026-10-28"),
    ("value", None, "Value", "0 tCO2e/person/year", "Not recorded"),
    ("unit", "kg", "Unit", "tCO2e/person/year", "kg"),
])
def test_one_field_can_change_independently(field, new, label, before, after):
    a = _assessment()
    b = deepcopy(a)
    b.calculation_provenance["calculation_values"][0][field] = new
    evidence = comparison_evidence(a, b)
    assert not evidence.changes
    assert [row.model_dump() for row in evidence.reference_changes] == [
        {"label": "CO₂ per capita · " + label, "original": before, "variant": after}
    ]


@pytest.mark.parametrize("only_in", ["original", "variant"])
def test_one_sided_reference_is_a_review_point_without_an_invented_delta(only_in):
    a, b = _assessment(), _assessment()
    for side, row in (("original", a), ("variant", b)):
        values = row.calculation_provenance["calculation_values"]
        if side != only_in:
            values.clear()
        values.append(dict(name="hdi", value=0.8, source="Archive", period=2023))
    evidence = comparison_evidence(a, b)
    point = f"Reference recorded only for the {only_in}: CO₂ per capita."
    assert point in evidence.review_points
    assert not evidence.reference_changes and not evidence.changes
    document = PdfReader(BytesIO(render_saved_comparison(a, b)))
    assert len(document.pages) == 1
    text = " ".join(document.pages[0].extract_text().split())
    assert point in text and "Reference changes" not in text


@pytest.mark.parametrize("side", ["original", "variant"])
@pytest.mark.parametrize("reverse", [False, True])
def test_duplicate_calculation_entries_never_select_a_reference_by_order(side, reverse):
    a, b = _assessment(), _assessment()
    for row, value in ((a, 0), (b, 1)):
        row.calculation_provenance["calculation_values"].append(
            dict(name="hdi", value=value, source="Archive", period=2024)
        )
    duplicate = a if side == "original" else b
    entries = duplicate.calculation_provenance["calculation_values"]
    entries.insert(int(reverse), {**entries[0], "series": "SAMPLE.B", "period": 2022})
    before = deepcopy((a, b))
    evidence = comparison_evidence(a, b)
    warning = f"{side.title()} has repeated calculation entries for CO₂ per capita. Check the source."
    assert warning in evidence.review_points
    assert not any("Reference recorded only" in point for point in evidence.review_points)
    assert [row.model_dump() for row in evidence.reference_changes] == [
        {"label": "Human development index · Value", "original": "0", "variant": "1"},
    ]
    assert evidence.scores[0].change == "0.00"
    pages = PdfReader(BytesIO(render_saved_comparison(a, b))).pages
    assert len(pages) == 1
    text = " ".join(pages[0].extract_text().split())
    assert warning in text and "Human development index" in text
    assert "SAMPLE.B" not in text and "2022" not in text
    assert (a, b) == before


@pytest.mark.parametrize("reverse", [True, False])
@pytest.mark.parametrize("other_change", [True, False])
def test_repeated_inputs_are_excluded_even_when_a_budget_column_is_present(reverse, other_change):
    a, b = _assessment(), _assessment()
    a.calculation_provenance["inputs"] = [dict(name="category", value="Solar")]
    inputs = [dict(name="category", value="Solar"), dict(name="category", value="Wind"),
              dict(name="budget", value=100000, unit="USD"), dict(name=" budget ", value=None)]
    b.calculation_provenance["inputs"] = inputs[::-1] if reverse else inputs
    b.budget = 50000
    if other_change:
        b.duration_months = 12
    before = deepcopy((a, b))
    evidence = comparison_evidence(a, b)
    assert [row.label for row in evidence.changes] == (["Duration"] if other_change else [])
    assert evidence.excluded_inputs == ["budget", "category"]
    warning = "Variant has repeated inputs for Budget, Category. These inputs were excluded."
    assert warning in evidence.review_points
    pages = PdfReader(BytesIO(render_saved_comparison(a, b))).pages
    assert len(pages) == 1
    text = " ".join(pages[0].extract_text().split())
    assert warning in text and "Repeated inputs excluded" in text
    assert "No differences recorded" not in text and "Wind" not in text
    if other_change:
        assert "Duration 24 months 12 months" in text
    else:
        assert "No other changes" in text
    assert (a, b) == before


def test_requested_zero_and_effective_default_in_separate_lists_remain_comparable():
    from app.api.evaluate import _macro_esg_from_payload
    from app.services.evaluation_provenance import build_snapshot
    from app.services.evaluation_report import render_saved_evaluation

    a, b = _assessment(), _assessment()
    for row, value in ((a, 0), (b, 3.2)):
        context = []
        result = _macro_esg_from_payload({"co2_per_capita": value}, calculation_context_out=context)
        vars(row).update(result)
        row.created_at = row.saved_at_utc = row.region = row.recommendation = None
        row.calculation_provenance = build_snapshot(
            project=row, region_name="Europe", model_identity="formula:macro", calculation=context[0],
        )
    evidence = comparison_evidence(a, b)
    assert not evidence.excluded_inputs
    assert [(item.original, item.variant) for item in evidence.changes] == [
        ("0 tCO2e/person/year", "3.2 tCO2e/person/year"),
    ]
    assert not any("repeated" in point for point in evidence.review_points)
    pages = PdfReader(BytesIO(render_saved_evaluation(a))).pages
    text = " ".join(" ".join(page.extract_text() for page in pages).split())
    assert "co2_per_capita: 7.5" in text and "Default applied (submitted: 0 tCO2e/person/year)" in text
    assert "Repeated" not in text


def test_repeated_values_do_not_hide_risk_checks_or_pick_a_default():
    a, b = _assessment(), _assessment()
    a.risk_advice_conflict = b.risk_advice_conflict = True
    b.calculation_provenance["methodology"]["id"] = "changed"
    b.calculation_provenance["calculation_values"].append(
        dict(name=" co2_per_capita ", value=8, source="SORA.Earth methodology default")
    )
    evidence = comparison_evidence(a, b)
    assert not evidence.reference_changes
    assert not any("verify defaults" in p or "Reference recorded only" in p for p in evidence.review_points)
    pages = PdfReader(BytesIO(render_saved_comparison(a, b))).pages
    text = " ".join(pages[0].extract_text().split())
    assert text.count("Stored risk and recommendation disagree.") == 2
    assert "Variant has repeated calculation entries for CO₂ per capita." in text
    assert "Score changes are withheld" in text


def test_a_missing_snapshot_cannot_establish_one_sided_references():
    a, b = _assessment(), _assessment()
    a.calculation_provenance = None
    evidence = comparison_evidence(a, b)
    assert not evidence.reference_changes
    assert any("unavailable" in point for point in evidence.review_points)
    assert all("Reference recorded only" not in point for point in evidence.review_points)


def test_equivalent_metadata_and_non_reference_values_do_not_create_differences():
    a, b = _assessment(), _assessment()
    b.calculation_provenance["calculation_values"][0].update(period="2024", value=0.0, series=" SAMPLE.A ")
    for number, row in enumerate([a, b]):
        row.calculation_provenance["calculation_values"].extend([
            dict(name="duration_factor", value=number, source="SORA.Earth methodology"),
            dict(name="renewable_share", value=number, source="request"),
        ])
    assert not comparison_evidence(a, b).reference_changes
    a.calculation_provenance = None
    evidence = comparison_evidence(a, b)
    assert not evidence.reference_changes and evidence.method_status == "unavailable"
    assert all(row.change is None for row in evidence.scores)
    assert any("unavailable" in point for point in evidence.review_points)


def test_one_page_brief_discloses_overflow_without_losing_conclusion_or_warning():
    a, b = _assessment(), _assessment()
    a.id, b.id = 123456, 654321
    a.name, b.name = "Ш" * 250 + "А-117", "Ш" * 250 + "Б-218"
    for change, row in enumerate([a, b]):
        snapshot = row.calculation_provenance
        snapshot["inputs"] = [dict(name=f"entry_{i}", value=i + change) for i in range(10)]
        snapshot["calculation_values"] = [
            dict(name=name, value=change, unit="unit", source="Archive " + str(change),
                 series="CODE." + str(change), period=2024 + change, retrieved_at=f"2026-01-0{change + 1}")
            for name in ("co2_per_capita", "gdp_per_capita", "hdi", "renewable_share")
        ]
    note = "W" * 236 + " END"
    pages = PdfReader(BytesIO(render_saved_comparison(a, b, note))).pages
    assert len(pages) == 1
    text = " ".join(pages[0].extract_text().split())
    assert text.index("Original #123456") < text.index("А-117") < text.index("Variant #654321") < text.index("Б-218")
    assert "Reference changes" in text and "CODE.0" in text and "CODE.1" in text
    assert "See saved comparison for all reference changes" in text
    assert "Specialist conclusion" in text and "END" in text
    assert "Probability estimates are unvalidated" in text


@pytest.mark.parametrize("suffix", ["", " — " + "одинаковая часть " * 7], ids=["end", "middle"])
def test_brief_keeps_distinct_categories_and_forecast_sources_in_their_own_columns(suffix):
    a, b = _assessment(), _assessment()
    for row, phase, version in ((a, "А-117", "model-71"), (b, "Б-218", "model-83")):
        row.calculation_provenance["inputs"] = [
            dict(name="category", value="Инфраструктура распределённой солнечной генерации, очередь " + phase + suffix)
        ]
        row.calculation_provenance["model"] = {
            "status": "confirmed", "identity": "registered:solar_generation_model_revision_2026_12_" + version + suffix,
        }
    pages = PdfReader(BytesIO(render_saved_comparison(a, b))).pages
    assert len(pages) == 1
    text = " ".join(pages[0].extract_text().split())
    assert text.index("Category") < text.index("А-117") < text.index("Б-218") < text.index("Checks before deciding")
    assert text.index("Probability source") < text.index("model-71") < text.index("model-83") < text.index("Success probability")
    assert "Probability estimates are unvalidated" in text


def test_brief_keeps_a_long_method_id_extension_visible():
    a, b = _assessment(), _assessment()
    prefix = "rating-method-v1-" * 5
    a.calculation_provenance["methodology"]["id"] = prefix
    b.calculation_provenance["methodology"]["id"] = prefix + "supplement"
    pages = PdfReader(BytesIO(render_saved_comparison(a, b))).pages
    assert len(pages) == 1
    text = " ".join(pages[0].extract_text().split())
    assert text.index("Recorded methodology") < text.index("supplement") < text.index("Probability source")
    assert "Score changes are withheld" in text


def test_missing_glyph_is_attributed_to_the_right_section_even_when_measuring_references():
    from app.services.evaluation_report import UnsupportedPdfCharacters

    a, b = _assessment(), _assessment()
    ref = b.calculation_provenance["calculation_values"][0]
    ref["series"] = "SAMPLE.B"
    with pytest.raises(UnsupportedPdfCharacters) as exc:
        render_saved_comparison(a, b, "❌ Не подтверждено")
    assert exc.value.section == "conclusion"
    ref["series"] = "Территория ㎡"
    with pytest.raises(UnsupportedPdfCharacters) as exc:
        render_saved_comparison(a, b, "Проверить единицы")
    assert exc.value.section == "assessment"
    assert "Территория" not in str(exc.value)

def test_brief_explains_reference_overflow_instead_of_an_empty_table():
    a, b = _assessment(), _assessment()
    for row, suffix in ((a, "A"), (b, "B")):
        row.calculation_provenance["calculation_values"][0]["series"] = "REFERENCE." * 100 + suffix
    pages = PdfReader(BytesIO(render_saved_comparison(a, b, "W" * 236 + " END"))).pages
    assert len(pages) == 1
    text = " ".join(pages[0].extract_text().split())
    assert "Reference changes Recorded differences: 1." in text
    assert "Indicator Original Variant" not in text
    assert "See saved comparison for all reference changes." in text
    assert "These differences alone do not establish why a score changed." in text
    assert "END Probability estimates are unvalidated." in text


def test_pdf_distinguishes_long_series_with_identical_prefixes():
    a, b = _assessment(), _assessment()
    prefix = "CO2.COUNTRY.BENCHMARK." * 2
    for row, suffix in ((a, "FIRST"), (b, "SECOND")):
        row.calculation_provenance["calculation_values"][0]["series"] = prefix + suffix
    pages = PdfReader(BytesIO(render_saved_comparison(a, b))).pages
    assert len(pages) == 1
    text = "".join(pages[0].extract_text().split())
    assert "FIRST" in text and "SECOND" in text
    assert "Seesavedcomparisonforallreferencechanges" not in text


def test_comparison_retains_recorded_fallback_for_the_same_project_country(client, make_account, monkeypatch):
    monkeypatch.setattr(external_data, "get_country_context", lambda _: None)
    owner = make_account(prefix="benchmark-fallback")
    first = save(client, owner).json()["evaluation_id"]
    # Model a temporarily missing catalogue row. Restore it before reading either report.
    with monkeypatch.context() as unavailable:
        unavailable.delitem(country_benchmarks.BENCHMARKS, "Germany")
        second = save(client, owner, source=first).json()["evaluation_id"]
    headers = bearer(owner.username)
    path = f"/api/v1/history/{second}/comparison"
    comparison = client.get(path, headers=headers).json()
    assert comparison["variant"]["calculation_provenance"]["location"]["country"] == "Germany"
    evidence = comparison["evidence"]
    assert evidence["changes"] == []
    assert evidence["reference_changes"][0] == {
        "label": "Benchmark country", "original": "Germany", "variant": "Global Average",
    }
    assert "Variant uses the Global Average benchmark." in evidence["review_points"]
    co2 = next(item for item in evidence["reference_changes"] if item["label"] == "CO₂ per capita · Value")
    for side in ("original", "variant"):
        values = comparison[side]["calculation_provenance"]["calculation_values"]
        item = next(ref for ref in values if ref["name"] == "co2_per_capita")
        assert co2[side] == f"{item['value']} {item['unit']}"
    pages = PdfReader(BytesIO(client.get(path + ".pdf", headers=headers).content)).pages
    assert len(pages) == 1
    text = " ".join(pages[0].extract_text().split())
    assert "Benchmark country Germany Global Average" in text
    assert "Variant uses the Global Average benchmark." in text
    assert co2["original"] in text and co2["variant"] in text


@pytest.mark.parametrize("missing", ["original", "variant"])
@pytest.mark.parametrize("country", [None, "  ", 42])
def test_one_missing_benchmark_is_not_inferred_from_the_project_country(missing, country):
    a, b = _assessment(), _assessment()
    for side, row in (("original", a), ("variant", b)):
        row.calculation_provenance["location"] = {
            "country": "France", "benchmark_country": country if side == missing else "Germany",
        }
    evidence = comparison_evidence(a, b)
    point = f"Benchmark country not recorded for the {missing}."
    assert point in evidence.review_points
    assert not evidence.reference_changes and not evidence.changes
    pages = PdfReader(BytesIO(render_saved_comparison(a, b))).pages
    assert len(pages) == 1
    text = " ".join(pages[0].extract_text().split())
    assert point in text and "Reference changes" not in text
    assert "France" not in text and "Global Average" not in text


def test_a_legacy_snapshot_without_geography_does_not_imply_a_benchmark_change():
    a, b = _assessment(), _assessment()
    a.calculation_provenance = None
    b.calculation_provenance["location"] = {"country": "Germany", "benchmark_country": "Global Average"}
    evidence = comparison_evidence(a, b)
    assert not evidence.reference_changes
    assert "Benchmark country not recorded for the original." in evidence.review_points
    assert "Variant uses the Global Average benchmark." in evidence.review_points
    assert all(score.change is None for score in evidence.scores)


def test_identical_global_benchmarks_remain_visible_without_inventing_a_change():
    a, b = _assessment(), _assessment()
    for row in (a, b):
        row.calculation_provenance["location"] = {"country": "Example", "benchmark_country": "Global Average"}
    evidence = comparison_evidence(a, b)
    assert not evidence.reference_changes
    assert evidence.review_points == ["Both assessments use the Global Average benchmark."]
    b.calculation_provenance["location"] = {"country": "Example"}
    evidence = comparison_evidence(a, b)
    assert not evidence.reference_changes
    assert evidence.review_points == [
        "Original uses the Global Average benchmark.",
        "Benchmark country not recorded for the variant.",
    ]


def test_different_reference_units_stay_with_their_own_values():
    a, b = _assessment(), _assessment()
    b.calculation_provenance["calculation_values"][0].update(value=1500, unit="kgCO2e/person/year")
    rows = comparison_evidence(a, b).reference_changes
    assert [(row.original, row.variant) for row in rows] == [
        ("0 tCO2e/person/year", "1500 kgCO2e/person/year"),
        ("tCO2e/person/year", "kgCO2e/person/year"),
    ]


def test_same_method_id_with_different_weights_explains_why_deltas_are_withheld():
    original, variant = _assessment(), _assessment()
    variant.calculation_provenance["methodology"]["weights"].update(environment=0.5, social=0.2)
    variant.total_score = 65
    evidence = comparison_evidence(original, variant)
    assert evidence.method_status == "different"
    assert all(score.change is None for score in evidence.scores)
    assert evidence.review_points == [
        "Environment weight changed from 0.4 to 0.5.",
        "Social weight changed from 0.3 to 0.2.",
    ]
    doc = PdfReader(BytesIO(render_saved_comparison(original, variant)))
    assert len(doc.pages) == 1
    text = " ".join(doc.pages[0].extract_text().split())
    assert all(point in text for point in evidence.review_points)
    assert "Score changes are withheld" in text and "+5.00" not in text


def test_incomplete_weights_never_infer_a_change_from_the_remaining_values():
    original, variant = _assessment(), _assessment()
    variant.calculation_provenance["methodology"]["weights"] = {"environment": 0.5}
    evidence = comparison_evidence(original, variant)
    assert evidence.method_status == "unavailable"
    assert all(score.change is None for score in evidence.scores)
    assert not any("weight changed" in point for point in evidence.review_points)


def test_weight_comparison_preserves_zero_and_distinguishes_a_formula_change():
    original, variant = _assessment(), _assessment()
    method = variant.calculation_provenance["methodology"]
    method.update(calculation_kind="macro_formula", weights={"environment": 0, "social": 0.7, "economic": 0.3})
    evidence = comparison_evidence(original, variant)
    assert "The recorded calculation types differ." in evidence.review_points
    assert "Environment weight changed from 0.4 to 0." in evidence.review_points
    assert all(score.change is None for score in evidence.scores)


@pytest.mark.parametrize("change, message", [
    ({"id": "test-v2"}, "The recorded methodology identifiers differ."),
    ({"weights": {"environment": .4, "social": .3, "economic": .3, "extra": 0}},
     "Additional recorded methodology weights differ."),
])
def test_other_method_differences_are_reported_without_claiming_component_changes(change, message):
    original, variant = _assessment(), _assessment()
    variant.calculation_provenance["methodology"].update(change)
    evidence = comparison_evidence(original, variant)
    assert evidence.method_status == "different"
    assert evidence.review_points == [message]
    assert all(score.change is None for score in evidence.scores)


def test_long_project_names_with_the_difference_in_the_middle():
    a, b = _assessment(), _assessment()
    a.name = "Общий префикс " * 7 + "А-117" + " однотипное описание" * 6
    b.name = a.name.replace("А-117", "Б-218")
    page = PdfReader(BytesIO(render_saved_comparison(a, b))).pages[0]
    text = " ".join(page.extract_text().split())
    assert "А-117" in text and "Б-218" in text
    assert "…" in text


def test_brief_marks_the_saved_time_of_each_record_and_preserves_a_legacy_clock():
    a, b = _assessment(), _assessment()
    a.id, b.id = 41, 52
    a.saved_at_utc = datetime(2026, 12, 17, 1, 7, 33, 999999, tzinfo=timezone(timedelta(hours=3)))
    a.created_at = datetime(1999, 1, 1)
    b.saved_at_utc = None
    b.created_at = datetime(2025, 3, 5, 7, 30, 1)
    pages = PdfReader(BytesIO(render_saved_comparison(a, b))).pages
    assert len(pages) == 1
    text = " ".join(pages[0].extract_text().split())
    assert text.index("Original #41") < text.index("Saved 2026-12-16 22:07:33 UTC") < text.index("Variant #52")
    assert text.index("Variant #52") < text.index("Saved 2025-03-05 07:30:01 (timezone unknown)")
    assert text.count(" UTC") == 1 and "1999" not in text


def test_brief_never_assigns_utc_to_a_naive_time_or_invents_a_missing_date():
    a, b = _assessment(), _assessment()
    a.saved_at_utc = datetime(2026, 1, 1, 10, 0)
    b.saved_at_utc = b.created_at = None
    text = " ".join(PdfReader(BytesIO(render_saved_comparison(a, b))).pages[0].extract_text().split())
    assert "Saved 2026-01-01 10:00:00 (timezone unknown)" in text and " UTC" not in text
    assert "Save time not recorded" in text

def test_missing_sources_do_not_hide_duration_in_comparison_pdf(client, make_account, monkeypatch):
    monkeypatch.setattr(external_data, "get_country_context", lambda _: None)
    owner = make_account(prefix="reference-duration")
    project = dict(name="Solar A", region="Germany", budget=250000, co2_reduction=210,
                   social_impact=8, duration_months=24, category="Solar Energy")
    source = save(client, owner, payload=project).json()["evaluation_id"]
    other = {**project, "name": "Solar B", "region": "France", "duration_months": 49}
    child = save(client, owner, source=source, payload=other).json()["evaluation_id"]
    path = f"/api/v1/history/{child}/comparison"
    headers = bearer(owner.username)
    points = client.get(path, headers=headers).json()["evidence"]["review_points"]
    duration = "Duration multiplier changed from 1 to 0.9."
    assert duration in points
    pdf = client.get(path + ".pdf", headers=headers)
    assert pdf.status_code == 200
    pages = PdfReader(BytesIO(pdf.content)).pages
    assert len(pages) == 1
    text = " ".join(pages[0].extract_text().split())
    assert duration in text, points
    assert "Benchmark country Germany France" in text
    assert "CO₂ per capita · Value" in text
    warning = "Both assessments: check missing values or sources for Renewable share."
    assert points.count(warning) == 1
    assert warning in text


def test_different_missing_fields_remain_attributed_to_each_assessment():
    original, variant = _assessment(), _assessment()
    original.calculation_provenance["calculation_values"][0].update(source=None, status="unknown")
    variant.calculation_provenance["calculation_values"].append(
        dict(name="renewable_share", value=57, status="unknown", source=None)
    )
    points = comparison_evidence(original, variant).review_points
    assert "Original: check missing values or sources for CO₂ per capita." in points
    assert "Variant: check missing values or sources for Renewable share." in points
    assert not any("Both assessments:" in point for point in points)
