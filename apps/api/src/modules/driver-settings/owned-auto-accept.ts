import type {
  AutonomousDispatchOfferResult,
  DriverAcceptTaskCommand,
  DriverLocationSnapshot,
} from "@drts/contracts";
import { PLATFORM_CODE_FORWARDER_SANDBOX } from "@drts/contracts";
import type { DatabaseService } from "../../common/db";
import { driverAcceptanceLockKey } from "./driver-acceptance-lock";
import {
  dispatchLocation,
  type DispatchLocationRow,
} from "./owned-dispatch-radius";

// Only constructed by the server after creating an autonomous offer. A JSON
// command submitted to the driver's manual accept endpoint cannot opt into it.
export class OwnedAutoAcceptCommand implements DriverAcceptTaskCommand {
  readonly acceptedAt = new Date().toISOString();
  constructor(readonly offer: Readonly<AutonomousDispatchOfferResult>) {}
}

// The settings, assignment and order locks are already held. Tie the latest
// canonical position to its actual device event, shift and binding, not a
// different upload (including a delayed offline upload) for the same driver.
export async function lockOwnedAvailability(
  tx: Pick<DatabaseService, "query">,
  driverId: string,
  vehicleId: string,
): Promise<DriverLocationSnapshot | null> {
  // Read in a subsequent statement so that a mirror committed while we
  // waited for this driver is visible under READ COMMITTED.
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    driverAcceptanceLockKey(driverId),
  ]);
  const { rows } = await tx.query<DispatchLocationRow>(
    `SELECT loc.lat, loc.lng, loc.accuracy_m, loc.recorded_at, loc.updated_at
       FROM ops.phase1_driver_locations loc
       JOIN reg.phase1_registry_drivers driver
         ON driver.driver_id = loc.driver_id AND driver.work_state = 'available'
       JOIN telemetry.driver_location_events event
         ON event.driver_id = loc.driver_id AND event.recorded_at = loc.recorded_at
        AND event.received_at = loc.updated_at
       JOIN iam.driver_device_bindings binding
         ON binding.driver_id = loc.driver_id AND binding.device_id = event.device_id
       JOIN ops.phase1_driver_shifts shift ON shift.driver_id = loc.driver_id
      WHERE loc.driver_id = $1 AND event.work_state = 'available'
        AND event.network_type <> 'offline' AND event.task_id IS NULL
        AND (event.vehicle_id IS NULL OR event.vehicle_id = $2)
        AND binding.status = 'active' AND binding.revoked_at IS NULL
        AND binding.issued_at <= event.recorded_at
        AND shift.status = 'active' AND shift.clock_out_at IS NULL
        AND shift.clock_in_at <= event.recorded_at
        AND (shift.vehicle_id IS NULL OR shift.vehicle_id = $2)
      FOR SHARE OF loc, binding, shift, driver`,
    [driverId, vehicleId],
  );
  const row = rows[0];
  if (rows.length !== 1 || !row) return null;
  // Lock all existing rows, including online rows which could become busy
  // between the presence check and the assignment transition.
  const presence = await tx.query<{ online_status: string }>(
    `SELECT online_status FROM ops.phase1_platform_presence
      WHERE driver_id = $1 AND platform_code <> $2
      ORDER BY platform_code FOR SHARE`,
    [driverId, PLATFORM_CODE_FORWARDER_SANDBOX],
  );
  if (presence.rows.some((row) => row.online_status === "busy")) return null;
  // A broadcast alone conveys no driver acceptance. Provider status remains
  // authoritative for a mirror with an accepted driver.
  const mirrors = await tx.query<{ status: string; driver_id: string | null }>(
    `SELECT status, record->>'acceptedDriverId' AS driver_id
       FROM ops.phase1_forwarded_orders
      WHERE status IN ('broadcasted','accept_pending','confirmed_by_platform','sync_failed')
        AND (record->>'acceptedDriverId' = $1 OR record->'candidateDriverIds' ? $1)
      ORDER BY mirror_order_id FOR SHARE`,
    [driverId],
  );
  if (mirrors.rows.some((mirror) => mirror.driver_id === driverId)) return null;
  return dispatchLocation(driverId, row);
}
