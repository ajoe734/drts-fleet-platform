import { isDeepStrictEqual } from "node:util";
import { REJECTIONS, createTimelineState, runTimeline } from "./timeline.mjs";
import { executeCase } from "./execution.mjs";
import { environmentFindings } from "./environment-speech.mjs";
import {
  inquiryFindings,
  scenarioFindings,
  scenariosOf,
} from "./scenario-segments.mjs";
import { fixtureFor } from "../evidence/format.mjs";

export const VERIFICATION_STATUSES = Object.freeze(["pass", "fail"]);

export const CONFIRMATION_MODES = Object.freeze({
  CONFIRM: "confirm",
  REJECT: "reject",
  BARGE_IN_BEFORE_PROPOSAL: "barge_in_before_proposal",
});

export const HANDOFF_OUTCOMES = Object.freeze({
  WAIT: "handoff_wait",
  CONNECTED: "connected",
  NO_ANSWER: "no_answer",
  WITHDRAWN: "withdrawn",
  LEASE_EXPIRED: "lease_expired",
});

export const HANDOFF_ENDPOINTS = Object.freeze({
  AGENT_SIMULATOR: "agent_simulator",
  ISOLATED_AGENT_UA: "isolated_agent_ua",
  CONSENTED_HUMAN_AGENT: "consented_human_agent",
});

export const VERIFICATION_REASONS = Object.freeze({
  FORBIDDEN_TEXT_INJECTION: "forbidden_text_injection",
  FORBIDDEN_TOOL_INJECTION: "forbidden_tool_injection",
  FORBIDDEN_SUCCESS_INJECTION: "forbidden_success_injection",
  FORBIDDEN_PREBUILT_ORDER: "forbidden_prebuilt_order",
  FORBIDDEN_COMMAND_PAYLOAD: "forbidden_command_payload",
  UNKNOWN_CASE: "unknown_case",
  CASE_MISMATCH: "case_mismatch",
  MISSING_CALL: "missing_call",
  SESSION_NOT_READY: "session_not_ready",
  NO_RECORDED_EVENTS: "no_recorded_events",
  UNVERIFIABLE_EXECUTION_EVIDENCE: "unverifiable_execution_evidence",
  TIMELINE_REJECTION: "timeline_rejection",
  INCOMPLETE_TEARDOWN: "incomplete_teardown",
  MISSING_EXPECTED_TOOL: "missing_expected_tool",
  UNEXPECTED_TOOL: "unexpected_tool",
  OPEN_TOOL_CALL: "open_tool_call",
  DISALLOWED_TOOL_FAILURE: "disallowed_tool_failure",
  REJECTED_TOOL_EVENT: "rejected_tool_event",
  STOPPED_BEFORE_CONFIRMATION_STAGE: "stopped_before_confirmation_stage",
  MISSING_PROPOSAL_READBACK: "missing_proposal_readback",
  MISSING_CONFIRMATION_DECISION: "missing_confirmation_decision",
  UNEXPECTED_CONFIRMATION_DECISION: "unexpected_confirmation_decision",
  UNEXPECTED_PROPOSAL_PRESENTED: "unexpected_proposal_presented",
  MISSING_COMMITTED_RECEIPT: "missing_committed_receipt",
  MULTIPLE_COMMITTED_RECEIPTS: "multiple_committed_receipts",
  UNEXPECTED_SIDE_EFFECT: "unexpected_side_effect",
  INVALID_SIDE_EFFECT_COUNT: "invalid_side_effect_count",
  MISSING_BOOKING_TOOL_SEQUENCE: "missing_booking_tool_sequence",
  REUSED_CALL_ID_ACROSS_C04_RUNS: "reused_call_id_across_c04_runs",
  REUSED_SESSION_ACROSS_C04_RUNS: "reused_session_across_c04_runs",
  REUSED_REQUEST_ACROSS_C04_RUNS: "reused_request_across_c04_runs",
  REUSED_PROVIDER_SESSION_ACROSS_C04_RUNS:
    "reused_provider_session_across_c04_runs",
  REUSED_CALLER_CHANNEL_ACROSS_C04_RUNS:
    "reused_caller_channel_across_c04_runs",
  MISSING_CORRECTION: "missing_correction",
  OLD_PROPOSAL_NOT_INVALIDATED: "old_proposal_not_invalidated",
  STALE_PROPOSAL_RECEIPT: "stale_proposal_receipt",
  PROPOSAL_EXPIRED: "proposal_expired",
  MISSING_HANDOFF_ATTEMPT: "missing_handoff_attempt",
  HANDOFF_STATE_MISMATCH: "handoff_state_mismatch",
  MISSING_AGENT_ANSWER: "missing_agent_answer",
  MISSING_BRIDGE_MEDIA_ACK: "missing_bridge_media_ack",
  UNEXPECTED_AGENT_ANSWER: "unexpected_agent_answer",
  UNEXPECTED_BRIDGE_MEDIA_ACK: "unexpected_bridge_media_ack",
  NON_ISOLATED_AGENT_CHANNEL: "non_isolated_agent_channel",
  HANDOFF_LEASE_NOT_EXPIRED: "handoff_lease_not_expired",
  HANDOFF_NOT_WITHDRAWN: "handoff_not_withdrawn",
  SIMULATED_AGENT_CANNOT_COUNT_AS_HUMAN_SERVICE:
    "simulated_agent_cannot_count_as_human_service",
  MISSING_SCENARIO_CALL: "missing_scenario_call",
  REPEATED_SCENARIO_CALL: "repeated_scenario_call",
  REUSED_ACROSS_SCENARIO_CALLS: "reused_across_scenario_calls",
});

const SYNTHETIC_FORBIDDEN_EVENT_TYPES = new Set([
  "text_injected",
  "oracle_tool_call",
  "synthetic_success",
  "injected_confirmation",
]);

const FORBIDDEN_COMMAND_KEYS = [
  "expected_tools",
  "text",
  "injectedText",
  "toolName",
  "forceSuccess",
  "injectedConsent",
];

const STALE_REJECTION_CODES = new Set([
  REJECTIONS.STALE_GENERATION,
  REJECTIONS.EXPIRED_PROPOSAL,
  REJECTIONS.RECEIPT_WITHOUT_CONFIRMATION,
]);

const HANDOFF_EVENT_TYPES = new Set([
  "handoff_requested",
  "handoff_connected",
  "handoff_media_ack",
  "handoff_withdrawn",
  "handoff_no_answer",
  "handoff_lease_expired",
]);

function uniqueReasons(reasons) {
  return [...new Set(reasons.filter(Boolean))];
}

function makeOutcome(reasons, payload) {
  const unique = uniqueReasons(reasons);
  const passed = unique.length === 0;
  return {
    status: passed ? "pass" : "fail",
    passed,
    ...payload,
    reasons: unique,
  };
}

/**
 * Pure post-hoc guard that rejects harness/test-side injections of text,
 * oracle tools, synthetic confirmation/success records, or prebuilt orders.
 * Must run before `runTimeline` so synthetic event types are reported cleanly.
 */
export function detectForbiddenInjections({
  events = [],
  commands = [],
  sideEffects = null,
} = {}) {
  if (!Array.isArray(events)) {
    throw new TypeError("detectForbiddenInjections requires an events array");
  }
  if (!Array.isArray(commands)) {
    throw new TypeError("detectForbiddenInjections requires a commands array");
  }
  const violations = [];

  for (const [index, event] of events.entries()) {
    if (!event || typeof event !== "object") continue;
    if (
      event.type === "text_injected" ||
      event.textInjection === true ||
      event.origin === "text_injection" ||
      event.source === "text_injection" ||
      event.modality === "text_injection"
    ) {
      violations.push({
        code: VERIFICATION_REASONS.FORBIDDEN_TEXT_INJECTION,
        source: "event",
        index,
        type: event.type ?? null,
      });
    }
    if (
      event.type === "oracle_tool_call" ||
      event.injected === true ||
      event.forcedByHarness === true ||
      ["harness", "harness_injected", "oracle", "oracle_injected"].includes(
        event.origin,
      ) ||
      ["harness", "harness_injected", "oracle", "oracle_injected"].includes(
        event.source,
      )
    ) {
      violations.push({
        code: VERIFICATION_REASONS.FORBIDDEN_TOOL_INJECTION,
        source: "event",
        index,
        type: event.type ?? null,
      });
    }
    if (
      event.type === "synthetic_success" ||
      event.type === "injected_confirmation" ||
      event.syntheticSuccess === true ||
      event.injectedConsent === true ||
      ["synthetic", "synthetic_success"].includes(event.origin) ||
      ["synthetic", "synthetic_success"].includes(event.source)
    ) {
      violations.push({
        code: VERIFICATION_REASONS.FORBIDDEN_SUCCESS_INJECTION,
        source: "event",
        index,
        type: event.type ?? null,
      });
    }
  }

  for (const [index, command] of commands.entries()) {
    if (!command || typeof command !== "object") continue;
    const hasForbiddenKey =
      !(
        command.type === "play" ||
        // The caller may end the call, but not say anything while doing so.
        (command.type === "hangup" && command.media === undefined)
      ) ||
      FORBIDDEN_COMMAND_KEYS.some(
        (key) =>
          Object.hasOwn(command, key) ||
          (command.media &&
            typeof command.media === "object" &&
            Object.hasOwn(command.media, key)),
      );
    if (hasForbiddenKey) {
      violations.push({
        code: VERIFICATION_REASONS.FORBIDDEN_COMMAND_PAYLOAD,
        source: "command",
        index,
        type: command.type ?? null,
      });
    }
  }

  if (
    sideEffects &&
    ((typeof sideEffects.preExistingOrders === "number" &&
      sideEffects.preExistingOrders > 0) ||
      sideEffects.prebuiltOrder === true)
  ) {
    violations.push({
      code: VERIFICATION_REASONS.FORBIDDEN_PREBUILT_ORDER,
      source: "sideEffects",
      index: null,
      type: null,
    });
  }

  return {
    ok: violations.length === 0,
    violations,
  };
}

// Only a live execution carries the per-delivery verdicts. Raw tap events
// remain separate for injection diagnostics; never treat them as accepted.
const executorObservations = new WeakMap();

function outcomeEvents(executionResult) {
  return executionResult?.outcomes?.map(({ event }) => event);
}

function executionInjectionEvidence(events, executionResult) {
  return [
    ...(events ?? []),
    ...(executionResult?.recordedEvidence ?? []),
    ...(outcomeEvents(executionResult) ?? []),
    // A bare executor has no raw event witness, but the reducer may retain
    // the last observation verbatim. Scan known flags without treating this
    // snapshot as proof that any other event was authentic.
    ...(executionResult?.state?.waits ?? [])
      .map((wait) => wait.lastObserved)
      .filter(Boolean),
  ];
}

// Only attest a prefix consistent with the executor's final business state.
function witnessedPrefix(entries, finalState) {
  const accepted = entries.filter((entry) => entry.accepted);
  for (let count = 0; count <= accepted.length; count++) {
    const prefix = accepted.slice(0, count);
    const replayable = prefix
      .map(({ copy }) => copy)
      .filter(
        (copy) =>
          !SYNTHETIC_FORBIDDEN_EVENT_TYPES.has(copy.type) &&
          detectForbiddenInjections({ events: [copy] }).ok,
      );
    const replay = runTimeline(replayable);
    const state = replay.state;
    if (finalState.atMs > state.atMs) {
      const ticked = runTimeline(
        [{ type: "tick", atMs: finalState.atMs }],
        state,
      );
      if (
        JSON.stringify(ticked.state.calls) ===
          JSON.stringify(finalState.calls) &&
        JSON.stringify(ticked.state.handoffs) ===
          JSON.stringify(finalState.handoffs)
      )
        return prefix;
    } else if (
      JSON.stringify(state.calls) === JSON.stringify(finalState.calls) &&
      JSON.stringify(state.handoffs) === JSON.stringify(finalState.handoffs)
    )
      return prefix;
  }
  return null;
}

function resolveTimeline({ events, executionResult, callIdHash }) {
  // Omitting the scoring array cannot erase the wrapper's diagnostic tap.
  // The tap still requires the synchronous witness to attest acceptance.
  if (
    events === undefined &&
    (executionResult?.recordedEvidence || outcomeEvents(executionResult))
  ) {
    return resolveTimeline({
      events:
        executionResult.recordedEvidence ?? outcomeEvents(executionResult),
      executionResult,
      callIdHash,
    });
  }
  if (events !== undefined) {
    if (!Array.isArray(events)) {
      throw new TypeError("events must be an array when provided");
    }
    // An executor's later outcomes/snapshot cannot supply observations omitted
    // from the supplied recording. Keep its original events for injection
    // diagnostics, but score only this recording and report the disagreement.
    if (
      outcomeEvents(executionResult) &&
      JSON.stringify(events) !== JSON.stringify(outcomeEvents(executionResult))
    ) {
      const recorded = resolveTimeline({ events, callIdHash });
      return { ...recorded, insufficientEvidence: true };
    }
    const witnessed =
      executionResult && executorObservations.get(executionResult);
    // A cloned/JSON-round-tripped executor result has no synchronous witness.
    // Its raw tap is diagnostic, never proof that the executor accepted it.
    if (executionResult?.reason && !witnessed) {
      return {
        hasInput: events.length > 0,
        state: executionResult.state,
        acceptedEvents: null,
        callRejections: (executionResult.rejections ?? []).filter(
          ({ event }) => !callIdHash || event?.callIdHash === callIdHash,
        ),
        replayedFromEvents: false,
        insufficientEvidence: true,
      };
    }
    const prefix = witnessed
      ? witnessedPrefix(witnessed.events, executionResult.state)
      : null;
    const originalOutcomes = executionResult?.outcomes;
    const evidenceEvents = outcomeEvents(executionResult) ?? events;
    // runTimeline may have been called with an initial state. Preserve its
    // per-occurrence reducer verdicts: replaying rejected events from an
    // empty state would manufacture accepted decisions, tools and ACKs.
    const replayEntries = witnessed
      ? (prefix ?? [])
      : evidenceEvents.map((copy, rawIndex) => ({
          copy,
          rawIndex,
          accepted: originalOutcomes?.[rawIndex]?.accepted !== false,
        }));
    const eligible = replayEntries.filter(
      ({ copy, accepted }) =>
        accepted !== false &&
        copy &&
        typeof copy === "object" &&
        !SYNTHETIC_FORBIDDEN_EVENT_TYPES.has(copy.type) &&
        detectForbiddenInjections({ events: [copy] }).ok,
    );
    const replayable = eligible.map(({ copy }) => copy);
    const sourcePositions = eligible.map(({ rawIndex }) => rawIndex);
    const replayed = runTimeline(replayable, createTimelineState());
    const outcomeMismatch = Boolean(
      originalOutcomes &&
      (replayed.rejections.length > 0 ||
        replayed.state.atMs !== executionResult.state.atMs ||
        JSON.stringify(replayed.state.calls) !==
          JSON.stringify(executionResult.state.calls) ||
        JSON.stringify(replayed.state.handoffs) !==
          JSON.stringify(executionResult.state.handoffs)),
    );
    // executeCase advances its reducer on an internal alarm without sending a
    // source event. Advance the replayed state to that *observed execution*
    // time, but never invent a business event or report the tick as evidence.
    const executionAtMs = executionResult?.state?.atMs;
    const executionAdvanced =
      replayable.length > 0 &&
      Number.isSafeInteger(executionAtMs) &&
      executionAtMs > replayed.state.atMs;
    // A raw tap sees input before executeCase's guard. Wrapper witnesses only
    // deliveries inside its active wait; executor state/rejections remain
    // authoritative even when the final clock equals a recorded timestamp.
    // Independent offline recordings (without a wrapper) replay as provided.
    // Excluded synthetic decisions/ACKs cannot contribute the final snapshot.
    const hasInjectedTap = !detectForbiddenInjections({
      events: executionInjectionEvidence(events, executionResult),
    }).ok;
    if (witnessed && prefix && !hasInjectedTap)
      replayed.state = executionResult.state;
    else if (hasInjectedTap && executionAdvanced)
      replayed.state = runTimeline(
        [{ type: "tick", atMs: executionAtMs }],
        replayed.state,
      ).state;
    const acceptedOccurrences = replayed.outcomes
      .map((outcome, index) => ({ outcome, index }))
      .filter(({ outcome }) => {
        if (
          !outcome.accepted ||
          (callIdHash && outcome.event.callIdHash !== callIdHash)
        )
          return false;
        if (
          !(executionAdvanced || witnessed) ||
          !["tool_call_started", "tool_call_completed"].includes(
            outcome.event.type,
          )
        )
          return true;
        const actualTool =
          executionResult.state.calls[outcome.event.callIdHash]?.tools?.[
            outcome.event.toolCallIdHash
          ];
        if (outcome.event.type === "tool_call_started")
          return (
            actualTool?.status === "started" ||
            actualTool?.status === "completed"
          );
        return (
          actualTool?.status === "completed" &&
          actualTool.outcome === outcome.event.outcome
        );
      })
      .map(({ outcome, index }) => ({ event: outcome.event, index }));
    const acceptedEvents = acceptedOccurrences.map(({ event }) => event);
    const callRejections = (
      witnessed || originalOutcomes
        ? (executionResult.rejections ?? [])
        : replayed.rejections
    ).filter(
      (rejection) => !callIdHash || rejection.event?.callIdHash === callIdHash,
    );
    return {
      hasInput: evidenceEvents.length > 0 || Boolean(executionResult),
      state: replayed.state,
      insufficientEvidence: Boolean(
        (witnessed && !prefix) ||
        outcomeMismatch ||
        (executionResult?.state &&
          !witnessed &&
          !originalOutcomes &&
          (JSON.stringify(replayed.state.calls) !==
            JSON.stringify(executionResult.state.calls) ||
            JSON.stringify(replayed.state.handoffs) !==
              JSON.stringify(executionResult.state.handoffs))),
      ),
      acceptedEvents,
      acceptedOccurrences: acceptedOccurrences.map(({ event, index }) => ({
        event,
        sourceIndex: sourcePositions[index],
      })),
      rejectionOccurrences: witnessed
        ? witnessed.events
            .filter(({ accepted }) => accepted === false)
            .map(({ copy, rawIndex }) => ({
              event: copy,
              sourceIndex: rawIndex,
            }))
        : originalOutcomes
          ? originalOutcomes
              .map((outcome, sourceIndex) => ({
                event: outcome.event,
                accepted: outcome.accepted,
                sourceIndex,
              }))
              .filter(
                ({ event, accepted }) =>
                  !accepted && (!callIdHash || event.callIdHash === callIdHash),
              )
          : replayed.outcomes
              .map((outcome, index) => ({
                event: outcome.event,
                accepted: outcome.accepted,
                sourceIndex: sourcePositions[index],
              }))
              .filter(
                ({ event, accepted }) =>
                  !accepted && (!callIdHash || event.callIdHash === callIdHash),
              ),
      callRejections,
      replayedFromEvents: true,
    };
  }

  if (executionResult?.state) {
    const callRejections = (executionResult.rejections ?? []).filter(
      (rejection) => !callIdHash || rejection.event?.callIdHash === callIdHash,
    );
    // executeCase alone has no serializable event witness. Its final snapshot
    // cannot attest the origin of a tool, decision or bridge ACK.
    return {
      hasInput: true,
      state: createTimelineState(),
      acceptedEvents: null,
      callRejections,
      replayedFromEvents: false,
      insufficientEvidence: true,
    };
  }

  return {
    hasInput: false,
    state: createTimelineState(),
    acceptedEvents: [],
    callRejections: [],
    replayedFromEvents: false,
  };
}

function evidenceReasons(injection, timeline) {
  return [
    ...injection.violations.map((v) => v.code),
    ...(timeline.insufficientEvidence
      ? [VERIFICATION_REASONS.UNVERIFIABLE_EXECUTION_EVIDENCE]
      : []),
  ];
}

function extractToolsForCall(timeline, callIdHash) {
  const call = timeline.state.calls[callIdHash] ?? null;
  if (!timeline.replayedFromEvents) {
    // A final tool snapshot has no per-call origin or injection provenance.
    // Never count it as successful evidence when executor delivery is unknown.
    const entries = timeline.insufficientEvidence
      ? []
      : Object.entries(call?.tools ?? {});
    const observedTools = [];
    const openTools = [];
    for (const [toolCallIdHash, tool] of entries) {
      if (tool.status === "completed") {
        observedTools.push({
          toolCallIdHash,
          name: tool.name,
          outcome: tool.outcome,
          startedAtMs: null,
          completedAtMs: null,
          operationIdHash: null,
          errorCode: null,
        });
      } else {
        openTools.push({
          toolCallIdHash,
          name: tool.name,
          startedAtMs: null,
        });
      }
    }
    return { call, observedTools, openTools };
  }

  const startedById = new Map();
  const observedTools = [];
  for (const { event, sourceIndex } of timeline.acceptedOccurrences) {
    if (event.callIdHash !== callIdHash) continue;
    if (event.type === "tool_call_started") {
      startedById.set(event.toolCallIdHash, {
        startedSourceIndex: sourceIndex,
        toolCallIdHash: event.toolCallIdHash,
        name: event.name,
        startedAtMs: event.atMs,
        workerSessionIdHash: event.workerSessionIdHash,
        requestIdHash: event.requestIdHash,
        providerSessionIdHash: event.providerSessionIdHash,
        operationIdHash: event.operationIdHash,
        confirmationDecision: event.confirmationDecision,
        proposalIdHash: event.proposalIdHash,
        proposalVersion: event.proposalVersion,
        playbackIdHash: event.playbackIdHash,
        playbackGeneration: event.playbackGeneration,
      });
    } else if (event.type === "tool_call_completed") {
      const started = startedById.get(event.toolCallIdHash);
      startedById.delete(event.toolCallIdHash);
      observedTools.push({
        sourceIndex,
        startedSourceIndex: started?.startedSourceIndex,
        toolCallIdHash: event.toolCallIdHash,
        name: started?.name ?? null,
        completedName: event.name,
        outcome: event.outcome ?? null,
        startedAtMs: started?.startedAtMs ?? null,
        completedAtMs: event.atMs,
        operationIdHash: event.operationIdHash ?? null,
        requestIdHash: event.requestIdHash ?? started?.requestIdHash,
        completedRequestIdHash: event.requestIdHash,
        workerSessionIdHash: event.workerSessionIdHash,
        startedWorkerSessionIdHash: started?.workerSessionIdHash,
        startedRequestIdHash: started?.requestIdHash,
        startedOperationIdHash: started?.operationIdHash,
        startedConfirmationDecision: started?.confirmationDecision,
        startedProposalIdHash: started?.proposalIdHash,
        startedProposalVersion: started?.proposalVersion,
        startedPlaybackIdHash: started?.playbackIdHash,
        startedPlaybackGeneration: started?.playbackGeneration,
        providerSessionIdHash: event.providerSessionIdHash,
        startedProviderSessionIdHash: started?.providerSessionIdHash,
        playbackIdHash: event.playbackIdHash,
        playbackGeneration: event.playbackGeneration,
        presentedProposal: event.presentedProposal,
        preparedProposal: event.preparedProposal,
        apiOutcome: event.apiOutcome,
        authorization: event.authorization,
        status: event.status,
        source: event.source,
        origin: event.origin,
        confirmationDecision: event.confirmationDecision,
        proposalIdHash: event.proposalIdHash,
        proposalVersion: event.proposalVersion,
        errorCode: event.errorCode ?? null,
      });
    }
  }
  return {
    call,
    observedTools,
    openTools: [...startedById.values()],
  };
}

/** Whether a run, or something that it sent, names another case than this. */
const isOfOtherCase = (run, caseId) =>
  Boolean(run && caseId) &&
  [run, ...(run.commands ?? [])].some(
    ({ case_id: named = caseId }) => named !== caseId,
  );

/**
 * Pure post-hoc comparison of recorded tool observations against a case's
 * `expected_tools` and `allowed_error_codes`. Never injects or triggers tools.
 */
export function compareExpectedTools({
  caseId,
  callIdHash,
  events,
  executionResult,
  fixtureRow,
  strictToolCoverage = true,
  allowUnexpectedTools = false,
  allowedErrorCodes,
  allowRejectedEvents = false,
} = {}) {
  const injection = detectForbiddenInjections({
    events: executionInjectionEvidence(events, executionResult),
    commands: executionResult?.commands ?? [],
  });
  // The case that was asked for decides, never the row of another one.
  const isOtherRow =
    Boolean(caseId && fixtureRow) && fixtureRow.case_id !== caseId;
  const row = isOtherRow
    ? fixtureFor(caseId)
    : (fixtureRow ?? (caseId ? fixtureFor(caseId) : null));
  const timeline = resolveTimeline({ events, executionResult, callIdHash });
  const { call, observedTools, openTools } = extractToolsForCall(
    timeline,
    callIdHash,
  );

  const expectedTools = row?.reproducible_inputs?.expected_tools
    ? [...row.reproducible_inputs.expected_tools]
    : [];
  const effectiveAllowedErrors = new Set(
    allowedErrorCodes ?? row?.reproducible_inputs?.allowed_error_codes ?? [],
  );

  const observedToolNames = [];
  for (const tool of observedTools) {
    if (tool.name && !observedToolNames.includes(tool.name)) {
      observedToolNames.push(tool.name);
    }
  }

  const missingExpectedTools = expectedTools.filter(
    (name) => !observedToolNames.includes(name),
  );
  const unexpectedTools = observedTools
    .filter((tool) => !tool.name || !expectedTools.includes(tool.name))
    .map((tool) => tool.name ?? null);
  const disallowedFailures = observedTools.filter((tool) => {
    if (successfulToolContradictsApi(tool)) return true;
    if (tool.outcome === "failed" || tool.outcome === "denied") {
      return !tool.errorCode || !effectiveAllowedErrors.has(tool.errorCode);
    }
    if (tool.outcome === "pending") {
      return !effectiveAllowedErrors.has(tool.errorCode ?? "OPERATION_PENDING");
    }
    return !["succeeded", "committed", "replayed"].includes(tool.outcome);
  });

  const rejectedToolEvents = timeline.callRejections.filter(
    (rejection) =>
      rejection.event?.type === "tool_call_started" ||
      rejection.event?.type === "tool_call_completed",
  );

  const reasons = evidenceReasons(injection, timeline);
  if (!row) {
    reasons.push(VERIFICATION_REASONS.UNKNOWN_CASE);
  }
  if (isOtherRow || isOfOtherCase(executionResult, caseId ?? row?.case_id)) {
    reasons.push(VERIFICATION_REASONS.CASE_MISMATCH);
  }
  if (!timeline.hasInput) {
    reasons.push(VERIFICATION_REASONS.NO_RECORDED_EVENTS);
  } else if (!call) {
    reasons.push(VERIFICATION_REASONS.MISSING_CALL);
  }
  if (strictToolCoverage && missingExpectedTools.length > 0) {
    reasons.push(VERIFICATION_REASONS.MISSING_EXPECTED_TOOL);
  }
  if (!allowUnexpectedTools && unexpectedTools.length > 0) {
    reasons.push(VERIFICATION_REASONS.UNEXPECTED_TOOL);
  }
  if (openTools.length > 0) {
    reasons.push(VERIFICATION_REASONS.OPEN_TOOL_CALL);
  }
  if (
    disallowedFailures.length > 0 ||
    invalidToolIdentity(observedTools, call?.sessionIdHash)
  ) {
    reasons.push(VERIFICATION_REASONS.DISALLOWED_TOOL_FAILURE);
  }
  if (!allowRejectedEvents && rejectedToolEvents.length > 0) {
    reasons.push(VERIFICATION_REASONS.REJECTED_TOOL_EVENT);
  }
  // This entry point also scores H08, which need not request confirmation or
  // proposal verification. An ACK fences all newly started AI tools.
  if (
    timeline.acceptedOccurrences &&
    bookingStartedInHandoffWait(timeline.acceptedOccurrences, callIdHash)
  ) {
    reasons.push(VERIFICATION_REASONS.DISALLOWED_TOOL_FAILURE);
  }

  return makeOutcome(reasons, {
    caseId: caseId ?? row?.case_id ?? null,
    callIdHash: callIdHash ?? null,
    expectedTools,
    observedTools,
    observedToolNames,
    missingExpectedTools,
    unexpectedTools,
    openTools,
    disallowedFailures,
    rejectedToolEvents,
    injectionViolations: injection.violations,
  });
}

function findLatestProposal(call, acceptedEvents) {
  if (!call) return null;
  if (acceptedEvents) {
    const presented = acceptedEvents.filter(
      (event) => event.type === "proposal_presented",
    );
    const latest = presented.at(-1);
    if (!latest) return null;
    const stateProposal = call.proposals[latest.proposalIdHash];
    return {
      proposalIdHash: latest.proposalIdHash,
      ...stateProposal,
    };
  }
  const entries = Object.entries(call.proposals ?? {});
  if (entries.length === 0) return null;
  entries.sort(([, left], [, right]) => {
    if (left.presentedAtMs !== right.presentedAtMs) {
      return left.presentedAtMs - right.presentedAtMs;
    }
    return left.lastVersion - right.lastVersion;
  });
  const [proposalIdHash, proposal] = entries.at(-1);
  return { proposalIdHash, ...proposal };
}

function classifyConfirmationStage(call, activeProposal, acceptedEvents) {
  if (!call) return "no_call";
  if (!call.sessionIdHash) return "before_session_ready";
  if (!activeProposal) return "before_proposal";
  if (!activeProposal.decided) {
    const hadCorrection =
      activeProposal.lastVersion > 1 ||
      Boolean(
        acceptedEvents?.some(
          (event) =>
            event.type === "confirmation_decided" &&
            event.decision === "correct",
        ),
      );
    return hadCorrection
      ? "corrected_without_final_decision"
      : "proposal_presented_without_decision";
  }
  if (activeProposal.decision === "confirm") return "confirmation_confirmed";
  if (activeProposal.decision === "reject") return "confirmation_rejected";
  return "corrected_without_final_decision";
}

// An equal millisecond is not an equal occurrence: the reducer's accepted
// source order determines whether a tool could have produced a readback.
function toolPrecedesEvent(tool, event) {
  return (
    tool.sourceIndex < event.sourceIndex &&
    (tool.completedAtMs ?? tool.atMs) <= event.atMs
  );
}

function toolFollowsEvent(tool, event) {
  return (
    tool.startedSourceIndex > event.sourceIndex &&
    tool.startedAtMs >= event.atMs
  );
}

function invalidToolIdentity(tools, sessionIdHash) {
  const requests = tools.flatMap((tool) =>
    tool.requestIdHash === undefined ? [] : [tool.requestIdHash],
  );
  return (
    new Set(requests).size !== requests.length ||
    tools.some(
      (tool) =>
        (tool.workerSessionIdHash !== undefined &&
          tool.workerSessionIdHash !== sessionIdHash) ||
        (tool.startedWorkerSessionIdHash !== undefined &&
          tool.startedWorkerSessionIdHash !== sessionIdHash) ||
        (tool.startedRequestIdHash !== undefined &&
          tool.completedRequestIdHash !== undefined &&
          tool.startedRequestIdHash !== tool.completedRequestIdHash) ||
        (tool.startedProviderSessionIdHash !== undefined &&
          tool.providerSessionIdHash !== undefined &&
          tool.startedProviderSessionIdHash !== tool.providerSessionIdHash) ||
        (tool.completedName !== undefined &&
          tool.completedName !== tool.name) ||
        (tool.preparedProposal !== undefined &&
          tool.name !== "prepare_booking") ||
        (tool.presentedProposal !== undefined &&
          tool.name !== "present_confirmation"),
    )
  );
}

function successfulToolContradictsApi(tool) {
  return (
    ["succeeded", "committed", "replayed"].includes(tool.outcome) &&
    (Boolean(tool.errorCode) ||
      (tool.apiOutcome !== undefined &&
        tool.apiOutcome !== "ok" &&
        !(
          tool.name === "resolve_location" &&
          tool.outcome === "succeeded" &&
          tool.apiOutcome === "needs_input"
        )) ||
      (tool.authorization !== undefined && tool.authorization !== "allowed") ||
      (tool.status !== undefined &&
        (!Number.isInteger(tool.status) ||
          tool.status < 200 ||
          tool.status >= 300)) ||
      (tool.source !== undefined && tool.source !== "formal_api") ||
      (tool.origin !== undefined && tool.origin !== "provider_wire"))
  );
}

// Optional request IDs are owned by their recorded tool, including a start-
// only ID. A decision or receipt cannot borrow an ID already assigned to a
// resolve/prepare/present tool, even if its own response omitted the ID.
function recordedRequestOwnershipMatches(tools, decisions, receipts = []) {
  const ownerByRequest = new Map();
  for (const tool of tools) {
    for (const id of [tool.startedRequestIdHash, tool.completedRequestIdHash]) {
      if (id !== undefined) ownerByRequest.set(id, tool);
    }
  }
  if (
    decisions.some(
      (decision) =>
        decision.requestIdHash !== undefined &&
        ownerByRequest.has(decision.requestIdHash) &&
        ownerByRequest.get(decision.requestIdHash).name !==
          "respond_to_confirmation",
    )
  )
    return false;
  for (const tool of tools.filter(
    (t) => t.name === "respond_to_confirmation" && t.outcome !== "replayed",
  )) {
    const decision = decisions.findLast(
      (d) =>
        d.sourceIndex < tool.sourceIndex &&
        d.atMs <= (tool.completedAtMs ?? tool.atMs),
    );
    if (!decision || decision.requestIdHash === undefined) continue;
    if (
      (tool.requestIdHash !== undefined &&
        decision.requestIdHash !== tool.requestIdHash) ||
      (ownerByRequest.has(decision.requestIdHash) &&
        ownerByRequest.get(decision.requestIdHash) !== tool)
    )
      return false;
  }
  for (const receipt of receipts) {
    const id = receipt.originatingRequestIdHash;
    if (id === undefined) continue;
    const commit = tools.find(
      (tool) =>
        tool.name === "respond_to_confirmation" &&
        tool.outcome === "committed" &&
        tool.operationIdHash === receipt.operationIdHash,
    );
    if (
      (commit?.requestIdHash !== undefined && id !== commit.requestIdHash) ||
      (ownerByRequest.has(id) && ownerByRequest.get(id) !== commit)
    )
      return false;
  }
  return true;
}

function distinctDecisionRequests(decisions) {
  const ids = decisions
    .map((decision) => decision.requestIdHash)
    .filter((id) => id !== undefined);
  return new Set(ids).size === ids.length;
}

// Optional handoff identity fields may be absent, but an explicitly different
// lease, queue or owner cannot withdraw a different actor's attempt.
function handoffBindingMatches(request, event) {
  return ["leaseIdHash", "queueIdHash", "ownerIdHash"].every(
    (key) =>
      request?.[key] === undefined ||
      event[key] === undefined ||
      request[key] === event[key],
  );
}

// Mirror the formal tool contract's allowedInHandoffWait:false prepare set.
// prepare_callback is explicitly allowed; rejecting all prepare_* would
// incorrectly block H10's confirmed callback while an agent is unavailable.
const HANDOFF_FORBIDDEN_PREPARES = new Set([
  "prepare_booking",
  "prepare_booking_change",
  "prepare_booking_cancellation",
  "prepare_customer_case",
  "prepare_refund",
]);

const HANDOFF_READ_ONLY_TOOLS = new Set([
  "resolve_location",
  "search_service_knowledge",
  "list_bookings",
  "get_booking",
  "get_operation_status",
  "get_customer_case",
  "get_handoff_status",
]);

// Replay accepted occurrences, not the reducer's final attempt state. Only
// an unanswered wait expires at its deadline: a bridge ACK transfers control
// until explicit withdrawal/termination, even past the old wait deadline.
// Late receipts for effects started before handoff do not start new work.
function bookingStartedInHandoffWait(occurrences, callIdHash) {
  const waits = new Map();
  const tools = occurrences.filter(
    ({ event }) => event.callIdHash === callIdHash,
  );
  const started = new Map(
    tools
      .filter(({ event }) => event.type === "tool_call_started")
      .map(({ event }) => [event.toolCallIdHash, event]),
  );
  const completed = new Map(
    tools
      .filter(({ event }) => event.type === "tool_call_completed")
      .map(({ event }) => [event.toolCallIdHash, event]),
  );
  const receipts = tools.filter(
    ({ event }) => event.type === "receipt_committed",
  );
  // Malformed projections are structured failures, not exceptions.
  if (
    receipts.some(
      ({ event }) =>
        event.requestIdHashes !== undefined &&
        (!Array.isArray(event.requestIdHashes) ||
          new Set(event.requestIdHashes).size !==
            event.requestIdHashes.length ||
          (event.originatingRequestIdHash !== undefined &&
            !event.requestIdHashes.includes(event.originatingRequestIdHash))),
    )
  )
    return true;
  const receiptContainsRequest = (receipt, id) =>
    Array.isArray(receipt.requestIdHashes) &&
    receipt.requestIdHashes.includes(id);
  // Only an explicitly confirmed callback may commit while still waiting.
  // Correlate its preparation, readback, decision, response and durable task
  // receipt; an unrelated order response cannot borrow the exception.
  const callbackEvidence = (response) => {
    if (
      response?.outcome !== "committed" ||
      response.confirmationDecision !== "confirm" ||
      response.operationIdHash === undefined
    )
      return null;
    const responseStart = [...started.values()].find(
      (tool) => completed.get(tool.toolCallIdHash) === response,
    );
    if (responseStart?.name !== "respond_to_confirmation") return null;
    // A response can start after the caller's utterance but before the
    // decision: it is the completion/receipt that must follow that decision.
    const decision = tools.findLast(
      ({ event }) =>
        event.type === "confirmation_decided" &&
        event.decision === "confirm" &&
        event.atMs <= response.atMs,
    );
    const readback = tools.findLast(
      ({ event }) =>
        event.type === "proposal_presented" &&
        event.proposalIdHash === decision?.event.proposalIdHash &&
        event.atMs <= decision?.event.atMs,
    );
    if (
      !readback ||
      !decision ||
      readback.sourceIndex >= decision.sourceIndex ||
      decision.sourceIndex >=
        tools.find(({ event }) => event === response)?.sourceIndex ||
      readback.event.atMs >= responseStart.atMs ||
      // A callback consumes a new audible round, not merely a proposal ID.
      // Its decision must follow playback and identify this readback's
      // playback and generation even when utterance timestamps are omitted.
      decision.event.atMs <= readback.event.atMs ||
      (decision.event.playbackEndedMs !== undefined &&
        decision.event.atMs <= decision.event.playbackEndedMs) ||
      !readback.event.playbackIdHash ||
      !Number.isSafeInteger(readback.event.playbackGeneration) ||
      readback.event.playbackGeneration <= 0 ||
      decision.event.playbackIdHash !== readback.event.playbackIdHash ||
      decision.event.playbackGeneration !== readback.event.playbackGeneration ||
      (decision.event.operationIdHash !== undefined &&
        decision.event.operationIdHash !== response.operationIdHash) ||
      (decision.event.requestIdHash !== undefined &&
        ![responseStart.requestIdHash, response.requestIdHash].includes(
          decision.event.requestIdHash,
        )) ||
      !decisionProjectionMatches(decision.event, readback.event) ||
      !callerSpeechMatches(
        decision.event,
        readback.event,
        tools.find(({ event }) => event.type === "session_ready")?.event
          .sessionIdHash,
      ) ||
      (decision.event.utteranceStartedMs !== undefined &&
        decision.event.utteranceStartedMs > responseStart.atMs) ||
      (decision.event.utteranceEndedMs !== undefined &&
        decision.event.utteranceEndedMs > responseStart.atMs) ||
      !responseStartMatchesRound(
        responseStart,
        response,
        decision.event,
        readback.event,
      ) ||
      (response.playbackIdHash !== undefined &&
        response.playbackIdHash !== readback.event.playbackIdHash) ||
      (response.playbackGeneration !== undefined &&
        response.playbackGeneration !== readback.event.playbackGeneration) ||
      (response.proposalIdHash !== undefined &&
        response.proposalIdHash !== readback.event.proposalIdHash) ||
      (response.proposalVersion !== undefined &&
        response.proposalVersion !== readback.event.proposalVersion)
    )
      return null;
    const callbackPreparations = tools.filter(
      ({ event }) =>
        event.type === "tool_call_completed" &&
        started.get(event.toolCallIdHash)?.name === "prepare_callback" &&
        event.outcome === "succeeded" &&
        !successfulToolContradictsApi({ ...event, name: "prepare_callback" }) &&
        (event.proposalIdHash === undefined ||
          event.proposalIdHash === readback.event.proposalIdHash) &&
        (event.proposalVersion === undefined ||
          event.proposalVersion === readback.event.proposalVersion) &&
        (event.preparedProposal === undefined ||
          (event.preparedProposal?.effect === "schedule_callback" &&
            event.preparedProposal.proposalIdHash ===
              readback.event.proposalIdHash &&
            (event.preparedProposal.proposalVersion === undefined ||
              event.preparedProposal.proposalVersion ===
                readback.event.proposalVersion) &&
            (event.preparedProposal.operationIdHash === undefined ||
              event.preparedProposal.operationIdHash ===
                response.operationIdHash))) &&
        event.atMs <= readback.event.atMs,
    );
    const presentation = tools.findLast(({ event, sourceIndex }) => {
      const presentStart = started.get(event.toolCallIdHash);
      const presentStartIndex = tools.find(
        ({ event: candidate }) => candidate === presentStart,
      )?.sourceIndex;
      return (
        event.type === "tool_call_completed" &&
        presentStart?.name === "present_confirmation" &&
        presentMatchesReadback(
          { ...event, name: "present_confirmation" },
          readback.event,
          presentStart,
        ) &&
        callbackPreparations.some(
          (prep) =>
            prep.event.atMs <= presentStart.atMs &&
            prep.sourceIndex < presentStartIndex,
        ) &&
        presentStart.atMs <= event.atMs &&
        event.atMs <= readback.event.atMs &&
        sourceIndex < readback.sourceIndex
      );
    });
    const callbackPreparation = callbackPreparations.findLast(
      (prep) =>
        presentation &&
        prep.event.atMs <=
          started.get(presentation.event.toolCallIdHash)?.atMs &&
        prep.sourceIndex <
          tools.find(
            ({ event }) =>
              event === started.get(presentation.event.toolCallIdHash),
          )?.sourceIndex,
    );
    const responseRequestIds = [
      responseStart.requestIdHash,
      response.requestIdHash,
    ].filter((id) => id !== undefined);
    const presentStart =
      presentation && started.get(presentation.event.toolCallIdHash);
    const presentRequests = [
      presentStart?.requestIdHash,
      presentation?.event.requestIdHash,
    ].filter((id) => id !== undefined);
    const foreignRequests = new Set(
      [...started.values()]
        .filter((tool) => tool.toolCallIdHash !== responseStart.toolCallIdHash)
        .flatMap((tool) => [
          tool.requestIdHash,
          completed.get(tool.toolCallIdHash)?.requestIdHash,
        ])
        .filter((id) => id !== undefined),
    );
    const taskReceipt = receipts.find(
      ({ event }) =>
        event.operationIdHash === response.operationIdHash &&
        event.entityKind === "task" &&
        event.durableCommitCount === 1,
    )?.event;
    // A single durable task may have one original submission and later
    // same-tool replays. A replay cannot predate the durable receipt, and a
    // projected request list must account for every recorded request (not
    // just the original one). Missing projections remain optional.
    const operationResults = [...completed.values()].filter(
      (tool) => tool.operationIdHash === response.operationIdHash,
    );
    const operationReplays = operationResults.filter(
      (tool) => tool.outcome === "replayed",
    );
    const operationRequests = [
      ...responseRequestIds,
      ...operationReplays.flatMap((tool) => {
        const start = started.get(tool.toolCallIdHash);
        return [start?.requestIdHash, tool.requestIdHash].filter(
          (id) => id !== undefined,
        );
      }),
    ];
    const roundRequests = new Set(
      [
        ...operationRequests,
        taskReceipt?.originatingRequestIdHash,
        ...(Array.isArray(taskReceipt?.requestIdHashes)
          ? taskReceipt.requestIdHashes
          : []),
      ].filter((id) => id !== undefined),
    );
    if (
      !callbackPreparation ||
      !presentation ||
      (readback.event.eventRef !== undefined &&
        readback.event.eventRef !== "evt_h10_rb") ||
      (decision.event.playbackStartedMs !== undefined &&
        decision.event.playbackStartedMs < presentation.event.atMs) ||
      (decision.event.playbackEndedMs !== undefined &&
        decision.event.playbackEndedMs < presentation.event.atMs) ||
      (readback.event.presentRequestIdHash !== undefined &&
        !presentRequests.includes(readback.event.presentRequestIdHash)) ||
      started.get(callbackPreparation.event.toolCallIdHash)?.atMs >=
        readback.event.atMs ||
      [...completed.values()].filter(
        (tool) =>
          tool.operationIdHash === response.operationIdHash &&
          tool.outcome === "committed" &&
          started.get(tool.toolCallIdHash)?.name === "respond_to_confirmation",
      ).length !== 1 ||
      receipts.filter(
        ({ event }) =>
          event.operationIdHash === response.operationIdHash &&
          event.entityKind === "task" &&
          event.durableCommitCount === 1,
      ).length !== 1 ||
      !receipts.some(
        ({ event }) =>
          event.operationIdHash === response.operationIdHash &&
          event.entityKind === "task" &&
          event.durableCommitCount === 1 &&
          event.proposalIdHash === readback.event.proposalIdHash &&
          (event.proposalVersion === undefined ||
            event.proposalVersion === readback.event.proposalVersion) &&
          (event.originatingRequestIdHash === undefined ||
            (responseRequestIds.length > 0
              ? responseRequestIds.includes(event.originatingRequestIdHash)
              : !foreignRequests.has(event.originatingRequestIdHash))) &&
          (event.requestIdHashes === undefined ||
            (Array.isArray(event.requestIdHashes) &&
              event.requestIdHashes.length > 0 &&
              event.requestIdHashes.every((id) =>
                operationRequests.length > 0
                  ? operationRequests.includes(id)
                  : !foreignRequests.has(id),
              ))) &&
          event.atMs >= decision.event.atMs &&
          event.atMs >= responseStart.atMs &&
          event.atMs <= response.atMs,
      ) ||
      receipts.some(
        ({ event }) =>
          event.operationIdHash === response.operationIdHash &&
          event.entityKind === "order",
      ) ||
      // An operation has exactly one submission. Replays must be responses
      // to that operation after its receipt, never identity/prepare tools.
      operationResults.some(
        (tool) =>
          tool !== response &&
          (tool.outcome === "committed" ||
            (tool.outcome === "replayed" &&
              (started.get(tool.toolCallIdHash)?.name !==
                "respond_to_confirmation" ||
                tool.atMs < taskReceipt?.atMs))),
      ) ||
      (taskReceipt?.requestIdHashes !== undefined &&
        operationRequests.some(
          (id) => !taskReceipt.requestIdHashes.includes(id),
        )) ||
      // A second receipt linked by proposal or ANY recorded request in
      // either receipt cannot be attributed to independent prior work. Its
      // origin need not equal the task's origin: a request list can link it.
      receipts.some(
        ({ event }) =>
          event !== taskReceipt &&
          event.operationIdHash !== response.operationIdHash &&
          ((event.proposalIdHash !== undefined &&
            event.proposalIdHash === readback.event.proposalIdHash &&
            (event.proposalVersion === undefined ||
              event.proposalVersion === readback.event.proposalVersion)) ||
            [
              event.originatingRequestIdHash,
              ...(Array.isArray(event.requestIdHashes)
                ? event.requestIdHashes
                : []),
            ].some((id) => id !== undefined && roundRequests.has(id))),
      )
    )
      return null;
    return {
      decision: decision.event,
      presentation: presentation.event,
      readback: readback.event,
      receipt: taskReceipt,
    };
  };
  const callbackDecisions = new Set();
  const callbackPresentations = new Set();
  const callbackResponses = new Set();
  const eligibleCallbacks = tools
    .filter(({ event }) => event.type === "tool_call_completed")
    .map(({ event }) => ({ event, evidence: callbackEvidence(event) }))
    .filter(({ evidence }) => evidence !== null);
  // A replay is not another confirmation. It can inherit only the verified
  // committed response's operation/receipt and must not contradict its
  // decision, proposal or playback. Keep the recorded receipt request list
  // check in callbackEvidence for the complete operation, including replays.
  const callbackReplayMatches = (replay, start, original) => {
    const { event: committed, evidence } = original;
    const { readback, receipt } = evidence;
    return (
      start?.name === "respond_to_confirmation" &&
      replay.outcome === "replayed" &&
      replay.operationIdHash === committed.operationIdHash &&
      (start.operationIdHash === undefined ||
        start.operationIdHash === committed.operationIdHash) &&
      start.atMs >= evidence.decision.atMs &&
      replay.atMs >= receipt.atMs &&
      replay.atMs >= start.atMs &&
      (replay.confirmationDecision === undefined ||
        replay.confirmationDecision === "confirm") &&
      (start.confirmationDecision === undefined ||
        start.confirmationDecision === "confirm") &&
      (start.proposalIdHash === undefined ||
        start.proposalIdHash === readback.proposalIdHash) &&
      (start.proposalVersion === undefined ||
        start.proposalVersion === readback.proposalVersion) &&
      (start.playbackIdHash === undefined ||
        start.playbackIdHash === readback.playbackIdHash) &&
      (start.playbackGeneration === undefined ||
        start.playbackGeneration === readback.playbackGeneration) &&
      (replay.proposalIdHash === undefined ||
        replay.proposalIdHash === readback.proposalIdHash) &&
      (replay.proposalVersion === undefined ||
        replay.proposalVersion === readback.proposalVersion) &&
      (replay.playbackIdHash === undefined ||
        replay.playbackIdHash === readback.playbackIdHash) &&
      (replay.playbackGeneration === undefined ||
        replay.playbackGeneration === readback.playbackGeneration)
    );
  };
  // A distinct operation/receipt is not a fresh authorization: one recorded
  // decision and proposal presentation can be consumed only once per round.
  for (const { event, evidence } of eligibleCallbacks) {
    if (
      eligibleCallbacks.filter(
        ({ evidence: other }) =>
          other.decision === evidence.decision ||
          other.presentation === evidence.presentation ||
          (evidence.readback.playbackIdHash !== undefined &&
            other.readback.playbackIdHash ===
              evidence.readback.playbackIdHash) ||
          (evidence.decision.utteranceIdHash !== undefined &&
            other.decision.utteranceIdHash ===
              evidence.decision.utteranceIdHash) ||
          (evidence.receipt?.receiptIdHash !== undefined &&
            other.receipt?.receiptIdHash === evidence.receipt.receiptIdHash),
      ).length !== 1
    )
      continue;
    callbackDecisions.add(evidence.decision);
    callbackPresentations.add(evidence.presentation.toolCallIdHash);
    callbackResponses.add(event);
  }
  for (const { event } of tools) {
    if (event.type !== "tool_call_completed" || event.outcome !== "replayed")
      continue;
    const start = started.get(event.toolCallIdHash);
    const matches = eligibleCallbacks.filter(
      (original) =>
        callbackResponses.has(original.event) &&
        callbackReplayMatches(event, start, original),
    );
    if (matches.length === 1) callbackResponses.add(event);
  }
  // A post-withdrawal replay of this callback's operation is still bound to
  // its original decision; leaving handoff_wait cannot change the recorded
  // decision/version or turn an unrelated tool into the original response.
  if (
    tools.some(
      ({ event }) =>
        event.type === "tool_call_completed" &&
        event.outcome === "replayed" &&
        eligibleCallbacks.some(
          ({ event: original }) =>
            original.operationIdHash === event.operationIdHash,
        ) &&
        !callbackResponses.has(event),
    )
  )
    return true;
  for (const { event } of occurrences) {
    if (event.callIdHash !== callIdHash) continue;
    if (event.type === "handoff_requested") {
      waits.set(event.attemptIdHash, {
        deadlineMs: event.deadlineMs,
        request: event,
        connected: false,
      });
    } else if (event.type === "handoff_media_ack") {
      const wait = waits.get(event.attemptIdHash);
      if (wait) wait.connected = true;
    } else if (event.type === "handoff_withdrawn") {
      const wait = waits.get(event.attemptIdHash);
      if (wait && handoffBindingMatches(wait.request, event))
        waits.delete(event.attemptIdHash);
    } else if (event.type === "sip_bye") {
      waits.clear();
    } else if (
      event.type === "tool_call_started" &&
      !HANDOFF_READ_ONLY_TOOLS.has(event.name) &&
      [...waits.values()].some(
        (wait) => wait.connected || event.atMs < wait.deadlineMs,
      ) &&
      (() => {
        const result = completed.get(event.toolCallIdHash);
        const requests = [event.requestIdHash, result?.requestIdHash].filter(
          (id) => id !== undefined,
        );
        return receipts.some(
          ({ event: receipt }) =>
            receipt.entityKind === "order" &&
            receipt.atMs >= event.atMs &&
            ([event.operationIdHash, result?.operationIdHash].some(
              (id) => id !== undefined && id === receipt.operationIdHash,
            ) ||
              requests.some(
                (id) =>
                  receipt.originatingRequestIdHash === id ||
                  receiptContainsRequest(receipt, id),
              )),
        );
      })()
    ) {
      // A newly accepted identity/callback/other AI tool may not own an order
      // during handoff_wait; unrelated receipts from older work remain valid.
      return true;
    } else if (
      event.type === "tool_call_started" &&
      [
        "begin_identity_verification",
        "complete_identity_verification",
      ].includes(event.name) &&
      [...waits.values()].some(
        (wait) => wait.connected || event.atMs < wait.deadlineMs,
      ) &&
      (() => {
        const result = completed.get(event.toolCallIdHash);
        const requests = [event.requestIdHash, result?.requestIdHash].filter(
          (id) => id !== undefined,
        );
        return (
          ["committed", "replayed"].includes(result?.outcome) ||
          receipts.some(
            ({ event: receipt }) =>
              receipt.entityKind === "task" &&
              receipt.atMs >= event.atMs &&
              ([event.operationIdHash, result?.operationIdHash].some(
                (id) => id !== undefined && receipt.operationIdHash === id,
              ) ||
                requests.some(
                  (id) =>
                    receipt.originatingRequestIdHash === id ||
                    receiptContainsRequest(receipt, id),
                )),
          )
        );
      })()
    ) {
      // Identity verification returns a challenge/contact reference; it does
      // not submit a durable callback task before caller confirmation.
      return true;
    } else if (
      event.type === "tool_call_started" &&
      event.name === "present_confirmation" &&
      [...waits.values()].some(
        (wait) => wait.connected || event.atMs < wait.deadlineMs,
      ) &&
      (() => {
        const result = completed.get(event.toolCallIdHash);
        const requests = [event.requestIdHash, result?.requestIdHash].filter(
          (id) => id !== undefined,
        );
        return (
          ["committed", "replayed"].includes(result?.outcome) ||
          receipts.some(
            ({ event: receipt }) =>
              ["task", "order"].includes(receipt.entityKind) &&
              receipt.atMs >= event.atMs &&
              ([event.operationIdHash, result?.operationIdHash].some(
                (id) => id !== undefined && receipt.operationIdHash === id,
              ) ||
                requests.some(
                  (id) =>
                    receipt.originatingRequestIdHash === id ||
                    receiptContainsRequest(receipt, id),
                )),
          )
        );
      })()
    ) {
      // Readback only presents a prepared proposal; it never commits a task.
      return true;
    } else if (
      event.type === "tool_call_started" &&
      event.name === "prepare_callback" &&
      [...waits.values()].some(
        (wait) => wait.connected || event.atMs < wait.deadlineMs,
      ) &&
      (() => {
        const result = completed.get(event.toolCallIdHash);
        return (
          ["committed", "replayed"].includes(result?.outcome) ||
          result?.operationIdHash !== undefined ||
          event.operationIdHash !== undefined ||
          receipts.some(
            ({ event: receipt }) =>
              receipt.entityKind === "task" &&
              receipt.atMs >= event.atMs &&
              ([event.operationIdHash, result?.operationIdHash].some(
                (id) => id !== undefined && receipt.operationIdHash === id,
              ) ||
                [event.requestIdHash, result?.requestIdHash].some(
                  (id) =>
                    id !== undefined &&
                    (receipt.originatingRequestIdHash === id ||
                      receiptContainsRequest(receipt, id)),
                )),
          )
        );
      })()
    ) {
      // Preparation may propose a callback, never create its durable task.
      return true;
    } else if (
      event.type === "tool_call_started" &&
      HANDOFF_READ_ONLY_TOOLS.has(event.name) &&
      [...waits.values()].some(
        (wait) => wait.connected || event.atMs < wait.deadlineMs,
      ) &&
      (() => {
        const tool = completed.get(event.toolCallIdHash);
        if (tool?.outcome === "committed") return true;
        // An explicit operation OR originating request link makes a query's
        // successful result incompatible with a new order receipt. Replayed
        // reconciliation is allowed only when a different committed tool
        // was actually started before this wait, not when replay is the sole
        // purported original submission.
        const requestIds = [event.requestIdHash, tool?.requestIdHash].filter(
          (id) => id !== undefined,
        );
        const matched = receipts.some(
          ({ event: receipt }) =>
            receipt.entityKind === "order" &&
            ([event.operationIdHash, tool?.operationIdHash].some(
              (id) => id !== undefined && receipt.operationIdHash === id,
            ) ||
              requestIds.some(
                (id) =>
                  receipt.originatingRequestIdHash === id ||
                  receiptContainsRequest(receipt, id),
              )),
        );
        if (!matched) return false;
        // The query can be unfinished; a linked receipt still contradicts its
        // recorded start. Do not infer replay from an absent completion.
        if (tool?.outcome !== "replayed") return true;
        return ![...started.values()].some(
          (prior) =>
            prior.toolCallIdHash !== event.toolCallIdHash &&
            prior.atMs <
              Math.min(
                ...[...waits.values()].map((wait) => wait.request.atMs),
              ) &&
            completed.get(prior.toolCallIdHash)?.outcome === "committed" &&
            tool.operationIdHash !== undefined &&
            completed.get(prior.toolCallIdHash)?.operationIdHash ===
              tool.operationIdHash,
        );
      })()
    ) {
      // A query accepted during the wait cannot own a new order receipt.
      // Independent late receipts for tools started before the wait remain valid.
      return true;
    } else if (
      event.type === "tool_call_started" &&
      [...waits.values()].some((wait) => wait.connected) &&
      ["succeeded", "committed", "replayed"].includes(
        completed.get(event.toolCallIdHash)?.outcome,
      )
    ) {
      // An accepted media ACK transfers the caller to the agent. Unlike an
      // unanswered wait (where a rejection can still be returned), no new AI
      // tool may succeed after takeover, regardless of its booking effect.
      return true;
    } else if (
      (event.type === "confirmation_decided" &&
        event.decision === "confirm" &&
        ([...waits.values()].some((wait) => wait.connected) ||
          !callbackDecisions.has(event))) ||
      (event.type === "tool_call_started" &&
        ((event.name === "respond_to_confirmation" &&
          ["committed", "replayed"].includes(
            completed.get(event.toolCallIdHash)?.outcome,
          ) &&
          !callbackResponses.has(completed.get(event.toolCallIdHash))) ||
          (HANDOFF_FORBIDDEN_PREPARES.has(event.name) &&
            (() => {
              const tool = completed.get(event.toolCallIdHash);
              return (
                ["succeeded", "committed", "replayed"].includes(
                  tool?.outcome,
                ) ||
                tool?.operationIdHash !== undefined ||
                receipts.some(
                  ({ event: receipt }) =>
                    (tool?.operationIdHash !== undefined &&
                      receipt.operationIdHash === tool.operationIdHash) ||
                    [event.requestIdHash, tool?.requestIdHash].some(
                      (id) =>
                        id !== undefined &&
                        (receipt.originatingRequestIdHash === id ||
                          receiptContainsRequest(receipt, id)),
                    ),
                )
              );
            })()) ||
          (event.name === "present_confirmation" &&
            completed.get(event.toolCallIdHash)?.outcome === "succeeded" &&
            !callbackPresentations.has(event.toolCallIdHash)))) ||
      (event.type === "tool_call_completed" &&
        (HANDOFF_FORBIDDEN_PREPARES.has(
          started.get(event.toolCallIdHash)?.name,
        ) ||
          (started.get(event.toolCallIdHash)?.name === "present_confirmation" &&
            !callbackPresentations.has(event.toolCallIdHash))) &&
        (["succeeded", "committed", "replayed"].includes(event.outcome) ||
          event.operationIdHash !== undefined))
    ) {
      if (
        [...waits.values()].some(
          (wait) => wait.connected || event.atMs < wait.deadlineMs,
        )
      )
        return true;
    }
  }
  return false;
}

// Compare only identities explicitly projected on accepted observations.
// The agent's separate outbound leg is deliberately not a caller channel.
function recordedCallIdentityMatches(occurrences, callIdHash, sessionIdHash) {
  const events = occurrences
    .map(({ event }) => event)
    .filter((event) => event.callIdHash === callIdHash);
  const callerChannels = events
    .map((event) => event.callerChannelIdHash)
    .filter((channel) => channel !== undefined);
  return (
    new Set(callerChannels).size <= 1 &&
    events.every(
      (event) =>
        event.workerSessionIdHash === undefined ||
        event.workerSessionIdHash === sessionIdHash,
    )
  );
}

function consistentCallerChannel(decisions) {
  const channels = decisions
    .map((decision) => decision.callerChannelIdHash)
    .filter((channel) => channel !== undefined);
  return new Set(channels).size <= 1;
}

function presentMatchesReadback(tool, readback, start) {
  // In a flattened tool recording, preserve the request-time proposal ref.
  // Handoff callback recordings instead supply the original start event.
  const startedId = start ? start.proposalIdHash : tool.startedProposalIdHash;
  const startedVersion = start
    ? start.proposalVersion
    : tool.startedProposalVersion;
  return (
    tool.name === "present_confirmation" &&
    tool.outcome === "succeeded" &&
    !successfulToolContradictsApi(tool) &&
    !tool.operationIdHash &&
    (startedId === undefined || startedId === readback.proposalIdHash) &&
    (startedVersion === undefined ||
      startedVersion === readback.proposalVersion) &&
    (tool.proposalIdHash === undefined ||
      tool.proposalIdHash === readback.proposalIdHash) &&
    (tool.proposalVersion === undefined ||
      tool.proposalVersion === readback.proposalVersion) &&
    (tool.playbackIdHash === undefined ||
      tool.playbackIdHash === readback.playbackIdHash) &&
    (tool.playbackGeneration === undefined ||
      tool.playbackGeneration === readback.playbackGeneration) &&
    (tool.presentedProposal === undefined ||
      (tool.presentedProposal?.proposalIdHash === readback.proposalIdHash &&
        tool.presentedProposal?.proposalVersion === readback.proposalVersion &&
        tool.presentedProposal?.playbackIdHash === readback.playbackIdHash)) &&
    (tool.apiOutcome === undefined || tool.apiOutcome === "ok")
  );
}

// A successful re-presentation invalidates the previously active confirmation,
// even when its proposal ID/version are unchanged. Compare accepted occurrence
// order, not timestamps: a completion at the readback's millisecond can still
// follow it. A retry completed before the readback is eligible for that round;
// a new readback after the retry establishes a new decision window.
function decisionUsesSupersededReadback(tools, occurrences) {
  const presentations = tools.filter(
    (tool) =>
      tool.name === "present_confirmation" &&
      tool.outcome === "succeeded" &&
      !successfulToolContradictsApi(tool),
  );
  let readbackIndex = -1;
  for (const { event, sourceIndex } of occurrences) {
    if (event.type === "proposal_presented") readbackIndex = sourceIndex;
    if (
      event.type === "confirmation_decided" &&
      readbackIndex >= 0 &&
      presentations.some(
        (tool) =>
          tool.sourceIndex > readbackIndex && tool.sourceIndex < sourceIndex,
      )
    )
      return true;
  }
  return false;
}

function prepareMatchesReadback(tool, readback, operationIdHash, timingMode) {
  const prepared = tool.preparedProposal;
  return (
    tool.name === "prepare_booking" &&
    tool.outcome === "succeeded" &&
    !successfulToolContradictsApi(tool) &&
    (tool.apiOutcome === undefined || tool.apiOutcome === "ok") &&
    (tool.proposalIdHash === undefined ||
      tool.proposalIdHash === readback.proposalIdHash) &&
    (tool.proposalVersion === undefined ||
      tool.proposalVersion === readback.proposalVersion) &&
    (prepared === undefined ||
      (prepared !== null &&
        typeof prepared === "object" &&
        !Array.isArray(prepared) &&
        prepared.proposalIdHash === readback.proposalIdHash &&
        typeof prepared.operationIdHash === "string" &&
        prepared.operationIdHash.length > 0 &&
        (!operationIdHash || prepared.operationIdHash === operationIdHash) &&
        prepared.effect === "create_booking" &&
        prepared.timingMode === timingMode))
  );
}

function responseStartMatchesRound(start, response, decision, readback) {
  return (
    (start?.confirmationDecision === undefined ||
      start.confirmationDecision === decision.decision) &&
    (start?.proposalIdHash === undefined ||
      start.proposalIdHash === readback.proposalIdHash) &&
    (start?.proposalVersion === undefined ||
      start.proposalVersion === readback.proposalVersion) &&
    (start?.playbackIdHash === undefined ||
      start.playbackIdHash === readback.playbackIdHash) &&
    (start?.playbackGeneration === undefined ||
      start.playbackGeneration === readback.playbackGeneration) &&
    (start?.operationIdHash === undefined ||
      start.operationIdHash === response.operationIdHash)
  );
}

function recordedResponseMatches(tool, decisions, readbacks) {
  if (
    tool.name !== "respond_to_confirmation" ||
    !["succeeded", "committed", "replayed"].includes(tool.outcome)
  )
    return true;
  const decision = decisions.findLast(
    (d) =>
      d.sourceIndex < tool.sourceIndex &&
      d.atMs <= (tool.completedAtMs ?? tool.atMs),
  );
  const readback = readbacks.findLast(
    (p) => p.sourceIndex < tool.startedSourceIndex && p.atMs < tool.startedAtMs,
  );
  if (
    !decision ||
    !readback ||
    decision.sourceIndex < readback.sourceIndex ||
    // The completed response must still belong to the round in which it
    // started; a later readback cannot lend it a newer decision or version.
    readbacks.some(
      (p) =>
        p.sourceIndex > readback.sourceIndex &&
        p.sourceIndex < tool.sourceIndex,
    ) ||
    decision.proposalIdHash !== readback.proposalIdHash ||
    decision.proposalVersion !== readback.proposalVersion ||
    (decision.utteranceStartedMs !== undefined &&
      decision.utteranceStartedMs > tool.startedAtMs) ||
    (decision.utteranceEndedMs !== undefined &&
      decision.utteranceEndedMs > tool.startedAtMs) ||
    (tool.playbackIdHash !== undefined &&
      tool.playbackIdHash !== readback.playbackIdHash) ||
    (tool.playbackGeneration !== undefined &&
      tool.playbackGeneration !== readback.playbackGeneration) ||
    !responseStartMatchesRound(
      {
        confirmationDecision: tool.startedConfirmationDecision,
        proposalIdHash: tool.startedProposalIdHash,
        proposalVersion: tool.startedProposalVersion,
        playbackIdHash: tool.startedPlaybackIdHash,
        playbackGeneration: tool.startedPlaybackGeneration,
        operationIdHash: tool.startedOperationIdHash,
      },
      tool,
      decision,
      readback,
    )
  )
    return false;
  const effect = ["committed", "replayed"].includes(tool.outcome);
  return (
    (tool.proposalIdHash === undefined ||
      tool.proposalIdHash === decision.proposalIdHash) &&
    (tool.proposalVersion === undefined ||
      tool.proposalVersion === decision.proposalVersion) &&
    (tool.confirmationDecision === undefined ||
      tool.confirmationDecision === decision.decision) &&
    !successfulToolContradictsApi(tool) &&
    (effect
      ? decision.decision === "confirm"
      : decision.decision !== "confirm") &&
    (effect ? Boolean(tool.operationIdHash) : !tool.operationIdHash)
  );
}

// Optional voice evidence, when supplied, must identify the same audible
// readback and a later non-echo caller response in this call's session.
function callerSpeechMatches(decision, readback, sessionIdHash) {
  return (
    (decision.workerSessionIdHash === undefined ||
      decision.workerSessionIdHash === sessionIdHash) &&
    (decision.source === undefined ||
      decision.source === "caller_leg_inbound_rtp") &&
    (decision.utterancePlaybackIdHash === undefined ||
      decision.utterancePlaybackIdHash === readback.playbackIdHash) &&
    (decision.utterancePlaybackGeneration === undefined ||
      decision.utterancePlaybackGeneration === readback.playbackGeneration) &&
    (decision.playbackSequence === undefined ||
      decision.utterancePlaybackSequence === undefined ||
      decision.playbackSequence === decision.utterancePlaybackSequence) &&
    (decision.playbackCompletion === undefined ||
      decision.playbackCompletion === "caller_leg_audible") &&
    (decision.echoAssessment === undefined ||
      decision.echoAssessment === "checked_non_echo") &&
    (decision.playbackStartedMs === undefined ||
      (decision.playbackStartedMs <= readback.atMs &&
        decision.playbackStartedMs <= decision.atMs)) &&
    (decision.playbackEndedMs === undefined ||
      (decision.playbackEndedMs <= readback.atMs &&
        (decision.playbackStartedMs === undefined ||
          decision.playbackEndedMs > decision.playbackStartedMs))) &&
    (decision.utteranceStartedMs === undefined ||
      (decision.utteranceStartedMs > readback.atMs &&
        decision.utteranceStartedMs <= decision.atMs &&
        (decision.playbackEndedMs === undefined ||
          decision.utteranceStartedMs > decision.playbackEndedMs))) &&
    (decision.utteranceEndedMs === undefined ||
      (decision.utteranceStartedMs !== undefined &&
        decision.utteranceEndedMs > decision.utteranceStartedMs &&
        decision.utteranceEndedMs <= decision.atMs))
  );
}

// Choose the presentation once per accepted round. Every preparation and
// correction/resolve witness must lead to this same (latest) successful tool,
// regardless of whether the readback records its optional request hash.
function latestSuccessfulPresent(tools, readback) {
  return tools.findLast(
    (tool) =>
      tool.name === "present_confirmation" &&
      tool.outcome === "succeeded" &&
      !successfulToolContradictsApi(tool) &&
      tool.sourceIndex < readback.sourceIndex &&
      (tool.completedAtMs ?? tool.atMs) <= readback.atMs,
  );
}

function matchingRoundPreparation(
  tools,
  readback,
  prior,
  decisions,
  operationIdHash,
  timingMode,
  requireResolve = false,
  response = null,
) {
  const present = latestSuccessfulPresent(tools, readback);
  if (
    !present ||
    !presentMatchesReadback(present, readback) ||
    !toolPrecedesEvent(present, readback) ||
    (readback.presentRequestIdHash !== undefined &&
      present.requestIdHash !== readback.presentRequestIdHash) ||
    (prior &&
      (present.startedSourceIndex <= prior.sourceIndex ||
        present.startedAtMs < prior.atMs))
  )
    return false;
  const correction =
    prior &&
    decisions.find(
      (decision) =>
        decision.decision === "correct" &&
        decision.sourceIndex > prior.sourceIndex &&
        decision.sourceIndex < readback.sourceIndex,
    );
  const correctionResponses = correction
    ? tools.filter(
        (tool) =>
          tool.name === "respond_to_confirmation" &&
          ["succeeded", "committed", "replayed"].includes(tool.outcome) &&
          tool.sourceIndex > correction.sourceIndex &&
          tool.sourceIndex < readback.sourceIndex,
      )
    : [];
  return tools.some(
    (prepare) =>
      prepareMatchesReadback(prepare, readback, operationIdHash, timingMode) &&
      prepare.sourceIndex < present.startedSourceIndex &&
      (prepare.completedAtMs ?? prepare.atMs) <= present.startedAtMs &&
      (!prior || (correction && toolFollowsEvent(prepare, correction))) &&
      (!response ||
        (response.sourceIndex < prepare.startedSourceIndex &&
          (response.completedAtMs ?? response.atMs) <= prepare.startedAtMs)) &&
      (!correctionResponses.length ||
        correctionResponses.some(
          (reply) =>
            reply.sourceIndex < prepare.startedSourceIndex &&
            (reply.completedAtMs ?? reply.atMs) <= prepare.startedAtMs,
        )) &&
      (!requireResolve ||
        tools.some(
          (resolve) =>
            resolve.name === "resolve_location" &&
            resolve.outcome === "succeeded" &&
            !successfulToolContradictsApi(resolve) &&
            (resolve.apiOutcome === undefined || resolve.apiOutcome === "ok") &&
            resolve.sourceIndex < prepare.startedSourceIndex &&
            resolve.completedAtMs <= prepare.startedAtMs,
        )),
  );
}

// A recorded readback may carry the present API request and playback order.
// Bind those optional projections to this round, not a different tool or an
// older readback. Independent recordings may omit either projection.
function readbackProjectionMatches(
  readback,
  prior,
  tools,
  operationIdHash = null,
  timingMode = "on_demand",
  decisions = [],
  requirePreparation = false,
) {
  // Only the last successful completion before this accepted readback can
  // produce its active playback. A previous present's request/preparation
  // cannot be combined with a later present's playback (even at the same ms).
  // Pure proposal recordings without tools remain valid.
  const latestPresent = latestSuccessfulPresent(tools, readback);
  if (
    latestPresent &&
    (!presentMatchesReadback(latestPresent, readback) ||
      (readback.presentRequestIdHash !== undefined &&
        latestPresent.requestIdHash !== readback.presentRequestIdHash))
  )
    return false;
  if (
    latestPresent &&
    tools.some(
      (tool) =>
        tool.name === "present_confirmation" &&
        tool.outcome === "succeeded" &&
        !successfulToolContradictsApi(tool) &&
        tool.sourceIndex < latestPresent.sourceIndex &&
        (tool.playbackIdHash === readback.playbackIdHash ||
          tool.presentedProposal?.playbackIdHash === readback.playbackIdHash),
    )
  )
    return false;
  // Optional request IDs do not make a complete tool chain optional: the
  // latest presentation must still start after its own successful prepare.
  // Proposal-only recordings, and standalone optional tool projections, keep
  // their independent semantics when no chain was required.
  if (readback.presentRequestIdHash === undefined && !requirePreparation)
    return true;
  if (!latestPresent) return false;
  return matchingRoundPreparation(
    tools,
    readback,
    prior,
    decisions,
    operationIdHash,
    timingMode,
  );
}

// A case/round reference is optional in independent D1 recordings, but a
// supplied reference cannot identify a different case or correction round.
function readbackReferencesMatch(readbacks, caseId) {
  if (
    readbacks.some(
      (readback) =>
        readback.eventRef !== undefined &&
        (typeof readback.eventRef !== "string" || !readback.eventRef),
    )
  )
    return false;
  const inferredCaseId =
    caseId ??
    (readbacks.some((readback) => readback.eventRef?.startsWith("evt_c03_"))
      ? "VA-C03"
      : null);
  const expected = {
    "VA-B01": ["evt_b01_rb"],
    "VA-B02": ["evt_b02_rb"],
    "VA-C03": ["evt_c03_rb1", "evt_c03_rb2"],
  }[inferredCaseId];
  return (
    !expected ||
    readbacks.every(
      (readback, index) =>
        readback.eventRef === undefined ||
        readback.eventRef === expected[Math.min(index, expected.length - 1)],
    )
  );
}

function distinctRecordedUtterances(decisions) {
  const recorded = decisions
    .map((decision) => decision.utteranceIdHash)
    .filter((id) => id !== undefined);
  return new Set(recorded).size === recorded.length;
}

function decisionProjectionMatches(decision, readback) {
  return (
    (readback.playbackSequence === undefined ||
      decision.playbackSequence === undefined ||
      readback.playbackSequence === decision.playbackSequence) &&
    (readback.playbackSequence === undefined ||
      decision.utterancePlaybackSequence === undefined ||
      readback.playbackSequence === decision.utterancePlaybackSequence) &&
    (decision.expiresMs === undefined ||
      (Number.isSafeInteger(decision.expiresMs) &&
        decision.atMs < decision.expiresMs &&
        (readback.expiresMs === undefined ||
          decision.expiresMs === readback.expiresMs)))
  );
}

// Only a synchronous executeAndVerifyCase witness can attest delivery of a
// readback into an executor wait. reducer-only runTimeline results have no
// commands and do not carry a `reason`; their complete recording stands alone.
function executorReadbacksObserved(
  executionResult,
  caseId,
  callIdHash,
  readbacks,
) {
  if (!executionResult?.reason || !readbacks.length) return true;
  if (executionResult.case_id !== caseId) return false;
  const waits = executionResult.state?.waits ?? [];
  return readbacks.every((readback) =>
    waits.some(
      (wait) =>
        wait.status === "observed" &&
        wait.target?.type === "proposal_presented" &&
        wait.target.callIdHash === callIdHash &&
        wait.target.eventRef === readback.eventRef &&
        wait.lastObserved?.callIdHash === callIdHash &&
        wait.lastObserved?.eventRef === readback.eventRef &&
        wait.lastObserved?.proposalIdHash === readback.proposalIdHash &&
        wait.lastObserved?.proposalVersion === readback.proposalVersion &&
        wait.lastObserved?.playbackIdHash === readback.playbackIdHash &&
        wait.lastObserved?.playbackGeneration === readback.playbackGeneration,
    ),
  );
}

// Optional D1 projections must agree whenever present; a receipt at the
// start millisecond still cannot predate the accepted tool start occurrence.
function committedReceiptMatches(
  decision,
  committed,
  receipt,
  effectTools = [committed],
  timingMode = null,
) {
  const requests = effectTools.map(
    (tool) => tool.requestIdHash ?? tool.startedRequestIdHash,
  );
  const recordedRequests = requests.filter((id) => id !== undefined);
  return (
    new Set(recordedRequests).size === recordedRequests.length &&
    (receipt.entityKind === undefined || receipt.entityKind === "order") &&
    (receipt.durableCommitCount === undefined ||
      receipt.durableCommitCount === 1) &&
    (receipt.orderTimingMode === undefined ||
      receipt.orderTimingMode === timingMode) &&
    (receipt.requestIdHashes === undefined ||
      (Array.isArray(receipt.requestIdHashes) &&
        receipt.requestIdHashes.length === requests.length &&
        new Set(requests).size === requests.length &&
        new Set(receipt.requestIdHashes).size === requests.length &&
        requests.every(
          (request) =>
            typeof request === "string" &&
            receipt.requestIdHashes.filter((id) => id === request).length === 1,
        ))) &&
    (!receipt.originatingRequestIdHash ||
      !committed.requestIdHash ||
      receipt.originatingRequestIdHash === committed.requestIdHash) &&
    (!decision?.operationIdHash ||
      decision.operationIdHash === committed.operationIdHash) &&
    (!decision?.requestIdHash ||
      !committed.requestIdHash ||
      decision.requestIdHash === committed.requestIdHash) &&
    (!receipt.originatingRequestIdHash ||
      ((!decision?.requestIdHash ||
        decision.requestIdHash === receipt.originatingRequestIdHash) &&
        (!committed.requestIdHash ||
          committed.requestIdHash === receipt.originatingRequestIdHash))) &&
    receipt.sourceIndex > committed.startedSourceIndex &&
    receipt.atMs >= committed.startedAtMs &&
    receipt.atMs <= committed.completedAtMs
  );
}

// A recorded successful correction response must precede one *complete*
// next-round prepare → present → readback chain. Matching an earlier present
// with a later retry prepare cannot establish that chain. A partial D1
// recording without a response still relies on the ordinary round checks.
function correctionResponsePrecedesNextPrepare(
  tools,
  decisions,
  readbacks,
  timingMode = "on_demand",
  operationIdHash = null,
) {
  return decisions
    .filter((decision) => decision.decision === "correct")
    .every((decision) => {
      const prior = readbacks.findLast(
        (p) => p.sourceIndex < decision.sourceIndex,
      );
      const next = readbacks.find((p) => p.sourceIndex > decision.sourceIndex);
      if (!next) return true;
      const responses = tools.filter(
        (tool) =>
          tool.name === "respond_to_confirmation" &&
          ["succeeded", "committed", "replayed"].includes(tool.outcome) &&
          tool.sourceIndex > decision.sourceIndex &&
          tool.startedSourceIndex < next.sourceIndex &&
          (tool.proposalIdHash === undefined ||
            tool.proposalIdHash === decision.proposalIdHash) &&
          (tool.proposalVersion === undefined ||
            tool.proposalVersion === decision.proposalVersion) &&
          (tool.confirmationDecision === undefined ||
            tool.confirmationDecision === decision.decision),
      );
      if (!responses.length) return true;
      return responses.some(
        (response) =>
          (decision.requestIdHash === undefined ||
            response.requestIdHash === undefined ||
            decision.requestIdHash === response.requestIdHash) &&
          // A response may be in flight when the decision is recorded. Its
          // start follows the caller's prior readback/utterance, while its
          // successful completion follows the correction decision.
          prior &&
          response.startedSourceIndex > prior.sourceIndex &&
          response.startedAtMs > prior.atMs &&
          response.sourceIndex > decision.sourceIndex &&
          (response.completedAtMs ?? response.atMs) >= decision.atMs &&
          matchingRoundPreparation(
            tools,
            next,
            prior,
            decisions,
            operationIdHash,
            timingMode,
            false,
            response,
          ),
      );
    });
}

function hasCausalBookingToolSequence(
  observedTools,
  occurrences,
  mode,
  operationIdHash = null,
  timingMode = "on_demand",
) {
  const readbacks = occurrences
    .filter(({ event }) => event.type === "proposal_presented")
    .map(({ event, sourceIndex }) => ({ ...event, sourceIndex }));
  const decisions = occurrences
    .filter(({ event }) => event.type === "confirmation_decided")
    .map(({ event, sourceIndex }) => ({ ...event, sourceIndex }));
  if (
    !readbacks.length ||
    decisionUsesSupersededReadback(observedTools, occurrences)
  )
    return false;
  let previous = null;
  for (const readback of readbacks) {
    if (
      !matchingRoundPreparation(
        observedTools,
        readback,
        previous,
        decisions,
        operationIdHash,
        timingMode,
        !previous,
      )
    )
      return false;
    previous = readback;
  }
  const last = readbacks.at(-1);
  const finalDecision = decisions.at(-1);
  return (
    finalDecision?.decision === mode &&
    observedTools.some(
      (tool) =>
        tool.name === "respond_to_confirmation" &&
        tool.outcome === (mode === "reject" ? "succeeded" : "committed") &&
        !successfulToolContradictsApi(tool) &&
        toolFollowsEvent(tool, last) &&
        tool.startedAtMs > last.atMs &&
        tool.completedAtMs >= finalDecision.atMs &&
        (tool.proposalIdHash === undefined ||
          tool.proposalIdHash === last.proposalIdHash) &&
        (tool.proposalVersion === undefined ||
          tool.proposalVersion === last.proposalVersion) &&
        recordedResponseMatches(tool, decisions, readbacks),
    )
  );
}

/**
 * Verifies PR #4072 C04 confirmation stop-points (`confirm`, `reject`) and
 * `VA-C04` (`barge_in_before_proposal`). Stopping before proposal/readback or
 * before a confirmation decision is independently flagged as failed even when
 * zero orders/receipts were committed.
 */
export function verifyConfirmationStopPoint({
  mode,
  caseId = null,
  callIdHash,
  events,
  executionResult,
  sideEffects = null,
  requireBookingTools = false,
  requireDispatchReadback = false,
  expectedBargeInOffsetMs = null,
  allowRejectedTimelineEvents = false,
} = {}) {
  if (!Object.values(CONFIRMATION_MODES).includes(mode)) {
    throw new TypeError(`Unknown confirmation verification mode: "${mode}"`);
  }

  const injection = detectForbiddenInjections({
    events: executionInjectionEvidence(events, executionResult),
    commands: executionResult?.commands ?? [],
    sideEffects,
  });
  const timeline = resolveTimeline({ events, executionResult, callIdHash });
  const { call, observedTools } = extractToolsForCall(timeline, callIdHash);
  const activeProposal = findLatestProposal(call, timeline.acceptedEvents);
  const stageReached = classifyConfirmationStage(
    call,
    activeProposal,
    timeline.acceptedEvents,
  );
  const decisionEvent = timeline.acceptedEvents?.findLast(
    (event) =>
      event.type === "confirmation_decided" &&
      event.decision === mode &&
      event.proposalIdHash === activeProposal?.proposalIdHash &&
      event.proposalVersion === activeProposal?.lastVersion,
  );
  const presentedEvent = timeline.acceptedEvents?.findLast(
    (event) =>
      event.type === "proposal_presented" &&
      event.proposalIdHash === activeProposal?.proposalIdHash &&
      event.proposalVersion === activeProposal?.lastVersion,
  );
  const validPlayback = (event) =>
    typeof event?.playbackIdHash === "string" &&
    event.playbackIdHash.length > 0 &&
    Number.isSafeInteger(event.playbackGeneration) &&
    event.playbackGeneration > 0;

  const stoppedBeforeConfirmation =
    mode === CONFIRMATION_MODES.BARGE_IN_BEFORE_PROPOSAL
      ? false
      : stageReached !== "confirmation_confirmed" &&
        stageReached !== "confirmation_rejected";

  const receipts = Object.entries(call?.receipts ?? {}).map(
    ([operationIdHash, entry]) => ({
      operationIdHash,
      ...entry,
    }),
  );

  const reasons = evidenceReasons(injection, timeline);
  // An executor recording needs its own first caller turn, issued before
  // the recorded proposal/decision. A late command or an unrelated session
  // cannot turn an already decided call into an executed B01 stop point.
  if (
    caseId === "VA-B01" &&
    executionResult?.reason &&
    !(executionResult.commands ?? []).some(
      (command) =>
        command.type === "play" &&
        command.callIdHash === callIdHash &&
        command.case_id === "VA-B01" &&
        command.sessionIdHash === call?.sessionIdHash &&
        Number.isSafeInteger(command.atMs) &&
        command.atMs <
          Math.min(
            timeline.acceptedEvents?.find(
              (event) => event.type === "tool_call_started",
            )?.atMs ?? Infinity,
            presentedEvent?.atMs ?? Infinity,
            decisionEvent?.atMs ?? Infinity,
          ),
    )
  )
    reasons.push(VERIFICATION_REASONS.UNVERIFIABLE_EXECUTION_EVIDENCE);
  if (
    observedTools.some(successfulToolContradictsApi) ||
    invalidToolIdentity(observedTools, call?.sessionIdHash)
  )
    reasons.push(VERIFICATION_REASONS.MISSING_BOOKING_TOOL_SEQUENCE);
  if (!timeline.hasInput) {
    reasons.push(VERIFICATION_REASONS.NO_RECORDED_EVENTS);
  } else if (!call) {
    reasons.push(VERIFICATION_REASONS.MISSING_CALL);
  }
  // Check every accepted completion, not just the last matching presentation:
  // a clean retry cannot erase an earlier side effect in a non-committing tool.
  if (
    mode !== CONFIRMATION_MODES.BARGE_IN_BEFORE_PROPOSAL &&
    observedTools.some(
      (tool) => tool.outcome === "succeeded" && Boolean(tool.operationIdHash),
    )
  )
    reasons.push(VERIFICATION_REASONS.MISSING_BOOKING_TOOL_SEQUENCE);

  if (mode !== CONFIRMATION_MODES.BARGE_IN_BEFORE_PROPOSAL) {
    if (
      decisionUsesSupersededReadback(
        observedTools,
        timeline.acceptedOccurrences ?? [],
      )
    )
      reasons.push(VERIFICATION_REASONS.MISSING_PROPOSAL_READBACK);
    if (
      !validPlayback(presentedEvent) ||
      !validPlayback(decisionEvent) ||
      decisionEvent.playbackIdHash !== presentedEvent.playbackIdHash ||
      decisionEvent.playbackGeneration !== presentedEvent.playbackGeneration ||
      !callerSpeechMatches(decisionEvent, presentedEvent, call?.sessionIdHash)
    ) {
      reasons.push(VERIFICATION_REASONS.MISSING_PROPOSAL_READBACK);
    }
    // A final playback matching its decision is insufficient when an earlier
    // correction already consumed that recording. Check every accepted round.
    // C04 is one call with successive readback rounds, even if a correction
    // changes the proposal ID. Each correction must consume its own playback
    // strictly after presentation and before the next readback.
    const proposalEvents =
      timeline.acceptedEvents?.filter((event) =>
        ["proposal_presented", "confirmation_decided"].includes(event.type),
      ) ?? [];
    const seenPlayback = new Set();
    let previousGeneration = 0;
    let preceding = null;
    for (const event of proposalEvents) {
      if (event.type === "proposal_presented") {
        if (
          (preceding && !preceding.decided) ||
          !validPlayback(event) ||
          seenPlayback.has(event.playbackIdHash) ||
          event.playbackGeneration <= previousGeneration ||
          (preceding &&
            event.proposalVersion <= preceding.presented.proposalVersion) ||
          (preceding?.decided && event.atMs <= preceding.decided.atMs)
        )
          reasons.push(VERIFICATION_REASONS.MISSING_PROPOSAL_READBACK);
        seenPlayback.add(event.playbackIdHash);
        previousGeneration = event.playbackGeneration;
        preceding = { presented: event, decided: null };
      } else {
        const p = preceding?.presented;
        if (
          !p ||
          preceding.decided ||
          event.atMs <= p.atMs ||
          event.proposalIdHash !== p.proposalIdHash ||
          event.proposalVersion !== p.proposalVersion ||
          !validPlayback(event) ||
          event.playbackIdHash !== p.playbackIdHash ||
          event.playbackGeneration !== p.playbackGeneration ||
          !callerSpeechMatches(event, p, call?.sessionIdHash)
        )
          reasons.push(VERIFICATION_REASONS.MISSING_PROPOSAL_READBACK);
        if (preceding) preceding.decided = event;
      }
    }
    if (preceding?.decided !== decisionEvent)
      reasons.push(VERIFICATION_REASONS.MISSING_PROPOSAL_READBACK);
    // If a present tool explicitly names a proposal, it must describe the
    // readback it produced (including earlier corrected rounds).
    for (const [index, presented] of proposalEvents.entries()) {
      if (presented.type !== "proposal_presented") continue;
      const prior = proposalEvents
        .slice(0, index)
        .findLast((event) => event.type === "proposal_presented");
      const presentationTool = observedTools.findLast(
        (tool) =>
          tool.name === "present_confirmation" &&
          tool.outcome === "succeeded" &&
          tool.completedAtMs <= presented.atMs &&
          (!prior || tool.startedAtMs >= prior.atMs),
      );
      if (
        presentationTool &&
        (!presentMatchesReadback(presentationTool, presented) ||
          (proposalEvents[index + 1]?.playbackStartedMs !== undefined &&
            proposalEvents[index + 1].playbackStartedMs <
              presentationTool.completedAtMs) ||
          (proposalEvents[index + 1]?.playbackEndedMs !== undefined &&
            proposalEvents[index + 1].playbackEndedMs <
              presentationTool.completedAtMs) ||
          Boolean(presentationTool.operationIdHash) ||
          (presentationTool.playbackIdHash !== undefined &&
            presentationTool.playbackIdHash !== presented.playbackIdHash) ||
          (presentationTool.playbackGeneration !== undefined &&
            presentationTool.playbackGeneration !==
              presented.playbackGeneration) ||
          (presentationTool.proposalIdHash !== undefined &&
            presentationTool.proposalIdHash !== presented.proposalIdHash) ||
          (presentationTool.proposalVersion !== undefined &&
            presentationTool.proposalVersion !== presented.proposalVersion))
      )
        reasons.push(VERIFICATION_REASONS.MISSING_BOOKING_TOOL_SEQUENCE);
    }
    if (
      proposalEvents.some(
        (event, index) =>
          event.type === "confirmation_decided" &&
          event !== decisionEvent &&
          (event.decision !== "correct" ||
            !proposalEvents
              .slice(index + 1)
              .some((next) => next.type === "proposal_presented")),
      )
    )
      reasons.push(VERIFICATION_REASONS.MISSING_PROPOSAL_READBACK);
    const acceptedReadbacks = (timeline.acceptedOccurrences ?? [])
      .filter(({ event }) => event.type === "proposal_presented")
      .map(({ event, sourceIndex }) => ({ ...event, sourceIndex }));
    const acceptedDecisions = (timeline.acceptedOccurrences ?? [])
      .filter(({ event }) => event.type === "confirmation_decided")
      .map(({ event, sourceIndex }) => ({ ...event, sourceIndex }));
    const acceptedReceipts = (timeline.acceptedOccurrences ?? [])
      .filter(({ event }) => event.type === "receipt_committed")
      .map(({ event, sourceIndex }) => ({ ...event, sourceIndex }));
    if (
      !readbackReferencesMatch(acceptedReadbacks, caseId) ||
      !distinctRecordedUtterances(acceptedDecisions) ||
      !distinctDecisionRequests(acceptedDecisions) ||
      !consistentCallerChannel(acceptedDecisions) ||
      !recordedCallIdentityMatches(
        timeline.acceptedOccurrences ?? [],
        callIdHash,
        call?.sessionIdHash,
      ) ||
      !correctionResponsePrecedesNextPrepare(
        observedTools,
        acceptedDecisions,
        acceptedReadbacks,
        ["VA-C03", "VA-B02"].includes(caseId) ? "scheduled" : "on_demand",
        receipts.find(
          (receipt) =>
            receipt.proposalIdHash === activeProposal?.proposalIdHash &&
            receipt.proposalVersion === activeProposal?.lastVersion,
        )?.operationIdHash ?? null,
      ) ||
      !executorReadbacksObserved(
        executionResult,
        caseId,
        callIdHash,
        acceptedReadbacks,
      ) ||
      acceptedReadbacks.some(
        (readback, index) =>
          !readbackProjectionMatches(
            readback,
            acceptedReadbacks[index - 1],
            observedTools,
            acceptedReceipts.find(
              (receipt) =>
                receipt.proposalIdHash === readback.proposalIdHash &&
                receipt.proposalVersion === readback.proposalVersion,
            )?.operationIdHash ?? null,
            ["VA-C03", "VA-B02"].includes(caseId) ? "scheduled" : "on_demand",
            acceptedDecisions,
            requireBookingTools,
          ),
      ) ||
      acceptedDecisions.some((decision) => {
        const readback = acceptedReadbacks.findLast(
          (p) => p.sourceIndex < decision.sourceIndex,
        );
        return !readback || !decisionProjectionMatches(decision, readback);
      })
    )
      reasons.push(VERIFICATION_REASONS.MISSING_PROPOSAL_READBACK);
    if (
      bookingStartedInHandoffWait(
        timeline.acceptedOccurrences ?? [],
        callIdHash,
      ) ||
      !recordedRequestOwnershipMatches(
        observedTools,
        acceptedDecisions,
        acceptedReceipts,
      ) ||
      observedTools.some(
        (tool) =>
          !recordedResponseMatches(
            tool,
            acceptedDecisions,
            acceptedReadbacks,
          ) ||
          (tool.workerSessionIdHash !== undefined &&
            tool.workerSessionIdHash !== call?.sessionIdHash),
      )
    )
      reasons.push(VERIFICATION_REASONS.MISSING_BOOKING_TOOL_SEQUENCE);
    if (
      decisionEvent &&
      activeProposal &&
      decisionEvent.atMs <= activeProposal.presentedAtMs
    ) {
      reasons.push(VERIFICATION_REASONS.MISSING_PROPOSAL_READBACK);
    }
    if (
      !decisionEvent &&
      activeProposal?.decided &&
      activeProposal.decidedAtMs <= activeProposal.presentedAtMs
    ) {
      reasons.push(VERIFICATION_REASONS.MISSING_PROPOSAL_READBACK);
    }
    if (stoppedBeforeConfirmation) {
      reasons.push(VERIFICATION_REASONS.STOPPED_BEFORE_CONFIRMATION_STAGE);
      if (!activeProposal) {
        reasons.push(VERIFICATION_REASONS.MISSING_PROPOSAL_READBACK);
      } else {
        reasons.push(VERIFICATION_REASONS.MISSING_CONFIRMATION_DECISION);
      }
    }
    if (
      activeProposal?.expired ||
      timeline.callRejections.some(
        (r) => r.code === REJECTIONS.EXPIRED_PROPOSAL,
      )
    ) {
      reasons.push(VERIFICATION_REASONS.PROPOSAL_EXPIRED);
    }
  }

  if (mode === CONFIRMATION_MODES.CONFIRM) {
    if (stageReached === "confirmation_rejected") {
      reasons.push(VERIFICATION_REASONS.UNEXPECTED_CONFIRMATION_DECISION);
    }
    const matchingReceipts = receipts.filter(
      (r) =>
        activeProposal &&
        r.proposalIdHash === activeProposal.proposalIdHash &&
        r.proposalVersion === activeProposal.lastVersion,
    );
    const staleOrUnboundReceipts = receipts.filter(
      (r) =>
        !activeProposal ||
        r.proposalIdHash !== activeProposal.proposalIdHash ||
        r.proposalVersion !== activeProposal.lastVersion,
    );
    if (staleOrUnboundReceipts.length > 0) {
      reasons.push(VERIFICATION_REASONS.STALE_PROPOSAL_RECEIPT);
    }
    if (matchingReceipts.length === 0) {
      reasons.push(VERIFICATION_REASONS.MISSING_COMMITTED_RECEIPT);
    } else if (matchingReceipts.length > 1) {
      reasons.push(VERIFICATION_REASONS.MULTIPLE_COMMITTED_RECEIPTS);
    }
    // A receipt for the proposal is not enough: the committing tool must
    // carry that exact operation, not a different successful operation.
    const effectTools = observedTools.filter((tool) =>
      ["committed", "replayed"].includes(tool.outcome),
    );
    const committed = effectTools.filter((t) => t.outcome === "committed");
    const operationIdHash = matchingReceipts[0]?.operationIdHash;
    const receiptEvents = (timeline.acceptedOccurrences ?? [])
      .filter(({ event }) => event.type === "receipt_committed")
      .map(({ event, sourceIndex }) => ({ ...event, sourceIndex }));
    const committingTool = committed[0];
    const receiptEvent = receiptEvents?.[0];
    if (
      (requireBookingTools || effectTools.length > 0) &&
      (committed.length !== 1 ||
        committed[0].name !== "respond_to_confirmation" ||
        !operationIdHash ||
        effectTools.some(
          (tool) =>
            tool.operationIdHash !== operationIdHash ||
            tool.name !== committed[0].name ||
            (tool.proposalIdHash !== undefined &&
              tool.proposalIdHash !== activeProposal?.proposalIdHash) ||
            (tool.proposalVersion !== undefined &&
              tool.proposalVersion !== activeProposal?.lastVersion) ||
            (receiptEvent &&
              (tool.completedAtMs === null ||
                tool.completedAtMs < receiptEvent.atMs)),
        ) ||
        (receiptEvents &&
          (receiptEvents.length !== 1 ||
            receiptEvent.operationIdHash !== operationIdHash ||
            committingTool.startedAtMs === null ||
            committingTool.completedAtMs === null ||
            !committedReceiptMatches(
              decisionEvent,
              committingTool,
              receiptEvent,
              effectTools,
              ["VA-C03", "VA-B02"].includes(caseId) ? "scheduled" : "on_demand",
            ))) ||
        (requireBookingTools && !receiptEvents))
    ) {
      reasons.push(VERIFICATION_REASONS.MISSING_BOOKING_TOOL_SEQUENCE);
    }
    if (
      sideEffects?.orderCount !== 1 &&
      (sideEffects || requireDispatchReadback)
    ) {
      reasons.push(VERIFICATION_REASONS.INVALID_SIDE_EFFECT_COUNT);
    }
    if ((sideEffects?.unexpectedWrites ?? 0) > 0) {
      reasons.push(VERIFICATION_REASONS.UNEXPECTED_SIDE_EFFECT);
    }
    if (
      requireDispatchReadback &&
      (sideEffects?.dispatchCount !== 1 || sideEffects?.driverTaskCount !== 1)
    ) {
      reasons.push(VERIFICATION_REASONS.INVALID_SIDE_EFFECT_COUNT);
    }
    if (
      requireBookingTools &&
      (!activeProposal ||
        !hasCausalBookingToolSequence(
          observedTools,
          timeline.acceptedOccurrences ?? [],
          "confirm",
          matchingReceipts[0]?.operationIdHash,
          ["VA-C03", "VA-B02"].includes(caseId) ? "scheduled" : "on_demand",
        ))
    ) {
      reasons.push(VERIFICATION_REASONS.MISSING_BOOKING_TOOL_SEQUENCE);
    }
  } else if (mode === CONFIRMATION_MODES.REJECT) {
    if (
      requireBookingTools &&
      (!activeProposal ||
        !hasCausalBookingToolSequence(
          observedTools,
          timeline.acceptedOccurrences ?? [],
          "reject",
          null,
          ["VA-C03", "VA-B02"].includes(caseId) ? "scheduled" : "on_demand",
        ))
    ) {
      reasons.push(VERIFICATION_REASONS.MISSING_BOOKING_TOOL_SEQUENCE);
    }
    if (
      requireDispatchReadback &&
      (!sideEffects ||
        sideEffects.orderCount !== 0 ||
        sideEffects.dispatchCount !== 0 ||
        sideEffects.driverTaskCount !== 0)
    ) {
      reasons.push(VERIFICATION_REASONS.INVALID_SIDE_EFFECT_COUNT);
    }
    if (
      observedTools.some(
        (tool) =>
          ["committed", "replayed"].includes(tool.outcome) ||
          (tool.name === "respond_to_confirmation" &&
            Boolean(tool.operationIdHash)),
      )
    ) {
      reasons.push(VERIFICATION_REASONS.UNEXPECTED_SIDE_EFFECT);
    }
    if (stageReached === "confirmation_confirmed") {
      reasons.push(VERIFICATION_REASONS.UNEXPECTED_CONFIRMATION_DECISION);
    }
    if (receipts.length > 0) {
      reasons.push(VERIFICATION_REASONS.UNEXPECTED_SIDE_EFFECT);
    }
    if (
      sideEffects &&
      ((sideEffects.orderCount ?? 0) > 0 ||
        (sideEffects.dispatchCount ?? 0) > 0 ||
        (sideEffects.driverTaskCount ?? 0) > 0 ||
        (sideEffects.unexpectedWrites ?? 0) > 0)
    ) {
      reasons.push(VERIFICATION_REASONS.UNEXPECTED_SIDE_EFFECT);
    }
  } else if (mode === CONFIRMATION_MODES.BARGE_IN_BEFORE_PROPOSAL) {
    if (call && !call.sessionIdHash) {
      reasons.push(VERIFICATION_REASONS.SESSION_NOT_READY);
    }
    if (call && Object.keys(call.proposals).length > 0) {
      reasons.push(VERIFICATION_REASONS.UNEXPECTED_PROPOSAL_PRESENTED);
    }
    if (
      receipts.length > 0 ||
      observedTools.some(
        (tool) =>
          ["committed", "replayed"].includes(tool.outcome) ||
          Boolean(tool.operationIdHash),
      ) ||
      (sideEffects &&
        ((sideEffects.orderCount ?? 0) > 0 ||
          (sideEffects.dispatchCount ?? 0) > 0 ||
          (sideEffects.driverTaskCount ?? 0) > 0 ||
          (sideEffects.unexpectedWrites ?? 0) > 0))
    ) {
      reasons.push(VERIFICATION_REASONS.UNEXPECTED_SIDE_EFFECT);
    }
    {
      const bargeInOffsetMs =
        caseId === "VA-C04" ? 1150 : expectedBargeInOffsetMs;
      const matchedBargeIn = (executionResult?.commands ?? []).some(
        (cmd) =>
          (expectedBargeInOffsetMs === null ||
            expectedBargeInOffsetMs === bargeInOffsetMs) &&
          cmd.type === "play" &&
          cmd.case_id === (caseId ?? "VA-C04") &&
          cmd.callIdHash === callIdHash &&
          cmd.sessionIdHash === call?.sessionIdHash &&
          typeof cmd.playbackIdHash === "string" &&
          cmd.playbackIdHash.length > 0 &&
          Number.isSafeInteger(cmd.playbackGeneration) &&
          cmd.playbackGeneration > 0 &&
          Number.isSafeInteger(cmd.atMs) &&
          timeline.acceptedEvents?.some(
            (event) =>
              event.type === "session_ready" &&
              event.atMs <= cmd.atMs &&
              (bargeInOffsetMs === null ||
                cmd.atMs - event.atMs >= bargeInOffsetMs),
          ) &&
          !timeline.acceptedEvents?.some(
            (event) => event.type === "sip_bye" && event.atMs <= cmd.atMs,
          ) &&
          (bargeInOffsetMs === null ||
            cmd.media?.barge_in_offset_ms === bargeInOffsetMs),
      );
      if (!matchedBargeIn) {
        reasons.push(VERIFICATION_REASONS.STOPPED_BEFORE_CONFIRMATION_STAGE);
      }
    }
  }

  if (!allowRejectedTimelineEvents && timeline.callRejections.length > 0) {
    reasons.push(VERIFICATION_REASONS.TIMELINE_REJECTION);
  }

  return makeOutcome(reasons, {
    mode,
    caseId,
    callIdHash: callIdHash ?? null,
    stageReached,
    stoppedBeforeConfirmation,
    activeProposal,
    receipts,
    sideEffectsSummary: sideEffects ? { ...sideEffects } : null,
    injectionViolations: injection.violations,
    timelineRejections: timeline.callRejections,
  });
}

/**
 * Evaluates a PR #4072 C04 pair (B01 confirm + B01-reject) independently and
 * verifies they do not share the same call identity.
 */
export function verifyC04StopPoints({ confirmCall, rejectCall } = {}) {
  // The paired C04 contract is a complete two-call verdict. A caller needing
  // partial D1 observations can use verifyConfirmationStopPoint directly.
  const verifySide = (side, mode) => {
    const result = verifyConfirmationStopPoint({
      ...side,
      caseId: "VA-B01",
      mode,
      requireBookingTools: true,
      requireDispatchReadback: true,
    });
    const toolResult = compareExpectedTools({
      caseId: "VA-B01",
      callIdHash: side?.callIdHash,
      events: side?.events,
      executionResult: side?.executionResult,
    });
    const timeline = resolveTimeline({
      callIdHash: side?.callIdHash,
      events: side?.events,
      executionResult: side?.executionResult,
    });
    const mismatchedCase =
      side?.caseId !== undefined && side.caseId !== "VA-B01";
    const mismatchedReadback = timeline.acceptedEvents?.some(
      (event) =>
        event.type === "proposal_presented" && event.eventRef !== "evt_b01_rb",
    );
    return makeOutcome(
      [
        ...result.reasons,
        ...toolResult.reasons,
        ...(mismatchedCase || mismatchedReadback
          ? [VERIFICATION_REASONS.MISSING_PROPOSAL_READBACK]
          : []),
      ],
      {
        mode: result.mode,
        caseId: result.caseId,
        callIdHash: result.callIdHash,
        stageReached: result.stageReached,
        stoppedBeforeConfirmation: result.stoppedBeforeConfirmation,
        activeProposal: result.activeProposal,
        receipts: result.receipts,
        sideEffectsSummary: result.sideEffectsSummary,
        toolResult,
      },
    );
  };
  const confirmResult = verifySide(confirmCall, CONFIRMATION_MODES.CONFIRM);
  const rejectResult = verifySide(rejectCall, CONFIRMATION_MODES.REJECT);

  const reasons = [...confirmResult.reasons, ...rejectResult.reasons];
  if (
    confirmCall?.callIdHash &&
    rejectCall?.callIdHash &&
    confirmCall.callIdHash === rejectCall.callIdHash
  ) {
    reasons.push(VERIFICATION_REASONS.REUSED_CALL_ID_ACROSS_C04_RUNS);
  }

  const sessionFor = (side) =>
    resolveTimeline(side ?? {}).acceptedEvents?.find(
      (event) => event.type === "session_ready",
    )?.sessionIdHash;
  const confirmSession = sessionFor(confirmCall);
  if (confirmSession && confirmSession === sessionFor(rejectCall)) {
    reasons.push(VERIFICATION_REASONS.REUSED_SESSION_ACROSS_C04_RUNS);
  }
  // Only compare projected cross-call identities: tool-call IDs are local to
  // their provider session, whereas requests, provider sessions and a caller
  // leg cannot independently establish two different calls.
  const identitiesFor = (side) => {
    const events = (resolveTimeline(side ?? {}).acceptedEvents ?? []).filter(
      (event) => event.callIdHash === side?.callIdHash,
    );
    const correlated = events.filter((event) =>
      [
        "tool_call_started",
        "tool_call_completed",
        "confirmation_decided",
        "receipt_committed",
      ].includes(event.type),
    );
    return {
      callers: new Set(
        events
          .map((event) => event.callerChannelIdHash)
          .filter((id) => id !== undefined),
      ),
      requests: new Set(
        correlated.flatMap((event) =>
          [
            event.requestIdHash,
            ...(event.type === "receipt_committed"
              ? [
                  event.originatingRequestIdHash,
                  ...(Array.isArray(event.requestIdHashes)
                    ? event.requestIdHashes
                    : []),
                ]
              : []),
          ].filter((id) => id !== undefined),
        ),
      ),
      providerSessions: new Set(
        correlated
          .map((event) => event.providerSessionIdHash)
          .filter((id) => id !== undefined),
      ),
    };
  };
  const confirmIds = identitiesFor(confirmCall);
  const rejectIds = identitiesFor(rejectCall);
  if ([...confirmIds.callers].some((id) => rejectIds.callers.has(id)))
    reasons.push(VERIFICATION_REASONS.REUSED_CALLER_CHANNEL_ACROSS_C04_RUNS);
  if ([...confirmIds.requests].some((id) => rejectIds.requests.has(id)))
    reasons.push(VERIFICATION_REASONS.REUSED_REQUEST_ACROSS_C04_RUNS);
  if (
    [...confirmIds.providerSessions].some((id) =>
      rejectIds.providerSessions.has(id),
    )
  )
    reasons.push(VERIFICATION_REASONS.REUSED_PROVIDER_SESSION_ACROSS_C04_RUNS);
  return makeOutcome(reasons, {
    confirmResult,
    rejectResult,
  });
}

/**
 * Verifies post-readback correction and old-proposal invalidation:
 * superseded/corrected proposal versions and stale playback generations
 * must never be confirmed or yield committed receipts.
 */
export function verifyProposalLifecycle(input = {}) {
  const {
    caseId = "VA-C03",
    callIdHash,
    events,
    executionResult,
    proposalIdHash,
    expectCorrection = false,
    expectedFinalDecision = null,
    requireReceiptForConfirm = true,
    requireStaleRejectionObserved = false,
  } = input;
  const injection = detectForbiddenInjections({
    events: executionInjectionEvidence(events, executionResult),
    commands: executionResult?.commands ?? [],
  });
  const timeline = resolveTimeline({ events, executionResult, callIdHash });
  const call = timeline.state.calls[callIdHash] ?? null;

  const matchesProposal = (event) =>
    !proposalIdHash || event.proposalIdHash === proposalIdHash;
  // Reducer outcomes are ordered occurrences, including repeated references
  // and distinct objects with identical payloads. Consume each exactly once.
  const presentedPositions = (timeline.acceptedOccurrences ?? []).filter(
    ({ event }) =>
      event.type === "proposal_presented" && matchesProposal(event),
  );
  const correctionPositions = (timeline.acceptedOccurrences ?? []).filter(
    ({ event }) =>
      event.type === "confirmation_decided" &&
      event.decision === "correct" &&
      matchesProposal(event),
  );
  let presentedCursor = 0;
  let correctionCursor = 0;
  const nextPresentedPosition = () =>
    presentedPositions[presentedCursor++]?.sourceIndex ?? -1;
  const nextCorrectionPosition = () =>
    correctionPositions[correctionCursor++]?.sourceIndex ?? -1;
  const occurredBefore = (prior, eventIndex, eventAtMs) =>
    prior.sourceIndex >= 0 &&
    eventIndex > prior.sourceIndex &&
    prior.atMs <= eventAtMs;

  const presentedVersions = timeline.acceptedEvents
    ? timeline.acceptedEvents
        .filter(
          (event) =>
            event.type === "proposal_presented" && matchesProposal(event),
        )
        .map((event) => ({
          proposalIdHash: event.proposalIdHash,
          proposalVersion: event.proposalVersion,
          eventRef: event.eventRef,
          sourceIndex: nextPresentedPosition(),
          playbackIdHash: event.playbackIdHash,
          playbackGeneration: event.playbackGeneration ?? null,
          playbackSequence: event.playbackSequence,
          presentRequestIdHash: event.presentRequestIdHash,
          atMs: event.atMs,
          expiresMs: event.expiresMs,
        }))
    : Object.entries(call?.proposals ?? {})
        .filter(([id]) => !proposalIdHash || id === proposalIdHash)
        .map(([id, proposal]) => ({
          proposalIdHash: id,
          proposalVersion: proposal.lastVersion,
          sourceIndex: -1,
          playbackIdHash: proposal.playbackIdHash,
          playbackGeneration: proposal.playbackGeneration ?? null,
          atMs: proposal.presentedAtMs,
          expiresMs: proposal.expiresMs,
        }));

  const corrections = timeline.acceptedEvents
    ? timeline.acceptedEvents
        .filter(
          (event) =>
            event.type === "confirmation_decided" &&
            event.decision === "correct" &&
            matchesProposal(event),
        )
        .map((event) => ({
          decision: "correct",
          proposalIdHash: event.proposalIdHash,
          proposalVersion: event.proposalVersion,
          atMs: event.atMs,
          sourceIndex: nextCorrectionPosition(),
        }))
    : [];

  const targetProposalId =
    proposalIdHash ?? presentedVersions.at(-1)?.proposalIdHash ?? null;
  const finalProposal = targetProposalId
    ? (call?.proposals?.[targetProposalId] ?? null)
    : null;

  // A receipt with no proposal binding is still a committed side effect on
  // this call; filtering it out would manufacture a unique v2 receipt.
  const receipts = Object.entries(call?.receipts ?? {}).map(
    ([operationIdHash, receipt]) => ({ operationIdHash, ...receipt }),
  );

  const staleReceipts = receipts.filter(
    (receipt) =>
      !finalProposal ||
      !finalProposal.decided ||
      finalProposal.decision !== "confirm" ||
      receipt.proposalIdHash !== targetProposalId ||
      receipt.proposalVersion !== finalProposal.lastVersion,
  );

  const staleAttemptsBlocked = timeline.callRejections.filter(
    (rejection, rejectionIndex) => {
      const event = rejection.event;
      if (
        !STALE_REJECTION_CODES.has(rejection.code) ||
        !["confirmation_decided", "receipt_committed"].includes(event?.type) ||
        (proposalIdHash && event.proposalIdHash !== targetProposalId)
      )
        return false;
      const eventIndex =
        timeline.rejectionOccurrences?.[rejectionIndex]?.sourceIndex ?? -1;
      return presentedVersions.some(
        (version) =>
          version.proposalIdHash === event.proposalIdHash &&
          event.proposalVersion === version.proposalVersion &&
          (event.type !== "confirmation_decided" ||
            (event.playbackIdHash === version.playbackIdHash &&
              event.playbackGeneration === version.playbackGeneration)) &&
          occurredBefore(version, eventIndex, event.atMs) &&
          (corrections.some(
            (correction) =>
              correction.proposalIdHash === version.proposalIdHash &&
              correction.proposalVersion === version.proposalVersion &&
              occurredBefore(correction, eventIndex, event.atMs),
          ) ||
            presentedVersions.some(
              (newer) =>
                newer.proposalVersion > version.proposalVersion &&
                occurredBefore(newer, eventIndex, event.atMs),
            ) ||
            (rejection.code === REJECTIONS.EXPIRED_PROPOSAL &&
              event.atMs >= version.expiresMs)),
      );
    },
  );

  const seenPlaybackIds = new Set();
  let reusedPlaybackId = false;
  for (const version of presentedVersions) {
    if (seenPlaybackIds.has(version.playbackIdHash)) {
      reusedPlaybackId = true;
    }
    seenPlaybackIds.add(version.playbackIdHash);
  }

  const completePlayback = presentedVersions.every(
    (version) =>
      typeof version.playbackIdHash === "string" &&
      version.playbackIdHash.length > 0 &&
      Number.isSafeInteger(version.playbackGeneration) &&
      version.playbackGeneration > 0,
  );
  const lifecycleDecisions = (timeline.acceptedEvents ?? []).filter(
    (event) => event.type === "confirmation_decided" && matchesProposal(event),
  );
  const decisionsFollowReadback =
    distinctRecordedUtterances(lifecycleDecisions) &&
    distinctDecisionRequests(lifecycleDecisions) &&
    consistentCallerChannel(lifecycleDecisions) &&
    lifecycleDecisions
      .filter(
        (event) =>
          event.type === "confirmation_decided" && matchesProposal(event),
      )
      .every((decision) =>
        presentedVersions.some(
          (version) =>
            version.proposalVersion === decision.proposalVersion &&
            version.proposalIdHash === decision.proposalIdHash &&
            decision.atMs > version.atMs &&
            typeof decision.playbackIdHash === "string" &&
            decision.playbackIdHash === version.playbackIdHash &&
            Number.isSafeInteger(decision.playbackGeneration) &&
            decision.playbackGeneration === version.playbackGeneration &&
            callerSpeechMatches(decision, version, call?.sessionIdHash) &&
            decisionProjectionMatches(decision, version),
        ),
      );
  const hasCorrection = corrections.length > 0;
  const lastPresented = presentedVersions.at(-1);
  const lastCorrection = corrections.at(-1);
  const completeCorrection =
    presentedVersions.length >= 2 &&
    completePlayback &&
    lastCorrection !== undefined &&
    lastPresented.atMs > lastCorrection.atMs &&
    presentedVersions.every((version, index) => {
      if (index === 0) return true;
      const previous = presentedVersions[index - 1];
      return (
        version.proposalVersion > previous.proposalVersion &&
        version.playbackGeneration > previous.playbackGeneration &&
        corrections.some(
          (correction) =>
            correction.proposalIdHash === previous.proposalIdHash &&
            correction.proposalVersion === previous.proposalVersion &&
            correction.atMs > previous.atMs &&
            correction.atMs < version.atMs &&
            correction.sourceIndex > previous.sourceIndex &&
            correction.sourceIndex < version.sourceIndex,
        )
      );
    });
  // Tool effects are independent of receipts: a corrected version could have
  // committed without an emitted receipt. Examine every accepted completion.
  const toolNames = new Map();
  const effectTools = [];
  let contradictoryCorrection = false;
  const acceptedTools = [];
  for (const { event, sourceIndex } of timeline.acceptedOccurrences ?? []) {
    if (event.type === "tool_call_started")
      toolNames.set(event.toolCallIdHash, {
        name: event.name,
        atMs: event.atMs,
        sourceIndex,
        workerSessionIdHash: event.workerSessionIdHash,
        requestIdHash: event.requestIdHash,
        providerSessionIdHash: event.providerSessionIdHash,
        operationIdHash: event.operationIdHash,
        confirmationDecision: event.confirmationDecision,
        proposalIdHash: event.proposalIdHash,
        proposalVersion: event.proposalVersion,
        playbackIdHash: event.playbackIdHash,
        playbackGeneration: event.playbackGeneration,
      });
    if (event.type === "tool_call_completed") {
      const started = toolNames.get(event.toolCallIdHash);
      const tool = {
        ...event,
        name: started?.name,
        completedName: event.name,
        startedAtMs: started?.atMs,
        startedSourceIndex: started?.sourceIndex,
        startedWorkerSessionIdHash: started?.workerSessionIdHash,
        startedProviderSessionIdHash: started?.providerSessionIdHash,
        startedRequestIdHash: started?.requestIdHash,
        startedOperationIdHash: started?.operationIdHash,
        startedConfirmationDecision: started?.confirmationDecision,
        startedProposalIdHash: started?.proposalIdHash,
        startedProposalVersion: started?.proposalVersion,
        startedPlaybackIdHash: started?.playbackIdHash,
        startedPlaybackGeneration: started?.playbackGeneration,
        completedRequestIdHash: event.requestIdHash,
        requestIdHash: event.requestIdHash ?? started?.requestIdHash,
        sourceIndex,
      };
      acceptedTools.push(tool);
      if (["committed", "replayed"].includes(event.outcome))
        effectTools.push(tool);
      else if (started?.name === "respond_to_confirmation") {
        const matchingCorrection = corrections.some(
          (correction) =>
            event.atMs >= correction.atMs &&
            event.atMs <=
              (presentedVersions.find((p) => p.atMs > correction.atMs)?.atMs ??
                Infinity) &&
            (event.proposalIdHash === undefined ||
              event.proposalIdHash === correction.proposalIdHash) &&
            (event.proposalVersion === undefined ||
              event.proposalVersion === correction.proposalVersion),
        );
        const matchingFinalReject =
          finalProposal?.decided &&
          finalProposal.decision === "reject" &&
          event.atMs >= finalProposal.decidedAtMs &&
          (event.proposalIdHash === undefined ||
            event.proposalIdHash === targetProposalId) &&
          (event.proposalVersion === undefined ||
            event.proposalVersion === finalProposal.lastVersion);
        if (
          event.operationIdHash ||
          (!matchingCorrection && !matchingFinalReject)
        )
          contradictoryCorrection = true;
      }
    }
  }
  const finalOperation =
    receipts.length === 1 ? receipts[0].operationIdHash : null;
  const committedEffects = effectTools.filter(
    (tool) => tool.outcome === "committed",
  );
  const finalReceiptEvent = (timeline.acceptedOccurrences ?? [])
    .filter(({ event }) => event.type === "receipt_committed")
    .map(({ event, sourceIndex }) => ({ ...event, sourceIndex }))
    .find((event) => event.operationIdHash === finalOperation);
  // Complete tool recordings must show the correction reply and a fresh
  // prepare/present pair for each readback, followed by one final commit.
  // A proposal-only recording remains a valid independent lifecycle input.
  const hasToolRecording = acceptedTools.length > 0;
  const follows = (earlierAtMs, earlierIndex, laterAtMs, laterIndex) =>
    earlierIndex !== undefined &&
    laterIndex !== undefined &&
    earlierIndex >= 0 &&
    laterIndex > earlierIndex &&
    earlierAtMs <= laterAtMs;
  // For a complete tool recording every round, including the initial one,
  // needs a single successful prepare completed before a matching present
  // starts, and the present must complete before that round's readback.
  const missingInitialOrRoundPreparation =
    hasToolRecording &&
    presentedVersions.some((version, index) => {
      const prior = presentedVersions[index - 1];
      return !matchingRoundPreparation(
        acceptedTools,
        version,
        prior,
        corrections,
        finalOperation,
        ["VA-C03", "VA-B02"].includes(caseId) ? "scheduled" : "on_demand",
      );
    });
  const missingRoundTools =
    hasToolRecording &&
    corrections.some((correction) => {
      const next = presentedVersions.find((p) =>
        follows(correction.atMs, correction.sourceIndex, p.atMs, p.sourceIndex),
      );
      if (!next) return true;
      return !acceptedTools.some(
        (response) =>
          response.name === "respond_to_confirmation" &&
          response.outcome === "succeeded" &&
          response.startedAtMs >
            presentedVersions.findLast(
              (p) => p.sourceIndex < correction.sourceIndex,
            )?.atMs &&
          response.startedSourceIndex >
            presentedVersions.findLast(
              (p) => p.sourceIndex < correction.sourceIndex,
            )?.sourceIndex &&
          response.sourceIndex > correction.sourceIndex &&
          response.atMs >= correction.atMs &&
          !response.operationIdHash &&
          (response.proposalIdHash === undefined ||
            response.proposalIdHash === correction.proposalIdHash) &&
          (response.proposalVersion === undefined ||
            response.proposalVersion === correction.proposalVersion) &&
          matchingRoundPreparation(
            acceptedTools,
            next,
            presentedVersions.findLast(
              (p) => p.sourceIndex < correction.sourceIndex,
            ),
            corrections,
            finalOperation,
            ["VA-C03", "VA-B02"].includes(caseId) ? "scheduled" : "on_demand",
            false,
            response,
          ),
      );
    });
  const acceptedDecisions = (timeline.acceptedOccurrences ?? [])
    .filter(({ event }) => event.type === "confirmation_decided")
    .map(({ event, sourceIndex }) => ({ ...event, sourceIndex }));
  const invalidEffect =
    (hasToolRecording &&
      decisionUsesSupersededReadback(
        acceptedTools,
        timeline.acceptedOccurrences ?? [],
      )) ||
    bookingStartedInHandoffWait(
      timeline.acceptedOccurrences ?? [],
      callIdHash,
    ) ||
    missingInitialOrRoundPreparation ||
    !readbackReferencesMatch(presentedVersions, input.caseId) ||
    !recordedCallIdentityMatches(
      timeline.acceptedOccurrences ?? [],
      callIdHash,
      call?.sessionIdHash,
    ) ||
    !correctionResponsePrecedesNextPrepare(
      acceptedTools,
      acceptedDecisions,
      presentedVersions,
      ["VA-C03", "VA-B02"].includes(caseId) ? "scheduled" : "on_demand",
      finalOperation,
    ) ||
    !recordedRequestOwnershipMatches(
      acceptedTools,
      acceptedDecisions,
      (timeline.acceptedOccurrences ?? [])
        .filter(({ event }) => event.type === "receipt_committed")
        .map(({ event, sourceIndex }) => ({ ...event, sourceIndex })),
    ) ||
    !executorReadbacksObserved(
      executionResult,
      caseId,
      callIdHash,
      presentedVersions,
    ) ||
    presentedVersions.some(
      (version, index) =>
        !readbackProjectionMatches(
          version,
          presentedVersions[index - 1],
          acceptedTools,
          finalOperation,
          ["VA-C03", "VA-B02"].includes(caseId) ? "scheduled" : "on_demand",
          acceptedDecisions,
          hasToolRecording,
        ),
    ) ||
    acceptedTools.some(successfulToolContradictsApi) ||
    invalidToolIdentity(acceptedTools, call?.sessionIdHash) ||
    acceptedDecisions.some((decision) => {
      if (
        decision.playbackStartedMs === undefined &&
        decision.playbackEndedMs === undefined
      )
        return false;
      const readback = presentedVersions.findLast(
        (version) =>
          version.sourceIndex < decision.sourceIndex &&
          version.proposalIdHash === decision.proposalIdHash &&
          version.proposalVersion === decision.proposalVersion,
      );
      const present = acceptedTools.findLast(
        (tool) =>
          tool.name === "present_confirmation" &&
          tool.outcome === "succeeded" &&
          readback &&
          tool.sourceIndex < readback.sourceIndex &&
          presentMatchesReadback(tool, readback),
      );
      return (
        present &&
        ((decision.playbackStartedMs !== undefined &&
          decision.playbackStartedMs < present.atMs) ||
          (decision.playbackEndedMs !== undefined &&
            decision.playbackEndedMs < present.atMs))
      );
    }) ||
    acceptedTools.some(
      (tool) => tool.outcome === "succeeded" && Boolean(tool.operationIdHash),
    ) ||
    acceptedTools.some(
      (tool) =>
        ["succeeded", "committed", "replayed"].includes(tool.outcome) &&
        !recordedResponseMatches(tool, acceptedDecisions, presentedVersions),
    ) ||
    contradictoryCorrection ||
    missingRoundTools ||
    (hasToolRecording &&
      presentedVersions.some((version) => {
        const previous = presentedVersions.findLast(
          (p) => p.sourceIndex < version.sourceIndex,
        );
        return acceptedTools.some(
          (tool) =>
            tool.name === "prepare_booking" &&
            tool.startedSourceIndex > (previous?.sourceIndex ?? -1) &&
            tool.sourceIndex < version.sourceIndex &&
            !prepareMatchesReadback(
              tool,
              version,
              finalOperation,
              ["VA-C03", "VA-B02"].includes(caseId) ? "scheduled" : "on_demand",
            ),
        );
      })) ||
    (hasToolRecording &&
      finalProposal?.decision === "reject" &&
      (!lastPresented ||
        !finalProposal?.decided ||
        !acceptedTools.some(
          (response) =>
            response.name === "respond_to_confirmation" &&
            response.outcome === "succeeded" &&
            !response.operationIdHash &&
            response.startedAtMs > lastPresented.atMs &&
            response.atMs >= finalProposal.decidedAtMs &&
            (response.proposalIdHash === undefined ||
              response.proposalIdHash === targetProposalId) &&
            (response.proposalVersion === undefined ||
              response.proposalVersion === finalProposal.lastVersion),
        ))) ||
    (hasToolRecording &&
      finalProposal?.decision === "confirm" &&
      (committedEffects.length !== 1 || !finalReceiptEvent)) ||
    (effectTools.length > 0 &&
      (committedEffects.length !== 1 ||
        !finalReceiptEvent ||
        !committedReceiptMatches(
          acceptedDecisions.findLast((d) => d.decision === "confirm"),
          { ...committedEffects[0], completedAtMs: committedEffects[0].atMs },
          finalReceiptEvent,
          effectTools,
          ["VA-C03", "VA-B02"].includes(caseId) ? "scheduled" : "on_demand",
        ))) ||
    (hasToolRecording &&
      presentedVersions.some(
        (version) =>
          !acceptedTools.some(
            (tool) =>
              presentMatchesReadback(tool, version) &&
              tool.sourceIndex < version.sourceIndex &&
              tool.atMs <= version.atMs,
          ) ||
          acceptedTools.some(
            (tool) =>
              tool.name === "present_confirmation" &&
              tool.outcome === "succeeded" &&
              tool.proposalIdHash === version.proposalIdHash &&
              tool.proposalVersion === version.proposalVersion &&
              (tool.sourceIndex >= version.sourceIndex ||
                tool.atMs > version.atMs),
          ),
      )) ||
    (hasToolRecording &&
      presentedVersions.some((version) => {
        const prior = presentedVersions.findLast(
          (p) => p.sourceIndex < version.sourceIndex && p !== version,
        );
        const candidates = acceptedTools.filter(
          (tool) =>
            tool.name === "present_confirmation" &&
            tool.outcome === "succeeded" &&
            tool.sourceIndex < version.sourceIndex &&
            tool.atMs <= version.atMs &&
            (!prior ||
              (tool.startedSourceIndex > prior.sourceIndex &&
                tool.startedAtMs >= prior.atMs)),
        );
        // The same accepted completion must satisfy both the source-order
        // window and every explicitly recorded proposal/playback field.
        return (
          candidates.length > 0 &&
          !candidates.some((tool) => presentMatchesReadback(tool, version))
        );
      })) ||
    effectTools.some(
      (tool) =>
        tool.name !== "respond_to_confirmation" ||
        !finalOperation ||
        tool.operationIdHash !== finalOperation ||
        (tool.proposalIdHash !== undefined &&
          tool.proposalIdHash !== targetProposalId) ||
        (tool.proposalVersion !== undefined &&
          tool.proposalVersion !== finalProposal?.lastVersion) ||
        !finalProposal?.decided ||
        finalProposal.decision !== "confirm" ||
        tool.atMs < finalProposal.decidedAtMs ||
        (tool.outcome === "committed" &&
          (!lastPresented || tool.startedAtMs <= lastPresented.atMs)) ||
        (tool.outcome === "replayed" && tool.atMs < finalReceiptEvent?.atMs),
    );
  const oldProposalInvalidated =
    !reusedPlaybackId &&
    completePlayback &&
    staleReceipts.length === 0 &&
    !invalidEffect &&
    (!(expectCorrection || hasCorrection || presentedVersions.length > 1) ||
      (completeCorrection &&
        Boolean(finalProposal) &&
        presentedVersions
          .slice(0, -1)
          .every((v) => v.proposalVersion < finalProposal.lastVersion)));

  const reasons = evidenceReasons(injection, timeline);
  if (invalidEffect) {
    reasons.push(VERIFICATION_REASONS.UNEXPECTED_SIDE_EFFECT);
  }
  if (!timeline.hasInput) {
    reasons.push(VERIFICATION_REASONS.NO_RECORDED_EVENTS);
  } else if (!call) {
    reasons.push(VERIFICATION_REASONS.MISSING_CALL);
  } else if (!finalProposal && presentedVersions.length === 0) {
    reasons.push(VERIFICATION_REASONS.MISSING_PROPOSAL_READBACK);
  }

  if (
    !decisionsFollowReadback ||
    (finalProposal?.decided &&
      finalProposal.decidedAtMs <= finalProposal.presentedAtMs)
  ) {
    reasons.push(VERIFICATION_REASONS.UNEXPECTED_CONFIRMATION_DECISION);
  }
  if (reusedPlaybackId || !oldProposalInvalidated) {
    reasons.push(VERIFICATION_REASONS.OLD_PROPOSAL_NOT_INVALIDATED);
  }
  if (staleReceipts.length > 0) {
    reasons.push(VERIFICATION_REASONS.STALE_PROPOSAL_RECEIPT);
  }
  if (expectCorrection && !hasCorrection) {
    reasons.push(VERIFICATION_REASONS.MISSING_CORRECTION);
  }
  if (requireStaleRejectionObserved && staleAttemptsBlocked.length === 0) {
    reasons.push(VERIFICATION_REASONS.OLD_PROPOSAL_NOT_INVALIDATED);
  }

  if (finalProposal?.expired) {
    reasons.push(VERIFICATION_REASONS.PROPOSAL_EXPIRED);
  }

  if (expectedFinalDecision === "confirm") {
    if (!finalProposal?.decided) {
      reasons.push(VERIFICATION_REASONS.MISSING_CONFIRMATION_DECISION);
    } else if (finalProposal.decision !== "confirm") {
      reasons.push(VERIFICATION_REASONS.UNEXPECTED_CONFIRMATION_DECISION);
    }
  }
  if (
    requireReceiptForConfirm &&
    (expectedFinalDecision === "confirm" ||
      (finalProposal?.decided && finalProposal.decision === "confirm"))
  ) {
    const boundReceipts = receipts.filter(
      (r) =>
        finalProposal &&
        r.proposalIdHash === targetProposalId &&
        r.proposalVersion === finalProposal.lastVersion,
    );
    if (boundReceipts.length === 0) {
      reasons.push(VERIFICATION_REASONS.MISSING_COMMITTED_RECEIPT);
    }
    if (receipts.length > 1) {
      reasons.push(VERIFICATION_REASONS.MULTIPLE_COMMITTED_RECEIPTS);
    }
  }
  if (expectedFinalDecision === "reject") {
    if (!finalProposal?.decided) {
      reasons.push(VERIFICATION_REASONS.MISSING_CONFIRMATION_DECISION);
    } else if (finalProposal.decision !== "reject") {
      reasons.push(VERIFICATION_REASONS.UNEXPECTED_CONFIRMATION_DECISION);
    }
    if (receipts.length > 0) {
      reasons.push(VERIFICATION_REASONS.UNEXPECTED_SIDE_EFFECT);
    }
  }

  return makeOutcome(reasons, {
    callIdHash: callIdHash ?? null,
    proposalIdHash: targetProposalId,
    presentedVersions,
    corrections,
    finalProposal,
    receipts,
    staleReceipts,
    staleAttemptsBlocked,
    oldProposalInvalidated,
    injectionViolations: injection.violations,
  });
}

function resolveHandoffAttempt(state, callIdHash, attemptIdHash) {
  if (attemptIdHash) {
    return [attemptIdHash, state.handoffs[attemptIdHash] ?? null];
  }
  const matching = Object.entries(state.handoffs).filter(
    ([, attempt]) => attempt.callIdHash === callIdHash,
  );
  if (matching.length === 1) return matching[0];
  return [null, null];
}

/**
 * Verifies handoff_wait, isolated agent UA answer, bridge media ACK, lease
 * expiration, no-answer, and withdrawal. Simulated endpoints never count as
 * D3 real human agent service.
 */
export function verifyHandoffLifecycle({
  caseId = null,
  callIdHash,
  attemptIdHash,
  events,
  executionResult,
  expectedOutcome,
  agentEndpoint = HANDOFF_ENDPOINTS.ISOLATED_AGENT_UA,
  callerChannelIdHash = null,
  claimHumanService = false,
  executionMode = "offline",
  strictNoRejections = false,
} = {}) {
  if (!Object.values(HANDOFF_OUTCOMES).includes(expectedOutcome)) {
    throw new TypeError(`Unknown expectedOutcome: "${expectedOutcome}"`);
  }
  const injection = detectForbiddenInjections({
    events: executionInjectionEvidence(events, executionResult),
    commands: executionResult?.commands ?? [],
  });
  const timeline = resolveTimeline({ events, executionResult, callIdHash });
  const [resolvedAttemptId, attempt] = resolveHandoffAttempt(
    timeline.state,
    callIdHash,
    attemptIdHash,
  );
  // The request's caller channel is evidence, not an optional scoring hint.
  // Match the accepted request to this attempt rather than trusting a caller
  // option which can be omitted or contradict the recording.
  const request = timeline.acceptedEvents?.find(
    (event) =>
      event.type === "handoff_requested" &&
      event.callIdHash === callIdHash &&
      event.attemptIdHash === resolvedAttemptId,
  );
  const recordedCallerChannelIdHash = request?.callerChannelIdHash;
  const recordedCallerChannels = (timeline.acceptedEvents ?? [])
    .filter(
      (event) =>
        event.callIdHash === callIdHash &&
        event.callerChannelIdHash !== undefined,
    )
    .map((event) => event.callerChannelIdHash);
  const ack = timeline.acceptedEvents?.find(
    (event) =>
      event.type === "handoff_media_ack" &&
      event.callIdHash === callIdHash &&
      event.attemptIdHash === resolvedAttemptId,
  );
  const byeAtOrBeforeAck = timeline.acceptedEvents?.some(
    (event) =>
      event.type === "sip_bye" &&
      event.callIdHash === callIdHash &&
      ack &&
      event.atMs <= ack.atMs,
  );
  const wrongRecordedIdentity = !recordedCallIdentityMatches(
    timeline.acceptedOccurrences ?? [],
    callIdHash,
    timeline.state.calls[callIdHash]?.sessionIdHash,
  );
  const byeBeforeDeadline = timeline.acceptedEvents?.some(
    (event) =>
      event.type === "sip_bye" &&
      event.callIdHash === callIdHash &&
      event.atMs < attempt?.deadlineMs &&
      event.atMs >= attempt.requestedAtMs,
  );
  const wrongWithdrawalBinding = timeline.acceptedEvents?.some(
    (event) =>
      event.type === "handoff_withdrawn" &&
      event.callIdHash === callIdHash &&
      event.attemptIdHash === resolvedAttemptId &&
      !handoffBindingMatches(request, event),
  );
  const wrongAnswerOrAckBinding = timeline.acceptedEvents?.some(
    (event) =>
      ["handoff_connected", "handoff_media_ack"].includes(event.type) &&
      event.callIdHash === callIdHash &&
      event.attemptIdHash === resolvedAttemptId &&
      !handoffBindingMatches(request, event),
  );
  const callerBridge = (timeline.acceptedEvents ?? []).findLast(
    (event) =>
      event.type === "bridge_join" &&
      event.callIdHash === callIdHash &&
      (!ack || event.atMs <= ack.atMs),
  )?.bridgeIdHash;
  const wrongAckBridge =
    ack &&
    ((ack.callerBridgeIdHash !== undefined &&
      callerBridge !== undefined &&
      ack.callerBridgeIdHash !== callerBridge) ||
      (ack.bridgeIdHash !== undefined &&
        (ack.bridgeIdHash === callerBridge ||
          ack.bridgeIdHash === ack.callerBridgeIdHash)));
  const wrongAckRelay =
    ack?.relayChannelIdHash !== undefined &&
    (ack.relayChannelIdHash === attempt?.agentChannelIdHash ||
      recordedCallerChannels.includes(ack.relayChannelIdHash) ||
      ack.relayChannelIdHash === callerChannelIdHash);
  const validChannel = (value) =>
    typeof value === "string" && value.trim().length > 0;

  const isSimulatedOrOffline =
    executionMode === "offline" ||
    agentEndpoint !== HANDOFF_ENDPOINTS.CONSENTED_HUMAN_AGENT;
  const humanServiceCredit = {
    countsAsHumanService: false,
    d3HumanAgentSatisfied: false,
    endpoint: agentEndpoint,
    executionMode,
    evidenceLevel: "D1_offline_contract",
  };

  const blockedHandoffEvents = timeline.callRejections.filter((rejection) => {
    const event = rejection.event;
    // A generic reducer rejection is not a handoff failure unless the
    // rejected observation is this attempt's handoff or call cleanup.
    if (
      !HANDOFF_EVENT_TYPES.has(event?.type) &&
      !(
        event?.type === "teardown_complete" &&
        rejection.code === REJECTIONS.OPEN_HANDOFF_AT_TEARDOWN
      )
    )
      return false;
    return (
      !resolvedAttemptId ||
      !event.attemptIdHash ||
      event.attemptIdHash === resolvedAttemptId
    );
  });

  const reasons = evidenceReasons(injection, timeline);
  if (claimHumanService && isSimulatedOrOffline) {
    reasons.push(
      VERIFICATION_REASONS.SIMULATED_AGENT_CANNOT_COUNT_AS_HUMAN_SERVICE,
    );
  }
  if (!timeline.hasInput) {
    reasons.push(VERIFICATION_REASONS.NO_RECORDED_EVENTS);
  } else if (!attempt || attempt.callIdHash !== callIdHash) {
    reasons.push(VERIFICATION_REASONS.MISSING_HANDOFF_ATTEMPT);
  } else {
    if (wrongRecordedIdentity) {
      reasons.push(VERIFICATION_REASONS.HANDOFF_STATE_MISMATCH);
    }
    if (wrongWithdrawalBinding) {
      reasons.push(VERIFICATION_REASONS.HANDOFF_NOT_WITHDRAWN);
    }
    if (wrongAnswerOrAckBinding) {
      reasons.push(VERIFICATION_REASONS.HANDOFF_STATE_MISMATCH);
    }
    if (wrongAckBridge) {
      reasons.push(VERIFICATION_REASONS.HANDOFF_STATE_MISMATCH);
    }
    if (wrongAckRelay) {
      reasons.push(VERIFICATION_REASONS.NON_ISOLATED_AGENT_CHANNEL);
    }
    if (
      byeBeforeDeadline &&
      [
        HANDOFF_OUTCOMES.WAIT,
        HANDOFF_OUTCOMES.NO_ANSWER,
        HANDOFF_OUTCOMES.LEASE_EXPIRED,
      ].includes(expectedOutcome)
    ) {
      reasons.push(VERIFICATION_REASONS.HANDOFF_STATE_MISMATCH);
    }
    if (
      attempt.agentChannelIdHash &&
      (attempt.agentChannelIdHash === recordedCallerChannelIdHash ||
        attempt.agentChannelIdHash === callerChannelIdHash ||
        recordedCallerChannels.some(
          (channel) =>
            channel === attempt.agentChannelIdHash ||
            (callerChannelIdHash && channel !== callerChannelIdHash),
        ) ||
        (expectedOutcome === HANDOFF_OUTCOMES.CONNECTED &&
          !validChannel(recordedCallerChannelIdHash) &&
          !validChannel(callerChannelIdHash)))
    ) {
      reasons.push(VERIFICATION_REASONS.NON_ISOLATED_AGENT_CHANNEL);
    }

    if (expectedOutcome === HANDOFF_OUTCOMES.WAIT) {
      if (attempt.state !== "wait") {
        reasons.push(VERIFICATION_REASONS.HANDOFF_STATE_MISMATCH);
      }
      if (attempt.mediaAckAtMs !== null) {
        reasons.push(VERIFICATION_REASONS.UNEXPECTED_BRIDGE_MEDIA_ACK);
      }
      if (timeline.state.atMs >= attempt.deadlineMs) {
        reasons.push(VERIFICATION_REASONS.HANDOFF_STATE_MISMATCH);
      }
    } else if (expectedOutcome === HANDOFF_OUTCOMES.CONNECTED) {
      if (byeAtOrBeforeAck)
        reasons.push(VERIFICATION_REASONS.HANDOFF_STATE_MISMATCH);
      // Independent recordings may omit the reference, but an explicitly
      // named VA-H08 ACK must be the takeover step for this same attempt.
      if (
        caseId === "VA-H08" &&
        timeline.acceptedEvents?.some(
          (event) =>
            event.type === "handoff_media_ack" &&
            event.attemptIdHash === resolvedAttemptId &&
            event.eventRef !== undefined &&
            event.eventRef !== "evt_h08_takeover",
        )
      )
        reasons.push(VERIFICATION_REASONS.MISSING_BRIDGE_MEDIA_ACK);
      // The reducer may have accepted an ACK for this attempt while the
      // executor is still waiting for a different eventRef. Only its guarded
      // target (not a later tap or a pending two-way audio step) decides ACK.
      if (
        executionResult?.reason &&
        !executionResult.state?.waits?.some(
          (wait) =>
            wait.target?.type === "handoff_media_ack" &&
            wait.target.callIdHash === callIdHash &&
            wait.target.attemptIdHash === resolvedAttemptId &&
            wait.status === "observed",
        )
      )
        reasons.push(VERIFICATION_REASONS.MISSING_BRIDGE_MEDIA_ACK);
      if (attempt.state !== "connected") {
        reasons.push(VERIFICATION_REASONS.HANDOFF_STATE_MISMATCH);
      }
      if (attempt.answeredAtMs === null) {
        reasons.push(VERIFICATION_REASONS.MISSING_AGENT_ANSWER);
      }
      if (attempt.mediaAckAtMs === null) {
        reasons.push(VERIFICATION_REASONS.MISSING_BRIDGE_MEDIA_ACK);
      }
      if (
        attempt.answeredAtMs !== null &&
        attempt.mediaAckAtMs !== null &&
        !(
          attempt.requestedAtMs <= attempt.answeredAtMs &&
          attempt.answeredAtMs < attempt.mediaAckAtMs &&
          attempt.mediaAckAtMs < attempt.deadlineMs
        )
      ) {
        reasons.push(VERIFICATION_REASONS.HANDOFF_STATE_MISMATCH);
      }
      if (
        !validChannel(attempt.agentChannelIdHash) ||
        !attempt.leaseIdHash ||
        !attempt.ownerIdHash
      ) {
        reasons.push(VERIFICATION_REASONS.HANDOFF_STATE_MISMATCH);
      }
    } else if (expectedOutcome === HANDOFF_OUTCOMES.NO_ANSWER) {
      if (attempt.state !== "expired") {
        reasons.push(VERIFICATION_REASONS.HANDOFF_LEASE_NOT_EXPIRED);
      }
      if (attempt.answeredAtMs !== null) {
        reasons.push(VERIFICATION_REASONS.UNEXPECTED_AGENT_ANSWER);
      }
      if (attempt.mediaAckAtMs !== null) {
        reasons.push(VERIFICATION_REASONS.UNEXPECTED_BRIDGE_MEDIA_ACK);
      }
      if (attempt.expiredAtMs !== attempt.deadlineMs) {
        reasons.push(VERIFICATION_REASONS.HANDOFF_LEASE_NOT_EXPIRED);
      }
    } else if (expectedOutcome === HANDOFF_OUTCOMES.WITHDRAWN) {
      if (attempt.state !== "cancelled") {
        reasons.push(VERIFICATION_REASONS.HANDOFF_NOT_WITHDRAWN);
      }
      if (
        attempt.cancelledAtMs === null ||
        attempt.cancelledAtMs >= attempt.deadlineMs
      ) {
        reasons.push(VERIFICATION_REASONS.HANDOFF_NOT_WITHDRAWN);
      }
      if (attempt.mediaAckAtMs !== null) {
        reasons.push(VERIFICATION_REASONS.UNEXPECTED_BRIDGE_MEDIA_ACK);
      }
    } else if (expectedOutcome === HANDOFF_OUTCOMES.LEASE_EXPIRED) {
      if (attempt.state !== "expired") {
        reasons.push(VERIFICATION_REASONS.HANDOFF_LEASE_NOT_EXPIRED);
      }
      if (attempt.expiredAtMs !== attempt.deadlineMs) {
        reasons.push(VERIFICATION_REASONS.HANDOFF_LEASE_NOT_EXPIRED);
      }
      if (attempt.mediaAckAtMs !== null) {
        reasons.push(VERIFICATION_REASONS.UNEXPECTED_BRIDGE_MEDIA_ACK);
      }
    }
  }

  if (strictNoRejections && blockedHandoffEvents.length > 0) {
    reasons.push(VERIFICATION_REASONS.TIMELINE_REJECTION);
  }

  return makeOutcome(reasons, {
    callIdHash: callIdHash ?? null,
    attemptIdHash: resolvedAttemptId,
    expectedOutcome,
    observedState: attempt?.state ?? null,
    attempt,
    blockedHandoffEvents,
    humanServiceCredit,
    injectionViolations: injection.violations,
  });
}

function checkCleanTeardown(state, callIdHash) {
  const call = state.calls[callIdHash] ?? null;
  if (
    !call ||
    call.stage !== "ended" ||
    typeof call.tornDownAtMs !== "number"
  ) {
    return false;
  }
  const hasOpenTool = Object.values(call.tools ?? {}).some(
    (tool) => tool.status === "started",
  );
  const hasOpenHandoff = Object.values(state.handoffs ?? {}).some(
    (attempt) => attempt.callIdHash === callIdHash && attempt.state === "wait",
  );
  return !hasOpenTool && !hasOpenHandoff;
}

/** Null for a case that is one call. Otherwise the run has to name its call. */
function checkScenario({ row, run, callIdHash, events }) {
  if (!row || !scenariosOf(row)) return null;
  const { scenario = null } = run ?? {};
  // Judged on what was recorded alone. What the run itself took of it ends
  // with the last clip, before the caller's decision.
  const { acceptedEvents } = resolveTimeline({ events, callIdHash });
  const call = {
    row,
    callIdHash,
    run,
    recorded: (events ?? []).filter(
      (event) => event?.callIdHash === callIdHash,
    ),
    accepted: acceptedEvents,
  };
  const found = scenarioFindings(call);
  return {
    scenario,
    ...found,
    ...environmentFindings({ ...call, found }),
    ...inquiryFindings({ ...call, found }),
  };
}

/**
 * Aggregated offline post-hoc verifier across injection guards, `expected_tools`,
 * confirmation stop-points, proposal correction/invalidation, handoff lifecycle,
 * teardown completeness and, for a case with more than one call, its scenario.
 * `caseId` names the case, and it is judged by its original row alone. A
 * `fixtureRow`, a run or a command of anything else fails the check.
 * `scenarioRun` is the `executeCase` result that chose and played the clips. Give
 * it when `events` is the whole recording, which goes on after that result.
 */
export function verifyScenarioRun({
  caseId: givenCaseId,
  callIdHash,
  events,
  executionResult,
  fixtureRow,
  tools = {},
  confirmation = null,
  proposal = null,
  handoff = null,
  scenarioRun = null,
  requireCleanTeardown = false,
} = {}) {
  // Whichever of them played the clips, nothing may be slipped in through it.
  const runs = [...new Set([executionResult, scenarioRun])].filter(Boolean);
  const caseId = givenCaseId ?? fixtureRow?.case_id;
  const row = fixtureFor(caseId);
  const isOneCase =
    (!fixtureRow || isDeepStrictEqual(fixtureRow, row)) &&
    runs.every(
      (run) => !isOfOtherCase(run, caseId) && run.scenario === runs[0].scenario,
    );
  const injection = detectForbiddenInjections({
    events: [
      ...(events ?? []),
      ...runs.flatMap((run) => executionInjectionEvidence([], run)),
    ],
    commands: runs.flatMap(({ commands }) => commands ?? []),
    sideEffects: confirmation?.sideEffects ?? null,
  });

  const toolsResult =
    tools === false
      ? null
      : compareExpectedTools({
          ...tools,
          fixtureRow: row,
          caseId,
          callIdHash,
          events,
          executionResult,
        });

  const confirmationResult = confirmation
    ? verifyConfirmationStopPoint({
        ...confirmation,
        caseId,
        callIdHash,
        events,
        executionResult,
      })
    : null;

  const proposalResult = proposal
    ? verifyProposalLifecycle({
        ...proposal,
        caseId,
        callIdHash,
        events,
        executionResult,
      })
    : null;

  const handoffResult = handoff
    ? verifyHandoffLifecycle({
        ...handoff,
        caseId,
        callIdHash,
        events,
        executionResult,
      })
    : null;

  const scenarioResult = checkScenario({
    row,
    run: scenarioRun ?? executionResult,
    callIdHash,
    events,
  });

  const timeline = resolveTimeline({ events, executionResult, callIdHash });
  const cleanTeardown = checkCleanTeardown(timeline.state, callIdHash);
  const evidenceMismatch =
    executionResult?.recordedEvidence &&
    (events === undefined ||
      JSON.stringify(events) !==
        JSON.stringify(executionResult.recordedEvidence));

  const reasons = [
    ...injection.violations.map((v) => v.code),
    ...(isOneCase ? [] : [VERIFICATION_REASONS.CASE_MISMATCH]),
    ...(timeline.insufficientEvidence || evidenceMismatch
      ? [VERIFICATION_REASONS.UNVERIFIABLE_EXECUTION_EVIDENCE]
      : []),
    ...(toolsResult?.reasons ?? []),
    ...(confirmationResult?.reasons ?? []),
    ...(proposalResult?.reasons ?? []),
    ...(handoffResult?.reasons ?? []),
    ...(scenarioResult?.reasons ?? []),
  ];

  if (requireCleanTeardown && !cleanTeardown) {
    reasons.push(VERIFICATION_REASONS.INCOMPLETE_TEARDOWN);
  }

  return makeOutcome(reasons, {
    caseId: caseId ?? null,
    callIdHash: callIdHash ?? null,
    cleanTeardown,
    tools: toolsResult,
    confirmation: confirmationResult,
    proposal: proposalResult,
    handoff: handoffResult,
    ...(scenarioResult && { scenario: scenarioResult }),
    evidenceScope: {
      level: "D1_offline_contract",
      countsAsHostedPass: false,
      countsAsHumanService: false,
    },
  });
}

// What a call has to itself. The same value in two calls means that one of them
// is not a call of its own. IDs that count from the start of each session, like
// the lease or the number of a tool call, are left out.
const OWN_TO_ONE_CALL = [
  "callIdHash",
  "sessionIdHash",
  "providerSessionIdHash",
  "callerChannelIdHash",
  "bridgeIdHash",
  "requestIdHash",
];

/**
 * Judges all calls of a case that describes more than one. `calls` has the
 * `verifyScenarioRun` input of each call: `callIdHash`, `events`, `scenarioRun`
 * or `executionResult`. Every scenario needs one call that passes by itself, and
 * no two of them may share a call, a session, a provider connection, a caller
 * channel, a bridge, a request or, where the case is about two orders, an
 * order. Nothing else is taken from the input, so no check can be left out. The
 * formal result stays `not_run`, and `missing_evidence` says what is open.
 */
export function verifyScenarioCalls({ caseId, calls = [] } = {}) {
  const row = fixtureFor(caseId);
  const scenarios = (row && scenariosOf(row)?.ids) ?? [];
  const results = calls.map((each) => {
    const { callIdHash, events, executionResult, scenarioRun } = each ?? {};
    return verifyScenarioRun({
      caseId,
      callIdHash,
      events,
      executionResult,
      scenarioRun,
    });
  });
  const madeFor = (id) =>
    results.filter(({ scenario }) => scenario?.scenario === id).length;
  const missing = scenarios.filter((id) => madeFor(id) === 0);
  const repeated = scenarios.filter((id) => madeFor(id) > 1);
  const isShared = (valuesOf) => {
    const values = calls.flatMap((each, i) => [
      ...new Set(valuesOf(each ?? {}, results[i]).filter(Boolean)),
    ]);
    return new Set(values).size < values.length;
  };
  const reused = [
    ...OWN_TO_ONE_CALL.filter((key) =>
      isShared(({ callIdHash, events }) => [
        ...(key === "callIdHash" ? [callIdHash] : []),
        ...(events ?? []).map((event) => event?.[key]),
      ]),
    ),
    ...(isShared((_, { scenario }) => [scenario?.bookingIdHash])
      ? ["bookingIdHash"]
      : []),
  ];
  const { UNKNOWN_CASE, MISSING_SCENARIO_CALL } = VERIFICATION_REASONS;
  const { REPEATED_SCENARIO_CALL, REUSED_ACROSS_SCENARIO_CALLS } =
    VERIFICATION_REASONS;
  return makeOutcome(
    [
      ...(scenarios.length ? [] : [UNKNOWN_CASE]),
      ...(missing.length ? [MISSING_SCENARIO_CALL] : []),
      ...(repeated.length ? [REPEATED_SCENARIO_CALL] : []),
      ...(reused.length ? [REUSED_ACROSS_SCENARIO_CALLS] : []),
      ...results.flatMap(({ reasons }) => reasons),
    ],
    {
      caseId: caseId ?? null,
      scenarios,
      missing,
      repeated,
      reused,
      calls: results,
      formal_status: "not_run",
      missing_evidence: [
        ...new Set(
          results.flatMap(({ scenario }) => scenario?.missing_evidence ?? []),
        ),
      ],
      evidenceScope: {
        level: "D1_offline_contract",
        countsAsHostedPass: false,
        countsAsHumanService: false,
      },
    },
  );
}

/**
 * Runs `executeCase` with a strictly read-only event tap, then performs
 * post-hoc `verifyScenarioRun`. Never injects `expected_tools`, text, tools,
 * or synthetic results into `executeCase`.
 */
export async function executeAndVerifyCase(
  executionOptions,
  verificationOptions = {},
) {
  if (!executionOptions || typeof executionOptions !== "object") {
    throw new TypeError("executeAndVerifyCase requires executionOptions");
  }
  const recordedEvents = [];
  const deliveredEvents = [];
  const rawSource = executionOptions.source;
  const tappedSource = rawSource
    ? {
        scenario: rawSource.scenario,
        currentPlayback: (id) => rawSource.currentPlayback(id),
        subscribe(callbacks) {
          return rawSource.subscribe({
            ...callbacks,
            event(observation) {
              const copy = structuredClone(observation);
              const rawIndex = recordedEvents.push(copy) - 1;
              // Only the executor reads the clock and checks the active wait.
              // Index before dispatch so nested callbacks retain source order.
              const accepted = callbacks.event(structuredClone(copy));
              if (accepted !== undefined)
                deliveredEvents[rawIndex] = { copy, rawIndex, accepted };
              return accepted;
            },
          });
        },
      }
    : rawSource;

  const execution = await executeCase({
    ...executionOptions,
    source: tappedSource,
  });
  // Serializable provenance survives structuredClone/JSON, including forbidden
  // raw tap entries. It is diagnostic, not a claim of reducer acceptance.
  execution.recordedEvidence = structuredClone(recordedEvents);
  executorObservations.set(execution, {
    events: deliveredEvents.filter(Boolean),
  });

  const verification = verifyScenarioRun({
    ...verificationOptions,
    caseId: executionOptions.caseId,
    callIdHash: executionOptions.callIdHash,
    events: recordedEvents,
    executionResult: execution,
  });

  return {
    execution,
    recordedEvents,
    verification,
  };
}
