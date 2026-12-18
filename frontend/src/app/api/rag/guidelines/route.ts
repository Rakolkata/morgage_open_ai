import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { prisma } from "@/lib/prisma";
import {
  computeBackendEmbeddings,
  getQdrantStatus,
  retrieveAndRerankGuidelines,
  syncPostgresGuidelinesToQdrant,
  upsertChunksToQdrant,
} from "@/lib/ragService";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function chunkText(text: string, maxChars = 1200, overlap = 150): string[] {
  const clean = text.replace(/\r\n/g, "\n").trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];

  const chunks: string[] = [];
  let start = 0;
  while (start < clean.length) {
    const end = Math.min(clean.length, start + maxChars);
    chunks.push(clean.slice(start, end).trim());
    if (end >= clean.length) break;
    start = Math.max(0, end - overlap);
  }
  return chunks.filter(Boolean);
}

function stripHtmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const queryLoanType = searchParams.get("loan_type");
    const queryTxType = searchParams.get("transaction_type");
    const syncQdrant = searchParams.get("sync") === "true";

    if (syncQdrant) {
      const syncRes = await syncPostgresGuidelinesToQdrant();
      const qdrantStatus = await getQdrantStatus();
      return NextResponse.json({
        success: true,
        sync: syncRes,
        qdrant: qdrantStatus,
      });
    }

    if (queryLoanType || queryTxType) {
      const result = await retrieveAndRerankGuidelines({
        loanType: queryLoanType,
        transactionType: queryTxType,
      });
      return NextResponse.json({ success: true, ...result });
    }

    const [rows, qdrantStatus] = await Promise.all([
      prisma.rag_guidelines.findMany({
        orderBy: [{ loan_type: "asc" }, { id: "asc" }],
        select: {
          id: true,
          loan_type: true,
          transaction_type: true,
          source_title: true,
          source_url: true,
          section_ref: true,
          chunk_text: true,
          keywords: true,
          is_baseline: true,
          updated_at: true,
        },
      }),
      getQdrantStatus(),
    ]);

    return NextResponse.json({
      success: true,
      count: rows.length,
      qdrant: qdrantStatus,
      guidelines: rows,
    });
  } catch (error) {
    console.error("GET /api/rag/guidelines error:", error);
    return NextResponse.json(
      {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Failed to query RAG guidelines.",
      },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => null);
    const items = Array.isArray(body?.guidelines)
      ? body.guidelines
      : Array.isArray(body)
        ? body
        : body && typeof body === "object"
          ? [body]
          : [];

    if (items.length === 0) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Provide one or more guideline objects with loan_type, source_title, and chunk_text or source_url.",
        },
        { status: 400 }
      );
    }

    const insertedIds: string[] = [];
    const chunksForQdrant: Array<{
      id: string;
      loan_type: string;
      transaction_type: string;
      source_title: string;
      source_url: string | null;
      section_ref: string | null;
      chunk_text: string;
      keywords: string[];
      is_baseline: boolean;
      embedding?: number[] | null;
    }> = [];

    for (const item of items) {
      const loanType = String(item?.loan_type || "General / Universal Prompts").trim();
      const transactionType = String(item?.transaction_type || "General").trim();
      const sourceTitle = String(item?.source_title || "External US Guideline").trim();
      const sourceUrl =
        typeof item?.source_url === "string" && item.source_url.trim()
          ? item.source_url.trim()
          : null;
      const sectionRef =
        typeof item?.section_ref === "string" && item.section_ref.trim()
          ? item.section_ref.trim()
          : null;
      const keywords = Array.isArray(item?.keywords)
        ? item.keywords.map((k: unknown) => String(k).trim()).filter(Boolean)
        : [];
      const isBaseline = Boolean(item?.is_baseline);

      let rawText =
        typeof item?.chunk_text === "string" ? item.chunk_text.trim() : "";

      if (!rawText && sourceUrl && item?.fetch_url) {
        try {
          const fetched = await fetch(sourceUrl, {
            signal: AbortSignal.timeout(15000),
          });
          if (fetched.ok) {
            const contentType = fetched.headers.get("content-type") || "";
            const bodyText = await fetched.text();
            rawText = contentType.includes("html")
              ? stripHtmlToText(bodyText)
              : bodyText.trim();
          }
        } catch (fetchErr) {
          console.warn(`Could not fetch guideline URL ${sourceUrl}:`, fetchErr);
        }
      }

      if (!rawText && sourceUrl) {
        rawText = `${sourceTitle}${sectionRef ? ` (${sectionRef})` : ""}: Reference link ${sourceUrl} for ${loanType} (${transactionType}).`;
      }

      if (!rawText) continue;

      const chunks = chunkText(rawText);
      const embedResult = await computeBackendEmbeddings(
        chunks.map(
          (chunk) =>
            `${loanType} | ${transactionType} | ${sourceTitle} | ${sectionRef || ""}\n${chunk}`
        )
      );

      for (let i = 0; i < chunks.length; i++) {
        const baseId =
          typeof item?.id === "string" && item.id.trim()
            ? chunks.length === 1
              ? item.id.trim()
              : `${item.id.trim()}_c${i + 1}`
            : `rag_${randomUUID().slice(0, 12)}`;

        const embedding = embedResult?.embeddings?.[i] ?? null;

        await prisma.rag_guidelines.upsert({
          where: { id: baseId },
          create: {
            id: baseId,
            loan_type: loanType,
            transaction_type: transactionType,
            source_title: sourceTitle,
            source_url: sourceUrl,
            section_ref: sectionRef,
            chunk_text: chunks[i],
            keywords,
            embedding: embedding ?? undefined,
            is_baseline: isBaseline,
          },
          update: {
            loan_type: loanType,
            transaction_type: transactionType,
            source_title: sourceTitle,
            source_url: sourceUrl,
            section_ref: sectionRef,
            chunk_text: chunks[i],
            keywords,
            embedding: embedding ?? undefined,
            is_baseline: isBaseline,
            updated_at: new Date(),
          },
        });
        insertedIds.push(baseId);
        chunksForQdrant.push({
          id: baseId,
          loan_type: loanType,
          transaction_type: transactionType,
          source_title: sourceTitle,
          source_url: sourceUrl,
          section_ref: sectionRef,
          chunk_text: chunks[i],
          keywords,
          is_baseline: isBaseline,
          embedding,
        });
      }
    }

    const qdrantSync = await upsertChunksToQdrant(chunksForQdrant);

    return NextResponse.json(
      {
        success: true,
        ingested_count: insertedIds.length,
        qdrant_upserted: qdrantSync.upserted,
        ids: insertedIds,
      },
      { status: 201 }
    );
  } catch (error) {
    console.error("POST /api/rag/guidelines error:", error);
    return NextResponse.json(
      {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Failed to ingest RAG guidelines.",
      },
      { status: 500 }
    );
  }
}
