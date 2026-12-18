import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { randomUUID } from "crypto";
import fs from "fs/promises";
import path from "path";
import { getUploadDir } from "@/lib/paths";

export const runtime = "nodejs";

const uploadDir = getUploadDir();

function estimatePdfPageCount(buffer: Buffer): number {
  try {
    const text = buffer.toString("latin1");
    const matches = text.match(/\/Type\s*\/Page\b/g);
    if (matches && matches.length > 0) {
      return matches.length;
    }
  } catch {
    // fallback
  }
  return 1;
}

interface PdfValidationResult {
  valid: boolean;
  pageCount: number;
  readableChars: number;
  needsOcr: boolean;
  reason?: string;
}

async function validatePdfBuffer(buffer: Buffer): Promise<PdfValidationResult> {
  if (!buffer || buffer.length < 16) {
    return {
      valid: false,
      pageCount: 0,
      readableChars: 0,
      needsOcr: false,
      reason: "Uploaded PDF file is empty or too small.",
    };
  }

  const header = buffer.subarray(0, 5).toString("latin1");
  if (header !== "%PDF-") {
    return {
      valid: false,
      pageCount: 0,
      readableChars: 0,
      needsOcr: false,
      reason:
        "Corrupted or unsupported file: missing valid %PDF- signature. Please re-upload a valid PDF.",
    };
  }

  const latinText = buffer.toString("latin1");
  if (/\/Encrypt\b/.test(latinText) && !/\/Filter\b/.test(latinText)) {
    return {
      valid: false,
      pageCount: 0,
      readableChars: 0,
      needsOcr: false,
      reason:
        "Encrypted or password-protected PDF detected. Please upload an unlocked PDF.",
    };
  }

  try {
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const loadingTask = pdfjs.getDocument({
      data: new Uint8Array(buffer),
      useSystemFonts: true,
      disableFontFace: true,
      verbosity: 0,
    });
    const pdfDoc = await loadingTask.promise;
    const numPages = pdfDoc.numPages || 0;

    if (numPages <= 0) {
      await (pdfDoc as any).destroy?.();
      return {
        valid: false,
        pageCount: 0,
        readableChars: 0,
        needsOcr: false,
        reason: "PDF contains 0 readable pages. Please re-upload a valid document.",
      };
    }

    let readableChars = 0;
    const pagesToSample = Math.min(numPages, 5);
    for (let pageNum = 1; pageNum <= pagesToSample; pageNum++) {
      const page = await pdfDoc.getPage(pageNum);
      const textContent = await page.getTextContent();
      const pageText = textContent.items
        .map((item: any) => (typeof item?.str === "string" ? item.str : ""))
        .join(" ")
        .trim();
      readableChars += pageText.length;
    }

    await (pdfDoc as any).destroy?.();

    return {
      valid: true,
      pageCount: numPages,
      readableChars,
      needsOcr: readableChars < 40,
    };
  } catch (err: any) {
    const errName = String(err?.name || "");
    const errMsg = String(err?.message || "");

    if (
      errName === "PasswordException" ||
      /password/i.test(errMsg)
    ) {
      return {
        valid: false,
        pageCount: 0,
        readableChars: 0,
        needsOcr: false,
        reason:
          "Password-protected PDF cannot be read. Please upload an unlocked PDF.",
      };
    }

    if (
      errName === "InvalidPDFException" ||
      /invalid pdf|corrupt|startxref|xref/i.test(errMsg)
    ) {
      return {
        valid: false,
        pageCount: 0,
        readableChars: 0,
        needsOcr: false,
        reason:
          "Corrupted or malformed PDF structure detected. Please re-upload a valid PDF.",
      };
    }

    // Environment fallback (e.g., if workerless pdfjs fails to load in a restricted host)
    const hasStructure = /\/Type\s*\/Page\b|\/Root\b|%%EOF/i.test(latinText);
    if (!hasStructure) {
      return {
        valid: false,
        pageCount: 0,
        readableChars: 0,
        needsOcr: false,
        reason:
          "Unreadable or corrupted PDF file. Please verify the file and re-upload.",
      };
    }

    return {
      valid: true,
      pageCount: estimatePdfPageCount(buffer),
      readableChars: 0,
      needsOcr: true,
    };
  }
}

export async function POST(request: NextRequest) {
  let savedFilePath: string | null = null;

  try {
    const formData = await request.formData();
    const file = formData.get("file");
    const rawInstruction =
      formData.get("instruction") ||
      formData.get("msg") ||
      formData.get("message") ||
      "";
    const instruction =
      typeof rawInstruction === "string" ? rawInstruction.trim() : "";

    if (!(file instanceof File)) {
      return NextResponse.json(
        { success: false, error: "Please upload a valid PDF file." },
        { status: 400 }
      );
    }

    if (
      file.type !== "application/pdf" &&
      !file.name.toLowerCase().endsWith(".pdf")
    ) {
      return NextResponse.json(
        { success: false, error: "Only PDF files are allowed." },
        { status: 400 }
      );
    }

    if (file.size === 0) {
      return NextResponse.json(
        {
          success: false,
          error_code: "CORRUPTED_OR_UNSUPPORTED_FILE",
          retry_upload: true,
          error: "Uploaded PDF file is empty. Please re-upload a valid PDF.",
        },
        { status: 422 }
      );
    }

    if (file.size > 50 * 1024 * 1024) {
      return NextResponse.json(
        {
          success: false,
          error_code: "CORRUPTED_OR_UNSUPPORTED_FILE",
          retry_upload: true,
          error: "PDF size must not exceed 50 MB.",
        },
        { status: 400 }
      );
    }

    const fileBuffer = Buffer.from(await file.arrayBuffer());
    const validation = await validatePdfBuffer(fileBuffer);

    if (!validation.valid) {
      return NextResponse.json(
        {
          success: false,
          error_code: "CORRUPTED_OR_UNSUPPORTED_FILE",
          retry_upload: true,
          error:
            validation.reason ||
            "Corrupted or unsupported PDF file. Please re-upload a valid document.",
        },
        { status: 422 }
      );
    }

    // Ensure uploads directory exists
    await fs.mkdir(uploadDir, { recursive: true });

    const documentId = randomUUID();
    const sanitizedName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
    const storedFilename = `${Date.now()}_${sanitizedName}`;
    savedFilePath = path.join(uploadDir, storedFilename);

    await fs.writeFile(savedFilePath, fileBuffer);

    const pageCount = validation.pageCount || estimatePdfPageCount(fileBuffer);

    // Save document metadata, storage_path, and instruction to PostgreSQL via Prisma
    const savedDoc = await prisma.documents.create({
      data: {
        id: documentId,
        filename: file.name,
        storage_path: savedFilePath,
        instruction: instruction || null,
        page_count: pageCount,
        file_size: BigInt(file.size),
      },
    });

    return NextResponse.json(
      {
        success: true,
        message: "PDF saved to uploads folder and database successfully.",
        document_id: savedDoc.id,
        id: savedDoc.id,
        filename: savedDoc.filename,
        storage_path: savedDoc.storage_path,
        instruction: savedDoc.instruction,
        page_count: savedDoc.page_count,
        readable_chars: validation.readableChars,
        needs_ocr: validation.needsOcr,
        file_size: Number(savedDoc.file_size || file.size),
        document: {
          id: savedDoc.id,
          filename: savedDoc.filename,
          storage_path: savedDoc.storage_path,
          instruction: savedDoc.instruction,
          page_count: savedDoc.page_count,
          file_size: Number(savedDoc.file_size || file.size),
          created_at: savedDoc.created_at,
        },
      },
      { status: 201 }
    );
  } catch (error) {
    if (savedFilePath) {
      try {
        await fs.unlink(savedFilePath);
      } catch {
        // file cleanup
      }
    }

    console.error("Upload API error:", error);

    return NextResponse.json(
      {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Failed to upload PDF and save to database.",
      },
      { status: 500 }
    );
  }
}

export async function GET() {
  try {
    const docs = await prisma.documents.findMany({
      orderBy: { created_at: "desc" },
      take: 50,
    });

    const serialized = docs.map((doc: { file_size: any; }) => ({
      ...doc,
      file_size: doc.file_size ? Number(doc.file_size) : null,
    }));

    return NextResponse.json({ success: true, documents: serialized });
  } catch (error) {
    console.error("Get documents error:", error);
    return NextResponse.json(
      { success: false, error: "Failed to fetch documents." },
      { status: 500 }
    );
  }
}
