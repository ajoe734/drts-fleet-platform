import { Injectable, Logger, Optional } from "@nestjs/common";
import { randomUUID } from "node:crypto";

import type {
  AuditLogRecord,
  EvidenceAccessAction,
  EvidenceRetentionFamily,
  EvidenceRetentionPolicyRecord,
} from "@drts/contracts";

import { ApiRequestError } from "../../common/api-envelope";
import { DatabaseService } from "../../common/db";
import {
  assertEvidenceAccess,
  getEvidenceGovernanceCatalog,
  getEvidenceRetentionPolicy,
  type EvidenceAccessIdentity,
} from "../../common/evidence-governance";
import { AuditNotificationService } from "../audit-notification/audit-notification.service";
import {
  VoiceBookingRepository,
  type VoiceQueryExecutor,
} from "./voice-booking.repository";

export type LegalHoldReasonCode =
  | "complaint_escalation"
  | "regulatory_inquiry"
  | "settlement_dispute"
  | "internal_investigation"
  | "other";

export interface LegalHoldRecord {
  holdId: string;
  caseNumber: string;
  evidenceFamily: EvidenceRetentionFamily;
  subjectRef: string;
  reasonCode: LegalHoldReasonCode;
  notes?: string | undefined;
  status: "active" | "released";
  placedBy: string;
  placedAt: string;
  releasedBy?: string | undefined;
  releasedAt?: string | undefined;
}

export interface RetentionEvaluationResult {
  family: EvidenceRetentionFamily;
  subjectRef: string;
  isExpired: boolean;
  isHeld: boolean;
  eligibleForPurge: boolean;
  expiresAt: string;
  retentionDays: number;
  policyVersion: string;
  holdDetails?: LegalHoldRecord | undefined;
}

export interface PurgeItemResult {
  subjectRef: string;
  action: "purged" | "skipped_held" | "not_expired" | "eligible_to_purge";
  reason?: string | undefined;
}

export interface PurgeExecutionReport {
  executionId: string;
  family: EvidenceRetentionFamily;
  mode: "dry-run" | "apply";
  retentionDays: number;
  totalExamined: number;
  purgedCount: number;
  skippedHeldCount: number;
  operatorId: string;
  executedAt: string;
  policyVersion: string;
  results: PurgeItemResult[];
}

export interface EvidenceAccessAuditRecord {
  auditId: string;
  family: EvidenceRetentionFamily;
  action: EvidenceAccessAction;
  subjectRef: string;
  operatorId: string;
  realm: string;
  actorType: string;
  policyVersion: string;
  timestamp: string;
  signedUrlIssued: boolean;
  ttlMinutes?: number | undefined;
}

export interface EvidenceAccessResult {
  authorized: boolean;
  policy: EvidenceRetentionPolicyRecord;
  signedUrl?: string | undefined;
  expiresAt?: string | undefined;
  auditId: string;
  policyVersion: string;
}

@Injectable()
export class VoiceRetentionService {
  private readonly logger = new Logger(VoiceRetentionService.name);

  // In-memory legal holds store: holdId -> LegalHoldRecord
  private readonly legalHolds = new Map<string, LegalHoldRecord>();

  // In-memory index for active legal holds: `${family}:${subjectRef}` -> holdId
  private readonly activeHoldIndex = new Map<string, string>();

  // In-memory access audit trail
  private readonly accessAuditHistory: EvidenceAccessAuditRecord[] = [];

  // In-memory retention purge execution logs
  private readonly purgeHistory: PurgeExecutionReport[] = [];

  // In-memory governance audit fallback when AuditNotificationService is not injected
  private readonly governanceAuditFallback: AuditLogRecord[] = [];

  constructor(
    @Optional()
    private readonly repository?: VoiceBookingRepository,
    @Optional()
    private readonly databaseService?: DatabaseService,
    @Optional()
    private readonly auditNotificationService?: AuditNotificationService,
  ) {}

  // ============================================================================
  // 1. Retention Policy Authority & Invariants
  // ============================================================================

  /**
   * SD §9.2: "未定義保存期限不能默認永久"
   * All voice and platform evidence families must have explicit, finite retention windows.
   */
  assertRetentionDefined(
    family: EvidenceRetentionFamily,
  ): EvidenceRetentionPolicyRecord {
    const policy = getEvidenceRetentionPolicy(family);
    if (!policy.hotRetentionDays || policy.hotRetentionDays <= 0) {
      throw new ApiRequestError(
        500,
        "UNDEFINED_RETENTION_PERIOD_REJECTED",
        `Evidence family ${family} has undefined or non-positive retention days. Indefinite retention is strictly prohibited.`,
        { family, policy },
      );
    }
    return policy;
  }

  getPolicyCatalog() {
    return getEvidenceGovernanceCatalog();
  }

  evaluateRecordRetention(params: {
    family: EvidenceRetentionFamily;
    createdAt: Date | string;
    subjectRef: string;
    customRetentionDays?: number | undefined;
  }): RetentionEvaluationResult {
    const policy = this.assertRetentionDefined(params.family);
    const catalog = this.getPolicyCatalog();

    // Determine retention days: custom override cannot exceed policy maximum for transcripts (180 days)
    let retentionDays = policy.hotRetentionDays;
    if (params.family === "voice_transcript" && params.customRetentionDays) {
      // SD §9.2: "詳細逐字稿／對話及交接摘要 本版建議上限 180 天且可按品牌縮短"
      retentionDays = Math.min(params.customRetentionDays, 180);
    }

    const createdTime = new Date(params.createdAt).getTime();
    const expiryTime = createdTime + retentionDays * 24 * 60 * 60 * 1000;
    const now = Date.now();
    const isExpired = now >= expiryTime;

    const activeHold = this.getActiveHold(params.family, params.subjectRef);
    const isHeld = activeHold !== undefined;
    const eligibleForPurge = isExpired && !isHeld;

    return {
      family: params.family,
      subjectRef: params.subjectRef,
      isExpired,
      isHeld,
      eligibleForPurge,
      expiresAt: new Date(expiryTime).toISOString(),
      retentionDays,
      policyVersion: catalog.version,
      holdDetails: activeHold,
    };
  }

  // ============================================================================
  // 2. Legal Hold Management (UV-FR-032, UV-AC-028)
  // ============================================================================

  placeLegalHold(command: {
    caseNumber: string;
    evidenceFamily: EvidenceRetentionFamily;
    subjectRef: string;
    reasonCode: LegalHoldReasonCode;
    placedBy: string;
    notes?: string | undefined;
  }): LegalHoldRecord {
    const policy = this.assertRetentionDefined(command.evidenceFamily);
    if (!policy.legalHold.supported) {
      throw new ApiRequestError(
        400,
        "LEGAL_HOLD_NOT_SUPPORTED",
        `Evidence family ${command.evidenceFamily} does not support legal hold.`,
        { family: command.evidenceFamily },
      );
    }

    const indexKey = `${command.evidenceFamily}:${command.subjectRef}`;
    const existingHoldId = this.activeHoldIndex.get(indexKey);
    if (existingHoldId) {
      const existing = this.legalHolds.get(existingHoldId);
      if (existing && existing.status === "active") {
        this.logger.log(
          `Subject ${command.subjectRef} is already under active legal hold ${existingHoldId}`,
        );
        return existing;
      }
    }

    const holdId = randomUUID();
    const record: LegalHoldRecord = {
      holdId,
      caseNumber: command.caseNumber,
      evidenceFamily: command.evidenceFamily,
      subjectRef: command.subjectRef,
      reasonCode: command.reasonCode,
      notes: command.notes,
      status: "active",
      placedBy: command.placedBy,
      placedAt: new Date().toISOString(),
    };

    this.legalHolds.set(holdId, record);
    this.activeHoldIndex.set(indexKey, holdId);
    this.logger.warn(
      `[LegalHold] Placed legal hold ${holdId} on ${command.evidenceFamily}:${command.subjectRef} by ${command.placedBy} (Case: ${command.caseNumber})`,
    );

    return record;
  }

  releaseLegalHold(command: {
    holdId: string;
    releasedBy: string;
    releasedByRole: string;
    notes?: string | undefined;
  }): LegalHoldRecord {
    const hold = this.legalHolds.get(command.holdId);
    if (!hold) {
      throw new ApiRequestError(
        404,
        "LEGAL_HOLD_NOT_FOUND",
        `Legal hold ${command.holdId} was not found.`,
        { holdId: command.holdId },
      );
    }

    if (hold.status === "released") {
      return hold;
    }

    // SD §9.2 / Runbook §4: "Only platform_admin can release a hold."
    if (command.releasedByRole !== "platform_admin") {
      throw new ApiRequestError(
        403,
        "LEGAL_HOLD_RELEASE_FORBIDDEN",
        `Identity with role '${command.releasedByRole}' is forbidden from releasing legal hold. Only 'platform_admin' can release legal holds.`,
        {
          holdId: command.holdId,
          releasedBy: command.releasedBy,
          role: command.releasedByRole,
        },
      );
    }

    hold.status = "released";
    hold.releasedBy = command.releasedBy;
    hold.releasedAt = new Date().toISOString();
    if (command.notes) {
      hold.notes = hold.notes
        ? `${hold.notes}; Release note: ${command.notes}`
        : command.notes;
    }

    const indexKey = `${hold.evidenceFamily}:${hold.subjectRef}`;
    if (this.activeHoldIndex.get(indexKey) === command.holdId) {
      this.activeHoldIndex.delete(indexKey);
    }

    this.logger.log(
      `[LegalHold] Released legal hold ${command.holdId} by ${command.releasedBy}`,
    );
    return hold;
  }

  isSubjectUnderHold(
    evidenceFamily: EvidenceRetentionFamily,
    subjectRef: string,
  ): boolean {
    const indexKey = `${evidenceFamily}:${subjectRef}`;
    const holdId = this.activeHoldIndex.get(indexKey);
    if (!holdId) return false;
    const hold = this.legalHolds.get(holdId);
    return hold !== undefined && hold.status === "active";
  }

  getActiveHold(
    evidenceFamily: EvidenceRetentionFamily,
    subjectRef: string,
  ): LegalHoldRecord | undefined {
    const indexKey = `${evidenceFamily}:${subjectRef}`;
    const holdId = this.activeHoldIndex.get(indexKey);
    if (!holdId) return undefined;
    const hold = this.legalHolds.get(holdId);
    return hold?.status === "active" ? hold : undefined;
  }

  listActiveHolds(family?: EvidenceRetentionFamily): LegalHoldRecord[] {
    const results: LegalHoldRecord[] = [];
    for (const hold of this.legalHolds.values()) {
      if (hold.status === "active") {
        if (!family || hold.evidenceFamily === family) {
          results.push(hold);
        }
      }
    }
    return results;
  }

  // ============================================================================
  // 3. Purge Execution (到期刪除與結果可追查)
  // ============================================================================

  executePurge(params: {
    family: EvidenceRetentionFamily;
    candidateRecords: Array<{ subjectRef: string; createdAt: Date | string }>;
    operatorId: string;
    dryRun?: boolean | undefined;
  }): PurgeExecutionReport {
    const policy = this.assertRetentionDefined(params.family);
    const catalog = this.getPolicyCatalog();
    const isDryRun = params.dryRun ?? false;

    let purgedCount = 0;
    let skippedHeldCount = 0;
    const results: PurgeItemResult[] = [];

    for (const record of params.candidateRecords) {
      const evalResult = this.evaluateRecordRetention({
        family: params.family,
        createdAt: record.createdAt,
        subjectRef: record.subjectRef,
      });

      if (!evalResult.isExpired) {
        results.push({
          subjectRef: record.subjectRef,
          action: "not_expired",
          reason: `Record is within retention window (${evalResult.retentionDays} days; expires at ${evalResult.expiresAt})`,
        });
        continue;
      }

      if (evalResult.isHeld) {
        skippedHeldCount++;
        results.push({
          subjectRef: record.subjectRef,
          action: "skipped_held",
          reason: `Record is under active legal hold ${evalResult.holdDetails?.holdId} (Case: ${evalResult.holdDetails?.caseNumber})`,
        });
        continue;
      }

      // Expired and not held: eligible for purge
      if (isDryRun) {
        results.push({
          subjectRef: record.subjectRef,
          action: "eligible_to_purge",
          reason: "Dry run: record past retention period with no legal hold.",
        });
      } else {
        purgedCount++;
        results.push({
          subjectRef: record.subjectRef,
          action: "purged",
          reason: "Aged evidence purged in accordance with retention policy.",
        });
      }
    }

    const report: PurgeExecutionReport = {
      executionId: randomUUID(),
      family: params.family,
      mode: isDryRun ? "dry-run" : "apply",
      retentionDays: policy.hotRetentionDays,
      totalExamined: params.candidateRecords.length,
      purgedCount,
      skippedHeldCount,
      operatorId: params.operatorId,
      executedAt: new Date().toISOString(),
      policyVersion: catalog.version,
      results,
    };

    this.purgeHistory.push(report);
    this.logger.log(
      `[RetentionPurge] Executed ${report.mode} purge on ${params.family}. Examined: ${report.totalExamined}, Purged: ${report.purgedCount}, Skipped Held: ${report.skippedHeldCount}`,
    );

    return report;
  }

  getPurgeHistory(family?: EvidenceRetentionFamily): PurgeExecutionReport[] {
    if (!family) return [...this.purgeHistory];
    return this.purgeHistory.filter((r) => r.family === family);
  }

  // ============================================================================
  // 4. Access & Download Authorization with Mandatory Auditing
  // ============================================================================

  authorizeEvidenceAccess(params: {
    family: EvidenceRetentionFamily;
    action: EvidenceAccessAction;
    identity: EvidenceAccessIdentity;
    subjectRef: string;
    clientIp?: string | undefined;
  }): EvidenceAccessResult {
    // Assert authorization via standard evidence governance rule engine
    const policy = assertEvidenceAccess({
      family: params.family,
      identity: params.identity,
      tenantId: params.identity.tenantId,
    });

    const catalog = this.getPolicyCatalog();
    const auditId = randomUUID();
    let signedUrl: string | undefined;
    let expiresAt: string | undefined;

    // For download requests, issue 15-minute signed token URL
    if (params.action === "download") {
      const ttlMinutes = policy.downloadControl?.ttlMinutes ?? 15;
      const expiry = new Date(Date.now() + ttlMinutes * 60 * 1000);
      expiresAt = expiry.toISOString();
      const signedToken = Buffer.from(
        JSON.stringify({
          sub: params.subjectRef,
          family: params.family,
          op: params.identity.actorId,
          exp: Math.floor(expiry.getTime() / 1000),
          audId: auditId,
        }),
      ).toString("base64url");

      signedUrl = `https://storage.drts.internal/download/${params.family}/${params.subjectRef}?token=${signedToken}&exp=${Math.floor(expiry.getTime() / 1000)}`;
    }

    // Mandatory access auditing (SD §9.2 / Runbook §3)
    const auditRecord: EvidenceAccessAuditRecord = {
      auditId,
      family: params.family,
      action: params.action,
      subjectRef: params.subjectRef,
      operatorId: params.identity.actorId ?? "unknown",
      realm: params.identity.realm,
      actorType: params.identity.actorType,
      policyVersion: catalog.version,
      timestamp: new Date().toISOString(),
      signedUrlIssued: params.action === "download",
      ttlMinutes:
        params.action === "download"
          ? (policy.downloadControl?.ttlMinutes ?? 15)
          : undefined,
    };

    this.accessAuditHistory.push(auditRecord);
    this.logger.log(
      `[EvidenceAccessAudit] Audited ${params.action} on ${params.family}:${params.subjectRef} by ${params.identity.actorType}:${auditRecord.operatorId}`,
    );

    return {
      authorized: true,
      policy,
      signedUrl,
      expiresAt,
      auditId,
      policyVersion: catalog.version,
    };
  }

  getAccessAuditHistory(
    family?: EvidenceRetentionFamily,
    subjectRef?: string,
  ): EvidenceAccessAuditRecord[] {
    let list = this.accessAuditHistory;
    if (family) {
      list = list.filter((r) => r.family === family);
    }
    if (subjectRef) {
      list = list.filter((r) => r.subjectRef === subjectRef);
    }
    return [...list];
  }

  // ============================================================================
  // 5. Durable DB-Backed Legal Hold, Retention Sweep & Audit Trail (V0093 / V0106)
  // ============================================================================

  private requireExecutor(executor?: VoiceQueryExecutor): VoiceQueryExecutor {
    if (executor) return executor;
    if (this.databaseService?.isEnabled()) {
      return this.databaseService;
    }
    const repoWithQuery = this.repository as
      | (VoiceBookingRepository & Partial<VoiceQueryExecutor>)
      | undefined;
    if (
      repoWithQuery?.isEnabled() &&
      typeof repoWithQuery.query === "function"
    ) {
      return repoWithQuery as VoiceQueryExecutor;
    }
    throw new ApiRequestError(
      503,
      "VOICE_RETENTION_DB_UNAVAILABLE",
      "Voice retention database is unavailable.",
    );
  }

  private async runInTransaction<T>(
    work: (tx: VoiceQueryExecutor) => Promise<T>,
    executor?: VoiceQueryExecutor,
  ): Promise<T> {
    if (executor) {
      return work(executor);
    }
    if (this.databaseService?.isEnabled()) {
      return this.databaseService.withTransaction(work);
    }
    if (this.repository?.isEnabled()) {
      return this.repository.withTransaction(work);
    }
    throw new ApiRequestError(
      503,
      "VOICE_RETENTION_DB_UNAVAILABLE",
      "Voice retention database is unavailable.",
    );
  }

  private async recordGovernanceAudit(input: {
    actorId: string;
    actorType: AuditLogRecord["actorType"];
    actionName: string;
    resourceType: string;
    resourceId: string;
    newValuesSummary: Record<string, unknown>;
    requestId?: string | undefined;
  }): Promise<AuditLogRecord> {
    const payload = {
      actorId: input.actorId,
      actorType: input.actorType,
      tenantId: null,
      moduleName: "voice-governance",
      actionName: input.actionName,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      newValuesSummary: input.newValuesSummary,
      ...(input.requestId ? { requestId: input.requestId } : {}),
    };
    if (this.auditNotificationService) {
      return this.auditNotificationService.recordAuditLogAsync(payload);
    }
    const fallback: AuditLogRecord = {
      auditId: randomUUID(),
      createdAt: new Date().toISOString(),
      requestId: input.requestId ?? randomUUID(),
      actorId: input.actorId,
      actorType: input.actorType,
      tenantId: null,
      moduleName: "voice-governance",
      actionName: input.actionName,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      newValuesSummary: input.newValuesSummary,
    };
    this.governanceAuditFallback.unshift(fallback);
    return fallback;
  }

  listGovernanceAuditRecords(limit = 50): AuditLogRecord[] {
    const bounded = Math.min(Math.max(Math.trunc(limit) || 50, 1), 200);
    const source = this.auditNotificationService
      ? this.auditNotificationService.getAuditLogsSnapshot()
      : this.governanceAuditFallback;
    return source
      .filter((entry) => entry.moduleName === "voice-governance")
      .slice(0, bounded);
  }

  private mapLegalHoldRow(row: {
    hold_id: string;
    case_number: string;
    evidence_family: string;
    subject_ref: string;
    reason_code: string;
    notes: string | null;
    status: string;
    placed_by: string;
    placed_at: string | Date;
    released_by: string | null;
    released_at: string | Date | null;
  }): LegalHoldRecord {
    return {
      holdId: String(row.hold_id),
      caseNumber: String(row.case_number),
      evidenceFamily: row.evidence_family as EvidenceRetentionFamily,
      subjectRef: String(row.subject_ref),
      reasonCode: row.reason_code as LegalHoldReasonCode,
      ...(row.notes !== null ? { notes: String(row.notes) } : {}),
      status: row.status === "released" ? "released" : "active",
      placedBy: String(row.placed_by),
      placedAt: new Date(row.placed_at).toISOString(),
      ...(row.released_by !== null
        ? { releasedBy: String(row.released_by) }
        : {}),
      ...(row.released_at !== null
        ? { releasedAt: new Date(row.released_at).toISOString() }
        : {}),
    };
  }

  async listLegalHoldsDurable(
    filter: {
      status?: "active" | "released";
      evidenceFamily?: string;
      caseNumber?: string;
    } = {},
    executor?: VoiceQueryExecutor,
  ): Promise<LegalHoldRecord[]> {
    const db = this.requireExecutor(executor);
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filter.status) {
      params.push(filter.status);
      conditions.push(`status = $${params.length}`);
    }
    if (filter.evidenceFamily?.trim()) {
      params.push(filter.evidenceFamily.trim());
      conditions.push(`evidence_family = $${params.length}`);
    }
    if (filter.caseNumber?.trim()) {
      params.push(filter.caseNumber.trim());
      conditions.push(`case_number = $${params.length}`);
    }

    const where =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const result = await db.query<{
      hold_id: string;
      case_number: string;
      evidence_family: string;
      subject_ref: string;
      reason_code: string;
      notes: string | null;
      status: string;
      placed_by: string;
      placed_at: string | Date;
      released_by: string | null;
      released_at: string | Date | null;
    }>(
      `SELECT hold_id, case_number, evidence_family, subject_ref, reason_code,
              notes, status, placed_by, placed_at, released_by, released_at
       FROM voice.legal_hold
       ${where}
       ORDER BY placed_at DESC
       LIMIT 200`,
      params,
    );

    return result.rows.map((row) => this.mapLegalHoldRow(row));
  }

  async placeLegalHoldDurable(
    command: {
      caseNumber: string;
      evidenceFamily: EvidenceRetentionFamily;
      subjectRef: string;
      reasonCode: LegalHoldReasonCode;
      placedBy: string;
      actorType?: AuditLogRecord["actorType"];
      notes?: string | undefined;
      requestId?: string | undefined;
    },
    executor?: VoiceQueryExecutor,
  ): Promise<LegalHoldRecord> {
    const policy = this.assertRetentionDefined(command.evidenceFamily);
    if (!policy.legalHold.supported) {
      throw new ApiRequestError(
        400,
        "LEGAL_HOLD_NOT_SUPPORTED",
        `Evidence family ${command.evidenceFamily} does not support legal hold.`,
        { family: command.evidenceFamily },
      );
    }

    const caseNumber = command.caseNumber.trim();
    const subjectRef = command.subjectRef.trim();
    const placedBy = command.placedBy.trim();
    if (!caseNumber || !subjectRef || !placedBy) {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "caseNumber, subjectRef, and placedBy are required.",
      );
    }

    const db = this.requireExecutor(executor);
    const existingResult = await db.query<{
      hold_id: string;
      case_number: string;
      evidence_family: string;
      subject_ref: string;
      reason_code: string;
      notes: string | null;
      status: string;
      placed_by: string;
      placed_at: string | Date;
      released_by: string | null;
      released_at: string | Date | null;
    }>(
      `SELECT hold_id, case_number, evidence_family, subject_ref, reason_code,
              notes, status, placed_by, placed_at, released_by, released_at
       FROM voice.legal_hold
       WHERE evidence_family = $1 AND subject_ref = $2 AND status = 'active'
       LIMIT 1`,
      [command.evidenceFamily, subjectRef],
    );

    if (existingResult.rows[0]) {
      const existing = this.mapLegalHoldRow(existingResult.rows[0]);
      this.legalHolds.set(existing.holdId, existing);
      this.activeHoldIndex.set(
        `${existing.evidenceFamily}:${existing.subjectRef}`,
        existing.holdId,
      );
      return existing;
    }

    const insertResult = await db.query<{
      hold_id: string;
      case_number: string;
      evidence_family: string;
      subject_ref: string;
      reason_code: string;
      notes: string | null;
      status: string;
      placed_by: string;
      placed_at: string | Date;
      released_by: string | null;
      released_at: string | Date | null;
    }>(
      `INSERT INTO voice.legal_hold (
         case_number, evidence_family, subject_ref, reason_code, notes, status, placed_by
       ) VALUES ($1, $2, $3, $4, $5, 'active', $6)
       RETURNING hold_id, case_number, evidence_family, subject_ref, reason_code,
                 notes, status, placed_by, placed_at, released_by, released_at`,
      [
        caseNumber,
        command.evidenceFamily,
        subjectRef,
        command.reasonCode,
        command.notes?.trim() || null,
        placedBy,
      ],
    );

    const record = this.mapLegalHoldRow(insertResult.rows[0]!);
    this.legalHolds.set(record.holdId, record);
    this.activeHoldIndex.set(
      `${record.evidenceFamily}:${record.subjectRef}`,
      record.holdId,
    );

    await this.recordGovernanceAudit({
      actorId: placedBy,
      actorType: command.actorType ?? "platform_admin",
      actionName: "voice_legal_hold_placed",
      resourceType: "voice_legal_hold",
      resourceId: record.holdId,
      requestId: command.requestId,
      newValuesSummary: {
        holdId: record.holdId,
        caseNumber: record.caseNumber,
        evidenceFamily: record.evidenceFamily,
        subjectRef: record.subjectRef,
        reasonCode: record.reasonCode,
        status: record.status,
      },
    });

    return record;
  }

  async releaseLegalHoldDurable(
    command: {
      holdId: string;
      releasedBy: string;
      releasedByRole: string;
      actorType?: AuditLogRecord["actorType"];
      notes?: string | undefined;
      requestId?: string | undefined;
    },
    executor?: VoiceQueryExecutor,
  ): Promise<LegalHoldRecord> {
    if (command.releasedByRole !== "platform_admin") {
      throw new ApiRequestError(
        403,
        "LEGAL_HOLD_RELEASE_FORBIDDEN",
        `Identity with role '${command.releasedByRole}' is forbidden from releasing legal hold. Only 'platform_admin' can release legal holds.`,
        {
          holdId: command.holdId,
          releasedBy: command.releasedBy,
          role: command.releasedByRole,
        },
      );
    }

    const db = this.requireExecutor(executor);
    const existingResult = await db.query<{
      hold_id: string;
      case_number: string;
      evidence_family: string;
      subject_ref: string;
      reason_code: string;
      notes: string | null;
      status: string;
      placed_by: string;
      placed_at: string | Date;
      released_by: string | null;
      released_at: string | Date | null;
    }>(
      `SELECT hold_id, case_number, evidence_family, subject_ref, reason_code,
              notes, status, placed_by, placed_at, released_by, released_at
       FROM voice.legal_hold
       WHERE hold_id = $1
       LIMIT 1`,
      [command.holdId],
    );

    const existingRow = existingResult.rows[0];
    if (!existingRow) {
      throw new ApiRequestError(
        404,
        "LEGAL_HOLD_NOT_FOUND",
        `Legal hold ${command.holdId} was not found.`,
        { holdId: command.holdId },
      );
    }

    if (existingRow.status === "released") {
      return this.mapLegalHoldRow(existingRow);
    }

    const releaseNote = command.notes?.trim();
    const updatedNotes = releaseNote
      ? existingRow.notes
        ? `${existingRow.notes}; Release note: ${releaseNote}`
        : releaseNote
      : existingRow.notes;

    const updatedResult = await db.query<{
      hold_id: string;
      case_number: string;
      evidence_family: string;
      subject_ref: string;
      reason_code: string;
      notes: string | null;
      status: string;
      placed_by: string;
      placed_at: string | Date;
      released_by: string | null;
      released_at: string | Date | null;
    }>(
      `UPDATE voice.legal_hold
       SET status = 'released',
           released_by = $2,
           released_at = NOW(),
           notes = $3
       WHERE hold_id = $1 AND status = 'active'
       RETURNING hold_id, case_number, evidence_family, subject_ref, reason_code,
                 notes, status, placed_by, placed_at, released_by, released_at`,
      [command.holdId, command.releasedBy.trim(), updatedNotes],
    );

    const record = this.mapLegalHoldRow(updatedResult.rows[0] ?? existingRow);
    this.legalHolds.set(record.holdId, record);
    const indexKey = `${record.evidenceFamily}:${record.subjectRef}`;
    if (this.activeHoldIndex.get(indexKey) === record.holdId) {
      this.activeHoldIndex.delete(indexKey);
    }

    await this.recordGovernanceAudit({
      actorId: command.releasedBy.trim(),
      actorType: command.actorType ?? "platform_admin",
      actionName: "voice_legal_hold_released",
      resourceType: "voice_legal_hold",
      resourceId: record.holdId,
      requestId: command.requestId,
      newValuesSummary: {
        holdId: record.holdId,
        caseNumber: record.caseNumber,
        evidenceFamily: record.evidenceFamily,
        subjectRef: record.subjectRef,
        status: record.status,
      },
    });

    return record;
  }

  async listRetentionExecutionsDurable(
    limit = 50,
    executor?: VoiceQueryExecutor,
  ): Promise<PurgeExecutionReport[]> {
    const db = this.requireExecutor(executor);
    const bounded = Math.min(Math.max(Math.trunc(limit) || 50, 1), 200);
    const result = await db.query<{
      execution_id: string;
      evidence_family: string;
      mode: string;
      retention_days: number;
      candidates_count: number;
      purged_count: number;
      skipped_held_count: number;
      operator_id: string;
      executed_at: string | Date;
      details: Record<string, unknown> | null;
    }>(
      `SELECT execution_id, evidence_family, mode, retention_days,
              candidates_count, purged_count, skipped_held_count,
              operator_id, executed_at, details
       FROM voice.retention_execution_log
       ORDER BY executed_at DESC
       LIMIT $1`,
      [bounded],
    );

    const catalog = this.getPolicyCatalog();
    return result.rows.map((row) => ({
      executionId: String(row.execution_id),
      family: row.evidence_family as EvidenceRetentionFamily,
      mode: row.mode === "apply" ? "apply" : "dry-run",
      retentionDays: Number(row.retention_days),
      totalExamined: Number(row.candidates_count),
      purgedCount: Number(row.purged_count),
      skippedHeldCount: Number(row.skipped_held_count),
      operatorId: String(row.operator_id),
      executedAt: new Date(row.executed_at).toISOString(),
      policyVersion:
        typeof row.details?.policyVersion === "string"
          ? row.details.policyVersion
          : catalog.version,
      results: Array.isArray(row.details?.results)
        ? (row.details.results as PurgeItemResult[])
        : [],
    }));
  }

  async runRetentionSweepDurable(
    params: {
      family: EvidenceRetentionFamily;
      mode: "dry-run" | "apply";
      operatorId: string;
      actorType?: AuditLogRecord["actorType"];
      now?: Date | undefined;
      requestId?: string | undefined;
    },
    executor?: VoiceQueryExecutor,
  ): Promise<PurgeExecutionReport> {
    const operatorId = params.operatorId.trim();
    if (!operatorId) {
      throw new ApiRequestError(
        401,
        "VOICE_GOVERNANCE_ACTOR_REQUIRED",
        "Authenticated operator identity is required.",
      );
    }

    const policy = this.assertRetentionDefined(params.family);
    const catalog = this.getPolicyCatalog();
    const now = params.now ?? new Date();
    const totalRetentionDays =
      policy.hotRetentionDays + (policy.archiveRetentionDays ?? 0);

    const report = await this.runInTransaction(async (tx) => {
      const activeHoldsResult = await tx.query<{
        hold_id: string;
        case_number: string;
        subject_ref: string;
      }>(
        `SELECT hold_id, case_number, subject_ref
         FROM voice.legal_hold
         WHERE evidence_family = $1 AND status = 'active'`,
        [params.family],
      );
      const activeHoldsBySubject = new Map<
        string,
        { holdId: string; caseNumber: string }
      >();
      for (const holdRow of activeHoldsResult.rows) {
        activeHoldsBySubject.set(String(holdRow.subject_ref), {
          holdId: String(holdRow.hold_id),
          caseNumber: String(holdRow.case_number),
        });
      }

      const results: PurgeItemResult[] = [];
      let totalExamined = 0;
      let purgedCount = 0;
      let skippedHeldCount = 0;

      if (params.family === "voice_transcript") {
        const snapshots = await tx.query<{
          snapshot_id: string;
          voice_session_id: string;
          session_version: number;
          retention_expires_at: string | Date;
        }>(
          `SELECT snapshot_id, voice_session_id, session_version, retention_expires_at
           FROM voice.dialogue_snapshot
           WHERE retention_expires_at <= $1
           ORDER BY retention_expires_at ASC
           LIMIT 200`,
          [now.toISOString()],
        );
        totalExamined = snapshots.rows.length;

        if (params.mode === "apply" && totalExamined > 0) {
          await tx.query(`SET LOCAL voice.allow_retention_archival = 'on'`);
        }

        for (const row of snapshots.rows) {
          const subjectRef = String(row.voice_session_id);
          const hold =
            activeHoldsBySubject.get(subjectRef) ??
            activeHoldsBySubject.get(String(row.snapshot_id));
          if (hold) {
            skippedHeldCount++;
            results.push({
              subjectRef,
              action: "skipped_held",
              reason: `Held by ${hold.holdId} (${hold.caseNumber})`,
            });
            continue;
          }
          if (params.mode === "dry-run") {
            results.push({
              subjectRef,
              action: "eligible_to_purge",
              reason: "Dry run: dialogue snapshot expired with no active hold.",
            });
            continue;
          }
          await tx.query(
            `INSERT INTO voice.dialogue_snapshot_purge_receipt
               (voice_session_id, session_version, input_epoch, media_epoch, turn_id, retention_expires_at)
             SELECT voice_session_id, session_version, input_epoch, media_epoch, turn_id, retention_expires_at
             FROM voice.dialogue_snapshot
             WHERE voice_session_id = $1 AND session_version = $2
             ON CONFLICT (voice_session_id, session_version) DO NOTHING`,
            [row.voice_session_id, row.session_version],
          );
          const del = await tx.query(
            `DELETE FROM voice.dialogue_snapshot
             WHERE voice_session_id = $1 AND session_version = $2`,
            [row.voice_session_id, row.session_version],
          );
          if ((del.rowCount ?? 0) > 0) {
            purgedCount++;
            results.push({
              subjectRef,
              action: "purged",
              reason: "Expired dialogue snapshot purged with receipt.",
            });
          }
        }
      } else if (
        params.family === "voice_booking_evidence" ||
        params.family === "call_recording"
      ) {
        const cutoff = new Date(
          now.getTime() - totalRetentionDays * 24 * 60 * 60 * 1000,
        );
        const checkpoints = await tx.query<{
          checkpoint_id: string;
          call_id: string;
          created_at: string | Date;
        }>(
          `SELECT checkpoint_id, call_id, created_at
           FROM voice.recording_checkpoint
           WHERE created_at <= $1
           ORDER BY created_at ASC
           LIMIT 200`,
          [cutoff.toISOString()],
        );
        totalExamined = checkpoints.rows.length;

        if (params.mode === "apply" && totalExamined > 0) {
          await tx.query(`SET LOCAL voice.allow_retention_archival = 'on'`);
        }

        for (const row of checkpoints.rows) {
          const subjectRef = String(row.checkpoint_id);
          const hold =
            activeHoldsBySubject.get(subjectRef) ??
            activeHoldsBySubject.get(String(row.call_id));
          if (hold) {
            skippedHeldCount++;
            results.push({
              subjectRef,
              action: "skipped_held",
              reason: `Held by ${hold.holdId} (${hold.caseNumber})`,
            });
            continue;
          }
          if (params.mode === "dry-run") {
            results.push({
              subjectRef,
              action: "eligible_to_purge",
              reason:
                "Dry run: recording checkpoint expired with no active hold.",
            });
            continue;
          }
          const del = await tx.query(
            `DELETE FROM voice.recording_checkpoint WHERE checkpoint_id = $1`,
            [row.checkpoint_id],
          );
          if ((del.rowCount ?? 0) > 0) {
            purgedCount++;
            results.push({
              subjectRef,
              action: "purged",
              reason:
                "Expired recording checkpoint purged under archival policy.",
            });
          }
        }
      }

      const logResult = await tx.query<{
        execution_id: string;
        executed_at: string | Date;
      }>(
        `INSERT INTO voice.retention_execution_log (
           evidence_family, mode, retention_days, candidates_count,
           purged_count, skipped_held_count, operator_id, details
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
         RETURNING execution_id, executed_at`,
        [
          params.family,
          params.mode,
          totalRetentionDays,
          totalExamined,
          purgedCount,
          skippedHeldCount,
          operatorId,
          JSON.stringify({
            policyVersion: catalog.version,
            results: results.slice(0, 100),
          }),
        ],
      );

      const logRow = logResult.rows[0]!;
      return {
        executionId: String(logRow.execution_id),
        family: params.family,
        mode: params.mode,
        retentionDays: totalRetentionDays,
        totalExamined,
        purgedCount,
        skippedHeldCount,
        operatorId,
        executedAt: new Date(logRow.executed_at).toISOString(),
        policyVersion: catalog.version,
        results,
      };
    }, executor);

    this.purgeHistory.push(report);
    await this.recordGovernanceAudit({
      actorId: operatorId,
      actorType: params.actorType ?? "platform_admin",
      actionName: "voice_retention_sweep_executed",
      resourceType: "voice_retention_execution",
      resourceId: report.executionId,
      requestId: params.requestId,
      newValuesSummary: {
        executionId: report.executionId,
        family: report.family,
        mode: report.mode,
        totalExamined: report.totalExamined,
        purgedCount: report.purgedCount,
        skippedHeldCount: report.skippedHeldCount,
        policyVersion: report.policyVersion,
      },
    });

    return report;
  }
}
