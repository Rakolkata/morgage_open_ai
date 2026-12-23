import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function normalizeRisk(level?: unknown, score?: unknown): { risk_level: string; risk_score: number } {
  const rawLevel = typeof level === "string" ? level.trim().toLowerCase() : "";
  if (rawLevel === "high" || score === 3) {
    return { risk_level: "High", risk_score: 3 };
  }
  if (rawLevel === "low" || score === 1) {
    return { risk_level: "Low", risk_score: 1 };
  }
  return { risk_level: "Moderate", risk_score: 2 };
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const sheetName = searchParams.get("sheet_name")?.trim() || undefined;
    const riskLevel = searchParams.get("risk_level")?.trim() || undefined;

    const where: Record<string, string> = {};
    if (sheetName) where.sheet_name = sheetName;
    if (riskLevel) {
      where.risk_level =
        riskLevel.toLowerCase() === "high"
          ? "High"
          : riskLevel.toLowerCase() === "low"
            ? "Low"
            : "Moderate";
    }

    const [items, allCounts] = await Promise.all([
      prisma.pc_checklists.findMany({
        where,
        orderBy: [{ sheet_name: "asc" }, { item_no: "asc" }],
      }),
      prisma.pc_checklists.groupBy({
        by: ["risk_level"],
        _count: { id: true },
      }),
    ]);

    const riskCounts = { low: 0, moderate: 0, high: 0 };
    for (const row of allCounts) {
      const k = row.risk_level.toLowerCase();
      if (k === "low") riskCounts.low = row._count.id;
      else if (k === "high") riskCounts.high = row._count.id;
      else riskCounts.moderate = row._count.id;
    }

    return NextResponse.json({
      success: true,
      count: items.length,
      risk_counts: riskCounts,
      checklists: items.map((item) => ({
        id: item.id,
        sheet_name: item.sheet_name,
        item_no: item.item_no,
        section: item.section,
        checklist_item: item.checklist_item,
        risk_level: item.risk_level,
        risk_score: item.risk_score,
        defect_code: item.defect_code,
        keywords: Array.isArray(item.keywords) ? item.keywords : [],
        updated_at: item.updated_at ? item.updated_at.toISOString() : null,
      })),
    });
  } catch (error) {
    console.error("GET /api/checklists error:", error);
    return NextResponse.json(
      {
        success: false,
        checklists: [],
        error:
          error instanceof Error
            ? error.message
            : "Failed to load PC checklists from database.",
      },
      { status: 500 }
    );
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const body = await request.json();
    const id = typeof body?.id === "string" ? body.id.trim() : "";

    if (!id) {
      return NextResponse.json(
        { success: false, error: "Checklist item 'id' is required." },
        { status: 400 }
      );
    }

    const existing = await prisma.pc_checklists.findUnique({ where: { id } });
    if (!existing) {
      return NextResponse.json(
        { success: false, error: `Checklist item '${id}' not found.` },
        { status: 404 }
      );
    }

    const updateData: {
      risk_level?: string;
      risk_score?: number;
      defect_code?: string;
      checklist_item?: string;
      section?: string;
      updated_at: Date;
    } = {
      updated_at: new Date(),
    };

    if (body.risk_level !== undefined || body.risk_score !== undefined) {
      const normalized = normalizeRisk(body.risk_level, body.risk_score);
      updateData.risk_level = normalized.risk_level;
      updateData.risk_score = normalized.risk_score;
    }
    if (typeof body.defect_code === "string") {
      updateData.defect_code = body.defect_code.trim();
    }
    if (typeof body.checklist_item === "string" && body.checklist_item.trim()) {
      updateData.checklist_item = body.checklist_item.trim();
    }
    if (typeof body.section === "string") {
      updateData.section = body.section.trim();
    }

    const updated = await prisma.pc_checklists.update({
      where: { id },
      data: updateData,
    });

    return NextResponse.json({
      success: true,
      checklist: {
        id: updated.id,
        sheet_name: updated.sheet_name,
        item_no: updated.item_no,
        section: updated.section,
        checklist_item: updated.checklist_item,
        risk_level: updated.risk_level,
        risk_score: updated.risk_score,
        defect_code: updated.defect_code,
        keywords: Array.isArray(updated.keywords) ? updated.keywords : [],
        updated_at: updated.updated_at ? updated.updated_at.toISOString() : null,
      },
    });
  } catch (error) {
    console.error("PATCH /api/checklists error:", error);
    return NextResponse.json(
      {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Failed to update PC checklist item.",
      },
      { status: 500 }
    );
  }
}
