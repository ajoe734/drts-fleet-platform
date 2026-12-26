// VOICE-E2E-COMPOSE-001-DEV-23: offline tests for `api-db-stage.mjs` wired
// through the formal `runHarness` alongside the real `asterisk-stage.mjs`
// (and real `asterisk/runtime.mjs`). Only `worker`, `provider`, `driveCall`,
// the database callback double, API start/stop hooks, and the Asterisk child
// process double are synthetic. No PostgreSQL, API, PBX, SIP, Docker, or
// network activity occurs.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { PINS } from "../asterisk/readiness.mjs";
import { inspectRuntime } from "../asterisk/runtime.mjs";
import {
  artifactRef,
  DETERMINISTIC,
  digestBytes,
  fixtureSha256,
} from "../evidence/format.mjs";
import { wiring } from "../run.mjs";
import {
  ApiDbStageError,
  createApiDbStageFactory,
  DEFAULT_API_DB_TIMEOUT_MS,
} from "./api-db-stage.mjs";
import { createAsteriskStageFactory } from "./asterisk-stage.mjs";
import { LIMITS } from "./isolated-wiring.mjs";
import {
  createLifecycleCancellation,
  createManualScheduler,
} from "./lifecycle.mjs";
import { RESOURCE_PIN_FIELDS } from "./resource-pins.mjs";
import { FIELD_STAGES } from "./resource-readback.mjs";
import {
  EXIT_CODES,
  formatReport,
  REQUIRED_STAGE_IDS,
  runHarness,
} from "./run-harness.mjs";
import { SMOKE_STEP_IDS } from "./smoke-plan.mjs";

const offline = () => assert.fail("unexpected network activity");
const fetchGuard = mock.method(globalThis, "fetch", offline);
const socketGuard = mock.method(Socket.prototype, "connect", offline);
const scratch = mkdtempSync(join(tmpdir(), "voice-api-db-stage-"));
after(() => {
  rmSync(scratch, { recursive: true, force: true });
  assert.equal(fetchGuard.mock.callCount(), 0);
  assert.equal(socketGuard.mock.callCount(), 0);
  mock.restoreAll();
});

const entry = fileURLToPath(new URL("../run.mjs", import.meta.url));
const candidateSha = "ab".repeat(20);
const profile = "D1_contract_unit";
const id = (label) => digestBytes(`api-db-stage-fixture:${label}`);
const SECRET_USER = "voice_secret_user";
const SECRET_PASS = "hunter2-super-secret";
const SECRET_URL = `postgresql://${SECRET_USER}:${SECRET_PASS}@127.0.0.1:5432/voice_audio_test`;
const SECRET_TOKEN = "Bearer tok_live_very_secret_value";
const DEFAULT_ARI = Object.freeze({
  httpBaseUrl: "http://127.0.0.1:18088",
  wsBaseUrl: "ws://127.0.0.1:18089",
});

let nsSeq = 0;
function freshNamespace(label = "run") {
  nsSeq += 1;
  return digestBytes(`api-db-stage-ns:${label}:${nsSeq}:${Math.random()}`);
}

let nextPid = 5000;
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

function makeBuild(runNamespaceHash) {
  return {
    runNamespaceHash,
    sourceCommit: PINS.sourceCommit,
    asteriskVersion: PINS.asteriskVersion,
    pjprojectVersion: PINS.pjprojectVersion,
    srtpVersion: PINS.srtpVersion,
    requiredTimingModule: PINS.requiredTimingModule,
    preflightExitCode: 0,
  };
}

function makePreStart(runNamespaceHash) {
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
  };
}

function makeRealAsteriskFactory(approvedScope, overrides = {}) {
  const proc = overrides.proc ?? new FakeProcess();
  const clock = makeClock();
  const readback = makeReadback(approvedScope);
  return {
    proc,
    factory: createAsteriskStageFactory({
      ari: DEFAULT_ARI,
      build: makeBuild(approvedScope.runNamespaceHash),
      driver: {
        spawn(authorizedIdentity) {
          Object.assign(proc, authorizedIdentity);
          return proc;
        },
        probePreStart: () => makePreStart(approvedScope.runNamespaceHash),
        now: clock.now,
        sleep: clock.sleep,
        pollIntervalMs: 5,
      },
      observeResources: () => readback,
      timeoutMs: 5000,
      ...overrides.options,
    }),
  };
}

function makeStubStageFactory(stageId, approvedScope, events, overrides = {}) {
  const readback = makeReadback(approvedScope);
  return () => ({
    timeoutMs: 5000,
    acquireResource(ctx) {
      events.push(`acquire:${stageId}`);
      return { stageId, dependsOn: [...ctx.resources.keys()] };
    },
    observeResources: () => readback,
    releaseResource() {
      events.push(`release:${stageId}`);
    },
    ...overrides,
  });
}

function makeSchema(approvedScope, overrides = {}) {
  return {
    postgres: "16.4",
    postgis: "3.4.2",
    migrationCount: 10,
    migrationSha256: approvedScope.migrationSha256,
    ...overrides,
  };
}

function assertNoSecrets(value) {
  const text = typeof value === "string" ? value : inspect(value, { depth: 8 });
  for (const secret of [SECRET_URL, SECRET_USER, SECRET_PASS, SECRET_TOKEN]) {
    assert.equal(text.includes(secret), false, `leaked secret: ${secret}`);
  }
  assert.equal(/postgres(?:ql)?:\/\//i.test(text), false, "leaked DB URL");
}

function makeHarnessOptions({
  approvedScope,
  apiDbFactory,
  asteriskFactory,
  events,
  workerOverrides,
  providerOverrides,
  driveCall,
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
      api_db: apiDbFactory,
      asterisk: asteriskFactory,
      worker: makeStubStageFactory(
        "worker",
        approvedScope,
        events,
        workerOverrides,
      ),
      provider: makeStubStageFactory(
        "provider",
        approvedScope,
        events,
        providerOverrides,
      ),
    },
    driveCall:
      driveCall ??
      (({ step }) => {
        events.push(`call:${step.id}`);
        return { status: "passed" };
      }),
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

// ---------------------------------------------------------------------------
// 1. Synchronous construction & factory discipline
// ---------------------------------------------------------------------------

test("createApiDbStageFactory and returned factory are synchronous and start nothing", () => {
  const ns = freshNamespace("sync");
  const approvedScope = makeScope(ns);
  const calls = [];
  const factory = createApiDbStageFactory({
    env: () => {
      calls.push("env");
      return {};
    },
    withDatabase: () => {
      calls.push("withDatabase");
      return new Promise(() => {});
    },
    startApi: () => {
      calls.push("startApi");
    },
    stopApi: () => {
      calls.push("stopApi");
    },
    observeResources: () => {
      calls.push("observeResources");
      return makeReadback(approvedScope);
    },
  });

  const spec = factory({
    runId: "sync-check",
    candidateSha,
    profile,
    approvedScope,
  });

  assert.equal(spec instanceof Promise, false);
  assert.equal(spec.timeoutMs, DEFAULT_API_DB_TIMEOUT_MS);
  assert.equal(typeof spec.acquireResource, "function");
  assert.equal(typeof spec.observeResources, "function");
  assert.equal(typeof spec.releaseResource, "function");
  assert.deepEqual(calls, []);
});

test("createApiDbStageFactory validates options synchronously", () => {
  const valid = {
    env: {},
    withDatabase: async () => {},
    startApi: async () => ({}),
    stopApi: async () => {},
    observeResources: async () => ({}),
  };
  assert.throws(() => createApiDbStageFactory(null), TypeError);
  assert.throws(
    () => createApiDbStageFactory({ ...valid, withDatabase: "bad" }),
    TypeError,
  );
  assert.throws(
    () => createApiDbStageFactory({ ...valid, startApi: null }),
    TypeError,
  );
  assert.throws(
    () => createApiDbStageFactory({ ...valid, stopApi: 42 }),
    TypeError,
  );
  assert.throws(
    () => createApiDbStageFactory({ ...valid, observeResources: {} }),
    TypeError,
  );
  assert.throws(
    () => createApiDbStageFactory({ ...valid, env: "bad" }),
    TypeError,
  );
  assert.throws(
    () => createApiDbStageFactory({ ...valid, env: undefined }),
    TypeError,
  );
  assert.throws(
    () => createApiDbStageFactory({ ...valid, env: [] }),
    TypeError,
  );
  assert.throws(
    () => createApiDbStageFactory({ ...valid, env: new Date() }),
    TypeError,
  );
  assert.doesNotThrow(() =>
    createApiDbStageFactory({ ...valid, env: process.env }),
  );
  assert.throws(() => createApiDbStageFactory({ ...valid, timeoutMs: 0 }));
});

// ---------------------------------------------------------------------------
// 2. Full runHarness happy path + release order + credential isolation
// ---------------------------------------------------------------------------

test("runHarness acquires api_db + asterisk, runs ten steps, and stops API before ending DB callback", async () => {
  const ns = freshNamespace("happy");
  const approvedScope = makeScope(ns);
  const events = [];
  const seenApiConnections = [];
  const seenDownstreamResources = [];
  const observedCallArgs = [];

  const readbackWithoutMigration = makeReadback(approvedScope);
  delete readbackWithoutMigration.migrationSha256;

  let stopApiCalls = 0;
  let dbOuterCalls = 0;
  const apiDbFactory = createApiDbStageFactory({
    env: () => ({ VOICE_AUDIO_HOSTED_PG: "1" }),
    withDatabase: async (env, use) => {
      dbOuterCalls += 1;
      assert.equal(env.VOICE_AUDIO_HOSTED_PG, "1");
      events.push("db:create_and_migrate");
      try {
        await use({
          runId: "db-run-1",
          database: { kind: "fake-db" },
          connectionString: SECRET_URL,
          schema: makeSchema(approvedScope),
        });
        events.push("db:callback_returned");
      } finally {
        events.push("db:drop_verified");
      }
      events.push("db:outer_resolved");
    },
    startApi: async ({ connectionString, schema }) => {
      seenApiConnections.push(connectionString);
      assert.equal(schema.migrationSha256, approvedScope.migrationSha256);
      events.push("api:started");
      return { apiPid: 4242 };
    },
    stopApi: async (handle, info) => {
      stopApiCalls += 1;
      assert.deepEqual(handle, { apiPid: 4242 });
      assert.deepEqual(info, { lateArrival: false });
      events.push("api:stopped");
    },
    observeResources: (resource, ctx) => {
      observedCallArgs.push({ resource, ctx });
      // Intentionally omit migrationSha256: stage must fill from dbRun.schema.
      return readbackWithoutMigration;
    },
  });

  const { factory: asteriskFactory, proc } =
    makeRealAsteriskFactory(approvedScope);

  const result = await runHarness(
    makeHarnessOptions({
      approvedScope,
      apiDbFactory,
      asteriskFactory,
      events,
      driveCall: ({ step, resources }) => {
        if (step.id === SMOKE_STEP_IDS[0]) {
          seenDownstreamResources.push(resources.get("api_db"));
        }
        events.push(`call:${step.id}`);
        return { status: "passed" };
      },
    }),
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
  assert.deepEqual(seenApiConnections, [SECRET_URL]);
  assert.equal(
    Object.hasOwn(seenDownstreamResources[0], "connectionString"),
    false,
  );
  assert.equal(observedCallArgs.length, 1);
  assert.equal(Object.hasOwn(observedCallArgs[0].ctx, "approvedScope"), false);
  assertNoSecrets(formatReport(result));

  // Verify real Asterisk process stopped once via SIGTERM.
  assert.deepEqual(proc.calls, ["SIGTERM"]);
  assert.equal(inspectRuntime(ns).status, "stopped");

  // Verify strict release order: reverse stages, then API stop -> DB callback exit -> DB drop -> outer resolve.
  const idxProviderRelease = events.indexOf("release:provider");
  const idxWorkerRelease = events.indexOf("release:worker");
  const idxApiStop = events.indexOf("api:stopped");
  const idxDbCallbackReturned = events.indexOf("db:callback_returned");
  const idxDbDrop = events.indexOf("db:drop_verified");
  const idxDbOuterResolved = events.indexOf("db:outer_resolved");
  assert.ok(idxProviderRelease < idxWorkerRelease);
  assert.ok(idxWorkerRelease < idxApiStop);
  assert.ok(idxApiStop < idxDbCallbackReturned);
  assert.ok(idxDbCallbackReturned < idxDbDrop);
  assert.ok(idxDbDrop < idxDbOuterResolved);
  assert.equal(stopApiCalls, 1);
  assert.equal(dbOuterCalls, 1);
});

// ---------------------------------------------------------------------------
// 3. Database & API cleanup failures
// ---------------------------------------------------------------------------

test("database cleanup failure marks the whole run failed and never released", async () => {
  const ns = freshNamespace("db-cleanup-fail");
  const approvedScope = makeScope(ns);
  const events = [];

  const apiDbFactory = createApiDbStageFactory({
    env: {},
    withDatabase: async (_env, use) => {
      await use({
        runId: "db-run-cleanup-fail",
        database: { kind: "fake-db" },
        connectionString: SECRET_URL,
        schema: makeSchema(approvedScope),
      });
      events.push("db:drop_failed");
      throw new Error(
        `DROP DATABASE failed for ${SECRET_URL} (${SECRET_TOKEN})`,
      );
    },
    startApi: async () => {
      events.push("api:started");
      return { apiPid: 100 };
    },
    stopApi: async () => {
      events.push("api:stopped");
    },
    observeResources: () => makeReadback(approvedScope),
  });

  const { factory: asteriskFactory } = makeRealAsteriskFactory(approvedScope);
  const result = await runHarness(
    makeHarnessOptions({
      approvedScope,
      apiDbFactory,
      asteriskFactory,
      events,
    }),
  );

  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.phase, "cleanup");
  assert.equal(result.firstFailure.stageId, "api_db");
  assert.equal(result.firstFailure.reason, "release_failed");
  const apiDbCleanup = result.cleanup.find((row) => row.id === "api_db");
  assert.equal(apiDbCleanup.status, "release_failed");
  assert.equal(apiDbCleanup.error instanceof ApiDbStageError, true);
  assert.equal(apiDbCleanup.error.reason, "db_cleanup_failed");
  assert.ok(events.indexOf("api:stopped") < events.indexOf("db:drop_failed"));
  assertNoSecrets(result);
  assertNoSecrets(formatReport(result));
});

test("stopApi failure still ends DB callback, drops DB, and reports release_failed", async () => {
  const ns = freshNamespace("api-stop-fail");
  const approvedScope = makeScope(ns);
  const events = [];

  const apiDbFactory = createApiDbStageFactory({
    env: {},
    withDatabase: async (_env, use) => {
      await use({
        runId: "db-run-stop-fail",
        database: { kind: "fake-db" },
        connectionString: SECRET_URL,
        schema: makeSchema(approvedScope),
      });
      events.push("db:dropped");
    },
    startApi: async () => ({ apiPid: 101 }),
    stopApi: async () => {
      events.push("api:stop_threw");
      throw new Error(`stopApi failed for ${SECRET_URL}`);
    },
    observeResources: () => makeReadback(approvedScope),
  });

  const { factory: asteriskFactory } = makeRealAsteriskFactory(approvedScope);
  const result = await runHarness(
    makeHarnessOptions({
      approvedScope,
      apiDbFactory,
      asteriskFactory,
      events,
    }),
  );

  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.phase, "cleanup");
  assert.equal(result.firstFailure.stageId, "api_db");
  assert.equal(result.firstFailure.reason, "release_failed");
  assert.deepEqual(events.slice(-2), ["api:stop_threw", "db:dropped"]);
  assert.equal(
    result.cleanup.find((row) => row.id === "api_db").status,
    "release_failed",
  );
  assertNoSecrets(result);
  assertNoSecrets(formatReport(result));
});

test("direct repeated releaseResource releases API and DB only once", async () => {
  const ns = freshNamespace("double-release");
  const approvedScope = makeScope(ns);
  let stopApiCalls = 0;
  let dbOuterExits = 0;

  const factory = createApiDbStageFactory({
    env: {},
    withDatabase: async (_env, use) => {
      await use({
        runId: "db-double",
        database: {},
        connectionString: SECRET_URL,
        schema: makeSchema(approvedScope),
      });
      dbOuterExits += 1;
    },
    startApi: async () => ({ id: "api-1" }),
    stopApi: async () => {
      stopApiCalls += 1;
    },
    observeResources: () => makeReadback(approvedScope),
  });

  const stage = factory({
    runId: "double-release",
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

  assert.equal(stopApiCalls, 1);
  assert.equal(dbOuterExits, 1);
});

// ---------------------------------------------------------------------------
// 4. Cancellation during migration and startApi
// ---------------------------------------------------------------------------

test("cancellation during migration ends DB callback immediately without starting API and confirms DB removal", async () => {
  const ns = freshNamespace("cancel-during-migration");
  const approvedScope = makeScope(ns);
  const events = [];
  const cancellation = createLifecycleCancellation();
  let startApiCalls = 0;
  let stopApiCalls = 0;
  let dbDropped = false;

  const apiDbFactory = createApiDbStageFactory({
    env: {},
    withDatabase: async (_env, use) => {
      events.push("db:migrating");
      // Cancel flips during migration, before callback starts API.
      cancellation.cancel("user_cancelled");
      await use({
        runId: "db-cancel-migration",
        database: {},
        connectionString: SECRET_URL,
        schema: makeSchema(approvedScope),
      });
      events.push("db:callback_ended");
      await Promise.resolve();
      dbDropped = true;
      events.push("db:dropped");
    },
    startApi: async () => {
      startApiCalls += 1;
      events.push("api:started");
      return { apiPid: 200 };
    },
    stopApi: async () => {
      stopApiCalls += 1;
      events.push("api:stopped");
    },
    observeResources: () => makeReadback(approvedScope),
  });

  const { factory: asteriskFactory } = makeRealAsteriskFactory(approvedScope);
  const result = await runHarness(
    makeHarnessOptions({
      approvedScope,
      apiDbFactory,
      asteriskFactory,
      events,
      cancellation,
    }),
  );

  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.phase, "acquire");
  assert.equal(result.firstFailure.stageId, "api_db");
  assert.equal(startApiCalls, 0);
  assert.equal(stopApiCalls, 0);
  // Settle late arrivals before asserting final DB removal confirmation.
  assert.equal(dbDropped, true);
  assert.deepEqual(events, ["db:migrating", "db:callback_ended", "db:dropped"]);
  assert.deepEqual(
    result.lateArrivals.map(({ id: stageId, status, error }) => ({
      stageId,
      status,
      code: error?.code,
    })),
    [{ stageId: "api_db", status: "late_failed", code: "api_db_cancelled" }],
  );
});

test("direct acquireResource cancellation during migration rejects only after DB removal completes", async () => {
  const ns = freshNamespace("direct-cancel-migration");
  const approvedScope = makeScope(ns);
  let cancelled = false;
  let startApiCalls = 0;
  let dbRemoved = false;

  const factory = createApiDbStageFactory({
    env: {},
    withDatabase: async (_env, use) => {
      cancelled = true;
      await use({
        runId: "db-direct-cancel",
        database: {},
        connectionString: SECRET_URL,
        schema: makeSchema(approvedScope),
      });
      await new Promise((resolve) => setImmediate(resolve));
      dbRemoved = true;
    },
    startApi: async () => {
      startApiCalls += 1;
      return {};
    },
    stopApi: async () => {},
    observeResources: () => makeReadback(approvedScope),
  });

  const stage = factory({
    runId: "direct-cancel",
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
      assert.equal(error instanceof ApiDbStageError, true);
      assert.equal(error.code, "api_db_cancelled");
      return true;
    },
  );
  assert.equal(startApiCalls, 0);
  assert.equal(dbRemoved, true);
});

test("cancellation during startApi stops API once and removes DB once", async () => {
  const ns = freshNamespace("cancel-during-api-start");
  const approvedScope = makeScope(ns);
  const events = [];
  let cancelled = false;
  let stopApiCalls = 0;
  let dbRemoved = false;

  const factory = createApiDbStageFactory({
    env: {},
    withDatabase: async (_env, use) => {
      await use({
        runId: "db-cancel-api",
        database: {},
        connectionString: SECRET_URL,
        schema: makeSchema(approvedScope),
      });
      events.push("db:dropped");
      dbRemoved = true;
    },
    startApi: async () => {
      events.push("api:starting");
      cancelled = true;
      return { apiPid: 303 };
    },
    stopApi: async () => {
      stopApiCalls += 1;
      events.push("api:stopped");
    },
    observeResources: () => makeReadback(approvedScope),
  });

  const stage = factory({
    runId: "cancel-api",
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
      assert.equal(error instanceof ApiDbStageError, true);
      assert.equal(error.code, "api_db_cancelled");
      return true;
    },
  );
  assert.equal(stopApiCalls, 1);
  assert.equal(dbRemoved, true);
  assert.deepEqual(events, ["api:starting", "api:stopped", "db:dropped"]);
});

test("DB cleanup failure after migration cancellation reports api_db_cleanup_failed", async () => {
  const ns = freshNamespace("cancel-db-cleanup-fail");
  const approvedScope = makeScope(ns);
  let cancelled = false;

  const factory = createApiDbStageFactory({
    env: {},
    withDatabase: async (_env, use) => {
      cancelled = true;
      await use({
        runId: "db-cancel-cleanup-fail",
        database: {},
        connectionString: SECRET_URL,
        schema: makeSchema(approvedScope),
      });
      throw new Error(`DROP failed ${SECRET_URL}`);
    },
    startApi: async () => ({}),
    stopApi: async () => {},
    observeResources: () => makeReadback(approvedScope),
  });

  const stage = factory({
    runId: "cancel-cleanup-fail",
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
      assert.equal(error instanceof ApiDbStageError, true);
      assert.equal(error.code, "api_db_cleanup_failed");
      assert.equal(error.reason, "db_cleanup_failed");
      assertNoSecrets(error);
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// 5. Slow migrations under the limits of run.mjs
// ---------------------------------------------------------------------------

test("run.mjs gives every stage its whole limit and stays within 900 s", () => {
  const { acquireMs, callMs, drainMs, releaseMs } = wiring.timeouts;
  const { apiDbStage, asteriskStage, workerStage } = LIMITS;
  const providerStage = 15_000; // Reserved in compose/README.md.
  assert.equal(
    apiDbStage + asteriskStage + workerStage + providerStage,
    acquireMs,
  );
  const worstCase =
    acquireMs +
    SMOKE_STEP_IDS.length * callMs +
    drainMs +
    REQUIRED_STAGE_IDS.length * releaseMs;
  assert.equal(worstCase, 880_000);
});

test("a 200 s migration exhausts the stage limit and late arrival cleans up once", async () => {
  const ns = freshNamespace("timeout-200s-migration");
  const approvedScope = makeScope(ns);
  const events = [];
  const scheduler = createManualScheduler(0);
  let finishMigration;
  let markMigrationStarted;
  const migrationStarted = new Promise((resolve) => {
    markMigrationStarted = resolve;
  });
  let stopApiCalls = 0;
  let dbDrops = 0;

  const apiDbFactory = createApiDbStageFactory({
    env: {},
    timeoutMs: LIMITS.apiDbStage,
    withDatabase: async (_env, use) => {
      markMigrationStarted();
      await new Promise((resolve) => {
        finishMigration = resolve;
      });
      await use({
        runId: "db-slow-200s",
        database: {},
        connectionString: SECRET_URL,
        schema: makeSchema(approvedScope),
      });
      dbDrops += 1;
      events.push("db:late_dropped");
    },
    startApi: async () => {
      events.push("api:late_started");
      return { apiPid: 404 };
    },
    stopApi: async (_handle, info) => {
      stopApiCalls += 1;
      events.push(`api:late_stopped:${info.lateArrival}`);
    },
    observeResources: () => makeReadback(approvedScope),
  });

  const { factory: asteriskFactory } = makeRealAsteriskFactory(approvedScope);
  const runPromise = runHarness(
    makeHarnessOptions({
      approvedScope,
      apiDbFactory,
      asteriskFactory,
      events,
      scheduler,
      timeouts: wiring.timeouts,
    }),
  );

  // Let api_db start migrating, then advance to the exact limit of the stage.
  await migrationStarted;
  scheduler.advance(200_000);
  // Now resolve the late migration.
  finishMigration();

  const result = await runPromise;
  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.phase, "acquire");
  assert.equal(result.firstFailure.stageId, "api_db");
  assert.equal(result.firstFailure.reason, "stage_deadline_elapsed");
  assert.deepEqual(
    result.lateArrivals.map(({ id: stageId, status }) => ({ stageId, status })),
    [{ stageId: "api_db", status: "late_released" }],
  );
  assert.equal(stopApiCalls, 1);
  assert.equal(dbDrops, 1);
  assert.deepEqual(events, [
    "api:late_started",
    "api:late_stopped:true",
    "db:late_dropped",
  ]);
});

test("an overall limit below the sum of the stages cuts a later stage short", async () => {
  const ns = freshNamespace("timeout-170s-plus-15s");
  const approvedScope = makeScope(ns);
  const events = [];
  const scheduler = createManualScheduler(0);
  let finishMigration;
  let markMigrationStarted;
  const migrationStarted = new Promise((resolve) => {
    markMigrationStarted = resolve;
  });
  let finishAsterisk;
  let markAsteriskStarted;
  const asteriskStarted = new Promise((resolve) => {
    markAsteriskStarted = resolve;
  });
  let apiStopped = 0;
  let dbDropped = 0;

  const apiDbFactory = createApiDbStageFactory({
    env: {},
    timeoutMs: 180_000,
    withDatabase: async (_env, use) => {
      markMigrationStarted();
      await new Promise((resolve) => {
        finishMigration = resolve;
      });
      await use({
        runId: "db-170s",
        database: {},
        connectionString: SECRET_URL,
        schema: makeSchema(approvedScope),
      });
      dbDropped += 1;
      events.push("db:dropped");
    },
    startApi: async () => ({ apiPid: 505 }),
    stopApi: async () => {
      apiStopped += 1;
      events.push("api:stopped");
    },
    observeResources: () => makeReadback(approvedScope),
  });

  const asteriskFactory = createAsteriskStageFactory({
    ari: DEFAULT_ARI,
    build: makeBuild(ns),
    driver: {
      spawn(authorizedIdentity) {
        const proc = new FakeProcess();
        Object.assign(proc, authorizedIdentity);
        return proc;
      },
      probePreStart: async () => {
        markAsteriskStarted();
        await new Promise((resolve) => {
          finishAsterisk = resolve;
        });
        return makePreStart(ns);
      },
      now: () => scheduler.now(),
      sleep: (ms) =>
        new Promise((resolve) => {
          scheduler.setTimer(ms, resolve);
        }),
      pollIntervalMs: 1000,
    },
    observeResources: () => makeReadback(approvedScope),
    timeoutMs: 15_000,
  });

  const runPromise = runHarness(
    makeHarnessOptions({
      approvedScope,
      apiDbFactory,
      asteriskFactory,
      events,
      scheduler,
      timeouts: { ...wiring.timeouts, acquireMs: 180_000 },
    }),
  );

  await migrationStarted;
  scheduler.advance(170_000);
  finishMigration();
  await asteriskStarted;
  // Only 10s remain in overall 180s budget, even though asterisk wants 15s.
  scheduler.advance(10_000);
  finishAsterisk();

  const result = await runPromise;
  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.phase, "acquire");
  assert.equal(result.firstFailure.stageId, "asterisk");
  assert.equal(result.firstFailure.reason, "stage_deadline_elapsed");
  assert.deepEqual(result.cleanup, [{ id: "api_db", status: "released" }]);
  assert.equal(apiStopped, 1);
  assert.equal(dbDropped, 1);
  assert.deepEqual(events, ["api:stopped", "db:dropped"]);
});

// ---------------------------------------------------------------------------
// 6. Readback pins: never copied from approvedScope; every missing field fails
// ---------------------------------------------------------------------------

test("missing or drifted dbRun.schema.migrationSha256 rejects even if observeResources echoes approvedScope", async () => {
  for (const [label, schemaOverride, expectedReason] of [
    ["missing", { migrationSha256: undefined }, "migrationSha256_missing"],
    [
      "mismatch",
      { migrationSha256: id("other-migration") },
      "migrationSha256_mismatch",
    ],
  ]) {
    const ns = freshNamespace(`migration-${label}`);
    const approvedScope = makeScope(ns);
    const events = [];
    let apiStopped = 0;
    let dbDropped = 0;

    const apiDbFactory = createApiDbStageFactory({
      env: {},
      withDatabase: async (_env, use) => {
        await use({
          runId: `db-${label}`,
          database: {},
          connectionString: SECRET_URL,
          schema: makeSchema(approvedScope, schemaOverride),
        });
        dbDropped += 1;
        events.push("db:dropped");
      },
      startApi: async () => ({ apiPid: 600 }),
      stopApi: async () => {
        apiStopped += 1;
        events.push("api:stopped");
      },
      // Attempts to spoof approved migrationSha256; stage must override with schema.migrationSha256.
      observeResources: () => makeReadback(approvedScope),
    });

    const { factory: asteriskFactory } = makeRealAsteriskFactory(approvedScope);
    const result = await runHarness(
      makeHarnessOptions({
        approvedScope,
        apiDbFactory,
        asteriskFactory,
        events,
      }),
    );

    assert.equal(result.status, "failed", label);
    assert.equal(result.firstFailure.phase, "acquire", label);
    assert.equal(result.firstFailure.stageId, "api_db", label);
    assert.equal(result.firstFailure.error.reason, expectedReason, label);
    assert.equal(apiStopped, 1, label);
    assert.equal(dbDropped, 1, label);
    assert.deepEqual(events, ["api:stopped", "db:dropped"], label);
  }
});

test("omitting any other pinned field stops the run where it is due and cleans up API and DB once", async () => {
  const fieldsToOmit = [
    "runNamespaceHash",
    ...RESOURCE_PIN_FIELDS.filter((name) => name !== "migrationSha256"),
    "pbxModuleManifest",
    "audioProfile",
  ];
  for (const field of fieldsToOmit) {
    const ns = freshNamespace(`omit-${field}`);
    const approvedScope = makeScope(ns);
    const events = [];
    let apiStopped = 0;
    let dbDropped = 0;
    const incomplete = makeReadback(approvedScope);
    delete incomplete[field];
    const observeResources = () => incomplete;

    const apiDbFactory = createApiDbStageFactory({
      env: {},
      withDatabase: async (_env, use) => {
        await use({
          runId: `db-omit-${field}`,
          database: {},
          connectionString: SECRET_URL,
          schema: makeSchema(approvedScope),
        });
        dbDropped += 1;
      },
      startApi: async () => ({ apiPid: 700 }),
      stopApi: async () => {
        apiStopped += 1;
      },
      observeResources,
    });

    const { factory: asteriskFactory, proc } = makeRealAsteriskFactory(
      approvedScope,
      { options: { observeResources } },
    );
    const result = await runHarness(
      makeHarnessOptions({
        approvedScope,
        apiDbFactory,
        asteriskFactory,
        events,
        workerOverrides: { observeResources },
        providerOverrides: { observeResources },
      }),
    );

    const stageId = FIELD_STAGES[field];
    const started = REQUIRED_STAGE_IDS.slice(
      0,
      REQUIRED_STAGE_IDS.indexOf(stageId) + 1,
    );
    const stubs = started.filter((id) => ["worker", "provider"].includes(id));
    assert.equal(result.status, "failed", field);
    assert.equal(result.firstFailure.stageId, stageId, field);
    assert.equal(result.firstFailure.error.reason, `${field}_missing`, field);
    assert.deepEqual(
      events,
      [
        ...stubs.map((id) => `acquire:${id}`),
        ...stubs.map((id) => `release:${id}`).reverse(),
      ],
      field,
    );
    assert.deepEqual(
      proc.calls,
      started.includes("asterisk") ? ["SIGTERM"] : [],
      field,
    );
    assert.equal(apiStopped, 1, field);
    assert.equal(dbDropped, 1, field);
  }
});

// ---------------------------------------------------------------------------
// 7. Secret & connection-string redaction across all failure paths
// ---------------------------------------------------------------------------

test("errors from withDatabase, startApi, observeResources, and env never leak DB URL or secrets", async () => {
  const cases = [
    {
      label: "env",
      overrides: {
        env: () => {
          throw new Error(`env failed ${SECRET_URL} ${SECRET_TOKEN}`);
        },
      },
      expectedReason: "env_failed",
    },
    {
      label: "withDatabase",
      overrides: {
        withDatabase: async () => {
          throw new Error(`connect failed ${SECRET_URL} ${SECRET_TOKEN}`);
        },
      },
      expectedReason: "db_acquire_failed",
    },
    {
      label: "startApi",
      overrides: {
        startApi: async () => {
          throw new Error(`api failed ${SECRET_URL} ${SECRET_TOKEN}`);
        },
      },
      expectedReason: "api_start_failed",
    },
    {
      label: "observe_non_object",
      overrides: {
        observeResources: async () => null,
      },
      expectedReason: "no_observation",
    },
    {
      label: "observeResources",
      overrides: {
        observeResources: async () => {
          throw new Error(`readback failed ${SECRET_URL} ${SECRET_TOKEN}`);
        },
      },
      expectedReason: "no_observation",
    },
  ];

  for (const item of cases) {
    const ns = freshNamespace(`redact-${item.label}`);
    const approvedScope = makeScope(ns);
    const events = [];
    const apiDbFactory = createApiDbStageFactory({
      env: {},
      withDatabase: async (_env, use) => {
        await use({
          runId: `db-redact-${item.label}`,
          database: {},
          connectionString: SECRET_URL,
          schema: makeSchema(approvedScope),
        });
      },
      startApi: async () => ({ apiPid: 800 }),
      stopApi: async () => {},
      observeResources: () => makeReadback(approvedScope),
      ...item.overrides,
    });
    const { factory: asteriskFactory } = makeRealAsteriskFactory(approvedScope);
    const result = await runHarness(
      makeHarnessOptions({
        approvedScope,
        apiDbFactory,
        asteriskFactory,
        events,
      }),
    );

    assert.equal(result.status, "failed", item.label);
    assert.equal(result.firstFailure.error.reason, item.expectedReason);
    assertNoSecrets(result);
    assertNoSecrets(formatReport(result));
  }
});

// ---------------------------------------------------------------------------
// 8. Cancellation, and the formal run.mjs request (missing_stage at provider)
// ---------------------------------------------------------------------------

test("pre-cancelled acquireResource rejects without starting DB or API", async () => {
  const ns = freshNamespace("pre-cancelled");
  const approvedScope = makeScope(ns);
  let dbCalls = 0;
  let apiCalls = 0;

  const factory = createApiDbStageFactory({
    env: {},
    withDatabase: async () => {
      dbCalls += 1;
    },
    startApi: async () => {
      apiCalls += 1;
      return {};
    },
    stopApi: async () => {},
    observeResources: () => makeReadback(approvedScope),
  });
  const stage = factory({
    runId: "pre-cancelled",
    candidateSha,
    profile,
    approvedScope,
  });

  await assert.rejects(
    stage.acquireResource({
      cancelled: () => true,
      now: () => 0,
      resources: new Map(),
    }),
    (error) => {
      assert.equal(error instanceof ApiDbStageError, true);
      assert.equal(error.code, "api_db_cancelled");
      return true;
    },
  );
  assert.equal(dbCalls, 0);
  assert.equal(apiCalls, 0);
});

test("DB cleanup failure during reverse unwind after asterisk failure is recorded as release_failed", async () => {
  const ns = freshNamespace("unwind-db-cleanup-fail");
  const approvedScope = makeScope(ns);
  const events = [];

  const apiDbFactory = createApiDbStageFactory({
    env: {},
    withDatabase: async (_env, use) => {
      await use({
        runId: "db-unwind-fail",
        database: {},
        connectionString: SECRET_URL,
        schema: makeSchema(approvedScope),
      });
      events.push("db:drop_failed");
      throw new Error(`DROP failed ${SECRET_URL}`);
    },
    startApi: async () => ({ apiPid: 909 }),
    stopApi: async () => {
      events.push("api:stopped");
    },
    observeResources: () => makeReadback(approvedScope),
  });

  const asteriskFactory = createAsteriskStageFactory({
    ari: DEFAULT_ARI,
    build: { ...makeBuild(ns), preflightExitCode: 1 },
    driver: {
      spawn: () => new FakeProcess(),
      probePreStart: () => makePreStart(ns),
    },
    observeResources: () => makeReadback(approvedScope),
    timeoutMs: 5000,
  });

  const result = await runHarness(
    makeHarnessOptions({
      approvedScope,
      apiDbFactory,
      asteriskFactory,
      events,
    }),
  );

  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.phase, "acquire");
  assert.equal(result.firstFailure.stageId, "asterisk");
  assert.equal(result.cleanup.length, 1);
  assert.equal(result.cleanup[0].id, "api_db");
  assert.equal(result.cleanup[0].status, "release_failed");
  assert.deepEqual(events, ["api:stopped", "db:drop_failed"]);
  assertNoSecrets(result);
  assertNoSecrets(formatReport(result));
});

test("process.env is accepted directly and via factory function without mutating process.env", async () => {
  const sentinelKey = "VOICE_AUDIO_STAGE_ENV_SENTINEL_DEV23";
  const previousSentinel = process.env[sentinelKey];
  try {
    for (const [label, envOption] of [
      ["direct", process.env],
      ["factory", () => process.env],
    ]) {
      const ns = freshNamespace(`process-env-${label}`);
      const approvedScope = makeScope(ns);
      const events = [];
      let receivedEnv = null;
      const apiDbFactory = createApiDbStageFactory({
        env: envOption,
        withDatabase: async (env, use) => {
          receivedEnv = env;
          env[sentinelKey] = `mutated-${label}`;
          await use({
            runId: `db-env-${label}`,
            database: {},
            connectionString: SECRET_URL,
            schema: makeSchema(approvedScope),
          });
        },
        startApi: async () => ({ apiPid: 111 }),
        stopApi: async () => {},
        observeResources: () => makeReadback(approvedScope),
      });
      const { factory: asteriskFactory } =
        makeRealAsteriskFactory(approvedScope);
      const result = await runHarness(
        makeHarnessOptions({
          approvedScope,
          apiDbFactory,
          asteriskFactory,
          events,
        }),
      );
      assert.equal(result.status, "passed", label);
      assert.equal(receivedEnv.PATH, process.env.PATH, label);
      assert.notEqual(receivedEnv, process.env, label);
      assert.equal(Object.hasOwn(process.env, sentinelKey), false, label);
    }
  } finally {
    if (previousSentinel === undefined) delete process.env[sentinelKey];
    else process.env[sentinelKey] = previousSentinel;
  }

  for (const [label, badEnv] of [
    ["array", () => []],
    ["null", () => null],
  ]) {
    const ns = freshNamespace(`bad-env-${label}`);
    const approvedScope = makeScope(ns);
    const events = [];
    const apiDbFactory = createApiDbStageFactory({
      env: badEnv,
      withDatabase: async () => {
        assert.fail("withDatabase must not run for invalid env");
      },
      startApi: async () => ({}),
      stopApi: async () => {},
      observeResources: () => makeReadback(approvedScope),
    });
    const { factory: asteriskFactory } = makeRealAsteriskFactory(approvedScope);
    const result = await runHarness(
      makeHarnessOptions({
        approvedScope,
        apiDbFactory,
        asteriskFactory,
        events,
      }),
    );
    assert.equal(result.status, "failed", label);
    assert.equal(result.firstFailure.error.code, "api_db_env_failed", label);
    assert.equal(result.firstFailure.error.reason, "invalid_env", label);
  }
});

test("stopApi failure after cancellation during startApi reports api_db_stop_api_failed", async () => {
  const ns = freshNamespace("cancel-startapi-stop-fail");
  const approvedScope = makeScope(ns);
  const events = [];
  let cancelled = false;
  let stopApiCalls = 0;
  let dbDropped = 0;

  const factory = createApiDbStageFactory({
    env: {},
    withDatabase: async (_env, use) => {
      await use({
        runId: "db-cancel-stop-fail",
        database: {},
        connectionString: SECRET_URL,
        schema: makeSchema(approvedScope),
      });
      dbDropped += 1;
      events.push("db:dropped");
    },
    startApi: async () => {
      events.push("api:starting");
      cancelled = true;
      return { apiPid: 304 };
    },
    stopApi: async () => {
      stopApiCalls += 1;
      events.push("api:stop_threw");
      throw new Error(`stopApi failed ${SECRET_URL} ${SECRET_TOKEN}`);
    },
    observeResources: () => makeReadback(approvedScope),
  });

  const stage = factory({
    runId: "cancel-startapi-stop-fail",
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
      assert.equal(error instanceof ApiDbStageError, true);
      assert.equal(error.code, "api_db_stop_api_failed");
      assert.equal(error.reason, "api_stop_failed");
      assertNoSecrets(error);
      return true;
    },
  );
  assert.equal(stopApiCalls, 1);
  assert.equal(dbDropped, 1);
  assert.deepEqual(events, ["api:starting", "api:stop_threw", "db:dropped"]);

  // Also verify via formal runHarness.
  const ns2 = freshNamespace("cancel-startapi-stop-fail-harness");
  const approvedScope2 = makeScope(ns2);
  const events2 = [];
  const cancellation = createLifecycleCancellation();
  let harnessStopCalls = 0;
  let harnessDbDrops = 0;

  const apiDbFactory = createApiDbStageFactory({
    env: {},
    withDatabase: async (_env, use) => {
      await use({
        runId: "db-cancel-stop-fail-h",
        database: {},
        connectionString: SECRET_URL,
        schema: makeSchema(approvedScope2),
      });
      harnessDbDrops += 1;
      events2.push("db:dropped");
    },
    startApi: async () => {
      events2.push("api:starting");
      cancellation.cancel("user_cancelled");
      return { apiPid: 305 };
    },
    stopApi: async () => {
      harnessStopCalls += 1;
      events2.push("api:stop_threw");
      throw new Error(`stopApi failed ${SECRET_URL} ${SECRET_TOKEN}`);
    },
    observeResources: () => makeReadback(approvedScope2),
  });
  const { factory: asteriskFactory } = makeRealAsteriskFactory(approvedScope2);
  const result = await runHarness(
    makeHarnessOptions({
      approvedScope: approvedScope2,
      apiDbFactory,
      asteriskFactory,
      events: events2,
      cancellation,
    }),
  );
  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.phase, "acquire");
  assert.equal(result.firstFailure.stageId, "api_db");
  assert.equal(harnessStopCalls, 1);
  assert.equal(harnessDbDrops, 1);
  assert.deepEqual(events2, ["api:starting", "api:stop_threw", "db:dropped"]);
  assert.deepEqual(
    result.lateArrivals.map(({ id: stageId, status, error }) => ({
      stageId,
      status,
      code: error?.code,
      reason: error?.reason,
    })),
    [
      {
        stageId: "api_db",
        status: "late_failed",
        code: "api_db_stop_api_failed",
        reason: "api_stop_failed",
      },
    ],
  );
  assertNoSecrets(result);
  assertNoSecrets(formatReport(result));
});

test("withDatabase resolving without invoking callback rejects with api_db_callback_not_invoked", async () => {
  const ns = freshNamespace("callback-not-invoked");
  const approvedScope = makeScope(ns);
  const events = [];
  const apiDbFactory = createApiDbStageFactory({
    env: {},
    withDatabase: async () => {
      events.push("db:returned_without_use");
    },
    startApi: async () => {
      assert.fail("startApi must not run");
    },
    stopApi: async () => {
      assert.fail("stopApi must not run");
    },
    observeResources: () => makeReadback(approvedScope),
  });
  const { factory: asteriskFactory } = makeRealAsteriskFactory(approvedScope);
  const result = await runHarness(
    makeHarnessOptions({
      approvedScope,
      apiDbFactory,
      asteriskFactory,
      events,
    }),
  );
  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.phase, "acquire");
  assert.equal(result.firstFailure.stageId, "api_db");
  assert.equal(result.firstFailure.error instanceof ApiDbStageError, true);
  assert.equal(result.firstFailure.error.code, "api_db_callback_not_invoked");
  assert.equal(result.firstFailure.error.reason, "db_acquire_failed");
});

test("withDatabase passing an invalid dbRun without schema rejects with api_db_invalid_run", async () => {
  const ns = freshNamespace("invalid-db-run");
  const approvedScope = makeScope(ns);
  const events = [];
  let startApiCalls = 0;
  let dbOuterSettled = false;

  const apiDbFactory = createApiDbStageFactory({
    env: {},
    withDatabase: async (_env, use) => {
      await use({
        runId: "db-invalid-run",
        database: {},
        connectionString: SECRET_URL,
        schema: null,
      });
      dbOuterSettled = true;
    },
    startApi: async () => {
      startApiCalls += 1;
      return {};
    },
    stopApi: async () => {},
    observeResources: () => makeReadback(approvedScope),
  });
  const { factory: asteriskFactory } = makeRealAsteriskFactory(approvedScope);
  const result = await runHarness(
    makeHarnessOptions({
      approvedScope,
      apiDbFactory,
      asteriskFactory,
      events,
    }),
  );
  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.phase, "acquire");
  assert.equal(result.firstFailure.stageId, "api_db");
  assert.equal(result.firstFailure.error instanceof ApiDbStageError, true);
  assert.equal(result.firstFailure.error.code, "api_db_invalid_run");
  assert.equal(result.firstFailure.error.reason, "invalid_db_run");
  assert.equal(startApiCalls, 0);
  assert.equal(dbOuterSettled, true);
  assertNoSecrets(result);
  assertNoSecrets(formatReport(result));
});

test("formal run.mjs entry point still refuses valid requests, now at the provider stage", () => {
  const ns = freshNamespace("run-mjs-wiring");
  const controlPath = join(scratch, "control.json");
  const scopePath = join(scratch, "scope.json");
  writeFileSync(
    controlPath,
    JSON.stringify({
      event: "pull_request",
      candidateSha,
      checkoutSha: candidateSha,
    }),
  );
  writeFileSync(scopePath, JSON.stringify(makeScope(ns)));

  const proc = spawnSync(
    process.execPath,
    [
      entry,
      "--candidate",
      candidateSha,
      "--profile",
      profile,
      "--control",
      controlPath,
      "--scope",
      scopePath,
    ],
    { encoding: "utf8", timeout: 15_000 },
  );

  assert.equal(proc.status, EXIT_CODES.blocked);
  const report = JSON.parse(proc.stdout);
  assert.equal(report.status, "blocked");
  assert.equal(report.firstFailure.phase, "request");
  assert.equal(report.firstFailure.reason, "missing_stage");
  assert.equal(report.firstFailure.stageId, "provider");
  assert.equal(report.liveAuthorized, false);
  assert.equal(report.livePasses, 0);
});
