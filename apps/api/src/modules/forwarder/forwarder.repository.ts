import { Injectable, Logger, Optional } from "@nestjs/common";

import type {
  AdapterHealthRecord,
  ForwardedOrderAcceptRelayClaim,
  ForwardedOrderRecord,
  ForwardedOrderStatus,
} from "@drts/contracts";

import { DatabaseService } from "../../common/db";
import {
  driverAcceptanceLockKey,
  occupiedOwnedTaskSql,
  occupiedTaskStatuses,
  lockDriverAcceptance,
} from "../driver-settings/driver-acceptance-lock";

type JsonRecordRow = {
  record: unknown;
};

const ACCEPT_RELAY_CLAIM_STALE_AFTER_MS = 20_000;

export function resolveEffectiveForwardedOfferEpoch(
  order: Pick<
    ForwardedOrderRecord,
    "status" | "offerEpoch" | "driverActionAudits"
  >,
): number {
  const persistedEpoch =
    typeof order.offerEpoch === "number" &&
    Number.isFinite(order.offerEpoch) &&
    order.offerEpoch > 0
      ? order.offerEpoch
      : 0;
  const maxAuditEpoch = (order.driverActionAudits ?? []).reduce(
    (max, entry) =>
      typeof entry.offerEpoch === "number" && entry.offerEpoch > max
        ? entry.offerEpoch
        : max,
    0,
  );
  return Math.max(
    persistedEpoch,
    maxAuditEpoch,
    order.status !== "received" ? 1 : 0,
  );
}

export const FORWARDER_PLATFORM_OUTCOMES: ReadonlySet<unknown> =
  new Set<ForwardedOrderStatus>([
    "confirmed_by_platform",
    "completed_synced",
    "lost_race",
    "cancelled_by_platform",
  ]);

export type ForwardedRoundConfirmationState =
  | { state: "undecided"; driverId: null }
  | { state: "confirmed_local"; driverId: string }
  | { state: "confirmed_non_local"; driverId: null };

type ForwardedOrderRecordWithNativeState = ForwardedOrderRecord & {
  nativeEventOrderState?: {
    offerEpoch?: number;
    outcome?: ForwardedOrderStatus;
    confirmationDecision?: "local" | "non_local" | null;
    confirmedLocalDriverId?: string | null;
  } | null;
};

/**
 * The platform result already recorded for this offer round, if any. A sync
 * failure only masks it, so `markSyncFailed` keeps it in the error payload
 * (and `nativeEventOrderState` preserves the same-epoch committed outcome).
 */
export function resolveRecordedForwardedPlatformOutcome(
  order: ForwardedOrderRecord | undefined,
): ForwardedOrderStatus | null {
  if (!order) {
    return null;
  }
  if (order.status !== "sync_failed") {
    return FORWARDER_PLATFORM_OUTCOMES.has(order.status) ? order.status : null;
  }
  const errorOutcome = order.lastSyncError?.payload?.recordedPlatformOutcome;
  if (FORWARDER_PLATFORM_OUTCOMES.has(errorOutcome)) {
    return errorOutcome as ForwardedOrderStatus;
  }
  const stored = (order as ForwardedOrderRecordWithNativeState)
    .nativeEventOrderState;
  if (
    stored &&
    typeof stored.offerEpoch === "number" &&
    stored.offerEpoch === resolveEffectiveForwardedOfferEpoch(order) &&
    FORWARDER_PLATFORM_OUTCOMES.has(stored.outcome)
  ) {
    return stored.outcome as ForwardedOrderStatus;
  }
  return null;
}

/**
 * Resolves whether this offer round has a committed confirmation decision
 * (local driver vs non-local winner) or is still undecided. Shared by
 * `ForwarderService` confirmation attribution and effective occupancy checks.
 */
export function resolveForwardedRoundConfirmationState(
  order: ForwardedOrderRecord,
  offerEpoch: number = resolveEffectiveForwardedOfferEpoch(order),
): ForwardedRoundConfirmationState {
  const stored = (order as ForwardedOrderRecordWithNativeState)
    .nativeEventOrderState;
  if (stored && stored.offerEpoch === offerEpoch) {
    if (stored.confirmationDecision === "local") {
      const localDriverId =
        typeof stored.confirmedLocalDriverId === "string" &&
        stored.confirmedLocalDriverId.trim().length > 0
          ? stored.confirmedLocalDriverId.trim()
          : order.acceptedDriverId;
      return localDriverId
        ? { state: "confirmed_local", driverId: localDriverId }
        : { state: "confirmed_non_local", driverId: null };
    }
    if (stored.confirmationDecision === "non_local") {
      return { state: "confirmed_non_local", driverId: null };
    }
  }
  if (offerEpoch === resolveEffectiveForwardedOfferEpoch(order)) {
    const committedOutcome = resolveRecordedForwardedPlatformOutcome(order);
    if (
      committedOutcome === "confirmed_by_platform" ||
      committedOutcome === "completed_synced"
    ) {
      return order.acceptedDriverId !== null
        ? { state: "confirmed_local", driverId: order.acceptedDriverId }
        : { state: "confirmed_non_local", driverId: null };
    }
  }
  return { state: "undecided", driverId: null };
}

// Only a dispatched claim (not a broadcast or a provisional claim)
// reserves a driver while the round outcome is still undecided. Once a
// platform outcome is committed (including when masked by sync_failed),
// effective occupancy follows that committed outcome and confirmation
// decision rather than falling back to historical acceptRelayClaims.
export function blocksOwnedAcceptance(
  order: ForwardedOrderRecord,
  driverId: string,
) {
  if (
    ![
      "broadcasted",
      "accept_pending",
      "confirmed_by_platform",
      "sync_failed",
    ].includes(order.status)
  )
    return false;
  const effectiveEpoch = resolveEffectiveForwardedOfferEpoch(order);
  const committedOutcome = resolveRecordedForwardedPlatformOutcome(order);
  if (
    committedOutcome === "completed_synced" ||
    committedOutcome === "lost_race" ||
    committedOutcome === "cancelled_by_platform"
  ) {
    return false;
  }
  if (committedOutcome === "confirmed_by_platform") {
    const confirmation = resolveForwardedRoundConfirmationState(
      order,
      effectiveEpoch,
    );
    return (
      confirmation.state === "confirmed_local" &&
      confirmation.driverId === driverId
    );
  }
  if (order.acceptedDriverId === driverId) return true;
  const claim =
    order.acceptRelayClaims?.[driverId] ??
    (order.acceptRelayClaim?.driverId === driverId
      ? order.acceptRelayClaim
      : null);
  return (
    claim?.driverId === driverId &&
    claim.state === "dispatched" &&
    claim.offerEpoch === effectiveEpoch
  );
}

export async function lockAndCheckForwardedTrip(
  tx: Pick<DatabaseService, "query">,
  driverId: string,
) {
  await lockDriverAcceptance(tx, driverId);
  const mirrors = await tx.query<{ record: ForwardedOrderRecord }>(
    `SELECT record FROM ops.phase1_forwarded_orders
       WHERE status IN ('broadcasted','accept_pending','confirmed_by_platform','sync_failed')
         AND (record->>'acceptedDriverId' = $1
              OR record->'acceptRelayClaims' ? $1
              OR record->'acceptRelayClaim'->>'driverId' = $1
              OR record->'nativeEventOrderState'->>'confirmedLocalDriverId' = $1)`,
    [driverId],
  );
  return mirrors.rows.some(({ record }) =>
    blocksOwnedAcceptance(record, driverId),
  );
}

function buildEffectiveOfferEpochSql(
  recordExpr: string,
  statusExpr: string,
): string {
  return `GREATEST(
    CASE
      WHEN jsonb_typeof(${recordExpr}->'offerEpoch') = 'number'
        AND (${recordExpr}->>'offerEpoch') ~ '^[0-9]+$'
      THEN (${recordExpr}->>'offerEpoch')::bigint
      ELSE 0
    END,
    COALESCE(
      (
        SELECT MAX((audit_entry->>'offerEpoch')::bigint)
        FROM jsonb_array_elements(
          CASE
            WHEN jsonb_typeof(${recordExpr}->'driverActionAudits') = 'array'
            THEN ${recordExpr}->'driverActionAudits'
            ELSE '[]'::jsonb
          END
        ) AS audit_entry
        WHERE jsonb_typeof(audit_entry) = 'object'
          AND jsonb_typeof(audit_entry->'offerEpoch') = 'number'
          AND (audit_entry->>'offerEpoch') ~ '^[0-9]+$'
      ),
      0
    ),
    CASE WHEN ${statusExpr} <> 'received' THEN 1 ELSE 0 END
  )`;
}

export class ForwardedOrderWriteConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ForwardedOrderWriteConflictError";
  }
}

export type ForwarderState = {
  forwardedOrders: ForwardedOrderRecord[];
  adapterHealth: AdapterHealthRecord[];
};

export type PersistForwarderChanges = {
  forwardedOrders?: readonly ForwardedOrderRecord[];
  adapterHealth?: readonly AdapterHealthRecord[];
};

@Injectable()
export class ForwarderRepository {
  private readonly logger = new Logger(ForwarderRepository.name);

  constructor(@Optional() private readonly databaseService?: DatabaseService) {}

  isEnabled() {
    return this.databaseService?.isEnabled() ?? false;
  }

  async withTransaction<T>(
    fn: (executor: Pick<DatabaseService, "query">) => Promise<T>,
  ): Promise<{ executed: true; value: T } | { executed: false }> {
    if (!this.isEnabled()) {
      return { executed: false };
    }
    if (typeof this.databaseService?.withTransaction === "function") {
      const value = await this.databaseService.withTransaction((client) =>
        fn(client),
      );
      return { executed: true, value };
    }
    if (typeof this.databaseService?.connect !== "function") {
      return { executed: false };
    }
    const client = await this.databaseService.connect();
    try {
      await client.query("BEGIN");
      const value = await fn(client);
      await client.query("COMMIT");
      return { executed: true, value };
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // preserve original failure
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async loadState(): Promise<ForwarderState> {
    if (!this.isEnabled()) {
      return {
        forwardedOrders: [],
        adapterHealth: [],
      };
    }

    const [ordersResult, adapterHealthResult] = await Promise.all([
      this.databaseService!.query<JsonRecordRow>(
        `
          SELECT record
          FROM ops.phase1_forwarded_orders
          ORDER BY updated_at DESC, created_at DESC
        `,
      ),
      this.databaseService!.query<JsonRecordRow>(
        `
          SELECT record
          FROM ops.phase1_adapter_health
          ORDER BY last_checked_at DESC
        `,
      ),
    ]);

    return {
      forwardedOrders: ordersResult.rows.map((row) =>
        this.parseRecord<ForwardedOrderRecord>(
          row.record,
          "ops.phase1_forwarded_orders",
        ),
      ),
      adapterHealth: adapterHealthResult.rows.map((row) =>
        this.parseRecord<AdapterHealthRecord>(
          row.record,
          "ops.phase1_adapter_health",
        ),
      ),
    };
  }

  async persistChanges(
    changes: PersistForwarderChanges,
    executor?: Pick<DatabaseService, "query">,
  ): Promise<void> {
    if (!this.isEnabled() && !executor) {
      return;
    }
    const queryRunner = executor ?? this.databaseService!;

    const runOrderUpsert = async (order: ForwardedOrderRecord) => {
      // The dispatched claim has already committed before the adapter
      // call. Recheck the driver in the ACK statement, without keeping
      // any transaction open during provider I/O. Native sync is authoritative.
      const ack = order.status === "accept_pending" && order.acceptedDriverId;
      const result = await queryRunner.query(
        `
          INSERT INTO ops.phase1_forwarded_orders (
            mirror_order_id,
            platform_code,
            external_order_id,
            status,
            created_at,
            updated_at,
            record
          )
          SELECT $1, $2, $3, $4, $5, $6, $7::jsonb
          ${order.acceptedDriverId ? "FROM pg_advisory_xact_lock(hashtextextended($8, 0))" : ""}
          ${ack ? `WHERE NOT EXISTS (${occupiedOwnedTaskSql("$9", "$10")})` : ""}
          ON CONFLICT (mirror_order_id) DO UPDATE SET
            platform_code = EXCLUDED.platform_code,
            external_order_id = EXCLUDED.external_order_id,
            status = EXCLUDED.status,
            created_at = EXCLUDED.created_at,
            updated_at = EXCLUDED.updated_at,
            record = CASE
              WHEN EXCLUDED.status = 'broadcasted'
                AND ${buildEffectiveOfferEpochSql("EXCLUDED.record", "EXCLUDED.status")} = ${buildEffectiveOfferEpochSql("ops.phase1_forwarded_orders.record", "ops.phase1_forwarded_orders.status")}
                AND jsonb_typeof(ops.phase1_forwarded_orders.record->'acceptRelayClaims') = 'object'
              THEN jsonb_set(
                EXCLUDED.record,
                '{acceptRelayClaims}',
                ops.phase1_forwarded_orders.record->'acceptRelayClaims',
                true
              )
              WHEN EXCLUDED.status = 'broadcasted'
                AND ${buildEffectiveOfferEpochSql("EXCLUDED.record", "EXCLUDED.status")} = ${buildEffectiveOfferEpochSql("ops.phase1_forwarded_orders.record", "ops.phase1_forwarded_orders.status")}
                AND COALESCE(jsonb_typeof(ops.phase1_forwarded_orders.record->'acceptRelayClaims'), 'null') <> 'object'
              THEN EXCLUDED.record - 'acceptRelayClaims'
              ELSE EXCLUDED.record
            END
          WHERE EXCLUDED.updated_at >= ops.phase1_forwarded_orders.updated_at
            -- A late ACK cannot undo a native result for its round. A new
            -- offer must advance past the stored epoch, including audit history.
            AND (
              EXCLUDED.status <> 'accept_pending'
              OR ops.phase1_forwarded_orders.status IN ('broadcasted', 'accept_pending')
              OR CASE
                WHEN jsonb_typeof(EXCLUDED.record->'offerEpoch') = 'number'
                  AND (EXCLUDED.record->>'offerEpoch') ~ '^[0-9]+$'
                THEN (EXCLUDED.record->>'offerEpoch')::bigint
                ELSE 0
              END > ${buildEffectiveOfferEpochSql("ops.phase1_forwarded_orders.record", "ops.phase1_forwarded_orders.status")}
            )
            AND GREATEST(
              CASE
                WHEN jsonb_typeof(EXCLUDED.record->'offerEpoch') = 'number'
                  AND (EXCLUDED.record->>'offerEpoch') ~ '^[0-9]+$'
                THEN (EXCLUDED.record->>'offerEpoch')::bigint
                ELSE 0
              END,
              COALESCE(
                (
                  SELECT MAX((audit_entry->>'offerEpoch')::bigint)
                  FROM jsonb_array_elements(
                    CASE
                      WHEN jsonb_typeof(EXCLUDED.record->'driverActionAudits') = 'array'
                      THEN EXCLUDED.record->'driverActionAudits'
                      ELSE '[]'::jsonb
                    END
                  ) AS audit_entry
                  WHERE jsonb_typeof(audit_entry) = 'object'
                    AND jsonb_typeof(audit_entry->'offerEpoch') = 'number'
                    AND (audit_entry->>'offerEpoch') ~ '^[0-9]+$'
                ),
                0
              ),
              CASE WHEN EXCLUDED.status <> 'received' THEN 1 ELSE 0 END
            ) >= GREATEST(
              CASE
                WHEN jsonb_typeof(ops.phase1_forwarded_orders.record->'offerEpoch') = 'number'
                  AND (ops.phase1_forwarded_orders.record->>'offerEpoch') ~ '^[0-9]+$'
                THEN (ops.phase1_forwarded_orders.record->>'offerEpoch')::bigint
                ELSE 0
              END,
              COALESCE(
                (
                  SELECT MAX((audit_entry->>'offerEpoch')::bigint)
                  FROM jsonb_array_elements(
                    CASE
                      WHEN jsonb_typeof(ops.phase1_forwarded_orders.record->'driverActionAudits') = 'array'
                      THEN ops.phase1_forwarded_orders.record->'driverActionAudits'
                      ELSE '[]'::jsonb
                    END
                  ) AS audit_entry
                  WHERE jsonb_typeof(audit_entry) = 'object'
                    AND jsonb_typeof(audit_entry->'offerEpoch') = 'number'
                    AND (audit_entry->>'offerEpoch') ~ '^[0-9]+$'
                ),
                0
              ),
              CASE WHEN ops.phase1_forwarded_orders.status <> 'received' THEN 1 ELSE 0 END
            )
            AND (
              NOT COALESCE(
                jsonb_typeof(ops.phase1_forwarded_orders.record->'offerEpoch') = 'number'
                AND (ops.phase1_forwarded_orders.record->>'offerEpoch') ~ '^[0-9]+$',
                false
              )
              OR COALESCE(
                jsonb_typeof(EXCLUDED.record->'offerEpoch') = 'number'
                AND (EXCLUDED.record->>'offerEpoch') ~ '^[0-9]+$',
                false
              )
            )
            AND (
              NOT COALESCE(
                jsonb_typeof(EXCLUDED.record->'offerEpoch') = 'number'
                AND (EXCLUDED.record->>'offerEpoch') ~ '^[0-9]+$',
                false
              )
              OR (EXCLUDED.record->>'offerEpoch')::bigint >= GREATEST(
                CASE
                  WHEN jsonb_typeof(ops.phase1_forwarded_orders.record->'offerEpoch') = 'number'
                    AND (ops.phase1_forwarded_orders.record->>'offerEpoch') ~ '^[0-9]+$'
                  THEN (ops.phase1_forwarded_orders.record->>'offerEpoch')::bigint
                  ELSE 0
                END,
                COALESCE(
                  (
                    SELECT MAX((audit_entry->>'offerEpoch')::bigint)
                    FROM jsonb_array_elements(
                      CASE
                        WHEN jsonb_typeof(ops.phase1_forwarded_orders.record->'driverActionAudits') = 'array'
                        THEN ops.phase1_forwarded_orders.record->'driverActionAudits'
                        ELSE '[]'::jsonb
                      END
                    ) AS audit_entry
                    WHERE jsonb_typeof(audit_entry) = 'object'
                      AND jsonb_typeof(audit_entry->'offerEpoch') = 'number'
                      AND (audit_entry->>'offerEpoch') ~ '^[0-9]+$'
                  ),
                  0
                ),
                CASE WHEN ops.phase1_forwarded_orders.status <> 'received' THEN 1 ELSE 0 END
              )
            )
            AND NOT EXISTS (
              SELECT 1
              FROM jsonb_array_elements(
                CASE
                  WHEN jsonb_typeof(ops.phase1_forwarded_orders.record->'driverActionAudits') = 'array'
                  THEN ops.phase1_forwarded_orders.record->'driverActionAudits'
                  ELSE '[]'::jsonb
                END
              ) AS existing_audit
              WHERE jsonb_typeof(existing_audit) = 'object'
                AND jsonb_typeof(existing_audit->'offerEpoch') = 'number'
                AND (existing_audit->>'offerEpoch') ~ '^[0-9]+$'
                AND NULLIF(existing_audit->>'driverId', '') IS NOT NULL
                AND NULLIF(existing_audit->>'action', '') IS NOT NULL
                AND (
                  NOT EXISTS (
                    SELECT 1
                    FROM jsonb_array_elements(
                      CASE
                        WHEN jsonb_typeof(EXCLUDED.record->'driverActionAudits') = 'array'
                        THEN EXCLUDED.record->'driverActionAudits'
                        ELSE '[]'::jsonb
                      END
                    ) AS incoming_audit
                    WHERE jsonb_typeof(incoming_audit) = 'object'
                      AND jsonb_typeof(incoming_audit->'offerEpoch') = 'number'
                      AND (incoming_audit->>'offerEpoch') ~ '^[0-9]+$'
                      AND (incoming_audit->>'offerEpoch')::bigint = (existing_audit->>'offerEpoch')::bigint
                      AND (incoming_audit->>'driverId') IS NOT DISTINCT FROM (existing_audit->>'driverId')
                      AND (incoming_audit->>'action') IS NOT DISTINCT FROM (existing_audit->>'action')
                      AND (incoming_audit->>'auditId') IS NOT DISTINCT FROM (existing_audit->>'auditId')
                      AND (incoming_audit->>'requestId') IS NOT DISTINCT FROM (existing_audit->>'requestId')
                      AND (incoming_audit->>'actionName') IS NOT DISTINCT FROM (existing_audit->>'actionName')
                  )
                  OR EXISTS (
                    SELECT 1
                    FROM jsonb_array_elements(
                      CASE
                        WHEN jsonb_typeof(EXCLUDED.record->'driverActionAudits') = 'array'
                        THEN EXCLUDED.record->'driverActionAudits'
                        ELSE '[]'::jsonb
                      END
                    ) AS conflicting_audit
                    WHERE jsonb_typeof(conflicting_audit) = 'object'
                      AND jsonb_typeof(conflicting_audit->'offerEpoch') = 'number'
                      AND (conflicting_audit->>'offerEpoch') ~ '^[0-9]+$'
                      AND (conflicting_audit->>'offerEpoch')::bigint = (existing_audit->>'offerEpoch')::bigint
                      AND (conflicting_audit->>'driverId') IS NOT DISTINCT FROM (existing_audit->>'driverId')
                      AND (conflicting_audit->>'action') IS NOT DISTINCT FROM (existing_audit->>'action')
                      AND (
                        (conflicting_audit->>'auditId') IS DISTINCT FROM (existing_audit->>'auditId')
                        OR (conflicting_audit->>'requestId') IS DISTINCT FROM (existing_audit->>'requestId')
                        OR (conflicting_audit->>'actionName') IS DISTINCT FROM (existing_audit->>'actionName')
                      )
                  )
                )
            )
            AND NOT (
              EXCLUDED.status = 'broadcasted'
              AND ops.phase1_forwarded_orders.status = 'broadcasted'
              AND ${buildEffectiveOfferEpochSql("EXCLUDED.record", "EXCLUDED.status")} = ${buildEffectiveOfferEpochSql("ops.phase1_forwarded_orders.record", "ops.phase1_forwarded_orders.status")}
              AND jsonb_typeof(ops.phase1_forwarded_orders.record->'acceptRelayClaims') = 'object'
              AND EXISTS (
                SELECT 1
                FROM jsonb_each(ops.phase1_forwarded_orders.record->'acceptRelayClaims') AS dispatched_claim(claim_driver_id, claim_val)
                WHERE jsonb_typeof(claim_val) = 'object'
                  AND (claim_val->>'state') = 'dispatched'
                  AND jsonb_typeof(claim_val->'offerEpoch') = 'number'
                  AND (claim_val->>'offerEpoch') ~ '^[0-9]+$'
                  AND (claim_val->>'offerEpoch')::bigint = ${buildEffectiveOfferEpochSql("ops.phase1_forwarded_orders.record", "ops.phase1_forwarded_orders.status")}
                  AND (
                    NOT ((EXCLUDED.record->'candidateDriverIds') ? claim_driver_id)
                    OR EXISTS (
                      SELECT 1
                      FROM jsonb_array_elements(
                        CASE
                          WHEN jsonb_typeof(EXCLUDED.record->'driverActionAudits') = 'array'
                          THEN EXCLUDED.record->'driverActionAudits'
                          ELSE '[]'::jsonb
                        END
                      ) AS incoming_reject_audit
                      WHERE jsonb_typeof(incoming_reject_audit) = 'object'
                        AND (incoming_reject_audit->>'action') = 'reject'
                        AND (incoming_reject_audit->>'driverId') = claim_driver_id
                        AND jsonb_typeof(incoming_reject_audit->'offerEpoch') = 'number'
                        AND (incoming_reject_audit->>'offerEpoch') ~ '^[0-9]+$'
                        AND (incoming_reject_audit->>'offerEpoch')::bigint = (claim_val->>'offerEpoch')::bigint
                    )
                  )
              )
            )
            AND NOT (
              EXCLUDED.status <> 'broadcasted'
              AND ${buildEffectiveOfferEpochSql("EXCLUDED.record", "EXCLUDED.status")} = ${buildEffectiveOfferEpochSql("ops.phase1_forwarded_orders.record", "ops.phase1_forwarded_orders.status")}
              AND jsonb_typeof(ops.phase1_forwarded_orders.record->'acceptRelayClaims') = 'object'
              AND EXISTS (
                SELECT 1
                FROM jsonb_each(ops.phase1_forwarded_orders.record->'acceptRelayClaims') AS existing_dispatched(claim_driver_id, claim_val)
                WHERE jsonb_typeof(claim_val) = 'object'
                  AND (claim_val->>'state') = 'dispatched'
                  AND jsonb_typeof(claim_val->'offerEpoch') = 'number'
                  AND (claim_val->>'offerEpoch') ~ '^[0-9]+$'
                  AND (claim_val->>'offerEpoch')::bigint = ${buildEffectiveOfferEpochSql("ops.phase1_forwarded_orders.record", "ops.phase1_forwarded_orders.status")}
                  AND NOT (
                    jsonb_typeof(EXCLUDED.record->'acceptRelayClaims') = 'object'
                    AND jsonb_typeof(EXCLUDED.record->'acceptRelayClaims'->claim_driver_id) = 'object'
                    AND (EXCLUDED.record->'acceptRelayClaims'->claim_driver_id->>'state') = 'dispatched'
                    AND jsonb_typeof(EXCLUDED.record->'acceptRelayClaims'->claim_driver_id->'offerEpoch') = 'number'
                    AND (EXCLUDED.record->'acceptRelayClaims'->claim_driver_id->>'offerEpoch') ~ '^[0-9]+$'
                    AND (EXCLUDED.record->'acceptRelayClaims'->claim_driver_id->>'offerEpoch')::bigint = (claim_val->>'offerEpoch')::bigint
                    AND (EXCLUDED.record->'acceptRelayClaims'->claim_driver_id->>'claimId') IS NOT DISTINCT FROM (claim_val->>'claimId')
                  )
              )
            )
        `,
        [
          order.mirrorOrderId,
          order.platformCode,
          order.externalOrderId,
          order.status,
          order.createdAt,
          order.updatedAt,
          JSON.stringify(order),
          ...(order.acceptedDriverId
            ? [driverAcceptanceLockKey(order.acceptedDriverId)]
            : []),
          ...(ack ? [ack, occupiedTaskStatuses] : []),
        ],
      );
      // rowCount === 0 happens when the row already existed and the
      // monotonicity/preservation WHERE guard above rejected the update
      // (an equal-or-newer timestamp, higher effective offerEpoch, or
      // existing driverActionAudits binding would be regressed, dropped, or
      // overwritten). Postgres resolves a 0-row conditional UPSERT without
      // throwing, so surfacing rowCount === 0 as an explicit error ensures
      // callers route it through honest-uncertain/markSyncFailed handling
      // instead of reporting silent success for an unapplied stale draft.
      if ((result.rowCount ?? 0) === 0) {
        throw new ForwardedOrderWriteConflictError(
          `forwarded order ${order.mirrorOrderId} write did not apply: canonical row already has newer timestamp, higher effective offerEpoch, or conflicting/protected driverActionAudits`,
        );
      }
    };

    const runAdapterHealthUpsert = async (adapter: AdapterHealthRecord) => {
      await queryRunner.query(
        `
          INSERT INTO ops.phase1_adapter_health (
            platform_code,
            status,
            last_checked_at,
            record
          ) VALUES (
            $1, $2, $3, $4::jsonb
          )
          ON CONFLICT (platform_code) DO UPDATE SET
            status = EXCLUDED.status,
            last_checked_at = EXCLUDED.last_checked_at,
            record = EXCLUDED.record
        `,
        [
          adapter.platformCode,
          adapter.status,
          adapter.lastCheckedAt,
          JSON.stringify(adapter),
        ],
      );
    };

    if (executor) {
      for (const order of changes.forwardedOrders ?? []) {
        await runOrderUpsert(order);
      }
      for (const adapter of changes.adapterHealth ?? []) {
        await runAdapterHealthUpsert(adapter);
      }
      return;
    }

    const writes: Promise<unknown>[] = [
      ...(changes.forwardedOrders ?? []).map((order) => runOrderUpsert(order)),
      ...(changes.adapterHealth ?? []).map((adapter) =>
        runAdapterHealthUpsert(adapter),
      ),
    ];

    // Promise.allSettled (not Promise.all): a batch must not report
    // done/failed until every one of its own writes has actually landed.
    // Fail-fast on the first rejection would let the still-pending writes
    // keep running in the background after the caller's per-order lock has
    // already been released on the error path, so a stale write from this
    // same batch could land after a later command's newer write and
    // resurrect expired data. Waiting for every settlement keeps the whole
    // batch's durable effect inside the critical section that held the lock.
    const settled = await Promise.allSettled(writes);
    const failures = settled.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failures.length > 0) {
      const detail = failures
        .map((failure) =>
          failure.reason instanceof Error
            ? failure.reason.message
            : String(failure.reason),
        )
        .join("; ");
      const message = `${failures.length}/${writes.length} forwarder persistence write(s) failed: ${detail}`;
      if (
        failures.every(
          (failure) =>
            failure.reason instanceof ForwardedOrderWriteConflictError,
        )
      ) {
        throw new ForwardedOrderWriteConflictError(message);
      }
      throw new Error(message);
    }
  }

  /**
   * Single-row readback used to recover canonical truth for a specific
   * mirror identity after an uncertain write (restart/reconciliation path),
   * rather than trusting an in-memory guess about whether a prior command
   * actually landed. Reuses the same existing table/columns as loadState and
   * persistChanges; this is not a new migration or schema.
   */
  async findOrderByIdentity(
    platformCode: ForwardedOrderRecord["platformCode"],
    externalOrderId: string,
  ): Promise<ForwardedOrderRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }

    const result = await this.databaseService!.query<JsonRecordRow>(
      `
        SELECT record
        FROM ops.phase1_forwarded_orders
        WHERE platform_code = $1 AND external_order_id = $2
        ORDER BY updated_at DESC, created_at DESC
        LIMIT 1
      `,
      [platformCode, externalOrderId],
    );

    const row = result.rows[0];
    return row
      ? this.parseRecord<ForwardedOrderRecord>(
          row.record,
          "ops.phase1_forwarded_orders",
        )
      : null;
  }

  async findOrderByMirrorId(
    mirrorOrderId: string,
    executor: Pick<DatabaseService, "query"> = this.databaseService!,
    lock = false,
  ): Promise<ForwardedOrderRecord | null> {
    if (!this.isEnabled() && executor === this.databaseService) {
      return null;
    }
    if (!executor) {
      return null;
    }

    const result = await executor.query<JsonRecordRow>(
      `
        SELECT record
        FROM ops.phase1_forwarded_orders
        WHERE mirror_order_id = $1
        LIMIT 1${lock ? " FOR UPDATE" : ""}
      `,
      [mirrorOrderId],
    );

    const row = result.rows[0];
    return row
      ? this.parseRecord<ForwardedOrderRecord>(
          row.record,
          "ops.phase1_forwarded_orders",
        )
      : null;
  }

  /**
   * Atomically claims the right to call the platform adapter's accept
   * endpoint for one (mirrorOrderId, offerEpoch, driverId) round, persisted
   * on the same canonical row `persistChanges` already writes (no new
   * table/migration). Every acquisition carries a unique `claimId` so
   * neither same-process concurrent callers (`instanceId`) nor a delayed
   * release from an expired prior acquisition can ever collide with a
   * newer holder.
   *
   * Claims start in `state: "claimed"` and transition to `state: "dispatched"`
   * right before `adapter.accept` is invoked (`markAcceptRelayDispatched`).
   * A `"dispatched"` claim is NEVER stale-reclaimed on timeout by a same-round
   * retry (`COALESCE(state, 'claimed') <> 'dispatched'`), preventing duplicate
   * external adapter dispatches when the writer is still awaiting adapter return.
   *
   * The conditional UPDATE's WHERE clause requires the ORDER's own live
   * status/round/candidate eligibility AND claim vacancy/staleness to hold
   * atomically in one SQL statement. In persistence mode, `rowCount === 0`
   * NEVER fails open to `"acquired"`: one authoritative readback classifies
   * the row as `"held_by_other"` (active non-stale or already-dispatched claim
   * for this round+driver), `"already_completed"` (already moved past
   * `broadcasted` with this driver accepted), or `"not_acquired"` (missing row,
   * round/candidate mismatch, other non-broadcasted state, or unexpected
   * zero-row CAS).
   */
  async claimAcceptRelay(input: {
    mirrorOrderId: string;
    offerEpoch: number;
    driverId: string;
    requestId: string;
    instanceId: string;
    claimId: string;
  }): Promise<
    "acquired" | "held_by_other" | "not_acquired" | "already_completed"
  > {
    if (!this.isEnabled()) {
      return "acquired";
    }
    const nowMs = Date.now();
    const claim: ForwardedOrderAcceptRelayClaim = {
      offerEpoch: input.offerEpoch,
      driverId: input.driverId,
      requestId: input.requestId,
      instanceId: input.instanceId,
      claimId: input.claimId,
      state: "claimed",
      dispatchedAt: null,
      claimedAt: new Date(nowMs).toISOString(),
    };
    const staleBefore = new Date(
      nowMs - ACCEPT_RELAY_CLAIM_STALE_AFTER_MS,
    ).toISOString();
    const result = await this.databaseService!.query(
      `
        UPDATE ops.phase1_forwarded_orders
        SET
          updated_at = GREATEST(updated_at + interval '1 millisecond', (($2::jsonb->>'claimedAt')::timestamptz)),
          record = jsonb_set(
            jsonb_set(
              CASE
                WHEN jsonb_typeof(record->'acceptRelayClaims') = 'object' THEN record
                ELSE jsonb_set(record, '{acceptRelayClaims}', '{}'::jsonb, true)
              END,
              ARRAY['acceptRelayClaims', $4::text],
              $2::jsonb,
              true
            ),
            '{updatedAt}',
            to_jsonb(
              to_char(
                GREATEST(updated_at + interval '1 millisecond', (($2::jsonb->>'claimedAt')::timestamptz)) AT TIME ZONE 'UTC',
                'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
              )
            ),
            true
          )
        WHERE mirror_order_id = $1
          AND status = 'broadcasted'
          AND ${buildEffectiveOfferEpochSql("record", "status")} = $3::bigint
          AND (record->'candidateDriverIds') ? $4::text
          AND (
            record->'acceptRelayClaims' IS NULL
            OR jsonb_typeof(record->'acceptRelayClaims') <> 'object'
            OR (record->'acceptRelayClaims'->$4::text) IS NULL
            OR jsonb_typeof(record->'acceptRelayClaims'->$4::text) <> 'object'
            OR NOT COALESCE(
              jsonb_typeof(record->'acceptRelayClaims'->$4::text->'offerEpoch') = 'number'
              AND (record->'acceptRelayClaims'->$4::text->>'offerEpoch') ~ '^[0-9]+$'
              AND (record->'acceptRelayClaims'->$4::text->>'offerEpoch')::bigint = $3::bigint,
              false
            )
            OR (record->'acceptRelayClaims'->$4::text->>'driverId') IS DISTINCT FROM $4::text
            OR (
              COALESCE(record->'acceptRelayClaims'->$4::text->>'state', 'claimed') <> 'dispatched'
              AND (
                (record->'acceptRelayClaims'->$4::text->>'claimedAt') IS NULL
                OR (record->'acceptRelayClaims'->$4::text->>'claimedAt')::timestamptz < $5::timestamptz
              )
            )
          )
          AND (
            record->'acceptRelayClaim' IS NULL
            OR jsonb_typeof(record->'acceptRelayClaim') <> 'object'
            OR NOT COALESCE(
              jsonb_typeof(record->'acceptRelayClaim'->'offerEpoch') = 'number'
              AND (record->'acceptRelayClaim'->>'offerEpoch') ~ '^[0-9]+$'
              AND (record->'acceptRelayClaim'->>'offerEpoch')::bigint = $3::bigint,
              false
            )
            OR (record->'acceptRelayClaim'->>'driverId') IS DISTINCT FROM $4::text
            OR (
              COALESCE(record->'acceptRelayClaim'->>'state', 'claimed') <> 'dispatched'
              AND (
                (record->'acceptRelayClaim'->>'claimedAt') IS NULL
                OR (record->'acceptRelayClaim'->>'claimedAt')::timestamptz < $5::timestamptz
              )
            )
          )
      `,
      [
        input.mirrorOrderId,
        JSON.stringify(claim),
        input.offerEpoch,
        input.driverId,
        staleBefore,
      ],
    );
    if ((result.rowCount ?? 0) > 0) {
      return "acquired";
    }
    const current = await this.findOrderByMirrorId(input.mirrorOrderId);
    if (!current) {
      return "not_acquired";
    }
    const orderRoundMatches =
      resolveEffectiveForwardedOfferEpoch(current) === input.offerEpoch;
    const candidateEligible = current.candidateDriverIds.includes(
      input.driverId,
    );
    if (!orderRoundMatches || !candidateEligible) {
      return "not_acquired";
    }
    if (current.status !== "broadcasted") {
      return current.acceptedDriverId === input.driverId
        ? "already_completed"
        : "not_acquired";
    }
    const currentClaim =
      current.acceptRelayClaims?.[input.driverId] ??
      (current.acceptRelayClaim?.driverId === input.driverId
        ? current.acceptRelayClaim
        : null);
    if (
      currentClaim &&
      currentClaim.offerEpoch === input.offerEpoch &&
      currentClaim.driverId === input.driverId &&
      (currentClaim.state === "dispatched" ||
        currentClaim.claimedAt >= staleBefore)
    ) {
      return "held_by_other";
    }
    return "not_acquired";
  }

  /**
   * Atomically promotes our own `"claimed"` accept relay claim to `"dispatched"`
   * while verifying the order is still `broadcasted`, on `offerEpoch`, has
   * `driverId` in `candidateDriverIds`, and we still hold the exact `claimId`.
   * Returns the updated canonical `ForwardedOrderRecord` when committed, or
   * `null` if any precondition or claim ownership changed concurrently.
   */
  async markAcceptRelayDispatched(
    input: {
      mirrorOrderId: string;
      offerEpoch: number;
      driverId: string;
      instanceId: string;
      claimId: string;
      dispatchedAt: string;
    },
    executor: Pick<DatabaseService, "query"> = this.databaseService!,
  ): Promise<ForwardedOrderRecord | null> {
    if (!this.isEnabled() && executor === this.databaseService) {
      return null;
    }
    if (!executor) {
      return null;
    }
    const result = await executor.query<JsonRecordRow>(
      `
        UPDATE ops.phase1_forwarded_orders
        SET
          updated_at = GREATEST(updated_at + interval '1 millisecond', $6::timestamptz),
          record = jsonb_set(
            jsonb_set(
              record,
              ARRAY['acceptRelayClaims', $4::text],
              (record->'acceptRelayClaims'->$4::text) || jsonb_build_object(
                'state', 'dispatched',
                'dispatchedAt', $6::text
              ),
              true
            ),
            '{updatedAt}',
            to_jsonb(
              to_char(
                GREATEST(updated_at + interval '1 millisecond', $6::timestamptz) AT TIME ZONE 'UTC',
                'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
              )
            ),
            true
          )
        WHERE mirror_order_id = $1
          AND status = 'broadcasted'
          AND ${buildEffectiveOfferEpochSql("record", "status")} = $3::bigint
          AND (record->'candidateDriverIds') ? $4::text
          AND jsonb_typeof(record->'acceptRelayClaims') = 'object'
          AND jsonb_typeof(record->'acceptRelayClaims'->$4::text) = 'object'
          AND (record->'acceptRelayClaims'->$4::text->>'instanceId') = $2::text
          AND jsonb_typeof(record->'acceptRelayClaims'->$4::text->'offerEpoch') = 'number'
          AND (record->'acceptRelayClaims'->$4::text->>'offerEpoch') ~ '^[0-9]+$'
          AND (record->'acceptRelayClaims'->$4::text->>'offerEpoch')::bigint = $3::bigint
          AND (record->'acceptRelayClaims'->$4::text->>'driverId') = $4::text
          AND (record->'acceptRelayClaims'->$4::text->>'claimId') = $5::text
          AND COALESCE(record->'acceptRelayClaims'->$4::text->>'state', 'claimed') <> 'dispatched'
        RETURNING record
      `,
      [
        input.mirrorOrderId,
        input.instanceId,
        input.offerEpoch,
        input.driverId,
        input.claimId,
        input.dispatchedAt,
      ],
    );
    const row = result.rows[0];
    return row
      ? this.parseRecord<ForwardedOrderRecord>(
          row.record,
          "ops.phase1_forwarded_orders",
        )
      : null;
  }

  /**
   * Best-effort release of OUR OWN accept-relay claim, used when a
   * post-claim re-check invalidates an in-flight accept before adapter
   * dispatch. The WHERE clause requires every possession field of the claim
   * to still match the exact acquisition (`instanceId` + `offerEpoch` +
   * `driverId` + `claimId`) AND `state <> 'dispatched'`, so neither a
   * delayed release from an earlier expired acquisition nor a pre-dispatch
   * cleanup can ever clear a newer holder's or already-dispatched claim.
   */
  async releaseAcceptRelayClaim(
    input: {
      mirrorOrderId: string;
      offerEpoch: number;
      driverId: string;
      instanceId: string;
      claimId: string;
    },
    executor: Pick<DatabaseService, "query"> = this.databaseService!,
  ): Promise<void> {
    if (!this.isEnabled() && executor === this.databaseService) {
      return;
    }
    if (!executor) {
      return;
    }
    await executor.query(
      `
        UPDATE ops.phase1_forwarded_orders
        SET record = CASE
          WHEN jsonb_typeof(record->'acceptRelayClaim') = 'object'
            AND (record->'acceptRelayClaim'->>'claimId') = $5
          THEN (record #- ARRAY['acceptRelayClaims', $4::text]) - 'acceptRelayClaim'
          ELSE record #- ARRAY['acceptRelayClaims', $4::text]
        END
        WHERE mirror_order_id = $1
          AND jsonb_typeof(record->'acceptRelayClaims') = 'object'
          AND jsonb_typeof(record->'acceptRelayClaims'->$4::text) = 'object'
          AND (record->'acceptRelayClaims'->$4::text->>'instanceId') = $2::text
          AND jsonb_typeof(record->'acceptRelayClaims'->$4::text->'offerEpoch') = 'number'
          AND (record->'acceptRelayClaims'->$4::text->>'offerEpoch') ~ '^[0-9]+$'
          AND (record->'acceptRelayClaims'->$4::text->>'offerEpoch')::bigint = $3::bigint
          AND (record->'acceptRelayClaims'->$4::text->>'driverId') = $4::text
          AND (record->'acceptRelayClaims'->$4::text->>'claimId') = $5::text
          AND COALESCE(record->'acceptRelayClaims'->$4::text->>'state', 'claimed') <> 'dispatched'
      `,
      [
        input.mirrorOrderId,
        input.instanceId,
        input.offerEpoch,
        input.driverId,
        input.claimId,
      ],
    );
  }

  reportPersistenceFailure(error: unknown, context: string) {
    const detail = error instanceof Error ? error.message : String(error);
    this.logger.warn(
      `Forwarder persistence skipped during ${context}: ${detail}`,
    );
  }

  private parseRecord<T>(record: unknown, source: string): T {
    if (!record || typeof record !== "object") {
      throw new Error(`Invalid persisted record loaded from ${source}`);
    }

    return record as T;
  }
}
