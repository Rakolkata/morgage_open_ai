import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const rows = await prisma.auditor_prompts.findMany({
      orderBy: { id: "asc" },
    });

    const prompts = rows.map((row) => ({
      id: row.id,
      prompt_id: row.prompt_id,
      prompt_key: row.prompt_key,
      category: row.category,
      loan_type: row.loan_type,
      transaction_type: row.transaction_type,
      prompt_label: row.prompt_label,
      columns: Array.isArray(row.columns) ? row.columns : [],
      focus_summary: row.focus_summary,
      prompt_text: row.prompt_text,
      updated_at: row.updated_at ? row.updated_at.toISOString() : null,
    }));

    return NextResponse.json({
      success: true,
      prompts,
    });
  } catch (error) {
    console.error("GET /api/prompts error:", error);
    return NextResponse.json(
      {
        success: false,
        prompts: [],
        error:
          error instanceof Error
            ? error.message
            : "Failed to load auditor prompts from database.",
      },
      { status: 500 }
    );
  }
}
