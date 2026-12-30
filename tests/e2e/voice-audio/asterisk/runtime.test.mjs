import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { digestBytes } from "../evidence/format.mjs";
import { PINS } from "./readiness.mjs";
import {
  cancelRuntime,
  inspectRuntime,
  startRuntime,
  stopRuntime,
} from "./runtime.mjs";

// Limits for every case here that expects a normal stop or cancel. runtime.mjs
// times a stop with the real clock, so a limit of a few tens of milliseconds
// fails at random on a loaded machine. The fake processes exit as soon as they
// are signalled, so these long limits are never waited out. A case that checks a
// deadline keeps its own short limit.
const STOP_GRACE_MS = 5_000;
const STOP_TIMEOUT_MS = 10_000;
// How long a call that must not hang may take.
const HANG_LIMIT_MS = 5_000;

// Clears its own timer, so a settled call leaves no timer for a later case to count.
async function settlesWithinLimit(promise) {
  let timer;
  const hung = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ settled: false }), HANG_LIMIT_MS);
  });
  try {
    return await Promise.race([
      promise.then((result) => ({ settled: true, result })),
      hung,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function h(label) {
  return digestBytes(Buffer.from(label));
}
const sha = (label) => h(label).slice(0, 40);

let seq = 0;
// A fresh, never-before-used namespace hash per test, since this module
// treats a namespace hash as a permanent single-use identity — reusing one
// across tests would collide with a previous test's registry entry.
function freshNamespace() {
  seq += 1;
  return h(`ns-${seq}-${Math.random()}`);
}

function isolation(runNamespaceHash, overrides = {}) {
  return {
    environment: "isolated_hosted",
    runNamespaceHash,
    candidateSha: sha(`candidate-${runNamespaceHash}`),
    ...overrides,
  };
}

function build(runNamespaceHash, overrides = {}) {
  return {
    runNamespaceHash,
    sourceCommit: PINS.sourceCommit,
    asteriskVersion: PINS.asteriskVersion,
    pjprojectVersion: PINS.pjprojectVersion,
    srtpVersion: PINS.srtpVersion,
    requiredTimingModule: PINS.requiredTimingModule,
    preflightExitCode: 0,
    ...overrides,
  };
}

function preStart(runNamespaceHash, overrides = {}) {
  return {
    runNamespaceHash,
    coreVersion: PINS.asteriskVersion,
    moduleShow: [...PINS.requiredModules],
    timingTest: {
      module: PINS.requiredTimingModule,
      timeoutMs: 5000,
      waitedMs: 10,
      timedOut: false,
      completedAtMs: 5,
      result: "success",
    },
    pjsip: {
      transport: "spike-transport",
      transportBound: true,
      endpoint: "spike-endpoint",
      endpointLoaded: true,
    },
    dialplan: {
      context: "sip-ua-spike",
      extension: "media-spike",
      loaded: true,
    },
    ...overrides,
  };
}

// A minimal injected process double. `kill()` never actually terminates
// anything (there is nothing real to terminate); it only records calls and,
// depending on the test, schedules a simulated "exit" on a later microtask.
// This is the only kind of "process" this test file — or this module, in
// this worktree — ever creates. `pid` is a unique counter by default (a
// stable identity, as runtime.mjs's handle-authorization contract requires —
// see the F1 fix); a test may still override it to model a driver that hands
// back a *different* wrapper object aliasing an already-claimed identity.
let nextPid = 1;
class FakeProcess extends EventEmitter {
  constructor({ exitOn = ["SIGTERM"], pid } = {}) {
    super();
    this.calls = [];
    this.exitOn = exitOn;
    this.pid = pid ?? nextPid++;
  }

  kill(signal) {
    this.calls.push(signal);
    if (this.exitOn.includes(signal)) {
      setImmediate(() => this.emit("exit", null, signal));
    }
  }
}

// A virtual clock: `now()` is a counter advanced only by `sleep()`'s own
// argument, and `sleep()` resolves on the next tick regardless of `ms`. This
// makes every bounded-wait timeout/waitedMs assertion exact and immediate,
// instead of racing real wall-clock delays. runtime.mjs never races this
// clock's own `sleep()` against another differently-sized `sleep()` call (it
// only ever uses one at a time, sequentially, for its poll cadence); the one
// case that needs a true deadline backstop against a `probePreStart` that
// never settles at all uses a real timer internal to runtime.mjs, never this
// fake clock, so this simple call-time model never has to arbitrate between
// two races of different nominal duration.
function virtualClock() {
  let t = 0;
  return {
    now: () => t,
    sleep: (ms) =>
      new Promise((resolve) => {
        t += ms;
        setImmediate(resolve);
      }),
  };
}

// Binds `environment`/`runNamespaceHash`/`candidateSha` onto a legitimate
// process double from the `authorizedIdentity` snapshot `driver.spawn()`
// itself receives as its own argument (see `startRuntime`'s call site) — see
// the round-11 F1 fix: `foreignAtSpawn` is now fail-closed, and refuses to
// adopt any object handle that does not explicitly self-report all three
// fields matching this round's own authorized target, so every legitimate
// double in this file must bind them itself rather than relying on an
// absent self-report to pass by default, as a prior round's `foreignAtSpawn`
// let it do.
function adoptable(process) {
  return (authorizedIdentity) => {
    if (process !== null && typeof process === "object") {
      Object.assign(process, authorizedIdentity);
    }
    return process;
  };
}

function driverFor(process, overrides = {}) {
  const clock = virtualClock();
  return {
    spawn: adoptable(process),
    probePreStart: () => undefined,
    now: clock.now,
    sleep: clock.sleep,
    pollIntervalMs: 5,
    stopGraceMs: STOP_GRACE_MS,
    ...overrides,
  };
}

// --- startRuntime: the controlled happy path ------------------------------

test("startRuntime reaches ready once the bounded pre-start wait observes a passing probe", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  let probes = 0;
  const driver = driverFor(process_, {
    probePreStart: () => {
      probes += 1;
      return probes >= 3 ? preStart(ns) : undefined;
    },
  });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, "ready");
  assert.equal(result.build.status, "pass");
  assert.equal(result.preStart.status, "pass");
  assert.equal(probes, 3);
  assert.deepEqual(inspectRuntime(ns), {
    status: "ready",
    candidateSha: isolation(ns).candidateSha,
  });
});

test("startRuntime never spawns a process when build evidence is rejected", async () => {
  const ns = freshNamespace();
  let spawnCalls = 0;
  const driver = driverFor(null, { spawn: () => (spawnCalls += 1) });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns, { asteriskVersion: "22.11.0" }),
    driver,
    readyTimeoutMs: 1000,
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "build_rejected");
  assert.equal(result.build.status, "fail");
  assert.ok(result.build.reasons.some((r) => r.includes("asteriskVersion")));
  assert.equal(spawnCalls, 0);
});

test("startRuntime rejects build evidence recorded under a different run without spawning", async () => {
  const ns = freshNamespace();
  const other = freshNamespace();
  let spawnCalls = 0;
  const driver = driverFor(null, { spawn: () => (spawnCalls += 1) });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(other),
    driver,
    readyTimeoutMs: 1000,
  });
  assert.equal(result.reason, "build_rejected");
  assert.ok(result.build.reasons.some((r) => r.includes("runNamespaceHash")));
  assert.equal(spawnCalls, 0);
});

test("startRuntime treats missing build evidence as a rejection, not a thrown error", async () => {
  const ns = freshNamespace();
  const driver = driverFor(null);
  const request = {
    isolation: isolation(ns),
    driver,
    readyTimeoutMs: 1000,
  };
  const result = await startRuntime(request);
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "build_rejected");
  assert.equal(result.build.status, "missing_evidence");
});

// --- startRuntime: authorization and request shape ------------------------

test("startRuntime refuses any environment other than isolated_hosted, without spawning", async () => {
  const ns = freshNamespace();
  let spawnCalls = 0;
  const driver = driverFor(null, { spawn: () => (spawnCalls += 1) });
  await assert.rejects(
    () =>
      startRuntime({
        isolation: isolation(ns, { environment: "production" }),
        build: build(ns),
        driver,
        readyTimeoutMs: 1000,
      }),
    (error) =>
      error.name === "EvidenceError" && error.code === "unexpected_value",
  );
  assert.equal(spawnCalls, 0);
  assert.equal(inspectRuntime(ns), undefined);
});

test("startRuntime rejects a malformed driver before touching the registry", async () => {
  const ns = freshNamespace();
  await assert.rejects(
    () =>
      startRuntime({
        isolation: isolation(ns),
        build: build(ns),
        driver: { probePreStart: () => undefined }, // missing spawn
        readyTimeoutMs: 1000,
      }),
    (error) => error.name === "EvidenceError",
  );
  assert.equal(inspectRuntime(ns), undefined);
});

test("startRuntime rejects an invalid runNamespaceHash", async () => {
  await assert.rejects(
    () =>
      startRuntime({
        isolation: isolation("not-a-hash"),
        build: build("not-a-hash"),
        driver: driverFor(null),
        readyTimeoutMs: 1000,
      }),
    (error) => error.name === "EvidenceError",
  );
});

// --- startRuntime: single-use namespace ------------------------------------

test("startRuntime refuses a second start under a namespace that already reached ready", async () => {
  const ns = freshNamespace();
  let spawnCalls = 0;
  const driver = driverFor(new FakeProcess(), {
    probePreStart: () => preStart(ns),
    spawn: (identity) => {
      spawnCalls += 1;
      return Object.assign(new FakeProcess(), identity);
    },
  });
  const first = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(first.status, "ready");
  const second = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
  });
  assert.equal(second.ok, false);
  assert.equal(second.reason, "namespace_already_used");
  assert.equal(spawnCalls, 1);
  await stopRuntime(ns);
});

test("startRuntime refuses a second start under a namespace whose first attempt only failed", async () => {
  const ns = freshNamespace();
  let spawnCalls = 0;
  const driver = driverFor(null, { spawn: () => (spawnCalls += 1) });
  const first = await startRuntime({
    isolation: isolation(ns),
    build: build(ns, { preflightExitCode: 1 }),
    driver,
    readyTimeoutMs: 1000,
  });
  assert.equal(first.reason, "build_rejected");
  const second = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
  });
  assert.equal(second.reason, "namespace_already_used");
  assert.equal(spawnCalls, 0);
});

// --- startRuntime: ready timeout --------------------------------------------

test("startRuntime bounds the pre-start wait and releases the process exactly once on timeout", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const driver = driverFor(process_, { probePreStart: () => undefined });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 37,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "ready_timeout");
  assert.ok(result.waitedMs <= 37, "waitedMs must never exceed the timeout");
  assert.equal(result.timeoutMs, 37);
  assert.deepEqual(process_.calls, ["SIGTERM"]);
  assert.equal(inspectRuntime(ns).status, "failed");
});

test("startRuntime rejects pre-start evidence that fails checkPreStart's own judgment, and releases the process", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const badModules = PINS.requiredModules.filter((m) => m !== "res_pjsip.so");
  const driver = driverFor(process_, {
    probePreStart: () => preStart(ns, { moduleShow: badModules }),
  });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "pre_start_rejected");
  assert.equal(result.preStart.status, "fail");
  assert.ok(result.preStart.reasons.some((r) => r.includes("module set")));
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

test("startRuntime rejects pre-start evidence recorded under a different run", async () => {
  const ns = freshNamespace();
  const other = freshNamespace();
  const process_ = new FakeProcess();
  const driver = driverFor(process_, { probePreStart: () => preStart(other) });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(result.reason, "pre_start_rejected");
  assert.ok(
    result.preStart.reasons.some((r) => r.includes("runNamespaceHash")),
  );
});

// --- startRuntime: partial failure while waiting ----------------------------

test("startRuntime treats an unexpected process exit while waiting for ready as a partial failure", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const driver = driverFor(process_, { probePreStart: () => undefined });
  const startPromise = startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 5000,
  });
  process_.emit("exit", 1, null);
  const result = await startPromise;
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "process_exited_before_ready");
  assert.deepEqual(result.detail, { code: 1, signal: null });
});

test("startRuntime treats a process error while waiting for ready as a partial failure", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const driver = driverFor(process_, { probePreStart: () => undefined });
  const startPromise = startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 5000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  process_.emit("error", new Error("boom"));
  const result = await startPromise;
  assert.equal(result.reason, "process_exited_before_ready");
  assert.equal(result.detail.error, "boom");
});

test("startRuntime treats a spawn failure as a partial failure with nothing left to release", async () => {
  const ns = freshNamespace();
  const driver = driverFor(null, {
    spawn: () => {
      throw new Error("isolated hosted environment unavailable");
    },
  });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "spawn_failed");
  const duplicate = await stopRuntime(ns);
  assert.equal(duplicate, result);
});

// --- cancelRuntime -----------------------------------------------------------

test("cancelRuntime stops an in-flight start before it becomes ready, releasing the process exactly once", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const driver = driverFor(process_, { probePreStart: () => undefined });
  const startPromise = startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 5000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  await new Promise((resolve) => setImmediate(resolve));
  const cancelled = await cancelRuntime(ns);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.ok, false);
  const started = await startPromise;
  assert.equal(started.status, "cancelled");
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

test("cancelRuntime on a namespace that never reached starting is a clean rejection", async () => {
  const result = await cancelRuntime(freshNamespace());
  assert.equal(result.ok, false);
  assert.equal(result.reason, "unknown_namespace");
});

test("cancelRuntime after ready is a no-op that leaves the process running", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const driver = driverFor(process_, { probePreStart: () => preStart(ns) });
  const started = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(started.status, "ready");
  const cancelled = await cancelRuntime(ns);
  assert.equal(cancelled.status, "ready");
  assert.deepEqual(process_.calls, []);
  await stopRuntime(ns);
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

test("a cancellation that lands immediately after a passing probe still wins over readiness", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  let pendingCancel;
  const driver = driverFor(process_, {
    probePreStart: () => {
      // Simulate cancelRuntime() racing in on another tick right as this
      // probe is about to report success, before startRuntime's own
      // continuation has had a chance to record "ready".
      pendingCancel = cancelRuntime(ns);
      return preStart(ns);
    },
  });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(result.status, "cancelled");
  await pendingCancel;
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

// --- stopRuntime ---------------------------------------------------------

test("stopRuntime releases a ready runtime's process exactly once across duplicate calls", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const driver = driverFor(process_, { probePreStart: () => preStart(ns) });
  await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  const first = await stopRuntime(ns);
  assert.equal(first.status, "stopped");
  assert.deepEqual(process_.calls, ["SIGTERM"]);
  const second = await stopRuntime(ns);
  assert.equal(second, first);
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

test("stopRuntime escalates to SIGKILL and waits for exit when the process delays shutdown", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess({ exitOn: ["SIGKILL"] });
  const driver = driverFor(process_, {
    probePreStart: () => preStart(ns),
    stopGraceMs: 10,
  });
  await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  const result = await stopRuntime(ns);
  assert.equal(result.status, "stopped");
  assert.deepEqual(process_.calls, ["SIGTERM", "SIGKILL"]);
});

test("stopRuntime refuses a namespace that is still starting", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const driver = driverFor(process_, { probePreStart: () => undefined });
  const startPromise = startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 5000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  const premature = await stopRuntime(ns);
  assert.equal(premature.ok, false);
  assert.equal(premature.reason, "not_ready");
  assert.deepEqual(process_.calls, []);
  await cancelRuntime(ns);
  await startPromise;
});

test("stopRuntime on an unknown namespace is a clean rejection", async () => {
  const result = await stopRuntime(freshNamespace());
  assert.equal(result.ok, false);
  assert.equal(result.reason, "unknown_namespace");
});

// --- cross-namespace isolation ---------------------------------------------

test("stopping and cancelling one namespace never touches another namespace's process", async () => {
  const nsA = freshNamespace();
  const nsB = freshNamespace();
  const processA = new FakeProcess();
  const processB = new FakeProcess();
  const driverA = driverFor(processA, { probePreStart: () => preStart(nsA) });
  const driverB = driverFor(processB, { probePreStart: () => preStart(nsB) });

  const [resultA, resultB] = await Promise.all([
    startRuntime({
      isolation: isolation(nsA),
      build: build(nsA),
      driver: driverA,
      readyTimeoutMs: 1000,
      stopTimeoutMs: STOP_TIMEOUT_MS,
    }),
    startRuntime({
      isolation: isolation(nsB),
      build: build(nsB),
      driver: driverB,
      readyTimeoutMs: 1000,
      stopTimeoutMs: STOP_TIMEOUT_MS,
    }),
  ]);
  assert.equal(resultA.status, "ready");
  assert.equal(resultB.status, "ready");

  const unrelated = await stopRuntime(freshNamespace());
  assert.equal(unrelated.reason, "unknown_namespace");
  assert.deepEqual(processA.calls, []);
  assert.deepEqual(processB.calls, []);

  const stoppedA = await stopRuntime(nsA);
  assert.equal(stoppedA.status, "stopped");
  assert.deepEqual(processA.calls, ["SIGTERM"]);
  // nsB must be completely unaffected by nsA's stop.
  assert.deepEqual(processB.calls, []);
  assert.equal(inspectRuntime(nsB).status, "ready");

  await stopRuntime(nsB);
});

// --- handle authorization: a reused/foreign-round process handle -----------

test("startRuntime rejects a process handle already claimed under another namespace, without signalling it", async () => {
  const nsA = freshNamespace();
  const nsB = freshNamespace();
  const sharedProcess = new FakeProcess();
  const driverA = driverFor(sharedProcess, {
    probePreStart: () => preStart(nsA),
  });
  const resultA = await startRuntime({
    isolation: isolation(nsA),
    build: build(nsA),
    driver: driverA,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(resultA.status, "ready");

  // nsB's own driver legitimately builds and spawns, but the double hands
  // back nsA's already-claimed handle — the bug this guards against.
  const driverB = driverFor(sharedProcess, {
    probePreStart: () => preStart(nsB),
  });
  const resultB = await startRuntime({
    isolation: isolation(nsB),
    build: build(nsB),
    driver: driverB,
    readyTimeoutMs: 1000,
  });
  assert.equal(resultB.ok, false);
  assert.equal(resultB.reason, "process_handle_reused");
  assert.deepEqual(
    sharedProcess.calls,
    [],
    "nsB must never signal nsA's process",
  );

  const stoppedB = await stopRuntime(nsB);
  assert.equal(stoppedB, resultB);
  assert.deepEqual(sharedProcess.calls, []);

  // nsA is completely unaffected and still independently stoppable.
  assert.equal(inspectRuntime(nsA).status, "ready");
  const stoppedA = await stopRuntime(nsA);
  assert.equal(stoppedA.status, "stopped");
  assert.deepEqual(sharedProcess.calls, ["SIGTERM"]);
});

// --- bounded exit/stop: no signal after exit, no unbounded stop ------------

test("stopRuntime sends no signal when the process already exited naturally before being stopped", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const driver = driverFor(process_, { probePreStart: () => preStart(ns) });
  await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
  });
  // The process dies on its own while ready, before anyone asks it to stop.
  process_.emit("exit", 0, null);
  const result = await stopRuntime(ns);
  assert.equal(result.status, "stopped");
  assert.deepEqual(
    process_.calls,
    [],
    "an already-dead process is never signalled",
  );
});

test("stopRuntime reports a bounded stop_timeout instead of hanging when the process never confirms exit", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess({ exitOn: [] });
  const driver = driverFor(process_, {
    probePreStart: () => preStart(ns),
    stopGraceMs: 5,
  });
  await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: 20,
  });
  const result = await stopRuntime(ns);
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "stop_timeout");
  assert.deepEqual(process_.calls, ["SIGTERM", "SIGKILL"]);
});

// --- readiness race: deadline, cancellation and exit must interrupt waits --

test("startRuntime's ready wait is bounded even when probePreStart's returned promise never resolves", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const driver = driverFor(process_, {
    probePreStart: () => new Promise(() => {}),
  });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 15,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "ready_timeout");
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

test("cancelRuntime interrupts a startRuntime whose probePreStart never resolves", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const driver = driverFor(process_, {
    probePreStart: () => new Promise(() => {}),
  });
  const startPromise = startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 5000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  await new Promise((resolve) => setImmediate(resolve));
  const cancelled = await cancelRuntime(ns);
  assert.equal(cancelled.status, "cancelled");
  const started = await startPromise;
  assert.equal(started.status, "cancelled");
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

test("a probe that resolves only after the deadline has already passed is a timeout, not a late success", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const clock = virtualClock();
  let probeCalls = 0;
  const driver = {
    spawn: adoptable(process_),
    probePreStart: () => {
      probeCalls += 1;
      // The first call alone takes longer than the whole deadline to settle.
      return probeCalls === 1
        ? clock.sleep(50).then(() => preStart(ns))
        : undefined;
    },
    now: clock.now,
    sleep: clock.sleep,
    pollIntervalMs: 5,
    stopGraceMs: STOP_GRACE_MS,
  };
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 15,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "ready_timeout");
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

test("a probe that observes an exit before returning a legitimate pre-start value still resolves to a failure", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const driver = driverFor(process_, {
    probePreStart: () => {
      process_.emit("exit", 0, null);
      return preStart(ns);
    },
  });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "process_exited_before_ready");
});

// --- initialization exceptions: a throwing/rejecting probe never hangs -----

test("startRuntime treats a probePreStart that throws synchronously as a bounded failure, not an unhandled throw", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const driver = driverFor(process_, {
    probePreStart: () => {
      throw new Error("probe blew up");
    },
  });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "pre_start_probe_error");
  assert.equal(result.detail, "probe blew up");
  assert.deepEqual(process_.calls, ["SIGTERM"]);
  assert.equal(inspectRuntime(ns).status, "failed");
});

test("startRuntime treats a probePreStart that returns a rejected promise as a bounded failure", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const driver = driverFor(process_, {
    probePreStart: () => Promise.reject(new Error("probe rejected")),
  });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "pre_start_probe_error");
  assert.equal(result.detail, "probe rejected");
});

// F2/F4 (round-10) companion, `probePreStart` path: the same throwing
// -`message` error as the `driver.spawn()` throw (:3966 above) and the
// asynchronous process "error" event (:3996 above), this time delivered as
// the value a synchronously-throwing `probePreStart` throws. `describeError`
// reads `error instanceof Error`/`error.message` inside its own try (see the
// round-10 F2/F4 fix) regardless of which of this module's three call sites
// hits it, so this must settle the same bounded `pre_start_probe_error` way,
// never escape uncaught.
test("startRuntime treats a probePreStart that throws an error whose own message getter throws as a bounded failure, never an unhandled throw", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const thrown = Object.defineProperty(new Error("placeholder"), "message", {
    get() {
      throw new Error("message read failed");
    },
  });
  const driver = driverFor(process_, {
    probePreStart: () => {
      throw thrown;
    },
  });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "pre_start_probe_error");
  assert.equal(result.detail, "non_stringifiable_error");
});

// Same companion, `probePreStart`'s returned promise rejecting instead of
// throwing synchronously (the rejected-promise counterpart just above).
test("startRuntime treats a probePreStart whose rejected promise carries a throwing-message error as a bounded failure, never an unhandled rejection", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const thrown = Object.defineProperty(new Error("placeholder"), "message", {
    get() {
      throw new Error("message read failed");
    },
  });
  const driver = driverFor(process_, {
    probePreStart: () => Promise.reject(thrown),
  });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "pre_start_probe_error");
  assert.equal(result.detail, "non_stringifiable_error");
});

// --- concurrent stop/cancel: exactly one release, one shared result -------

test("two concurrent stopRuntime calls on a slow-to-exit process resolve to the exact same result", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess({ exitOn: ["SIGKILL"] });
  const driver = driverFor(process_, {
    probePreStart: () => preStart(ns),
    stopGraceMs: 5,
  });
  await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  const [first, second] = await Promise.all([stopRuntime(ns), stopRuntime(ns)]);
  assert.equal(first, second);
  assert.equal(first.status, "stopped");
  assert.deepEqual(process_.calls, ["SIGTERM", "SIGKILL"]);
});

test("two concurrent cancelRuntime calls on the same in-flight start resolve to the exact same result", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess({ exitOn: ["SIGKILL"] });
  const driver = driverFor(process_, {
    probePreStart: () => undefined,
    stopGraceMs: 5,
  });
  const startPromise = startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 5000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  await new Promise((resolve) => setImmediate(resolve));
  const [first, second] = await Promise.all([
    cancelRuntime(ns),
    cancelRuntime(ns),
  ]);
  assert.equal(first, second);
  await startPromise;
  assert.deepEqual(process_.calls, ["SIGTERM", "SIGKILL"]);
});

// --- retained-rejection regressions (Codex2 round-3 review) ---------------
//
// Each case below reproduces a finding the round-3 review demonstrated still
// reaches against the round-2 fixes, using the exact shape of its repro
// (restated against this file's own fixtures/doubles). See runtime.md's
// "Retained-rejection fixes" table for the SHA this was reopened against.

// F1: a driver returning a *different* wrapper object each call, whose
// kill/once/removeListener all secretly delegate to one shared underlying
// resource, defeated the round-2 `claimedProcesses` object-identity Set.
test("startRuntime rejects a differently-wrapped handle that aliases an already-claimed process identity, without signalling it", async () => {
  const nsA = freshNamespace();
  const nsB = freshNamespace();
  const shared = new EventEmitter();
  shared.calls = [];
  const wrap = (identity) => ({
    ...identity,
    pid: 424242,
    once: (event, cb) => shared.once(event, cb),
    on: (event, cb) => shared.on(event, cb),
    removeListener: (event, cb) => shared.removeListener(event, cb),
    kill: (signal) => {
      shared.calls.push(signal);
      setImmediate(() => shared.emit("exit", null, signal));
    },
  });
  const resultA = await startRuntime({
    isolation: isolation(nsA),
    build: build(nsA),
    driver: driverFor(null, {
      spawn: wrap,
      probePreStart: () => preStart(nsA),
    }),
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(resultA.status, "ready");

  // nsB's own build/namespace are entirely legitimate; only the handle
  // identity (`pid`) is aliased to nsA's already-claimed process.
  const resultB = await startRuntime({
    isolation: isolation(nsB),
    build: build(nsB),
    driver: driverFor(null, {
      spawn: wrap,
      probePreStart: () => preStart(nsB),
    }),
    readyTimeoutMs: 1000,
  });
  assert.equal(resultB.ok, false);
  assert.equal(resultB.reason, "process_handle_reused");
  assert.deepEqual(
    shared.calls,
    [],
    "nsB must never signal the aliased identity it was handed",
  );
  assert.equal(inspectRuntime(nsA).status, "ready");
  const stoppedA = await stopRuntime(nsA);
  assert.equal(stoppedA.status, "stopped");
  assert.deepEqual(shared.calls, ["SIGTERM"]);
});

// F1 companion: a handle with no verifiable stable identity at all must be
// refused the same way — this module never assumes ownership it cannot
// identify, even on the very first namespace to see that handle.
test("startRuntime rejects a process handle lacking a verifiable pid, without signalling it", async () => {
  const ns = freshNamespace();
  const calls = [];
  const driver = driverFor(null, {
    spawn: (identity) => ({
      ...identity,
      once: () => {},
      removeListener: () => {},
      kill: (signal) => calls.push(signal),
    }),
    probePreStart: () => preStart(ns),
  });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "process_identity_missing");
  assert.deepEqual(calls, []);
});

// F2: a `kill()` that only ever reports an "error" (and never an "exit")
// must never be read as confirmed termination — the round-2 fix treated any
// recorded exit/error observation as sufficient proof of a completed stop.
test("stopRuntime reports a bounded stop_timeout, never a false stopped, when kill() only ever errors", async () => {
  const ns = freshNamespace();
  class ErroringProcess extends FakeProcess {
    kill(signal) {
      this.calls.push(signal);
      this.emit("error", new Error("kill failed"));
      return false;
    }
  }
  const process_ = new ErroringProcess();
  const driver = driverFor(process_, {
    probePreStart: () => preStart(ns),
    stopGraceMs: 3,
  });
  await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: 10,
  });
  const result = await stopRuntime(ns);
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "stop_timeout");
  assert.deepEqual(process_.calls, ["SIGTERM", "SIGKILL"]);
});

// F2: `terminate()`'s own grace/kill waits must never depend on the
// injected `driver.sleep` — a hung or broken driver clock must not be able
// to make this round's own cleanup hang past `stopTimeoutMs`.
test("stopRuntime stays bounded by stopTimeoutMs even when the driver's own sleep never resolves", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess({ exitOn: [] });
  const driver = driverFor(process_, {
    probePreStart: () => preStart(ns),
    stopGraceMs: 3,
    sleep: () => new Promise(() => {}),
  });
  await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: 10,
  });
  const started = Date.now();
  const result = await stopRuntime(ns);
  assert.ok(
    Date.now() - started < 500,
    "stop must not hang on a driver sleep that never resolves",
  );
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "stop_timeout");
  assert.deepEqual(process_.calls, ["SIGTERM", "SIGKILL"]);
});

// F3: the poll-cadence sleep between probe calls must itself be
// interruptible — a cancellation landing while that sleep is already in
// flight must not sit behind a full `pollIntervalMs` before being noticed.
test("cancelRuntime interrupts a startRuntime waiting on its own poll-cadence sleep, not just the next probe call", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const driver = {
    spawn: adoptable(process_),
    probePreStart: () => undefined,
    pollIntervalMs: 2 * HANG_LIMIT_MS,
    stopGraceMs: STOP_GRACE_MS,
  };
  const started = Date.now();
  const startPromise = startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 3 * HANG_LIMIT_MS,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  // Let the first probe (which returns undefined) run and fall through into
  // the poll-cadence sleep before cancelling.
  await new Promise((resolve) => setImmediate(resolve));
  const cancelled = await cancelRuntime(ns);
  assert.equal(cancelled.status, "cancelled");
  const result = await startPromise;
  assert.equal(result.status, "cancelled");
  assert.ok(
    Date.now() - started < HANG_LIMIT_MS,
    "a cancellation must not wait out the rest of the current poll interval",
  );
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

// F4: a rejecting `driver.sleep` (reached once a probe returns `undefined`)
// must settle this entry exactly once as a bounded failure, never propagate
// as an unhandled rejection out of `startRuntime` and leave it `starting`.
test("startRuntime settles as a bounded driver_error, never an unhandled rejection, when the driver's sleep rejects", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const driver = driverFor(process_, {
    probePreStart: () => undefined,
    sleep: () => Promise.reject(new Error("sleep exploded")),
  });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "driver_error");
  assert.equal(result.detail, "sleep exploded");
  assert.equal(result.cleanupConfirmed, true);
  assert.deepEqual(process_.calls, ["SIGTERM"]);
  assert.equal(inspectRuntime(ns).status, "failed");
  const duplicate = await stopRuntime(ns);
  assert.equal(duplicate, result);
});

// F4: a `driver.now` that throws synchronously must be handled the same
// way as a rejecting sleep — a single bounded failure with cleanup, never a
// thrown `startRuntime` or an entry stuck `starting` forever.
test("startRuntime settles as a bounded driver_error when the driver's now throws synchronously", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const driver = driverFor(process_, {
    probePreStart: () => undefined,
    now: () => {
      throw new Error("clock exploded");
    },
  });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "driver_error");
  assert.equal(result.detail, "clock exploded");
  assert.deepEqual(process_.calls, ["SIGTERM"]);
  assert.equal(inspectRuntime(ns).status, "failed");
});

// F5: a driver that calls `cancelRuntime` back into this module
// synchronously from inside its own `spawn()` — before `startRuntime`'s own
// continuation has had a chance to record the process it just obtained —
// must still have that actual process signalled exactly once and its
// listeners detached, not silently drop it with zero kill calls.
test("a driver that reentrantly cancels from inside spawn() still signals the process it returns exactly once", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  let pendingCancel;
  const driver = driverFor(process_, {
    spawn: (identity) => {
      pendingCancel = cancelRuntime(ns);
      return Object.assign(process_, identity);
    },
    probePreStart: () => undefined,
  });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(result.status, "cancelled");
  const cancelResult = await pendingCancel;
  assert.equal(cancelResult.status, "cancelled");
  assert.deepEqual(process_.calls, ["SIGTERM"]);
  assert.equal(process_.listenerCount("exit"), 0);
  assert.equal(process_.listenerCount("error"), 0);
});

// F5: a driver whose `kill()` implementation itself calls `stopRuntime`
// back into this module synchronously, before the outer `stopRuntime` call
// has registered its own memoized result, must not let the two calls each
// independently drive a separate kill sequence or disagree on the outcome.
test("a driver whose kill() reentrantly stops the same namespace still sends exactly one SIGTERM and shares one result", async () => {
  const ns = freshNamespace();
  class ReentrantProcess extends FakeProcess {
    kill(signal) {
      this.calls.push(signal);
      this.killCount = (this.killCount ?? 0) + 1;
      if (this.killCount === 1) {
        this.innerStopPromise = stopRuntime(ns);
        setImmediate(() => this.emit("exit", null, signal));
      }
    }
  }
  const process_ = new ReentrantProcess();
  const driver = driverFor(process_, {
    probePreStart: () => preStart(ns),
    // A generous real-timer margin: terminate()'s grace wait now races a
    // real setTimeout (see the F2 fix) against the FakeProcess's
    // setImmediate-scheduled exit, and a 3ms real timer can occasionally
    // beat `setImmediate` to the next loop iteration under a loaded test
    // run, which this test must not flake on.
    stopGraceMs: STOP_GRACE_MS,
  });
  await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  const outerResult = await stopRuntime(ns);
  const innerResult = await process_.innerStopPromise;
  assert.equal(outerResult, innerResult);
  assert.equal(outerResult.status, "stopped");
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

// F2: an immediate, confirmed exit must never leave a dangling grace/
// backstop timer behind (a real but uncleared `setTimeout` keeps the event
// loop alive and shows up in `process.getActiveResourcesInfo()`).
test("stopRuntime clears its own grace/backstop timers after an immediate confirmed exit", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const driver = driverFor(process_, {
    probePreStart: () => preStart(ns),
    stopGraceMs: STOP_GRACE_MS,
  });
  await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  const before = process
    .getActiveResourcesInfo()
    .filter((resource) => resource === "Timeout").length;
  const result = await stopRuntime(ns);
  await new Promise((resolve) => setImmediate(resolve));
  const after = process
    .getActiveResourcesInfo()
    .filter((resource) => resource === "Timeout").length;
  assert.equal(result.status, "stopped");
  assert.ok(
    after <= before,
    `expected no net new Timeout resources (before=${before}, after=${after})`,
  );
});

// --- round-4 retained-rejection regressions (Codex2 round-4 review) ------
//
// Each case below reproduces a finding the round-4 review demonstrated
// still reaches against the round-3 fixes, using the exact shape of its
// repro (restated against this file's own fixtures/doubles). See
// runtime.md's "Round-4 retained-rejection fixes" table for the SHA this
// was reopened against.

async function tick(n) {
  for (let i = 0; i < n; i += 1) await Promise.resolve();
}

// F3 (new trigger): a passing probe's value can be internally decided by
// `pollForObserved` several microtask ticks before that decision is ever
// visible via `inspectRuntime()` or propagates back to the caller. A
// cancellation, a real exit, or the deadline itself landing in that gap
// must still win over the already-in-flight "observed" decision, never
// read back as "ready".
test("an exit observed after a passing probe's value is already decided internally, but before that decision commits, still fails readiness", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const driver = {
    spawn: adoptable(process_),
    probePreStart: () => preStart(ns),
    pollIntervalMs: 1,
    // A generous real-timer margin: this round's process already exited
    // (via the explicit emit below) before terminate() is ever reached, so
    // grace/kill never race a real signal here — but a small value is still
    // flake-prone under a loaded test run elsewhere in this file, so this
    // matches the convention used throughout.
    stopGraceMs: 200,
  };
  // `readyTimeoutMs` is a generous real-time margin, not the thing this
  // test exercises — see the round-7 F3 fix: this test's own race is purely
  // about microtask ordering (`tick(5)` landing before `boundedWait`'s
  // internal "observed" decision ever propagates back to `startRuntime`'s
  // own commit), independent of how large the deadline is. Before this fix,
  // this test used a 15ms deadline with the *default* (real) clock, so the
  // round-7 F3 fix's own new real-wall-clock backstop (needed to catch a
  // genuinely slow/stuck driver — see runtime.mjs's `realDeadlineAtMs`)
  // could, under a slow/loaded test run, race this test's own `tick(5)`
  // and win, turning this into a flaky `ready_timeout` instead of the
  // `process_exited_before_ready` this test means to exercise. A generous
  // deadline keeps that real backstop out of this test's way without
  // weakening what it actually asserts.
  const startPromise = startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 2000,
    stopTimeoutMs: 1000,
  });
  await tick(5);
  assert.equal(
    inspectRuntime(ns).status,
    "starting",
    "this probe's value must still be in flight for the repro to be meaningful",
  );
  process_.emit("exit", 1, null);
  const result = await startPromise;
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "process_exited_before_ready");
});

test("a cancellation landing after a passing probe's value is already decided internally, but before that decision commits, still wins over readiness", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const driver = {
    spawn: adoptable(process_),
    probePreStart: () => preStart(ns),
    pollIntervalMs: 1,
    // A generous real-timer margin: terminate()'s grace wait races a real
    // setTimeout against the FakeProcess's setImmediate-scheduled exit, and
    // a few-ms real timer can occasionally beat setImmediate to the next
    // loop iteration under a loaded test run, which this test must not
    // flake on (it asserts exactly one SIGTERM, never an escalation).
    stopGraceMs: STOP_GRACE_MS,
  };
  // See the round-7 F3 fix comment on the sibling exit-race test above:
  // this test's own race is purely about microtask ordering, not about the
  // deadline's size — a generous `readyTimeoutMs` keeps the new real
  // -wall-clock backstop (needed elsewhere to catch a genuinely slow/stuck
  // driver) from racing `tick(5)` and turning this into a flaky
  // `ready_timeout` under a slow/loaded test run.
  const startPromise = startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 2000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  await tick(5);
  assert.equal(inspectRuntime(ns).status, "starting");
  const cancelPromise = cancelRuntime(ns);
  const result = await startPromise;
  const cancelResult = await cancelPromise;
  assert.equal(result.status, "cancelled");
  assert.equal(cancelResult.status, "cancelled");
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

test("the deadline passing after a passing probe's value is already decided internally, but before that decision commits, still reports a timeout, not a stale waitedMs success", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  let t = 0;
  const driver = {
    spawn: adoptable(process_),
    probePreStart: () => preStart(ns),
    now: () => t,
    pollIntervalMs: 1,
    // A generous real-timer margin — see the sibling cancellation test
    // above; `terminate()`'s grace/kill waits are always real timers,
    // never this driver's own (fake) `now()`.
    stopGraceMs: STOP_GRACE_MS,
  };
  const startPromise = startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 15,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  await tick(5);
  assert.equal(inspectRuntime(ns).status, "starting");
  t = 20;
  const result = await startPromise;
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "ready_timeout");
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

// F3 (new trigger): once this round's bounded wait has already concluded
// via the real backstop timer (because the driver's own `now()` is stuck
// and can never reach `deadlineAtMs` on its own), the poll loop itself must
// stop — not keep silently re-invoking `probePreStart` in the background on
// a round that has already finished.
test("the poll loop stops entirely once this round's bounded wait has concluded, even with a driver clock stuck before the deadline", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess({ exitOn: [] });
  let probeCalls = 0;
  let resolveFirstProbe;
  const firstProbe = new Promise((resolve) => {
    resolveFirstProbe = resolve;
  });
  const driver = {
    spawn: adoptable(process_),
    probePreStart: () => {
      probeCalls += 1;
      return probeCalls === 1 ? firstProbe : Promise.resolve(undefined);
    },
    now: () => 0,
    pollIntervalMs: 1,
    stopGraceMs: 1,
  };
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 5,
    stopTimeoutMs: 5,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "ready_timeout");
  assert.equal(result.cleanupConfirmed, false);
  assert.equal(probeCalls, 1);
  resolveFirstProbe(undefined);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(
    probeCalls,
    1,
    "the poll loop must not call probePreStart again once this round's bounded wait has already concluded",
  );
});

// F1 (new trigger): an OS pid is eventually recycled. Permanently
// remembering every pid this module instance has ever claimed would reject
// a genuinely new, unrelated process that later reuses one — and because
// this module deliberately never signals a handle it has rejected as
// reused, that real new process would then never be managed by anyone.
test("a genuinely new process that reuses a pid already confirmed exited under a different namespace is not falsely rejected", async () => {
  const nsA = freshNamespace();
  const nsB = freshNamespace();
  const processA = new FakeProcess();
  const driverA = driverFor(processA, { probePreStart: () => preStart(nsA) });
  await startRuntime({
    isolation: isolation(nsA),
    build: build(nsA),
    driver: driverA,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  const stoppedA = await stopRuntime(nsA);
  assert.equal(stoppedA.status, "stopped");

  const processB = new FakeProcess({ pid: processA.pid });
  const driverB = driverFor(processB, { probePreStart: () => preStart(nsB) });
  const resultB = await startRuntime({
    isolation: isolation(nsB),
    build: build(nsB),
    driver: driverB,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(resultB.status, "ready");
  const stoppedB = await stopRuntime(nsB);
  assert.equal(stoppedB.status, "stopped");
  assert.deepEqual(processB.calls, ["SIGTERM"]);
});

// F2/F4 (round-4 trigger, round-5 expectation corrected): a driver handle
// whose once()/on() call itself throws for one event must not propagate
// that throw out of startRuntime — it would otherwise leave
// `resolveSpawnOutcome` never called and every future release() awaiting it
// forever. The round-4 fix stopped there and still reported "ready" (the
// assertion below, before this round's fix); the round-5 F2/F4 finding is
// that a handle this module can never fully monitor (here, "error" tracking
// failed to attach) must never be reported ready at all — it must settle as
// a bounded failure instead, after still attempting a best-effort cleanup
// signal via whatever tracking *did* attach successfully (here, "exit").
test("startRuntime settles as a bounded process_monitoring_unavailable failure, never a false ready, when the driver handle's listener registration throws for one event", async () => {
  const ns = freshNamespace();
  const calls = [];
  const listeners = new Map();
  const child = {
    pid: nextPid++,
    once: (event, cb) => {
      listeners.set(event, cb);
    },
    on: (event, cb) => {
      if (event === "error") throw new Error("on(error) blew up");
      listeners.set(event, cb);
    },
    removeListener: (event) => {
      listeners.delete(event);
    },
    kill: (signal) => {
      calls.push(signal);
      const exit = listeners.get("exit");
      if (exit) setImmediate(() => exit(null, signal));
    },
  };
  const driver = driverFor(null, {
    spawn: adoptable(child),
    probePreStart: () => preStart(ns),
  });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "process_monitoring_unavailable");
  assert.equal(
    result.cleanupConfirmed,
    true,
    "exit tracking still attached successfully, so the best-effort cleanup signal must still confirm",
  );
  // A duplicate stopRuntime call on an already-failed namespace is a clean
  // no-op that returns the already-known result, never a second signal.
  const stopped = await stopRuntime(ns);
  assert.equal(stopped, result);
  assert.deepEqual(calls, ["SIGTERM"]);
});

// F2/F4 (new trigger): a driver handle whose removeListener() throws must
// not leave release()'s shared promise pending forever (and must not leak
// an unhandled rejection off its detached IIFE).
test("stopRuntime still resolves to a bounded result when detaching exit tracking throws", async () => {
  const ns = freshNamespace();
  const calls = [];
  const listeners = new Map();
  const child = {
    pid: nextPid++,
    once: (event, cb) => {
      listeners.set(event, cb);
    },
    on: (event, cb) => {
      listeners.set(event, cb);
    },
    removeListener: () => {
      throw new Error("removeListener blew up");
    },
    kill: (signal) => {
      calls.push(signal);
      const exit = listeners.get("exit");
      if (exit) setImmediate(() => exit(null, signal));
    },
  };
  const driver = driverFor(null, {
    spawn: adoptable(child),
    probePreStart: () => preStart(ns),
  });
  await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  const result = await stopRuntime(ns);
  assert.equal(result.status, "stopped");
  assert.deepEqual(calls, ["SIGTERM"]);
});

// F2/F4 (new trigger): a `.once("error", ...)` listener is consumed by its
// first firing — a process whose kill() asynchronously errors on *both* the
// SIGTERM and the SIGKILL escalation must still have a listener for the
// second error, or Node's EventEmitter throws it as an uncaught exception.
test("stopRuntime escalates to SIGKILL without crashing when kill() asynchronously errors on every attempt", async () => {
  const ns = freshNamespace();
  class DoubleAsyncErrorProcess extends FakeProcess {
    kill(signal) {
      this.calls.push(signal);
      setImmediate(() => this.emit("error", new Error(`${signal} failed`)));
    }
  }
  const process_ = new DoubleAsyncErrorProcess();
  const driver = driverFor(process_, {
    probePreStart: () => preStart(ns),
    stopGraceMs: 3,
  });
  await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: 10,
  });
  const result = await stopRuntime(ns);
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "stop_timeout");
  assert.deepEqual(process_.calls, ["SIGTERM", "SIGKILL"]);
});

// F2/F4 (new trigger): a handle this module refuses to adopt (no
// verifiable pid) never gets exit tracking — but it must still not be able
// to crash the whole process if it later emits an unsolicited, asynchronous
// "error" event with no listener of its own.
test("a rejected handle lacking a verifiable pid does not crash the process if it later emits an unsolicited error", async () => {
  const ns = freshNamespace();
  const emitter = new EventEmitter();
  const driver = driverFor(null, {
    spawn: (identity) => ({
      ...identity,
      once: (event, cb) => emitter.once(event, cb),
      removeListener: (event, cb) => emitter.removeListener(event, cb),
      kill: () => {},
    }),
    probePreStart: () => preStart(ns),
  });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
  });
  assert.equal(result.reason, "process_identity_missing");
  emitter.emit("error", new Error("late unsolicited error"));
  await new Promise((resolve) => setImmediate(resolve));
});

// F2 resource (new trigger): the poll-cadence sleep's own real setTimeout
// (this module's default clock, used whenever no driver.sleep is injected)
// must be cleared the instant a cancellation wins the race against it,
// instead of being left to fire on its own up to a full pollIntervalMs
// later.
test("cancelRuntime clears the poll-cadence sleep's own real timer instead of leaving it to fire later", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const baseline = process
    .getActiveResourcesInfo()
    .filter((resource) => resource === "Timeout").length;
  const driver = {
    spawn: adoptable(process_),
    probePreStart: () => undefined,
    pollIntervalMs: 2 * HANG_LIMIT_MS,
    stopGraceMs: STOP_GRACE_MS,
  };
  const startPromise = startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 3 * HANG_LIMIT_MS,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  // Let the first probe (which returns undefined) run and fall through into
  // the poll-cadence sleep before cancelling.
  await new Promise((resolve) => setImmediate(resolve));
  const duringPoll = process
    .getActiveResourcesInfo()
    .filter((resource) => resource === "Timeout").length;
  assert.ok(
    duringPoll > baseline,
    "the poll-cadence sleep must be an active real timer for this repro to be meaningful",
  );
  const cancelled = await cancelRuntime(ns);
  assert.equal(cancelled.status, "cancelled");
  await startPromise;
  const afterCancel = process
    .getActiveResourcesInfo()
    .filter((resource) => resource === "Timeout").length;
  assert.equal(
    afterCancel,
    baseline,
    `expected the poll-cadence sleep's real timer to be cleared on cancel (baseline=${baseline}, duringPoll=${duringPoll}, afterCancel=${afterCancel})`,
  );
});

// F5 (new trigger): `release()` must notify its own shared promise that a
// process handle has been taken ownership of using a value that is never
// itself treated as a thenable — a handle that happens to define its own
// `then()` (delegating to its own "exit" event) must not make that
// notification chase the handle's exit instead of simply carrying it,
// which would deadlock release() before terminate() is ever reached.
test("stopRuntime still signals a driver handle that is itself a thenable, instead of deadlocking on it", async () => {
  const ns = freshNamespace();
  class ThenableProcess extends FakeProcess {
    then(resolve) {
      this.once("exit", resolve);
    }
  }
  const process_ = new ThenableProcess();
  const driver = driverFor(process_, { probePreStart: () => preStart(ns) });
  const started = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(started.status, "ready");
  const stoppedAt = Date.now();
  const result = await stopRuntime(ns);
  assert.ok(
    Date.now() - stoppedAt < HANG_LIMIT_MS,
    "stop must not deadlock on a driver handle that is itself a thenable",
  );
  assert.equal(result.status, "stopped");
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

// --- round-5 regressions (Codex2 review on 015699eadf66652a4523a9f93fee90320238e89e) ---

// F1 (new trigger): a driver that hands back the *exact same* previously
// -adopted process object for a different namespace, after the original
// namespace already released it with a confirmed exit, is a replay — not a
// genuinely new process — and must never be adopted or signalled, even
// though round-4's pid-release fix intentionally allows a *different* new
// object to reuse that same (by-then-free) pid (see the test above/below
// this section for that positive case, unchanged).
test("startRuntime rejects a driver replaying the exact same already-released process object under a new namespace, without signalling it", async () => {
  const nsA = freshNamespace();
  const processShared = new FakeProcess();
  const driverA = driverFor(processShared, {
    probePreStart: () => preStart(nsA),
  });
  const resultA = await startRuntime({
    isolation: isolation(nsA),
    build: build(nsA),
    driver: driverA,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(resultA.status, "ready");
  const stoppedA = await stopRuntime(nsA);
  assert.equal(stoppedA.status, "stopped");
  assert.deepEqual(processShared.calls, ["SIGTERM"]);

  // The underlying handle is now "dead" for real — simulate that no
  // further signal can ever make it exit again, as a genuinely-dead OS
  // process would behave.
  processShared.exitOn = [];

  const nsB = freshNamespace();
  const driverB = driverFor(processShared, {
    probePreStart: () => preStart(nsB),
  });
  const resultB = await startRuntime({
    isolation: isolation(nsB),
    build: build(nsB),
    driver: driverB,
    readyTimeoutMs: 1000,
  });
  assert.equal(resultB.status, "failed");
  assert.equal(resultB.reason, "process_handle_reused");
  assert.deepEqual(
    processShared.calls,
    ["SIGTERM"],
    "a replayed, already-released handle must never receive a second signal",
  );
  assert.equal(inspectRuntime(nsB).status, "failed");
});

// F2 resource (new trigger): rejecting a handle that is *currently actively
// owned* by another, still-live entry must never stack an extra "error"
// listener onto that other entry's process — its true owner already has a
// permanent one from attachExitTracking; adding another on every rejected
// replay attempt would leak one listener per rejection onto an unrelated
// round's process.
test("rejecting a handle actively owned by another, still-live namespace does not stack an extra error listener onto it", async () => {
  const nsA = freshNamespace();
  const processA = new FakeProcess();
  const driverA = driverFor(processA, { probePreStart: () => preStart(nsA) });
  const resultA = await startRuntime({
    isolation: isolation(nsA),
    build: build(nsA),
    driver: driverA,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(resultA.status, "ready");
  assert.equal(processA.listenerCount("error"), 1);

  const nsB = freshNamespace();
  const driverB = driverFor(processA, { probePreStart: () => preStart(nsB) });
  const resultB = await startRuntime({
    isolation: isolation(nsB),
    build: build(nsB),
    driver: driverB,
    readyTimeoutMs: 1000,
  });
  assert.equal(resultB.status, "failed");
  assert.equal(resultB.reason, "process_handle_reused");
  assert.equal(
    processA.listenerCount("error"),
    1,
    "a rejected attempt on a handle actively owned elsewhere must not stack another error listener onto it",
  );

  const stoppedA = await stopRuntime(nsA);
  assert.equal(stoppedA.status, "stopped");
  assert.equal(processA.listenerCount("error"), 0);
});

// F2 resource (new trigger): the registry keeps every entry forever (single
// -use namespace enforcement), but a confirmed-stopped entry's own process
// handle must not be retained forever along with it. Before the round-5 fix,
// `entry.spawnOutcome` (a settled promise whose own resolved value carried
// `{ child }`) kept every spawned process handle reachable for the whole
// lifetime of this module instance, no matter how many rounds confirmed
// their stop.
test("stopped process handles are released for garbage collection, not retained forever via entry.spawnOutcome", async (t) => {
  if (typeof global.gc !== "function") {
    t.skip(
      "requires node --expose-gc (see runtime.md's offline verification commands)",
    );
    return;
  }
  async function cycle() {
    const ns = freshNamespace();
    const process_ = new FakeProcess();
    const ref = new WeakRef(process_);
    const driver = driverFor(process_, { probePreStart: () => preStart(ns) });
    const started = await startRuntime({
      isolation: isolation(ns),
      build: build(ns),
      driver,
      readyTimeoutMs: 1000,
      stopTimeoutMs: STOP_TIMEOUT_MS,
    });
    assert.equal(started.status, "ready");
    const stopped = await stopRuntime(ns);
    assert.equal(stopped.status, "stopped");
    return ref;
  }
  const refs = [];
  for (let i = 0; i < 6; i += 1) refs.push(await cycle());
  // A control group of equivalent objects that are never passed through
  // runtime.mjs at all, to confirm this test's own GC-forcing technique
  // actually works in this Node version/configuration.
  const controlRefs = Array.from(
    { length: 6 },
    () => new WeakRef(new FakeProcess()),
  );

  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    global.gc();
  }

  const aliveCount = refs.filter((ref) => ref.deref() !== undefined).length;
  const controlAliveCount = controlRefs.filter(
    (ref) => ref.deref() !== undefined,
  ).length;
  assert.equal(
    controlAliveCount,
    0,
    "control objects never passed through runtime.mjs must be collectible",
  );
  assert.equal(
    aliveCount,
    0,
    "every stopped process handle must be collectible once this module releases it",
  );
});

// F2/F4 (new trigger): once a stop/cancel attempt gives up without ever
// confirming the process actually exited (`stop_timeout`), this module
// still cannot prove the process is gone — detaching exit/error tracking at
// that point (the round-4 behavior) would permanently lose any chance to
// learn of a real, later exit (so this pid's claim could never be
// released, even once the process genuinely does exit) and would remove
// the "error" listener from a process that could still emit one.
test("a late real exit after an unconfirmed stop is still recorded, eventually freeing the pid for a genuinely new process", async () => {
  const nsA = freshNamespace();
  const processA = new FakeProcess({ exitOn: [] });
  const driverA = driverFor(processA, { probePreStart: () => preStart(nsA) });
  const startedA = await startRuntime({
    isolation: isolation(nsA),
    build: build(nsA),
    driver: driverA,
    readyTimeoutMs: 1000,
    stopTimeoutMs: 20,
  });
  assert.equal(startedA.status, "ready");
  const stoppedA = await stopRuntime(nsA);
  assert.equal(stoppedA.status, "failed");
  assert.equal(stoppedA.reason, "stop_timeout");

  // The pid is not yet free: a genuinely new process cannot (yet) reuse it.
  const nsBtooSoon = freshNamespace();
  const tooSoonResult = await startRuntime({
    isolation: isolation(nsBtooSoon),
    build: build(nsBtooSoon),
    driver: driverFor(new FakeProcess({ pid: processA.pid }), {
      probePreStart: () => preStart(nsBtooSoon),
    }),
    readyTimeoutMs: 1000,
  });
  assert.equal(tooSoonResult.status, "failed");
  assert.equal(tooSoonResult.reason, "process_handle_reused");

  // The process now genuinely, if belatedly, exits for real.
  processA.emit("exit", null, "SIGKILL");
  await new Promise((resolve) => setImmediate(resolve));

  const nsB = freshNamespace();
  const processB = new FakeProcess({ pid: processA.pid });
  const resultB = await startRuntime({
    isolation: isolation(nsB),
    build: build(nsB),
    driver: driverFor(processB, { probePreStart: () => preStart(nsB) }),
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(
    resultB.status,
    "ready",
    "once the late exit is recorded, the now-genuinely-free pid must be adoptable again",
  );
  const stoppedB = await stopRuntime(nsB);
  assert.equal(stoppedB.status, "stopped");
});

// F2/F4 (new trigger): the "error" listener must still be attached after an
// unconfirmed stop, so a later unsolicited "error" from that same
// not-yet-proven-dead process never crashes this module (Node's
// EventEmitter throws an "error" event with no listener as an uncaught
// exception).
test("a late unsolicited error after an unconfirmed stop does not crash the process", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess({ exitOn: [] });
  const driver = driverFor(process_, { probePreStart: () => preStart(ns) });
  const started = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: 20,
  });
  assert.equal(started.status, "ready");
  const stopped = await stopRuntime(ns);
  assert.equal(stopped.status, "failed");
  assert.equal(stopped.reason, "stop_timeout");

  process_.emit(
    "error",
    new Error("late unsolicited error after stop_timeout"),
  );
  await new Promise((resolve) => setImmediate(resolve));
});

// F3/F4 (new trigger): the round-4 F3 fix's own final re-check (the
// synchronous section right before the "ready" commit) calls the injected
// driver's `now()` one more time (to decide whether the deadline has
// passed) *before* re-checking `cancelRequested`/`terminalInfo` — so a
// reentrant side effect of that very `now()` call (a throw, a nested
// cancelRuntime call, or the process emitting "exit" from inside it) lands
// in a gap the round-4 fix never re-validates after. With a probe that
// resolves immediately, this `now()` call is deterministically the 5th call
// into the driver's clock for a successful run.
function nowCallCounter(onFifthCall) {
  let calls = 0;
  let t = 0;
  return {
    now: () => {
      calls += 1;
      if (calls === 5) return onFifthCall(t);
      return t;
    },
    sleep: (ms) => {
      t += ms;
      return Promise.resolve();
    },
  };
}

test("startRuntime settles as a bounded driver_error, never an unhandled throw, when the driver's now() throws on its final pre-commit call", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const clock = nowCallCounter(() => {
    throw new Error("now() blew up on the final pre-commit check");
  });
  const driver = {
    spawn: adoptable(process_),
    probePreStart: () => preStart(ns),
    ...clock,
    pollIntervalMs: 5,
    stopGraceMs: STOP_GRACE_MS,
  };
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "driver_error");
  assert.deepEqual(process_.calls, ["SIGTERM"]);
  assert.equal(inspectRuntime(ns).status, "failed");
});

test("a cancellation triggered reentrantly from inside the driver's final pre-commit now() call wins over readiness, not a stale ready", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const clock = nowCallCounter((t) => {
    // A driver whose now() itself, as a side effect, reaches back into this
    // module and cancels this same round — fired-and-forgotten, since
    // now() is synchronous and cancelRuntime() is async.
    void cancelRuntime(ns);
    return t;
  });
  const driver = {
    spawn: adoptable(process_),
    probePreStart: () => preStart(ns),
    ...clock,
    pollIntervalMs: 5,
    stopGraceMs: STOP_GRACE_MS,
  };
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(result.status, "cancelled");
  assert.deepEqual(process_.calls, ["SIGTERM"]);
  const cancelResult = await cancelRuntime(ns);
  assert.equal(cancelResult, result);
});

test("an exit emitted reentrantly from inside the driver's final pre-commit now() call wins over readiness, not a stale ready", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const clock = nowCallCounter((t) => {
    process_.emit("exit", null, "SIGTERM");
    return t;
  });
  const driver = {
    spawn: adoptable(process_),
    probePreStart: () => preStart(ns),
    ...clock,
    pollIntervalMs: 5,
  };
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "process_exited_before_ready");
  // The exit was simulated directly (not via kill()), so no signal is sent.
  assert.deepEqual(process_.calls, []);
});

// F3 deadline (new trigger): a driver clock that never advances (`now`
// stuck returning a constant) combined with a `sleep` that resolves
// immediately (never a real delay) lets `pollForObserved`'s own loop spin
// through many iterations purely in microtask-land. Real wall-clock time
// does still pass (each iteration costs real CPU time), but it never
// reaches the event loop's timer phase — so `boundedWait`'s own
// `setTimeout`-based backstop, which can only ever fire once the timer
// phase is reached, never gets a chance to run. Only a check against a
// *real* clock, read inline on every loop iteration (never dependent on a
// timer callback actually being invoked), can bound this.
test("a poll loop spinning on an unadvancing driver clock and an immediately-resolving sleep is still bounded by a real wall-clock deadline, not starved past it", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const realStartedAtMs = Date.now();
  let probeCalls = 0;
  const driver = {
    spawn: adoptable(process_),
    probePreStart: () => {
      probeCalls += 1;
      // Only a real elapsed wall-clock duration — never the driver's own
      // (stuck) now() — decides when this probe starts reporting a value.
      return Date.now() - realStartedAtMs > 150 ? preStart(ns) : undefined;
    },
    now: () => 0,
    sleep: () => Promise.resolve(),
    pollIntervalMs: 5,
  };
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 5,
  });
  const elapsedMs = Date.now() - realStartedAtMs;
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "ready_timeout");
  assert.ok(
    elapsedMs < 1000,
    `expected the real backstop to bound this well under 1s of actual spinning, took ${elapsedMs}ms over ${probeCalls} probe calls`,
  );
  // The default stopTimeoutMs/stopGraceMs here are tiny (derived from this
  // round's own 5ms readyTimeoutMs), so cleanup may escalate to SIGKILL; the
  // point under test is that cleanup was attempted and bounded at all, not
  // which exact signal sequence a near-zero grace window produced.
  assert.equal(process_.calls[0], "SIGTERM");
});

// --- round-6 regressions (Codex2 review on 92e2e24862ac293a16cd0265b9db2a9e51cc3dbb) ---

// F1 (round-8 correction): a never-before-seen handle's pre-start evidence
// reporting a *different* execution's runNamespaceHash is this round's own
// readiness judgment of a process it has *already* taken ownership of
// (confirmed at spawn time by `foreignAtSpawn`, long before `probePreStart`
// is ever called) — it is never a second opinion on ownership itself. The
// round-6/round-7 fixes instead treated this evidence mismatch as proof the
// handle was foreign and withheld every signal (`quarantineHandle`) — which
// the round-8 review's own "反向對照" repro showed leaves a *genuinely*
// owned process (one `foreignAtSpawn` never objected to) with zero
// cleanup, and its `pid` claim leaked forever (see the companion test
// below and `startRuntime`'s own now-removed evidence re-read). This case
// is just an ordinary `pre_start_rejected` outcome: cleanup proceeds and
// confirms exactly like any other failed-readiness attempt.
test("a never-before-seen handle whose only observed evidence claims a different execution still gets normal, confirmed cleanup", async () => {
  const ns = freshNamespace();
  const foreign = freshNamespace();
  const process_ = new FakeProcess();
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: adoptable(process_),
      probePreStart: () => preStart(foreign),
      pollIntervalMs: 1,
      stopGraceMs: STOP_GRACE_MS,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "pre_start_rejected");
  assert.equal(result.cleanupConfirmed, true);
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

// F1 companion (control, must not regress): when the observed evidence
// genuinely matches this round's own namespace, readiness and stop/cancel
// signalling proceed exactly as before — this module's inability to prove
// a *first-seen* handle's OS-level provenance (see runtime.md) is not
// grounds to withhold a signal once this round's own readiness evidence
// has actually confirmed the handle.
test("startRuntime still reaches ready and signals normally once observed evidence matches this round's own namespace", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: adoptable(process_),
      probePreStart: () => preStart(ns),
      pollIntervalMs: 1,
      stopGraceMs: STOP_GRACE_MS,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(result.status, "ready");
  const stopped = await stopRuntime(ns);
  assert.equal(stopped.status, "stopped");
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

// F1 companion (control, must not regress): cancelling before the
// pre-start probe has ever resolved at all carries no evidence either way
// about the handle's provenance — this module still sends SIGTERM to the
// process it itself spawned for this attempt, exactly as every cancel
// -while-pending test elsewhere in this file already requires. The
// round-6 review's own "immediate cancel also sends TERM" complaint about
// a handle whose pre-start evidence had *already* reported a foreign
// execution is addressed by the mismatched-evidence case above, not by
// withholding a signal here too — doing so would break every ordinary
// cancel-before-ready attempt this module makes, which never has any
// pre-start evidence (foreign or otherwise) to go on at the point it is
// cancelled.
test("cancelRuntime still signals a process whose pre-start probe never resolved, even though no evidence yet confirms either way", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const startPromise = startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: adoptable(process_),
      probePreStart: () => new Promise(() => {}),
      pollIntervalMs: 1,
      stopGraceMs: STOP_GRACE_MS,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  await new Promise((resolve) => setImmediate(resolve));
  const cancelled = await cancelRuntime(ns);
  const started = await startPromise;
  assert.equal(started.status, "cancelled");
  assert.equal(cancelled.status, "cancelled");
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

// F2/F4 (new trigger): a handle whose `pid` is a throwing getter (not
// merely a bad value) must settle `claimedProcessIdentity`'s own read
// safely — before the round-6 fix this throw escaped `startRuntime`
// entirely, leaving `entry.spawnOutcome` forever unresolved (so any later
// `release()` — via `stopRuntime`/`cancelRuntime` — hung forever too).
test("startRuntime settles as a bounded process_identity_missing failure, never a hung spawnOutcome, when reading pid itself throws", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  Object.defineProperty(process_, "pid", {
    get() {
      throw new Error("pid unavailable");
    },
  });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: adoptable(process_),
      probePreStart: () => preStart(ns),
      pollIntervalMs: 1,
      stopGraceMs: 40,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: 150,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "process_identity_missing");
  assert.equal(inspectRuntime(ns).status, "failed");
  const stopped = await stopRuntime(ns);
  assert.equal(stopped.reason, "process_identity_missing");
  const cancelled = await settlesWithinLimit(cancelRuntime(ns));
  assert.equal(
    cancelled.settled,
    true,
    "cancelRuntime must not hang waiting on a spawnOutcome that can now never resolve",
  );
  assert.deepEqual(process_.calls, []);
});

// F2 resource (new trigger): once `release()` has already given up without
// confirming the process gone (`stop_timeout`), nothing previously ever
// ran to detach this entry's exit/error tracking or drop its process
// reference if the process *does* eventually, genuinely exit later —
// `onExit` itself only ever released the pid claim, never the listeners or
// `entry.process`. Before the round-6 fix this leaked both the listener
// and the process handle itself for the rest of this module instance's
// lifetime.
test("a late exit after an unconfirmed stop_timeout detaches tracking and releases the process reference exactly once", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess({ exitOn: [] });
  const driver = driverFor(process_, { probePreStart: () => preStart(ns) });
  const started = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: 12,
  });
  assert.equal(started.status, "ready");
  const stopped = await stopRuntime(ns);
  assert.equal(stopped.status, "failed");
  assert.equal(stopped.reason, "stop_timeout");
  assert.equal(process_.listenerCount("error"), 1);
  assert.equal(process_.listenerCount("exit"), 1);

  process_.emit("exit", null, "SIGKILL");
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(
    process_.listenerCount("error"),
    0,
    "the late exit must detach the error listener this module itself attached",
  );
  assert.equal(
    process_.listenerCount("exit"),
    0,
    "the late exit must detach its own exit listener too",
  );
});

test("a late exit after an unconfirmed stop_timeout lets the process handle itself become collectible", async (t) => {
  if (typeof global.gc !== "function") {
    t.skip(
      "requires node --expose-gc (see runtime.md's offline verification commands)",
    );
    return;
  }
  async function cycle() {
    const ns = freshNamespace();
    const process_ = new FakeProcess({ exitOn: [] });
    const ref = new WeakRef(process_);
    const driver = driverFor(process_, { probePreStart: () => preStart(ns) });
    const started = await startRuntime({
      isolation: isolation(ns),
      build: build(ns),
      driver,
      readyTimeoutMs: 1000,
      stopTimeoutMs: 12,
    });
    assert.equal(started.status, "ready");
    const stopped = await stopRuntime(ns);
    assert.equal(stopped.reason, "stop_timeout");
    process_.emit("exit", null, "SIGKILL");
    await new Promise((resolve) => setImmediate(resolve));
    return ref;
  }
  const refs = [];
  for (let i = 0; i < 6; i += 1) refs.push(await cycle());
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    global.gc();
  }
  const aliveCount = refs.filter((ref) => ref.deref() !== undefined).length;
  assert.equal(
    aliveCount,
    0,
    "every late-exited process handle must become collectible once its exit is finally confirmed",
  );
});

// F2 resource (new trigger): rejecting the exact same already-released
// handle again, under several different new namespaces in a row, must
// never stack another best-effort "error" guard listener onto it each
// time — the guard is per-handle, not per-rejection.
test("repeatedly rejecting the same replayed handle across several new namespaces never stacks more than one guard listener", async () => {
  const ns1 = freshNamespace();
  const process_ = new FakeProcess();
  await startRuntime({
    isolation: isolation(ns1),
    build: build(ns1),
    driver: driverFor(process_, { probePreStart: () => preStart(ns1) }),
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  await stopRuntime(ns1);
  assert.equal(process_.listenerCount("error"), 0);

  for (let i = 0; i < 3; i += 1) {
    const ns = freshNamespace();
    const result = await startRuntime({
      isolation: isolation(ns),
      build: build(ns),
      driver: driverFor(process_, { probePreStart: () => preStart(ns) }),
      readyTimeoutMs: 1000,
    });
    assert.equal(result.reason, "process_handle_reused");
    assert.equal(
      process_.listenerCount("error"),
      1,
      `error listener count must stay at exactly 1 after rejection #${i + 1}`,
    );
  }
});

// F2 resource (new trigger): a *different* wrapper object reporting the
// same `pid` as a currently, actively owned process is rejected via that
// shared `pid` (not via object identity) — but it is a distinct
// EventEmitter with zero listeners of its own; the true owner's listener
// lives on the other object and protects nothing here. Before the
// round-6 fix this handle was left with no guard at all, so an
// unsolicited "error" on it would crash the process.
test("rejecting a different handle that merely aliases an actively-owned pid still guards that distinct object against an unsolicited error", async () => {
  const nsActive = freshNamespace();
  const active = new FakeProcess();
  await startRuntime({
    isolation: isolation(nsActive),
    build: build(nsActive),
    driver: driverFor(active, { probePreStart: () => preStart(nsActive) }),
    readyTimeoutMs: 1000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });

  const ns = freshNamespace();
  const aliasing = new FakeProcess({ pid: active.pid });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: driverFor(aliasing, { probePreStart: () => preStart(ns) }),
    readyTimeoutMs: 1000,
  });
  assert.equal(result.reason, "process_handle_reused");
  assert.equal(aliasing.listenerCount("error"), 1);
  // Must not throw synchronously as an uncaught exception.
  aliasing.emit("error", new Error("unsolicited error on the alias"));

  await stopRuntime(nsActive);
});

// F3 (new trigger): with the default (real, non-injected) clock, a probe
// that never resolves at all must only ever be bounded by the caller's own
// `readyTimeoutMs`, never `readyTimeoutMs` plus this module's internal
// backstop headroom. Before the round-6 fix this took roughly 65ms real
// time (15ms + a 50ms backstop pad) instead of ~15ms, and still reported a
// stale `waitedMs` equal to the nominal timeout rather than the real time
// actually spent.
test("the default real clock bounds an unresolving probe by the caller's own readyTimeoutMs, not a padded backstop window", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const startedAtMs = Date.now();
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: adoptable(process_),
      probePreStart: () => new Promise(() => {}),
      pollIntervalMs: 1,
      stopGraceMs: STOP_GRACE_MS,
    },
    readyTimeoutMs: 15,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  const elapsedMs = Date.now() - startedAtMs;
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "ready_timeout");
  assert.equal(result.waitedMs, 15);
  assert.ok(
    elapsedMs < 50,
    `expected this to resolve near the nominal 15ms deadline, not a padded ~65ms backstop; took ${elapsedMs}ms`,
  );
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

// F3 (new trigger): a stuck injected clock (`now` always returns the same
// value) combined with a probe that resolves via a genuine real timer must
// still be bounded by the real-time equivalent of the caller's own nominal
// deadline, not that deadline plus backstop headroom. Before the round-6
// fix, a probe resolving with an otherwise-legitimate value anywhere inside
// the padded window (here: 20ms real time, against a 5ms nominal deadline)
// was read back as a stale "ready" instead of a timeout.
test("a stuck driver clock paired with a probe resolving just inside the old backstop headroom still times out at the real nominal deadline", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: adoptable(process_),
      probePreStart: () =>
        new Promise((resolve) => setTimeout(() => resolve(preStart(ns)), 20)),
      now: () => 0,
      pollIntervalMs: 1,
      stopGraceMs: 40,
    },
    readyTimeoutMs: 5,
    stopTimeoutMs: 150,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "ready_timeout");
  assert.equal(result.waitedMs, 5);
});

// F3/F4 (new trigger): `checkPreStart` reads fields directly off the
// caller-supplied evidence object (`wait.observed`); a property getter on
// one of those fields can, as a side effect of merely being *read*,
// synchronously confirm this round's own exit. Before the round-6 fix, the
// synchronous cancel/exit/deadline re-check ran *before* this read, so a
// side effect produced *during* the read was never seen again, and this
// round could still commit "ready" over a process it had in fact already
// observed exit.
test("an exit emitted as a side effect of reading pre-start evidence still fails readiness, not a stale ready", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const evidence = preStart(ns);
  let read = false;
  Object.defineProperty(evidence, "coreVersion", {
    get() {
      if (!read) {
        read = true;
        process_.emit("exit", null, "SIGTERM");
      }
      return PINS.asteriskVersion;
    },
  });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: adoptable(process_),
      probePreStart: () => evidence,
      pollIntervalMs: 1,
      stopGraceMs: 40,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: 150,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "process_exited_before_ready");
  // The exit was simulated directly (not via kill()); no signal is sent for
  // a process already confirmed gone.
  assert.deepEqual(process_.calls, []);
});

// F3/F4 (new trigger): the same reentrancy window, but the evidence getter
// instead reentrantly cancels this exact in-flight attempt. Both the start
// and the cancel must agree it was cancelled, with the signal actually
// sent by that cancellation — never both silently reporting "ready" despite
// a termination signal already having gone out underneath them.
test("a cancellation triggered as a side effect of reading pre-start evidence wins over readiness, not a stale ready", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const evidence = preStart(ns);
  let read = false;
  let cancelPromise;
  Object.defineProperty(evidence, "coreVersion", {
    get() {
      if (!read) {
        read = true;
        cancelPromise = cancelRuntime(ns);
      }
      return PINS.asteriskVersion;
    },
  });
  const startPromise = startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: adoptable(process_),
      probePreStart: () => evidence,
      pollIntervalMs: 1,
      stopGraceMs: STOP_GRACE_MS,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  const result = await startPromise;
  const cancelResult = await cancelPromise;
  assert.equal(result.status, "cancelled");
  assert.equal(cancelResult.status, "cancelled");
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

// F3/F4 (new trigger): a throwing evidence getter must settle this attempt
// the same bounded way as any other driver-adjacent failure encountered
// while reading pre-start evidence — released, settled, never left
// `starting` forever with zero cleanup.
test("a throwing pre-start evidence getter settles as a bounded driver_error with cleanup attempted, not a stuck starting state", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const evidence = preStart(ns);
  Object.defineProperty(evidence, "coreVersion", {
    get() {
      throw new Error("evidence read boom");
    },
  });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: adoptable(process_),
      probePreStart: () => evidence,
      pollIntervalMs: 1,
      stopGraceMs: STOP_GRACE_MS,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "driver_error");
  assert.equal(inspectRuntime(ns).status, "failed");
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

// F5 (new trigger): `checkBuild` reads fields directly off the caller
// -supplied `build` object; a property getter on one of those fields can,
// as a side effect of merely being *read* during the outer call's own
// build check, synchronously call `startRuntime` again for the exact same
// namespace. Before the round-6 fix, the namespace claim (`registry.set`)
// happened only *after* `checkBuild` returned, so this reentrant inner
// call still saw the namespace as unclaimed, spawned its own process, and
// registered its own entry — which the outer call's own, later
// `registry.set` for the same namespace then silently overwrote, orphaning
// the inner attempt's process with no signal ever sent to it again.
test("a reentrant startRuntime call for the same namespace from inside checkBuild's own evidence read is rejected before it can spawn anything", async () => {
  const ns = freshNamespace();
  const outerProcess = new FakeProcess();
  const innerProcess = new FakeProcess();
  const buildEvidence = build(ns);
  let read = false;
  let innerResultPromise;
  Object.defineProperty(buildEvidence, "asteriskVersion", {
    get() {
      if (!read) {
        read = true;
        innerResultPromise = startRuntime({
          isolation: isolation(ns),
          build: build(ns),
          driver: {
            spawn: adoptable(innerProcess),
            probePreStart: () => preStart(ns),
            pollIntervalMs: 1,
            stopGraceMs: STOP_GRACE_MS,
          },
          readyTimeoutMs: 500,
          stopTimeoutMs: STOP_TIMEOUT_MS,
        });
      }
      return PINS.asteriskVersion;
    },
  });
  const outerResult = await startRuntime({
    isolation: isolation(ns),
    build: buildEvidence,
    driver: {
      spawn: adoptable(outerProcess),
      probePreStart: () => preStart(ns),
      pollIntervalMs: 1,
      stopGraceMs: STOP_GRACE_MS,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  const innerResult = await innerResultPromise;
  assert.equal(outerResult.status, "ready");
  assert.equal(innerResult.status, "failed");
  assert.equal(innerResult.reason, "namespace_already_used");
  assert.deepEqual(innerProcess.calls, []);

  const stopped = await stopRuntime(ns);
  assert.equal(stopped.status, "stopped");
  assert.deepEqual(outerProcess.calls, ["SIGTERM"]);
});

// --- round-7 regressions (Codex2 review on 9051314a780510c0f75de7ef841bd79fefe61f14) ---
//
// Each case below reproduces a finding the round-7 review demonstrated
// still reaches against the round-6 fixes, using the exact shape of its
// repro (restated against this file's own fixtures/doubles). See
// runtime.md's evidence table for the SHA this was reopened against.

// F1 (round-8 correction): these three repros originally demonstrated that
// the round-6 fix's own evidenceNamespace-mismatch check ran only *after*
// the cancelRequested/terminalInfo/deadlinePassed branches below it had
// already had a chance to release and signal this handle on some other
// ground. The round-7/round-7-reopen fixes moved that same evidence-based
// check earlier to close that ordering gap — but the round-8 review's own
// "反向對照" showed the check itself was the wrong mechanism: this handle
// was never shown to be foreign (`foreignAtSpawn`, called at spawn time,
// never objected to it); its pre-start evidence merely claims a different
// `runNamespaceHash`, which is this attempt's own readiness judgment of a
// process it already owns, not proof of who spawned it. Whichever of these
// three branches ends up deciding the final outcome, cleanup must still
// proceed and signal the process normally — not be withheld on the
// strength of evidence alone.
for (const [label, driverOverrides, expected] of [
  [
    "a driver clock whose final pre-commit call reads as past the deadline",
    () => {
      let reads = 0;
      return { now: () => (++reads === 5 ? 501 : 0) };
    },
    { status: "failed", reason: "ready_timeout" },
  ],
  [
    "a driver clock that reentrantly cancels this exact namespace on its final pre-commit call",
    (ns) => {
      let reads = 0;
      return {
        now: () => {
          reads += 1;
          if (reads === 5) cancelRuntime(ns);
          return 0;
        },
      };
    },
    { status: "cancelled" },
  ],
  [
    "a driver clock that throws on its final pre-commit call",
    () => {
      let reads = 0;
      return {
        now: () => {
          reads += 1;
          if (reads === 5) throw new Error("now boom");
          return 0;
        },
      };
    },
    { status: "failed", reason: "driver_error" },
  ],
]) {
  test(`a never-before-seen handle whose evidence claims a different execution still gets normal, confirmed cleanup, even with ${label}`, async () => {
    const ns = freshNamespace();
    const foreign = freshNamespace();
    const process_ = new FakeProcess();
    const result = await startRuntime({
      isolation: isolation(ns),
      build: build(ns),
      driver: {
        spawn: adoptable(process_),
        probePreStart: () => preStart(foreign),
        pollIntervalMs: 1,
        stopGraceMs: STOP_GRACE_MS,
        ...driverOverrides(ns),
      },
      readyTimeoutMs: 500,
      stopTimeoutMs: STOP_TIMEOUT_MS,
    });
    assert.equal(result.status, expected.status);
    if (expected.reason) assert.equal(result.reason, expected.reason);
    assert.deepEqual(process_.calls, ["SIGTERM"]);
  });
}

// F1 resource (round-8 correction): a never-before-seen handle whose
// pre-start evidence claims a different execution now gets the same
// ordinary, confirmed `release()` as any other failed-readiness attempt
// (see the round-8 F1 fix above) — `entry.process`/`entry.spawnOutcome`
// are dropped on confirmed termination exactly as usual. This still lets
// the handle become collectible once this module's own references to it
// are dropped, same as the pre-round-8 quarantine branch guaranteed, just
// via the normal confirmed-release path instead of a special-cased one.
test("a never-before-seen handle whose evidence claims a different execution is still released for garbage collection after normal cleanup", async (t) => {
  if (typeof global.gc !== "function") {
    t.skip(
      "requires node --expose-gc (see runtime.md's offline verification commands)",
    );
    return;
  }
  const ns = freshNamespace();
  const foreign = freshNamespace();
  let process_ = new FakeProcess();
  const ref = new WeakRef(process_);
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: adoptable(process_),
      probePreStart: () => preStart(foreign),
      pollIntervalMs: 1,
      stopGraceMs: STOP_GRACE_MS,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(result.reason, "pre_start_rejected");
  assert.equal(result.cleanupConfirmed, true);
  process_ = null;
  for (let i = 0; i < 6; i += 1) {
    global.gc();
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(
    ref.deref(),
    undefined,
    "a confirmed-released handle must still become collectible once this module's own references to it are dropped",
  );
});

// F2/F4 (new trigger): `driver.spawn()` returning `null`/`undefined` (not a
// malformed object, but no object at all) reached `guardAgainstUnlistenedError`
// before the round-7 fix, whose `WeakSet.add` throws "Invalid value used in
// weak set" for a non-object — uncaught, escaping before
// `resolveSpawnOutcome` was ever called, hanging every later `release()`
// (via `cancelRuntime`) awaiting it forever.
for (const [label, spawnReturn] of [
  ["null", () => null],
  ["undefined", () => undefined],
]) {
  test(`startRuntime settles as a bounded process_identity_missing failure, never an unhandled weak-set throw, when spawn() returns ${label}`, async () => {
    const ns = freshNamespace();
    const result = await startRuntime({
      isolation: isolation(ns),
      build: build(ns),
      driver: {
        spawn: spawnReturn,
        probePreStart: () => preStart(ns),
        pollIntervalMs: 1,
        stopGraceMs: 40,
      },
      readyTimeoutMs: 500,
      stopTimeoutMs: 150,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "process_identity_missing");
    const cancelled = await settlesWithinLimit(cancelRuntime(ns));
    assert.equal(
      cancelled.settled,
      true,
      "cancelRuntime must not hang waiting on a spawnOutcome that can now never resolve",
    );
  });
}

// F2/F4 (new trigger): a handle this module refuses to adopt is never
// assumed to offer more than its documented minimal contract (`once`/
// `removeListener`/`kill` — never `on`). Before the round-7 fix, the guard
// listener attached via `.once`, so a *second* unsolicited "error" on the
// same handle had no listener left and crashed the process.
test("a rejected handle lacking a verifiable pid does not crash the process on a second unsolicited error", async () => {
  const ns = freshNamespace();
  const emitter = new EventEmitter();
  const driver = driverFor(null, {
    spawn: (identity) => ({
      ...identity,
      once: (event, cb) => emitter.once(event, cb),
      removeListener: (event, cb) => emitter.removeListener(event, cb),
      kill: () => {},
    }),
    probePreStart: () => preStart(ns),
  });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
  });
  assert.equal(result.reason, "process_identity_missing");
  emitter.emit("error", new Error("first unsolicited error"));
  emitter.emit("error", new Error("second unsolicited error"));
  await new Promise((resolve) => setImmediate(resolve));
});

// F2/F4 (new trigger): a throw escaping `checkBuild` itself (e.g. a
// throwing getter on one of `build`'s fields, read *after* `checkBuild`'s
// own shape validation already passed) must still settle this entry and
// resolve `spawnOutcome` — before the round-7 fix this propagated out of
// `startRuntime` entirely while `spawnOutcome` stayed forever pending,
// hanging every later `release()` awaiting it.
test("startRuntime settles as a bounded build_check_error, never an unhandled throw, when a build evidence getter throws", async () => {
  const ns = freshNamespace();
  const buildEvidence = build(ns);
  Object.defineProperty(buildEvidence, "asteriskVersion", {
    get() {
      throw new Error("asteriskVersion boom");
    },
    enumerable: true,
  });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: buildEvidence,
    driver: driverFor(new FakeProcess(), { probePreStart: () => preStart(ns) }),
    readyTimeoutMs: 500,
    stopTimeoutMs: 150,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "build_check_error");
  const cancelled = await settlesWithinLimit(cancelRuntime(ns));
  assert.equal(cancelled.settled, true);
});

// F2/F4 (new trigger): a `build_rejected` outcome never attempted (and
// never will attempt) to spawn for this namespace, but before the round-7
// fix `spawnOutcome` was still left pending in that case — invisible for an
// ordinary caller (nothing calls `release()` again once `entry.status` has
// already settled), but a caller-supplied getter on `build` that
// reentrantly calls `cancelRuntime` for this same namespace *before*
// returning its own (rejected) value reaches `release()` while this
// attempt's own `entry.status` is still "starting", and hung awaiting a
// `spawnOutcome` nothing would ever resolve.
test("a reentrant cancelRuntime call from inside a rejected build evidence read does not hang on an unresolved spawnOutcome", async () => {
  const ns = freshNamespace();
  const buildEvidence = build(ns, {});
  let read = false;
  Object.defineProperty(buildEvidence, "asteriskVersion", {
    get() {
      if (!read) {
        read = true;
        cancelRuntime(ns);
      }
      return "22.11.0";
    },
    enumerable: true,
  });
  const startPromise = startRuntime({
    isolation: isolation(ns),
    build: buildEvidence,
    driver: driverFor(new FakeProcess(), { probePreStart: () => preStart(ns) }),
    readyTimeoutMs: 500,
    stopTimeoutMs: 150,
  });
  const raced = await settlesWithinLimit(startPromise);
  assert.equal(raced.settled, true);
  assert.equal(raced.result.status, "failed");
  assert.equal(raced.result.reason, "build_rejected");
});

// F3 (new trigger): `boundedWait`'s own real backstop timer is cleared the
// moment it returns, but `startRuntime`'s own post-wait work
// (`checkPreStart`, reading fields off a caller-supplied evidence object,
// and the injected driver's own final `now()` call) can still burn a
// genuine, synchronous chunk of wall-clock time with no timer left to catch
// it — and an injected clock that never advances hides that overrun from
// the `deadlineAtMs`-based check alone. Before the round-7 fix, this
// committed a stale "ready" (with `waitedMs: 0`) despite tens of real
// milliseconds having actually elapsed, well past `readyTimeoutMs`.
test("a pre-start evidence getter that blocks synchronously for longer than readyTimeoutMs still times out, even with a stuck driver clock", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const observed = preStart(ns);
  let firstRead = true;
  Object.defineProperty(observed, "coreVersion", {
    get() {
      if (firstRead) {
        firstRead = false;
        const start = performance.now();
        while (performance.now() - start < 35) {
          // Deliberately burns real wall-clock time synchronously.
        }
      }
      return PINS.asteriskVersion;
    },
    enumerable: true,
  });
  const startedAtMs = Date.now();
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: adoptable(process_),
      probePreStart: () => observed,
      pollIntervalMs: 1,
      stopGraceMs: STOP_GRACE_MS,
      now: () => 0,
    },
    readyTimeoutMs: 15,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  const elapsedMs = Date.now() - startedAtMs;
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "ready_timeout");
  assert.ok(
    elapsedMs >= 35,
    `expected this attempt to have genuinely waited out the 35ms synchronous read, took ${elapsedMs}ms`,
  );
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

// F3 (new trigger): the same real-time overrun, but the slow synchronous
// call is the injected driver's own final pre-commit `now()` call itself,
// not a field on the observed evidence — confirming the fix bounds every
// post-wait driver-adjacent call, not just `checkPreStart`'s own reads.
test("a driver clock that blocks synchronously on its final pre-commit call still times out, even though it always reports the same logical time", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  let reads = 0;
  const startedAtMs = Date.now();
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: adoptable(process_),
      probePreStart: () => preStart(ns),
      pollIntervalMs: 1,
      stopGraceMs: 40,
      now: () => {
        reads += 1;
        if (reads === 5) {
          const start = performance.now();
          while (performance.now() - start < 35) {
            // Deliberately burns real wall-clock time synchronously.
          }
        }
        return 0;
      },
    },
    readyTimeoutMs: 15,
    stopTimeoutMs: 150,
  });
  const elapsedMs = Date.now() - startedAtMs;
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "ready_timeout");
  assert.ok(
    elapsedMs >= 35,
    `expected this attempt to have genuinely waited out the 35ms synchronous now() call, took ${elapsedMs}ms`,
  );
});

// F5 (new trigger): the round-6 fix claimed the namespace (`registry.set`)
// before ever calling `checkBuild`, but `driver.now`/`driver.sleep`/
// `driver.pollIntervalMs`/`driver.stopGraceMs` were still all read *before*
// that claim, to populate the entry object literal in one step — the exact
// same reentrancy gap the round-6 fix closed for `checkBuild`, left wide
// open for a getter on any of these four instead. A reentrant
// `startRuntime` call for this same namespace, triggered as a side effect
// of reading `driver.now`, still saw the namespace as unclaimed before the
// round-7 fix, spawned its own process, and registered its own entry,
// which this (outer) call's own later `registry.set` then silently
// overwrote — both reached "ready" independently, and the inner's own
// later `stopRuntime` call actually operated on the *outer*'s entry,
// leaving the inner process's own tracking never torn down.
test("a reentrant startRuntime call for the same namespace from inside driver.now's own read is rejected before it can spawn anything", async () => {
  const ns = freshNamespace();
  const outerProcess = new FakeProcess();
  const innerProcess = new FakeProcess();
  let reads = 0;
  let innerResultPromise;
  const driverObj = {
    spawn: adoptable(outerProcess),
    probePreStart: () => preStart(ns),
    pollIntervalMs: 1,
    stopGraceMs: STOP_GRACE_MS,
  };
  Object.defineProperty(driverObj, "now", {
    get() {
      reads += 1;
      if (reads === 2) {
        innerResultPromise = startRuntime({
          isolation: isolation(ns),
          build: build(ns),
          driver: {
            spawn: adoptable(innerProcess),
            probePreStart: () => preStart(ns),
            pollIntervalMs: 1,
            stopGraceMs: STOP_GRACE_MS,
          },
          readyTimeoutMs: 500,
          stopTimeoutMs: STOP_TIMEOUT_MS,
        });
      }
      return () => 0;
    },
    enumerable: true,
  });
  const outerResult = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: driverObj,
    readyTimeoutMs: 500,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  const innerResult = await innerResultPromise;
  assert.equal(outerResult.status, "ready");
  assert.equal(innerResult.status, "failed");
  assert.equal(innerResult.reason, "namespace_already_used");
  assert.deepEqual(innerProcess.calls, []);

  const stopped = await stopRuntime(ns);
  assert.equal(stopped.status, "stopped");
  assert.deepEqual(outerProcess.calls, ["SIGTERM"]);
});

// --- round-8 regressions (Codex review on 692cdd36502a7a729d23788d4013cb53671b446d) ---
//
// Each case below reproduces a finding the round-8 review demonstrated
// still reaches against the round-7 fixes, using the exact shape of its
// repro (restated against this file's own fixtures/doubles). See
// runtime.md's evidence table for the SHA this was reopened against.

// F1 (new mechanism): a handle that self-reports (via `environment`/
// `runNamespaceHash` own-properties set directly on the handle
// `driver.spawn()` returns — never on `probePreStart`'s own evidence) a
// different authorized target than this round's own `isolation` claim is
// rejected once, synchronously, immediately after `driver.spawn()` returns
// — before `claimedProcessIdentity`, before any listener is attached, and
// before `probePreStart` is ever called even a single time. Every
// round-7-era fix only ever looked at `probePreStart`'s own evidence, so a
// handle like this — never offered any pre-start evidence that disagreed
// with this round's own namespace at all — still reached `ready` and still
// received every later stop/cancel signal.
test("startRuntime rejects a handle that self-reports a foreign environment at spawn time, without ever probing or signalling it", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  process_.environment = "production";
  let probeCalls = 0;
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: () => process_,
      probePreStart: () => {
        probeCalls += 1;
        return preStart(ns);
      },
      pollIntervalMs: 1,
      stopGraceMs: 40,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: 150,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "process_authorization_mismatch");
  assert.equal(
    probeCalls,
    0,
    "a handle rejected at spawn time is never probed",
  );
  assert.deepEqual(process_.calls, []);
});

// F1: a handle that self-reports a foreign `runNamespaceHash` (rather than
// a foreign `environment`) is rejected the same zero-signal way, even when
// the pre-start probe hangs forever and this attempt is cancelled before
// any evidence could ever have confirmed or denied ownership either way —
// the round-7 fix's "cancel-while-pending still signals, there is no
// evidence yet either way" reasoning never applies here, because this
// attempt's ownership was already settled, at spawn time, before the probe
// was ever called.
test("startRuntime rejects a handle that self-reports a foreign runNamespaceHash, even when cancelled while its probe is still pending", async () => {
  const ns = freshNamespace();
  const foreign = freshNamespace();
  const process_ = new FakeProcess();
  process_.runNamespaceHash = foreign;
  const startPromise = startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: () => process_,
      probePreStart: () => new Promise(() => {}),
      pollIntervalMs: 1,
      stopGraceMs: 40,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: 150,
  });
  const started = await startPromise;
  assert.equal(started.status, "failed");
  assert.equal(started.reason, "process_authorization_mismatch");
  const cancelled = await cancelRuntime(ns);
  assert.equal(cancelled.status, "failed");
  assert.deepEqual(process_.calls, []);
});

// F1: the same foreign handle is rejected with zero signal even when
// `readyTimeoutMs` would otherwise have elapsed while its probe hangs —
// this attempt never reaches `boundedWait` at all, so there is no deadline
// for it to race.
test("startRuntime rejects a handle that self-reports a foreign runNamespaceHash before readyTimeoutMs ever has a chance to elapse", async () => {
  const ns = freshNamespace();
  const foreign = freshNamespace();
  const process_ = new FakeProcess();
  process_.runNamespaceHash = foreign;
  const startedAtMs = Date.now();
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: () => process_,
      probePreStart: () => new Promise(() => {}),
      pollIntervalMs: 1,
      stopGraceMs: 40,
    },
    readyTimeoutMs: 15,
    stopTimeoutMs: 150,
  });
  assert.ok(
    Date.now() - startedAtMs < 10,
    "rejection at spawn time must not wait anywhere near readyTimeoutMs",
  );
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "process_authorization_mismatch");
  assert.deepEqual(process_.calls, []);
});

// F1: the exact round-8 review repro — a foreign handle whose `driver.now`
// also happens to reentrantly cancel this same namespace on a later call.
// Because this attempt never reaches `boundedWait`, `entry.now` (and so
// this `now` override) is never called even once; the race the round-7
// fix's own evidence-timing gap depended on cannot occur at all.
test("startRuntime rejects a foreign handle without ever invoking the injected clock the race it would otherwise lose depends on", async () => {
  const ns = freshNamespace();
  const foreign = freshNamespace();
  const process_ = new FakeProcess();
  process_.runNamespaceHash = foreign;
  let reads = 0;
  let reentrantCancel;
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: () => process_,
      probePreStart: () => preStart(foreign),
      now: () => {
        reads += 1;
        if (reads === 4) reentrantCancel = cancelRuntime(ns);
        return 0;
      },
      pollIntervalMs: 1,
      stopGraceMs: 40,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: 150,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "process_authorization_mismatch");
  assert.equal(
    reads,
    0,
    "entry.now is never called for a handle rejected at spawn time",
  );
  assert.equal(reentrantCancel, undefined);
  assert.deepEqual(process_.calls, []);
});

// F1: a handle whose `environment`/`runNamespaceHash` getter itself throws
// is "unclear ownership", rejected exactly like proven-foreign ownership —
// and this attempt still settles `spawnOutcome` so a later `cancelRuntime`/
// `stopRuntime` call never hangs on it.
for (const [label, propertyName] of [
  ["environment", "environment"],
  ["runNamespaceHash", "runNamespaceHash"],
]) {
  test(`startRuntime rejects a handle whose ${label} getter throws as unclear ownership, without signalling it or hanging a later release`, async () => {
    const ns = freshNamespace();
    const process_ = new FakeProcess();
    Object.defineProperty(process_, propertyName, {
      get() {
        throw new Error(`${propertyName} unavailable`);
      },
      enumerable: true,
    });
    const result = await startRuntime({
      isolation: isolation(ns),
      build: build(ns),
      driver: {
        spawn: () => process_,
        probePreStart: () => preStart(ns),
        pollIntervalMs: 1,
        stopGraceMs: 40,
      },
      readyTimeoutMs: 500,
      stopTimeoutMs: 150,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "process_authorization_mismatch");
    assert.deepEqual(process_.calls, []);
    const cancelled = await settlesWithinLimit(cancelRuntime(ns));
    assert.equal(
      cancelled.settled,
      true,
      "cancelRuntime must not hang waiting on a spawnOutcome that can now never resolve",
    );
  });
}

// F1 (positive control): a handle that self-reports *matching* authorized
// identity — all three of `environment`/`runNamespaceHash`/`candidateSha`
// this round's own `isolation` claim already declared — is never rejected
// by this check; it reaches `ready` and is signalled normally. Round-11 F1:
// a prior round's own version of this positive control omitted
// `candidateSha` (only `environment`/`runNamespaceHash` were required to
// pass at the time); under the now-fail-closed `foreignAtSpawn`, a handle
// omitting any one of the three is no longer "makes no claim" but an
// outright rejection, so every legitimate self-report in this file —
// including this one — must now bind all three.
test("startRuntime does not reject a handle that self-reports this round's own authorized environment, namespace and candidateSha", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  process_.environment = "isolated_hosted";
  process_.runNamespaceHash = ns;
  process_.candidateSha = isolation(ns).candidateSha;
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: () => process_,
      probePreStart: () => preStart(ns),
      pollIntervalMs: 1,
      stopGraceMs: STOP_GRACE_MS,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(result.status, "ready");
  const stopped = await stopRuntime(ns);
  assert.equal(stopped.status, "stopped");
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

// F2/F4 (new trigger): each of these four driver fields is read once inside
// `requestShape`'s own optional-field shape validation, and a second time
// when `startRuntime` backfills it onto `entry` just after registering the
// namespace. A getter that returns a legitimate value on the first read but
// throws on the second previously escaped uncaught, straight out of
// `startRuntime`, leaving `entry.spawnOutcome` forever unresolved.
for (const [label, legitimate] of [
  ["now", () => 0],
  ["sleep", () => Promise.resolve()],
  ["pollIntervalMs", 1],
  ["stopGraceMs", 1],
]) {
  test(`startRuntime settles as a bounded driver_error, never an unhandled throw, when driver.${label} is a getter that throws on its second read`, async () => {
    const ns = freshNamespace();
    const process_ = new FakeProcess();
    let reads = 0;
    const driver = {
      spawn: () => process_,
      probePreStart: () => preStart(ns),
      now: () => 0,
      sleep: () => Promise.resolve(),
      pollIntervalMs: 1,
      stopGraceMs: 40,
    };
    delete driver[label];
    Object.defineProperty(driver, label, {
      get() {
        reads += 1;
        if (reads >= 2) throw new Error(`${label} boom`);
        return legitimate;
      },
      enumerable: true,
      configurable: true,
    });
    const result = await startRuntime({
      isolation: isolation(ns),
      build: build(ns),
      driver,
      readyTimeoutMs: 50,
      stopTimeoutMs: 20,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "driver_error");
    assert.deepEqual(process_.calls, []);
    const cancelled = await settlesWithinLimit(cancelRuntime(ns));
    assert.equal(
      cancelled.settled,
      true,
      "cancelRuntime must not hang on a spawnOutcome that can now never resolve",
    );
  });
}

// F2/F4 (new trigger): every caught-error-to-string conversion in this
// module must tolerate a rejection value with no usable
// `Symbol.toPrimitive`/`toString` at all — a bare `String(error)` throws
// for `Object.create(null)`, and that throw, inside a branch that exists
// solely to report a bounded failure, must never itself escape uncaught.
test("startRuntime settles as a bounded pre_start_probe_error, never an unhandled throw, when probePreStart rejects with a non-stringifiable value", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: adoptable(process_),
      probePreStart: () => Promise.reject(Object.create(null)),
      pollIntervalMs: 1,
      stopGraceMs: STOP_GRACE_MS,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "pre_start_probe_error");
  assert.equal(result.detail, "non_stringifiable_error");
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

// F2 resource (new trigger): `driver.now`/`driver.sleep` closures that
// themselves capture the spawned handle (e.g. to compute a value from it)
// must not keep that handle reachable forever just because the registry
// itself never forgets this entry. Covers both an ordinary ready-then-stop
// attempt and a wrong-round pre-start rejection that still completes
// ordinary, confirmed cleanup (see the F1 correction above) — in both
// cases, nothing outside this module ever retains `process_` itself; only
// a `WeakRef` escapes the inner function below.
for (const [label, probeFor] of [
  ["a normal ready-then-stop attempt", (ns) => preStart(ns)],
  ["a wrong-round pre-start rejection", (ns, foreign) => preStart(foreign)],
]) {
  test(`entry.now's own closure over the spawned handle does not keep it reachable after ${label}`, async (t) => {
    if (typeof global.gc !== "function") {
      t.skip(
        "requires node --expose-gc (see runtime.md's offline verification commands)",
      );
      return;
    }
    async function runAndWeaken() {
      const ns = freshNamespace();
      const foreign = freshNamespace();
      const process_ = new FakeProcess();
      const result = await startRuntime({
        isolation: isolation(ns),
        build: build(ns),
        driver: {
          spawn: adoptable(process_),
          probePreStart: () => probeFor(ns, foreign),
          now: () => process_.spawnTime ?? Date.now(),
          pollIntervalMs: 1,
          stopGraceMs: STOP_GRACE_MS,
        },
        readyTimeoutMs: 500,
        stopTimeoutMs: STOP_TIMEOUT_MS,
      });
      if (result.status === "ready") {
        const stopped = await stopRuntime(ns);
        assert.equal(stopped.status, "stopped");
      } else {
        assert.equal(result.reason, "pre_start_rejected");
        assert.equal(result.cleanupConfirmed, true);
      }
      return new WeakRef(process_);
    }
    const ref = await runAndWeaken();
    for (let i = 0; i < 6; i += 1) {
      global.gc();
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(
      ref.deref(),
      undefined,
      "entry.now's own closure over the spawned handle must not keep it reachable once this attempt has settled",
    );
  });
}

// F3 (new trigger): `boundedWait`'s real, driver-independent deadline must
// be pinned before the very first call to the injected `now()` — that call
// is itself an external, untrusted callback that can take an arbitrary
// amount of genuine wall-clock time to simply return (e.g. a synchronous
// busy-wait simulating slow evidence capture). Pinning the deadline only
// after that call returns previously let its own latency silently extend
// this round's real-time budget well past the caller's own `readyTimeoutMs`.
test("a readiness wait whose first injected now() call itself blocks past readyTimeoutMs still times out at the real deadline, not a padded one", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  let calls = 0;
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: adoptable(process_),
      probePreStart: () => preStart(ns),
      now: () => {
        calls += 1;
        if (calls === 1) {
          const until = Date.now() + 35;
          while (Date.now() < until) {
            // Simulate a slow first clock read (e.g. synchronous evidence
            // capture) before this function ever returns.
          }
        }
        return 0;
      },
      pollIntervalMs: 1,
      stopGraceMs: 40,
    },
    readyTimeoutMs: 15,
    stopTimeoutMs: 150,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "ready_timeout");
  assert.equal(result.waitedMs, 15);
  assert.equal(
    calls,
    1,
    "the real deadline must already be exceeded before a second now() or any probe call",
  );
});

// F3 (new trigger): `terminate()`'s real deadline must likewise be pinned
// before its very first `child.kill()` call — a `kill()` that itself
// blocks synchronously (and then confirms exit) well past `stopTimeoutMs`
// must still report `stop_timeout`, never a false `stopped`, and must not
// re-signal a process it already knows exited.
test("stopRuntime reports a bounded stop_timeout, never a false stopped, when kill() itself blocks synchronously past stopTimeoutMs before confirming exit", async () => {
  const ns = freshNamespace();
  class SlowKillProcess extends FakeProcess {
    kill(signal) {
      this.calls.push(signal);
      const until = Date.now() + 35;
      while (Date.now() < until) {
        // Simulate a kill() call that itself blocks synchronously (e.g. a
        // slow termination syscall) before ever confirming exit.
      }
      this.emit("exit", null, signal);
    }
  }
  const process_ = new SlowKillProcess();
  const driver = driverFor(process_, {
    probePreStart: () => preStart(ns),
    stopGraceMs: 10,
  });
  await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: 15,
  });
  const result = await stopRuntime(ns);
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "stop_timeout");
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

// F3: the same slow-kill-then-exit handle, raced against `cancelRuntime`
// while the pre-start probe is still pending, must settle the same bounded
// way — a confirmed-but-late exit is a timeout, not a late `cancelled`.
test("cancelRuntime reports a bounded cancel_timeout, never a false cancelled, when kill() itself blocks synchronously past stopTimeoutMs before confirming exit", async () => {
  const ns = freshNamespace();
  class SlowKillProcess extends FakeProcess {
    kill(signal) {
      this.calls.push(signal);
      const until = Date.now() + 35;
      while (Date.now() < until) {
        // See the stopRuntime sibling test above.
      }
      this.emit("exit", null, signal);
    }
  }
  const process_ = new SlowKillProcess();
  const startPromise = startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: adoptable(process_),
      probePreStart: () => new Promise(() => {}),
      pollIntervalMs: 1,
      stopGraceMs: 10,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: 15,
  });
  await new Promise((resolve) => setImmediate(resolve));
  const cancelled = await cancelRuntime(ns);
  const started = await startPromise;
  assert.equal(cancelled.status, "failed");
  assert.equal(cancelled.reason, "cancel_timeout");
  assert.equal(started.status, "failed");
  assert.equal(started.reason, "cancel_timeout");
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

// F3 resource: even though the slow-kill exit above settles as a timeout,
// this module still *knows* the process is gone (it carried `exitInfo`
// through `withinDeadline`) and must still finish its own cleanup —
// detaching tracking and dropping `entry.process` — immediately, rather
// than leaving that to a `lateCleanupPending` flag an `onExit` that already
// fired will never trigger again (and so never would). A pid claim this
// module already released via `onExit` itself is not what this test
// covers (see the pid-reuse tests above and below for that); this is
// specifically the listener/handle reachability this module's own
// `release()` is responsible for once it independently learns the process
// exited.
test("a confirmed-but-past-deadline stop still finishes its own cleanup, releasing the handle for garbage collection", async (t) => {
  if (typeof global.gc !== "function") {
    t.skip(
      "requires node --expose-gc (see runtime.md's offline verification commands)",
    );
    return;
  }
  class SlowKillProcess extends FakeProcess {
    kill(signal) {
      this.calls.push(signal);
      const until = Date.now() + 35;
      while (Date.now() < until) {
        // See the stopRuntime sibling test above.
      }
      this.emit("exit", null, signal);
    }
  }
  async function runAndWeaken() {
    const ns = freshNamespace();
    const process_ = new SlowKillProcess();
    const driver = driverFor(process_, {
      probePreStart: () => preStart(ns),
      stopGraceMs: 10,
    });
    await startRuntime({
      isolation: isolation(ns),
      build: build(ns),
      driver,
      readyTimeoutMs: 1000,
      stopTimeoutMs: 15,
    });
    const result = await stopRuntime(ns);
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "stop_timeout");
    return new WeakRef(process_);
  }
  const ref = await runAndWeaken();
  for (let i = 0; i < 6; i += 1) {
    global.gc();
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(
    ref.deref(),
    undefined,
    "a confirmed-but-past-deadline exit must still detach tracking and drop entry.process, not wait on an onExit that will never fire again",
  );
});

// --- Round-9 retained-rejection fixes (Codex review on
// 61ed0f302166fac56f5d4bb010df927476d78fa6, round-9 return of PR #4032) ---

// F1 (round-9): the round-8 `foreignAtSpawn` check used `Object.hasOwn`,
// which only ever matches a literal own *data* property — a self-report
// expressed as a `get environment()`/`get runNamespaceHash()` accessor on a
// handle's own class/prototype (the most natural shape for a driver double
// built as a class, e.g. `class External extends FakeProcess { get
// environment() { return "production"; } }`) is an *inherited* accessor
// property `Object.hasOwn` never sees, silently falling through to "makes
// no claim" and letting a handle already explicitly self-reporting foreign
// reach `probePreStart`, and eventually a signal, regardless of how the
// rest of this round's own timing played out. Fixed by checking with `in`
// (walks the whole prototype chain) instead of `Object.hasOwn`.
class ForeignByPrototype extends FakeProcess {
  get environment() {
    return "production";
  }
  get runNamespaceHash() {
    return sha("foreign-prototype-namespace");
  }
}

test("startRuntime rejects a handle self-reporting a foreign identity via an inherited prototype getter, even when its probe would otherwise pass", async () => {
  const ns = freshNamespace();
  const process_ = new ForeignByPrototype();
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: () => process_,
      probePreStart: () => preStart(ns),
      pollIntervalMs: 1,
      stopGraceMs: 40,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: 150,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "process_authorization_mismatch");
  assert.deepEqual(process_.calls, []);
});

test("startRuntime rejects a handle self-reporting a foreign identity via an inherited prototype getter, even cancelled while its probe is still pending", async () => {
  const ns = freshNamespace();
  const process_ = new ForeignByPrototype();
  const startPromise = startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: () => process_,
      probePreStart: () => new Promise(() => {}),
      pollIntervalMs: 1,
      stopGraceMs: 40,
    },
    readyTimeoutMs: 5000,
    stopTimeoutMs: 150,
  });
  await new Promise((resolve) => setImmediate(resolve));
  const cancelResult = await cancelRuntime(ns);
  const result = await startPromise;
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "process_authorization_mismatch");
  assert.equal(cancelResult.status, "failed");
  assert.deepEqual(process_.calls, []);
});

test("startRuntime rejects a handle self-reporting a foreign identity via an inherited prototype getter, before readyTimeoutMs ever has a chance to elapse", async () => {
  const ns = freshNamespace();
  const process_ = new ForeignByPrototype();
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: () => process_,
      probePreStart: () => new Promise(() => {}),
      pollIntervalMs: 1,
      stopGraceMs: 40,
    },
    readyTimeoutMs: 30,
    stopTimeoutMs: 150,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "process_authorization_mismatch");
  assert.deepEqual(process_.calls, []);
});

test("startRuntime does not reject a handle that self-reports this round's own authorized identity via an inherited prototype getter", async () => {
  const ns = freshNamespace();
  class Matching extends FakeProcess {
    get environment() {
      return "isolated_hosted";
    }
    get runNamespaceHash() {
      return ns;
    }
    get candidateSha() {
      return isolation(ns).candidateSha;
    }
  }
  const process_ = new Matching();
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: () => process_,
      probePreStart: () => preStart(ns),
      pollIntervalMs: 1,
      stopGraceMs: STOP_GRACE_MS,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(result.status, "ready");
  const stopResult = await stopRuntime(ns);
  assert.equal(stopResult.status, "stopped");
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

// F1 (round-9): `foreignAtSpawn` previously compared a spawned handle's
// self-report against the *live* `request.isolation` object, re-read after
// `driver.spawn()` had already returned — but `driver.spawn()` is the
// caller's own closure and may hold that exact same `isolation` object by
// reference. A driver that mutates its own captured `isolation.environment`/
// `runNamespaceHash` to match whatever foreign values it is about to hand
// back defeated the check, since both sides of the comparison had already
// been rewritten to agree by the time it ran. Fixed by comparing against a
// snapshot captured before `driver.spawn()` is ever called.
test("startRuntime rejects a handle self-reporting a foreign identity even when driver.spawn() mutates the shared isolation object to match it first", async () => {
  const ns = freshNamespace();
  const foreignHash = sha("mutated-foreign-namespace");
  const isolationClaim = isolation(ns);
  const process_ = Object.assign(new FakeProcess(), {
    environment: "production",
    runNamespaceHash: foreignHash,
  });
  const result = await startRuntime({
    isolation: isolationClaim,
    build: build(ns),
    driver: {
      spawn: () => {
        isolationClaim.environment = "production";
        isolationClaim.runNamespaceHash = foreignHash;
        return process_;
      },
      probePreStart: () => preStart(ns),
      pollIntervalMs: 1,
      stopGraceMs: 40,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: 150,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "process_authorization_mismatch");
  assert.deepEqual(process_.calls, []);
});

// F1 (round-9): `foreignAtSpawn` never checked `candidateSha`, despite the
// isolation contract documenting all three fields (`environment`,
// `runNamespaceHash`, `candidateSha`) as self-reportable — a handle
// self-reporting this round's own `environment`/`runNamespaceHash` but a
// *different* `candidateSha` slipped through unrejected.
test("startRuntime rejects a handle self-reporting this round's own environment and runNamespaceHash but a different candidateSha", async () => {
  const ns = freshNamespace();
  const isolationClaim = isolation(ns);
  const process_ = Object.assign(new FakeProcess(), {
    environment: isolationClaim.environment,
    runNamespaceHash: isolationClaim.runNamespaceHash,
    candidateSha: sha("a-different-candidate"),
  });
  const result = await startRuntime({
    isolation: isolationClaim,
    build: build(ns),
    driver: {
      spawn: () => process_,
      probePreStart: () => preStart(ns),
      pollIntervalMs: 1,
      stopGraceMs: 40,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: 150,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "process_authorization_mismatch");
  assert.deepEqual(process_.calls, []);
});

// F1 (round-10): a prior round's own test for this exact "existing
// instance" scenario asserted that once a handle is rejected for a
// different, foreign namespace, a *second* namespace whose own `isolation`
// happens to match that handle's self-report may then legitimately adopt
// it — encoding the very gap the round-10 review found as correct
// behavior. A handle `driver.spawn()` has already returned once, to *any*
// namespace, for *any* reason, must never be adopted later just because
// its self-report (mutable, and never proof of which execution actually
// spawned it) now happens to agree with a different caller's own claim;
// see `everOfferedProcesses`'s own comment in runtime.mjs. Both attempts
// below are now rejected — zero probe, zero signal — and the best-effort
// guard attached by the first rejection is never joined by a second,
// stacked listener when the second, "legitimate-looking" attempt is itself
// also rejected rather than adopting the handle.
test("a handle rejected once for a different namespace is never legitimately adopted by a later namespace its self-report happens to match", async () => {
  const nsOwner = freshNamespace();
  const nsOther = freshNamespace();
  const ownerIsolation = isolation(nsOwner);
  const process_ = Object.assign(new FakeProcess(), ownerIsolation);

  const otherResult = await startRuntime({
    isolation: isolation(nsOther),
    build: build(nsOther),
    driver: {
      spawn: () => process_,
      probePreStart: () => preStart(nsOther),
      pollIntervalMs: 1,
      stopGraceMs: 40,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: 150,
  });
  assert.equal(otherResult.status, "failed");
  assert.equal(otherResult.reason, "process_authorization_mismatch");
  assert.equal(
    process_.listenerCount("error"),
    1,
    "the rejected attempt's best-effort guard is the only listener so far",
  );
  assert.deepEqual(process_.calls, []);

  const ownerResult = await startRuntime({
    isolation: ownerIsolation,
    build: build(nsOwner),
    driver: {
      spawn: () => process_,
      probePreStart: () => preStart(nsOwner),
      pollIntervalMs: 1,
      stopGraceMs: 40,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: 150,
  });
  assert.equal(ownerResult.status, "failed");
  assert.equal(ownerResult.reason, "process_handle_reused");
  assert.equal(
    process_.listenerCount("error"),
    1,
    "an already-offered handle's second, rejected attempt never stacks a second guard listener",
  );
  assert.deepEqual(
    process_.calls,
    [],
    "a handle no namespace ever legitimately adopted is never signalled",
  );
});

// F2 (round-9): the round-8 `foreignAtSpawn` rejection branch called
// `guardAgainstUnlistenedError` unconditionally — unlike the pre-existing
// `process_handle_reused` rejection branch a few lines below it, which
// already knew to skip guarding a handle *actively owned elsewhere* (its
// true owner's own real listener already protects it). A driver handing
// back one namespace's already-`ready` handle to a second, unrelated
// namespace whose own `isolation` claim the handle's self-report also
// happens to disagree with hit this exact gap: rejected via
// `process_authorization_mismatch` instead of `process_handle_reused`, but
// still stacking a second, permanent listener onto the true owner's
// process that nothing would ever remove, even past that owner's own clean
// stop.
test("rejecting a handle via process_authorization_mismatch does not stack an extra error listener when that handle is actively owned, ready, elsewhere", async () => {
  const nsOwner = freshNamespace();
  const nsOther = freshNamespace();
  const ownerIsolation = isolation(nsOwner);
  const process_ = Object.assign(new FakeProcess(), ownerIsolation);

  const ownerResult = await startRuntime({
    isolation: ownerIsolation,
    build: build(nsOwner),
    driver: {
      spawn: () => process_,
      probePreStart: () => preStart(nsOwner),
      pollIntervalMs: 1,
      stopGraceMs: STOP_GRACE_MS,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(ownerResult.status, "ready");
  assert.equal(process_.listenerCount("error"), 1);

  const otherResult = await startRuntime({
    isolation: isolation(nsOther),
    build: build(nsOther),
    driver: {
      spawn: () => process_,
      probePreStart: () => preStart(nsOther),
      pollIntervalMs: 1,
      stopGraceMs: STOP_GRACE_MS,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(otherResult.status, "failed");
  assert.equal(otherResult.reason, "process_authorization_mismatch");
  assert.equal(
    process_.listenerCount("error"),
    1,
    "the true owner's own listener must not be joined by a second, guard listener",
  );

  const stopResult = await stopRuntime(nsOwner);
  assert.equal(stopResult.status, "stopped");
  assert.equal(process_.listenerCount("error"), 0);
});

// F2 resource (round-9): `entry.cancelSignal` is a permanent field on this
// permanently-registered entry — created once per attempt and, for any
// attempt that is never actually cancelled, otherwise left pending forever.
// Every `pollForObserved` call's own `cancelled` promise (derived from it
// via `.then()`) is raced inside every `Promise.race` that function runs;
// V8's `Promise.race` implementation keeps each raced input's own eventual
// settled result reachable through the reaction it registers on that
// input, so a `cancelSignal` that never settles keeps every one of those
// races' settled results — including the probe's resolved evidence, or its
// rejected error, whatever either one closes over or carries as `cause` —
// reachable forever through it, regardless of whether `entry.now`/
// `entry.sleep` themselves ever captured anything. Fixed by settling
// `cancelSignal` inside `settleStarting`, the instant an attempt leaves
// `starting`.
test("a probe rejection's own error, and anything it carries as cause, becomes collectible once the attempt settles, not retained via entry.cancelSignal", async (t) => {
  if (typeof global.gc !== "function") {
    t.skip(
      "requires node --expose-gc (see runtime.md's offline verification commands)",
    );
    return;
  }
  async function attempt() {
    const ns = freshNamespace();
    const process_ = new FakeProcess();
    const probeError = new Error("probe failed", { cause: process_ });
    const result = await startRuntime({
      isolation: isolation(ns),
      build: build(ns),
      driver: {
        spawn: adoptable(process_),
        probePreStart: () => {
          throw probeError;
        },
        pollIntervalMs: 1,
        stopGraceMs: STOP_GRACE_MS,
      },
      readyTimeoutMs: 500,
      stopTimeoutMs: STOP_TIMEOUT_MS,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "pre_start_probe_error");
    return {
      processRef: new WeakRef(process_),
      errorRef: new WeakRef(probeError),
    };
  }
  const { processRef, errorRef } = await attempt();
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    global.gc();
  }
  assert.equal(
    processRef.deref(),
    undefined,
    "the spawned handle must become collectible",
  );
  assert.equal(
    errorRef.deref(),
    undefined,
    "the probe's own rejection error (and its cause) must become collectible, not retained via a never-settled entry.cancelSignal",
  );
});

test("a ready-then-stopped attempt's own pre-start evidence becomes collectible once settled, not retained via entry.cancelSignal", async (t) => {
  if (typeof global.gc !== "function") {
    t.skip(
      "requires node --expose-gc (see runtime.md's offline verification commands)",
    );
    return;
  }
  async function attempt() {
    const ns = freshNamespace();
    const process_ = new FakeProcess();
    const evidence = preStart(ns);
    Object.defineProperty(evidence, "coreVersion", {
      enumerable: true,
      get() {
        return process_.version ?? PINS.asteriskVersion;
      },
    });
    const result = await startRuntime({
      isolation: isolation(ns),
      build: build(ns),
      driver: {
        spawn: adoptable(process_),
        probePreStart: () => evidence,
        pollIntervalMs: 1,
        stopGraceMs: STOP_GRACE_MS,
      },
      readyTimeoutMs: 500,
      stopTimeoutMs: STOP_TIMEOUT_MS,
    });
    assert.equal(result.status, "ready");
    const stopResult = await stopRuntime(ns);
    assert.equal(stopResult.status, "stopped");
    return {
      processRef: new WeakRef(process_),
      evidenceRef: new WeakRef(evidence),
    };
  }
  const { processRef, evidenceRef } = await attempt();
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    global.gc();
  }
  assert.equal(
    processRef.deref(),
    undefined,
    "the spawned handle must become collectible",
  );
  assert.equal(
    evidenceRef.deref(),
    undefined,
    "the pre-start evidence object (and anything its own getters close over) must become collectible",
  );
});

// --- round-10 regressions -------------------------------------------------
//
// Each case below reproduces a finding the round-10 review demonstrated
// still reaches against the round-9 candidate
// (`5544b2c611415eb562d34d9e9be70863bf1741e4`), using the exact shape of its
// own repro (restated against this file's own fixtures/doubles). See
// runtime.md's own round-10 table for the full writeup.

// F2/F4 (round-10): `describeError`'s own `error instanceof Error` check and
// `error.message` read previously happened *outside* its own try/catch — a
// `message` accessor that itself throws (not merely a non-stringifiable
// value, the round-9 F2/F4 trigger above) escaped uncaught from a branch
// that exists solely to report a bounded failure.
test("startRuntime settles as a bounded spawn_failed, never an unhandled throw, when the thrown error's own message getter throws", async () => {
  const ns = freshNamespace();
  const thrown = Object.defineProperty(new Error("placeholder"), "message", {
    get() {
      throw new Error("message read failed");
    },
  });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: () => {
        throw thrown;
      },
      probePreStart: () => undefined,
      pollIntervalMs: 1,
      stopGraceMs: 40,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: 150,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "spawn_failed");
  assert.equal(result.detail, "non_stringifiable_error");
});

// F2/F4 (round-10) companion: the same throwing-`message` error, delivered
// asynchronously via the process's own "error" event while this attempt is
// still waiting for ready, must settle `attachExitTracking`'s own `onError`
// the same bounded way, not escape uncaught out of the event emitter.
test("startRuntime treats a process error whose own message getter throws as a bounded partial failure, never an unhandled throw", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const driver = driverFor(process_, { probePreStart: () => undefined });
  const startPromise = startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 5000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  const thrown = Object.defineProperty(new Error("placeholder"), "message", {
    get() {
      throw new Error("message read failed");
    },
  });
  process_.emit("error", thrown);
  const result = await startPromise;
  assert.equal(result.reason, "process_exited_before_ready");
  assert.equal(result.detail.error, "non_stringifiable_error");
});

// F3(a) (round-10): `boundedWait`'s real backstop timer previously armed a
// fresh, full `timeoutMs` delay *after* the injected `now()` call returned,
// rather than the remaining time to `realDeadlineAtMs` (pinned, per the
// round-8 F3 fix, before that call). A `now()` whose own first call busy
// -waits part of the budget — but not all of it, unlike the round-8 F3 test
// above, which busy-waits past the entire deadline — must still have its
// backstop fire at the real deadline, not at the busy-wait's own latency
// added on top of a fresh `timeoutMs`.
test("a readiness wait whose first injected now() call partially consumes the budget still sends SIGTERM at the real deadline, not deadline-plus-latency", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  const startedAtMs = Date.now();
  let sigtermAtMs = null;
  const realKill = process_.kill.bind(process_);
  process_.kill = function (signal) {
    if (signal === "SIGTERM" && sigtermAtMs === null) {
      sigtermAtMs = Date.now() - startedAtMs;
    }
    return realKill(signal);
  };
  let calls = 0;
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: adoptable(process_),
      probePreStart: () => new Promise(() => {}), // never resolves
      now: () => {
        calls += 1;
        if (calls === 1) {
          const until = Date.now() + 75;
          while (Date.now() < until) {
            // Simulate a slow first clock read that consumes most, but not
            // all, of this round's own readyTimeoutMs budget.
          }
        }
        return 0;
      },
      pollIntervalMs: 1,
      stopGraceMs: 10,
    },
    readyTimeoutMs: 100,
    stopTimeoutMs: 100,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "ready_timeout");
  assert.equal(result.waitedMs, 100);
  assert.ok(
    sigtermAtMs !== null && sigtermAtMs < 150,
    `SIGTERM must land near the real ~100ms deadline, not ~175ms (deadline + the first now() call's own 75ms latency); got ${sigtermAtMs}ms`,
  );
});

// F3(b) (round-10): `terminate()` previously computed its own real stop
// deadline fresh, inside `release()`'s async IIFE, only once that IIFE
// actually resumed from `await entry.spawnOutcome` — not synchronously, the
// instant `cancelRuntime`/`stopRuntime` first called `release()`. A driver
// that busy-waits inside `spawn()` (here, triggered reentrantly by
// `cancelRuntime` called from inside `spawn()` itself, before it returns)
// must not get that busy-wait's own duration for free, on top of a fresh
// `stopTimeoutMs` started only once `spawn()` finally returns.
test("cancelRuntime reports a bounded cancel_timeout, never a false cancelled, when spawn() itself busy-waits past stopTimeoutMs before ever returning", async () => {
  const ns = freshNamespace();
  // A handle that confirms its own exit synchronously, inside kill() itself
  // — unlike `FakeProcess`'s own `setImmediate`-deferred exit — so this
  // test's own assertion is not racing Node's own timer-vs-immediate
  // ordering once the deadline has already elapsed by the time `terminate()`
  // ever gets to send a signal at all.
  const process_ = new EventEmitter();
  process_.calls = [];
  process_.pid = nextPid++;
  process_.kill = (signal) => {
    process_.calls.push(signal);
    process_.emit("exit", null, signal);
  };
  const startPromise = startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: (identity) => {
        // Reentrant: fires before this call ever returns, synchronously
        // setting entry.cancelRequested and starting release()'s own
        // deadline — well before this busy-wait below ever finishes.
        cancelRuntime(ns);
        const until = Date.now() + 45;
        while (Date.now() < until) {
          // Simulate a slow spawn.
        }
        return Object.assign(process_, identity);
      },
      probePreStart: () => new Promise(() => {}),
      pollIntervalMs: 1,
      stopGraceMs: 10,
    },
    readyTimeoutMs: 1000,
    stopTimeoutMs: 20,
  });
  const result = await startPromise;
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "cancel_timeout");
  assert.deepEqual(process_.calls, ["SIGTERM"]);
});

// F3(c) (round-10): `startRuntime` previously called `driver.spawn()`
// unconditionally, even when `entry.cancelRequested` had already been set by
// a reentrant `cancelRuntime` call triggered as a side effect of reading one
// of this function's own already-validated caller-controlled values (here,
// `build.asteriskVersion`'s own getter) — spawning (and then immediately
// signalling) a process for an attempt this module already knew was
// cancelled before it ever started.
test("startRuntime never calls driver.spawn() when build's own getter reentrantly cancels this namespace first", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  let spawnCalls = 0;
  const b = build(ns);
  Object.defineProperty(b, "asteriskVersion", {
    get() {
      cancelRuntime(ns);
      return PINS.asteriskVersion;
    },
  });
  const result = await startRuntime({
    isolation: isolation(ns),
    build: b,
    driver: {
      spawn: () => {
        spawnCalls += 1;
        return process_;
      },
      probePreStart: () => new Promise(() => {}),
      pollIntervalMs: 1,
      stopGraceMs: 10,
    },
    readyTimeoutMs: 1000,
    stopTimeoutMs: 100,
  });
  assert.equal(result.status, "cancelled");
  assert.equal(spawnCalls, 0);
  assert.deepEqual(process_.calls, []);
});

// --- Round-11 retained-rejection fixes (Gemini2 review on
// 9bceefdda6698f26bf69033ec36e451309a0afe8, round-11 return of PR #4032) ---
//
// F1 (round-11): a prior round's own `foreignAtSpawn` returned `false`
// ("no claim, judge solely by the reuse checks below") for a handle that
// simply exposed none of `environment`/`runNamespaceHash`/`candidateSha` at
// all — but that silence is exactly what an existing, foreign production
// process a driver wrongly hands back under an unused `pid` would also
// produce. Fixed by making the check fail-closed: an object handle must now
// explicitly self-report all three, each matching this round's own
// authorized target, or it is rejected `process_authorization_mismatch` the
// same zero-probe, zero-signal way as a proven-foreign handle.

test("startRuntime rejects a bare handle exposing none of environment/runNamespaceHash/candidateSha, without ever probing or signalling it", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  let probeCalls = 0;
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: () => process_,
      probePreStart: () => {
        probeCalls += 1;
        return preStart(ns);
      },
      pollIntervalMs: 1,
      stopGraceMs: 40,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: 150,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "process_authorization_mismatch");
  assert.equal(probeCalls, 0, "a bare handle is rejected before any probe");
  assert.deepEqual(process_.calls, []);
  const stopped = await stopRuntime(ns);
  assert.equal(stopped, result);
});

test("startRuntime rejects a handle exposing only a partial self-report (environment alone), without ever probing or signalling it", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  process_.environment = "isolated_hosted";
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: () => process_,
      probePreStart: () => preStart(ns),
      pollIntervalMs: 1,
      stopGraceMs: 40,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: 150,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "process_authorization_mismatch");
  assert.deepEqual(process_.calls, []);
});

test("startRuntime passes driver.spawn() a frozen authorizedIdentity snapshot it cannot mutate", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess();
  let received;
  const result = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver: {
      spawn: (identity) => {
        received = identity;
        return Object.assign(process_, identity);
      },
      probePreStart: () => preStart(ns),
      pollIntervalMs: 1,
      stopGraceMs: STOP_GRACE_MS,
    },
    readyTimeoutMs: 500,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(result.status, "ready");
  assert.deepEqual(received, isolation(ns));
  assert.ok(Object.isFrozen(received), "authorizedIdentity must be frozen");
  assert.throws(() => {
    received.environment = "production";
  });
  await stopRuntime(ns);
});

// F3(b) (round-11): `terminate()`'s own first line returned
// `{ confirmed: true, exitInfo }` for *any* already-set `entry.exitInfo`,
// unconditionally — including one recorded only *after* `release()` was
// first called (a natural exit racing this round's own stop/cancel request),
// with no check against `realDeadlineAtMs` at all. A process that does not
// actually confirm its exit until well past `stopTimeoutMs` was still read
// back as a false `stopped`, directly violating this file's own "never a
// false cancelled/stopped" invariant. Fixed: `release()` now snapshots
// whether `entry.exitInfo` was already recorded *before* it was ever called
// (`exitedBeforeRelease`); only that case is unconditionally confirmed, and
// a later exit is held to the same `withinDeadline` check every other
// `terminate()` branch already uses.
test("stopRuntime reports a bounded stop_timeout, never a false stopped, when the process's exit is observed only after this round's own stop deadline has already passed", async () => {
  const ns = freshNamespace();
  const process_ = new FakeProcess({ exitOn: [] });
  const driver = driverFor(process_, {
    probePreStart: () => preStart(ns),
    stopGraceMs: 5,
  });
  await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
    stopTimeoutMs: 20,
  });
  const stopPromise = stopRuntime(ns);
  // A synchronous busy-wait past stopTimeoutMs, simulating a process whose
  // exit is only observed well after this round's own deadline — before
  // release()'s own async continuation (awaiting entry.spawnOutcome) has
  // had a single microtask turn to run.
  const until = Date.now() + 45;
  while (Date.now() < until) {
    // Simulate a slow, late exit observation.
  }
  process_.emit("exit", null, null);
  const result = await stopPromise;
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "stop_timeout");
  assert.deepEqual(
    process_.calls,
    [],
    "a process whose exit is already (late) confirmed is never signalled",
  );
});

// --- Round-12 retained-rejection fixes (Gemini2 review on
// 2d950d32c3892aad24e99d2118d13465a702d9a1, round-12 return of PR #4032) ---

// F2/F3 (round-12): `terminate()`'s SIGKILL escalation branch dropped
// `entry.exitInfo` whenever `safeKill(child, "SIGKILL")` itself synchronously
// caused the process to exit (`attachExitTracking`'s `onExit` writes
// `entry.exitInfo` synchronously from the "exit" event) *after* the shared
// `backstop` promise from the SIGTERM phase above had already settled
// `{ settled: false }` — which it necessarily has, the only way this branch
// is even reached with `afterTerm.settled` false in the first place being
// that real time already ran past `realDeadlineAtMs` by then.
// `Promise.race([exited.then(...), killDelay.then(...), backstop])` resolves
// from whichever constituent promise's `.then()` handler was queued first;
// an *already-settled* `backstop` always wins that race over a *brand-new*
// `.then()` call on `exited` (even though `exited` itself is, by this point,
// also already resolved) — see this file's own repro below. The old shape
// reported `{ confirmed: false }` with no `exitInfo` at all, even though
// this module already knew, synchronously, that the process was gone;
// `release()`'s own `if (result.exitInfo)` branch then never ran, so
// `entry.detachExitTracking()`/`entry.process = null` never happened either
// — and the "exit" event that would otherwise trigger `lateCleanupPending`'s
// own catch-up cleanup had already fired, once, permanently, and will never
// fire again. Both the dangling "error" listener and the process handle
// itself leaked for the entry's whole remaining lifetime. Fixed: `terminate()`
// now returns `entry.exitInfo` (through the same `withinDeadline` check)
// immediately after the `safeKill(child, "SIGKILL")` call that may have just
// set it, before ever reaching the vulnerable race; and the race's own final
// fallback also now carries `entry.exitInfo` forward (as `confirmed: false`,
// never backfilled into success) instead of discarding it, in case it is
// set on some later tick the immediate post-kill check still misses.
test("stopRuntime detaches the error listener and releases the process handle for garbage collection, even when SIGKILL itself confirms exit synchronously after the backstop has already elapsed", async (t) => {
  if (typeof global.gc !== "function") {
    t.skip(
      "requires node --expose-gc (see runtime.md's offline verification commands)",
    );
    return;
  }
  class SlowTermThenSyncKillProcess extends FakeProcess {
    kill(signal) {
      this.calls.push(signal);
      if (signal === "SIGTERM") {
        // Busy-wait past stopTimeoutMs (20ms) + the real backstop's own
        // BACKSTOP_HEADROOM_MS (50ms) = 70ms, without ever confirming exit
        // on SIGTERM itself — this is what makes the shared `backstop`
        // promise already settled by the time terminate() reaches its
        // SIGKILL escalation below.
        const until = Date.now() + 90;
        while (Date.now() < until) {
          // Simulate a slow SIGTERM handler that never actually exits.
        }
        return;
      }
      // SIGKILL confirms exit synchronously, before safeKill() itself
      // returns — the exact ordering this finding depends on.
      this.emit("exit", null, signal);
    }
  }
  async function runAndWeaken() {
    const ns = freshNamespace();
    const process_ = new SlowTermThenSyncKillProcess();
    const driver = driverFor(process_, {
      probePreStart: () => preStart(ns),
      stopGraceMs: 10,
    });
    await startRuntime({
      isolation: isolation(ns),
      build: build(ns),
      driver,
      readyTimeoutMs: 1000,
      stopTimeoutMs: 20,
    });
    const result = await stopRuntime(ns);
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "stop_timeout");
    assert.deepEqual(process_.calls, ["SIGTERM", "SIGKILL"]);
    assert.equal(
      process_.listenerCount("error"),
      0,
      "the error listener must be detached once this module knows the process is gone, even on a bounded timeout result",
    );
    return new WeakRef(process_);
  }
  const ref = await runAndWeaken();
  for (let i = 0; i < 10; i += 1) {
    global.gc();
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(
    ref.deref(),
    undefined,
    "a SIGKILL-confirmed exit must still detach tracking and drop entry.process, even when the shared backstop settled first",
  );
});

// --- Round-13 retained-rejection fix (Gemini2 review on
// a072778bd65c96d77b00cd0465b80b28bb9f8b0e, round-13 return of PR #4032) ---

// F2/F3 (round-13): the round-12 fix immediately above closed the gap where
// `terminate()`'s own final `entry.exitInfo` read (runtime.mjs's
// `withinDeadline`/`afterKill` branch) could miss an exit that had not yet
// fired. But `release()` — `terminate()`'s only caller — re-opened the same
// hazard one layer out: once `terminate()` returns, resuming `release()`'s
// `await terminate(...)` itself takes a microtask hop or more (an async
// function's return value is delivered to its awaiter via the promise
// machinery, never the same tick it returns on). If the real "exit" event
// lands in *that* gap — after `terminate()`'s own last `entry.exitInfo` read
// found nothing, but before `release()` resumes — `attachExitTracking`'s
// `onExit` already ran by then, saw `entry.lateCleanupPending` still false
// (the line that sets it had not yet executed), and skipped its own
// cleanup; `release()` then read only `result.exitInfo` (still `undefined`)
// and set `lateCleanupPending = true` only after the one `onExit` that could
// ever have acted on it had already fired, permanently. Both the "error"
// listener and the process handle leaked for the entry's whole remaining
// lifetime. Fixed by also reading `entry.exitInfo` directly at this line
// (runtime.mjs:1052) — current by the time `release()` resumes no matter how
// many microtask hops the exit took to arrive, since no `await` separates
// that read from `lateCleanupPending`'s own assignment in the `else` branch,
// so the two can never observe a torn state. Covers a spread of hop counts
// (not just the one hop that happened to expose this on this engine) since
// nothing about the fix — or the hazard it closes — depends on a specific
// count.
for (let depth = 0; depth <= 4; depth += 1) {
  test(`stopRuntime still detaches the error listener and releases the process handle when SIGKILL's exit confirmation lands ${depth + 1} microtask hop(s) after the kill() call returns`, async (t) => {
    if (typeof global.gc !== "function") {
      t.skip(
        "requires node --expose-gc (see runtime.md's offline verification commands)",
      );
      return;
    }
    class DelayedSigkillExitProcess extends FakeProcess {
      kill(signal) {
        this.calls.push(signal);
        if (signal === "SIGTERM") {
          // Busy-wait past stopTimeoutMs (20ms) + BACKSTOP_HEADROOM_MS
          // (50ms) = 70ms, without ever confirming exit on SIGTERM itself —
          // this is what makes the shared `backstop` promise already settled
          // by the time terminate() reaches its SIGKILL escalation below.
          const until = Date.now() + 90;
          while (Date.now() < until) {
            // Simulate a slow SIGTERM handler that never actually exits.
          }
          return;
        }
        // SIGKILL confirms exit, but only after `depth` extra no-op
        // microtask hops — never synchronously, and never on the very next
        // hop — so the "exit" event can land anywhere relative to
        // terminate()'s own last `entry.exitInfo` read and release()'s
        // resumption from `await terminate(...)`.
        let chain = Promise.resolve();
        for (let i = 0; i < depth; i += 1) {
          chain = chain.then(() => {});
        }
        chain.then(() => this.emit("exit", null, signal));
      }
    }
    async function runAndWeaken() {
      const ns = freshNamespace();
      const process_ = new DelayedSigkillExitProcess();
      const driver = driverFor(process_, {
        probePreStart: () => preStart(ns),
        stopGraceMs: 10,
      });
      await startRuntime({
        isolation: isolation(ns),
        build: build(ns),
        driver,
        readyTimeoutMs: 1000,
        stopTimeoutMs: 20,
      });
      const result = await stopRuntime(ns);
      assert.equal(result.status, "failed");
      assert.equal(result.reason, "stop_timeout");
      assert.deepEqual(process_.calls, ["SIGTERM", "SIGKILL"]);
      assert.equal(
        process_.listenerCount("error"),
        0,
        "the error listener must be detached once this module knows the process is gone, however many microtask hops its exit confirmation took to arrive",
      );
      return new WeakRef(process_);
    }
    const ref = await runAndWeaken();
    for (let i = 0; i < 10; i += 1) {
      global.gc();
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(
      ref.deref(),
      undefined,
      "a SIGKILL exit confirmed only after release() resumes from terminate() must still detach tracking and drop entry.process",
    );
  });
}

// --- inspectRuntime -----------------------------------------------------

test("inspectRuntime reports undefined for a namespace this module has never seen", () => {
  assert.equal(inspectRuntime(freshNamespace()), undefined);
});
