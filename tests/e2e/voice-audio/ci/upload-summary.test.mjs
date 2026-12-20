import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LIVE,
  VERSION,
  artifactRef,
  digestBytes,
  fixtureSha256,
  manifestSha256,
} from "../evidence/format.mjs";
import { createCorrelationHasher } from "../evidence/validate.mjs";
import { verifyBundleArtifacts } from "../evidence/store.mjs";
import { scanObjectForDeniedPatterns } from "../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";

const candidateSha = "ab".repeat(20);
const id = createCorrelationHasher(Buffer.alloc(32, 17));
const hash = (label) => id("fixture", label);

// The controller and private object store are synthetic. The manifests and
// every referenced byte go through the production evidence checks.
function fixture() {
  const artifacts = new Map();
  function trace(name) {
    const bytes = Buffer.from(name);
    const ref = artifactRef(digestBytes(bytes));
    artifacts.set(ref.uri, bytes);
    return ref;
  }
  const scope = {
    candidateSha,
    candidateIdHash: hash("candidate"),
    apiImageDigest: `sha256:${hash("api")}`,
    workerImageDigest: `sha256:${hash("worker")}`,
    pbxPackageDigest: `sha256:${hash("pbx")}`,
    pbxModuleManifest: trace("modules"),
    schemaVersion: "1",
    migrationSha256: hash("migration"),
    fixtureSha256,
    dataSha256: hash("data"),
    configSha256: hash("config"),
    corpusSha256: hash("corpus"),
    promptSha256: hash("prompt"),
    toolSchemaSha256: hash("tools"),
    environment: "isolated_hosted",
    runNamespaceHash: hash("namespace"),
    evidenceClass: LIVE,
    provider: "openai_realtime",
    model: "private-model",
    region: "fixture-region",
    protocol: "fixture-protocol",
    profile: LIVE,
    audioProfile: {
      codec: "PCMU",
      sampleRateHz: 8000,
      channels: 1,
      packetizationMs: 20,
    },
    costCeilingUsdMicros: 200,
  };
  const runIdHash = hash("run");
  const scopeSha256 = manifestSha256(scope);
  const base = { version: VERSION, runIdHash, scopeSha256 };
  const stage = "SIP_SIGNALING";
  const failure = trace("private failure trace");
  const cases = [
    {
      ...base,
      caseId: "VA-B01",
      status: "fail",
      execution: {
        startedAt: "2026-12-12T12:00:00.000Z",
        endedAt: "2026-12-12T12:00:01.000Z",
        collectorIdHash: hash("collector"),
        hostedExecution: trace("execution"),
        correlation: { attemptIdHash: hash("attempt") },
        observed: {},
        checkpoints: [{ stage, atMs: 10, result: "fail", trace: failure }],
      },
      failure: {
        firstFailedStage: stage,
        lastSuccessfulStage: null,
        trace: failure,
      },
    },
    {
      ...base,
      caseId: "VA-A01",
      status: "blocked",
      blocker: {
        stage,
        reason: "missing_runner",
        unblockEvidence: trace("runner"),
      },
    },
    { ...base, caseId: "VA-A02", status: "not_run" },
  ];
  const plan = {
    version: VERSION,
    cases: cases.map(({ caseId }) => ({
      caseId,
      audioSource: "synthetic_tts",
      tools: [],
      geo: false,
      dispatch: "none",
      handoff: "none",
      minIndependentRaters: 2,
    })),
  };
  const planSha256 = manifestSha256(plan);
  const run = {
    version: VERSION,
    runIdHash,
    scope,
    planSha256,
    cases: cases.map((record) => ({
      caseId: record.caseId,
      caseSha256: manifestSha256(record),
    })),
  };
  const identity = {
    candidateSha,
    checkoutSha: candidateSha,
    workflowRunId: "42",
    workflowRunAttempt: "1",
  };
  const control = {
    ...identity,
    pins: { scopeSha256, planSha256 },
    runSha256: manifestSha256(run),
    retentionDays: 7,
    conclusion: "failure",
    cleanupConclusion: "success",
  };
  return {
    control,
    source: { ...identity, bundle: { run, plan, cases } },
    artifacts,
  };
}

test("a verified digest and privacy scan alone do not bind the upload policy", async () => {
  const { control, source, artifacts } = fixture();
  const verified = await verifyBundleArtifacts(
    source.bundle,
    control.pins,
    (uri) => artifacts.get(uri),
  );
  assert.equal(verified.runSha256, control.runSha256);
  const original = {
    workflowRunAttempt: "1",
    runSha256: verified.runSha256,
    retentionDays: 7,
  };
  for (const patch of [
    { workflowRunAttempt: "2" },
    { extra: "unapproved" },
    { retentionDays: 8 },
  ]) {
    assert.equal(
      scanObjectForDeniedPatterns({ ...original, ...patch }).ok,
      true,
    );
  }
  assert.equal(
    scanObjectForDeniedPatterns({ ...original, transcript: "private" }).ok,
    false,
  );
});
