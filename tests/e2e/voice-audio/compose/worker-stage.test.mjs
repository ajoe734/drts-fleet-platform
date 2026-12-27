// VOICE-E2E-COMPOSE-001-DEV-24: offline tests for `worker-stage.mjs`, run
// through the formal `runHarness` behind the real `api-db-stage.mjs`,
// `asterisk-stage.mjs` and `asterisk/runtime.mjs`. The harness and the stage
// share one manual clock. The Worker is a process double, except in the last
// section, which stops real child processes. No Worker, API, PostgreSQL,
// Asterisk, SIP, Docker or network activity occurs.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { PINS } from "../asterisk/readiness.mjs";
import {
  artifactRef,
  DETERMINISTIC,
  digestBytes,
  fixtureSha256,
} from "../evidence/format.mjs";
import { createApiDbStageFactory } from "./api-db-stage.mjs";
import { createAsteriskStageFactory } from "./asterisk-stage.mjs";
import {
  createLifecycleCancellation,
  createManualScheduler,
} from "./lifecycle.mjs";
import { RESOURCE_PIN_FIELDS } from "./resource-pins.mjs";
import { FIELD_STAGES } from "./resource-readback.mjs";
import { EXIT_CODES, formatReport, runHarness } from "./run-harness.mjs";
import { SMOKE_STEP_IDS } from "./smoke-plan.mjs";
import {
  createWorkerStageFactory,
  DEFAULT_DRAIN_TIMEOUT_SECONDS,
  DEFAULT_KILL_GRACE_MS,
  DEFAULT_STOP_GRACE_MS,
  DEFAULT_WORKER_TIMEOUT_MS,
  WORKER_CWD,
  WORKER_ENTRY,
  WorkerStageError,
} from "./worker-stage.mjs";

const offline = () => assert.fail("unexpected network activity");
const fetchGuard = mock.method(globalThis, "fetch", offline);
const socketGuard = mock.method(Socket.prototype, "connect", offline);
const scratch = mkdtempSync(join(tmpdir(), "voice-worker-stage-"));
after(() => {
  rmSync(scratch, { recursive: true, force: true });
  assert.equal(fetchGuard.mock.callCount(), 0);
  assert.equal(socketGuard.mock.callCount(), 0);
  mock.restoreAll();
});

const repoFile = (path) =>
  fileURLToPath(new URL(`../../../../${path}`, import.meta.url));
const candidateSha = "ab".repeat(20);
const profile = "D1_contract_unit";
const id = (label) => digestBytes(`worker-stage-fixture:${label}`);
const APP = "media-spike";
const API = Object.freeze({ baseUrl: "http://127.0.0.1:18080/api" });
const ARI = Object.freeze({
  httpBaseUrl: "http://127.0.0.1:18088",
  wsBaseUrl: "ws://127.0.0.1:18089",
});
const ARI_PASSWORD = "hunter2-ari-password";
const INTERNAL_KEY = "hunter2-internal-key";
const PROVIDER_KEY = "hunter2-provider-key";
const TOKEN = "Bearer tok_worker_very_secret_value";
const DB_URL = "postgresql://voice:hunter2-db@127.0.0.1:5432/voice_audio_test";
const SECRETS = [
  ARI_PASSWORD,
  INTERNAL_KEY,
  PROVIDER_KEY,
  TOKEN,
  DB_URL,
  "hunter2",
];
const boom = () => new Error(`boom ${SECRETS.join(" ")}`);
/** An object whose own `name` cannot be read. */
const unreadable = (name) =>
  Object.defineProperty({}, name, {
    enumerable: true,
    get() {
      throw boom();
    },
  });
const READY = Object.freeze({ ariSubscribed: true, stasisApplication: APP });
const TIMEOUTS = Object.freeze({
  acquireMs: 280_000,
  callMs: 45_000,
  drainMs: 10_000,
  releaseMs: 35_000,
});

let sequence = 0;
const freshNamespace = () => digestBytes(`worker-stage-ns:${++sequence}`);

function makeScope(runNamespaceHash) {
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
  };
}

const PINNED_FIELDS = [
  "runNamespaceHash",
  ...RESOURCE_PIN_FIELDS,
  "pbxModuleManifest",
  "audioProfile",
];
const readbackOf = (scope) =>
  Object.fromEntries(PINNED_FIELDS.map((name) => [name, scope[name]]));

/** What each signal does to the double, and after how long on its clock. */
const GRACEFUL = { SIGTERM: { afterMs: 300, code: 0 } };
const STUCK = { SIGKILL: { afterMs: 10, signal: "SIGKILL" } };

let nextPid = 7000;
class FakeProcess extends EventEmitter {
  exitCode = null;
  signalCode = null;
  signals = [];
  pid = nextPid++;

  constructor(scheduler, on = GRACEFUL) {
    super();
    this.scheduler = scheduler;
    this.reactions = on;
  }

  kill(signal) {
    this.signals.push({ signal, atMs: this.scheduler.now() });
    const reaction = this.reactions[signal];
    if (!reaction) return true;
    this.scheduler.setTimer(reaction.afterMs, () => this.end(reaction));
    return true;
  }

  end({ code = null, signal = null }) {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }

  get signalNames() {
    return this.signals.map(({ signal }) => signal);
  }
}

function realApiDb(scope, events, overrides = {}) {
  return createApiDbStageFactory({
    env: {},
    withDatabase: async (_env, use) => {
      events.push("db:acquired");
      await use({
        runId: "db-run",
        database: { kind: "fake-db" },
        connectionString: DB_URL,
        schema: { migrationSha256: scope.migrationSha256 },
      });
      events.push("db:dropped");
    },
    startApi: async () => ({ ...API, pid: 1234 }),
    stopApi: async () => void events.push("api:stopped"),
    observeResources: () => readbackOf(scope),
    ...overrides,
  });
}

function realAsterisk(scope, events) {
  const { runNamespaceHash } = scope;
  let nowMs = 0;
  return createAsteriskStageFactory({
    ari: ARI,
    build: {
      runNamespaceHash,
      sourceCommit: PINS.sourceCommit,
      asteriskVersion: PINS.asteriskVersion,
      pjprojectVersion: PINS.pjprojectVersion,
      srtpVersion: PINS.srtpVersion,
      requiredTimingModule: PINS.requiredTimingModule,
      preflightExitCode: 0,
    },
    driver: {
      spawn(identity) {
        const pbx = Object.assign(new EventEmitter(), identity, {
          pid: nextPid++,
          kill(signal) {
            events.push(`asterisk:${signal}`);
            setImmediate(() => pbx.emit("exit", null, signal));
          },
        });
        return pbx;
      },
      probePreStart: () => ({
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
      }),
      now: () => nowMs,
      sleep: async (ms) => void (nowMs += ms),
    },
    observeResources: () => readbackOf(scope),
  });
}

function stubStage(stageId, scope, events) {
  return () => ({
    timeoutMs: 5000,
    acquireResource: () => void events.push(`acquire:${stageId}`),
    observeResources: () => readbackOf(scope),
    releaseResource: () => void events.push(`release:${stageId}`),
  });
}

const idle = async () => {
  for (let turn = 0; turn < 12; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

/** Moves the clock whenever everything waits for it, until `work` settles. */
async function drive(work, scheduler, stepMs = 50) {
  let settled = false;
  const done = work.finally(() => (settled = true));
  done.catch(() => {});
  for (let step = 0; step < 4000; step += 1) {
    await idle();
    if (settled) return done;
    scheduler.advance(stepMs);
  }
  return assert.fail("the run never settled");
}

/**
 * One harness run. `reactions` configures the process double. Every other
 * field of `worker` overrides an option of the stage under test.
 */
function makeRun({ reactions, worker = {}, ...overrides } = {}) {
  const scope = makeScope(freshNamespace());
  const scheduler = createManualScheduler();
  const cancellation = createLifecycleCancellation();
  const events = [];
  const run = {
    scope,
    scheduler,
    cancellation,
    events,
    launches: [],
    probes: [],
    resource: null,
    child: null,
  };
  const stage = createWorkerStageFactory({
    stasisApp: APP,
    ariUsername: APP,
    env: {
      PATH: "/usr/bin",
      VOICE_PBX_CARRIER_ENDPOINT_NAME: "spike-endpoint",
      VOICE_PBX_NEGOTIATED_FORMAT: "ulaw",
      VOICE_NATIVE_REALTIME_API_KEY: PROVIDER_KEY,
    },
    secrets: () => ({ ariPassword: ARI_PASSWORD, internalKey: INTERNAL_KEY }),
    startWorker(launch) {
      run.launches.push(launch);
      events.push("worker:started");
      run.child = new FakeProcess(scheduler, reactions);
      run.child.on("exit", () => events.push("worker:exited"));
      return run.child;
    },
    probeReady(probe) {
      run.probes.push(probe);
      return READY;
    },
    observeResources: () => readbackOf(scope),
    scheduler,
    ...(typeof worker === "function" ? worker(run) : worker),
  });
  run.stage = (input) => {
    const spec = stage(input);
    return {
      ...spec,
      async acquireResource(ctx) {
        run.resource = await spec.acquireResource(ctx);
        return run.resource;
      },
    };
  };
  run.options = {
    runId: `run-${sequence}`,
    request: { candidateSha, profile },
    control: { event: "pull_request", candidateSha, checkoutSha: candidateSha },
    approvedScope: scope,
    stageFactories: {
      api_db: realApiDb(scope, events, overrides.apiDb),
      asterisk: realAsterisk(scope, events),
      worker: run.stage,
      provider: stubStage("provider", scope, events),
    },
    driveCall: overrides.driveCall ?? (() => ({ status: "passed" })),
    timeouts: { ...TIMEOUTS, ...overrides.timeouts },
    scheduler,
    cancellation,
  };
  run.finish = async () =>
    (run.result = await drive(runHarness(run.options), scheduler));
  return run;
}

function assertNoSecrets(run) {
  const { result, resource } = run;
  for (const text of [
    inspect(result, { depth: 10, showHidden: true }),
    JSON.stringify(result),
    formatReport(result),
    inspect(resource, { depth: 10, showHidden: true }),
  ]) {
    for (const secret of SECRETS) {
      assert.equal(String(text).includes(secret), false, "a secret leaked");
    }
  }
}

const cleanupOf = ({ result }) =>
  result.cleanup.map(({ id: stageId, status }) => `${stageId}:${status}`);
const EARLIER_RELEASED = ["asterisk:released", "api_db:released"];

/** The Worker stage failed, and the two stages before it were undone. */
function assertRefused(run, code, reason, label = reason) {
  const { result } = run;
  assert.equal(result.status, "failed", label);
  assert.equal(result.firstFailure.phase, "acquire", label);
  assert.equal(result.firstFailure.stageId, "worker", label);
  const { error } = result.firstFailure;
  assert.equal(error instanceof WorkerStageError, true, label);
  assert.deepEqual([error.code, error.reason], [code, reason], label);
  assert.deepEqual(JSON.parse(formatReport(result)).firstFailure.error, {
    name: "WorkerStageError",
    code,
    reason,
  });
  assert.deepEqual(cleanupOf(run), EARLIER_RELEASED, label);
  assert.equal(run.events.includes("acquire:provider"), false, label);
  assert.equal(run.events.at(-1), "db:dropped", label);
  assertNoSecrets(run);
}

// ---------------------------------------------------------------------------
// 1. Synchronous construction
// ---------------------------------------------------------------------------

test("constructing and calling the factory is synchronous and starts nothing", () => {
  const called = [];
  const hook = (name) => () => void called.push(name);
  const spec = createWorkerStageFactory({
    stasisApp: APP,
    ariUsername: APP,
    env: hook("env"),
    secrets: hook("secrets"),
    startWorker: hook("startWorker"),
    probeReady: hook("probeReady"),
    stopWorker: hook("stopWorker"),
    observeResources: hook("observeResources"),
  })({
    runId: "sync",
    candidateSha,
    profile,
    approvedScope: makeScope(freshNamespace()),
  });
  assert.equal(spec instanceof Promise, false);
  assert.deepEqual(Object.keys(spec), [
    "timeoutMs",
    "acquireResource",
    "observeResources",
    "releaseResource",
  ]);
  assert.equal(spec.timeoutMs, 25_000);
  assert.equal(DEFAULT_WORKER_TIMEOUT_MS, 25_000);
  assert.deepEqual(called, []);
});

test("options and factory input are validated synchronously", () => {
  const noop = () => {};
  const valid = {
    stasisApp: APP,
    ariUsername: APP,
    env: {},
    secrets: noop,
    startWorker: noop,
    probeReady: noop,
    observeResources: noop,
  };
  const build = (overrides) => () =>
    createWorkerStageFactory({ ...valid, ...overrides });
  assert.throws(() => createWorkerStageFactory(), TypeError);
  for (const name of [
    "secrets",
    "startWorker",
    "probeReady",
    "observeResources",
  ]) {
    assert.throws(build({ [name]: undefined }), TypeError, name);
  }
  for (const overrides of [
    { stopWorker: null },
    { stasisApp: "" },
    { ariUsername: undefined },
    { env: undefined },
    { env: process.env }, // It would hand the controller's secrets on.
    { timeoutMs: 0 },
    { readyTimeoutMs: 25_001 },
    { readyTimeoutMs: 1.5 },
    { killGraceMs: -1 },
    { pollIntervalMs: 0 },
    { drainTimeoutSeconds: 20 },
    { stopGraceMs: 15_000 },
    { scheduler: { now: noop } },
  ]) {
    assert.throws(build(overrides), Error, inspect(overrides, { depth: 0 }));
  }

  const factory = build({})();
  const input = {
    runId: "input",
    candidateSha,
    profile,
    approvedScope: makeScope(freshNamespace()),
  };
  assert.doesNotThrow(() => factory(input));
  for (const overrides of [
    { runId: "" },
    { candidateSha: "HEAD" },
    { profile: undefined },
    { approvedScope: {} },
  ]) {
    assert.throws(() => factory({ ...input, ...overrides }));
  }
});

test("the entry is the built module that runs the production main()", () => {
  assert.equal(
    WORKER_ENTRY,
    repoFile("apps/voice-media-worker/dist/server.js"),
  );
  assert.equal(WORKER_CWD, repoFile("apps/voice-media-worker/"));
  const { scripts } = JSON.parse(readFileSync(`${WORKER_CWD}package.json`));
  assert.equal(scripts.start, "node dist/server.js");
  assert.match(
    readFileSync(`${WORKER_CWD}src/server.ts`, "utf8"),
    /if \(require\.main === module\) \{\n {2}void main\(\);\n\}/u,
  );
});

test("the default stop budget fits between the Worker's drain and releaseMs", () => {
  const [, drainMs] = readFileSync(
    `${WORKER_CWD}src/server/media-worker-server.ts`,
    "utf8",
  ).match(/VOICE_MEDIA_DRAIN_TIMEOUT_SECONDS\) \* 1000\s*: ([\d_]+)/u);
  const [, releaseMs] = readFileSync(
    repoFile("tests/e2e/voice-audio/run.mjs"),
    "utf8",
  ).match(/releaseMs: ([\d_]+)/u);
  const number = (text) => Number(text.replaceAll("_", ""));
  assert.equal(DEFAULT_DRAIN_TIMEOUT_SECONDS * 1000, number(drainMs));
  assert.ok(DEFAULT_STOP_GRACE_MS > number(drainMs));
  assert.ok(DEFAULT_STOP_GRACE_MS + DEFAULT_KILL_GRACE_MS < number(releaseMs));
  assert.equal(TIMEOUTS.releaseMs, number(releaseMs));
});

// ---------------------------------------------------------------------------
// 2. Start, readiness and a clean stop
// ---------------------------------------------------------------------------

test("a run starts the Worker with acquired endpoints and stops it once", async () => {
  let running;
  const run = makeRun({
    driveCall: ({ resources }) => {
      running = resources.get("worker").isRunning();
      return { status: "passed" };
    },
  });
  const result = await run.finish();

  assert.equal(result.status, "passed");
  assert.equal(result.results.passed.length, SMOKE_STEP_IDS.length);
  assert.deepEqual(cleanupOf(run), [
    "provider:released",
    "worker:released",
    ...EARLIER_RELEASED,
  ]);
  assert.deepEqual(run.events, [
    "db:acquired",
    "worker:started",
    "acquire:provider",
    "release:provider",
    "worker:exited",
    "asterisk:SIGTERM",
    "api:stopped",
    "db:dropped",
  ]);
  assert.deepEqual(run.child.signalNames, ["SIGTERM"]);

  assert.equal(run.launches.length, 1);
  const [{ entry, cwd, env, runId }] = run.launches;
  assert.deepEqual([entry, cwd], [WORKER_ENTRY, WORKER_CWD]);
  assert.equal(runId, run.options.runId);
  assert.deepEqual(env, {
    PATH: "/usr/bin",
    VOICE_PBX_CARRIER_ENDPOINT_NAME: "spike-endpoint",
    VOICE_PBX_NEGOTIATED_FORMAT: "ulaw",
    VOICE_NATIVE_REALTIME_API_KEY: PROVIDER_KEY,
    VOICE_API_BASE_URL: API.baseUrl,
    VOICE_API_WORKLOAD_AUDIENCE: "http://127.0.0.1:18080",
    VOICE_PBX_ARI_HTTP_BASE_URL: ARI.httpBaseUrl,
    VOICE_PBX_ARI_WS_BASE_URL: ARI.wsBaseUrl,
    VOICE_PBX_ARI_USERNAME: APP,
    VOICE_PBX_ARI_PASSWORD: ARI_PASSWORD,
    VOICE_PBX_STASIS_APP_NAME: APP,
    VOICE_MEDIA_INTERNAL_KEY: INTERNAL_KEY,
    VOICE_MEDIA_DRAIN_TIMEOUT_SECONDS: "15",
  });

  const { isRunning, waitedMs, ...fields } = run.resource;
  assert.deepEqual(fields, {
    pid: run.child.pid,
    stasisApp: APP,
    api: API,
    ari: ARI,
  });
  assert.equal(Object.isFrozen(run.resource), true);
  assert.equal(waitedMs, 0);
  assert.equal(running, true);
  assert.equal(isRunning(), false);
  assertNoSecrets(run);
});

test("the resource is held back until both ARI conditions are true", async () => {
  const answers = [
    undefined,
    { ariSubscribed: false, stasisApplication: APP },
    { ariSubscribed: "yes", stasisApplication: APP },
    { ariSubscribed: true, stasisApplication: null },
    { ariSubscribed: true, stasisApplication: "other-app" },
    unreadable("ariSubscribed"),
    boom, // The Worker does not listen yet.
    READY,
  ];
  const probes = [];
  const run = makeRun({
    worker: {
      async probeReady(probe) {
        probes.push(probe);
        const answer = answers[probes.length - 1];
        if (answer === boom) throw boom();
        return answer;
      },
    },
  });
  const result = await run.finish();
  assert.equal(result.status, "passed");
  assert.equal(probes.length, answers.length);
  assert.equal(run.resource.waitedMs, 50 * (answers.length - 1));
  const { signal, child, ...probe } = probes[0];
  assert.equal(signal instanceof AbortSignal, true);
  assert.equal(child, run.child);
  assert.deepEqual(probe, {
    runId: run.options.runId,
    candidateSha,
    profile,
    api: API,
    ari: ARI,
    stasisApp: APP,
  });
  assertNoSecrets(run);
});

test("a promised handle is accepted", async () => {
  const run = makeRun({
    worker: ({ scheduler }) => ({
      startWorker: async () => (run.child = new FakeProcess(scheduler)),
    }),
  });
  assert.equal((await run.finish()).status, "passed");
  assert.deepEqual(run.child.signalNames, ["SIGTERM"]);
});

// ---------------------------------------------------------------------------
// 3. Refusals before a process exists
// ---------------------------------------------------------------------------

test("a missing or unsafe API endpoint refuses to start the Worker", async () => {
  for (const [handle, reason] of [
    [undefined, "api_endpoint_missing"],
    [{ pid: 1 }, "api_endpoint_invalid"],
    [{ baseUrl: "ws://127.0.0.1:18080" }, "api_endpoint_invalid"],
    [{ baseUrl: "http://u:hunter2@127.0.0.1/" }, "api_endpoint_invalid"],
    [{ baseUrl: "http://127.0.0.1/?k=hunter2" }, "api_endpoint_invalid"],
    [unreadable("baseUrl"), "api_endpoint_invalid"],
  ]) {
    const run = makeRun({ apiDb: { startApi: async () => handle } });
    await run.finish();
    assert.equal(run.launches.length, 0, reason);
    assertRefused(run, "worker_endpoint_failed", reason);
  }
});

test("a missing or unsafe ARI endpoint refuses to start the Worker", async () => {
  for (const [ari, reason] of [
    [undefined, "ari_endpoint_missing"],
    [{ httpBaseUrl: ARI.httpBaseUrl }, "ari_endpoint_invalid"],
    [{ ...ARI, httpBaseUrl: ARI.wsBaseUrl }, "ari_endpoint_invalid"],
    [{ ...ARI, wsBaseUrl: "ws://u:hunter2@127.0.0.1" }, "ari_endpoint_invalid"],
    [{ ...ARI, wsBaseUrl: "ws://127.0.0.1/#hunter2" }, "ari_endpoint_invalid"],
  ]) {
    const run = makeRun();
    // The real asterisk stage refuses these itself, so hand them on directly.
    const real = run.options.stageFactories.asterisk;
    run.options.stageFactories.asterisk = (input) => {
      const spec = real(input);
      const held = new Map();
      return {
        ...spec,
        async acquireResource(ctx) {
          const resource = await spec.acquireResource(ctx);
          const changed = { ...resource, ari };
          held.set(changed, resource);
          return changed;
        },
        releaseResource: (changed, info) =>
          spec.releaseResource(held.get(changed), info),
      };
    };
    await run.finish();
    assert.equal(run.launches.length, 0, reason);
    assertRefused(run, "worker_endpoint_failed", reason);
  }
});

test("without the earlier resources nothing is started", async () => {
  const run = makeRun();
  const spec = run.stage({
    runId: "alone",
    candidateSha,
    profile,
    approvedScope: run.scope,
  });
  const apiOnly = new Map([["api_db", { api: API }]]);
  for (const [ctx, reason] of [
    [undefined, "api_endpoint_missing"],
    [{ resources: new Map() }, "api_endpoint_missing"],
    [{ resources: apiOnly }, "ari_endpoint_missing"],
  ]) {
    await assert.rejects(spec.acquireResource(ctx), {
      code: "worker_endpoint_failed",
      reason,
    });
  }
  assert.equal(run.launches.length, 0);
});

test("env cannot replace an endpoint or credential, and failures stay masked", async () => {
  const reserved = Object.keys((await startedEnv()).env).filter(
    (key) => key !== "PATH",
  );
  assert.equal(reserved.length, 9);
  for (const [worker, code, reason] of [
    ...reserved.map((key) => [
      { env: { [key]: "hunter2" } },
      "worker_env_failed",
      "reserved_env_key",
    ]),
    [
      {
        env: () => {
          throw boom();
        },
      },
      "worker_env_failed",
      "env_failed",
    ],
    [{ env: unreadable("PATH") }, "worker_env_failed", "env_failed"],
    [{ env: () => null }, "worker_env_failed", "invalid_env"],
    [
      {
        secrets: () => {
          throw boom();
        },
      },
      "worker_secrets_failed",
      "secrets_failed",
    ],
    [{ secrets: () => undefined }, "worker_secrets_failed", "secrets_failed"],
    [
      { secrets: () => ({ ariPassword: ARI_PASSWORD, internalKey: " " }) },
      "worker_secrets_failed",
      "invalid_secrets",
    ],
    [
      { secrets: () => ({ internalKey: INTERNAL_KEY }) },
      "worker_secrets_failed",
      "invalid_secrets",
    ],
  ]) {
    const run = makeRun({ worker });
    await run.finish();
    assert.equal(run.launches.length, 0, reason);
    assertRefused(run, code, reason);
  }
});

async function startedEnv() {
  const run = makeRun({ worker: { env: () => ({ PATH: "/usr/bin" }) } });
  await run.finish();
  return run.launches[0];
}

test("a start that throws or returns no process is refused", async () => {
  const throws = () => {
    throw boom();
  };
  for (const [startWorker, reason] of [
    [throws, "start_threw"],
    [async () => throws(), "start_threw"],
    [() => undefined, "invalid_handle"],
    [() => ({ pid: 5, kill() {} }), "invalid_handle"],
    [() => Object.assign(new EventEmitter(), { pid: 5 }), "invalid_handle"],
  ]) {
    const run = makeRun({ worker: { startWorker } });
    await run.finish();
    assertRefused(run, "worker_start_failed", reason);
  }
});

// ---------------------------------------------------------------------------
// 4. Failures during startup
// ---------------------------------------------------------------------------

test("a Worker that exits during startup is refused without a signal", async () => {
  const pending = () => new Promise(() => {});
  const down = () => ({ ariSubscribed: false });
  for (const [label, probeReady, exit] of [
    ["between probes", down, { code: 1 }],
    ["during a probe", pending, { code: 1 }],
    ["with code 0", down, { code: 0 }],
    ["by a signal", down, { signal: "SIGSEGV" }],
  ]) {
    const run = makeRun({ worker: { probeReady } });
    run.scheduler.setTimer(700, () => run.child.end(exit));
    await run.finish();
    assertRefused(run, "worker_start_failed", "exited_during_startup", label);
    assert.deepEqual(run.child.signals, [], label);
    assert.ok(run.scheduler.now() < 2_000, label);
  }
});

test("readiness reported by an already dead Worker is refused", async () => {
  for (const dead of [{ code: 0 }, { signal: "SIGKILL" }]) {
    const run = makeRun({
      worker: () => ({
        probeReady() {
          run.child.end(dead);
          return READY;
        },
      }),
    });
    await run.finish();
    assertRefused(run, "worker_start_failed", "exited_during_startup");
    assert.equal(run.resource, null);
  }

  // The handle says it ended before the stage could listen.
  const run = makeRun({
    worker: ({ scheduler }) => ({
      startWorker: () => {
        run.child = new FakeProcess(scheduler);
        run.child.end({ code: 1 });
        return run.child;
      },
    }),
  });
  await run.finish();
  assertRefused(run, "worker_start_failed", "exited_during_startup");
});

test("the readiness deadline stops the Worker before refusing", async () => {
  const signals = [];
  for (const [label, probeReady, reason] of [
    ["never ready", () => ({ ariSubscribed: false }), "ready_timeout"],
    [
      "a hanging probe",
      ({ signal }) => {
        signals.push(signal);
        return new Promise(() => {});
      },
      "ready_timeout",
    ],
    [
      "a failing probe",
      () => {
        throw boom();
      },
      "ready_probe_failed",
    ],
  ]) {
    const run = makeRun({ worker: { probeReady } });
    await run.finish();
    assertRefused(run, "worker_start_failed", reason, label);
    assert.deepEqual(run.child.signals, [{ signal: "SIGTERM", atMs: 20_000 }]);
    assert.ok(
      run.events.indexOf("worker:exited") <
        run.events.indexOf("asterisk:SIGTERM"),
      label,
    );
  }
  assert.deepEqual(
    signals.map(({ aborted }) => aborted),
    [true],
  );
});

test("a cancellation during startup stops the Worker before the run ends", async () => {
  for (const probeReady of [
    () => ({ ariSubscribed: false }),
    () => new Promise(() => {}),
  ]) {
    const run = makeRun({ worker: { probeReady } });
    run.scheduler.setTimer(3_000, () => run.cancellation.cancel("SIGINT"));
    const result = await run.finish();
    assert.equal(result.status, "failed");
    assert.equal(result.firstFailure.reason, "SIGINT");
    assert.deepEqual(run.child.signals, [{ signal: "SIGTERM", atMs: 3_000 }]);
    assert.equal(run.child.exitCode, 0);
    assert.equal(run.resource, null);
    const [late] = result.lateArrivals;
    assert.deepEqual([late.id, late.status], ["worker", "late_failed"]);
    assert.equal(late.error.code, "worker_cancelled");
    assert.deepEqual(cleanupOf(run), EARLIER_RELEASED);
    assertNoSecrets(run);
  }
});

test("a cancellation before the start, or while it is pending, leaves no Worker", async () => {
  const spared = makeRun();
  const spec = spared.stage({
    runId: "cancelled",
    candidateSha,
    profile,
    approvedScope: spared.scope,
  });
  await assert.rejects(spec.acquireResource({ cancelled: () => true }), {
    code: "worker_cancelled",
    reason: "cancelled",
  });
  assert.equal(spared.launches.length, 0);

  const run = makeRun({
    worker: ({ scheduler }) => ({
      startWorker: () =>
        new Promise((resolve) => {
          scheduler.setTimer(4_000, () => {
            run.child = new FakeProcess(scheduler);
            resolve(run.child);
          });
        }),
    }),
  });
  run.scheduler.setTimer(1_000, () => run.cancellation.cancel("SIGTERM"));
  const result = await run.finish();
  assert.equal(result.lateArrivals[0].error.code, "worker_cancelled");
  assert.deepEqual(run.child.signalNames, ["SIGTERM"]);
  assert.equal(run.child.exitCode, 0);
});

test("a Worker that cannot be stopped after a failed start is reported", async () => {
  const run = makeRun({
    reactions: {},
    worker: { probeReady: () => null, readyTimeoutMs: 1_000 },
  });
  await run.finish();
  assertRefused(run, "worker_cleanup_failed", "cleanup_unconfirmed");
  assert.deepEqual(run.child.signals, [
    { signal: "SIGTERM", atMs: 1_000 },
    { signal: "SIGKILL", atMs: 21_000 },
  ]);
});

test("a Worker that needs SIGKILL after a failed start still ends first", async () => {
  const run = makeRun({
    reactions: STUCK,
    worker: { probeReady: () => null, readyTimeoutMs: 1_000 },
  });
  await run.finish();
  assertRefused(run, "worker_start_failed", "ready_timeout");
  assert.deepEqual(run.child.signalNames, ["SIGTERM", "SIGKILL"]);
  assert.equal(run.child.signalCode, "SIGKILL");
});

// ---------------------------------------------------------------------------
// 5. Release
// ---------------------------------------------------------------------------

function assertReleaseFailed(run, reason, label = reason) {
  const { result } = run;
  assert.equal(result.status, "failed", label);
  assert.equal(result.results.passed.length, SMOKE_STEP_IDS.length, label);
  assert.deepEqual(
    cleanupOf(run),
    ["provider:released", "worker:release_failed", ...EARLIER_RELEASED],
    label,
  );
  const { phase, stageId, error } = result.firstFailure;
  assert.deepEqual([phase, stageId], ["cleanup", "worker"], label);
  assert.deepEqual(
    [error.code, error.reason],
    ["worker_stop_failed", reason],
    label,
  );
  assertNoSecrets(run);
}

test("SIGKILL follows only after the grace period and fails the release", async () => {
  const run = makeRun({ reactions: STUCK });
  await run.finish();
  assertReleaseFailed(run, "forced_kill");
  const [term, kill] = run.child.signals;
  assert.deepEqual([term.signal, kill.signal], ["SIGTERM", "SIGKILL"]);
  assert.equal(kill.atMs - term.atMs, DEFAULT_STOP_GRACE_MS);
});

test("a Worker that uses its whole drain time is still released", async () => {
  const run = makeRun({ reactions: { SIGTERM: { afterMs: 15_500, code: 0 } } });
  const result = await run.finish();
  assert.equal(result.status, "passed");
  assert.deepEqual(run.child.signalNames, ["SIGTERM"]);
});

test("a non-zero, signalled, early or unconfirmed end fails the release", async () => {
  for (const [reactions, reason] of [
    [{ SIGTERM: { afterMs: 10, code: 1 } }, "nonzero_exit"],
    [{ SIGTERM: { afterMs: 10, signal: "SIGTERM" } }, "signal_exit"],
    [{}, "stop_unconfirmed"],
  ]) {
    const run = makeRun({ reactions });
    await run.finish();
    assertReleaseFailed(run, reason);
  }
  for (const exit of [{ code: 1 }, { code: 0 }, { signal: "SIGKILL" }]) {
    const run = makeRun({
      driveCall: () => {
        run.child.end(exit);
        return { status: "passed" };
      },
    });
    await run.finish();
    assertReleaseFailed(run, "exited_before_release", inspect(exit));
    assert.deepEqual(run.child.signals, []);
  }
});

test("a failing stop function or an error event proves no exit", async () => {
  const run = makeRun({
    worker: {
      stopWorker(child, { signal }) {
        child.signals.push({ signal });
        child.emit("error", boom());
        throw boom();
      },
    },
  });
  await run.finish();
  assertReleaseFailed(run, "stop_unconfirmed");
  assert.deepEqual(run.child.signalNames, ["SIGTERM", "SIGKILL"]);
});

test("an injected stop function that never settles does not hold up the release", async () => {
  const calls = [];
  const run = makeRun({
    worker: {
      stopWorker(child, info) {
        calls.push(info);
        child.kill(info.signal);
        return new Promise(() => {});
      },
    },
  });
  assert.equal((await run.finish()).status, "passed");
  assert.deepEqual(calls, [{ signal: "SIGTERM", lateArrival: false }]);
});

test("releasing the same resource again stops it once and repeats the verdict", async () => {
  for (const [reactions, rejects] of [
    [GRACEFUL, false],
    [{ SIGTERM: { afterMs: 10, code: 3 } }, true],
  ]) {
    const run = makeRun({ reactions });
    const spec = run.stage({
      runId: "twice",
      candidateSha,
      profile,
      approvedScope: run.scope,
    });
    const resource = await spec.acquireResource({
      resources: new Map([
        ["api_db", { api: API }],
        ["asterisk", { ari: ARI }],
      ]),
    });
    const release = () =>
      spec.releaseResource(resource, { lateArrival: false });
    const both = await drive(
      Promise.allSettled([release(), release()]),
      run.scheduler,
    );
    both.push(...(await Promise.allSettled([release()])));
    assert.deepEqual(
      both.map(({ status, reason }) => reason?.reason ?? status),
      Array(3).fill(rejects ? "nonzero_exit" : "fulfilled"),
    );
    assert.deepEqual(run.child.signalNames, ["SIGTERM"]);
    for (const unknown of [{ ...resource }, null]) {
      await assert.rejects(spec.releaseResource(unknown), {
        code: "worker_unknown_resource",
      });
      await assert.rejects(spec.observeResources(unknown), {
        code: "worker_unknown_resource",
      });
    }
  }
});

test("a Worker that becomes ready after the deadline is stopped once", async () => {
  for (const [reactions, status] of [
    [GRACEFUL, "late_released"],
    [STUCK, "late_release_failed"],
  ]) {
    const stops = [];
    const run = makeRun({
      reactions,
      timeouts: { acquireMs: 5_000 },
      worker: ({ scheduler }) => ({
        probeReady: () => (scheduler.now() < 8_000 ? null : READY),
        stopWorker(child, info) {
          stops.push(info);
          child.kill(info.signal);
        },
      }),
    });
    const result = await run.finish();
    assert.equal(result.firstFailure.stageId, "worker");
    assert.equal(result.firstFailure.reason, "stage_deadline_elapsed");
    assert.equal(result.lateArrivals.length, 1);
    assert.equal(result.lateArrivals[0].status, status);
    assert.equal(run.resource.isRunning(), false);
    assert.deepEqual(stops[0], { signal: "SIGTERM", lateArrival: true });
    assert.equal(run.child.signalNames.lastIndexOf("SIGTERM"), 0);
    assertNoSecrets(run);
  }
});

// ---------------------------------------------------------------------------
// 6. Readback
// ---------------------------------------------------------------------------

function assertDrift(run, reason, releaseStatus = "released") {
  const { result } = run;
  assert.equal(result.status, "failed", reason);
  const { stageId, error } = result.firstFailure;
  assert.equal(stageId, "worker", reason);
  assert.equal(error.name, "ResourcePinDriftError", reason);
  assert.deepEqual(
    [error.reason, error.releaseStatus],
    [reason, releaseStatus],
  );
  assert.deepEqual(cleanupOf(run), EARLIER_RELEASED, reason);
  assert.equal(run.events.includes("acquire:provider"), false, reason);
  assertNoSecrets(run);
  return error;
}

test("every missing or drifted pinned field is refused once due and stops the Worker once", async () => {
  const digest = id("drifted");
  const drifted = {
    ...Object.fromEntries(PINNED_FIELDS.map((name) => [name, digest])),
    candidateSha: "cd".repeat(20),
    apiImageDigest: `sha256:${digest}`,
    workerImageDigest: `sha256:${digest}`,
    pbxPackageDigest: `sha256:${digest}`,
    ...{ provider: "other", model: "other", region: "other", protocol: "v2" },
    pbxModuleManifest: artifactRef(digest),
    audioProfile: { codec: "PCMA" },
  };
  assert.equal(PINNED_FIELDS.length, 19);
  for (const field of PINNED_FIELDS) {
    const status = field === "runNamespaceHash" ? "cross_run" : "mismatch";
    for (const [value, reason] of [
      [undefined, `${field}_missing`],
      [drifted[field], `${field}_${status}`],
    ]) {
      const observe = (scope) => () => {
        const observed = { ...readbackOf(scope), [field]: value };
        if (value === undefined) delete observed[field];
        return observed;
      };
      const run = makeRun({
        worker: ({ scope }) => ({ observeResources: observe(scope) }),
      });
      const { provider } = run.options.stageFactories;
      run.options.stageFactories.provider = () => ({
        ...provider(),
        observeResources: observe(run.scope),
      });
      await run.finish();
      // Only the provider's own fields may still be absent here. A value that
      // differs is refused at once.
      if (value === undefined && FIELD_STAGES[field] === "provider") {
        const { firstFailure, status } = run.result;
        assert.equal(status, "failed", reason);
        assert.equal(firstFailure.stageId, "provider", reason);
        assert.equal(firstFailure.error.reason, reason);
        assert.deepEqual(
          cleanupOf(run),
          ["worker:released", ...EARLIER_RELEASED],
          reason,
        );
        assert.equal(
          run.events.filter((event) => event === "release:provider").length,
          1,
          reason,
        );
      } else {
        assertDrift(run, reason);
      }
      assert.deepEqual(run.child.signalNames, ["SIGTERM"], reason);
    }
  }
});

test("a readback that fails, hangs or outlives the Worker is refused", async () => {
  for (const [label, observe, reason, releaseStatus] of [
    [
      "throws",
      () => {
        throw boom();
      },
      "readback_failed",
      "released",
    ],
    [
      "is unreadable",
      () => unreadable("candidateSha"),
      "readback_failed",
      "released",
    ],
    ["returns nothing", () => undefined, "no_observation", "released"],
    ["returns a list", () => [], "no_observation", "released"],
    [
      "sees the Worker end",
      (run) => {
        run.child.end({ code: 0 });
        return readbackOf(run.scope);
      },
      "readback_exited",
      "release_failed",
    ],
  ]) {
    const run = makeRun({
      worker: () => ({ observeResources: () => observe(run) }),
    });
    await run.finish();
    const { cause } = assertDrift(run, "no_observation", releaseStatus);
    assert.deepEqual(
      [cause.code, cause.reason],
      ["worker_readback_failed", reason],
      label,
    );
  }

  const hanging = makeRun({
    worker: { observeResources: () => new Promise(() => {}) },
  });
  const { firstFailure, lateArrivals } = await hanging.finish();
  assert.equal(firstFailure.reason, "stage_deadline_elapsed");
  assert.equal(lateArrivals[0].status, "late_failed");
  assert.equal(lateArrivals[0].error.cause.reason, "readback_expired");
  assert.deepEqual(hanging.child.signals, [
    { signal: "SIGTERM", atMs: DEFAULT_WORKER_TIMEOUT_MS },
  ]);
});

test("the readback hook sees the resource and never the approved scope", async () => {
  const seen = [];
  const run = makeRun({
    worker: ({ scope }) => ({
      observeResources(...args) {
        seen.push(args);
        return readbackOf(scope);
      },
    }),
  });
  await run.finish();
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0], run.resource);
  const visible = inspect([seen, run.launches, run.probes], { depth: 6 });
  // `ctx.resources` rightly holds the migration digest that api_db measured.
  for (const field of ["workerImageDigest", "configSha256", "promptSha256"]) {
    assert.equal(visible.includes(run.scope[field]), false, field);
  }
});

// ---------------------------------------------------------------------------
// 7. Real child processes and the entry point
// ---------------------------------------------------------------------------

test("real child processes are started, stopped and judged", async (t) => {
  const program = (onTerm) =>
    `process.on("SIGTERM", () => { ${onTerm} });` +
    `setInterval(() => {}, 1000); process.send("ready");`;
  const cases = [
    ["graceful", program("process.exit(0)"), null],
    ["failing", program("process.exit(1)"), "nonzero_exit"],
    ["stuck", program(""), "forced_kill"],
    [
      "default",
      `setInterval(() => {}, 1000); process.send("ready");`,
      "signal_exit",
    ],
  ];
  const start = (command, args, options = {}) => {
    const spec = createWorkerStageFactory({
      stasisApp: APP,
      ariUsername: APP,
      env: { PATH: process.env.PATH },
      secrets: () => ({ ariPassword: ARI_PASSWORD, internalKey: INTERNAL_KEY }),
      startWorker({ env }) {
        const child = spawn(command, args, {
          env,
          stdio: ["ignore", "ignore", "ignore", "ipc"],
        });
        child.on("message", () => (child.ready = true));
        t.after(() => child.kill("SIGKILL"));
        return child;
      },
      probeReady: ({ child }) => (child.ready ? READY : null),
      observeResources: () => ({}),
      drainTimeoutSeconds: 1,
      stopGraceMs: 1_500,
      ...options,
    })({
      runId: "real",
      candidateSha,
      profile,
      approvedScope: makeScope(freshNamespace()),
    });
    const resources = new Map([
      ["api_db", { api: API }],
      ["asterisk", { ari: ARI }],
    ]);
    return { spec, acquired: spec.acquireResource({ resources }) };
  };

  await Promise.all(
    cases.map(async ([label, source, reason]) => {
      const { spec, acquired } = start(process.execPath, ["-e", source]);
      const resource = await acquired;
      assert.equal(resource.isRunning(), true, label);
      const released = spec.releaseResource(resource, { lateArrival: false });
      if (reason) {
        await assert.rejects(released, { code: "worker_stop_failed", reason });
      } else {
        await released;
      }
      assert.equal(resource.isRunning(), false, label);
      assert.throws(() => process.kill(resource.pid, 0), { code: "ESRCH" });
    }),
  );

  // Outside a promise callback, Node reports ENOENT before any await resumes.
  const absent = await new Promise((resolve) => {
    setImmediate(() => {
      const { acquired } = start(join(scratch, "absent"), []);
      resolve(acquired.catch((error) => error));
    });
  });
  assert.equal(absent.code, "worker_start_failed");
  assert.equal(absent.reason, "spawn_failed");
  await assert.rejects(
    start(process.execPath, ["-e", "process.exit(7)"]).acquired,
    { code: "worker_start_failed", reason: "exited_during_startup" },
  );
});

test("a valid CLI request without isolated settings reaches API acquisition", () => {
  const input = (name, value) => {
    const path = join(scratch, name);
    writeFileSync(path, JSON.stringify(value));
    return path;
  };
  const { status, stdout } = spawnSync(
    process.execPath,
    [
      repoFile("tests/e2e/voice-audio/run.mjs"),
      ...["--candidate", candidateSha, "--profile", profile],
      "--control",
      input("control.json", {
        event: "pull_request",
        candidateSha,
        checkoutSha: candidateSha,
      }),
      "--scope",
      input("scope.json", makeScope(freshNamespace())),
    ],
    { env: {}, encoding: "utf8", timeout: 15_000 },
  );
  assert.equal(status, EXIT_CODES.failed);
  const report = JSON.parse(stdout);
  assert.equal(report.status, "failed");
  assert.equal(report.firstFailure.error.code, "api_db_env_failed");
  assert.equal(report.firstFailure.stageId, "api_db");
  assert.deepEqual([report.liveAuthorized, report.livePasses], [false, 0]);
});
