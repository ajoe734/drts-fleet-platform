import type {
  BookingQualification,
  BookingRequirements,
  VehicleEligibilityMatrixRecord,
} from "@drts/contracts";
import { bookingRequirementFailures } from "../vehicle-eligibility/booking-requirements";
import type { VehicleEligibilityService } from "../vehicle-eligibility/vehicle-eligibility.service";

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
  vehicles: VehicleEligibilityService | undefined,
  { bookingQualification: trip, bookingRequirements }: CapacityRequest,
) {
  const code = trip.serviceProductCode;
  const product = vehicles?.getRuntimeServiceProductDefinition(code);
  if (!vehicles || !product?.active) return false;
  const now = Date.now();
  const pickup = Math.max(now, Date.parse(trip.requestedAt));
  const matrix = vehicles.listMatrix();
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
