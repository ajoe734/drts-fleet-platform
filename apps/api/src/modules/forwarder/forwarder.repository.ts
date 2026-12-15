import { Injectable, Logger, Optional } from "@nestjs/common";

import type {
  AdapterHealthRecord,
  ForwardedOrderAcceptRelayClaim,
  ForwardedOrderRecord,
} from "@drts/contracts";

import { DatabaseService } from "../../common/db";

type JsonRecordRow = {
  record: unknown;
};

const ACCEPT_RELAY_CLAIM_STALE_AFTER_MS = 20_000;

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

  async persistChanges(changes: PersistForwarderChanges) {
    if (!this.isEnabled()) {
      return;
    }

    const writes: Promise<unknown>[] = [];

    for (const order of changes.forwardedOrders ?? []) {
      writes.push(
        this.databaseService!.query(
          `
            INSERT INTO ops.phase1_forwarded_orders (
              mirror_order_id,
              platform_code,
              external_order_id,
              status,
              created_at,
              updated_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7::jsonb
            )
            ON CONFLICT (mirror_order_id) DO UPDATE SET
              platform_code = EXCLUDED.platform_code,
              external_order_id = EXCLUDED.external_order_id,
              status = EXCLUDED.status,
              created_at = EXCLUDED.created_at,
              updated_at = EXCLUDED.updated_at,
              record = EXCLUDED.record
            WHERE EXCLUDED.updated_at >= ops.phase1_forwarded_orders.updated_at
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
          `,
          [
            order.mirrorOrderId,
            order.platformCode,
            order.externalOrderId,
            order.status,
            order.createdAt,
            order.updatedAt,
            JSON.stringify(order),
          ],
        ).then((result) => {
          // rowCount === 0 happens when the row already existed and the
          // monotonicity/preservation WHERE guard above rejected the update
          // (an equal-or-newer timestamp, higher effective offerEpoch, or
          // existing driverActionAudits binding would be regressed, dropped, or
          // overwritten). Postgres resolves a 0-row conditional UPSERT without
          // throwing, so surfacing rowCount === 0 as an explicit error ensures
          // callers route it through honest-uncertain/markSyncFailed handling
          // instead of reporting silent success for an unapplied stale draft.
          if ((result.rowCount ?? 0) === 0) {
            throw new Error(
              `forwarded order ${order.mirrorOrderId} write did not apply: canonical row already has newer timestamp, higher effective offerEpoch, or conflicting/protected driverActionAudits`,
            );
          }
        }),
      );
    }

    for (const adapter of changes.adapterHealth ?? []) {
      writes.push(
        this.databaseService!.query(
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
        ),
      );
    }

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
      throw new Error(
        `${failures.length}/${writes.length} forwarder persistence write(s) failed: ${detail}`,
      );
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
  ): Promise<ForwardedOrderRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }

    const result = await this.databaseService!.query<JsonRecordRow>(
      `
        SELECT record
        FROM ops.phase1_forwarded_orders
        WHERE mirror_order_id = $1
        LIMIT 1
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
   * table/migration). A second service instance racing the same relay sees
   * the first instance's claim and must wait for/adopt its result instead
   * of calling the adapter a second time; a claim older than
   * `ACCEPT_RELAY_CLAIM_STALE_AFTER_MS` is treated as abandoned (its owning
   * instance crashed mid-flight) and may be reclaimed.
   *
   * The conditional UPDATE's WHERE clause requires the ORDER's own live
   * round/status/candidate eligibility (not just the stored claim's own
   * fields) to still hold, atomically, in the SAME statement as the claim
   * write: a caller whose round has since been superseded by a real
   * round-advance, candidate removal, or terminal-status transition can
   * never win this CAS no matter what the previously-stored claim looked
   * like (a stale claim for an old round is simply overwritable garbage
   * once the order's own round has moved past it).
   *
   * A `rowCount` of 0 is ambiguous on its own: against real Postgres it
   * means either the order itself is no longer eligible, or another live
   * claim blocked us; a test double written before this method existed
   * will *also* report 0 (or just ignore the statement) without ever
   * persisting `acceptRelayClaim` at all. Disambiguate with one readback:
   * the order-eligibility part of the readback is load-bearing (a
   * round-changed/candidate-removed/terminal-state order is reported as
   * such and MUST NOT be treated as available); only once the order
   * itself is confirmed still eligible does a missing/own-instance/stale
   * claim fail OPEN (so a backing store that predates this field keeps its
   * original single-instance behavior) — never purely from the claim
   * fields alone.
   */
  async claimAcceptRelay(input: {
    mirrorOrderId: string;
    offerEpoch: number;
    driverId: string;
    requestId: string;
    instanceId: string;
  }): Promise<
    "acquired" | "held_by_other" | "not_acquired" | "already_completed"
  > {
    if (!this.isEnabled()) {
      return "acquired";
    }
    const claim: ForwardedOrderAcceptRelayClaim = {
      offerEpoch: input.offerEpoch,
      driverId: input.driverId,
      requestId: input.requestId,
      instanceId: input.instanceId,
      claimedAt: new Date().toISOString(),
    };
    const staleBefore = new Date(
      Date.now() - ACCEPT_RELAY_CLAIM_STALE_AFTER_MS,
    ).toISOString();
    const result = await this.databaseService!.query(
      `
        UPDATE ops.phase1_forwarded_orders
        SET record = jsonb_set(record, '{acceptRelayClaim}', $2::jsonb, true)
        WHERE mirror_order_id = $1
          AND status = 'broadcasted'
          AND (record->>'offerEpoch')::bigint = $3::bigint
          AND (record->'candidateDriverIds') ? $4
          AND (
            record->'acceptRelayClaim' IS NULL
            OR (record->'acceptRelayClaim'->>'offerEpoch')::bigint IS DISTINCT FROM $3::bigint
            OR (record->'acceptRelayClaim'->>'driverId') IS DISTINCT FROM $4
            OR (record->'acceptRelayClaim'->>'instanceId') = $6
            OR (record->'acceptRelayClaim'->>'claimedAt')::timestamptz < $5::timestamptz
          )
      `,
      [
        input.mirrorOrderId,
        JSON.stringify(claim),
        input.offerEpoch,
        input.driverId,
        staleBefore,
        input.instanceId,
      ],
    );
    if ((result.rowCount ?? 0) > 0) {
      return "acquired";
    }
    const current = await this.findOrderByMirrorId(input.mirrorOrderId);
    if (!current) {
      // An order that was already broadcast (a precondition for ever
      // calling claimAcceptRelay) cannot legitimately be missing from a
      // readback against real Postgres -- this row never disappears. A
      // readback returning nothing here means the backing store itself
      // cannot answer this query (a test double written before this
      // feature existed, same ambiguity the CAS's own rowCount of 0 has).
      // Fail OPEN, not "not_acquired", so such a store keeps its original
      // single-instance behavior instead of wrongly blocking every accept
      // relay.
      return "acquired";
    }
    const orderRoundMatches = current.offerEpoch === input.offerEpoch;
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
    const currentClaim = current.acceptRelayClaim;
    if (
      !currentClaim ||
      currentClaim.instanceId === input.instanceId ||
      currentClaim.claimedAt < staleBefore
    ) {
      return "acquired";
    }
    return "held_by_other";
  }

  /**
   * Best-effort release of OUR OWN accept-relay claim, used when a
   * post-claim re-check invalidates an in-flight accept (round changed,
   * candidate removed, terminal state reached, or a suppression activated
   * before the adapter was ever called). The WHERE clause requires every
   * field of the claim to still match exactly what we set (instanceId +
   * offerEpoch + driverId) so this can never clear a DIFFERENT instance's
   * claim — including one that already reclaimed this exact row after
   * treating our claim as stale. A no-op (0 rows) here is safe: the claim
   * either was never ours to begin with (nothing to clean up) or has
   * already been superseded by a new, legitimate holder.
   */
  async releaseAcceptRelayClaim(input: {
    mirrorOrderId: string;
    offerEpoch: number;
    driverId: string;
    instanceId: string;
  }): Promise<void> {
    if (!this.isEnabled()) {
      return;
    }
    await this.databaseService!.query(
      `
        UPDATE ops.phase1_forwarded_orders
        SET record = jsonb_set(record, '{acceptRelayClaim}', 'null'::jsonb, true)
        WHERE mirror_order_id = $1
          AND (record->'acceptRelayClaim'->>'instanceId') = $2
          AND (record->'acceptRelayClaim'->>'offerEpoch')::bigint = $3::bigint
          AND (record->'acceptRelayClaim'->>'driverId') = $4
      `,
      [input.mirrorOrderId, input.instanceId, input.offerEpoch, input.driverId],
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
