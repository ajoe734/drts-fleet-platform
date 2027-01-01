// VOICE-E2E-COMPOSE-001-DEV-22: the single run.mjs entry point and the harness
// it calls. Only the four resources and the call itself are simulated. Smoke
// selection, request preflight, pins and lifecycle are the real modules.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { preflightHostedPlan } from "../ci/hosted-plan.mjs";
import {
  artifactRef,
  DETERMINISTIC,
  digestBytes,
  fixtureSha256,
  LIVE,
} from "../evidence/format.mjs";
import {
  createLifecycleCancellation,
  createManualScheduler,
} from "./lifecycle.mjs";
import {
  RESOURCE_PIN_FIELDS,
  ResourcePinDriftError,
} from "./resource-pins.mjs";
import {
  createMonotonicScheduler,
  EXIT_CODES,
  formatReport,
  REQUIRED_STAGE_IDS,
  runHarness,
} from "./run-harness.mjs";
import { SMOKE_STEP_IDS } from "./smoke-plan.mjs";

const offline = () => assert.fail("unexpected network activity");
const fetchGuard = mock.method(globalThis, "fetch", offline);
const socketGuard = mock.method(Socket.prototype, "connect", offline);
const scratch = mkdtempSync(join(tmpdir(), "voice-run-harness-"));
after(() => {
  rmSync(scratch, { recursive: true, force: true });
  assert.equal(fetchGuard.mock.callCount(), 0);
  assert.equal(socketGuard.mock.callCount(), 0);
  mock.restoreAll();
});

const entry = fileURLToPath(new URL("../run.mjs", import.meta.url));
const candidateSha = "ab".repeat(20);
const otherSha = "cd".repeat(20);
const profile = "D1_contract_unit";
const id = (label) => digestBytes(`run-harness-fixture:${label}`);
const SECRET = "postgres://voice:hunter2@db.internal/voice";

function scope(changes = {}) {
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
    runNamespaceHash: id("namespace"),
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
    ...changes,
  };
}

// A separate instance, as if read back from the deployed resources.
function readback(changes = {}) {
  const deployed = scope();
  return {
    runNamespaceHash: deployed.runNamespaceHash,
    ...Object.fromEntries(
      RESOURCE_PIN_FIELDS.map((name) => [name, deployed[name]]),
    ),
    pbxModuleManifest: deployed.pbxModuleManifest,
    audioProfile: deployed.audioProfile,
    ...changes,
  };
}

// `stages` overrides one stage's own functions, `log` records every effect.
function setup({ stages = {}, driveCall, ...options } = {}) {
  const log = [];
  const inputs = {};
  const stageFactories = Object.fromEntries(
    REQUIRED_STAGE_IDS.map((stageId) => [
      stageId,
      (input) => {
        inputs[stageId] = input;
        return {
          timeoutMs: 1000,
          acquireResource(ctx) {
            log.push(`acquire:${stageId}`);
            return { stageId, dependsOn: [...ctx.resources.keys()] };
          },
          observeResources: () => readback(),
          releaseResource(resource) {
            log.push(`release:${resource.stageId}`);
          },
          ...stages[stageId]?.(log),
        };
      },
    ]),
  );
  return {
    log,
    inputs,
    released: () => log.filter((line) => line.startsWith("release:")),
    options: {
      runId: "run-harness-test",
      request: { candidateSha, profile },
      control: {
        event: "pull_request",
        candidateSha,
        checkoutSha: candidateSha,
      },
      approvedScope: scope(),
      stageFactories,
      driveCall:
        driveCall?.(log) ??
        (({ step }) => {
          log.push(`call:${step.id}`);
          return { status: "passed" };
        }),
      timeouts: { acquireMs: 5000, callMs: 1000, drainMs: 50, releaseMs: 1000 },
      ...options,
    },
  };
}

const reverseReleases = (from = REQUIRED_STAGE_IDS.length) =>
  REQUIRED_STAGE_IDS.slice(0, from)
    .reverse()
    .map((stageId) => `release:${stageId}`);

const ids = (rows) => rows.map((row) => row.id);

function assertNoLiveCredit(result) {
  assert.equal(result.liveAuthorized, false);
  assert.equal(result.livePasses, 0);
}

function assertBlocked(result, { log }, expected) {
  const { phase, stageId, reason } = result.firstFailure;
  assert.deepEqual(
    { phase, stageId, reason },
    { phase: "request", ...expected },
  );
  assert.equal(result.status, "blocked");
  assert.notEqual(EXIT_CODES[result.status], 0);
  assert.deepEqual(ids(result.results.blocked), SMOKE_STEP_IDS);
  for (const status of ["passed", "failed", "not_run"])
    assert.deepEqual(result.results[status], []);
  assert.deepEqual(log, []);
  assert.deepEqual(result.cleanup, []);
  assertNoLiveCredit(result);
}

// ---------------------------------------------------------------------------
// Normal completion
// ---------------------------------------------------------------------------

test("ten smoke steps run in order on four pinned resources, then unwind in reverse", async () => {
  const seen = [];
  const fixture = setup({
    driveCall: (log) => (call) => {
      seen.push(call);
      log.push(`call:${call.step.id}`);
      return { status: "passed" };
    },
  });
  const result = await runHarness(fixture.options);

  assert.deepEqual(fixture.log, [
    ...REQUIRED_STAGE_IDS.map((stageId) => `acquire:${stageId}`),
    ...SMOKE_STEP_IDS.map((stepId) => `call:${stepId}`),
    ...reverseReleases(),
  ]);
  assert.equal(result.status, "passed");
  assert.equal(EXIT_CODES[result.status], 0);
  assert.deepEqual(ids(result.results.passed), SMOKE_STEP_IDS);
  for (const status of ["failed", "blocked", "not_run"])
    assert.deepEqual(result.results[status], []);
  assert.equal(result.firstFailure, null);
  assert.deepEqual(result.lateArrivals, []);
  assert.deepEqual(
    result.cleanup,
    [...REQUIRED_STAGE_IDS]
      .reverse()
      .map((stageId) => ({ id: stageId, status: "released" })),
  );
  assertNoLiveCredit(result);

  const plan = preflightHostedPlan(
    fixture.options.request,
    fixture.options.control,
  );
  assert.equal(result.candidateSha, candidateSha);
  assert.equal(result.profile, profile);
  assert.equal(result.smokePlanSha256, plan.smokePlanSha256);

  // Each resource can reach the ones it depends on, and the call sees all.
  const { resources, signal, runId } = seen[0];
  assert.deepEqual([...resources.keys()], REQUIRED_STAGE_IDS);
  assert.deepEqual(resources.get("worker").dependsOn, ["api_db", "asterisk"]);
  assert.equal(signal.aborted, false);
  assert.equal(runId, "run-harness-test");
  assert.equal(seen[0].step.execution_status, "not_run");
  assert.deepEqual(fixture.inputs.provider, {
    runId: "run-harness-test",
    candidateSha,
    profile,
    approvedScope: scope(),
  });
});

// ---------------------------------------------------------------------------
// Refusals before any resource is acquired
// ---------------------------------------------------------------------------

for (const missing of REQUIRED_STAGE_IDS) {
  test(`a missing ${missing} stage is refused before any factory runs`, async () => {
    const fixture = setup();
    delete fixture.options.stageFactories[missing];
    const result = await runHarness(fixture.options);
    assertBlocked(result, fixture, {
      stageId: missing,
      reason: "missing_stage",
    });
    assert.deepEqual(fixture.inputs, {});
  });
}

const live = { candidateSha, profile: LIVE, provider: { run: {}, output: [] } };
const control = {
  event: "pull_request",
  candidateSha,
  checkoutSha: candidateSha,
};
const refusals = [
  ["a live request", { request: live }, "live_not_authorized"],
  [
    "a scope that claims live evidence",
    { approvedScope: scope({ evidenceClass: LIVE, provider: "gemini_live" }) },
    "live_not_authorized",
  ],
  [
    "a live label on a deterministic provider",
    { approvedScope: scope({ evidenceClass: LIVE }) },
    "live_not_authorized",
  ],
  [
    "a live provider under the deterministic label",
    { approvedScope: scope({ provider: "gemini_live" }) },
    "live_not_authorized",
  ],
  [
    "a locked candidate mismatch",
    { control: { ...control, candidateSha: otherSha } },
    "candidate_mismatch",
  ],
  [
    "a checkout mismatch",
    { control: { ...control, checkoutSha: otherSha } },
    "candidate_mismatch",
  ],
  [
    "a scope frozen for another candidate",
    { approvedScope: scope({ candidateSha: otherSha }) },
    "candidate_mismatch",
  ],
  [
    "a scope frozen for another profile",
    { approvedScope: scope({ profile: "media_only_deterministic" }) },
    "scope_profile_mismatch",
  ],
  ["a missing scope", { approvedScope: undefined }, "invalid_scope"],
  ["an absent request", { request: undefined }, "invalid_request"],
  [
    "a control value inside the request",
    { request: { candidateSha, profile, checkoutSha: candidateSha } },
    "invalid_request",
  ],
  [
    "a profile the event may not select",
    { request: { candidateSha, profile: "media_only_deterministic" } },
    "invalid_trigger",
  ],
  ["a missing call driver", { driveCall: null }, "missing_call_driver"],
  ["missing timeouts", { timeouts: undefined }, "invalid_timeouts"],
  [
    "an unbounded call",
    {
      timeouts: {
        acquireMs: 5000,
        callMs: Infinity,
        drainMs: 50,
        releaseMs: 5,
      },
    },
    "invalid_timeouts",
  ],
  ["an empty run ID", { runId: "" }, "invalid_configuration"],
  [
    "a fractional clock",
    { scheduler: { ...createManualScheduler(), now: () => 0.5 } },
    "invalid_configuration",
  ],
];
for (const [name, options, reason] of refusals) {
  test(`${name} is refused before any resource is acquired`, async () => {
    const fixture = setup();
    Object.assign(fixture.options, options);
    const result = await runHarness(fixture.options);
    assertBlocked(result, fixture, { stageId: null, reason });
  });
}

const brokenFactories = [
  ["an extra stage", { fallback_db: () => ({}) }, "unexpected_stage"],
  [
    "a throwing factory",
    {
      worker: () => {
        throw new Error(SECRET);
      },
    },
    "invalid_stage",
  ],
  [
    "a factory without a release function",
    {
      worker: () => ({
        timeoutMs: 5,
        acquireResource: () => assert.fail("must not acquire"),
        observeResources: () => readback(),
      }),
    },
    "invalid_stage",
  ],
  [
    "a factory without a deadline",
    {
      worker: () => ({
        acquireResource: () => assert.fail("must not acquire"),
        observeResources: () => readback(),
        releaseResource: () => {},
      }),
    },
    "invalid_stage",
  ],
  ["an asynchronous factory", { worker: async () => ({}) }, "invalid_stage"],
];
for (const [name, factories, reason] of brokenFactories) {
  test(`${name} is refused before any resource is acquired`, async () => {
    const fixture = setup();
    Object.assign(fixture.options.stageFactories, factories);
    const result = await runHarness(fixture.options);
    const [stageId] = Object.keys(factories);
    assertBlocked(result, fixture, { stageId, reason });
  });
}

test("a refused request echoes no unvalidated input", async () => {
  const fixture = setup({
    request: { candidateSha: SECRET, profile: SECRET, [SECRET]: SECRET },
  });
  const result = await runHarness(fixture.options);
  assertBlocked(result, fixture, { stageId: null, reason: "invalid_request" });
  assert.equal(result.candidateSha, null);
  assert.equal(result.profile, null);
  assert.ok(!formatReport(result).includes("hunter2"));
});

// ---------------------------------------------------------------------------
// Failures while acquiring
// ---------------------------------------------------------------------------

test("a rejected stage keeps its cause when an earlier release also fails", async () => {
  const cause = new Error("worker refused");
  const leak = new Error("channel stuck");
  const fixture = setup({
    stages: {
      worker: () => ({ acquireResource: () => Promise.reject(cause) }),
      asterisk: (log) => ({
        releaseResource() {
          log.push("release:asterisk");
          throw leak;
        },
      }),
    },
  });
  const result = await runHarness(fixture.options);

  assert.equal(result.status, "failed");
  assert.notEqual(EXIT_CODES[result.status], 0);
  assert.deepEqual(result.firstFailure, {
    phase: "acquire",
    stageId: "worker",
    stepId: null,
    reason: "acquire_rejected",
    error: cause,
  });
  assert.deepEqual(fixture.log, [
    "acquire:api_db",
    "acquire:asterisk",
    ...reverseReleases(2),
  ]);
  assert.deepEqual(result.cleanup, [
    { id: "asterisk", status: "release_failed", error: leak },
    { id: "api_db", status: "released" },
  ]);
  assert.deepEqual(ids(result.results.not_run), SMOKE_STEP_IDS);
});

test("a drifted resource is released by its own stage and never starts a call", async () => {
  const fixture = setup({
    stages: {
      asterisk: () => ({
        observeResources: () =>
          readback({ pbxPackageDigest: `sha256:${id("other")}` }),
      }),
    },
  });
  const result = await runHarness(fixture.options);

  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.stageId, "asterisk");
  const { error } = result.firstFailure;
  assert.ok(error instanceof ResourcePinDriftError);
  assert.equal(error.reason, "pbxPackageDigest_mismatch");
  assert.deepEqual(fixture.log, [
    "acquire:api_db",
    "acquire:asterisk",
    "release:asterisk",
    "release:api_db",
  ]);
  assert.deepEqual(JSON.parse(formatReport(result)).firstFailure.error, {
    name: "ResourcePinDriftError",
    reason: "pbxPackageDigest_mismatch",
    releaseStatus: "released",
  });
});

test("a stage that overruns its real timer is released once as a late arrival", async () => {
  const fixture = setup({
    stages: {
      worker: () => ({
        timeoutMs: 20,
        acquireResource: () =>
          new Promise((resolve) => {
            setTimeout(resolve, 60, { stageId: "worker" });
          }),
      }),
    },
  });
  const result = await runHarness(fixture.options);

  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.phase, "acquire");
  assert.equal(result.firstFailure.reason, "stage_deadline_elapsed");
  assert.deepEqual(
    result.lateArrivals.map(({ id: stageId, status }) => [stageId, status]),
    [["worker", "late_released"]],
  );
  assert.deepEqual(fixture.released().sort(), reverseReleases(3).sort());
  assert.ok(!fixture.log.some((line) => line.startsWith("call:")));
});

test("cancelling while a stage is pending starts no later stage or call", async () => {
  const cancellation = createLifecycleCancellation();
  const fixture = setup({
    cancellation,
    stages: {
      asterisk: (log) => ({
        async acquireResource(ctx) {
          log.push("acquire:asterisk");
          cancellation.cancel("SIGTERM");
          assert.equal(ctx.cancelled(), true);
          return { stageId: "asterisk" };
        },
      }),
    },
  });
  const result = await runHarness(fixture.options);

  assert.equal(result.status, "failed");
  assert.deepEqual(
    [result.firstFailure.stageId, result.firstFailure.reason],
    ["asterisk", "SIGTERM"],
  );
  assert.deepEqual(fixture.released().sort(), reverseReleases(2).sort());
  assert.ok(!fixture.log.includes("acquire:worker"));
  assert.deepEqual(ids(result.results.not_run), SMOKE_STEP_IDS);
});

// ---------------------------------------------------------------------------
// Failures while calling
// ---------------------------------------------------------------------------

const third = SMOKE_STEP_IDS[2];
const atThird = (act) => (log) => (call) => {
  log.push(`call:${call.step.id}`);
  return call.step.id === third ? act(call, log) : { status: "passed" };
};

// Every case below stops at step three: two passed, one failed, seven never ran.
function assertStoppedAtThird(result, fixture, reason) {
  assert.equal(result.status, "failed");
  assert.deepEqual(ids(result.results.passed), SMOKE_STEP_IDS.slice(0, 2));
  assert.deepEqual(result.results.failed, [{ id: third, reason }]);
  assert.deepEqual(ids(result.results.not_run), SMOKE_STEP_IDS.slice(3));
  assert.deepEqual(
    [
      result.firstFailure.phase,
      result.firstFailure.stepId,
      result.firstFailure.reason,
    ],
    ["call", third, reason],
  );
  assert.deepEqual(fixture.released(), reverseReleases());
  assertNoLiveCredit(result);
}

test("a throwing call keeps its cause when cleanup also fails", async () => {
  const cause = new Error("bridge lost");
  const fixture = setup({
    driveCall: atThird(() => {
      throw cause;
    }),
    stages: {
      provider: (log) => ({
        releaseResource() {
          log.push("release:provider");
          throw new Error("session stuck");
        },
      }),
    },
  });
  const result = await runHarness(fixture.options);
  assertStoppedAtThird(result, fixture, "call_rejected");
  assert.equal(result.firstFailure.error, cause);
  assert.equal(result.cleanup[0].status, "release_failed");
});

test("a call that reports failure stops the run with its own reason", async () => {
  const fixture = setup({
    driveCall: atThird(() => ({ status: "failed", reason: "no_driver_task" })),
  });
  const result = await runHarness(fixture.options);
  assertStoppedAtThird(result, fixture, "no_driver_task");
});

for (const [name, value] of [
  ["no result", undefined],
  ["an unknown status", { status: "pass" }],
  ["a live pass claim", { status: "passed", livePasses: 1 }],
  ["free text as its reason", { status: "failed", reason: SECRET }],
]) {
  test(`a call returning ${name} is a failure`, async () => {
    const fixture = setup({ driveCall: atThird(() => value) });
    const result = await runHarness(fixture.options);
    assertStoppedAtThird(result, fixture, "invalid_call_result");
  });
}

test("a blocked or unexecuted step is reported apart and is never a pass", async () => {
  for (const status of ["blocked", "not_run"]) {
    const fixture = setup({
      driveCall: atThird(() => ({ status, reason: "missing_audio" })),
    });
    const result = await runHarness(fixture.options);
    assert.equal(result.status, status);
    assert.notEqual(EXIT_CODES[result.status], 0);
    assert.deepEqual(result.results[status], [
      { id: third, reason: "missing_audio" },
    ]);
    assert.equal(result.results.passed.length, SMOKE_STEP_IDS.length - 1);
    assert.equal(result.firstFailure, null);
    assert.deepEqual(fixture.released(), reverseReleases());
  }
});

test("a result returned at the deadline is late even before the timer fires", async () => {
  const clock = createManualScheduler();
  const scheduler = {
    ...clock,
    // Timers are due but the event loop has not delivered them.
    setTimer: (delayMs) => clock.setTimer(delayMs, () => {}),
  };
  for (const [elapsed, status] of [
    [999, "passed"],
    [1000, "failed"],
  ]) {
    const fixture = setup({
      scheduler,
      driveCall: atThird(() => {
        clock.advance(elapsed);
        return { status: "passed" };
      }),
    });
    const result = await runHarness(fixture.options);
    assert.equal(result.status, status);
    if (status === "failed")
      assertStoppedAtThird(result, fixture, "call_deadline_elapsed");
  }
});

test("a call that ignores its deadline is abandoned and reported, not awaited", async () => {
  let signal;
  const fixture = setup({
    timeouts: { acquireMs: 5000, callMs: 250, drainMs: 20, releaseMs: 1000 },
    driveCall: atThird((call) => {
      signal = call.signal;
      return new Promise(() => {});
    }),
  });
  const result = await runHarness(fixture.options);
  assertStoppedAtThird(result, fixture, "call_deadline_elapsed");
  assert.equal(signal.aborted, true);
  assert.equal(result.unsettledStepId, third);
});

test("cancelling a call aborts it and waits for it before releasing", async () => {
  const cancellation = createLifecycleCancellation();
  const fixture = setup({
    cancellation,
    driveCall: atThird(
      ({ signal }, log) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            log.push("hangup");
            setTimeout(() => {
              log.push("call_closed");
              resolve({ status: "passed" });
            }, 5);
          });
          cancellation.cancel("SIGTERM");
        }),
    ),
  });
  const result = await runHarness(fixture.options);
  assertStoppedAtThird(result, fixture, "SIGTERM");
  assert.equal(result.unsettledStepId, null);
  assert.deepEqual(fixture.log.slice(-6), [
    "hangup",
    "call_closed",
    ...reverseReleases(),
  ]);
});

test("cancelling between calls starts no further call", async () => {
  const cancellation = createLifecycleCancellation();
  const clock = createMonotonicScheduler();
  const fixture = setup({ cancellation });
  // The call timer is cleared once step three has settled.
  fixture.options.scheduler = {
    ...clock,
    clearTimer(token) {
      clock.clearTimer(token);
      if (fixture.log.at(-1) === `call:${third}`)
        cancellation.cancel({ not: "a label" });
    },
  };
  const result = await runHarness(fixture.options);
  const { phase, stepId, reason } = result.firstFailure;
  assert.deepEqual(
    { status: result.status, phase, stepId, reason },
    {
      status: "failed",
      phase: "call",
      stepId: SMOKE_STEP_IDS[3],
      reason: "cancelled",
    },
  );
  assert.deepEqual(ids(result.results.passed), SMOKE_STEP_IDS.slice(0, 3));
  assert.deepEqual(ids(result.results.not_run), SMOKE_STEP_IDS.slice(3));
  assert.deepEqual(result.results.failed, []);
  assert.deepEqual(fixture.released(), reverseReleases());
});

test("a clock that breaks mid-run is a failure, never a refusal or a pass", async () => {
  for (const [last, phase, reason] of [
    ["acquire:api_db", "acquire", "lifecycle_rejected"],
    [`call:${SMOKE_STEP_IDS[1]}`, "call", "call_rejected"],
  ]) {
    const clock = createMonotonicScheduler();
    const fixture = setup();
    let broken = false;
    fixture.options.scheduler = {
      ...clock,
      now() {
        if (broken) throw new Error("clock lost");
        return clock.now();
      },
      // Cleared once the stage or call has settled.
      clearTimer(token) {
        clock.clearTimer(token);
        broken ||= fixture.log.at(-1) === last;
      },
    };
    const result = await runHarness(fixture.options);
    assert.equal(result.status, "failed");
    assert.equal(result.firstFailure.phase, phase);
    assert.equal(result.firstFailure.reason, reason);
    assert.equal(result.firstFailure.error.message, "clock lost");
    if (phase === "call") {
      assert.deepEqual(ids(result.results.passed), SMOKE_STEP_IDS.slice(0, 2));
      assert.deepEqual(fixture.released(), reverseReleases());
    }
  }
});

// ---------------------------------------------------------------------------
// Failures while cleaning up
// ---------------------------------------------------------------------------

test("a release failure after ten passed calls fails the run", async () => {
  const leak = new Error("database still open");
  const fixture = setup({
    stages: {
      asterisk: (log) => ({
        releaseResource() {
          log.push("release:asterisk");
          return Promise.reject(leak);
        },
      }),
    },
  });
  const result = await runHarness(fixture.options);
  assert.equal(result.status, "failed");
  assert.deepEqual(ids(result.results.passed), SMOKE_STEP_IDS);
  assert.deepEqual(result.firstFailure, {
    phase: "cleanup",
    stageId: "asterisk",
    stepId: null,
    reason: "release_failed",
    error: leak,
  });
  assert.deepEqual(fixture.released(), reverseReleases());
});

test("a release that never settles does not strand the resources behind it", async () => {
  const fixture = setup({
    timeouts: { acquireMs: 5000, callMs: 1000, drainMs: 50, releaseMs: 20 },
    stages: {
      worker: (log) => ({
        releaseResource() {
          log.push("release:worker");
          return new Promise(() => {});
        },
      }),
    },
  });
  const result = await runHarness(fixture.options);
  assert.equal(result.status, "failed");
  assert.deepEqual(fixture.released(), reverseReleases());
  assert.equal(result.firstFailure.stageId, "worker");
  assert.equal(result.firstFailure.error.code, "release_deadline_elapsed");
});

test("cancelling during cleanup finishes it once and is not a pass", async () => {
  const cancellation = createLifecycleCancellation();
  const fixture = setup({
    cancellation,
    stages: {
      provider: (log) => ({
        async releaseResource() {
          log.push("release:provider");
          cancellation.cancel("SIGTERM");
          cancellation.cancel("SIGINT");
        },
      }),
    },
  });
  const result = await runHarness(fixture.options);
  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.reason, "SIGTERM");
  assert.deepEqual(fixture.released(), reverseReleases());
  assert.ok(result.cleanup.every(({ status }) => status === "released"));
});

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

test("the report names errors without their message or extra fields", async () => {
  const cause = Object.assign(new TypeError(SECRET), {
    code: "ECONNREFUSED",
    connectionString: SECRET,
    toJSON: () => SECRET,
  });
  const fixture = setup({
    driveCall: atThird(() => {
      throw cause;
    }),
    stages: {
      api_db: () => ({ releaseResource: () => Promise.reject(SECRET) }),
    },
  });
  const text = formatReport(await runHarness(fixture.options));
  assert.ok(!text.includes("hunter2"));
  const report = JSON.parse(text);
  assert.deepEqual(report.firstFailure, {
    phase: "call",
    stageId: null,
    stepId: third,
    reason: "call_rejected",
    error: { name: "TypeError", code: "ECONNREFUSED" },
  });
  assert.deepEqual(report.cleanup.at(-1), {
    id: "api_db",
    status: "release_failed",
    error: { name: "string" },
  });
  assert.equal(report.smokePlanSha256.length, 64);
  assert.deepEqual(report.lateArrivals, []);
});

// ---------------------------------------------------------------------------
// Real timers
// ---------------------------------------------------------------------------

test("the monotonic scheduler ignores the wall clock and returns integers", (t) => {
  const scheduler = createMonotonicScheduler();
  const before = scheduler.now();
  t.mock.method(Date, "now", () => 0);
  const later = scheduler.now();
  assert.ok(Number.isSafeInteger(before) && before >= 0);
  assert.ok(Number.isSafeInteger(later) && later >= before);
});

test("real timers fire at or after their due time and stay silent once cleared", async () => {
  const scheduler = createMonotonicScheduler();
  const cleared = mock.fn();
  const tokens = [0, 5, 10].map((delayMs) =>
    scheduler.setTimer(delayMs, cleared),
  );
  tokens.forEach(scheduler.clearTimer);
  // Node can deliver a timer just before the integer clock reaches it.
  await Promise.all(
    Array.from({ length: 200 }, async (_, index) => {
      await new Promise((resolve) => setTimeout(resolve, index / 4));
      const dueMs = scheduler.now() + 3;
      await new Promise((resolve) => scheduler.setTimer(3, resolve));
      assert.ok(scheduler.now() >= dueMs);
    }),
  );
  assert.equal(cleared.mock.callCount(), 0);
});

test("a delay beyond Node's timer range neither fires early nor throws", async () => {
  const scheduler = createMonotonicScheduler();
  const fired = mock.fn();
  const warned = mock.fn();
  // Node replaces such a delay with 1 ms and warns about it.
  process.on("warning", warned);
  const token = scheduler.setTimer(2 ** 31 + 5, fired);
  await new Promise((resolve) => scheduler.setTimer(20, resolve));
  scheduler.clearTimer(token);
  process.off("warning", warned);
  assert.equal(fired.mock.callCount(), 0);
  assert.equal(warned.mock.callCount(), 0);
  for (const delayMs of [-1, 1.5, Infinity, "5"])
    assert.throws(() => scheduler.setTimer(delayMs, fired), TypeError);
  assert.throws(() => scheduler.setTimer(5), TypeError);
});

// ---------------------------------------------------------------------------
// run.mjs as a process
// ---------------------------------------------------------------------------

const json = (name, value) => {
  const path = join(scratch, name);
  writeFileSync(path, JSON.stringify(value));
  return path;
};
const controlFile = json("control.json", control);
const scopeFile = json("scope.json", scope());
const argv = (changes = {}) =>
  Object.entries({
    candidate: candidateSha,
    profile,
    control: controlFile,
    scope: scopeFile,
    ...changes,
  }).flatMap(([name, value]) => [`--${name}`, value]);

function cli(args, path = entry) {
  const ran = spawnSync(process.execPath, [path, ...args], {
    env: {},
    encoding: "utf8",
    timeout: 20_000,
  });
  return { ...ran, report: JSON.parse(ran.stdout) };
}

const drifted = json("drifted.json", { ...control, checkoutSha: otherSha });
const garbled = join(scratch, "garbled.json");
writeFileSync(garbled, `{"password": "${SECRET}`);
const commands = [
  ["an empty scope", argv({ scope: json("empty.json", {}) }), "invalid_scope"],
  ["another checkout", argv({ control: drifted }), "candidate_mismatch"],
  ["a live profile", argv({ profile: LIVE }), "live_not_authorized"],
  ["no arguments", [], "invalid_request"],
  ["an unknown option", [...argv(), "--live"], "invalid_request"],
  ["a stray argument", [...argv(), SECRET], "invalid_request"],
  ["unreadable control", argv({ control: garbled }), "invalid_request"],
];
for (const [name, args, reason] of commands) {
  test(`run.mjs exits non-zero and reports ${reason} for ${name}`, () => {
    const { status, report, stderr, stdout } = cli(args);
    assert.equal(status, EXIT_CODES.blocked);
    assert.equal(report.status, "blocked");
    assert.equal(report.firstFailure.reason, reason);
    assert.deepEqual(ids(report.results.blocked), SMOKE_STEP_IDS);
    assertNoLiveCredit(report);
    assert.ok(!(stdout + stderr).includes("hunter2"));
  });
}

// Loaded into run.mjs before its own modules. Every way to start a process, to
// reach a database or to open a port is reported instead of carried out.
const guard = `data:text/javascript,${encodeURIComponent(`
  import childProcess from "node:child_process";
  import { writeSync } from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  import net from "node:net";
  const refuse = (name) => () => {
    writeSync(2, "STARTED " + name + "\\n");
    throw new Error("refused by the test");
  };
  for (const name of ["exec", "execFile", "execFileSync", "execSync", "fork", "spawn", "spawnSync"])
    childProcess[name] = refuse(name);
  net.Socket.prototype.connect = refuse("connect");
  net.Server.prototype.listen = refuse("listen");
  syncBuiltinESMExports();
`)}`;
const isolated = new URL("isolated-wiring.mjs", import.meta.url).href;

test("a wired request refuses a shared host network before any process or socket", () => {
  const work = join(scratch, "work");
  const logs = join(scratch, "logs");
  for (const path of [work, logs]) mkdirSync(path);
  const digestRef = `127.0.0.1:5000/image@sha256:${id("image")}`;
  const ran = spawnSync(
    process.execPath,
    ["--import", guard, entry, ...argv()],
    {
      encoding: "utf8",
      timeout: 20_000,
      // The isolation check must run before the first real dependency.
      env: {
        ...process.env,
        VOICE_AUDIO_HOSTED_PG: "1",
        VOICE_AUDIO_PG_CONTROL_URL:
          "postgresql://postgres:hunter2@127.0.0.1:5432/voice_audio_control",
        VOICE_COMPOSE_API_IMAGE: digestRef,
        VOICE_COMPOSE_WORKER_IMAGE: digestRef,
        VOICE_COMPOSE_PBX_IMAGE: digestRef,
        VOICE_COMPOSE_PBX_PACKAGE: controlFile,
        VOICE_COMPOSE_NETWORK: "host",
        VOICE_COMPOSE_WORK: work,
        VOICE_COMPOSE_LOGS: logs,
      },
    },
  );
  assert.equal(ran.status, EXIT_CODES.failed);
  const report = JSON.parse(ran.stdout);
  assert.equal(report.firstFailure.phase, "acquire");
  assert.equal(report.firstFailure.stageId, "api_db");
  assert.equal(report.firstFailure.error.code, "api_db_env_failed");
  assertNoLiveCredit(report);
  assert.deepEqual(
    report.stages.map((s) => s.status),
    ["failed", "skipped", "skipped", "skipped"],
  );
  assert.deepEqual(report.cleanup, []);
  assert.doesNotMatch(ran.stderr, /STARTED /u);
  assert.ok(!(ran.stdout + ran.stderr).includes("hunter2"));
  assert.deepEqual([...readdirSync(work), ...readdirSync(logs)], []);
});

test("the guard of the test above sees every start that the wiring can make", () => {
  const code = `
    import { isolatedSystem as system } from ${JSON.stringify(isolated)};
    import { connect } from "node:net";
    for (const start of [
      () => system.spawn("docker", []),
      () => system.command("docker", []),
      () => system.commandSync("docker", []),
      () => system.claimPort(18080),
      () => connect(5432, "127.0.0.1"),
    ]) try { await start(); } catch {}
  `;
  const ran = spawnSync(
    process.execPath,
    ["--import", guard, "--input-type=module", "--eval", code],
    { encoding: "utf8", timeout: 20_000 },
  );
  assert.deepEqual(ran.stderr.match(/STARTED \w+/gu), [
    "STARTED spawn",
    "STARTED execFile",
    "STARTED execFileSync",
    "STARTED listen",
    "STARTED connect",
  ]);
});

test("run.mjs still runs when it is started through a symlink", () => {
  const link = join(scratch, "linked-run.mjs");
  symlinkSync(entry, link);
  const { status, report } = cli(argv(), link);
  assert.equal(status, EXIT_CODES.failed);
  assert.equal(report.firstFailure.error.code, "api_db_env_failed");
});

// A child process that imports run.mjs and supplies simulated resources. The
// command line itself has no way to do this.
function child(driveCall) {
  const script = `
    import { main } from ${JSON.stringify(new URL("../run.mjs", import.meta.url).href)};
    import { REQUIRED_STAGE_IDS } from ${JSON.stringify(new URL("./run-harness.mjs", import.meta.url).href)};
    const say = (line) => process.stderr.write(line + "\\n");
    const stageFactories = Object.fromEntries(REQUIRED_STAGE_IDS.map((id) => [id, () => ({
      timeoutMs: 1000,
      acquireResource: () => id,
      observeResources: () => (${JSON.stringify(readback())}),
      async releaseResource() {
        say("releasing:" + id);
        await new Promise((resolve) => setTimeout(resolve, 40));
        say("released:" + id);
      },
    })]));
    const driveCall = ${driveCall};
    process.exit(await main(${JSON.stringify(argv())}, {
      stageFactories,
      driveCall,
      timeouts: { acquireMs: 5000, callMs: 15000, drainMs: 50, releaseMs: 1000 },
    }));
  `;
  const ran = spawn(
    process.execPath,
    ["--input-type=module", "--eval", script],
    {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 20_000,
      // Node warns that infra/gcp/voice-pbx has no module type of its own.
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
    },
  );
  ran.stdout.setEncoding("utf8");
  ran.stderr.setEncoding("utf8");
  return ran;
}

async function finish(ran, onLine = () => {}) {
  let stdout = "";
  const lines = [];
  ran.stdout.on("data", (chunk) => (stdout += chunk));
  let rest = "";
  ran.stderr.on("data", (chunk) => {
    const parts = (rest + chunk).split("\n");
    rest = parts.pop();
    for (const line of parts) {
      lines.push(line);
      onLine(line);
    }
  });
  const [code, signal] = await new Promise((resolve, reject) => {
    ran.on("error", reject);
    ran.on("close", (...exit) => resolve(exit));
  });
  return { code, signal, lines, report: JSON.parse(stdout) };
}

const releaseLines = [...REQUIRED_STAGE_IDS]
  .reverse()
  .flatMap((stageId) => [`releasing:${stageId}`, `released:${stageId}`]);

test("run.mjs exits zero only when all ten injected calls pass", async () => {
  const { code, report, lines } = await finish(
    child(`() => ({ status: "passed" })`),
  );
  assert.equal(code, 0, lines.join("\n"));
  assert.equal(report.status, "passed");
  assert.equal(report.results.passed.length, SMOKE_STEP_IDS.length);
  assertNoLiveCredit(report);
  assert.deepEqual(lines, releaseLines);
});

for (const name of ["SIGTERM", "SIGINT"]) {
  test(`${name} cancels the call and repeated signals cannot cut cleanup short`, async () => {
    const ran = child(
      `() => { say("calling"); return new Promise(() => {}); }`,
    );
    const { code, signal, lines, report } = await finish(ran, (line) => {
      if (line === "calling" || line === "releasing:provider") ran.kill(name);
    });
    assert.deepEqual([code, signal], [EXIT_CODES.failed, null]);
    assert.equal(report.status, "failed");
    assert.equal(report.firstFailure.reason, name);
    assert.equal(report.unsettledStepId, SMOKE_STEP_IDS[0]);
    assert.deepEqual(lines, ["calling", ...releaseLines]);
    assert.ok(report.cleanup.every(({ status }) => status === "released"));
  });
}

async function sharedTriggerFixture(
  onTrigger,
  { triggerDelay, ...options } = {},
) {
  const { driveCall } = await import("./drive-call.mjs");
  const seen = [];
  const fixture = setup({
    request: { candidateSha, profile: "media_only_deterministic" },
    control: {
      event: "workflow_dispatch",
      candidateSha,
      checkoutSha: candidateSha,
    },
    approvedScope: scope({ profile: "media_only_deterministic" }),
    ...options,
    driveCall: () => driveCall,
    stages: {
      provider: () => ({
        acquireResource: () => ({
          stageId: "provider",
          runId: "run-harness-test",
          candidateSha,
          diagnose() {
            seen.push("sip");
          },
          book() {
            seen.push("book");
            return { status: "passed" };
          },
          dispatch() {
            seen.push("dispatch");
            return { status: "passed" };
          },
          triggerScenario(id, signal, race) {
            signal.throwIfAborted();
            seen.push(race ? id + "/" + race : id);
            return onTrigger(id, signal);
          },
          triggerDelay,
        }),
      }),
    },
  });
  return { fixture, seen, result: await runHarness(fixture.options) };
}

test("the shared SIP driver runs all three H11 races and each other trigger once after smoke, without changing any smoke verdict", async () => {
  const { triggerRows } = await import("../scenario/audio-triggers.mjs");
  const { fixture, seen, result } = await sharedTriggerFixture(() => ({
    status: "passed",
  }));
  assert.equal(result.firstFailure, null);
  assert.deepEqual(seen, [
    "sip",
    "book",
    "dispatch",
    ...triggerRows().flatMap(({ id }) =>
      id === "VA-H11"
        ? [
            "VA-H11/callback_first",
            "VA-H11/agent_first",
            "VA-H11/withdrawal_failed",
          ]
        : [id],
    ),
  ]);
  assert.equal(result.status, "blocked");
  assert.deepEqual(ids(result.results.passed), SMOKE_STEP_IDS.slice(0, 3));
  assert.deepEqual(
    result.results.blocked,
    SMOKE_STEP_IDS.slice(3).map((id) => ({
      id,
      reason: "live_not_authorized",
    })),
  );
  assertNoLiveCredit(result);
  assert.deepEqual(fixture.released(), reverseReleases());
});

test("the wait before a trigger call spends the shared budget, not the call's own deadline", async () => {
  const { triggerRows } = await import("../scenario/audio-triggers.mjs");
  const manual = createManualScheduler();
  // Time passes only during the wait before a call.
  let waiting = false;
  const scheduler = {
    ...manual,
    setTimer(ms, callback) {
      const timer = manual.setTimer(ms, callback);
      if (waiting) queueMicrotask(() => manual.advance(ms));
      waiting = false;
      return timer;
    },
  };
  const dialed = [];
  const { result, fixture } = await sharedTriggerFixture(
    (id, signal) => {
      assert.equal(signal.aborted, false);
      dialed.push([id, manual.now()]);
    },
    {
      scheduler,
      triggerDelay() {
        waiting = true;
        return 900;
      },
    },
  );
  // Ten calls of 1000 ms are the whole budget. Eleven waits of 900 ms fit,
  // the twelfth is cut short and the call after it is never dialed.
  assert.deepEqual(
    dialed.map(([, at]) => at),
    Array.from({ length: 11 }, (_, n) => 900 * (n + 1)),
  );
  assert.equal(manual.now(), 10_000);
  assert.equal(result.firstFailure.reason, "call_deadline_elapsed");
  assert.equal(result.firstFailure.stepId, triggerRows()[9].id);
  assert.deepEqual(fixture.released(), reverseReleases());
});

test("cancelling the run ends the wait before a trigger call at once", async () => {
  const { triggerRows } = await import("../scenario/audio-triggers.mjs");
  const cancellation = createLifecycleCancellation();
  let dialed = 0;
  const { result, fixture } = await sharedTriggerFixture(() => dialed++, {
    cancellation,
    scheduler: createManualScheduler(),
    triggerDelay() {
      queueMicrotask(() => cancellation.cancel("SIGTERM"));
      return 900;
    },
  });
  assert.equal(dialed, 0);
  assert.equal(result.firstFailure.reason, "SIGTERM");
  assert.equal(result.firstFailure.stepId, triggerRows()[0].id);
  assert.deepEqual(fixture.released(), reverseReleases());
});

test("the shared SIP driver releases all stages after a trigger deadline or source failure and never starts a later call", async () => {
  const { triggerRows } = await import("../scenario/audio-triggers.mjs");
  for (const reason of ["call_deadline_elapsed", "call_rejected"]) {
    let active;
    const scheduler = createManualScheduler();
    const { fixture, result, seen } = await sharedTriggerFixture(
      (id, signal) => {
        active = signal;
        if (reason === "call_rejected") throw Error("source lost");
        scheduler.advance(1000);
      },
      { scheduler },
    );
    assert.deepEqual(seen, ["sip", "book", "dispatch", triggerRows()[0].id]);
    assert.equal(active.aborted, reason === "call_deadline_elapsed");
    assert.equal(result.firstFailure.reason, reason);
    assert.equal(result.firstFailure.stepId, triggerRows()[0].id);
    assert.equal(result.status, "failed");
    assertNoLiveCredit(result);
    assert.deepEqual(fixture.released(), reverseReleases());
    assert.equal(result.results.blocked.length, 7);
    assert.equal(result.unsettledStepId, null);
  }
});
