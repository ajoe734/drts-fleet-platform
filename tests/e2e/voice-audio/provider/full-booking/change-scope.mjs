import { execFileSync } from "node:child_process";

// GitHub's path filter for "pull_request" compares the whole PR diff
// (base...head), not this push's own delta. A synchronize push that only
// edits the README still re-triggers the job whenever the PR's overall
// diff still contains earlier code changes, so the path filter alone
// cannot give a true zero-cost skip for a docs-only push. This checks the
// actual incremental delta of the current push (before...head) instead.
export const README_PATH =
  "tests/e2e/voice-audio/provider/full-booking/README.md";

// `event.before`/`event.after` only exist on a "synchronize" action. Any
// other action (opened, reopened, ...) and any unusable or non-ancestor
// `before` must fail open to "needs a run" rather than guess from a diff
// that is not actually this push's own change set.
export function needsIsolatedCall(event, compare) {
  if (event.action !== "synchronize") return true;
  if (!/^[0-9a-f]{40}$/.test(String(event.before))) return true;
  if (/^0+$/.test(event.before)) return true;
  if (!compare || compare.status !== "ahead") return true;
  const files = compare.files;
  if (!Array.isArray(files) || files.length === 0) return true;
  return !files.every((file) => file === README_PATH);
}

// Run only on the hosted runner, before the budget gate and before cloud
// auth. Read-only: never echoes comparison content to the public log.
export function checkChangeScope(env, compareFn = compareCommits) {
  const event = {
    action: env.GITHUB_EVENT_ACTION,
    before: env.GITHUB_EVENT_BEFORE,
  };
  if (event.action !== "synchronize") return true;
  if (!/^[0-9a-f]{40}$/.test(String(event.before)) || /^0+$/.test(event.before))
    return true;
  const compare = compareFn(
    env.GITHUB_REPOSITORY,
    event.before,
    env.CANDIDATE_SHA,
  );
  return needsIsolatedCall(event, compare);
}

function compareCommits(repository, before, head) {
  const gh = (...args) =>
    execFileSync("gh", args, {
      encoding: "utf8",
      timeout: 30000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  try {
    return JSON.parse(
      gh(
        "api",
        `repos/${repository}/compare/${before}...${head}`,
        "--jq",
        "{status: .status, files: [.files[].filename]}",
      ),
    );
  } catch {
    return null;
  }
}
