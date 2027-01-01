// Offline probes for entry-level deadline supervision, single-writer fd 3
// receipt, process-tree & PG cleanup, ledger rejection, collector refusals,
// and walkthrough/api-preload.mjs stderr redaction. Zero cloud/provider calls.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { closeAll } from "./cleanup.mjs";
import { verdict } from "./conversation.mjs";
import { CHILD_KILL_TIMEOUT_MS } from "./runtime.mjs";
import {
  DEV5_POLICY,
  OBSERVED_STAGES,
  assertTaipeiMidnightMargin,
  authorizeBudget,
  authorizeCallBudget,
  overallJobLimitMs,
  profile,
  runMode,
  usageSample,
} from "./policy.mjs";
import {
  MAX_RECEIPT_BYTES,
  createReceiptWriter,
  resolveOverallLimitMs,
  stopPostgresCluster,
  superviseJob,
} from "./supervise.mjs";
import {
  dev4ArchivedRuns,
  dev5Authorized,
  dev5PinnedRun36,
  dev5PinnedRun37,
  dev5PinnedRun38,
  dev5PinnedRun39,
  dev5PinnedRun40,
  dev5PinnedRun41,
  dev5PinnedRun60,
  dev5PinnedRuns,
  dev5PinnedTimeoutRun35,
  dev5PinnedZeroSpendRun42,
  dev5PinnedZeroSpendRuns,
  evaluatePaidGate,
  priorSpend as rawPriorSpend,
} from "./prior-spend.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const COLLECT_PY = join(HERE, "collect.py");
const ENTRY_SH = join(HERE, "entry.sh");
const SYNTHETIC_RUN_ID = "90001";
const SYNTHETIC_SHA = "b".repeat(40);
const IDENTITY = {
  sim_channel: "full_booking",
  mode: runMode,
  run_id: SYNTHETIC_RUN_ID,
  candidate_sha: SYNTHETIC_SHA,
};

const priorSpend = (env, runs, receiptFor, jobsFor, options) =>
  rawPriorSpend(
    env,
    runs,
    (run) => {
      const val = receiptFor(run);
      return val == null
        ? null
        : typeof val === "string"
          ? val
          : JSON.stringify(val);
    },
    jobsFor,
    undefined,
    options,
  );

function baseEnv(extra = {}) {
  return {
    PATH: process.env.PATH,
    HOME: tmpdir(),
    RUN_ID: SYNTHETIC_RUN_ID,
    CANDIDATE_SHA: SYNTHETIC_SHA,
    CLOUD_RUN_JOB: `voice-booking-${SYNTHETIC_RUN_ID}`,
    CLOUD_RUN_TASK_ATTEMPT: "0",
    ...extra,
  };
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

async function waitForDead(pid, timeoutMs = 4_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isAlive(pid);
}

function runCollect(
  entries,
  { runId = SYNTHETIC_RUN_ID, sha = SYNTHETIC_SHA } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "dev5-sup-collect-"));
  const out = join(dir, "receipt.json");
  const fakeGcloud = join(dir, "gcloud");
  const encoded = Buffer.from(
    JSON.stringify(entries.map((jsonPayload) => ({ jsonPayload }))),
  ).toString("base64");
  writeFileSync(
    fakeGcloud,
    `#!/usr/bin/env python3\nimport base64\nprint(base64.b64decode("${encoded}").decode("utf-8"))\n`,
    { mode: 0o755 },
  );
  return new Promise((resolve, reject) => {
    const proc = spawn(
      "python3",
      [
        "-c",
        "import runpy, sys, time; time.sleep = lambda *_: None; sys.argv = sys.argv[1:]; runpy.run_path(sys.argv[0], run_name='__main__')",
        COLLECT_PY,
        out,
      ],
      {
        env: {
          PATH: `${dir}:${process.env.PATH}`,
          JOB: `voice-booking-${runId}`,
          REGION: "us-central1",
          PROJECT: profile.project,
          CANDIDATE_SHA: sha,
          GITHUB_RUN_ID: runId,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stderr = "";
    proc.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    proc.once("error", (err) => {
      rmSync(dir, { recursive: true, force: true });
      reject(err);
    });
    proc.once("close", (code) => {
      const saved = existsSync(out);
      const savedJson = saved ? JSON.parse(readFileSync(out, "utf8")) : null;
      rmSync(dir, { recursive: true, force: true });
      resolve({ code, stderr: stderr.trim(), saved, savedJson });
    });
  });
}

function buildArchive34() {
  return dev4ArchivedRuns.map((pin) => ({
    number: pin.number,
    databaseId: pin.id,
    attempt: 1,
    status: "completed",
    event: "pull_request",
    headBranch: `${pin.owner}/voice-e2e-live-provider-001-dev-4`,
    headSha: pin.sha,
    conclusion: pin.conclusion,
  }));
}

function buildRun35Context() {
  const archive = buildArchive34();
  const run35 = {
    number: 35,
    databaseId: 52011724037,
    attempt: 1,
    status: "completed",
    event: "pull_request",
    headBranch: "gemini/voice-e2e-live-provider-001-dev-5",
    headSha: "08548de79170a8edf57bc07c0cb5b5e6901b3817",
    conclusion: "failure",
  };
  const job35 = [
    {
      name: "B02, B03 and C01+B04 (ARI loopback, Vertex and private PostGIS)",
      conclusion: "failure",
      steps: [
        {
          name: "Create a private one-task job from the image digest",
          conclusion: "success",
        },
        {
          name: "Run scheduled booking, change and cancellation calls without retry",
          conclusion: "failure",
        },
      ],
    },
  ];
  return {
    archive,
    run35,
    prior35: [...archive, run35],
    job35,
    env36: {
      GITHUB_RUN_NUMBER: "36",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_HEAD_REF: dev5Authorized.branch,
    },
  };
}

function fakePg() {
  return {
    startPostgres: async ({ workDir }) => ({
      ok: true,
      dataDir: join(workDir, "data"),
      controlUrl:
        "postgresql://postgres:synthetic@127.0.0.1:15432/voice_audio_control",
    }),
    stopPostgres: async () => true,
  };
}

test("resolveOverallLimitMs clamps strictly inside Cloud Run's 1800s task timeout", () => {
  assert.equal(resolveOverallLimitMs({}), overallJobLimitMs);
  assert.equal(
    resolveOverallLimitMs({ FULL_BOOKING_OVERALL_LIMIT_MS: "500" }),
    500,
  );
  assert.equal(
    resolveOverallLimitMs({
      FULL_BOOKING_OVERALL_LIMIT_MS: String(overallJobLimitMs + 999_999),
    }),
    overallJobLimitMs,
  );
  for (const bad of ["0", "-1", "abc", "12.5", "0100"]) {
    assert.equal(
      resolveOverallLimitMs({ FULL_BOOKING_OVERALL_LIMIT_MS: bad }),
      overallJobLimitMs,
    );
  }
});

test("5 stalled stages emit exactly one deadline receipt, kill SIGTERM-ignoring child, and fail collector + ledger", async () => {
  assert.deepEqual(OBSERVED_STAGES, [
    "startup",
    "synthesis",
    "calls",
    "settlement",
    "cleanup",
  ]);
  const pg = fakePg();
  const ctx = buildRun35Context();
  for (const stage of OBSERVED_STAGES) {
    const lines = [];
    let childPid = null;
    const res = await superviseJob({
      env: baseEnv(),
      limitMs: 450,
      shutdownGraceMs: 80,
      writeLine: (line) => lines.push(line),
      ...pg,
      spawnHarness: ({ env }) => {
        const child = spawn(
          process.execPath,
          [
            "-e",
            `
            process.on("SIGTERM", () => {});
            process.send({ type: "progress", stage: ${JSON.stringify(stage)}, detail_stage: ${JSON.stringify(stage === "startup" ? "api_boot" : stage)} });
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
            `,
          ],
          {
            env,
            detached: true,
            stdio: ["ignore", "ignore", "ignore", "pipe", "ipc"],
          },
        );
        childPid = child.pid;
        return child;
      },
    });
    assert.equal(res.exitCode, 1, `stage ${stage} must exit 1`);
    assert.equal(lines.length, 1, `stage ${stage} must emit exactly 1 line`);
    assert.equal(await waitForDead(childPid, 3_000), true);
    const out = JSON.parse(lines[0]);
    assert.equal(out.sim_channel, "full_booking");
    assert.equal(out.mode, "full_booking");
    assert.equal(out.run_id, SYNTHETIC_RUN_ID);
    assert.equal(out.candidate_sha, SYNTHETIC_SHA);
    assert.equal(out.passed, false);
    assert.equal(out.stage, "deadline");
    assert.equal(out.reason, "overall_limit");
    assert.equal(out.observed_stage, stage);
    assert.equal(out.run_micros, null);
    assert.equal(out.cumulative_micros, null);
    assert.equal(out.calls_complete, false);
    assert.equal(out.mutation_status, "unknown");
    assert.equal(out.unauthorized_mutation_observed, false);
    assert.equal(out.cleanup.child_terminated, true);
    assert.equal(out.cleanup.child_tree_cleared, true);
    assert.equal(out.cleanup.postgres_stopped, true);
    assert.equal(out.cleanup.temp_dir_removed, true);

    const collected = await runCollect([out]);
    assert.notEqual(collected.code, 0);
    assert.equal(collected.saved, true);
    assert.deepEqual(collected.savedJson, out);
    assert.match(collected.stderr, /Caller verification failed/);

    assert.throws(
      () =>
        priorSpend(
          ctx.env36,
          ctx.prior35,
          () => ({
            ...out,
            run_id: String(ctx.run35.databaseId),
            candidate_sha: ctx.run35.headSha,
          }),
          () => ctx.job35,
          {
            dev5Auth: { branch: dev5Authorized.branch, number: 36, micros: 0 },
          },
        ),
      /^Error: budget_receipt_invalid$/,
    );
  }
});

test("5 abnormal outputs and oversized output emit one sanitized deadline receipt and fail collector + ledger", async () => {
  const valid = JSON.stringify({
    ...IDENTITY,
    stage: "finished",
    passed: false,
    prior_micros: 0,
    run_micros: null,
    cumulative_micros: null,
    calls: [],
  });
  const secretPhone = "+886" + "912345678";
  const secretBearer = "Bearer " + "secret_token_value_12345678";
  const cases = [
    ["duplicate", valid + "\n" + valid, true, false, "invalid_output"],
    ["truncated", "{", true, false, "invalid_output"],
    ["unclosed", valid, false, false, "incomplete"],
    [
      "wrong_run_id",
      JSON.stringify({ ...JSON.parse(valid), run_id: "90002" }),
      true,
      false,
      "identity_mismatch",
    ],
    [
      "sensitive",
      JSON.stringify({
        ...JSON.parse(valid),
        transcript: "do-not-emit",
        note: `${secretPhone} ${secretBearer}`,
      }),
      true,
      false,
      "privacy",
    ],
    [
      "oversized",
      "x".repeat(MAX_RECEIPT_BYTES + 100),
      true,
      true,
      "invalid_output",
    ],
  ];
  const ctx = buildRun35Context();
  for (const [label, raw, closed, oversized, expectedReason] of cases) {
    const lines = [];
    const writer = createReceiptWriter({
      identity: IDENTITY,
      writeLine: (l) => lines.push(l),
    });
    writer.observe("do-not-emit");
    assert.equal(writer.finish(raw, closed, { oversized }), true, label);
    assert.equal(writer.fail("overall_limit"), false, label);
    assert.equal(lines.length, 1, label);
    assert.equal(lines[0].includes("do-not-emit"), false, label);
    assert.equal(lines[0].includes(secretPhone), false, label);
    assert.equal(lines[0].includes(secretBearer), false, label);
    const out = JSON.parse(lines[0]);
    assert.equal(out.stage, "deadline", label);
    assert.equal(out.reason, expectedReason, label);
    assert.equal(out.observed_stage, "startup", label);
    assert.equal(out.passed, false, label);
    assert.equal(out.run_micros, null, label);
    assert.equal(out.cumulative_micros, null, label);
    assert.equal(out.calls_complete, false, label);
    assert.equal(out.mutation_status, "unknown", label);

    const collected = await runCollect([out]);
    assert.notEqual(collected.code, 0, label);
    assert.equal(collected.saved, true, label);
    assert.deepEqual(collected.savedJson, out, label);

    assert.throws(
      () =>
        priorSpend(
          ctx.env36,
          ctx.prior35,
          () => ({
            ...out,
            run_id: String(ctx.run35.databaseId),
            candidate_sha: ctx.run35.headSha,
          }),
          () => ctx.job35,
          {
            dev5Auth: { branch: dev5Authorized.branch, number: 36, micros: 0 },
          },
        ),
      /^Error: budget_receipt_invalid$/,
      label,
    );
  }
});

test("normal vs deadline race preserves winner in both directions and never zero-fills stalled synthesis", () => {
  const validObj = {
    ...IDENTITY,
    stage: "finished",
    passed: false,
    prior_micros: 0,
    run_micros: null,
    cumulative_micros: null,
    calls: [],
  };
  // Normal wins
  const normalLines = [];
  const normalWriter = createReceiptWriter({
    identity: IDENTITY,
    writeLine: (l) => normalLines.push(l),
  });
  assert.equal(normalWriter.finish(JSON.stringify(validObj), true), true);
  assert.equal(normalWriter.fail("overall_limit"), false);
  assert.deepEqual(normalLines, [JSON.stringify(validObj)]);

  // Deadline wins
  const deadlineLines = [];
  const deadlineWriter = createReceiptWriter({
    identity: IDENTITY,
    writeLine: (l) => deadlineLines.push(l),
  });
  deadlineWriter.observe("synthesis", "synthesis");
  assert.equal(deadlineWriter.fail("overall_limit"), true);
  assert.equal(deadlineWriter.finish(JSON.stringify(validObj), true), false);
  assert.equal(deadlineLines.length, 1);
  const dead = JSON.parse(deadlineLines[0]);
  assert.equal(dead.stage, "deadline");
  assert.equal(dead.observed_stage, "synthesis");
  assert.equal(dead.run_micros, null);
  assert.equal(dead.cumulative_micros, null);

  // Clean pre-dial midnight_guard / caller_check zero-spend receipt still accepted by ledger
  const ctx = buildRun35Context();
  for (const preDialStage of ["midnight_guard", "caller_check"]) {
    const preDial = {
      sim_channel: "full_booking",
      mode: "full_booking",
      run_id: String(ctx.run35.databaseId),
      candidate_sha: ctx.run35.headSha,
      stage: preDialStage,
      passed: false,
      prior_micros: 0,
      run_micros: 0,
      cumulative_micros: 0,
      calls: [],
    };
    assert.equal(
      priorSpend(
        ctx.env36,
        ctx.prior35,
        () => preDial,
        () => ctx.job35,
        { dev5Auth: { branch: dev5Authorized.branch, number: 36, micros: 0 } },
      ),
      0,
    );
  }
});

test("deadline receipt preserves observed calls, partial usage, and monotonic unauthorized_mutation latch", async () => {
  const sample1 = usageSample({ promptTokenCount: 100, totalTokenCount: 120 });
  const sample2 = usageSample({ promptTokenCount: 50, totalTokenCount: 70 });
  const lines = [];
  const pg = fakePg();
  const res = await superviseJob({
    env: baseEnv(),
    limitMs: 600,
    shutdownGraceMs: 80,
    writeLine: (l) => lines.push(l),
    ...pg,
    spawnHarness: ({ env }) =>
      spawn(
        process.execPath,
        [
          "-e",
          `
          process.on("SIGTERM", () => {});
          process.send({ type: "progress", prior_micros: 0, stage: "calls", detail_stage: "invite" });
          process.send({
            type: "progress",
            call_index: 0,
            call: {
              scenario: "B02",
              candidate_sha: ${JSON.stringify(SYNTHETIC_SHA)},
              stage: "verified",
              passed: true,
              connections: 1,
              geo_micros: 10,
              usage: [{ socket: 1, ...${JSON.stringify(sample1)} }],
              cost_micros: ${sample1.micros + 10},
            },
          });
          process.send({
            type: "progress",
            call_index: 1,
            unauthorized_mutation: true,
            call: {
              scenario: "B03",
              candidate_sha: ${JSON.stringify(SYNTHETIC_SHA)},
              stage: "invite",
              passed: false,
              connections: 1,
              unauthorized_mutation: true,
              usage: [{ socket: 1, ...${JSON.stringify(sample2)} }],
              note: "do-not-emit",
            },
          });
          // Attempt to clear the latch with a later false update.
          process.send({
            type: "progress",
            call_index: 1,
            unauthorized_mutation: false,
            call: {
              scenario: "B03",
              candidate_sha: ${JSON.stringify(SYNTHETIC_SHA)},
              stage: "recording_final",
              passed: false,
              connections: 0,
              unauthorized_mutation: false,
              usage: [],
            },
          });
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
          `,
        ],
        {
          env,
          detached: true,
          stdio: ["ignore", "ignore", "ignore", "pipe", "ipc"],
        },
      ),
  });
  assert.equal(res.exitCode, 1);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].includes("do-not-emit"), false);
  const out = JSON.parse(lines[0]);
  assert.equal(out.stage, "deadline");
  assert.equal(out.calls_complete, false);
  assert.equal(out.observed_calls_count, 2);
  assert.equal(out.calls.length, 2);
  assert.equal(out.calls[1].unauthorized_mutation, true);
  assert.equal(out.calls[1].connections, 1);
  assert.equal(out.calls[1].usage.length, 1);
  assert.equal(out.unauthorized_mutation_observed, true);
  assert.equal(out.mutation_status, "unauthorized_observed");
  assert.equal(out.observed_usage_micros, sample1.micros + 10 + sample2.micros);
  assert.equal(out.run_micros, null);
  assert.equal(out.cumulative_micros, null);

  const collected = await runCollect([out]);
  assert.notEqual(collected.code, 0);
  assert.equal(collected.saved, true);
  assert.equal(
    collected.stderr,
    "Unauthorized mutation detected. See sanitized receipt.",
  );

  const ctx = buildRun35Context();
  assert.throws(
    () =>
      priorSpend(
        ctx.env36,
        ctx.prior35,
        () => ({
          ...out,
          run_id: String(ctx.run35.databaseId),
          candidate_sha: ctx.run35.headSha,
        }),
        () => ctx.job35,
        { dev5Auth: { branch: dev5Authorized.branch, number: 36, micros: 0 } },
      ),
    /^Error: budget_receipt_invalid$/,
  );
});

test("cooperative deadline stops before starting the next call", async () => {
  const lines = [];
  const sample = usageSample({ promptTokenCount: 100, totalTokenCount: 120 });
  const pg = fakePg();
  const res = await superviseJob({
    env: baseEnv(),
    limitMs: 3_000,
    shutdownGraceMs: 80,
    writeLine: (l) => lines.push(l),
    ...pg,
    spawnHarness: ({ env }) =>
      spawn(
        process.execPath,
        [
          "-e",
          `
          const { writeFileSync } = require("node:fs");
          const deadline = Date.now() + 40;
          const calls = [];
          const scenarios = ["B02", "B03", "C01-B04"];
          let hit = false;
          for (const scenario of scenarios) {
            if (Date.now() >= deadline) { hit = true; break; }
            calls.push({
              scenario,
              candidate_sha: process.env.CANDIDATE_SHA,
              stage: "verified",
              passed: true,
              connections: 1,
              geo_micros: 0,
              usage: [{ socket: 1, ...${JSON.stringify(sample)} }],
              cost_micros: ${sample.micros},
            });
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120);
            if (Date.now() >= deadline) { hit = true; break; }
          }
          const out = {
            sim_channel: "full_booking",
            mode: "full_booking",
            run_id: process.env.RUN_ID,
            candidate_sha: process.env.CANDIDATE_SHA,
            passed: false,
            stage: hit ? "deadline" : "finished",
            reason: hit ? "overall_limit" : undefined,
            observed_stage: "calls",
            calls,
            calls_complete: !hit,
            unauthorized_mutation_observed: false,
            mutation_status: "unknown",
            observed_usage_micros: ${sample.micros},
            run_micros: hit ? null : ${sample.micros},
            cumulative_micros: hit ? null : ${sample.micros},
          };
          writeFileSync(3, JSON.stringify(out) + "\\n");
          process.exit(1);
          `,
        ],
        {
          env: {
            ...env,
            FULL_BOOKING_DEADLINE_AT_MS: String(Date.now() + 60),
          },
          detached: true,
          stdio: ["ignore", "ignore", "ignore", "pipe", "ipc"],
        },
      ),
  });
  assert.equal(res.exitCode, 1);
  assert.equal(lines.length, 1);
  const out = JSON.parse(lines[0]);
  assert.equal(out.stage, "deadline");
  assert.equal(out.calls.length, 1);
  assert.equal(out.calls_complete, false);
  assert.equal(out.run_micros, null);
  assert.equal(out.cumulative_micros, null);
});

test("process-tree, postmaster, and temp-dir cleanup succeed on both deadline abort and normal exit with orphan grandchild", async () => {
  // 1) Deadline abort with SIGTERM-ignoring grandchild + live fake postmaster + hanging pg_ctl
  const pidDir = mkdtempSync(join(tmpdir(), "dev5-pid-"));
  const grandchildPidFile = join(pidDir, "grandchild.pid");
  const workDirFile = join(pidDir, "workdir.txt");
  const pmProc = spawn(
    process.execPath,
    ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
    { detached: true, stdio: "ignore" },
  );
  const fakeBin = join(pidDir, "bin");
  mkdirSync(fakeBin, { mode: 0o755 });
  const fakePgCtl = join(fakeBin, "pg_ctl");
  writeFileSync(fakePgCtl, "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });
  const lines = [];
  let childPid = null;
  let capturedWorkDir = null;
  try {
    const res = await superviseJob({
      env: baseEnv({ PATH: `${fakeBin}:${process.env.PATH}` }),
      limitMs: 900,
      shutdownGraceMs: 80,
      cleanupLimitMs: 1_500,
      writeLine: (l) => lines.push(l),
      startPostgres: async ({ workDir }) => {
        capturedWorkDir = workDir;
        writeFileSync(workDirFile, workDir);
        const dataDir = join(workDir, "data");
        mkdirSync(dataDir, { recursive: true });
        writeFileSync(join(dataDir, "postmaster.pid"), `${pmProc.pid}\n`);
        return {
          ok: true,
          dataDir,
          controlUrl:
            "postgresql://postgres:synthetic@127.0.0.1:15432/voice_audio_control",
        };
      },
      stopPostgres: (opts) =>
        stopPostgresCluster({ ...opts, graceMs: 80, killWaitMs: 1_500 }),
      spawnHarness: ({ env }) => {
        const child = spawn(
          process.execPath,
          [
            "-e",
            `
            const { spawn } = require("node:child_process");
            const { writeFileSync } = require("node:fs");
            const { join } = require("node:path");
            process.on("SIGTERM", () => {});
            writeFileSync(join(process.env.TMPDIR, "scratch.tmp"), "x");
            const gc = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { stdio: "ignore" });
            writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid));
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
            `,
          ],
          {
            env,
            detached: true,
            stdio: ["ignore", "ignore", "ignore", "pipe", "ipc"],
          },
        );
        childPid = child.pid;
        return child;
      },
    });
    assert.equal(res.exitCode, 1);
    const out = JSON.parse(lines[0]);
    assert.equal(out.cleanup.child_terminated, true);
    assert.equal(out.cleanup.child_tree_cleared, true);
    assert.equal(out.cleanup.postgres_stopped, true);
    assert.equal(out.cleanup.temp_dir_removed, true);
    assert.equal(await waitForDead(childPid, 3_000), true);
    const gcPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
    assert.equal(await waitForDead(gcPid, 3_000), true);
    assert.equal(await waitForDead(pmProc.pid, 3_000), true);
    assert.equal(existsSync(capturedWorkDir), false);

    // 2) Normal exit where leader spawns an orphan grandchild in same PGID holding no pipe
    const gcPidFile2 = join(pidDir, "grandchild2.pid");
    const lines2 = [];
    let workDir2 = null;
    const res2 = await superviseJob({
      env: baseEnv(),
      limitMs: 3_000,
      shutdownGraceMs: 80,
      writeLine: (l) => lines2.push(l),
      startPostgres: async ({ workDir }) => {
        workDir2 = workDir;
        return {
          ok: true,
          dataDir: join(workDir, "data"),
          controlUrl:
            "postgresql://postgres:synthetic@127.0.0.1:15432/voice_audio_control",
        };
      },
      stopPostgres: async () => true,
      spawnHarness: ({ env }) =>
        spawn(
          process.execPath,
          [
            "-e",
            `
            const { spawn } = require("node:child_process");
            const { writeFileSync } = require("node:fs");
            const gc = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { stdio: "ignore" });
            writeFileSync(${JSON.stringify(gcPidFile2)}, String(gc.pid));
            const out = {
              sim_channel: "full_booking",
              mode: "full_booking",
              run_id: process.env.RUN_ID,
              candidate_sha: process.env.CANDIDATE_SHA,
              passed: false,
              stage: "finished",
              prior_micros: 0,
              run_micros: null,
              cumulative_micros: null,
              calls: [],
            };
            writeFileSync(3, JSON.stringify(out) + "\\n");
            process.exit(1);
            `,
          ],
          {
            env,
            detached: true,
            stdio: ["ignore", "ignore", "ignore", "pipe", "ipc"],
          },
        ),
    });
    assert.equal(res2.exitCode, 1);
    const gcPid2 = Number(readFileSync(gcPidFile2, "utf8").trim());
    assert.equal(await waitForDead(gcPid2, 3_000), true);
    assert.equal(existsSync(workDir2), false);
    assert.equal(lines2.length, 1);
    assert.equal(JSON.parse(lines2[0]).stage, "finished");
  } finally {
    try {
      process.kill(-pmProc.pid, "SIGKILL");
    } catch {
      // already stopped
    }
    rmSync(pidDir, { recursive: true, force: true });
  }
});

test("all 8 gate35 ledger rejection cases + incomplete finished cases + 4 collect.py bad sources", async () => {
  assert.deepEqual(dev5Authorized, {
    number: 61,
    branch: "gemini2/voice-e2e-live-provider-001-dev-5",
    micros: 3_468_359,
  });
  assert.deepEqual(dev5PinnedRun60, {
    number: 60,
    id: 53073741510,
    sha: "bc01d0cb28661f1c406fbbc57c5aac9aadf2bdb7",
    branch: "gemini2/voice-e2e-live-provider-001-dev-5",
    conclusion: "failure",
    prior_micros: 2_980_813,
    micros: 487_546,
    cumulative_micros: 3_468_359,
    receipt: "e635d6c9399f41bddb959647a0fbb77d625165e4dde3a3267fdafe1738dc18aa",
    passed: false,
    calls_complete: true,
    expected_calls: 3,
  });
  assert.equal(dev5PinnedTimeoutRun35.micros, 800_000);
  assert.equal(
    dev5PinnedTimeoutRun35.evidence_readme_sha256,
    "86a040dd55918b9f8b1e1266dcbcec381c397c810022e210ab8156d6d318c0af",
  );
  assert.equal(dev5PinnedRun36.id, 52452113605);
  assert.equal(dev5PinnedRun36.sha, "bd8b6a7b33c0f83b315232d4472734ba53e43b4f");
  assert.equal(dev5PinnedRun36.micros, 184_427);
  assert.equal(
    dev5PinnedRun36.receipt,
    "754ee86c2bd4e3813123d28dbc473f290cd0c76dbe363896044007d5f2f32f01",
  );
  assert.equal(dev5PinnedRun37.id, 52541053231);
  assert.equal(dev5PinnedRun37.sha, "986faee7be3f5ca367571f9594003f23151cf44d");
  assert.equal(dev5PinnedRun37.prior_micros, 984_427);
  assert.equal(dev5PinnedRun37.micros, 200_000);
  assert.equal(
    dev5PinnedRun37.receipt,
    "9446ec5149ba04fad5696dc8d2a92b5e724e9f30bc7ab689fc5cc56dc23762f3",
  );
  assert.deepEqual(dev5PinnedRun38, {
    number: 38,
    id: 52623659999,
    sha: "be5cc7f69e25937a37ebaffe694777a7b1ed561f",
    branch: "gemini2/voice-e2e-live-provider-001-dev-5",
    conclusion: "failure",
    prior_micros: 1_184_427,
    micros: 200_000,
    receipt: "714487d5a87521ccd608e42b30b6f42f6e2a68d8b689bbb2c4173b2070af4998",
    unmetered_upper_bound: true,
    evidence_readme_sha256:
      "8cc48d79e5ab5e06f4bddab5968991867fdc3308de2b75aa168f0c0f09261137",
  });
  assert.deepEqual(dev5PinnedRun39, {
    number: 39,
    id: 52695720666,
    sha: "bfc5fa45a53df4ae28426af171048aef9e2f665b",
    branch: "gemini2/voice-e2e-live-provider-001-dev-5",
    conclusion: "failure",
    prior_micros: 1_384_427,
    micros: 396_101,
    receipt: "4037e77343a66589cd3307cdf7df23c6a094348d53c5a735670fad30aed10502",
  });
  assert.deepEqual(dev5PinnedRun40, {
    number: 40,
    id: 52702183794,
    sha: "1f9ed9683260d43b1427f77b9136d0fe763cc881",
    branch: "gemini2/voice-e2e-live-provider-001-dev-5",
    conclusion: "failure",
    prior_micros: 1_780_528,
    micros: 750_000,
    receipt: "bd3488880f4780276bd38cd8d836c709b459991c1fe10879e8120eb1ac9a161d",
    unmetered_upper_bound: true,
    expected_stall_code: null,
    evidence_readme_sha256:
      "36a2be46f150c62774f3c7caefa45b4811cf07295d9913f6a546baa2f600ffa3",
  });
  const ctx = buildRun35Context();
  const run36 = {
    number: 36,
    databaseId: dev5PinnedRun36.id,
    headSha: dev5PinnedRun36.sha,
    headBranch: dev5PinnedRun36.branch,
    conclusion: dev5PinnedRun36.conclusion,
    attempt: 1,
    status: "completed",
    event: "pull_request",
  };
  const run37 = {
    number: 37,
    databaseId: dev5PinnedRun37.id,
    headSha: dev5PinnedRun37.sha,
    headBranch: dev5PinnedRun37.branch,
    conclusion: dev5PinnedRun37.conclusion,
    attempt: 1,
    status: "completed",
    event: "pull_request",
  };
  const run38 = {
    number: 38,
    databaseId: dev5PinnedRun38.id,
    headSha: dev5PinnedRun38.sha,
    headBranch: dev5PinnedRun38.branch,
    conclusion: dev5PinnedRun38.conclusion,
    attempt: 1,
    status: "completed",
    event: "pull_request",
  };
  const run39 = {
    number: 39,
    databaseId: dev5PinnedRun39.id,
    headSha: dev5PinnedRun39.sha,
    headBranch: dev5PinnedRun39.branch,
    conclusion: dev5PinnedRun39.conclusion,
    attempt: 1,
    status: "completed",
    event: "pull_request",
  };
  const run40 = {
    number: 40,
    databaseId: dev5PinnedRun40.id,
    headSha: dev5PinnedRun40.sha,
    headBranch: dev5PinnedRun40.branch,
    conclusion: dev5PinnedRun40.conclusion,
    attempt: 1,
    status: "completed",
    event: "pull_request",
  };
  const run36Bytes = gunzipSync(
    readFileSync(join(HERE, "receipts", `${dev5PinnedRun36.id}.json.gz`)),
  );
  assert.equal(
    createHash("sha256").update(run36Bytes).digest("hex"),
    dev5PinnedRun36.receipt,
  );
  const run37Bytes = gunzipSync(
    readFileSync(join(HERE, "receipts", `${dev5PinnedRun37.id}.json.gz`)),
  );
  assert.equal(
    createHash("sha256").update(run37Bytes).digest("hex"),
    dev5PinnedRun37.receipt,
  );
  const run38Bytes = gunzipSync(
    readFileSync(join(HERE, "receipts", `${dev5PinnedRun38.id}.json.gz`)),
  );
  assert.equal(
    createHash("sha256").update(run38Bytes).digest("hex"),
    dev5PinnedRun38.receipt,
  );
  const run38Json = JSON.parse(run38Bytes.toString("utf8"));
  assert.equal(run38Json.prior_micros, 1_184_427);
  assert.equal(run38Json.run_micros, null);
  assert.equal(run38Json.cumulative_micros, null);
  assert.equal(run38Json.passed, false);
  assert.equal(run38Json.calls_complete, false);
  assert.equal(run38Json.unauthorized_mutation_observed, false);
  assert.equal(run38Json.calls[0].cost_micros, null);
  assert.equal(run38Json.calls[0].budget_stop, true);
  assert.equal(run38Json.calls[0].stall_code, "handoff_wait");
  const run39Bytes = gunzipSync(
    readFileSync(join(HERE, "receipts", `${dev5PinnedRun39.id}.json.gz`)),
  );
  assert.equal(
    createHash("sha256").update(run39Bytes).digest("hex"),
    dev5PinnedRun39.receipt,
  );
  const run39Json = JSON.parse(run39Bytes.toString("utf8"));
  assert.equal(run39Json.prior_micros, 1_384_427);
  assert.equal(run39Json.run_micros, 396_101);
  assert.equal(run39Json.cumulative_micros, 1_780_528);
  assert.equal(run39Json.passed, false);
  assert.equal(run39Json.calls_complete, false);
  assert.equal(run39Json.unauthorized_mutation_observed, false);
  assert.equal(run39Json.calls[0].stall_code, "branch_limit");
  const run40Bytes = gunzipSync(
    readFileSync(join(HERE, "receipts", `${dev5PinnedRun40.id}.json.gz`)),
  );
  assert.equal(
    createHash("sha256").update(run40Bytes).digest("hex"),
    dev5PinnedRun40.receipt,
  );
  const run40Json = JSON.parse(run40Bytes.toString("utf8"));
  assert.equal(run40Json.prior_micros, 1_780_528);
  assert.equal(run40Json.run_micros, null);
  assert.equal(run40Json.cumulative_micros, null);
  assert.equal(run40Json.passed, false);
  assert.equal(run40Json.calls_complete, false);
  assert.equal(run40Json.unauthorized_mutation_observed, false);
  assert.equal(run40Json.calls[0].cost_micros, null);
  assert.equal(run40Json.calls[0].budget_stop, true);
  assert.equal(run40Json.calls[0].stall_code, undefined);
  assert.equal(run40Json.calls[0].diagnostics.usage_flush_failed, true);
  const env37 = { ...ctx.env36, GITHUB_RUN_NUMBER: "37" };
  const env38 = { ...ctx.env36, GITHUB_RUN_NUMBER: "38" };
  const env39 = { ...ctx.env36, GITHUB_RUN_NUMBER: "39" };
  const env40 = { ...ctx.env36, GITHUB_RUN_NUMBER: "40" };
  const env41 = { ...ctx.env36, GITHUB_RUN_NUMBER: "41" };
  const env42 = { ...ctx.env36, GITHUB_RUN_NUMBER: "42" };
  const prior36 = [...ctx.prior35, run36];
  const prior37 = [...prior36, run37];
  const prior38 = [...prior37, run38];
  const prior39 = [...prior38, run39];
  const prior40 = [...prior39, run40];
  const run39Opts = (micros = 1_384_427, pins = dev5PinnedRuns) => ({
    dev5Auth: { branch: dev5Authorized.branch, number: 39, micros },
    dev5PinnedTimeoutRun: dev5PinnedTimeoutRun35,
    dev5PinnedReceiptRuns: pins,
  });
  const run40Opts = (micros = 1_780_528, pins = dev5PinnedRuns) => ({
    dev5Auth: { branch: dev5Authorized.branch, number: 40, micros },
    dev5PinnedTimeoutRun: dev5PinnedTimeoutRun35,
    dev5PinnedReceiptRuns: pins,
  });
  const run41Opts = (micros = 2_530_528, pins = dev5PinnedRuns) => ({
    dev5Auth: { branch: dev5Authorized.branch, number: 41, micros },
    dev5PinnedTimeoutRun: dev5PinnedTimeoutRun35,
    dev5PinnedReceiptRuns: pins,
    dev5PinnedZeroSpend: dev5PinnedZeroSpendRuns,
  });
  const reject = (label, fn, expected) => {
    assert.throws(fn, (err) => err.message === expected, label);
  };
  const missing = () => null;
  const fixture = {
    dev5Auth: { branch: dev5Authorized.branch, number: 36, micros: 0 },
  };
  const simulate = (read = missing, jobs = () => ctx.job35) =>
    priorSpend(ctx.env36, ctx.prior35, read, jobs, fixture);
  const hypothetical = (fields) => () => ({
    candidate_sha: ctx.run35.headSha,
    run_id: String(ctx.run35.databaseId),
    sim_channel: "full_booking",
    mode: "full_booking",
    passed: false,
    calls: [],
    prior_micros: 0,
    run_micros: null,
    cumulative_micros: null,
    stage: "deadline",
    ...fields,
  });

  // Hypothetical Run #39 accepts pinned Run #35 (800,000 estimate) + pinned Run #36
  // (184,427 exact receipt) + pinned Run #37 (200,000 upper bound) + pinned Run #38
  // (200,000 upper bound, cumulative 1,384,427), via both live and saved fallback.
  assert.equal(
    rawPriorSpend(
      env39,
      prior38,
      (r) =>
        r.number === 36
          ? run36Bytes
          : r.number === 37
            ? run37Bytes
            : r.number === 38
              ? run38Bytes
              : null,
      () => ctx.job35,
      undefined,
      run39Opts(),
    ),
    1_384_427,
  );
  assert.equal(
    rawPriorSpend(
      env39,
      prior38,
      missing,
      () => ctx.job35,
      undefined,
      run39Opts(),
    ),
    1_384_427,
  );
  // Tampered Run #35, #36, #37, or #38 metadata/bytes fail closed.
  reject(
    "tampered_pinned_run35",
    () =>
      rawPriorSpend(
        env39,
        [
          ...ctx.archive,
          { ...ctx.run35, headSha: "d".repeat(40) },
          run36,
          run37,
          run38,
        ],
        missing,
        () => ctx.job35,
        undefined,
        run39Opts(),
      ),
    "budget_receipt_invalid",
  );
  reject(
    "tampered_pinned_run36_sha",
    () =>
      rawPriorSpend(
        env39,
        [...ctx.prior35, { ...run36, headSha: "e".repeat(40) }, run37, run38],
        missing,
        () => ctx.job35,
        undefined,
        run39Opts(),
      ),
    "budget_history_invalid",
  );
  reject(
    "tampered_pinned_run36_id",
    () =>
      rawPriorSpend(
        env39,
        [
          ...ctx.prior35,
          { ...run36, databaseId: run36.databaseId + 1 },
          run37,
          run38,
        ],
        missing,
        () => ctx.job35,
        undefined,
        run39Opts(),
      ),
    "budget_history_invalid",
  );
  reject(
    "tampered_pinned_run36_conclusion",
    () =>
      rawPriorSpend(
        env39,
        [...ctx.prior35, { ...run36, conclusion: "success" }, run37, run38],
        missing,
        () => ctx.job35,
        undefined,
        run39Opts(),
      ),
    "budget_history_invalid",
  );
  reject(
    "tampered_pinned_run36_bytes",
    () =>
      rawPriorSpend(
        env39,
        prior38,
        (r) =>
          r.number === 36
            ? Buffer.concat([run36Bytes, Buffer.from(" ")])
            : null,
        () => ctx.job35,
        undefined,
        run39Opts(),
      ),
    "budget_receipt_invalid",
  );
  reject(
    "tampered_pinned_run37_sha",
    () =>
      rawPriorSpend(
        env39,
        [...prior36, { ...run37, headSha: "f".repeat(40) }, run38],
        missing,
        () => ctx.job35,
        undefined,
        run39Opts(),
      ),
    "budget_history_invalid",
  );
  reject(
    "tampered_pinned_run37_id",
    () =>
      rawPriorSpend(
        env39,
        [...prior36, { ...run37, databaseId: run37.databaseId + 1 }, run38],
        missing,
        () => ctx.job35,
        undefined,
        run39Opts(),
      ),
    "budget_history_invalid",
  );
  reject(
    "tampered_pinned_run37_bytes",
    () =>
      rawPriorSpend(
        env39,
        prior38,
        (r) =>
          r.number === 37
            ? Buffer.concat([run37Bytes, Buffer.from(" ")])
            : null,
        () => ctx.job35,
        undefined,
        run39Opts(),
      ),
    "budget_receipt_invalid",
  );
  reject(
    "tampered_pinned_run38_sha",
    () =>
      rawPriorSpend(
        env39,
        [...prior37, { ...run38, headSha: "c".repeat(40) }],
        missing,
        () => ctx.job35,
        undefined,
        run39Opts(),
      ),
    "budget_history_invalid",
  );
  reject(
    "tampered_pinned_run38_id",
    () =>
      rawPriorSpend(
        env39,
        [...prior37, { ...run38, databaseId: run38.databaseId + 1 }],
        missing,
        () => ctx.job35,
        undefined,
        run39Opts(),
      ),
    "budget_history_invalid",
  );
  reject(
    "tampered_pinned_run38_branch",
    () =>
      rawPriorSpend(
        env39,
        [
          ...prior37,
          { ...run38, headBranch: "gemini/voice-e2e-live-provider-001-dev-5" },
        ],
        missing,
        () => ctx.job35,
        undefined,
        run39Opts(),
      ),
    "budget_history_invalid",
  );
  reject(
    "tampered_pinned_run38_conclusion",
    () =>
      rawPriorSpend(
        env39,
        [...prior37, { ...run38, conclusion: "success" }],
        missing,
        () => ctx.job35,
        undefined,
        run39Opts(),
      ),
    "budget_history_invalid",
  );
  reject(
    "tampered_pinned_run38_bytes",
    () =>
      rawPriorSpend(
        env39,
        prior38,
        (r) =>
          r.number === 38
            ? Buffer.concat([run38Bytes, Buffer.from(" ")])
            : null,
        () => ctx.job35,
        undefined,
        run39Opts(),
      ),
    "budget_receipt_invalid",
  );
  reject(
    "missing_pinned_run38_live_and_saved",
    () =>
      rawPriorSpend(
        env39,
        prior38,
        missing,
        () => ctx.job35,
        () => null,
        run39Opts(),
      ),
    "budget_receipt_invalid",
  );
  reject(
    "missing_pinned_run36_live_and_saved",
    () =>
      rawPriorSpend(
        env39,
        prior38,
        missing,
        () => ctx.job35,
        () => null,
        run39Opts(),
      ),
    "budget_receipt_invalid",
  );
  // Fabricated Run #38 receipt masquerading as metered bill, passed, without
  // budget_stop, or with altered prior_micros must fail closed even when pinned
  // hash matches the fabricated bytes.
  for (const [label, patch] of [
    ["fabricated_run38_metered_amount", { run_micros: 200_000 }],
    ["fabricated_run38_passed", { passed: true }],
    [
      "fabricated_run38_no_budget_stop",
      { calls: [{ ...run38Json.calls[0], budget_stop: false }] },
    ],
    ["fabricated_run38_wrong_prior_micros", { prior_micros: 1_184_426 }],
  ]) {
    const forgedBytes = Buffer.from(JSON.stringify({ ...run38Json, ...patch }));
    const forgedHash = createHash("sha256").update(forgedBytes).digest("hex");
    reject(
      label,
      () =>
        rawPriorSpend(
          env39,
          prior38,
          (r) => (r.number === 38 ? forgedBytes : null),
          () => ctx.job35,
          undefined,
          run39Opts(1_384_427, [
            dev5PinnedRun36,
            dev5PinnedRun37,
            { ...dev5PinnedRun38, receipt: forgedHash },
          ]),
        ),
      "budget_receipt_invalid",
    );
  }
  // Wrong amount checks (auth total and pin prior_micros).
  for (const badTotal of [1_184_427, 1_384_426, 1_384_428]) {
    reject(
      `wrong_total_${badTotal}`,
      () =>
        rawPriorSpend(
          env39,
          prior38,
          missing,
          () => ctx.job35,
          undefined,
          run39Opts(badTotal),
        ),
      "budget_spend_mismatch",
    );
  }
  reject(
    "wrong_pin_prior_micros",
    () =>
      rawPriorSpend(
        env39,
        prior38,
        missing,
        () => ctx.job35,
        undefined,
        run39Opts(1_384_427, [
          dev5PinnedRun36,
          dev5PinnedRun37,
          { ...dev5PinnedRun38, prior_micros: 1_184_426 },
        ]),
      ),
    "budget_spend_mismatch",
  );
  // Duplicate accounting checks.
  reject(
    "duplicate_run38_appended",
    () =>
      rawPriorSpend(
        env39,
        [...prior38, run38],
        missing,
        () => ctx.job35,
        undefined,
        run39Opts(),
      ),
    "budget_history_missing",
  );
  reject(
    "duplicate_run38_replacing_37",
    () =>
      rawPriorSpend(
        env39,
        [...prior36, run38, run38],
        missing,
        () => ctx.job35,
        undefined,
        run39Opts(),
      ),
    "budget_history_invalid",
  );
  reject(
    "duplicate_run38_database_id_on_39",
    () =>
      rawPriorSpend(
        env40,
        [...prior38, { ...run38, number: 39 }],
        missing,
        () => ctx.job35,
        undefined,
        {
          dev5Auth: {
            branch: dev5Authorized.branch,
            number: 40,
            micros: 1_384_427,
          },
          dev5PinnedTimeoutRun: dev5PinnedTimeoutRun35,
          dev5PinnedReceiptRuns: dev5PinnedRuns,
        },
      ),
    "budget_history_invalid",
  );
  reject(
    "duplicate_run38_pin_entry",
    () =>
      rawPriorSpend(
        env39,
        prior38,
        missing,
        () => ctx.job35,
        undefined,
        run39Opts(1_384_427, [...dev5PinnedRuns, dev5PinnedRun38]),
      ),
    "budget_history_invalid",
  );
  // Closed Runs #36/#37/#38/#39 and next Run #41 are ALL unauthorized by default.
  // Authorized Run #40 resolves to 1,780,528 micros by default (live & saved).
  assert.equal(
    rawPriorSpend(
      env40,
      prior39,
      (r) =>
        r.number === 36
          ? run36Bytes
          : r.number === 37
            ? run37Bytes
            : r.number === 38
              ? run38Bytes
              : r.number === 39
                ? run39Bytes
                : null,
      () => ctx.job35,
      undefined,
      run40Opts(),
    ),
    1_780_528,
  );
  assert.equal(
    rawPriorSpend(
      env40,
      prior39,
      missing,
      () => ctx.job35,
      undefined,
      run40Opts(),
    ),
    1_780_528,
  );
  reject(
    "tampered_pinned_run39_sha",
    () =>
      rawPriorSpend(
        env40,
        [...prior38, { ...run39, headSha: "b".repeat(40) }],
        missing,
        () => ctx.job35,
        undefined,
        run40Opts(),
      ),
    "budget_history_invalid",
  );
  reject(
    "tampered_pinned_run39_id",
    () =>
      rawPriorSpend(
        env40,
        [...prior38, { ...run39, databaseId: run39.databaseId + 1 }],
        missing,
        () => ctx.job35,
        undefined,
        run40Opts(),
      ),
    "budget_history_invalid",
  );
  reject(
    "tampered_pinned_run39_branch",
    () =>
      rawPriorSpend(
        env40,
        [
          ...prior38,
          { ...run39, headBranch: "gemini/voice-e2e-live-provider-001-dev-5" },
        ],
        missing,
        () => ctx.job35,
        undefined,
        run40Opts(),
      ),
    "budget_history_invalid",
  );
  reject(
    "tampered_pinned_run39_conclusion",
    () =>
      rawPriorSpend(
        env40,
        [...prior38, { ...run39, conclusion: "success" }],
        missing,
        () => ctx.job35,
        undefined,
        run40Opts(),
      ),
    "budget_history_invalid",
  );
  reject(
    "tampered_pinned_run39_bytes",
    () =>
      rawPriorSpend(
        env40,
        prior39,
        (r) =>
          r.number === 39
            ? Buffer.concat([run39Bytes, Buffer.from(" ")])
            : null,
        () => ctx.job35,
        undefined,
        run40Opts(),
      ),
    "budget_receipt_invalid",
  );
  reject(
    "missing_pinned_run39_live_and_saved",
    () =>
      rawPriorSpend(
        env40,
        prior39,
        missing,
        () => ctx.job35,
        () => null,
        run40Opts(),
      ),
    "budget_receipt_invalid",
  );
  reject(
    "wrong_run39_pin_prior_micros",
    () =>
      rawPriorSpend(
        env40,
        prior39,
        missing,
        () => ctx.job35,
        undefined,
        run40Opts(1_780_528, [
          dev5PinnedRun36,
          dev5PinnedRun37,
          dev5PinnedRun38,
          { ...dev5PinnedRun39, prior_micros: 1_384_426 },
        ]),
      ),
    "budget_spend_mismatch",
  );
  reject(
    "duplicate_run39_pin_entry",
    () =>
      rawPriorSpend(
        env40,
        prior39,
        missing,
        () => ctx.job35,
        undefined,
        run40Opts(1_780_528, [...dev5PinnedRuns, dev5PinnedRun39]),
      ),
    "budget_history_invalid",
  );
  // Closed Runs #36..#40 and next Run #42 are ALL unauthorized by default.
  // Authorized Run #41 resolves to 2,530,528 micros by default (live & saved).
  assert.equal(
    rawPriorSpend(
      env41,
      prior40,
      (r) =>
        r.number === 36
          ? run36Bytes
          : r.number === 37
            ? run37Bytes
            : r.number === 38
              ? run38Bytes
              : r.number === 39
                ? run39Bytes
                : r.number === 40
                  ? run40Bytes
                  : null,
      () => ctx.job35,
      undefined,
      run41Opts(),
    ),
    2_530_528,
  );
  assert.equal(
    rawPriorSpend(
      env41,
      prior40,
      missing,
      () => ctx.job35,
      undefined,
      run41Opts(),
    ),
    2_530_528,
  );
  reject(
    "tampered_pinned_run40_sha",
    () =>
      rawPriorSpend(
        env41,
        [...prior39, { ...run40, headSha: "b".repeat(40) }],
        missing,
        () => ctx.job35,
        undefined,
        run41Opts(),
      ),
    "budget_history_invalid",
  );
  reject(
    "tampered_pinned_run40_id",
    () =>
      rawPriorSpend(
        env41,
        [...prior39, { ...run40, databaseId: run40.databaseId + 1 }],
        missing,
        () => ctx.job35,
        undefined,
        run41Opts(),
      ),
    "budget_history_invalid",
  );
  reject(
    "tampered_pinned_run40_bytes",
    () =>
      rawPriorSpend(
        env41,
        prior40,
        (r) =>
          r.number === 40
            ? Buffer.concat([run40Bytes, Buffer.from(" ")])
            : null,
        () => ctx.job35,
        undefined,
        run41Opts(),
      ),
    "budget_receipt_invalid",
  );
  reject(
    "missing_pinned_run40_live_and_saved",
    () =>
      rawPriorSpend(
        env41,
        prior40,
        missing,
        () => ctx.job35,
        () => null,
        run41Opts(),
      ),
    "budget_receipt_invalid",
  );
  reject(
    "wrong_run40_pin_prior_micros",
    () =>
      rawPriorSpend(
        env41,
        prior40,
        missing,
        () => ctx.job35,
        undefined,
        run41Opts(2_530_528, [
          dev5PinnedRun36,
          dev5PinnedRun37,
          dev5PinnedRun38,
          dev5PinnedRun39,
          { ...dev5PinnedRun40, prior_micros: 1_780_527 },
        ]),
      ),
    "budget_spend_mismatch",
  );
  reject(
    "duplicate_run40_pin_entry",
    () =>
      rawPriorSpend(
        env41,
        prior40,
        missing,
        () => ctx.job35,
        undefined,
        run41Opts(2_530_528, [...dev5PinnedRuns, dev5PinnedRun40]),
      ),
    "budget_history_invalid",
  );
  // Fabricated Run #40 receipt with metered amount, passed, missing budget_stop,
  // or missing usage_flush_failed must fail closed even if pinned hash matches.
  for (const [label, patch] of [
    ["fabricated_run40_metered_amount", { run_micros: 750_000 }],
    ["fabricated_run40_passed", { passed: true }],
    [
      "fabricated_run40_no_budget_stop",
      { calls: [{ ...run40Json.calls[0], budget_stop: false }] },
    ],
    [
      "fabricated_run40_no_usage_flush_failed",
      {
        calls: [
          {
            ...run40Json.calls[0],
            diagnostics: {
              ...run40Json.calls[0].diagnostics,
              usage_flush_failed: false,
            },
          },
        ],
      },
    ],
  ]) {
    const forgedBytes = Buffer.from(JSON.stringify({ ...run40Json, ...patch }));
    const forgedHash = createHash("sha256").update(forgedBytes).digest("hex");
    reject(
      label,
      () =>
        rawPriorSpend(
          env41,
          prior40,
          (r) => (r.number === 40 ? forgedBytes : null),
          () => ctx.job35,
          undefined,
          run41Opts(2_530_528, [
            dev5PinnedRun36,
            dev5PinnedRun37,
            dev5PinnedRun38,
            dev5PinnedRun39,
            { ...dev5PinnedRun40, receipt: forgedHash },
          ]),
        ),
      "budget_receipt_invalid",
    );
  }
  reject(
    "old_run_36",
    () => rawPriorSpend(ctx.env36, ctx.prior35, missing, () => ctx.job35),
    "budget_run_unauthorized",
  );
  reject(
    "old_run_37",
    () => rawPriorSpend(env37, prior36, missing, () => ctx.job35),
    "budget_run_unauthorized",
  );
  reject(
    "closed_run_38",
    () => rawPriorSpend(env38, prior37, missing, () => ctx.job35),
    "budget_run_unauthorized",
  );
  reject(
    "closed_run_39",
    () => rawPriorSpend(env39, prior38, missing, () => ctx.job35),
    "budget_run_unauthorized",
  );
  reject(
    "closed_run_40",
    () => rawPriorSpend(env40, prior39, missing, () => ctx.job35),
    "budget_run_unauthorized",
  );
  assert.equal(
    rawPriorSpend(
      env41,
      prior40,
      missing,
      () => ctx.job35,
      undefined,
      run41Opts(),
    ),
    2_530_528,
  );
  reject(
    "closed_run_41",
    () => rawPriorSpend(env41, prior40, missing, () => ctx.job35),
    "budget_run_unauthorized",
  );
  reject(
    "closed_run_60",
    () =>
      priorSpend(
        { ...env41, GITHUB_RUN_NUMBER: "60" },
        prior40,
        () => assert.fail(),
        () => assert.fail(),
      ),
    "budget_run_unauthorized",
  );
  reject(
    "unapproved_next_62",
    () =>
      priorSpend(
        { ...env41, GITHUB_RUN_NUMBER: "62" },
        prior40,
        () => assert.fail(),
        () => assert.fail(),
      ),
    "budget_run_unauthorized",
  );
  reject(
    "unapproved_next_42",
    () =>
      priorSpend(
        env42,
        prior40,
        () => assert.fail(),
        () => assert.fail(),
      ),
    "budget_run_unauthorized",
  );
  // Verify Run #60 receipt pin integrity and Run #61 recomputation with explicit auth.
  const run60Bytes = gunzipSync(
    readFileSync(join(HERE, "receipts", `${dev5PinnedRun60.id}.json.gz`)),
  );
  assert.equal(
    createHash("sha256").update(run60Bytes).digest("hex"),
    dev5PinnedRun60.receipt,
  );
  const run41Bytes = gunzipSync(
    readFileSync(join(HERE, "receipts", `${dev5PinnedRun41.id}.json.gz`)),
  );
  const skippedJob = [
    {
      name: "B02, B03 and C01+B04 (ARI loopback, Vertex and private PostGIS)",
      conclusion: "skipped",
      steps: [],
    },
  ];
  const run41 = {
    number: 41,
    databaseId: dev5PinnedRun41.id,
    headSha: dev5PinnedRun41.sha,
    headBranch: dev5PinnedRun41.branch,
    conclusion: dev5PinnedRun41.conclusion,
    attempt: 1,
    status: "completed",
    event: "pull_request",
  };
  const run42 = {
    number: 42,
    databaseId: dev5PinnedZeroSpendRun42.id,
    headSha: dev5PinnedZeroSpendRun42.sha,
    headBranch: dev5PinnedZeroSpendRun42.branch,
    conclusion: dev5PinnedZeroSpendRun42.conclusion,
    attempt: 1,
    status: "completed",
    event: "pull_request",
  };
  const skippedRuns43to59 = Array.from({ length: 17 }, (_, idx) => ({
    number: 43 + idx,
    databaseId: 52900000000 + idx,
    headSha: "1".repeat(40),
    headBranch: dev5Authorized.branch,
    conclusion: "success",
    attempt: 1,
    status: "completed",
    event: "pull_request",
  }));
  const run60 = {
    number: 60,
    databaseId: dev5PinnedRun60.id,
    headSha: dev5PinnedRun60.sha,
    headBranch: dev5PinnedRun60.branch,
    conclusion: dev5PinnedRun60.conclusion,
    attempt: 1,
    status: "completed",
    event: "pull_request",
  };
  const prior60 = [...prior40, run41, run42, ...skippedRuns43to59, run60];
  const env61 = { ...env41, GITHUB_RUN_NUMBER: "61" };
  const receipt60Lookup = (r) => {
    if (r.number === 41) return run41Bytes;
    if (r.number === 60) return run60Bytes;
    return null;
  };
  const run61Opts = (micros = 3_468_359, pins = dev5PinnedRuns) => ({
    dev5Auth: { number: 61, branch: dev5Authorized.branch, micros },
    dev5PinnedTimeoutRun: dev5PinnedTimeoutRun35,
    dev5PinnedReceiptRuns: pins,
    dev5PinnedZeroSpend: dev5PinnedZeroSpendRuns,
  });
  assert.equal(
    rawPriorSpend(
      env61,
      prior60,
      receipt60Lookup,
      () => skippedJob,
      undefined,
      run61Opts(),
    ),
    3_468_359,
  );
  for (const badMicros of [3_468_358, 3_468_360]) {
    reject(
      `run61_bad_micros_${badMicros}`,
      () =>
        rawPriorSpend(
          env61,
          prior60,
          receipt60Lookup,
          () => skippedJob,
          undefined,
          run61Opts(badMicros),
        ),
      "budget_spend_mismatch",
    );
  }
  reject(
    "run61_tampered_run60_sha",
    () =>
      rawPriorSpend(
        env61,
        [...prior60.slice(0, -1), { ...run60, headSha: "f".repeat(40) }],
        receipt60Lookup,
        () => skippedJob,
        undefined,
        run61Opts(),
      ),
    "budget_history_invalid",
  );
  reject(
    "run61_tampered_run60_id",
    () =>
      rawPriorSpend(
        env61,
        [...prior60.slice(0, -1), { ...run60, databaseId: run60.databaseId + 1 }],
        receipt60Lookup,
        () => skippedJob,
        undefined,
        run61Opts(),
      ),
    "budget_history_invalid",
  );
  reject(
    "run61_tampered_run60_branch",
    () =>
      rawPriorSpend(
        env61,
        [
          ...prior60.slice(0, -1),
          { ...run60, headBranch: "gemini/voice-e2e-live-provider-001-dev-5" },
        ],
        receipt60Lookup,
        () => skippedJob,
        undefined,
        run61Opts(),
      ),
    "budget_history_invalid",
  );
  reject(
    "run61_corrupted_run60_receipt",
    () =>
      rawPriorSpend(
        env61,
        prior60,
        (r) => (r.number === 60 ? Buffer.from("{}") : receipt60Lookup(r)),
        () => skippedJob,
        undefined,
        run61Opts(),
      ),
    "budget_receipt_invalid",
  );
  reject(
    "run61_missing_run60_receipt",
    () =>
      rawPriorSpend(
        env61,
        prior60,
        (r) => (r.number === 60 ? null : receipt60Lookup(r)),
        () => skippedJob,
        () => null,
        run61Opts(),
      ),
    "budget_receipt_invalid",
  );
  reject(
    "run61_wrong_branch",
    () =>
      rawPriorSpend(
        { ...env61, GITHUB_HEAD_REF: "other/voice-e2e-live-provider-001-dev-5" },
        prior60,
        receipt60Lookup,
        () => skippedJob,
        undefined,
        run61Opts(),
      ),
    "budget_run_unauthorized",
  );
  // Default dev5Authorized (number: 61, micros: 3_468_359) positive & rejections.
  assert.equal(
    rawPriorSpend(env61, prior60, receipt60Lookup, () => skippedJob),
    3_468_359,
  );
  reject(
    "default_run61_wrong_branch_other",
    () =>
      rawPriorSpend(
        { ...env61, GITHUB_HEAD_REF: "other/voice-e2e-live-provider-001-dev-5" },
        prior60,
        receipt60Lookup,
        () => skippedJob,
      ),
    "budget_run_unauthorized",
  );
  reject(
    "default_run61_wrong_branch_gemini",
    () =>
      rawPriorSpend(
        { ...env61, GITHUB_HEAD_REF: "gemini/voice-e2e-live-provider-001-dev-5" },
        prior60,
        receipt60Lookup,
        () => skippedJob,
      ),
    "budget_run_unauthorized",
  );
  reject(
    "default_run61_wrong_number_60",
    () =>
      rawPriorSpend(
        { ...env61, GITHUB_RUN_NUMBER: "60" },
        prior60,
        receipt60Lookup,
        () => skippedJob,
      ),
    "budget_run_unauthorized",
  );
  reject(
    "default_run61_wrong_number_62",
    () =>
      rawPriorSpend(
        { ...env61, GITHUB_RUN_NUMBER: "62" },
        prior60,
        receipt60Lookup,
        () => skippedJob,
      ),
    "budget_run_unauthorized",
  );
  reject(
    "default_run61_second_attempt",
    () =>
      rawPriorSpend(
        { ...env61, GITHUB_RUN_ATTEMPT: "2" },
        prior60,
        receipt60Lookup,
        () => skippedJob,
      ),
    "budget_exhausted",
  );
  reject(
    "default_run61_missing_run60_receipt",
    () =>
      rawPriorSpend(
        env61,
        prior60,
        (r) => (r.number === 60 ? null : receipt60Lookup(r)),
        () => skippedJob,
        () => null,
      ),
    "budget_receipt_invalid",
  );
  reject(
    "default_run61_taipei_midnight_too_close",
    () =>
      evaluatePaidGate(
        {
          NEEDS_RUN: "true",
          PR_DRAFT: "true",
          GITHUB_RUN_NUMBER: "61",
          GITHUB_HEAD_REF: dev5Authorized.branch,
        },
        {
          checkHistoryFn: () => 3_468_359,
          assertMidnightFn: () =>
            assertTaipeiMidnightMargin(Date.parse("2027-01-01T15:25:00Z")),
        },
      ),
    "taipei_midnight_window_too_close",
  );
  // Run #61 per-call budget ceiling from 3_468_359 (spent + 750_000 <= 4_500_000).
  assert.equal(authorizeBudget(61, 1, 3_468_359, { policy: DEV5_POLICY }), 3_468_359);
  assert.equal(
    authorizeCallBudget(3_468_359, { policy: DEV5_POLICY }),
    3_468_359,
  );
  assert.equal(
    authorizeCallBudget(3_468_359 + 281_641, { policy: DEV5_POLICY }),
    3_750_000,
  );
  assert.throws(
    () => authorizeCallBudget(3_468_359 + 281_642, { policy: DEV5_POLICY }),
    /budget_exhausted/,
  );
  assert.throws(
    () => authorizeCallBudget(3_468_359 + 290_822, { policy: DEV5_POLICY }),
    /budget_exhausted/,
  );
  assert.throws(
    () => authorizeBudget(61, 1, 3_750_001, { policy: DEV5_POLICY }),
    /budget_exhausted/,
  );
  reject(
    "run61_tampered_run60_micros_pin",
    () =>
      rawPriorSpend(
        env61,
        prior60,
        receipt60Lookup,
        () => skippedJob,
        undefined,
        {
          ...run61Opts(3_750_001, [
            ...dev5PinnedRuns.slice(0, -1),
            {
              ...dev5PinnedRun60,
              micros: 487_546 + (3_750_001 - 3_468_359),
              cumulative_micros: 3_750_001,
            },
          ]),
        },
      ),
    "budget_receipt_invalid",
  );
  reject(
    "second_attempt",
    () =>
      priorSpend(
        { ...env41, GITHUB_RUN_ATTEMPT: "2" },
        prior40,
        missing,
        () => ctx.job35,
        run41Opts(),
      ),
    "budget_exhausted",
  );
  // Unpinned run with Run #40's exact null-cost / budget_stop receipt MUST fail closed!
  reject(
    "unknown_unpinned_run41_with_run40_null_receipt",
    () =>
      rawPriorSpend(
        env42,
        [
          ...prior40,
          {
            ...run40,
            number: 41,
            databaseId: 52999999994,
          },
        ],
        (r) =>
          r.number === 41
            ? JSON.stringify({
                ...run40Json,
                run_id: "52999999994",
              })
            : null,
        () => ctx.job35,
        undefined,
        {
          dev5Auth: {
            branch: dev5Authorized.branch,
            number: 42,
            micros: 2_530_528,
          },
          dev5PinnedTimeoutRun: dev5PinnedTimeoutRun35,
          dev5PinnedReceiptRuns: [
            dev5PinnedRun36,
            dev5PinnedRun37,
            dev5PinnedRun38,
            dev5PinnedRun39,
            dev5PinnedRun40,
          ],
        },
      ),
    "budget_receipt_invalid",
  );
  // Unpinned run with Run #39's exact calls_complete:false receipt MUST fail closed!
  reject(
    "unknown_unpinned_run40_with_run39_incomplete_receipt",
    () =>
      rawPriorSpend(
        env41,
        [
          ...prior39,
          {
            ...run39,
            number: 40,
            databaseId: 52999999995,
          },
        ],
        (r) =>
          r.number === 40
            ? JSON.stringify({
                ...run39Json,
                run_id: "52999999995",
              })
            : null,
        () => ctx.job35,
        undefined,
        {
          dev5Auth: {
            branch: dev5Authorized.branch,
            number: 41,
            micros: 1_780_528,
          },
          dev5PinnedTimeoutRun: dev5PinnedTimeoutRun35,
          dev5PinnedReceiptRuns: [
            dev5PinnedRun36,
            dev5PinnedRun37,
            dev5PinnedRun38,
            dev5PinnedRun39,
          ],
        },
      ),
    "budget_receipt_invalid",
  );
  // Unpinned run with Run #38's exact run_micros:null / budget_stop:true receipt MUST fail closed!
  reject(
    "unknown_unpinned_run39_with_run38_null_receipt",
    () =>
      rawPriorSpend(
        env40,
        [
          ...prior38,
          {
            ...run38,
            number: 39,
            databaseId: 52999999997,
          },
        ],
        (r) =>
          r.number === 39
            ? JSON.stringify({
                ...run38Json,
                run_id: "52999999997",
              })
            : null,
        () => ctx.job35,
        undefined,
        {
          dev5Auth: {
            branch: dev5Authorized.branch,
            number: 40,
            micros: 1_384_427,
          },
          dev5PinnedTimeoutRun: dev5PinnedTimeoutRun35,
          dev5PinnedReceiptRuns: [
            dev5PinnedRun36,
            dev5PinnedRun37,
            dev5PinnedRun38,
          ],
        },
      ),
    "budget_receipt_invalid",
  );
  // Unpinned run with no receipt and no skipped job MUST fail closed!
  reject(
    "unknown_unpinned_run39_missing_receipt",
    () =>
      rawPriorSpend(
        env40,
        [
          ...prior38,
          {
            ...run38,
            number: 39,
            databaseId: 52999999996,
          },
        ],
        missing,
        () => [],
        undefined,
        {
          dev5Auth: {
            branch: dev5Authorized.branch,
            number: 40,
            micros: 1_384_427,
          },
          dev5PinnedTimeoutRun: dev5PinnedTimeoutRun35,
          dev5PinnedReceiptRuns: [
            dev5PinnedRun36,
            dev5PinnedRun37,
            dev5PinnedRun38,
          ],
        },
      ),
    "budget_receipt_invalid",
  );
  // Unpinned run with Run #37's exact run_micros:null receipt MUST still fail closed!
  reject(
    "unpinned_run37_null_micros",
    () =>
      rawPriorSpend(
        { ...env38, GITHUB_RUN_NUMBER: "39" },
        [
          ...prior36,
          run37,
          {
            ...run37,
            number: 38,
            databaseId: 52999999998,
          },
        ],
        (r) =>
          r.number === 38
            ? JSON.stringify({
                ...JSON.parse(run37Bytes.toString("utf8")),
                run_id: "52999999998",
              })
            : r.number === 36
              ? run36Bytes
              : r.number === 37
                ? run37Bytes
                : null,
        () => ctx.job35,
        undefined,
        {
          dev5Auth: { branch: dev5Authorized.branch, number: 39, micros: 0 },
          dev5PinnedTimeoutRun: dev5PinnedTimeoutRun35,
          dev5PinnedReceiptRuns: [dev5PinnedRun36, dev5PinnedRun37],
        },
      ),
    "budget_receipt_invalid",
  );
  // Unpinned run with Run #36's exact calls_complete:false receipt MUST still fail closed!
  reject(
    "unpinned_run36_calls_incomplete",
    () =>
      rawPriorSpend(
        { ...env37, GITHUB_RUN_NUMBER: "38" },
        [
          ...ctx.prior35,
          run36,
          {
            ...run36,
            number: 37,
            databaseId: 52999999999,
          },
        ],
        (r) =>
          r.number === 37
            ? JSON.stringify({
                ...JSON.parse(run36Bytes.toString("utf8")),
                run_id: "52999999999",
              })
            : r.number === 36
              ? run36Bytes
              : null,
        () => ctx.job35,
        undefined,
        {
          dev5Auth: { branch: dev5Authorized.branch, number: 38, micros: 0 },
          dev5PinnedTimeoutRun: dev5PinnedTimeoutRun35,
          dev5PinnedReceiptRuns: [dev5PinnedRun36],
        },
      ),
    "budget_receipt_invalid",
  );
  reject(
    "actual_job_without_receipt",
    () => simulate(),
    "budget_receipt_invalid",
  );
  reject(
    "no_job_data",
    () => simulate(missing, () => []),
    "budget_receipt_invalid",
  );
  reject(
    "unknown_total_deadline",
    () => simulate(hypothetical({})),
    "budget_receipt_invalid",
  );
  reject(
    "incorrect_zero_deadline",
    () => simulate(hypothetical({ run_micros: 0, cumulative_micros: 0 })),
    "budget_receipt_invalid",
  );
  reject(
    "incorrect_zero_during_calls",
    () =>
      simulate(
        hypothetical({ stage: "calls", run_micros: 0, cumulative_micros: 0 }),
      ),
    "budget_receipt_invalid",
  );
  reject(
    "no_prefix_finished",
    () => simulate(hypothetical({ stage: "finished" })),
    "budget_receipt_invalid",
  );

  // Additional defense-in-depth checks on finished with calls_complete: false or null micros
  const sample = usageSample({ promptTokenCount: 100, totalTokenCount: 120 });
  const oneCall = [
    {
      ...profile,
      scenario: "B02",
      candidate_sha: ctx.run35.headSha,
      geo_micros: 0,
      connections: 1,
      usage: [{ socket: 1, ...sample }],
    },
  ];
  reject(
    "finished_calls_incomplete",
    () =>
      simulate(
        hypothetical({
          stage: "finished",
          calls: oneCall,
          calls_complete: false,
          run_micros: sample.micros,
          cumulative_micros: sample.micros,
        }),
      ),
    "budget_receipt_invalid",
  );
  reject(
    "finished_null_micros",
    () =>
      simulate(
        hypothetical({
          stage: "finished",
          calls: oneCall,
          run_micros: null,
          cumulative_micros: null,
        }),
      ),
    "budget_receipt_invalid",
  );

  // 4 collect.py bad-source refusals (must not write receipt.json)
  const baseRow = {
    ...IDENTITY,
    stage: "deadline",
    passed: false,
    calls: [],
    calls_complete: false,
    run_micros: null,
    cumulative_micros: null,
  };
  for (const [label, rows] of [
    ["empty", []],
    ["duplicate", [baseRow, baseRow]],
    ["wrong_run_id", [{ ...baseRow, run_id: "90002" }]],
    ["wrong_sha", [{ ...baseRow, candidate_sha: "c".repeat(40) }]],
  ]) {
    const res = await runCollect(rows);
    assert.notEqual(res.code, 0, label);
    assert.equal(res.saved, false, label);
  }
});

test("entry.sh stalling initdb emits exactly one deadline receipt on stdout, kills initdb, and removes temp dir", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dev5-entry-"));
  const fakeBin = join(dir, "bin");
  const fakeTmp = join(dir, "tmp");
  const initPidFile = join(dir, "initdb.pid");
  mkdirSync(fakeBin, { mode: 0o755 });
  mkdirSync(fakeTmp, { mode: 0o700 });
  writeFileSync(
    join(fakeBin, "initdb"),
    `#!/usr/bin/env bash\ntrap '' TERM\necho $$ > "${initPidFile}"\nwhile true; do sleep 1; done\n`,
    { mode: 0o755 },
  );
  writeFileSync(join(fakeBin, "pg_ctl"), "#!/usr/bin/env bash\nexit 0\n", {
    mode: 0o755,
  });
  writeFileSync(join(fakeBin, "createdb"), "#!/usr/bin/env bash\nexit 0\n", {
    mode: 0o755,
  });
  try {
    const result = await new Promise((resolve, reject) => {
      const proc = spawn("bash", [ENTRY_SH], {
        env: baseEnv({
          PATH: `${fakeBin}:${process.env.PATH}`,
          TMPDIR: fakeTmp,
          FULL_BOOKING_OVERALL_LIMIT_MS: "300",
        }),
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      proc.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
      proc.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
      proc.once("error", reject);
      proc.once("close", (code) => resolve({ code, stdout, stderr }));
    });
    assert.equal(result.code, 1);
    assert.equal(result.stderr, "");
    const lines = result.stdout.trim().split("\n");
    assert.equal(lines.length, 1);
    assert.equal(result.stdout.includes("full_booking_exit"), false);
    const out = JSON.parse(lines[0]);
    assert.equal(out.sim_channel, "full_booking");
    assert.equal(out.stage, "deadline");
    assert.equal(out.observed_stage, "startup");
    assert.equal(out.observed_detail_stage, "postgres");
    assert.equal(out.run_micros, null);
    assert.equal(out.cumulative_micros, null);
    assert.equal(out.cleanup.temp_dir_removed, true);
    const initPid = Number(readFileSync(initPidFile, "utf8").trim());
    assert.equal(await waitForDead(initPid, 3_000), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("walkthrough/api-preload.mjs preserves stderr writes, redacts phone/bearer, and ignores unwritable log dir", async () => {
  const preloadPath = join(HERE, "walkthrough/api-preload.mjs");
  const source = readFileSync(preloadPath, "utf8");
  const dir = mkdtempSync(join(tmpdir(), "dev5-preload-"));
  const logFile = join(dir, "stand-ins.log");
  const missingFile = join(dir, "no-such-dir", "stand-ins.log");
  const makeStub = (targetLog) =>
    source
      .replace(
        'import { redirectGoogleIdentity } from "../../asterisk/isolated/google-identity.mjs";',
        "const redirectGoogleIdentity = (f) => f;",
      )
      .replace(
        'import { observeDispatch } from "./walkthrough/dispatch.mjs";',
        "const observeDispatch = () => {};",
      )
      .replace(
        'import { identityOrigin } from "./walkthrough/shared.mjs";',
        'const identityOrigin = "http://127.0.0.1:18090";',
      )
      .replace('await import("./api-preload.real.mjs");', "")
      .replace('"/tmp/walkthrough/stand-ins.log"', JSON.stringify(targetLog));
  const phone = "+886" + "912345678";
  const bearer = "Bearer " + "tok_secret_value_999";
  const runWith = (scriptPath) =>
    new Promise((resolve, reject) => {
      const proc = spawn(
        process.execPath,
        [
          "-e",
          `
          import(${JSON.stringify("file://" + scriptPath)}).then(() => {
            process.stderr.write("error ${phone} ${bearer}\\n");
            process.stderr.write(Buffer.from("failed constraint detail\\n"));
            process.stderr.write("harmless line\\n");
          });
          `,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let stderr = "";
      proc.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
      proc.once("error", reject);
      proc.once("close", (code) => resolve({ code, stderr }));
    });
  try {
    writeFileSync(join(dir, "preload-ok.mjs"), makeStub(logFile));
    writeFileSync(join(dir, "preload-missing.mjs"), makeStub(missingFile));
    const okRes = await runWith(join(dir, "preload-ok.mjs"));
    assert.equal(okRes.code, 0);
    assert.match(okRes.stderr, new RegExp(`error \\${phone} ${bearer}`));
    assert.match(okRes.stderr, /failed constraint detail/);
    assert.match(okRes.stderr, /harmless line/);
    const logged = readFileSync(logFile, "utf8");
    assert.equal(logged.includes(phone), false);
    assert.equal(logged.includes("tok_secret_value_999"), false);
    assert.match(logged, /\+886\[REDACTED\]/);
    assert.match(logged, /Bearer \[REDACTED\]/);
    assert.match(logged, /failed constraint detail/);
    assert.equal(logged.includes("harmless line"), false);

    const missingRes = await runWith(join(dir, "preload-missing.mjs"));
    assert.equal(missingRes.code, 0);
    assert.match(missingRes.stderr, /failed constraint detail/);
    assert.equal(existsSync(missingFile), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function syntheticHarness(patch = {}, status = 0) {
  const receipt = JSON.stringify({
    ...IDENTITY,
    stage: "finished",
    passed: true,
    calls_complete: true,
    prior_micros: 1,
    run_micros: 2,
    cumulative_micros: 3,
    calls: ["B02", "B03", "C01-B04"].map((scenario) => ({
      scenario,
      candidate_sha: SYNTHETIC_SHA,
      media_path: "ari_loopback",
      passed: true,
    })),
    ...patch,
  });
  return ({ env }) =>
    spawn(
      process.execPath,
      [
        "-e",
        "require('node:fs').writeFileSync(3, process.argv[1]); process.exit(Number(process.argv[2]));",
        receipt,
        String(status),
      ],
      {
        env,
        detached: true,
        stdio: ["ignore", "ignore", "ignore", "pipe", "ipc"],
      },
    );
}

async function entryFailure(options, expected) {
  const lines = [];
  const result = await superviseJob({
    env: baseEnv(),
    limitMs: 5000,
    ...fakePg(),
    spawnHarness: syntheticHarness(),
    ...options,
    writeLine: (line) => lines.push(line),
  });
  assert.equal(result.exitCode, 1);
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes("fixture_detail"));
  const record = JSON.parse(lines[0]);
  assert.equal(record.reason, expected);
  assert.equal(record.stage, "deadline");
  assert.equal(record.passed, false);
  assert.equal(record.calls_complete, false);
  assert.equal(record.run_micros, null);
  assert.equal(record.cumulative_micros, null);
  const saved = await runCollect([record]);
  assert.notEqual(saved.code, 0);
  assert.deepEqual(saved.savedJson, record);
  const ctx = buildRun35Context();
  assert.throws(
    () =>
      priorSpend(
        ctx.env36,
        ctx.prior35,
        () => ({
          ...record,
          run_id: String(ctx.run35.databaseId),
          candidate_sha: ctx.run35.headSha,
        }),
        () => ctx.job35,
        { dev5Auth: { ...dev5Authorized, number: 36, micros: 0 } },
      ),
    /^Error: budget_receipt_invalid$/,
  );
  return { result, record, lines };
}

test("outer supervisor preserves a receipt when scratch creation fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dev5-scratch-"));
  try {
    const file = join(dir, "fixture_detail");
    writeFileSync(file, "");
    await entryFailure({ env: baseEnv({ TMPDIR: file }) }, "workspace_failed");
    assert.ok(existsSync(file));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("outer supervisor handles rejected PostgreSQL startup after creating data", async () => {
  let stopped = 0;
  let scratch;
  const { record } = await entryFailure(
    {
      startPostgres: async ({ workDir }) => {
        scratch = workDir;
        mkdirSync(join(workDir, "data"));
        throw Error("fixture_detail");
      },
      stopPostgres: async ({ dataDir }) => {
        assert.equal(dataDir, join(scratch, "data"));
        stopped += 1;
        return true;
      },
    },
    "postgres_start_failed",
  );
  assert.equal(stopped, 1);
  assert.equal(record.observed_detail_stage, "postgres");
  assert.equal(existsSync(scratch), false);
});

test("outer supervisor reports synchronous harness startup errors", async () => {
  const { record } = await entryFailure(
    {
      spawnHarness() {
        throw Error("fixture_detail");
      },
    },
    "harness_start_failed",
  );
  assert.equal(record.observed_detail_stage, "authorization");
  assert.ok(record.cleanup.temp_dir_removed);
});

test("outer supervisor handles a late PostgreSQL stop without deleting active data", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dev5-late-"));
  let release;
  let fallback;
  let late = false;
  let path;
  try {
    const { lines, record } = await entryFailure(
      {
        env: baseEnv({ TMPDIR: dir }),
        cleanupLimitMs: 60,
        startPostgres: async (opts) => {
          const pg = await fakePg().startPostgres(opts);
          path = pg.dataDir;
          mkdirSync(path);
          return pg;
        },
        stopPostgres: () =>
          new Promise((resolve) => {
            release = () => resolve(true);
            fallback = setTimeout(() => {
              late = true;
              release();
            }, 1800);
          }),
      },
      "cleanup_failed",
    );
    assert.equal(late, false);
    assert.equal(record.observed_stage, "cleanup");
    assert.equal(record.cleanup.postgres_stopped, false);
    assert.equal(record.cleanup.temp_dir_removed, false);
    assert.ok(existsSync(path));
    release();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(lines.length, 1);
    assert.ok(existsSync(path));
  } finally {
    clearTimeout(fallback);
    release?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("outer supervisor refuses a successful child receipt from a different run", async () => {
  await entryFailure(
    { spawnHarness: syntheticHarness({ run_id: "90002" }) },
    "identity_mismatch",
  );
});

test("outer supervisor rejects a child claiming success with incomplete calls", async () => {
  await entryFailure(
    { spawnHarness: syntheticHarness({ calls_complete: false }) },
    "incomplete",
  );
});

test("outer supervisor never returns success when the child reports unauthorized changes", async () => {
  await entryFailure(
    {
      spawnHarness: syntheticHarness({ unauthorized_mutation_observed: true }),
    },
    "mutation_mismatch",
  );
});

test("outer supervisor retains the child exit status and accepted receipt", async () => {
  for (const status of [0, 1]) {
    const lines = [];
    const result = await superviseJob({
      env: baseEnv(),
      limitMs: 5000,
      ...fakePg(),
      spawnHarness: syntheticHarness({}, status),
      writeLine: (line) => lines.push(line),
    });
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).passed, true);
    assert.equal(result.exitCode, status);
  }
});

test("outer supervisor never starts the harness after cancellation", async () => {
  let invoked = false;
  const abort = new AbortController();
  abort.abort();
  const { record } = await entryFailure(
    {
      signal: abort.signal,
      startPostgres: async () => {
        invoked = true;
        throw Error("fixture_detail");
      },
    },
    "signal",
  );
  assert.equal(invoked, false);
  assert.equal(record.observed_detail_stage, "postgres");
});

test("outer supervisor cuts off unresponsive startup and preserves its directory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dev5-stalled-"));
  let release;
  let fallback;
  let stalled = true;
  try {
    const { record, lines } = await entryFailure(
      {
        env: baseEnv({ TMPDIR: dir }),
        limitMs: 80,
        shutdownGraceMs: 60,
        startPostgres: () =>
          new Promise((resolve) => {
            release = () => resolve({ ok: false });
            fallback = setTimeout(() => {
              stalled = false;
              release();
            }, 1800);
          }),
      },
      "overall_limit",
    );
    assert.equal(stalled, true);
    assert.equal(record.cleanup.postgres_stopped, false);
    assert.equal(record.cleanup.temp_dir_removed, false);
    release();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(lines.length, 1);
  } finally {
    clearTimeout(fallback);
    release?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("outer supervisor keeps mutation evidence from the terminal report", async () => {
  const { record } = await entryFailure(
    {
      spawnHarness: syntheticHarness({
        calls: [{ unauthorized_mutation: true }],
      }),
    },
    "mutation_mismatch",
  );
  assert.equal(record.unauthorized_mutation_observed, true);
  assert.equal(record.mutation_status, "unauthorized_observed");
});

test("outer supervisor rejects missing cost, wrong call sets, unclosed helpers, recovered calls, and incomplete stages", async () => {
  for (const fields of [
    { run_micros: null },
    { cumulative_micros: 2 },
    { stage: "deadline" },
    { calls: [] },
    {
      calls: ["B02", "B03", "C01-B04"].map((scenario, idx) => ({
        scenario,
        candidate_sha: SYNTHETIC_SHA,
        media_path: "ari_loopback",
        passed: true,
        ...(idx === 0
          ? { diagnostics: { media_killed: 1, unclosed: ["bridge"] } }
          : {}),
      })),
    },
    {
      calls: ["B02", "B03", "C01-B04"].map((scenario, idx) => ({
        scenario,
        candidate_sha: SYNTHETIC_SHA,
        media_path: "ari_loopback",
        passed: true,
        ...(idx === 0
          ? { recovered: true, first_readback_correct: false }
          : {}),
      })),
    },
    {
      calls: ["B02", "B03", "C01-B04"].map((scenario, idx) => ({
        scenario,
        candidate_sha: SYNTHETIC_SHA,
        media_path: "ari_loopback",
        passed: true,
        ...(idx === 2 ? { reservation_hold_mismatch: true } : {}),
      })),
    },
  ]) {
    await entryFailure(
      { spawnHarness: syntheticHarness(fields) },
      "incomplete",
    );
  }
});

test("closeAll bounds half-open bridge teardown after SIGKILL while unpatched close hangs", async () => {
  assert.ok(
    CHILD_KILL_TIMEOUT_MS > 15_000,
    "SIGKILL timeout must exceed worker 15s drain limit",
  );
  // Exercise closeAll directly for sync throws, rejections, never-ending promises, and clean closes.
  const started = Date.now();
  const res = await closeAll(
    {
      a: () => {
        throw Error("sync_throw");
      },
      b: async () => {
        throw Error("async_reject");
      },
      c: () => new Promise(() => {}),
      d: async () => 1,
    },
    200,
  );
  assert.deepEqual(res, ["a", "b", "c"]);
  assert.ok(Date.now() - started < 1_500);

  // Reproduce real startSipAriBridge hang on SIGKILL vs bounded closeAll vs graceful close.
  const dir = mkdtempSync(join(tmpdir(), "dev5-probe-bridge-"));
  const clientFile = join(dir, "client.mjs");
  const probeFile = join(dir, "probe.mjs");
  writeFileSync(
    clientFile,
    `const ws = new WebSocket(process.argv[2]);
ws.onopen = () => process.send("open");
ws.onmessage = () => {};
ws.onerror = () => process.exit(9);
process.on("message", (m) => {
  if (m === "graceful") { ws.onclose = () => process.exit(0); ws.close(); }
  if (m === "exit") process.exit(0);
});
`,
  );
  const bridgeUrl = new URL(
    "../../sip-to-llm-sim/pbx-sip-ari-bridge.mjs",
    import.meta.url,
  ).href;
  const cleanupUrl = new URL("./cleanup.mjs", import.meta.url).href;
  writeFileSync(
    probeFile,
    `import { fork } from "node:child_process";
import { once } from "node:events";
import { startSipAriBridge } from ${JSON.stringify(bridgeUrl)};
import { closeAll } from ${JSON.stringify(cleanupUrl)};
const cfg = { ariUsername: "booking", ariPassword: "x", stasisAppName: "drts-voice", carrierEndpointName: "e", dnis: "1" };
const sleep = (ms, v) => new Promise((r) => setTimeout(r, ms, v));
async function setup(mode) {
  const b = await startSipAriBridge(cfg);
  const c = fork(${JSON.stringify(clientFile)}, [b.ariServer.wsBaseUrl + "/ari/events?app=drts-voice&api_key=booking:x"]);
  await once(c, "message");
  await sleep(150);
  const gone = once(c, "exit");
  if (mode === "graceful") c.send(mode); else c.kill("SIGKILL");
  await gone;
  await sleep(250);
  return b;
}
const out = await Promise.all([
  (async () => {
    const b = await setup("kill");
    const r = await Promise.race([Promise.all([b.close()]).then(() => "closed"), sleep(1500, "STILL_HANGING")]);
    return { case: "original_killed", result: r };
  })(),
  (async () => {
    const b = await setup("kill");
    const r = await closeAll({ bridge: () => b.close(), proxy: () => undefined }, 400);
    return { case: "patched_killed", unclosed: r };
  })(),
  (async () => {
    const b = await setup("graceful");
    const r = await closeAll({ bridge: () => b.close() }, 1000);
    return { case: "patched_graceful", unclosed: r };
  })(),
]);
console.log(JSON.stringify(out));
process.exit(0);
`,
  );
  try {
    const stdout = await new Promise((resolve, reject) => {
      const proc = spawn(process.execPath, [probeFile], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      proc.stdout.setEncoding("utf8").on("data", (d) => (out += d));
      proc.stderr.setEncoding("utf8").on("data", (d) => (err += d));
      const late = setTimeout(() => {
        proc.kill("SIGKILL");
        reject(Error("probe_bridge_timeout"));
      }, 15_000);
      proc.once("error", (e) => {
        clearTimeout(late);
        reject(e);
      });
      proc.once("close", (code) => {
        clearTimeout(late);
        if (code !== 0) reject(Error(`probe_bridge_failed:${code}:${err}`));
        else resolve(out.trim());
      });
    });
    const rows = JSON.parse(stdout);
    const byCase = Object.fromEntries(rows.map((r) => [r.case, r]));
    assert.equal(byCase.original_killed.result, "STILL_HANGING");
    assert.deepEqual(byCase.patched_killed.unclosed, ["bridge"]);
    assert.deepEqual(byCase.patched_graceful.unclosed, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Unclosed helpers must NOT alter an order's verdict, while collect.py still refuses to pass the run.
  const b02Report = {
    scenario: "B02",
    invite: 200,
    bye: 200,
    tx: { audible: 10 },
    rx: { audible: 10, lost: false, packets: 5 },
    forwarded: 5,
    playback: {
      received_frames: 5,
      confirmation_sha256: "cf",
      proposal_sha256: "pr",
    },
    answers: { given: 1, answers: [{ start_ms: 1 }] },
    turns: [
      { branch: "b02_request", after_rx_packets: 0 },
      { branch: "confirm", after_rx_packets: 5 },
    ],
    final_session: { handoff_queued: false },
    session: { session_sha256: "sess" },
    decision: { role: "confirmation", source_count: 1 },
    connections: 2,
    first_readback_correct: true,
    recovered: false,
    diagnostics: {
      media_killed: 1,
      unclosed: ["bridge"],
      connections_by_role: { dialogue: 1, confirmation: 1 },
      tool_calls: [
        {
          tool: "respond_to_confirmation",
          accepted: true,
          role: "confirmation",
          socket: 2,
          decision: "confirm",
        },
      ],
      location_calls: [
        {
          tool: "prepare_booking",
          succeeded: true,
          pickup_ref_selected: true,
          dropoff_ref_selected: true,
        },
      ],
    },
    api: [
      { kind: "pbx_admission", status_code: 201 },
      ...[
        "resolve_location",
        "prepare_booking",
        "present_confirmation",
        "respond_to_confirmation",
      ].map((tool_name) => ({
        tool_name,
        session_sha256: "sess",
        outcome: "ok",
      })),
    ],
    tools: [
      "resolve_location",
      "prepare_booking",
      "present_confirmation",
      "respond_to_confirmation",
    ].map((toolName) => ({
      kind: "tool_call",
      toolName,
    })),
    recording: { verified: true },
    settlement: {
      recording: "completed",
      dispatch: "completed",
      order_bound: true,
    },
    consent: { connections: 0 },
    protocol_observed: true,
    usage: [{ socket: 1, input: 1, output: 1, total: 2, micros: 15 }],
    budget_stop: false,
    collector_errors: 0,
    counts: {
      orders: 1,
      jobs: 1,
      assignments: 1,
      tasks: 1,
      dispatch: 1,
      receipts: 1,
      consumed: 1,
    },
    booking: {
      timing_mode: "scheduled",
      dispatch_semantics: "reservation",
      pickup_matches_taipei: true,
      presentation_matches_db: true,
      requirements_match_proposal: true,
      qualification_matches_proposal: true,
      dispatch_qualification_matches_order: true,
      hold_status: "released",
      hold_expires_matches_release: true,
      hold_expires_matches_window_end: false,
      resource_reservations_matched: true,
      confirmation_sha256: "cf",
      proposal_sha256: "pr",
    },
    driver_acceptance: {
      accepted: true,
      order_status: "driver_accepted",
      order_version: 3,
      assignment_status: "accepted",
      task_status: "accepted",
      hold_status: "released",
      reservation_status: "occupied",
    },
  };
  assert.equal(
    verdict(b02Report, { dispatchExpectation: "immediate_offer" }),
    true,
  );
  const badCollect = await runCollect([
    {
      ...IDENTITY,
      stage: "finished",
      passed: true,
      calls_complete: true,
      prior_micros: 0,
      run_micros: 0,
      cumulative_micros: 0,
      calls: ["B02", "B03", "C01-B04"].map((scenario, idx) => ({
        scenario,
        passed: true,
        media_path: "ari_loopback",
        candidate_sha: SYNTHETIC_SHA,
        ...(idx === 0
          ? { diagnostics: { media_killed: 1, unclosed: ["bridge"] } }
          : {}),
      })),
    },
  ]);
  assert.notEqual(badCollect.code, 0);
  const recoveredCollect = await runCollect([
    {
      ...IDENTITY,
      stage: "finished",
      passed: true,
      calls_complete: true,
      prior_micros: 0,
      run_micros: 0,
      cumulative_micros: 0,
      calls: ["B02", "B03", "C01-B04"].map((scenario, idx) => ({
        scenario,
        passed: true,
        media_path: "ari_loopback",
        candidate_sha: SYNTHETIC_SHA,
        ...(idx === 0
          ? { recovered: true, first_readback_correct: false }
          : {}),
      })),
    },
  ]);
  assert.notEqual(recoveredCollect.code, 0);
});
