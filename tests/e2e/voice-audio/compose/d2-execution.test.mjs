import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFile, readdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { describe, test } from "node:test";
import { main } from "../run.mjs";
import {
  LIVE,
  artifactRef,
  manifestSha256,
  manifestBytes,
} from "../evidence/format.mjs";
import { PINNED_FIELDS } from "./resource-pins.mjs";
import { loadSmokePlan } from "./smoke-plan.mjs";

// Share DEV-30's synthetic v2 audio, grant, billing and publication builders.
// As in booking-archive.test.mjs, do not register another copy of its suite.
// Its socket/fetch guards remain active. No production module imports a test.
const url = new URL("../ci/d2-settlement.test.mjs", import.meta.url);
const builders = (await readFile(url, "utf8"))
  .split("const verify = ")[0]
  .replaceAll("import.meta.url", JSON.stringify(url.href))
  .replace(
    /from "(\.{1,2}\/[^"\n]+)"/gu,
    (_, path) => `from "${new URL(path, url).href}"`,
  );
const { fixture, sealBill, grant, publish, stage, stopped } = await import(
  "data:text/javascript;base64," +
    Buffer.from(
      builders +
        "\nexport { fixture, sealBill, grant, publish, stage, stopped };\n",
    ).toString("base64")
);

const hold = 4_000_000;
const denied = () => {
  throw new Error("private-diagnostic");
};

// The service boundaries are synthetic. State is shared across invocations
// like a protected reservation store, independent of the executor and GitHub.
async function setup(conclusion = "success", options) {
  const f = await fixture(conclusion, options);
  const { evidence, control } = f;
  const { request, preflight, candidateSha, controllerSha } = control;
  const log = [];
  const state = { log, f, commits: [], holds: [], tickets: [], commands: [] };
  const env = {
    GITHUB_REPOSITORY: "ajoe734/drts-fleet-platform",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REF_PROTECTED: "true",
    GITHUB_RUN_ID: String(control.runId),
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_SHA: controllerSha,
    CANDIDATE_SHA: candidateSha,
    CHECKOUT_SHA: candidateSha,
    PROFILE: LIVE,
    GH_TOKEN: "private-controller",
  };
  const d2 = {
    env,
    clock: () => preflight.hosted.provider.now,
    preflight: () => ({ request, preflight, pins: [] }),
    get(url, options) {
      const root =
        "https://api.github.com/repos/ajoe734/drts-fleet-platform/actions/runs/" +
        control.runId;
      if (options.method !== "GET" || options.redirect !== "error") denied();
      const completed = state.finalizing;
      const run = completed
        ? evidence.run
        : { ...evidence.run, status: "in_progress" };
      const job = completed
        ? evidence.job
        : { ...evidence.job, status: "in_progress", conclusion: null };
      if (url === root && completed) log.push("terminal");
      const value =
        url === root
          ? run
          : url === root + "/attempts/1/jobs?per_page=100&page=1"
            ? {
                total_count: 2,
                jobs: [{ name: "Voice audio offline list" }, job],
              }
            : denied();
      return {
        status: 200,
        redirected: false,
        headers: new Headers(),
        json: () => structuredClone(value),
      };
    },
    reserveOnce(key, snapshot, row) {
      if (state.active || state.closed) return { created: false };
      log.push("reserve");
      state.active = {
        control: { ...snapshot, budgetReservation: control.budgetReservation },
      };
      state.row = row;
      state.key = key;
      return { created: true };
    },
    pending: () => state.active,
    confirm: () => {},
    isolated(command) {
      const { plan, action, stage } = command;
      if (action === "acquire" && stage === "api_db") {
        log.push("launch");
        state.tickets.push(plan);
      }
      state.commands.push(command);
      return {
        ok: true,
        requestSha256: manifestSha256(command),
        ...(action === "observe" && {
          resources: structuredClone(request.provider.run.scope),
        }),
        ...(action === "readonly" && {
          nonMutating: true,
          providerSessions: 0,
        }),
        ...(action === "case" && { conclusion }),
      };
    },
    stopBilling(key) {
      log.push("stop");
      return { ...key, billingStopped: true };
    },
    cleanup(key) {
      log.push("cleanup");
      return { ...key, cleanupConclusion: "success" };
    },
    saveOutcome(key, outcome) {
      log.push("outcome");
      state.active.outcome = outcome;
    },
    publication() {
      log.push("publication");
      return control.uploadControl;
    },
    material() {
      log.push("private");
      const { source, artifacts, upload } = evidence;
      return { source, artifacts, upload };
    },
    bill: () => ({
      costReceipt: control.costReceipt,
      costBytes: evidence.costBytes,
    }),
    ledger: () => ({
      record: evidence.record,
      receiptBytes: evidence.receiptBytes,
    }),
    pin: () => f.pin,
    defer(key, previous, waiting) {
      assert.deepEqual(key, state.key);
      assert.deepEqual(previous, state.active.waiting);
      state.active.waiting = waiting;
    },
    commitOnce(key, verified) {
      if (!state.active || state.closed) return false;
      log.push("commit");
      state.commits.push(verified);
      state.closed = true;
      state.active = null;
      return true;
    },
    retain(key, anomaly) {
      log.push("retain");
      state.holds.push(anomaly);
    },
  };
  return Object.assign(state, {
    d2,
    execute: () => main(["--d2-execute"], { d2 }),
    async finalize() {
      state.finalizing = true;
      try {
        return await main(["--d2-finalize"], { d2 });
      } finally {
        state.finalizing = false;
      }
    },
  });
}

for (const conclusion of ["success", "failure", "cancelled", "timed_out"]) {
  test(`the CLI and completed job settle an acknowledged ${conclusion} call`, async () => {
    const job = conclusion === "success" ? "success" : "failure";
    const s = await setup(job);
    const { isolated } = s.d2;
    s.d2.isolated = (command) => ({
      ...isolated(command),
      ...(command.action === "case" && { conclusion }),
    });
    const expected = conclusion === "success" ? 0 : 1;
    assert.equal(await s.execute(), expected);
    assert.deepEqual(s.log, [
      "reserve",
      "launch",
      "stop",
      "cleanup",
      "outcome",
    ]);
    assert.equal(s.row.reservedUsdMicros, hold);
    assert.equal(s.active.outcome.conclusion, conclusion);
    assert.equal(s.commits.length, 0);
    assert.equal(await s.finalize(), expected);
    assert.deepEqual(s.log.slice(5), [
      "stop",
      "cleanup",
      "terminal",
      "publication",
      "private",
      "commit",
    ]);
    assert.equal(s.holds.length, 0);
    assert.equal(s.commits.length, 1);
    const [saved] = s.commits;
    assert.equal(saved.outcome.conclusion, conclusion);
    assert.equal(saved.originalConclusion, job);
    assert.deepEqual(saved.record, s.f.evidence.record);
    assert.equal(saved.record.settledUsdMicros, 1000);
    assert.deepEqual(
      Buffer.from(saved.receiptBytes),
      s.f.evidence.receiptBytes,
    );
    assert.deepEqual(saved.pin, s.f.pin);
    assert.deepEqual(
      saved.control.preflight,
      structuredClone(s.f.control.preflight),
    );
    assert.notEqual(await s.finalize(), 0);
    assert.equal(s.commits.length, 1);
  });
}

test("the isolated message contains only measured pins, selection, plan digest and run identity", async () => {
  const s = await setup();
  assert.equal(await s.execute(), 0);
  const scope = s.f.control.request.provider.run.scope;
  const smoke = loadSmokePlan();
  assert.equal(smoke.length, 10);
  assert.ok(smoke[0].checks.includes("non_mutating_tool_loop"));
  assert.ok(smoke[2].checks.includes("same_booking_receipt_as_step_2"));
  assert.deepEqual(s.tickets, [
    {
      runId: 31,
      jobId: 310,
      attempt: 1,
      candidateSha: scope.candidateSha,
      smokePlanSha256: manifestSha256(smoke),
      cases: ["VA-R03"],
      pins: Object.fromEntries(
        PINNED_FIELDS.map((name) => [name, scope[name]]),
      ),
    },
  ]);
  assert.doesNotMatch(
    JSON.stringify(s.tickets),
    /private|approval|budget|pricing|authorization|token/iu,
  );
  s.tickets[0].pins.audioProfile.codec = "other";
  s.tickets[0].cases.pop();
  s.f.control.preflight.approval.history.length = 0;
  assert.equal(await s.finalize(), 0);
});

for (const [label, change] of [
  [
    "public preflight JSON",
    (s) => {
      s.d2.preflight = () => ({ ok: true, json: "{}" });
    },
  ],
  [
    "unprotected ref",
    (s) => {
      s.d2.env.GITHUB_REF_PROTECTED = "false";
    },
  ],
  [
    "rerun",
    (s) => {
      s.d2.env.GITHUB_RUN_ATTEMPT = "2";
    },
  ],
  [
    "wrong controller",
    (s) => {
      s.d2.env.GITHUB_SHA = "12".repeat(20);
    },
  ],
  [
    "wrong checkout",
    (s) => {
      s.d2.env.CHECKOUT_SHA = "12".repeat(20);
    },
  ],
  [
    "wrong run",
    (s) => {
      s.d2.env.GITHUB_RUN_ID = "123";
    },
  ],
  [
    "missing approval",
    (s) => {
      s.f.control.preflight.approval.history = [];
    },
  ],
  [
    "substituted environment",
    (s) => {
      s.f.control.preflight.environment.settings.id++;
    },
  ],
  [
    "plan drift",
    (s) => {
      s.f.control.request.provider.run.scope.fixtureSha256 = "f".repeat(64);
    },
  ],
  [
    "no reservation",
    (s) => {
      s.d2.reserveOnce = denied;
    },
  ],
  [
    "lower reservation",
    (s) => {
      s.f.control.budgetReservation = artifactRef("a".repeat(64));
    },
  ],
  [
    "expired authority",
    (s) => {
      s.d2.clock = () => s.f.control.request.provider.run.validUntil;
    },
  ],
  [
    "prior run without its independent pin",
    (s) => {
      const { spend } = s.f.control.preflight;
      const prior = {
        version: 1,
        taskId: "VOICE-E2E-CI-001",
        runId: 30,
        attempt: 1,
        candidateSha: s.f.control.candidateSha,
        reservedUsdMicros: hold,
      };
      spend.records.push(prior);
      spend.runs.push({
        runId: 30,
        attempt: 1,
        recordSha256: manifestSha256(prior),
      });
    },
  ],
]) {
  test(`${label} cannot start an executor`, async () => {
    const s = await setup();
    change(s);
    assert.notEqual(await s.execute(), 0);
    assert.equal(s.tickets.length, 0);
    assert.equal(s.commits.length, 0);
  });
}

test("two concurrent dispatches cannot spend the same reservation", async () => {
  const s = await setup();
  assert.deepEqual(
    (await Promise.all([s.execute(), s.execute()])).sort(),
    [0, 2],
  );
  assert.equal(s.tickets.length, 1);
  assert.equal(await s.finalize(), 0);
  assert.equal(await s.execute(), 2);
  assert.equal(s.tickets.length, 1);
});

for (const [label, change, expected = hold] of [
  [
    "wrong run",
    (s) => {
      s.f.evidence.run.id++;
    },
  ],
  [
    "wrong attempt",
    (s) => {
      s.f.evidence.job.run_attempt++;
    },
  ],
  [
    "wrong job id",
    (s) => {
      s.f.evidence.job.id++;
    },
  ],
  [
    "wrong controller SHA",
    (s) => {
      s.f.evidence.job.head_sha = "fa".repeat(20);
    },
  ],
  [
    "wrong worker SHA",
    (s) => {
      s.f.evidence.source.workerSha = "fa".repeat(20);
    },
  ],
  [
    "nonterminal job",
    (s) => {
      s.f.evidence.job.status = "in_progress";
    },
  ],
  [
    "missing second connection",
    (s) => {
      s.f.bill.cases[0].connections.pop();
      sealBill(s.f);
    },
  ],
  [
    "missing private bundle",
    (s) => {
      s.d2.material = denied;
    },
  ],
  [
    "missing settlement receipt",
    (s) => {
      s.f.evidence.receiptBytes = null;
    },
  ],
  [
    "substituted pin",
    (s) => {
      s.f.pin.recordSha256 = "0".repeat(64);
    },
  ],
  [
    "cross-run cleanup",
    (s) => {
      s.d2.cleanup = (key) => ({
        ...key,
        runId: 0,
        cleanupConclusion: "success",
      });
    },
  ],
  [
    "overrun despite missing pin and failed cleanup",
    (s) => {
      s.f.bill.billedUsdMicros = hold + 700;
      sealBill(s.f);
      s.d2.pin = denied;
      s.d2.cleanup = denied;
    },
    hold + 700,
  ],
]) {
  test(`${label} keeps the reservation and prevents another launch`, async () => {
    const s = await setup("failure");
    assert.equal(await s.execute(), 1);
    change(s);
    assert.equal(await s.finalize(), 1);
    assert.equal(s.holds.length, 1);
    assert.equal(s.holds[0].accountedUsdMicros, expected);
    assert.equal(s.holds[0].outcome.conclusion, "failure");
    assert.equal(s.commits.length, 0);
    assert.notEqual(await s.execute(), 0);
    assert.equal(s.tickets.length, 1);
  });
}

for (const method of ["get", "stopBilling", "cleanup", "commitOnce"]) {
  test(
    "recovery without " + method + " keeps a retryable full hold",
    async () => {
      const s = await setup("failure");
      assert.equal(await s.execute(), 1);
      const original = s.d2[method];
      s.d2[method] = denied;
      assert.equal(await s.finalize(), 1);
      assert.equal(s.active.outcome.conclusion, "failure");
      assert.equal(s.row.reservedUsdMicros, hold);
      assert.deepEqual(s.holds, []);
      assert.deepEqual(s.commits, []);
      assert.equal(await s.execute(), 2);
      s.d2[method] = original;
      assert.equal(await s.finalize(), 1);
      assert.equal(s.commits.length, 1);
      assert.equal(s.tickets.length, 1);
    },
  );
}

test("a missing original outcome prevents settlement on recovery", async () => {
  const s = await setup("cancelled");
  s.d2.isolated = denied;
  s.d2.saveOutcome = denied;
  s.d2.cleanup = denied;
  s.d2.stopBilling = denied;
  assert.notEqual(await s.execute(), 0);
  assert.equal(s.active.outcome, undefined);
  const recovery = await setup("cancelled");
  // The only surviving state is the protected store. No process memory,
  // executor callbacks or public preflight file in the recovering job.
  recovery.active = structuredClone(s.active);
  assert.equal(await recovery.finalize(), 1);
  assert.deepEqual(recovery.log, [
    "stop",
    "cleanup",
    "terminal",
    "publication",
    "private",
    "retain",
  ]);
  assert.equal(recovery.holds[0].originalConclusion, "cancelled");
  assert.equal(recovery.holds[0].accountedUsdMicros, hold);
});

test("first failure survives teardown errors and later recovery", async () => {
  const s = await setup("timed_out");
  const { stopBilling, cleanup } = s.d2;
  s.d2.stopBilling = denied;
  s.d2.cleanup = () => {
    s.log.push("attempted");
    denied();
  };
  assert.equal(await s.execute(), 1);
  assert.ok(s.log.includes("attempted"));
  assert.equal(s.active.outcome.conclusion, "timed_out");
  s.d2.stopBilling = stopBilling;
  s.d2.cleanup = cleanup;
  assert.equal(await s.finalize(), 1);
  assert.equal(s.holds[0].accountedUsdMicros, hold);
  assert.equal(s.holds[0].originalConclusion, "timed_out");
});

test("only selected cases follow the read-only gate and a failure stops the batch", async () => {
  const s = await setup("failure", { mixed: true });
  assert.equal(await s.execute(), 1);
  assert.deepEqual(
    s.commands.map(({ action, stage, caseId }) => [action, stage ?? caseId]),
    [
      ...["api_db", "asterisk", "worker", "provider"].flatMap((stage) => [
        ["acquire", stage],
        ["observe", stage],
      ]),
      ["readonly", undefined],
      ["case", "VA-R06"],
      ...["provider", "worker", "asterisk", "api_db"].map((stage) => [
        "release",
        stage,
      ]),
    ],
  );
  assert.equal(s.active.outcome.firstFailureStep, "VA-R06");
  assert.equal(await s.finalize(), 1);
  assert.equal(s.commits.length, 1);
});

for (const fault of ["drift", "readonly", "release", "lost_ack"]) {
  test(`harness ${fault} keeps the full hold even after external cleanup`, async () => {
    const s = await setup("failure");
    const { isolated } = s.d2;
    s.d2.isolated = (command) => {
      const answer = isolated(command);
      if (fault === "drift" && command.action === "observe")
        answer.resources.configSha256 = "0".repeat(64);
      if (fault === "readonly" && command.action === "readonly")
        answer.providerSessions++;
      if (
        fault === "release" &&
        command.action === "release" &&
        command.stage === "provider"
      )
        denied();
      if (fault === "lost_ack" && command.action === "case") denied();
      return answer;
    };
    assert.equal(await s.execute(), 1);
    if (["drift", "readonly"].includes(fault))
      assert.ok(!s.commands.some((c) => c.action === "case"));
    if (fault === "release") {
      assert.equal(s.active.outcome.firstFailureStep, "VA-R06");
      assert.equal(s.active.outcome.firstFailureReason, "failure");
      assert.equal(s.commands.filter((c) => c.action === "release").length, 4);
    }
    assert.equal(await s.finalize(), 1);
    assert.equal(s.commits.length, 0);
    assert.equal(s.holds[0].accountedUsdMicros, hold);
  });
}

test("controller cancellation breaks a stuck launch and still stops and cleans up", async () => {
  const s = await setup("cancelled");
  let aborted = 0;
  s.d2.isolated = (_, signal) => {
    signal.addEventListener("abort", () => aborted++);
    process.emit("SIGTERM", "SIGTERM");
    process.emit("SIGTERM", "SIGTERM");
    return new Promise(() => {});
  };
  const before = process.listenerCount("SIGTERM");
  assert.equal(await s.execute(), 1);
  assert.equal(process.listenerCount("SIGTERM"), before);
  assert.equal(aborted, 1);
  assert.equal(s.active.outcome.conclusion, "cancelled");
  assert.deepEqual(s.log, ["reserve", "stop", "cleanup", "outcome"]);
  assert.equal(await s.finalize(), 1);
  assert.equal(s.holds[0].accountedUsdMicros, hold);
});

test("a different execution plan cannot confirm a successful run", async () => {
  const s = await setup();
  const { isolated } = s.d2;
  s.d2.isolated = (command) =>
    isolated({
      ...command,
      plan: { ...command.plan, jobId: command.plan.jobId + 1 },
    });
  assert.equal(await s.execute(), 1);
  assert.equal(await s.finalize(), 1);
  assert.equal(s.holds[0].accountedUsdMicros, hold);
  assert.equal(s.commits.length, 0);
});

test("changing the private approval after reservation stops before launch", async () => {
  const s = await setup();
  const { reserveOnce } = s.d2;
  s.d2.reserveOnce = (...args) => {
    const claim = reserveOnce(...args);
    s.active.control.preflight.approval.history = [];
    return claim;
  };
  assert.equal(await s.execute(), 1);
  assert.equal(s.tickets.length, 0);
  assert.equal(await s.finalize(), 1);
  assert.equal(s.holds[0].accountedUsdMicros, hold);
});

test("expiry during the reservation stops before launch without updating the original clock", async () => {
  const s = await setup();
  const { now } = s.f.control.preflight.hosted.provider;
  s.d2.clock = () =>
    s.active ? s.f.control.request.provider.run.validUntil : now;
  assert.equal(await s.execute(), 1);
  assert.equal(s.tickets.length, 0);
  assert.equal(s.active.control.preflight.hosted.provider.now, now);
  assert.equal(await s.finalize(), 1);
  assert.equal(s.holds[0].accountedUsdMicros, hold);
});

test("failed cleanup never turns an executor success into a verified settlement", async () => {
  const s = await setup();
  const { cleanup } = s.d2;
  s.d2.cleanup = denied;
  assert.equal(await s.execute(), 1);
  assert.equal(s.active.outcome.conclusion, "success");
  s.d2.cleanup = cleanup;
  assert.equal(await s.finalize(), 1);
  assert.equal(s.holds[0].accountedUsdMicros, hold);
});

// Reuse the protected reader's synthetic PBX build for a grant that can pass
// both the real transport checks and the settlement verifier in separate CLIs.
const readerURL = new URL("../ci/d2-control.test.mjs", import.meta.url);
const reader = await readFile(readerURL, "utf8");
const pbxBuilder = (
  reader.split("// Let Node")[0] +
  reader.slice(
    reader.indexOf("const now ="),
    reader.indexOf("function proposal("),
  ) +
  "export {pbxManifest, PINS};"
)
  .replaceAll("import.meta.url", JSON.stringify(readerURL.href))
  .replace(
    /from "(\.{1,2}\/[^"\n]+)"/gu,
    (_, path) => `from "${new URL(path, readerURL).href}"`,
  );
const { pbxManifest, PINS } = await import(
  "data:text/javascript;base64," + Buffer.from(pbxBuilder).toString("base64")
);

async function privateSources(conclusion) {
  const s = await setup(conclusion);
  const { control, evidence, bill, pin } = s.f;
  const { runId, attempt, candidateSha, controllerSha } = control;
  const run = { runId, attempt };
  const { scope, cases } = control.request.provider.run;
  scope.pbxModuleManifest = stage(manifestBytes(pbxManifest()));
  Object.assign(control, grant(run, candidateSha, scope, cases));
  const { request, preflight } = control;
  const { hosted, environment, approval, capabilities } = preflight;
  const { executionAuthorization } = hosted.provider;
  const {
    runNamespaceHash,
    costCeilingUsdMicros,
    provider,
    model,
    region,
    protocol,
  } = scope;
  const { projectIdHash, runnerIdHash, runtimePrincipalHash } =
    request.provider.run;
  const { history, ...authority } = approval;
  Object.assign(evidence.source.bundle.run.scope, {
    pbxModuleManifest: scope.pbxModuleManifest,
    executionAuthorization,
  });
  bill.authorizationSha256 = control.authorizationSha256;
  await publish(s.f);
  const resources = Object.fromEntries(PINNED_FIELDS.map((k) => [k, scope[k]]));
  const deployment = {
    run,
    resources,
    projectIdHash,
    runnerIdHash,
    runtimePrincipalHash,
    capabilities,
    build: {
      runNamespaceHash,
      sourceCommit: PINS.sourceCommit,
      asteriskVersion: PINS.asteriskVersion,
      pjprojectVersion: PINS.pjprojectVersion,
      srtpVersion: PINS.srtpVersion,
      requiredTimingModule: PINS.requiredTimingModule,
      preflightExitCode: 0,
    },
  };
  const refs = (map) =>
    [...map.keys()].map((uri) => artifactRef(uri.slice(-64)));
  const objects = {
    "plan/runs/31/1/plan.json": {
      run,
      candidateSha,
      controllerSha,
      provider: request.provider,
    },
    "grant/runs/31/1/grant.json": {
      run,
      candidateSha,
      runNamespaceHash,
      costCeilingUsdMicros,
      approverVerified: true,
      revoked: false,
      executionAuthorization,
      approval: authority,
    },
    "rates/runs/31/1/rates.json": {
      provider,
      model,
      region,
      protocol,
      pricing: hosted.pricing,
    },
    "deployment/runs/31/1/deployment.json": deployment,
    "artifacts/runs/31/1/artifacts.json": {
      totalCount: hosted.artifacts.size,
      rows: refs(hosted.artifacts),
    },
    "records/records.json": { totalCount: 0, rows: [] },
    "pins/pins.json": { totalCount: 0, rows: [] },
    "publication/runs/31/1/310/publication.json": control.uploadControl,
    "archive/runs/31/1/310/archive.json": {
      source: evidence.source,
      upload: evidence.upload,
      references: refs(evidence.artifacts),
    },
    "billing/runs/31/1/310/billing.json": control.costReceipt,
    "records/runs/31/1/310/records.json": evidence.record,
    "pins/runs/31/1/310/pins.json": pin,
    ["receipts/sha256/" + evidence.record.settlementReceipt.sha256]:
      evidence.receiptBytes,
    ["billing/sha256/" + control.costReceipt.sha256]: evidence.costBytes,
    "journal/d2-journal.json": { pending: null, settlements: [] },
  };
  for (const [role, map] of [
    ["artifacts", hosted.artifacts],
    ["archive", evidence.artifacts],
  ])
    for (const [uri, bytes] of map)
      objects[role + "/sha256/" + uri.slice(-64)] = bytes;
  const env = {
    ...s.d2.env,
    D2_EXECUTE: "true",
    D2_BROKER_HOST: "private-runner.us-central1.run.app",
    D2_LAUNCH_TOKEN: "private-launch",
    D2_STOP_TOKEN: "private-stop",
  };
  for (const key of Object.keys(objects)) {
    const role = key.split("/")[0];
    env["D2_" + role.toUpperCase() + "_BUCKET"] = "private-" + role;
    env["D2_" + role.toUpperCase() + "_TOKEN"] = "private-" + role;
  }
  let generation = 1;
  const events = [];
  const journal = () => objects["journal/d2-journal.json"];
  function respond({ url, method, body, headers, pid }, phase, child) {
    const auth = headers.Authorization;
    const path = new URL(url);
    if (path.hostname === "api.github.com") {
      assert.equal(method, "GET");
      assert.equal(auth, "Bearer private-controller");
      const root = "/repos/ajoe734/drts-fleet-platform/";
      assert.ok(path.pathname.startsWith(root));
      const key = path.pathname.slice(root.length) + path.search;
      const job =
        phase === "finalize"
          ? evidence.job
          : { ...evidence.job, status: "in_progress", conclusion: null };
      const jobs = [
        job,
        { ...job, id: 311, name: "D2 cleanup and settlement" },
      ];
      const api = {
        "actions/runs/31": {
          ...evidence.run,
          run_attempt: Number(env.GITHUB_RUN_ATTEMPT),
          status: "in_progress",
        },
        "actions/runs/31/attempts/1": { ...evidence.run, status: "completed" },
        "actions/runs/31/approvals": history,
        "environments/voice-audio-d2": environment.settings,
        "environments/voice-audio-d2/deployment-branch-policies": {
          total_count: 1,
          branch_policies: [{ name: "main", type: "branch" }],
        },
        "actions/workflows/voice-audio-e2e.yml/runs?per_page=100&page=1": {
          total_count: 1,
          workflow_runs: [evidence.run],
        },
        "actions/runs/31/attempts/1/jobs?per_page=100&page=1": {
          total_count: jobs.length,
          jobs,
        },
      };
      s.history?.(api);
      assert.ok(api[key], key);
      return api[key];
    }
    if (path.hostname === env.D2_BROKER_HOST) {
      assert.equal(method, "POST");
      assert.equal(path.pathname, "/v1/d2");
      const command = JSON.parse(body);
      const { action, key, plan } = command;
      events.push(action);
      if (["stop", "cleanup"].includes(action)) {
        assert.equal(auth, "Bearer private-stop");
        return { ...key, billingStopped: true, cleanupConclusion: "success" };
      }
      assert.equal(phase, "execute");
      assert.equal(auth, "Bearer private-launch");
      assert.doesNotMatch(
        body.toString(),
        /private|approval|budget|pricing|token|receipt|authorization|controllerSha/iu,
      );
      assert.deepEqual(plan.cases, cases);
      assert.deepEqual(plan.pins, resources);
      assert.equal(journal().pending.row.reservedUsdMicros, hold);
      if (action === "case" && s.signal) {
        s.entryIsNode = pid === child.pid;
        // Only signal the step entry PID. If a shell still owns that PID,
        // let the call finish normally so the regression leaves no orphan.
        if (s.entryIsNode) {
          child.kill(s.signal);
          return;
        }
      }
      if (action === "case" && s.kill) {
        child.kill("SIGKILL");
        return;
      }
      return s.d2.isolated(command);
    }
    assert.equal(path.hostname, "storage.googleapis.com");
    if (method === "POST") {
      assert.equal(auth, "Bearer private-journal");
      assert.equal(path.pathname, "/upload/storage/v1/b/private-journal/o");
      assert.equal(
        path.search,
        "?uploadType=multipart&ifGenerationMatch=" + generation,
      );
      const parts = body.split("\r\n\r\n");
      const state = JSON.parse(parts[2].split("\r\n")[0]);
      if (s.conflict) return null;
      generation++;
      objects["journal/d2-journal.json"] = state;
      if (s.revoke) objects["grant/runs/31/1/grant.json"].revoked = true;
      return {};
    }
    assert.equal(method, "GET");
    const [, role, encoded] =
      /^\/storage\/v1\/b\/private-([a-z]+)\/o\/(.+)$/u.exec(path.pathname);
    assert.equal(auth, "Bearer private-" + role);
    const key = role + "/" + decodeURIComponent(encoded);
    assert.ok(Object.hasOwn(objects, key), key);
    if (s.late === key && ++s.readCount <= s.misses) return null;
    return objects[key];
  }
  async function cli(phase) {
    s.summary = undefined;
    const dir = await mkdtemp(join(tmpdir(), "d2-"));
    const errors = [];
    try {
      // Replace only HTTPS and wall time. The controller reads real byte maps,
      // validates GitHub, writes the journal, and reopens it in another process.
      const intercept = `
        Date.now=()=>Date.parse("${hosted.provider.now}");
        let seq=0;
        const pending=new Map();
        process.on("message",({id,bytes,generation,status})=>{
          const {resolve,reject}=pending.get(id);
          pending.delete(id);
          if(status==="disconnect")return reject(new Error("connection closed"));
          if(status==="timeout")return reject(new DOMException("timeout","TimeoutError"));
          resolve(new Response(bytes,status?{status}:{status:bytes?200:404,headers:{
          "cache-control":"private, no-store","x-goog-generation":String(generation),date:new Date(Date.now()).toUTCString()
        }}));
        });
        globalThis.fetch=(url,{method,body,headers,redirect,signal,cache})=>{
          if(!url.startsWith("https://") || redirect!=="error" || !signal || cache!=="no-store")throw Error("transport");
          const id=++seq;
          process.send({id,url,method,body,headers,pid:process.pid});
          return new Promise((resolve,reject)=>pending.set(id,{resolve,reject}));
        };
      `;
      const childEnv = { ...env, RUNNER_TEMP: dir };
      if (phase === "finalize") delete childEnv.D2_LAUNCH_TOKEN;
      const preload =
        "--import=data:text/javascript," + encodeURIComponent(intercept);
      const shell = phase === "execute" && s.signal;
      let script;
      if (shell) {
        const root = new URL("../../../../", import.meta.url);
        const workflow = await readFile(
          new URL(".github/workflows/voice-audio-e2e.yml", root),
          "utf8",
        );
        script = workflow
          .split("      - name: Verify this run's approvals")[1]
          .split("        run: |\n")[1]
          .split("      - uses:")[0];
        await symlink(fileURLToPath(root), join(dir, "controller"));
        childEnv.PATH = process.env.PATH;
        childEnv.NODE_OPTIONS = preload;
      }
      const child = spawn(
        shell ? "bash" : process.execPath,
        shell
          ? ["-e", "-c", script]
          : [
              "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
              preload,
              fileURLToPath(new URL("../run.mjs", import.meta.url)),
              "--d2-" + phase,
            ],
        {
          cwd: dir,
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe", "ipc"],
          serialization: "advanced",
          timeout: 15000,
          killSignal: "SIGKILL",
        },
      );
      let out = "",
        err = "";
      child.stdout.on("data", (chunk) => {
        out += chunk;
      });
      child.stderr.on("data", (chunk) => {
        err += chunk;
      });
      child.on("message", (request) => {
        try {
          const status = s.httpFault?.(request, phase);
          if (status) {
            child.send({ id: request.id, status });
            return;
          }
          const value = respond(request, phase, child);
          if (value === undefined) return;
          if (s.loseResponse?.(request, phase)) {
            child.send({ id: request.id, status: "disconnect" });
            return;
          }
          const bytes =
            value === null || value instanceof Uint8Array
              ? value
              : manifestBytes(value);
          child.send({ id: request.id, bytes, generation });
        } catch (error) {
          errors.push(error);
          child.kill("SIGKILL");
        }
      });
      const [code, signal] = await once(child, "close");
      if (errors.length) throw errors[0];
      assert.equal(out, "");
      assert.doesNotMatch(err, /private|Bearer|voice-evidence/iu);
      const files = (await readdir(dir)).filter(
        (name) => name !== "controller",
      );
      if (files.length) {
        assert.notEqual(phase, "finalize");
        assert.deepEqual(files, ["d2-preflight.json"]);
        const summary = JSON.parse(await readFile(join(dir, files[0]), "utf8"));
        s.summary = summary;
        assert.equal(summary.liveAuthorized, false);
        assert.equal(summary.livePasses, 0);
        assert.doesNotMatch(
          JSON.stringify(summary),
          /private|history|receipt|token/iu,
        );
      }
      return signal ?? code;
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  }
  return Object.assign(s, { cli, objects, env, journal, events, readCount: 0 });
}

// Reproduce actual manual history through both ledger reads. A bare row is
// still part of the cumulative spend even when the private journal is empty.
function priorDispatch(s, conclusion, steps, settled, runId = 30) {
  const record = {
    version: 1,
    taskId: "VOICE-E2E-CI-001",
    runId,
    attempt: 1,
    candidateSha: s.f.control.candidateSha,
    reservedUsdMicros: hold,
  };
  let receiptBytes;
  if (settled !== undefined) {
    record.settledUsdMicros = settled;
    receiptBytes = manifestBytes(record);
    record.settlementReceipt = artifactRef(manifestSha256(record));
    s.objects["receipts/sha256/" + record.settlementReceipt.sha256] =
      receiptBytes;
  }
  const pin = {
    runId,
    attempt: 1,
    jobId: runId * 10,
    recordSha256: manifestSha256(record),
  };
  for (const [role, row] of [
    ["records", record],
    ["pins", pin],
  ]) {
    const index = s.objects[role + "/" + role + ".json"];
    index.totalCount++;
    index.rows.push(row);
  }
  const previous = s.history;
  s.history = (api) => {
    previous?.(api);
    const { run, job } = s.f.evidence;
    const runs =
      api["actions/workflows/voice-audio-e2e.yml/runs?per_page=100&page=1"];
    runs.total_count++;
    runs.workflow_runs.push({
      ...run,
      id: runId,
      status: "completed",
      conclusion,
    });
    api["actions/runs/" + runId + "/attempts/1/jobs?per_page=100&page=1"] = {
      total_count: 1,
      jobs: [{ ...job, id: pin.jobId, run_id: runId, conclusion, steps }],
    };
  };
  return structuredClone({
    record,
    pin,
    receiptBytes: receiptBytes?.toString("base64"),
  });
}

for (const [name, step] of [
  ["preflight only", 8],
  ["refused at preflight", 6],
  ["no steps", 0],
]) {
  test(
    "journal proves no launch after " +
      name +
      " without discounting the full history row",
    async () => {
      const s = await privateSources("success");
      const steps = step
        ? stopped().map((item, i) => ({
            ...item,
            conclusion:
              i < step ? "success" : i === step ? "failure" : "skipped",
          }))
        : [];
      priorDispatch(s, step === 8 ? "success" : "failure", steps);
      assert.equal(await s.cli("preflight"), 0);
      assert.equal(await s.cli("execute"), 0);
      const { records } = s.journal().pending.control.preflight.spend;
      assert.equal(records[0].reservedUsdMicros, hold);
      assert.equal(records[0].settledUsdMicros, undefined);
      assert.equal(await s.cli("finalize"), 0);
    },
  );
}

test("the cumulative cap still counts every preflight-only row", async () => {
  const s = await privateSources("success");
  for (let id = 25; id < 30; id++)
    priorDispatch(s, "failure", [], undefined, id);
  assert.equal(await s.cli("execute"), 2);
  assert.deepEqual(s.events, []);
});

for (const fault of [
  "pending",
  "missing journal",
  "unpublished",
  "extra settlement",
  "pin",
  "receipt",
  "consistent",
  "guard zero",
  "unproven zero",
]) {
  test("historical ledger and private journal check " + fault, async () => {
    const s = await privateSources("success");
    const zero = fault.endsWith("zero");
    const saved = priorDispatch(
      s,
      "failure",
      fault === "guard zero" ? stopped() : [],
      zero
        ? 0
        : ["pending", "missing journal"].includes(fault)
          ? undefined
          : 1000,
    );
    if (fault === "pending") s.journal().pending = { row: saved.record };
    if (fault === "missing journal")
      s.objects["journal/d2-journal.json"] = null;
    if (["unpublished", "pin", "receipt", "consistent"].includes(fault)) {
      s.journal().settlements.push(saved);
      if (fault === "unpublished") {
        s.objects["records/records.json"].rows = [];
        s.objects["records/records.json"].totalCount = 0;
        s.objects["pins/pins.json"] = { totalCount: 0, rows: [] };
        s.history = undefined;
      }
      if (fault === "pin") saved.pin.jobId++;
      if (fault === "receipt") saved.receiptBytes = "AA==";
    }
    const allowed = ["consistent", "guard zero"].includes(fault);
    assert.equal(await s.cli("execute"), allowed ? 0 : 2);
    assert.equal(s.events.includes("case"), allowed);
  });
}

test("protected CLI keeps its snapshot private across the original job and recovery and commits exactly once", async () => {
  const s = await privateSources("success");
  assert.equal(await s.cli("preflight"), 0);
  assert.equal(s.journal().pending, null);
  assert.deepEqual(s.events, []);
  assert.equal(await s.cli("execute"), 0);
  const { control, outcome } = s.journal().pending;
  assert.equal(
    control.preflight.approval.history[0].comment,
    "private-comment",
  );
  assert.deepEqual(control.budgetReservation, s.f.control.budgetReservation);
  assert.deepEqual(s.events.slice(-8), [
    "readonly",
    "case",
    "release",
    "release",
    "release",
    "release",
    "stop",
    "cleanup",
  ]);
  assert.equal(await s.cli("finalize"), 0);
  assert.deepEqual(s.journal(), {
    pending: null,
    settlements: [
      {
        outcome,
        originalConclusion: "success",
        record: s.f.evidence.record,
        receiptBytes: s.f.evidence.receiptBytes.toString("base64"),
        pin: s.f.pin,
      },
    ],
  });
  assert.equal(await s.cli("execute"), 2);
  assert.equal(s.events.filter((action) => action === "case").length, 1);
});

for (const [verdict, job, allowed] of [
  ["timed_out", "failure", true],
  ["cancelled", "failure", true],
  ["failure", "success", false],
  ["success", "failure", false],
  ["cancelled", "timed_out", false],
  ["failure", "cancelled", false],
]) {
  test("CLI retains " + verdict + " against GitHub " + job, async () => {
    const s = await privateSources(job);
    const { isolated } = s.d2;
    s.d2.isolated = (command) => ({
      ...isolated(command),
      ...(command.action === "case" && { conclusion: verdict }),
    });
    assert.equal(await s.cli("execute"), verdict === "success" ? 0 : 1);
    assert.equal(await s.cli("finalize"), 1);
    const { pending, settlements } = s.journal();
    assert.equal(settlements.length, allowed ? 1 : 0);
    const saved = allowed ? settlements[0] : pending.anomaly;
    assert.equal(saved.outcome.conclusion, verdict);
    assert.equal(saved.originalConclusion, job);
    if (!allowed) assert.equal(saved.accountedUsdMicros, hold);
  });
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  test(
    "workflow step entry receives " +
      signal +
      " and records cancellation after stop and cleanup",
    async () => {
      const s = await privateSources("cancelled");
      s.signal = signal;
      const code = await s.cli("execute");
      assert.equal(s.entryIsNode, true);
      assert.equal(code, 1);
      assert.deepEqual(s.events.slice(-2), ["stop", "cleanup"]);
      const { outcome } = s.journal().pending;
      assert.equal(outcome.conclusion, "cancelled");
      assert.equal(outcome.firstFailureReason, signal);
      assert.equal(outcome.confirmed, false);
      assert.equal(await s.cli("finalize"), 1);
      assert.equal(s.journal().pending.anomaly.accountedUsdMicros, hold);
    },
  );
}

test("rerunning recovery can only close the original run and cannot acquire a second reservation", async () => {
  const s = await privateSources("success");
  assert.equal(await s.cli("execute"), 0);
  s.env.GITHUB_RUN_ATTEMPT = "2";
  assert.equal(await s.cli("execute"), 2);
  assert.equal(await s.cli("preflight"), 2);
  assert.equal(await s.cli("finalize"), 0);
  s.env.GITHUB_RUN_ATTEMPT = "3";
  assert.notEqual(await s.cli("finalize"), 0);
  assert.equal(s.journal().settlements.length, 1);
  assert.equal(s.journal().settlements[0].record.attempt, 1);
  assert.equal(s.events.filter((a) => a === "case").length, 1);
});
for (const fault of [
  "current attempt",
  "original attempt",
  "approval",
  "controller",
]) {
  test("recovery rechecks " + fault + " before settlement", async () => {
    const s = await privateSources("success");
    assert.equal(await s.cli("execute"), 0);
    s.env.GITHUB_RUN_ATTEMPT = "2";
    s.history = (api) => {
      if (fault === "current attempt") api["actions/runs/31"].run_attempt = 1;
      if (fault === "original attempt")
        api["actions/runs/31/attempts/1"].run_attempt = 2;
      if (fault === "approval") api["actions/runs/31/approvals"] = [];
      if (fault === "controller")
        api["actions/runs/31/attempts/1"].head_sha = "ef".repeat(20);
    };
    assert.notEqual(await s.cli("finalize"), 0);
    assert.deepEqual(s.events.slice(-2), ["stop", "cleanup"]);
    assert.equal(s.journal().pending.row.reservedUsdMicros, hold);
    assert.equal(s.journal().settlements.length, 0);
  });
}

test("SIGKILL during an isolated case leaves only the private lock for the next controller", async () => {
  const s = await privateSources("cancelled");
  s.kill = true;
  assert.equal(await s.cli("execute"), "SIGKILL");
  assert.equal(s.events.at(-1), "case");
  assert.equal(s.journal().pending.outcome, undefined);
  assert.equal(await s.cli("finalize"), 1);
  assert.deepEqual(s.events.slice(-2), ["stop", "cleanup"]);
  const { anomaly, row } = s.journal().pending;
  assert.equal(row.reservedUsdMicros, hold);
  assert.equal(anomaly.accountedUsdMicros, hold);
  assert.equal(anomaly.originalConclusion, "cancelled");
  assert.equal(await s.cli("execute"), 2);
  assert.equal(s.events.filter((action) => action === "case").length, 1);
});

test("a failed conditional write or revoked grant never admits an isolated runner", async () => {
  const s = await privateSources("failure");
  s.conflict = true;
  assert.equal(await s.cli("execute"), 2);
  assert.equal(s.journal().pending, null);
  s.conflict = false;
  s.revoke = true;
  assert.equal(await s.cli("execute"), 1);
  assert.deepEqual(s.events, ["stop", "cleanup"]);
  assert.equal(s.journal().pending.row.reservedUsdMicros, hold);
});

for (const role of [
  "publication",
  "archive",
  "billing",
  "records",
  "pins",
  "receipts",
  "archive object",
]) {
  test("a late " + role + " object is retried and settles once", async () => {
    const s = await privateSources("success");
    assert.equal(await s.cli("execute"), 0);
    const prefix =
      role === "archive object"
        ? "archive/sha256/"
        : role === "receipts"
          ? "receipts/sha256/"
          : role + "/runs/";
    s.late = Object.keys(s.objects).find((key) => key.startsWith(prefix));
    s.misses = 1;
    assert.equal(await s.cli("finalize"), 0);
    assert.equal(s.readCount, 2);
    assert.equal(s.journal().pending, null);
    assert.equal(s.journal().settlements.length, 1);
    assert.equal(s.events.filter((a) => a === "case").length, 1);
  });
}

test("missing evidence exhausts bounded reads, blocks spending and can be rechecked only against attempt one", async () => {
  const s = await privateSources("success");
  assert.equal(await s.cli("execute"), 0);
  s.late = "billing/runs/31/1/310/billing.json";
  s.misses = Infinity;
  assert.equal(await s.cli("finalize"), 1);
  assert.equal(s.readCount, 3);
  const { row, waiting, anomaly } = s.journal().pending;
  assert.equal(row.reservedUsdMicros, hold);
  assert.equal(waiting.accountedUsdMicros, hold);
  assert.equal(anomaly, undefined);
  assert.equal(await s.cli("execute"), 2);
  s.env.GITHUB_RUN_ATTEMPT = "2";
  s.misses = 0;
  assert.equal(await s.cli("finalize"), 0);
  assert.equal(s.journal().pending, null);
  assert.equal(s.journal().settlements.length, 1);
  assert.equal(s.journal().settlements[0].record.attempt, 1);
  assert.equal(s.events.filter((a) => a === "case").length, 1);
});

test("the provisional bill needs a matching reissue bound to the independent publication", async () => {
  const s = await privateSources("success");
  assert.equal(await s.cli("execute"), 0);
  const path = "billing/runs/31/1/310/billing.json";
  const original = s.objects[path];
  s.f.bill.runSha256 = null;
  sealBill(s.f);
  s.objects[path] = s.f.control.costReceipt;
  s.objects["billing/sha256/" + s.f.control.costReceipt.sha256] =
    s.f.evidence.costBytes;
  assert.equal(await s.cli("finalize"), 1);
  assert.equal(s.journal().pending.waiting.accountedUsdMicros, hold);
  s.objects[path] = original;
  s.env.GITHUB_RUN_ATTEMPT = "2";
  assert.equal(await s.cli("finalize"), 0);
  assert.equal(s.journal().settlements.length, 1);
});

for (const fault of [
  "wrong pin",
  "swapped while waiting",
  "malformed publication",
]) {
  test(
    "a contradiction stays locked after a complete recheck: " + fault,
    async () => {
      const s = await privateSources("success");
      assert.equal(await s.cli("execute"), 0);
      const pin = s.objects["pins/runs/31/1/310/pins.json"];
      const pubKey = "publication/runs/31/1/310/publication.json";
      const publication = s.objects[pubKey];
      if (fault === "malformed publication")
        s.objects[pubKey] = Buffer.from("{");
      else pin.jobId++;
      if (fault !== "wrong pin") delete s.env.D2_BILLING_TOKEN;
      assert.equal(await s.cli("finalize"), 1);
      if (fault !== "swapped while waiting")
        assert.equal(s.journal().pending.anomaly.accountedUsdMicros, hold);
      if (fault !== "malformed publication") pin.jobId--;
      s.objects[pubKey] = publication;
      s.env.D2_BILLING_TOKEN = "private-billing";
      s.env.GITHUB_RUN_ATTEMPT = "2";
      assert.equal(await s.cli("finalize"), 1);
      assert.equal(s.journal().pending.anomaly.accountedUsdMicros, hold);
      assert.equal(s.journal().settlements.length, 0);
    },
  );
}

test("a missing pin and excess bill stay locked, including after another finalize", async () => {
  const s = await privateSources("failure");
  assert.equal(await s.cli("execute"), 1);
  const { bill, control, evidence } = s.f;
  const original = control.costReceipt;
  bill.billedUsdMicros = hold + 200;
  sealBill(s.f);
  s.objects["billing/runs/31/1/310/billing.json"] = control.costReceipt;
  s.objects["billing/sha256/" + control.costReceipt.sha256] =
    evidence.costBytes;
  delete s.env.D2_PINS_TOKEN;
  assert.equal(await s.cli("finalize"), 1);
  const { anomaly } = s.journal().pending;
  assert.equal(anomaly.reason, "budget_exceeded");
  assert.equal(anomaly.accountedUsdMicros, hold + 200);
  assert.equal(anomaly.costBytes, evidence.costBytes.toString("base64"));
  s.env.D2_PINS_TOKEN = "private-pins";
  delete s.env.D2_BILLING_TOKEN;
  assert.equal(await s.cli("finalize"), 1);
  assert.deepEqual(s.journal().pending.anomaly, anomaly);
  assert.equal(await s.cli("execute"), 2);
  s.env.D2_BILLING_TOKEN = "private-billing";
  s.objects["billing/runs/31/1/310/billing.json"] = original;
  s.env.GITHUB_RUN_ATTEMPT = "2";
  assert.equal(await s.cli("finalize"), 1);
  assert.deepEqual(s.journal().pending.anomaly, anomaly);
  assert.equal(s.journal().settlements.length, 0);
  assert.equal(s.events.filter((a) => a === "case").length, 1);
});

test("a case the controller did not confirm cannot be charged against a different case acknowledgement", async () => {
  const s = await setup("cancelled", { mixed: true });
  assert.equal(await s.execute(), 1);
  s.active.outcome.executedCases = ["VA-R03"];
  assert.equal(await s.finalize(), 1);
  assert.equal(s.commits.length, 0);
  assert.equal(s.holds[0].accountedUsdMicros, hold);
});

test("recovery still stops and cleans the original job if the private snapshot cannot be decoded", async () => {
  const s = await setup("cancelled");
  assert.equal(await s.execute(), 1);
  s.d2.pending = denied;
  assert.notEqual(await s.finalize(), 0);
  assert.deepEqual(s.log.slice(-3), ["terminal", "stop", "cleanup"]);
  assert.equal(s.commits.length, 0);
});

// Inject faults only at the HTTPS boundary. Every CLI reopens the real
// journal adapter in a new process, including after a lost POST response.
const journalPost = ({ url }) => url.includes("/upload/");
const journalGet = ({ url }) => url.includes("/o/d2-journal.json");
const actionIs =
  (action) =>
  ({ url, body }) =>
    url.endsWith("/v1/d2") && JSON.parse(body).action === action;
const approvals = ({ url }) => url.endsWith("/approvals");

function settledOnce(s) {
  assert.equal(s.journal().pending, null);
  assert.equal(s.journal().settlements.length, 1);
  assert.equal(s.journal().settlements[0].record.settledUsdMicros, 1000);
  assert.equal(s.events.filter((a) => a === "case").length, 1);
}

function stillPending(s) {
  const { pending, settlements } = s.journal();
  assert.equal(pending.row.reservedUsdMicros, hold);
  assert.equal(pending.anomaly, undefined);
  assert.equal(settlements.length, 0);
}

describe("protected transport retries", { concurrency: 3 }, () => {
  for (const [phase, name, match, status = 503] of [
    ["execute", "approval", approvals],
    ["execute", "grant", ({ url }) => url.includes("grant.json")],
    ["execute", "reservation readback", journalGet],
    ["execute", "stop", actionIs("stop")],
    ["execute", "cleanup", actionIs("cleanup")],
    ["execute", "outcome", journalPost],
    ["finalize", "run", ({ url }) => url.endsWith("/actions/runs/31")],
    ["finalize", "jobs", ({ url }) => url.includes("/jobs?"), 429],
    ["finalize", "approval", approvals],
    ["finalize", "stop", actionIs("stop")],
    ["finalize", "cleanup", actionIs("cleanup")],
    ["finalize", "commit", journalPost],
    ["finalize", "commit", journalPost, 412],
    ["finalize", "journal", journalGet, "timeout"],
    [
      "finalize",
      "receipt",
      ({ url }) => url.includes("private-receipts/"),
      403,
    ],
    [
      "finalize",
      "bill",
      ({ url }) => url.includes("billing.json"),
      "disconnect",
    ],
  ]) {
    test(phase + " survives one " + name + " " + status, async () => {
      const s = await privateSources("success");
      let hits = 0;
      let needsRead = false;
      s.httpFault = (request, current) => {
        if (current !== phase || !s.journal().pending) return;
        if (journalGet(request)) needsRead = false;
        if (!match(request)) return;
        assert.equal(needsRead, false);
        if (++hits === 1) {
          needsRead = journalPost(request);
          return status;
        }
      };
      assert.equal(await s.cli("execute"), 0);
      assert.equal(await s.cli("finalize"), 0);
      assert.ok(hits >= 2);
      settledOnce(s);
    });
  }

  for (const phase of ["execute", "finalize"]) {
    test(
      phase + " reads back an applied journal POST instead of repeating it",
      async () => {
        const s = await privateSources("success");
        let posts = 0;
        s.loseResponse = (request, current) => {
          if (current !== phase || !journalPost(request)) return false;
          posts++;
          return phase === "finalize" || !!s.journal().pending.outcome;
        };
        assert.equal(await s.cli("execute"), 0);
        assert.equal(await s.cli("finalize"), 0);
        assert.equal(posts, phase === "execute" ? 2 : 1);
        settledOnce(s);
      },
    );
  }

  for (const [name, match] of [
    ["jobs", ({ url }) => url.includes("/jobs?")],
    ["stop", actionIs("stop")],
    ["cleanup", actionIs("cleanup")],
    ["commit", journalPost],
  ]) {
    test(
      "exhausted " +
        name +
        " 503s block new spending until the same run settles",
      async () => {
        const s = await privateSources("success");
        assert.equal(await s.cli("execute"), 0);
        let hits = 0;
        s.httpFault = (request) => {
          if (match(request)) {
            hits++;
            return 503;
          }
        };
        assert.equal(await s.cli("finalize"), 1);
        assert.equal(hits, 3);
        stillPending(s);
        if (name === "jobs")
          assert.equal(s.journal().pending.waiting.originalConclusion, null);
        s.httpFault = undefined;
        assert.equal(await s.cli("execute"), 2);
        s.env.GITHUB_RUN_ATTEMPT = "2";
        assert.equal(await s.cli("finalize"), 0);
        settledOnce(s);
      },
    );
  }

  test("a waiting hold survives unavailable approvals and expired readers without losing pins", async () => {
    const s = await privateSources("success");
    assert.equal(await s.cli("execute"), 0);
    const token = s.env.D2_PUBLICATION_TOKEN;
    delete s.env.D2_PUBLICATION_TOKEN;
    assert.equal(await s.cli("finalize"), 1);
    const first = s.journal().pending.waiting;
    assert.equal(first.originalConclusion, "success");
    s.env.D2_PUBLICATION_TOKEN = token;
    s.env.GITHUB_RUN_ATTEMPT = "2";
    const hits = new Map();
    s.httpFault = (request) => {
      const role = approvals(request)
        ? "approvals"
        : request.url.match(
            /\/b\/private-(publication|archive|billing|pins|records)\//u,
          )?.[1];
      if (!role) return;
      hits.set(role, (hits.get(role) ?? 0) + 1);
      return role === "approvals" ? 503 : role === "pins" ? 401 : 403;
    };
    assert.equal(await s.cli("finalize"), 1);
    stillPending(s);
    // No receipt can be selected until its record has been read.
    assert.deepEqual(Object.fromEntries(hits), {
      approvals: 3,
      publication: 3,
      archive: 3,
      billing: 3,
      pins: 3,
      records: 3,
    });
    assert.deepEqual(s.journal().pending.waiting, first);
    s.httpFault = undefined;
    s.env.GITHUB_RUN_ATTEMPT = "3";
    assert.equal(await s.cli("finalize"), 0);
    settledOnce(s);
  });

  for (const [name, match] of [
    ["grant", ({ url }) => url.includes("grant.json")],
    ["cleanup", actionIs("cleanup")],
    ["verdict", journalPost],
  ]) {
    test(
      "exhausted execution " + name + " reads leave an unconfirmed outcome",
      async () => {
        const s = await privateSources("success");
        let hits = 0;
        s.httpFault = (request) => {
          if (s.journal().pending && match(request)) {
            hits++;
            return 503;
          }
        };
        assert.notEqual(await s.cli("execute"), 0);
        assert.equal(hits, 3);
        s.httpFault = undefined;
        assert.equal(await s.cli("finalize"), 1);
        assert.equal(s.journal().pending.anomaly.accountedUsdMicros, hold);
        assert.equal(s.journal().settlements.length, 0);
        assert.equal(
          s.events.filter((a) => a === "case").length,
          name === "grant" ? 0 : 1,
        );
      },
    );
  }

  test("an overrun outranks a simultaneous GitHub outage even after a clean recheck", async () => {
    const s = await privateSources("success");
    assert.equal(await s.cli("execute"), 0);
    const path = "billing/runs/31/1/310/billing.json";
    const original = s.objects[path];
    s.f.bill.billedUsdMicros = hold + 200;
    sealBill(s.f);
    s.objects[path] = s.f.control.costReceipt;
    s.objects["billing/sha256/" + s.f.control.costReceipt.sha256] =
      s.f.evidence.costBytes;
    s.httpFault = (request) => (approvals(request) ? 503 : undefined);
    assert.equal(await s.cli("finalize"), 1);
    const { anomaly } = s.journal().pending;
    assert.equal(anomaly.reason, "budget_exceeded");
    assert.equal(anomaly.accountedUsdMicros, hold + 200);
    s.objects[path] = original;
    s.httpFault = undefined;
    s.env.GITHUB_RUN_ATTEMPT = "2";
    assert.equal(await s.cli("finalize"), 1);
    assert.deepEqual(s.journal().pending.anomaly, anomaly);
    assert.equal(s.journal().settlements.length, 0);
  });
});

// GitHub assigns fresh job IDs on a recovery run, even to a carried job.
function priorRecovery(s, runId, count, change) {
  const started_at = "2026-12-29T11:00:00Z";
  const completed_at = "2026-12-29T11:20:00Z";
  const steps = stopped().map((step) => ({
    ...step,
    started_at,
    completed_at,
    conclusion: "success",
  }));
  const original = priorDispatch(s, "success", steps, 1000, runId);
  s.journal().settlements.push(original);
  const previous = s.history;
  const path = (n) =>
    "actions/runs/" + runId + "/attempts/" + n + "/jobs?per_page=100&page=1";
  s.history = (api) => {
    previous(api);
    const { workflow_runs } =
      api["actions/workflows/voice-audio-e2e.yml/runs?per_page=100&page=1"];
    workflow_runs.find((r) => r.id === runId).run_attempt = count + 1;
    const first = api[path(1)].jobs[0];
    Object.assign(first, { started_at, completed_at });
    for (let n = 2; n <= count + 1; n++) {
      const job = {
        ...structuredClone(first),
        run_attempt: n,
        id: runId * 100 + n,
      };
      change?.(job);
      api[path(n)] = { total_count: 1, jobs: [job] };
    }
  };
  return original;
}

for (const [label, ids, count, change] of [
  ["settlement only", [30], 1],
  [
    "all jobs with D2 skipped",
    [30],
    1,
    (job) => {
      job.conclusion = "skipped";
      job.steps = [];
    },
  ],
  ["four rechecks", [30], 4],
  ["four runs rechecked once each", [27, 28, 29, 30], 1],
]) {
  test(
    "recovery history charges only original spend for " + label,
    async () => {
      const s = await privateSources("success");
      for (const id of ids) priorRecovery(s, id, count, change);
      assert.equal(await s.cli("preflight"), 0);
      assert.equal(s.summary.spentUsdMicros, 1000 * ids.length);
      assert.equal(await s.cli("execute"), 0);
      assert.equal(s.summary.spentUsdMicros, 1000 * ids.length);
      assert.equal(
        s.summary.remainingUsdMicros,
        20_000_000 - hold - 1000 * ids.length,
      );
      assert.equal(
        s.journal().pending.control.preflight.spend.records.length,
        ids.length,
      );
      assert.equal(s.events.filter((a) => a === "case").length, 1);
    },
  );
}

for (const [label, change] of [
  [
    "new start",
    (job) => {
      job.started_at = "2026-12-29T11:05:00Z";
    },
  ],
  [
    "new end",
    (job) => {
      job.completed_at = "2026-12-29T12:20:00Z";
    },
  ],
  [
    "changed conclusion",
    (job) => {
      job.conclusion = "failure";
    },
  ],
  [
    "changed step",
    (job) => {
      job.steps[1].conclusion = "failure";
    },
  ],
  [
    "skipped with steps",
    (job) => {
      job.conclusion = "skipped";
    },
  ],
  [
    "no steps reported",
    (job) => {
      delete job.steps;
    },
  ],
]) {
  test("recovery history still requires a row for " + label, async () => {
    const s = await privateSources("success");
    priorRecovery(s, 30, 1, change);
    assert.equal(await s.cli("execute"), 2);
    assert.deepEqual(s.events, []);
    assert.equal(s.journal().pending, null);
  });
}

test("recovery history charges the full row for an actual second job", async () => {
  const s = await privateSources("success");
  const { record: first } = priorRecovery(s, 30, 1, (job) => {
    job.started_at = "2026-12-29T12:00:00Z";
    job.completed_at = "2026-12-29T12:20:00Z";
  });
  const { runId, candidateSha, version, taskId, reservedUsdMicros } = first;
  const record = {
    runId,
    candidateSha,
    version,
    taskId,
    reservedUsdMicros,
    attempt: 2,
  };
  const pin = {
    runId,
    attempt: 2,
    jobId: 3002,
    recordSha256: manifestSha256(record),
  };
  for (const [role, row] of [
    ["records", record],
    ["pins", pin],
  ]) {
    const inventory = s.objects[role + "/" + role + ".json"];
    inventory.rows.push(row);
    inventory.totalCount++;
  }
  assert.equal(await s.cli("preflight"), 0);
  assert.equal(s.summary.spentUsdMicros, hold + 1000);
  record.settledUsdMicros = 0;
  pin.recordSha256 = manifestSha256(record);
  assert.equal(await s.cli("execute"), 2);
  assert.deepEqual(s.events, []);
});
