import assert from "node:assert/strict";
import test from "node:test";
import { scheduleFaults } from "./fault-policy.mjs";
import { authorizedToolEvent } from "./fault-authority.mjs";
import {
  createFaultExecutionLedger,
  executeFault,
} from "./fault-execution.mjs";
import { createOfflineFaultStore } from "./fault-reconciliation.mjs";

const source = {
  callIdHash: "1".repeat(64),
  sessionIdHash: "2".repeat(64),
  connectionIdHash: "3".repeat(64),
  generation: 3,
  turnId: "utt_02",
  playbackIdHash: "4".repeat(64),
  playbackGeneration: 7,
  providerTurnIdHash: "5".repeat(64),
  apiTurnIdHash: "6".repeat(64),
  itemIdHash: "7".repeat(64),
  toolCallIdHash: "8".repeat(64),
  taskRef: "task",
  confirmationId: "confirmation",
  proposalVersion: 2,
  operationRef: "operation",
  receiptId: "receipt",
};

const plan = {
  ...source,
  seed: "tool",
  startedAtMs: 0,
  triggerTimeoutMs: 30,
  recoveryTimeoutMs: 50,
  cleanupTimeoutMs: 10,
  handoff: null,
  faults: ["hangup", "worker_restart", "provider_disconnect", "api_timeout"],
};

const toolName = "respond_to_confirmation";
function observed(type = "operation_accepted", binding = source) {
  return {
    ...binding,
    eventId: type,
    type,
    atMs: 20,
    toolEvents: [
      { ...binding, type: "argument_delta", sequence: 1 },
      { ...binding, type: "argument_delta", sequence: 2 },
      { ...binding, type: "arguments_complete", sequence: 3, toolName },
      { ...binding, type: "tool_dispatched", toolName },
      {
        ...binding,
        type: "tool_execution",
        toolName,
        statusCode: 201,
        outcome: "ok",
      },
      { ...binding, type: "tool_result_sent", sequence: 4, toolName },
    ],
  };
}

function triggers(...events) {
  return scheduleFaults(plan, events, 20)
    .filter((row) => row.status === "triggered")
    .map((row) => row.kind)
    .sort();
}

test("C06 each tool stage needs its own complete source, including both distinct turn digests", () => {
  assert.equal(authorizedToolEvent(plan, observed()), true);
  assert.deepEqual(
    triggers(observed(), observed("receipt_committed")),
    [...plan.faults].sort(),
  );
  for (const field of Object.keys(source)) {
    const incomplete = { ...plan };
    delete incomplete[field];
    assert.throws(
      () => scheduleFaults(incomplete, [observed()], 20),
      /invalid_fault_plan/,
      field,
    );
    for (const changed of [
      undefined,
      typeof source[field] === "number" ? source[field] + 1 : "a".repeat(64),
    ]) {
      for (const type of ["operation_accepted", "receipt_committed"]) {
        const event = observed(type);
        event[field] = changed;
        assert.deepEqual(triggers(event), [], field);
        for (let index = 0; index < event.toolEvents.length; index++) {
          const sample = observed(type);
          sample.toolEvents[index][field] = changed;
          assert.deepEqual(triggers(sample), [], field + " at " + index);
        }
      }
    }
  }
});

test("C06 neither matching empty evidence nor synthetic turn or generation defaults establish a source", () => {
  for (const invalid of [
    { connectionIdHash: "connection" },
    { toolCallIdHash: " " },
    { providerTurnIdHash: "turn" },
    { apiTurnIdHash: "resp_call" },
    { itemIdHash: "a".repeat(63) },
    { turnId: " " },
    { generation: 0 },
    { generation: 1.5 },
    { generation: Number.MAX_SAFE_INTEGER + 1 },
    { playbackGeneration: 0 },
    { playbackIdHash: null },
    { taskRef: "" },
    { receiptId: null },
  ]) {
    const binding = { ...source, ...invalid };
    assert.throws(
      () =>
        scheduleFaults(
          { ...plan, ...invalid },
          [observed("operation_accepted", binding)],
          20,
        ),
      /invalid_fault_plan/,
    );
  }
});

test("C06 missing or unordered wire, duplicate dispatch and unsuccessful API evidence never arm a fault", () => {
  const rows = observed().toolEvents;
  const [delta, second, complete, dispatch, api, result] = rows;
  for (const toolEvents of [
    undefined,
    null,
    [],
    rows.slice(2),
    rows.slice(0, -1),
    [delta, dispatch, complete, api, result],
    [delta, complete, api, result],
    [delta, complete, dispatch, result],
    [delta, complete, dispatch, result, api],
    [second, delta, ...rows.slice(2)],
    [...rows, result],
    [...rows, { ...dispatch, generation: 2 }],
    [...rows, { ...api, toolName: "get_booking" }],
    [
      delta,
      complete,
      dispatch,
      api,
      { ...result, sequence: complete.sequence },
    ],
    [
      delta,
      complete,
      dispatch,
      api,
      { ...result, toolName: "prepare_booking" },
    ],
    ...[
      { outcome: "rejected" },
      { statusCode: 500 },
      { errorCode: "PROPOSAL_EXPIRED" },
      { statusCode: undefined },
      { outcome: "unknown" },
    ].map((change) => [
      delta,
      complete,
      dispatch,
      { ...api, ...change },
      result,
    ]),
  ])
    assert.deepEqual(triggers({ ...observed(), toolEvents }), []);
  assert.deepEqual(
    triggers({
      ...observed(),
      replyPending: true,
      toolEvents: rows.slice(0, -1),
    }),
    [],
  );
  assert.deepEqual(
    triggers({ ...observed("receipt_committed"), replyPending: true }),
    [],
  );
});

test("C07 a rejected ID cannot be rehabilitated by a success or duplicate dispatch, a fresh call can proceed", async () => {
  const rejection = {
    type: "provider_schema_rejected",
    eventId: "rejected",
    atMs: 20,
    callIdHash: source.callIdHash,
    sessionIdHash: source.sessionIdHash,
    generation: source.generation,
    toolCallIdHash: source.toolCallIdHash,
  };
  const event = observed();
  assert.deepEqual(triggers(rejection, event), []);
  assert.deepEqual(triggers(event, rejection), []);
  const [trigger] = scheduleFaults(
    { ...plan, faults: ["hangup"] },
    [{ ...rejection, toolCallIdHash: "9".repeat(64) }, event],
    20,
  );
  const ledger = createFaultExecutionLedger(createOfflineFaultStore());
  let calls = 0;
  const send = () =>
    executeFault(ledger, "run", trigger, { hangup: () => calls++ }, () => 20);
  await Promise.all([send().promise, send().promise]);
  assert.equal(calls, 1);
  assert.deepEqual(trigger.rejectedToolCallIds, ["9".repeat(64)]);
  assert.ok(Object.isFrozen(trigger.rejectedToolCallIds));
});

test("C06 a second observation cannot hide a rejected ID or a contradictory dispatch in the same prefix", () => {
  const event = observed();
  const rejected = {
    ...source,
    eventId: "rejection",
    atMs: 10,
    type: "provider_schema_rejected",
  };
  assert.deepEqual(triggers(rejected, event), []);
  assert.deepEqual(
    triggers({ ...rejected, toolCallIdHash: "f".repeat(64) }, event),
    ["hangup", "worker_restart"],
  );
  const conflict = observed("receipt_committed");
  conflict.toolEvents.push({ ...conflict.toolEvents[3], generation: 1 });
  assert.deepEqual(triggers(event, conflict), []);
  assert.deepEqual(triggers(conflict, event), []);
  const changed = observed("receipt_committed");
  changed.toolEvents[4].statusCode = 200;
  assert.deepEqual(triggers(event, changed), []);
  const unrelated = observed("receipt_committed", {
    ...source,
    taskRef: "other",
    operationRef: "other",
    receiptId: "other",
    toolCallIdHash: "0".repeat(64),
  });
  assert.deepEqual(triggers(unrelated, event), ["hangup", "worker_restart"]);
});

test("C06 a contradictory dispatch or stale output cannot disappear behind a generation filter", () => {
  const event = observed();
  for (const type of [
    "tool_dispatched",
    "tool_execution",
    "api_response_received",
    "tool_result_sent",
  ]) {
    const conflict = {
      ...source,
      eventId: "later",
      type,
      generation: 2,
      atMs: 20,
    };
    assert.deepEqual(triggers(event, conflict), []);
    assert.deepEqual(triggers(event, { ...conflict, atMs: 21 }), [
      "hangup",
      "worker_restart",
    ]);
    assert.deepEqual(
      triggers(event, { ...conflict, toolCallIdHash: "0".repeat(64) }),
      ["hangup", "worker_restart"],
    );
  }
});
