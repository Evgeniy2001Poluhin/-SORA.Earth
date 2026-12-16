"""PDF for a persisted evaluation. No scoring, external data or model calls."""
from math import isfinite
from pathlib import Path

from fpdf import FPDF
from matplotlib import get_data_path


def _recorded_value(item):
    value = item.get("value")
    if value is None or value == "":
        return "Not recorded"
    unit = item.get("unit")
    return f"{value} {unit}" if unit else str(value)


def _new_pdf():
    pdf = FPDF()
    # These Unicode fonts ship with our pinned matplotlib dependency. Embed
    # them so Russian project names and recommendations survive unchanged.
    fonts = Path(get_data_path()) / "fonts" / "ttf"
    pdf.add_font("DejaVu", fname=str(fonts / "DejaVuSans.ttf"))
    pdf.add_font("DejaVu", style="B", fname=str(fonts / "DejaVuSans-Bold.ttf"))
    pdf.add_page()
    return pdf


def render_saved_evaluation(row):
    pdf = _new_pdf()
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


_PROJECT_INPUTS = {
    "budget": ("Budget", "USD"),
    "co2_reduction": ("CO₂ reduction", "tCO2e/year"),
    "social_impact": ("Social impact", "score 0-10"),
    "duration_months": ("Duration", "months"),
}
_INPUT_LABELS = {
    **{key: label for key, (label, _) in _PROJECT_INPUTS.items()},
    "country": "Country",
    "category": "Category",
    "co2_per_capita": "CO₂ per capita",
    "renewable_share": "Renewable share",
    "gdp_per_capita": "GDP per capita",
    "forest_area": "Forest area",
    "industrial_share": "Industrial share",
    "energy_intensity": "Energy intensity",
    "political_stability": "Political stability",
    "rule_of_law": "Rule of law",
}
_SCORES = (
    ("total_score", "Total ESG index"),
    ("environment_score", "Environment"),
    ("social_score", "Social"),
    ("economic_score", "Economic"),
)


def _number(value):
    return type(value) in (int, float) and isfinite(value)


def _recorded_items(row, key):
    items = (row.calculation_provenance or {}).get(key)
    return (item for item in items if isinstance(item, dict)) if isinstance(items, list) else ()


def _inputs(row):
    values = {}
    for key, (_, unit) in _PROJECT_INPUTS.items():
        value = getattr(row, key)
        if _number(value):
            values[key] = (value, unit)
    for item in _recorded_items(row, "inputs"):
        name, value = item.get("name"), item.get("value")
        if isinstance(name, str) and (_number(value) or isinstance(value, str) and value.strip()):
            values[name] = (value, item.get("unit") or "")
    return values


def _method_key(row):
    snapshot = row.calculation_provenance or {}
    method = snapshot.get("methodology")
    if snapshot.get("schema_version") != 1 or not isinstance(method, dict):
        return None
    weights = method.get("weights")
    if (not all(isinstance(method.get(key), str) and method[key].strip() for key in ("id", "calculation_kind"))
            or not isinstance(weights, dict)
            or not all(_number(weights.get(name)) for name in ("environment", "social", "economic"))
            or not all(_number(weight) for weight in weights.values())):
        return None
    return method["id"], method["calculation_kind"], weights


def _probability_source(row):
    model = (row.calculation_provenance or {}).get("model")
    if not isinstance(model, dict):
        return "Model identity unavailable"
    identity = model.get("identity")
    if model.get("status") == "not_applicable" or identity == "formula:macro":
        return "Formula-based estimate"
    if model.get("status") == "confirmed" and isinstance(identity, str) and identity.strip() and identity != "unknown":
        return identity
    return "Model identity unavailable"


def _defaults(row):
    if row.calculation_provenance is None:
        return "Unavailable"
    values = []
    for item in _recorded_items(row, "calculation_values"):
        name = item.get("name")
        if item.get("source") == "SORA.Earth methodology default" and isinstance(name, str):
            values.append(f"{_INPUT_LABELS.get(name, name)}: {_recorded_value(item)}")
    if not values:
        return "None recorded"
    first, *extra = values
    return f"{first} + {len(extra)} more" if extra else first


def _fit(pdf, text, width):
    text = " ".join(str(text).split())
    if pdf.get_string_width(text) <= width - 2:
        return text
    # Keep unusually long stored labels and entries in their own column.
    while text and pdf.get_string_width(text + "…") > width - 2:
        text = text[:-1]
    return text.rstrip() + "…"


def _brief_row(pdf, cells, widths, *, header=False):
    pdf.set_x(pdf.l_margin)
    pdf.set_font("DejaVu", "B" if header else "", 9)
    for cell, width in zip(cells, widths):
        pdf.cell(width, 6, _fit(pdf, cell, width), border="B", fill=header)
    pdf.ln(6)


def _brief_section(pdf, title):
    pdf.ln(2)
    pdf.set_font("DejaVu", "B", 11)
    pdf.cell(0, 7, title)
    pdf.ln(7)


def _input_text(entry):
    if entry is None:
        return "Not recorded"
    value, unit = entry
    text = f"{int(value):,}" if _number(value) and float(value).is_integer() else (
        f"{value:,}" if _number(value) else str(value)
    )
    return f"{text} {unit}" if unit else text


def _difference(before, after, comparable):
    if not comparable or not (_number(before) and _number(after)):
        return "—"
    change = after - before
    return "0.00" if abs(change) < 0.005 else f"{change:+.2f}"


def render_saved_comparison(original, variant):
    """One-page brief built entirely from two authorized, immutable evaluations."""
    pdf = _new_pdf()
    pdf.set_auto_page_break(False)
    pdf.set_draw_color(208, 218, 210)
    pdf.set_fill_color(232, 241, 233)
    pdf.set_text_color(31, 58, 46)
    pdf.set_font("DejaVu", "B", 18)
    pdf.cell(0, 12, "SORA.Earth | ESG decision brief")
    pdf.ln(12)
    pdf.set_text_color(28, 36, 31)

    pair_widths = (50, 70, 70)
    _brief_row(pdf, ("Saved assessment", f"Original #{original.id}", f"Variant #{variant.id}"), pair_widths, header=True)
    _brief_row(pdf, ("Project", original.name or "Unnamed evaluation", variant.name or "Unnamed evaluation"), pair_widths)

    base_method, var_method = _method_key(original), _method_key(variant)
    comparable = base_method is not None and base_method == var_method
    _brief_section(pdf, "Recorded ESG scores")
    score_widths = (70, 40, 40, 40)
    _brief_row(pdf, ("Score", "Original", "Variant", "Change"), score_widths, header=True)
    for key, label in _SCORES:
        a, b = getattr(original, key), getattr(variant, key)
        _brief_row(pdf, (label, f"{a:.2f}" if _number(a) else "Not recorded",
                         f"{b:.2f}" if _number(b) else "Not recorded", _difference(a, b, comparable)), score_widths)

    _brief_section(pdf, "Changed inputs")
    _brief_row(pdf, ("Input", "Original", "Variant"), pair_widths, header=True)
    base_inputs, var_inputs = _inputs(original), _inputs(variant)
    changed = [key for key in dict.fromkeys((*base_inputs, *var_inputs)) if base_inputs.get(key) != var_inputs.get(key)]
    for key in changed[:14]:
        _brief_row(pdf, (_INPUT_LABELS.get(key, key.replace("_", " ")),
                         _input_text(base_inputs.get(key)), _input_text(var_inputs.get(key))), pair_widths)
    if not changed:
        _brief_row(pdf, ("No differences recorded", "—", "—"), pair_widths)
    elif len(changed) > 14:
        _brief_row(pdf, (f"{len(changed) - 14} more inputs", "See saved comparison", ""), pair_widths)

    _brief_section(pdf, "Assumptions to review")
    for label, item_a, item_b in (
        ("Recorded methodology", base_method[0] if base_method else "Unavailable", var_method[0] if var_method else "Unavailable"),
        ("Defaults applied", _defaults(original), _defaults(variant)),
        ("Success probability", _input_text((original.success_probability, "%")) if _number(original.success_probability) else "Not recorded",
         _input_text((variant.success_probability, "%")) if _number(variant.success_probability) else "Not recorded"),
        ("Probability source", _probability_source(original), _probability_source(variant)),
    ):
        _brief_row(pdf, (label, item_a, item_b), pair_widths)

    pdf.ln(3)
    pdf.set_font("DejaVu", "", 9)
    method_note = ("Change is the variant minus the original. Check recorded inputs and reference values before drawing conclusions."
                   if comparable else "Score changes are withheld because the recorded methods or weights are missing or differ.")
    pdf.multi_cell(0, 5, method_note + " Probability estimates are unvalidated. Both scores are shown as saved.")
    result = pdf.output(dest="S")
    return result.encode("latin-1") if isinstance(result, str) else bytes(result)
