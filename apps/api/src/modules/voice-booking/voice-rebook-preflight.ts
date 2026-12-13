import type {
  BookingQualification,
  BookingRequirements,
  OwnedOrderRecord,
  VoiceAgentToolCall,
  VoiceResolvedLocation,
} from "@drts/contracts";
import { computePayloadHash } from "../../common/idempotency/canonical-json";
import type {
  VoiceApplicationEventRecord,
  VoiceBookingRepository,
  VoiceProposalRecord,
  VoiceQueryExecutor,
} from "./voice-booking.repository";
import type { QualifyResolvedVoiceBookingCommand } from "./voice-booking-draft.service";

type Changes = Extract<
  VoiceAgentToolCall,
  { name: "prepare_booking_change" }
>["args"]["changes"];
type Booking = Extract<VoiceAgentToolCall, { name: "prepare_booking" }>["args"];

export const rebookEvent = "booking_replacement_requested";
export const rebookReadbackVersion = "rebook-v1";

// Time-only changes remain on the ordinary change path. The ordinary vehicle
// class has no verified seating above four (validateBookingRequirements).
export function needsReplacement(order: OwnedOrderRecord, changes: Changes) {
  const preference = changes.product_preference;
  return (
    (changes.passenger_count ?? 0) > 4 ||
    (preference !== undefined &&
      preference !== order.serviceProductCode &&
      preference !== order.runtimeProfileCode)
  );
}

export function originalConditions(order: OwnedOrderRecord) {
  return computePayloadHash({
    booking: order.orderId,
    version: order.aggregateVersion,
    product: order.serviceProductCode,
    runtime: order.runtimeProfileCode,
    status: order.status,
    deadline: order.cancelableUntil,
    dispatch: order.dispatchSemantics,
    requirements: order.bookingRequirements,
  });
}

// The append-only event is a request, never a third executable proposal.
// Store only the field names and digest, not free text or passenger contacts.
export function requestProjection(
  order: OwnedOrderRecord,
  changes: Changes,
  callId: string,
  lease: number,
  scopeId: string,
  scopeVersion: number,
) {
  const baseline = order.bookingRequirements;
  const required = {
    ...(baseline
      ? {
          passenger_count: baseline.passengerCount,
          luggage_count: baseline.luggageCount,
          luggage_size: baseline.luggageSize,
          required_capabilities: baseline.requiredCapabilities,
        }
      : {}),
    ...changes,
  };
  return {
    booking_ref: order.orderId,
    original_hash: originalConditions(order),
    fields: Object.keys(required),
    changes_hash: computePayloadHash(required),
    scope_hash: computePayloadHash({ callId, lease, scopeId, scopeVersion }),
    expires_at: new Date(Date.now() + 180_000).toISOString(),
  };
}

export function matchesRequest(
  event: VoiceApplicationEventRecord,
  args: Booking,
  order: OwnedOrderRecord,
  callId: string,
  lease: number,
  scopeId: string,
  scopeVersion: number,
) {
  const p = event.publicProjection;
  const offered: Record<string, unknown> = {
    luggage_count: 0,
    luggage_size: "standard",
    required_capabilities: [],
    ...args,
  };
  return (
    event.eventRef === args.rebook_ref &&
    (!args.task_ref || event.taskRef === args.task_ref) &&
    event.resourceVersion === String(order.aggregateVersion) &&
    p.original_hash === originalConditions(order) &&
    p.scope_hash ===
      computePayloadHash({ callId, lease, scopeId, scopeVersion }) &&
    Date.parse(String(p.expires_at)) > Date.now() &&
    Array.isArray(p.fields) &&
    p.changes_hash ===
      computePayloadHash(
        Object.fromEntries(p.fields.map((key) => [key, offered[key]])),
      )
  );
}

export async function latestRequest(
  repo: VoiceBookingRepository,
  sid: string,
  filter: { bookingRef?: string; requestRef?: string; taskRef?: string },
  tx?: VoiceQueryExecutor,
) {
  const events = (await repo.listApplicationEvents(sid, 0, tx))
    .filter(
      (event) =>
        event.voiceSessionId === sid && event.eventType === rebookEvent,
    )
    .reverse();
  const request = events.find(
    (event) =>
      event.eventRef === filter.requestRef ||
      event.publicProjection.booking_ref === filter.bookingRef ||
      (filter.taskRef && event.taskRef === filter.taskRef),
  );
  if (!request) return null;
  // A correction supersedes the previous request even if the new plan fails.
  return (
    events.find(
      (event) =>
        event.publicProjection.booking_ref ===
        request.publicProjection.booking_ref,
    ) ?? null
  );
}

export function bookingCommand(
  payload: Record<string, unknown>,
  pickup: Record<string, unknown>,
  dropoff: Record<string, unknown>,
  phone: string,
  requestedAt: string,
): QualifyResolvedVoiceBookingCommand {
  const timing = payload.timing as Booking["timing"];
  return {
    pickup: pickup as unknown as VoiceResolvedLocation,
    dropoff: dropoff as unknown as VoiceResolvedLocation,
    expectedScope: payload.qualificationScope as {
      resourceScopeId: string;
      scopeVersion: number;
    },
    timingMode: timing.mode,
    requestedAt,
    timeZone: "Asia/Taipei",
    requirements: {
      passengerCount: Number(payload.passengerCount ?? 1),
      luggageCount: Number(payload.luggageCount ?? 0),
      luggageSize:
        (payload.luggageSize as "standard" | "oversized") ?? "standard",
      requiredCapabilities:
        (payload.requiredCapabilities as BookingRequirements["requiredCapabilities"]) ??
        [],
      bookerContact: { name: "Voice Caller", phone },
      passengerContact: { name: "Voice Caller", phone },
      driverContactRole: "passenger",
    },
    productPreference:
      (payload.productPreference as string | null | undefined) ?? null,
  };
}

// Re-evaluation generates new timestamps and a validation UUID. Compare the
// actual eligibility inputs and decisions, including policy and geometry.
export function qualificationHash(result: {
  bookingQualification: BookingQualification;
  bookingRequirements: BookingRequirements;
}) {
  const q = result.bookingQualification;
  return computePayloadHash({
    ...q,
    validatedAt: undefined,
    validUntil: undefined,
    requestedAt: q.timingMode === "scheduled" ? q.requestedAt : undefined,
    serviceArea: { ...q.serviceArea, evaluatedAt: undefined },
    requirements: {
      ...result.bookingRequirements,
      validationReference: undefined,
    },
  });
}

export interface RebookBinding {
  requestRef: string;
  bookingRef: string;
  originalVersion: number;
  originalHash: string;
  qualificationHash: string;
  product: BookingQualification["serviceProductCode"];
  lease: number;
  callId: string;
  expiresAt: string;
}

export function rebookRefs(ref: string) {
  return {
    create: `prop_new_${ref}`,
    createOp: `op_new_${ref}`,
    cancel: `prop_cancel_${ref}`,
    cancelOp: `op_cancel_${ref}`,
  };
}

export function isRebook(p: VoiceProposalRecord) {
  return (
    p.payload.rebook !== undefined ||
    p.readbackVersion === rebookReadbackVersion ||
    p.proposalRef.startsWith("prop_new_rebook_") ||
    p.proposalRef.startsWith("prop_cancel_rebook_")
  );
}

export function rebookSeal(readback: string, refs: string[]) {
  return computePayloadHash({ readback, refs });
}

// Validate the stored operation itself, not just a model-supplied reference.
// JSONB does not preserve object key order, so the payload hash is canonical.
export async function verifiedBinding(
  repo: VoiceBookingRepository,
  p: VoiceProposalRecord,
  request: VoiceApplicationEventRecord,
  tx?: VoiceQueryExecutor,
): Promise<RebookBinding | null> {
  const b = p.payload.rebook as RebookBinding | undefined;
  const isCreate = p.effect === "create_booking";
  const refs = rebookRefs(request.eventRef);
  if (
    !b ||
    (!isCreate && p.effect !== "cancel_booking") ||
    p.proposalVersion !== 1 ||
    p.readbackVersion !== rebookReadbackVersion ||
    p.voiceSessionId !== request.voiceSessionId ||
    p.taskRef !== request.taskRef ||
    p.proposalRef !== (isCreate ? refs.create : refs.cancel) ||
    p.operationRef !== (isCreate ? refs.createOp : refs.cancelOp) ||
    p.confirmationPurpose !== p.effect ||
    p.payloadHash !== computePayloadHash(p.payload) ||
    !p.authoritativeReadback ||
    p.payload.readbackSeal !==
      rebookSeal(p.authoritativeReadback, p.locationEvidenceRefs) ||
    b.requestRef !== request.eventRef ||
    b.bookingRef !== request.publicProjection.booking_ref ||
    b.originalHash !== request.publicProjection.original_hash ||
    !Number.isSafeInteger(b.originalVersion) ||
    b.originalVersion < 1 ||
    String(b.originalVersion) !== request.resourceVersion ||
    p.resourceRefs.length !== 1 ||
    p.resourceRefs[0] !== b.bookingRef ||
    p.resourceVersions[b.bookingRef] !== request.resourceVersion ||
    p.expiresAt !== b.expiresAt ||
    !(Date.parse(b.expiresAt) > Date.now()) ||
    !(
      Date.parse(b.expiresAt) <=
      Date.parse(String(request.publicProjection.expires_at))
    ) ||
    (isCreate
      ? p.locationEvidenceRefs.length !== 2
      : p.payload.bookingRef !== b.bookingRef ||
        p.payload.expectedAggregateVersion !== b.originalVersion)
  )
    return null;

  const intent = await repo.findIntentById(p.intentId, tx);
  if (
    !intent ||
    intent.voiceSessionId !== p.voiceSessionId ||
    intent.intentId !== p.intentId ||
    intent.taskRef !== p.taskRef ||
    intent.operationRef !== p.operationRef ||
    intent.effect !== p.effect ||
    intent.action !== (isCreate ? "create_owned_order" : "cancel_booking") ||
    (!isCreate &&
      (intent.targetResourceType !== "order" ||
        intent.targetResourceRef !== b.bookingRef)) ||
    (p.status === "consumed"
      ? intent.status !== "committed" || intent.boundOrderId !== b.bookingRef
      : intent.boundOrderId != null ||
        intent.status !== (isCreate ? "drafting" : "collecting"))
  )
    return null;
  return b;
}
