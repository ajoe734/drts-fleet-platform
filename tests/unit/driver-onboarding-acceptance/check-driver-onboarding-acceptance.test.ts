import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { execFileSync } from "child_process";
import {
  runDriverOnboardingAcceptanceGate,
  evaluateBundle,
  evaluateCases,
  validateProvenance,
  exactFields,
  isFullSha,
  isOpaqueId,
  isHttpsUrl,
  SCENARIOS,
} from "../../../operations/verification/check-driver-onboarding-acceptance.mjs";

const SCRIPT_PATH = path.resolve(
  __dirname,
  "../../../operations/verification/check-driver-onboarding-acceptance.mjs",
);

// No digits at all, so it can never accidentally match the PHONE_NUMBER
// sensitive-content pattern the way a realistic-looking numeric SHA could.
const CANDIDATE_SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);

function channel(overrides: Record<string, unknown> = {}) {
  return {
    attempted: true,
    masked_status: "masked",
    provider_status: "delivered",
    actual_receipt: true,
    ...overrides,
  };
}

function baseCase(overrides: Record<string, unknown> = {}) {
  return {
    case_id: `case-${Math.random().toString(36).slice(2)}`,
    invitation_ref: "inv-base",
    scenario: "android_sms_cold_start",
    test_type: "real",
    platform: "android",
    app_version_sha: CANDIDATE_SHA,
    cold_start: null,
    background_return: null,
    signing_relation_verified: true,
    channel_used: null,
    channels: {
      sms: channel({ actual_receipt: null }),
      email: channel({ actual_receipt: null }),
    },
    binding_outcome: {
      bound: false,
      one_time_enforced: true,
      replay_rejected: null,
      existing_session_preserved: null,
    },
    wrong_invitation_attempted: false,
    duplicate_receipt_observed: false,
    ...overrides,
  };
}

function androidSmsColdStart(invitationRef: string) {
  return baseCase({
    case_id: `android-${invitationRef}`,
    invitation_ref: invitationRef,
    scenario: "android_sms_cold_start",
    platform: "android",
    cold_start: true,
    channel_used: "sms",
    channels: {
      sms: channel({ actual_receipt: true }),
      email: channel({ actual_receipt: null }),
    },
    binding_outcome: {
      bound: true,
      one_time_enforced: true,
      replay_rejected: null,
      existing_session_preserved: null,
    },
  });
}

function iosEmailColdStart(invitationRef: string) {
  return baseCase({
    case_id: `ios-cold-${invitationRef}`,
    invitation_ref: invitationRef,
    scenario: "ios_email_cold_start",
    platform: "ios",
    cold_start: true,
    channel_used: "email",
    channels: {
      sms: channel({ actual_receipt: null }),
      email: channel({ actual_receipt: true }),
    },
    binding_outcome: {
      bound: true,
      one_time_enforced: true,
      replay_rejected: null,
      existing_session_preserved: null,
    },
  });
}

function iosEmailBackgroundReturn(invitationRef: string) {
  return baseCase({
    case_id: `ios-bg-${invitationRef}`,
    invitation_ref: invitationRef,
    scenario: "ios_email_background_return",
    platform: "ios",
    background_return: true,
    channel_used: "email",
    channels: {
      sms: channel({ actual_receipt: null }),
      email: channel({ actual_receipt: true }),
    },
    binding_outcome: {
      bound: true,
      one_time_enforced: true,
      replay_rejected: null,
      existing_session_preserved: null,
    },
  });
}

function replayRejection(invitationRef: string) {
  return baseCase({
    case_id: `replay-${invitationRef}`,
    invitation_ref: invitationRef,
    scenario: "replay_rejection",
    platform: "ios",
    channel_used: "email",
    channels: {
      sms: channel({ actual_receipt: null }),
      email: channel({ actual_receipt: true }),
    },
    binding_outcome: {
      bound: false,
      one_time_enforced: true,
      replay_rejected: true,
      existing_session_preserved: null,
    },
  });
}

function existingSessionNotReplaced(invitationRef: string) {
  return baseCase({
    case_id: `existing-${invitationRef}`,
    invitation_ref: invitationRef,
    scenario: "existing_session_not_replaced",
    platform: "android",
    binding_outcome: {
      bound: false,
      one_time_enforced: true,
      replay_rejected: null,
      existing_session_preserved: true,
    },
  });
}

function buildValidBundle(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: 1,
    candidate_sha: CANDIDATE_SHA,
    shared_dev_deploy: {
      run_url:
        "https://github.com/example-org/drts-fleet-platform/actions/runs/1001",
      sha: CANDIDATE_SHA,
    },
    operational_acceptance: {
      run_url:
        "https://github.com/example-org/drts-fleet-platform/actions/runs/1002",
      sha: CANDIDATE_SHA,
    },
    signing_artifacts: {
      android: { build_ref: "android-release-42", source_sha: CANDIDATE_SHA },
      ios: { build_ref: "ios-release-42", source_sha: CANDIDATE_SHA },
    },
    cases: [
      androidSmsColdStart("inv-001"),
      iosEmailColdStart("inv-002"),
      iosEmailBackgroundReturn("inv-003"),
      replayRejection("inv-001"),
      existingSessionNotReplaced("inv-004"),
    ],
    ...overrides,
  };
}

describe("DRV-ONB-012-DEV: structural helpers", () => {
  it("exactFields rejects extra and missing keys", () => {
    expect(exactFields({ a: 1, b: 2 }, ["a", "b"])).toBe(true);
    expect(exactFields({ a: 1, b: 2, c: 3 }, ["a", "b"])).toBe(false);
    expect(exactFields({ a: 1 }, ["a", "b"])).toBe(false);
    expect(exactFields(null, ["a"])).toBe(false);
    expect(exactFields([1, 2], ["0", "1"])).toBe(false);
  });

  it("isFullSha only accepts 40 hex characters", () => {
    expect(isFullSha(CANDIDATE_SHA)).toBe(true);
    expect(isFullSha("abc123")).toBe(false);
    expect(isFullSha(CANDIDATE_SHA.slice(0, 39))).toBe(false);
  });

  it("isOpaqueId rejects raw separators and whitespace", () => {
    expect(isOpaqueId("drvinv_abc123")).toBe(true);
    expect(isOpaqueId("has space")).toBe(false);
    expect(isOpaqueId("has/slash")).toBe(false);
    expect(isOpaqueId("")).toBe(false);
  });

  it("isHttpsUrl rejects non-https and embedded credentials", () => {
    expect(isHttpsUrl("https://github.com/org/repo/actions/runs/1")).toBe(true);
    expect(isHttpsUrl("http://github.com/org/repo/actions/runs/1")).toBe(false);
    expect(isHttpsUrl("https://user:pass@github.com/org/repo")).toBe(false);
  });
});

describe("DRV-ONB-012-DEV: validateProvenance", () => {
  it("requires the shared dev deploy, operational acceptance and both signing artifacts to share the candidate SHA", () => {
    const bundle = buildValidBundle();
    expect(validateProvenance(bundle)).toEqual([]);
  });

  it("flags a shared dev deploy SHA that diverges from the candidate SHA", () => {
    const bundle = buildValidBundle();
    (bundle.shared_dev_deploy as any).sha = OTHER_SHA;
    expect(validateProvenance(bundle)).toContain(
      "SHARED_DEV_DEPLOY_SHA_MISMATCH",
    );
  });

  it("flags an operational acceptance run whose SHA diverges from the candidate SHA", () => {
    const bundle = buildValidBundle();
    (bundle.operational_acceptance as any).sha = OTHER_SHA;
    expect(validateProvenance(bundle)).toContain(
      "OPERATIONAL_ACCEPTANCE_SHA_MISMATCH",
    );
  });

  it("flags a signing artifact whose source SHA diverges from the candidate SHA, per platform", () => {
    const bundle = buildValidBundle();
    (bundle.signing_artifacts as any).ios.source_sha = OTHER_SHA;
    expect(validateProvenance(bundle)).toContain(
      "SIGNING_ARTIFACT_SOURCE_SHA_MISMATCH:ios",
    );
  });

  it("flags a non-https run URL", () => {
    const bundle = buildValidBundle();
    (bundle.shared_dev_deploy as any).run_url = "http://insecure.example/run/1";
    expect(validateProvenance(bundle)).toContain(
      "SHARED_DEV_DEPLOY_RUN_URL_INVALID",
    );
  });
});

describe("DRV-ONB-012-DEV: evaluateBundle - full dual-channel correlation", () => {
  it("accepts a fully compliant evidence bundle covering all five required scenarios", () => {
    const result = evaluateBundle(buildValidBundle());
    expect(result.ok).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.report?.missing_scenarios).toEqual([]);
    for (const scenario of SCENARIOS) {
      expect(result.report?.scenario_coverage[scenario]).toBe(true);
    }
    expect(
      result.report?.cases.every((c: any) => c.status === "verified"),
    ).toBe(true);
  });

  it("rejects an unknown top-level field (no raw code/link/session field can be smuggled in)", () => {
    const bundle: any = buildValidBundle();
    bundle.raw_activation_link =
      "https://api.smarttransport.tw/driver-activate?t=x";
    const result = evaluateBundle(bundle);
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual(["BUNDLE_SHAPE_INVALID"]);
    expect(result.report).toBeNull();
  });

  it("rejects an empty case list", () => {
    const result = evaluateBundle(buildValidBundle({ cases: [] }));
    expect(result.ok).toBe(false);
    expect(result.failures).toContain("CASES_EMPTY");
  });

  it("reports a missing required scenario when no case covers it", () => {
    const bundle = buildValidBundle();
    bundle.cases = bundle.cases.filter(
      (c: any) => c.scenario !== "ios_email_background_return",
    );
    const result = evaluateBundle(bundle);
    expect(result.ok).toBe(false);
    expect(result.report?.missing_scenarios).toContain(
      "ios_email_background_return",
    );
    expect(result.report?.scenario_coverage.ios_email_background_return).toBe(
      false,
    );
  });

  it("rejects a candidate SHA that does not match the expected SHA", () => {
    const result = evaluateBundle(buildValidBundle(), {
      expectedSha: OTHER_SHA,
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toContain(
      "CANDIDATE_SHA_DOES_NOT_MATCH_EXPECTED_SHA",
    );
  });
});

describe("DRV-ONB-012-DEV: cases that must not be counted as complete", () => {
  it("excludes a drill (rehearsal) number and leaves its scenario uncovered", () => {
    const bundle = buildValidBundle();
    bundle.cases[0] = androidSmsColdStart("inv-001");
    (bundle.cases[0] as any).test_type = "drill";
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-001",
    );
    expect(caseReport?.status).toBe("excluded");
    expect(caseReport?.exclusions).toContain("DRILL_NUMBER_EXCLUDED");
    expect(result.report?.missing_scenarios).toContain(
      "android_sms_cold_start",
    );
    expect(result.ok).toBe(false);
  });

  it("excludes a cross-version case whose app_version_sha does not match the candidate SHA", () => {
    const bundle = buildValidBundle();
    (bundle.cases[1] as any).app_version_sha = OTHER_SHA;
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "ios-cold-inv-002",
    );
    expect(caseReport?.exclusions).toContain("CROSS_VERSION");
    expect(result.report?.missing_scenarios).toContain("ios_email_cold_start");
  });

  it("excludes a case missing its device platform", () => {
    const bundle = buildValidBundle();
    (bundle.cases[0] as any).platform = null;
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-001",
    );
    expect(caseReport?.exclusions).toContain("MISSING_PLATFORM");
    expect(result.report?.missing_scenarios).toContain(
      "android_sms_cold_start",
    );
  });

  it("excludes a never-received (untested) channel", () => {
    const bundle = buildValidBundle();
    (bundle.cases[0] as any).channels.sms.actual_receipt = null;
    (bundle.cases[0] as any).channels.sms.provider_status = "queued";
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-001",
    );
    expect(caseReport?.exclusions).toContain("UNTESTED");
    expect(result.report?.missing_scenarios).toContain(
      "android_sms_cold_start",
    );
  });

  it("excludes vendor acceptance without an attested actual receipt", () => {
    const bundle = buildValidBundle();
    (bundle.cases[0] as any).channels.sms.actual_receipt = null;
    (bundle.cases[0] as any).channels.sms.provider_status = "delivered";
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-001",
    );
    expect(caseReport?.exclusions).toContain("VENDOR_ACCEPTED_ONLY");
    expect(result.report?.missing_scenarios).toContain(
      "android_sms_cold_start",
    );
  });

  it("excludes a duplicate receipt observation", () => {
    const bundle = buildValidBundle();
    (bundle.cases[0] as any).duplicate_receipt_observed = true;
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-001",
    );
    expect(caseReport?.exclusions).toContain("DUPLICATE_RECEIPT");
    expect(result.report?.missing_scenarios).toContain(
      "android_sms_cold_start",
    );
  });

  it("excludes and flags contradictory a wrong-invitation attempt that still claims a bind", () => {
    const bundle = buildValidBundle();
    (bundle.cases[0] as any).wrong_invitation_attempted = true;
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-001",
    );
    expect(caseReport?.exclusions).toContain("WRONG_INVITATION");
    expect(caseReport?.contradictions).toContain("WRONG_INVITATION_BOUND");
    expect(caseReport?.status).toBe("contradictory");
    expect(result.ok).toBe(false);
  });
});

describe("DRV-ONB-012-DEV: internal contradictions", () => {
  it("flags a receipt claimed for a channel that was never attempted", () => {
    const bundle = buildValidBundle();
    (bundle.cases[0] as any).channels.email.attempted = false;
    (bundle.cases[0] as any).channels.email.actual_receipt = true;
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-001",
    );
    expect(caseReport?.contradictions).toContain(
      "RECEIPT_WITHOUT_ATTEMPT:email",
    );
    expect(caseReport?.status).toBe("contradictory");
  });

  it("flags a receipt claimed while the provider reported failure", () => {
    const bundle = buildValidBundle();
    (bundle.cases[0] as any).channels.sms.provider_status = "failed";
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-001",
    );
    expect(caseReport?.contradictions).toContain(
      "RECEIPT_WITH_FAILED_PROVIDER",
    );
  });

  it("flags a bind claimed without a verified signing relation", () => {
    const bundle = buildValidBundle();
    (bundle.cases[0] as any).signing_relation_verified = false;
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-001",
    );
    expect(caseReport?.contradictions).toContain(
      "BOUND_WITHOUT_SIGNING_RELATION",
    );
    expect(caseReport?.status).toBe("contradictory");
  });

  it("flags a single attempt claimed as both a rejected replay and a successful bind", () => {
    const bundle = buildValidBundle();
    (bundle.cases[3] as any).binding_outcome.bound = true; // the replay_rejection case
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.scenario === "replay_rejection",
    );
    expect(caseReport?.contradictions).toContain(
      "REPLAY_REJECTED_BUT_ALSO_BOUND",
    );
  });

  it("flags an existing session reported preserved while also reporting a new bind", () => {
    const bundle = buildValidBundle();
    const existingCase = bundle.cases.find(
      (c: any) => c.scenario === "existing_session_not_replaced",
    ) as any;
    existingCase.binding_outcome.bound = true;
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.scenario === "existing_session_not_replaced",
    );
    expect(caseReport?.contradictions).toContain("EXISTING_SESSION_REPLACED");
    expect(result.ok).toBe(false);
  });

  it("flags the same invitation+channel consumed as a first-use bind in two independent cases", () => {
    const bundle = buildValidBundle();
    const secondConsumption = androidSmsColdStart("inv-001");
    (secondConsumption as any).case_id = "android-inv-001-second-device";
    bundle.cases.push(secondConsumption as any);
    const result = evaluateBundle(bundle);
    const duplicated = result.report?.cases.filter((c: any) =>
      c.contradictions.includes("DUPLICATE_BINDING_CONSUMPTION"),
    );
    expect(duplicated?.length).toBe(2);
    expect(result.ok).toBe(false);
  });
});

describe("DRV-ONB-012-DEV: replay rejection must reference a real prior bind", () => {
  it("marks a replay-rejection case incomplete when no sibling case proves the original bind", () => {
    const bundle = buildValidBundle();
    const replayCase = bundle.cases.find(
      (c: any) => c.scenario === "replay_rejection",
    ) as any;
    replayCase.invitation_ref = "inv-with-no-original-bind";
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.scenario === "replay_rejection",
    );
    expect(caseReport?.missing).toContain(
      "MISSING_ORIGINAL_BINDING_FOR_REPLAY",
    );
    expect(caseReport?.status).toBe("incomplete");
    expect(result.report?.missing_scenarios).toContain("replay_rejection");
  });

  it("does not require the original bind to be the only other case sharing the invitation_ref", () => {
    // Sanity check against the happy path fixture: the replay case and the
    // android cold-start case intentionally share inv-001.
    const result = evaluateBundle(buildValidBundle());
    const caseReport = result.report?.cases.find(
      (c: any) => c.scenario === "replay_rejection",
    );
    expect(caseReport?.missing).not.toContain(
      "MISSING_ORIGINAL_BINDING_FOR_REPLAY",
    );
    expect(caseReport?.status).toBe("verified");
  });
});

describe("DRV-ONB-012-DEV: malformed case shapes", () => {
  it("rejects a case missing a required field", () => {
    const bundle = buildValidBundle();
    delete (bundle.cases[0] as any).signing_relation_verified;
    const { failures } = evaluateCases(bundle.cases as any, CANDIDATE_SHA);
    expect(failures).toContain("CASE_SHAPE_INVALID:0");
  });

  it("rejects a non-opaque invitation_ref containing a raw separator", () => {
    const bundle = buildValidBundle();
    (bundle.cases[0] as any).invitation_ref = "has a space";
    const { failures } = evaluateCases(bundle.cases as any, CANDIDATE_SHA);
    expect(failures).toContain("CASE_SHAPE_INVALID:0");
  });

  it("rejects a duplicate case_id", () => {
    const bundle = buildValidBundle();
    (bundle.cases[1] as any).case_id = (bundle.cases[0] as any).case_id;
    const { failures } = evaluateCases(bundle.cases as any, CANDIDATE_SHA);
    expect(failures).toContain(
      `DUPLICATE_CASE_ID:${(bundle.cases[0] as any).case_id}`,
    );
  });
});

describe("DRV-ONB-012-DEV: runDriverOnboardingAcceptanceGate - file loading and sensitive-content rejection", () => {
  const tempDir = path.join(os.tmpdir(), "drv-onb-012-dev-acceptance-tests");

  beforeEach(() => {
    fs.mkdirSync(tempDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function writeEvidence(value: unknown) {
    const evidencePath = path.join(
      tempDir,
      `evidence-${Date.now()}-${Math.random()}.json`,
    );
    fs.writeFileSync(
      evidencePath,
      typeof value === "string" ? value : JSON.stringify(value),
      "utf-8",
    );
    return evidencePath;
  }

  it("fails closed when the evidence file does not exist", () => {
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath: path.join(tempDir, "does-not-exist.json"),
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.ok).toBe(false);
    expect(result.failures[0]).toMatch(/^EVIDENCE_NOT_FOUND/);
    expect(result.report).toBeNull();
  });

  it("accepts a fully compliant bundle loaded from disk", () => {
    const evidencePath = writeEvidence(buildValidBundle());
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.ok).toBe(true);
    expect(result.failures).toEqual([]);
  });

  it("rejects a raw phone number without echoing it back", () => {
    const bundle = buildValidBundle();
    (bundle.cases[0] as any).invitation_ref = "0912345678";
    const evidencePath = writeEvidence(bundle);
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual([
      "SENSITIVE_CONTENT_REJECTED:PHONE_NUMBER",
    ]);
    expect(result.report).toBeNull();
    for (const failure of result.failures) {
      expect(failure).not.toContain("0912345678");
    }
  });

  it("rejects a raw email address", () => {
    const bundle = buildValidBundle();
    (bundle.signing_artifacts as any).android.build_ref =
      "driver.one@example.com";
    const evidencePath = writeEvidence(bundle);
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual([
      "SENSITIVE_CONTENT_REJECTED:EMAIL_ADDRESS",
    ]);
  });

  it("rejects an activation-link-shaped query string", () => {
    const bundle = buildValidBundle();
    (bundle.shared_dev_deploy as any).run_url =
      "https://api.smarttransport.tw/driver-activate?code=abcdef&device=1";
    const evidencePath = writeEvidence(bundle);
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual([
      "SENSITIVE_CONTENT_REJECTED:ACTIVATION_LINK",
    ]);
  });

  it("rejects a bare six-digit registration code even when JSON-structurally valid", () => {
    const bundle = buildValidBundle();
    (bundle.cases[0] as any).invitation_ref = "123456";
    const evidencePath = writeEvidence(bundle);
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual([
      "SENSITIVE_CONTENT_REJECTED:SIX_DIGIT_CODE",
    ]);
  });

  it("rejects a bare 43-character activation-token-shaped value", () => {
    const bundle = buildValidBundle();
    (bundle.cases[0] as any).case_id = "A".repeat(43);
    const evidencePath = writeEvidence(bundle);
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual([
      "SENSITIVE_CONTENT_REJECTED:ACTIVATION_TOKEN",
    ]);
  });

  it("fails closed on invalid JSON", () => {
    const evidencePath = writeEvidence("{ not valid json");
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toContain("EVIDENCE_INVALID_JSON");
  });

  it("fails closed on an empty evidence file", () => {
    const evidencePath = writeEvidence("");
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toContain("EVIDENCE_EMPTY");
  });
});

describe("DRV-ONB-012-DEV: CLI entry point", () => {
  const tempDir = path.join(
    os.tmpdir(),
    "drv-onb-012-dev-acceptance-cli-tests",
  );

  beforeEach(() => {
    fs.mkdirSync(tempDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function writeEvidence(value: unknown) {
    const evidencePath = path.join(
      tempDir,
      `evidence-${Date.now()}-${Math.random()}.json`,
    );
    fs.writeFileSync(evidencePath, JSON.stringify(value), "utf-8");
    return evidencePath;
  }

  it("exits 0 and prints PASS for a fully compliant bundle", () => {
    const evidencePath = writeEvidence(buildValidBundle());
    const output = execFileSync(
      process.execPath,
      [
        SCRIPT_PATH,
        "--evidence",
        evidencePath,
        "--expected-sha",
        CANDIDATE_SHA,
      ],
      { encoding: "utf-8" },
    );
    expect(output).toContain(
      "[PASS] Driver onboarding dual-channel acceptance gate passed.",
    );
  });

  it("exits non-zero and prints FAIL for a bundle missing a required scenario", () => {
    const bundle = buildValidBundle();
    bundle.cases = bundle.cases.filter(
      (c: any) => c.scenario !== "replay_rejection",
    );
    const evidencePath = writeEvidence(bundle);
    let threw = false;
    try {
      execFileSync(
        process.execPath,
        [
          SCRIPT_PATH,
          "--evidence",
          evidencePath,
          "--expected-sha",
          CANDIDATE_SHA,
        ],
        { encoding: "utf-8" },
      );
    } catch (err: any) {
      threw = true;
      expect(err.status).toBe(1);
      expect(err.stdout).toContain(
        "[FAIL] Driver onboarding dual-channel acceptance gate rejected this evidence bundle.",
      );
    }
    expect(threw).toBe(true);
  });

  it("prints usage and exits non-zero when --evidence is missing", () => {
    let threw = false;
    try {
      execFileSync(process.execPath, [SCRIPT_PATH], { encoding: "utf-8" });
    } catch (err: any) {
      threw = true;
      expect(err.status).toBe(1);
    }
    expect(threw).toBe(true);
  });
});
