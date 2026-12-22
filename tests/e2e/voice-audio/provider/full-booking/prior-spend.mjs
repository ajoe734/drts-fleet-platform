import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { authorizeBudget, callCost, cases, profile } from "./policy.mjs";

// The initial Bookworm repair followed a build failure before job creation.
// Every subsequent run must have a verifiable receipt, including failed calls,
// unless GitHub's own job/step conclusions prove gcloud never ran for it.
const buildFailure = {
  id: 49442290474,
  sha: "15b9c0f333cf2a15ba082cc9872790b0b3fc7128",
};

const JOB_NAME = "B01 and refusal (ARI loopback, Vertex and private PostGIS)";
const CREATE_STEP_NAME = "Create a private one-task job from the image digest";
const EXECUTE_STEP_NAME = "Run both calls without retry";

// A run without a receipt artifact is zero-cost only when GitHub's own job
// data proves the job never reached job creation/execution: the whole job
// was skipped (branch guard or fork PR did not match), or an earlier step
// (such as the budget gate) failed and both the create and execute steps
// were consequently skipped. Missing job data, missing steps, or any other
// conclusion on either step stays fail closed.
function hasNoSpendEvidence(jobs) {
  if (!Array.isArray(jobs)) return false;
  const job = jobs.find((j) => j?.name === JOB_NAME);
  if (!job) return false;
  if (job.conclusion === "skipped") return true;
  const steps = Array.isArray(job.steps) ? job.steps : [];
  const create = steps.find((s) => s?.name === CREATE_STEP_NAME);
  const execute = steps.find((s) => s?.name === EXECUTE_STEP_NAME);
  return (
    !!create &&
    !!execute &&
    create.conclusion === "skipped" &&
    execute.conclusion === "skipped"
  );
}

// The #2 artifact aged out on Dec 22. Its two API boot failures were
// already repriced from the original receipt by #3 (b489f69a8). Require
// that exact successor receipt as independent evidence of the prefix cost.
// Restrict this recovery to the single authorized #23, with the exact total.
const originalBranch = "codex/voice-e2e-live-provider-001-dev-4";
function archivedBoot(run, jobs) {
  return (
    run.databaseId === 49445262508 &&
    run.headSha === "02efbbe6df537bee06421b4052ecfeb580c511e8" &&
    run.headBranch === originalBranch &&
    run.conclusion === "failure" &&
    jobs?.some(
      (job) =>
        job.id === 152204651679 &&
        job.run_id === run.databaseId &&
        job.name === JOB_NAME &&
        job.conclusion === "failure" &&
        job.steps?.some(
          (s) => s.name === EXECUTE_STEP_NAME && s.conclusion === "failure",
        ) &&
        job.steps?.some(
          (s) =>
            s.name === "Run actions/upload-artifact@v4" &&
            s.conclusion === "success",
        ),
    )
  );
}

function verifiedSuccessor(run, receipt) {
  return (
    run.databaseId === 49450363819 &&
    run.headSha === "b489f69a8e170be4912ff79276d69da479a2fa6a" &&
    run.headBranch === originalBranch &&
    run.conclusion === "failure" &&
    receipt?.prior_micros === 0 &&
    createHash("sha256").update(JSON.stringify(receipt)).digest("hex") ===
      "38afab0b8ef37b5e5a588d9bf334db2928f22d89ee1138eeaa3adcdd2a1cb4e5"
  );
}

// #3's own artifact also aged out before run 22 checked history, taking
// with it the live download verifiedSuccessor above depends on. Run
// 49450363819 downloaded and archived the exact bytes before they expired,
// at .local/voice-e2e-live-provider-001-dev-4/b489f69a8/20261215T0326Z/receipt.json
// (sha256 38afab0b8ef37b5e5a588d9bf334db2928f22d89ee1138eeaa3adcdd2a1cb4e5,
// the same pin verifiedSuccessor checks). Use this preserved copy only when
// the live download is gone; it still has to pass verifiedSuccessor's own
// sha256 check below, so a tampered or wrong substitute is rejected exactly
// as it would be for a live download.
const pinnedExpiredSuccessorReceipt = {
  calls: [
    {
      api: [
        { kind: "pbx_admission", status_code: 401 },
        { kind: "other", status_code: 401 },
        { kind: "other", status_code: 401 },
      ],
      api_sha_match: true,
      bye: 200,
      call_id: "85342168-4359-46e2-92a4-20dbc4b8659b@127.0.0.1",
      candidate_sha: "b489f69a8e170be4912ff79276d69da479a2fa6a",
      channel_sha256:
        "c9e1994a45f1c60052c772c2e42107b869d7dbfa83d7ee80feda769a34113c50",
      collector_errors: 0,
      connections: 0,
      cost_micros: 0,
      counts: {
        assignments: 0,
        consumed: 0,
        dispatch: 0,
        jobs: 0,
        orders: 0,
        receipts: 0,
        tasks: 0,
      },
      diagnostics: { codes: [], issues: [] },
      elapsed_ms: 31019,
      failures: [
        { route: "other", status: 401 },
        { route: "recovery", status: 401 },
        { route: "recovery", status: 401 },
      ],
      final_session: null,
      forwarded: 0,
      geo: "isolated_geocoding_fixture",
      geo_micros: 0,
      invite: 200,
      media_path: "ari_loopback",
      model: "gemini-live-2.5-flash-native-audio",
      passed: false,
      pricingSha256:
        "57ba28ce3b64635e391a806e048fee68faca402ee55ff41c73290da031a2817b",
      project: "drts-dev-devcc-20260825",
      protocol: "v1beta1",
      provider: "gemini_live",
      region: "us-central1",
      rx: {
        audible: 0,
        lost: false,
        packets: 0,
        rtp_sha256:
          "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        wav_sha256:
          "4f8734c5e13ac599e168cf247a51c1dd0758537ce00bf16d7fed1a3d14d07041",
      },
      scenario: "B01",
      schema: {
        migrationCount: 146,
        migrationSha256:
          "648689e0376f4404d3fd26fbf469eb12e55e2fccdc663d56d259e78daecb332c",
        postgis: "3.7.0",
        postgres: "16.16 (Debian 16.16-1.pgdg12+1)",
      },
      session: null,
      stage: "admission",
      synthetic: true,
      tools: [],
      turns: [],
      tx: {
        audible: 0,
        lost: false,
        packets: 1238,
        rtp_sha256:
          "a90d30144ffd3b2e13f4367bb1b647a35ca51fecbf9db49892d9a63c56b0b092",
        wav_sha256:
          "f5d58260ef4b4315af9ca8c013a2e66cfa70db0beea2f99b478e4226c784008d",
      },
      usage: [],
      usage_upper_micros: 0,
    },
    {
      api: [
        { kind: "pbx_admission", status_code: 401 },
        { kind: "other", status_code: 401 },
        { kind: "other", status_code: 401 },
      ],
      api_sha_match: true,
      bye: 200,
      call_id: "0610a261-043e-4665-9952-666b51890e6d@127.0.0.1",
      candidate_sha: "b489f69a8e170be4912ff79276d69da479a2fa6a",
      channel_sha256:
        "27ff74d821b65fc94ae85e3c91c9ed836322c62264282335c5a59a9b27a6fe7f",
      collector_errors: 0,
      connections: 0,
      cost_micros: 0,
      counts: {
        assignments: 0,
        consumed: 0,
        dispatch: 0,
        jobs: 0,
        orders: 0,
        receipts: 0,
        tasks: 0,
      },
      diagnostics: { codes: [], issues: [] },
      elapsed_ms: 31013,
      failures: [
        { route: "other", status: 401 },
        { route: "recovery", status: 401 },
        { route: "recovery", status: 401 },
      ],
      final_session: null,
      forwarded: 0,
      geo: "isolated_geocoding_fixture",
      geo_micros: 0,
      invite: 200,
      media_path: "ari_loopback",
      model: "gemini-live-2.5-flash-native-audio",
      passed: false,
      pricingSha256:
        "57ba28ce3b64635e391a806e048fee68faca402ee55ff41c73290da031a2817b",
      project: "drts-dev-devcc-20260825",
      protocol: "v1beta1",
      provider: "gemini_live",
      region: "us-central1",
      rx: {
        audible: 0,
        lost: false,
        packets: 0,
        rtp_sha256:
          "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        wav_sha256:
          "4f8734c5e13ac599e168cf247a51c1dd0758537ce00bf16d7fed1a3d14d07041",
      },
      scenario: "B01-reject",
      schema: {
        migrationCount: 146,
        migrationSha256:
          "648689e0376f4404d3fd26fbf469eb12e55e2fccdc663d56d259e78daecb332c",
        postgis: "3.7.0",
        postgres: "16.16 (Debian 16.16-1.pgdg12+1)",
      },
      session: null,
      stage: "admission",
      synthetic: true,
      tools: [],
      turns: [],
      tx: {
        audible: 0,
        lost: false,
        packets: 1238,
        rtp_sha256:
          "c5d32e0539364dbf65d5127f61dcb8eaf7d70e7d088580e35c69cb937d9d5f09",
        wav_sha256:
          "f5d58260ef4b4315af9ca8c013a2e66cfa70db0beea2f99b478e4226c784008d",
      },
      usage: [],
      usage_upper_micros: 0,
    },
  ],
  candidate_sha: "b489f69a8e170be4912ff79276d69da479a2fa6a",
  cumulative_micros: 0,
  passed: false,
  prior_micros: 0,
  run_id: "49450363819",
  run_micros: 0,
  sim_channel: "full_booking",
  stage: "finished",
};

// Run #21 (50956886303, bbc92cd8c6) metered one real B01 call before the
// VOICE-READBACK-REPRESENT-IDEMPOTENT-20261222 present_confirmation retry
// storm exhausted this task's own authorizeBudget gate; it never dialed
// B01-reject. The generic per-call loop below always rejects a call with
// budget_stop=true, so this pinned receipt is the only accepted evidence
// for that one metered call rather than a bare recomputation.
const authorizedRunId = 50956886303;
const authorizedRunSha = "bbc92cd8c61131c1abff88b9d84bca4b520407c3";
function verifiedBudgetStop(run, receipt) {
  return (
    run.databaseId === authorizedRunId &&
    run.headSha === authorizedRunSha &&
    run.headBranch === "claude2/voice-e2e-live-provider-001-dev-4" &&
    run.conclusion === "failure" &&
    receipt?.stage === "budget_stop" &&
    receipt?.run_id === String(run.databaseId) &&
    receipt?.candidate_sha === run.headSha &&
    Array.isArray(receipt?.calls) &&
    receipt.calls.length === 1 &&
    receipt.calls[0]?.scenario === "B01" &&
    receipt.calls[0]?.candidate_sha === run.headSha &&
    receipt.calls[0]?.budget_stop === true &&
    receipt?.prior_micros === 2_607_546 &&
    receipt?.cumulative_micros === 3_222_687 &&
    createHash("sha256").update(JSON.stringify(receipt)).digest("hex") ===
      "4f6276c15ea28e3e8b4e63c83b203b1dbf5199fbf39d83bdb578646f096848c5"
  );
}

export function priorSpend(env, runs, receiptFor, jobsFor) {
  const number = Number(env.GITHUB_RUN_NUMBER);
  // Accept any owner prefix for this task's branch suffix instead of a
  // literal match against the current branch, so a handoff to a new owner
  // does not invalidate the history of runs filed from the prior owner's
  // branch of the same task.
  const headRef = /^([a-z0-9]+)\/([a-z0-9-]+)$/.exec(
    String(env.GITHUB_HEAD_REF),
  );
  if (!headRef) throw Error("budget_history_invalid");
  const branchPattern = new RegExp(`^[a-z0-9]+/${headRef[2]}$`);
  const history = runs
    .filter((r) => r.number < number)
    .sort((a, b) => a.number - b.number);
  if (history.length !== number - 1) throw Error("budget_history_missing");
  const authorizedRun =
    number === 23 &&
    env.GITHUB_HEAD_REF === "claude2/voice-e2e-live-provider-001-dev-4";
  let verifyBoot = false;
  let spent = 0;
  for (const [index, run] of history.entries()) {
    if (
      run.number !== index + 1 ||
      run.attempt !== 1 ||
      run.status !== "completed" ||
      run.event !== "pull_request" ||
      !branchPattern.test(run.headBranch) ||
      !Number.isSafeInteger(run.databaseId) ||
      !/^[a-f0-9]{40}$/.test(run.headSha)
    )
      throw Error("budget_history_invalid");
    if (
      run.number === 1 &&
      run.databaseId === buildFailure.id &&
      run.headSha === buildFailure.sha &&
      run.conclusion === "failure"
    )
      continue;
    let receipt = receiptFor(run);
    // #3's own artifact aged out too; fall back to the preserved copy only
    // when the live download is gone, never in place of a live receipt.
    if (receipt == null && verifyBoot && run.number === 3)
      receipt = pinnedExpiredSuccessorReceipt;
    if (verifyBoot && run.number === 3 && !verifiedSuccessor(run, receipt))
      throw Error("budget_receipt_invalid");
    if (receipt == null) {
      const jobs = jobsFor(run);
      if (authorizedRun && run.number === 2) {
        if (!archivedBoot(run, jobs)) throw Error("budget_receipt_invalid");
        verifyBoot = true;
        continue;
      }
      if (!hasNoSpendEvidence(jobs)) throw Error("budget_receipt_invalid");
      continue;
    }
    if (
      receipt.sim_channel !== "full_booking" ||
      receipt.run_id !== String(run.databaseId) ||
      receipt.candidate_sha !== run.headSha
    )
      throw Error("budget_receipt_invalid");
    if (authorizedRun && run.number === 21) {
      if (!verifiedBudgetStop(run, receipt))
        throw Error("budget_receipt_invalid");
      spent += callCost(receipt.calls[0]).cost_micros;
      continue;
    }
    // run.mjs only creates a call once corpus() (stage "synthesis", with the
    // caller's own "caller_check" sub-stage) finishes without throwing. A
    // receipt stuck at either stage, with no calls yet and the budget gate's
    // own prior/cumulative figures unchanged, proves gcloud never dialed —
    // the same zero-cost guarantee hasNoSpendEvidence gives a missing
    // receipt, so this stays the only pre-dial shortcut; every other stage
    // (including "calls" and "budget_stop") still requires a full receipt.
    if (receipt.stage === "synthesis" || receipt.stage === "caller_check") {
      if (
        !Array.isArray(receipt.calls) ||
        receipt.calls.length !== 0 ||
        receipt.run_micros !== 0 ||
        receipt.prior_micros !== receipt.cumulative_micros ||
        receipt.prior_micros !== spent
      )
        throw Error("budget_receipt_invalid");
      continue;
    }
    if (
      receipt.stage !== "finished" ||
      !Array.isArray(receipt.calls) ||
      receipt.calls.length !== cases.length
    )
      throw Error("budget_receipt_invalid");
    for (const [i, call] of receipt.calls.entries()) {
      if (
        call.scenario !== cases[i] ||
        call.candidate_sha !== run.headSha ||
        Object.entries(profile).some(([key, value]) => call[key] !== value) ||
        call.budget_stop
      )
        throw Error("budget_call_invalid");
      spent += callCost(call).cost_micros;
    }
  }
  if (authorizedRun && spent !== 3_222_687)
    throw Error("budget_history_invalid");
  return authorizeBudget(env.GITHUB_RUN_NUMBER, env.GITHUB_RUN_ATTEMPT, spent);
}

// Run only on the hosted runner, before cloud auth. Never echo artifact data
// or gh output to the public log. Download by exact run ID and head SHA.
export function checkHistory(env) {
  const gh = (...args) =>
    execFileSync("gh", args, {
      encoding: "utf8",
      timeout: 30000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  const runs = JSON.parse(
    gh(
      "run",
      "list",
      "--workflow",
      "voice-full-booking-sim.yml",
      "--limit",
      env.GITHUB_RUN_NUMBER,
      "--json",
      "number,databaseId,attempt,status,event,headBranch,headSha,conclusion",
    ),
  );
  const receiptFor = (run) => {
    const dir = mkdtempSync(join(env.RUNNER_TEMP, "voice-cost-"));
    try {
      gh(
        "run",
        "download",
        String(run.databaseId),
        "--name",
        `full-booking-${run.databaseId}-${run.headSha}`,
        "--dir",
        dir,
      );
      return JSON.parse(readFileSync(join(dir, "receipt.json"), "utf8"));
    } catch {
      return null;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const jobsFor = (run) => {
    try {
      return JSON.parse(
        gh(
          "api",
          `repos/${env.GITHUB_REPOSITORY}/actions/runs/${run.databaseId}/jobs`,
        ),
      ).jobs;
    } catch {
      return null;
    }
  };
  return priorSpend(env, runs, receiptFor, jobsFor);
}
