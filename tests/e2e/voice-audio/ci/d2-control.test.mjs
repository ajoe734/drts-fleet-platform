import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { Socket } from "node:net";
import { after, mock, test } from "node:test";
import {
  ASTERISK_PILOT_CUSTOM_MODULES,
  ASTERISK_REQUIRED_MODULES,
} from "../../../../infra/gcp/voice-pbx/lib/constants.ts";
import { PINS } from "../asterisk/readiness.mjs";
import { PINNED_FIELDS } from "../compose/resource-pins.mjs";
import {
  LIVE,
  artifactRef,
  digestBytes,
  fixtureSha256,
  manifestBytes,
  manifestSha256,
} from "../evidence/format.mjs";
import { pricingSha256 } from "../provider/preflight.mjs";

// Let Node emit its static TypeScript loader warning before guarding controller output.
await new Promise((resolve) => setImmediate(resolve));
const offline = () => assert.fail("unexpected network or console output");
const guards = [
  mock.method(globalThis, "fetch", offline),
  mock.method(Socket.prototype, "connect", offline),
  ...["log", "error", "warn", "info", "debug"].map((name) =>
    mock.method(console, name, offline),
  ),
];
after(() => {
  mock.restoreAll();
  for (const guard of guards) assert.equal(guard.mock.callCount(), 0);
});
const { preflightD2Dispatch } = await import("./d2-approval.mjs");
const { preflightD2Control } = await import("./d2-control.mjs");

const now = "2026-12-26T12:00:00.000Z";
const offset = (ms) => new Date(Date.parse(now) + ms).toISOString();
const candidateSha = "ab".repeat(20);
const controllerSha = "cd".repeat(20);
const current = { runId: 9000, attempt: 1 };
const usd = 1_000_000;
const id = (label) => digestBytes("synthetic:" + label);
const taskId = "VOICE-E2E-CI-001";
const repository = "ajoe734/drts-fleet-platform";
const root = "https://api.github.com/repos/" + repository + "/";
const owner = { login: "ajoe734", id: 169176954 };
const validFrom = offset(-3600_000);
const validUntil = offset(3600_000);

function pbxManifest() {
  const {
    asteriskVersion,
    pjprojectVersion,
    srtpVersion,
    requiredTimingModule,
  } = PINS;
  return {
    asteriskVersion,
    pjprojectVersion,
    srtpVersion,
    requiredTimingModule,
    lock: JSON.parse(
      readFileSync(
        new URL(
          "../../../../operations/verification/voice-pbx-release-build/inputs.lock.json",
          import.meta.url,
        ),
      ),
    ),
    catalog: {
      ASTERISK_REQUIRED_MODULES: [...ASTERISK_REQUIRED_MODULES],
      ASTERISK_PILOT_CUSTOM_MODULES: [...ASTERISK_PILOT_CUSTOM_MODULES],
    },
    buildoptSum: id("build").slice(0, 32),
    runtimeExecuted: false,
    elf: [
      "opt/drts-pbx/sbin/asterisk",
      ...PINS.requiredModules
        .filter((name) => name.endsWith(".so"))
        .map((name) => "opt/drts-pbx/lib/asterisk/modules/" + name),
    ].map((file) => ({
      file,
      sha256: id(file),
      bytes: 64,
      external: false,
      soname: null,
      needed: [],
      versionNeeds: [],
    })),
  };
}

function proposal(pbxModuleManifest) {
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
      pbxModuleManifest,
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
      costCeilingUsdMicros: 5 * usd,
      pricingSha256,
    },
  };
}

function manual(id) {
  return {
    id,
    run_attempt: 1,
    workflow_id: 11,
    path: ".github/workflows/voice-audio-e2e.yml",
    event: "workflow_dispatch",
    head_branch: "main",
    head_sha: controllerSha,
    repository: { full_name: repository },
  };
}

// All pre-existing authority, independent storage and GitHub HTTP responses
// are synthetic. No test fixture is imported by controller code.
function fixture({
  changePbx,
  changeRun,
  changeReceipt,
  traceBytes,
  encodePbx = manifestBytes,
} = {}) {
  const manifest = pbxManifest();
  changePbx?.(manifest);
  const modules = encodePbx(manifest);
  const run = proposal(artifactRef(digestBytes(modules)));
  changeRun?.(run);
  const { scope } = run;
  const summary = { caseId: run.cases[0], callIdHash: id("call") };
  const trace = traceBytes ?? manifestBytes(summary);
  const provider = {
    run,
    output: [{ ...summary, trace: artifactRef(digestBytes(trace)) }],
  };
  const plan = {
    readAt: now,
    controllerSha,
    candidateSha,
    run: { ...current },
    provider,
  };
  const receipt = {
    version: 1,
    taskId: "VOICE-E2E-LIVE-PROVIDER-001",
    decision: "approved",
    approverIdHash: id("approver"),
    run: structuredClone(run),
  };
  changeReceipt?.(receipt);
  const executionAuthorization = artifactRef(manifestSha256(receipt));
  const grant = {
    readAt: now,
    candidateSha,
    run: { ...current },
    approverVerified: true,
    revoked: false,
    runNamespaceHash: id("namespace"),
    costCeilingUsdMicros: scope.costCeilingUsdMicros,
    executionAuthorization,
    approval: {
      taskId,
      approverIdHash: id("approver"),
      authorizationSha256: executionAuthorization.sha256,
    },
  };
  const rates = {
    readAt: now,
    provider: scope.provider,
    model: scope.model,
    protocol: scope.protocol,
    region: scope.region,
    pricing: { sha256: pricingSha256, validFrom, validUntil },
  };
  const deployment = {
    readAt: now,
    run: { ...current },
    projectIdHash: id("project"),
    runnerIdHash: id("runner"),
    runtimePrincipalHash: id("principal"),
    resources: structuredClone(
      Object.fromEntries(PINNED_FIELDS.map((key) => [key, scope[key]])),
    ),
    build: {
      runNamespaceHash: id("namespace"),
      sourceCommit: PINS.sourceCommit,
      asteriskVersion: PINS.asteriskVersion,
      pjprojectVersion: PINS.pjprojectVersion,
      srtpVersion: PINS.srtpVersion,
      requiredTimingModule: PINS.requiredTimingModule,
      preflightExitCode: 0,
    },
    capabilities: {
      humanAudio: false,
      pilot: false,
      outboundCall: false,
      pstn: false,
      productionData: false,
      realPsp: false,
      sms: false,
    },
  };
  const artifacts = {
    readAt: now,
    totalCount: 3,
    rows: [manifestBytes(receipt), modules, trace].map((bytes) => ({
      reference: artifactRef(digestBytes(bytes)),
      bytes,
    })),
  };
  const env = {
    GH_TOKEN: "synthetic-token",
    GITHUB_REPOSITORY: repository,
    GITHUB_REF: "refs/heads/main",
    GITHUB_REF_PROTECTED: "true",
    GITHUB_SHA: controllerSha,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_RUN_ID: String(current.runId),
    GITHUB_RUN_ATTEMPT: "1",
    PROFILE: LIVE,
    CANDIDATE_SHA: candidateSha,
    CHECKOUT_SHA: candidateSha,
  };
  const settings = {
    name: "voice-audio-d2",
    id: 12,
    can_admins_bypass: false,
    protection_rules: [
      {
        type: "required_reviewers",
        prevent_self_review: true,
        reviewers: [{ type: "User", reviewer: { ...owner } }],
      },
    ],
  };
  const history = [
    {
      state: "approved",
      user: { ...owner },
      comment: "private@example.invalid",
      environments: [{ id: settings.id, name: settings.name }],
    },
  ];
  const runs = [manual(current.runId)];
  const records = [],
    pins = [],
    reads = [];
  const receipts = new Map();
  function past(runId, settledUsdMicros) {
    runs.push(manual(runId));
    const row = {
      version: 1,
      taskId,
      runId,
      attempt: 1,
      candidateSha: "ef".repeat(20),
      reservedUsdMicros: 5 * usd,
    };
    if (settledUsdMicros !== undefined) {
      row.settledUsdMicros = settledUsdMicros;
      const bytes = manifestBytes(row);
      row.settlementReceipt = artifactRef(digestBytes(bytes));
      receipts.set(row.settlementReceipt.uri, bytes);
    }
    records.push(row);
    pins.push({
      runId,
      attempt: 1,
      jobId: runId + 42,
      recordSha256: manifestSha256(row),
    });
  }
  const inventory = (rows) => ({ readAt: now, rows, totalCount: rows.length });
  const sources = {
    clock: () => now,
    readPlan: () => plan,
    readDeployment: () => deployment,
    readGrant: () => grant,
    readRates: () => rates,
    readArtifacts: () => artifacts,
    readRecords: () => inventory(records),
    readPins: () => inventory(pins),
    readReceipt: (uri) => ({ readAt: now, bytes: receipts.get(uri) ?? null }),
    async get(url, options) {
      assert.ok(
        url.startsWith(root) &&
          options.method === "GET" &&
          options.redirect === "error",
      );
      const path = url.slice(root.length);
      reads.push(path);
      if (path === "environments/voice-audio-d2")
        return Response.json(settings);
      if (path === "actions/runs/9000/approvals") return Response.json(history);
      if (
        path ===
        "actions/workflows/voice-audio-e2e.yml/runs?per_page=100&page=1"
      ) {
        return Response.json({ total_count: runs.length, workflow_runs: runs });
      }
      const [, runId] =
        /^actions\/runs\/(\d+)\/attempts\/1\/jobs\?per_page=100&page=1$/u.exec(
          path,
        );
      const active = Number(runId) === current.runId;
      return Response.json({
        total_count: 1,
        jobs: [
          {
            run_id: Number(runId),
            run_attempt: 1,
            id: Number(runId) + 42,
            name: "D2 approval and budget preflight",
            head_sha: controllerSha,
            status: active ? "in_progress" : "completed",
            conclusion: active ? null : "success",
          },
        ],
      });
    },
  };
  return {
    env,
    sources,
    plan,
    grant,
    deployment,
    rates,
    artifacts,
    receipt,
    reads,
    runs,
    past,
    records,
    pins,
    receipts,
    history,
    settings,
    evaluate: () => preflightD2Control(env, sources),
  };
}

async function refused(input, reason) {
  const answer = await input.evaluate();
  assert.equal(answer.ok, false);
  assert.deepEqual(answer, {
    ok: false,
    liveAuthorized: false,
    livePasses: 0,
    reason,
  });
}

async function accepted(input, spent) {
  const answer = await input.evaluate();
  assert.equal(answer.ok, true, answer.reason);
  assert.deepEqual(Object.keys(answer).sort(), ["json", "ok"]);
  const summary = JSON.parse(answer.json);
  assert.equal(summary.candidateSha, candidateSha);
  assert.equal(summary.workflowRunId, current.runId);
  assert.equal(summary.workflowRunAttempt, 1);
  assert.equal(summary.liveAuthorized, false);
  assert.equal(summary.livePasses, 0);
  assert.equal(
    summary.authorizationSha256,
    input.grant.approval.authorizationSha256,
  );
  assert.equal(summary.spentUsdMicros, spent);
  assert.equal(summary.holdUsdMicros, 5 * usd);
  assert.equal(summary.remainingUsdMicros, 15 * usd - spent);
  assert.ok(
    !/receipt|token|private|artifacts|controlled|approver|readAt|capabilities/iu.test(
      answer.json,
    ),
  );
  assert.equal(input.reads.filter((s) => s.endsWith("/approvals")).length, 2);
  assert.equal(
    input.reads.filter((s) => s.startsWith("environments/")).length,
    2,
  );
}

function stageFixture(f) {
  const receipts = Array.from(f.receipts, ([uri, bytes]) => [
    uri,
    bytes.toString("base64"),
  ]);
  const runs = [
    current,
    ...f.pins.map(({ runId, attempt, recordSha256 }) => ({
      runId,
      attempt,
      recordSha256,
    })),
  ];
  return {
    provider: f.plan.provider,
    control: {
      hosted: {
        candidateSha,
        pricing: f.rates.pricing,
        provider: {
          receipt: f.receipt,
          executionAuthorization: f.grant.executionAuthorization,
        },
        artifacts: f.artifacts.rows.map(({ reference, bytes }) => [
          reference.uri,
          bytes.toString("base64"),
        ]),
      },
      run: current,
      approval: f.grant.approval,
      capabilities: f.deployment.capabilities,
      spend: { readAt: now, runs, records: f.records, receipts },
    },
  };
}

test("dispatch alone cannot detect independent image drift, controlled preparation stops before GitHub", async () => {
  const f = fixture();
  f.deployment.resources.apiImageDigest = "sha256:" + id("other");
  const staged = stageFixture(f);
  const bare = await preflightD2Dispatch(
    { ...f.env, D2_CONTROL: JSON.stringify(staged) },
    f.sources.get,
    f.sources.clock,
  );
  assert.equal(bare.ok, true, bare.reason);
  f.reads.length = 0;
  await refused(f, "unverified_materials");
  assert.equal(f.reads.length, 0);
});

test("verified provider bytes, PBX and trace reach the real dispatch with zero live credit", async () => {
  await accepted(fixture(), 0);
  await accepted(
    fixture({
      changeRun({ scope }) {
        Object.assign(scope, {
          provider: "openai_realtime",
          model: "gpt-realtime",
          protocol: "ga",
        });
      },
    }),
    0,
  );
});

test("only the independently pinned first attempt on protected main can supply selectors", async () => {
  for (const patch of [
    { CANDIDATE_SHA: controllerSha, CHECKOUT_SHA: controllerSha },
    { CHECKOUT_SHA: controllerSha },
    { GITHUB_SHA: candidateSha },
    { GITHUB_RUN_ID: "99" },
    { GITHUB_RUN_ATTEMPT: "2" },
    { GITHUB_REPOSITORY: "other/repository" },
    { GITHUB_REF_PROTECTED: "false" },
    { GITHUB_REF: "refs/heads/dev" },
    { GITHUB_EVENT_NAME: "push" },
    { PROFILE: "media_only_deterministic" },
    { D2_CONTROL: "{}" },
    { history: [] },
    { provider: {} },
    { capabilities: {} },
    { spend: {} },
  ]) {
    const f = fixture();
    Object.assign(f.env, patch);
    await refused(f, "invalid_control");
    assert.equal(f.reads.length, 0);
  }
});

test("an existing authorization must be independently active, pinned to this run and bound to this exact provider receipt", async () => {
  for (const change of [
    (f) => delete f.grant.approverVerified,
    (f) => (f.grant.revoked = true),
    (f) => (f.grant.candidateSha = controllerSha),
    (f) => f.grant.run.runId++,
    (f) => f.grant.run.attempt++,
    (f) => (f.grant.runNamespaceHash = id("other")),
    (f) => (f.grant.approval.authorizationSha256 = id("other")),
    (f) => delete f.grant.executionAuthorization,
    (f) => (f.grant.approval.taskId = "VOICE-E2E-LIVE-PROVIDER-001"),
    (f) => (f.grant.approval.history = []),
    (f) => f.grant.costCeilingUsdMicros--,
    (f) => (f.plan.provider.run.scope.candidateSha = controllerSha),
    (f) => (f.plan.provider.run.scope.promptSha256 = id("other")),
  ]) {
    const f = fixture();
    change(f);
    await refused(f, "unverified_materials");
  }
  await refused(
    fixture({ changeReceipt: (r) => (r.decision = "denied") }),
    "invalid_authorization",
  );
  await refused(
    fixture({
      changeReceipt: (r) => (r.run.scope.candidateSha = controllerSha),
    }),
    "authorization_scope_mismatch",
  );
  await refused(
    fixture({ changeReceipt: (r) => (r.approverIdHash = id("other")) }),
    "approval_unverified",
  );
});

test("deployment readback is independent for every resource, identity and excluded capability", async () => {
  for (const key of PINNED_FIELDS) {
    const f = fixture();
    delete f.deployment.resources[key];
    await refused(f, "unverified_materials");
  }
  for (const key of ["projectIdHash", "runnerIdHash", "runtimePrincipalHash"]) {
    const f = fixture();
    f.deployment[key] = id("other");
    await refused(f, "unverified_materials");
  }
  for (const key of Object.keys(fixture().deployment.capabilities)) {
    const f = fixture();
    f.deployment.capabilities[key] = true;
    await refused(f, "excluded_scope");
    delete f.deployment.capabilities[key];
    await refused(f, "excluded_scope");
  }
  const f = fixture();
  f.deployment.run.runId++;
  await refused(f, "unverified_materials");
});

test("an otherwise consistent receipt cannot price an unknown model, case or region", async () => {
  for (const changeRun of [
    (r) => (r.scope.region = "asia-east1"),
    (r) => (r.scope.model = "unknown-model"),
    (r) => (r.scope.protocol = "next"),
    (r) => r.cases.push("VA-B06"),
  ])
    await refused(fixture({ changeRun }), "budget_unverified");
  for (const key of ["provider", "model", "region", "protocol"]) {
    const f = fixture();
    f.rates[key] = "other";
    await refused(f, "unverified_materials");
  }
  const f = fixture();
  f.rates.pricing.sha256 = id("obsolete");
  await refused(f, "unverified_materials");
});

test("neither authorization nor pricing may expire before the full task deadline", async () => {
  await refused(
    fixture({ changeRun: (r) => (r.validUntil = now) }),
    "outside_authorization_window",
  );
  await refused(
    fixture({ changeRun: (r) => (r.validFrom = offset(1)) }),
    "outside_authorization_window",
  );
  await refused(
    fixture({ changeRun: (r) => (r.validUntil = offset(899999)) }),
    "insufficient_window",
  );
  const f = fixture();
  f.rates.pricing.validUntil = now;
  await refused(f, "pricing_unverified");
  f.rates.pricing.validUntil = offset(899999);
  await refused(f, "insufficient_window");
  f.rates.pricing.validUntil = offset(900000);
  f.reads.length = 0;
  await accepted(f, 0);
});

test("matching bytes cannot hide a different PBX build, missing module, incomplete catalog or sensitive field", async () => {
  for (const changePbx of [
    (m) => (m.asteriskVersion = "22.6.0"),
    (m) => (m.requiredTimingModule = "res_timing_pthread.so"),
    (m) => (m.lock.sourceCommit = controllerSha),
    (m) => m.elf.pop(),
    (m) => m.elf.shift(),
    (m) => (m.elf[0].external = true),
    (m) => m.elf.push(m.elf[0]),
    (m) => (m.elf[0].soname = "private@example.invalid"),
    (m) => (m.lock.api_key = "synthetic"),
    (m) => m.catalog.ASTERISK_REQUIRED_MODULES.pop(),
    (m) => (m.lock.asterisk.version = "22.6.0"),
    (m) => (m.elf[1].needed = ["Bearer syntheticPrivateValue"]),
  ])
    await refused(fixture({ changePbx }), "unverified_materials");
  for (const change of [
    (d) => (d.build.preflightExitCode = 1),
    (d) => (d.build.runNamespaceHash = id("other")),
    (d) => (d.build.asteriskVersion = "22.6.0"),
    (d) => (d.resources.pbxPackageDigest = "sha256:" + id("other")),
    (d) => (d.resources.pbxModuleManifest = artifactRef(id("other"))),
  ]) {
    const f = fixture();
    change(f.deployment);
    await refused(f, "unverified_materials");
  }
});

test("all and only the pinned artifacts are mandatory and opaque or sensitive traces stay out", async () => {
  for (const index of [0, 1, 2]) {
    const f = fixture();
    f.artifacts.rows[index].bytes[0] ^= 1;
    await refused(f, "unverified_materials");
    f.artifacts.rows.splice(index, 1);
    f.artifacts.totalCount--;
    await refused(f, "unverified_materials");
  }
  for (const change of [
    (a) => a.totalCount++,
    (a) => {
      a.totalCount++;
      a.rows.push(a.rows[0]);
    },
    (a) => {
      a.totalCount++;
      a.rows.push({
        reference: artifactRef(id("other")),
        bytes: Buffer.from("synthetic:other"),
      });
    },
    (a) => (a.rows[2].reference.uri = "https://example.invalid"),
    (a) => (a.rows[1].bytes = Buffer.alloc(materialLimit + 1)),
  ]) {
    const f = fixture();
    change(f.artifacts);
    await refused(f, "unverified_materials");
  }
  for (const traceBytes of [
    Buffer.from([255, 1]),
    Buffer.from("private@example.invalid"),
    manifestBytes({ raw_audio: "synthetic" }),
    manifestBytes({ caseId: "VA-R06" }),
  ])
    await refused(fixture({ traceBytes }), "unverified_materials");
  const f = fixture();
  f.artifacts.rows.pop();
  f.artifacts.totalCount--;
  f.plan.provider.output = [];
  await accepted(f, 0);
});

test("DEV-27 snapshots are taken once, missing settlement retains the hold, and US$20 is inclusive", async () => {
  const f = fixture();
  f.past(1, 2 * usd);
  f.past(2);
  f.past(3, 3 * usd);
  f.past(4, usd);
  f.receipts.delete(f.records[3].settlementReceipt.uri);
  f.pins.reverse();
  const counts = { readRecords: 0, readPins: 0, readReceipt: 0 };
  for (const key of Object.keys(counts)) {
    const read = f.sources[key];
    f.sources[key] = (...args) => {
      counts[key]++;
      return read(...args);
    };
  }
  await accepted(f, 15 * usd);
  assert.deepEqual(counts, { readRecords: 1, readPins: 1, readReceipt: 3 });
  assert.equal(f.records.length, 4);
  f.past(5, 1);
  await refused(f, "total_budget_exhausted");
  await refused(
    fixture({ changeRun: (r) => r.scope.costCeilingUsdMicros++ }),
    "invalid_cost_ceiling",
  );
  await refused(
    fixture({ changeRun: (r) => (r.scope.costCeilingUsdMicros = 1) }),
    "budget_exhausted",
  );
});

test("missing records, tampered receipt, partial pins or GitHub history cannot become a lower charge", async () => {
  for (const [reason, change] of [
    ["ledger_unverified", (f) => f.records.pop()],
    ["ledger_unverified", (f) => f.pins.pop()],
    ["ledger_unverified", (f) => f.pins[0].jobId++],
    ["ledger_altered", (f) => (f.pins[0].recordSha256 = id("other"))],
    ["ledger_altered", (f) => f.receipts.values().next().value[0]++],
    ["ledger_unverified", (f) => f.runs.pop()],
    ["github_read_failed", (f) => f.runs[0].run_attempt++],
    ["github_read_failed", (f) => f.runs.splice(0, 1)],
    [
      "unverified_materials",
      (f) => (f.sources.readPins = f.sources.readRecords),
    ],
  ]) {
    const f = fixture();
    f.past(1, usd);
    change(f);
    await refused(f, reason);
  }
});

const materialLimit = 96 * 1024;
const receiptLimit = 16 * 1024;
const wireLimit = 192 * 1024;

// Match the pinned build's pretty JSON, 69 ELF entries (20 external),
// 104 dependencies and 395 version requirements. Use synthetic libraries
// and size their version labels before the fixture computes any digests.
function sizedPbx(size, changeRun) {
  return fixture({
    changeRun,
    encodePbx(manifest) {
      const { elf } = manifest;
      while (elf.length < 69) {
        const soname = `lib${elf.length}.so`;
        const file = "lib/" + soname;
        elf.push({
          file,
          bytes: 1000,
          external: elf.length >= 49,
          sha256: id(file),
          soname,
          needed: [],
          versionNeeds: [],
        });
      }
      for (let i = 0; i < 104; i++)
        elf[i % 49].needed.push(elf[49 + (i % 20)].soname);
      for (let i = 0; i < 395; i++) {
        const entry = elf[i % 49];
        entry.versionNeeds.push([entry.needed[0], `V_${i}`]);
      }
      const encode = () =>
        Buffer.from(JSON.stringify(manifest, null, 2) + "\n");
      const versions = elf.flatMap((entry) => entry.versionNeeds);
      let remaining = size - encode().length;
      for (const [i, version] of versions.entries()) {
        const extra = Math.ceil(remaining / (versions.length - i));
        version[1] += "x".repeat(extra);
        remaining -= extra;
      }
      const bytes = encode();
      assert.equal(bytes.length, size);
      return bytes;
    },
  });
}

function materialBytes(f) {
  return f.artifacts.rows.reduce((sum, row) => sum + row.bytes.length, 0);
}
function receiptBytes(f) {
  return [...f.receipts.values()].reduce((sum, bytes) => sum + bytes.length, 0);
}

test("the pinned 57,222-byte PBX profile reaches both preflights intact in memory", async () => {
  const f = sizedPbx(57222);
  f.artifacts.rows.pop();
  f.artifacts.totalCount--;
  f.plan.provider.output = [];
  const staged = stageFixture(f);
  const json = manifestBytes(staged);
  assert.equal(staged.control.hosted.artifacts[1][1].length, 76296);
  assert.equal(json.length, 85053);
  assert.ok(json.length > 48 * 1024);
  await accepted(f, 0);
});

test("the aggregate raw material limit is inclusive and rejects one excess byte before GitHub", async () => {
  const base = fixture();
  const metadata = materialBytes(base) - base.artifacts.rows[1].bytes.length;
  for (const extra of [0, 1]) {
    const f = sizedPbx(materialLimit - metadata + extra);
    assert.equal(materialBytes(f), materialLimit + extra);
    assert.ok(manifestBytes(stageFixture(f)).length < wireLimit);
    if (!extra) await accepted(f, 0);
    else {
      await refused(f, "unverified_materials");
      assert.equal(f.reads.length, 0);
    }
  }
});

function historyAt(size) {
  // 95 one-digit settlements take 16,331 bytes. Each extra digit costs
  // exactly one byte in the corresponding settlement receipt.
  const f = fixture();
  for (let i = 1; i <= 95; i++) f.past(i, i <= size - 16331 ? 10 : 1);
  assert.equal(receiptBytes(f), size);
  return f;
}

test("all previous settlement receipts count towards the inclusive raw receipt limit", async () => {
  const exact = historyAt(receiptLimit);
  await accepted(
    exact,
    exact.records.reduce((s, r) => s + r.settledUsdMicros, 0),
  );
  const excess = historyAt(receiptLimit + 1);
  assert.ok(manifestBytes(stageFixture(excess)).length < wireLimit);
  await refused(excess, "ledger_unverified");
  assert.equal(
    excess.reads.filter((path) => path.endsWith("/approvals")).length,
    0,
  );
});

function wireAt(target) {
  // Keep the PBX, 40 runs and trace count fixed. Changing one settlement
  // from 10 to 100 adds one JSON byte without changing its base64 length.
  const f = sizedPbx(79557);
  f.past(1, target === wireLimit ? 10 : 100);
  for (let i = 2; i <= 40; i++) f.past(i, 1);
  // Add redacted trace pairs to reach the JSON limit while both raw
  // byte counts still have room.
  for (let i = 0; i < 90; i++) {
    const summary = { caseId: "VA-R03", callIdHash: id("trace" + i) };
    const bytes = manifestBytes(summary);
    const trace = artifactRef(digestBytes(bytes));
    f.plan.provider.output.push({ ...summary, trace });
    f.artifacts.rows.push({ reference: trace, bytes });
    f.artifacts.totalCount++;
  }
  assert.equal(manifestBytes(stageFixture(f)).length, target);
  assert.ok(materialBytes(f) < materialLimit);
  assert.ok(receiptBytes(f) < receiptLimit);
  return f;
}

test("UTF-8 limit includes every base64 pair and every previous run, without truncation", async () => {
  const old = fixture();
  for (let i = 1; i <= 40; i++) old.past(i, 1);
  const size = manifestBytes(stageFixture(old)).length;
  assert.equal(size, 65041);
  assert.ok(size > 48 * 1024 && size <= wireLimit);
  await accepted(old, 40);
  await accepted(wireAt(wireLimit), 49);
  const excess = wireAt(wireLimit + 1);
  await refused(excess, "unsafe_control");
  assert.equal(
    excess.reads.filter((path) => path.endsWith("/approvals")).length,
    1,
  );
  assert.equal(excess.records.length, 40);
  assert.equal(excess.receipts.size, 40);
  assert.equal(
    excess.reads.filter((path) => path.includes("/jobs?")).length,
    41,
  );
});

test("an unconfirmed settlement cannot smuggle bytes through the full-hold path", async () => {
  const f = fixture();
  f.past(1);
  const bytes = manifestBytes({ transcript: "private@example.invalid" });
  const ref = artifactRef(digestBytes(bytes));
  f.records[0].settlementReceipt = ref;
  f.pins[0].recordSha256 = manifestSha256(f.records[0]);
  f.receipts.set(ref.uri, bytes);
  await refused(f, "unverified_materials");
  f.receipts.clear();
  f.reads.length = 0;
  await accepted(f, 5 * usd);
});

test("approval must still exist on the second read by preflightD2Dispatch", async () => {
  const f = fixture();
  const get = f.sources.get;
  f.sources.get = async (url, options) => {
    if (url.endsWith("/approvals") && options.headers.Authorization)
      f.history.length = 0;
    return get(url, options);
  };
  await refused(f, "approval_missing");
  assert.equal(f.reads.filter((path) => path.endsWith("/approvals")).length, 2);
  const g = fixture();
  g.history.length = 0;
  await refused(g, "approval_missing");
  assert.equal(g.reads.filter((path) => path.endsWith("/approvals")).length, 1);
});

test("approval waits cannot extend the lifetime of any readback", async () => {
  for (const key of ["plan", "rates", "deployment", "grant", "artifacts"]) {
    const f = fixture();
    f[key].readAt = offset(-300001);
    await refused(f, "stale_control");
    f[key].readAt = offset(1);
    await refused(
      f,
      key === "plan" ? "invalid_control" : "unverified_materials",
    );
  }
  const f = fixture();
  f.grant.readAt = offset(-300000);
  let time = now;
  f.sources.clock = () => time;
  const get = f.sources.get;
  f.sources.get = async (url, options) => {
    if (url.endsWith("/approvals") && options.headers.Authorization)
      time = offset(1);
    return get(url, options);
  };
  await refused(f, "stale_control");
});

test("missing readers, private errors and stale ledger data fail without raw diagnostics", async () => {
  for (const key of [
    "get",
    "readPlan",
    "readGrant",
    "readDeployment",
    "readRates",
    "readArtifacts",
    "readRecords",
    "readPins",
    "readReceipt",
  ]) {
    const f = fixture();
    delete f.sources[key];
    assert.equal((await f.evaluate()).ok, false);
  }
  const f = fixture();
  f.sources.readArtifacts = () => {
    throw Error("private@example.invalid");
  };
  await refused(f, "unverified_materials");
  const g = fixture();
  g.sources.readRecords = () => ({
    readAt: offset(-300001),
    rows: [],
    totalCount: 0,
  });
  await refused(g, "ledger_stale");
});

test("a matching run and job from a different controller revision cannot stand in for the measured main", async () => {
  const f = fixture();
  const get = f.sources.get;
  f.sources.get = async (url, options) => {
    const response = await get(url, options);
    const body = await response.json();
    for (const row of body.workflow_runs ?? body.jobs ?? [])
      row.head_sha = candidateSha;
    return Response.json(body);
  };
  await refused(f, "github_read_failed");
});

test("the final approval read rejects stale HTTP data even if requested just now", async () => {
  const f = fixture();
  const get = f.sources.get;
  f.sources.get = async (url, options) => {
    const response = await get(url, options);
    if (url.endsWith("/approvals") && options.headers.Authorization)
      response.headers.set("date", new Date(offset(-301000)).toUTCString());
    return response;
  };
  await refused(f, "github_read_failed");
});

// Exercise the executable with its real readers. Only the wire goes to a
// loopback HTTP server. No fixture path or transport switch exists in the CLI.
function cliFixture(size = 57222, changeRun) {
  const from = Date.now() - 60_000;
  const window = {
    validFrom: new Date(from).toISOString(),
    validUntil: new Date(from + 3600_000).toISOString(),
  };
  const f = sizedPbx(size, (run) => {
    Object.assign(run, window);
    changeRun?.(run);
  });
  Object.assign(f.rates.pricing, window);
  f.settings.deployment_branch_policy = {
    protected_branches: false,
    custom_branch_policies: true,
  };
  f.branches = {
    total_count: 1,
    branch_policies: [{ id: 101, name: "main", type: "branch" }],
  };
  f.objects = [];
  f.policiesRead = 0;
  for (const role of [
    "plan",
    "grant",
    "deployment",
    "rates",
    "artifacts",
    "records",
    "pins",
    "receipts",
  ]) {
    const prefix = "D2_" + role.toUpperCase();
    f.env[prefix + "_BUCKET"] = "private-" + role;
    f.env[prefix + "_TOKEN"] = "reader-" + role;
  }
  return f;
}

async function serveFixture(f, req) {
  assert.equal(req.method, "GET");
  const url = "https:/" + req.url;
  const auth = req.headers.authorization;
  assert.match(req.headers["cache-control"], /no-cache/u);
  assert.match(req.headers["cache-control"], /no-store/u);
  f.onRequest?.(url);

  if (url.startsWith(root)) {
    assert.equal(auth, "Bearer synthetic-token");
    if (url.endsWith("/deployment-branch-policies")) {
      f.policiesRead++;
      return Response.json(f.branches);
    }
    if (url === root + "actions/runs/9000")
      return Response.json({ ...f.runs[0], status: "in_progress" });
    return f.sources.get(url, { method: "GET", redirect: "error" });
  }
  assert.ok(f.policiesRead > 0);
  assert.ok(f.reads.includes("actions/runs/9000/approvals"));
  assert.ok(f.reads.includes("environments/voice-audio-d2"));
  const [, role, encoded] =
    /^https:\/\/storage\.googleapis\.com\/storage\/v1\/b\/private-([a-z]+)\/o\/([^/?]+)\?alt=media$/u.exec(
      url,
    );
  assert.equal(auth, "Bearer reader-" + role);
  const key = decodeURIComponent(encoded);
  f.objects.push([role, key]);
  if (key.startsWith("sha256/")) {
    const uri = artifactRef(key.slice(7)).uri;
    const bytes =
      role === "artifacts"
        ? f.artifacts.rows.find((row) => row.reference.uri === uri)?.bytes
        : role === "receipts" && f.receipts.get(uri);
    return bytes ? new Response(bytes) : new Response(null, { status: 404 });
  }
  assert.ok(
    [
      "records",
      "pins",
      "artifacts",
      "plan",
      "rates",
      "grant",
      "deployment",
    ].includes(role),
  );
  const history = ["records", "pins"].includes(role);
  assert.equal(key, (history ? "" : "runs/9000/1/") + role + ".json");
  let value;
  if (history) value = { rows: f[role], totalCount: f[role].length };
  else if (role === "artifacts")
    value = {
      rows: f.artifacts.rows.map((row) => row.reference),
      totalCount: f.artifacts.totalCount,
    };
  else {
    value = { ...f[role] };
    delete value.readAt;
  }
  return new Response(manifestBytes(value));
}

async function cli(f, args = []) {
  const dir = mkdtempSync(join(tmpdir(), "d2-cli-"));
  const errors = [];
  const server = createServer(async (req, res) => {
    try {
      const response = await serveFixture(f, req);
      res.writeHead(response.status, {
        "Cache-Control": "private, no-store",
        ...Object.fromEntries(response.headers),
      });
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      errors.push(error);
      res.writeHead(500).end();
    }
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const intercept = `
      const send = globalThis.fetch;
      globalThis.fetch = (url, init) => {
        if(!url.startsWith("https://") || init.method!=="GET" || init.redirect!=="error" || init.cache!=="no-store" || !init.signal)
          throw Error("unsafe request");
        return send("http://127.0.0.1:${server.address().port}/" + url.slice(8), init);
      };
    `;
    const child = spawn(
      process.execPath,
      [
        "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
        "--import=data:text/javascript," + encodeURIComponent(intercept),
        fileURLToPath(new URL("../run.mjs", import.meta.url)),
        "--d2-preflight",
        ...args,
      ],
      {
        cwd: dir,
        env: { ...f.env, RUNNER_TEMP: dir, HOME: dir, TMPDIR: dir },
        timeout: 15000,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let out = "",
      err = "";
    child.stdout.on("data", (b) => (out += b));
    child.stderr.on("data", (b) => (err += b));
    const [status] = await once(child, "close");
    if (errors.length) throw errors[0];
    assert.equal(out, "");
    assert.doesNotMatch(
      err,
      /private|reader-|synthetic-token|voice-evidence|@example/iu,
    );
    const names = readdirSync(dir);
    if (status !== 0) {
      assert.equal(status, 2);
      assert.deepEqual(names, []);
      assert.match(err, /^D2 preflight refused: [a-zA-Z0-9_, ]+\n$/u);
      return { error: err };
    }
    assert.equal(err, "");
    assert.deepEqual(names, ["d2-preflight.json"]);
    const file = join(dir, names[0]);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const json = readFileSync(file, "utf8");
    assert.doesNotMatch(
      json,
      /private|reader-|synthetic-token|voice-evidence|@example|approver|artifacts|elf|receipt/iu,
    );
    return JSON.parse(json);
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("protected CLI reads the 57,222-byte PBX and the full ledger without a control secret", async () => {
  const f = cliFixture();
  f.past(1, 2 * usd);
  f.past(2);
  const result = await cli(f);
  assert.equal(result.error, undefined);
  assert.equal(result.kind, "d2_preflight");
  assert.equal(f.policiesRead, 3);
  assert.equal(result.liveAuthorized, false);
  assert.equal(result.livePasses, 0);
  assert.equal(result.spentUsdMicros, 7 * usd);
  assert.equal(result.remainingUsdMicros, 8 * usd);
  assert.equal(f.objects.filter(([role]) => role === "receipts").length, 1);
  assert.ok(
    f.objects.some(
      ([role, key]) =>
        role === "artifacts" &&
        key === "sha256/" + f.artifacts.rows[1].reference.sha256,
    ),
  );
});

async function cliRefused(f, reason, args) {
  const result = await cli(f, args);
  assert.equal(result.error, "D2 preflight refused: " + reason + "\n");
}

test("protected CLI blocks missing approvals, non-main policies and the wrong controller before any object read", async () => {
  for (const change of [
    (f) => f.history.pop(),
    (f) => f.history[0].user.id++,
    (f) => f.history[0].environments[0].id++,
    (f) => delete f.settings.deployment_branch_policy,
    (f) => (f.branches.branch_policies[0].type = "tag"),
    (f) => (f.branches.branch_policies[0].name = "main*"),
    (f) => f.branches.total_count++,
    (f) => (f.runs[0].head_sha = candidateSha),
  ]) {
    const f = cliFixture();
    change(f);
    await cliRefused(f, "github_approval_or_main_policy_unverified");
    assert.deepEqual(f.objects, []);
  }
});

test("protected CLI rejects revoked, changed or expired authority and mismatched measurements", async () => {
  const expired = cliFixture(57222, (run) => {
    run.validUntil = new Date(Date.now() - 1).toISOString();
  });
  await cliRefused(expired, "outside_authorization_window");
  for (const [reason, change] of [
    ["invalid_control", (f) => (f.plan.controllerSha = candidateSha)],
    ["unverified_materials", (f) => (f.grant.revoked = true)],
    ["unverified_materials", (f) => delete f.grant.approverVerified],
    [
      "unverified_materials",
      (f) => (f.deployment.resources.apiImageDigest = "sha256:" + id("drift")),
    ],
    [
      "pricing_unverified",
      (f) =>
        (f.rates.pricing.validUntil = new Date(Date.now() - 1).toISOString()),
    ],
    [
      "grant_changed",
      (f) => {
        f.onRequest = (url) => {
          if (url.includes("/private-pins/")) f.grant.revoked = true;
        };
      },
    ],
    [
      "github_read_failed",
      (f) => {
        f.onRequest = () => {
          if (f.policiesRead === 2) f.branches.branch_policies[0].name = "dev";
        };
      },
    ],
  ]) {
    const f = cliFixture();
    change(f);
    await cliRefused(f, reason);
  }
});

test("protected CLI refuses over-capacity, replaced or truncated originals and sensitive material without writing files", async () => {
  const f = cliFixture();
  const metadata = materialBytes(f) - 57222;
  await cliRefused(
    cliFixture(materialLimit - metadata + 1),
    "source_unavailable artifacts",
  );
  for (const change of [
    (row) => (row.bytes = row.bytes.subarray(0, 48000)),
    (row) => (row.bytes[17] ^= 1),
    (row) => (row.bytes = Buffer.from("private@example.invalid")),
  ]) {
    const bad = cliFixture();
    change(bad.artifacts.rows[1]);
    await cliRefused(bad, "unverified_materials");
  }
});

test("protected CLI refuses partial or altered ledger evidence and enforces both cost caps", async () => {
  for (const [reason, change] of [
    ["ledger_unverified", (f) => f.records.pop()],
    ["ledger_unverified", (f) => f.pins.pop()],
    ["ledger_altered", (f) => f.records[0].reservedUsdMicros--],
    ["ledger_altered", (f) => f.receipts.values().next().value[0]++],
    ["source_unavailable receipts", (f) => f.receipts.clear()],
  ]) {
    const f = cliFixture();
    f.past(1, usd);
    change(f);
    await cliRefused(f, reason);
  }
  const full = cliFixture();
  for (let id = 1; id <= 3; id++) full.past(id);
  assert.equal((await cli(full)).remainingUsdMicros, 0);
  full.past(4, 1);
  await cliRefused(full, "total_budget_exhausted");
  await cliRefused(
    cliFixture(57222, (run) => run.scope.costCeilingUsdMicros++),
    "invalid_cost_ceiling",
  );
});

test("protected CLI has no control file, legacy secret or candidate-selected source path", async () => {
  const f = cliFixture();
  await cliRefused(f, "invalid_dispatch", ["--control", "/private/input"]);
  f.env.D2_CONTROL = "private";
  await cliRefused(f, "invalid_dispatch");
  delete f.env.D2_CONTROL;
  delete f.env.D2_PLAN_BUCKET;
  delete f.env.D2_PINS_TOKEN;
  await cliRefused(
    f,
    "source_configuration_missing D2_PLAN_BUCKET,D2_PINS_TOKEN",
  );
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.objects, []);
});
