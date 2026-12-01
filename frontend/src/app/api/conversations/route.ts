import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";

const DEFAULT_SESSION_ID = "default-session";

function normalizeStoredResponse(
  rawResponse: string | null | undefined,
  conv: { id: string; document_id: string; documents?: { filename?: string } | null },
  agentName?: string
): string {
  if (!rawResponse || typeof rawResponse !== "string") {
    return rawResponse || "";
  }

  const trimmed = rawResponse.trim();
  // If it is already a valid JSON object, keep it as-is
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        return rawResponse;
      }
    } catch {
      // Not top-level JSON, proceed to extract embedded JSON/markdown
    }
  }

  // Check for embedded JSON block: ```json ... ``` or ```{ ... }```
  const jsonMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
  if (jsonMatch && jsonMatch[1]) {
    try {
      const innerJson = JSON.parse(jsonMatch[1].trim());
      if (innerJson && typeof innerJson === "object") {
        const isAudit =
          Boolean(innerJson.findings) ||
          typeof innerJson.total_checks === "number" ||
          agentName?.toLowerCase().includes("audit") ||
          trimmed.includes("Auditor Agent");

        const normalized = {
          success: true,
          answer: trimmed,
          agent_name:
            innerJson.agent_name ||
            agentName ||
            (isAudit ? "Auditor Agent" : "Data Extractor Agent"),
          agent_output: innerJson,
          model: innerJson.model || "llama3.2:latest",
          file_name: innerJson.file_name || conv.documents?.filename || null,
          status: innerJson.status || "success",
          download_url: innerJson.download_url || null,
          download_format:
            innerJson.file_format || innerJson.download_format || null,
          available_downloads: innerJson.available_downloads || {},
          document_id: conv.document_id,
          conversation_id: conv.id,
          selected_agent: isAudit ? "auditor" : "data_extractor",
          ...innerJson,
        };

        return JSON.stringify(normalized, null, 2);
      }
    } catch {
      // Fallback
    }
  }

  return rawResponse;
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const sessionId = searchParams.get("session_id") || DEFAULT_SESSION_ID;

    const dbConversations = await prisma.conversations.findMany({
      where: {
        session_id: sessionId,
      },
      include: {
        documents: true,
        chat_logs: {
          orderBy: {
            created_at: "asc",
          },
        },
      },
      orderBy: {
        updated_at: "desc",
      },
    });

    const conversations = dbConversations.map((conv) => {
      const messages: Array<{
        role: string;
        content: string;
        agent?: string;
        timestamp?: string;
      }> = [];

      for (const log of conv.chat_logs) {
        if (log.message) {
          messages.push({
            role: "user",
            content: log.message,
            agent: log.agent,
            timestamp: log.created_at?.toISOString(),
          });
        }
        if (log.response) {
          messages.push({
            role: "assistant",
            content: normalizeStoredResponse(log.response, conv, log.agent),
            agent: log.agent,
            timestamp: log.created_at?.toISOString(),
          });
        }
      }

      const firstUserMessage = messages.find((m) => m.role === "user");
      const title = firstUserMessage?.content
        ? firstUserMessage.content.slice(0, 55)
        : conv.documents?.filename || "Mortgage Conversation";

      const document = conv.documents
        ? {
            id: conv.documents.id,
            document_id: conv.documents.id,
            filename: conv.documents.filename,
            storage_path: conv.documents.storage_path,
            instruction: conv.documents.instruction || undefined,
            page_count: conv.documents.page_count ?? undefined,
            file_size: conv.documents.file_size
              ? Number(conv.documents.file_size)
              : undefined,
            extracted_data: conv.documents.extracted_data ?? undefined,
          }
        : null;

      return {
        id: conv.id,
        document_id: conv.document_id,
        session_id: conv.session_id,
        title,
        messages,
        document,
        createdAt: conv.created_at?.toISOString() || new Date().toISOString(),
        updatedAt: conv.updated_at?.toISOString() || new Date().toISOString(),
      };
    });

    return NextResponse.json({
      success: true,
      conversations,
    });
  } catch (error) {
    console.error("GET /api/conversations error:", error);
    return NextResponse.json(
      {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Failed to load conversations from database",
      },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const documentId = body.document_id;
    const sessionId = body.session_id || DEFAULT_SESSION_ID;
    const convId = body.id || undefined;

    if (!documentId) {
      return NextResponse.json(
        { success: false, error: "document_id is required" },
        { status: 400 }
      );
    }

    // Check if document exists
    const doc = await prisma.documents.findUnique({
      where: { id: documentId },
    });

    if (!doc) {
      return NextResponse.json(
        { success: false, error: "Document not found" },
        { status: 404 }
      );
    }

    // Check if conversation already exists if ID provided
    if (convId) {
      const existing = await prisma.conversations.findUnique({
        where: { id: convId },
        include: { documents: true, chat_logs: true },
      });
      if (existing) {
        return NextResponse.json({
          success: true,
          conversation: {
            id: existing.id,
            document_id: existing.document_id,
            session_id: existing.session_id,
            createdAt: existing.created_at?.toISOString(),
            updatedAt: existing.updated_at?.toISOString(),
          },
        });
      }
    }

    const newConv = await prisma.conversations.create({
      data: {
        id: convId,
        document_id: documentId,
        session_id: sessionId,
      },
      include: {
        documents: true,
      },
    });

    return NextResponse.json({
      success: true,
      conversation: {
        id: newConv.id,
        document_id: newConv.document_id,
        session_id: newConv.session_id,
        document: {
          id: newConv.documents.id,
          document_id: newConv.documents.id,
          filename: newConv.documents.filename,
          page_count: newConv.documents.page_count ?? undefined,
        },
        messages: [],
        createdAt: newConv.created_at?.toISOString(),
        updatedAt: newConv.updated_at?.toISOString(),
      },
    });
  } catch (error) {
    console.error("POST /api/conversations error:", error);
    return NextResponse.json(
      {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Failed to create conversation",
      },
      { status: 500 }
    );
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const sessionId = searchParams.get("session_id") || DEFAULT_SESSION_ID;

    await prisma.conversations.deleteMany({
      where: {
        session_id: sessionId,
      },
    });

    return NextResponse.json({
      success: true,
      message: `All conversations for session ${sessionId} deleted`,
    });
  } catch (error) {
    console.error("DELETE /api/conversations error:", error);
    return NextResponse.json(
      {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Failed to delete conversations",
      },
      { status: 500 }
    );
  }
}
