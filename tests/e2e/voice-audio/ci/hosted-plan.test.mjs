import assert from "node:assert/strict";
import { Socket } from "node:net";
import { after, mock, test } from "node:test";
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
