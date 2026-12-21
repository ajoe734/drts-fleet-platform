import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  assessExecutedRecovery,
  createFaultExecutionLedger,
  executeFault,
} from "./fault-execution.mjs";
import { assessRecovery, scheduleFaults } from "./fault-policy.mjs";
import { createOfflineFaultStore } from "./fault-reconciliation.mjs";

// Load the real synchronous replay assertion, including its recording rules.
// Same contracts source alias as vitest.config.ts. No DB client or run fixture.
const root = new URL("../../../../", import.meta.url);
function loadReadback() {
  const apiRequire = createRequire(new URL("apps/api/package.json", root));
  const hoisted = createRequire(
    new URL("node_modules/.pnpm/package.json", root),
  );
  const alias = registerHooks({
    resolve(id, context, next) {
      if (id === "@drts/contracts")
        return next(
          fileURLToPath(new URL("packages/contracts/src/index.ts", root)),
          context,
        );
      try {
        return next(id, context);
      } catch (error) {
        // Isolated worktrees can have only pnpm's hoisted dependencies.
        if (error.code !== "MODULE_NOT_FOUND" || !/^[@a-z]/u.test(id))
          throw error;
        return next(hoisted.resolve(id), context);
      }
    },
  });
  try {
    apiRequire("ts-node").register({
      project: fileURLToPath(new URL("apps/api/tsconfig.json", root)),
      transpileOnly: true,
    });
    return createRequire(import.meta.url)("../api-db/readback.ts");
  } finally {
    alias.deregister();
  }
}
const readback = loadReadback();

// R09 accepted event and booking snapshots from fault-policy.test.mjs.
const callIdHash = "a".repeat(64);
const scope = {
  callIdHash,
  sessionIdHash: "b".repeat(64),
  generation: 3,
  connectionIdHash: "c".repeat(64),
  turnId: "utt_r09_02",
  playbackIdHash: "3".repeat(64),
  providerTurnIdHash: "d".repeat(64),
  apiTurnIdHash: "e".repeat(64),
  itemIdHash: "1".repeat(64),
  toolCallIdHash: "2".repeat(64),
  taskRef: "task",
  operationRef: "operation",
  receiptId: "receipt",
  confirmationId: "confirmation",
  proposalVersion: 2,
  playbackGeneration: 7,
};
const handoff = { handoffId: "attempt", lease: 5, mediaAckVersion: 2 };
const plan = {
  ...scope,
  seed: "r09",
  startedAtMs: 10,
  triggerTimeoutMs: 20,
  recoveryTimeoutMs: 50,
  cleanupTimeoutMs: 10,
  faults: ["hangup"],
  handoff,
};
const tool = { ...scope, toolName: "respond_to_confirmation" };
const accepted = {
  ...scope,
  eventId: "accepted",
  type: "operation_accepted",
  atMs: 20,
  toolEvents: [
    { ...scope, type: "argument_delta", sequence: 1 },
    { ...tool, type: "arguments_complete", sequence: 2 },
    { ...tool, type: "tool_dispatched" },
    { ...tool, type: "tool_execution", statusCode: 201, outcome: "ok" },
    { ...tool, type: "tool_result_sent", sequence: 3 },
  ],
};

function observations(mediaAcknowledgedMs) {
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
    orderStatus: "created",
    orderRecordingSha256: "1".repeat(64),
    otherComplianceSha256: "2".repeat(64),
    recordingExceptions: [],
    qualificationSha256: "3".repeat(64),
    requirementsSha256: "4".repeat(64),
    callState: "awaiting_dispatch",
    hangup: null,
    dispatchWorkId: "dispatch",
    dispatchWorkStatus: "pending",
    dispatchCommandId: null,
    dispatchJobs: [],
    offers: [],
    driverTasks: [],
  };
  const closed = {
    ...booking,
    callState: "closed",
    hangup: {
      sessionVersion: 8,
      recordingState: "finalizing",
      completion: null,
      eventId: "close",
      sourceEventId: "bye",
      workId: "finalize",
      dedupeKey: "finalize_recording:ai:session",
      workPayloadSha256: "5".repeat(64),
      closureSha256: null,
    },
  };
  return {
    confirmation: { ...scope, decision: "confirm", atMs: 13, expiresMs: 19 },
    before: { ...scope, atMs: 20, booking },
    fault: { ...scope, atMs: 21, triggerId: "accepted", type: "sip_bye" },
    closed: { ...scope, atMs: 23, booking: closed },
    replay: { ...scope, atMs: 25, outcome: "voice_session_not_owner" },
    recovery: {
      ...scope,
      type: "receipt_reconciled",
      dispatches: [],
      triggerId: "accepted",
      atMs: 69,
      booking: structuredClone(closed),
      commands: [
        {
          callIdHash,
          commandId: "receipt",
          intentId: "intent",
          action: "create_owned_order",
          status: "succeeded",
          orderId: "order",
          resultVersion: 1,
        },
      ],
      durableCommitCount: 1,
      unexpectedWrites: 0,
      handoff: {
        ...handoff,
        publicStatus: "connected",
        queueStatus: "connected",
        owner: "human",
        reboundLease: 4,
        sessionVersion: 7,
        mediaAckAt: new Date(
          Date.UTC(2026, 11, 12, 0, 0, 0, mediaAcknowledgedMs),
        ).toISOString(),
        answeredMs: 8,
        mediaAcknowledgedMs,
        callerToAgentPackets: 8,
        agentToCallerPackets: 6,
      },
    },
    cleanup: {
      callIdHash,
      atMs: 71,
      openChannels: 0,
      openBridges: 0,
      openExternalMedia: 0,
      openProviderSessions: 0,
      orphanedFixtures: 0,
      orphanedOffers: 0,
      orphanedRecordings: 0,
    },
  };
}

const success = {
  ok: true,
  lastSuccessfulStage: "cleanup",
  firstFailedStage: null,
  failureCategory: null,
  reason: null,
  recoveryMs: 49,
  cleanup: "clean",
};
const handoffFailure = {
  ok: false,
  lastSuccessfulStage: "receipt",
  firstFailedStage: "handoff",
  failureCategory: "HANDOFF",
  reason: "unverified_connection",
  recoveryMs: 49,
  cleanup: "clean",
};

async function dispatch(trigger, store = createOfflineFaultStore()) {
  const ledger = createFaultExecutionLedger(store, readback);
  const record = executeFault(
    ledger,
    "run",
    trigger,
    { [trigger.kind]: () => ({ injected: true }) },
    () => 20,
  );
  await record.promise;
  assert.equal(record.status, "succeeded");
  assert.equal(record.dispatchedAtMs, 20);
  return record;
}

for (const [ackMs, expected] of [
  [20, success],
  [21, handoffFailure],
  [22, handoffFailure],
]) {
  test(`assessRecovery: ACK at ${ackMs}ms with sip_bye at 21ms`, () => {
    const [trigger] = scheduleFaults(plan, [accepted], 20);
    assert.deepEqual(
      assessRecovery(trigger, observations(ackMs), 72, readback),
      expected,
    );
  });

  test(`assessExecutedRecovery: ACK at ${ackMs}ms with sip_bye at 21ms`, async () => {
    const [trigger] = scheduleFaults(plan, [accepted], 20);
    const record = await dispatch(trigger);
    const observed = observations(ackMs);
    const assess = () =>
      assessExecutedRecovery(record, trigger, observed, 72, readback);
    assert.deepEqual(assess(), expected);

    observed.cleanup.openChannels = 1;
    assert.deepEqual(
      assess(),
      expected.ok
        ? {
            ok: false,
            lastSuccessfulStage: "handoff",
            firstFailedStage: "cleanup",
            failureCategory: "WORKER_SESSION",
            reason: "cleanup_leaked",
            recoveryMs: 49,
            cleanup: "leaked",
          }
        : { ...handoffFailure, cleanup: "leaked" },
    );
  });

  test(`a fresh ledger rechecks the receipt with ACK at ${ackMs}ms`, async () => {
    const store = createOfflineFaultStore();
    const [trigger] = scheduleFaults(plan, [accepted], 20);
    const record = await dispatch(trigger, store);
    const observed = observations(ackMs);
    const row = store.rows.get(record.key);
    row.receipt = {
      key: record.key,
      claimId: row.claimId,
      trigger,
      status: "succeeded",
      dispatchedAtMs: record.dispatchedAtMs,
      settledAtMs: record.settledAtMs,
      booking: structuredClone(observed.before.booking),
      observed,
    };
    const [replay] = scheduleFaults(plan, [accepted], 72);
    const restored = await executeFault(
      createFaultExecutionLedger(store, readback),
      "run",
      replay,
      { hangup: () => assert.fail("receipt replay must not dispatch again") },
      () => 72,
    ).promise;
    assert.equal(restored.status, expected.ok ? "succeeded" : "unknown");
    assert.equal(restored.reason, expected.reason);
  });
}

test("no handoff requires explicit null on both sides", () => {
  const [trigger] = scheduleFaults({ ...plan, handoff: null }, [accepted], 20);
  const observed = observations(20);
  const assess = () => assessRecovery(trigger, observed, 72, readback);
  assert.deepEqual(assess(), handoffFailure);
  delete observed.recovery.handoff;
  assert.deepEqual(assess(), handoffFailure);
  observed.recovery.handoff = null;
  assert.deepEqual(assess(), success);
});

test("an early ACK still needs both directions, the pinned lease and a current version", () => {
  const [trigger] = scheduleFaults(plan, [accepted], 20);
  for (const change of [
    { callerToAgentPackets: 0 },
    { agentToCallerPackets: undefined },
    { lease: 4, reboundLease: 3 },
    { reboundLease: 3 },
    { mediaAckVersion: 1 },
    { answeredMs: 20 },
  ]) {
    const observed = observations(20);
    Object.assign(observed.recovery.handoff, change);
    assert.deepEqual(
      assessRecovery(trigger, observed, 72, readback),
      handoffFailure,
      Object.keys(change).join(", "),
    );
  }
});

test("worker restart accepts an ACK through recovery at 69ms", async () => {
  const [trigger] = scheduleFaults(
    { ...plan, faults: ["worker_restart"] },
    [accepted],
    20,
  );
  const record = await dispatch(trigger);
  for (const [ackMs, expected] of [
    [69, success],
    [70, handoffFailure],
  ]) {
    const observed = observations(ackMs);
    delete observed.closed;
    delete observed.replay;
    Object.assign(observed.fault, {
      type: "worker_stopped",
      workerIdHash: "original",
    });
    Object.assign(observed.recovery, {
      type: "worker_ready",
      workerIdHash: "replacement",
      booking: structuredClone(observed.before.booking),
    });
    assert.deepEqual(assessRecovery(trigger, observed, 72, readback), expected);
    assert.deepEqual(
      assessExecutedRecovery(record, trigger, observed, 72, readback),
      expected,
    );
  }
});
