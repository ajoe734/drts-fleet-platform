import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { main } from "../run.mjs";
import { LIVE, artifactRef, manifestSha256 } from "../evidence/format.mjs";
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
const { fixture, sealBill, example } = await import(
  "data:text/javascript;base64," +
    Buffer.from(
      builders + "\nexport { fixture, sealBill, example };\n",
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
  const state = { log, f, commits: [], holds: [], tickets: [] };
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
    preflight: () => ({ request, preflight }),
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
    runIsolated(plan) {
      log.push("launch");
      state.tickets.push(plan);
      return {
        conclusion,
        firstFailurePhase: conclusion === "success" ? null : "call",
        planSha256: manifestSha256(plan),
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
  test(`only the completed ${conclusion} job can settle the original reservation`, async () => {
    const s = await setup(conclusion);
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
    "unsettled prior run under total cap",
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
    "missing original job",
    (s) => {
      s.d2.get = denied;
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
    "unconfirmed billing stop",
    (s) => {
      s.d2.stopBilling = denied;
    },
  ],
  [
    "unconfirmed cleanup",
    (s) => {
      s.d2.cleanup = denied;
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
    "commit failure",
    (s) => {
      s.d2.commitOnce = denied;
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

test("a missing original outcome prevents settlement on recovery", async () => {
  const s = await setup("cancelled");
  s.d2.runIsolated = denied;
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

// Exercise the process boundary on a separately pinned zero-cost diagnostic.
// The first three steps use driveCall. Resources, remaining driver responses,
// GitHub and the private D2 materials are synthetic. A diagnostic itself
// supplies no grant, usage, pricing, publication or settlement input.
function isolatedChild(plan, mode) {
  const { scope } = example({ deterministic: true }).bundle.run;
  delete scope.executionAuthorization;
  delete scope.budgetReservation;
  delete scope.pricingSha256;
  const harness = new URL("./run-harness.mjs", import.meta.url);
  const lifecycle = new URL("./lifecycle.mjs", import.meta.url);
  const driver = new URL("./drive-call.mjs", import.meta.url);
  const script = `
    import { readFileSync, writeSync } from "node:fs";
    import { runHarness, REQUIRED_STAGE_IDS } from "${harness.href}";
    import { createLifecycleCancellation } from "${lifecycle.href}";
    import { driveCall } from "${driver.href}";
    const { ticket, mode, scope } = JSON.parse(readFileSync(0));
    if (Object.keys(process.env).length || /private|approval|budget|pricing|authorization|token/i.test(JSON.stringify(ticket))) process.exit(9);
    const { candidateSha } = ticket;
    const profile = scope.profile;
    const runId = String(ticket.runId);
    const trace = (line) => writeSync(2, line + "\\n");
    const cancellation = createLifecycleCancellation();
    process.on("SIGTERM", () => cancellation.cancel("SIGTERM"));
    const provider = {
      runId, candidateSha,
      async diagnose(signal) {
        trace("readonly");
        if (mode === "killed") process.kill(process.pid, "SIGKILL");
        if (mode === "cancelled") process.kill(process.pid, "SIGTERM");
        if (["cancelled", "timed_out"].includes(mode))
          await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
        if (mode === "failure") throw new Error("private-sip-diagnostic");
      },
      book() { trace("book"); return { status: "passed" }; },
      dispatch() { trace("readback"); return { status: "passed" }; },
    };
    const observed = structuredClone(scope);
    if (mode === "drift") observed.configSha256 = "f".repeat(64);
    const stageFactories = Object.fromEntries(REQUIRED_STAGE_IDS.map(id => [id, () => ({
      timeoutMs: 1000,
      acquireResource: () => id === "provider" ? provider : id,
      observeResources: () => observed,
      releaseResource: () => trace("release:" + id),
    })]));
    const result = await runHarness({
      request: { candidateSha, profile },
      control: { candidateSha, checkoutSha: candidateSha, event: "workflow_dispatch" },
      runId, approvedScope: scope, stageFactories, cancellation,
      timeouts: { acquireMs: 5000, callMs: mode === "timed_out" ? 30 : 3000, drainMs: 100, releaseMs: 1000 },
      driveCall: ctx => ctx.step.order <= 3 ? driveCall(ctx) : { status: "passed" },
    });
    if (result.smokePlanSha256 !== ticket.smokePlanSha256 || result.liveAuthorized || result.livePasses) process.exit(8);
    const reason = result.firstFailure?.reason;
    const conclusion = reason === "SIGTERM" ? "cancelled" :
      reason === "call_deadline_elapsed" ? "timed_out" :
      result.status === "passed" ? "success" : "failure";
    writeSync(1, JSON.stringify({ conclusion, firstFailurePhase: result.firstFailure?.phase ?? null, count: result.results.passed.length }));
  `;
  return spawnSync(
    process.execPath,
    ["--no-warnings", "--input-type=module", "-e", script],
    {
      env: {},
      input: JSON.stringify({ ticket: plan, mode, scope }),
      encoding: "utf8",
      timeout: 15_000,
      killSignal: "SIGKILL",
    },
  );
}

for (const mode of [
  "success",
  "failure",
  "cancelled",
  "timed_out",
  "killed",
  "drift",
]) {
  test(`isolated harness ${mode} unwinds before independent recovery`, async () => {
    const conclusion =
      mode === "killed" ? "cancelled" : mode === "drift" ? "failure" : mode;
    const s = await setup(conclusion);
    let child;
    s.d2.runIsolated = (plan) => {
      child = isolatedChild(plan, mode);
      if (child.status !== 0) denied();
      return { ...JSON.parse(child.stdout), planSha256: manifestSha256(plan) };
    };
    const exit = mode === "success" ? 0 : 1;
    assert.equal(await s.execute(), exit);
    assert.equal(child.error, undefined);
    const events = child.stderr.trim().split("\n");
    if (mode === "killed") {
      assert.equal(child.signal, "SIGKILL");
      assert.deepEqual(events, ["readonly"]);
    } else {
      assert.equal(child.status, 0, child.stderr);
      const report = JSON.parse(child.stdout);
      assert.equal(report.conclusion, conclusion);
      assert.equal(report.count, mode === "success" ? 10 : 0);
      if (mode === "drift")
        assert.ok(events.every((line) => line.startsWith("release:")));
      else
        assert.deepEqual(events, [
          "readonly",
          ...(mode === "success" ? ["book", "readback"] : []),
          "release:provider",
          "release:worker",
          "release:asterisk",
          "release:api_db",
        ]);
    }
    assert.equal(await s.finalize(), exit);
    if (mode === "killed" || mode === "drift") {
      assert.equal(s.commits.length, 0);
      assert.equal(s.holds[0].accountedUsdMicros, hold);
    } else assert.equal(s.commits.length, 1);
  });
}

test("controller cancellation breaks a stuck launch and still stops and cleans up", async () => {
  const s = await setup("cancelled");
  let aborted = 0;
  s.d2.runIsolated = (_, signal) => {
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
  const { runIsolated } = s.d2;
  s.d2.runIsolated = (plan) => runIsolated({ ...plan, jobId: plan.jobId + 1 });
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
