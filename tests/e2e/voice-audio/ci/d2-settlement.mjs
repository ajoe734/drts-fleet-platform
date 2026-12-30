import policy from "./d2-approval.json" with { type: "json" };
import {
  LIVE,
  caseId,
  check,
  commitSha,
  controlledArtifact,
  hash,
  list,
  manifestBytes,
  manifestSha256,
  nat,
  oneOf,
  positive,
  shape,
} from "../evidence/format.mjs";
import { verifyArtifactBytes } from "../evidence/store.mjs";
import { validateBundle } from "../evidence/validate.mjs";
import { preflightApprovedD2 } from "./d2-approval.mjs";
import { verifyUploadSummary } from "./upload-summary.mjs";

const need = (ok) => check(ok, "settlement", "unverified");
const supplied = (value) => need(value !== undefined);
const identity = { runId: positive, attempt: oneOf(1), jobId: positive };
const controlShape = shape(
  {
    ...identity,
    controllerSha: commitSha,
    candidateSha: commitSha,
    approvalSha256: hash,
    authorizationSha256: hash,
    pricingSha256: hash,
    holdUsdMicros: positive,
    budgetReservation: controlledArtifact,
    request: supplied,
    preflight: supplied,
    uploadControl: supplied,
  },
  { costReceipt: supplied },
);
const evidenceShape = shape(
  {},
  {
    run: supplied,
    job: supplied,
    source: supplied,
    artifacts: supplied,
    upload: supplied,
    costBytes: supplied,
    record: supplied,
    receiptBytes: supplied,
  },
);
const pinShape = shape({ ...identity, recordSha256: hash });
const conclusion = oneOf(
  "success",
  "failure",
  "cancelled",
  "timed_out",
  "skipped",
);

function githubMatches(control, run, job) {
  const { runId, attempt, jobId, controllerSha, uploadControl } = control;
  positive(run.workflow_id, "workflow");
  return (
    controllerSha !== "0".repeat(40) &&
    run.repository.full_name === "ajoe734/drts-fleet-platform" &&
    run.path === ".github/workflows/voice-audio-e2e.yml" &&
    run.event === "workflow_dispatch" &&
    run.head_branch === "main" &&
    run.id === runId &&
    run.run_attempt === attempt &&
    run.head_sha === controllerSha &&
    job.run_id === runId &&
    job.run_attempt === attempt &&
    job.head_sha === controllerSha &&
    job.id === jobId &&
    job.name === "D2 approval and budget preflight" &&
    job.status === "completed" &&
    job.conclusion === uploadControl.conclusion &&
    uploadControl.workflowRunId === String(runId) &&
    uploadControl.workflowRunAttempt === String(attempt) &&
    uploadControl.candidateSha === control.candidateSha
  );
}

// d2-ledger's stoppedBeforePreflight is private. Keep this proof specific
// to the checked workflow and test the same job against the real next ledger.
const guardSteps = [
  "Set up job",
  "Require protected main and a first attempt",
  "Run actions/checkout@v4",
  "Run actions/checkout@v4",
  "Run actions/setup-node@v4",
  "Measure both clean checkouts",
  "Verify this run's approvals, environment and preflightApprovedD2",
  "Run actions/upload-artifact@v4",
];

function stoppedBeforePreflight({ conclusion, steps }) {
  return (
    ["failure", "cancelled", "skipped"].includes(conclusion) &&
    Array.isArray(steps) &&
    guardSteps.every((name, i) => steps[i]?.name === name) &&
    steps[0].conclusion === "success" &&
    ["failure", "cancelled"].includes(steps[1].conclusion) &&
    steps.every(
      (step, i) =>
        step.number === i + 1 &&
        step.status === "completed" &&
        (i < 2 ||
          (i === steps.length - 1 && step.name === "Complete job") ||
          (step.conclusion === "skipped" &&
            step.started_at === null &&
            step.completed_at === null)),
    )
  );
}

function reservation({ runId, attempt, candidateSha, holdUsdMicros }) {
  return {
    version: 1,
    taskId: policy.taskId,
    runId,
    attempt,
    candidateSha,
    reservedUsdMicros: holdUsdMicros,
  };
}

// Recheck the protected pre-execution snapshot at its original clock. The
// workflow's public preflight summary cannot supply any of these inputs.
function checkApproval(control, approved, bundle, artifacts) {
  const { request, preflight, uploadControl } = control;
  const { approval, environment, hosted } = preflight;
  need(
    approved.ok &&
      approved.candidateSha === control.candidateSha &&
      approved.runId === control.runId &&
      preflight.run.attempt === control.attempt &&
      approved.approvalSha256 === control.approvalSha256 &&
      approval.authorizationSha256 === control.authorizationSha256 &&
      hosted.pricing.sha256 === control.pricingSha256 &&
      approved.holdUsdMicros === control.holdUsdMicros,
  );
  positive(environment.settings.id, "environment");
  for (const review of approval.history)
    for (const env of review.environments)
      if (env.name === approved.environment)
        need(env.id === environment.settings.id);

  const { executionAuthorization, budgetReservation, ...planned } =
    bundle.run.scope;
  const { run } = request.provider;
  need(
    executionAuthorization.sha256 === control.authorizationSha256 &&
      manifestSha256(planned) === manifestSha256(run.scope) &&
      manifestSha256(bundle.run.scope) === uploadControl.pins.scopeSha256 &&
      bundle.plan.cases.length === run.cases.length &&
      bundle.plan.cases.every(
        (entry, i) =>
          entry.caseId === run.cases[i] &&
          entry.audioSource === "synthetic_tts",
      ),
  );
  const grant = hosted.provider.receipt;
  need(manifestBytes(grant).equals(artifacts.get(executionAuthorization.uri)));
  need(
    budgetReservation.sha256 === control.budgetReservation.sha256 &&
      manifestBytes(reservation(control)).equals(
        artifacts.get(budgetReservation.uri),
      ),
  );
  for (const { execution } of bundle.cases) {
    if (!execution) continue;
    need(
      execution.startedAt >= hosted.provider.now &&
        execution.endedAt <= run.validUntil &&
        execution.endedAt <= hosted.pricing.validUntil,
    );
  }
}

const connectionShape = shape({
  sessionIdHash: hash,
  inputAudioMs: nat,
  outputAudioMs: nat,
  inputTokens: nat,
  outputTokens: nat,
  audioInputUsdMicros: nat,
  audioOutputUsdMicros: nat,
  textInputUsdMicros: nat,
  textOutputUsdMicros: nat,
});
const chargeShape = shape({
  caseId,
  attemptIdHash: (value, path) => {
    if (value !== null) hash(value, path);
  },
  connections: list(connectionShape),
  jobCpuUsdMicros: nat,
  jobMemoryUsdMicros: nat,
  ttsUsdMicros: nat,
  geoUsdMicros: nat,
});

// Partial readings can only raise the amount retained on refusal. A missing
// or malformed field cannot offset a charge, nor prove a zero settlement.
const amount = (value) =>
  Number.isSafeInteger(value) && value > 0 ? value : 0;
function sumRows(rows, cost) {
  if (!Array.isArray(rows)) return 0;
  return Array.prototype.reduce.call(rows, (sum, row) => sum + cost(row), 0);
}

function caseCost(row) {
  return (
    amount(row?.jobCpuUsdMicros) +
    amount(row?.jobMemoryUsdMicros) +
    amount(row?.ttsUsdMicros) +
    amount(row?.geoUsdMicros) +
    sumRows(
      row?.connections,
      (item) =>
        amount(item?.audioInputUsdMicros) +
        amount(item?.audioOutputUsdMicros) +
        amount(item?.textInputUsdMicros) +
        amount(item?.textOutputUsdMicros),
    )
  );
}

function checkCase(row, record, artifacts, { runId, attempt, jobId }) {
  const { execution } = record;
  need(row.caseId === record.caseId);
  if (!execution) {
    need(
      row.attemptIdHash === null &&
        row.connections.length === 0 &&
        caseCost(row) === 0,
    );
    return;
  }
  const { usage, provider, tools, media } = execution.observed;
  need(row.attemptIdHash === execution.correlation.attemptIdHash);
  // Failed and cancelled calls need the same connection coverage as passes.
  // A reconnect is a different charge even when both calls have identical totals.
  const sessions = new Set(
    provider?.events.map((event) => event.sessionIdHash),
  );
  const opened = new Set();
  for (const { kind, sessionIdHash } of provider?.events ?? []) {
    if (kind !== "session_created") continue;
    need(!opened.has(sessionIdHash));
    opened.add(sessionIdHash);
  }
  for (const tool of tools ?? [])
    need(sessions.has(tool.providerSessionIdHash));
  if (media?.assistantOutput)
    need(sessions.has(media.assistantOutput.providerSessionIdHash));
  need(
    sessions.size === usage.providerSessions &&
      sessions.size === row.connections.length,
  );
  for (const { sessionIdHash } of row.connections)
    need(sessions.delete(sessionIdHash));
  for (const key of [
    "inputAudioMs",
    "outputAudioMs",
    "inputTokens",
    "outputTokens",
  ]) {
    need(
      row.connections.reduce((sum, item) => sum + item[key], 0) === usage[key],
    );
  }
  need(usage.billedUsdMicros === caseCost(row));
  need(
    manifestBytes({
      runId,
      attempt,
      jobId,
      runIdHash: record.runIdHash,
      ...row,
    }).equals(artifacts.get(usage.trace.uri)),
  );
}

function readReceipt(reference, bytes) {
  verifyArtifactBytes(reference, bytes);
  return JSON.parse(Buffer.from(bytes).toString("utf8"));
}

// The cost source pins the bytes independently. Only a canonical, fully
// bound bill can settle, even if its amount was already visible.
function checkBill(control, bytes, bill) {
  need(bill);
  const { cases, billedUsdMicros } = bill;
  nat(billedUsdMicros, "billed");
  const expected = {
    ...reservation(control),
    jobId: control.jobId,
    controllerSha: control.controllerSha,
    approvalSha256: control.approvalSha256,
    authorizationSha256: control.authorizationSha256,
    pricingSha256: control.pricingSha256,
    runSha256: control.uploadControl.runSha256,
    conclusion: control.uploadControl.conclusion,
    billedUsdMicros,
    cases,
  };
  need(Buffer.from(bytes).equals(manifestBytes(expected)));
}

// One incomplete source must not hide an overrun reported by another.
// An absent reading is never eligible for settlement, even at zero.
function reading(read) {
  try {
    return read();
  } catch {
    return null;
  }
}

function readCosts(control, evidence) {
  const bill = reading(() =>
    readReceipt(control.costReceipt, evidence.costBytes),
  );
  const total = sumRows(bill?.cases, caseCost);
  const usage = reading(() =>
    sumRows(evidence.source.bundle.cases, (row) =>
      amount(row?.execution?.observed?.usage?.billedUsdMicros),
    ),
  );
  const record = reading(() => evidence.record.settledUsdMicros);
  const receipt = reading(() =>
    readReceipt(evidence.record.settlementReceipt, evidence.receiptBytes),
  );
  const reported = Math.max(
    amount(bill?.billedUsdMicros),
    total,
    usage ?? 0,
    amount(record),
    amount(receipt?.settledUsdMicros),
  );
  return { bill, total, reported };
}

function readReservation(control) {
  const row = reservation(control);
  positive(row.reservedUsdMicros, "hold");
  verifyArtifactBytes(control.budgetReservation, manifestBytes(row));
  return row.reservedUsdMicros;
}

/**
 * Compare private, independently obtained snapshots after teardown. This
 * function never writes a ledger, generates a pin, or releases a reservation.
 */
export async function verifyD2Settlement(control, evidence, pin) {
  const locked = reading(() => structuredClone(control));
  const snapshot = reading(() => structuredClone(evidence));
  // Even an unclonable input may contain a readable overrun. Only the
  // snapshots can pass the checks below, never the diagnostic fallback.
  const { bill, total, reported } = readCosts(
    locked ?? control,
    snapshot ?? evidence,
  );
  const reserved = reading(() => readReservation(locked ?? control));
  const approved = reading(() =>
    preflightApprovedD2(locked.request, locked.preflight),
  );
  const authorized = approved?.ok ? approved.holdUsdMicros : null;
  // Disagreement must neither release a larger hold nor raise a lower cap.
  const hold =
    Math.max(reserved ?? 0, authorized ?? 0) || policy.perRunUsdMicros;
  const ceiling = Math.min(
    reserved ?? policy.perRunUsdMicros,
    authorized ?? policy.perRunUsdMicros,
  );
  let originalConclusion = null;
  let reason = "invalid_control";
  try {
    const { uploadControl } = locked;
    conclusion(uploadControl.conclusion, "conclusion");
    originalConclusion = uploadControl.conclusion;
    controlShape(locked, "control");
    evidenceShape(snapshot, "evidence");
    const independent = structuredClone(pin);
    const {
      run,
      job,
      source,
      artifacts,
      upload,
      costBytes,
      record,
      receiptBytes,
    } = snapshot;
    const bundle = source?.bundle;

    reason = "github_mismatch";
    need(githubMatches(locked, run, job));
    reason = "approval_mismatch";
    checkApproval(locked, approved, bundle, artifacts);

    reason = "usage_unverified";
    const summary = validateBundle(bundle, uploadControl.pins);
    need(
      summary.evidenceClass === LIVE &&
        summary.runSha256 === uploadControl.runSha256 &&
        summary.casesWithUnverifiedUsage === 0 &&
        summary.budgetVerified &&
        !summary.budgetExceeded,
    );
    reason = "cost_receipt_unverified";
    checkBill(locked, costBytes, bill);
    reason = "charges_unverified";
    list(chargeShape, 1)(bill.cases, "charges");
    nat(total, "total");
    need(bill.cases.length === bundle.cases.length);
    for (const [i, row] of bill.cases.entries())
      checkCase(row, bundle.cases[i], artifacts, locked);
    need(total === bill.billedUsdMicros && total === summary.billedUsdMicros);
    reason = "zero_unverified";
    need(
      total === 0
        ? stoppedBeforePreflight(job) &&
            bundle.cases.every((row) => !row.execution)
        : !stoppedBeforePreflight(job),
    );

    reason = "record_mismatch";
    nat(record.settledUsdMicros, "settled");
    const settlement = { ...reservation(locked), settledUsdMicros: total };
    const { settlementReceipt, ...fields } = record;
    const expected = manifestBytes(settlement);
    need(expected.equals(manifestBytes(fields)));
    reason = "receipt_unverified";
    verifyArtifactBytes(settlementReceipt, receiptBytes);
    need(expected.equals(receiptBytes));
    need(
      !locked.preflight.spend.records.some(
        (prior) => prior.settlementReceipt?.uri === settlementReceipt.uri,
      ),
    );
    reason = "pin_mismatch";
    pinShape(independent, "pin");
    need(
      independent.jobId === locked.jobId &&
        independent.runId === locked.runId &&
        independent.attempt === locked.attempt &&
        independent.recordSha256 === manifestSha256(record),
    );

    // verifyUploadSummary runs verifyBundleArtifacts over this same snapshot.
    reason = "upload_unverified";
    const checked = await verifyUploadSummary(
      uploadControl,
      source,
      artifacts,
      upload,
    );
    need(checked.summaryVerified);
    reason = null;
  } catch {
    // Never propagate arbitrary fields, identifiers or diagnostic text.
  }
  const budgetExceeded = reported > ceiling;
  if (budgetExceeded) reason = "budget_exceeded";
  return Object.freeze({
    settlementVerified: reason === null,
    reason,
    originalConclusion,
    accountedUsdMicros: reason === null ? total : Math.max(hold, reported),
    budgetExceeded,
    liveAuthorized: false,
    livePasses: 0,
  });
}
