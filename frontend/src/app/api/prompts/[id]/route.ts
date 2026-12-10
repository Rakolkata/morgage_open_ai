import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEFAULT_COLUMNS = [
  "Audit Area",
  "Document Checked",
  "Issue Found",
  "Guideline Referenced",
  "Exact Quote/Data Point",
];

function extractColumnsFromPrompt(
  promptText: string,
  fallback: string[]
): string[] {
  const matches = [
    ...promptText.matchAll(/Columns(?:\s+MUST\s+BE[^:]*)?:\s*(.+)/gi),
  ];
  let candidateLine =
    matches.length > 0 ? matches[matches.length - 1][1] || "" : "";

  if (!candidateLine) {
    const lines = promptText.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (lines[i].includes("|")) {
        candidateLine = lines[i];
        break;
      }
    }
  }

  if (candidateLine.includes("|")) {
    const cleaned = candidateLine
      .split("|")
      .map((part) =>
        part
          .replace(/^\s*\d+\.\s*/, "")
          .trim()
          .replace(/\.+$/, "")
          .trim()
      )
      .filter(Boolean);

    if (cleaned.length >= 2) {
      return cleaned;
    }
  }

  return fallback.length > 0 ? fallback : DEFAULT_COLUMNS;
}

function extractFocusSummaryFromPrompt(
  promptText: string,
  fallback: string
): string {
  const phaseMatches = promptText.match(/Phase\s+\d+\s*:\s*[^\n:]+/gi);
  if (phaseMatches && phaseMatches.length > 0) {
    return phaseMatches
      .map((p) => p.trim().replace(/:+$/, "").trim())
      .join("; ");
  }
  const singleLine = promptText.replace(/\s+/g, " ").trim();
  if (singleLine) {
    return singleLine.slice(0, 220);
  }
  return fallback;
}

async function handleUpdatePrompt(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const decodedId = decodeURIComponent(id || "").trim();

    if (!decodedId) {
      return NextResponse.json(
        { success: false, error: "Prompt identifier is required." },
        { status: 400 }
      );
    }

    const body = await request.json().catch(() => null);
    const promptText =
      typeof body?.prompt_text === "string" ? body.prompt_text.trim() : "";

    if (!promptText) {
      return NextResponse.json(
        { success: false, error: "prompt_text is required." },
        { status: 400 }
      );
    }

    const existing = await prisma.auditor_prompts.findFirst({
      where: {
        OR: [
          { id: decodedId },
          { prompt_key: decodedId },
          { prompt_id: decodedId },
        ],
      },
    });

    if (!existing) {
      return NextResponse.json(
        { success: false, error: "Auditor prompt not found in database." },
        { status: 404 }
      );
    }

    const existingCols = Array.isArray(existing.columns)
      ? existing.columns.map((c) => String(c))
      : DEFAULT_COLUMNS;

    const nextColumns =
      Array.isArray(body?.columns) && body.columns.length >= 2
        ? body.columns.map((c: unknown) => String(c).trim()).filter(Boolean)
        : extractColumnsFromPrompt(promptText, existingCols);

    const nextFocusSummary =
      typeof body?.focus_summary === "string" && body.focus_summary.trim()
        ? body.focus_summary.trim()
        : extractFocusSummaryFromPrompt(promptText, existing.focus_summary);

    const updated = await prisma.auditor_prompts.update({
      where: { id: existing.id },
      data: {
        prompt_text: promptText,
        columns: nextColumns,
        focus_summary: nextFocusSummary,
        updated_at: new Date(),
      },
    });

    return NextResponse.json({
      success: true,
      prompt: {
        id: updated.id,
        prompt_id: updated.prompt_id,
        prompt_key: updated.prompt_key,
        category: updated.category,
        loan_type: updated.loan_type,
        transaction_type: updated.transaction_type,
        prompt_label: updated.prompt_label,
        columns: Array.isArray(updated.columns) ? updated.columns : nextColumns,
        focus_summary: updated.focus_summary,
        prompt_text: updated.prompt_text,
        updated_at: updated.updated_at ? updated.updated_at.toISOString() : null,
      },
    });
  } catch (error) {
    console.error("PATCH /api/prompts/[id] error:", error);
    return NextResponse.json(
      {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Failed to update auditor prompt in database.",
      },
      { status: 500 }
    );
  }
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  return handleUpdatePrompt(request, context);
}

export async function PUT(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  return handleUpdatePrompt(request, context);
}
