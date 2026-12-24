
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import fs from "fs/promises";
import path from "path";
import { Agent, fetch as undiciFetch, FormData as UndiciFormData } from "undici";
import { getUploadDir, getExportsDir } from "@/lib/paths";
import { logChatInteraction } from "@/lib/chatLogger";
import { retrieveAndRerankGuidelines } from "@/lib/ragService";

// Disable Undici's default 5-minute headersTimeout / bodyTimeout so long-running LLM requests wait until completion
const fastApiAgent = new Agent({
  headersTimeout: 0,
  bodyTimeout: 0,
  connectTimeout: 60_000,
});

const FASTAPI_TIMEOUT_MS = 3_600_000; // 60 minutes

function toFrontendDownloadUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return "";
  const clean = rawUrl.trim();
  const match = clean.match(/\/api\/v1\/download\/([^?#]+)/);
  if (match) {
    return `/api/v1/download/${encodeURIComponent(decodeURIComponent(match[1]))}`;
  }
  return clean;
}

export const runtime = "nodejs";
export const maxDuration = 3600;

const FASTAPI_URL = (
  process.env.FASTAPI_URL || "http://127.0.0.1:8000"
).replace(/\/+$/, "");

const EXTRACTION_TASK =
  "Extract all critical mortgage values from the uploaded document.";

/**
 * Eagerly persist generated export files from volatile FastAPI backend onto cPanel local exports/.
 */
async function cacheExportFileFromFastApi(frontendUrl: string | null) {
  if (!frontendUrl) return;
  const match = frontendUrl.match(/\/api\/v1\/download\/([^?#]+)/);
  if (!match) return;
  const safeName = path.basename(decodeURIComponent(match[1]));
  const exportsDir = getExportsDir();
  const localPath = path.join(exportsDir, safeName);

  try {
    await fs.access(localPath);
    return;
  } catch {
    // Not yet cached locally
  }

  try {
    const res = await undiciFetch(
      `${FASTAPI_URL}/api/v1/download/${encodeURIComponent(safeName)}`,
      { method: "GET", dispatcher: fastApiAgent, signal: AbortSignal.timeout(30_000) }
    );
    if (!res.ok) return;
    const buf = Buffer.from(await res.arrayBuffer());
    await fs.mkdir(exportsDir, { recursive: true });
    await fs.writeFile(localPath, buf);
  } catch (err) {
    console.warn(`Could not pre-cache export file ${safeName}:`, err);
  }
}

// --------------------------------------------------
// Auditor Prompts Helper (PostgreSQL via Prisma)
// --------------------------------------------------

async function loadAuditorPromptsFromDb() {
  const rows = await prisma.auditor_prompts.findMany({
    orderBy: { id: "asc" },
  });

  return rows.map((row) => ({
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
  }));
}

async function loadPcChecklistsFromDb() {
  const rows = await prisma.pc_checklists.findMany({
    orderBy: [{ sheet_name: "asc" }, { item_no: "asc" }],
  });

  return rows.map((row) => ({
    id: row.id,
    sheet_name: row.sheet_name,
    item_no: row.item_no,
    section: row.section,
    checklist_item: row.checklist_item,
    risk_level: row.risk_level,
    risk_score: row.risk_score,
    defect_code: row.defect_code,
    keywords: Array.isArray(row.keywords) ? row.keywords : [],
  }));
}

// --------------------------------------------------
// FastAPI helper
// --------------------------------------------------

async function callFastAPI(
  agentName: string,
  message: string,
  fileName: string,
  pdfBuffer: Buffer,
  extractionPlan?: unknown,
  extraData?: unknown,
  extraFormFields?: Record<string, string | undefined | null>
) {
  const formData = new UndiciFormData();

  formData.append("msg", message);
  formData.append("agent", agentName);

  if (extractionPlan !== undefined && extractionPlan !== null) {
    const planString =
      typeof extractionPlan === "string"
        ? extractionPlan
        : JSON.stringify(extractionPlan);

    formData.append("extraction_plan", planString);
    formData.append("plan", planString);
  }

  if (extraData !== undefined && extraData !== null) {
    const dataString =
      typeof extraData === "string"
        ? extraData
        : JSON.stringify(extraData);

    formData.append("extracted_data", dataString);
    formData.append("data", dataString);
  }

  if (extraFormFields) {
    for (const [k, v] of Object.entries(extraFormFields)) {
      if (typeof v === "string" && v.trim()) {
        formData.append(k, v);
      }
    }
  }

  formData.append(
    "file",
    new Blob([new Uint8Array(pdfBuffer)], {
      type: "application/pdf",
    }),
    fileName
  );

  let targetUrl = `${FASTAPI_URL}/api/v1/chat`;
  let response;

  try {
    response = await undiciFetch(targetUrl, {
      method: "POST",
      body: formData,
      dispatcher: fastApiAgent,
      signal: AbortSignal.timeout(FASTAPI_TIMEOUT_MS),
    });
  } catch (fetchErr: any) {
    if (
      targetUrl.startsWith("https://") &&
      (fetchErr?.cause?.code === "ERR_SSL_WRONG_VERSION_NUMBER" ||
        String(fetchErr?.cause?.message || fetchErr?.message).includes("wrong version number"))
    ) {
      console.warn("FASTAPI SSL MISMATCH: Retrying request over HTTP...");
      targetUrl = targetUrl.replace("https://", "http://");
      response = await undiciFetch(targetUrl, {
        method: "POST",
        body: formData,
        dispatcher: fastApiAgent,
        signal: AbortSignal.timeout(FASTAPI_TIMEOUT_MS),
      });
    } else {
      throw fetchErr;
    }
  }

  const responseText = await response.text();

  let data: any;

  try {
    data = JSON.parse(responseText);
  } catch {
    data = { response: responseText };
  }

  if (!response.ok) {
    console.error(`${agentName} FastAPI error:`, data);

    throw new Error(
      data?.detail ??
        data?.error ??
        `FastAPI ${agentName} request failed with status ${response.status}`
    );
  }

  return data;
}

// --------------------------------------------------
// Response parsing helpers
// --------------------------------------------------

function getAgentOutput(data: any) {
  return data?.agent_output ?? data?.output ?? data;
}

function getExtractionPlan(data: any) {
  const output = getAgentOutput(data);

  if (output?.extraction_plan) {
    return output.extraction_plan;
  }

  if (data?.extraction_plan) {
    return data.extraction_plan;
  }

  return output;
}

function getExtractionResult(data: any) {
  const output = getAgentOutput(data);

  if (output?.extraction_result) {
    return output.extraction_result;
  }

  if (data?.extraction_result) {
    return data.extraction_result;
  }

  return output;
}

function isMissingValue(value: unknown): boolean {
  if (value === null || value === undefined) {
    return true;
  }

  const normalized = String(value).trim().toLowerCase();

  return (
    normalized === "" ||
    normalized === "not supplied" ||
    normalized === "not provided" ||
    normalized === "not found" ||
    normalized === "unavailable" ||
    normalized === "n/a" ||
    normalized === "null"
  );
}

// --------------------------------------------------
// POST
// --------------------------------------------------

const BACKEND_URL =
  process.env.NEXT_PUBLIC_API_BASE_URL || "http://127.0.0.1:8000";

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();

    const documentId = body.document_id;
    const conversationId = body.conversation_id ?? null;
    const sessionId = body.session_id || "default-session";

    const selectedAgent = String(
      body.agent ?? "orchestrator"
    )
      .trim()
      .toLowerCase()
      .replace(/-/g, "_");

    const userMessage =
      typeof body.message === "string" && body.message.trim()
        ? body.message.trim()
        : EXTRACTION_TASK;

    if (!documentId) {
      return NextResponse.json(
        {
          success: false,
          error: "document_id is required",
        },
        { status: 400 }
      );
    }

    const supportedAgents = [
      "orchestrator",
      "data_extractor",
      "audit_orchestrator",
      "auditor",
    ];

    if (!supportedAgents.includes(selectedAgent)) {
      return NextResponse.json(
        {
          success: false,
          error: `Unsupported agent: ${selectedAgent}`,
        },
        { status: 400 }
      );
    }

    // --------------------------------------------------
    // 1. Retrieve document
    // --------------------------------------------------

    const document = await prisma.documents.findUnique({
      where: {
        id: String(documentId),
      },
    });

    if (!document) {
      return NextResponse.json(
        {
          success: false,
          error: "Document not found",
        },
        { status: 404 }
      );
    }

    if (!document.storage_path) {
      return NextResponse.json(
        {
          success: false,
          error: "Document storage path is missing",
        },
        { status: 404 }
      );
    }

    // --------------------------------------------------
    // 2. Validate document storage path
    // --------------------------------------------------

    const uploadsDirectory = getUploadDir();

    let absoluteFilePath = path.resolve(document.storage_path);

    // If file isn't directly accessible at storage_path (e.g. cross-platform Windows vs Docker container),
    // check if it exists in uploadsDirectory by basename
    try {
      await fs.access(absoluteFilePath);
    } catch {
      const sanitizedBaseName = path.basename(
        document.storage_path.replace(/\\/g, "/")
      );
      const fallbackPath = path.resolve(uploadsDirectory, sanitizedBaseName);
      try {
        await fs.access(fallbackPath);
        absoluteFilePath = fallbackPath;
      } catch {
        // Fall back to original path, will trigger the error below
      }
    }

    const relativePath = path.relative(
      uploadsDirectory,
      absoluteFilePath
    );

    if (
      relativePath === ".." ||
      relativePath.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relativePath)
    ) {
      return NextResponse.json(
        {
          success: false,
          error: "Invalid document storage path",
        },
        { status: 403 }
      );
    }

    await fs.access(absoluteFilePath);

    const pdfBuffer = await fs.readFile(/*turbopackIgnore: true*/ absoluteFilePath);

    if (pdfBuffer.length === 0) {
      return NextResponse.json(
        {
          success: false,
          error: "Uploaded PDF file is empty",
        },
        { status: 400 }
      );
    }

    console.log(
      `Selected agent: ${selectedAgent}`,
      document.filename
    );

    // --------------------------------------------------
    // 3. ORCHESTRATOR
    // --------------------------------------------------

    if (selectedAgent === "orchestrator") {
      console.log("Running Orchestrator Agent...");

      const clientExtractedData =
        body.extracted_data ??
        body.extra_data?.extracted_data ??
        null;

      let dataToInspect = clientExtractedData;
      if (!dataToInspect && document.extracted_data) {
        const savedExt = document.extracted_data as any;
        if (Array.isArray(savedExt?.fields) && savedExt.fields.length > 0) {
          dataToInspect = { extracted_fields: savedExt.fields };
        } else if (savedExt?.extraction_result) {
          dataToInspect = savedExt.extraction_result;
        } else {
          dataToInspect = savedExt;
        }
      }

      const orchestratorResponse = await callFastAPI(
        "orchestrator",
        userMessage,
        document.filename,
        pdfBuffer,
        undefined,
        dataToInspect,
        {
          history: Array.isArray(body.history)
            ? JSON.stringify(body.history.slice(-10))
            : undefined,
        }
      );

      const orchestratorOutput = getAgentOutput(
        orchestratorResponse
      );

      const isDocumentQa = orchestratorOutput?.mode === "document_qa";

      const extractionPlan = isDocumentQa
        ? null
        : getExtractionPlan(orchestratorResponse);

      // Persist extraction plan & Orchestrator-detected loan_type/transaction_type immediately
      if (!isDocumentQa && extractionPlan && typeof extractionPlan === "object") {
        try {
          const prevSaved = (document.extracted_data as any) || {};
          const planLoanType =
            typeof extractionPlan.loan_type === "string" && extractionPlan.loan_type.trim()
              ? extractionPlan.loan_type.trim()
              : prevSaved?.loan_type ?? null;
          const planTxType =
            typeof extractionPlan.transaction_type === "string" && extractionPlan.transaction_type.trim()
              ? extractionPlan.transaction_type.trim()
              : prevSaved?.transaction_type ?? null;

          await prisma.documents.update({
            where: { id: String(documentId) },
            data: {
              extracted_data: {
                ...prevSaved,
                extraction_plan: extractionPlan,
                loan_type: planLoanType,
                transaction_type: planTxType,
                updated_at: new Date().toISOString(),
              },
            },
          });
        } catch (savePlanErr) {
          console.warn("Could not persist extraction_plan loan type:", savePlanErr);
        }
      }

      const orchestratorAnswer =
        orchestratorResponse.answer ??
        JSON.stringify(orchestratorOutput, null, 2);

      const responsePayload = {
        success: true,
        answer: orchestratorAnswer,
        agent_name:
          orchestratorResponse.agent_name ??
          "Orchestrator Agent",
        agent_output: orchestratorOutput,
        extraction_plan: extractionPlan,
        model: orchestratorResponse.model ?? null,
        file_name:
          orchestratorResponse.file_name ??
          document.filename,
        status: orchestratorResponse.status ?? "success",
        document_id: documentId,
        conversation_id: conversationId,
        selected_agent: "orchestrator",
      };

      const logRes = await logChatInteraction({
        documentId: String(documentId),
        conversationId,
        sessionId,
        agent: "Orchestrator Agent",
        message: userMessage,
        response: JSON.stringify(responsePayload, null, 2),
      });

      responsePayload.conversation_id = logRes.conversationId || conversationId;

      return NextResponse.json(responsePayload);
    }

    // --------------------------------------------------
    // 4. DATA EXTRACTOR
    // --------------------------------------------------

    if (selectedAgent === "data_extractor") {
      let extractionPlan: any = null;

      // 1. Check if userMessage or request body already provides an extraction plan JSON
      if (
        body.extraction_plan &&
        Array.isArray(body.extraction_plan.fields_to_extract)
      ) {
        extractionPlan = body.extraction_plan;
      } else if (
        body.plan &&
        Array.isArray(body.plan.fields_to_extract)
      ) {
        extractionPlan = body.plan;
      } else if (typeof userMessage === "string" && userMessage.trim()) {
        try {
          const parsed = JSON.parse(userMessage.trim());
          if (
            parsed &&
            typeof parsed === "object" &&
            Array.isArray(parsed.fields_to_extract)
          ) {
            extractionPlan = parsed;
          } else if (
            parsed?.extraction_plan &&
            Array.isArray(parsed.extraction_plan.fields_to_extract)
          ) {
            extractionPlan = parsed.extraction_plan;
          }
        } catch {
          // userMessage is not JSON, might be a text guideline
        }
      }

      // 1b. Reuse saved extraction_plan from PostgreSQL (preserving loan_type/transaction_type)
      if (
        (!extractionPlan || !Array.isArray(extractionPlan.fields_to_extract)) &&
        document.extracted_data
      ) {
        const savedPlan = (document.extracted_data as any)?.extraction_plan;
        if (savedPlan && Array.isArray(savedPlan.fields_to_extract)) {
          extractionPlan = savedPlan;
        }
      }

      // 2. If no valid plan was provided directly, ask Orchestrator to generate one as fallback
      if (
        !extractionPlan ||
        !Array.isArray(extractionPlan.fields_to_extract)
      ) {
        console.log("No explicit extraction plan provided. Running Orchestrator Agent...");

        const orchestratorResponse = await callFastAPI(
          "orchestrator",
          userMessage,
          document.filename,
          pdfBuffer
        );

        extractionPlan = getExtractionPlan(orchestratorResponse);
      }

      if (
        !extractionPlan ||
        !Array.isArray(extractionPlan.fields_to_extract)
      ) {
        console.error(
          "Invalid extraction plan:",
          extractionPlan
        );

        return NextResponse.json(
          {
            success: false,
            error:
              "Did not return a valid extraction plan with fields_to_extract.",
            details: extractionPlan,
          },
          { status: 400 }
        );
      }

      console.log("Running Data Extractor Agent with plan:", extractionPlan);

      const extractorResponse = await callFastAPI(
        "data_extractor",
        typeof userMessage === "string" && userMessage.trim().startsWith("{")
          ? userMessage
          : EXTRACTION_TASK,
        document.filename,
        pdfBuffer,
        extractionPlan
      );

      const extractionResult = getExtractionResult(
        extractorResponse
      );

      const rawExtractedFields = Array.isArray(
        extractionResult?.extracted_fields
      )
        ? extractionResult.extracted_fields
        : [];

      const warnings = Array.isArray(
        extractionResult?.warnings
      )
        ? extractionResult.warnings
        : [];

      // --------------------------------------------------
      // Normalize fields for frontend
      // --------------------------------------------------

      const fieldsToExtract: string[] =
        extractionPlan.fields_to_extract;

      const normalizeFieldKey = (name: unknown): string =>
        String(name ?? "")
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, " ")
          .trim();

      const matchedIndices = new Set<number>();

      const savedPlanPrev = (document.extracted_data as any) || {};
      const planLoanType =
        typeof extractionPlan?.loan_type === "string" && extractionPlan.loan_type.trim()
          ? extractionPlan.loan_type.trim()
          : savedPlanPrev?.loan_type ?? null;
      const planTxType =
        typeof extractionPlan?.transaction_type === "string" && extractionPlan.transaction_type.trim()
          ? extractionPlan.transaction_type.trim()
          : savedPlanPrev?.transaction_type ?? null;
      const defaultDocType =
        (Array.isArray(extractionPlan?.document_types) && extractionPlan.document_types[0]) ||
        extractionPlan?.schema_name ||
        null;

      const normalizedFields = fieldsToExtract.map(
        (fieldName: string, index: number) => {
          const targetLower = fieldName.trim().toLowerCase();
          const targetNorm = normalizeFieldKey(fieldName);

          let extractedIdx = rawExtractedFields.findIndex(
            (item: any) =>
              String(item?.field_path ?? "").trim().toLowerCase() === targetLower
          );

          if (extractedIdx === -1 && targetNorm) {
            extractedIdx = rawExtractedFields.findIndex(
              (item: any) => normalizeFieldKey(item?.field_path) === targetNorm
            );
          }

          if (extractedIdx !== -1) {
            matchedIndices.add(extractedIdx);
          }

          const extracted =
            extractedIdx !== -1 ? rawExtractedFields[extractedIdx] : undefined;

          const value = extracted?.value ?? null;

          const fieldStatus = isMissingValue(value)
            ? "MISSING"
            : "EXTRACTED";

          return {
            id: `field-${index + 1}`,
            field_path: fieldName,
            value,
            status: fieldStatus,
            document_type:
              defaultDocType ?? extracted?.document_type ?? null,
            page: extracted?.page ?? null,
            source_text:
              extracted?.source_text ?? null,
            confidence:
              extracted?.confidence ?? null,
          };
        }
      );

      // Include any extra dynamic fields extracted by Data Extractor not literally listed in fieldsToExtract
      rawExtractedFields.forEach((item: any, idx: number) => {
        if (matchedIndices.has(idx)) return;
        const extraName = String(item?.field_path ?? "").trim();
        if (!extraName) return;
        const val = item?.value ?? null;
        if (isMissingValue(val)) return;
        normalizedFields.push({
          id: `field-${normalizedFields.length + 1}`,
          field_path: extraName,
          value: val,
          status: "EXTRACTED",
          document_type: item?.document_type ?? null,
          page: item?.page ?? null,
          source_text: item?.source_text ?? null,
          confidence: item?.confidence ?? null,
        });
      });

      // --------------------------------------------------
      // Calculate missing fields consistently
      // --------------------------------------------------

      const normalizedMissingFields =
        normalizedFields
          .filter((field) => field.status === "MISSING")
          .map((field) => field.field_path);

      // --------------------------------------------------
      // Create consistent extraction result
      // --------------------------------------------------

      const normalizedExtractionResult = {
        documents: extractionResult?.documents ?? [],
        extracted_fields: normalizedFields,
        missing_fields: normalizedMissingFields,
        warnings,
      };

      // --------------------------------------------------
      // Save to PostgreSQL
      // --------------------------------------------------

      const savedExtractionData = {
        extraction_plan: extractionPlan,
        loan_type: planLoanType,
        transaction_type: planTxType,
        extraction_result: normalizedExtractionResult,
        extraction_validation: (extractorResponse?.agent_output as any)?.extraction_validation ?? null,
        fields: normalizedFields,
        missing_fields: normalizedMissingFields,
        warnings,
        updated_at: new Date().toISOString(),
      };

      await prisma.documents.update({
        where: {
          id: String(documentId),
        },
        data: {
          extracted_data: savedExtractionData,
        },
      });

      console.log(
        "Extraction data saved:",
        documentId
      );

      // --------------------------------------------------
      // Response
      // --------------------------------------------------

      const extractorAnswer = JSON.stringify(
        normalizedExtractionResult,
        null,
        2
      );

      const responsePayload = {
        success: true,
        answer: extractorAnswer,
        model: extractorResponse.model ?? null,
        agent_name:
          extractorResponse.agent_name ??
          "Data Extractor Agent",
        agent_output: normalizedExtractionResult,
        extraction_plan: extractionPlan,
        extraction_result: normalizedExtractionResult,
        extracted_fields: normalizedFields,
        fields: normalizedFields,
        missing_fields: normalizedMissingFields,
        warnings,
        file_name:
          extractorResponse.file_name ??
          document.filename,
        status:
          extractorResponse.status ??
          "success",
        document_id: documentId,
        conversation_id: conversationId,
        selected_agent: "data_extractor",
      };

      const logRes = await logChatInteraction({
        documentId: String(documentId),
        conversationId,
        sessionId,
        agent: "Data Extractor Agent",
        message: userMessage,
        response: JSON.stringify(responsePayload, null, 2),
      });

      responsePayload.conversation_id = logRes.conversationId || conversationId;

      return NextResponse.json(responsePayload);
    }

    // --------------------------------------------------
    // 4b. AUDIT ORCHESTRATOR (Prompt Selection)
    // --------------------------------------------------

    if (selectedAgent === "audit_orchestrator") {
      console.log("Running Orchestrator Audit Prompt Selection...");

      const clientExtractedData =
        body.extracted_data ??
        body.extra_data?.extracted_data ??
        null;

      let dataToInspect = clientExtractedData;

      if (!dataToInspect && document.extracted_data) {
        const savedExt = document.extracted_data as any;
        if (Array.isArray(savedExt?.fields) && savedExt.fields.length > 0) {
          dataToInspect = { extracted_fields: savedExt.fields };
        } else if (savedExt?.extraction_result) {
          dataToInspect = savedExt.extraction_result;
        } else {
          dataToInspect = savedExt;
        }
      }

      const savedExtForRoute = (document.extracted_data as any) || {};
      const knownLoanType =
        (typeof body.known_loan_type === "string" && body.known_loan_type.trim()) ||
        (typeof body.detected_loan_type === "string" && body.detected_loan_type.trim()) ||
        (typeof savedExtForRoute?.loan_type === "string" && savedExtForRoute.loan_type.trim()) ||
        (typeof savedExtForRoute?.extraction_plan?.loan_type === "string" &&
          savedExtForRoute.extraction_plan.loan_type.trim()) ||
        undefined;
      const knownTransactionType =
        (typeof body.known_transaction_type === "string" && body.known_transaction_type.trim()) ||
        (typeof body.detected_transaction_type === "string" && body.detected_transaction_type.trim()) ||
        (typeof savedExtForRoute?.transaction_type === "string" && savedExtForRoute.transaction_type.trim()) ||
        (typeof savedExtForRoute?.extraction_plan?.transaction_type === "string" &&
          savedExtForRoute.extraction_plan.transaction_type.trim()) ||
        undefined;

      const dbPrompts = await loadAuditorPromptsFromDb();
      let allPcChecklistsJson: string | undefined = undefined;
      try {
        const allChecklists = await loadPcChecklistsFromDb();
        if (allChecklists.length > 0) {
          allPcChecklistsJson = JSON.stringify(allChecklists);
        }
      } catch (checklistErr) {
        console.warn("Could not load pc_checklists for audit_orchestrator:", checklistErr);
      }

      const routeResponse = await callFastAPI(
        "audit_orchestrator",
        userMessage,
        document.filename,
        pdfBuffer,
        undefined,
        dataToInspect,
        {
          auditor_prompts: JSON.stringify(dbPrompts),
          known_loan_type: knownLoanType,
          known_transaction_type: knownTransactionType,
          pc_checklists: allPcChecklistsJson,
        }
      );

      const routeOutput = getAgentOutput(routeResponse) || {};

      // Dedicated cPanel RAG Guideline Retrieval (only after loan type is identified)
      let ragContext = null;
      if (
        routeOutput.loan_type_identified !== false &&
        !routeOutput.needs_manual_review
      ) {
        const extFields = Array.isArray(dataToInspect?.extracted_fields)
          ? dataToInspect.extracted_fields
          : [];
        ragContext = await retrieveAndRerankGuidelines({
          loanType: routeOutput.detected_loan_type,
          transactionType: routeOutput.detected_transaction_type,
          filename: document.filename,
          extractedFields: extFields,
          userHint: userMessage,
        });
      }

      const enrichedRouteOutput = {
        ...routeOutput,
        rag_context: ragContext,
      };

      const responsePayload = {
        success: true,
        answer:
          routeResponse.answer ??
          JSON.stringify(enrichedRouteOutput, null, 2),
        agent_name:
          routeResponse.agent_name ?? "Orchestrator Agent",
        agent_output: enrichedRouteOutput,
        model: routeResponse.model ?? null,
        file_name: routeResponse.file_name ?? document.filename,
        status: routeResponse.status ?? "success",
        document_id: documentId,
        conversation_id: conversationId,
        selected_agent: "audit_orchestrator",
      };

      const logRes = await logChatInteraction({
        documentId: String(documentId),
        conversationId,
        sessionId,
        agent: "Orchestrator Agent",
        message: userMessage,
        response: JSON.stringify(responsePayload, null, 2),
      });

      responsePayload.conversation_id = logRes.conversationId || conversationId;

      return NextResponse.json(responsePayload);
    }

    // --------------------------------------------------
    // 5. AUDITOR
    // --------------------------------------------------

    if (selectedAgent === "auditor") {
      console.log("Running Auditor Agent...");

      const clientExtractedData =
        body.extracted_data ??
        body.extra_data?.extracted_data ??
        null;

      let dataToAudit = clientExtractedData;

      if (!dataToAudit && document.extracted_data) {
        const savedExt = document.extracted_data as any;
        if (Array.isArray(savedExt?.fields) && savedExt.fields.length > 0) {
          dataToAudit = { extracted_fields: savedExt.fields };
        } else if (savedExt?.extraction_result?.extracted_fields) {
          dataToAudit = savedExt.extraction_result;
        } else if (savedExt?.extraction_result) {
          dataToAudit = savedExt.extraction_result;
        } else {
          dataToAudit = savedExt;
        }
      }

      const requestedPromptKey =
        typeof body.selected_prompt_key === "string"
          ? body.selected_prompt_key
          : undefined;
      let auditPromptText =
        typeof body.audit_prompt_text === "string"
          ? body.audit_prompt_text
          : typeof body.extra_data?.audit_prompt_text === "string"
            ? body.extra_data.audit_prompt_text
            : undefined;
      const isCustomAuditPrompt = Boolean(
        body.custom_audit_prompt || body.extra_data?.custom_audit_prompt
      );

      let matchedDbPrompt:
        | Awaited<ReturnType<typeof prisma.auditor_prompts.findFirst>>
        | null = null;
      let allDbPromptsJson: string | undefined = undefined;

      if (requestedPromptKey) {
        matchedDbPrompt = await prisma.auditor_prompts.findFirst({
          where: {
            OR: [
              { prompt_key: requestedPromptKey },
              { id: requestedPromptKey },
              { prompt_id: requestedPromptKey },
            ],
          },
        });
      }

      if (!auditPromptText && matchedDbPrompt) {
        auditPromptText = matchedDbPrompt.prompt_text;
      }

      // If no specific prompt key/text was provided, pass the DB prompt catalog so Python Orchestrator can pick without touching DB
      if (!auditPromptText && !requestedPromptKey) {
        const dbPrompts = await loadAuditorPromptsFromDb();
        allDbPromptsJson = JSON.stringify(dbPrompts);
      }

      let ragContext =
        body.rag_context ??
        body.extra_data?.rag_context ??
        null;

      if (!ragContext) {
        const extFields = Array.isArray(dataToAudit?.extracted_fields)
          ? dataToAudit.extracted_fields
          : [];
        ragContext = await retrieveAndRerankGuidelines({
          loanType:
            (typeof body.detected_loan_type === "string"
              ? body.detected_loan_type
              : undefined) ?? matchedDbPrompt?.loan_type,
          transactionType:
            (typeof body.detected_transaction_type === "string"
              ? body.detected_transaction_type
              : undefined) ?? matchedDbPrompt?.transaction_type,
          filename: document.filename,
          extractedFields: extFields,
          userHint: userMessage,
        });
      }

      // Load PC Checklists from human-confirmed selection if provided, else fall back to full PostgreSQL table
      let pcChecklistsJson: string | undefined = undefined;
      let selectedChecklistsJson: string | undefined = undefined;
      try {
        const incomingChecklists =
          Array.isArray(body.selected_checklists)
            ? body.selected_checklists
            : Array.isArray(body.extra_data?.selected_checklists)
              ? body.extra_data.selected_checklists
              : null;

        if (incomingChecklists !== null) {
          if (incomingChecklists.length === 0) {
            selectedChecklistsJson = "[]";
          } else if (typeof incomingChecklists[0] === "string") {
            const ids = incomingChecklists.filter((x: unknown): x is string => typeof x === "string" && x.trim() !== "");
            const matchedRows = await prisma.pc_checklists.findMany({
              where: { id: { in: ids } },
              orderBy: [{ sheet_name: "asc" }, { item_no: "asc" }],
            });
            selectedChecklistsJson = JSON.stringify(
              matchedRows.map((row) => ({
                id: row.id,
                sheet_name: row.sheet_name,
                item_no: row.item_no,
                section: row.section,
                checklist_item: row.checklist_item,
                risk_level: row.risk_level,
                risk_score: row.risk_score,
                defect_code: row.defect_code,
                keywords: Array.isArray(row.keywords) ? row.keywords : [],
              }))
            );
          } else {
            selectedChecklistsJson = JSON.stringify(incomingChecklists);
          }
          pcChecklistsJson = selectedChecklistsJson;
        } else {
          const pcChecklists = await loadPcChecklistsFromDb();
          if (pcChecklists.length > 0) {
            pcChecklistsJson = JSON.stringify(pcChecklists);
          }
        }
      } catch (checklistErr) {
        console.warn("Could not load pc_checklists from database:", checklistErr);
      }

      const savedExtForAudit = (document.extracted_data as any) || {};
      const savedLoanTypeForAudit =
        (typeof body.detected_loan_type === "string" && body.detected_loan_type.trim()) ||
        (typeof body.known_loan_type === "string" && body.known_loan_type.trim()) ||
        (typeof savedExtForAudit?.loan_type === "string" && savedExtForAudit.loan_type.trim()) ||
        (typeof savedExtForAudit?.extraction_plan?.loan_type === "string" &&
          savedExtForAudit.extraction_plan.loan_type.trim()) ||
        matchedDbPrompt?.loan_type;
      const savedTxTypeForAudit =
        (typeof body.detected_transaction_type === "string" && body.detected_transaction_type.trim()) ||
        (typeof body.known_transaction_type === "string" && body.known_transaction_type.trim()) ||
        (typeof savedExtForAudit?.transaction_type === "string" && savedExtForAudit.transaction_type.trim()) ||
        (typeof savedExtForAudit?.extraction_plan?.transaction_type === "string" &&
          savedExtForAudit.extraction_plan.transaction_type.trim()) ||
        matchedDbPrompt?.transaction_type;

      const auditorResponse = await callFastAPI(
        "auditor",
        userMessage,
        document.filename,
        pdfBuffer,
        undefined,
        dataToAudit,
        {
          selected_prompt_key:
            requestedPromptKey || matchedDbPrompt?.prompt_key,
          audit_prompt_label: matchedDbPrompt?.prompt_label,
          audit_prompt_columns:
            matchedDbPrompt && Array.isArray(matchedDbPrompt.columns)
              ? JSON.stringify(matchedDbPrompt.columns)
              : undefined,
          detected_loan_type: savedLoanTypeForAudit,
          known_loan_type: savedLoanTypeForAudit,
          detected_transaction_type: savedTxTypeForAudit,
          known_transaction_type: savedTxTypeForAudit,
          orchestrator_reasoning:
            typeof body.orchestrator_reasoning === "string"
              ? body.orchestrator_reasoning
              : undefined,
          custom_audit_prompt: isCustomAuditPrompt ? "true" : undefined,
          audit_prompt_text: auditPromptText,
          auditor_prompts: allDbPromptsJson,
          rag_context: ragContext ? JSON.stringify(ragContext) : undefined,
          pc_checklists: pcChecklistsJson,
          selected_checklists: selectedChecklistsJson,
        }
      );

      const auditorOutput = getAgentOutput(
        auditorResponse
      );

      // Normalize download URLs to frontend-accessible relative endpoints (/api/v1/download/[filename])
      const rawPrimaryUrl =
        auditorResponse.download_url ?? auditorOutput?.download_url ?? null;
      const cleanPrimaryUrl = rawPrimaryUrl
        ? toFrontendDownloadUrl(rawPrimaryUrl)
        : null;

      const rawAvailableDownloads =
        (auditorResponse.available_downloads ||
          auditorOutput?.available_downloads ||
          {}) as Record<string, string>;
      const cleanAvailableDownloads: Record<string, string> = {};
      for (const [fmt, u] of Object.entries(rawAvailableDownloads)) {
        cleanAvailableDownloads[fmt] = toFrontendDownloadUrl(u);
      }

      // Eagerly persist primary Word (.docx) export on cPanel in case volatile Lambda restarts
      await cacheExportFileFromFastApi(cleanPrimaryUrl);

      // Persist audit findings and frontend download URLs to document.extracted_data in PostgreSQL
      try {
        const currentExtracted = (document.extracted_data as any) || {};
        const updatedExtractedData = {
          ...currentExtracted,
          audit_result: auditorOutput,
          download_url: cleanPrimaryUrl,
          download_format:
            auditorResponse.download_format ??
            auditorResponse.file_format ??
            auditorOutput?.file_format ??
            "docx",
          available_downloads: cleanAvailableDownloads,
          updated_at: new Date().toISOString(),
        };

        await prisma.documents.update({
          where: { id: String(documentId) },
          data: { extracted_data: updatedExtractedData },
        });
      } catch (dbErr) {
        console.warn("Failed to persist audit_result to documents:", dbErr);
      }

      let auditorAnswer =
        auditorResponse.answer ??
        JSON.stringify(auditorOutput, null, 2);

      // Ensure any direct download markdown links in chat message point to frontend URLs
      auditorAnswer = auditorAnswer.replace(
        /https?:\/\/[^\/]+\/api\/v1\/download\//g,
        "/api/v1/download/"
      );

      const responsePayload = {
        success: true,
        answer: auditorAnswer,
        agent_name:
          auditorResponse.agent_name ??
          "Auditor Agent",
        agent_output: auditorOutput,
        model: auditorResponse.model ?? null,
        file_name:
          auditorResponse.file_name ??
          document.filename,
        status:
          auditorResponse.status ??
          "success",
        download_url: cleanPrimaryUrl,
        download_format:
          auditorResponse.download_format ??
          auditorResponse.file_format ??
          auditorOutput?.file_format ??
          "docx",
        available_downloads: cleanAvailableDownloads,
        document_id: documentId,
        conversation_id: conversationId,
        selected_agent: "auditor",
      };

      const logRes = await logChatInteraction({
        documentId: String(documentId),
        conversationId,
        sessionId,
        agent: "Auditor Agent",
        message: userMessage,
        response: JSON.stringify(responsePayload, null, 2),
      });

      responsePayload.conversation_id = logRes.conversationId || conversationId;

      // Record export files in PostgreSQL 'exports' table for audit history using frontend
      try {
        const exportsDir = getExportsDir();
        for (const [fmt, rawUrl] of Object.entries(rawAvailableDownloads)) {
          const downloadUrl = cleanAvailableDownloads[fmt] || toFrontendDownloadUrl(rawUrl);
          const safeFileName = path.basename(decodeURIComponent(String(rawUrl)));

          let fileSize: bigint | null = null;
          try {
            const stat = await fs.stat(path.join(exportsDir, safeFileName));
            fileSize = BigInt(stat.size);
          } catch {
            // Optional file size
          }

          await prisma.exports.create({
            data: {
              document_id: String(documentId),
              conversation_id: logRes.conversationId || conversationId || null,
              session_id: sessionId || "default-session",
              file_name: safeFileName,
              file_format: fmt.toLowerCase(),
              storage_path: path.join(exportsDir, safeFileName),
              download_url: downloadUrl,
              file_size: fileSize,
            },
          });
        }
      } catch (exportHistErr) {
        console.warn("Could not record exports in history table:", exportHistErr);
      }

      return NextResponse.json(responsePayload);
    }

    // --------------------------------------------------
    // Fallback
    // --------------------------------------------------

    return NextResponse.json(
      {
        success: false,
        error: "Agent processing could not be completed.",
      },
      { status: 500 }
    );
  } catch (error: unknown) {
    console.error("CHAT API ERROR:", error);

    return NextResponse.json(
      {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Internal server error",
      },
      { status: 500 }
    );
  }
}
