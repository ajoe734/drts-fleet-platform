import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { Injectable, Logger, OnModuleInit, Optional } from "@nestjs/common";
import { DatabaseError } from "pg";

import type {
  ApiErrorEnvelope,
  AuditLogRecord,
  CreateEvidenceDeletionExceptionCommand,
  CreateEvidenceLegalHoldCommand,
  EvidenceDeletionExceptionRecord,
  EvidenceDeletionExceptionStatus,
  EvidenceLegalHoldRecord,
  EvidenceRetentionFamily,
  EvidenceSubjectGovernanceRecord,
  IdentityContext,
  MarkNotificationsReadCommand,
  NotificationRecord,
  ReleaseEvidenceLegalHoldCommand,
  ResolveEvidenceDeletionExceptionCommand,
} from "@drts/contracts";
import {
  EVIDENCE_DELETION_EXCEPTION_REASON_CODES,
  EVIDENCE_LEGAL_HOLD_REASON_CODES,
} from "@drts/contracts";

import { ApiRequestError } from "../../common/api-envelope";
import {
  filterToTenantVisibility,
  resolveTenantVisibility,
} from "../../common/tenant-scope";
import {
  assertEvidenceAccess,
  buildEvidenceAccessAuditSummary,
  type EvidenceAccessIdentity,
  getEvidenceGovernanceCatalog,
  getEvidenceRetentionPolicy,
} from "../../common/evidence-governance";
import { maskEmail, maskOpaqueToken } from "../../common/sensitive-data-policy";
import {
  BOOTSTRAP_AUDIT_LOG,
  cloneAuditLog,
  createAuditLogRecord,
  isUuidLike,
  normalizeUuidOrNull,
} from "./audit-log.persistence";
import {
  AuditNotificationEmailAdapter,
  type AuditNotificationEmailDeliveryRecord,
} from "./audit-notification.email-adapter";
import { AuditLogRepository } from "./audit-log.repository";
import {
  renderApprovalNotificationTemplate,
  type ApprovalNotificationTemplateKey,
} from "./templates/approval-notification.templates";

const MAX_IN_MEMORY_AUDIT_LOGS = 1000;
const EVIDENCE_GOVERNANCE_RECOVERY_BASE_BACKOFF_MS = 1_000;
const EVIDENCE_GOVERNANCE_RECOVERY_MAX_BACKOFF_MS = 30_000;
const EVIDENCE_GOVERNANCE_RECOVERY_TIMEOUT_MS = 10_000;
const MAX_EVIDENCE_GOVERNANCE_STALE_REREADS = 3;
const MAX_UNCONFIRMED_CANDIDATES_PER_AUDIT_ID = 16;
const PG_SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;
const PG_DEFINITE_PRE_COMMIT_SQLSTATE_PREFIXES = [
  "22", // Data Exception
  "23", // Integrity Constraint Violation
  "28", // Invalid Authorization Specification
  "42", // Syntax Error or Access Rule Violation
] as const;
const PG_DEFINITE_PRE_COMMIT_SQLSTATES = new Set([
  "0A000", // feature_not_supported
  "25006", // read_only_sql_transaction
  "25P02", // in_failed_sql_transaction
  "40001", // serialization_failure
  "40002", // transaction_integrity_constraint_violation
  "40P01", // deadlock_detected
  "44000", // with_check_option_violation
  "55P03", // lock_not_available
]);
const PG_PRE_SESSION_STARTUP_ROUTINES = new Set([
  "BackendInitialize",
  "ProcessStartupPacket",
  "PerformAuthentication",
  "ClientAuthentication",
  "auth_failed",
  "InitProcess",
  "InitPostgres",
  "InitializeSessionUserId",
  "CheckMyDatabase",
]);
const PG_PRE_SESSION_REJECTION_SQLSTATES = new Set([
  "08004", // sqlserver_rejected_establishment_of_sqlconnection
  "08P01", // protocol_violation during startup packet
  "3D000", // invalid_catalog_name (database does not exist)
  "53300", // too_many_connections (cluster, role, or database limit)
  "55000", // object_not_in_prerequisite_state (e.g. ALLOW_CONNECTIONS false in CheckMyDatabase)
  "57P03", // cannot_connect_now (starting up / shutting down / recovery)
]);
const NODE_CONNECT_PRE_SESSION_ERROR_CODES = new Set([
  "ECONNREFUSED", // TCP RST on SYN or stale Unix socket with no listener
  "ENOENT", // Unix domain socket or parent directory does not exist (e.g. /cloudsql/<connection>/.s.PGSQL.5432)
  "EACCES", // Permission denied on Unix socket or parent directory before connect
  "EPERM", // Operation not permitted on connect
  "ENOTDIR", // Path component of Unix socket is not a directory
  "ENOTSOCK", // Target path is not a socket
  "ENAMETOOLONG", // Unix socket path exceeds OS limit
  "ENETUNREACH", // Network unreachable during TCP SYN
  "EHOSTUNREACH", // Host unreachable during TCP SYN
  "EHOSTDOWN", // Host down during TCP SYN
  "EADDRNOTAVAIL", // Address unavailable on connect
  "ETIMEDOUT", // TCP SYN handshake timed out before connection established
]);
const NODE_GETADDRINFO_PRE_SESSION_ERROR_CODES = new Set([
  "ENOTFOUND", // Hostname lookup failed before any connect attempt
  "EAI_AGAIN", // Temporary DNS lookup failure before any connect attempt
  "EAI_NONAME", // Name or service not known before any connect attempt
  "EAI_NODATA", // No address associated with hostname before any connect attempt
  "EAI_FAIL", // Non-recoverable DNS failure before any connect attempt
  "EAI_FAMILY", // Address family not supported before any connect attempt
  "EAI_ADDRFAMILY", // Address family for hostname not supported before any connect attempt
]);
const ANY_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isVerifiedPgDatabaseError(error: unknown): error is DatabaseError {
  return error instanceof DatabaseError && error.name === "error";
}

function isDefinitePreConnectSystemError(error: unknown): boolean {
  if (!(error instanceof Error) || error instanceof DatabaseError) {
    return false;
  }
  const candidate = error as {
    code?: unknown;
    errno?: unknown;
    syscall?: unknown;
    address?: unknown;
    port?: unknown;
    hostname?: unknown;
  };
  if (
    typeof candidate.code !== "string" ||
    typeof candidate.errno !== "number" ||
    !Number.isInteger(candidate.errno) ||
    candidate.errno >= 0 ||
    typeof candidate.syscall !== "string"
  ) {
    return false;
  }
  if (
    candidate.syscall === "connect" &&
    NODE_CONNECT_PRE_SESSION_ERROR_CODES.has(candidate.code)
  ) {
    if (
      typeof candidate.address !== "string" ||
      candidate.address.trim().length === 0
    ) {
      return false;
    }
    if (
      candidate.port !== undefined &&
      (typeof candidate.port !== "number" ||
        !Number.isInteger(candidate.port) ||
        candidate.port < 0 ||
        candidate.port > 65535)
    ) {
      return false;
    }
    return true;
  }
  if (
    candidate.syscall === "getaddrinfo" &&
    NODE_GETADDRINFO_PRE_SESSION_ERROR_CODES.has(candidate.code)
  ) {
    return (
      typeof candidate.hostname === "string" &&
      candidate.hostname.trim().length > 0
    );
  }
  return false;
}

function isDefinitePreCommitWriteRejection(error: unknown): boolean {
  if (error instanceof ApiRequestError) {
    const status = error.getStatus();
    if (status >= 400 && status < 500) {
      return true;
    }
    // DatabaseService emits this timeout before sending the INSERT. Other
    // 503s can leave the commit outcome unknown and still require confirmation.
    return (
      status === 503 &&
      error.code === "SERVICE_DEGRADED" &&
      (error.getResponse() as ApiErrorEnvelope).error?.details?.reason ===
        "DATABASE_POOL_ACQUIRE_TIMEOUT"
    );
  }
  if (error instanceof AggregateError) {
    return (
      Array.isArray(error.errors) &&
      error.errors.length > 0 &&
      error.errors.every((entry) => isDefinitePreConnectSystemError(entry))
    );
  }
  if (isDefinitePreConnectSystemError(error)) {
    return true;
  }
  const code =
    error && typeof error === "object" && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
  if (typeof code !== "string") {
    return false;
  }
  if (!PG_SQLSTATE_PATTERN.test(code)) {
    return false;
  }
  if (
    PG_DEFINITE_PRE_COMMIT_SQLSTATES.has(code) ||
    PG_DEFINITE_PRE_COMMIT_SQLSTATE_PREFIXES.some((prefix) =>
      code.startsWith(prefix),
    )
  ) {
    return true;
  }
  if (!isVerifiedPgDatabaseError(error)) {
    return false;
  }
  // Verified PostgreSQL connection-startup rejections (FATAL emitted by a
  // backend startup routine before ReadyForQuery) prove no SQL session was
  // established and no INSERT statement was ever sent or committed.
  if (
    error.severity === "FATAL" &&
    PG_PRE_SESSION_REJECTION_SQLSTATES.has(code) &&
    typeof error.routine === "string" &&
    PG_PRE_SESSION_STARTUP_ROUTINES.has(error.routine)
  ) {
    return true;
  }
  // 57014 (query_canceled) with ERROR severity and routine ProcessInterrupts
  // is emitted directly by PostgreSQL after canceling the in-progress statement
  // and aborting its transaction. Synthetic/client-side 57014 errors stay fail-closed.
  if (
    code === "57014" &&
    error.severity === "ERROR" &&
    error.routine === "ProcessInterrupts"
  ) {
    return true;
  }
  return false;
}

function normalizeAuditIdKey(auditId: string): string {
  return ANY_UUID_PATTERN.test(auditId) ? auditId.toLowerCase() : auditId;
}

function normalizeJsonSummaryForComparison(
  value: Record<string, unknown> | undefined,
): unknown {
  return value === undefined ? null : JSON.parse(JSON.stringify(value));
}

function dedupeAuditLogs(auditLogs: AuditLogRecord[]): AuditLogRecord[] {
  const seen = new Set<string>();
  const unique: AuditLogRecord[] = [];
  for (const entry of auditLogs) {
    const key = normalizeAuditIdKey(entry.auditId);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(entry);
  }
  return unique;
}

type OperationalIdentity = Pick<
  IdentityContext,
  "actorId" | "actorType" | "realm" | "scopes" | "tenantId"
>;

type EvidenceGovernanceLoadOutcome =
  | { ok: true }
  | { ok: false; error: unknown };

type EvidenceGovernanceLoadAttempt = {
  promise: Promise<EvidenceGovernanceLoadOutcome>;
  pendingLogs: AuditLogRecord[];
  failureReported: boolean;
  context: string;
};

type UnconfirmedGovernanceWrite = {
  auditIdKey: string;
  candidates: AuditLogRecord[];
  recordedAtEpoch: number;
};

type InFlightGovernanceWrite = {
  token: symbol;
  auditLog: AuditLogRecord;
};

export type ApprovalNotificationRecipient = {
  userId: string;
  email: string;
  displayName: string | null;
  approvalNotificationOptOut: boolean;
};

function trimAuditLogs(auditLogs: AuditLogRecord[]) {
  return auditLogs.length <= MAX_IN_MEMORY_AUDIT_LOGS
    ? auditLogs
    : auditLogs.slice(0, MAX_IN_MEMORY_AUDIT_LOGS);
}

function cloneEvidenceLegalHold(
  hold: EvidenceLegalHoldRecord,
): EvidenceLegalHoldRecord {
  return { ...hold };
}

function cloneEvidenceDeletionException(
  exception: EvidenceDeletionExceptionRecord,
): EvidenceDeletionExceptionRecord {
  return { ...exception };
}

const MASKED_AUDIT_REFERENCE_KEYS = new Set([
  "benefitReference",
  "benefit_reference",
  "issuerAuthorizationRef",
  "issuer_authorization_ref",
  "sponsorReference",
  "sponsor_reference",
]);

const FINANCIAL_DISPUTE_FREE_TEXT_KEYS = new Set([
  "summary",
  "disputeSummary",
  "dispute_summary",
  "resolutionSummary",
  "resolution_summary",
  "reason",
  "detail",
]);

function isTenantScopedAuditCaller(
  identity?: EvidenceAccessIdentity | null,
): boolean {
  return identity?.realm === "tenant" || identity?.realm === "partner";
}

function canReadFinancialDisputeAuditSummary(
  identity?: EvidenceAccessIdentity | null,
): boolean {
  if (!isTenantScopedAuditCaller(identity)) {
    return true;
  }
  return Boolean(identity?.scopes?.includes("tenant:billing:write"));
}

function isBillingDisputeAuditRecord(record: AuditLogRecord): boolean {
  return (
    record.actionName === "report_tenant_settlement_statement_dispute" ||
    record.resourceType === "reconciliation_issue" ||
    record.resourceType === "settlement_statement" ||
    (record.moduleName === "billing-settlement" &&
      (record.actionName.includes("dispute") ||
        record.actionName.includes("reconciliation_issue")))
  );
}

function sanitizeAuditSummaryValue(
  value: unknown,
  options: { stripFinancialFreeText: boolean },
): unknown {
  if (value instanceof Date) {
    return new Date(value.getTime());
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeAuditSummaryValue(item, options));
  }
  if (!value || typeof value !== "object") {
    return value;
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (
      options.stripFinancialFreeText &&
      FINANCIAL_DISPUTE_FREE_TEXT_KEYS.has(key)
    ) {
      continue;
    }
    if (MASKED_AUDIT_REFERENCE_KEYS.has(key)) {
      if (entry === null || entry === undefined) {
        sanitized[key] = entry;
      } else if (typeof entry === "string") {
        const trimmed = entry.trim();
        sanitized[key] = trimmed
          ? (maskOpaqueToken(trimmed, 4, 2) ?? "***")
          : entry;
      } else {
        sanitized[key] = maskOpaqueToken(String(entry), 4, 2) ?? "***";
      }
      continue;
    }
    sanitized[key] = sanitizeAuditSummaryValue(entry, options);
  }
  return sanitized;
}

function redactAuditLogForIdentity(
  record: AuditLogRecord,
  identity?: EvidenceAccessIdentity | null,
): AuditLogRecord {
  if (!isTenantScopedAuditCaller(identity)) {
    return record;
  }

  const stripFinancialFreeText =
    isBillingDisputeAuditRecord(record) &&
    !canReadFinancialDisputeAuditSummary(identity);

  return {
    ...record,
    ...(record.oldValuesSummary
      ? {
          oldValuesSummary: sanitizeAuditSummaryValue(
            record.oldValuesSummary,
            { stripFinancialFreeText },
          ) as Record<string, unknown>,
        }
      : {}),
    ...(record.newValuesSummary
      ? {
          newValuesSummary: sanitizeAuditSummaryValue(
            record.newValuesSummary,
            { stripFinancialFreeText },
          ) as Record<string, unknown>,
        }
      : {}),
  };
}

@Injectable()
export class AuditNotificationService implements OnModuleInit {
  private readonly logger = new Logger(AuditNotificationService.name);

  private notifications: NotificationRecord[] = [
    {
      notificationId: "notif-tenant-sla-001",
      tenantId: "tenant-demo-001",
      recipientUserId: null,
      channel: "tenant_sla",
      title: "Reservation window approaching",
      message: "Enterprise dispatch booking needs pre-assignment review.",
      status: "unread",
      createdAt: "2026-04-10T00:00:00.000Z",
      readAt: null,
    },
    {
      notificationId: "notif-ops-notice-001",
      tenantId: null,
      recipientUserId: null,
      channel: "ops_notice",
      title: "Foundation bootstrap running",
      message:
        "Wave 1 foundation modules are scaffolded for Phase 1 execution.",
      status: "unread",
      createdAt: "2026-04-10T00:05:00.000Z",
      readAt: null,
    },
  ];

  private auditLogs: AuditLogRecord[] = trimAuditLogs([
    cloneAuditLog(BOOTSTRAP_AUDIT_LOG),
  ]);

  private evidenceLegalHolds = new Map<string, EvidenceLegalHoldRecord>();

  private evidenceLegalHoldLogs = new Map<string, AuditLogRecord>();

  private evidenceDeletionExceptions = new Map<
    string,
    EvidenceDeletionExceptionRecord
  >();

  private evidenceDeletionExceptionLogs = new Map<string, AuditLogRecord>();

  private seenGovernanceAuditLogsById = new Map<string, AuditLogRecord>();

  private appliedGovernanceAuditLogsById = new Map<string, AuditLogRecord>();

  private unconfirmedGovernanceWritesById = new Map<
    string,
    UnconfirmedGovernanceWrite
  >();

  private inFlightGovernanceWritesById = new Map<
    string,
    InFlightGovernanceWrite[]
  >();

  private governanceMutationEpoch = 0;

  private evidenceGovernanceAvailable = true;

  private evidenceGovernanceLoadInFlight: EvidenceGovernanceLoadAttempt | null =
    null;

  private evidenceGovernanceRecoveryWaitInFlight: Promise<boolean> | null =
    null;

  private evidenceGovernanceFailureCount = 0;

  private evidenceGovernanceNextRetryAt = 0;

  // Serialize validation with ACK publication so concurrent commands cannot validate
  // against a stale hold/exception while an earlier write is still pending.
  private evidenceGovernanceCommands: Promise<unknown> = Promise.resolve();

  constructor(
    @Optional() private readonly auditLogRepository?: AuditLogRepository,
    @Optional()
    private readonly auditNotificationEmailAdapter: AuditNotificationEmailAdapter = new AuditNotificationEmailAdapter(),
  ) {
    this.evidenceGovernanceAvailable = !this.auditLogRepository?.isEnabled?.();
    this.rebuildEvidenceGovernanceState(this.auditLogs);
  }

  async onModuleInit() {
    if (!this.auditLogRepository) {
      return;
    }

    // Ordinary feed fallback must not turn failed governance authority into no-hold.
    const [recent] = await Promise.allSettled([
      this.auditLogRepository.loadRecent(MAX_IN_MEMORY_AUDIT_LOGS),
      this.recoverEvidenceGovernance({
        force: true,
        context: "governance init",
      }),
    ]);
    if (recent.status === "fulfilled") {
      this.auditLogs = trimAuditLogs(dedupeAuditLogs(recent.value));
    } else {
      this.auditLogRepository.reportPersistenceFailure(
        recent.reason,
        "module init",
      );
      this.auditLogs = trimAuditLogs([cloneAuditLog(BOOTSTRAP_AUDIT_LOG)]);
    }
  }

  async recoverEvidenceGovernance(options?: {
    force?: boolean;
    context?: string;
  }): Promise<boolean> {
    if (!this.auditLogRepository) {
      this.evidenceGovernanceAvailable = true;
      return true;
    }

    const force = options?.force ?? false;
    if (!force && !this.auditLogRepository.isEnabled?.()) {
      this.evidenceGovernanceAvailable = true;
      return true;
    }
    if (this.isEvidenceGovernanceReady() && !force) {
      return true;
    }

    if (this.evidenceGovernanceRecoveryWaitInFlight) {
      const recovered = await this.evidenceGovernanceRecoveryWaitInFlight;
      if (recovered || !force) {
        return recovered;
      }
      if (this.evidenceGovernanceRecoveryWaitInFlight) {
        return this.evidenceGovernanceRecoveryWaitInFlight;
      }
      if (this.evidenceGovernanceLoadInFlight) {
        return false;
      }
    }

    const now = Date.now();
    if (!force && now < this.evidenceGovernanceNextRetryAt) {
      return false;
    }

    const context = options?.context ?? "governance recovery";
    const repository = this.auditLogRepository;
    const reusedInFlight = this.evidenceGovernanceLoadInFlight !== null;
    const attempt =
      this.evidenceGovernanceLoadInFlight ??
      this.startEvidenceGovernanceLoad(repository, context);
    const recovered = await this.waitForEvidenceGovernanceAttempt(
      attempt,
      repository,
      context,
    );
    if (
      !recovered &&
      reusedInFlight &&
      force &&
      !this.evidenceGovernanceLoadInFlight
    ) {
      const freshAttempt = this.startEvidenceGovernanceLoad(
        repository,
        context,
      );
      return this.waitForEvidenceGovernanceAttempt(
        freshAttempt,
        repository,
        context,
      );
    }
    return recovered;
  }

  listNotifications() {
    return this.notifications.map((notification) => ({ ...notification }));
  }

  listEmailDeliveries() {
    return this.auditNotificationEmailAdapter.listDeliveries();
  }

  hasApprovalNotificationDispatch(
    approvalRequestId: string,
    templateKey: ApprovalNotificationTemplateKey,
  ) {
    return this.auditLogs.some(
      (auditLog) =>
        auditLog.moduleName === "audit-notification" &&
        auditLog.actionName === `approval_notification.${templateKey}` &&
        auditLog.resourceType === "tenant_approval_request" &&
        auditLog.resourceId === approvalRequestId,
    );
  }

  async dispatchApprovalNotification(input: {
    templateKey: ApprovalNotificationTemplateKey;
    tenantId: string;
    approvalRequestId: string;
    bookingId: string;
    orderId: string;
    timeoutAt: string;
    recipients: readonly ApprovalNotificationRecipient[];
    requestId?: string;
    escalatedAt?: string | null;
    decidedAt?: string | null;
    actorUserId?: string | null;
    reasonCode?: string | null;
    reasonNote?: string | null;
  }) {
    if (
      this.hasApprovalNotificationDispatch(
        input.approvalRequestId,
        input.templateKey,
      )
    ) {
      return {
        deduplicated: true,
        deliveredToUserIds: [] as string[],
        skippedUserIds: [] as string[],
      };
    }

    const recipients = new Map<string, ApprovalNotificationRecipient>();
    for (const recipient of input.recipients) {
      const userId = recipient.userId.trim();
      if (!userId || recipients.has(userId)) {
        continue;
      }
      recipients.set(userId, {
        ...recipient,
        userId,
        email: recipient.email.trim().toLowerCase(),
      });
    }

    const deliveredToUserIds: string[] = [];
    const skippedUserIds: string[] = [];
    const skippedEmails: string[] = [];
    const emailDeliveries: AuditNotificationEmailDeliveryRecord[] = [];

    for (const recipient of recipients.values()) {
      if (recipient.approvalNotificationOptOut || !recipient.email) {
        skippedUserIds.push(recipient.userId);
        if (recipient.email) {
          const maskedEmail = maskEmail(recipient.email);
          if (maskedEmail) {
            skippedEmails.push(maskedEmail);
          }
        }
        continue;
      }

      const context = {
        recipientDisplayName: recipient.displayName,
        bookingId: input.bookingId,
        orderId: input.orderId,
        approvalRequestId: input.approvalRequestId,
        timeoutAt: input.timeoutAt,
        escalatedAt: input.escalatedAt ?? null,
        decidedAt: input.decidedAt ?? null,
        actorUserId: input.actorUserId ?? null,
        reasonCode: input.reasonCode ?? null,
        reasonNote: input.reasonNote ?? null,
      };
      const zh = renderApprovalNotificationTemplate(
        input.templateKey,
        "zh",
        context,
      );
      const en = renderApprovalNotificationTemplate(
        input.templateKey,
        "en",
        context,
      );

      const emailDelivery = await this.auditNotificationEmailAdapter.send({
        tenantId: input.tenantId,
        approvalRequestId: input.approvalRequestId,
        recipientUserId: recipient.userId,
        recipientEmail: recipient.email,
        templateKey: input.templateKey,
        subject: `${zh.subject} / ${en.subject}`,
        body: [zh.body, "", "---", "", en.body].join("\n"),
        ...(input.requestId ? { requestId: input.requestId } : {}),
      });
      emailDeliveries.push(emailDelivery);
      deliveredToUserIds.push(recipient.userId);

      this.recordNotification({
        tenantId: input.tenantId,
        recipientUserId: recipient.userId,
        channel: "tenant_approval",
        title: zh.title,
        message: `${zh.message}\n${en.message}`,
        status: "unread",
      });
    }

    this.recordAuditLog({
      actorId: input.actorUserId ?? null,
      actorType: input.actorUserId ? "tenant_admin" : "system",
      tenantId: input.tenantId,
      moduleName: "audit-notification",
      actionName: `approval_notification.${input.templateKey}`,
      resourceType: "tenant_approval_request",
      resourceId: input.approvalRequestId,
      newValuesSummary: {
        bookingId: input.bookingId,
        orderId: input.orderId,
        timeoutAt: input.timeoutAt,
        templateKey: input.templateKey,
        deliveredToUserIds,
        skippedUserIds,
        skippedEmails,
        // inApp status is a synchronous, always-succeeding in-memory write;
        // email status reflects the real NotificationDeliveryService outcome
        // and must never claim "sent" for an unconfigured/failed attempt.
        inApp: {
          delivered: deliveredToUserIds.length,
        },
        email: {
          attempted: emailDeliveries.length,
          sent: emailDeliveries.filter((delivery) => delivery.status === "sent")
            .length,
          failed: emailDeliveries.filter(
            (delivery) => delivery.status === "failed",
          ).length,
          unavailable: emailDeliveries.filter(
            (delivery) => delivery.status === "unavailable",
          ).length,
          recipients: emailDeliveries.map((delivery) => ({
            userId: delivery.recipientUserId,
            status: delivery.status,
            deliveryId: delivery.deliveryId,
            errorCode: delivery.errorCode,
          })),
        },
      },
      ...(input.requestId ? { requestId: input.requestId } : {}),
    });

    return {
      deduplicated: false,
      deliveredToUserIds,
      skippedUserIds,
    };
  }

  listAuditLogs(identity?: EvidenceAccessIdentity | null, requestId?: string) {
    return this.listAuditRecords(this.auditLogs, identity, requestId);
  }

  private listAuditRecords(
    records: AuditLogRecord[],
    identity?: EvidenceAccessIdentity | null,
    requestId?: string,
  ) {
    const policy = assertEvidenceAccess({
      family: "audit_log",
      identity,
      tenantId: identity?.realm === "tenant" ? identity.tenantId : null,
    });
    // The condition this replaces narrowed only when a tenant identity carried
    // a tenantId, and its `else` was every tenant's audit trail.
    const items = filterToTenantVisibility(
      records,
      resolveTenantVisibility(identity),
    );

    const accessAudit: Omit<
      AuditLogRecord,
      "auditId" | "createdAt" | "requestId"
    > & {
      requestId?: string;
    } = {
      actorId: identity?.actorId ?? null,
      actorType:
        (identity?.actorType as AuditLogRecord["actorType"] | undefined) ??
        "system",
      tenantId: identity?.tenantId ?? null,
      moduleName: "audit-notification",
      actionName: policy.auditAction,
      resourceType: "audit_log",
      resourceId: null,
      newValuesSummary: buildEvidenceAccessAuditSummary(policy, "list", {
        itemCount: items.length,
        tenantScoped: identity?.realm === "tenant",
      }),
    };
    if (requestId) {
      accessAudit.requestId = requestId;
    }
    this.recordAuditLog(accessAudit);

    return items.map((auditLog) =>
      redactAuditLogForIdentity(cloneAuditLog(auditLog), identity),
    );
  }

  getAuditLogsSnapshot() {
    return this.auditLogs.map((auditLog) => cloneAuditLog(auditLog));
  }

  async readAuditLogById(
    auditId: string,
    identity?: EvidenceAccessIdentity | null,
    requestId?: string,
  ) {
    const persisted = this.auditLogRepository?.isEnabled()
      ? await this.auditLogRepository.findById(auditId)
      : null;
    const normalizedId = normalizeAuditIdKey(auditId);
    const record =
      persisted ??
      this.auditLogs.find(
        (entry) => normalizeAuditIdKey(entry.auditId) === normalizedId,
      );
    // A deep link may point at a committed record from another API replica or
    // outside the recent feed. Apply the same existing read policy to it.
    return this.listAuditRecords(record ? [record] : [], identity, requestId);
  }

  getEvidenceGovernanceCatalog() {
    return getEvidenceGovernanceCatalog();
  }

  getEvidenceRetentionPolicy(family: EvidenceRetentionFamily) {
    return getEvidenceRetentionPolicy(family);
  }

  listEvidenceLegalHolds() {
    this.assertEvidenceGovernanceAvailable();
    return [...this.evidenceLegalHolds.values()]
      .map((hold) => cloneEvidenceLegalHold(hold))
      .sort((left, right) => right.placedAt.localeCompare(left.placedAt));
  }

  placeEvidenceLegalHold(
    command: CreateEvidenceLegalHoldCommand,
    identity: OperationalIdentity | null,
    requestId?: string,
  ) {
    return this.runEvidenceGovernanceCommand(async () => {
      const actor = this.requireOperationalIdentity(identity);
      await this.ensureEvidenceGovernanceAvailable();
      const policy = getEvidenceRetentionPolicy(command.family);
      this.assertLegalHoldPlacementAllowed(policy.family, actor);

      const subjectId = this.requireNonBlank(command.subjectId, "subjectId");
      const caseNumber = this.requireNonBlank(command.caseNumber, "caseNumber");
      const reasonCode = this.requireReasonCode(
        command.reasonCode,
        EVIDENCE_LEGAL_HOLD_REASON_CODES,
        "reasonCode",
      );
      const manifestHash = this.normalizeOptional(command.manifestHash);
      const tenantId = this.normalizeOptional(command.tenantId);
      const reasonNote = this.normalizeOptional(command.reasonNote);

      const duplicate = [...this.evidenceLegalHolds.values()].find(
        (hold) =>
          hold.family === policy.family &&
          this.sameEvidenceSubject(policy.family, hold.subjectId, subjectId) &&
          hold.caseNumber === caseNumber &&
          hold.status === "active",
      );
      if (duplicate) {
        throw new ApiRequestError(
          409,
          "EVIDENCE_LEGAL_HOLD_ALREADY_ACTIVE",
          "An active legal hold already exists for this evidence subject and case number.",
          {
            family: policy.family,
            subjectId,
            caseNumber,
            holdId: duplicate.holdId,
          },
        );
      }

      const holdRecord: EvidenceLegalHoldRecord = {
        holdId: `hold-${randomUUID()}`,
        family: policy.family,
        subjectId,
        caseNumber,
        reasonCode,
        reasonNote,
        tenantId,
        manifestHash,
        status: "active",
        placedByActorId: actor.actorId,
        placedByActorType: actor.actorType,
        placedAt: new Date().toISOString(),
        releasedByActorId: null,
        releasedByActorType: null,
        releasedAt: null,
        releaseReason: null,
      };

      await this.commitEvidenceGovernanceLog({
        actorId: actor.actorId,
        actorType: actor.actorType as AuditLogRecord["actorType"],
        tenantId,
        moduleName: "audit-notification",
        actionName: "place_evidence_legal_hold",
        resourceType: "evidence_legal_hold",
        resourceId: holdRecord.holdId,
        newValuesSummary: { ...holdRecord },
        ...(requestId !== undefined ? { requestId } : {}),
      });

      return cloneEvidenceLegalHold(holdRecord);
    });
  }

  releaseEvidenceLegalHold(
    holdId: string,
    command: ReleaseEvidenceLegalHoldCommand,
    identity: OperationalIdentity | null,
    requestId?: string,
  ) {
    return this.runEvidenceGovernanceCommand(async () => {
      const actor = this.requireOperationalIdentity(identity);
      await this.ensureEvidenceGovernanceAvailable();
      const normalizedHoldId = this.requireNonBlank(holdId, "holdId");
      const existing = this.evidenceLegalHolds.get(normalizedHoldId);
      if (!existing) {
        throw new ApiRequestError(
          404,
          "EVIDENCE_LEGAL_HOLD_NOT_FOUND",
          "The requested evidence legal hold could not be found.",
          { holdId: normalizedHoldId },
        );
      }
      this.assertLegalHoldReleaseAllowed(existing.family, actor);
      if (existing.status !== "active") {
        throw new ApiRequestError(
          409,
          "EVIDENCE_LEGAL_HOLD_ALREADY_RELEASED",
          "The evidence legal hold is no longer active.",
          { holdId: normalizedHoldId, status: existing.status },
        );
      }

      const updated: EvidenceLegalHoldRecord = {
        ...existing,
        status: "released",
        releasedByActorId: actor.actorId,
        releasedByActorType: actor.actorType,
        releasedAt: new Date().toISOString(),
        releaseReason: this.requireNonBlank(
          command.releaseReason,
          "releaseReason",
        ),
      };

      await this.commitEvidenceGovernanceLog({
        actorId: actor.actorId,
        actorType: actor.actorType as AuditLogRecord["actorType"],
        tenantId: updated.tenantId,
        moduleName: "audit-notification",
        actionName: "release_evidence_legal_hold",
        resourceType: "evidence_legal_hold",
        resourceId: updated.holdId,
        oldValuesSummary: { ...existing },
        newValuesSummary: { ...updated },
        ...(requestId !== undefined ? { requestId } : {}),
      });

      return cloneEvidenceLegalHold(updated);
    });
  }

  listEvidenceDeletionExceptions() {
    this.assertEvidenceGovernanceAvailable();
    return [...this.evidenceDeletionExceptions.values()]
      .map((exception) =>
        cloneEvidenceDeletionException(
          this.withEffectiveDeletionExceptionStatus(exception),
        ),
      )
      .sort((left, right) => right.requestedAt.localeCompare(left.requestedAt));
  }

  registerEvidenceDeletionException(
    command: CreateEvidenceDeletionExceptionCommand,
    identity: OperationalIdentity | null,
    requestId?: string,
  ) {
    return this.runEvidenceGovernanceCommand(async () => {
      const actor = this.requireOperationalIdentity(identity);
      await this.ensureEvidenceGovernanceAvailable();
      const policy = getEvidenceRetentionPolicy(command.family);
      this.assertLegalHoldPlacementAllowed(policy.family, actor);

      const subjectId = this.requireNonBlank(command.subjectId, "subjectId");
      const sourceResourceType = this.requireNonBlank(
        command.sourceResourceType,
        "sourceResourceType",
      );
      const sourceResourceId = this.requireNonBlank(
        command.sourceResourceId,
        "sourceResourceId",
      );
      const reviewerActorId = this.requireNonBlank(
        command.reviewerActorId,
        "reviewerActorId",
      );
      const expiresAt = this.requireFutureIso(command.expiresAt, "expiresAt");
      const reasonCode = this.requireReasonCode(
        command.reasonCode,
        EVIDENCE_DELETION_EXCEPTION_REASON_CODES,
        "reasonCode",
      );
      const manifestHash = this.normalizeOptional(command.manifestHash);
      const tenantId = this.normalizeOptional(command.tenantId);
      const reasonNote = this.normalizeOptional(command.reasonNote);

      const duplicate = [...this.evidenceDeletionExceptions.values()].find(
        (exception) =>
          exception.family === policy.family &&
          this.sameEvidenceSubject(
            policy.family,
            exception.subjectId,
            subjectId,
          ) &&
          this.withEffectiveDeletionExceptionStatus(exception).status ===
            "active",
      );
      if (duplicate) {
        throw new ApiRequestError(
          409,
          "EVIDENCE_DELETION_EXCEPTION_ALREADY_ACTIVE",
          "An active deletion exception already exists for this evidence subject.",
          {
            family: policy.family,
            subjectId,
            exceptionId: duplicate.exceptionId,
          },
        );
      }

      const exceptionRecord: EvidenceDeletionExceptionRecord = {
        exceptionId: `delex-${randomUUID()}`,
        family: policy.family,
        subjectId,
        sourceResourceType,
        sourceResourceId,
        reviewerActorId,
        reviewerActorType: command.reviewerActorType ?? null,
        expiresAt,
        reasonCode,
        reasonNote,
        tenantId,
        manifestHash,
        status: "active",
        requestedByActorId: actor.actorId,
        requestedByActorType: actor.actorType,
        requestedAt: new Date().toISOString(),
        resolvedByActorId: null,
        resolvedByActorType: null,
        resolvedAt: null,
        resolutionNote: null,
      };

      await this.commitEvidenceGovernanceLog({
        actorId: actor.actorId,
        actorType: actor.actorType as AuditLogRecord["actorType"],
        tenantId,
        moduleName: "audit-notification",
        actionName: "register_evidence_deletion_exception",
        resourceType: "evidence_deletion_exception",
        resourceId: exceptionRecord.exceptionId,
        newValuesSummary: { ...exceptionRecord },
        ...(requestId !== undefined ? { requestId } : {}),
      });

      return cloneEvidenceDeletionException(exceptionRecord);
    });
  }

  resolveEvidenceDeletionException(
    exceptionId: string,
    command: ResolveEvidenceDeletionExceptionCommand,
    identity: OperationalIdentity | null,
    requestId?: string,
  ) {
    return this.runEvidenceGovernanceCommand(async () => {
      const actor = this.requireOperationalIdentity(identity);
      await this.ensureEvidenceGovernanceAvailable();
      const normalizedExceptionId = this.requireNonBlank(
        exceptionId,
        "exceptionId",
      );
      const existing = this.evidenceDeletionExceptions.get(
        normalizedExceptionId,
      );
      if (!existing) {
        throw new ApiRequestError(
          404,
          "EVIDENCE_DELETION_EXCEPTION_NOT_FOUND",
          "The requested evidence deletion exception could not be found.",
          { exceptionId: normalizedExceptionId },
        );
      }
      this.assertLegalHoldPlacementAllowed(existing.family, actor);
      const effectiveExisting =
        this.withEffectiveDeletionExceptionStatus(existing);
      if (effectiveExisting.status !== "active") {
        throw new ApiRequestError(
          409,
          "EVIDENCE_DELETION_EXCEPTION_NOT_ACTIVE",
          "The evidence deletion exception is no longer active.",
          {
            exceptionId: normalizedExceptionId,
            status: effectiveExisting.status,
          },
        );
      }

      const updated: EvidenceDeletionExceptionRecord = {
        ...existing,
        status: "resolved",
        resolvedByActorId: actor.actorId,
        resolvedByActorType: actor.actorType,
        resolvedAt: new Date().toISOString(),
        resolutionNote: this.requireNonBlank(
          command.resolutionNote,
          "resolutionNote",
        ),
      };

      await this.commitEvidenceGovernanceLog({
        actorId: actor.actorId,
        actorType: actor.actorType as AuditLogRecord["actorType"],
        tenantId: updated.tenantId,
        moduleName: "audit-notification",
        actionName: "resolve_evidence_deletion_exception",
        resourceType: "evidence_deletion_exception",
        resourceId: updated.exceptionId,
        oldValuesSummary: { ...effectiveExisting },
        newValuesSummary: { ...updated },
        ...(requestId !== undefined ? { requestId } : {}),
      });

      return cloneEvidenceDeletionException(updated);
    });
  }

  getEvidenceSubjectGovernance(
    family: EvidenceRetentionFamily,
    subjectId: string,
    options?: {
      tenantId?: string | null;
      manifestHash?: string | null;
    },
  ): EvidenceSubjectGovernanceRecord {
    this.assertEvidenceGovernanceAvailable();
    const tenantId = this.normalizeOptional(options?.tenantId);
    const manifestHash = this.normalizeOptional(options?.manifestHash);
    const activeLegalHolds = [...this.evidenceLegalHolds.values()]
      .filter(
        (hold) =>
          hold.family === family &&
          this.sameEvidenceSubject(family, hold.subjectId, subjectId) &&
          (!tenantId || this.sameEvidenceTenant(hold.tenantId, tenantId)) &&
          (!manifestHash || hold.manifestHash === manifestHash) &&
          hold.status === "active",
      )
      .map((hold) => cloneEvidenceLegalHold(hold));
    const activeDeletionExceptions = [
      ...this.evidenceDeletionExceptions.values(),
    ]
      .map((exception) => this.withEffectiveDeletionExceptionStatus(exception))
      .filter(
        (exception) =>
          exception.family === family &&
          this.sameEvidenceSubject(family, exception.subjectId, subjectId) &&
          (!tenantId ||
            this.sameEvidenceTenant(exception.tenantId, tenantId)) &&
          (!manifestHash || exception.manifestHash === manifestHash) &&
          exception.status === "active",
      )
      .map((exception) => cloneEvidenceDeletionException(exception));

    return {
      family,
      subjectId,
      tenantId,
      manifestHash,
      activeLegalHolds,
      activeDeletionExceptions,
      deletionSuppressed:
        activeLegalHolds.length > 0 || activeDeletionExceptions.length > 0,
    };
  }

  recordNotification(
    input: Omit<
      NotificationRecord,
      "notificationId" | "createdAt" | "readAt" | "recipientUserId"
    > & {
      recipientUserId?: string | null;
    },
  ) {
    const notification: NotificationRecord = {
      ...input,
      recipientUserId: input.recipientUserId ?? null,
      notificationId: `notif-${randomUUID()}`,
      createdAt: new Date().toISOString(),
      readAt: null,
    };
    this.notifications = [notification, ...this.notifications];
    return notification;
  }

  recordAuditLog(
    input: Omit<AuditLogRecord, "auditId" | "createdAt" | "requestId"> & {
      auditId?: string;
      requestId?: string;
    },
  ) {
    const auditLog = createAuditLogRecord(input);
    if (
      this.auditLogRepository?.isEnabled?.() &&
      this.isEvidenceGovernanceAuditLog(auditLog)
    ) {
      const unregisterInFlight = this.registerInFlightGovernanceWrite(auditLog);
      this.persistAuditLog(
        auditLog,
        () => this.publishConfirmedGovernanceAuditLog(auditLog),
        (error) => {
          if (
            !isDefinitePreCommitWriteRejection(error) &&
            !this.isAppliedGovernanceAuditLogMatch(auditLog)
          ) {
            this.recordUnconfirmedGovernanceWrite(auditLog);
            this.markEvidenceGovernanceUnavailableForConfirmation();
          }
        },
        unregisterInFlight,
      );
      return auditLog;
    }

    if (
      !this.auditLogRepository?.isEnabled?.() &&
      this.isEvidenceGovernanceAuditLog(auditLog)
    ) {
      const existing = this.findKnownAuthoritativeGovernanceAuditLogById(
        auditLog.auditId,
      );
      if (existing) {
        return cloneAuditLog(existing);
      }
      this.rememberAuditLog(auditLog);
      this.ensureGovernanceMutationApplied(auditLog);
      return auditLog;
    }

    this.auditLogs = trimAuditLogs([auditLog, ...this.auditLogs]);
    this.persistAuditLog(auditLog);
    return auditLog;
  }

  async recordAuditLogAsync(
    input: Omit<AuditLogRecord, "auditId" | "createdAt" | "requestId"> & {
      auditId?: string;
      requestId?: string;
    },
  ) {
    const auditLog = createAuditLogRecord(input);
    if (this.auditLogRepository?.isEnabled?.()) {
      const isGovernance = this.isEvidenceGovernanceAuditLog(auditLog);
      const unregisterInFlight = isGovernance
        ? this.registerInFlightGovernanceWrite(auditLog)
        : null;
      try {
        try {
          await this.auditLogRepository.append(auditLog);
        } catch (error: unknown) {
          if (
            isGovernance &&
            !isDefinitePreCommitWriteRejection(error) &&
            !this.isAppliedGovernanceAuditLogMatch(auditLog)
          ) {
            this.recordUnconfirmedGovernanceWrite(auditLog);
            this.markEvidenceGovernanceUnavailableForConfirmation();
          }
          throw error;
        }
        if (isGovernance) {
          return await this.publishConfirmedGovernanceAuditLog(auditLog);
        }
      } finally {
        unregisterInFlight?.();
      }
      this.auditLogs = trimAuditLogs([auditLog, ...this.auditLogs]);
      return cloneAuditLog(auditLog);
    }

    if (this.isEvidenceGovernanceAuditLog(auditLog)) {
      const existing = this.findKnownAuthoritativeGovernanceAuditLogById(
        auditLog.auditId,
      );
      if (existing) {
        return cloneAuditLog(existing);
      }
      this.rememberAuditLog(auditLog);
      this.ensureGovernanceMutationApplied(auditLog);
      return cloneAuditLog(auditLog);
    }

    this.auditLogs = trimAuditLogs([auditLog, ...this.auditLogs]);
    return cloneAuditLog(auditLog);
  }

  markNotificationsRead(
    command: MarkNotificationsReadCommand,
    requestId?: string,
  ) {
    const notificationIds = new Set(command.notificationIds);
    const readAt = new Date().toISOString();
    let updated = 0;

    this.notifications = this.notifications.map((notification) => {
      if (!notificationIds.has(notification.notificationId)) {
        return notification;
      }
      if (notification.readAt !== null) {
        return notification;
      }
      updated += 1;
      return {
        ...notification,
        status: "read",
        readAt,
      };
    });

    if (updated > 0) {
      const auditLogInput: Omit<
        AuditLogRecord,
        "auditId" | "createdAt" | "requestId"
      > & {
        requestId?: string;
      } = {
        actorId: null,
        actorType: "system",
        tenantId: null,
        moduleName: "audit-notification",
        actionName: "mark_notifications_read",
        resourceType: "notification_batch",
        resourceId: null,
        newValuesSummary: {
          notificationIds: [...notificationIds],
          updated,
        },
      };
      if (requestId) {
        auditLogInput.requestId = requestId;
      }
      this.recordAuditLog(auditLogInput);
    }

    return {
      updated,
    };
  }

  private isEvidenceGovernanceReady(): boolean {
    return (
      this.evidenceGovernanceAvailable &&
      this.unconfirmedGovernanceWritesById.size === 0
    );
  }

  private markEvidenceGovernanceUnavailableForConfirmation() {
    if (!this.auditLogRepository?.isEnabled?.()) {
      return;
    }
    if (this.evidenceGovernanceAvailable) {
      this.evidenceGovernanceAvailable = false;
      this.evidenceGovernanceFailureCount = 0;
      this.evidenceGovernanceNextRetryAt = 0;
    }
  }

  private registerInFlightGovernanceWrite(
    auditLog: AuditLogRecord,
  ): () => void {
    const key = normalizeAuditIdKey(auditLog.auditId);
    const token = Symbol(key);
    const entry: InFlightGovernanceWrite = {
      token,
      auditLog: cloneAuditLog(auditLog),
    };
    const existing = this.inFlightGovernanceWritesById.get(key);
    if (existing) {
      existing.push(entry);
    } else {
      this.inFlightGovernanceWritesById.set(key, [entry]);
    }
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const list = this.inFlightGovernanceWritesById.get(key);
      if (!list) {
        return;
      }
      const idx = list.findIndex((item) => item.token === token);
      if (idx !== -1) {
        list.splice(idx, 1);
      }
      if (list.length === 0) {
        this.inFlightGovernanceWritesById.delete(key);
      }
    };
  }

  private matchesInFlightGovernanceWrite(
    auditIdKey: string,
    authoritative: AuditLogRecord,
  ): boolean {
    const list = this.inFlightGovernanceWritesById.get(auditIdKey);
    if (!list) {
      return false;
    }
    return list.some((entry) =>
      this.matchesInsertedAuditLog(authoritative, entry.auditLog),
    );
  }

  private isAppliedGovernanceAuditLogMatch(auditLog: AuditLogRecord): boolean {
    const key = normalizeAuditIdKey(auditLog.auditId);
    const applied = this.appliedGovernanceAuditLogsById.get(key);
    return (
      applied !== undefined && this.matchesInsertedAuditLog(applied, auditLog)
    );
  }

  private recordUnconfirmedGovernanceWrite(auditLog: AuditLogRecord) {
    if (!this.isEvidenceGovernanceAuditLog(auditLog)) {
      return;
    }
    const key = normalizeAuditIdKey(auditLog.auditId);
    const cloned = cloneAuditLog(auditLog);
    this.governanceMutationEpoch += 1;
    const existing = this.unconfirmedGovernanceWritesById.get(key);
    if (existing) {
      if (
        existing.candidates.length < MAX_UNCONFIRMED_CANDIDATES_PER_AUDIT_ID &&
        !existing.candidates.some((recorded) =>
          this.matchesInsertedAuditLog(cloned, recorded),
        )
      ) {
        existing.candidates.push(cloned);
      }
      existing.recordedAtEpoch = this.governanceMutationEpoch;
      return;
    }
    this.unconfirmedGovernanceWritesById.set(key, {
      auditIdKey: key,
      candidates: [cloned],
      recordedAtEpoch: this.governanceMutationEpoch,
    });
  }

  private reconcileUnconfirmedWritesAgainstTrail(
    trail: AuditLogRecord[],
    startedAtEpoch: number,
  ): { hasStaleUnconfirmed: boolean; hasPendingUnconfirmed: boolean } {
    if (this.unconfirmedGovernanceWritesById.size === 0) {
      return { hasStaleUnconfirmed: false, hasPendingUnconfirmed: false };
    }
    const trailById = new Map<string, AuditLogRecord>();
    for (const row of trail) {
      if (!this.isEvidenceGovernanceAuditLog(row)) {
        continue;
      }
      const key = normalizeAuditIdKey(row.auditId);
      if (!trailById.has(key)) {
        trailById.set(key, row);
      }
    }
    let hasStaleUnconfirmed = false;
    for (const [key, entry] of [
      ...this.unconfirmedGovernanceWritesById.entries(),
    ]) {
      const authoritative = trailById.get(key);
      if (authoritative) {
        const matched =
          entry.candidates.some((candidate) =>
            this.matchesInsertedAuditLog(authoritative, candidate),
          ) || this.matchesInFlightGovernanceWrite(key, authoritative);
        this.unconfirmedGovernanceWritesById.delete(key);
        if (matched) {
          this.rememberAuditLog(cloneAuditLog(authoritative));
        }
        continue;
      }
      // Absence from a trail SELECT cannot prove PostgreSQL aborted or finished
      // the in-flight INSERT (for example when blocked on a row/FK lock). Keep
      // the write pending until the authoritative row is observed; only trigger
      // immediate bounded re-reads when this snapshot started before the error.
      if (startedAtEpoch < entry.recordedAtEpoch) {
        hasStaleUnconfirmed = true;
      }
    }
    return {
      hasStaleUnconfirmed,
      hasPendingUnconfirmed: this.unconfirmedGovernanceWritesById.size > 0,
    };
  }

  private startEvidenceGovernanceLoad(
    repository: AuditLogRepository,
    context: string,
  ): EvidenceGovernanceLoadAttempt {
    const attempt: EvidenceGovernanceLoadAttempt = {
      promise: Promise.resolve({ ok: false, error: null }),
      pendingLogs: [],
      failureReported: false,
      context,
    };
    this.evidenceGovernanceLoadInFlight = attempt;

    const runLoad = async (): Promise<EvidenceGovernanceLoadOutcome> => {
      try {
        let rereads = 0;
        for (;;) {
          const startedAtEpoch = this.governanceMutationEpoch;
          const trail = await repository.loadEvidenceGovernanceTrail();
          const { hasStaleUnconfirmed, hasPendingUnconfirmed } =
            this.reconcileUnconfirmedWritesAgainstTrail(trail, startedAtEpoch);
          if (
            hasStaleUnconfirmed &&
            rereads < MAX_EVIDENCE_GOVERNANCE_STALE_REREADS
          ) {
            rereads += 1;
            continue;
          }
          if (hasPendingUnconfirmed) {
            const error = new ApiRequestError(
              503,
              "EVIDENCE_GOVERNANCE_UNAVAILABLE",
              "Authoritative evidence governance trail has not confirmed pending writes.",
              undefined,
              true,
            );
            this.evidenceGovernanceAvailable = !repository.isEnabled?.();
            if (!attempt.failureReported) {
              attempt.failureReported = true;
              repository.reportPersistenceFailure(error, attempt.context);
            }
            return { ok: false, error };
          }
          const mergedTrail =
            attempt.pendingLogs.length === 0
              ? dedupeAuditLogs(trail)
              : dedupeAuditLogs([...trail, ...attempt.pendingLogs]);
          this.rebuildEvidenceGovernanceState(mergedTrail);
          this.evidenceGovernanceAvailable = true;
          this.evidenceGovernanceFailureCount = 0;
          this.evidenceGovernanceNextRetryAt = 0;
          return { ok: true };
        }
      } catch (error: unknown) {
        this.evidenceGovernanceAvailable = !repository.isEnabled?.();
        if (!attempt.failureReported) {
          attempt.failureReported = true;
          repository.reportPersistenceFailure(error, attempt.context);
        }
        return { ok: false, error };
      } finally {
        if (this.evidenceGovernanceLoadInFlight === attempt) {
          this.evidenceGovernanceLoadInFlight = null;
        }
      }
    };

    attempt.promise = runLoad();
    return attempt;
  }

  private recordEvidenceGovernanceRecoveryFailure(context: string) {
    this.evidenceGovernanceFailureCount += 1;
    if (context === "governance init") {
      this.evidenceGovernanceNextRetryAt = 0;
    } else {
      const backoffMs = Math.min(
        EVIDENCE_GOVERNANCE_RECOVERY_MAX_BACKOFF_MS,
        EVIDENCE_GOVERNANCE_RECOVERY_BASE_BACKOFF_MS *
          2 ** Math.max(0, this.evidenceGovernanceFailureCount - 2),
      );
      this.evidenceGovernanceNextRetryAt = Date.now() + backoffMs;
    }
  }

  private waitForEvidenceGovernanceAttempt(
    attempt: EvidenceGovernanceLoadAttempt,
    repository: AuditLogRepository,
    context: string,
  ): Promise<boolean> {
    let waiter: Promise<boolean> | null = null;
    waiter = new Promise<boolean>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        const timeoutError = new Error(
          `Evidence governance trail load timed out after ${EVIDENCE_GOVERNANCE_RECOVERY_TIMEOUT_MS}ms`,
        );
        repository.reportPersistenceFailure(timeoutError, context);
        this.evidenceGovernanceAvailable = !repository.isEnabled?.();
        this.recordEvidenceGovernanceRecoveryFailure(context);
        resolve(false);
      }, EVIDENCE_GOVERNANCE_RECOVERY_TIMEOUT_MS);
      timer.unref?.();

      attempt.promise.then((outcome) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (outcome.ok) {
          resolve(true);
          return;
        }
        if (!attempt.failureReported) {
          attempt.failureReported = true;
          repository.reportPersistenceFailure(outcome.error, context);
        }
        this.evidenceGovernanceAvailable = !repository.isEnabled?.();
        this.recordEvidenceGovernanceRecoveryFailure(context);
        resolve(false);
      });
    }).finally(() => {
      if (this.evidenceGovernanceRecoveryWaitInFlight === waiter) {
        this.evidenceGovernanceRecoveryWaitInFlight = null;
      }
    });

    this.evidenceGovernanceRecoveryWaitInFlight = waiter;
    return waiter;
  }

  private assertEvidenceGovernanceAvailable() {
    if (!this.isEvidenceGovernanceReady()) {
      void this.recoverEvidenceGovernance({
        context: "governance recovery",
      }).catch(() => undefined);
      throw new ApiRequestError(
        503,
        "EVIDENCE_GOVERNANCE_UNAVAILABLE",
        "The authoritative evidence governance trail is unavailable.",
        undefined,
        true,
      );
    }
  }

  private async ensureEvidenceGovernanceAvailable() {
    if (this.isEvidenceGovernanceReady()) {
      return;
    }
    const recovered = await this.recoverEvidenceGovernance({
      context: "governance recovery",
    });
    if (!recovered || !this.isEvidenceGovernanceReady()) {
      throw new ApiRequestError(
        503,
        "EVIDENCE_GOVERNANCE_UNAVAILABLE",
        "The authoritative evidence governance trail is unavailable.",
        undefined,
        true,
      );
    }
  }

  private runEvidenceGovernanceCommand<T>(
    command: () => Promise<T>,
  ): Promise<T> {
    const result = this.evidenceGovernanceCommands.then(command);
    this.evidenceGovernanceCommands = result.catch(() => undefined);
    return result;
  }

  private findRecentAuditLogById(auditId: string): AuditLogRecord | null {
    const key = normalizeAuditIdKey(auditId);
    return (
      this.auditLogs.find(
        (entry) => normalizeAuditIdKey(entry.auditId) === key,
      ) ?? null
    );
  }

  private findKnownAuthoritativeGovernanceAuditLogById(
    auditId: string,
  ): AuditLogRecord | null {
    const key = normalizeAuditIdKey(auditId);
    return (
      this.appliedGovernanceAuditLogsById.get(key) ??
      this.seenGovernanceAuditLogsById.get(key) ??
      this.findRecentAuditLogById(auditId)
    );
  }

  private rememberAuditLog(auditLog: AuditLogRecord): {
    record: AuditLogRecord;
    isDuplicate: boolean;
  } {
    const key = normalizeAuditIdKey(auditLog.auditId);
    const existing = this.auditLogs.find(
      (entry) => normalizeAuditIdKey(entry.auditId) === key,
    );
    if (existing) {
      return { record: existing, isDuplicate: true };
    }
    this.auditLogs = trimAuditLogs([auditLog, ...this.auditLogs]);
    return { record: auditLog, isDuplicate: false };
  }

  private matchesInsertedAuditLog(
    persisted: AuditLogRecord,
    candidate: AuditLogRecord,
  ): boolean {
    const persistedActor = persisted.actorId ?? null;
    const candidateActor = candidate.actorId ?? null;
    const actorMatches =
      persistedActor === candidateActor ||
      (isUuidLike(persistedActor) &&
        isUuidLike(candidateActor) &&
        persistedActor.toLowerCase() === candidateActor.toLowerCase());
    const persistedTenant = persisted.tenantId ?? null;
    const candidateTenant = candidate.tenantId ?? null;
    const tenantMatches =
      persistedTenant === candidateTenant ||
      (persistedTenant === null &&
        normalizeUuidOrNull(candidateTenant) === null) ||
      (isUuidLike(persistedTenant) &&
        isUuidLike(candidateTenant) &&
        persistedTenant.toLowerCase() === candidateTenant.toLowerCase());

    return (
      normalizeAuditIdKey(persisted.auditId) ===
        normalizeAuditIdKey(candidate.auditId) &&
      Date.parse(persisted.createdAt) === Date.parse(candidate.createdAt) &&
      persisted.moduleName === candidate.moduleName &&
      persisted.actionName === candidate.actionName &&
      persisted.resourceType === candidate.resourceType &&
      (persisted.resourceId ?? null) === (candidate.resourceId ?? null) &&
      persisted.requestId === candidate.requestId &&
      persisted.actorType === candidate.actorType &&
      actorMatches &&
      tenantMatches &&
      isDeepStrictEqual(
        persisted.oldValuesSummary ?? null,
        normalizeJsonSummaryForComparison(candidate.oldValuesSummary),
      ) &&
      isDeepStrictEqual(
        persisted.newValuesSummary ?? null,
        normalizeJsonSummaryForComparison(candidate.newValuesSummary),
      )
    );
  }

  private reconcileConfirmedGovernanceAuditLog(
    authoritative: AuditLogRecord,
    candidate: AuditLogRecord,
  ): AuditLogRecord {
    const key = normalizeAuditIdKey(authoritative.auditId);
    const isGovernanceAuthoritative =
      this.isEvidenceGovernanceAuditLog(authoritative);
    if (isGovernanceAuthoritative) {
      this.seenGovernanceAuditLogsById.set(key, cloneAuditLog(authoritative));
    }

    const pendingUnconfirmed = this.unconfirmedGovernanceWritesById.get(key);
    const matchesCurrentCandidate = this.matchesInsertedAuditLog(
      authoritative,
      candidate,
    );
    const matchesUnconfirmedCandidate =
      pendingUnconfirmed?.candidates.some((recorded) =>
        this.matchesInsertedAuditLog(authoritative, recorded),
      ) ?? false;
    const matchesInFlightCandidate = this.matchesInFlightGovernanceWrite(
      key,
      authoritative,
    );

    if (
      matchesCurrentCandidate ||
      matchesUnconfirmedCandidate ||
      matchesInFlightCandidate
    ) {
      if (pendingUnconfirmed) {
        this.unconfirmedGovernanceWritesById.delete(key);
      }
      this.rememberAuditLog(cloneAuditLog(authoritative));
      this.ensureGovernanceMutationApplied(authoritative);
      return cloneAuditLog(authoritative);
    }

    // When a retry observes an authoritative governance row that does not match
    // this call, any unconfirmed write, or any in-flight local write, keep the
    // state fail-closed until a full authoritative trail rebuild confirms it.
    if (
      isGovernanceAuthoritative &&
      this.auditLogRepository?.isEnabled?.() &&
      !this.appliedGovernanceAuditLogsById.has(key)
    ) {
      if (!pendingUnconfirmed) {
        this.recordUnconfirmedGovernanceWrite(candidate);
      }
      this.markEvidenceGovernanceUnavailableForConfirmation();
      return cloneAuditLog(authoritative);
    }

    if (pendingUnconfirmed) {
      this.unconfirmedGovernanceWritesById.delete(key);
    }
    return cloneAuditLog(authoritative);
  }

  private async publishConfirmedGovernanceAuditLog(
    auditLog: AuditLogRecord,
  ): Promise<AuditLogRecord> {
    const knownBeforeLookup =
      this.findKnownAuthoritativeGovernanceAuditLogById(auditLog.auditId);
    if (knownBeforeLookup) {
      return this.reconcileConfirmedGovernanceAuditLog(
        knownBeforeLookup,
        auditLog,
      );
    }

    if (this.auditLogRepository?.isEnabled?.()) {
      this.recordUnconfirmedGovernanceWrite(auditLog);
    }

    let persisted: AuditLogRecord | null = null;
    if (
      this.auditLogRepository?.isEnabled?.() &&
      typeof this.auditLogRepository.findById === "function"
    ) {
      try {
        persisted = await this.auditLogRepository.findById(auditLog.auditId);
      } catch (error: unknown) {
        const knownAfterError =
          this.findKnownAuthoritativeGovernanceAuditLogById(auditLog.auditId);
        if (knownAfterError) {
          return this.reconcileConfirmedGovernanceAuditLog(
            knownAfterError,
            auditLog,
          );
        }
        const detail = error instanceof Error ? error.message : String(error);
        this.logger.warn(
          `Audit log confirmation lookup failed during governance publish: ${detail}`,
        );
        this.recordUnconfirmedGovernanceWrite(auditLog);
        this.markEvidenceGovernanceUnavailableForConfirmation();
        throw error;
      }
    }

    if (
      persisted &&
      normalizeAuditIdKey(persisted.auditId) !==
        normalizeAuditIdKey(auditLog.auditId)
    ) {
      // A query transport returning a different primary key cannot confirm or
      // refute an ON CONFLICT (audit_id) collision for auditLog.auditId.
      persisted = null;
    }

    const knownAfterLookup =
      this.findKnownAuthoritativeGovernanceAuditLogById(auditLog.auditId);
    const authoritative = persisted ?? knownAfterLookup;
    if (!authoritative) {
      if (this.auditLogRepository?.isEnabled?.()) {
        this.recordUnconfirmedGovernanceWrite(auditLog);
        this.markEvidenceGovernanceUnavailableForConfirmation();
      }
      throw new ApiRequestError(
        503,
        "EVIDENCE_GOVERNANCE_UNAVAILABLE",
        "Unable to confirm persisted evidence governance audit log.",
        { auditId: auditLog.auditId },
        true,
      );
    }

    return this.reconcileConfirmedGovernanceAuditLog(authoritative, auditLog);
  }

  private async commitEvidenceGovernanceLog(
    input: Omit<AuditLogRecord, "auditId" | "createdAt" | "requestId"> & {
      requestId?: string;
    },
  ) {
    const auditLog = createAuditLogRecord(input);
    if (this.auditLogRepository?.isEnabled()) {
      const unregisterInFlight = this.isEvidenceGovernanceAuditLog(auditLog)
        ? this.registerInFlightGovernanceWrite(auditLog)
        : null;
      try {
        await this.auditLogRepository.append(auditLog);
      } catch (error: unknown) {
        if (
          !isDefinitePreCommitWriteRejection(error) &&
          !this.isAppliedGovernanceAuditLogMatch(auditLog)
        ) {
          this.recordUnconfirmedGovernanceWrite(auditLog);
          this.markEvidenceGovernanceUnavailableForConfirmation();
          await this.recoverEvidenceGovernance({
            force: true,
            context: "governance write confirmation",
          }).catch(() => false);
        }
        throw error;
      } finally {
        unregisterInFlight?.();
      }
    }
    // These are canonical projections of an acknowledged event, never optimistic state.
    this.rememberAuditLog(auditLog);
    this.ensureGovernanceMutationApplied(auditLog);
  }

  private compareEvidenceGovernanceLogs(
    left: AuditLogRecord,
    right: AuditLogRecord,
  ): number {
    // Match the operational latest_governance selector: a terminal snapshot wins
    // an equal timestamp. The four commands cannot reactivate the same entity ID.
    // UUIDs only settle ties between snapshots of the same status, not event order.
    const terminalRank = (log: AuditLogRecord) =>
      log.newValuesSummary?.status === "released" ||
      log.newValuesSummary?.status === "resolved"
        ? 1
        : 0;
    return (
      left.createdAt.localeCompare(right.createdAt) ||
      terminalRank(left) - terminalRank(right) ||
      left.auditId.localeCompare(right.auditId)
    );
  }

  private isEvidenceGovernanceAuditLog(auditLog: AuditLogRecord): boolean {
    if (auditLog.resourceType === "evidence_legal_hold") {
      return this.parseEvidenceLegalHold(auditLog.newValuesSummary) !== null;
    }
    if (auditLog.resourceType === "evidence_deletion_exception") {
      return (
        this.parseEvidenceDeletionException(auditLog.newValuesSummary) !== null
      );
    }
    return false;
  }

  private rebuildEvidenceGovernanceState(trail: AuditLogRecord[]) {
    this.evidenceLegalHolds.clear();
    this.evidenceLegalHoldLogs.clear();
    this.evidenceDeletionExceptions.clear();
    this.evidenceDeletionExceptionLogs.clear();
    this.appliedGovernanceAuditLogsById.clear();
    for (const auditLog of dedupeAuditLogs(trail).sort((left, right) =>
      this.compareEvidenceGovernanceLogs(left, right),
    )) {
      if (this.isEvidenceGovernanceAuditLog(auditLog)) {
        const key = normalizeAuditIdKey(auditLog.auditId);
        const cloned = cloneAuditLog(auditLog);
        this.seenGovernanceAuditLogsById.set(key, cloned);
        this.appliedGovernanceAuditLogsById.set(key, cloned);
      }
      this.applyEvidenceGovernanceLog(auditLog);
    }
  }

  private ensureGovernanceMutationApplied(auditLog: AuditLogRecord) {
    if (!this.isEvidenceGovernanceAuditLog(auditLog)) {
      return;
    }
    const key = normalizeAuditIdKey(auditLog.auditId);
    const cloned = cloneAuditLog(auditLog);
    this.seenGovernanceAuditLogsById.set(key, cloned);
    if (!this.appliedGovernanceAuditLogsById.has(key)) {
      this.appliedGovernanceAuditLogsById.set(key, cloned);
      this.applyEvidenceGovernanceLog(cloned);
    }
    if (
      this.evidenceGovernanceLoadInFlight &&
      !this.evidenceGovernanceLoadInFlight.pendingLogs.some(
        (entry) => normalizeAuditIdKey(entry.auditId) === key,
      )
    ) {
      this.evidenceGovernanceLoadInFlight.pendingLogs.push(cloned);
    }
  }

  private applyEvidenceGovernanceLog(auditLog: AuditLogRecord): boolean {
    if (auditLog.resourceType === "evidence_legal_hold") {
      const hold = this.parseEvidenceLegalHold(auditLog.newValuesSummary);
      if (hold) {
        const existingLog = this.evidenceLegalHoldLogs.get(hold.holdId);
        if (
          existingLog &&
          this.compareEvidenceGovernanceLogs(auditLog, existingLog) < 0
        ) {
          return false;
        }
        this.evidenceLegalHolds.set(hold.holdId, hold);
        this.evidenceLegalHoldLogs.set(hold.holdId, auditLog);
        return true;
      }
      return false;
    }

    if (auditLog.resourceType === "evidence_deletion_exception") {
      const exception = this.parseEvidenceDeletionException(
        auditLog.newValuesSummary,
      );
      if (exception) {
        const existingLog = this.evidenceDeletionExceptionLogs.get(
          exception.exceptionId,
        );
        if (
          existingLog &&
          this.compareEvidenceGovernanceLogs(auditLog, existingLog) < 0
        ) {
          return false;
        }
        this.evidenceDeletionExceptions.set(exception.exceptionId, exception);
        this.evidenceDeletionExceptionLogs.set(exception.exceptionId, auditLog);
        return true;
      }
    }
    return false;
  }

  private parseEvidenceLegalHold(
    payload: Record<string, unknown> | undefined,
  ): EvidenceLegalHoldRecord | null {
    if (!payload || typeof payload !== "object") {
      return null;
    }
    if (
      typeof payload.holdId !== "string" ||
      typeof payload.family !== "string" ||
      typeof payload.subjectId !== "string" ||
      typeof payload.caseNumber !== "string" ||
      typeof payload.reasonCode !== "string" ||
      typeof payload.status !== "string" ||
      typeof payload.placedByActorId !== "string" ||
      typeof payload.placedByActorType !== "string" ||
      typeof payload.placedAt !== "string"
    ) {
      return null;
    }
    return payload as unknown as EvidenceLegalHoldRecord;
  }

  private parseEvidenceDeletionException(
    payload: Record<string, unknown> | undefined,
  ): EvidenceDeletionExceptionRecord | null {
    if (!payload || typeof payload !== "object") {
      return null;
    }
    if (
      typeof payload.exceptionId !== "string" ||
      typeof payload.family !== "string" ||
      typeof payload.subjectId !== "string" ||
      typeof payload.sourceResourceType !== "string" ||
      typeof payload.sourceResourceId !== "string" ||
      typeof payload.reviewerActorId !== "string" ||
      typeof payload.expiresAt !== "string" ||
      typeof payload.reasonCode !== "string" ||
      typeof payload.status !== "string" ||
      typeof payload.requestedByActorId !== "string" ||
      typeof payload.requestedByActorType !== "string" ||
      typeof payload.requestedAt !== "string"
    ) {
      return null;
    }
    return payload as unknown as EvidenceDeletionExceptionRecord;
  }

  private requireOperationalIdentity(
    identity: OperationalIdentity | null,
  ): OperationalIdentity & { actorId: string } {
    if (!identity?.actorId) {
      throw new ApiRequestError(
        401,
        "EVIDENCE_GOVERNANCE_IDENTITY_REQUIRED",
        "Authenticated actor identity is required for evidence-governance operations.",
      );
    }
    return {
      ...identity,
      actorId: identity.actorId,
    };
  }

  private assertLegalHoldPlacementAllowed(
    family: EvidenceRetentionFamily,
    actor: OperationalIdentity,
  ) {
    const policy = getEvidenceRetentionPolicy(family);
    if (!policy.legalHold.placementActors.includes(actor.actorType)) {
      throw new ApiRequestError(
        403,
        "EVIDENCE_GOVERNANCE_FORBIDDEN",
        "Actor is not allowed to place evidence governance controls for this family.",
        {
          family,
          actorType: actor.actorType,
        },
      );
    }
  }

  private assertLegalHoldReleaseAllowed(
    family: EvidenceRetentionFamily,
    actor: OperationalIdentity,
  ) {
    const policy = getEvidenceRetentionPolicy(family);
    if (!policy.legalHold.releaseActors.includes(actor.actorType)) {
      throw new ApiRequestError(
        403,
        "EVIDENCE_GOVERNANCE_FORBIDDEN",
        "Actor is not allowed to release evidence legal holds for this family.",
        {
          family,
          actorType: actor.actorType,
        },
      );
    }
  }

  private requireNonBlank(value: string | null | undefined, field: string) {
    const normalized = value?.trim();
    if (!normalized) {
      throw new ApiRequestError(
        400,
        "EVIDENCE_GOVERNANCE_INVALID_INPUT",
        `The ${field} field is required.`,
        { field },
      );
    }
    return normalized;
  }

  private normalizeOptional(value: string | null | undefined) {
    const normalized = value?.trim();
    return normalized ? normalized : null;
  }

  private sameEvidenceSubject(
    family: EvidenceRetentionFamily,
    left: string,
    right: string,
  ) {
    // audit_id is PostgreSQL uuid, regardless of version. Other families and
    // opaque subjects retain their existing case-sensitive identity semantics.
    return (
      left === right ||
      (family === "audit_log" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          left,
        ) &&
        left.toLowerCase() === right.toLowerCase())
    );
  }

  private sameEvidenceTenant(left: string | null, right: string) {
    return (
      left === right ||
      (isUuidLike(left) &&
        isUuidLike(right) &&
        left.toLowerCase() === right.toLowerCase())
    );
  }

  private requireFutureIso(value: string, field: string) {
    const normalized = this.requireNonBlank(value, field);
    const expiresAt = new Date(normalized);
    if (
      Number.isNaN(expiresAt.getTime()) ||
      expiresAt.getTime() <= Date.now()
    ) {
      throw new ApiRequestError(
        400,
        "EVIDENCE_GOVERNANCE_INVALID_EXPIRY",
        `The ${field} field must be a future ISO timestamp.`,
        { field, expiresAt: normalized },
      );
    }
    return expiresAt.toISOString();
  }

  private requireReasonCode<T extends readonly string[]>(
    value: string,
    allowed: T,
    field: string,
  ): T[number] {
    const normalized = this.requireNonBlank(value, field);
    if (!allowed.includes(normalized)) {
      throw new ApiRequestError(
        400,
        "EVIDENCE_GOVERNANCE_INVALID_REASON_CODE",
        `The ${field} value is not supported.`,
        { field, value: normalized, allowed },
      );
    }
    return normalized as T[number];
  }

  private withEffectiveDeletionExceptionStatus(
    exception: EvidenceDeletionExceptionRecord,
  ): EvidenceDeletionExceptionRecord {
    if (exception.status !== "active") {
      return exception;
    }
    const expiresAt = new Date(exception.expiresAt);
    if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() > Date.now()) {
      return exception;
    }
    return {
      ...exception,
      status: "expired" satisfies EvidenceDeletionExceptionStatus,
    };
  }

  private persistAuditLog(
    auditLog: AuditLogRecord,
    onAck?: () => unknown,
    onAppendError?: (error: unknown) => unknown,
    onSettled?: () => void,
  ) {
    if (!this.auditLogRepository) {
      onSettled?.();
      return;
    }

    void this.auditLogRepository
      .append(auditLog)
      .then(
        () => onAck?.(),
        (error: unknown) => {
          onAppendError?.(error);
          throw error;
        },
      )
      .catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        this.logger.warn(`Audit log write-through skipped: ${detail}`);
      })
      .finally(() => {
        onSettled?.();
      });
  }
}
