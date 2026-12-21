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
  assessExecutedRecovery,
  awaitFaultSettlement,
  cancelFault,
  createFaultExecutionLedger as createLedger,
  executeFault as executeFaultWithClock,
  FaultExecutionCancelled,
  FaultExecutionUnknown,
  getFaultRecord,
  sweepFaultLedger,
} from "./fault-execution.mjs";
import { createOfflineFaultStore } from "./fault-reconciliation.mjs";

function freshLedger() {
  return createLedger(createOfflineFaultStore(), readback);
}

const runIdHash = "f".repeat(64);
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

function acceptedAt(atMs, overrides = {}) {
  const binding = { ...scope, ...overrides };
  const toolName = "respond_to_confirmation";
  return {
    ...binding,
    eventId: "accepted",
    type: "operation_accepted",
    atMs,
    toolEvents: [
      { ...binding, type: "argument_delta", sequence: 1 },
      { ...binding, type: "arguments_complete", sequence: 2, toolName },
      { ...binding, type: "tool_dispatched", toolName },
      {
        ...binding,
        type: "tool_execution",
        toolName,
        statusCode: 201,
        outcome: "ok",
      },
      { ...binding, type: "tool_result_sent", sequence: 3, toolName },
    ],
  };
}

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
    ...acceptedAt(atMs, {
      callIdHash: planOverrides.callIdHash ?? scope.callIdHash,
      sessionIdHash: planOverrides.sessionIdHash ?? scope.sessionIdHash,
    }),
    eventId: `${kind}-${atMs}`,
    type: onEventFor[kind],
    ...((onEventFor[kind] === "rtp_frame" ||
      onEventFor[kind] === "assistant_audio_started") && {
      channelIdHash: planOverrides.channelIdHash ?? "4".repeat(64),
    }),
    ...(onEventFor[kind] === "rtp_frame" && {
      direction: planOverrides.direction ?? "caller",
    }),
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

// Fixed-value cases still invoke the production function with a clock reader;
// only the mutable-clock cases can demonstrate elapsed asynchronous time.
function executeFault(ledger, run, trigger, boundaries, clockOrMs) {
  return executeFaultWithClock(
    ledger,
    run,
    trigger,
    boundaries,
    typeof clockOrMs === "number" ? () => clockOrMs : clockOrMs,
  );
}

function mutableClock(initial) {
  let current = initial;
  const read = () => current;
  read.advanceTo = (next) => {
    current = next;
  };
  return read;
}

test("a normal trigger dispatches its boundary exactly once and settles", async () => {
  const ledger = freshLedger();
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
  assert.equal(
    record.dispatched,
    false,
    "the boundary call has not actually started yet -- only registration happened synchronously",
  );

  const settled = await record.promise;
  assert.equal(settled, record);
  assert.equal(record.status, "succeeded");
  assert.equal(record.ok, true);
  assert.equal(record.dispatched, true);
  assert.equal(record.lastSuccessfulStage, "settled");
  assert.deepEqual(record.outcome, { injected: "sip_bye" });
  assert.equal(boundary.calls, 1);
});

test("waiting and timeout triggers never reach the boundary", () => {
  const ledger = freshLedger();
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

test("a new occurrence is refused once the recovery deadline has passed, but an on-time dispatch is not blocked", async () => {
  // Shared scope: event at 20, triggerDeadlineMs 30, recoveryDeadlineMs 70,
  // cleanupDeadlineMs 80 (triggerTimeoutMs 20, recoveryTimeoutMs 50,
  // cleanupTimeoutMs 10). By the time nowMs reaches 70, no fault this call
  // could still produce would ever be assessable as timely, so a brand-new
  // dispatch must not fire the boundary -- only replay of an
  // already-registered key may return past that point.
  const onTime = triggeredFor("hangup", 20, 40);
  assert.equal(onTime.recoveryDeadlineMs, 70);
  assert.equal(onTime.cleanupDeadlineMs, 80);

  const justBefore = freshLedger();
  const boundaryOk = countingBoundary();
  const okRecord = executeFault(
    justBefore,
    runIdHash,
    onTime,
    { hangup: boundaryOk },
    69,
  );
  await okRecord.promise;
  assert.equal(okRecord.status, "succeeded");
  assert.equal(boundaryOk.calls, 1);

  for (const lateNowMs of [70, 80, 85]) {
    const ledger = freshLedger();
    const boundary = countingBoundary();
    const late = triggeredFor("hangup", 20, lateNowMs);
    const record = executeFault(
      ledger,
      runIdHash,
      late,
      { hangup: boundary },
      lateNowMs,
    );
    await record.promise;
    assert.equal(record.status, "ineligible");
    assert.equal(record.reason, "recovery_timeout");
    assert.equal(record.dispatched, false);
    assert.equal(
      boundary.calls,
      0,
      `a first dispatch at nowMs=${lateNowMs} (>= recoveryDeadlineMs 70) must never call the boundary`,
    );
  }
});

test("sequential replay of the same trigger after settlement returns the same record", async () => {
  const ledger = freshLedger();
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
  const ledger = freshLedger();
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

  // The same two schedule results sent straight to a boundary would cause
  // two side effects, including while the first boundary is still pending.
  const raw = countingBoundary();
  await Promise.all([raw(trigger), raw(replay)]);
  assert.equal(raw.calls, 2);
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
  const ledger = freshLedger();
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
  const ledger = freshLedger();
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
  const ledger = freshLedger();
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
  const ledger = createLedger({ ...createOfflineFaultStore(), now: () => 35 });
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
  assert.equal(cancelled.cleanup, "clean");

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

test("a tombstone created past the cleanup deadline is recorded as timed out, not clean", () => {
  const ledger = freshLedger();
  const trigger = triggeredFor("api_timeout", 20, 40);
  assert.equal(trigger.cleanupDeadlineMs, 80);

  const cancelled = cancelFault(ledger, runIdHash, trigger, 85, "too_late");
  assert.equal(cancelled.status, "cancelled");
  assert.equal(
    cancelled.cleanup,
    "timeout",
    "a cancellation recorded after the cleanup deadline must not be reported clean",
  );
});

test("cancelling in the gap between registration and dispatch leaves a tombstone and the boundary is never called", async () => {
  const ledger = freshLedger();
  const boundary = countingBoundary();
  const trigger = triggeredFor("hangup", 20, 40);

  const record = executeFault(
    ledger,
    runIdHash,
    trigger,
    { hangup: boundary },
    40,
  );
  assert.equal(
    record.dispatched,
    false,
    "the dispatch microtask has not run yet in this same synchronous tick",
  );

  // No await between registration and this call -- the exact window in
  // which the boundary has not actually started yet.
  const cancelled = cancelFault(
    ledger,
    runIdHash,
    trigger,
    41,
    "call_ended_before_dispatch",
  );
  assert.equal(cancelled, record);
  await cancelled.promise;
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.reason, "call_ended_before_dispatch");

  const settled = await record.promise;
  assert.equal(settled, record);
  assert.equal(record.status, "cancelled");
  assert.equal(
    boundary.calls,
    0,
    "cancelling before the boundary truly starts must prevent the call entirely",
  );
});

test("cancelling after the boundary call has truly started cannot retract it", async () => {
  const ledger = freshLedger();
  const gate = deferred();
  let calls = 0;
  const boundary = () => {
    calls += 1;
    return gate.promise;
  };
  const trigger = triggeredFor("echo", 20, 40);

  const record = executeFault(
    ledger,
    runIdHash,
    trigger,
    { echo: boundary },
    40,
  );
  await Promise.resolve();
  assert.equal(
    record.dispatched,
    true,
    "the boundary call has genuinely started",
  );
  assert.equal(calls, 1);

  const afterDispatchCancel = cancelFault(
    ledger,
    runIdHash,
    trigger,
    41,
    "too_late",
  );
  assert.equal(afterDispatchCancel, record);
  assert.equal(
    afterDispatchCancel.status,
    "pending",
    "cancellation cannot retract a call already dispatched and in flight",
  );

  gate.resolve({ ready: true });
  await record.promise;
  assert.equal(record.status, "succeeded");
  assert.equal(calls, 1);
});

test("cancelling after dispatch cannot retract an in-flight or settled call", async () => {
  const ledger = freshLedger();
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
  const ledger = freshLedger();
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

test("a sweep past the cleanup deadline marks a still-pending call unknown with a recorded first failure, not resendable", async () => {
  const ledger = freshLedger();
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
  assert.equal(
    record.firstFailedStage,
    "boundary",
    "a pending call that exceeds its cleanup deadline must record a first failure, not stay null",
  );
  assert.equal(record.reason, "cleanup_deadline_exceeded");
  assert.ok(sweep.unknown.includes(record.key));

  const replay = triggeredFor("api_timeout", 20, 40);
  executeFault(ledger, runIdHash, replay, { api_timeout: boundary }, 90);
  assert.equal(calls, 1, "an unknown outcome must never be resent");

  // The boundary can still settle later; the same record object is updated,
  // not discarded, so a caller that kept the reference sees the real outcome
  // without losing the earlier timeout signal.
  gate.resolve({ lookup: "get_operation_status" });
  await record.promise;
  assert.equal(record.status, "unknown");
  assert.equal(record.lateResult.status, "succeeded");
  assert.equal(record.lastSuccessfulStage, "dispatched");
  assert.equal(record.reason, "cleanup_deadline_exceeded");
  assert.equal(record.firstFailedStage, "boundary");
});

test("awaitFaultSettlement returns within the caller's own deadline when the boundary hangs, and a later real settlement still lands on the same record", async () => {
  const ledger = freshLedger();
  const gate = deferred();
  const boundary = () => gate.promise;
  const trigger = triggeredFor("provider_disconnect", 20, 40);

  const record = executeFault(
    ledger,
    runIdHash,
    trigger,
    { provider_disconnect: boundary },
    40,
  );
  await Promise.resolve();

  let resolveDeadline;
  const deadlineSignal = new Promise((resolve) => {
    resolveDeadline = resolve;
  });
  const bounded = awaitFaultSettlement(record, deadlineSignal);
  // The caller's own monotonic clock is what reaches the deadline -- this
  // module never starts a timer itself.
  resolveDeadline(record.cleanupDeadlineMs);
  const result = await bounded;

  assert.equal(result, record);
  assert.equal(record.status, "unknown");
  assert.equal(record.cleanup, "timeout");
  assert.equal(record.firstFailedStage, "boundary");
  assert.equal(record.reason, "cleanup_deadline_exceeded");

  gate.resolve({ lookup: "get_operation_status" });
  await record.promise;
  assert.equal(record.status, "unknown");
  assert.equal(record.lateResult.status, "succeeded");
  assert.equal(record.lastSuccessfulStage, "dispatched");
  assert.equal(record.firstFailedStage, "boundary");
});

test("cleanup can time out even when the boundary call itself succeeded, based on the real settlement moment", async () => {
  const clock = mutableClock(40);
  const late = countingBoundary();
  const trigger = triggeredFor("rtp_reorder", 20, 40);
  assert.equal(trigger.cleanupDeadlineMs, 80);

  const record = executeFault(
    freshLedger(),
    runIdHash,
    trigger,
    { rtp_reorder: late },
    clock,
  );
  // Let the boundary actually start before advancing the clock.
  await Promise.resolve();
  clock.advanceTo(85);
  await record.promise;

  assert.equal(record.settledAtMs, 85);
  const sweep = sweepFaultLedger(createFaultExecutionLedgerWith(record), 90);
  assert.equal(record.status, "unknown");
  assert.equal(record.lateResult.status, "succeeded");
  assert.equal(record.cleanup, "timeout");
  assert.ok(sweep.timedOut.includes(record.key));
  assert.equal(late.calls, 1);
});

function createFaultExecutionLedgerWith(record) {
  const ledger = freshLedger();
  ledger.byKey.set(record.key, record);
  return ledger;
}

test("settledAtMs reflects the caller's clock at the actual settlement moment, not the dispatch-time snapshot", async () => {
  for (const variant of ["succeeded", "failed", "cancelled"]) {
    const ledger = freshLedger();
    const clock = mutableClock(40);
    const gate = deferred();
    const boundary = () => gate.promise;
    const trigger = triggeredFor("api_timeout", 20, 40);
    assert.equal(trigger.cleanupDeadlineMs, 80);

    const first = executeFault(
      ledger,
      runIdHash,
      trigger,
      { api_timeout: boundary },
      clock,
    );
    assert.equal(first.settledAtMs, null);

    // A replay while still pending, read against the caller's clock after it
    // has moved on from the dispatch-time reading -- must still attach to
    // the same record instead of re-dispatching.
    await Promise.resolve(); // genuinely dispatched before advancing
    clock.advanceTo(81);
    const replay = triggeredFor("api_timeout", 20, 40);
    const second = executeFault(
      ledger,
      runIdHash,
      replay,
      { api_timeout: boundary },
      clock,
    );
    assert.equal(second, first);
    assert.equal(second.status, "pending");

    clock.advanceTo(90);
    if (variant === "succeeded")
      gate.resolve({ lookup: "get_operation_status" });
    else if (variant === "failed") gate.reject(new Error("boom"));
    else gate.reject(new FaultExecutionCancelled("late_cancel"));

    await first.promise;
    assert.equal(
      first.settledAtMs,
      90,
      `${variant}: settledAtMs must be the clock reading at actual settlement (90), not dispatch (40)`,
    );

    const sweep = sweepFaultLedger(ledger, 90);
    assert.ok(
      sweep.timedOut.includes(first.key),
      `${variant}: a settlement at 90 (>= cleanupDeadlineMs 80) must be reported as a cleanup timeout`,
    );
  }
});

test("dispatch uses the trigger snapshot captured at registration, immune to later mutation of the same object", async () => {
  const ledger = freshLedger();
  const seenGenerations = [];
  const boundary = (observedTrigger) => {
    seenGenerations.push(observedTrigger.generation);
    return Promise.resolve({ ok: true });
  };
  const trigger = triggeredFor("worker_restart", 20, 40);
  assert.equal(trigger.generation, 3);

  const record = executeFault(
    ledger,
    runIdHash,
    trigger,
    { worker_restart: boundary },
    40,
  );
  assert.equal(record.generation, 3);

  // A genuinely new generation-4 occurrence, scheduled independently.
  const nextGenerationEvent = {
    ...acceptedAt(20, { generation: 4, connectionIdHash: "8".repeat(64) }),
    eventId: "worker_restart-generation-4",
    type: "operation_accepted",
    operationRef: "operation",
    atMs: 20,
  };
  const nextGenerationPlan = {
    ...scope,
    connectionIdHash: "8".repeat(64),
    generation: 4,
    seed: "exec",
    operationRef: "operation",
    startedAtMs: 10,
    triggerTimeoutMs: 20,
    recoveryTimeoutMs: 50,
    cleanupTimeoutMs: 10,
    handoff: null,
    faults: ["worker_restart"],
  };
  const nextGeneration = scheduleFaults(
    nextGenerationPlan,
    [nextGenerationEvent],
    40,
  )[0];
  assert.equal(nextGeneration.status, "triggered");

  // A caller that reuses the same mutable object it already handed to
  // executeFault (for example writing the next generation's schedule result
  // into it) must not retroactively change what the already-registered,
  // not-yet-dispatched occurrence sees once its microtask runs.
  Object.assign(trigger, nextGeneration);

  const second = executeFault(
    ledger,
    runIdHash,
    nextGeneration,
    { worker_restart: boundary },
    40,
  );

  await Promise.all([record.promise, second.promise]);

  assert.equal(record.generation, 3);
  assert.equal(second.generation, 4);
  assert.notEqual(record.key, second.key);
  assert.deepEqual(
    seenGenerations.sort(),
    [3, 4],
    "the boundary must see the context pinned at each call's own registration, never [4, 4]",
  );
});

test("the dedupe key cannot collide when a field value embeds the key's own separator", async () => {
  const ledger = freshLedger();
  const boundary = countingBoundary();
  const NUL = "\u0000";

  // Embedded delimiters must not collapse two independently scheduled keys.
  const schedule = (operationRef, eventId) =>
    scheduleOne(
      "hangup",
      [{ ...acceptedAt(20, { operationRef }), eventId }],
      40,
      { operationRef },
    );
  const triggerA = schedule("operation", `A${NUL}hangup${NUL}B`);
  const triggerB = schedule(`operation${NUL}hangup${NUL}A`, "B");

  const recordA = executeFault(
    ledger,
    runIdHash,
    triggerA,
    { hangup: boundary },
    40,
  );
  const recordB = executeFault(
    ledger,
    runIdHash,
    triggerB,
    { hangup: boundary },
    40,
  );

  assert.notEqual(
    recordA.key,
    recordB.key,
    "distinct tuples must never collapse onto the same dedupe key",
  );

  await Promise.all([recordA.promise, recordB.promise]);
  assert.equal(
    boundary.calls,
    2,
    "both distinct occurrences must be dispatched independently",
  );
});

test("all nine fault kinds route to their own boundary exactly once", async () => {
  assert.equal(FAULT_KINDS.length, 9);
  const store = createOfflineFaultStore();
  const ledger = createLedger(store, readback);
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
    const record = executeFault(ledger, runIdHash, trigger, boundaries, 40);
    await record.promise;
    assert.equal(record.status, "succeeded");
    const replay = executeFault(
      createLedger(store, readback),
      runIdHash,
      triggeredFor(kind, 20, 40),
      boundaries,
      40,
    );
    await replay.promise;
    assert.equal(replay.status, "unknown");
    assert.equal(replay.reason, "receipt_pending");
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
const hangupAccepted = acceptedAt(20);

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
  const ledger = freshLedger();
  const boundary = countingBoundary({ injected: "sip_bye" });
  // Dispatch happens on time (well before recoveryDeadlineMs 70); the
  // recovery assessment is only computed later (72), once enough
  // observations have accumulated -- these are two independent clocks, and
  // conflating them would let a too-late first dispatch masquerade as a
  // recovered run.
  const dispatchNowMs = 20;
  const assessmentNowMs = 72;

  const first = scheduleFaults(hangupPlan, [hangupAccepted], dispatchNowMs)[0];
  const replay = scheduleFaults(hangupPlan, [hangupAccepted], dispatchNowMs)[0];
  assert.equal(first.status, "triggered");

  const firstRecord = executeFault(
    ledger,
    runIdHash,
    first,
    { hangup: boundary },
    dispatchNowMs,
  );
  const secondRecord = executeFault(
    ledger,
    runIdHash,
    replay,
    { hangup: boundary },
    dispatchNowMs,
  );
  assert.equal(firstRecord, secondRecord);

  await firstRecord.promise;
  assert.equal(boundary.calls, 1);
  assert.equal(firstRecord.status, "succeeded");

  const assessment = assessExecutedRecovery(
    firstRecord,
    first,
    hangupObservations(),
    assessmentNowMs,
    readback,
  );
  assert.equal(assessment.ok, true);
});

test("README integration uses separate integer scheduling and assessment times", async () => {
  const boundary = countingBoundary();
  const run = async (events, scheduleMs, executeMs, assessmentMs) => {
    // Each example starts an independent run. A clock cannot roll back from
    // a persisted expiry at 72 to a new dispatch at 20 in the same store.
    const ledger = freshLedger();
    const schedule = scheduleFaults(hangupPlan, events, scheduleMs);
    const records = schedule.map((trigger) =>
      executeFaultWithClock(
        ledger,
        runIdHash,
        trigger,
        { hangup: boundary },
        () => executeMs,
      ),
    );
    const result = [];
    for (const [index, record] of records.entries()) {
      if (record.status === "ineligible") {
        result.push(record);
        continue;
      }
      await awaitFaultSettlement(record, Promise.resolve(assessmentMs));
      if (record.status !== "succeeded" || record.firstFailedStage) {
        result.push(record);
        continue;
      }
      result.push(
        assessExecutedRecovery(
          record,
          schedule[index],
          hangupObservations(),
          assessmentMs,
          readback,
        ),
      );
    }
    return result[0];
  };
  assert.equal((await run([], 20, 20, 20)).reason, "waiting");
  assert.equal((await run([], 30, 30, 30)).reason, "timeout");
  assert.equal(boundary.calls, 0);
  assert.equal(
    (await run([hangupAccepted], 72, 72, 72)).reason,
    "recovery_timeout",
  );
  assert.equal(boundary.calls, 0);
  assert.equal((await run([hangupAccepted], 20, 20, 72)).ok, true);
  assert.equal(boundary.calls, 1);
});

test("official readback rejects fault evidence predating the first real boundary call, including replay", async () => {
  for (const [registeredAt, calledAt, expectedOk] of [
    [20, 22, false],
    [20, 40, false],
    [40, 40, false],
    [20, 20, true],
  ]) {
    const ledger = freshLedger();
    const gate = deferred();
    const clock = mutableClock(registeredAt);
    let calls = 0;
    const trigger = scheduleFaults(
      hangupPlan,
      [hangupAccepted],
      registeredAt,
    )[0];
    const execution = executeFaultWithClock(
      ledger,
      runIdHash,
      trigger,
      {
        hangup: () => {
          calls++;
          return gate.promise;
        },
      },
      clock,
    );
    clock.advanceTo(calledAt);
    await Promise.resolve();
    assert.equal(calls, 1);
    clock.advanceTo(72);
    gate.resolve("injected");
    await awaitFaultSettlement(execution, deferred().promise);
    const observations = hangupObservations(); // BYE 21, closed 23, replay 25
    assert.equal(
      execution.dispatchedAtMs,
      calledAt,
      "must retain the first real call time",
    );
    const evaluate = (atMs) =>
      assessExecutedRecovery(execution, trigger, observations, atMs, readback);
    assert.equal(
      assessRecovery(trigger, observations, 72, readback).ok,
      true,
      "policy alone has no actual boundary-call time",
    );
    assert.equal(
      evaluate(72).ok,
      expectedOk,
      `registered ${registeredAt}, called ${calledAt}`,
    );
    assert.equal(
      evaluate(85).ok,
      expectedOk,
      "reassessment cannot launder early evidence",
    );
    if (!expectedOk) {
      assert.equal(evaluate(85).reason, "fault_before_dispatch");
      assert.equal(evaluate(85).firstFailedStage, "fault");
      assert.equal(evaluate(85).lastSuccessfulStage, "confirmation");
      assert.equal(evaluate(85).failureCategory, "SIP_SIGNALING");
      assert.equal(evaluate(85).recoveryMs, null);
      const invalid = {
        ...observations,
        before: { ...observations.before, booking: null },
      };
      assert.equal(evaluate(85).cleanup, "clean");
      assert.equal(
        assessExecutedRecovery(execution, trigger, invalid, 85, readback)
          .firstFailedStage,
        "baseline",
        "early evidence must not overwrite an earlier policy failure",
      );
    }
    assert.equal(
      executeFaultWithClock(
        ledger,
        runIdHash,
        trigger,
        {
          hangup: () => {
            calls++;
          },
        },
        clock,
      ),
      execution,
    );
    assert.equal(calls, 1);
  }
});

test("executed assessment pins the original trigger across mutation, replay and distinct occurrences", async () => {
  const first = scheduleFaults(hangupPlan, [hangupAccepted], 20)[0];
  const alternatives = [
    scheduleFaults(
      { ...hangupPlan, generation: 4 },
      [acceptedAt(20, { generation: 4 })],
      20,
    )[0],
    scheduleFaults(
      { ...hangupPlan, callIdHash: "c".repeat(64) },
      [acceptedAt(20, { callIdHash: "c".repeat(64) })],
      20,
    )[0],
    scheduleFaults(
      { ...hangupPlan, sessionIdHash: "d".repeat(64) },
      [acceptedAt(20, { sessionIdHash: "d".repeat(64) })],
      20,
    )[0],
    scheduleFaults(
      { ...hangupPlan, operationRef: "other" },
      [acceptedAt(20, { operationRef: "other" })],
      20,
    )[0],
    scheduleFaults(
      hangupPlan,
      [{ ...hangupAccepted, eventId: "other" }],
      20,
    )[0],
    scheduleFaults(
      { ...hangupPlan, faults: ["worker_restart"] },
      [hangupAccepted],
      20,
    )[0],
  ];
  for (const other of alternatives) {
    const ledger = freshLedger();
    const original = structuredClone(other);
    const calls = [];
    const record = executeFault(
      ledger,
      runIdHash,
      other,
      {
        [other.kind]: (snapshot) => {
          calls.push(snapshot);
          return "ok";
        },
      },
      20,
    );
    Object.assign(other, first);
    await record.promise;
    assert.deepEqual(calls, [original]);
    assert.equal(getFaultRecord(ledger, runIdHash, other), null);
    assert.equal(
      assessExecutedRecovery(record, other, hangupObservations(), 72, readback)
        .ok,
      false,
    );
    assert.equal(
      assessExecutedRecovery(
        record,
        original,
        hangupObservations(),
        72,
        readback,
      ).ok,
      false,
    );
  }

  for (const overrides of [
    { handoff: { handoffId: "h1", lease: 2, mediaAckVersion: 3 } },
    { recoveryTimeoutMs: 49 },
    { cleanupTimeoutMs: 1 },
  ]) {
    const ledger = freshLedger();
    const plan = { ...hangupPlan, ...overrides };
    const trigger = scheduleFaults(plan, [hangupAccepted], 20)[0];
    const gate = deferred();
    const clock = mutableClock(20);
    let calls = 0;
    const record = executeFaultWithClock(
      ledger,
      runIdHash,
      trigger,
      {
        hangup: () => {
          calls++;
          return gate.promise;
        },
      },
      clock,
    );
    await Promise.resolve();
    clock.advanceTo(21);
    gate.resolve("ok");
    await record.promise;
    const observations = hangupObservations();
    const expected = overrides.handoff
      ? "unverified_connection"
      : overrides.recoveryTimeoutMs
        ? "recovery_timeout"
        : "cleanup_timeout";
    assert.equal(
      assessExecutedRecovery(
        record,
        structuredClone(trigger),
        observations,
        72,
        readback,
      ).reason,
      expected,
    );
    assert.equal(
      assessExecutedRecovery(
        record,
        structuredClone(trigger),
        observations,
        85,
        readback,
      ).reason,
      expected,
    );
    const replay = scheduleFaults(hangupPlan, [hangupAccepted], 85)[0];
    assert.equal(
      executeFaultWithClock(
        ledger,
        runIdHash,
        replay,
        {
          hangup: () => {
            calls++;
          },
        },
        clock,
      ),
      record,
    );
    const assessment = assessExecutedRecovery(
      record,
      replay,
      observations,
      85,
      readback,
    );
    assert.equal(assessment.ok, false);
    assert.equal(assessment.reason, "execution_trigger_mismatch");
    assert.equal(calls, 1);
  }
  const ledger = freshLedger();
  const trigger = scheduleFaults(hangupPlan, [hangupAccepted], 20)[0];
  const record = executeFault(
    ledger,
    runIdHash,
    trigger,
    { hangup: () => "ok" },
    20,
  );
  await record.promise;
  assert.equal(
    assessExecutedRecovery(
      record,
      structuredClone(trigger),
      hangupObservations(),
      85,
      readback,
    ).ok,
    true,
  );
});

for (const mode of ["sync", "promise"]) {
  for (const atMs of [79, 80, 85]) {
    for (const status of ["succeeded", "failed", "unknown"]) {
      test(`finish confirmation at ${atMs} ms with ${mode} storage: ${status}`, async () => {
        const clock = mutableClock(20);
        const deadline = deferred();
        const store = createOfflineFaultStore(clock);
        const { finish } = store;
        store.finish = (...args) => {
          clock.advanceTo(atMs);
          if (atMs >= 80) deadline.resolve(atMs);
          const saved = finish(...args);
          return mode === "sync" ? saved : Promise.resolve(saved);
        };
        const ledger = createLedger(store, readback);
        const [trigger] = scheduleFaults(hangupPlan, [hangupAccepted], 20);
        let calls = 0;
        const send = (current) =>
          executeFaultWithClock(
            current,
            runIdHash,
            trigger,
            {
              hangup() {
                calls++;
                return status === "succeeded" ? "ack" : { status };
              },
            },
            clock,
          );
        const record = send(ledger);
        await awaitFaultSettlement(record, deadline.promise);
        await record.promise;
        const { completion } = store.read(record.key);
        assert.equal(completion.committedAtMs, atMs);
        assert.equal(completion.settledAtMs, 20);
        assert.equal(record.dispatchedAtMs, 20);
        assert.equal(record.settledAtMs, 20);
        const timely = atMs < 80;
        assert.equal(record.status, timely ? status : "unknown", status);
        assert.equal(record.ok, timely && status === "succeeded");
        if (timely) {
          assert.equal(
            record.cleanup,
            status === "unknown" ? "pending" : "clean",
          );
          assert.equal(record.lateResult, null);
        } else {
          assert.equal(record.cleanup, "timeout");
          assert.equal(record.reason, "cleanup_deadline_exceeded");
          assert.equal(record.lateResult.status, status);
          assert.equal(record.lateResult.settledAtMs, 20);
        }
        clock.advanceTo(85);
        assert.equal(
          assessExecutedRecovery(
            record,
            trigger,
            hangupObservations(),
            85,
            readback,
          ).ok,
          timely && status === "succeeded",
        );
        await send(ledger).promise;
        await send(createLedger(store, readback)).promise;
        assert.equal(calls, 1);
      });
    }
  }
}

test("native Promise first reaction records on-time settlement before a competing deadline", async () => {
  for (const result of [
    "ok",
    new Error("refused"),
    new FaultExecutionCancelled("stop"),
    "late",
  ]) {
    const clock = mutableClock(40);
    const ledger = freshLedger();
    const trigger = scheduleFaults(hangupPlan, [hangupAccepted], 40)[0];
    const gate = deferred();
    const deadline = deferred();
    let calls = 0;
    const boundary = () => {
      calls++;
      return gate.promise;
    };
    const record = executeFaultWithClock(
      ledger,
      runIdHash,
      trigger,
      { hangup: boundary },
      clock,
    );
    const bounded = awaitFaultSettlement(record, deadline.promise);
    await new Promise(setImmediate);
    clock.advanceTo(result === "late" ? 80 : 79);
    if (result instanceof Error) gate.reject(result);
    else gate.resolve(result);
    try {
      await gate.promise;
    } catch {
      /* observe the boundary rejection */
    }
    if (result !== "late") {
      assert.equal(
        record.settledAtMs,
        79,
        "first native Promise reaction must classify at 79",
      );
      assert.equal(
        record.status,
        result === "ok"
          ? "succeeded"
          : result.message === "stop"
            ? "cancelled"
            : "failed",
      );
      assert.equal(record.cleanup, "clean");
      assert.equal(
        record.firstFailedStage,
        result === "ok" ? null : "boundary",
      );
      assert.equal(record.reason, result === "ok" ? null : result.message);
      assert.equal(
        record.lastSuccessfulStage,
        result === "ok" ? "settled" : "dispatched",
      );
      assert.equal(record.lateResult, null);
    }
    deadline.resolve(80);
    await bounded;
    await record.promise;
    if (result === "late") {
      assert.equal(record.status, "unknown");
      assert.equal(record.cleanup, "timeout");
      assert.equal(record.lateResult.status, "succeeded");
    }
    assert.equal(
      executeFaultWithClock(
        ledger,
        runIdHash,
        trigger,
        { hangup: boundary },
        clock,
      ),
      record,
    );
    assert.equal(calls, 1);
  }
});

test("README settlement credits an on-time native Promise at later reassessment", async () => {
  const ledger = freshLedger();
  const gate = deferred();
  const deadline = deferred();
  const clock = mutableClock(20);
  let calls = 0;
  const boundaries = {
    hangup: () => {
      calls++;
      return gate.promise;
    },
  };
  const run = async (scheduleMs) => {
    const schedule = scheduleFaults(hangupPlan, [hangupAccepted], scheduleMs);
    const results = await Promise.all(
      schedule.map(async (trigger) => {
        const execution = executeFaultWithClock(
          ledger,
          runIdHash,
          trigger,
          boundaries,
          clock,
        );
        if (execution.status === "ineligible") return execution;
        await awaitFaultSettlement(execution, deadline.promise);
        if (execution.status !== "succeeded" || execution.firstFailedStage)
          return execution;
        return assessExecutedRecovery(
          execution,
          trigger,
          hangupObservations(),
          clock(),
          readback,
        );
      }),
    );
    return results[0];
  };
  const initial = run(20);
  await new Promise(setImmediate);
  clock.advanceTo(79);
  gate.resolve("ok");
  await gate.promise;
  assert.equal((await initial).ok, true);
  clock.advanceTo(80);
  deadline.resolve(80);
  clock.advanceTo(85);
  assert.equal((await run(85)).ok, true);
  assert.equal(calls, 1);
});

test("mismatched execution trigger keeps its official fault category ahead of missing proofs", async () => {
  for (const overrides of [
    { handoff: { handoffId: "h1", lease: 2, mediaAckVersion: 3 } },
    { recoveryTimeoutMs: 49 },
    { cleanupTimeoutMs: 1 },
  ]) {
    const ledger = freshLedger();
    const trigger = scheduleFaults(
      { ...hangupPlan, ...overrides },
      [hangupAccepted],
      20,
    )[0];
    const clock = mutableClock(20);
    const record = executeFaultWithClock(
      ledger,
      runIdHash,
      trigger,
      { hangup: () => "ok" },
      clock,
    );
    await record.promise;
    const replay = scheduleFaults(hangupPlan, [hangupAccepted], 85)[0];
    assert.equal(
      executeFaultWithClock(
        ledger,
        runIdHash,
        replay,
        {
          hangup: () => {
            throw Error("resent");
          },
        },
        clock,
      ),
      record,
    );
    for (const missing of [null, "before", "confirmation"]) {
      const observations = hangupObservations();
      if (missing) delete observations[missing];
      const verdict = assessExecutedRecovery(
        record,
        replay,
        observations,
        85,
        readback,
      );
      assert.equal(verdict.firstFailedStage, "trigger");
      assert.equal(verdict.reason, "execution_trigger_mismatch");
      assert.equal(verdict.failureCategory, "SIP_SIGNALING");
      assert.equal(
        verdict.cleanup,
        assessRecovery(trigger, observations, 85, readback).cleanup,
      );
    }
  }
  const record = executeFault(
    freshLedger(),
    runIdHash,
    scheduleFaults(hangupPlan, [hangupAccepted], 20)[0],
    { hangup: () => "ok" },
    20,
  );
  await record.promise;
  for (const [missing, stage, category] of [
    ["before", "baseline", "TRANSACTION_RECEIPT"],
    ["confirmation", "confirmation", "CONFIRMATION"],
  ]) {
    const observations = hangupObservations();
    delete observations[missing];
    const verdict = assessExecutedRecovery(
      record,
      structuredClone(record.triggerSnapshot),
      observations,
      85,
      readback,
    );
    assert.equal(verdict.firstFailedStage, stage);
    assert.equal(verdict.failureCategory, category);
  }
});

test("earliest fault timing failure survives downstream receipt, handoff, recovery and cleanup failures", async () => {
  const ledger = freshLedger();
  const trigger = scheduleFaults(hangupPlan, [hangupAccepted], 20)[0];
  const clock = mutableClock(20);
  const record = executeFaultWithClock(
    ledger,
    runIdHash,
    trigger,
    { hangup: () => "ok" },
    clock,
  );
  clock.advanceTo(22);
  await record.promise;
  const alterations = [
    (o) => {
      o.cleanup.openChannels = 1;
    },
    (o) => {
      delete o.recovery;
    },
    (o) => {
      o.recovery.durableCommitCount = 2;
    },
    (o) => {
      o.recovery.handoff = { publicStatus: "connected" };
    },
    (o) => {
      delete o.cleanup;
    },
  ];
  for (const [index, change] of alterations.entries()) {
    const observations = hangupObservations();
    change(observations);
    const assessment = assessExecutedRecovery(
      record,
      trigger,
      observations,
      72,
      readback,
    );
    assert.equal(assessment.reason, "fault_before_dispatch", `case ${index}`);
    assert.equal(assessment.firstFailedStage, "fault");
    assert.equal(assessment.lastSuccessfulStage, "confirmation");
    assert.equal(assessment.failureCategory, "SIP_SIGNALING");
    assert.equal(assessment.recoveryMs, null);
    assert.equal(
      assessment.cleanup,
      index === 0 ? "leaked" : index === 4 ? "missing" : "clean",
    );
  }
  for (const [field, expected] of [
    ["before", "baseline"],
    ["confirmation", "confirmation"],
  ]) {
    const observations = hangupObservations();
    delete observations[field];
    assert.equal(
      assessExecutedRecovery(record, trigger, observations, 72, readback)
        .firstFailedStage,
      expected,
    );
  }
});

test("thenables read then exactly once, preserve receiver and settle like native Promise resolution", async () => {
  for (const reject of [true, false]) {
    let reads = 0;
    let invoked = 0;
    const thenable = {
      get then() {
        if (++reads === 1)
          return function (resolve, rejectResult) {
            assert.equal(this, thenable);
            invoked++;
            if (reject) rejectResult(new Error("refused"));
            else resolve("ok");
          };
        return undefined;
      },
    };
    const record = executeFault(
      freshLedger(),
      runIdHash,
      triggeredFor("hangup", 20, 20),
      { hangup: () => thenable },
      20,
    );
    await record.promise;
    assert.equal(reads, 1);
    assert.equal(invoked, 1);
    assert.equal(record.status, reject ? "failed" : "succeeded");
    assert.equal(record.reason, reject ? "refused" : null);
  }
  for (const failure of [new Error(), new Error(""), undefined]) {
    const record = executeFault(
      freshLedger(),
      runIdHash,
      triggeredFor("hangup", 20, 20),
      { hangup: () => Promise.reject(failure) },
      20,
    );
    await record.promise;
    assert.equal(record.status, "failed");
    assert.equal(record.reason, "boundary_rejected");
    assert.equal(record.error, failure);
  }
  let getterReads = 0;
  const getterError = new Error("getter_refused");
  const getterRecord = executeFault(
    freshLedger(),
    runIdHash,
    triggeredFor("hangup", 20, 20),
    {
      hangup: () => ({
        get then() {
          getterReads++;
          throw getterError;
        },
      }),
    },
    20,
  );
  await getterRecord.promise;
  assert.equal(getterReads, 1);
  assert.equal(getterRecord.status, "failed");
  assert.equal(getterRecord.error, getterError);
});

test("queued dispatch rechecks recovery deadline and respects pre-dispatch sweep", async () => {
  for (const dispatchNow of [69, 70, 80, 85]) {
    const clock = mutableClock(69);
    const ledger = freshLedger();
    const trigger = triggeredFor("hangup", 20, 69);
    const boundary = countingBoundary();
    const record = executeFaultWithClock(
      ledger,
      runIdHash,
      trigger,
      { hangup: boundary },
      clock,
    );
    clock.advanceTo(dispatchNow);
    if (dispatchNow === 80) sweepFaultLedger(ledger, dispatchNow);
    await record.promise;
    assert.equal(boundary.calls, dispatchNow === 69 ? 1 : 0);
    assert.equal(record.dispatched, dispatchNow === 69);
    assert.equal(
      executeFaultWithClock(
        ledger,
        runIdHash,
        trigger,
        { hangup: boundary },
        clock,
      ),
      record,
    );
  }
});

test("registered but never dispatched expiry is dispatch failure, not an unknown boundary", async () => {
  for (const atMs of [70, 80, 85]) {
    for (const sweep of [false, true]) {
      const clock = mutableClock(69);
      const ledger = freshLedger();
      const trigger = scheduleFaults(hangupPlan, [hangupAccepted], 69)[0];
      let calls = 0;
      const record = executeFaultWithClock(
        ledger,
        runIdHash,
        trigger,
        {
          hangup: () => {
            calls++;
            return "ok";
          },
        },
        clock,
      );
      clock.advanceTo(atMs);
      if (sweep) sweepFaultLedger(ledger, atMs);
      await record.promise;
      assert.equal(calls, 0);
      assert.equal(record.status, "ineligible");
      assert.equal(record.reason, "recovery_timeout");
      assert.equal(record.firstFailedStage, "dispatch");
      assert.equal(record.lastSuccessfulStage, "registered");
      assert.equal(record.dispatchedAtMs, null);
      assert.equal(record.cleanup, atMs < 80 ? "clean" : "timeout");
      assert.equal(
        executeFaultWithClock(
          ledger,
          runIdHash,
          trigger,
          {
            hangup: () => {
              calls++;
            },
          },
          clock,
        ),
        record,
      );
      assert.equal(calls, 0);
    }
  }
  const clock = mutableClock(69);
  const ledger = freshLedger();
  const trigger = scheduleFaults(hangupPlan, [hangupAccepted], 69)[0];
  const gate = deferred();
  const record = executeFaultWithClock(
    ledger,
    runIdHash,
    trigger,
    { hangup: () => gate.promise },
    clock,
  );
  await Promise.resolve();
  clock.advanceTo(80);
  sweepFaultLedger(ledger, 80);
  assert.equal(record.status, "unknown");
  assert.equal(record.firstFailedStage, "boundary");
  assert.equal(record.lastSuccessfulStage, "dispatched");
  gate.resolve();
  await record.promise;
});

test("numeric clocks cannot claim asynchronous settlement timestamps", () => {
  const trigger = triggeredFor("hangup", 20, 40);
  assert.throws(
    () =>
      executeFaultWithClock(
        freshLedger(),
        runIdHash,
        trigger,
        { hangup: countingBoundary() },
        40,
      ),
    { message: "invalid_clock" },
  );
});

test("falsy rejection reasons never become successful settlements", async () => {
  for (const [label, boundary] of [
    ["promise_undefined", () => Promise.reject()],
    ["promise_null", () => Promise.reject(null)],
    ["promise_zero", () => Promise.reject(0)],
    [
      "throw_false",
      () => {
        throw false;
      },
    ],
    [
      "throw_null",
      () => {
        throw null;
      },
    ],
  ]) {
    const ledger = freshLedger();
    const clock = mutableClock(40);
    const trigger = scheduleFaults(hangupPlan, [hangupAccepted], 40)[0];
    let calls = 0;
    const record = executeFaultWithClock(
      ledger,
      runIdHash,
      trigger,
      {
        hangup: () => {
          calls++;
          return boundary();
        },
      },
      clock,
    );
    await awaitFaultSettlement(record, deferred().promise);
    assert.equal(record.status, "failed", label);
    assert.equal(record.ok, false, label);
    assert.equal(record.lastSuccessfulStage, "dispatched");
    assert.equal(record.firstFailedStage, "boundary");
    assert.equal(record.reason, "boundary_rejected");
    assert.equal(record.cleanup, "clean");
    assert.equal(
      executeFaultWithClock(
        ledger,
        runIdHash,
        trigger,
        {
          hangup: () => {
            calls++;
          },
        },
        clock,
      ),
      record,
    );
    assert.equal(calls, 1);
  }
  for (const boundary of [() => Promise.resolve(undefined), () => null]) {
    const record = executeFaultWithClock(
      freshLedger(),
      runIdHash,
      scheduleFaults(hangupPlan, [hangupAccepted], 40)[0],
      { hangup: boundary },
      () => 40,
    );
    await record.promise;
    assert.equal(record.status, "succeeded");
  }
  for (const path of ["sweep", "single", "settlement"]) {
    const ledger = freshLedger();
    const clock = mutableClock(40);
    const gate = deferred();
    const record = executeFaultWithClock(
      ledger,
      runIdHash,
      scheduleFaults(hangupPlan, [hangupAccepted], 40)[0],
      { hangup: () => gate.promise },
      clock,
    );
    await Promise.resolve();
    clock.advanceTo(80);
    if (path === "sweep") sweepFaultLedger(ledger, 80);
    if (path === "single")
      await awaitFaultSettlement(record, Promise.resolve(80));
    clock.advanceTo(90);
    gate.reject();
    await record.promise;
    assert.equal(record.status, "unknown", path);
    assert.equal(record.reason, "cleanup_deadline_exceeded");
    assert.equal(record.lateResult.status, "failed", path);
    assert.equal(record.lastSuccessfulStage, "dispatched");
  }
});

test("synchronous return records the time of return before another boundary moves the clock", async () => {
  for (const [variant, boundaryFactory, expected] of [
    ["return", () => () => "ok", "succeeded"],
    [
      "throw",
      () => () => {
        throw new Error("broken");
      },
      "failed",
    ],
    ["pending", (gate) => () => gate.promise, "unknown"],
  ]) {
    const plan = { ...hangupPlan, faults: ["hangup", "worker_restart"] };
    const scheduled = scheduleFaults(plan, [hangupAccepted], 40);
    assert.deepEqual(
      scheduled.map(({ kind }) => kind),
      ["worker_restart", "hangup"],
    );
    const gate = deferred();
    const clock = mutableClock(40);
    const ledger = freshLedger();
    const records = scheduled.map((trigger) =>
      executeFaultWithClock(
        ledger,
        runIdHash,
        trigger,
        {
          worker_restart: boundaryFactory(gate),
          hangup: () => {
            clock.advanceTo(80);
            return "other";
          },
        },
        clock,
      ),
    );
    if (variant === "pending") {
      await records[1].promise;
      sweepFaultLedger(ledger, 80);
      assert.equal(records[0].status, "unknown");
      assert.equal(records[0].settledAtMs, null);
      gate.resolve();
      await records[0].promise;
      assert.equal(records[0].lateResult.status, "succeeded");
    } else {
      await Promise.all(records.map((record) => record.promise));
      assert.equal(records[0].status, expected, variant);
      assert.equal(records[0].settledAtMs, 40);
      assert.equal(records[0].cleanup, "clean");
      assert.equal(records[0].lateResult, null);
    }
  }
});

test("late outcomes preserve the deadline failure and stage across both deadline paths", async () => {
  for (const deadlinePath of ["sweep", "single", "settlement"]) {
    for (const variant of ["succeeded", "failed", "cancelled"]) {
      const clock = mutableClock(40);
      const ledger = freshLedger();
      const gate = deferred();
      let calls = 0;
      const trigger = triggeredFor("hangup", 20, 40);
      const record = executeFaultWithClock(
        ledger,
        runIdHash,
        trigger,
        {
          hangup: () => {
            calls++;
            return gate.promise;
          },
        },
        clock,
      );
      await Promise.resolve();
      clock.advanceTo(deadlinePath === "settlement" ? 90 : 80);
      if (deadlinePath === "sweep") sweepFaultLedger(ledger, 80);
      if (deadlinePath === "single")
        await awaitFaultSettlement(record, Promise.resolve(80));
      if (variant === "succeeded") gate.resolve("late");
      else
        gate.reject(
          variant === "failed"
            ? new Error("late")
            : new FaultExecutionCancelled("late_cancel"),
        );
      await record.promise;
      sweepFaultLedger(ledger, 90);
      assert.equal(record.status, "unknown", `${deadlinePath}/${variant}`);
      assert.equal(record.ok, false);
      assert.equal(record.cleanup, "timeout");
      assert.equal(record.reason, "cleanup_deadline_exceeded");
      assert.equal(record.firstFailedStage, "boundary");
      assert.equal(record.lastSuccessfulStage, "dispatched");
      assert.equal(record.lateResult.status, variant);
      assert.equal(calls, 1);
    }
  }
});

test("deadline and boundary in the same turn cannot hide timeout; on-time late sweep stays clean", async () => {
  for (const when of [41, 80, 90]) {
    const clock = mutableClock(40);
    const ledger = freshLedger();
    const gate = deferred();
    const trigger = triggeredFor("hangup", 20, 40);
    const record = executeFaultWithClock(
      ledger,
      runIdHash,
      trigger,
      { hangup: () => gate.promise },
      clock,
    );
    await Promise.resolve();
    clock.advanceTo(when);
    gate.resolve("ok");
    const bounded = awaitFaultSettlement(record, Promise.resolve(when));
    await bounded;
    await record.promise;
    sweepFaultLedger(ledger, 90);
    assert.equal(record.cleanup, when < 80 ? "clean" : "timeout");
    assert.equal(record.status, when < 80 ? "succeeded" : "unknown");
    if (when >= 80) assert.equal(record.lastSuccessfulStage, "dispatched");
  }
});

test("synchronous boundary throws settle, remain bounded and never retry", async () => {
  for (const error of [
    new Error("sync_problem"),
    new FaultExecutionCancelled("sync_cancel"),
  ]) {
    const ledger = freshLedger();
    let calls = 0;
    const trigger = triggeredFor("hangup", 20, 40);
    const record = executeFaultWithClock(
      ledger,
      runIdHash,
      trigger,
      {
        hangup: () => {
          calls++;
          throw error;
        },
      },
      () => 40,
    );
    assert.equal(
      await awaitFaultSettlement(record, deferred().promise),
      record,
    );
    assert.equal(
      record.status,
      error instanceof FaultExecutionCancelled ? "cancelled" : "failed",
    );
    assert.equal(record.reason, error.message);
    assert.equal(record.cleanup, "clean");
    assert.equal(record.settledAtMs, 40);
    assert.equal(
      executeFaultWithClock(
        ledger,
        runIdHash,
        trigger,
        {
          hangup: () => {
            calls++;
          },
        },
        () => 41,
      ),
      record,
    );
    assert.equal(calls, 1);
  }
});

test("nested handoff is pinned at registration for the boundary", async () => {
  const handoff = { handoffId: "h1", lease: 2, mediaAckVersion: 3 };
  const plan = { ...hangupPlan, handoff };
  const trigger = scheduleFaults(plan, [hangupAccepted], 40)[0];
  const seen = [];
  const record = executeFaultWithClock(
    freshLedger(),
    runIdHash,
    trigger,
    {
      hangup: (snapshot) => {
        seen.push(snapshot.handoff);
        return Promise.resolve();
      },
    },
    () => 40,
  );
  Object.assign(trigger.handoff, {
    handoffId: "h2",
    lease: 5,
    mediaAckVersion: 6,
  });
  await record.promise;
  assert.deepEqual(seen, [{ handoffId: "h1", lease: 2, mediaAckVersion: 3 }]);
});

test("C06 lookup, cancellation and dispatch reject a spliced or incomplete schedule before touching the ledger", async () => {
  const ledger = freshLedger();
  const boundary = countingBoundary();
  const schedule = () => scheduleFaults(hangupPlan, [hangupAccepted], 20)[0];
  const original = schedule();
  const record = executeFault(
    ledger,
    runIdHash,
    original,
    { hangup: boundary },
    20,
  );
  for (const field of Object.keys(scope)) {
    for (const value of [undefined, "9".repeat(64)]) {
      const changed = schedule();
      changed[field] = value;
      assert.equal(getFaultRecord(ledger, runIdHash, changed), null);
      assert.throws(
        () => cancelFault(ledger, runIdHash, changed, 20),
        /invalid_trigger/,
      );
      assert.throws(
        () =>
          executeFault(ledger, runIdHash, changed, { hangup: boundary }, 20),
        /invalid_trigger/,
      );
    }
  }
  const fake = { ...original };
  assert.throws(
    () => executeFault(ledger, runIdHash, fake, { hangup: boundary }, 20),
    /invalid_trigger/,
  );
  assert.throws(
    () => cancelFault(ledger, runIdHash, fake, 20),
    /invalid_trigger/,
  );
  assert.equal(ledger.byKey.size, 1);
  assert.equal(getFaultRecord(ledger, runIdHash, schedule()), record);
  await record.promise;
  assert.equal(boundary.calls, 1);
  assert.equal(
    assessExecutedRecovery(record, original, hangupObservations(), 72, readback)
      .ok,
    true,
  );
  for (const field of [
    "connectionIdHash",
    "turnId",
    "providerTurnIdHash",
    "apiTurnIdHash",
    "itemIdHash",
    "toolCallIdHash",
  ]) {
    const observations = hangupObservations();
    observations.replay[field] = "9".repeat(64);
    assert.equal(
      assessExecutedRecovery(record, original, observations, 72, readback)
        .reason,
      "replay_mismatch",
    );
    assert.equal(
      assessExecutedRecovery(
        record,
        { ...original, [field]: undefined },
        observations,
        72,
        readback,
      ).reason,
      "execution_trigger_mismatch",
    );
  }
  assert.throws(
    () =>
      assessExecutedRecovery(
        { ...record, triggerSnapshot: record.triggerSnapshot },
        original,
        hangupObservations(),
        72,
        readback,
      ),
    /invalid_record/,
  );
});

test("C06 interleaved tasks cancel and replay only their own scheduled tool call", async () => {
  const ledger = freshLedger();
  const boundary = countingBoundary();
  const second = {
    turnId: "second",
    providerTurnIdHash: "4".repeat(64),
    apiTurnIdHash: "5".repeat(64),
    itemIdHash: "6".repeat(64),
    toolCallIdHash: "7".repeat(64),
    taskRef: "two",
    operationRef: "operation-two",
    confirmationId: "confirmation-two",
    receiptId: "receipt-two",
  };
  const schedule = (overrides) =>
    scheduleFaults(
      { ...hangupPlan, ...overrides },
      [acceptedAt(20, overrides)],
      20,
    )[0];
  const first = executeFault(
    ledger,
    runIdHash,
    schedule({}),
    { hangup: boundary },
    20,
  );
  const cancelled = cancelFault(ledger, runIdHash, schedule(second), 20);
  assert.equal(
    executeFault(ledger, runIdHash, schedule(second), { hangup: boundary }, 20),
    cancelled,
  );
  assert.equal(
    executeFault(ledger, runIdHash, schedule({}), { hangup: boundary }, 20),
    first,
  );
  await Promise.all([first.promise, cancelled.promise]);
  assert.equal(first.status, "succeeded");
  assert.equal(cancelled.status, "cancelled");
  assert.equal(boundary.calls, 1);
});

// Model only the external boundary and independent store. Schedule again
// on each restart, so the serialized claim cannot supply a trusted trigger.
async function lostHangup(store = createOfflineFaultStore()) {
  const restart = () => createLedger(store, readback);
  const initial = restart();
  let injections = 0;
  const dispatch = (ledger, atMs, overrides = {}, options) => {
    const [trigger] = scheduleFaults(
      { ...hangupPlan, ...overrides },
      [hangupAccepted],
      atMs,
    );
    return executeFaultWithClock(
      ledger,
      runIdHash,
      trigger,
      {
        hangup(_snapshot, { key, claimId, trigger }) {
          injections++;
          const observed = hangupObservations();
          // The observer commits its own snapshot before the reply is lost.
          store.rows.get(key).receipt = structuredClone({
            key,
            claimId,
            trigger,
            status: "succeeded",
            dispatchedAtMs: 20,
            settledAtMs: 21,
            booking: structuredClone(observed.before.booking),
            observed,
          });
          throw new FaultExecutionUnknown("lost response");
        },
      },
      () => atMs,
      options,
    );
  };
  const first = await dispatch(initial, 20).promise;
  assert.equal(first.status, "unknown");
  assert.equal(first.ok, false);
  return {
    first,
    initial,
    store,
    row: store.rows.get(first.key),
    calls: () => injections,
    dispatch,
    replay: (ledger = restart(), nowMs = 72, overrides) =>
      dispatch(ledger, nowMs, overrides).promise,
  };
}

for (const status of ["cancelled", "ineligible", "failed"]) {
  test(`contradictory stop cannot override the independent receipt: ${status}`, async () => {
    const h = await lostHangup();
    const ledger = createLedger(h.store, readback);
    h.row.completion = {
      claimId: h.row.claimId,
      status,
      dispatchedAtMs: status === "failed" ? 20 : null,
      settledAtMs: 70,
    };
    const original = h.store.read(h.first.key);
    const conflict = await h.replay(ledger, 85);
    assert.equal(conflict.status, "unknown");
    assert.equal(conflict.ok, false);
    assert.equal(conflict.cleanup, "timeout");
    assert.equal(conflict.dispatchedAtMs, 20);
    assert.deepEqual(h.store.read(h.first.key), original);
    delete h.row.completion;
    const recovered = await h.replay(ledger, 85);
    assert.equal(recovered.status, "succeeded");
    assert.equal(recovered.dispatchedAtMs, 20);
    assert.equal(recovered.settledAtMs, 21);
    assert.equal(h.calls(), 1);
  });
}

test("a contradictory stop cannot pin a foreign receipt's dispatch time", async () => {
  const h = await lostHangup();
  const ledger = createLedger(h.store, readback);
  const { receipt } = h.row;
  h.row.completion = {
    claimId: h.row.claimId,
    status: "cancelled",
    dispatchedAtMs: null,
    settledAtMs: 70,
  };
  h.row.receipt = { ...receipt, claimId: "foreign", dispatchedAtMs: 21 };
  const unknown = await h.replay(ledger, 85);
  assert.equal(unknown.status, "unknown");
  assert.equal(unknown.dispatchedAtMs, null);
  h.row.receipt = receipt;
  delete h.row.completion;
  const restored = await h.replay(ledger, 85);
  assert.equal(restored.status, "succeeded");
  assert.equal(restored.dispatchedAtMs, 20);
  assert.equal(h.calls(), 1);
});

for (const mode of ["sync", "promise"]) {
  test(`dispatch claim forbids a commit timestamp on ${mode} replay`, async () => {
    const h = await lostHangup();
    const ledger = createLedger(
      {
        ...h.store,
        read: mode === "sync" ? h.store.read : async (key) => h.store.read(key),
      },
      readback,
    );
    for (const time of [86, 19, 20, 21, 79, 80, null, "79", undefined]) {
      h.row.committedAtMs = time;
      const original = h.store.read(h.first.key);
      const conflict = await h.replay(ledger, 85);
      assert.equal(conflict.status, "unknown");
      assert.equal(conflict.reason, "claim_mismatch");
      assert.equal(conflict.ok, false);
      assert.equal(conflict.cleanup, "timeout");
      assert.deepEqual(h.store.read(h.first.key), original);
    }
    delete h.row.committedAtMs;
    const restored = await h.replay(ledger, 85);
    assert.equal(restored.status, "succeeded");
    assert.equal(restored.dispatchedAtMs, 20);
    assert.equal(restored.settledAtMs, 21);
    assert.equal(h.calls(), 1);
  });
}

test("finish confirmation after cleanup cannot earn recovery on restart", async () => {
  const h = await lostHangup();
  const ledger = createLedger(h.store, readback);
  for (const time of [80, 85]) {
    h.row.completion.committedAtMs = time;
    const record = await h.replay(ledger, 85);
    assert.equal(record.status, "unknown");
    assert.equal(record.ok, false);
    assert.equal(record.cleanup, "timeout");
    assert.equal(record.dispatchedAtMs, 20);
  }
  h.row.completion.committedAtMs = 79;
  assert.equal((await h.replay(ledger, 85)).status, "succeeded");
  assert.equal(h.calls(), 1);
});

test("contradictory commit times cannot corroborate a recovery receipt", async () => {
  const h = await lostHangup();
  const ledger = createLedger(h.store, readback);
  for (const committedAtMs of [19, 86, "79", null]) {
    h.row.completion.committedAtMs = committedAtMs;
    const conflict = await h.replay(ledger, 85);
    assert.equal(conflict.status, "unknown");
    assert.equal(conflict.ok, false);
  }
  h.row.completion.committedAtMs = 79;
  assert.equal((await h.replay(ledger, 85)).status, "succeeded");
  assert.equal(h.calls(), 1);
});

test("bulk cleanup closes older unknowns even when the latest receipt succeeded", async () => {
  const h = await lostHangup();
  const { receipt } = h.row;
  delete h.row.receipt;
  const second = await h.replay(h.initial, 72);
  h.row.receipt = receipt;
  const recovered = await h.replay(h.initial, 73);
  assert.equal(recovered.status, "succeeded");
  assert.equal(h.first.cleanup, "pending");
  assert.equal(second.cleanup, "pending");
  for (const now of [80, 85]) {
    const report = sweepFaultLedger(h.initial, now);
    assert.deepEqual(report, {
      clean: [recovered.key],
      timedOut: [],
      unknown: [],
      pending: [],
    });
    for (const record of [h.first, second]) {
      assert.equal(record.cleanup, "timeout");
      assert.equal(record.reason, "receipt_pending");
      assert.equal(record.dispatchedAtMs, 20);
    }
    assert.equal(recovered.cleanup, "clean");
  }
  assert.equal(h.calls(), 1);
});

test("bounded post-deadline replay reads a timely receipt asynchronously", async () => {
  const h = await lostHangup();
  const store = { ...h.store, read: async (key) => h.store.read(key) };
  const ledger = createLedger(store, readback);
  const original = h.store.read(h.first.key);
  // An already resolved signal gives the asynchronous store no time to read.
  const immediate = h.dispatch(ledger, 85);
  await awaitFaultSettlement(immediate, Promise.resolve(85));
  await immediate.promise;
  assert.equal(immediate.reason, "reconciliation_timeout");
  for (const current of [ledger, createLedger(store, readback)]) {
    const record = h.dispatch(current, 85, {}, { reconciliationTimeoutMs: 10 });
    assert.equal(record.waitDeadlineMs, 95);
    assert.equal(record.cleanup, "timeout");
    const deadline = new Promise((resolve) =>
      setImmediate(resolve, record.waitDeadlineMs),
    );
    const result = await awaitFaultSettlement(record, deadline);
    assert.equal(result.status, "succeeded");
    assert.equal(result.cleanupDeadlineMs, 80);
    assert.equal(result.cleanup, "clean");
    assert.equal(result.dispatchedAtMs, 20);
    assert.equal(result.settledAtMs, 21);
    assert.deepEqual(h.store.read(record.key), original);
  }
  assert.equal(immediate.cleanup, "timeout");
  assert.equal(h.calls(), 1);
});

test("bounded post-deadline replay closes a stalled lookup and rejects late evidence", async () => {
  const h = await lostHangup();
  const gate = deferred();
  let stalled = true;
  const ledger = createLedger(
    {
      ...h.store,
      read: async (key) => (stalled ? gate.promise : h.store.read(key)),
    },
    readback,
  );
  const query = (atMs) =>
    h.dispatch(ledger, atMs, {}, { reconciliationTimeoutMs: 10 });
  const waiting = query(85);
  await Promise.resolve();
  sweepFaultLedger(ledger, 90);
  assert.equal(waiting.status, "pending");
  assert.equal(waiting.cleanup, "timeout");
  const bounded = await awaitFaultSettlement(waiting, Promise.resolve(95));
  assert.equal(bounded.status, "unknown");
  assert.equal(bounded.reason, "reconciliation_timeout");
  assert.equal(bounded.cleanup, "timeout");
  gate.resolve(h.store.read(h.first.key));
  await waiting.promise;
  assert.equal(waiting.status, "unknown");
  stalled = false;
  h.row.receipt.observed.cleanup.atMs = 80;
  const late = await query(95).promise;
  assert.equal(late.status, "unknown");
  assert.equal(late.reason, "cleanup_timeout");
  h.row.receipt.observed.cleanup.atMs = 71;
  assert.equal((await query(96).promise).status, "succeeded");
  assert.equal(h.calls(), 1);
});

test("losing claim across the deadline can read the winner's verified hangup receipt", async () => {
  const store = createOfflineFaultStore();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const ledger = createLedger(
    {
      ...store,
      async claim(row) {
        entered.resolve();
        await release.promise;
        return store.claim(row);
      },
    },
    readback,
  );
  const [trigger] = scheduleFaults(hangupPlan, [hangupAccepted], 20);
  const clock = mutableClock(20);
  const boundary = countingBoundary();
  const contender = executeFaultWithClock(
    ledger,
    runIdHash,
    trigger,
    { hangup: boundary },
    clock,
  );
  await entered.promise;
  const h = await lostHangup(store);
  clock.advanceTo(80);
  await awaitFaultSettlement(contender, Promise.resolve(80));
  release.resolve();
  await contender.promise;
  const original = store.read(contender.key);
  const recovered = await h.replay(ledger, 85);
  assert.equal(recovered.status, "succeeded");
  assert.equal(recovered.dispatchedAtMs, 20);
  assert.equal(recovered.settledAtMs, 21);
  assert.equal(contender.status, "unknown");
  assert.equal(contender.cleanup, "timeout");
  assert.deepEqual(store.read(contender.key), original);
  assert.equal(boundary.calls, 0);
  assert.equal(h.calls(), 1);
});

test("lost reply reconciles only through the original receipt and formal API-DB readback", async () => {
  const h = await lostHangup();
  const { receipt } = h.row;
  delete h.row.receipt;
  const pending = await h.replay(h.initial);
  assert.equal(pending.reason, "receipt_pending");
  assert.equal(pending.dispatchedAtMs, 20);
  assert.equal((await h.replay()).status, "unknown");
  h.row.receipt = receipt;
  assert.equal(
    (await h.replay(createLedger(h.store))).ok,
    false,
    "missing formal replay assertion",
  );
  assert.equal((await h.replay(undefined, 60)).ok, false, "future recovery");
  for (const ledger of [h.initial, undefined]) {
    const recovered = await h.replay(ledger, 85);
    assert.equal(recovered.status, "succeeded");
    assert.equal(recovered.ok, true);
    assert.equal(recovered.dispatchedAtMs, 20);
    assert.equal(recovered.settledAtMs, 21);
    const [trigger] = scheduleFaults(hangupPlan, [hangupAccepted], 85);
    const assess = (data) =>
      assessExecutedRecovery(recovered, trigger, data, 85, readback);
    assert.equal(assess(hangupObservations()).ok, true);
    const other = hangupObservations();
    for (const checkpoint of [other.before, other.closed, other.recovery])
      checkpoint.booking.orderId = "another-order";
    other.recovery.commands[0].orderId = "another-order";
    assert.equal(assess(other).reason, "receipt_mismatch");
    recovered.dispatchedAtMs = 19;
    assert.throws(() => assess(hangupObservations()), /invalid_record/);
  }
  assert.equal(h.calls(), 1);
  assert.equal(h.first.status, "unknown");
});

test("restart between boundary commit and local completion reads the receipt without an acknowledgement", async () => {
  const h = await lostHangup();
  delete h.row.completion;
  const { receipt } = h.row;
  delete h.row.receipt;
  const ledger = createLedger(h.store, readback);
  assert.equal((await h.replay(ledger)).reason, "receipt_pending");
  h.row.receipt = receipt;
  // The same ledger already saw this occurrence. It cannot switch even if
  // the claim and the new receipt are replaced together.
  const id = h.row.claimId;
  h.row.claimId = h.row.receipt.claimId = "different";
  assert.equal((await h.replay(ledger)).reason, "claim_mismatch");
  h.row.claimId = h.row.receipt.claimId = id;
  assert.equal((await h.replay(ledger)).ok, true);
  assert.equal((await h.replay()).ok, true);
  assert.equal(h.calls(), 1);
  assert.equal(h.row.completion, undefined);
});

test("durable receipt rejects spliced authority, stale confirmation, wrong order and late evidence", async () => {
  const h = await lostHangup();
  for (const [label, change] of Object.entries({
    run: (row) => (row.key = "other"),
    claim: (row) => (row.receipt.claimId = "other"),
    key: (row) => (row.receipt.key = "other"),
    kind: (row) => (row.trigger.kind = "worker_restart"),
    triggerId: (row) => (row.receipt.trigger.triggerId = "other"),
    deadline: (row) => row.trigger.recoveryDeadlineMs++,
    handoff: (row) =>
      (row.receipt.trigger.handoff = {
        handoffId: "other",
        lease: 2,
        mediaAckVersion: 1,
      }),
    generation: (row) => row.receipt.trigger.generation++,
    connection: (row) =>
      (row.receipt.observed.fault.connectionIdHash = "7".repeat(64)),
    turn: (row) =>
      (row.receipt.observed.recovery.providerTurnIdHash = "7".repeat(64)),
    tool: (row) =>
      (row.receipt.observed.before.toolCallIdHash = "7".repeat(64)),
    expired: (row) => (row.receipt.observed.confirmation.expiresMs = 13),
    playback: (row) => row.receipt.observed.confirmation.playbackGeneration++,
    wrongBooking: (row) => (row.receipt.booking.orderId = "another-order"),
    wrongReceipt: (row) =>
      (row.receipt.observed.recovery.commands[0].commandId = "other"),
    wrongOrder: (row) =>
      (row.receipt.observed.recovery.commands[0].orderId = "other"),
    closure: (row) =>
      (row.receipt.observed.recovery.booking.hangup.workId = "other"),
    commit: (row) => row.receipt.observed.recovery.durableCommitCount++,
    duplicate: (row) => row.receipt.observed.recovery.unexpectedWrites++,
    beforeDispatch: (row) => (row.receipt.dispatchedAtMs = 19),
    lateDispatch: (row) => (row.receipt.dispatchedAtMs = 70),
    lateFault: (row) => (row.receipt.observed.fault.atMs = 70),
    lateRecovery: (row) => (row.receipt.observed.recovery.atMs = 70),
    lateSettlement: (row) => (row.receipt.settledAtMs = 80),
    lateCompletion: (row) => (row.completion.settledAtMs = 80),
    lateCleanup: (row) => (row.receipt.observed.cleanup.atMs = 80),
    mismatch: (row) => (row.completion.claimId = "other"),
    pending: (row) => (row.receipt.status = "pending"),
    assumed: (row) => delete row.receipt.observed,
  })) {
    const row = structuredClone(h.row);
    change(row);
    h.store.rows.set(h.first.key, row);
    const replay = await h.replay(undefined, 85);
    assert.equal(replay.ok, false, label);
    assert.equal(replay.status, "unknown", label);
  }
  h.store.rows.set(h.first.key, h.row);
  assert.equal(
    (await h.replay(undefined, 85, { recoveryTimeoutMs: 99 })).reason,
    "claim_mismatch",
  );
  assert.equal((await h.replay()).ok, true);
  assert.equal(h.calls(), 1);
});

test("a durable claim pins the tool source while distinct runs and authorities remain independent", async () => {
  const store = createOfflineFaultStore();
  const calls = [];
  const send = (run, override) => {
    const [trigger] = scheduleFaults(
      { ...hangupPlan, ...override },
      [acceptedAt(20, override)],
      20,
    );
    const ledger = createLedger(store, readback);
    return executeFault(
      ledger,
      run,
      trigger,
      { hangup: (snapshot) => calls.push(snapshot) },
      20,
    ).promise;
  };
  for (const [run, override] of [
    ["first", {}],
    ["first", { connectionIdHash: "9".repeat(64), generation: 4 }],
    ["second", {}],
  ]) {
    const first = await send(run, override);
    assert.equal(first.status, "succeeded");
    const duplicate = await send(run, override);
    assert.equal(duplicate.status, "unknown");
    assert.equal(duplicate.key, first.key);
  }
  assert.equal(calls.length, 3);
  assert.equal(store.rows.size, 3);
});

test("assessExecutedRecovery binds rtp_loss to verified bidirectional capture and rejects clean or pre-dispatch evidence", async () => {
  const trigger = triggeredFor("rtp_loss", 20, 25);
  const ledger = freshLedger();
  const record = executeFault(
    ledger,
    runIdHash,
    trigger,
    { rtp_loss: () => "ack" },
    () => 25,
  );
  await record.promise;
  assert.equal(record.status, "succeeded");
  assert.equal(record.dispatchedAtMs, 25);

  const channelIdHash = "4".repeat(64);
  const mk = (direction, ssrc, byteBase, seqOffset, arrivalMs) => ({
    direction,
    source: direction === "caller" ? "ua_to_pbx_rtp" : "pbx_to_ua_rtp",
    callIdHash,
    sessionIdHash: scope.sessionIdHash,
    generation: scope.generation,
    channelIdHash,
    ssrc,
    payloadType: 0,
    sequenceNumber: 1000 + seqOffset,
    timestamp: 500000 + seqOffset * 160,
    arrivalMs,
    payload: new Uint8Array(160).fill(byteBase + seqOffset),
  });
  const impairedCapture = {
    callIdHash,
    sessionIdHash: scope.sessionIdHash,
    generation: scope.generation,
    channelIdHash,
    packets: [
      mk("callee", 2222, 0xa0, 0, 0),
      mk("caller", 1111, 0x20, 0, 0),
      mk("callee", 2222, 0xa0, 1, 20),
      mk("caller", 1111, 0x20, 1, 20),
      mk("callee", 2222, 0xa0, 2, 40),
      mk("callee", 2222, 0xa0, 3, 60),
      mk("caller", 1111, 0x20, 3, 60),
    ],
  };
  const cleanCapture = {
    ...impairedCapture,
    packets: [
      mk("callee", 2222, 0xa0, 0, 0),
      mk("caller", 1111, 0x20, 0, 0),
      mk("callee", 2222, 0xa0, 1, 20),
      mk("caller", 1111, 0x20, 1, 20),
      mk("callee", 2222, 0xa0, 2, 40),
      mk("caller", 1111, 0x20, 2, 40),
      mk("callee", 2222, 0xa0, 3, 60),
      mk("caller", 1111, 0x20, 3, 60),
    ],
  };
  const baseObserved = {
    ...hangupObservations(),
    mediaCapture: impairedCapture,
  };
  delete baseObserved.closed;
  delete baseObserved.replay;
  baseObserved.fault = {
    ...scope,
    atMs: 25,
    triggerId: trigger.triggerId,
    type: "packet_loss",
    direction: "caller",
    lostPacketCount: 1,
  };
  baseObserved.recovery = {
    ...baseObserved.recovery,
    type: "audio_resumed",
    triggerId: trigger.triggerId,
    direction: "caller",
    atMs: 65,
    echoAssessment: "checked_non_echo",
    booking: structuredClone(baseObserved.before.booking),
  };
  baseObserved.cleanup.atMs = 71;

  assert.equal(
    assessExecutedRecovery(record, trigger, baseObserved, 72, readback).ok,
    true,
  );
  // Clean capture with hand-filled positive count must fail
  assert.equal(
    assessExecutedRecovery(
      record,
      trigger,
      { ...baseObserved, mediaCapture: cleanCapture },
      72,
      readback,
    ).firstFailedStage,
    "fault",
  );
  // Pre-dispatch fault observation must fail even with valid impaired capture
  assert.equal(
    assessExecutedRecovery(
      record,
      trigger,
      { ...baseObserved, fault: { ...baseObserved.fault, atMs: 24 } },
      72,
      readback,
    ).reason,
    "fault_before_dispatch",
  );
});

function buildRtpDispatchFixture(kind, dispatchAtMs = 85, sequenceNumber) {
  const channelIdHash = "4".repeat(64);
  const [trigger] = scheduleFaults(
    {
      ...scope,
      channelIdHash,
      seed: `dispatch-${kind}-${dispatchAtMs}${sequenceNumber !== undefined ? `-${sequenceNumber}` : ""}`,
      startedAtMs: 10,
      triggerTimeoutMs: 20,
      recoveryTimeoutMs: 200,
      cleanupTimeoutMs: 10,
      faults: [kind],
      handoff: null,
    },
    [
      {
        ...scope,
        type: "rtp_frame",
        eventId: `frame-${kind}`,
        direction: "caller",
        channelIdHash,
        atMs: 20,
        ...(sequenceNumber !== undefined ? { sequenceNumber } : {}),
      },
    ],
    20,
  );
  const mk = (direction, ssrc, byteBase, seqOffset, arrivalMs) => ({
    direction,
    source: direction === "caller" ? "ua_to_pbx_rtp" : "pbx_to_ua_rtp",
    callIdHash: scope.callIdHash,
    sessionIdHash: scope.sessionIdHash,
    generation: scope.generation,
    channelIdHash,
    ssrc,
    payloadType: 0,
    sequenceNumber: 1000 + seqOffset,
    timestamp: 500000 + seqOffset * 160,
    arrivalMs,
    payload: new Uint8Array(160).fill(byteBase + seqOffset),
  });
  const baseCallee = (maxIndex = 7) =>
    Array.from({ length: maxIndex + 1 }, (_, i) =>
      mk("callee", 2222, 0xa0, i, i * 20),
    );
  const baseCaller = (maxIndex = 7) =>
    Array.from({ length: maxIndex + 1 }, (_, i) =>
      mk("caller", 1111, 0x20, i, i * 20),
    );
  const wrapCapture = (callerPackets, calleePackets = baseCallee()) => ({
    callIdHash: scope.callIdHash,
    sessionIdHash: scope.sessionIdHash,
    generation: scope.generation,
    channelIdHash,
    packets: [...calleePackets, ...callerPackets].sort(
      (a, b) => a.arrivalMs - b.arrivalMs,
    ),
  });
  const faultType =
    kind === "rtp_loss"
      ? "packet_loss"
      : kind === "rtp_jitter"
        ? "packet_jitter"
        : "packet_reorder";
  const makeObserved = (
    capture,
    {
      direction = "caller",
      faultAtMs = dispatchAtMs,
      recoveryAtMs = 140,
      cleanupAtMs = 145,
      faultExtra = {},
      cleanupOverride = {},
    } = {},
  ) => {
    const base = hangupObservations();
    delete base.closed;
    delete base.replay;
    return {
      ...base,
      mediaCapture: capture,
      fault: {
        callIdHash: scope.callIdHash,
        sessionIdHash: scope.sessionIdHash,
        generation: scope.generation,
        atMs: faultAtMs,
        triggerId: trigger.triggerId,
        type: faultType,
        direction,
        ...faultExtra,
      },
      recovery: {
        ...base.recovery,
        type: "audio_resumed",
        triggerId: trigger.triggerId,
        direction,
        atMs: recoveryAtMs,
        echoAssessment: "checked_non_echo",
        booking: structuredClone(base.before.booking),
      },
      cleanup: {
        ...base.cleanup,
        atMs: cleanupAtMs,
        ...cleanupOverride,
      },
    };
  };
  return { trigger, mk, baseCaller, baseCallee, wrapCapture, makeObserved };
}

test("assessExecutedRecovery enforces dispatchedAtMs lower bound for rtp_loss across pre-dispatch, clean, wrong-direction, wrong-window, and boundary cases", async () => {
  const { trigger, baseCaller, baseCallee, wrapCapture, makeObserved } =
    buildRtpDispatchFixture("rtp_loss", 85);
  const ledger = freshLedger();
  const record = executeFaultWithClock(
    ledger,
    runIdHash,
    trigger,
    { rtp_loss: () => "ack" },
    () => 85,
  );
  await record.promise;
  assert.equal(record.status, "succeeded");
  assert.equal(record.dispatchedAtMs, 85);

  const dropAt = (index) =>
    wrapCapture(baseCaller().filter((_, i) => i !== index));
  const drop40ms = dropAt(2); // seq 1002 @ 40ms (before dispatch=85)
  const drop80ms = dropAt(4); // seq 1004 @ 80ms (just before dispatch=85)
  const drop100ms = dropAt(5); // seq 1005 @ 100ms (after dispatch=85)
  const clean = wrapCapture(baseCaller());
  const calleeDrop100ms = wrapCapture(
    baseCaller(),
    baseCallee().filter((_, i) => i !== 5),
  );
  const missingPreTrigger = wrapCapture(
    baseCaller().filter((p) => p.arrivalMs >= 20 && p.sequenceNumber !== 1005),
    baseCallee().filter((p) => p.arrivalMs >= 20),
  );
  const afterRecoveryOnly = wrapCapture(
    baseCaller(9).filter((p) => p.sequenceNumber !== 1008),
    baseCallee(9),
  );

  // 40ms pre-dispatch drop must fail at fault stage with RTP_INGRESS
  const preRes = assessExecutedRecovery(
    record,
    trigger,
    makeObserved(drop40ms, { faultExtra: { lostPacketCount: 1 } }),
    150,
    readback,
  );
  assert.equal(preRes.ok, false);
  assert.equal(preRes.firstFailedStage, "fault");
  assert.equal(preRes.lastSuccessfulStage, "confirmation");
  assert.equal(preRes.failureCategory, "RTP_INGRESS");
  assert.equal(preRes.reason, "invalid_fault");
  assert.equal(preRes.cleanup, "clean");

  // Clean capture, wrong direction, wrong window, and 80ms boundary must fail
  for (const [label, obs] of [
    ["clean", makeObserved(clean, { faultExtra: { lostPacketCount: 1 } })],
    [
      "wrong_dir_obs",
      makeObserved(drop100ms, {
        direction: "callee",
        faultExtra: { lostPacketCount: 1 },
      }),
    ],
    [
      "wrong_dir_track",
      makeObserved(calleeDrop100ms, { faultExtra: { lostPacketCount: 1 } }),
    ],
    [
      "missing_pre_trigger",
      makeObserved(missingPreTrigger, { faultExtra: { lostPacketCount: 1 } }),
    ],
    [
      "after_recovery_only",
      makeObserved(afterRecoveryOnly, { faultExtra: { lostPacketCount: 1 } }),
    ],
    [
      "boundary_80_before_85",
      makeObserved(drop80ms, { faultExtra: { lostPacketCount: 1 } }),
    ],
  ]) {
    const res = assessExecutedRecovery(record, trigger, obs, 150, readback);
    assert.equal(res.ok, false, label);
    assert.equal(res.firstFailedStage, "fault", label);
    assert.equal(res.reason, "invalid_fault", label);
  }

  // 100ms post-dispatch drop passes
  const postRes = assessExecutedRecovery(
    record,
    trigger,
    makeObserved(drop100ms, { faultExtra: { lostPacketCount: 1 } }),
    150,
    readback,
  );
  assert.equal(postRes.ok, true);
  assert.equal(postRes.recoveryMs, 120);
  assert.equal(postRes.cleanup, "clean");

  // Same 80ms drop succeeds when dispatchedAtMs === 80 and fault.atMs === 80
  const boundary = buildRtpDispatchFixture("rtp_loss", 80);
  const boundaryRecord = executeFaultWithClock(
    freshLedger(),
    runIdHash,
    boundary.trigger,
    { rtp_loss: () => "ack" },
    () => 80,
  );
  await boundaryRecord.promise;
  assert.equal(
    assessExecutedRecovery(
      boundaryRecord,
      boundary.trigger,
      boundary.makeObserved(drop80ms, { faultExtra: { lostPacketCount: 1 } }),
      150,
      readback,
    ).ok,
    true,
  );

  // Early fault.atMs=84 (< dispatch=85) preserves fault_before_dispatch, cleanup, and earlier failures
  for (const [label, obsOverrides, expectedCleanup] of [
    ["clean_cleanup", {}, "clean"],
    ["leaked_cleanup", { cleanupOverride: { openChannels: 1 } }, "leaked"],
    ["missing_cleanup", null, "missing"],
  ]) {
    const obs = makeObserved(drop100ms, {
      faultAtMs: 84,
      faultExtra: { lostPacketCount: 1 },
      ...(obsOverrides ?? {}),
    });
    if (obsOverrides === null) delete obs.cleanup;
    const early = assessExecutedRecovery(record, trigger, obs, 150, readback);
    assert.equal(early.ok, false, label);
    assert.equal(early.firstFailedStage, "fault", label);
    assert.equal(early.reason, "fault_before_dispatch", label);
    assert.equal(early.cleanup, expectedCleanup, label);
    assert.equal(early.recoveryMs, null, label);
  }
  for (const [field, expectedStage] of [
    ["before", "baseline"],
    ["confirmation", "confirmation"],
  ]) {
    const obs = makeObserved(drop100ms, {
      faultAtMs: 84,
      faultExtra: { lostPacketCount: 1 },
    });
    delete obs[field];
    const res = assessExecutedRecovery(record, trigger, obs, 150, readback);
    assert.equal(res.firstFailedStage, expectedStage, field);
  }

  // Trigger mismatch still reports execution_trigger_mismatch and preserves cleanup
  const altTrigger = scheduleFaults(
    {
      ...scope,
      generation: scope.generation + 1,
      channelIdHash: "4".repeat(64),
      seed: "dispatch-rtp_loss-85",
      startedAtMs: 10,
      triggerTimeoutMs: 20,
      recoveryTimeoutMs: 200,
      cleanupTimeoutMs: 10,
      faults: ["rtp_loss"],
      handoff: null,
    },
    [
      {
        ...scope,
        generation: scope.generation + 1,
        type: "rtp_frame",
        eventId: "frame-rtp_loss",
        direction: "caller",
        channelIdHash: "4".repeat(64),
        atMs: 20,
      },
    ],
    20,
  )[0];
  const mismatch = assessExecutedRecovery(
    record,
    altTrigger,
    makeObserved(drop100ms, {
      faultExtra: { lostPacketCount: 1 },
      cleanupOverride: { openBridges: 1 },
    }),
    150,
    readback,
  );
  assert.equal(mismatch.firstFailedStage, "trigger");
  assert.equal(mismatch.reason, "execution_trigger_mismatch");
  assert.equal(mismatch.cleanup, "leaked");
});

test("assessExecutedRecovery enforces dispatchedAtMs lower bound for rtp_jitter and rtp_reorder", async () => {
  // rtp_jitter
  {
    const { trigger, baseCaller, wrapCapture, makeObserved } =
      buildRtpDispatchFixture("rtp_jitter", 85);
    const record = executeFaultWithClock(
      freshLedger(),
      runIdHash,
      trigger,
      { rtp_jitter: () => "ack" },
      () => 85,
    );
    await record.promise;
    const preJitterCaller = baseCaller().map((p) =>
      p.sequenceNumber === 1002 ? { ...p, arrivalMs: 48 } : p,
    );
    const postJitterCaller = baseCaller().map((p) =>
      p.sequenceNumber === 1005 ? { ...p, arrivalMs: 108 } : p,
    );
    const preRes = assessExecutedRecovery(
      record,
      trigger,
      makeObserved(wrapCapture(preJitterCaller)),
      150,
      readback,
    );
    assert.equal(preRes.ok, false);
    assert.equal(preRes.firstFailedStage, "fault");
    assert.equal(preRes.reason, "invalid_fault");
    const postRes = assessExecutedRecovery(
      record,
      trigger,
      makeObserved(wrapCapture(postJitterCaller)),
      150,
      readback,
    );
    assert.equal(postRes.ok, true);
  }

  // rtp_reorder
  {
    const { trigger, baseCaller, wrapCapture, makeObserved } =
      buildRtpDispatchFixture("rtp_reorder", 85);
    const record = executeFaultWithClock(
      freshLedger(),
      runIdHash,
      trigger,
      { rtp_reorder: () => "ack" },
      () => 85,
    );
    await record.promise;
    const preReorderCaller = baseCaller().map((p) =>
      p.sequenceNumber === 1003
        ? { ...p, arrivalMs: 40 }
        : p.sequenceNumber === 1002
          ? { ...p, arrivalMs: 60 }
          : p,
    );
    const postReorderCaller = baseCaller().map((p) =>
      p.sequenceNumber === 1006
        ? { ...p, arrivalMs: 100 }
        : p.sequenceNumber === 1005
          ? { ...p, arrivalMs: 120 }
          : p,
    );
    const preRes = assessExecutedRecovery(
      record,
      trigger,
      makeObserved(wrapCapture(preReorderCaller)),
      150,
      readback,
    );
    assert.equal(preRes.ok, false);
    assert.equal(preRes.firstFailedStage, "fault");
    assert.equal(preRes.reason, "invalid_fault");
    const postRes = assessExecutedRecovery(
      record,
      trigger,
      makeObserved(wrapCapture(postReorderCaller)),
      150,
      readback,
    );
    assert.equal(postRes.ok, true);
  }
});

test("assessExecutedRecovery rejects sparse opposite coverage and invalid sequenceNumber pins on normal ack path", async () => {
  for (const [label, seqNum, dropIdx, calleePick, expectedOk] of [
    ["pin1001_sparse_callee_0_7", 1001, 5, (d) => [d[0], d[7]], false],
    ["pin500_full", 500, 5, (d) => d, false],
    ["pin1001_full", 1001, 5, (d) => d, true],
    ["pin1001_callee_0_only", 1001, 5, (d) => [d[0]], false],
    ["pin1001_pre_dispatch_drop_2", 1001, 2, (d) => d, false],
  ]) {
    const { trigger, baseCaller, baseCallee, wrapCapture, makeObserved } =
      buildRtpDispatchFixture("rtp_loss", 85, seqNum);
    let calls = 0;
    const record = executeFaultWithClock(
      freshLedger(),
      runIdHash,
      trigger,
      {
        rtp_loss: () => {
          calls += 1;
          return "ack";
        },
      },
      () => 85,
    );
    await record.promise;
    assert.equal(record.status, "succeeded", label);
    assert.equal(calls, 1, label);
    const capture = wrapCapture(
      baseCaller().filter((_, i) => i !== dropIdx),
      calleePick(baseCallee()),
    );
    const res = assessExecutedRecovery(
      record,
      trigger,
      makeObserved(capture),
      150,
      readback,
    );
    assert.equal(res.ok, expectedOk, label);
    if (!expectedOk) {
      assert.equal(res.firstFailedStage, "fault", label);
      assert.equal(res.reason, "invalid_fault", label);
    }
    assert.equal(calls, 1, label);
  }
});

test("PR #4133 round-2 #1: assessExecutedRecovery rejects pre-dispatch delayed frame even after higher seq arrived", async () => {
  for (const kind of ["rtp_jitter", "rtp_reorder"]) {
    for (const seqNum of [1001, undefined]) {
      const tag = `${kind}:pin=${seqNum ?? "none"}`;
      const h0 = buildRtpDispatchFixture(kind, 85, seqNum);
      for (const [vLabel, callerPkts, expectedOk] of [
        [
          "c[2]=110",
          h0
            .baseCaller()
            .map((p, i) => (i === 2 ? { ...p, arrivalMs: 110 } : p)),
          false,
        ],
        ["clean", h0.baseCaller(), false],
        [
          "c[2]=70",
          h0
            .baseCaller()
            .map((p, i) => (i === 2 ? { ...p, arrivalMs: 70 } : p)),
          false,
        ],
        [
          "c[5]=125",
          h0
            .baseCaller()
            .map((p, i) => (i === 5 ? { ...p, arrivalMs: 125 } : p)),
          true,
        ],
      ]) {
        const { trigger, wrapCapture, makeObserved } = buildRtpDispatchFixture(
          kind,
          85,
          seqNum,
        );
        let calls = 0;
        const record = executeFaultWithClock(
          freshLedger(),
          runIdHash,
          trigger,
          {
            [kind]: () => {
              calls += 1;
              return "ack";
            },
          },
          () => 85,
        );
        await record.promise;
        assert.equal(record.status, "succeeded", `${tag}:${vLabel}`);
        const res = assessExecutedRecovery(
          record,
          trigger,
          makeObserved(wrapCapture(callerPkts)),
          150,
          readback,
        );
        assert.equal(res.ok, expectedOk, `${tag}:${vLabel}`);
        if (!expectedOk) {
          assert.equal(res.firstFailedStage, "fault", `${tag}:${vLabel}`);
          assert.equal(res.reason, "invalid_fault", `${tag}:${vLabel}`);
        }
        assert.equal(calls, 1, `${tag}:${vLabel}`);
      }
    }
  }
});

test("PR #4133 round-2 #2: assessExecutedRecovery rejects opposite-direction late gap-fill packets", async () => {
  const f0 = buildRtpDispatchFixture("rtp_loss", 85, 1001);
  const d = f0.baseCallee();
  for (const [label, calleePkts, expectedOk] of [
    ["callee_0_4", [d[0], d[4]], false],
    [
      "callee_0_4_late1@100_late2@120",
      [d[0], d[4], { ...d[1], arrivalMs: 100 }, { ...d[2], arrivalMs: 120 }],
      false,
    ],
    ["callee_full", d, true],
    ["callee_0_4_5_6", [d[0], d[4], d[5], d[6]], true],
  ]) {
    const { trigger, baseCaller, wrapCapture, makeObserved } =
      buildRtpDispatchFixture("rtp_loss", 85, 1001);
    let calls = 0;
    const record = executeFaultWithClock(
      freshLedger(),
      runIdHash,
      trigger,
      {
        rtp_loss: () => {
          calls += 1;
          return "ack";
        },
      },
      () => 85,
    );
    await record.promise;
    assert.equal(record.status, "succeeded", label);
    const res = assessExecutedRecovery(
      record,
      trigger,
      makeObserved(
        wrapCapture(
          baseCaller().filter((_, i) => i !== 5),
          calleePkts,
        ),
      ),
      150,
      readback,
    );
    assert.equal(res.ok, expectedOk, label);
    if (!expectedOk) {
      assert.equal(res.firstFailedStage, "fault", label);
      assert.equal(res.reason, "invalid_fault", label);
    }
    assert.equal(calls, 1, label);
  }
});

test("PR #4133 round-3 #1/#2/#3: assessExecutedRecovery enforces window isolation, jitter baseline recovery, and own-direction recovery timing", async () => {
  async function dispatchAck(
    kind,
    sent,
    seq,
    callerPkts,
    calleePkts,
    faultAtMs,
    nowMs,
  ) {
    const { trigger, wrapCapture, makeObserved } = buildRtpDispatchFixture(
      kind,
      sent,
      seq,
    );
    let calls = 0;
    const record = executeFaultWithClock(
      freshLedger(),
      runIdHash,
      trigger,
      {
        [kind]: () => {
          calls += 1;
          return "ack";
        },
      },
      () => sent,
    );
    await record.promise;
    assert.equal(record.status, "succeeded");
    const res = assessExecutedRecovery(
      record,
      trigger,
      makeObserved(wrapCapture(callerPkts, calleePkts), { faultAtMs }),
      nowMs,
      readback,
    );
    return { res, calls };
  }

  // #1: post-window tail shift (+0/+4/+5) cannot flip pre-dispatch c[4] 80 -> 110 ms
  for (const kind of ["rtp_jitter", "rtp_reorder"]) {
    const f0 = buildRtpDispatchFixture(kind, 85, 1001);
    const d = f0.baseCallee(15);
    for (const tailShift of [0, 4, 5]) {
      const cBad = f0.baseCaller(15).map((p, i) => ({
        ...p,
        arrivalMs: (i === 4 ? 110 : p.arrivalMs) + (i >= 8 ? tailShift : 0),
      }));
      const bad = await dispatchAck(kind, 85, 1001, cBad, d, 85, 320);
      assert.equal(bad.res.ok, false, `#1:${kind}:bad:tail+${tailShift}`);
      assert.equal(
        bad.res.firstFailedStage,
        "fault",
        `#1:${kind}:bad:tail+${tailShift}`,
      );
      assert.equal(
        bad.res.reason,
        "invalid_fault",
        `#1:${kind}:bad:tail+${tailShift}`,
      );
      assert.equal(bad.calls, 1);

      const cGood = f0.baseCaller(15).map((p, i) => ({
        ...p,
        arrivalMs: (i === 5 ? 125 : p.arrivalMs) + (i >= 8 ? tailShift : 0),
      }));
      const good = await dispatchAck(kind, 85, 1001, cGood, d, 85, 320);
      assert.equal(good.res.ok, true, `#1:${kind}:good:tail+${tailShift}`);
      assert.equal(good.calls, 1);
    }
  }

  // #2: pre-trigger offset +1 cannot rehabilitate pulse-then-step silence
  {
    const f0 = buildRtpDispatchFixture("rtp_jitter", 40, 1001);
    const d = f0.baseCallee();
    for (const offset of [0, 1]) {
      const mk = (silent) =>
        f0.baseCaller().map((p, i) => ({
          ...p,
          arrivalMs:
            p.arrivalMs + (i === 1 ? offset : 0) + (i === 2 || i >= 4 ? 8 : 0),
          payload:
            silent && i >= 5
              ? new Uint8Array(160).fill(0xff)
              : new Uint8Array(p.payload),
        }));
      const sil = await dispatchAck(
        "rtp_jitter",
        40,
        1001,
        mk(true),
        d,
        60,
        150,
      );
      assert.equal(sil.res.ok, false, `#2:silent:${offset}`);
      assert.equal(sil.res.firstFailedStage, "recovery", `#2:silent:${offset}`);
      assert.equal(
        sil.res.reason,
        "missing_recovery_proof",
        `#2:silent:${offset}`,
      );
      assert.equal(sil.calls, 1);

      const ok = await dispatchAck(
        "rtp_jitter",
        40,
        1001,
        mk(false),
        d,
        60,
        150,
      );
      assert.equal(ok.res.ok, true, `#2:voiced:${offset}`);
      assert.equal(ok.calls, 1);
    }
  }

  // #3: rtp_loss delayed old audio frame c[5] 100 -> 115 ms cannot mask silent recovery
  {
    const f0 = buildRtpDispatchFixture("rtp_loss", 45, 1001);
    const d = f0.baseCallee();
    for (const [label, delay, silent, expectedOk] of [
      ["undelayed_silent", false, true, false],
      ["delayed_silent", true, true, false],
      ["undelayed_voiced", false, false, true],
      ["delayed_voiced", true, false, true],
    ]) {
      const caller = f0
        .baseCaller()
        .map((p, i) => ({
          ...p,
          arrivalMs: delay && i === 5 ? 115 : p.arrivalMs,
          payload:
            silent && (i === 6 || i === 7)
              ? new Uint8Array(160).fill(0xff)
              : new Uint8Array(p.payload),
        }))
        .filter((_, i) => i !== 3);
      const out = await dispatchAck("rtp_loss", 45, 1001, caller, d, 110, 150);
      assert.equal(out.res.ok, expectedOk, `#3:${label}`);
      if (!expectedOk) {
        assert.equal(out.res.firstFailedStage, "recovery", `#3:${label}`);
        assert.equal(out.res.reason, "missing_recovery_proof", `#3:${label}`);
      }
      assert.equal(out.calls, 1);
    }
  }
});

function sineMuLawPayload(freqHz, phaseOffset = 0, amplitude = 10000) {
  const payload = new Uint8Array(160);
  for (let i = 0; i < 160; i += 1) {
    const sample = Math.round(
      amplitude * Math.sin((2 * Math.PI * freqHz * (i + phaseOffset)) / 8000),
    );
    const sign = sample < 0 ? 0x80 : 0;
    let mag = Math.min(Math.abs(sample), 32635) + 0x84;
    let exp = 7;
    for (let mask = 0x4000; exp > 0 && (mag & mask) === 0; mask >>= 1) {
      exp -= 1;
    }
    const mantissa = (mag >> (exp + 3)) & 0x0f;
    payload[i] = ~(sign | (exp << 4) | mantissa) & 0xff;
  }
  return payload;
}

function buildConversationDispatchFixture(
  kind,
  dispatchAtMs = 45,
  planExtra = {},
) {
  const channelIdHash = "4".repeat(64);
  const oldId = scope.playbackIdHash;
  const oldGen = scope.playbackGeneration;
  const newId = "9".repeat(64);
  const newGen = oldGen + 1;
  const [trigger] = scheduleFaults(
    {
      ...scope,
      channelIdHash,
      seed: `conv-exec-${kind}-${dispatchAtMs}`,
      startedAtMs: 10,
      triggerTimeoutMs: 20,
      recoveryTimeoutMs: 120,
      cleanupTimeoutMs: 20,
      faults: [kind],
      handoff: null,
      ...planExtra,
    },
    [
      {
        ...scope,
        type: "assistant_audio_started",
        eventId: `conv-${kind}`,
        channelIdHash,
        atMs: 20,
      },
    ],
    20,
  );
  const silence = () => new Uint8Array(160).fill(0xff);
  const mk = (direction, ssrc, seqOffset, arrivalMs, payload, extra = {}) => ({
    direction,
    source: direction === "caller" ? "ua_to_pbx_rtp" : "pbx_to_ua_rtp",
    callIdHash: scope.callIdHash,
    sessionIdHash: scope.sessionIdHash,
    generation: scope.generation,
    channelIdHash,
    ssrc,
    payloadType: 0,
    sequenceNumber: (direction === "caller" ? 2000 : 1000) + seqOffset,
    timestamp: (direction === "caller" ? 800000 : 500000) + seqOffset * 160,
    arrivalMs,
    payload,
    ...extra,
  });
  const times = [0, 20, 40, 60, 80, 100];
  const makeCapture = ({ faultEventMs = 60, recoverySpeechMs = 100 } = {}) => {
    const oldFrames = times.map((_, idx) =>
      sineMuLawPayload(440, idx * 160, 10000),
    );
    const newFrames = times.map((_, idx) =>
      sineMuLawPayload(660, idx * 160, 10000),
    );
    const callerWave = (idx) => sineMuLawPayload(1100, idx * 160, 12000);
    const callee = times.map((ms, idx) =>
      mk(
        "callee",
        2222,
        idx,
        ms,
        kind === "barge_in" && ms > faultEventMs
          ? newFrames[idx]
          : oldFrames[idx],
        {
          attribution: {
            callIdHash: scope.callIdHash,
            playbackIdHash:
              kind === "barge_in" && ms > faultEventMs ? newId : oldId,
            playbackGeneration:
              kind === "barge_in" && ms > faultEventMs ? newGen : oldGen,
          },
        },
      ),
    );
    const caller = times.map((ms, idx) => {
      if (ms === faultEventMs) {
        return mk(
          "caller",
          1111,
          idx,
          ms,
          kind === "echo" ? oldFrames[1].slice() : callerWave(idx),
          {
            speech: {
              speechCandidate: true,
              echoChecked: true,
              likelyEcho: kind === "echo",
            },
          },
        );
      }
      if (kind === "echo" && ms === recoverySpeechMs) {
        return mk("caller", 1111, idx, ms, callerWave(idx), {
          speech: {
            speechCandidate: true,
            echoChecked: true,
            likelyEcho: false,
          },
        });
      }
      return mk("caller", 1111, idx, ms, silence(), {
        speech: {
          speechCandidate: false,
          echoChecked: false,
          likelyEcho: false,
        },
      });
    });
    return {
      callIdHash: scope.callIdHash,
      sessionIdHash: scope.sessionIdHash,
      generation: scope.generation,
      channelIdHash,
      packets: [...caller, ...callee].sort(
        (a, b) =>
          a.arrivalMs - b.arrivalMs ||
          (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
      ),
    };
  };
  const makeObserved = (
    capture,
    {
      faultAtMs = 65,
      recoveryAtMs = 100,
      cleanupAtMs = 110,
      recoveryExtra = {},
    } = {},
  ) => {
    const base = hangupObservations();
    delete base.closed;
    delete base.replay;
    return {
      ...base,
      ...(capture !== undefined ? { mediaCapture: capture } : {}),
      fault: {
        callIdHash: scope.callIdHash,
        sessionIdHash: scope.sessionIdHash,
        generation: scope.generation,
        atMs: faultAtMs,
        triggerId: trigger.triggerId,
        ...(kind === "barge_in"
          ? { type: "barge_in", assistantPlaying: true, outputCleared: true }
          : { type: "echo_observed", echoFiltered: true }),
      },
      recovery: {
        ...base.recovery,
        type: "audio_resumed",
        triggerId: trigger.triggerId,
        atMs: recoveryAtMs,
        echoAssessment: "checked_non_echo",
        receivedFrameCount: 2,
        ...(kind === "barge_in"
          ? { playbackIdHash: newId, playbackGeneration: newGen }
          : {}),
        booking: structuredClone(base.before.booking),
        ...recoveryExtra,
      },
      cleanup: { ...base.cleanup, atMs: cleanupAtMs },
    };
  };
  return { trigger, oldId, oldGen, newId, newGen, makeCapture, makeObserved };
}

for (const kind of ["barge_in", "echo"]) {
  test(`assessExecutedRecovery enforces bidirectional capture and dispatchedAtMs lower bound for ${kind}`, async () => {
    const fx = buildConversationDispatchFixture(kind, 45);
    const ledger = freshLedger();
    let calls = 0;
    const record = executeFaultWithClock(
      ledger,
      runIdHash,
      fx.trigger,
      { [kind]: () => ++calls },
      () => 45,
    );
    await record.promise;
    assert.equal(record.status, "succeeded");
    assert.equal(record.dispatchedAtMs, 45);
    assert.equal(calls, 1);

    const validCapture = fx.makeCapture({ faultEventMs: 60 });
    const validObs = fx.makeObserved(validCapture);
    const pass = assessExecutedRecovery(
      record,
      fx.trigger,
      validObs,
      120,
      readback,
    );
    assert.equal(pass.ok, true);
    assert.equal(pass.recoveryMs, 80);
    assert.equal(pass.cleanup, "clean");
    assert.deepEqual(
      assessExecutedRecovery(record, fx.trigger, validObs, 120, readback),
      pass,
    );

    // Self-reported only (no mediaCapture) fails at fault/OUTPUT_AUDIO
    const noCap = assessExecutedRecovery(
      record,
      fx.trigger,
      fx.makeObserved(undefined),
      120,
      readback,
    );
    assert.equal(noCap.ok, false);
    assert.equal(noCap.firstFailedStage, "fault");
    assert.equal(noCap.failureCategory, "OUTPUT_AUDIO");

    // Plain RTP capture without speech observations fails at fault
    const plainCap = structuredClone(validCapture);
    for (const p of plainCap.packets) {
      if (p.direction === "caller") delete p.speech;
    }
    assert.equal(
      assessExecutedRecovery(
        record,
        fx.trigger,
        fx.makeObserved(plainCap),
        120,
        readback,
      ).firstFailedStage,
      "fault",
    );

    // Pre-dispatch fault.atMs < dispatchedAtMs fails with fault_before_dispatch
    assert.equal(
      assessExecutedRecovery(
        record,
        fx.trigger,
        fx.makeObserved(validCapture, { faultAtMs: 44 }),
        120,
        readback,
      ).reason,
      "fault_before_dispatch",
    );

    // Measured barge-in / echo before dispatchedAtMs fails with fault_before_dispatch
    assert.equal(
      assessExecutedRecovery(
        record,
        fx.trigger,
        fx.makeObserved(fx.makeCapture({ faultEventMs: 40 }), {
          faultAtMs: 65,
        }),
        120,
        readback,
      ).reason,
      "fault_before_dispatch",
    );

    // Silent recovery fails at recovery while keeping cleanup clean
    const silentCap = structuredClone(validCapture);
    for (const p of silentCap.packets) {
      if (p.direction === "callee" && p.arrivalMs > 65) p.payload.fill(0xff);
    }
    const silentRes = assessExecutedRecovery(
      record,
      fx.trigger,
      fx.makeObserved(silentCap),
      120,
      readback,
    );
    assert.equal(silentRes.ok, false);
    assert.equal(silentRes.firstFailedStage, "recovery");
    assert.equal(silentRes.cleanup, "clean");

    // Cross-call splice fails at fault
    const crossCap = structuredClone(validCapture);
    crossCap.packets[0].callIdHash = "9".repeat(64);
    assert.equal(
      assessExecutedRecovery(
        record,
        fx.trigger,
        fx.makeObserved(crossCap),
        120,
        readback,
      ).firstFailedStage,
      "fault",
    );

    // Residual echo in recovery fails at recovery
    const resEchoCap = structuredClone(validCapture);
    const recCaller = resEchoCap.packets.find(
      (p) => p.direction === "caller" && p.arrivalMs === 80,
    );
    recCaller.payload = resEchoCap.packets
      .find((p) => p.direction === "callee" && p.arrivalMs === 20)
      .payload.slice();
    recCaller.speech = {
      speechCandidate: true,
      echoChecked: true,
      likelyEcho: true,
    };
    assert.equal(
      assessExecutedRecovery(
        record,
        fx.trigger,
        fx.makeObserved(resEchoCap),
        120,
        readback,
      ).firstFailedStage,
      "recovery",
    );

    // Expired recovery fails with recovery_timeout
    assert.equal(
      assessExecutedRecovery(
        record,
        fx.trigger,
        fx.makeObserved(validCapture, { recoveryAtMs: 140, cleanupAtMs: 145 }),
        150,
        readback,
      ).reason,
      "recovery_timeout",
    );
    assert.equal(calls, 1);
  });
}

test("PR #4181 rework: assessExecutedRecovery enforces findings 1-5 with single dispatch and replay determinism", async () => {
  const byDir = (cap, dir) => cap.packets.filter((p) => p.direction === dir);
  const thirdId = "7".repeat(64);
  const sortCap = (cap) => {
    cap.packets.sort(
      (a, b) =>
        a.arrivalMs - b.arrivalMs ||
        (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
    );
  };

  // Echo cases (findings 1, 2, 5 + clean 7->8 positive control)
  {
    const fx = buildConversationDispatchFixture("echo", 45);
    const ledger = freshLedger();
    let calls = 0;
    const record = executeFaultWithClock(
      ledger,
      runIdHash,
      fx.trigger,
      { echo: () => ++calls },
      () => 45,
    );
    await record.promise;
    const makeBoundCapture = () => {
      const cap = fx.makeCapture({ faultEventMs: 60 });
      const c = byDir(cap, "caller");
      c[3].speech = {
        ...c[3].speech,
        referencePlaybackIdHash: fx.oldId,
        referencePlaybackGeneration: fx.oldGen,
      };
      c[5].speech = {
        ...c[5].speech,
        referencePlaybackIdHash: fx.oldId,
        referencePlaybackGeneration: fx.oldGen,
      };
      return cap;
    };

    for (const [label, mutate, expectStage = "recovery", expectRecMs = 80] of [
      [
        "F1a_wrong_gen",
        (cap) => {
          byDir(cap, "caller")[5].speech.referencePlaybackGeneration =
            fx.newGen;
        },
      ],
      [
        "F1b_fabricated_ref",
        (cap) => {
          const c = byDir(cap, "caller");
          c[5].speech.referencePlaybackIdHash = thirdId;
          c[5].speech.referencePlaybackGeneration = 999;
        },
      ],
      [
        "F1c_future_ref",
        (cap) => {
          byDir(cap, "callee")[5].attribution = {
            callIdHash: scope.callIdHash,
            playbackIdHash: fx.newId,
            playbackGeneration: fx.newGen,
          };
          const c = byDir(cap, "caller");
          c[4].payload = sineMuLawPayload(1100, 4 * 160, 12000);
          c[4].speech = {
            speechCandidate: true,
            echoChecked: true,
            likelyEcho: false,
            referencePlaybackIdHash: fx.newId,
            referencePlaybackGeneration: fx.newGen,
          };
        },
      ],
      [
        "F1d_gen_regression",
        (cap) => {
          byDir(cap, "callee")[3].attribution = {
            callIdHash: scope.callIdHash,
            playbackIdHash: fx.newId,
            playbackGeneration: fx.newGen,
          };
        },
      ],
      [
        "F2a_c5_eq_c3",
        (cap) => {
          const c = byDir(cap, "caller");
          c[5].payload = c[3].payload.slice();
        },
      ],
      [
        "F2b_c3_eq_c5",
        (cap) => {
          const c = byDir(cap, "caller");
          c[3].payload = c[5].payload.slice();
        },
        "fault",
        null,
      ],
      [
        "F5_delete_recovery_speech",
        (cap) => {
          delete byDir(cap, "caller")[5].speech;
        },
      ],
    ]) {
      const cap = makeBoundCapture();
      mutate(cap);
      const res = assessExecutedRecovery(
        record,
        fx.trigger,
        fx.makeObserved(cap),
        120,
        readback,
      );
      assert.equal(res.ok, false, label);
      assert.equal(res.firstFailedStage, expectStage, label);
      assert.equal(
        res.reason,
        expectStage === "fault" ? "invalid_fault" : "missing_recovery_proof",
        label,
      );
      assert.equal(res.recoveryMs, expectRecMs, label);
      assert.equal(res.cleanup, "clean", label);
      assert.deepEqual(
        assessExecutedRecovery(
          record,
          fx.trigger,
          fx.makeObserved(cap),
          120,
          readback,
        ),
        res,
        label,
      );
    }

    // Positive control: clean 7 -> 8 transition with explicit recovery reference
    const cleanTrans = makeBoundCapture();
    for (const p of byDir(cleanTrans, "callee")) {
      if (p.arrivalMs >= 80) {
        p.attribution = {
          callIdHash: scope.callIdHash,
          playbackIdHash: fx.newId,
          playbackGeneration: fx.newGen,
        };
      }
    }
    byDir(cleanTrans, "caller")[5].speech = {
      ...byDir(cleanTrans, "caller")[5].speech,
      referencePlaybackIdHash: fx.newId,
      referencePlaybackGeneration: fx.newGen,
    };
    const pass = assessExecutedRecovery(
      record,
      fx.trigger,
      fx.makeObserved(cleanTrans, {
        recoveryExtra: {
          playbackIdHash: fx.newId,
          playbackGeneration: fx.newGen,
        },
      }),
      120,
      readback,
    );
    assert.equal(pass.ok, true);
    assert.equal(pass.recoveryMs, 80);
    assert.equal(calls, 1);
  }

  // Barge-in cases (findings 3, 4 + echoChecked=false onset positive control)
  {
    const fx = buildConversationDispatchFixture("barge_in", 45);
    const ledger = freshLedger();
    let calls = 0;
    const record = executeFaultWithClock(
      ledger,
      runIdHash,
      fx.trigger,
      { barge_in: () => ++calls },
      () => 45,
    );
    await record.promise;

    // F3: reordered pre-dispatch onset frame
    const f3Cap = fx.makeCapture({ faultEventMs: 60 });
    const f3C = byDir(f3Cap, "caller");
    f3C[3].arrivalMs = 52;
    f3C[4].arrivalMs = 40;
    sortCap(f3Cap);
    const f3Res = assessExecutedRecovery(
      record,
      fx.trigger,
      fx.makeObserved(f3Cap, { faultAtMs: 55 }),
      120,
      readback,
    );
    assert.equal(f3Res.ok, false);
    assert.equal(f3Res.firstFailedStage, "fault");
    assert.equal(f3Res.reason, "fault_before_dispatch");
    assert.equal(f3Res.cleanup, "clean");

    // F4: unchecked speech in recovery window
    const f4Cap = fx.makeCapture({ faultEventMs: 60 });
    const f4C = byDir(f4Cap, "caller");
    f4C[4].payload = byDir(f4Cap, "callee")[1].payload.slice();
    f4C[4].speech = {
      speechCandidate: true,
      echoChecked: false,
      likelyEcho: false,
    };
    const f4Res = assessExecutedRecovery(
      record,
      fx.trigger,
      fx.makeObserved(f4Cap),
      120,
      readback,
    );
    assert.equal(f4Res.ok, false);
    assert.equal(f4Res.lastSuccessfulStage, "fault");
    assert.equal(f4Res.firstFailedStage, "recovery");
    assert.equal(f4Res.reason, "missing_recovery_proof");
    assert.equal(f4Res.cleanup, "clean");

    // Positive control: onset echoChecked=false remains accepted
    const okCap = fx.makeCapture({ faultEventMs: 60 });
    byDir(okCap, "caller")[3].speech.echoChecked = false;
    assert.equal(
      assessExecutedRecovery(
        record,
        fx.trigger,
        fx.makeObserved(okCap),
        120,
        readback,
      ).ok,
      true,
    );
    assert.equal(calls, 1);
  }
});

test("PR #4181 round-2: assessExecutedRecovery enforces findings 1-5 with deterministic replay", async () => {
  const byDir = (cap, dir) => cap.packets.filter((p) => p.direction === dir);
  const thirdId = "7".repeat(64);

  const runExec = async (kind, mutateCap, recExtra = {}) => {
    const fx = buildConversationDispatchFixture(kind, 45);
    const ledger = freshLedger();
    let calls = 0;
    const record = executeFaultWithClock(
      ledger,
      runIdHash,
      fx.trigger,
      { [kind]: () => ++calls },
      () => 45,
    );
    await record.promise;
    const cap = fx.makeCapture({ faultEventMs: 60 });
    mutateCap(cap, fx);
    const obs = fx.makeObserved(cap, { recoveryExtra: recExtra });
    const res = assessExecutedRecovery(record, fx.trigger, obs, 120, readback);
    assert.deepEqual(
      assessExecutedRecovery(record, fx.trigger, obs, 120, readback),
      res,
    );
    assert.equal(calls, 1);
    return res;
  };

  for (const [label, kind, mutate, recExtra, expectStage, expectRecMs] of [
    [
      "R2_1a_echo_signflip_rec",
      "echo",
      (cap) => {
        const c = byDir(cap, "caller");
        c[5].payload = c[3].payload.slice();
        c[5].payload[40] ^= 128;
      },
      {},
      "recovery",
      80,
    ],
    [
      "R2_1b_echo_signflip_fault",
      "echo",
      (cap) => {
        const c = byDir(cap, "caller");
        c[3].payload = c[5].payload.slice();
        c[3].payload[0] ^= 128;
      },
      {},
      "fault",
      null,
    ],
    [
      "R2_2_echo_cross_gen_splice",
      "echo",
      (cap, fx) => {
        const c = byDir(cap, "caller");
        const d = byDir(cap, "callee");
        const tmpS = c[5].speech;
        const tmpP = c[5].payload;
        c[5].speech = c[4].speech;
        c[5].payload = c[4].payload;
        c[4].speech = tmpS;
        c[4].payload = tmpP;
        d[4].payload.fill(0xff);
        d[5].attribution = {
          callIdHash: scope.callIdHash,
          playbackIdHash: fx.newId,
          playbackGeneration: fx.newGen,
        };
        d[5].payload = sineMuLawPayload(660);
      },
      {
        playbackIdHash: "9".repeat(64),
        playbackGeneration: 8,
        receivedFrameCount: 1,
      },
      "recovery",
      80,
    ],
    [
      "R2_3a_barge_in_onset_third_999",
      "barge_in",
      (cap) => {
        const c = byDir(cap, "caller");
        c[3].speech.referencePlaybackIdHash = thirdId;
        c[3].speech.referencePlaybackGeneration = 999;
      },
      {},
      "fault",
      null,
    ],
    [
      "R2_3b_barge_in_swap_d3_d4_seq_ts",
      "barge_in",
      (cap) => {
        const d = byDir(cap, "callee");
        [d[3].sequenceNumber, d[4].sequenceNumber] = [
          d[4].sequenceNumber,
          d[3].sequenceNumber,
        ];
        [d[3].timestamp, d[4].timestamp] = [d[4].timestamp, d[3].timestamp];
      },
      { receivedFrameCount: 1 },
      "fault",
      null,
    ],
    [
      "R2_4a_barge_in_callee_echo_caller",
      "barge_in",
      (cap) => {
        const c = byDir(cap, "caller");
        for (const p of byDir(cap, "callee").slice(4)) {
          p.payload = c[3].payload.slice();
        }
      },
      {},
      "recovery",
      80,
    ],
    [
      "R2_4b_barge_in_unchecked_onset_echo",
      "barge_in",
      (cap) => {
        const c = byDir(cap, "caller");
        c[3].payload = byDir(cap, "callee")[1].payload.slice();
        c[3].speech.echoChecked = false;
      },
      {},
      "fault",
      null,
    ],
    [
      "R2_5a_barge_in_del_c4_speech",
      "barge_in",
      (cap) => {
        delete byDir(cap, "caller")[4].speech;
      },
      {},
      "recovery",
      80,
    ],
    [
      "R2_5b_barge_in_checked_onset_echo",
      "barge_in",
      (cap) => {
        const c = byDir(cap, "caller");
        c[3].payload = byDir(cap, "callee")[1].payload.slice();
      },
      {},
      "fault",
      null,
    ],
  ]) {
    const res = await runExec(kind, mutate, recExtra);
    assert.equal(res.ok, false, label);
    assert.equal(res.firstFailedStage, expectStage, label);
    assert.equal(res.recoveryMs, expectRecMs, label);
    assert.equal(res.cleanup, "clean", label);
  }

  const sortPkts = (packets) =>
    packets.sort(
      (a, b) =>
        a.arrivalMs - b.arrivalMs ||
        (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
    );

  // Round-3 #1-#4 positive controls
  for (const [label, kind, mutate] of [
    [
      "R3_1_ctrl_prior_gen_valid",
      "echo",
      (cap) => {
        const d = byDir(cap, "callee");
        const c = byDir(cap, "caller");
        d[0].attribution = {
          callIdHash: scope.callIdHash,
          playbackIdHash: thirdId,
          playbackGeneration: 6,
        };
        d[0].payload = sineMuLawPayload(900);
        c[3].speech = {
          ...c[3].speech,
          referencePlaybackIdHash: scope.playbackIdHash,
          referencePlaybackGeneration: scope.playbackGeneration,
        };
      },
    ],
    [
      "R3_2_ctrl_echo_low_vol",
      "echo",
      (cap) => {
        byDir(cap, "caller")[4].payload = sineMuLawPayload(440, 4 * 160, 200);
      },
    ],
    [
      "R3_2_ctrl_barge_in_low_vol",
      "barge_in",
      (cap) => {
        byDir(cap, "caller")[4].payload = sineMuLawPayload(440, 4 * 160, 200);
      },
    ],
    [
      "R3_3_ctrl_echo_legit_reorder",
      "echo",
      (cap) => {
        const c = byDir(cap, "caller");
        [c[3].sequenceNumber, c[4].sequenceNumber] = [
          c[4].sequenceNumber,
          c[3].sequenceNumber,
        ];
        [c[3].timestamp, c[4].timestamp] = [c[4].timestamp, c[3].timestamp];
      },
    ],
    [
      "R3_3_ctrl_barge_in_legit_reorder",
      "barge_in",
      (cap) => {
        const c = byDir(cap, "caller");
        [c[3].sequenceNumber, c[4].sequenceNumber] = [
          c[4].sequenceNumber,
          c[3].sequenceNumber,
        ];
        [c[3].timestamp, c[4].timestamp] = [c[4].timestamp, c[3].timestamp];
      },
    ],
  ]) {
    const res = await runExec(kind, mutate);
    assert.equal(res.ok, true, label);
    assert.equal(res.recoveryMs, 80, label);
    assert.equal(res.cleanup, "clean", label);
  }

  // Round-3 #1-#4 negative cases
  for (const [label, kind, mutate, recExtra, expectStage, expectRecMs] of [
    [
      "R3_1_echo_prior_gen_only",
      "echo",
      (cap) => {
        const d = byDir(cap, "callee");
        const c = byDir(cap, "caller");
        d[0].attribution = {
          callIdHash: scope.callIdHash,
          playbackIdHash: thirdId,
          playbackGeneration: 6,
        };
        d[0].payload = sineMuLawPayload(900);
        c[3].payload = d[0].payload.slice();
        c[3].speech = {
          ...c[3].speech,
          referencePlaybackIdHash: scope.playbackIdHash,
          referencePlaybackGeneration: scope.playbackGeneration,
        };
      },
      {},
      "fault",
      null,
    ],
    [
      "R3_2_echo_hidden_residual_echo",
      "echo",
      (cap) => {
        const d = byDir(cap, "callee");
        const c = byDir(cap, "caller");
        d[3].payload = sineMuLawPayload(440, 3 * 160, 16000);
        c[4].payload = d[3].payload.slice();
      },
      {},
      "recovery",
      80,
    ],
    [
      "R3_2_barge_in_hidden_residual_echo",
      "barge_in",
      (cap) => {
        const d = byDir(cap, "callee");
        const c = byDir(cap, "caller");
        d[3].payload = sineMuLawPayload(440, 3 * 160, 16000);
        c[4].payload = d[3].payload.slice();
      },
      {},
      "recovery",
      80,
    ],
    [
      "R3_3_echo_reordered_bad_ref",
      "echo",
      (cap) => {
        const c = byDir(cap, "caller");
        const b = c[4];
        b.payload = sineMuLawPayload(900);
        b.speech = {
          speechCandidate: true,
          echoChecked: true,
          likelyEcho: false,
          referencePlaybackIdHash: thirdId,
          referencePlaybackGeneration: 999,
        };
        [c[3].sequenceNumber, b.sequenceNumber] = [
          b.sequenceNumber,
          c[3].sequenceNumber,
        ];
        [c[3].timestamp, b.timestamp] = [b.timestamp, c[3].timestamp];
      },
      {},
      "recovery",
      80,
    ],
    [
      "R3_3_barge_in_reordered_bad_ref",
      "barge_in",
      (cap) => {
        const c = byDir(cap, "caller");
        const b = c[4];
        b.payload = sineMuLawPayload(900);
        b.speech = {
          speechCandidate: true,
          echoChecked: true,
          likelyEcho: false,
          referencePlaybackIdHash: thirdId,
          referencePlaybackGeneration: 999,
        };
        [c[3].sequenceNumber, b.sequenceNumber] = [
          b.sequenceNumber,
          c[3].sequenceNumber,
        ];
        [c[3].timestamp, b.timestamp] = [b.timestamp, c[3].timestamp];
      },
      {},
      "recovery",
      80,
    ],
    [
      "R3_4_echo_removed_callee_gap",
      "echo",
      (cap) => {
        const c = byDir(cap, "caller");
        const d = byDir(cap, "callee");
        d[4].payload = c[5].payload.slice();
        cap.packets = cap.packets.filter((p) => p !== d[4]);
      },
      { receivedFrameCount: 1 },
      "recovery",
      80,
    ],
    [
      "R3_4_echo_late_callee_gap",
      "echo",
      (cap) => {
        const c = byDir(cap, "caller");
        const d = byDir(cap, "callee");
        d[4].payload = c[5].payload.slice();
        d[4].arrivalMs = 101;
        sortPkts(cap.packets);
      },
      { receivedFrameCount: 1 },
      "recovery",
      80,
    ],
  ]) {
    const res = await runExec(kind, mutate, recExtra);
    assert.equal(res.ok, false, label);
    assert.equal(res.firstFailedStage, expectStage, label);
    assert.equal(
      res.reason,
      expectStage === "fault" ? "invalid_fault" : "missing_recovery_proof",
      label,
    );
    assert.equal(res.recoveryMs, expectRecMs, label);
    assert.equal(res.cleanup, "clean", label);
  }

  // Round-4 #1-#2 through assessExecutedRecovery
  for (const kind of ["echo", "barge_in"]) {
    const okLow = await runExec(kind, (cap) => {
      byDir(cap, "caller")[4].payload = sineMuLawPayload(440, 4 * 160, 200);
    });
    assert.equal(okLow.ok, true, `R4_1_ctrl_${kind}_low`);

    const okPost = await runExec(kind, (cap) => {
      const c = byDir(cap, "caller");
      const d = byDir(cap, "callee");
      const lastC = c[c.length - 1];
      cap.packets.push({
        ...lastC,
        sequenceNumber: (lastC.sequenceNumber + 1) & 0xffff,
        timestamp: (lastC.timestamp + 160) >>> 0,
        arrivalMs: 101,
        payload: d[3].payload.slice(),
        speech: {
          speechCandidate: true,
          echoChecked: true,
          likelyEcho: true,
        },
      });
      sortPkts(cap.packets);
    });
    assert.equal(okPost.ok, true, `R4_2_ctrl_${kind}_post_window_higher_seq`);

    for (const [label, mutate] of [
      [
        `R4_1_${kind}_amp9000_hidden_echo`,
        (cap) => {
          const c = byDir(cap, "caller");
          const d = byDir(cap, "callee");
          d[3].payload = sineMuLawPayload(440, 3 * 160, 9000);
          c[4].payload = d[3].payload.slice();
        },
      ],
      [
        `R4_1_${kind}_unmod_callee_hidden_echo`,
        (cap) => {
          const c = byDir(cap, "caller");
          const d = byDir(cap, "callee");
          c[4].payload = d[3].payload.slice();
        },
      ],
      [
        `R4_2_${kind}_late_residual_echo`,
        (cap) => {
          const c = byDir(cap, "caller");
          const d = byDir(cap, "callee");
          c[4].payload = d[3].payload.slice();
          c[4].speech = {
            speechCandidate: true,
            echoChecked: true,
            likelyEcho: true,
          };
          c[4].arrivalMs = 101;
          sortPkts(cap.packets);
        },
      ],
      [
        `R4_2_${kind}_late_residual_echo_wrap`,
        (cap) => {
          const c = byDir(cap, "caller");
          const d = byDir(cap, "callee");
          c.forEach((p, j) => {
            p.sequenceNumber = (65535 - 3 + j) & 0xffff;
          });
          c[4].payload = d[3].payload.slice();
          c[4].speech = {
            speechCandidate: true,
            echoChecked: true,
            likelyEcho: true,
          };
          c[4].arrivalMs = 101;
          sortPkts(cap.packets);
        },
      ],
      [
        `R4_2_${kind}_removed_b`,
        (cap) => {
          const b = byDir(cap, "caller")[4];
          cap.packets = cap.packets.filter((p) => p !== b);
        },
      ],
    ]) {
      const res = await runExec(kind, mutate);
      assert.equal(res.ok, false, label);
      assert.equal(res.lastSuccessfulStage, "fault", label);
      assert.equal(res.firstFailedStage, "recovery", label);
      assert.equal(res.reason, "missing_recovery_proof", label);
      assert.equal(res.recoveryMs, 80, label);
      assert.equal(res.cleanup, "clean", label);
    }
  }
});

test("PR #4193 round-5 #1-#3: assessExecutedRecovery enforces pinned VAD threshold, duplicate audio conflicts, and barge_in callee seq gaps", async () => {
  const byDir = (cap, dir) => cap.packets.filter((p) => p.direction === dir);
  const sortPkts = (packets) =>
    packets.sort(
      (a, b) =>
        a.arrivalMs - b.arrivalMs ||
        (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
    );
  const runExec = async (kind, mutateCap, recExtra = {}, planExtra = {}) => {
    const fx = buildConversationDispatchFixture(kind, 45, planExtra);
    const ledger = freshLedger();
    let calls = 0;
    const record = executeFaultWithClock(
      ledger,
      runIdHash,
      fx.trigger,
      { [kind]: () => ++calls },
      () => 45,
    );
    await record.promise;
    const cap = fx.makeCapture({ faultEventMs: 60 });
    mutateCap(cap, fx);
    const obs = fx.makeObserved(cap, { recoveryExtra: recExtra });
    const res = assessExecutedRecovery(record, fx.trigger, obs, 120, readback);
    assert.deepEqual(
      assessExecutedRecovery(record, fx.trigger, obs, 120, readback),
      res,
    );
    assert.equal(calls, 1);
    return res;
  };

  for (const kind of ["echo", "barge_in"]) {
    const rUnbound = await runExec(kind, (cap) => {
      const c = byDir(cap, "caller");
      const d = byDir(cap, "callee");
      d[3].payload = sineMuLawPayload(440, 3 * 160, 9000);
      c[4].payload = d[3].payload.slice();
      cap.vadRmsThreshold = 7000;
    });
    assert.equal(rUnbound.ok, false, `${kind}:unbound`);
    assert.equal(rUnbound.firstFailedStage, "fault", `${kind}:unbound`);
    assert.equal(rUnbound.reason, "invalid_fault", `${kind}:unbound`);
    assert.equal(rUnbound.recoveryMs, null, `${kind}:unbound`);
    assert.equal(rUnbound.cleanup, "clean", `${kind}:unbound`);

    const rPinned = await runExec(
      kind,
      (cap) => {
        cap.vadRmsThreshold = 7000;
        byDir(cap, "caller")[4].payload = sineMuLawPayload(440, 4 * 160, 5000);
      },
      {},
      { vadRmsThreshold: 7000 },
    );
    assert.equal(rPinned.ok, true, `${kind}:pinned_7000`);

    for (const [label, mutate, stage, reason, recMs] of [
      [
        "dup_b",
        (cap) => {
          const c = byDir(cap, "caller");
          const d = byDir(cap, "callee");
          cap.packets.push({
            ...c[4],
            arrivalMs: c[4].arrivalMs + 1,
            payload: d[3].payload.slice(),
          });
          sortPkts(cap.packets);
        },
        "recovery",
        "missing_recovery_proof",
        80,
      ],
      [
        "dup_ci",
        (cap) => {
          const c = byDir(cap, "caller");
          const d = byDir(cap, "callee");
          cap.packets.push({
            ...c[3],
            arrivalMs: c[3].arrivalMs + 1,
            payload:
              kind === "echo" ? sineMuLawPayload(1100) : d[1].payload.slice(),
          });
          sortPkts(cap.packets);
        },
        "fault",
        "invalid_fault",
        null,
      ],
      [
        "dup_di1",
        (cap) => {
          const d = byDir(cap, "callee");
          cap.packets.push({
            ...d[4],
            arrivalMs: d[4].arrivalMs + 1,
            payload: new Uint8Array(160).fill(0xff),
          });
          sortPkts(cap.packets);
        },
        "recovery",
        "missing_recovery_proof",
        80,
      ],
    ]) {
      const r = await runExec(kind, mutate);
      assert.equal(r.ok, false, `${kind}:${label}`);
      assert.equal(r.firstFailedStage, stage, `${kind}:${label}`);
      assert.equal(r.reason, reason, `${kind}:${label}`);
      assert.equal(r.recoveryMs, recMs, `${kind}:${label}`);
      assert.equal(r.cleanup, "clean", `${kind}:${label}`);
    }

    const rIdent = await runExec(kind, (cap) => {
      const c = byDir(cap, "caller");
      const d = byDir(cap, "callee");
      cap.packets.push(
        {
          ...c[3],
          arrivalMs: c[3].arrivalMs + 1,
          payload: c[3].payload.slice(),
        },
        {
          ...c[4],
          arrivalMs: c[4].arrivalMs + 1,
          payload: c[4].payload.slice(),
        },
        {
          ...d[4],
          arrivalMs: d[4].arrivalMs + 1,
          payload: d[4].payload.slice(),
        },
      );
      sortPkts(cap.packets);
    });
    assert.equal(rIdent.ok, true, `${kind}:ident_dup`);
  }

  for (const [label, wrap] of [
    ["normal", false],
    ["wrap", true],
  ]) {
    const r = await runExec(
      "barge_in",
      (cap) => {
        const c = byDir(cap, "caller");
        const d = byDir(cap, "callee");
        if (wrap) {
          d.forEach((p, j) => {
            p.sequenceNumber = (65535 - 3 + j) & 0xffff;
          });
        }
        d[4].payload = c[3].payload.slice();
        d[4].arrivalMs = 101;
        sortPkts(cap.packets);
      },
      { receivedFrameCount: 1 },
    );
    assert.equal(r.ok, false, label);
    assert.equal(r.lastSuccessfulStage, "fault", label);
    assert.equal(r.firstFailedStage, "recovery", label);
    assert.equal(r.reason, "missing_recovery_proof", label);
    assert.equal(r.recoveryMs, 80, label);
    assert.equal(r.cleanup, "clean", label);
  }

  const rReorder = await runExec("barge_in", (cap) => {
    const d = byDir(cap, "callee");
    [d[4].sequenceNumber, d[5].sequenceNumber] = [
      d[5].sequenceNumber,
      d[4].sequenceNumber,
    ];
    [d[4].timestamp, d[5].timestamp] = [d[5].timestamp, d[4].timestamp];
    sortPkts(cap.packets);
  });
  assert.equal(rReorder.ok, true, "barge_in_callee_in_window_reorder");

  const rPost = await runExec(
    "barge_in",
    (cap) => {
      const c = byDir(cap, "caller");
      const d = byDir(cap, "callee");
      d[5].payload = c[3].payload.slice();
      d[5].arrivalMs = 101;
      sortPkts(cap.packets);
    },
    { receivedFrameCount: 1 },
  );
  assert.equal(rPost.ok, true, "barge_in_post_window_d5_replay_101");
});

test("PR #4193 round-6 #1-#2: assessExecutedRecovery rejects reordered barge_in replay and pinned echo recovery replay", async () => {
  const oldId = scope.playbackIdHash;
  const oldGen = scope.playbackGeneration;
  const newId = "9".repeat(64);
  const newGen = oldGen + 1;
  const byDir = (cap, dir) => cap.packets.filter((p) => p.direction === dir);
  const sortPkts = (packets) =>
    packets.sort(
      (a, b) =>
        a.arrivalMs - b.arrivalMs ||
        (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
    );
  const swapSeqTs = (a, b) => {
    [a.sequenceNumber, b.sequenceNumber] = [b.sequenceNumber, a.sequenceNumber];
    [a.timestamp, b.timestamp] = [b.timestamp, a.timestamp];
  };
  const runExec = async (kind, mutateCap, recExtra, withCount) => {
    const fx = buildConversationDispatchFixture(kind, 45);
    const ledger = freshLedger();
    let calls = 0;
    const record = executeFaultWithClock(
      ledger,
      runIdHash,
      fx.trigger,
      { [kind]: () => ++calls },
      () => 45,
    );
    await record.promise;
    const cap = fx.makeCapture({ faultEventMs: 60 });
    mutateCap(cap);
    sortPkts(cap.packets);
    const obs = fx.makeObserved(cap, { recoveryExtra: recExtra });
    if (!withCount) {
      delete obs.recovery.receivedFrameCount;
    }
    const res = assessExecutedRecovery(record, fx.trigger, obs, 120, readback);
    assert.deepEqual(
      assessExecutedRecovery(record, fx.trigger, obs, 120, readback),
      res,
    );
    assert.equal(calls, 1);
    return res;
  };
  const applyF1Base = (cap) => {
    const c = byDir(cap, "caller");
    const d = byDir(cap, "callee");
    d[3].arrivalMs = c[3].arrivalMs + 4;
    d[3].attribution = {
      callIdHash: scope.callIdHash,
      playbackIdHash: newId,
      playbackGeneration: newGen,
    };
    d[3].payload = sineMuLawPayload(660, 3 * 160, 10000);
    return { c, d };
  };
  const applyF2Base = (cap, replay) => {
    const c = byDir(cap, "caller");
    const d = byDir(cap, "callee");
    c[4].payload = sineMuLawPayload(900);
    c[4].speech = {
      speechCandidate: true,
      echoChecked: true,
      likelyEcho: false,
      referencePlaybackIdHash: oldId,
      referencePlaybackGeneration: oldGen,
    };
    d[4].arrivalMs += 5;
    if (replay) {
      d[4].payload = c[4].payload.slice();
    }
    d[5].attribution = {
      callIdHash: scope.callIdHash,
      playbackIdHash: newId,
      playbackGeneration: newGen,
    };
    d[5].payload = sineMuLawPayload(660, 5 * 160, 10000);
    d[5].arrivalMs -= 1;
    c[5].speech.referencePlaybackIdHash = newId;
    c[5].speech.referencePlaybackGeneration = newGen;
    return { c, d };
  };
  const assertReject = (r, label) => {
    assert.equal(r.ok, false, label);
    assert.equal(r.lastSuccessfulStage, "fault", label);
    assert.equal(r.firstFailedStage, "recovery", label);
    assert.equal(r.reason, "missing_recovery_proof", label);
    assert.equal(r.recoveryMs, 80, label);
    assert.equal(r.cleanup, "clean", label);
  };

  for (const withCount of [true, false]) {
    for (const [label, wrap] of [
      ["normal", false],
      ["wrap", true],
    ]) {
      const rBad = await runExec(
        "barge_in",
        (cap) => {
          const { c, d } = applyF1Base(cap);
          d[4].payload = c[3].payload.slice();
          if (wrap) {
            d.forEach((p, j) => {
              p.sequenceNumber = (65535 - 3 + j) & 0xffff;
            });
          }
          swapSeqTs(d[3], d[4]);
        },
        withCount ? { receivedFrameCount: 1 } : {},
        withCount,
      );
      assertReject(rBad, `F1_${label}:${withCount}`);

      const rCtrl = await runExec(
        "barge_in",
        (cap) => {
          const { d } = applyF1Base(cap);
          if (wrap) {
            d.forEach((p, j) => {
              p.sequenceNumber = (65535 - 3 + j) & 0xffff;
            });
          }
          swapSeqTs(d[3], d[4]);
        },
        withCount ? { receivedFrameCount: 1 } : {},
        withCount,
      );
      assert.equal(rCtrl.ok, true, `F1_ctrl_${label}:${withCount}`);
    }

    const rPrefault = await runExec(
      "barge_in",
      (cap) => {
        const { c, d } = applyF1Base(cap);
        d[3].payload = c[3].payload.slice();
      },
      withCount ? { receivedFrameCount: 2 } : {},
      withCount,
    );
    assertReject(rPrefault, `F1_prefault:${withCount}`);

    const rEchoUnpinned = await runExec(
      "echo",
      (cap) => {
        applyF2Base(cap, true);
      },
      withCount ? { receivedFrameCount: 2 } : {},
      withCount,
    );
    assertReject(rEchoUnpinned, `F2_unpinned:${withCount}`);

    const rEchoPinned = await runExec(
      "echo",
      (cap) => {
        applyF2Base(cap, true);
      },
      {
        playbackIdHash: newId,
        playbackGeneration: newGen,
        ...(withCount ? { receivedFrameCount: 1 } : {}),
      },
      withCount,
    );
    assertReject(rEchoPinned, `F2_pinned:${withCount}`);

    const rEchoClean = await runExec(
      "echo",
      (cap) => {
        applyF2Base(cap, false);
      },
      {
        playbackIdHash: newId,
        playbackGeneration: newGen,
        ...(withCount ? { receivedFrameCount: 1 } : {}),
      },
      withCount,
    );
    assert.equal(rEchoClean.ok, true, `F2_ctrl_pinned_clean:${withCount}`);

    const rEchoPost = await runExec(
      "echo",
      (cap) => {
        const { c, d } = applyF2Base(cap, false);
        const lastD = d[5];
        cap.packets.push({
          ...lastD,
          sequenceNumber: (lastD.sequenceNumber + 1) & 0xffff,
          timestamp: (lastD.timestamp + 160) >>> 0,
          arrivalMs: 101,
          payload: c[4].payload.slice(),
          attribution: {
            callIdHash: scope.callIdHash,
            playbackIdHash: newId,
            playbackGeneration: newGen,
          },
        });
      },
      {
        playbackIdHash: newId,
        playbackGeneration: newGen,
        ...(withCount ? { receivedFrameCount: 1 } : {}),
      },
      withCount,
    );
    assert.equal(rEchoPost.ok, true, `F2_ctrl_post_window:${withCount}`);
  }
});

test("PR #4193 round-7 #1: assessExecutedRecovery rejects callee replay of sub-VAD audible caller frames and preserves controls", async () => {
  const byDir = (cap, dir) => cap.packets.filter((p) => p.direction === dir);
  const sortPkts = (packets) =>
    packets.sort(
      (a, b) =>
        a.arrivalMs - b.arrivalMs ||
        (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
    );
  const silence = () => new Uint8Array(160).fill(0xff);
  const runExec = async (kind, mutateCap, withCount) => {
    const fx = buildConversationDispatchFixture(kind, 45);
    const ledger = freshLedger();
    let calls = 0;
    const record = executeFaultWithClock(
      ledger,
      runIdHash,
      fx.trigger,
      { [kind]: () => ++calls },
      () => 45,
    );
    await record.promise;
    const cap = fx.makeCapture({ faultEventMs: 60 });
    mutateCap(cap);
    sortPkts(cap.packets);
    const obs = fx.makeObserved(cap);
    if (!withCount) {
      delete obs.recovery.receivedFrameCount;
    }
    const res = assessExecutedRecovery(record, fx.trigger, obs, 120, readback);
    assert.deepEqual(
      assessExecutedRecovery(record, fx.trigger, obs, 120, readback),
      res,
    );
    assert.equal(record.dispatchedAtMs, 45);
    assert.equal(calls, 1);
    return res;
  };
  const assertReject = (r, label) => {
    assert.equal(r.ok, false, label);
    assert.equal(r.lastSuccessfulStage, "fault", label);
    assert.equal(r.firstFailedStage, "recovery", label);
    assert.equal(r.reason, "missing_recovery_proof", label);
    assert.equal(r.recoveryMs, 80, label);
    assert.equal(r.cleanup, "clean", label);
  };

  for (const kind of ["barge_in", "echo"]) {
    for (const withCount of [true, false]) {
      for (const amplitude of [500, 600]) {
        for (const variant of ["independent", "silence", "copy", "gain"]) {
          const r = await runExec(
            kind,
            (cap) => {
              const c = byDir(cap, "caller");
              const d = byDir(cap, "callee");
              const b = c[4];
              b.arrivalMs -= 1;
              b.payload = sineMuLawPayload(900, 0, amplitude);
              b.speech = {
                speechCandidate: amplitude === 600,
                echoChecked: amplitude === 600,
                likelyEcho: false,
              };
              for (let j = 4; j <= 5; j += 1) {
                d[j].payload = silence();
              }
              d[5].payload =
                variant === "copy"
                  ? b.payload.slice()
                  : variant === "gain"
                    ? sineMuLawPayload(900, 0, 10000)
                    : variant === "independent"
                      ? sineMuLawPayload(660, 0, 10000)
                      : silence();
            },
            withCount,
          );
          const tag = `${kind}:${withCount}:${amplitude}:${variant}`;
          if (variant === "independent") {
            assert.equal(r.ok, true, tag);
          } else {
            assertReject(r, tag);
          }
        }
      }

      // Control: true silent caller frame at 79ms with independent recovery
      const rSil = await runExec(
        kind,
        (cap) => {
          const c = byDir(cap, "caller");
          const d = byDir(cap, "callee");
          const b = c[4];
          b.arrivalMs -= 1;
          b.payload = silence();
          b.speech = {
            speechCandidate: false,
            echoChecked: false,
            likelyEcho: false,
          };
          for (let j = 4; j <= 5; j += 1) {
            d[j].payload = silence();
          }
          d[5].payload = sineMuLawPayload(660, 0, 10000);
        },
        withCount,
      );
      assert.equal(rSil.ok, true, `${kind}:ctrl_true_silence:${withCount}`);

      // Control: attenuated callee-originated caller frame below VAD threshold
      const rOrig = await runExec(
        kind,
        (cap) => {
          const c = byDir(cap, "caller");
          const d = byDir(cap, "callee");
          const b = c[4];
          b.arrivalMs -= 1;
          b.payload = sineMuLawPayload(440, 4 * 160, 500);
          b.speech = {
            speechCandidate: false,
            echoChecked: false,
            likelyEcho: false,
          };
          for (let j = 4; j <= 5; j += 1) {
            d[j].payload = silence();
          }
          d[5].payload = sineMuLawPayload(440, 5 * 160, 10000);
        },
        withCount,
      );
      assert.equal(
        rOrig.ok,
        true,
        `${kind}:ctrl_callee_originated_sub_vad:${withCount}`,
      );
    }
  }
});

test("PR #4193 round-8 #1 & #2: assessExecutedRecovery blocks same-ms self-bootstrapping and inconclusive recovery verdicts", async () => {
  const byDir = (cap, dir) => cap.packets.filter((p) => p.direction === dir);
  const sortPkts = (packets) =>
    packets.sort(
      (a, b) =>
        a.arrivalMs - b.arrivalMs ||
        (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
    );
  const silence = () => new Uint8Array(160).fill(0xff);
  const runExec = async (kind, mutateCap, withCount) => {
    const fx = buildConversationDispatchFixture(kind, 45);
    const ledger = freshLedger();
    let calls = 0;
    const record = executeFaultWithClock(
      ledger,
      runIdHash,
      fx.trigger,
      { [kind]: () => ++calls },
      () => 45,
    );
    await record.promise;
    const cap = fx.makeCapture({ faultEventMs: 60 });
    mutateCap(cap);
    const obs = fx.makeObserved(cap);
    if (!withCount) {
      delete obs.recovery.receivedFrameCount;
    }
    const res = assessExecutedRecovery(record, fx.trigger, obs, 120, readback);
    assert.deepEqual(
      assessExecutedRecovery(record, fx.trigger, obs, 120, readback),
      res,
    );
    assert.equal(record.dispatchedAtMs, 45);
    assert.equal(calls, 1);
    return res;
  };
  const assertReject = (r, label) => {
    assert.equal(r.ok, false, label);
    assert.equal(r.lastSuccessfulStage, "fault", label);
    assert.equal(r.firstFailedStage, "recovery", label);
    assert.equal(r.reason, "missing_recovery_proof", label);
    assert.equal(r.recoveryMs, 80, label);
    assert.equal(r.cleanup, "clean", label);
  };

  for (const kind of ["barge_in", "echo"]) {
    for (const withCount of [true, false]) {
      for (const [offset, hz, amp, swap] of [
        [0, 900, 500, true],
        [0, 900, 10000, true],
        [0, 900, 500, false],
        [-1, 900, 50, false],
        [-1, 938, 10000, false],
        [0, 660, 10000, true],
        [-1, 660, 10000, false],
      ]) {
        const r = await runExec(
          kind,
          (cap) => {
            const c = byDir(cap, "caller");
            const d = byDir(cap, "callee");
            const b = c[4];
            const a = d[4];
            b.arrivalMs += offset;
            b.payload = sineMuLawPayload(900, 0, 500);
            b.speech = {
              speechCandidate: false,
              echoChecked: false,
              likelyEcho: false,
            };
            for (let j = 4; j <= 5; j += 1) d[j].payload = silence();
            a.payload = sineMuLawPayload(hz, 0, amp);
            sortPkts(cap.packets);
            if (swap) {
              const ix = cap.packets.indexOf(a);
              cap.packets.splice(ix, 2, b, a);
            }
          },
          withCount,
        );
        const tag = `${kind}:${withCount}:${offset}:${hz}:${amp}:${swap}`;
        if (hz === 660) assert.equal(r.ok, true, tag);
        else assertReject(r, tag);
      }

      const rEarlier = await runExec(
        kind,
        (cap) => {
          const c = byDir(cap, "caller");
          const d = byDir(cap, "callee");
          c[4].payload = sineMuLawPayload(440, 4 * 160, 500);
          c[4].speech = {
            speechCandidate: false,
            echoChecked: false,
            likelyEcho: false,
          };
          for (let j = 4; j <= 5; j += 1) d[j].payload = silence();
          d[4].payload = sineMuLawPayload(440, 4 * 160, 10000);
          sortPkts(cap.packets);
        },
        withCount,
      );
      assert.equal(rEarlier.ok, true, `ctrl_earlier:${kind}:${withCount}`);

      const rSil = await runExec(
        kind,
        (cap) => {
          const c = byDir(cap, "caller");
          const d = byDir(cap, "callee");
          c[4].payload = silence();
          c[4].speech = {
            speechCandidate: false,
            echoChecked: false,
            likelyEcho: false,
          };
          for (let j = 4; j <= 5; j += 1) d[j].payload = silence();
          d[4].payload = sineMuLawPayload(660, 0, 10000);
          sortPkts(cap.packets);
        },
        withCount,
      );
      assert.equal(rSil.ok, true, `ctrl_silence:${kind}:${withCount}`);

      for (const [hz, amp] of [
        [900, 50],
        [938, 10000],
      ]) {
        const rInd = await runExec(
          kind,
          (cap) => {
            const c = byDir(cap, "caller");
            const d = byDir(cap, "callee");
            c[4].arrivalMs -= 1;
            c[4].payload = sineMuLawPayload(900, 0, 500);
            c[4].speech = {
              speechCandidate: false,
              echoChecked: false,
              likelyEcho: false,
            };
            for (let j = 4; j <= 5; j += 1) d[j].payload = silence();
            d[4].payload = sineMuLawPayload(hz, 0, amp);
            d[5].payload = sineMuLawPayload(660, 0, 10000);
            sortPkts(cap.packets);
          },
          withCount,
        );
        assert.equal(
          rInd.ok,
          true,
          `ctrl_with_independent:${kind}:${withCount}:${hz}:${amp}`,
        );
      }
    }
  }

  for (const [kind, hz, amp] of [
    ["echo", 900, 50],
    ["barge_in", 938, 10000],
  ]) {
    const rNoSusp = await runExec(
      kind,
      (cap) => {
        const c = byDir(cap, "caller");
        const d = byDir(cap, "callee");
        c[4].payload = silence();
        c[4].speech = {
          speechCandidate: false,
          echoChecked: false,
          likelyEcho: false,
        };
        for (let j = 4; j <= 5; j += 1) d[j].payload = silence();
        d[4].payload = sineMuLawPayload(hz, 0, amp);
        sortPkts(cap.packets);
      },
      true,
    );
    assert.equal(rNoSusp.ok, true, `ctrl_no_suspicious:${kind}:${hz}:${amp}`);
  }
});

test("PR #4193 round-9 #1: assessExecutedRecovery requires strictly prior callee provenance for positive likelyEcho", async () => {
  const byDir = (cap, dir) => cap.packets.filter((p) => p.direction === dir);
  const sortPkts = (packets) =>
    packets.sort(
      (a, b) =>
        a.arrivalMs - b.arrivalMs ||
        (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
    );
  const silence = () => new Uint8Array(160).fill(0xff);
  const swapSeqTs = (a, b) => {
    [a.sequenceNumber, b.sequenceNumber] = [b.sequenceNumber, a.sequenceNumber];
    [a.timestamp, b.timestamp] = [b.timestamp, a.timestamp];
  };
  const runExec = async (mutateCap, withCount) => {
    const fx = buildConversationDispatchFixture("echo", 45);
    const ledger = freshLedger();
    let calls = 0;
    const record = executeFaultWithClock(
      ledger,
      runIdHash,
      fx.trigger,
      { echo: () => ++calls },
      () => 45,
    );
    await record.promise;
    const cap = fx.makeCapture({ faultEventMs: 60 });
    mutateCap(cap);
    const obs = fx.makeObserved(cap);
    if (!withCount) {
      delete obs.recovery.receivedFrameCount;
    }
    const res = assessExecutedRecovery(record, fx.trigger, obs, 120, readback);
    assert.deepEqual(
      assessExecutedRecovery(record, fx.trigger, obs, 120, readback),
      res,
    );
    assert.equal(record.dispatchedAtMs, 45);
    assert.equal(calls, 1);
    return res;
  };

  for (const withCount of [true, false]) {
    for (const source of ["silent", "other", "match"]) {
      for (const offset of [-1, 0, 1, 2]) {
        for (const flip of offset === 0 ? [false, true] : [false]) {
          const r = await runExec((cap) => {
            const c = byDir(cap, "caller");
            const d = byDir(cap, "callee");
            const b = c[3];
            const a = d[3];
            a.arrivalMs += offset;
            a.payload = sineMuLawPayload(900);
            b.payload = a.payload.slice();
            if (source === "silent") {
              for (const p of d.slice(0, 3)) p.payload = silence();
            }
            if (source === "match") {
              d[1].payload = b.payload.slice();
            }
            if (offset === 2) swapSeqTs(a, d[2]);
            sortPkts(cap.packets);
            if (flip) {
              const ix = cap.packets.indexOf(a);
              assert.equal(cap.packets[ix + 1], b);
              cap.packets.splice(ix, 2, b, a);
            }
          }, withCount);
          const pass = source === "match" || offset < 0;
          const tag = `r9_exec:${withCount}:${source}:${offset}:${flip}`;
          if (pass) {
            assert.equal(r.ok, true, tag);
          } else {
            assert.equal(r.ok, false, tag);
            assert.equal(r.firstFailedStage, "fault", tag);
            assert.equal(r.reason, "invalid_fault", tag);
            assert.equal(r.recoveryMs, null, tag);
            assert.equal(r.cleanup, "clean", tag);
          }
        }
      }
    }
  }
});

test("PR #4193 round-10 #1: assessExecutedRecovery rejects recovery checked_non_echo backed only by same-ms or late-reordered callee frames", async () => {
  const byDir = (cap, dir) => cap.packets.filter((p) => p.direction === dir);
  const sortPkts = (packets) =>
    packets.sort(
      (a, b) =>
        a.arrivalMs - b.arrivalMs ||
        (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
    );
  const silence = () => new Uint8Array(160).fill(0xff);
  const swapSeqTs = (a, b) => {
    [a.sequenceNumber, b.sequenceNumber] = [b.sequenceNumber, a.sequenceNumber];
    [a.timestamp, b.timestamp] = [b.timestamp, a.timestamp];
  };
  const newId = "9".repeat(64);
  const newGen = 8;
  const runExec = async (kind, mutateCap, withCount) => {
    const fx = buildConversationDispatchFixture(kind, 45);
    const ledger = freshLedger();
    let calls = 0;
    const record = executeFaultWithClock(
      ledger,
      runIdHash,
      fx.trigger,
      { [kind]: () => ++calls },
      () => 45,
    );
    await record.promise;
    const cap = fx.makeCapture({ faultEventMs: 60 });
    mutateCap(cap, fx.trigger);
    const obs = fx.makeObserved(cap);
    if (kind === "echo") {
      delete obs.recovery.playbackIdHash;
      delete obs.recovery.playbackGeneration;
    }
    if (!withCount) {
      delete obs.recovery.receivedFrameCount;
    }
    const res = assessExecutedRecovery(record, fx.trigger, obs, 120, readback);
    assert.deepEqual(
      assessExecutedRecovery(record, fx.trigger, obs, 120, readback),
      res,
    );
    assert.equal(record.dispatchedAtMs, 45);
    assert.equal(calls, 1);
    return res;
  };

  for (const kind of ["echo", "barge_in"]) {
    for (const withCount of [true, false]) {
      for (const source of ["silent", "dc", "valid"]) {
        for (const mode of ["early", "tie", "late", "reorder"]) {
          const r = await runExec(
            kind,
            (cap, trigger) => {
              const c = byDir(cap, "caller");
              const d = byDir(cap, "callee");
              const a = d[5];
              const b = c[5];
              for (const p of d.slice(4)) {
                p.attribution = {
                  callIdHash: trigger.callIdHash,
                  playbackIdHash: newId,
                  playbackGeneration: newGen,
                };
                p.payload =
                  p === a || source === "valid"
                    ? sineMuLawPayload(660)
                    : source === "dc"
                      ? new Uint8Array(160).fill(0x41)
                      : silence();
              }
              b.payload = sineMuLawPayload(900);
              b.speech = {
                speechCandidate: true,
                likelyEcho: false,
                echoChecked: true,
                referencePlaybackIdHash: newId,
                referencePlaybackGeneration: newGen,
              };
              if (mode === "early") a.arrivalMs = 99;
              if (mode === "late" || mode === "reorder") b.arrivalMs = 99;
              if (mode === "reorder") swapSeqTs(a, d[4]);
              sortPkts(cap.packets);
              if (mode === "tie") {
                const ix = cap.packets.indexOf(a);
                assert.equal(cap.packets[ix + 1], b);
                cap.packets.splice(ix, 2, b, a);
              }
            },
            withCount,
          );
          const pass = source === "valid" || mode === "early";
          const tag = `r10_exec:${kind}:${withCount}:${source}:${mode}`;
          if (pass) {
            assert.equal(r.ok, true, tag);
          } else {
            assert.equal(r.ok, false, tag);
            assert.equal(r.firstFailedStage, "recovery", tag);
            assert.equal(r.reason, "missing_recovery_proof", tag);
            assert.equal(r.recoveryMs, 80, tag);
            assert.equal(r.cleanup, "clean", tag);
          }
        }
      }
    }
  }
});

test("PR #4193 round-11 #1: assessExecutedRecovery rejects callee replay after same-ms non-target old playback in both orders", async () => {
  const byDir = (cap, dir) => cap.packets.filter((p) => p.direction === dir);
  const sortPkts = (packets) =>
    packets.sort(
      (a, b) =>
        a.arrivalMs - b.arrivalMs ||
        (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
    );
  const runExec = async (kind, mutateCap, withCount) => {
    const fx = buildConversationDispatchFixture(kind, 45);
    const ledger = freshLedger();
    let calls = 0;
    const record = executeFaultWithClock(
      ledger,
      runIdHash,
      fx.trigger,
      { [kind]: () => ++calls },
      () => 45,
    );
    await record.promise;
    const cap = fx.makeCapture({ faultEventMs: 60 });
    mutateCap(cap);
    const obs = fx.makeObserved(cap);
    if (kind === "echo") {
      delete obs.recovery.playbackIdHash;
      delete obs.recovery.playbackGeneration;
    }
    if (!withCount) {
      delete obs.recovery.receivedFrameCount;
    }
    const res = assessExecutedRecovery(record, fx.trigger, obs, 120, readback);
    assert.deepEqual(
      assessExecutedRecovery(record, fx.trigger, obs, 120, readback),
      res,
    );
    assert.equal(record.dispatchedAtMs, 45);
    assert.equal(calls, 1);
    return res;
  };

  for (const kind of ["echo", "barge_in"]) {
    for (const withCount of [true, false]) {
      for (const amp of [500, 10000]) {
        for (const dt of [-1, 0, 1]) {
          const orders =
            dt === 0 ? ["caller_first", "callee_first"] : ["default"];
          for (const order of orders) {
            for (const replay of [true, false]) {
              const r = await runExec(
                kind,
                (cap) => {
                  const c = byDir(cap, "caller");
                  const d = byDir(cap, "callee");
                  const b = c[2];
                  const a = d[2];
                  b.arrivalMs = 50;
                  b.payload = sineMuLawPayload(900, 0, 500);
                  b.speech = {
                    speechCandidate: false,
                    echoChecked: false,
                    likelyEcho: false,
                  };
                  a.arrivalMs = 50 + dt;
                  a.payload = sineMuLawPayload(900, 0, amp);
                  for (const p of d.slice(4)) {
                    p.payload = replay
                      ? b.payload.slice()
                      : sineMuLawPayload(660);
                  }
                  sortPkts(cap.packets);
                  if (dt === 0) {
                    const j = cap.packets.indexOf(a);
                    assert.equal(cap.packets[j + 1], b);
                    if (order === "caller_first") {
                      cap.packets.splice(j, 2, b, a);
                    }
                  }
                },
                withCount,
              );
              const pass = dt < 0 || !replay;
              const tag = `r11_exec:${kind}:${withCount}:${amp}:${dt}:${order}:${replay}`;
              if (pass) {
                assert.equal(r.ok, true, tag);
              } else {
                assert.equal(r.ok, false, tag);
                assert.equal(r.firstFailedStage, "recovery", tag);
                assert.equal(r.reason, "missing_recovery_proof", tag);
                assert.equal(r.recoveryMs, 80, tag);
                assert.equal(r.cleanup, "clean", tag);
              }
            }
          }
        }
      }
    }
  }
});
