import { NextResponse } from "next/server";
import fs from "fs/promises";
import path from "path";

export const runtime = "nodejs";

const FASTAPI_URL = (
  process.env.FASTAPI_URL || "http://127.0.0.1:8000"
).replace(/\/+$/, "");

async function loadLocalPromptsJson() {
  const candidates = [
    path.resolve(process.cwd(), "..", "app", "data", "auditor_prompts.json"),
    path.resolve(process.cwd(), "app", "data", "auditor_prompts.json"),
  ];

  for (const filePath of candidates) {
    try {
      const raw = await fs.readFile(filePath, "utf-8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

export async function GET() {
  try {
    const localPrompts = await loadLocalPromptsJson();
    if (localPrompts) {
      return NextResponse.json({
        success: true,
        prompts: localPrompts,
      });
    }

    // Fallback to FastAPI backend if local path is unavailable
    const res = await fetch(`${FASTAPI_URL}/api/v1/prompts`, {
      cache: "no-store",
    });
    if (res.ok) {
      const data = await res.json();
      return NextResponse.json({
        success: true,
        prompts: Array.isArray(data.prompts) ? data.prompts : [],
      });
    }

    return NextResponse.json(
      { success: false, prompts: [], error: "Prompt library not found." },
      { status: 404 }
    );
  } catch (error) {
    console.error("GET /api/prompts error:", error);
    return NextResponse.json(
      {
        success: false,
        prompts: [],
        error:
          error instanceof Error
            ? error.message
            : "Failed to load auditor prompts",
      },
      { status: 500 }
    );
  }
}
