"use client";

import React from "react";

export const LOAN_SUMMARY_TABLE_ROWS: Array<
  [[string, string], [string, string]]
> = [
  [["Loan Number", "loan_number"], ["LE Issued Date", "le_issued_date"]],
  [["Agency Case No", "agency_case_no"], ["CD Received Date", "cd_received_date"]],
  [["Application Date", "application_date"], ["Close Date", "close_date"]],
  [["Approval Date", "approval_date"], ["Originator", "originator"]],
  [["Borrower I & Borrower II", "borrower_names"], ["Lender", "lender"]],
  [["Property", "property_address"], ["Title / Escrow", "title_escrow"]],
  [["Sales Price", "sales_price"], ["Processor", "processor"]],
  [["Loan Amount (1st MTG)", "loan_amount"], ["Underwriter", "underwriter"]],
  [["Appraised Value", "appraised_value"], ["Appraiser", "appraiser"]],
  [["Loan Type", "loan_type"], ["Credit Score", "credit_score"]],
  [["LTV / CLTV", "ltv_cltv"], ["Ratios (Front/Back)", "ratios_front_back"]],
  [["Rate", "interest_rate"], ["Auto Underwriting", "auto_underwriting"]],
  [["Term/Months", "term_months"], ["Occupancy Check", "occupancy_check"]],
  [["Occupancy Status", "occupancy_status"], ["QM Status", "qm_status"]],
];

export function getRiskBadgeClasses(riskLevel?: string | null, riskScore?: number | null): string {
  const lvl = String(riskLevel || "").trim().toLowerCase();
  if (lvl === "high" || riskScore === 3) {
    return "risk-badge-high";
  }
  if (lvl === "low" || riskScore === 1) {
    return "risk-badge-low";
  }
  return "risk-badge-moderate";
}

export function formatRiskLabel(
  riskLabel?: string | null,
  riskLevel?: string | null,
  riskScore?: number | null
): string {
  if (riskLabel && riskLabel.trim()) return riskLabel.trim();
  const lvl = String(riskLevel || "").trim().toLowerCase();
  if (lvl === "high" || riskScore === 3) return "(3) High";
  if (lvl === "low" || riskScore === 1) return "(1) Low";
  return "(2) Moderate";
}

function buildNarrative(row: Record<string, unknown>, cols: string[]): string {
  if (cols.length > 0) {
    const parts: string[] = [];
    for (const col of cols.slice(1)) {
      const val = String(row?.[col] ?? "").trim();
      if (!val || val === "—") continue;
      const cl = col.toLowerCase();
      if (
        cl.includes("issue") ||
        cl.includes("finding") ||
        cl.includes("description") ||
        cl.includes("detail") ||
        cl.includes("explanation")
      ) {
        parts.push(val);
      } else if (cl.includes("guideline") || cl.includes("reference") || cl.includes("citation")) {
        parts.push(`Guideline Referenced: ${val}.`);
      } else if (cl.includes("document")) {
        parts.push(`Document Checked: ${val}.`);
      } else if (cl.includes("quote") || cl.includes("evidence") || cl.includes("data point")) {
        parts.push(`Evidence / Data Point: ${val}.`);
      } else {
        parts.push(`${col}: ${val}.`);
      }
    }
    if (parts.length > 0) return parts.join(" ");
  }

  return String(row?.explanation ?? "Review required based on audit evidence.");
}

function buildFindingSummary(row: Record<string, unknown>, cols: string[]): string {
  const explicit = String(row?._finding_summary ?? "").trim();
  if (explicit) return explicit;

  let issueText = "";
  for (const col of cols) {
    const cl = col.toLowerCase();
    if (
      cl.includes("issue") ||
      cl.includes("finding") ||
      cl.includes("summary") ||
      cl.includes("explanation") ||
      cl.includes("deficiency") ||
      cl.includes("exception")
    ) {
      const val = String(row?.[col] ?? "").trim();
      if (val && val !== "—") {
        issueText = val;
        break;
      }
    }
  }
  if (!issueText) {
    issueText = String(row?.explanation ?? "").trim();
  }
  if (!issueText && cols.length > 0) {
    for (const col of cols) {
      const val = String(row?.[col] ?? "").trim();
      if (val && val !== "—") {
        issueText = val;
        break;
      }
    }
  }
  if (!issueText) return "Review and resolve this quality control finding.";
  const firstSentence = issueText.split(/(?<=[.!?])\s+/)[0] || issueText;
  return firstSentence.length > 220 ? `${firstSentence.slice(0, 217).trim()}...` : firstSentence;
}

interface AuditDocxPreviewProps {
  loanSummary?: Record<string, string | null> | null;
  columns?: string[];
  rows?: Array<Record<string, unknown>>;
  overallRiskLabel?: string | null;
  overallRiskLevel?: string | null;
  overallRiskScore?: number | null;
  summaryText?: string | null;
}

export default function AuditDocxPreview({
  loanSummary,
  columns = [],
  rows = [],
  overallRiskLabel,
  overallRiskLevel,
  overallRiskScore,
  summaryText,
}: AuditDocxPreviewProps) {
  const hasLoanSummary =
    loanSummary &&
    typeof loanSummary === "object" &&
    Object.values(loanSummary).some((v) => v && String(v).trim() !== "" && String(v).trim() !== "—");

  const qcRows = rows.filter((r) => {
    const st = String(r?._status ?? "").trim().toUpperCase();
    return st !== "PASS" && st !== "N/A";
  });

  if (!hasLoanSummary && qcRows.length === 0) {
    return null;
  }

  return (
    <div className="docx-preview-card">
      <h4 className="docx-preview-title">
        Individual Loan Summary (AUDIT)
      </h4>

      {hasLoanSummary && loanSummary && (
        <div className="docx-preview-table-wrap">
          <table className="docx-preview-table">
            <tbody>
              {LOAN_SUMMARY_TABLE_ROWS.map(([[leftLabel, leftKey], [rightLabel, rightKey]], idx) => (
                <tr key={idx}>
                  <td className="docx-preview-label">{leftLabel}</td>
                  <td className="docx-preview-value">
                    {loanSummary[leftKey] || "—"}
                  </td>
                  <td className="docx-preview-label">{rightLabel}</td>
                  <td className="docx-preview-value">
                    {loanSummary[rightKey] || "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div>
        <div className="docx-preview-qc-header">
          <h5 className="docx-preview-qc-title">Quality Control Results</h5>
          <span
            className={`risk-badge ${getRiskBadgeClasses(
              overallRiskLevel,
              overallRiskScore
            )}`}
          >
            Overall Risk: {formatRiskLabel(overallRiskLabel, overallRiskLevel, overallRiskScore)}
          </span>
        </div>

        {qcRows.length > 0 ? (
          <div className="docx-preview-findings" style={{ marginTop: 12 }}>
            {qcRows.map((row, idx) => {
              const rawArea =
                (columns.length > 0 ? String(row?.[columns[0]] ?? "").trim() : "") ||
                String(row?.field_path ?? `Audit Finding ${idx + 1}`).trim();
              const defectCode = String(row?._defect_code ?? "").trim();
              const title =
                defectCode && !rawArea.toUpperCase().includes(defectCode.toUpperCase())
                  ? `${rawArea} – ${defectCode}`
                  : rawArea;
              const riskLbl = formatRiskLabel(
                row?._risk_label as string | undefined,
                row?._risk_level as string | undefined,
                row?._risk_score as number | undefined
              );
              const badgeCls = getRiskBadgeClasses(
                row?._risk_level as string | undefined,
                row?._risk_score as number | undefined
              );
              const narrative = buildNarrative(row, columns);
              const findingSummary = buildFindingSummary(row, columns);
              const matchedSheet = String(row?._matched_checklist_sheet ?? "").trim();
              const matchedId = String(row?._matched_checklist_id ?? "").trim();

              return (
                <div key={idx} className="docx-preview-finding">
                  <p className="docx-preview-finding-title">{title}</p>
                  <div className="docx-preview-finding-meta">
                    <span className={`risk-badge ${badgeCls}`}>
                      {riskLbl}
                    </span>
                    {matchedId && (
                      <span className="docx-preview-checklist-ref">
                        Checklist ref: {matchedSheet ? `${matchedSheet} · ` : ""}
                        {matchedId}
                      </span>
                    )}
                  </div>
                  <p className="docx-preview-narrative">{narrative}</p>
                  <p className="docx-preview-summary">
                    <strong>Finding Summary: </strong>
                    {findingSummary}
                  </p>
                </div>
              );
            })}
          </div>
        ) : (
          <div style={{ marginTop: 10 }}>
            <p className="docx-preview-narrative">
              No quality control exceptions were identified during this audit.
            </p>
            {summaryText && (
              <p className="docx-preview-summary" style={{ marginTop: 6 }}>
                <strong>Finding Summary: </strong>
                {summaryText}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
