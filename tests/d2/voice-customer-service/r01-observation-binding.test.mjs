import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { evaluateAllCases } from "../../../tools/voice-d2-live-provider/scenario-evaluator.mjs";

// Real contract shapes used by this suite (see tools/voice-d2-live-provider/
// scenario-evaluator.mjs for the citations):
//
// - argument_delta / arguments_complete / tool_result_sent come from
//   apps/voice-media-worker/src/.../native-provider-observation.ts. All
//   three carry call_id_sha256 + connection_sha256 + a strictly increasing
//   per-connection `sequence` + provider_turn_sha256 (hex digest).
//   arguments_complete and tool_result_sent also carry tool_name;
//   argument_delta never carries tool_name. None of the three ever carry a
//   `generation` field (the provider wire has no concept of connection
//   generation -- that is tracked only on the API side).
// - tool_dispatched / api_response_received come from
//   tools/voice-d2-live-provider/live-observation-bridge.mjs's
//   onApiRequest/onApiObservation. They NEVER carry call_id_sha256,
//   connection_sha256, tool_name or `sequence` -- only correlation_sha256
//   (the request's call_id_sha256, or a session-scoped fallback) and an
//   OPTIONAL generation (present only when the request carried a genuine
//   positive-integer providerConnectionGeneration).
// - apiObservations entries come from api-observer-proxy.mjs's
//   projectToolExecutionObservation: kind/case_id/call_id_sha256/tool_name/
//   generation/provider_turn_sha256/status_code/outcome. `generation` and
//   `provider_turn_sha256` are present only when the real request carried a
//   genuine positive providerConnectionGeneration / a genuine turn id (never
//   the per-call `resp_${callId}` default).
function digest(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function omit(event, ...keys) {
  const rest = { ...event };
  for (const key of keys) delete rest[key];
  return rest;
}

const case_id = "VA-R01";
const CALL_A = "1".repeat(64);
const CALL_B = "2".repeat(64);
const CONN_A = "a".repeat(64);
const CONN_B = "b".repeat(64);
const TOOL = "search_service_knowledge";
const TOOL_B = "get_booking";
const TURN_A = digest("provider-turn-a");
const TURN_B = digest("provider-turn-b");
const API_TURN_A = digest("api-turn-a");
const API_TURN_B = digest("api-turn-b");
const SESSION_A = digest("session-a");

const run = (events, overrides = {}) =>
  evaluateAllCases({
    selectedCases: [case_id],
    dryRun: false,
    provider: "openai",
    events,
    apiObservations: [],
    ...overrides,
  })[case_id];

// native-provider-observation.ts's emit() always stamps the connection's
// own fixed `provider` ("openai" here -- VA-R01 only ever reaches
// evaluateArgumentDispatchBinding for a non-gemini_live run) on every wire
// row. Declared here so every factory below defaults to the SAME genuine
// value without each call site having to repeat it.
const PROVIDER = "openai";

function delta({
  callId = CALL_A,
  connectionId = CONN_A,
  turn = TURN_A,
  sequence = 1,
  provider = PROVIDER,
} = {}) {
  return {
    case_id,
    event_type: "argument_delta",
    call_id_sha256: callId,
    connection_sha256: connectionId,
    provider_turn_sha256: turn,
    sequence,
    ...(provider !== undefined ? { provider } : {}),
  };
}

function complete({
  callId = CALL_A,
  connectionId = CONN_A,
  toolName = TOOL,
  turn = TURN_A,
  sequence = 3,
  provider = PROVIDER,
} = {}) {
  return {
    case_id,
    event_type: "arguments_complete",
    call_id_sha256: callId,
    connection_sha256: connectionId,
    tool_name: toolName,
    provider_turn_sha256: turn,
    sequence,
    ...(provider !== undefined ? { provider } : {}),
  };
}

function dispatched({ callId = CALL_A, generation = 1 } = {}) {
  return {
    case_id,
    event_type: "tool_dispatched",
    correlation_sha256: callId,
    ...(generation !== undefined ? { generation } : {}),
  };
}

function apiResponseReceived({ callId = CALL_A, generation = 1 } = {}) {
  return {
    case_id,
    event_type: "api_response_received",
    correlation_sha256: callId,
    ...(generation !== undefined ? { generation } : {}),
  };
}

function resultSent({
  callId = CALL_A,
  connectionId = CONN_A,
  toolName = TOOL,
  turn = TURN_A,
  sequence = 5,
  provider = PROVIDER,
} = {}) {
  return {
    case_id,
    event_type: "tool_result_sent",
    call_id_sha256: callId,
    connection_sha256: connectionId,
    tool_name: toolName,
    provider_turn_sha256: turn,
    sequence,
    ...(provider !== undefined ? { provider } : {}),
  };
}

// native-provider-observation.ts's connection-lifecycle rows
// (provider_connected/provider_disconnected/response_create) never carry
// call_id_sha256, tool_name or event_id_sha256 -- only connection_sha256 and
// the same per-connection `sequence` counter every other row shares.
function providerConnected({ connectionId = CONN_A, sequence = 1 } = {}) {
  return {
    case_id,
    event_type: "provider_connected",
    connection_sha256: connectionId,
    sequence,
  };
}

function responseCreate({ connectionId = CONN_A, sequence = 6 } = {}) {
  return {
    case_id,
    event_type: "response_create",
    connection_sha256: connectionId,
    sequence,
  };
}

function providerDisconnected({
  connectionId = CONN_A,
  sequence = 7,
  termination = "close",
} = {}) {
  return {
    case_id,
    event_type: "provider_disconnected",
    connection_sha256: connectionId,
    sequence,
    termination,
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
// tool_name/generation/provider_turn_sha256/status_code/outcome.
function apiObservationFor({
  caseIdOverride = case_id,
  callId = CALL_A,
  generation = 1,
  toolName = TOOL,
  turn = API_TURN_A,
  statusCode = 200,
  outcome = "ok",
  errorCode,
  sessionHash,
} = {}) {
  return {
    kind: "tool_execution",
    case_id: caseIdOverride,
    call_id_sha256: callId,
    ...(generation !== undefined ? { generation } : {}),
    tool_name: toolName,
    ...(turn !== undefined ? { provider_turn_sha256: turn } : {}),
    status_code: statusCode,
    outcome,
    ...(errorCode !== undefined ? { error_code: errorCode } : {}),
    ...(sessionHash !== undefined ? { session_sha256: sessionHash } : {}),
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
  events.splice(1, 0, { ...events[0], sequence: 2, elapsed_ms: 1 });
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
  events.push({ ...events[0], sequence: 4, elapsed_ms: 1 });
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
    const { case_id: c, event_type, call_id_sha256, sequence } = event;
    return { case_id: c, event_type, call_id_sha256, sequence };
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

test("omitting providerConnectionGeneration on all three of P, R and the apiObservations entry stays unverified, not passed (finding 2)", () => {
  // A dispatch that never recorded a genuine connection generation is not
  // proof that the SAME generation was witnessed -- "both sides omitted it"
  // must never be treated as a match. Built by hand (not via the
  // dispatched()/apiResponseReceived() helpers' default params, which would
  // substitute generation=1 for an explicit `undefined`) so `generation` is
  // genuinely absent on P and R, exactly like a real request whose
  // trustedContext never carried a providerConnectionGeneration.
  const [d, c, , , s] = fullCall();
  const pNoGen = {
    case_id,
    event_type: "tool_dispatched",
    correlation_sha256: CALL_A,
  };
  const rNoGen = {
    case_id,
    event_type: "api_response_received",
    correlation_sha256: CALL_A,
  };
  const obsNoGen = apiObservationFor();
  delete obsNoGen.generation;
  const result = run([d, c, pNoGen, rNoGen, s], {
    apiObservations: [obsNoGen],
  });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("an apiObservations entry with no genuine provider_turn_sha256 (the resp_${callId} default) stays unverified, not passed (finding 2)", () => {
  // api-observer-proxy.mjs never hashes the per-call `resp_${callId}`
  // default as a turn id; an apiObservations entry missing its own
  // provider_turn_sha256 must never satisfy the dispatch binding. Deleted
  // after construction (not passed as `turn: undefined`) since the
  // helper's default parameter would otherwise substitute API_TURN_A for an
  // explicit `undefined`.
  const obsNoTurn = apiObservationFor();
  delete obsNoTurn.provider_turn_sha256;
  const result = run(fullCall(), {
    apiObservations: [obsNoTurn],
  });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("removing only D.connection_sha256 (one event, not the whole group) stays unverified, not passed (finding 2)", () => {
  const events = fullCall();
  const deltaIdx = events.findIndex((e) => e.event_type === "argument_delta");
  events[deltaIdx] = omit(events[deltaIdx], "connection_sha256");
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("removing only S.provider_turn_sha256 (one event, not the whole group) stays unverified, not passed (finding 2)", () => {
  const events = fullCall();
  const resultIdx = events.findIndex(
    (e) => e.event_type === "tool_result_sent",
  );
  events[resultIdx] = omit(events[resultIdx], "provider_turn_sha256");
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("removing only C.tool_name (one event, not the whole group) stays unverified, not passed (finding 2)", () => {
  const events = fullCall();
  const completeIdx = events.findIndex(
    (e) => e.event_type === "arguments_complete",
  );
  events[completeIdx] = omit(events[completeIdx], "tool_name");
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("removing `sequence` from every provider-wire event stays unverified, not passed (finding 2)", () => {
  const events = fullCall().map((event) =>
    event.sequence === undefined ? event : omit(event, "sequence"),
  );
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("tool_result_sent emitted with no bound tool_name/turn (MAX_BINDINGS eviction shape) stays unverified, not passed (finding 2)", () => {
  // native-provider-observation.ts's `sent()` emits tool_result_sent with no
  // tool_name/provider_turn_sha256 when the call id's binding was evicted
  // (MAX_BINDINGS) or never recorded -- arguments_complete for the SAME call
  // id can still carry both. A group-wide Set over non-undefined values
  // would wrongly borrow arguments_complete's values for this result.
  const events = fullCall();
  const resultIdx = events.findIndex(
    (e) => e.event_type === "tool_result_sent",
  );
  events[resultIdx] = omit(
    events[resultIdx],
    "tool_name",
    "provider_turn_sha256",
  );
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("swapping D and C's own `sequence` values fails even though array order is unchanged (finding 2)", () => {
  // `sequence` is the authoritative per-connection ordering signal; array
  // position alone must never be trusted when the events' own sequence
  // numbers disagree with it.
  const events = fullCall();
  const deltaIdx = events.findIndex((e) => e.event_type === "argument_delta");
  const completeIdx = events.findIndex(
    (e) => e.event_type === "arguments_complete",
  );
  const deltaSeq = events[deltaIdx].sequence;
  const completeSeq = events[completeIdx].sequence;
  events[deltaIdx] = { ...events[deltaIdx], sequence: completeSeq };
  events[completeIdx] = { ...events[completeIdx], sequence: deltaSeq };
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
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
      apiObservationFor({
        callId: CALL_B,
        toolName: TOOL_B,
        turn: API_TURN_B,
      }),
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
      apiObservationFor({
        callId: CALL_B,
        toolName: TOOL_B,
        turn: API_TURN_B,
      }),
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
      apiObservationFor({
        callId: CALL_B,
        toolName: TOOL_B,
        turn: API_TURN_B,
      }),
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
      apiObservationFor({
        callId: CALL_B,
        toolName: TOOL_B,
        turn: API_TURN_B,
      }),
    ],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

// --- Finding 1: no delta witnessed for the call still ended up "pass" ---

test("[C,P,R,S] with no argument_delta at all for the call stays unverified, not passed (finding 1)", () => {
  const [, c, p, r, s] = fullCall();
  const result = run([c, p, r, s], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("a delta for a DIFFERENT call followed by [C,P,R,S] for this call stays unverified, not passed (finding 1)", () => {
  // A genuinely different connection can never share the SAME wire turn
  // digest as CONN_A/TURN_A (native-provider-observation.ts's wire turn is
  // hash(connection:response_id)) -- give this unrelated call its own
  // connection's own turn so this test stays about the missing delta for
  // THIS call, not a (correctly rejected) cross-connection turn collision.
  const otherCallDelta = delta({
    callId: CALL_B,
    connectionId: CONN_B,
    turn: TURN_B,
  });
  const [, c, p, r, s] = fullCall();
  const result = run([otherCallDelta, c, p, r, s], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("multiple argument_delta chunks before arguments_complete remain a valid positive case (finding 1 regression guard)", () => {
  const [d, c, p, r, s] = fullCall();
  const extraDelta = { ...d, sequence: 2 };
  const result = run([d, extraDelta, c, p, r, s], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "pass");
});

// --- Finding 3: premature dispatch hidden by a missing later stage ---

test("[D,P,C,R] (no tool_result_sent) fails the dispatch-order invariant instead of staying not_run (finding 3)", () => {
  const [d, c, p, r] = fullCall();
  const result = run([d, p, c, r], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("[D,P,C] (no api_response_received or tool_result_sent) fails the dispatch-order invariant instead of staying not_run (finding 3)", () => {
  const [d, c, p] = fullCall();
  const result = run([d, p, c], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("[D,P,C] followed by a clean call B and its API observation still fails the whole case (finding 3)", () => {
  const [d, c, p] = fullCall({ callId: CALL_A, connectionId: CONN_A });
  const violatingCall = [d, p, c];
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
      apiObservationFor({
        callId: CALL_B,
        toolName: TOOL_B,
        turn: API_TURN_B,
      }),
    ],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("[D,C,R,P] (api_response_received before tool_dispatched, no tool_result_sent) fails instead of staying not_run (finding 3)", () => {
  const [d, c, p, r] = fullCall();
  const result = run([d, c, r, p], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("[D,C,S,P] (tool_result_sent before tool_dispatched, no api_response_received) fails instead of staying not_run (finding 3)", () => {
  const [d, c, p, , s] = fullCall();
  const result = run([d, c, s, p], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("[C,D,P,R,S] (delta after complete) with empty apiObservations fails and never reports an unverified subcheck as passed (finding 3)", () => {
  const [d, c, p, r, s] = fullCall();
  const result = run([c, d, p, r, s]);
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
  const apiDispatchCheck = result.subchecks.find(
    (row) => row.name === "bound_successful_api_dispatch_observation",
  );
  assert.equal(
    apiDispatchCheck.passed,
    false,
    "must not claim a bound successful API dispatch was observed when apiObservations was empty",
  );
});

// --- Finding 4: a second dispatch for the same call skipped by tool/generation filtering ---

test("a second apiObservations entry for the same call under a DIFFERENT tool_name is a witnessed ambiguity, not a pass (finding 4)", () => {
  const ambiguousObs = {
    ...apiObservationFor(),
    tool_name: TOOL_B,
  };
  const result = run(fullCall(), {
    apiObservations: [apiObservationFor(), ambiguousObs],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("a second tool_dispatched marker for the same call under a DIFFERENT generation is a witnessed duplicate, not a pass (finding 4)", () => {
  const [d, c, p, r, s] = fullCall();
  const extraDispatch = { ...p, generation: 2 };
  const result = run([d, extraDispatch, c, p, r, s], {
    apiObservations: [apiObservationFor({ generation: 1 })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

// --- Codex round-4 reopen, finding 1: a missing delta (or a sibling row's
// missing fields) must only block a PASS, never swallow an
// already-witnessed duplicate-dispatch, order-violation, or failed-API
// check for the stages that ARE present. ---

test("[P,C,R,S] with no argument_delta at all: dispatch observed before complete fails instead of staying not_run (finding 1, round 4)", () => {
  const [, c, p, r, s] = fullCall();
  const result = run([p, c, r, s], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("[P,C,R,S] with no delta is not masked by a different call's genuine bound pass in the same case (finding 1, round 4)", () => {
  const [, c, p, r, s] = fullCall({ callId: CALL_A, connectionId: CONN_A });
  const violatingCall = [p, c, r, s];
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
      apiObservationFor({
        callId: CALL_B,
        toolName: TOOL_B,
        turn: API_TURN_B,
      }),
    ],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("[C,P,R,P,R,S] with no delta: a duplicated dispatch/response for the call fails instead of staying not_run (finding 1, round 4)", () => {
  const [, c, p, r, s] = fullCall();
  const result = run(
    [c, p, r, { ...p, elapsed_ms: 1 }, { ...r, elapsed_ms: 1 }, s],
    {
      apiObservations: [apiObservationFor(), apiObservationFor()],
    },
  );
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("[C,P,R,S] with no delta: a rejected apiObservations outcome fails instead of staying not_run (finding 1, round 4)", () => {
  const [, c, p, r, s] = fullCall();
  const result = run([c, p, r, s], {
    apiObservations: [apiObservationFor({ outcome: "rejected" })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("[C,P,R,S] with a rejected apiObservations outcome and no delta is not masked by a different call's genuine bound pass (finding 1, round 4)", () => {
  const [, c, p, r, s] = fullCall({ callId: CALL_A, connectionId: CONN_A });
  const violatingCall = [c, p, r, s];
  const cleanCall = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    toolName: TOOL_B,
    turn: TURN_B,
  });
  const events = [...violatingCall, ...cleanCall];
  const result = run(events, {
    apiObservations: [
      apiObservationFor({ callId: CALL_A, outcome: "rejected" }),
      apiObservationFor({
        callId: CALL_B,
        toolName: TOOL_B,
        turn: API_TURN_B,
      }),
    ],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("[D,P,C,R] fails the dispatch-order invariant; appending a genuine tool_result_sent missing tool_name/turn (MAX_BINDINGS eviction shape) still fails, not not_run (finding 1, round 4, minimal equivalent of the 512-eviction repro)", () => {
  const [d, c, p, r, s] = fullCall();
  const brokenS = omit(s, "tool_name", "provider_turn_sha256");
  const withoutS = run([d, p, c, r], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(withoutS.status, "fail");
  assert.equal(
    withoutS.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
  const withBrokenS = run([d, p, c, r, brokenS], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(withBrokenS.status, "fail");
  assert.equal(
    withBrokenS.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

// --- Codex round-4 reopen, finding 2: a genuine error_code on an
// apiObservations entry is a witnessed dispatch failure even when
// status_code/outcome otherwise look successful. ---

test("an apiObservations entry with HTTP 200, outcome=needs_input and a genuine error_code (LOCATION_AMBIGUOUS) fails instead of passing (finding 2, round 4)", () => {
  const result = run(fullCall(), {
    apiObservations: [
      apiObservationFor({
        outcome: "needs_input",
        errorCode: "LOCATION_AMBIGUOUS",
      }),
    ],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("an apiObservations entry with outcome=needs_input and NO error_code still passes (finding 2, round 4 regression guard)", () => {
  const result = run(fullCall(), {
    apiObservations: [apiObservationFor({ outcome: "needs_input" })],
  });
  assert.equal(result.status, "pass");
});

test("a genuine error_code on one call's apiObservations entry is not masked by a different call's genuine bound pass (finding 2, round 4)", () => {
  const violatingCall = fullCall({ callId: CALL_A, connectionId: CONN_A });
  const cleanCall = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    toolName: TOOL_B,
    turn: TURN_B,
  });
  const events = [...violatingCall, ...cleanCall];
  const result = run(events, {
    apiObservations: [
      apiObservationFor({
        callId: CALL_A,
        outcome: "needs_input",
        errorCode: "LOCATION_AMBIGUOUS",
      }),
      apiObservationFor({
        callId: CALL_B,
        toolName: TOOL_B,
        turn: API_TURN_B,
      }),
    ],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

// --- Codex round-4 reopen, finding 3: digests must be genuine 64-hex
// sha256 output (not merely non-empty), `sequence` must be a positive
// integer, and same-rank events (multiple deltas) must still have their
// own `sequence` agree with witnessed order. ---

test('an apiObservations entry with a non-hex provider_turn_sha256 (e.g. "turn-1") stays unverified, not passed (finding 3, round 4)', () => {
  const result = run(fullCall(), {
    apiObservations: [apiObservationFor({ turn: "turn-1" })],
  });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("D/C/S sharing a single space as connection_sha256 (non-empty but not a hex digest) stays unverified, not passed (finding 3, round 4)", () => {
  const events = fullCall().map((event) =>
    event.connection_sha256 !== undefined
      ? { ...event, connection_sha256: " " }
      : event,
  );
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("D/C/S sharing a single space as provider_turn_sha256 (non-empty but not a hex digest) stays unverified, not passed (finding 3, round 4)", () => {
  const events = fullCall().map((event) =>
    event.provider_turn_sha256 !== undefined
      ? { ...event, provider_turn_sha256: " " }
      : event,
  );
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("D.sequence=0 is not a positive sequence and stays unverified, not passed (finding 3, round 4)", () => {
  const events = fullCall();
  const deltaIdx = events.findIndex((e) => e.event_type === "argument_delta");
  events[deltaIdx] = { ...events[deltaIdx], sequence: 0 };
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("two argument_delta chunks with genuinely increasing own sequence numbers (2,3) stay a valid positive case (finding 3, round 4 baseline)", () => {
  const [d, c, p, r, s] = fullCall();
  const d1 = { ...d, sequence: 2 };
  const d2 = { ...d, sequence: 3 };
  const cSeq = { ...c, sequence: 4 };
  const sSeq = { ...s, sequence: 5 };
  const result = run([d1, d2, cSeq, p, r, sSeq], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "pass");
});

test("two argument_delta chunks with swapped own sequence numbers (3,2 instead of 2,3) fail even though array order is unchanged (finding 3, round 4)", () => {
  const [d, c, p, r, s] = fullCall();
  const d1 = { ...d, sequence: 3 };
  const d2 = { ...d, sequence: 2 };
  const cSeq = { ...c, sequence: 4 };
  const sSeq = { ...s, sequence: 5 };
  const result = run([d1, d2, cSeq, p, r, sSeq], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("two argument_delta chunks sharing the identical sequence number (not strictly increasing) fail (finding 3, round 4)", () => {
  const [d, c, p, r, s] = fullCall();
  const d1 = { ...d, sequence: 2 };
  const d2 = { ...d, sequence: 2 };
  const cSeq = { ...c, sequence: 4 };
  const sSeq = { ...s, sequence: 5 };
  const result = run([d1, d2, cSeq, p, r, sSeq], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

// --- Codex round-5 reopen, finding 1: a call group with no provider-wire
// row at all (only tool_dispatched/api_response_received + apiObservations)
// must still be judged, not silently dropped by the byCall grouping. ---

test("duplicated apiObservations for a call with no provider-wire row at all fails, not not_run (finding 1, round 5)", () => {
  const [, , p, r] = fullCall();
  const result = run([p, r, { ...p, elapsed_ms: 1 }, { ...r, elapsed_ms: 1 }], {
    apiObservations: [apiObservationFor(), apiObservationFor()],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("a duplicated apiObservations entry with no D/C/S at all fails and is not masked by adding a clean call B (finding 1, round 5)", () => {
  const [, , p, r] = fullCall({ callId: CALL_A, connectionId: CONN_A });
  const cleanCall = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    toolName: TOOL_B,
    turn: TURN_B,
  });
  const events = [
    p,
    r,
    { ...p, elapsed_ms: 1 },
    { ...r, elapsed_ms: 1 },
    ...cleanCall,
  ];
  const result = run(events, {
    apiObservations: [
      apiObservationFor({ callId: CALL_A }),
      apiObservationFor({ callId: CALL_A }),
      apiObservationFor({
        callId: CALL_B,
        toolName: TOOL_B,
        turn: API_TURN_B,
      }),
    ],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("api_response_received before tool_dispatched with no D/C/S at all fails, not not_run (finding 1, round 5)", () => {
  const [, , p, r] = fullCall();
  const result = run([r, p], { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("api_response_received before tool_dispatched with no D/C/S at all is not masked by adding a clean call B (finding 1, round 5)", () => {
  const [, , p, r] = fullCall({ callId: CALL_A, connectionId: CONN_A });
  const cleanCall = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    toolName: TOOL_B,
    turn: TURN_B,
  });
  const events = [r, p, ...cleanCall];
  const result = run(events, {
    apiObservations: [
      apiObservationFor({ callId: CALL_A }),
      apiObservationFor({
        callId: CALL_B,
        toolName: TOOL_B,
        turn: API_TURN_B,
      }),
    ],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a single clean [tool_dispatched, api_response_received] with no D/C/S stays not_run, and unrelated noise does not block a clean call B (finding 1, round 5)", () => {
  const [, , p, r] = fullCall({ callId: CALL_A, connectionId: CONN_A });
  const cleanCall = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    toolName: TOOL_B,
    turn: TURN_B,
  });
  const events = [p, r, ...cleanCall];
  const result = run(events, {
    apiObservations: [
      apiObservationFor({ callId: CALL_A }),
      apiObservationFor({
        callId: CALL_B,
        toolName: TOOL_B,
        turn: API_TURN_B,
      }),
    ],
  });
  assert.equal(result.status, "pass");
});

// --- Codex round-5 reopen, finding 2: a row missing ONLY `sequence` (but
// still carrying its own tool_name/connection/turn) must not hide an
// already-witnessed failed dispatch or cross-connection conflict. ---

test("a genuine error_code is a witnessed dispatch failure even when the complete row is missing only `sequence` (finding 2a, round 5)", () => {
  const events = fullCall().slice(0, 4); // [D, C, P, R], no S
  const completeIdx = events.findIndex(
    (e) => e.event_type === "arguments_complete",
  );
  events[completeIdx] = omit(events[completeIdx], "sequence");
  const result = run(events, {
    apiObservations: [
      apiObservationFor({
        outcome: "needs_input",
        errorCode: "LOCATION_AMBIGUOUS",
      }),
    ],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("a genuine error_code with the complete row missing `sequence` is not masked by adding a clean call B (finding 2a, round 5)", () => {
  const violatingCall = fullCall({
    callId: CALL_A,
    connectionId: CONN_A,
  }).slice(0, 4);
  const completeIdx = violatingCall.findIndex(
    (e) => e.event_type === "arguments_complete",
  );
  violatingCall[completeIdx] = omit(violatingCall[completeIdx], "sequence");
  const cleanCall = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    toolName: TOOL_B,
    turn: TURN_B,
  });
  const events = [...violatingCall, ...cleanCall];
  const result = run(events, {
    apiObservations: [
      apiObservationFor({
        callId: CALL_A,
        outcome: "needs_input",
        errorCode: "LOCATION_AMBIGUOUS",
      }),
      apiObservationFor({
        callId: CALL_B,
        toolName: TOOL_B,
        turn: API_TURN_B,
      }),
    ],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("a tool_result_sent from a different connection (cross-connection conflict) fails even though it lacks tool_name/turn (finding 2b, round 5)", () => {
  const [d, c, p, r, s] = fullCall();
  const crossConnS = { ...s, connection_sha256: CONN_B };
  const brokenCrossConnS = omit(
    crossConnS,
    "tool_name",
    "provider_turn_sha256",
  );
  const result = run([d, c, p, r, brokenCrossConnS], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_or_tool_call_identity_conflict",
  );
});

test("a tool_result_sent from a different connection is a conflict even at a sequence number that would otherwise look mis-ordered (finding 2b, round 5)", () => {
  const [d, c, p, r, s] = fullCall();
  const crossConnS = omit(
    { ...s, connection_sha256: CONN_B, sequence: 2 },
    "tool_name",
    "provider_turn_sha256",
  );
  const result = run([d, c, p, r, crossConnS], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_or_tool_call_identity_conflict",
  );
});

// --- Codex round-5 reopen, finding 3: invalid (zero) sequence values must
// never be compared as if they were real ordering signals, and the
// session-scoped correlation fallback must never be treated as proof of
// binding to a same-named call. ---

test("C.sequence=0 (invalid, not missing) stays not_run instead of a false order-violation fail (finding 3a, round 5)", () => {
  const events = fullCall();
  const completeIdx = events.findIndex(
    (e) => e.event_type === "arguments_complete",
  );
  events[completeIdx] = { ...events[completeIdx], sequence: 0 };
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("S.sequence=0 (invalid, not missing) stays not_run instead of a false order-violation fail (finding 3a, round 5)", () => {
  const events = fullCall();
  const resultIdx = events.findIndex(
    (e) => e.event_type === "tool_result_sent",
  );
  events[resultIdx] = { ...events[resultIdx], sequence: 0 };
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("C.sequence=0 with a clean call B added: no false fail propagates, B's own pass stands (finding 3a, round 5)", () => {
  const violatingCall = fullCall({ callId: CALL_A, connectionId: CONN_A });
  const completeIdx = violatingCall.findIndex(
    (e) => e.event_type === "arguments_complete",
  );
  violatingCall[completeIdx] = { ...violatingCall[completeIdx], sequence: 0 };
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
      apiObservationFor({
        callId: CALL_B,
        toolName: TOOL_B,
        turn: API_TURN_B,
      }),
    ],
  });
  assert.equal(result.status, "pass");
});

test("a request/response pair whose correlation falls back to a session id that coincidentally equals a same-named call's digest, with no genuine apiObservations call_id_sha256, stays not_run (finding 3b, round 5)", () => {
  // Mirrors live-observation-bridge.mjs's onApiRequest/onApiObservation
  // fallback: `corr = reqMeta.call_id_sha256 ?? reqMeta.session_sha256`. A
  // request with no call id hashes the SESSION id into correlation_sha256;
  // when that session id happens to be the literal string "CALL_A" (the
  // same raw string native-provider-observation.ts hashes into call-A's
  // own call_id_sha256), the two digests are bit-identical by coincidence,
  // even though the backend never dispatched call-A itself. The
  // apiObservations entry for such a request never carries call_id_sha256
  // (api-observer-proxy.mjs only sets it from a genuine providerCallId), so
  // it must never land in this call's callScopedApi group.
  const sessionFallbackCorrelation = CALL_A;
  const fallbackObs = {
    kind: "tool_execution",
    case_id,
    // No call_id_sha256 -- the request carried no providerCallId.
    tool_name: TOOL,
    status_code: 400,
    outcome: "unknown",
  };
  const [d, c, , , s] = fullCall({ callId: CALL_A, connectionId: CONN_A });
  const pFallback = {
    case_id,
    event_type: "tool_dispatched",
    correlation_sha256: sessionFallbackCorrelation,
    generation: 1,
  };
  const rFallback = {
    case_id,
    event_type: "api_response_received",
    correlation_sha256: sessionFallbackCorrelation,
    generation: 1,
  };
  const result = run([d, pFallback, c, rFallback, s], {
    apiObservations: [fallbackObs],
  });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("[D,P,C] with a genuine bound apiObservations entry still fails the dispatch-order invariant (finding 3b, round 5 regression guard)", () => {
  const [d, c, p] = fullCall();
  const result = run([d, p, c], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a second genuinely bound dispatch under a different generation still fails as a duplicate (finding 3b, round 5 regression guard)", () => {
  const [d, c, p, r, s] = fullCall();
  const extraDispatch = { ...p, generation: 2 };
  const result = run([d, extraDispatch, c, p, r, s], {
    apiObservations: [apiObservationFor({ generation: 1 })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("[C,D] (delta after complete) with no apiObservations at all still fails on provider-wire ordering alone (finding 3b, round 5 regression guard)", () => {
  const [d, c] = fullCall();
  const result = run([c, d]);
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

// --- Codex round-6 reopen, finding 1: a witnessed API dispatch failure
// recorded directly on the apiObservations entry itself (case/call/
// generation/turn already proved by apiRowsByCall) must fail the call
// regardless of whether the provider-wire side also carries a tool_name to
// match against it -- toolName matching is required only for a PASS, never
// to recognize a failure the API alone already proved. ---

test("a genuine error_code fails even when `C` is missing its own tool_name (finding 1, round 6)", () => {
  const [d, c, p, r, s] = fullCall();
  const result = run([d, omit(c, "tool_name"), p, r, s], {
    apiObservations: [
      apiObservationFor({
        outcome: "needs_input",
        errorCode: "LOCATION_AMBIGUOUS",
      }),
    ],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("[D,P,R] with no arguments_complete or tool_result_sent: a genuine error_code fails instead of staying not_run (finding 1, round 6)", () => {
  const [d, , p, r] = fullCall();
  const result = run([d, p, r], {
    apiObservations: [
      apiObservationFor({
        outcome: "needs_input",
        errorCode: "LOCATION_AMBIGUOUS",
      }),
    ],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("[P,R] alone (no D, C or S at all): a genuine error_code fails instead of staying not_run, and is not masked by adding a clean call B (finding 1, round 6)", () => {
  const [, , p, r] = fullCall({ callId: CALL_A });
  const cleanCall = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    toolName: TOOL_B,
    turn: TURN_B,
  });
  const events = [p, r, ...cleanCall];
  const result = run(events, {
    apiObservations: [
      apiObservationFor({
        callId: CALL_A,
        outcome: "needs_input",
        errorCode: "LOCATION_AMBIGUOUS",
      }),
      apiObservationFor({
        callId: CALL_B,
        toolName: TOOL_B,
        turn: API_TURN_B,
      }),
    ],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("a 200/rejected apiObservations outcome fails even with no provider-wire evidence beyond [P,R] (finding 1, round 6)", () => {
  const [, , p, r] = fullCall({ callId: CALL_A });
  const result = run([p, r], {
    apiObservations: [
      apiObservationFor({ callId: CALL_A, outcome: "rejected" }),
    ],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("an HTTP 500/unknown apiObservations outcome fails even with no provider-wire evidence beyond [P,R] (finding 1, round 6)", () => {
  const [, , p, r] = fullCall({ callId: CALL_A });
  const result = run([p, r], {
    apiObservations: [
      apiObservationFor({
        callId: CALL_A,
        statusCode: 500,
        outcome: "unknown",
      }),
    ],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("[P,R] alone with a SUCCESSFUL apiObservations entry stays not_run, and does not block a clean call B's pass (finding 1, round 6 regression guard)", () => {
  const [, , p, r] = fullCall({ callId: CALL_A });
  const cleanCall = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    toolName: TOOL_B,
    turn: TURN_B,
  });
  const events = [p, r, ...cleanCall];
  const result = run(events, {
    apiObservations: [
      apiObservationFor({ callId: CALL_A }),
      apiObservationFor({
        callId: CALL_B,
        toolName: TOOL_B,
        turn: API_TURN_B,
      }),
    ],
  });
  assert.equal(result.status, "pass");
});

// --- Codex round-6 reopen, finding 2: native-provider-observation.ts's
// `sequence` counter is only ever comparable WITHIN the same socket -- a row
// from a different (or unidentifiable) connection must never have its
// `sequence` compared against this call's other rows, even when the raw
// number happens to look valid. ---

test("a tool_result_sent from a brand-new socket with no connection_sha256 at all is not a false order violation, even when its own sequence number collides with this call's other rows (finding 2, round 6)", () => {
  const d = delta({ sequence: 2 });
  const c = complete({ sequence: 3 });
  const p = dispatched();
  const r = apiResponseReceived();
  const s2 = omit(
    resultSent({ sequence: 2 }),
    "connection_sha256",
    "tool_name",
    "provider_turn_sha256",
  );
  const result = run([d, c, p, r, s2], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("the same unidentifiable-socket tool_result_sent, with its own sequence number corrected to fit array order, still stays not_run -- and a clean call B still passes (finding 2, round 6)", () => {
  const d = delta({ sequence: 2 });
  const c = complete({ sequence: 3 });
  const p = dispatched();
  const r = apiResponseReceived();
  const s2 = omit(
    resultSent({ sequence: 4 }),
    "connection_sha256",
    "tool_name",
    "provider_turn_sha256",
  );
  const cleanCall = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    toolName: TOOL_B,
    turn: TURN_B,
  });
  const result = run([d, c, p, r, s2, ...cleanCall], {
    apiObservations: [
      apiObservationFor(),
      apiObservationFor({
        callId: CALL_B,
        toolName: TOOL_B,
        turn: API_TURN_B,
      }),
    ],
  });
  assert.equal(result.status, "pass");
});

// --- Codex round-6 reopen, finding 3: a tool_dispatched/api_response_received
// marker whose correlation_sha256 coincidentally matches this call's digest
// (e.g. a session-scoped fallback) but whose OWN `generation` does not match
// the bound apiObservations entry's genuine generation must never be trusted
// for cross-side ordering -- its array position proves nothing about this
// call's real order, so it must not manufacture an "early dispatch" fail. ---

test("a dispatch marker correlating to this call under a DIFFERENT generation than the bound apiObservations entry stays not_run instead of reporting a false early-dispatch violation (finding 3, round 6)", () => {
  const [d, c, , r, s] = fullCall();
  const unboundDispatch = dispatched({ generation: 2 });
  // unboundDispatch appears BEFORE arguments_complete -- if it were trusted
  // as this call's real dispatch marker, this would look like an early
  // dispatch. It is not genuinely bound to this call's generation (1), so it
  // must not be treated as evidence of this call's order at all.
  const result = run([d, unboundDispatch, c, r, s], {
    apiObservations: [apiObservationFor({ generation: 1 })],
  });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("the same generation-unbound dispatch marker does not block a clean call B's pass (finding 3, round 6)", () => {
  const [d, c, , r, s] = fullCall({ callId: CALL_A, connectionId: CONN_A });
  const unboundDispatch = dispatched({ callId: CALL_A, generation: 2 });
  const cleanCall = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    toolName: TOOL_B,
    turn: TURN_B,
  });
  const result = run([d, unboundDispatch, c, r, s, ...cleanCall], {
    apiObservations: [
      apiObservationFor({ callId: CALL_A, generation: 1 }),
      apiObservationFor({
        callId: CALL_B,
        toolName: TOOL_B,
        turn: API_TURN_B,
      }),
    ],
  });
  assert.equal(result.status, "pass");
});

test("a generation-unbound dispatch marker placed AFTER arguments_complete also stays not_run (finding 3, round 6 regression guard)", () => {
  const [d, c, , r, s] = fullCall();
  const unboundDispatch = dispatched({ generation: 2 });
  const result = run([d, c, unboundDispatch, r, s], {
    apiObservations: [apiObservationFor({ generation: 1 })],
  });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

// --- Codex round-7 reopen: a call group's own connection/turn and its own
// apiObservations' generation/API-turn can each be internally self-
// consistent (no contamination, no ambiguity, no order violation) and STILL
// jointly contradict a DIFFERENT call group's equally self-consistent
// identity in the SAME case -- a single wire connection cannot genuinely
// belong to two different (session, generation) pairs, a single (session,
// generation) pair cannot genuinely belong to two different wire
// connections, and under one wire connection a single wire turn cannot
// genuinely correspond to two different API turns (nor the reverse). Call
// A below is a complete, correctly-ordered pass by itself; call B shares
// call A's wire connection/turn/generation but is deliberately missing its
// own argument_delta, so B can never become a validPassGroup on its own --
// its proven connection/session/generation/turn identity must still be
// compared against A's. ---

const SESSION_B = digest("session-b");

// Builds call A's full, correctly-ordered timeline plus call B's
// delta-less [arguments_complete, tool_dispatched, api_response_received,
// tool_result_sent] timeline (and both calls' apiObservations), letting
// each caller independently vary only the ONE binding dimension under
// test on B's side.
function sharedCaseTwoCallBindingFixture({
  bConnectionId = CONN_A,
  bWireTurn = TURN_A,
  bGeneration = 1,
  bApiTurn = API_TURN_A,
  bSessionHash = SESSION_A,
} = {}) {
  const events = [
    delta({ callId: CALL_A, connectionId: CONN_A, turn: TURN_A, sequence: 2 }),
    complete({
      callId: CALL_A,
      connectionId: CONN_A,
      toolName: TOOL,
      turn: TURN_A,
      sequence: 3,
    }),
    complete({
      callId: CALL_B,
      connectionId: bConnectionId,
      toolName: "resolve_location",
      turn: bWireTurn,
      sequence: 4,
    }),
    dispatched({ callId: CALL_A, generation: 1 }),
    apiResponseReceived({ callId: CALL_A, generation: 1 }),
    resultSent({
      callId: CALL_A,
      connectionId: CONN_A,
      toolName: TOOL,
      turn: TURN_A,
      sequence: 5,
    }),
    dispatched({ callId: CALL_B, generation: bGeneration }),
    apiResponseReceived({ callId: CALL_B, generation: bGeneration }),
    resultSent({
      callId: CALL_B,
      connectionId: bConnectionId,
      toolName: "resolve_location",
      turn: bWireTurn,
      sequence: 6,
    }),
  ];
  const apiObservations = [
    apiObservationFor({
      callId: CALL_A,
      generation: 1,
      toolName: TOOL,
      turn: API_TURN_A,
      sessionHash: SESSION_A,
    }),
    apiObservationFor({
      callId: CALL_B,
      generation: bGeneration,
      toolName: "resolve_location",
      turn: bApiTurn,
      sessionHash: bSessionHash === null ? undefined : bSessionHash,
    }),
  ];
  return { events, apiObservations };
}

test("two calls sharing one wire connection/turn/generation/session, with B missing its own delta, pass cleanly on A alone (finding, round 7 baseline)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture();
  const result = run(events, { apiObservations });
  assert.equal(result.status, "pass");
});

test("the same session's single wire connection cannot genuinely be bound to two different generations (finding 1, round 7)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture({
    bGeneration: 2,
  });
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

test("the same session and generation cannot genuinely be bound to two different wire sockets (finding 1, round 7 reverse)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture({
    bConnectionId: CONN_B,
    bWireTurn: TURN_B,
    bApiTurn: API_TURN_B,
  });
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

test("the same wire connection and wire turn cannot genuinely correspond to two different API turns (finding 2, round 7)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture({
    bApiTurn: API_TURN_B,
  });
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

test("two different wire turns under the same wire connection cannot genuinely collapse into one API turn (finding 2, round 7 reverse)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture({
    bWireTurn: TURN_B,
  });
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

test("changing B's wire turn AND its own API turn together to a fresh, consistent pair stays a clean pass (finding 2, round 7 regression guard)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture({
    bWireTurn: TURN_B,
    bApiTurn: API_TURN_B,
  });
  const result = run(events, { apiObservations });
  assert.equal(result.status, "pass");
});

test("a normal reconnect (new connection AND new generation together, same session) is not a binding conflict (round 7 regression guard)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture({
    bConnectionId: CONN_B,
    bWireTurn: TURN_B,
    bGeneration: 2,
    bApiTurn: API_TURN_B,
  });
  const result = run(events, { apiObservations });
  assert.equal(result.status, "pass");
});

test("the same generation number reused by a different session is not a binding conflict (round 7 regression guard)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture({
    bConnectionId: CONN_B,
    bWireTurn: TURN_B,
    bApiTurn: API_TURN_B,
    bSessionHash: SESSION_B,
  });
  const result = run(events, { apiObservations });
  assert.equal(result.status, "pass");
});

// --- Codex round-8 reopen: two more known-identity contradictions that
// still synthesized a pass. (1) Changing ONLY B's session_sha256 (same
// connection as A) changed every key in connectionGenerationBySessionConnection
// / connectionBySessionGeneration (both keyed on session+something), so the
// one wire connection genuinely shared between two different API sessions
// was invisible to either map. (2) Omitting apiObservations[1]'s
// provider_turn_sha256 alone made B's obsIsGenuine false, which gated OFF
// the session/generation cross-call checks entirely (they require
// obsIsGenuine), erasing an already-proven connection/generation
// contradiction that has nothing to do with the turn field. ---

test("the same wire connection cannot genuinely be bound to two different API sessions (finding 1, round 8)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture({
    bSessionHash: SESSION_B,
  });
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

test("the same wire connection shared by two API sessions still fails even when B also reports a different generation number (finding 1, round 8 regression guard)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture({
    bSessionHash: SESSION_B,
    bGeneration: 2,
  });
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

test("different sessions each genuinely using their own different socket still pass even with the same generation number (finding 1, round 8 regression guard)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture({
    bConnectionId: CONN_B,
    bWireTurn: TURN_B,
    bApiTurn: API_TURN_B,
    bSessionHash: SESSION_B,
    bGeneration: 1,
  });
  const result = run(events, { apiObservations });
  assert.equal(result.status, "pass");
});

test("a missing API turn on B must not erase an already-proven single-connection two-generations conflict (finding 2, round 8)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture({
    bGeneration: 2,
  });
  apiObservations[1] = omit(apiObservations[1], "provider_turn_sha256");
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

test("a missing API turn on B must not erase an already-proven single-generation two-connections conflict (finding 2, round 8 reverse)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture({
    bConnectionId: CONN_B,
    bWireTurn: TURN_B,
    bApiTurn: API_TURN_B,
  });
  apiObservations[1] = omit(apiObservations[1], "provider_turn_sha256");
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

test("a missing API turn on B must not erase the same-connection-shared-across-sessions conflict either (finding 2, round 8 reverse, session variant)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture({
    bSessionHash: SESSION_B,
  });
  apiObservations[1] = omit(apiObservations[1], "provider_turn_sha256");
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

test("a missing API turn on B does not manufacture a conflict for an otherwise genuinely clean normal reconnect (finding 2, round 8 regression guard)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture({
    bConnectionId: CONN_B,
    bWireTurn: TURN_B,
    bGeneration: 2,
    bApiTurn: API_TURN_B,
  });
  apiObservations[1] = omit(apiObservations[1], "provider_turn_sha256");
  const result = run(events, { apiObservations });
  assert.equal(result.status, "pass");
});

test("the same connection bound to two different generations still fails even when neither apiObservations entry carries a session_sha256 at all (round 14 fix)", () => {
  // connection_sha256 is already a genuine, globally-unique real-socket
  // identity on its own (native-provider-observation.ts's digest()) -- A
  // and B here share the SAME connection (CONN_A) yet report two different
  // generations (1 and 2). That is already a proven contradiction
  // regardless of whether either side's apiObservations entry ALSO happens
  // to carry a genuine session_sha256: gating the connection<->generation
  // check on session let this exact contradiction disappear the instant
  // session_sha256 was merely omitted from both sides.
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture({
    bGeneration: 2,
    bSessionHash: null,
  });
  apiObservations[0] = apiObservationFor({
    callId: CALL_A,
    generation: 1,
    toolName: TOOL,
    turn: API_TURN_A,
  });
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

test("a missing session_sha256 on only ONE side still fails the same single-connection two-generations conflict (round 14 regression guard)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture({
    bGeneration: 2,
  });
  apiObservations[1] = omit(apiObservations[1], "session_sha256");
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

test("a missing session_sha256 on the OTHER side still fails the same single-connection two-generations conflict (round 14 regression guard)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture({
    bGeneration: 2,
  });
  apiObservations[0] = omit(apiObservations[0], "session_sha256");
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

test("a genuinely different connection with its own different generation, and no session proof on either side, is not a manufactured conflict (round 14 regression guard)", () => {
  // Unlike the tests above, A and B here do NOT share a connection -- the
  // forward connection<->generation check is keyed on connection alone, so
  // two unrelated connections each reporting their own generation (with or
  // without a proven session) must never collide.
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture({
    bConnectionId: CONN_B,
    bWireTurn: TURN_B,
    bApiTurn: API_TURN_B,
    bGeneration: 2,
    bSessionHash: null,
  });
  apiObservations[0] = omit(apiObservations[0], "session_sha256");
  const result = run(events, { apiObservations });
  assert.equal(result.status, "pass");
});

// --- Codex same-version independent-review reopen (round 15), finding 1:
// A already proves CONN_A belongs to (SESSION_A, generation 1), and B
// proves CONN_B belongs to generation 1, and a THIRD call C -- sharing B's
// connection and wire turn -- independently proves CONN_B also belongs to
// SESSION_A. Together these three already-proven facts prove CONN_B, like
// CONN_A, is bound to (SESSION_A, 1) -- the very conflict round-7-reverse
// (above) already catches when ONE observation carries both fields. But
// splitting the evidence so that B's own apiObservations entry carries
// generation (no session) and C's carries session (no generation) let the
// old per-row reverse check -- which required BOTH fields on the SAME row
// -- miss it, because the facts needed to see the contradiction were each
// proven by a DIFFERENT call group's entry on the same connection. ---

test("splitting a proven single-connection shared-session-generation conflict across two different apiObservations entries still fails (finding 1, round 15)", () => {
  const { events, apiObservations: o } = sharedCaseTwoCallBindingFixture({
    bConnectionId: CONN_B,
    bWireTurn: TURN_B,
    bApiTurn: API_TURN_B,
  });
  const callId = digest("call-C");
  const C = {
    ...fullCall({ callId, connectionId: CONN_B, turn: TURN_B })[1],
    sequence: 7,
  };
  const OC = apiObservationFor({
    callId,
    turn: API_TURN_B,
    sessionHash: SESSION_A,
  });

  const baseline = run([...events, C], { apiObservations: [...o, OC] });
  assert.equal(baseline.status, "fail");
  assert.equal(
    baseline.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );

  const splitApiObservations = [
    o[0],
    omit(o[1], "session_sha256"),
    omit(OC, "generation"),
  ];
  const result = run([...events, C], {
    apiObservations: splitApiObservations,
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

test("the same split-field conflict still fails when call C's event is listed first, before A and B's own events (finding 1, round 15 order-independence)", () => {
  const { events, apiObservations: o } = sharedCaseTwoCallBindingFixture({
    bConnectionId: CONN_B,
    bWireTurn: TURN_B,
    bApiTurn: API_TURN_B,
  });
  const callId = digest("call-C");
  const C = {
    ...fullCall({ callId, connectionId: CONN_B, turn: TURN_B })[1],
    sequence: 1,
  };
  const OC = apiObservationFor({
    callId,
    turn: API_TURN_B,
    sessionHash: SESSION_A,
  });
  const splitApiObservations = [
    o[0],
    omit(o[1], "session_sha256"),
    omit(OC, "generation"),
  ];
  const result = run([C, ...events], {
    apiObservations: splitApiObservations,
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

// --- Codex round-9 reopen, finding 1: a call's apiObservations entry
// recording an explicit backend failure (a bad status_code, a non-success
// outcome, or a genuine error_code) was only treated as a violation when
// that SAME entry also carried a genuine generation AND a genuine
// provider_turn_sha256 (`obsIsGenuine`). api-observer-proxy.mjs's turn
// projection excludes the per-call `resp_${callId}` default turn, and a
// request can genuinely carry no connection generation at all -- neither
// omission has anything to do with whether the backend's own response body
// recorded a failure for this exact call. With the turn (or generation)
// missing, the failure fell through to the soft "incomplete evidence" gate
// (not a violation), so call B's explicit failure was invisible, and call
// A's unrelated clean pass in the same case silently masked it entirely. ---

test("an explicit error_code dispatch failure with no provider_turn_sha256 is a case-level violation, not masked by a clean call A (finding 1, round 9)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture();
  apiObservations[1] = {
    ...omit(apiObservations[1], "provider_turn_sha256"),
    outcome: "needs_input",
    error_code: "LOCATION_AMBIGUOUS",
  };
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("the same error_code failure (no provider_turn_sha256), with call A removed entirely, fails instead of staying not_run (finding 1, round 9 isolation)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture();
  apiObservations[1] = {
    ...omit(apiObservations[1], "provider_turn_sha256"),
    outcome: "needs_input",
    error_code: "LOCATION_AMBIGUOUS",
  };
  const bOnlyEvents = [events[2], ...events.slice(6)];
  const result = run(bOnlyEvents, { apiObservations: [apiObservations[1]] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("a 200/rejected PICKUP_NOT_SERVICEABLE failure with no provider_turn_sha256 still fails, not masked by call A (finding 1, round 9)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture();
  apiObservations[1] = {
    ...omit(apiObservations[1], "provider_turn_sha256"),
    outcome: "rejected",
    error_code: "PICKUP_NOT_SERVICEABLE",
  };
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("an HTTP 500/unknown dispatch outcome with no provider_turn_sha256 still fails, not masked by call A (finding 1, round 9)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture();
  apiObservations[1] = {
    ...omit(apiObservations[1], "provider_turn_sha256"),
    status_code: 500,
    outcome: "unknown",
  };
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("an error_code failure with generation=0 (invalid) but a genuine provider_turn_sha256 still fails, not masked by call A (finding 1, round 9)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture();
  apiObservations[1] = {
    ...apiObservations[1],
    generation: 0,
    outcome: "needs_input",
    error_code: "LOCATION_AMBIGUOUS",
  };
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "api_dispatch_observation_failed_duplicated_or_unbound_for_call",
  );
});

test("a SUCCESSFUL apiObservations entry missing only provider_turn_sha256 stays not_run on its own and does not block call A's clean pass (finding 1, round 9 regression guard)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture();
  apiObservations[1] = omit(apiObservations[1], "provider_turn_sha256");
  const result = run(events, { apiObservations });
  assert.equal(result.status, "pass");
});

// --- Codex round-9 reopen, finding 2: native-provider-observation.ts
// retains a replayed response.function_call_arguments.done frame verbatim
// on the wire (openai-realtime-duplex-session.ts only dedupes which replay
// actually triggers dispatch, by ignoring a repeated event_id for execution
// purposes -- it does not suppress the observation). The evaluator counted
// any second arguments_complete row for a call as contamination, which
// mistook this legitimate same-socket replay of the SAME completion for a
// cross-connection/tool identity conflict. ---

test("a verbatim arguments.done replay (same socket/call/turn/tool, identical event_id_sha256, strictly increasing sequence) passes instead of failing as a false identity conflict (finding 2, round 9)", () => {
  const [d, c, p, r, s] = fullCall();
  const x = { ...c, event_id_sha256: digest("complete") };
  const events = [d, x, { ...x, sequence: 4 }, p, r, s];
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "pass");
  assert.equal(
    result.reason,
    "verified_single_call_argument_delta_gate_before_dispatch_and_result",
  );
});

test("a replayed arguments.done on a DIFFERENT connection is still a genuine identity conflict, not a verified replay (finding 2, round 9 regression guard)", () => {
  const [d, c, p, r, s] = fullCall();
  const x = { ...c, event_id_sha256: digest("complete") };
  const events = [
    d,
    x,
    { ...x, sequence: 4, connection_sha256: CONN_B },
    p,
    r,
    s,
  ];
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_or_tool_call_identity_conflict",
  );
});

test("a replayed arguments.done whose own sequence does not strictly increase is still a violation, not a verified replay (finding 2, round 9 regression guard)", () => {
  const [d, c, p, r, s] = fullCall();
  const x = { ...c, event_id_sha256: digest("complete"), sequence: 4 };
  const events = [d, x, { ...x, sequence: 3 }, p, r, s];
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_or_tool_call_identity_conflict",
  );
});

test("a second arguments_complete under a DIFFERENT event_id_sha256 (a genuinely separate completion, not a replay) is still a violation (finding 2, round 9 regression guard)", () => {
  const [d, c, p, r, s] = fullCall();
  const x = { ...c, event_id_sha256: digest("complete") };
  const events = [
    d,
    x,
    { ...x, sequence: 4, event_id_sha256: digest("complete-2") },
    p,
    r,
    s,
  ];
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_or_tool_call_identity_conflict",
  );
});

test("a duplicate tool_result_sent with no event_id_sha256 at all is still a witnessed violation, not a verified replay (finding 2, round 9 regression guard)", () => {
  const events = fullCall();
  const resultIdx = events.findIndex(
    (e) => e.event_type === "tool_result_sent",
  );
  events.push({ ...events[resultIdx], sequence: 6 });
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_or_tool_call_identity_conflict",
  );
});

// --- Codex round-10 reopen, finding 1: a verified arguments.done replay
// was only ever cross-checked against its OWN earlier sibling of the same
// stage (isVerifiedStageReplayGroup), never against the call's OTHER wire
// rows. A replay whose own sequence disagreed with (or collided with) a
// DIFFERENT stage's row that sits between it and its sibling in real time
// -- something native-provider-observation.ts's single ever-increasing
// per-socket counter can never produce -- was invisible, because the
// cross-stage order check below only ever looks at one first-occurrence
// representative row per stage. The same stage-level exemption also let a
// synthetic event_id_sha256 attached to a SECOND tool_result_sent pass as a
// "verified replay", even though the real `sent` side of
// native-provider-observation.ts:105-129 never projects an event_id at
// all, so no genuine tool_result_sent duplicate can ever be proven a
// replay. ---

test("a replayed arguments.done whose sequence collides with the result that was already sent fails, not masked by the stage-level replay exemption (finding 1, round 10)", () => {
  const [d, c, p, r, s] = fullCall();
  const x = { ...c, event_id_sha256: digest("complete") };
  const events = [d, x, p, r, s, { ...x, sequence: 4 }];
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a replayed arguments.done whose sequence exactly ties the result that was already sent fails (finding 1, round 10)", () => {
  const [d, c, p, r, s] = fullCall();
  const x = { ...c, event_id_sha256: digest("complete") };
  const events = [d, x, p, r, s, { ...x, sequence: 5 }];
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a replayed arguments.done arriving before tool_dispatched with a sequence number higher than the eventual result fails (finding 1, round 10)", () => {
  const [d, c, p, r, s] = fullCall();
  const x = { ...c, event_id_sha256: digest("complete") };
  const events = [d, x, { ...x, sequence: 6 }, p, r, s];
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a replayed arguments.done arriving after tool_result_sent with a correctly-later sequence number still passes (finding 1, round 10 regression guard)", () => {
  const [d, c, p, r, s] = fullCall();
  const x = { ...c, event_id_sha256: digest("complete") };
  const events = [d, x, p, r, s, { ...x, sequence: 6 }];
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "pass");
  assert.equal(
    result.reason,
    "verified_single_call_argument_delta_gate_before_dispatch_and_result",
  );
});

test("a duplicate tool_result_sent carrying a synthetic event_id_sha256 that matches its own earlier sibling still fails -- `sent` never genuinely projects one (finding 1, round 10)", () => {
  const [d, c, p, r, s] = fullCall();
  const y = { ...s, event_id_sha256: digest("result") };
  const events = [d, c, p, r, y, { ...y, sequence: 6 }];
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_or_tool_call_identity_conflict",
  );
});

// --- Codex round-10 reopen, finding 2: a verified argument_delta replay
// (same connection/call/turn, an identical genuine event_id_sha256, and a
// strictly later sequence -- openai-realtime-duplex-session.ts only
// dedupes which replay triggers downstream work, by ignoring a repeated
// event_id for EXECUTION purposes; native-provider-observation.ts's
// observation layer still emits every delta frame, including a chunk that
// is re-observed after dispatch or even after the result was sent) was
// treated as a brand-new fragment that must itself precede
// arguments_complete, because `deltaRows` (unlike `completeRow`'s
// first-occurrence lookup) included every delta row, replay or not, in
// the cross-stage order check. ---

test("a verbatim argument_delta replay arriving after tool_result_sent passes instead of a false early-dispatch violation (finding 2, round 10)", () => {
  const [, c, p, r, s] = fullCall();
  const q = { ...delta(), event_id_sha256: digest("chunk-1") };
  const events = [q, c, p, r, s, { ...q, sequence: 6 }];
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "pass");
  assert.equal(
    result.reason,
    "verified_single_call_argument_delta_gate_before_dispatch_and_result",
  );
});

test("a verbatim argument_delta replay arriving between arguments_complete and tool_dispatched passes instead of a false early-dispatch violation (finding 2, round 10)", () => {
  const [, c, p, r, s] = fullCall();
  const q = { ...delta(), event_id_sha256: digest("chunk-1") };
  const events = [q, c, { ...q, sequence: 4 }, p, r, s];
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "pass");
  assert.equal(
    result.reason,
    "verified_single_call_argument_delta_gate_before_dispatch_and_result",
  );
});

test("a SECOND delta under a genuinely DIFFERENT event_id_sha256 arriving after arguments_complete is not provably a replay and still fails (finding 2, round 10 regression guard)", () => {
  const [, c, p, r, s] = fullCall();
  const q = { ...delta(), event_id_sha256: digest("chunk-1") };
  const freshChunk = {
    ...delta(),
    event_id_sha256: digest("chunk-2"),
    sequence: 4,
  };
  const events = [q, c, freshChunk, p, r, s];
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

// --- Codex round-10 reopen, finding 3: the wire-turn<->API-turn cross-call
// binding check was gated on `obsIsGenuine`, which additionally demands a
// genuine `generation` -- a field this check never actually needs. A call
// group whose bridge markers and apiObservations entry all genuinely omit
// `generation` (a request can genuinely carry no connection generation at
// all) still erased an already-proven contradiction between a wire turn and
// an API turn that has nothing to do with generation. ---

test("a wire-turn-to-two-API-turns contradiction is not erased when B's dispatch/response markers and its apiObservations entry all lack generation (finding 3, round 10)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture({
    bApiTurn: API_TURN_B,
  });
  events[6] = omit(events[6], "generation");
  events[7] = omit(events[7], "generation");
  apiObservations[1] = omit(apiObservations[1], "generation");
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

test("the reverse contradiction (two wire turns collapsing into one API turn) is not erased when B's dispatch/response markers and its apiObservations entry all lack generation (finding 3, round 10 reverse)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture({
    bWireTurn: TURN_B,
  });
  events[6] = omit(events[6], "generation");
  events[7] = omit(events[7], "generation");
  apiObservations[1] = omit(apiObservations[1], "generation");
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

// --- Codex round-11 reopen, finding 1: the per-connection `sequence`
// strict-increase check only ever compared a call's OWN rows against each
// other (sequencedWireRows was built from `rows`, i.e. one call's provider-
// wire rows). Two DIFFERENT calls sharing one socket could splice their own,
// individually-consistent rows out of their real relative order -- or a
// verified same-call replay could be engineered to collide on `sequence`
// with an unrelated call's later row -- and neither was ever visible from
// inside either call's own group. ---

test("swapping two different calls' complete rows on the shared socket out of their real sequence order fails instead of passing (finding 1, round 11)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture();
  const swapped = [...events];
  [swapped[1], swapped[2]] = [swapped[2], swapped[1]];
  const result = run(swapped, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("two different calls colliding on the same socket sequence number fails instead of passing (finding 1, round 11 reverse)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture();
  const collided = [...events];
  collided[2] = { ...collided[2], sequence: 3 };
  const result = run(collided, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a verified same-call replay engineered to collide on sequence with a DIFFERENT call's later result still fails (finding 1, round 11 replay)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture();
  const withReplayId = [...events];
  withReplayId[1] = { ...withReplayId[1], event_id_sha256: digest("complete") };
  const replay = { ...withReplayId[1], sequence: 6 };
  const result = run([...withReplayId, replay], { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a different socket is free to reuse the exact same sequence numbers without being treated as a reversal (finding 1, round 11 regression guard)", () => {
  const [deltaA, completeA, dispatchedA, responseA, resultA] = fullCall({
    callId: CALL_A,
    connectionId: CONN_A,
    sequence: 2,
  });
  const [deltaB, completeB, dispatchedB, responseB, resultB] = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    turn: TURN_B,
    sequence: 2,
  });
  const events = [
    deltaA,
    { ...completeA, sequence: 3 },
    deltaB,
    { ...completeB, sequence: 3 },
    dispatchedA,
    responseA,
    { ...resultA, sequence: 5 },
    dispatchedB,
    responseB,
    { ...resultB, sequence: 5 },
  ];
  const apiObservations = [
    apiObservationFor({ callId: CALL_A }),
    apiObservationFor({ callId: CALL_B, toolName: TOOL, turn: API_TURN_B }),
  ];
  const result = run(events, { apiObservations });
  assert.equal(result.status, "pass");
});

test("ordinary gaps between sequence numbers on the same socket across two calls still pass (finding 1, round 11 regression guard)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture();
  const wireStageTypes = new Set([
    "argument_delta",
    "arguments_complete",
    "tool_result_sent",
  ]);
  const gapped = events.map((event) =>
    wireStageTypes.has(event.event_type)
      ? { ...event, sequence: event.sequence * 10 }
      : event,
  );
  const result = run(gapped, { apiObservations });
  assert.equal(result.status, "pass");
});

// --- Codex round-11 reopen, finding 2: a call group was only ever checked
// for contamination/duplication against its OWN provider-wire siblings.
// openai-realtime-duplex-session.ts dedupes incoming wire frames strictly by
// `event_id`, on the connection as a whole -- a later frame that reuses an
// event_id already seen (even one claiming to belong to a DIFFERENT call) is
// ignored by the real adapter and never independently dispatched. A delta
// whose event_id_sha256 is shared with a different call's delta on the same
// connection is therefore never provably genuine evidence for the call it
// claims to belong to, and neither call's own group could ever see this by
// only comparing rows against its own siblings. ---

test("a delta sharing its event_id with a DIFFERENT call's delta on the same connection is rejected, not used as proof of success (finding 2, round 11)", () => {
  const [, completeA, dispatchA, responseA, resultA] = fullCall();
  const commonEventId = digest("common");
  const deltaB = {
    ...delta({ callId: CALL_B, sequence: 1 }),
    event_id_sha256: commonEventId,
  };
  const deltaA = {
    ...delta({ sequence: 2 }),
    event_id_sha256: commonEventId,
  };
  const completeAWithId = {
    ...completeA,
    event_id_sha256: digest("done-A"),
  };
  const events = [
    deltaB,
    deltaA,
    completeAWithId,
    dispatchA,
    responseA,
    resultA,
  ];
  const result = run(events, {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_or_tool_call_identity_conflict",
  );
});

test("removing the conflicting delta leaves call A's group without any delta and stays not_run (finding 2, round 11 regression guard)", () => {
  const [, completeA, dispatchA, responseA, resultA] = fullCall();
  const commonEventId = digest("common");
  const deltaB = {
    ...delta({ callId: CALL_B, sequence: 1 }),
    event_id_sha256: commonEventId,
  };
  const completeAWithId = {
    ...completeA,
    event_id_sha256: digest("done-A"),
  };
  const events = [deltaB, completeAWithId, dispatchA, responseA, resultA];
  const result = run(events, {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "not_run");
});

test("giving the delta its own genuinely distinct event_id resolves the conflict and passes normally (finding 2, round 11 regression guard)", () => {
  const [, completeA, dispatchA, responseA, resultA] = fullCall();
  const commonEventId = digest("common");
  const deltaB = {
    ...delta({ callId: CALL_B, sequence: 1 }),
    event_id_sha256: commonEventId,
  };
  const deltaA = {
    ...delta({ sequence: 2 }),
    event_id_sha256: digest("genuinely-new"),
  };
  const completeAWithId = {
    ...completeA,
    event_id_sha256: digest("done-A"),
  };
  const events = [
    deltaB,
    deltaA,
    completeAWithId,
    dispatchA,
    responseA,
    resultA,
  ];
  const result = run(events, {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "pass");
});

test("the same event_id reused on a DIFFERENT connection is not a conflict (finding 2, round 11 regression guard)", () => {
  const [, completeA, dispatchA, responseA, resultA] = fullCall();
  const commonEventId = digest("common");
  const deltaB = {
    ...delta({
      callId: CALL_B,
      connectionId: CONN_B,
      turn: TURN_B,
      sequence: 1,
    }),
    event_id_sha256: commonEventId,
  };
  const deltaA = {
    ...delta({ sequence: 2 }),
    event_id_sha256: commonEventId,
  };
  const completeAWithId = {
    ...completeA,
    event_id_sha256: digest("done-A"),
  };
  const events = [
    deltaB,
    deltaA,
    completeAWithId,
    dispatchA,
    responseA,
    resultA,
  ];
  const result = run(events, {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "pass");
});

test("Gemini Live stays not_run with the original protocol-boundary reason regardless of event shape", () => {
  const result = run(fullCall(), { provider: "gemini_live" });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "provider_protocol_has_no_arguments_delta");
});

// --- Codex same-version independent-review reopen, finding 1: a
// response_created/response_done row (native-provider-observation.ts:
// 131-144) carries its own genuine event_id_sha256 but never a call_id_sha256,
// so the round-11 cross-call event_id conflict check -- which only ever
// looked at delta/complete rows that ALSO carried a valid call_id_sha256 --
// silently excluded it entirely. openai-realtime-duplex-session.ts's
// markSeen (:922-930,982-990) dedupes every incoming frame by raw event_id
// across the WHOLE connection regardless of type: a response.created that
// already consumed an event_id makes a LATER delta reusing that same id a
// no-op the real adapter discards as `duplicate_event_ignored`, so that
// delta is never provably genuine evidence even though it has no OTHER
// call to collide with. ---

test("a response_created occupying an event_id that a later delta on the same connection reuses is rejected, not used as proof of success (finding 1, round 12)", () => {
  const [D, C, P, R, S] = fullCall();
  const h = digest("begin");
  const Q = {
    case_id,
    event_type: "response_created",
    connection_sha256: CONN_A,
    provider_turn_sha256: TURN_A,
    event_id_sha256: h,
    sequence: 2,
  };
  const Dmod = { ...D, sequence: 3, event_id_sha256: h };
  const Cmod = { ...C, sequence: 4, event_id_sha256: digest("end") };
  const result = run([Q, Dmod, Cmod, P, R, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_or_tool_call_identity_conflict",
  );
});

test("a prior round's response_done occupying an event_id a later delta reuses is rejected the same way (finding 1, round 12 regression guard)", () => {
  const [D, C, P, R, S] = fullCall();
  const h = digest("begin");
  const Q = {
    case_id,
    event_type: "response_done",
    connection_sha256: CONN_A,
    provider_turn_sha256: TURN_A,
    event_id_sha256: h,
    sequence: 2,
  };
  const Dmod = { ...D, sequence: 3, event_id_sha256: h };
  const Cmod = { ...C, sequence: 4, event_id_sha256: digest("end") };
  const result = run([Q, Dmod, Cmod, P, R, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_or_tool_call_identity_conflict",
  );
});

test("removing the conflicting delta leaves the call's group without any delta and stays not_run (finding 1, round 12 regression guard)", () => {
  const [, C, P, R, S] = fullCall();
  const h = digest("begin");
  const Q = {
    case_id,
    event_type: "response_created",
    connection_sha256: CONN_A,
    provider_turn_sha256: TURN_A,
    event_id_sha256: h,
    sequence: 2,
  };
  const Cmod = { ...C, sequence: 4, event_id_sha256: digest("end") };
  const result = run([Q, Cmod, P, R, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "not_run");
});

test("giving the delta its own genuinely distinct event_id resolves the response_created conflict and passes normally (finding 1, round 12 regression guard)", () => {
  const [D, C, P, R, S] = fullCall();
  const h = digest("begin");
  const Q = {
    case_id,
    event_type: "response_created",
    connection_sha256: CONN_A,
    provider_turn_sha256: TURN_A,
    event_id_sha256: h,
    sequence: 2,
  };
  const Dmod = { ...D, sequence: 3, event_id_sha256: digest("fresh") };
  const Cmod = { ...C, sequence: 4, event_id_sha256: digest("end") };
  const result = run([Q, Dmod, Cmod, P, R, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "pass");
});

// --- Codex same-version independent-review reopen (round 13), finding 1:
// the round-12 fix only ever compared a delta/complete row's identity by
// call_id_sha256 across DIFFERENT calls (or against a call-less
// response_created/response_done row), so the SAME call's own
// argument_delta and arguments_complete sharing one event_id_sha256 stayed
// completely invisible to the check -- a genuine delta frame and a genuine
// done frame are two DIFFERENT real wire messages, so one event_id can
// never legitimately belong to both even for the same call: a done row
// reusing a delta's id is the real adapter's ignored duplicate (0 real
// dispatches), not a second genuine stage. ---

test("a delta and its own call's complete sharing one event_id is rejected, not used as proof of a bound dispatch (finding 1, round 13)", () => {
  const [D, C, P, R, S] = fullCall();
  const h = digest("begin");
  const Dmod = { ...D, sequence: 1, event_id_sha256: h };
  const Cmod = { ...C, sequence: 2, event_id_sha256: h };
  const result = run([Dmod, Cmod, P, R, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_or_tool_call_identity_conflict",
  );
});

test("the same delta/complete event_id collision fails identically with no response_created present either (finding 1, round 13 regression guard)", () => {
  const [D, C, P, R, S] = fullCall();
  const h = digest("begin");
  const Dmod = { ...D, sequence: 1, event_id_sha256: h };
  const Cmod = { ...C, sequence: 2, event_id_sha256: h };
  const result = run([Dmod, Cmod, P, R, S], { apiObservations: [] });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_or_tool_call_identity_conflict",
  );
});

test("giving the delta and complete their own genuinely distinct event_ids resolves the conflict and passes normally (finding 1, round 13 regression guard)", () => {
  const [D, C, P, R, S] = fullCall();
  const Dmod = { ...D, sequence: 1, event_id_sha256: digest("delta-id") };
  const Cmod = { ...C, sequence: 2, event_id_sha256: digest("done-id") };
  const result = run([Dmod, Cmod, P, R, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "pass");
});

test("two argument_delta chunks for the SAME call replaying the SAME event_id (same stage) stay a legitimate replay, not a conflict (finding 1, round 13 regression guard)", () => {
  const [D, C, P, R, S] = fullCall();
  const h = digest("chunk");
  const D1 = { ...D, sequence: 1, event_id_sha256: h };
  const D2 = { ...D, sequence: 2, event_id_sha256: h };
  const Cmod = { ...C, sequence: 3, event_id_sha256: digest("done-id") };
  const result = run([D1, D2, Cmod, P, R, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "pass");
});

test("a delta/complete event_id collision on call A still fails the whole case even though call B's own binding on a different socket is clean (finding 1, round 13 regression guard)", () => {
  // Call B's own group is never contaminated by A's collision -- but
  // evaluateArgumentDispatchBinding fails the WHOLE case the moment ANY
  // call group has a witnessed violation (see the header comment's "scans
  // ALL call groups before deciding"), so a clean, bound B can never turn
  // this case's overall verdict back into a pass.
  const [deltaA, completeA, dispatchedA, responseA, resultA] = fullCall({
    callId: CALL_A,
    connectionId: CONN_A,
  });
  const h = digest("begin");
  const deltaAmod = { ...deltaA, event_id_sha256: h };
  const completeAmod = { ...completeA, event_id_sha256: h };
  const [deltaB, completeB, dispatchedB, responseB, resultB] = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    turn: TURN_B,
  });
  const deltaBmod = { ...deltaB, event_id_sha256: digest("b-delta") };
  const completeBmod = { ...completeB, event_id_sha256: digest("b-done") };
  const events = [
    deltaAmod,
    completeAmod,
    dispatchedA,
    responseA,
    resultA,
    deltaBmod,
    completeBmod,
    dispatchedB,
    responseB,
    resultB,
  ];
  const apiObservations = [
    apiObservationFor({ callId: CALL_A }),
    apiObservationFor({ callId: CALL_B, toolName: TOOL, turn: API_TURN_B }),
  ];
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_or_tool_call_identity_conflict",
  );
});

test("an apiObservations entry tagged for a different case_id does not rescue this case's own delta/complete event_id collision (finding 1, round 13 regression guard)", () => {
  // The delta/complete event_id collision is detected purely from the
  // provider-wire rows themselves (Dmod/Cmod), independent of
  // apiObservations entirely -- an apiObservations entry that doesn't even
  // match this case_id can neither cause nor excuse it.
  const h = digest("begin");
  const Dmod = { ...delta(), sequence: 1, event_id_sha256: h };
  const Cmod = { ...complete(), sequence: 2, event_id_sha256: h };
  const result = run([Dmod, Cmod], {
    apiObservations: [apiObservationFor({ caseIdOverride: "VA-OTHER" })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_or_tool_call_identity_conflict",
  );
});

// --- Codex same-version independent-review reopen (round 14), finding 1:
// the round-11/12/13 event_id-collision scan (`callIdsByConnectionEventId`)
// is keyed on (connection, event_id), so it only ever caught a collision
// between two rows on the SAME socket. openai-realtime-duplex-session.ts's
// markSeen dedupe set belongs to the adapter instance, not to any one
// socket, and SURVIVES reconnect() (:126-130,184-185,404-432,922-930,
// 982-990) -- a reconnect hands out a brand-new connection_sha256, but it
// is still the SAME live session the adapter is tracking, so a later
// socket reusing an id the adapter already consumed on an EARLIER socket of
// that same session is still the real `duplicate_event_ignored` no-op. A
// memory-level repro: one OpenAiRealtimeDuplexSession's first socket
// receives response.created(turn-1) and call-A's arguments.done (no
// delta), dispatches successfully, then reconnects; call-B's ONLY delta on
// the new socket reuses call-A's completion's event_id, followed by a
// genuinely new done id. Both calls hit the same API session across
// generations 1 and 2 and both dispatch 200/ok -- yet the old per-
// connection scan never saw the collision because the two colliding rows
// sit on two different connection_sha256 values. ---

test("a delta/complete event_id collision that spans a RECONNECT of the same proven session is rejected, not used as proof of a bound dispatch (finding 1, round 14)", () => {
  const callAEvents = fullCall().slice(1);
  const [completeA, dispatchedA, responseA, resultA] = callAEvents;
  const callBEvents = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    turn: TURN_B,
    generation: 2,
  });
  const [deltaB, completeB, dispatchedB, responseB, resultB] = callBEvents;
  const sharedEventId = digest("complete-A");
  const completeAmod = { ...completeA, event_id_sha256: sharedEventId };
  const deltaBmod = { ...deltaB, event_id_sha256: sharedEventId };
  const completeBmod = { ...completeB, event_id_sha256: digest("complete-B") };
  const events = [
    completeAmod,
    dispatchedA,
    responseA,
    resultA,
    deltaBmod,
    completeBmod,
    dispatchedB,
    responseB,
    resultB,
  ];
  const apiObservations = [
    apiObservationFor({ callId: CALL_A, sessionHash: SESSION_A }),
    apiObservationFor({
      callId: CALL_B,
      turn: API_TURN_B,
      generation: 2,
      sessionHash: SESSION_A,
    }),
  ];
  const result = run(events, { apiObservations });
  assert.notEqual(result.status, "pass");
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_or_tool_call_identity_conflict",
  );
});

test("the same reconnect scenario with call B given its own genuinely distinct delta event_id resolves the conflict and passes normally (finding 1, round 14 regression guard)", () => {
  const callAEvents = fullCall().slice(1);
  const [completeA, dispatchedA, responseA, resultA] = callAEvents;
  const callBEvents = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    turn: TURN_B,
    generation: 2,
  });
  const [deltaB, completeB, dispatchedB, responseB, resultB] = callBEvents;
  const completeAmod = {
    ...completeA,
    event_id_sha256: digest("complete-A"),
  };
  const deltaBmod = { ...deltaB, event_id_sha256: digest("genuinely-new") };
  const completeBmod = { ...completeB, event_id_sha256: digest("complete-B") };
  const events = [
    completeAmod,
    dispatchedA,
    responseA,
    resultA,
    deltaBmod,
    completeBmod,
    dispatchedB,
    responseB,
    resultB,
  ];
  const apiObservations = [
    apiObservationFor({ callId: CALL_A, sessionHash: SESSION_A }),
    apiObservationFor({
      callId: CALL_B,
      turn: API_TURN_B,
      generation: 2,
      sessionHash: SESSION_A,
    }),
  ];
  const result = run(events, { apiObservations });
  assert.equal(result.status, "pass");
});

test("the same reconnect scenario with call B's delta omitted entirely stays not_run on B's own missing evidence, not a false pass (finding 1, round 14 regression guard)", () => {
  const callAEvents = fullCall().slice(1);
  const [completeA, dispatchedA, responseA, resultA] = callAEvents;
  const callBEvents = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    turn: TURN_B,
    generation: 2,
  }).slice(1);
  const [completeB, dispatchedB, responseB, resultB] = callBEvents;
  const completeAmod = {
    ...completeA,
    event_id_sha256: digest("complete-A"),
  };
  const completeBmod = { ...completeB, event_id_sha256: digest("complete-B") };
  const events = [
    completeAmod,
    dispatchedA,
    responseA,
    resultA,
    completeBmod,
    dispatchedB,
    responseB,
    resultB,
  ];
  const apiObservations = [
    apiObservationFor({ callId: CALL_A, sessionHash: SESSION_A }),
    apiObservationFor({
      callId: CALL_B,
      turn: API_TURN_B,
      generation: 2,
      sessionHash: SESSION_A,
    }),
  ];
  const result = run(events, { apiObservations });
  assert.equal(result.status, "not_run");
});

test("a delta/complete event_id collision spanning two connections with no proven shared session is not treated as a reconnect conflict (finding 1, round 14 regression guard)", () => {
  // Same shape as the round-14 repro above, but neither apiObservations
  // entry carries a session_sha256 -- so the two connections are never
  // proven to be the SAME live session, and the reconnect-scoped check must
  // stay silent (the ordinary per-connection scan already stays silent
  // here too, since the colliding rows sit on two different connections).
  const callAEvents = fullCall().slice(1);
  const [completeA, dispatchedA, responseA, resultA] = callAEvents;
  const callBEvents = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    turn: TURN_B,
    generation: 2,
  });
  const [deltaB, completeB, dispatchedB, responseB, resultB] = callBEvents;
  const sharedEventId = digest("complete-A");
  const completeAmod = { ...completeA, event_id_sha256: sharedEventId };
  const deltaBmod = { ...deltaB, event_id_sha256: sharedEventId };
  const completeBmod = { ...completeB, event_id_sha256: digest("complete-B") };
  const events = [
    completeAmod,
    dispatchedA,
    responseA,
    resultA,
    deltaBmod,
    completeBmod,
    dispatchedB,
    responseB,
    resultB,
  ];
  const apiObservations = [
    apiObservationFor({ callId: CALL_A }),
    apiObservationFor({ callId: CALL_B, turn: API_TURN_B, generation: 2 }),
  ];
  const result = run(events, { apiObservations });
  assert.equal(result.status, "pass");
});

// --- Codex same-version independent-review reopen, finding 2: the
// round-11 cross-call `sequence` scan only ever grouped argument_delta/
// arguments_complete/tool_result_sent rows by connection
// (PROVIDER_CALL_STAGES) before checking strict increase, but
// native-provider-observation.ts's `sequence` counter (:68,77) is
// incremented and stamped on EVERY emitted frame for that connection,
// including response_created/response_done -- so a response_created row
// colliding with, or reordered against, a delta/complete row's `sequence`
// on the SAME connection was invisible to that scan. ---

test("a response_created colliding with a later delta's sequence number on the same connection fails instead of passing (finding 2, round 12)", () => {
  const [D, C, P, R, S] = fullCall();
  const Qbase = {
    case_id,
    event_type: "response_created",
    connection_sha256: CONN_A,
    provider_turn_sha256: TURN_A,
    event_id_sha256: digest("begin"),
    sequence: 2,
  };
  const Dbase = { ...D, sequence: 3, event_id_sha256: digest("fresh") };
  const Cbase = { ...C, sequence: 4, event_id_sha256: digest("end") };
  // Sanity: this base shape (distinct event ids, strictly increasing
  // sequence including Q) is the legitimate positive example.
  const basePass = run([Qbase, Dbase, Cbase, P, R, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(basePass.status, "pass");

  const collided = { ...Qbase, sequence: 3 };
  const result = run([collided, Dbase, Cbase, P, R, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a response_created reordered after the delta it precedes on the same connection fails instead of passing (finding 2, round 12 regression guard)", () => {
  const [D, C, P, R, S] = fullCall();
  const Qbase = {
    case_id,
    event_type: "response_created",
    connection_sha256: CONN_A,
    provider_turn_sha256: TURN_A,
    event_id_sha256: digest("begin"),
    sequence: 2,
  };
  const Dbase = { ...D, sequence: 3, event_id_sha256: digest("fresh") };
  const Cbase = { ...C, sequence: 4, event_id_sha256: digest("end") };

  const reversed = { ...Qbase, sequence: 4 };
  const result = run([reversed, Dbase, Cbase, P, R, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("swapping only the array position of a response_created and the delta it precedes (sequence left untouched) fails instead of passing (finding 2, round 12 regression guard)", () => {
  const [D, C, P, R, S] = fullCall();
  const Qbase = {
    case_id,
    event_type: "response_created",
    connection_sha256: CONN_A,
    provider_turn_sha256: TURN_A,
    event_id_sha256: digest("begin"),
    sequence: 2,
  };
  const Dbase = { ...D, sequence: 3, event_id_sha256: digest("fresh") };
  const Cbase = { ...C, sequence: 4, event_id_sha256: digest("end") };

  const result = run([Dbase, Qbase, Cbase, P, R, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a different connection is free to reuse the same response_created sequence number without being treated as a reversal (finding 2, round 12 regression guard)", () => {
  const [deltaA, completeA, dispatchedA, responseA, resultA] = fullCall({
    callId: CALL_A,
    connectionId: CONN_A,
    sequence: 2,
  });
  const [deltaB, completeB, dispatchedB, responseB, resultB] = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    turn: TURN_B,
    sequence: 2,
  });
  const Q = {
    case_id,
    event_type: "response_created",
    connection_sha256: CONN_A,
    provider_turn_sha256: TURN_A,
    event_id_sha256: digest("begin-a"),
    sequence: 1,
  };
  const QB = {
    ...Q,
    connection_sha256: CONN_B,
    provider_turn_sha256: TURN_B,
    event_id_sha256: digest("begin-b"),
  };
  const events = [
    Q,
    deltaA,
    { ...completeA, sequence: 3 },
    QB,
    deltaB,
    { ...completeB, sequence: 3 },
    dispatchedA,
    responseA,
    { ...resultA, sequence: 5 },
    dispatchedB,
    responseB,
    { ...resultB, sequence: 5 },
  ];
  const apiObservations = [
    apiObservationFor({ callId: CALL_A }),
    apiObservationFor({ callId: CALL_B, toolName: TOOL, turn: API_TURN_B }),
  ];
  const result = run(events, { apiObservations });
  assert.equal(result.status, "pass");
});

test("a response_created with no sequence/connection is excluded from the scan, never inferred as a reversal (finding 2, round 12 regression guard)", () => {
  const [D, C, P, R, S] = fullCall();
  const Q = {
    case_id,
    event_type: "response_created",
    provider_turn_sha256: TURN_A,
    event_id_sha256: digest("begin"),
  };
  const Dmod = { ...D, sequence: 3, event_id_sha256: digest("fresh") };
  const Cmod = { ...C, sequence: 4, event_id_sha256: digest("end") };
  const result = run([Q, Dmod, Cmod, P, R, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "pass");
});

// --- Codex same-version independent-review reopen (round 13), finding 2:
// the round-12 fix added response_created/response_done to the per-
// connection sequence scan, but native-provider-observation.ts's `sequence`
// counter (:68,77) is shared by ALL 8 event_type values the interface
// declares (:20-28) -- provider_connected, provider_disconnected and
// response_create (the outbound response.create frame) still shared the
// same socket counter but were never added to SEQUENCE_ORDER_EVENT_TYPES,
// so any of those three colliding with, or reordered against, another row
// on the SAME connection stayed completely invisible. ---

function sequenceFinding2Base() {
  const K = providerConnected({ sequence: 1 });
  const D = { ...delta({ sequence: 2 }), event_id_sha256: digest("d") };
  const C = { ...complete({ sequence: 3 }), event_id_sha256: digest("c") };
  const P = dispatched();
  const R = apiResponseReceived();
  const S = resultSent({ sequence: 5 });
  const N = responseCreate({ sequence: 6 });
  const X = providerDisconnected({ sequence: 7, termination: "close" });
  return { K, D, C, P, R, S, N, X };
}

test("the full connection-lifecycle timeline (provider_connected/response_create/provider_disconnected plus a bound call) is a legitimate positive case (finding 2, round 13 sanity)", () => {
  const { K, D, C, P, R, S, N, X } = sequenceFinding2Base();
  const result = run([K, D, C, P, R, S, N, X], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "pass");
  assert.deepEqual(
    result.subchecks.map((check) => check.passed),
    [true, true, true, true, true, true, true, true],
  );
});

test("provider_connected colliding with the delta's sequence number on the same connection fails instead of passing (finding 2, round 13)", () => {
  const { K, D, C, P, R, S, N, X } = sequenceFinding2Base();
  const collidedK = { ...K, sequence: 2 };
  const result = run([collidedK, D, C, P, R, S, N, X], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("response_create colliding with the result's sequence number on the same connection fails instead of passing (finding 2, round 13 regression guard)", () => {
  const { K, D, C, P, R, S, N, X } = sequenceFinding2Base();
  const collidedN = { ...N, sequence: 5 };
  const result = run([K, D, C, P, R, S, collidedN, X], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("provider_disconnected colliding with the result's sequence number on the same connection fails instead of passing (finding 2, round 13 regression guard)", () => {
  const { K, D, C, P, R, S, N, X } = sequenceFinding2Base();
  const collidedX = { ...X, sequence: 5 };
  const result = run([K, D, C, P, R, S, N, collidedX], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("swapping only the array position of provider_connected and the delta it precedes (sequence left untouched) fails instead of passing (finding 2, round 13 regression guard)", () => {
  const { K, D, C, P, R, S, N, X } = sequenceFinding2Base();
  const result = run([D, K, C, P, R, S, N, X], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("swapping only the array position of response_create and the result it follows (sequence left untouched) fails instead of passing (finding 2, round 13 regression guard)", () => {
  const { K, D, C, P, R, S, N, X } = sequenceFinding2Base();
  const result = run([K, D, C, P, R, N, S, X], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("swapping only the array position of provider_disconnected and the result it follows (sequence left untouched) fails instead of passing (finding 2, round 13 regression guard)", () => {
  const { K, D, C, P, R, S, N, X } = sequenceFinding2Base();
  const result = run([K, D, C, P, R, X, N, S], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a different connection is free to reuse the same provider_connected/response_create/provider_disconnected sequence numbers without being treated as a reversal (finding 2, round 13 regression guard)", () => {
  const { K, D, C, P, R, S, N, X } = sequenceFinding2Base();
  const [deltaB, completeB, dispatchedB, responseB, resultB] = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    turn: TURN_B,
  });
  const KB = providerConnected({ connectionId: CONN_B, sequence: 1 });
  const DBmod = { ...deltaB, sequence: 2, event_id_sha256: digest("d-b") };
  const CBmod = { ...completeB, sequence: 3, event_id_sha256: digest("c-b") };
  const resultBmod = { ...resultB, sequence: 5 };
  const NB = responseCreate({ connectionId: CONN_B, sequence: 6 });
  const XB = providerDisconnected({ connectionId: CONN_B, sequence: 7 });
  const events = [
    K,
    D,
    C,
    P,
    R,
    S,
    N,
    X,
    KB,
    DBmod,
    CBmod,
    dispatchedB,
    responseB,
    resultBmod,
    NB,
    XB,
  ];
  const apiObservations = [
    apiObservationFor({ callId: CALL_A }),
    apiObservationFor({ callId: CALL_B, toolName: TOOL, turn: API_TURN_B }),
  ];
  const result = run(events, { apiObservations });
  assert.equal(result.status, "pass");
});

test("a provider_connected row missing sequence/connection is excluded from the scan, never inferred as a reversal (finding 2, round 13 regression guard)", () => {
  const { D, C, P, R, S, N, X } = sequenceFinding2Base();
  const KInvalid = { case_id, event_type: "provider_connected" };
  const result = run([KInvalid, D, C, P, R, S, N, X], {
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "pass");
});

// --- Codex same-version independent-review reopen (round 15), finding 2:
// a provider_disconnected on one connection, proven by ARRAY POSITION to
// precede a provider_connected on a DIFFERENT connection, with both
// connections already proven (via a genuine apiObservations session_sha256)
// to belong to the SAME live session, is a genuine reconnect boundary.
// openai-realtime-duplex-session.ts (:392-432,473-476,825-826) always
// increments `generation` before closing the old transport and opening the
// new one -- the later connection's own proven generation can therefore
// never genuinely be less than or equal to the earlier connection's. The
// per-socket sequence scan and the one-to-one connection<->generation/
// session binding checks never looked at this disconnect/connect boundary
// at all, so a generation that went backward (or stayed flat) across a
// proven reconnect still passed. ---

function reconnectGenerationFixture({ aGeneration, bGeneration }) {
  const A = fullCall({ generation: aGeneration });
  const [deltaB, completeB, dispatchedB, responseB, resultB] = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    turn: TURN_B,
    generation: bGeneration,
  });
  const events = [
    ...A,
    providerDisconnected(),
    providerConnected({ connectionId: CONN_B }),
    { ...deltaB, sequence: deltaB.sequence + 1 },
    { ...completeB, sequence: completeB.sequence + 1 },
    dispatchedB,
    responseB,
    { ...resultB, sequence: resultB.sequence + 1 },
  ];
  const apiObservations = [
    apiObservationFor({ generation: aGeneration, sessionHash: SESSION_A }),
    apiObservationFor({
      callId: CALL_B,
      turn: API_TURN_B,
      generation: bGeneration,
      sessionHash: SESSION_A,
    }),
  ];
  return { events, apiObservations };
}

test("a provider_disconnected-then-provider_connected boundary within the same proven session rejects a generation that regresses by one (finding 2, round 15)", () => {
  const { events, apiObservations } = reconnectGenerationFixture({
    aGeneration: 2,
    bGeneration: 1,
  });
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

test("the same reconnect boundary rejects a generation that regresses by more than one step (finding 2, round 15)", () => {
  const { events, apiObservations } = reconnectGenerationFixture({
    aGeneration: 3,
    bGeneration: 1,
  });
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

test("the same reconnect boundary rejects a generation that regresses even though both sides skip numbers (finding 2, round 15)", () => {
  const { events, apiObservations } = reconnectGenerationFixture({
    aGeneration: 4,
    bGeneration: 2,
  });
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

test("the same reconnect boundary accepts a genuinely incrementing generation (finding 2, round 15 regression guard)", () => {
  const { events, apiObservations } = reconnectGenerationFixture({
    aGeneration: 1,
    bGeneration: 2,
  });
  const result = run(events, { apiObservations });
  assert.equal(result.status, "pass");
});

test("the same reconnect boundary accepts an incrementing generation that skips numbers (finding 2, round 15 regression guard)", () => {
  const { events, apiObservations } = reconnectGenerationFixture({
    aGeneration: 1,
    bGeneration: 3,
  });
  const result = run(events, { apiObservations });
  assert.equal(result.status, "pass");
});

test("a generation regression across a disconnect/connect boundary is not flagged when neither side's apiObservations entry proves a shared session (finding 2, round 15 regression guard)", () => {
  const { events, apiObservations } = reconnectGenerationFixture({
    aGeneration: 2,
    bGeneration: 1,
  });
  const unprovenSession = [
    omit(apiObservations[0], "session_sha256"),
    omit(apiObservations[1], "session_sha256"),
  ];
  const result = run(events, { apiObservations: unprovenSession });
  // Neither connection's session is proven, so this is two independent,
  // unrelated sockets as far as the evaluator can tell -- not a reconnect.
  // A's own call group (generation 2, no session) still cleanly passes on
  // its own, and B is excluded from the forward connection<->generation
  // conflict (different connection) and from the reconnect check (no
  // proven session on either side).
  assert.equal(result.status, "pass");
});

// --- Codex same-version independent-review reopen (round 15), finding 3:
// api-observer-proxy.mjs's projectToolExecutionObservation is only ever
// produced inside the SAME synchronous onApiObservation call that
// live-observation-bridge.mjs uses to append that call's own
// api_response_received bridge marker (:198-224,533-538) -- the relative
// order two calls' apiObservations entries were appended in the
// `apiObservations` array can therefore never genuinely disagree with the
// relative order their own api_response_received markers were witnessed on
// the timeline. Grouping apiObservations by call id (to resolve each
// call's own `obs`) discarded this cross-call relative-order signal
// entirely, so an apiObservations array whose order flatly contradicted
// the witnessed timeline -- including a timeline reversed outright, not
// just reordered to represent a genuinely different completion order --
// still passed. ---

test("reversing the apiObservations array for two calls whose api_response_received markers were witnessed in the opposite order fails (finding 3, round 15)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture();
  const baseline = run(events, { apiObservations });
  assert.equal(baseline.status, "pass");

  const reversed = [...apiObservations].reverse();
  const result = run(events, { apiObservations: reversed });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a parallel-completion timeline where B's api_response_received is witnessed before A's accepts apiObservations ordered B-then-A but rejects A-then-B (finding 3, round 15 parallel)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture();
  const [da, ca, cb, pa, ra, sa, pb, rb, sb] = events;
  // B's api_response_received (`rb`) is witnessed BEFORE A's (`ra`) here --
  // a legitimate parallel completion where B's dispatch, though issued
  // after A's, finishes first.
  const parallelEvents = [da, ca, cb, pa, pb, rb, ra, sa, sb];
  const [OA, OB] = apiObservations;

  const consistentOrder = run(parallelEvents, {
    apiObservations: [OB, OA],
  });
  assert.equal(consistentOrder.status, "pass");

  const contradictingOrder = run(parallelEvents, {
    apiObservations: [OA, OB],
  });
  assert.equal(contradictingOrder.status, "fail");
  assert.equal(
    contradictingOrder.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("reversing the apiObservations array does not manufacture a conflict when only one call has a bound api_response_received marker (finding 3, round 15 regression guard, missing R)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture();
  // Strip B's tool_dispatched/api_response_received bridge markers entirely
  // -- B no longer contributes any api_response_received evidence for the
  // cross-call order check to compare A's against.
  const eventsWithoutBMarkers = events.filter(
    (event) =>
      !(
        (event.event_type === "tool_dispatched" ||
          event.event_type === "api_response_received") &&
        event.correlation_sha256 === CALL_B
      ),
  );
  const reversed = [...apiObservations].reverse();
  const result = run(eventsWithoutBMarkers, { apiObservations: reversed });
  assert.equal(result.status, "pass");
});

test("an apiObservations entry tagged for a different case_id is excluded from the cross-call order check (finding 3, round 15 regression guard, unrelated case)", () => {
  const { events, apiObservations } = sharedCaseTwoCallBindingFixture();
  const reversed = [...apiObservations].reverse();
  reversed[0] = { ...reversed[0], case_id: "VA-R99" };
  // With B's own entry retagged to an unrelated case, only A's entry
  // remains in THIS case's apiRowsByCall -- a single data point can never
  // form a pairwise order conflict with itself.
  const result = run(events, { apiObservations: reversed });
  assert.equal(result.status, "pass");
});

// --- Codex same-version independent-review reopen (round 16), finding 1:
// native-provider-observation.ts:197-217 never projects a provider-call-
// stage frame before its own connection's provider_connected row, and a
// provider_disconnected row (regardless of `termination`) clears the
// binding and stops projecting immediately -- but the per-connection
// strict-sequence-increase scan only ever catches a REVERSAL, so a result
// witnessed at a sequence past an already-monotonic disconnect, or a delta
// witnessed at a sequence before an already-monotonic connect, slipped
// through untouched. ---

test("a tool_result_sent witnessed at or after its own connection's provider_disconnected fails instead of passing (finding 1, round 16)", () => {
  const { K, D, C, P, R, S, X } = sequenceFinding2Base();
  const closedEarly = { ...X, sequence: 4 };
  const result = run([K, D, C, P, R, closedEarly, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("the same closed-socket result-after-disconnect failure holds for an error termination too (finding 1, round 16 regression guard)", () => {
  const { K, D, C, P, R, S, X } = sequenceFinding2Base();
  const closedEarly = { ...X, sequence: 4, termination: "error" };
  const result = run([K, D, C, P, R, closedEarly, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("an argument_delta witnessed before its own connection's provider_connected fails instead of passing (finding 1, round 16)", () => {
  const { K, D, C, P, R, S } = sequenceFinding2Base();
  const deltaBeforeOpen = { ...D, sequence: 1 };
  const openedLate = { ...K, sequence: 2 };
  const result = run([deltaBeforeOpen, openedLate, C, P, R, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a result after a DIFFERENT connection's disconnect is unaffected -- the open/close window is scoped per connection (finding 1, round 16 regression guard, cross-socket)", () => {
  const { K, D, C, P, R, S, N, X } = sequenceFinding2Base();
  const [deltaB, completeB, dispatchedB, responseB, resultB] = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    turn: TURN_B,
  });
  const KB = providerConnected({ connectionId: CONN_B, sequence: 1 });
  const deltaBMod = { ...deltaB, sequence: 2 };
  const completeBMod = { ...completeB, sequence: 3 };
  const resultBMod = { ...resultB, sequence: 5 };
  const XB = providerDisconnected({ connectionId: CONN_B, sequence: 6 });
  const events = [
    KB,
    deltaBMod,
    completeBMod,
    dispatchedB,
    responseB,
    resultBMod,
    XB,
    K,
    D,
    C,
    P,
    R,
    S,
    N,
    X,
  ];
  // B's own api_response_received is witnessed first in array position, so
  // its apiObservations entry must be listed first too, per the existing
  // round-15 cross-call api-response-order invariant -- unrelated to this
  // test's own open/close-window focus.
  const apiObservations = [
    apiObservationFor({ callId: CALL_B, toolName: TOOL, turn: API_TURN_B }),
    apiObservationFor({ sessionHash: SESSION_A }),
  ];
  // CONN_A disconnects (X) well before CONN_B's own call even starts in
  // array position, but the open/close window is keyed on connection_sha256
  // ALONE -- this only confirms CONN_B's own fully-valid, later timeline on
  // a completely different, already-closed connection is untouched.
  const result = run(events, { apiObservations });
  assert.equal(result.status, "pass");
});

// --- Codex same-version independent-review reopen (round 16), finding 2:
// openai-realtime-duplex-session.ts:999-1013,1037-1066,1092-1094,1155-1169
// and native-voice-route.ts:1224-1265 both discard an arguments_complete
// submitted for a turn whose response has already finished (response_done
// for the SAME turn) or been superseded (a response_created for a
// DIFFERENT turn) as stale_response_ignored, with 0 real API dispatches --
// but the evaluator only ever used response_created/response_done rows for
// ID/sequence collision checks, never to validate that the proposal was
// still current when arguments_complete was actually submitted. ---

test("an arguments_complete submitted after its own turn's response_done already fired fails instead of passing (finding 2, round 16)", () => {
  const T = {
    case_id,
    event_type: "response_created",
    connection_sha256: CONN_A,
    provider_turn_sha256: TURN_A,
    event_id_sha256: digest("begin"),
    sequence: 1,
  };
  const D = { ...delta({ sequence: 2 }), event_id_sha256: digest("d") };
  const E = {
    ...T,
    event_type: "response_done",
    event_id_sha256: digest("end"),
    sequence: 3,
  };
  const Cstale = { ...complete({ sequence: 4 }), event_id_sha256: digest("c") };
  const P = dispatched();
  const R = apiResponseReceived();
  const S = resultSent({ sequence: 6 });
  const result = run([T, D, E, Cstale, P, R, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("an arguments_complete submitted after a DIFFERENT, newer turn's response_created already fired fails the same way (finding 2, round 16 regression guard, superseded turn)", () => {
  const T = {
    case_id,
    event_type: "response_created",
    connection_sha256: CONN_A,
    provider_turn_sha256: TURN_A,
    event_id_sha256: digest("begin"),
    sequence: 1,
  };
  const D = { ...delta({ sequence: 2 }), event_id_sha256: digest("d") };
  const ENewTurn = {
    ...T,
    provider_turn_sha256: digest("other"),
    event_id_sha256: digest("new-turn"),
    sequence: 3,
  };
  const Cstale = { ...complete({ sequence: 4 }), event_id_sha256: digest("c") };
  const P = dispatched();
  const R = apiResponseReceived();
  const S = resultSent({ sequence: 6 });
  const result = run([T, D, ENewTurn, Cstale, P, R, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a response_done for a DIFFERENT turn witnessed before arguments_complete does not count as staleness (finding 2, round 16 regression guard, unrelated turn)", () => {
  const T = {
    case_id,
    event_type: "response_created",
    connection_sha256: CONN_A,
    provider_turn_sha256: TURN_A,
    event_id_sha256: digest("begin"),
    sequence: 1,
  };
  const D = { ...delta({ sequence: 2 }), event_id_sha256: digest("d") };
  const EOtherTurn = {
    ...T,
    event_type: "response_done",
    provider_turn_sha256: digest("other"),
    event_id_sha256: digest("end-other"),
    sequence: 3,
  };
  const Cok = { ...complete({ sequence: 4 }), event_id_sha256: digest("c") };
  const P = dispatched();
  const R = apiResponseReceived();
  const S = resultSent({ sequence: 6 });
  const result = run([T, D, EOtherTurn, Cok, P, R, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "pass");
});

test("arguments_complete submitted BEFORE its own turn's response_done (scheduler dispatches and returns the result afterward) still passes (finding 2, round 16 regression guard, normal order)", () => {
  const T = {
    case_id,
    event_type: "response_created",
    connection_sha256: CONN_A,
    provider_turn_sha256: TURN_A,
    event_id_sha256: digest("begin"),
    sequence: 1,
  };
  const D = { ...delta({ sequence: 2 }), event_id_sha256: digest("d") };
  const Cok = { ...complete({ sequence: 3 }), event_id_sha256: digest("c") };
  const EAfter = {
    ...T,
    event_type: "response_done",
    event_id_sha256: digest("end"),
    sequence: 4,
  };
  const P = dispatched();
  const R = apiResponseReceived();
  const S = resultSent({ sequence: 6 });
  const result = run([T, D, Cok, EAfter, P, R, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "pass");
});

// --- Codex same-version independent-review reopen (round 16), finding 3:
// native-provider-observation.ts's wire turn is hash(connection:response_id)
// and api-observer-proxy.mjs's API-side turn is hash(response_id) alone --
// the existing cross-call checks only ever compared these two scoped BY
// CONNECTION, so (a) the same API-side turn value reused across two
// DIFFERENT generations of the same proven session, and (b) a wire turn
// digest transplanted onto a completely different connection, both escaped
// detection. ---

test("reusing the same API-side provider_turn_sha256 across two different generations of the same proven session fails instead of passing (finding 3a, round 16)", () => {
  const { events, apiObservations } = reconnectGenerationFixture({
    aGeneration: 1,
    bGeneration: 2,
  });
  const baseline = run(events, { apiObservations });
  assert.equal(baseline.status, "pass");

  const [a, b] = apiObservations;
  const collidedApiTurn = [a, { ...b, provider_turn_sha256: API_TURN_A }];
  const result = run(events, { apiObservations: collidedApiTurn });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

test("transplanting one connection's wire provider_turn_sha256 onto a different connection's call fails instead of passing (finding 3b, round 16)", () => {
  const { events, apiObservations } = reconnectGenerationFixture({
    aGeneration: 1,
    bGeneration: 2,
  });
  const baseline = run(events, { apiObservations });
  assert.equal(baseline.status, "pass");

  const transplanted = events.map((event) =>
    event.connection_sha256 === CONN_B &&
    event.provider_turn_sha256 !== undefined
      ? { ...event, provider_turn_sha256: TURN_A }
      : event,
  );
  const result = run(transplanted, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

test("two different calls sharing the same generation and the same API-side turn within one proven session is not a conflict (finding 3a, round 16 regression guard, same-turn multiple calls)", () => {
  const CALL_C = "3".repeat(64);
  const [deltaC, completeC, dispatchedC, responseC, resultC] = fullCall({
    callId: CALL_C,
  });
  // Same connection and turn as call A (both really are the same live
  // turn), but given its own later `sequence` values so the two calls'
  // rows on the shared socket stay strictly increasing overall.
  const events = [
    ...fullCall(),
    { ...deltaC, sequence: 6 },
    { ...completeC, sequence: 7 },
    dispatchedC,
    responseC,
    { ...resultC, sequence: 9 },
  ];
  const apiObservations = [
    apiObservationFor({ sessionHash: SESSION_A }),
    apiObservationFor({ callId: CALL_C, sessionHash: SESSION_A }),
  ];
  const result = run(events, { apiObservations });
  assert.equal(result.status, "pass");
});

test("the same API-side turn reused across two generations with no proven session on either side never triggers the cross-generation reuse check (finding 3a, round 16 regression guard, unknown session)", () => {
  const { events } = reconnectGenerationFixture({
    aGeneration: 1,
    bGeneration: 2,
  });
  const apiObservations = [
    apiObservationFor({ generation: 1 }),
    apiObservationFor({
      callId: CALL_B,
      toolName: TOOL,
      turn: API_TURN_A,
      generation: 2,
    }),
  ];
  const result = run(events, { apiObservations });
  assert.equal(result.status, "pass");
});

// --- Gemini same-version independent-review reopen (round 17), finding 1:
// the round-16 fix only ever consulted the SINGLE response-level row
// nearest (by `sequence`) before an arguments_complete -- but the real
// adapter's active-response state is a running state machine across EVERY
// response-level row on the connection, not just the one immediately
// preceding completion, and a completion submitted before its own turn's
// response_created ever arrived (not merely after a DIFFERENT response-
// level row) is itself stale too. ---

test("a completion for a turn that itself already closed stays stale even after an unrelated later turn also opened and closed in between (finding 1a, round 17)", () => {
  const T_A = {
    case_id,
    event_type: "response_created",
    connection_sha256: CONN_A,
    provider_turn_sha256: TURN_A,
    event_id_sha256: digest("ta"),
    sequence: 1,
  };
  const D_A = { ...delta({ sequence: 2 }), event_id_sha256: digest("d") };
  const E_A = {
    ...T_A,
    event_type: "response_done",
    event_id_sha256: digest("ea"),
    sequence: 3,
  };
  const T_B = {
    ...T_A,
    provider_turn_sha256: TURN_B,
    event_id_sha256: digest("tb"),
    sequence: 4,
  };
  const E_B = {
    ...T_B,
    event_type: "response_done",
    event_id_sha256: digest("eb"),
    sequence: 5,
  };
  const C_A = { ...complete({ sequence: 6 }), event_id_sha256: digest("c") };
  const P = dispatched();
  const R = apiResponseReceived();
  const S = resultSent({ sequence: 8 });
  const result = run([T_A, D_A, E_A, T_B, E_B, C_A, P, R, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a completion for a turn that itself already closed stays stale even with an unrelated response_done for an unknown turn right before it (finding 1b, round 17 regression guard)", () => {
  const T_A = {
    case_id,
    event_type: "response_created",
    connection_sha256: CONN_A,
    provider_turn_sha256: TURN_A,
    event_id_sha256: digest("ta"),
    sequence: 1,
  };
  const D_A = { ...delta({ sequence: 2 }), event_id_sha256: digest("d") };
  const E_A = {
    ...T_A,
    event_type: "response_done",
    event_id_sha256: digest("ea"),
    sequence: 3,
  };
  const E_other = {
    ...T_A,
    event_type: "response_done",
    provider_turn_sha256: digest("other-turn"),
    event_id_sha256: digest("eo"),
    sequence: 4,
  };
  const C_A = { ...complete({ sequence: 5 }), event_id_sha256: digest("c") };
  const P = dispatched();
  const R = apiResponseReceived();
  const S = resultSent({ sequence: 7 });
  const result = run([T_A, D_A, E_A, E_other, C_A, P, R, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a completion is stale once a DIFFERENT turn has become the active one, even though that newer turn never closed (finding 1c, round 17 regression guard)", () => {
  const T_A = {
    case_id,
    event_type: "response_created",
    connection_sha256: CONN_A,
    provider_turn_sha256: TURN_A,
    event_id_sha256: digest("ta"),
    sequence: 1,
  };
  const D_A = { ...delta({ sequence: 2 }), event_id_sha256: digest("d") };
  const T_B = {
    ...T_A,
    provider_turn_sha256: TURN_B,
    event_id_sha256: digest("tb"),
    sequence: 3,
  };
  const E_B = {
    ...T_B,
    event_type: "response_done",
    event_id_sha256: digest("eb"),
    sequence: 4,
  };
  const C_A = { ...complete({ sequence: 5 }), event_id_sha256: digest("c") };
  const P = dispatched();
  const R = apiResponseReceived();
  const S = resultSent({ sequence: 7 });
  const result = run([T_A, D_A, T_B, E_B, C_A, P, R, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a replayed response_created for an already-closed turn does not reactivate it, completion stays stale (finding 1d, round 17 regression guard, knownTurns replay)", () => {
  const T_A = {
    case_id,
    event_type: "response_created",
    connection_sha256: CONN_A,
    provider_turn_sha256: TURN_A,
    event_id_sha256: digest("ta"),
    sequence: 1,
  };
  const D_A = { ...delta({ sequence: 2 }), event_id_sha256: digest("d") };
  const E_A = {
    ...T_A,
    event_type: "response_done",
    event_id_sha256: digest("ea"),
    sequence: 3,
  };
  const T_A_replay = {
    ...T_A,
    event_id_sha256: digest("ta-replay"),
    sequence: 4,
  };
  const C_A = { ...complete({ sequence: 5 }), event_id_sha256: digest("c") };
  const P = dispatched();
  const R = apiResponseReceived();
  const S = resultSent({ sequence: 7 });
  const result = run([T_A, D_A, E_A, T_A_replay, C_A, P, R, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a completion submitted before its OWN turn's response_created has even arrived yet is stale (finding 1e, round 17 regression guard, premature completion)", () => {
  const D_A = { ...delta({ sequence: 1 }), event_id_sha256: digest("d") };
  const C_A = { ...complete({ sequence: 2 }), event_id_sha256: digest("c") };
  const T_A = {
    case_id,
    event_type: "response_created",
    connection_sha256: CONN_A,
    provider_turn_sha256: TURN_A,
    event_id_sha256: digest("ta"),
    sequence: 3,
  };
  const P = dispatched();
  const R = apiResponseReceived();
  const S = resultSent({ sequence: 5 });
  const result = run([D_A, C_A, T_A, P, R, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a response_done for an entirely unrelated, never-created turn before completion is not staleness (finding 1, round 17 regression guard, unopened unrelated turn)", () => {
  const E_other = {
    case_id,
    event_type: "response_done",
    connection_sha256: CONN_A,
    provider_turn_sha256: digest("other-turn"),
    event_id_sha256: digest("eo"),
    sequence: 1,
  };
  const D_A = { ...delta({ sequence: 2 }), event_id_sha256: digest("d") };
  const C_A = { ...complete({ sequence: 3 }), event_id_sha256: digest("c") };
  const P = dispatched();
  const R = apiResponseReceived();
  const S = resultSent({ sequence: 5 });
  const result = run([E_other, D_A, C_A, P, R, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "pass");
});

test("a completion stays current when its own turn became active again after an unrelated earlier turn fully closed (finding 1, round 17 regression guard, prior turn then this turn)", () => {
  const T_prev = {
    case_id,
    event_type: "response_created",
    connection_sha256: CONN_A,
    provider_turn_sha256: digest("prev-turn"),
    event_id_sha256: digest("tp"),
    sequence: 1,
  };
  const E_prev = {
    ...T_prev,
    event_type: "response_done",
    event_id_sha256: digest("ep"),
    sequence: 2,
  };
  const T_A = {
    case_id,
    event_type: "response_created",
    connection_sha256: CONN_A,
    provider_turn_sha256: TURN_A,
    event_id_sha256: digest("ta"),
    sequence: 3,
  };
  const D_A = { ...delta({ sequence: 4 }), event_id_sha256: digest("d") };
  const C_A = { ...complete({ sequence: 5 }), event_id_sha256: digest("c") };
  const P = dispatched();
  const R = apiResponseReceived();
  const S = resultSent({ sequence: 7 });
  const result = run([T_prev, E_prev, T_A, D_A, C_A, P, R, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "pass");
});

// --- Gemini same-version independent-review reopen (round 17), finding 2a:
// the round-16 per-call wire-turn<->connection check was gated on THIS
// call's own apiObservations entry carrying a genuine provider_turn_sha256,
// and only ever scanned callIds -- so the ORIGINAL half of a transplanted
// wire turn escaped detection whenever that original call's apiObservations
// entry omitted provider_turn_sha256, had no apiObservations entry at all,
// or was never a call in the first place (a call-less response_created
// row). ---

test("a transplanted wire turn is caught even when the ORIGINAL call's apiObservations entry never proved a provider turn (finding 2a, round 17)", () => {
  const A = fullCall();
  const B = fullCall({ callId: CALL_B, connectionId: CONN_B, turn: TURN_A });
  const events = [...A, ...B];
  const apiObservations = [
    omit(apiObservationFor(), "provider_turn_sha256"),
    apiObservationFor({ callId: CALL_B, turn: API_TURN_B }),
  ];
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

test("a transplanted wire turn is caught even when the ORIGINAL call has no apiObservations entry at all (finding 2a, round 17 regression guard, no api observation)", () => {
  const A = fullCall();
  const B = fullCall({ callId: CALL_B, connectionId: CONN_B, turn: TURN_A });
  const events = [...A, ...B];
  const apiObservations = [
    apiObservationFor({ callId: CALL_B, turn: API_TURN_B }),
  ];
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

test("a transplanted wire turn is caught even when the ORIGINAL turn only ever came from a call-less response_created row (finding 2a, round 17 regression guard, call-less origin)", () => {
  const T_A = {
    case_id,
    event_type: "response_created",
    connection_sha256: CONN_A,
    provider_turn_sha256: TURN_A,
    event_id_sha256: digest("ta"),
    sequence: 1,
  };
  const B = fullCall({ callId: CALL_B, connectionId: CONN_B, turn: TURN_A });
  const events = [T_A, ...B];
  const apiObservations = [
    apiObservationFor({ callId: CALL_B, turn: API_TURN_B }),
  ];
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

// --- Gemini same-version independent-review reopen (round 17), finding 2b:
// the round-16 per-call session+generation+apiTurn check required a SINGLE
// apiObservations row to carry its own genuine session, generation AND
// turn together -- so split-field evidence (one call's entry proving the
// session or generation for a shared connection, a DIFFERENT call's entry
// on that SAME connection supplying the colliding apiTurn) escaped
// detection. ---

test("a session+apiTurn+generation conflict is caught even when the SESSION is proven only by a DIFFERENT call on the same connection (finding 2b, round 17)", () => {
  const CALL_C = "3".repeat(64);
  const A = fullCall({ generation: 1 });
  const [db, cb, pb, rb, sb] = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    turn: TURN_B,
    generation: 2,
  });
  const [dc, cc, pc, rc, sc] = fullCall({
    callId: CALL_C,
    connectionId: CONN_B,
    turn: TURN_B,
    generation: 2,
  });
  const events = [
    ...A,
    db,
    cb,
    pb,
    rb,
    sb,
    { ...dc, sequence: 6 },
    { ...cc, sequence: 7 },
    pc,
    rc,
    { ...sc, sequence: 8 },
  ];
  const apiObservations = [
    apiObservationFor({ generation: 1, sessionHash: SESSION_A }),
    omit(
      apiObservationFor({ callId: CALL_B, turn: API_TURN_A, generation: 2 }),
      "session_sha256",
    ),
    apiObservationFor({
      callId: CALL_C,
      turn: API_TURN_B,
      generation: 2,
      sessionHash: SESSION_A,
    }),
  ];
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

test("a session+apiTurn+generation conflict is caught even when the GENERATION is proven only by a DIFFERENT call on the same connection (finding 2b, round 17 regression guard)", () => {
  const CALL_C = "3".repeat(64);
  const A = fullCall({ generation: 1 });
  const [db, cb, pb, rb, sb] = fullCall({
    callId: CALL_B,
    connectionId: CONN_B,
    turn: TURN_B,
  });
  const [dc, cc, pc, rc, sc] = fullCall({
    callId: CALL_C,
    connectionId: CONN_B,
    turn: TURN_B,
  });
  const events = [
    ...A,
    db,
    cb,
    pb,
    rb,
    sb,
    { ...dc, sequence: 6 },
    { ...cc, sequence: 7 },
    pc,
    rc,
    { ...sc, sequence: 8 },
  ];
  const apiObservations = [
    apiObservationFor({ generation: 1, sessionHash: SESSION_A }),
    omit(
      apiObservationFor({
        callId: CALL_B,
        turn: API_TURN_A,
        sessionHash: SESSION_A,
      }),
      "generation",
    ),
    apiObservationFor({
      callId: CALL_C,
      turn: API_TURN_B,
      generation: 2,
    }),
  ];
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

// --- Gemini same-version independent-review reopen (round 17), finding 3:
// the open/close projection-window check only scanned PROVIDER_CALL_STAGES
// and silently kept the FIRST provider_connected/provider_disconnected row
// per connection, so a duplicate open/close, a close witnessed at or
// before its own connection's open, and a non-call-stage row (response_create/
// response_created/response_done) witnessed outside the window all escaped
// detection. ---

test("a response_create witnessed after its own connection's provider_disconnected fails instead of passing (finding 3, round 17)", () => {
  const { K, D, C, P, R, S, X } = sequenceFinding2Base();
  const closedEarly = { ...X, sequence: 5 };
  const lateResponseCreate = responseCreate({ sequence: 6 });
  const result = run([K, D, C, P, R, S, closedEarly, lateResponseCreate], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a response_created witnessed before its own connection's provider_connected fails instead of passing (finding 3, round 17 regression guard)", () => {
  const { K, D, C, P, R, S } = sequenceFinding2Base();
  const earlyResponseCreated = {
    case_id,
    event_type: "response_created",
    connection_sha256: CONN_A,
    provider_turn_sha256: TURN_A,
    event_id_sha256: digest("early"),
    sequence: 1,
  };
  const openedLate = { ...K, sequence: 2 };
  const dMoved = { ...D, sequence: 3 };
  const cMoved = { ...C, sequence: 4 };
  const sMoved = { ...S, sequence: 6 };
  const result = run(
    [earlyResponseCreated, openedLate, dMoved, cMoved, P, R, sMoved],
    { apiObservations: [apiObservationFor({ sessionHash: SESSION_A })] },
  );
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a second provider_connected on the same connection after it already closed fails instead of passing (finding 3, round 17 regression guard, duplicate open)", () => {
  const { K, D, C, P, R, S, X } = sequenceFinding2Base();
  const duplicateOpen = { ...K, sequence: 6 };
  const result = run([K, D, C, P, R, S, X, duplicateOpen], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a second provider_disconnected on the same connection fails instead of passing (finding 3, round 17 regression guard, duplicate close)", () => {
  const { K, D, C, P, R, S, X } = sequenceFinding2Base();
  const duplicateClose = { ...X, sequence: 6 };
  const result = run([K, D, C, P, R, S, X, duplicateClose], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a provider_disconnected witnessed at or before its own connection's provider_connected fails instead of passing (finding 3, round 17 regression guard, close before open)", () => {
  // Strictly increasing sequence numbers (X(1) < K(2) < D(3) < C(4) < S(5))
  // are required here so the generic cross-call sequence-reversal scan
  // (`sawCrossCallSequenceViolation`, gated on array-index order vs.
  // `sequence` order alone) stays silent and never masks whether the
  // dedicated closeSeq-vs-openSeq check actually fires. The original
  // K(5)/X(1) ordering put a HIGHER sequence before a LOWER one in array
  // position on the same connection, which the generic reversal scan alone
  // already flags -- so that version of this test could pass even if the
  // targeted close-before-open check were deleted entirely.
  const X = providerDisconnected({ sequence: 1 });
  const K = providerConnected({ sequence: 2 });
  const D = { ...delta({ sequence: 3 }), event_id_sha256: digest("d") };
  const C = { ...complete({ sequence: 4 }), event_id_sha256: digest("c") };
  const P = dispatched();
  const R = apiResponseReceived();
  const S = resultSent({ sequence: 5 });
  const result = run([X, K, D, C, P, R, S], {
    apiObservations: [apiObservationFor({ sessionHash: SESSION_A })],
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

// --- Gemini same-version independent-review reopen (round 18): the round-17
// finding 2b fix required a provider-wire `connection` to exist for the call
// contributing the apiTurn binding before it was even collected, and
// resolved that binding's session/generation ONLY from the connection-wide
// aggregates (never from the apiObservations row's own, directly-witnessed
// session/generation). A call whose apiObservations entry directly carries
// its OWN genuine session AND generation but has no provider-wire row at
// all (a pure API-side observation), or whose wire row's own
// connection_sha256 is absent/invalid, was silently excluded from this
// check entirely -- letting it reuse another call's apiTurn under a
// different generation of the same session without ever being caught. ---

test("a session+apiTurn conflict is caught when the conflicting call has NO provider-wire row at all (finding 2b, round 18 regression fix: API-only call reusing another call's apiTurn)", () => {
  const A = fullCall({ generation: 1 });
  const apiObservations = [
    apiObservationFor({ generation: 1, sessionHash: SESSION_A }),
    apiObservationFor({
      callId: CALL_B,
      generation: 2,
      turn: API_TURN_A,
      sessionHash: SESSION_A,
    }),
  ];
  const result = run(A, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

test("a session+apiTurn conflict is caught when the conflicting call's wire rows lack a genuine connection_sha256 (finding 2b, round 18 regression fix: wire row with no connection)", () => {
  const A = fullCall({ generation: 1 });
  const [db, cb, pb, rb, sb] = fullCall({
    callId: CALL_B,
    turn: TURN_B,
    generation: 2,
  });
  const events = [
    ...A,
    omit(db, "connection_sha256"),
    omit(cb, "connection_sha256"),
    pb,
    rb,
    omit(sb, "connection_sha256"),
  ];
  const apiObservations = [
    apiObservationFor({ generation: 1, sessionHash: SESSION_A }),
    apiObservationFor({
      callId: CALL_B,
      generation: 2,
      turn: API_TURN_A,
      sessionHash: SESSION_A,
    }),
  ];
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

test("a session+apiTurn+generation conflict is caught when Call A's session is proven only via a same-connection helper call AND the conflicting call is API-only (finding 2b, round 18 regression fix: split-evidence session + API-only reused turn)", () => {
  const CALL_C = "3".repeat(64);
  const A = fullCall({ generation: 1 });
  const [dc, cc, pc, rc, sc] = fullCall({
    callId: CALL_C,
    turn: TURN_B,
    generation: 1,
  });
  const events = [
    ...A,
    { ...dc, sequence: 6 },
    { ...cc, sequence: 7 },
    pc,
    rc,
    { ...sc, sequence: 8 },
  ];
  const apiObservations = [
    // Call A: generation proven directly, but no direct session -- its
    // session is only resolvable via the connection-wide aggregate, which
    // Call C (below) is the one that actually proves.
    apiObservationFor({ generation: 1 }),
    // Call C: shares Call A's connection and proves SESSION_A for it.
    apiObservationFor({
      callId: CALL_C,
      generation: 1,
      turn: API_TURN_B,
      sessionHash: SESSION_A,
    }),
    // Call B: API-only (no provider-wire row at all), directly witnesses
    // SESSION_A + generation 2 while reusing Call A's apiTurn.
    apiObservationFor({
      callId: CALL_B,
      generation: 2,
      turn: API_TURN_A,
      sessionHash: SESSION_A,
    }),
  ];
  const result = run(events, { apiObservations });
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_call_connection_session_generation_or_turn_binding_conflict",
  );
});

test("an API-only call sharing the SAME session+generation+apiTurn as a fully-bound call is not a false conflict (finding 2b, round 18 regression guard: consistent API-only duplicate)", () => {
  const A = fullCall({ generation: 1 });
  const apiObservations = [
    apiObservationFor({ generation: 1, sessionHash: SESSION_A }),
    apiObservationFor({
      callId: CALL_B,
      generation: 1,
      turn: API_TURN_A,
      sessionHash: SESSION_A,
    }),
  ];
  const result = run(A, { apiObservations });
  assert.equal(result.status, "pass");
});

// --- VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212 round 2, [R2-F2] (PROBE_1):
// evaluateArgumentDispatchBinding never inspected event.provider, so wire
// rows genuinely carrying a DIFFERENT provider than the run under test
// (e.g. 'gemini_vertex' spliced into an 'openai_realtime' run) could reach
// a genuine pass.
test("a wire event carrying a different provider than the run under test fails, not passes (finding, round 2, R2-F2)", () => {
  const events = [
    delta({ provider: "gemini_vertex" }),
    complete({ provider: "gemini_vertex" }),
    dispatched(),
    apiResponseReceived(),
    resultSent({ provider: "gemini_vertex" }),
  ];
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
});

test("a single mismatched-provider row among otherwise-genuine openai rows still fails the call group (finding, round 2, R2-F2)", () => {
  const events = [
    delta(),
    complete({ provider: "gemini_vertex" }),
    dispatched(),
    apiResponseReceived(),
    resultSent(),
  ];
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.equal(result.status, "fail");
});

test("a run explicitly exercising gemini_vertex wire rows requires them to match (finding, round 2, R2-F2)", () => {
  const events = [
    delta({ provider: "gemini_vertex" }),
    complete({ provider: "gemini_vertex" }),
    dispatched(),
    apiResponseReceived(),
    resultSent({ provider: "gemini_vertex" }),
  ];
  const result = run(events, {
    provider: "openai_realtime",
    apiObservations: [apiObservationFor()],
  });
  assert.equal(result.status, "fail");
});

test("every provider-wire row missing event.provider stays non-pass, never a genuine pass (finding, round 2, R2-F2)", () => {
  const events = [
    omit(delta(), "provider"),
    omit(complete(), "provider"),
    dispatched(),
    apiResponseReceived(),
    omit(resultSent(), "provider"),
  ];
  const result = run(events, { apiObservations: [apiObservationFor()] });
  assert.notEqual(result.status, "pass");
});
