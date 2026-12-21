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
    const receipt = receiptFor(run);
    if (receipt == null) {
      if (!hasNoSpendEvidence(jobsFor(run)))
        throw Error("budget_receipt_invalid");
      continue;
    }
    if (
      receipt.sim_channel !== "full_booking" ||
      receipt.run_id !== String(run.databaseId) ||
      receipt.candidate_sha !== run.headSha
    )
      throw Error("budget_receipt_invalid");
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
