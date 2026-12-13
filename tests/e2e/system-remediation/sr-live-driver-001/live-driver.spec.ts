import { expect, test } from "@playwright/test";
import {
  ORIGINAL_TASK_ID,
  formatEvaluationFailureSummary,
  loadAndEvaluateLiveDriverEvidenceFromEnv,
} from "./evidence";

test.describe(`${ORIGINAL_TASK_ID} physical-device lifecycle evidence gate`, () => {
  test("requires an explicit redacted live evidence bundle and fails closed when missing or invalid", () => {
    const evaluation = loadAndEvaluateLiveDriverEvidenceFromEnv(process.env);
    const summary = formatEvaluationFailureSummary(evaluation);

    expect(evaluation.canAutoRecordAcceptance, summary).toBe(false);
    expect(evaluation.structuralValid, summary).toBe(true);
    expect(evaluation.sensitiveLeaks, summary).toEqual([]);
    expect(evaluation.errors, summary).toEqual([]);
    expect(
      evaluation.unverifiedItems.filter((item) => item.blocksLiveAcceptance),
      summary,
    ).toEqual([]);
    expect(evaluation.liveAcceptanceEligible, summary).toBe(true);
    expect(evaluation.passed, summary).toBe(true);
  });

  test("verifies authorized_android_ios_devices gate across both physical Android and iOS devices", () => {
    const evaluation = loadAndEvaluateLiveDriverEvidenceFromEnv(process.env);
    const summary = formatEvaluationFailureSummary(evaluation);

    expect(evaluation.gates.authorized_android_ios_devices, summary).toBe(
      "pass",
    );
    expect(
      evaluation.errors.filter(
        (err) => err.gate === "authorized_android_ios_devices",
      ),
      summary,
    ).toEqual([]);
  });

  test("verifies native_build_candidate gate from redacted EAS/signed artifact readback", () => {
    const evaluation = loadAndEvaluateLiveDriverEvidenceFromEnv(process.env);
    const summary = formatEvaluationFailureSummary(evaluation);

    expect(evaluation.gates.native_build_candidate, summary).toBe("pass");
    expect(
      evaluation.errors.filter((err) => err.gate === "native_build_candidate"),
      summary,
    ).toEqual([]);
  });

  test("verifies background_offline_sos_evidence gate across all Android and iOS lifecycle scenarios", () => {
    const evaluation = loadAndEvaluateLiveDriverEvidenceFromEnv(process.env);
    const summary = formatEvaluationFailureSummary(evaluation);

    expect(evaluation.gates.background_offline_sos_evidence, summary).toBe(
      "pass",
    );
    expect(
      evaluation.errors.filter(
        (err) => err.gate === "background_offline_sos_evidence",
      ),
      summary,
    ).toEqual([]);
  });

  test("verifies live_candidate_sha gate, SHA separation, and zero sensitive leaks or blocking unverified gaps", () => {
    const evaluation = loadAndEvaluateLiveDriverEvidenceFromEnv(process.env);
    const summary = formatEvaluationFailureSummary(evaluation);

    expect(evaluation.gates.live_candidate_sha, summary).toBe("pass");
    expect(evaluation.versions.artifactSourceSha, summary).toMatch(
      /^[0-9a-f]{40}$/,
    );
    expect(evaluation.versions.checkerSha, summary).toMatch(/^[0-9a-f]{40}$/);
    expect(evaluation.versions.observedRuntimeSha, summary).toMatch(
      /^[0-9a-f]{40}$/,
    );
    expect(evaluation.versions.liveCandidateSha, summary).toBe(
      evaluation.versions.observedRuntimeSha,
    );
    expect(evaluation.versions.observedBackendVersion, summary).toBeTruthy();
    expect(
      evaluation.unverifiedItems.filter((item) => item.blocksLiveAcceptance),
      summary,
    ).toEqual([]);
    expect(evaluation.sensitiveLeaks, summary).toEqual([]);
  });
});
