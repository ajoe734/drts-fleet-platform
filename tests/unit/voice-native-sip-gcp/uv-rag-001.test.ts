import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DatabaseService } from "../../../apps/api/src/common/db";
import {
  filterCandidatesInScope,
  isCandidateInScope,
} from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-scope-filter";
import {
  lexicalQueryBigrams,
  searchCandidatesLexical,
} from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-lexical-search";
import {
  PASSENGER_KNOWLEDGE_EVIDENCE_LIMIT,
  PassengerKnowledgeRetrievalService,
  retrievePassengerKnowledge,
} from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-retrieval.service";
import {
  PASSENGER_KNOWLEDGE_CANDIDATE_ROW_LIMIT,
  PassengerKnowledgeRepository,
  type PassengerKnowledgeQueryExecutor,
} from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge.repository";
import type {
  PassengerKnowledgeCandidate,
  PassengerKnowledgeChunk,
  PassengerKnowledgeDocumentVersion,
  PassengerKnowledgeScopeContext,
} from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge.types";

// Hosted-CI-only Postgres fixtures (review round 2 dynamic proofs below) need
// the real `pg` driver from the API app's own dependency tree, resolved
// relative to its package.json the same way other `*.postgres.test.ts`
// suites in this repo do -- never started on this VM (see the
// `describe.skipIf` guards gating every block that uses it).
const require = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
);
const { Pool } = require("pg") as typeof import("pg");

/** Shared random tag so concurrent CI shards' fixtures never collide. */
const RUN = randomUUID().slice(0, 8);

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

  it("review round 2: an exact alias hit deterministically outranks a same-scoring lexical hit on a score tie", () => {
    const aliasMatch = buildCandidate(
      { documentId: "doc-alias" },
      { chunkId: "chunk-alias-0", heading: null, body: "不相關內容", aliases: ["寵物政策"] },
    );
    // No alias on this chunk, but its body IS the query, so bigram overlap
    // is a perfect 1.0 -- the same score `aliasMatch` gets from its exact
    // alias match. Placed first in the input array so a naive score-only
    // sort (stable, insertion-order on ties) would let this win instead.
    const lexicalTie = buildCandidate(
      { documentId: "doc-lexical-tie" },
      { chunkId: "chunk-lexical-tie-0", heading: null, body: "寵物政策", aliases: [] },
    );

    const hits = searchCandidatesLexical("寵物政策", [lexicalTie, aliasMatch]);

    expect(hits[0]!.score).toBe(1);
    expect(hits[1]!.score).toBe(1);
    expect(hits[0]!.matchType).toBe("alias_exact");
    expect(hits[0]!.candidate.document.documentId).toBe("doc-alias");
    expect(hits[1]!.matchType).toBe("lexical");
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

const BOUND_SCOPE: PassengerKnowledgeScopeContext = {
  tenantId: "tenant-bound",
  lineId: null,
  serviceAreaId: null,
  productCode: null,
  language: "zh-TW",
  asOf: new Date("2026-06-01T00:00:00Z"),
};

/**
 * Review round 2, finding 1: `findApprovedCandidates` used to load every
 * scope-matching chunk and let the JS lexical scorer alone decide
 * relevance. These tests exercise the real repository method (no
 * Postgres -- a synthetic `PassengerKnowledgeQueryExecutor` stands in,
 * same port the production `DatabaseService` satisfies) to check the SQL
 * it now sends: trust-scope predicates first and unchanged, a query-bound
 * predicate added after them, and the exact normalized query / bigram
 * array it binds. The dynamic proof that this bound never drops a real
 * match or an authoritative conflict runs against a live, migrated
 * Postgres in the hosted-CI-only block further below.
 */
describe("UV-RAG-001 review round 2: repository query-bounded candidate selection (synthetic, no Postgres)", () => {
  it("sends trust-scope predicates before the query-bound alias/bigram predicate, and binds the normalized query plus its exact bigrams", async () => {
    const repository = new PassengerKnowledgeRepository();
    let capturedText = "";
    let capturedValues: readonly unknown[] = [];
    const executor: PassengerKnowledgeQueryExecutor = {
      query: async (text, values) => {
        capturedText = text;
        capturedValues = values ?? [];
        return { rows: [] };
      },
    };

    await repository.findApprovedCandidates(BOUND_SCOPE, "寵物政策", executor);

    const scopeIndex = capturedText.indexOf("dv.tenant_id = $1");
    const aliasIndex = capturedText.indexOf("strpos($7, btrim(lower(alias)))");
    const bigramIndex = capturedText.indexOf("unnest($8::text[])");

    expect(scopeIndex).toBeGreaterThan(-1);
    expect(aliasIndex).toBeGreaterThan(scopeIndex);
    expect(bigramIndex).toBeGreaterThan(scopeIndex);

    expect(capturedValues[0]).toBe(BOUND_SCOPE.tenantId);
    expect(capturedValues[1]).toBe(BOUND_SCOPE.language);
    expect(capturedValues[2]).toBe(BOUND_SCOPE.lineId);
    expect(capturedValues[3]).toBe(BOUND_SCOPE.serviceAreaId);
    expect(capturedValues[4]).toBe(BOUND_SCOPE.productCode);
    expect(capturedValues[5]).toBe(BOUND_SCOPE.asOf.toISOString());
    expect(capturedValues[6]).toBe("寵物政策");
    expect(capturedValues[7]).toEqual(lexicalQueryBigrams("寵物政策"));
  });

  it("review round 3: orders by alias-exact-hit then matched-bigram-count then (document_id, version, ordinal), and binds the default row LIMIT", async () => {
    const repository = new PassengerKnowledgeRepository();
    let capturedText = "";
    const executor: PassengerKnowledgeQueryExecutor = {
      query: async (text) => {
        capturedText = text;
        return { rows: [] };
      },
    };

    await repository.findApprovedCandidates(BOUND_SCOPE, "寵物政策", executor);

    const whereIndex = capturedText.indexOf("WHERE");
    const orderByIndex = capturedText.indexOf("ORDER BY");
    // The alias-exact-hit predicate appears once in WHERE and is repeated
    // (as a ranking key) in ORDER BY; the later occurrence is the one under
    // test here.
    const aliasRankIndex = capturedText.lastIndexOf("strpos($7, btrim(lower(alias)))");
    const bigramRankIndex = capturedText.indexOf("SELECT count(DISTINCT gram)");
    const tiebreakIndex = capturedText.indexOf("dv.document_id, dv.version, c.ordinal\n       LIMIT");

    expect(orderByIndex).toBeGreaterThan(whereIndex);
    expect(aliasRankIndex).toBeGreaterThan(orderByIndex);
    expect(bigramRankIndex).toBeGreaterThan(aliasRankIndex);
    expect(tiebreakIndex).toBeGreaterThan(bigramRankIndex);
    expect(capturedText).toContain(`LIMIT ${PASSENGER_KNOWLEDGE_CANDIDATE_ROW_LIMIT}`);
  });

  it("review round 3: a caller-supplied limit overrides the default and is bound as a literal LIMIT", async () => {
    const repository = new PassengerKnowledgeRepository();
    let capturedText = "";
    const executor: PassengerKnowledgeQueryExecutor = {
      query: async (text) => {
        capturedText = text;
        return { rows: [] };
      },
    };

    await repository.findApprovedCandidates(BOUND_SCOPE, "寵物政策", executor, 7);

    expect(capturedText).toContain("LIMIT 7");
    expect(capturedText).not.toContain(`LIMIT ${PASSENGER_KNOWLEDGE_CANDIDATE_ROW_LIMIT}`);
  });

  it("review round 3: rejects a non-positive-integer limit before ever calling the executor", async () => {
    const repository = new PassengerKnowledgeRepository();
    let called = false;
    const executor: PassengerKnowledgeQueryExecutor = {
      query: async () => {
        called = true;
        return { rows: [] };
      },
    };

    await expect(repository.findApprovedCandidates(BOUND_SCOPE, "寵物政策", executor, 0)).rejects.toThrow(
      /positive integer/,
    );
    await expect(
      repository.findApprovedCandidates(BOUND_SCOPE, "寵物政策", executor, 1.5),
    ).rejects.toThrow(/positive integer/);
    expect(called).toBe(false);
  });

  it("short-circuits to no rows for an empty/whitespace query without ever calling the executor", async () => {
    const repository = new PassengerKnowledgeRepository();
    let called = false;
    const executor: PassengerKnowledgeQueryExecutor = {
      query: async () => {
        called = true;
        return { rows: [] };
      },
    };

    expect(await repository.findApprovedCandidates(BOUND_SCOPE, "", executor)).toEqual([]);
    expect(await repository.findApprovedCandidates(BOUND_SCOPE, "   ", executor)).toEqual([]);
    expect(called).toBe(false);
  });

  it("review round 2, finding 3: normalizes pg Date-valued effective/created/approved fields to ISO strings on the evidence contract", async () => {
    const repository = new PassengerKnowledgeRepository();
    const effectiveFrom = new Date("2026-01-01T00:00:00.000Z");
    const createdAt = new Date("2026-01-01T00:00:00.000Z");
    const approvedAt = new Date("2026-01-02T03:04:05.000Z");
    const executor: PassengerKnowledgeQueryExecutor = {
      query: async () => ({
        rows: [
          {
            document_id: "doc-1",
            version: 1,
            source_uri: "docs/x.md",
            source_hash: "sha256:a",
            content_hash: "sha256:b",
            tenant_id: BOUND_SCOPE.tenantId,
            line_id: null,
            service_area_id: null,
            product_code: null,
            language: BOUND_SCOPE.language,
            visibility: "passenger",
            title: "t",
            // Simulates the real `pg` driver, which parses `timestamptz`
            // columns into `Date` instances, not strings -- the exact gap
            // review round 2 flagged.
            effective_from: effectiveFrom,
            effective_to: null,
            created_at: createdAt,
            created_by: "author-1",
            approval_status: "approved",
            approved_by: "reviewer-1",
            approved_at: approvedAt,
            last_reviewed_at: null,
            chunk_id: "chunk-1",
            ordinal: 0,
            heading: null,
            body: "寵物政策",
            aliases: ["寵物政策"],
            chunk_content_hash: "sha256:c",
          },
        ],
      }),
    };

    const candidates = await repository.findApprovedCandidates(BOUND_SCOPE, "寵物政策", executor);

    expect(candidates).toHaveLength(1);
    const { document } = candidates[0]!;
    expect(document.effectiveFrom).toBe(effectiveFrom.toISOString());
    expect(typeof document.effectiveFrom).toBe("string");
    expect(document.createdAt).toBe(createdAt.toISOString());
    expect(document.approvedAt).toBe(approvedAt.toISOString());
    expect(document.effectiveTo).toBeNull();
    expect(document.lastReviewedAt).toBeNull();
  });

  it("hasApprovedCandidatesInScope sends only the trust-scope predicate (no alias/bigram bound) and returns the EXISTS result", async () => {
    const repository = new PassengerKnowledgeRepository();
    let capturedText = "";
    let capturedValues: readonly unknown[] = [];
    const executor: PassengerKnowledgeQueryExecutor = {
      query: async (text, values) => {
        capturedText = text;
        capturedValues = values ?? [];
        return { rows: [{ candidate_exists: true }] };
      },
    };

    const result = await repository.hasApprovedCandidatesInScope(BOUND_SCOPE, executor);

    expect(result).toBe(true);
    expect(capturedText).toContain("dv.tenant_id = $1");
    expect(capturedText).not.toContain("btrim(lower(alias))");
    expect(capturedText).not.toContain("unnest($8::text[])");
    expect(capturedValues).toEqual([
      BOUND_SCOPE.tenantId,
      BOUND_SCOPE.language,
      BOUND_SCOPE.lineId,
      BOUND_SCOPE.serviceAreaId,
      BOUND_SCOPE.productCode,
      BOUND_SCOPE.asOf.toISOString(),
    ]);
  });
});

/**
 * Review round 2, finding 1 (service wiring): once `findApprovedCandidates`
 * is query-bounded, an empty result from it no longer means "nothing in
 * scope" -- it can also mean "in-scope candidates exist, none match the
 * query". `PassengerKnowledgeRetrievalService.search` must disambiguate
 * with `hasApprovedCandidatesInScope` only on that empty path, so the
 * `no_candidates_in_scope` vs `no_lexical_match` distinction this task's
 * acceptance requires stays correct for the DB-backed entry point, not just
 * the pure `retrievePassengerKnowledge` function. A stub repository
 * (matching the exact calls `search` makes) is enough -- no Postgres.
 */
describe("UV-RAG-001 review round 2: retrieval service no_answer disambiguation (synthetic, no Postgres)", () => {
  it("reports no_candidates_in_scope when the scope-only existence probe finds nothing", async () => {
    const stubRepository = {
      findApprovedCandidates: async () => [],
      hasApprovedCandidatesInScope: async () => false,
    } as unknown as PassengerKnowledgeRepository;

    const service = new PassengerKnowledgeRetrievalService(stubRepository);
    const result = await service.search("寵物政策", BOUND_SCOPE);

    expect(result).toEqual({ status: "no_answer", reason: "no_candidates_in_scope" });
  });

  it("reports no_lexical_match (not no_candidates_in_scope) when in-scope candidates exist but the query-bounded call found none", async () => {
    const stubRepository = {
      findApprovedCandidates: async () => [],
      hasApprovedCandidatesInScope: async () => true,
    } as unknown as PassengerKnowledgeRepository;

    const service = new PassengerKnowledgeRetrievalService(stubRepository);
    const result = await service.search("颱風停班停課公告", BOUND_SCOPE);

    expect(result).toEqual({ status: "no_answer", reason: "no_lexical_match" });
  });
});

/**
 * Review round 2, finding 2 static regression guard. The dynamic proof
 * (submission still works; a chunk inserted after the version's first
 * audit row is rejected) needs a live Postgres and runs in the hosted-CI-
 * only block below. This guard pins the migration's seal trigger and the
 * repository's chunk-before-audit insert ordering so neither can silently
 * regress without this test failing.
 */
describe("UV-RAG-001 review round 2: V0145 chunk seal guard (static)", () => {
  const repoRoot = join(__dirname, "../../..");

  it("defines a BEFORE INSERT trigger on passenger_knowledge.chunk that rejects a chunk once an audit row exists for its (document_id, version)", () => {
    const migration = readFileSync(
      join(repoRoot, "infra/migrations/V0145__passenger_knowledge_corpus.sql"),
      "utf8",
    );

    expect(migration).toContain(
      "CREATE OR REPLACE FUNCTION passenger_knowledge._reject_chunk_after_seal()",
    );
    expect(migration).toContain(
      "FROM passenger_knowledge.document_audit da\n    WHERE da.document_id = NEW.document_id AND da.version = NEW.version",
    );
    expect(migration).toContain(
      "CREATE TRIGGER trg_passenger_knowledge_chunk_seal\n  BEFORE INSERT ON passenger_knowledge.chunk",
    );
  });

  it("review round 3: the chunk-seal trigger locks the (document_id, version) row FOR UPDATE before its EXISTS check, the same lock recordAuditTransition takes", () => {
    const migration = readFileSync(
      join(repoRoot, "infra/migrations/V0145__passenger_knowledge_corpus.sql"),
      "utf8",
    );

    const functionBody = migration.slice(
      migration.indexOf("CREATE OR REPLACE FUNCTION passenger_knowledge._reject_chunk_after_seal()"),
      migration.indexOf("DROP TRIGGER IF EXISTS trg_passenger_knowledge_chunk_seal"),
    );

    const lockIndex = functionBody.indexOf(
      "FROM passenger_knowledge.document_version\n  WHERE document_id = NEW.document_id AND version = NEW.version\n  FOR UPDATE;",
    );
    const existsCheckIndex = functionBody.indexOf(
      "FROM passenger_knowledge.document_audit da\n    WHERE da.document_id = NEW.document_id AND da.version = NEW.version",
    );

    expect(lockIndex).toBeGreaterThan(-1);
    expect(existsCheckIndex).toBeGreaterThan(-1);
    expect(lockIndex).toBeLessThan(existsCheckIndex);
  });

  it("submitDocumentVersion inserts every chunk before the version's own 'submitted' audit row, so the seal trigger never blocks a real submission", () => {
    const repository = readFileSync(
      join(repoRoot, "apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge.repository.ts"),
      "utf8",
    );

    const submitBody = repository.slice(
      repository.indexOf("async submitDocumentVersion"),
      repository.indexOf("private async recordAuditTransition"),
    );

    const chunkInsertIndex = submitBody.indexOf("INSERT INTO passenger_knowledge.chunk (");
    const auditInsertIndex = submitBody.indexOf(
      "INSERT INTO passenger_knowledge.document_audit (document_id, version, action, actor)\n         VALUES ($1, $2, 'submitted', $3)",
    );

    expect(chunkInsertIndex).toBeGreaterThan(-1);
    expect(auditInsertIndex).toBeGreaterThan(-1);
    expect(chunkInsertIndex).toBeLessThan(auditInsertIndex);
  });
});

/**
 * Hosted-CI-only dynamic proofs for review round 2 findings 1 and 2. Both
 * require a live, migrated Postgres (V0145's tables, indexes and the new
 * chunk-seal trigger) that this VM does not run -- skipped everywhere
 * except GitHub Actions with DATABASE_URL set, matching the existing
 * `*.postgres.test.ts` convention used elsewhere in this repo (e.g.
 * tests/unit/agency-report-supply-totals-20261119/supply-month-totals.postgres.test.ts).
 * All fixtures are tagged with a per-run random suffix so concurrent CI
 * shards against the same database never collide; `document_version`/
 * `chunk`/`document_audit` are append-only by design (V0145), so nothing
 * here is rolled back -- the ephemeral CI database is discarded with the
 * job, same as every other write these hosted suites make.
 */
describe.skipIf(
  process.env.GITHUB_ACTIONS !== "true" || !process.env.DATABASE_URL,
)("UV-RAG-001 review round 2: hosted-CI Postgres proofs", () => {
  let pool: InstanceType<typeof Pool>;
  let repository: PassengerKnowledgeRepository;
  const actor = `uv-rag-001-test-${RUN}`;
  const scope: PassengerKnowledgeScopeContext = {
    tenantId: `uv-rag-001-bound-${RUN}`,
    lineId: null,
    serviceAreaId: null,
    productCode: null,
    language: "zh-TW",
    asOf: new Date("2026-06-01T00:00:00Z"),
  };

  async function approvedDocument(
    suffix: string,
    aliases: readonly string[],
    body: string,
  ): Promise<string> {
    const documentId = randomUUID();
    const { version } = await repository.submitDocumentVersion({
      documentId,
      sourceUri: `docs/uv-rag-001-bound-${suffix}-${RUN}.md`,
      sourceHash: `sha256:${RUN}-${suffix}-src`,
      contentHash: `sha256:${RUN}-${suffix}-content`,
      tenantId: scope.tenantId,
      lineId: null,
      serviceAreaId: null,
      productCode: null,
      language: scope.language,
      title: `review round 2 bound fixture ${suffix}`,
      effectiveFrom: "2026-01-01T00:00:00Z",
      effectiveTo: null,
      createdBy: actor,
      chunks: [{ ordinal: 0, heading: null, body, aliases, contentHash: `sha256:${RUN}-${suffix}-chunk` }],
    });
    await repository.approveDocumentVersion(documentId, version, actor);
    return documentId;
  }

  beforeAll(async () => {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      connectionTimeoutMillis: 10_000,
    });
    const probe = await pool.connect();
    try {
      const table = await probe.query<{ name: string | null }>(
        "SELECT to_regclass('passenger_knowledge.chunk')::text AS name",
      );
      if (!table.rows[0]?.name) {
        throw new Error("Migrated passenger_knowledge.chunk missing");
      }
    } finally {
      probe.release();
    }
    repository = new PassengerKnowledgeRepository(new DatabaseService(pool));
  });

  afterAll(async () => {
    await pool?.end();
  });

  it("finding 1: matches by exact alias regardless of body overlap, keeps both authoritative conflicting sources, and excludes an unrelated row", async () => {
    const aliasDocA = await approvedDocument(
      "alias-a",
      ["毛孩規範"],
      "本公司提供全年無休客服，服務時間為 09:00 至 21:00。",
    );
    const aliasDocB = await approvedDocument(
      "alias-b",
      ["毛孩規範"],
      "司機可依現場狀況調整路線，詳情請洽客服。",
    );
    await approvedDocument("unrelated", [], "颱風停班停課相關注意事項請留意官方公告。");

    const candidates = await repository.findApprovedCandidates(scope, "毛孩規範");
    const documentIds = new Set(candidates.map((candidate) => candidate.document.documentId));

    expect(documentIds.has(aliasDocA)).toBe(true);
    expect(documentIds.has(aliasDocB)).toBe(true);
    for (const candidate of candidates) {
      expect(candidate.chunk.body).not.toContain("颱風停班停課");
    }
  });

  it("finding 1: matches by bigram overlap when the chunk carries no alias at all", async () => {
    await approvedDocument("lexical", [], "小型寵物可攜帶上車，須裝入專用寵物籠。");

    const candidates = await repository.findApprovedCandidates(scope, "寵物能不能上車");

    expect(candidates.some((candidate) => candidate.chunk.body.includes("小型寵物可攜帶上車"))).toBe(
      true,
    );
  });

  it("finding 1: hasApprovedCandidatesInScope is true once an approved candidate exists in scope, even for a query that matches nothing", async () => {
    await approvedDocument("exists-check", ["測試別名探針"], "測試別名探針相關內容。");

    expect(await repository.hasApprovedCandidatesInScope(scope)).toBe(true);
    expect(await repository.findApprovedCandidates(scope, "QQQQ9999####")).toEqual([]);
  });

  it("finding 2: allows chunk inserts before submission, then rejects a new chunk once the version is sealed by its first audit row", async () => {
    const documentId = randomUUID();
    const { version } = await repository.submitDocumentVersion({
      documentId,
      sourceUri: `docs/uv-rag-001-seal-${RUN}.md`,
      sourceHash: `sha256:${RUN}-seal-src`,
      contentHash: `sha256:${RUN}-seal-content`,
      tenantId: `uv-rag-001-seal-${RUN}`,
      lineId: null,
      serviceAreaId: null,
      productCode: null,
      language: "zh-TW",
      title: "review round 2 seal guard fixture",
      effectiveFrom: "2026-01-01T00:00:00Z",
      effectiveTo: null,
      createdBy: actor,
      chunks: [
        {
          ordinal: 0,
          heading: null,
          body: "seal guard fixture body",
          aliases: [],
          contentHash: `sha256:${RUN}-seal-chunk-0`,
        },
      ],
    });

    const probe = await pool.connect();
    try {
      await expect(
        probe.query(
          `INSERT INTO passenger_knowledge.chunk (
             document_id, version, ordinal, heading, body, aliases, content_hash
           ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            documentId,
            version,
            1,
            null,
            "a chunk trying to join after submission",
            [],
            `sha256:${RUN}-seal-chunk-1`,
          ],
        ),
      ).rejects.toThrow(/already sealed/);
    } finally {
      probe.release();
    }
  });

  /**
   * Review round 3: the finding-2 test above only proves sequential
   * after-the-fact rejection (seal already committed, then a chunk insert
   * is attempted). It cannot show the race the brief flags -- two
   * transactions open *concurrently*, racing a chunk insert against the
   * transaction that is about to seal the version, before either commits.
   * This drives that race directly with two raw connections and a
   * deliberately pre-seal (document_version exists, zero audit rows yet)
   * state, bypassing the repository so the DB-level invariant is proven on
   * its own, independent of which application code path reaches it.
   */
  it("review round 3: a concurrent chunk insert blocks on the sealing transaction's lock, then correctly rejects once it can see the committed seal", async () => {
    const documentId = randomUUID();
    const version = 1;

    const setup = await pool.connect();
    try {
      await setup.query(
        `INSERT INTO passenger_knowledge.document_version (
           document_id, version, source_uri, source_hash, content_hash,
           tenant_id, line_id, service_area_id, product_code, language,
           title, effective_from, effective_to, created_by
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          documentId,
          version,
          `docs/uv-rag-001-race-${RUN}.md`,
          `sha256:${RUN}-race-src`,
          `sha256:${RUN}-race-content`,
          `uv-rag-001-race-${RUN}`,
          null,
          null,
          null,
          "zh-TW",
          "review round 3 seal race fixture",
          "2026-01-01T00:00:00Z",
          null,
          actor,
        ],
      );
    } finally {
      setup.release();
    }

    const sealClient = await pool.connect();
    const chunkClient = await pool.connect();
    try {
      await sealClient.query("BEGIN");
      // Mirrors recordAuditTransition's own lock-then-write ordering.
      await sealClient.query(
        `SELECT 1 FROM passenger_knowledge.document_version WHERE document_id = $1 AND version = $2 FOR UPDATE`,
        [documentId, version],
      );
      await sealClient.query(
        `INSERT INTO passenger_knowledge.document_audit (document_id, version, action, actor) VALUES ($1, $2, 'submitted', $3)`,
        [documentId, version, actor],
      );
      // The sealing audit row exists only inside sealClient's still-open,
      // uncommitted transaction at this point.

      await chunkClient.query("BEGIN");
      const chunkInsert = chunkClient.query(
        `INSERT INTO passenger_knowledge.chunk (
           document_id, version, ordinal, heading, body, aliases, content_hash
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [documentId, version, 0, null, "chunk racing the concurrent seal", [], `sha256:${RUN}-race-chunk`],
      );

      let settled = false;
      chunkInsert.then(
        () => (settled = true),
        () => (settled = true),
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      // Must still be blocked: the fixed trigger's FOR UPDATE on the same
      // document_version row is held by sealClient's open transaction. A
      // plain EXISTS check with no shared lock would not block here at
      // all, and would wrongly see "not sealed yet".
      expect(settled).toBe(false);

      await sealClient.query("COMMIT");

      await expect(chunkInsert).rejects.toThrow(/already sealed/);
    } finally {
      await chunkClient.query("ROLLBACK").catch(() => {});
      sealClient.release();
      chunkClient.release();
    }
  });

  /**
   * Review round 3: proves the new `LIMIT` on `findApprovedCandidates`
   * (default {@link PASSENGER_KNOWLEDGE_CANDIDATE_ROW_LIMIT}, overridden
   * here to a small value so the test doesn't need hundreds of fixture
   * rows) still surfaces the strongest matches -- an alias-exact hit and
   * the highest-bigram-overlap lexical hit -- ahead of a larger number of
   * weak, single-gram "noise" matches, and that the total row count stays
   * bounded even though more than the limit's worth of rows match the
   * loose bigram predicate.
   */
  it("review round 3: the row LIMIT preserves the strongest matches under high cardinality instead of returning the whole matching set", async () => {
    const query = "寵物搭乘注意事項說明";
    const rowLimit = 5;

    const aliasDoc = await approvedDocument(
      "bound-alias",
      ["注意事項"],
      "詳情請洽客服中心，本頁無其他相關內容。",
    );
    const strongDoc = await approvedDocument(
      "bound-strong",
      [],
      "寵物搭乘注意事項說明：請將寵物裝入專用籠內並固定於座位下方。",
    );
    const noiseDocs: string[] = [];
    for (let i = 0; i < 6; i++) {
      noiseDocs.push(
        await approvedDocument(`bound-noise-${i}`, [], `第 ${i} 號說明：其他與本次查詢大致無關的一般文字。`),
      );
    }

    const candidates = await repository.findApprovedCandidates(scope, query, undefined, rowLimit);
    const documentIds = new Set(candidates.map((candidate) => candidate.document.documentId));

    expect(candidates.length).toBeLessThanOrEqual(rowLimit);
    expect(documentIds.has(aliasDoc)).toBe(true);
    expect(documentIds.has(strongDoc)).toBe(true);
    expect(noiseDocs.some((id) => documentIds.has(id))).toBe(true);
    expect(noiseDocs.every((id) => documentIds.has(id))).toBe(false);
  });
});
