import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  assessRecovery,
  FAULT_KINDS,
  scheduleFaults,
} from "./fault-policy.mjs";
import {
  cancelFault,
  createFaultExecutionLedger,
  executeFault,
  FaultExecutionCancelled,
  getFaultRecord,
  sweepFaultLedger,
} from "./fault-execution.mjs";

const runIdHash = "f".repeat(64);
const callIdHash = "a".repeat(64);
const scope = { callIdHash, sessionIdHash: "b".repeat(64), generation: 3 };

const onEventFor = {
  hangup: "operation_accepted",
  barge_in: "assistant_audio_started",
  echo: "assistant_audio_started",
  rtp_loss: "rtp_frame",
  rtp_jitter: "rtp_frame",
  rtp_reorder: "rtp_frame",
  provider_disconnect: "receipt_committed",
  api_timeout: "receipt_committed",
  worker_restart: "operation_accepted",
};

// Reuse scheduleFaults for the trigger itself; this test file never reimplements
// scheduling. mediaWindow defaults to 1, so with one candidate event per kind the
// occurrence is always that event regardless of seed.
function scheduleOne(kind, events, nowMs, planOverrides = {}) {
  const plan = {
    ...scope,
    seed: "exec",
    operationRef: "operation",
    startedAtMs: 10,
    triggerTimeoutMs: 20,
    recoveryTimeoutMs: 50,
    cleanupTimeoutMs: 10,
    handoff: null,
    faults: [kind],
    ...planOverrides,
  };
  return scheduleFaults(plan, events, nowMs)[0];
}

function triggeredFor(kind, atMs, nowMs, planOverrides = {}) {
  const event = {
    ...scope,
    ...(planOverrides.callIdHash || planOverrides.sessionIdHash
      ? {
          callIdHash: planOverrides.callIdHash ?? scope.callIdHash,
          sessionIdHash: planOverrides.sessionIdHash ?? scope.sessionIdHash,
        }
      : {}),
    eventId: `${kind}-${atMs}`,
    type: onEventFor[kind],
    operationRef: "operation",
    atMs,
  };
  const trigger = scheduleOne(kind, [event], nowMs, planOverrides);
  assert.equal(trigger.status, "triggered", `expected ${kind} to be triggered`);
  return trigger;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function countingBoundary(outcome = { injected: true }) {
  const boundary = () => {
    boundary.calls += 1;
    return Promise.resolve(outcome);
  };
  boundary.calls = 0;
  return boundary;
}

test("a normal trigger dispatches its boundary exactly once and settles", async () => {
  const ledger = createFaultExecutionLedger();
  const boundary = countingBoundary({ injected: "sip_bye" });
  const trigger = triggeredFor("hangup", 20, 40);

  const record = executeFault(
    ledger,
    runIdHash,
    trigger,
    { hangup: boundary },
    40,
  );
  assert.equal(record.status, "pending");
  assert.equal(
    record.ok,
    null,
    "dispatch is not success until the boundary settles",
  );
  assert.equal(record.dispatched, true);

  const settled = await record.promise;
  assert.equal(settled, record);
  assert.equal(record.status, "succeeded");
  assert.equal(record.ok, true);
  assert.equal(record.lastSuccessfulStage, "settled");
  assert.deepEqual(record.outcome, { injected: "sip_bye" });
  assert.equal(boundary.calls, 1);
});

test("waiting and timeout triggers never reach the boundary", () => {
  const ledger = createFaultExecutionLedger();
  const boundary = countingBoundary();

  const waiting = scheduleOne(
    "hangup",
    [
      {
        ...scope,
        eventId: "late",
        type: "operation_accepted",
        operationRef: "operation",
        atMs: 25,
      },
    ],
    20,
  );
  assert.equal(waiting.status, "waiting");
  const waitingRecord = executeFault(
    ledger,
    runIdHash,
    waiting,
    { hangup: boundary },
    20,
  );
  assert.equal(waitingRecord.status, "ineligible");
  assert.equal(waitingRecord.reason, "waiting");
  assert.equal(waitingRecord.dispatched, false);

  const timedOut = scheduleOne("hangup", [], 30);
  assert.equal(timedOut.status, "timeout");
  const timedOutRecord = executeFault(
    ledger,
    runIdHash,
    timedOut,
    { hangup: boundary },
    30,
  );
  assert.equal(timedOutRecord.status, "ineligible");
  assert.equal(timedOutRecord.reason, "timeout");

  assert.equal(boundary.calls, 0);
});

test("sequential replay of the same trigger after settlement returns the same record", async () => {
  const ledger = createFaultExecutionLedger();
  const boundary = countingBoundary();
  const trigger = triggeredFor("worker_restart", 20, 40);

  const first = executeFault(
    ledger,
    runIdHash,
    trigger,
    { worker_restart: boundary },
    40,
  );
  await first.promise;

  // A fresh scheduleFaults call over the same event prefix yields a new object
  // with the same triggerId -- the exact shape of a caller re-running its own
  // scheduling after a restart or poll, not a new occurrence.
  const replay = triggeredFor("worker_restart", 20, 40);
  const second = executeFault(
    ledger,
    runIdHash,
    replay,
    { worker_restart: boundary },
    45,
  );

  assert.equal(second, first);
  assert.equal(boundary.calls, 1);
});

test("a second send before the first boundary call completes still dispatches once", async () => {
  const ledger = createFaultExecutionLedger();
  const gate = deferred();
  let calls = 0;
  const boundary = () => {
    calls += 1;
    return gate.promise;
  };
  const trigger = triggeredFor("provider_disconnect", 20, 40);
  const replay = triggeredFor("provider_disconnect", 20, 40);

  const first = executeFault(
    ledger,
    runIdHash,
    trigger,
    { provider_disconnect: boundary },
    40,
  );
  // Let the microtask queue reach the boundary call itself (it then blocks on
  // `gate`), so the dedup below is proven against a call that has genuinely
  // started, not one still waiting in the registration's own `.then()`.
  await Promise.resolve();
  assert.equal(calls, 1);

  // Reproduces direct per-call execution's duplicate side effect: the second
  // send arrives while the first boundary call is still in flight.
  const second = executeFault(
    ledger,
    runIdHash,
    replay,
    { provider_disconnect: boundary },
    41,
  );

  assert.equal(second, first);
  assert.equal(
    calls,
    1,
    "boundary must not be called a second time while the first is pending",
  );
  assert.equal(first.status, "pending");

  gate.resolve({ snapshot: "ok" });
  await first.promise;
  assert.equal(first.status, "succeeded");
  assert.equal(calls, 1);
});

test("a missing boundary throws without registering the trigger", async () => {
  const ledger = createFaultExecutionLedger();
  const trigger = triggeredFor("echo", 20, 40);

  assert.throws(() => executeFault(ledger, runIdHash, trigger, {}, 40), {
    name: "TypeError",
    message: "missing_boundary",
  });
  assert.equal(getFaultRecord(ledger, runIdHash, trigger), null);

  const boundary = countingBoundary();
  const record = executeFault(
    ledger,
    runIdHash,
    trigger,
    { echo: boundary },
    40,
  );
  await record.promise;
  assert.equal(record.status, "succeeded");
  assert.equal(boundary.calls, 1);
});

test("a rejecting boundary is recorded as failed and is never resent", async () => {
  const ledger = createFaultExecutionLedger();
  let calls = 0;
  const boundary = () => {
    calls += 1;
    return Promise.reject(new Error("rtp_socket_closed"));
  };
  const trigger = triggeredFor("rtp_loss", 20, 40);

  const first = executeFault(
    ledger,
    runIdHash,
    trigger,
    { rtp_loss: boundary },
    40,
  );
  await first.promise;
  assert.equal(first.status, "failed");
  assert.equal(first.ok, false);
  assert.equal(first.reason, "rtp_socket_closed");
  assert.equal(first.firstFailedStage, "boundary");

  const replay = triggeredFor("rtp_loss", 20, 40);
  const second = executeFault(
    ledger,
    runIdHash,
    replay,
    { rtp_loss: boundary },
    60,
  );
  assert.equal(second, first);
  assert.equal(calls, 1, "a failed send must not be retried by this module");
});

test("a boundary-signalled cancellation is distinguishable from an ordinary failure", async () => {
  const ledger = createFaultExecutionLedger();
  let calls = 0;
  const boundary = () => {
    calls += 1;
    return Promise.reject(new FaultExecutionCancelled("call_already_ended"));
  };
  const trigger = triggeredFor("barge_in", 20, 40);

  const record = executeFault(
    ledger,
    runIdHash,
    trigger,
    { barge_in: boundary },
    40,
  );
  await record.promise;
  assert.equal(record.status, "cancelled");
  assert.equal(record.ok, false);
  assert.equal(record.reason, "call_already_ended");

  const replay = triggeredFor("barge_in", 20, 40);
  executeFault(ledger, runIdHash, replay, { barge_in: boundary }, 60);
  assert.equal(calls, 1);
});

test("cancelling before any dispatch permanently blocks that occurrence", () => {
  const ledger = createFaultExecutionLedger();
  const boundary = countingBoundary();
  const trigger = triggeredFor("api_timeout", 20, 40);

  const cancelled = cancelFault(
    ledger,
    runIdHash,
    trigger,
    35,
    "operator_abort",
  );
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.dispatched, false);
  assert.equal(cancelled.reason, "operator_abort");

  const replay = triggeredFor("api_timeout", 20, 40);
  const record = executeFault(
    ledger,
    runIdHash,
    replay,
    { api_timeout: boundary },
    45,
  );
  assert.equal(record, cancelled);
  assert.equal(boundary.calls, 0);
});

test("cancelling after dispatch cannot retract an in-flight or settled call", async () => {
  const ledger = createFaultExecutionLedger();
  const boundary = countingBoundary({ ready: true });
  const trigger = triggeredFor("hangup", 20, 40);

  const record = executeFault(
    ledger,
    runIdHash,
    trigger,
    { hangup: boundary },
    40,
  );
  await record.promise;
  assert.equal(record.status, "succeeded");

  const afterCancel = cancelFault(ledger, runIdHash, trigger, 50, "too_late");
  assert.equal(afterCancel, record);
  assert.equal(
    afterCancel.status,
    "succeeded",
    "cancellation after dispatch must not overwrite the real outcome",
  );
});

test("two different calls for the same fault kind never share state", async () => {
  const ledger = createFaultExecutionLedger();
  const succeedingBoundary = countingBoundary({ side: "a" });
  let bCalls = 0;
  const failingBoundary = () => {
    bCalls += 1;
    return Promise.reject(new Error("call_b_boundary_down"));
  };

  const callA = triggeredFor("worker_restart", 20, 40, {
    callIdHash: "c".repeat(64),
    sessionIdHash: "d".repeat(64),
  });
  const callB = triggeredFor("worker_restart", 20, 40, {
    callIdHash: "e".repeat(64),
    sessionIdHash: "d".repeat(64),
  });

  const recordA = executeFault(
    ledger,
    runIdHash,
    callA,
    { worker_restart: succeedingBoundary },
    40,
  );
  const recordB = executeFault(
    ledger,
    runIdHash,
    callB,
    { worker_restart: failingBoundary },
    40,
  );
  assert.notEqual(recordA.key, recordB.key);

  await Promise.allSettled([recordA.promise, recordB.promise]);
  assert.equal(recordA.status, "succeeded");
  assert.equal(recordB.status, "failed");
  assert.equal(succeedingBoundary.calls, 1);
  assert.equal(bCalls, 1);

  const sweep = sweepFaultLedger(ledger, 100);
  assert.ok(sweep.clean.includes(recordA.key));
  assert.ok(
    sweep.clean.includes(recordB.key) || sweep.timedOut.includes(recordB.key),
  );
});

test("a sweep past the cleanup deadline marks a still-pending call unknown, not resendable", async () => {
  const ledger = createFaultExecutionLedger();
  const gate = deferred();
  let calls = 0;
  const boundary = () => {
    calls += 1;
    return gate.promise;
  };
  const trigger = triggeredFor("api_timeout", 20, 40);
  // cleanupDeadlineMs = (triggeredAtMs 20 + recoveryTimeoutMs 50) + cleanupTimeoutMs 10 = 80
  assert.equal(trigger.cleanupDeadlineMs, 80);

  const record = executeFault(
    ledger,
    runIdHash,
    trigger,
    { api_timeout: boundary },
    40,
  );
  await Promise.resolve();
  assert.equal(calls, 1);

  const sweep = sweepFaultLedger(ledger, 80);
  assert.equal(record.status, "unknown");
  assert.equal(record.cleanup, "timeout");
  assert.ok(sweep.unknown.includes(record.key));

  const replay = triggeredFor("api_timeout", 20, 40);
  executeFault(ledger, runIdHash, replay, { api_timeout: boundary }, 90);
  assert.equal(calls, 1, "an unknown outcome must never be resent");

  // The boundary can still settle later; the same record object is updated,
  // not discarded, so a caller that kept the reference sees the real outcome.
  gate.resolve({ lookup: "get_operation_status" });
  await record.promise;
  assert.equal(record.status, "succeeded");
});

test("cleanup distinguishes execution success from cleanup success", async () => {
  const ledger = createFaultExecutionLedger();
  const onTime = countingBoundary();
  const trigger = triggeredFor("rtp_jitter", 20, 40);
  const record = executeFault(
    ledger,
    runIdHash,
    trigger,
    { rtp_jitter: onTime },
    40,
  );
  await record.promise;

  const sweep = sweepFaultLedger(ledger, 60);
  assert.equal(record.status, "succeeded");
  assert.equal(record.cleanup, "clean");
  assert.ok(sweep.clean.includes(record.key));
});

test("cleanup can time out even when the boundary call itself succeeded", async () => {
  const ledger = createFaultExecutionLedger();
  const late = countingBoundary();
  const trigger = triggeredFor("rtp_reorder", 20, 40);
  assert.equal(trigger.cleanupDeadlineMs, 80);

  // The caller only got around to dispatching after the cleanup window for
  // this occurrence had already elapsed.
  const record = executeFault(
    ledger,
    runIdHash,
    trigger,
    { rtp_reorder: late },
    85,
  );
  await record.promise;

  const sweep = sweepFaultLedger(ledger, 90);
  assert.equal(record.status, "succeeded");
  assert.equal(record.cleanup, "timeout");
  assert.ok(sweep.timedOut.includes(record.key));
  assert.equal(late.calls, 1);
});

test("all nine fault kinds route to their own boundary exactly once", async () => {
  assert.equal(FAULT_KINDS.length, 9);
  const ledger = createFaultExecutionLedger();
  const calls = [];
  const boundaries = Object.fromEntries(
    FAULT_KINDS.map((kind) => [
      kind,
      (trigger) => {
        calls.push(trigger.kind);
        return Promise.resolve({ kind: trigger.kind });
      },
    ]),
  );

  for (const kind of FAULT_KINDS) {
    const trigger = triggeredFor(kind, 20, 40);
    // eslint-disable-next-line no-await-in-loop
    const record = executeFault(ledger, runIdHash, trigger, boundaries, 40);
    // eslint-disable-next-line no-await-in-loop
    await record.promise;
    assert.equal(record.status, "succeeded");
  }

  assert.deepEqual(calls.sort(), [...FAULT_KINDS].sort());
});

// Mirrors the hangup fixture in fault-policy.test.mjs so this suite proves the
// executed trigger still composes with the real assessRecovery contract, not a
// stand-in. No RTP injection, SCENARIO timeline or COMPOSE entrypoint is added
// here -- the boundary below is a synthetic counter, and `observations()` is the
// same offline shape assessRecovery already accepts.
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

const hangupPlan = {
  ...scope,
  seed: "r09",
  operationRef: "operation",
  startedAtMs: 10,
  triggerTimeoutMs: 20,
  recoveryTimeoutMs: 50,
  cleanupTimeoutMs: 10,
  faults: ["hangup"],
  handoff: null,
};
const hangupAccepted = {
  ...scope,
  eventId: "accepted",
  type: "operation_accepted",
  operationRef: "operation",
  atMs: 20,
};

function hangupObservations() {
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
    confirmation: {
      ...scope,
      confirmationId: "confirmation",
      proposalVersion: 2,
      decision: "confirm",
      playbackGeneration: 7,
      atMs: 13,
      expiresMs: 19,
    },
    before: { ...scope, atMs: 20, playbackGeneration: 7, booking },
    fault: { ...scope, atMs: 21, triggerId: "accepted", type: "sip_bye" },
    closed: { ...scope, atMs: 23, booking: closed },
    replay: {
      ...scope,
      atMs: 25,
      operationRef: "operation",
      outcome: "voice_session_not_owner",
    },
    recovery: {
      ...scope,
      type: "receipt_reconciled",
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
      handoff: null,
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

test("a single executed trigger still composes with the official recovery assessment", async () => {
  const ledger = createFaultExecutionLedger();
  const boundary = countingBoundary({ injected: "sip_bye" });
  const nowMs = 72;

  const first = scheduleFaults(hangupPlan, [hangupAccepted], nowMs)[0];
  const replay = scheduleFaults(hangupPlan, [hangupAccepted], nowMs)[0];
  assert.equal(first.status, "triggered");

  const firstRecord = executeFault(
    ledger,
    runIdHash,
    first,
    { hangup: boundary },
    nowMs,
  );
  const secondRecord = executeFault(
    ledger,
    runIdHash,
    replay,
    { hangup: boundary },
    nowMs,
  );
  assert.equal(firstRecord, secondRecord);

  await firstRecord.promise;
  assert.equal(boundary.calls, 1);
  assert.equal(firstRecord.status, "succeeded");

  const assessment = assessRecovery(
    first,
    hangupObservations(),
    nowMs,
    readback,
  );
  assert.equal(assessment.ok, true);
});
