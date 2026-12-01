import { randomUUID } from "node:crypto";

import { Injectable, Logger, Optional } from "@nestjs/common";
import type { PoolClient, QueryResultRow } from "pg";

import { ApiRequestError } from "../../common/api-envelope";
import { DatabaseService } from "../../common/db";

import {
  lexicalQueryBigrams,
  normalizeLexicalQuery,
} from "./passenger-knowledge-lexical-search";
import {
  PASSENGER_KNOWLEDGE_VISIBILITY,
  type PassengerKnowledgeApprovalStatus,
  type PassengerKnowledgeAuditAction,
  type PassengerKnowledgeCandidate,
  type PassengerKnowledgeScopeContext,
} from "./passenger-knowledge.types";

export type PassengerKnowledgeQueryExecutor = {
  query<T extends QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ rows: T[] }>;
};

type CandidateRow = {
  document_id: string;
  version: number;
  source_uri: string;
  source_hash: string;
  content_hash: string;
  tenant_id: string;
  line_id: string | null;
  service_area_id: string | null;
  product_code: string | null;
  language: string;
  visibility: string;
  title: string;
  effective_from: string | Date;
  effective_to: string | Date | null;
  created_at: string | Date;
  created_by: string;
  approval_status: PassengerKnowledgeApprovalStatus;
  approved_by: string | null;
  approved_at: string | Date | null;
  last_reviewed_at: string | Date | null;
  chunk_id: string;
  ordinal: number;
  heading: string | null;
  body: string;
  aliases: string[] | null;
  chunk_content_hash: string;
};

/**
 * Review round 2 fix: `node-postgres` parses `timestamptz` columns into
 * `Date` instances, not the ISO strings the `PassengerKnowledgeCandidate`/
 * `PassengerKnowledgeEvidence` contracts declare. Every timestamptz field
 * read off a `CandidateRow` must go through this before it reaches the
 * response/evidence boundary.
 */
function toIsoString(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toIsoStringOrNull(value: string | Date | null): string | null {
  return value === null ? null : toIsoString(value);
}

function mapCandidateRow(row: CandidateRow): PassengerKnowledgeCandidate {
  return {
    document: {
      documentId: row.document_id,
      version: row.version,
      sourceUri: row.source_uri,
      sourceHash: row.source_hash,
      contentHash: row.content_hash,
      tenantId: row.tenant_id,
      lineId: row.line_id,
      serviceAreaId: row.service_area_id,
      productCode: row.product_code,
      language: row.language,
      visibility: PASSENGER_KNOWLEDGE_VISIBILITY,
      title: row.title,
      effectiveFrom: toIsoString(row.effective_from),
      effectiveTo: toIsoStringOrNull(row.effective_to),
      approvalStatus: row.approval_status,
      approvedBy: row.approved_by,
      approvedAt: toIsoStringOrNull(row.approved_at),
      lastReviewedAt: toIsoStringOrNull(row.last_reviewed_at),
      createdAt: toIsoString(row.created_at),
      createdBy: row.created_by,
    },
    chunk: {
      chunkId: row.chunk_id,
      documentId: row.document_id,
      version: row.version,
      ordinal: row.ordinal,
      heading: row.heading,
      body: row.body,
      aliases: row.aliases ?? [],
      contentHash: row.chunk_content_hash,
    },
  };
}

/**
 * UV-RAG-001 concurrency/bound fix: default cap on the rows
 * `findApprovedCandidates` can return for a single query. The alias/bigram
 * predicate is deliberately loose (any *one* shared 2-character gram), so a
 * common gram alone could otherwise match every chunk in a tenant's entire
 * approved, in-scope corpus and hand all of them to the JS scorer -- a
 * resource bound, not a correctness one on its own, but an unbounded one.
 * This default is generous relative to a single resolved scope (tenant +
 * line + service area + product + language + effective window) in a
 * governed, admin-curated corpus, and callers that need a smaller bound
 * (e.g. tests) can override it.
 */
export const PASSENGER_KNOWLEDGE_CANDIDATE_ROW_LIMIT = 200;

export interface SubmitPassengerKnowledgeChunkInput {
  readonly ordinal: number;
  readonly heading: string | null;
  readonly body: string;
  readonly aliases: readonly string[];
  readonly contentHash: string;
}

export interface SubmitPassengerKnowledgeDocumentInput {
  readonly documentId?: string;
  readonly sourceUri: string;
  readonly sourceHash: string;
  readonly contentHash: string;
  readonly tenantId: string;
  readonly lineId: string | null;
  readonly serviceAreaId: string | null;
  readonly productCode: string | null;
  readonly language: string;
  readonly title: string;
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
  readonly createdBy: string;
  readonly chunks: readonly SubmitPassengerKnowledgeChunkInput[];
}

/**
 * Repository for the UV-RAG-001 passenger corpus (infra/migrations V0145).
 * Mirrors the `VoiceBookingRepository` convention (UV-EXEC-003): a
 * free-standing `@Injectable` built ahead of any controller wiring, whose
 * writes/reads require a live Postgres connection (`isEnabled()`), which
 * this VM does not run. The SQL these methods build is still exercised by
 * this task's unit tests against the injected `PassengerKnowledgeQueryExecutor`
 * port -- a synthetic row source, no Postgres -- which checks the exact
 * query text/bind params `findApprovedCandidates`/`hasApprovedCandidatesInScope`
 * send and that `mapCandidateRow` normalizes a pg-driver `Date` correctly;
 * `passenger-knowledge-retrieval.service.ts` separately exports the DB-free
 * ranking function for the candidates those queries would return. Actually
 * running the SQL/triggers against a live Postgres (index usage, the V0145
 * chunk-seal trigger, concurrent-transaction behavior) is verified by
 * authorized hosted CI per required_acceptance.
 */
@Injectable()
export class PassengerKnowledgeRepository {
  private readonly logger = new Logger(PassengerKnowledgeRepository.name);

  constructor(@Optional() private readonly databaseService?: DatabaseService) {}

  isEnabled() {
    return this.databaseService?.isEnabled() ?? false;
  }

  private requireDatabase(): DatabaseService {
    if (!this.isEnabled()) {
      throw new Error("DATABASE_URL is not configured");
    }
    return this.databaseService!;
  }

  private static readonly SCOPE_PREDICATE = `
         dvs.approval_status = 'approved'
         AND dv.visibility = 'passenger'
         AND dv.tenant_id = $1
         AND dv.language = $2
         AND (dv.line_id IS NULL OR dv.line_id = $3)
         AND (dv.service_area_id IS NULL OR dv.service_area_id = $4)
         AND (dv.product_code IS NULL OR dv.product_code = $5)
         AND dv.effective_from <= $6
         AND (dv.effective_to IS NULL OR dv.effective_to > $6)`;

  private static scopeParams(scope: PassengerKnowledgeScopeContext): unknown[] {
    return [
      scope.tenantId,
      scope.language,
      scope.lineId,
      scope.serviceAreaId,
      scope.productCode,
      scope.asOf.toISOString(),
    ];
  }

  /**
   * Review round 2 fix: this used to load every approved, scope-matching
   * chunk and let the JS lexical scorer (`searchCandidatesLexical`) decide
   * relevance -- unbounded by `query`. Trust-scope predicates (SD §4 step 1)
   * still run first and unchanged; the added predicate narrows rows to the
   * ones `searchCandidatesLexical` could ever score above zero for: an
   * exact alias substring match, or sharing at least one of the query's
   * character bigrams with the chunk's heading+body
   * ({@link lexicalQueryBigrams} / `passenger-knowledge-lexical-search.ts`
   * computes the identical bigrams the JS scorer would). Because that
   * predicate is a provable superset of the JS scorer's own match
   * condition, no candidate that could contribute a grounded answer or an
   * authoritative source conflict is ever dropped by this bound -- only
   * rows the JS scorer would give a zero/undefined score to regardless.
   * Ranking itself (alias-exact vs lexical, conflict-margin detection)
   * stays entirely in `passenger-knowledge-retrieval.service.ts`; this
   * query only narrows which rows reach it.
   *
   * Review round 3 fix: the predicate above still has no bound on how many
   * rows it can return (only the per-row latest-approval LATERAL subquery
   * carried a `LIMIT`) -- a common gram can match an entire corpus. The
   * `ORDER BY` added below ranks rows by the *exact* criteria
   * `searchCandidatesLexical` uses, in the same priority: an alias-exact
   * hit (score 1, `findExactAliasMatch`) always outranks a lexical hit, and
   * among lexical hits, more distinct matched bigrams means a strictly
   * higher score for the *same* query (score = matched/total, and `total`
   * -- the query's own gram count -- is identical across every row for one
   * call). So this SQL ordering is a monotonic proxy for the JS score, and
   * the `LIMIT` after it can only ever drop rows that score at or below
   * every row it keeps: it can never discard a stronger match, nor a
   * same-or-higher-scoring conflicting source, in favor of a weaker one.
   * The `(document_id, version, ordinal)` tiebreak only orders rows already
   * tied on both ranking criteria, so it never reorders a true ranking or
   * widens/narrows tenant/scope -- the trust-scope predicate above is
   * unchanged and still runs first. `limit` defaults to
   * {@link PASSENGER_KNOWLEDGE_CANDIDATE_ROW_LIMIT}; tests pass a smaller
   * value so high-cardinality behavior is verifiable without seeding
   * hundreds of fixture rows.
   */
  async findApprovedCandidates(
    scope: PassengerKnowledgeScopeContext,
    query: string,
    executor?: PassengerKnowledgeQueryExecutor,
    limit: number = PASSENGER_KNOWLEDGE_CANDIDATE_ROW_LIMIT,
  ): Promise<PassengerKnowledgeCandidate[]> {
    const normalizedQuery = normalizeLexicalQuery(query);
    if (normalizedQuery.length === 0) {
      return [];
    }
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new Error("findApprovedCandidates: limit must be a positive integer");
    }
    const bigrams = lexicalQueryBigrams(query);

    const result = await (executor ?? this.requireDatabase()).query<CandidateRow>(
      `SELECT
         dv.document_id,
         dv.version,
         dv.source_uri,
         dv.source_hash,
         dv.content_hash,
         dv.tenant_id,
         dv.line_id,
         dv.service_area_id,
         dv.product_code,
         dv.language,
         dv.visibility,
         dv.title,
         dv.effective_from,
         dv.effective_to,
         dv.created_at,
         dv.created_by,
         dvs.approval_status,
         approval.actor AS approved_by,
         approval.occurred_at AS approved_at,
         dvs.status_changed_at AS last_reviewed_at,
         c.chunk_id,
         c.ordinal,
         c.heading,
         c.body,
         c.aliases,
         c.content_hash AS chunk_content_hash
       FROM passenger_knowledge.document_version dv
       JOIN passenger_knowledge.document_version_status dvs
         ON dvs.document_id = dv.document_id AND dvs.version = dv.version
       JOIN passenger_knowledge.chunk c
         ON c.document_id = dv.document_id AND c.version = dv.version
       LEFT JOIN LATERAL (
         SELECT actor, occurred_at
         FROM passenger_knowledge.document_audit da
         WHERE da.document_id = dv.document_id
           AND da.version = dv.version
           AND da.action = 'approved'
         ORDER BY da.sequence DESC
         LIMIT 1
       ) approval ON true
       WHERE${PassengerKnowledgeRepository.SCOPE_PREDICATE}
         AND (
           EXISTS (
             SELECT 1 FROM unnest(c.aliases) AS alias
             WHERE length(btrim(lower(alias))) > 0
               AND strpos($7, btrim(lower(alias))) > 0
           )
           OR EXISTS (
             SELECT 1 FROM unnest($8::text[]) AS gram
             WHERE position(
               gram IN regexp_replace(lower(coalesce(c.heading, '') || ' ' || c.body), '\\s+', '', 'g')
             ) > 0
           )
         )
       ORDER BY
         (
           EXISTS (
             SELECT 1 FROM unnest(c.aliases) AS alias
             WHERE length(btrim(lower(alias))) > 0
               AND strpos($7, btrim(lower(alias))) > 0
           )
         ) DESC,
         (
           SELECT count(DISTINCT gram)
           FROM unnest($8::text[]) AS gram
           WHERE position(
             gram IN regexp_replace(lower(coalesce(c.heading, '') || ' ' || c.body), '\\s+', '', 'g')
           ) > 0
         ) DESC,
         dv.document_id, dv.version, c.ordinal
       LIMIT ${limit}`,
      [...PassengerKnowledgeRepository.scopeParams(scope), normalizedQuery, bigrams],
    );

    return result.rows.map(mapCandidateRow);
  }

  /**
   * Review round 2 fix: disambiguates the two `no_answer` reasons once
   * {@link findApprovedCandidates}'s query-bounded SQL returns zero rows.
   * Trust-scope predicates only (no lexical/alias bound) -- a cheap
   * existence probe, run only on the empty-result path, never in place of
   * the bounded query above.
   */
  async hasApprovedCandidatesInScope(
    scope: PassengerKnowledgeScopeContext,
    executor?: PassengerKnowledgeQueryExecutor,
  ): Promise<boolean> {
    const result = await (executor ?? this.requireDatabase()).query<{ candidate_exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM passenger_knowledge.document_version dv
         JOIN passenger_knowledge.document_version_status dvs
           ON dvs.document_id = dv.document_id AND dvs.version = dv.version
         JOIN passenger_knowledge.chunk c
           ON c.document_id = dv.document_id AND c.version = dv.version
         WHERE${PassengerKnowledgeRepository.SCOPE_PREDICATE}
       ) AS candidate_exists`,
      PassengerKnowledgeRepository.scopeParams(scope),
    );

    return result.rows[0]?.candidate_exists ?? false;
  }

  /** Inserts a new (documentId, version) with a 'submitted' audit row -- a draft until approved. */
  async submitDocumentVersion(
    input: SubmitPassengerKnowledgeDocumentInput,
  ): Promise<{ documentId: string; version: number }> {
    const db = this.requireDatabase();

    return db.withTransaction(async (client: PoolClient) => {
      const documentId = input.documentId ?? randomUUID();

      const versionResult = await client.query<{ next_version: number }>(
        `SELECT COALESCE(MAX(version), 0) + 1 AS next_version
         FROM passenger_knowledge.document_version
         WHERE document_id = $1`,
        [documentId],
      );
      const version = versionResult.rows[0]!.next_version;

      await client.query(
        `INSERT INTO passenger_knowledge.document_version (
           document_id, version, source_uri, source_hash, content_hash,
           tenant_id, line_id, service_area_id, product_code, language,
           title, effective_from, effective_to, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          documentId,
          version,
          input.sourceUri,
          input.sourceHash,
          input.contentHash,
          input.tenantId,
          input.lineId,
          input.serviceAreaId,
          input.productCode,
          input.language,
          input.title,
          input.effectiveFrom,
          input.effectiveTo,
          input.createdBy,
        ],
      );

      for (const chunk of input.chunks) {
        await client.query(
          `INSERT INTO passenger_knowledge.chunk (
             document_id, version, ordinal, heading, body, aliases, content_hash
           ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            documentId,
            version,
            chunk.ordinal,
            chunk.heading,
            chunk.body,
            chunk.aliases,
            chunk.contentHash,
          ],
        );
      }

      await client.query(
        `INSERT INTO passenger_knowledge.document_audit (document_id, version, action, actor)
         VALUES ($1, $2, 'submitted', $3)`,
        [documentId, version, input.createdBy],
      );

      return { documentId, version };
    });
  }

  private async recordAuditTransition(
    documentId: string,
    version: number,
    action: PassengerKnowledgeAuditAction,
    expectedCurrentStatus: PassengerKnowledgeApprovalStatus | "draft",
    actor: string,
    reason?: string,
  ): Promise<void> {
    const db = this.requireDatabase();

    await db.withTransaction(async (client: PoolClient) => {
      // Review F3 fix: lock this (document_id, version)'s row before
      // reading its status, so two concurrent governance transitions on the
      // same version (e.g. one actor approving while another retires) are
      // serialized rather than both reading the same pre-transition status
      // under READ COMMITTED and both believing their expected-status check
      // passed. `document_version` is append-only (no UPDATE/DELETE), so
      // this lock never conflicts with the append-only trigger -- it only
      // blocks a concurrent `FOR UPDATE` on the same row until the holder's
      // transaction (including this status check + audit insert) commits.
      await client.query(
        `SELECT 1 FROM passenger_knowledge.document_version
         WHERE document_id = $1 AND version = $2 FOR UPDATE`,
        [documentId, version],
      );

      const statusResult = await client.query<{ approval_status: string }>(
        `SELECT approval_status
         FROM passenger_knowledge.document_version_status
         WHERE document_id = $1 AND version = $2`,
        [documentId, version],
      );
      const currentStatus = statusResult.rows[0]?.approval_status ?? "draft";

      if (currentStatus !== expectedCurrentStatus) {
        throw new ApiRequestError(
          409,
          "PASSENGER_KNOWLEDGE_INVALID_TRANSITION",
          `Cannot apply '${action}' to document ${documentId} v${version}: current status is '${currentStatus}', expected '${expectedCurrentStatus}'.`,
          { documentId, version, action, currentStatus },
        );
      }

      await client.query(
        `INSERT INTO passenger_knowledge.document_audit (document_id, version, action, actor, reason)
         VALUES ($1, $2, $3, $4, $5)`,
        [documentId, version, action, actor, reason ?? null],
      );
    });
  }

  async approveDocumentVersion(
    documentId: string,
    version: number,
    actor: string,
    reason?: string,
  ): Promise<void> {
    await this.recordAuditTransition(documentId, version, "approved", "draft", actor, reason);
  }

  async rejectDocumentVersion(
    documentId: string,
    version: number,
    actor: string,
    reason?: string,
  ): Promise<void> {
    await this.recordAuditTransition(documentId, version, "rejected", "draft", actor, reason);
  }

  async retireDocumentVersion(
    documentId: string,
    version: number,
    actor: string,
    reason?: string,
  ): Promise<void> {
    await this.recordAuditTransition(documentId, version, "retired", "approved", actor, reason);
  }
}
