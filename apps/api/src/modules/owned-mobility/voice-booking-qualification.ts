import type {
  BookingQualification,
  BookingRequirements,
  OwnedOrderRecord,
} from "@drts/contracts";
import { ApiRequestError } from "../../common/api-envelope";
import { computePayloadHash } from "../../common/idempotency/canonical-json";
import { assertAutonomousServiceArea } from "../service-area/autonomous-service-area";
import { validateBookingRequirements } from "../vehicle-eligibility/booking-requirements";

export interface QualifiedVoiceBookingSnapshot {
  bookingRequirements: BookingRequirements;
  bookingQualification: BookingQualification;
}

// Only the rebooking confirmation can supply this after checking the original
// order and grant. Symbol keys cannot come from tool JSON and do not survive
// the structured clone into the persisted order.
export const verifiedRebookPassengerHash = Symbol(
  "verifiedRebookPassengerHash",
);

type VoiceOrder = OwnedOrderRecord & {
  [verifiedRebookPassengerHash]?: string;
};

function qualifiedPassenger(
  order: VoiceOrder,
  contact: BookingRequirements["passengerContact"],
): OwnedOrderRecord["passenger"] {
  const verifiedHash = order[verifiedRebookPassengerHash];
  if (!verifiedHash) return { ...contact };

  const { passengerId, roles } = order.passenger;
  const passenger = {
    ...contact,
    ...(passengerId != null ? { passengerId } : {}),
    ...(roles?.length ? { roles: [...roles] } : {}),
  };
  // Reconstruct from the confirmed contact. A changed name or phone must
  // never acquire the identity of the passenger on the cancelled order.
  if (
    roles?.some((role) => role !== "passenger") ||
    computePayloadHash(passenger) !== verifiedHash
  )
    throw new ApiRequestError(
      409,
      "VOICE_PRODUCT_HANDOFF_REQUIRED",
      "The confirmed passenger does not match the authorized original order.",
    );
  return passenger;
}

/** Pure mapping for the shared voice UoW/receipt writer (UV-EXEC-015).
 * Consume only the server's current, confirmed draft snapshot; this is not a
 * public command or an alternative order-creation transaction. */
export function applyVoiceBookingQualification(
  order: VoiceOrder,
  snapshot: QualifiedVoiceBookingSnapshot,
): OwnedOrderRecord {
  const qualification = snapshot.bookingQualification;
  const isRealtime =
    order.dispatchSemantics === "realtime" &&
    (!order.serviceProductCode ||
      order.serviceProductCode === "taxi_realtime") &&
    qualification.serviceProductCode === "taxi_realtime" &&
    qualification.timingMode === "on_demand" &&
    !order.reservationWindowStart &&
    !order.reservationWindowEnd;
  const isScheduledReservation =
    order.dispatchSemantics === "reservation" &&
    (!order.serviceProductCode ||
      order.serviceProductCode === "taxi_reservation") &&
    qualification.serviceProductCode === "taxi_reservation" &&
    qualification.timingMode === "scheduled" &&
    Number.isFinite(Date.parse(qualification.requestedAt));
  if (
    order.orderDomain !== "owned" ||
    order.orderSource !== "phone" ||
    order.serviceBucket !== "standard_taxi" ||
    order.operatingAuthorizationId ||
    (order.runtimeProfileCode &&
      order.runtimeProfileCode !== "ordinary_taxi") ||
    qualification.runtimeProfileCode !== "ordinary_taxi" ||
    (!isRealtime && !isScheduledReservation)
  ) {
    throw new ApiRequestError(
      409,
      "VOICE_PRODUCT_HANDOFF_REQUIRED",
      "Qualification cannot convert another product or reservation to immediate taxi.",
    );
  }
  if (
    !Number.isFinite(Date.parse(qualification.validUntil)) ||
    Date.parse(qualification.validUntil) <= Date.now()
  )
    throw new ApiRequestError(
      409,
      "VOICE_QUALIFICATION_STALE",
      "Revalidate the booking draft before creating an order.",
    );
  assertAutonomousServiceArea(qualification.serviceArea);
  const bookingRequirements = validateBookingRequirements(
    snapshot.bookingRequirements,
  );
  return {
    ...structuredClone(order),
    bookingRequirements,
    bookingQualification: structuredClone(qualification),
    runtimeProfileCode: "ordinary_taxi",
    serviceProductCode: qualification.serviceProductCode,
    timingMode: qualification.timingMode,
    pickup: structuredClone(qualification.pickup.address),
    dropoff: structuredClone(qualification.dropoff.address),
    passenger: qualifiedPassenger(order, bookingRequirements.passengerContact),
    luggageCount: bookingRequirements.luggageCount,
  };
}
