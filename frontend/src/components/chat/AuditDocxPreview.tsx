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
    return "bg-red-100 text-red-800 border-red-300";
  }
  if (lvl === "low" || riskScore === 1) {
    return "bg-emerald-100 text-emerald-800 border-emerald-300";
  }
  return "bg-amber-100 text-amber-800 border-amber-300";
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
    <div className="mt-3 rounded-lg border border-slate-300 bg-white p-4 shadow-sm space-y-4">
      <div className="text-center">
        <h4 className="text-base font-bold" style={{ color: "#1F4E78" }}>
          Individual Loan Summary (AUDIT)
        </h4>
      </div>

      {hasLoanSummary && loanSummary && (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-xs text-slate-800">
            <tbody>
              {LOAN_SUMMARY_TABLE_ROWS.map(([[leftLabel, leftKey], [rightLabel, rightKey]], idx) => (
                <tr key={idx}>
                  <td className="border border-slate-400 bg-slate-50 px-2 py-1 font-medium w-[22%]">
                    {leftLabel}
                  </td>
                  <td className="border border-slate-400 px-2 py-1 w-[28%]">
                    {loanSummary[leftKey] || "—"}
                  </td>
                  <td className="border border-slate-400 bg-slate-50 px-2 py-1 font-medium w-[22%]">
                    {rightLabel}
                  </td>
                  <td className="border border-slate-400 px-2 py-1 w-[28%]">
                    {loanSummary[rightKey] || "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="space-y-3 pt-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h5 className="text-sm font-bold text-slate-900">Quality Control Results</h5>
          <span
            className={`inline-flex items-center rounded border px-2 py-0.5 text-xs font-bold ${getRiskBadgeClasses(
              overallRiskLevel,
              overallRiskScore
            )}`}
          >
            Overall Risk: {formatRiskLabel(overallRiskLabel, overallRiskLevel, overallRiskScore)}
          </span>
        </div>

        {qcRows.length > 0 ? (
          <div className="space-y-4">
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
                <div key={idx} className="space-y-1 border-b border-slate-200 pb-3 last:border-b-0 last:pb-0">
                  <p className="text-sm font-bold text-slate-900">{title}</p>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={`inline-flex items-center rounded border px-2 py-0.5 text-xs font-bold ${badgeCls}`}>
                      {riskLbl}
                    </span>
                    {matchedId && (
                      <span className="text-[11px] text-slate-500">
                        Checklist ref: {matchedSheet ? `${matchedSheet} · ` : ""}
                        {matchedId}
                      </span>
                    )}
                  </div>
                  <p className="text-xs leading-5 text-slate-800">{narrative}</p>
                  <p className="text-xs leading-5 text-slate-900">
                    <strong>Finding Summary: </strong>
                    {findingSummary}
                  </p>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="space-y-1 text-xs text-slate-700">
            <p>No quality control exceptions were identified during this audit.</p>
            {summaryText && (
              <p>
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
