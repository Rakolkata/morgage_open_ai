from __future__ import annotations

import json
import re
from functools import lru_cache
from typing import Any

from openpyxl import load_workbook

from app.config import get_settings
from app.errors import AppError


@lru_cache(maxsize=1)
def load_prompts() -> list[dict[str, Any]]:
    """
    Load auditor prompts from the JSON prompt library (app/data/auditor_prompts.json),
    with fallback support for the legacy Excel file if JSON is absent.
    """
    settings = get_settings()
    json_path = getattr(settings, "prompts_json", None)

    if json_path and json_path.exists():
        try:
            raw = json.loads(json_path.read_text(encoding="utf-8"))
            if isinstance(raw, list):
                normalized: list[dict[str, Any]] = []
                for idx, item in enumerate(raw, start=1):
                    if not isinstance(item, dict):
                        continue
                    key = str(item.get("prompt_key") or item.get("prompt_id") or "").strip()
                    text = str(item.get("prompt_text") or item.get("text") or "").strip()
                    if not key or not text:
                        continue
                    normalized.append({
                        "id": str(item.get("id") or f"prompt_{idx:03d}"),
                        "prompt_id": key,
                        "prompt_key": key,
                        "title": key,
                        "category": str(item.get("category") or "Post-Closing"),
                        "loan_type": str(item.get("loan_type") or "General"),
                        "transaction_type": str(item.get("transaction_type") or "General"),
                        "prompt_label": str(item.get("prompt_label") or f"Prompt {idx}"),
                        "columns": list(item.get("columns") or [
                            "Audit Area",
                            "Document Checked",
                            "Issue Found",
                            "Guideline Referenced",
                            "Exact Quote/Data Point",
                        ]),
                        "focus_summary": str(item.get("focus_summary") or text[:180]),
                        "prompt_text": text,
                        "text": text,
                    })
                if normalized:
                    return normalized
        except Exception as exc:
            raise AppError(
                "PROMPT_LIBRARY_ERROR",
                f"The JSON prompt library could not be read: {exc}",
                500,
            ) from exc

    xlsx_path = settings.prompts_xlsx
    if not xlsx_path.exists():
        raise AppError(
            "PROMPT_LIBRARY_MISSING",
            "Neither the JSON prompt library nor the Excel prompt library was found.",
            500,
        )

    try:
        workbook = load_workbook(xlsx_path, read_only=True, data_only=True)
        sheet = workbook.active
        rows = sheet.iter_rows(values_only=True)
        headers = [str(v).strip() if v is not None else "" for v in next(rows)]
        if settings.prompt_id_column not in headers or settings.prompt_text_column not in headers:
            raise AppError("PROMPT_HEADERS_INVALID", "Required prompt-library columns were not found.", 500)
        id_index, text_index = headers.index(settings.prompt_id_column), headers.index(settings.prompt_text_column)
        result: list[dict[str, Any]] = []
        for idx, row in enumerate(rows, start=1):
            key = row[id_index] if id_index < len(row) else None
            body = row[text_index] if text_index < len(row) else None
            if key and body:
                key_str = str(key).strip()
                body_str = str(body).strip()
                result.append({
                    "id": f"prompt_{idx:03d}",
                    "prompt_id": key_str,
                    "prompt_key": key_str,
                    "title": key_str,
                    "category": "Post-Closing",
                    "loan_type": "General",
                    "transaction_type": "General",
                    "prompt_label": f"Prompt {idx}",
                    "columns": [
                        "Audit Area",
                        "Document Checked",
                        "Issue Found",
                        "Guideline Referenced",
                        "Exact Quote/Data Point",
                    ],
                    "focus_summary": body_str[:180],
                    "prompt_text": body_str,
                    "text": body_str,
                })
        workbook.close()
        return result
    except AppError:
        raise
    except Exception:
        raise AppError("PROMPT_LIBRARY_ERROR", "The Excel prompt library could not be read.", 500) from None


def public_prompts() -> list[dict[str, Any]]:
    return [
        {
            "id": p["id"],
            "prompt_id": p["prompt_id"],
            "prompt_key": p["prompt_key"],
            "title": p["title"],
            "loan_type": p["loan_type"],
            "transaction_type": p["transaction_type"],
            "columns": p["columns"],
            "text_preview": p["text"][:220],
        }
        for p in load_prompts()
    ]


def selected_prompts(ids: list[str]) -> list[dict[str, Any]]:
    by_id = {p["prompt_id"]: p for p in load_prompts()}
    missing = [item for item in ids if item not in by_id]
    if missing:
        raise AppError("UNKNOWN_PROMPT", "One or more selected prompt IDs are unknown.", 400)
    return [by_id[item] for item in ids]


def get_prompt_by_key(prompt_key: str) -> dict[str, Any] | None:
    if not prompt_key:
        return None
    target = prompt_key.strip().lower()
    prompts = load_prompts()

    for p in prompts:
        if p["prompt_key"].strip().lower() == target or p["id"].strip().lower() == target:
            return p

    # Normalized alphanumeric comparison fallback
    norm_target = re.sub(r"[^a-z0-9]+", " ", target).strip()
    for p in prompts:
        norm_key = re.sub(r"[^a-z0-9]+", " ", p["prompt_key"].lower()).strip()
        if norm_key == norm_target:
            return p

    return None


def resolve_prompt(
    selected_key: str | None = None,
    loan_type: str = "",
    transaction_type: str = "",
    document_content: str = "",
) -> dict[str, Any]:
    """
    Resolve an orchestrator-chosen prompt key (or fall back intelligently by loan/transaction type)
    to an exact prompt record in auditor_prompts.json.
    """
    prompts = load_prompts()

    if selected_key:
        exact = get_prompt_by_key(selected_key)
        if exact:
            return exact

        # Partial substring match
        low_sel = selected_key.strip().lower()
        for p in prompts:
            if low_sel in p["prompt_key"].lower() or p["prompt_key"].lower() in low_sel:
                return p

    # Keyword score match using loan_type + transaction_type + document cues
    lt = (loan_type or "").lower()
    tx = (transaction_type or "").lower()
    doc_low = (document_content or "")[:4000].lower()

    def score_prompt(p: dict[str, Any]) -> int:
        score = 0
        p_lt = p["loan_type"].lower()
        p_tx = p["transaction_type"].lower()

        if "va" in lt or "veteran" in lt:
            if "va" in p_lt or "veteran" in p_lt:
                score += 10
        elif "fha" in lt:
            if "fha" in p_lt:
                score += 10
        elif "usda" in lt or "rural" in lt:
            if "usda" in p_lt or "rural" in p_lt:
                score += 10
        elif "dscr" in lt or "non-qm" in lt or "investment" in lt:
            if "non-qm" in p_lt or "dscr" in p_tx:
                score += 10
        elif "heloc" in lt or "open-end" in lt:
            if "heloc" in p_tx:
                score += 10
        elif "second" in lt or "subordinate" in lt or "dpa" in lt:
            if "second" in p_lt or "second" in p_tx:
                score += 10
        elif "conventional" in lt or "fannie" in lt or "freddie" in lt:
            if "conventional" in p_lt:
                score += 10
            elif "general / universal" in p_lt:
                score += 6

        if tx:
            for token in ["purchase", "cash-out", "rate & term", "irrrl", "streamline", "renovation", "heloc", "dscr"]:
                if token in tx and token in p_tx:
                    score += 5

        if score == 0 and "general / universal" in p_lt:
            score += 2
            if "prompt 29" in p["prompt_key"].lower():
                score += 2
            elif "prompt 28" in p["prompt_key"].lower():
                score += 1

        if "fha" in doc_low and "fha" in p_lt:
            score += 1
        elif "veteran" in doc_low and "va" in p_lt:
            score += 1

        return score

    best = max(prompts, key=score_prompt)
    return best


def format_prompt_catalog_for_orchestrator() -> str:
    """
    Build a concise, readable prompt catalog so the Orchestrator Agent can inspect
    all available audit prompts and pick the exact best Prompt Key.
    """
    lines: list[str] = []
    for p in load_prompts():
        lines.append(
            f"- KEY: {p['prompt_key']} | LoanType: {p['loan_type']} | Tx: {p['transaction_type']} | Focus: {p['focus_summary']}"
        )
    return "\n".join(lines)
