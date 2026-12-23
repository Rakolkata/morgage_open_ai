from __future__ import annotations

import logging
from typing import Any

from app.agents.base_agent import BaseAgent
from app.agents.schemas import ExtractionResult
from app.llm import LLMClient

logger = logging.getLogger(__name__)

_EMPTY_VALUE_TOKENS = {
    "",
    "not supplied",
    "not provided",
    "not found",
    "unavailable",
    "n/a",
    "null",
    "none",
    "unknown",
}


def _count_usable_fields(result: ExtractionResult) -> int:
    count = 0
    for field in result.extracted_fields:
        val = str(field.value or "").strip().lower()
        if val not in _EMPTY_VALUE_TOKENS:
            count += 1
    return count


def assess_extraction_quality(
    result: ExtractionResult, page_content: str | None = None
) -> dict[str, Any]:
    """
    Evaluate Flowchart Decision Diamond: 'Extraction Successful?'
    Detects poor OCR, empty values, or high missing-field ratio.
    """
    content = (page_content or "").strip()
    usable_count = _count_usable_fields(result)
    total_fields = len(result.extracted_fields)
    missing_count = len(result.missing_fields)

    alnum_chars = sum(1 for ch in content if ch.isalnum())
    poor_ocr = len(content) < 80 or (len(content) > 0 and (alnum_chars / len(content)) < 0.35)

    extraction_successful = (
        not poor_ocr
        and usable_count >= 2
        and (usable_count >= missing_count or total_fields >= 4)
    )

    if poor_ocr:
        quality_message = "Poor OCR or minimal readable text detected in document."
    elif usable_count < 2:
        quality_message = f"Only {usable_count} usable field(s) extracted; fields may be missing or unreadable."
    elif not extraction_successful:
        quality_message = f"{missing_count} requested field(s) missing; incomplete extraction flagged."
    else:
        quality_message = f"Extraction verified ({usable_count} usable fields extracted)."

    return {
        "extraction_successful": extraction_successful,
        "poor_ocr_detected": poor_ocr,
        "incomplete_fields": not extraction_successful,
        "usable_field_count": usable_count,
        "total_field_count": total_fields,
        "missing_field_count": missing_count,
        "quality_message": quality_message,
    }


class DataExtractorAgent(BaseAgent):

    def __init__(self, llm: LLMClient | Any = None):

        system_prompt = """
You are the Data Extractor Agent of a mortgage document processing application.

Your responsibility is to extract structured values from the provided document content strictly according to the dynamic `EXTRACTION PLAN` supplied by the Orchestrator.

You must:
1. Read EVERY field listed in `EXTRACTION PLAN` (`fields_to_extract`) and extract its exact value from `DOCUMENT CONTENT`.
2. Do NOT re-detect or re-classify the loan type or document type. The Orchestrator has already identified `document_types`, `schema_name`, `loan_type`, and `transaction_type` inside `EXTRACTION PLAN` — reuse those values directly.
3. For each field found in the document:
   - field_path: Use the EXACT field name from `fields_to_extract` in the EXTRACTION PLAN.
   - value: The exact value extracted from the document as a string (preserving exact formatting, currency, percentages, dates, and names).
   - document_type: Reuse the document type from `EXTRACTION PLAN` (`document_types[0]` or `schema_name`).
   - page: The page number where it is located (e.g. 1, 2, or 3).
   - source_text: The exact line or snippet from the document proving the extracted value.
   - confidence: A confidence score between 0.0 and 1.0 (e.g. 0.95).
4. If any field requested in `fields_to_extract` cannot be found anywhere in `DOCUMENT CONTENT`, add its exact name to `missing_fields` (do NOT fabricate values).
5. In `documents`, reuse the `document_types` from `EXTRACTION PLAN` with the page numbers inspected.

Rules:
- Never invent or copy values not found in `DOCUMENT CONTENT`.
- Preserve exact numbers, dates, currency symbols, percentages, IDs, and names from the source text.
- Match `field_path` names strictly to the fields requested in `EXTRACTION PLAN`.

Return structured output adhering strictly to the ExtractionResult schema.
""".strip()

        super().__init__(
            llm=llm,
            name="Data Extractor Agent",
            system_prompt=system_prompt,
            output_schema=ExtractionResult
        )

    async def extract(
        self,
        extraction_plan: Any = None,
        page_content: str | None = None
    ) -> ExtractionResult:

        if extraction_plan is None:
            extraction_plan = "Extract all key document-specific fields, financial amounts, dates, parties, and identifiers found in this document."

        parts = [
            f"### EXTRACTION PLAN:\n{extraction_plan}",
            f"### DOCUMENT CONTENT:\n{page_content or ''}"
        ]
        result = await self.run("\n\n".join(parts))

        # Ensure extracted fields and documents reuse the Orchestrator's document_types without re-detection
        plan_obj: dict[str, Any] | None = None
        if isinstance(extraction_plan, dict):
            plan_obj = extraction_plan
        elif isinstance(extraction_plan, str) and extraction_plan.strip().startswith("{"):
            import json
            try:
                parsed = json.loads(extraction_plan.strip())
                if isinstance(parsed, dict):
                    plan_obj = parsed
            except Exception:
                plan_obj = None

        plan_doc_type = None
        if plan_obj:
            dt_list = plan_obj.get("document_types")
            if isinstance(dt_list, list) and dt_list:
                plan_doc_type = str(dt_list[0]).strip().upper()
            elif plan_obj.get("schema_name"):
                plan_doc_type = str(plan_obj.get("schema_name")).strip().upper()
        if plan_doc_type in {"LE", "CD", "1003", "OTHER"}:
            for f in result.extracted_fields:
                if not f.document_type or f.document_type.strip().upper() in {"", "UNKNOWN"}:
                    f.document_type = plan_doc_type
            if not result.documents:
                pages = sorted({f.page for f in result.extracted_fields if isinstance(f.page, int)})
                from app.agents.schemas import DocumentInfo
                result.documents = [DocumentInfo(document_type=plan_doc_type, pages=pages)]  # type: ignore[arg-type]

        return result

    async def extract_with_validation(
        self,
        extraction_plan: Any = None,
        page_content: str | None = None,
        max_retries: int = 1,
    ) -> tuple[ExtractionResult, dict[str, Any]]:
        """
        Execute extraction and check 'Extraction Successful?'.
        Automatically performs a retry extraction if poor OCR / missing fields are detected,
        otherwise flags incomplete fields for the Synchronization Gate.
        """
        result = await self.extract(
            extraction_plan=extraction_plan,
            page_content=page_content,
        )
        validation = assess_extraction_quality(result, page_content)
        attempts = 1

        if not validation["extraction_successful"] and max_retries > 0 and (page_content or "").strip():
            logger.warning(
                "DataExtractor initial pass incomplete (%s); retrying extraction...",
                validation["quality_message"],
            )
            attempts += 1
            retry_plan = (
                f"{extraction_plan}\n\n"
                "RETRY EXTRACTION NOTICE: The prior pass had incomplete fields or noisy OCR. "
                "Carefully scan all lines, tables, headers, and numeric values across every page to recover missing fields without guessing."
            )
            try:
                retry_result = await self.extract(
                    extraction_plan=retry_plan,
                    page_content=page_content,
                )
                retry_validation = assess_extraction_quality(retry_result, page_content)
                if retry_validation["usable_field_count"] >= validation["usable_field_count"]:
                    result = retry_result
                    validation = retry_validation
            except Exception as exc:
                logger.warning("DataExtractor retry pass failed (%s); keeping initial extraction.", exc)

        validation["attempts"] = attempts
        if validation["incomplete_fields"]:
            flag_msg = (
                f"Incomplete/Poor-OCR Extraction Flag ({attempts} attempt(s)): "
                f"{validation['quality_message']}"
            )
            if flag_msg not in result.warnings:
                result.warnings.append(flag_msg)

        return result, validation
