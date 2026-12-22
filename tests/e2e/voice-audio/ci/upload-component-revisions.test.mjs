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

const offline = () => assert.fail("unexpected network activity");
const fetchGuard = mock.method(globalThis, "fetch", offline);
const socketGuard = mock.method(Socket.prototype, "connect", offline);
after(() => {
  mock.restoreAll();
  assert.equal(fetchGuard.mock.callCount(), 0);
  assert.equal(socketGuard.mock.callCount(), 0);
});

const candidateSha = "ab".repeat(20);
const otherSha = "b".repeat(40);
const thirdSha = "c".repeat(40);
const leadingZeroSha = "0".repeat(39) + "a";
const zeroSha = "0".repeat(40);
const componentFields = ["workerSha", "apiSha", "schemaSha"];
const revisionFields = ["candidateSha", "checkoutSha", ...componentFields];

const id = createCorrelationHasher(Buffer.alloc(32, 23));
const hash = (label) => id("fixture", label);

function fixture({
  sha = candidateSha,
  conclusion = "failure",
  workflowRunId = "42",
  workflowRunAttempt = "1",
} = {}) {
  const artifacts = new Map();
  function trace(name) {
    const bytes = Buffer.from(`${sha}:${name}`);
    const ref = artifactRef(digestBytes(bytes));
    artifacts.set(ref.uri, bytes);
    return ref;
  }
  const scope = {
    candidateSha: sha,
    candidateIdHash: hash(`candidate:${sha}`),
    apiImageDigest: `sha256:${hash(`api:${sha}`)}`,
    workerImageDigest: `sha256:${hash(`worker:${sha}`)}`,
    pbxPackageDigest: `sha256:${hash(`pbx:${sha}`)}`,
    pbxModuleManifest: trace("modules"),
    schemaVersion: "1",
    migrationSha256: hash(`migration:${sha}`),
    fixtureSha256,
    dataSha256: hash("data"),
    configSha256: hash("config"),
    corpusSha256: hash("corpus"),
    promptSha256: hash("prompt"),
    toolSchemaSha256: hash("tools"),
    environment: "isolated_hosted",
    runNamespaceHash: hash(`namespace:${sha}`),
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
  const runIdHash = hash(`run:${sha}`);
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
        correlation: { attemptIdHash: hash(`attempt:${sha}`) },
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
    candidateSha: sha,
    checkoutSha: sha,
    workerSha: sha,
    apiSha: sha,
    schemaSha: sha,
    workflowRunId,
    workflowRunAttempt,
  };
  const control = {
    ...identity,
    pins: { scopeSha256, planSha256 },
    runSha256: manifestSha256(run),
    retentionDays: 7,
    conclusion,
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

function patchSummaryJson(upload, mutate) {
  const summary = JSON.parse(upload.json);
  mutate(summary);
  return { ...upload, json: manifestBytes(summary).toString("utf8") };
}

test("same-candidate full revision identity passes and preserves all component SHAs", async () => {
  const seenUploads = [];
  for (const sha of [candidateSha, leadingZeroSha]) {
    for (const conclusion of ["failure", "success"]) {
      const { control, source, artifacts } = fixture({ sha, conclusion });
      const built = await buildUploadSummary(control, source, artifacts);
      assert.equal(built.summaryVerified, true);
      assert.equal(built.originalConclusion, conclusion);
      assert.equal(built.liveAuthorized, false);
      assert.equal(built.livePasses, 0);
      assert.ok(Object.isFrozen(built.upload));
      assert.equal(built.upload.name, `voice-audio-${sha}-42-1`);

      const summary = JSON.parse(built.upload.json);
      for (const field of revisionFields) {
        assert.equal(summary[field], sha);
      }
      assert.equal(summary.evidenceVersion, VERSION);
      assert.equal(summary.originalConclusion, conclusion);
      assert.equal(summary.liveAuthorized, false);
      assert.equal(summary.livePasses, 0);
      assert.equal(summary.denominator, 3);
      assert.deepEqual(summary.counts, {
        pass: 0,
        fail: 1,
        blocked: 1,
        not_run: 1,
      });

      const verified = await verifyUploadSummary(
        control,
        source,
        artifacts,
        structuredClone(built.upload),
      );
      assert.deepEqual(verified, built);
      assert.notEqual(verified.upload, built.upload);
      if (conclusion === "failure") seenUploads.push(built.upload);
    }
  }
  assert.notEqual(seenUploads[0].name, seenUploads[1].name);
  assert.notEqual(seenUploads[0].json, seenUploads[1].json);
});

test("removes legacy 4-field path and rejects missing, malformed or unknown component fields", async () => {
  const { control, source, artifacts } = fixture();
  const { upload } = await buildUploadSummary(control, source, artifacts);

  // Scope carries valid apiImageDigest, workerImageDigest, migrationSha256 and
  // schemaVersion, yet omitting component SHAs must still fail closed.
  const legacyControl = { ...control };
  const legacySource = { ...source };
  for (const field of componentFields) {
    delete legacyControl[field];
    delete legacySource[field];
  }
  denied(
    await buildUploadSummary(legacyControl, legacySource, artifacts),
    "invalid_control",
  );
  denied(
    await buildUploadSummary(legacyControl, source, artifacts),
    "invalid_control",
  );
  denied(
    await buildUploadSummary(control, legacySource, artifacts),
    "source_mismatch",
  );
  denied(
    await verifyUploadSummary(legacyControl, legacySource, artifacts, upload),
    "invalid_control",
  );
  denied(
    await verifyUploadSummary(control, legacySource, artifacts, upload),
    "source_mismatch",
  );

  // Nested componentRevisions wrapper is not accepted anywhere.
  const nested = {
    componentRevisions: {
      workerSha: candidateSha,
      apiSha: candidateSha,
      schemaSha: candidateSha,
    },
  };
  denied(
    await buildUploadSummary({ ...control, ...nested }, source, artifacts),
    "invalid_control",
  );
  denied(
    await buildUploadSummary(control, { ...source, ...nested }, artifacts),
    "source_mismatch",
  );
  denied(
    await verifyUploadSummary(
      control,
      source,
      artifacts,
      patchSummaryJson(upload, (doc) => Object.assign(doc, nested)),
    ),
    "upload_mismatch",
  );

  // Legacy proposed summary omitting all three component SHAs is rejected.
  const legacyProposed = patchSummaryJson(upload, (doc) => {
    for (const field of componentFields) delete doc[field];
  });
  denied(
    await verifyUploadSummary(control, source, artifacts, legacyProposed),
    "upload_mismatch",
  );

  const malformedValues = [
    undefined,
    null,
    "",
    " ",
    "A".repeat(40),
    "a".repeat(39),
    "a".repeat(41),
    "g".repeat(40),
    `sha256:${"a".repeat(64)}`,
    123,
    {},
  ];

  for (const field of componentFields) {
    const omittedControl = { ...control };
    delete omittedControl[field];
    denied(
      await buildUploadSummary(omittedControl, source, artifacts),
      "invalid_control",
    );
    denied(
      await verifyUploadSummary(omittedControl, source, artifacts, upload),
      "invalid_control",
    );

    const omittedSource = { ...source };
    delete omittedSource[field];
    denied(
      await buildUploadSummary(control, omittedSource, artifacts),
      "source_mismatch",
    );
    denied(
      await verifyUploadSummary(control, omittedSource, artifacts, upload),
      "source_mismatch",
    );

    const omittedProposed = patchSummaryJson(upload, (doc) => {
      delete doc[field];
    });
    denied(
      await verifyUploadSummary(control, source, artifacts, omittedProposed),
      "upload_mismatch",
    );

    for (const badValue of malformedValues) {
      denied(
        await buildUploadSummary(
          { ...control, [field]: badValue },
          source,
          artifacts,
        ),
        "invalid_control",
      );
      denied(
        await buildUploadSummary(
          control,
          { ...source, [field]: badValue },
          artifacts,
        ),
        "source_mismatch",
      );
      if (badValue !== undefined) {
        const badProposed = patchSummaryJson(upload, (doc) => {
          doc[field] = badValue;
        });
        denied(
          await verifyUploadSummary(control, source, artifacts, badProposed),
          "upload_mismatch",
        );
      }
    }
  }
});

test("rejects all-zero SHAs across candidate, checkout and each component field", async () => {
  const { control, source, artifacts } = fixture();
  const { upload } = await buildUploadSummary(control, source, artifacts);

  for (const field of revisionFields) {
    const patch = { [field]: zeroSha };
    denied(
      await buildUploadSummary({ ...control, ...patch }, source, artifacts),
      "source_mismatch",
    );
    denied(
      await buildUploadSummary(control, { ...source, ...patch }, artifacts),
      "source_mismatch",
    );
    denied(
      await buildUploadSummary(
        { ...control, ...patch },
        { ...source, ...patch },
        artifacts,
      ),
      "source_mismatch",
    );
    denied(
      await verifyUploadSummary(
        control,
        source,
        artifacts,
        patchSummaryJson(upload, (doc) => {
          doc[field] = zeroSha;
        }),
      ),
      "upload_mismatch",
    );
  }

  // Even an internally consistent zero-SHA bundle with recomputed scope/run
  // digests must be rejected.
  const zeroBundle = fixture({ sha: zeroSha });
  denied(
    await buildUploadSummary(
      zeroBundle.control,
      zeroBundle.source,
      zeroBundle.artifacts,
    ),
    "source_mismatch",
  );
  denied(
    await verifyUploadSummary(
      zeroBundle.control,
      zeroBundle.source,
      zeroBundle.artifacts,
      upload,
    ),
    "source_mismatch",
  );
});

test("rejects per-field revision drift, mixed multi-component drift and duplicate JSON keys", async () => {
  const { control, source, artifacts } = fixture();
  const { upload } = await buildUploadSummary(control, source, artifacts);

  for (const field of revisionFields) {
    const patch = { [field]: otherSha };
    denied(
      await buildUploadSummary({ ...control, ...patch }, source, artifacts),
      "source_mismatch",
    );
    denied(
      await verifyUploadSummary(
        { ...control, ...patch },
        source,
        artifacts,
        upload,
      ),
      "source_mismatch",
    );
    denied(
      await buildUploadSummary(control, { ...source, ...patch }, artifacts),
      "source_mismatch",
    );
    denied(
      await verifyUploadSummary(
        control,
        { ...source, ...patch },
        artifacts,
        upload,
      ),
      "source_mismatch",
    );
    denied(
      await buildUploadSummary(
        { ...control, ...patch },
        { ...source, ...patch },
        artifacts,
      ),
      "source_mismatch",
    );
    denied(
      await verifyUploadSummary(
        { ...control, ...patch },
        { ...source, ...patch },
        artifacts,
        upload,
      ),
      "source_mismatch",
    );
    denied(
      await verifyUploadSummary(
        control,
        source,
        artifacts,
        patchSummaryJson(upload, (doc) => {
          doc[field] = otherSha;
        }),
      ),
      "upload_mismatch",
    );
  }

  const mixedDrift = {
    workerSha: otherSha,
    apiSha: thirdSha,
    schemaSha: candidateSha,
  };
  denied(
    await buildUploadSummary(control, { ...source, ...mixedDrift }, artifacts),
    "source_mismatch",
  );
  denied(
    await buildUploadSummary(
      { ...control, ...mixedDrift },
      { ...source, ...mixedDrift },
      artifacts,
    ),
    "source_mismatch",
  );

  for (const field of componentFields) {
    const duplicate = {
      ...upload,
      json: `{"${field}":"${otherSha}",${upload.json.slice(1)}`,
    };
    denied(
      await verifyUploadSummary(control, source, artifacts, duplicate),
      "upload_mismatch",
    );
  }
});

test("rejects swapped cross-candidate summaries, artifact substitution and async mutations", async () => {
  const candidateA = fixture({ sha: candidateSha });
  const candidateB = fixture({ sha: otherSha });
  const builtA = await buildUploadSummary(
    candidateA.control,
    candidateA.source,
    candidateA.artifacts,
  );
  const builtB = await buildUploadSummary(
    candidateB.control,
    candidateB.source,
    candidateB.artifacts,
  );
  assert.equal(builtA.summaryVerified, true);
  assert.equal(builtB.summaryVerified, true);

  denied(
    await verifyUploadSummary(
      candidateA.control,
      candidateA.source,
      candidateA.artifacts,
      builtB.upload,
    ),
    "upload_mismatch",
  );
  denied(
    await verifyUploadSummary(
      candidateB.control,
      candidateB.source,
      candidateB.artifacts,
      builtA.upload,
    ),
    "upload_mismatch",
  );
  denied(
    await verifyUploadSummary(
      candidateA.control,
      candidateA.source,
      candidateA.artifacts,
      { ...builtA.upload, json: builtB.upload.json },
    ),
    "upload_mismatch",
  );

  // Artifact replacement, deletion or addition must still fail even when all
  // five SHAs match.
  const uri = candidateA.source.bundle.cases[1].blocker.unblockEvidence.uri;
  const replaced = new Map(candidateA.artifacts);
  replaced.set(uri, Buffer.from("tampered artifact"));
  const missing = new Map(candidateA.artifacts);
  missing.delete(uri);
  const extra = new Map(candidateA.artifacts);
  extra.set(
    "voice-evidence://controlled/sha256/" + "f".repeat(64),
    Buffer.from("extra"),
  );
  for (const bytes of [replaced, missing, extra]) {
    denied(
      await verifyUploadSummary(
        candidateA.control,
        candidateA.source,
        bytes,
        builtA.upload,
      ),
      "artifact_unverified",
    );
  }

  // Concurrent mutation during async verification cannot alter a verified build
  // or repair a bad proposal.
  const pendingBuild = buildUploadSummary(
    candidateA.control,
    candidateA.source,
    candidateA.artifacts,
  );
  candidateA.control.workerSha = thirdSha;
  candidateA.source.apiSha = thirdSha;
  assert.deepEqual(await pendingBuild, builtA);

  const fresh = fixture({ sha: candidateSha });
  const badProposed = patchSummaryJson(builtA.upload, (doc) => {
    doc.schemaSha = thirdSha;
  });
  const pendingVerify = verifyUploadSummary(
    fresh.control,
    fresh.source,
    fresh.artifacts,
    badProposed,
  );
  badProposed.json = builtA.upload.json;
  denied(await pendingVerify, "upload_mismatch");
});

test("preserves original conclusions, cleanup gate, retention cap, privacy scanner and zero live credit", async () => {
  const { control, source, artifacts } = fixture();

  for (const conclusion of ["failure", "cancelled", "timed_out", "skipped"]) {
    const locked = { ...control, conclusion };
    const built = await buildUploadSummary(locked, source, artifacts);
    assert.equal(built.summaryVerified, true);
    assert.equal(built.originalConclusion, conclusion);
    assert.equal(built.liveAuthorized, false);
    assert.equal(built.livePasses, 0);
    const summary = JSON.parse(built.upload.json);
    assert.equal(summary.originalConclusion, conclusion);
    assert.equal(summary.denominator, 3);
    assert.deepEqual(summary.counts, {
      pass: 0,
      fail: 1,
      blocked: 1,
      not_run: 1,
    });
    assert.equal(summary.liveAuthorized, false);
    assert.equal(summary.livePasses, 0);

    const missingWorker = { ...locked };
    delete missingWorker.workerSha;
    denied(
      await buildUploadSummary(missingWorker, source, artifacts),
      "invalid_control",
      conclusion,
    );
    denied(
      await buildUploadSummary(
        locked,
        { ...source, apiSha: otherSha },
        artifacts,
      ),
      "source_mismatch",
      conclusion,
    );
    denied(
      await buildUploadSummary(
        { ...locked, cleanupConclusion: "failure" },
        source,
        artifacts,
      ),
      "invalid_control",
      conclusion,
    );
  }

  denied(
    await buildUploadSummary(
      { ...control, retentionDays: 8 },
      source,
      artifacts,
    ),
    "invalid_control",
  );
  const deniedId = "886912345678";
  denied(
    await buildUploadSummary(
      { ...control, workflowRunId: deniedId },
      { ...source, workflowRunId: deniedId },
      artifacts,
    ),
    "privacy_denied",
  );
});
