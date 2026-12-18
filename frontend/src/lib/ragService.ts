import { createHash } from "crypto";
import { prisma } from "@/lib/prisma";

export interface RagGuidelineChunk {
  id: string;
  loan_type: string;
  transaction_type: string;
  source_title: string;
  source_url: string | null;
  section_ref: string | null;
  chunk_text: string;
  keywords: string[];
  is_baseline: boolean;
  score: number;
}

export interface RagRetrievalResult {
  query: string;
  vector_backend: "qdrant" | "postgres_hybrid";
  qdrant_collection?: string;
  embedding_model?: string;
  rag_status: "GROUNDED" | "LOW_CONFIDENCE_FALLBACK";
  guidelines_retrieved: boolean;
  confidence: number;
  compliance_escalation: boolean;
  used_baseline_fallback: boolean;
  message: string;
  guidelines: RagGuidelineChunk[];
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "this", "that", "from", "into", "loan", "mortgage",
  "document", "file", "pdf", "audit", "check", "rules", "guidelines", "general",
  "post", "closing", "package", "us", "of", "in", "on", "to", "a", "an", "or",
]);

function getQdrantConfig() {
  const url = (process.env.QDRANT_URL || "").trim().replace(/\/+$/, "");
  const collection = (
    process.env.QDRANT_COLLECTION || "us_mortgage_guidelines"
  ).trim();
  const apiKey = (process.env.QDRANT_API_KEY || "").trim();
  return { url, collection, apiKey };
}

function getBackendFastApiUrl(): string {
  return (process.env.FASTAPI_URL || "http://127.0.0.1:8000")
    .trim()
    .replace(/\/+$/, "");
}

function qdrantHeaders(apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (apiKey) {
    headers["api-key"] = apiKey;
  }
  return headers;
}

/** Deterministic UUID from arbitrary string chunk ID (required by Qdrant point IDs). */
export function chunkIdToQdrantUuid(chunkId: string): string {
  const hex = createHash("sha256").update(chunkId).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function tokenize(text: string): string[] {
  return (text || "")
    .toLowerCase()
    .replace(/[^a-z0-9.%/-]+/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

function normalizeLoanFamily(loanType: string): string {
  const lt = (loanType || "").toLowerCase();
  if (/\bva\b|veteran|irrrl/.test(lt)) return "va";
  if (/\bfha\b|hud|streamline|hecm|203/.test(lt)) return "fha";
  if (/\busda\b|rural|3555|gus/.test(lt)) return "usda";
  if (/dscr|non-qm|nonqm|investment|business purpose/.test(lt)) return "nonqm";
  if (/heloc|open-end|revolving/.test(lt)) return "heloc";
  if (/second|subordinate|dpa|closed-end/.test(lt)) return "second_lien";
  if (/conventional|fannie|freddie|conforming/.test(lt)) return "conventional";
  return "unknown";
}

/**
 * Compute vector embeddings via the backend FastAPI endpoint (`/api/v1/embeddings`),
 * so both chat LLMs and embedding LLMs run strictly on the backend server (Ollama local / vLLM on Lambda).
 */
export async function computeBackendEmbeddings(
  texts: string[]
): Promise<{
  model: string;
  dimensions: number;
  embeddings: number[][];
} | null> {
  const cleanTexts = texts.map((t) => t.trim().slice(0, 6000)).filter(Boolean);
  if (cleanTexts.length === 0) return null;

  const fastApiUrl = getBackendFastApiUrl();
  const targetUrl = `${fastApiUrl}/api/v1/embeddings`;

  try {
    let res: Response;
    try {
      res = await fetch(targetUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: cleanTexts }),
        signal: AbortSignal.timeout(30000),
      });
    } catch (fetchErr: any) {
      if (
        targetUrl.startsWith("https://") &&
        (fetchErr?.cause?.code === "ERR_SSL_WRONG_VERSION_NUMBER" ||
          String(fetchErr?.cause?.message || fetchErr?.message).includes(
            "wrong version number"
          ))
      ) {
        res = await fetch(targetUrl.replace("https://", "http://"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ input: cleanTexts }),
          signal: AbortSignal.timeout(30000),
        });
      } else {
        throw fetchErr;
      }
    }

    if (!res.ok) return null;
    const data = await res.json();
    const embeddings = Array.isArray(data?.embeddings) ? data.embeddings : null;
    if (!embeddings || embeddings.length !== cleanTexts.length) {
      return null;
    }

    return {
      model: String(data?.model || "backend-embedding"),
      dimensions: Number(data?.dimensions || embeddings[0]?.length || 0),
      embeddings,
    };
  } catch {
    return null;
  }
}

export async function computeRemoteEmbedding(
  text: string
): Promise<{ vector: number[]; model: string } | null> {
  const res = await computeBackendEmbeddings([text]);
  if (!res || !Array.isArray(res.embeddings[0]) || res.embeddings[0].length === 0) {
    return null;
  }
  return { vector: res.embeddings[0], model: res.model };
}

export async function getQdrantStatus(): Promise<{
  configured: boolean;
  connected: boolean;
  url: string;
  collection: string;
  points_count: number | null;
  vector_size: number | null;
  embedding_endpoint: string;
}> {
  const { url, collection, apiKey } = getQdrantConfig();
  const embeddingEndpoint = `${getBackendFastApiUrl()}/api/v1/embeddings`;
  if (!url) {
    return {
      configured: false,
      connected: false,
      url: "",
      collection,
      points_count: null,
      vector_size: null,
      embedding_endpoint: embeddingEndpoint,
    };
  }

  try {
    const colRes = await fetch(
      `${url}/collections/${encodeURIComponent(collection)}`,
      {
        method: "GET",
        headers: qdrantHeaders(apiKey),
        signal: AbortSignal.timeout(4000),
      }
    );

    if (colRes.status === 404) {
      const healthRes = await fetch(`${url}/collections`, {
        method: "GET",
        headers: qdrantHeaders(apiKey),
        signal: AbortSignal.timeout(4000),
      });
      return {
        configured: true,
        connected: healthRes.ok,
        url,
        collection,
        points_count: 0,
        vector_size: null,
        embedding_endpoint: embeddingEndpoint,
      };
    }

    if (!colRes.ok) {
      return {
        configured: true,
        connected: false,
        url,
        collection,
        points_count: null,
        vector_size: null,
        embedding_endpoint: embeddingEndpoint,
      };
    }

    const colData = await colRes.json();
    const vecSize = colData?.result?.config?.params?.vectors?.size ?? null;
    const pointsCount = colData?.result?.points_count ?? 0;

    return {
      configured: true,
      connected: true,
      url,
      collection,
      points_count: pointsCount,
      vector_size: typeof vecSize === "number" ? vecSize : null,
      embedding_endpoint: embeddingEndpoint,
    };
  } catch {
    return {
      configured: true,
      connected: false,
      url,
      collection,
      points_count: null,
      vector_size: null,
      embedding_endpoint: embeddingEndpoint,
    };
  }
}

async function ensureQdrantCollection(
  vectorSize: number
): Promise<{ ok: boolean; recreated: boolean; pointsCount: number }> {
  const { url, collection, apiKey } = getQdrantConfig();
  if (!url) return { ok: false, recreated: false, pointsCount: 0 };

  try {
    const res = await fetch(
      `${url}/collections/${encodeURIComponent(collection)}`,
      {
        method: "GET",
        headers: qdrantHeaders(apiKey),
        signal: AbortSignal.timeout(5000),
      }
    );

    if (res.ok) {
      const data = await res.json();
      const existingSize = data?.result?.config?.params?.vectors?.size;
      const pointsCount = Number(data?.result?.points_count ?? 0);
      if (existingSize === vectorSize) {
        return { ok: true, recreated: false, pointsCount };
      }
      await fetch(`${url}/collections/${encodeURIComponent(collection)}`, {
        method: "DELETE",
        headers: qdrantHeaders(apiKey),
        signal: AbortSignal.timeout(5000),
      });
    } else if (res.status !== 404) {
      return { ok: false, recreated: false, pointsCount: 0 };
    }

    const createRes = await fetch(
      `${url}/collections/${encodeURIComponent(collection)}`,
      {
        method: "PUT",
        headers: qdrantHeaders(apiKey),
        body: JSON.stringify({
          vectors: {
            size: vectorSize,
            distance: "Cosine",
          },
        }),
        signal: AbortSignal.timeout(5000),
      }
    );

    return { ok: createRes.ok, recreated: true, pointsCount: 0 };
  } catch {
    return { ok: false, recreated: false, pointsCount: 0 };
  }
}

export async function upsertChunksToQdrant(
  chunks: Array<{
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
  }>
): Promise<{ ok: boolean; upserted: number; embedding_model?: string }> {
  const { url, collection, apiKey } = getQdrantConfig();
  if (!url || chunks.length === 0) return { ok: false, upserted: 0 };

  const missingIndexes: number[] = [];
  const textsToEmbed: string[] = [];
  chunks.forEach((chunk, idx) => {
    if (!Array.isArray(chunk.embedding) || chunk.embedding.length === 0) {
      missingIndexes.push(idx);
      textsToEmbed.push(
        `${chunk.loan_type} | ${chunk.transaction_type} | ${chunk.source_title} | ${chunk.section_ref || ""}\n${chunk.chunk_text}`
      );
    }
  });

  let usedModel = "backend-embedding";
  const resolvedVectors: Array<number[] | null> = chunks.map((c) =>
    Array.isArray(c.embedding) && c.embedding.length > 0 ? c.embedding : null
  );

  if (textsToEmbed.length > 0) {
    const batchRes = await computeBackendEmbeddings(textsToEmbed);
    if (!batchRes) return { ok: false, upserted: 0 };
    usedModel = batchRes.model;
    missingIndexes.forEach((chunkIdx, vecIdx) => {
      resolvedVectors[chunkIdx] = batchRes.embeddings[vecIdx] || null;
    });
  }

  const points: Array<{
    id: string;
    vector: number[];
    payload: Record<string, unknown>;
  }> = [];

  chunks.forEach((chunk, idx) => {
    const vector = resolvedVectors[idx];
    if (!vector || vector.length === 0) return;

    points.push({
      id: chunkIdToQdrantUuid(chunk.id),
      vector,
      payload: {
        chunk_id: chunk.id,
        loan_type: chunk.loan_type,
        loan_family: normalizeLoanFamily(
          `${chunk.loan_type} ${chunk.transaction_type}`
        ),
        transaction_type: chunk.transaction_type,
        source_title: chunk.source_title,
        source_url: chunk.source_url,
        section_ref: chunk.section_ref,
        chunk_text: chunk.chunk_text,
        keywords: chunk.keywords,
        is_baseline: chunk.is_baseline,
        embedding_model: usedModel,
      },
    });
  });

  if (points.length === 0) return { ok: false, upserted: 0 };

  const colState = await ensureQdrantCollection(points[0].vector.length);
  if (!colState.ok) return { ok: false, upserted: 0 };

  try {
    const upsertRes = await fetch(
      `${url}/collections/${encodeURIComponent(collection)}/points?wait=true`,
      {
        method: "PUT",
        headers: qdrantHeaders(apiKey),
        body: JSON.stringify({ points }),
        signal: AbortSignal.timeout(15000),
      }
    );
    return {
      ok: upsertRes.ok,
      upserted: upsertRes.ok ? points.length : 0,
      embedding_model: usedModel,
    };
  } catch {
    return { ok: false, upserted: 0 };
  }
}

/**
 * Ensure every rag_guidelines row in aaPanel/cPanel PostgreSQL is indexed in Qdrant
 * using embeddings requested from the backend FastAPI `/api/v1/embeddings` endpoint.
 */
export async function syncPostgresGuidelinesToQdrant(
  expectedVectorSize?: number
): Promise<{ ok: boolean; synced: number; embedding_model?: string }> {
  const { url } = getQdrantConfig();
  if (!url) return { ok: false, synced: 0 };

  const dbRows = await prisma.rag_guidelines.findMany({
    orderBy: { id: "asc" },
  });
  if (dbRows.length === 0) return { ok: true, synced: 0 };

  if (typeof expectedVectorSize === "number" && expectedVectorSize > 0) {
    const colState = await ensureQdrantCollection(expectedVectorSize);
    if (!colState.ok) return { ok: false, synced: 0 };
    if (!colState.recreated && colState.pointsCount >= dbRows.length) {
      return { ok: true, synced: 0 };
    }
  }

  const normalized = dbRows.map((row) => ({
    id: row.id,
    loan_type: row.loan_type,
    transaction_type: row.transaction_type,
    source_title: row.source_title,
    source_url: row.source_url ?? null,
    section_ref: row.section_ref ?? null,
    chunk_text: row.chunk_text,
    keywords: Array.isArray(row.keywords)
      ? row.keywords.map((k) => String(k))
      : [],
    is_baseline: row.is_baseline,
    embedding: null as number[] | null,
  }));

  const res = await upsertChunksToQdrant(normalized);
  return {
    ok: res.ok,
    synced: res.upserted,
    embedding_model: res.embedding_model,
  };
}

export function buildRagQuery(params: {
  loanType?: string | null;
  transactionType?: string | null;
  filename?: string | null;
  extractedFields?: Array<{ field_path?: string; value?: unknown }> | null;
  userHint?: string | null;
}): string {
  const parts: string[] = [];
  if (params.loanType) parts.push(`Loan Type: ${params.loanType}`);
  if (params.transactionType) {
    parts.push(`Transaction Type: ${params.transactionType}`);
  }
  if (params.filename) parts.push(`File: ${params.filename}`);
  if (params.userHint) parts.push(params.userHint);

  if (Array.isArray(params.extractedFields) && params.extractedFields.length > 0) {
    const fieldCues = params.extractedFields
      .slice(0, 20)
      .map((f) => `${f.field_path || ""} ${f.value ?? ""}`.trim())
      .filter(Boolean)
      .join(" | ");
    if (fieldCues) parts.push(`Metadata: ${fieldCues}`);
  }

  return parts.join(" ; ").slice(0, 1500);
}

function computeMetadataAndLexicalBoost(
  chunk: {
    loan_type: string;
    transaction_type: string;
    source_title: string;
    section_ref: string | null;
    chunk_text: string;
    keywords: string[];
    is_baseline: boolean;
  },
  targetFamily: string,
  txLow: string,
  queryTokens: Set<string>
): { metadataScore: number; lexicalScore: number } {
  const rowFamily = normalizeLoanFamily(
    `${chunk.loan_type} ${chunk.transaction_type}`
  );
  let metadataScore = 0;
  if (targetFamily !== "unknown" && rowFamily === targetFamily) {
    metadataScore += 0.55;
  } else if (chunk.is_baseline) {
    metadataScore += 0.14;
  }

  const rowTxLow = (chunk.transaction_type || "").toLowerCase();
  if (txLow && rowTxLow !== "general") {
    for (const token of [
      "purchase",
      "cash-out",
      "rate & term",
      "irrrl",
      "streamline",
      "dscr",
      "heloc",
      "second",
    ]) {
      if (txLow.includes(token) && rowTxLow.includes(token)) {
        metadataScore += 0.15;
        break;
      }
    }
  }

  const searchable = `${chunk.loan_type} ${chunk.transaction_type} ${chunk.source_title} ${chunk.section_ref || ""} ${chunk.chunk_text} ${chunk.keywords.join(" ")}`.toLowerCase();
  let matched = 0;
  for (const tok of queryTokens) {
    if (searchable.includes(tok)) matched += 1;
  }
  const lexicalScore =
    queryTokens.size > 0 ? Math.min(1, matched / Math.min(queryTokens.size, 8)) : 0;

  return { metadataScore, lexicalScore };
}

/**
 * Retrieve & rerank US mortgage guidelines from persistent Qdrant on the frontend server
 * using query embeddings generated on the backend GPU/LLM server (`/api/v1/embeddings`).
 */
export async function retrieveAndRerankGuidelines(params: {
  loanType?: string | null;
  transactionType?: string | null;
  filename?: string | null;
  extractedFields?: Array<{ field_path?: string; value?: unknown }> | null;
  userHint?: string | null;
  topK?: number;
  minConfidenceThreshold?: number;
}): Promise<RagRetrievalResult> {
  const topK = params.topK ?? 6;
  const minThreshold = params.minConfidenceThreshold ?? 0.35;
  const query = buildRagQuery(params);

  const targetFamily = normalizeLoanFamily(
    `${params.loanType || ""} ${params.transactionType || ""} ${params.userHint || ""}`
  );
  const txLow = (params.transactionType || "").toLowerCase();
  const queryTokenSet = new Set(tokenize(query));

  const qdrantCfg = getQdrantConfig();
  const remoteEmb = await computeRemoteEmbedding(query);

  if (qdrantCfg.url && remoteEmb) {
    try {
      await syncPostgresGuidelinesToQdrant(remoteEmb.vector.length);

      const searchRes = await fetch(
        `${qdrantCfg.url}/collections/${encodeURIComponent(qdrantCfg.collection)}/points/search`,
        {
          method: "POST",
          headers: qdrantHeaders(qdrantCfg.apiKey),
          body: JSON.stringify({
            vector: remoteEmb.vector,
            limit: Math.max(12, topK * 2),
            with_payload: true,
          }),
          signal: AbortSignal.timeout(8000),
        }
      );

      if (searchRes.ok) {
        const searchJson = await searchRes.json();
        const hits = Array.isArray(searchJson?.result) ? searchJson.result : [];

        if (hits.length > 0) {
          const reranked: RagGuidelineChunk[] = hits.map((hit: any) => {
            const p = hit?.payload || {};
            const keywords = Array.isArray(p.keywords)
              ? p.keywords.map((k: unknown) => String(k).toLowerCase())
              : [];
            const baseChunk = {
              id: String(p.chunk_id || hit.id),
              loan_type: String(p.loan_type || "General"),
              transaction_type: String(p.transaction_type || "General"),
              source_title: String(p.source_title || "US Guideline"),
              source_url: p.source_url ? String(p.source_url) : null,
              section_ref: p.section_ref ? String(p.section_ref) : null,
              chunk_text: String(p.chunk_text || ""),
              keywords,
              is_baseline: Boolean(p.is_baseline),
            };

            const vectorSim = Math.max(0, Math.min(1, Number(hit.score || 0)));
            const { metadataScore, lexicalScore } = computeMetadataAndLexicalBoost(
              baseChunk,
              targetFamily,
              txLow,
              queryTokenSet
            );
            const combined = Math.min(
              1,
              0.55 * vectorSim + 0.3 * metadataScore + 0.15 * lexicalScore
            );

            return {
              ...baseChunk,
              score: Number(combined.toFixed(4)),
            };
          });

          reranked.sort((a, b) => b.score - a.score);
          const topScore = reranked[0]?.score ?? 0;

          const hasHighConfidenceMatch =
            targetFamily !== "unknown"
              ? reranked.some(
                  (c) =>
                    !c.is_baseline &&
                    normalizeLoanFamily(`${c.loan_type} ${c.transaction_type}`) ===
                      targetFamily &&
                    c.score >= minThreshold
                )
              : topScore >= 0.55;

          if (!hasHighConfidenceMatch) {
            const baselineChunks = reranked.filter((c) => c.is_baseline).slice(0, topK);
            const fallbackRows =
              baselineChunks.length > 0
                ? baselineChunks
                : (
                    await prisma.rag_guidelines.findMany({
                      where: { is_baseline: true },
                      take: topK,
                    })
                  ).map((row) => ({
                    id: row.id,
                    loan_type: row.loan_type,
                    transaction_type: row.transaction_type,
                    source_title: row.source_title,
                    source_url: row.source_url ?? null,
                    section_ref: row.section_ref ?? null,
                    chunk_text: row.chunk_text,
                    keywords: Array.isArray(row.keywords)
                      ? row.keywords.map((k) => String(k))
                      : [],
                    is_baseline: row.is_baseline,
                    score: topScore,
                  }));

            return {
              query,
              vector_backend: "qdrant",
              qdrant_collection: qdrantCfg.collection,
              embedding_model: remoteEmb.model,
              rag_status: "LOW_CONFIDENCE_FALLBACK",
              guidelines_retrieved: false,
              confidence: topScore,
              compliance_escalation: true,
              used_baseline_fallback: true,
              message:
                "Qdrant returned low confidence or no program-specific match; loaded Default US Baseline Rules and flagged for Compliance review.",
              guidelines: fallbackRows,
            };
          }

          const programChunks = reranked.filter(
            (c) => !c.is_baseline && c.score >= minThreshold
          );
          const baselineChunks = reranked.filter((c) => c.is_baseline);
          const merged = [...programChunks, ...baselineChunks].slice(0, topK);

          return {
            query,
            vector_backend: "qdrant",
            qdrant_collection: qdrantCfg.collection,
            embedding_model: remoteEmb.model,
            rag_status: "GROUNDED",
            guidelines_retrieved: true,
            confidence: topScore,
            compliance_escalation: false,
            used_baseline_fallback: false,
            message: `Retrieved and reranked ${merged.length} grounded US guideline(s) from Qdrant via backend ${remoteEmb.model}.`,
            guidelines: merged,
          };
        }
      }
    } catch (qdrantErr) {
      console.warn(
        "Qdrant search unavailable; falling back to PostgreSQL hybrid RAG:",
        qdrantErr
      );
    }
  }

  // Fallback Path: PostgreSQL hybrid TF-IDF + metadata search
  const allRows = await prisma.rag_guidelines.findMany({
    orderBy: { id: "asc" },
  });

  if (allRows.length === 0) {
    return {
      query,
      vector_backend: "postgres_hybrid",
      rag_status: "LOW_CONFIDENCE_FALLBACK",
      guidelines_retrieved: false,
      confidence: 0,
      compliance_escalation: true,
      used_baseline_fallback: true,
      message:
        "No guidelines found in PostgreSQL rag_guidelines table. Escalating to Compliance Review.",
      guidelines: [],
    };
  }

  const docFreq = new Map<string, number>();
  for (const row of allRows) {
    const rowSet = new Set(
      tokenize(
        `${row.loan_type} ${row.transaction_type} ${row.source_title} ${row.section_ref || ""} ${row.chunk_text}`
      )
    );
    for (const tok of rowSet) {
      docFreq.set(tok, (docFreq.get(tok) || 0) + 1);
    }
  }
  const totalDocs = allRows.length;

  const scored: RagGuidelineChunk[] = allRows.map((row) => {
    const keywords = Array.isArray(row.keywords)
      ? row.keywords.map((k) => String(k).toLowerCase())
      : [];
    const { metadataScore } = computeMetadataAndLexicalBoost(
      {
        loan_type: row.loan_type,
        transaction_type: row.transaction_type,
        source_title: row.source_title,
        section_ref: row.section_ref ?? null,
        chunk_text: row.chunk_text,
        keywords,
        is_baseline: row.is_baseline,
      },
      targetFamily,
      txLow,
      queryTokenSet
    );

    const searchable = `${row.loan_type} ${row.transaction_type} ${row.source_title} ${row.section_ref || ""} ${row.chunk_text} ${keywords.join(" ")}`.toLowerCase();
    let idfMatched = 0;
    let idfPossible = 0;
    for (const tok of queryTokenSet) {
      const df = docFreq.get(tok) || 0;
      const idf = Math.log(1 + totalDocs / (1 + df));
      idfPossible += idf;
      if (searchable.includes(tok)) {
        idfMatched += idf;
      }
    }
    const lexicalScore =
      idfPossible > 0 ? Math.min(1, idfMatched / idfPossible) : 0;

    const combined = Math.min(1, 0.6 * metadataScore + 0.4 * lexicalScore);
    return {
      id: row.id,
      loan_type: row.loan_type,
      transaction_type: row.transaction_type,
      source_title: row.source_title,
      source_url: row.source_url ?? null,
      section_ref: row.section_ref ?? null,
      chunk_text: row.chunk_text,
      keywords,
      is_baseline: row.is_baseline,
      score: Number(combined.toFixed(4)),
    };
  });

  scored.sort((a, b) => b.score - a.score);
  const topScore = scored[0]?.score ?? 0;

  const hasHighConfidenceMatch =
    targetFamily !== "unknown"
      ? scored.some(
          (c) =>
            !c.is_baseline &&
            normalizeLoanFamily(`${c.loan_type} ${c.transaction_type}`) ===
              targetFamily &&
            c.score >= 0.28
        )
      : topScore >= 0.45;

  if (!hasHighConfidenceMatch) {
    const baselineChunks = scored.filter((c) => c.is_baseline).slice(0, topK);
    return {
      query,
      vector_backend: "postgres_hybrid",
      rag_status: "LOW_CONFIDENCE_FALLBACK",
      guidelines_retrieved: false,
      confidence: topScore,
      compliance_escalation: true,
      used_baseline_fallback: true,
      message:
        "Low RAG confidence or no program-specific match; loaded Default US Baseline Rules and flagged for Compliance review.",
      guidelines:
        baselineChunks.length > 0
          ? baselineChunks
          : scored.slice(0, Math.min(3, scored.length)),
    };
  }

  const programChunks = scored.filter((c) => !c.is_baseline && c.score >= 0.28);
  const baselineChunks = scored.filter((c) => c.is_baseline);
  const merged = [...programChunks, ...baselineChunks].slice(0, topK);

  return {
    query,
    vector_backend: "postgres_hybrid",
    rag_status: "GROUNDED",
    guidelines_retrieved: true,
    confidence: topScore,
    compliance_escalation: false,
    used_baseline_fallback: false,
    message: `Retrieved and reranked ${merged.length} grounded US guideline rule(s) via PostgreSQL hybrid fallback.`,
    guidelines: merged,
  };
}
