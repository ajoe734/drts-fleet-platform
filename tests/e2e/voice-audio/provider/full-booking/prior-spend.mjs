import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { authorizeBudget, callCost, cases, profile } from "./policy.mjs";

// The initial Bookworm repair followed a build failure before job creation.
// Every subsequent run must have a verifiable receipt, including failed calls.
const buildFailure = {
  id: 49442290474,
  sha: "15b9c0f333cf2a15ba082cc9872790b0b3fc7128",
};

export function priorSpend(env, runs, receiptFor) {
  const number = Number(env.GITHUB_RUN_NUMBER);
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
      run.headBranch !== env.GITHUB_HEAD_REF ||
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
    if (
      receipt.sim_channel !== "full_booking" ||
      receipt.run_id !== String(run.databaseId) ||
      receipt.candidate_sha !== run.headSha ||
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
  return priorSpend(env, runs, (run) => {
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
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
