import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, mock, test } from "node:test";
import { MAX_DISPATCH_BUDGET_USD } from "../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import {
  LIVE,
  artifactRef,
  digestBytes,
  fixtureSha256,
  manifestBytes,
  manifestSha256,
} from "../evidence/format.mjs";

const offline = () => assert.fail("unexpected network activity");
const fetchGuard = mock.method(globalThis, "fetch", offline);
const socketGuard = mock.method(Socket.prototype, "connect", offline);
after(() => {
  mock.restoreAll();
  assert.equal(fetchGuard.mock.callCount(), 0);
  assert.equal(socketGuard.mock.callCount(), 0);
});

const { MAX_READBACK_AGE_SECONDS, preflightApprovedD2, preflightD2Dispatch } =
  await import("./d2-approval.mjs");
const { preflightHostedPlan } = await import("./hosted-plan.mjs");
const { pricingSha256 } = await import("../provider/preflight.mjs");

const USD = 1_000_000;
const TASK = "VOICE-E2E-CI-001";
const candidateSha = "ab".repeat(20);
const now = "2026-12-26T12:00:00.000Z";
const validFrom = "2026-12-26T11:00:00.000Z";
const validUntil = "2026-12-26T13:00:00.000Z";
const id = (label) => digestBytes("fixture:" + label);
const modules = Buffer.from("synthetic PBX manifest");
const current = { runId: 9_000, attempt: 1 };
const owner = { login: "ajoe734", id: 169176954 };
const stranger = { login: "someone-else", id: 1 };

function proposal(costCeilingUsdMicros = 5 * USD) {
  return {
    cases: ["VA-R03"],
    projectIdHash: id("project"),
    runnerIdHash: id("runner"),
    runtimePrincipalHash: id("principal"),
    dataScope: "isolated_synthetic",
    validFrom,
    validUntil,
    scope: {
      candidateSha,
      candidateIdHash: id("candidate"),
      apiImageDigest: "sha256:" + id("api"),
      workerImageDigest: "sha256:" + id("worker"),
      pbxPackageDigest: "sha256:" + id("pbx"),
      pbxModuleManifest: artifactRef(digestBytes(modules)),
      schemaVersion: "1",
      migrationSha256: id("migration"),
      fixtureSha256,
      dataSha256: id("data"),
      configSha256: id("config"),
      corpusSha256: id("corpus"),
      promptSha256: id("prompt"),
      toolSchemaSha256: id("tools"),
      environment: "isolated_hosted",
      runNamespaceHash: id("namespace"),
      evidenceClass: LIVE,
      provider: "gemini_live",
      model: "gemini-live-2.5-flash-native-audio",
      region: "us-central1",
      protocol: "v1beta1",
      profile: LIVE,
      audioProfile: {
        codec: "PCMU",
        sampleRateHz: 8000,
        channels: 1,
        packetizationMs: 20,
      },
      costCeilingUsdMicros,
      pricingSha256,
    },
  };
}

// The fields and nesting GitHub returned for voice-audio-d2 on 2026-12-25,
// without the avatar and profile links.
function githubEnvironment() {
  return {
    id: 32109693788,
    node_id: "EN_kwDOSAWuXc8AAAAHeeMLXA",
    name: "voice-audio-d2",
    created_at: "2026-12-25T09:55:38Z",
    updated_at: "2026-12-25T09:55:38Z",
    can_admins_bypass: true,
    protection_rules: [
      {
        id: 78154491,
        type: "required_reviewers",
        prevent_self_review: false,
        reviewers: [
          { type: "User", reviewer: { ...owner, type: "User", node_id: "U" } },
        ],
      },
    ],
    deployment_branch_policy: null,
  };
}

// One earlier paid run. `settled` adds an amount, `receipt: false` drops the
// proof, and `staged: false` leaves the proof out of the controller's store.
function past(runId, reserved, { settled, receipt, staged, ...change } = {}) {
  const record = {
    version: 1,
    taskId: TASK,
    runId,
    attempt: 1,
    candidateSha,
    reservedUsdMicros: reserved,
    ...(settled === undefined ? {} : { settledUsdMicros: settled }),
    ...change,
  };
  if (settled === undefined || receipt === false) return { record };
  const bytes = manifestBytes(record);
  record.settlementReceipt = artifactRef(digestBytes(bytes));
  return staged === false ? { record } : { record, bytes };
}

function ledger(entries) {
  return {
    readAt: now,
    runs: [
      ...entries.map(({ record }) => ({
        runId: record.runId,
        attempt: record.attempt,
        recordSha256: manifestSha256(record),
      })),
      { ...current },
    ],
    records: entries.map(({ record }) => record),
    receipts: new Map(
      entries
        .filter(({ bytes }) => bytes)
        .map(({ record, bytes }) => [record.settlementReceipt.uri, bytes]),
    ),
  };
}

function fixture({ entries = [], run = proposal() } = {}) {
  const receipt = {
    version: 1,
    taskId: "VOICE-E2E-LIVE-PROVIDER-001",
    decision: "approved",
    approverIdHash: id("approver"),
    run: structuredClone(run),
  };
  const executionAuthorization = artifactRef(manifestSha256(receipt));
  return {
    request: {
      candidateSha,
      profile: LIVE,
      provider: { run, output: [] },
    },
    control: {
      hosted: {
        event: "workflow_dispatch",
        candidateSha,
        checkoutSha: candidateSha,
        provider: { now, receipt, executionAuthorization },
        pricing: { sha256: pricingSha256, validFrom, validUntil },
        artifacts: new Map([
          [executionAuthorization.uri, manifestBytes(receipt)],
          [run.scope.pbxModuleManifest.uri, modules],
        ]),
      },
      run: { ...current },
      approval: {
        taskId: TASK,
        approverIdHash: receipt.approverIdHash,
        authorizationSha256: executionAuthorization.sha256,
        history: [
          {
            state: "approved",
            comment: "",
            environments: [{ id: 32109693788, name: "voice-audio-d2" }],
            user: { ...owner },
          },
        ],
      },
      environment: { readAt: now, settings: githubEnvironment() },
      capabilities: {
        humanAudio: false,
        pilot: false,
        outboundCall: false,
        pstn: false,
        productionData: false,
        realPsp: false,
        sms: false,
      },
      spend: ledger(entries),
    },
  };
}

const evaluate = ({ request, control }) =>
  preflightApprovedD2(request, control);

function rejected(pair, reason, note) {
  assert.deepEqual(
    evaluate(pair),
    { ok: false, liveAuthorized: false, livePasses: 0, reason },
    note,
  );
}

function accepted(pair, spentUsdMicros, note) {
  const result = evaluate(pair);
  assert.equal(result.reason, null, note);
  assert.equal(result.ok, true, note);
  assert.equal(result.spentUsdMicros, spentUsdMicros, note);
  assert.equal(result.liveAuthorized, false, note);
  assert.equal(result.livePasses, 0, note);
  return result;
}

// Changes one valid fixture, so each refusal has a single cause.
function rejectedAfter(change, reason, entries) {
  const pair = fixture({ entries });
  assert.equal(evaluate(pair).ok, true, `control case: ${change}`);
  change(pair.control, pair.request);
  rejected(pair, reason, String(change));
}

const spentNineteen = () => [
  past(1, 5 * USD),
  past(2, 5 * USD),
  past(3, 5 * USD),
  past(4, 4 * USD),
];

// Only the controller, clock and two GitHub responses are synthetic. The
// workflow adapter decodes the staged bytes and runs the actual preflight.
function dispatch(inputs) {
  const { request, control } = fixture(inputs);
  const { hosted, environment, approval, spend } = control;
  const { history } = approval;
  history[0].comment = "must-not-echo@example.invalid";
  delete control.environment;
  delete approval.history;
  delete hosted.provider.now;
  delete hosted.event;
  delete hosted.checkoutSha;
  const encode = (map) =>
    [...map].map(([uri, bytes]) => [uri, bytes.toString("base64")]);
  hosted.artifacts = encode(hosted.artifacts);
  spend.receipts = encode(spend.receipts);
  return {
    env: {
      GITHUB_REPOSITORY: "ajoe734/drts-fleet-platform",
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REF: "refs/heads/main",
      GITHUB_REF_PROTECTED: "true",
      GITHUB_RUN_ID: String(current.runId),
      GITHUB_RUN_ATTEMPT: "1",
      GH_TOKEN: "synthetic-token",
      PROFILE: LIVE,
      CANDIDATE_SHA: candidateSha,
      CHECKOUT_SHA: candidateSha,
    },
    staged: { provider: request.provider, control },
    history,
    settings: environment.settings,
  };
}

async function verifyDispatch(
  { env, staged, history, settings },
  responses = [Response.json(history), Response.json(settings)],
) {
  const reads = [];
  const result = await preflightD2Dispatch(
    { ...env, D2_CONTROL: JSON.stringify(staged) },
    async (url, options) => {
      reads.push([
        url,
        options.method,
        options.redirect,
        options.headers.Authorization,
      ]);
      return responses.shift();
    },
    () => now,
  );
  const base = "https://api.github.com/repos/ajoe734/drts-fleet-platform/";
  const paths = ["actions/runs/9000/approvals", "environments/voice-audio-d2"];
  assert.deepEqual(
    reads,
    paths
      .slice(0, reads.length)
      .map((path) => [base + path, "GET", "error", "Bearer synthetic-token"]),
  );
  return { result, reads: reads.length };
}

test("D2 dispatch reads only this run and environment, verifies staged receipts and emits only preflight fields", async () => {
  const input = dispatch({ entries: [past(1, 5 * USD, { settled: 2 * USD })] });
  const { result, reads } = await verifyDispatch(input);
  assert.equal(reads, 2);
  assert.equal(result.ok, true, result.reason);
  const expected = {
    kind: "d2_preflight",
    candidateSha,
    profile: LIVE,
    workflowRunId: current.runId,
    workflowRunAttempt: 1,
    approvalSha256: accepted(fixture(), 0).approvalSha256,
    authorizationSha256: input.staged.control.approval.authorizationSha256,
    spentUsdMicros: 2 * USD,
    holdUsdMicros: 5 * USD,
    remainingUsdMicros: 13 * USD,
    knownLimits: [
      "admins_can_bypass",
      "self_review_allowed",
      "any_branch_allowed",
    ],
    liveAuthorized: false,
    livePasses: 0,
  };
  assert.equal(result.json, manifestBytes(expected).toString("utf8"));
});

test("D2 dispatch refuses API errors and incomplete responses without reflecting bodies or publishing a summary", async () => {
  for (const [responses, count] of [
    [[new Response("must-not-echo", { status: 403 })], 1],
    [[new Response("must-not-echo")], 1],
    [[Response.json([], { headers: { link: "next-page" } })], 1],
    [
      [
        Response.json(dispatch().history),
        new Response("must-not-echo", { status: 404 }),
      ],
      2,
    ],
  ]) {
    const { result, reads } = await verifyDispatch(dispatch(), responses);
    assert.equal(reads, count);
    assert.deepEqual(result, {
      ok: false,
      reason: "github_read_failed",
      livePasses: 0,
      liveAuthorized: false,
    });
  }
});

test("D2 dispatch rejects foreign reviews, unprotected environments, stale or substituted controls and over-budget runs", async () => {
  for (const [reason, change, inputs] of [
    ["approval_missing", (d) => (d.history[0].state = "rejected")],
    ["approver_mismatch", (d) => d.history[0].user.id++],
    ["environment_mismatch", (d) => d.settings.id++],
    ["reviewer_missing", (d) => (d.settings.protection_rules = [])],
    [
      "approver_mismatch",
      (d) =>
        (d.settings.protection_rules[0].reviewers[0].reviewer.login = "other"),
    ],
    ["controller_evidence_missing", (d) => delete d.staged],
    ["invalid_control", (d) => (d.staged.control.approval.history = [])],
    ["invalid_control", (d) => (d.staged.control.hosted.provider.now = now)],
    ["run_mismatch", (d) => d.staged.control.run.runId++],
    [
      "candidate_mismatch",
      (d) => (d.staged.control.hosted.candidateSha = "cd".repeat(20)),
    ],
    ["invalid_control", (d) => delete d.staged.control.spend.receipts],
    [
      "invalid_control",
      (d) =>
        d.staged.control.hosted.artifacts.push(
          d.staged.control.hosted.artifacts[0],
        ),
    ],
    [
      "artifact_unverified",
      (d) => (d.staged.control.hosted.artifacts[0][1] = "YQ=="),
    ],
    [
      "approval_unverified",
      (d) => (d.staged.control.approval.approverIdHash = id("other")),
    ],
    ["excluded_scope", (d) => (d.staged.control.capabilities.sms = true)],
    ["ledger_stale", (d) => (d.staged.control.spend.readAt = validFrom)],
    ["total_budget_exhausted", () => {}, { entries: spentNineteen() }],
    ["invalid_cost_ceiling", () => {}, { run: proposal(5 * USD + 1) }],
  ]) {
    const input = dispatch(inputs);
    change(input);
    const { result, reads } = await verifyDispatch(input);
    assert.equal(reads, 2, String(change));
    assert.deepEqual(
      result,
      { ok: false, reason, livePasses: 0, liveAuthorized: false },
      String(change),
    );
  }
});

test("the D2 CLI writes one scanned file on success and exits nonzero with no file on refusal", async () => {
  const input = dispatch();
  const { result } = await verifyDispatch(input);
  const hooks = `
    import { mock } from "node:test";
    mock.timers.enable({apis:["Date"], now:Date.parse("${now}")});
    const responses = ${JSON.stringify([input.history, input.settings])};
    globalThis.fetch = async () => Response.json(responses.shift());
  `;
  const scratch = mkdtempSync(join(tmpdir(), "d2-cli-"));
  try {
    const run = (control) =>
      spawnSync(
        process.execPath,
        [
          "--import",
          `data:text/javascript,${encodeURIComponent(hooks)}`,
          fileURLToPath(new URL("./d2-approval.mjs", import.meta.url)),
        ],
        {
          env: { ...input.env, RUNNER_TEMP: scratch, D2_CONTROL: control },
          timeout: 15_000,
          encoding: "utf8",
        },
      );
    const refused = run("must-not-echo");
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /invalid_control/u);
    assert.doesNotMatch(
      refused.stderr + refused.stdout,
      /must-not-echo|synthetic-token/u,
    );
    assert.deepEqual(readdirSync(scratch), []);
    const passed = run(JSON.stringify(input.staged));
    assert.equal(passed.status, 0, passed.stderr);
    assert.doesNotMatch(
      passed.stderr + passed.stdout,
      /must-not-echo|synthetic-token/u,
    );
    assert.deepEqual(readdirSync(scratch), ["d2-preflight.json"]);
    const json = readFileSync(join(scratch, "d2-preflight.json"), "utf8");
    assert.equal(json, result.json);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("a US$5 request after US$19 passes preflightHostedPlan and is refused here", () => {
  const pair = fixture({ entries: spentNineteen() });
  const hosted = preflightHostedPlan(pair.request, pair.control.hosted);
  assert.equal(hosted.ok, true);
  rejected(pair, "total_budget_exhausted");
});

test("the approval file holds exactly what the user approved", () => {
  const file = JSON.parse(
    readFileSync(new URL("./d2-approval.json", import.meta.url), "utf8"),
  );
  const { note, ...source } = file.source;
  assert.ok(note.length > 0);
  assert.deepEqual(
    { ...file, source },
    {
      version: 1,
      taskId: TASK,
      profile: LIVE,
      environment: "voice-audio-d2",
      approver: owner,
      perRunUsdMicros: 5_000_000,
      totalUsdMicros: 20_000_000,
      excluded: [
        "humanAudio",
        "pilot",
        "outboundCall",
        "pstn",
        "productionData",
        "realPsp",
        "sms",
      ],
      source: {
        taskId: TASK,
        recordedAt: "2026-12-25T09:58:29Z",
        kind: "relayed_user_decision",
      },
    },
  );
});

test("spending exactly the total passes and one micro-USD more is refused", () => {
  const exact = accepted(
    fixture({
      entries: [past(1, 5 * USD), past(2, 5 * USD), past(3, 5 * USD)],
    }),
    15 * USD,
  );
  assert.equal(exact.holdUsdMicros, 5 * USD);
  assert.equal(exact.remainingUsdMicros, 0);
  rejected(
    fixture({
      entries: [
        past(1, 5 * USD),
        past(2, 5 * USD),
        past(3, 5 * USD),
        past(4, 1),
      ],
    }),
    "total_budget_exhausted",
  );
  accepted(
    fixture({ entries: spentNineteen(), run: proposal(1 * USD) }),
    19 * USD,
  );
  rejected(
    fixture({ entries: spentNineteen(), run: proposal(1 * USD + 1) }),
    "total_budget_exhausted",
  );
});

test("the run holds its approved ceiling while the estimate stays the existing one", () => {
  const pair = fixture();
  const hosted = preflightHostedPlan(pair.request, pair.control.hosted);
  const result = accepted(pair, 0);
  assert.equal(result.reservedUsdMicros, hosted.reservedUsdMicros);
  assert.ok(result.reservedUsdMicros < result.holdUsdMicros);
  assert.equal(result.holdUsdMicros, 5 * USD);

  // With the ceiling set to the estimate the last of the budget is usable.
  const estimate = hosted.reservedUsdMicros;
  const almost = [
    past(1, 5 * USD),
    past(2, 5 * USD),
    past(3, 5 * USD),
    past(4, 5 * USD - estimate),
  ];
  const last = accepted(
    fixture({ entries: almost, run: proposal(estimate) }),
    20 * USD - estimate,
  );
  assert.equal(last.remainingUsdMicros, 0);
  rejected(
    fixture({ entries: almost, run: proposal(estimate + 1) }),
    "total_budget_exhausted",
  );
});

test("a run without a confirmed cost or its receipt counts at the full reservation", () => {
  const settled = 40_000;
  for (const [entry, spent, note] of [
    [past(1, 3 * USD), 3 * USD, "no settled amount"],
    [past(1, 3 * USD, { settled, receipt: false }), 3 * USD, "no receipt"],
    [past(1, 3 * USD, { settled, staged: false }), 3 * USD, "receipt not held"],
    [past(1, 3 * USD, { settled }), settled, "settled with its receipt"],
    [past(1, 3 * USD, { settled: 0 }), 0, "stopped before any cost"],
    [past(1, 3 * USD, { settled: 3 * USD }), 3 * USD, "spent all of it"],
  ])
    accepted(fixture({ entries: [entry] }), spent, note);

  const amountRemoved = past(1, 3 * USD, { settled });
  delete amountRemoved.record.settledUsdMicros;
  accepted(fixture({ entries: [amountRemoved] }), 3 * USD, "amount removed");
});

test("duplicate, missing, altered, unknown and foreign run records are refused", () => {
  const entries = () => [
    past(1, 2 * USD, { settled: 50_000 }),
    past(2, 2 * USD),
    past(2, 2 * USD, { attempt: 2 }),
  ];
  const cases = [
    ["ledger_duplicate", ({ spend }) => spend.records.push(spend.records[0])],
    ["ledger_duplicate", ({ spend }) => spend.runs.push(spend.runs[0])],
    [
      "ledger_duplicate",
      ({ spend }) =>
        spend.records.push({ ...past(1, 1).record, runId: current.runId }),
    ],
    [
      "ledger_duplicate",
      ({ spend }) => (spend.runs.at(-1).recordSha256 = id("early")),
    ],
    ["ledger_missing", ({ spend }) => spend.records.pop()],
    ["ledger_missing", ({ spend }) => delete spend.runs[1].recordSha256],
    ["ledger_missing", ({ spend }) => spend.runs.pop()],
    [
      "ledger_missing",
      // What GitHub's own list shows: only the latest attempt of a run.
      ({ spend }) => {
        spend.runs.splice(1, 1);
        spend.records.splice(1, 1);
      },
    ],
    ["ledger_altered", ({ spend }) => (spend.records[1].reservedUsdMicros = 1)],
    [
      "ledger_altered",
      ({ spend }) => (spend.records[1].candidateSha = "cd".repeat(20)),
    ],
    ["ledger_altered", ({ spend }) => (spend.records[0].settledUsdMicros = 0)],
    ["ledger_altered", ({ spend }) => (spend.runs[1].recordSha256 = id("x"))],
    [
      "ledger_altered",
      ({ spend }) =>
        spend.receipts.set(
          spend.records[0].settlementReceipt.uri,
          Buffer.from("other bytes"),
        ),
    ],
    [
      "ledger_altered",
      // The pin agrees, but the receipt proves another amount.
      ({ spend }) => {
        spend.records[0].settledUsdMicros = 0;
        spend.runs[0].recordSha256 = manifestSha256(spend.records[0]);
      },
    ],
    [
      "ledger_overrun",
      ({ spend }) => {
        spend.records[0].settledUsdMicros = 2 * USD + 1;
        spend.runs[0].recordSha256 = manifestSha256(spend.records[0]);
      },
    ],
    ["ledger_unknown", ({ spend }) => spend.records.push(past(7, 1).record)],
    [
      "ledger_unknown",
      ({ spend }) =>
        spend.receipts.set(artifactRef(id("stray")).uri, Buffer.from("stray")),
    ],
    [
      "ledger_stale",
      ({ spend }) => (spend.readAt = "2026-12-26T12:00:00.001Z"),
    ],
    ["ledger_invalid", ({ spend }) => delete spend.records[0].version],
    [
      "ledger_invalid",
      ({ spend }) => delete spend.records[1].reservedUsdMicros,
    ],
    ["ledger_invalid", ({ spend }) => (spend.records[1].reservedUsdMicros = 0)],
    [
      "ledger_invalid",
      ({ spend }) => (spend.records[1].reservedUsdMicros = 5 * USD + 1),
    ],
    [
      "ledger_invalid",
      ({ spend }) => (spend.records[1].reservedUsdMicros = 0.5),
    ],
    [
      "ledger_invalid",
      ({ spend }) => (spend.records[0].settledUsdMicros = "40000"),
    ],
    ["ledger_invalid", ({ spend }) => (spend.records[0].discount = 1)],
    ["ledger_invalid", ({ spend }) => (spend.runs = [])],
    ["ledger_invalid", ({ spend }) => (spend.receipts = {})],
    ["ledger_invalid", (control) => (control.spend = null)],
  ];
  for (const [reason, change] of cases)
    rejectedAfter(change, reason, entries());
});

test("the US$8 of VOICE-E2E-LIVE-PROVIDER-001-DEV-4 is neither spent nor added here", () => {
  for (const taskId of [
    "VOICE-E2E-LIVE-PROVIDER-001-DEV-4",
    "VOICE-E2E-LIVE-PROVIDER-001",
  ]) {
    rejected(
      fixture({ entries: [past(1, 4 * USD, { taskId })] }),
      "ledger_foreign",
    );
    rejectedAfter(
      ({ approval }) => (approval.taskId = taskId),
      "approval_unverified",
    );
  }
  for (const extra of [
    { totalUsdMicros: 28 * USD },
    { approved: { totalUsdMicros: 28 * USD } },
  ])
    rejectedAfter(
      (control) => Object.assign(control, extra),
      "invalid_control",
    );
});

test("the provider receipt keeps its own card and the approval names this one", () => {
  // preflightProvider refuses a receipt that names any other card, so the
  // approval of VOICE-E2E-CI-001 has to be a record next to it.
  const pair = fixture();
  const { provider, artifacts } = pair.control.hosted;
  accepted(pair, 0);
  artifacts.delete(provider.executionAuthorization.uri);
  provider.receipt.taskId = TASK;
  provider.executionAuthorization = artifactRef(
    manifestSha256(provider.receipt),
  );
  artifacts.set(
    provider.executionAuthorization.uri,
    manifestBytes(provider.receipt),
  );
  pair.control.approval.authorizationSha256 =
    provider.executionAuthorization.sha256;
  rejected(pair, "invalid_authorization");
});

test("the environment as GitHub returned it passes and its known limits are listed", () => {
  const { knownLimits, environment } = accepted(fixture(), 0);
  assert.equal(environment, "voice-audio-d2");
  assert.deepEqual(knownLimits, [
    "admins_can_bypass",
    "self_review_allowed",
    "any_branch_allowed",
  ]);
  const strict = fixture();
  const { settings } = strict.control.environment;
  settings.can_admins_bypass = false;
  settings.protection_rules[0].prevent_self_review = true;
  settings.protection_rules.push({ id: 2, type: "branch_policy" });
  settings.deployment_branch_policy = {
    protected_branches: false,
    custom_branch_policies: true,
  };
  assert.deepEqual(accepted(strict, 0).knownLimits, []);
});

test("a missing, unprotected or differently reviewed environment is refused", () => {
  const rule = ({ environment }) => environment.settings.protection_rules[0];
  for (const [reason, change] of [
    ["environment_missing", (c) => (c.environment.settings = null)],
    [
      "environment_missing",
      (c) => (c.environment.settings = { message: "Not Found", status: "404" }),
    ],
    ["environment_mismatch", (c) => (c.environment.settings.name = "staging")],
    // GitHub creates an environment like this when a workflow names a new one.
    ["reviewer_missing", (c) => (c.environment.settings.protection_rules = [])],
    ["reviewer_missing", (c) => (rule(c).type = "wait_timer")],
    ["reviewer_missing", (c) => (rule(c).reviewers = [])],
    ["approver_mismatch", (c) => (rule(c).reviewers[0].reviewer = stranger)],
    ["approver_mismatch", (c) => (rule(c).reviewers[0].reviewer.id = 1)],
    ["approver_mismatch", (c) => (rule(c).reviewers[0].reviewer.login = "x")],
    ["approver_mismatch", (c) => (rule(c).reviewers[0].type = "Team")],
    [
      "approver_mismatch",
      (c) => rule(c).reviewers.push({ type: "User", reviewer: stranger }),
    ],
    [
      "approver_mismatch",
      (c) =>
        c.environment.settings.protection_rules.push({
          ...rule(c),
          reviewers: [{ type: "User", reviewer: stranger }],
        }),
    ],
    ["environment_unverified", (c) => delete rule(c).prevent_self_review],
    [
      "environment_unverified",
      (c) => delete c.environment.settings.can_admins_bypass,
    ],
    [
      "environment_unverified",
      (c) => delete c.environment.settings.protection_rules,
    ],
    ["environment_unverified", (c) => delete c.environment.readAt],
    ["environment_unverified", (c) => (c.environment = null)],
  ])
    rejectedAfter(change, reason);
});

test("settings and run list must have been read within the last five minutes", () => {
  const ago = (ms) => new Date(Date.parse(now) - ms).toISOString();
  const limit = MAX_READBACK_AGE_SECONDS * 1000;
  assert.equal(limit, 300_000);
  const pair = fixture();
  pair.control.environment.readAt = pair.control.spend.readAt = ago(limit);
  accepted(pair, 0);
  for (const age of [limit + 1, -1]) {
    rejectedAfter(
      ({ environment }) => (environment.readAt = ago(age)),
      "environment_stale",
    );
    rejectedAfter(({ spend }) => (spend.readAt = ago(age)), "ledger_stale");
  }
});

test("only the named approver's approval of this first attempt counts", () => {
  const review = ({ approval }) => approval.history[0];
  for (const [reason, change] of [
    ["approval_missing", (c) => (c.approval.history = [])],
    ["approval_missing", (c) => (review(c).state = "rejected")],
    [
      "approval_missing",
      (c) => (review(c).environments = [{ id: 1, name: "staging" }]),
    ],
    [
      "approval_missing",
      (c) => c.approval.history.push({ ...review(c), state: "rejected" }),
    ],
    ["approver_mismatch", (c) => (review(c).user = stranger)],
    ["approver_mismatch", (c) => (review(c).user = null)],
    [
      "approver_mismatch",
      (c) => c.approval.history.push({ ...review(c), user: stranger }),
    ],
    ["approval_unverified", (c) => (c.approval.approverIdHash = id("other"))],
    [
      "approval_unverified",
      (c) => (c.approval.authorizationSha256 = id("other")),
    ],
    ["approval_unverified", (c) => delete c.approval.history],
    ["approval_unverified", (c) => (c.approval = null)],
    ["rerun_not_allowed", (c) => (c.run.attempt = 2)],
    ["invalid_control", (c) => delete c.run],
    ["invalid_control", (c) => delete c.capabilities],
  ])
    rejectedAfter(change, reason);
});

test("human audio, pilot, outbound, PSTN, production data, real PSP and SMS are refused", () => {
  const names = Object.keys(fixture().control.capabilities);
  assert.equal(names.length, 7);
  for (const name of names) {
    for (const value of [true, "false", 0, null])
      rejectedAfter(
        ({ capabilities }) => (capabilities[name] = value),
        "excluded_scope",
      );
    rejectedAfter(
      ({ capabilities }) => delete capabilities[name],
      "excluded_scope",
    );
  }
  rejectedAfter(
    ({ capabilities }) => (capabilities.driverApp = false),
    "excluded_scope",
  );
  for (const profile of [
    "D3_human_audio_stratified",
    "D3_live_telephony_pstn",
    "D4_pilot_cutover",
  ]) {
    rejectedAfter(
      (_, request) => (request.profile = profile),
      "invalid_request",
    );
    const run = proposal();
    run.scope.profile = profile;
    rejected(fixture({ run }), "invalid_profile");
  }
  rejected(
    fixture({ run: { ...proposal(), dataScope: "human_consented" } }),
    "invalid_request",
  );
});

test("a free profile and every hosted-plan refusal stay refused", () => {
  const free = fixture();
  free.request = { candidateSha, profile: "D1_contract_unit" };
  free.control.hosted = {
    event: "workflow_dispatch",
    candidateSha,
    checkoutSha: candidateSha,
  };
  assert.equal(preflightHostedPlan(free.request, free.control.hosted).ok, true);
  rejected(free, "invalid_profile");

  for (const change of [
    ({ hosted }) => (hosted.checkoutSha = "cd".repeat(20)),
    ({ hosted }) => delete hosted.pricing,
    ({ hosted }) => hosted.artifacts.clear(),
    ({ hosted }) => (hosted.provider.receipt.decision = "denied"),
    ({ hosted }) => (hosted.provider.now = validUntil),
    (_, request) => (request.provider.run.scope.costCeilingUsdMicros = 5e6 + 1),
  ]) {
    const pair = fixture();
    change(pair.control, pair.request);
    const expected = preflightHostedPlan(pair.request, pair.control.hosted);
    assert.equal(expected.ok, false);
    assert.deepEqual(evaluate(pair), expected);
  }
  for (const control of [undefined, null, {}])
    assert.equal(preflightApprovedD2(fixture().request, control).ok, false);
});

test("raising the shared tool's cap does not raise the user's US$5", () => {
  assert.equal(MAX_DISPATCH_BUDGET_USD * USD, 5 * USD);
  // The same fixture in a process whose budget module allows US$8 per run.
  const hooks = `
    import { registerHooks } from "node:module";
    registerHooks({
      load(url, context, next) {
        const loaded = next(url, context);
        if (!url.endsWith("/budget-and-privacy.mjs")) return loaded;
        const source = String(loaded.source);
        const raised = source.replace(
          "MAX_DISPATCH_BUDGET_USD = 5.0;",
          "MAX_DISPATCH_BUDGET_USD = 8.0;",
        );
        if (raised === source) throw Error("cap not found");
        return { ...loaded, source: raised };
      },
    });`;
  const script = `
    const { readFileSync } = await import("node:fs");
    const { preflightHostedPlan } = await import(process.argv[1] + "hosted-plan.mjs");
    const { preflightApprovedD2 } = await import(process.argv[1] + "d2-approval.mjs");
    const { request, control } = JSON.parse(readFileSync(0, "utf8"));
    control.hosted.artifacts = new Map(
      control.hosted.artifacts.map(([uri, text]) => [uri, Buffer.from(text)]),
    );
    control.spend.receipts = new Map();
    console.log(JSON.stringify([
      preflightHostedPlan(request, control.hosted),
      preflightApprovedD2(request, control),
    ]));`;
  for (const [ceiling, reason] of [
    [5 * USD, null],
    [5 * USD + 1, "per_run_budget_exceeded"],
  ]) {
    const { request, control } = fixture({ run: proposal(ceiling) });
    control.hosted.artifacts = [...control.hosted.artifacts].map(
      ([uri, bytes]) => [uri, bytes.toString("utf8")],
    );
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(hooks)}`,
        "--input-type=module",
        "-e",
        script,
        new URL("./", import.meta.url).href,
      ],
      {
        encoding: "utf8",
        input: JSON.stringify({ request, control }),
        timeout: 30_000,
      },
    );
    assert.equal(child.status, 0, child.stderr);
    const [hosted, result] = JSON.parse(child.stdout);
    assert.equal(hosted.ok, true);
    assert.equal(result.reason, reason);
  }
});

test("refusals never echo input and evaluation leaves its inputs unchanged", () => {
  const marker = "do-not-echo";
  for (const change of [
    (c) => (c[marker] = marker),
    (c) => (c.spend[marker] = marker),
    (c) => (c.approval.history = [{ [marker]: marker }]),
    (c) => (c.environment.settings.protection_rules = [null, marker]),
    (c) => (c.capabilities[marker] = marker),
  ]) {
    const pair = fixture();
    change(pair.control);
    const result = evaluate(pair);
    assert.equal(result.ok, false);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(marker, "u"));
  }
  const pair = fixture({ entries: [past(1, 2 * USD, { settled: 1 })] });
  const before = structuredClone(pair);
  accepted(pair, 1);
  assert.deepEqual(structuredClone(pair), before);
});
