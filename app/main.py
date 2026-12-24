from __future__ import annotations

import json
import logging
import os
from contextlib import asynccontextmanager
from typing import Optional

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse

from app.agents import (
    AuditorAgent,
    DataExtractorAgent,
    OrchestratorAgent,
)
from app.document import extract_text_from_file_bytes
from app.errors import AppError, http_error
from app.llm import LLMService, get_embedding_service, get_llm_service
from app.prompt_library import (
    extract_columns_from_text,
    get_prompt_by_key,
    public_prompts,
    resolve_prompt,
)
from app.schemas import ChatResponse
from app.services.export_service import EXPORTS_DIR
from app.services.risk_service import select_relevant_checklists

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s"
)
logger = logging.getLogger(__name__)


def _has_existing_extracted_data(data: object) -> tuple[bool, int]:
    """Return (True, count) when data already contains extracted fields from Data Extractor."""
    if not data:
        return False, 0
    if isinstance(data, dict):
        fields = data.get("extracted_fields") or data.get("fields")
        if isinstance(fields, list) and len(fields) > 0:
            return True, len(fields)
        nested = data.get("extraction_result")
        if isinstance(nested, dict):
            nested_fields = nested.get("extracted_fields") or nested.get("fields")
            if isinstance(nested_fields, list) and len(nested_fields) > 0:
                return True, len(nested_fields)
        non_meta = {
            k: v for k, v in data.items()
            if k not in {"extraction_plan", "warnings", "missing_fields", "documents", "updated_at", "audit_result"}
            and v is not None
            and str(v).strip() != ""
        }
        if non_meta:
            return True, len(non_meta)
        return False, 0
    if isinstance(data, list) and len(data) > 0:
        return True, len(data)
    if isinstance(data, str) and data.strip():
        return True, 1
    return False, 0


def _parse_json_list_field(value: object) -> list | None:
    if not value:
        return None
    if isinstance(value, list):
        return value
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
            return parsed if isinstance(parsed, list) else None
        except Exception:
            return None
    return None


# ==================================================
# SERVER LIFESPAN
# ==================================================

@asynccontextmanager
async def lifespan(app: FastAPI):
    logger.info("FastAPI backend starting up: Agent & LLM Execution Service Ready.")
    yield
    logger.info("FastAPI backend shutting down.")


# ==================================================
# FASTAPI APPLICATION
# ==================================================

app = FastAPI(
    title="Ollama Chat & Agent API",
    version="1.4.0",
    description="Backend API providing /api/v1/chat with multi-agent orchestration, document processing, and local Ollama support.",
    lifespan=lifespan
)

# ==================================================
# CORS CONFIGURATION
# ==================================================

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ==================================================
# EXCEPTION HANDLERS
# ==================================================

@app.exception_handler(AppError)
async def app_error_handler(request: Request, exc: AppError):
    logger.error("Application error: %s - %s", exc.code, exc.message)
    return http_error(exc)


# ==================================================
# DOWNLOAD EXPORT ENDPOINT (EXCEL, JSON, XML, CSV)
# ==================================================

@app.get(
    "/api/v1/prompts",
    summary="List fallback auditor prompts (frontend reads live prompts from PostgreSQL)",
)
async def list_auditor_prompts():
    return {"success": True, "prompts": public_prompts()}


@app.post(
    "/api/v1/embeddings",
    summary="Stateless text embedding endpoint using backend Ollama or vLLM",
    description="Generates vector embeddings on the backend GPU/LLM server without persisting any database state.",
)
async def create_embeddings(request: Request):
    try:
        payload = await request.json()
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JSON request body.")

    raw_input = payload.get("input") or payload.get("texts") or payload.get("prompt")
    if isinstance(raw_input, str):
        texts = [raw_input.strip()] if raw_input.strip() else []
    elif isinstance(raw_input, list):
        texts = [str(item).strip() for item in raw_input if str(item).strip()]
    else:
        texts = []

    if not texts:
        raise HTTPException(status_code=400, detail="Field 'input' (string or list of strings) is required.")

    requested_model = str(payload.get("model") or "").strip() or None
    try:
        embed_service = get_embedding_service()
        result = await embed_service.embed(texts=texts, model=requested_model)
        return {"success": True, **result}
    except ConnectionError as exc:
        raise HTTPException(status_code=503, detail=str(exc))
    except Exception as exc:
        logger.exception("Embedding generation failed: %s", exc)
        raise HTTPException(status_code=500, detail=f"Embedding generation failed: {exc}")


@app.get(
    "/api/v1/download/{file_name}",
    summary="Download exported Word (.docx) audit report",
    description="Browser-accessible download endpoint for audited reports. Returns attachment with proper Content-Disposition header."
)
@app.get("/downloads/{file_name}", include_in_schema=False)
async def download_audit_export(file_name: str):
    safe_name = os.path.basename(file_name)
    target = EXPORTS_DIR / safe_name
    if not target.exists() or not target.is_file():
        raise HTTPException(status_code=404, detail=f"Export file '{safe_name}' not found.")

    ext = target.suffix.lower()
    media_map = {
        ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        ".json": "application/json",
        ".xml": "application/xml",
        ".csv": "text/csv",
    }
    media_type = media_map.get(ext, "application/octet-stream")

    return FileResponse(
        path=str(target),
        filename=safe_name,
        media_type=media_type,
        headers={"Content-Disposition": f'attachment; filename="{safe_name}"'}
    )


# ==================================================
# CHAT & AGENT ENDPOINT WITH FILE UPLOAD
# ==================================================

@app.post(
    "/api/v1/chat",
    response_model=ChatResponse,
    summary="Chat with local Ollama or run specific Agent with optional document upload",
    description=(
        "Hit this endpoint with form-data. "
        "Pass 'msg' (guideline/text), 'agent' ('orchestrator', 'data_extractor', 'auditor'), "
        "and optional 'file' (PDF, TXT, image) to prepare extraction instructions or extract data based on that document."
    )
)
async def chat(
    request: Request,
    msg: Optional[str] = Form(None, description="Input message or guideline text"),
    agent: Optional[str] = Form(None, description="Agent to execute: 'orchestrator', 'data_extractor', 'auditor', or 'chat'"),
    file: Optional[UploadFile] = File(None, description="Optional document file (PDF, TXT, image, etc.)")
):
    user_msg = msg
    agent_mode = agent
    uploaded_file = file
    extra_form: dict = {}

    # Extract form-data and check for uploaded file in request form
    try:
        form_data = await request.form()
        extra_form = dict(form_data)
        if not user_msg:
            user_msg = form_data.get("msg") or form_data.get("message")
        if not agent_mode:
            agent_mode = form_data.get("agent")
        if not uploaded_file:
            for key in ("file", "document", "pdf", "doc"):
                val = form_data.get(key)
                if hasattr(val, "filename") and hasattr(val, "read"):
                    uploaded_file = val
                    break
    except Exception:
        pass

    # Extract JSON body fallback (if non-multipart)
    if not user_msg or not agent_mode:
        try:
            json_data = await request.json()
            if isinstance(json_data, dict):
                if not user_msg:
                    user_msg = json_data.get("msg") or json_data.get("message")
                if not agent_mode:
                    agent_mode = json_data.get("agent")
                extra_form.update(json_data)
        except Exception:
            pass

    # Extract query params fallback (?agent=...)
    if not agent_mode and request.query_params.get("agent"):
        agent_mode = request.query_params.get("agent")

    # Process uploaded file if present
    extracted_doc_text = ""
    file_name: Optional[str] = None

    if uploaded_file and hasattr(uploaded_file, "filename") and uploaded_file.filename:
        file_name = uploaded_file.filename
        try:
            raw_bytes = await uploaded_file.read()
            extracted_doc_text = extract_text_from_file_bytes(raw_bytes, file_name)
            logger.info(
                "Extracted %d characters from uploaded file '%s'",
                len(extracted_doc_text),
                file_name
            )
        except AppError:
            raise
        except Exception as exc:
            logger.warning("Failed to extract content from uploaded file '%s': %s", file_name, exc)

    # If file was provided but msg was empty, provide a clean default guideline
    if not user_msg or not str(user_msg).strip():
        if extracted_doc_text or file_name:
            user_msg = f"Analyze the uploaded document '{file_name}' and prepare extraction instructions."
        else:
            raise HTTPException(
                status_code=400,
                detail="Field 'msg' or an uploaded 'file' is required on form-data."
            )

    prompt = str(user_msg).strip()
    clean_agent = (
        str(agent_mode).strip().lower().replace("-", "_").replace(" ", "_")
        if agent_mode
        else ""
    )

    logger.info(
        "Executing chat endpoint (agent='%s', file='%s'): %s",
        clean_agent or "chat",
        file_name or "None",
        prompt[:80]
    )

    try:
        llm = get_llm_service()

        # --------------------------------------------------
        # 1. Orchestrator Agent (with Document Support)
        # --------------------------------------------------
        if clean_agent in {"orchestrator", "orchestrator_agent", "plan", "planner"}:
            agent_instance = OrchestratorAgent(llm=llm)

            raw_ext = extra_form.get("extracted_data") or extra_form.get("data")
            extracted_data_obj = None
            if raw_ext:
                if isinstance(raw_ext, str):
                    try:
                        extracted_data_obj = json.loads(raw_ext)
                    except Exception:
                        extracted_data_obj = raw_ext
                else:
                    extracted_data_obj = raw_ext

            history_list = _parse_json_list_field(extra_form.get("history"))
            requested_mode = str(extra_form.get("mode") or "").strip() or None

            if agent_instance.is_extraction_request(
                prompt,
                has_extracted_data=bool(extracted_data_obj),
                mode=requested_mode,
            ):
                # Check if custom schemas list is provided
                schemas_raw = extra_form.get("schemas") or extra_form.get("available_schemas")
                if isinstance(schemas_raw, str):
                    try:
                        schemas_list = json.loads(schemas_raw)
                    except Exception:
                        schemas_list = [s.strip() for s in schemas_raw.split(",") if s.strip()]
                elif isinstance(schemas_raw, list):
                    schemas_list = schemas_raw
                else:
                    schemas_list = ["LE", "CD", "1003", "OTHER"]

                # Prepare extraction plan based on guideline and attached document content
                result = await agent_instance.prepare_extraction(
                    guideline=prompt,
                    schemas=schemas_list,
                    document_content=extracted_doc_text,
                    filename=file_name
                )
                output_dict = result.model_dump()
                ans_text = json.dumps(output_dict, indent=2)

                return ChatResponse(
                    answer=ans_text,
                    model=llm.model,
                    agent_name=agent_instance.name,
                    agent_output=output_dict,
                    file_name=file_name,
                    status="success"
                )

            # Document Q&A query handling
            qa_result = await agent_instance.answer_query(
                query=prompt,
                document_content=extracted_doc_text,
                extracted_data=extracted_data_obj,
                filename=file_name,
                history=history_list,
            )

            return ChatResponse(
                answer=qa_result["answer"],
                model=llm.model,
                agent_name=agent_instance.name,
                agent_output=qa_result,
                file_name=file_name,
                status="success"
            )

        # --------------------------------------------------
        # 2. Data Extractor Agent (with Document Support)
        # --------------------------------------------------
        if clean_agent in {"data_extractor", "data_extractor_agent", "extractor", "extract"}:
            agent_instance = DataExtractorAgent(llm=llm)

            # If file is attached, use its content; otherwise use prompt as document content
            content_to_extract = extracted_doc_text if extracted_doc_text else prompt
            plan_input = extra_form.get("plan") or extra_form.get("extraction_plan")
            if not plan_input and extracted_doc_text:
                plan_input = prompt

            result, extraction_validation = await agent_instance.extract_with_validation(
                extraction_plan=plan_input,
                page_content=content_to_extract,
                max_retries=1,
            )
            output_dict = result.model_dump()
            output_dict["extraction_validation"] = extraction_validation
            ans_text = json.dumps(output_dict, indent=2)

            return ChatResponse(
                answer=ans_text,
                model=llm.model,
                agent_name=agent_instance.name,
                agent_output=output_dict,
                file_name=file_name,
                status="success"
            )

        # --------------------------------------------------
        # 2b. Orchestrator Audit Prompt Selection
        # --------------------------------------------------
        if clean_agent in {"audit_orchestrator", "orchestrator_audit", "audit_select", "select_audit_prompt"}:
            orchestrator = OrchestratorAgent(llm=llm)

            raw_ext = extra_form.get("extracted_data") or extra_form.get("data")
            extracted_data_obj = None
            if raw_ext:
                if isinstance(raw_ext, str):
                    try:
                        extracted_data_obj = json.loads(raw_ext)
                    except Exception:
                        extracted_data_obj = raw_ext
                else:
                    extracted_data_obj = raw_ext

            doc_content_input = (
                extracted_doc_text
                if extracted_doc_text
                else (extra_form.get("document_content") or extra_form.get("document") or "")
            )

            passed_prompts = _parse_json_list_field(
                extra_form.get("auditor_prompts") or extra_form.get("prompts")
            )
            known_loan_type = str(
                extra_form.get("known_loan_type")
                or extra_form.get("detected_loan_type")
                or ""
            ).strip() or None
            known_tx_type = str(
                extra_form.get("known_transaction_type")
                or extra_form.get("detected_transaction_type")
                or ""
            ).strip() or None

            selection_info = await orchestrator.select_audit_prompt(
                document_content=doc_content_input,
                extracted_data=extracted_data_obj,
                filename=file_name,
                user_instruction=prompt,
                available_prompts=passed_prompts,
                known_loan_type=known_loan_type,
                known_transaction_type=known_tx_type,
            )

            # Select relevant PC Checklists for human-in-the-loop confirmation before audit
            passed_checklists = _parse_json_list_field(extra_form.get("pc_checklists"))
            selected_checklists = select_relevant_checklists(
                loan_type=selection_info.get("detected_loan_type") or selection_info.get("loan_type"),
                transaction_type=selection_info.get("detected_transaction_type") or selection_info.get("transaction_type"),
                prompt_key=selection_info.get("prompt_key"),
                prompt_text=selection_info.get("prompt_text"),
                extracted_data=extracted_data_obj,
                document_content=doc_content_input,
                checklists=passed_checklists,
                limit=20,
            )

            output_dict = {
                "selected_prompt_key": selection_info.get("prompt_key"),
                "prompt_label": selection_info.get("prompt_label"),
                "detected_loan_type": selection_info.get("detected_loan_type") or selection_info.get("loan_type"),
                "detected_transaction_type": selection_info.get("detected_transaction_type") or selection_info.get("transaction_type"),
                "reasoning": selection_info.get("reasoning"),
                "loan_type_identified": selection_info.get("loan_type_identified", True),
                "classification_confidence": selection_info.get("classification_confidence", 0.9),
                "needs_manual_review": selection_info.get("needs_manual_review", False),
                "reused_extraction_plan_loan_type": bool(selection_info.get("reused_extraction_plan_loan_type")),
                "clarification_message": selection_info.get("clarification_message", ""),
                "columns": selection_info.get("columns", []),
                "prompt_text": selection_info.get("prompt_text", ""),
                "selected_checklists": selected_checklists,
            }

            return ChatResponse(
                answer=json.dumps(output_dict, indent=2),
                model=llm.model,
                agent_name="Orchestrator Agent",
                agent_output=output_dict,
                file_name=file_name,
                status="success",
            )

        # --------------------------------------------------
        # 3. Auditor Agent (Prompt-Driven + 4 Exports)
        # --------------------------------------------------
        if clean_agent in {"auditor", "auditor_agent", "audit"}:
            agent_instance = AuditorAgent(llm=llm)

            # Determine extracted data: parse if provided in form, or auto-extract from document
            raw_ext = extra_form.get("extracted_data") or extra_form.get("data")
            extracted_data_obj = None

            if raw_ext:
                if isinstance(raw_ext, str):
                    try:
                        extracted_data_obj = json.loads(raw_ext)
                    except Exception:
                        extracted_data_obj = raw_ext
                else:
                    extracted_data_obj = raw_ext

            # Reuse already-extracted data when available — only auto-extract if nothing was extracted yet
            has_ext, ext_count = _has_existing_extracted_data(extracted_data_obj)
            if has_ext:
                logger.info(
                    "Auditor: Reusing %d existing extracted field(s)/entry(ies) — skipping re-extraction.",
                    ext_count,
                )
            elif extracted_doc_text:
                logger.info("Auditor: No existing extracted data found; dynamically planning and auto-extracting fields before audit...")
                auto_orchestrator = OrchestratorAgent(llm=llm)
                auto_plan = await auto_orchestrator.prepare_extraction(
                    guideline="Identify all key document-specific fields required for a post-closing audit of this file.",
                    document_content=extracted_doc_text,
                    filename=file_name,
                )
                extractor_instance = DataExtractorAgent(llm=llm)
                extraction_result, _ = await extractor_instance.extract_with_validation(
                    extraction_plan=auto_plan.model_dump(),
                    page_content=extracted_doc_text,
                    max_retries=1,
                )
                extracted_data_obj = extraction_result.model_dump()

            if not extracted_data_obj:
                extracted_data_obj = prompt

            known_loan_type = str(
                extra_form.get("known_loan_type")
                or extra_form.get("detected_loan_type")
                or ""
            ).strip() or None
            known_tx_type = str(
                extra_form.get("known_transaction_type")
                or extra_form.get("detected_transaction_type")
                or ""
            ).strip() or None

            doc_content_input = (
                extracted_doc_text
                if extracted_doc_text
                else (extra_form.get("document_content") or extra_form.get("document") or prompt)
            )

            # Parse any prompt catalog or explicit prompt payload passed from the frontend (no DB calls in Python)
            passed_prompts = _parse_json_list_field(
                extra_form.get("auditor_prompts") or extra_form.get("prompts")
            )

            requested_prompt_key = (
                extra_form.get("selected_prompt_key")
                or extra_form.get("audit_prompt_key")
                or extra_form.get("prompt_key")
            )
            custom_prompt_flag = str(extra_form.get("custom_audit_prompt") or "").strip().lower() in {
                "1",
                "true",
                "yes",
            }
            custom_prompt_text = str(extra_form.get("audit_prompt_text") or "").strip()

            raw_cols = _parse_json_list_field(extra_form.get("audit_prompt_columns"))
            passed_cols = (
                [str(c).strip() for c in raw_cols if str(c).strip()]
                if raw_cols and len(raw_cols) >= 2
                else None
            )

            if custom_prompt_text or custom_prompt_flag:
                effective_prompt_text = custom_prompt_text or prompt
                selected_prompt_info = {
                    "prompt_key": str(requested_prompt_key or "Custom User Audit Prompt"),
                    "prompt_label": str(extra_form.get("audit_prompt_label") or ("Custom Prompt" if custom_prompt_flag else "Prompt")),
                    "prompt_text": effective_prompt_text,
                    "columns": (
                        extract_columns_from_text(effective_prompt_text, fallback=passed_cols)
                        if custom_prompt_flag or not passed_cols
                        else passed_cols
                    ),
                    "is_custom_prompt": custom_prompt_flag,
                    "detected_loan_type": extra_form.get("detected_loan_type") or "General",
                    "detected_transaction_type": extra_form.get("detected_transaction_type") or "General",
                    "reasoning": extra_form.get("orchestrator_reasoning") or "Executed audit prompt provided by frontend.",
                }
            elif requested_prompt_key:
                matched = get_prompt_by_key(
                    str(requested_prompt_key), prompts_override=passed_prompts
                ) or resolve_prompt(
                    selected_key=str(requested_prompt_key),
                    document_content=doc_content_input,
                    prompts_override=passed_prompts,
                )
                selected_prompt_info = {
                    **matched,
                    "detected_loan_type": extra_form.get("detected_loan_type") or matched.get("loan_type"),
                    "detected_transaction_type": extra_form.get("detected_transaction_type") or matched.get("transaction_type"),
                    "reasoning": extra_form.get("orchestrator_reasoning") or f"Routed via Orchestrator prompt '{matched['prompt_key']}'.",
                }
            else:
                logger.info("Auditor: Invoking Orchestrator Agent to select matching audit prompt...")
                orchestrator = OrchestratorAgent(llm=llm)
                selected_prompt_info = await orchestrator.select_audit_prompt(
                    document_content=doc_content_input,
                    extracted_data=extracted_data_obj,
                    filename=file_name,
                    user_instruction=prompt,
                    available_prompts=passed_prompts,
                    known_loan_type=known_loan_type,
                    known_transaction_type=known_tx_type,
                )

            raw_rag = extra_form.get("rag_context") or extra_form.get("rag_guidelines")
            rag_context_obj = None
            if raw_rag:
                if isinstance(raw_rag, str):
                    try:
                        rag_context_obj = json.loads(raw_rag)
                    except Exception:
                        rag_context_obj = None
                elif isinstance(raw_rag, dict):
                    rag_context_obj = raw_rag

            # Parse confirmed PC checklists passed from frontend PostgreSQL for risk scoring (no DB calls in Python)
            raw_selected_checklists = _parse_json_list_field(extra_form.get("selected_checklists"))
            passed_checklists = (
                raw_selected_checklists
                if raw_selected_checklists is not None
                else _parse_json_list_field(extra_form.get("pc_checklists"))
            )

            base_url = ""

            result = await agent_instance.audit(
                extracted_data=extracted_data_obj,
                document_content=doc_content_input,
                prompt=prompt,
                file_name=file_name,
                base_url=base_url,
                selected_prompt_info=selected_prompt_info,
                rag_context=rag_context_obj,
                pc_checklists=passed_checklists,
            )
            output_dict = result.model_dump()

            # Format dynamic markdown summary + risk rating + Word (.docx) download link + JSON block
            cols = output_dict.get("columns") or []
            dyn_rows = output_dict.get("rows") or []
            total = output_dict.get("total_checks", len(dyn_rows))
            passed = output_dict.get("passed", 0)
            exceptions = output_dict.get("exceptions", 0)
            missing = output_dict.get("missing_evidence", 0)
            overall_risk_label = output_dict.get("overall_risk_label") or "(1) Low"
            available_dls = result.available_downloads or {}

            ans_lines = [
                "### Individual Loan Summary (AUDIT)",
                f"**Document:** {file_name or 'Uploaded Document'}",
                f"**Selected Audit Prompt:** {output_dict.get('selected_prompt_key') or 'Standard Audit'}",
                f"**Loan Type:** {output_dict.get('loan_type') or 'General'} | **Transaction:** {output_dict.get('transaction_type') or 'General'}",
                "",
                "#### Verification Summary",
                f"- **Total Checks:** {total}",
                f"- **Passed:** {passed}",
                f"- **Exceptions / Issues:** {exceptions}",
                f"- **Missing Evidence:** {missing}",
                f"- **Overall Risk:** {overall_risk_label}",
                f"- **Overall Verdict:** {output_dict.get('verdict') or 'REVIEW_REQUIRED'}",
                "",
            ]

            docx_url = available_dls.get("docx") or result.download_url
            if docx_url:
                ans_lines.append(f"**Export Report:** [Word (.docx) Report]({docx_url})")
                ans_lines.append("")

            if cols and dyn_rows:
                ans_lines.append("#### Quality Control Results")
                ans_lines.append("| Risk | " + " | ".join(cols) + " |")
                ans_lines.append("| :--- | " + " | ".join([":---"] * len(cols)) + " |")
                for r in dyn_rows:
                    risk_lbl = str(r.get("_risk_label") or "(2) Moderate")
                    vals = [str(r.get(c, "—")).replace("|", "\\|").replace("\n", " ") for c in cols]
                    ans_lines.append("| " + risk_lbl + " | " + " | ".join(vals) + " |")
                ans_lines.append("")

            ans_lines.extend([
                "```json",
                json.dumps(output_dict, indent=2),
                "```"
            ])

            ans_text = "\n".join(ans_lines)

            return ChatResponse(
                answer=ans_text,
                model=llm.model,
                agent_name=agent_instance.name,
                agent_output=output_dict,
                file_name=file_name,
                status="success",
                download_url=result.download_url,
                download_format=result.file_format,
                available_downloads=result.available_downloads
            )

        # --------------------------------------------------
        # 4. Default Chat Mode (no agent or agent=chat)
        # --------------------------------------------------
        full_chat_prompt = prompt
        if extracted_doc_text:
            full_chat_prompt = (
                f"Document Content ({file_name}):\n"
                f"{extracted_doc_text}\n\n"
                f"Question / Instruction:\n{prompt}"
            )

        llm = LLMService()
        ans = llm.generate(full_chat_prompt)

        return ChatResponse(
            answer=ans,
            model=llm.model_name,
            agent_name="Default Chat",
            agent_output=None,
            file_name=file_name,
            status="success"
        )

    except AppError:
        raise
    except ConnectionError as exc:
        logger.error("Connection error with LLM backend: %s", exc)
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("Failed to process request: %s", exc)
        raise HTTPException(status_code=500, detail=str(exc)) from exc


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("app.main:app", host="0.0.0.0", port=8000, reload=True)
