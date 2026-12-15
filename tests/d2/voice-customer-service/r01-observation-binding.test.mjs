import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateAllCases } from "../../../tools/voice-d2-live-provider/scenario-evaluator.mjs";

const case_id = "VA-R01";
const CALL_A = "1".repeat(64);
const CONN_A = "a".repeat(64);
const TOOL = "search_service_knowledge";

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
} = {}) {
  return [
    {
      case_id,
      event_type: "argument_delta",
      call_id_sha256: callId,
      connection_sha256: connectionId,
      generation,
      tool_name: toolName,
    },
    {
      case_id,
      event_type: "arguments_complete",
      call_id_sha256: callId,
      connection_sha256: connectionId,
      generation,
      tool_name: toolName,
    },
    {
      case_id,
      event_type: "tool_dispatched",
      call_id_sha256: callId,
      connection_sha256: connectionId,
      generation,
      tool_name: toolName,
    },
    {
      case_id,
      event_type: "tool_result_sent",
      call_id_sha256: callId,
      connection_sha256: connectionId,
      generation,
      tool_name: toolName,
    },
  ];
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

test("a complete, correctly-ordered, single-call record passes", () => {
  const result = run(fullCall());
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
  const result = run(events);
  assert.equal(result.status, "pass");
});

test("unrelated noise from other incomplete calls does not block a genuine single-call pass", () => {
  const events = [
    ...fullCall(),
    { case_id, event_type: "tool_dispatched", call_id_sha256: "9".repeat(64) },
    { case_id, event_type: "argument_delta", call_id_sha256: "8".repeat(64) },
  ];
  const result = run(events);
  assert.equal(result.status, "pass");
});

test("cross-connection evidence for the same call ID fails instead of passing", () => {
  const events = fullCall();
  events[3] = { ...events[3], connection_sha256: "b".repeat(64) };
  const result = run(events);
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_generation_or_tool_call_identity_conflict",
  );
});

test("cross-generation evidence for the same call ID fails instead of passing", () => {
  const events = fullCall();
  events[2] = { ...events[2], generation: 2 };
  const result = run(events);
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_generation_or_tool_call_identity_conflict",
  );
});

test("cross-tool evidence for the same call ID fails instead of passing", () => {
  const events = fullCall();
  events[2] = { ...events[2], tool_name: "get_booking" };
  const result = run(events);
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_generation_or_tool_call_identity_conflict",
  );
});

test("premature dispatch before arguments_complete fails the dispatch-order invariant", () => {
  const [delta, complete, dispatch, resultSent] = fullCall();
  const events = [delta, dispatch, complete, resultSent];
  const result = run(events);
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a result observed before its own dispatch fails the dispatch-order invariant", () => {
  const [delta, complete, dispatch, resultSent] = fullCall();
  const events = [delta, complete, resultSent, dispatch];
  const result = run(events);
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "tool_dispatched_before_arguments_complete_or_result_before_dispatch",
  );
});

test("a duplicate tool_dispatched for the same call is a witnessed violation", () => {
  const events = fullCall();
  events.push({ ...events[2], elapsed_ms: 1 });
  const result = run(events);
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_generation_or_tool_call_identity_conflict",
  );
});

test("a duplicate tool_result_sent for the same call (erroneous double-send) is a witnessed violation", () => {
  const events = fullCall();
  events.push({ ...events[3], elapsed_ms: 1 });
  const result = run(events);
  assert.equal(result.status, "fail");
  assert.equal(
    result.reason,
    "cross_connection_generation_or_tool_call_identity_conflict",
  );
});

test("a missing tool_dispatched for the only correlated call stays unverified, not passed or failed", () => {
  const [delta, complete, , resultSent] = fullCall();
  const result = run([delta, complete, resultSent]);
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("a missing call_id_sha256 correlation on every event stays unverified", () => {
  const events = fullCall().map((event) => {
    const rest = { ...event };
    delete rest.call_id_sha256;
    return rest;
  });
  const result = run(events);
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "no_hosted_evidence");
});

test("Gemini Live stays not_run with the original protocol-boundary reason regardless of event shape", () => {
  const result = run(fullCall(), { provider: "gemini_live" });
  assert.equal(result.status, "not_run");
  assert.equal(result.reason, "provider_protocol_has_no_arguments_delta");
});
