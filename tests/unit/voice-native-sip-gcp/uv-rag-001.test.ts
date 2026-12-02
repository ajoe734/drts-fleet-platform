import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import type { QueryResultRow } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DatabaseService } from "../../../apps/api/src/common/db";
import {
  filterCandidatesInScope,
  isCandidateInScope,
} from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-scope-filter";
import {
  LEXICAL_MIN_SCORE,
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
import {
  PASSENGER_KNOWLEDGE_CONFLICT_SCORE_MARGIN,
  type PassengerKnowledgeCandidate,
  type PassengerKnowledgeChunk,
  type PassengerKnowledgeDocumentVersion,
  type PassengerKnowledgeScopeContext,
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

function mockQueryRows(
  rowsForQuery: (text: string, values?: readonly unknown[]) => QueryResultRow[],
): PassengerKnowledgeQueryExecutor["query"] {
  return async <Row extends QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ) => ({ rows: rowsForQuery(text, values) as Row[] });
}

/** Shared random tag so concurrent CI shards' fixtures never collide. */
const RUN = randomUUID().slice(0, 8);

/**
 * Review round 5 fix (F8/F9): a `document_id` whose relative ordering is
 * fixed by `rank` instead of left to a random draw, while a per-run random
 * tail still keeps concurrent CI shards from colliding on the same id.
 * `"0" < "1" < "2"` in both plain string order and Postgres `uuid` byte
 * order (the differing leading hex byte dominates comparison), so fixtures
 * that depend on SQL tie-break/ordering behavior stay deterministic instead
 * of depending on `randomUUID()`'s draw.
 */
function orderedUuid(rank: "0" | "1" | "2"): string {
  const prefix = { "0": "00000000", "1": "55555555", "2": "ffffffff" }[rank];
  const tail = randomUUID().replace(/-/g, "").slice(0, 12);
  return `${prefix}-0000-4000-8000-${tail}`;
}

/** Lets a test pause and resume a concurrently-running async operation. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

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

    const scopeMatchesIndex = capturedText.indexOf("scope_matches AS (");
    const scopeIndex = capturedText.indexOf("dv.tenant_id = $1");
    const scopeMatchesCloseIndex = capturedText.indexOf("),\n       scored AS (");
    const aliasIndex = capturedText.indexOf(
      "strpos($7, NULLIF(btrim(lower(alias), $12), ''))",
    );
    const bigramIndex = capturedText.indexOf("unnest($8::text[])");

    expect(scopeIndex).toBeGreaterThan(scopeMatchesIndex);
    expect(scopeMatchesCloseIndex).toBeGreaterThan(scopeIndex);
    // The alias/bigram bound is computed as columns inside `scope_matches`
    // (so it runs over rows the trust-scope predicate above it already
    // restricted), but the actual *filtering* on those columns happens only
    // in `scored`, a later CTE layered on top of the already scope-filtered
    // set -- so the bound can never widen or bypass the trust-scope
    // predicate.
    expect(aliasIndex).toBeGreaterThan(-1);
    expect(bigramIndex).toBeGreaterThan(-1);
    expect(capturedText.indexOf("alias_hit OR bigram_hit_count > 0")).toBeGreaterThan(
      scopeMatchesCloseIndex,
    );

    expect(capturedValues[0]).toBe(BOUND_SCOPE.tenantId);
    expect(capturedValues[1]).toBe(BOUND_SCOPE.language);
    expect(capturedValues[2]).toBe(BOUND_SCOPE.lineId);
    expect(capturedValues[3]).toBe(BOUND_SCOPE.serviceAreaId);
    expect(capturedValues[4]).toBe(BOUND_SCOPE.productCode);
    expect(capturedValues[5]).toBe(BOUND_SCOPE.asOf.toISOString());
    expect(capturedValues[6]).toBe("寵物政策");
    expect(capturedValues[7]).toEqual(lexicalQueryBigrams("寵物政策"));
    expect(capturedValues[8]).toBe(new Set(lexicalQueryBigrams("寵物政策")).size);
    expect(capturedValues[9]).toBe(PASSENGER_KNOWLEDGE_CONFLICT_SCORE_MARGIN);
    expect(capturedValues[10]).toBe(LEXICAL_MIN_SCORE);
    const whitespace = capturedValues[11] as string;
    expect(whitespace).toHaveLength(25);
    expect(whitespace).toMatch(/^\s+$/u);
    expect(whitespace).toContain("\ufeff");
    expect(whitespace).toContain("\u00a0");
    expect(capturedText).toContain("translate(lower(coalesce(c.heading, '') || ' ' || c.body), $12, '')");
  });

  it("review round 3: finds the single true top score over the whole matching population, then keeps every row within the conflict margin of it or sharing its document_id, before the backstop LIMIT", async () => {
    const repository = new PassengerKnowledgeRepository();
    let capturedText = "";
    const executor: PassengerKnowledgeQueryExecutor = {
      query: async (text) => {
        capturedText = text;
        return { rows: [] };
      },
    };

    await repository.findApprovedCandidates(BOUND_SCOPE, "寵物政策", executor);

    const scoredIndex = capturedText.indexOf("scored AS (");
    const topScoreIndex = capturedText.indexOf("top_score AS (");
    const topScoreLimitOneIndex = capturedText.indexOf(
      "ORDER BY match_score DESC, alias_hit DESC, document_id, version, ordinal\n         LIMIT 1",
    );
    const marginFilterIndex = capturedText.indexOf(
      "top_score.match_score - scored.match_score <= $10\n             OR scored.document_id = top_score.document_id",
    );
    const backstopLimitIndex = capturedText.lastIndexOf(
      `LIMIT ${PASSENGER_KNOWLEDGE_CANDIDATE_ROW_LIMIT}`,
    );

    expect(topScoreIndex).toBeGreaterThan(scoredIndex);
    expect(topScoreLimitOneIndex).toBeGreaterThan(topScoreIndex);
    expect(marginFilterIndex).toBeGreaterThan(topScoreLimitOneIndex);
    expect(backstopLimitIndex).toBeGreaterThan(marginFilterIndex);
  });

  it("applies the lexical minimum and sorts the strongest document/version witnesses before filling the row bound", async () => {
    const repository = new PassengerKnowledgeRepository();
    let capturedText = "";
    const executor: PassengerKnowledgeQueryExecutor = {
      query: async (text) => {
        capturedText = text;
        return { rows: [] };
      },
    };

    await repository.findApprovedCandidates(BOUND_SCOPE, "寵物政策", executor, 2);

    const eligibleIndex = capturedText.indexOf("eligible AS (");
    const groupPriorityIndex = capturedText.indexOf(
      "PARTITION BY scored.document_id, scored.version",
    );
    const minimumIndex = capturedText.indexOf("WHERE scored.match_score >= $11");
    const finalOrderIndex = capturedText.indexOf(
      "ORDER BY group_priority, match_score DESC, alias_hit DESC, document_id, version, ordinal",
    );

    expect(groupPriorityIndex).toBeGreaterThan(eligibleIndex);
    expect(minimumIndex).toBeGreaterThan(groupPriorityIndex);
    expect(finalOrderIndex).toBeGreaterThan(minimumIndex);
    expect(capturedText.lastIndexOf("LIMIT 2")).toBeGreaterThan(finalOrderIndex);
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

  it("rejects a limit too small to carry both conflict witnesses before calling the executor", async () => {
    const repository = new PassengerKnowledgeRepository();
    let called = false;
    const executor: PassengerKnowledgeQueryExecutor = {
      query: async () => {
        called = true;
        return { rows: [] };
      },
    };

    await expect(repository.findApprovedCandidates(BOUND_SCOPE, "寵物政策", executor, 0)).rejects.toThrow(
      /integer of at least two/,
    );
    await expect(
      repository.findApprovedCandidates(BOUND_SCOPE, "寵物政策", executor, 1),
    ).rejects.toThrow(/integer of at least two/);
    await expect(
      repository.findApprovedCandidates(BOUND_SCOPE, "寵物政策", executor, 1.5),
    ).rejects.toThrow(/integer of at least two/);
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
      query: mockQueryRows(() => [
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
      ]),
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
      query: mockQueryRows((text, values) => {
        capturedText = text;
        capturedValues = values ?? [];
        return [{ candidate_exists: true }];
      }),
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
    documentId: string = randomUUID(),
  ): Promise<string> {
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

  it("retires an approved version from an older ambient transaction", async () => {
    const documentId = randomUUID();
    const query = "舊交易撤回政策";
    const retirementScope: PassengerKnowledgeScopeContext = {
      ...scope,
      tenantId: "uv-rag-001-retirement-" + RUN,
    };
    const { version } = await repository.submitDocumentVersion({
      documentId,
      sourceUri: "docs/uv-rag-001-retirement-" + RUN + ".md",
      sourceHash: "sha256:retirement-source-" + RUN,
      contentHash: "sha256:retirement-document-" + RUN,
      tenantId: retirementScope.tenantId,
      lineId: null,
      serviceAreaId: null,
      productCode: null,
      language: retirementScope.language,
      title: "Ambient transaction retirement fixture",
      effectiveFrom: "2026-01-01T00:00:00Z",
      effectiveTo: null,
      createdBy: actor,
      chunks: [{
        ordinal: 0,
        heading: null,
        body: query,
        aliases: [query],
        contentHash: "sha256:retirement-chunk-" + RUN,
      }],
    });

    const retirementDb = new DatabaseService(pool);
    const approvalDb = new DatabaseService(pool);
    const retirementRepo = new PassengerKnowledgeRepository(retirementDb);
    const approvalRepo = new PassengerKnowledgeRepository(approvalDb);

    await retirementDb.withTransaction(async (retiringClient) => {
      await retiringClient.query("SET LOCAL statement_timeout = '5s'");
      const retirement = (await retiringClient.query<{ pid: number; started_at: string }>(
        "SELECT pg_backend_pid() AS pid, transaction_timestamp()::text AS started_at",
      )).rows[0]!;

      const approvalPid = await approvalDb.withTransaction(async (approvingClient) => {
        await approvingClient.query("SET LOCAL statement_timeout = '5s'");
        const { rows } = await approvingClient.query<{ pid: number }>(
          "SELECT pg_backend_pid() AS pid",
        );
        await approvalRepo.approveDocumentVersion(documentId, version, actor);
        return rows[0]!.pid;
      });
      expect(approvalPid).not.toBe(retirement.pid);

      // Approval has committed on a different connection. Retirement still
      // runs in the earlier transaction through DatabaseService's savepoint.
      const visible = await retirementRepo.findApprovedCandidates(retirementScope, query);
      expect(visible.map((candidate) => candidate.document.documentId)).toEqual([documentId]);
      await retirementRepo.retireDocumentVersion(documentId, version, actor);

      const { rows } = await retiringClient.query<{
        approval_after_transaction_start: boolean;
        retirement_after_approval: boolean;
        retirement_sequence_after_approval: boolean;
        approval_status: string;
      }>(
        "SELECT approved.occurred_at > $3::timestamptz AS approval_after_transaction_start, " +
          "retired.occurred_at > approved.occurred_at AS retirement_after_approval, " +
          "retired.sequence > approved.sequence AS retirement_sequence_after_approval, " +
          "status.approval_status " +
        "FROM passenger_knowledge.document_audit approved " +
        "JOIN passenger_knowledge.document_audit retired USING (document_id, version) " +
        "JOIN passenger_knowledge.document_version_status status USING (document_id, version) " +
        "WHERE document_id = $1 AND version = $2 " +
          "AND approved.action = 'approved' AND retired.action = 'retired'",
        [documentId, version, retirement.started_at],
      );
      expect(rows).toEqual([{
        approval_after_transaction_start: true,
        retirement_after_approval: true,
        retirement_sequence_after_approval: true,
        approval_status: "retired",
      }]);
    });

    const result = await new PassengerKnowledgeRetrievalService(retirementRepo).search(
      query,
      retirementScope,
    );
    expect(result).toEqual({ status: "no_answer", reason: "no_candidates_in_scope" });
  }, 30_000);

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
   * Review round 3 (chair feedback): the finding-2 test above only proves
   * sequential after-the-fact rejection (seal already committed, then a
   * chunk insert is attempted), and a prior version of this race test
   * hand-rolled the sealing side's lock+insert in raw SQL instead of
   * driving it through the real write path. This drives the race through
   * the actual `PassengerKnowledgeRepository.approveDocumentVersion` ->
   * `recordAuditTransition` code path (the real lock, the real status
   * check, the real audit insert, inside the real `DatabaseService`
   * transaction), concurrently with a raw chunk insert racing it -- so the
   * fix is proven against production code, not a hand-written analog of
   * it. The approve call's `COMMIT` is intercepted and held open via a
   * wrapped `Pool.connect()` (the same deferred-promise pattern
   * `tests/unit/tenant-booking-lifecycle-canonical-flow-20261015/*.hosted.test.ts`
   * uses) so the chunk insert can be started while the seal is genuinely
   * still in-flight, not merely before or after it.
   */
  it("review round 3: a concurrent chunk insert blocks on the real approveDocumentVersion write path's lock, then correctly rejects once it can see the committed seal", async () => {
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

    const entered = deferred();
    const holdCommit = deferred();
    const sealDatabase = new DatabaseService(
      {
        connect: async () => {
          const client = await pool.connect();
          return {
            query: async (text: string, values?: unknown[]) => {
              if (typeof text === "string" && text.trim() === "COMMIT") {
                entered.resolve();
                await holdCommit.promise;
              }
              return client.query(text, values as unknown[]);
            },
            release: () => client.release(),
          };
        },
      } as unknown as InstanceType<typeof Pool>,
    );
    const sealRepository = new PassengerKnowledgeRepository(sealDatabase);

    // No audit row exists yet for this (document_id, version), so the
    // view's `document_version_status` has no row and
    // `recordAuditTransition` defaults `currentStatus` to "draft" --
    // exactly `approveDocumentVersion`'s `expectedCurrentStatus`, so this
    // real write path legitimately seals a never-submitted version the
    // same way it would seal a freshly-submitted one.
    const approvePromise = sealRepository.approveDocumentVersion(documentId, version, actor);
    await entered.promise; // the real lock is held and the real audit row is inserted, uncommitted

    const chunkClient = await pool.connect();
    const chunkPidResult = await chunkClient.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid",
    );
    const chunkBackendPid = chunkPidResult.rows[0]!.pid;
    let committedHold = false;
    try {
      await chunkClient.query("BEGIN");
      // Observe the query right away. After COMMIT releases the lock its
      // rejection can arrive before the approval promise resumes.
      const chunkInsert = Promise.allSettled([
        chunkClient.query(
          `INSERT INTO passenger_knowledge.chunk (
             document_id, version, ordinal, heading, body, aliases, content_hash
           ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [documentId, version, 0, null, "chunk racing the real approve write path", [], `sha256:${RUN}-race-chunk`],
        ),
      ]);

      // Review round 4 fix (F7): instead of inferring "still blocked" from
      // elapsed wall-clock time (which a delayed query that starts *after*
      // `holdCommit.resolve()` could also satisfy, letting a broken,
      // unlocked guard appear to pass), poll a second connection's
      // `pg_blocking_pids` for the chunk insert's own backend PID until
      // Postgres itself reports another backend is holding it. This can
      // only be true while the real approve transaction's row lock is
      // actually held and the chunk insert is actually waiting on it.
      const watcher = await pool.connect();
      let blocked = false;
      try {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const blocking = await watcher.query<{ blocking_pids: number[] }>(
            "SELECT pg_blocking_pids($1) AS blocking_pids",
            [chunkBackendPid],
          );
          if ((blocking.rows[0]?.blocking_pids.length ?? 0) > 0) {
            blocked = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        watcher.release();
      }
      expect(blocked).toBe(true);

      holdCommit.resolve();
      committedHold = true;
      await approvePromise;

      const [insertion] = await chunkInsert;
      expect(insertion).toMatchObject({
        status: "rejected",
        reason: expect.objectContaining({
          message: expect.stringMatching(/already sealed/),
        }),
      });
    } finally {
      // Review round 4 fix (F7): if an assertion above threw before
      // `holdCommit.resolve()` ran, the real approve transaction would
      // otherwise stay open (holding its row lock) past this test,
      // potentially blocking later tests/fixtures sharing the same pool.
      // Always release it and let the approve call finish before
      // rolling back/releasing the chunk connection.
      if (!committedHold) {
        holdCommit.resolve();
      }
      await approvePromise.catch(() => {});
      await chunkClient.query("ROLLBACK").catch(() => {});
      chunkClient.release();
    }
  });

  /**
   * Review round 3 (chair feedback): a prior version of this fix bounded
   * `findApprovedCandidates` with a plain "top N by score" cut, which can
   * drop an equally-ranked alternate source once more than N rows tie near
   * the top -- exactly the failure mode this proves against, with more
   * near-top alternates (6) than the production default LIMIT would ever
   * need to protect against, all of which must still come back.
   * `queryChars` are ten mutually distinct characters so every adjacent
   * pair is a unique bigram: the full query shares all 9 with itself
   * (score 1.0, the true top), and a 9-character prefix shares exactly 8 of
   * them (score 8/9 ≈ 0.889), within
   * {@link PASSENGER_KNOWLEDGE_CONFLICT_SCORE_MARGIN} (0.15) of 1.0.
   */
  it("review round 3: keeps every source within the conflict margin of the true top score, not just an arbitrary top-ranked subset", async () => {
    const queryChars = ["子", "丑", "寅", "卯", "辰", "巳", "午", "未", "申", "酉"];
    const query = queryChars.join("");
    const fullBody = `${query} 完整命中版本。`;
    const nearTopBody = `${queryChars.slice(0, 9).join("")} 幾乎完整命中版本。`;

    const topDoc = await approvedDocument("margin-top", [], fullBody);
    const nearTopDocs: string[] = [];
    for (let i = 0; i < 6; i++) {
      nearTopDocs.push(await approvedDocument(`margin-near-${i}`, [], nearTopBody));
    }

    const candidates = await repository.findApprovedCandidates(scope, query);
    const documentIds = new Set(candidates.map((candidate) => candidate.document.documentId));

    expect(documentIds.has(topDoc)).toBe(true);
    for (const id of nearTopDocs) {
      expect(documentIds.has(id)).toBe(true);
    }
  });

  /**
   * Review round 3 (chair feedback): the same prior top-N cut could also
   * drop a lower-scoring *other version of the winning document itself* --
   * the exact row Review F1's "opposing current versions" conflict rule
   * needs. `v1` matches two of nine query bigrams, above the lexical
   * minimum but outside the conflict margin. The same-document rule
   * is what preserves it.
   */
  it("review round 3: keeps a lower-scoring other version of the top-scoring document even though its own score falls outside the conflict margin", async () => {
    const documentId = randomUUID();
    const queryChars = ["甲", "乙", "丙", "丁", "戊", "己", "庚", "辛", "壬", "癸"];
    const query = queryChars.join("");

    const v1 = await repository.submitDocumentVersion({
      documentId,
      sourceUri: `docs/uv-rag-001-bound-margin-v1-${RUN}.md`,
      sourceHash: `sha256:${RUN}-bound-margin-v1-src`,
      contentHash: `sha256:${RUN}-bound-margin-v1-content`,
      tenantId: scope.tenantId,
      lineId: null,
      serviceAreaId: null,
      productCode: null,
      language: scope.language,
      title: "review round 3 margin fixture v1 (weak)",
      effectiveFrom: "2026-01-01T00:00:00Z",
      effectiveTo: null,
      createdBy: actor,
      chunks: [
        {
          ordinal: 0,
          heading: null,
          body: `其他無關內容開頭 ${queryChars[0]}${queryChars[1]}${queryChars[2]} 其餘文字與查詢無關。`,
          aliases: [],
          contentHash: `sha256:${RUN}-bound-margin-v1-chunk`,
        },
      ],
    });
    await repository.approveDocumentVersion(documentId, v1.version, actor);

    const v2 = await repository.submitDocumentVersion({
      documentId,
      sourceUri: `docs/uv-rag-001-bound-margin-v2-${RUN}.md`,
      sourceHash: `sha256:${RUN}-bound-margin-v2-src`,
      contentHash: `sha256:${RUN}-bound-margin-v2-content`,
      tenantId: scope.tenantId,
      lineId: null,
      serviceAreaId: null,
      productCode: null,
      language: scope.language,
      title: "review round 3 margin fixture v2 (strong)",
      effectiveFrom: "2026-01-01T00:00:00Z",
      effectiveTo: null,
      createdBy: actor,
      chunks: [
        {
          ordinal: 0,
          heading: null,
          body: `${query} 完整命中。`,
          aliases: [],
          contentHash: `sha256:${RUN}-bound-margin-v2-chunk`,
        },
      ],
    });
    await repository.approveDocumentVersion(documentId, v2.version, actor);

    const candidates = await repository.findApprovedCandidates(scope, query);
    const versionsSeen = new Set(
      candidates
        .filter((candidate) => candidate.document.documentId === documentId)
        .map((candidate) => candidate.document.version),
    );

    expect(versionsSeen.has(v1.version)).toBe(true);
    expect(versionsSeen.has(v2.version)).toBe(true);
  });

  /**
   * Review round 4 fix (F4): reproduces the predecessor's exact failure
   * mode against a real, migrated Postgres with a small `limit` override
   * instead of thousands of rows -- `ORDER BY document_id, version,
   * ordinal LIMIT limit` kept rows from whichever (document_id, version)
   * sorted first, discarding the other source/version entirely once its
   * rows did not fit. Document A alone has more alias-exact chunks than
   * `limit`; document B has a single opposing alias-exact chunk. Both are
   * their own group, so the fixed query must return at least one row for
   * each regardless of how small `limit` is.
   */
  it("review round 4 (F4): a limit smaller than the total eligible row count never drops an entire opposing document/version group", async () => {
    const query = "喵嗷嗚哩噗嘶哞呱吱咻";
    const docA = randomUUID();
    const { version: versionA } = await repository.submitDocumentVersion({
      documentId: docA,
      sourceUri: `docs/uv-rag-001-cap-a-${RUN}.md`,
      sourceHash: `sha256:${RUN}-cap-a-src`,
      contentHash: `sha256:${RUN}-cap-a-content`,
      tenantId: scope.tenantId,
      lineId: null,
      serviceAreaId: null,
      productCode: null,
      language: scope.language,
      title: "review round 4 cap fixture (document A)",
      effectiveFrom: "2026-01-01T00:00:00Z",
      effectiveTo: null,
      createdBy: actor,
      chunks: Array.from({ length: 5 }, (_, ordinal) => ({
        ordinal,
        heading: null,
        body: `文件 A 第 ${ordinal} 段，與查詢無關的內容填充。`,
        aliases: [query],
        contentHash: `sha256:${RUN}-cap-a-chunk-${ordinal}`,
      })),
    });
    await repository.approveDocumentVersion(docA, versionA, actor);

    const docB = await approvedDocument("cap-b", [query], "文件 B 唯一一段，與查詢無關的內容填充。");

    const smallLimit = 2;
    const candidates = await repository.findApprovedCandidates(scope, query, undefined, smallLimit);
    const documentIds = new Set(candidates.map((candidate) => candidate.document.documentId));

    expect(candidates.length).toBeLessThanOrEqual(smallLimit);
    expect(documentIds.has(docA)).toBe(true);
    expect(documentIds.has(docB)).toBe(true);
  });

  /**
   * Review round 4 fix (F5): against a real Postgres, an alias-exact hit
   * and a perfect lexical hit from two different documents tie at score 1.
   * `top_score`'s tie-break must pick the same document production ranking
   * does (alias-exact first), or the "same document as top" clause
   * protects the wrong document and drops a lower-scoring other version of
   * the document production ranking actually keeps.
   */
  it("reports a conflict when qualifying source groups outnumber the evidence window", async () => {
    const query = "班次界限見證";
    for (const suffix of ["a", "b", "c"]) {
      await approvedDocument("group-overflow-" + suffix, [query], "需向客服確認");
    }

    const window = await repository.findApprovedCandidates(scope, query, undefined, 2);
    expect(window).toHaveLength(2);
    expect(new Set(window.map((row) => row.document.documentId)).size).toBe(2);
    expect(retrievePassengerKnowledge(query, window, scope).status).toBe("conflict");
  });

  it("review round 4 (F5): preserves a lower-scoring other version of the document SQL's top-score tie-break identifies, matching production's alias-exact priority", async () => {
    const query = "噹叮鈴鐺鏘鏗鐘鼓鑔鈲";
    // Review round 5 fix (F8): ordered so `lexicalDoc` sorts *first* --
    // without the F5 `alias_hit DESC` tie-break, `top_score`'s old plain
    // `document_id` tie-break would have (wrongly) picked this document as
    // "top", not `aliasDocId`, which would make the margin check below
    // drop `aliasV2` instead of keeping it via the same-document bypass.
    const lexicalDoc = await approvedDocument(
      "tie-lexical",
      [],
      `${query} 完整命中但此文件沒有別名。`,
      orderedUuid("0"),
    );

    const aliasDocId = orderedUuid("2");
    const { version: aliasV1 } = await repository.submitDocumentVersion({
      documentId: aliasDocId,
      sourceUri: `docs/uv-rag-001-tie-alias-v1-${RUN}.md`,
      sourceHash: `sha256:${RUN}-tie-alias-v1-src`,
      contentHash: `sha256:${RUN}-tie-alias-v1-content`,
      tenantId: scope.tenantId,
      lineId: null,
      serviceAreaId: null,
      productCode: null,
      language: scope.language,
      title: "review round 4 tie fixture (alias v1)",
      effectiveFrom: "2026-01-01T00:00:00Z",
      effectiveTo: null,
      createdBy: actor,
      chunks: [
        {
          ordinal: 0,
          heading: null,
          body: "與查詢字詞完全無關的內容。",
          aliases: [query],
          contentHash: `sha256:${RUN}-tie-alias-v1-chunk`,
        },
      ],
    });
    await repository.approveDocumentVersion(aliasDocId, aliasV1, actor);

    const { version: aliasV2 } = await repository.submitDocumentVersion({
      documentId: aliasDocId,
      sourceUri: `docs/uv-rag-001-tie-alias-v2-${RUN}.md`,
      sourceHash: `sha256:${RUN}-tie-alias-v2-src`,
      contentHash: `sha256:${RUN}-tie-alias-v2-content`,
      tenantId: scope.tenantId,
      lineId: null,
      serviceAreaId: null,
      productCode: null,
      language: scope.language,
      title: "review round 4 tie fixture (weak v2)",
      effectiveFrom: "2026-01-01T00:00:00Z",
      effectiveTo: null,
      createdBy: actor,
      chunks: [
        {
          // Review round 5 fix (F8): a 3-character (2-bigram) prefix scores
          // 2/9 ≈ 0.222, above `LEXICAL_MIN_SCORE` (0.2) -- the former
          // 2-character (1-bigram) prefix scored 1/9 ≈ 0.111, which the
          // real scorer and `findApprovedCandidates`'s own
          // `scored.match_score >= $11` bound both reject before this test
          // could ever observe it, regardless of the same-document bypass.
          ordinal: 0,
          heading: null,
          body: `其他內容開頭 ${query[0]}${query[1]}${query[2]}，其餘與查詢無關。`,
          aliases: [],
          contentHash: `sha256:${RUN}-tie-alias-v2-chunk`,
        },
      ],
    });
    await repository.approveDocumentVersion(aliasDocId, aliasV2, actor);

    const candidates = await repository.findApprovedCandidates(scope, query);
    const documentIds = new Set(candidates.map((candidate) => candidate.document.documentId));
    const aliasDocVersionsSeen = new Set(
      candidates
        .filter((candidate) => candidate.document.documentId === aliasDocId)
        .map((candidate) => candidate.document.version),
    );

    expect(documentIds.has(lexicalDoc)).toBe(true);
    expect(aliasDocVersionsSeen.has(aliasV1)).toBe(true);
    expect(aliasDocVersionsSeen.has(aliasV2)).toBe(true);
  });

  /**
   * Review round 5 fix (F9): against a real Postgres, a single-character
   * query's lone gram (`lexicalQueryBigrams`'s length-1 case) must only
   * match a row whose entire heading+body collapses to that one character
   * -- not any row that merely *contains* it as a substring somewhere in a
   * longer text. Before this fix, SQL's `position()` substring check scored
   * `decoy` as a false-positive hit of 1, identical to the legitimate
   * alias (`a`) and lexical (`b`) matches; with a small row cap this could
   * crowd `b` out entirely even though the real JS scorer never matches it
   * at all (`charBigrams` on a body longer than one character never
   * produces a length-1 gram for the single-character query to match).
   * `decoy` is given the UUID ordered *between* `a` and `b` so the former
   * bug (which tied all three at score 1, then broke the tie by
   * `document_id` ascending) would have kept `a`/`decoy` and dropped `b`
   * under a cap of two; the fix excludes `decoy` from the scored
   * population entirely, so `a`/`b` survive regardless of the cap or UUID
   * order.
   */
  it("review round 5 (F9): a single-character query only matches a row whose text is exactly that character, not a substring of a longer row", async () => {
    const query = "犬";

    const docA = await approvedDocument("single-char-alias", [query], "寵物須使用提籠", orderedUuid("0"));
    const docDecoy = await approvedDocument("single-char-decoy", [], "犬隻政策", orderedUuid("1"));
    const docB = await approvedDocument("single-char-lexical", [], query, orderedUuid("2"));

    const candidates = await repository.findApprovedCandidates(scope, query, undefined, 2);
    const documentIds = new Set(candidates.map((candidate) => candidate.document.documentId));

    expect(candidates).toHaveLength(2);
    expect(documentIds.has(docA)).toBe(true);
    expect(documentIds.has(docB)).toBe(true);
    expect(documentIds.has(docDecoy)).toBe(false);

    const result = retrievePassengerKnowledge(query, candidates, scope);
    expect(result.status).toBe("conflict");
    if (result.status === "conflict") {
      expect(new Set(result.conflictingDocumentIds)).toEqual(new Set([docA, docB]));
    }
  });

  /**
   * Review round 4 fix (F6): against a real Postgres, an alias stored with
   * leading/trailing tab characters must still exact-match a query for the
   * trimmed alias text, the same way `searchCandidatesLexical`'s JS
   * `.trim()` already does. The chunk body shares no bigram with the query
   * at all, so only a correct alias match (not bigram overlap) can surface
   * this row.
   */
  it.each([
    { source: "alias", query: "喳喓歆", body: "內容與別名沒有重疊的詞", aliases: ["\ufeff喳喓歆\u00a0"] },
    { source: "lexical", query: "緲噯", body: "緲\ufeff\u00a0噯", aliases: [] },
  ])("keeps a full $source match when corpus whitespace differs from the database locale", async ({
    source,
    query,
    body,
    aliases,
  }) => {
    const documentId = await approvedDocument("whitespace-" + source, aliases, body);
    const service = new PassengerKnowledgeRetrievalService(repository);

    const result = await service.search(query, scope);

    expect(result).toMatchObject({
      status: "grounded",
      evidence: [expect.objectContaining({ documentId, version: 1, score: 1 })],
    });
  });

  it("review round 4 (F6): an alias padded with tabs/newlines is matched the same way production's JS trim() matches it", async () => {
    const query = "喳嗶叮咚";
    const docId = await approvedDocument(
      "tab-alias",
      [`\t\n${query}\t\n`],
      "此段內容與查詢字詞完全沒有重疊的別名測試文字。",
    );

    const candidates = await repository.findApprovedCandidates(scope, query);
    const documentIds = new Set(candidates.map((candidate) => candidate.document.documentId));

    expect(documentIds.has(docId)).toBe(true);
  });
});
