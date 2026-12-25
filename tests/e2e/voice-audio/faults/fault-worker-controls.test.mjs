import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import nodeTest from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { inspect } from "node:util";
import { createCorrelationHasher } from "../evidence/validate.mjs";
import { createRunClock } from "../scenario/call-source.mjs";
import { createFaultBoundaries } from "./fault-boundaries.mjs";
import {
  cancelFault,
  createFaultExecutionLedger,
  executeFault,
} from "./fault-execution.mjs";
import { scheduleFaults } from "./fault-policy.mjs";
import { createOfflineFaultStore } from "./fault-reconciliation.mjs";
import { createWorkerFaultControls } from "./fault-worker-controls.mjs";

// The processes are real but short-lived Node children that stand in for the
// Worker. No Worker, API or PBX is started.

// A case that hangs fails by name.
const test = (name, run) => nodeTest(name, { timeout: 20_000 }, run);

const hashId = createCorrelationHasher(Buffer.alloc(32, 7));
const hex = (character) => character.repeat(64);
const SECRET = "very-secret-token";

const scope = {
  callIdHash: hex("a"),
  sessionIdHash: hex("b"),
  generation: 3,
  connectionIdHash: hex("c"),
  turnId: "utt_r09_02",
  playbackIdHash: hex("3"),
  providerTurnIdHash: hex("d"),
  apiTurnIdHash: hex("e"),
  itemIdHash: hex("1"),
  toolCallIdHash: hex("2"),
  taskRef: "task",
  operationRef: "operation",
  receiptId: "receipt",
  confirmationId: "confirmation",
  proposalVersion: 2,
  playbackGeneration: 7,
};

function schedule(atMs) {
  const tool = { ...scope, toolName: "respond_to_confirmation" };
  const [trigger] = scheduleFaults(
    {
      ...scope,
      seed: "worker-controls",
      startedAtMs: atMs,
      triggerTimeoutMs: 20,
      recoveryTimeoutMs: 60_000,
      cleanupTimeoutMs: 5000,
      faults: ["worker_restart"],
      handoff: null,
    },
    [
      {
        ...scope,
        eventId: "accepted",
        type: "operation_accepted",
        atMs,
        toolEvents: [
          { ...scope, type: "argument_delta", sequence: 1 },
          { ...tool, type: "arguments_complete", sequence: 2 },
          { ...tool, type: "tool_dispatched" },
          { ...tool, type: "tool_execution", statusCode: 201, outcome: "ok" },
          { ...tool, type: "tool_result_sent", sequence: 3 },
        ],
      },
    ],
    atMs,
  );
  assert.equal(trigger.status, "triggered");
  return trigger;
}

const isAlive = ({ pid }) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

// Each ends by itself, so that a failed case leaves nothing for long.
const BEHAVIOUR = {
  ready: "process.send('ready')",
  // Ends when the test says so, some time after SIGTERM.
  slow: "process.on('SIGTERM', () => process.send('stopping')); process.on('message', () => process.exit()); process.send('ready')",
  stubborn: "process.on('SIGTERM', () => {}); process.send('ready')",
  silent: "process.send('started')",
  crashing: "process.exit(3)",
};

/** Children of one case. All are killed when it ends, whatever happened. */
function nursery(t) {
  const children = [];
  t.after(() => children.forEach((child) => child.kill("SIGKILL")));
  return {
    children,
    bear(behaviour, command = process.execPath) {
      const script = `setTimeout(process.exit, 20_000); ${BEHAVIOUR[behaviour]}`;
      const child = spawn(command, ["-e", script], {
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      child.messages = [];
      child.on("message", (message) => child.messages.push(message));
      children.push(child);
      return child;
    },
  };
}

async function said(child, word, signal) {
  while (!child.messages.includes(word))
    await once(child, "message", { signal });
  return true;
}

/** The clock of a run, which a test can move past a deadline. */
function jumpingClock() {
  const real = createRunClock();
  const timers = new Set();
  const clock = {
    aheadMs: 0,
    now: () => real.now() + clock.aheadMs,
    at(deadlineMs, wake) {
      const timer = { deadlineMs };
      timer.fire = () => {
        if (timers.delete(timer)) wake();
      };
      timer.disarm = real.at(deadlineMs - clock.aheadMs, timer.fire);
      timers.add(timer);
      return () => {
        timers.delete(timer);
        timer.disarm();
      };
    },
    jumpTo(ms) {
      clock.aheadMs += Math.max(0, ms - clock.now());
      for (const timer of [...timers])
        if (timer.deadlineMs <= clock.now()) {
          timer.disarm();
          timer.fire();
        }
    },
    armed: () => timers.size,
  };
  return clock;
}

async function rig(t, options = {}) {
  const { old = "ready", next = "ready" } = options;
  const { bear, children } = nursery(t);
  const clock = jumpingClock();
  const first = bear(old);
  await said(first, "ready", AbortSignal.timeout(20_000));
  const starts = [];
  const checked = [];
  const workers = createWorkerFaultControls({
    clock,
    hashId,
    worker: first,
    startWorker: () => {
      starts.push({ atMs: clock.now(), oldAlive: isAlive(first) });
      return bear(next);
    },
    workerReady: (child, { signal }) => {
      checked.push({ child, signal });
      return said(child, "ready", signal);
    },
    stopTimeoutMs: 80_000,
    ...options.controls?.({ bear, starts, children, clock }),
  });

  const idle = () => assert.fail("only worker_restart runs here");
  const playback = {
    media: { transcoded_sha256: hex("7") },
    play: idle,
    started: idle,
  };
  const impairment = { apply: idle, affected: idle, remove: idle };
  const calls = [];
  const signals = [];
  const watched = Object.fromEntries(
    Object.entries(workers.worker_restart).map(([name, control]) => [
      name,
      (trigger, context) => {
        calls.push(name);
        signals.push(context.signal);
        return control(trigger, context);
      },
    ]),
  );
  const named =
    options.connected ??
    ((workerIdHash) => ({
      ...scope,
      workerIdHash,
    }));
  const boundaries = createFaultBoundaries({
    clock,
    controls: {
      connection: () => named(workers.current().workerIdHash),
      hangup: { hangup: idle, ended: idle },
      barge_in: playback,
      echo: playback,
      rtp_loss: impairment,
      rtp_jitter: impairment,
      rtp_reorder: impairment,
      provider_disconnect: { close: idle, closed: idle },
      api_timeout: { hold: idle, expired: idle },
      worker_restart: watched,
    },
  });
  const ledger = createFaultExecutionLedger(createOfflineFaultStore(clock.now));
  const run = {
    bear,
    calls,
    checked,
    children,
    clock,
    first,
    ledger,
    signals,
    starts,
    workers,
  };
  run.passDeadline = () => clock.jumpTo(run.trigger.recoveryDeadlineMs);
  let runs = 0;
  run.inject = () => {
    run.runId = `run-${runs++}`;
    run.trigger = schedule(clock.now());
    return executeFault(ledger, run.runId, run.trigger, boundaries, clock.now);
  };
  return run;
}

const hashOf = ({ pid }) => hashId("worker", String(pid));
const alive = ({ children }) => children.filter(isAlive);
function assertNothingLeft({ clock, signals, checked }) {
  assert.equal(clock.armed(), 0, "no timer is left armed");
  assert.ok(signals.every(({ aborted }) => aborted));
  assert.ok(
    checked.every(({ signal }) => signal.aborted),
    "no readiness check goes on",
  );
}
async function assertUnknown(run, record) {
  await record.promise;
  assert.equal(record.status, "unknown");
  assert.equal(record.error.message, "worker_restart_unconfirmed");
  assert.equal(record.outcome, null);
  assert.deepEqual(alive(run), [], "no child is left running");
  assertNothingLeft(run);
}
async function until(what, holds) {
  const deadline = performance.now() + 20_000;
  while (!holds()) {
    assert.ok(performance.now() < deadline, `timed out: ${what}`);
    await delay(2);
  }
}

test("the old Worker ends, then a new one starts and becomes ready", async (t) => {
  const run = await rig(t, { old: "slow" });
  const { first } = run;
  assert.deepEqual(run.workers.current(), {
    child: first,
    workerIdHash: hashOf(first),
  });
  let endedAtMs;
  first.prependOnceListener("exit", () => (endedAtMs = run.clock.now()));
  const record = run.inject();
  await said(first, "stopping");
  await delay(60);
  assert.equal(isAlive(first), true);
  assert.equal(record.status, "pending", "asking is not an exit");
  assert.deepEqual(run.starts, []);
  first.send("end");

  await record.promise;
  assert.equal(record.status, "succeeded");
  assert.equal(record.cleanup, "clean");
  const [, second] = run.children;
  assert.deepEqual(record.outcome, {
    status: "succeeded",
    kind: "worker_restart",
    atMs: record.outcome.atMs,
    stoppedWorkerIdHash: hashOf(first),
    readyAtMs: record.outcome.readyAtMs,
    readyWorkerIdHash: hashOf(second),
  });
  assert.equal(first.exitCode, 0, "it ended by itself, on SIGTERM");
  assert.ok(record.outcome.atMs >= endedAtMs);
  assert.equal(run.starts.length, 1);
  assert.equal(run.starts[0].oldAlive, false);
  assert.ok(run.starts[0].atMs >= record.outcome.atMs);
  assert.ok(record.outcome.readyAtMs >= run.starts[0].atMs);
  // Ending the injection does not end the Worker that the call goes on with.
  await delay(50);
  assert.deepEqual(alive(run), [second]);
  assert.deepEqual(run.workers.current(), {
    child: second,
    workerIdHash: hashOf(second),
  });
  assertNothingLeft(run);

  // The next restart finds the new Worker.
  const again = run.inject();
  await again.promise;
  assert.equal(again.status, "succeeded");
  assert.equal(again.outcome.stoppedWorkerIdHash, hashOf(second));
  assert.deepEqual(alive(run), [run.children[2]]);
});

test("a running process is not a ready Worker", async (t) => {
  const answer = Promise.withResolvers();
  const run = await rig(t, {
    next: "silent",
    controls: () => ({ workerReady: () => answer.promise }),
  });
  const record = run.inject();
  await until("a new process runs", () =>
    run.children[1]?.messages.includes("started"),
  );
  await delay(60);
  assert.equal(record.status, "pending");
  answer.resolve(true);
  await record.promise;
  assert.equal(record.status, "succeeded");
  assertNothingLeft(run);
});

test("another Worker than the one named is left alone", async (t) => {
  const run = await rig(t, {
    connected: () => ({ ...scope, workerIdHash: hex("5") }),
  });
  const record = run.inject();
  await record.promise;
  assert.equal(record.status, "cancelled");
  assert.equal(record.cleanup, "clean");
  assert.equal(record.reason, "not_executed");
  await delay(50);
  assert.deepEqual(alive(run), [run.first]);
  assert.deepEqual(run.starts, []);
  assertNothingLeft(run);
});

test("a Worker that ended before was not stopped by the fault", async (t) => {
  const run = await rig(t);
  run.first.kill("SIGKILL");
  await once(run.first, "exit");
  const record = run.inject();
  await record.promise;
  assert.equal(record.status, "cancelled");
  assert.deepEqual(run.starts, []);
  assertNothingLeft(run);
});

test("two restarts at once: the second changes nothing", async (t) => {
  const run = await rig(t, { old: "slow" });
  const record = run.inject();
  await said(run.first, "stopping");
  const second = run.inject();
  await second.promise;
  assert.equal(second.status, "cancelled");
  run.first.send("end");
  await record.promise;
  assert.equal(record.status, "succeeded");
  assert.equal(run.starts.length, 1);
  assert.deepEqual(alive(run), [run.children[1]]);
  assertNothingLeft(run);
});

test("a Worker that does not stop in time is killed, and that is no success", async (t) => {
  const run = await rig(t, {
    old: "stubborn",
    controls: () => ({ stopTimeoutMs: 30_000 }),
  });
  const record = run.inject();
  await until("the Worker was told to stop", () => run.calls.includes("stop"));
  await delay(60);
  assert.equal(isAlive(run.first), true);
  run.clock.jumpTo(run.clock.now() + 30_000);
  await assertUnknown(run, record);
  assert.ok(record.settledAtMs < run.trigger.recoveryDeadlineMs);
  assert.equal(run.first.signalCode, "SIGKILL");
  assert.deepEqual(run.starts, []);
  assert.deepEqual(run.calls, ["exited", "stop"]);
});

test("the recovery deadline kills a Worker that is still stopping", async (t) => {
  const run = await rig(t, { old: "stubborn" });
  const record = run.inject();
  await until("the Worker was told to stop", () => run.calls.includes("stop"));
  run.passDeadline();
  await record.promise;
  assert.equal(record.status, "unknown");
  await until("the Worker is gone", () => !isAlive(run.first));
  assert.deepEqual(run.starts, []);
  assertNothingLeft(run);
});

const FAILED_STARTS = {
  "cannot be launched": () => ({
    startWorker: () => {
      throw new Error(`launch failed ${SECRET}`);
    },
  }),
  "has no executable": ({ bear }) => ({
    startWorker: () => bear("ready", "/nonexistent/worker"),
  }),
  "is not a process": () => ({ startWorker: () => undefined }),
  "ends during startup": ({ bear }) => ({
    startWorker: () => bear("crashing"),
  }),
  "ends although the check passes": ({ bear }) => ({
    startWorker: () => bear("crashing"),
    workerReady: async (child) => {
      await once(child, "exit");
      return true;
    },
  }),
  "is refused by the check": () => ({ workerReady: async () => false }),
  "gets no clear answer from the check": () => ({ workerReady: () => "yes" }),
  "makes the check fail": () => ({
    workerReady: async () => {
      throw new Error(`check failed ${SECRET}`);
    },
  }),
  "makes the check throw": () => ({
    workerReady: () => {
      throw new Error(`check failed ${SECRET}`);
    },
  }),
};
for (const [name, controls] of Object.entries(FAILED_STARTS))
  test(`a new Worker that ${name} is no success and does not stay`, async (t) => {
    const run = await rig(t, { controls });
    const record = run.inject();
    await assertUnknown(run, record);
    assert.equal(run.first.signalCode, "SIGTERM");
    assert.ok(record.settledAtMs < run.trigger.recoveryDeadlineMs);
  });

test("a new Worker that is never ready is killed at the recovery deadline", async (t) => {
  const run = await rig(t, { next: "silent" });
  const record = run.inject();
  await until("a new process runs", () =>
    run.children[1]?.messages.includes("started"),
  );
  assert.equal(record.status, "pending");
  run.passDeadline();
  await record.promise;
  assert.equal(record.status, "unknown");
  await until("no child is left", () => alive(run).length === 0);
  assertNothingLeft(run);
});

test("a Worker that is ready too late is no success and does not stay", async (t) => {
  // The clock passes the recovery deadline, but no timer has fired yet.
  const run = await rig(t, {
    controls: ({ clock }) => ({
      workerReady: async () => {
        clock.aheadMs = 60_000;
        return true;
      },
    }),
  });
  await assertUnknown(run, run.inject());
});

test("a new process under the old identity is no restart", async (t) => {
  const run = await rig(t, {
    controls: () => ({ hashId: () => hex("5") }),
  });
  await assertUnknown(run, run.inject());
});

test("a fault cancelled before its dispatch leaves the Worker running", async (t) => {
  const run = await rig(t);
  const record = run.inject();
  cancelFault(run.ledger, run.runId, run.trigger, run.clock.now(), "stopped");
  await record.promise;
  assert.equal(record.status, "cancelled");
  assert.deepEqual(run.calls, []);
  assert.deepEqual(alive(run), [run.first]);
});

test("nothing starts beside a running Worker, or stops or starts after the injection ended", async (t) => {
  const run = await rig(t);
  const { start, stop } = run.workers.worker_restart;
  const ending = new AbortController();
  const trigger = schedule(run.clock.now());
  const context = {
    claimId: "claim",
    signal: ending.signal,
    workerIdHash: hashOf(run.first),
  };
  await assert.rejects(start(trigger, context), /old_worker_running/u);
  ending.abort();
  await assert.rejects(stop(trigger, context), {
    name: "FaultExecutionCancelled",
  });
  await delay(50);
  assert.deepEqual(alive(run), [run.first]);
  run.first.kill("SIGKILL");
  await once(run.first, "exit");
  await assert.rejects(start(trigger, context), /injection_ended/u);
  assert.deepEqual(run.starts, []);
});

test("the observers stop when the injection ends", async (t) => {
  const run = await rig(t);
  const { exited, ready } = run.workers.worker_restart;
  const ending = new AbortController();
  const context = { claimId: "claim", signal: ending.signal };
  const observe = () => [exited(null, context), ready(null, context)];
  const waiting = observe();
  ending.abort();
  for (const observed of [...waiting, ...observe()])
    await assert.rejects(observed, /injection_ended/u);
});

test("secrets and process numbers stay out of every result", async (t) => {
  const run = await rig(t, { controls: FAILED_STARTS["cannot be launched"] });
  const record = run.inject();
  await record.promise;
  const { start } = run.workers.worker_restart;
  const signal = new AbortController().signal;
  const failure = await start(run.trigger, { signal }).catch((error) => error);
  assert.equal(failure.message, "worker_start_failed");
  const text = inspect([record, record.error, failure], { depth: 12 });
  assert.equal(text.includes(SECRET), false);
  assert.equal(text.includes(String(run.first.pid)), false);
});

test("a missing option is refused by name, and creating the controls starts nothing", async (t) => {
  const { bear } = nursery(t);
  const worker = bear("ready");
  await said(worker, "ready", AbortSignal.timeout(20_000));
  const idle = () => assert.fail("started by itself");
  const options = {
    clock: createRunClock(),
    hashId,
    worker,
    startWorker: idle,
    workerReady: idle,
    stopTimeoutMs: 100,
  };
  const { worker_restart } = createWorkerFaultControls(options);
  assert.deepEqual(Object.keys(worker_restart).sort(), [
    "exited",
    "ready",
    "start",
    "stop",
  ]);
  assert.equal(isAlive(worker), true);
  const refused = (changes, name) =>
    assert.throws(() => createWorkerFaultControls({ ...options, ...changes }), {
      name: "TypeError",
      message: `invalid_worker_control_option:${name}`,
    });
  refused({ clock: { now: () => 0 } }, "clock.at");
  refused({ clock: { at: () => {} } }, "clock.now");
  for (const name of ["hashId", "startWorker", "workerReady"])
    refused({ [name]: undefined }, name);
  for (const value of [undefined, {}, { pid: "1" }])
    refused({ worker: value }, "worker");
  for (const value of [undefined, 0, -1, 1.5, Infinity, "100"])
    refused({ stopTimeoutMs: value }, "stopTimeoutMs");
  assert.throws(() => createWorkerFaultControls(), TypeError);
});
