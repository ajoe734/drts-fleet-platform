import { describe, expect, it } from "vitest";

import {
  PASSENGER_KNOWLEDGE_EVIDENCE_LIMIT,
  PassengerKnowledgeRetrievalService,
  retrievePassengerKnowledge,
} from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-retrieval.service";
import type { PassengerKnowledgeRepository } from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge.repository";
import {
  filterCandidatesInScope,
  isCandidateInScope,
} from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-scope-filter";
import { searchCandidatesLexical } from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-lexical-search";
import type {
  PassengerKnowledgeCandidate,
  PassengerKnowledgeChunk,
  PassengerKnowledgeDocumentVersion,
  PassengerKnowledgeScopeContext,
} from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge.types";

/**
 * VCS-RAG-001 (docs/03-runbooks/target-voice-customer-service-execution-
 * tasks.md#vcs-rag-001): this task's deliverable is extending the already-
 * wired passenger-knowledge retrieval/repository/scope-filter to mixed-
 * language (混語) query/alias matching while keeping source, validity
 * window, approval and passenger-visibility scope control intact -- "混語
 * alias 不放寬範圍" (a mixed-language alias match must never widen scope).
 *
 * The underlying char-bigram lexical scorer and substring-based alias
 * matcher (`passenger-knowledge-lexical-search.ts`) are already script-
 * agnostic, and `retrievePassengerKnowledge` already runs
 * `filterCandidatesInScope` strictly before any lexical/alias matching
 * (UV-RAG-001/002's own baseline, `tests/unit/voice-native-sip-gcp/
 * uv-rag-001.test.ts`). This file exercises those same production
 * functions -- no production code changes -- against the two acceptance
 * cases this task's manifest entry names explicitly: (1) positive/negative
 * cross-brand (tenant) and expired-document examples for the existing
 * source control, and (2) mixed Chinese/English query and alias text
 * proven not to reach, cite, or conflict-surface an out-of-scope source.
 */

function buildDocument(
  overrides: Partial<PassengerKnowledgeDocumentVersion> = {},
): PassengerKnowledgeDocumentVersion {
  return {
    documentId: "doc-pet-policy",
    version: 1,
    sourceUri: "docs/passenger-faq/pets-policy.md",
    sourceHash: `sha256:${"a".repeat(64)}`,
    contentHash: `sha256:${"b".repeat(64)}`,
    tenantId: "brand-a",
    lineId: null,
    serviceAreaId: null,
    productCode: null,
    language: "zh-TW",
    visibility: "passenger",
    title: "寵物乘車政策",
    effectiveFrom: "2026-01-01T00:00:00Z",
    effectiveTo: null,
    approvalStatus: "approved",
    approvedBy: "reviewer-1",
    approvedAt: "2026-01-02T00:00:00Z",
    lastReviewedAt: "2026-01-02T00:00:00Z",
    createdAt: "2026-01-01T00:00:00Z",
    createdBy: "author-1",
    ...overrides,
  };
}

function buildChunk(
  document: PassengerKnowledgeDocumentVersion,
  overrides: Partial<PassengerKnowledgeChunk> = {},
): PassengerKnowledgeChunk {
  return {
    chunkId: "chunk-pet-policy-0",
    documentId: document.documentId,
    version: document.version,
    ordinal: 0,
    heading: "寵物政策",
    body: "小型寵物可攜帶上車，須裝入專用 pet carrier 寵物籠，大型犬須事先告知客服安排合適車輛。",
    aliases: ["寵物政策", "pet policy 寵物規定"],
    contentHash: `sha256:${"c".repeat(64)}`,
    ...overrides,
  };
}

function buildCandidate(
  documentOverrides: Partial<PassengerKnowledgeDocumentVersion> = {},
  chunkOverrides: Partial<PassengerKnowledgeChunk> = {},
): PassengerKnowledgeCandidate {
  const document = buildDocument(documentOverrides);
  const chunk = buildChunk(document, chunkOverrides);
  return { document, chunk };
}

const SCOPE: PassengerKnowledgeScopeContext = {
  tenantId: "brand-a",
  lineId: null,
  serviceAreaId: null,
  productCode: null,
  language: "zh-TW",
  asOf: new Date("2026-06-01T00:00:00Z"),
};

describe("VCS-RAG-001 既有來源控制：跨品牌/過期正反例", () => {
  it("positive: admits an approved, in-window, same-brand candidate", () => {
    const candidate = buildCandidate();
    expect(isCandidateInScope(candidate, SCOPE)).toBe(true);

    const result = retrievePassengerKnowledge("寵物政策", [candidate], SCOPE);
    expect(result.status).toBe("grounded");
    if (result.status !== "grounded") throw new Error("expected grounded");
    expect(result.evidence[0]).toMatchObject({
      documentId: candidate.document.documentId,
      version: candidate.document.version,
    });
  });

  it("negative: excludes a candidate bound to a different brand (cross-tenant), even though it is otherwise approved and in-window", () => {
    const crossBrand = buildCandidate({
      documentId: "doc-pet-policy-brand-b",
      tenantId: "brand-b",
    });
    expect(isCandidateInScope(crossBrand, SCOPE)).toBe(false);

    const result = retrievePassengerKnowledge("寵物政策", [crossBrand], SCOPE);
    expect(result).toEqual({ status: "no_answer", reason: "no_candidates_in_scope" });
  });

  it("negative: excludes a candidate whose effective window has already expired as of the call", () => {
    const expired = buildCandidate({
      documentId: "doc-pet-policy-expired",
      effectiveFrom: "2025-01-01T00:00:00Z",
      effectiveTo: "2025-06-01T00:00:00Z",
    });
    expect(isCandidateInScope(expired, SCOPE)).toBe(false);

    const result = retrievePassengerKnowledge("寵物政策", [expired], SCOPE);
    expect(result).toEqual({ status: "no_answer", reason: "no_candidates_in_scope" });
  });

  it("negative: excludes a candidate that is not yet effective as of the call", () => {
    const future = buildCandidate({
      documentId: "doc-pet-policy-future",
      effectiveFrom: "2026-12-01T00:00:00Z",
      effectiveTo: null,
    });
    expect(isCandidateInScope(future, SCOPE)).toBe(false);

    const result = retrievePassengerKnowledge("寵物政策", [future], SCOPE);
    expect(result).toEqual({ status: "no_answer", reason: "no_candidates_in_scope" });
  });

  it("positive: filterCandidatesInScope keeps only the same-brand, in-window candidate out of a mixed batch, and retrieval cites only that one", () => {
    const inScope = buildCandidate();
    const crossBrand = buildCandidate({
      documentId: "doc-pet-policy-brand-b",
      tenantId: "brand-b",
    });
    const expired = buildCandidate({
      documentId: "doc-pet-policy-expired",
      effectiveFrom: "2025-01-01T00:00:00Z",
      effectiveTo: "2025-06-01T00:00:00Z",
    });

    const filtered = filterCandidatesInScope([inScope, crossBrand, expired], SCOPE);
    expect(filtered.map((c) => c.document.documentId)).toEqual([inScope.document.documentId]);

    const result = retrievePassengerKnowledge("寵物政策", [inScope, crossBrand, expired], SCOPE);
    expect(result.status).toBe("grounded");
    if (result.status !== "grounded") throw new Error("expected grounded");
    expect(result.evidence.map((e) => e.documentId)).toEqual([inScope.document.documentId]);
  });
});

describe("VCS-RAG-001 混語（中英混雜）query/alias：比對有效但不放寬範圍", () => {
  it("positive: a mixed Chinese/English alias is matched exactly for a same-brand, in-window candidate", () => {
    const candidate = buildCandidate();
    const hits = searchCandidatesLexical("想問一下 pet policy 寵物規定", [candidate]);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ matchType: "alias_exact", score: 1 });

    const result = retrievePassengerKnowledge(
      "想問一下 pet policy 寵物規定",
      [candidate],
      SCOPE,
    );
    expect(result.status).toBe("grounded");
    if (result.status !== "grounded") throw new Error("expected grounded");
    expect(result.evidence[0]!.documentId).toBe(candidate.document.documentId);
  });

  it("positive: a mixed-language query with no exact alias still matches via character-bigram lexical overlap on the mixed body text", () => {
    const candidate = buildCandidate(
      {},
      {
        heading: "寵物政策",
        body: "pet carrier 專用寵物籠為必要配備，未攜帶籠具的寵物不得上車。",
        aliases: [],
      },
    );
    const result = retrievePassengerKnowledge("寵物籠 pet carrier 規定", [candidate], SCOPE);
    expect(result.status).toBe("grounded");
    if (result.status !== "grounded") throw new Error("expected grounded");
    expect(result.evidence[0]!.documentId).toBe(candidate.document.documentId);
  });

  it("negative: a cross-brand candidate whose mixed-language alias exactly matches the query is still excluded -- scope filtering runs before alias matching regardless of script", () => {
    const sameBrand = buildCandidate();
    const crossBrandSameAlias = buildCandidate(
      { documentId: "doc-pet-policy-brand-b", tenantId: "brand-b" },
      { chunkId: "chunk-pet-policy-brand-b-0", aliases: ["pet policy 寵物規定"] },
    );

    // Confirm the cross-brand candidate really would win an unscoped alias
    // match -- otherwise excluding it below would prove nothing about scope.
    const unscopedHits = searchCandidatesLexical("pet policy 寵物規定", [
      sameBrand,
      crossBrandSameAlias,
    ]);
    expect(unscopedHits).toHaveLength(2);
    expect(unscopedHits.every((hit) => hit.matchType === "alias_exact")).toBe(true);

    const result = retrievePassengerKnowledge(
      "pet policy 寵物規定",
      [sameBrand, crossBrandSameAlias],
      SCOPE,
    );
    expect(result.status).toBe("grounded");
    if (result.status !== "grounded") throw new Error("expected grounded");
    expect(result.evidence.map((e) => e.documentId)).toEqual([sameBrand.document.documentId]);
    expect(result.evidence.map((e) => e.documentId)).not.toContain(
      crossBrandSameAlias.document.documentId,
    );
  });

  it("negative: an expired candidate whose mixed-language alias exactly matches the query is still excluded and never surfaces as a conflict", () => {
    const sameBrand = buildCandidate();
    const expiredSameAlias = buildCandidate(
      {
        documentId: "doc-pet-policy-expired",
        effectiveFrom: "2025-01-01T00:00:00Z",
        effectiveTo: "2025-06-01T00:00:00Z",
      },
      { chunkId: "chunk-pet-policy-expired-0", aliases: ["pet policy 寵物規定"] },
    );

    const result = retrievePassengerKnowledge(
      "pet policy 寵物規定",
      [sameBrand, expiredSameAlias],
      SCOPE,
    );
    expect(result.status).toBe("grounded");
    if (result.status !== "grounded") throw new Error("expected grounded");
    expect(result.evidence).toHaveLength(1);
    expect(result.evidence[0]!.documentId).toBe(sameBrand.document.documentId);
  });

  it("negative: when the only in-scope candidates for a mixed-language query are out of scope, retrieval reports no_candidates_in_scope rather than grounding on the out-of-scope alias hit", () => {
    const crossBrandOnly = buildCandidate(
      { documentId: "doc-pet-policy-brand-b", tenantId: "brand-b" },
      { chunkId: "chunk-pet-policy-brand-b-0", aliases: ["pet policy 寵物規定"] },
    );
    const result = retrievePassengerKnowledge("pet policy 寵物規定", [crossBrandOnly], SCOPE);
    expect(result).toEqual({ status: "no_answer", reason: "no_candidates_in_scope" });
  });

  it("positive: a mixed-language conflict between two same-brand, near-equally-scoring approved sources still surfaces as conflict, not grounded", () => {
    const first = buildCandidate(
      { documentId: "doc-cancellation-policy-v1" },
      {
        chunkId: "chunk-cancel-v1-0",
        heading: "取消政策 cancellation policy",
        body: "乘客可於司機抵達前兩分鐘免費 cancel 取消叫車。",
        aliases: ["cancellation policy 取消政策"],
      },
    );
    const second = buildCandidate(
      { documentId: "doc-cancellation-policy-v2" },
      {
        chunkId: "chunk-cancel-v2-0",
        heading: "取消政策 cancellation policy",
        body: "乘客可於司機抵達前五分鐘免費 cancel 取消叫車，逾時將收取取消費。",
        aliases: ["cancellation policy 取消政策"],
      },
    );

    const result = retrievePassengerKnowledge(
      "cancellation policy 取消政策",
      [first, second],
      SCOPE,
    );
    expect(result.status).toBe("conflict");
    if (result.status !== "conflict") throw new Error("expected conflict");
    expect(new Set(result.conflictingDocumentIds)).toEqual(
      new Set([first.document.documentId, second.document.documentId]),
    );
  });

  it("negative (service layer): PassengerKnowledgeRetrievalService.search re-applies the scope filter over whatever the repository returns, so a repository that (incorrectly) hands back an out-of-scope row with a matching mixed-language alias still cannot ground an answer from it", async () => {
    const sameBrand = buildCandidate();
    const crossBrandSameAlias = buildCandidate(
      { documentId: "doc-pet-policy-brand-b", tenantId: "brand-b" },
      { chunkId: "chunk-pet-policy-brand-b-0", aliases: ["pet policy 寵物規定"] },
    );

    const stubRepository = {
      findApprovedCandidates: async () => [sameBrand, crossBrandSameAlias],
      hasApprovedCandidatesInScope: async () => true,
    } as unknown as PassengerKnowledgeRepository;

    const service = new PassengerKnowledgeRetrievalService(stubRepository);
    const result = await service.search("pet policy 寵物規定", SCOPE);

    expect(result.status).toBe("grounded");
    if (result.status !== "grounded") throw new Error("expected grounded");
    expect(result.evidence.map((e) => e.documentId)).toEqual([sameBrand.document.documentId]);
  });

  it("negative (service layer): search reports no_candidates_in_scope (not grounded) when the repository's only returned row for a mixed-language query is out of scope", async () => {
    const crossBrandOnly = buildCandidate(
      { documentId: "doc-pet-policy-brand-b", tenantId: "brand-b" },
      { chunkId: "chunk-pet-policy-brand-b-0", aliases: ["pet policy 寵物規定"] },
    );

    const stubRepository = {
      findApprovedCandidates: async () => [crossBrandOnly],
      hasApprovedCandidatesInScope: async () => false,
    } as unknown as PassengerKnowledgeRepository;

    const service = new PassengerKnowledgeRetrievalService(stubRepository);
    const result = await service.search("pet policy 寵物規定", SCOPE);

    expect(result).toEqual({ status: "no_answer", reason: "no_candidates_in_scope" });
  });

  it("bounds evidence at PASSENGER_KNOWLEDGE_EVIDENCE_LIMIT even when every candidate shares the same mixed-language alias within scope", () => {
    const candidates = Array.from({ length: PASSENGER_KNOWLEDGE_EVIDENCE_LIMIT + 3 }, (_, i) =>
      buildCandidate(
        { documentId: `doc-pet-policy-${i}` },
        { chunkId: `chunk-pet-policy-${i}-0`, aliases: ["pet policy 寵物規定"] },
      ),
    );
    const result = retrievePassengerKnowledge("pet policy 寵物規定", candidates, SCOPE);
    expect(result.status).toBe("conflict");
    if (result.status !== "conflict") throw new Error("expected conflict");
    expect(result.evidence.length).toBeLessThanOrEqual(PASSENGER_KNOWLEDGE_EVIDENCE_LIMIT);
  });
});
