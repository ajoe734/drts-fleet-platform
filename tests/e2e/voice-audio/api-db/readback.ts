import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  bookingTimingSchema,
  isIso8601InstantWithTimezone,
  voiceAbsoluteTimeSchema,
  type AutonomousDispatchOfferResult,
  type OwnedOrderRecord,
} from "@drts/contracts";
import { ApiRequestError } from "../../../../apps/api/src/common/api-envelope";
import {
  computePayloadHash,
  IdempotencyRepository,
} from "../../../../apps/api/src/common/idempotency";
import { VoiceHandoffQueueRepository } from "../../../../apps/api/src/modules/callcenter/voice-handoff-queue.repository";
import {
  OwnedMobilityRepository,
  type OwnedOrderActionContext,
} from "../../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { assertAutonomousServiceArea } from "../../../../apps/api/src/modules/service-area/autonomous-service-area";
import { validateBookingRequirements } from "../../../../apps/api/src/modules/vehicle-eligibility/booking-requirements";
import { VoiceBookingAuthorizationService } from "../../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import {
  VoiceBookingRepository,
  type VoiceConfirmationRecord,
  type VoiceIntentRecord,
  type VoiceProposalRecord,
  type VoiceQueryExecutor,
  type VoiceSessionRecord,
} from "../../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import type { VoiceWorkExecutionResult } from "../../../../apps/api/src/modules/voice-booking/voice-command-runner.service";
import { resolvePublicHandoffStatus } from "../../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceLineScopeService } from "../../../../apps/api/src/modules/voice-booking/voice-line-scope.service";
import {
  readFinalizedCallRecording,
  readVoiceRecordingContext,
} from "../../../../apps/api/src/modules/voice-booking/voice-recording-context";
import { VoiceSessionRepository } from "../../../../apps/api/src/modules/voice-booking/voice-session.repository";
import type { VoiceAudioDatabaseRun } from "./postgres-run";
import type { VoiceAudioFixture } from "./run-fixture";

function requireState(condition: unknown, problem: string): asserts condition {
  if (!condition) throw new Error(problem);
}

interface CreatedBooking {
  sessionId: string;
  intentId: string;
  proposalRef: string;
  confirmationId: string;
  operationRef: string;
  orderId: string;
  expectOffer: boolean;
  /** The D1 caller retains these in memory from admission and presentation. */
  presentation?: {
    callId: string;
    /** Synthetic D1 input. Never return it in evidence. */
    assertedCallerPhone?: string;
    principalId: string;
    playbackId: string;
    playbackGeneration: number;
    playbackSequence: number;
    armedAtInputEpoch?: number;
    sourceUtteranceRefs: string[];
    /** Catalog revisions read when the summary was presented. The model's own
     * prepare_booking does not store them in the proposal as D1's probe does. */
    catalog?: {
      runtimePolicyUpdatedAt: string;
      serviceProductUpdatedAt: string;
    };
    proposal: Pick<
      VoiceProposalRecord,
      | "proposalId"
      | "taskRef"
      | "proposalVersion"
      | "payload"
      | "payloadHash"
      | "policyVersion"
      | "readbackVersion"
      | "authoritativeReadback"
    >;
  };
  /** Job returned by the initial on-demand request_dispatch runner, when observed. */
  initialDispatchJobId?: string;
  /** Exact completed recorder prerequisite, if the fixture used one. */
  recordingWorkId?: string;
  close?: {
    voiceSessionId: string;
    pbxCarrierLegId: string;
    /** Expected recorder identity, even when the session closed before it was known. */
    recordingId: string;
    closeEvent: {
      source: string;
      sourceEventId: string;
      eventType: "call.ended" | "session.closed";
      sequence: number;
      occurredAt: string;
      payload: unknown;
    };
  };
  /** An ordinary caller hangup without a handoff. The API closes the session
   * with its own call.ended event, but only the recorder's closure starts
   * finalize_recording. Mutually exclusive with `close`. */
  recorderClose?: {
    voiceSessionId: string;
    pbxCarrierLegId: string;
    recordingId: string;
    /** End of the captured media, observed at the recording source. */
    endedAt: string;
    endMs: number;
  };
  /** The same hangup in a call without a recorder, so nothing is finalized.
   * Mutually exclusive with the other two. */
  unrecordedClose?: { voiceSessionId: string; pbxCarrierLegId: string };
}

function verifyConfirmation(
  input: CreatedBooking,
  intent: VoiceIntentRecord,
  proposal: VoiceProposalRecord,
  confirmation: VoiceConfirmationRecord,
) {
  const { presentation } = input;
  // Older offline snapshots have just the original five evidence fields.
  // D1 pins a sixth from the session at arming, including a valid zero.
  const armedAtInputEpoch = presentation?.armedAtInputEpoch;
  if (presentation && "armedAtInputEpoch" in presentation) {
    requireState(
      typeof armedAtInputEpoch === "number" &&
        Number.isSafeInteger(armedAtInputEpoch) &&
        armedAtInputEpoch >= 0,
      "Invalid confirmation arming epoch",
    );
  }
  if (presentation) {
    const prepared = presentation.proposal;
    // JSONB can reorder object keys. Compare the original value and the
    // original digest independently instead of re-hashing the SELECT result.
    requireState(
      proposal.proposalId === prepared.proposalId &&
        proposal.taskRef === prepared.taskRef &&
        proposal.proposalVersion === prepared.proposalVersion &&
        proposal.payloadHash === prepared.payloadHash &&
        proposal.policyVersion === prepared.policyVersion &&
        isDeepStrictEqual(proposal.payload, prepared.payload) &&
        proposal.readbackVersion === prepared.readbackVersion &&
        proposal.authoritativeReadback === prepared.authoritativeReadback &&
        confirmation.readbackPlaybackId === presentation.playbackId &&
        confirmation.playbackGeneration === presentation.playbackGeneration &&
        confirmation.armedAfterPlaybackSeq === presentation.playbackSequence &&
        isDeepStrictEqual(
          confirmation.sourceUtteranceRefs,
          presentation.sourceUtteranceRefs,
        ),
      "Persisted confirmation differs from the presented proposal",
    );
  }
  requireState(
    intent.intentId === input.intentId &&
      intent.voiceSessionId === input.sessionId &&
      intent.operationRef === input.operationRef &&
      intent.action === "create_owned_order" &&
      intent.effect === "create_booking" &&
      intent.status === "committed" &&
      intent.boundOrderId === input.orderId &&
      intent.targetResourceRef === input.orderId &&
      proposal.proposalRef === input.proposalRef &&
      proposal.operationRef === input.operationRef &&
      proposal.taskRef === intent.taskRef &&
      proposal.effect === intent.effect &&
      proposal.confirmationPurpose === "create_booking" &&
      proposal.voiceSessionId === input.sessionId &&
      proposal.intentId === intent.intentId &&
      proposal.status === "consumed",
    "Create booking confirmation has a mismatched proposal or intent",
  );
  // presentProposalConfirmation writes the effect here. The receipt instead
  // uses the intent's create_owned_order action.
  requireState(
    confirmation.confirmationId === input.confirmationId &&
      confirmation.voiceSessionId === input.sessionId &&
      confirmation.intentId === intent.intentId &&
      confirmation.proposalId === proposal.proposalId &&
      confirmation.action === proposal.effect &&
      confirmation.confirmationPurpose === proposal.confirmationPurpose &&
      confirmation.confirmationMethod === "speech_llm" &&
      confirmation.snapshotHash === proposal.payloadHash &&
      confirmation.draftVersion === intent.currentDraftVersion &&
      confirmation.state === "consumed" &&
      confirmation.decision === "confirm" &&
      confirmation.confirmedAt &&
      confirmation.armedAfterPlaybackSeq != null &&
      confirmation.sourceUtteranceRefs?.length &&
      isDeepStrictEqual(confirmation.evidence, {
        proposalRef: proposal.proposalRef,
        proposalVersion: proposal.proposalVersion,
        effect: proposal.effect,
        readbackVersion: proposal.readbackVersion,
        authoritativeReadback: proposal.authoritativeReadback,
        ...(armedAtInputEpoch === undefined ? {} : { armedAtInputEpoch }),
      }),
    "Create booking is missing matching durable confirmation evidence",
  );
}

// executeConfirmedProposalEffect adds these fields to the persisted JSON
// beyond the general OwnedOrderRecord contract.
function matchesVoiceOrder(
  order: OwnedOrderRecord & {
    customerConfirmationId?: string;
    brandId?: string;
    resourceScopeId?: string;
    bookingActor?: {
      type?: string;
      voiceSessionId?: string;
      principalId?: string;
    };
  },
  fixture: VoiceAudioFixture,
  input: CreatedBooking,
  callId: string,
) {
  return (
    order.callId === callId &&
    order.voiceIntentId === input.intentId &&
    order.customerConfirmationId === input.confirmationId &&
    order.brandId === fixture.brandId &&
    order.resourceScopeId === fixture.scopeId &&
    order.bookingActor?.type === "voice_agent" &&
    order.bookingActor.voiceSessionId === input.sessionId &&
    (!input.presentation ||
      (input.presentation.callId === callId &&
        order.bookingActor.principalId === input.presentation.principalId)) &&
    (order.tenantId === null || order.tenantId === fixture.tenantId)
  );
}

// The original offline dispatch fixtures predate location tasks. Only that
// exact proposal format uses the proposal ref as its validation reference.
function isLegacyProposal(proposal: VoiceProposalRecord) {
  return (
    proposal.policyVersion === "voice-audio-d1" &&
    proposal.locationEvidenceRefs.length === 0 &&
    !("qualificationScope" in proposal.payload) &&
    !("runtimePolicyUpdatedAt" in proposal.payload) &&
    !("serviceProductUpdatedAt" in proposal.payload)
  );
}

/** The two catalog revisions the order must have been qualified against.
 * D1's probe stores them in its own proposal. The production tool does not, so
 * its caller must have read them from the database at presentation. */
function confirmedCatalog(
  payload: VoiceProposalRecord["payload"],
  observed: NonNullable<CreatedBooking["presentation"]>["catalog"],
) {
  const { runtimePolicyUpdatedAt, serviceProductUpdatedAt } = payload;
  const stored = { runtimePolicyUpdatedAt, serviceProductUpdatedAt };
  if (
    runtimePolicyUpdatedAt === undefined &&
    serviceProductUpdatedAt === undefined
  ) {
    requireState(observed, "Missing catalog revisions for the booking");
    return observed;
  }
  requireState(
    !observed || isDeepStrictEqual(observed, stored),
    "Observed catalog revisions differ from the confirmed proposal",
  );
  return stored;
}

export function verifyRequirements(
  order: OwnedOrderRecord,
  proposal: VoiceProposalRecord,
  assertedCaller: string | null,
  originalCaller?: string,
  catalog?: NonNullable<CreatedBooking["presentation"]>["catalog"],
) {
  // The active assignment and task can both inherit a corrupted order.
  // Validate the stored shape and eligibility before checking the defaults
  // and projections written by executeConfirmedProposalEffect.
  const requirements = validateBookingRequirements(order.bookingRequirements);
  const { payload, proposalRef } = proposal;
  let policyVersion = proposal.policyVersion;
  let validationReference = proposalRef;
  if (!isLegacyProposal(proposal)) {
    // qualifyResolved issues a fresh UUID and binds both catalog revisions.
    // The original presentation pins the scope and revisions independently.
    const q = order.bookingQualification;
    const { runtimePolicyUpdatedAt, serviceProductUpdatedAt } =
      confirmedCatalog(payload, catalog);
    requireState(
      q &&
        Number.isSafeInteger(q.scopeVersion) &&
        q.scopeVersion > 0 &&
        policyVersion === `scope-v${q.scopeVersion}` &&
        isDeepStrictEqual(payload.qualificationScope, {
          resourceScopeId: q.resourceScopeId,
          scopeVersion: q.scopeVersion,
        }) &&
        bookingInstant(runtimePolicyUpdatedAt) <=
          bookingInstant(order.createdAt) &&
        bookingInstant(serviceProductUpdatedAt) <=
          bookingInstant(order.createdAt) &&
        requirements.validationReference !== proposalRef &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
          requirements.validationReference,
        ),
      "Booking requirements lack the confirmed scope, policy or validation reference",
    );
    policyVersion = `voice-v1:${q.scopeVersion}:${runtimePolicyUpdatedAt}:${serviceProductUpdatedAt}`;
    validationReference = requirements.validationReference;
  }
  const expected = {
    passengerCount: payload.passengerCount ?? 1,
    luggageCount: payload.luggageCount ?? 0,
    luggageSize: payload.luggageSize ?? "standard",
    requiredCapabilities: payload.requiredCapabilities ?? [],
    driverContactRole: "passenger",
    policyVersion,
    validationReference,
  };
  const contact = { name: "Voice Caller", phone: assertedCaller };
  const notes =
    typeof payload.passengerInstructions === "string"
      ? payload.passengerInstructions
      : typeof payload.pickupNotes === "string"
        ? payload.pickupNotes
        : null;
  requireState(
    assertedCaller &&
      (originalCaller === undefined || originalCaller === assertedCaller) &&
      isDeepStrictEqual(requirements, {
        ...expected,
        bookerContact: contact,
        passengerContact: contact,
      }) &&
      order.luggageCount === requirements.luggageCount &&
      isDeepStrictEqual(order.passenger, requirements.passengerContact) &&
      order.notes === notes,
    "Booking requirements differ from confirmed booking",
  );
  // No contact data or free text in the replay digest.
  return computePayloadHash({ ...expected, proposalRef });
}

function bookingInstant(value: unknown) {
  const parsed = voiceAbsoluteTimeSchema.safeParse(value);
  const ms = parsed.success ? Date.parse(parsed.data) : NaN;
  requireState(Number.isFinite(ms), "Invalid booking timing instant");
  return ms;
}

function normalizedQualification(
  value: OwnedOrderRecord["bookingQualification"],
) {
  requireState(value, "Missing booking qualification");
  return {
    ...value,
    requestedAt: new Date(bookingInstant(value.requestedAt)).toISOString(),
  };
}

function verifyQualification(
  order: OwnedOrderRecord,
  fixture: VoiceAudioFixture,
  proposal: VoiceProposalRecord,
) {
  const { payload, locationEvidenceRefs } = proposal;
  const legacy = isLegacyProposal(proposal);
  const qualification = normalizedQualification(order.bookingQualification);
  const timing = bookingTimingSchema.safeParse(payload.timing).data;
  requireState(
    qualification.resourceScopeId === fixture.scopeId &&
      qualification.timeZone === "Asia/Taipei" &&
      qualification.runtimeProfileCode === "ordinary_taxi" &&
      order.runtimeProfileCode === qualification.runtimeProfileCode &&
      order.serviceProductCode === qualification.serviceProductCode &&
      timing &&
      timing.mode === qualification.timingMode &&
      order.timingMode === timing.mode &&
      ((timing.mode === "on_demand" &&
        order.dispatchSemantics === "realtime" &&
        order.serviceProductCode === "taxi_realtime") ||
        (timing.mode === "scheduled" &&
          order.dispatchSemantics === "reservation" &&
          order.serviceProductCode === "taxi_reservation")),
    "Booking qualification is outside the run scope or confirmed product and timing",
  );

  // The request starts at creation. Qualification finishes after the scope
  // and product reads, while both D1 stops must still be valid. Check the
  // original instants so a later replay can be past pickup.
  const requested = Date.parse(qualification.requestedAt);
  const validated = bookingInstant(qualification.validatedAt);
  if (!legacy) {
    const created = bookingInstant(order.createdAt);
    const expiry = bookingInstant(qualification.validUntil);
    // D1 gives both stops a two-minute lifetime before presenting them.
    // Their earlier expiry must cap the later qualification window.
    requireState(
      validated >= created &&
        validated < expiry &&
        expiry <= created + 120_000 &&
        expiry ===
          Math.min(
            bookingInstant(qualification.pickup?.validUntil),
            bookingInstant(qualification.dropoff?.validUntil),
          ),
      "Booking qualification timing is outside the confirmed location window",
    );
    requireState(
      locationEvidenceRefs.length === 2 &&
        locationEvidenceRefs.every((ref) => ref.trim().length > 0) &&
        locationEvidenceRefs[0] !== locationEvidenceRefs[1],
      "Missing distinct confirmed location references",
    );
  }
  if (timing.mode === "scheduled") {
    const pickup = bookingInstant(timing.pickup_at);
    requireState(
      requested === pickup &&
        bookingInstant(order.reservationWindowStart) === pickup &&
        bookingInstant(order.reservationWindowEnd) === pickup + 30 * 60_000,
      "Reservation timing differs from the confirmed pickup",
    );
  } else {
    requireState(
      order.reservationWindowStart === null &&
        order.reservationWindowEnd === null &&
        requested === bookingInstant(order.createdAt) &&
        (!legacy || requested === validated),
      "On-demand timing differs from booking creation",
    );
  }

  // evaluate() unions the codes of both stops. A single in-area stop can
  // therefore leave the expected code on an unserviceable journey.
  const area = qualification.serviceArea;
  const codes = [fixture.areaCode];
  requireState(
    area?.serviceProductType === order.serviceProductCode &&
      isDeepStrictEqual(area.serviceAreaCodes, codes) &&
      Array.isArray(area.stops) &&
      area.stops.length === 2,
    "Booking qualification is outside the run scope or service area",
  );
  for (const [index, kind] of (["pickup", "dropoff"] as const).entries()) {
    const resolved = qualification[kind];
    const address = resolved?.address;
    const stop = area.stops[index];
    requireState(
      address &&
        Number.isFinite(address.lat) &&
        Number.isFinite(address.lng) &&
        (legacy ||
          ("locationRef" in resolved &&
            resolved.locationRef === locationEvidenceRefs[index] &&
            "operationalStatus" in resolved &&
            resolved.operationalStatus === "eligible")) &&
        isDeepStrictEqual(resolved, payload[`${kind}Location`]) &&
        isDeepStrictEqual(order[kind], address) &&
        stop?.kind === kind &&
        isDeepStrictEqual(stop.location, {
          lat: address.lat,
          lng: address.lng,
        }) &&
        isDeepStrictEqual(stop.serviceAreaCodes, codes),
      "Confirmed location, order and service area qualification disagree",
    );
  }
  assertAutonomousServiceArea(area);
  // Bind all three copies even if a replay changes them together. Keep the
  // addresses and candidate references out of the snapshot and error text.
  return computePayloadHash(qualification);
}

function hasLiveDeadline(value: string | null | undefined, now: number) {
  if (!value || !isIso8601InstantWithTimezone(value)) return false;
  // Date.parse rolls an impossible day such as February 30 into March.
  // Check the calendar date separately to preserve valid timezone offsets.
  const day = value.slice(0, 10);
  return Date.parse(value) > now && new Date(day).toISOString().startsWith(day);
}

async function verifyDispatch(
  tx: VoiceQueryExecutor,
  owned: OwnedMobilityRepository,
  dispatch: OwnedOrderActionContext,
  fixture: VoiceAudioFixture,
  { orderId, expectOffer, initialDispatchJobId }: CreatedBooking,
  workStatus: string,
) {
  // The repository filters by relational order_id but returns JSON records.
  // Check even historical records before projecting away their order IDs.
  const belongsToOrder = (record: { orderId: string }) =>
    record.orderId === orderId;
  requireState(
    dispatch.orders.length === 1 &&
      dispatch.orders.every(belongsToOrder) &&
      dispatch.dispatchJobs.every(belongsToOrder) &&
      dispatch.dispatchAttempts.every(belongsToOrder) &&
      dispatch.dispatchAssignments.every(belongsToOrder) &&
      dispatch.driverTasks.every(belongsToOrder) &&
      dispatch.dispatchTraceLogs.every(belongsToOrder) &&
      dispatch.passengerDisclosureSnapshots.every(belongsToOrder),
    "Dispatch records disagree with the authorized order",
  );

  const jobs = new Map(
    dispatch.dispatchJobs.map((job) => [job.dispatchJobId, job]),
  );
  const tasks = new Map(
    dispatch.driverTasks.map((task) => [task.taskId, task]),
  );
  const assignments = dispatch.dispatchAssignments;
  const order = dispatch.orders[0];
  const byAssignment = new Map(assignments.map((a) => [a.assignmentId, a]));
  requireState(
    jobs.size === dispatch.dispatchJobs.length &&
      tasks.size === dispatch.driverTasks.length &&
      byAssignment.size === assignments.length &&
      tasks.size === assignments.length &&
      assignments.every((assignment) => {
        const task = tasks.get(assignment.taskId);
        return (
          assignment.assignmentId &&
          assignment.dispatchJobId &&
          assignment.taskId &&
          jobs.has(assignment.dispatchJobId) &&
          assignment.driverId === fixture.driverId &&
          assignment.vehicleId === fixture.vehicleId &&
          task?.assignmentId === assignment.assignmentId &&
          task.dispatchJobId === assignment.dispatchJobId &&
          task.driverId === fixture.driverId &&
          task.vehicleId === fixture.vehicleId
        );
      }),
    "Dispatch assignment or task is outside the run supply pair or has broken links",
  );

  // V0011 stores the lookup keys separately from record. Match each row to
  // its own JSON identity, even if two historical keys have been swapped.
  const { rows } = await tx.query<{
    kind: "job" | "assignment" | "task";
    record_id: string;
    dispatch_job_id: string;
    assignment_id: string | null;
    task_id: string | null;
    status: string;
  }>(
    `SELECT 'job' AS kind, record->>'dispatchJobId' AS record_id,
            dispatch_job_id, NULL::varchar AS assignment_id, NULL::varchar AS task_id, status
       FROM ops.phase1_dispatch_jobs WHERE order_id = $1
     UNION ALL
     SELECT 'assignment', record->>'assignmentId', dispatch_job_id, assignment_id, task_id, status
       FROM ops.phase1_dispatch_assignments WHERE order_id = $1
     UNION ALL
     SELECT 'task', record->>'taskId', dispatch_job_id, assignment_id, task_id, status
       FROM ops.phase1_driver_tasks WHERE order_id = $1`,
    [orderId],
  );
  requireState(
    rows.length === jobs.size + byAssignment.size + tasks.size &&
      rows.every((row) => {
        if (row.kind === "job") {
          return (
            row.record_id === row.dispatch_job_id &&
            jobs.get(row.record_id)?.status === row.status
          );
        }
        const record =
          row.kind === "assignment"
            ? byAssignment.get(row.record_id)
            : tasks.get(row.record_id);
        return (
          record &&
          record.dispatchJobId === row.dispatch_job_id &&
          record.assignmentId === row.assignment_id &&
          record.taskId === row.task_id &&
          record.status === row.status
        );
      }),
    "Stored dispatch keys or statuses disagree with the order records",
  );
  for (const task of tasks.values()) {
    requireState(
      isDeepStrictEqual(await owned.findDriverTaskForRead(task.taskId), task),
      "The driver task lookup did not return the same task",
    );
  }
  // buildDispatchAssignmentBundle copies both snapshots. A terminal offer
  // can retain an older qualification after a change or redispatch.
  for (const assignment of assignments) {
    if (assignment.status !== "assigned") continue;
    const task = tasks.get(assignment.taskId);
    requireState(
      order &&
        task &&
        [assignment, task].every(
          (record) =>
            record.serviceProductCode === order.serviceProductCode &&
            isDeepStrictEqual(
              normalizedQualification(record.bookingQualification),
              normalizedQualification(order.bookingQualification),
            ) &&
            isDeepStrictEqual(
              record.bookingRequirements,
              order.bookingRequirements,
            ),
        ),
      "Offer or driver task differs from the order qualification",
    );
  }
  if (!expectOffer && initialDispatchJobId === undefined) return;
  requireState(
    workStatus === "completed",
    "Voice dispatch work has not completed",
  );

  // Only a live offer needs an assigned job. A previous round can be terminal.
  const now = Date.now();
  requireState(
    order?.status === "assigned" &&
      assignments.some(
        ({ status, dispatchJobId, taskId, acceptanceDeadline }) =>
          status === "assigned" &&
          (initialDispatchJobId === undefined ||
            dispatchJobId === initialDispatchJobId) &&
          jobs.get(dispatchJobId)?.status === "assigned" &&
          tasks.get(taskId)?.status === "pending_acceptance" &&
          hasLiveDeadline(acceptanceDeadline, now),
      ),
    "No active offer with an assigned order, matching job and pending driver task",
  );
}

async function readInitialDispatchId(
  database: VoiceAudioDatabaseRun["database"],
  { orderId, tenantId }: OwnedOrderRecord,
  dispatchJobId: string,
) {
  const scope = `dispatch:order:${orderId}:assign`;
  const key = `order:${orderId}:request_dispatch`;
  // A fresh repository cannot see the command service's in-memory fallback.
  // The on-demand command returns "matching" before the offer assigns the job.
  const record = await new IdempotencyRepository(database).findByKey(
    scope,
    key,
  );
  requireState(
    record?.recordId &&
      record.scope === scope &&
      record.idempotencyKey === key &&
      record.tenantId === tenantId &&
      record.requestPath === `/owned-mobility/orders/${orderId}/dispatch` &&
      record.payloadHash === computePayloadHash({ mode: "auto" }) &&
      record.status === "completed" &&
      record.statusCode === 200 &&
      isDeepStrictEqual(record.responseBody, {
        dispatchJobId,
        status: "matching",
      }),
    "Expected a completed dispatch command for the observed job",
  );
  return record.recordId;
}

// executeConfirmedProposalEffect omits the manifest until the first binding.
// Reserve this digest for that exact, validated state.
const pendingRecordingSha256 = computePayloadHash({ recordingId: null });

function readOrderRecording(order: OwnedOrderRecord) {
  const { recordingId, complianceFlags } = order;
  const manifest =
    "recordingEvidenceRef" in order ? order.recordingEvidenceRef : undefined;
  const pending = recordingId === null;
  requireState(
    Array.isArray(complianceFlags) &&
      complianceFlags.every((flag) => typeof flag === "string"),
    "Missing order recording compliance flags",
  );
  // boundRecordingFlags clears these alongside recording_pending. Pin
  // them until completion and preserve all unrelated flags throughout.
  const recordingExceptions: string[] = [];
  const bindingFlags: string[] = [];
  const otherFlags: string[] = [];
  for (const flag of complianceFlags) {
    if (flag === "recording_missing" || flag === "recording_pending_callback")
      recordingExceptions.push(flag);
    else if (flag === "recording_pending" || flag === "recording_bound")
      bindingFlags.push(flag);
    else otherFlags.push(flag);
  }
  requireState(
    pending
      ? manifest === undefined &&
          isDeepStrictEqual(bindingFlags, ["recording_pending"])
      : typeof recordingId === "string" &&
          recordingId.trim() &&
          typeof manifest === "string" &&
          manifest.trim() &&
          !recordingExceptions.length &&
          isDeepStrictEqual(bindingFlags, ["recording_bound"]),
    "Order recording identity, manifest and compliance flags disagree",
  );
  return {
    recordingExceptions,
    orderRecordingSha256: pending
      ? pendingRecordingSha256
      : computePayloadHash({ recordingId, recordingEvidenceRef: manifest }),
    otherComplianceSha256: computePayloadHash(otherFlags),
  };
}

interface FinalizationWork {
  work_id: string;
  dedupe_key: string;
  status: string;
  payload_ref: string | null;
  attempt: number;
  lease_epoch: number;
}

async function readCompletion(
  tx: VoiceQueryExecutor,
  item: FinalizationWork,
  callId: string,
  recordingId: string,
) {
  // V0101 permits failed attempts before a successful retry. Only a
  // terminal success for the exact lease that completed the job counts.
  const { rows } = await tx.query<{
    attempt_audit_id: string;
    work_id: string;
    attempt_no: number;
    lease_epoch: number;
  }>(
    `SELECT attempt_audit_id, work_id, attempt_no, lease_epoch
       FROM voice.phase1_work_item_attempt_audits
      WHERE work_id = $1 AND attempt_stage = 'terminal'
        AND outcome = 'completed' AND finished_at IS NOT NULL`,
    [item.work_id],
  );
  const audit = rows[0];
  const recording = await readFinalizedCallRecording(tx, callId);
  requireState(
    rows.length === 1 &&
      audit?.attempt_audit_id &&
      audit.work_id === item.work_id &&
      item.attempt > 0 &&
      audit.attempt_no === item.attempt &&
      item.lease_epoch > 0 &&
      audit.lease_epoch === item.lease_epoch &&
      recording?.recordingId === recordingId &&
      recording.recordingEvidenceRef.trim(),
    "Missing matching finalize_recording completion audit or bound recording",
  );
  return {
    attemptId: audit.attempt_audit_id,
    recordingSha256: computePayloadHash(recording),
  };
}

export async function readHangup(
  tx: VoiceQueryExecutor,
  session: Pick<
    VoiceSessionRecord,
    | "voiceSessionId"
    | "callId"
    | "providerAccountId"
    | "providerCallId"
    | "dialogState"
    | "mediaState"
    | "recordingState"
    | "lastAppliedControlSequence"
    | "sessionVersion"
  >,
  brandId: string,
  {
    intentId,
    orderId,
    recordingWorkId,
    close,
    recorderClose,
    unrecordedClose,
  }: Pick<
    CreatedBooking,
    | "intentId"
    | "orderId"
    | "recordingWorkId"
    | "close"
    | "recorderClose"
    | "unrecordedClose"
  >,
  voice: VoiceBookingRepository,
) {
  const { voiceSessionId, callId } = session;
  // Fetch the entire session's closure set. Filtering to the expected event
  // or dedupe key here would hide duplicates written under another key. Work
  // that the callcenter queues for this call names no session.
  const { rows: events } = await tx.query<{
    event_id: string;
    leg_id: string | null;
    provider_account_id: string | null;
    source: string;
    source_event_id: string | null;
    event_type: string;
    sequence: string;
    occurred_at: Date;
    payload: unknown;
  }>(
    `SELECT event_id, leg_id, provider_account_id, source, source_event_id,
            event_type, sequence::text, occurred_at, payload
       FROM voice.session_event
      WHERE voice_session_id = $1 AND event_type IN ('call.ended', 'session.closed')`,
    [voiceSessionId],
  );
  const { rows: work } = await tx.query<FinalizationWork>(
    `SELECT work_id, dedupe_key, status, payload_ref, attempt, lease_epoch FROM voice.work_item
      WHERE work_type = 'finalize_recording'
        AND (voice_session_id = $1 OR dedupe_key = 'finalize_recording:call:' || $2)`,
    [voiceSessionId, callId],
  );
  if (recordingWorkId) {
    const setup = work.find((row) => row.work_id === recordingWorkId);
    requireState(
      setup?.status === "completed" &&
        setup.dedupe_key === `finalize_recording:ai:${callId}`,
      "Missing completed pre-booking recorder work",
    );
  }
  const finalizations = work.filter((row) => row.work_id !== recordingWorkId);
  requireState(
    [close, recorderClose, unrecordedClose].filter(Boolean).length <= 1,
    "Expected one kind of closure",
  );
  const observed = close ?? recorderClose ?? unrecordedClose;
  if (!observed) {
    requireState(
      session.dialogState !== "closed" &&
        !events.length &&
        !finalizations.length,
      "Unexpected closure before the observed hangup",
    );
    return null;
  }

  const event = events[0];
  const expected = close?.closeEvent;
  requireState(
    observed.voiceSessionId === voiceSessionId,
    "Expected the closure of this session",
  );
  const carrier = {
    carrierChannelId: session.providerCallId,
    carrierLegId: observed.pbxCarrierLegId,
  };
  requireState(
    session.dialogState === "closed" &&
      session.mediaState === "ended" &&
      events.length === 1 &&
      event?.event_id &&
      event.provider_account_id === session.providerAccountId &&
      event.leg_id === observed.pbxCarrierLegId &&
      (expected
        ? session.lastAppliedControlSequence === expected.sequence &&
          event.source === expected.source &&
          event.source_event_id === expected.sourceEventId &&
          event.event_type === expected.eventType &&
          event.sequence === String(expected.sequence) &&
          event.occurred_at.toISOString() === expected.occurredAt &&
          isDeepStrictEqual(event.payload, expected.payload)
        : // The hangup without a handoff has only this one shape.
          session.providerCallId &&
          event.source === "pbx_handoff" &&
          event.source_event_id === `session-close:${voiceSessionId}` &&
          event.event_type === "call.ended" &&
          isDeepStrictEqual(event.payload, carrier)),
    "Expected one matching durable close event",
  );
  if (!close && !recorderClose) {
    const recorded = await voice.readRecordingContinuation(
      voiceSessionId,
      undefined,
      tx,
    );
    requireState(
      !finalizations.length &&
        !recorded.some((entry) => entry.kind === "closure"),
      "Unexpected recording of a call without a recorder",
    );
    return {
      sessionVersion: session.sessionVersion,
      recordingState: session.recordingState,
      completion: null,
      eventId: event.event_id,
      sourceEventId: event.source_event_id,
      workId: null,
      dedupeKey: null,
      workPayloadSha256: null,
      closureSha256: null,
    };
  }
  const item = finalizations[0];
  // The close producer uses one context for the whole call. Its first
  // order can differ from the booking whose receipt we just verified.
  const context = await readVoiceRecordingContext(tx, voiceSessionId);
  const links = await voice.listCallResourceLinks(voiceSessionId, "order", tx);
  const callLinks = links.filter(
    (link) =>
      link.voiceSessionId === voiceSessionId &&
      link.callId === callId &&
      link.resourceType === "order",
  );
  requireState(
    context?.callId === callId &&
      context.brandId === brandId &&
      context.linkedOrderIds.includes(orderId) &&
      callLinks.some((link) => link.resourceRef === context.linkedOrderId) &&
      callLinks.some(
        (link) => link.resourceRef === orderId && link.intentId === intentId,
      ),
    "Expected the call's first recording link and the confirmed order's own link",
  );
  let payload: unknown;
  try {
    payload = JSON.parse(item?.payload_ref ?? "null");
  } catch {
    throw new Error("Invalid finalize_recording payload");
  }
  // Both producers insert the same dedupe key. Only the session producer
  // can win before a recorder closure exists. Read all scopes so neither a
  // duplicate closure nor a conflicting leg can disappear under a filter.
  const journal = await voice.readRecordingContinuation(
    voiceSessionId,
    undefined,
    tx,
  );
  const closures = journal.filter((entry) => entry.kind === "closure");
  const closure = closures[0];
  const { recordingId } = (close ?? recorderClose)!;
  const scope = {
    brandId,
    callId,
    recordingId,
    legId: observed.pbxCarrierLegId,
  };
  requireState(
    typeof recordingId === "string" &&
      recordingId.trim() &&
      (closure
        ? closures.length === 1 &&
          closure.eventKey === "closure" &&
          isDeepStrictEqual(closure.scope, scope) &&
          (!recorderClose ||
            (closure.payload.endedAt === recorderClose.endedAt &&
              closure.payload.endMs === recorderClose.endMs))
        : !recorderClose),
    "Expected one matching recording closure",
  );
  const sessionPayload = expected && {
    voiceSessionId,
    callId,
    brandId,
    linkedOrderId: context.linkedOrderId,
    recordingId,
    closedAt: expected.occurredAt,
  };
  // Both PBX handoff close paths omit the recorder ID. Only a matching
  // journal closure can resolve the explicit null in the original work.
  const handoffClose =
    expected?.sourceEventId === `session-close:${voiceSessionId}` &&
    expected.eventType === "call.ended" &&
    ((expected.source === "media_worker" && expected.payload === null) ||
      (expected.source === "pbx_handoff" &&
        session.providerCallId &&
        isDeepStrictEqual(expected.payload, carrier)));
  const sessionFirst =
    sessionPayload &&
    (isDeepStrictEqual(payload, sessionPayload) ||
      (closure &&
        handoffClose &&
        isDeepStrictEqual(payload, { ...sessionPayload, recordingId: null })));
  const recorderFirst =
    closure && isDeepStrictEqual(payload, { ...scope, voiceSessionId });
  requireState(
    finalizations.length === 1 &&
      item?.work_id &&
      item.dedupe_key === `finalize_recording:ai:${voiceSessionId}` &&
      (sessionFirst || recorderFirst),
    "Expected one matching durable finalize_recording work item",
  );
  // A pre-booking recorder may already have finalized the session. Only
  // the close job's own terminal attempt proves that this job completed.
  requireState(
    Number.isSafeInteger(session.sessionVersion) &&
      session.sessionVersion > 0 &&
      (session.recordingState === "finalizing" ||
        session.recordingState === "finalized") &&
      ((!recorderClose &&
        (item.status === "pending" || item.status === "leased")) ||
        (item.status === "completed" &&
          closure &&
          session.recordingState === "finalized")),
    "Expected pending, leased or durably completed finalize_recording work",
  );
  return {
    sessionVersion: session.sessionVersion,
    recordingState: session.recordingState,
    completion:
      item.status === "completed"
        ? await readCompletion(tx, item, callId, recordingId)
        : null,
    eventId: event.event_id,
    sourceEventId: event.source_event_id,
    workId: item.work_id,
    dedupeKey: item.dedupe_key,
    workPayloadSha256: computePayloadHash(payload),
    closureSha256: closure ? computePayloadHash(closure) : null,
  };
}

interface HandoffObservation {
  sessionId: string;
  handoffId: string;
  initialLease: number;
  lease: number;
  phase: "queued" | "connecting" | "acknowledged";
  mediaAckVersion?: number;
}

export function bindVoiceAudioReadback(
  run: VoiceAudioDatabaseRun,
  fixture: VoiceAudioFixture,
) {
  requireState(
    run.runId === fixture.runId,
    "Voice audio fixture belongs to another run",
  );
  const { database } = run;
  const voice = new VoiceBookingRepository(database);
  const sessions = new VoiceSessionRepository(database);
  const owned = new OwnedMobilityRepository(database);
  const authorization = new VoiceBookingAuthorizationService(voice);
  const queue = new VoiceHandoffQueueRepository(database);
  const lines = new VoiceLineScopeService(voice);

  async function requireOwnedSession(sessionId: string) {
    const session = await voice.findSessionById(sessionId);
    requireState(
      session &&
        session.resourceScopeId === fixture.scopeId &&
        session.providerAccountId === fixture.providerAccountId &&
        session.lineBindingId === fixture.lineBindingId &&
        session.routeProfileId === fixture.routeProfileId &&
        session.routeProfileVersion === fixture.routeProfileVersion,
      "Voice audio session is outside the run",
    );
    const line = await lines.resolveLineScope(fixture);
    requireState(
      line.lineBinding.lineBindingId === fixture.lineBindingId &&
        line.lineBinding.brandId === fixture.brandId &&
        line.resourceScope.brandId === fixture.brandId &&
        line.resourceScope.scopeId === fixture.scopeId,
      "Voice audio line no longer resolves to this run",
    );
    return session;
  }

  return {
    async createdBooking(input: CreatedBooking) {
      return database.withTransaction(async (tx) => {
        await tx.query(
          "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
        );
        const session = await requireOwnedSession(input.sessionId);
        const intent = await voice.findIntentById(input.intentId);
        const proposal = await voice.findProposalByRef(input.proposalRef);
        const confirmation = await voice.findConfirmationById(
          input.confirmationId,
        );

        requireState(
          intent && proposal && confirmation,
          "Create booking is missing matching durable confirmation and intent",
        );
        verifyConfirmation(input, intent, proposal, confirmation);

        const scope = await authorization.assertAuthorizedOrderAccess(
          input.sessionId,
          fixture.scopeId,
          input.orderId,
        );
        requireState(
          scope.grantedBy === "session",
          "Create booking has no session ownership",
        );
        const receipt = await voice.findReceiptByActionKey(
          fixture.brandId,
          session.callId,
          intent.intentId,
          intent.action,
        );
        const operation = await voice.findOperationReceiptByExecutionRef(
          input.sessionId,
          input.operationRef,
        );
        // executeConfirmedProposalEffect hashes these references in this order.
        const receiptHash = createHash("sha256")
          .update(
            JSON.stringify({
              proposalRef: proposal.proposalRef,
              operationRef: proposal.operationRef,
              intentId: proposal.intentId,
            }),
          )
          .digest("hex");
        requireState(
          receipt?.commandId &&
            receipt.brandId === fixture.brandId &&
            receipt.callId === session.callId &&
            receipt.intentId === intent.intentId &&
            receipt.action === intent.action &&
            receipt.payloadHash === receiptHash &&
            (confirmation.consumedCommandId == null ||
              confirmation.consumedCommandId === receipt.commandId) &&
            receipt.status === "succeeded" &&
            receipt.orderId === input.orderId &&
            operation?.state === "succeeded" &&
            operation.actionKey ===
              `${receipt.brandId}:${receipt.callId}:${receipt.intentId}:${receipt.action}` &&
            operation.operationRef === input.operationRef &&
            operation.taskRef === proposal.taskRef &&
            operation.effect === proposal.effect &&
            operation.resourceType === "order" &&
            operation.resourceRef === input.orderId &&
            operation.updatedAt === receipt.updatedAt &&
            operation.receiptVersion === receipt.resultVersion,
          "Action and execution readbacks disagree with the committed receipt",
        );
        // The operation view takes action from the intent and omits command_id.
        // A second receipt can therefore project the same key and version.
        const { rows: commands } = await tx.query<{ command_id: string }>(
          "SELECT command_id FROM voice.command_receipt WHERE intent_id = $1",
          [intent.intentId],
        );
        requireState(
          commands.length === 1 &&
            commands[0]?.command_id === receipt.commandId,
          "Expected one command receipt for the confirmed booking intent",
        );

        // V0088 makes voice_intent_id unique, while V0147 allows multiple
        // intents per call. Check the generated confirmation column across
        // the run before narrowing the repository read to the original ID.
        const { rows: confirmedOrders } = await tx.query<{ order_id: string }>(
          `SELECT order_id FROM ops.phase1_owned_orders
            WHERE customer_confirmation_id = $1 LIMIT 2`,
          [confirmation.confirmationId],
        );
        requireState(
          confirmedOrders.length === 1 &&
            confirmedOrders[0]?.order_id === input.orderId,
          "Expected exactly one order matching the consumed confirmation and receipt",
        );

        const dispatch = await owned.loadOrderActionContext({
          orderId: input.orderId,
        });
        const order = dispatch?.orders[0];
        requireState(
          dispatch &&
            order &&
            matchesVoiceOrder(order, fixture, input, session.callId),
          "Owned order is missing or outside the run scope or service area",
        );
        requireState(
          Number.isSafeInteger(receipt.resultVersion) &&
            receipt.resultVersion > 0 &&
            order.aggregateVersion !== undefined &&
            Number.isSafeInteger(order.aggregateVersion) &&
            order.aggregateVersion >= receipt.resultVersion,
          "Invalid order version or order older than the creation receipt",
        );
        const requirementsSha256 = verifyRequirements(
          order,
          proposal,
          await sessions.findAssertedCallerPhone(session.voiceSessionId),
          input.presentation?.assertedCallerPhone,
          input.presentation?.catalog,
        );
        const qualificationSha256 = verifyQualification(
          order,
          fixture,
          proposal,
        );

        // Keep the predicate command-wide. Filtering on the expected session
        // or dedupe key would hide a second, misbound request for this command.
        const { rows: dispatchWork } = await tx.query<{
          work_id: string;
          command_id: string;
          voice_session_id: string | null;
          dedupe_key: string;
          payload_ref: string | null;
          status: string;
        }>(
          `SELECT work_id, command_id, voice_session_id, dedupe_key, payload_ref, status
             FROM voice.work_item
            WHERE command_id = $1 AND work_type = 'request_dispatch'`,
          [receipt.commandId],
        );
        const work = dispatchWork[0];
        requireState(
          dispatchWork.length === 1 &&
            work?.work_id &&
            work.command_id === receipt.commandId &&
            work.voice_session_id === input.sessionId &&
            work.dedupe_key === `${receipt.commandId}:request_dispatch` &&
            work.payload_ref === receipt.commandId &&
            (work.status === "pending" ||
              work.status === "leased" ||
              work.status === "completed"),
          "Expected one durable voice dispatch work item for the session and command",
        );
        await verifyDispatch(tx, owned, dispatch, fixture, input, work.status);

        const hangup = await readHangup(
          tx,
          session,
          fixture.brandId,
          input,
          voice,
        );
        const recording = readOrderRecording(order);
        requireState(
          !hangup?.completion ||
            hangup.completion.recordingSha256 ===
              recording.orderRecordingSha256,
          "Completed finalize_recording differs from the order's recording",
        );
        return {
          action: intent.action,
          intentId: intent.intentId,
          operationRef: intent.operationRef,
          confirmationId: confirmation.confirmationId,
          proposalVersion: proposal.proposalVersion,
          draftVersion: confirmation.draftVersion,
          receiptId: receipt.commandId,
          receiptVersion: receipt.resultVersion,
          orderId: order.orderId,
          orderVersion: order.aggregateVersion,
          orderStatus: order.status,
          ...recording,
          qualificationSha256,
          requirementsSha256,
          callState: session.dialogState,
          hangup,
          dispatchWorkId: work.work_id,
          dispatchWorkStatus: work.status,
          dispatchCommandId:
            input.initialDispatchJobId === undefined
              ? null
              : await readInitialDispatchId(
                  database,
                  order,
                  input.initialDispatchJobId,
                ),
          dispatchJobs: dispatch.dispatchJobs
            .map((job) => ({
              id: job.dispatchJobId,
              status: job.status,
            }))
            .sort((a, b) => a.id.localeCompare(b.id)),
          offers: dispatch.dispatchAssignments
            .map((assignment) => ({
              id: assignment.assignmentId,
              jobId: assignment.dispatchJobId,
              taskId: assignment.taskId,
              status: assignment.status,
              acceptanceDeadline: assignment.acceptanceDeadline ?? null,
            }))
            .sort((a, b) => a.id.localeCompare(b.id)),
          driverTasks: dispatch.driverTasks
            .map((task) => ({
              id: task.taskId,
              assignmentId: task.assignmentId,
              status: task.status,
            }))
            .sort((a, b) => a.id.localeCompare(b.id)),
        };
      });
    },

    async handoff(input: HandoffObservation) {
      return database.withTransaction(async (tx) => {
        await tx.query(
          "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
        );
        const session = await requireOwnedSession(input.sessionId);
        const item = await queue.find(input.handoffId);
        requireState(
          item &&
            item.voiceSessionId === input.sessionId &&
            item.callId === session.callId &&
            item.resourceScopeId === fixture.scopeId &&
            item.target === fixture.handoffQueueTarget &&
            item.targetKind === "human_queue" &&
            session.leaseEpoch === input.lease &&
            (input.phase === "queued"
              ? input.lease === input.initialLease
              : input.lease > input.initialLease),
          "Handoff queue or lease evidence is missing or outside the run",
        );
        // PBX bridge completion commits both raw statuses before media activation.
        // Only the service projection can expose that bridge as connected.
        const publicStatus = resolvePublicHandoffStatus(item);
        const noAck = item.mediaAckAt == null && item.mediaAckVersion == null;
        const humanBridge =
          item.status === "connected" &&
          item.handoffStatus === "connected" &&
          item.assignedAgentId === fixture.agentId &&
          session.controlOwner === "human" &&
          item.reboundLeaseEpoch === input.lease - 1 &&
          item.reboundLeaseEpoch > input.initialLease;
        if (input.phase === "queued") {
          requireState(
            item.status === "queued" &&
              item.handoffStatus === "queued" &&
              publicStatus === "queued" &&
              !item.assignedAgentId &&
              session.controlOwner === "ai" &&
              session.conversationMode === "handoff_wait" &&
              noAck,
            "Handoff is not waiting in the unassigned queue",
          );
        } else if (input.phase === "connecting") {
          const takeover =
            item.status === "bridging" &&
            item.handoffStatus === "connecting" &&
            item.assignedAgentId === fixture.agentId &&
            session.controlOwner === "coordinator" &&
            item.reboundLeaseEpoch === input.lease;
          requireState(
            (takeover || humanBridge) &&
              session.conversationMode === "connecting" &&
              publicStatus === "connecting" &&
              noAck,
            "Handoff state is inconsistent before durable media acknowledgement",
          );
        } else {
          requireState(
            humanBridge &&
              session.conversationMode === "human" &&
              publicStatus === "connected" &&
              item.mediaAckAt &&
              item.mediaAckVersion != null &&
              item.mediaAckVersion > 0 &&
              item.mediaAckVersion === input.mediaAckVersion,
            "Connected handoff is missing the committed human owner and media ACK",
          );
        }
        return {
          handoffId: item.handoffId,
          queueStatus: item.status,
          publicStatus,
          lease: session.leaseEpoch,
          reboundLease: item.reboundLeaseEpoch ?? null,
          owner: session.controlOwner,
          mediaAckAt: item.mediaAckAt ?? null,
          mediaAckVersion: item.mediaAckVersion ?? null,
          sessionVersion: session.sessionVersion,
        };
      });
    },

    // Probe the product authority against a legitimate session with a mismatched
    // scope. Only an actual 403 from the production service counts.
    async requireScopeDenied(sessionId: string, foreignScopeId: string) {
      await requireOwnedSession(sessionId);
      requireState(
        foreignScopeId !== fixture.scopeId,
        "Expected a foreign scope",
      );
      try {
        await authorization.resolveBoundOrderId(sessionId, foreignScopeId);
      } catch (error) {
        if (
          error instanceof ApiRequestError &&
          error.getStatus() === 403 &&
          error.code === "VOICE_SCOPE_DENIED"
        ) {
          return { code: error.code, status: 403 };
        }
        throw error;
      }
      throw new Error(
        "Product authorization accepted another run's resource scope",
      );
    },
  };
}

type BookingReadback = Awaited<
  ReturnType<ReturnType<typeof bindVoiceAudioReadback>["createdBooking"]>
>;

/** Only the isolated D1 probe owns the interval before the first runner. */
export function assertAwaitingFirstDispatch(snapshot: BookingReadback) {
  requireState(
    snapshot.orderStatus === "created" &&
      snapshot.dispatchWorkStatus === "pending" &&
      snapshot.dispatchJobs.length === 0 &&
      snapshot.offers.length === 0 &&
      snapshot.driverTasks.length === 0,
    "Expected a created order, pending work and no results before first dispatch",
  );
}

export function assertDispatchRun(
  pending: BookingReadback,
  runner: VoiceWorkExecutionResult | null,
  offered: BookingReadback,
) {
  requireState(
    pending.dispatchWorkStatus === "pending" &&
      runner?.success &&
      runner.workType === "request_dispatch" &&
      runner.commandId === pending.receiptId &&
      runner.workId === pending.dispatchWorkId &&
      offered.dispatchWorkId === runner.workId &&
      offered.dispatchWorkStatus === "completed" &&
      offered.receiptId === pending.receiptId &&
      offered.receiptVersion === pending.receiptVersion &&
      offered.intentId === pending.intentId &&
      offered.operationRef === pending.operationRef &&
      offered.proposalVersion === pending.proposalVersion &&
      offered.confirmationId === pending.confirmationId &&
      offered.draftVersion === pending.draftVersion &&
      offered.orderId === pending.orderId &&
      offered.qualificationSha256 === pending.qualificationSha256 &&
      offered.requirementsSha256 === pending.requirementsSha256,
    "Runner did not complete the pending dispatch work for this booking",
  );
  // The receipt can predate both reads. Recovery may keep the same version.
  requireState(
    offered.orderVersion >= pending.orderVersion,
    "Order version regressed during dispatch",
  );

  // Only initialDispatchJobId reads carry this command proof. Ordinary
  // retries may recover an offer without another dispatch write.
  if (offered.dispatchCommandId === null) return;
  assertAwaitingFirstDispatch(pending);
  const result = runner.result as AutonomousDispatchOfferResult | undefined;
  const offer = offered.offers[0];
  requireState(
    result?.status === "offered" &&
      result.round === 1 &&
      result.orderId === pending.orderId &&
      offered.dispatchJobs.length === 1 &&
      offered.offers.length === 1 &&
      offered.driverTasks.length === 1 &&
      offer &&
      offer.id === result.assignmentId &&
      offer.jobId === result.dispatchJobId &&
      offer.taskId === result.taskId &&
      offer.acceptanceDeadline === result.acceptanceDeadline,
    "Expected one new offer matching the first dispatch result",
  );
}

export function assertHangupReplay(
  before: BookingReadback,
  closed: BookingReadback,
  after: BookingReadback,
) {
  requireState(
    before.callState !== "closed" &&
      before.hangup === null &&
      closed.callState === "closed" &&
      closed.hangup &&
      after.callState === "closed" &&
      after.hangup,
    "Replay must be observed across persisted call closure",
  );
  // completeWorkItemWithDomainState finalizes the session and advances
  // its version once, even if the pre-booking job already finalized it.
  const completedNow = !closed.hangup.completion && after.hangup.completion;
  const expectedHangup = {
    ...closed.hangup,
    ...(completedNow && {
      sessionVersion: closed.hangup.sessionVersion + 1,
      recordingState: "finalized",
      completion: completedNow,
    }),
    // The append-only journal may acquire the closure after the first read.
    closureSha256: closed.hangup.closureSha256 ?? after.hangup.closureSha256,
  };
  requireState(
    isDeepStrictEqual(expectedHangup, after.hangup),
    "Hangup replay changed the close event or finalize_recording work",
  );

  // The runner can commit on either side of the first post-close read.
  // Derive both expected orders from the original, so the binding can
  // advance the version exactly once and never replace a prior recording.
  for (const snapshot of [closed, after]) {
    const hangup = snapshot.hangup!;
    const completion = hangup.completion;
    requireState(
      !completion ||
        (completion.attemptId &&
          hangup.closureSha256 &&
          hangup.recordingState === "finalized" &&
          completion.recordingSha256 !== pendingRecordingSha256 &&
          completion.recordingSha256 === snapshot.orderRecordingSha256),
      "Hangup replay changed the close event or finalize_recording work",
    );
    const firstBinding =
      before.orderRecordingSha256 === pendingRecordingSha256 && completion;
    const expected = {
      ...before,
      callState: "closed",
      hangup,
      ...(firstBinding && {
        orderRecordingSha256: firstBinding.recordingSha256,
        recordingExceptions: [],
        orderStatus:
          before.orderStatus === "recording_pending"
            ? "ready_for_dispatch"
            : before.orderStatus,
        orderVersion: before.orderVersion + 1,
      }),
    };
    requireState(
      isDeepStrictEqual(expected, snapshot),
      "Hangup replay changed the committed booking or dispatch readback",
    );
  }
}
