from __future__ import annotations

import json
import logging
import re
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


_QA_STOPWORDS = {
    "a", "an", "the", "is", "are", "was", "were", "do", "does", "did",
    "what", "who", "when", "where", "why", "how", "which", "whose", "whom",
    "in", "on", "at", "of", "for", "to", "from", "with", "by", "about",
    "this", "that", "these", "those", "it", "its", "can", "could", "would",
    "should", "will", "be", "been", "being", "has", "have", "had", "and", "or",
    "document", "file", "pdf", "loan", "please", "tell", "me", "give", "show",
}


def _select_relevant_document_context(
    document_content: str, query: str, max_chars: int = 14000
) -> str:
    """Select the full document or the most query-relevant pages within max_chars."""
    text = (document_content or "").strip()
    if len(text) <= max_chars:
        return text

    pages = [p.strip() for p in text.split("--- PAGE ") if p.strip()]
    if len(pages) <= 1:
        return text[:max_chars]

    query_tokens = [
        tok
        for tok in re.findall(r"[a-z0-9]+", (query or "").lower())
        if len(tok) >= 2 and tok not in _QA_STOPWORDS
    ]
    page_blocks = [f"--- PAGE {p}" for p in pages]

    scored: list[tuple[int, int]] = []
    for idx, blk in enumerate(page_blocks):
        low = blk.lower()
        score = sum(low.count(tok) for tok in query_tokens)
        if idx == 0:
            score += 2  # Always keep page 1 context
        scored.append((score, idx))

    scored.sort(key=lambda item: (-item[0], item[1]))
    chosen_indices: list[int] = []
    total_len = 0
    for _, idx in scored:
        blk_len = len(page_blocks[idx])
        if chosen_indices and total_len + blk_len > max_chars:
            continue
        chosen_indices.append(idx)
        total_len += blk_len
        if total_len >= max_chars:
            break

    chosen_indices.sort()
    combined = "\n\n".join(page_blocks[i] for i in chosen_indices)
    if len(combined) > max_chars:
        return combined[:max_chars] + "\n\n[... page content truncated for context budget ...]"
    return combined


def _is_extraction_intent(
    instruction: str,
    has_extracted_data: bool = False,
    mode: str | None = None,
) -> bool:
    """
    Distinguish extraction-plan requests (Orchestrator's structured workflow)
    from general document questions/queries (Orchestrator Q&A workflow).
    """
    if mode:
        norm_mode = mode.strip().lower()
        if norm_mode in {"extraction", "extraction_plan", "plan"}:
            return True
        if norm_mode in {"qa", "document_qa", "query", "chat"}:
            return False

    text = (instruction or "").strip()
    low = text.lower()
    if not low:
        return True

    # Default upload/extraction directives always run extraction planning
    if "prepare extraction instructions" in low or "prepare an extraction plan" in low:
        return True

    starts_as_question = bool(
        re.match(
            r"^(what|who|whom|whose|when|where|why|how|which|is|are|was|were|do|does|did|can|could|would|will|has|have|had)\b",
            low,
        )
    )
    is_explicit_extract_command = bool(
        re.search(
            r"\b(prepare\s+(?:an?\s+)?(?:extraction\s+)?plan|extraction\s+plan|fields?\s+to\s+extract|run\s+extraction|data\s+extractor|extract\s+(?:all|critical|the\s+following|data|fields?|values?))\b",
            low,
        )
    ) or (bool(re.search(r"\bextract\b", low)) and not starts_as_question and not low.endswith("?"))

    if is_explicit_extract_command:
        return True

    looks_like_query = (
        low.endswith("?")
        or starts_as_question
        or bool(
            re.match(
                r"^(tell|explain|summarize|summary|describe|list|show|find|give|compare|check|verify|read|what's|whats)\b",
                low,
            )
        )
    )

    if looks_like_query:
        return False

    # If the document already has extracted data and the user didn't ask for extraction, answer as Q&A
    if has_extracted_data:
        return False

    return True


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
3. 'loan_type': Identify the mortgage loan program ONCE here from the uploaded document content (e.g. 'Conventional', 'FHA', 'VA', 'USDA', 'Non-QM / DSCR', 'HELOC', 'Closed-End Second Lien', or 'Unknown' if no recognizable mortgage program indicators appear). Downstream agents (Data Extractor and Auditor) will reuse this value instead of detecting it again.
4. 'transaction_type': Identify the transaction type (e.g. 'Purchase', 'Refinance - Cash-Out', 'Refinance - Rate & Term', 'VA IRRRL', 'FHA Streamline', or 'General').
5. 'fields_to_extract': List ALL key fields dynamically discovered in THIS uploaded document (typically 6 to 15 relevant, non-empty field names matching what is actually in the PDF). NEVER return an empty list and NEVER blindly copy generic fields that do not appear in the document.
6. 'instructions': Provide step-by-step extraction instructions referencing the actual section headings, tables, and page numbers (`PAGE X`) observed in THIS document.
7. 'task': Summarize the extraction goal tailored to this exact document and user request.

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

    def is_extraction_request(
        self,
        instruction: str,
        has_extracted_data: bool = False,
        mode: str | None = None,
    ) -> bool:
        return _is_extraction_intent(
            instruction=instruction,
            has_extracted_data=has_extracted_data,
            mode=mode,
        )

    async def answer_query(
        self,
        query: str,
        document_content: str | None = None,
        extracted_data: Any = None,
        filename: str | None = None,
        history: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        """Answer any document-related question grounded in the PDF text and extracted fields."""
        qa_system_prompt = """
You are the Orchestrator Agent of a mortgage document AI assistant.
Answer the user's question accurately, clearly, and concisely using ONLY the provided DOCUMENT CONTENT and EXTRACTED DATA.

Rules:
1. Base every fact, number, date, rate, party name, fee, and clause strictly on the provided document evidence.
2. Cite the page number (e.g., Page 1, Page 3) whenever it is visible in the document context.
3. If the answer cannot be found in the uploaded document or extracted data, clearly state that it is not present in the document instead of guessing.
4. Use clean plain text or bullet points for easy reading.
""".strip()

        parts: list[str] = [f"### DOCUMENT FILENAME:\n{filename or 'Uploaded Document'}"]

        if extracted_data is not None:
            try:
                ext_str = (
                    extracted_data
                    if isinstance(extracted_data, str)
                    else json.dumps(extracted_data, indent=2, ensure_ascii=False, default=str)
                )
            except Exception:
                ext_str = str(extracted_data)
            if len(ext_str) > 3500:
                ext_str = ext_str[:3500] + "\n...[truncated]..."
            parts.append(f"### EXTRACTED DATA:\n{ext_str}")

        if document_content and document_content.strip():
            doc_ctx = _select_relevant_document_context(
                document_content=document_content,
                query=query,
                max_chars=14000,
            )
            parts.append(f"### DOCUMENT CONTENT:\n{doc_ctx}")

        if history:
            recent = [
                f"{str(m.get('role', 'user')).upper()}: {str(m.get('content', ''))[:400]}"
                for m in history[-6:]
                if isinstance(m, dict) and m.get("content")
            ]
            if recent:
                parts.append("### CONVERSATION HISTORY:\n" + "\n".join(recent))

        parts.append(f"### USER QUESTION:\n{query.strip()}")

        answer_text = await self.llm.generate_text(
            prompt="\n\n".join(parts),
            system_prompt=qa_system_prompt,
        )
        cleaned_answer = (answer_text or "").strip() or "I could not find an answer in the uploaded document."

        return {
            "mode": "document_qa",
            "answer": cleaned_answer,
            "question": query.strip(),
            "file_name": filename,
        }

    async def select_audit_prompt(
        self,
        document_content: str | None = None,
        extracted_data: Any = None,
        filename: str | None = None,
        user_instruction: str = "",
        available_prompts: list[dict[str, Any]] | None = None,
        known_loan_type: str | None = None,
        known_transaction_type: str | None = None,
    ) -> dict[str, Any]:
        """
        Choose the single best audit prompt from the frontend-provided catalog.
        When `known_loan_type` was already identified by the Orchestrator during
        extraction planning, reuse it directly instead of re-classifying the loan type.
        """
        catalog_text = format_prompt_catalog_for_orchestrator(
            prompts_override=available_prompts
        )

        clean_known_loan = (known_loan_type or "").strip()
        has_known_loan_type = clean_known_loan.lower() not in {
            "",
            "unknown",
            "unidentified",
            "general",
            "n/a",
            "none",
        }
        clean_known_tx = (known_transaction_type or "").strip()
        has_known_tx = clean_known_tx.lower() not in {"", "unknown", "n/a", "none"}

        if has_known_loan_type:
            routing_system_prompt = f"""
You are the Orchestrator Agent responsible for routing mortgage files to the single most relevant Post-Closing Audit Prompt.

The loan type has ALREADY been identified during extraction planning:
- Known Loan Type: {clean_known_loan}
- Known Transaction Type: {clean_known_tx if has_known_tx else "General"}

Your job:
1. Do NOT re-detect or override the loan type. Keep `detected_loan_type` = "{clean_known_loan}", `loan_type_identified` = true, `needs_manual_review` = false.
2. Keep `detected_transaction_type` = "{clean_known_tx}" if specified, or infer the best transaction subtype from the extracted data if currently "General".
3. Choose the EXACT matching `selected_prompt_key` from the AUDITOR PROMPT CATALOG that best matches "{clean_known_loan}" and the document / extracted data:
   - Use loan-program-specific prompts (VA, FHA, USDA, Non-QM/DSCR, HELOC, Second Lien, Conventional Refinance - Cash-Out) whenever matching.
   - For Conventional Purchase, Conventional Rate & Term, or general loan summaries/disclosures where a General / Universal prompt fits better, pick the single most relevant General / Universal prompt.
   - Return the EXACT string from `KEY:` as `selected_prompt_key`.

Return structured JSON adhering strictly to the AuditPromptSelection schema.
""".strip()
        else:
            routing_system_prompt = """
You are the Orchestrator Agent responsible for routing mortgage files to the single most relevant Post-Closing Audit Prompt.

Your job:
1. Analyze the SOURCE DOCUMENT CONTENT and EXTRACTED DATA (and any user audit instruction).
2. Identify the exact Loan Type (Conventional, FHA, VA, USDA, Non-QM / DSCR, HELOC, Closed-End Second Lien) and Transaction Type (Purchase, Refinance - Cash-Out, Refinance - Rate & Term, VA IRRRL, FHA Streamline).
3. Validate certainty (`loan_type_identified`):
   - Set `loan_type_identified = false`, `needs_manual_review = true`, `classification_confidence < 0.5`, and write a concise `clarification_message` asking the user to clarify the loan type IF the document/user hint contains NO recognizable mortgage loan program indicators or appears to be an unrelated/ambiguous package.
   - Otherwise set `loan_type_identified = true`, `needs_manual_review = false`.
4. Choose the EXACT matching `selected_prompt_key` from the AUDITOR PROMPT CATALOG:
   - Use loan-program-specific prompts (VA, FHA, USDA, Non-QM/DSCR, HELOC, Second Lien, Conventional Refinance - Cash-Out) whenever the loan clearly belongs to that program and transaction type.
   - For Conventional Purchase, Conventional Rate & Term, or general loan summaries/disclosures where a General / Universal prompt fits better (e.g., Prompt 28 for TRID/CD/LE, Prompt 29 for Underwriting/Income/Assets/Credit, Prompt 30 for URLA/Occupancy/Fraud, Prompt 31 for Appraisal/Valuation, Prompt 32 for Title/Insurance/Escrow, Prompt 34 for Legal Instruments/Closing Execution, Prompt 41 for Income & DTI), pick the single most relevant General / Universal prompt.
   - Return the EXACT string from `KEY:` as `selected_prompt_key`.

Return structured JSON adhering strictly to the AuditPromptSelection schema.
""".strip()

        parts: list[str] = []
        if filename:
            parts.append(f"### FILENAME:\n{filename}")

        if has_known_loan_type:
            parts.append(
                f"### PRE-IDENTIFIED CLASSIFICATION (FROM EXTRACTION PLAN):\n"
                f"Loan Type: {clean_known_loan}\n"
                f"Transaction Type: {clean_known_tx if has_known_tx else 'General'}"
            )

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

        known_program_cues = (
            "conventional", "fannie", "freddie", "fha", "hud 4000", "92900",
            "va ", "veteran", "irrrl", "usda", "rural", "3555", "gus",
            "dscr", "non-qm", "heloc", "open-end", "second lien", "subordinate",
            "closing disclosure", "loan estimate", "1003", "urla", "trid",
        )
        combined_text = f"{user_instruction or ''} {document_content or ''}".lower()
        has_program_cue = has_known_loan_type or any(cue in combined_text for cue in known_program_cues)

        try:
            selection: AuditPromptSelection = await self.llm.generate(
                agent_name="Orchestrator Agent (Audit Router)",
                system_prompt=routing_system_prompt,
                input_data=user_payload,
                output_schema=AuditPromptSelection,
            )
            if has_known_loan_type:
                detected_lt = clean_known_loan
                detected_tx = (
                    clean_known_tx
                    if (has_known_tx and clean_known_tx.lower() != "general")
                    else (selection.detected_transaction_type or clean_known_tx or "General")
                )
                is_unknown = False
                conf = max(float(selection.classification_confidence or 0.9), 0.9)
            else:
                detected_lt = (selection.detected_loan_type or "").strip()
                detected_tx = selection.detected_transaction_type
                is_unknown = (
                    not selection.loan_type_identified
                    or selection.needs_manual_review
                    or detected_lt.lower() in {"", "unknown", "unidentified", "n/a", "none"}
                    or (not has_program_cue and selection.classification_confidence < 0.5)
                )
                conf = float(selection.classification_confidence)

            resolved = resolve_prompt(
                selected_key=selection.selected_prompt_key,
                loan_type=detected_lt,
                transaction_type=detected_tx,
                document_content=document_content or "",
                prompts_override=available_prompts,
            )
            logger.info(
                "Orchestrator selected audit prompt '%s' (detected: %s | %s | identified=%s | reused_plan_loan_type=%s)",
                resolved["prompt_key"],
                detected_lt,
                detected_tx,
                not is_unknown,
                has_known_loan_type,
            )
            return {
                **resolved,
                "detected_loan_type": "Unknown" if is_unknown else (detected_lt or resolved.get("loan_type", "Conventional")),
                "detected_transaction_type": detected_tx,
                "reasoning": selection.reasoning,
                "loan_type_identified": not is_unknown,
                "classification_confidence": conf,
                "needs_manual_review": is_unknown,
                "reused_extraction_plan_loan_type": has_known_loan_type,
                "clarification_message": (
                    selection.clarification_message
                    or "Loan type could not be confidently identified from the document. Please specify the loan program (Conventional, FHA, VA, USDA, Non-QM/DSCR, HELOC, or Second Lien) or flag for manual review."
                ) if is_unknown else "",
            }
        except Exception as exc:
            logger.warning("Orchestrator LLM prompt selection failed (%s); falling back to rule-based selection.", exc)
            if not has_program_cue:
                return {
                    "prompt_key": "",
                    "prompt_label": "Manual Review",
                    "columns": [],
                    "prompt_text": "",
                    "detected_loan_type": "Unknown",
                    "detected_transaction_type": "Unknown",
                    "reasoning": "Automatic classification failed and no recognizable mortgage loan program indicators were found.",
                    "loan_type_identified": False,
                    "classification_confidence": 0.15,
                    "needs_manual_review": True,
                    "reused_extraction_plan_loan_type": False,
                    "clarification_message": "Unknown Loan Type: Please clarify whether this loan is Conventional, FHA, VA, USDA, Non-QM/DSCR, HELOC, or Second Lien before auditing.",
                }
            fallback_lt = clean_known_loan if has_known_loan_type else user_instruction
            fallback_tx = clean_known_tx if has_known_tx else user_instruction
            resolved = resolve_prompt(
                selected_key=None,
                loan_type=fallback_lt,
                transaction_type=fallback_tx,
                document_content=document_content or "",
                prompts_override=available_prompts,
            )
            return {
                **resolved,
                "detected_loan_type": clean_known_loan if has_known_loan_type else resolved.get("loan_type", "General"),
                "detected_transaction_type": clean_known_tx if has_known_tx else resolved.get("transaction_type", "General"),
                "reasoning": (
                    f"Reused loan type '{clean_known_loan}' from extraction plan and selected prompt '{resolved['prompt_key']}'."
                    if has_known_loan_type
                    else f"Selected matching prompt '{resolved['prompt_key']}' based on document indicators."
                ),
                "loan_type_identified": True,
                "classification_confidence": 0.9 if has_known_loan_type else 0.72,
                "needs_manual_review": False,
                "reused_extraction_plan_loan_type": has_known_loan_type,
                "clarification_message": "",
            }
