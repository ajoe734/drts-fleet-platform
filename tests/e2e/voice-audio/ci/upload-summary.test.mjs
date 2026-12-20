import assert from "node:assert/strict";
import { test } from "node:test";
import { buildUploadSummary, verifyUploadSummary } from "./upload-summary.mjs";
import {
  LIVE,
  VERSION,
  artifactRef,
  digestBytes,
  fixtureSha256,
  manifestBytes,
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

function denied(result, reason, originalConclusion = "failure") {
  assert.deepEqual(result, {
    summaryVerified: false,
    reason,
    originalConclusion,
    liveAuthorized: false,
    livePasses: 0,
  });
}

test("a verified failure summary keeps the full denominator and only public fields", async () => {
  const { control, source, artifacts } = fixture();
  const result = await buildUploadSummary(control, source, artifacts);
  const { upload } = result;
  assert.equal(result.summaryVerified, true);
  assert.equal(result.originalConclusion, "failure");
  assert.ok(Object.isFrozen(upload));
  assert.deepEqual(upload, {
    name: `voice-audio-${candidateSha}-42-1`,
    retentionDays: 7,
    json: manifestBytes({
      evidenceVersion: VERSION,
      candidateSha,
      checkoutSha: candidateSha,
      workflowRunId: "42",
      workflowRunAttempt: "1",
      retentionDays: 7,
      originalConclusion: "failure",
      runSha256: control.runSha256,
      ...control.pins,
      evidenceClass: LIVE,
      verifiedArtifactCount: 4,
      denominator: 3,
      counts: { pass: 0, fail: 1, blocked: 1, not_run: 1 },
      liveAuthorized: false,
      livePasses: 0,
    }).toString("utf8"),
  });
  const checked = await verifyUploadSummary(
    control,
    source,
    artifacts,
    structuredClone(upload),
  );
  assert.deepEqual(checked, result);
  assert.notEqual(checked.upload, upload);
});

test("recheck rejects replay, extended fields, changed counts, duplicate keys and self-reported success", async () => {
  const { control, source, artifacts } = fixture();
  const { upload } = await buildUploadSummary(control, source, artifacts);
  const summary = JSON.parse(upload.json);
  for (const patch of [
    { workflowRunAttempt: "2" },
    { workflowRunId: "43" },
    { candidateSha: "a".repeat(40) },
    { checkoutSha: "a".repeat(40) },
    { retentionDays: 8 },
    { extra: "unapproved" },
    { transcript: "private" },
    { uri: "https://example.invalid/private" },
    { originalConclusion: "success" },
    { verifiedArtifactCount: 10 },
    { livePasses: 1 },
    { counts: { ...summary.counts, pass: 1 } },
    { counts: { ...summary.counts, raw_audio: "private" } },
  ]) {
    const json = manifestBytes({ ...summary, ...patch }).toString();
    denied(
      await verifyUploadSummary(control, source, artifacts, {
        ...upload,
        json,
      }),
      "upload_mismatch",
    );
  }
  for (const proposed of [
    undefined,
    { ...upload, name: upload.name + "-2" },
    { ...upload, retentionDays: 1 },
    { ...upload, extra: true },
    { ...upload, raw_exception: "private" },
    { ...upload, json: upload.json.replace("{", '{"livePasses":1,') },
  ]) {
    denied(
      await verifyUploadSummary(control, source, artifacts, proposed),
      "upload_mismatch",
    );
  }
});

test("retention is a controller integer in [1, 7]", async () => {
  const { control, source, artifacts } = fixture();
  for (const retentionDays of [1, 2, 3, 4, 5, 6, 7]) {
    const { upload } = await buildUploadSummary(
      { ...control, retentionDays },
      source,
      artifacts,
    );
    assert.equal(upload.retentionDays, retentionDays);
    assert.equal(JSON.parse(upload.json).retentionDays, retentionDays);
  }
  for (const retentionDays of [
    0,
    -1,
    8,
    1.5,
    7.1,
    "7",
    null,
    true,
    NaN,
    Infinity,
  ]) {
    const result = await buildUploadSummary(
      { ...control, retentionDays },
      source,
      artifacts,
    );
    assert.equal(result.summaryVerified, false);
    assert.equal(result.reason, "invalid_control");
    assert.ok(!Object.hasOwn(result, "upload"));
  }
  delete control.retentionDays;
  denied(
    await buildUploadSummary(control, source, artifacts),
    "invalid_control",
  );
});

test("both identities, actual checkout and bundle scope must match independent pins", async () => {
  const { control, source, artifacts } = fixture();
  const other = "c".repeat(40);
  for (const patch of [
    { candidateSha: other },
    { checkoutSha: other },
    { workflowRunId: "43" },
    { workflowRunAttempt: "2" },
    { workflowRunId: "042" },
    { workflowRunAttempt: "0" },
    { workflowRunAttempt: 1 },
    { workflowRunId: "42/1" },
    { workflowRunAttempt: "1\n" },
    { candidateSha: candidateSha.slice(1) },
  ]) {
    denied(
      await buildUploadSummary(control, { ...source, ...patch }, artifacts),
      "source_mismatch",
    );
    const result = await buildUploadSummary(
      { ...control, ...patch },
      source,
      artifacts,
    );
    assert.equal(result.summaryVerified, false);
    assert.ok(!Object.hasOwn(result, "upload"));
  }
  for (const sha of [other, "0".repeat(40)]) {
    const patch = { candidateSha: sha, checkoutSha: sha };
    denied(
      await buildUploadSummary(
        { ...control, ...patch },
        { ...source, ...patch },
        artifacts,
      ),
      "source_mismatch",
    );
  }
  for (const key of ["scopeSha256", "planSha256"]) {
    const pins = { ...control.pins, [key]: hash("other") };
    denied(
      await buildUploadSummary({ ...control, pins }, source, artifacts),
      "artifact_unverified",
    );
  }
  denied(
    await buildUploadSummary(
      { ...control, runSha256: hash("another run") },
      source,
      artifacts,
    ),
    "artifact_unverified",
  );
});
