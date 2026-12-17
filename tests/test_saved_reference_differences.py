"""Saved reference changes are distinct from the project inputs and score deltas."""
from copy import deepcopy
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
    ("value", None, "Value", "0", "Not recorded"),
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
    assert "Reference changes" in text and "CODE.0" in text and "CODE.1" in text
    assert "See saved comparison for all reference changes" in text
    assert "Specialist conclusion" in text and "END" in text
    assert "Probability estimates are unvalidated" in text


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
