import { createHash } from "node:crypto";
import dotenv from "dotenv";
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { createRequire } from "node:module";

dotenv.config({ path: ".env.local" });
dotenv.config();

const require = createRequire(import.meta.url);
const { PrismaPg } = require("@prisma/adapter-pg");
const { PrismaClient } = require("@prisma/client");

const DEFAULT_COLUMNS = [
  "Audit Area",
  "Document Checked",
  "Issue Found",
  "Guideline Referenced",
  "Exact Quote/Data Point",
];

async function readJsonFromCandidates(candidates) {
  for (const filePath of candidates) {
    try {
      const raw = await fs.readFile(filePath, "utf-8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return { items: parsed, sourcePath: filePath };
      }
    } catch {
      // Try next candidate path
    }
  }
  return null;
}

async function seedAuditorPrompts(prisma) {
  const found = await readJsonFromCandidates([
    path.resolve(process.cwd(), "prisma", "auditor_prompts.seed.json"),
    path.resolve(process.cwd(), "..", "app", "data", "auditor_prompts.json"),
  ]);

  if (!found) {
    throw new Error(
      "Could not find auditor_prompts seed JSON in prisma/auditor_prompts.seed.json or ../app/data/auditor_prompts.json"
    );
  }

  const records = found.items
    .filter(
      (item) =>
        item &&
        typeof item.id === "string" &&
        typeof item.prompt_key === "string" &&
        typeof item.prompt_text === "string"
    )
    .map((item, idx) => ({
      id: item.id.trim(),
      prompt_id: String(item.prompt_id || item.prompt_key).trim(),
      prompt_key: item.prompt_key.trim(),
      category: String(item.category || "Post-Closing").trim(),
      loan_type: String(item.loan_type || "General").trim(),
      transaction_type: String(item.transaction_type || "General").trim(),
      prompt_label: String(item.prompt_label || `Prompt ${idx + 1}`).trim(),
      columns:
        Array.isArray(item.columns) && item.columns.length > 0
          ? item.columns
          : DEFAULT_COLUMNS,
      focus_summary: String(item.focus_summary || "").trim(),
      prompt_text: item.prompt_text.trim(),
    }));

  const result = await prisma.auditor_prompts.createMany({
    data: records,
    skipDuplicates: true,
  });

  const total = await prisma.auditor_prompts.count();
  console.log(
    `Seeded auditor_prompts from ${path.basename(found.sourcePath)}: inserted ${result.count} new row(s), ${total} total row(s) in database.`
  );
}

async function seedRagGuidelines(prisma) {
  const found = await readJsonFromCandidates([
    path.resolve(process.cwd(), "prisma", "rag_guidelines.seed.json"),
  ]);

  if (!found) {
    console.warn("rag_guidelines.seed.json not found; skipping RAG guideline seed.");
    return;
  }

  const records = found.items
    .filter(
      (item) =>
        item &&
        typeof item.id === "string" &&
        typeof item.loan_type === "string" &&
        typeof item.chunk_text === "string"
    )
    .map((item) => ({
      id: item.id.trim(),
      loan_type: item.loan_type.trim(),
      transaction_type: String(item.transaction_type || "General").trim(),
      source_title: String(item.source_title || "US Mortgage Guideline").trim(),
      source_url: typeof item.source_url === "string" ? item.source_url.trim() : null,
      section_ref: typeof item.section_ref === "string" ? item.section_ref.trim() : null,
      chunk_text: item.chunk_text.trim(),
      keywords: Array.isArray(item.keywords) ? item.keywords : [],
      is_baseline: Boolean(item.is_baseline),
    }));

  const result = await prisma.rag_guidelines.createMany({
    data: records,
    skipDuplicates: true,
  });

  const total = await prisma.rag_guidelines.count();
  console.log(
    `Seeded rag_guidelines from ${path.basename(found.sourcePath)}: inserted ${result.count} new row(s), ${total} total row(s) in database.`
  );
}

async function seedPcChecklists(prisma) {
  const found = await readJsonFromCandidates([
    path.resolve(process.cwd(), "prisma", "pc_checklists.seed.json"),
  ]);

  if (!found) {
    console.warn("pc_checklists.seed.json not found; skipping PC checklists seed.");
    return;
  }

  const records = found.items
    .filter(
      (item) =>
        item &&
        typeof item.id === "string" &&
        typeof item.sheet_name === "string" &&
        typeof item.checklist_item === "string"
    )
    .map((item, idx) => {
      const rawLevel = String(item.risk_level || "Moderate").trim();
      const normLevel =
        rawLevel.toLowerCase() === "high"
          ? "High"
          : rawLevel.toLowerCase() === "low"
            ? "Low"
            : "Moderate";
      const normScore =
        typeof item.risk_score === "number" && [1, 2, 3].includes(item.risk_score)
          ? item.risk_score
          : normLevel === "High"
            ? 3
            : normLevel === "Low"
              ? 1
              : 2;

      return {
        id: item.id.trim(),
        sheet_name: item.sheet_name.trim(),
        item_no:
          typeof item.item_no === "number" && Number.isFinite(item.item_no)
            ? item.item_no
            : idx + 1,
        section: String(item.section || "").trim(),
        checklist_item: item.checklist_item.trim(),
        risk_level: normLevel,
        risk_score: normScore,
        defect_code: String(item.defect_code || "").trim(),
        keywords: Array.isArray(item.keywords) ? item.keywords : [],
      };
    });

  const result = await prisma.pc_checklists.createMany({
    data: records,
    skipDuplicates: true,
  });

  const total = await prisma.pc_checklists.count();
  console.log(
    `Seeded pc_checklists from ${path.basename(found.sourcePath)}: inserted ${result.count} new row(s), ${total} total row(s) in database.`
  );
}

function chunkIdToUuid(chunkId) {
  const hex = createHash("sha256").update(chunkId).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

async function syncQdrantIfConfigured(prisma) {
  const qdrantUrl = (process.env.QDRANT_URL || "").trim().replace(/\/+$/, "");
  const collection = (process.env.QDRANT_COLLECTION || "us_mortgage_guidelines").trim();
  const qdrantKey = (process.env.QDRANT_API_KEY || "").trim();
  const fastApiUrl = (process.env.FASTAPI_URL || "").trim().replace(/\/+$/, "");

  if (!qdrantUrl || !fastApiUrl) {
    console.log("QDRANT_URL or FASTAPI_URL not set; Qdrant vector sync will run automatically when backend starts.");
    return;
  }

  try {
    const rows = await prisma.rag_guidelines.findMany({ orderBy: { id: "asc" } });
    if (rows.length === 0) return;

    const texts = rows.map(
      (row) =>
        `${row.loan_type} | ${row.transaction_type} | ${row.source_title} | ${row.section_ref || ""}\n${row.chunk_text}`
    );

    const embRes = await fetch(`${fastApiUrl}/api/v1/embeddings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input: texts }),
      signal: AbortSignal.timeout(25000),
    });

    if (!embRes.ok) {
      console.warn(`Backend /api/v1/embeddings returned ${embRes.status}; skipping Qdrant sync during seed (will auto-sync at runtime).`);
      return;
    }

    const embData = await embRes.json();
    const embeddings = Array.isArray(embData?.embeddings) ? embData.embeddings : [];
    const embModel = String(embData?.model || "backend-embedding");

    const points = [];
    rows.forEach((row, idx) => {
      const vector = embeddings[idx];
      if (!Array.isArray(vector) || vector.length === 0) return;
      points.push({
        id: chunkIdToUuid(row.id),
        vector,
        payload: {
          chunk_id: row.id,
          loan_type: row.loan_type,
          transaction_type: row.transaction_type,
          source_title: row.source_title,
          source_url: row.source_url,
          section_ref: row.section_ref,
          chunk_text: row.chunk_text,
          keywords: Array.isArray(row.keywords) ? row.keywords : [],
          is_baseline: row.is_baseline,
          embedding_model: embModel,
        },
      });
    });

    if (points.length === 0) return;

    const qHeaders = { "Content-Type": "application/json" };
    if (qdrantKey) qHeaders["api-key"] = qdrantKey;
    const vecSize = points[0].vector.length;

    const colCheck = await fetch(`${qdrantUrl}/collections/${encodeURIComponent(collection)}`, {
      method: "GET",
      headers: qHeaders,
      signal: AbortSignal.timeout(5000),
    });
    if (colCheck.ok) {
      const colInfo = await colCheck.json();
      if (colInfo?.result?.config?.params?.vectors?.size !== vecSize) {
        await fetch(`${qdrantUrl}/collections/${encodeURIComponent(collection)}`, {
          method: "DELETE",
          headers: qHeaders,
        });
        await fetch(`${qdrantUrl}/collections/${encodeURIComponent(collection)}`, {
          method: "PUT",
          headers: qHeaders,
          body: JSON.stringify({ vectors: { size: vecSize, distance: "Cosine" } }),
        });
      }
    } else {
      await fetch(`${qdrantUrl}/collections/${encodeURIComponent(collection)}`, {
        method: "PUT",
        headers: qHeaders,
        body: JSON.stringify({ vectors: { size: vecSize, distance: "Cosine" } }),
      });
    }

    const upsertRes = await fetch(
      `${qdrantUrl}/collections/${encodeURIComponent(collection)}/points?wait=true`,
      {
        method: "PUT",
        headers: qHeaders,
        body: JSON.stringify({ points }),
      }
    );
    if (upsertRes.ok) {
      console.log(`Synced ${points.length} guideline vector(s) into Qdrant collection '${collection}' (${embModel}, dim=${vecSize}).`);
    }
  } catch (err) {
    console.warn("Qdrant sync skipped during seed (will auto-sync at runtime):", err?.message || err);
  }
}

async function main() {
  const connectionString =
    process.env.DATABASE_URL ||
    "postgresql://postgres:admin@localhost:5432/mortgage_ai_db";

  const adapter = new PrismaPg({ connectionString });
  const prisma = new PrismaClient({ adapter });

  try {
    await seedAuditorPrompts(prisma);
    await seedRagGuidelines(prisma);
    await seedPcChecklists(prisma);
    await syncQdrantIfConfigured(prisma);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error("Failed to seed database:", error);
  process.exit(1);
});
