
"use client";

import { useChatContext } from "../context/ChatContext";
import type { ChatMessage } from "../context/ChatContext";
import { sendChatMessage } from "../services/chatService";
import { uploadDocument } from "../services/documentService";

interface ChatApiError {
  response?: {
    data?: {
      detail?: string;
      error?: {
        message?: string;
      };
    };
  };
  message?: string;
}

interface ChatApiResponse {
  success?: boolean;
  error?: string;
  answer?: string;
  response?: string;
  message?: string;
  conversation_id?: string | null;
  agent_name?: string | null;
  agent_output?: Record<string, unknown> | null;
  extraction_plan?: Record<string, unknown> | null;
  extracted_fields?: Record<string, unknown> | null;
  download_url?: string | null;
  download_format?: string | null;
  available_downloads?: Record<string, string> | null;
  status?: string;
  [key: string]: unknown;
}

function getErrorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const apiError = error as ChatApiError;

    const message =
      apiError.response?.data?.detail ||
      apiError.response?.data?.error?.message ||
      apiError.message;

    if (typeof message === "string") {
      return message;
    }

    if (message) {
      return JSON.stringify(message);
    }
  }

  return "Unable to connect to the backend. Please check the API server.";
}

function getResponseContent(response: ChatApiResponse): string {
  return JSON.stringify(response, null, 2);
}

function extractPlanObject(
  response: ChatApiResponse
): Record<string, unknown> | null {
  if (
    response.extraction_plan &&
    typeof response.extraction_plan === "object"
  ) {
    return response.extraction_plan as Record<string, unknown>;
  }

  if (
    response.agent_output &&
    typeof response.agent_output === "object"
  ) {
    const out = response.agent_output as Record<string, unknown>;
    if (out.extraction_plan && typeof out.extraction_plan === "object") {
      return out.extraction_plan as Record<string, unknown>;
    }
    if (Array.isArray(out.fields_to_extract)) {
      return out;
    }
  }

  if (typeof response.answer === "string") {
    try {
      const parsed = JSON.parse(response.answer);
      if (parsed && typeof parsed === "object") {
        if (
          parsed.extraction_plan &&
          typeof parsed.extraction_plan === "object"
        ) {
          return parsed.extraction_plan as Record<string, unknown>;
        }
        if (Array.isArray(parsed.fields_to_extract)) {
          return parsed as Record<string, unknown>;
        }
      }
    } catch {
      const match = response.answer.match(
        /```(?:json)?\s*([\s\S]*?)\s*```/
      );
      if (match && match[1]) {
        try {
          const parsedFence = JSON.parse(match[1]);
          if (parsedFence && typeof parsedFence === "object") {
            if (Array.isArray(parsedFence.fields_to_extract)) {
              return parsedFence as Record<string, unknown>;
            }
          }
        } catch {
          // ignore
        }
      }
    }
  }

  return null;
}

export default function useChat() {
  const {
    messages,
    setMessages,
    loading,
    setLoading,
    currentDocument,
    setCurrentDocument,
    selectedFile,
    setSelectedFile,
    selectedAgent,
    selectedAuditPrompt,
    setSelectedAuditPrompt,
    saveAuditorPromptToDb,
    saveModifiedPromptOnSend,
    setSaveModifiedPromptOnSend,
    refreshExtractedData,
    extractedFields,
    setAuditResult,
    activeConversationId,
    setActiveConversationId,
    promoteConversationToTop,
    refreshConversations,
  } = useChatContext();

  const sendMessage = async (message: string): Promise<void> => {
    const text = message?.trim();

    if (!text || loading) return;

    let docId = currentDocument?.document_id || currentDocument?.id;

    if (!docId && !selectedFile) {
      setMessages((previous) => [
        ...previous,
        {
          role: "assistant",
          content:
            "Please select a PDF document first before sending instructions.",
        },
      ]);
      return;
    }

    const userMessage: ChatMessage = {
      role: "user",
      content: text,
    };

    setMessages((previous) => [...previous, userMessage]);
    if (activeConversationId) {
      promoteConversationToTop(activeConversationId);
    }
    setLoading(true);

    try {
      // ---------------------------------------------
      // 1. DOCUMENT UPLOAD (only when a new file is selected)
      // ---------------------------------------------

      if (selectedFile) {
        console.log("DOCUMENT UPLOAD STARTED");

        setMessages((previous) => [
          ...previous,
          {
            role: "assistant",
            agent: "Document Assistant",
            content: "📄 Document Analysis — preparing document for extraction...",
          },
        ]);

        const uploadResult = await uploadDocument(selectedFile, text);

        console.log("DOCUMENT UPLOAD RESPONSE:", uploadResult);

        docId = uploadResult.document_id || uploadResult.id;

        if (!docId) {
          throw new Error("Document upload did not return a document ID.");
        }

        setCurrentDocument({
          id: String(docId),
          document_id: String(docId),
          name: uploadResult.filename,
          filename: uploadResult.filename,
          storage_path: uploadResult.storage_path,
          instruction: text,
          page_count: uploadResult.page_count ?? undefined,
          status: "Uploaded",
        });

        setSelectedFile(null);

        // Replace the latest document analysis status message.
        setMessages((previous) => {
          const updated = [...previous];
          let index = -1;
          for (let i = updated.length - 1; i >= 0; i--) {
            if (
              updated[i].role === "assistant" &&
              typeof updated[i].content === "string" &&
              updated[i].content.startsWith("📄 Document Analysis")
            ) {
              index = i;
              break;
            }
          }

          if (index !== -1) {
            updated[index] = {
              role: "assistant",
              agent: "Document Assistant",
              content: `📄 Document Analysis — ${uploadResult.filename} uploaded successfully.`,
            };
          }

          return updated;
        });
      }

      if (!docId) {
        throw new Error("Document ID is missing.");
      }

      const documentId = String(docId);

      // ---------------------------------------------
      // 2. PREPARE HISTORY
      // ---------------------------------------------

      const history = messages
        .slice(-12)
        .map((msg) => ({
          role: msg.role === "user" ? "user" : "assistant",
          content: msg.content,
        }));

      // ---------------------------------------------
      // 3. EXECUTE SELECTED ACTIVE AGENT
      // ---------------------------------------------

      const normalizedAgent = (selectedAgent || "orchestrator")
        .trim()
        .toLowerCase()
        .replace(/-/g, "_");

      const agentDisplayNameMap: Record<string, string> = {
        orchestrator: "Orchestrator Agent",
        data_extractor: "Data Extractor Agent",
        auditor: "Auditor Agent",
      };

      const agentDisplayName =
        agentDisplayNameMap[normalizedAgent] || "AI Agent";

      console.log(`${normalizedAgent.toUpperCase()} API REQUEST STARTED`);

      setMessages((previous) => [
        ...previous,
        {
          role: "assistant",
          agent: agentDisplayName,
          content: `⏳ ${agentDisplayName} — Processing request...`,
        },
      ]);

      let extraData: Record<string, unknown> | undefined = undefined;

      if (normalizedAgent === "orchestrator" && extractedFields.length > 0) {
        extraData = {
          extracted_data: {
            extracted_fields: extractedFields.map((f) => ({
              field_path: f.field_path,
              value: f.value,
              document_type: f.document_type || "LE",
              page: f.page || 1,
              source_text: f.source_text || "",
              confidence: f.confidence || 0.95,
            })),
          },
        };
      }

      if (normalizedAgent === "auditor") {
        const nextExtra: Record<string, unknown> = {};

        if (extractedFields.length > 0) {
          nextExtra.extracted_data = {
            extracted_fields: extractedFields.map((f) => ({
              field_path: f.field_path,
              value: f.value,
              document_type: f.document_type || "LE",
              page: f.page || 1,
              source_text: f.source_text || "",
              confidence: f.confidence || 0.95,
            })),
          };
        }

        const looksDetailedCustomPrompt =
          text.length > 100 ||
          /\b(role:|phase\s*\d|output constraint|columns|directives|guideline referenced)\b/i.test(
            text
          );

        if (selectedAuditPrompt) {
          const isModifiedPrompt =
            text !== selectedAuditPrompt.prompt_text.trim();

          if (isModifiedPrompt && saveModifiedPromptOnSend) {
            await saveAuditorPromptToDb(selectedAuditPrompt.id, text);
          }

          nextExtra.custom_audit_prompt = true;
          nextExtra.audit_prompt_text = text;
          nextExtra.selected_prompt_key = selectedAuditPrompt.prompt_key;
          nextExtra.detected_loan_type = selectedAuditPrompt.loan_type;
          nextExtra.detected_transaction_type =
            selectedAuditPrompt.transaction_type;
          nextExtra.orchestrator_reasoning =
            isModifiedPrompt && saveModifiedPromptOnSend
              ? "User customized auditor prompt and saved changes to the database."
              : "User selected and customized auditor prompt for this run without modifying the database.";
          setSelectedAuditPrompt(null);
          setSaveModifiedPromptOnSend(false);
        } else if (looksDetailedCustomPrompt) {
          nextExtra.custom_audit_prompt = true;
          nextExtra.audit_prompt_text = text;
          nextExtra.selected_prompt_key = "Custom User Audit Prompt";
          nextExtra.orchestrator_reasoning =
            "Executed custom user-authored audit prompt directly.";
        }

        if (Object.keys(nextExtra).length > 0) {
          extraData = nextExtra;
        }
      }

      const response = (await sendChatMessage(
        text,
        documentId,
        history,
        normalizedAgent,
        extraData,
        activeConversationId
      )) as ChatApiResponse;

      if (response.conversation_id && response.conversation_id !== activeConversationId) {
        setActiveConversationId(response.conversation_id);
      }
      if (response.conversation_id) {
        promoteConversationToTop(response.conversation_id);
      }

      console.log(`${normalizedAgent.toUpperCase()} RESPONSE:`, response);

      if (response.success === false) {
        throw new Error(
          typeof response.error === "string"
            ? response.error
            : `${agentDisplayName} failed to respond.`
        );
      }

      // Replace the pending message or append final message helper
      const replacePendingOrAppend = (pendingAgent: string, finalMsg: ChatMessage) => {
        setMessages((previous) => {
          const updated = [...previous];
          let pendingIdx = -1;

          for (let i = updated.length - 1; i >= 0; i--) {
            if (
              updated[i].role === "assistant" &&
              updated[i].agent === pendingAgent &&
              typeof updated[i].content === "string" &&
              updated[i].content.startsWith("⏳")
            ) {
              pendingIdx = i;
              break;
            }
          }

          if (pendingIdx !== -1) {
            updated[pendingIdx] = finalMsg;
            return updated;
          }

          return [...updated, finalMsg];
        });
      };

      // If Auditor Agent was executed, store the structured dynamic audit output
      if (normalizedAgent === "auditor") {
        const auditOutput = (response.agent_output || {}) as Record<string, unknown>;
        const auditData = {
          selected_prompt_key:
            typeof auditOutput.selected_prompt_key === "string"
              ? auditOutput.selected_prompt_key
              : undefined,
          selected_prompt_label:
            typeof auditOutput.selected_prompt_label === "string"
              ? auditOutput.selected_prompt_label
              : undefined,
          loan_type:
            typeof auditOutput.loan_type === "string"
              ? auditOutput.loan_type
              : undefined,
          transaction_type:
            typeof auditOutput.transaction_type === "string"
              ? auditOutput.transaction_type
              : undefined,
          orchestrator_reasoning:
            typeof auditOutput.orchestrator_reasoning === "string"
              ? auditOutput.orchestrator_reasoning
              : undefined,
          summary:
            typeof auditOutput.summary === "string"
              ? auditOutput.summary
              : undefined,
          loan_summary:
            auditOutput.loan_summary && typeof auditOutput.loan_summary === "object"
              ? (auditOutput.loan_summary as Record<string, string | null>)
              : undefined,
          overall_risk_level:
            typeof auditOutput.overall_risk_level === "string"
              ? auditOutput.overall_risk_level
              : undefined,
          overall_risk_score:
            typeof auditOutput.overall_risk_score === "number"
              ? auditOutput.overall_risk_score
              : undefined,
          overall_risk_label:
            typeof auditOutput.overall_risk_label === "string"
              ? auditOutput.overall_risk_label
              : undefined,
          risk_counts:
            auditOutput.risk_counts && typeof auditOutput.risk_counts === "object"
              ? (auditOutput.risk_counts as { low?: number; moderate?: number; high?: number })
              : undefined,
          columns: Array.isArray(auditOutput.columns)
            ? (auditOutput.columns as string[])
            : undefined,
          rows: Array.isArray(auditOutput.rows)
            ? (auditOutput.rows as Array<Record<string, unknown>>)
            : undefined,
          total_checks:
            typeof auditOutput.total_checks === "number"
              ? auditOutput.total_checks
              : undefined,
          passed:
            typeof auditOutput.passed === "number"
              ? auditOutput.passed
              : undefined,
          exceptions:
            typeof auditOutput.exceptions === "number"
              ? auditOutput.exceptions
              : undefined,
          missing_evidence:
            typeof auditOutput.missing_evidence === "number"
              ? auditOutput.missing_evidence
              : undefined,
          verdict:
            typeof auditOutput.verdict === "string"
              ? auditOutput.verdict
              : undefined,
          findings: Array.isArray(auditOutput.findings)
            ? (auditOutput.findings as any[])
            : undefined,
          download_url:
            response.download_url ||
            (auditOutput.download_url as string) ||
            null,
          file_format:
            response.download_format ||
            (auditOutput.file_format as string) ||
            "docx",
          export_filename:
            (auditOutput.export_filename as string) || null,
          available_downloads:
            response.available_downloads ||
            (auditOutput.available_downloads as Record<string, string>) ||
            {},
        };

        setAuditResult(auditData);
      }

      replacePendingOrAppend(agentDisplayName, {
        role: "assistant",
        agent: response.agent_name || agentDisplayName,
        content: getResponseContent(response),
      });

      // Refresh extracted fields in side panel if data extractor or auditor was executed
      if (normalizedAgent === "data_extractor" || normalizedAgent === "auditor") {
        try {
          await refreshExtractedData();
        } catch (refreshErr) {
          console.warn("Could not refresh extracted data:", refreshErr);
        }
      }

      // ---------------------------------------------
      // AUTOMATIC DATA EXTRACTOR TRIGGER (if Orchestrator was executed)
      // ---------------------------------------------
      if (normalizedAgent === "orchestrator") {
        const planObj = extractPlanObject(response);
        const fieldsToExtract = Array.isArray(planObj?.fields_to_extract)
          ? (planObj.fields_to_extract as string[])
          : [];

        if (fieldsToExtract.length > 0) {
          const documentTypes = Array.isArray(planObj?.document_types)
            ? (planObj.document_types as string[])
            : ["LE"];

          const instructions = Array.isArray(planObj?.instructions)
            ? (planObj.instructions as string[])
            : [];

          const extractorPayload = JSON.stringify(
            {
              document_types: documentTypes,
              schema_name:
                typeof planObj?.schema_name === "string"
                  ? planObj.schema_name
                  : undefined,
              loan_type:
                typeof planObj?.loan_type === "string"
                  ? planObj.loan_type
                  : undefined,
              transaction_type:
                typeof planObj?.transaction_type === "string"
                  ? planObj.transaction_type
                  : undefined,
              fields_to_extract: fieldsToExtract,
              instructions: instructions,
            },
            null,
            2
          );

          console.log(
            "AUTOMATIC TRIGGER: DATA EXTRACTOR WITH PREPARED PLAN:",
            extractorPayload
          );

          // Add status message for Data Extractor
          setMessages((previous) => [
            ...previous,
            {
              role: "assistant",
              agent: "Data Extractor Agent",
              content:
                "⏳ Data Extractor Agent — Extracting fields using orchestrator plan...",
            },
          ]);

          const extractorResponse = (await sendChatMessage(
            extractorPayload,
            documentId,
            history,
            "data_extractor",
            undefined,
            response.conversation_id || activeConversationId
          )) as ChatApiResponse;

          if (
            extractorResponse.conversation_id &&
            extractorResponse.conversation_id !== activeConversationId
          ) {
            setActiveConversationId(extractorResponse.conversation_id);
          }

          console.log("DATA EXTRACTOR RESPONSE:", extractorResponse);

          if (extractorResponse.success === false) {
            throw new Error(
              typeof extractorResponse.error === "string"
                ? extractorResponse.error
                : "Data Extractor Agent failed to extract data."
            );
          }

          // Replace the Data Extractor pending message with the actual extraction response
          setMessages((previous) => {
            const updated = [...previous];
            let pendingIdx = -1;

            for (let i = updated.length - 1; i >= 0; i--) {
              if (
                updated[i].role === "assistant" &&
                updated[i].agent === "Data Extractor Agent" &&
                typeof updated[i].content === "string" &&
                updated[i].content.startsWith("⏳")
              ) {
                pendingIdx = i;
                break;
              }
            }

            const extractorMsg: ChatMessage = {
              role: "assistant",
              agent: extractorResponse.agent_name || "Data Extractor Agent",
              content: getResponseContent(extractorResponse),
            };

            if (pendingIdx !== -1) {
              updated[pendingIdx] = extractorMsg;
              return updated;
            }

            return [...updated, extractorMsg];
          });

          // Refresh the inspection sidebar
          try {
            await refreshExtractedData();
          } catch (refreshErr) {
            console.warn("Could not refresh extracted data:", refreshErr);
          }
        }
      }

    } catch (error: unknown) {
      console.error("CHAT WORKFLOW ERROR:", error);

      setMessages((previous) => [
        ...previous,
        {
          role: "assistant",
          agent: "Workflow Error",
          content: getErrorMessage(error),
        },
      ]);
    } finally {
      setLoading(false);
      void refreshConversations();
    }
  };

  const runAuditWorkflow = async (userPromptHint?: string): Promise<void> => {
    if (loading) return;

    const docId = currentDocument?.document_id || currentDocument?.id;
    if (!docId) {
      setMessages((previous) => [
        ...previous,
        {
          role: "assistant",
          content: "Please upload and extract a PDF document before running an audit.",
        },
      ]);
      return;
    }

    const documentId = String(docId);
    const requestText =
      userPromptHint?.trim() ||
      "Audit this document and extracted data using the appropriate post-closing audit prompt.";

    setMessages((previous) => [
      ...previous,
      { role: "user", content: requestText },
    ]);

    if (activeConversationId) {
      promoteConversationToTop(activeConversationId);
    }
    setLoading(true);

    const replacePending = (agentLabel: string, finalMsg: ChatMessage) => {
      setMessages((previous) => {
        const updated = [...previous];
        for (let i = updated.length - 1; i >= 0; i--) {
          if (
            updated[i].role === "assistant" &&
            updated[i].agent === agentLabel &&
            typeof updated[i].content === "string" &&
            updated[i].content.startsWith("⏳")
          ) {
            updated[i] = finalMsg;
            return updated;
          }
        }
        return [...updated, finalMsg];
      });
    };

    try {
      const history = messages.slice(-12).map((msg) => ({
        role: msg.role === "user" ? "user" : "assistant",
        content: msg.content,
      }));

      // Reuse already-extracted data (from React state OR PostgreSQL) — never re-extract unnecessarily!
      let knownExtractedFields = extractedFields;
      let knownLoanType: string | undefined = undefined;
      let knownTransactionType: string | undefined = undefined;

      try {
        const savedRes = await fetch(
          `/api/documents/${encodeURIComponent(documentId)}/extracted-data`,
          { method: "GET", cache: "no-store" }
        );
        if (savedRes.ok) {
          const savedJson = await savedRes.json();
          if (knownExtractedFields.length === 0 && Array.isArray(savedJson?.fields) && savedJson.fields.length > 0) {
            knownExtractedFields = savedJson.fields;
          }
          if (typeof savedJson?.loan_type === "string" && savedJson.loan_type.trim()) {
            knownLoanType = savedJson.loan_type.trim();
          } else if (typeof savedJson?.extraction_plan?.loan_type === "string" && savedJson.extraction_plan.loan_type.trim()) {
            knownLoanType = savedJson.extraction_plan.loan_type.trim();
          }
          if (typeof savedJson?.transaction_type === "string" && savedJson.transaction_type.trim()) {
            knownTransactionType = savedJson.transaction_type.trim();
          } else if (typeof savedJson?.extraction_plan?.transaction_type === "string" && savedJson.extraction_plan.transaction_type.trim()) {
            knownTransactionType = savedJson.extraction_plan.transaction_type.trim();
          }
        }
      } catch {
        // Proceed with in-memory extractedFields
      }

      const extractedPayload =
        knownExtractedFields.length > 0
          ? {
            extracted_fields: knownExtractedFields.map((f) => ({
              field_path: f.field_path,
              value: f.value,
              document_type: f.document_type || "OTHER",
              page: f.page || 1,
              source_text: f.source_text || "",
              confidence: f.confidence || 0.95,
            })),
          }
          : undefined;

      // Only run Data Extractor if this document genuinely has NO extracted data yet
      const needsFreshExtraction = knownExtractedFields.length === 0;

      // Step 1: Audit Orchestrator (reuses Orchestrator's extraction-plan loan_type when available)
      // + RAG Guideline Retrieval; only runs Data Extractor if nothing was extracted yet.
      setMessages((previous) => [
        ...previous,
        {
          role: "assistant",
          agent: "Orchestrator Agent",
          content: needsFreshExtraction
            ? "⏳ Orchestrator Agent — Running parallel Loan Classification + RAG Guideline Retrieval and Data Extraction..."
            : `⏳ Orchestrator Agent — Reusing extracted data (${knownExtractedFields.length} field(s))${knownLoanType ? ` & loan type (${knownLoanType})` : ""} and retrieving RAG guidelines...`,
        },
      ]);

      const branchARoutePromise = sendChatMessage(
        requestText,
        documentId,
        history,
        "audit_orchestrator",
        {
          ...(extractedPayload ? { extracted_data: extractedPayload } : {}),
          ...(knownLoanType ? { known_loan_type: knownLoanType } : {}),
          ...(knownTransactionType ? { known_transaction_type: knownTransactionType } : {}),
        },
        activeConversationId
      ) as Promise<ChatApiResponse>;

      const branchBExtractPromise: Promise<ChatApiResponse | null> =
        needsFreshExtraction
          ? (sendChatMessage(
            "Extract all critical mortgage values from the uploaded document.",
            documentId,
            history,
            "data_extractor",
            undefined,
            activeConversationId
          ) as Promise<ChatApiResponse>)
          : Promise.resolve(null);

      const [routeResponse, freshExtractionResponse] = await Promise.all([
        branchARoutePromise,
        branchBExtractPromise,
      ]);

      let convId = activeConversationId;
      const latestConvId =
        routeResponse.conversation_id ||
        freshExtractionResponse?.conversation_id ||
        null;
      if (latestConvId) {
        convId = latestConvId;
        if (convId !== activeConversationId) {
          setActiveConversationId(convId);
        }
        promoteConversationToTop(convId);
      }

      if (routeResponse.success === false) {
        throw new Error(
          typeof routeResponse.error === "string"
            ? routeResponse.error
            : "Orchestrator failed to classify loan type or select an audit prompt."
        );
      }

      const routeOutput = (routeResponse.agent_output || {}) as Record<string, unknown>;

      // Decision Gate 1: Loan Type Identified?
      if (
        routeOutput.loan_type_identified === false ||
        routeOutput.needs_manual_review === true
      ) {
        replacePending("Orchestrator Agent", {
          role: "assistant",
          agent: "Orchestrator Agent",
          content: JSON.stringify(
            {
              agent_name: "Orchestrator Agent",
              mode: "loan_clarification",
              clarification_message:
                typeof routeOutput.clarification_message === "string" &&
                  routeOutput.clarification_message.trim()
                  ? routeOutput.clarification_message
                  : "Unknown Loan Type: Please select the loan program below or flag for manual review before auditing.",
              detected_loan_type: routeOutput.detected_loan_type || "Unknown",
              reasoning: routeOutput.reasoning || "",
              file_name: currentDocument?.filename || routeResponse.file_name,
              status: "needs_clarification",
            },
            null,
            2
          ),
        });
        return;
      }

      replacePending("Orchestrator Agent", {
        role: "assistant",
        agent: routeResponse.agent_name || "Orchestrator Agent",
        content: getResponseContent(routeResponse),
      });

      // Resolve synchronized extracted payload (Branch B result if run, else current extractedFields)
      let syncedExtractedPayload = extractedPayload;
      let extractionWarningNote = "";

      if (freshExtractionResponse && freshExtractionResponse.success !== false) {
        const extOut = (freshExtractionResponse.agent_output || {}) as Record<string, unknown>;
        const extFields = Array.isArray(extOut.extracted_fields)
          ? (extOut.extracted_fields as Array<Record<string, unknown>>)
          : Array.isArray((freshExtractionResponse.extracted_fields as any)?.extracted_fields)
            ? ((freshExtractionResponse.extracted_fields as any).extracted_fields as Array<Record<string, unknown>>)
            : [];

        if (extFields.length > 0) {
          syncedExtractedPayload = {
            extracted_fields: extFields.map((f) => ({
              field_path: String(f.field_path || ""),
              value: f.value != null ? String(f.value) : "",
              document_type: String(f.document_type || "CD"),
              page: typeof f.page === "number" ? f.page : 1,
              source_text: String(f.source_text || ""),
              confidence: typeof f.confidence === "number" ? f.confidence : 0.9,
            })),
          };
        }

        const extVal = (extOut.extraction_validation || {}) as Record<string, unknown>;
        if (extVal.incomplete_fields || extVal.poor_ocr_detected) {
          extractionWarningNote = ` (${String(
            extVal.quality_message || "Incomplete fields / poor OCR flagged"
          )})`;
        }
      }

      const selectedPromptKey =
        typeof routeOutput.selected_prompt_key === "string"
          ? routeOutput.selected_prompt_key
          : undefined;
      const detectedLoanType =
        typeof routeOutput.detected_loan_type === "string"
          ? routeOutput.detected_loan_type
          : knownLoanType;
      const detectedTxType =
        typeof routeOutput.detected_transaction_type === "string"
          ? routeOutput.detected_transaction_type
          : knownTransactionType;
      const orchestratorReasoning =
        typeof routeOutput.reasoning === "string"
          ? routeOutput.reasoning
          : undefined;
      const ragContext =
        routeOutput.rag_context && typeof routeOutput.rag_context === "object"
          ? (routeOutput.rag_context as Record<string, unknown>)
          : undefined;
      const selectedChecklists = Array.isArray(routeOutput.selected_checklists)
        ? routeOutput.selected_checklists
        : [];
      const extractedFieldCount = Array.isArray(
        (syncedExtractedPayload as any)?.extracted_fields
      )
        ? (syncedExtractedPayload as any).extracted_fields.length
        : knownExtractedFields.length;

      // Human-in-the-Loop Gate: pause here and let user review/confirm
      // Loan Type, Auditing Prompt, RAG Guidelines, and Selected Checklists before auditing.
      setMessages((previous) => [
        ...previous,
        {
          role: "assistant",
          agent: "Orchestrator Agent",
          content: JSON.stringify(
            {
              agent_name: "Orchestrator Agent",
              mode: "audit_confirmation",
              confirmation_status: "pending",
              request_text: requestText,
              document_id: documentId,
              conversation_id: convId,
              extracted_data: syncedExtractedPayload,
              extracted_field_count: extractedFieldCount,
              extraction_warning_note: extractionWarningNote,
              selected_prompt_key: selectedPromptKey,
              prompt_label:
                typeof routeOutput.prompt_label === "string"
                  ? routeOutput.prompt_label
                  : "",
              prompt_text:
                typeof routeOutput.prompt_text === "string"
                  ? routeOutput.prompt_text
                  : "",
              columns: Array.isArray(routeOutput.columns)
                ? routeOutput.columns
                : [],
              detected_loan_type: detectedLoanType || "Conventional",
              detected_transaction_type: detectedTxType || "General",
              reused_extraction_plan_loan_type: Boolean(
                routeOutput.reused_extraction_plan_loan_type
              ),
              reasoning: orchestratorReasoning || "",
              rag_context: ragContext,
              selected_checklists: selectedChecklists,
              file_name: currentDocument?.filename || routeResponse.file_name,
              status: "awaiting_confirmation",
            },
            null,
            2
          ),
        },
      ]);
    } catch (error: unknown) {
      console.error("AUDIT WORKFLOW ERROR:", error);
      setMessages((previous) => [
        ...previous,
        {
          role: "assistant",
          agent: "Workflow Error",
          content: getErrorMessage(error),
        },
      ]);
    } finally {
      setLoading(false);
      void refreshConversations();
    }
  };

  const updateConfirmationStatus = (
    messageIndex: number,
    nextStatus: "confirmed" | "cancelled"
  ) => {
    setMessages((previous) => {
      const updated = [...previous];
      const target = updated[messageIndex];
      if (!target || typeof target.content !== "string") return previous;
      try {
        const parsed = JSON.parse(target.content);
        if (parsed && parsed.mode === "audit_confirmation") {
          updated[messageIndex] = {
            ...target,
            content: JSON.stringify(
              { ...parsed, confirmation_status: nextStatus },
              null,
              2
            ),
          };
        }
      } catch {
        // leave unchanged if non-JSON
      }
      return updated;
    });
  };

  const cancelAuditConfirmation = (messageIndex: number): void => {
    if (loading) return;
    updateConfirmationStatus(messageIndex, "cancelled");
  };

  const confirmAndRunAudit = async (
    messageIndex: number,
    pendingData: Record<string, unknown>,
    confirmed: {
      loan_type: string;
      transaction_type: string;
      selected_prompt_key: string;
      prompt_label?: string;
      prompt_text: string;
      selected_checklists: Array<Record<string, unknown>>;
      is_custom_prompt: boolean;
    }
  ): Promise<void> => {
    if (loading) return;

    const documentId = String(
      pendingData.document_id ||
        currentDocument?.document_id ||
        currentDocument?.id ||
        ""
    );
    if (!documentId) return;

    const convId =
      typeof pendingData.conversation_id === "string"
        ? pendingData.conversation_id
        : activeConversationId;
    const requestText =
      typeof pendingData.request_text === "string" && pendingData.request_text.trim()
        ? pendingData.request_text.trim()
        : "Audit this document using the confirmed loan type, auditing prompt, and checklists.";

    updateConfirmationStatus(messageIndex, "confirmed");
    setLoading(true);

    const replacePendingAuditor = (finalMsg: ChatMessage) => {
      setMessages((previous) => {
        const updated = [...previous];
        for (let i = updated.length - 1; i >= 0; i--) {
          if (
            updated[i].role === "assistant" &&
            updated[i].agent === "Auditor Agent" &&
            typeof updated[i].content === "string" &&
            updated[i].content.startsWith("⏳")
          ) {
            updated[i] = finalMsg;
            return updated;
          }
        }
        return [...updated, finalMsg];
      });
    };

    try {
      const history = messages.slice(-12).map((msg) => ({
        role: msg.role === "user" ? "user" : "assistant",
        content: msg.content,
      }));

      const syncedExtractedPayload =
        pendingData.extracted_data && typeof pendingData.extracted_data === "object"
          ? pendingData.extracted_data
          : extractedFields.length > 0
            ? {
                extracted_fields: extractedFields.map((f) => ({
                  field_path: f.field_path,
                  value: f.value,
                  document_type: f.document_type || "OTHER",
                  page: f.page || 1,
                  source_text: f.source_text || "",
                  confidence: f.confidence || 0.95,
                })),
              }
            : undefined;

      const ragContext =
        pendingData.rag_context && typeof pendingData.rag_context === "object"
          ? (pendingData.rag_context as Record<string, unknown>)
          : undefined;
      const orchestratorReasoning =
        typeof pendingData.reasoning === "string" ? pendingData.reasoning : undefined;

      setMessages((previous) => [
        ...previous,
        {
          role: "assistant",
          agent: "Auditor Agent",
          content: `⏳ Auditor Agent — Confirmed! Auditing as ${confirmed.loan_type} (${confirmed.transaction_type}) with "${confirmed.selected_prompt_key}" and ${confirmed.selected_checklists.length} selected checklist item(s)...`,
        },
      ]);

      const auditorResponse = (await sendChatMessage(
        requestText,
        documentId,
        history,
        "auditor",
        {
          ...(syncedExtractedPayload ? { extracted_data: syncedExtractedPayload } : {}),
          selected_prompt_key: confirmed.selected_prompt_key,
          ...(confirmed.prompt_text ? { audit_prompt_text: confirmed.prompt_text } : {}),
          ...(confirmed.is_custom_prompt ? { custom_audit_prompt: true } : {}),
          detected_loan_type: confirmed.loan_type,
          known_loan_type: confirmed.loan_type,
          detected_transaction_type: confirmed.transaction_type,
          known_transaction_type: confirmed.transaction_type,
          ...(orchestratorReasoning ? { orchestrator_reasoning: orchestratorReasoning } : {}),
          ...(ragContext ? { rag_context: ragContext } : {}),
          selected_checklists: confirmed.selected_checklists,
        },
        convId
      )) as ChatApiResponse;

      if (auditorResponse.conversation_id) {
        if (auditorResponse.conversation_id !== convId) {
          setActiveConversationId(auditorResponse.conversation_id);
        }
        promoteConversationToTop(auditorResponse.conversation_id);
      }

      if (auditorResponse.success === false) {
        throw new Error(
          typeof auditorResponse.error === "string"
            ? auditorResponse.error
            : "Auditor Agent failed to complete audit."
        );
      }

      const auditOutput = (auditorResponse.agent_output || {}) as Record<string, unknown>;
      setAuditResult({
        selected_prompt_key:
          typeof auditOutput.selected_prompt_key === "string"
            ? auditOutput.selected_prompt_key
            : confirmed.selected_prompt_key,
        selected_prompt_label:
          typeof auditOutput.selected_prompt_label === "string"
            ? auditOutput.selected_prompt_label
            : confirmed.prompt_label,
        loan_type:
          typeof auditOutput.loan_type === "string"
            ? auditOutput.loan_type
            : confirmed.loan_type,
        transaction_type:
          typeof auditOutput.transaction_type === "string"
            ? auditOutput.transaction_type
            : confirmed.transaction_type,
        orchestrator_reasoning:
          typeof auditOutput.orchestrator_reasoning === "string"
            ? auditOutput.orchestrator_reasoning
            : orchestratorReasoning,
        summary:
          typeof auditOutput.summary === "string"
            ? auditOutput.summary
            : undefined,
        loan_summary:
          auditOutput.loan_summary && typeof auditOutput.loan_summary === "object"
            ? (auditOutput.loan_summary as Record<string, string | null>)
            : undefined,
        overall_risk_level:
          typeof auditOutput.overall_risk_level === "string"
            ? auditOutput.overall_risk_level
            : undefined,
        overall_risk_score:
          typeof auditOutput.overall_risk_score === "number"
            ? auditOutput.overall_risk_score
            : undefined,
        overall_risk_label:
          typeof auditOutput.overall_risk_label === "string"
            ? auditOutput.overall_risk_label
            : undefined,
        risk_counts:
          auditOutput.risk_counts && typeof auditOutput.risk_counts === "object"
            ? (auditOutput.risk_counts as { low?: number; moderate?: number; high?: number })
            : undefined,
        columns: Array.isArray(auditOutput.columns)
          ? (auditOutput.columns as string[])
          : undefined,
        rows: Array.isArray(auditOutput.rows)
          ? (auditOutput.rows as Array<Record<string, unknown>>)
          : undefined,
        total_checks:
          typeof auditOutput.total_checks === "number"
            ? auditOutput.total_checks
            : undefined,
        passed:
          typeof auditOutput.passed === "number"
            ? auditOutput.passed
            : undefined,
        exceptions:
          typeof auditOutput.exceptions === "number"
            ? auditOutput.exceptions
            : undefined,
        missing_evidence:
          typeof auditOutput.missing_evidence === "number"
            ? auditOutput.missing_evidence
            : undefined,
        verdict:
          typeof auditOutput.verdict === "string"
            ? auditOutput.verdict
            : undefined,
        findings: Array.isArray(auditOutput.findings)
          ? (auditOutput.findings as any[])
          : undefined,
        download_url:
          auditorResponse.download_url ||
          (auditOutput.download_url as string) ||
          null,
        file_format:
          auditorResponse.download_format ||
          (auditOutput.file_format as string) ||
          "docx",
        export_filename: (auditOutput.export_filename as string) || null,
        available_downloads:
          auditorResponse.available_downloads ||
          (auditOutput.available_downloads as Record<string, string>) ||
          {},
      });

      replacePendingAuditor({
        role: "assistant",
        agent: auditorResponse.agent_name || "Auditor Agent",
        content: getResponseContent(auditorResponse),
      });

      try {
        await refreshExtractedData();
      } catch (refreshErr) {
        console.warn("Could not refresh extracted data:", refreshErr);
      }
    } catch (error: unknown) {
      console.error("AUDIT CONFIRMATION ERROR:", error);
      setMessages((previous) => [
        ...previous,
        {
          role: "assistant",
          agent: "Workflow Error",
          content: getErrorMessage(error),
        },
      ]);
    } finally {
      setLoading(false);
      void refreshConversations();
    }
  };

  return {
    messages,
    loading,
    sendMessage,
    runAuditWorkflow,
    confirmAndRunAudit,
    cancelAuditConfirmation,
  };
}
