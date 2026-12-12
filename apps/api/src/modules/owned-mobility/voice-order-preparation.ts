import type { OwnedOrderRecord } from "@drts/contracts";
import {
  applyVoiceBookingQualification,
  type QualifiedVoiceBookingSnapshot,
} from "./voice-booking-qualification";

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
  const order: OwnedOrderRecord = {
    ...newVoiceOrderDefaults(),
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
    reservationWindowStart: null,
    reservationWindowEnd: null,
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
