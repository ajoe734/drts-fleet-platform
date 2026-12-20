// Owned dispatch and provider mirrors compete for the same driver, even
// when there is no mirror or presence row to lock yet.
export function driverAcceptanceLockKey(driverId: string) {
  return `dispatch-driver-acceptance:${driverId}`;
}

import type { DatabaseService } from "../../common/db";
import type { DriverTaskStatus } from "@drts/contracts";

export const occupiedTaskStatuses: readonly DriverTaskStatus[] = [
  "accepted", "enroute_pickup", "arrived_pickup", "on_trip", "proof_pending",
];

export async function lockDriverAcceptance(
  tx: Pick<DatabaseService, "query">,
  driverId: string,
) {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    driverAcceptanceLockKey(driverId),
  ]);
}

// This must be a separate statement after the lock. Under READ COMMITTED
// a waiter then sees the owned task committed by the previous lock holder.
export async function lockAndCheckOwnedTrip(
  tx: Pick<DatabaseService, "query">,
  driverId: string,
) {
  await lockDriverAcceptance(tx, driverId);
  const result = await tx.query(
    `SELECT task_id FROM ops.phase1_driver_tasks
      WHERE record->>'driverId' = $1 AND status = ANY($2::text[])
        AND COALESCE(NULLIF(BTRIM(record->>'sourcePlatform'), ''), 'drts') = 'drts'
      LIMIT 1`,
    [driverId, occupiedTaskStatuses],
  );
  return result.rows.length > 0;
}
