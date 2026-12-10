"use client";

import { useEffect, useRef, useState } from "react";
import type { FormEvent, ChangeEvent, KeyboardEvent } from "react";
import {
  Send,
  Paperclip,
  LoaderCircle,
  ClipboardCheck,
  X,
  Database,
  Check,
} from "lucide-react";
import useChat from "../../hooks/useChat";
import { useChatContext } from "../../context/ChatContext";
import DocumentUpload from "../documents/DocumentUpload";

export default function MessageInput() {
  const { sendMessage, loading } = useChat();
  const {
    selectedFile,
    currentDocument,
    inputPrompt,
    setInputPrompt,
    selectedAuditPrompt,
    setSelectedAuditPrompt,
    saveAuditorPromptToDb,
    saveModifiedPromptOnSend,
    setSaveModifiedPromptOnSend,
    selectedAgent,
  } = useChatContext();

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [savingPromptToDb, setSavingPromptToDb] = useState(false);
  const [saveDbNotice, setSaveDbNotice] = useState<string | null>(null);
  const [saveDbError, setSaveDbError] = useState<string | null>(null);

  const isPromptModified = Boolean(
    selectedAuditPrompt &&
      inputPrompt.trim() &&
      inputPrompt.trim() !== selectedAuditPrompt.prompt_text.trim()
  );

  useEffect(() => {
    setSaveDbNotice(null);
    setSaveDbError(null);
  }, [selectedAuditPrompt?.id]);

  // Focus & auto-resize textarea when prompt text changes (e.g., clicking an auditor prompt)
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;

    el.style.height = "auto";
    const nextHeight = Math.min(Math.max(el.scrollHeight, 44), 220);
    el.style.height = `${nextHeight}px`;

    if (inputPrompt) {
      el.focus();
    }
  }, [inputPrompt]);

  const submitPrompt = async () => {
    const text = inputPrompt.trim();
    if (!text || loading) return;

    setInputPrompt("");
    await sendMessage(text);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    await submitPrompt();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void submitPrompt();
    }
  };

  const handleChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    setInputPrompt(event.target.value);
    if (saveDbNotice) setSaveDbNotice(null);
    if (saveDbError) setSaveDbError(null);
  };

  const handleSavePromptToDb = async () => {
    if (!selectedAuditPrompt || !inputPrompt.trim() || savingPromptToDb) return;
    setSavingPromptToDb(true);
    setSaveDbError(null);
    setSaveDbNotice(null);
    try {
      await saveAuditorPromptToDb(selectedAuditPrompt.id, inputPrompt.trim());
      setSaveModifiedPromptOnSend(false);
      setSaveDbNotice("Updated in DB");
    } catch (err) {
      setSaveDbError(
        err instanceof Error ? err.message : "Failed to update database"
      );
    } finally {
      setSavingPromptToDb(false);
    }
  };

  const handleClearSelectedPrompt = () => {
    setSelectedAuditPrompt(null);
    setInputPrompt("");
    setSaveDbNotice(null);
    setSaveDbError(null);
  };

  const placeholderText = selectedFile
    ? `Ask a question or enter extraction instruction for "${selectedFile.name}"...`
    : currentDocument
    ? selectedAgent === "auditor"
      ? "Enter or edit an auditor prompt and press Enter to audit..."
      : "Ask a question about this loan file..."
    : "Upload a PDF above and ask a question or give instruction...";

  return (
    <div className="message-input-container">
      {/* DOCUMENT UPLOAD */}
      <div className="message-upload-section">
        <DocumentUpload />
      </div>

      {/* SELECTED AUDITOR PROMPT BANNER */}
      {selectedAuditPrompt && (
        <div className="selected-audit-prompt-banner">
          <div className="selected-audit-prompt-info">
            <ClipboardCheck size={14} />
            <span>
              <strong>Selected Auditor Prompt:</strong>{" "}
              {selectedAuditPrompt.prompt_key}{" "}
              {isPromptModified ? (
                <em className="selected-audit-prompt-modified">• Modified</em>
              ) : (
                "(Editable below)"
              )}
            </span>
          </div>

          <div className="selected-audit-prompt-actions">
            {isPromptModified && (
              <>
                <label
                  className="selected-audit-prompt-db-toggle"
                  title="Leave unchecked to run this modified prompt once without updating the database, or check to save changes to the database when sending."
                >
                  <input
                    type="checkbox"
                    checked={saveModifiedPromptOnSend}
                    onChange={(e) => setSaveModifiedPromptOnSend(e.target.checked)}
                    disabled={loading || savingPromptToDb}
                  />
                  <span>Update in DB on send</span>
                </label>

                <button
                  type="button"
                  onClick={() => void handleSavePromptToDb()}
                  className="selected-audit-prompt-save-btn"
                  disabled={loading || savingPromptToDb}
                  title="Save edited prompt to database now"
                >
                  <Database size={12} />
                  <span>{savingPromptToDb ? "Saving..." : "Save to DB"}</span>
                </button>
              </>
            )}

            {saveDbNotice && (
              <span className="selected-audit-prompt-saved-badge">
                <Check size={12} />
                {saveDbNotice}
              </span>
            )}

            {saveDbError && (
              <span className="selected-audit-prompt-error-badge" title={saveDbError}>
                DB update failed
              </span>
            )}

            <button
              type="button"
              onClick={handleClearSelectedPrompt}
              className="selected-audit-prompt-clear"
              title="Clear selected prompt"
              aria-label="Clear selected prompt"
            >
              <X size={13} />
            </button>
          </div>
        </div>
      )}

      {/* CHAT INPUT */}
      <form className="message-input-form" onSubmit={handleSubmit}>
        <div
          className="message-input-field"
          style={{ display: "flex", alignItems: "flex-end", gap: "10px", width: "100%" }}
        >
          <textarea
            ref={textareaRef}
            rows={1}
            value={inputPrompt}
            onChange={handleChange}
            onKeyDown={handleKeyDown}
            placeholder={placeholderText}
            disabled={loading}
            aria-label="Ask about mortgage document or edit audit prompt"
          />

          <button
            type="submit"
            className="message-send-button"
            disabled={!inputPrompt.trim() || loading}
            aria-label="Send message"
            title="Send instruction and process document"
          >
            {loading ? (
              <LoaderCircle
                size={18}
                className="upload-spinner"
              />
            ) : (
              <Send size={18} />
            )}
          </button>
        </div>
      </form>

      {/* FOOTER */}
      <div className="message-input-footer">
        <span>
          <Paperclip size={13} />
          PDF document analysis
        </span>

        <span>
          Enter to send · Shift+Enter for new line
        </span>
      </div>
    </div>
  );
}
