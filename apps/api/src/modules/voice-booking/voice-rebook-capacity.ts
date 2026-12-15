import type {
  BookingQualification,
  BookingRequirements,
  VehicleEligibilityMatrixRecord,
} from "@drts/contracts";
import type { ServiceProductService } from "../service-product/service-product.service";
import type { VoiceQueryExecutor } from "./voice-booking.repository";
import { bookingRequirementFailures } from "../vehicle-eligibility/booking-requirements";
import type { VehicleEligibilityRepository } from "../vehicle-eligibility/vehicle-eligibility.repository";
import type { VehicleEligibilityService } from "../vehicle-eligibility/vehicle-eligibility.service";

// V0027 allows an insert for a previously absent product type (including
// a runtime default). Hold both catalogs stable across the product service's
// authoritative reads on pooled connections and the voice transaction.
export async function lockRebookProducts(tx: VoiceQueryExecutor) {
  await tx.query(
    "LOCK TABLE ops.phase1_service_products, ops.runtime_profile_service_product_policies IN SHARE MODE",
  );
}

export interface CapacitySources {
  products?: ServiceProductService;
  vehicleEligibility?: VehicleEligibilityService;
  vehicleMatrix?: Pick<VehicleEligibilityRepository, "loadAll">;
}

// A dispatch refresh contains only registered vehicles. Take a new,
// request-local copy of all persisted revisions instead. A missing reader,
// an empty matrix or an unavailable store provides no proof of capacity.
export async function readCapacity(
  sources: CapacitySources | undefined,
  tx?: VoiceQueryExecutor,
) {
  const vehicles = sources?.vehicleEligibility;
  if (!vehicles || !sources?.vehicleMatrix) return null;
  // V0025 revisions can be inserted as well as amended or replaced. Row
  // locks alone miss a new revision. SHARE permits simultaneous readers and
  // conflicts with both amendMatrix and replaceAll through the outer commit.
  // Use a separate SELECT after the lock wait for a fresh READ COMMITTED view.
  if (tx) {
    await tx.query(
      "LOCK TABLE admin.phase1_vehicle_eligibility_matrix IN SHARE MODE",
    );
    const { rows } = await tx.query<{ record: VehicleEligibilityMatrixRecord }>(
      `SELECT record FROM admin.phase1_vehicle_eligibility_matrix
       ORDER BY license_type ASC, effective_from DESC, updated_at DESC`,
    );
    return rows.length
      ? { vehicles, matrix: rows.map((row) => row.record) }
      : null;
  }
  const matrix = await sources.vehicleMatrix.loadAll().catch(() => null);
  return matrix?.length ? { vehicles, matrix } : null;
}

type Trip = Pick<BookingQualification, "serviceProductCode" | "requestedAt">;
type CapacityRequest = {
  bookingRequirements: BookingRequirements;
  bookingQualification: Trip;
};

// Select the effective revision before testing capacity. A superseded,
// roomier revision of the same license cannot rescue an ineligible one.
function revisionAt(rows: VehicleEligibilityMatrixRecord[], at: number) {
  let selected: VehicleEligibilityMatrixRecord | undefined;
  for (const row of rows) {
    const from = Date.parse(row.effectiveFrom);
    if (
      row.active &&
      from <= at &&
      (row.effectiveUntil === null || Date.parse(row.effectiveUntil) > at) &&
      (!selected || from > Date.parse(selected.effectiveFrom))
    )
      selected = row;
  }
  return selected;
}

// Feasibility by license class, not a reservation of a particular car.
// The same class must be available now and at pickup. Future capacity
// cannot be used early, nor can today's limits override a scheduled change.
export function hasBookingCapacity(
  snapshot: Awaited<ReturnType<typeof readCapacity>>,
  { bookingQualification: trip, bookingRequirements }: CapacityRequest,
) {
  const code = trip.serviceProductCode;
  if (!snapshot) return false;
  const { vehicles, matrix } = snapshot;
  const product = vehicles.getRuntimeServiceProductDefinition(code);
  if (!product?.active) return false;
  const now = Date.now();
  const pickup = Math.max(now, Date.parse(trip.requestedAt));
  return product.allowedLicenseTypes.some((license) => {
    const rows = matrix.filter((row) => row.licenseType === license);
    return [now, pickup].every((at) => {
      const row = revisionAt(rows, at);
      return (
        !!row &&
        row.supportedProducts.includes(code) &&
        (!product.meterRequired || row.taxiMeterRequired) &&
        (!product.fixedFareAllowed || row.fixedFareAllowed) &&
        bookingRequirementFailures(bookingRequirements, row).length === 0
      );
    });
  });
}
