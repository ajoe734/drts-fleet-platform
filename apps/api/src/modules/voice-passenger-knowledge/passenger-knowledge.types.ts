/**
 * Passenger corpus domain types (UV-RAG-001).
 *
 * SD docs/02-architecture/voice-rag-and-dialogue-governance-20261130.md §3:
 * every document/chunk carries documentId/chunkId, sourceUri/sourceHash,
 * tenant/line/serviceArea/product/language scope, effective dates, approval
 * status and version/contentHash. §4: retrieval hard-filters on that
 * metadata using a trusted (never model-supplied) scope before any lexical
 * matching runs.
 */

export type PassengerKnowledgeApprovalStatus = "draft" | "approved" | "retired";

export type PassengerKnowledgeAuditAction =
  | "submitted"
  | "approved"
  | "rejected"
  | "retired";

/** The `visibility` tag this corpus is restricted to (SD principle 6). */
export const PASSENGER_KNOWLEDGE_VISIBILITY = "passenger" as const;

/**
 * SD §4 step 4: if a second, independently-approved document scores within
 * this margin of the top hit for the same in-scope query, the retrieval
 * authors a KNOWLEDGE_CONFLICT instead of silently preferring one -- two
 * approved sources this close for the same resolved scope is itself the
 * governance failure the conflict status exists to surface, since this
 * baseline has no semantic contradiction detector. Lives here (not in
 * `passenger-knowledge-retrieval.service.ts`, which depends on the
 * repository) so `passenger-knowledge.repository.ts` can also bound its SQL
 * by the identical margin without a circular import -- the two must never
 * drift apart, or the repository's row bound and the retrieval service's
 * conflict decision would disagree about what "within margin of the top
 * match" means.
 */
export const PASSENGER_KNOWLEDGE_CONFLICT_SCORE_MARGIN = 0.15;

/**
 * A single authored, immutable version of a document (infra/migrations
 * V0145 `passenger_knowledge.document_version`). `approvalStatus` here is a
 * read projection of `document_version_status` (the latest audit row for
 * this (documentId, version)), never a mutable column -- see that
 * migration's own doc for why.
 */
export interface PassengerKnowledgeDocumentVersion {
  readonly documentId: string;
  readonly version: number;
  readonly sourceUri: string;
  readonly sourceHash: string;
  readonly contentHash: string;
  readonly tenantId: string;
  /** null = applies to every line within tenantId. */
  readonly lineId: string | null;
  /** null = applies to every service area within tenantId. */
  readonly serviceAreaId: string | null;
  /** null = applies to every product within tenantId. */
  readonly productCode: string | null;
  readonly language: string;
  readonly visibility: typeof PASSENGER_KNOWLEDGE_VISIBILITY;
  readonly title: string;
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
  readonly approvalStatus: PassengerKnowledgeApprovalStatus;
  readonly approvedBy: string | null;
  readonly approvedAt: string | null;
  readonly lastReviewedAt: string | null;
  readonly createdAt: string;
  readonly createdBy: string;
}

/** An append-only governance audit row for a (documentId, version). */
export interface PassengerKnowledgeDocumentAudit {
  readonly auditId: string;
  readonly documentId: string;
  readonly version: number;
  readonly action: PassengerKnowledgeAuditAction;
  readonly actor: string;
  readonly reason: string | null;
  readonly occurredAt: string;
}

/** A retrievable chunk of a specific document version. */
export interface PassengerKnowledgeChunk {
  readonly chunkId: string;
  readonly documentId: string;
  readonly version: number;
  readonly ordinal: number;
  readonly heading: string | null;
  readonly body: string;
  readonly aliases: readonly string[];
  readonly contentHash: string;
}

/**
 * A chunk joined with its parent document version's scope/approval/version
 * metadata -- the unit the scope filter and lexical search operate on. This
 * is what `PassengerKnowledgeRepository.findApprovedCandidates` returns and
 * what the unit/contract tests build fixtures of directly, with no DB.
 */
export interface PassengerKnowledgeCandidate {
  readonly chunk: PassengerKnowledgeChunk;
  readonly document: PassengerKnowledgeDocumentVersion;
}

/**
 * The trusted scope a call session resolves (SD §4 step 1: "從可信 call
 * session 取得 ... scope；模型不得自行指定"). Callers must build this from
 * server-side session/line-binding state, never from user/model input.
 */
export interface PassengerKnowledgeScopeContext {
  readonly tenantId: string;
  readonly lineId: string | null;
  readonly serviceAreaId: string | null;
  readonly productCode: string | null;
  readonly language: string;
  readonly asOf: Date;
}

export interface PassengerKnowledgeEvidence {
  readonly documentId: string;
  readonly version: number;
  readonly chunkId: string;
  readonly sourceHash: string;
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
  readonly text: string;
  readonly matchedTerms: readonly string[];
  readonly score: number;
}

/** SD §4 step 7: "無足夠依據回 NO_GROUNDED_ANSWER；來源衝突回 KNOWLEDGE_CONFLICT". */
export type PassengerKnowledgeRetrievalResult =
  | {
      readonly status: "grounded";
      readonly evidence: readonly PassengerKnowledgeEvidence[];
    }
  | {
      readonly status: "no_answer";
      readonly reason: "no_candidates_in_scope" | "no_lexical_match";
    }
  | {
      readonly status: "conflict";
      readonly conflictingDocumentIds: readonly string[];
      readonly evidence: readonly PassengerKnowledgeEvidence[];
    };

export interface PassengerKnowledgeDocumentSummary {
  readonly document: PassengerKnowledgeDocumentVersion;
  readonly lastAction: PassengerKnowledgeAuditAction;
  readonly lastReason: string | null;
  readonly chunkCount: number;
}

export interface PassengerKnowledgeDocumentDetail {
  readonly document: PassengerKnowledgeDocumentVersion;
  readonly lastAction: PassengerKnowledgeAuditAction;
  readonly lastReason: string | null;
  readonly chunks: readonly PassengerKnowledgeChunk[];
  readonly auditTrail: readonly PassengerKnowledgeDocumentAudit[];
}
