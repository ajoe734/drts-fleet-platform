// VOICE-E2E-COMPOSE-001-DEV-23: offline tests for `asterisk-stage.mjs` wired
// through the formal `runHarness` alongside the real `api-db-stage.mjs` and
// the real `asterisk/runtime.mjs`. Only `worker`, `provider`, `driveCall`, the
// DB/API hooks, and the Asterisk child process double are synthetic. No real
// Asterisk, PJSIP, ARI, SIP, PostgreSQL, Docker, or network activity occurs.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Socket } from "node:net";
import { after, mock, test } from "node:test";
import { inspect } from "node:util";
import { PINS } from "../asterisk/readiness.mjs";
import { inspectRuntime } from "../asterisk/runtime.mjs";
import {
  artifactRef,
  DETERMINISTIC,
  digestBytes,
  fixtureSha256,
} from "../evidence/format.mjs";
import { createApiDbStageFactory } from "./api-db-stage.mjs";
import {
  AsteriskStageError,
  createAsteriskStageFactory,
  DEFAULT_ASTERISK_TIMEOUT_MS,
} from "./asterisk-stage.mjs";
import {
  createLifecycleCancellation,
  createManualScheduler,
} from "./lifecycle.mjs";
import { RESOURCE_PIN_FIELDS } from "./resource-pins.mjs";
import { formatReport, runHarness } from "./run-harness.mjs";
import { SMOKE_STEP_IDS } from "./smoke-plan.mjs";

const offline = () => assert.fail("unexpected network activity");
const fetchGuard = mock.method(globalThis, "fetch", offline);
const socketGuard = mock.method(Socket.prototype, "connect", offline);
after(() => {
  assert.equal(fetchGuard.mock.callCount(), 0);
  assert.equal(socketGuard.mock.callCount(), 0);
  mock.restoreAll();
});

const candidateSha = "ab".repeat(20);
const profile = "D1_contract_unit";
const id = (label) => digestBytes(`asterisk-stage-fixture:${label}`);
const SECRET_USER = "pbx_secret_user";
const SECRET_PASS = "hunter2-ari-secret";
const SECRET_URL = `postgresql://${SECRET_USER}:${SECRET_PASS}@127.0.0.1:5432/voice_audio_pbx`;
const SECRET_TOKEN = "Bearer ari_tok_very_secret_value";

let nsSeq = 0;
function freshNamespace(label = "run") {
  nsSeq += 1;
  return digestBytes(`asterisk-stage-ns:${label}:${nsSeq}:${Math.random()}`);
}

let nextPid = 9000;
class FakeProcess extends EventEmitter {
  constructor({ exitOn = ["SIGTERM"] } = {}) {
    super();
    this.calls = [];
    this.exitOn = exitOn;
    this.pid = nextPid++;
  }

  kill(signal) {
    this.calls.push(signal);
    if (this.exitOn.includes(signal)) {
      setImmediate(() => this.emit("exit", null, signal));
    }
  }
}

function makeClock() {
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

function makeScope(runNamespaceHash, overrides = {}) {
  return {
    candidateSha,
    candidateIdHash: id("candidate"),
    apiImageDigest: `sha256:${id("api")}`,
    workerImageDigest: `sha256:${id("worker")}`,
    pbxPackageDigest: `sha256:${id("pbx")}`,
    pbxModuleManifest: artifactRef(id("modules")),
    schemaVersion: "1",
    migrationSha256: id("migration"),
    fixtureSha256,
    dataSha256: id("data"),
    configSha256: id("config"),
    corpusSha256: id("corpus"),
    promptSha256: id("prompt"),
    toolSchemaSha256: id("tools"),
    environment: "isolated_hosted",
    runNamespaceHash,
    evidenceClass: DETERMINISTIC,
    provider: "deterministic",
    model: "scripted",
    region: "offline",
    protocol: "v1",
    profile,
    audioProfile: {
      codec: "PCMU",
      sampleRateHz: 8000,
      channels: 1,
      packetizationMs: 20,
    },
    costCeilingUsdMicros: 0,
    ...overrides,
  };
}

function makeReadback(approvedScope, overrides = {}) {
  return {
    runNamespaceHash: approvedScope.runNamespaceHash,
    ...Object.fromEntries(
      RESOURCE_PIN_FIELDS.map((name) => [name, approvedScope[name]]),
    ),
    pbxModuleManifest: approvedScope.pbxModuleManifest,
    audioProfile: approvedScope.audioProfile,
    ...overrides,
  };
}

function makeBuild(runNamespaceHash, overrides = {}) {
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

function makePreStart(runNamespaceHash, overrides = {}) {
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

function makeRealApiDbFactory(approvedScope, events) {
  return createApiDbStageFactory({
    withDatabase: async (_env, use) => {
      events.push("db:acquired");
      await use({
        runId: `db-${approvedScope.runNamespaceHash.slice(0, 8)}`,
        database: { kind: "fake-db" },
        connectionString: SECRET_URL,
        schema: {
          postgres: "16.4",
          postgis: "3.4.2",
          migrationCount: 10,
          migrationSha256: approvedScope.migrationSha256,
        },
      });
      events.push("db:dropped");
    },
    startApi: async () => {
      events.push("api:started");
      return { apiPid: 1234 };
    },
    stopApi: async () => {
      events.push("api:stopped");
    },
    observeResources: () => makeReadback(approvedScope),
  });
}

function makeStubStageFactory(stageId, approvedScope, events) {
  const readback = makeReadback(approvedScope);
  return () => ({
    timeoutMs: 5000,
    acquireResource() {
      events.push(`acquire:${stageId}`);
      return { stageId };
    },
    observeResources: () => readback,
    releaseResource() {
      events.push(`release:${stageId}`);
    },
  });
}

function makeHarnessOptions({
  approvedScope,
  asteriskFactory,
  events,
  timeouts,
  scheduler,
  cancellation,
}) {
  return {
    runId: `run-${approvedScope.runNamespaceHash.slice(0, 12)}`,
    request: { candidateSha, profile },
    control: {
      event: "pull_request",
      candidateSha,
      checkoutSha: candidateSha,
    },
    approvedScope,
    stageFactories: {
      api_db: makeRealApiDbFactory(approvedScope, events),
      asterisk: asteriskFactory,
      worker: makeStubStageFactory("worker", approvedScope, events),
      provider: makeStubStageFactory("provider", approvedScope, events),
    },
    driveCall: ({ step }) => {
      events.push(`call:${step.id}`);
      return { status: "passed" };
    },
    timeouts: timeouts ?? {
      acquireMs: 10_000,
      callMs: 1_000,
      drainMs: 100,
      releaseMs: 1_000,
    },
    ...(scheduler ? { scheduler } : {}),
    ...(cancellation ? { cancellation } : {}),
  };
}

function assertNoSecrets(value) {
  const text = typeof value === "string" ? value : inspect(value, { depth: 8 });
  for (const secret of [SECRET_URL, SECRET_USER, SECRET_PASS, SECRET_TOKEN]) {
    assert.equal(text.includes(secret), false, `leaked secret: ${secret}`);
  }
  assert.equal(/postgres(?:ql)?:\/\//i.test(text), false, "leaked DB URL");
}

// ---------------------------------------------------------------------------
// 1. Synchronous construction & factory discipline
// ---------------------------------------------------------------------------

test("createAsteriskStageFactory and returned factory are synchronous and start nothing", () => {
  const ns = freshNamespace("sync");
  const approvedScope = makeScope(ns);
  const calls = [];
  const factory = createAsteriskStageFactory({
    build: () => {
      calls.push("build");
      return makeBuild(ns);
    },
    driver: () => {
      calls.push("driver");
      return {
        spawn: () => {
          calls.push("spawn");
          return new FakeProcess();
        },
        probePreStart: () => {
          calls.push("probePreStart");
          return makePreStart(ns);
        },
      };
    },
    observeResources: () => {
      calls.push("observeResources");
      return makeReadback(approvedScope);
    },
  });

  const spec = factory({
    runId: "sync-asterisk",
    candidateSha,
    profile,
    approvedScope,
  });

  assert.equal(spec instanceof Promise, false);
  assert.equal(spec.timeoutMs, DEFAULT_ASTERISK_TIMEOUT_MS);
  assert.equal(typeof spec.acquireResource, "function");
  assert.equal(typeof spec.observeResources, "function");
  assert.equal(typeof spec.releaseResource, "function");
  assert.deepEqual(calls, []);
  assert.equal(inspectRuntime(ns), undefined);
});

test("createAsteriskStageFactory validates options synchronously", () => {
  const valid = {
    build: {},
    driver: { spawn: () => {}, probePreStart: () => {} },
    observeResources: () => ({}),
  };
  assert.throws(() => createAsteriskStageFactory(null), TypeError);
  assert.throws(
    () => createAsteriskStageFactory({ ...valid, build: "bad" }),
    TypeError,
  );
  assert.throws(
    () => createAsteriskStageFactory({ ...valid, driver: {} }),
    TypeError,
  );
  assert.throws(
    () => createAsteriskStageFactory({ ...valid, observeResources: null }),
    TypeError,
  );
  assert.throws(() => createAsteriskStageFactory({ ...valid, timeoutMs: -1 }));
  assert.throws(() =>
    createAsteriskStageFactory({ ...valid, stopTimeoutMs: 0 }),
  );
  assert.throws(
    () =>
      createAsteriskStageFactory({
        ...valid,
        runtime: { startRuntime: () => {} },
      }),
    TypeError,
  );
});

// ---------------------------------------------------------------------------
// 2. Full runHarness happy path with real asterisk/runtime.mjs
// ---------------------------------------------------------------------------

test("runHarness starts and stops real asterisk/runtime.mjs and cleans up once", async () => {
  const ns = freshNamespace("happy");
  const approvedScope = makeScope(ns);
  const events = [];
  const proc = new FakeProcess();
  const clock = makeClock();

  const asteriskFactory = createAsteriskStageFactory({
    build: makeBuild(ns),
    driver: {
      spawn(authorizedIdentity) {
        Object.assign(proc, authorizedIdentity);
        return proc;
      },
      probePreStart: () => makePreStart(ns),
      now: clock.now,
      sleep: clock.sleep,
      pollIntervalMs: 5,
    },
    observeResources: () => makeReadback(approvedScope),
    timeoutMs: 5000,
  });

  const result = await runHarness(
    makeHarnessOptions({ approvedScope, asteriskFactory, events }),
  );

  assert.equal(result.status, "passed");
  assert.equal(result.firstFailure, null);
  assert.equal(result.liveAuthorized, false);
  assert.equal(result.livePasses, 0);
  assert.deepEqual(
    result.results.passed.map((r) => r.id),
    SMOKE_STEP_IDS,
  );
  assert.deepEqual(result.cleanup, [
    { id: "provider", status: "released" },
    { id: "worker", status: "released" },
    { id: "asterisk", status: "released" },
    { id: "api_db", status: "released" },
  ]);
  assert.deepEqual(proc.calls, ["SIGTERM"]);
  assert.equal(inspectRuntime(ns).status, "stopped");
  assertNoSecrets(formatReport(result));
});

// ---------------------------------------------------------------------------
// 3. Same-process duplicate runNamespaceHash negative test
// ---------------------------------------------------------------------------

test("reusing runNamespaceHash in the same process is rejected without spawning and unwinds api_db", async () => {
  const ns = freshNamespace("duplicate-ns");
  const approvedScope = makeScope(ns);

  // First run consumes the namespace cleanly.
  const events1 = [];
  const proc1 = new FakeProcess();
  const clock1 = makeClock();
  const asteriskFactory1 = createAsteriskStageFactory({
    build: makeBuild(ns),
    driver: {
      spawn(authorizedIdentity) {
        Object.assign(proc1, authorizedIdentity);
        return proc1;
      },
      probePreStart: () => makePreStart(ns),
      now: clock1.now,
      sleep: clock1.sleep,
      pollIntervalMs: 5,
    },
    observeResources: () => makeReadback(approvedScope),
    timeoutMs: 5000,
  });
  const first = await runHarness(
    makeHarnessOptions({
      approvedScope,
      asteriskFactory: asteriskFactory1,
      events: events1,
    }),
  );
  assert.equal(first.status, "passed");

  // Second run reuses the exact same runNamespaceHash in the same process.
  const events2 = [];
  let spawnCalls2 = 0;
  const asteriskFactory2 = createAsteriskStageFactory({
    build: makeBuild(ns),
    driver: {
      spawn(authorizedIdentity) {
        spawnCalls2 += 1;
        const proc2 = new FakeProcess();
        Object.assign(proc2, authorizedIdentity);
        return proc2;
      },
      probePreStart: () => makePreStart(ns),
      now: () => 0,
      sleep: async () => {},
      pollIntervalMs: 5,
    },
    observeResources: () => makeReadback(approvedScope),
    timeoutMs: 5000,
  });
  const second = await runHarness(
    makeHarnessOptions({
      approvedScope,
      asteriskFactory: asteriskFactory2,
      events: events2,
    }),
  );

  assert.equal(second.status, "failed");
  assert.equal(second.firstFailure.phase, "acquire");
  assert.equal(second.firstFailure.stageId, "asterisk");
  assert.equal(second.firstFailure.error instanceof AsteriskStageError, true);
  assert.equal(second.firstFailure.error.reason, "namespace_already_used");
  assert.equal(spawnCalls2, 0);
  assert.deepEqual(second.cleanup, [{ id: "api_db", status: "released" }]);
  assert.equal(second.stages.find((s) => s.id === "worker").status, "skipped");
  assert.equal(
    second.stages.find((s) => s.id === "provider").status,
    "skipped",
  );
});

// ---------------------------------------------------------------------------
// 4. Non-ready startRuntime results must reject (even though runtime resolves)
// ---------------------------------------------------------------------------

test("non-ready startRuntime outcomes reject asterisk stage and clean up resources", async () => {
  const cases = [
    {
      label: "build_rejected",
      build: (ns) => makeBuild(ns, { preflightExitCode: 1 }),
      setup: (ns) => {
        const proc = new FakeProcess();
        return {
          proc,
          expectKilled: false,
          driver: {
            spawn(identity) {
              Object.assign(proc, identity);
              return proc;
            },
            probePreStart: () => makePreStart(ns),
          },
        };
      },
      expectedReason: "build_rejected",
    },
    {
      label: "pre_start_rejected",
      build: (ns) => makeBuild(ns),
      setup: (ns) => {
        const proc = new FakeProcess();
        const clock = makeClock();
        return {
          proc,
          expectKilled: true,
          driver: {
            spawn(identity) {
              Object.assign(proc, identity);
              return proc;
            },
            probePreStart: () =>
              makePreStart(ns, { moduleShow: ["chan_pjsip.so"] }),
            now: clock.now,
            sleep: clock.sleep,
            pollIntervalMs: 5,
          },
        };
      },
      expectedReason: "pre_start_rejected",
    },
    {
      label: "process_exited_before_ready",
      build: (ns) => makeBuild(ns),
      setup: () => {
        const proc = new FakeProcess();
        const clock = makeClock();
        return {
          proc,
          expectKilled: false,
          driver: {
            spawn(identity) {
              Object.assign(proc, identity);
              setImmediate(() => proc.emit("exit", 1, null));
              return proc;
            },
            probePreStart: () => undefined,
            now: clock.now,
            sleep: clock.sleep,
            pollIntervalMs: 5,
          },
        };
      },
      expectedReason: "process_exited_before_ready",
    },
    {
      label: "ready_timeout",
      build: (ns) => makeBuild(ns),
      setup: () => {
        const proc = new FakeProcess();
        const clock = makeClock();
        return {
          proc,
          expectKilled: true,
          driver: {
            spawn(identity) {
              Object.assign(proc, identity);
              return proc;
            },
            probePreStart: () => undefined,
            now: clock.now,
            sleep: clock.sleep,
            pollIntervalMs: 10,
          },
          readyTimeoutMs: 25,
        };
      },
      expectedReason: "ready_timeout",
    },
    {
      label: "process_authorization_mismatch",
      build: (ns) => makeBuild(ns),
      setup: () => {
        const proc = new FakeProcess();
        // Deliberately omit authorizedIdentity self-report (foreign handle).
        return {
          proc,
          expectKilled: false,
          driver: {
            spawn: () => proc,
            probePreStart: () => undefined,
          },
        };
      },
      expectedReason: "process_authorization_mismatch",
    },
  ];

  for (const item of cases) {
    const ns = freshNamespace(`non-ready-${item.label}`);
    const approvedScope = makeScope(ns);
    const events = [];
    const { proc, expectKilled, driver, readyTimeoutMs } = item.setup(ns);
    const asteriskFactory = createAsteriskStageFactory({
      build: item.build(ns),
      driver,
      observeResources: () => makeReadback(approvedScope),
      timeoutMs: 5000,
      ...(readyTimeoutMs ? { readyTimeoutMs } : {}),
    });

    const result = await runHarness(
      makeHarnessOptions({ approvedScope, asteriskFactory, events }),
    );

    assert.equal(result.status, "failed", item.label);
    assert.equal(result.firstFailure.phase, "acquire", item.label);
    assert.equal(result.firstFailure.stageId, "asterisk", item.label);
    assert.equal(
      result.firstFailure.error.reason,
      item.expectedReason,
      item.label,
    );
    assert.deepEqual(
      result.cleanup,
      [{ id: "api_db", status: "released" }],
      item.label,
    );
    assert.deepEqual(proc.calls, expectKilled ? ["SIGTERM"] : [], item.label);
  }
});

// ---------------------------------------------------------------------------
// 5. Non-stopped stopRuntime results must be recorded as release_failed
// ---------------------------------------------------------------------------

test("real stopRuntime stop_timeout marks asterisk release_failed and still releases api_db", async () => {
  const ns = freshNamespace("stop-timeout");
  const approvedScope = makeScope(ns);
  const events = [];
  const proc = new FakeProcess({ exitOn: [] });
  const clock = makeClock();

  const asteriskFactory = createAsteriskStageFactory({
    build: makeBuild(ns),
    driver: {
      spawn(authorizedIdentity) {
        Object.assign(proc, authorizedIdentity);
        return proc;
      },
      probePreStart: () => makePreStart(ns),
      now: clock.now,
      sleep: clock.sleep,
      pollIntervalMs: 5,
      stopGraceMs: 10,
    },
    observeResources: () => makeReadback(approvedScope),
    timeoutMs: 5000,
    stopTimeoutMs: 30,
  });

  const result = await runHarness(
    makeHarnessOptions({ approvedScope, asteriskFactory, events }),
  );

  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.phase, "cleanup");
  assert.equal(result.firstFailure.stageId, "asterisk");
  assert.equal(result.firstFailure.reason, "release_failed");
  const asteriskCleanup = result.cleanup.find((row) => row.id === "asterisk");
  assert.equal(asteriskCleanup.status, "release_failed");
  assert.equal(asteriskCleanup.error.reason, "stop_timeout");
  assert.equal(
    result.cleanup.find((row) => row.id === "api_db").status,
    "released",
  );
  assert.ok(proc.calls.includes("SIGTERM"));
});

test("injected stopRuntime returning non-stopped status is recorded as release_failed", async () => {
  const ns = freshNamespace("injected-non-stopped");
  const approvedScope = makeScope(ns);
  const events = [];

  const asteriskFactory = createAsteriskStageFactory({
    build: makeBuild(ns),
    driver: {
      spawn: () => new FakeProcess(),
      probePreStart: () => makePreStart(ns),
    },
    observeResources: () => makeReadback(approvedScope),
    runtime: {
      startRuntime: async () => ({
        status: "ready",
        runNamespaceHash: ns,
        candidateSha,
        build: { status: "pass" },
        preStart: { status: "pass" },
        waitedMs: 1,
      }),
      cancelRuntime: async () => ({ status: "cancelled" }),
      stopRuntime: async () => ({
        status: "failed",
        reason: "unknown_namespace",
      }),
    },
  });

  const result = await runHarness(
    makeHarnessOptions({ approvedScope, asteriskFactory, events }),
  );

  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.phase, "cleanup");
  assert.equal(result.firstFailure.stageId, "asterisk");
  const asteriskCleanup = result.cleanup.find((row) => row.id === "asterisk");
  assert.equal(asteriskCleanup.status, "release_failed");
  assert.equal(asteriskCleanup.error.reason, "unknown_namespace");
  assert.equal(
    result.cleanup.find((row) => row.id === "api_db").status,
    "released",
  );
});

// ---------------------------------------------------------------------------
// 6. Cancellation, timeout, late arrival, and single-release guarantees
// ---------------------------------------------------------------------------

test("cancellation mid-poll calls cancelRuntime, terminates process once, and unwinds api_db", async () => {
  const ns = freshNamespace("cancel-mid-poll");
  const approvedScope = makeScope(ns);
  const events = [];
  const proc = new FakeProcess();
  const clock = makeClock();
  const cancellation = createLifecycleCancellation();
  let probes = 0;

  const asteriskFactory = createAsteriskStageFactory({
    build: makeBuild(ns),
    driver: {
      spawn(authorizedIdentity) {
        Object.assign(proc, authorizedIdentity);
        return proc;
      },
      probePreStart: () => {
        probes += 1;
        if (probes === 1) cancellation.cancel("user_cancelled");
        return undefined;
      },
      now: clock.now,
      sleep: clock.sleep,
      pollIntervalMs: 10,
    },
    observeResources: () => makeReadback(approvedScope),
    timeoutMs: 5000,
  });

  const result = await runHarness(
    makeHarnessOptions({
      approvedScope,
      asteriskFactory,
      events,
      cancellation,
    }),
  );

  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.phase, "acquire");
  assert.equal(result.firstFailure.stageId, "asterisk");
  assert.deepEqual(result.cleanup, [{ id: "api_db", status: "released" }]);
  assert.deepEqual(proc.calls, ["SIGTERM"]);
  assert.equal(inspectRuntime(ns).status, "cancelled");
});

test("stage timeout during startRuntime releases late-ready process once", async () => {
  const ns = freshNamespace("stage-timeout-late");
  const approvedScope = makeScope(ns);
  const events = [];
  const proc = new FakeProcess();
  const scheduler = createManualScheduler(0);
  let finishProbe;
  let markProbeStarted;
  const probeStarted = new Promise((resolve) => {
    markProbeStarted = resolve;
  });

  const asteriskFactory = createAsteriskStageFactory({
    build: makeBuild(ns),
    driver: {
      spawn(authorizedIdentity) {
        Object.assign(proc, authorizedIdentity);
        return proc;
      },
      probePreStart: async () => {
        markProbeStarted();
        await new Promise((resolve) => {
          finishProbe = resolve;
        });
        return makePreStart(ns);
      },
      now: () => scheduler.now(),
      sleep: (ms) =>
        new Promise((resolve) => {
          scheduler.setTimer(ms, resolve);
        }),
      pollIntervalMs: 100,
    },
    observeResources: () => makeReadback(approvedScope),
    timeoutMs: 50,
    readyTimeoutMs: 5000,
  });

  const runPromise = runHarness(
    makeHarnessOptions({
      approvedScope,
      asteriskFactory,
      events,
      scheduler,
      timeouts: {
        acquireMs: 5000,
        callMs: 1000,
        drainMs: 100,
        releaseMs: 1000,
      },
    }),
  );

  await probeStarted;
  scheduler.advance(50);
  finishProbe();

  const result = await runPromise;
  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.phase, "acquire");
  assert.equal(result.firstFailure.stageId, "asterisk");
  assert.equal(result.firstFailure.reason, "stage_deadline_elapsed");
  assert.deepEqual(result.cleanup, [{ id: "api_db", status: "released" }]);
  assert.deepEqual(
    result.lateArrivals.map(({ id: stageId, status }) => ({ stageId, status })),
    [{ stageId: "asterisk", status: "late_released" }],
  );
  assert.deepEqual(proc.calls, ["SIGTERM"]);
  assert.equal(inspectRuntime(ns).status, "stopped");
});

test("cancellation with uncooperative process reports cancel_timeout and unwinds api_db", async () => {
  const ns = freshNamespace("cancel-timeout");
  const approvedScope = makeScope(ns);
  const proc = new FakeProcess({ exitOn: [] });
  const clock = makeClock();
  let cancelled = false;
  let probes = 0;

  const factory = createAsteriskStageFactory({
    build: makeBuild(ns),
    driver: {
      spawn(authorizedIdentity) {
        Object.assign(proc, authorizedIdentity);
        return proc;
      },
      probePreStart: () => {
        probes += 1;
        if (probes === 1) cancelled = true;
        return undefined;
      },
      now: clock.now,
      sleep: clock.sleep,
      pollIntervalMs: 10,
      stopGraceMs: 10,
    },
    observeResources: () => makeReadback(approvedScope),
    timeoutMs: 5000,
    stopTimeoutMs: 30,
  });

  const stage = factory({
    runId: "cancel-timeout",
    candidateSha,
    profile,
    approvedScope,
  });

  await assert.rejects(
    stage.acquireResource({
      cancelled: () => cancelled,
      now: () => 0,
      resources: new Map(),
    }),
    (error) => {
      assert.equal(error instanceof AsteriskStageError, true);
      assert.equal(error.code, "asterisk_cancel_failed");
      assert.equal(error.reason, "cancel_timeout");
      return true;
    },
  );
  assert.ok(proc.calls.includes("SIGTERM"));
});

test("cancellation landing right after startRuntime becomes ready calls stopRuntime once", async () => {
  const ns = freshNamespace("cancel-post-ready");
  const approvedScope = makeScope(ns);
  let cancelled = false;
  let stopCalls = 0;

  const factory = createAsteriskStageFactory({
    build: makeBuild(ns),
    driver: {
      spawn: () => new FakeProcess(),
      probePreStart: () => makePreStart(ns),
    },
    observeResources: () => makeReadback(approvedScope),
    runtime: {
      startRuntime: async ({ isolation }) => {
        // Flip cancelled just as startRuntime resolves "ready".
        cancelled = true;
        return {
          status: "ready",
          runNamespaceHash: isolation.runNamespaceHash,
          candidateSha,
          build: { status: "pass" },
          preStart: { status: "pass" },
          waitedMs: 1,
        };
      },
      cancelRuntime: async () => ({ status: "cancelled" }),
      stopRuntime: async () => {
        stopCalls += 1;
        return { status: "stopped" };
      },
    },
  });

  const stage = factory({
    runId: "cancel-post-ready",
    candidateSha,
    profile,
    approvedScope,
  });

  await assert.rejects(
    stage.acquireResource({
      cancelled: () => cancelled,
      now: () => 0,
      resources: new Map(),
    }),
    (error) => {
      assert.equal(error instanceof AsteriskStageError, true);
      assert.equal(error.code, "asterisk_cancelled");
      return true;
    },
  );
  assert.equal(stopCalls, 1);
});

test("direct repeated releaseResource calls stopRuntime only once", async () => {
  const ns = freshNamespace("double-stop");
  const approvedScope = makeScope(ns);
  let stopCalls = 0;

  const factory = createAsteriskStageFactory({
    build: makeBuild(ns),
    driver: {
      spawn: () => new FakeProcess(),
      probePreStart: () => makePreStart(ns),
    },
    observeResources: () => makeReadback(approvedScope),
    runtime: {
      startRuntime: async () => ({
        status: "ready",
        runNamespaceHash: ns,
        candidateSha,
        build: { status: "pass" },
        preStart: { status: "pass" },
        waitedMs: 1,
      }),
      cancelRuntime: async () => ({ status: "cancelled" }),
      stopRuntime: async () => {
        stopCalls += 1;
        return { status: "stopped" };
      },
    },
  });

  const stage = factory({
    runId: "double-stop",
    candidateSha,
    profile,
    approvedScope,
  });
  const resource = await stage.acquireResource({
    cancelled: () => false,
    now: () => 0,
    resources: new Map(),
  });
  await Promise.all([
    stage.releaseResource(resource, { lateArrival: false }),
    stage.releaseResource(resource, { lateArrival: false }),
  ]);
  await stage.releaseResource(resource, { lateArrival: true });
  assert.equal(stopCalls, 1);
});

// ---------------------------------------------------------------------------
// 7. Readback pins: never copied from approvedScope; every missing field fails
// ---------------------------------------------------------------------------

test("omitting any pinned field or cross-run namespace rejects asterisk and stops process once", async () => {
  const fieldsToOmit = [
    "runNamespaceHash",
    ...RESOURCE_PIN_FIELDS,
    "pbxModuleManifest",
    "audioProfile",
  ];
  for (const field of fieldsToOmit) {
    const ns = freshNamespace(`omit-${field}`);
    const approvedScope = makeScope(ns);
    const events = [];
    const proc = new FakeProcess();
    const clock = makeClock();
    const incomplete = makeReadback(approvedScope);
    delete incomplete[field];

    const asteriskFactory = createAsteriskStageFactory({
      build: makeBuild(ns),
      driver: {
        spawn(authorizedIdentity) {
          Object.assign(proc, authorizedIdentity);
          return proc;
        },
        probePreStart: () => makePreStart(ns),
        now: clock.now,
        sleep: clock.sleep,
        pollIntervalMs: 5,
      },
      observeResources: () => incomplete,
      timeoutMs: 5000,
    });

    const result = await runHarness(
      makeHarnessOptions({ approvedScope, asteriskFactory, events }),
    );

    assert.equal(result.status, "failed", field);
    assert.equal(result.firstFailure.stageId, "asterisk", field);
    assert.equal(result.firstFailure.error.reason, `${field}_missing`, field);
    assert.deepEqual(proc.calls, ["SIGTERM"], field);
    assert.deepEqual(
      result.cleanup,
      [{ id: "api_db", status: "released" }],
      field,
    );
  }

  // Cross-run namespace check.
  const ns = freshNamespace("cross-run");
  const otherNs = freshNamespace("other-run");
  const approvedScope = makeScope(ns);
  const events = [];
  const proc = new FakeProcess();
  const clock = makeClock();
  const asteriskFactory = createAsteriskStageFactory({
    build: makeBuild(ns),
    driver: {
      spawn(authorizedIdentity) {
        Object.assign(proc, authorizedIdentity);
        return proc;
      },
      probePreStart: () => makePreStart(ns),
      now: clock.now,
      sleep: clock.sleep,
      pollIntervalMs: 5,
    },
    observeResources: () =>
      makeReadback(approvedScope, { runNamespaceHash: otherNs }),
    timeoutMs: 5000,
  });
  const result = await runHarness(
    makeHarnessOptions({ approvedScope, asteriskFactory, events }),
  );
  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.error.reason, "runNamespaceHash_cross_run");
  assert.deepEqual(proc.calls, ["SIGTERM"]);
});

// ---------------------------------------------------------------------------
// 8. Secret & connection-string redaction across all failure paths
// ---------------------------------------------------------------------------

test("asterisk stage errors never leak DB URL, credentials, or tokens", async () => {
  const cases = [
    {
      label: "build_factory_throw",
      options: {
        build: () => {
          throw new Error(`build failed ${SECRET_URL} ${SECRET_TOKEN}`);
        },
      },
      expectedReason: "driver_init_failed",
    },
    {
      label: "spawn_throw",
      options: {
        driver: {
          spawn: () => {
            throw new Error(`spawn failed ${SECRET_URL} ${SECRET_TOKEN}`);
          },
          probePreStart: () => undefined,
        },
      },
      expectedReason: "spawn_failed",
    },
    {
      label: "probe_throw",
      options: {
        driver: (ctx) => ({
          spawn(identity) {
            const p = new FakeProcess();
            Object.assign(p, identity);
            return p;
          },
          probePreStart: async () => {
            throw new Error(
              `probe failed for ${ctx.runNamespaceHash} ${SECRET_URL} ${SECRET_TOKEN}`,
            );
          },
        }),
      },
      expectedReason: "pre_start_probe_error",
    },
    {
      label: "observe_non_object",
      options: {
        observeResources: async () => null,
      },
      expectedReason: "no_observation",
    },
    {
      label: "observe_throw",
      options: {
        observeResources: async () => {
          throw new Error(`readback failed ${SECRET_URL} ${SECRET_TOKEN}`);
        },
      },
      expectedReason: "no_observation",
    },
    {
      label: "stop_throw",
      options: {
        runtime: {
          startRuntime: async ({ isolation }) => ({
            status: "ready",
            runNamespaceHash: isolation.runNamespaceHash,
            candidateSha,
            build: { status: "pass" },
            preStart: { status: "pass" },
            waitedMs: 1,
          }),
          cancelRuntime: async () => ({ status: "cancelled" }),
          stopRuntime: async () => {
            throw new Error(`stop failed ${SECRET_URL} ${SECRET_TOKEN}`);
          },
        },
      },
      expectedReason: "release_failed",
    },
  ];

  for (const item of cases) {
    const ns = freshNamespace(`redact-${item.label}`);
    const approvedScope = makeScope(ns);
    const events = [];
    const clock = makeClock();
    const asteriskFactory = createAsteriskStageFactory({
      build: makeBuild(ns),
      driver: {
        spawn(identity) {
          const p = new FakeProcess();
          Object.assign(p, identity);
          return p;
        },
        probePreStart: () => makePreStart(ns),
        now: clock.now,
        sleep: clock.sleep,
        pollIntervalMs: 5,
      },
      observeResources: () => makeReadback(approvedScope),
      timeoutMs: 5000,
      ...item.options,
    });

    const result = await runHarness(
      makeHarnessOptions({ approvedScope, asteriskFactory, events }),
    );
    assert.equal(result.status, "failed", item.label);
    const reportedReason =
      item.label === "stop_throw"
        ? result.firstFailure.reason
        : result.firstFailure.error.reason;
    assert.equal(reportedReason, item.expectedReason, item.label);
    assertNoSecrets(result);
    assertNoSecrets(formatReport(result));
  }
});
