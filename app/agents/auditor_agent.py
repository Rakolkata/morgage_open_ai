from __future__ import annotations

import json
import logging
import re
from typing import Any

from app.agents.base_agent import BaseAgent
from app.agents.schemas import AuditFinding, AuditResult, DynamicAuditOutput
from app.llm import LLMClient
from app.prompt_library import extract_columns_from_text
from app.services.export_service import create_audit_exports
from app.services.risk_service import score_audit_rows

logger = logging.getLogger(__name__)


_LOAN_SUMMARY_FIELD_ALIASES: dict[str, list[str]] = {
    "loan_number": ["loan number", "loan no", "loan #", "loan id"],
    "agency_case_no": ["agency case no", "agency case", "fha case", "va case", "case number", "case no"],
    "application_date": ["application date", "app date", "1003 date"],
    "approval_date": ["approval date", "underwriting approval date"],
    "borrower_names": ["borrower i & borrower ii", "borrower name", "borrower full name", "borrower(s)", "borrower"],
    "property_address": ["subject property", "property address", "property"],
    "sales_price": ["sales price", "purchase price", "sale price"],
    "loan_amount": ["loan amount (1st mtg)", "base loan amount", "loan amount", "note amount"],
    "appraised_value": ["appraised value", "appraisal value"],
    "loan_type": ["loan type", "loan program", "mortgage type"],
    "ltv_cltv": ["ltv / cltv", "ltv/cltv", "ltv", "cltv"],
    "interest_rate": ["note interest rate", "interest rate", "rate"],
    "term_months": ["term/months", "loan term / amortization", "loan term", "term"],
    "occupancy_status": ["occupancy status", "occupancy type", "occupancy"],
    "le_issued_date": ["le issued date", "loan estimate date", "le date"],
    "cd_received_date": ["cd received date", "closing disclosure date", "cd date", "cd issued date"],
    "close_date": ["close date", "closing date", "settlement date", "disbursement date"],
    "originator": ["originator", "loan originator", "loan officer", "lo name"],
    "lender": ["lender name", "lender", "creditor"],
    "title_escrow": ["title / escrow", "title company", "settlement agent", "escrow company"],
    "processor": ["processor"],
    "underwriter": ["underwriter"],
    "appraiser": ["appraiser"],
    "credit_score": ["credit score", "fico", "qualifying score", "representative credit score"],
    "ratios_front_back": ["ratios (front/back)", "dti", "debt-to-income", "ratios"],
    "auto_underwriting": ["auto underwriting", "aus", "du/lp", "gus"],
    "occupancy_check": ["occupancy check"],
    "qm_status": ["qm status", "qualified mortgage", "atr/qm"],
}


def _build_loan_summary_from_sources(
    llm_summary: Any,
    extracted_data: Any,
    loan_type_fallback: str | None = None,
) -> dict[str, str | None]:
    summary_dict: dict[str, str | None] = {k: None for k in _LOAN_SUMMARY_FIELD_ALIASES}

    if llm_summary is not None:
        raw_llm = (
            llm_summary.model_dump()
            if hasattr(llm_summary, "model_dump")
            else (llm_summary if isinstance(llm_summary, dict) else {})
        )
        for key in _LOAN_SUMMARY_FIELD_ALIASES:
            val = raw_llm.get(key)
            if val is not None and str(val).strip() and str(val).strip().lower() not in {"null", "none", "n/a", "—", "-"}:
                summary_dict[key] = str(val).strip()

    # Fallback merge from extracted_data fields
    ext_items: list[dict[str, Any]] = []
    if isinstance(extracted_data, dict):
        maybe_fields = extracted_data.get("extracted_fields") or extracted_data.get("fields")
        if isinstance(maybe_fields, list):
            ext_items = [x for x in maybe_fields if isinstance(x, dict)]
        else:
            for k, v in extracted_data.items():
                if v is not None and not isinstance(v, (dict, list)):
                    ext_items.append({"field_path": str(k), "value": str(v)})
    elif isinstance(extracted_data, list):
        ext_items = [x for x in extracted_data if isinstance(x, dict)]

    for item in ext_items:
        f_name = str(item.get("field_path") or "").strip().lower()
        f_val = item.get("value")
        if not f_name or f_val is None:
            continue
        val_str = str(f_val).strip()
        if not val_str or val_str.lower() in {"null", "none", "not supplied", "not provided", "not found", "n/a", "—"}:
            continue

        for target_key, aliases in _LOAN_SUMMARY_FIELD_ALIASES.items():
            if summary_dict.get(target_key):
                continue
            if any(alias in f_name for alias in aliases):
                summary_dict[target_key] = val_str
                break

    if not summary_dict.get("loan_type") and loan_type_fallback and loan_type_fallback.lower() != "general":
        summary_dict["loan_type"] = loan_type_fallback

    return summary_dict


def _infer_row_status(cells: list[str], raw_status: str = "") -> str:
    s = (raw_status or "").strip().upper()
    joined = " ".join(c.lower() for c in cells)

    if "no audit issues found" in joined or "no issues found" in joined:
        return "PASS"

    if s in {"PASS", "MATCH", "OK", "CLEAR"}:
        return "PASS"
    if s in {"MISSING", "MISSING_IN_DOCUMENT", "MISSING_IN_EXTRACTION"}:
        return "MISSING"
    if s == "N/A":
        return "N/A"
    if s in {"ISSUE", "MISMATCH", "NEGATIVE", "EXCEPTION", "FAIL"}:
        return "ISSUE"

    if any(k in joined for k in ["missing", "not provided", "not present", "absent", "not found"]):
        return "MISSING"
    if any(k in joined for k in ["no issue", "compliant", "verified", "matches ", "pass", "within tolerance"]):
        return "PASS"
    if any(k in joined for k in ["n/a", "not applicable"]):
        return "N/A"
    if any(k in joined for k in ["mismatch", "violation", "exceed", "defect", "discrepancy", "red flag", "error", "fail", "overstated", "understated"]):
        return "ISSUE"

    return "REVIEW_REQUIRED"


def _parse_markdown_table(text: str, fallback_columns: list[str]) -> tuple[list[str], list[dict[str, Any]]]:
    """Parse a Markdown pipe-delimited table into columns and row dicts."""
    lines = [ln.strip() for ln in (text or "").splitlines() if "|" in ln]
    table_lines: list[list[str]] = []
    for ln in lines:
        # Skip separator rows like | :--- | :--- |
        stripped = ln.strip("|").strip()
        if stripped and re.fullmatch(r"[\s|:\-]+", ln):
            continue
        cells = [c.strip() for c in ln.strip("|").split("|")]
        if len(cells) >= 2:
            table_lines.append(cells)

    if len(table_lines) >= 2:
        headers = [re.sub(r"^\d+\.\s*", "", h).strip() for h in table_lines[0]]
        data_rows = table_lines[1:]
        return headers, [
            {"cells": r, "status": _infer_row_status(r)}
            for r in data_rows
        ]

    return fallback_columns, []


_parse_columns_from_prompt = extract_columns_from_text


class AuditorAgent(BaseAgent):

    def __init__(self, llm: LLMClient | Any = None):

        default_system_prompt = """
You are a Senior Mortgage Post-Closing Auditor.
Execute the exact audit prompt selected by the Orchestrator against the provided source document and extracted data.
Evaluate only real evidence from the document and extracted fields; never fabricate static placeholder findings.
""".strip()

        super().__init__(
            llm=llm,
            name="Auditor Agent",
            system_prompt=default_system_prompt,
            output_schema=DynamicAuditOutput
        )

    async def audit(
        self,
        extracted_data: Any,
        document_content: str | None = None,
        prompt: str = "",
        file_name: str | None = None,
        base_url: str = "",
        selected_prompt_info: dict[str, Any] | None = None,
        rag_context: dict[str, Any] | None = None,
        pc_checklists: list[dict[str, Any]] | None = None,
    ) -> AuditResult:

        prompt_info = selected_prompt_info or {}
        selected_key = prompt_info.get("prompt_key") or "Custom Audit Prompt"
        selected_label = prompt_info.get("prompt_label") or ""
        loan_type = prompt_info.get("detected_loan_type") or prompt_info.get("loan_type") or "General"
        transaction_type = prompt_info.get("detected_transaction_type") or prompt_info.get("transaction_type") or "General"
        orchestrator_reasoning = prompt_info.get("reasoning") or ""
        is_custom_prompt = bool(prompt_info.get("is_custom_prompt"))
        audit_prompt_text = (
            prompt_info.get("prompt_text")
            or prompt
            or ""
        ).strip()
        fallback_cols = list(
            prompt_info.get("columns")
            or [
                "Audit Area",
                "Document Checked",
                "Issue Found",
                "Guideline Referenced",
                "Exact Quote/Data Point",
            ]
        )
        expected_columns: list[str] = (
            _parse_columns_from_prompt(audit_prompt_text, fallback=fallback_cols)
            if (is_custom_prompt or not prompt_info.get("columns"))
            else fallback_cols
        )

        # Normalize extracted_data representation for LLM context
        try:
            ext_str = (
                extracted_data
                if isinstance(extracted_data, str)
                else json.dumps(extracted_data, indent=2, ensure_ascii=False, default=str)
            )
        except Exception:
            ext_str = str(extracted_data)

        doc_str = (document_content if document_content is not None else ext_str) or ""
        if len(doc_str) > 12000:
            doc_str = doc_str[:12000] + "\n\n[... source document truncated for context budget ...]"

        rag_ctx = rag_context if isinstance(rag_context, dict) else {}
        rag_chunks = rag_ctx.get("guidelines") if isinstance(rag_ctx.get("guidelines"), list) else []
        rag_status = str(rag_ctx.get("rag_status") or "").strip() or None
        rag_confidence = rag_ctx.get("confidence")
        compliance_escalation = bool(rag_ctx.get("compliance_escalation"))
        used_baseline_fallback = bool(rag_ctx.get("used_baseline_fallback"))

        rag_block = ""
        if rag_chunks:
            formatted_rules: list[str] = []
            for idx, item in enumerate(rag_chunks[:8], start=1):
                if not isinstance(item, dict):
                    continue
                src = item.get("source_title") or "US Guideline"
                sec = item.get("section_ref") or ""
                url = item.get("source_url") or ""
                txt = item.get("chunk_text") or ""
                score = item.get("score")
                header = f"[{idx}] {src}" + (f" | {sec}" if sec else "") + (f" ({url})" if url else "")
                if score is not None:
                    header += f" [score={score}]"
                formatted_rules.append(f"{header}\n{txt}")
            if formatted_rules:
                escalation_note = (
                    "\nNOTE: Low RAG confidence triggered Default US Baseline Rules fallback; flag compliance review if needed.\n"
                    if compliance_escalation or used_baseline_fallback
                    else ""
                )
                rag_block = (
                    "\n\n=== GROUNDED US MORTGAGE GUIDELINES (RAG SERVICE) ===\n"
                    f"{escalation_note}"
                    + "\n\n".join(formatted_rules)
                    + "\n=== END GROUNDED US GUIDELINES ==="
                )

        # Inject the Orchestrator-selected audit prompt + grounded RAG guidelines directly into Auditor instructions
        dynamic_system_prompt = f"""
You are the Auditor Agent executing the specific audit protocol selected by the Orchestrator Agent.

=== SELECTED AUDIT PROMPT ({selected_key}) ===
{audit_prompt_text}
=== END SELECTED AUDIT PROMPT ==={rag_block}

EXECUTION INSTRUCTIONS:
1. Follow EVERY routing instruction, phase, check, and guideline specified inside the SELECTED AUDIT PROMPT above.
2. Ground your findings and regulatory citations (`Guideline Referenced` / citations) in the GROUNDED US MORTGAGE GUIDELINES above when present.
3. Base your entire audit strictly on the SOURCE DOCUMENT EVIDENCE and EXTRACTED DATA provided below. Do NOT invent generic or static results; cite actual values, document names, page numbers, missing items, or discrepancies found in THIS specific file.
4. Set `columns` to EXACTLY these {len(expected_columns)} columns in exact left-to-right order:
   {json.dumps(expected_columns)}
5. Populate `rows` so each row corresponds to a check/phase/issue from the SELECTED AUDIT PROMPT, with `cells` containing exactly {len(expected_columns)} strings aligning 1-to-1 with `columns`.
6. Set each row's `status` to one of: "ISSUE", "PASS", "MISSING", "N/A", "REVIEW_REQUIRED".
7. Provide a concise `summary` describing what was audited under this prompt and set `verdict` ("PASSED", "EXCEPTIONS_FOUND", or "REVIEW_REQUIRED").
8. Populate `loan_summary` strictly from real values present in the SOURCE DOCUMENT EVIDENCE and EXTRACTED DATA (use null for any field not present; NEVER fabricate values).

Return ONLY structured JSON matching DynamicAuditOutput.
""".strip()

        user_parts = [
            f"### DOCUMENT FILENAME:\n{file_name or 'Uploaded Document'}",
            f"### EXTRACTED DATA:\n{ext_str}",
            f"### SOURCE DOCUMENT EVIDENCE:\n{doc_str}",
        ]
        if prompt and prompt.strip() and prompt.strip() != audit_prompt_text:
            user_parts.append(f"### ADDITIONAL USER CONTEXT:\n{prompt.strip()}")

        user_input = "\n\n".join(user_parts)

        dynamic_output: DynamicAuditOutput | None = None
        try:
            dynamic_output = await self.llm.generate(
                agent_name=self.name,
                system_prompt=dynamic_system_prompt,
                input_data=user_input,
                output_schema=DynamicAuditOutput,
            )
        except Exception as exc:
            logger.warning(
                "Structured DynamicAuditOutput failed (%s); falling back to text-table execution for prompt '%s'.",
                exc,
                selected_key,
            )
            try:
                raw_table_text = await self.llm.generate_text(
                    prompt=user_input,
                    system_prompt=audit_prompt_text,
                )
                parsed_cols, parsed_rows = _parse_markdown_table(raw_table_text, expected_columns)
                dynamic_output = DynamicAuditOutput(
                    summary=f"Executed audit using {selected_key}.",
                    verdict="REVIEW_REQUIRED",
                    columns=parsed_cols,
                    rows=parsed_rows,  # type: ignore[arg-type]
                )
            except Exception as fallback_exc:
                logger.error("Fallback text generation also failed: %s", fallback_exc)
                raise exc from fallback_exc

        # Always preserve exact expected columns if LLM drifted significantly
        cols = expected_columns if expected_columns else list(dynamic_output.columns)
        if dynamic_output.columns and len(dynamic_output.columns) == len(expected_columns):
            cols = expected_columns

        normalized_rows: list[dict[str, Any]] = []
        findings: list[AuditFinding] = []
        passed_count = 0
        exception_count = 0
        missing_count = 0

        for idx, row_obj in enumerate(dynamic_output.rows, start=1):
            raw_cells = list(getattr(row_obj, "cells", []) or [])
            # Align cells count to columns count
            if len(raw_cells) < len(cols):
                raw_cells.extend(["—"] * (len(cols) - len(raw_cells)))
            elif len(raw_cells) > len(cols):
                extra = " | ".join(raw_cells[len(cols) - 1:])
                raw_cells = raw_cells[: len(cols) - 1] + [extra]

            raw_status = getattr(row_obj, "status", "")
            norm_status = _infer_row_status(raw_cells, raw_status)

            if norm_status == "PASS":
                passed_count += 1
                finding_status = "MATCH"
            elif norm_status == "MISSING":
                missing_count += 1
                finding_status = "MISSING_IN_DOCUMENT"
            elif norm_status == "ISSUE":
                exception_count += 1
                finding_status = "MISMATCH"
            elif norm_status == "N/A":
                finding_status = "REVIEW_REQUIRED"
            else:
                finding_status = "REVIEW_REQUIRED"

            row_dict: dict[str, Any] = {
                col: (raw_cells[i] if raw_cells[i] else "—")
                for i, col in enumerate(cols)
            }
            row_dict["_status"] = norm_status
            normalized_rows.append(row_dict)

            # Map into AuditFinding for legacy summary/table compatibility
            page_num = None
            for cell_val in raw_cells:
                m_page = re.search(r"(?:sys_page|page)\s*[:#]?\s*(\d+)", str(cell_val), re.IGNORECASE)
                if m_page:
                    page_num = int(m_page.group(1))
                    break

            findings.append(
                AuditFinding(
                    field_path=str(raw_cells[0] if len(raw_cells) > 0 else f"Check {idx}"),
                    status=finding_status,  # type: ignore[arg-type]
                    extracted_value=str(raw_cells[1] if len(raw_cells) > 1 else "—"),
                    document_value=str(raw_cells[-1] if len(raw_cells) > 0 else "—"),
                    document_type=loan_type,
                    page=page_num,
                    explanation=str(raw_cells[2] if len(raw_cells) > 2 else ""),
                )
            )

        # Calculate risk level per finding using PostgreSQL pc_checklists passed via HTTP
        scored_rows, risk_summary = score_audit_rows(
            rows=normalized_rows,
            columns=cols,
            checklists=pc_checklists,
        )

        # Attach risk rating metadata to corresponding legacy AuditFinding objects via extra dump? (Keep findings model valid)
        merged_loan_summary = _build_loan_summary_from_sources(
            llm_summary=getattr(dynamic_output, "loan_summary", None),
            extracted_data=extracted_data,
            loan_type_fallback=loan_type,
        )

        total_checks = len(scored_rows)
        verdict = dynamic_output.verdict
        if exception_count > 0 or missing_count > 0:
            verdict = "REVIEW_REQUIRED" if missing_count > 0 and exception_count == 0 else "EXCEPTIONS_FOUND"
        elif passed_count > 0:
            verdict = "PASSED"

        result = AuditResult(
            selected_prompt_key=selected_key,
            selected_prompt_label=selected_label,
            loan_type=loan_type,
            transaction_type=transaction_type,
            orchestrator_reasoning=orchestrator_reasoning,
            summary=dynamic_output.summary or f"Audit executed using {selected_key}.",
            verdict=verdict,
            loan_summary=merged_loan_summary,
            overall_risk_level=risk_summary["overall_risk_level"],
            overall_risk_score=risk_summary["overall_risk_score"],
            overall_risk_label=risk_summary["overall_risk_label"],
            risk_counts=risk_summary["risk_counts"],
            columns=cols,
            rows=scored_rows,
            total_checks=total_checks,
            passed=passed_count,
            exceptions=exception_count,
            missing_evidence=missing_count,
            findings=findings,
            rag_status=rag_status,
            rag_confidence=float(rag_confidence) if isinstance(rag_confidence, (int, float)) else None,
            compliance_escalation=compliance_escalation,
            used_baseline_fallback=used_baseline_fallback,
            grounded_guidelines=[
                {
                    "id": g.get("id"),
                    "source_title": g.get("source_title"),
                    "section_ref": g.get("section_ref"),
                    "source_url": g.get("source_url"),
                    "score": g.get("score"),
                    "is_baseline": bool(g.get("is_baseline")),
                }
                for g in rag_chunks[:8]
                if isinstance(g, dict)
            ],
        )

        # Generate Word (.docx) audit report matching Test Audit.docx format
        try:
            audit_dict = result.model_dump()
            export_info = create_audit_exports(
                audit_data=audit_dict,
                extracted_data=extracted_data,
                file_name=file_name,
                prompt=prompt,
                base_url=base_url,
            )

            result.download_url = export_info.get("primary_url")
            result.file_format = export_info.get("primary_format")
            result.export_filename = export_info.get("primary_filename")
            result.available_downloads = export_info.get("available_downloads", {})
            logger.info(
                "Generated Word (.docx) audit report for dynamic audit (%s): %s",
                selected_key,
                result.export_filename,
            )
        except Exception as exc:
            logger.error("Failed to generate Word (.docx) audit report: %s", exc)

        return result
