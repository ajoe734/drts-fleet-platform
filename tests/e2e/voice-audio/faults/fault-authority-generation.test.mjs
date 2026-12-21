import assert from "node:assert/strict";
import test from "node:test";
import { toolHistory } from "./fault-authority.mjs";
import { scheduleFaults } from "./fault-policy.mjs";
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

const stale = { ...source, generation: 2 };
const accepted = observed();
const committed = observed("receipt_committed");
const oldCommit = observed("receipt_committed", stale);
const oldResult = {
  ...oldCommit.toolEvents.at(-1),
  eventId: "result",
  atMs: 20,
};
const acceptanceFaults = ["hangup", "worker_restart"];
const commitFaults = ["api_timeout", "provider_disconnect"];

// Pass every row, including waiting/timeout, through the real ledger. Only
// the clock, observed inputs, store and dispatch boundaries are offline.
async function check(events, expected, nowMs = 20, config = plan) {
  const rows = scheduleFaults(config, events, nowMs);
  const ledger = createFaultExecutionLedger(createOfflineFaultStore());
  const calls = [];
  const boundaries = Object.fromEntries(
    config.faults.map((kind) => [kind, () => calls.push(kind)]),
  );
  const records = rows.map((row) =>
    executeFault(ledger, "run", row, boundaries, () => nowMs),
  );
  await Promise.all(records.map((record) => record.promise));

  const triggered = rows.filter((row) => row.status === "triggered");
  const kinds = [...expected].sort();
  assert.deepEqual(
    { triggered: triggered.map((row) => row.kind).sort(), calls: calls.sort() },
    { triggered: kinds, calls: kinds },
  );
  assert.equal(rows.length, config.faults.length);
  assert.equal(ledger.byKey.size, kinds.length);
  for (const [index, row] of rows.entries()) {
    const record = records[index];
    if (expected.includes(row.kind)) {
      assert.equal(record.status, "succeeded");
      assert.equal(record.dispatched, true);
    } else {
      assert.equal(
        row.status,
        nowMs < row.triggerDeadlineMs ? "waiting" : "timeout",
      );
      assert.equal(row.triggerId, null);
      assert.equal(record.status, "ineligible");
      assert.equal(record.reason, row.status);
      assert.equal(record.dispatched, false);
    }
  }
}

for (const [order, pair] of [
  ["current first", (current, old) => [current, old]],
  ["stale first", (current, old) => [old, current]],
]) {
  test(`C06 generation 3 acceptance conflicts with a complete generation 2 receipt, ${order}`, async () => {
    await check(pair(accepted, oldCommit), []);
  });

  test(`C06 generation 3 receipt conflicts with a generation 2 acceptance, ${order}`, async () => {
    await check(pair(committed, observed("operation_accepted", stale)), []);
  });

  test(`C06 a stale dispatch conflicts even before its reply, ${order}`, async () => {
    const pending = {
      ...oldCommit,
      replyPending: true,
      toolEvents: oldCommit.toolEvents.slice(0, -1),
    };
    await check(pair(accepted, pending), []);
  });

  for (const [reason, change] of [
    ["another operation", { operationRef: "other" }],
    ["another tool", { toolCallIdHash: "9".repeat(64) }],
    [
      "another receipt and connection",
      { receiptId: "other-receipt", connectionIdHash: "f".repeat(64) },
    ],
    ["zero generation", { generation: 0 }],
    ["undefined generation", { generation: undefined }],
  ]) {
    test(`C06 an identical trace cannot hide ${reason} on replay, ${order}`, async () => {
      for (const current of [accepted, committed]) {
        const extra = {
          ...current,
          eventId: "extra",
          generation: 2,
          ...change,
        };
        const events = pair(current, extra);
        assert.equal(toolHistory(plan, events, 20), null);
        await check(events, []);
      }
    });
  }

  test(`C06 standalone stale dispatch, API and output evidence also block both triggers, ${order}`, async () => {
    for (const type of [
      "tool_dispatched",
      "tool_execution",
      "api_response_received",
      "tool_result_sent",
    ]) {
      const extra = { ...stale, atMs: 20, eventId: type, type };
      await check([...pair(accepted, extra), committed], []);
    }
  });
}

test("C06 an old trace or standalone output conflicts even before a current observation arrives", async () => {
  for (const event of [oldCommit, oldResult]) {
    assert.equal(toolHistory(plan, [event], 20), null);
    await check([event], []);
  }
});

test("C06 the envelope alone neither authorizes a trigger nor duplicates a current dispatch", async () => {
  const replay = { ...observed(), generation: 2 };
  await check([replay], []);
  await check([replay, accepted], acceptanceFaults);
  await check([accepted, replay], acceptanceFaults);
});

test("C06 a conflict enters the prefix at 21 ms and stays ineligible at timeout", async () => {
  for (const event of [oldCommit, oldResult]) {
    const events = [accepted, { ...event, atMs: 21 }];
    await check(events, acceptanceFaults);
    await check(events, [], 21);
    await check(events, [], 30);
  }
});

test("C06 a reused tool or operation cannot hide behind a changed binding or event ID", async () => {
  for (const binding of [
    stale,
    { ...stale, operationRef: "other" },
    { ...stale, toolCallIdHash: "9".repeat(64) },
  ]) {
    const old = observed("operation_accepted", binding);
    await check([accepted, old], []);
    await check([{ ...old, eventId: "other" }, accepted], []);
  }
});

test("C06 unrelated calls, sessions and tools leave the original acceptance intact", async () => {
  const otherTool = "9".repeat(64);
  for (const other of [
    observed("receipt_committed", { ...stale, callIdHash: "a".repeat(64) }),
    observed("receipt_committed", { ...stale, sessionIdHash: "b".repeat(64) }),
    observed("receipt_committed", {
      ...stale,
      taskRef: "other",
      operationRef: "other",
      receiptId: "other",
      toolCallIdHash: otherTool,
    }),
    { ...oldResult, toolCallIdHash: otherTool },
  ]) {
    await check([other, accepted], acceptanceFaults);
    await check([accepted, other], acceptanceFaults);
  }
});

test("C06 current observations arm only their own faults and share an identical trace", async () => {
  await check([accepted], acceptanceFaults);
  await check([committed], commitFaults);
  await check([accepted, committed], plan.faults);
  await check([committed, accepted], plan.faults);
});

test("C06 a tool conflict leaves media scheduling independent", async () => {
  const frame = {
    ...source,
    eventId: "frame",
    type: "rtp_frame",
    atMs: 20,
    direction: "caller",
    channelIdHash: "a".repeat(64),
  };
  await check([accepted, frame, oldCommit], ["rtp_loss"], 20, {
    ...plan,
    faults: [...plan.faults, "rtp_loss"],
  });
});
