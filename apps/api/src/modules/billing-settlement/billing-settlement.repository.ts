import { createHash, randomUUID } from "node:crypto";
import { PLATFORM_CURRENCY } from "@drts/contracts";

import { HttpStatus, Injectable, Logger, Optional } from "@nestjs/common";

import type {
  ActionReceipt,
  PartnerChannelEntryRecord,
  ReferralRevenueShareRule,
  FulfillmentSegmentRecord,
  DriverTaskRecord,
  DriverFeePlanRecord,
  DriverStatementRecord,
  MoneyAmount,
  RemittanceProofPaymentReceipt,
  RemittanceProofRecord,
  RemittanceProofScanState,
  OwnedOrderRecord,
  PassengerPaymentStatus,
  ReconciliationIssueRecord,
  ReimbursementBatchRecord,
  SandboxBillingTreatmentRecord,
  TenantBillingProfile,
  TenantInvoiceRecord,
} from "@drts/contracts";

import { ApiRequestError } from "../../common/api-envelope";
import { DatabaseService } from "../../common/db";
import type { ControlledDownloadMetadata } from "../reporting-filing/download-signing.util";
import type { PaymentRecoveryAction } from "./payment-recovery.port";

export const BANK_SETTLEMENT_STATEMENT_DISPUTE_ORIGIN =
  "bank_statement_dispute" as const;

export type StoredReconciliationIssueRecord = ReconciliationIssueRecord & {
  settlementStatementDispute?: {
    origin: typeof BANK_SETTLEMENT_STATEMENT_DISPUTE_ORIGIN;
    statementId: string;
    period: string;
  };
};

export function isBankSettlementStatementDispute(
  issue: StoredReconciliationIssueRecord | null | undefined,
): boolean {
  return (
    issue?.settlementStatementDispute?.origin ===
    BANK_SETTLEMENT_STATEMENT_DISPUTE_ORIGIN
  );
}

type JsonRecordRow = {
  record: unknown;
};

type RemittanceProofRow = {
  proof_id: string;
  batch_id: string;
  driver_id: string;
  uploaded_by_actor_id: string | null;
  original_filename: string;
  content_hash: string;
  content_type: string;
  size_bytes: string | number;
  scan_state: RemittanceProofScanState;
  scan_completed_at: Date | string | null;
  rejection_reason: string | null;
  created_at: Date | string;
};

type RemittanceProofPaymentReceiptRow = {
  receipt_id: string;
  batch_id: string;
  proof_id: string;
  idempotency_key: string;
  driver_id: string;
  amount_minor: string | number;
  currency: string;
  paid_at: Date | string;
  created_at: Date | string;
};

export type MarkRemittanceProofPaidResult =
  | { outcome: "proof_not_found" }
  | { outcome: "proof_batch_mismatch" }
  | { outcome: "proof_not_clean" }
  | {
      outcome: "paid";
      receipt: RemittanceProofPaymentReceipt;
      replayed: boolean;
    };

type LiveSettlementTripRow = {
  order_record: unknown;
  task_record: unknown;
};

type MultiTaxiPaymentExceptionRow = {
  payment_id: string;
  order_id: string;
  trip_id: string | null;
  provider_payment_ref: string | null;
  status: PassengerPaymentStatus;
  amount_minor: string | number | null;
  currency: string;
  attempt_count: number;
  pending_operation: "capture" | "readback" | null;
  recovery_state: PaymentRecoveryState | null;
  last_recovery_action: PaymentRecoveryAction | null;
  updated_at: Date | string;
};

type MultiTaxiPaymentRecoveryCommandRow = {
  recovery_command_id: string;
  payment_id: string;
  order_id: string;
  action: PaymentRecoveryAction;
  idempotency_key: string;
  state: PaymentRecoveryState;
  action_receipt: unknown;
  created_at: Date | string;
  updated_at: Date | string;
};

type MultiTaxiPaymentAuditRow = {
  audit_id: string;
  actor_id: string | null;
  actor_type: string;
  action_name: string;
  request_id: string | null;
  created_at: Date | string;
};

export type MultiTaxiPaymentExceptionRecord = {
  paymentId: string;
  orderId: string;
  tripId: string | null;
  providerPaymentRef: string | null;
  status: PassengerPaymentStatus;
  amountMinor: number | null;
  currency: string;
  attemptCount: number;
  /** What the charge worker does next, if this deployment runs captures. */
  pendingOperation: "capture" | "readback" | null;
  recoveryState: PaymentRecoveryState | null;
  lastRecoveryAction: PaymentRecoveryAction | null;
  updatedAt: string;
};

export type PaymentRecoveryState =
  | "processing"
  | "accepted"
  | "completed"
  | "failed";

export type MultiTaxiPaymentRecoveryCommandRecord = {
  recoveryCommandId: string;
  paymentId: string;
  orderId: string;
  action: PaymentRecoveryAction;
  idempotencyKey: string;
  state: PaymentRecoveryState;
  receipt: ActionReceipt | null;
  createdAt: string;
  updatedAt: string;
};

export type MultiTaxiPaymentAuditRecord = {
  auditId: string;
  actorId: string | null;
  actorType: string;
  actionName: string;
  requestId: string | null;
  createdAt: string;
};

type FulfillmentSegmentRow = {
  fulfillment_segment_id: string;
  booking_id: string;
  order_id: string;
  sandbox_trip_id: string | null;
  segment_type: FulfillmentSegmentRecord["segmentType"];
  segment_reason: string;
  started_at: string | null;
  ended_at: string | null;
  vehicle_id: string | null;
  vin: string | null;
  driver_id: string | null;
  safety_operator_id: string | null;
  source_platform: string | null;
  distance_km: number | null;
  duration_seconds: number | null;
  cost_minor: string | number | null;
  currency: string;
  evidence_reference: string | null;
  created_at: string;
};

type SandboxBillingTreatmentRow = {
  sandbox_billing_treatment_id: string;
  booking_id: string;
  order_id: string;
  sandbox_trip_id: string | null;
  treatment_type: SandboxBillingTreatmentRecord["treatmentType"];
  fallback_cost_absorber: SandboxBillingTreatmentRecord["fallbackCostAbsorber"];
  fallback_policy_id: string | null;
  policy_resolution: string;
  passenger_extra_charge_allowed: boolean;
  passenger_extra_charge_minor: string | number;
  internal_av_cost_minor: string | number | null;
  internal_human_fallback_cost_minor: string | number | null;
  partner_charge_minor: string | number | null;
  tenant_charge_minor: string | number | null;
  platform_absorbed_minor: string | number | null;
  currency: string;
  treatment_snapshot: unknown;
  created_at: string;
};

export type StoredTenantInvoiceRecord = TenantInvoiceRecord & {
  artifactDownloadMetadata: ControlledDownloadMetadata;
};

export type LiveSettlementTripRecord = {
  referralAttributed?: boolean;
  tenantId: string;
  driverId: string;
  orderId: string;
  bookingId?: string | null;
  completedAt: string;
  grossEarning: MoneyAmount;
  orderSource: OwnedOrderRecord["orderSource"];
  serviceBucket: OwnedOrderRecord["serviceBucket"];
  businessDispatchSubtype: OwnedOrderRecord["businessDispatchSubtype"];
  costCenterCode: string | null;
  riderId: string | null;
  partnerId: string | null;
  partnerProgramId: string | null;
  partnerEntrySlug: string | null;
  eligibilityVerificationId: string | null;
  issuerAuthorizationRef: string | null;
  benefitReference: string | null;
  serviceProduct?: string | null;
  tenantServiceProgramId?: string | null;
  sourcePlatform?: string | null;
  sandboxBillingTreatment?: SandboxBillingTreatmentRecord | null;
  sandboxFulfillmentSegments?: FulfillmentSegmentRecord[];
};

export type BillingSettlementState = {
  tenantBillingProfiles: TenantBillingProfile[];
  tenantInvoices: StoredTenantInvoiceRecord[];
  driverFeePlans: DriverFeePlanRecord[];
  driverStatements: DriverStatementRecord[];
  reimbursementBatches: ReimbursementBatchRecord[];
  reconciliationIssues: ReconciliationIssueRecord[];
  fulfillmentSegments: FulfillmentSegmentRecord[];
  sandboxBillingTreatments: SandboxBillingTreatmentRecord[];
};

export type PersistBillingSettlementChanges = {
  tenantBillingProfiles?: readonly TenantBillingProfile[];
  tenantInvoices?: readonly StoredTenantInvoiceRecord[];
  driverFeePlans?: readonly DriverFeePlanRecord[];
  driverStatements?: readonly DriverStatementRecord[];
  reimbursementBatches?: readonly ReimbursementBatchRecord[];
  reconciliationIssues?: readonly ReconciliationIssueRecord[];
  fulfillmentSegments?: readonly FulfillmentSegmentRecord[];
  sandboxBillingTreatments?: readonly SandboxBillingTreatmentRecord[];
};

// The rate is a property of the snapshot. A later publication must not open
// another command queue, session lock or reservation for the same driver/month.
type DriverStatementTarget = { periodMonth: string; driverId: string };

export function driverStatementTargetKey(target: DriverStatementTarget) {
  return JSON.stringify([target.periodMonth, target.driverId]);
}

export function driverStatementHistoryConflict(target: DriverStatementTarget) {
  return new ApiRequestError(
    HttpStatus.CONFLICT,
    "BILLING_STATEMENT_HISTORY_CONFLICT",
    "Driver statement history is ambiguous. Review the existing records before retrying.",
    { periodMonth: target.periodMonth, driverId: target.driverId },
  );
}

export type DriverStatementTargetProposal = {
  statement: DriverStatementRecord;
  reimbursement: ReimbursementBatchRecord | null;
  statementAlreadyExisted: boolean;
  reimbursementAlreadyExisted: boolean;
};

export type DriverStatementTargetState = {
  statements: DriverStatementRecord[];
  reimbursements: ReimbursementBatchRecord[];
};

export type DriverStatementTargetPersistence = {
  load: () => Promise<DriverStatementTargetState>;
  reserve: (
    create: () => DriverStatementTargetProposal,
  ) => Promise<DriverStatementTargetProposal>;
  persist: (changes: PersistBillingSettlementChanges) => Promise<void>;
  claimSuccessEffects: () => Promise<boolean>;
};

// Match the JS clock's millisecond precision, including stored timestamps
// with an offset, without casting malformed JSON values. Keep the source intact.
const RAW_COMPLETION = "tasks.record->>'completedAt'";
// Validate the calendar separately on PostgreSQL 15. Only cast a known-valid
// first of the month, then check whether the stored day exists in that month.
const VALID_COMPLETION = `
  CASE WHEN COALESCE(${RAW_COMPLETION}, '') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]+)?(Z|[+-](0[0-9]|1[0-5]):?[0-5][0-9])$'
    AND left(${RAW_COMPLETION}, 4) <> '0000'
    THEN substring(${RAW_COMPLETION} FROM 9 FOR 2)::int <=
      extract(day FROM (left(${RAW_COMPLETION}, 7) || '-01')::date + interval '1 month - 1 day')
    ELSE false END`;
const UTC_COMPLETION = `
  CASE WHEN ${VALID_COMPLETION} THEN
    to_char(CAST(regexp_replace(${RAW_COMPLETION}, '([.][0-9]{3})[0-9]+', '\\1')
      AS timestamp with time zone) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  END`;

// Canonical ...sssZ strings already sort chronologically. For every other
// representation compare the UTC instant, never the local calendar prefix.
function completionBetween(start: number, end: number) {
  return `CASE WHEN ${RAW_COMPLETION} ~ '[.][0-9]{3}Z$'
    THEN ${RAW_COMPLETION} >= $${start} AND ${RAW_COMPLETION} <= $${end}
    ELSE ${UTC_COMPLETION} BETWEEN $${start} AND $${end} END`;
}

function hasReferralQuote(order: OwnedOrderRecord) {
  const quote = order.referralPassengerLifecycle?.quote;
  return Boolean(
    quote?.quoteId &&
    quote.tenantId &&
    quote.entrySlug &&
    quote.partnerId &&
    quote.partnerProgramId &&
    quote.tenantId === order.tenantId &&
    quote.entrySlug === order.partnerEntrySlug &&
    quote.partnerId === order.partnerId &&
    quote.partnerProgramId === order.partnerProgramId &&
    quote.businessDispatchSubtype === order.businessDispatchSubtype,
  );
}

const DEFAULT_CURRENCY = PLATFORM_CURRENCY;

// The precise service-product code carried into settlement. Previously the trip
// record only stored `businessDispatchSubtype`, which is null for standard taxi
// and loses the exact product identity; resolving it here keeps the precise
// serviceProductCode flowing booking -> dispatch -> task -> settlement.
function resolvePreciseServiceProductCode(
  order: Pick<
    OwnedOrderRecord,
    "businessDispatchSubtype" | "serviceProductCode"
  >,
): string | null {
  // Prefer the booking-origin precise code stamped on the order; otherwise keep
  // the prior settlement value (businessDispatchSubtype) byte-for-byte so legacy
  // / unstamped orders are unchanged.
  return order.serviceProductCode ?? order.businessDispatchSubtype;
}

@Injectable()
export class BillingSettlementRepository {
  private readonly logger = new Logger(BillingSettlementRepository.name);

  constructor(@Optional() private readonly databaseService?: DatabaseService) {}

  isEnabled() {
    return this.databaseService?.isEnabled() ?? false;
  }

  /** Read the same entry JSONB history acknowledged by the configuration writer. */
  async loadReferralRateEntry(entrySlug: string) {
    const result = await this.databaseService!.query<JsonRecordRow>(
      "SELECT record FROM admin.phase1_partner_channel_entries WHERE entry_slug = $1",
      [entrySlug],
    );
    return result.rows[0]
      ? this.parseRecord<
          PartnerChannelEntryRecord & {
            referralRevenueShareRules?: ReferralRevenueShareRule[];
          }
        >(result.rows[0].record, "admin.phase1_partner_channel_entries")
      : null;
  }

  async bindMonthlyBillingOperation(operationId: string, periodMonth: string) {
    const scope = "billing:monthly:operation-period";
    const key = createHash("sha256").update(operationId).digest("hex");
    const payloadHash = createHash("sha256").update(periodMonth).digest("hex");
    await this.databaseService!.query(
      `INSERT INTO ops.idempotency_records
        (scope, idempotency_key, payload_hash, status, status_code, response_body, created_at, updated_at)
       VALUES ($1, $2, $3, 'completed', 200, $4::jsonb, now(), now())
       ON CONFLICT (scope, idempotency_key) DO NOTHING`,
      [scope, key, payloadHash, JSON.stringify({ periodMonth })],
    );
    const result = await this.databaseService!.query<{
      response_body: { periodMonth: string };
    }>(
      "SELECT response_body FROM ops.idempotency_records WHERE scope = $1 AND idempotency_key = $2",
      [scope, key],
    );
    if (!result.rows[0])
      throw new Error("Monthly billing operation reservation is unconfirmed.");
    return result.rows[0].response_body.periodMonth === periodMonth;
  }

  /** One session lock spans reservation, independent row ACKs and publication.
   * All queries use that connection, including with DATABASE_POOL_MAX=1.
   * Locks release on disconnect; durable proposals live in existing idempotency
   * rails, so retries/restarts never invent new financial IDs or PDF issue time.
   */
  async withDriverStatementTarget<T>(
    identity: DriverStatementTarget,
    execute: (target: DriverStatementTargetPersistence) => Promise<T>,
  ): Promise<T> {
    const client = await this.databaseService!.connect();
    const key = createHash("sha256")
      .update(driverStatementTargetKey(identity))
      .digest("hex");
    const scope = "billing:driver-statement:target-proposal";
    const hash = createHash("sha256").update(key).digest("hex");
    let locked = false;
    try {
      await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [
        `${scope}:${key}`,
      ]);
      locked = true;
      let fanoutKey = key;
      const readProposal = async () => {
        // Older reservations hashed the fee version too. Find them even when
        // neither financial write reached PostgreSQL. Keep their original
        // success receipt key so a completed target cannot notify twice.
        const result = await client.query<{
          idempotency_key: string;
          response_body: DriverStatementTargetProposal;
        }>(
          `SELECT idempotency_key, response_body FROM ops.idempotency_records
           WHERE scope = $1 AND (idempotency_key = $2 OR
             (response_body->'statement'->>'periodMonth' = $3 AND
              response_body->'statement'->>'driverId' = $4))
           LIMIT 2`,
          [scope, key, identity.periodMonth, identity.driverId],
        );
        if (result.rows.length > 1)
          throw driverStatementHistoryConflict(identity);
        const row = result.rows[0];
        if (!row) return undefined;
        if (!row.response_body?.statement)
          throw driverStatementHistoryConflict(identity);
        fanoutKey = row.idempotency_key;
        return row.response_body;
      };
      return await execute({
        load: async () => {
          const statements = await client.query<JsonRecordRow>(
            `SELECT record FROM billing.phase1_driver_statements
             WHERE period_month = $1 AND driver_id = $2
             ORDER BY created_at`,
            [identity.periodMonth, identity.driverId],
          );
          const reimbursements = await client.query<JsonRecordRow>(
            `SELECT record FROM billing.phase1_reimbursement_batches
             WHERE period_month = $1 AND driver_id = $2 ORDER BY updated_at`,
            [identity.periodMonth, identity.driverId],
          );
          return {
            statements: statements.rows.map((row) =>
              this.parseRecord<DriverStatementRecord>(
                row.record,
                "billing.phase1_driver_statements",
              ),
            ),
            reimbursements: reimbursements.rows.map((row) =>
              this.parseRecord<ReimbursementBatchRecord>(
                row.record,
                "billing.phase1_reimbursement_batches",
              ),
            ),
          };
        },
        reserve: async (create) => {
          const prior = await readProposal();
          if (prior) return prior;
          const proposal = create();
          // Completion here acknowledges only the immutable reservation operation,
          // not statement/reimbursement completion. No generic route replays it.
          await client.query(
            `INSERT INTO ops.idempotency_records
              (scope, idempotency_key, payload_hash, status, status_code, response_body, created_at, updated_at)
             VALUES ($1, $2, $3, 'completed', 200, $4::jsonb, now(), now())
             ON CONFLICT (scope, idempotency_key) DO NOTHING`,
            [scope, key, hash, JSON.stringify(proposal)],
          );
          const canonical = await readProposal();
          if (!canonical)
            throw new Error(
              "Driver statement target reservation was not acknowledged.",
            );
          return canonical;
        },
        persist: (changes) => this.persistChanges(changes, client),
        claimSuccessEffects: async () => {
          // The fanout is claimed only after both financial rows have ACKed.
          // Existing notification transport is process-local; this receipt is
          // deduplication, never a claim of external delivery.
          const fanoutScope = "billing:driver-statement:success-fanout";
          const attempt = createHash("sha256")
            .update(randomUUID())
            .digest("hex");
          try {
            const result = await client.query(
              `INSERT INTO ops.idempotency_records
                (scope, idempotency_key, payload_hash, status, status_code, response_body, created_at, updated_at)
               VALUES ($1, $2, $3, 'completed', 200, '{"claimed":true}'::jsonb, now(), now())
               ON CONFLICT (scope, idempotency_key) DO NOTHING RETURNING record_id`,
              [fanoutScope, fanoutKey, attempt],
            );
            return result.rows.length === 1;
          } catch (error) {
            // A lost INSERT ACK is not a rejected insert. Only exact ownership
            // readback lets this still-running attempt publish the fanout.
            const readback = await client.query<{ payload_hash: string }>(
              "SELECT payload_hash FROM ops.idempotency_records WHERE scope = $1 AND idempotency_key = $2",
              [fanoutScope, fanoutKey],
            );
            if (readback.rows[0]?.payload_hash === attempt) return true;
            throw error;
          }
        },
      });
    } finally {
      if (!locked) {
        // The server may hold this session lock even if its ACK was lost.
        // pg-pool plain release preserves session locks in the idle connection.
        client.release(
          new Error(
            "Driver statement target lock acquisition was not acknowledged.",
          ),
        );
      } else {
        try {
          await client.query(
            "SELECT pg_advisory_unlock(hashtextextended($1, 0))",
            [`${scope}:${key}`],
          );
          client.release();
        } catch (error) {
          // Destroy an uncertain session instead of returning a held lock to pool.
          client.release(
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      }
    }
  }

  /** Serialize every command for this batch on the original payment lock key.
   * The held session has no outer transaction: a proof receipt still commits
   * before its independently acknowledged batch/statement repair writes.
   */
  async withReimbursementBatchTarget<T>(
    batchId: string,
    execute: (target: {
      batch: ReimbursementBatchRecord | null;
      statement: DriverStatementRecord | null;
      persist: (changes: PersistBillingSettlementChanges) => Promise<void>;
      markProofPaid: (
        input: Parameters<
          BillingSettlementRepository["markRemittanceProofPaid"]
        >[0],
      ) => Promise<MarkRemittanceProofPaidResult>;
    }) => Promise<T>,
  ): Promise<T> {
    const client = await this.databaseService!.connect();
    const key = `remittance-proof-payment:${batchId}`;
    let locked = false;
    try {
      await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [
        key,
      ]);
      locked = true;
      const result = await client.query<JsonRecordRow>(
        "SELECT record FROM billing.phase1_reimbursement_batches WHERE batch_id = $1",
        [batchId],
      );
      const candidate = result.rows[0]
        ? this.parseRecord<ReimbursementBatchRecord>(
            result.rows[0].record,
            "billing.phase1_reimbursement_batches",
          )
        : null;
      const batch = candidate?.batchId === batchId ? candidate : null;
      const statementResult = batch
        ? await client.query<JsonRecordRow>(
            "SELECT record FROM billing.phase1_driver_statements WHERE statement_id = $1",
            [batch.statementId],
          )
        : null;
      const statementCandidate = statementResult?.rows[0]
        ? this.parseRecord<DriverStatementRecord>(
            statementResult.rows[0].record,
            "billing.phase1_driver_statements",
          )
        : null;
      const statement =
        statementCandidate?.statementId === batch?.statementId
          ? statementCandidate
          : null;
      return await execute({
        batch,
        statement,
        persist: (changes) => this.persistChanges(changes, client),
        markProofPaid: (input) => this.markRemittanceProofPaid(input, client),
      });
    } finally {
      if (!locked) {
        client.release(
          new Error(
            "Reimbursement batch lock acquisition was not acknowledged.",
          ),
        );
      } else {
        try {
          await client.query(
            "SELECT pg_advisory_unlock(hashtextextended($1, 0))",
            [key],
          );
          client.release();
        } catch (error) {
          client.release(
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      }
    }
  }

  async withReconciliationIssueTarget<T>(
    issueId: string,
    execute: (target: {
      issue: ReconciliationIssueRecord | null;
      conflictingActiveDispute?: ReconciliationIssueRecord | null;
      persist: (changes: PersistBillingSettlementChanges) => Promise<void>;
    }) => Promise<T>,
    options?: {
      enforceSingleActiveSettlementDispute?: boolean;
      fallbackIssue?: ReconciliationIssueRecord | null;
    },
  ): Promise<T> {
    const client = await this.databaseService!.connect();
    const key = `reconciliation-issue:${issueId}`;
    let locked = false;
    let inTransaction = false;
    let rollbackError: Error | undefined;
    try {
      await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [
        key,
      ]);
      locked = true;
      const result = await client.query<JsonRecordRow>(
        "SELECT record FROM billing.phase1_reconciliation_issues WHERE issue_id = $1",
        [issueId],
      );
      const issue =
        result.rows
          .map((row) =>
            this.parseRecord<StoredReconciliationIssueRecord>(
              row.record,
              "billing.phase1_reconciliation_issues",
            ),
          )
          .find((candidate) => candidate.issueId === issueId) ?? null;

      const candidateIssue: StoredReconciliationIssueRecord | null =
        issue ?? options?.fallbackIssue ?? null;
      const requiresSettlementDisputeDedup = Boolean(
        options?.enforceSingleActiveSettlementDispute &&
        candidateIssue &&
        isBankSettlementStatementDispute(candidateIssue) &&
        candidateIssue.status === "resolved" &&
        candidateIssue.channelKey === "partner_airport" &&
        candidateIssue.tenantId &&
        candidateIssue.orderId,
      );

      if (!requiresSettlementDisputeDedup) {
        return await execute({
          issue,
          conflictingActiveDispute: null,
          persist: (changes) => this.persistChanges(changes, client),
        });
      }

      const disputeTenantId = candidateIssue!.tenantId!;
      const disputeChannelKey = candidateIssue!.channelKey!;
      const disputeOrderId = candidateIssue!.orderId!;
      const disputeLockKey = `settlement-statement-dispute:${disputeTenantId}:${disputeChannelKey}:${disputeOrderId}`;

      await client.query("BEGIN");
      inTransaction = true;
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [disputeLockKey],
      );
      const conflictResult = await client.query<JsonRecordRow>(
        `SELECT record
           FROM billing.phase1_reconciliation_issues
          WHERE channel_key = $1
            AND COALESCE(record->>'tenantId', '') = $2
            AND COALESCE(record->>'orderId', '') = $3
            AND COALESCE(record->'settlementStatementDispute'->>'origin', '') = $5
            AND issue_id <> $4
            AND status <> 'resolved'
          ORDER BY updated_at DESC, created_at DESC, issue_id ASC
          LIMIT 1`,
        [
          disputeChannelKey,
          disputeTenantId,
          disputeOrderId,
          issueId,
          BANK_SETTLEMENT_STATEMENT_DISPUTE_ORIGIN,
        ],
      );
      const conflictingActiveDispute =
        conflictResult.rows
          .map((row) =>
            this.parseRecord<StoredReconciliationIssueRecord>(
              row.record,
              "billing.phase1_reconciliation_issues",
            ),
          )
          .find(
            (candidate) =>
              candidate.issueId !== issueId &&
              candidate.channelKey === disputeChannelKey &&
              candidate.tenantId === disputeTenantId &&
              candidate.orderId === disputeOrderId &&
              isBankSettlementStatementDispute(candidate) &&
              candidate.status !== "resolved",
          ) ?? null;

      const output = await execute({
        issue,
        conflictingActiveDispute,
        persist: (changes) => this.persistChanges(changes, client),
      });
      await client.query("COMMIT");
      inTransaction = false;
      return output;
    } catch (error) {
      if (inTransaction) {
        try {
          await client.query("ROLLBACK");
          inTransaction = false;
        } catch (err) {
          rollbackError = err instanceof Error ? err : new Error(String(err));
        }
      }
      throw error;
    } finally {
      if (!locked) {
        client.release(
          rollbackError ??
            new Error(
              "Reconciliation issue lock acquisition was not acknowledged.",
            ),
        );
      } else if (rollbackError) {
        client.release(rollbackError);
      } else {
        try {
          await client.query(
            "SELECT pg_advisory_unlock(hashtextextended($1, 0))",
            [key],
          );
          client.release();
        } catch (error) {
          client.release(
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      }
    }
  }

  async withDerivedReconciliationIssueTarget<T>(
    identity: {
      mirrorOrderId: string;
      reconciliationJobId: string;
      defaultIssueId: string;
    },
    execute: (target: {
      issueId: string;
      issue: ReconciliationIssueRecord | null;
      persist: (changes: PersistBillingSettlementChanges) => Promise<void>;
    }) => Promise<T>,
  ): Promise<T> {
    const client = await this.databaseService!.connect();
    const mirrorKey = `reconciliation-mirror:${identity.mirrorOrderId}`;
    let mirrorLocked = false;
    let issueKey: string | null = null;
    let issueLocked = false;
    let attemptedIssueLock = false;
    try {
      await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [
        mirrorKey,
      ]);
      mirrorLocked = true;
      const lookupResult = await client.query<JsonRecordRow>(
        `SELECT record FROM billing.phase1_reconciliation_issues
         WHERE record->>'source' = 'forwarder_auto'
           AND (record->>'mirrorOrderId' = $1 OR record->>'linkedReconciliationJobId' = $2)
         ORDER BY updated_at DESC, created_at DESC`,
        [identity.mirrorOrderId, identity.reconciliationJobId],
      );
      const matched =
        lookupResult.rows
          .map((row) =>
            this.parseRecord<ReconciliationIssueRecord>(
              row.record,
              "billing.phase1_reconciliation_issues",
            ),
          )
          .find(
            (candidate) =>
              candidate.source === "forwarder_auto" &&
              (candidate.mirrorOrderId === identity.mirrorOrderId ||
                candidate.linkedReconciliationJobId ===
                  identity.reconciliationJobId),
          ) ?? null;
      const resolvedIssueId = matched?.issueId ?? identity.defaultIssueId;
      issueKey = `reconciliation-issue:${resolvedIssueId}`;
      attemptedIssueLock = true;
      await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [
        issueKey,
      ]);
      issueLocked = true;
      const issueResult = await client.query<JsonRecordRow>(
        "SELECT record FROM billing.phase1_reconciliation_issues WHERE issue_id = $1",
        [resolvedIssueId],
      );
      const issue =
        issueResult.rows
          .map((row) =>
            this.parseRecord<ReconciliationIssueRecord>(
              row.record,
              "billing.phase1_reconciliation_issues",
            ),
          )
          .find((candidate) => candidate.issueId === resolvedIssueId) ??
        matched;
      return await execute({
        issueId: resolvedIssueId,
        issue,
        persist: (changes) => this.persistChanges(changes, client),
      });
    } finally {
      if (!mirrorLocked || (attemptedIssueLock && !issueLocked)) {
        client.release(
          new Error(
            "Derived reconciliation issue lock acquisition was not acknowledged.",
          ),
        );
      } else {
        try {
          if (issueLocked && issueKey) {
            await client.query(
              "SELECT pg_advisory_unlock(hashtextextended($1, 0))",
              [issueKey],
            );
          }
          await client.query(
            "SELECT pg_advisory_unlock(hashtextextended($1, 0))",
            [mirrorKey],
          );
          client.release();
        } catch (error) {
          client.release(
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      }
    }
  }

  async findMultiTaxiPaymentException(
    orderId: string,
  ): Promise<MultiTaxiPaymentExceptionRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }

    const result =
      await this.databaseService!.query<MultiTaxiPaymentExceptionRow>(
        `
          SELECT
            payment.payment_id,
            payment.order_id,
            trip_record.trip_id,
            payment.provider_payment_ref,
            payment.status,
            payment.amount_minor,
            payment.currency,
            payment.attempt_count,
            charge.next_operation AS pending_operation,
            latest_recovery.state AS recovery_state,
            latest_recovery.action AS last_recovery_action,
            payment.updated_at
          FROM billing.multi_taxi_passenger_payments payment
          LEFT JOIN reporting.multi_taxi_trip_operational_records trip_record
            ON trip_record.order_id = payment.order_id
          -- Same eligibility as PaymentChargeRepository.listDueOrders, without
          -- its due time: a retry scheduled for later is still pending work.
          LEFT JOIN passenger.payment_charge_records charge
            ON charge.payment_id = payment.payment_id
            AND charge.status IN ('not_selected', 'failed')
          LEFT JOIN LATERAL (
            SELECT recovery.state, recovery.action
            FROM billing.multi_taxi_payment_recovery_commands recovery
            WHERE recovery.payment_id = payment.payment_id
            ORDER BY recovery.created_at DESC
            LIMIT 1
          ) latest_recovery ON true
          WHERE payment.order_id = $1
          LIMIT 1
        `,
        [orderId],
      );
    const row = result.rows[0];
    if (!row) {
      return null;
    }

    return {
      paymentId: row.payment_id,
      orderId: row.order_id,
      tripId: row.trip_id,
      providerPaymentRef: row.provider_payment_ref,
      status: row.status,
      amountMinor: row.amount_minor === null ? null : Number(row.amount_minor),
      currency: row.currency,
      attemptCount: Number(row.attempt_count),
      pendingOperation: row.pending_operation ?? null,
      recoveryState: row.recovery_state ?? null,
      lastRecoveryAction: row.last_recovery_action ?? null,
      updatedAt: this.toIsoString(row.updated_at),
    };
  }

  async listMultiTaxiPaymentAuditTrail(
    orderId: string,
    paymentId: string,
  ): Promise<MultiTaxiPaymentAuditRecord[]> {
    if (!this.isEnabled()) {
      return [];
    }

    const result = await this.databaseService!.query<MultiTaxiPaymentAuditRow>(
      `
        SELECT
          audit_id,
          actor_id,
          actor_type,
          action_name,
          request_id,
          created_at
        FROM admin.audit_logs
        WHERE resource_id IN ($1, $2)
          AND (
            module_name = 'billing-settlement'
            OR resource_type IN (
              'multi_taxi_payment',
              'multi_taxi_payment_exception'
            )
          )
        ORDER BY created_at ASC
        LIMIT 100
      `,
      [orderId, paymentId],
    );

    return result.rows.map((row) => ({
      auditId: row.audit_id,
      actorId: row.actor_id,
      actorType: row.actor_type,
      actionName: row.action_name,
      requestId: row.request_id,
      createdAt: this.toIsoString(row.created_at),
    }));
  }

  async claimMultiTaxiPaymentRecoveryCommand(input: {
    recoveryCommandId: string;
    paymentId: string;
    orderId: string;
    action: PaymentRecoveryAction;
    idempotencyKey: string;
    actorId: string;
    requestId?: string;
    reason?: string;
  }): Promise<{
    claimed: boolean;
    command: MultiTaxiPaymentRecoveryCommandRecord;
  }> {
    if (!this.isEnabled()) {
      throw new Error("Payment recovery persistence is unavailable.");
    }

    const inserted =
      await this.databaseService!.query<MultiTaxiPaymentRecoveryCommandRow>(
        `
          INSERT INTO billing.multi_taxi_payment_recovery_commands (
            recovery_command_id,
            payment_id,
            order_id,
            action,
            idempotency_key,
            state,
            actor_id,
            request_id,
            reason
          ) VALUES ($1, $2, $3, $4, $5, 'processing', $6, $7, $8)
          ON CONFLICT (payment_id, action, idempotency_key) DO NOTHING
          RETURNING
            recovery_command_id,
            payment_id,
            order_id,
            action,
            idempotency_key,
            state,
            action_receipt,
            created_at,
            updated_at
        `,
        [
          input.recoveryCommandId,
          input.paymentId,
          input.orderId,
          input.action,
          input.idempotencyKey,
          input.actorId,
          input.requestId ?? null,
          input.reason ?? null,
        ],
      );
    const insertedRow = inserted.rows[0];
    if (insertedRow) {
      return {
        claimed: true,
        command: this.mapPaymentRecoveryCommand(insertedRow),
      };
    }

    const existing = await this.findMultiTaxiPaymentRecoveryCommand(
      input.paymentId,
      input.action,
      input.idempotencyKey,
    );
    if (!existing) {
      throw new Error("Payment recovery idempotency claim was not retained.");
    }
    return {
      claimed: false,
      command: existing,
    };
  }

  async findMultiTaxiPaymentRecoveryCommand(
    paymentId: string,
    action: PaymentRecoveryAction,
    idempotencyKey: string,
  ): Promise<MultiTaxiPaymentRecoveryCommandRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const existing =
      await this.databaseService!.query<MultiTaxiPaymentRecoveryCommandRow>(
        `
          SELECT
            recovery_command_id,
            payment_id,
            order_id,
            action,
            idempotency_key,
            state,
            action_receipt,
            created_at,
            updated_at
          FROM billing.multi_taxi_payment_recovery_commands
          WHERE payment_id = $1
            AND action = $2
            AND idempotency_key = $3
          LIMIT 1
        `,
        [paymentId, action, idempotencyKey],
      );
    const existingRow = existing.rows[0];
    return existingRow ? this.mapPaymentRecoveryCommand(existingRow) : null;
  }

  async completeMultiTaxiPaymentRecoveryCommand(input: {
    recoveryCommandId: string;
    paymentId: string;
    action: PaymentRecoveryAction;
    state: "accepted" | "completed";
    receipt: ActionReceipt;
    passengerLedgerManaged?: true;
  }) {
    if (!this.isEnabled()) {
      throw new Error("Payment recovery persistence is unavailable.");
    }

    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      const passengerCharge = await client.query(
        "SELECT drts_passenger_id FROM passenger.payment_charge_records WHERE payment_id=$1",
        [input.paymentId],
      );
      const owner = passengerCharge.rows[0]?.drts_passenger_id;
      if (owner) {
        if (!input.passengerLedgerManaged)
          throw new Error("Passenger payment requires its core writer.");
        await client.query(
          "SELECT status FROM passenger.accounts WHERE drts_passenger_id=$1 FOR UPDATE",
          [owner],
        );
        const authority = await client.query(
          `SELECT c.status AS charge_status,p.status AS billing_status,
                  c.attempt_count AS charge_attempts,p.attempt_count AS billing_attempts,
                  c.amount_minor AS charge_amount,p.amount_minor AS billing_amount,
                  c.currency AS charge_currency,p.currency AS billing_currency,
                  c.provider_capture_ref,p.provider_payment_ref
           FROM passenger.payment_charge_records c
           JOIN billing.multi_taxi_passenger_payments p ON p.payment_id=c.payment_id AND p.order_id=c.order_id::text
           WHERE c.payment_id=$1 FOR UPDATE OF c,p`,
          [input.paymentId],
        );
        const row = authority.rows[0];
        if (
          !row ||
          row.charge_status !== row.billing_status ||
          row.charge_attempts !== row.billing_attempts ||
          String(row.charge_amount) !== String(row.billing_amount) ||
          row.charge_currency !== row.billing_currency ||
          row.charge_currency !== "TWD" ||
          (row.provider_capture_ref ?? null) !==
            (row.provider_payment_ref ?? null) ||
          (input.action === "begin_manual_recovery" &&
            row.charge_status !== "manual_recovery") ||
          (input.action === "retry_capture" &&
            input.state === "completed" &&
            !["captured", "refunded"].includes(row.charge_status))
        ) {
          throw new Error(
            "Passenger payment receipt does not match its authority.",
          );
        }
      } else if (input.passengerLedgerManaged)
        throw new Error("Passenger payment authority is missing.");
      const commandUpdate = await client.query(
        `
          UPDATE billing.multi_taxi_payment_recovery_commands
          SET
            state = $2,
            action_receipt = $3::jsonb,
            updated_at = now()
          WHERE recovery_command_id = $1
            AND state = 'processing'
        `,
        [input.recoveryCommandId, input.state, JSON.stringify(input.receipt)],
      );
      if (commandUpdate.rowCount !== 1) {
        throw new Error("Payment recovery command is no longer processing.");
      }

      if (!owner)
        await client.query(
          `
          UPDATE billing.multi_taxi_passenger_payments
          SET
            status = CASE
              WHEN $2 = 'begin_manual_recovery' THEN 'manual_recovery'
              WHEN $2 = 'retry_capture' AND $3 = 'completed' THEN 'captured'
              ELSE status
            END,
            attempt_count = attempt_count + CASE
              WHEN $2 = 'retry_capture' AND $3 = 'completed' THEN 1
              ELSE 0
            END,
            updated_at = now()
          WHERE payment_id = $1
        `,
          [input.paymentId, input.action, input.state],
        );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async failMultiTaxiPaymentRecoveryCommand(recoveryCommandId: string) {
    if (!this.isEnabled()) {
      return;
    }
    await this.databaseService!.query(
      `
        UPDATE billing.multi_taxi_payment_recovery_commands
        SET state = 'failed', updated_at = now()
        WHERE recovery_command_id = $1
          AND state = 'processing'
      `,
      [recoveryCommandId],
    );
  }

  /** Canonical invoice register for the existing cross-tenant operational read. */
  async listAllInvoices() {
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM billing.phase1_tenant_invoices ORDER BY created_at DESC`,
    );
    return result.rows.map((row) =>
      this.parseRecord<StoredTenantInvoiceRecord>(
        row.record,
        "billing.phase1_tenant_invoices",
      ),
    );
  }

  /** Fresh tenant-scoped reads: never resolve mail recipients from process seeds. */
  async listInvoicesForTenant(tenantId: string) {
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM billing.phase1_tenant_invoices WHERE tenant_id = $1 ORDER BY created_at DESC`,
      [tenantId],
    );
    return result.rows
      .map((row) =>
        this.parseRecord<StoredTenantInvoiceRecord>(
          row.record,
          "billing.phase1_tenant_invoices",
        ),
      )
      .filter((invoice) => invoice.tenantId === tenantId);
  }

  /** The invoice this tenant already has for exactly this period. */
  async findInvoiceForPeriod(
    invoice: Pick<
      StoredTenantInvoiceRecord,
      "tenantId" | "periodStart" | "periodEnd"
    >,
  ): Promise<StoredTenantInvoiceRecord | null> {
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM billing.phase1_tenant_invoices
        WHERE tenant_id = $1 AND period_start = $2 AND period_end = $3
        ORDER BY created_at, invoice_id
        LIMIT 1`,
      [invoice.tenantId, invoice.periodStart, invoice.periodEnd],
    );
    return result.rows[0]
      ? this.parseRecord<StoredTenantInvoiceRecord>(
          result.rows[0].record,
          "billing.phase1_tenant_invoices",
        )
      : null;
  }

  /** Which of these orders already are on one of this tenant's invoices. */
  async listInvoicedOrderIds(
    tenantId: string,
    orderIds: readonly string[],
    executor: Pick<DatabaseService, "query"> = this.databaseService!,
  ): Promise<string[]> {
    const result = await executor.query<{ order_id: string }>(
      `SELECT DISTINCT line->>'orderId' AS order_id
         FROM billing.phase1_tenant_invoices AS invoices
        CROSS JOIN LATERAL jsonb_array_elements(invoices.record->'lines') AS line
        WHERE invoices.tenant_id = $1 AND line->>'orderId' = ANY($2::text[])`,
      [tenantId, orderIds],
    );
    return result.rows.map((row) => row.order_id);
  }

  /**
   * Saves a new invoice. Saves nothing and returns false when one of its orders
   * is on any invoice of this tenant, for the same period or another one. The
   * lock makes requests on any API instance decide in turn.
   */
  async createInvoiceIfAbsent(
    invoice: StoredTenantInvoiceRecord,
  ): Promise<boolean> {
    return this.databaseService!.withTransaction(async (client) => {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [`tenant-invoice:${invoice.tenantId}`],
      );
      const invoiced = await this.listInvoicedOrderIds(
        invoice.tenantId,
        invoice.lines.map((line) => line.orderId),
        client,
      );
      if (invoiced.length > 0) return false;
      await this.persistChanges({ tenantInvoices: [invoice] }, client);
      return true;
    });
  }

  async findInvoiceForMail(tenantId: string, invoiceId: string) {
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM billing.phase1_tenant_invoices WHERE tenant_id = $1 AND invoice_id = $2`,
      [tenantId, invoiceId],
    );
    if (!result.rows[0]) return null;
    const invoice = this.parseRecord<StoredTenantInvoiceRecord>(
      result.rows[0].record,
      "billing.phase1_tenant_invoices",
    );
    return invoice.tenantId === tenantId && invoice.invoiceId === invoiceId
      ? invoice
      : null;
  }

  async findInvoiceMailBillingProfile(tenantId: string) {
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM billing.phase1_tenant_billing_profiles WHERE tenant_id = $1`,
      [tenantId],
    );
    if (!result.rows[0]) return null;
    const profile = this.parseRecord<TenantBillingProfile>(
      result.rows[0].record,
      "billing.phase1_tenant_billing_profiles",
    );
    return profile.tenantId === tenantId ? profile : null;
  }

  async listCommittedDriverStatements(): Promise<DriverStatementRecord[]> {
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM billing.phase1_driver_statements ORDER BY updated_at DESC, created_at DESC`,
    );
    return result.rows.map((row) =>
      this.parseRecord<DriverStatementRecord>(
        row.record,
        "billing.phase1_driver_statements",
      ),
    );
  }

  async listCommittedReimbursementBatches() {
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM billing.phase1_reimbursement_batches ORDER BY updated_at DESC`,
    );
    return result.rows.map((row) =>
      this.parseRecord<ReimbursementBatchRecord>(
        row.record,
        "billing.phase1_reimbursement_batches",
      ),
    );
  }

  async findCommittedReimbursementBatch(batchId: string) {
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM billing.phase1_reimbursement_batches WHERE batch_id = $1`,
      [batchId],
    );
    if (!result.rows[0]) return null;
    const batch = this.parseRecord<ReimbursementBatchRecord>(
      result.rows[0].record,
      "billing.phase1_reimbursement_batches",
    );
    return batch.batchId === batchId ? batch : null;
  }

  async listCommittedReconciliationIssues(): Promise<
    ReconciliationIssueRecord[]
  > {
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM billing.phase1_reconciliation_issues ORDER BY updated_at DESC, created_at DESC`,
    );
    return result.rows.map((row) =>
      this.parseRecord<ReconciliationIssueRecord>(
        row.record,
        "billing.phase1_reconciliation_issues",
      ),
    );
  }

  async listCommittedReconciliationIssuesForTenantChannel(
    tenantId: string,
    channelKey: string,
  ): Promise<StoredReconciliationIssueRecord[]> {
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record
         FROM billing.phase1_reconciliation_issues
        WHERE channel_key = $1
          AND COALESCE(record->>'tenantId', '') = $2
          AND COALESCE(record->'settlementStatementDispute'->>'origin', '') = $3
        ORDER BY updated_at DESC, created_at DESC, issue_id ASC`,
      [channelKey, tenantId, BANK_SETTLEMENT_STATEMENT_DISPUTE_ORIGIN],
    );
    return result.rows
      .map((row) =>
        this.parseRecord<StoredReconciliationIssueRecord>(
          row.record,
          "billing.phase1_reconciliation_issues",
        ),
      )
      .filter((issue) => isBankSettlementStatementDispute(issue));
  }

  /**
   * Atomically deduplicates and inserts an active bank settlement statement
   * dispute for `(tenantId, channelKey, tripId)` across concurrent callers and
   * multiple API instances using a transaction-scoped PostgreSQL advisory lock.
   */
  async createTenantSettlementStatementDisputeIfAbsent(input: {
    tenantId: string;
    period: string;
    tripId: string;
    channelKey: string;
    issue: StoredReconciliationIssueRecord;
  }): Promise<
    | { created: true; issue: StoredReconciliationIssueRecord }
    | { created: false; existingIssue: StoredReconciliationIssueRecord }
  > {
    if (!this.isEnabled()) {
      throw new Error("Billing settlement persistence is unavailable.");
    }
    const client = await this.databaseService!.connect();
    const lockKey = `settlement-statement-dispute:${input.tenantId}:${input.channelKey}:${input.tripId}`;
    let inTransaction = false;
    let releaseError: Error | undefined;
    try {
      await client.query("BEGIN");
      inTransaction = true;
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [lockKey],
      );
      const existingResult = await client.query<JsonRecordRow>(
        `SELECT record
           FROM billing.phase1_reconciliation_issues
          WHERE channel_key = $1
            AND COALESCE(record->>'tenantId', '') = $2
            AND COALESCE(record->>'orderId', '') = $3
            AND COALESCE(record->'settlementStatementDispute'->>'origin', '') = $4
            AND status <> 'resolved'
          ORDER BY updated_at DESC, created_at DESC, issue_id ASC
          LIMIT 1`,
        [
          input.channelKey,
          input.tenantId,
          input.tripId,
          BANK_SETTLEMENT_STATEMENT_DISPUTE_ORIGIN,
        ],
      );
      const existingIssue = existingResult.rows
        .map((row) =>
          this.parseRecord<StoredReconciliationIssueRecord>(
            row.record,
            "billing.phase1_reconciliation_issues",
          ),
        )
        .find(
          (issue) =>
            issue.status !== "resolved" &&
            isBankSettlementStatementDispute(issue),
        );
      if (existingIssue) {
        await client.query("COMMIT");
        inTransaction = false;
        return { created: false, existingIssue };
      }

      await client.query(
        `
          INSERT INTO billing.phase1_reconciliation_issues (
            issue_id,
            issue_type,
            status,
            channel_key,
            owner_id,
            created_at,
            updated_at,
            record
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8::jsonb
          )
        `,
        [
          input.issue.issueId,
          input.issue.issueType,
          input.issue.status,
          input.issue.channelKey,
          input.issue.ownerId,
          input.issue.createdAt,
          input.issue.updatedAt,
          JSON.stringify(input.issue),
        ],
      );
      await client.query("COMMIT");
      inTransaction = false;
      return { created: true, issue: input.issue };
    } catch (error) {
      if (inTransaction) {
        try {
          await client.query("ROLLBACK");
        } catch (rollbackError) {
          releaseError =
            rollbackError instanceof Error
              ? rollbackError
              : new Error(String(rollbackError));
        }
      }
      throw error;
    } finally {
      if (releaseError) {
        client.release(releaseError);
      } else {
        client.release();
      }
    }
  }

  async findCommittedReconciliationIssue(
    issueId: string,
  ): Promise<ReconciliationIssueRecord | null> {
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM billing.phase1_reconciliation_issues WHERE issue_id = $1`,
      [issueId],
    );
    return (
      result.rows
        .map((row) =>
          this.parseRecord<ReconciliationIssueRecord>(
            row.record,
            "billing.phase1_reconciliation_issues",
          ),
        )
        .find((issue) => issue.issueId === issueId) ?? null
    );
  }

  async loadState(): Promise<BillingSettlementState> {
    if (!this.isEnabled()) {
      return {
        tenantBillingProfiles: [],
        tenantInvoices: [],
        driverFeePlans: [],
        driverStatements: [],
        reimbursementBatches: [],
        reconciliationIssues: [],
        fulfillmentSegments: [],
        sandboxBillingTreatments: [],
      };
    }

    const [
      profileResult,
      invoicesResult,
      feePlansResult,
      statementsResult,
      reimbursementsResult,
      reconciliationResult,
      fulfillmentSegmentsResult,
      sandboxBillingTreatmentsResult,
    ] = await Promise.all([
      this.databaseService!.query<JsonRecordRow>(
        `
          SELECT record
          FROM billing.phase1_tenant_billing_profiles
          ORDER BY updated_at DESC
        `,
      ),
      this.databaseService!.query<JsonRecordRow>(
        `
          SELECT record
          FROM billing.phase1_tenant_invoices
          ORDER BY updated_at DESC, created_at DESC
        `,
      ),
      this.databaseService!.query<JsonRecordRow>(
        `
          SELECT record
          FROM billing.phase1_driver_fee_plans
          ORDER BY published_at DESC
        `,
      ),
      this.databaseService!.query<JsonRecordRow>(
        `
          SELECT record
          FROM billing.phase1_driver_statements
          ORDER BY updated_at DESC, created_at DESC
        `,
      ),
      this.databaseService!.query<JsonRecordRow>(
        `
          SELECT record
          FROM billing.phase1_reimbursement_batches
          ORDER BY updated_at DESC
        `,
      ),
      this.databaseService!.query<JsonRecordRow>(
        `
          SELECT record
          FROM billing.phase1_reconciliation_issues
          ORDER BY updated_at DESC, created_at DESC
        `,
      ),
      this.databaseService!.query<FulfillmentSegmentRow>(
        `
          SELECT *
          FROM av_sandbox.fulfillment_segments
          ORDER BY created_at DESC
        `,
      ),
      this.databaseService!.query<SandboxBillingTreatmentRow>(
        `
          SELECT *
          FROM av_sandbox.sandbox_billing_treatments
          ORDER BY created_at DESC
        `,
      ),
    ]);

    return {
      tenantBillingProfiles: profileResult.rows.map((row) =>
        this.parseRecord<TenantBillingProfile>(
          row.record,
          "billing.phase1_tenant_billing_profiles",
        ),
      ),
      tenantInvoices: invoicesResult.rows.map((row) =>
        this.parseRecord<StoredTenantInvoiceRecord>(
          row.record,
          "billing.phase1_tenant_invoices",
        ),
      ),
      driverFeePlans: feePlansResult.rows.map((row) =>
        this.parseRecord<DriverFeePlanRecord>(
          row.record,
          "billing.phase1_driver_fee_plans",
        ),
      ),
      driverStatements: statementsResult.rows.map((row) =>
        this.parseRecord<DriverStatementRecord>(
          row.record,
          "billing.phase1_driver_statements",
        ),
      ),
      reimbursementBatches: reimbursementsResult.rows.map((row) =>
        this.parseRecord<ReimbursementBatchRecord>(
          row.record,
          "billing.phase1_reimbursement_batches",
        ),
      ),
      reconciliationIssues: reconciliationResult.rows.map((row) =>
        this.parseRecord<ReconciliationIssueRecord>(
          row.record,
          "billing.phase1_reconciliation_issues",
        ),
      ),
      fulfillmentSegments: fulfillmentSegmentsResult.rows.map((row) =>
        this.mapFulfillmentSegmentRow(row),
      ),
      sandboxBillingTreatments: sandboxBillingTreatmentsResult.rows.map((row) =>
        this.mapSandboxBillingTreatmentRow(row),
      ),
    };
  }

  // Canonical cross-instance read used by the service to refresh its warm
  // in-memory cache: a plan published on another API instance must become
  // visible here without waiting for this process's own onModuleInit.
  async loadDriverFeePlans(): Promise<DriverFeePlanRecord[]> {
    if (!this.isEnabled()) {
      return [];
    }

    const feePlansResult = await this.databaseService!.query<JsonRecordRow>(
      `
        SELECT record
        FROM billing.phase1_driver_fee_plans
        ORDER BY published_at DESC
      `,
    );

    return feePlansResult.rows.map((row) =>
      this.parseRecord<DriverFeePlanRecord>(
        row.record,
        "billing.phase1_driver_fee_plans",
      ),
    );
  }

  // The completion event contains the partner identifiers, but the original
  // fare quote remains on the order. Use that record on both warm and cold reads.
  async hasReferralBooking(trip: LiveSettlementTripRecord): Promise<boolean> {
    if (!this.isEnabled()) return false;
    const result = await this.databaseService!.query<JsonRecordRow>(
      "SELECT record FROM ops.phase1_owned_orders WHERE order_id = $1",
      [trip.orderId],
    );
    if (!result.rows[0]) return false;
    const order = this.parseRecord<OwnedOrderRecord>(
      result.rows[0].record,
      "ops.phase1_owned_orders",
    );
    return (
      order.orderId === trip.orderId &&
      order.orderSource === trip.orderSource &&
      order.businessDispatchSubtype === trip.businessDispatchSubtype &&
      order.tenantId === trip.tenantId &&
      order.partnerId === trip.partnerId &&
      order.partnerProgramId === trip.partnerProgramId &&
      order.partnerEntrySlug === trip.partnerEntrySlug &&
      hasReferralQuote(order)
    );
  }

  async listLiveCompletedTenantTrips(
    tenantId: string,
    periodStart: string,
    periodEnd: string,
  ): Promise<LiveSettlementTripRecord[]> {
    if (!this.isEnabled()) {
      return [];
    }

    const result = await this.databaseService!.query<LiveSettlementTripRow>(
      `
        SELECT
          orders.record AS order_record,
          tasks.record AS task_record
        FROM ops.phase1_driver_tasks AS tasks
        INNER JOIN ops.phase1_owned_orders AS orders
          ON orders.order_id = tasks.order_id
        WHERE tasks.status = 'completed'
          AND ${VALID_COMPLETION}
          AND COALESCE(orders.record->>'tenantId', '') = $1
          AND COALESCE(orders.record->>'serviceBucket', '') = 'business_dispatch'
          AND ${completionBetween(2, 3)}
        ORDER BY ${UTC_COMPLETION} DESC, orders.order_id ASC
      `,
      [
        tenantId,
        new Date(periodStart).toISOString(),
        new Date(periodEnd).toISOString(),
      ],
    );

    return result.rows.map((row) => {
      const order = this.parseRecord<OwnedOrderRecord>(
        row.order_record,
        "ops.phase1_owned_orders",
      );
      const task = this.parseRecord<DriverTaskRecord>(
        row.task_record,
        "ops.phase1_driver_tasks",
      );
      const grossEarning = task.fare ??
        order.quotedFare ?? {
          currency: PLATFORM_CURRENCY,
          amountMinor: 0,
        };

      return {
        tenantId: order.tenantId ?? tenantId,
        driverId: task.driverId,
        orderId: order.orderId,
        completedAt: task.completedAt ?? order.updatedAt,
        grossEarning: { ...grossEarning },
        orderSource: order.orderSource,
        serviceBucket: order.serviceBucket,
        businessDispatchSubtype: order.businessDispatchSubtype,
        costCenterCode: order.costCenter,
        riderId: order.passenger?.passengerId ?? null,
        partnerId: order.partnerId,
        partnerProgramId: order.partnerProgramId,
        partnerEntrySlug: order.partnerEntrySlug,
        referralAttributed: hasReferralQuote(order),
        eligibilityVerificationId: order.eligibilityVerificationId,
        issuerAuthorizationRef: order.issuerAuthorizationRef,
        benefitReference: order.benefitReference,
        serviceProduct: resolvePreciseServiceProductCode(order),
        tenantServiceProgramId: null,
        sourcePlatform: order.orderSource,
      };
    });
  }

  /**
   * Distinct `YYYY-MM` period months that have at least one live card-benefit
   * airport-transfer settlement trip for the issuer tenant. Canonical card
   * subtype and benefit/issuer references match the service's statement filter;
   * travel and insurance references do not make a trip a card benefit.
   */
  async listLiveCardBenefitSettlementPeriods(
    tenantId: string,
  ): Promise<string[]> {
    if (!this.isEnabled()) {
      return [];
    }

    const result = await this.databaseService!.query<{
      period_month: string | null;
    }>(
      `
        SELECT DISTINCT
          substring(${UTC_COMPLETION} FROM 1 FOR 7)
            AS period_month
        FROM ops.phase1_driver_tasks AS tasks
        INNER JOIN ops.phase1_owned_orders AS orders
          ON orders.order_id = tasks.order_id
        WHERE tasks.status = 'completed'
          AND ${VALID_COMPLETION}
          AND COALESCE(orders.record->>'tenantId', '') = $1
          AND COALESCE(orders.record->>'serviceBucket', '') = 'business_dispatch'
          AND COALESCE(orders.record->>'orderSource', '')
            NOT IN ('external_platform', 'phone')
          AND COALESCE(orders.record->>'businessDispatchSubtype', '')
            = 'credit_card_airport_transfer'
          AND COALESCE(orders.record->>'benefitReference', '') <> ''
          AND COALESCE(orders.record->>'issuerAuthorizationRef', '') <> ''
      `,
      [tenantId],
    );

    return result.rows
      .map((row) => row.period_month)
      .filter((value): value is string => Boolean(value));
  }

  async listLiveReferralSettlementPeriods(
    tenantId: string,
    entrySlug: string,
  ): Promise<string[]> {
    const result = await this.databaseService!.query<{ period_month: string }>(
      `SELECT DISTINCT substring(${UTC_COMPLETION} FROM 1 FOR 7) AS period_month
       FROM ops.phase1_driver_tasks AS tasks
       INNER JOIN ops.phase1_owned_orders AS orders ON orders.order_id = tasks.order_id
       WHERE tasks.status = 'completed' AND ${VALID_COMPLETION}
         AND COALESCE(orders.record->>'tenantId', '') = $1
         AND COALESCE(orders.record->>'partnerEntrySlug', '') = $2
         AND COALESCE(orders.record->>'serviceBucket', '') = 'business_dispatch'`,
      [tenantId, entrySlug],
    );
    return result.rows.map((row) => row.period_month);
  }

  async listLiveDriverTripsInPeriod(
    periodStart: string,
    periodEnd: string,
  ): Promise<LiveSettlementTripRecord[]> {
    if (!this.isEnabled()) {
      return [];
    }

    const result = await this.databaseService!.query<LiveSettlementTripRow>(
      `
        SELECT
          orders.record AS order_record,
          tasks.record AS task_record
        FROM ops.phase1_driver_tasks AS tasks
        INNER JOIN ops.phase1_owned_orders AS orders
          ON orders.order_id = tasks.order_id
        WHERE tasks.status = 'completed'
          AND ${VALID_COMPLETION}
          AND COALESCE(tasks.record->>'driverId', '') <> ''
          AND COALESCE(orders.record->>'serviceBucket', '') = 'business_dispatch'
          AND ${completionBetween(1, 2)}
        ORDER BY ${UTC_COMPLETION} DESC, orders.order_id ASC
      `,
      [new Date(periodStart).toISOString(), new Date(periodEnd).toISOString()],
    );

    return this.mapLiveSettlementTrips(result.rows);
  }

  async listLiveDriverTripsInPeriodForDriver(
    driverId: string,
    periodStart: string,
    periodEnd: string,
  ): Promise<LiveSettlementTripRecord[]> {
    if (!this.isEnabled()) {
      return [];
    }

    const result = await this.databaseService!.query<LiveSettlementTripRow>(
      `
        SELECT
          orders.record AS order_record,
          tasks.record AS task_record
        FROM ops.phase1_driver_tasks AS tasks
        INNER JOIN ops.phase1_owned_orders AS orders
          ON orders.order_id = tasks.order_id
        WHERE tasks.status = 'completed'
          AND ${VALID_COMPLETION}
          AND COALESCE(tasks.record->>'driverId', '') = $1
          AND COALESCE(orders.record->>'serviceBucket', '') = 'business_dispatch'
          AND ${completionBetween(2, 3)}
        ORDER BY ${UTC_COMPLETION} DESC, orders.order_id ASC
      `,
      [
        driverId,
        new Date(periodStart).toISOString(),
        new Date(periodEnd).toISOString(),
      ],
    );

    return this.mapLiveSettlementTrips(result.rows);
  }

  async persistChanges(
    changes: PersistBillingSettlementChanges,
    executor: Pick<DatabaseService, "query"> = this.databaseService!,
  ) {
    if (!this.isEnabled()) {
      return;
    }

    const writes: Promise<unknown>[] = [];

    for (const profile of changes.tenantBillingProfiles ?? []) {
      writes.push(
        executor.query(
          `
            INSERT INTO billing.phase1_tenant_billing_profiles (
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
          [profile.tenantId, profile.updatedAt, JSON.stringify(profile)],
        ),
      );
    }

    for (const invoice of changes.tenantInvoices ?? []) {
      writes.push(
        executor.query(
          `
            INSERT INTO billing.phase1_tenant_invoices (
              invoice_id,
              tenant_id,
              status,
              period_start,
              period_end,
              created_at,
              updated_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8::jsonb
            )
            ON CONFLICT (invoice_id) DO UPDATE SET
              tenant_id = EXCLUDED.tenant_id,
              status = EXCLUDED.status,
              period_start = EXCLUDED.period_start,
              period_end = EXCLUDED.period_end,
              created_at = EXCLUDED.created_at,
              updated_at = EXCLUDED.updated_at,
              record = EXCLUDED.record
          `,
          [
            invoice.invoiceId,
            invoice.tenantId,
            invoice.status,
            invoice.periodStart,
            invoice.periodEnd,
            invoice.createdAt,
            invoice.updatedAt,
            JSON.stringify(invoice),
          ],
        ),
      );
    }

    for (const feePlan of changes.driverFeePlans ?? []) {
      writes.push(
        executor.query(
          `
            INSERT INTO billing.phase1_driver_fee_plans (
              fee_plan_id,
              plan_name,
              version,
              status,
              published_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6::jsonb
            )
            ON CONFLICT (fee_plan_id) DO UPDATE SET
              plan_name = EXCLUDED.plan_name,
              version = EXCLUDED.version,
              status = EXCLUDED.status,
              published_at = EXCLUDED.published_at,
              record = EXCLUDED.record
          `,
          [
            feePlan.feePlanId,
            feePlan.planName,
            feePlan.version,
            feePlan.status,
            feePlan.publishedAt,
            JSON.stringify(feePlan),
          ],
        ),
      );
    }

    for (const statement of changes.driverStatements ?? []) {
      writes.push(
        executor.query(
          `
            INSERT INTO billing.phase1_driver_statements (
              statement_id,
              driver_id,
              period_month,
              payout_status,
              created_at,
              updated_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7::jsonb
            )
            ON CONFLICT (statement_id) DO UPDATE SET
              driver_id = EXCLUDED.driver_id,
              period_month = EXCLUDED.period_month,
              payout_status = EXCLUDED.payout_status,
              created_at = EXCLUDED.created_at,
              updated_at = EXCLUDED.updated_at,
              record = EXCLUDED.record
          `,
          [
            statement.statementId,
            statement.driverId,
            statement.periodMonth,
            statement.payoutStatus,
            statement.createdAt,
            statement.updatedAt,
            JSON.stringify(statement),
          ],
        ),
      );
    }

    for (const batch of changes.reimbursementBatches ?? []) {
      writes.push(
        executor.query(
          `
            INSERT INTO billing.phase1_reimbursement_batches (
              batch_id,
              driver_id,
              statement_id,
              period_month,
              status,
              updated_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7::jsonb
            )
            ON CONFLICT (batch_id) DO UPDATE SET
              driver_id = EXCLUDED.driver_id,
              statement_id = EXCLUDED.statement_id,
              period_month = EXCLUDED.period_month,
              status = EXCLUDED.status,
              updated_at = EXCLUDED.updated_at,
              record = EXCLUDED.record
          `,
          [
            batch.batchId,
            batch.driverId,
            batch.statementId,
            batch.periodMonth,
            batch.status,
            batch.paidAt ?? batch.approvedAt ?? new Date().toISOString(),
            JSON.stringify(batch),
          ],
        ),
      );
    }

    for (const issue of changes.reconciliationIssues ?? []) {
      writes.push(
        executor.query(
          `
            INSERT INTO billing.phase1_reconciliation_issues (
              issue_id,
              issue_type,
              status,
              channel_key,
              owner_id,
              created_at,
              updated_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8::jsonb
            )
            ON CONFLICT (issue_id) DO UPDATE SET
              issue_type = EXCLUDED.issue_type,
              status = EXCLUDED.status,
              channel_key = EXCLUDED.channel_key,
              owner_id = EXCLUDED.owner_id,
              created_at = EXCLUDED.created_at,
              updated_at = EXCLUDED.updated_at,
              record = EXCLUDED.record
          `,
          [
            issue.issueId,
            issue.issueType,
            issue.status,
            issue.channelKey,
            issue.ownerId,
            issue.createdAt,
            issue.updatedAt,
            JSON.stringify(issue),
          ],
        ),
      );
    }

    for (const segment of changes.fulfillmentSegments ?? []) {
      writes.push(
        executor.query(
          `
            INSERT INTO av_sandbox.fulfillment_segments (
              fulfillment_segment_id,
              booking_id,
              order_id,
              sandbox_trip_id,
              segment_type,
              segment_reason,
              started_at,
              ended_at,
              vehicle_id,
              vin,
              driver_id,
              safety_operator_id,
              source_platform,
              distance_km,
              duration_seconds,
              cost_minor,
              currency,
              evidence_reference,
              created_at
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
              $11, $12, $13, $14, $15, $16, $17, $18, $19
            )
            ON CONFLICT (fulfillment_segment_id) DO UPDATE SET
              booking_id = EXCLUDED.booking_id,
              order_id = EXCLUDED.order_id,
              sandbox_trip_id = EXCLUDED.sandbox_trip_id,
              segment_type = EXCLUDED.segment_type,
              segment_reason = EXCLUDED.segment_reason,
              started_at = EXCLUDED.started_at,
              ended_at = EXCLUDED.ended_at,
              vehicle_id = EXCLUDED.vehicle_id,
              vin = EXCLUDED.vin,
              driver_id = EXCLUDED.driver_id,
              safety_operator_id = EXCLUDED.safety_operator_id,
              source_platform = EXCLUDED.source_platform,
              distance_km = EXCLUDED.distance_km,
              duration_seconds = EXCLUDED.duration_seconds,
              cost_minor = EXCLUDED.cost_minor,
              currency = EXCLUDED.currency,
              evidence_reference = EXCLUDED.evidence_reference,
              created_at = EXCLUDED.created_at
          `,
          [
            segment.fulfillmentSegmentId,
            segment.bookingId,
            segment.orderId,
            segment.sandboxTripId,
            segment.segmentType,
            segment.segmentReason,
            segment.startedAt,
            segment.endedAt,
            segment.vehicleId,
            segment.vin,
            segment.driverId,
            segment.safetyOperatorId,
            segment.sourcePlatform,
            segment.distanceKm,
            segment.durationSeconds,
            segment.cost?.amountMinor ?? null,
            segment.cost?.currency ?? DEFAULT_CURRENCY,
            segment.evidenceReference,
            segment.createdAt,
          ],
        ),
      );
    }

    for (const treatment of changes.sandboxBillingTreatments ?? []) {
      writes.push(
        executor.query(
          `
            INSERT INTO av_sandbox.sandbox_billing_treatments (
              sandbox_billing_treatment_id,
              booking_id,
              order_id,
              sandbox_trip_id,
              treatment_type,
              fallback_cost_absorber,
              fallback_policy_id,
              policy_resolution,
              passenger_extra_charge_allowed,
              passenger_extra_charge_minor,
              internal_av_cost_minor,
              internal_human_fallback_cost_minor,
              partner_charge_minor,
              tenant_charge_minor,
              platform_absorbed_minor,
              currency,
              treatment_snapshot,
              created_at
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
              $11, $12, $13, $14, $15, $16, $17::jsonb, $18
            )
            ON CONFLICT (sandbox_billing_treatment_id) DO UPDATE SET
              booking_id = EXCLUDED.booking_id,
              order_id = EXCLUDED.order_id,
              sandbox_trip_id = EXCLUDED.sandbox_trip_id,
              treatment_type = EXCLUDED.treatment_type,
              fallback_cost_absorber = EXCLUDED.fallback_cost_absorber,
              fallback_policy_id = EXCLUDED.fallback_policy_id,
              policy_resolution = EXCLUDED.policy_resolution,
              passenger_extra_charge_allowed = EXCLUDED.passenger_extra_charge_allowed,
              passenger_extra_charge_minor = EXCLUDED.passenger_extra_charge_minor,
              internal_av_cost_minor = EXCLUDED.internal_av_cost_minor,
              internal_human_fallback_cost_minor = EXCLUDED.internal_human_fallback_cost_minor,
              partner_charge_minor = EXCLUDED.partner_charge_minor,
              tenant_charge_minor = EXCLUDED.tenant_charge_minor,
              platform_absorbed_minor = EXCLUDED.platform_absorbed_minor,
              currency = EXCLUDED.currency,
              treatment_snapshot = EXCLUDED.treatment_snapshot,
              created_at = EXCLUDED.created_at
          `,
          [
            treatment.sandboxBillingTreatmentId,
            treatment.bookingId,
            treatment.orderId,
            treatment.sandboxTripId,
            treatment.treatmentType,
            treatment.fallbackCostAbsorber,
            treatment.fallbackPolicyId,
            treatment.policyResolution,
            treatment.passengerExtraChargeAllowed,
            treatment.passengerExtraCharge.amountMinor,
            treatment.internalAvCost?.amountMinor ?? null,
            treatment.internalHumanFallbackCost?.amountMinor ?? null,
            treatment.partnerCharge?.amountMinor ?? null,
            treatment.tenantCharge?.amountMinor ?? null,
            treatment.platformAbsorbed?.amountMinor ?? null,
            treatment.passengerExtraCharge.currency,
            JSON.stringify({
              ...treatment.treatmentSnapshot,
              fallbackSurchargeApplied: treatment.fallbackSurchargeApplied,
            }),
            treatment.createdAt,
          ],
        ),
      );
    }

    await Promise.all(writes);
  }

  reportPersistenceFailure(error: unknown, context: string) {
    const detail = error instanceof Error ? error.message : String(error);
    this.logger.warn(
      `Billing-settlement persistence skipped during ${context}: ${detail}`,
    );
  }

  private mapLiveSettlementTrips(
    rows: readonly LiveSettlementTripRow[],
  ): LiveSettlementTripRecord[] {
    return rows.map((row) => {
      const order = this.parseRecord<OwnedOrderRecord>(
        row.order_record,
        "ops.phase1_owned_orders",
      );
      const task = this.parseRecord<DriverTaskRecord>(
        row.task_record,
        "ops.phase1_driver_tasks",
      );
      const grossEarning = task.fare ??
        order.quotedFare ?? {
          currency: PLATFORM_CURRENCY,
          amountMinor: 0,
        };

      return {
        tenantId: order.tenantId ?? "",
        driverId: task.driverId,
        orderId: order.orderId,
        bookingId: order.bookingId,
        completedAt: task.completedAt ?? order.updatedAt,
        grossEarning: { ...grossEarning },
        orderSource: order.orderSource,
        serviceBucket: order.serviceBucket,
        businessDispatchSubtype: order.businessDispatchSubtype,
        costCenterCode: order.costCenter,
        riderId: order.passenger?.passengerId ?? null,
        partnerId: order.partnerId,
        partnerProgramId: order.partnerProgramId,
        partnerEntrySlug: order.partnerEntrySlug,
        referralAttributed: hasReferralQuote(order),
        eligibilityVerificationId: order.eligibilityVerificationId,
        issuerAuthorizationRef: order.issuerAuthorizationRef,
        benefitReference: order.benefitReference,
        serviceProduct: resolvePreciseServiceProductCode(order),
        tenantServiceProgramId: null,
        sourcePlatform: order.orderSource,
      };
    });
  }

  private parseRecord<T>(record: unknown, source: string): T {
    if (!record || typeof record !== "object") {
      throw new Error(`Invalid persisted record loaded from ${source}`);
    }

    return record as T;
  }

  private mapFulfillmentSegmentRow(
    row: FulfillmentSegmentRow,
  ): FulfillmentSegmentRecord {
    return {
      fulfillmentSegmentId: row.fulfillment_segment_id,
      bookingId: row.booking_id,
      orderId: row.order_id,
      sandboxTripId: row.sandbox_trip_id,
      segmentType: row.segment_type,
      segmentReason: row.segment_reason,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      vehicleId: row.vehicle_id,
      vin: row.vin,
      driverId: row.driver_id,
      safetyOperatorId: row.safety_operator_id,
      sourcePlatform: row.source_platform,
      distanceKm: row.distance_km === null ? null : Number(row.distance_km),
      durationSeconds: row.duration_seconds,
      cost:
        row.cost_minor === null
          ? null
          : {
              currency: row.currency,
              amountMinor: Number(row.cost_minor),
            },
      evidenceReference: row.evidence_reference,
      createdAt: row.created_at,
    };
  }

  private mapSandboxBillingTreatmentRow(
    row: SandboxBillingTreatmentRow,
  ): SandboxBillingTreatmentRecord {
    const treatmentSnapshot =
      row.treatment_snapshot && typeof row.treatment_snapshot === "object"
        ? (row.treatment_snapshot as Record<string, unknown>)
        : {};

    return {
      sandboxBillingTreatmentId: row.sandbox_billing_treatment_id,
      bookingId: row.booking_id,
      orderId: row.order_id,
      sandboxTripId: row.sandbox_trip_id,
      treatmentType: row.treatment_type,
      fallbackCostAbsorber: row.fallback_cost_absorber,
      fallbackPolicyId: row.fallback_policy_id,
      policyResolution: row.policy_resolution,
      passengerExtraChargeAllowed: row.passenger_extra_charge_allowed,
      passengerExtraCharge: {
        currency: row.currency,
        amountMinor: Number(row.passenger_extra_charge_minor),
      },
      internalAvCost: this.toOptionalMoney(
        row.internal_av_cost_minor,
        row.currency,
      ),
      internalHumanFallbackCost: this.toOptionalMoney(
        row.internal_human_fallback_cost_minor,
        row.currency,
      ),
      partnerCharge: this.toOptionalMoney(
        row.partner_charge_minor,
        row.currency,
      ),
      tenantCharge: this.toOptionalMoney(row.tenant_charge_minor, row.currency),
      platformAbsorbed: this.toOptionalMoney(
        row.platform_absorbed_minor,
        row.currency,
      ),
      fallbackSurchargeApplied:
        treatmentSnapshot.fallbackSurchargeApplied === true,
      treatmentSnapshot,
      createdAt: row.created_at,
    };
  }

  private toOptionalMoney(
    amountMinor: string | number | null,
    currency: string,
  ) {
    return amountMinor === null
      ? null
      : {
          currency,
          amountMinor: Number(amountMinor),
        };
  }

  private mapPaymentRecoveryCommand(
    row: MultiTaxiPaymentRecoveryCommandRow,
  ): MultiTaxiPaymentRecoveryCommandRecord {
    return {
      recoveryCommandId: row.recovery_command_id,
      paymentId: row.payment_id,
      orderId: row.order_id,
      action: row.action,
      idempotencyKey: row.idempotency_key,
      state: row.state,
      receipt: this.parseActionReceipt(row.action_receipt),
      createdAt: this.toIsoString(row.created_at),
      updatedAt: this.toIsoString(row.updated_at),
    };
  }

  private parseActionReceipt(value: unknown): ActionReceipt | null {
    if (!value || typeof value !== "object") {
      return null;
    }
    const receipt = value as Partial<ActionReceipt>;
    if (
      typeof receipt.actionId !== "string" ||
      typeof receipt.auditId !== "string" ||
      typeof receipt.resourceType !== "string" ||
      typeof receipt.resourceId !== "string" ||
      !["accepted", "completed", "failed"].includes(String(receipt.status)) ||
      typeof receipt.message !== "string"
    ) {
      return null;
    }
    return receipt as ActionReceipt;
  }

  private toIsoString(value: Date | string) {
    return value instanceof Date
      ? value.toISOString()
      : new Date(value).toISOString();
  }

  // ── Remittance Proof (SR-PROOF-001) ──

  /**
   * `proof_id` is deliberately absent from the column/value list: V0098
   * defines it as `uuid PRIMARY KEY DEFAULT gen_random_uuid()`,
   * "server-generated only; no client-supplied identity column". Passing a
   * caller-supplied value here (as this once did) either violates that
   * invariant or -- if the value isn't a well-formed uuid literal -- fails
   * every insert with "invalid input syntax for type uuid". `RETURNING *`
   * hands back the id Postgres actually generated.
   */
  async insertRemittanceProof(input: {
    batchId: string;
    driverId: string;
    uploadedByActorId: string | null;
    originalFilename: string;
    contentHash: string;
    contentType: string;
    sizeBytes: number;
    createdAt: string;
  }): Promise<RemittanceProofRecord> {
    if (!this.isEnabled()) {
      throw new Error("Remittance proof persistence is unavailable.");
    }
    const result = await this.databaseService!.query<RemittanceProofRow>(
      `
        INSERT INTO billing.phase1_remittance_proofs (
          batch_id, driver_id, uploaded_by_actor_id,
          original_filename, content_hash, content_type, size_bytes, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        RETURNING *
      `,
      [
        input.batchId,
        input.driverId,
        input.uploadedByActorId,
        input.originalFilename,
        input.contentHash,
        input.contentType,
        input.sizeBytes,
        input.createdAt,
      ],
    );
    return this.mapRemittanceProof(result.rows[0]!);
  }

  async findLatestRemittanceProofForBatch(
    batchId: string,
  ): Promise<RemittanceProofRecord | null> {
    if (!this.isEnabled())
      throw new Error("Remittance proof persistence is unavailable.");
    const result = await this.databaseService!.query<RemittanceProofRow>(
      `SELECT * FROM billing.phase1_remittance_proofs
       WHERE batch_id = $1 ORDER BY created_at DESC, proof_id DESC LIMIT 1`,
      [batchId],
    );
    return result.rows[0] ? this.mapRemittanceProof(result.rows[0]) : null;
  }

  async findRemittanceProofById(
    proofId: string,
  ): Promise<RemittanceProofRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await this.databaseService!.query<RemittanceProofRow>(
      `SELECT * FROM billing.phase1_remittance_proofs WHERE proof_id = $1`,
      [proofId],
    );
    return result.rows[0] ? this.mapRemittanceProof(result.rows[0]) : null;
  }

  /**
   * Transitions a proof out of `pending_scan`. Idempotent by construction:
   * the `WHERE scan_state = 'pending_scan'` guard means a second call for
   * an already-terminal proof affects zero rows and returns null rather
   * than re-writing (or silently flipping) an existing clean/rejected
   * verdict.
   */
  async recordRemittanceProofScanResult(input: {
    proofId: string;
    scanState: Extract<RemittanceProofScanState, "clean" | "rejected">;
    rejectionReason: string | null;
    scanCompletedAt: string;
  }): Promise<RemittanceProofRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await this.databaseService!.query<RemittanceProofRow>(
      `
        UPDATE billing.phase1_remittance_proofs
        SET scan_state = $2, scan_completed_at = $3, rejection_reason = $4
        WHERE proof_id = $1 AND scan_state = 'pending_scan'
        RETURNING *
      `,
      [
        input.proofId,
        input.scanState,
        input.scanCompletedAt,
        input.rejectionReason,
      ],
    );
    return result.rows[0] ? this.mapRemittanceProof(result.rows[0]) : null;
  }

  /**
   * The durable half of the mark-paid gate: proof existence, batch
   * ownership and `clean` scan state, plus an idempotent
   * `(batch_id, idempotency_key)` payment receipt. Batch existence and
   * `approvedAt` are the caller's responsibility (`BillingSettlementService`
   * already holds the authoritative in-memory `ReimbursementBatchRecord`
   * used across this whole module); this method does not re-derive batch
   * status from SQL to avoid two divergent sources of batch truth.
   *
   * Replay is checked before validating the proof, matching the contract's
   * "the same idempotencyKey on an already-paid batch returns the original
   * receipt" language -- a proof invalidated after payment must not break
   * replay of a payment that already happened.
   */
  async markRemittanceProofPaid(
    input: {
      batchId: string;
      proofId: string;
      idempotencyKey: string;
      driverId: string;
      amount: MoneyAmount;
      paidAt: string;
    },
    borrowedClient?: Awaited<ReturnType<DatabaseService["connect"]>>,
  ): Promise<MarkRemittanceProofPaidResult> {
    if (!this.isEnabled()) {
      throw new Error("Remittance proof persistence is unavailable.");
    }
    const client = borrowedClient ?? (await this.databaseService!.connect());
    try {
      await client.query("BEGIN");

      // Serialise the *batch*, not just one proof/key. Two instances using
      // different clean proofs/intent keys cannot create conflicting receipts.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [`remittance-proof-payment:${input.batchId}`],
      );
      const existing = await client.query<RemittanceProofPaymentReceiptRow>(
        `
            SELECT * FROM billing.phase1_remittance_proof_payment_receipts
            WHERE batch_id = $1 ORDER BY created_at, receipt_id LIMIT 1
          `,
        [input.batchId],
      );
      if (existing.rows[0]) {
        await client.query("COMMIT");
        return {
          outcome: "paid",
          receipt: this.mapRemittanceProofPaymentReceipt(existing.rows[0]),
          replayed: true,
        };
      }

      const proofResult = await client.query<RemittanceProofRow>(
        `SELECT * FROM billing.phase1_remittance_proofs WHERE proof_id = $1 FOR UPDATE`,
        [input.proofId],
      );
      const proof = proofResult.rows[0];
      if (!proof) {
        await client.query("ROLLBACK");
        return { outcome: "proof_not_found" };
      }
      if (
        proof.batch_id !== input.batchId ||
        proof.driver_id !== input.driverId
      ) {
        await client.query("ROLLBACK");
        return { outcome: "proof_batch_mismatch" };
      }
      if (proof.scan_state !== "clean") {
        await client.query("ROLLBACK");
        return { outcome: "proof_not_clean" };
      }

      const inserted = await client.query<RemittanceProofPaymentReceiptRow>(
        `
            INSERT INTO billing.phase1_remittance_proof_payment_receipts (
              batch_id, proof_id, idempotency_key, driver_id,
              amount_minor, currency, paid_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7)
            ON CONFLICT (batch_id, idempotency_key) DO NOTHING
            RETURNING *
          `,
        [
          input.batchId,
          input.proofId,
          input.idempotencyKey,
          input.driverId,
          input.amount.amountMinor,
          input.amount.currency,
          input.paidAt,
        ],
      );
      if (inserted.rows[0]) {
        await client.query("COMMIT");
        return {
          outcome: "paid",
          receipt: this.mapRemittanceProofPaymentReceipt(inserted.rows[0]),
          replayed: false,
        };
      }

      // Lost a race against a concurrent identical replay between our
      // pre-check and the insert; the conflicting row is now the answer.
      const raced = await client.query<RemittanceProofPaymentReceiptRow>(
        `
          SELECT * FROM billing.phase1_remittance_proof_payment_receipts
          WHERE batch_id = $1 AND idempotency_key = $2
        `,
        [input.batchId, input.idempotencyKey],
      );
      await client.query("COMMIT");
      if (!raced.rows[0]) {
        throw new Error(
          "Remittance proof payment receipt insert conflicted but no row could be re-read.",
        );
      }
      return {
        outcome: "paid",
        receipt: this.mapRemittanceProofPaymentReceipt(raced.rows[0]),
        replayed: true,
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      if (!borrowedClient) client.release();
    }
  }

  private mapRemittanceProof(row: RemittanceProofRow): RemittanceProofRecord {
    return {
      proofId: row.proof_id,
      batchId: row.batch_id,
      driverId: row.driver_id,
      uploadedByActorId: row.uploaded_by_actor_id,
      originalFilename: row.original_filename,
      content: {
        contentHash: row.content_hash,
        contentType: row.content_type,
        sizeBytes: Number(row.size_bytes),
      },
      scanState: row.scan_state,
      scanCompletedAt: row.scan_completed_at
        ? this.toIsoString(row.scan_completed_at)
        : null,
      rejectionReason: row.rejection_reason,
      createdAt: this.toIsoString(row.created_at),
    };
  }

  private mapRemittanceProofPaymentReceipt(
    row: RemittanceProofPaymentReceiptRow,
  ): RemittanceProofPaymentReceipt {
    return {
      receiptId: row.receipt_id,
      batchId: row.batch_id,
      proofId: row.proof_id,
      idempotencyKey: row.idempotency_key,
      driverId: row.driver_id,
      amount: {
        amountMinor: Number(row.amount_minor),
        currency: row.currency,
      },
      paidAt: this.toIsoString(row.paid_at),
      createdAt: this.toIsoString(row.created_at),
    };
  }
}
