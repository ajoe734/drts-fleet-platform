import { check, commitSha, positive } from "../evidence/format.mjs";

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
        typeof run.event === "string" &&
        run.event.length > 0,
    );
    if (run.event !== "workflow_dispatch") continue;
    positive(run.run_attempt, "run_attempt");
    commitSha(run.head_sha, "head_sha");
    runs.push(run);
  }
  return runs;
}

const key = ({ runId, attempt }) => `${runId}/${attempt}`;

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
      for await (const job of pages(get, path, "jobs")) {
        requireEvidence(
          !ids.has(job.id) &&
            job.run_id === runId &&
            job.run_attempt === attempt &&
            job.head_sha === run.head_sha &&
            typeof job.name === "string" &&
            job.name.trim() !== "",
        );
        ids.add(job.id);
        if (job.name !== jobName) continue;
        const id = key({ runId, attempt });
        requireEvidence(!jobs.has(id));
        if (id === key(current)) {
          requireEvidence(
            ["waiting", "queued", "pending", "in_progress"].includes(
              job.status,
            ) && job.conclusion === null,
          );
        }
        jobs.set(id, job);
      }
    }
  }
  requireEvidence(jobs.has(key(current)));
  return jobs;
}
