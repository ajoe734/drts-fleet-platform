import assert from "node:assert/strict";
import test from "node:test";
import {
  assessExecutedRecovery,
  createFaultExecutionLedger,
  executeFault,
} from "./fault-execution.mjs";
import { assessRecovery, scheduleFaults } from "./fault-policy.mjs";
import {
  createOfflineFaultStore,
  reconcileFault,
} from "./fault-reconciliation.mjs";

// Keep the active call and status rows from fault-recovery-correlation.test.mjs
// (#4251). The conflicting observation changes only other.resourceRef.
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
    [committed],
    20,
  );
  const store = createOfflineFaultStore();
  const ledger = createFaultExecutionLedger(store);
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
  return (reads, openChannels = 0) => {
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

    // Join the stored claim and completion to an independent boundary receipt.
    const row = store.read(record.key);
    row.receipt = {
      ...row.completion,
      key: row.key,
      trigger: row.trigger,
      booking: structuredClone(booking),
      observed: structuredClone(observed),
    };
    const reconciled = reconcileFault(row, { key: record.key, trigger }, 72);
    assert.equal(reconciled.dispatchedAtMs, 20);
    if (reconciled.ok) assert.deepEqual(reconciled.outcome, direct);
    const { ok, firstFailedStage, reason, cleanup } = direct;
    return {
      assessment: { ok, firstFailedStage, reason, cleanup },
      reconciliation: {
        ok: reconciled.ok,
        status: reconciled.status,
        firstFailedStage: reconciled.firstFailedStage,
        reason: reconciled.reason,
        cleanup: reconciled.cleanup,
      },
    };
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
const conflicting = { ...other, resourceRef: first.resourceRef };
const success = {
  assessment: {
    ok: true,
    firstFailedStage: null,
    reason: null,
    cleanup: "clean",
  },
  reconciliation: {
    ok: true,
    status: "succeeded",
    firstFailedStage: null,
    reason: null,
    cleanup: "clean",
  },
};
const denied = {
  assessment: {
    ok: false,
    firstFailedStage: "recovery",
    reason: "missing_recovery_proof",
    cleanup: "clean",
  },
  reconciliation: {
    ok: false,
    status: "unknown",
    firstFailedStage: "reconciliation",
    reason: "missing_recovery_proof",
    cleanup: "pending",
  },
};

for (const kind of ["api_timeout", "provider_disconnect"]) {
  for (const otherFirst of [true, false]) {
    test(`${kind} rejects two creation receipts claiming one order, other task ${otherFirst ? "first" : "last"}`, async () => {
      const assess = await probe(kind);
      const pair = (row) => (otherFirst ? [row, first] : [first, row]);
      assert.deepEqual(assess(pair(other)), success);
      assert.deepEqual(assess(pair(conflicting)), denied);
    });
  }

  test(`${kind} allows independent receipt reads and keeps execution replay checks`, async () => {
    const assess = await probe(kind);
    assert.deepEqual(assess([first, other, second]), success);
    assert.deepEqual(assess([first, other, replay]), denied);
    assert.deepEqual(
      assess([
        first,
        { ...other, executionRef: "exec_A", correlationRef: "exec_A" },
      ]),
      denied,
    );
  });

  test(`${kind} checks creation receipts even between two interleaved tasks`, async () => {
    const assess = await probe(kind);
    const reread = {
      ...other,
      toolCallIdHash: "4".repeat(64),
      executionRef: "exec_D",
      correlationRef: "exec_D",
    };
    const third = {
      ...reread,
      taskRef: "three",
      operationRef: "op-three",
      receiptId: "receipt-three",
    };
    assert.deepEqual(assess([other, first, reread]), success);
    assert.deepEqual(
      assess([other, first, { ...third, resourceRef: "order-three" }]),
      success,
    );
    assert.deepEqual(assess([other, first, third]), denied);
    assert.deepEqual(assess([third, first, other]), denied);
  });

  test(`${kind} only successful creation status can claim order ownership`, async () => {
    const assess = await probe(kind);
    for (const change of [
      { toolName: "get_booking" },
      { toolName: "list_bookings" },
      { effect: "change_booking" },
      { effect: "cancel_booking" },
      { status: "pending" },
      { status: "rejected" },
      { outcome: "rejected" },
      { statusCode: 500 },
      { errorCode: "RESOURCE_NOT_ACCESSIBLE" },
    ]) {
      const unrelated = { ...conflicting, ...change };
      assert.deepEqual(assess([unrelated, first]), success);
      assert.deepEqual(assess([first, unrelated]), success);
      assert.deepEqual(assess([unrelated]), denied);
    }
  });

  test(`${kind} keeps the original failure and independent cleanup verdict`, async () => {
    const assess = await probe(kind);
    assert.deepEqual(assess([first, conflicting, second], 1), {
      ...denied,
      assessment: { ...denied.assessment, cleanup: "leaked" },
    });
  });
}
