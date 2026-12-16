import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateAllCases } from "../../../tools/voice-d2-live-provider/scenario-evaluator.mjs";

const case_id = "VA-R03";
const turn = "a".repeat(64);
const conn = "f".repeat(64);
const session = "9".repeat(64);
// native-provider-observation.ts's emit() always stamps the connection's
// own fixed `provider` on every wire row ("openai" -- this run exercises
// provider: "openai_realtime"); api-observer-proxy.mjs never projects a
// `provider` field on apiObservations at all.
const slow = {
  tool_name: "get_booking",
  provider_turn_sha256: turn,
  call_id_sha256: "b".repeat(64),
  connection_sha256: conn,
  provider: "openai",
};
const fast = {
  tool_name: "search_service_knowledge",
  provider_turn_sha256: turn,
  call_id_sha256: "c".repeat(64),
  connection_sha256: conn,
  provider: "openai",
};
const opened = (call) => ({
  case_id,
  event_type: "arguments_complete",
  ...call,
});
const sent = (call) => ({ case_id, event_type: "tool_result_sent", ...call });
const apiResponseReceived = (call) => ({
  case_id,
  event_type: "api_response_received",
  correlation_sha256: call.call_id_sha256,
});
const completed = (call) => ({
  case_id,
  kind: "tool_execution",
  status_code: 200,
  outcome: "ok",
  session_sha256: session,
  generation: 1,
  ...call,
});
const nextTurnCreate = { case_id, event_type: "response_create", ...slow };
const events = [
  opened(slow),
  opened(fast),
  apiResponseReceived(fast),
  sent(fast),
  apiResponseReceived(slow),
  sent(slow),
  nextTurnCreate,
];
const api = [completed(fast), completed(slow)];
const run = (timeline, observations) =>
  evaluateAllCases({
    dryRun: false,
    selectedCases: [case_id],
    provider: "openai_realtime",
    events: timeline,
    apiObservations: observations,
  })[case_id].status;

test("a connection correlation or row count does not identify two provider calls", () => {
  const legacy = {
    case_id,
    event_type: "tool_result_sent",
    correlation_sha256: turn,
  };
  const tools = [
    { case_id, kind: "tool_execution", tool_name: "search_service_knowledge" },
    { case_id, kind: "tool_execution", tool_name: "get_booking" },
  ];
  assert.equal(run([legacy, legacy], tools), "not_run");
});

test("two initial calls in one turn map individually to reversed API completions and sends", () => {
  assert.equal(run(events, api), "pass");
  assert.equal(
    run(
      [
        opened(slow),
        opened(fast),
        apiResponseReceived(fast),
        sent(fast),
        apiResponseReceived(fast),
        sent(fast),
      ],
      api,
    ),
    "fail",
  );
  assert.equal(run(events, [completed(fast), completed(fast)]), "fail");
  assert.equal(run(events, [completed(slow), completed(fast)]), "fail");
  assert.equal(
    run(
      [
        opened(slow),
        opened(fast),
        apiResponseReceived(slow),
        sent(slow),
        apiResponseReceived(fast),
        sent(fast),
      ],
      api,
    ),
    "fail",
  );
  assert.equal(
    run(events, [
      completed({ ...fast, call_id_sha256: "d".repeat(64) }),
      completed(slow),
    ]),
    "fail",
  );
  assert.equal(
    run(events, [
      completed({ ...fast, tool_name: slow.tool_name }),
      completed(slow),
    ]),
    "fail",
  );
});

test("a missing row, provider turn, call digest or original same-turn pair is inconclusive", () => {
  assert.equal(run(events.slice(0, 3), api), "not_run");
  assert.equal(run(events, api.slice(0, 1)), "not_run");
  assert.equal(run(events.slice(2), api), "not_run");
  assert.equal(
    run(
      [
        opened(slow),
        opened({ ...fast, provider_turn_sha256: "d".repeat(64) }),
        apiResponseReceived(fast),
        sent(fast),
        apiResponseReceived(slow),
        sent(slow),
      ],
      api,
    ),
    "not_run",
  );
  assert.equal(
    run(events, [
      completed({ ...fast, call_id_sha256: "opaque-id" }),
      completed(slow),
    ]),
    "not_run",
  );
  assert.equal(
    run(
      [
        opened(slow),
        opened(fast),
        apiResponseReceived(fast),
        sent({ ...fast, provider_turn_sha256: undefined }),
        apiResponseReceived(slow),
        sent(slow),
      ],
      api,
    ),
    "not_run",
  );
});

test("the next turn's response_create must be dispatched exactly once after both reversed-order results", () => {
  // No next-turn dispatch yet observed: inconclusive, not a violation --
  // the harness's observation window may simply have ended first.
  assert.equal(
    run(
      [
        opened(slow),
        opened(fast),
        apiResponseReceived(fast),
        sent(fast),
        apiResponseReceived(slow),
        sent(slow),
      ],
      api,
    ),
    "not_run",
  );
  // Exactly one next-turn dispatch after both results: pass.
  assert.equal(run(events, api), "pass");
  // A SECOND response_create after the results is a witnessed duplicate
  // next-turn dispatch, even though everything else about the same-turn
  // pair is otherwise genuine.
  assert.equal(run([...events, nextTurnCreate], api), "fail");
  // A response_create witnessed BEFORE either result has been sent does not
  // count as the next turn's dispatch.
  assert.equal(
    run(
      [
        opened(slow),
        opened(fast),
        nextTurnCreate,
        apiResponseReceived(fast),
        sent(fast),
        apiResponseReceived(slow),
        sent(slow),
      ],
      api,
    ),
    "not_run",
  );
});

// --- VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212 round 2, [R2-F3] ---------

test("a response_create witnessed BETWEEN the two results (premature next-turn) fails (round 2, R2-F3, PROBE_2)", () => {
  assert.equal(
    run(
      [
        opened(slow),
        opened(fast),
        apiResponseReceived(fast),
        sent(fast),
        nextTurnCreate,
        apiResponseReceived(slow),
        sent(slow),
      ],
      api,
    ),
    "fail",
  );
});

test("slow and fast on two different connections fails, not passes (round 2, R2-F3)", () => {
  const otherConn = "e".repeat(64);
  assert.equal(
    run(
      [
        opened(slow),
        opened({ ...fast, connection_sha256: otherConn }),
        apiResponseReceived(fast),
        sent(fast),
        apiResponseReceived(slow),
        sent(slow),
      ],
      api,
    ),
    "fail",
  );
});

test("a sent row from a different connection than slow/fast fails (round 2, R2-F3)", () => {
  const otherConn = "e".repeat(64);
  assert.equal(
    run(
      [
        opened(slow),
        opened(fast),
        apiResponseReceived(fast),
        sent({ ...fast, connection_sha256: otherConn }),
        apiResponseReceived(slow),
        sent(slow),
      ],
      api,
    ),
    "fail",
  );
});

test("a sent row carrying a different provider than slow/fast fails (round 2, R2-F3)", () => {
  assert.equal(
    run(
      [
        opened(slow),
        opened(fast),
        apiResponseReceived(fast),
        sent({ ...fast, provider: "gemini_vertex" }),
        apiResponseReceived(slow),
        sent(slow),
      ],
      api,
    ),
    "fail",
  );
});

test("slow/fast carrying a provider different from the run under test fails (round 2, R2-F3)", () => {
  assert.equal(
    run(
      [
        { ...opened(slow), provider: "gemini_vertex" },
        { ...opened(fast), provider: "gemini_vertex" },
        apiResponseReceived(fast),
        { ...sent(fast), provider: "gemini_vertex" },
        apiResponseReceived(slow),
        { ...sent(slow), provider: "gemini_vertex" },
      ],
      api,
    ),
    "fail",
  );
});

test("a response_create from a foreign connection/provider fails even when it sits after both results (round 2, R2-F3, PROBE_2)", () => {
  const foreignCreate = {
    case_id,
    event_type: "response_create",
    connection_sha256: "e".repeat(64),
    provider: "gemini_vertex",
  };
  assert.equal(run([...events, foreignCreate], api), "fail");
});

test("a sequence reversal on the shared connection fails (round 2, R2-F3)", () => {
  assert.equal(
    run(
      [
        { ...opened(slow), sequence: 2 },
        { ...opened(fast), sequence: 1 },
        apiResponseReceived(fast),
        { ...sent(fast), sequence: 3 },
        apiResponseReceived(slow),
        { ...sent(slow), sequence: 4 },
      ],
      api,
    ),
    // opened(slow) at seq 2 precedes opened(fast) at seq 1 in array order --
    // sequence disagrees with array position.
    "fail",
  );
});

test("completed apiObservations rows at HTTP 500/error outcome fail, not pass (round 2, R2-F3, PROBE_2)", () => {
  assert.equal(
    run(events, [
      { ...completed(fast), status_code: 500, outcome: "error" },
      { ...completed(slow), status_code: 500, outcome: "error" },
    ]),
    "fail",
  );
});

test("completed apiObservations rows from two different sessions fail (round 2, R2-F3)", () => {
  assert.equal(
    run(events, [
      completed(fast),
      { ...completed(slow), session_sha256: "8".repeat(64) },
    ]),
    "fail",
  );
});

test("completed apiObservations rows at two different generations fail (round 2, R2-F3)", () => {
  assert.equal(
    run(events, [completed(fast), { ...completed(slow), generation: 2 }]),
    "fail",
  );
});

test("a missing api_response_received for either call stays inconclusive, not a pass (round 2, R2-F3)", () => {
  assert.equal(
    run(
      [
        opened(slow),
        opened(fast),
        sent(fast),
        apiResponseReceived(slow),
        sent(slow),
      ],
      api,
    ),
    "not_run",
  );
});

test("an api_response_received witnessed AFTER its own tool_result_sent fails (round 2, R2-F3)", () => {
  assert.equal(
    run(
      [
        opened(slow),
        opened(fast),
        sent(fast),
        apiResponseReceived(fast),
        apiResponseReceived(slow),
        sent(slow),
      ],
      api,
    ),
    "fail",
  );
});
