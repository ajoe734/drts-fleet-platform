import { randomUUID } from "node:crypto";
import type { OwnedOrderRecord } from "@drts/contracts";
import {
  applyVoiceBookingQualification,
  type QualifiedVoiceBookingSnapshot,
} from "./voice-booking-qualification";

/** Matches assertValidScheduledWindowIso and OwnedMobilityService.getReservationWindowMinutes(). */
export const VOICE_RESERVATION_WINDOW_MINUTES = 30;

/**
 * Taxi reservations close for changes and cancellation this long before
 * pickup (docs/02-architecture/dispatch-orchestration-model.md). Business
 * dispatch has its own windows per product, see
 * OwnedMobilityService.computeBookingWindows().
 */
export const TAXI_RESERVATION_CUTOFF_MINUTES = 30;

/** Deadlines of a taxi reservation. A realtime order (no pickup time) has none. */
export function resolveTaxiReservationDeadlines(
  scheduledPickupAt: string | null | undefined,
): Pick<OwnedOrderRecord, "modifiableUntil" | "cancelableUntil"> {
  const pickupMs = scheduledPickupAt ? Date.parse(scheduledPickupAt) : NaN;
  const deadline = Number.isFinite(pickupMs)
    ? new Date(
        pickupMs - TAXI_RESERVATION_CUTOFF_MINUTES * 60_000,
      ).toISOString()
    : null;
  return { modifiableUntil: deadline, cancelableUntil: deadline };
}

export type VoiceReservationHoldFields = Pick<
  OwnedOrderRecord,
  "reservationHoldStatus" | "reservationHoldId" | "reservationHoldExpiresAt"
>;

/** Derives the reservation pickup window from a server-confirmed timing snapshot. */
export function resolveVoiceReservationWindow(
  timingMode: "on_demand" | "scheduled",
  requestedAt: string | null | undefined,
): {
  reservationWindowStart: string | null;
  reservationWindowEnd: string | null;
} {
  if (timingMode !== "scheduled" || !requestedAt) {
    return {
      reservationWindowStart: null,
      reservationWindowEnd: null,
    };
  }
  const startMs = Date.parse(requestedAt);
  if (!Number.isFinite(startMs)) {
    return {
      reservationWindowStart: null,
      reservationWindowEnd: null,
    };
  }
  return {
    reservationWindowStart: new Date(startMs).toISOString(),
    reservationWindowEnd: new Date(
      startMs + VOICE_RESERVATION_WINDOW_MINUTES * 60_000,
    ).toISOString(),
  };
}

/**
 * Shared pure helper determining reservation hold state across
 * `prepareVoiceOrder`, `create_booking` (including rebook), and `change_booking`.
 *
 * Uses `reservationWindowEnd` (falling back to `reservationWindowStart`) to
 * match the `taxi_reservation` creation path (`owned-mobility.service.ts:1440-1442`)
 * while leaving `RESERVATION_HOLD_VALID_TRANSITIONS` and status guards intact.
 *
 * When an already-dispatched `on_demand` order (`reservationHoldStatus === "none"`)
 * is changed to `scheduled`, it receives a `released` hold with a hold ID and
 * release timestamp so subsequent driver rejection and no-supply redispatch stay
 * valid instead of failing with `INVALID_HOLD_TRANSITION` (`none -> redispatch_queue`).
 */
export function resolveVoiceReservationHold(input: {
  timingMode: "on_demand" | "scheduled";
  reservationWindowStart: string | null;
  reservationWindowEnd: string | null;
  existing?: VoiceReservationHoldFields | null;
  dispatched?: boolean;
  timingChanged?: boolean;
  createHoldId?: () => string;
  releasedAt?: string;
}): VoiceReservationHoldFields {
  const existing = input.existing ?? null;
  if (input.dispatched && existing) {
    if (
      input.timingMode === "scheduled" &&
      existing.reservationHoldStatus === "none"
    ) {
      const createHoldId = input.createHoldId ?? randomUUID;
      return {
        reservationHoldStatus: "released",
        reservationHoldId: existing.reservationHoldId ?? createHoldId(),
        reservationHoldExpiresAt: input.releasedAt ?? new Date().toISOString(),
      };
    }
    return {
      reservationHoldStatus: existing.reservationHoldStatus,
      reservationHoldId: existing.reservationHoldId,
      reservationHoldExpiresAt: existing.reservationHoldExpiresAt,
    };
  }
  if (!input.timingChanged && existing) {
    return {
      reservationHoldStatus: existing.reservationHoldStatus,
      reservationHoldId: existing.reservationHoldId,
      reservationHoldExpiresAt: existing.reservationHoldExpiresAt,
    };
  }
  if (input.timingMode !== "scheduled") {
    return {
      reservationHoldStatus: "none",
      reservationHoldId: null,
      reservationHoldExpiresAt: null,
    };
  }
  const createHoldId = input.createHoldId ?? randomUUID;
  const expiresAt =
    input.reservationWindowEnd ?? input.reservationWindowStart ?? null;
  if (existing && existing.reservationHoldStatus !== "none") {
    return {
      reservationHoldStatus: existing.reservationHoldStatus,
      reservationHoldId: existing.reservationHoldId ?? createHoldId(),
      reservationHoldExpiresAt:
        existing.reservationHoldStatus === "released"
          ? existing.reservationHoldExpiresAt
          : expiresAt,
    };
  }
  return {
    reservationHoldStatus: "requested",
    reservationHoldId: createHoldId(),
    reservationHoldExpiresAt: expiresAt,
  };
}

/** Each phone order owns its own mutable approval and proof state. */
export function newVoiceOrderDefaults() {
  return {
    tenantId: null,
    partnerId: null,
    partnerProgramId: null,
    partnerEntrySlug: null,
    eligibilityVerificationId: null,
    issuerAuthorizationRef: null,
    passengerDisclosure: null,
    bookingId: null,
    bookingType: null,
    etaSnapshot: null,
    recurrenceRule: null,
    modifiableUntil: null,
    cancelableUntil: null,
    bookedBy: null,
    onsiteContact: null,
    costCenter: null,
    vehiclePreference: null,
    benefitReference: null,
    direction: null,
    flightNo: null,
    terminal: null,
    fixedPrice: false,
    quotedFare: null,
    quotedFareSource: null,
    quotedFareRuleVersion: null,
    manualFareOverride: null,
    exceptionHold: null,
    proofRequirements: {
      minPhotoCount: 0,
      signoffRequired: false,
      expenseProofRequired: false,
    },
    approvalState: "not_required",
    approvalRequestIds: [] as string[],
    cancelledAt: null,
    cancelReason: null,
    reservationHoldStatus: "none",
    reservationHoldId: null,
    reservationHoldExpiresAt: null,
    dispatchAttemptCount: 0,
    lastDispatchFailureReason: null,
    noSupplyEscalation: null,
    dispatchTimeout: null,
  } satisfies Partial<OwnedOrderRecord>;
}

/** Pure creation from server-confirmed data. No arrays, listeners or network. */
export function prepareVoiceOrder(input: {
  commandId: string;
  callId: string;
  intentId: string;
  resourceScopeId: string;
  confirmationId: string;
  recordingId: string;
  checkpointId: string;
  actorId: string;
  snapshotHash: string;
  snapshot: QualifiedVoiceBookingSnapshot & { pickupNotes?: string };
}) {
  const now = new Date().toISOString();
  const qualification = input.snapshot.bookingQualification;
  const isScheduledReservation = qualification.timingMode === "scheduled";
  const { reservationWindowStart, reservationWindowEnd } =
    resolveVoiceReservationWindow(
      qualification.timingMode,
      qualification.requestedAt,
    );
  const reservationHold = resolveVoiceReservationHold({
    timingMode: qualification.timingMode,
    reservationWindowStart,
    reservationWindowEnd,
  });
  const order: OwnedOrderRecord = {
    ...newVoiceOrderDefaults(),
    ...reservationHold,
    ...resolveTaxiReservationDeadlines(reservationWindowStart),
    orderId: `voice-${input.commandId}`,
    orderNo: `VOICE-${input.commandId}`,
    orderSource: "phone",
    orderDomain: "owned",
    serviceBucket: "standard_taxi",
    // Mirrors the `isScheduled` branch in voice-domain-tool-ports.ts's
    // create_booking effect: dispatchSemantics/timingMode must agree with
    // the server-confirmed qualification snapshot, not be hardcoded to
    // realtime, or every scheduled reservation fails
    // applyVoiceBookingQualification below with VOICE_PRODUCT_HANDOFF_REQUIRED.
    dispatchSemantics: isScheduledReservation ? "reservation" : "realtime",
    timingMode: qualification.timingMode,
    businessDispatchSubtype: null,
    status: "ready_for_dispatch",
    pickup: qualification.pickup.address,
    dropoff: qualification.dropoff.address,
    passenger: input.snapshot.bookingRequirements.passengerContact,
    callId: input.callId,
    voiceIntentId: input.intentId,
    aggregateVersion: 1,
    recordingId: input.recordingId,
    reservationWindowStart,
    reservationWindowEnd,
    luggageCount: null,
    notes: input.snapshot.pickupNotes ?? null,
    complianceFlags: ["recording_bound"],
    createdAt: now,
    updatedAt: now,
  };
  return {
    ...applyVoiceBookingQualification(order, input.snapshot),
    resourceScopeId: input.resourceScopeId,
    bookingActor: { type: "voice_agent" as const, actorId: input.actorId },
    customerConfirmationId: input.confirmationId,
    confirmationSnapshotHash: input.snapshotHash,
    recordingEvidenceRef: input.checkpointId,
    commandId: input.commandId,
  };
}
