import { NextRequest, NextResponse } from "next/server";
import fs from "fs/promises";
import path from "path";
import { getExportsDir } from "@/lib/paths";

export const runtime = "nodejs";

const FASTAPI_URL = (
  process.env.FASTAPI_URL || "http://127.0.0.1:8000"
).replace(/\/+$/, "");

interface RouteContext {
  params: Promise<{ filename: string }>;
}

const MIME_TYPES: Record<string, string> = {
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".json": "application/json",
  ".xml": "application/xml",
  ".csv": "text/csv; charset=utf-8",
};

export async function GET(
  _request: NextRequest,
  { params }: RouteContext
) {
  try {
    const { filename } = await params;
    const decodedName = decodeURIComponent(filename);
    const safeName = path.basename(decodedName);

    const exportsDir = getExportsDir();
    const localFilePath = path.join(exportsDir, safeName);

    // 1. Check if the export file exists directly in frontend/exports
    let fileBuffer: Buffer | null = null;
    let fileSize: number = 0;

    try {
      const stat = await fs.stat(localFilePath);
      if (stat.isFile()) {
        fileBuffer = await fs.readFile(localFilePath);
        fileSize = stat.size;
      }
    } catch {
      // Local file not found, fall back to FastAPI proxy
    }

    // 2. If not found locally, attempt to fetch from Python FastAPI and cache in frontend/exports
    if (!fileBuffer) {
      try {
        let fastApiUrl = `${FASTAPI_URL}/api/v1/download/${encodeURIComponent(safeName)}`;
        let response: Response;

        try {
          response = await fetch(fastApiUrl, {
            method: "GET",
            cache: "no-store",
          });
        } catch (fetchErr: any) {
          if (
            fastApiUrl.startsWith("https://") &&
            (fetchErr?.cause?.code === "ERR_SSL_WRONG_VERSION_NUMBER" ||
              String(fetchErr?.cause?.message || fetchErr?.message).includes("wrong version number"))
          ) {
            fastApiUrl = fastApiUrl.replace("https://", "http://");
            response = await fetch(fastApiUrl, {
              method: "GET",
              cache: "no-store",
            });
          } else {
            throw fetchErr;
          }
        }

        if (response.ok) {
          const arrayBuf = await response.arrayBuffer();
          fileBuffer = Buffer.from(arrayBuf);
          fileSize = fileBuffer.length;

          // Save copy to frontend/exports
          try {
            await fs.mkdir(exportsDir, { recursive: true });
            await fs.writeFile(localFilePath, fileBuffer);
          } catch (writeErr) {
            console.warn("Could not cache export file locally:", writeErr);
          }
        }
      } catch (proxyErr) {
        console.warn("Could not retrieve export from FastAPI fallback:", proxyErr);
      }
    }

    if (!fileBuffer) {
      return NextResponse.json(
        { success: false, error: `Export file '${safeName}' not found.` },
        { status: 404 }
      );
    }

    const ext = path.extname(safeName).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";

    const headers = new Headers();
    headers.set("Content-Type", contentType);
    headers.set(
      "Content-Disposition",
      `attachment; filename="${safeName}"`
    );
    headers.set("Content-Length", String(fileSize));
    headers.set("Cache-Control", "no-cache");

    return new Response(new Uint8Array(fileBuffer), {
      status: 200,
      headers,
    });
  } catch (error) {
    console.error("DOWNLOAD EXPORT ERROR:", error);
    return NextResponse.json(
      { error: "Failed to download requested export file." },
      { status: 500 }
    );
  }
}
