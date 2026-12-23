from __future__ import annotations

import re
import zipfile
from datetime import datetime
from pathlib import Path
from typing import Any
from xml.sax.saxutils import escape

_ILLEGAL_XML_CHARS_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")

# Exact 14-row x 4-column layout from Test Audit.docx
LOAN_SUMMARY_ROWS: list[tuple[tuple[str, str], tuple[str, str]]] = [
    (("Loan Number", "loan_number"), ("LE Issued Date", "le_issued_date")),
    (("Agency Case No", "agency_case_no"), ("CD Received Date", "cd_received_date")),
    (("Application Date", "application_date"), ("Close Date", "close_date")),
    (("Approval Date", "approval_date"), ("Originator", "originator")),
    (("Borrower I & Borrower II", "borrower_names"), ("Lender", "lender")),
    (("Property", "property_address"), ("Title / Escrow", "title_escrow")),
    (("Sales Price", "sales_price"), ("Processor", "processor")),
    (("Loan Amount (1st MTG)", "loan_amount"), ("Underwriter", "underwriter")),
    (("Appraised Value", "appraised_value"), ("Appraiser", "appraiser")),
    (("Loan Type", "loan_type"), ("Credit Score", "credit_score")),
    (("LTV / CLTV", "ltv_cltv"), ("Ratios (Front/Back)", "ratios_front_back")),
    (("Rate", "interest_rate"), ("Auto Underwriting", "auto_underwriting")),
    (("Term/Months", "term_months"), ("Occupancy Check", "occupancy_check")),
    (("Occupancy Status", "occupancy_status"), ("QM Status", "qm_status")),
]


def _xml_text(value: Any) -> str:
    if value is None:
        return ""
    s = str(value)
    s = _ILLEGAL_XML_CHARS_RE.sub("", s)
    return escape(s)


def _display_val(value: Any) -> str:
    if value is None:
        return "—"
    s = str(value).strip()
    return s if s else "—"


def _paragraph_xml(
    text: str = "",
    *,
    bold: bool = False,
    color: str | None = None,
    size_half_pt: int | None = None,
    align: str | None = None,
    space_before: int | None = None,
    space_after: int | None = None,
    font: str = "Calibri",
) -> str:
    p_pr_parts: list[str] = []
    if align:
        p_pr_parts.append(f'<w:jc w:val="{align}"/>')
    if space_before is not None or space_after is not None:
        before_attr = f' w:before="{space_before}"' if space_before is not None else ""
        after_attr = f' w:after="{space_after}"' if space_after is not None else ""
        p_pr_parts.append(f"<w:spacing{before_attr}{after_attr}/>")
    p_pr = f"<w:pPr>{''.join(p_pr_parts)}</w:pPr>" if p_pr_parts else ""

    if not text:
        return f"<w:p>{p_pr}</w:p>"

    r_pr_parts: list[str] = [f'<w:rFonts w:ascii="{font}" w:hAnsi="{font}" w:cs="{font}"/>']
    if bold:
        r_pr_parts.append("<w:b/>")
    if color:
        r_pr_parts.append(f'<w:color w:val="{color}"/>')
    if size_half_pt:
        r_pr_parts.append(f'<w:sz w:val="{size_half_pt}"/><w:szCs w:val="{size_half_pt}"/>')
    r_pr = f"<w:rPr>{''.join(r_pr_parts)}</w:rPr>"

    return (
        f"<w:p>{p_pr}"
        f'<w:r>{r_pr}<w:t xml:space="preserve">{_xml_text(text)}</w:t></w:r>'
        f"</w:p>"
    )


def _labeled_paragraph_xml(
    label: str,
    body: str,
    *,
    space_after: int = 160,
    font: str = "Calibri",
) -> str:
    r_font = f'<w:rFonts w:ascii="{font}" w:hAnsi="{font}" w:cs="{font}"/>'
    return (
        f'<w:p><w:pPr><w:spacing w:after="{space_after}"/></w:pPr>'
        f'<w:r><w:rPr>{r_font}<w:b/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>'
        f'<w:t xml:space="preserve">{_xml_text(label)}</w:t></w:r>'
        f'<w:r><w:rPr>{r_font}<w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>'
        f'<w:t xml:space="preserve">{_xml_text(body)}</w:t></w:r>'
        f"</w:p>"
    )


def _cell_xml(text: str, *, bold: bool = False) -> str:
    r_pr_parts = ['<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/>']
    if bold:
        r_pr_parts.append("<w:b/>")
    r_pr_parts.append('<w:sz w:val="20"/><w:szCs w:val="20"/>')
    r_pr = f"<w:rPr>{''.join(r_pr_parts)}</w:rPr>"

    return (
        "<w:tc>"
        "<w:tcPr>"
        '<w:tcW w:w="2160" w:type="dxa"/>'
        "<w:tcMar>"
        '<w:top w:w="50" w:type="dxa"/>'
        '<w:left w:w="100" w:type="dxa"/>'
        '<w:bottom w:w="50" w:type="dxa"/>'
        '<w:right w:w="100" w:type="dxa"/>'
        "</w:tcMar>"
        "</w:tcPr>"
        '<w:p><w:pPr><w:spacing w:after="0"/></w:pPr>'
        f'<w:r>{r_pr}<w:t xml:space="preserve">{_xml_text(text)}</w:t></w:r>'
        "</w:p>"
        "</w:tc>"
    )


def _build_loan_summary_table_xml(loan_summary: dict[str, Any]) -> str:
    rows_xml: list[str] = []
    for (left_label, left_key), (right_label, right_key) in LOAN_SUMMARY_ROWS:
        left_val = _display_val(loan_summary.get(left_key))
        right_val = _display_val(loan_summary.get(right_key))
        rows_xml.append(
            "<w:tr>"
            f"{_cell_xml(left_label, bold=False)}"
            f"{_cell_xml(left_val, bold=False)}"
            f"{_cell_xml(right_label, bold=False)}"
            f"{_cell_xml(right_val, bold=False)}"
            "</w:tr>"
        )

    return (
        "<w:tbl>"
        "<w:tblPr>"
        '<w:tblStyle w:val="TableGrid"/>'
        '<w:tblW w:w="8640" w:type="dxa"/>'
        '<w:tblBorders>'
        '<w:top w:val="single" w:sz="4" w:space="0" w:color="000000"/>'
        '<w:left w:val="single" w:sz="4" w:space="0" w:color="000000"/>'
        '<w:bottom w:val="single" w:sz="4" w:space="0" w:color="000000"/>'
        '<w:right w:val="single" w:sz="4" w:space="0" w:color="000000"/>'
        '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="000000"/>'
        '<w:insideV w:val="single" w:sz="4" w:space="0" w:color="000000"/>'
        "</w:tblBorders>"
        '<w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="1" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/>'
        "</w:tblPr>"
        "<w:tblGrid>"
        '<w:gridCol w:w="2160"/>'
        '<w:gridCol w:w="2160"/>'
        '<w:gridCol w:w="2160"/>'
        '<w:gridCol w:w="2160"/>'
        "</w:tblGrid>"
        f"{''.join(rows_xml)}"
        "</w:tbl>"
    )


def _format_finding_heading(row: dict[str, Any], cols: list[str], idx: int) -> str:
    area = ""
    if cols:
        area = str(row.get(cols[0]) or "").strip()
    if not area or area == "—":
        area = str(row.get("field_path") or f"Audit Finding {idx}").strip()

    code = str(row.get("_defect_code") or "").strip()
    if code and code.upper() not in area.upper():
        return f"{area} – {code}"
    return area


def _format_finding_narrative(row: dict[str, Any], cols: list[str]) -> str:
    if cols:
        parts: list[str] = []
        # Skip the first column (used as title) unless it's the only substantive info
        for col in cols[1:]:
            val = str(row.get(col) or "").strip()
            if not val or val == "—":
                continue
            col_lower = col.lower()
            if "issue" in col_lower or "finding" in col_lower or "description" in col_lower or "detail" in col_lower or "explanation" in col_lower:
                parts.append(val)
            elif "guideline" in col_lower or "reference" in col_lower or "citation" in col_lower:
                parts.append(f"Guideline Referenced: {val}.")
            elif "document" in col_lower:
                parts.append(f"Document Checked: {val}.")
            elif "quote" in col_lower or "evidence" in col_lower or "data point" in col_lower:
                parts.append(f"Evidence / Data Point: {val}.")
            else:
                parts.append(f"{col}: {val}.")
        if parts:
            return " ".join(parts)

    explanation = str(row.get("explanation") or "").strip()
    if explanation:
        return explanation

    fallback_parts = [
        f"{k}: {v}"
        for k, v in row.items()
        if not k.startswith("_") and v and str(v).strip() not in {"", "—"}
    ]
    return " ".join(fallback_parts) or "Review required based on audit evidence."


def _format_finding_summary(row: dict[str, Any], cols: list[str]) -> str:
    explicit_summary = str(row.get("_finding_summary") or "").strip()
    if explicit_summary:
        return explicit_summary

    issue_text = ""
    for col in cols:
        cl = col.lower()
        if any(k in cl for k in ["issue", "finding", "summary", "explanation", "deficiency", "exception"]):
            val = str(row.get(col) or "").strip()
            if val and val != "—":
                issue_text = val
                break

    if not issue_text:
        issue_text = str(row.get("explanation") or "").strip()
    if not issue_text and cols:
        for col in cols:
            val = str(row.get(col) or "").strip()
            if val and val != "—":
                issue_text = val
                break

    if not issue_text:
        return "Review and resolve this quality control finding."

    # Keep concise first sentence
    first_sentence = re.split(r"(?<=[.!?])\s+", issue_text.strip())[0]
    if len(first_sentence) > 220:
        first_sentence = first_sentence[:217].rstrip() + "..."
    return first_sentence


def _build_content_types_xml() -> str:
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
        '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
        "</Types>"
    )


def _build_root_rels_xml() -> str:
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
        "</Relationships>"
    )


def _build_document_rels_xml() -> str:
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
        "</Relationships>"
    )


def _build_styles_xml() -> str:
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        '<w:docDefaults>'
        '<w:rPrDefault><w:rPr>'
        '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/>'
        '<w:sz w:val="22"/><w:szCs w:val="22"/>'
        "</w:rPr></w:rPrDefault>"
        '<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault>'
        "</w:docDefaults>"
        '<w:style w:type="paragraph" w:default="1" w:styleId="Normal">'
        '<w:name w:val="Normal"/>'
        "</w:style>"
        '<w:style w:type="table" w:styleId="TableGrid">'
        '<w:name w:val="Table Grid"/>'
        '<w:tblPr>'
        '<w:tblBorders>'
        '<w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
        '<w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
        '<w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
        '<w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
        '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
        '<w:insideV w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
        "</w:tblBorders>"
        "</w:tblPr>"
        "</w:style>"
        "</w:styles>"
    )


def generate_docx_audit_report(
    audit_data: dict[str, Any],
    extracted_data: Any,
    file_name: str | None,
    output_path: Path,
) -> Path:
    """Generate a Word (.docx) report strictly matching the Test Audit.docx format."""
    loan_summary = audit_data.get("loan_summary")
    if not isinstance(loan_summary, dict):
        loan_summary = {}

    cols = [str(c) for c in (audit_data.get("columns") or []) if str(c).strip()]
    all_rows = [
        r for r in (audit_data.get("rows") or [])
        if isinstance(r, dict)
    ]

    # Prefer actionable exceptions/missing/review findings in Quality Control Results
    qc_rows = [
        r for r in all_rows
        if str(r.get("_status") or "").strip().upper() not in {"PASS", "N/A"}
    ]

    # Fall back to legacy findings if dynamic rows were empty
    legacy_findings = [
        f for f in (audit_data.get("findings") or [])
        if isinstance(f, dict) and str(f.get("status") or "").upper() != "MATCH"
    ]

    body_parts: list[str] = []

    # Title matching Test Audit.docx exactly
    body_parts.append(
        _paragraph_xml(
            "Individual Loan Summary (AUDIT)",
            bold=True,
            color="1F4E78",
            size_half_pt=28,
            align="center",
            space_after=160,
        )
    )

    # 14x4 Individual Loan Summary Table
    body_parts.append(_build_loan_summary_table_xml(loan_summary))

    # Spacer + Section Heading
    body_parts.append(
        _paragraph_xml(
            "Quality Control Results",
            bold=True,
            size_half_pt=24,
            space_before=240,
            space_after=120,
        )
    )

    if qc_rows:
        for idx, row in enumerate(qc_rows, start=1):
            heading = _format_finding_heading(row, cols, idx)
            risk_label = str(row.get("_risk_label") or "(2) Moderate").strip()
            narrative = _format_finding_narrative(row, cols)
            finding_summary = _format_finding_summary(row, cols)

            body_parts.append(
                _paragraph_xml(
                    heading,
                    bold=True,
                    size_half_pt=22,
                    space_before=160,
                    space_after=60,
                )
            )
            body_parts.append(
                _paragraph_xml(
                    risk_label,
                    bold=True,
                    size_half_pt=22,
                    space_after=60,
                )
            )
            body_parts.append(
                _paragraph_xml(
                    narrative,
                    bold=False,
                    size_half_pt=22,
                    space_after=80,
                )
            )
            body_parts.append(
                _labeled_paragraph_xml(
                    "Finding Summary: ",
                    finding_summary,
                    space_after=200,
                )
            )
    elif legacy_findings:
        for idx, f in enumerate(legacy_findings, start=1):
            area = str(f.get("field_path") or f"Audit Finding {idx}").strip()
            code = str(f.get("_defect_code") or "").strip()
            heading = f"{area} – {code}" if code and code.upper() not in area.upper() else area
            risk_label = str(f.get("_risk_label") or "(2) Moderate").strip()
            narrative = str(f.get("explanation") or "Discrepancy identified during post-closing review.").strip()
            summary = _format_finding_summary(f, [])

            body_parts.append(
                _paragraph_xml(heading, bold=True, size_half_pt=22, space_before=160, space_after=60)
            )
            body_parts.append(
                _paragraph_xml(risk_label, bold=True, size_half_pt=22, space_after=60)
            )
            body_parts.append(
                _paragraph_xml(narrative, bold=False, size_half_pt=22, space_after=80)
            )
            body_parts.append(
                _labeled_paragraph_xml("Finding Summary: ", summary, space_after=200)
            )
    else:
        overall_risk_label = str(audit_data.get("overall_risk_label") or "(1) Low")
        body_parts.append(
            _paragraph_xml(
                f"Overall Risk Rating: {overall_risk_label}",
                bold=True,
                size_half_pt=22,
                space_before=120,
                space_after=80,
            )
        )
        body_parts.append(
            _paragraph_xml(
                "No quality control exceptions were identified during this audit.",
                bold=False,
                size_half_pt=22,
                space_after=120,
            )
        )
        if audit_data.get("summary"):
            body_parts.append(
                _labeled_paragraph_xml("Finding Summary: ", str(audit_data["summary"]), space_after=160)
            )

    # US Letter page setup with 1-inch margins (1440 twips) -> 9360 usable width (table is 8640 centered/aligned)
    sect_pr = (
        "<w:sectPr>"
        '<w:pgSz w:w="12240" w:h="15840"/>'
        '<w:pgMar w:top="1080" w:right="1080" w:bottom="1080" w:left="1080" w:header="720" w:footer="720" w:gutter="0"/>'
        "</w:sectPr>"
    )

    document_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        f"<w:body>{''.join(body_parts)}{sect_pr}</w:body>"
        "</w:document>"
    )

    output_path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(output_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", _build_content_types_xml())
        zf.writestr("_rels/.rels", _build_root_rels_xml())
        zf.writestr("word/_rels/document.xml.rels", _build_document_rels_xml())
        zf.writestr("word/styles.xml", _build_styles_xml())
        zf.writestr("word/document.xml", document_xml)

    return output_path
