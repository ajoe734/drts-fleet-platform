import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, mock, test } from "node:test";
import { EXECUTION_ENVELOPE } from "../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import {
  LIVE,
  VERSION,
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

const { preflightHostedPlan } = await import("./hosted-plan.mjs");
const { preflightProvider, pricingSha256 } =
  await import("../provider/preflight.mjs");
const { loadSmokePlan } = await import("../compose/smoke-plan.mjs");
const { discoverOfflineFiles } = await import("./discovery.mjs");
const { parseRequest } = await import("./run-offline.mjs");

const candidateSha = "ab".repeat(20);
const otherSha = "cd".repeat(20);
const now = "2026-12-15T12:00:00.000Z";
const validFrom = "2026-12-15T11:00:00.000Z";
const validUntil = "2026-12-15T13:00:00.000Z";
const id = (label) => digestBytes("fixture:" + label);
const modules = Buffer.from("synthetic PBX manifest");

function proposal() {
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
      costCeilingUsdMicros: 1_000_000,
      pricingSha256,
    },
  };
}

// Only simulate the independent controller and its byte store. No hosted
// code may derive approval, timestamps or pricing validity from a proposal.
function fixture(run = proposal()) {
  const receipt = {
    version: 1,
    taskId: "VOICE-E2E-LIVE-PROVIDER-001",
    decision: "approved",
    approverIdHash: id("approver"),
    run: structuredClone(run),
  };
  const executionAuthorization = artifactRef(manifestSha256(receipt));
  const control = {
    event: "workflow_dispatch",
    candidateSha,
    checkoutSha: candidateSha,
    provider: { now, receipt, executionAuthorization },
    pricing: { sha256: pricingSha256, validFrom, validUntil },
    artifacts: new Map([
      [executionAuthorization.uri, manifestBytes(receipt)],
      [run.scope.pbxModuleManifest.uri, modules],
    ]),
  };
  const request = {
    candidateSha,
    profile: LIVE,
    provider: { run, output: [] },
  };
  return { request, control };
}

function evaluate({ request, control }) {
  return preflightHostedPlan(request, control);
}

function rejected(pair, reason) {
  assert.deepEqual(evaluate(pair), {
    ok: false,
    liveAuthorized: false,
    livePasses: 0,
    reason,
  });
}

function free(event, profile) {
  return {
    request: { candidateSha, profile },
    control: { event, candidateSha, checkoutSha: candidateSha },
  };
}

test("missing, denied, substituted and self-supplied approval cannot authorize D2", () => {
  const pair = fixture();
  delete pair.control.provider;
  rejected(pair, "invalid_authorization");
  for (const key of ["executionAuthorization", "receipt", "now"]) {
    const incomplete = fixture();
    delete incomplete.control.provider[key];
    rejected(incomplete, "invalid_authorization");
  }
  const denied = fixture();
  denied.control.provider.receipt.decision = "denied";
  rejected(denied, "invalid_authorization");
  const substituted = fixture();
  substituted.control.provider.receipt.approverIdHash = id("another");
  rejected(substituted, "authorization_digest_mismatch");
  const injected = fixture();
  injected.request.provider.run.scope.executionAuthorization =
    injected.control.provider.executionAuthorization;
  rejected(injected, "invalid_request");
  pair.request.provider.receipt = fixture().control.provider.receipt;
  rejected(pair, "invalid_request");
});

test("only the exact checkout, candidate, run and independent receipt can agree", () => {
  for (const key of ["candidateSha", "checkoutSha"]) {
    const pair = fixture();
    pair.control[key] = otherSha;
    rejected(pair, "candidate_mismatch");
  }
  const pair = fixture();
  pair.request.candidateSha = otherSha;
  rejected(pair, "candidate_mismatch");

  const run = proposal();
  run.scope.candidateSha = otherSha;
  rejected(fixture(run), "candidate_mismatch"); // even with a matching receipt
  const changed = fixture();
  changed.request.provider.run.scope.candidateSha = otherSha;
  rejected(changed, "authorization_scope_mismatch");
  for (const sha of ["dev", "abcdef0", "A".repeat(40), "0".repeat(40)]) {
    const invalid = free("pull_request", "D1_contract_unit");
    invalid.request.candidateSha =
      invalid.control.candidateSha =
      invalid.control.checkoutSha =
        sha;
    assert.equal(evaluate(invalid).ok, false);
  }
});

test("current schedule digest alone is insufficient for absent, expired or unbound pricing", () => {
  const pair = fixture();
  delete pair.control.pricing;
  rejected(pair, "pricing_unverified");
  for (const change of [
    { validUntil: now },
    { validFrom: validUntil },
    { validFrom: "yesterday" },
    { validUntil: "2026-02-30T12:00:00.000Z" },
    { sha256: id("other") },
    { rate: 0 },
  ]) {
    const stale = fixture();
    Object.assign(stale.control.pricing, change);
    assert.equal(
      preflightProvider(stale.request.provider, stale.control.provider).ok,
      true,
    );
    rejected(stale, "pricing_unverified");
  }
});

test("provider enforces its own model, pricing digest and micro-USD ceiling", () => {
  const { request, control } = fixture();
  const { reservedUsdMicros } = preflightProvider(
    request.provider,
    control.provider,
  );
  const run = proposal();
  run.scope.costCeilingUsdMicros = reservedUsdMicros;
  assert.equal(evaluate(fixture(run)).ok, true);
  run.scope.costCeilingUsdMicros--;
  rejected(fixture(run), "budget_exhausted");
  run.scope.costCeilingUsdMicros = 5_000_001;
  rejected(fixture(run), "invalid_cost_ceiling");
  for (const change of [
    { pricingSha256: id("old") },
    { model: "unknown" },
    { protocol: "ga" },
    { region: "unknown" },
  ]) {
    const changed = proposal();
    Object.assign(changed.scope, change);
    rejected(fixture(changed), "budget_unverified");
  }
  const missing = proposal();
  delete missing.scope.pricingSha256;
  rejected(fixture(missing), "budget_unverified");
  rejected(fixture({ ...proposal(), cases: ["VA-B01"] }), "budget_unverified");
});

test("controlled receipt, PBX and trace bytes must all resolve locally and match", () => {
  const pair = fixture();
  const bytes = Buffer.from("synthetic trace");
  const trace = artifactRef(digestBytes(bytes));
  pair.request.provider.output.push({ caseId: "VA-R03", trace });
  rejected(pair, "artifact_unverified");
  pair.control.artifacts.set(trace.uri, bytes);
  assert.equal(evaluate(pair).verifiedArtifactCount, 3);
  for (const uri of pair.control.artifacts.keys()) {
    const tampered = structuredClone(pair);
    tampered.control.artifacts.set(uri, Buffer.from("wrong bytes"));
    rejected(tampered, "artifact_unverified");
    tampered.control.artifacts.delete(uri);
    rejected(tampered, "artifact_unverified");
  }
  pair.control.artifacts.set(artifactRef(id("extra")).uri, bytes);
  rejected(pair, "artifact_unverified");
  delete pair.control.artifacts;
  rejected(pair, "artifact_unverified");
});

test("authorization and rate validity must both cover the entire bounded task", () => {
  for (const time of ["2026-12-15T10:59:59.999Z", validUntil]) {
    const pair = fixture();
    pair.control.provider.now = time;
    rejected(pair, "outside_authorization_window");
  }
  const duration = EXECUTION_ENVELOPE.taskTimeoutSeconds * 1000;
  const boundary = new Date(Date.parse(now) + duration).toISOString();
  const short = new Date(Date.parse(boundary) - 1).toISOString();
  const pair = fixture({ ...proposal(), validFrom: now, validUntil: boundary });
  Object.assign(pair.control.pricing, { validFrom: now, validUntil: boundary });
  assert.equal(evaluate(pair).ok, true);
  pair.control.pricing.validUntil = short;
  rejected(pair, "insufficient_window");
  rejected(
    fixture({ ...proposal(), validUntil: short }),
    "insufficient_window",
  );
});

test("PR and manual profiles stay separate and cannot smuggle provider inputs", () => {
  const pr = "pull_request";
  const manual = "workflow_dispatch";
  for (const [event, profile] of [
    [pr, "D1_contract_unit"],
    [manual, "D1_contract_unit"],
    [pr, "D1_real_db"],
    [manual, "media_only_deterministic"],
  ]) {
    const pair = free(event, profile);
    assert.deepEqual(evaluate(pair), {
      ok: true,
      reason: null,
      profile,
      candidateSha,
      evidenceVersion: VERSION,
      smokePlanSha256: manifestSha256(loadSmokePlan()),
      livePasses: 0,
      liveAuthorized: false,
    });
    pair.request.provider = fixture().request.provider;
    rejected(pair, "invalid_request");
    delete pair.request.provider;
    pair.control.provider = fixture().control.provider;
    rejected(pair, "invalid_request");
  }
  rejected(free(pr, "media_only_deterministic"), "invalid_trigger");
  rejected(free(manual, "D1_real_db"), "invalid_trigger");
  for (const event of [pr, "push", "pull_request_target", "schedule"]) {
    const pair = fixture();
    pair.control.event = event;
    rejected(pair, event === pr ? "invalid_trigger" : "invalid_request");
  }
});

test("D3, D4, deterministic aliases and non-D2 obligations cannot select live work", () => {
  for (const profile of [
    "D3_human_audio_stratified",
    "D3_live_telephony_pstn",
    "D4_pilot_cutover",
    "D2_sip_audio_deterministic_provider",
    "D2_deterministic_media_only",
  ]) {
    rejected(free("workflow_dispatch", profile), "invalid_request");
    const run = proposal();
    run.scope.profile = profile;
    rejected(fixture(run), "invalid_profile");
    run.scope.evidenceClass = profile;
    rejected(fixture(run), "invalid_request");
  }
  for (const caseId of ["VA-R04", "VA-M05", "VA-A07", "VA-A08"]) {
    assert.equal(
      evaluate(fixture({ ...proposal(), cases: [caseId] })).ok,
      false,
    );
  }
  rejected(
    fixture({ ...proposal(), dataScope: "human_consented" }),
    "invalid_request",
  );
});

test("rejects sensitive output, untrusted URI, out-of-scope case and arbitrary overrides without echo", () => {
  for (const change of [
    { transcript: "synthetic" },
    { raw_payload: "synthetic" },
    { trace: { sha256: id("trace"), uri: "https://example.invalid/trace" } },
    { caseId: "VA-R06" },
  ]) {
    const pair = fixture();
    pair.request.provider.output.push({
      caseId: "VA-R03",
      trace: artifactRef(id("trace")),
      ...change,
    });
    rejected(pair, "unsafe_output");
  }
  for (const change of [
    { event: "workflow_dispatch" },
    { pricing: {} },
    { concurrency: 2 },
    { liveAuthorized: true },
  ]) {
    const pair = fixture();
    Object.assign(pair.request, change);
    rejected(pair, "invalid_request");
  }
});

test("a matching synthetic run returns only the original estimate and plan metadata", () => {
  const openai = proposal();
  openai.cases.push("VA-R06");
  Object.assign(openai.scope, {
    provider: "openai_realtime",
    model: "gpt-realtime",
    protocol: "ga",
    costCeilingUsdMicros: 2_000_000,
  });
  for (const pair of [fixture(), fixture(openai)]) {
    const { request, control } = pair;
    const estimate = preflightProvider(request.provider, control.provider);
    const before = structuredClone(pair);
    assert.deepEqual(evaluate(pair), {
      ...estimate,
      ok: true,
      reason: null,
      candidateSha,
      profile: LIVE,
      evidenceVersion: VERSION,
      smokePlanSha256: manifestSha256(loadSmokePlan()),
      liveAuthorized: false,
      livePasses: 0,
      envelope: EXECUTION_ENVELOPE,
      verifiedArtifactCount: 2,
    });
    assert.deepEqual(structuredClone(pair), before);
  }
});

const repoRoot = new URL("../../../../", import.meta.url).pathname;
const readRepo = (path) => readFileSync(join(repoRoot, path), "utf8");

// The offline list and the manual D2 preflight are in the real workflow.
const workflow = readRepo(".github/workflows/voice-audio-e2e.yml");
const unconnected = readRepo(
  "tests/e2e/voice-audio/ci/hosted-workflow.yml.example",
);
const jobsOf = (text) =>
  Object.fromEntries(
    text
      .split("\njobs:\n")[1]
      .split(/^ {2}(?=[a-z\d]+:\n)/mu)
      .filter((job) => job.trim() !== "")
      .map((job) => [job.slice(0, job.indexOf(":")), job]),
  );
const { offline: offlineJob, d2: d2Job, settle } = jobsOf(workflow);

// The dedented body of every `run: |` block, in order.
function scripts(job) {
  return [...job.matchAll(/^( +)run: \|\n((?:\1 {2}.*\n|\n)+)/gmu)].map(
    ([, indent, body]) => body.replaceAll(`${indent}  `, ""),
  );
}

// `bash -e` is what Actions uses. `prelude` can stand in for a command.
function shell(script, env = {}, prelude = "") {
  return spawnSync("bash", ["-e", "-c", prelude + script], {
    env: { PATH: process.env.PATH, ...env },
    encoding: "utf8",
    timeout: 10_000,
  });
}

const missingModules = offlineJob.match(/^ +MISSING_MODULES: (.+)$/mu)[1];
const runList = scripts(offlineJob).at(-1);

test("the manual D2 preflight is separate from the PR and push offline list", () => {
  assert.deepEqual(Object.keys(jobsOf(workflow)), ["offline", "d2", "settle"]);
  assert.match(workflow, /^permissions:\n {2}contents: read\n\n/mu);
  assert.equal(workflow.match(/permissions:/gu).length, 3);
  assert.doesNotMatch(
    workflow,
    /id-token|: write|services:|continue-on-error|\|\| true|^concurrency:/mu,
  );
  // Every key is listed, so `types` or an ignore filter cannot be added unseen.
  // With `types: [labeled]` a push to a pull request would start no run.
  const triggers = workflow.split('\n"on":\n')[1].split(/^\S/mu)[0];
  assert.deepEqual(
    triggers.split("\n").filter((line) => /^ {2,4}[^\s#]/u.test(line)),
    [
      "  pull_request:",
      "    branches: [dev, main]",
      "    paths:",
      "  push:",
      "    branches: [dev]",
      "    paths:",
      "  workflow_dispatch:",
      "    inputs:",
    ],
  );
  const inputs = triggers.split("    inputs:\n")[1];
  assert.deepEqual(inputs.match(/^ {6}\w+:/gmu), [
    "      candidate_sha:",
    "      profile:",
    "      execute:",
  ]);
  assert.match(
    inputs,
    /execute:\n {8}type: boolean\n {8}required: false\n {8}default: false\n/u,
  );
  assert.match(inputs, /candidate_sha:\n {8}type: string\n {8}required: true/u);
  assert.match(
    inputs,
    /profile:\n {8}type: choice\n {8}required: true\n {8}options: \[D2_sip_audio_live_provider\]/u,
  );
  // A condition, a tolerated failure or a second command could turn a list that
  // did not run or did not pass into a green check.
  assert.doesNotMatch(
    offlineJob,
    /secrets\.|vars\.|github\.token|permissions:|environment:|upload-artifact|needs:|^ {6,}(- )?if:/mu,
  );
  assert.deepEqual(offlineJob.match(/^ +if:.+$/gmu), [
    "    if: github.event_name == 'pull_request' || github.event_name == 'push'",
  ]);
  assert.deepEqual(
    [...offlineJob.matchAll(/uses: (\S+)/gu)].map(([, action]) => action),
    ["actions/checkout@v4", "pnpm/action-setup@v4", "actions/setup-node@v4"],
  );
  assert.equal(
    scripts(offlineJob).length,
    offlineJob.match(/^ +run:/gmu).length,
  );
  assert.deepEqual(offlineJob.match(/[\w./-]+\.(?:mjs|js|ts|py|sh)\b/gu), [
    "tests/e2e/voice-audio/ci/run-offline.mjs",
  ]);
});

const protectedCLI =
  "node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON controller/tests/e2e/voice-audio/run.mjs ";
const stopBindings = [
  "JOURNAL_BUCKET",
  "JOURNAL_TOKEN",
  "BROKER_HOST",
  "STOP_TOKEN",
];

test("manual D2 defaults to preflight and only an explicit opt-in receives launch credentials", () => {
  assert.deepEqual(d2Job.match(/^ +(?:- )?if:.+$/gmu), [
    "    if: github.event_name == 'workflow_dispatch' && inputs.profile == 'D2_sip_audio_live_provider' && github.run_attempt == '1'",
  ]);
  assert.match(
    d2Job,
    /^ {4}environment: voice-audio-d2\n {4}concurrency:\n {6}group: voice-audio-d2\n {6}cancel-in-progress: false$/mu,
  );
  assert.match(
    d2Job,
    /^ {4}permissions:\n {6}contents: read\n {6}actions: read\n {4}\S/mu,
  );
  assert.deepEqual(
    [...d2Job.matchAll(/^ {6}- (?:uses: (\S+)|name: .+)$/gmu)].map(
      ([, action]) => action ?? "script",
    ),
    [
      "script",
      "actions/checkout@v4",
      "actions/checkout@v4",
      "actions/setup-node@v4",
      "script",
      "script",
      "actions/upload-artifact@v4",
    ],
  );
  assert.equal(d2Job.match(/^ +run:/gmu).length, 3);
  // d2-ledger.mjs uses the exact names and order to prove a zero charge.
  assert.match(d2Job, /^ {4}name: D2 approval and budget preflight$/mu);
  assert.deepEqual(
    [...d2Job.matchAll(/^ {6}- name: (.+)$/gmu)].map(([, name]) => name),
    [
      "Require protected main and a first attempt",
      "Measure both clean checkouts",
      "Verify this run's approvals, environment and preflightApprovedD2",
    ],
  );
  assert.doesNotMatch(
    d2Job.split("Verify this run's approvals")[0],
    /secrets\.|GH_TOKEN/u,
  );
  assert.doesNotMatch(d2Job, /D2_CONTROL|NODE_OPTIONS|vars\./u);
  const dispatch = scripts(d2Job)[2];
  const stub = 'function exec { printf "%s" "$*"; }\n';
  for (const [value, mode] of [
    ["false", "preflight"],
    ["true", "execute"],
  ]) {
    const result = shell(dispatch, { D2_EXECUTE: value }, stub);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, protectedCLI + "--d2-" + mode);
  }
  for (const value of ["", "1", "true --control file", "TRUE"]) {
    const result = shell(dispatch, { D2_EXECUTE: value }, stub);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, "");
  }
  assert.deepEqual(
    d2Job.match(/^.*\$\{\{.*$/gmu).map((line) => line.trim()),
    [
      "CANDIDATE_SHA: ${{ inputs.candidate_sha }}",
      "PROFILE: ${{ inputs.profile }}",
      "ref: ${{ github.sha }}",
      "ref: ${{ inputs.candidate_sha }}",
      "CHECKOUT_SHA: ${{ steps.measured.outputs.candidate }}",
      "GH_TOKEN: ${{ secrets.VOICE_AUDIO_D2_GITHUB_TOKEN }}",
      ...[
        "PLAN",
        "GRANT",
        "DEPLOYMENT",
        "RATES",
        "ARTIFACTS",
        "RECORDS",
        "PINS",
        "RECEIPTS",
      ].flatMap((role) =>
        ["BUCKET", "TOKEN"].map((field) => {
          const key = "D2_" + role + "_" + field;
          return key + ": ${{ secrets.VOICE_AUDIO_" + key + " }}";
        }),
      ),
      "D2_EXECUTE: ${{ inputs.execute }}",
      ...[...stopBindings, "LAUNCH_TOKEN"].map(
        (key) =>
          "D2_" +
          key +
          ": ${{ inputs.execute && secrets.VOICE_AUDIO_D2_" +
          key +
          " || '' }}",
      ),
      "name: voice-audio-d2-preflight-${{ inputs.candidate_sha }}-${{ github.run_id }}-${{ github.run_attempt }}",
      "path: ${{ runner.temp }}/d2-preflight.json",
    ],
  );
  assert.deepEqual(
    d2Job.match(/^ +path: \w+$/gmu).map((s) => s.trim()),
    ["path: controller", "path: candidate"],
  );
  assert.equal(d2Job.match(/persist-credentials: false/gu).length, 2);
  assert.match(
    d2Job,
    /d2-preflight\.json\n +if-no-files-found: error\n +retention-days: 7\n+$/u,
  );
});

test("protected cleanup follows the original job even on cancellation and has no launch identity", () => {
  assert.match(
    settle,
    /^ {4}name: D2 cleanup and settlement\n {4}needs: d2$/mu,
  );
  assert.deepEqual(settle.match(/^ +(?:- )?if:.+$/gmu), [
    "    if: always() && github.event_name == 'workflow_dispatch' && inputs.profile == 'D2_sip_audio_live_provider' && inputs.execute && github.ref == 'refs/heads/main' && github.ref_protected",
  ]);
  assert.match(
    settle,
    /^ {4}environment: voice-audio-d2-recovery\n {4}permissions:\n {6}contents: read\n {6}actions: read\n {4}runs-on: ubuntu-24.04$/mu,
  );
  assert.equal(
    settle.slice(
      settle.indexOf("    env:"),
      settle.indexOf("      - name: Stop billing"),
    ),
    d2Job
      .slice(
        d2Job.indexOf("    env:"),
        d2Job.indexOf("      - name: Verify this run"),
      )
      .replace(
        "Require protected main and a first attempt",
        "Require protected main for original job recovery",
      )
      .replace(
        '$GITHUB_RUN_ATTEMPT" == 1',
        '$GITHUB_RUN_ATTEMPT" =~ ^[1-9][0-9]*$',
      ),
  );
  assert.doesNotMatch(
    settle,
    /LAUNCH|D2_CONTROL|NODE_OPTIONS|vars\.|upload-artifact|--d2-execute/u,
  );
  assert.equal(scripts(settle).length, 3);
  assert.equal(
    scripts(settle)[2].trim(),
    "exec " + protectedCLI + "--d2-finalize",
  );
  const step = settle.split("      - name: Stop billing")[1];
  assert.deepEqual(
    step.match(/^.*\$\{\{.*$/gmu).map((line) => line.trim()),
    [
      "CHECKOUT_SHA: ${{ steps.measured.outputs.candidate }}",
      "GH_TOKEN: ${{ secrets.VOICE_AUDIO_D2_GITHUB_TOKEN }}",
      "D2_EXECUTE: ${{ inputs.execute }}",
      ...[
        ...stopBindings,
        ...[
          "PUBLICATION",
          "ARCHIVE",
          "BILLING",
          "RECORDS",
          "PINS",
          "RECEIPTS",
        ].flatMap((role) => [role + "_BUCKET", role + "_TOKEN"]),
      ].map(
        (key) => "D2_" + key + ": ${{ secrets.VOICE_AUDIO_D2_" + key + " }}",
      ),
    ],
  );
});

test("the D2 guard rejects other events, branches, profiles, attempts and malformed candidates before checkout", () => {
  const validate = (change, job = d2Job) =>
    shell(scripts(job)[0], {
      GITHUB_EVENT_NAME: "workflow_dispatch",
      PROFILE: LIVE,
      GITHUB_REF: "refs/heads/main",
      GITHUB_REF_PROTECTED: "true",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_RUN_ID: "123",
      CANDIDATE_SHA: candidateSha,
      ...change,
    });
  assert.equal(validate().status, 0);
  for (const attempt of ["1", "2", "3", "01", "0", "", "1/2"]) {
    assert.equal(
      validate({ GITHUB_RUN_ATTEMPT: attempt }, settle).status,
      ["1", "2", "3"].includes(attempt) ? 0 : 1,
    );
  }
  for (const change of [
    { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_EVENT_NAME: "push" },
    { PROFILE: LIVE.toUpperCase() },
    { PROFILE: "media_only_deterministic" },
    { GITHUB_REF: "refs/heads/dev" },
    { GITHUB_REF: "refs/tags/main" },
    { GITHUB_REF_PROTECTED: "false" },
    { GITHUB_RUN_ATTEMPT: "2" },
    { GITHUB_RUN_ID: "0" },
    ...[
      "",
      "main",
      "0".repeat(40),
      candidateSha.toUpperCase(),
      candidateSha.slice(1),
      candidateSha + "\n",
    ].map((sha) => ({ CANDIDATE_SHA: sha })),
  ])
    assert.equal(validate(change).status, 1, JSON.stringify(change));
});

test("D2 measures two different clean commits and refuses a dirty controller or candidate", () => {
  const root = mkdtempSync(join(tmpdir(), "voice-d2-source-"));
  try {
    const env = { ROOT: root, GITHUB_OUTPUT: join(root, "out") };
    const setup = shell(
      `cd "$ROOT"
      for repo in controller candidate; do
        git init --quiet "$repo"
        echo "$repo" > "$repo/src"
        git -C "$repo" add src
        git -C "$repo" -c user.name=t -c user.email=t@example.invalid commit -qm sample --no-verify
        git -C "$repo" rev-parse HEAD
      done`,
      env,
    );
    assert.equal(setup.status, 0, setup.stderr);
    const [main, selected] = setup.stdout.trim().split("\n");
    const measure = (changes = {}, before = "") => {
      writeFileSync(env.GITHUB_OUTPUT, "");
      return shell(
        scripts(d2Job)[1],
        {
          ...env,
          GITHUB_SHA: main,
          CANDIDATE_SHA: selected,
          ...changes,
        },
        `cd "$ROOT"\n${before}\n`,
      );
    };
    assert.equal(measure().status, 0);
    assert.equal(
      readFileSync(env.GITHUB_OUTPUT, "utf8"),
      `controller=${main}\ncandidate=${selected}\n`,
    );
    assert.equal(measure({ GITHUB_SHA: selected }).status, 1);
    assert.equal(measure({ CANDIDATE_SHA: main }).status, 1);
    for (const repo of ["candidate", "controller"]) {
      const file = join(root, repo, "extra");
      writeFileSync(file, "untracked");
      assert.equal(measure().status, 1);
      rmSync(file);
      writeFileSync(join(root, repo, "src"), "modified");
      assert.equal(measure().status, 1);
      assert.equal(
        measure({}, `git -C ${repo} update-index --assume-unchanged src`)
          .status,
        1,
      );
      assert.equal(
        measure(
          {},
          `git -C ${repo} update-index --no-assume-unchanged src\ngit -C ${repo} restore src`,
        ).status,
        0,
      );
    }
    assert.notEqual(measure({}, "git() { return 128; }").status, 0);
    assert.equal(readFileSync(env.GITHUB_OUTPUT, "utf8"), "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a pull request is checked at its head and dev at the merged commit", () => {
  const scratch = mkdtempSync(join(tmpdir(), "voice-hosted-plan-"));
  try {
    const select = (event, ref, prHead) => {
      const output = join(scratch, "output");
      writeFileSync(output, "");
      const ran = shell(scripts(offlineJob)[0], {
        GITHUB_EVENT_NAME: event,
        GITHUB_REF: ref,
        GITHUB_SHA: otherSha,
        PR_HEAD: prHead,
        GITHUB_OUTPUT: output,
      });
      return [ran.status, readFileSync(output, "utf8")];
    };
    // GITHUB_SHA is the merge ref on a pull request.
    const merge = "refs/pull/1/merge";
    assert.deepEqual(select("pull_request", merge, candidateSha), [
      0,
      `sha=${candidateSha}\n`,
    ]);
    assert.deepEqual(select("push", "refs/heads/dev", ""), [
      0,
      `sha=${otherSha}\n`,
    ]);
    for (const refused of [
      ["push", "refs/heads/main", ""],
      ["workflow_dispatch", "refs/heads/main", candidateSha],
      ["pull_request_target", "refs/heads/dev", candidateSha],
      ["schedule", "refs/heads/dev", candidateSha],
      ["pull_request", merge, ""],
      ["pull_request", merge, "dev"],
      ["pull_request", merge, candidateSha.toUpperCase()],
      ["pull_request", merge, "0".repeat(40)],
    ])
      assert.deepEqual(select(...refused), [1, ""], refused.join(" "));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  // Only the concurrency group uses the PR number. Checkout and the entry
  // both use the one commit selected by the step exercised above.
  assert.deepEqual(
    offlineJob.match(/^.*\$\{\{.*$/gmu).map((line) => line.trim()),
    [
      "group: voice-audio-e2e-${{ github.event.pull_request.number || github.sha }}",
      "PR_HEAD: ${{ github.event.pull_request.head.sha }}",
      "ref: ${{ steps.source.outputs.sha }}",
      "CANDIDATE_SHA: ${{ steps.source.outputs.sha }}",
    ],
  );
  assert.match(offlineJob, /persist-credentials: false/u);
});

test("a new commit stops the older run of its pull request and no run of dev or D2", () => {
  const [, group, cancel] = offlineJob.match(
    /^ {4}concurrency:\n(?: {6}#.*\n)* {6}group: (.+)\n {6}cancel-in-progress: (.+)$/mu,
  );
  assert.equal(
    group,
    "voice-audio-e2e-${{ github.event.pull_request.number || github.sha }}",
  );
  assert.equal(cancel, "true");
});

test("the path filters cover every source file the offline list can load", () => {
  const filters = [...workflow.matchAll(/^ {4}paths:\n((?: {6}- ".+"\n)+)/gmu)];
  assert.equal(filters.length, 2);
  const [onPull, onPush] = filters.map(([, rows]) =>
    [...rows.matchAll(/"(.+)"/gu)].map(([, path]) => path),
  );
  assert.deepEqual(onPush, onPull);
  assert.ok(onPull.includes(".github/workflows/voice-audio-e2e.yml"));
  assert.ok(onPull.includes("tests/e2e/voice-audio/**"));
  // Only these two forms, so the matching below is what GitHub does.
  const folders = onPull.filter((path) => path.endsWith("/**"));
  const files = onPull.filter((path) => !path.endsWith("/**"));
  assert.doesNotMatch(files.join(), /[*?!+[\]]/u);
  for (const path of [...folders.map((path) => path.slice(0, -3)), ...files])
    assert.ok(existsSync(join(repoRoot, path)), `${path} does not exist`);
  const covered = (file) =>
    files.includes(file) ||
    folders.some((path) => file.startsWith(path.slice(0, -2)));

  // Follow every relative path and workspace package named in the source, from
  // the files the entry selects on. This is wider than what one run loads.
  const isFile = (path) => statSync(path, { throwIfNoEntry: false })?.isFile();
  const suites = ["tests/e2e/voice-audio", "tests/fixtures/voice-audio-e2e"];
  const reached = new Set(
    discoverOfflineFiles(
      suites.flatMap((folder) =>
        readdirSync(join(repoRoot, folder), { recursive: true }).map(
          (name) => `${folder}/${name}`,
        ),
      ),
    ).map((file) => join(repoRoot, file)),
  );
  for (const file of reached) {
    if (!/\.(?:mjs|ts)$/u.test(file)) continue;
    const code = readFileSync(file, "utf8");
    for (const [, name] of code.matchAll(/["'`](\.{1,2}\/[^"'`\s$]+)["'`]/gu)) {
      const path = join(dirname(file), name);
      const found = [
        path,
        `${path}.ts`,
        path.replace(/\.js$/u, ".ts"),
        join(path, "index.ts"),
      ].find(isFile);
      // A build output is covered by its source.
      if (/\.(?:mjs|ts|json)$/u.test(found) && !found.includes("/dist/"))
        reached.add(found);
    }
    for (const [, name] of code.matchAll(/["']@drts\/([a-z-]+)[/"']/gu))
      reached.add(join(repoRoot, "packages", name, "package.json"));
  }
  const paths = [...reached].map((path) => path.slice(repoRoot.length));
  // The walk really left the suite folders.
  for (const path of [
    "apps/api/src/modules/voice-booking/voice-booking.repository.ts",
    "apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts",
    "packages/contracts/package.json",
    "infra/gcp/voice-pbx/lib/constants.ts",
  ])
    assert.ok(paths.includes(path), path);
  assert.deepEqual(
    paths.filter((path) => !covered(path)),
    [],
  );
});

test("the offline job runs the single entry for the selected candidate and keeps its exit code", () => {
  const env = {
    CANDIDATE_SHA: candidateSha,
    MISSING_MODULES: missingModules,
    RUNNER_TEMP: "/runner",
  };
  const ran = shell(
    runList,
    env,
    'node() { printf "%s\\0" "$@"; return 7; }\n',
  );
  assert.equal(ran.status, 7, ran.stderr);
  const [entry, ...argv] = ran.stdout.split("\0").slice(0, -1);
  assert.equal(entry, "tests/e2e/voice-audio/ci/run-offline.mjs");
  assert.ok(existsSync(join(repoRoot, entry)));

  // The entry's own parser accepts the command the job would run.
  const request = parseRequest(argv, "/repo");
  assert.equal(request.candidateSha, candidateSha);
  assert.deepEqual(
    request.missingModules,
    missingModules === "none" ? [] : missingModules.split(","),
  );
  assert.deepEqual(request.sources, {
    workerSha: "/repo/apps/voice-media-worker",
    apiSha: "/repo/apps/api",
    schemaSha: "/repo/infra/migrations",
  });
  for (const directory of Object.values(request.sources))
    assert.ok(existsSync(join(repoRoot, directory.slice("/repo/".length))));
  assert.equal(request.out, "/runner/voice-audio-offline");
  // Both phases have to end before the job limit does.
  const [, minutes] = offlineJob.match(/^ {4}timeout-minutes: (\d+)$/mu);
  assert.ok(
    request.collectTimeoutMs + request.runTimeoutMs < Number(minutes) * 60_000,
  );
});

// The job's own command and the real entry, on a small repository in place of
// the real list. Every outcome other than a full pass has to fail the job.
describe("the offline job on a small list", { concurrency: true }, () => {
  // In a hook, because collection runs suite bodies but no clean-up.
  let scratch;
  before(() => {
    scratch = mkdtempSync(join(tmpdir(), "voice-hosted-plan-"));
  });
  after(() => rmSync(scratch, { recursive: true, force: true }));
  const kept = 'import { test } from "node:test";\ntest("kept", () => {});\n';

  async function run(name, source, modules = missingModules) {
    const repo = join(scratch, name);
    const files = {
      "apps/voice-media-worker/worker.ts": "",
      "apps/api/api.ts": "",
      "infra/migrations/0001.sql": "",
      "tests/e2e/voice-audio/a.test.mjs": source,
      "tests/e2e/voice-audio/b.test.ts":
        'import { it } from "vitest";\nit("kept", () => {});\n',
      "tests/e2e/voice-audio/test_c.py":
        "import unittest\nclass C(unittest.TestCase):\n    def test_kept(self):\n        pass\n",
    };
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, file)), { recursive: true });
      writeFileSync(join(repo, file), content);
    }
    const commit = `cd "$REPO"
git init --quiet
git add --all
git -c user.name=t -c user.email=t@example.invalid commit --quiet --no-verify --message sample
CANDIDATE_SHA="$(git rev-parse HEAD)"
node() { command node "$ROOT/$1" "\${@:2}"; }
`;
    const child = spawn("bash", ["-e", "-c", commit + runList], {
      env: {
        PATH: process.env.PATH,
        TMPDIR: tmpdir(),
        ROOT: repoRoot,
        REPO: repo,
        RUNNER_TEMP: join(scratch, `${name}-temp`),
        MISSING_MODULES: modules,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr])
      stream.setEncoding("utf8").on("data", (chunk) => (output += chunk));
    const status = await new Promise((settle) => child.once("close", settle));
    return { status, output };
  }

  for (const [name, source, status, counts] of [
    ["passed", kept, 0, "expected=3 executed=3 passed=3"],
    [
      "skipped",
      `${kept}test.skip("other", () => {});\n`,
      1,
      "expected=4 executed=3 passed=3 failed=0 skipped=1",
    ],
    [
      "failed",
      `${kept}test("other", () => { throw new Error("no"); });\n`,
      1,
      "expected=4 executed=4 passed=3 failed=1",
    ],
    [
      // Declared when the plan is made and gone when the list runs.
      "not run",
      `${kept}if (!process.env.NODE_TEST_CONTEXT) test("other", () => {});\n`,
      1,
      "expected=4 executed=3 passed=3 failed=0 skipped=0 todo=0 cancelled=0 notFound=1",
    ],
  ])
    test(`one case ${name}: exit ${status}`, async () => {
      const ran = await run(name.replace(" ", "-"), source);
      assert.equal(ran.status, status, ran.output);
      assert.ok(ran.output.includes(` ${counts}`), ran.output);
    });

  test("an empty missing-module value: exit 1 before anything runs", async () => {
    const ran = await run("empty", kept, "");
    assert.equal(ran.status, 1, ran.output);
    assert.match(ran.output, /--missing-modules: missing_input/u);
    assert.doesNotMatch(ran.output, /plan /u);
  });
});

test("every adapter that is not connected still fails closed", () => {
  const jobs = jobsOf(unconnected);
  assert.deepEqual(Object.keys(jobs), ["postgis", "media"]);
  assert.match(unconnected, /^permissions: \{\}$/mu);
  // The connected job and its list of missing modules exist once.
  assert.doesNotMatch(
    unconnected,
    /MISSING_MODULES|run-offline|needs:|voice-audio-d2|D2_sip_audio_live_provider/u,
  );
  for (const [name, job] of Object.entries(jobs)) {
    const steps = scripts(job);
    assert.equal(steps.length, job.match(/^ {6}- /gmu).length, name);
    assert.doesNotMatch(job, /uses:|permissions:|continue-on-error|secrets\./u);
    for (const script of steps) {
      const commands = script
        .split("\n")
        .filter((line) => line.trim() && !line.startsWith("#"));
      assert.deepEqual(commands, ["exit 1"], name);
      assert.equal(shell(script).status, 1, name);
    }
  }
});

// Missing-module consistency (VOICE-E2E-CI-001-DEV-23).
const voiceDir = join(repoRoot, "tests/e2e/voice-audio");

function listSourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory())
      return entry.name === "node_modules" ? [] : listSourceFiles(path);
    return /\.(mjs|ts|js)$/u.test(entry.name) && !/\.test\./u.test(entry.name)
      ? [path]
      : [];
  });
}

// Whether each module's required runtime exists, read from the actual tree.
// Each module name found in either document must have a probe here; a name
// with no probe fails the check, so a new module cannot pass unexamined.
const { FAULT_KINDS } = await import("../faults/fault-policy.mjs");
const stripComments = (text) =>
  text.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/(^|\s)\/\/.*$/gmu, "$1");
// A real boundary adapter imports executeFault or maps several fault kinds
// to functions. Comments never count.
function wiresFault(text) {
  const code = stripComments(text);
  if (
    /import\s*\{[^}]*\b(executeFault|createFaultBoundaries)\b[^}]*\}/u.test(
      code,
    )
  )
    return true;
  const mapped = FAULT_KINDS.filter((kind) =>
    new RegExp(
      `\\b${kind}\\s*(:\\s*(async\\s*)?(\\(|function|\\w+\\s*=>)|\\()`,
      "u",
    ).test(code),
  );
  return mapped.length > 1;
}

const { REQUIRED_STAGE_IDS } = await import("../compose/run-harness.mjs");
const { wiring } = await import("../run.mjs");
// run.mjs can carry out a call only with every stage and the call driver.
const drivesCalls = ({ stageFactories, driveCall }) =>
  REQUIRED_STAGE_IDS.every((id) => typeof stageFactories[id] === "function") &&
  typeof driveCall === "function";

function delivered(exists, sources) {
  return {
    ASTERISK: () =>
      exists("tests/e2e/voice-audio/asterisk/isolated/run.mjs") &&
      exists("tests/e2e/voice-audio/asterisk/isolated/run-isolated.sh"),
    COMPOSE: () =>
      exists(".github/workflows/voice-audio-e2e.yml") &&
      drivesCalls(sources.wiring) &&
      // A controller preflight never starts the candidate. Require the
      // actual execution command separately from --d2-preflight.
      sources.d2Commands.some((command) =>
        /^node (?:controller\/)?tests\/e2e\/voice-audio\/run\.mjs --candidate "\$CANDIDATE_SHA" --profile "\$PROFILE" --control \S+ --scope \S+$/mu.test(
          command,
        ),
      ),
    FAULT: () => sources.faultCallers.some(wiresFault),
    RTP: () => exists("tests/e2e/voice-audio/rtp/run-isolated.sh"),
    SCENARIO: () => exists("tests/e2e/voice-audio/scenario/call-source.mjs"),
  };
}

function checkMissingModules({ workflow, readme, exists, sources }) {
  const errors = [];
  const value = workflow.match(/^ +MISSING_MODULES: (.+)$/mu)?.[1];
  if (!value) return ["workflow: MISSING_MODULES not found"];
  const listed = value === "none" ? [] : value.split(",");
  const section = readme.split("### 缺件模組")[1]?.split("\n### ")[0] ?? "";
  const rows = [...section.matchAll(/^\| ([A-Z]+) +\| (是|否) +\|(.*)\|$/gmu)];
  const table = Object.fromEntries(
    rows.map(([, name, flag, rest]) => [name, { flag, rest }]),
  );
  const tableMissing = rows.filter((r) => r[2] === "是").map((r) => r[1]);
  const sample = readme.match(/^ *--missing-modules (\S+) \\$/mu)?.[1];
  if ([...listed].sort().join() !== [...tableMissing].sort().join())
    errors.push(`workflow ${listed} differs from README table ${tableMissing}`);
  if (sample !== value)
    errors.push(
      `README sample ${sample ?? "(missing)"} differs from workflow ${value}`,
    );

  const probes = delivered(exists, sources);
  for (const name of Object.keys(probes)) {
    if (!table[name]) errors.push(`${name}: no README row`);
  }
  for (const name of new Set([...Object.keys(table), ...listed])) {
    if (name !== "none" && !probes[name])
      errors.push(`${name}: no delivery probe for this module`);
  }
  for (const [name, probe] of Object.entries(probes)) {
    const done = probe();
    if (done && listed.includes(name))
      errors.push(`${name}: required files exist but still listed missing`);
    if (!done && !listed.includes(name))
      errors.push(`${name}: required files absent but not listed missing`);
    const row = table[name];
    const absent = row?.rest.split("|").at(-1).trim() ?? "";
    if (row?.flag === "是" && (absent === "" || absent === "無"))
      errors.push(`${name}: missing row does not name what is absent`);
  }
  return errors;
}

const actualInputs = () => ({
  workflow,
  readme: readRepo("tests/e2e/voice-audio/ci/README.md"),
  exists: (path) => existsSync(join(repoRoot, path)),
  sources: {
    wiring,
    d2Commands: scripts(d2Job),
    faultCallers: listSourceFiles(voiceDir)
      .filter((path) => !path.endsWith("faults/fault-boundaries.mjs"))
      .map((path) => readFileSync(path, "utf8")),
  },
});

test("the workflow, the README table and the tree agree on missing modules", () => {
  assert.deepEqual(checkMissingModules(actualInputs()), []);
});

// Fixed documents and tree for the cases below, so a correct delivery of a real
// module does not change what they test.
const wired = (stageIds, driveCall) => ({
  stageFactories: Object.fromEntries(stageIds.map((id) => [id, () => ({})])),
  driveCall,
});
const FULLY_WIRED = wired(REQUIRED_STAGE_IDS, async () => ({}));
const ADAPTER = 'import { executeFault } from "./fault-execution.mjs";';
function moduleInputs(missing = ["COMPOSE", "FAULT"]) {
  const value = missing.join(",") || "none";
  const names = Object.keys(delivered(() => false, {}));
  return {
    workflow: `          MISSING_MODULES: ${value}\n`,
    readme: [
      `  --missing-modules ${value} \\`,
      "### 缺件模組",
      ...names.map((name) =>
        missing.includes(name)
          ? `| ${name} | 是 | x | y |`
          : `| ${name} | 否 | x | 無 |`,
      ),
    ].join("\n"),
    exists: (path) =>
      !(missing.includes("COMPOSE") && path.endsWith("voice-audio-e2e.yml")),
    sources: {
      d2Commands: [
        'node tests/e2e/voice-audio/run.mjs --candidate "$CANDIDATE_SHA" --profile "$PROFILE" --control control.json --scope scope.json',
      ],
      wiring: missing.includes("COMPOSE") ? wired([]) : FULLY_WIRED,
      faultCallers: missing.includes("FAULT") ? [] : [ADAPTER],
    },
  };
}

test("documents updated after a correct delivery pass", () => {
  for (const missing of [["COMPOSE", "FAULT"], ["COMPOSE"], ["FAULT"], []])
    assert.deepEqual(checkMissingModules(moduleInputs(missing)), []);
});

test("a workflow that differs from the README table fails", () => {
  const input = moduleInputs();
  input.workflow = input.workflow.replace(
    /MISSING_MODULES: .+/u,
    "MISSING_MODULES: ASTERISK,COMPOSE,FAULT,RTP,SCENARIO",
  );
  assert.ok(
    checkMissingModules(input).some((e) => /differs from README/u.test(e)),
  );
});

test("a module whose files exist but is still listed missing fails", () => {
  const input = moduleInputs();
  const exists = input.exists;
  input.exists = (path) => path.endsWith("voice-audio-e2e.yml") || exists(path);
  input.sources = { ...input.sources, wiring: FULLY_WIRED };
  assert.ok(
    checkMissingModules(input).some((e) =>
      /COMPOSE: required files exist/u.test(e),
    ),
  );
});

// VOICE-E2E-COMPOSE-001-DEV-27: a part of the wiring is not delivery.
const partlyWired = [
  ["no stage and no call driver", wired([])],
  [
    "only the three stages before provider",
    wired(REQUIRED_STAGE_IDS.slice(0, 3)),
  ],
  [
    "the three stages and a call driver",
    wired(REQUIRED_STAGE_IDS.slice(0, 3), FULLY_WIRED.driveCall),
  ],
  ["all four stages without a call driver", wired(REQUIRED_STAGE_IDS)],
  ["a call driver without a stage", wired([], FULLY_WIRED.driveCall)],
  ["a call driver that is not a function", wired(REQUIRED_STAGE_IDS, {})],
];
for (const [name, partial] of partlyWired) {
  test(`COMPOSE is not delivered with ${name}`, () => {
    const listed = moduleInputs(["COMPOSE"]);
    listed.exists = () => true;
    listed.sources = { ...listed.sources, wiring: partial };
    assert.deepEqual(checkMissingModules(listed), []);

    const cleared = moduleInputs([]);
    cleared.sources = { ...cleared.sources, wiring: partial };
    assert.deepEqual(checkMissingModules(cleared), [
      "COMPOSE: required files absent but not listed missing",
    ]);
  });
}

test("the controlled handoff alone cannot retire COMPOSE without same-call provider evidence", () => {
  assert.deepEqual(Object.keys(wiring.stageFactories), REQUIRED_STAGE_IDS);
  assert.equal(drivesCalls(wiring), true);
  const input = moduleInputs([]);
  input.sources.d2Commands = scripts(d2Job);
  assert.deepEqual(checkMissingModules(input), [
    "COMPOSE: required files absent but not listed missing",
  ]);
});

test("a module whose files are absent but is not listed fails", () => {
  const input = moduleInputs();
  input.exists = () => false;
  assert.ok(
    checkMissingModules(input).some((e) =>
      /ASTERISK: required files absent/u.test(e),
    ),
  );
});

test("clearing the list without a delivered module fails", () => {
  const input = moduleInputs();
  input.workflow = input.workflow.replace(
    /MISSING_MODULES: .+/u,
    "MISSING_MODULES: none",
  );
  assert.ok(checkMissingModules(input).length > 0);
});

const fault = (extra) => {
  const input = moduleInputs();
  input.sources = {
    ...input.sources,
    faultCallers: [...input.sources.faultCallers, extra],
  };
  return checkMissingModules(input);
};

test("an adapter in faults/ that imports executeFault counts as delivered", () => {
  const errors = fault('import { executeFault } from "./fault-execution.mjs";');
  assert.ok(errors.some((e) => /FAULT: required files exist/u.test(e)));
});

test("an adapter that maps fault kinds to boundary functions counts as delivered", () => {
  const errors = fault(
    "export const b = () => ({ hangup: (t) => ari.hangup(t), worker_restart: async () => w.restart() });",
  );
  assert.ok(errors.some((e) => /FAULT: required files exist/u.test(e)));
});

test("a comment that only mentions executeFault is not delivery", () => {
  assert.deepEqual(fault("// executeFault is not called here yet"), []);
});

test("a blank missing column fails", () => {
  const input = moduleInputs();
  input.readme = input.readme.replace(
    /^(\| FAULT +\| 是 +\|.*\|)[^|]*\|$/mu,
    "$1  |",
  );
  assert.ok(
    checkMissingModules(input).some((e) => /FAULT: missing row/u.test(e)),
  );
});

test("a module in both documents without a probe fails", () => {
  const input = moduleInputs();
  input.workflow = input.workflow.replace(
    /MISSING_MODULES: .+/u,
    (m) => `${m},NEWMOD`,
  );
  input.readme = input.readme.replace(
    /^(\| FAULT .*)$/mu,
    "$1\n| NEWMOD   | 是   | x | y |",
  );
  assert.ok(
    checkMissingModules(input).some((e) =>
      /NEWMOD: no delivery probe/u.test(e),
    ),
  );
});

test("an adapter that imports createFaultBoundaries counts as delivered", () => {
  const errors = fault(
    'import { createFaultBoundaries } from "../faults/fault-boundaries.mjs";',
  );
  assert.ok(errors.some((e) => /FAULT: required files exist/u.test(e)));
});

test("a README table that differs from the workflow fails", () => {
  const input = moduleInputs();
  input.readme = input.readme.replace(/^\| FAULT \| 是 \|/mu, "| FAULT | 否 |");
  assert.ok(
    checkMissingModules(input).some((e) => /differs from README/u.test(e)),
  );
});

test("a README sample that differs from the workflow, or is absent, fails", () => {
  for (const value of ["  --missing-modules ASTERISK \\", ""]) {
    const input = moduleInputs();
    input.readme = input.readme.replace(/^ *--missing-modules .*$/mu, value);
    const errors = checkMissingModules(input);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /^README sample/u);
  }
});
