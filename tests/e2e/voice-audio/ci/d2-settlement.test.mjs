import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Socket } from "node:net";
import { after, mock, test } from "node:test";
import policy from "./d2-approval.json" with { type: "json" };
import {
  LIVE,
  artifactRef,
  digestBytes,
  manifestBytes,
  manifestSha256,
} from "../evidence/format.mjs";
import {
  pricingSha256,
  PINNED_PRICED_PROFILES,
} from "../provider/preflight.mjs";
import { preflightApprovedD2 } from "./d2-approval.mjs";
import { preflightD2Ledger } from "./d2-ledger.mjs";
import { buildUploadSummary, verifyUploadSummary } from "./upload-summary.mjs";
import { verifyD2Settlement } from "./d2-settlement.mjs";

const offline = () => assert.fail("unexpected network activity");
const fetchGuard = mock.method(globalThis, "fetch", offline);
const socketGuard = mock.method(Socket.prototype, "connect", offline);
after(() => {
  mock.restoreAll();
  assert.equal(fetchGuard.mock.callCount(), 0);
  assert.equal(socketGuard.mock.callCount(), 0);
});

// As in compose/booking-archive.test.mjs, use the synthetic v2 recording,
// including real WAV checks, without registering the evidence suite twice.
const url = new URL("../evidence/evidence.test.mjs", import.meta.url);
const fixtureSource = (await readFile(url, "utf8"))
  .split('test("live booking binds bidirectional audio')[0]
  .replace(
    /from "(\.{1,2}\/[^"\n]+)"/gu,
    (_, relative) => `from "${new URL(relative, url).href}"`,
  );
const { example, artifactBytes, resealCases } = await import(
  `data:text/javascript;base64,${Buffer.from(
    fixtureSource + "\nexport {example, artifactBytes, resealCases};\n",
  ).toString("base64")}`
);

const now = "2026-12-29T11:59:59.000Z";
const validFrom = "2026-12-29T11:00:00.000Z";
const validUntil = "2026-12-29T13:00:00.000Z";
const controllerSha = "cd".repeat(20);
const hold = 4_000_000;
const name = "D2 approval and budget preflight";
const id = (label) => digestBytes("synthetic:" + label);
function manual(runId) {
  return {
    id: runId,
    run_attempt: 1,
    head_sha: controllerSha,
    head_branch: "main",
    workflow_id: 20,
    event: "workflow_dispatch",
    repository: { full_name: "ajoe734/drts-fleet-platform" },
    path: ".github/workflows/voice-audio-e2e.yml",
  };
}

function stopped() {
  return [
    "Set up job",
    "Require protected main and a first attempt",
    "Run actions/checkout@v4",
    "Run actions/checkout@v4",
    "Run actions/setup-node@v4",
    "Measure both clean checkouts",
    "Verify this run's approvals, environment and preflightApprovedD2",
    "Run actions/upload-artifact@v4",
  ].map((name, i) => ({
    number: i + 1,
    name,
    status: "completed",
    conclusion: ["success", "failure"][i] ?? "skipped",
    started_at: i < 2 ? now : null,
    completed_at: i < 2 ? now : null,
  }));
}

function stage(bytes) {
  const ref = artifactRef(digestBytes(bytes));
  artifactBytes.set(ref.uri, bytes);
  return ref;
}

function collect(bundle) {
  const artifacts = new Map();
  function visit(node) {
    if (!node || typeof node !== "object") return;
    if (node.uri) artifacts.set(node.uri, artifactBytes.get(node.uri));
    else Object.values(node).forEach(visit);
  }
  visit(bundle);
  return artifacts;
}

function grant(run, candidateSha, planned, cases) {
  const proposal = {
    scope: planned,
    cases,
    validFrom,
    validUntil,
    dataScope: "isolated_synthetic",
    projectIdHash: id("project"),
    runnerIdHash: id("runner"),
    runtimePrincipalHash: id("principal"),
  };
  const request = {
    candidateSha,
    profile: LIVE,
    provider: { run: proposal, output: [] },
  };
  const receipt = {
    version: 1,
    taskId: "VOICE-E2E-LIVE-PROVIDER-001",
    decision: "approved",
    approverIdHash: id("owner"),
    run: structuredClone(proposal),
  };
  const executionAuthorization = stage(manifestBytes(receipt));
  const settings = {
    id: 10,
    name: policy.environment,
    can_admins_bypass: false,
    deployment_branch_policy: {
      custom_branch_policies: true,
      protected_branches: false,
    },
    protection_rules: [
      {
        type: "required_reviewers",
        prevent_self_review: true,
        reviewers: [{ type: "User", reviewer: { ...policy.approver } }],
      },
    ],
  };
  const preflight = {
    run,
    hosted: {
      event: "workflow_dispatch",
      candidateSha,
      checkoutSha: candidateSha,
      pricing: { sha256: pricingSha256, validFrom, validUntil },
      provider: { now, executionAuthorization, receipt },
      artifacts: collect([executionAuthorization, planned.pbxModuleManifest]),
    },
    approval: {
      taskId: policy.taskId,
      approverIdHash: receipt.approverIdHash,
      authorizationSha256: executionAuthorization.sha256,
      history: [
        {
          state: "approved",
          user: { ...policy.approver },
          comment: "private-comment",
          environments: [{ id: 10, name: policy.environment }],
        },
      ],
    },
    environment: { readAt: now, settings },
    capabilities: Object.fromEntries(
      policy.excluded.map((key) => [key, false]),
    ),
    spend: { readAt: now, runs: [run], records: [], receipts: new Map() },
  };
  const approved = preflightApprovedD2(request, preflight);
  assert.equal(approved.ok, true, approved.reason);
  assert.equal(approved.holdUsdMicros, hold);
  assert.notEqual(approved.reservedUsdMicros, hold);
  return {
    request,
    preflight,
    approvalSha256: approved.approvalSha256,
    authorizationSha256: executionAuthorization.sha256,
  };
}

// One charge per connection (100 micros). Every other item is explicit,
// including zero-priced items. The job allocation is included exactly once.
function connection(sessionIdHash) {
  return {
    sessionIdHash,
    inputAudioMs: 60,
    outputAudioMs: 60,
    inputTokens: 10,
    outputTokens: 8,
    audioInputUsdMicros: 30,
    audioOutputUsdMicros: 60,
    textInputUsdMicros: 4,
    textOutputUsdMicros: 6,
  };
}
function sealBill(f) {
  f.evidence.costBytes = manifestBytes(f.bill);
  f.control.costReceipt = artifactRef(digestBytes(f.evidence.costBytes));
}
async function publish(f) {
  const { source } = f.evidence;
  const { bundle } = source;
  resealCases(bundle);
  const { uploadControl } = f.control;
  uploadControl.runSha256 = manifestSha256(bundle.run);
  uploadControl.pins.scopeSha256 = manifestSha256(bundle.run.scope);
  const artifacts = collect(bundle);
  const staged = await buildUploadSummary(uploadControl, source, artifacts);
  assert.ok(staged.summaryVerified, staged.reason);
  Object.assign(f.evidence, { artifacts, upload: staged.upload });
  f.bill.runSha256 = uploadControl.runSha256;
  sealBill(f);
}

async function fixture(
  conclusion = "failure",
  { runId = 31, zero = false, cost = zero ? 0 : 1000, mixed = false } = {},
) {
  const jobId = runId * 10;
  const run = { runId, attempt: 1 };
  const success = conclusion === "success";
  const caseId = success ? "VA-R03" : "VA-R06";
  const { bundle, pins } = example({ caseKey: caseId });
  const { execution } = bundle.cases[0];
  execution.startedAt = "2026-12-29T12:00:00.000Z";
  execution.endedAt = "2026-12-29T12:00:01.000Z";
  const { observed, correlation } = execution;
  const { scope } = bundle.run;
  bundle.cases[0].runIdHash = bundle.run.runIdHash = id("run-" + runId);
  scope.runNamespaceHash = observed.db.namespaceHash = id("namespace-" + runId);
  if (mixed) {
    bundle.plan.cases.push(example({ caseKey: "VA-R03" }).bundle.plan.cases[0]);
    bundle.cases.push({
      caseId: "VA-R03",
      runIdHash: bundle.run.runIdHash,
      version: 2,
      status: "not_run",
    });
    bundle.run.planSha256 = pins.planSha256 = manifestSha256(bundle.plan);
  }
  const { candidateSha } = scope;
  const profile = PINNED_PRICED_PROFILES[0];
  Object.assign(observed.provider, profile);
  Object.assign(scope, profile, {
    costCeilingUsdMicros: hold,
    pricingSha256,
    profile: LIVE,
  });
  const planned = { ...scope };
  delete planned.executionAuthorization;
  delete planned.budgetReservation;
  const snapshot = grant(
    run,
    candidateSha,
    planned,
    bundle.plan.cases.map((entry) => entry.caseId),
  );
  const reservation = {
    version: 1,
    taskId: policy.taskId,
    ...run,
    candidateSha,
    reservedUsdMicros: hold,
  };
  const budgetReservation = stage(manifestBytes(reservation));
  scope.executionAuthorization =
    snapshot.preflight.hosted.provider.executionAuthorization;
  scope.budgetReservation = budgetReservation;
  const sessions = [observed.provider.events[0].sessionIdHash];
  if (zero) {
    bundle.cases[0] = {
      caseId,
      runIdHash: bundle.run.runIdHash,
      version: 2,
      status: "not_run",
    };
  } else if (!success) {
    const stage = cost > hold ? "COST_BUDGET" : "PROVIDER_AUDIO";
    const trace = observed.provider.timeline;
    sessions.push(id("reconnect"));
    observed.provider.events = sessions.flatMap((sessionIdHash, i) => [
      { kind: "session_created", sessionIdHash, atMs: i * 50 + 20 },
      { kind: "disconnected", sessionIdHash, atMs: i * 50 + 40 },
    ]);
    execution.observed = { provider: observed.provider, usage: observed.usage };
    execution.checkpoints = [{ stage, trace, result: "fail", atMs: 100 }];
    bundle.cases[0] = {
      caseId,
      version: 2,
      runIdHash: bundle.run.runIdHash,
      status: "fail",
      execution,
      failure: { firstFailedStage: stage, lastSuccessfulStage: null, trace },
    };
  }
  const connections = zero ? [] : sessions.map(connection);
  const row = {
    caseId,
    attemptIdHash: zero ? null : correlation.attemptIdHash,
    connections,
    jobCpuUsdMicros: zero ? 0 : cost - 100 * connections.length - 100,
    jobMemoryUsdMicros: zero ? 0 : 20,
    ttsUsdMicros: zero ? 0 : 80,
    geoUsdMicros: 0,
  };
  if (!zero) {
    const n = sessions.length;
    Object.assign(observed.usage, {
      providerSessions: n,
      inputAudioMs: n * 60,
      outputAudioMs: n * 60,
      inputTokens: n * 10,
      outputTokens: n * 8,
      billedUsdMicros: cost,
      trace: stage(
        manifestBytes({
          ...run,
          jobId,
          runIdHash: bundle.run.runIdHash,
          ...row,
        }),
      ),
    });
  }
  const identity = {
    candidateSha,
    checkoutSha: candidateSha,
    workerSha: candidateSha,
    apiSha: candidateSha,
    schemaSha: candidateSha,
    workflowRunId: String(runId),
    workflowRunAttempt: "1",
  };
  const control = {
    ...run,
    jobId,
    controllerSha,
    candidateSha,
    ...snapshot,
    pricingSha256,
    holdUsdMicros: hold,
    budgetReservation,
    uploadControl: {
      ...identity,
      pins,
      retentionDays: 7,
      conclusion,
      cleanupConclusion: "success",
    },
  };
  const settlement = { ...reservation, settledUsdMicros: cost };
  const receiptBytes = manifestBytes(settlement);
  const record = {
    ...settlement,
    settlementReceipt: artifactRef(digestBytes(receiptBytes)),
  };
  // Simulate issuance once, before any subsequent changes to the readback.
  const pin = { ...run, jobId, recordSha256: manifestSha256(record) };
  const evidence = {
    source: { ...identity, bundle },
    run: manual(runId),
    job: {
      id: jobId,
      run_id: runId,
      run_attempt: 1,
      name,
      status: "completed",
      conclusion,
      head_sha: controllerSha,
      steps: zero ? stopped() : [],
    },
    record,
    receiptBytes,
  };
  const bill = {
    ...reservation,
    jobId,
    controllerSha,
    approvalSha256: snapshot.approvalSha256,
    authorizationSha256: snapshot.authorizationSha256,
    pricingSha256,
    conclusion,
    billedUsdMicros: cost,
    cases: [row],
  };
  if (mixed)
    bill.cases.push({
      caseId: "VA-R03",
      attemptIdHash: null,
      connections: [],
      jobCpuUsdMicros: 0,
      jobMemoryUsdMicros: 0,
      ttsUsdMicros: 0,
      geoUsdMicros: 0,
    });
  const f = { control, evidence, pin, bill };
  await publish(f);
  return f;
}

const verify = ({ control, evidence, pin }) =>
  verifyD2Settlement(control, evidence, pin);
function result(conclusion, amount, reason = null) {
  return {
    settlementVerified: reason === null,
    reason,
    originalConclusion: conclusion,
    accountedUsdMicros: amount,
    budgetExceeded: reason === "budget_exceeded",
    liveAuthorized: false,
    livePasses: 0,
  };
}
async function refused(f, reason, amount = hold) {
  assert.deepEqual(
    await verify(f),
    result(f.control.uploadControl.conclusion, amount, reason),
  );
}

test("a passing v2 bundle and a completed job settle only the actual cost", async () => {
  const f = await fixture("success");
  assert.deepEqual(await verify(f), result("success", 1000));
});
test("a failed two-connection call still settles its cost", async () => {
  const f = await fixture();
  assert.deepEqual(await verify(f), result("failure", 1000));
});

test("a cancelled batch still needs a distinct bill entry for the unstarted case", async () => {
  const original = await fixture("cancelled", { mixed: true });
  assert.deepEqual(await verify(original), result("cancelled", 1000));
  for (const change of [
    (rows) => rows.pop(),
    (rows) => rows.reverse(),
    (rows) => (rows[1].caseId = rows[0].caseId),
    (rows) => (rows[1].attemptIdHash = rows[0].attemptIdHash),
    (rows) => rows[1].connections.push(rows[0].connections[0]),
  ]) {
    const f = structuredClone(original);
    change(f.bill.cases);
    sealBill(f);
    await refused(f, "charges_unverified");
  }
});

// Only the transport and the three stores are simulated. Pass the original
// v1 rows, independently kept pins, bytes and completed jobs to DEV-27.
async function nextLedger(previous) {
  const { control } = await fixture("success", { runId: 99 });
  const { hosted, approval, environment, run, capabilities } =
    control.preflight;
  const { now: time, ...provider } = hosted.provider;
  const { history, ...approver } = approval;
  const rows = previous.map((f) => f.evidence.record);
  const pins = previous.map((f) => f.pin);
  const inventory = (rows) => ({ readAt: time, totalCount: rows.length, rows });
  const runs = [manual(run.runId), ...previous.map((f) => f.evidence.run)];
  const jobs = [
    {
      id: 990,
      run_id: run.runId,
      run_attempt: 1,
      head_sha: controllerSha,
      name,
      status: "in_progress",
      conclusion: null,
    },
    ...previous.map((f) => f.evidence.job),
  ];
  const sources = {
    clock: () => time,
    readRecords: () => inventory(rows),
    readPins: () => inventory(pins),
    readReceipt: (uri) => ({
      readAt: time,
      bytes:
        previous.find((f) => f.evidence.record.settlementReceipt.uri === uri)
          ?.evidence.receiptBytes ?? null,
    }),
    async get(url) {
      const path = new URL(url).pathname.split("/drts-fleet-platform/")[1];
      if (path === "environments/voice-audio-d2")
        return Response.json(environment.settings);
      if (path === "actions/runs/99/approvals") return Response.json(history);
      if (path === "actions/workflows/voice-audio-e2e.yml/runs")
        return Response.json({ total_count: runs.length, workflow_runs: runs });
      const job = jobs.find(
        (j) => path === `actions/runs/${j.run_id}/attempts/1/jobs`,
      );
      assert.ok(job);
      return Response.json({ total_count: 1, jobs: [job] });
    },
  };
  return preflightD2Ledger(
    control.request,
    { run, hosted: { ...hosted, provider }, approval: approver, capabilities },
    sources,
  );
}

test("the next D2 ledger counts success, failure and cancellation once, with the same v1 receipts", async () => {
  const previous = [];
  for (const [runId, conclusion, cost] of [
    [21, "success", 1200],
    [22, "failure", 2500],
    [23, "cancelled", 3500],
  ]) {
    const f = await fixture(conclusion, { runId, cost });
    assert.deepEqual(await verify(f), result(conclusion, cost));
    previous.push(f);
  }
  const next = await nextLedger(previous);
  assert.equal(next.ok, true, next.reason);
  assert.equal(next.spentUsdMicros, 7200);
  assert.equal(next.holdUsdMicros, hold);
  assert.equal(next.remainingUsdMicros, policy.totalUsdMicros - hold - 7200);
  assert.equal(next.liveAuthorized, false);
  assert.equal(next.livePasses, 0);
  previous[1].evidence.receiptBytes = null;
  const conservative = await nextLedger(previous);
  assert.equal(conservative.spentUsdMicros, hold + 4700);
});

test("only a complete guard stop and independent zero bill agree with next-run accounting", async () => {
  const f = await fixture("cancelled", { zero: true });
  assert.deepEqual(await verify(f), result("cancelled", 0));
  assert.equal((await nextLedger([f])).spentUsdMicros, 0);
  for (const breakProof of [
    (job) => delete job.steps,
    (job) => job.steps.splice(0, 6),
    (job) => (job.steps[0].conclusion = "failure"),
    (job) => (job.steps[6].completed_at = now),
    (job) => (job.steps[5].started_at = now),
    (job) => (job.steps[1].conclusion = "success"),
    (job) => (job.steps[7].name = "unexpected step"),
  ]) {
    const changed = structuredClone(f);
    breakProof(changed.evidence.job);
    await refused(changed, "zero_unverified");
    assert.equal((await nextLedger([changed])).ok, false);
  }
  delete f.evidence.costBytes;
  await refused(f, "cost_receipt_unverified");
});

test("a stopped job cannot incur charges and an unstarted case cannot have a free connection", async () => {
  const f = await fixture("cancelled", { mixed: true });
  f.evidence.job.steps = stopped();
  await refused(f, "zero_unverified");
  f.evidence.job.steps = [];
  const unused = connection(id("unstarted"));
  for (const key of Object.keys(unused))
    if (key !== "sessionIdHash") unused[key] = 0;
  f.bill.cases[1].connections.push(unused);
  sealBill(f);
  await refused(f, "charges_unverified");
});

test("the upload alone still verifies with a swapped job or a missing reconnect charge", async () => {
  const f = await fixture("cancelled");
  const { source, artifacts, upload, job } = f.evidence;
  job.id++;
  const summary = await verifyUploadSummary(
    f.control.uploadControl,
    source,
    artifacts,
    upload,
  );
  assert.equal(summary.summaryVerified, true);
  await refused(f, "github_mismatch");
  job.id--;
  // The invoice remains canonical, repinned and arithmetically balanced.
  // Only the second observed session and its usage are now missing.
  const row = f.bill.cases[0];
  row.connections.pop();
  row.jobCpuUsdMicros += 100;
  sealBill(f);
  assert.equal(
    (
      await verifyUploadSummary(
        f.control.uploadControl,
        source,
        artifacts,
        upload,
      )
    ).summaryVerified,
    true,
  );
  await refused(f, "charges_unverified");
});

test("a different run, attempt, job, checkout or controller cannot replace a pinned identity", async () => {
  const original = await fixture();
  for (const change of [
    ({ run }) => run.id++,
    ({ run }) => run.run_attempt++,
    ({ run }) => (run.head_branch = "dev"),
    ({ run, source }) => (run.head_sha = source.candidateSha),
    ({ run }) => (run.event = "pull_request"),
    ({ run }) => (run.path = ".github/workflows/another.yml"),
    ({ run }) => (run.repository.full_name = "another/repository"),
    ({ job }) => job.run_id++,
    ({ job }) => job.run_attempt++,
    ({ job, source }) => (job.head_sha = source.candidateSha),
    ({ job }) => (job.name = "another job"),
    ({ job }) => (job.status = "in_progress"),
    ({ job }) => (job.conclusion = "success"),
    ({ run, job, source }) =>
      (run.head_sha = job.head_sha = source.candidateSha),
  ]) {
    const f = structuredClone(original);
    change(f.evidence);
    await refused(f, "github_mismatch");
  }
  for (const key of [
    "candidateSha",
    "checkoutSha",
    "workerSha",
    "apiSha",
    "schemaSha",
    "workflowRunId",
    "workflowRunAttempt",
  ]) {
    const f = structuredClone(original);
    f.evidence.source[key] = key.endsWith("Sha") ? controllerSha : "2";
    await refused(f, "upload_unverified");
  }
});

test("a matching upload and source cannot switch the GitHub run or attempt", async () => {
  for (const key of ["workflowRunId", "workflowRunAttempt"]) {
    const f = await fixture();
    f.control.uploadControl[key] = f.evidence.source[key] = "2";
    await publish(f);
    await refused(f, "github_mismatch");
  }
});

test("resealing the bundle cannot change the approved scope, cases or audio source", async () => {
  const original = await fixture("failure", { mixed: true });
  for (const change of [
    ({ run }) => (run.scope.promptSha256 = id("another prompt")),
    ({ plan }) => (plan.cases[0].audioSource = "human_consented"),
    ({ plan, cases }, bill) => {
      plan.cases[1] = example({ caseKey: "VA-B01" }).bundle.plan.cases[0];
      cases[1].caseId = bill.cases[1].caseId = "VA-B01";
    },
  ]) {
    const f = structuredClone(original);
    const { bundle } = f.evidence.source;
    change(bundle, f.bill);
    bundle.run.planSha256 = f.control.uploadControl.pins.planSha256 =
      manifestSha256(bundle.plan);
    await publish(f);
    await refused(f, "approval_mismatch");
  }
});

test("a resealed execution must end within both approval and pricing windows", async () => {
  for (const [pricingEnd, endedAt] of [
    ["2026-12-29T13:00:00.002Z", "2026-12-29T13:00:00.001Z"],
    ["2026-12-29T12:59:59.999Z", validUntil],
  ]) {
    const f = await fixture();
    f.control.preflight.hosted.pricing.validUntil = pricingEnd;
    assert.equal(
      preflightApprovedD2(f.control.request, f.control.preflight).ok,
      true,
    );
    f.evidence.source.bundle.cases[0].execution.endedAt = endedAt;
    await publish(f);
    await refused(f, "approval_mismatch");
  }
});

test("replay the real approval with its receipt, rates, environment and reservation", async () => {
  const original = await fixture();
  for (const change of [
    (c) => (c.approvalSha256 = id("other")),
    (c) => c.holdUsdMicros--,
    (c) => (c.authorizationSha256 = id("other")),
    (c) => (c.pricingSha256 = id("other")),
    (c) => (c.preflight.approval.history[0].state = "rejected"),
    (c) => c.preflight.approval.history[0].user.id++,
    (c) => c.preflight.approval.history[0].environments[0].id++,
    (c) => (c.preflight.approval.authorizationSha256 = id("other")),
    (c) =>
      (c.preflight.hosted.provider.receipt.run.projectIdHash = id("other")),
    (c) => (c.preflight.hosted.pricing.validUntil = now),
    (c) => c.preflight.hosted.artifacts.clear(),
    (c) => c.preflight.run.runId++,
    (c) => c.preflight.run.attempt++,
    (c) => (c.preflight.capabilities.pstn = true),
    (c) => (c.preflight = { kind: "d2_preflight", holdUsdMicros: hold }),
    (c) => (c.budgetReservation = artifactRef(id("other"))),
    (_, e) =>
      (e.source.bundle.run.scope.executionAuthorization = artifactRef(
        id("other"),
      )),
    (_, e) => e.source.bundle.run.scope.costCeilingUsdMicros--,
    (_, e) => (e.source.bundle.run.scope.pricingSha256 = id("other")),
    (_, e) => (e.source.bundle.cases[0].execution.startedAt = validFrom),
    (c, e) => e.artifacts.delete(c.budgetReservation.uri),
  ]) {
    const f = structuredClone(original);
    change(f.control, f.evidence);
    await refused(f, "approval_mismatch");
  }
});

test("a re-issued bill must cover every case, every connection and every charge, including explicit zeros", async () => {
  const original = await fixture();
  const fields = [
    "jobCpuUsdMicros",
    "jobMemoryUsdMicros",
    "ttsUsdMicros",
    "geoUsdMicros",
  ];
  for (const change of [
    ...fields.map((key) => (row) => delete row[key]),
    ...Object.keys(original.bill.cases[0].connections[0]).map(
      (key) => (row) => delete row.connections[1][key],
    ),
    (row) => (row.connections[1] = row.connections[0]),
    (row) => (row.connections[0].sessionIdHash = id("other")),
    (row) => row.connections[0].outputTokens++,
    (row) => row.connections[1].inputAudioMs++,
    (row) => (row.attemptIdHash = id("other")),
    (row) => (row.caseId = "VA-R03"),
    (row) => (row.geoUsdMicros = -1),
    (row) => {
      row.geoUsdMicros++;
      row.ttsUsdMicros--;
    },
    (row) => (row.private = "private-comment"),
    (_, bill) => bill.cases.push(bill.cases[0]),
    (_, bill) => (bill.cases = []),
    (_, bill) => bill.billedUsdMicros++,
  ]) {
    const f = structuredClone(original);
    change(f.bill.cases[0], f.bill);
    sealBill(f);
    await refused(f, "charges_unverified");
  }
});

test("the independent bill binds this job and run digest, regardless of identical totals", async () => {
  const original = await fixture();
  for (const field of [
    "taskId",
    "candidateSha",
    "controllerSha",
    "runId",
    "attempt",
    "jobId",
    "approvalSha256",
    "authorizationSha256",
    "pricingSha256",
    "reservedUsdMicros",
    "runSha256",
    "conclusion",
  ]) {
    const f = structuredClone(original);
    f.bill[field] =
      typeof f.bill[field] === "string" ? id("other") : f.bill[field] + 1;
    sealBill(f);
    await refused(f, "cost_receipt_unverified");
  }
  for (const change of [
    (f) => delete f.control.costReceipt,
    (f) => delete f.evidence.costBytes,
    (f) => f.evidence.costBytes[0]++,
    (f) => (f.control.costReceipt = artifactRef(id("other"))),
    (f) => {
      const raw = Buffer.from(f.evidence.costBytes)
        .toString()
        .replace('"ttsUsdMicros":80', '"ttsUsdMicros":9007199254740992');
      f.evidence.costBytes = Buffer.from(raw);
      f.control.costReceipt = artifactRef(digestBytes(raw));
    },
    (f) => {
      const raw = Buffer.from(f.evidence.costBytes)
        .toString()
        .replace('{"', '{"version":1,"');
      f.evidence.costBytes = Buffer.from(raw);
      f.control.costReceipt = artifactRef(digestBytes(raw));
    },
  ]) {
    const f = structuredClone(original);
    change(f);
    await refused(f, "cost_receipt_unverified");
  }
});

test("incomplete evidence on failure, cancellation or timeout never releases the hold", async () => {
  for (const conclusion of ["failure", "cancelled", "timed_out"]) {
    const f = await fixture(conclusion);
    assert.deepEqual(await verify(f), result(conclusion, 1000));
    delete f.evidence.source.bundle.cases[0].execution.observed.usage;
    await publish(f);
    await refused(f, "usage_unverified");
  }
});

test("receipt bytes, reserved and settled amounts, and the separate pin are all mandatory", async () => {
  const original = await fixture("cancelled");
  const foreign = await fixture("cancelled", { runId: 78 });
  for (const change of [
    (e) => delete e.record,
    (e) => delete e.record.settledUsdMicros,
    (e) => e.record.version++,
    (e) => e.record.runId++,
    (e) => e.record.attempt++,
    (e) => (e.record.candidateSha = controllerSha),
    (e) => (e.record.taskId = "VOICE-E2E-LIVE-PROVIDER-001"),
    (e) => e.record.reservedUsdMicros--,
    (e) => (e.record.settledUsdMicros = 0),
    (e) => (e.record.unknown = "private"),
    (e) => (e.record = foreign.evidence.record),
  ]) {
    const f = structuredClone(original);
    change(f.evidence);
    await refused(f, "record_mismatch");
  }
  for (const change of [
    (e) => delete e.record.settlementReceipt,
    (e) => delete e.receiptBytes,
    (e) => e.receiptBytes[0]++,
    (e) => (e.record.settlementReceipt.uri = "file:///private"),
    (e) => {
      e.record.settlementReceipt = foreign.evidence.record.settlementReceipt;
      e.receiptBytes = foreign.evidence.receiptBytes;
    },
  ]) {
    const f = structuredClone(original);
    change(f.evidence);
    await refused(f, "receipt_unverified");
  }
  for (const change of [
    (f) => delete f.pin,
    (f) => (f.pin.recordSha256 = id("other")),
    (f) => f.pin.runId++,
    (f) => f.pin.attempt++,
    (f) => f.pin.jobId++,
    (f) => (f.pin = foreign.pin),
  ]) {
    const f = structuredClone(original);
    change(f);
    await refused(f, "pin_mismatch");
  }
});

test("a one-micro overrun is never truncated, even without settlement bytes", async () => {
  const exact = await fixture("failure", { cost: hold });
  assert.deepEqual(await verify(exact), result("failure", hold));
  const f = await fixture("failure", { cost: hold + 1 });
  await refused(f, "budget_exceeded", hold + 1);
  delete f.evidence.receiptBytes;
  await refused(f, "budget_exceeded", hold + 1);
  delete f.evidence.record;
  delete f.evidence.costBytes;
  await refused(f, "budget_exceeded", hold + 1);
  exact.evidence.record.settledUsdMicros = hold + 1;
  delete exact.evidence.costBytes;
  await refused(exact, "budget_exceeded", hold + 1);
});

test("an unmapped charge on the pinned bill cannot hide an overrun", async () => {
  const f = await fixture("cancelled", { cost: hold - 100_000 });
  delete f.evidence.record;
  f.bill.billedUsdMicros = 4_500_000;
  f.bill.groundingUsdMicros = 600_000;
  sealBill(f);
  await refused(f, "budget_exceeded", 4_500_000);
  // Without an independent digest match the bytes cannot establish a cost.
  f.control.costReceipt = artifactRef(id("different bill"));
  await refused(f, "cost_receipt_unverified");
});

test("a pinned bill reports its overrun even when its bindings disagree", async () => {
  const original = await fixture("cancelled");
  for (const [key, value] of Object.entries({
    conclusion: "failure",
    runSha256: id("another run"),
    controllerSha: "ab".repeat(20),
    pricingSha256: id("another rate"),
  })) {
    const f = structuredClone(original);
    f.bill.billedUsdMicros = 4_500_000;
    f.bill[key] = value;
    sealBill(f);
    await refused(f, "budget_exceeded", 4_500_000);
  }
});

test("a forced stop before publication preserves the bill without a run digest", async () => {
  const f = await fixture("timed_out", { cost: 4_500_000 });
  for (const key of ["source", "artifacts", "upload", "record", "receiptBytes"])
    delete f.evidence[key];
  delete f.control.uploadControl.runSha256;
  delete f.bill.runSha256;
  sealBill(f);
  await refused(f, "budget_exceeded", 4_500_000);
  f.bill.runSha256 = null;
  sealBill(f);
  await refused(f, "budget_exceeded", 4_500_000);

  const under = await fixture("timed_out");
  delete under.control.uploadControl.runSha256;
  under.bill.runSha256 = null;
  sealBill(under);
  await refused(under, "usage_unverified");
});

test("a cancelled partial batch retains observed usage before billing arrives", async () => {
  const f = await fixture("cancelled", { cost: 4_500_000, mixed: true });
  f.evidence.source.bundle.cases.pop();
  delete f.evidence.costBytes;
  delete f.evidence.record;
  delete f.evidence.receiptBytes;
  await refused(f, "budget_exceeded", 4_500_000);
});

test("partial usage is summed across cases without subtracting an invalid entry", async () => {
  const f = await fixture("cancelled", { cost: 2_500_000, mixed: true });
  delete f.evidence.costBytes;
  const { cases } = f.evidence.source.bundle;
  cases[1].execution = { observed: { usage: { billedUsdMicros: 2_000_000 } } };
  cases.push({
    execution: { observed: { usage: { billedUsdMicros: -500_000 } } },
  });
  await refused(f, "budget_exceeded", 4_500_000);
});

test("a missing hold, invalid conclusion or uncloneable pin cannot mask an overrun", async () => {
  const original = await fixture("cancelled", { cost: 6_500_000 });
  for (const change of [
    (f) => delete f.control.holdUsdMicros,
    (f) => delete f.control.uploadControl.conclusion,
    (f) => (f.pin = () => {}),
  ]) {
    const f = structuredClone(original);
    change(f);
    assert.deepEqual(
      await verify(f),
      result(
        f.control.uploadControl.conclusion ?? null,
        6_500_000,
        "budget_exceeded",
      ),
    );
  }
});

test("the highest reported amount survives conflicting totals and damaged rows", async () => {
  const f = await fixture("cancelled", { cost: 4_100_000 });
  f.bill.billedUsdMicros = 4_200_000;
  f.bill.cases[0].jobCpuUsdMicros += 200_000;
  f.bill.cases[0].attemptIdHash = "invalid";
  sealBill(f);
  await refused(f, "budget_exceeded", 4_300_000);
  f.evidence.record.settledUsdMicros = 4_400_000;
  f.pin = () => {};
  await refused(f, "budget_exceeded", 4_400_000);
});

test("an intact v1 receipt can flag a higher cost but cannot settle a conflicting record", async () => {
  const f = await fixture("cancelled", { cost: 4_500_000 });
  delete f.evidence.source;
  delete f.evidence.costBytes;
  f.evidence.record.settledUsdMicros = 1000;
  await refused(f, "budget_exceeded", 4_500_000);
  f.evidence.receiptBytes[0]++;
  await refused(f, "approval_mismatch");
});

test("failed approval or cloning cannot lower the reservation or conceal excess usage", async () => {
  const f = await fixture("cancelled", { cost: 4_500_000 });
  f.control.holdUsdMicros = 9_000_000;
  await refused(f, "budget_exceeded", 4_500_000);
  f.control.holdUsdMicros = hold;
  f.control.preflight = () => {};
  assert.deepEqual(await verify(f), result(null, 4_500_000, "budget_exceeded"));
  const missing = await fixture();
  delete missing.control.preflight;
  missing.control.holdUsdMicros = 1;
  await refused(missing, "invalid_control", policy.perRunUsdMicros);
});

test("conflicting reservation and approval retain the larger hold and enforce the lower limit", async () => {
  const f = await fixture("failure", { cost: hold + 1 });
  const { version, taskId, runId, attempt, candidateSha } = f.evidence.record;
  f.control.holdUsdMicros = 4_500_000;
  f.control.budgetReservation = stage(
    manifestBytes({
      version,
      taskId,
      runId,
      attempt,
      candidateSha,
      reservedUsdMicros: 4_500_000,
    }),
  );
  await refused(f, "budget_exceeded", 4_500_000);
});

test("cleanup, publication, all staged bytes and the exact envelope are mandatory", async () => {
  const original = await fixture("success");
  for (const change of [
    ({ control }) => (control.uploadControl.cleanupConclusion = "failure"),
    ({ control }) => (control.uploadControl.retentionDays = 8),
    ({ evidence }) => delete evidence.upload,
    ({ evidence }) => (evidence.upload.json += "private-comment"),
    ({ evidence }) => (evidence.upload.name += "private"),
    ({ evidence }) => evidence.artifacts.set("private", Buffer.alloc(1)),
    ({ evidence: e }) =>
      e.artifacts.delete(
        e.source.bundle.cases[0].execution.hostedExecution.uri,
      ),
    ({ evidence: e }) =>
      e.artifacts.get(
        e.source.bundle.cases[0].execution.observed.media.caller.wav.uri,
      )[0]++,
  ]) {
    const f = structuredClone(original);
    change(f);
    await refused(f, "upload_unverified");
  }
});

test("mutation during async artifact verification cannot swap the settlement or reveal private inputs", async () => {
  const f = await fixture("success");
  const pending = verify(f);
  f.evidence.receiptBytes.fill(0);
  f.evidence.artifacts.clear();
  f.pin.jobId++;
  const checked = await pending;
  assert.deepEqual(checked, result("success", 1000));
  assert.ok(Object.isFrozen(checked));
  assert.ok(!JSON.stringify(checked).includes("private"));
  assert.deepEqual(
    await verifyD2Settlement(null, null, null),
    result(null, policy.perRunUsdMicros, "invalid_control"),
  );
});

test("an earlier unsettled row cannot already reference this receipt", async () => {
  const f = await fixture();
  const { record } = f.evidence;
  const { spend } = f.control.preflight;
  const prior = { ...record, runId: 1 };
  delete prior.settledUsdMicros;
  spend.records.push(prior);
  spend.runs.push({
    runId: 1,
    attempt: 1,
    recordSha256: manifestSha256(prior),
  });
  assert.equal(
    preflightApprovedD2(f.control.request, f.control.preflight).ok,
    true,
  );
  await refused(f, "receipt_unverified");
});

test("a complete replacement with a cheaper total cannot replace the independent pin", async () => {
  const original = await fixture();
  const lower = await fixture("failure", { cost: 999 });
  lower.pin = original.pin;
  await refused(lower, "pin_mismatch");
  delete lower.pin;
  await refused(lower, "pin_mismatch");
  lower.evidence.pin = {
    ...original.pin,
    recordSha256: manifestSha256(lower.evidence.record),
  };
  await refused(lower, "invalid_control");
});

test("the final bill alone preserves an overrun when the usage or record is absent", async () => {
  const f = await fixture("cancelled", { cost: hold + 1 });
  delete f.evidence.record;
  delete f.evidence.source.bundle.cases[0].execution.observed.usage;
  await publish(f);
  await refused(f, "budget_exceeded", hold + 1);
});

test("an altered usage original or a different session count cannot be hidden by a matching upload", async () => {
  const original = await fixture();
  for (const change of [
    (observed) => (observed.usage.trace = observed.provider.timeline),
    (observed) => observed.usage.providerSessions--,
    (observed) => observed.provider.events.splice(-2),
    (observed) => observed.provider.events.push(observed.provider.events[0]),
    (observed) => observed.usage.billedUsdMicros++,
    (observed) => (observed.usage.billedUsdMicros = 0),
  ]) {
    const f = structuredClone(original);
    change(f.evidence.source.bundle.cases[0].execution.observed);
    await publish(f);
    await refused(f, "charges_unverified");
  }
});

test("over-budget usage cannot hide behind a successful job lacking the required failure marker", async () => {
  const f = await fixture("success");
  const { bundle } = f.evidence.source;
  bundle.cases[0].execution.observed.usage.billedUsdMicros = hold + 1;
  resealCases(bundle);
  f.control.uploadControl.runSha256 = manifestSha256(bundle.run);
  delete f.evidence.costBytes;
  delete f.evidence.record;
  await refused(f, "budget_exceeded", hold + 1);
});
