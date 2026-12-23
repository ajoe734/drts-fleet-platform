import assert from "node:assert/strict";
import { test } from "node:test";
import { artifactRef } from "../../e2e/voice-audio/evidence/format.mjs";
import { projectFailureTrace } from "./failure-trace.mjs";

test("the projection copies only stages and digests even if trace metadata expands", () => {
  const success = {
    stage: "SIP_SIGNALING",
    result: "pass",
    trace: { ...artifactRef("a".repeat(64)), callId: "private-id" },
  };
  const failed = {
    stage: "RTP_INGRESS",
    result: "fail",
    trace: { ...artifactRef("b".repeat(64)), transcript: "private-audio" },
  };
  const projected = projectFailureTrace({
    execution: { checkpoints: [success, failed] },
    failure: {
      firstFailedStage: failed.stage,
      lastSuccessfulStage: success.stage,
      trace: failed.trace,
      artifactsVerified: true,
    },
  });
  success.trace.sha256 = "c".repeat(64);
  failed.trace.sha256 = "d".repeat(64);
  assert.deepEqual(projected, {
    firstFailedStage: "RTP_INGRESS",
    lastSuccessfulStage: "SIP_SIGNALING",
    firstFailedTraceSha256: "b".repeat(64),
    lastSuccessfulTraceSha256: "a".repeat(64),
  });
});

test("recovery after an immediate failure cannot supply a previous success", () => {
  const stage = "WORKER_SESSION";
  const trace = artifactRef("a".repeat(64));
  const projected = projectFailureTrace({
    execution: {
      checkpoints: [
        { stage, result: "fail", trace },
        { stage, result: "pass", trace: artifactRef("b".repeat(64)) },
      ],
    },
    failure: { firstFailedStage: stage, lastSuccessfulStage: null, trace },
  });
  assert.deepEqual(projected, {
    firstFailedStage: stage,
    lastSuccessfulStage: null,
    firstFailedTraceSha256: trace.sha256,
    lastSuccessfulTraceSha256: null,
  });
});
