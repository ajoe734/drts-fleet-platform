import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  filterCandidatesInScope,
  isCandidateInScope,
} from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-scope-filter";
import {
  searchCandidatesLexical,
} from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-lexical-search";
import {
  PASSENGER_KNOWLEDGE_EVIDENCE_LIMIT,
  retrievePassengerKnowledge,
} from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-retrieval.service";
import type {
  PassengerKnowledgeCandidate,
  PassengerKnowledgeChunk,
  PassengerKnowledgeDocumentVersion,
  PassengerKnowledgeScopeContext,
} from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge.types";

/**
 * UV-RAG-001: passenger corpus governance, scope hard-filter and Chinese
 * lexical/alias retrieval. Every case below calls the real exported
 * production functions (`isCandidateInScope`/`filterCandidatesInScope`,
 * `searchCandidatesLexical`, `retrievePassengerKnowledge`) -- the same
 * functions `PassengerKnowledgeRetrievalService.search` and
 * `PassengerKnowledgeRepository` delegate to -- against synthetic fixtures.
 * No Postgres connection is started; DB-backed repository SQL
 * (`findApprovedCandidates`, the submit/approve/retire mutations) is
 * verified separately by authorized CI per this task's required_acceptance.
 */

function buildDocument(
  overrides: Partial<PassengerKnowledgeDocumentVersion> = {},
): PassengerKnowledgeDocumentVersion {
  return {
    documentId: "doc-pets-policy",
    version: 1,
    sourceUri: "docs/passenger-faq/pets-policy.md",
    sourceHash: `sha256:${"a".repeat(64)}`,
    contentHash: `sha256:${"b".repeat(64)}`,
    tenantId: "tenant-a",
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
    chunkId: "chunk-pets-policy-0",
    documentId: document.documentId,
    version: document.version,
    ordinal: 0,
    heading: "寵物政策",
    body: "小型寵物可攜帶上車，須裝入專用寵物籠，大型犬須事先告知客服安排合適車輛。",
    aliases: ["寵物政策", "攜帶寵物規定"],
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
  tenantId: "tenant-a",
  lineId: null,
  serviceAreaId: null,
  productCode: null,
  language: "zh-TW",
  asOf: new Date("2026-06-01T00:00:00Z"),
};

describe("UV-RAG-001 passenger knowledge scope hard filter", () => {
  it("admits an approved, passenger-visible, in-window, in-scope candidate", () => {
    const candidate = buildCandidate();
    expect(isCandidateInScope(candidate, SCOPE)).toBe(true);
  });

  it("admits a document scoped to all lines/areas/products within the tenant (null = wildcard breadth)", () => {
    const candidate = buildCandidate({ lineId: null, serviceAreaId: null, productCode: null });
    const scope: PassengerKnowledgeScopeContext = {
      ...SCOPE,
      lineId: "line-east",
      serviceAreaId: "11111111-1111-1111-1111-111111111111",
      productCode: "owned",
    };
    expect(isCandidateInScope(candidate, scope)).toBe(true);
  });

  it("excludes a draft document (not yet approved)", () => {
    const candidate = buildCandidate({ approvalStatus: "draft" });
    expect(isCandidateInScope(candidate, SCOPE)).toBe(false);
  });

  it("excludes a retired document", () => {
    const candidate = buildCandidate({ approvalStatus: "retired" });
    expect(isCandidateInScope(candidate, SCOPE)).toBe(false);
  });

  it("excludes a document whose effective window has already ended (expired)", () => {
    const candidate = buildCandidate({
      effectiveFrom: "2026-01-01T00:00:00Z",
      effectiveTo: "2026-03-01T00:00:00Z",
    });
    expect(isCandidateInScope(candidate, SCOPE)).toBe(false);
  });

  it("excludes a document not yet effective", () => {
    const candidate = buildCandidate({ effectiveFrom: "2026-12-01T00:00:00Z" });
    expect(isCandidateInScope(candidate, SCOPE)).toBe(false);
  });

  it("excludes a document with missing/empty required scope metadata (缺 scope), never treating it as a wildcard", () => {
    const candidate = buildCandidate({ tenantId: "" });
    expect(isCandidateInScope(candidate, SCOPE)).toBe(false);
  });

  it("excludes a document bound to a different tenant", () => {
    const candidate = buildCandidate({ tenantId: "tenant-b" });
    expect(isCandidateInScope(candidate, SCOPE)).toBe(false);
  });

  it("excludes a document bound to a different line", () => {
    const candidate = buildCandidate({ lineId: "line-west" });
    const scope: PassengerKnowledgeScopeContext = { ...SCOPE, lineId: "line-east" };
    expect(isCandidateInScope(candidate, scope)).toBe(false);
  });

  it("excludes a line-scoped document when the caller's session has no resolved line (fails closed, never wildcards on the caller side)", () => {
    const candidate = buildCandidate({ lineId: "line-east" });
    expect(isCandidateInScope(candidate, SCOPE)).toBe(false);
  });

  it("excludes a document authored in a different language", () => {
    const candidate = buildCandidate({ language: "en" });
    expect(isCandidateInScope(candidate, SCOPE)).toBe(false);
  });

  it("excludes a document scoped to a different service area", () => {
    const candidate = buildCandidate({
      serviceAreaId: "22222222-2222-2222-2222-222222222222",
    });
    const scope: PassengerKnowledgeScopeContext = {
      ...SCOPE,
      serviceAreaId: "11111111-1111-1111-1111-111111111111",
    };
    expect(isCandidateInScope(candidate, scope)).toBe(false);
  });

  it("excludes a document scoped to a different product", () => {
    const candidate = buildCandidate({ productCode: "referral" });
    const scope: PassengerKnowledgeScopeContext = { ...SCOPE, productCode: "owned" };
    expect(isCandidateInScope(candidate, scope)).toBe(false);
  });

  it("excludes back-office/admin-visibility corpus rows (isolated from the passenger corpus)", () => {
    const candidate = buildCandidate({
      visibility: "passenger",
    });
    const adminLeakCandidate: PassengerKnowledgeCandidate = {
      ...candidate,
      document: { ...candidate.document, visibility: "admin" as never },
    };
    expect(isCandidateInScope(adminLeakCandidate, SCOPE)).toBe(false);
  });

  it("filterCandidatesInScope keeps only in-scope candidates from a mixed batch", () => {
    const valid = buildCandidate();
    const draft = buildCandidate(
      { documentId: "doc-draft", approvalStatus: "draft" },
      { chunkId: "chunk-draft-0" },
    );
    const wrongTenant = buildCandidate(
      { documentId: "doc-wrong-tenant", tenantId: "tenant-b" },
      { chunkId: "chunk-wrong-tenant-0" },
    );

    const result = filterCandidatesInScope([valid, draft, wrongTenant], SCOPE);

    expect(result).toHaveLength(1);
    expect(result[0]!.document.documentId).toBe(valid.document.documentId);
  });
});

describe("UV-RAG-001 Chinese lexical + exact alias search", () => {
  it("ranks an exact alias match highest with matchType alias_exact", () => {
    const candidate = buildCandidate();
    const hits = searchCandidatesLexical("寵物政策", [candidate]);

    expect(hits).toHaveLength(1);
    expect(hits[0]!.matchType).toBe("alias_exact");
    expect(hits[0]!.score).toBe(1);
  });

  it("scores partial lexical overlap for queries with no exact alias", () => {
    const candidate = buildCandidate();
    const hits = searchCandidatesLexical("寵物能不能上車", [candidate]);

    expect(hits).toHaveLength(1);
    expect(hits[0]!.matchType).toBe("lexical");
    expect(hits[0]!.score).toBeGreaterThan(0);
    expect(hits[0]!.score).toBeLessThan(1);
  });

  it("returns no hits when the query shares no terms with any candidate", () => {
    const candidate = buildCandidate();
    const hits = searchCandidatesLexical("颱風停班停課公告", [candidate]);
    expect(hits).toHaveLength(0);
  });

  it("returns no hits for an empty query", () => {
    const candidate = buildCandidate();
    expect(searchCandidatesLexical("", [candidate])).toHaveLength(0);
    expect(searchCandidatesLexical("   ", [candidate])).toHaveLength(0);
  });
});

describe("UV-RAG-001 retrieval pipeline output shape", () => {
  it("returns status=grounded with source id/version preserved for a single dominant candidate", () => {
    const candidate = buildCandidate();
    const result = retrievePassengerKnowledge("寵物政策", [candidate], SCOPE);

    expect(result.status).toBe("grounded");
    if (result.status !== "grounded") throw new Error("expected grounded");
    expect(result.evidence).toHaveLength(1);
    expect(result.evidence[0]).toMatchObject({
      documentId: candidate.document.documentId,
      version: candidate.document.version,
      chunkId: candidate.chunk.chunkId,
      sourceHash: candidate.document.sourceHash,
    });
  });

  it("returns status=no_answer (no_candidates_in_scope) when every candidate is excluded by the scope filter", () => {
    const draft = buildCandidate({ approvalStatus: "draft" });
    const retired = buildCandidate(
      { documentId: "doc-retired", approvalStatus: "retired" },
      { chunkId: "chunk-retired-0" },
    );
    const expired = buildCandidate(
      {
        documentId: "doc-expired",
        effectiveFrom: "2025-01-01T00:00:00Z",
        effectiveTo: "2025-06-01T00:00:00Z",
      },
      { chunkId: "chunk-expired-0" },
    );
    const missingScope = buildCandidate(
      { documentId: "doc-missing-scope", tenantId: "" },
      { chunkId: "chunk-missing-scope-0" },
    );
    const wrongTenant = buildCandidate(
      { documentId: "doc-wrong-tenant", tenantId: "tenant-b" },
      { chunkId: "chunk-wrong-tenant-0" },
    );
    const wrongLanguage = buildCandidate(
      { documentId: "doc-wrong-language", language: "en" },
      { chunkId: "chunk-wrong-language-0" },
    );
    const adminCorpus: PassengerKnowledgeCandidate = (() => {
      const base = buildCandidate(
        { documentId: "doc-admin" },
        { chunkId: "chunk-admin-0" },
      );
      return { ...base, document: { ...base.document, visibility: "admin" as never } };
    })();

    const result = retrievePassengerKnowledge(
      "寵物政策",
      [draft, retired, expired, missingScope, wrongTenant, wrongLanguage, adminCorpus],
      SCOPE,
    );

    expect(result).toEqual({ status: "no_answer", reason: "no_candidates_in_scope" });
  });

  it("returns status=no_answer (no_lexical_match) when in-scope candidates exist but none match the query", () => {
    const candidate = buildCandidate();
    const result = retrievePassengerKnowledge("颱風停班停課公告", [candidate], SCOPE);
    expect(result).toEqual({ status: "no_answer", reason: "no_lexical_match" });
  });

  it("returns status=conflict with both source ids when two approved documents score near-identically for the same scope", () => {
    const first = buildCandidate(
      { documentId: "doc-cancellation-policy-v1" },
      {
        chunkId: "chunk-cancel-v1-0",
        heading: "取消政策",
        body: "乘客可於司機抵達前兩分鐘免費取消叫車。",
        aliases: ["取消政策"],
      },
    );
    const second = buildCandidate(
      { documentId: "doc-cancellation-policy-v2" },
      {
        chunkId: "chunk-cancel-v2-0",
        heading: "取消政策",
        body: "乘客可於司機抵達前五分鐘免費取消叫車，逾時將收取取消費。",
        aliases: ["取消政策"],
      },
    );

    const result = retrievePassengerKnowledge("取消政策", [first, second], SCOPE);

    expect(result.status).toBe("conflict");
    if (result.status !== "conflict") throw new Error("expected conflict");
    expect(new Set(result.conflictingDocumentIds)).toEqual(
      new Set([first.document.documentId, second.document.documentId]),
    );
    const evidenceDocumentIds = new Set(result.evidence.map((item) => item.documentId));
    expect(evidenceDocumentIds).toEqual(
      new Set([first.document.documentId, second.document.documentId]),
    );
  });

  it("review F1: returns status=conflict (never grounded) when two independently approved versions of the SAME document both match, keeping both versions in evidence", () => {
    const v1 = buildCandidate(
      { documentId: "doc-cancellation-policy", version: 1 },
      {
        chunkId: "chunk-cancel-v1-0",
        heading: "取消政策",
        body: "乘客可於司機抵達前兩分鐘免費取消叫車。",
        aliases: ["取消政策"],
      },
    );
    const v2 = buildCandidate(
      { documentId: "doc-cancellation-policy", version: 2 },
      {
        chunkId: "chunk-cancel-v2-0",
        heading: "取消政策",
        body: "乘客可於司機抵達前五分鐘免費取消叫車，逾時將收取取消費。",
        aliases: ["取消政策"],
      },
    );

    const result = retrievePassengerKnowledge("取消政策", [v1, v2], SCOPE);

    expect(result.status).toBe("conflict");
    if (result.status !== "conflict") throw new Error("expected conflict");
    expect(result.conflictingDocumentIds).toEqual(["doc-cancellation-policy"]);
    expect(new Set(result.evidence.map((item) => item.version))).toEqual(new Set([1, 2]));
  });

  it("review F2: conflict evidence reserves a slot for every conflicting source/version before filling the rest of the budget by score", () => {
    const makeChunk = (ordinal: number) =>
      buildCandidate(
        { documentId: "doc-cancellation-policy-v1" },
        {
          chunkId: `chunk-cancel-v1-${ordinal}`,
          ordinal,
          heading: "取消政策",
          body: "乘客可於司機抵達前兩分鐘免費取消叫車。",
          aliases: ["取消政策"],
        },
      );
    const first5 = [0, 1, 2, 3, 4].map(makeChunk);
    const opposing = buildCandidate(
      { documentId: "doc-cancellation-policy-v2" },
      {
        chunkId: "chunk-cancel-v2-0",
        heading: "取消政策",
        body: "乘客可於司機抵達前五分鐘免費取消叫車，逾時將收取取消費。",
        aliases: ["取消政策"],
      },
    );

    const result = retrievePassengerKnowledge("取消政策", [...first5, opposing], SCOPE);

    expect(result.status).toBe("conflict");
    if (result.status !== "conflict") throw new Error("expected conflict");
    expect(result.evidence).toHaveLength(PASSENGER_KNOWLEDGE_EVIDENCE_LIMIT);
    expect(result.evidence.some((item) => item.documentId === "doc-cancellation-policy-v1")).toBe(
      true,
    );
    expect(result.evidence.some((item) => item.documentId === "doc-cancellation-policy-v2")).toBe(
      true,
    );
  });

  it("stays grounded (no false conflict) when a second document only matches far more weakly than the top one, while still surfacing both sources with their own scores", () => {
    const strong = buildCandidate(
      { documentId: "doc-strong" },
      {
        chunkId: "chunk-strong-0",
        heading: "寵物政策",
        body: "小型寵物可攜帶上車，須裝入專用寵物籠。",
        aliases: ["寵物政策"],
      },
    );
    // Shares only the "政策" bigram with the query ("寵物政策" -> 寵物/物政/政策),
    // not "寵物"/"物政" -- a real but much weaker lexical match than the
    // exact alias hit on `strong`, used to exercise the margin check itself
    // rather than the zero-overlap case already covered above.
    const weak = buildCandidate(
      { documentId: "doc-weak" },
      {
        chunkId: "chunk-weak-0",
        heading: "服務政策",
        body: "本公司保留服務政策調整之權利，詳情請洽客服。",
        aliases: [],
      },
    );

    const result = retrievePassengerKnowledge("寵物政策", [strong, weak], SCOPE);

    expect(result.status).toBe("grounded");
    if (result.status !== "grounded") throw new Error("expected grounded");
    expect(new Set(result.evidence.map((item) => item.documentId))).toEqual(
      new Set([strong.document.documentId, weak.document.documentId]),
    );
    const strongEvidence = result.evidence.find(
      (item) => item.documentId === strong.document.documentId,
    )!;
    const weakEvidence = result.evidence.find(
      (item) => item.documentId === weak.document.documentId,
    )!;
    expect(strongEvidence.score).toBeGreaterThan(weakEvidence.score);
  });
});

/**
 * Review F3 static regression guard. The dynamic two-connection Postgres
 * race (a long-lived ambient transaction's `retired` row getting a
 * transaction-start `occurred_at` earlier than a concurrently-committed
 * `approved` row) cannot be executed on this VM (no product Postgres) --
 * that validation is required_acceptance for authorized hosted CI, per the
 * review. This guard instead pins the exact source lines the fix touched,
 * so a future edit cannot silently reintroduce `occurred_at`-ordered
 * recency or drop the per-version serialization lock without this test
 * failing.
 */
describe("UV-RAG-001 review F3: governance transition ordering/serialization", () => {
  const repoRoot = join(__dirname, "../../..");

  it("derives document_version_status recency from sequence, not occurred_at", () => {
    const migration = readFileSync(
      join(repoRoot, "infra/migrations/V0145__passenger_knowledge_corpus.sql"),
      "utf8",
    );

    expect(migration).toContain("occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()");
    expect(migration).not.toMatch(/occurred_at timestamptz NOT NULL DEFAULT now\(\)/);
    expect(migration).toContain(
      "ON passenger_knowledge.document_audit (document_id, version, sequence DESC);",
    );
    expect(migration).toContain("ORDER BY document_id, version, sequence DESC;");
    expect(migration).not.toMatch(/ORDER BY document_id, version, occurred_at DESC/);
  });

  it("orders the repository's latest-approval lookup by sequence, not occurred_at", () => {
    const repository = readFileSync(
      join(
        repoRoot,
        "apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge.repository.ts",
      ),
      "utf8",
    );

    expect(repository).toContain("ORDER BY da.sequence DESC");
    expect(repository).not.toMatch(/ORDER BY da\.occurred_at DESC/);
  });

  it("locks the (document_id, version) row before reading status in recordAuditTransition, serializing concurrent transitions", () => {
    const repository = readFileSync(
      join(
        repoRoot,
        "apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge.repository.ts",
      ),
      "utf8",
    );

    const transitionBody = repository.slice(
      repository.indexOf("private async recordAuditTransition"),
      repository.indexOf("async approveDocumentVersion"),
    );

    const lockIndex = transitionBody.indexOf(
      "FROM passenger_knowledge.document_version\n         WHERE document_id = $1 AND version = $2 FOR UPDATE",
    );
    const statusCheckIndex = transitionBody.indexOf(
      "FROM passenger_knowledge.document_version_status",
    );

    expect(lockIndex).toBeGreaterThan(-1);
    expect(statusCheckIndex).toBeGreaterThan(-1);
    expect(lockIndex).toBeLessThan(statusCheckIndex);
  });
});
