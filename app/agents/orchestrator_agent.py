from __future__ import annotations

import json
import logging
from typing import Any

from app.agents.base_agent import BaseAgent
from app.agents.schemas import AuditPromptSelection, ExtractionPlan
from app.llm import LLMClient
from app.prompt_library import format_prompt_catalog_for_orchestrator, resolve_prompt

logger = logging.getLogger(__name__)


def _sample_document_for_orchestrator(document_content: str, max_chars: int = 8000) -> str:
    """
    Build a representative preview across pages when a PDF is large so the Orchestrator
    can inspect headings and fields from early, middle, and late pages rather than only page 1.
    """
    text = (document_content or "").strip()
    if len(text) <= max_chars:
        return text

    pages = [p.strip() for p in text.split("--- PAGE ") if p.strip()]
    if len(pages) <= 1:
        half = max_chars // 2 - 40
        return (
            text[:half]
            + "\n\n[... middle of document omitted for brevity ...]\n\n"
            + text[-half:]
        )

    # Re-attach prefix and sample pages evenly (always keeping first and last)
    page_blocks = [f"--- PAGE {p}" for p in pages]
    if len(page_blocks) <= 4:
        per_page = max_chars // len(page_blocks)
        return "\n\n".join(b[:per_page] for b in page_blocks)

    indices = sorted(
        {
            0,
            1,
            len(page_blocks) // 3,
            (2 * len(page_blocks)) // 3,
            len(page_blocks) - 1,
        }
    )
    budget_per_page = max(800, max_chars // len(indices))
    sampled = []
    for idx in indices:
        blk = page_blocks[idx]
        if len(blk) > budget_per_page:
            blk = blk[:budget_per_page] + "\n[... page truncated ...]"
        sampled.append(blk)

    return "\n\n".join(sampled)


class OrchestratorAgent(BaseAgent):

    def __init__(self, llm: LLMClient | Any = None):

        system_prompt = """
You are the Orchestrator Agent of an intelligent mortgage document processing system.

Your responsibility is to carefully inspect the ACTUAL uploaded document content and user guideline, identify what specific type of document it is, and design a tailored, document-specific ExtractionPlan.

CRITICAL RULES FOR DYNAMIC FIELD GENERATION:
- NEVER reuse a fixed or generic default list of fields across different documents.
- You MUST read the DOCUMENT CONTENT PREVIEW and base `fields_to_extract` directly on the real sections, form labels, tables, financial figures, parties, dates, identifiers, and terms present in THIS SPECIFIC PDF.
- Different documents must yield different `fields_to_extract`:
  * Closing Disclosure / Settlement Statement -> include CD-specific items visible in the file (e.g., Closing Date, Disbursement Date, Seller Name, Loan ID / MIC #, Closing Costs, Cash to Close, Origination Charges, Escrow Items, APR, Total Interest Percentage, etc.).
  * Loan Estimate -> include LE-specific fields visible in the file (e.g., Date Issued, Rate Lock Expiration, Estimated Cash to Close, Estimated Total Monthly Payment, Services You Can/Cannot Shop For, etc.).
  * Uniform Residential Loan Application (1003 / URLA) -> include borrower demographics/employment/income/assets/liabilities/declarations/REO fields present in the file.
  * Bank Statement / Asset Verification -> include Financial Institution, Account Holder, Account Type/Number (masked), Statement Period, Beginning Balance, Ending Balance, Total Deposits, Total Withdrawals, Large Deposits, etc.
  * Paystub / W-2 / Tax Return -> include Employer Name, EIN, Pay Period / Tax Year, Gross Pay, YTD Earnings, Taxable Income, Deductions, etc.
  * Appraisal Report -> include Appraised Value, Effective Date, Property Type, Gross Living Area (GLA), Room Count, Year Built, Comparable Sales, Appraiser Name & License #, etc.
  * Title / Insurance / Note / Loan Summary / Other -> list the exact key-value labels and line items that actually appear on the pages of THAT document.
- Respect any specific fields or focus areas requested in USER GUIDELINE.

SCHEMA REQUIREMENTS:
1. 'document_types': Choose one or more from ['LE', 'CD', '1003', 'OTHER'] based on the uploaded content.
2. 'schema_name': Choose the primary schema name from the provided available_schemas (e.g. 'CD', 'LE', '1003', or 'OTHER').
3. 'fields_to_extract': List ALL key fields dynamically discovered in THIS uploaded document (typically 6 to 15 relevant, non-empty field names matching what is actually in the PDF). NEVER return an empty list and NEVER blindly copy generic fields that do not appear in the document.
4. 'instructions': Provide step-by-step extraction instructions referencing the actual section headings, tables, and page numbers (`PAGE X`) observed in THIS document.
5. 'task': Summarize the extraction goal tailored to this exact document and user request.

Return structured output adhering strictly to the ExtractionPlan schema.
""".strip()

        super().__init__(
            llm=llm,
            name="Orchestrator Agent",
            system_prompt=system_prompt,
            output_schema=ExtractionPlan
        )

    async def prepare_extraction(
        self,
        guideline: str,
        schemas: list[str] | None = None,
        document_content: str | None = None,
        filename: str | None = None,
    ) -> ExtractionPlan:

        if schemas is None:
            schemas = ["LE", "CD", "1003", "OTHER"]

        parts: list[str] = [
            f"### USER GUIDELINE:\n{guideline.strip()}",
            f"### AVAILABLE SCHEMAS:\n{schemas}"
        ]

        if filename:
            parts.append(f"### FILENAME:\n{filename}")

        if document_content and document_content.strip():
            doc_sample = _sample_document_for_orchestrator(document_content, max_chars=8000)
            parts.append(f"### DOCUMENT CONTENT PREVIEW:\n{doc_sample}")

        user_prompt = "\n\n".join(parts)
        return await self.run(user_prompt)

    async def select_audit_prompt(
        self,
        document_content: str | None = None,
        extracted_data: Any = None,
        filename: str | None = None,
        user_instruction: str = "",
        available_prompts: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        """
        Inspect the uploaded mortgage document and extracted data, classify the Loan Type
        and Transaction Type, and choose the single best audit prompt from the frontend-provided prompts.
        """
        catalog_text = format_prompt_catalog_for_orchestrator(
            prompts_override=available_prompts
        )

        routing_system_prompt = """
You are the Orchestrator Agent responsible for routing mortgage files to the single most relevant Post-Closing Audit Prompt.

Your job:
1. Analyze the SOURCE DOCUMENT CONTENT and EXTRACTED DATA (and any user audit instruction).
2. Identify the exact Loan Type (e.g., Conventional, FHA, VA, USDA, Non-QM / DSCR, HELOC, Closed-End Second Lien) and Transaction Type (e.g., Purchase, Refinance - Cash-Out, Refinance - Rate & Term, VA IRRRL, FHA Streamline).
3. Choose the EXACT matching `selected_prompt_key` from the AUDITOR PROMPT CATALOG:
   - Use loan-program-specific prompts (VA, FHA, USDA, Non-QM/DSCR, HELOC, Second Lien, Conventional Refinance - Cash-Out) whenever the loan clearly belongs to that program and transaction type.
   - For Conventional Purchase, Conventional Rate & Term, or general loan summaries/disclosures where a General / Universal prompt fits better (e.g., Prompt 28 for TRID/CD/LE, Prompt 29 for Underwriting/Income/Assets/Credit, Prompt 30 for URLA/Occupancy/Fraud, Prompt 31 for Appraisal/Valuation, Prompt 32 for Title/Insurance/Escrow, Prompt 34 for Legal Instruments/Closing Execution, Prompt 41 for Income & DTI), pick the single most relevant General / Universal prompt.
   - Return the EXACT string from `KEY:` as `selected_prompt_key`.

Return structured JSON adhering strictly to the AuditPromptSelection schema.
""".strip()

        parts: list[str] = []
        if filename:
            parts.append(f"### FILENAME:\n{filename}")

        if user_instruction and user_instruction.strip():
            parts.append(f"### USER REQUEST:\n{user_instruction.strip()}")

        if extracted_data is not None:
            try:
                ext_str = (
                    extracted_data
                    if isinstance(extracted_data, str)
                    else json.dumps(extracted_data, indent=2, default=str)
                )
            except Exception:
                ext_str = str(extracted_data)
            if len(ext_str) > 3000:
                ext_str = ext_str[:3000] + "\n...[truncated]..."
            parts.append(f"### EXTRACTED DATA:\n{ext_str}")

        if document_content and document_content.strip():
            doc_sample = _sample_document_for_orchestrator(document_content, max_chars=4500)
            parts.append(f"### SOURCE DOCUMENT PREVIEW:\n{doc_sample}")

        parts.append(f"### AUDITOR PROMPT CATALOG:\n{catalog_text}")

        user_payload = "\n\n".join(parts)

        try:
            selection: AuditPromptSelection = await self.llm.generate(
                agent_name="Orchestrator Agent (Audit Router)",
                system_prompt=routing_system_prompt,
                input_data=user_payload,
                output_schema=AuditPromptSelection,
            )
            resolved = resolve_prompt(
                selected_key=selection.selected_prompt_key,
                loan_type=selection.detected_loan_type,
                transaction_type=selection.detected_transaction_type,
                document_content=document_content or "",
                prompts_override=available_prompts,
            )
            logger.info(
                "Orchestrator selected audit prompt '%s' (detected: %s | %s)",
                resolved["prompt_key"],
                selection.detected_loan_type,
                selection.detected_transaction_type,
            )
            return {
                **resolved,
                "detected_loan_type": selection.detected_loan_type,
                "detected_transaction_type": selection.detected_transaction_type,
                "reasoning": selection.reasoning,
            }
        except Exception as exc:
            logger.warning("Orchestrator LLM prompt selection failed (%s); falling back to rule-based selection.", exc)
            resolved = resolve_prompt(
                selected_key=None,
                loan_type=user_instruction,
                transaction_type=user_instruction,
                document_content=document_content or "",
                prompts_override=available_prompts,
            )
            return {
                **resolved,
                "detected_loan_type": resolved.get("loan_type", "General"),
                "detected_transaction_type": resolved.get("transaction_type", "General"),
                "reasoning": f"Selected matching prompt '{resolved['prompt_key']}' based on document indicators.",
            }
