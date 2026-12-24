from __future__ import annotations

import re
from typing import Any

_STOPWORDS = {
    "a", "an", "the", "and", "or", "but", "if", "then", "else", "for", "of", "to",
    "in", "on", "at", "by", "with", "from", "as", "is", "are", "was", "were", "be",
    "been", "being", "have", "has", "had", "do", "does", "did", "that", "this",
    "these", "those", "it", "its", "not", "no", "all", "any", "each", "both",
    "such", "only", "own", "same", "so", "than", "too", "very", "can", "will",
    "just", "should", "must", "may", "might", "per", "file", "loan", "document",
    "documents", "check", "checked", "verified", "verify", "confirm", "ensure",
    "found", "missing", "issue", "issues", "audit", "area", "review", "required",
    "section", "page", "guideline", "referenced", "exact", "quote", "data", "point",
}

_DEFECT_CODE_RE = re.compile(r"\b([A-Z]{2,4}\d{2,4}[A-Z]?)\b")


def normalize_risk(risk_level: Any = None, risk_score: Any = None) -> tuple[str, int, str]:
    raw_level = str(risk_level or "").strip().lower()
    raw_score: int | None = None
    if isinstance(risk_score, (int, float)) and int(risk_score) in {1, 2, 3}:
        raw_score = int(risk_score)

    if raw_level == "high" or raw_score == 3:
        return "High", 3, "(3) High"
    if raw_level == "low" or raw_score == 1:
        return "Low", 1, "(1) Low"
    return "Moderate", 2, "(2) Moderate"


def _tokenize(text: str) -> set[str]:
    if not text:
        return set()
    cleaned = re.sub(r"[^a-z0-9%./\-]+", " ", text.lower())
    tokens: set[str] = set()
    for tok in cleaned.split():
        t = tok.strip(".-/")
        if len(t) >= 2 and t not in _STOPWORDS:
            tokens.add(t)
    return tokens


def extract_explicit_defect_code(text: str) -> str:
    if not text:
        return ""
    for match in _DEFECT_CODE_RE.finditer(text):
        code = match.group(1)
        # Skip common mortgage acronyms that look like codes
        if code.startswith(("CD", "LE", "VA", "FHA", "URLA", "DOT", "DU", "LP", "HUD", "CFR", "IRS", "PDF", "QM", "ATR", "APR", "TIP", "LTV", "DTI")):
            continue
        return code
    return ""


def _fallback_risk_heuristic(text: str) -> tuple[str, int, str]:
    lower = (text or "").lower()
    high_terms = [
        "fraud", "forgery", "fabricated", "altered document", "misrepresentation",
        "invalid ssn", "hoepa", "high-cost", "hcml", "ability-to-repay", "atr violation",
        "qm violation", "points and fees", "unsigned note", "missing note",
        "missing security instrument", "unrecorded deed", "occupancy fraud",
        "undisclosed debt", "unverified income", "identity theft", "ofac", "ldp", "gsa",
        "caivrs", "uninsured flood", "no flood insurance", "rescission violation",
    ]
    low_terms = [
        "typo", "typographical", "clerical", "trailing zero", "formatting",
        "minor spelling", "capitalization", "spacing", "punctuation", "page numbering",
        "illegible copy", "duplicate page", "label mismatch", "cosmetic",
    ]
    if any(t in lower for t in high_terms):
        return "High", 3, "(3) High"
    if any(t in lower for t in low_terms):
        return "Low", 1, "(1) Low"
    return "Moderate", 2, "(2) Moderate"


def score_finding_risk(
    finding_text: str,
    defect_code: str = "",
    checklists: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Match a single audit finding against PostgreSQL pc_checklists items passed via HTTP."""
    text = (finding_text or "").strip()
    lower_text = text.lower()
    query_tokens = _tokenize(text)
    explicit_code = (defect_code or "").strip() or extract_explicit_defect_code(text)

    if not checklists:
        level, score, label = _fallback_risk_heuristic(text)
        return {
            "risk_level": level,
            "risk_score": score,
            "risk_label": label,
            "defect_code": explicit_code,
            "matched_checklist_id": None,
            "matched_checklist_sheet": None,
            "matched_checklist_section": None,
            "matched_checklist_item": None,
            "match_score": 0.0,
        }

    # Domain hints for sheet boosting
    wants_trid = any(k in lower_text for k in ["trid", "loan estimate", "closing disclosure", "tolerance", "0%", "10%", "3 business day", "7 business day", "change of circumstance", "apr ", "tip", "h-24", "h-25", "service provider list", "earnest money", "emd"])
    wants_atr_qm = any(k in lower_text for k in ["atr", "qm", "ability-to-repay", "ability to repay", "qualified mortgage", "apor", "points and fees", "hoepa", "prepayment penalty", "negative amortization", "balloon", "43%", "1026.43"])
    wants_pc = any(k in lower_text for k in ["credit inquiry", "lox", "letter of explanation", "hud 4000.1", "vvoe", "4506", "bank statement", "appraisal", "title", "flood", "mers", "note", "deed of trust", "1003", "urla", "escrow", "underwriter", "ptf", "prior-to-funding"])

    # High-signal domain phrase pairs to break ties accurately
    phrase_pairs = [
        ("credit inquiry", "credit inquir", 4.0),
        ("letter of explanation", "letter of explanation", 2.5),
        ("lox", "lox", 2.5),
        ("earnest money", "earnest money", 4.5),
        ("emd", "earnest money", 4.0),
        ("emd", "emd", 3.5),
        ("source of funds", "source of funds", 2.0),
        ("1%", "1%", 1.5),
        ("flood", "flood", 2.5),
        ("4506", "4506", 3.0),
        ("vvoe", "vvoe", 3.0),
        ("caivrs", "caivrs", 3.5),
        ("hoepa", "hoepa", 3.5),
        ("points and fees", "points and fees", 3.0),
        ("tolerance", "tolerance", 2.5),
        ("change of circumstance", "change of circumstance", 3.0),
        ("rescission", "rescission", 3.0),
        ("appraisal", "appraisal", 2.0),
        ("gift", "gift", 2.5),
        ("ssn", "ssn", 3.0),
        ("occupancy", "occupancy", 2.0),
        ("dti", "dti", 2.0),
        ("ltv", "ltv", 2.0),
        ("note", "note", 1.0),
        ("hud-92900", "92900", 3.0),
        ("ufmip", "ufmip", 3.5),
        ("irrrl", "irrrl", 3.5),
        ("coe", "coe", 2.5),
        ("escrow", "escrow", 2.0),
        ("title", "title", 1.5),
    ]

    best_item: dict[str, Any] | None = None
    best_score = 0.0

    for item in checklists:
        if not isinstance(item, dict):
            continue

        item_code = str(item.get("defect_code") or "").strip()
        sheet = str(item.get("sheet_name") or "").strip()
        section = str(item.get("section") or "").strip()
        item_text = str(item.get("checklist_item") or "").strip()
        item_lower = f"{section} {item_text}".lower()

        # Strong boost if defect code explicitly matches
        score = 0.0
        if explicit_code and item_code and explicit_code.upper() == item_code.upper():
            score += 10.0

        kw_raw = item.get("keywords")
        kw_tokens: set[str] = set()
        if isinstance(kw_raw, list):
            for kw in kw_raw:
                kw_tokens.update(_tokenize(str(kw)))

        item_tokens = kw_tokens or _tokenize(item_lower)
        overlap = query_tokens.intersection(item_tokens)
        if overlap:
            # Reward overlap weighted by proportion of matched query terms
            denom = max(min(len(query_tokens), 12), 1)
            score += len(overlap) * 1.15 + (len(overlap) / denom) * 2.0

        # Boost exact phrase matches
        for q_phrase, i_phrase, weight in phrase_pairs:
            if q_phrase in lower_text and i_phrase in item_lower:
                score += weight

        # Sheet relevance boost
        sheet_lower = sheet.lower()
        if wants_trid and "trid" in sheet_lower:
            score += 1.2
        elif wants_atr_qm and "atr" in sheet_lower:
            score += 1.4
        elif wants_pc and "pc" in sheet_lower:
            score += 0.8

        # Slight section keyword overlap boost
        section_overlap = query_tokens.intersection(_tokenize(section))
        if section_overlap:
            score += len(section_overlap) * 0.7

        if score > best_score:
            best_score = score
            best_item = item

    # Require a minimal meaningful match; otherwise fallback to heuristic
    if best_item and best_score >= 2.2:
        level, r_score, label = normalize_risk(
            best_item.get("risk_level"),
            best_item.get("risk_score"),
        )
        matched_code = explicit_code or str(best_item.get("defect_code") or "").strip()
        return {
            "risk_level": level,
            "risk_score": r_score,
            "risk_label": label,
            "defect_code": matched_code,
            "matched_checklist_id": best_item.get("id"),
            "matched_checklist_sheet": best_item.get("sheet_name"),
            "matched_checklist_section": best_item.get("section"),
            "matched_checklist_item": best_item.get("checklist_item"),
            "match_score": round(best_score, 3),
        }

    level, r_score, label = _fallback_risk_heuristic(text)
    return {
        "risk_level": level,
        "risk_score": r_score,
        "risk_label": label,
        "defect_code": explicit_code,
        "matched_checklist_id": best_item.get("id") if best_item and best_score > 0 else None,
        "matched_checklist_sheet": best_item.get("sheet_name") if best_item and best_score > 0 else None,
        "matched_checklist_section": best_item.get("section") if best_item and best_score > 0 else None,
        "matched_checklist_item": best_item.get("checklist_item") if best_item and best_score > 0 else None,
        "match_score": round(best_score, 3),
    }


def score_audit_rows(
    rows: list[dict[str, Any]],
    columns: list[str] | None = None,
    checklists: list[dict[str, Any]] | None = None,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Annotate every audit row with risk scoring from pc_checklists and compute overall loan risk."""
    scored_rows: list[dict[str, Any]] = []
    risk_counts = {"low": 0, "moderate": 0, "high": 0}
    actionable_scores: list[int] = []

    cols = list(columns or [])

    for row in rows:
        item = dict(row)
        status = str(item.get("_status") or "REVIEW_REQUIRED").strip().upper()

        if cols:
            parts = [str(item.get(c, "")) for c in cols if item.get(c) and str(item.get(c)).strip() != "—"]
        else:
            parts = [str(v) for k, v in item.items() if not k.startswith("_") and v and str(v).strip() != "—"]

        combined_text = " | ".join(parts)
        existing_code = str(item.get("_defect_code") or "").strip()

        if status in {"PASS", "N/A"}:
            # Passing / N/A checks do not elevate overall loan risk
            scored_rows.append(
                {
                    **item,
                    "_risk_level": "Low",
                    "_risk_score": 1,
                    "_risk_label": "(1) Low",
                    "_defect_code": existing_code,
                    "_matched_checklist_id": None,
                    "_matched_checklist_sheet": None,
                    "_matched_checklist_section": None,
                    "_matched_checklist_item": None,
                }
            )
            continue

        risk_info = score_finding_risk(
            finding_text=combined_text,
            defect_code=existing_code,
            checklists=checklists,
        )

        lvl_key = risk_info["risk_level"].lower()
        if lvl_key in risk_counts:
            risk_counts[lvl_key] += 1
        actionable_scores.append(risk_info["risk_score"])

        scored_rows.append(
            {
                **item,
                "_risk_level": risk_info["risk_level"],
                "_risk_score": risk_info["risk_score"],
                "_risk_label": risk_info["risk_label"],
                "_defect_code": risk_info["defect_code"],
                "_matched_checklist_id": risk_info["matched_checklist_id"],
                "_matched_checklist_sheet": risk_info["matched_checklist_sheet"],
                "_matched_checklist_section": risk_info["matched_checklist_section"],
                "_matched_checklist_item": risk_info["matched_checklist_item"],
            }
        )

    if actionable_scores:
        max_score = max(actionable_scores)
        overall_level, overall_score, overall_label = normalize_risk(risk_score=max_score)
    else:
        overall_level, overall_score, overall_label = ("Low", 1, "(1) Low")

    return scored_rows, {
        "overall_risk_level": overall_level,
        "overall_risk_score": overall_score,
        "overall_risk_label": overall_label,
        "risk_counts": risk_counts,
    }


def select_relevant_checklists(
    *,
    loan_type: str | None = None,
    transaction_type: str | None = None,
    prompt_key: str | None = None,
    prompt_text: str | None = None,
    extracted_data: Any = None,
    document_content: str | None = None,
    checklists: list[dict[str, Any]] | None = None,
    limit: int = 25,
) -> list[dict[str, Any]]:
    """
    Deterministically select the most relevant PC Checklist items (PC Checklist, TRID, ATR & QM)
    for human-in-the-loop review before the Auditor executes.
    """
    if not checklists:
        return []

    context_parts: list[str] = [
        str(loan_type or ""),
        str(transaction_type or ""),
        str(prompt_key or ""),
        str(prompt_text or "")[:1800],
    ]

    if isinstance(extracted_data, dict):
        ext_fields = extracted_data.get("extracted_fields") or extracted_data.get("fields")
        if isinstance(ext_fields, list):
            for f in ext_fields[:40]:
                if isinstance(f, dict):
                    context_parts.append(f"{f.get('field_path', '')} {f.get('value', '')}")
    elif isinstance(extracted_data, list):
        for f in extracted_data[:40]:
            if isinstance(f, dict):
                context_parts.append(f"{f.get('field_path', '')} {f.get('value', '')}")

    if document_content:
        context_parts.append(str(document_content)[:2500])

    combined_text = " ".join(context_parts)
    lower_ctx = combined_text.lower()
    ctx_tokens = _tokenize(combined_text)

    # High-signal domain phrase boosts aligned with US mortgage loan types & prompts
    domain_phrases = [
        ("fha", "fha", 4.5),
        ("fha", "hud", 3.5),
        ("fha", "92900", 4.0),
        ("fha", "caivrs", 3.5),
        ("fha", "ufmip", 3.5),
        ("va", "va ", 4.0),
        ("va", "veteran", 3.5),
        ("va", "irrrl", 4.5),
        ("va", "coe", 3.5),
        ("usda", "usda", 4.5),
        ("usda", "rural", 3.5),
        ("usda", "3555", 4.0),
        ("dscr", "dscr", 4.5),
        ("dscr", "investment", 3.0),
        ("heloc", "heloc", 4.5),
        ("heloc", "open-end", 4.0),
        ("second lien", "second", 3.5),
        ("subordinate", "subordinate", 3.5),
        ("conventional", "fannie", 3.0),
        ("conventional", "freddie", 3.0),
        ("conventional", "aus", 2.5),
        ("trid", "trid", 3.5),
        ("loan estimate", "loan estimate", 3.0),
        ("closing disclosure", "closing disclosure", 3.0),
        ("tolerance", "tolerance", 3.0),
        ("atr", "atr", 3.5),
        ("qm", "qualified mortgage", 3.5),
        ("points and fees", "points and fees", 3.5),
        ("credit inquiry", "credit inquir", 4.0),
        ("lox", "lox", 3.0),
        ("earnest money", "earnest money", 4.0),
        ("emd", "earnest money", 3.5),
        ("appraisal", "appraisal", 2.5),
        ("title", "title", 2.5),
        ("escrow", "escrow", 2.5),
        ("flood", "flood", 3.0),
        ("4506", "4506", 3.0),
        ("vvoe", "vvoe", 3.0),
        ("occupancy", "occupancy", 2.5),
        ("rescission", "rescission", 3.5),
        ("refinance", "refinance", 2.5),
        ("cash-out", "cash-out", 3.0),
        ("streamline", "streamline", 3.5),
        ("note", "note", 1.5),
        ("dti", "dti", 2.5),
    ]

    wants_trid = any(k in lower_ctx for k in ["trid", "loan estimate", "closing disclosure", "tolerance", "cd", "le", "apr", "earnest money", "emd"])
    wants_atr_qm = any(k in lower_ctx for k in ["atr", "qm", "ability-to-repay", "qualified mortgage", "points and fees", "hoepa", "apor", "conventional", "fha", "va", "usda"])

    scored: list[tuple[float, dict[str, Any]]] = []
    for item in checklists:
        if not isinstance(item, dict):
            continue
        sheet = str(item.get("sheet_name") or "").strip()
        section = str(item.get("section") or "").strip()
        text = str(item.get("checklist_item") or "").strip()
        item_lower = f"{sheet} {section} {text}".lower()

        kw_raw = item.get("keywords")
        kw_tokens: set[str] = set()
        if isinstance(kw_raw, list):
            for kw in kw_raw:
                kw_tokens.update(_tokenize(str(kw)))
        item_tokens = kw_tokens or _tokenize(item_lower)

        overlap = ctx_tokens.intersection(item_tokens)
        score = len(overlap) * 1.1

        sec_overlap = ctx_tokens.intersection(_tokenize(section))
        score += len(sec_overlap) * 0.9

        for ctx_p, item_p, w in domain_phrases:
            if ctx_p in lower_ctx and item_p in item_lower:
                score += w

        sheet_lower = sheet.lower()
        if wants_trid and "trid" in sheet_lower:
            score += 1.5
        elif wants_atr_qm and "atr" in sheet_lower:
            score += 1.5
        elif "pc" in sheet_lower:
            score += 0.6

        # Slightly prioritize High/Moderate items so critical checks surface first
        level, r_score, label = normalize_risk(item.get("risk_level"), item.get("risk_score"))
        if r_score == 3:
            score += 0.6
        elif r_score == 2:
            score += 0.3

        scored.append(
            (
                score,
                {
                    "id": item.get("id"),
                    "sheet_name": sheet,
                    "item_no": item.get("item_no"),
                    "section": section,
                    "checklist_item": text,
                    "risk_level": level,
                    "risk_score": r_score,
                    "risk_label": label,
                    "defect_code": str(item.get("defect_code") or "").strip(),
                    "keywords": item.get("keywords") if isinstance(item.get("keywords"), list) else [],
                    "match_score": round(score, 2),
                },
            )
        )

    scored.sort(key=lambda pair: (-pair[0], int(pair[1].get("item_no") or 0)))

    # Ensure balanced representation across sheets when items exist in each sheet
    selected: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    sheet_caps = {"PC Checklist": max(8, limit // 2), "TRID": max(5, limit // 4), "ATR & QM": max(4, limit // 5)}
    sheet_counts: dict[str, int] = {}

    for _, entry in scored:
        cid = str(entry.get("id") or "")
        sh = str(entry.get("sheet_name") or "")
        if not cid or cid in seen_ids:
            continue
        cap = sheet_caps.get(sh, limit)
        if sheet_counts.get(sh, 0) >= cap:
            continue
        selected.append(entry)
        seen_ids.add(cid)
        sheet_counts[sh] = sheet_counts.get(sh, 0) + 1
        if len(selected) >= limit:
            break

    # Backfill if caps left remaining slots
    if len(selected) < limit:
        for _, entry in scored:
            cid = str(entry.get("id") or "")
            if not cid or cid in seen_ids:
                continue
            selected.append(entry)
            seen_ids.add(cid)
            if len(selected) >= limit:
                break

    return selected
