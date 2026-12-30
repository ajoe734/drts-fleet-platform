import { fixtureFor, fixtureSha256 } from "../evidence/format.mjs";
import { loadCaseMap } from "../case-map/case-map.mjs";
import {
  CLIP_PLAYED,
  OFFER_WITHDRAWN,
  READBACK_HEARD,
  SCENARIO_REASONS,
  SOURCE_FAILED,
  isRegisteredMedia,
  matchesPart,
  scenariosOf,
} from "./scenario-segments.mjs";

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
  MISSING_CORRELATION: "missing_correlation",
  DUPLICATE_CALL: "duplicate_call",
  SIP_NOT_ANSWERED: "sip_not_answered",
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

// Index a single partition of validateCorpus().playbackAssets. Scoring metadata
// stays with the fixture and is never part of the runner's input.
export function indexPlaybackAssets(playbackAssets, partition = "dev_tuning") {
  const index = new Map();
  for (const asset of playbackAssets) {
    if (asset.partition !== partition) continue;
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

function blockedPlan(caseId, reason) {
  return {
    case_id: caseId,
    readiness: "blocked",
    steps: [],
    media_plan: [],
    teardown: [...TEARDOWN_STEPS],
    gaps: [{ reason }],
  };
}

/**
 * The fixture steps of one call. A caller turn that holds a line of another
 * call is left out, and one that holds two lines of this call becomes two
 * steps. Events stay in every call, because the case ties them to no line.
 */
function stepsOfScenario(steps, { partsOf }, scenario) {
  const parts = partsOf.get(scenario);
  return steps.flatMap((step) =>
    step.source_utterance_ref
      ? parts
          .filter(({ turnId }) => turnId === step.source_utterance_ref)
          .map((part) => ({ step, part }))
      : [{ step }],
  );
}

/**
 * Pure compiler: fixture row + playback index in, execution plan out. A case
 * that describes more than one call needs `scenario`; it is never guessed.
 */
export function compileCasePlan(
  row,
  playbackIndex = new Map(),
  { scenario } = {},
) {
  if (!row || typeof row.case_id !== "string") {
    throw new TypeError("compileCasePlan requires a fixture row");
  }
  const caseId = row.case_id;
  const steps = row.reproducible_inputs?.turns_or_steps;
  if (!Array.isArray(steps) || steps.length === 0) {
    return blockedPlan(caseId, "missing_turns_or_steps");
  }
  const scenarios = scenariosOf(row);
  if (scenario !== undefined && !scenarios?.partsOf.has(scenario))
    return blockedPlan(caseId, SCENARIO_REASONS.UNKNOWN);
  if (scenarios && !scenarios.covered)
    return blockedPlan(caseId, SCENARIO_REASONS.CHANGED);
  const unchosen = scenarios !== null && scenario === undefined;

  const compiledSteps = [];
  const mediaPlan = [];
  const gaps = unchosen
    ? [{ reason: SCENARIO_REASONS.REQUIRED, scenarios: scenarios.ids }]
    : [];
  for (const { step, part } of scenario === undefined
    ? steps.map((step) => ({ step }))
    : stepsOfScenario(steps, scenarios, scenario)) {
    const compiled = {
      step: step.step,
      actor_or_layer: step.actor_or_layer,
      modality: step.modality,
      kind: step.source_utterance_ref ? "caller_audio" : "system_event",
      turn_id: step.source_utterance_ref ?? null,
      event_ref: step.event_ref ?? null,
      barge_in_offset_ms: step.barge_in_offset_ms ?? null,
      media: null,
      missing_material: null,
      ...(part && { role: part.role, release: part.release }),
    };
    compiledSteps.push(compiled);
    if (compiled.kind === "system_event") {
      if (!compiled.event_ref) {
        compiled.missing_material = "missing_event_ref";
        gaps.push({ step: step.step, reason: compiled.missing_material });
      }
      continue;
    }

    if (unchosen) {
      compiled.missing_material = SCENARIO_REASONS.REQUIRED;
      continue;
    }

    const turnId = step.source_utterance_ref;
    const assets = assetsForTurn(playbackIndex, caseId, turnId);
    const spoken = assets
      .filter((asset) => asset.source_type !== "noise_overlay")
      .filter((asset) => !part || matchesPart(asset, scenario, part))
      .sort((a, b) => a.utterance_id.localeCompare(b.utterance_id));
    if (part && spoken.length > 1) {
      compiled.missing_material = "ambiguous_segment_material";
      gaps.push({
        step: step.step,
        turn_id: turnId,
        role: part.role,
        reason: compiled.missing_material,
      });
      continue;
    }
    const [speech] = spoken;
    const overlays = assets
      .filter((asset) => asset.source_type === "noise_overlay")
      .sort((a, b) => a.utterance_id.localeCompare(b.utterance_id));

    if (!speech) {
      compiled.missing_material = "no_playback_asset_for_case_turn";
      gaps.push({
        step: step.step,
        turn_id: turnId,
        ...(part && { role: part.role }),
        reason: compiled.missing_material,
      });
      continue;
    }

    // Goes to the caller side: identifiers of one clip, without its role.
    const media = {
      step: step.step,
      turn_id: turnId,
      barge_in_offset_ms: compiled.barge_in_offset_ms,
      utterance_id: speech.utterance_id,
      source_type: speech.source_type,
      partition: speech.partition,
      original_sha256: speech.original.sha256,
      transcoded_sha256: speech.transcoded.sha256,
      overlays: overlays.map((overlay) => ({
        utterance_id: overlay.utterance_id,
        transcoded_sha256: overlay.transcoded.sha256,
      })),
    };
    if (part && !isRegisteredMedia(caseId, part, media)) {
      compiled.missing_material = "unregistered_segment_material";
      gaps.push({
        step: step.step,
        turn_id: turnId,
        role: part.role,
        reason: compiled.missing_material,
      });
      continue;
    }
    mediaPlan.push(media);
    compiled.media = media;
  }

  return {
    case_id: caseId,
    ...(scenario !== undefined && { scenario }),
    readiness: gaps.length === 0 ? "ready" : "blocked",
    steps: compiledSteps,
    media_plan: mediaPlan,
    teardown: [...TEARDOWN_STEPS],
    gaps,
  };
}

/** Read-only: compiles one of the canonical 86 cases by ID. */
export function compileCase(caseId, playbackIndex, options) {
  const row = fixtureFor(caseId);
  if (!row) {
    return blockedPlan(caseId, "unknown_case_id");
  }
  return compileCasePlan(row, playbackIndex, options);
}

/**
 * Read-only: compiles every canonical case in `loadCaseMap()` order. It stays
 * one row per case. Compile the calls of a case one by one with `compileCase`.
 */
export function compileAllCases(playbackIndex) {
  const { cases, fixture } = loadCaseMap();
  if (fixture.sha256 !== fixtureSha256)
    throw new Error("case_map_fixture_mismatch");
  return cases.map(({ case_id }) => compileCase(case_id, playbackIndex));
}

// ---------------------------------------------------------------------------
// Controlled monotonic clock. Tests advance it explicitly; nothing in this
// module ever sleeps or reads the wall clock.
// ---------------------------------------------------------------------------

export function createMonotonicClock(startMs = 0) {
  if (!Number.isSafeInteger(startMs) || startMs < 0) {
    throw new TypeError(
      "createMonotonicClock requires a non-negative integer startMs",
    );
  }
  let now = startMs;
  return {
    now: () => now,
    advance(ms) {
      if (
        !Number.isSafeInteger(ms) ||
        ms < 0 ||
        !Number.isSafeInteger(now + ms)
      ) {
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
  return { atMs: 0, calls: {}, handoffs: {}, waits: [] };
}

/** Wait for a correlated observation. Time advances only via input events. */
export function beginWait(state, target, timeoutMs) {
  if (!target?.callIdHash || !target.type || target.type === "tick") {
    throw new TypeError("beginWait requires a call and a business event type");
  }
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    !Number.isSafeInteger(state.atMs + timeoutMs)
  ) {
    throw new TypeError("beginWait requires a bounded positive timeoutMs");
  }
  const wait = {
    target: structuredClone(target),
    startedAtMs: state.atMs,
    deadlineMs: state.atMs + timeoutMs,
    endedAtMs: null,
    status: "waiting",
    lastObserved: null,
  };
  return { ...state, waits: [...state.waits, wait] };
}

// Each handler passes a private copy here. An event at the deadline is too
// late even if no separate clock tick was delivered first.
function accept(state, event) {
  state.atMs = event.atMs;
  expirePending(state, event.atMs);
  for (const wait of state.waits) {
    if (wait.status !== "waiting") continue;
    if (event.atMs >= wait.deadlineMs) {
      wait.status = "timeout";
      wait.endedAtMs = wait.deadlineMs;
    } else if (
      event.type !== "tick" &&
      event.callIdHash === wait.target.callIdHash
    ) {
      wait.lastObserved = structuredClone(event);
      if (
        Object.entries(wait.target).every(
          ([key, value]) => event[key] === value,
        )
      ) {
        wait.status = "observed";
        wait.endedAtMs = event.atMs;
      }
    }
  }
  return { state, outcome: { accepted: true, code: null, event } };
}

function reject(state, code, event) {
  return { state, outcome: { accepted: false, code, event } };
}

function getCall(state, callIdHash) {
  return state.calls[callIdHash] ?? null;
}

function callActive(call) {
  return call?.stage === "session_ready";
}

function expirePending(state, atMs) {
  for (const attempt of Object.values(state.handoffs)) {
    if (attempt.state === "wait" && atMs >= attempt.deadlineMs) {
      attempt.state = "expired";
      attempt.expiredAtMs = attempt.deadlineMs;
    }
  }
  for (const call of Object.values(state.calls)) {
    for (const proposal of Object.values(call.proposals)) {
      if (
        !proposal.decided &&
        !proposal.expired &&
        atMs >= proposal.expiresMs
      ) {
        proposal.expired = true;
        proposal.expiredAtMs = proposal.expiresMs;
      }
    }
  }
}

function applySipInvite(state, event) {
  if (getCall(state, event.callIdHash)) {
    return reject(state, REJECTIONS.DUPLICATE_CALL, event);
  }
  const next = structuredClone(state);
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
  if (
    event.status !== undefined &&
    (!Number.isInteger(event.status) ||
      event.status < 200 ||
      event.status >= 300)
  ) {
    return reject(state, REJECTIONS.SIP_NOT_ANSWERED, event);
  }
  const next = structuredClone(state);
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
  if (
    !Number.isSafeInteger(event.proposalVersion) ||
    event.proposalVersion <= 0 ||
    (existing && event.proposalVersion <= existing.lastVersion) ||
    (event.playbackGeneration !== undefined &&
      (!Number.isSafeInteger(event.playbackGeneration) ||
        event.playbackGeneration <= 0)) ||
    (call.playbackGeneration !== undefined &&
      (event.playbackGeneration === undefined ||
        event.playbackGeneration < call.playbackGeneration))
  ) {
    return reject(state, REJECTIONS.STALE_GENERATION, event);
  }
  if (!Number.isSafeInteger(event.expiresMs) || event.expiresMs <= event.atMs) {
    return reject(state, REJECTIONS.INVALID_DEADLINE, event);
  }
  const next = structuredClone(state);
  next.calls[event.callIdHash].playbackGeneration = event.playbackGeneration;
  next.calls[event.callIdHash].proposals[event.proposalIdHash] = {
    lastVersion: event.proposalVersion,
    playbackIdHash: event.playbackIdHash,
    playbackGeneration: event.playbackGeneration,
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
  if (call.stage === "ended")
    return reject(state, REJECTIONS.CALL_ALREADY_ENDED, event);
  const proposal = call.proposals[event.proposalIdHash];
  if (!proposal) return reject(state, REJECTIONS.UNKNOWN_PROPOSAL, event);
  if (
    proposal.decided ||
    event.proposalVersion !== proposal.lastVersion ||
    event.playbackGeneration !== proposal.playbackGeneration ||
    proposal.playbackGeneration !== call.playbackGeneration ||
    ((proposal.playbackGeneration !== undefined ||
      event.playbackIdHash !== undefined) &&
      event.playbackIdHash !== proposal.playbackIdHash)
  ) {
    return reject(state, REJECTIONS.STALE_GENERATION, event);
  }
  if (proposal.expired || event.atMs >= proposal.expiresMs) {
    return reject(state, REJECTIONS.EXPIRED_PROPOSAL, event);
  }
  const next = structuredClone(state);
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
  if (!call.sessionIdHash)
    return reject(state, REJECTIONS.OUT_OF_ORDER_STAGE, event);
  if (call.tornDownAtMs !== undefined)
    return reject(state, REJECTIONS.CALL_ALREADY_ENDED, event);
  if (event.proposalIdHash) {
    const proposal = call.proposals[event.proposalIdHash];
    if (!proposal || !proposal.decided || proposal.decision !== "confirm") {
      return reject(state, REJECTIONS.RECEIPT_WITHOUT_CONFIRMATION, event);
    }
    if (event.proposalVersion !== proposal.lastVersion) {
      return reject(state, REJECTIONS.STALE_GENERATION, event);
    }
  }
  if (call.receipts[event.operationIdHash]) {
    return reject(state, REJECTIONS.DUPLICATE_RECEIPT, event);
  }
  const next = structuredClone(state);
  next.calls[event.callIdHash].receipts[event.operationIdHash] = {
    receiptIdHash: event.receiptIdHash,
    proposalIdHash: event.proposalIdHash,
    proposalVersion: event.proposalVersion,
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
  const nextCall = next.calls[event.callIdHash];
  nextCall.stage = "ended";
  nextCall.endedAtMs = event.atMs;
  return accept(next, event);
}

/**
 * The caller's UA sent the last frame of a clip, the caller heard a readback to
 * its end, an offer that was read back ended, or the source of all this failed.
 * None of them changes the state of the call.
 */
function applyScenarioNote(state, event) {
  const call = getCall(state, event.callIdHash);
  if (!call) return reject(state, REJECTIONS.UNKNOWN_CALL, event);
  if (!callActive(call))
    return reject(state, REJECTIONS.OUT_OF_ORDER_STAGE, event);
  return accept(structuredClone(state), event);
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
      attempt.callIdHash === event.callIdHash &&
      attempt.state === "wait" &&
      event.atMs < attempt.deadlineMs,
  );
  if (openHandoff) {
    return reject(state, REJECTIONS.OPEN_HANDOFF_AT_TEARDOWN, event);
  }
  const next = structuredClone(state);
  next.calls[event.callIdHash].tornDownAtMs = event.atMs;
  return accept(next, event);
}

const correlationFields = {
  bridge_join: ["bridgeIdHash"],
  rtp_first_frame: ["direction"],
  session_ready: ["sessionIdHash"],
  tool_call_started: ["toolCallIdHash"],
  tool_call_completed: ["toolCallIdHash"],
  proposal_presented: ["proposalIdHash", "playbackIdHash"],
  confirmation_decided: ["proposalIdHash"],
  receipt_committed: ["operationIdHash", "receiptIdHash"],
  [CLIP_PLAYED]: ["clipSha256"],
  [READBACK_HEARD]: ["proposalIdHash", "confirmationIdHash", "playbackIdHash"],
  [OFFER_WITHDRAWN]: ["proposalIdHash"],
  [SOURCE_FAILED]: ["reason"],
  handoff_requested: ["attemptIdHash", "queueIdHash"],
  handoff_connected: ["attemptIdHash"],
  handoff_media_ack: ["attemptIdHash"],
  handoff_withdrawn: ["attemptIdHash"],
};

export function applyEvent(state, event) {
  if (!event || typeof event.type !== "string") {
    throw new TypeError("applyEvent requires an event with a string type");
  }
  if (!Number.isSafeInteger(event.atMs) || event.atMs < 0) {
    throw new TypeError("applyEvent requires a non-negative integer atMs");
  }
  if (event.atMs < state.atMs) {
    return reject(state, REJECTIONS.NON_MONOTONIC_CLOCK, event);
  }
  if (event.type !== "tick") {
    const keys = ["callIdHash", ...(correlationFields[event.type] ?? [])];
    if (
      keys.some(
        (key) =>
          typeof event[key] !== "string" ||
          !event[key] ||
          Object.hasOwn(Object.prototype, event[key]),
      )
    ) {
      return reject(state, REJECTIONS.MISSING_CORRELATION, event);
    }
  }
  switch (event.type) {
    case "tick":
      return accept(structuredClone(state), event);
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
    case CLIP_PLAYED:
    case READBACK_HEARD:
    case OFFER_WITHDRAWN:
    case SOURCE_FAILED:
      return applyScenarioNote(state, event);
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
  const gaps = state.waits
    .filter((wait) => wait.status !== "observed")
    .map((wait) => ({
      reason: wait.status === "timeout" ? "event_timeout" : "missing_event",
      target: wait.target,
    }));
  if (
    state.waits.length === 0 &&
    !outcomes.some(({ event }) => event.type !== "tick")
  ) {
    gaps.push({ reason: "no_events" });
  }
  return {
    state,
    outcomes,
    gaps,
    rejections: outcomes.filter((outcome) => !outcome.accepted),
  };
}
