import { randomUUID } from "node:crypto";
import { Injectable } from "@nestjs/common";
import type {
  CreateSubsidyDraftCommand,
  PublishedSubsidyRule,
  PublishSubsidyRuleCommand,
  SubsidyDraft,
  SubsidyRuleRecord,
  UpdateSubsidyDraftCommand,
} from "@drts/contracts";
import { ApiRequestError } from "../../common/api-envelope";
import { DatabaseService } from "../../common/db";
import {
  computePayloadHash,
  IdempotencyService,
} from "../../common/idempotency";
import { AuditLogRepository } from "../audit-notification/audit-log.repository";
import { createAuditLogRecord } from "../audit-notification/audit-log.persistence";

interface RuleRow {
  version: number;
  revision: number;
  kind: SubsidyRuleRecord["kind"];
  effective_from: Date;
  effective_to: Date | null;
  published_at: Date | null;
  published_by: string | null;
  publish_reason: string | null;
  audit_id: string | null;
}

const rulesPath = "/api/platform-admin/subsidy-rules";

function readRule(row: RuleRow): SubsidyRuleRecord {
  const period = {
    version: row.version,
    revision: row.revision,
    kind: row.kind,
    effectiveFrom: row.effective_from.toISOString(),
    effectiveTo: row.effective_to?.toISOString() ?? null,
  };
  if (!row.published_at) return { ...period, status: "draft" };
  // The publication fields are all present or all null (V0150).
  return {
    ...period,
    status: "published",
    publishedAt: row.published_at.toISOString(),
    publishedBy: row.published_by!,
    publishReason: row.publish_reason!,
    auditId: row.audit_id!,
  };
}

function changedRule(row?: RuleRow) {
  if (!row) {
    throw new ApiRequestError(
      409,
      "SUBSIDY_DRAFT_CHANGED",
      "This draft was changed, published or deleted. Refresh before trying again.",
    );
  }
  return readRule(row);
}

@Injectable()
export class SubsidyRuleRepository {
  constructor(
    private readonly database: DatabaseService,
    private readonly audit: AuditLogRepository,
    private readonly idempotency: IdempotencyService,
  ) {}

  private get db() {
    if (!this.database.isEnabled() || !this.audit.isEnabled()) {
      throw new ApiRequestError(
        503,
        "SUBSIDY_STORAGE_UNAVAILABLE",
        "Subsidy rules require persistent storage.",
      );
    }
    return this.database;
  }

  async list(publishedOnly = false) {
    const result = await this.db.query<RuleRow>(
      `SELECT * FROM billing.subsidy_rules
       WHERE NOT $1::boolean OR published_at IS NOT NULL
       ORDER BY published_at DESC NULLS FIRST, version DESC`,
      [publishedOnly],
    );
    return result.rows.map(readRule);
  }

  private executeCommand<T extends SubsidyRuleRecord>(
    options: {
      method: "POST" | "PATCH";
      actorId: string;
      requestPath: string;
      idempotencyKey: string | undefined;
      payload:
        | CreateSubsidyDraftCommand
        | UpdateSubsidyDraftCommand
        | PublishSubsidyRuleCommand;
    },
    write: () => Promise<T>,
  ) {
    const db = this.db;
    const { method, ...request } = options;
    const { actorId, requestPath } = request;
    // V0079 stores the replay result in the same transaction as the rule and
    // its audit. A savepoint lets the service clean up after a rejected write.
    return db.withTransaction(() =>
      this.idempotency.execute<T>({
        ...request,
        scope: `subsidy-rule:${computePayloadHash({ actorId, method, requestPath })}`,
        execute: async () => ({
          data: await db.withTransaction(write),
          statusCode: method === "POST" ? 201 : 200,
        }),
      }),
    );
  }

  async create(
    command: CreateSubsidyDraftCommand,
    actorId: string,
    idempotencyKey: string | undefined,
  ) {
    return this.executeCommand(
      {
        method: "POST",
        actorId,
        requestPath: rulesPath,
        idempotencyKey,
        payload: command,
      },
      async () => {
        const result = await this.db.query<RuleRow>(
          `INSERT INTO billing.subsidy_rules (effective_from, effective_to)
           VALUES ($1, $2) RETURNING *`,
          [command.effectiveFrom, command.effectiveTo ?? null],
        );
        return changedRule(result.rows[0]) as SubsidyDraft;
      },
    );
  }

  async update(
    version: number,
    command: UpdateSubsidyDraftCommand,
    actorId: string,
    idempotencyKey: string | undefined,
  ) {
    return this.executeCommand(
      {
        method: "PATCH",
        actorId,
        requestPath: `${rulesPath}/${version}`,
        idempotencyKey,
        payload: command,
      },
      async () => {
        const result = await this.db.query<RuleRow>(
          `UPDATE billing.subsidy_rules
           SET effective_from = $3, effective_to = $4, revision = revision + 1
           WHERE version = $1 AND revision = $2 AND published_at IS NULL
           RETURNING *`,
          [
            version,
            command.revision,
            command.effectiveFrom,
            command.effectiveTo ?? null,
          ],
        );
        return changedRule(result.rows[0]) as SubsidyDraft;
      },
    );
  }

  async delete(version: number, revision: number) {
    const result = await this.db.query<RuleRow>(
      `DELETE FROM billing.subsidy_rules
       WHERE version = $1 AND revision = $2 AND published_at IS NULL RETURNING *`,
      [version, revision],
    );
    return changedRule(result.rows[0]) as SubsidyDraft;
  }

  async publish(
    version: number,
    command: PublishSubsidyRuleCommand,
    actorId: string,
    idempotencyKey: string | undefined,
    requestId: string,
  ) {
    try {
      return await this.executeCommand(
        {
          method: "POST",
          actorId,
          requestPath: `${rulesPath}/${version}/publish`,
          idempotencyKey,
          payload: command,
        },
        async () => {
          const result = await this.db.query<RuleRow>(
            `UPDATE billing.subsidy_rules
             SET published_at = clock_timestamp(), published_by = $3, publish_reason = $4, audit_id = $5
             WHERE version = $1 AND revision = $2 AND published_at IS NULL
             RETURNING *`,
            [version, command.revision, actorId, command.reason, randomUUID()],
          );
          const rule = changedRule(result.rows[0]) as PublishedSubsidyRule;
          // AuditLogRepository uses the same DatabaseService transaction.
          // Await the durable append before committing either change.
          await this.audit.append(
            createAuditLogRecord({
              auditId: rule.auditId,
              actorId,
              actorType: "platform_admin",
              tenantId: null,
              moduleName: "subsidy-rule",
              actionName: "publish_subsidy_rule",
              resourceType: "subsidy_rule",
              resourceId: String(version),
              requestId,
              newValuesSummary: { ...rule },
            }),
          );
          return rule;
        },
      );
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "23P01"
      ) {
        throw new ApiRequestError(
          409,
          "SUBSIDY_PERIOD_OVERLAP",
          "The effective period overlaps a published subsidy rule.",
        );
      }
      throw error;
    }
  }
}
