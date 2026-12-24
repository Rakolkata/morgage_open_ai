"use client";

import { useMemo, useState } from "react";
import {
  CheckCircle2,
  ClipboardCheck,
  Plus,
  Search,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import type { AuditorPromptOption } from "../../context/ChatContext";
import { formatRiskLabel, getRiskBadgeClasses } from "./AuditDocxPreview";

export interface ChecklistOption {
  id: string;
  sheet_name: string;
  item_no?: number;
  section?: string;
  checklist_item: string;
  risk_level: string;
  risk_score: number;
  risk_label?: string;
  defect_code?: string;
  keywords?: string[];
  match_score?: number;
}

export interface AuditConfirmationData {
  mode: "audit_confirmation";
  confirmation_status?: "pending" | "confirmed" | "cancelled";
  request_text?: string;
  document_id?: string;
  conversation_id?: string | null;
  extracted_data?: Record<string, unknown>;
  extracted_field_count?: number;
  extraction_warning_note?: string;
  selected_prompt_key?: string;
  prompt_label?: string;
  prompt_text?: string;
  columns?: string[];
  detected_loan_type?: string;
  detected_transaction_type?: string;
  reused_extraction_plan_loan_type?: boolean;
  reasoning?: string;
  rag_context?: Record<string, unknown>;
  selected_checklists?: ChecklistOption[];
}

interface AuditConfirmationCardProps {
  data: AuditConfirmationData;
  auditorPrompts: AuditorPromptOption[];
  isAuditing?: boolean;
  onConfirm: (confirmed: {
    loan_type: string;
    transaction_type: string;
    selected_prompt_key: string;
    prompt_label?: string;
    prompt_text: string;
    selected_checklists: ChecklistOption[];
    is_custom_prompt: boolean;
  }) => void;
  onCancel: () => void;
}

const LOAN_TYPE_OPTIONS = [
  "Conventional",
  "FHA",
  "VA",
  "USDA",
  "Non-QM / DSCR",
  "HELOC",
  "Closed-End Second Lien",
  "General",
];

export default function AuditConfirmationCard({
  data,
  auditorPrompts,
  isAuditing,
  onConfirm,
  onCancel,
}: AuditConfirmationCardProps) {
  const status = data.confirmation_status || "pending";
  const isLocked = status !== "pending" || Boolean(isAuditing);

  const [loanType, setLoanType] = useState<string>(
    data.detected_loan_type || "Conventional"
  );
  const [transactionType, setTransactionType] = useState<string>(
    data.detected_transaction_type || "General"
  );
  const [promptKey, setPromptKey] = useState<string>(
    data.selected_prompt_key || ""
  );
  const [promptLabel, setPromptLabel] = useState<string>(
    data.prompt_label || ""
  );
  const [promptText, setPromptText] = useState<string>(data.prompt_text || "");
  const [showPromptEditor, setShowPromptEditor] = useState<boolean>(false);

  const initialChecklists = useMemo(
    () => (Array.isArray(data.selected_checklists) ? data.selected_checklists : []),
    [data.selected_checklists]
  );

  const [availableChecklists, setAvailableChecklists] =
    useState<ChecklistOption[]>(initialChecklists);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(
    () => new Set(initialChecklists.map((c) => c.id))
  );
  const [checklistSearch, setChecklistSearch] = useState<string>("");
  const [showDbBrowser, setShowDbBrowser] = useState<boolean>(false);
  const [dbChecklists, setDbChecklists] = useState<ChecklistOption[]>([]);
  const [dbSearch, setDbSearch] = useState<string>("");
  const [dbLoading, setDbLoading] = useState<boolean>(false);

  const filteredChecklists = useMemo(() => {
    const q = checklistSearch.trim().toLowerCase();
    if (!q) return availableChecklists;
    return availableChecklists.filter((item) =>
      `${item.sheet_name} ${item.section || ""} ${item.defect_code || ""} ${item.checklist_item}`
        .toLowerCase()
        .includes(q)
    );
  }, [availableChecklists, checklistSearch]);

  const filteredDbChecklists = useMemo(() => {
    const q = dbSearch.trim().toLowerCase();
    const list = dbChecklists.filter(
      (item) => !availableChecklists.some((a) => a.id === item.id)
    );
    if (!q) return list.slice(0, 30);
    return list
      .filter((item) =>
        `${item.sheet_name} ${item.section || ""} ${item.defect_code || ""} ${item.checklist_item}`
          .toLowerCase()
          .includes(q)
      )
      .slice(0, 30);
  }, [dbChecklists, dbSearch, availableChecklists]);

  const toggleItem = (id: string) => {
    if (isLocked) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSelectPromptKey = (newKey: string) => {
    setPromptKey(newKey);
    const matched = auditorPrompts.find((p) => p.prompt_key === newKey);
    if (matched) {
      setPromptLabel(matched.prompt_label || "");
      setPromptText(matched.prompt_text || "");
      if (matched.loan_type && matched.loan_type !== "General") {
        setLoanType(matched.loan_type);
      }
      if (matched.transaction_type && matched.transaction_type !== "General") {
        setTransactionType(matched.transaction_type);
      }
    }
  };

  const openDbBrowser = async () => {
    if (showDbBrowser) {
      setShowDbBrowser(false);
      return;
    }
    setShowDbBrowser(true);
    if (dbChecklists.length > 0) return;
    setDbLoading(true);
    try {
      const res = await fetch("/api/checklists", { cache: "no-store" });
      const json = await res.json();
      if (json?.success && Array.isArray(json.checklists)) {
        setDbChecklists(json.checklists);
      }
    } catch (err) {
      console.error("Failed to load full checklists:", err);
    } finally {
      setDbLoading(false);
    }
  };

  const addChecklistFromDb = (item: ChecklistOption) => {
    if (isLocked) return;
    setAvailableChecklists((prev) =>
      prev.some((c) => c.id === item.id) ? prev : [item, ...prev]
    );
    setSelectedIds((prev) => new Set(prev).add(item.id));
  };

  const selectedList = availableChecklists.filter((c) => selectedIds.has(c.id));
  const originalPromptText = (data.prompt_text || "").trim();
  const isCustomPrompt =
    promptText.trim() !== originalPromptText ||
    promptKey !== (data.selected_prompt_key || "");

  const ragGuidelines = Array.isArray(data.rag_context?.guidelines)
    ? (data.rag_context!.guidelines as Array<Record<string, unknown>>)
    : [];

  return (
    <div className="audit-confirm-card">
      {/* Header */}
      <div className="audit-confirm-header">
        <div className="audit-confirm-title">
          <ShieldCheck size={18} />
          <span>Confirm Audit Plan Before Execution</span>
        </div>

        {status === "confirmed" && (
          <span className="audit-confirm-status-badge confirmed">
            <CheckCircle2 size={13} />
            Confirmed &amp; Audited
          </span>
        )}
        {status === "cancelled" && (
          <span className="audit-confirm-status-badge cancelled">
            <XCircle size={13} />
            Cancelled
          </span>
        )}
        {status === "pending" && (
          <span className="audit-confirm-status-badge pending">
            Awaiting Confirmation
          </span>
        )}
      </div>

      {/* Loan Type & Transaction Type */}
      <div className="audit-confirm-grid">
        <div className="audit-confirm-field">
          <label className="audit-confirm-label">
            <span>Loan Type</span>
            {data.reused_extraction_plan_loan_type && (
              <span className="audit-confirm-reused-tag">
                reused from extraction plan
              </span>
            )}
          </label>
          <select
            value={loanType}
            disabled={isLocked}
            onChange={(e) => setLoanType(e.target.value)}
            className="audit-confirm-select"
          >
            {!LOAN_TYPE_OPTIONS.includes(loanType) && loanType && (
              <option value={loanType}>{loanType}</option>
            )}
            {LOAN_TYPE_OPTIONS.map((opt) => (
              <option key={opt} value={opt}>
                {opt}
              </option>
            ))}
          </select>
        </div>

        <div className="audit-confirm-field">
          <label className="audit-confirm-label">
            <span>Transaction Type</span>
          </label>
          <input
            type="text"
            value={transactionType}
            disabled={isLocked}
            onChange={(e) => setTransactionType(e.target.value)}
            className="audit-confirm-input"
          />
        </div>
      </div>

      {/* Selected Auditing Prompt */}
      <div className="audit-confirm-section">
        <div className="audit-confirm-section-header">
          <span className="audit-confirm-section-title">
            Selected Auditing Prompt
          </span>
          <button
            type="button"
            onClick={() => setShowPromptEditor((prev) => !prev)}
            className="audit-confirm-link-btn"
          >
            {showPromptEditor ? "Hide Prompt Text" : "Review / Edit Prompt"}
          </button>
        </div>

        {auditorPrompts.length > 0 ? (
          <select
            value={promptKey}
            disabled={isLocked}
            onChange={(e) => handleSelectPromptKey(e.target.value)}
            className="audit-confirm-select"
          >
            {!auditorPrompts.some((p) => p.prompt_key === promptKey) && promptKey && (
              <option value={promptKey}>{promptKey}</option>
            )}
            {auditorPrompts.map((p) => (
              <option key={p.id} value={p.prompt_key}>
                {p.prompt_key}
              </option>
            ))}
          </select>
        ) : (
          <p className="audit-confirm-item-text">{promptKey || "Standard Audit Prompt"}</p>
        )}

        {data.reasoning && (
          <p className="audit-confirm-reasoning">
            <strong>Orchestrator Reason:</strong> {data.reasoning}
          </p>
        )}

        {showPromptEditor && (
          <textarea
            value={promptText}
            disabled={isLocked}
            onChange={(e) => setPromptText(e.target.value)}
            rows={6}
            className="audit-confirm-textarea"
          />
        )}
      </div>

      {/* Summary Badges */}
      <div className="audit-confirm-stats">
        <span className="audit-confirm-stat-pill emerald">
          Extracted Data: {data.extracted_field_count ?? 0} field(s) reused
        </span>
        <span className="audit-confirm-stat-pill blue">
          RAG Guidelines:{" "}
          {data.rag_context?.rag_status === "LOW_CONFIDENCE_FALLBACK"
            ? "Baseline Fallback"
            : `${ragGuidelines.length} grounded rule(s)`}
        </span>
        <span className="audit-confirm-stat-pill slate">
          Checklists Selected: {selectedList.length} / {availableChecklists.length}
        </span>
      </div>

      {/* Selected PC Checklists Review Panel */}
      <div className="audit-confirm-section">
        <div className="audit-confirm-section-header">
          <div className="audit-confirm-section-title">
            <ClipboardCheck size={15} />
            <span>Selected PC Checklists (for Risk Scoring)</span>
          </div>

          {!isLocked && (
            <div className="audit-confirm-toolbar">
              <button
                type="button"
                onClick={() =>
                  setSelectedIds(new Set(availableChecklists.map((c) => c.id)))
                }
                className="audit-confirm-mini-btn"
              >
                Select All
              </button>
              <button
                type="button"
                onClick={() => setSelectedIds(new Set())}
                className="audit-confirm-mini-btn"
              >
                Clear All
              </button>
              <button
                type="button"
                onClick={() => void openDbBrowser()}
                className="audit-confirm-mini-btn primary"
              >
                <Plus size={12} />
                {showDbBrowser ? "Hide DB Search" : "Add Checklist"}
              </button>
            </div>
          )}
        </div>

        {/* Search inside selected checklists */}
        <div className="audit-confirm-search-wrap">
          <Search size={14} className="audit-confirm-search-icon" />
          <input
            type="text"
            value={checklistSearch}
            onChange={(e) => setChecklistSearch(e.target.value)}
            placeholder="Filter selected checklists by keyword, sheet, or defect code..."
            className="audit-confirm-search-input"
          />
        </div>

        {/* Optional DB Checklist Browser */}
        {showDbBrowser && !isLocked && (
          <div className="audit-confirm-db-drawer">
            <input
              type="text"
              value={dbSearch}
              onChange={(e) => setDbSearch(e.target.value)}
              placeholder="Search all 655 PostgreSQL checklists to add..."
              className="audit-confirm-input"
            />
            {dbLoading ? (
              <p className="audit-confirm-empty">Loading checklists...</p>
            ) : (
              <div className="audit-confirm-db-list">
                {filteredDbChecklists.map((item) => (
                  <div key={item.id} className="audit-confirm-db-item">
                    <div className="audit-confirm-item-body">
                      <div className="audit-confirm-item-meta">
                        <span className="audit-confirm-sheet-badge">
                          {item.sheet_name}
                        </span>
                        <span
                          className={`risk-badge ${getRiskBadgeClasses(
                            item.risk_level,
                            item.risk_score
                          )}`}
                        >
                          {formatRiskLabel(item.risk_label, item.risk_level, item.risk_score)}
                        </span>
                        {item.defect_code && (
                          <span className="audit-confirm-code-badge">
                            {item.defect_code}
                          </span>
                        )}
                      </div>
                      <p className="audit-confirm-item-text">{item.checklist_item}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => addChecklistFromDb(item)}
                      className="audit-confirm-add-btn"
                    >
                      Add
                    </button>
                  </div>
                ))}
                {filteredDbChecklists.length === 0 && (
                  <p className="audit-confirm-empty">
                    No additional matching checklists found.
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        {/* Scrollable selected checklist items */}
        <div className="audit-confirm-checklist-box">
          {filteredChecklists.map((item) => {
            const checked = selectedIds.has(item.id);
            return (
              <label
                key={item.id}
                className={`audit-confirm-checklist-row${checked ? "" : " unchecked"}`}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={isLocked}
                  onChange={() => toggleItem(item.id)}
                  className="audit-confirm-checkbox"
                />
                <div className="audit-confirm-item-body">
                  <div className="audit-confirm-item-meta">
                    <span className="audit-confirm-sheet-badge">
                      {item.sheet_name}
                    </span>
                    <span
                      className={`risk-badge ${getRiskBadgeClasses(
                        item.risk_level,
                        item.risk_score
                      )}`}
                    >
                      {formatRiskLabel(item.risk_label, item.risk_level, item.risk_score)}
                    </span>
                    {item.defect_code && (
                      <span className="audit-confirm-code-badge">
                        {item.defect_code}
                      </span>
                    )}
                    {item.section && (
                      <span className="audit-confirm-section-tag">
                        {item.section}
                      </span>
                    )}
                  </div>
                  <p className="audit-confirm-item-text">{item.checklist_item}</p>
                </div>
              </label>
            );
          })}
          {filteredChecklists.length === 0 && (
            <p className="audit-confirm-empty">
              No checklists match the current filter.
            </p>
          )}
        </div>
      </div>

      {/* Confirmation Actions */}
      {status === "pending" && (
        <div className="audit-confirm-actions">
          <button
            type="button"
            disabled={isLocked}
            onClick={() =>
              onConfirm({
                loan_type: loanType,
                transaction_type: transactionType,
                selected_prompt_key: promptKey,
                prompt_label: promptLabel,
                prompt_text: promptText,
                selected_checklists: selectedList,
                is_custom_prompt: isCustomPrompt,
              })
            }
            className="audit-confirm-btn-primary"
          >
            <CheckCircle2 size={15} />
            <span>{isAuditing ? "Running Audit..." : "Confirm & Run Audit"}</span>
          </button>

          <button
            type="button"
            disabled={isLocked}
            onClick={onCancel}
            className="audit-confirm-btn-cancel"
          >
            <XCircle size={15} />
            <span>Cancel</span>
          </button>
        </div>
      )}
    </div>
  );
}
