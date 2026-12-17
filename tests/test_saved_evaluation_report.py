from io import BytesIO
from types import SimpleNamespace

import pytest
from pypdf import PdfReader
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


@pytest.mark.parametrize("comparison", [False, True])
@pytest.mark.parametrize("value, expected", [
    (-0.01, "Invalid probability"), (100.01, "Invalid probability"),
    ("70", "Invalid probability"), (False, "Invalid probability"),
    (float("nan"), "Invalid probability"), (None, "Not recorded"),
    (0, "0"), (100, "100"), (51.25, "51.25"),
])
def test_both_pdfs_validate_probability_before_formatting(value, expected, comparison):
    original = SimpleNamespace(
        id=1, name="Original", saved_at_utc=None, created_at=None, budget=1000,
        co2_reduction=10, social_impact=7, duration_months=12, region="Europe",
        total_score=60, environment_score=60, social_score=60, economic_score=60,
        risk_level="Medium", success_probability=value, recommendation=None,
        calculation_provenance={},
    )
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
