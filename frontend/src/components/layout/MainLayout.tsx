
"use client";

import { useState, useEffect, useCallback } from "react";
import {
  Menu,
  Layers3,
  FileText,
  Table2,
  ClipboardCheck,
  Download,
  ShieldCheck,
  Upload,
  Clock3,
  RefreshCw,
  FileSpreadsheet,
  History,
} from "lucide-react";

import WorkspaceSidebar from "../sidebar/WorkspaceSidebar";
import ChatWindow from "../chat/ChatWindow";
import { useChatContext } from "../../context/ChatContext";

interface ExportHistoryItem {
  id: string;
  document_id: string;
  file_name: string;
  file_format: string;
  download_url: string;
  file_size: number | null;
  document_name: string | null;
  created_at: string | null;
}

const tabs = [
  { name: "Document Assistant", icon: FileText },
  { name: "Extracted Data", icon: Table2 },
  { name: "Audit Report", icon: ClipboardCheck },
  { name: "Export Reports", icon: Download },
];

export default function MainLayout() {
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [activeTab, setActiveTab] = useState("Document Assistant");

  const {
    clearChat,
    currentDocument,
    extractedFields,
    extractedDataLoading,
    extractedDataError,
    refreshExtractedData,
    auditResult,
  } = useChatContext();

  const [exportHistory, setExportHistory] = useState<ExportHistoryItem[]>([]);
  const [exportHistoryLoading, setExportHistoryLoading] = useState(false);
  const [backendStatus, setBackendStatus] = useState<
    "checking" | "online" | "offline"
  >("checking");

  const checkBackendHealth = useCallback(async () => {
    try {
      const res = await fetch("/api/health", { cache: "no-store" });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.running) {
        setBackendStatus("online");
      } else {
        setBackendStatus("offline");
      }
    } catch {
      setBackendStatus("offline");
    }
  }, []);

  useEffect(() => {
    void checkBackendHealth();
    const intervalId = window.setInterval(() => {
      void checkBackendHealth();
    }, 120_000); // Check every 2 minutes

    return () => {
      window.clearInterval(intervalId);
    };
  }, [checkBackendHealth]);

  const loadExportHistory = useCallback(async () => {
    setExportHistoryLoading(true);
    try {
      const docId = currentDocument?.document_id || currentDocument?.id;
      const url = docId
        ? `/api/exports?document_id=${encodeURIComponent(String(docId))}`
        : "/api/exports";
      const res = await fetch(url, { cache: "no-store" });
      const data = await res.json();
      if (data.success && Array.isArray(data.exports)) {
        const excelOnly = data.exports.filter(
          (item: ExportHistoryItem) =>
            item.file_format?.toLowerCase() === "excel" ||
            item.file_name?.toLowerCase().endsWith(".xlsx")
        );
        setExportHistory(excelOnly);
      }
    } catch (err) {
      console.error("Failed to load export history:", err);
    } finally {
      setExportHistoryLoading(false);
    }
  }, [currentDocument]);

  useEffect(() => {
    if (activeTab === "Export Reports") {
      void loadExportHistory();
    }
  }, [activeTab, loadExportHistory]);

  const handleTabChange = (tabName: string) => {
    setActiveTab(tabName);

    if (
      tabName === "Extracted Data" ||
      tabName === "Audit Report" ||
      tabName === "Export Reports"
    ) {
      void refreshExtractedData();
      if (tabName === "Export Reports") {
        void loadExportHistory();
      }
    }
  };

  const documentName =
    typeof currentDocument?.filename === "string"
      ? currentDocument.filename
      : "No document selected";

  const pageCount =
    typeof currentDocument?.page_count === "number"
      ? currentDocument.page_count
      : null;

  return (
    <main className="app-container">
      {sidebarOpen && <WorkspaceSidebar onNewChat={clearChat} />}

      <section className="main-panel">
        <header className="topbar">
          <button
            type="button"
            className="icon-button"
            onClick={() => setSidebarOpen((prev) => !prev)}
            aria-label="Toggle sidebar"
          >
            <Menu size={20} />
          </button>

          <div className="topbar-title">
            <span>MORTGAGE AI OPERATIONS</span>
          </div>

          <div
            className={`status status-${backendStatus}`}
            title={
              backendStatus === "online"
                ? "Backend API is running (checked every 2 minutes)"
                : backendStatus === "offline"
                  ? "Backend API is offline or unreachable (checked every 2 minutes)"
                  : "Checking backend status..."
            }
          >
            <span className="status-dot" />
            {backendStatus === "online"
              ? "LLM ONLINE"
              : backendStatus === "offline"
                ? "LLM OFFLINE"
                : "CHECKING..."}
          </div>
        </header>

        <div className="workspace-content">
          <section className="workspace-main">
            <div className="workspace-tabs">
              {tabs.map((tab) => {
                const Icon = tab.icon;
                const isActive = activeTab === tab.name;

                return (
                  <button
                    key={tab.name}
                    type="button"
                    className={`workspace-tab ${isActive ? "active" : ""}`}
                    onClick={() => handleTabChange(tab.name)}
                  >
                    <Icon size={17} />
                    <span>{tab.name}</span>
                  </button>
                );
              })}
            </div>

            <div className="workspace-view">
              {activeTab === "Document Assistant" && <ChatWindow />}

              {activeTab === "Extracted Data" && (
                <section className="workspace-placeholder">
                  <h2>Extracted Data</h2>
                  <p>
                    Review the information extracted from your selected
                    document.
                  </p>

                  <div className="extracted-data-header">
                    <div className="extracted-doc-info">
                      <strong className="extracted-doc-title">
                        {documentName}
                      </strong>
                      {pageCount !== null && (
                        <p className="extracted-doc-pages">
                          {pageCount} pages
                        </p>
                      )}
                    </div>

                    {extractedFields.length > 0 && (
                      <button
                        type="button"
                        onClick={() => void refreshExtractedData()}
                        disabled={extractedDataLoading}
                        className="extracted-refresh-btn"
                        title="Refresh extracted data"
                        aria-label="Refresh extracted data"
                      >
                        <RefreshCw
                          size={14}
                          className={
                            extractedDataLoading ? "animate-spin" : ""
                          }
                        />
                        <span>Refresh</span>
                      </button>
                    )}
                  </div>

                  {extractedDataLoading ? (
                    <p>Loading extracted data...</p>
                  ) : extractedDataError ? (
                    <p className="text-red-600">
                      {extractedDataError}
                    </p>
                  ) : extractedFields.length > 0 ? (
                    <div className="placeholder-table">
                      <div className="placeholder-table-header">
                        <span>Field</span>
                        <span>Details</span>
                        <span>Status</span>
                      </div>

                      {extractedFields.map((field) => (
                        <div
                          className="placeholder-table-row"
                          key={field.id}
                        >
                          <span>{field.field_path}</span>

                          <span>
                            {field.value?.trim() || "—"}
                          </span>

                          <span>
                            {field.value?.trim()
                              ? "Extracted"
                              : "Missing"}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="placeholder-table">
                      <div className="placeholder-table-header">
                        <span>Field</span>
                        <span>Details</span>
                        <span>Status</span>
                      </div>

                      <div className="placeholder-table-row">
                        <span>Document</span>
                        <span>
                          {currentDocument
                            ? documentName
                            : "Waiting for upload"}
                        </span>
                        <span>
                          {currentDocument ? "Uploaded" : "Pending"}
                        </span>
                      </div>

                      <div className="placeholder-table-row">
                        <span>Processing</span>
                        <span>Not started</span>
                        <span>Pending</span>
                      </div>
                    </div>
                  )}

                  <span className="placeholder-note">
                    {currentDocument
                      ? "Extracted fields are loaded from the saved document data."
                      : "Upload a loan document using the Document Assistant to begin."}
                  </span>
                </section>
              )}

              {activeTab === "Audit Report" && (
                auditResult ? (
                  <section className="workspace-placeholder extracted-data-panel">
                    <div className="extracted-data-header">
                      <div>
                        <h2>Audit & Verification Report</h2>
                        <p>
                          Audit findings and discrepancy checks for{" "}
                          <strong>{documentName}</strong>
                        </p>
                      </div>

                      <div className="flex items-center gap-2">
                        {auditResult.verdict && (
                          <span
                            className={`audit-verdict-pill ${auditResult.verdict.toUpperCase().includes("PASS")
                              ? "passed"
                              : "flagged"
                              }`}
                          >
                            {auditResult.verdict}
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => void refreshExtractedData()}
                          disabled={extractedDataLoading}
                          className="extracted-refresh-btn"
                          title="Refresh audit data"
                        >
                          <RefreshCw
                            size={14}
                            className={extractedDataLoading ? "animate-spin" : ""}
                          />
                          <span>Refresh</span>
                        </button>
                      </div>
                    </div>

                    {/* Selected Prompt Info */}
                    {(auditResult.selected_prompt_key || auditResult.summary) && (
                      <div className="mb-3 p-3 rounded-lg bg-slate-50 border border-slate-200 text-xs space-y-1">
                        {auditResult.selected_prompt_key && (
                          <p>
                            <strong>Selected Audit Prompt:</strong>{" "}
                            <span className="font-mono text-slate-800">{auditResult.selected_prompt_key}</span>
                          </p>
                        )}
                        {(auditResult.loan_type || auditResult.transaction_type) && (
                          <p>
                            <strong>Detected Classification:</strong>{" "}
                            {auditResult.loan_type || "—"} | {auditResult.transaction_type || "—"}
                          </p>
                        )}
                        {auditResult.summary && (
                          <p className="text-slate-600">{auditResult.summary}</p>
                        )}
                      </div>
                    )}

                    {/* Summary Metric Cards */}
                    <div className="audit-metrics-grid">
                      <div className="audit-metric-card">
                        <span className="metric-label">Total Checks</span>
                        <strong className="metric-val">{auditResult.total_checks ?? auditResult.rows?.length ?? auditResult.findings?.length ?? 0}</strong>
                        <span className="metric-sub">Parameters verified</span>
                      </div>

                      <div className="audit-metric-card metric-passed">
                        <span className="metric-label">Passed</span>
                        <strong className="metric-val text-emerald-600">{auditResult.passed ?? 0}</strong>
                        <span className="metric-sub">Compliant checks</span>
                      </div>

                      <div className="audit-metric-card metric-flagged">
                        <span className="metric-label">Exceptions</span>
                        <strong className="metric-val text-amber-600">{auditResult.exceptions ?? 0}</strong>
                        <span className="metric-sub">Issues found</span>
                      </div>

                      <div className="audit-metric-card">
                        <span className="metric-label">Missing Evidence</span>
                        <strong className="metric-val text-slate-600">{auditResult.missing_evidence ?? 0}</strong>
                        <span className="metric-sub">Unverified fields</span>
                      </div>
                    </div>

                    {/* Excel Export Download Option */}
                    {(() => {
                      const excelUrl =
                        auditResult.available_downloads?.excel ||
                        (auditResult.file_format === "excel"
                          ? auditResult.download_url
                          : null) ||
                        (auditResult.download_url?.toLowerCase().endsWith(".xlsx")
                          ? auditResult.download_url
                          : null);

                      if (!excelUrl) return null;

                      return (
                        <div className="audit-download-banner">
                          <div>
                            <strong>Export Audit Report &amp; Extracted Data</strong>
                          </div>
                          <div className="audit-report-download-buttons-wrapper">
                            <a
                              href={excelUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="btn-download-primary"
                            >
                              <Download size={14} />
                              <span>Download audit report and extraction</span>
                            </a>
                          </div>
                        </div>
                      );
                    })()}

                    {/* Detailed Dynamic Findings Table */}
                    {Array.isArray(auditResult.columns) &&
                      auditResult.columns.length > 0 &&
                      Array.isArray(auditResult.rows) &&
                      auditResult.rows.length > 0 ? (
                      <div className="audit-table-scroll-container mt-4">
                        <div className="chat-table-wrapper">
                          <table className="chat-table">
                            <thead>
                              <tr>
                                {auditResult.columns.map((col, cIdx) => (
                                  <th key={cIdx}>{col}</th>
                                ))}
                              </tr>
                            </thead>
                            <tbody>
                              {auditResult.rows.map((r, rIdx) => (
                                <tr key={rIdx}>
                                  {auditResult.columns!.map((col, cIdx) => (
                                    <td key={cIdx}>{String(r?.[col] ?? "—")}</td>
                                  ))}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    ) : Array.isArray(auditResult.findings) && auditResult.findings.length > 0 ? (
                      <div className="audit-table-scroll-container mt-4">
                        <div className="placeholder-table">
                          <div className="placeholder-table-header audit-grid-header">
                            <span>Field / Term</span>
                            <span>Status</span>
                            <span>Extracted Value</span>
                            <span>Document Value</span>
                            <span>Page</span>
                            <span>Audit Explanation</span>
                          </div>

                          {auditResult.findings.map((f, idx) => (
                            <div key={idx} className="placeholder-table-row audit-grid-row">
                              <span className="font-semibold text-slate-800">{f.field_path}</span>
                              <span className="text-slate-700">{f.status ?? "—"}</span>
                              <span className="text-slate-700">{f.extracted_value ?? "—"}</span>
                              <span className="text-slate-700">{f.document_value ?? "—"}</span>
                              <span className="text-slate-500">{f.page ?? "—"}</span>
                              <span className="text-slate-600 text-xs">{f.explanation ?? "—"}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <p className="text-sm text-slate-500 py-4">No detailed field findings recorded in this audit.</p>
                    )}
                  </section>
                ) : (
                  <PlaceholderTab
                    icon={<ClipboardCheck size={22} />}
                    title="Audit Report"
                    description="Run an audit to perform document verification and view findings here."
                    instructions="Extract data from a document first, then click the 'Audit Document' button in chat."
                  />
                )
              )}

              {activeTab === "Export Reports" && (
                auditResult &&
                <section className="workspace-placeholder extracted-data-panel">
                  <div className="extracted-data-header">
                    <div>
                      <h2>Export Reports & Downloads</h2>
                      <p>
                        Download audited reports and extracted data for{" "}
                        <strong>{documentName}</strong>
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={() => void refreshExtractedData()}
                      disabled={extractedDataLoading}
                      className="extracted-refresh-btn"
                      title="Refresh export reports"
                    >
                      <RefreshCw
                        size={14}
                        className={extractedDataLoading ? "animate-spin" : ""}
                      />
                      <span>Refresh</span>
                    </button>
                  </div>

                  {/* Excel Card */}
                  <div className="export-card">
                    <div className="export-card-header">
                      <div className="export-card-icon excel">
                        <FileSpreadsheet size={24} />
                      </div>
                      <div>
                        <h3>Excel</h3>
                        <span>.XLSX Format</span>
                      </div>
                    </div>
                    <p className="export-card-desc">
                      Full multi-tab audit workbook including verification summary, discrepancy analysis, and field evidence.
                    </p>
                    <div className="export-card-footer">
                      {auditResult?.available_downloads?.excel || (auditResult?.file_format === "excel" ? auditResult?.download_url : null) ? (
                        <a
                          href={auditResult?.available_downloads?.excel || auditResult?.download_url!}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="btn-card-download"
                        >
                          <Download size={14} />
                          <span>Download Excel (.xlsx)</span>
                        </a>
                      ) : (
                        <span className="export-status-badge">Available via Auditor</span>
                      )}
                    </div>
                  </div>
                </section>
              )}
            </div>
          </section>
        </div>
      </section>
    </main>
  );
}

function StatusRow({
  icon,
  label,
  status,
}: {
  icon: React.ReactNode;
  label: string;
  status: string;
}) {
  return (
    <div className="details-status-row">
      {icon}
      <span>{label}</span>
      <span
        className={`status-badge ${status === "Completed" ? "completed" : ""
          }`}
      >
        {status}
      </span>
    </div>
  );
}

function PlaceholderTab({
  icon,
  title,
  description,
  instructions,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
  instructions?: string;
}) {
  return (
    <div className="workspace-placeholder">
      <div className="placeholder-icon">{icon}</div>
      <h2>{title}</h2>
      <p>{description}</p>

      <div className="placeholder-table">
        <div className="placeholder-table-header">
          <span>Field</span>
          <span>Details</span>
          <span>Status</span>
        </div>

        <div className="placeholder-table-row">
          <span>Document</span>
          <span>Waiting for upload</span>
          <span>Pending</span>
        </div>

        <div className="placeholder-table-row">
          <span>Processing</span>
          <span>Not started</span>
          <span>Pending</span>
        </div>
      </div>

      <span className="placeholder-note">
        {instructions || "Upload a loan document using the Document Assistant to begin."}
      </span>
    </div>
  );
}
