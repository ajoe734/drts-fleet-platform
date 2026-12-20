import type {
  AddressPayload,
  DispatchCandidate,
  DriverLocationSnapshot,
} from "@drts/contracts";
import type { DatabaseService } from "../../common/db";

export interface DispatchLocationRow {
  lat: number;
  lng: number;
  accuracy_m: number | null;
  recorded_at: Date;
  updated_at: Date;
}

export function dispatchLocation(
  driverId: string,
  row: DispatchLocationRow,
): DriverLocationSnapshot {
  return {
    driverId,
    lat: row.lat,
    lng: row.lng,
    accuracyM: row.accuracy_m,
    recordedAt: row.recorded_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function lockDispatchLocation(
  tx: Pick<DatabaseService, "query">,
  driverId: string,
) {
  const { rows } = await tx.query<DispatchLocationRow>(
    `SELECT lat, lng, accuracy_m, recorded_at, updated_at
       FROM ops.phase1_driver_locations WHERE driver_id = $1 FOR SHARE`,
    [driverId],
  );
  return rows[0] ? dispatchLocation(driverId, rows[0]) : null;
}

// Same thresholds as RuntimeEligibilityEvaluator and driver tracking. A
// replayed offline upload must pass both device and server freshness checks.
const FRESHNESS_MS = 90_000;
const MAX_ACCURACY_M = 100;
const EARTH_RADIUS_KM = 6371;

function validCoordinates(point: {
  lat?: number | null;
  lng?: number | null;
}): point is { lat: number; lng: number } {
  return (
    typeof point.lat === "number" &&
    Math.abs(point.lat) <= 90 &&
    typeof point.lng === "number" &&
    Math.abs(point.lng) <= 180
  );
}

function validAccuracy(metres?: number | null) {
  return (
    metres == null ||
    (Number.isFinite(metres) && metres >= 0 && metres <= MAX_ACCURACY_M)
  );
}

export function withinOwnedDispatchRadius(
  pickup: AddressPayload,
  candidate: Pick<DispatchCandidate, "driverId" | "currentLocation">,
  maxAcceptRadius?: number | null,
) {
  const location = candidate.currentLocation;
  const radius = maxAcceptRadius ?? 5;
  const now = Date.now();
  const fresh = (timestamp: string) => {
    const age = now - Date.parse(timestamp);
    return age >= 0 && age <= FRESHNESS_MS;
  };
  // The pickup is a fixed order address, including on a reservation. Do
  // not treat its selection time as a live driver heartbeat.
  if (
    !Number.isFinite(radius) ||
    radius <= 0 ||
    radius > 200 ||
    !validCoordinates(pickup) ||
    [pickup, pickup.coordinateProvenance].some(
      (point) =>
        point &&
        (point.coordinateSource === "legacy_text" ||
          point.geocodeConfidence === "unknown" ||
          point.geocodeConfidence === "approximate" ||
          !validAccuracy(point.coordinateAccuracyM)),
    ) ||
    !location ||
    location.driverId !== candidate.driverId ||
    !validCoordinates(location) ||
    !validAccuracy(location.accuracyM) ||
    !fresh(location.recordedAt) ||
    !fresh(location.updatedAt)
  )
    return false;

  const rad = Math.PI / 180;
  const a =
    Math.sin(((pickup.lat - location.lat) * rad) / 2) ** 2 +
    Math.cos(location.lat * rad) *
      Math.cos(pickup.lat * rad) *
      Math.sin(((pickup.lng - location.lng) * rad) / 2) ** 2;
  const distance = 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(Math.min(1, a)));
  // Allow only floating point noise at the inclusive boundary.
  return distance <= radius + 1e-9;
}
