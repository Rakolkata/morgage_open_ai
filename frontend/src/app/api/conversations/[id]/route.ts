import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    const conv = await prisma.conversations.findUnique({
      where: { id },
      include: {
        documents: true,
        chat_logs: {
          orderBy: {
            created_at: "asc",
          },
        },
      },
    });

    if (!conv) {
      return NextResponse.json(
        { success: false, error: "Conversation not found" },
        { status: 404 }
      );
    }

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
          content: log.response,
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

    return NextResponse.json({
      success: true,
      conversation: {
        id: conv.id,
        document_id: conv.document_id,
        session_id: conv.session_id,
        title,
        messages,
        document,
        createdAt: conv.created_at?.toISOString() || new Date().toISOString(),
        updatedAt: conv.updated_at?.toISOString() || new Date().toISOString(),
      },
    });
  } catch (error) {
    console.error("GET /api/conversations/[id] error:", error);
    return NextResponse.json(
      {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Failed to load conversation",
      },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    await prisma.conversations.delete({
      where: { id },
    });

    return NextResponse.json({
      success: true,
      message: `Conversation ${id} deleted`,
    });
  } catch (error) {
    console.error("DELETE /api/conversations/[id] error:", error);
    return NextResponse.json(
      {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Failed to delete conversation",
      },
      { status: 500 }
    );
  }
}
