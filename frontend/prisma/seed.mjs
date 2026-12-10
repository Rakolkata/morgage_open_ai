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

async function loadSeedPrompts() {
  const candidates = [
    path.resolve(process.cwd(), "prisma", "auditor_prompts.seed.json"),
    path.resolve(process.cwd(), "..", "app", "data", "auditor_prompts.json"),
  ];

  for (const filePath of candidates) {
    try {
      const raw = await fs.readFile(filePath, "utf-8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return { prompts: parsed, sourcePath: filePath };
      }
    } catch {
      // Try next candidate path
    }
  }

  throw new Error(
    "Could not find auditor_prompts seed JSON in prisma/auditor_prompts.seed.json or ../app/data/auditor_prompts.json"
  );
}

async function main() {
  const connectionString =
    process.env.DATABASE_URL ||
    "postgresql://postgres:admin@localhost:5432/mortgage_ai_db";

  const adapter = new PrismaPg({ connectionString });
  const prisma = new PrismaClient({ adapter });

  try {
    const { prompts, sourcePath } = await loadSeedPrompts();

    const records = prompts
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

    // Insert missing prompts only; preserve any user-modified prompts already in DB
    const result = await prisma.auditor_prompts.createMany({
      data: records,
      skipDuplicates: true,
    });

    const total = await prisma.auditor_prompts.count();
    console.log(
      `Seeded auditor_prompts from ${path.basename(sourcePath)}: inserted ${result.count} new row(s), ${total} total row(s) in database.`
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error("Failed to seed auditor_prompts:", error);
  process.exit(1);
});
