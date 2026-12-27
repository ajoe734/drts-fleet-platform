import { createHash } from "node:crypto";
import { JwtAuthService } from "../../../../../apps/api/src/common/auth/jwt-auth.service";
import { AuditNotificationService } from "../../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { DriverDeviceSessionRepository } from "../../../../../apps/api/src/modules/auth/driver-device-session.repository";
import { DriverDeviceSessionService } from "../../../../../apps/api/src/modules/auth/driver-device-session.service";
import { DriverProfileService } from "../../../../../apps/api/src/modules/driver-profile/driver-profile.service";
import { ServiceProductRepository } from "../../../../../apps/api/src/modules/service-product/service-product.repository";
import { VoiceBookingRepository } from "../../../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { bindVoiceAudioReadback } from "../../api-db/readback";
import type { VoiceAudioDatabaseRun } from "../../api-db/postgres-run";
import type { VoiceAudioFixture } from "../../api-db/run-fixture";

const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");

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
  }>(`SELECT
    (SELECT count(*)::int FROM ops.phase1_owned_orders) orders,
    (SELECT count(*)::int FROM ops.phase1_dispatch_jobs) jobs,
    (SELECT count(*)::int FROM ops.phase1_dispatch_assignments) assignments,
    (SELECT count(*)::int FROM ops.phase1_driver_tasks) tasks,
    (SELECT count(*)::int FROM voice.work_item WHERE work_type='request_dispatch') dispatch,
    (SELECT count(*)::int FROM voice.command_receipt WHERE action='create_owned_order') receipts,
    (SELECT count(*)::int FROM voice.confirmation WHERE state='consumed') consumed`);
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
  timing: string | null;
  route_matches: boolean | null;
  intent_id: string | null;
  proposal_ref: string | null;
  operation_ref: string | null;
  proposal_status: string | null;
  proposal_current: boolean | null;
  receipt_status: string | null;
  order_id: string | null;
  work_status: string | null;
  job_id: string | null;
}

// Keep tracking the *presented* slot when rejection clears active_confirmation_id.
export async function readSlot(
  run: VoiceAudioDatabaseRun,
  fixture: VoiceAudioFixture,
  channel: string,
  presented?: string,
) {
  const { rows } = await run.database.query<Slot>(
    `
    SELECT s.voice_session_id, s.call_id, s.input_epoch, s.dialog_state, s.media_state, s.control_owner,
           s.confirmation_state, s.session_version, s.active_confirmation_id,
           coalesce(crm.record->>'callerPhone','') NOT IN ('','unknown') AS caller_present,
           EXISTS (SELECT FROM voice.handoff h WHERE h.voice_session_id=s.voice_session_id
             AND h.call_id=s.call_id AND h.resource_scope_id=s.resource_scope_id
             AND h.state IN ('queued','claimed','active')) AS handoff_queued,
           c.confirmation_id,c.state,c.decision,c.armed_after_playback_seq,c.playback_generation,
           c.readback_playback_id,c.proposal_id,
           p.effect,p.payload#>>'{timing,mode}' AS timing,
           (p.payload#>>'{pickupLocation,address,placeId}'='audio-pickup' AND
            p.payload#>>'{dropoffLocation,address,placeId}'='audio-dropoff' AND
            p.payload->>'passengerCount'='1') AS route_matches,
           p.intent_id,p.proposal_ref,p.operation_ref,p.status AS proposal_status,
           p.expires_at > now() AS proposal_current,
           r.status AS receipt_status,r.order_id,w.status AS work_status,j.dispatch_job_id AS job_id
    FROM voice.session s
    JOIN crm.phase1_call_sessions crm ON crm.call_id=s.call_id
    LEFT JOIN voice.confirmation c ON c.voice_session_id=s.voice_session_id
      AND c.confirmation_id=coalesce($5::uuid,s.active_confirmation_id)
      AND c.confirmation_method='speech_llm' AND c.confirmation_purpose='create_booking'
    LEFT JOIN voice.proposal p ON p.proposal_id=c.proposal_id
      AND p.voice_session_id=s.voice_session_id AND p.intent_id=c.intent_id
    LEFT JOIN voice.command_receipt r ON r.intent_id=p.intent_id AND r.call_id=s.call_id
      AND r.action='create_owned_order'
    LEFT JOIN voice.work_item w ON w.command_id=r.command_id AND w.work_type='request_dispatch'
    LEFT JOIN ops.phase1_dispatch_jobs j ON j.order_id=r.order_id
    WHERE s.provider_account_id=$1 AND s.provider_call_id=$2 AND s.resource_scope_id=$3 AND s.line_binding_id=$4`,
    [
      fixture.providerAccountId,
      channel,
      fixture.scopeId,
      fixture.lineBindingId,
      presented ?? null,
    ],
  );
  if (rows.length > 1) throw Error("ambiguous_binding");
  return rows[0];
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
  const { policy, record: product } = await new ServiceProductRepository(
    run.database,
  ).findRuntimeContext("ordinary_taxi", "taxi_realtime");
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
