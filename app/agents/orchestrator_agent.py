from __future__ import annotations

import json
import logging
from typing import Any

from app.agents.base_agent import BaseAgent
from app.agents.schemas import AuditPromptSelection, ExtractionPlan
from app.llm import LLMClient
from app.prompt_library import format_prompt_catalog_for_orchestrator, resolve_prompt

logger = logging.getLogger(__name__)


class OrchestratorAgent(BaseAgent):

    def __init__(self, llm: LLMClient | Any = None):

        system_prompt = """
You are the Orchestrator Agent of an intelligent mortgage document processing system.

Your responsibility is to analyze mortgage documents and user guidelines, classify the document, and prepare a concrete, structured ExtractionPlan.

You MUST follow these rules:
1. 'document_types': Identify one or more document types from ['LE', 'CD', '1003', 'OTHER'].
   - If the document is a Closing Disclosure, Closing Package, Settlement Statement, or Loan Detail Report with closing terms, classify as ['CD'].
   - If it is a Loan Estimate, classify as ['LE'].
   - If it is a 1003 Uniform Residential Loan Application, classify as ['1003'].
   - For other mortgage documents, classify as ['OTHER'].
   Must contain at least 1 document type.
2. 'schema_name': Choose the primary matching schema name from the provided available_schemas (e.g. 'CD', 'LE', '1003', or 'OTHER').
3. 'fields_to_extract': List the key financial and borrower fields that must be extracted from the document.
   Typical fields for mortgage documents include:
   - "Borrower Full Name"
   - "Property Address"
   - "Base Loan Amount"
   - "Note Interest Rate"
   - "Monthly Principal and Interest Payment"
   - "Loan Term / Amortization"
   - "Lender Name"
   Must contain at least 4 to 6 relevant field names. NEVER return an empty list.
4. 'instructions': Provide clear, step-by-step instructions for the data extractor agent on how to locate each field in the document:
   - Where to find borrower name and property address (e.g. Header / Loan Details on Page 1 or 2).
   - Where to find loan amount, interest rate, and term (e.g. Loan Terms / Details section).
   - Where to find monthly principal & interest payment and lender information.
   Must contain at least 3 actionable instructions. NEVER return an empty list.
5. 'task': Provide a clear, professional summary of the extraction plan.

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
            doc_sample = document_content.strip()
            if len(doc_sample) > 5000:
                doc_sample = doc_sample[:5000] + "\n\n[... document preview truncated for orchestrator planning ...]"
            parts.append(f"### DOCUMENT CONTENT PREVIEW:\n{doc_sample}")

        user_prompt = "\n\n".join(parts)
        return await self.run(user_prompt)

    async def select_audit_prompt(
        self,
        document_content: str | None = None,
        extracted_data: Any = None,
        filename: str | None = None,
        user_instruction: str = "",
    ) -> dict[str, Any]:
        """
        Inspect the uploaded mortgage document and extracted data, classify the Loan Type
        and Transaction Type, and choose the single best audit prompt from auditor_prompts.json.
        """
        catalog_text = format_prompt_catalog_for_orchestrator()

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
            doc_sample = document_content.strip()
            if len(doc_sample) > 4500:
                doc_sample = doc_sample[:4500] + "\n...[document preview truncated]..."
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
            )
            return {
                **resolved,
                "detected_loan_type": resolved.get("loan_type", "General"),
                "detected_transaction_type": resolved.get("transaction_type", "General"),
                "reasoning": f"Selected matching prompt '{resolved['prompt_key']}' based on document indicators.",
            }
