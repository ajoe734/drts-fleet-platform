import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
    elf: PINS.requiredModules
      .filter((name) => name.endsWith(".so"))
      .map((name) => ({
        file: "opt/drts-pbx/lib/asterisk/modules/" + name,
        sha256: id(name),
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
function fixture({ changePbx, changeRun, changeReceipt, traceBytes } = {}) {
  const manifest = pbxManifest();
  changePbx?.(manifest);
  const modules = manifestBytes(manifest);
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

test("dispatch alone cannot detect independent image drift, controlled preparation stops before GitHub", async () => {
  const f = fixture();
  f.deployment.resources.apiImageDigest = "sha256:" + id("other");
  const staged = {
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
      spend: { readAt: now, runs: [current], records: [], receipts: [] },
    },
  };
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
