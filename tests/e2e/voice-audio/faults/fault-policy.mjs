import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import {
  authorityFields,
  authorizedRecovery,
  isToolEvent,
  toolHistory,
  sameAuthority,
  validAuthority,
} from "./fault-authority.mjs";
import {
  assessConversationFaultMedia,
  isConversationMediaFault,
} from "./fault-conversation-media.mjs";
import {
  assessRtpFaultMedia,
  isRtpDigest,
  isRtpDirection,
  isRtpFault,
  isRtpSourceForDirection,
} from "./fault-media-evidence.mjs";

// These are observations from the caller, never actions or tool results.
// The scheduling event is deliberately distinct from proof of the fault.
const rules = {
  hangup: [
    "operation_accepted",
    "sip_bye",
    "receipt_reconciled",
    "SIP_SIGNALING",
  ],
  barge_in: [
    "assistant_audio_started",
    "barge_in",
    "audio_resumed",
    "OUTPUT_AUDIO",
  ],
  echo: [
    "assistant_audio_started",
    "echo_observed",
    "audio_resumed",
    "OUTPUT_AUDIO",
  ],
  rtp_loss: ["rtp_frame", "packet_loss", "audio_resumed", "RTP_INGRESS"],
  rtp_jitter: ["rtp_frame", "packet_jitter", "audio_resumed", "RTP_INGRESS"],
  rtp_reorder: ["rtp_frame", "packet_reorder", "audio_resumed", "RTP_INGRESS"],
  provider_disconnect: [
    "receipt_committed",
    "provider_disconnected",
    "session_restored",
    "PROVIDER_AUDIO",
  ],
  api_timeout: [
    "receipt_committed",
    "api_timeout",
    "operation_reconciled",
    "TOOL_EXECUTION",
  ],
  worker_restart: [
    "operation_accepted",
    "worker_stopped",
    "worker_ready",
    "WORKER_SESSION",
  ],
};

export const FAULT_KINDS = Object.freeze(Object.keys(rules));

/** The outcome of a request that the API refused because its call had ended. */
export const REFUSED_AFTER_END = "voice_session_not_owner";
/**
 * Names an answer that is not the receipt again. Only the API's own refusal
 * counts as one: its status, its code and no result. Whatever else an answer
 * calls itself is kept for the report, under a name that no check accepts.
 */
export const outcomeOf = ({ statusCode, errorCode, reply }) => {
  if (
    statusCode === 409 &&
    errorCode === "VOICE_SESSION_NOT_OWNER" &&
    reply === undefined
  )
    return REFUSED_AFTER_END;
  return reply?.outcome ? `unrecognised: ${reply.outcome}` : "unrecognised";
};

const id = (value) => typeof value === "string" && value.trim().length > 0;
const nat = (value) => Number.isSafeInteger(value) && value >= 0;
const positive = (value) => nat(value) && value > 0;
const validVadThreshold = (value) =>
  typeof value === "number" && Number.isFinite(value) && value > 0;
const handoffPin = (value) =>
  value === null ||
  (id(value?.handoffId) &&
    positive(value.lease) &&
    positive(value.mediaAckVersion));
const inScope = (event, plan) =>
  nat(plan.generation) &&
  event?.callIdHash === plan.callIdHash &&
  event.sessionIdHash === plan.sessionIdHash &&
  event.generation === plan.generation &&
  nat(event.atMs);

const isToolFault = (kind) => isToolEvent(rules[kind][0]);

// Only the scheduler can attest that a trigger passed the source checks.
// Retain the immutable projection, not the observer's trace. Weak keys let
// unregistered prefixes expire with their callers.
const scheduled = new WeakMap();

function pinTrigger(trigger) {
  if (trigger.status === "triggered") {
    const snapshot = Object.freeze({
      ...trigger,
      handoff: trigger.handoff && Object.freeze({ ...trigger.handoff }),
    });
    scheduled.set(trigger, snapshot);
    scheduled.set(snapshot, snapshot);
  }
  return trigger;
}

export function scheduledSnapshot(trigger) {
  const snapshot = scheduled.get(trigger);
  return snapshot && isDeepStrictEqual(trigger, snapshot) ? snapshot : null;
}

function deadline(start, timeout) {
  if (!nat(start) || !positive(timeout) || !nat(start + timeout))
    throw new RangeError("invalid_timeout");
  return start + timeout;
}

// Evaluate a prefix again as the caller's monotonic clock advances. Each
// entry describes one independent probe. No timer, packet or connection I/O.
export function scheduleFaults(plan, events, nowMs) {
  const {
    seed,
    callIdHash,
    sessionIdHash,
    generation,
    operationRef,
    faults,
    startedAtMs,
    handoff,
    direction,
    channelIdHash,
    vadRmsThreshold,
    mediaWindow = 1,
  } = plan;
  if (
    !id(seed) ||
    !id(callIdHash) ||
    !id(sessionIdHash) ||
    !id(operationRef) ||
    !nat(generation) ||
    !nat(nowMs) ||
    nowMs < startedAtMs ||
    !positive(mediaWindow) ||
    (direction !== undefined && !isRtpDirection(direction)) ||
    (channelIdHash !== undefined && !isRtpDigest(channelIdHash)) ||
    (vadRmsThreshold !== undefined && !validVadThreshold(vadRmsThreshold)) ||
    !Array.isArray(events) ||
    !Array.isArray(faults) ||
    !faults.length ||
    new Set(faults).size !== faults.length ||
    !faults.every((kind) => FAULT_KINDS.includes(kind)) ||
    (faults.some(isToolFault) && !validAuthority(plan)) ||
    !handoffPin(handoff)
  )
    throw new TypeError("invalid_fault_plan");

  const triggerDeadlineMs = deadline(startedAtMs, plan.triggerTimeoutMs);
  deadline(
    deadline(triggerDeadlineMs, plan.recoveryTimeoutMs),
    plan.cleanupTimeoutMs,
  );
  const seen = new Map();
  let lastMs = 0;
  for (const event of events) {
    if (!nat(event?.atMs) || !id(event.type) || !id(event.eventId))
      throw new TypeError("invalid_event");
    if (event.atMs > nowMs || !inScope(event, plan)) continue;
    if (seen.has(event.eventId)) {
      if (!isDeepStrictEqual(seen.get(event.eventId), event))
        throw new Error("conflicting_event");
      continue;
    }
    if (event.atMs < lastMs) throw new RangeError("clock_regression");
    lastMs = event.atMs;
    seen.set(event.eventId, event);
  }

  // The generation-scoped, deduplicated events are trigger candidates only.
  // Check the original prefix for conflicting evidence before selecting any.
  const rejectedToolCallIds = faults.some(isToolFault)
    ? toolHistory(plan, events, nowMs)
    : [];
  const candidates = new Map();
  for (const event of seen.values()) {
    if (event.atMs < startedAtMs || event.atMs >= triggerDeadlineMs) continue;
    if (
      isToolEvent(event.type) &&
      (rejectedToolCallIds === null || event.operationRef !== operationRef)
    )
      continue;
    if (event.type === "rtp_frame") {
      if (!isRtpDirection(event.direction)) continue;
      if (!isRtpDigest(event.channelIdHash)) continue;
      if (
        event.source !== undefined &&
        !isRtpSourceForDirection(event.direction, event.source)
      )
        continue;
      if (direction !== undefined && event.direction !== direction) continue;
      if (channelIdHash !== undefined && event.channelIdHash !== channelIdHash)
        continue;
      if (
        event.sequenceNumber !== undefined &&
        (!Number.isInteger(event.sequenceNumber) ||
          event.sequenceNumber < 0 ||
          event.sequenceNumber > 0xffff)
      )
        continue;
    }
    if (event.type === "assistant_audio_started") {
      if (!isRtpDigest(event.channelIdHash)) continue;
      if (!isRtpDigest(event.playbackIdHash)) continue;
      if (!positive(event.playbackGeneration)) continue;
      if (channelIdHash !== undefined && event.channelIdHash !== channelIdHash)
        continue;
    }
    if (!candidates.has(event.type)) candidates.set(event.type, []);
    candidates.get(event.type).push(event);
  }

  return faults
    .map((kind) => {
      const [on] = rules[kind];
      const digest = createHash("sha256")
        .update(JSON.stringify([seed, kind]))
        .digest();
      const window =
        on === "rtp_frame" || on === "assistant_audio_started"
          ? mediaWindow
          : 1;
      const occurrence = 1 + (digest.readUInt32BE(0) % window);
      const event = candidates.get(on)?.[occurrence - 1];
      const recoveryDeadlineMs = event
        ? deadline(event.atMs, plan.recoveryTimeoutMs)
        : null;
      return pinTrigger({
        ...(isToolEvent(on) && {
          ...authorityFields(plan),
          replyPending: event?.replyPending === true,
          rejectedToolCallIds,
        }),
        ...(isRtpFault(kind) && {
          direction: event?.direction ?? direction ?? null,
          channelIdHash: event?.channelIdHash ?? channelIdHash ?? null,
          ...(event?.sequenceNumber !== undefined && {
            sequenceNumber: event.sequenceNumber,
          }),
        }),
        ...(isConversationMediaFault(kind) && {
          channelIdHash: event?.channelIdHash ?? channelIdHash ?? null,
          playbackIdHash: event?.playbackIdHash ?? null,
          playbackGeneration: event?.playbackGeneration ?? null,
          ...(vadRmsThreshold !== undefined && { vadRmsThreshold }),
        }),
        kind,
        on,
        occurrence,
        callIdHash,
        sessionIdHash,
        generation,
        operationRef,
        handoff: handoff && { ...handoff },
        priority: digest.readUInt32BE(4),
        status: event
          ? "triggered"
          : nowMs < triggerDeadlineMs
            ? "waiting"
            : "timeout",
        startedAtMs,
        triggerDeadlineMs,
        triggerId: event?.eventId ?? null,
        triggeredAtMs: event?.atMs ?? null,
        recoveryDeadlineMs,
        cleanupDeadlineMs: deadline(
          recoveryDeadlineMs ?? triggerDeadlineMs,
          plan.cleanupTimeoutMs,
        ),
      });
    })
    .sort(
      (a, b) =>
        (a.triggeredAtMs ?? triggerDeadlineMs) -
          (b.triggeredAtMs ?? triggerDeadlineMs) ||
        a.priority - b.priority ||
        FAULT_KINDS.indexOf(a.kind) - FAULT_KINDS.indexOf(b.kind),
    );
}

// Mandatory counters from evidence v2. Missing counters are not zeros.
const resources = [
  "openChannels",
  "openBridges",
  "openExternalMedia",
  "openProviderSessions",
  "orphanedFixtures",
  "orphanedOffers",
  "orphanedRecordings",
];

function checkCleanup(trigger, observed, nowMs) {
  const { cleanup, recovery, fault } = observed;
  if (!cleanup)
    return nowMs >= trigger.cleanupDeadlineMs ? "timeout" : "missing";
  if (
    cleanup.callIdHash !== trigger.callIdHash ||
    !nat(cleanup.atMs) ||
    cleanup.atMs > nowMs ||
    cleanup.atMs <
      Math.max(
        trigger.triggeredAtMs ?? trigger.startedAtMs,
        fault?.atMs ?? 0,
        recovery?.atMs ?? 0,
      )
  )
    return "invalid";
  if (cleanup.atMs >= trigger.cleanupDeadlineMs) return "timeout";
  if (!resources.every((key) => nat(cleanup[key]))) return "incomplete";
  return resources.every((key) => cleanup[key] === 0) ? "clean" : "leaked";
}

// createdBooking has already verified command, confirmation and order cardinality
// in the database. Bind those reads to the independent authorized query result.
function sameReceipt(trigger, before, recovery) {
  const after = recovery.booking;
  const commands = recovery.commands;
  if (
    !Array.isArray(commands) ||
    commands.length !== 1 ||
    recovery.durableCommitCount !== 1 ||
    recovery.unexpectedWrites !== 0
  )
    return false;
  const [command] = commands;
  return (
    command?.status === "succeeded" &&
    command.callIdHash === trigger.callIdHash &&
    command.action === "create_owned_order" &&
    command.action === before.action &&
    id(command.commandId) &&
    command.commandId === before.receiptId &&
    id(command.intentId) &&
    command.intentId === before.intentId &&
    id(command.orderId) &&
    command.orderId === before.orderId &&
    positive(command.resultVersion) &&
    command.resultVersion === before.receiptVersion &&
    before.operationRef === trigger.operationRef &&
    nat(before.draftVersion) &&
    id(before.dispatchWorkId) &&
    id(before.qualificationSha256) &&
    id(before.requirementsSha256) &&
    before.hangup === null &&
    id(before.callState) &&
    before.callState !== "closed" &&
    positive(before.orderVersion) &&
    before.orderVersion >= before.receiptVersion &&
    positive(after?.orderVersion) &&
    after.orderVersion >= before.orderVersion &&
    [
      "action",
      "intentId",
      "operationRef",
      "confirmationId",
      "proposalVersion",
      "draftVersion",
      "receiptId",
      "receiptVersion",
      "orderId",
      "dispatchWorkId",
      "qualificationSha256",
      "requirementsSha256",
    ].every((key) => before[key] === after[key])
  );
}

// An equality assertion cannot detect fields omitted from both input copies.
function hasClosure(booking) {
  const close = booking?.hangup;
  return (
    booking?.callState === "closed" &&
    positive(close?.sessionVersion) &&
    ["finalizing", "finalized"].includes(close.recordingState) &&
    id(close.eventId) &&
    id(close.workId) &&
    id(close.dedupeKey) &&
    id(close.workPayloadSha256) &&
    (close.closureSha256 === null || id(close.closureSha256)) &&
    (close.completion === null || id(close.completion?.attemptId))
  );
}

function originalCheckpoint(row, trigger) {
  return (
    inScope(row, trigger) &&
    (!isToolFault(trigger.kind) || sameAuthority(trigger, row))
  );
}

function verifiedReplay(trigger, observed, readback) {
  const { before, fault, closed, replay, recovery } = observed;
  if (trigger.kind !== "hangup")
    return (
      closed == null &&
      replay == null &&
      recovery.booking.hangup === null &&
      id(recovery.booking.callState) &&
      recovery.booking.callState !== "closed"
    );

  if (closed == null) return refusedReplay(trigger, observed);

  if (
    !originalCheckpoint(closed, trigger) ||
    closed.atMs < fault.atMs ||
    !originalCheckpoint(replay, trigger) ||
    replay.atMs < closed.atMs ||
    replay.atMs > recovery.atMs ||
    replay.operationRef !== trigger.operationRef ||
    replay.outcome !== REFUSED_AFTER_END ||
    !hasClosure(closed.booking) ||
    !hasClosure(recovery.booking) ||
    typeof readback?.assertHangupReplay !== "function"
  )
    return false;

  // Let the API-DB assertion handle finalization between snapshots. Comparing
  // whole snapshots here would reject a legitimate first recording binding.
  try {
    return (
      readback.assertHangupReplay(
        before.booking,
        closed.booking,
        recovery.booking,
      ) === undefined
    );
  } catch {
    return false;
  }
}

// Without a handoff the hangup itself closes the voice session. In a call without
// a recorder no closing work follows, so there is no first closed snapshot to
// compare. The same request has to be refused once the API was told that the
// caller's leg has ended, and the booking has to be the one from before.
function refusedReplay(trigger, { fault, carrierEnded, replay, recovery }) {
  const { callState, hangup } = recovery.booking;
  return (
    originalCheckpoint(carrierEnded, trigger) &&
    carrierEnded.sessionClosed === true &&
    carrierEnded.atMs >= fault.atMs &&
    originalCheckpoint(replay, trigger) &&
    replay.atMs >= carrierEnded.atMs &&
    replay.atMs <= recovery.atMs &&
    replay.operationRef === trigger.operationRef &&
    replay.outcome === REFUSED_AFTER_END &&
    replay.orderId === undefined &&
    callState === "closed" &&
    positive(hangup?.sessionVersion) &&
    id(hangup.eventId) &&
    id(hangup.sourceEventId) &&
    hangup.workId === null &&
    hangup.completion === null
  );
}

function acknowledged(trigger, fault, recovery) {
  const expected = trigger.handoff;
  const actual = recovery.handoff;
  if (expected === null) return actual === null;
  return (
    actual?.handoffId === expected.handoffId &&
    actual.queueStatus === "connected" &&
    actual.publicStatus === "connected" &&
    actual.owner === "human" &&
    actual.lease === expected.lease &&
    positive(actual.reboundLease) &&
    actual.reboundLease + 1 === actual.lease &&
    actual.mediaAckVersion === expected.mediaAckVersion &&
    id(actual.mediaAckAt) &&
    Number.isFinite(Date.parse(actual.mediaAckAt)) &&
    new Date(actual.mediaAckAt).toISOString() === actual.mediaAckAt &&
    nat(actual.answeredMs) &&
    positive(actual.mediaAcknowledgedMs) &&
    actual.answeredMs < actual.mediaAcknowledgedMs &&
    (trigger.kind === "hangup"
      ? actual.mediaAcknowledgedMs < fault.atMs
      : actual.mediaAcknowledgedMs <= recovery.atMs) &&
    positive(actual.sessionVersion) &&
    positive(actual.callerToAgentPackets) &&
    positive(actual.agentToCallerPackets)
  );
}

function observedFault(kind, fault) {
  switch (kind) {
    case "worker_restart":
      return id(fault.workerIdHash);
    default:
      return true;
  }
}

function observedRecovery(trigger, fault, recovery, booking) {
  if (!authorizedRecovery(trigger, fault, recovery, booking)) return false;
  return (
    trigger.kind !== "worker_restart" ||
    (id(recovery.workerIdHash) && recovery.workerIdHash !== fault.workerIdHash)
  );
}

// Pass the existing api-db/readback.ts module as the last argument. No I/O or
// timer runs here. A scheduled trigger alone never proves injection or recovery.
export function assessRecovery(trigger, observed, nowMs, readback, options) {
  if (!nat(nowMs) || !FAULT_KINDS.includes(trigger?.kind))
    throw new TypeError("invalid_assessment");
  if (
    options !== undefined &&
    (options === null ||
      typeof options !== "object" ||
      Array.isArray(options) ||
      (options.dispatchedAtMs !== undefined && !nat(options.dispatchedAtMs)) ||
      (options.vadRmsThreshold !== undefined &&
        !validVadThreshold(options.vadRmsThreshold)))
  )
    throw new TypeError("invalid_assessment");
  const { confirmation, before, fault, recovery, mediaCapture } =
    observed ?? {};
  const [, effect, target, category] = rules[trigger.kind];
  const cleanup = checkCleanup(trigger, observed ?? {}, nowMs);
  let lastSuccessfulStage = null;
  let recoveryMs = null;
  const fail = (firstFailedStage, reason, failureCategory = category) => ({
    ok: false,
    lastSuccessfulStage,
    firstFailedStage,
    failureCategory,
    reason,
    recoveryMs,
    cleanup,
  });

  // All schedule fields, including the original bounds, are pinned together.
  if (!scheduledSnapshot(trigger) || trigger.triggeredAtMs > nowMs)
    return fail(
      "trigger",
      nowMs >= trigger.triggerDeadlineMs
        ? "trigger_timeout"
        : "missing_trigger",
    );
  lastSuccessfulStage = "trigger";

  if (
    !originalCheckpoint(before, trigger) ||
    before.atMs > trigger.triggeredAtMs ||
    !before.booking ||
    (isToolFault(trigger.kind) &&
      (before.booking.operationRef !== trigger.operationRef ||
        before.booking.receiptId !== trigger.receiptId))
  )
    return fail("baseline", "missing_booking", "TRANSACTION_RECEIPT");
  lastSuccessfulStage = "baseline";
  if (
    !originalCheckpoint(confirmation, trigger) ||
    confirmation.decision !== "confirm" ||
    !id(confirmation.confirmationId) ||
    confirmation.confirmationId !== before.booking.confirmationId ||
    !positive(confirmation.proposalVersion) ||
    confirmation.proposalVersion !== before.booking.proposalVersion ||
    !positive(confirmation.playbackGeneration) ||
    confirmation.playbackGeneration !== before.playbackGeneration ||
    confirmation.atMs > before.atMs ||
    !nat(confirmation.expiresMs) ||
    confirmation.atMs >= confirmation.expiresMs
  )
    return fail("confirmation", "invalid_confirmation", "CONFIRMATION");
  lastSuccessfulStage = "confirmation";

  const expired = nowMs >= trigger.recoveryDeadlineMs;
  if (!fault) return fail("fault", expired ? "fault_timeout" : "missing_fault");
  if (
    !originalCheckpoint(fault, trigger) ||
    fault.type !== effect ||
    fault.triggerId !== trigger.triggerId ||
    fault.atMs < trigger.triggeredAtMs ||
    fault.atMs > nowMs
  )
    return fail("fault", "invalid_fault");
  if (fault.atMs >= trigger.recoveryDeadlineMs)
    return fail("fault", "fault_timeout");
  if (options?.dispatchedAtMs !== undefined) {
    if (
      options.dispatchedAtMs < trigger.triggeredAtMs ||
      options.dispatchedAtMs >= trigger.recoveryDeadlineMs ||
      options.dispatchedAtMs > nowMs
    )
      return fail("fault", "invalid_fault");
    if (fault.atMs < options.dispatchedAtMs)
      return fail("fault", "fault_before_dispatch");
  }
  let rtpMedia = null;
  let conversationMedia = null;
  if (isRtpFault(trigger.kind)) {
    rtpMedia = assessRtpFaultMedia({
      trigger,
      fault,
      recovery,
      capture: mediaCapture,
      nowMs,
      ...(options?.dispatchedAtMs !== undefined && {
        dispatchedAtMs: options.dispatchedAtMs,
      }),
    });
    if (!rtpMedia.faultVerified)
      return fail(
        "fault",
        rtpMedia.reason === "fault_before_dispatch"
          ? "fault_before_dispatch"
          : "invalid_fault",
      );
  } else if (isConversationMediaFault(trigger.kind)) {
    conversationMedia = assessConversationFaultMedia({
      trigger,
      fault,
      recovery,
      capture: mediaCapture,
      nowMs,
      ...(options?.dispatchedAtMs !== undefined && {
        dispatchedAtMs: options.dispatchedAtMs,
      }),
      ...(options?.vadRmsThreshold !== undefined && {
        vadRmsThreshold: options.vadRmsThreshold,
      }),
    });
    if (!conversationMedia.faultVerified)
      return fail(
        "fault",
        conversationMedia.reason === "fault_before_dispatch"
          ? "fault_before_dispatch"
          : "invalid_fault",
      );
  } else if (!observedFault(trigger.kind, fault)) {
    return fail("fault", "invalid_fault");
  }
  lastSuccessfulStage = "fault";

  if (!recovery)
    return fail("recovery", expired ? "recovery_timeout" : "missing_recovery");
  if (
    !nat(recovery.atMs) ||
    (!isToolFault(trigger.kind) && !inScope(recovery, trigger)) ||
    recovery.triggerId !== trigger.triggerId ||
    recovery.type !== target ||
    recovery.atMs <= fault.atMs ||
    recovery.atMs > nowMs
  )
    return fail("recovery", "invalid_recovery");
  recoveryMs = recovery.atMs - trigger.triggeredAtMs;
  if (recovery.atMs >= trigger.recoveryDeadlineMs)
    return fail("recovery", "recovery_timeout");
  if (isRtpFault(trigger.kind)) {
    if (!rtpMedia?.recoveryVerified)
      return fail("recovery", "missing_recovery_proof");
  } else if (isConversationMediaFault(trigger.kind)) {
    if (!conversationMedia?.recoveryVerified)
      return fail("recovery", "missing_recovery_proof");
  } else if (!observedRecovery(trigger, fault, recovery, before.booking)) {
    return fail("recovery", "missing_recovery_proof");
  }
  lastSuccessfulStage = "recovery";

  if (!sameReceipt(trigger, before.booking, recovery))
    return fail("receipt", "receipt_mismatch", "TRANSACTION_RECEIPT");
  if (!verifiedReplay(trigger, observed, readback))
    return fail("receipt", "replay_mismatch", "TRANSACTION_RECEIPT");
  lastSuccessfulStage = "receipt";
  if (!acknowledged(trigger, fault, recovery))
    return fail("handoff", "unverified_connection", "HANDOFF");
  if (trigger.handoff) lastSuccessfulStage = "handoff";
  if (cleanup !== "clean")
    return fail("cleanup", "cleanup_" + cleanup, "WORKER_SESSION");
  return {
    ok: true,
    lastSuccessfulStage: "cleanup",
    firstFailedStage: null,
    failureCategory: null,
    reason: null,
    recoveryMs,
    cleanup,
  };
}
