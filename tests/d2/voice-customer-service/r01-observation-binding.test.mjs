import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateAllCases } from "../../../tools/voice-d2-live-provider/scenario-evaluator.mjs";

const case_id = "VA-R01";
const CALL_A = "1".repeat(64);
const CALL_B = "2".repeat(64);
const CONN_A = "a".repeat(64);
const CONN_B = "b".repeat(64);
const TOOL = "search_service_knowledge";
const TOOL_B = "get_booking";
const TURN_A = "turn-1";
const TURN_B = "turn-2";

const run = (events, overrides = {}) =>
  evaluateAllCases({
    selectedCases: [case_id],
    dryRun: false,
    provider: "openai",
    events,
    apiObservations: [],
    ...overrides,
  })[case_id];

function fullCall({
  callId = CALL_A,
  connectionId = CONN_A,
  generation = 1,
  toolName = TOOL,
  turn = TURN_A,
} = {}) {
  return [
    {
      case_id,
      event_type: "argument_delta",
      call_id_sha256: callId,
      connection_sha256: connectionId,
      generation,
      tool_name: toolName,
      provider_turn_sha256: turn,
    },
    {
      case_id,
      event_type: "arguments_complete",
      call_id_sha256: callId,
      connection_sha256: connectionId,
      generation,
      tool_name: toolName,
      provider_turn_sha256: turn,
    },
    {
      case_id,
      event_type: "tool_dispatched",
      call_id_sha256: callId,
      connection_sha256: connectionId,
      generation,
      tool_name: toolName,
      provider_turn_sha256: turn,
    },
    {
      case_id,
      event_type: "tool_result_sent",
      call_id_sha256: callId,
      connection_sha256: connectionId,
      generation,
      tool_name: toolName,
      provider_turn_sha256: turn,
    },
  ];
}

// A real `apiObservations` entry, shaped like api-observer-proxy.mjs's
// projectToolExecutionObservation output: kind/case_id/call_id_sha256/
// generation/tool_name/status_code/outcome.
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

test("a complete, correctly-ordered, single-call record bound to a successful API dispatch passes", () => {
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
  const [delta] = events;
  events.splice(1, 0, { ...delta, elapsed_ms: 1 });
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "pass");
});

test("unrelated noise from other incomplete calls does not block a genuine single-call pass", () => {
  const events = [
    ...fullCall(),
    { case_id, event_type: "tool_dispatched", call_id_sha256: "9".repeat(64) },
    { case_id, event_type: "argument_delta", call_id_sha256: "8".repeat(64) },
  ];
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "pass");
});

test("cross-connection evidence for the same call ID fails instead of passing", () => {
  const events = fullCall();
  events[3] = { ...events[3], connection_sha256: "b".repeat(64) };
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_generation_or_tool_call_identity_conflict",
  );
});

test("cross-generation evidence for the same call ID fails instead of passing", () => {
  const events = fullCall();
  events[2] = { ...events[2], generation: 2 };
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_generation_or_tool_call_identity_conflict",
  );
});

test("cross-tool evidence for the same call ID fails instead of passing", () => {
  const events = fullCall();
  events[2] = { ...events[2], tool_name: "get_booking" };
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_generation_or_tool_call_identity_conflict",
  );
});

test("cross-turn evidence for the same call ID fails instead of passing", () => {
  // Same connection/generation/tool, but the delta's response_id digest
  // differs from arguments_complete/tool_result_sent's -- two different
  // provider turns spliced onto one call digest.
  const events = fullCall();
  events[0] = { ...events[0], provider_turn_sha256: TURN_B };
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_generation_or_tool_call_identity_conflict",
  );
});

test("premature dispatch before arguments_complete fails the dispatch-order invariant", () => {
  const [delta, complete, dispatch, resultSent] = fullCall();
  const events = [delta, dispatch, complete, resultSent];
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a result observed before its own dispatch fails the dispatch-order invariant", () => {
  const [delta, complete, dispatch, resultSent] = fullCall();
  const events = [delta, complete, resultSent, dispatch];
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a stray argument_delta for the same call arriving after its own dispatch fails the dispatch-order invariant", () => {
  const events = fullCall();
  events.push({ ...events[0], elapsed_ms: 1 });
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a duplicate tool_dispatched for the same call is a witnessed violation", () => {
  const events = fullCall();
  events.push({ ...events[2], elapsed_ms: 1 });
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_generation_or_tool_call_identity_conflict",
  );
});

test("a duplicate tool_result_sent for the same call (erroneous double-send) is a witnessed violation", () => {
  const events = fullCall();
  events.push({ ...events[3], elapsed_ms: 1 });
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_generation_or_tool_call_identity_conflict",
  );
});

test("a missing tool_dispatched for the only correlated call stays unverified, not passed or failed", () => {
  const [delta, complete, , resultSent] = fullCall();
  const result = run([delta, complete, resultSent], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("a missing call_id_sha256 correlation on every event stays unverified", () => {
  const events = fullCall().map((event) => {
    const rest = { ...event };
    delete rest.call_id_sha256;
    return rest;
  });
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("stripping connection, generation, tool and turn down to only the call digest stays unverified, not passed (bug reproduction)", () => {
  const events = fullCall().map(
    ({ case_id: c, event_type, call_id_sha256 }) => ({
      case_id: c,
      event_type,
      call_id_sha256,
    }),
  );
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

test("an apiObservations entry for a different connection generation does not satisfy the dispatch binding", () => {
  const result = run(fullCall(), {
    apiObservations: [apiObservationFor({ generation: 2 })],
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

test("a duplicated successful apiObservations entry for the same call is a witnessed violation, not a pass", () => {
  const result = run(fullCall(), {
    apiObservations: [apiObservationFor(), apiObservationFor()],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_or_duplicated_for_call",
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
    "api_dispatch_observation_failed_or_duplicated_for_call",
  );
});

test("an outcome=failed apiObservations entry for the correct call is a witnessed dispatch failure, not a pass", () => {
  const result = run(fullCall(), {
    apiObservations: [apiObservationFor({ outcome: "failed" })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_or_duplicated_for_call",
  );
});

test("a witnessed order violation on one call is not masked by a different call's genuine bound pass in the same case", () => {
  const violatingCall = (() => {
    const [delta, complete, dispatch, resultSent] = fullCall({
      callId: CALL_A,
      connectionId: CONN_A,
      toolName: TOOL,
      turn: TURN_A,
    });
    // Dispatch observed before arguments_complete: a witnessed violation.
    return [delta, dispatch, complete, resultSent];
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

test("a witnessed duplicate dispatch on one call is not masked by a different call's genuine bound pass in the same case", () => {
  const duplicatedCall = (() => {
    const events = fullCall({ callId: CALL_A, connectionId: CONN_A });
    events.push({ ...events[2], elapsed_ms: 1 });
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
    "cross_connection_generation_or_tool_call_identity_conflict",
  );
});

test("Gemini Live stays not_run with the original protocol-boundary reason regardless of event shape", () => {
  const result = run(fullCall(), { provider: "gemini_live" });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "provider_protocol_has_no_arguments_delta");
});
