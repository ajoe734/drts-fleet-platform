import { randomUUID } from "node:crypto";

import { Injectable, Logger, Optional } from "@nestjs/common";
import type { PoolClient, QueryResultRow } from "pg";

import { ApiRequestError } from "../../common/api-envelope";
import { DatabaseService } from "../../common/db";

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
  effective_from: string;
  effective_to: string | null;
  created_at: string;
  created_by: string;
  approval_status: PassengerKnowledgeApprovalStatus;
  approved_by: string | null;
  approved_at: string | null;
  last_reviewed_at: string | null;
  chunk_id: string;
  ordinal: number;
  heading: string | null;
  body: string;
  aliases: string[] | null;
  chunk_content_hash: string;
};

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
      effectiveFrom: row.effective_from,
      effectiveTo: row.effective_to,
      approvalStatus: row.approval_status,
      approvedBy: row.approved_by,
      approvedAt: row.approved_at,
      lastReviewedAt: row.last_reviewed_at,
      createdAt: row.created_at,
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
 * this VM does not run. The DB-backed methods below are therefore not
 * exercised by this task's unit tests -- `passenger-knowledge-retrieval.service.ts`
 * exports the DB-free ranking function those tests cover instead; the
 * queries here are verified by authorized CI per required_acceptance.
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

  async findApprovedCandidates(
    scope: PassengerKnowledgeScopeContext,
    executor?: PassengerKnowledgeQueryExecutor,
  ): Promise<PassengerKnowledgeCandidate[]> {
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
       WHERE dvs.approval_status = 'approved'
         AND dv.visibility = 'passenger'
         AND dv.tenant_id = $1
         AND dv.language = $2
         AND (dv.line_id IS NULL OR dv.line_id = $3)
         AND (dv.service_area_id IS NULL OR dv.service_area_id = $4)
         AND (dv.product_code IS NULL OR dv.product_code = $5)
         AND dv.effective_from <= $6
         AND (dv.effective_to IS NULL OR dv.effective_to > $6)
       ORDER BY dv.document_id, dv.version, c.ordinal`,
      [
        scope.tenantId,
        scope.language,
        scope.lineId,
        scope.serviceAreaId,
        scope.productCode,
        scope.asOf.toISOString(),
      ],
    );

    return result.rows.map(mapCandidateRow);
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
