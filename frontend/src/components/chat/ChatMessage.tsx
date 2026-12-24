"use client";

import {
  User,
  Bot,
  Copy,
  FileSearch,
  Check,
  AlertTriangle,
  FileText,
  Table as TableIcon,
  Download,
  ClipboardCheck,
} from "lucide-react";

import { useState } from "react";
import type { ReactNode } from "react";
import AuditDocxPreview, {
  formatRiskLabel,
  getRiskBadgeClasses,
} from "./AuditDocxPreview";
import AuditConfirmationCard, {
  type AuditConfirmationData,
  type ChecklistOption,
} from "./AuditConfirmationCard";
import type { AuditorPromptOption } from "../../context/ChatContext";

// ------------------------------------
// Types
// ------------------------------------

interface ExtractedField {
  field_path: string;
  value: string | number | null;
  document_type?: string;
  page?: number | null;
  source_text?: string;
  confidence?: number;
}

interface ExtractionResult {
  extracted_fields?: ExtractedField[];
  missing_fields?: string[];
  warnings?: string[];
  workflow_steps?: unknown[];
}

interface ChatMessageProps {
  message: {
    role: "user" | "assistant" | "system" | string;
    content: string;
    agent?: string;
    evidence?: unknown;
  };
  onRunAudit?: () => void;
  onClarifyLoanType?: (loanType: string) => void;
  onConfirmAudit?: (
    pendingData: Record<string, unknown>,
    confirmed: {
      loan_type: string;
      transaction_type: string;
      selected_prompt_key: string;
      prompt_label?: string;
      prompt_text: string;
      selected_checklists: ChecklistOption[];
      is_custom_prompt: boolean;
    }
  ) => void;
  onCancelAudit?: () => void;
  auditorPrompts?: AuditorPromptOption[];
  isAuditing?: boolean;
}

// ------------------------------------
// Helpers
// ------------------------------------

function parseJSON(value: unknown): any {
  if (typeof value !== "string") return value;

  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function formatLabel(key: string): string {
  return key
    .replace(/_/g, " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

// Convert markdown links [title](url) or URLs into clickable links
function renderTextWithLinks(text: string): ReactNode {
  if (!text) return null;

  const linkRegex = /\[([^\]]+)\]\(([^)]+)\)|(https?:\/\/[^\s)]+|\/api\/v1\/download\/[^\s)]+|\/downloads\/[^\s)]+)/g;
  const elements: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = linkRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      elements.push(text.substring(lastIndex, match.index));
    }

    if (match[1] && match[2]) {
      const title = match[1];
      const url = match[2];
      elements.push(
        <a
          key={match.index}
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 font-semibold text-blue-600 hover:text-blue-800 underline underline-offset-2"
        >
          {title}
          <Download size={13} className="inline ml-0.5" />
        </a>
      );
    } else if (match[3]) {
      const url = match[3];
      elements.push(
        <a
          key={match.index}
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 font-semibold text-blue-600 hover:text-blue-800 underline underline-offset-2"
        >
          {url}
          <Download size={13} className="inline ml-0.5" />
        </a>
      );
    }

    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    elements.push(text.substring(lastIndex));
  }

  return elements.length > 0 ? elements : text;
}

// Recursively render JSON as readable text
function renderReadableValue(value: any, key?: string): ReactNode {
  if (value === null || value === undefined) return null;

  if (Array.isArray(value)) {
    if (value.length === 0) return null;

    if (
      value.every(
        (item) =>
          typeof item !== "object" || item === null
      )
    ) {
      return (
        <div key={key} className="mb-3">
          {key && (
            <p className="font-semibold mb-1">
              {formatLabel(key)}
            </p>
          )}

          <p>{value.join(", ")}</p>
        </div>
      );
    }

    return (
      <section key={key} className="mb-3">
        {key && (
          <h4 className="font-semibold mb-2">
            {formatLabel(key)}
          </h4>
        )}

        <div className="space-y-3">
          {value.map((item, index) => (
            <div key={index}>
              {renderReadableValue(item)}
            </div>
          ))}
        </div>
      </section>
    );
  }

  if (typeof value === "object") {
    return (
      <section key={key} className="mb-3">
        {key && (
          <h4 className="font-semibold mb-2">
            {formatLabel(key)}
          </h4>
        )}

        <div className="space-y-2">
          {Object.entries(value).map(
            ([childKey, childValue]) =>
              renderReadableValue(childValue, childKey)
          )}
        </div>
      </section>
    );
  }

  return (
    <p key={key} className="mb-2 break-words">
      {key && (
        <strong>{formatLabel(key)}: </strong>
      )}

      {typeof value === "string" ? renderTextWithLinks(value) : String(value)}
    </p>
  );
}

// ------------------------------------
// Structured Response Parser
// ------------------------------------

function cleanDownloadUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return "";
  const clean = rawUrl.trim();
  const match = clean.match(/\/api\/v1\/download\/([^?#]+)/);
  if (match) {
    return `/api/v1/download/${match[1]}`;
  }
  return clean;
}

function cleanDownloadsMap(dls: unknown): Record<string, string> {
  if (!dls || typeof dls !== "object") return {};
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(dls as Record<string, unknown>)) {
    if (typeof v === "string" && v.trim()) {
      cleaned[k.toLowerCase()] = cleanDownloadUrl(v);
    }
  }
  return cleaned;
}

function extractEmbeddedJSON(text: string): any {
  if (typeof text !== "string") return null;

  // 1. Try ```json ... ``` or ``` ... ```
  const match = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
  if (match && match[1]) {
    try {
      const parsed = JSON.parse(match[1].trim());
      if (parsed && typeof parsed === "object") {
        return parsed;
      }
    } catch {
      // Continue to next check
    }
  }

  // 2. Try looking for JSON object from first '{' to last '}'
  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      const candidate = text.substring(firstBrace, lastBrace + 1);
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object") {
        return parsed;
      }
    } catch {
      // Ignore
    }
  }

  return null;
}

function getStructuredResponse(content: string) {
  let parsed = parseJSON(content);

  // If content is not valid top-level JSON, check for embedded JSON blocks in markdown (e.g. historical chat logs)
  if (!parsed || typeof parsed !== "object") {
    const embedded = extractEmbeddedJSON(content);
    if (embedded && typeof embedded === "object") {
      const docMatch = content.match(/(?:\*\*Document:\*\*|Document:)\s*([^\s*\n]+)/i);
      const modelMatch = content.match(/(?:\*\*Model:\*\*|Model:)\s*([^\s*\n]+)/i);
      const fileName = docMatch
        ? docMatch[1].replace(/[*`~]/g, "").trim()
        : (embedded.file_name ?? null);

      parsed = {
        ...embedded,
        success: true,
        answer: content,
        agent_name:
          embedded.agent_name ||
          (content.includes("Auditor")
            ? "Auditor Agent"
            : content.includes("Extractor")
              ? "Data Extractor Agent"
              : "Orchestrator Agent"),
        agent_output: embedded,
        model:
          embedded.model ||
          (modelMatch ? modelMatch[1].replace(/[*`~]/g, "").trim() : "llama3.2:latest"),
        file_name: fileName,
        status: embedded.status || "success",
        download_url: cleanDownloadUrl(embedded.download_url),
        download_format: embedded.file_format ?? embedded.download_format ?? null,
        available_downloads: cleanDownloadsMap(embedded.available_downloads),
      };
    } else {
      // Check if it's an Auditor markdown text report with Verification Summary
      const isAuditorText =
        content.includes("Individual Loan Summary (AUDIT)") ||
        content.includes("Auditor Agent Report") ||
        content.includes("Verification Summary") ||
        /Total Checks:?\*?\*?\s*\d+/i.test(content);

      if (isAuditorText) {
        const totalChecksMatch = content.match(/Total Checks:?\*?\*?\s*(\d+)/i);
        const passedMatch = content.match(/Passed[^*:]*:?\*?\*?\s*(\d+)/i);
        const exceptionsMatch = content.match(/Exceptions[^*:]*:?\*?\*?\s*(\d+)/i);
        const missingMatch = content.match(/Missing[^*:]*:?\*?\*?\s*(\d+)/i);
        const verdictMatch = content.match(/Overall Verdict:?\*?\*?\s*([^\n]+)/i);
        const docMatch = content.match(/(?:\*\*Document:\*\*|Document:)\s*([^\s*\n]+)/i);
        const fmtMatch = content.match(/(?:\*\*Format:\*\*|Format:)\s*([A-Za-z0-9]+)/i);

        const dlMatch =
          content.match(/\[(?:📥|🔗)?\s*Click Here to Download\s+([^\]]+)\]\(([^)]+)\)/i) ||
          content.match(/(?:Download Link|Direct Browser URL):?\*?\*?\s*(?:\[[^\]]+\]\()?(https?:\/\/[^\s)]+|\/api\/v1\/download\/[^\s)]+)/i);

        const availDownloads: Record<string, string> = {};
        const availRegex = /\[([^\]]+)\]\(([^)]+)\)/gi;
        let m;
        while ((m = availRegex.exec(content)) !== null) {
          const rawLabel = m[1].toLowerCase();
          const url = m[2];
          if (rawLabel.includes("docx") || rawLabel.includes("word") || url.toLowerCase().endsWith(".docx")) {
            availDownloads.docx = url;
          }
        }

        const totalChecks = totalChecksMatch ? parseInt(totalChecksMatch[1], 10) : undefined;
        const passed = passedMatch ? parseInt(passedMatch[1], 10) : undefined;
        const exceptions = exceptionsMatch ? parseInt(exceptionsMatch[1], 10) : undefined;
        const missing = missingMatch ? parseInt(missingMatch[1], 10) : undefined;
        const verdict = verdictMatch ? verdictMatch[1].replace(/[*`~]/g, "").trim() : undefined;
        const fileName = docMatch ? docMatch[1].replace(/[*`~]/g, "").trim() : null;
        const fmt = fmtMatch ? fmtMatch[1].trim().toLowerCase() : "docx";
        const primaryDl = dlMatch
          ? (dlMatch[2] || dlMatch[1])
          : (availDownloads.docx || availDownloads[fmt] || Object.values(availDownloads)[0] || null);

        const syntheticAudit = {
          total_checks: totalChecks,
          passed: passed,
          exceptions: exceptions,
          missing_evidence: missing,
          verdict: verdict,
          findings: [],
          file_format: fmt,
          download_url: primaryDl,
          available_downloads: availDownloads,
        };

        parsed = {
          ...syntheticAudit,
          success: true,
          answer: content,
          agent_name: "Auditor Agent",
          agent_output: syntheticAudit,
          model: "llama3.2:latest",
          file_name: fileName,
          status: "success",
          download_url: primaryDl,
          download_format: fmt,
          available_downloads: availDownloads,
        };
      }
    }
  }

  if (!parsed || typeof parsed !== "object") {
    return null;
  }

  const parsedAnswer = parseJSON(parsed.answer);

  const output =
    parsed.agent_output ??
    parsedAnswer?.agent_output ??
    parsedAnswer?.extraction_result ??
    parsedAnswer ??
    parsed;

  if (!output || typeof output !== "object") {
    return null;
  }

  const plan =
    output.extraction_plan ??
    parsed.extraction_plan ??
    parsedAnswer?.extraction_plan ??
    (Array.isArray(output.fields_to_extract) ||
      output.task ||
      output.instructions
      ? output
      : {});

  const result =
    output.extraction_result ??
    output.extraction_data ??
    output.result ??
    parsed.extraction_result ??
    parsedAnswer?.extraction_result ??
    output;

  const extractedFields =
    result?.extracted_fields ??
    output?.extracted_fields ??
    parsed?.extracted_fields ??
    parsedAnswer?.extracted_fields ??
    [];

  const missingFields =
    result?.missing_fields ??
    output?.missing_fields ??
    parsed?.missing_fields ??
    parsedAnswer?.missing_fields ??
    [];

  const warnings =
    result?.warnings ??
    output?.warnings ??
    parsed?.warnings ??
    parsedAnswer?.warnings ??
    [];

  const normalizedResult: ExtractionResult = {
    ...result,
    extracted_fields: Array.isArray(extractedFields)
      ? extractedFields
      : [],
    missing_fields: Array.isArray(missingFields)
      ? missingFields
      : [],
    warnings: Array.isArray(warnings)
      ? warnings
      : [],
  };

  const hasPlan =
    Boolean(plan?.task) ||
    Array.isArray(plan?.fields_to_extract) ||
    Array.isArray(plan?.instructions);

  const hasResult =
    (normalizedResult.extracted_fields?.length ?? 0) > 0 ||
    (normalizedResult.missing_fields?.length ?? 0) > 0 ||
    (normalizedResult.warnings?.length ?? 0) > 0;

  const isAuditConfirmation =
    output?.mode === "audit_confirmation" ||
    parsed?.mode === "audit_confirmation";

  const auditConfirmation: AuditConfirmationData | null = isAuditConfirmation
    ? ({
        ...(parsed || {}),
        ...(output || {}),
        mode: "audit_confirmation",
      } as AuditConfirmationData)
    : null;

  const isAuditRouting =
    !isAuditConfirmation &&
    Boolean(output?.selected_prompt_key) &&
    !Array.isArray(output?.rows) &&
    !Array.isArray(output?.findings) &&
    (parsed?.selected_agent === "audit_orchestrator" ||
      Boolean(output?.prompt_text) ||
      Boolean(output?.detected_loan_type));

  const isDocumentQa =
    !hasPlan &&
    !isAuditRouting &&
    !isAuditConfirmation &&
    (output?.mode === "document_qa" || parsed?.mode === "document_qa");

  const qaAnswer = isDocumentQa
    ? String(output?.answer ?? parsed?.answer ?? "").trim()
    : "";

  const isLoanClarification =
    output?.mode === "loan_clarification" ||
    parsed?.mode === "loan_clarification";

  const loanClarification = isLoanClarification
    ? {
        message: String(
          output?.clarification_message ??
            parsed?.clarification_message ??
            "Loan type could not be identified automatically. Please clarify the loan type for audit."
        ),
        reasoning: String(output?.reasoning ?? parsed?.reasoning ?? ""),
      }
    : null;

  const auditRouting = isAuditRouting
    ? {
      selected_prompt_key: String(output?.selected_prompt_key || ""),
      prompt_label: output?.prompt_label ? String(output.prompt_label) : undefined,
      detected_loan_type: output?.detected_loan_type
        ? String(output.detected_loan_type)
        : undefined,
      detected_transaction_type: output?.detected_transaction_type
        ? String(output.detected_transaction_type)
        : undefined,
      reasoning: output?.reasoning ? String(output.reasoning) : undefined,
    }
    : null;

  const isAudit =
    !isAuditRouting &&
    !isAuditConfirmation &&
    (Array.isArray(output?.rows) ||
      Array.isArray(parsed?.rows) ||
      Boolean(output?.findings) ||
      typeof output?.total_checks === "number" ||
      Boolean(output?.verdict) ||
      Boolean(parsed?.findings) ||
      typeof parsed?.total_checks === "number" ||
      parsed?.agent_name === "Auditor Agent" ||
      output?.agent_name === "Auditor Agent" ||
      parsed?.selected_agent === "auditor" ||
      output?.selected_agent === "auditor");

  const audit = isAudit
    ? {
      selected_prompt_key:
        output?.selected_prompt_key ?? parsed?.selected_prompt_key ?? null,
      selected_prompt_label:
        output?.selected_prompt_label ?? parsed?.selected_prompt_label ?? null,
      loan_type: output?.loan_type ?? parsed?.loan_type ?? null,
      transaction_type:
        output?.transaction_type ?? parsed?.transaction_type ?? null,
      orchestrator_reasoning:
        output?.orchestrator_reasoning ?? parsed?.orchestrator_reasoning ?? null,
      summary: output?.summary ?? parsed?.summary ?? null,
      loan_summary:
        output?.loan_summary && typeof output.loan_summary === "object"
          ? (output.loan_summary as Record<string, string | null>)
          : parsed?.loan_summary && typeof parsed.loan_summary === "object"
            ? (parsed.loan_summary as Record<string, string | null>)
            : null,
      overall_risk_level:
        typeof output?.overall_risk_level === "string"
          ? output.overall_risk_level
          : typeof parsed?.overall_risk_level === "string"
            ? parsed.overall_risk_level
            : null,
      overall_risk_score:
        typeof output?.overall_risk_score === "number"
          ? output.overall_risk_score
          : typeof parsed?.overall_risk_score === "number"
            ? parsed.overall_risk_score
            : null,
      overall_risk_label:
        typeof output?.overall_risk_label === "string"
          ? output.overall_risk_label
          : typeof parsed?.overall_risk_label === "string"
            ? parsed.overall_risk_label
            : null,
      risk_counts:
        output?.risk_counts && typeof output.risk_counts === "object"
          ? (output.risk_counts as { low?: number; moderate?: number; high?: number })
          : parsed?.risk_counts && typeof parsed.risk_counts === "object"
            ? (parsed.risk_counts as { low?: number; moderate?: number; high?: number })
            : null,
      columns: Array.isArray(output?.columns)
        ? (output.columns as string[])
        : Array.isArray(parsed?.columns)
          ? (parsed.columns as string[])
          : [],
      rows: Array.isArray(output?.rows)
        ? (output.rows as Array<Record<string, unknown>>)
        : Array.isArray(parsed?.rows)
          ? (parsed.rows as Array<Record<string, unknown>>)
          : [],
      total_checks:
        typeof output?.total_checks === "number"
          ? output.total_checks
          : typeof parsed?.total_checks === "number"
            ? parsed.total_checks
            : Array.isArray(output?.rows)
              ? output.rows.length
              : Array.isArray(output?.findings)
                ? output.findings.length
                : Array.isArray(parsed?.findings)
                  ? parsed.findings.length
                  : undefined,
      passed:
        typeof output?.passed === "number"
          ? output.passed
          : typeof parsed?.passed === "number"
            ? parsed.passed
            : undefined,
      exceptions:
        typeof output?.exceptions === "number"
          ? output.exceptions
          : typeof parsed?.exceptions === "number"
            ? parsed.exceptions
            : undefined,
      missing_evidence:
        typeof output?.missing_evidence === "number"
          ? output.missing_evidence
          : typeof parsed?.missing_evidence === "number"
            ? parsed.missing_evidence
            : undefined,
      verdict:
        typeof output?.verdict === "string"
          ? output.verdict
          : typeof parsed?.verdict === "string"
            ? parsed.verdict
            : undefined,
      findings: Array.isArray(output?.findings)
        ? output.findings
        : Array.isArray(parsed?.findings)
          ? parsed.findings
          : [],
      file_format:
        output?.file_format ??
        parsed?.file_format ??
        parsed?.download_format ??
        "docx",
      download_url: cleanDownloadUrl(
        output?.download_url ?? parsed?.download_url ?? null
      ),
      export_filename:
        output?.export_filename ?? parsed?.export_filename ?? null,
      available_downloads: cleanDownloadsMap(
        output?.available_downloads || parsed?.available_downloads || {}
      ),
      rag_status: output?.rag_status ?? parsed?.rag_status ?? null,
      rag_confidence:
        typeof output?.rag_confidence === "number"
          ? output.rag_confidence
          : null,
      compliance_escalation: Boolean(
        output?.compliance_escalation ?? parsed?.compliance_escalation
      ),
      used_baseline_fallback: Boolean(
        output?.used_baseline_fallback ?? parsed?.used_baseline_fallback
      ),
      grounded_guidelines: Array.isArray(output?.grounded_guidelines)
        ? (output.grounded_guidelines as Array<Record<string, unknown>>)
        : [],
    }
    : null;

  if (!hasPlan && !hasResult && !isAudit && !isAuditRouting && !qaAnswer && !loanClarification && !auditConfirmation) {
    return null;
  }

  return {
    plan,
    result: normalizedResult,
    metadata: parsed,
    output,
    isAudit,
    audit,
    isAuditRouting,
    auditRouting,
    qaAnswer,
    loanClarification,
    auditConfirmation,
  };
}

// ------------------------------------
// Component
// ------------------------------------

export default function ChatMessage({
  message,
  onRunAudit,
  onClarifyLoanType,
  onConfirmAudit,
  onCancelAudit,
  auditorPrompts = [],
  isAuditing,
}: ChatMessageProps) {
  const [copied, setCopied] = useState(false);

  const isUser = message.role === "user";

  const structured = !isUser
    ? getStructuredResponse(message.content)
    : null;

  const plan = structured?.plan;
  const result = structured?.result;
  const metadata = structured?.metadata;
  const output = structured?.output;
  const audit = structured?.audit;
  const auditRouting = structured?.auditRouting;
  const qaAnswer = structured?.qaAnswer;
  const loanClarification = structured?.loanClarification;
  const auditConfirmation = structured?.auditConfirmation;

  const extractedFields: ExtractedField[] =
    result?.extracted_fields ?? [];

  const missingFields: string[] =
    result?.missing_fields ?? [];

  // ------------------------------------
  // Copy Message
  // ------------------------------------

  const copyMessage = async () => {
    try {
      await navigator.clipboard.writeText(message.content);

      setCopied(true);

      window.setTimeout(() => setCopied(false), 1500);
    } catch (error) {
      console.error("Copy failed:", error);
    }
  };

  // ------------------------------------
  // Response Metadata
  // ------------------------------------

  const model =
    metadata?.model ??
    output?.model;

  const agentName =
    message.agent ??
    metadata?.agent_name ??
    output?.agent_name ??
    "Mortgage AI";

  const fileName =
    metadata?.file_name ??
    metadata?.filename ??
    metadata?.file ??
    output?.file_name ??
    output?.filename;

  const status =
    metadata?.status ??
    output?.status;

  const documentId =
    metadata?.document_id ??
    output?.document_id;

  const downloadUrl =
    cleanDownloadUrl(
      audit?.download_url ??
      metadata?.download_url ??
      output?.download_url
    );

  const downloadFormat =
    audit?.file_format ??
    metadata?.download_format ??
    output?.download_format ??
    output?.file_format ??
    "File";

  const availableDownloads =
    cleanDownloadsMap(
      audit?.available_downloads ||
      metadata?.available_downloads ||
      output?.available_downloads
    );

  const documentTypes =
    plan?.document_types ??
    output?.document_types ??
    [];

  const schemaName =
    plan?.schema_name ??
    plan?.schema ??
    output?.schema_name;

  // ------------------------------------
  // Render
  // ------------------------------------

  return (
    <div
      className={`chat-message ${isUser ? "user" : "assistant"
        }`}
    >
      <div className="message-avatar">
        {isUser ? <User size={18} /> : <Bot size={19} />}
      </div>

      <div className="message-content">

        {/* HEADER */}

        <div className="message-header">
          <strong>
            {isUser ? "You" : agentName}
          </strong>

          {!isUser && <span>Agent Response</span>}
        </div>

        {/* MESSAGE BODY */}

        <div className="message-text">
          {structured ? (
            <div className="space-y-5 text-sm leading-6">

              {/* ORCHESTRATOR AUDIT PROMPT ROUTING */}
              {auditRouting && (
                <div className="chat-plan-container">
                  <h3 className="chat-plan-heading">
                    <FileText size={16} />
                    Orchestrator Audit Routing
                  </h3>

                  <p className="chat-plan-task">
                    <strong>Selected Audit Prompt:</strong>{" "}
                    <span className="chat-plan-code">
                      {auditRouting.selected_prompt_key}
                    </span>
                  </p>

                  <div className="chat-plan-metadata">
                    {auditRouting.detected_loan_type && (
                      <p>
                        <strong>Loan Type:</strong>{" "}
                        <span className="chat-plan-code">
                          {auditRouting.detected_loan_type}
                        </span>
                      </p>
                    )}

                    {auditRouting.detected_transaction_type && (
                      <p>
                        <strong>Transaction Type:</strong>{" "}
                        <span className="chat-plan-code">
                          {auditRouting.detected_transaction_type}
                        </span>
                      </p>
                    )}
                  </div>

                  {auditRouting.reasoning && (
                    <p className="text-slate-600 text-xs mt-1">
                      <strong>Routing Reason:</strong> {auditRouting.reasoning}
                    </p>
                  )}
                </div>
              )}

              {/* AUDIT & VERIFICATION REPORT (Dynamic Prompt-Driven Format + 4 Exports) */}
              {audit && (
                <div className="chat-plan-container">
                  <h3 className="chat-plan-heading">
                    <ClipboardCheck size={16} />
                    Audit &amp; Verification Report
                  </h3>

                  {audit.selected_prompt_key && (
                    <p className="chat-plan-task">
                      <strong>Prompt Applied:</strong>{" "}
                      <span className="chat-plan-code">
                        {audit.selected_prompt_key}
                      </span>
                    </p>
                  )}

                  {(audit.loan_type || audit.transaction_type || audit.verdict) && (
                    <div className="chat-plan-metadata">
                      {audit.loan_type && (
                        <p>
                          <strong>Loan Type:</strong>{" "}
                          <span className="chat-plan-code">{audit.loan_type}</span>
                        </p>
                      )}
                      {audit.transaction_type && (
                        <p>
                          <strong>Transaction:</strong>{" "}
                          <span className="chat-plan-code">{audit.transaction_type}</span>
                        </p>
                      )}
                      {audit.verdict && (
                        <p>
                          <strong>Verdict:</strong>{" "}
                          <span className="chat-plan-code">{audit.verdict}</span>
                        </p>
                      )}
                      {(audit.overall_risk_label || audit.overall_risk_level) && (
                        <p>
                          <strong>Overall Risk:</strong>{" "}
                          <span
                            className={`risk-badge ${getRiskBadgeClasses(
                              audit.overall_risk_level,
                              audit.overall_risk_score
                            )}`}
                          >
                            {formatRiskLabel(
                              audit.overall_risk_label,
                              audit.overall_risk_level,
                              audit.overall_risk_score
                            )}
                          </span>
                        </p>
                      )}
                    </div>
                  )}

                  {audit.summary && (
                    <p className="text-slate-700 text-sm">
                      {audit.summary}
                    </p>
                  )}

                  {(audit.rag_status || (audit.grounded_guidelines && audit.grounded_guidelines.length > 0)) && (
                    <div className="mt-2 rounded border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <strong>RAG Guidelines:</strong>
                        <span className="chat-plan-code">
                          {audit.compliance_escalation || audit.used_baseline_fallback
                            ? "Compliance Fallback (Default US Baseline Rules)"
                            : `Grounded (${audit.grounded_guidelines?.length || 0} rules${typeof audit.rag_confidence === "number" ? ` · ${(audit.rag_confidence * 100).toFixed(0)}%` : ""})`}
                        </span>
                      </div>
                      {audit.grounded_guidelines && audit.grounded_guidelines.length > 0 && (
                        <div className="text-[11px] text-slate-600">
                          Sources:{" "}
                          {audit.grounded_guidelines
                            .slice(0, 4)
                            .map((g) => String(g.source_title || ""))
                            .filter(Boolean)
                            .join(" · ")}
                        </div>
                      )}
                    </div>
                  )}

                  <div className="chat-plan-group">
                    <p className="chat-plan-group-title">
                      <strong>Verification Summary:</strong>
                    </p>
                    <ul className="chat-plan-list">
                      <li><strong>Total Checks:</strong> {audit.total_checks ?? audit.rows?.length ?? audit.findings?.length ?? 0}</li>
                      <li><strong>Passed:</strong> {audit.passed ?? 0}</li>
                      <li><strong>Exceptions / Issues:</strong> {audit.exceptions ?? 0}</li>
                      <li><strong>Missing Evidence:</strong> {audit.missing_evidence ?? 0}</li>
                    </ul>
                  </div>

                  {/* INDIVIDUAL LOAN SUMMARY & QUALITY CONTROL RESULTS (Test Audit.docx Style) */}
                  {(audit.loan_summary || (Array.isArray(audit.rows) && audit.rows.length > 0)) ? (
                    <AuditDocxPreview
                      loanSummary={audit.loan_summary}
                      columns={audit.columns}
                      rows={audit.rows}
                      overallRiskLabel={audit.overall_risk_label}
                      overallRiskLevel={audit.overall_risk_level}
                      overallRiskScore={audit.overall_risk_score}
                      summaryText={audit.summary}
                    />
                  ) : (
                    Array.isArray(audit.findings) &&
                    audit.findings.length > 0 &&
                    (audit.exceptions ?? 0) > 0 && (
                      <div className="chat-plan-group">
                        <p className="chat-plan-group-title">
                          <strong>Exceptions &amp; Discrepancies:</strong>
                        </p>
                        <ul className="chat-plan-list">
                          {audit.findings
                            .filter((f: any) => String(f.status).toUpperCase() !== "MATCH")
                            .map((f: any, idx: number) => (
                              <li key={idx}>
                                <strong>{f.field_path}:</strong> Extracted &quot;{f.extracted_value ?? "—"}&quot; vs Document &quot;{f.document_value ?? "—"}&quot;{f.page ? ` (Page ${f.page})` : ""}{f.explanation ? ` — ${f.explanation}` : ""}
                              </li>
                            ))}
                        </ul>
                      </div>
                    )
                  )}

                  {/* WORD (.DOCX) EXPORT OPTION */}
                  {(() => {
                    const docxUrl =
                      availableDownloads?.docx ||
                      (String(downloadFormat).toLowerCase() === "docx" ? downloadUrl : "") ||
                      (downloadUrl?.toLowerCase().endsWith(".docx") ? downloadUrl : "");

                    if (!docxUrl) return null;

                    return (
                      <div className="chat-plan-group">
                        <p className="chat-plan-group-title">
                          <strong>Export Audit Report (Word):</strong>
                        </p>
                        <div className="chat-audit-links">
                          <a
                            href={String(docxUrl)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="chat-audit-link-secondary"
                          >
                            <Download size={13} />
                            Download Word Report (.docx)
                          </a>
                        </div>
                      </div>
                    );
                  })()}
                </div>
              )}

              {/* HUMAN-IN-THE-LOOP AUDIT CONFIRMATION GATE */}
              {auditConfirmation && (
                <AuditConfirmationCard
                  data={auditConfirmation}
                  auditorPrompts={auditorPrompts}
                  isAuditing={isAuditing}
                  onConfirm={(confirmed) =>
                    onConfirmAudit?.(
                      auditConfirmation as unknown as Record<string, unknown>,
                      confirmed
                    )
                  }
                  onCancel={() => onCancelAudit?.()}
                />
              )}

              {/* LOAN TYPE CLARIFICATION / MANUAL REVIEW GATE */}
              {loanClarification && (
                <div className="rounded-lg border border-amber-300 bg-amber-50/70 p-4 space-y-3">
                  <div className="flex items-center gap-2 text-amber-900 font-semibold">
                    <AlertTriangle size={16} />
                    <span>Manual Review / Loan Type Clarification Needed</span>
                  </div>
                  <p className="text-sm text-amber-900">{loanClarification.message}</p>
                  {loanClarification.reasoning && (
                    <p className="text-xs text-amber-800">{loanClarification.reasoning}</p>
                  )}
                  {onClarifyLoanType && (
                    <div className="flex flex-wrap gap-2 pt-1">
                      {[
                        "Conventional",
                        "FHA",
                        "VA",
                        "USDA",
                        "Non-QM / DSCR",
                        "HELOC",
                        "Closed-End Second Lien",
                      ].map((lt) => (
                        <button
                          key={lt}
                          type="button"
                          disabled={Boolean(isAuditing)}
                          onClick={() => onClarifyLoanType(lt)}
                          className="px-2.5 py-1 rounded border border-amber-400 bg-white text-amber-900 text-xs font-semibold hover:bg-amber-100 disabled:opacity-50"
                        >
                          Audit as {lt}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* DOCUMENT Q&A ANSWER */}
              {qaAnswer && (
                <div className="chat-plan-container">
                  <h3 className="chat-plan-heading">
                    <FileText size={16} />
                    Document Answer
                  </h3>
                  <div className="whitespace-pre-wrap break-words text-sm leading-6 text-slate-800">
                    {renderTextWithLinks(qaAnswer)}
                  </div>
                </div>
              )}

              {/* EXTRACTION PLAN (Simple Chat Format) */}

              {(plan?.task || (Array.isArray(plan?.fields_to_extract) && plan.fields_to_extract.length > 0)) && (
                <div className="chat-plan-container">
                  <h3 className="chat-plan-heading">
                    <FileText size={16} />
                    Extraction Plan
                  </h3>

                  {plan?.task && (
                    <p className="chat-plan-task">
                      <strong>Task:</strong> {plan.task}
                    </p>
                  )}

                  <div className="chat-plan-metadata">
                    {Array.isArray(documentTypes) && documentTypes.length > 0 && (
                      <p>
                        <strong>Document Types:</strong>{" "}
                        <span className="chat-plan-code">
                          {documentTypes.join(", ")}
                        </span>
                      </p>
                    )}

                    {schemaName && (
                      <p>
                        <strong>Schema:</strong>{" "}
                        <span className="chat-plan-code">
                          {schemaName}
                        </span>
                      </p>
                    )}

                    {plan?.loan_type && (
                      <p>
                        <strong>Loan Type:</strong>{" "}
                        <span className="chat-plan-code">
                          {String(plan.loan_type)}
                        </span>
                      </p>
                    )}

                    {plan?.transaction_type && (
                      <p>
                        <strong>Transaction:</strong>{" "}
                        <span className="chat-plan-code">
                          {String(plan.transaction_type)}
                        </span>
                      </p>
                    )}
                  </div>

                  {Array.isArray(plan?.fields_to_extract) && plan.fields_to_extract.length > 0 && (
                    <div className="chat-plan-group">
                      <p className="chat-plan-group-title">
                        <strong>Fields to Extract:</strong>
                      </p>
                      <ul className="chat-plan-list">
                        {plan.fields_to_extract.map((fieldName: string, idx: number) => (
                          <li key={idx}>{fieldName}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {Array.isArray(plan?.instructions) && plan.instructions.length > 0 && (
                    <div className="chat-plan-group">
                      <p className="chat-plan-group-title">
                        <strong>Instructions:</strong>
                      </p>
                      <ol className="chat-plan-ordered-list">
                        {plan.instructions.map((instruction: string, idx: number) => (
                          <li key={idx}>{instruction}</li>
                        ))}
                      </ol>
                    </div>
                  )}
                </div>
              )}

              {/* EXTRACTED VALUES */}

              {extractedFields.length > 0 && (
                <div className="chat-table-wrapper">
                  <table className="chat-table chat-table-values">
                    <thead>
                      <tr>
                        <th className="chat-col-field">FIELD</th>
                        <th className="chat-col-value">VALUE</th>
                        <th className="chat-col-status">STATUS</th>
                      </tr>
                    </thead>

                    <tbody>
                      {extractedFields.map(
                        (field, index) => {
                          const hasValue =
                            field.value !== null &&
                            field.value !== undefined &&
                            String(field.value).trim() !== "" &&
                            String(field.value).toLowerCase() !==
                            "not supplied";

                          return (
                            <tr
                              key={`${field.field_path}-${index}`}
                            >
                              <td className="chat-col-field">
                                {field.field_path}
                              </td>

                              <td className="chat-col-value">
                                {field.value ?? "—"}
                              </td>

                              <td className="chat-col-status">
                                {hasValue ? "Extracted" : "Missing"}
                              </td>
                            </tr>
                          );
                        }
                      )}
                    </tbody>
                  </table>
                </div>
              )}

              {/* SOURCE EVIDENCE */}

              {extractedFields.some(
                (field) => field.source_text
              ) && (
                  <div className="chat-table-wrapper">
                    <table className="chat-table chat-table-evidence">
                      <thead>
                        <tr>
                          <th className="chat-col-field">FIELD</th>
                          <th className="chat-col-source">SOURCE TEXT</th>
                          <th className="chat-col-page">PAGE</th>
                          <th className="chat-col-confidence">CONFIDENCE</th>
                        </tr>
                      </thead>

                      <tbody>
                        {extractedFields
                          .filter(
                            (field) => field.source_text
                          )
                          .map((field, index) => (
                            <tr key={index}>
                              <td className="chat-col-field">
                                {field.field_path}
                              </td>

                              <td className="chat-col-source">
                                {field.source_text}
                              </td>

                              <td className="chat-col-page">
                                {field.page ?? "—"}
                              </td>

                              <td className="chat-col-confidence">
                                {typeof field.confidence === "number"
                                  ? `${(
                                    field.confidence * 100
                                  ).toFixed(0)}%`
                                  : "—"}
                              </td>
                            </tr>
                          ))}
                      </tbody>
                    </table>
                  </div>
                )}

              {/* MISSING FIELDS */}

              {missingFields.length > 0 && (
                <section className="rounded-lg border p-3">
                  <h3 className="font-semibold mb-2">
                    Missing Fields
                  </h3>

                  <ul className="list-disc pl-5 space-y-1">
                    {missingFields.map(
                      (field: string, index: number) => (
                        <li key={index}>{field}</li>
                      )
                    )}
                  </ul>
                </section>
              )}

              {/* WARNINGS */}

              {result?.warnings &&
                result.warnings.length > 0 && (
                  <section className="rounded-lg border border-amber-300 p-3">
                    <div className="flex items-center gap-2 mb-3">
                      <AlertTriangle size={17} />

                      <h3 className="font-semibold text-base">
                        Warnings
                      </h3>
                    </div>

                    <ul className="list-disc pl-5 space-y-1">
                      {result.warnings.map(
                        (
                          warning: string,
                          index: number
                        ) => (
                          <li key={index}>
                            {warning}
                          </li>
                        )
                      )}
                    </ul>
                  </section>
                )}

              {/* AUDIT BUTTON AFTER EXTRACTION */}
              {!audit && !auditRouting && extractedFields.length > 0 && onRunAudit && (
                <div className="chat-audit-action-bar">
                  <button
                    type="button"
                    onClick={onRunAudit}
                    disabled={Boolean(isAuditing)}
                    className="chat-run-audit-btn"
                  >
                    <ClipboardCheck size={15} />
                    <span>{isAuditing ? "Auditing Document..." : "Audit Document"}</span>
                  </button>
                </div>
              )}

              {/* DOWNLOAD SECTION (Non-audit responses - Word .docx only) */}
              {!audit && (() => {
                const docxUrl =
                  availableDownloads?.docx ||
                  (String(downloadFormat).toLowerCase() === "docx" ? downloadUrl : "") ||
                  (downloadUrl?.toLowerCase().endsWith(".docx") ? downloadUrl : "");

                if (!docxUrl) return null;

                return (
                  <div className="chat-audit-download-box">
                    <div className="chat-audit-download-title">
                      <Download size={14} />
                      <span>Download Word Report</span>
                    </div>
                    <div className="chat-audit-btn-group">
                      <a
                        href={docxUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="chat-audit-btn primary"
                      >
                        <Download size={13} />
                        <span>Download Word Report (.docx)</span>
                      </a>
                    </div>
                  </div>
                );
              })()}

              {/* RESPONSE DETAILS */}
              {(model || fileName || status || documentId) && (
                <div className="chat-execution-details">
                  <div className="chat-execution-details-title">
                    <FileText size={13} />
                    <span>Details:</span>
                  </div>
                  {model && (
                    <span className="chat-execution-details-item">
                      <strong>Model:</strong> {model}
                    </span>
                  )}
                  {fileName && (
                    <span className="chat-execution-details-item">
                      <strong>File:</strong> {fileName}
                    </span>
                  )}
                  {status && (
                    <span className="chat-execution-details-item">
                      <strong>Status:</strong> {status}
                    </span>
                  )}
                  {documentId && (
                    <span className="chat-execution-details-item">
                      <strong>Doc ID:</strong> {String(documentId).slice(0, 8)}...
                    </span>
                  )}
                </div>
              )}

            </div>
          ) : (
            /* READABLE FALLBACK FOR OTHER RESPONSES */

            <div className="whitespace-pre-wrap break-words text-sm leading-6">
              {(() => {
                const parsedFallback = parseJSON(message.content);

                if (
                  parsedFallback &&
                  typeof parsedFallback === "object"
                ) {
                  const nestedAnswer = parseJSON(
                    parsedFallback.answer
                  );

                  const dlUrl =
                    parsedFallback.download_url ||
                    nestedAnswer?.download_url;

                  const dlFormat =
                    parsedFallback.download_format ||
                    nestedAnswer?.download_format ||
                    "File";

                  const availDls =
                    parsedFallback.available_downloads ||
                    nestedAnswer?.available_downloads;

                  const fallbackDocxUrl =
                    availDls?.docx ||
                    (String(dlFormat).toLowerCase() === "docx" ? dlUrl : "") ||
                    (typeof dlUrl === "string" && dlUrl.toLowerCase().endsWith(".docx") ? dlUrl : "");

                  const readableData =
                    nestedAnswer ?? parsedFallback;

                  return (
                    <div className="space-y-3">
                      {fallbackDocxUrl && (
                        <div className="rounded-lg border border-blue-200 bg-blue-50/70 p-4 mb-2">
                          <div className="flex items-center gap-2 mb-2">
                            <Download size={18} className="text-blue-600" />
                            <h4 className="font-semibold text-blue-900 text-sm">
                              Download Audit Report
                            </h4>
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            <a
                              href={fallbackDocxUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-blue-600 text-white text-xs font-semibold hover:bg-blue-700 transition"
                            >
                              <Download size={13} />
                              Download Word Report (.docx)
                            </a>
                          </div>
                        </div>
                      )}

                      {renderReadableValue(readableData)}

                      {parsedFallback.model && (
                        <p>
                          <strong>Model:</strong>{" "}
                          {parsedFallback.model}
                        </p>
                      )}

                      {parsedFallback.agent_name && (
                        <p>
                          <strong>Agent:</strong>{" "}
                          {parsedFallback.agent_name}
                        </p>
                      )}

                      {(parsedFallback.file_name ||
                        parsedFallback.filename) && (
                          <p>
                            <strong>File:</strong>{" "}
                            {parsedFallback.file_name ??
                              parsedFallback.filename}
                          </p>
                        )}

                      {parsedFallback.status && (
                        <p>
                          <strong>Status:</strong>{" "}
                          {parsedFallback.status}
                        </p>
                      )}
                    </div>
                  );
                }

                return renderTextWithLinks(message.content);
              })()}
            </div>
          )}
        </div>

        {/* MESSAGE ACTIONS */}

        {!isUser && (
          <div className="message-actions">
            <button onClick={copyMessage}>
              {copied ? (
                <Check size={14} />
              ) : (
                <Copy size={14} />
              )}

              {copied ? "Copied" : "Copy"}
            </button>

            {Boolean(message.evidence) && (
              <button>
                <FileSearch size={14} />
                View evidence
              </button>
            )}
          </div>
        )}

      </div>
    </div>
  );
}