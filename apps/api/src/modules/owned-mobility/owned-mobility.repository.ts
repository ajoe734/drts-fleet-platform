import { persistOrderPartnerNotificationRoute } from "../tenant-partner/order-partner-notification-route";
import { createHash, randomUUID } from "node:crypto";

import { Injectable, Logger, Optional } from "@nestjs/common";
import type { PoolClient, QueryResult, QueryResultRow } from "pg";

import type {
  DispatchAssignmentRecord,
  DispatchAttemptRecord,
  DispatchJobRecord,
  DispatchTraceLogRecord,
  DriverRatingSummary,
  DriverTaskRecord,
  IdempotencyExecutionResult,
  ConsumerNotificationOutboxRecord,
  OwnedOrderRecord,
  ReferralPassengerFareQuoteRecord,
  ReferralFeeOwner,
  ReferralFeeAcknowledgement,
  ReferralOrderFeeConfirmation,
  OrderPartnerNotificationRoute,
  PassengerDispatchDisclosureSnapshot,
  TenantBookingListQuery,
} from "@drts/contracts";

import { ApiRequestError } from "../../common/api-envelope";
import { DatabaseService } from "../../common/db";
import {
  executeWithIdempotency,
  type ExecuteIdempotentOptions,
  IdempotencyRepository,
} from "../../common/idempotency";
import { IDEMPOTENCY_IN_PROGRESS } from "@drts/contracts";
import { MultiTaxiRepository } from "../multi-taxi/multi-taxi.repository";

/** Internal list owner, derived from the same verified identity as single GET. */
export interface PartnerBookingListScope {
  tenantId: string;
  partnerId: string | null;
  partnerProgramId: string | null;
  partnerEntrySlug: string;
  passengerId: string | null;
  comparePassenger: boolean;
}

type JsonRecordRow = {
  record: unknown;
};

/** Read window for the Ops working lists: every order that is still open,
 * plus closed ones created on or after `createdSince`. */
export interface OpenOrRecentWindow {
  createdSince: Date;
}

/** Closed orders need no further Ops action; every other status does. */
const CLOSED_ORDER_STATUSES_SQL = "'completed', 'cancelled'";

function openOrRecentOrderPredicate(createdSinceParam: string) {
  return `(status NOT IN (${CLOSED_ORDER_STATUSES_SQL}) OR created_at >= ${createdSinceParam}::timestamptz)`;
}

type DriverRatingSummaryRow = QueryResultRow & {
  driver_id: string;
  display_state: DriverRatingSummary["displayState"];
  average_rating: string | number | null;
  rating_count: number;
  last_rated_at: Date | string | null;
  aggregate_version: number;
  calculated_at: Date | string;
};

/** Orders one read of the complete order list fetches at a time. */
const ORDER_LIST_BATCH_SIZE = 20;

export const DEFAULT_HISTORICAL_ORDER_LOOKBACK_DAYS = 90;
export const MAX_HISTORICAL_ORDER_LOOKBACK_DAYS = 365;
export const DEFAULT_HISTORICAL_ORDER_LIMIT = 20;
export const MAX_HISTORICAL_ORDER_LIMIT = 50;

/**
 * Normalizes a phone string for deterministic ownership comparison (strips
 * whitespace/punctuation and maps Taiwan +886/886 numbers to local `0...`).
 */
export function normalizePhoneForOwnershipMatch(raw: string): string {
  const stripped = raw.trim().replace(/[\s().-]+/g, "");
  if (!stripped) {
    return "";
  }
  const twMobileMatch = /^(?:\+?886)0?(9\d{8})$/.exec(stripped);
  if (twMobileMatch) {
    return `0${twMobileMatch[1]}`;
  }
  const twLandlineMatch = /^(?:\+?886)0?([2-8]\d{7,8})$/.exec(stripped);
  if (twLandlineMatch) {
    return `0${twLandlineMatch[1]}`;
  }
  return stripped;
}

/**
 * Generates non-empty phone representations for SQL matching against historical
 * order JSON payloads stored in local or E.164 Taiwan formats.
 */
export function buildPhoneMatchVariants(raw: string): string[] {
  const stripped = raw.trim().replace(/[\s().-]+/g, "");
  if (!stripped) {
    return [];
  }
  const normalized = normalizePhoneForOwnershipMatch(stripped);
  const variants = new Set<string>([stripped]);
  if (normalized) {
    variants.add(normalized);
  }
  if (/^0[2-9]\d{7,8}$/.test(normalized)) {
    const withoutLeadingZero = normalized.slice(1);
    variants.add(`+886${withoutLeadingZero}`);
    variants.add(`886${withoutLeadingZero}`);
    variants.add(`+886${normalized}`);
    variants.add(`886${normalized}`);
  }
  return [...variants].filter((v) => v.length > 0);
}

export interface HistoricalOrdersByContactPhoneQuery {
  phone: string;
  brandId: string;
  resourceScopeId?: string | null;
  operatingUnitId?: string | null;
  tenantId?: string | null;
  createdSince?: Date;
  limit?: number;
  statuses?: readonly string[];
}

export interface HistoricalOrderWithScopeMeta {
  order: OwnedOrderRecord;
  resolvedScopeId: string | null;
  resolvedScopeBrandId: string | null;
  resolvedScopeOperatingUnitId: string | null;
}

export type OwnedMobilityQueryExecutor = {
  query<T extends QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<T>>;
};

/**
 * Thrown when a compare-and-swap write against `ops.phase1_owned_orders`
 * does not match the caller's `expectedVersion` (SD §7.5: "voice aggregate
 * 以 DB row 與單調 aggregateVersion 為權威"). Covers both a genuinely stale
 * snapshot (someone else committed in between) and the order simply not
 * existing -- callers that need to tell those apart should re-read the row.
 */
export class OwnedOrderVersionConflictError extends Error {
  constructor(
    public readonly orderId: string,
    public readonly expectedVersion: number,
  ) {
    super(
      `Owned order ${orderId} was not at expected aggregate version ${expectedVersion} (stale snapshot or missing row).`,
    );
    this.name = "OwnedOrderVersionConflictError";
  }
}

/**
 * Thrown when creating a voice-linked order collides with an existing
 * `voice_intent_id` or `call_id` (SD §7.2/§7.5 unique constraints on
 * `ops.phase1_owned_orders`). Distinguishes "another writer already handled
 * this exact intent/call" from a generic DB error.
 */
export class OwnedOrderDuplicateVoiceLinkError extends Error {
  constructor(
    public readonly orderId: string,
    cause: unknown,
  ) {
    super(
      `Owned order ${orderId} conflicts with an existing voice_intent_id or call_id.`,
    );
    this.name = "OwnedOrderDuplicateVoiceLinkError";
    this.cause = cause;
  }
}

export type DispatchResourceType = "driver" | "vehicle";
export type DispatchResourceReservationStatus =
  | "held"
  | "occupied"
  | "released";

export type DispatchResourceReservationRecord = {
  reservationId: string;
  resourceType: DispatchResourceType;
  resourceId: string;
  orderId: string;
  assignmentId: string | null;
  reservationGroupId: string;
  status: DispatchResourceReservationStatus;
  expiresAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
};

/**
 * Thrown when SD §7.6's active-occupation uniqueness constraint on
 * `ops.dispatch_resource_reservations` (resource_type, resource_id WHERE
 * status IN ('held','occupied')) rejects a driver or vehicle that another
 * competing order/revision already holds or occupies. This is the mechanism
 * that guarantees "兩單/兩 revision 競爭最多一個成功" -- the losing insert
 * fails here and the caller's transaction rolls back instead of both writers
 * believing they won the same driver/vehicle.
 */
export class DispatchResourceReservationConflictError extends Error {
  constructor(
    public readonly resourceType: DispatchResourceType,
    public readonly resourceId: string,
  ) {
    super(
      `${resourceType} ${resourceId} is already held or occupied by another dispatch assignment.`,
    );
    this.name = "DispatchResourceReservationConflictError";
    Object.setPrototypeOf(
      this,
      DispatchResourceReservationConflictError.prototype,
    );
  }
}

export type DriverCompletionOutboxEffectType =
  | "tenant_order_completed_webhook"
  | "owned_mobility_trip_completed"
  | "multi_taxi_certificate"
  | "completion_audit_bundle"
  | "driver_task_updated"
  | "ops_dispatch_job_updated";

export type DriverCompletionOutboxStatus =
  | "pending"
  | "processing"
  | "delivered"
  | "dead_letter";

export type DriverCompletionOutboxRecord = {
  outboxId: string;
  taskId: string;
  orderId: string;
  effectType: DriverCompletionOutboxEffectType;
  requestId: string | null;
  payload: Record<string, unknown>;
  status: DriverCompletionOutboxStatus;
  attemptCount: number;
  nextAttemptAt: string;
  leaseToken: string | null;
  leasedUntil: string | null;
  lastError: string | null;
  createdAt: string;
  deliveredAt: string | null;
};

export type DriverCompletionOutboxClaimResult =
  | { action: "dispatch"; record: DriverCompletionOutboxRecord }
  | { action: "dead_letter"; record: DriverCompletionOutboxRecord };

type OwnedMobilityState = {
  orders: OwnedOrderRecord[];
  dispatchJobs: DispatchJobRecord[];
  dispatchAttempts: DispatchAttemptRecord[];
  dispatchAssignments: DispatchAssignmentRecord[];
  driverTasks: DriverTaskRecord[];
  dispatchTraceLogs: DispatchTraceLogRecord[];
  passengerDisclosureSnapshots: PassengerDispatchDisclosureSnapshot[];
  consumerNotificationOutbox: ConsumerNotificationOutboxRecord[];
};

export type OwnedOrderActionContext = Pick<
  OwnedMobilityState,
  | "orders"
  | "dispatchJobs"
  | "dispatchAttempts"
  | "dispatchAssignments"
  | "driverTasks"
  | "dispatchTraceLogs"
  | "passengerDisclosureSnapshots"
>;

type PersistOwnedMobilityChanges = {
  orders?: readonly OwnedOrderRecord[];
  dispatchJobs?: readonly DispatchJobRecord[];
  dispatchAttempts?: readonly DispatchAttemptRecord[];
  dispatchAssignments?: readonly DispatchAssignmentRecord[];
  driverTasks?: readonly DriverTaskRecord[];
  dispatchTraceLogs?: readonly DispatchTraceLogRecord[];
  passengerDisclosureSnapshots?: readonly PassengerDispatchDisclosureSnapshot[];
  consumerNotificationOutbox?: readonly ConsumerNotificationOutboxRecord[];
};

export type DriverTaskCompletionBundleRecord = {
  order: OwnedOrderRecord;
  dispatchJob: DispatchJobRecord;
  assignment: DispatchAssignmentRecord;
  task: DriverTaskRecord;
};

type DriverCompletionOutboxRow = QueryResultRow & {
  outbox_id: string;
  task_id: string;
  order_id: string;
  effect_type: DriverCompletionOutboxEffectType;
  request_id: string | null;
  payload: unknown;
  status: DriverCompletionOutboxStatus;
  attempt_count: number;
  next_attempt_at: Date | string;
  lease_token: string | null;
  leased_until: Date | string | null;
  last_error: string | null;
  created_at: Date | string;
  delivered_at: Date | string | null;
};

@Injectable()
export class OwnedMobilityRepository {
  private readonly logger = new Logger(OwnedMobilityRepository.name);

  constructor(
    @Optional() private readonly databaseService?: DatabaseService,
    @Optional()
    private readonly multiTaxiRepository: MultiTaxiRepository = new MultiTaxiRepository(
      databaseService,
    ),
  ) {}

  isEnabled() {
    return this.databaseService?.isEnabled() ?? false;
  }

  isDatabaseEnabled() {
    return this.isEnabled();
  }

  findBookedPassengerQuote(order: OwnedOrderRecord) {
    return this.multiTaxiRepository.findBookedPassengerQuote(order);
  }

  /** The receipt and order must share this DatabaseService's transaction.
   * A nested order workflow then uses a savepoint on the same connection. */
  async createPassengerOrderWithReceipt(
    request: ExecuteIdempotentOptions<OwnedOrderRecord>,
  ) {
    const db = this.databaseService!;
    const receipts = new IdempotencyRepository(db);
    const key = request.idempotencyKey?.trim();
    let prepared: IdempotencyExecutionResult<OwnedOrderRecord> | undefined;
    try {
      return await db.withTransaction(async (tx) => {
        if (key) {
          // A processing row is not visible until commit. Preserve the immediate
          // in-progress response while still letting completed replays through.
          const { rows } = await tx.query<{ acquired: boolean }>(
            "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired",
            [`${request.scope}:${key}`],
          );
          if (
            !rows[0]?.acquired &&
            !(await receipts.findByKey(request.scope, key))
          ) {
            throw new ApiRequestError(
              409,
              IDEMPOTENCY_IN_PROGRESS,
              "A concurrent request with the same Idempotency-Key is currently being processed.",
              { scope: request.scope, idempotencyKey: key },
              true,
            );
          }
        }
        prepared = await executeWithIdempotency(receipts, request);
        return prepared;
      });
    } catch (error) {
      // If COMMIT succeeded but its acknowledgement was lost, only flush
      // effects for this transaction's exact order, never a different writer.
      if (key && prepared && !prepared.isReplay) {
        const stored = await receipts.findByKey(request.scope, key);
        if (
          stored?.status === "completed" &&
          (stored.responseBody as OwnedOrderRecord | null)?.orderId ===
            prepared.data.orderId
        ) {
          return prepared;
        }
      }
      throw error;
    }
  }

  async findOrderById(orderId: string): Promise<OwnedOrderRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }

    const result = await this.databaseService!.query<JsonRecordRow>(
      `
        SELECT record
        FROM ops.phase1_owned_orders
        WHERE order_id = $1
        LIMIT 1
      `,
      [orderId],
    );
    const row = result.rows[0];
    return row
      ? this.parseRecord<OwnedOrderRecord>(
          row.record,
          "ops.phase1_owned_orders",
        )
      : null;
  }

  /**
   * Looks up the order a voice-linked create collided with (SD §7.2/§7.5
   * `OwnedOrderDuplicateVoiceLinkError`: another writer already holds this
   * `voice_intent_id` or, failing that, this `call_id` -- at most one row
   * per non-null value of either, per the V0088 partial unique indexes).
   * Lets a retried confirmation recover the existing order instead of
   * failing permanently on a conflict it itself caused.
   */
  async findOrderByVoiceIntentOrCallId(
    voiceIntentId: string | null,
    callId: string | null,
    executor: OwnedMobilityQueryExecutor = this.databaseService!,
  ): Promise<OwnedOrderRecord | null> {
    if (!this.isEnabled() || (!voiceIntentId && !callId)) {
      return null;
    }
    const result = await executor.query<JsonRecordRow>(
      `
        SELECT record
        FROM ops.phase1_owned_orders
        WHERE ($1::uuid IS NOT NULL AND voice_intent_id = $1)
           OR ($2::varchar IS NOT NULL AND call_id = $2)
        ORDER BY (voice_intent_id = $1) DESC, created_at DESC
        LIMIT 1
      `,
      [voiceIntentId, callId],
    );
    const row = result.rows[0];
    return row
      ? this.parseRecord<OwnedOrderRecord>(
          row.record,
          "ops.phase1_owned_orders",
        )
      : null;
  }

  private requireReferralStorage() {
    if (!this.isEnabled())
      throw new ApiRequestError(
        503,
        "FARE_QUOTE_UNAVAILABLE",
        "Referral storage is unavailable.",
      );
  }

  async findReferralFeeAcknowledgement(
    owner: ReferralFeeOwner,
    version: string,
    executor: OwnedMobilityQueryExecutor = this.databaseService!,
  ): Promise<ReferralFeeAcknowledgement | null> {
    this.requireReferralStorage();
    const result = await executor.query<JsonRecordRow>(
      `SELECT record FROM ops.phase1_referral_passenger_fee_acknowledgements
       WHERE tenant_id=$1 AND partner_id=$2 AND partner_program_id=$3
       AND entry_slug=$4 AND drts_passenger_id=$5 AND disclosure_version=$6`,
      [
        owner.tenantId,
        owner.partnerId,
        owner.partnerProgramId,
        owner.entrySlug,
        owner.drtsPassengerId,
        version,
      ],
    );
    return result.rows[0]
      ? this.parseRecord<ReferralFeeAcknowledgement>(
          result.rows[0].record,
          "referral fee acknowledgement",
        )
      : null;
  }

  async acknowledgeReferralFees(
    owner: ReferralFeeOwner,
    version: string,
    contentHash: string,
  ) {
    this.requireReferralStorage();
    return this.withTransaction(async (tx) => {
      const clock = await tx.query<{ now: Date | string }>(
        "SELECT clock_timestamp() AS now",
      );
      const record: ReferralFeeAcknowledgement = {
        ...owner,
        disclosureVersion: version,
        contentHash,
        acknowledgedAt: new Date(clock.rows[0]!.now).toISOString(),
      };
      await tx.query(
        `INSERT INTO ops.phase1_referral_passenger_fee_acknowledgements
         (tenant_id,partner_id,partner_program_id,entry_slug,drts_passenger_id,disclosure_version,content_hash,acknowledged_at,record)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
         ON CONFLICT (tenant_id,partner_id,partner_program_id,entry_slug,drts_passenger_id,disclosure_version) DO NOTHING`,
        [
          owner.tenantId,
          owner.partnerId,
          owner.partnerProgramId,
          owner.entrySlug,
          owner.drtsPassengerId,
          version,
          contentHash,
          record.acknowledgedAt,
          JSON.stringify(record),
        ],
      );
      // Read the concurrent winner's original time, never overwrite it on retry.
      const stored = await this.findReferralFeeAcknowledgement(
        owner,
        version,
        tx,
      );
      if (!stored || stored.contentHash !== contentHash)
        throw new ApiRequestError(
          503,
          "FEE_DISCLOSURE_UNAVAILABLE",
          "Fee acknowledgement readback is unavailable.",
        );
      return stored;
    });
  }

  async insertReferralOrderFeeConfirmation(
    record: ReferralOrderFeeConfirmation,
    tx: OwnedMobilityQueryExecutor,
  ) {
    this.requireReferralStorage();
    await tx.query(
      `INSERT INTO ops.phase1_referral_order_fee_confirmations
       (order_id,quote_id,tenant_id,partner_id,partner_program_id,entry_slug,drts_passenger_id,disclosure_version,content_hash,fee_confirmed_at,record)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)`,
      [
        record.orderId,
        record.quoteId,
        record.tenantId,
        record.partnerId,
        record.partnerProgramId,
        record.entrySlug,
        record.drtsPassengerId,
        record.disclosureVersion,
        record.contentHash,
        record.feeConfirmedAt,
        JSON.stringify(record),
      ],
    );
  }

  async insertReferralFareQuoteSnapshot(
    quote: ReferralPassengerFareQuoteRecord,
  ) {
    this.requireReferralStorage();
    await this.databaseService!.query(
      `INSERT INTO ops.phase1_referral_fare_quote_snapshots
       (quote_id,tenant_id,partner_id,partner_program_id,entry_slug,drts_passenger_id,created_at,expires_at,record)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,
      [
        quote.quoteId,
        quote.tenantId,
        quote.partnerId,
        quote.partnerProgramId,
        quote.entrySlug,
        quote.drtsPassengerId,
        quote.createdAt,
        quote.expiresAt,
        JSON.stringify(quote),
      ],
    );
  }

  async findReferralFareQuoteSnapshotById(
    quoteId: string,
    executor: OwnedMobilityQueryExecutor = this.databaseService!,
  ) {
    this.requireReferralStorage();
    const result = await executor.query<JsonRecordRow>(
      "SELECT record FROM ops.phase1_referral_fare_quote_snapshots WHERE quote_id=$1",
      [quoteId],
    );
    return result.rows[0]
      ? this.parseRecord<ReferralPassengerFareQuoteRecord>(
          result.rows[0].record,
          "referral quote",
        )
      : null;
  }

  async findReferralOrderByIdempotencyKey(
    owner: Pick<
      ReferralPassengerFareQuoteRecord,
      | "tenantId"
      | "partnerId"
      | "partnerProgramId"
      | "entrySlug"
      | "drtsPassengerId"
    >,
    key: string,
    executor: OwnedMobilityQueryExecutor = this.databaseService!,
  ) {
    this.requireReferralStorage();
    const result = await executor.query<JsonRecordRow>(
      `SELECT record FROM ops.phase1_owned_orders WHERE tenant_id=$1
       AND record->>'partnerId'=$2 AND record->>'partnerProgramId'=$3
       AND record->>'partnerEntrySlug'=$4 AND record->'passenger'->>'passengerId'=$5
       AND record->'referralPassengerLifecycle'->>'bookingIdempotencyKey'=$6 LIMIT 2`,
      [
        owner.tenantId,
        owner.partnerId,
        owner.partnerProgramId,
        owner.entrySlug,
        owner.drtsPassengerId,
        key,
      ],
    );
    if (result.rows.length > 1)
      throw new ApiRequestError(
        503,
        "FARE_QUOTE_UNAVAILABLE",
        "Ambiguous committed booking intent.",
      );
    return result.rows[0]
      ? this.parseRecord<OwnedOrderRecord>(
          result.rows[0].record,
          "referral booking",
        )
      : null;
  }

  async lockReferralBookingIntent(
    ownerAndKey: string[],
    executor: OwnedMobilityQueryExecutor,
  ) {
    const hex = createHash("sha256")
      .update(JSON.stringify(ownerAndKey))
      .digest("hex")
      .slice(0, 16);
    await executor.query("SELECT pg_advisory_xact_lock($1::bigint)", [
      BigInt.asIntN(64, BigInt("0x" + hex)).toString(),
    ]);
  }

  async claimReferralFareQuoteSnapshot(
    quote: ReferralPassengerFareQuoteRecord,
    orderId: string,
    executor: OwnedMobilityQueryExecutor,
  ) {
    this.requireReferralStorage();
    await executor.query(
      "SELECT quote_id FROM ops.phase1_referral_fare_quote_snapshots WHERE quote_id=$1 FOR UPDATE",
      [quote.quoteId],
    );
    // Wall-clock time is captured AFTER the lock wait; transaction start is not expiry authority.
    const clock = await executor.query<{ now: Date | string }>(
      "SELECT clock_timestamp() AS now",
    );
    const now = new Date(clock.rows[0]!.now).toISOString();
    const result = await executor.query<JsonRecordRow>(
      `UPDATE ops.phase1_referral_fare_quote_snapshots SET consumed_by_order_id=$7::text,consumed_at=($8::text)::timestamptz,
       record=jsonb_set(jsonb_set(record,'{consumedByOrderId}',to_jsonb($7::text)),'{consumedAt}',to_jsonb($8::text))
       WHERE quote_id=$1 AND tenant_id=$2 AND partner_id=$3 AND partner_program_id=$4
       AND entry_slug=$5 AND drts_passenger_id=$6 AND consumed_by_order_id IS NULL AND expires_at>($8::text)::timestamptz
       RETURNING record`,
      [
        quote.quoteId,
        quote.tenantId,
        quote.partnerId,
        quote.partnerProgramId,
        quote.entrySlug,
        quote.drtsPassengerId,
        orderId,
        now,
      ],
    );
    if (!result.rows[0]) {
      const current = await this.findReferralFareQuoteSnapshotById(
        quote.quoteId,
        executor,
      );
      throw new ApiRequestError(
        409,
        current?.consumedByOrderId
          ? "FARE_QUOTE_ALREADY_CONSUMED"
          : "FARE_QUOTE_EXPIRED",
        "The quote can no longer be claimed.",
      );
    }
    return this.parseRecord<ReferralPassengerFareQuoteRecord>(
      result.rows[0].record,
      "claimed referral quote",
    );
  }

  async listOrdersForRead(
    orderIds?: readonly string[],
    window?: OpenOrRecentWindow | "open",
  ): Promise<OwnedOrderRecord[]> {
    if (!this.isEnabled() || orderIds?.length === 0) return [];
    const { text, values } = this.orderListQuery(orderIds, window);
    const result = await this.databaseService!.query<JsonRecordRow>(
      text,
      values,
    );
    return result.rows.map((row) => this.parseOrderRow(row));
  }

  /**
   * The orders of `listOrdersForRead` in the same sequence, one at a time. The
   * cursor keeps a single database snapshot, so together they are exactly one
   * committed list.
   *
   * The complete list is about 20 MB of JSON, more than the API container can
   * hold as rows, records and a reply at once. Small batches, and letting go
   * of each row as it is handed over, matter as much as the cursor: records
   * that live for a whole batch reach V8's old generation and left 60-100 MB
   * of garbage per reply when 200 were fetched at a time.
   */
  async *streamOrdersForRead(
    window?: OpenOrRecentWindow | "open",
  ): AsyncGenerator<OwnedOrderRecord, void, undefined> {
    if (!this.isEnabled()) return;
    const { text, values } = this.orderListQuery(undefined, window);
    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `DECLARE owned_order_list NO SCROLL CURSOR FOR ${text}`,
        values,
      );
      let rowCount: number;
      do {
        const { rows } = await client.query<JsonRecordRow>(
          `FETCH ${ORDER_LIST_BATCH_SIZE} FROM owned_order_list`,
        );
        rowCount = rows.length;
        for (let row = rows.shift(); row; row = rows.shift())
          yield this.parseOrderRow(row);
      } while (rowCount === ORDER_LIST_BATCH_SIZE);
    } finally {
      // Read only: ending the transaction closes the cursor, also when the
      // reader stops early or a read failed.
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  }

  private orderListQuery(
    orderIds?: readonly string[],
    window?: OpenOrRecentWindow | "open",
  ) {
    const predicates: string[] = [];
    const values: unknown[] = [];
    if (orderIds) {
      values.push(orderIds);
      predicates.push(`order_id = ANY($${values.length}::varchar[])`);
    }
    if (window === "open") {
      predicates.push(`status NOT IN (${CLOSED_ORDER_STATUSES_SQL})`);
    } else if (window) {
      values.push(window.createdSince.toISOString());
      predicates.push(openOrRecentOrderPredicate(`$${values.length}`));
    }
    const where =
      predicates.length > 0 ? `WHERE ${predicates.join(" AND ")}` : "";
    return {
      text: `SELECT record FROM ops.phase1_owned_orders
       ${where}
       ORDER BY created_at DESC, order_id`,
      values,
    };
  }

  private parseOrderRow(row: JsonRecordRow): OwnedOrderRecord {
    return this.parseRecord<OwnedOrderRecord>(
      row.record,
      "ops.phase1_owned_orders",
    );
  }

  async listDriverTasksForRead(orderId?: string): Promise<DriverTaskRecord[]> {
    if (!this.isEnabled()) return [];
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM ops.phase1_driver_tasks ${orderId !== undefined ? "WHERE order_id = $1" : ""} ORDER BY created_at DESC, task_id`,
      orderId !== undefined ? [orderId] : [],
    );
    return result.rows.map((row) =>
      this.parseRecord<DriverTaskRecord>(row.record, "ops.phase1_driver_tasks"),
    );
  }

  async findDriverTaskForRead(
    taskId: string,
  ): Promise<DriverTaskRecord | null> {
    if (!this.isEnabled()) return null;
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM ops.phase1_driver_tasks WHERE task_id = $1 LIMIT 1`,
      [taskId],
    );
    return result.rows[0]
      ? this.parseRecord<DriverTaskRecord>(
          result.rows[0].record,
          "ops.phase1_driver_tasks",
        )
      : null;
  }

  /** Plain MVCC read; unlike lockDispatchAssignmentForUpdate it takes no row lock. */
  async findDispatchAssignmentForRead(
    assignmentId: string,
  ): Promise<DispatchAssignmentRecord | null> {
    if (!this.isEnabled()) return null;
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM ops.phase1_dispatch_assignments WHERE assignment_id = $1 LIMIT 1`,
      [assignmentId],
    );
    return result.rows[0]
      ? this.parseRecord<DispatchAssignmentRecord>(
          result.rows[0].record,
          "ops.phase1_dispatch_assignments",
        )
      : null;
  }

  /** Pending dispatch work as of one database snapshot. Another instance
   * may have created the job or the offer since this service started. */
  async listDispatchSweepCandidates() {
    const dispatchJobs: DispatchJobRecord[] = [];
    const dispatchAssignments: DispatchAssignmentRecord[] = [];
    const orders: OwnedOrderRecord[] = [];
    if (this.isEnabled()) {
      const { rows } = await this.databaseService!.query<
        JsonRecordRow & { kind: "job" | "assignment" | "hold" }
      >(
        `SELECT 'job' AS kind, record FROM ops.phase1_dispatch_jobs
           WHERE status = 'matching'
         UNION ALL
         SELECT 'assignment', record FROM ops.phase1_dispatch_assignments
           WHERE status = 'assigned'
         UNION ALL
         SELECT 'hold', record FROM ops.phase1_owned_orders
           WHERE status = 'redispatch_required'
             AND record->>'dispatchSemantics' = 'reservation'`,
      );
      for (const { kind, record } of rows) {
        if (kind === "job") {
          dispatchJobs.push(
            this.parseRecord<DispatchJobRecord>(
              record,
              "ops.phase1_dispatch_jobs",
            ),
          );
        } else if (kind === "assignment") {
          dispatchAssignments.push(
            this.parseRecord<DispatchAssignmentRecord>(
              record,
              "ops.phase1_dispatch_assignments",
            ),
          );
        } else {
          orders.push(
            this.parseRecord<OwnedOrderRecord>(
              record,
              "ops.phase1_owned_orders",
            ),
          );
        }
      }
    }
    return { dispatchJobs, dispatchAssignments, orders };
  }

  async listDispatchJobsForRead(
    window?: OpenOrRecentWindow,
    orderId?: string,
    pendingForClosed?: readonly DispatchJobRecord["status"][],
  ): Promise<DispatchJobRecord[]> {
    if (!this.isEnabled()) return [];
    // Keep every job (in the same order) for an open order. A recent
    // terminal order can still have a job counted in queue depth and ETA.
    if (orderId === undefined && window && pendingForClosed) {
      const result = await this.databaseService!.query<JsonRecordRow>(
        `SELECT j.record FROM ops.phase1_dispatch_jobs j
         JOIN ops.phase1_owned_orders o ON o.order_id = j.order_id
         WHERE o.status NOT IN (${CLOSED_ORDER_STATUSES_SQL})
            OR (o.created_at >= $1::timestamptz AND j.status = ANY($2::varchar[]))
         ORDER BY j.created_at DESC, j.dispatch_job_id`,
        [window.createdSince.toISOString(), pendingForClosed],
      );
      return result.rows.map((row) =>
        this.parseRecord<DispatchJobRecord>(
          row.record,
          "ops.phase1_dispatch_jobs",
        ),
      );
    }
    // A job is in the window when its order is, so the dispatch board never
    // shows an order without its jobs or a job without its order.
    const where =
      orderId !== undefined
        ? "WHERE order_id = $1"
        : window
          ? `WHERE order_id IN (
           SELECT order_id FROM ops.phase1_owned_orders
           WHERE ${openOrRecentOrderPredicate("$1")}
         )`
          : "";
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM ops.phase1_dispatch_jobs
       ${where}
       ORDER BY created_at DESC, dispatch_job_id`,
      orderId !== undefined
        ? [orderId]
        : window
          ? [window.createdSince.toISOString()]
          : [],
    );
    return result.rows.map((row) =>
      this.parseRecord<DispatchJobRecord>(
        row.record,
        "ops.phase1_dispatch_jobs",
      ),
    );
  }

  /** One statement / MVCC snapshot, scoped to one aggregate. Native mutation
   * transactions still acquire their original row/resource locks afterwards. */
  async loadOrderActionContext(
    key: { orderId: string } | { taskId: string } | { dispatchJobId: string },
  ): Promise<OwnedOrderActionContext | null> {
    if (!this.isEnabled()) return null;
    const [predicate, value] =
      "orderId" in key
        ? ["o.order_id = $1", key.orderId]
        : "taskId" in key
          ? [
              "o.order_id = (SELECT order_id FROM ops.phase1_driver_tasks WHERE task_id = $1)",
              key.taskId,
            ]
          : [
              "o.order_id = (SELECT order_id FROM ops.phase1_dispatch_jobs WHERE dispatch_job_id = $1)",
              key.dispatchJobId,
            ];
    const result = await this.databaseService!.query<JsonRecordRow>(
      `
      SELECT jsonb_build_object(
        'orders', jsonb_build_array(o.record),
        'dispatchJobs', (SELECT coalesce(jsonb_agg(record ORDER BY updated_at DESC, created_at DESC), '[]'::jsonb) FROM ops.phase1_dispatch_jobs WHERE order_id = o.order_id),
        'dispatchAttempts', (SELECT coalesce(jsonb_agg(record ORDER BY sequence DESC, created_at DESC), '[]'::jsonb) FROM ops.phase1_dispatch_attempts WHERE order_id = o.order_id),
        'dispatchAssignments', (SELECT coalesce(jsonb_agg(record ORDER BY updated_at DESC, created_at DESC), '[]'::jsonb) FROM ops.phase1_dispatch_assignments WHERE order_id = o.order_id),
        'driverTasks', (SELECT coalesce(jsonb_agg(record ORDER BY updated_at DESC, created_at DESC), '[]'::jsonb) FROM ops.phase1_driver_tasks WHERE order_id = o.order_id),
        'dispatchTraceLogs', (SELECT coalesce(jsonb_agg(record ORDER BY created_at DESC), '[]'::jsonb) FROM ops.phase1_dispatch_trace_logs WHERE order_id = o.order_id),
        'passengerDisclosureSnapshots', (SELECT coalesce(jsonb_agg(record ORDER BY assignment_version DESC, created_at DESC), '[]'::jsonb) FROM ops.passenger_dispatch_disclosure_snapshots WHERE order_id = o.order_id)
      ) AS record FROM ops.phase1_owned_orders o WHERE ${predicate} LIMIT 1`,
      [value],
    );
    return result.rows[0]
      ? this.parseRecord<OwnedOrderActionContext>(
          result.rows[0].record,
          "owned_order_action_context",
        )
      : null;
  }

  async findCurrentPassengerAssignmentDisclosure(orderId: string) {
    if (!this.isEnabled()) return null;
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM ops.passenger_dispatch_disclosure_snapshots
       WHERE order_id = $1 AND superseded_at IS NULL
       ORDER BY assignment_version DESC, created_at DESC LIMIT 1`,
      [orderId],
    );
    return result.rows[0]
      ? this.parseRecord<PassengerDispatchDisclosureSnapshot>(
          result.rows[0].record,
          "ops.passenger_dispatch_disclosure_snapshots",
        )
      : null;
  }

  async findOrderByBookingId(
    bookingId: string,
    tenantId: string,
  ): Promise<OwnedOrderRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }

    const result = await this.databaseService!.query<JsonRecordRow>(
      `
        SELECT record
        FROM ops.phase1_owned_orders
        WHERE booking_id = $1
          AND tenant_id = $2
        ORDER BY updated_at DESC
        LIMIT 1
      `,
      [bookingId, tenantId],
    );
    const row = result.rows[0];
    return row
      ? this.parseRecord<OwnedOrderRecord>(
          row.record,
          "ops.phase1_owned_orders",
        )
      : null;
  }

  async queryTenantBookings(
    tenantId: string,
    query: TenantBookingListQuery,
    partnerScope?: PartnerBookingListScope,
  ): Promise<{ items: OwnedOrderRecord[]; total: number }> {
    if (!this.isEnabled()) {
      return { items: [], total: 0 };
    }

    const conditions: string[] = ["tenant_id = $1", "booking_id IS NOT NULL"];
    const values: unknown[] = [tenantId];
    let paramIndex = 2;

    // Apply the existing single-GET relation before both COUNT and LIMIT.
    // Legacy bookings without passengerId retain their existing entry access.
    if (partnerScope) {
      for (const [field, value] of [
        ["partnerId", partnerScope.partnerId],
        ["partnerProgramId", partnerScope.partnerProgramId],
      ] as const) {
        conditions.push(
          "NULLIF(record->>'" +
            field +
            "', '') IS NOT DISTINCT FROM $" +
            paramIndex,
        );
        values.push(value);
        paramIndex += 1;
      }
      conditions.push("record->>'partnerEntrySlug' = $" + paramIndex);
      values.push(partnerScope.partnerEntrySlug);
      paramIndex += 1;
      if (partnerScope.comparePassenger && partnerScope.passengerId) {
        conditions.push(
          "(NULLIF(record->'passenger'->>'passengerId', '') IS NULL OR record->'passenger'->>'passengerId' = $" +
            paramIndex +
            ")",
        );
        values.push(partnerScope.passengerId);
        paramIndex += 1;
      }
    }

    // Optional exact passengerId
    if (query.passengerId?.trim()) {
      conditions.push(`record->'passenger'->>'passengerId' = $${paramIndex}`);
      values.push(query.passengerId.trim());
      paramIndex += 1;
    }

    // Passenger / query search text with escaped SQL wildcards
    const queryText = (query.passenger ?? query.q)?.trim();
    if (queryText) {
      const escaped = queryText.replace(/([%_\\])/g, "\\$1");
      const pattern = `%${escaped}%`;
      conditions.push(`(
        record->'passenger'->>'name' ILIKE $${paramIndex} ESCAPE '\\'
        OR record->'passenger'->>'phone' ILIKE $${paramIndex} ESCAPE '\\'
        OR record->'passenger'->>'mobile' ILIKE $${paramIndex} ESCAPE '\\'
        OR record->'passenger'->>'email' ILIKE $${paramIndex} ESCAPE '\\'
        OR record->'passenger'->>'passengerId' ILIKE $${paramIndex} ESCAPE '\\'
        OR booking_id ILIKE $${paramIndex} ESCAPE '\\'
        OR order_id ILIKE $${paramIndex} ESCAPE '\\'
        OR record->>'costCenter' ILIKE $${paramIndex} ESCAPE '\\'
      )`);
      values.push(pattern);
      paramIndex += 1;
    }

    // Booking status filter (active, completed, cancelled)
    const rawBookingStatus = query.bookingStatus ?? query.status;
    if (rawBookingStatus) {
      const statuses = (
        Array.isArray(rawBookingStatus)
          ? rawBookingStatus
          : String(rawBookingStatus).split(",")
      )
        .map((s) => String(s).trim())
        .filter(Boolean);

      const bookingStatusClauses: string[] = [];
      for (const s of statuses) {
        if (s === "cancelled") {
          bookingStatusClauses.push("status = 'cancelled'");
        } else if (s === "completed") {
          bookingStatusClauses.push("status = 'completed'");
        } else if (s === "active") {
          bookingStatusClauses.push("status NOT IN ('cancelled', 'completed')");
        }
      }
      if (bookingStatusClauses.length > 0) {
        conditions.push(`(${bookingStatusClauses.join(" OR ")})`);
      }
    }

    // Fulfillment / order status filter
    const rawFulfillmentStatus = query.fulfillmentStatus ?? query.orderStatus;
    if (rawFulfillmentStatus) {
      const fulfillmentStatuses = (
        Array.isArray(rawFulfillmentStatus)
          ? rawFulfillmentStatus
          : String(rawFulfillmentStatus).split(",")
      )
        .map((s) => String(s).trim())
        .filter(Boolean);
      if (fulfillmentStatuses.length > 0) {
        conditions.push(`status = ANY($${paramIndex})`);
        values.push(fulfillmentStatuses);
        paramIndex += 1;
      }
    }

    // Subtype / serviceBucket
    if (query.subtype?.trim() && query.subtype !== "all") {
      conditions.push(`record->>'businessDispatchSubtype' = $${paramIndex}`);
      values.push(query.subtype.trim());
      paramIndex += 1;
    }
    if (query.serviceBucket?.trim() && query.serviceBucket !== "all") {
      conditions.push(`record->>'serviceBucket' = $${paramIndex}`);
      values.push(query.serviceBucket.trim());
      paramIndex += 1;
    }

    // Date field and bounds
    const dateField =
      query.dateField === "createdAt" ? "createdAt" : "reservationStart";
    const dateColExpr =
      dateField === "createdAt"
        ? "created_at"
        : "NULLIF(record->>'reservationWindowStart', '')::timestamptz";

    if (query.dateFrom?.trim()) {
      conditions.push(`${dateColExpr} >= $${paramIndex}::timestamptz`);
      values.push(query.dateFrom.trim());
      paramIndex += 1;
    }
    if (query.dateTo?.trim()) {
      conditions.push(`${dateColExpr} < $${paramIndex}::timestamptz`);
      values.push(query.dateTo.trim());
      paramIndex += 1;
    }

    const whereClause = conditions.join(" AND ");

    // 1. Authoritative filtered total count
    const countSql = `
      SELECT COUNT(*)::int AS total
      FROM ops.phase1_owned_orders
      WHERE ${whereClause}
    `;
    const countResult = await this.databaseService!.query<{ total: number }>(
      countSql,
      values,
    );
    const total = Number(countResult.rows[0]?.total ?? 0);

    // 2. Pagination calculation
    const pageNum = Math.max(1, Number(query.page ?? 1) || 1);
    const pageSizeNum = Math.max(
      1,
      Math.min(100, Number(query.pageSize ?? 20) || 20),
    );
    const offset = (pageNum - 1) * pageSizeNum;

    if (total === 0 || offset >= total) {
      return { items: [], total };
    }

    // 3. Stable sort: selected date DESC NULLS LAST, bookingId ASC
    const dataValues = [...values, pageSizeNum, offset];
    const dataSql = `
      SELECT record
      FROM ops.phase1_owned_orders
      WHERE ${whereClause}
      ORDER BY ${dateColExpr} DESC NULLS LAST, booking_id ASC
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
    `;

    const dataResult = await this.databaseService!.query<JsonRecordRow>(
      dataSql,
      dataValues,
    );

    const items: OwnedOrderRecord[] = [];
    for (const row of dataResult.rows) {
      const parsed = this.parseRecord<OwnedOrderRecord>(
        row.record,
        "ops.phase1_owned_orders",
      );
      if (parsed) {
        items.push(parsed);
      }
    }

    return { items, total };
  }

  async findActiveOrderByPassengerPhone(
    phone: string,
    activeStatuses: readonly string[] = [
      "created",
      "recording_pending",
      "ready_for_dispatch",
      "preassigned",
      "assigned",
      "driver_accepted",
      "enroute_pickup",
      "arrived_pickup",
      "on_trip",
      "proof_pending",
      "redispatch_required",
      "delayed_queue",
      "exception_hold",
    ],
  ): Promise<OwnedOrderRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }

    const result = await this.databaseService!.query<JsonRecordRow>(
      `
        SELECT record
        FROM ops.phase1_owned_orders
        WHERE status = ANY($1)
          AND (
            record->'passenger'->>'phone' = $2
            OR record->'passenger'->>'mobile' = $2
            OR record->'bookingRequirements'->'passengerContact'->>'phone' = $2
          )
        ORDER BY updated_at DESC, created_at DESC
        LIMIT 1
      `,
      [activeStatuses, phone],
    );
    const row = result.rows[0];
    return row
      ? this.parseRecord<OwnedOrderRecord>(
          row.record,
          "ops.phase1_owned_orders",
        )
      : null;
  }

  /**
   * Lists bounded historical orders for a verified caller phone scoped to the
   * voice session's brand, optional operating unit, resource scope, and tenant.
   * Joins `voice.resource_scope` so voice orders created without an explicit
   * top-level `brandId` in JSON still resolve their authoritative brand.
   */
  async listHistoricalOrdersWithScopeByContactPhone(
    params: HistoricalOrdersByContactPhoneQuery,
    executor?: OwnedMobilityQueryExecutor,
  ): Promise<HistoricalOrderWithScopeMeta[]> {
    const db =
      executor ?? (this.isEnabled() ? this.databaseService : undefined);
    if (!db) {
      return [];
    }

    const brandId = params.brandId.trim();
    if (!brandId) {
      return [];
    }
    const phoneVariants = buildPhoneMatchVariants(params.phone);
    if (phoneVariants.length === 0) {
      return [];
    }
    const tenantId = params.tenantId?.trim() || null;
    const operatingUnitId = params.operatingUnitId?.trim() || null;
    const resourceScopeId = params.resourceScopeId?.trim() || null;
    const createdSince =
      params.createdSince ??
      new Date(
        Date.now() - DEFAULT_HISTORICAL_ORDER_LOOKBACK_DAYS * 86_400_000,
      );
    const limit = Math.max(
      1,
      Math.min(
        MAX_HISTORICAL_ORDER_LIMIT,
        Math.trunc(params.limit ?? DEFAULT_HISTORICAL_ORDER_LIMIT),
      ),
    );

    const values: unknown[] = [
      createdSince.toISOString(),
      phoneVariants,
      tenantId,
      brandId,
      operatingUnitId,
      resourceScopeId,
    ];
    let statusesClause = "";
    if (params.statuses && params.statuses.length > 0) {
      values.push([...params.statuses]);
      statusesClause = `AND o.status = ANY($${values.length}::text[])`;
    }
    values.push(limit);
    const limitParamIndex = values.length;

    const result = await db.query<
      JsonRecordRow & {
        resolved_scope_id: string | null;
        resolved_scope_brand_id: string | null;
        resolved_scope_operating_unit_id: string | null;
      }
    >(
      `
        SELECT
          o.record,
          rs.scope_id::text AS resolved_scope_id,
          rs.brand_id AS resolved_scope_brand_id,
          rs.operating_unit_id AS resolved_scope_operating_unit_id
        FROM ops.phase1_owned_orders o
        LEFT JOIN voice.resource_scope rs
          ON rs.scope_id::text = COALESCE(
            NULLIF(btrim(o.record->>'resourceScopeId'), ''),
            NULLIF(btrim(o.record->'bookingQualification'->>'resourceScopeId'), '')
          )
        WHERE o.created_at >= $1::timestamptz
          AND (
            regexp_replace(COALESCE(o.record->'passenger'->>'phone', ''), '[[:space:]().-]+', '', 'g') = ANY($2::text[])
            OR regexp_replace(COALESCE(o.record->'passenger'->>'mobile', ''), '[[:space:]().-]+', '', 'g') = ANY($2::text[])
            OR regexp_replace(COALESCE(o.record->'bookingRequirements'->'passengerContact'->>'phone', ''), '[[:space:]().-]+', '', 'g') = ANY($2::text[])
            OR regexp_replace(COALESCE(o.record->'bookingRequirements'->'bookerContact'->>'phone', ''), '[[:space:]().-]+', '', 'g') = ANY($2::text[])
          )
          AND NULLIF(btrim(o.record->>'tenantId'), '') IS NOT DISTINCT FROM $3::text
          AND (
            NULLIF(btrim(o.record->>'brandId'), '') IS NULL
            OR NULLIF(btrim(o.record->>'brandId'), '') = $4::text
          )
          AND (
            rs.brand_id IS NULL
            OR rs.brand_id = $4::text
          )
          AND (
            NULLIF(btrim(o.record->>'operatingUnitId'), '') IS NULL
            OR NULLIF(btrim(o.record->>'operatingUnitId'), '') IS NOT DISTINCT FROM $5::text
          )
          AND (
            (
              COALESCE(
                NULLIF(btrim(o.record->>'resourceScopeId'), ''),
                NULLIF(btrim(o.record->'bookingQualification'->>'resourceScopeId'), '')
              ) IS NOT NULL
              AND $6::text IS NOT NULL
              AND COALESCE(
                NULLIF(btrim(o.record->>'resourceScopeId'), ''),
                NULLIF(btrim(o.record->'bookingQualification'->>'resourceScopeId'), '')
              ) = $6::text
              AND rs.scope_id IS NOT NULL
              AND rs.status = 'active'
              AND rs.brand_id = $4::text
              AND rs.operating_unit_id IS NOT DISTINCT FROM $5::text
            )
            OR (
              COALESCE(
                NULLIF(btrim(o.record->>'resourceScopeId'), ''),
                NULLIF(btrim(o.record->'bookingQualification'->>'resourceScopeId'), '')
              ) IS NULL
              AND NULLIF(btrim(o.record->>'brandId'), '') = $4::text
              AND NULLIF(btrim(o.record->>'operatingUnitId'), '') IS NOT DISTINCT FROM $5::text
            )
          )
          ${statusesClause}
        ORDER BY o.updated_at DESC, o.created_at DESC, o.order_id DESC
        LIMIT $${limitParamIndex}
      `,
      values,
    );

    return result.rows.map((row) => ({
      order: this.parseRecord<OwnedOrderRecord>(
        row.record,
        "ops.phase1_owned_orders",
      ),
      resolvedScopeId: row.resolved_scope_id ?? null,
      resolvedScopeBrandId: row.resolved_scope_brand_id ?? null,
      resolvedScopeOperatingUnitId:
        row.resolved_scope_operating_unit_id ?? null,
    }));
  }

  async listHistoricalOrdersByContactPhone(
    params: HistoricalOrdersByContactPhoneQuery,
    executor?: OwnedMobilityQueryExecutor,
  ): Promise<OwnedOrderRecord[]> {
    const rows = await this.listHistoricalOrdersWithScopeByContactPhone(
      params,
      executor,
    );
    return rows.map((row) => row.order);
  }

  async loadState(): Promise<OwnedMobilityState> {
    if (!this.isEnabled()) {
      return {
        orders: [],
        dispatchJobs: [],
        dispatchAttempts: [],
        dispatchAssignments: [],
        driverTasks: [],
        dispatchTraceLogs: [],
        passengerDisclosureSnapshots: [],
        consumerNotificationOutbox: [],
      };
    }

    const [
      ordersResult,
      dispatchJobsResult,
      dispatchAttemptsResult,
      dispatchAssignmentsResult,
      driverTasksResult,
      dispatchTraceLogsResult,
      passengerDisclosureSnapshotsResult,
      consumerNotificationOutboxResult,
    ] = await Promise.all([
      this.databaseService!.query<JsonRecordRow>(
        `
          SELECT record
          FROM ops.phase1_owned_orders
          ORDER BY updated_at DESC, created_at DESC
        `,
      ),
      this.databaseService!.query<JsonRecordRow>(
        `
          SELECT record
          FROM ops.phase1_dispatch_jobs
          ORDER BY updated_at DESC, created_at DESC
        `,
      ),
      this.databaseService!.query<JsonRecordRow>(
        `
          SELECT record
          FROM ops.phase1_dispatch_attempts
          ORDER BY sequence DESC, created_at DESC
        `,
      ),
      this.databaseService!.query<JsonRecordRow>(
        `
          SELECT record
          FROM ops.phase1_dispatch_assignments
          ORDER BY updated_at DESC, created_at DESC
        `,
      ),
      this.databaseService!.query<JsonRecordRow>(
        `
          SELECT record
          FROM ops.phase1_driver_tasks
          ORDER BY updated_at DESC, created_at DESC
        `,
      ),
      this.databaseService!.query<JsonRecordRow>(
        `
          SELECT record
          FROM ops.phase1_dispatch_trace_logs
          ORDER BY created_at DESC
        `,
      ),
      this.databaseService!.query<JsonRecordRow>(
        `
          SELECT record
          FROM ops.passenger_dispatch_disclosure_snapshots
          ORDER BY assignment_version DESC, created_at DESC
        `,
      ),
      this.databaseService!.query<JsonRecordRow>(
        `
          SELECT jsonb_build_object(
            'outboxId', outbox_id,
            'orderId', order_id,
            'passengerSubjectRef', passenger_subject_ref,
            'eventType', event_type,
            'assignmentVersion', assignment_version,
            'payload', payload,
            'status', status,
            'attemptCount', attempt_count,
            'nextAttemptAt', next_attempt_at,
            'createdAt', created_at,
            'deliveredAt', delivered_at
          ) AS record
          FROM ops.consumer_notification_outbox
          ORDER BY created_at DESC
        `,
      ),
    ]);

    return {
      orders: ordersResult.rows.map((row) =>
        this.parseRecord<OwnedOrderRecord>(
          row.record,
          "ops.phase1_owned_orders",
        ),
      ),
      dispatchJobs: dispatchJobsResult.rows.map((row) =>
        this.parseRecord<DispatchJobRecord>(
          row.record,
          "ops.phase1_dispatch_jobs",
        ),
      ),
      dispatchAttempts: dispatchAttemptsResult.rows.map((row) =>
        this.parseRecord<DispatchAttemptRecord>(
          row.record,
          "ops.phase1_dispatch_attempts",
        ),
      ),
      dispatchAssignments: dispatchAssignmentsResult.rows.map((row) =>
        this.parseRecord<DispatchAssignmentRecord>(
          row.record,
          "ops.phase1_dispatch_assignments",
        ),
      ),
      driverTasks: driverTasksResult.rows.map((row) =>
        this.parseRecord<DriverTaskRecord>(
          row.record,
          "ops.phase1_driver_tasks",
        ),
      ),
      dispatchTraceLogs: dispatchTraceLogsResult.rows.map((row) =>
        this.parseRecord<DispatchTraceLogRecord>(
          row.record,
          "ops.phase1_dispatch_trace_logs",
        ),
      ),
      passengerDisclosureSnapshots: passengerDisclosureSnapshotsResult.rows.map(
        (row) =>
          this.parseRecord<PassengerDispatchDisclosureSnapshot>(
            row.record,
            "ops.passenger_dispatch_disclosure_snapshots",
          ),
      ),
      consumerNotificationOutbox: consumerNotificationOutboxResult.rows.map(
        (row) =>
          this.parseRecord<ConsumerNotificationOutboxRecord>(
            row.record,
            "ops.consumer_notification_outbox",
          ),
      ),
    };
  }

  async persistChanges(changes: PersistOwnedMobilityChanges) {
    if (!this.isEnabled()) {
      return;
    }

    if (changes.consumerNotificationOutbox?.length) {
      await this.withTransaction((executor) =>
        this.persistChangesWithExecutor(executor, changes),
      );
    } else {
      await this.persistChangesWithExecutor(this.databaseService!, changes);
    }
  }

  /**
   * `executor` lets a caller that already holds an open transaction (e.g.
   * the voice confirmation flow's `voice.session FOR UPDATE` lock in
   * VOICE-R03-CONFIRM-TX-DISPATCH-20261210) run this unit of work on that
   * same connection via `SAVEPOINT` instead of opening a second connection.
   * A second connection would have to wait on locks the first one already
   * holds -- the self-deadlock this task fixes -- and the two writes would
   * commit independently instead of atomically. Only this call's own
   * savepoint is rolled back on failure; the caller's outer transaction
   * keeps running and decides for itself whether to commit or roll back.
   */
  async withTransaction<T>(
    work: (executor: PoolClient) => Promise<T>,
    executor?: OwnedMobilityQueryExecutor,
  ): Promise<T> {
    if (executor) {
      const savepointName = `sp_voice_${randomUUID().replace(/-/g, "")}`;
      await executor.query(`SAVEPOINT ${savepointName}`);
      try {
        const result = await work(executor as PoolClient);
        await executor.query(`RELEASE SAVEPOINT ${savepointName}`);
        return result;
      } catch (error) {
        await executor.query(`ROLLBACK TO SAVEPOINT ${savepointName}`);
        await executor.query(`RELEASE SAVEPOINT ${savepointName}`);
        throw error;
      }
    }

    if (!this.isEnabled()) {
      throw new Error("DATABASE_URL is not configured");
    }

    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      // SD §7.1/§7.5: "transaction 內無網路或長運算...DB transaction 設
      // lock／statement deadline". Every owned-mobility transaction only ever
      // does row locks and short reads/writes against Postgres itself, so a
      // stuck lock or a runaway statement is always a bug, never expected
      // load -- fail fast instead of holding row locks indefinitely.
      await client.query("SET LOCAL lock_timeout = '3s'");
      await client.query("SET LOCAL statement_timeout = '8s'");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        this.logger.warn(
          `Owned-mobility transaction rollback failed: ${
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

  /** A failed notification setup must not abort the enclosing booking.
   * Roll back both route and sequence together before allowing it to commit.
   * A lost connection/failed savepoint recovery remains a booking DB failure.
   */
  async writeOrderPartnerNotificationRoute(
    route: OrderPartnerNotificationRoute,
    tx?: OwnedMobilityQueryExecutor,
  ): Promise<OrderPartnerNotificationRoute | null> {
    if (!this.isEnabled()) return null;
    if (!tx) {
      try {
        return await this.withTransaction((executor) =>
          this.writeOrderPartnerNotificationRoute(route, executor),
        );
      } catch (error) {
        this.reportPersistenceFailure(
          error,
          "write order partner notification route",
        );
        return null;
      }
    }
    await tx.query("SAVEPOINT partner_notification_route");
    try {
      const stored = await persistOrderPartnerNotificationRoute(tx, route);
      await tx.query("RELEASE SAVEPOINT partner_notification_route");
      return stored;
    } catch (error) {
      await tx.query("ROLLBACK TO SAVEPOINT partner_notification_route");
      await tx.query("RELEASE SAVEPOINT partner_notification_route");
      this.reportPersistenceFailure(
        error,
        "write order partner notification route",
      );
      return null;
    }
  }

  async persistOrderWorkflow(
    executor: OwnedMobilityQueryExecutor,
    changes: PersistOwnedMobilityChanges,
  ) {
    await this.persistChangesWithExecutor(executor, changes);
  }

  /** The original queue is a trace-log stream. Serialize only one queue
   * context, then read its committed events inside that same transaction. */
  async withQueueCommand<T>(
    context: { siteId: string; runtimeProfileCode: string; queueMode: string },
    work: (executor: OwnedMobilityQueryExecutor) => Promise<T>,
  ): Promise<T> {
    return this.withTransaction(async (executor) => {
      await executor.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [
          JSON.stringify([
            "dispatch-queue",
            context.siteId,
            context.runtimeProfileCode,
            context.queueMode,
          ]),
        ],
      );
      return work(executor);
    });
  }

  async loadQueueTraceLogs(
    executor: OwnedMobilityQueryExecutor = this.databaseService!,
    siteId?: string,
  ): Promise<DispatchTraceLogRecord[]> {
    if (!this.isEnabled()) return [];
    const result = await executor.query<JsonRecordRow>(
      `SELECT record FROM ops.phase1_dispatch_trace_logs
       WHERE event_type IN ('queue.entry.created', 'queue.entry.closed')
       ${siteId === undefined ? "" : "AND record->'details'->>'siteId' = $1"}
       ORDER BY created_at, trace_id`,
      siteId === undefined ? [] : [siteId],
    );
    return result.rows.map((row) =>
      this.parseRecord<DispatchTraceLogRecord>(
        row.record,
        "ops.phase1_dispatch_trace_logs",
      ),
    );
  }

  /**
   * Locks and returns the current authoritative row for CAS-protected order
   * mutations (SD §7.1 fixed lock order: "...→ order" is the last lock taken
   * before commit). Must be called inside a transaction opened by
   * `withTransaction`; the `FOR UPDATE` lock is held until that transaction
   * commits or rolls back.
   */
  async findOrderForUpdate(
    executor: OwnedMobilityQueryExecutor,
    orderId: string,
  ): Promise<{ order: OwnedOrderRecord; aggregateVersion: number } | null> {
    const result = await executor.query<
      JsonRecordRow & { aggregate_version: number }
    >(
      `
        SELECT record, aggregate_version
        FROM ops.phase1_owned_orders
        WHERE order_id = $1
        LIMIT 1
        FOR UPDATE
      `,
      [orderId],
    );
    const row = result.rows[0];
    if (!row) {
      return null;
    }
    const order = this.parseRecord<OwnedOrderRecord>(
      row.record,
      "ops.phase1_owned_orders",
    );
    return {
      order: { ...order, aggregateVersion: row.aggregate_version },
      aggregateVersion: row.aggregate_version,
    };
  }

  /**
   * SD §7.6: obtain the shared driver+vehicle capacity reservation for one
   * dispatch assignment, in the same transaction as the assignment insert it
   * protects. Reserves driver before vehicle -- a fixed lock order
   * (independent of the actual resource IDs) so two transactions competing
   * over the same driver/vehicle pair never wait on each other in opposite
   * orders. The unique partial index on `ops.dispatch_resource_reservations
   * (resource_type, resource_id) WHERE status IN ('held','occupied')` is
   * what actually arbitrates "at most one of two competing orders/revisions
   * succeeds": a losing insert throws
   * `DispatchResourceReservationConflictError` and the caller is expected to
   * let that propagate so its own transaction rolls back.
   *
   * Must be called with the same `PoolClient` the assignment row is
   * persisted through in the same `withTransaction` block, not the bare
   * `databaseService` pool.
   */
  async reserveDispatchResources(
    executor: OwnedMobilityQueryExecutor,
    params: {
      orderId: string;
      assignmentId: string;
      driverId: string;
      vehicleId: string;
      expiresAt: string | null;
    },
  ): Promise<DispatchResourceReservationRecord[]> {
    const reservationGroupId = randomUUID();
    const resources: Array<{
      resourceType: DispatchResourceType;
      resourceId: string;
    }> = [
      { resourceType: "driver", resourceId: params.driverId },
      { resourceType: "vehicle", resourceId: params.vehicleId },
    ];

    const reserved: DispatchResourceReservationRecord[] = [];
    for (const resource of resources) {
      try {
        const result = await executor.query<{
          reservation_id: string;
          resource_type: DispatchResourceType;
          resource_id: string;
          order_id: string;
          assignment_id: string | null;
          reservation_group_id: string;
          status: DispatchResourceReservationStatus;
          expires_at: Date | string | null;
          version: number;
          created_at: Date | string;
          updated_at: Date | string;
        }>(
          `
            INSERT INTO ops.dispatch_resource_reservations (
              resource_type, resource_id, order_id, assignment_id,
              reservation_group_id, status, expires_at
            ) VALUES ($1, $2, $3, $4, $5, 'held', $6)
            RETURNING
              reservation_id, resource_type, resource_id, order_id,
              assignment_id, reservation_group_id, status, expires_at,
              version, created_at, updated_at
          `,
          [
            resource.resourceType,
            resource.resourceId,
            params.orderId,
            params.assignmentId,
            reservationGroupId,
            params.expiresAt,
          ],
        );
        const row = result.rows[0];
        if (!row) {
          throw new Error(
            `INSERT ... RETURNING for ${resource.resourceType} ${resource.resourceId} unexpectedly returned no row`,
          );
        }
        reserved.push({
          reservationId: row.reservation_id,
          resourceType: row.resource_type,
          resourceId: row.resource_id,
          orderId: row.order_id,
          assignmentId: row.assignment_id,
          reservationGroupId: row.reservation_group_id,
          status: row.status,
          expiresAt: row.expires_at
            ? new Date(row.expires_at).toISOString()
            : null,
          version: row.version,
          createdAt: new Date(row.created_at).toISOString(),
          updatedAt: new Date(row.updated_at).toISOString(),
        });
      } catch (error) {
        const pgCode = (error as { code?: string })?.code;
        if (pgCode === "23505" || pgCode === "55P03" || pgCode === "40P01") {
          throw new DispatchResourceReservationConflictError(
            resource.resourceType,
            resource.resourceId,
          );
        }
        throw error;
      }
    }
    return reserved;
  }

  /**
   * SD §7.6: releasing a reservation must be fenced to the specific
   * assignment whose offer actually ended (valid reject/cancel/complete/
   * timeout, or the atomic close of an old assignment during reassign) --
   * never "whatever is currently held for this resource". Every dispatch
   * assignment gets its own reservation rows via `reserveDispatchResources`,
   * so scoping the UPDATE to `assignment_id` makes a stale release (e.g. a
   * late timer for an assignment a reassign already superseded) a safe
   * no-op instead of releasing a newer assignment's occupation of the same
   * driver/vehicle. Defaults to the bare pool for callers outside an
   * existing transaction. Live assignments must be closed using the same
   * transaction's `PoolClient`: V0091 rejects a standalone release while
   * the assignment is still active. All service terminal transitions pass
   * their transaction here.
   */
  async releaseDispatchResourceReservations(
    assignmentId: string,
    executor: OwnedMobilityQueryExecutor = this.databaseService!,
  ): Promise<number> {
    const result = await executor.query(
      `
        UPDATE ops.dispatch_resource_reservations
        SET status = 'released', version = version + 1
        WHERE assignment_id = $1
          AND status IN ('held', 'occupied')
      `,
      [assignmentId],
    );
    return result.rowCount ?? 0;
  }

  /**
   * SD §7.6: "accepted 轉 occupied" -- once the driver actually accepts the
   * offer, the reservation stops being a soft hold and becomes a firm
   * occupation for the rest of the trip lifecycle. Scoped to `assignment_id`
   * for the same fencing reasons as release.
   */
  async occupyDispatchResourceReservations(
    assignmentId: string,
    executor: OwnedMobilityQueryExecutor = this.databaseService!,
  ): Promise<number> {
    const result = await executor.query(
      `
        UPDATE ops.dispatch_resource_reservations
        SET status = 'occupied', version = version + 1
        WHERE assignment_id = $1
          AND status = 'held'
      `,
      [assignmentId],
    );
    return result.rowCount ?? 0;
  }

  /**
   * SD §7.6: locks one dispatch assignment row for a status-fenced close --
   * `assignment_id` is minted fresh per offer (reassign never reuses an old
   * id), so the row's current `status` under `FOR UPDATE` is itself the
   * concurrency fence: no separate version column is needed to tell "this
   * offer is still the one I last observed" from "something else already
   * closed it". Must run inside the same `withTransaction` block that
   * subsequently persists a cancellation and/or releases the reservation,
   * so the lock is held across both. Returns `null` if the assignment row
   * does not exist (should not happen for a real assignment id, but keeps
   * the caller's no-op handling uniform with the "already closed" case).
   */
  async lockDispatchAssignmentForUpdate(
    executor: OwnedMobilityQueryExecutor,
    assignmentId: string,
  ): Promise<DispatchAssignmentRecord | null> {
    const result = await executor.query<JsonRecordRow>(
      `
        SELECT record
        FROM ops.phase1_dispatch_assignments
        WHERE assignment_id = $1
        LIMIT 1
        FOR UPDATE
      `,
      [assignmentId],
    );
    const row = result.rows[0];
    if (!row) {
      return null;
    }
    return this.parseRecord<DispatchAssignmentRecord>(
      row.record,
      "ops.phase1_dispatch_assignments",
    );
  }

  /**
   * SD §7.6: companion lock for the driver task tied to an assignment being
   * closed, so its terminal-state check and update share the same
   * transaction and row lock as the assignment above.
   */
  async lockDriverTaskForUpdate(
    executor: OwnedMobilityQueryExecutor,
    taskId: string,
  ): Promise<DriverTaskRecord | null> {
    const result = await executor.query<JsonRecordRow>(
      `
        SELECT record
        FROM ops.phase1_driver_tasks
        WHERE task_id = $1
        LIMIT 1
        FOR UPDATE
      `,
      [taskId],
    );
    const row = result.rows[0];
    if (!row) {
      return null;
    }
    return this.parseRecord<DriverTaskRecord>(
      row.record,
      "ops.phase1_driver_tasks",
    );
  }

  /** Cancellation uses the same assignment -> task lock order as accept/timeout.
   * Discover from durable rows, then fence discovery again under the order lock.
   * A concurrent replacement must cause rollback, never release a stale offer.
   */
  async loadOrderCancellationForUpdate(
    executor: OwnedMobilityQueryExecutor,
    orderId: string,
    options?: { includeAttemptSequences: boolean },
  ) {
    const assignments = await executor.query<JsonRecordRow>(
      `SELECT record FROM ops.phase1_dispatch_assignments
       WHERE order_id = $1 AND status IN ('assigned', 'accepted')
       ORDER BY assignment_id FOR UPDATE`,
      [orderId],
    );
    const assignment = assignments.rows[0]
      ? this.parseRecord<DispatchAssignmentRecord>(
          assignments.rows[0].record,
          "ops.phase1_dispatch_assignments",
        )
      : null;
    if (assignments.rows.length > 1)
      throw new Error("Multiple active assignments require reconciliation");
    const tasks = assignment
      ? await executor.query<JsonRecordRow>(
          `SELECT record FROM ops.phase1_driver_tasks WHERE assignment_id = $1
       ORDER BY task_id FOR UPDATE`,
          [assignment.assignmentId],
        )
      : { rows: [] };
    if (assignment && tasks.rows.length !== 1)
      throw new ApiRequestError(
        409,
        "REDISPATCH_ASSIGNMENT_ALREADY_CLOSED",
        "Active assignment task requires reconciliation",
      );
    const task = tasks.rows[0]
      ? this.parseRecord<DriverTaskRecord>(
          tasks.rows[0].record,
          "ops.phase1_driver_tasks",
        )
      : null;
    const jobs = await executor.query<JsonRecordRow>(
      `SELECT record FROM ops.phase1_dispatch_jobs WHERE order_id = $1 AND status <> 'closed'
       ORDER BY dispatch_job_id FOR UPDATE`,
      [orderId],
    );
    const current = await this.findOrderForUpdate(executor, orderId);
    if (!current) throw new Error(`Owned order ${orderId} missing`);
    const latest = await executor.query<{ assignment_id: string }>(
      `SELECT assignment_id FROM ops.phase1_dispatch_assignments
       WHERE order_id = $1 AND status IN ('assigned', 'accepted') ORDER BY assignment_id`,
      [orderId],
    );
    if (
      latest.rows.length !== assignments.rows.length ||
      (latest.rows[0]?.assignment_id ?? null) !==
        (assignment?.assignmentId ?? null)
    ) {
      throw new OwnedOrderVersionConflictError(
        orderId,
        current.aggregateVersion,
      );
    }
    // Only a timeout or autonomous offer needs the last sequence. Read it
    // in the recheck, after any writer we waited for has committed.
    const historyColumn = options?.includeAttemptSequences
      ? `, (SELECT MAX(a.sequence) FROM ops.phase1_dispatch_attempts a
             WHERE a.dispatch_job_id = phase1_dispatch_jobs.dispatch_job_id) AS last_sequence`
      : "";
    const latestJobs = await executor.query<{
      dispatch_job_id: string;
      last_sequence?: number | null;
    }>(
      `SELECT dispatch_job_id${historyColumn} FROM ops.phase1_dispatch_jobs
       WHERE order_id = $1 AND status <> 'closed' ORDER BY dispatch_job_id`,
      [orderId],
    );
    if (
      latestJobs.rows.length !== jobs.rows.length ||
      latestJobs.rows.some(
        (row, index) =>
          row.dispatch_job_id !==
          this.parseRecord<DispatchJobRecord>(
            jobs.rows[index]!.record,
            "ops.phase1_dispatch_jobs",
          ).dispatchJobId,
      )
    ) {
      throw new OwnedOrderVersionConflictError(
        orderId,
        current.aggregateVersion,
      );
    }
    const versions = await executor.query<{ count: string }>(
      `SELECT count(*) FROM ops.phase1_dispatch_assignments WHERE order_id = $1`,
      [orderId],
    );
    // ROUTE-WRITE freezes this route only for authenticated referral bookings.
    // Read it after the order lock, using the same transaction and durable
    // ownership; caller-provided booking fields cannot opt into notifications.
    const referralRoute =
      current.order.runtimeProfileCode === "business_dispatch"
        ? await executor.query<{ passenger_subject_ref: string }>(
            `SELECT passenger_subject_ref
             FROM mobility.phase1_order_partner_notification_routes
             WHERE order_id = $1 AND tenant_id = $2 AND partner_id = $3
               AND entry_slug = $4 AND drts_passenger_id = $5`,
            [
              orderId,
              current.order.tenantId,
              current.order.partnerId,
              current.order.partnerEntrySlug,
              current.order.passenger.passengerId,
            ],
          )
        : null;
    return {
      order: current.order,
      aggregateVersion: current.aggregateVersion,
      assignmentVersion: Number(versions.rows[0]!.count),
      referralPassengerSubjectRef:
        referralRoute?.rows[0]?.passenger_subject_ref ?? null,
      assignment,
      task,
      ...(options?.includeAttemptSequences && {
        lastAttemptSequences: new Map(
          latestJobs.rows.map((row) => [
            row.dispatch_job_id,
            row.last_sequence,
          ]),
        ),
      }),
      dispatchJobs: jobs.rows.map((row) =>
        this.parseRecord<DispatchJobRecord>(
          row.record,
          "ops.phase1_dispatch_jobs",
        ),
      ),
    };
  }

  /**
   * Copies an order's confirmed booking conditions onto its active assignment
   * and driver task. Run it in the transaction that changed the order, with
   * both rows locked by `loadOrderCancellationForUpdate`. Only the booking
   * fields are written: status, deadlines, driver and vehicle stay as stored.
   * A closed or replaced offer keeps its history, so a missing active row is
   * a conflict that must roll the order change back too.
   */
  async updateActiveDispatchBooking(
    executor: OwnedMobilityQueryExecutor,
    assignment: Pick<
      DispatchAssignmentRecord,
      "assignmentId" | "taskId" | "orderId"
    >,
    order: Pick<
      OwnedOrderRecord,
      "bookingQualification" | "bookingRequirements" | "serviceProductCode"
    >,
  ): Promise<void> {
    const now = new Date().toISOString();
    const booking = {
      bookingQualification: order.bookingQualification,
      bookingRequirements: order.bookingRequirements,
      serviceProductCode: order.serviceProductCode,
    };
    const { assignmentId, taskId, orderId } = assignment;
    const assignments = await executor.query(
      `UPDATE ops.phase1_dispatch_assignments
       SET updated_at = $4::timestamptz, record = record || $5::jsonb
       WHERE assignment_id = $1 AND task_id = $2 AND order_id = $3
         AND status IN ('assigned', 'accepted')`,
      [
        assignmentId,
        taskId,
        orderId,
        now,
        JSON.stringify({ ...booking, updatedAt: now }),
      ],
    );
    const tasks = await executor.query(
      `UPDATE ops.phase1_driver_tasks
       SET updated_at = $4::timestamptz, record = record || $5::jsonb
       WHERE assignment_id = $1 AND task_id = $2 AND order_id = $3
         AND status IN ('pending_acceptance', 'accepted')`,
      [assignmentId, taskId, orderId, now, JSON.stringify(booking)],
    );
    if (assignments.rowCount !== 1 || tasks.rowCount !== 1)
      throw new ApiRequestError(
        409,
        "DISPATCH_ASSIGNMENT_CHANGED",
        "The active assignment changed before the booking update.",
        { orderId, assignmentId },
      );
  }

  /**
   * Inserts a brand-new order row for the pure-prepare voice command path.
   * Unlike `persistOrderWorkflow`'s blind `ON CONFLICT ... DO UPDATE` upsert
   * (used by legacy fire-and-forget writers), this never overwrites an
   * existing `order_id` -- a collision there, or on the partial unique
   * `voice_intent_id`/`call_id` indexes from V0088, means another writer
   * already handled this exact intent and this call must not clobber it.
   */
  async insertVoiceOrder(
    executor: OwnedMobilityQueryExecutor,
    order: OwnedOrderRecord,
  ): Promise<number> {
    const record = { ...order, aggregateVersion: order.aggregateVersion ?? 1 };
    try {
      const result = await executor.query<{ aggregate_version: number }>(
        `
          INSERT INTO ops.phase1_owned_orders (
            order_id,
            order_no,
            status,
            order_source,
            service_bucket,
            dispatch_semantics,
            runtime_profile_code,
            service_product_code,
            acquisition_mode,
            timing_mode,
            operating_authorization_id,
            queue_mode,
            created_at,
            updated_at,
            record
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
            $13, $14, $15::jsonb
          )
          ON CONFLICT (order_id) DO NOTHING
          RETURNING aggregate_version
        `,
        [
          record.orderId,
          record.orderNo,
          record.status,
          record.orderSource,
          record.serviceBucket,
          record.dispatchSemantics,
          record.runtimeProfileCode ?? null,
          record.serviceProductCode ?? null,
          record.acquisitionMode ?? null,
          record.timingMode ?? null,
          record.operatingAuthorizationId ?? null,
          record.queueMode ?? null,
          record.createdAt,
          record.updatedAt,
          JSON.stringify(record),
        ],
      );
      const row = result.rows[0];
      if (!row) {
        throw new OwnedOrderVersionConflictError(record.orderId, 0);
      }
      return row.aggregate_version;
    } catch (error) {
      if ((error as { code?: string })?.code === "23505") {
        throw new OwnedOrderDuplicateVoiceLinkError(record.orderId, error);
      }
      throw error;
    }
  }

  /**
   * Compare-and-swap update of an existing order row. Fails closed
   * (`OwnedOrderVersionConflictError`) when `expectedVersion` no longer
   * matches the stored `aggregate_version` -- either the row does not exist
   * or someone else committed a newer snapshot first (SD §7.5: two instances
   * writing the same stale snapshot must have one of them rejected). Callers
   * must have obtained `expectedVersion` from `findOrderForUpdate` in the
   * same transaction so the row lock and the version check agree.
   */
  async updateOrderWithCas(
    executor: OwnedMobilityQueryExecutor,
    order: OwnedOrderRecord,
    expectedVersion: number,
  ): Promise<number> {
    const record = {
      ...order,
      aggregateVersion: expectedVersion + 1,
    };
    const result = await executor.query<{ aggregate_version: number }>(
      `
        UPDATE ops.phase1_owned_orders SET
          order_no = $2,
          status = $3,
          order_source = $4,
          service_bucket = $5,
          dispatch_semantics = $6,
          runtime_profile_code = $7,
          service_product_code = $8,
          acquisition_mode = $9,
          timing_mode = $10,
          operating_authorization_id = $11,
          queue_mode = $12,
          updated_at = $13,
          record = $14::jsonb
        WHERE order_id = $1
          AND aggregate_version = $15
        RETURNING aggregate_version
      `,
      [
        record.orderId,
        record.orderNo,
        record.status,
        record.orderSource,
        record.serviceBucket,
        record.dispatchSemantics,
        record.runtimeProfileCode ?? null,
        record.serviceProductCode ?? null,
        record.acquisitionMode ?? null,
        record.timingMode ?? null,
        record.operatingAuthorizationId ?? null,
        record.queueMode ?? null,
        record.updatedAt,
        JSON.stringify(record),
        expectedVersion,
      ],
    );
    const row = result.rows[0];
    if (!row) {
      throw new OwnedOrderVersionConflictError(record.orderId, expectedVersion);
    }
    return row.aggregate_version;
  }

  async isActiveMultiTaxiAuthorizedVehicle(
    executor: OwnedMobilityQueryExecutor,
    authorizationId: string,
    vehicleId: string,
  ) {
    const result = await executor.query<{ allowed: boolean }>(
      `
        SELECT EXISTS (
          SELECT 1
          FROM reg.multi_taxi_authorized_vehicles
          WHERE authorization_id = $1
            AND vehicle_id = $2
            AND status = 'active'
            AND effective_from <= now()
            AND (effective_until IS NULL OR effective_until > now())
        ) AS allowed
      `,
      [authorizationId, vehicleId],
    );
    return result.rows[0]?.allowed === true;
  }

  async getOrInitializeDriverRatingSummary(
    executor: OwnedMobilityQueryExecutor,
    driverId: string,
    calculatedAt: string,
  ): Promise<DriverRatingSummary> {
    const result = await executor.query<DriverRatingSummaryRow>(
      `
        INSERT INTO ops.driver_rating_summaries (
          driver_id,
          display_state,
          average_rating,
          rating_count,
          last_rated_at,
          aggregate_version,
          calculated_at
        ) VALUES ($1, 'new_driver', NULL, 0, NULL, 1, $2)
        ON CONFLICT (driver_id) DO UPDATE SET
          driver_id = EXCLUDED.driver_id
        RETURNING *
      `,
      [driverId, calculatedAt],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error(`Driver rating authority unavailable for ${driverId}`);
    }
    return {
      driverId: row.driver_id,
      displayState: row.display_state,
      averageRating:
        row.average_rating === null ? null : Number(row.average_rating),
      ratingCount: row.rating_count,
      lastRatedAt: row.last_rated_at
        ? new Date(row.last_rated_at).toISOString()
        : null,
      aggregateVersion: row.aggregate_version,
      calculatedAt: new Date(row.calculated_at).toISOString(),
    };
  }

  async loadDriverTaskCompletionBundleForUpdate(
    executor: OwnedMobilityQueryExecutor,
    taskId: string,
  ): Promise<DriverTaskCompletionBundleRecord | null> {
    // Match accept/reject/cancel: assignment -> task -> job -> order.
    // The subquery discovers the immutable assignment link without locking
    // the task first (which would invert the shared close lock order).
    const assignmentResult = await executor.query<JsonRecordRow>(
      `SELECT record FROM ops.phase1_dispatch_assignments
       WHERE assignment_id = (
         SELECT assignment_id FROM ops.phase1_driver_tasks WHERE task_id = $1
       ) FOR UPDATE`,
      [taskId],
    );
    if (!assignmentResult.rows[0]) return null;
    const assignment = this.parseRecord<DispatchAssignmentRecord>(
      assignmentResult.rows[0].record,
      "ops.phase1_dispatch_assignments",
    );
    const task = await this.lockDriverTaskForUpdate(executor, taskId);
    if (
      !task ||
      task.taskId !== taskId ||
      task.taskId !== assignment.taskId ||
      task.assignmentId !== assignment.assignmentId ||
      task.orderId !== assignment.orderId ||
      task.dispatchJobId !== assignment.dispatchJobId ||
      task.driverId !== assignment.driverId ||
      task.vehicleId !== assignment.vehicleId
    ) {
      throw new ApiRequestError(
        409,
        "ASSIGNMENT_TASK_RECONCILIATION_REQUIRED",
        "Completion assignment task requires reconciliation.",
      );
    }

    const dispatchJobResult = await executor.query<JsonRecordRow>(
      `
        SELECT record
        FROM ops.phase1_dispatch_jobs
        WHERE dispatch_job_id = $1
        LIMIT 1
        FOR UPDATE
      `,
      [assignment.dispatchJobId],
    );
    const dispatchJobRow = dispatchJobResult.rows[0];
    if (!dispatchJobRow) {
      throw new Error(
        `Dispatch job ${assignment.dispatchJobId} missing for driver task ${taskId}.`,
      );
    }
    const dispatchJob = this.parseRecord<DispatchJobRecord>(
      dispatchJobRow.record,
      "ops.phase1_dispatch_jobs",
    );

    const orderResult = await executor.query<
      JsonRecordRow & { aggregate_version?: number }
    >(
      `
        SELECT record, aggregate_version
        FROM ops.phase1_owned_orders
        WHERE order_id = $1
        LIMIT 1
        FOR UPDATE
      `,
      [task.orderId],
    );
    const orderRow = orderResult.rows[0];
    if (!orderRow) {
      throw new Error(
        `Owned order ${task.orderId} missing for driver task ${taskId}.`,
      );
    }
    const parsedOrder = this.parseRecord<OwnedOrderRecord>(
      orderRow.record,
      "ops.phase1_owned_orders",
    );
    const order =
      orderRow.aggregate_version != null
        ? { ...parsedOrder, aggregateVersion: orderRow.aggregate_version }
        : parsedOrder;

    if (
      order.orderId !== assignment.orderId ||
      dispatchJob.dispatchJobId !== assignment.dispatchJobId ||
      dispatchJob.orderId !== assignment.orderId
    ) {
      throw new ApiRequestError(
        409,
        "ASSIGNMENT_TASK_RECONCILIATION_REQUIRED",
        "Completion order and dispatch job require reconciliation.",
      );
    }
    return { order, dispatchJob, assignment, task };
  }

  async hasDriverTaskTraceRequestId(
    executor: OwnedMobilityQueryExecutor,
    orderId: string,
    taskId: string,
    eventType: string,
    requestId: string,
  ) {
    const result = await executor.query<{ matched: boolean }>(
      `
        SELECT EXISTS (
          SELECT 1
          FROM ops.phase1_dispatch_trace_logs
          WHERE order_id = $1
            AND event_type = $2
            AND record -> 'details' ->> 'taskId' = $3
            AND record -> 'details' ->> 'requestId' = $4
        ) AS matched
      `,
      [orderId, eventType, taskId, requestId],
    );
    return result.rows[0]?.matched === true;
  }

  async persistDriverCompletionOutbox(
    executor: OwnedMobilityQueryExecutor,
    entries: readonly DriverCompletionOutboxRecord[],
  ) {
    for (const entry of entries) {
      await executor.query(
        `
            INSERT INTO ops.driver_completion_outbox (
              outbox_id,
              task_id,
              order_id,
              effect_type,
              request_id,
              payload,
              status,
              attempt_count,
              next_attempt_at,
              lease_token,
              leased_until,
              last_error,
              created_at,
              delivered_at
            ) VALUES (
              $1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, $13, $14
            )
            ON CONFLICT (task_id, effect_type) DO NOTHING
          `,
        [
          entry.outboxId,
          entry.taskId,
          entry.orderId,
          entry.effectType,
          entry.requestId,
          JSON.stringify(entry.payload),
          entry.status,
          entry.attemptCount,
          entry.nextAttemptAt,
          entry.leaseToken,
          entry.leasedUntil,
          entry.lastError,
          entry.createdAt,
          entry.deliveredAt,
        ],
      );
    }
  }

  async claimNextRecoverableDriverCompletionOutbox(
    executor: OwnedMobilityQueryExecutor,
    leaseToken: string,
    leasedUntil: string,
    now: string,
    maxAttempts: number,
  ): Promise<DriverCompletionOutboxClaimResult | null> {
    const result = await executor.query<DriverCompletionOutboxRow>(
      `
        WITH candidate AS (
          SELECT outbox_id
          FROM ops.driver_completion_outbox
          WHERE delivered_at IS NULL
            AND status IN ('pending', 'processing')
            AND next_attempt_at <= $3::timestamptz
            AND (
              lease_token IS NULL
              OR leased_until IS NULL
              OR leased_until <= $3::timestamptz
            )
            AND (
              (status = 'pending' AND attempt_count < $4)
              OR status = 'processing'
            )
          ORDER BY next_attempt_at ASC, created_at ASC, task_id ASC, outbox_id ASC
          FOR UPDATE SKIP LOCKED
          LIMIT 1
        )
        UPDATE ops.driver_completion_outbox AS outbox
        SET
          status = CASE
            WHEN outbox.attempt_count >= $4 THEN 'dead_letter'
            ELSE 'processing'
          END,
          attempt_count = CASE
            WHEN outbox.attempt_count >= $4 THEN outbox.attempt_count
            ELSE outbox.attempt_count + 1
          END,
          lease_token = CASE
            WHEN outbox.attempt_count >= $4 THEN NULL
            ELSE $1::uuid
          END,
          leased_until = CASE
            WHEN outbox.attempt_count >= $4 THEN NULL
            ELSE $2::timestamptz
          END,
          last_error = CASE
            WHEN outbox.attempt_count >= $4 THEN
              left(
                COALESCE(
                  outbox.last_error,
                  'Lease expired after the final delivery attempt before acknowledgement.'
                ),
                2000
              )
            ELSE outbox.last_error
          END
        FROM candidate
        WHERE outbox.outbox_id = candidate.outbox_id
        RETURNING
          outbox.outbox_id,
          outbox.task_id,
          outbox.order_id,
          outbox.effect_type,
          outbox.request_id,
          outbox.payload,
          outbox.status,
          outbox.attempt_count,
          outbox.next_attempt_at,
          outbox.lease_token,
          outbox.leased_until,
          outbox.last_error,
          outbox.created_at,
          outbox.delivered_at
      `,
      [leaseToken, leasedUntil, now, maxAttempts],
    );
    const row = result.rows[0];
    if (!row) {
      return null;
    }
    return {
      action: row.status === "dead_letter" ? "dead_letter" : "dispatch",
      record: this.mapDriverCompletionOutbox(row),
    };
  }

  async markDriverCompletionOutboxDelivered(
    executor: OwnedMobilityQueryExecutor,
    outboxId: string,
    leaseToken: string,
    deliveredAt: string,
  ) {
    const result = await executor.query(
      `
        UPDATE ops.driver_completion_outbox
        SET
          status = 'delivered',
          delivered_at = $3::timestamptz,
          lease_token = NULL,
          leased_until = NULL,
          last_error = NULL
        WHERE outbox_id = $1
          AND lease_token = $2::uuid
      `,
      [outboxId, leaseToken, deliveredAt],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async releaseDriverCompletionOutbox(
    executor: OwnedMobilityQueryExecutor,
    outboxId: string,
    leaseToken: string,
    nextAttemptAt: string,
    maxAttempts: number,
    lastError: string,
  ) {
    const result = await executor.query(
      `
        UPDATE ops.driver_completion_outbox
        SET
          status = CASE
            WHEN attempt_count >= $4 THEN 'dead_letter'
            ELSE 'pending'
          END,
          next_attempt_at = CASE
            WHEN attempt_count >= $4 THEN next_attempt_at
            ELSE $3::timestamptz
          END,
          lease_token = NULL,
          leased_until = NULL,
          last_error = left($5, 2000)
        WHERE outbox_id = $1
          AND lease_token = $2::uuid
      `,
      [outboxId, leaseToken, nextAttemptAt, maxAttempts, lastError],
    );
    return (result.rowCount ?? 0) > 0;
  }

  private async persistChangesWithExecutor(
    executor: OwnedMobilityQueryExecutor,
    changes: PersistOwnedMobilityChanges,
  ) {
    const writes: Array<() => Promise<unknown>> = [];

    for (const order of changes.orders ?? []) {
      writes.push(() =>
        executor.query(
          `
            INSERT INTO ops.phase1_owned_orders (
              order_id,
              order_no,
              status,
              order_source,
              service_bucket,
              dispatch_semantics,
              runtime_profile_code,
              service_product_code,
              acquisition_mode,
              timing_mode,
              operating_authorization_id,
              queue_mode,
              created_at,
              updated_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
              $13, $14, $15::jsonb
            )
            ON CONFLICT (order_id) DO UPDATE SET
              order_no = EXCLUDED.order_no,
              status = EXCLUDED.status,
              order_source = EXCLUDED.order_source,
              service_bucket = EXCLUDED.service_bucket,
              dispatch_semantics = EXCLUDED.dispatch_semantics,
              runtime_profile_code = EXCLUDED.runtime_profile_code,
              service_product_code = EXCLUDED.service_product_code,
              acquisition_mode = EXCLUDED.acquisition_mode,
              timing_mode = EXCLUDED.timing_mode,
              operating_authorization_id = EXCLUDED.operating_authorization_id,
              queue_mode = EXCLUDED.queue_mode,
              created_at = EXCLUDED.created_at,
              updated_at = EXCLUDED.updated_at,
              record = EXCLUDED.record
          `,
          [
            order.orderId,
            order.orderNo,
            order.status,
            order.orderSource,
            order.serviceBucket,
            order.dispatchSemantics,
            order.runtimeProfileCode ?? null,
            order.serviceProductCode ?? null,
            order.acquisitionMode ?? null,
            order.timingMode ?? null,
            order.operatingAuthorizationId ?? null,
            order.queueMode ?? null,
            order.createdAt,
            order.updatedAt,
            JSON.stringify(order),
          ],
        ),
      );
    }

    for (const job of changes.dispatchJobs ?? []) {
      writes.push(() =>
        executor.query(
          `
            INSERT INTO ops.phase1_dispatch_jobs (
              dispatch_job_id,
              order_id,
              status,
              created_at,
              updated_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6::jsonb
            )
            ON CONFLICT (dispatch_job_id) DO UPDATE SET
              order_id = EXCLUDED.order_id,
              status = EXCLUDED.status,
              created_at = EXCLUDED.created_at,
              updated_at = EXCLUDED.updated_at,
              record = EXCLUDED.record
          `,
          [
            job.dispatchJobId,
            job.orderId,
            job.status,
            job.createdAt,
            job.updatedAt,
            JSON.stringify(job),
          ],
        ),
      );
    }

    for (const attempt of changes.dispatchAttempts ?? []) {
      writes.push(() =>
        executor.query(
          `
            INSERT INTO ops.phase1_dispatch_attempts (
              attempt_id,
              dispatch_job_id,
              order_id,
              sequence,
              outcome,
              created_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7::jsonb
            )
            ON CONFLICT (attempt_id) DO UPDATE SET
              dispatch_job_id = EXCLUDED.dispatch_job_id,
              order_id = EXCLUDED.order_id,
              sequence = EXCLUDED.sequence,
              outcome = EXCLUDED.outcome,
              created_at = EXCLUDED.created_at,
              record = EXCLUDED.record
          `,
          [
            attempt.attemptId,
            attempt.dispatchJobId,
            attempt.orderId,
            attempt.sequence,
            attempt.outcome,
            attempt.createdAt,
            JSON.stringify(attempt),
          ],
        ),
      );
    }

    for (const assignment of changes.dispatchAssignments ?? []) {
      writes.push(() =>
        executor.query(
          `
            INSERT INTO ops.phase1_dispatch_assignments (
              assignment_id,
              dispatch_job_id,
              order_id,
              task_id,
              status,
              created_at,
              updated_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8::jsonb
            )
            ON CONFLICT (assignment_id) DO UPDATE SET
              dispatch_job_id = EXCLUDED.dispatch_job_id,
              order_id = EXCLUDED.order_id,
              task_id = EXCLUDED.task_id,
              status = EXCLUDED.status,
              created_at = EXCLUDED.created_at,
              updated_at = EXCLUDED.updated_at,
              record = EXCLUDED.record
          `,
          [
            assignment.assignmentId,
            assignment.dispatchJobId,
            assignment.orderId,
            assignment.taskId,
            assignment.status,
            assignment.createdAt,
            assignment.updatedAt,
            JSON.stringify(assignment),
          ],
        ),
      );
    }

    for (const task of changes.driverTasks ?? []) {
      writes.push(() =>
        executor.query(
          `
            INSERT INTO ops.phase1_driver_tasks (
              task_id,
              order_id,
              dispatch_job_id,
              assignment_id,
              status,
              created_at,
              updated_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8::jsonb
            )
            ON CONFLICT (task_id) DO UPDATE SET
              order_id = EXCLUDED.order_id,
              dispatch_job_id = EXCLUDED.dispatch_job_id,
              assignment_id = EXCLUDED.assignment_id,
              status = EXCLUDED.status,
              created_at = EXCLUDED.created_at,
              updated_at = EXCLUDED.updated_at,
              record = EXCLUDED.record
          `,
          [
            task.taskId,
            task.orderId,
            task.dispatchJobId,
            task.assignmentId,
            task.status,
            this.resolveTaskCreatedAt(task),
            this.resolveTaskUpdatedAt(task),
            JSON.stringify(task),
          ],
        ),
      );
    }

    for (const traceLog of changes.dispatchTraceLogs ?? []) {
      writes.push(() =>
        executor.query(
          `
            INSERT INTO ops.phase1_dispatch_trace_logs (
              trace_id,
              order_id,
              event_type,
              created_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5::jsonb
            )
            ON CONFLICT (trace_id) DO UPDATE SET
              order_id = EXCLUDED.order_id,
              event_type = EXCLUDED.event_type,
              created_at = EXCLUDED.created_at,
              record = EXCLUDED.record
          `,
          [
            traceLog.traceId,
            traceLog.orderId,
            traceLog.eventType,
            traceLog.createdAt,
            JSON.stringify(traceLog),
          ],
        ),
      );
    }

    for (const snapshot of changes.passengerDisclosureSnapshots ?? []) {
      writes.push(() =>
        executor.query(
          `
            WITH superseded AS (
              UPDATE ops.passenger_dispatch_disclosure_snapshots
              SET
                superseded_at = $7::timestamptz,
                record = jsonb_set(
                  record,
                  '{supersededAt}',
                  to_jsonb($8::text),
                  true
                )
              WHERE order_id = $2
                AND superseded_at IS NULL
                AND assignment_version < $5
            )
            INSERT INTO ops.passenger_dispatch_disclosure_snapshots (
              snapshot_id,
              order_id,
              dispatch_job_id,
              assignment_id,
              assignment_version,
              record,
              created_at,
              superseded_at
            ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::timestamptz, $9::timestamptz)
            ON CONFLICT (assignment_id, assignment_version) DO NOTHING
          `,
          [
            snapshot.snapshotId,
            snapshot.orderId,
            snapshot.dispatchJobId,
            snapshot.assignmentId,
            snapshot.assignmentVersion,
            JSON.stringify(snapshot),
            snapshot.createdAt,
            snapshot.createdAt,
            snapshot.supersededAt,
          ],
        ),
      );
    }

    for (const outbox of changes.consumerNotificationOutbox ?? []) {
      writes.push(async () => {
        let assignmentVersion = outbox.assignmentVersion;
        if (outbox.eventType === "eta_changed" && assignmentVersion === null) {
          // ETA's task identifies its assignment, including a superseded one.
          // Reuse that assignment event's durable generation, never the latest
          // in-memory count (which could attach an old ETA to a replacement).
          // Other profiles and pre-existing unversioned events stay unchanged.
          const assignmentEvent = await executor.query<{
            assignment_version: number;
          }>(
            `SELECT n.assignment_version
             FROM ops.phase1_driver_tasks t
             JOIN ops.phase1_owned_orders o ON o.order_id = t.order_id
             JOIN mobility.phase1_order_partner_notification_routes r ON r.order_id = o.order_id
             JOIN ops.consumer_notification_outbox n
               ON n.outbox_id = 'referral-assignment:' || t.assignment_id
              AND n.order_id = t.order_id
             WHERE t.task_id = $1 AND t.order_id = $2
               AND o.runtime_profile_code = 'business_dispatch'`,
            [outbox.payload.taskId, outbox.orderId],
          );
          assignmentVersion =
            assignmentEvent.rows[0]?.assignment_version ?? assignmentVersion;
        }
        // Insert first: the unique key serializes concurrent retries of the
        // same event. Only the winner allocates; NOT EXISTS before an insert
        // can race and consume a sequence even when the insert is a no-op.
        // Both entry points use the caller's transaction for this whole write.
        const inserted = await executor.query<{ outbox_id: string }>(
          `
            INSERT INTO ops.consumer_notification_outbox (
              outbox_id,
              order_id,
              passenger_subject_ref,
              event_type,
              assignment_version,
              payload,
              status,
              attempt_count,
              next_attempt_at,
              created_at,
              delivered_at
            ) VALUES (
              $1, $2, $3, $4, $5, $6::jsonb,
              $7, $8, $9, $10, $11
            )
            ON CONFLICT (outbox_id) DO NOTHING
            RETURNING outbox_id
          `,
          [
            outbox.outboxId,
            outbox.orderId,
            outbox.passengerSubjectRef,
            outbox.eventType,
            assignmentVersion,
            JSON.stringify(outbox.payload),
            outbox.status,
            outbox.attemptCount,
            outbox.nextAttemptAt,
            outbox.createdAt,
            outbox.deliveredAt,
          ],
        );
        if (!inserted.rows.length) return;

        const eventSequence =
          await this.multiTaxiRepository.allocateNotificationEventSequence(
            outbox.orderId,
            executor,
          );
        // Orders with neither a partner nor a first-party notification route
        // have no sequence and keep their payload.
        if (eventSequence !== null) {
          await executor.query(
            `
              UPDATE ops.consumer_notification_outbox
              SET payload = jsonb_set(payload, '{eventSequence}', to_jsonb($2::bigint))
              WHERE outbox_id = $1
            `,
            [outbox.outboxId, eventSequence],
          );
        }
      });
    }

    for (const write of writes) {
      await write();
    }
  }

  reportPersistenceFailure(error: unknown, context: string) {
    const detail = error instanceof Error ? error.message : String(error);
    this.logger.warn(
      `Owned mobility persistence skipped during ${context}: ${detail}`,
    );
  }

  private resolveTaskCreatedAt(task: DriverTaskRecord) {
    return (
      task.acceptedAt ??
      task.departedAt ??
      task.arrivedPickupAt ??
      task.startedAt ??
      task.completedAt ??
      new Date().toISOString()
    );
  }

  private resolveTaskUpdatedAt(task: DriverTaskRecord) {
    return (
      task.completedAt ??
      task.startedAt ??
      task.arrivedPickupAt ??
      task.departedAt ??
      task.acceptedAt ??
      this.resolveTaskCreatedAt(task)
    );
  }

  private parseRecord<T>(record: unknown, source: string): T {
    if (!record || typeof record !== "object") {
      throw new Error(`Invalid persisted record loaded from ${source}`);
    }

    return record as T;
  }

  private mapDriverCompletionOutbox(
    row: DriverCompletionOutboxRow,
  ): DriverCompletionOutboxRecord {
    return {
      outboxId: row.outbox_id,
      taskId: row.task_id,
      orderId: row.order_id,
      effectType: row.effect_type,
      requestId: row.request_id,
      payload: this.parseRecord<Record<string, unknown>>(
        row.payload,
        "ops.driver_completion_outbox.payload",
      ),
      status: row.status,
      attemptCount: row.attempt_count,
      nextAttemptAt: new Date(row.next_attempt_at).toISOString(),
      leaseToken: row.lease_token,
      leasedUntil: row.leased_until
        ? new Date(row.leased_until).toISOString()
        : null,
      lastError: row.last_error,
      createdAt: new Date(row.created_at).toISOString(),
      deliveredAt: row.delivered_at
        ? new Date(row.delivered_at).toISOString()
        : null,
    };
  }
}
