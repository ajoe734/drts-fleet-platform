// VOICE-E2E-COMPOSE-001-DEV-33: offline tests for `native-worker-stage.mjs`.
// The approval, the price list and the Worker's own resolution of its settings
// are the merged ones. Doubles stand in only for what a run has outside of this
// repository's code: the Worker process, the PBX's answer and the platform's.
// native-readonly.test.mjs starts the real main(). Sockets stay on loopback.

import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { inspect, promisify } from "node:util";
import { AriLoopbackProtocolCore } from "../../../../tools/voice-d2-live-provider/ari-loopback-leg.mjs";
import { ENTITY_ID } from "../asterisk/isolated/staging.mjs";
import { PINS } from "../asterisk/readiness.mjs";
import {
  artifactRef,
  DETERMINISTIC,
  digestBytes,
  fixtureSha256,
  LIVE,
  manifestSha256,
} from "../evidence/format.mjs";
import { pricingSha256 } from "../provider/preflight.mjs";
import { isolatedSystem } from "./isolated-wiring.mjs";
import {
  CANARY_QUESTION,
  createNativeProviderStageFactory,
  NATIVE_OBSERVER_URL,
  OBSERVER_ENV,
  observerSha256,
  openNativeReadonlyCall,
  readProgram,
} from "./native-readonly.mjs";
import {
  createNativeWorkerStageFactory,
  createWorkerProgramReader,
} from "./native-worker-stage.mjs";
import { REVISION_LABEL } from "./resource-readback.mjs";
import { REQUIRED_STAGE_IDS, runHarness } from "./run-harness.mjs";

const fetchGuard = mock.method(globalThis, "fetch", () =>
  assert.fail("unexpected network activity"),
);
test.after(() => assert.equal(fetchGuard.mock.callCount(), 0));

const { checkWorkerProfileConsistency } = isolatedSystem
  .loadProduct()
  .loadCallModules();

const id = (label) => digestBytes(`native-worker-stage:${label}`);
const runId = "native-stage-run";
const candidateSha = "ab".repeat(20);
const NOW = Date.parse("2026-01-01T12:00:00.000Z");
const PROVIDER_KEY = "hunter2-provider-key";

const plannedScope = (overrides = {}) => ({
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
  runNamespaceHash: id("namespace"),
  evidenceClass: LIVE,
  provider: "openai_realtime",
  model: "gpt-realtime",
  region: "us-central1",
  protocol: "ga",
  profile: LIVE,
  audioProfile: {
    codec: "PCMU",
    sampleRateHz: 8000,
    channels: 1,
    packetizationMs: 20,
  },
  costCeilingUsdMicros: 1_000_000,
  pricingSha256,
  ...overrides,
});
const GEMINI = {
  provider: "gemini_live",
  model: "gemini-live-2.5-flash-native-audio",
  protocol: "v1beta1",
};
const ENV = {
  openai_realtime: {
    NODE_ENV: "test",
    VOICE_NATIVE_ROUTE_ENABLED: "true",
    VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
    VOICE_NATIVE_PROVIDER: "openai_realtime",
    VOICE_NATIVE_REALTIME_API_KEY: PROVIDER_KEY,
  },
  gemini_live: {
    NODE_ENV: "test",
    VOICE_NATIVE_ROUTE_ENABLED: "true",
    VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
    VOICE_NATIVE_PROVIDER: "gemini_live",
    VOICE_NATIVE_GEMINI_PROJECT: "synthetic-project",
    VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN: "true",
  },
};

/** One approved run, as an independent controller would pin it. */
function approved({ scope: scopeOverrides, cases = ["VA-R03"] } = {}) {
  const scope = plannedScope(scopeOverrides);
  const run = {
    scope,
    cases,
    projectIdHash: id("project"),
    runnerIdHash: id("runner"),
    runtimePrincipalHash: id("principal"),
    dataScope: "isolated_synthetic",
    validFrom: "2026-01-01T11:00:00.000Z",
    validUntil: "2026-01-01T13:00:00.000Z",
  };
  const receipt = {
    version: 1,
    taskId: "VOICE-E2E-LIVE-PROVIDER-001",
    decision: "approved",
    approverIdHash: id("approver"),
    run: structuredClone(run),
  };
  const executionAuthorization = artifactRef(manifestSha256(receipt));
  return {
    approval: {
      request: { run, output: [] },
      controller: {
        now: new Date(NOW).toISOString(),
        receipt,
        executionAuthorization,
      },
    },
    approvedScope: {
      ...scope,
      executionAuthorization,
      budgetReservation: artifactRef(id("reservation")),
    },
  };
}

const realPbx = {
  system: { version: PINS.asteriskVersion, entity_id: ENTITY_ID },
};
const production = {
  exec_argv: ["--import", NATIVE_OBSERVER_URL],
  entry: "/app/dist/server.js",
  entry_sha256: id("entry"),
  program_sha256: id("program"),
  observer_sha256: observerSha256(),
  redirects: [],
};

/** What the approved image holds, read without this Worker. */
const approvedProgram = {
  candidateSha,
  workerImageDigest: `sha256:${id("worker")}`,
  entrySha256: id("entry"),
  programSha256: id("program"),
};

/** A process double that reports like `observeWorker()`. */
class WorkerDouble extends EventEmitter {
  pid = 4242;
  exitCode = null;
  signalCode = null;
  constructor(env, { worker = production, key, silent } = {}) {
    super();
    if (silent) return;
    this.socket = connect(Number(env[OBSERVER_ENV.port]), "127.0.0.1");
    this.socket.on("error", () => {});
    this.socket.write(
      `${JSON.stringify({ n: 1, type: "hello", key: key ?? env[OBSERVER_ENV.key], worker })}\n`,
    );
  }
  kill() {
    this.exitCode = 0;
    this.socket?.destroy();
    this.emit("exit", 0, null);
    return true;
  }
}

/** Also ends what a failed test still holds. Releasing twice is harmless. */
const held = [];
test.after(() => Promise.all(held.map((release) => release())));

/** The stage of one run and what it did to the world outside. */
function setUp({
  run = approved(),
  profile = LIVE,
  worker,
  options = {},
  ...world
} = {}) {
  const log = [];
  const provider = run.approvedScope.provider;
  const factory = createNativeWorkerStageFactory({
    stasisApp: "media-spike",
    ariUsername: "media-spike",
    secrets: () => ({
      ariPassword: "hunter2-ari-password",
      internalKey: "hunter2-internal-key",
    }),
    env: ENV[provider] ?? ENV.openai_realtime,
    approval: run.approval,
    checkWorkerProfileConsistency,
    readPlatformRegion: async () => {
      log.push("platform");
      return Object.hasOwn(world, "region") ? world.region : "us-central1";
    },
    readAsteriskInfo: async () => {
      log.push("pbx");
      return world.pbx ?? realPbx;
    },
    readWorkerProgram: async (request) => {
      log.push("program");
      assert.deepEqual(Object.keys(request), ["signal"]);
      return Object.hasOwn(world, "program") ? world.program : approvedProgram;
    },
    startWorker(request) {
      log.push("start");
      setUpResult.child = new WorkerDouble(request.env, worker);
      setUpResult.request = request;
      return setUpResult.child;
    },
    probeReady: async ({ stasisApp }) => ({
      ariSubscribed: true,
      stasisApplication: stasisApp,
    }),
    observeResources: async (resource) => ({ pid: resource.pid }),
    observerPort: 0,
    nowMs: () => NOW,
    // A busy host can take more than a second to connect the double.
    timeoutMs: 20_000,
    pollIntervalMs: 5,
    ...options,
  });
  const resources = new Map([
    ["api_db", { api: { baseUrl: "http://127.0.0.1:18080/api" } }],
    [
      "asterisk",
      {
        build: { asteriskVersion: PINS.asteriskVersion },
        ari: {
          httpBaseUrl: "http://127.0.0.1:18088",
          wsBaseUrl: "ws://127.0.0.1:18089",
        },
        ...world.asterisk,
      },
    ],
  ]);
  const setUpResult = {
    log,
    factory,
    ctx: { resources, cancelled: () => world.cancelled ?? false },
    build() {
      const stage = factory({
        runId,
        candidateSha,
        profile,
        approvedScope: run.approvedScope,
      });
      return {
        ...stage,
        async acquireResource(ctx) {
          const resource = await stage.acquireResource(ctx);
          held.push(() => stage.releaseResource(resource, {}));
          return resource;
        },
      };
    },
  };
  return setUpResult;
}

/** Whether something still listens on a port of this host. */
async function listens(port) {
  const socket = connect(Number(port), "127.0.0.1");
  try {
    await once(socket, "connect");
    return true;
  } catch {
    return false;
  } finally {
    socket.destroy();
  }
}

for (const [name, run] of [
  ["OpenAI", approved()],
  ["Gemini", approved({ scope: GEMINI })],
]) {
  test(`an approved ${name} run starts only the production command, after the environment is checked`, async () => {
    const stage = setUp({ run });
    const built = stage.build();
    assert.deepEqual(stage.log, []);

    const resource = await built.acquireResource(stage.ctx);
    assert.deepEqual(stage.log.toSorted(), [
      "pbx",
      "platform",
      "program",
      "start",
    ]);
    assert.equal(stage.log.at(-1), "start");
    const { request } = stage;
    assert.deepEqual(request.nodeArgs, ["--import", NATIVE_OBSERVER_URL]);
    assert.equal(request.profile, LIVE);
    assert.match(
      request.entry,
      /\/apps\/voice-media-worker\/dist\/server\.js$/u,
    );
    // Every checked setting arrives unchanged.
    for (const [key, value] of Object.entries(ENV[run.approvedScope.provider]))
      assert.equal(request.env[key], value);

    assert.equal(resource.native.runId, runId);
    assert.equal(resource.native.candidateSha, candidateSha);
    assert.equal(resource.native.approvedSessions, 1);
    assert.deepEqual(resource.native.observation.worker, production);
    assert.equal(resource.isRunning(), true);
    assert.deepEqual(await built.observeResources(resource, stage.ctx), {
      pid: 4242,
    });
    assert.doesNotMatch(inspect(resource, { depth: null }), /hunter2/u);

    const port = request.env[OBSERVER_ENV.port];
    assert.equal(await listens(port), true);
    await built.releaseResource(resource, {});
    assert.equal(stage.child.exitCode, 0);
    assert.equal(await listens(port), false);
  });
}

test("a container finds the observer at a path of its own", async () => {
  const observerUrl = "file:///native-readonly.mjs?observe-worker";
  const exec_argv = ["--import", observerUrl];
  const stage = setUp({
    worker: { worker: { ...production, exec_argv } },
    options: { observerUrl },
  });
  const built = stage.build();
  const resource = await built.acquireResource(stage.ctx);
  assert.deepEqual(stage.request.nodeArgs, exec_argv);
  await built.releaseResource(resource, {});
});

const withoutReceipt = (name) => {
  const run = approved();
  delete run.approvedScope[name];
  return run;
};
const altered = (change) => {
  const run = approved();
  change(run);
  return run;
};
const refusedApprovals = {
  "a deterministic scope": [
    "not_a_native_scope",
    altered(({ approvedScope }) => {
      approvedScope.evidenceClass = DETERMINISTIC;
      approvedScope.provider = "deterministic";
    }),
  ],
  "a deterministic provider in a live scope": [
    "not_a_native_scope",
    altered(({ approvedScope }) => {
      approvedScope.provider = "deterministic";
    }),
  ],
  "another candidate": [
    "candidate_mismatch",
    approved({ scope: { candidateSha: "cd".repeat(20) } }),
  ],
  "no execution authorization": [
    "missing_execution_authorization",
    withoutReceipt("executionAuthorization"),
  ],
  "no budget reservation": [
    "missing_budget_reservation",
    withoutReceipt("budgetReservation"),
  ],
  "no approval at all": [
    "invalid_request",
    { ...approved(), approval: undefined },
  ],
  "a receipt that was changed afterwards": [
    "authorization_digest_mismatch",
    altered(({ approval }) => {
      approval.controller.receipt.approverIdHash = id("somebody else");
    }),
  ],
  "an authorization of another run": [
    "authorization_digest_mismatch",
    altered(({ approvedScope }) => {
      approvedScope.executionAuthorization = artifactRef(id("another run"));
    }),
  ],
  "a scope that is not the approved one": [
    "authorization_scope_mismatch",
    altered(({ approvedScope }) => {
      approvedScope.promptSha256 = id("another prompt");
    }),
  ],
  "a ceiling of zero": [
    "invalid_cost_ceiling",
    approved({ scope: { costCeilingUsdMicros: 0 } }),
  ],
  "a ceiling below the price": [
    "budget_exhausted",
    approved({ scope: { costCeilingUsdMicros: 1 } }),
  ],
  "another price list": [
    "budget_unverified",
    approved({ scope: { pricingSha256: id("other prices") } }),
  ],
  "a region without a price": [
    "budget_unverified",
    approved({ scope: { region: "asia-east1" } }),
  ],
  "a case without a priced session": [
    "budget_unverified",
    approved({ cases: ["VA-L02"] }),
  ],
};
for (const [name, [reason, run]] of Object.entries(refusedApprovals)) {
  test(`${name} is refused before anything starts: ${reason}`, () => {
    const stage = setUp({ run });
    assert.throws(stage.build, { code: "native_worker_refused", reason });
    assert.deepEqual(stage.log, []);
  });
}

for (const [name, profile, approvedProfile] of [
  ["an offline profile", "media_only_deterministic", LIVE],
  ["an approval of an offline profile", LIVE, "media_only_deterministic"],
  [
    "an approved offline profile",
    "media_only_deterministic",
    "media_only_deterministic",
  ],
  ["another profile", "native_readonly", "native_readonly"],
  ["no profile", null, LIVE],
]) {
  test(`${name} starts no hosted transport`, () => {
    // Every digest fits, as this is what the controller has approved.
    const run = approved({ scope: { profile: approvedProfile } });
    const stage = setUp({ run, profile });
    assert.throws(stage.build, {
      code: "native_worker_refused",
      reason: "invalid_profile",
    });
    assert.deepEqual(stage.log, []);
  });
}

const FROM = Date.parse("2026-01-01T11:00:00.000Z");
const UNTIL = Date.parse("2026-01-01T13:00:00.000Z");
const reason = "outside_authorization_window";

test("the window is compared with this host's clock, not the controller's", () => {
  for (const nowMs of [FROM - 1, UNTIL, NaN]) {
    const stage = setUp({ options: { nowMs: () => nowMs } });
    assert.throws(stage.build, { reason });
    assert.deepEqual(stage.log, []);
  }
  for (const nowMs of [FROM, UNTIL - 1])
    assert.ok(setUp({ options: { nowMs: () => nowMs } }).build());
});

/** The environment is checked at `checkedAt`, and then the Worker starts. */
async function startAt(startedAt, change = () => {}) {
  const run = approved();
  let now = NOW;
  const stage = setUp({
    run,
    options: {
      nowMs: () => now,
      readPlatformRegion: async () => {
        now = startedAt;
        change(run);
        return "us-central1";
      },
    },
  });
  const built = stage.build();
  const { child, request } = stage;
  assert.equal(child ?? request, undefined);
  return { stage, built };
}

test("the window that is still open during the checks can be closed when the Worker starts", async () => {
  const { stage, built } = await startAt(UNTIL);
  await assert.rejects(built.acquireResource(stage.ctx), {
    code: "native_worker_refused",
    reason,
  });
  assert.equal(stage.log.includes("start"), false);

  const inTime = await startAt(UNTIL - 1);
  const resource = await inTime.built.acquireResource(inTime.stage.ctx);
  assert.equal(inTime.stage.log.at(-1), "start");
  await inTime.built.releaseResource(resource, {});
});

test("an approval that is prolonged after its check gives no more time", async () => {
  const later = new Date(UNTIL + 60_000).toISOString();
  const { stage, built } = await startAt(UNTIL, ({ approval }) => {
    approval.request.run.validUntil = later;
    approval.controller.receipt.run.validUntil = later;
  });
  await assert.rejects(built.acquireResource(stage.ctx), { reason });
  assert.equal(stage.log.includes("start"), false);
});

test("a scope that is exchanged after its check starts no Worker", async () => {
  const { stage, built } = await startAt(NOW, ({ approvedScope }) => {
    approvedScope.executionAuthorization = artifactRef(id("another run"));
  });
  await assert.rejects(built.acquireResource(stage.ctx), {
    reason: "foreign_authorization",
  });
  assert.equal(stage.log.includes("start"), false);
});

test("an approval holds only for its own run, candidate and scope", async () => {
  const run = approved();
  const stage = setUp({ run });
  const built = stage.build();
  const resource = await built.acquireResource(stage.ctx);
  const { authorizationProblem } = resource.native;
  const own = { runId, candidateSha, approvedScope: run.approvedScope };
  assert.equal(authorizationProblem(own), null);
  for (const other of [
    { runId: "another-run" },
    { candidateSha: "0".repeat(40) },
    { approvedScope: { ...run.approvedScope, modelVersion: "another" } },
  ])
    assert.equal(
      authorizationProblem({ ...own, ...other }),
      "foreign_authorization",
      Object.keys(other)[0],
    );
  await built.releaseResource(resource, {});
});

test("one approval starts one Worker, whose connections are counted", async () => {
  const stage = setUp();
  const built = stage.build();
  const resource = await built.acquireResource(stage.ctx);
  await assert.rejects(built.acquireResource(stage.ctx), {
    reason: "worker_already_started",
  });
  assert.equal(stage.log.filter((entry) => entry === "start").length, 1);
  assert.equal(resource.isRunning(), true);
  await built.releaseResource(resource, {});
});

/**
 * The real worker stage and the real provider stage behind it. Only the caller,
 * tcpdump and the counts are doubles. The Worker is acquired 1 ms before the
 * window closes.
 */
async function dialAt({ change, scope } = {}) {
  const run = approved();
  const clock = { now: UNTIL - 1 };
  const world = setUp({ run, options: { nowMs: () => clock.now } });
  const stage = world.build();
  const logs = mkdtempSync(join(tmpdir(), "voice-native-window-"));
  const calls = [];
  const worker = await stage.acquireResource(world.ctx);
  try {
    world.ctx.resources.set("worker", worker);
    const input = {
      runId,
      candidateSha,
      profile: LIVE,
      approvedScope: scope ?? run.approvedScope,
    };
    const none = Object.fromEntries(
      [
        ...["orders", "jobs", "assignments", "tasks"],
        ...["dispatch", "receipts", "consumed"],
      ].map((name) => [name, 0]),
    );
    const system = {
      now: () => performance.now(),
      loadProduct: () => ({
        loadCallModules: () => ({ effects: async () => none }),
      }),
      spawn() {
        const child = Object.assign(new EventEmitter(), {
          pid: 1,
          exitCode: null,
          signalCode: null,
          stderr: new EventEmitter(),
          kill() {
            child.exitCode = 0;
            child.emit("exit", 0, null);
          },
        });
        setImmediate(() => {
          change?.({ clock, run });
          child.stderr.emit("data", "listening on lo");
        });
        return child;
      },
    };
    const parts = {
      validateCorpus: async () => ({
        playbackAssets: [
          {
            case_id: CANARY_QUESTION.caseId,
            turn_id: CANARY_QUESTION.turnId,
            transcoded: { sha256: id("clip") },
          },
        ],
      }),
      // This caller leaves at once, so a call that is dialled is dropped.
      createUaCaller: ({ onFrame }) => ({
        dial() {
          calls.push("dial");
          onFrame({ type: "closed" });
        },
        hangup: () => calls.push("hangup"),
        exited: Promise.resolve({ code: 0 }),
      }),
    };
    const current = {
      settings: { logs },
      corpus: { manifest: {} },
      events: [],
      observer: { exchanges: [] },
    };
    const provider = createNativeProviderStageFactory({
      open: ({ ctx }) =>
        openNativeReadonlyCall({ ...input, ctx, current, system, parts }),
    })(input);
    const failure = await provider.acquireResource(world.ctx).then(
      () => assert.fail("this caller cannot connect"),
      ({ code }) => code,
    );
    return { failure, calls };
  } finally {
    await stage.releaseResource(worker, {});
    rmSync(logs, { recursive: true, force: true });
  }
}

test("the last moment of the window still dials, and the next one does not", async () => {
  assert.deepEqual(await dialAt(), {
    failure: "call_dropped",
    calls: ["dial", "hangup"],
  });
  for (const change of [
    ({ clock }) => (clock.now = UNTIL),
    ({ clock, run }) => {
      clock.now = UNTIL;
      const { request, controller } = run.approval;
      for (const { validUntil } of [request.run, controller.receipt.run])
        assert.equal(Date.parse(validUntil), UNTIL);
      request.run.validUntil = new Date(UNTIL + 60_000).toISOString();
      controller.receipt.run.validUntil = request.run.validUntil;
    },
  ])
    assert.deepEqual(await dialAt({ change }), {
      failure: reason,
      calls: [],
    });
});

test("the provider stage dials only for the scope that the Worker was approved for", async () => {
  const { approvedScope } = approved();
  for (const scope of [
    { ...approvedScope, executionAuthorization: artifactRef(id("another")) },
    { ...approvedScope, model: "gpt-realtime-mini" },
  ])
    assert.deepEqual(await dialAt({ scope }), {
      failure: "foreign_authorization",
      calls: [],
    });
});

const refusedSettings = {
  "a hosted transport that is off": [
    "hosted_transport_not_configured",
    { VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "false" },
  ],
  "a route that is off": [
    "route_disabled",
    { VOICE_NATIVE_ROUTE_ENABLED: "false" },
  ],
  "another provider": ["provider_mismatch", ENV.gemini_live],
  "no provider credential": [
    "provider_mismatch",
    { VOICE_NATIVE_REALTIME_API_KEY: "" },
  ],
  "a loopback provider": [
    "redirected_worker",
    { VOICE_NATIVE_REALTIME_URL: "ws://127.0.0.1:18094" },
  ],
  "a scripted provider": [
    "redirected_worker",
    { VOICE_FAULT_PROVIDER_URL: "ws://127.0.0.1:18094" },
  ],
  "the identity double": [
    "redirected_worker",
    { VOICE_ISOLATED_IDENTITY_ORIGIN: "http://127.0.0.1:18093" },
  ],
  "code from NODE_OPTIONS": [
    "redirected_worker",
    { NODE_OPTIONS: "--import=/double.mjs" },
  ],
  "a trusted interception certificate": [
    "redirected_worker",
    { NODE_EXTRA_CA_CERTS: "/proxy.pem" },
  ],
  "its own observer key": [
    "redirected_worker",
    { [OBSERVER_ENV.key]: "chosen" },
  ],
};
for (const [name, [reason, env]] of Object.entries(refusedSettings)) {
  test(`settings with ${name} are refused before anything starts`, () => {
    const stage = setUp({
      options: { env: { ...ENV.openai_realtime, ...env } },
    });
    assert.throws(stage.build, { code: "native_worker_refused", reason });
    assert.deepEqual(stage.log, []);
  });
}

test("a model that the settings change is refused before anything starts", () => {
  const stage = setUp({
    run: approved({ scope: GEMINI }),
    options: {
      env: { ...ENV.gemini_live, VOICE_NATIVE_GEMINI_MODEL_ID: "other-model" },
    },
  });
  assert.throws(stage.build, { reason: "model_mismatch" });
});

/** What the repository's emulated PBX answers. No server is started. */
function emulatedPbx() {
  const core = new AriLoopbackProtocolCore({
    ariUsername: "media-spike",
    ariPassword: "synthetic",
    stasisAppName: "media-spike",
    carrierEndpointName: "spike-endpoint",
    dnis: "0900000000",
  });
  const { status, body } = core.handleAriHttpRequest({
    method: "GET",
    path: "/ari/asterisk/info",
    authHeader: `Basic ${Buffer.from("media-spike:synthetic").toString("base64")}`,
  });
  assert.equal(status, 200);
  return body;
}

const refusedEnvironments = {
  "the emulated ARI": ["unsupported_pbx", { pbx: emulatedPbx() }],
  "the emulated ARI with a version": [
    "unsupported_pbx",
    {
      pbx: {
        system: {
          ...emulatedPbx().system,
          version: PINS.asteriskVersion,
        },
      },
    },
  ],
  "another Asterisk": [
    "unsupported_pbx",
    { pbx: { system: { ...realPbx.system, version: "18.0.0" } } },
  ],
  "a PBX stage without a checked build": [
    "unsupported_pbx",
    { asterisk: { build: undefined } },
  ],
  "a PBX that does not answer": [
    "unsupported_pbx",
    { options: { readAsteriskInfo: () => Promise.reject(Error("secret")) } },
  ],
  "a PBX that never answers": [
    "unsupported_pbx",
    {
      options: {
        readAsteriskInfo: () => new Promise(() => {}),
        environmentTimeoutMs: 50,
      },
    },
  ],
  "a host that is no Cloud Run": [
    "unsupported_platform",
    { region: undefined },
  ],
  "another Cloud Run region": [
    "unsupported_platform",
    { region: "europe-west1" },
  ],
  "an approved image that cannot be read": [
    "unverified_worker_program",
    { options: { readWorkerProgram: () => Promise.reject(Error("secret")) } },
  ],
  "an approved image that is never read": [
    "unverified_worker_program",
    {
      options: {
        readWorkerProgram: () => new Promise(() => {}),
        environmentTimeoutMs: 50,
      },
    },
  ],
  "no word about the approved image": [
    "unverified_worker_program",
    { program: undefined },
  ],
  "the program of another image": [
    "unverified_worker_program",
    {
      program: { ...approvedProgram, workerImageDigest: `sha256:${id("api")}` },
    },
  ],
  "the program of another candidate": [
    "unverified_worker_program",
    { program: { ...approvedProgram, candidateSha: "cd".repeat(20) } },
  ],
  "an approved image without the digest of its entry": [
    "unverified_worker_program",
    { program: { ...approvedProgram, entrySha256: undefined } },
  ],
  "an approved image without the digest of its program": [
    "unverified_worker_program",
    { program: { ...approvedProgram, programSha256: "unknown" } },
  ],
  "a cancelled run": ["cancelled", { cancelled: true }],
};
for (const [name, [reason, world]] of Object.entries(refusedEnvironments)) {
  test(`${name} is refused before the Worker starts: ${reason}`, async () => {
    const stage = setUp(world);
    // Keeps Node alive while only an unreferenced timer is left.
    const alive = setInterval(() => {}, 1000);
    try {
      await assert.rejects(stage.build().acquireResource(stage.ctx), {
        code: "native_worker_refused",
        reason,
      });
    } finally {
      clearInterval(alive);
    }
    assert.equal(stage.log.includes("start"), false);
  });
}

const wrongWorkers = {
  "code in the command line": [
    "injected_worker_command",
    { exec_argv: [...production.exec_argv, "--eval", "double()"] },
  ],
  "a second preload": [
    "injected_worker_command",
    { exec_argv: ["--import", "/double.mjs", ...production.exec_argv] },
  ],
  "another entry of the same name": [
    "unknown_worker_entry",
    { entry_sha256: id("wrapper"), program_sha256: id("wrapper program") },
  ],
  "another module beside its entry": [
    "changed_worker_program",
    { program_sha256: id("double") },
  ],
  "no digest of its entry": [
    "unknown_worker_entry",
    { entry_sha256: undefined },
  ],
  "no digest of its program": [
    "changed_worker_program",
    { program_sha256: undefined },
  ],
  "another observer": ["foreign_observer", { observer_sha256: id("other") }],
  "a redirect that its image sets": [
    "redirected_worker",
    { redirects: ["VOICE_NATIVE_REALTIME_URL"] },
  ],
};
for (const [name, [reason, worker]] of Object.entries(wrongWorkers)) {
  test(`a Worker with ${name} is stopped before a call: ${reason}`, async () => {
    const stage = setUp({ worker: { worker: { ...production, ...worker } } });
    await assert.rejects(stage.build().acquireResource(stage.ctx), {
      code: "native_worker_refused",
      reason,
    });
    assert.equal(stage.child.exitCode, 0);
    assert.equal(await listens(stage.request.env[OBSERVER_ENV.port]), false);
  });
}

for (const [name, worker] of Object.entries({
  "does not report": { silent: true },
  "has the key of another run": { key: "another run" },
})) {
  test(`a Worker that ${name} never becomes ready and is stopped`, async () => {
    const stage = setUp({ worker, options: { timeoutMs: 200 } });
    await assert.rejects(stage.build().acquireResource(stage.ctx), {
      code: "worker_start_failed",
      reason: "ready_timeout",
    });
    assert.equal(stage.child.exitCode, 0);
    assert.equal(await listens(stage.request.env[OBSERVER_ENV.port]), false);
  });
}

test("the approved program is read from the approved image in a container of its own", async () => {
  const image = `127.0.0.1:5000/drts-voice-media-worker@${approvedProgram.workerImageDigest}`;
  const workdir = mkdtempSync(join(tmpdir(), "voice-native-image-"));
  try {
    mkdirSync(join(workdir, "dist/providers"), { recursive: true });
    writeFileSync(join(workdir, "dist/server.js"), "main");
    writeFileSync(join(workdir, "dist/providers/socket.js"), "socket");
    const commands = [];
    const read = (revision) =>
      createWorkerProgramReader({
        image,
        observerSource: "/host/native-readonly.mjs",
        async command(file, args, { signal }) {
          assert.equal(file, "docker");
          assert.equal(signal.aborted, false);
          commands.push(args);
          if (args[0] === "image")
            return {
              stdout: JSON.stringify([
                { Config: { Labels: { [REVISION_LABEL]: revision } } },
              ]),
            };
          // The very program of the container, on this host's Node.
          const at = args.indexOf(image);
          const observer = new URL("native-readonly.mjs", import.meta.url);
          return promisify(execFile)(
            process.execPath,
            args
              .slice(at + 1)
              .map((arg) => arg.replace("/native-readonly.mjs", observer.href)),
            { cwd: workdir, env: {} },
          );
        },
      })({ signal: AbortSignal.timeout(60_000) });
    assert.deepEqual(await read(candidateSha), {
      candidateSha,
      workerImageDigest: approvedProgram.workerImageDigest,
      ...readProgram(join(workdir, "dist/server.js")),
    });
    assert.deepEqual(commands[0], ["image", "inspect", image]);
    const run = commands[1];
    const options = run.slice(0, run.indexOf(image));
    assert.deepEqual(options, [
      ...["run", "--rm", "--pull", "never", "--network", "none"],
      ...["--read-only", "--cap-drop", "ALL"],
      ...["--security-opt", "no-new-privileges"],
      ...["--volume", "/host/native-readonly.mjs:/native-readonly.mjs:ro"],
      ...["--entrypoint", "node"],
    ]);
    assert.equal((await read("cd".repeat(20))).candidateSha, "cd".repeat(20));
  } finally {
    rmSync(workdir, { recursive: true });
  }
  // A tag can move under the run.
  assert.throws(
    () =>
      createWorkerProgramReader({
        image: "127.0.0.1:5000/drts-voice-media-worker:latest",
        observerSource: "/host/native-readonly.mjs",
        command: () => assert.fail("nothing to read"),
      }),
    TypeError,
  );
});

test("the harness still refuses every live run and calls no native factory", async () => {
  const run = approved();
  const { approvedScope } = run;
  const stage = setUp({ run });
  const calls = [];
  const harness = (request, scope) =>
    runHarness({
      runId,
      request,
      control: { candidateSha, profile: request.profile },
      approvedScope: scope,
      stageFactories: Object.fromEntries(
        REQUIRED_STAGE_IDS.map((stageId) => [
          stageId,
          (input) => {
            calls.push(stageId);
            return stageId === "worker" ? stage.factory(input) : {};
          },
        ]),
      ),
      driveCall: () => assert.fail("no call"),
      timeouts: { acquireMs: 1, callMs: 1, drainMs: 1, releaseMs: 1 },
    });
  const result = await harness({ candidateSha, profile: LIVE }, approvedScope);
  assert.equal(result.status, "blocked");
  assert.equal(result.firstFailure.reason, "live_not_authorized");
  assert.equal(result.liveAuthorized, false);
  assert.equal(result.livePasses, 0);
  assert.deepEqual(calls, []);
  assert.deepEqual(stage.log, []);

  // The command itself, with the approved scope and nothing replaced.
  const directory = mkdtempSync(join(tmpdir(), "voice-native-stage-"));
  try {
    const file = (name, value) => {
      const path = join(directory, name);
      writeFileSync(path, JSON.stringify(value));
      return path;
    };
    // It takes 2 s of CPU, which can be more than 30 s on a busy host.
    const command = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("../run.mjs", import.meta.url)),
        ...["--candidate", candidateSha, "--profile", LIVE],
        ...["--control", file("control.json", { candidateSha, profile: LIVE })],
        ...["--scope", file("scope.json", approvedScope)],
      ],
      { encoding: "utf8", timeout: 120_000, env: {} },
    );
    const report = JSON.parse(command.stdout);
    assert.equal(command.status, 2);
    assert.equal(report.firstFailure.reason, "live_not_authorized");
    assert.equal(report.livePasses, 0);
    assert.deepEqual(report.stages, []);
  } finally {
    rmSync(directory, { recursive: true });
  }
});
