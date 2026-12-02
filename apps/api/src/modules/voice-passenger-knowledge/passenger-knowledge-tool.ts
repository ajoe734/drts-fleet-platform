import { Logger } from "@nestjs/common";
import { voiceOrdinaryRuntimeMappingSchema } from "@drts/contracts";

import type {
  PassengerKnowledgeEvidence,
  PassengerKnowledgeRetrievalResult,
  PassengerKnowledgeScopeContext,
} from "./passenger-knowledge.types";

/**
 * UV-RAG-002: the `search_service_knowledge` voice tool's own response
 * contract (SD docs/02-architecture/voice-rag-and-dialogue-governance-
 * 20261130.md §5). Built on top of UV-RAG-001's
 * `PassengerKnowledgeRetrievalResult` (grounded/no_answer/conflict) by
 * adding `out_of_scope` for a call whose trusted scope could not be
 * established at all -- a state the retrieval service itself never needs to
 * know about, since it is always called with an already-resolved scope.
 */
export type PassengerKnowledgeToolStatus =
  | "grounded"
  | "no_answer"
  | "conflict"
  | "out_of_scope";

export interface PassengerKnowledgeToolEvidence {
  readonly documentId: string;
  readonly version: number;
  readonly sourceHash: string;
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
  readonly facts: readonly string[];
}

export interface PassengerKnowledgeToolResult {
  readonly status: PassengerKnowledgeToolStatus;
  readonly evidence: readonly PassengerKnowledgeToolEvidence[];
  readonly reason?: string;
}

/**
 * The source of a trusted call scope: fields `assertCurrent`
 * (`VoiceToolGatewayService`) has already reverified against durable state
 * immediately before this call, never a tool argument or anything else the
 * model could influence.
 */
export interface VerifiedPassengerKnowledgeCallScope {
  readonly lineBindingId: string;
  readonly resourceScope: {
    readonly brandId: string;
    readonly runtimeMapping: Record<string, unknown>;
  };
}

/**
 * SD §4 step 1: "從可信 call session 取得 tenant/line/service/product/
 * language scope；模型不得自行指定". `brandId` is this app's tenant
 * identity and `lineBindingId` is the verified DID/line binding the call
 * came in on (SD §4.1/§4.3).
 *
 * `serviceAreaId` stays `null` (never `voice.resource_scope.
 * operating_unit_id`): `infra/migrations/V0086__voice_persistence_domain_
 * schema.sql` declares that column a plain `varchar(100)` operating-unit
 * slug, while `V0145__passenger_knowledge_corpus.sql`'s `document_version.
 * service_area_id` is a `uuid` FK into `ops.service_area_boundaries` --
 * binding the former into the latter would either mismatch every
 * area-scoped document or fail the query outright. There is no verified
 * mapping from a call's resource scope to a real GIS service area yet
 * (one is only ever resolved from a pickup location, which this general
 * knowledge lookup does not have); `isCandidateInScope`'s own null
 * handling safely excludes every area-specific document for a `null`
 * scope, so this intentionally only ever matches tenant/line-wide content.
 *
 * `productCode` is read from the resource scope's own verified
 * `runtimeMapping` (`voiceOrdinaryRuntimeMappingSchema`, the same schema
 * `voice-booking-draft.service.ts` parses) when it validates -- the
 * schema's `serviceProductCode` is itself a server-issued, durable field,
 * never model input. An unparseable/legacy mapping leaves it `null` (an
 * authored breadth meaning "applies to every product", never a wildcard
 * on the candidate side -- see `isCandidateInScope`'s own doc).
 *
 * Only `zh-TW` passenger corpus content is approved today (SD §1 item 6,
 * §3's `language`), so that is the only language resolved here.
 *
 * Returns `null` when the verified source itself is missing or incomplete
 * (SD summary: "來源不明或不完整即拒絕") -- callers must treat that as
 * `out_of_scope`, never substitute a default tenant/line.
 */
export function deriveTrustedPassengerKnowledgeScope(
  source: VerifiedPassengerKnowledgeCallScope | null | undefined,
  asOf: Date,
): PassengerKnowledgeScopeContext | null {
  if (!source) return null;
  const tenantId = source.resourceScope.brandId?.trim();
  const lineId = source.lineBindingId?.trim();
  if (!tenantId || !lineId) return null;
  const mapping = voiceOrdinaryRuntimeMappingSchema.safeParse(
    source.resourceScope.runtimeMapping,
  );
  return {
    tenantId,
    lineId,
    serviceAreaId: null,
    productCode: mapping.success ? mapping.data.serviceProductCode : null,
    language: "zh-TW",
    asOf,
  };
}

function toToolEvidence(
  evidence: PassengerKnowledgeEvidence,
): PassengerKnowledgeToolEvidence {
  // Deliberately omits `matchedTerms`/`score` (internal ranking detail).
  // `PassengerKnowledgeEvidence` itself never carries a sourceUri,
  // approver identity or other management-only field -- see
  // `toEvidence` in passenger-knowledge-retrieval.service.ts.
  return {
    documentId: evidence.documentId,
    version: evidence.version,
    sourceHash: evidence.sourceHash,
    effectiveFrom: evidence.effectiveFrom,
    effectiveTo: evidence.effectiveTo,
    facts: [evidence.text],
  };
}

/** SD §4 step 7 plus §5's bounded response contract. */
export function sanitizePassengerKnowledgeToolResult(
  result: PassengerKnowledgeRetrievalResult,
): PassengerKnowledgeToolResult {
  if (result.status === "no_answer") {
    return { status: "no_answer", evidence: [], reason: result.reason };
  }
  return {
    status: result.status,
    evidence: result.evidence.map(toToolEvidence),
  };
}

export interface PassengerKnowledgeAuditEntry {
  readonly query: string;
  readonly decision: PassengerKnowledgeToolStatus;
  readonly sourceVersions: ReadonlyArray<{
    readonly documentId: string;
    readonly version: number;
  }>;
  readonly correlationId: string;
  readonly voiceSessionId: string;
}

/** SD §4 step 6: "保存 query、source ids/versions、decision、response correlation id". */
export type PassengerKnowledgeAuditSink = (
  entry: PassengerKnowledgeAuditEntry,
) => void;

const auditLogger = new Logger("PassengerKnowledgeAudit");

export function defaultPassengerKnowledgeAuditSink(
  entry: PassengerKnowledgeAuditEntry,
): void {
  auditLogger.log(JSON.stringify(entry));
}

export function sourceVersionsOf(
  result: PassengerKnowledgeToolResult,
): ReadonlyArray<{ documentId: string; version: number }> {
  const seen = new Set<string>();
  const versions: Array<{ documentId: string; version: number }> = [];
  for (const evidence of result.evidence) {
    const key = `${evidence.documentId}:${evidence.version}`;
    if (seen.has(key)) continue;
    seen.add(key);
    versions.push({
      documentId: evidence.documentId,
      version: evidence.version,
    });
  }
  return versions;
}
