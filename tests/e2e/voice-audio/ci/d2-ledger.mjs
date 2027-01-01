import { isDeepStrictEqual } from "node:util";
import {
  check,
  commitSha,
  controlledArtifact,
  hash,
  list,
  nat,
  positive,
  shape,
  timestamp,
} from "../evidence/format.mjs";
import { verifyArtifactBytes } from "../evidence/store.mjs";
import {
  MAX_READBACK_AGE_SECONDS,
  preflightApprovedD2,
} from "./d2-approval.mjs";

const repository = "ajoe734/drts-fleet-platform";
const workflow = "voice-audio-e2e.yml";
const jobName = "D2 approval and budget preflight";
const pageSize = 100;

function requireEvidence(condition) {
  check(condition, "ledger", "unverified");
}

// The transport supplies read-only authentication. Never request a URL from
// Link, a job, a receipt or the candidate.
async function github(get, path) {
  const response = await get(
    `https://api.github.com/repos/${repository}/${path}`,
    {
      method: "GET",
      redirect: "error",
      headers: {
        Accept: "application/vnd.github+json",
        "Cache-Control": "no-cache",
      },
      signal: AbortSignal.timeout(15_000),
    },
  );
  requireEvidence(response.status === 200 && !response.redirected);
  return { body: await response.json(), link: response.headers.get("link") };
}

async function* pages(get, path, field) {
  let total;
  const seen = new Set();
  for (let page = 1; ; page++) {
    const { body, link } = await github(
      get,
      `${path}?per_page=${pageSize}&page=${page}`,
    );
    total ??= body.total_count;
    positive(total, "total_count");
    const rows = body[field];
    requireEvidence(
      body.total_count === total &&
        Array.isArray(rows) &&
        rows.length === Math.min(pageSize, total - seen.size),
    );
    const more = seen.size + rows.length < total;
    const relations =
      link === null
        ? []
        : link.split(",").map((part) => {
            const match =
              /^\s*<([^>]+)>;\s*rel="(next|prev|first|last)"\s*$/u.exec(part);
            requireEvidence(match);
            const [, target, rel] = match;
            const url = new URL(target);
            const expected = {
              next: page + 1,
              prev: page - 1,
              first: 1,
              last: Math.ceil(total / pageSize),
            };
            requireEvidence(
              url.origin === "https://api.github.com" &&
                url.searchParams.get("page") === String(expected[rel]),
            );
            return rel;
          });
    requireEvidence(
      new Set(relations).size === relations.length &&
        relations.includes("next") === more,
    );
    for (const row of rows) {
      positive(row.id, "id");
      requireEvidence(!seen.has(row.id));
      seen.add(row.id);
      yield row;
    }
    if (!more) return;
  }
}

async function manualRuns(get) {
  const runs = [];
  let workflowId;
  // Unfiltered listing avoids the search result cap on event-filtered runs.
  for await (const run of pages(
    get,
    `actions/workflows/${workflow}/runs`,
    "workflow_runs",
  )) {
    workflowId ??= run.workflow_id;
    positive(workflowId, "workflow_id");
    requireEvidence(
      run.workflow_id === workflowId &&
        run.repository.full_name === repository &&
        run.path === `.github/workflows/${workflow}` &&
        ["push", "pull_request", "workflow_dispatch"].includes(run.event),
    );
    if (run.event !== "workflow_dispatch") continue;
    positive(run.run_attempt, "run_attempt");
    commitSha(run.head_sha, "head_sha");
    requireEvidence(run.head_sha !== "0".repeat(40));
    runs.push(run);
  }
  return runs;
}

const key = ({ runId, attempt }) => `${runId}/${attempt}`;

// Rerunning settlement can list the original D2 job under a new job ID.
// A matching conclusion alone does not distinguish a copy from a new run.
function recoveryOnly(job, first) {
  if (job.status !== "completed" || !Array.isArray(job.steps)) return false;
  if (job.conclusion === "skipped" && job.steps.length === 0) return true;
  return (
    first?.status === "completed" &&
    typeof job.started_at === "string" &&
    typeof job.completed_at === "string" &&
    Date.parse(job.started_at) <= Date.parse(job.completed_at) &&
    job.started_at === first.started_at &&
    job.completed_at === first.completed_at &&
    job.conclusion === first.conclusion &&
    isDeepStrictEqual(job.steps, first.steps)
  );
}

async function d2Jobs(get, runs, current) {
  const jobs = new Map();
  const ids = new Set();
  for (const run of runs) {
    const runId = run.id;
    if (runId === current.runId) {
      requireEvidence(
        run.run_attempt === current.attempt && run.head_branch === "main",
      );
    }
    for (let attempt = 1; attempt <= run.run_attempt; attempt++) {
      const path = `actions/runs/${runId}/attempts/${attempt}/jobs`;
      let seenD2 = false;
      for await (const job of pages(get, path, "jobs")) {
        requireEvidence(
          !ids.has(job.id) &&
            job.run_id === runId &&
            job.run_attempt === attempt &&
            job.head_sha === run.head_sha &&
            [
              jobName,
              "Voice audio offline list",
              "D2 cleanup and settlement",
            ].includes(job.name),
        );
        ids.add(job.id);
        if (job.name !== jobName) continue;
        const id = key({ runId, attempt });
        requireEvidence(!seenD2);
        seenD2 = true;
        if (job.status === "completed") {
          requireEvidence(
            id !== key(current) &&
              typeof job.conclusion === "string" &&
              job.conclusion !== "",
          );
        } else {
          requireEvidence(
            ["waiting", "queued", "pending", "in_progress"].includes(
              job.status,
            ) && job.conclusion === null,
          );
        }
        if (
          attempt > 1 &&
          recoveryOnly(job, jobs.get(key({ runId, attempt: 1 })))
        )
          continue;
        jobs.set(id, job);
      }
    }
  }
  requireEvidence(jobs.has(key(current)));
  return jobs;
}

// A conclusion alone, absent steps, or an
// unknown step that ran cannot prove non-execution. Accept only an explicit
// skip of the preflight with no work beyond setup and the first guard.
function stoppedBeforePreflight(job) {
  if (
    job.status !== "completed" ||
    !["failure", "cancelled", "skipped"].includes(job.conclusion) ||
    !Array.isArray(job.steps)
  )
    return false;
  const { steps } = job;
  if (
    steps.length < 8 ||
    steps[7].name !== "Run actions/upload-artifact@v4" ||
    steps[0].name !== "Set up job" ||
    steps[0].conclusion !== "success" ||
    steps[1].name !== "Require protected main and a first attempt" ||
    !["failure", "cancelled"].includes(steps[1].conclusion) ||
    steps[2].name !== "Run actions/checkout@v4" ||
    steps[3].name !== "Run actions/checkout@v4" ||
    steps[4].name !== "Run actions/setup-node@v4" ||
    steps[5].name !== "Measure both clean checkouts" ||
    steps[6].name !==
      "Verify this run's approvals, environment and preflightApprovedD2"
  )
    return false;
  return steps.every(
    (step, i) =>
      step.number === i + 1 &&
      step.status === "completed" &&
      (i < 2 ||
        (i === steps.length - 1 && step.name === "Complete job") ||
        (step.conclusion === "skipped" &&
          step.started_at === null &&
          step.completed_at === null)),
  );
}

const pinShape = shape({
  runId: positive,
  attempt: positive,
  jobId: positive,
  recordSha256: hash,
});

function inventory(snapshot, jobs, current, validate) {
  shape({ readAt: timestamp, rows: list(validate), totalCount: nat })(
    snapshot,
    "inventory",
  );
  const { rows, totalCount } = snapshot;
  requireEvidence(rows.length === totalCount && totalCount === jobs.size - 1);
  const indexed = new Map();
  for (const row of rows) {
    const id = key(row);
    requireEvidence(jobs.has(id) && id !== key(current) && !indexed.has(id));
    indexed.set(id, row);
  }
  return indexed;
}

async function readSpend(sources, jobs, current, readAt, observe) {
  const { readRecords, readPins, readReceipt } = sources;
  requireEvidence(
    readRecords !== readPins && typeof readReceipt === "function",
  );
  const records = inventory(
    observe(await readRecords()),
    jobs,
    current,
    (row) => {
      positive(row.runId, "runId");
      positive(row.attempt, "attempt");
      requireEvidence(row.candidateSha !== "0".repeat(40));
    },
  );
  const pins = inventory(observe(await readPins()), jobs, current, pinShape);
  const runs = [{ ...current }];
  const receipts = new Map();
  const references = new Set();
  for (const [id, record] of records) {
    const job = jobs.get(id);
    const { runId, attempt, jobId, recordSha256 } = pins.get(id);
    requireEvidence(job.id === jobId);
    runs.push({ runId, attempt, recordSha256 });
    const { settlementReceipt, settledUsdMicros } = record;
    // Only the first attempt can produce an authorized settlement.
    if (attempt > 1) requireEvidence(settledUsdMicros === undefined);
    if (!settlementReceipt) continue;
    controlledArtifact(settlementReceipt, "settlementReceipt");
    const { uri } = settlementReceipt;
    requireEvidence(!references.has(uri));
    references.add(uri);
    const receipt = observe(await readReceipt(uri));
    shape({ readAt: timestamp, bytes: supplied })(receipt, "receipt");
    const { bytes } = receipt;
    // Explicit absence leaves the entire hold in place. An unreadable store
    // or a malformed response is different from a known missing receipt.
    if (bytes === null) continue;
    requireEvidence(bytes instanceof Uint8Array);
    if (settledUsdMicros === undefined) {
      // The preflight counts the full hold in this case without reading bytes.
      verifyArtifactBytes(settlementReceipt, bytes);
    } else {
      requireEvidence(job.status === "completed");
      const stopped = stoppedBeforePreflight(job);
      requireEvidence(settledUsdMicros === 0 ? stopped : !stopped);
    }
    receipts.set(uri, bytes);
  }
  return { readAt, runs, records: [...records.values()], receipts };
}

const supplied = (value) => requireEvidence(value !== undefined);
const controller = shape({
  hosted: supplied,
  run: shape({ runId: positive, attempt: positive }),
  approval: supplied,
  capabilities: supplied,
});

async function readApproval(get, runId, readAt) {
  const reviews = await github(get, `actions/runs/${runId}/approvals`);
  const environment = await github(get, "environments/voice-audio-d2");
  requireEvidence(reviews.link === null && environment.link === null);
  const settings = environment.body;
  positive(settings.id, "environment.id");
  for (const review of reviews.body) {
    for (const env of review.environments) {
      if (env.name === settings.name) requireEvidence(env.id === settings.id);
    }
  }
  return { history: reviews.body, environment: { readAt, settings } };
}

// Compare the manual run set again after the read. A rerun may have been
// added even when total_count did not change.
function revisions(runs) {
  return runs.map(({ workflow_id, id, run_attempt, head_sha, head_branch }) => [
    workflow_id,
    id,
    run_attempt,
    head_sha,
    head_branch,
  ]);
}

/** Protected controller only. No default network, storage or approval. */
export async function preflightD2Ledger(request, control, sources) {
  let reason = "invalid_control";
  try {
    controller(control, "control");
    const { hosted, run, approval } = control;
    requireEvidence(!("history" in approval) && !("now" in hosted.provider));
    const { clock = () => new Date().toISOString() } = sources;
    const readAt = clock();
    timestamp(readAt, "readAt");
    reason = "github_read_failed";
    const times = [readAt];
    async function get(url, options) {
      const response = await sources.get(url, options);
      const date = response.headers.get("date");
      if (date !== null) times.push(date);
      return response;
    }
    const runs = await manualRuns(get);
    const jobs = await d2Jobs(get, runs, run);

    reason = "ledger_unverified";
    const spend = await readSpend(sources, jobs, run, readAt, (snapshot) => {
      times.push(snapshot.readAt);
      return snapshot;
    });
    reason = "github_read_failed";
    requireEvidence(
      JSON.stringify(revisions(runs)) ===
        JSON.stringify(revisions(await manualRuns(get))),
    );
    const { history, environment } = await readApproval(
      get,
      run.runId,
      clock(),
    );
    reason = "ledger_stale";
    const now = clock();
    timestamp(now, "now");
    for (const time of times) {
      const age = Date.parse(now) - Date.parse(time);
      requireEvidence(age >= 0 && age <= MAX_READBACK_AGE_SECONDS * 1000);
    }
    return preflightApprovedD2(request, {
      ...control,
      hosted: { ...hosted, provider: { ...hosted.provider, now } },
      approval: { ...approval, history },
      environment,
      spend,
    });
  } catch {
    return { ok: false, liveAuthorized: false, livePasses: 0, reason };
  }
}
