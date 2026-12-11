from __future__ import annotations

import json
import re
from functools import lru_cache
from typing import Any

from app.config import get_settings
from app.errors import AppError

DEFAULT_AUDIT_COLUMNS: list[str] = [
    "Audit Area",
    "Document Checked",
    "Issue Found",
    "Guideline Referenced",
    "Exact Quote/Data Point",
]


def extract_columns_from_text(
    prompt_text: str, fallback: list[str] | None = None
) -> list[str]:
    """Extract ordered table column headers from prompt text if specified."""
    default_cols = list(fallback or DEFAULT_AUDIT_COLUMNS)
    if not prompt_text:
        return default_cols

    matches = re.findall(
        r"Columns(?:\s+MUST\s+BE[^:]*)?:\s*(.+)",
        prompt_text,
        flags=re.IGNORECASE,
    )
    candidate_line = matches[-1] if matches else ""

    if not candidate_line:
        for line in reversed(prompt_text.splitlines()):
            if "|" in line:
                candidate_line = line
                break

    if candidate_line and "|" in candidate_line:
        cleaned: list[str] = []
        for part in candidate_line.split("|"):
            col = re.sub(r"^\s*\d+\.\s*", "", part).strip().rstrip(".").strip()
            if col:
                cleaned.append(col)
        if len(cleaned) >= 2:
            return cleaned

    return default_cols


def normalize_prompt_records(raw_items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Normalize prompt dictionaries passed from the frontend (or local JSON fallback)."""
    normalized: list[dict[str, Any]] = []
    for idx, item in enumerate(raw_items, start=1):
        if not isinstance(item, dict):
            continue
        key = str(item.get("prompt_key") or item.get("prompt_id") or "").strip()
        text = str(item.get("prompt_text") or item.get("text") or "").strip()
        if not key or not text:
            continue

        raw_cols = item.get("columns")
        if isinstance(raw_cols, str):
            try:
                raw_cols = json.loads(raw_cols)
            except Exception:
                raw_cols = None
        cols = (
            [str(c).strip() for c in raw_cols if str(c).strip()]
            if isinstance(raw_cols, list) and len(raw_cols) >= 2
            else extract_columns_from_text(text)
        )

        normalized.append(
            {
                "id": str(item.get("id") or f"prompt_{idx:03d}"),
                "prompt_id": str(item.get("prompt_id") or key),
                "prompt_key": key,
                "title": key,
                "category": str(item.get("category") or "Post-Closing"),
                "loan_type": str(item.get("loan_type") or "General"),
                "transaction_type": str(item.get("transaction_type") or "General"),
                "prompt_label": str(item.get("prompt_label") or f"Prompt {idx}"),
                "columns": cols,
                "focus_summary": str(item.get("focus_summary") or text[:180]),
                "prompt_text": text,
                "text": text,
            }
        )
    return normalized


@lru_cache(maxsize=1)
def _load_fallback_json_prompts() -> list[dict[str, Any]]:
    """Optional standalone fallback when FastAPI is called directly without frontend prompts."""
    settings = get_settings()
    json_path = getattr(settings, "prompts_json", None)
    if json_path and json_path.exists():
        try:
            raw = json.loads(json_path.read_text(encoding="utf-8"))
            if isinstance(raw, list):
                normalized = normalize_prompt_records(raw)
                if normalized:
                    return normalized
        except Exception as exc:
            raise AppError(
                "PROMPT_LIBRARY_ERROR",
                f"The fallback JSON prompt library could not be read: {exc}",
                500,
            ) from exc
    return []


def load_prompts(prompts_override: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    """
    Use prompts passed from the frontend HTTP request (which reads from PostgreSQL).
    Python backend does NOT connect to PostgreSQL directly.
    """
    if prompts_override:
        normalized = normalize_prompt_records(prompts_override)
        if normalized:
            return normalized

    fallback = _load_fallback_json_prompts()
    if fallback:
        return fallback

    raise AppError(
        "PROMPT_LIBRARY_MISSING",
        "No auditor prompts were provided in the request and no fallback JSON library was found.",
        500,
    )


def public_prompts(prompts_override: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    return [
        {
            "id": p["id"],
            "prompt_id": p["prompt_id"],
            "prompt_key": p["prompt_key"],
            "title": p["title"],
            "category": p["category"],
            "loan_type": p["loan_type"],
            "transaction_type": p["transaction_type"],
            "prompt_label": p["prompt_label"],
            "columns": p["columns"],
            "focus_summary": p["focus_summary"],
            "prompt_text": p["prompt_text"],
            "text_preview": p["text"][:220],
        }
        for p in load_prompts(prompts_override)
    ]


def get_prompt_by_key(
    prompt_key: str, prompts_override: list[dict[str, Any]] | None = None
) -> dict[str, Any] | None:
    if not prompt_key:
        return None
    target = prompt_key.strip().lower()
    prompts = load_prompts(prompts_override)

    for p in prompts:
        if p["prompt_key"].strip().lower() == target or p["id"].strip().lower() == target:
            return p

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
    prompts_override: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """
    Resolve an orchestrator-chosen prompt key (or fall back by loan/transaction type)
    from the prompts passed by the frontend.
    """
    prompts = load_prompts(prompts_override)

    if selected_key:
        exact = get_prompt_by_key(selected_key, prompts_override=prompts)
        if exact:
            return exact

        low_sel = selected_key.strip().lower()
        for p in prompts:
            if low_sel in p["prompt_key"].lower() or p["prompt_key"].lower() in low_sel:
                return p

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


def format_prompt_catalog_for_orchestrator(
    prompts_override: list[dict[str, Any]] | None = None,
) -> str:
    """Build a concise prompt catalog for Orchestrator prompt routing."""
    lines: list[str] = []
    for p in load_prompts(prompts_override):
        lines.append(
            f"- KEY: {p['prompt_key']} | LoanType: {p['loan_type']} | Tx: {p['transaction_type']} | Focus: {p['focus_summary']}"
        )
    return "\n".join(lines)
