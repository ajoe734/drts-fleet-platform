import { Injectable, Logger, Optional } from "@nestjs/common";
import type { PoolClient, QueryResult, QueryResultRow } from "pg";

import type {
  PartnerChannelEntryRecord,
  ReferralRevenueShareRule,
  PartnerEligibilityVerificationRecord,
  PartnerIngressCredentialRecord,
  TenantAddressRecord,
  TenantBookingApprovalDecisionRecord,
  TenantBookingApprovalRequestRecord,
  TenantApprovalRuleRecord,
  TenantApiKeyRecord,
  TenantCostCenterRecord,
  TenantNotificationPreferences,
  TenantPassengerRecord,
  TenantQuotaLedgerEntry,
  TenantQuotaPeriod,
  TenantQuotaPolicyRecord,
  TenantQuotaUsage,
  TenantSlaProfile,
  TenantUserRoleRecord,
  TenantWebhookEndpoint,
  TenantWebhookSecretRotationRecord,
  WebhookDeliveryRecord,
} from "@drts/contracts";

import { DatabaseService } from "../../common/db";

export type TenantMasterDirectoryContext = {
  passengers: TenantPassengerRecord[];
  addresses: TenantAddressRecord[];
  costCenters: TenantCostCenterRecord[];
};

export class TenantMasterDirectoryOwnershipConflict extends Error {
  readonly name = "TenantMasterDirectoryOwnershipConflict";

  constructor(
    readonly kind: "passenger" | "address",
    readonly recordId: string,
  ) {
    super(`The tenant ${kind} could not be found.`);
  }
}

/**
 * The stored tenant user is no longer the version the caller loaded. `current`
 * is the row as locked by the failed attempt, or null when it no longer exists.
 */
export class TenantUserRoleStaleWriteError extends Error {
  readonly name = "TenantUserRoleStaleWriteError";

  constructor(readonly current: TenantUserRoleRecord | null) {
    super("The tenant user changed after it was loaded.");
  }
}

type JsonRecordRow = {
  record: unknown;
};

/** Storage-only extension of the existing partner entry JSONB record. */
export type StoredReferralRateEntry = PartnerChannelEntryRecord & {
  referralRevenueShareRules?: ReferralRevenueShareRule[];
};

export type TenantPartnerQueryExecutor = {
  query<T extends QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<T>>;
};

type WebhookRetryPolicy = {
  maxAttempts: number;
  initialBackoffSeconds: number;
  backoffMultiplier: number;
  maxBackoffSeconds: number;
  retryableStatusCodes: number[];
};

type WebhookSecretRotationRecord = {
  createdAt?: string;
  secretVersion: number;
  rotatedAt: string;
  rotationReason: string | null;
  secretPreview: string;
  status?: TenantWebhookSecretRotationRecord["status"];
  ownerRef?: string | null;
  ownerName?: string | null;
  ownerType?: string | null;
  purpose?: string | null;
  expiresAt?: string | null;
  lastUsedAt?: string | null;
  lastUsedWorkload?: string | null;
  overlapEndsAt?: string | null;
  autoRevokedAt?: string | null;
  supersededByVersion?: number | null;
  revokedAt?: string | null;
  signals?: TenantWebhookSecretRotationRecord["signals"];
};

type StoredWebhookSecretRecord = WebhookSecretRotationRecord & {
  secretValue: string;
};

type WebhookRuntimeMetadata = {
  deliveryCount: number;
  failedDeliveryCount: number;
  lastAttemptAt: string | null;
  lastDeliveredAt: string | null;
  lastValidatedAt: string | null;
  nextAttemptAt: string | null;
  lastSignaturePreview: string | null;
  disabledAt: string | null;
  disableReason: "manual_disable" | "delivery_failed" | null;
  disableReasonNote?: string | null;
  retryPolicy: WebhookRetryPolicy;
  secretRotation: {
    currentVersion: number;
    rotatedAt: string;
    rotationCount: number;
    history: WebhookSecretRotationRecord[];
  };
};

export type StoredWebhookEndpointRecord = TenantWebhookEndpoint & {
  verificationNonce?: string | undefined;
  secretValue: string;
  secretCredentials?: StoredWebhookSecretRecord[];
  retryPolicy: WebhookRetryPolicy;
  runtimeMetadata: WebhookRuntimeMetadata;
  secretHistory: WebhookSecretRotationRecord[];
};

export type StoredWebhookDeliveryRecord = WebhookDeliveryRecord & {
  verificationNonce?: string | undefined;
  verificationFingerprint?: string | undefined;
  attemptedAt: string;
  nextAttemptAt: string | null;
  signatureHeader: string;
  signatureVersion: number;
  secretVersion: number;
  retryPolicySnapshot: WebhookRetryPolicy;
  rawBody: Record<string, unknown>;
};

export type StoredTenantApiKeyRecord = TenantApiKeyRecord & {
  keyHash: string;
};

export function mergeCanonicalTenantApiKeyRecord(
  existing: StoredTenantApiKeyRecord | null | undefined,
  incoming: StoredTenantApiKeyRecord,
): StoredTenantApiKeyRecord {
  if (!existing) {
    return {
      ...incoming,
      scopes: [...incoming.scopes],
      ...(incoming.signals !== undefined
        ? { signals: { ...incoming.signals } }
        : {}),
    };
  }

  const isTerminal = (record: StoredTenantApiKeyRecord) =>
    Boolean(
      record.revokedAt ||
      record.autoRevokedAt ||
      record.status === "revoked" ||
      record.status === "auto_revoked",
    );
  const isAutoRevoked = (record: StoredTenantApiKeyRecord) =>
    Boolean(
      record.autoRevokedAt ||
      record.status === "auto_revoked" ||
      record.revokeReason === "rotation_overlap_elapsed",
    );

  const existingTerminal = isTerminal(existing);
  const incomingTerminal = isTerminal(incoming);

  const existingUsedMs = existing.lastUsedAt
    ? Date.parse(existing.lastUsedAt)
    : Number.NaN;
  const incomingUsedMs = incoming.lastUsedAt
    ? Date.parse(incoming.lastUsedAt)
    : Number.NaN;
  const preferExistingUsage =
    existing.lastUsedAt !== null &&
    (incoming.lastUsedAt === null ||
      (Number.isFinite(existingUsedMs) &&
        (!Number.isFinite(incomingUsedMs) || existingUsedMs > incomingUsedMs)));

  const lastUsedAt = preferExistingUsage
    ? existing.lastUsedAt
    : incoming.lastUsedAt;
  const lastUsedWorkload = preferExistingUsage
    ? (existing.lastUsedWorkload ?? incoming.lastUsedWorkload ?? null)
    : (incoming.lastUsedWorkload ?? existing.lastUsedWorkload ?? null);

  let status: NonNullable<StoredTenantApiKeyRecord["status"]> =
    incoming.status ?? existing.status ?? "active";
  let revokedAt = incoming.revokedAt;
  let autoRevokedAt = incoming.autoRevokedAt ?? null;
  let revokeReason = incoming.revokeReason ?? null;
  let overlapEndsAt = incoming.overlapEndsAt ?? null;
  const supersededByApiKeyId =
    existing.supersededByApiKeyId ?? incoming.supersededByApiKeyId ?? null;
  const rotatedFromApiKeyId =
    existing.rotatedFromApiKeyId ?? incoming.rotatedFromApiKeyId ?? null;

  if (existingTerminal) {
    const existingAuto = isAutoRevoked(existing);
    status = existingAuto ? "auto_revoked" : "revoked";
    revokedAt =
      existing.revokedAt ??
      existing.autoRevokedAt ??
      incoming.revokedAt ??
      incoming.autoRevokedAt ??
      null;
    autoRevokedAt = existingAuto
      ? (existing.autoRevokedAt ?? existing.revokedAt ?? revokedAt)
      : null;
    revokeReason =
      existing.revokeReason ??
      (existingAuto
        ? "rotation_overlap_elapsed"
        : (incoming.revokeReason ?? "revoked"));
    overlapEndsAt = null;
  } else if (incomingTerminal) {
    const incomingAuto = isAutoRevoked(incoming);
    status = incomingAuto ? "auto_revoked" : "revoked";
    revokedAt = incoming.revokedAt ?? incoming.autoRevokedAt ?? null;
    autoRevokedAt = incomingAuto
      ? (incoming.autoRevokedAt ?? incoming.revokedAt ?? revokedAt)
      : null;
    revokeReason =
      incoming.revokeReason ??
      (incomingAuto ? "rotation_overlap_elapsed" : "revoked");
    overlapEndsAt = null;
  } else if (
    (existing.status === "overlap_active" ||
      existing.overlapEndsAt !== null ||
      existing.supersededByApiKeyId !== null) &&
    incoming.status === "active" &&
    !incoming.overlapEndsAt &&
    !incoming.supersededByApiKeyId
  ) {
    status = existing.status === "expired" ? "expired" : "overlap_active";
    overlapEndsAt = existing.overlapEndsAt ?? null;
  } else if (existing.status === "expired" && incoming.status === "active") {
    status = "expired";
  }

  const baseSignals = preferExistingUsage
    ? (existing.signals ?? incoming.signals)
    : (incoming.signals ?? existing.signals);
  const signals = baseSignals
    ? {
        ...baseSignals,
        autoRevoked: autoRevokedAt !== null,
      }
    : undefined;

  return {
    ...existing,
    ...incoming,
    scopes: [...incoming.scopes],
    lastUsedAt,
    lastUsedWorkload,
    status,
    overlapEndsAt,
    autoRevokedAt,
    rotatedFromApiKeyId,
    supersededByApiKeyId,
    revokedAt,
    revokeReason,
    ...(signals !== undefined ? { signals } : {}),
  };
}

export type StoredPartnerIngressCredentialRecord =
  PartnerIngressCredentialRecord & {
    keyHash: string;
  };

export type TenantQuotaMonthlySnapshotRecord = {
  tenantId: string;
  costCenterCode: string | null;
  period: TenantQuotaPeriod;
  periodKey: string;
  limit: TenantQuotaPolicyRecord["limit"];
  usage: TenantQuotaUsage;
  refreshedAt: string;
};

export type TenantPartnerState = {
  notificationPreferences: TenantNotificationPreferences[];
  webhookEndpoints: StoredWebhookEndpointRecord[];
  webhookDeliveries: StoredWebhookDeliveryRecord[];
  slaProfiles: TenantSlaProfile[];
  partnerEntries: PartnerChannelEntryRecord[];
  partnerIngressCredentials: StoredPartnerIngressCredentialRecord[];
  partnerEligibilityVerifications: PartnerEligibilityVerificationRecord[];
  approvalRules: TenantApprovalRuleRecord[];
  approvalRequests: TenantBookingApprovalRequestRecord[];
  approvalDecisions: TenantBookingApprovalDecisionRecord[];
  passengers: TenantPassengerRecord[];
  addresses: TenantAddressRecord[];
  costCenters: TenantCostCenterRecord[];
  quotaPolicies: TenantQuotaPolicyRecord[];
  quotaLedger: TenantQuotaLedgerEntry[];
  quotaMonthlySnapshots: TenantQuotaMonthlySnapshotRecord[];
  userRoles: TenantUserRoleRecord[];
  apiKeys: StoredTenantApiKeyRecord[];
};

export type PersistTenantPartnerChanges = {
  notificationPreferences?: readonly TenantNotificationPreferences[];
  webhookEndpoints?: readonly StoredWebhookEndpointRecord[];
  webhookDeliveries?: readonly StoredWebhookDeliveryRecord[];
  slaProfiles?: readonly TenantSlaProfile[];
  partnerEntries?: readonly PartnerChannelEntryRecord[];
  partnerIngressCredentials?: readonly StoredPartnerIngressCredentialRecord[];
  partnerEligibilityVerifications?: readonly PartnerEligibilityVerificationRecord[];
  approvalRules?: readonly TenantApprovalRuleRecord[];
  approvalRequests?: readonly TenantBookingApprovalRequestRecord[];
  approvalDecisions?: readonly TenantBookingApprovalDecisionRecord[];
  passengers?: readonly TenantPassengerRecord[];
  addresses?: readonly TenantAddressRecord[];
  costCenters?: readonly TenantCostCenterRecord[];
  quotaPolicies?: readonly TenantQuotaPolicyRecord[];
  quotaLedger?: readonly TenantQuotaLedgerEntry[];
  quotaMonthlySnapshots?: readonly TenantQuotaMonthlySnapshotRecord[];
  userRoles?: readonly TenantUserRoleRecord[];
  apiKeys?: readonly StoredTenantApiKeyRecord[];
  deletedTenantIds?: readonly string[];
  deletedPartnerEntrySlugs?: readonly string[];
  deletedPartnerIngressCredentialIds?: readonly string[];
  deletedApprovalRequestIds?: readonly string[];
  deletedApprovalDecisionIds?: readonly string[];
  deletedWebhookEndpointIds?: readonly string[];
  requireExistingWebhookEndpoints?: boolean;
};

/**
 * The change buckets `persistIdentityGovernanceChanges` knows how to write
 * inside the security-event transaction. Anything outside this set is rejected
 * rather than dropped, so an audited credential mutation can never go unwritten.
 */
export const IDENTITY_GOVERNANCE_CHANGE_KEYS = [
  "userRoles",
  "apiKeys",
  "partnerIngressCredentials",
  "webhookEndpoints",
] as const;

export type IdentityGovernanceChangeKey =
  (typeof IDENTITY_GOVERNANCE_CHANGE_KEYS)[number];

export type IdentityGovernanceChanges = Pick<
  PersistTenantPartnerChanges,
  IdentityGovernanceChangeKey
>;

@Injectable()
export class TenantPartnerRepository {
  private readonly logger = new Logger(TenantPartnerRepository.name);

  constructor(@Optional() private readonly databaseService?: DatabaseService) {}

  isEnabled() {
    return this.databaseService?.isEnabled() ?? false;
  }

  async loadReferralRateEntries(
    entrySlug?: string,
  ): Promise<StoredReferralRateEntry[]> {
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM admin.phase1_partner_channel_entries${entrySlug ? " WHERE entry_slug = $1" : ""}`,
      entrySlug ? [entrySlug] : [],
    );
    return result.rows.map((row) =>
      this.parseRecord<StoredReferralRateEntry>(
        row.record,
        "admin.phase1_partner_channel_entries",
      ),
    );
  }

  /** Patch only rate history on the locked canonical entry; never publish before COMMIT. */
  async updateReferralRevenueShareRules(
    entrySlug: string,
    update: (
      entry: StoredReferralRateEntry | null,
    ) => ReferralRevenueShareRule[],
  ) {
    return this.withTransaction(async (executor) => {
      const result = await executor.query<JsonRecordRow>(
        "SELECT record FROM admin.phase1_partner_channel_entries WHERE entry_slug = $1 FOR UPDATE",
        [entrySlug],
      );
      const entry = result.rows[0]
        ? this.parseRecord<StoredReferralRateEntry>(
            result.rows[0].record,
            "admin.phase1_partner_channel_entries",
          )
        : null;
      const rules = update(entry);
      await executor.query(
        `UPDATE admin.phase1_partner_channel_entries
         SET record = jsonb_set(record, '{referralRevenueShareRules}', $2::jsonb)
         WHERE entry_slug = $1`,
        [entrySlug, JSON.stringify(rules)],
      );
      return rules;
    });
  }

  /** Notification dispatch must observe governance committed by other instances. */
  async findNotificationPartnerEntry(entrySlug: string) {
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM admin.phase1_partner_channel_entries WHERE entry_slug = $1`,
      [entrySlug],
    );
    return (
      (result.rows[0]?.record as PartnerChannelEntryRecord | undefined) ?? null
    );
  }

  async findPartnerEntry(
    entrySlug: string,
  ): Promise<PartnerChannelEntryRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const normalizedSlug = entrySlug?.trim();
    if (!normalizedSlug) {
      return null;
    }
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM admin.phase1_partner_channel_entries WHERE entry_slug = $1`,
      [normalizedSlug],
    );
    return (
      result.rows
        .map((row) =>
          row?.record
            ? this.parseRecord<PartnerChannelEntryRecord>(
                row.record,
                "admin.phase1_partner_channel_entries",
              )
            : undefined,
        )
        .find((record) => record?.entrySlug === normalizedSlug) ?? null
    );
  }

  async readTenantMasterDirectory(
    tenantId: string,
  ): Promise<TenantMasterDirectoryContext> {
    if (!this.isEnabled())
      return { passengers: [], addresses: [], costCenters: [] };
    const [passengers, addresses, costCenters] = await Promise.all([
      this.databaseService!.query<JsonRecordRow>(
        "SELECT record FROM core.phase1_tenant_passengers WHERE tenant_id = $1 ORDER BY updated_at DESC, created_at DESC",
        [tenantId],
      ),
      this.databaseService!.query<JsonRecordRow>(
        "SELECT record FROM core.phase1_tenant_addresses WHERE tenant_id = $1 ORDER BY updated_at DESC, created_at DESC",
        [tenantId],
      ),
      this.databaseService!.query<JsonRecordRow>(
        "SELECT record FROM core.phase1_tenant_cost_centers WHERE tenant_id = $1 ORDER BY updated_at DESC, created_at DESC",
        [tenantId],
      ),
    ]);
    return {
      passengers: passengers.rows
        .map((row) =>
          this.parseRecord<TenantPassengerRecord>(
            row.record,
            "core.phase1_tenant_passengers",
          ),
        )
        .filter((row) => row.tenantId === tenantId),
      addresses: addresses.rows
        .map((row) =>
          this.parseRecord<TenantAddressRecord>(
            row.record,
            "core.phase1_tenant_addresses",
          ),
        )
        .filter((row) => row.tenantId === tenantId),
      costCenters: costCenters.rows
        .map((row) =>
          this.parseRecord<TenantCostCenterRecord>(
            row.record,
            "core.phase1_tenant_cost_centers",
          ),
        )
        .filter((row) => row.tenantId === tenantId),
    };
  }

  async findSlaProfile(tenantId: string): Promise<TenantSlaProfile | null> {
    if (!this.isEnabled()) return null;
    const result = await this.databaseService!.query<JsonRecordRow>(
      "SELECT record FROM admin.phase1_tenant_sla_profiles WHERE tenant_id = $1",
      [tenantId],
    );
    return (
      result.rows
        .map((row) =>
          this.parseRecord<TenantSlaProfile>(
            row.record,
            "admin.phase1_tenant_sla_profiles",
          ),
        )
        .find((profile) => profile.tenantId === tenantId) ?? null
    );
  }

  async listPartnerEntries(
    entrySlug?: string,
  ): Promise<PartnerChannelEntryRecord[]> {
    if (!this.isEnabled()) {
      return [];
    }
    const normalizedSlug = entrySlug?.trim();
    const result = await this.databaseService!.query<JsonRecordRow>(
      normalizedSlug
        ? `SELECT record FROM admin.phase1_partner_channel_entries WHERE entry_slug = $1`
        : `SELECT record FROM admin.phase1_partner_channel_entries ORDER BY updated_at DESC, created_at DESC`,
      normalizedSlug ? [normalizedSlug] : [],
    );
    return result.rows
      .map((row) =>
        row?.record
          ? this.parseRecord<PartnerChannelEntryRecord>(
              row.record,
              "admin.phase1_partner_channel_entries",
            )
          : undefined,
      )
      .filter((record): record is PartnerChannelEntryRecord =>
        Boolean(
          record && (!normalizedSlug || record.entrySlug === normalizedSlug),
        ),
      );
  }

  async listPartnerIngressCredentials(
    entrySlug?: string,
  ): Promise<StoredPartnerIngressCredentialRecord[]> {
    if (!this.isEnabled()) {
      return [];
    }
    const normalizedSlug = entrySlug?.trim();
    const result = await this.databaseService!.query<JsonRecordRow>(
      normalizedSlug
        ? `SELECT record FROM admin.phase1_partner_ingress_credentials WHERE entry_slug = $1 ORDER BY created_at DESC`
        : `SELECT record FROM admin.phase1_partner_ingress_credentials ORDER BY created_at DESC`,
      normalizedSlug ? [normalizedSlug] : [],
    );
    return result.rows
      .map((row) =>
        row?.record
          ? this.parseRecord<StoredPartnerIngressCredentialRecord>(
              row.record,
              "admin.phase1_partner_ingress_credentials",
            )
          : undefined,
      )
      .filter((record): record is StoredPartnerIngressCredentialRecord =>
        Boolean(
          record && (!normalizedSlug || record.entrySlug === normalizedSlug),
        ),
      );
  }

  async findNotificationWebhookEndpoint(tenantId: string, webhookId: string) {
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM admin.phase1_tenant_webhook_endpoints
       WHERE tenant_id = $1 AND webhook_id = $2`,
      [tenantId, webhookId],
    );
    return (
      result.rows
        .map((row) => row.record as StoredWebhookEndpointRecord | undefined)
        .find(
          (record) =>
            record?.tenantId === tenantId && record?.webhookId === webhookId,
        ) ?? null
    );
  }

  async findNotificationWebhookDelivery(deliveryId: string) {
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM admin.phase1_tenant_webhook_deliveries WHERE delivery_id = $1`,
      [deliveryId],
    );
    return (
      (result.rows[0]?.record as StoredWebhookDeliveryRecord | undefined) ??
      null
    );
  }

  async findTenantApiKey(
    apiKeyId: string,
    tenantId?: string | null,
    executor?: TenantPartnerQueryExecutor,
  ): Promise<StoredTenantApiKeyRecord | null> {
    if (!executor && !this.isEnabled()) {
      return null;
    }
    const target = executor ?? this.databaseService!;
    const result = await target.query<JsonRecordRow>(
      `SELECT record FROM admin.phase1_tenant_api_keys WHERE api_key_id = $1`,
      [apiKeyId],
    );
    return (
      result.rows
        .map((row) =>
          row?.record
            ? this.parseRecord<StoredTenantApiKeyRecord>(
                row.record,
                "admin.phase1_tenant_api_keys",
              )
            : undefined,
        )
        .find(
          (record) =>
            record?.apiKeyId === apiKeyId &&
            (!tenantId || record.tenantId === tenantId),
        ) ?? null
    );
  }

  /** No HTTP under this lock. Apply usage/outcomes to the current row, never a send snapshot. */
  async recordNotificationAttempt(
    webhookId: string,
    deliveryId: string,
    update: (
      endpoint: StoredWebhookEndpointRecord,
      delivery: StoredWebhookDeliveryRecord | null,
    ) => {
      endpoint: StoredWebhookEndpointRecord;
      delivery: StoredWebhookDeliveryRecord;
    },
  ) {
    return this.withTransaction(async (executor) => {
      const endpoints = await executor.query<JsonRecordRow>(
        `SELECT record FROM admin.phase1_tenant_webhook_endpoints
         WHERE webhook_id = $1 FOR UPDATE`,
        [webhookId],
      );
      if (!endpoints.rows[0])
        throw new Error("Notification endpoint disappeared during dispatch");
      const deliveries = await executor.query<JsonRecordRow>(
        `SELECT record FROM admin.phase1_tenant_webhook_deliveries
         WHERE delivery_id = $1 FOR UPDATE`,
        [deliveryId],
      );
      const records = update(
        endpoints.rows[0].record as StoredWebhookEndpointRecord,
        (deliveries.rows[0]?.record as
          | StoredWebhookDeliveryRecord
          | undefined) ?? null,
      );
      await this.persistWebhookEndpointsWithExecutor(executor, [
        records.endpoint,
      ]);
      await this.persistWebhookDeliveriesWithExecutor(executor, [
        records.delivery,
      ]);
      return records;
    });
  }

  async findPartnerEligibilityVerification(
    eligibilityVerificationId: string,
  ): Promise<PartnerEligibilityVerificationRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }

    const result = await this.databaseService!.query<JsonRecordRow>(
      `
        SELECT record
        FROM admin.phase1_partner_eligibility_verifications
        WHERE eligibility_verification_id = $1
        LIMIT 1
      `,
      [eligibilityVerificationId],
    );
    const row = result.rows[0];
    return row
      ? this.parseRecord<PartnerEligibilityVerificationRecord>(
          row.record,
          "admin.phase1_partner_eligibility_verifications",
        )
      : null;
  }

  async listPartnerEligibilityReviewQueue(): Promise<
    PartnerEligibilityVerificationRecord[]
  > {
    if (!this.isEnabled()) {
      return [];
    }

    const result = await this.databaseService!.query<JsonRecordRow>(
      `
        SELECT record
        FROM admin.phase1_partner_eligibility_verifications
        WHERE verification_status IN ('manual_review', 'ineligible')
        ORDER BY
          CASE WHEN verification_status = 'manual_review' THEN 0 ELSE 1 END,
          updated_at DESC
      `,
    );
    return result.rows.map((row) =>
      this.parseRecord<PartnerEligibilityVerificationRecord>(
        row.record,
        "admin.phase1_partner_eligibility_verifications",
      ),
    );
  }

  async compareAndSetPartnerEligibilityVerification(
    verification: PartnerEligibilityVerificationRecord,
    expectedUpdatedAt: string,
  ) {
    if (!this.isEnabled()) {
      return false;
    }

    const result = await this.databaseService!.query<{ updated_at: Date }>(
      `
        UPDATE admin.phase1_partner_eligibility_verifications
        SET
          verification_status = $2,
          updated_at = $3,
          record = $4::jsonb
        WHERE eligibility_verification_id = $1
          AND updated_at = $5::timestamptz
          AND verification_status IN ('manual_review', 'ineligible')
        RETURNING updated_at
      `,
      [
        verification.eligibilityVerificationId,
        verification.verificationStatus,
        verification.updatedAt,
        JSON.stringify(verification),
        expectedUpdatedAt,
      ],
    );
    return result.rows.length === 1;
  }

  // Load a JSONB-record table for state hydration, degrading gracefully when the
  // relation is absent. Phase-1 persistence is intentionally partial (several
  // tables are referenced-but-not-migrated), so a single missing relation must
  // NOT abort the entire tenant-partner load -- otherwise userRoles, cost
  // centers, quotas, etc. silently fall back to in-memory seeds even though
  // their tables exist and are populated.
  private async loadRows(text: string): Promise<{ rows: JsonRecordRow[] }> {
    try {
      return await this.databaseService!.query<JsonRecordRow>(text);
    } catch (error) {
      const code =
        error && typeof error === "object"
          ? (error as { code?: string }).code
          : undefined;
      if (code === "42P01") {
        this.logger.warn(
          `Tenant-partner load skipped a missing relation: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return { rows: [] };
      }
      throw error;
    }
  }

  async loadState(): Promise<TenantPartnerState> {
    if (!this.isEnabled()) {
      return {
        notificationPreferences: [],
        webhookEndpoints: [],
        webhookDeliveries: [],
        slaProfiles: [],
        partnerEntries: [],
        partnerIngressCredentials: [],
        partnerEligibilityVerifications: [],
        approvalRules: [],
        approvalRequests: [],
        approvalDecisions: [],
        passengers: [],
        addresses: [],
        costCenters: [],
        quotaPolicies: [],
        quotaLedger: [],
        quotaMonthlySnapshots: [],
        userRoles: [],
        apiKeys: [],
      };
    }

    const [
      notificationResult,
      webhookEndpointsResult,
      webhookDeliveriesResult,
      slaProfileResult,
      partnerEntriesResult,
      partnerIngressCredentialsResult,
      partnerEligibilityVerificationsResult,
      approvalRulesResult,
      approvalRequestsResult,
      approvalDecisionsResult,
      passengersResult,
      addressesResult,
      costCentersResult,
      quotaPoliciesResult,
      quotaLedgerResult,
      quotaMonthlySnapshotsResult,
      userRolesResult,
      apiKeysResult,
    ] = await Promise.all([
      this.loadRows(
        `
          SELECT record
          FROM admin.phase1_tenant_notification_preferences
          ORDER BY updated_at DESC
        `,
      ),
      this.loadRows(
        `
          SELECT record
          FROM admin.phase1_tenant_webhook_endpoints
          ORDER BY updated_at DESC, created_at DESC
        `,
      ),
      this.loadRows(
        `
          SELECT record
          FROM admin.phase1_tenant_webhook_deliveries
          ORDER BY created_at DESC
        `,
      ),
      this.loadRows(
        `
          SELECT record
          FROM admin.phase1_tenant_sla_profiles
          ORDER BY updated_at DESC
        `,
      ),
      this.loadRows(
        `
          SELECT record
          FROM admin.phase1_partner_channel_entries
          ORDER BY updated_at DESC, created_at DESC
        `,
      ),
      this.loadRows(
        `
          SELECT record
          FROM admin.phase1_partner_ingress_credentials
          ORDER BY created_at DESC
        `,
      ),
      this.loadRows(
        `
          SELECT record
          FROM admin.phase1_partner_eligibility_verifications
          ORDER BY verified_at DESC, updated_at DESC
        `,
      ),
      this.loadRows(
        `
          SELECT record
          FROM core.phase1_tenant_approval_rules
          ORDER BY tenant_id ASC, updated_at DESC, created_at DESC
        `,
      ),
      this.loadRows(
        `
          SELECT record
          FROM core.phase1_tenant_approval_requests
          ORDER BY created_at DESC, approval_request_id DESC
        `,
      ),
      this.loadRows(
        `
          SELECT record
          FROM core.phase1_tenant_approval_decisions
          ORDER BY decided_at DESC, decision_id DESC
        `,
      ),
      this.loadRows(
        `
          SELECT record
          FROM core.phase1_tenant_passengers
          ORDER BY updated_at DESC, created_at DESC
        `,
      ),
      this.loadRows(
        `
          SELECT record
          FROM core.phase1_tenant_addresses
          ORDER BY updated_at DESC, created_at DESC
        `,
      ),
      this.loadRows(
        `
          SELECT record
          FROM core.phase1_tenant_cost_centers
          ORDER BY updated_at DESC, created_at DESC
        `,
      ),
      this.loadRows(
        `
          SELECT record
          FROM core.phase1_tenant_quota_policies
          ORDER BY updated_at DESC, created_at DESC
        `,
      ),
      this.loadRows(
        `
          SELECT record
          FROM core.phase1_tenant_quota_ledger
          ORDER BY created_at DESC, ledger_entry_id DESC
        `,
      ),
      this.loadRows(
        `
          SELECT record
          FROM core.phase1_tenant_quota_monthly_snapshots
          ORDER BY refreshed_at DESC
        `,
      ),
      // This migrated table is the authority for tenant token issuance.
      // A missing relation must not look like an empty directory to bootstrap.
      this.databaseService!.query<JsonRecordRow>(
        `
          SELECT record
          FROM admin.phase1_tenant_user_roles
          ORDER BY updated_at DESC, invited_at DESC
        `,
      ),
      this.loadRows(
        `
          SELECT record
          FROM admin.phase1_tenant_api_keys
          ORDER BY created_at DESC
        `,
      ),
    ]);

    return {
      notificationPreferences: notificationResult.rows.map((row) =>
        this.parseRecord<TenantNotificationPreferences>(
          row.record,
          "admin.phase1_tenant_notification_preferences",
        ),
      ),
      webhookEndpoints: webhookEndpointsResult.rows.map((row) =>
        this.parseRecord<StoredWebhookEndpointRecord>(
          row.record,
          "admin.phase1_tenant_webhook_endpoints",
        ),
      ),
      webhookDeliveries: webhookDeliveriesResult.rows.map((row) =>
        this.parseRecord<StoredWebhookDeliveryRecord>(
          row.record,
          "admin.phase1_tenant_webhook_deliveries",
        ),
      ),
      slaProfiles: slaProfileResult.rows.map((row) =>
        this.parseRecord<TenantSlaProfile>(
          row.record,
          "admin.phase1_tenant_sla_profiles",
        ),
      ),
      partnerEntries: partnerEntriesResult.rows.map((row) =>
        this.parseRecord<PartnerChannelEntryRecord>(
          row.record,
          "admin.phase1_partner_channel_entries",
        ),
      ),
      partnerIngressCredentials: partnerIngressCredentialsResult.rows.map(
        (row) =>
          this.parseRecord<StoredPartnerIngressCredentialRecord>(
            row.record,
            "admin.phase1_partner_ingress_credentials",
          ),
      ),
      partnerEligibilityVerifications:
        partnerEligibilityVerificationsResult.rows.map((row) =>
          this.parseRecord<PartnerEligibilityVerificationRecord>(
            row.record,
            "admin.phase1_partner_eligibility_verifications",
          ),
        ),
      approvalRules: approvalRulesResult.rows.map((row) =>
        this.parseRecord<TenantApprovalRuleRecord>(
          row.record,
          "core.phase1_tenant_approval_rules",
        ),
      ),
      approvalRequests: approvalRequestsResult.rows.map((row) =>
        this.parseRecord<TenantBookingApprovalRequestRecord>(
          row.record,
          "core.phase1_tenant_approval_requests",
        ),
      ),
      approvalDecisions: approvalDecisionsResult.rows.map((row) =>
        this.parseRecord<TenantBookingApprovalDecisionRecord>(
          row.record,
          "core.phase1_tenant_approval_decisions",
        ),
      ),
      passengers: passengersResult.rows.map((row) =>
        this.parseRecord<TenantPassengerRecord>(
          row.record,
          "core.phase1_tenant_passengers",
        ),
      ),
      addresses: addressesResult.rows.map((row) =>
        this.parseRecord<TenantAddressRecord>(
          row.record,
          "core.phase1_tenant_addresses",
        ),
      ),
      costCenters: costCentersResult.rows.map((row) =>
        this.parseRecord<TenantCostCenterRecord>(
          row.record,
          "core.phase1_tenant_cost_centers",
        ),
      ),
      quotaPolicies: quotaPoliciesResult.rows.map((row) =>
        this.parseRecord<TenantQuotaPolicyRecord>(
          row.record,
          "core.phase1_tenant_quota_policies",
        ),
      ),
      quotaLedger: quotaLedgerResult.rows.map((row) =>
        this.parseRecord<TenantQuotaLedgerEntry>(
          row.record,
          "core.phase1_tenant_quota_ledger",
        ),
      ),
      quotaMonthlySnapshots: quotaMonthlySnapshotsResult.rows.map((row) =>
        this.parseRecord<TenantQuotaMonthlySnapshotRecord>(
          row.record,
          "core.phase1_tenant_quota_monthly_snapshots",
        ),
      ),
      userRoles: userRolesResult.rows.map((row) =>
        this.parseRecord<TenantUserRoleRecord>(
          row.record,
          "admin.phase1_tenant_user_roles",
        ),
      ),
      apiKeys: apiKeysResult.rows.map((row) =>
        this.parseRecord<StoredTenantApiKeyRecord>(
          row.record,
          "admin.phase1_tenant_api_keys",
        ),
      ),
    };
  }

  /** One configuration command is one commit, including a full rule reorder. */
  async persistConfigurationChanges(changes: PersistTenantPartnerChanges) {
    if (!this.isEnabled()) return;
    await this.withTransaction((executor) =>
      this.persistChanges(changes, executor),
    );
  }

  async persistChanges(
    changes: PersistTenantPartnerChanges,
    executor?: TenantPartnerQueryExecutor,
  ): Promise<void> {
    if (!this.isEnabled()) {
      return;
    }

    // A rejected directory row must also roll back any earlier writes from the
    // same command. Reuse an enclosing transaction when its owner supplied one.
    if (
      !executor &&
      ((changes.passengers?.length ?? 0) > 0 ||
        (changes.addresses?.length ?? 0) > 0)
    ) {
      return this.withTransaction((client) =>
        this.persistChanges(changes, client),
      );
    }

    const target = executor ?? this.databaseService!;
    const writes: Promise<unknown>[] = [];

    for (const tenantId of changes.deletedTenantIds ?? []) {
      writes.push(
        target.query(
          `DELETE FROM admin.phase1_tenant_notification_preferences WHERE tenant_id = $1`,
          [tenantId],
        ),
      );
      writes.push(
        target.query(
          `DELETE FROM admin.phase1_tenant_sla_profiles WHERE tenant_id = $1`,
          [tenantId],
        ),
      );
      writes.push(
        target.query(
          `DELETE FROM admin.phase1_partner_channel_entries WHERE tenant_id = $1`,
          [tenantId],
        ),
      );
      writes.push(
        target.query(
          `DELETE FROM admin.phase1_partner_eligibility_verifications WHERE tenant_id = $1`,
          [tenantId],
        ),
      );
      writes.push(
        target.query(
          `DELETE FROM core.phase1_tenant_approval_rules WHERE tenant_id = $1`,
          [tenantId],
        ),
      );
      writes.push(
        target.query(
          `DELETE FROM admin.phase1_tenant_webhook_endpoints WHERE tenant_id = $1`,
          [tenantId],
        ),
      );
      writes.push(
        target.query(
          `DELETE FROM admin.phase1_tenant_webhook_deliveries WHERE tenant_id = $1`,
          [tenantId],
        ),
      );
      writes.push(
        target.query(
          `DELETE FROM core.phase1_tenant_passengers WHERE tenant_id = $1`,
          [tenantId],
        ),
      );
      writes.push(
        target.query(
          `DELETE FROM core.phase1_tenant_addresses WHERE tenant_id = $1`,
          [tenantId],
        ),
      );
      writes.push(
        target.query(
          `DELETE FROM core.phase1_tenant_cost_centers WHERE tenant_id = $1`,
          [tenantId],
        ),
      );
      writes.push(
        target.query(
          `DELETE FROM core.phase1_tenant_quota_policies WHERE tenant_id = $1`,
          [tenantId],
        ),
      );
      writes.push(
        target.query(
          `DELETE FROM core.phase1_tenant_quota_ledger WHERE tenant_id = $1`,
          [tenantId],
        ),
      );
      writes.push(
        target.query(
          `DELETE FROM core.phase1_tenant_quota_monthly_snapshots WHERE tenant_id = $1`,
          [tenantId],
        ),
      );
      writes.push(
        target.query(
          `DELETE FROM admin.phase1_tenant_user_roles WHERE tenant_id = $1`,
          [tenantId],
        ),
      );
      writes.push(
        target.query(
          `DELETE FROM admin.phase1_tenant_api_keys WHERE tenant_id = $1`,
          [tenantId],
        ),
      );
    }

    for (const entrySlug of changes.deletedPartnerEntrySlugs ?? []) {
      writes.push(
        target.query(
          `DELETE FROM admin.phase1_partner_ingress_credentials WHERE entry_slug = $1`,
          [entrySlug],
        ),
      );
    }

    for (const keyId of changes.deletedPartnerIngressCredentialIds ?? []) {
      writes.push(
        target.query(
          `DELETE FROM admin.phase1_partner_ingress_credentials WHERE key_id = $1`,
          [keyId],
        ),
      );
    }

    for (const approvalRequestId of changes.deletedApprovalRequestIds ?? []) {
      writes.push(
        target.query(
          `DELETE FROM core.phase1_tenant_approval_decisions WHERE approval_request_id = $1`,
          [approvalRequestId],
        ),
      );
      writes.push(
        target.query(
          `DELETE FROM core.phase1_tenant_approval_requests WHERE approval_request_id = $1`,
          [approvalRequestId],
        ),
      );
    }

    for (const decisionId of changes.deletedApprovalDecisionIds ?? []) {
      writes.push(
        target.query(
          `DELETE FROM core.phase1_tenant_approval_decisions WHERE decision_id = $1`,
          [decisionId],
        ),
      );
    }

    for (const webhookId of changes.deletedWebhookEndpointIds ?? []) {
      writes.push(
        target.query(
          `DELETE FROM admin.phase1_tenant_webhook_endpoints WHERE webhook_id = $1`,
          [webhookId],
        ),
      );
    }

    for (const preferences of changes.notificationPreferences ?? []) {
      writes.push(
        target.query(
          `
            INSERT INTO admin.phase1_tenant_notification_preferences (
              tenant_id,
              updated_at,
              record
            ) VALUES (
              $1, $2, $3::jsonb
            )
            ON CONFLICT (tenant_id) DO UPDATE SET
              updated_at = EXCLUDED.updated_at,
              record = EXCLUDED.record
          `,
          [
            preferences.tenantId,
            preferences.updatedAt,
            JSON.stringify(preferences),
          ],
        ),
      );
    }

    for (const slaProfile of changes.slaProfiles ?? []) {
      writes.push(
        target.query(
          `
            INSERT INTO admin.phase1_tenant_sla_profiles (
              tenant_id,
              updated_at,
              record
            ) VALUES (
              $1, $2, $3::jsonb
            )
            ON CONFLICT (tenant_id) DO UPDATE SET
              updated_at = EXCLUDED.updated_at,
              record = EXCLUDED.record
          `,
          [
            slaProfile.tenantId,
            slaProfile.updatedAt,
            JSON.stringify(slaProfile),
          ],
        ),
      );
    }

    for (const entry of changes.partnerEntries ?? []) {
      writes.push(
        target.query(
          `
            INSERT INTO admin.phase1_partner_channel_entries (
              entry_slug,
              tenant_id,
              partner_id,
              program_id,
              bank_code,
              status,
              created_at,
              updated_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb
            )
            ON CONFLICT (entry_slug) DO UPDATE SET
              tenant_id = EXCLUDED.tenant_id,
              partner_id = EXCLUDED.partner_id,
              program_id = EXCLUDED.program_id,
              bank_code = EXCLUDED.bank_code,
              status = EXCLUDED.status,
              created_at = EXCLUDED.created_at,
              updated_at = EXCLUDED.updated_at,
              record = CASE
                WHEN admin.phase1_partner_channel_entries.record ? 'referralRevenueShareRules'
                THEN jsonb_set(EXCLUDED.record, '{referralRevenueShareRules}',
                  admin.phase1_partner_channel_entries.record->'referralRevenueShareRules')
                ELSE EXCLUDED.record END
          `,
          [
            entry.entrySlug,
            entry.tenantId,
            entry.partnerId,
            entry.programId,
            entry.bankCode,
            entry.status,
            entry.createdAt,
            entry.updatedAt,
            JSON.stringify(entry),
          ],
        ),
      );
    }

    if ((changes.partnerIngressCredentials?.length ?? 0) > 0) {
      writes.push(
        this.persistPartnerIngressCredentialsWithExecutor(
          target,
          changes.partnerIngressCredentials ?? [],
        ),
      );
    }

    for (const verification of changes.partnerEligibilityVerifications ?? []) {
      writes.push(
        target.query(
          `
            INSERT INTO admin.phase1_partner_eligibility_verifications (
              eligibility_verification_id,
              tenant_id,
              partner_id,
              program_id,
              entry_slug,
              verification_status,
              verified_at,
              updated_at,
              expires_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb
            )
            ON CONFLICT (eligibility_verification_id) DO UPDATE SET
              tenant_id = EXCLUDED.tenant_id,
              partner_id = EXCLUDED.partner_id,
              program_id = EXCLUDED.program_id,
              entry_slug = EXCLUDED.entry_slug,
              verification_status = EXCLUDED.verification_status,
              verified_at = EXCLUDED.verified_at,
              updated_at = EXCLUDED.updated_at,
              expires_at = EXCLUDED.expires_at,
              record = EXCLUDED.record
          `,
          [
            verification.eligibilityVerificationId,
            verification.tenantId,
            verification.partnerId,
            verification.partnerProgramId,
            verification.partnerEntrySlug,
            verification.verificationStatus,
            verification.verifiedAt,
            verification.updatedAt,
            verification.expiresAt,
            JSON.stringify(verification),
          ],
        ),
      );
    }

    for (const rule of changes.approvalRules ?? []) {
      writes.push(
        target.query(
          `
            INSERT INTO core.phase1_tenant_approval_rules (
              rule_id,
              tenant_id,
              active_flag,
              created_at,
              updated_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6::jsonb
            )
            ON CONFLICT (rule_id) DO UPDATE SET
              tenant_id = EXCLUDED.tenant_id,
              active_flag = EXCLUDED.active_flag,
              created_at = EXCLUDED.created_at,
              updated_at = EXCLUDED.updated_at,
              record = EXCLUDED.record
          `,
          [
            rule.ruleId,
            rule.tenantId,
            rule.activeFlag,
            rule.createdAt,
            rule.updatedAt,
            JSON.stringify(rule),
          ],
        ),
      );
    }

    for (const request of changes.approvalRequests ?? []) {
      writes.push(
        target.query(
          `
            INSERT INTO core.phase1_tenant_approval_requests (
              approval_request_id,
              tenant_id,
              booking_id,
              order_id,
              evaluation_id,
              status,
              timeout_at,
              escalated_at,
              created_at,
              resolved_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb
            )
            ON CONFLICT (approval_request_id) DO UPDATE SET
              tenant_id = EXCLUDED.tenant_id,
              booking_id = EXCLUDED.booking_id,
              order_id = EXCLUDED.order_id,
              evaluation_id = EXCLUDED.evaluation_id,
              status = EXCLUDED.status,
              timeout_at = EXCLUDED.timeout_at,
              escalated_at = EXCLUDED.escalated_at,
              created_at = EXCLUDED.created_at,
              resolved_at = EXCLUDED.resolved_at,
              record = EXCLUDED.record
          `,
          [
            request.approvalRequestId,
            request.tenantId,
            request.bookingId,
            request.orderId,
            request.evaluationId,
            request.status,
            request.timeoutAt,
            request.escalatedAt,
            request.createdAt,
            request.resolvedAt,
            JSON.stringify(request),
          ],
        ),
      );
    }

    for (const decision of changes.approvalDecisions ?? []) {
      writes.push(
        target.query(
          `
            INSERT INTO core.phase1_tenant_approval_decisions (
              decision_id,
              approval_request_id,
              actor_user_id,
              decision,
              reason_code,
              decided_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7::jsonb
            )
            ON CONFLICT (decision_id) DO UPDATE SET
              approval_request_id = EXCLUDED.approval_request_id,
              actor_user_id = EXCLUDED.actor_user_id,
              decision = EXCLUDED.decision,
              reason_code = EXCLUDED.reason_code,
              decided_at = EXCLUDED.decided_at,
              record = EXCLUDED.record
          `,
          [
            decision.decisionId,
            decision.approvalRequestId,
            decision.actorUserId,
            decision.decision,
            decision.reasonCode,
            decision.decidedAt,
            JSON.stringify(decision),
          ],
        ),
      );
    }

    if ((changes.webhookEndpoints?.length ?? 0) > 0) {
      writes.push(
        this.persistWebhookEndpointsWithExecutor(
          target,
          changes.webhookEndpoints ?? [],
          Boolean(changes.requireExistingWebhookEndpoints),
        ),
      );
    }

    if ((changes.webhookDeliveries?.length ?? 0) > 0) {
      writes.push(
        this.persistWebhookDeliveriesWithExecutor(
          target,
          changes.webhookDeliveries ?? [],
        ),
      );
    }

    for (const passenger of changes.passengers ?? []) {
      writes.push(
        target
          .query(
            `
            INSERT INTO core.phase1_tenant_passengers AS tenant_passenger (
              passenger_id,
              tenant_id,
              active_flag,
              created_at,
              updated_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6::jsonb
            )
            ON CONFLICT (passenger_id) DO UPDATE SET
              active_flag = EXCLUDED.active_flag,
              created_at = EXCLUDED.created_at,
              updated_at = EXCLUDED.updated_at,
              record = EXCLUDED.record
            WHERE tenant_passenger.tenant_id = EXCLUDED.tenant_id
            RETURNING passenger_id
          `,
            [
              passenger.passengerId,
              passenger.tenantId,
              passenger.activeFlag,
              passenger.createdAt,
              passenger.updatedAt,
              JSON.stringify(passenger),
            ],
          )
          .then((result) => {
            if (result.rows.length !== 1) {
              throw new TenantMasterDirectoryOwnershipConflict(
                "passenger",
                passenger.passengerId,
              );
            }
          }),
      );
    }

    for (const address of changes.addresses ?? []) {
      writes.push(
        target
          .query(
            `
            INSERT INTO core.phase1_tenant_addresses AS tenant_address (
              address_id,
              tenant_id,
              active_flag,
              created_at,
              updated_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6::jsonb
            )
            ON CONFLICT (address_id) DO UPDATE SET
              active_flag = EXCLUDED.active_flag,
              created_at = EXCLUDED.created_at,
              updated_at = EXCLUDED.updated_at,
              record = EXCLUDED.record
            WHERE tenant_address.tenant_id = EXCLUDED.tenant_id
            RETURNING address_id
          `,
            [
              address.addressId,
              address.tenantId,
              address.activeFlag,
              address.createdAt,
              address.updatedAt,
              JSON.stringify(address),
            ],
          )
          .then((result) => {
            if (result.rows.length !== 1) {
              throw new TenantMasterDirectoryOwnershipConflict(
                "address",
                address.addressId,
              );
            }
          }),
      );
    }

    for (const costCenter of changes.costCenters ?? []) {
      writes.push(
        target.query(
          `
            INSERT INTO core.phase1_tenant_cost_centers (
              tenant_id,
              code,
              active_flag,
              created_at,
              updated_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6::jsonb
            )
            ON CONFLICT (tenant_id, code) DO UPDATE SET
              active_flag = EXCLUDED.active_flag,
              created_at = EXCLUDED.created_at,
              updated_at = EXCLUDED.updated_at,
              record = EXCLUDED.record
          `,
          [
            costCenter.tenantId,
            costCenter.code,
            costCenter.activeFlag,
            costCenter.createdAt,
            costCenter.updatedAt,
            JSON.stringify(costCenter),
          ],
        ),
      );
    }

    for (const policy of changes.quotaPolicies ?? []) {
      const conflictClause = this.buildQuotaPolicyConflictClause(
        policy.costCenterCode,
      );
      writes.push(
        target.query(
          `
            INSERT INTO core.phase1_tenant_quota_policies (
              tenant_id,
              cost_center_code,
              period,
              updated_at,
              created_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6::jsonb
            )
            ${conflictClause} DO UPDATE SET
              updated_at = EXCLUDED.updated_at,
              created_at = EXCLUDED.created_at,
              record = EXCLUDED.record
          `,
          [
            policy.tenantId,
            policy.costCenterCode,
            policy.period,
            policy.updatedAt,
            policy.createdAt,
            JSON.stringify(policy),
          ],
        ),
      );
    }

    for (const entry of changes.quotaLedger ?? []) {
      writes.push(
        target.query(
          `
            INSERT INTO core.phase1_tenant_quota_ledger (
              ledger_entry_id,
              tenant_id,
              cost_center_code,
              period_key,
              dimension,
              entry_type,
              booking_id,
              evaluation_id,
              created_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb
            )
            ON CONFLICT (ledger_entry_id) DO UPDATE SET
              tenant_id = EXCLUDED.tenant_id,
              cost_center_code = EXCLUDED.cost_center_code,
              period_key = EXCLUDED.period_key,
              dimension = EXCLUDED.dimension,
              entry_type = EXCLUDED.entry_type,
              booking_id = EXCLUDED.booking_id,
              evaluation_id = EXCLUDED.evaluation_id,
              created_at = EXCLUDED.created_at,
              record = EXCLUDED.record
          `,
          [
            entry.ledgerEntryId,
            entry.tenantId,
            entry.costCenterCode,
            entry.periodKey,
            entry.dimension,
            entry.entryType,
            entry.bookingId,
            entry.evaluationId,
            entry.createdAt,
            JSON.stringify(entry),
          ],
        ),
      );
    }

    for (const snapshot of changes.quotaMonthlySnapshots ?? []) {
      const conflictClause = this.buildQuotaSnapshotConflictClause(
        snapshot.costCenterCode,
      );
      writes.push(
        target.query(
          `
            INSERT INTO core.phase1_tenant_quota_monthly_snapshots (
              tenant_id,
              cost_center_code,
              period,
              period_key,
              refreshed_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6::jsonb
            )
            ${conflictClause} DO UPDATE SET
              refreshed_at = EXCLUDED.refreshed_at,
              record = EXCLUDED.record
          `,
          [
            snapshot.tenantId,
            snapshot.costCenterCode,
            snapshot.period,
            snapshot.periodKey,
            snapshot.refreshedAt,
            JSON.stringify(snapshot),
          ],
        ),
      );
    }

    if ((changes.userRoles?.length ?? 0) > 0) {
      writes.push(
        this.persistTenantUserRolesWithExecutor(
          target,
          changes.userRoles ?? [],
        ).then((outdated) => {
          // The rest of the change set is still valid, so only these are left
          // out. The next read for a login refreshes the outdated copy.
          if (outdated.length > 0)
            this.logger.warn(
              `Kept the newer stored tenant user for: ${outdated
                .map((user) => user.userId)
                .join(", ")}`,
            );
        }),
      );
    }

    if ((changes.apiKeys?.length ?? 0) > 0) {
      writes.push(
        this.persistTenantApiKeysWithExecutor(target, changes.apiKeys ?? []),
      );
    }

    await Promise.all(writes);
  }

  async persistIdentityGovernanceChanges(
    executor: TenantPartnerQueryExecutor,
    changes: IdentityGovernanceChanges,
  ) {
    // This path shares a transaction with the security-event write, so a bucket
    // it does not know how to write would be audited and then silently dropped.
    // Refuse the whole mutation instead of half-applying it.
    const unsupported = Object.keys(changes).filter(
      (key) =>
        !IDENTITY_GOVERNANCE_CHANGE_KEYS.includes(
          key as IdentityGovernanceChangeKey,
        ),
    );
    if (unsupported.length > 0) {
      throw new Error(
        `Identity governance transaction cannot persist: ${unsupported.join(", ")}`,
      );
    }

    const [outdatedUsers] = await Promise.all([
      this.persistTenantUserRolesWithExecutor(
        executor,
        changes.userRoles ?? [],
      ),
      this.persistTenantApiKeysWithExecutor(executor, changes.apiKeys ?? []),
      this.persistPartnerIngressCredentialsWithExecutor(
        executor,
        changes.partnerIngressCredentials ?? [],
      ),
      this.persistWebhookEndpointsWithExecutor(
        executor,
        changes.webhookEndpoints ?? [],
      ),
    ]);
    // The caller records this change as done in the same transaction.
    if (outdatedUsers.length > 0) throw new TenantUserRoleStaleWriteError(null);
  }

  /**
   * Entry point for every change to an existing tenant user's role or status.
   * Locks all users of the tenant until the caller's transaction ends, so two
   * changes cannot both count the other's admin as the remaining one, and fails
   * when the stored user is not the version the caller loaded. Build the new
   * record from `current`, check it against `tenantUsers`, then write it with
   * `persistIdentityGovernanceChanges` on the same executor.
   */
  async lockTenantUserForRoleChange(
    executor: TenantPartnerQueryExecutor,
    loaded: TenantUserRoleRecord,
  ) {
    const tenantUsers = await this.lockTenantUsers(executor, loaded.tenantId);
    const current =
      tenantUsers.find((user) => user.userId === loaded.userId) ?? null;
    // Compare the record's own text. Migrations write updatedAt with
    // microseconds, which the timestamptz column loses once it becomes a Date.
    if (
      !current ||
      current.updatedAt !== loaded.updatedAt ||
      current.roleCode !== loaded.roleCode ||
      current.status !== loaded.status
    ) {
      throw new TenantUserRoleStaleWriteError(current);
    }
    return { current, tenantUsers };
  }

  /** Every user of the tenant, locked until the caller's transaction ends. */
  async lockTenantUsers(
    executor: TenantPartnerQueryExecutor,
    tenantId: string,
  ) {
    const result = await executor.query<JsonRecordRow>(
      `
        SELECT record
        FROM admin.phase1_tenant_user_roles
        WHERE tenant_id = $1
        ORDER BY user_id
        FOR UPDATE
      `,
      [tenantId],
    );
    return result.rows.map((row) =>
      this.parseRecord<TenantUserRoleRecord>(
        row.record,
        "admin.phase1_tenant_user_roles",
      ),
    );
  }

  async withTransaction<T>(work: (executor: PoolClient) => Promise<T>) {
    if (!this.isEnabled()) {
      throw new Error("DATABASE_URL is not configured");
    }

    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        this.logger.warn(
          `Tenant-partner transaction rollback failed: ${
            rollbackError instanceof Error
              ? rollbackError.message
              : String(rollbackError)
          }`,
        );
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async loadQuotaPoliciesForUpdate(
    executor: TenantPartnerQueryExecutor,
    tenantId: string,
    costCenterCode: string | null,
  ) {
    const { clause, values } = this.buildQuotaScopeClause(
      tenantId,
      costCenterCode,
      "monthly",
    );
    const result = await executor.query<JsonRecordRow>(
      `
        SELECT record
        FROM core.phase1_tenant_quota_policies
        WHERE ${clause}
        ORDER BY cost_center_code NULLS FIRST
        FOR UPDATE
      `,
      values,
    );

    return result.rows.map((row) =>
      this.parseRecord<TenantQuotaPolicyRecord>(
        row.record,
        "core.phase1_tenant_quota_policies",
      ),
    );
  }

  async ensureQuotaMonthlySnapshots(
    executor: TenantPartnerQueryExecutor,
    snapshots: readonly TenantQuotaMonthlySnapshotRecord[],
  ) {
    await Promise.all(
      snapshots.map((snapshot) => {
        const conflictClause = this.buildQuotaSnapshotConflictClause(
          snapshot.costCenterCode,
        );
        return executor.query(
          `
            INSERT INTO core.phase1_tenant_quota_monthly_snapshots (
              tenant_id,
              cost_center_code,
              period,
              period_key,
              refreshed_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6::jsonb
            )
            ${conflictClause} DO NOTHING
          `,
          [
            snapshot.tenantId,
            snapshot.costCenterCode,
            snapshot.period,
            snapshot.periodKey,
            snapshot.refreshedAt,
            JSON.stringify(snapshot),
          ],
        );
      }),
    );
  }

  async loadQuotaMonthlySnapshotsForUpdate(
    executor: TenantPartnerQueryExecutor,
    tenantId: string,
    costCenterCode: string | null,
    periodKey: string,
  ) {
    const values: unknown[] = [tenantId, "monthly", periodKey];
    let scopeClause = "cost_center_code IS NULL";
    if (costCenterCode !== null) {
      values.push(costCenterCode);
      scopeClause = "(cost_center_code IS NULL OR cost_center_code = $4)";
    }
    const result = await executor.query<JsonRecordRow>(
      `
        SELECT record
        FROM core.phase1_tenant_quota_monthly_snapshots
        WHERE tenant_id = $1
          AND period = $2
          AND period_key = $3
          AND ${scopeClause}
        ORDER BY cost_center_code NULLS FIRST
        FOR UPDATE
      `,
      values,
    );

    return result.rows.map((row) =>
      this.parseRecord<TenantQuotaMonthlySnapshotRecord>(
        row.record,
        "core.phase1_tenant_quota_monthly_snapshots",
      ),
    );
  }

  async loadQuotaLedgerForBookingForUpdate(
    executor: TenantPartnerQueryExecutor,
    tenantId: string,
    bookingId: string,
  ) {
    const result = await executor.query<JsonRecordRow>(
      `
        SELECT record
        FROM core.phase1_tenant_quota_ledger
        WHERE tenant_id = $1
          AND booking_id = $2
        ORDER BY created_at, ledger_entry_id
        FOR UPDATE
      `,
      [tenantId, bookingId],
    );

    return result.rows.map((row) =>
      this.parseRecord<TenantQuotaLedgerEntry>(
        row.record,
        "core.phase1_tenant_quota_ledger",
      ),
    );
  }

  async claimQuotaLedgerEntries(
    executor: TenantPartnerQueryExecutor,
    entries: readonly TenantQuotaLedgerEntry[],
  ) {
    const inserted: TenantQuotaLedgerEntry[] = [];

    for (const entry of entries) {
      const result = await executor.query<JsonRecordRow>(
        `
          INSERT INTO core.phase1_tenant_quota_ledger (
            ledger_entry_id,
            tenant_id,
            cost_center_code,
            period_key,
            dimension,
            entry_type,
            booking_id,
            evaluation_id,
            created_at,
            record
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb
          )
          ON CONFLICT (ledger_entry_id) DO NOTHING
          RETURNING record
        `,
        [
          entry.ledgerEntryId,
          entry.tenantId,
          entry.costCenterCode,
          entry.periodKey,
          entry.dimension,
          entry.entryType,
          entry.bookingId,
          entry.evaluationId,
          entry.createdAt,
          JSON.stringify(entry),
        ],
      );

      inserted.push(
        ...result.rows.map((row) =>
          this.parseRecord<TenantQuotaLedgerEntry>(
            row.record,
            "core.phase1_tenant_quota_ledger",
          ),
        ),
      );
    }

    return inserted;
  }

  async persistQuotaReservation(
    executor: TenantPartnerQueryExecutor,
    changes: {
      quotaLedger?: readonly TenantQuotaLedgerEntry[];
      quotaMonthlySnapshots?: readonly TenantQuotaMonthlySnapshotRecord[];
    },
  ) {
    await Promise.all([
      this.persistQuotaLedgerWithExecutor(executor, changes.quotaLedger ?? []),
      this.persistQuotaSnapshotsWithExecutor(
        executor,
        changes.quotaMonthlySnapshots ?? [],
      ),
    ]);
  }

  /** Current request authority for lifecycle commands. Discovery is unlocked;
   * callers that mutate lock the order first, then read this row on that tx.
   * Decisions are embedded in the same canonical record by the existing writer.
   */
  async findApprovalRequest(
    tenantId: string | null,
    approvalRequestId: string,
    executor?: TenantPartnerQueryExecutor,
  ): Promise<TenantBookingApprovalRequestRecord | null> {
    if (!this.isEnabled()) return null;
    const result = await (
      executor ?? this.databaseService!
    ).query<JsonRecordRow>(
      `SELECT record FROM core.phase1_tenant_approval_requests
       WHERE ${tenantId === null ? "approval_request_id = $1" : "tenant_id = $1 AND approval_request_id = $2"}
       ${executor ? "FOR UPDATE" : ""}`,
      tenantId === null ? [approvalRequestId] : [tenantId, approvalRequestId],
    );
    return result.rows[0]
      ? this.parseRecord<TenantBookingApprovalRequestRecord>(
          result.rows[0].record,
          "core.phase1_tenant_approval_requests",
        )
      : null;
  }

  async persistApprovalWorkflow(
    executor: TenantPartnerQueryExecutor,
    changes: {
      approvalRequests?: readonly TenantBookingApprovalRequestRecord[];
      approvalDecisions?: readonly TenantBookingApprovalDecisionRecord[];
    },
  ) {
    await Promise.all([
      this.persistApprovalRequestsWithExecutor(
        executor,
        changes.approvalRequests ?? [],
      ),
      this.persistApprovalDecisionsWithExecutor(
        executor,
        changes.approvalDecisions ?? [],
      ),
    ]);
  }

  reportPersistenceFailure(error: unknown, context: string) {
    const detail = error instanceof Error ? error.message : String(error);
    this.logger.warn(
      `Tenant-partner persistence skipped during ${context}: ${detail}`,
    );
  }

  /**
   * JSONB rows are shape-checked, not field-checked: a row written by an older
   * build can carry keys the current type no longer declares. Callers must not
   * republish a parsed record by spreading it. `TenantPartnerService` re-projects
   * every credential-bearing record field by field on hydrate for that reason.
   */
  private parseRecord<T>(record: unknown, source: string): T {
    if (!record || typeof record !== "object") {
      throw new Error(`Invalid persisted record loaded from ${source}`);
    }

    return record as T;
  }

  private buildQuotaScopeClause(
    tenantId: string,
    costCenterCode: string | null,
    period: TenantQuotaPeriod,
  ) {
    const values: unknown[] = [tenantId, period];
    if (costCenterCode === null) {
      return {
        clause: "tenant_id = $1 AND period = $2 AND cost_center_code IS NULL",
        values,
      };
    }

    values.push(costCenterCode);
    return {
      clause:
        "tenant_id = $1 AND period = $2 AND (cost_center_code IS NULL OR cost_center_code = $3)",
      values,
    };
  }

  private buildQuotaPolicyConflictClause(costCenterCode: string | null) {
    return costCenterCode === null
      ? "ON CONFLICT (tenant_id, period) WHERE cost_center_code IS NULL"
      : "ON CONFLICT (tenant_id, cost_center_code, period) WHERE cost_center_code IS NOT NULL";
  }

  private buildQuotaSnapshotConflictClause(costCenterCode: string | null) {
    return costCenterCode === null
      ? "ON CONFLICT (tenant_id, period, period_key) WHERE cost_center_code IS NULL"
      : "ON CONFLICT (tenant_id, cost_center_code, period, period_key) WHERE cost_center_code IS NOT NULL";
  }

  private async persistQuotaLedgerWithExecutor(
    executor: TenantPartnerQueryExecutor,
    entries: readonly TenantQuotaLedgerEntry[],
  ) {
    await Promise.all(
      entries.map((entry) =>
        executor.query(
          `
            INSERT INTO core.phase1_tenant_quota_ledger (
              ledger_entry_id,
              tenant_id,
              cost_center_code,
              period_key,
              dimension,
              entry_type,
              booking_id,
              evaluation_id,
              created_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb
            )
            ON CONFLICT (ledger_entry_id) DO UPDATE SET
              tenant_id = EXCLUDED.tenant_id,
              cost_center_code = EXCLUDED.cost_center_code,
              period_key = EXCLUDED.period_key,
              dimension = EXCLUDED.dimension,
              entry_type = EXCLUDED.entry_type,
              booking_id = EXCLUDED.booking_id,
              evaluation_id = EXCLUDED.evaluation_id,
              created_at = EXCLUDED.created_at,
              record = EXCLUDED.record
          `,
          [
            entry.ledgerEntryId,
            entry.tenantId,
            entry.costCenterCode,
            entry.periodKey,
            entry.dimension,
            entry.entryType,
            entry.bookingId,
            entry.evaluationId,
            entry.createdAt,
            JSON.stringify(entry),
          ],
        ),
      ),
    );
  }

  private async persistQuotaSnapshotsWithExecutor(
    executor: TenantPartnerQueryExecutor,
    snapshots: readonly TenantQuotaMonthlySnapshotRecord[],
  ) {
    await Promise.all(
      snapshots.map((snapshot) => {
        const conflictClause = this.buildQuotaSnapshotConflictClause(
          snapshot.costCenterCode,
        );
        return executor.query(
          `
            INSERT INTO core.phase1_tenant_quota_monthly_snapshots (
              tenant_id,
              cost_center_code,
              period,
              period_key,
              refreshed_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6::jsonb
            )
            ${conflictClause} DO UPDATE SET
              refreshed_at = EXCLUDED.refreshed_at,
              record = EXCLUDED.record
          `,
          [
            snapshot.tenantId,
            snapshot.costCenterCode,
            snapshot.period,
            snapshot.periodKey,
            snapshot.refreshedAt,
            JSON.stringify(snapshot),
          ],
        );
      }),
    );
  }

  private async persistApprovalRequestsWithExecutor(
    executor: TenantPartnerQueryExecutor,
    requests: readonly TenantBookingApprovalRequestRecord[],
  ) {
    await Promise.all(
      requests.map((request) =>
        executor.query(
          `
            INSERT INTO core.phase1_tenant_approval_requests (
              approval_request_id,
              tenant_id,
              booking_id,
              order_id,
              evaluation_id,
              status,
              timeout_at,
              escalated_at,
              created_at,
              resolved_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb
            )
            ON CONFLICT (approval_request_id) DO UPDATE SET
              tenant_id = EXCLUDED.tenant_id,
              booking_id = EXCLUDED.booking_id,
              order_id = EXCLUDED.order_id,
              evaluation_id = EXCLUDED.evaluation_id,
              status = EXCLUDED.status,
              timeout_at = EXCLUDED.timeout_at,
              escalated_at = EXCLUDED.escalated_at,
              created_at = EXCLUDED.created_at,
              resolved_at = EXCLUDED.resolved_at,
              record = EXCLUDED.record
          `,
          [
            request.approvalRequestId,
            request.tenantId,
            request.bookingId,
            request.orderId,
            request.evaluationId,
            request.status,
            request.timeoutAt,
            request.escalatedAt,
            request.createdAt,
            request.resolvedAt,
            JSON.stringify(request),
          ],
        ),
      ),
    );
  }

  private async persistApprovalDecisionsWithExecutor(
    executor: TenantPartnerQueryExecutor,
    decisions: readonly TenantBookingApprovalDecisionRecord[],
  ) {
    await Promise.all(
      decisions.map((decision) =>
        executor.query(
          `
            INSERT INTO core.phase1_tenant_approval_decisions (
              decision_id,
              approval_request_id,
              actor_user_id,
              decision,
              reason_code,
              decided_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7::jsonb
            )
            ON CONFLICT (decision_id) DO UPDATE SET
              approval_request_id = EXCLUDED.approval_request_id,
              actor_user_id = EXCLUDED.actor_user_id,
              decision = EXCLUDED.decision,
              reason_code = EXCLUDED.reason_code,
              decided_at = EXCLUDED.decided_at,
              record = EXCLUDED.record
          `,
          [
            decision.decisionId,
            decision.approvalRequestId,
            decision.actorUserId,
            decision.decision,
            decision.reasonCode,
            decision.decidedAt,
            JSON.stringify(decision),
          ],
        ),
      ),
    );
  }

  /**
   * Writes users unless the stored row is newer, and returns the ones it left
   * alone. An instance holds its users in memory, so without this check any
   * write from an older copy would give back a role removed elsewhere.
   */
  private async persistTenantUserRolesWithExecutor(
    executor: TenantPartnerQueryExecutor,
    userRoles: readonly TenantUserRoleRecord[],
  ): Promise<TenantUserRoleRecord[]> {
    const written = await Promise.all(
      userRoles.map((userRole) =>
        executor.query(
          `
            INSERT INTO admin.phase1_tenant_user_roles (
              user_id,
              tenant_id,
              role_code,
              status,
              invited_at,
              updated_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7::jsonb
            )
            ON CONFLICT (user_id) DO UPDATE SET
              tenant_id = EXCLUDED.tenant_id,
              role_code = EXCLUDED.role_code,
              status = EXCLUDED.status,
              invited_at = EXCLUDED.invited_at,
              updated_at = EXCLUDED.updated_at,
              record = EXCLUDED.record
            WHERE EXCLUDED.updated_at >= admin.phase1_tenant_user_roles.updated_at
          `,
          [
            userRole.userId,
            userRole.tenantId,
            userRole.roleCode,
            userRole.status,
            userRole.invitedAt,
            userRole.updatedAt,
            JSON.stringify(userRole),
          ],
        ),
      ),
    );
    return userRoles.filter((_, index) => written[index]?.rowCount === 0);
  }

  private async persistTenantApiKeysWithExecutor(
    executor: TenantPartnerQueryExecutor,
    apiKeys: readonly StoredTenantApiKeyRecord[],
  ) {
    await Promise.all(
      apiKeys.map(async (apiKey) => {
        const existing = await this.findTenantApiKey(
          apiKey.apiKeyId,
          apiKey.tenantId,
          executor,
        );
        const merged = mergeCanonicalTenantApiKeyRecord(existing, apiKey);
        Object.assign(apiKey, merged);
        await executor.query(
          `
            INSERT INTO admin.phase1_tenant_api_keys (
              api_key_id,
              tenant_id,
              revoked_at,
              created_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5::jsonb
            )
            ON CONFLICT (api_key_id) DO UPDATE SET
              tenant_id = EXCLUDED.tenant_id,
              revoked_at = COALESCE(
                admin.phase1_tenant_api_keys.revoked_at,
                EXCLUDED.revoked_at
              ),
              created_at = EXCLUDED.created_at,
              record = CASE
                WHEN (
                  admin.phase1_tenant_api_keys.revoked_at IS NOT NULL
                  OR admin.phase1_tenant_api_keys.record->>'status' IN ('revoked', 'auto_revoked')
                )
                AND EXCLUDED.revoked_at IS NULL
                AND COALESCE(EXCLUDED.record->>'status', '') NOT IN ('revoked', 'auto_revoked')
                THEN CASE
                  WHEN (EXCLUDED.record->>'lastUsedAt') IS NOT NULL
                    AND (
                      (admin.phase1_tenant_api_keys.record->>'lastUsedAt') IS NULL
                      OR (EXCLUDED.record->>'lastUsedAt')::timestamptz >= (admin.phase1_tenant_api_keys.record->>'lastUsedAt')::timestamptz
                    )
                  THEN jsonb_set(
                    jsonb_set(
                      admin.phase1_tenant_api_keys.record,
                      '{lastUsedAt}',
                      to_jsonb(EXCLUDED.record->>'lastUsedAt'),
                      true
                    ),
                    '{lastUsedWorkload}',
                    COALESCE(EXCLUDED.record->'lastUsedWorkload', 'null'::jsonb),
                    true
                  )
                  ELSE admin.phase1_tenant_api_keys.record
                END
                WHEN (admin.phase1_tenant_api_keys.record->>'lastUsedAt') IS NOT NULL
                  AND (
                    (EXCLUDED.record->>'lastUsedAt') IS NULL
                    OR (admin.phase1_tenant_api_keys.record->>'lastUsedAt')::timestamptz > (EXCLUDED.record->>'lastUsedAt')::timestamptz
                  )
                THEN jsonb_set(
                  jsonb_set(
                    EXCLUDED.record,
                    '{lastUsedAt}',
                    to_jsonb(admin.phase1_tenant_api_keys.record->>'lastUsedAt'),
                    true
                  ),
                  '{lastUsedWorkload}',
                  COALESCE(admin.phase1_tenant_api_keys.record->'lastUsedWorkload', 'null'::jsonb),
                  true
                )
                ELSE EXCLUDED.record
              END
          `,
          [
            merged.apiKeyId,
            merged.tenantId,
            merged.revokedAt,
            merged.createdAt,
            JSON.stringify(merged),
          ],
        );
      }),
    );
  }

  private async persistPartnerIngressCredentialsWithExecutor(
    executor: TenantPartnerQueryExecutor,
    credentials: readonly StoredPartnerIngressCredentialRecord[],
  ) {
    await Promise.all(
      credentials.map((credential) =>
        executor.query(
          `
            INSERT INTO admin.phase1_partner_ingress_credentials (
              key_id,
              entry_slug,
              revoked_at,
              created_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5::jsonb
            )
            ON CONFLICT (key_id) DO UPDATE SET
              entry_slug = EXCLUDED.entry_slug,
              revoked_at = EXCLUDED.revoked_at,
              created_at = EXCLUDED.created_at,
              record = EXCLUDED.record
          `,
          [
            credential.keyId,
            credential.entrySlug,
            credential.revokedAt,
            credential.createdAt,
            JSON.stringify(credential),
          ],
        ),
      ),
    );
  }

  private async persistWebhookDeliveriesWithExecutor(
    executor: TenantPartnerQueryExecutor,
    deliveries: readonly StoredWebhookDeliveryRecord[],
  ) {
    for (const delivery of deliveries) {
      await executor.query(
        `
            INSERT INTO admin.phase1_tenant_webhook_deliveries (
              delivery_id,
              webhook_id,
              tenant_id,
              event_type,
              status,
              created_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7::jsonb
            )
            ON CONFLICT (delivery_id) DO UPDATE SET
              webhook_id = EXCLUDED.webhook_id,
              tenant_id = EXCLUDED.tenant_id,
              event_type = EXCLUDED.event_type,
              status = EXCLUDED.status,
              created_at = EXCLUDED.created_at,
              record = EXCLUDED.record
          `,
        [
          delivery.deliveryId,
          delivery.webhookId,
          delivery.tenantId,
          delivery.eventType,
          delivery.status,
          delivery.createdAt,
          JSON.stringify(delivery),
        ],
      );
    }
  }

  private async persistWebhookEndpointsWithExecutor(
    executor: TenantPartnerQueryExecutor,
    endpoints: readonly StoredWebhookEndpointRecord[],
    requireExisting = false,
  ) {
    await Promise.all(
      endpoints.map(async (endpoint) => {
        if (requireExisting) {
          const existing = await executor.query<JsonRecordRow>(
            `SELECT record FROM admin.phase1_tenant_webhook_endpoints
             WHERE webhook_id = $1 FOR UPDATE`,
            [endpoint.webhookId],
          );
          const match = existing.rows
            .map((row) => row.record as StoredWebhookEndpointRecord | undefined)
            .find(
              (record) =>
                record?.webhookId === endpoint.webhookId &&
                record?.tenantId === endpoint.tenantId,
            );
          if (!match) {
            return;
          }
        }
        await executor.query(
          `
            INSERT INTO admin.phase1_tenant_webhook_endpoints (
              webhook_id,
              tenant_id,
              status,
              created_at,
              updated_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6::jsonb
            )
            ON CONFLICT (webhook_id) DO UPDATE SET
              tenant_id = EXCLUDED.tenant_id,
              status = EXCLUDED.status,
              created_at = EXCLUDED.created_at,
              updated_at = EXCLUDED.updated_at,
              record = EXCLUDED.record
          `,
          [
            endpoint.webhookId,
            endpoint.tenantId,
            endpoint.status,
            endpoint.createdAt,
            endpoint.updatedAt,
            JSON.stringify(endpoint),
          ],
        );
      }),
    );
  }
}
