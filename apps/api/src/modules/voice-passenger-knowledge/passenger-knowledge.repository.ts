import { randomUUID } from "node:crypto";

import { Injectable, Logger, Optional } from "@nestjs/common";
import type { PoolClient, QueryResultRow } from "pg";

import { ApiRequestError } from "../../common/api-envelope";
import { DatabaseService } from "../../common/db";

import {
  LEXICAL_MIN_SCORE,
  lexicalQueryBigrams,
  normalizeLexicalQuery,
} from "./passenger-knowledge-lexical-search";
import {
  PASSENGER_KNOWLEDGE_CONFLICT_SCORE_MARGIN,
  PASSENGER_KNOWLEDGE_VISIBILITY,
  type PassengerKnowledgeApprovalStatus,
  type PassengerKnowledgeAuditAction,
  type PassengerKnowledgeCandidate,
  type PassengerKnowledgeChunk,
  type PassengerKnowledgeDocumentAudit,
  type PassengerKnowledgeDocumentDetail,
  type PassengerKnowledgeDocumentSummary,
  type PassengerKnowledgeDocumentVersion,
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
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function toIsoStringOrNull(value: string | Date | null): string | null {
  return value === null ? null : toIsoString(value);
}

function mapDocumentVersionRow(
  row: Omit<
    CandidateRow,
    | "chunk_id"
    | "ordinal"
    | "heading"
    | "body"
    | "aliases"
    | "chunk_content_hash"
  >,
): PassengerKnowledgeDocumentVersion {
  return {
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
  };
}

function mapCandidateRow(row: CandidateRow): PassengerKnowledgeCandidate {
  return {
    document: mapDocumentVersionRow(row),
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

// The whitespace used by JavaScript trim() and the lexical scorer's /\s/.
// Pass it explicitly so the SQL prefilter uses the same characters in every database locale.
const LEXICAL_WHITESPACE_CHARACTERS =
  "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

/** Maximum number of evidence candidates returned to the retrieval service. */

export const PASSENGER_KNOWLEDGE_CANDIDATE_ROW_LIMIT = 2000;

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
   * carried a `LIMIT`) -- a common gram can match an entire corpus. A plain
   * "rank by score, take the top N" cut is *not* a safe fix on its own: it
   * can drop an equally-ranked alternate source that `retrievePassengerKnowledge`
   * needs to detect a cross-document conflict (if more than N rows are tied
   * near the top), and it can drop a lower-scoring *other version of the
   * very document that wins* -- which Review F1's "opposing current
   * versions" rule must see regardless of that other version's score. Both
   * would make a case that should be `conflict` come back `grounded`
   * instead.
   *
   * Correct fix: compute each row's score with the *exact* formula
   * `searchCandidatesLexical` uses (`scored` CTE: alias-exact hit -> 1.0,
   * else distinct-matched-bigrams / distinct-query-bigrams -- the same
   * denominator `new Set(charBigrams(...)).size` computes), find the single
   * true top score across the *entire* matching population (`top_score`
   * CTE, not a sampled page of it), and keep every row that is either
   * within {@link PASSENGER_KNOWLEDGE_CONFLICT_SCORE_MARGIN} of that true
   * top score (so no cross-document conflict candidate is ever missed,
   * no matter how many rows tie there) or belongs to the same document as
   * the top row (so every other version of the winning document is always
   * present for the F1 check, whatever its own score).
   *
   * Rank each document/version separately, then return each group's best
   * match before any additional chunks. The global score and alias tie
   * order keeps the winner first. If any other eligible group exists, the
   * next leading row establishes a conflict with that winner: it matches
   * another version of the same document or is within the conflict margin.
   * A limit of at least two therefore preserves the conflict decision even
   * when the number of groups exceeds the evidence window. The lexical
   * minimum applies before rows can participate in this selection.

   * Review round 4 fix (F5): `top_score`'s own tie-break now matches
   * `searchCandidatesLexical`'s (`alias_hit DESC` before `document_id`), so
   * when an alias-exact hit and a perfect lexical hit from two different
   * documents tie at score 1, SQL picks the same document as the real
   * scorer does. Before this fix, SQL could pick the *other* document as
   * "top", so the same-document-as-top clause protected the wrong
   * document and could drop a lower-scoring other version of the document
   * production ranking actually keeps.
   *
   * Review round 5 fix (F9): `bigram_hit_count`'s length-1 gram case no
   * longer uses `position()` substring search, which scored any row whose
   * heading+body merely *contained* that single character anywhere as a
   * false-positive hit of 1 -- for a common character this could crowd
   * thousands of unrelated rows into the row cap ahead of a real match.
   * It now requires the row's entire normalized heading+body to equal that
   * one character, mirroring `lexicalQueryBigrams`/`charBigrams`'s own
   * length-1 rule so the SQL prefilter stays a true superset of the real
   * scorer at every gram length, not just length >= 2.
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
    if (!Number.isSafeInteger(limit) || limit < 2) {
      throw new Error(
        "findApprovedCandidates: limit must be an integer of at least two",
      );
    }
    const bigrams = lexicalQueryBigrams(query);
    // Matches `searchCandidatesLexical`'s own denominator exactly: that
    // function scores against `new Set(charBigrams(normalizedQuery))`, a
    // *distinct* gram count, not the raw (possibly repeat-containing) array
    // `lexicalQueryBigrams` returns.
    const distinctBigramCount = new Set(bigrams).size;

    const result = await (
      executor ?? this.requireDatabase()
    ).query<CandidateRow>(
      `WITH scope_matches AS (
         SELECT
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
           c.content_hash AS chunk_content_hash,
           EXISTS (
             SELECT 1 FROM unnest(c.aliases) AS alias
             WHERE strpos($7, NULLIF(btrim(lower(alias), $12), '')) > 0
           ) AS alias_hit,
           (
             SELECT count(DISTINCT gram)
             FROM unnest($8::text[]) AS gram
             WHERE CASE
               -- Review round 5 fix (F9): lexicalQueryBigrams only ever
               -- emits a length-1 gram when the *query itself* collapses to
               -- a single character, and charBigrams applies that same
               -- length-1 rule to the stored text -- so the real scorer can
               -- match a length-1 gram only against a heading+body that is
               -- *itself* exactly that one character after whitespace is
               -- stripped, never a one-character substring inside a longer
               -- text. A plain position() substring search would count
               -- any text containing that character anywhere as a hit,
               -- which is not a safe superset of the real scorer at this
               -- length -- it can inflate an unrelated row's score to 1 and
               -- let it crowd a true match out of the row cap.
               WHEN length(gram) = 1 THEN
                 translate(lower(coalesce(c.heading, '') || ' ' || c.body), $12, '') = gram
               ELSE
                 position(
                   gram IN translate(lower(coalesce(c.heading, '') || ' ' || c.body), $12, '')
                 ) > 0
             END
           ) AS bigram_hit_count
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
       ),
       scored AS (
         SELECT *,
           CASE WHEN alias_hit THEN 1.0 ELSE bigram_hit_count::float8 / $9 END AS match_score
         FROM scope_matches
         WHERE alias_hit OR bigram_hit_count > 0
       ),
       top_score AS (
         SELECT document_id, match_score
         FROM scored
         ORDER BY match_score DESC, alias_hit DESC, document_id, version, ordinal
         LIMIT 1
       ),
       eligible AS (
         SELECT scored.*,
           ROW_NUMBER() OVER (
             PARTITION BY scored.document_id, scored.version
             ORDER BY scored.match_score DESC, scored.alias_hit DESC, scored.ordinal
           ) AS group_priority
         FROM scored
         CROSS JOIN top_score
         WHERE scored.match_score >= $11
           AND (
             top_score.match_score - scored.match_score <= $10
             OR scored.document_id = top_score.document_id
           )
       )
       SELECT
         document_id,
         version,
         source_uri,
         source_hash,
         content_hash,
         tenant_id,
         line_id,
         service_area_id,
         product_code,
         language,
         visibility,
         title,
         effective_from,
         effective_to,
         created_at,
         created_by,
         approval_status,
         approved_by,
         approved_at,
         last_reviewed_at,
         chunk_id,
         ordinal,
         heading,
         body,
         aliases,
         chunk_content_hash
       FROM eligible
       ORDER BY group_priority, match_score DESC, alias_hit DESC, document_id, version, ordinal
       LIMIT ${limit}`,
      [
        ...PassengerKnowledgeRepository.scopeParams(scope),
        normalizedQuery,
        bigrams,
        distinctBigramCount,
        PASSENGER_KNOWLEDGE_CONFLICT_SCORE_MARGIN,
        LEXICAL_MIN_SCORE,
        LEXICAL_WHITESPACE_CHARACTERS,
      ],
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
    const result = await (executor ?? this.requireDatabase()).query<{
      candidate_exists: boolean;
    }>(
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
    await this.recordAuditTransition(
      documentId,
      version,
      "approved",
      "draft",
      actor,
      reason,
    );
  }

  async rejectDocumentVersion(
    documentId: string,
    version: number,
    actor: string,
    reason?: string,
  ): Promise<void> {
    await this.recordAuditTransition(
      documentId,
      version,
      "rejected",
      "draft",
      actor,
      reason,
    );
  }

  async retireDocumentVersion(
    documentId: string,
    version: number,
    actor: string,
    reason?: string,
  ): Promise<void> {
    await this.recordAuditTransition(
      documentId,
      version,
      "retired",
      "approved",
      actor,
      reason,
    );
  }

  async listDocumentVersions(
    filter: {
      tenantId?: string;
      language?: string;
      approvalStatus?: PassengerKnowledgeApprovalStatus;
      limit?: number;
    } = {},
    executor?: PassengerKnowledgeQueryExecutor,
  ): Promise<PassengerKnowledgeDocumentSummary[]> {
    const dbExecutor =
      executor ?? (this.isEnabled() ? this.requireDatabase() : null);
    if (!dbExecutor) {
      throw new ApiRequestError(
        503,
        "VOICE_KNOWLEDGE_DB_UNAVAILABLE",
        "Passenger knowledge database is unavailable.",
      );
    }

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filter.tenantId?.trim()) {
      params.push(filter.tenantId.trim());
      conditions.push(`dv.tenant_id = $${params.length}`);
    }
    if (filter.language?.trim()) {
      params.push(filter.language.trim());
      conditions.push(`dv.language = $${params.length}`);
    }
    if (filter.approvalStatus) {
      params.push(filter.approvalStatus);
      conditions.push(`dvs.approval_status = $${params.length}`);
    }

    const rawLimit = filter.limit ?? 50;
    const boundedLimit = Math.min(
      Math.max(Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 50, 1),
      200,
    );
    params.push(boundedLimit);
    const limitParam = `$${params.length}`;
    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    type SummaryRow = Omit<
      CandidateRow,
      | "chunk_id"
      | "ordinal"
      | "heading"
      | "body"
      | "aliases"
      | "chunk_content_hash"
    > & {
      last_action: PassengerKnowledgeAuditAction;
      last_reason: string | null;
      chunk_count: number | string;
    };

    const result = await dbExecutor.query<SummaryRow>(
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
         dvs.last_action,
         dvs.last_reason,
         approval.actor AS approved_by,
         approval.occurred_at AS approved_at,
         dvs.status_changed_at AS last_reviewed_at,
         COALESCE(chunk_counts.chunk_count, 0) AS chunk_count
       FROM passenger_knowledge.document_version dv
       JOIN passenger_knowledge.document_version_status dvs
         ON dvs.document_id = dv.document_id AND dvs.version = dv.version
       LEFT JOIN LATERAL (
         SELECT actor, occurred_at
         FROM passenger_knowledge.document_audit da
         WHERE da.document_id = dv.document_id
           AND da.version = dv.version
           AND da.action = 'approved'
         ORDER BY da.sequence DESC
         LIMIT 1
       ) approval ON true
       LEFT JOIN LATERAL (
         SELECT count(*)::int AS chunk_count
         FROM passenger_knowledge.chunk c
         WHERE c.document_id = dv.document_id AND c.version = dv.version
       ) chunk_counts ON true
       ${whereClause}
       ORDER BY dv.created_at DESC, dv.document_id ASC, dv.version DESC
       LIMIT ${limitParam}`,
      params,
    );

    return result.rows.map((row) => ({
      document: mapDocumentVersionRow(row),
      lastAction: row.last_action,
      lastReason: row.last_reason,
      chunkCount: Number(row.chunk_count),
    }));
  }

  async getDocumentVersionDetail(
    documentId: string,
    version: number,
    executor?: PassengerKnowledgeQueryExecutor,
  ): Promise<PassengerKnowledgeDocumentDetail | null> {
    const dbExecutor =
      executor ?? (this.isEnabled() ? this.requireDatabase() : null);
    if (!dbExecutor) {
      throw new ApiRequestError(
        503,
        "VOICE_KNOWLEDGE_DB_UNAVAILABLE",
        "Passenger knowledge database is unavailable.",
      );
    }

    type HeaderRow = Omit<
      CandidateRow,
      | "chunk_id"
      | "ordinal"
      | "heading"
      | "body"
      | "aliases"
      | "chunk_content_hash"
    > & {
      last_action: PassengerKnowledgeAuditAction;
      last_reason: string | null;
    };

    const headerResult = await dbExecutor.query<HeaderRow>(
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
         dvs.last_action,
         dvs.last_reason,
         approval.actor AS approved_by,
         approval.occurred_at AS approved_at,
         dvs.status_changed_at AS last_reviewed_at
       FROM passenger_knowledge.document_version dv
       JOIN passenger_knowledge.document_version_status dvs
         ON dvs.document_id = dv.document_id AND dvs.version = dv.version
       LEFT JOIN LATERAL (
         SELECT actor, occurred_at
         FROM passenger_knowledge.document_audit da
         WHERE da.document_id = dv.document_id
           AND da.version = dv.version
           AND da.action = 'approved'
         ORDER BY da.sequence DESC
         LIMIT 1
       ) approval ON true
       WHERE dv.document_id = $1 AND dv.version = $2
       LIMIT 1`,
      [documentId, version],
    );

    const header = headerResult.rows[0];
    if (!header) {
      return null;
    }

    const chunkResult = await dbExecutor.query<{
      chunk_id: string;
      document_id: string;
      version: number;
      ordinal: number;
      heading: string | null;
      body: string;
      aliases: string[] | null;
      content_hash: string;
    }>(
      `SELECT chunk_id, document_id, version, ordinal, heading, body, aliases, content_hash
       FROM passenger_knowledge.chunk
       WHERE document_id = $1 AND version = $2
       ORDER BY ordinal ASC`,
      [documentId, version],
    );

    const auditResult = await dbExecutor.query<{
      audit_id: string;
      document_id: string;
      version: number;
      action: PassengerKnowledgeAuditAction;
      actor: string;
      reason: string | null;
      occurred_at: string | Date;
    }>(
      `SELECT audit_id, document_id, version, action, actor, reason, occurred_at
       FROM passenger_knowledge.document_audit
       WHERE document_id = $1 AND version = $2
       ORDER BY sequence ASC`,
      [documentId, version],
    );

    const chunks: PassengerKnowledgeChunk[] = chunkResult.rows.map((row) => ({
      chunkId: row.chunk_id,
      documentId: row.document_id,
      version: row.version,
      ordinal: row.ordinal,
      heading: row.heading,
      body: row.body,
      aliases: row.aliases ?? [],
      contentHash: row.content_hash,
    }));

    const auditTrail: PassengerKnowledgeDocumentAudit[] = auditResult.rows.map(
      (row) => ({
        auditId: row.audit_id,
        documentId: row.document_id,
        version: row.version,
        action: row.action,
        actor: row.actor,
        reason: row.reason,
        occurredAt: toIsoString(row.occurred_at),
      }),
    );

    return {
      document: mapDocumentVersionRow(header),
      lastAction: header.last_action,
      lastReason: header.last_reason,
      chunks,
      auditTrail,
    };
  }
}
