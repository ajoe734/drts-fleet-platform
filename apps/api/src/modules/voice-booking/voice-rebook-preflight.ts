import type {
  BookingQualification,
  BookingRequirements,
  OwnedOrderRecord,
  VoiceAgentToolCall,
  VoiceResolvedLocation,
} from "@drts/contracts";
import {
  bookingRequirementsSchema,
  voiceAbsoluteTimeSchema,
} from "@drts/contracts";
import {
  capacityForLicense,
  hasBookingCapacity,
  lockRebookProducts,
  lockTaxiLicense,
  type CapacityRequest,
  readCapacity,
  type CapacitySources,
} from "./voice-rebook-capacity";
import { bookingRequirementFailures } from "../vehicle-eligibility/booking-requirements";
import type { OwnedMobilityRepository } from "../owned-mobility/owned-mobility.repository";
import { normalizePhoneForOwnershipMatch } from "../owned-mobility/owned-mobility.repository";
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
export const rebookReadbackVersion = "rebook-v3";

// The existing task_ref is the only workflow handle exposed to the model.
// The server derives it from the authorized order, never from caller text.
export function replacementTaskRef(sid: string, order: OwnedOrderRecord) {
  return `task_rebook_${computePayloadHash([sid, originalConditions(order)]).slice(0, 32)}`;
}

export function isReplacementTask(taskRef?: string) {
  return taskRef?.startsWith("task_rebook_") === true;
}

export function changesVehicleNeeds(changes: Changes) {
  return (
    changes.passenger_count !== undefined ||
    changes.luggage_size !== undefined ||
    changes.luggage_count !== undefined ||
    changes.required_capabilities !== undefined
  );
}

export function isDispatched(order: OwnedOrderRecord) {
  return order.status === "assigned" || order.status === "driver_accepted";
}

// ORDERCORE keeps an accepted assignment through pickup and the trip.
// An order-only edit cannot safely change a journey already in progress.
export function canPrepareVoiceChange(order: OwnedOrderRecord) {
  return ![
    "enroute_pickup",
    "arrived_pickup",
    "on_trip",
    "proof_pending",
    "completed",
    "cancelled",
  ].includes(order.status);
}

export async function assessChange(
  order: OwnedOrderRecord,
  changes: Changes,
  sources: CapacitySources & {
    ownedMobilityRepository?: OwnedMobilityRepository;
  },
  repo: VoiceBookingRepository,
): Promise<
  | { kind: "replace" }
  | { kind: "handoff" }
  | { kind: "edit"; dispatchHash?: string }
> {
  const base = order.bookingRequirements;
  const changingNeeds = changesVehicleNeeds(changes);
  if (
    !isDispatched(order) &&
    !changingNeeds &&
    !(changes.timing && order.bookingQualification)
  )
    return { kind: "edit" };
  if (!base || order.serviceBucket !== "standard_taxi")
    return { kind: "replace" };
  const luggageCount = changes.luggage_count ?? originalLuggageCount(order);
  if (luggageCount === null) return { kind: "replace" };
  const code = changes.timing
    ? changes.timing.mode === "scheduled"
      ? "taxi_reservation"
      : "taxi_realtime"
    : (order.serviceProductCode ??
      order.bookingQualification?.serviceProductCode);
  if (code !== "taxi_realtime" && code !== "taxi_reservation")
    return { kind: "replace" };
  const requestedAt =
    code === "taxi_reservation"
      ? changes.timing?.mode === "scheduled"
        ? changes.timing.pickup_at
        : originalPickupTime(order).requested_at
      : new Date().toISOString();
  if (!requestedAt) return { kind: "replace" };
  const bookingRequirements = {
    ...base,
    passengerCount: changes.passenger_count ?? base.passengerCount,
    luggageCount,
    luggageSize: changes.luggage_size ?? base.luggageSize,
    requiredCapabilities:
      changes.required_capabilities ?? base.requiredCapabilities,
  };
  const next: CapacityRequest = {
    bookingQualification: { serviceProductCode: code, requestedAt },
    bookingRequirements,
  };
  if (!isDispatched(order)) {
    return hasBookingCapacity(await readCapacity(sources), next)
      ? { kind: "edit" }
      : { kind: "replace" };
  }
  return repo
    .withTransaction(async (tx) => {
      const state = await lockAssignedChange(order, code, sources, tx);
      if (state) {
        const dispatchHash = assignedChangeHash(order, state, next);
        if (dispatchHash) return { kind: "edit" as const, dispatchHash };
        if (
          changingNeeds &&
          replacementDispatchHash(
            order,
            state.locked,
            bookingRequirements,
            state.capacity,
          )
        )
          return { kind: "replace" as const };
      }
      return { kind: "handoff" as const };
    })
    .catch(() => ({ kind: "handoff" as const }));
}

export async function lockDispatch(
  orders: OwnedMobilityRepository,
  tx: VoiceQueryExecutor,
  orderId: string,
) {
  const bundle = await orders.loadOrderCancellationForUpdate(tx, orderId);
  const vehicleId = bundle.assignment?.vehicleId;
  const registeredLicense = vehicleId
    ? await lockTaxiLicense(tx, vehicleId)
    : null;
  return { ...bundle, registeredLicense };
}

type CancellationBundle = Awaited<ReturnType<typeof lockDispatch>>;

// An assignment, task and dispatch job must still identify the same
// vehicle and trip. A class that happens to fit elsewhere is irrelevant.
function dispatchEvidence(
  original: OwnedOrderRecord,
  locked: CancellationBundle,
  capacity: Awaited<ReturnType<typeof readCapacity>>,
) {
  const { assignment, task, dispatchJobs, assignmentVersion } = locked;
  const { bookingQualification, bookingRequirements } = original;
  if (
    !capacity ||
    !isDispatched(original) ||
    originalConditions(locked.order) !== originalConditions(original) ||
    !bookingQualification ||
    !bookingRequirements ||
    original.runtimeProfileCode !== "ordinary_taxi" ||
    original.serviceBucket !== "standard_taxi" ||
    original.operatingAuthorizationId != null ||
    original.serviceProductCode !== bookingQualification.serviceProductCode ||
    !assignment ||
    !task ||
    !Number.isSafeInteger(assignmentVersion) ||
    assignmentVersion < 1 ||
    task.status !==
      (original.status === "assigned" ? "pending_acceptance" : "accepted") ||
    assignment.status !==
      (original.status === "assigned" ? "assigned" : "accepted") ||
    // A pending offer may have timed out before the dispatch sweep runs.
    // The deadline ceases to apply once the driver has accepted.
    (assignment.status === "assigned" &&
      !(Date.parse(assignment.acceptanceDeadline ?? "") > Date.now())) ||
    assignment.orderId !== original.orderId ||
    task.orderId !== original.orderId ||
    assignment.taskId !== task.taskId ||
    task.vehicleId !== assignment.vehicleId ||
    task.driverId !== assignment.driverId ||
    task.dispatchJobId !== assignment.dispatchJobId ||
    assignment.assignmentId !== task.assignmentId ||
    assignment.serviceProductCode !== original.serviceProductCode ||
    task.serviceProductCode !== original.serviceProductCode ||
    !dispatchJobs.some(
      (job) =>
        job.dispatchJobId === assignment.dispatchJobId &&
        job.status === "assigned" &&
        job.orderId === original.orderId,
    ) ||
    computePayloadHash(assignment.bookingQualification) !==
      computePayloadHash(bookingQualification) ||
    computePayloadHash(task.bookingQualification) !==
      computePayloadHash(bookingQualification) ||
    computePayloadHash(assignment.bookingRequirements) !==
      computePayloadHash(bookingRequirements) ||
    computePayloadHash(task.bookingRequirements) !==
      computePayloadHash(bookingRequirements)
  )
    return null;
  const vehicle = capacity.vehicles.resolveRuntimeVehicleCapability(
    assignment.vehicleId,
  );
  if (
    !vehicle ||
    vehicle.vehicleId !== assignment.vehicleId ||
    vehicle.licenseType !== locked.registeredLicense ||
    bookingRequirementFailures(bookingRequirements, vehicle).length
  )
    return null;
  const baseline = capacityForLicense(
    capacity,
    { bookingQualification, bookingRequirements },
    vehicle.licenseType,
  );
  if (!baseline) return null;
  return {
    assignmentVersion,
    assignment,
    task,
    dispatchJobs,
    vehicle,
    baseline,
  };
}

// A timing-only change cannot satisfy this condition. The same vehicle
// must demonstrably fit the original load but not the requested one.
export function replacementDispatchHash(
  original: OwnedOrderRecord,
  locked: CancellationBundle,
  next: BookingRequirements,
  capacity: Awaited<ReturnType<typeof readCapacity>>,
) {
  const proof = dispatchEvidence(original, locked, capacity);
  if (
    !proof ||
    !capacity ||
    !original.bookingQualification ||
    capacityForLicense(
      capacity,
      {
        bookingQualification: original.bookingQualification,
        bookingRequirements: next,
      },
      proof.vehicle.licenseType,
    )
  )
    return null;
  return computePayloadHash(proof);
}

export async function lockAssignedChange(
  order: OwnedOrderRecord,
  target: BookingQualification["serviceProductCode"],
  sources: CapacitySources & {
    ownedMobilityRepository?: OwnedMobilityRepository;
  },
  tx: VoiceQueryExecutor,
) {
  const { ownedMobilityRepository: orders, products } = sources;
  if (!orders || !products || !order.bookingQualification) return null;
  const locked = await lockDispatch(orders, tx, order.orderId);
  if (!locked?.assignment) return null;
  const capacity = await readCapacity(sources, tx);
  if (!capacity) return null;
  await lockRebookProducts(tx);
  await capacity.vehicles.prepareVehicleCapabilities([
    locked.assignment.vehicleId,
  ]);
  for (const code of new Set([
    order.bookingQualification.serviceProductCode,
    target,
  ])) {
    await products.prepareRuntimeProfileServiceProduct("ordinary_taxi", code);
  }
  return { locked, capacity, products };
}

// Hash the exact vehicle, assignment revision, original qualification and
// effective target revisions. Recompute under the same locks as the CAS.
export function assignedChangeHash(
  original: OwnedOrderRecord,
  state: NonNullable<Awaited<ReturnType<typeof lockAssignedChange>>>,
  next: CapacityRequest,
) {
  const { locked, capacity, products } = state;
  const proof = dispatchEvidence(original, locked, capacity);
  if (
    !proof ||
    !original.bookingQualification ||
    bookingRequirementFailures(next.bookingRequirements, proof.vehicle).length
  )
    return null;
  const license = proof.vehicle.licenseType;
  const revisions = capacityForLicense(capacity, next, license);
  if (
    !revisions ||
    !capacityForLicense(
      capacity,
      {
        bookingQualification: original.bookingQualification,
        bookingRequirements: next.bookingRequirements,
      },
      license,
    )
  )
    return null;
  const code = next.bookingQualification.serviceProductCode;
  const product = products.getRuntimeServiceProductByType(code);
  const policy = products.assertRuntimeProfileServiceProductActive(
    "ordinary_taxi",
    code,
  );
  return computePayloadHash({
    original: originalConditions(original),
    proof,
    revisions,
    product,
    policy,
  });
}

function normalizedTiming(timing: Booking["timing"]) {
  if (timing.mode === "on_demand") return timing;
  if (
    !voiceAbsoluteTimeSchema.safeParse(timing.pickup_at).success ||
    !Number.isFinite(Date.parse(timing.pickup_at))
  )
    return null;
  return { ...timing, pickup_at: new Date(timing.pickup_at).toISOString() };
}

// Enterprise reservations can predate the qualification snapshot. Never
// substitute order creation time for a missing or conflicting pickup time.
function originalTiming(order: OwnedOrderRecord): Booking["timing"] | null {
  const q = order.bookingQualification;
  const start = order.reservationWindowStart;
  const mode = q?.timingMode ?? order.timingMode;
  if (mode && order.timingMode && mode !== order.timingMode) return null;
  if (
    start != null ||
    order.dispatchSemantics === "reservation" ||
    mode === "scheduled"
  ) {
    if (
      mode === "on_demand" ||
      (start != null && q && Date.parse(start) !== Date.parse(q.requestedAt))
    )
      return null;
    const pickup = start ?? q?.requestedAt;
    return pickup
      ? normalizedTiming({
          mode: "scheduled",
          pickup_at: pickup,
          time_zone: q?.timeZone ?? "Asia/Taipei",
        })
      : null;
  }
  return mode === "on_demand" || order.dispatchSemantics === "realtime"
    ? { mode: "on_demand" }
    : null;
}

export function originalPickupTime(order: OwnedOrderRecord | null) {
  const timing = order && originalTiming(order);
  return {
    timing_mode: timing?.mode ?? null,
    requested_at:
      timing?.mode === "scheduled"
        ? timing.pickup_at
        : timing?.mode === "on_demand"
          ? (order?.bookingQualification?.requestedAt ??
            order?.createdAt ??
            null)
          : null,
  };
}

export function originalLuggageCount(order: OwnedOrderRecord) {
  const count = order.bookingRequirements?.luggageCount;
  if (
    count != null &&
    order.luggageCount != null &&
    count !== order.luggageCount
  )
    return null;
  return count ?? order.luggageCount ?? null;
}

// Geo keeps the passenger's directions in the display text even when its
// normalized provider address is identical. Compare stable stop evidence,
// excluding resolution timestamps and transient candidate references.
function stopEvidence(
  resolved?: VoiceResolvedLocation & {
    placeId?: string | null;
    pickupPlan?: {
      pickupPointRef?: string | null;
      passengerDescription?: string | null;
    } | null;
  },
) {
  return {
    entrance: resolved?.entranceId ?? null,
    place: resolved?.placeId ?? resolved?.address?.placeId ?? null,
    point: resolved?.pickupPlan?.pickupPointRef ?? null,
    description: resolved?.pickupPlan?.passengerDescription ?? null,
  };
}

export function matchesOriginalRoute(
  request: RebookRequest,
  order: OwnedOrderRecord,
  qualification: BookingQualification,
) {
  const fields = request.changes;
  if (!fields) return false;
  return (["pickup", "dropoff"] as const).every((key) => {
    if (
      fields.has(key + "_location_ref") ||
      (key === "pickup" && fields.has("pickup_point_ref"))
    )
      return true;
    const from = order[key];
    const to = qualification[key].address;
    const previous = order.bookingQualification?.[key];
    const original = stopEvidence(previous);
    original.place ??= from?.placeId ?? null;
    return (
      !!from?.address &&
      from.address === to.address &&
      (from.addressName ?? null) === (to.addressName ?? null) &&
      (from.addressId ?? null) === (to.addressId ?? null) &&
      (from.placeId ?? null) === (to.placeId ?? null) &&
      (from.geocodeProvider ?? null) === (to.geocodeProvider ?? null) &&
      from.lat === to.lat &&
      from.lng === to.lng &&
      (from.normalizedAddress ?? from.address) ===
        (to.normalizedAddress ?? to.address) &&
      computePayloadHash(original) ===
        computePayloadHash(stopEvidence(qualification[key]))
    );
  });
}

export function originalConditions(
  order: OwnedOrderRecord & {
    brandId?: string;
    resourceScopeId?: string;
    operatingUnitId?: string;
  },
) {
  return computePayloadHash({
    booking: order.orderId,
    version: order.aggregateVersion,
    product: order.serviceProductCode,
    bucket: order.serviceBucket,
    operatingAuthorization: order.operatingAuthorizationId,
    runtime: order.runtimeProfileCode,
    status: order.status,
    deadline: order.cancelableUntil,
    dispatch: order.dispatchSemantics,
    scope: [
      order.brandId,
      order.resourceScopeId,
      order.operatingUnitId,
      order.tenantId,
    ],
    partnerId: order.partnerId,
    partnerProgramId: order.partnerProgramId,
    partnerEntrySlug: order.partnerEntrySlug,
    partnerBookingDetails: order.partnerBookingDetails,
    eligibilityVerificationId: order.eligibilityVerificationId,
    issuerAuthorizationRef: order.issuerAuthorizationRef,
    passenger: order.passenger,
    bookedBy: order.bookedBy,
    onsiteContact: order.onsiteContact,
    requirements: order.bookingRequirements,
    qualification: order.bookingQualification,
    timingMode: order.timingMode,
    windowStart: order.reservationWindowStart,
    windowEnd: order.reservationWindowEnd,
    luggageCount: order.luggageCount,
    pickup: order.pickup,
    dropoff: order.dropoff,
    vehiclePreference: order.vehiclePreference,
    notes: order.notes,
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
  // Each append is a patch. Derive its order from the locked event sequence,
  // not from a read before appendApplicationEvent takes the session lock.
  const hashes = Object.fromEntries(
    Object.entries(changes)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [
        key,
        computePayloadHash(
          key === "timing" && changes.timing
            ? normalizedTiming(changes.timing)
            : value,
        ),
      ]),
  );
  return {
    booking_ref: order.orderId,
    original_hash: originalConditions(order),
    field_hashes: hashes,
    changes_hash: computePayloadHash(hashes),
    scope_hash: computePayloadHash({ callId, lease, scopeId, scopeVersion }),
    expires_at: new Date(Date.now() + 180_000).toISOString(),
  };
}

export function matchesRequest(
  event: RebookRequest,
  args: Booking,
  order: OwnedOrderRecord,
  callId: string,
  lease: number,
  scopeId: string,
  scopeVersion: number,
) {
  const p = event.publicProjection;
  const baseline = order.bookingRequirements;
  const original: Record<string, unknown> = {
    passenger_count: baseline?.passengerCount ?? null,
    luggage_count: originalLuggageCount(order),
    luggage_size: baseline?.luggageSize ?? "standard",
    required_capabilities: baseline?.requiredCapabilities ?? [],
    passenger_instructions: order.notes ?? null,
    timing: originalTiming(order),
  };
  const offered: Record<string, unknown> = {
    luggage_count: 0,
    luggage_size: "standard",
    required_capabilities: [],
    passenger_instructions: null,
    ...args,
    timing: normalizedTiming(args.timing),
  };
  return (
    offered.timing != null &&
    !order.vehiclePreference &&
    event.taskRef === args.task_ref &&
    event.resourceVersion === String(order.aggregateVersion) &&
    p.original_hash === originalConditions(order) &&
    p.scope_hash ===
      computePayloadHash({ callId, lease, scopeId, scopeVersion }) &&
    Date.parse(String(p.expires_at)) > Date.now() &&
    event.changes !== null &&
    Object.entries(original).every(
      ([key, value]) =>
        event.changes?.has(key) ||
        computePayloadHash(offered[key]) === computePayloadHash(value),
    ) &&
    [...event.changes].every(
      ([key, hash]) => computePayloadHash(offered[key]) === hash,
    )
  );
}

const preflightEvent = "booking_replacement_preflight";
export type RebookRequest = VoiceApplicationEventRecord & {
  attemptRef: string | null;
  changes: ReadonlyMap<string, string> | null;
};

// Newest explicit value wins, including zero or an empty array. A legacy
// whole-request digest cannot prove which earlier fields were corrected.
function requestedChanges(
  request: VoiceApplicationEventRecord,
  newestFirst: VoiceApplicationEventRecord[],
) {
  const changes = new Map<string, string>();
  for (const event of newestFirst) {
    if (event.taskRef !== request.taskRef) continue;
    const p = event.publicProjection;
    const hashes = p.field_hashes;
    if (
      p.booking_ref !== request.publicProjection.booking_ref ||
      p.original_hash !== request.publicProjection.original_hash ||
      p.scope_hash !== request.publicProjection.scope_hash ||
      !hashes ||
      typeof hashes !== "object" ||
      Array.isArray(hashes) ||
      p.changes_hash !== computePayloadHash(hashes)
    )
      return null;
    for (const [key, hash] of Object.entries(hashes)) {
      if (typeof hash !== "string") return null;
      if (!changes.has(key)) changes.set(key, hash);
    }
  }
  return changes;
}

export async function latestRequest(
  repo: VoiceBookingRepository,
  sid: string,
  filter: { bookingRef?: string; taskRef?: string },
  tx?: VoiceQueryExecutor,
): Promise<RebookRequest | null> {
  const events = (await repo.listApplicationEvents(sid, 0, tx))
    .filter((event) => event.voiceSessionId === sid)
    .reverse();
  const requests = events.filter((event) => event.eventType === rebookEvent);
  const bookingRef =
    filter.bookingRef ??
    requests.find((event) => event.taskRef === filter.taskRef)?.publicProjection
      .booking_ref;
  const request = requests.find(
    (event) => event.publicProjection.booking_ref === bookingRef,
  );
  if (!request) return null;
  const attempt = events.find(
    (event) =>
      event.eventType === preflightEvent &&
      event.taskRef === request.taskRef &&
      event.causationRef === request.eventRef,
  );
  return {
    ...request,
    changes: requestedChanges(request, requests),
    attemptRef: attempt?.eventRef ?? null,
  };
}

// Both an updated request and a new preview supersede the previous pair.
// The session lock serializes both with confirmation. Check the receipt as
// well as the proposal so a lagging projection cannot orphan the second step.
export async function cancellationCommitted(
  repo: VoiceBookingRepository,
  sid: string,
  request: RebookRequest | null,
  tx: VoiceQueryExecutor,
) {
  if (!request?.attemptRef) return false;
  const refs = rebookRefs(request.attemptRef);
  const receipt = await repo.findOperationReceiptByExecutionRef(
    sid,
    refs.cancelOp,
    tx,
  );
  // Confirmation consumes the answer before the cancellation savepoint.
  // Only a definitive failure lets us supersede a consumed proposal.
  if (receipt)
    return receipt.state !== "failed" && receipt.state !== "rejected";
  const cancel = await repo.findProposalByRef(refs.cancel, tx);
  return cancel?.status === "consumed";
}

// Publish the attempt before looking up locations or products. Even a failed
// correction supersedes an armed preview. Serialize with confirmation so a
// late retry cannot displace the second action after cancellation committed.
export async function beginPreflight(
  repo: VoiceBookingRepository,
  sid: string,
  taskRef: string,
  attemptRef: string,
  authorized: string[],
  lease: number,
) {
  return repo.withTransaction(async (tx) => {
    const session = await repo.findSessionById(sid, tx, true);
    if (
      !session ||
      session.leaseEpoch !== lease ||
      session.controlOwner !== "ai" ||
      session.dialogState === "closed"
    )
      return null;
    const request = await latestRequest(repo, sid, { taskRef }, tx);
    if (
      !request ||
      request.taskRef !== taskRef ||
      !authorized.includes(String(request.publicProjection.booking_ref))
    )
      return null;
    if (await cancellationCommitted(repo, sid, request, tx)) return null;
    await repo.appendApplicationEvent(
      {
        eventRef: attemptRef,
        voiceSessionId: sid,
        taskRef,
        eventType: preflightEvent,
        causationRef: request.eventRef,
        publicProjection: {},
        occurredAt: new Date().toISOString(),
      },
      tx,
    );
    const current = await latestRequest(repo, sid, { taskRef }, tx);
    return current?.attemptRef === attemptRef ? current : null;
  });
}

type BookingContacts = Pick<
  BookingRequirements,
  "bookerContact" | "passengerContact" | "driverContactRole"
>;

// A grant authorizes the action. Neither the caller's number nor a legacy
// passenger-only record establishes who booked or whom the driver should call.
export function rebookContacts(
  order: OwnedOrderRecord,
): BookingContacts | null {
  const parsed = bookingRequirementsSchema.safeParse(order.bookingRequirements);
  if (!parsed.success || !order.passenger?.phone?.trim()) return null;
  const { bookerContact, passengerContact, driverContactRole } = parsed.data;
  // An ordinary voice taxi is created without tenant or partner context.
  // A grant for the original order does not transfer directory membership,
  // partner entitlements or other privileged roles to that new order.
  const { passengerId, roles } = order.passenger;
  if (
    order.tenantId != null ||
    order.partnerId != null ||
    order.partnerProgramId != null ||
    order.partnerEntrySlug != null ||
    order.partnerBookingDetails != null ||
    order.eligibilityVerificationId != null ||
    order.issuerAuthorizationRef != null ||
    (passengerId != null &&
      (typeof passengerId !== "string" ||
        !passengerId.trim() ||
        passengerId.trim() !== passengerId)) ||
    (roles != null &&
      (!Array.isArray(roles) || roles.some((role) => role !== "passenger"))) ||
    !bookerContact.phone.trim() ||
    !passengerContact.phone.trim() ||
    normalizePhoneForOwnershipMatch(passengerContact.phone) !==
      normalizePhoneForOwnershipMatch(order.passenger.phone) ||
    passengerContact.name !== order.passenger.name
  )
    return null;
  return { bookerContact, passengerContact, driverContactRole };
}

export function bookingCommand(
  payload: Record<string, unknown>,
  pickup: Record<string, unknown>,
  dropoff: Record<string, unknown>,
  contact: string | BookingContacts,
  requestedAt: string,
): QualifyResolvedVoiceBookingCommand {
  const timing = payload.timing as Booking["timing"];
  const contacts: BookingContacts =
    typeof contact === "string"
      ? {
          bookerContact: { name: "Voice Caller", phone: contact },
          passengerContact: { name: "Voice Caller", phone: contact },
          driverContactRole: "passenger",
        }
      : contact;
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
      ...contacts,
    },
    productPreference:
      (payload.productPreference as string | null | undefined) ?? null,
  };
}

// Re-evaluation generates new timestamps and a validation UUID. Compare the
// actual eligibility inputs and decisions, including policy and geometry.
export function qualificationHash(result: {
  callerPhone: string;
  bookingQualification: BookingQualification;
  bookingRequirements: BookingRequirements;
}) {
  const q = result.bookingQualification;
  return computePayloadHash({
    ...q,
    callerPhone: result.callerPhone,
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
  attemptRef: string;
  bookingRef: string;
  identityGrantRef: string | null;
  originalVersion: number;
  originalStatus: OwnedOrderRecord["status"];
  originalHash: string;
  dispatchHash: string | null;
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
    ((p.effect === "create_booking" || p.effect === "cancel_booking") &&
      isReplacementTask(p.taskRef)) ||
    p.payload?.rebook !== undefined ||
    p.readbackVersion === "rebook-v1" ||
    p.readbackVersion === "rebook-v2" ||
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
  request: RebookRequest,
  tx?: VoiceQueryExecutor,
  check: "current" | "expired" | "abandoned" | "history" = "current",
): Promise<RebookBinding | null> {
  const b = p.payload?.rebook as RebookBinding | undefined;
  const isCreate = p.effect === "create_booking";
  if (!request.attemptRef || !request.changes) return null;
  const refs = rebookRefs(request.attemptRef);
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
    b.attemptRef !== request.attemptRef ||
    b.bookingRef !== request.publicProjection.booking_ref ||
    b.identityGrantRef !== p.identityGrantRef ||
    (b.identityGrantRef !== null &&
      (typeof b.identityGrantRef !== "string" || !b.identityGrantRef.trim())) ||
    b.originalHash !== request.publicProjection.original_hash ||
    !Number.isSafeInteger(b.originalVersion) ||
    b.originalVersion < 1 ||
    String(b.originalVersion) !== request.resourceVersion ||
    p.resourceRefs.length !== 1 ||
    p.resourceRefs[0] !== b.bookingRef ||
    p.resourceVersions[b.bookingRef] !== request.resourceVersion ||
    p.expiresAt !== b.expiresAt ||
    (check === "current" && !(Date.parse(b.expiresAt) > Date.now())) ||
    (check === "expired" && !(Date.parse(b.expiresAt) <= Date.now())) ||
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

  const unboundStatus =
    isCreate &&
    ((check === "expired" && p.status === "expired") ||
      (check === "abandoned" && p.status === "invalidated"))
      ? "abandoned"
      : isCreate
        ? "drafting"
        : "collecting";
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
        intent.targetResourceRef !== b.bookingRef))
  )
    return null;
  // Historical creation may have bound a different order or rolled back
  // to drafting. These states must never qualify a new confirmation.
  if (check === "history" && isCreate) {
    if (p.status === "consumed") {
      if (intent.status === "committed")
        return intent.boundOrderId && intent.boundOrderId !== b.bookingRef
          ? b
          : null;
      return intent.boundOrderId === null &&
        ["failed", "pending", "rejected"].includes(intent.status)
        ? b
        : null;
    }
    const retired = p.status === "expired" || p.status === "invalidated";
    return intent.boundOrderId === null &&
      intent.status === (retired ? "abandoned" : "drafting")
      ? b
      : null;
  }
  if (p.status === "consumed")
    return intent.status === "committed" && intent.boundOrderId === b.bookingRef
      ? b
      : null;
  return intent.boundOrderId == null && intent.status === unboundStatus
    ? b
    : null;
}
