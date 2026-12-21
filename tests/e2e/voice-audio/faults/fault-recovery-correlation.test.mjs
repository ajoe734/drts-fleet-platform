import assert from "node:assert/strict";
import test from "node:test";
import {
  assessExecutedRecovery,
  createFaultExecutionLedger,
  executeFault,
} from "./fault-execution.mjs";
import { assessRecovery, scheduleFaults } from "./fault-policy.mjs";
import { createOfflineFaultStore } from "./fault-reconciliation.mjs";

// Active-call observations based on statusRead and restored in fault-policy.
const transaction = {
  taskRef: "task",
  operationRef: "operation",
  receiptId: "receipt",
};
const connection = {
  callIdHash: "a".repeat(64),
  sessionIdHash: "b".repeat(64),
  connectionIdHash: "c".repeat(64),
  generation: 3,
};
const source = {
  ...connection,
  ...transaction,
  turnId: "utt_r09_02",
  playbackIdHash: "3".repeat(64),
  providerTurnIdHash: "d".repeat(64),
  apiTurnIdHash: "e".repeat(64),
  itemIdHash: "1".repeat(64),
  toolCallIdHash: "2".repeat(64),
  confirmationId: "confirmation",
  proposalVersion: 2,
  playbackGeneration: 7,
};
const tool = { ...source, toolName: "respond_to_confirmation" };
const committed = {
  ...source,
  eventId: "commit",
  type: "receipt_committed",
  atMs: 20,
  toolEvents: [
    { ...source, type: "argument_delta", sequence: 1 },
    { ...tool, type: "arguments_complete", sequence: 2 },
    { ...tool, type: "tool_dispatched" },
    { ...tool, type: "tool_execution", statusCode: 201, outcome: "ok" },
    { ...tool, type: "tool_result_sent", sequence: 3 },
  ],
};
const rejected = {
  ...connection,
  eventId: "rejected",
  type: "provider_schema_rejected",
  toolCallIdHash: "9".repeat(64),
  atMs: 19,
};
const booking = {
  action: "create_owned_order",
  intentId: "intent",
  operationRef: "operation",
  confirmationId: "confirmation",
  proposalVersion: 2,
  draftVersion: 1,
  receiptId: "receipt",
  receiptVersion: 1,
  orderId: "order",
  orderVersion: 1,
  qualificationSha256: "3".repeat(64),
  requirementsSha256: "4".repeat(64),
  callState: "awaiting_dispatch",
  hangup: null,
  dispatchWorkId: "dispatch",
};
const command = {
  callIdHash: source.callIdHash,
  commandId: "receipt",
  intentId: "intent",
  action: "create_owned_order",
  status: "succeeded",
  orderId: "order",
  resultVersion: 1,
};

function statusRead(toolId, executionRef) {
  return {
    ...transaction,
    toolName: "get_operation_status",
    toolCallIdHash: toolId.repeat(64),
    executionRef,
    correlationRef: executionRef,
    statusCode: 200,
    outcome: "ok",
    effect: "create_booking",
    status: "succeeded",
    resourceRef: "order",
  };
}

function restored(active) {
  return {
    ...active,
    ...transaction,
    type: "session_restored",
    reconnectedAtMs: 30,
    snapshot: {
      ...active,
      ...transaction,
      atMs: 35,
      orderId: "order",
      confirmationArmed: false,
    },
    staleConfirmation: {
      ...source,
      atMs: 60,
      outcome: "rejected",
      reason: "stale_generation",
    },
  };
}

async function probe(kind) {
  const [trigger] = scheduleFaults(
    {
      ...source,
      seed: "r09",
      startedAtMs: 10,
      triggerTimeoutMs: 20,
      recoveryTimeoutMs: 50,
      cleanupTimeoutMs: 10,
      faults: [kind],
      handoff: null,
    },
    [rejected, committed],
    20,
  );
  const ledger = createFaultExecutionLedger(createOfflineFaultStore());
  let calls = 0;
  const record = executeFault(
    ledger,
    "run",
    trigger,
    { [kind]: () => calls++ },
    () => 20,
  );
  await record.promise;
  assert.equal(record.status, "succeeded");
  assert.equal(calls, 1);

  const reconnect = kind === "provider_disconnect";
  const active = reconnect
    ? { ...connection, connectionIdHash: "5".repeat(64), generation: 6 }
    : connection;
  return (reads, changes = {}, openChannels = 0) => {
    const observed = {
      confirmation: { ...source, decision: "confirm", atMs: 13, expiresMs: 19 },
      before: { ...source, atMs: 20, booking },
      fault: {
        ...source,
        type: reconnect ? "provider_disconnected" : "api_timeout",
        triggerId: "commit",
        atMs: 21,
      },
      recovery: {
        ...(reconnect
          ? restored(active)
          : { ...source, type: "operation_reconciled" }),
        triggerId: "commit",
        atMs: 69,
        lookup: "get_operation_status",
        dispatches: reads.map((row, i) => ({
          ...active,
          atMs: 40 + i * 5,
          ...row,
        })),
        booking: { ...booking },
        commands: [command],
        durableCommitCount: 1,
        unexpectedWrites: 0,
        handoff: null,
        ...changes,
      },
      cleanup: {
        callIdHash: source.callIdHash,
        atMs: 71,
        openChannels,
        openBridges: 0,
        openExternalMedia: 0,
        openProviderSessions: 0,
        orphanedFixtures: 0,
        orphanedOffers: 0,
        orphanedRecordings: 0,
      },
    };
    const direct = assessRecovery(trigger, observed, 72);
    const executed = assessExecutedRecovery(record, trigger, observed, 72);
    assert.deepEqual(executed, direct);
    const { ok, firstFailedStage, reason, cleanup } = direct;
    return { ok, firstFailedStage, reason, cleanup };
  };
}

const first = statusRead("6", "exec_A");
const replay = statusRead("7", "exec_A");
const second = statusRead("7", "exec_B");
const other = {
  ...statusRead("8", "exec_C"),
  taskRef: "two",
  operationRef: "op-two",
  receiptId: "receipt-two",
  resourceRef: "order-two",
};
const success = {
  ok: true,
  firstFailedStage: null,
  reason: null,
  cleanup: "clean",
};
const denied = {
  ok: false,
  firstFailedStage: "recovery",
  reason: "missing_recovery_proof",
  cleanup: "clean",
};

for (const kind of ["api_timeout", "provider_disconnect"]) {
  test(`${kind} rejects one execution replayed under a second tool ID`, async () => {
    const assess = await probe(kind);
    assert.deepEqual(assess([first, replay]), denied);
    assert.deepEqual(assess([replay, first]), denied);
    assert.deepEqual(assess([first, other, replay]), denied);
    assert.deepEqual(assess([first, { ...replay, atMs: 40 }]), denied);
  });

  test(`${kind} accepts two independent reads of the same receipt`, async () => {
    const assess = await probe(kind);
    assert.deepEqual(assess([first, second]), success);
    assert.deepEqual(assess([second, first]), success);
    assert.deepEqual(assess([first, other, second]), success);
    assert.deepEqual(assess([first, { ...second, atMs: 40 }]), success);
  });

  test(`${kind} binds each reply to its own normalized execution reference`, async () => {
    const assess = await probe(kind);
    for (const row of [
      { ...second, correlationRef: "exec_A" },
      { ...second, correlationRef: undefined },
      { ...second, executionRef: undefined },
      statusRead("7", undefined),
      statusRead("7", " "),
      statusRead("7", "exec_A "),
      statusRead("7", "x".repeat(161)),
    ]) {
      assert.deepEqual(assess([first, row]), denied);
      assert.deepEqual(assess([row, first]), denied);
    }
    assert.deepEqual(
      assess([first, statusRead("7", "x".repeat(160))]),
      success,
    );
  });

  for (const otherFirst of [true, false]) {
    test(`${kind} rejects a shared execution across transactions, other task ${otherFirst ? "first" : "last"}`, async () => {
      const assess = await probe(kind);
      const pair = (row) => (otherFirst ? [row, first] : [first, row]);
      assert.deepEqual(assess(pair(other)), success);
      assert.deepEqual(
        assess(
          pair({ ...other, executionRef: "exec_A", correlationRef: "exec_A" }),
        ),
        denied,
      );
      assert.deepEqual(
        assess(pair({ ...other, correlationRef: "exec_A" })),
        denied,
      );
      for (const key of Object.keys(transaction)) {
        assert.deepEqual(
          assess(pair({ ...other, [key]: transaction[key] })),
          denied,
        );
      }
    });
  }

  test(`${kind} keeps companion reads and other tasks separate from status proof`, async () => {
    const assess = await probe(kind);
    const get = {
      ...first,
      toolName: "get_booking",
      toolCallIdHash: "0".repeat(64),
    };
    const list = {
      ...transaction,
      toolName: "list_bookings",
      toolCallIdHash: "f".repeat(64),
    };
    assert.deepEqual(assess([get, other, list]), denied);
    assert.deepEqual(assess([get, other, first, list]), success);
    assert.deepEqual(assess([first, list, other, get, second]), success);
    assert.deepEqual(assess([first, list, other, get, replay]), denied);
    const callback = {
      taskRef: "callback",
      operationRef: "op-callback",
      receiptId: "receipt-callback",
      toolCallIdHash: "8".repeat(64),
      toolName: "prepare_callback",
    };
    assert.deepEqual(assess([first, callback]), success);
  });

  test(`${kind} a fresh execution cannot bypass tool, connection, time or order checks`, async () => {
    const assess = await probe(kind);
    for (const change of [
      { toolCallIdHash: first.toolCallIdHash },
      { toolCallIdHash: source.toolCallIdHash },
      { toolCallIdHash: rejected.toolCallIdHash },
      { generation: 2 },
      { connectionIdHash: "4".repeat(64) },
      { atMs: 39 },
      { resourceRef: "order-two" },
      { toolName: "respond_to_confirmation" },
    ]) {
      assert.deepEqual(
        assess([first, { ...second, ...change }]),
        denied,
        JSON.stringify(change),
      );
    }
  });

  test(`${kind} still requires the original command and reports cleanup independently`, async () => {
    const assess = await probe(kind);
    for (const change of [
      { commands: [{ ...command, commandId: "receipt-two" }] },
      { booking: { ...booking, receiptId: "receipt-two" } },
      { durableCommitCount: 2 },
    ]) {
      assert.deepEqual(assess([first, second], change), {
        ...denied,
        firstFailedStage: "receipt",
        reason: "receipt_mismatch",
      });
    }
    assert.deepEqual(assess([first, replay], {}, 1), {
      ...denied,
      cleanup: "leaked",
    });
    assert.deepEqual(assess([first, second], {}, 1), {
      ok: false,
      firstFailedStage: "cleanup",
      reason: "cleanup_leaked",
      cleanup: "leaked",
    });
  });
}
