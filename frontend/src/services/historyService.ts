// src/services/historyService.ts

export interface HistoryMessage {
  role: string;
  content: string;
  agent?: string;
  timestamp?: string;
  [key: string]: unknown;
}

export interface HistoryConversation {
  id: string;
  title: string;
  messages: HistoryMessage[];
  document: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
  session_id?: string;
  document_id?: string;
}

export const DEFAULT_SESSION_ID = "default-session";

/**
 * Retrieve conversations from the PostgreSQL database for the shared session.
 * Replaces localStorage so that all browsers see the same shared chat state.
 */
export async function getConversations(
  sessionId: string = DEFAULT_SESSION_ID
): Promise<HistoryConversation[]> {
  try {
    const response = await fetch(
      `/api/conversations?session_id=${encodeURIComponent(sessionId)}`,
      {
        method: "GET",
        cache: "no-store",
      }
    );

    if (!response.ok) {
      console.error(
        `Failed to fetch conversations from database (Status ${response.status})`
      );
      return [];
    }

    const data = await response.json();

    if (data.success && Array.isArray(data.conversations)) {
      return data.conversations;
    }

    return [];
  } catch (error) {
    console.error("Error retrieving conversations from database:", error);
    return [];
  }
}

/**
 * Persist or register conversation in database.
 */
export async function saveConversation(
  conversation: HistoryConversation,
  sessionId: string = DEFAULT_SESSION_ID
): Promise<void> {
  try {
    const docId =
      (conversation.document?.id as string) ||
      (conversation.document?.document_id as string) ||
      conversation.document_id;

    if (!docId) {
      return;
    }

    await fetch("/api/conversations", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        id: conversation.id,
        document_id: docId,
        session_id: sessionId,
      }),
    });
  } catch (error) {
    console.error("Error saving conversation in database:", error);
  }
}

/**
 * Delete a specific conversation by ID from database.
 */
export async function deleteConversation(id: string): Promise<void> {
  try {
    await fetch(`/api/conversations/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  } catch (error) {
    console.error("Error deleting conversation from database:", error);
  }
}

/**
 * Delete all conversations for the session from database.
 */
export async function clearConversationHistory(
  sessionId: string = DEFAULT_SESSION_ID
): Promise<void> {
  try {
    await fetch(
      `/api/conversations?session_id=${encodeURIComponent(sessionId)}`,
      {
        method: "DELETE",
      }
    );
  } catch (error) {
    console.error("Error clearing conversation history in database:", error);
  }
}
