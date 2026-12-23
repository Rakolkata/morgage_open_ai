
"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";

import {
  getConversations,
  saveConversation,
  DEFAULT_SESSION_ID,
} from "../services/historyService";

// -----------------------------
// Types
// -----------------------------

export interface ChatMessage {
  role: "user" | "assistant" | "system" | string;
  content: string;
  agent?: string;
  [key: string]: unknown;
}

export interface DocumentData {
  id?: string;
  document_id?: string;
  filename?: string;
  page_count?: number;
  data?: {
    id?: string;
    document_id?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface ExtractedField {
  id: string;
  field_path: string;
  value: string;
  status: string;
  document_type?: string | null;
  page?: number | null;
  source_text?: string | null;
  confidence?: number | null;
}

export interface Conversation {
  id: string;
  title: string;
  messages: ChatMessage[];
  document: DocumentData | null;
  createdAt: string;
  updatedAt: string;
}

export interface AuditFinding {
  field_path: string;
  status: string;
  extracted_value?: string | null;
  document_value?: string | null;
  page?: number | string | null;
  explanation?: string | null;
}

export interface AuditResultData {
  selected_prompt_key?: string | null;
  selected_prompt_label?: string | null;
  loan_type?: string | null;
  transaction_type?: string | null;
  orchestrator_reasoning?: string | null;
  summary?: string | null;
  loan_summary?: Record<string, string | null> | null;
  overall_risk_level?: string | null;
  overall_risk_score?: number | null;
  overall_risk_label?: string | null;
  risk_counts?: { low?: number; moderate?: number; high?: number } | null;
  columns?: string[];
  rows?: Array<Record<string, unknown>>;
  total_checks?: number;
  passed?: number;
  exceptions?: number;
  missing_evidence?: number;
  verdict?: string;
  findings?: AuditFinding[];
  download_url?: string | null;
  file_format?: string | null;
  export_filename?: string | null;
  available_downloads?: Record<string, string> | null;
  updated_at?: string;
}

export interface AuditorPromptOption {
  id: string;
  prompt_key: string;
  category?: string;
  loan_type: string;
  transaction_type: string;
  prompt_label: string;
  columns?: string[];
  focus_summary?: string;
  prompt_text: string;
}

interface ChatContextType {
  messages: ChatMessage[];
  setMessages: React.Dispatch<React.SetStateAction<ChatMessage[]>>;
  addMessage: (message: ChatMessage) => void;

  currentDocument: DocumentData | null;
  setCurrentDocument: (document: DocumentData | null) => void;

  extractedFields: ExtractedField[];
  setExtractedFields: React.Dispatch<
    React.SetStateAction<ExtractedField[]>
  >;
  extractedDataLoading: boolean;
  extractedDataError: string | null;
  refreshExtractedData: () => Promise<void>;
  saveExtractedFields: (
    fields: ExtractedField[]
  ) => Promise<void>;

  auditResult: AuditResultData | null;
  setAuditResult: (result: AuditResultData | null) => void;

  selectedFile: File | null;
  setSelectedFile: (file: File | null) => void;

  selectedAgent: string;
  setSelectedAgent: (agent: string) => void;

  inputPrompt: string;
  setInputPrompt: (prompt: string) => void;

  selectedAuditPrompt: AuditorPromptOption | null;
  setSelectedAuditPrompt: (prompt: AuditorPromptOption | null) => void;

  auditorPrompts: AuditorPromptOption[];
  auditorPromptsLoading: boolean;
  refreshAuditorPrompts: () => Promise<void>;
  saveAuditorPromptToDb: (
    promptId: string,
    promptText: string
  ) => Promise<AuditorPromptOption>;
  saveModifiedPromptOnSend: boolean;
  setSaveModifiedPromptOnSend: (save: boolean) => void;

  loading: boolean;
  setLoading: React.Dispatch<React.SetStateAction<boolean>>;

  clearChat: () => void;

  conversations: Conversation[];
  activeConversationId: string | null;
  setActiveConversationId: React.Dispatch<React.SetStateAction<string | null>>;
  openConversation: (id: string) => void;
  promoteConversationToTop: (id: string) => void;
  refreshConversations: () => Promise<void>;
}

interface ChatProviderProps {
  children: ReactNode;
}

// -----------------------------
// Context
// -----------------------------

const ChatContext = createContext<ChatContextType | undefined>(
  undefined
);

// -----------------------------
// Normalize document IDs
// -----------------------------

function normalizeDocument(
  document: DocumentData | null | undefined
): DocumentData | null {
  if (!document) return null;

  const documentId =
    document.document_id ||
    document.id ||
    document.data?.document_id ||
    document.data?.id;

  if (!documentId) return document;

  return {
    ...document,
    id: String(documentId),
    document_id: String(documentId),
  };
}

function getDocumentId(
  document: DocumentData | null
): string | null {
  const normalized = normalizeDocument(document);

  return normalized?.document_id || normalized?.id || null;
}

// -----------------------------
// Provider
// -----------------------------

export function ChatProvider({
  children,
}: ChatProviderProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [currentDocument, setCurrentDocumentState] =
    useState<DocumentData | null>(null);

  const [extractedFields, setExtractedFields] =
    useState<ExtractedField[]>([]);
  const [extractedDataLoading, setExtractedDataLoading] =
    useState(false);
  const [extractedDataError, setExtractedDataError] =
    useState<string | null>(null);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [selectedAgent, setSelectedAgent] = useState<string>("orchestrator");
  const [inputPrompt, setInputPrompt] = useState<string>("");
  const [selectedAuditPrompt, setSelectedAuditPromptState] =
    useState<AuditorPromptOption | null>(null);
  const [auditorPrompts, setAuditorPrompts] = useState<AuditorPromptOption[]>(
    []
  );
  const [auditorPromptsLoading, setAuditorPromptsLoading] =
    useState<boolean>(true);
  const [saveModifiedPromptOnSend, setSaveModifiedPromptOnSend] =
    useState<boolean>(false);
  const [auditResult, setAuditResult] = useState<AuditResultData | null>(null);

  const setSelectedAuditPrompt = useCallback(
    (prompt: AuditorPromptOption | null) => {
      setSelectedAuditPromptState(prompt);
      setSaveModifiedPromptOnSend(false);
    },
    []
  );

  const [loading, setLoading] = useState<boolean>(false);

  const [conversations, setConversations] =
    useState<Conversation[]>([]);

  const [activeConversationId, setActiveConversationId] =
    useState<string | null>(null);

  const [historyLoaded, setHistoryLoaded] =
    useState<boolean>(false);

  // -----------------------------
  // Update current document
  // -----------------------------

  const updateCurrentDocument = (
    document: DocumentData | null
  ): void => {
    setCurrentDocumentState(normalizeDocument(document));
  };

  // -----------------------------
  // Load extracted data from PostgreSQL
  // -----------------------------

  const refreshExtractedData = useCallback(async () => {
    const documentId = getDocumentId(currentDocument);

    if (!documentId) {
      setExtractedFields([]);
      setExtractedDataError(null);
      return;
    }

    setExtractedDataLoading(true);
    setExtractedDataError(null);

    try {
      const response = await fetch(
        `/api/documents/${encodeURIComponent(documentId)}/extracted-data`,
        {
          method: "GET",
          cache: "no-store",
        }
      );

      const result = await response.json();

      if (!response.ok || !result.success) {
        throw new Error(
          result.error || "Failed to load extracted data"
        );
      }

      setExtractedFields(
        Array.isArray(result.fields) ? result.fields : []
      );

      if (result.audit_result) {
        setAuditResult({
          ...result.audit_result,
          download_url: result.download_url || result.audit_result.download_url || null,
          file_format: result.download_format || result.audit_result.file_format || "docx",
          available_downloads: result.available_downloads || result.audit_result.available_downloads || {},
        });
      } else {
        setAuditResult(null);
      }
    } catch (error) {
      console.error("LOAD EXTRACTED DATA ERROR:", error);

      setExtractedDataError(
        error instanceof Error
          ? error.message
          : "Unable to load extracted data"
      );
    } finally {
      setExtractedDataLoading(false);
    }
  }, [currentDocument]);

  // Load saved data whenever the selected document changes.
  useEffect(() => {
    if (!getDocumentId(currentDocument)) {
      setExtractedFields([]);
      setExtractedDataError(null);
      return;
    }

    void refreshExtractedData();
  }, [currentDocument, refreshExtractedData]);

  // -----------------------------
  // Save edited fields to PostgreSQL
  // -----------------------------

  const saveExtractedFields = async (
    fields: ExtractedField[]
  ): Promise<void> => {
    const documentId = getDocumentId(currentDocument);

    if (!documentId) {
      throw new Error("Please select a document first.");
    }

    const response = await fetch(
      `/api/documents/${encodeURIComponent(documentId)}/extracted-data`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ fields }),
      }
    );

    const result = await response.json();

    if (!response.ok || !result.success) {
      throw new Error(
        result.error || "Failed to save extracted data"
      );
    }

    setExtractedFields(
      Array.isArray(result.fields) ? result.fields : fields
    );

    setExtractedDataError(null);
  };

  // -----------------------------
  // Load saved conversations from database
  // -----------------------------

  const refreshConversations = useCallback(async (): Promise<void> => {
    try {
      const dbConversations = await getConversations(DEFAULT_SESSION_ID);

      const normalizedConversations: Conversation[] =
        dbConversations.map(
          (conversation: any) => ({
            ...conversation,
            document: normalizeDocument(
              conversation.document
            ),
            messages: conversation.messages || [],
          })
        );

      setConversations(normalizedConversations);
    } catch (error) {
      console.error("Failed to refresh chat history from database:", error);
    }
  }, []);

  const refreshAuditorPrompts = useCallback(async (): Promise<void> => {
    setAuditorPromptsLoading(true);
    try {
      const res = await fetch("/api/prompts", { cache: "no-store" });
      const data = await res.json();
      if (data.success && Array.isArray(data.prompts)) {
        setAuditorPrompts(data.prompts);
      }
    } catch (error) {
      console.error("Failed to load auditor prompts from database:", error);
    } finally {
      setAuditorPromptsLoading(false);
    }
  }, []);

  const saveAuditorPromptToDb = useCallback(
    async (
      promptId: string,
      promptText: string
    ): Promise<AuditorPromptOption> => {
      const res = await fetch(
        `/api/prompts/${encodeURIComponent(promptId)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt_text: promptText }),
        }
      );

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success || !data?.prompt) {
        throw new Error(
          data?.error || "Failed to update prompt in database."
        );
      }

      const updated: AuditorPromptOption = data.prompt;
      setAuditorPrompts((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item))
      );
      setSelectedAuditPromptState((prev) =>
        prev && prev.id === updated.id ? updated : prev
      );
      return updated;
    },
    []
  );

  useEffect(() => {
    void refreshAuditorPrompts();
  }, [refreshAuditorPrompts]);

  useEffect(() => {
    let isMounted = true;

    async function loadInitialConversations() {
      try {
        const dbConversations = await getConversations(DEFAULT_SESSION_ID);

        if (!isMounted) return;

        const normalizedConversations: Conversation[] =
          dbConversations.map(
            (conversation: any) => ({
              ...conversation,
              document: normalizeDocument(
                conversation.document
              ),
              messages: conversation.messages || [],
            })
          );

        setConversations(normalizedConversations);

        if (normalizedConversations.length > 0) {
          const latest = normalizedConversations[0];

          setActiveConversationId(latest.id);
          setMessages(latest.messages || []);

          setCurrentDocumentState(
            normalizeDocument(latest.document)
          );
        }
      } catch (error) {
        console.error("Failed to load chat history from database:", error);
      } finally {
        if (isMounted) {
          setHistoryLoaded(true);
        }
      }
    }

    void loadInitialConversations();

    return () => {
      isMounted = false;
    };
  }, []);

  // -----------------------------
  // Sync active conversation state in memory (in-place, preserving list order)
  // -----------------------------

  useEffect(() => {
    if (!historyLoaded || messages.length === 0 || !activeConversationId) {
      return;
    }

    const firstUserMessage = messages.find(
      (message) => message.role === "user"
    );

    const normalizedDocument =
      normalizeDocument(currentDocument);

    setConversations((previous) => {
      const index = previous.findIndex(
        (c) => c.id === activeConversationId
      );
      if (index === -1) return previous;

      const existing = previous[index];

      const title = firstUserMessage
        ? firstUserMessage.content.slice(0, 55)
        : existing.title ||
          (currentDocument?.filename
            ? String(currentDocument.filename)
            : "Mortgage Conversation");

      const updated: Conversation = {
        id: activeConversationId,
        title,
        messages,
        document: normalizedDocument,
        createdAt: existing.createdAt || new Date().toISOString(),
        updatedAt: existing.updatedAt || new Date().toISOString(),
      };

      const next = [...previous];
      next[index] = updated;
      return next;
    });
  }, [
    messages,
    currentDocument,
    activeConversationId,
    historyLoaded,
  ]);

  // -----------------------------
  // Add message
  // -----------------------------

  const addMessage = (message: ChatMessage): void => {
    setMessages((previous) => [...previous, message]);
  };

  // -----------------------------
  // Clear chat
  // -----------------------------

  const clearChat = (): void => {
    setMessages([]);
    setCurrentDocumentState(null);
    setExtractedFields([]);
    setExtractedDataError(null);
    setAuditResult(null);
    setSelectedFile(null);
    setInputPrompt("");
    setSelectedAuditPrompt(null);
    setSaveModifiedPromptOnSend(false);
    setActiveConversationId(null);
    setLoading(false);
  };

  // -----------------------------
  // Open conversation
  // -----------------------------

  const openConversation = (id: string): void => {
    const conversation = conversations.find(
      (item) => item.id === id
    );

    if (!conversation) return;

    setLoading(false);
    setAuditResult(null);
    setActiveConversationId(conversation.id);
    setMessages(conversation.messages || []);

    setCurrentDocumentState(
      normalizeDocument(conversation.document)
    );
  };

  // -----------------------------
  // Promote conversation to top (when user chats in it)
  // -----------------------------

  const promoteConversationToTop = useCallback((id: string): void => {
    if (!id) return;

    setConversations((previous) => {
      const target = previous.find((item) => item.id === id);
      if (!target) return previous;

      const updated: Conversation = {
        ...target,
        updatedAt: new Date().toISOString(),
      };

      return [
        updated,
        ...previous.filter((item) => item.id !== id),
      ];
    });
  }, []);

  // -----------------------------
  // Context value
  // -----------------------------

  const contextValue: ChatContextType = {
    messages,
    setMessages,
    addMessage,

    currentDocument,
    setCurrentDocument: updateCurrentDocument,

    extractedFields,
    setExtractedFields,
    extractedDataLoading,
    extractedDataError,
    refreshExtractedData,
    saveExtractedFields,

    selectedFile,
    setSelectedFile,

    selectedAgent,
    setSelectedAgent,

    inputPrompt,
    setInputPrompt,

    selectedAuditPrompt,
    setSelectedAuditPrompt,

    auditorPrompts,
    auditorPromptsLoading,
    refreshAuditorPrompts,
    saveAuditorPromptToDb,
    saveModifiedPromptOnSend,
    setSaveModifiedPromptOnSend,

    loading,
    setLoading,

    clearChat,

    auditResult,
    setAuditResult,

    conversations,
    activeConversationId,
    setActiveConversationId,
    openConversation,
    promoteConversationToTop,
    refreshConversations,
  };

  return (
    <ChatContext.Provider value={contextValue}>
      {children}
    </ChatContext.Provider>
  );
}

// -----------------------------
// Custom Hook
// -----------------------------

export function useChatContext(): ChatContextType {
  const context = useContext(ChatContext);

  if (!context) {
    throw new Error(
      "useChatContext must be used inside ChatProvider"
    );
  }

  return context;
}
