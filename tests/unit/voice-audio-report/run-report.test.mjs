import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCaseMap } from "../../e2e/voice-audio/case-map/case-map.mjs";
import {
  artifactRef,
  DETERMINISTIC,
  digestBytes,
  fixtureSha256,
  manifestSha256,
  VERSION,
} from "../../e2e/voice-audio/evidence/format.mjs";
import {
  reconcileMilestoneEvidence,
  verifyAttemptArtifacts,
} from "./reconcile.mjs";

const hash = (key) => digestBytes(Buffer.from(key));
const candidate = "a".repeat(40);
const fixTaskId = "VOICE-E2E-SIP-UA-SPIKE-001";
const marker = "private-test-content";

// Only the controller, observations and private objects are synthetic.
function fixture() {
  const objects = new Map();
  function trace(key) {
    const bytes = Buffer.from(key);
    const ref = artifactRef(digestBytes(bytes));
    objects.set(ref.uri, bytes);
    return ref;
  }

  function attempt(number = 1, candidateSha = candidate, profile = "isolated") {
    const scope = {
      candidateSha,
      profile,
      candidateIdHash: hash(candidateSha),
      apiImageDigest: "sha256:" + hash("api"),
      workerImageDigest: "sha256:" + hash("worker"),
      pbxPackageDigest: "sha256:" + hash("pbx"),
      pbxModuleManifest: trace("modules"),
      schemaVersion: "1",
      migrationSha256: hash("migration"),
      fixtureSha256,
      dataSha256: hash("data"),
      configSha256: hash("config"),
      corpusSha256: hash("corpus"),
      promptSha256: hash("prompt"),
      toolSchemaSha256: hash("tool"),
      environment: "isolated_hosted",
      runNamespaceHash: hash("namespace"),
      evidenceClass: DETERMINISTIC,
      provider: "deterministic",
      model: marker,
      region: "fixture-region",
      protocol: "fixture-protocol",
      audioProfile: {
        codec: "PCMU",
        sampleRateHz: 8000,
        channels: 1,
        packetizationMs: 20,
      },
      costCeilingUsdMicros: 0,
    };
    const runIdHash = hash("run" + number);
    const scopeSha256 = manifestSha256(scope);
    const base = { version: VERSION, runIdHash, scopeSha256 };
    function failure(caseId, stage) {
      const key = number + caseId;
      const evidence = trace(marker + key);
      return {
        ...base,
        caseId,
        status: "fail",
        execution: {
          startedAt: "2026-12-14T00:00:00.000Z",
          endedAt: "2026-12-14T00:00:01.000Z",
          collectorIdHash: hash("collector"),
          hostedExecution: trace("execution"),
          correlation: {
            attemptIdHash: hash(key),
            callIdHash: hash(key + "call"),
            channelIdHash: hash(key + "channel"),
            workerSessionIdHash: hash(key + "worker"),
          },
          observed: {},
          checkpoints: [{ stage, atMs: 12, result: "fail", trace: evidence }],
        },
        failure: {
          firstFailedStage: stage,
          lastSuccessfulStage: null,
          trace: evidence,
        },
      };
    }
    const cases = [
      failure("VA-L03", "SIP_SIGNALING"),
      failure("VA-B01", "RTP_INGRESS"),
      failure("VA-B02", "WORKER_SESSION"),
      failure("VA-B03", "TOOL_EXECUTION"),
      {
        ...base,
        caseId: "VA-B04",
        status: "blocked",
        blocker: {
          stage: "PBX_MEDIA",
          reason: "missing_runner",
          unblockEvidence: trace("runner"),
        },
      },
      { ...base, caseId: "VA-C04", status: "not_run" },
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
        minIndependentRaters: 0,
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
    return {
      candidateSha,
      profile,
      attemptedAt: `2026-12-14T00:0${number}:00.000Z`,
      bundle: { run, plan, cases },
      pins: { scopeSha256, planSha256 },
      runSha256: manifestSha256(run),
      remediation: {
        "VA-L03": {
          layer: "harness",
          owner: fixTaskId,
          fixTaskId,
          caseSha256: run.cases[0].caseSha256,
          retestScope: ["VA-L03"],
        },
      },
    };
  }
  return { objects, attempt };
}

test("only the original in-process proof survives formal reconciliation", async () => {
  const { objects, attempt } = fixture();
  const input = attempt();
  const artifactVerification = await verifyAttemptArtifacts(
    input.bundle,
    input.pins,
    (uri) => objects.get(uri),
  );
  const verified = { ...input, artifactVerification };
  const map = loadCaseMap();
  const result = reconcileMilestoneEvidence(map, [verified]);
  assert.equal(
    result.cases.find((row) => row.caseId === "VA-L03").attempts[0]
      .artifactsVerified,
    true,
  );
  const copy = JSON.parse(JSON.stringify(verified));
  assert.deepEqual(
    reconcileMilestoneEvidence(map, [copy]).rejected.map((row) => row.code),
    ["invalid_artifact_verification"],
  );
});
