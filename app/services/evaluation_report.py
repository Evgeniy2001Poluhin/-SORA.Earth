"""PDF for a persisted evaluation. No scoring, external data or model calls."""
from pathlib import Path

from fpdf import FPDF
from matplotlib import get_data_path


def _recorded_value(item):
    value = item.get("value")
    if value is None or value == "":
        return "Not recorded"
    unit = item.get("unit")
    return f"{value} {unit}" if unit else str(value)


def render_saved_evaluation(row):
    pdf = FPDF()
    # These Unicode fonts ship with our pinned matplotlib dependency. Embed
    # them so Russian project names and recommendations survive unchanged.
    fonts = Path(get_data_path()) / "fonts" / "ttf"
    pdf.add_font("DejaVu", fname=str(fonts / "DejaVuSans.ttf"))
    pdf.add_font("DejaVu", style="B", fname=str(fonts / "DejaVuSans-Bold.ttf"))
    pdf.add_page()
    pdf.set_font("DejaVu", "B", 18)
    pdf.cell(0, 12, "SORA.Earth - Saved ESG Evaluation", ln=True)
    pdf.set_font("DejaVu", "", 11)
    pdf.multi_cell(0, 7, "Stored assessment; not recalculated. Success probability is an unvalidated estimate, not a verified outcome.", align="L")
    if row.saved_at_utc is not None:
        saved_at = row.saved_at_utc.isoformat(sep=" ")
    elif row.created_at is not None:
        saved_at = f"{row.created_at} (timezone unknown)"
    else:
        saved_at = None
    provenance = getattr(row, "calculation_provenance", None)
    model = (provenance or {}).get("model") or {}
    identity = model.get("identity")
    formula_probability = model.get("status") == "not_applicable" or identity == "formula:macro"
    probability_label = "Formula-based success probability (%)" if formula_probability else "Success probability (%)"
    fields = [
        ("Evaluation ID", row.id), ("Saved at", saved_at),
        ("Project", row.name), ("Budget (USD)", row.budget),
        ("CO2 reduction (t/year)", row.co2_reduction),
        ("Social impact", row.social_impact), ("Duration (months)", row.duration_months),
        ("Region", row.region), ("Total ESG score", row.total_score),
        ("Environment score", row.environment_score), ("Social score", row.social_score),
        ("Economic score", row.economic_score), ("Risk", row.risk_level),
        (probability_label, row.success_probability),
        ("Recommendations", row.recommendation),
    ]
    variant = getattr(row, "variant_of_evaluation_id", None)
    if variant is not None:
        fields.append(("Variant of evaluation", variant))
        if getattr(row, "source_evaluation_id", None) is None:
            fields.append(("Original link", "Unavailable"))
    for label, value in fields:
        text = "Not recorded" if value is None else str(value)
        pdf.set_x(pdf.l_margin)
        pdf.multi_cell(0, 7, f"{label}: {text}", align="L")
    pdf.ln(3)
    pdf.set_font("DejaVu", "B", 14)
    pdf.set_x(pdf.l_margin)
    pdf.multi_cell(0, 8, "Calculation provenance", align="L")
    pdf.set_font("DejaVu", "", 10)
    if not provenance:
        pdf.set_x(pdf.l_margin)
        pdf.multi_cell(
            0, 7,
            "Not recorded for this legacy evaluation. Current models and reference data were not used to reconstruct it.",
            align="L",
        )
    else:
        methodology = provenance.get("methodology") or {}
        location = provenance.get("location") or {}
        if formula_probability:
            model_text = "Not used (formula-based probability)"
        elif model.get("status") == "unknown" or not isinstance(identity, str) or not identity.strip() or identity == "unknown":
            model_text = "Not recorded for this calculation"
        elif identity.startswith("seed:"):
            model_text = "Bundled seed model: " + identity
        elif identity.startswith("active:"):
            model_text = "Activated model: " + identity
        else:
            model_text = identity
        provenance_fields = [
            ("Snapshot schema", provenance.get("schema_version")),
            ("Methodology", methodology.get("id")),
            ("Country", location.get("country")),
            ("Benchmark country", location.get("benchmark_country")),
            ("Region", location.get("region")),
            ("Model used for probability", model_text),
        ]
        for label, value in provenance_fields:
            pdf.set_x(pdf.l_margin)
            pdf.multi_cell(0, 6, f"{label}: {'Not recorded' if value is None else value}")
        pdf.set_x(pdf.l_margin)
        pdf.multi_cell(0, 6, "This identity was recorded with the calculation, independently of the current model registry. It does not validate predictive accuracy.")
        pdf.set_font("DejaVu", "B", 11)
        pdf.set_x(pdf.l_margin)
        pdf.multi_cell(0, 7, "Stored inputs")
        pdf.set_font("DejaVu", "", 10)
        inputs = provenance.get("inputs") or []
        submitted_inputs = {item.get("name"): item for item in inputs}
        for item in inputs:
            pdf.set_x(pdf.l_margin)
            pdf.multi_cell(0, 6, f"{item.get('name')}: {_recorded_value(item)}")
        pdf.set_font("DejaVu", "B", 11)
        pdf.set_x(pdf.l_margin)
        pdf.multi_cell(0, 7, "Values used in the calculation")
        pdf.set_font("DejaVu", "", 10)
        for item in provenance.get("calculation_values") or []:
            name = item.get("name")
            source = item.get("source") or "source unknown"
            period = item.get("period")
            parts = [f"{name}: {_recorded_value(item)}", source, str(period) if period is not None else "period unknown"]
            if item.get("retrieved_at"):
                parts.append(f"Retrieved {item['retrieved_at']}")
            if source == "SORA.Earth methodology default":
                submitted = submitted_inputs.get(name)
                if submitted is None:
                    reason = "input omitted"
                elif submitted.get("value") is None or submitted["value"] == "":
                    reason = "input empty"
                else:
                    reason = f"submitted: {_recorded_value(submitted)}"
                parts.append(f"Default applied ({reason})")
            pdf.set_x(pdf.l_margin)
            pdf.multi_cell(0, 6, "; ".join(parts))
    result = pdf.output(dest="S")
    return result.encode("latin-1") if isinstance(result, str) else bytes(result)
