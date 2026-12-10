from __future__ import annotations

import json
import logging
import os
import re
from typing import Any

import psycopg
from psycopg.rows import dict_row

from app.config import get_settings
from app.errors import AppError

logger = logging.getLogger(__name__)

DEFAULT_AUDIT_COLUMNS: list[str] = [
    "Audit Area",
    "Document Checked",
    "Issue Found",
    "Guideline Referenced",
    "Exact Quote/Data Point",
]


def _get_db_dsn() -> str:
    env_url = os.getenv("DATABASE_URL", "").strip()
    if env_url:
        return env_url
    settings = get_settings()
    return (
        f"postgresql://{settings.db_user}:{settings.db_password}"
        f"@{settings.db_host}:{settings.db_port}/{settings.db_name}"
    )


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


def extract_focus_summary_from_text(
    prompt_text: str, fallback: str = ""
) -> str:
    """Build a concise phase/focus summary from prompt text."""
    phases = re.findall(r"(Phase\s+\d+\s*:\s*[^\n:]+)", prompt_text or "", flags=re.IGNORECASE)
    if phases:
        return "; ".join(p.strip().rstrip(":") for p in phases)
    cleaned = re.sub(r"\s+", " ", (prompt_text or "").strip())
    if cleaned:
        return cleaned[:220]
    return fallback


def _normalize_row(row: dict[str, Any], idx: int = 1) -> dict[str, Any]:
    key = str(row.get("prompt_key") or row.get("prompt_id") or "").strip()
    text = str(row.get("prompt_text") or "").strip()
    raw_cols = row.get("columns")
    if isinstance(raw_cols, str):
        try:
            raw_cols = json.loads(raw_cols)
        except Exception:
            raw_cols = None
    cols = list(raw_cols) if isinstance(raw_cols, list) and raw_cols else list(DEFAULT_AUDIT_COLUMNS)

    return {
        "id": str(row.get("id") or f"prompt_{idx:03d}"),
        "prompt_id": str(row.get("prompt_id") or key),
        "prompt_key": key,
        "title": key,
        "category": str(row.get("category") or "Post-Closing"),
        "loan_type": str(row.get("loan_type") or "General"),
        "transaction_type": str(row.get("transaction_type") or "General"),
        "prompt_label": str(row.get("prompt_label") or f"Prompt {idx}"),
        "columns": cols,
        "focus_summary": str(row.get("focus_summary") or text[:180]),
        "prompt_text": text,
        "text": text,
        "created_at": row.get("created_at").isoformat() if row.get("created_at") else None,
        "updated_at": row.get("updated_at").isoformat() if row.get("updated_at") else None,
    }


def load_prompts() -> list[dict[str, Any]]:
    """
    Load all auditor prompts directly from the PostgreSQL `auditor_prompts` table.
    Always reads fresh data from the database so edits take effect immediately.
    """
    dsn = _get_db_dsn()
    try:
        with psycopg.connect(dsn, row_factory=dict_row) as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT id, prompt_id, prompt_key, category, loan_type,
                           transaction_type, prompt_label, columns,
                           focus_summary, prompt_text, created_at, updated_at
                    FROM auditor_prompts
                    ORDER BY id ASC
                    """
                )
                rows = cur.fetchall()
    except Exception as exc:
        logger.error("Failed to query auditor_prompts table: %s", exc)
        raise AppError(
            "PROMPT_LIBRARY_DB_ERROR",
            f"Could not load auditor prompts from database: {exc}",
            500,
        ) from exc

    normalized = [
        _normalize_row(row, idx)
        for idx, row in enumerate(rows, start=1)
        if str(row.get("prompt_key") or row.get("prompt_id") or "").strip()
        and str(row.get("prompt_text") or "").strip()
    ]

    if not normalized:
        raise AppError(
            "PROMPT_LIBRARY_MISSING",
            "No auditor prompts were found in the auditor_prompts database table.",
            500,
        )

    return normalized


def update_prompt_in_db(
    prompt_identifier: str,
    prompt_text: str,
    columns: list[str] | None = None,
    focus_summary: str | None = None,
) -> dict[str, Any]:
    """Update an existing auditor prompt in PostgreSQL `auditor_prompts`."""
    cleaned_text = (prompt_text or "").strip()
    if not cleaned_text:
        raise AppError("INVALID_PROMPT", "Prompt text cannot be empty.", 400)

    dsn = _get_db_dsn()
    try:
        with psycopg.connect(dsn, row_factory=dict_row) as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT id, prompt_id, prompt_key, category, loan_type,
                           transaction_type, prompt_label, columns,
                           focus_summary, prompt_text, created_at, updated_at
                    FROM auditor_prompts
                    WHERE id = %s OR prompt_key = %s OR prompt_id = %s
                    LIMIT 1
                    """,
                    (prompt_identifier, prompt_identifier, prompt_identifier),
                )
                existing = cur.fetchone()
                if not existing:
                    raise AppError(
                        "UNKNOWN_PROMPT",
                        f"Auditor prompt '{prompt_identifier}' was not found in the database.",
                        404,
                    )

                existing_cols = existing.get("columns")
                if not isinstance(existing_cols, list):
                    existing_cols = list(DEFAULT_AUDIT_COLUMNS)

                next_cols = (
                    columns
                    if isinstance(columns, list) and len(columns) >= 2
                    else extract_columns_from_text(cleaned_text, fallback=existing_cols)
                )
                next_summary = (
                    focus_summary.strip()
                    if isinstance(focus_summary, str) and focus_summary.strip()
                    else extract_focus_summary_from_text(
                        cleaned_text,
                        fallback=str(existing.get("focus_summary") or ""),
                    )
                )

                cur.execute(
                    """
                    UPDATE auditor_prompts
                    SET prompt_text = %s,
                        columns = %s::jsonb,
                        focus_summary = %s,
                        updated_at = NOW()
                    WHERE id = %s
                    RETURNING id, prompt_id, prompt_key, category, loan_type,
                              transaction_type, prompt_label, columns,
                              focus_summary, prompt_text, created_at, updated_at
                    """,
                    (
                        cleaned_text,
                        json.dumps(next_cols),
                        next_summary,
                        existing["id"],
                    ),
                )
                updated_row = cur.fetchone()
            conn.commit()
    except AppError:
        raise
    except Exception as exc:
        logger.error("Failed to update auditor_prompts row '%s': %s", prompt_identifier, exc)
        raise AppError(
            "PROMPT_LIBRARY_DB_ERROR",
            f"Could not update auditor prompt in database: {exc}",
            500,
        ) from exc

    return _normalize_row(updated_row)


def public_prompts() -> list[dict[str, Any]]:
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
            "updated_at": p.get("updated_at"),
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
    to an exact prompt record in the PostgreSQL `auditor_prompts` table.
    """
    prompts = load_prompts()

    if selected_key:
        exact = get_prompt_by_key(selected_key)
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


def format_prompt_catalog_for_orchestrator() -> str:
    """
    Build a concise, readable prompt catalog so the Orchestrator Agent can inspect
    all available audit prompts stored in PostgreSQL and pick the exact best Prompt Key.
    """
    lines: list[str] = []
    for p in load_prompts():
        lines.append(
            f"- KEY: {p['prompt_key']} | LoanType: {p['loan_type']} | Tx: {p['transaction_type']} | Focus: {p['focus_summary']}"
        )
    return "\n".join(lines)
