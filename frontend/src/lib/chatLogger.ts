import { prisma } from "@/lib/prisma";

export interface LogChatParams {
  documentId: string;
  conversationId?: string | null;
  sessionId?: string;
  agent: string;
  message: string;
  response: string;
}

export interface LogChatResult {
  conversationId: string | null;
}

const DEFAULT_SESSION_ID = "default-session";

/**
 * Persists chat and agent execution interactions directly into the PostgreSQL database.
 * Ensures a valid conversation record exists for the given document and session.
 */
export async function logChatInteraction({
  documentId,
  conversationId,
  sessionId,
  agent,
  message,
  response,
}: LogChatParams): Promise<LogChatResult> {
  try {
    let validConvId: string | null = null;
    const targetSessionId = sessionId || DEFAULT_SESSION_ID;

    const isValidUuid =
      typeof conversationId === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        conversationId
      );

    if (isValidUuid && conversationId) {
      try {
        const existingConv = await prisma.conversations.findUnique({
          where: { id: conversationId },
        });

        if (existingConv) {
          validConvId = existingConv.id;
          await prisma.conversations.update({
            where: { id: validConvId },
            data: { updated_at: new Date() },
          });
        } else {
          // Verify document exists before linking conversation
          const doc = await prisma.documents.findUnique({
            where: { id: documentId },
          });

          if (doc) {
            const newConv = await prisma.conversations.create({
              data: {
                id: conversationId,
                document_id: documentId,
                session_id: targetSessionId,
              },
            });
            validConvId = newConv.id;
          }
        }
      } catch (convErr) {
        console.warn("Could not link specified conversation record, searching for session conversation:", convErr);
      }
    }

    // If conversation is not yet established, find or create one for (documentId, session_id)
    if (!validConvId) {
      try {
        const existingByDoc = await prisma.conversations.findFirst({
          where: {
            document_id: documentId,
            session_id: targetSessionId,
          },
          orderBy: {
            updated_at: "desc",
          },
        });

        if (existingByDoc) {
          validConvId = existingByDoc.id;
          await prisma.conversations.update({
            where: { id: validConvId },
            data: { updated_at: new Date() },
          });
        } else {
          const doc = await prisma.documents.findUnique({
            where: { id: documentId },
          });

          if (doc) {
            const newConv = await prisma.conversations.create({
              data: {
                document_id: documentId,
                session_id: targetSessionId,
              },
            });
            validConvId = newConv.id;
          }
        }
      } catch (autoConvErr) {
        console.warn("Could not auto-create conversation record:", autoConvErr);
      }
    }

    await prisma.chat_logs.create({
      data: {
        conversation_id: validConvId,
        agent,
        message,
        response,
      },
    });

    console.log(
      `[Database] Chat interaction successfully saved (Agent: ${agent}, Conversation: ${validConvId || "none"})`
    );

    return { conversationId: validConvId };
  } catch (error) {
    console.error("Failed to persist chat log in PostgreSQL:", error);
    return { conversationId: null };
  }
}
