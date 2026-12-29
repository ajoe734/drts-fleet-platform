// Offline probes for entry-level deadline supervision, single-writer fd 3
// receipt, process-tree & PG cleanup, ledger rejection, collector refusals,
// and walkthrough/api-preload.mjs stderr redaction. Zero cloud/provider calls.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
import {
  OBSERVED_STAGES,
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
      GITHUB_HEAD_REF: run35.headBranch,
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
    number: 36,
    branch: "gemini/voice-e2e-live-provider-001-dev-5",
    micros: 2_250_000,
  });
  const ctx = buildRun35Context();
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

  // Exact pinned timed-out Run #35 charges conservative upper bound (US$2.25) for Run #36.
  assert.equal(
    priorSpend(ctx.env36, ctx.prior35, missing, () => ctx.job35),
    2_250_000,
  );
  // Tampered Run #35 SHA fails closed even with default dev5Authorized.
  reject(
    "tampered_pinned_run35",
    () =>
      priorSpend(
        ctx.env36,
        [...ctx.archive, { ...ctx.run35, headSha: "d".repeat(40) }],
        missing,
        () => ctx.job35,
      ),
    "budget_receipt_invalid",
  );

  // 8 gate35 cases (unpinned dynamic check + Run #37 unapproved_next)
  reject(
    "unapproved_next",
    () =>
      priorSpend(
        { ...ctx.env36, GITHUB_RUN_NUMBER: "37" },
        ctx.prior35,
        () => assert.fail(),
        () => assert.fail(),
      ),
    "budget_run_unauthorized",
  );
  reject(
    "second_attempt",
    () =>
      priorSpend(
        { ...ctx.env36, GITHUB_RUN_NUMBER: "36", GITHUB_RUN_ATTEMPT: "2" },
        ctx.prior35,
        missing,
        () => ctx.job35,
      ),
    "budget_exhausted",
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
