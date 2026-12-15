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
// this worktree — ever creates.
class FakeProcess extends EventEmitter {
  constructor({ exitOn = ["SIGTERM"] } = {}) {
    super();
    this.calls = [];
    this.exitOn = exitOn;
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
// instead of racing real wall-clock delays.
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

function driverFor(process, overrides = {}) {
  const clock = virtualClock();
  return {
    spawn: () => process,
    probePreStart: () => undefined,
    now: clock.now,
    sleep: clock.sleep,
    pollIntervalMs: 5,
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
    spawn: () => {
      spawnCalls += 1;
      return new FakeProcess();
    },
  });
  const first = await startRuntime({
    isolation: isolation(ns),
    build: build(ns),
    driver,
    readyTimeoutMs: 1000,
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
    }),
    startRuntime({
      isolation: isolation(nsB),
      build: build(nsB),
      driver: driverB,
      readyTimeoutMs: 1000,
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

// --- inspectRuntime -----------------------------------------------------

test("inspectRuntime reports undefined for a namespace this module has never seen", () => {
  assert.equal(inspectRuntime(freshNamespace()), undefined);
});
