from __future__ import annotations

from typing import Any, Literal
from pydantic import BaseModel, Field


# --------------------------------
# 1. Orchestrator Output
# --------------------------------

class ExtractionPlan(BaseModel):

    task: str = Field(
        ...,
        min_length=5,
        description="Concise summary of the extraction plan for the document"
    )

    document_types: list[
        Literal["LE", "CD", "1003", "OTHER"]
    ] = Field(
        ...,
        min_length=1,
        description="At least one detected document type from ['LE', 'CD', '1003', 'OTHER']"
    )

    schema_name: str = Field(
        ...,
        min_length=2,
        description="Selected schema name, e.g. 'CD', 'LE', '1003', or 'OTHER'"
    )

    fields_to_extract: list[str] = Field(
        ...,
        min_length=1,
        description="Dynamic list of document-specific field names to extract, derived directly from the uploaded document's actual labels, sections, and user guideline"
    )

    instructions: list[str] = Field(
        ...,
        min_length=1,
        description="Step-by-step actionable instructions for the data extractor agent"
    )


# --------------------------------
# 2. Data Extractor Output
# --------------------------------

class DocumentInfo(BaseModel):

    document_type: Literal[
        "LE", "CD", "1003", "OTHER", "UNKNOWN"
    ] = "CD"

    pages: list[int] = Field(default_factory=list)


class ExtractedField(BaseModel):

    field_path: str = Field(..., min_length=1, description="Field name as defined in extraction plan")

    value: str | None = Field(default=None, description="Extracted field value as string from document")

    document_type: str = "CD"

    page: int | None = Field(default=None, description="Page number where the field was found")

    source_text: str | None = Field(default=None, description="Original source text snippet or line from the document")

    confidence: float | None = Field(
        default=None,
        ge=0,
        le=1,
        description="Confidence score between 0.0 and 1.0"
    )


class ExtractionResult(BaseModel):

    documents: list[DocumentInfo] = Field(default_factory=list)

    extracted_fields: list[ExtractedField] = Field(
        ...,
        min_length=1,
        description="List of extracted fields with their values, pages, and source text"
    )

    missing_fields: list[str] = Field(default_factory=list)

    warnings: list[str] = Field(default_factory=list)


# --------------------------------
# 3. Orchestrator Audit Routing Selection
# --------------------------------

class AuditPromptSelection(BaseModel):

    selected_prompt_key: str = Field(
        ...,
        description="Exact Prompt Key selected from the JSON auditor prompt catalog"
    )

    detected_loan_type: str = Field(
        default="Conventional",
        description="Detected mortgage loan type (e.g. Conventional, FHA, VA, USDA, Non-QM / DSCR, HELOC, Second Lien)"
    )

    detected_transaction_type: str = Field(
        default="Purchase",
        description="Detected transaction type (e.g. Purchase, Refinance - Cash-Out, Refinance - Rate & Term, VA IRRRL, FHA Streamline)"
    )

    reasoning: str = Field(
        default="",
        description="Brief explanation of why this audit prompt best fits the document and extracted data"
    )

    loan_type_identified: bool = Field(
        default=True,
        description="False when loan type is unknown or ambiguous and cannot be determined from document or instruction"
    )

    classification_confidence: float = Field(
        default=0.9,
        ge=0.0,
        le=1.0,
        description="Confidence score (0.0 to 1.0) in the loan type classification"
    )

    needs_manual_review: bool = Field(
        default=False,
        description="True when unknown/ambiguous loan type requires manual review or user clarification"
    )

    clarification_message: str = Field(
        default="",
        description="Clarification question to present to the user when loan_type_identified is false"
    )


# --------------------------------
# 4. Auditor Output (Dynamic Prompt-Driven)
# --------------------------------

class DynamicAuditRow(BaseModel):

    cells: list[str] = Field(
        ...,
        description="Ordered column values matching the audit table columns from left to right"
    )

    status: Literal[
        "ISSUE",
        "PASS",
        "MISSING",
        "N/A",
        "REVIEW_REQUIRED"
    ] = Field(
        default="REVIEW_REQUIRED",
        description="Audit row status classification"
    )


class DynamicAuditOutput(BaseModel):

    summary: str = Field(
        default="",
        description="Concise summary of the audit execution based on the selected audit prompt"
    )

    verdict: Literal[
        "PASSED",
        "REVIEW_REQUIRED",
        "EXCEPTIONS_FOUND"
    ] = Field(
        default="REVIEW_REQUIRED",
        description="Overall compliance verdict for the audited loan file"
    )

    columns: list[str] = Field(
        ...,
        min_length=2,
        description="Exact column headers required by the selected audit prompt from left to right"
    )

    rows: list[DynamicAuditRow] = Field(
        default_factory=list,
        description="Audit output rows evaluated strictly per the selected audit prompt"
    )


class AuditFinding(BaseModel):

    field_path: str

    status: Literal[
        "MATCH",
        "MISMATCH",
        "MISSING_IN_DOCUMENT",
        "MISSING_IN_EXTRACTION",
        "REVIEW_REQUIRED"
    ]

    extracted_value: str | None = None

    document_value: str | None = None

    document_type: str | None = None

    page: int | None = None

    explanation: str = ""


class AuditResult(BaseModel):

    selected_prompt_key: str | None = None

    selected_prompt_label: str | None = None

    loan_type: str | None = None

    transaction_type: str | None = None

    orchestrator_reasoning: str | None = None

    summary: str | None = None

    verdict: str | None = None

    columns: list[str] = Field(default_factory=list)

    rows: list[dict[str, Any]] = Field(default_factory=list)

    total_checks: int = 0

    passed: int = 0

    exceptions: int = 0

    missing_evidence: int = 0

    findings: list[AuditFinding] = Field(default_factory=list)

    download_url: str | None = Field(
        default=None,
        description="Direct download link to download the audited data file in the desired format"
    )

    file_format: str | None = Field(
        default=None,
        description="Desired file format generated (e.g. excel, json, xml, csv)"
    )

    export_filename: str | None = Field(
        default=None,
        description="Filename of the exported report on the server"
    )

    available_downloads: dict[str, str] = Field(
        default_factory=dict,
        description="Map of available export formats to their download URLs"
    )

    rag_status: str | None = Field(
        default=None,
        description="RAG retrieval outcome: GROUNDED or LOW_CONFIDENCE_FALLBACK"
    )

    rag_confidence: float | None = Field(
        default=None,
        description="Confidence score of top grounded RAG guideline"
    )

    compliance_escalation: bool = Field(
        default=False,
        description="True when low RAG confidence triggered baseline rules fallback and compliance review escalation"
    )

    used_baseline_fallback: bool = Field(
        default=False,
        description="True when default US baseline rules were loaded instead of program-specific RAG hits"
    )

    grounded_guidelines: list[dict[str, Any]] = Field(
        default_factory=list,
        description="Grounded US guideline citations retrieved by the RAG Guideline Service"
    )
