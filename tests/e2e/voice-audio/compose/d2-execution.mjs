// The protected side of run.mjs. No candidate imports, file selectors or
// provider credentials. The executor gets a data-only projection of the plan.
// The reservation store owns the cross-job lock, including after SIGKILL.
import { isDeepStrictEqual } from "node:util";
import { preflightApprovedD2 } from "../ci/d2-approval.mjs";
import { selectD2Workflow } from "../ci/d2-control.mjs";
import { verifyD2Settlement } from "../ci/d2-settlement.mjs";
import {
  manifestBytes,
  manifestSha256,
  positive,
} from "../evidence/format.mjs";
import { verifyArtifactBytes } from "../evidence/store.mjs";
import { PINNED_FIELDS } from "./resource-pins.mjs";
import { loadSmokePlan } from "./smoke-plan.mjs";

const jobName = "D2 approval and budget preflight";
const conclusions = ["success", "failure", "cancelled", "timed_out"];
const need = (ok) => {
  if (!ok) throw new Error("unverified");
};

// Each independent read can fail. Still read the other sources, particularly
// the bill: an absent upload or pin must never mask an identifiable overrun.
async function read(operation) {
  let timer;
  try {
    const timeout = new Promise((resolve) => {
      timer = setTimeout(resolve, 15_000, null);
    });
    return structuredClone(await Promise.race([operation(), timeout]));
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function identity(env) {
  need(env.D2_CONTROL === undefined);
  const workflow = selectD2Workflow(env);
  return Object.freeze({
    runId: Number(workflow.GITHUB_RUN_ID),
    attempt: 1,
    controllerSha: workflow.GITHUB_SHA,
    candidateSha: workflow.CANDIDATE_SHA,
  });
}

function matches(key, receipt) {
  return Object.entries(key).every(
    ([field, value]) => receipt?.[field] === value,
  );
}

// Use the controller's authenticated read-only transport (d2-sources). The
// executor cannot select a URL, return a conclusion for GitHub or select a job.
async function github({ get }, key) {
  const root =
    "https://api.github.com/repos/ajoe734/drts-fleet-platform/actions/runs/" +
    key.runId;
  async function request(path) {
    const response = await get(root + path, {
      method: "GET",
      redirect: "error",
      headers: {
        Accept: "application/vnd.github+json",
        "Cache-Control": "no-cache",
      },
      signal: AbortSignal.timeout(15_000),
    });
    need(
      response.status === 200 &&
        !response.redirected &&
        !response.headers.has("link"),
    );
    return response.json();
  }
  const run = await request("");
  const { jobs, total_count } = await request(
    "/attempts/1/jobs?per_page=100&page=1",
  );
  need(Array.isArray(jobs) && jobs.length === total_count);
  const original = jobs.filter((entry) => entry.name === jobName);
  need(original.length === 1);
  return { run, job: original[0] };
}

function originalJob(key, run, job) {
  return (
    run?.id === key.runId &&
    run.run_attempt === key.attempt &&
    run.head_sha === key.controllerSha &&
    run.head_branch === "main" &&
    run.repository?.full_name === "ajoe734/drts-fleet-platform" &&
    run.event === "workflow_dispatch" &&
    run.path === ".github/workflows/voice-audio-e2e.yml" &&
    job?.run_id === key.runId &&
    job.run_attempt === key.attempt &&
    job.id === key.jobId &&
    job.name === jobName &&
    job.head_sha === key.controllerSha
  );
}

function checkWindow({ request, preflight }, now) {
  const { hosted } = preflight;
  const approved = preflightApprovedD2(request, {
    ...preflight,
    hosted: { ...hosted, provider: { ...hosted.provider, now } },
  });
  need(approved.ok && now >= hosted.provider.now);
  return approved;
}

function approve(key, { request, preflight }, now) {
  const { approval, hosted, spend, environment } = preflight;
  const approved = preflightApprovedD2(request, preflight);
  need(
    approved.ok &&
      approved.runId === key.runId &&
      approved.candidateSha === key.candidateSha &&
      preflight.run.attempt === key.attempt,
  );
  positive(environment.settings.id, "environment");
  for (const review of approval.history)
    for (const entry of review.environments)
      if (entry.name === approved.environment)
        need(entry.id === environment.settings.id);

  // The historical preflight counts a missing receipt at the full ceiling.
  // For execution even a fully funded outstanding hold is a hard stop.
  for (const row of spend.records)
    need(
      row.settledUsdMicros !== undefined &&
        row.settlementReceipt &&
        spend.receipts.has(row.settlementReceipt.uri),
    );

  checkWindow({ request, preflight }, now);
  return {
    ...key,
    request,
    preflight,
    approvalSha256: approved.approvalSha256,
    authorizationSha256: approval.authorizationSha256,
    pricingSha256: hosted.pricing.sha256,
    holdUsdMicros: approved.holdUsdMicros,
  };
}

function reservation(control) {
  const { runId, attempt, candidateSha, holdUsdMicros, preflight } = control;
  return {
    version: 1,
    taskId: preflight.approval.taskId,
    runId,
    attempt,
    candidateSha,
    reservedUsdMicros: holdUsdMicros,
  };
}

function ticket(control) {
  const { runId, attempt, jobId, candidateSha, request } = control;
  const { scope, cases } = request.provider.run;
  const pins = Object.fromEntries(
    PINNED_FIELDS.map((name) => [name, scope[name]]),
  );
  return structuredClone({
    runId,
    attempt,
    jobId,
    candidateSha,
    smokePlanSha256: manifestSha256(loadSmokePlan()),
    cases,
    pins,
  });
}

// Operations are idempotent per reservation. A recovery job repeats these
// requests if the original job died before persisting both confirmations.
async function teardown(sources, key) {
  const stopped = await read(() => sources.stopBilling(key));
  const cleaned = await read(() => sources.cleanup(key));
  return (
    matches(key, stopped) &&
    stopped.billingStopped === true &&
    matches(key, cleaned) &&
    cleaned.cleanupConclusion === "success"
  );
}

async function launch(sources, control, cancellation) {
  // Reservation I/O cannot extend an approval or shorten the priced window.
  const approved = checkWindow(control, sources.clock());
  const plan = ticket(control);
  need(plan.smokePlanSha256 === approved.smokePlanSha256);
  const planSha256 = manifestSha256(plan);
  const abort = new AbortController();
  const unsubscribe = cancellation.onCancel(() => abort.abort());
  const deadline = AbortSignal.timeout(
    approved.envelope.taskTimeoutSeconds * 1000,
  );
  const signal = AbortSignal.any([abort.signal, deadline]);
  try {
    if (signal.aborted) return { conclusion: "cancelled" };
    const interrupted = new Promise((resolve) =>
      signal.addEventListener("abort", () => resolve(null), { once: true }),
    );
    const result = await Promise.race([
      interrupted,
      sources.runIsolated(plan, signal),
    ]);
    if (signal.aborted)
      return {
        conclusion: deadline.aborted ? "timed_out" : "cancelled",
      };
    need(
      result.planSha256 === planSha256 &&
        conclusions.includes(result.conclusion),
    );
    // A request or acquisition failure cannot establish that a call ran.
    // Keep the first phase even if provider teardown subsequently fails.
    const { conclusion, firstFailurePhase } = result;
    need(
      conclusion === "success"
        ? firstFailurePhase === null
        : ["request", "acquire", "call", "cleanup"].includes(firstFailurePhase),
    );
    return { conclusion, firstFailurePhase, planSha256 };
  } finally {
    unsubscribe();
  }
}

// Only an atomic, newly created reservation can enter this path. A successful
// executor exit is the original job result, never a settlement verdict.
export async function executeD2(sources, cancellation) {
  const dispatch = identity(sources.env);
  for (const method of [
    "preflight",
    "get",
    "clock",
    "reserveOnce",
    "pending",
    "runIsolated",
    "stopBilling",
    "cleanup",
    "saveOutcome",
  ])
    need(typeof sources[method] === "function");
  const snapshot = structuredClone(await sources.preflight());
  const { run, job } = await github(sources, dispatch);
  positive(job.id, "job");
  const key = Object.freeze({ ...dispatch, jobId: job.id });
  need(
    originalJob(key, run, job) &&
      run.status === "in_progress" &&
      job.status === "in_progress" &&
      job.conclusion === null,
  );
  const control = approve(key, snapshot, sources.clock());
  need(!cancellation.cancelled);
  const claim = await sources.reserveOnce(
    key,
    structuredClone(control),
    reservation(control),
  );
  need(claim?.created === true);

  let result = { conclusion: "failure" };
  try {
    const locked = await read(() => sources.pending(dispatch));
    const { budgetReservation, ...saved } = locked.control;
    verifyArtifactBytes(budgetReservation, manifestBytes(reservation(control)));
    need(isDeepStrictEqual(saved, control) && !locked.outcome);
    result = await launch(sources, control, cancellation);
  } catch {
    // A lost executor is a failure, never permission to launch a second one.
  } finally {
    const released = await teardown(sources, key);
    result.released = released;
    await sources.saveOutcome(key, { ...result });
  }
  return result.released && result.conclusion === "success"
    ? "passed"
    : "failed";
}

// Run on the protected controller *after* the original job. No launch or
// reservation creation on recovery, even if the executor never reported back.
export async function finalizeD2(sources) {
  const dispatch = identity(sources.env);
  const { control, outcome } = structuredClone(await sources.pending(dispatch));
  positive(control.jobId, "job");
  need(matches(dispatch, control));
  const key = Object.freeze({ ...dispatch, jobId: control.jobId });
  const released = await teardown(sources, key);
  const [terminal, publication, material, bill, ledger, pin] =
    await Promise.all([
      read(() => github(sources, key)),
      read(() => sources.publication(key)),
      read(() => sources.material(key)),
      read(() => sources.bill(key)),
      read(() => sources.ledger(key)),
      read(() => sources.pin(key)),
    ]);
  const { run, job } = terminal ?? {};
  const originalConclusion =
    originalJob(key, run, job) &&
    job.status === "completed" &&
    conclusions.includes(job.conclusion)
      ? job.conclusion
      : null;
  const { record, receiptBytes } = ledger ?? {};
  const evidence = {
    run,
    job,
    source: material?.source,
    artifacts: material?.artifacts,
    upload: material?.upload,
    costBytes: bill?.costBytes,
    record,
    receiptBytes,
  };
  const verified = await verifyD2Settlement(
    {
      ...control,
      uploadControl: publication,
      costReceipt: bill?.costReceipt,
    },
    evidence,
    pin,
  );
  const complete =
    verified.settlementVerified &&
    released &&
    outcome?.planSha256 === manifestSha256(ticket(control)) &&
    (outcome.firstFailurePhase === null ||
      outcome.firstFailurePhase === "call") &&
    outcome.released === true &&
    outcome.conclusion === originalConclusion &&
    originalConclusion !== null;
  if (complete) {
    // Compare-and-swap the outstanding hold and publish precisely the bytes
    // and independent pin that passed, without a second read of mutable data.
    try {
      const committed = await sources.commitOnce(
        key,
        structuredClone({
          control,
          outcome,
          record,
          receiptBytes,
          pin,
        }),
      );
      if (committed === true)
        return originalConclusion === "success" ? "passed" : "failed";
    } catch {
      // Retain only against the same pending lock on an ambiguous write.
    }
  }
  // No mutation to the v1 row. Preserve all available private evidence and
  // block future reservations until the anomaly is reconciled.
  await sources.retain(key, {
    originalConclusion,
    outcome,
    released,
    evidence,
    publication,
    bill,
    pin,
    reason:
      verified.reason ??
      (complete ? "commit_unconfirmed" : "execution_unconfirmed"),
    accountedUsdMicros: verified.settlementVerified
      ? control.holdUsdMicros
      : verified.accountedUsdMicros,
  });
  return "failed";
}
