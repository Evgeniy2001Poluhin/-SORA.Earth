"""PDF for a persisted evaluation. No scoring, external data or model calls."""
from datetime import datetime, timezone
from math import isfinite
from pathlib import Path

from fpdf import FPDF
from matplotlib import get_data_path

from app.services.evaluation_comparison import _input_text, comparison_evidence, repeated_names, score_text
from app.services.evaluation_provenance import (
    PROJECT_REFERENCES, display_input_value, is_project_v1, points_caption, project_points, project_reference_notes,
)


def _recorded_value(item, *, submitted_to=None):
    value = display_input_value(submitted_to, item) if submitted_to is not None else item.get("value")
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


class UnsupportedPdfCharacters(ValueError):
    """The embedded fonts cannot represent some of the recorded text."""

    def __init__(self, section):
        super().__init__("The PDF font cannot display all saved characters.")
        self.section = section


def _check_glyphs(pdf, section="assessment"):
    # fpdf2 accumulates missing glyphs even in dry runs. Detect them before
    # starting a different section, without putting the saved text in errors.
    if any(font.missing_glyphs for font in pdf.fonts.values()):
        raise UnsupportedPdfCharacters(section)


def _complete_pdf(pdf):
    _check_glyphs(pdf)
    return bytes(pdf.output())


def _mapping(value):
    return value if isinstance(value, dict) else {}


def _recorded_weights(methodology):
    weights = methodology.get("weights")
    if weights is None or weights == {}:
        return "Not recorded"
    if not isinstance(weights, dict):
        return "Invalid weights"

    def display(value):
        if value is None:
            return "Not recorded"
        if type(value) is int:
            return str(value)
        if type(value) is float and isfinite(value):
            return str(int(value)) if value.is_integer() else str(value)
        return "Invalid weight"

    # Preserve the coefficients, including zeros. Never infer a missing
    # coefficient from the others or normalize a partial snapshot.
    return " · ".join(f"{key.title()} {display(weights.get(key))}"
                      for key in ("environment", "social", "economic"))


def _named_items(items):
    if not isinstance(items, list):
        return []
    return [item for item in items if isinstance(item, dict)
            and isinstance(item.get("name"), str) and item["name"].strip()]


def _probability_evidence(provenance):
    model = _mapping(provenance.get("model"))
    identity = model.get("identity")
    # Current formula snapshots use null, older ones used the explicit marker.
    if model.get("status") == "not_applicable" and identity in (None, "formula:macro"):
        return True, None
    if (model.get("status") == "confirmed" and isinstance(identity, str)
            and identity.strip().lower() not in ("", "unknown", "formula:macro")):
        return False, identity
    return False, None


def _probability_text(value, *, include_unit=False):
    if value is None:
        return "Not recorded"
    if type(value) not in (int, float) or not 0 <= value <= 100:
        return "Invalid probability"
    return _input_text((value, "%")) if include_unit else str(value)


def _saved_breakdown(row):
    snapshot = _mapping(getattr(row, "calculation_provenance", None))
    if not is_project_v1(snapshot):
        return None
    entries = [item for item in _named_items(snapshot.get("calculation_values"))
               if item["name"].strip() == "duration_factor"]
    if len(entries) != 1:
        return None
    entry = entries[0]
    if (entry.get("status") != "known" or entry.get("unit") != "multiplier"
            or entry.get("source") != "SORA.Earth methodology"):
        return None
    # Current snapshots also store the submitted duration. An archived row
    # may have only the duration column. Never choose between conflicting values.
    months = getattr(row, "duration_months", None)
    inputs = snapshot.get("inputs")
    if inputs is not None and not isinstance(inputs, list):
        return None
    durations = [item for item in _named_items(inputs) if item["name"].strip() == "duration_months"]
    if len(durations) > 1:
        return None
    if durations:
        recorded = durations[0].get("value")
        if (durations[0].get("unit") != "months" or type(recorded) not in (int, float)
                or (months is not None and (type(months) not in (int, float) or months != recorded))):
            return None
        months = recorded
    factor = entry.get("value")
    points = project_points(snapshot["methodology"].get("weights"), factor,
                            [row.environment_score, row.social_score, row.economic_score], row.total_score, months=months)
    return (factor, points) if points else None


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
    provenance = _mapping(getattr(row, "calculation_provenance", None))
    formula_probability, identity = _probability_evidence(provenance)
    probability_label = "Formula-based success probability (%)" if formula_probability else "Success probability (%)"
    fields = [
        ("Evaluation ID", row.id), ("Saved at", saved_at),
        ("Project", row.name), ("Budget (USD)", row.budget),
        ("CO2 reduction (t/year)", row.co2_reduction),
        ("Social impact", row.social_impact), ("Duration (months)", row.duration_months),
        ("Region", row.region), ("Total ESG score", score_text(row.total_score)),
        ("Environment score", score_text(row.environment_score)), ("Social score", score_text(row.social_score)),
        ("Economic score", score_text(row.economic_score)), ("Risk", row.risk_level),
        (probability_label, _probability_text(row.success_probability)),
    ]
    breakdown = _saved_breakdown(row)
    if breakdown:
        factor, points = breakdown
        fields.append((f"Duration factor ×{factor:g}", points_caption(points)))
    if getattr(row, "risk_advice_conflict", False) is True:
        fields.append(("Warning", "Stored risk and recommendation disagree. Review this assessment before using it."))
    fields.append(("Recommendations", row.recommendation))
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
        methodology = _mapping(provenance.get("methodology"))
        location = _mapping(provenance.get("location"))
        if formula_probability:
            model_text = "Not used (formula-based probability)"
        elif identity is None:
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
            ("ESG weights", _recorded_weights(methodology)),
            ("Country", location.get("country")),
            ("Benchmark country", location.get("benchmark_country")),
            ("Region", location.get("region")),
            ("Model used for probability", model_text),
        ]
        for label, value in provenance_fields:
            pdf.set_x(pdf.l_margin)
            pdf.multi_cell(0, 6, f"{label}: {'Not recorded' if value is None or value == '' else value}")
        pdf.set_x(pdf.l_margin)
        pdf.multi_cell(
            0, 6, "Read this snapshot independently of the current model registry. "
            "A model identity does not validate predictive accuracy.", align="L",
        )
        raw_inputs = provenance.get("inputs")
        inputs = _named_items(raw_inputs)
        # Keep a short input list with its heading. Long lists may still span pages.
        if pdf.will_page_break(7 + min(6, max(1, len(inputs))) * 6):
            pdf.add_page()
        pdf.set_font("DejaVu", "B", 11)
        pdf.set_x(pdf.l_margin)
        pdf.multi_cell(0, 7, "Stored inputs")
        pdf.set_font("DejaVu", "", 10)
        inputs_recorded = isinstance(raw_inputs, list) and len(raw_inputs) == len(inputs)
        repeated_inputs = repeated_names(inputs)
        submitted_inputs = {item["name"].strip(): item for item in inputs
                            if item["name"].strip() not in repeated_inputs}
        if repeated_inputs:
            pdf.set_x(pdf.l_margin)
            names = ", ".join(sorted(repeated_inputs))
            pdf.multi_cell(0, 6, f"Repeated input names. Check all entries for {names}.", align="L")
        if not inputs:
            pdf.set_x(pdf.l_margin)
            pdf.multi_cell(0, 6, "Not recorded")
        for item in inputs:
            pdf.set_x(pdf.l_margin)
            pdf.multi_cell(0, 6, f"{item.get('name')}: {_recorded_value(item, submitted_to=provenance)}")
        # Keep the short benchmark list with its heading and each series with its retrieval date.
        with pdf.unbreakable() as block:
            block.set_font("DejaVu", "B", 11)
            block.set_x(block.l_margin)
            block.multi_cell(0, 7, "Values used in the calculation")
            block.set_font("DejaVu", "", 10)
            values = _named_items(provenance.get("calculation_values"))
            project_v1 = is_project_v1(provenance)
            if project_v1:
                for note in project_reference_notes(location.get("benchmark_country"), values):
                    block.set_x(block.l_margin)
                    block.multi_cell(0, 6, note, align="L")
            repeated_values = repeated_names(values)
            if repeated_values:
                block.set_x(block.l_margin)
                names = ", ".join(sorted(repeated_values))
                block.multi_cell(0, 6, f"Repeated calculation names. Check all entries for {names}.", align="L")
            if not values:
                block.set_x(block.l_margin)
                block.multi_cell(0, 6, "Not recorded")
            for item in values:
                name = item.get("name")
                if project_v1 and name.strip() in PROJECT_REFERENCES:
                    block.set_x(block.l_margin)
                    block.set_font("DejaVu", "B", 10)
                    block.multi_cell(0, 6, PROJECT_REFERENCES[name.strip()], align="L")
                    block.set_font("DejaVu", "", 10)
                source = item.get("source")
                if not isinstance(source, str) or not source.strip():
                    source = "source unknown"
                period = item.get("period")
                parts = [f"{name}: {_recorded_value(item)}", source, str(period) if period is not None else "period unknown"]
                series = item.get("series")
                reference = []
                if isinstance(series, str) and series.strip():
                    reference.append(f"Series {series.strip()}")
                if item.get("retrieved_at"):
                    reference.append(f"Retrieved {item['retrieved_at']}")
                elif project_v1 and name.strip() in PROJECT_REFERENCES:
                    reference.append("Retrieval date unknown")
                if source == "SORA.Earth methodology default":
                    submitted = submitted_inputs.get(name.strip())
                    if name.strip() in repeated_inputs:
                        reason = "multiple submitted entries"
                    elif submitted is None:
                        reason = "input omitted" if inputs_recorded else "submitted inputs not recorded"
                    elif "value" not in submitted:
                        reason = "submitted value not recorded"
                    elif submitted["value"] is None or submitted["value"] == "":
                        reason = "input empty"
                    else:
                        reason = f"submitted: {_recorded_value(submitted, submitted_to=provenance)}"
                    parts.append(f"Default applied ({reason})")
                block.set_x(block.l_margin)
                line = "; ".join(parts)
                if (is_project_v1(provenance) and name.strip() == "regional_factors"
                        and source == "SORA.Earth methodology"
                        and "renewable_bonus" in _mapping(item.get("value"))):
                    line += "\nArchived renewable_bonus did not enter the project score."
                if reference:
                    line += "\n" + " · ".join(reference)
                block.multi_cell(0, 6, line, align="L")
    return _complete_pdf(pdf)


def _probability_source(evidence):
    formula, identity = evidence
    return "Formula-based estimate" if formula else identity or "Model identity unavailable"


def _probability_warning(original, variant):
    first_formula, first_model = original
    second_formula, second_model = variant
    if (not first_formula and not first_model) or (not second_formula and not second_model):
        return "A shared model identity could not be verified."
    if first_formula != second_formula:
        return "The probability sources differ between the records."
    if first_model != second_model:
        return "The probabilities came from different recorded models."
    return None


def _methodology_name(row):
    method = (row.calculation_provenance or {}).get("methodology")
    return (method.get("id") or "Unavailable") if isinstance(method, dict) else "Unavailable"


def _fit(pdf, text, width):
    text = " ".join(str(text).split())
    if pdf.get_string_width(text) <= width - 2:
        return text
    # Keep unusually long stored labels and entries in their own column.
    low, high = 0, len(text)
    while low < high:
        mid = (low + high + 1) // 2
        if pdf.get_string_width(text[:mid] + "…") <= width - 2:
            low = mid
        else:
            high = mid - 1
    return text[:low].rstrip() + "…"


def _brief_row(pdf, cells, widths, *, header=False):
    pdf.set_x(pdf.l_margin)
    pdf.set_font("DejaVu", "B" if header else "", 9)
    visible = [_fit(pdf, cell, width) for cell, width in zip(cells, widths)]
    if not header and len(cells) == 3 and visible[1] == visible[2] and cells[1] != cells[2]:
        # A shared prefix can hide a change of category, methodology or model.
        # Show the first difference in context, including a suffix added on one side.
        left, right = (" ".join(str(cell).split()) for cell in cells[1:])
        if left != right:
            difference = next((i for i, (a, b) in enumerate(zip(left, right)) if a != b),
                              min(len(left), len(right)))
            start = max(0, difference - 8)
            for column, value in enumerate((left, right), start=1):
                if visible[column] != value:
                    visible[column] = _fit(pdf, "…" + value[start:], widths[column])
    for cell, width in zip(visible, widths):
        pdf.cell(width, 6, cell, border="B", fill=header)
    pdf.ln(6)


def _brief_save_time(row):
    saved = getattr(row, "saved_at_utc", None)
    if isinstance(saved, datetime) and saved.utcoffset() is not None:
        return saved.astimezone(timezone.utc).strftime("Saved %Y-%m-%d %H:%M:%S UTC")
    legacy = saved if saved is not None else getattr(row, "created_at", None)
    if isinstance(legacy, datetime):
        return legacy.strftime("Saved %Y-%m-%d %H:%M:%S (timezone unknown)")
    return "Save time not recorded"


def _brief_project_names(pdf, original, variant):
    """Keep the saved ID beside its own title, with at most two lines per title."""
    times = [_brief_save_time(row) for row in (original, variant)]
    pdf.set_font("DejaVu", "", 8)
    label_width = max(50, max(map(pdf.get_string_width, times)) + 2 * pdf.c_margin + 1)
    width = pdf.epw - label_width
    names = [" ".join((row.name or "").split()) or "Unnamed evaluation" for row in (original, variant)]
    pdf.set_font("DejaVu", "", 9)
    # When names need more than two lines, retain the first difference
    # (often a phase number) and the site code at the end.
    difference = next((i for i, (a, b) in enumerate(zip(*names)) if a != b), None)
    for name, role, row, stamp in zip(names, ("Original", "Variant"), (original, variant), times):
        lines = pdf.multi_cell(width, 5, name, align="L", dry_run=True, output="LINES")
        if len(lines) > 2:
            start = len(lines[0])
            if difference is not None:
                start = max(start, difference - 8)
            rest = name[start:].strip()
            last = "…" + rest
            keep = len(rest) // 2
            while keep and pdf.get_string_width(last) > width - 2 * pdf.c_margin:
                last = "…" + rest[:keep].rstrip() + "…" + rest[-keep:].lstrip()
                keep -= 1
            lines = [lines[0], last]
        top = pdf.get_y()
        height = 11
        pdf.set_font("DejaVu", "B", 9)
        pdf.cell(label_width, 5.5, f"{role} #{row.id}", fill=True, new_x="LEFT", new_y="NEXT")
        pdf.set_font("DejaVu", "", 8)
        pdf.cell(label_width, 5.5, stamp, fill=True)
        pdf.set_xy(pdf.l_margin + label_width, top + (height - 5 * len(lines)) / 2)
        pdf.set_font("DejaVu", "", 9)
        pdf.multi_cell(width, 5, "\n".join(lines), align="L")
        pdf.set_xy(pdf.l_margin, top + height)
        pdf.line(pdf.l_margin, pdf.get_y(), pdf.w - pdf.r_margin, pdf.get_y())


def _brief_section(pdf, title):
    pdf.ln(2)
    pdf.set_font("DejaVu", "B", 11)
    pdf.cell(0, 7, title)
    pdf.ln(7)


def _brief_references(pdf, changes, note):
    """Fit captured differences without displacing the conclusion or footer."""
    pdf.set_font("DejaVu", "", 9)
    note_height = 9 + pdf.multi_cell(0, 5, note, align="L", dry_run=True, output="HEIGHT") if note else 0
    _check_glyphs(pdf, "conclusion")
    # Reserve bottom margin, footer, heading, column labels and two lines of guidance.
    available = pdf.h - pdf.get_y() - note_height - 12 - 8 - 9 - 6 - 10
    _brief_section(pdf, "Reference changes")
    widths = (67, 61.5, 61.5)
    pdf.set_font("DejaVu", "", 9)
    # A prefix with an ellipsis can make two series look identical. Wrap
    # whole cells, and disclose any rows that would exceed the page budget.
    clipped = False
    for index, row in enumerate(changes):
        cells = (row.label, row.original, row.variant)
        heights = [pdf.multi_cell(w, 5, cell, dry_run=True, output="HEIGHT", align="L")
                   for w, cell in zip(widths, cells)]
        height = max(heights) + 1
        if height > available:
            clipped = True
            if index == 0:
                # The first complete row cannot fit. Use the reserved header line.
                pdf.cell(0, 6, f"Recorded differences: {len(changes)}.")
                pdf.ln(6)
            break
        if index == 0:
            _brief_row(pdf, ("Indicator", "Original", "Variant"), widths, header=True)
            pdf.set_font("DejaVu", "", 9)
        top = pdf.get_y()
        for width, cell in zip(widths, cells):
            pdf.multi_cell(width, 5, cell, align="L", new_x="RIGHT", new_y="TOP")
        pdf.set_xy(pdf.l_margin, top + height)
        pdf.line(pdf.l_margin, pdf.get_y(), pdf.w - pdf.r_margin, pdf.get_y())
        available -= height
    pdf.cell(0, 5, "These differences alone do not establish why a score changed.")
    pdf.ln(5)
    if clipped:
        pdf.cell(0, 5, "See saved comparison for all reference changes.")
        pdf.ln(5)


def render_saved_comparison(original, variant, note=None):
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
    _brief_project_names(pdf, original, variant)

    evidence = comparison_evidence(original, variant)
    total = evidence.scores[0]
    _brief_section(pdf, "Decision summary")
    pdf.set_font("DejaVu", "", 10)
    pdf.multi_cell(0, 5, f"Total ESG index: {total.original} to {total.variant}", align="L")
    pdf.set_x(pdf.l_margin)
    if evidence.method_status != "matching":
        score_note = "Score changes are withheld because the recorded methods or weights are missing or differ."
    elif total.change is None:
        score_note = "Score change is unavailable because a recorded index is missing or invalid."
    else:
        changes = " | ".join(f"{row.label} {row.change or 'unavailable'}" for row in evidence.scores[1:])
        score_note = f"Change: {total.change} points | {changes}"
    pdf.multi_cell(0, 5, score_note, align="L")
    pdf.set_x(pdf.l_margin)

    _brief_section(pdf, "Recorded ESG scores")
    score_widths = (70, 40, 40, 40)
    _brief_row(pdf, ("Score", "Original", "Variant", "Change"), score_widths, header=True)
    for row in evidence.scores:
        _brief_row(pdf, (row.label, row.original, row.variant, row.change or "—"), score_widths)
    left, right = _saved_breakdown(original), _saved_breakdown(variant)
    if left and right and evidence.method_status == "matching":
        def compact(label, points):
            return f"{label} · Env {points[0]} Social {points[1]} Econ {points[2]}"
        _brief_row(pdf, ("Approx. pts", compact("Original", left[1]), compact("Variant", right[1])),
                   (28, 81, 81), header=True)
        pdf.set_font("DejaVu", "", 9)
        pdf.cell(0, 5, f"Duration factors ×{left[0]:g} and ×{right[0]:g}. "
                 "Rounding can affect the sum. Check cost effectiveness separately.")
        pdf.ln(5)

    _brief_section(pdf, "Changed inputs — Repeated inputs excluded" if evidence.excluded_inputs else "Changed inputs")
    _brief_row(pdf, ("Input", "Original", "Variant"), pair_widths, header=True)
    for row in evidence.changes[:7]:
        _brief_row(pdf, (row.label, row.original, row.variant), pair_widths)
    if not evidence.changes:
        empty = "No other changes" if evidence.excluded_inputs else "No differences recorded"
        _brief_row(pdf, (empty, "—", "—"), pair_widths)
    elif len(evidence.changes) > 7:
        _brief_row(pdf, (f"{len(evidence.changes) - 7} more inputs", "See saved comparison", ""), pair_widths)

    _brief_section(pdf, "Checks before deciding")
    pdf.set_font("DejaVu", "", 9)
    for point in evidence.review_points[:3]:
        pdf.cell(0, 5, _fit(pdf, point, 190))
        pdf.ln(5)
    if len(evidence.review_points) > 3 or any(pdf.get_string_width(point) > 188 for point in evidence.review_points[:3]):
        pdf.cell(0, 5, "See the saved comparison for all checks.")
        pdf.ln(5)
    if not evidence.review_points:
        pdf.cell(0, 5, "Verify the recorded reference values and their dates for this project.")
        pdf.ln(5)

    first = _probability_evidence(_mapping(original.calculation_provenance))
    second = _probability_evidence(_mapping(variant.calculation_provenance))
    for label, a, b in (
        ("Recorded methodology", _methodology_name(original), _methodology_name(variant)),
        ("Probability source", _probability_source(first), _probability_source(second)),
        ("Success probability", _probability_text(original.success_probability, include_unit=True),
         _probability_text(variant.success_probability, include_unit=True)),
    ):
        _brief_row(pdf, (label, a, b), pair_widths)

    # Place the warning before allocating the remaining page to reference changes.
    warning = _probability_warning(first, second)
    if warning:
        pdf.set_font("DejaVu", "", 9)
        pdf.cell(0, 5, warning)
        pdf.ln(5)

    _check_glyphs(pdf)
    if evidence.reference_changes:
        _brief_references(pdf, evidence.reference_changes, note)
        _check_glyphs(pdf)

    if note:
        _brief_section(pdf, "Specialist conclusion")
        pdf.set_font("DejaVu", "", 9)
        pdf.multi_cell(0, 5, note, align="L")
        _check_glyphs(pdf, "conclusion")
        pdf.set_x(pdf.l_margin)

    pdf.ln(3)
    pdf.set_font("DejaVu", "", 9)
    pdf.multi_cell(0, 5, "Probability estimates are unvalidated. Both scores are shown as saved.", align="L")
    return _complete_pdf(pdf)
