import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { JwtAuthService } from "../../../../../apps/api/src/common/auth/jwt-auth.service";
import { OpsDispatchEventsService } from "../../../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { DriverDeviceSessionRepository } from "../../../../../apps/api/src/modules/auth/driver-device-session.repository";
import { DriverDeviceSessionService } from "../../../../../apps/api/src/modules/auth/driver-device-session.service";
import { DriverProfileService } from "../../../../../apps/api/src/modules/driver-profile/driver-profile.service";
import { RegulatoryRegistryRepository } from "../../../../../apps/api/src/modules/regulatory-registry/regulatory-registry.repository";
import { RegulatoryRegistryService } from "../../../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";
import { ServiceProductRepository } from "../../../../../apps/api/src/modules/service-product/service-product.repository";
import { ServiceProductService } from "../../../../../apps/api/src/modules/service-product/service-product.service";
import { VehicleEligibilityRepository } from "../../../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.repository";
import { VehicleEligibilityService } from "../../../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.service";
import { VoiceBookingRepository } from "../../../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { bindVoiceAudioReadback } from "../../api-db/readback";
import type { VoiceAudioDatabaseRun } from "../../api-db/postgres-run";
import type { VoiceAudioFixture } from "../../api-db/run-fixture";

const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");

function matchesTaipeiSlot(actualIso: string, expectedIso: string): boolean {
  if (
    !/(?:Z|[+-]\d{2}:\d{2})$/.test(actualIso) ||
    !/(?:Z|[+-]\d{2}:\d{2})$/.test(expectedIso)
  )
    return false;
  const actualMs = Date.parse(actualIso);
  const expectedMs = Date.parse(expectedIso);
  return (
    Number.isFinite(actualMs) &&
    Number.isFinite(expectedMs) &&
    actualMs === expectedMs
  );
}

type Tx = Parameters<
  Parameters<VoiceAudioDatabaseRun["database"]["withTransaction"]>[0]
>[0];

// Every DEV-5 readback step executes inside a REPEATABLE READ, READ ONLY transaction.
export async function withRepeatableReadOnly<T>(
  run: VoiceAudioDatabaseRun,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return run.database.withTransaction(async (tx) => {
    await tx.query(
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
    return fn(tx);
  });
}

// Each call owns the entire migrated database. Include unlinked effects so a
// wrong call id / brand cannot hide a write in the refusal control.
export async function effects({ database }: VoiceAudioDatabaseRun) {
  const { rows } = await database.query<{
    orders: number;
    jobs: number;
    assignments: number;
    tasks: number;
    dispatch: number;
    receipts: number;
    consumed: number;
    change_receipts: number;
    cancel_receipts: number;
    identity_grants: number;
  }>(`SELECT
    (SELECT count(*)::int FROM ops.phase1_owned_orders) orders,
    (SELECT count(*)::int FROM ops.phase1_dispatch_jobs) jobs,
    (SELECT count(*)::int FROM ops.phase1_dispatch_assignments) assignments,
    (SELECT count(*)::int FROM ops.phase1_driver_tasks) tasks,
    (SELECT count(*)::int FROM voice.work_item WHERE work_type='request_dispatch') dispatch,
    (SELECT count(*)::int FROM voice.command_receipt WHERE action='create_owned_order') receipts,
    (SELECT count(*)::int FROM voice.confirmation WHERE state='consumed') consumed,
    (SELECT count(*)::int FROM voice.intent WHERE action='change_booking' AND status='committed') change_receipts,
    (SELECT count(*)::int FROM voice.intent WHERE action='cancel_booking' AND status='committed') cancel_receipts,
    (SELECT count(*)::int FROM voice.identity_grant WHERE revoked_at IS NULL AND account_verified = true) identity_grants`);
  if (!rows[0]) throw Error("counts_unavailable");
  return rows[0];
}

// What an operator does once per driver: the one-time token with which the
// driver's phone signs in to the API.
export async function inviteDriver(
  { database }: VoiceAudioDatabaseRun,
  { driverId }: Pick<VoiceAudioFixture, "driverId">,
) {
  const { activationToken } = await new DriverDeviceSessionService(
    new JwtAuthService(),
    new DriverProfileService(new AuditNotificationService()),
    new DriverDeviceSessionRepository(database),
  ).issueRegistrationInvitation({ driverId });
  return activationToken;
}

// DEFAULT_MATRIX omits "taxi_reservation", and run-fixture.ts (outside DEV-5
// write_scopes) only activates the product in ServiceAreaService/ServiceProductService.
// Enable it through the official VehicleEligibilityService method before B02/B03.
export async function enableReservationSupply(
  { database }: VoiceAudioDatabaseRun,
  fixture: Pick<VoiceAudioFixture, "brandId" | "vehicleId">,
) {
  const audit = new AuditNotificationService();
  const registry = new RegulatoryRegistryService(
    new OpsDispatchEventsService(new EventEmitter() as never),
    audit,
    new DriverProfileService(audit),
    new RegulatoryRegistryRepository(database),
  );
  const products = new ServiceProductService(
    audit,
    new ServiceProductRepository(database),
  );
  const eligibility = new VehicleEligibilityService(
    registry,
    audit,
    new VehicleEligibilityRepository(database),
    products,
  );
  await registry.prepareDispatchSupply("standard_taxi");
  await products.prepareRuntimeProfileServiceProduct(
    "ordinary_taxi",
    "taxi_reservation",
  );
  await eligibility.enableServiceProductForSupply(
    "taxi_reservation",
    [fixture.vehicleId],
    {
      actorId: fixture.brandId,
      actorType: "system",
      tenantId: null,
    },
  );
}

interface Slot {
  voice_session_id: string;
  call_id: string;
  input_epoch: number;
  readback_playback_id: string | null;
  proposal_id: string | null;
  dialog_state: string;
  media_state: string;
  control_owner: string;
  confirmation_state: string;
  session_version: number;
  caller_present: boolean;
  handoff_queued: boolean;
  active_confirmation_id: string | null;
  confirmation_id: string | null;
  state: string | null;
  decision: string | null;
  armed_after_playback_seq: string | null;
  playback_generation: number | null;
  effect: string | null;
  confirmation_purpose: string | null;
  timing: string | null;
  pickup_at: string | null;
  route_matches: boolean | null;
  intent_id: string | null;
  proposal_ref: string | null;
  operation_ref: string | null;
  proposal_status: string | null;
  proposal_current: boolean | null;
  receipt_status: string | null;
  order_id: string | null;
  order_status: string | null;
  order_version: number | null;
  order_pickup_at: string | null;
  order_passenger_sha256: string | null;
  call_has_commit_receipt: boolean;
  has_unarmed_cancel_preview: boolean;
  identity_grant_count: number;
  work_status: string | null;
  job_id: string | null;
}

type RawSlotRow = Omit<Slot, "order_passenger_sha256"> & {
  order_passenger: unknown;
};

export interface ReadSlotOptions {
  purpose?: "create_booking" | "change_booking" | "cancel_booking";
  orderId?: string;
}

// Keep tracking the *presented* slot when rejection clears active_confirmation_id.
export async function readSlot(
  run: VoiceAudioDatabaseRun,
  fixture: VoiceAudioFixture,
  channel: string,
  presented?: string,
  options?: ReadSlotOptions,
): Promise<Slot | undefined> {
  const { rows } = await run.database.query<RawSlotRow>(
    `
    SELECT s.voice_session_id, s.call_id, s.input_epoch, s.dialog_state, s.media_state, s.control_owner,
           s.confirmation_state, s.session_version, s.active_confirmation_id,
           coalesce(crm.record->>'callerPhone','') NOT IN ('','unknown') AS caller_present,
           EXISTS (SELECT FROM voice.handoff h WHERE h.voice_session_id=s.voice_session_id
             AND h.call_id=s.call_id AND h.resource_scope_id=s.resource_scope_id
             AND h.state IN ('queued','claimed','active')) AS handoff_queued,
           EXISTS (SELECT FROM voice.proposal cp WHERE cp.voice_session_id=s.voice_session_id
             AND cp.effect='cancel_booking' AND cp.status <> 'consumed') AS has_unarmed_cancel_preview,
           (EXISTS (SELECT FROM voice.command_receipt mr WHERE mr.call_id=s.call_id
             AND mr.action IN ('create_owned_order','change_booking','cancel_booking')
             AND mr.status='succeeded')
            OR EXISTS (SELECT FROM voice.intent mi WHERE mi.voice_session_id=s.voice_session_id
             AND mi.action IN ('change_booking','cancel_booking')
             AND mi.status='committed')) AS call_has_commit_receipt,
           (SELECT count(*)::int FROM voice.identity_grant ig
             WHERE ig.voice_session_id=s.voice_session_id
               AND ig.revoked_at IS NULL
               AND ig.expires_at > now()
               AND ig.account_verified = true) AS identity_grant_count,
           c.confirmation_id,c.state,c.decision,c.armed_after_playback_seq,c.playback_generation,
           c.readback_playback_id,c.proposal_id,c.confirmation_purpose,
           p.effect,p.payload#>>'{timing,mode}' AS timing,
           coalesce(p.payload#>>'{timing,pickupAt}', p.payload#>>'{timing,pickup_at}',
                    p.payload#>>'{changes,timing,pickupAt}', p.payload#>>'{changes,timing,pickup_at}') AS pickup_at,
           (p.payload#>>'{pickupLocation,address,placeId}'='audio-pickup' AND
            p.payload#>>'{dropoffLocation,address,placeId}'='audio-dropoff' AND
            p.payload->>'passengerCount'='1') AS route_matches,
           p.intent_id,p.proposal_ref,p.operation_ref,p.status AS proposal_status,
           p.expires_at > now() AS proposal_current,
           CASE WHEN p.effect='create_booking' THEN r.status
                WHEN r.status IS NOT NULL THEN r.status
                WHEN i.status='committed' THEN 'succeeded'
                WHEN i.status='failed' THEN 'failed'
                WHEN i.status='abandoned' THEN 'rejected'
                ELSE NULL END AS receipt_status,
           CASE WHEN p.effect='create_booking' THEN r.order_id
                ELSE coalesce(r.order_id, CASE WHEN i.status='committed' THEN i.bound_order_id ELSE NULL END)
                END AS order_id,
           target_o.status AS order_status,
           (target_o.record->>'aggregateVersion')::int AS order_version,
           coalesce(target_o.record->>'reservationWindowStart', target_o.record#>>'{bookingQualification,requestedAt}') AS order_pickup_at,
           target_o.record->'passenger' AS order_passenger,
           w.status AS work_status,j.dispatch_job_id AS job_id
    FROM voice.session s
    JOIN crm.phase1_call_sessions crm ON crm.call_id=s.call_id
    LEFT JOIN voice.confirmation c ON c.voice_session_id=s.voice_session_id
      AND c.confirmation_id=coalesce($5::uuid,s.active_confirmation_id)
      AND c.confirmation_method='speech_llm'
      AND ($6::varchar IS NULL AND c.confirmation_purpose IN ('create_booking','change_booking','cancel_booking')
           OR c.confirmation_purpose=$6::varchar)
    LEFT JOIN voice.proposal p ON p.proposal_id=c.proposal_id
      AND p.voice_session_id=s.voice_session_id AND p.intent_id=c.intent_id
    LEFT JOIN voice.intent i ON i.intent_id=p.intent_id AND i.voice_session_id=s.voice_session_id
    LEFT JOIN voice.command_receipt r ON r.intent_id=p.intent_id AND r.call_id=s.call_id
      AND r.action = CASE p.effect WHEN 'create_booking' THEN 'create_owned_order' ELSE p.effect END
    LEFT JOIN ops.phase1_owned_orders target_o ON target_o.order_id = $7::varchar
    LEFT JOIN voice.work_item w ON w.command_id=r.command_id AND w.work_type='request_dispatch'
    LEFT JOIN ops.phase1_dispatch_jobs j ON j.order_id=r.order_id
    WHERE s.provider_account_id=$1 AND s.provider_call_id=$2 AND s.resource_scope_id=$3 AND s.line_binding_id=$4`,
    [
      fixture.providerAccountId,
      channel,
      fixture.scopeId,
      fixture.lineBindingId,
      presented ?? null,
      options?.purpose ?? null,
      options?.orderId ?? null,
    ],
  );
  if (rows.length > 1) throw Error("ambiguous_binding");
  const row = rows[0];
  if (!row) return undefined;
  const { order_passenger, ...rest } = row;
  return {
    ...rest,
    order_passenger_sha256:
      order_passenger != null ? hash(JSON.stringify(order_passenger)) : null,
  };
}

// The two background jobs of a call that has ended, and what they left behind.
// Why the last attempt at a job failed, as far as that is a fixed code. The
// receipt is public, and any other error text could contain a value.
export function failureCode(error: string | null) {
  if (error === null) return null;
  return (
    /^[A-Za-z]+(?:_[A-Za-z]+)+(?::\d{3})?(?=$|[:\s])/.exec(error)?.[0] ??
    "other"
  );
}

export async function readSettlement(
  run: VoiceAudioDatabaseRun,
  voiceSessionId: string,
) {
  const { rows } = await run.database.query<{
    leg_id: string;
    session_open: boolean;
    evidence_ref: string | null;
    recording: string | null;
    recording_attempts: number | null;
    recording_error: string | null;
    dispatch: string | null;
    dispatch_attempts: number | null;
    dispatch_error: string | null;
    order_bound: boolean | null;
  }>(
    `
    SELECT l.leg_id, s.dialog_state <> 'closed' AS session_open,
           crm.record->>'recordingEvidenceRef' AS evidence_ref,
           f.status AS recording, f.attempt AS recording_attempts,
           f.last_error AS recording_error,
           d.status AS dispatch, d.attempt AS dispatch_attempts,
           d.last_error AS dispatch_error,
           o.record->>'recordingId' = crm.record->>'recordingId' AND
             o.record->>'recordingEvidenceRef' = crm.record->>'recordingEvidenceRef'
             AS order_bound
    FROM voice.session s
    JOIN crm.phase1_call_sessions crm ON crm.call_id=s.call_id
    JOIN voice.call_leg l ON l.voice_session_id=s.voice_session_id
    LEFT JOIN voice.work_item f ON f.voice_session_id=s.voice_session_id
      AND f.work_type='finalize_recording'
    LEFT JOIN voice.work_item d ON d.voice_session_id=s.voice_session_id
      AND d.work_type='request_dispatch'
    LEFT JOIN ops.phase1_owned_orders o ON o.call_id=s.call_id
    WHERE s.voice_session_id=$1`,
    [voiceSessionId],
  );
  const [row] = rows;
  if (!row || rows.length !== 1) throw Error("ambiguous_settlement");
  const { leg_id, evidence_ref, ...report } = row;
  report.recording_error = failureCode(row.recording_error);
  report.dispatch_error = failureCode(row.dispatch_error);
  return { legId: leg_id, evidenceRef: evidence_ref, report };
}

export function publicState(s?: Slot) {
  if (!s) return null;
  return {
    session_sha256: hash(s.voice_session_id),
    dialog: s.dialog_state,
    media: s.media_state,
    owner: s.control_owner,
    version: s.session_version,
    caller_present: s.caller_present,
    handoff_queued: s.handoff_queued,
    confirmation: s.confirmation_state,
    slot: s.state,
    decision:
      s.decision === "reject" || s.decision === "confirm" ? s.decision : null,
    proposal: s.proposal_status,
    receipt: s.receipt_status,
    dispatch: s.work_status,
    route_matches: s.route_matches,
  };
}

// Retain the proposal and the session epoch *before* the caller answers.
// Do not derive the expected values from the consumed confirmation's JSON.
export async function capturePresentation(
  run: VoiceAudioDatabaseRun,
  slot: Slot,
  armed: {
    session: string;
    confirmation: string;
    sequence: number;
    generation: number;
  },
) {
  if (
    slot.voice_session_id !== armed.session ||
    slot.confirmation_id !== armed.confirmation ||
    slot.active_confirmation_id !== armed.confirmation ||
    slot.state !== "awaiting_answer" ||
    slot.armed_after_playback_seq == null ||
    Number(slot.armed_after_playback_seq) !== armed.sequence ||
    slot.playback_generation !== armed.generation ||
    !slot.readback_playback_id ||
    !slot.proposal_ref ||
    !Number.isSafeInteger(slot.input_epoch) ||
    slot.input_epoch < 0
  )
    throw Error("unbound_readback");
  const proposal = await new VoiceBookingRepository(
    run.database,
  ).findProposalByRef(slot.proposal_ref);
  if (
    proposal?.status !== "awaiting_confirmation" ||
    proposal.voiceSessionId !== slot.voice_session_id ||
    proposal.proposalId !== slot.proposal_id ||
    proposal.intentId !== slot.intent_id ||
    proposal.operationRef !== slot.operation_ref
  )
    throw Error("unbound_proposal");
  // The proposal names no catalog revision. Pin both before the caller answers.
  const serviceProductCode =
    slot.timing === "scheduled" ||
    slot.effect === "change_booking" ||
    slot.effect === "cancel_booking"
      ? "taxi_reservation"
      : "taxi_realtime";
  const { policy, record: product } = await new ServiceProductRepository(
    run.database,
  ).findRuntimeContext("ordinary_taxi", serviceProductCode);
  if (!policy || !product) throw Error("unbound_catalog");
  return {
    callId: slot.call_id,
    playbackId: slot.readback_playback_id,
    playbackGeneration: armed.generation,
    playbackSequence: armed.sequence,
    armedAtInputEpoch: slot.input_epoch,
    catalog: {
      runtimePolicyUpdatedAt: policy.updatedAt,
      serviceProductUpdatedAt: product.updatedAt,
    },
    proposal,
  };
}

type Presentation = NonNullable<
  Parameters<
    ReturnType<typeof bindVoiceAudioReadback>["createdBooking"]
  >[0]["presentation"]
>;

export async function offered(
  run: VoiceAudioDatabaseRun,
  fixture: VoiceAudioFixture,
  slot: Slot,
  presentation: Presentation,
  hangup: {
    voiceSessionId: string;
    pbxCarrierLegId: string;
    endedAt: string;
    endMs: number;
  },
) {
  const {
    voice_session_id,
    confirmation_id,
    intent_id,
    proposal_ref,
    operation_ref,
    order_id,
    job_id,
  } = slot;
  if (
    !confirmation_id ||
    !intent_id ||
    !proposal_ref ||
    !operation_ref ||
    !order_id ||
    !job_id ||
    !slot.route_matches ||
    slot.timing !== "on_demand"
  )
    throw Error("missing_booking");
  const snapshot = await bindVoiceAudioReadback(run, fixture).createdBooking({
    sessionId: voice_session_id,
    presentation,
    confirmationId: confirmation_id,
    intentId: intent_id,
    proposalRef: proposal_ref,
    operationRef: operation_ref,
    orderId: order_id,
    initialDispatchJobId: job_id,
    expectOffer: true,
    recorderClose: {
      ...hangup,
      // The same identity as the API's own recording authority.
      recordingId: hash(
        JSON.stringify([hangup.voiceSessionId, hangup.pbxCarrierLegId]),
      ),
    },
  });
  const [assignment] = snapshot.offers;
  const [task] = snapshot.driverTasks;
  if (
    !assignment ||
    !task ||
    snapshot.offers.length !== 1 ||
    snapshot.driverTasks.length !== 1 ||
    snapshot.dispatchJobs.length !== 1 ||
    assignment.jobId !== job_id ||
    task.assignmentId !== assignment.id ||
    assignment.taskId !== task.id
  )
    throw Error("dispatch_link");
  return {
    snapshot_sha256: hash(JSON.stringify(snapshot)),
    proposal_sha256: hash(proposal_ref),
    confirmation_sha256: hash(confirmation_id),
    receipt_sha256: hash(snapshot.receiptId),
    order_sha256: hash(order_id),
    work_sha256: hash(snapshot.dispatchWorkId),
    job_sha256: hash(job_id),
    assignment_sha256: hash(assignment.id),
    task_sha256: hash(task.id),
    driver_sha256: hash(fixture.driverId),
    vehicle_sha256: hash(fixture.vehicleId),
    order: snapshot.orderStatus,
    work: snapshot.dispatchWorkStatus,
    assignment: assignment.status,
    task: task.status,
  };
}

type OrderRow = {
  order_id: string;
  status: string;
  record: Record<string, unknown>;
};

async function requireCrossCallIdentityGrant(
  tx: Tx,
  voiceSessionId: string,
  orderId: string,
) {
  const { rows } = await tx.query<{
    grant_ref: string;
    verified_method: string;
    account_verified: boolean;
    allowed_resource_refs: unknown;
  }>(
    `SELECT grant_ref, verified_method, account_verified, allowed_resource_refs
       FROM voice.identity_grant
      WHERE voice_session_id = $1
        AND purpose = 'booking_access'
        AND verified_method = 'sms_otp'
        AND account_verified = true
        AND revoked_at IS NULL
        AND expires_at > now()`,
    [voiceSessionId],
  );
  const match = rows.find(
    (row) =>
      Array.isArray(row.allowed_resource_refs) &&
      row.allowed_resource_refs.includes(orderId),
  );
  if (!match) throw Error("missing_identity_grant");
  return {
    grant_sha256: hash(match.grant_ref),
    verified_method: match.verified_method,
    account_verified: match.account_verified,
  };
}

function assertCancelPolicyFields(
  proposal: {
    policy_version: string;
    amount_minor: number | null;
    currency: string | null;
    amount_basis: string | null;
    payload: Record<string, unknown>;
  },
  orderRecord: Record<string, unknown>,
) {
  const runtimeProfile = String(orderRecord.runtimeProfileCode ?? "ordinary_taxi");
  const expectedPrefix = `cancel-policy-v1:${runtimeProfile}`;
  if (
    proposal.policy_version !== expectedPrefix ||
    proposal.currency !== "TWD" ||
    (proposal.amount_basis !== "fixed" && proposal.amount_basis !== "estimate")
  )
    throw Error("cancel_policy_mismatch");
  const feeKnown = Boolean(proposal.payload.feeKnown);
  const feeMinor =
    proposal.payload.feeMinor === undefined
      ? null
      : (proposal.payload.feeMinor as number | null);
  if (feeKnown) {
    if (
      typeof feeMinor !== "number" ||
      !Number.isSafeInteger(feeMinor) ||
      feeMinor < 0 ||
      proposal.amount_minor !== feeMinor ||
      proposal.amount_basis !== "fixed"
    )
      throw Error("cancel_fee_inconsistent");
  } else if (feeMinor !== null || proposal.amount_minor !== null) {
    throw Error("cancel_fee_inconsistent");
  }
  return {
    policy_version: proposal.policy_version,
    currency: proposal.currency,
    fee_known: feeKnown,
    fee_minor: feeMinor,
    amount_basis: proposal.amount_basis,
  };
}

async function readDispatchSummary(tx: Tx, orderId: string) {
  const { rows: jobs } = await tx.query<{
    dispatch_job_id: string;
    status: string;
  }>(
    `SELECT dispatch_job_id, status FROM ops.phase1_dispatch_jobs WHERE order_id = $1`,
    [orderId],
  );
  const { rows: assignments } = await tx.query<{
    assignment_id: string;
    dispatch_job_id: string;
    task_id: string;
    status: string;
    record: Record<string, unknown>;
  }>(
    `SELECT assignment_id, dispatch_job_id, task_id, status, record
       FROM ops.phase1_dispatch_assignments WHERE order_id = $1`,
    [orderId],
  );
  const { rows: tasks } = await tx.query<{
    task_id: string;
    assignment_id: string;
    dispatch_job_id: string;
    status: string;
    record: Record<string, unknown>;
  }>(
    `SELECT task_id, assignment_id, dispatch_job_id, status, record
       FROM ops.phase1_driver_tasks WHERE order_id = $1`,
    [orderId],
  );
  return { jobs, assignments, tasks };
}

export function assertHoldForDispatchExpectation(
  orderRecord: Record<string, unknown>,
  expectedPickupAt: string,
  dispatchExpectation: "immediate_offer" | "deferred_hold",
) {
  const holdStatus = String(orderRecord.reservationHoldStatus ?? "");
  const holdId = orderRecord.reservationHoldId;
  const holdExpiresAt = orderRecord.reservationHoldExpiresAt;
  const windowStart = orderRecord.reservationWindowStart;
  const windowEnd = orderRecord.reservationWindowEnd;
  if (
    typeof holdId !== "string" ||
    !holdId ||
    typeof holdExpiresAt !== "string" ||
    !Number.isFinite(Date.parse(holdExpiresAt)) ||
    !matchesTaipeiSlot(String(windowStart ?? ""), expectedPickupAt) ||
    typeof windowEnd !== "string" ||
    !Number.isFinite(Date.parse(windowEnd))
  )
    throw Error("invalid_reservation_hold");
  if (dispatchExpectation === "deferred_hold") {
    if (
      holdStatus !== "requested" ||
      !matchesTaipeiSlot(holdExpiresAt, windowEnd)
    )
      throw Error("unexpected_hold_status");
  } else if (holdStatus !== "released") {
    // Immediate offer transitions reservationHoldStatus requested -> released
    // inside createDispatchAssignment (owned-mobility.service.ts:16041-16054)
    // and keeps released through driver acceptance and dispatched edits.
    throw Error("unexpected_hold_status");
  }
  return {
    hold_status: holdStatus,
    has_hold_id: true,
    hold_expires_matches_window_end: matchesTaipeiSlot(holdExpiresAt, windowEnd),
  };
}

export async function readOrderBaseline(
  run: VoiceAudioDatabaseRun,
  orderId: string,
) {
  return withRepeatableReadOnly(run, async (tx) => {
    const { rows: orders } = await tx.query<OrderRow>(
      `SELECT order_id, status, record FROM ops.phase1_owned_orders WHERE order_id = $1`,
      [orderId],
    );
    const [order] = orders;
    if (!order || orders.length !== 1) throw Error("missing_order");
    const rec = order.record;
    const { jobs, assignments, tasks } = await readDispatchSummary(tx, orderId);
    const activeAssignment =
      assignments.find(
        (a) => a.status === "accepted" || a.status === "assigned",
      ) ?? null;
    const activeTask =
      tasks.find(
        (t) => t.status === "accepted" || t.status === "pending_acceptance",
      ) ?? null;
    return {
      orderId: order.order_id,
      orderStatus: order.status,
      orderVersion: Number(rec.aggregateVersion ?? 0),
      pickupAt:
        typeof rec.reservationWindowStart === "string"
          ? rec.reservationWindowStart
          : null,
      passengerHash: hash(JSON.stringify(rec.passenger ?? null)),
      holdStatus: String(rec.reservationHoldStatus ?? ""),
      jobs: jobs.length,
      assignments: assignments.length,
      tasks: tasks.length,
      activeAssignmentStatus: activeAssignment?.status ?? null,
      activeTaskStatus: activeTask?.status ?? null,
    };
  });
}

export async function readScheduledBooking(
  run: VoiceAudioDatabaseRun,
  fixture: VoiceAudioFixture,
  input: {
    slot: Slot;
    presentation: Presentation;
    hangup: {
      voiceSessionId: string;
      pbxCarrierLegId: string;
      endedAt: string;
      endMs: number;
    };
    expectedPickupAt: string;
    dispatchExpectation: "immediate_offer" | "deferred_hold";
  },
) {
  const { slot, expectedPickupAt, dispatchExpectation } = input;
  if (
    !slot.confirmation_id ||
    !slot.intent_id ||
    !slot.proposal_ref ||
    !slot.operation_ref ||
    !slot.order_id
  )
    throw Error("missing_booking");
  return withRepeatableReadOnly(run, async (tx) => {
    const { rows: orders } = await tx.query<OrderRow>(
      `SELECT order_id, status, record FROM ops.phase1_owned_orders WHERE order_id = $1`,
      [slot.order_id],
    );
    const [order] = orders;
    if (!order || orders.length !== 1) throw Error("missing_order");
    const rec = order.record;
    const qualification = (rec.bookingQualification ?? {}) as Record<
      string,
      unknown
    >;
    const orderVersion = Number(rec.aggregateVersion ?? 0);
    if (
      rec.timingMode !== "scheduled" ||
      rec.dispatchSemantics !== "reservation" ||
      rec.serviceProductCode !== "taxi_reservation" ||
      rec.brandId !== fixture.brandId ||
      rec.resourceScopeId !== fixture.scopeId ||
      !matchesTaipeiSlot(String(rec.reservationWindowStart ?? ""), expectedPickupAt) ||
      !matchesTaipeiSlot(String(qualification.requestedAt ?? ""), expectedPickupAt) ||
      orderVersion < 1
    )
      throw Error("scheduled_booking_mismatch");
    const hold = assertHoldForDispatchExpectation(
      rec,
      expectedPickupAt,
      dispatchExpectation,
    );
    const { jobs, assignments, tasks } = await readDispatchSummary(
      tx,
      order.order_id,
    );
    const recordingBound =
      typeof rec.recordingId === "string" &&
      typeof rec.recordingEvidenceRef === "string";
    if (!recordingBound) throw Error("recording_unbound");
    if (dispatchExpectation === "immediate_offer") {
      const [job] = jobs;
      const [assignment] = assignments;
      const [task] = tasks;
      if (
        order.status !== "assigned" ||
        jobs.length !== 1 ||
        assignments.length !== 1 ||
        tasks.length !== 1 ||
        job?.status !== "assigned" ||
        assignment?.status !== "assigned" ||
        task?.status !== "pending_acceptance"
      )
        throw Error("dispatch_link");
      const assignmentMatches = matchesTaipeiSlot(
        String(
          ((assignment.record.bookingQualification ?? {}) as Record<
            string,
            unknown
          >).requestedAt ?? "",
        ),
        expectedPickupAt,
      );
      const taskMatches = matchesTaipeiSlot(
        String(
          ((task.record.bookingQualification ?? {}) as Record<string, unknown>)
            .requestedAt ?? "",
        ),
        expectedPickupAt,
      );
      if (!assignmentMatches || !taskMatches)
        throw Error("dispatch_qualification_mismatch");
    } else if (assignments.some((a) => a.status === "assigned")) {
      throw Error("unexpected_immediate_offer");
    }
    const deadlinesNull =
      rec.modifiableUntil === null && rec.cancelableUntil === null;
    if (!deadlinesNull) throw Error("unexpected_reservation_deadlines");
    const summary = {
      order_sha256: hash(order.order_id),
      proposal_sha256: hash(slot.proposal_ref!),
      confirmation_sha256: hash(slot.confirmation_id!),
      order_status: order.status,
      order_version: orderVersion,
      timing_mode: rec.timingMode,
      dispatch_semantics: rec.dispatchSemantics,
      service_product_code: rec.serviceProductCode,
      pickup_matches_taipei: true,
      deadlines_null: deadlinesNull,
      dispatch_expectation: dispatchExpectation,
      ...hold,
      jobs: jobs.length,
      assignments: assignments.length,
      tasks: tasks.length,
      job_status: jobs[0]?.status ?? null,
      assignment_status: assignments[0]?.status ?? null,
      task_status: tasks[0]?.status ?? null,
      recording_bound: recordingBound,
      snapshot_sha256: hash(JSON.stringify({ order_id: order.order_id, orderVersion, hold })),
    };
    return {
      summary,
      orderId: order.order_id,
      orderVersion,
      orderStatus: order.status,
      proposalRef: slot.proposal_ref!,
      taskId: tasks[0]?.task_id ?? null,
      pickupAt: String(rec.reservationWindowStart),
      passengerHash: hash(JSON.stringify(rec.passenger ?? null)),
    };
  });
}

export async function readChangedBooking(
  run: VoiceAudioDatabaseRun,
  fixture: VoiceAudioFixture,
  input: {
    slot: Slot;
    previousOrderId: string;
    previousOrderVersion: number;
    previousProposalRef: string;
    expectedPickupAt: string;
    dispatchExpectation: "immediate_offer" | "deferred_hold";
    requireCrossCallGrant: boolean;
  },
) {
  const {
    slot,
    previousOrderId,
    previousOrderVersion,
    previousProposalRef,
    expectedPickupAt,
    dispatchExpectation,
    requireCrossCallGrant,
  } = input;
  if (!slot.confirmation_id || !slot.proposal_ref || !slot.intent_id)
    throw Error("missing_change");
  return withRepeatableReadOnly(run, async (tx) => {
    const grant = requireCrossCallGrant
      ? await requireCrossCallIdentityGrant(
          tx,
          slot.voice_session_id,
          previousOrderId,
        )
      : null;
    const { rows: oldProposals } = await tx.query<{ status: string }>(
      `SELECT status FROM voice.proposal WHERE proposal_ref = $1`,
      [previousProposalRef],
    );
    const { rows: newProposals } = await tx.query<{
      status: string;
      payload: Record<string, unknown>;
    }>(
      `SELECT status, payload FROM voice.proposal WHERE proposal_ref = $1`,
      [slot.proposal_ref],
    );
    if (
      oldProposals[0]?.status !== "consumed" ||
      newProposals[0]?.status !== "consumed" ||
      Number(newProposals[0]?.payload?.expectedAggregateVersion ?? -1) !==
        previousOrderVersion
    )
      throw Error("proposal_state_mismatch");
    const { rows: receipts } = await tx.query<{
      status: string;
      order_id: string | null;
    }>(
      `SELECT status, bound_order_id AS order_id FROM voice.intent
        WHERE intent_id = $1 AND action = 'change_booking'`,
      [slot.intent_id],
    );
    const [receipt] = receipts;
    if (
      receipts.length !== 1 ||
      receipt?.status !== "committed" ||
      receipt.order_id !== previousOrderId
    )
      throw Error("change_receipt_mismatch");
    const { rows: orders } = await tx.query<OrderRow>(
      `SELECT order_id, status, record FROM ops.phase1_owned_orders WHERE order_id = $1`,
      [previousOrderId],
    );
    const [order] = orders;
    if (!order || orders.length !== 1) throw Error("missing_order");
    const rec = order.record;
    const qualification = (rec.bookingQualification ?? {}) as Record<
      string,
      unknown
    >;
    const orderVersion = Number(rec.aggregateVersion ?? 0);
    if (
      rec.brandId !== fixture.brandId ||
      rec.resourceScopeId !== fixture.scopeId ||
      orderVersion !== previousOrderVersion + 1 ||
      !matchesTaipeiSlot(String(rec.reservationWindowStart ?? ""), expectedPickupAt) ||
      !matchesTaipeiSlot(String(qualification.requestedAt ?? ""), expectedPickupAt)
    )
      throw Error("change_booking_mismatch");
    const hold = assertHoldForDispatchExpectation(
      rec,
      expectedPickupAt,
      dispatchExpectation,
    );
    const { jobs, assignments, tasks } = await readDispatchSummary(
      tx,
      previousOrderId,
    );
    const activeAssignments = assignments.filter(
      (a) => a.status === "assigned" || a.status === "accepted",
    );
    const activeTasks = tasks.filter(
      (t) => t.status === "pending_acceptance" || t.status === "accepted",
    );
    if (
      dispatchExpectation === "immediate_offer" &&
      (activeAssignments.length !== 1 || activeTasks.length !== 1)
    )
      throw Error("dispatch_link");
    const assignmentMatches = activeAssignments.every((a) =>
      matchesTaipeiSlot(
        String(
          ((a.record.bookingQualification ?? {}) as Record<string, unknown>)
            .requestedAt ?? "",
        ),
        expectedPickupAt,
      ),
    );
    const taskMatches = activeTasks.every((t) =>
      matchesTaipeiSlot(
        String(
          ((t.record.bookingQualification ?? {}) as Record<string, unknown>)
            .requestedAt ?? "",
        ),
        expectedPickupAt,
      ),
    );
    if (!assignmentMatches || !taskMatches)
      throw Error("dispatch_qualification_stale");
    const deadlinesNull =
      rec.modifiableUntil === null && rec.cancelableUntil === null;
    if (!deadlinesNull) throw Error("unexpected_reservation_deadlines");
    const summary = {
      order_sha256: hash(previousOrderId),
      proposal_sha256: hash(slot.proposal_ref!),
      previous_proposal_sha256: hash(previousProposalRef),
      confirmation_sha256: hash(slot.confirmation_id!),
      previous_version: previousOrderVersion,
      order_version: orderVersion,
      order_status: order.status,
      pickup_matches_taipei: true,
      deadlines_null: deadlinesNull,
      assignment_matches_order: assignmentMatches,
      task_matches_order: taskMatches,
      dispatch_expectation: dispatchExpectation,
      ...hold,
      jobs: jobs.length,
      assignments: assignments.length,
      tasks: tasks.length,
      cross_call_grant: grant,
      snapshot_sha256: hash(JSON.stringify({ previousOrderId, orderVersion, hold })),
    };
    return {
      summary,
      orderVersion,
      orderStatus: order.status,
      proposalRef: slot.proposal_ref!,
      pickupAt: String(rec.reservationWindowStart),
      passengerHash: hash(JSON.stringify(rec.passenger ?? null)),
    };
  });
}

export async function readCancelPreviewSnapshot(
  run: VoiceAudioDatabaseRun,
  _fixture: VoiceAudioFixture,
  input: {
    voiceSessionId: string;
    orderId: string;
    expectedOrderVersion: number;
    expectedOrderStatus: string;
  },
) {
  return withRepeatableReadOnly(run, async (tx) => {
    const { rows: proposals } = await tx.query<{
      proposal_ref: string;
      status: string;
      policy_version: string;
      amount_minor: number | null;
      currency: string | null;
      amount_basis: string | null;
      payload: Record<string, unknown>;
    }>(
      `SELECT proposal_ref, status, policy_version, amount_minor, currency, amount_basis, payload
         FROM voice.proposal
        WHERE voice_session_id = $1 AND effect = 'cancel_booking'
        ORDER BY created_at DESC LIMIT 1`,
      [input.voiceSessionId],
    );
    const [proposal] = proposals;
    if (!proposal || proposal.status === "consumed")
      throw Error("preview_proposal_invalid");
    const { rows: confirmations } = await tx.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM voice.confirmation
        WHERE voice_session_id = $1 AND confirmation_purpose = 'cancel_booking'`,
      [input.voiceSessionId],
    );
    const { rows: receipts } = await tx.query<{ count: number }>(
      `SELECT (
         (SELECT count(*)::int FROM voice.command_receipt
           WHERE order_id = $1 AND action = 'cancel_booking')
         +
         (SELECT count(*)::int FROM voice.intent
           WHERE (bound_order_id = $1 OR target_resource_ref = $1)
             AND action = 'cancel_booking' AND status = 'committed')
       ) AS count`,
      [input.orderId],
    );
    const { rows: orders } = await tx.query<OrderRow>(
      `SELECT order_id, status, record FROM ops.phase1_owned_orders WHERE order_id = $1`,
      [input.orderId],
    );
    const [order] = orders;
    if (!order) throw Error("missing_order");
    const orderVersion = Number(order.record.aggregateVersion ?? 0);
    const confirmationCount = confirmations[0]?.count ?? -1;
    const cancelReceiptCount = receipts[0]?.count ?? -1;
    if (
      confirmationCount !== 0 ||
      cancelReceiptCount !== 0 ||
      order.status !== input.expectedOrderStatus ||
      orderVersion !== input.expectedOrderVersion
    )
      throw Error("preview_mutated_order");
    const fee = assertCancelPolicyFields(proposal, order.record);
    return {
      proposal_sha256: hash(proposal.proposal_ref),
      proposal_status: proposal.status,
      confirmation_count: confirmationCount,
      cancel_receipt_count: cancelReceiptCount,
      order_status: order.status,
      order_version: orderVersion,
      ...fee,
    };
  });
}

export async function readCancelledBooking(
  run: VoiceAudioDatabaseRun,
  fixture: VoiceAudioFixture,
  input: {
    slot: Slot;
    previousOrderId: string;
    previousOrderVersion: number;
    requireCrossCallGrant: boolean;
  },
) {
  const { slot, previousOrderId, previousOrderVersion, requireCrossCallGrant } =
    input;
  if (!slot.confirmation_id || !slot.proposal_ref || !slot.intent_id)
    throw Error("missing_cancel");
  return withRepeatableReadOnly(run, async (tx) => {
    const grant = requireCrossCallGrant
      ? await requireCrossCallIdentityGrant(
          tx,
          slot.voice_session_id,
          previousOrderId,
        )
      : null;
    const { rows: proposals } = await tx.query<{
      status: string;
      policy_version: string;
      amount_minor: number | null;
      currency: string | null;
      amount_basis: string | null;
      payload: Record<string, unknown>;
    }>(
      `SELECT status, policy_version, amount_minor, currency, amount_basis, payload
         FROM voice.proposal WHERE proposal_ref = $1`,
      [slot.proposal_ref],
    );
    const [proposal] = proposals;
    if (!proposal || proposal.status !== "consumed")
      throw Error("cancel_proposal_mismatch");
    const { rows: receipts } = await tx.query<{
      status: string;
      order_id: string | null;
    }>(
      `SELECT status, bound_order_id AS order_id FROM voice.intent
        WHERE intent_id = $1 AND action = 'cancel_booking'`,
      [slot.intent_id],
    );
    const [receipt] = receipts;
    if (
      receipts.length !== 1 ||
      receipt?.status !== "committed" ||
      receipt.order_id !== previousOrderId
    )
      throw Error("cancel_receipt_mismatch");
    const { rows: orders } = await tx.query<OrderRow>(
      `SELECT order_id, status, record FROM ops.phase1_owned_orders WHERE order_id = $1`,
      [previousOrderId],
    );
    const [order] = orders;
    if (!order) throw Error("missing_order");
    const rec = order.record;
    const orderVersion = Number(rec.aggregateVersion ?? 0);
    const fee = assertCancelPolicyFields(proposal, rec);
    const { jobs, assignments, tasks } = await readDispatchSummary(
      tx,
      previousOrderId,
    );
    if (
      rec.brandId !== fixture.brandId ||
      rec.resourceScopeId !== fixture.scopeId ||
      order.status !== "cancelled" ||
      orderVersion !== previousOrderVersion + 1 ||
      rec.reservationHoldStatus !== "released" ||
      jobs.some((j) => j.status !== "closed") ||
      assignments.some((a) => a.status !== "cancelled") ||
      tasks.some((t) => t.status !== "cancelled")
    )
      throw Error("cancel_booking_mismatch");
    const summary = {
      order_sha256: hash(previousOrderId),
      proposal_sha256: hash(slot.proposal_ref!),
      confirmation_sha256: hash(slot.confirmation_id!),
      previous_version: previousOrderVersion,
      order_version: orderVersion,
      order_status: order.status,
      hold_status: String(rec.reservationHoldStatus),
      jobs_released: jobs.every((j) => j.status === "closed"),
      assignments_released: assignments.every((a) => a.status === "cancelled"),
      tasks_released: tasks.every((t) => t.status === "cancelled"),
      jobs: jobs.length,
      assignments: assignments.length,
      tasks: tasks.length,
      ...fee,
      cross_call_grant: grant,
      snapshot_sha256: hash(JSON.stringify({ previousOrderId, orderVersion, status: order.status })),
    };
    return {
      summary,
      orderVersion,
      orderStatus: order.status,
    };
  });
}
