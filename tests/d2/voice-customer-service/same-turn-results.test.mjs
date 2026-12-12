import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateAllCases } from "../../../tools/voice-d2-live-provider/scenario-evaluator.mjs";

const case_id = "VA-R03";
const turn = "a".repeat(64);
const slow = {
  tool_name: "get_booking",
  provider_turn_sha256: turn,
  call_id_sha256: "b".repeat(64),
};
const fast = {
  tool_name: "search_service_knowledge",
  provider_turn_sha256: turn,
  call_id_sha256: "c".repeat(64),
};
const opened = (call) => ({
  case_id,
  event_type: "arguments_complete",
  ...call,
});
const sent = (call) => ({ case_id, event_type: "tool_result_sent", ...call });
const completed = (call) => ({
  case_id,
  kind: "tool_execution",
  status_code: 200,
  outcome: "ok",
  ...call,
});
const events = [opened(slow), opened(fast), sent(fast), sent(slow)];
const api = [completed(fast), completed(slow)];
const run = (timeline, observations) =>
  evaluateAllCases({
    dryRun: false,
    selectedCases: [case_id],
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
    run([opened(slow), opened(fast), sent(fast), sent(fast)], api),
    "fail",
  );
  assert.equal(run(events, [completed(fast), completed(fast)]), "fail");
  assert.equal(run(events, [completed(slow), completed(fast)]), "fail");
  assert.equal(
    run([opened(slow), opened(fast), sent(slow), sent(fast)], api),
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
        sent(fast),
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
        sent({ ...fast, provider_turn_sha256: undefined }),
        sent(slow),
      ],
      api,
    ),
    "not_run",
  );
});
