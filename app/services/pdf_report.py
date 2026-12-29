"""
Project preview and CSRD/ESRS compliance PDF reports.
Uses reportlab (pure Python, no system deps).
"""
from io import BytesIO
from datetime import datetime, timezone
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
from reportlab.lib.units import mm
from reportlab.lib import colors
from reportlab.platypus import (
    SimpleDocTemplate, Paragraph, Spacer, Table, TableStyle,
    PageBreak, KeepTogether,
)
from reportlab.lib.enums import TA_LEFT, TA_CENTER

# SORA earth-tone palette
SORA_GREEN  = colors.HexColor("#15B887")
SORA_DARK   = colors.HexColor("#0a1f17")
SORA_MUTED  = colors.HexColor("#6b7670")
SORA_BG     = colors.HexColor("#f4f7f5")
SORA_BORDER = colors.HexColor("#d0d8d3")

STATUS_COLOR = {
    "ready":   colors.HexColor("#16a34a"),
    "partial": colors.HexColor("#ca8a04"),
    "gap":     colors.HexColor("#dc2626"),
}


def _styles():
    ss = getSampleStyleSheet()
    return {
        "h1":     ParagraphStyle("h1", parent=ss["Heading1"], fontSize=22, textColor=SORA_DARK, spaceAfter=4),
        "sub":    ParagraphStyle("sub", parent=ss["Normal"], fontSize=10, textColor=SORA_MUTED, spaceAfter=14),
        "h2":     ParagraphStyle("h2", parent=ss["Heading2"], fontSize=14, textColor=SORA_DARK, spaceBefore=12, spaceAfter=6),
        "body":   ParagraphStyle("body", parent=ss["Normal"], fontSize=10, leading=14, textColor=SORA_DARK),
        "muted":  ParagraphStyle("muted", parent=ss["Normal"], fontSize=9, textColor=SORA_MUTED),
        "score":  ParagraphStyle("score", parent=ss["Normal"], fontSize=42, textColor=SORA_GREEN, alignment=TA_LEFT, leading=46),
        "footer": ParagraphStyle("footer", parent=ss["Normal"], fontSize=8, textColor=SORA_MUTED, alignment=TA_CENTER),
    }


def _footer(canvas, doc, font="Helvetica"):
    canvas.saveState()
    canvas.setFont(font, 8)
    canvas.setFillColor(SORA_MUTED)
    txt = f"SORA.earth, auto-generated {datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M UTC')}, page {canvas.getPageNumber()}"
    canvas.drawCentredString(A4[0] / 2, 12 * mm, txt)
    canvas.restoreState()


class UnsupportedPreviewText(ValueError):
    """The preview must never silently drop or substitute project text."""


def render_project_preview(project, esg, context, model_version, average) -> bytes:
    """Render the caller's fresh calculation, without writing a project file to disk."""
    from html import escape
    from pathlib import Path
    from app.services.evaluation_provenance import (
        PROJECT_REFERENCES, format_project_number, points_caption, project_points, project_reference_notes,
    )
    from matplotlib import get_data_path
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont

    regular, bold = "SoraPreview", "SoraPreviewBold"
    fonts = Path(get_data_path()) / "fonts" / "ttf"
    for family, filename in ((regular, "DejaVuSans.ttf"), (bold, "DejaVuSans-Bold.ttf")):
        if family not in pdfmetrics.getRegisteredFontNames():
            pdfmetrics.registerFont(TTFont(family, str(fonts / filename)))

    def paragraph(text, size=10, *, strong=False, color=SORA_DARK, before=0):
        font = bold if strong else regular
        widths = pdfmetrics.getFont(font).face.charWidths
        if any(not char.isprintable() or ord(char) not in widths for char in text):
            raise UnsupportedPreviewText()
        style = ParagraphStyle("preview", fontName=font, fontSize=size, leading=size * 1.4,
                               textColor=color, spaceBefore=before, spaceAfter=4)
        return Paragraph(escape(text), style)

    def heading(text):
        return paragraph(text, 12, strong=True, color=colors.HexColor("#09644E"), before=9)

    def band(rows):
        table = Table(rows, colWidths=[(A4[0] - 36 * mm - 12) / 3] * 3)
        table.setStyle(TableStyle([
            ("BACKGROUND", (0, 0), (-1, -1), SORA_BG),
            ("LINEBEFORE", (1, 0), (-1, -1), 0.6, SORA_BORDER),
            ("LEFTPADDING", (0, 0), (-1, -1), 10),
            ("TOPPADDING", (0, 0), (-1, 0), 9),
            ("BOTTOMPADDING", (0, -1), (-1, -1), 8),
        ]))
        return table

    data = {item["name"]: item for item in context["calculation_values"]}
    duration = data["duration_factor"]["value"]
    weights = context["weights"]
    points = None
    if (context["methodology_id"] == "sora-esg-project-v1"
            and context.get("calculation_kind") == "project_formula_with_experimental_model"):
        points = project_points(weights, duration, [
            esg["environment_score"], esg["social_score"], esg["economic_score"]
        ], esg["total_score"], months=project.duration_months)
    country = project.region if project.region and project.region != "Europe" else "Country unspecified"
    category = project.category if "category" in project.model_fields_set else None
    story = [
        paragraph("SORA.Earth   /   PROJECT ASSESSMENT     •     PREVIEW", 9, strong=True),
        paragraph(project.name, 19, strong=True),
        paragraph(f"{country}    /    {category or 'Category unspecified'}"),
        Spacer(1, 5),
        band([
            [paragraph(label, 9) for label in ("ESG score", "Risk level", "Model estimate")],
            [paragraph(value, 16, strong=True) for value in (
                f"{esg['total_score']}/100", esg["risk_level"], f"{esg['success_probability']:.2f}%",
            )],
        ]),
        heading("How to use this estimate"),
        paragraph("The RandomForest estimate is experimental and unvalidated against independent "
                  "project outcomes. It cannot confirm success or replace expert review."),
        paragraph(f"Model version: {model_version}", 9),
    ]
    if average is not None:
        story.append(paragraph(f"Additional comparison: RandomForest and neural network average {average:.2f}%. "
                               "This average does not determine the risk level.", 9))
    story.extend([
        heading("Submitted project inputs"),
        paragraph(f"Budget: ${format_project_number(project.budget)} USD    /    Duration: {project.duration_months} months"),
        paragraph(f"CO2 reduction: {format_project_number(project.co2_reduction)} tons/year    /    "
                  f"Social impact: {format_project_number(project.social_impact)}/10"),
        heading("Score calculation"),
        paragraph("    +    ".join(
            f"{key.title()} {esg[key + '_score']} × {weights[key]:.0%}"
            for key in ("environment", "social", "economic")
        )),
        paragraph(f"The weighted sum is multiplied by {duration} for duration. "
                  "Components are rounded for display. The estimate is separate from the score.", 9),
        *([paragraph(points_caption(points), 9)] if points else []),
        paragraph(f"Method: {context['methodology_id']}    /    Benchmark: {context['benchmark_country']}", 9),
        heading("Points to review"),
    ])
    for index, recommendation in enumerate(esg["recommendations"], 1):
        story.append(paragraph(f"{index}. {recommendation}", 9))
    # Use the same frozen inputs as the calculation, even if a catalogue reloads during rendering.
    source_rows = []
    for key, label in PROJECT_REFERENCES.items():
        field = data[key]
        source = field.get("source") or "Source unknown"
        series = field.get("series")
        period = field.get("period") or "Period unknown"
        date = field.get("retrieved_at")
        date_label = f"Retrieved {date}" if date else "Retrieval date unknown"
        value = field.get("value")
        reading = f"{value} {field.get('unit') or ''}".strip() if value is not None else "Not recorded"
        source_rows.append([
            [paragraph(label, 8.5, strong=True), paragraph(reading, 8.5)],
            [paragraph(f"{source} · {series}" if series else source, 8.5),
             paragraph(f"{period}   /   {date_label}", 8.5)],
        ])
    sources = Table(source_rows, colWidths=[175, A4[0] - 36 * mm - 12 - 175])
    sources.setStyle(TableStyle([
        ("ROWBACKGROUNDS", (0, 0), (-1, -1), [SORA_BG, colors.white]),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("TOPPADDING", (0, 0), (-1, -1), 2),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 2),
    ]))
    notes = project_reference_notes(context["benchmark_country"], context["calculation_values"])
    story.append(KeepTogether([
        heading("Country data: benchmark sources"), sources,
        *(paragraph(note, 8.5, before=2) for note in notes),
    ]))

    buffer = BytesIO()
    doc = SimpleDocTemplate(buffer, pagesize=A4, leftMargin=18*mm, rightMargin=18*mm,
                            topMargin=15*mm, bottomMargin=18*mm,
                            title="Project assessment preview", author="SORA.Earth")

    def preview_footer(canvas, document):
        _footer(canvas, document, regular)

    doc.build(story, onFirstPage=preview_footer, onLaterPages=preview_footer)
    return buffer.getvalue()


def render_compliance_pdf(project: dict, result: dict) -> bytes:
    """
    project: {project_name, country, category, budget_usd, ...}
    result:  {score, status, framework, audit_ready, categories: [...], recommended_actions: [...]}
    """
    buf = BytesIO()
    doc = SimpleDocTemplate(
        buf, pagesize=A4,
        leftMargin=20 * mm, rightMargin=20 * mm,
        topMargin=20 * mm, bottomMargin=22 * mm,
        title=f"CSRD/ESRS Report - {project.get('project_name', 'Project')}",
        author="SORA.earth",
    )
    s = _styles()
    story = []

    # ---- Header
    story.append(Paragraph("SORA.earth - CSRD/ESRS Compliance Report", s["h1"]))
    story.append(Paragraph(
        f"Framework: {result.get('framework', 'Post-Omnibus I (2026)')}, "
        f"generated {datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M UTC')}",
        s["sub"],
    ))

    # ---- Score box
    score = result.get("score", 0)
    status = result.get("status", "gap")
    audit_ready = "yes" if result.get("audit_ready") else "no"
    score_color = STATUS_COLOR.get(status, SORA_MUTED)

    score_table = Table([
        [
            Paragraph(f"<font color='{score_color.hexval()}'>{score}</font><font size='14' color='#6b7670'>/100</font>", s["score"]),
            [
                Paragraph(f"<b>Project:</b> {project.get('project_name', '')}", s["body"]),
                Paragraph(f"<b>Country:</b> {project.get('country', '')}", s["body"]),
                Paragraph(f"<b>Category:</b> {project.get('category', '')}", s["body"]),
                Paragraph(f"<b>Status:</b> <font color='{score_color.hexval()}'>{status.upper()}</font>", s["body"]),
                Paragraph(f"<b>Audit-ready:</b> {audit_ready}", s["body"]),
            ],
        ]
    ], colWidths=[60 * mm, 110 * mm])
    score_table.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, -1), SORA_BG),
        ("BOX", (0, 0), (-1, -1), 0.5, SORA_BORDER),
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("LEFTPADDING", (0, 0), (-1, -1), 14),
        ("RIGHTPADDING", (0, 0), (-1, -1), 14),
        ("TOPPADDING", (0, 0), (-1, -1), 14),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 14),
    ]))
    story.append(score_table)
    story.append(Spacer(1, 6 * mm))

    # ---- Project parameters
    story.append(Paragraph("Project parameters", s["h2"]))
    params = [
        ["Budget (USD)", f"{project.get('budget_usd', 0):,}"],
        ["CO2 reduction (t/y)", f"{project.get('co2_reduction_tons_per_year', 0)}"],
        ["Social impact (1-10)", f"{project.get('social_impact_score', 0)}"],
        ["Duration (months)", f"{project.get('project_duration_months', 0)}"],
    ]
    pt = Table(params, colWidths=[60 * mm, 110 * mm])
    pt.setStyle(TableStyle([
        ("FONTSIZE", (0, 0), (-1, -1), 10),
        ("TEXTCOLOR", (0, 0), (0, -1), SORA_MUTED),
        ("LINEBELOW", (0, 0), (-1, -1), 0.25, SORA_BORDER),
        ("LEFTPADDING", (0, 0), (-1, -1), 6),
        ("RIGHTPADDING", (0, 0), (-1, -1), 6),
        ("TOPPADDING", (0, 0), (-1, -1), 5),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 5),
    ]))
    story.append(pt)

    # ---- ESRS categories
    story.append(Paragraph("ESRS categories", s["h2"]))
    cat_rows = [["Category", "Score", "Status", "Notes"]]
    for c in result.get("categories", []):
        notes = "; ".join((c.get("findings") or [])[:2]) or "-"
        if len(notes) > 90:
            notes = notes[:87] + "..."
        cat_rows.append([
            c.get("name", ""),
            str(c.get("score", "-")),
            (c.get("status") or "").upper(),
            notes,
        ])
    ct = Table(cat_rows, colWidths=[40 * mm, 18 * mm, 22 * mm, 90 * mm])
    ct.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, 0), SORA_DARK),
        ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
        ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
        ("FONTSIZE", (0, 0), (-1, -1), 9),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("ALIGN", (1, 1), (2, -1), "CENTER"),
        ("ROWBACKGROUNDS", (0, 1), (-1, -1), [colors.white, SORA_BG]),
        ("LINEBELOW", (0, 0), (-1, -1), 0.25, SORA_BORDER),
        ("LEFTPADDING", (0, 0), (-1, -1), 6),
        ("RIGHTPADDING", (0, 0), (-1, -1), 6),
        ("TOPPADDING", (0, 0), (-1, -1), 6),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 6),
    ]))
    story.append(ct)

    # ---- Recommended actions
    actions = result.get("recommended_actions", [])
    if actions:
        story.append(Paragraph("Recommended actions", s["h2"]))
        for i, a in enumerate(actions[:10], 1):
            text = a if isinstance(a, str) else a.get("description") or a.get("action") or str(a)
            story.append(Paragraph(f"{i}. {text}", s["body"]))
            story.append(Spacer(1, 2 * mm))

    # ---- Disclaimer
    story.append(Spacer(1, 8 * mm))
    story.append(Paragraph(
        "This report is automatically generated by SORA.earth ML platform based on the project parameters submitted. "
        "It is intended as a pre-audit gap analysis and does not constitute a formal audit opinion under CSRD.",
        s["muted"],
    ))

    doc.build(story, onFirstPage=_footer, onLaterPages=_footer)
    return buf.getvalue()
