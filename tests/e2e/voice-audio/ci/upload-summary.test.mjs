import assert from "node:assert/strict";
import { Socket } from "node:net";
import { after, mock, test } from "node:test";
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

const offline = () => assert.fail("unexpected network activity");
const fetchGuard = mock.method(globalThis, "fetch", offline);
const socketGuard = mock.method(Socket.prototype, "connect", offline);
after(() => {
  mock.restoreAll();
  assert.equal(fetchGuard.mock.callCount(), 0);
  assert.equal(socketGuard.mock.callCount(), 0);
});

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
    workerSha: candidateSha,
    apiSha: candidateSha,
    schemaSha: candidateSha,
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
      workerSha: candidateSha,
      apiSha: candidateSha,
      schemaSha: candidateSha,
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
    { workerSha: "a".repeat(40) },
    { apiSha: "a".repeat(40) },
    { schemaSha: "a".repeat(40) },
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
    denied(result, "invalid_control");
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
    { workerSha: other },
    { apiSha: other },
    { schemaSha: other },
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
    const patch = {
      candidateSha: sha,
      checkoutSha: sha,
      workerSha: sha,
      apiSha: sha,
      schemaSha: sha,
    };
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

test("a new run or attempt has its own name and cannot reuse the old summary", async () => {
  const { control, source, artifacts } = fixture();
  const { upload } = await buildUploadSummary(control, source, artifacts);
  for (const patch of [{ workflowRunId: "43" }, { workflowRunAttempt: "2" }]) {
    const inputs = [
      { ...control, ...patch },
      { ...source, ...patch },
      artifacts,
    ];
    const current = await buildUploadSummary(...inputs);
    assert.notEqual(current.upload.name, upload.name);
    denied(await verifyUploadSummary(...inputs, upload), "upload_mismatch");
  }
});

test("recheck resolves all bytes again and never trusts an attestation or URI", async () => {
  const { control, source, artifacts } = fixture();
  const { upload } = await buildUploadSummary(control, source, artifacts);
  const artifactVerification = await verifyBundleArtifacts(
    source.bundle,
    control.pins,
    (uri) => artifacts.get(uri),
  );
  for (const claim of [
    { artifactVerification },
    { artifactsVerified: true },
    { livePasses: 1 },
    { raw_audio: "private" },
  ]) {
    denied(
      await buildUploadSummary(control, { ...source, ...claim }, artifacts),
      "source_mismatch",
    );
    denied(
      await buildUploadSummary(
        control,
        { ...source, bundle: { ...source.bundle, ...claim } },
        artifacts,
      ),
      "source_mismatch",
    );
    denied(
      await buildUploadSummary({ ...control, ...claim }, source, artifacts),
      "invalid_control",
    );
  }
  const uri = source.bundle.cases[1].blocker.unblockEvidence.uri;
  const replaced = new Map(artifacts);
  replaced.set(uri, Buffer.from("private replacement"));
  const missing = new Map(artifacts);
  missing.delete(uri);
  const extra = new Map(artifacts);
  extra.set("https://example.invalid/private", Buffer.from("extra"));
  for (const bytes of [
    missing,
    replaced,
    extra,
    undefined,
    artifactVerification,
  ]) {
    denied(
      await verifyUploadSummary(control, source, bytes, upload),
      "artifact_unverified",
    );
  }
  source.bundle.run.scope.pbxModuleManifest.uri =
    "https://example.invalid/private";
  denied(
    await buildUploadSummary(control, source, artifacts),
    "artifact_unverified",
  );
});

test("a different internally consistent bundle under the same scope and plan cannot replace the pinned run", async () => {
  const { control, source, artifacts } = fixture();
  const { run, cases } = source.bundle;
  cases[0].execution.correlation.attemptIdHash = hash("different attempt");
  run.cases[0].caseSha256 = manifestSha256(cases[0]);
  const other = await verifyBundleArtifacts(
    source.bundle,
    control.pins,
    (uri) => artifacts.get(uri),
  );
  assert.notEqual(other.runSha256, control.runSha256);
  denied(
    await buildUploadSummary(control, source, artifacts),
    "artifact_unverified",
  );
});

test("the real scanner blocks denied patterns even inside allowed numeric IDs", async () => {
  const { control, source, artifacts } = fixture();
  const workflowRunId = "886912345678";
  denied(
    await buildUploadSummary(
      { ...control, workflowRunId },
      { ...source, workflowRunId },
      artifacts,
    ),
    "privacy_denied",
  );
});

test("cleanup must succeed and never supersedes a failure, cancellation, timeout or skip", async () => {
  const { control, source, artifacts } = fixture();
  for (const conclusion of ["failure", "cancelled", "timed_out", "skipped"]) {
    const locked = { ...control, conclusion };
    const result = await buildUploadSummary(locked, source, artifacts);
    assert.equal(result.originalConclusion, conclusion);
    assert.equal(result.livePasses, 0);
    const summary = JSON.parse(result.upload.json);
    assert.equal(summary.originalConclusion, conclusion);
    assert.equal(summary.livePasses, 0);
    for (const cleanupConclusion of [
      "failure",
      "skipped",
      "timed_out",
      undefined,
    ]) {
      denied(
        await buildUploadSummary(
          { ...locked, cleanupConclusion },
          source,
          artifacts,
        ),
        "invalid_control",
        conclusion,
      );
    }
    const missing = source.bundle.cases.pop();
    denied(
      await buildUploadSummary(locked, source, artifacts),
      "artifact_unverified",
      conclusion,
    );
    source.bundle.cases.push(missing);
  }
});

test("an exception, unknown conclusion or missing input never escapes into output", async () => {
  const { control, source, artifacts } = fixture();
  const message = "private detail https://example.invalid/";
  const bad = {
    get bundle() {
      throw new Error(message);
    },
  };
  denied(await buildUploadSummary(control, bad, artifacts), "source_mismatch");
  denied(
    await buildUploadSummary(
      { ...control, conclusion: message },
      source,
      artifacts,
    ),
    "invalid_control",
    null,
  );
  denied(await buildUploadSummary(), "invalid_control", null);
  denied(
    await verifyUploadSummary(control, source, artifacts, bad),
    "upload_mismatch",
  );
});

test("source and controller changes while resolving objects cannot rewrite the verified summary", async () => {
  const { control, source, artifacts } = fixture();
  const expected = await buildUploadSummary(control, source, artifacts);
  const pending = buildUploadSummary(control, source, artifacts);
  source.bundle.run.scope.candidateSha = "c".repeat(40);
  control.workerSha = source.apiSha = "c".repeat(40);
  control.workflowRunAttempt = source.workflowRunAttempt = "2";
  control.retentionDays = 8;
  control.conclusion = "success";
  assert.deepEqual(await pending, expected);
});

test("a bad proposal cannot be repaired in place during verification", async () => {
  const { control, source, artifacts } = fixture();
  const { upload } = await buildUploadSummary(control, source, artifacts);
  const proposed = { ...upload, retentionDays: 8 };
  const pending = verifyUploadSummary(control, source, artifacts, proposed);
  proposed.retentionDays = 7;
  denied(await pending, "upload_mismatch");
});
