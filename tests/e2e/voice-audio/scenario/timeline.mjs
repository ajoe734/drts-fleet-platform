import { fixtureFor } from "../evidence/format.mjs";
import { loadCaseMap } from "../case-map/case-map.mjs";

export const TEARDOWN_STEPS = Object.freeze([
  "sip_bye_or_hangup",
  "release_bridge_and_external_media",
  "close_provider_session",
  "release_db_scope",
]);

export const CALL_STAGES = Object.freeze([
  "invited",
  "answered",
  "bridged",
  "rtp_active",
  "session_ready",
  "ended",
]);

export const REJECTIONS = Object.freeze({
  NON_MONOTONIC_CLOCK: "non_monotonic_clock",
  DUPLICATE_CALL: "duplicate_call",
  UNKNOWN_CALL: "unknown_call",
  OUT_OF_ORDER_STAGE: "out_of_order_stage",
  CALL_ALREADY_ENDED: "call_already_ended",
  DUPLICATE_TOOL_CALL: "duplicate_tool_call",
  UNKNOWN_TOOL_CALL: "unknown_tool_call",
  TOOL_CALL_NOT_STARTED: "tool_call_not_started",
  STALE_GENERATION: "stale_generation",
  UNKNOWN_PROPOSAL: "unknown_proposal",
  EXPIRED_PROPOSAL: "expired_proposal",
  DUPLICATE_RECEIPT: "duplicate_receipt",
  RECEIPT_WITHOUT_CONFIRMATION: "receipt_without_confirmed_proposal",
  DUPLICATE_HANDOFF_ATTEMPT: "duplicate_handoff_attempt",
  UNKNOWN_HANDOFF_ATTEMPT: "unknown_handoff_attempt",
  CROSS_CALL_ACK: "cross_call_ack",
  HANDOFF_BINDING_MISMATCH: "handoff_binding_mismatch",
  INVALID_DEADLINE: "invalid_deadline",
  HANDOFF_NOT_WAITING: "handoff_not_waiting",
  HANDOFF_NOT_CONNECTED: "handoff_not_connected",
  DUPLICATE_MEDIA_ACK: "duplicate_media_ack",
  CONNECTED_AFTER_WITHDRAWAL: "connected_after_withdrawal",
  HANDOFF_ALREADY_TERMINAL: "handoff_already_terminal",
  OPEN_TOOL_CALL_AT_TEARDOWN: "open_tool_call_at_teardown",
  OPEN_HANDOFF_AT_TEARDOWN: "open_handoff_at_teardown",
  TEARDOWN_BEFORE_ENDED: "teardown_before_ended",
});

// ---------------------------------------------------------------------------
// Case plan compiler. Pure: given a fixture row and a playback index, it never
// reads files or clocks. The comparison block (expected_tools and friends) is
// carried through unused by the step/media/teardown compiler below, so a case
// with rewritten expected tools still compiles to the identical execution plan.
// ---------------------------------------------------------------------------

export function indexPlaybackAssets(playbackAssets) {
  const index = new Map();
  for (const asset of playbackAssets) {
    const key = `${asset.case_id}\u0000${asset.turn_id}`;
    const bucket = index.get(key);
    if (bucket) bucket.push(asset);
    else index.set(key, [asset]);
  }
  return index;
}

function assetsForTurn(playbackIndex, caseId, turnId) {
  return playbackIndex.get(`${caseId}\u0000${turnId}`) ?? [];
}

function classifyStep(step) {
  if (step.source_utterance_ref) return "caller_audio";
  if (step.event_ref) return "system_event";
  return "unclassified";
}

function comparisonFields(row) {
  const inputs = row.reproducible_inputs ?? {};
  return {
    expected_tools: [...(inputs.expected_tools ?? [])],
    allowed_error_codes: [...(inputs.allowed_error_codes ?? [])],
    expected_proposal_effects: [...(inputs.expected_proposal_effects ?? [])],
  };
}

function blockedPlan(caseId, gaps, comparison) {
  return {
    case_id: caseId,
    readiness: "blocked",
    steps: [],
    media_plan: [],
    teardown: [...TEARDOWN_STEPS],
    gaps,
    comparison,
  };
}

/** Pure compiler: fixture row + playback index in, execution plan out. */
export function compileCasePlan(row, playbackIndex) {
  if (!row || typeof row.case_id !== "string") {
    throw new TypeError("compileCasePlan requires a fixture row");
  }
  const caseId = row.case_id;
  const comparison = comparisonFields(row);
  const steps = row.reproducible_inputs?.turns_or_steps;
  if (!Array.isArray(steps) || steps.length === 0) {
    return blockedPlan(
      caseId,
      [{ reason: "missing_turns_or_steps" }],
      comparison,
    );
  }

  const compiledSteps = [];
  const mediaPlan = [];
  const gaps = [];
  for (const step of steps) {
    const kind = classifyStep(step);
    if (kind !== "caller_audio") {
      compiledSteps.push({
        step: step.step,
        actor_or_layer: step.actor_or_layer,
        modality: step.modality,
        kind,
        turn_id: null,
        media: null,
        missing_material: null,
      });
      continue;
    }

    const turnId = step.source_utterance_ref;
    const assets = assetsForTurn(playbackIndex, caseId, turnId);
    const speech = assets
      .filter((asset) => asset.source_type !== "noise_overlay")
      .sort((a, b) => a.utterance_id.localeCompare(b.utterance_id))[0];
    const overlays = assets
      .filter((asset) => asset.source_type === "noise_overlay")
      .sort((a, b) => a.utterance_id.localeCompare(b.utterance_id));

    if (!speech) {
      gaps.push({
        step: step.step,
        turn_id: turnId,
        reason: "no_playback_asset_for_case_turn",
      });
      compiledSteps.push({
        step: step.step,
        actor_or_layer: step.actor_or_layer,
        modality: step.modality,
        kind,
        turn_id: turnId,
        media: null,
        missing_material: "no_playback_asset_for_case_turn",
      });
      continue;
    }

    const media = {
      step: step.step,
      turn_id: turnId,
      utterance_id: speech.utterance_id,
      source_type: speech.source_type,
      partition: speech.partition,
      transcoded_sha256: speech.transcoded.sha256,
      overlays: overlays.map((overlay) => ({
        utterance_id: overlay.utterance_id,
        transcoded_sha256: overlay.transcoded.sha256,
      })),
    };
    mediaPlan.push(media);
    compiledSteps.push({
      step: step.step,
      actor_or_layer: step.actor_or_layer,
      modality: step.modality,
      kind,
      turn_id: turnId,
      media,
      missing_material: null,
    });
  }

  return {
    case_id: caseId,
    readiness: gaps.length === 0 ? "ready" : "blocked",
    steps: compiledSteps,
    media_plan: mediaPlan,
    teardown: [...TEARDOWN_STEPS],
    gaps,
    comparison,
  };
}

/** Read-only: compiles one of the canonical 86 cases by ID. */
export function compileCase(caseId, playbackIndex) {
  const row = fixtureFor(caseId);
  if (!row) {
    return blockedPlan(caseId, [{ reason: "unknown_case_id" }], {
      expected_tools: [],
      allowed_error_codes: [],
      expected_proposal_effects: [],
    });
  }
  return compileCasePlan(row, playbackIndex);
}

/** Read-only: compiles every canonical case in `loadCaseMap()` order. */
export function compileAllCases(playbackIndex) {
  const { cases } = loadCaseMap();
  return cases.map(({ case_id }) => compileCase(case_id, playbackIndex));
}

// ---------------------------------------------------------------------------
// Controlled monotonic clock. Tests advance it explicitly; nothing in this
// module ever sleeps or reads the wall clock.
// ---------------------------------------------------------------------------

export function createMonotonicClock(startMs = 0) {
  if (!Number.isInteger(startMs) || startMs < 0) {
    throw new TypeError(
      "createMonotonicClock requires a non-negative integer startMs",
    );
  }
  let now = startMs;
  return {
    now: () => now,
    advance(ms) {
      if (!Number.isInteger(ms) || ms < 0) {
        throw new TypeError("advance requires a non-negative integer ms");
      }
      now += ms;
      return now;
    },
  };
}

// ---------------------------------------------------------------------------
// Pure event reducer for the bounded-wait call timeline: SIP, bridge, RTP,
// session, tool, receipt and handoff-ACK ordering, correlation, timeouts and
// teardown. `applyEvent` never mutates its input; rejections return the same
// state reference so a rejected event leaves no trace.
// ---------------------------------------------------------------------------

export function createTimelineState() {
  return { atMs: 0, calls: {}, handoffs: {} };
}

function accept(state, event) {
  return { state, outcome: { accepted: true, code: null, event } };
}

function reject(state, code, event) {
  return { state, outcome: { accepted: false, code, event } };
}

function getCall(state, callIdHash) {
  return state.calls[callIdHash] ?? null;
}

function callActive(call) {
  return (
    call !== null &&
    call.stage !== "ended" &&
    CALL_STAGES.indexOf(call.stage) >= CALL_STAGES.indexOf("session_ready")
  );
}

function applyTick(state, event) {
  const next = structuredClone(state);
  next.atMs = event.atMs;
  for (const attempt of Object.values(next.handoffs)) {
    if (attempt.state === "wait" && event.atMs >= attempt.deadlineMs) {
      attempt.state = "expired";
      attempt.expiredAtMs = event.atMs;
    }
  }
  for (const call of Object.values(next.calls)) {
    for (const proposal of Object.values(call.proposals)) {
      if (
        !proposal.decided &&
        !proposal.expired &&
        event.atMs >= proposal.expiresMs
      ) {
        proposal.expired = true;
        proposal.expiredAtMs = event.atMs;
      }
    }
  }
  return accept(next, event);
}

function applySipInvite(state, event) {
  if (getCall(state, event.callIdHash)) {
    return reject(state, REJECTIONS.DUPLICATE_CALL, event);
  }
  const next = structuredClone(state);
  next.atMs = event.atMs;
  next.calls[event.callIdHash] = {
    stage: "invited",
    bridgeIdHash: null,
    sessionIdHash: null,
    rtpDirections: [],
    tools: {},
    proposals: {},
    receipts: {},
    invitedAtMs: event.atMs,
  };
  return accept(next, event);
}

function applySipAnswer(state, event) {
  const call = getCall(state, event.callIdHash);
  if (!call) return reject(state, REJECTIONS.UNKNOWN_CALL, event);
  if (call.stage !== "invited") {
    return reject(state, REJECTIONS.OUT_OF_ORDER_STAGE, event);
  }
  const next = structuredClone(state);
  next.atMs = event.atMs;
  const nextCall = next.calls[event.callIdHash];
  nextCall.stage = "answered";
  nextCall.answeredAtMs = event.atMs;
  return accept(next, event);
}

function applyBridgeJoin(state, event) {
  const call = getCall(state, event.callIdHash);
  if (!call) return reject(state, REJECTIONS.UNKNOWN_CALL, event);
  if (call.stage !== "answered") {
    return reject(state, REJECTIONS.OUT_OF_ORDER_STAGE, event);
  }
  const next = structuredClone(state);
  next.atMs = event.atMs;
  const nextCall = next.calls[event.callIdHash];
  nextCall.stage = "bridged";
  nextCall.bridgeIdHash = event.bridgeIdHash;
  nextCall.bridgedAtMs = event.atMs;
  return accept(next, event);
}

function applyRtpFirstFrame(state, event) {
  const call = getCall(state, event.callIdHash);
  if (!call) return reject(state, REJECTIONS.UNKNOWN_CALL, event);
  if (call.stage !== "bridged" && call.stage !== "rtp_active") {
    return reject(state, REJECTIONS.OUT_OF_ORDER_STAGE, event);
  }
  const next = structuredClone(state);
  next.atMs = event.atMs;
  const nextCall = next.calls[event.callIdHash];
  nextCall.stage = "rtp_active";
  if (!nextCall.rtpDirections.includes(event.direction)) {
    nextCall.rtpDirections.push(event.direction);
  }
  return accept(next, event);
}

function applySessionReady(state, event) {
  const call = getCall(state, event.callIdHash);
  if (!call) return reject(state, REJECTIONS.UNKNOWN_CALL, event);
  if (call.stage !== "rtp_active") {
    return reject(state, REJECTIONS.OUT_OF_ORDER_STAGE, event);
  }
  const next = structuredClone(state);
  next.atMs = event.atMs;
  const nextCall = next.calls[event.callIdHash];
  nextCall.stage = "session_ready";
  nextCall.sessionIdHash = event.sessionIdHash;
  return accept(next, event);
}

function applyToolStarted(state, event) {
  const call = getCall(state, event.callIdHash);
  if (!callActive(call))
    return reject(state, REJECTIONS.OUT_OF_ORDER_STAGE, event);
  if (call.tools[event.toolCallIdHash]) {
    return reject(state, REJECTIONS.DUPLICATE_TOOL_CALL, event);
  }
  const next = structuredClone(state);
  next.atMs = event.atMs;
  next.calls[event.callIdHash].tools[event.toolCallIdHash] = {
    name: event.name,
    status: "started",
    outcome: null,
  };
  return accept(next, event);
}

function applyToolCompleted(state, event) {
  const call = getCall(state, event.callIdHash);
  if (!call) return reject(state, REJECTIONS.UNKNOWN_CALL, event);
  const tool = call.tools[event.toolCallIdHash];
  if (!tool) return reject(state, REJECTIONS.UNKNOWN_TOOL_CALL, event);
  if (tool.status !== "started") {
    return reject(state, REJECTIONS.TOOL_CALL_NOT_STARTED, event);
  }
  const next = structuredClone(state);
  next.atMs = event.atMs;
  const nextTool = next.calls[event.callIdHash].tools[event.toolCallIdHash];
  nextTool.status = "completed";
  nextTool.outcome = event.outcome;
  return accept(next, event);
}

function applyProposalPresented(state, event) {
  const call = getCall(state, event.callIdHash);
  if (!callActive(call))
    return reject(state, REJECTIONS.OUT_OF_ORDER_STAGE, event);
  const existing = call.proposals[event.proposalIdHash];
  if (existing && event.proposalVersion <= existing.lastVersion) {
    return reject(state, REJECTIONS.STALE_GENERATION, event);
  }
  if (!Number.isSafeInteger(event.expiresMs) || event.expiresMs <= event.atMs) {
    return reject(state, REJECTIONS.INVALID_DEADLINE, event);
  }
  const next = structuredClone(state);
  next.atMs = event.atMs;
  next.calls[event.callIdHash].proposals[event.proposalIdHash] = {
    lastVersion: event.proposalVersion,
    playbackIdHash: event.playbackIdHash,
    expiresMs: event.expiresMs,
    presentedAtMs: event.atMs,
    decided: false,
    decision: null,
    expired: false,
  };
  return accept(next, event);
}

function applyConfirmationDecided(state, event) {
  const call = getCall(state, event.callIdHash);
  if (!call) return reject(state, REJECTIONS.UNKNOWN_CALL, event);
  const proposal = call.proposals[event.proposalIdHash];
  if (!proposal) return reject(state, REJECTIONS.UNKNOWN_PROPOSAL, event);
  if (event.proposalVersion !== proposal.lastVersion) {
    return reject(state, REJECTIONS.STALE_GENERATION, event);
  }
  if (proposal.expired || event.atMs >= proposal.expiresMs) {
    return reject(state, REJECTIONS.EXPIRED_PROPOSAL, event);
  }
  const next = structuredClone(state);
  next.atMs = event.atMs;
  const nextProposal =
    next.calls[event.callIdHash].proposals[event.proposalIdHash];
  nextProposal.decided = true;
  nextProposal.decision = event.decision;
  nextProposal.decidedAtMs = event.atMs;
  return accept(next, event);
}

function applyReceiptCommitted(state, event) {
  const call = getCall(state, event.callIdHash);
  if (!call) return reject(state, REJECTIONS.UNKNOWN_CALL, event);
  if (event.proposalIdHash) {
    const proposal = call.proposals[event.proposalIdHash];
    if (!proposal || !proposal.decided || proposal.decision !== "confirm") {
      return reject(state, REJECTIONS.RECEIPT_WITHOUT_CONFIRMATION, event);
    }
  }
  if (call.receipts[event.operationIdHash]) {
    return reject(state, REJECTIONS.DUPLICATE_RECEIPT, event);
  }
  const next = structuredClone(state);
  next.atMs = event.atMs;
  next.calls[event.callIdHash].receipts[event.operationIdHash] = {
    receiptIdHash: event.receiptIdHash,
    committedAtMs: event.atMs,
  };
  return accept(next, event);
}

function applyHandoffRequested(state, event) {
  const call = getCall(state, event.callIdHash);
  if (!callActive(call))
    return reject(state, REJECTIONS.OUT_OF_ORDER_STAGE, event);
  if (state.handoffs[event.attemptIdHash]) {
    return reject(state, REJECTIONS.DUPLICATE_HANDOFF_ATTEMPT, event);
  }
  if (
    !Number.isSafeInteger(event.deadlineMs) ||
    event.deadlineMs <= event.atMs
  ) {
    return reject(state, REJECTIONS.INVALID_DEADLINE, event);
  }
  if (!event.attemptIdHash || !event.leaseIdHash || !event.ownerIdHash) {
    return reject(state, REJECTIONS.HANDOFF_BINDING_MISMATCH, event);
  }
  const next = structuredClone(state);
  next.atMs = event.atMs;
  next.handoffs[event.attemptIdHash] = {
    callIdHash: event.callIdHash,
    queueIdHash: event.queueIdHash,
    leaseIdHash: event.leaseIdHash,
    ownerIdHash: event.ownerIdHash,
    deadlineMs: event.deadlineMs,
    state: "wait",
    requestedAtMs: event.atMs,
    answeredAtMs: null,
    connectedAtMs: null,
    agentChannelIdHash: null,
    mediaAckAtMs: null,
    cancelledAtMs: null,
    expiredAtMs: null,
    reason: null,
  };
  return accept(next, event);
}

function applyHandoffProgress(state, event) {
  const attempt = state.handoffs[event.attemptIdHash];
  if (!attempt) return reject(state, REJECTIONS.UNKNOWN_HANDOFF_ATTEMPT, event);
  if (attempt.callIdHash !== event.callIdHash) {
    return reject(state, REJECTIONS.CROSS_CALL_ACK, event);
  }
  if (
    attempt.state === "cancelled" ||
    attempt.state === "expired" ||
    (attempt.state === "wait" && event.atMs >= attempt.deadlineMs)
  ) {
    return reject(state, REJECTIONS.CONNECTED_AFTER_WITHDRAWAL, event);
  }
  if (!callActive(getCall(state, attempt.callIdHash))) {
    return reject(state, REJECTIONS.CALL_ALREADY_ENDED, event);
  }
  const isAck = event.type === "handoff_media_ack";
  if (attempt.state !== "wait") {
    return reject(
      state,
      isAck ? REJECTIONS.DUPLICATE_MEDIA_ACK : REJECTIONS.HANDOFF_NOT_WAITING,
      event,
    );
  }
  if (!isAck && attempt.answeredAtMs !== null) {
    return reject(state, REJECTIONS.HANDOFF_NOT_WAITING, event);
  }
  if (
    isAck &&
    (attempt.answeredAtMs === null || event.atMs <= attempt.answeredAtMs)
  ) {
    return reject(state, REJECTIONS.HANDOFF_NOT_CONNECTED, event);
  }
  if (
    !event.agentChannelIdHash ||
    (isAck && event.agentChannelIdHash !== attempt.agentChannelIdHash) ||
    event.leaseIdHash !== attempt.leaseIdHash ||
    event.ownerIdHash !== attempt.ownerIdHash
  ) {
    return reject(state, REJECTIONS.HANDOFF_BINDING_MISMATCH, event);
  }
  const next = structuredClone(state);
  next.atMs = event.atMs;
  const nextAttempt = next.handoffs[event.attemptIdHash];
  // An answered agent leg alone is insufficient evidence of bridged media.
  if (isAck) {
    nextAttempt.state = "connected";
    nextAttempt.connectedAtMs = event.atMs;
    nextAttempt.mediaAckAtMs = event.atMs;
  } else {
    nextAttempt.answeredAtMs = event.atMs;
    nextAttempt.agentChannelIdHash = event.agentChannelIdHash;
  }
  return accept(next, event);
}

function applyHandoffWithdrawn(state, event) {
  const attempt = state.handoffs[event.attemptIdHash];
  if (!attempt) return reject(state, REJECTIONS.UNKNOWN_HANDOFF_ATTEMPT, event);
  if (attempt.callIdHash !== event.callIdHash) {
    return reject(state, REJECTIONS.CROSS_CALL_ACK, event);
  }
  if (attempt.state !== "wait" || event.atMs >= attempt.deadlineMs) {
    return reject(state, REJECTIONS.HANDOFF_ALREADY_TERMINAL, event);
  }
  const next = structuredClone(state);
  next.atMs = event.atMs;
  const nextAttempt = next.handoffs[event.attemptIdHash];
  nextAttempt.state = "cancelled";
  nextAttempt.cancelledAtMs = event.atMs;
  nextAttempt.reason = event.reason ?? null;
  return accept(next, event);
}

function applySipBye(state, event) {
  const call = getCall(state, event.callIdHash);
  if (!call) return reject(state, REJECTIONS.UNKNOWN_CALL, event);
  if (call.stage === "ended") {
    return reject(state, REJECTIONS.CALL_ALREADY_ENDED, event);
  }
  const next = structuredClone(state);
  next.atMs = event.atMs;
  const nextCall = next.calls[event.callIdHash];
  nextCall.stage = "ended";
  nextCall.endedAtMs = event.atMs;
  return accept(next, event);
}

function applyTeardownComplete(state, event) {
  const call = getCall(state, event.callIdHash);
  if (!call) return reject(state, REJECTIONS.UNKNOWN_CALL, event);
  if (call.stage !== "ended") {
    return reject(state, REJECTIONS.TEARDOWN_BEFORE_ENDED, event);
  }
  const openTool = Object.values(call.tools).some(
    (tool) => tool.status === "started",
  );
  if (openTool)
    return reject(state, REJECTIONS.OPEN_TOOL_CALL_AT_TEARDOWN, event);
  const openHandoff = Object.values(state.handoffs).some(
    (attempt) =>
      attempt.callIdHash === event.callIdHash && attempt.state === "wait",
  );
  if (openHandoff) {
    return reject(state, REJECTIONS.OPEN_HANDOFF_AT_TEARDOWN, event);
  }
  const next = structuredClone(state);
  next.atMs = event.atMs;
  next.calls[event.callIdHash].tornDownAtMs = event.atMs;
  return accept(next, event);
}

export function applyEvent(state, event) {
  if (!event || typeof event.type !== "string") {
    throw new TypeError("applyEvent requires an event with a string type");
  }
  if (!Number.isInteger(event.atMs) || event.atMs < 0) {
    throw new TypeError("applyEvent requires a non-negative integer atMs");
  }
  if (event.atMs < state.atMs) {
    return reject(state, REJECTIONS.NON_MONOTONIC_CLOCK, event);
  }
  switch (event.type) {
    case "tick":
      return applyTick(state, event);
    case "sip_invite":
      return applySipInvite(state, event);
    case "sip_answer":
      return applySipAnswer(state, event);
    case "bridge_join":
      return applyBridgeJoin(state, event);
    case "rtp_first_frame":
      return applyRtpFirstFrame(state, event);
    case "session_ready":
      return applySessionReady(state, event);
    case "tool_call_started":
      return applyToolStarted(state, event);
    case "tool_call_completed":
      return applyToolCompleted(state, event);
    case "proposal_presented":
      return applyProposalPresented(state, event);
    case "confirmation_decided":
      return applyConfirmationDecided(state, event);
    case "receipt_committed":
      return applyReceiptCommitted(state, event);
    case "handoff_requested":
      return applyHandoffRequested(state, event);
    case "handoff_connected":
    case "handoff_media_ack":
      return applyHandoffProgress(state, event);
    case "handoff_withdrawn":
      return applyHandoffWithdrawn(state, event);
    case "sip_bye":
      return applySipBye(state, event);
    case "teardown_complete":
      return applyTeardownComplete(state, event);
    default:
      throw new TypeError(`applyEvent: unknown event type "${event.type}"`);
  }
}

export function runTimeline(events, initial = createTimelineState()) {
  let state = initial;
  const outcomes = [];
  for (const event of events) {
    const result = applyEvent(state, event);
    state = result.state;
    outcomes.push(result.outcome);
  }
  return {
    state,
    outcomes,
    rejections: outcomes.filter((outcome) => !outcome.accepted),
  };
}
