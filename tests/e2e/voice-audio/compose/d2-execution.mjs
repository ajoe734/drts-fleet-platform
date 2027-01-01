// The protected side of run.mjs. No candidate imports, file selectors or
// provider credentials. The executor gets a data-only projection of the plan.
// The reservation store owns the cross-job lock, including after SIGKILL.
import { isDeepStrictEqual } from "node:util";
import { preflightApprovedD2 } from "../ci/d2-approval.mjs";
import { selectD2Workflow, selectD2Recovery } from "../ci/d2-control.mjs";
import { verifyD2Settlement } from "../ci/d2-settlement.mjs";
import {
  manifestBytes,
  manifestSha256,
  positive,
} from "../evidence/format.mjs";
import { verifyArtifactBytes } from "../evidence/store.mjs";
import { runHarness, REQUIRED_STAGE_IDS } from "./run-harness.mjs";
import { PINNED_FIELDS } from "./resource-pins.mjs";
import { loadSmokePlan } from "./smoke-plan.mjs";

const jobName = "D2 approval and budget preflight";
const conclusions = ["success", "failure", "cancelled", "timed_out"];
const need = (ok) => {
  if (!ok) throw new Error("unverified");
};

// Each independent read can fail. Still read the other sources, particularly
// the bill: an absent upload or pin must never mask an identifiable overrun.
// Allow three 15s requests and both short delays at the transport boundary.
async function read(operation, timeoutMs = 55_000) {
  let timer;
  try {
    const timeout = new Promise((resolve) => {
      timer = setTimeout(resolve, timeoutMs, null);
    });
    return structuredClone(await Promise.race([operation(), timeout]));
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function identity(env, select = selectD2Workflow) {
  need(env.D2_CONTROL === undefined);
  const workflow = select(env);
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
async function github({ get, env }, key) {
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
  const recheck = env.GITHUB_RUN_ATTEMPT !== "1";
  const run = await request(recheck ? "/attempts/1" : "");
  // A received but inconsistent listing is different from a failed GET.
  if (recheck && run?.status !== "completed") return {};
  const listing = await request("/attempts/1/jobs?per_page=100&page=1");
  const jobs = listing?.jobs;
  if (!Array.isArray(jobs) || jobs.length !== listing.total_count) return {};
  const original = jobs.filter((entry) => entry?.name === jobName);
  if (!original.length) return null;
  if (original.length !== 1) return {};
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

function approve(key, { request, preflight, pins }, now) {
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

  // Bare rows count in full. Only the atomic journal check in reserveOnce
  // can distinguish a preflight-only dispatch from a real outstanding hold.
  need(Array.isArray(pins) && pins.length === spend.records.length);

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
  if (
    (stopped != null &&
      (!matches(key, stopped) || stopped.billingStopped !== true)) ||
    (cleaned != null &&
      (!matches(key, cleaned) || cleaned.cleanupConclusion !== "success"))
  )
    return false;
  return stopped == null || cleaned == null ? null : true;
}

// The entire invocation is the capability. Neither its serialized plan nor
// a copied options object is sufficient. Only launch() adds an entry.
const admissions = new WeakMap();
export function consumeD2Admission(options) {
  const cases = admissions.get(options);
  admissions.delete(options);
  return cases;
}

async function launch(sources, control, cancellation) {
  const { driveCall } = await import("./drive-call.mjs");
  const plan = ticket(control);
  const planSha256 = manifestSha256(plan);
  // Reservation I/O cannot extend an approval or shorten the priced window.
  const approved = checkWindow(control, sources.clock());
  need(plan.smokePlanSha256 === approved.smokePlanSha256);
  const runId = String(plan.runId);
  const abort = new AbortController();
  const unsubscribe = cancellation.onCancel(() => abort.abort());
  const deadline = setTimeout(
    () => cancellation.cancel("task_deadline_elapsed"),
    approved.envelope.taskTimeoutSeconds * 1000,
  );

  // Only the protected runner broker receives these messages. The candidate
  // never supplies a factory, verdict function, endpoint or resource handle.
  async function send(action, fields, signal = abort.signal) {
    signal.throwIfAborted();
    const command = { plan, action, ...fields };
    const digest = manifestSha256(command);
    // The lifecycle drains late acquisitions. Bound even a transport which
    // ignores abort so that the controller can always reach global teardown.
    let onAbort;
    const interrupted = new Promise((resolve) => {
      onAbort = () => resolve(null);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    let reply;
    try {
      reply = await Promise.race([
        interrupted,
        sources.isolated(structuredClone(command), signal),
      ]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
    need(reply?.requestSha256 === digest && reply.ok === true);
    return reply;
  }
  const stageFactories = Object.fromEntries(
    REQUIRED_STAGE_IDS.map((stage) => [
      stage,
      () => ({
        timeoutMs: 280_000,
        async acquireResource() {
          await send("acquire", { stage });
          if (stage !== "provider") return stage;
          return {
            runId,
            candidateSha: plan.candidateSha,
            async diagnose(signal) {
              // Existing SIP read-only gate. Never add a paid session to the
              // priced case list or silently substitute a booking diagnostic.
              const reply = await send("readonly", {}, signal);
              need(reply.nonMutating === true && reply.providerSessions === 0);
            },
          };
        },
        async observeResources() {
          return (await send("observe", { stage })).resources;
        },
        async releaseResource() {
          await send("release", { stage }, AbortSignal.timeout(30_000));
        },
      }),
    ]),
  );
  const executedCases = [];
  let caseConclusion;
  const invocation = {
    runId,
    request: control.request,
    approvedScope: control.request.provider.run.scope,
    admission: plan,
    cancellation,
    stageFactories,
    timeouts: {
      acquireMs: 280_000,
      callMs: 450_000,
      drainMs: 10_000,
      releaseMs: 35_000,
    },
    async driveCall(ctx) {
      if (!ctx.step.caseId) return driveCall(ctx);
      const { caseId } = ctx.step;
      caseConclusion = undefined;
      const reply = await send("case", { caseId }, ctx.signal);
      need(conclusions.includes(reply.conclusion));
      executedCases.push(caseId);
      caseConclusion = reply.conclusion;
      return reply.conclusion === "success"
        ? { status: "passed" }
        : { status: "failed", reason: reply.conclusion };
    },
  };
  admissions.set(invocation, plan.cases);
  try {
    const report = await runHarness(invocation);
    const failure = report.firstFailure;
    const reason = failure?.reason;
    const conclusion =
      report.status === "passed"
        ? "success"
        : [
              "timed_out",
              "stage_deadline_elapsed",
              "overall_deadline_elapsed",
              "call_deadline_elapsed",
              "task_deadline_elapsed",
            ].includes(reason)
          ? "timed_out"
          : ["SIGTERM", "SIGINT", "cancelled"].includes(reason)
            ? "cancelled"
            : "failure";
    return {
      conclusion,
      planSha256,
      executedCases,
      confirmed:
        caseConclusion === conclusion &&
        (failure === null || failure.reason === caseConclusion),
      firstFailurePhase: failure?.phase ?? null,
      firstFailureReason: reason ?? null,
      firstFailureStep: failure?.stepId ?? failure?.stageId ?? null,
      disposed:
        report.cleanup.length === REQUIRED_STAGE_IDS.length &&
        report.cleanup.every(({ status }) => status === "released") &&
        !report.unsettledStepId,
    };
  } finally {
    admissions.delete(invocation);
    unsubscribe();
    clearTimeout(deadline);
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
    "confirm",
    "isolated",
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
    snapshot.pins,
  );
  need(claim?.created === true);

  let result = { conclusion: "failure" };
  try {
    const locked = await read(() => sources.pending(dispatch));
    const { budgetReservation, ...saved } = locked.control;
    verifyArtifactBytes(budgetReservation, manifestBytes(reservation(control)));
    need(
      isDeepStrictEqual(saved, control) && !locked.outcome && !locked.retained,
    );
    await sources.confirm();
    need(!cancellation.cancelled);
    result = await launch(sources, control, cancellation);
  } catch {
    // A lost executor is a failure, never permission to launch a second one.
    if (cancellation.cancelled) result.conclusion = "cancelled";
  } finally {
    const released = await teardown(sources, key);
    result.released = released === true && result.disposed === true;
    await sources.saveOutcome(key, { ...result });
  }
  return result.released && result.conclusion === "success"
    ? "passed"
    : "failed";
}

// The CLI exits 1 for an acknowledged failure, timeout or cancellation.
// GitHub can also terminate the job itself with the matching conclusion.
function matchesConclusion(verdict, job) {
  return (
    conclusions.includes(verdict) &&
    (job === verdict || (job === "failure" && verdict !== "success"))
  );
}

// Run on the protected controller *after* the original job. No launch or
// reservation creation on recovery, even if the executor never reported back.
export async function finalizeD2(sources) {
  const dispatch = identity(sources.env, selectD2Recovery);
  const pending = await read(() => sources.pending(dispatch));
  if (
    !matches(dispatch, pending?.control) ||
    !Number.isSafeInteger(pending.control.jobId) ||
    pending.control.jobId <= 0
  ) {
    // Even a damaged or unavailable private lock must not strand a paid
    // session. Obtain just the teardown key from the independent job list.
    // Never create a replacement lock or settle without the original.
    const { run, job } = await github(sources, dispatch);
    positive(job.id, "job");
    const fallback = Object.freeze({ ...dispatch, jobId: job.id });
    need(originalJob(fallback, run, job) && job.status === "completed");
    await teardown(sources, fallback);
    return "failed";
  }
  const { control, outcome, retained, waiting } = pending;
  const key = Object.freeze({ ...dispatch, jobId: control.jobId });
  const released = await teardown(sources, key);
  // Each private reader has a shared 180 s budget including retries.
  const evidenceRead = (operation) => read(operation, 190_000);
  const [terminal, publication, material, bill, ledger, pin] =
    await Promise.all([
      evidenceRead(() => github(sources, key)),
      evidenceRead(() => sources.publication(key)),
      evidenceRead(() => sources.material(key)),
      evidenceRead(() => sources.bill(key)),
      evidenceRead(() => sources.ledger(key)),
      evidenceRead(() => sources.pin(key)),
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
  // Keep the first known conclusion and every observed manifest across
  // outages. An absent read cannot erase a pin or contradict a later read.
  const status = sources.readStatus?.() ?? {};
  const { invalid, observed = {} } = status;
  const missing =
    status.missing ||
    [terminal, publication, material, bill, ledger, pin, receiptBytes].some(
      (value) => value == null,
    );
  const previous = waiting?.observed ?? {};
  const priorConclusion = waiting?.originalConclusion;
  const consistent =
    (terminal === null ||
      (originalConclusion !== null &&
        (priorConclusion == null || priorConclusion === originalConclusion) &&
        matchesConclusion(outcome?.conclusion, originalConclusion))) &&
    Object.entries(previous).every(
      ([name, hash]) =>
        (missing && !Object.hasOwn(observed, name)) || observed[name] === hash,
    );
  const acknowledged =
    !retained &&
    !invalid &&
    consistent &&
    released !== false &&
    outcome?.planSha256 === manifestSha256(ticket(control)) &&
    (outcome.firstFailurePhase === null ||
      outcome.firstFailurePhase === "call") &&
    outcome.confirmed === true &&
    outcome.disposed === true &&
    outcome.released === true;
  const complete =
    acknowledged &&
    !missing &&
    verified.settlementVerified &&
    isDeepStrictEqual(
      outcome.executedCases,
      material.source.bundle.cases
        .filter((row) => row.execution)
        .map((row) => row.caseId),
    );
  if (complete && released) {
    // Compare-and-swap the outstanding hold and publish precisely the bytes
    // and independent pin that passed, without a second read of mutable data.
    try {
      const committed = await sources.commitOnce(
        key,
        structuredClone({
          control,
          outcome,
          originalConclusion,
          waiting,
          record,
          receiptBytes,
          pin,
        }),
      );
      if (committed === true)
        return originalConclusion === "success" ? "passed" : "failed";
    } catch {
      // An ambiguous write leaves either the full hold or a completed
      // settlement. Never turn a failed commit acknowledgement into a lock.
    }
    return "failed";
  }
  if (
    acknowledged &&
    !verified.budgetExceeded &&
    (complete ||
      (missing && verified.accountedUsdMicros === control.holdUsdMicros))
  ) {
    await sources.defer(key, waiting, {
      originalConclusion: originalConclusion ?? priorConclusion ?? null,
      accountedUsdMicros: control.holdUsdMicros,
      observed: { ...previous, ...observed },
    });
    return "failed";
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
    reason: verified.reason ?? "execution_unconfirmed",
    accountedUsdMicros: verified.settlementVerified
      ? control.holdUsdMicros
      : verified.accountedUsdMicros,
  });
  return "failed";
}
