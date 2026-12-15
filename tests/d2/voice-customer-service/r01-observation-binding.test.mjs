import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateAllCases } from "../../../tools/voice-d2-live-provider/scenario-evaluator.mjs";

// Real contract shapes used by this suite (see tools/voice-d2-live-provider/
// scenario-evaluator.mjs for the citations):
//
// - argument_delta / arguments_complete / tool_result_sent come from
//   apps/voice-media-worker/src/.../native-provider-observation.ts. All three
//   carry call_id_sha256 + connection_sha256; arguments_complete and
//   tool_result_sent also carry tool_name and provider_turn_sha256.
//   argument_delta never carries tool_name; none of the three ever carry a
//   `generation` field (the provider wire has no concept of connection
//   generation -- that is tracked only on the API side).
// - tool_dispatched / api_response_received come from
//   tools/voice-d2-live-provider/live-observation-bridge.mjs's
//   onApiRequest/onApiObservation. They NEVER carry call_id_sha256,
//   connection_sha256 or tool_name -- only correlation_sha256 (the request's
//   call_id_sha256, or a session-scoped fallback) and generation.
// - apiObservations entries come from api-observer-proxy.mjs's
//   projectToolExecutionObservation: kind/case_id/call_id_sha256/tool_name/
//   generation/status_code/outcome.
const case_id = "VA-R01";
const CALL_A = "1".repeat(64);
const CALL_B = "2".repeat(64);
const CONN_A = "a".repeat(64);
const CONN_B = "b".repeat(64);
const TOOL = "search_service_knowledge";
const TOOL_B = "get_booking";
const TURN_A = "turn-1".padEnd(64, "0");
const TURN_B = "turn-2".padEnd(64, "0");

const run = (events, overrides = {}) =>
  evaluateAllCases({
    selectedCases: [case_id],
    dryRun: false,
    provider: "openai",
    events,
    apiObservations: [],
    ...overrides,
  })[case_id];

function delta({ callId = CALL_A, connectionId = CONN_A, turn = TURN_A } = {}) {
  return {
    case_id,
    event_type: "argument_delta",
    call_id_sha256: callId,
    connection_sha256: connectionId,
    provider_turn_sha256: turn,
  };
}

function complete({
  callId = CALL_A,
  connectionId = CONN_A,
  toolName = TOOL,
  turn = TURN_A,
} = {}) {
  return {
    case_id,
    event_type: "arguments_complete",
    call_id_sha256: callId,
    connection_sha256: connectionId,
    tool_name: toolName,
    provider_turn_sha256: turn,
  };
}

function dispatched({ callId = CALL_A, generation = 1 } = {}) {
  return {
    case_id,
    event_type: "tool_dispatched",
    correlation_sha256: callId,
    generation,
  };
}

function apiResponseReceived({ callId = CALL_A, generation = 1 } = {}) {
  return {
    case_id,
    event_type: "api_response_received",
    correlation_sha256: callId,
    generation,
  };
}

function resultSent({
  callId = CALL_A,
  connectionId = CONN_A,
  toolName = TOOL,
  turn = TURN_A,
} = {}) {
  return {
    case_id,
    event_type: "tool_result_sent",
    call_id_sha256: callId,
    connection_sha256: connectionId,
    tool_name: toolName,
    provider_turn_sha256: turn,
  };
}

// The full, correctly-ordered real-shape timeline for one call:
// argument_delta -> arguments_complete -> tool_dispatched ->
// api_response_received -> tool_result_sent.
function fullCall(opts = {}) {
  return [
    delta(opts),
    complete(opts),
    dispatched(opts),
    apiResponseReceived(opts),
    resultSent(opts),
  ];
}

// A real `apiObservations` entry, shaped like api-observer-proxy.mjs's
// projectToolExecutionObservation output: kind/case_id/call_id_sha256/
// tool_name/generation/status_code/outcome.
function apiObservationFor({
  caseIdOverride = case_id,
  callId = CALL_A,
  generation = 1,
  toolName = TOOL,
  statusCode = 200,
  outcome = "ok",
} = {}) {
  return {
    kind: "tool_execution",
    case_id: caseIdOverride,
    call_id_sha256: callId,
    generation,
    tool_name: toolName,
    status_code: statusCode,
    outcome,
  };
}

test("four different calls and connections cannot be spliced into a fake pass (bug reproduction)", () => {
  // Same reproduction as the original defect: each of the four required
  // event types carries a DIFFERENT 64-hex call digest, with apiObservations
  // empty. The old implementation used a whole-case findIndex per event
  // type and any-result-exists check, so it wrongly returned "pass" here.
  const events = [
    { case_id, event_type: "argument_delta", call_id_sha256: "1".repeat(64) },
    {
      case_id,
      event_type: "arguments_complete",
      call_id_sha256: "2".repeat(64),
    },
    { case_id, event_type: "tool_dispatched", call_id_sha256: "3".repeat(64) },
    {
      case_id,
      event_type: "tool_result_sent",
      call_id_sha256: "4".repeat(64),
    },
  ];
  const result = run(events);
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("a complete, correctly-ordered single-call timeline with no API dispatch observation stays not_run, not pass (bug reproduction)", () => {
  // A fully formed, internally-consistent timeline is not proof the call
  // actually reached the backend. Without a bound apiObservations entry the
  // formal dispatch was never witnessed, so this must stay not_run.
  const result = run(fullCall());
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("a complete, correctly-ordered, single-call record bound to a successful API dispatch passes (real bridge marker shapes)", () => {
  // tool_dispatched/api_response_received here carry ONLY correlation_sha256
  // + generation, exactly as live-observation-bridge.mjs actually emits them
  // -- no call_id_sha256, connection_sha256 or tool_name. The fix must bind
  // them to the call through the apiObservations entry's own call_id_sha256,
  // not through a field the bridge never sets.
  const result = run(fullCall(), {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "pass");
  assert.equal(
    result.reason,
    "verified_single_call_argument_delta_gate_before_dispatch_and_result",
  );
  assert.ok(result.subchecks.every((row) => row.passed === true));
});

test("duplicate argument_delta chunks for the same call are normal streaming, not contamination", () => {
  const events = fullCall();
  events.splice(1, 0, { ...events[0], elapsed_ms: 1 });
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "pass");
});

test("unrelated noise from other incomplete calls does not block a genuine single-call pass", () => {
  const events = [
    ...fullCall(),
    {
      case_id,
      event_type: "tool_dispatched",
      correlation_sha256: "9".repeat(64),
      generation: 1,
    },
    { case_id, event_type: "argument_delta", call_id_sha256: "8".repeat(64) },
  ];
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "pass");
});

test("cross-connection evidence for the same call ID fails instead of passing", () => {
  const events = fullCall();
  const resultIdx = events.findIndex(
    (e) => e.event_type === "tool_result_sent",
  );
  events[resultIdx] = { ...events[resultIdx], connection_sha256: CONN_B };
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_or_tool_call_identity_conflict",
  );
});

test("cross-tool evidence for the same call ID fails instead of passing", () => {
  const events = fullCall();
  const resultIdx = events.findIndex(
    (e) => e.event_type === "tool_result_sent",
  );
  events[resultIdx] = { ...events[resultIdx], tool_name: TOOL_B };
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_or_tool_call_identity_conflict",
  );
});

test("cross-turn evidence for the same call ID fails instead of passing", () => {
  // Same connection/tool, but the delta's turn digest differs from
  // arguments_complete/tool_result_sent's -- two different provider turns
  // spliced onto one call digest.
  const events = fullCall();
  events[0] = { ...events[0], provider_turn_sha256: TURN_B };
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_or_tool_call_identity_conflict",
  );
});

test("premature dispatch before arguments_complete fails the dispatch-order invariant (D,P,C,R,S)", () => {
  const [d, c, p, r, s] = fullCall();
  const events = [d, p, c, r, s];
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("api_response_received observed before tool_dispatched fails the dispatch-order invariant", () => {
  const [d, c, p, r, s] = fullCall();
  const events = [d, c, r, p, s];
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("tool_result_sent observed before api_response_received fails the dispatch-order invariant", () => {
  const [d, c, p, r, s] = fullCall();
  const events = [d, c, p, s, r];
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a result observed before its own dispatch fails the dispatch-order invariant", () => {
  const [d, c, p, r, s] = fullCall();
  const events = [d, c, s, p, r];
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a stray argument_delta for the same call arriving after the full lifecycle fails the dispatch-order invariant", () => {
  const events = fullCall();
  events.push({ ...events[0], elapsed_ms: 1 });
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a duplicate tool_dispatched bridge marker for the same call is a witnessed violation, not a pass", () => {
  const events = fullCall();
  const dispatchIdx = events.findIndex(
    (e) => e.event_type === "tool_dispatched",
  );
  events.push({ ...events[dispatchIdx], elapsed_ms: 1 });
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("a duplicate api_response_received bridge marker for the same call is a witnessed violation, not a pass", () => {
  const events = fullCall();
  const responseIdx = events.findIndex(
    (e) => e.event_type === "api_response_received",
  );
  events.push({ ...events[responseIdx], elapsed_ms: 1 });
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("a duplicate tool_result_sent for the same call (erroneous double-send) is a witnessed violation", () => {
  const events = fullCall();
  const resultIdx = events.findIndex(
    (e) => e.event_type === "tool_result_sent",
  );
  events.push({ ...events[resultIdx], elapsed_ms: 1 });
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_or_tool_call_identity_conflict",
  );
});

test("a missing tool_dispatched marker for the only correlated call stays unverified, not passed or failed", () => {
  const [d, c, , r, s] = fullCall();
  const result = run([d, c, r, s], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("a missing api_response_received marker for the only correlated call stays unverified, not passed or failed", () => {
  const [d, c, p, , s] = fullCall();
  const result = run([d, c, p, s], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("a missing call_id_sha256 correlation on every provider-wire event stays unverified", () => {
  const events = fullCall().map((event) => {
    if (event.call_id_sha256 === undefined) return event;
    const rest = { ...event };
    delete rest.call_id_sha256;
    return rest;
  });
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("stripping connection and turn down to only the call digest stays unverified, not passed (bug reproduction)", () => {
  const events = fullCall().map((event) => {
    if (event.call_id_sha256 === undefined) return event;
    const { case_id: c, event_type, call_id_sha256 } = event;
    return { case_id: c, event_type, call_id_sha256 };
  });
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("an apiObservations entry for a different case_id does not satisfy the dispatch binding", () => {
  const result = run(fullCall(), {
    apiObservations: [apiObservationFor({ caseIdOverride: "VA-R03" })],
  });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("an apiObservations entry for a different call_id_sha256 does not satisfy the dispatch binding", () => {
  const result = run(fullCall(), {
    apiObservations: [apiObservationFor({ callId: CALL_B })],
  });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("an apiObservations entry for a different tool name does not satisfy the dispatch binding", () => {
  const result = run(fullCall(), {
    apiObservations: [apiObservationFor({ toolName: TOOL_B })],
  });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("a bridge marker generation that does not match the bound apiObservations entry's generation stays unverified, not passed", () => {
  // The bridge's own tool_dispatched/api_response_received generation must
  // match the apiObservations entry it is supposedly witnessing for -- a
  // mismatch means the markers are not actually proven to belong to this
  // dispatch, even though the call_id_sha256 correlation lines up.
  const events = fullCall({ generation: 2 });
  const result = run(events, {
    apiObservations: [apiObservationFor({ generation: 1 })],
  });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("a duplicated successful apiObservations entry for the same call is a witnessed violation, not a pass", () => {
  const result = run(fullCall(), {
    apiObservations: [apiObservationFor(), apiObservationFor()],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("a status_code=500 apiObservations entry for the correct call is a witnessed dispatch failure, not a pass", () => {
  const result = run(fullCall(), {
    apiObservations: [
      apiObservationFor({ statusCode: 500, outcome: "unknown" }),
    ],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("an outcome=failed apiObservations entry for the correct call is a witnessed dispatch failure, not a pass", () => {
  const result = run(fullCall(), {
    apiObservations: [apiObservationFor({ outcome: "failed" })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("a witnessed order violation on one call is not masked by a different call's genuine bound pass in the same case", () => {
  const violatingCall = (() => {
    const [d, c, p, r, s] = fullCall({ callId: CALL_A, connectionId: CONN_A });
    // Dispatch observed before arguments_complete: a witnessed violation.
    return [d, p, c, r, s];
  })();
  const cleanCall = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    toolName: TOOL_B,
    turn: TURN_B,
  });
  const events = [...violatingCall, ...cleanCall];
  const result = run(events, {
    apiObservations: [
      apiObservationFor({ callId: CALL_A }),
      apiObservationFor({ callId: CALL_B, toolName: TOOL_B }),
    ],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a witnessed duplicate dispatch marker on one call is not masked by a different call's genuine bound pass in the same case", () => {
  const duplicatedCall = (() => {
    const events = fullCall({ callId: CALL_A, connectionId: CONN_A });
    const dispatchIdx = events.findIndex(
      (e) => e.event_type === "tool_dispatched",
    );
    events.push({ ...events[dispatchIdx], elapsed_ms: 1 });
    return events;
  })();
  const cleanCall = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    toolName: TOOL_B,
    turn: TURN_B,
  });
  const events = [...duplicatedCall, ...cleanCall];
  const result = run(events, {
    apiObservations: [
      apiObservationFor({ callId: CALL_A }),
      apiObservationFor({ callId: CALL_B, toolName: TOOL_B }),
    ],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("a witnessed failed API dispatch on an incomplete call (no tool_result_sent) is not masked by a different call's genuine bound pass", () => {
  // Finding: a violation must surface even when the violating call's
  // provider-side timeline is itself incomplete -- a missing final stage on
  // the broken call must never let a parallel clean call paper over it.
  const incompleteViolatingCall = (() => {
    const [d, c] = fullCall({ callId: CALL_A, connectionId: CONN_A });
    return [d, c];
  })();
  const cleanCall = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    toolName: TOOL_B,
    turn: TURN_B,
  });
  const events = [...incompleteViolatingCall, ...cleanCall];
  const result = run(events, {
    apiObservations: [
      apiObservationFor({
        callId: CALL_A,
        statusCode: 500,
        outcome: "unknown",
      }),
      apiObservationFor({ callId: CALL_B, toolName: TOOL_B }),
    ],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("a witnessed duplicated successful dispatch on an incomplete call (no tool_result_sent) is not masked by a different call's genuine bound pass", () => {
  const incompleteViolatingCall = (() => {
    const [d, c] = fullCall({ callId: CALL_A, connectionId: CONN_A });
    return [d, c];
  })();
  const cleanCall = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    toolName: TOOL_B,
    turn: TURN_B,
  });
  const events = [...incompleteViolatingCall, ...cleanCall];
  const result = run(events, {
    apiObservations: [
      apiObservationFor({ callId: CALL_A }),
      apiObservationFor({ callId: CALL_A }),
      apiObservationFor({ callId: CALL_B, toolName: TOOL_B }),
    ],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("Gemini Live stays not_run with the original protocol-boundary reason regardless of event shape", () => {
  const result = run(fullCall(), { provider: "gemini_live" });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "provider_protocol_has_no_arguments_delta");
});
