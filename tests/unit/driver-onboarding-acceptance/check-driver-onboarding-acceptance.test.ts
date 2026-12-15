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
  isCaseIdentifier,
  isHttpsUrl,
  isGithubActionsRunUrl,
  isStrictFormatValue,
  resolveExpectedSha,
  resolveExpectedGithubRepo,
  SCENARIOS,
} from "../../../operations/verification/check-driver-onboarding-acceptance.mjs";

const SCRIPT_PATH = path.resolve(
  __dirname,
  "../../../operations/verification/check-driver-onboarding-acceptance.mjs",
);
const REPO_ROOT = path.resolve(__dirname, "../../..");

// No digits at all, so it can never accidentally match the PHONE_NUMBER or
// SIX_DIGIT_CODE sensitive-content patterns the way a realistic-looking
// numeric SHA could.
const CANDIDATE_SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);

// The real repository this checkout's own `git remote get-url origin`
// resolves to - computed once, the same way the gate itself resolves its
// offline-verifiable expected repo (DRV-ONB-012-DEV finding #5), so bundle
// fixtures stay correct regardless of which fork/clone the suite runs from.
// Falls back to a fixed placeholder only if this checkout has no resolvable
// origin remote at all.
const REAL_REPO =
  resolveExpectedGithubRepo(undefined, REPO_ROOT) ??
  "example-org/drts-fleet-platform";

// De-identified correlation indices (DRV-ONB-012-DEV finding #1): tying a
// channel receipt or a completed bind to the specific invitation_ref it
// belongs to, so swapping invitation_ref (or copying one invitation's
// receipt/bind into another's case) becomes internally detectable without
// ever needing the real recipient/session data behind either.
function receiptRef(invitationRef: string, channelName: string) {
  return `${invitationRef}__${channelName}__receipt`;
}
function bindingRef(invitationRef: string) {
  return `${invitationRef}__bind__token`;
}

function channel(
  invitationRef: string,
  channelName: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    attempted: true,
    masked_status: "masked",
    provider_status: "delivered",
    actual_receipt: true,
    receipt_ref: receiptRef(invitationRef, channelName),
    ...overrides,
  };
}

function baseCase(overrides: Record<string, unknown> = {}) {
  const invitationRef = (overrides.invitation_ref as string) ?? "inv-base";
  return {
    case_id: `case-${Math.random().toString(36).slice(2)}`,
    invitation_ref: invitationRef,
    scenario: "android_sms_cold_start",
    test_type: "real",
    platform: "android",
    app_version_sha: CANDIDATE_SHA,
    expected_build_ref: "android-release-42",
    cold_start: null,
    background_return: null,
    signing_relation_verified: true,
    channel_used: null,
    channels: {
      sms: channel(invitationRef, "sms", { actual_receipt: null }),
      email: channel(invitationRef, "email", { actual_receipt: null }),
    },
    binding_outcome: {
      bound: false,
      one_time_enforced: true,
      replay_rejected: null,
      existing_session_preserved: null,
      binding_ref: null,
      replay_of_binding_ref: null,
    },
    wrong_invitation_attempted: false,
    duplicate_receipt_observed: false,
    ...overrides,
  };
}

// Every scenario case below carries fully attested receipt on *both*
// channels: the dual-channel UAT contract dispatches SMS and Email for the
// same controlled invitation on first approval, and operations must prove
// both sides received it independently of which channel ultimately bound
// the device (docs/04-uat/driver-onboarding-dual-channel-acceptance.md's
// "首次核可" row).

function androidSmsColdStart(invitationRef: string) {
  return baseCase({
    case_id: `android-${invitationRef}`,
    invitation_ref: invitationRef,
    scenario: "android_sms_cold_start",
    platform: "android",
    expected_build_ref: "android-release-42",
    cold_start: true,
    channel_used: "sms",
    channels: {
      sms: channel(invitationRef, "sms"),
      email: channel(invitationRef, "email"),
    },
    binding_outcome: {
      bound: true,
      one_time_enforced: true,
      replay_rejected: null,
      existing_session_preserved: null,
      binding_ref: bindingRef(invitationRef),
      replay_of_binding_ref: null,
    },
  });
}

function iosEmailColdStart(invitationRef: string) {
  return baseCase({
    case_id: `ios-cold-${invitationRef}`,
    invitation_ref: invitationRef,
    scenario: "ios_email_cold_start",
    platform: "ios",
    expected_build_ref: "ios-release-42",
    cold_start: true,
    channel_used: "email",
    channels: {
      sms: channel(invitationRef, "sms"),
      email: channel(invitationRef, "email"),
    },
    binding_outcome: {
      bound: true,
      one_time_enforced: true,
      replay_rejected: null,
      existing_session_preserved: null,
      binding_ref: bindingRef(invitationRef),
      replay_of_binding_ref: null,
    },
  });
}

function iosEmailBackgroundReturn(invitationRef: string) {
  return baseCase({
    case_id: `ios-bg-${invitationRef}`,
    invitation_ref: invitationRef,
    scenario: "ios_email_background_return",
    platform: "ios",
    expected_build_ref: "ios-release-42",
    background_return: true,
    channel_used: "email",
    channels: {
      sms: channel(invitationRef, "sms"),
      email: channel(invitationRef, "email"),
    },
    binding_outcome: {
      bound: true,
      one_time_enforced: true,
      replay_rejected: null,
      existing_session_preserved: null,
      binding_ref: bindingRef(invitationRef),
      replay_of_binding_ref: null,
    },
  });
}

function replayRejection(
  invitationRef: string,
  overrides: Record<string, unknown> = {},
) {
  return baseCase({
    case_id: `replay-${invitationRef}`,
    invitation_ref: invitationRef,
    scenario: "replay_rejection",
    platform: "ios",
    expected_build_ref: "ios-release-42",
    channel_used: "email",
    channels: {
      sms: channel(invitationRef, "sms"),
      email: channel(invitationRef, "email"),
    },
    binding_outcome: {
      bound: false,
      one_time_enforced: true,
      replay_rejected: true,
      existing_session_preserved: null,
      binding_ref: null,
      // The dual-channel UAT contract's inv-001 fixture is first bound by
      // androidSmsColdStart; this replay legitimately references *that*
      // bind's own evidence.
      replay_of_binding_ref: bindingRef(invitationRef),
    },
    ...overrides,
  });
}

function existingSessionNotReplaced(
  invitationRef: string,
  overrides: Record<string, unknown> = {},
) {
  return baseCase({
    case_id: `existing-${invitationRef}`,
    invitation_ref: invitationRef,
    scenario: "existing_session_not_replaced",
    platform: "android",
    expected_build_ref: "android-release-42",
    channel_used: "sms",
    channels: {
      sms: channel(invitationRef, "sms"),
      email: channel(invitationRef, "email"),
    },
    binding_outcome: {
      bound: false,
      one_time_enforced: true,
      replay_rejected: null,
      existing_session_preserved: true,
      binding_ref: null,
      replay_of_binding_ref: null,
    },
    ...overrides,
  });
}

function buildValidBundle(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: 1,
    candidate_sha: CANDIDATE_SHA,
    shared_dev_deploy: {
      run_url: `https://github.com/${REAL_REPO}/actions/runs/1001`,
      sha: CANDIDATE_SHA,
    },
    operational_acceptance: {
      run_url: `https://github.com/${REAL_REPO}/actions/runs/1002`,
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
      // docs/04-uat/driver-onboarding-dual-channel-acceptance.md requires
      // *both* cross-channel replay directions to be demonstrated: Android
      // SMS first-bind replayed via Email ("簡訊點擊" row - the replay
      // case above) AND iOS Email first-bind replayed via SMS ("Email點擊"
      // row - this one, replaying iosEmailColdStart("inv-002")'s own
      // bind). Appended last so existing cases[0..4] index references in
      // other tests are unaffected.
      replayRejection("inv-002", {
        case_id: "replay-inv-002-email-to-sms",
        channel_used: "sms",
      }),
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

  it("isGithubActionsRunUrl requires an actual GitHub Actions run path", () => {
    expect(
      isGithubActionsRunUrl(
        "https://github.com/example-org/drts-fleet-platform/actions/runs/1001",
      ),
    ).toBe(true);
    // deploy-dev.yml's deploy and operational-candidate-acceptance jobs
    // legitimately live under the same run; a job-specific sub-path must
    // still be accepted.
    expect(
      isGithubActionsRunUrl(
        "https://github.com/example-org/drts-fleet-platform/actions/runs/1001/job/222",
      ),
    ).toBe(true);
    expect(isGithubActionsRunUrl("https://example.invalid/")).toBe(false);
    expect(
      isGithubActionsRunUrl(
        "http://github.com/example-org/drts-fleet-platform/actions/runs/1001",
      ),
    ).toBe(false);
  });

  it("isStrictFormatValue recognizes only a full SHA or a real GitHub Actions run URL", () => {
    expect(isStrictFormatValue(CANDIDATE_SHA)).toBe(true);
    expect(
      isStrictFormatValue(
        "https://github.com/example-org/drts-fleet-platform/actions/runs/1001",
      ),
    ).toBe(true);
    expect(isStrictFormatValue("case-001")).toBe(false);
    expect(isStrictFormatValue("0912345678")).toBe(false);
  });

  it("resolveExpectedSha returns null when git cannot resolve HEAD in the given root", () => {
    const nonGitDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "drv-onb-012-dev-no-git-"),
    );
    try {
      expect(resolveExpectedSha(undefined, nonGitDir)).toBeNull();
      expect(resolveExpectedSha(CANDIDATE_SHA, nonGitDir)).toBe(CANDIDATE_SHA);
    } finally {
      fs.rmSync(nonGitDir, { recursive: true, force: true });
    }
  });
});

describe("DRV-ONB-012-DEV: validateProvenance", () => {
  it("requires the shared dev deploy, operational acceptance and both signing artifacts to share the candidate SHA", () => {
    const bundle = buildValidBundle();
    expect(validateProvenance(bundle, { expectedRepo: REAL_REPO })).toEqual([]);
  });

  it("accepts the shared dev deploy and operational acceptance run referencing the same run, different jobs", () => {
    const bundle = buildValidBundle();
    (bundle.shared_dev_deploy as any).run_url =
      "https://github.com/example-org/drts-fleet-platform/actions/runs/9001/job/1";
    (bundle.operational_acceptance as any).run_url =
      "https://github.com/example-org/drts-fleet-platform/actions/runs/9001/job/2";
    expect(
      validateProvenance(bundle, {
        expectedRepo: "example-org/drts-fleet-platform",
      }),
    ).toEqual([]);
  });

  // DRV-ONB-012-DEV finding #1 (Codex re-review, 2026-12-15): an
  // unresolvable expected repository must never fall back to a
  // mutual-match-only check - both run URLs can be consistently
  // substituted with the same unrelated repository and still "agree" with
  // each other, which a purely relative check cannot tell apart from the
  // real repository.
  it("fails closed with EXPECTED_REPO_UNRESOLVABLE when no expected repository can be established at all, even though both run URLs agree with each other", () => {
    const bundle = buildValidBundle();
    expect(validateProvenance(bundle)).toContain("EXPECTED_REPO_UNRESOLVABLE");
  });

  it("fails closed with EXPECTED_REPO_UNRESOLVABLE when both run URLs are consistently substituted with the same unrelated repository and no expected repository is known", () => {
    const bundle = buildValidBundle();
    (bundle.shared_dev_deploy as any).run_url =
      "https://github.com/example-org/unrelated/actions/runs/1001";
    (bundle.operational_acceptance as any).run_url =
      "https://github.com/example-org/unrelated/actions/runs/1002";
    const failures = validateProvenance(bundle);
    expect(failures).toContain("EXPECTED_REPO_UNRESOLVABLE");
    expect(failures).not.toContain("OPERATIONAL_ACCEPTANCE_REPO_MISMATCH");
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

  it("flags a run URL that is not a real GitHub Actions run path, even though it is https", () => {
    const bundle = buildValidBundle();
    (bundle.shared_dev_deploy as any).run_url = "https://example.invalid/";
    (bundle.operational_acceptance as any).run_url = "https://example.invalid/";
    const failures = validateProvenance(bundle);
    expect(failures).toContain("SHARED_DEV_DEPLOY_RUN_URL_INVALID");
    expect(failures).toContain("OPERATIONAL_ACCEPTANCE_RUN_URL_INVALID");
  });

  it("flags an operational acceptance run pointing at a different repository than the expected one, even though shared_dev_deploy is correct and both are individually valid run URLs", () => {
    const bundle = buildValidBundle();
    (bundle.operational_acceptance as any).run_url =
      "https://github.com/example-org/unrelated/actions/runs/1002";
    expect(validateProvenance(bundle, { expectedRepo: REAL_REPO })).toContain(
      "OPERATIONAL_ACCEPTANCE_REPO_MISMATCH",
    );
  });

  it("flags both run URLs reversed into each other's place when the expected repository check is applied in both directions", () => {
    // Same two (expected, actual) repo pairs as the previous test, but with
    // shared_dev_deploy and operational_acceptance's mismatches swapped -
    // the check must catch a mismatch regardless of which of the two run
    // URLs carries it.
    const bundle = buildValidBundle();
    (bundle.shared_dev_deploy as any).run_url =
      "https://github.com/example-org/unrelated/actions/runs/1001";
    const failures = validateProvenance(bundle, { expectedRepo: REAL_REPO });
    expect(failures).toContain("SHARED_DEV_DEPLOY_REPO_MISMATCH");
    expect(failures).not.toContain("OPERATIONAL_ACCEPTANCE_REPO_MISMATCH");
  });

  it("does not flag the same repository referenced via the same run but a different job, when checked against the correct expected repository", () => {
    const bundle = buildValidBundle();
    (bundle.shared_dev_deploy as any).run_url =
      "https://github.com/example-org/drts-fleet-platform/actions/runs/9001/job/1";
    (bundle.operational_acceptance as any).run_url =
      "https://github.com/example-org/drts-fleet-platform/actions/runs/9001/job/2";
    expect(
      validateProvenance(bundle, {
        expectedRepo: "example-org/drts-fleet-platform",
      }),
    ).toEqual([]);
  });
});

describe("DRV-ONB-012-DEV: evaluateBundle - full dual-channel correlation", () => {
  it("accepts a fully compliant evidence bundle covering all five required scenarios", () => {
    const result = evaluateBundle(buildValidBundle(), {
      expectedRepo: REAL_REPO,
    });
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

describe("DRV-ONB-012-DEV: dual-channel receipt applies to both sides, not just the scenario's own channel", () => {
  it("excludes a case whose non-primary (secondary) channel was never tested", () => {
    const bundle = buildValidBundle();
    // ios_email_cold_start's own channel is email; sms is the untested
    // secondary channel here, and was previously never checked at all.
    (bundle.cases[1] as any).channels.sms.actual_receipt = null;
    (bundle.cases[1] as any).channels.sms.provider_status = "queued";
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "ios-cold-inv-002",
    );
    expect(caseReport?.exclusions).toContain("UNTESTED:sms");
    expect(result.report?.missing_scenarios).toContain("ios_email_cold_start");
    expect(result.ok).toBe(false);
  });

  it("excludes a case whose secondary channel only shows vendor acceptance, not an attested receipt", () => {
    const bundle = buildValidBundle();
    (bundle.cases[1] as any).channels.sms.actual_receipt = null;
    (bundle.cases[1] as any).channels.sms.provider_status = "delivered";
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "ios-cold-inv-002",
    );
    expect(caseReport?.exclusions).toContain("VENDOR_ACCEPTED_ONLY:sms");
    expect(result.ok).toBe(false);
  });

  it("excludes a case whose secondary channel explicitly reports no receipt", () => {
    const bundle = buildValidBundle();
    (bundle.cases[1] as any).channels.sms.actual_receipt = false;
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "ios-cold-inv-002",
    );
    expect(caseReport?.exclusions).toContain("NOT_RECEIVED:sms");
    expect(result.ok).toBe(false);
  });

  it("the whole bundle fails when no single invitation ever shows both channels genuinely received, even though every scenario's own channel is individually fine", () => {
    // Mirrors the base fixture's own invitations having their secondary
    // channel nulled out one at a time: no invitation anywhere in the
    // bundle ever has sms and email actual_receipt both true.
    const bundle = buildValidBundle();
    (bundle.cases[0] as any).channels.email.actual_receipt = null; // inv-001
    (bundle.cases[3] as any).channels.sms.actual_receipt = null; // inv-001 (replay)
    (bundle.cases[1] as any).channels.sms.actual_receipt = null; // inv-002
    (bundle.cases[2] as any).channels.sms.actual_receipt = null; // inv-003
    (bundle.cases[4] as any).channels.email.actual_receipt = null; // inv-004
    const result = evaluateBundle(bundle);
    expect(result.ok).toBe(false);
    expect(
      result.report?.cases.every((c: any) => c.status !== "verified"),
    ).toBe(true);
  });

  it("flags masking that is not actually masked for an attempted channel", () => {
    const bundle = buildValidBundle();
    (bundle.cases[0] as any).channels.sms.masked_status = "not_applicable";
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-001",
    );
    expect(caseReport?.contradictions).toContain("MASKED_STATUS_INVALID:sms");
    expect(caseReport?.status).toBe("contradictory");
    expect(result.ok).toBe(false);
  });

  it("flags a receipt claimed while the provider reports the message was skipped", () => {
    const bundle = buildValidBundle();
    (bundle.cases[0] as any).channels.sms.provider_status = "skipped";
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-001",
    );
    expect(caseReport?.contradictions).toContain(
      "RECEIPT_WITH_SKIPPED_PROVIDER:sms",
    );
    expect(result.ok).toBe(false);
  });
});

// Recurring defect (reviewed twice unresolved across candidates
// c35d35691e... and 9f87a87fc4...): validateChannelShape allowed
// provider_status to be null, and evaluateChannelReceipt's non-delivery
// exclusion set never checked for null, so an attempted channel with a
// null read-back status and actual_receipt left true/unchecked passed
// straight through as fully verified.
describe("DRV-ONB-012-DEV: an attempted channel's provider read-back status cannot be silently null", () => {
  it("flags a missing read-back status on a single attempted channel even though actual_receipt is still true", () => {
    const bundle = buildValidBundle();
    (bundle.cases[1] as any).channels.sms.provider_status = null;
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "ios-cold-inv-002",
    );
    expect(caseReport?.missing).toContain("PROVIDER_STATUS_MISSING:sms");
    expect(result.ok).toBe(false);
  });

  it("flags a missing read-back status on every channel when all provider_status fields are nulled out", () => {
    const bundle = buildValidBundle();
    for (const c of bundle.cases) {
      for (const name of ["sms", "email"]) {
        (c as any).channels[name].provider_status = null;
      }
    }
    const result = evaluateBundle(bundle);
    expect(result.ok).toBe(false);
    for (const c of result.report?.cases ?? []) {
      expect(
        (c as any).missing.some((m: string) =>
          m.startsWith("PROVIDER_STATUS_MISSING:"),
        ),
      ).toBe(true);
    }
  });
});

describe("DRV-ONB-012-DEV: cases that must not be counted as complete", () => {
  it("excludes a drill (rehearsal) number and leaves its scenario uncovered", () => {
    const bundle = buildValidBundle();
    // inv-005 is used nowhere else in the fixture, so this drill case shares
    // no receipt_ref/binding_ref with any real sibling - isolating the
    // exclusion itself from the drill/real receipt-conflict cross-check
    // below (DRV-ONB-012-DEV finding #10), which a same-invitation drill
    // replacement of cases[0] would otherwise also trip via replay-inv-001's
    // shared inv-001 receipt.
    bundle.cases[0] = androidSmsColdStart("inv-005");
    (bundle.cases[0] as any).test_type = "drill";
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-005",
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
    (bundle.cases[0] as any).expected_build_ref = null;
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
    expect(caseReport?.exclusions).toContain("UNTESTED:sms");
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
    expect(caseReport?.exclusions).toContain("VENDOR_ACCEPTED_ONLY:sms");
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
      "RECEIPT_WITH_FAILED_PROVIDER:sms",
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

  it("flags a case claiming both a cold start and a background return simultaneously", () => {
    const bundle = buildValidBundle();
    const bgCase = bundle.cases.find(
      (c: any) => c.scenario === "ios_email_background_return",
    ) as any;
    bgCase.cold_start = true; // background_return is already true
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.scenario === "ios_email_background_return",
    );
    expect(caseReport?.contradictions).toContain(
      "COLD_START_AND_BACKGROUND_RETURN_BOTH_TRUE",
    );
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

  it("flags the same invitation consumed as a first-use bind across two different channels", () => {
    const bundle = buildValidBundle();
    // The same controlled invitation gets first-bound via both sms (case 0)
    // and email (case 1) - a single invitation can only be bound once,
    // however it was clicked, so a channel-scoped dedup key would miss this.
    (bundle.cases[1] as any).invitation_ref = (
      bundle.cases[0] as any
    ).invitation_ref;
    const result = evaluateBundle(bundle);
    const duplicated = result.report?.cases.filter((c: any) =>
      c.contradictions.includes("DUPLICATE_BINDING_CONSUMPTION"),
    );
    expect(duplicated?.length).toBe(2);
    expect(result.ok).toBe(false);
  });
});

// Recurring defect (reviewed twice unresolved across candidates
// c35d35691e... and 9f87a87fc4...): an extra case that explicitly
// demonstrates a replay succeeding in binding, or an existing session
// actually being replaced, was only ever counted as "missing" evidence on
// that one extra case - never a contradiction - so it could never fail the
// bundle as a whole: the five required scenarios' own cases stayed
// "verified" and silently offset it.
describe("DRV-ONB-012-DEV: a successful sibling case cannot offset an explicit replay-bind or session-replacement violation", () => {
  it("flags an added case that is itself a replay which actually bound, and also invalidates the original first-bind and its legitimate sibling replay for the same invitation (DRV-ONB-012-DEV finding #2)", () => {
    // Previously (reviewed-and-unresolved bug): the extra replay-that-bound
    // case was excluded from the duplicate-binding-consumption cross-check
    // purely because its scenario label was "replay_rejection" - so the
    // original first-bind (android-inv-001) and the legitimate original
    // replay (replay-inv-001) both kept reading back as "verified" even
    // though driver-device-session.service.ts's one-time-use guarantee for
    // inv-001 was actually violated by this second, erroneous consumption.
    const bundle = buildValidBundle();
    const extra = replayRejection("inv-001");
    (extra as any).case_id = "replay-inv-001-extra";
    (extra as any).binding_outcome.bound = true;
    (extra as any).binding_outcome.replay_rejected = false;
    // Correctly-shaped binding_ref for the new case - the bug was not a
    // shape-validation gap, so giving it a well-formed ref must not help.
    (extra as any).binding_outcome.binding_ref = bindingRef("inv-001") + "-new";
    bundle.cases.push(extra as any);
    const result = evaluateBundle(bundle);
    const extraReport = result.report?.cases.find(
      (c: any) => c.case_id === "replay-inv-001-extra",
    );
    expect(extraReport?.contradictions).toContain(
      "REPLAY_REJECTED_BUT_ALSO_BOUND",
    );
    const originalBind = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-001",
    );
    expect(originalBind?.contradictions).toContain(
      "DUPLICATE_BINDING_CONSUMPTION",
    );
    expect(originalBind?.status).not.toBe("verified");
    const legitimateReplay = result.report?.cases.find(
      (c: any) => c.case_id === "replay-inv-001",
    );
    expect(legitimateReplay?.status).not.toBe("verified");
    expect(result.ok).toBe(false);
  });

  it("flags an added case that is itself an existing-session attempt which actually bound, even though the original existing_session_not_replaced case still verifies", () => {
    const bundle = buildValidBundle();
    const extra = existingSessionNotReplaced("inv-004");
    (extra as any).case_id = "existing-inv-004-extra";
    (extra as any).binding_outcome.bound = true;
    (extra as any).binding_outcome.existing_session_preserved = false;
    (extra as any).binding_outcome.binding_ref = bindingRef("inv-004") + "-new";
    bundle.cases.push(extra as any);
    const result = evaluateBundle(bundle);
    const extraReport = result.report?.cases.find(
      (c: any) => c.case_id === "existing-inv-004-extra",
    );
    expect(extraReport?.contradictions).toContain("EXISTING_SESSION_REPLACED");
    expect(result.ok).toBe(false);
  });

  it("marks a replay case incomplete when it replays via the same channel as the original bind, per UAT's cross-channel replay row", () => {
    // androidSmsColdStart (the original bind for inv-001) uses sms;
    // replayRejection's own fixture correctly uses email instead. Forcing
    // the replay to also use sms must not satisfy that cross-channel proof.
    const bundle = buildValidBundle();
    const replayCase = bundle.cases.find(
      (c: any) => c.scenario === "replay_rejection",
    ) as any;
    replayCase.channel_used = "sms";
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.scenario === "replay_rejection",
    );
    expect(caseReport?.missing).toContain("REPLAY_SAME_CHANNEL_AS_ORIGINAL");
    expect(result.report?.missing_scenarios).toContain("replay_rejection");
    expect(result.ok).toBe(false);
  });
});

// DRV-ONB-012-DEV finding #1 (Codex review, 2026-12-15): an explicit false
// result must be a contradiction, not merely "missing" evidence a sibling
// success could silently offset, and a duplicate-receipt observation on one
// case must taint every sibling sharing the same invitation, not just the
// one flagged case.
describe("DRV-ONB-012-DEV: an explicit failure cannot be offset by an unrelated successful case for the same scenario (finding #1)", () => {
  it("flags an explicit existing_session_preserved: false as a contradiction, not merely missing evidence, even without a new bind", () => {
    const bundle = buildValidBundle();
    const extra = existingSessionNotReplaced("inv-005");
    (extra as any).case_id = "existing-inv-005-extra";
    (extra as any).binding_outcome.existing_session_preserved = false;
    // bound stays false and binding_ref stays null: per UAT rows 16/18 and
    // apps/driver-app/lib/api-client.ts:851-858, an explicit record that the
    // original session was NOT preserved is itself a failure, even though no
    // new device ever got bound.
    bundle.cases.push(extra as any);
    const result = evaluateBundle(bundle);
    const extraReport = result.report?.cases.find(
      (c: any) => c.case_id === "existing-inv-005-extra",
    );
    expect(extraReport?.contradictions).toContain(
      "EXISTING_SESSION_NOT_PRESERVED",
    );
    expect(extraReport?.status).toBe("contradictory");
    expect(result.ok).toBe(false);
  });

  it("flags an explicit replay_rejected: false as a contradiction, not merely missing evidence, even without a successful bind", () => {
    const bundle = buildValidBundle();
    const extra = replayRejection("inv-001");
    (extra as any).case_id = "replay-inv-001-extra-not-rejected";
    (extra as any).binding_outcome.replay_rejected = false;
    // bound stays false - distinct from finding #2's "replay that actually
    // bound" case: here the attempt never completed a bind at all, it just
    // explicitly reports the rejection itself failed.
    bundle.cases.push(extra as any);
    const result = evaluateBundle(bundle);
    const extraReport = result.report?.cases.find(
      (c: any) => c.case_id === "replay-inv-001-extra-not-rejected",
    );
    expect(extraReport?.contradictions).toContain("REPLAY_NOT_REJECTED");
    expect(extraReport?.status).toBe("contradictory");
    expect(result.ok).toBe(false);
  });

  it("propagates a duplicate_receipt_observed flag to every sibling case sharing the same invitation, instead of excluding only the flagged case", () => {
    const bundle = buildValidBundle();
    const extra = replayRejection("inv-001");
    (extra as any).case_id = "replay-inv-001-duplicate-receipt";
    (extra as any).duplicate_receipt_observed = true;
    bundle.cases.push(extra as any);
    const result = evaluateBundle(bundle);
    const extraReport = result.report?.cases.find(
      (c: any) => c.case_id === "replay-inv-001-duplicate-receipt",
    );
    expect(extraReport?.exclusions).toContain("DUPLICATE_RECEIPT");
    const originalBind = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-001",
    );
    expect(originalBind?.contradictions).toContain(
      "DUPLICATE_RECEIPT_OBSERVED_FOR_INVITATION",
    );
    const legitimateReplay = result.report?.cases.find(
      (c: any) => c.case_id === "replay-inv-001",
    );
    expect(legitimateReplay?.contradictions).toContain(
      "DUPLICATE_RECEIPT_OBSERVED_FOR_INVITATION",
    );
    expect(result.ok).toBe(false);
  });
});

// DRV-ONB-012-DEV finding #2 (Codex review, 2026-12-15): bound: true is
// mutually exclusive with replay_rejected: true / existing_session_preserved:
// true for the *same* attempt, regardless of which scenario label the case
// happens to carry - not only when the case's own scenario is
// replay_rejection / existing_session_not_replaced.
describe("DRV-ONB-012-DEV: bound and replay-rejected/existing-session-preserved are mutually exclusive regardless of scenario label (finding #2)", () => {
  it("flags a first-bind case that also self-reports replay_rejected: true for the very same attempt", () => {
    const bundle = buildValidBundle();
    (bundle.cases[0] as any).binding_outcome.replay_rejected = true;
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-001",
    );
    expect(caseReport?.contradictions).toContain(
      "REPLAY_REJECTED_BUT_ALSO_BOUND",
    );
    expect(result.ok).toBe(false);
  });

  it("flags a first-bind case that also self-reports existing_session_preserved: true for the very same attempt", () => {
    const bundle = buildValidBundle();
    (bundle.cases[0] as any).binding_outcome.existing_session_preserved = true;
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-001",
    );
    expect(caseReport?.contradictions).toContain("EXISTING_SESSION_REPLACED");
    expect(result.ok).toBe(false);
  });

  it("still accepts a first-bind case that leaves replay_rejected/existing_session_preserved null (baseline positive case)", () => {
    const result = evaluateBundle(buildValidBundle());
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-001",
    );
    expect(caseReport?.contradictions).not.toContain(
      "REPLAY_REJECTED_BUT_ALSO_BOUND",
    );
    expect(caseReport?.contradictions).not.toContain(
      "EXISTING_SESSION_REPLACED",
    );
    expect(caseReport?.status).toBe("verified");
  });
});

// DRV-ONB-012-DEV finding #2 (Codex re-review, 2026-12-15): replay_rejected
// and existing_session_preserved describe two mutually exclusive
// explanations for why the very same single activation attempt never
// completed a fresh bind. A client-side already-logged-in short-circuit
// (apps/driver-app/lib/api-client.ts:851-858 - existing_session_preserved)
// never reaches the server at all, so it is not itself proof of the
// server's one-time-use rejection (replay_rejected), and vice versa; a case
// claiming a definite outcome for both at once must never be counted as
// having demonstrated either one.
describe("DRV-ONB-012-DEV: an already-logged-in client-side intercept must not be counted as a completed server-side replay rejection, or vice versa (finding #2)", () => {
  it("flags the sms->email replay case as contradictory, and drops replay_rejection coverage, when it also claims existing_session_preserved: true", () => {
    const bundle = buildValidBundle();
    const replayCase = bundle.cases.find(
      (c: any) => c.case_id === "replay-inv-001",
    ) as any;
    replayCase.binding_outcome.existing_session_preserved = true;
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "replay-inv-001",
    );
    expect(caseReport?.contradictions).toContain(
      "REPLAY_REJECTION_AND_EXISTING_SESSION_MUTUALLY_EXCLUSIVE",
    );
    expect(caseReport?.status).not.toBe("verified");
    expect(result.report?.scenario_coverage.replay_rejection).toBe(false);
    expect(result.ok).toBe(false);
  });

  it("flags both replay directions as contradictory when both replay cases also claim existing_session_preserved: true", () => {
    const bundle = buildValidBundle();
    for (const caseId of ["replay-inv-001", "replay-inv-002-email-to-sms"]) {
      const replayCase = bundle.cases.find(
        (c: any) => c.case_id === caseId,
      ) as any;
      replayCase.binding_outcome.existing_session_preserved = true;
    }
    const result = evaluateBundle(bundle);
    for (const caseId of ["replay-inv-001", "replay-inv-002-email-to-sms"]) {
      const caseReport = result.report?.cases.find(
        (c: any) => c.case_id === caseId,
      );
      expect(caseReport?.contradictions).toContain(
        "REPLAY_REJECTION_AND_EXISTING_SESSION_MUTUALLY_EXCLUSIVE",
      );
    }
    expect(result.report?.scenario_coverage.replay_rejection).toBe(false);
    expect(result.ok).toBe(false);
  });

  it("flags the existing-session case as contradictory, and drops existing_session_not_replaced coverage, when it also claims replay_rejected: true", () => {
    const bundle = buildValidBundle();
    const existingCase = bundle.cases.find(
      (c: any) => c.scenario === "existing_session_not_replaced",
    ) as any;
    existingCase.binding_outcome.replay_rejected = true;
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.scenario === "existing_session_not_replaced",
    );
    expect(caseReport?.contradictions).toContain(
      "REPLAY_REJECTION_AND_EXISTING_SESSION_MUTUALLY_EXCLUSIVE",
    );
    expect(result.report?.scenario_coverage.existing_session_not_replaced).toBe(
      false,
    );
    expect(result.ok).toBe(false);
  });

  it("still flags EXISTING_SESSION_NOT_PRESERVED when a replay case explicitly records the existing session as not preserved, on top of the mutual-exclusivity contradiction", () => {
    const bundle = buildValidBundle();
    const replayCase = bundle.cases.find(
      (c: any) => c.case_id === "replay-inv-001",
    ) as any;
    replayCase.binding_outcome.existing_session_preserved = false;
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "replay-inv-001",
    );
    expect(caseReport?.contradictions).toContain(
      "EXISTING_SESSION_NOT_PRESERVED",
    );
    expect(caseReport?.contradictions).toContain(
      "REPLAY_REJECTION_AND_EXISTING_SESSION_MUTUALLY_EXCLUSIVE",
    );
    expect(caseReport?.status).toBe("contradictory");
    expect(result.ok).toBe(false);
  });

  it("does not flag either replay direction when existing_session_preserved correctly stays null (not applicable) on both (baseline positive case)", () => {
    const result = evaluateBundle(buildValidBundle());
    for (const caseId of ["replay-inv-001", "replay-inv-002-email-to-sms"]) {
      const caseReport = result.report?.cases.find(
        (c: any) => c.case_id === caseId,
      );
      expect(caseReport?.contradictions).not.toContain(
        "REPLAY_REJECTION_AND_EXISTING_SESSION_MUTUALLY_EXCLUSIVE",
      );
      expect(caseReport?.status).toBe("verified");
    }
    expect(result.report?.scenario_coverage.replay_rejection).toBe(true);
  });

  it("does not flag the existing-session case when replay_rejected correctly stays null (not applicable) (baseline positive case)", () => {
    const result = evaluateBundle(buildValidBundle());
    const caseReport = result.report?.cases.find(
      (c: any) => c.scenario === "existing_session_not_replaced",
    );
    expect(caseReport?.contradictions).not.toContain(
      "REPLAY_REJECTION_AND_EXISTING_SESSION_MUTUALLY_EXCLUSIVE",
    );
    expect(caseReport?.status).toBe("verified");
  });
});

// DRV-ONB-012-DEV finding #3 (Codex review, 2026-12-15): a complete
// receipt_ref/binding_ref value must belong to exactly one invitation - an
// invitation_ref that itself embeds a fake "__<middle>__<suffix>" sequence
// used to let matchesCaseRef's naive prefix match also succeed against a
// different, shorter invitation_ref must be rejected outright.
describe("DRV-ONB-012-DEV: a composite correlation ref cannot be engineered to match a different, shorter invitation too (finding #3)", () => {
  it("rejects an invitation_ref that embeds a fake '__channel__suffix' sequence, used to smuggle a receipt_ref into a different invitation's case", () => {
    const bundle = buildValidBundle();
    const craftedInvitationRef = "inv-002__email__part";
    bundle.cases[2] = iosEmailBackgroundReturn(craftedInvitationRef);
    // Copy case[2]'s own (ambiguously-shaped) email receipt_ref onto
    // case[1] (invitation_ref: "inv-002"): the full string
    // "inv-002__email__part__email__receipt" both starts with case[1]'s own
    // "inv-002__email__" prefix AND is case[2]'s own correctly-prefixed ref
    // for its own (crafted) invitation_ref - matchesCaseRef's naive prefix
    // match could not previously tell these apart.
    (bundle.cases[1] as any).channels.email.receipt_ref = (
      bundle.cases[2] as any
    ).channels.email.receipt_ref;
    const { failures } = evaluateCases(bundle.cases as any, CANDIDATE_SHA);
    expect(failures).toContain("CASE_SHAPE_INVALID:2");
    const result = evaluateBundle(bundle);
    expect(result.ok).toBe(false);
  });

  it("rejects the same ambiguous invitation_ref shape when used to smuggle a shared binding_ref instead of a receipt_ref", () => {
    const bundle = buildValidBundle();
    const craftedInvitationRef = "inv-002__bind__part";
    bundle.cases[2] = iosEmailBackgroundReturn(craftedInvitationRef);
    (bundle.cases[1] as any).binding_outcome.binding_ref = (
      bundle.cases[2] as any
    ).binding_outcome.binding_ref;
    const result = evaluateBundle(bundle);
    expect(result.ok).toBe(false);
  });

  it("still accepts a complete receipt/binding ref legitimately shared only within the same invitation (a legitimate replay reusing its own original evidence)", () => {
    // Sanity check: the baseline fixture's own replay cases intentionally
    // reuse their own invitation's receipt_ref/binding_ref evidence, which
    // must stay accepted - this finding is about *cross*-invitation sharing.
    const result = evaluateBundle(buildValidBundle(), {
      expectedRepo: REAL_REPO,
    });
    expect(result.ok).toBe(true);
  });
});

// DRV-ONB-012-DEV finding #4 (Codex review, 2026-12-15): UAT rows 16 and 17
// require *both* cross-channel replay directions (Android SMS first-bind
// replayed via Email, AND iOS Email first-bind replayed via SMS) to be
// demonstrated somewhere in the bundle - not merely "some" channel
// difference on whichever single replay case happens to be present.
describe("DRV-ONB-012-DEV: both cross-channel replay directions (UAT rows 16 and 17) must each be demonstrated (finding #4)", () => {
  it("does not credit replay_rejection coverage when only the iOS-Email-then-SMS direction is present, with no Android-SMS-then-Email replay anywhere", () => {
    const bundle = buildValidBundle();
    bundle.cases = bundle.cases.filter(
      (c: any) => c.scenario !== "replay_rejection",
    );
    bundle.cases.push(
      replayRejection("inv-002", {
        case_id: "replay-inv-002-only",
        channel_used: "sms",
      }) as any,
    );
    const result = evaluateBundle(bundle);
    expect(result.ok).toBe(false);
    expect(result.report?.missing_scenarios).toContain("replay_rejection");
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "replay-inv-002-only",
    );
    // The individual case is internally fine (a legitimate email->sms
    // replay) - it is bundle-level *coverage* that must still fail, because
    // the other required direction (sms->email) was never shown anywhere.
    expect(caseReport?.status).toBe("verified");
  });

  it("credits replay_rejection coverage once both directions are each demonstrated by a verified case (the baseline fixture)", () => {
    const result = evaluateBundle(buildValidBundle(), {
      expectedRepo: REAL_REPO,
    });
    expect(result.ok).toBe(true);
    expect(result.report?.scenario_coverage.replay_rejection).toBe(true);
  });
});

describe("DRV-ONB-012-DEV: resolveExpectedGithubRepo", () => {
  it("returns null when git cannot resolve an origin remote in the given root", () => {
    const nonGitDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "drv-onb-012-dev-no-origin-"),
    );
    try {
      expect(resolveExpectedGithubRepo(undefined, nonGitDir)).toBeNull();
      expect(resolveExpectedGithubRepo("Owner/Repo", nonGitDir)).toBe(
        "owner/repo",
      );
    } finally {
      fs.rmSync(nonGitDir, { recursive: true, force: true });
    }
  });

  it("resolves this checkout's own real origin remote", () => {
    expect(resolveExpectedGithubRepo(undefined, REPO_ROOT)).toBe(REAL_REPO);
  });

  // DRV-ONB-012-DEV finding #1 (Codex re-review, 2026-12-15):
  // GIT_REMOTE_GITHUB_PATTERN's second capture group's character class
  // allows "." (real repo names can contain dots), so a greedy capture
  // swallowed an optional ".git" suffix as part of the repo name itself
  // instead of it ever reaching the (then-unreachable) `(?:\.git)?` group -
  // resolveExpectedGithubRepo must strip it regardless of which clone form
  // (HTTPS or SSH) carries it, and must resolve the exact same repo whether
  // or not the suffix is present at all.
  describe("normalizes the HTTPS/SSH clone URL's optional .git suffix", () => {
    function gitRepoWithOrigin(remoteUrl: string) {
      const dir = fs.mkdtempSync(
        path.join(os.tmpdir(), "drv-onb-012-dev-origin-suffix-"),
      );
      execFileSync("git", ["init", "--quiet"], { cwd: dir });
      execFileSync("git", ["remote", "add", "origin", remoteUrl], {
        cwd: dir,
      });
      return dir;
    }

    it("strips a trailing .git suffix from an HTTPS origin remote", () => {
      const dir = gitRepoWithOrigin("https://github.com/Owner/Repo.git");
      try {
        expect(resolveExpectedGithubRepo(undefined, dir)).toBe("owner/repo");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("resolves the same repository from an HTTPS origin remote without a .git suffix", () => {
      const dir = gitRepoWithOrigin("https://github.com/Owner/Repo");
      try {
        expect(resolveExpectedGithubRepo(undefined, dir)).toBe("owner/repo");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("strips a trailing .git suffix from an SSH origin remote", () => {
      const dir = gitRepoWithOrigin("git@github.com:Owner/Repo.git");
      try {
        expect(resolveExpectedGithubRepo(undefined, dir)).toBe("owner/repo");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("resolves the same repository from an SSH origin remote without a .git suffix", () => {
      const dir = gitRepoWithOrigin("git@github.com:Owner/Repo");
      try {
        expect(resolveExpectedGithubRepo(undefined, dir)).toBe("owner/repo");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

// DRV-ONB-012-DEV finding #5 (Codex review, 2026-12-15): the shared-dev-
// deploy and operational-acceptance run URLs must each be checked against an
// offline-verifiable expected repository, not merely against each other -
// both can otherwise be consistently substituted with the same unrelated
// repository and still pass a purely relative mutual-match check.
describe("DRV-ONB-012-DEV: provenance must verify against an offline-known expected repository, not just mutual agreement (finding #5)", () => {
  const tempDir = path.join(os.tmpdir(), "drv-onb-012-dev-expected-repo-tests");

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

  it("rejects both run URLs pointing at the same wrong repository, even though they mutually agree with each other", () => {
    const bundle = buildValidBundle();
    (bundle.shared_dev_deploy as any).run_url =
      "https://github.com/example-org/unrelated/actions/runs/1001";
    (bundle.operational_acceptance as any).run_url =
      "https://github.com/example-org/unrelated/actions/runs/1002";
    const evidencePath = writeEvidence(bundle);
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual(
      expect.arrayContaining([
        "SHARED_DEV_DEPLOY_REPO_MISMATCH",
        "OPERATIONAL_ACCEPTANCE_REPO_MISMATCH",
      ]),
    );
  });

  it("still accepts the real repository referenced via the same run but different jobs, through the CLI", () => {
    const bundle = buildValidBundle();
    (bundle.shared_dev_deploy as any).run_url =
      `https://github.com/${REAL_REPO}/actions/runs/9001/job/1`;
    (bundle.operational_acceptance as any).run_url =
      `https://github.com/${REAL_REPO}/actions/runs/9001/job/2`;
    const evidencePath = writeEvidence(bundle);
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

  it("accepts an explicit --expected-repo override even when it differs from this checkout's own git origin", () => {
    const bundle = buildValidBundle();
    (bundle.shared_dev_deploy as any).run_url =
      "https://github.com/some-other-org/some-other-repo/actions/runs/1001";
    (bundle.operational_acceptance as any).run_url =
      "https://github.com/some-other-org/some-other-repo/actions/runs/1002";
    const evidencePath = writeEvidence(bundle);
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
      expectedRepo: "some-other-org/some-other-repo",
    });
    expect(result.ok).toBe(true);
  });

  // DRV-ONB-012-DEV finding #1 (Codex re-review, 2026-12-15): omitting
  // --expected-repo while the origin itself cannot be resolved either (no
  // git repository at all) must never fall back to the weaker mutual-match
  // check - both run URLs here consistently agree on the same unrelated
  // repository, which a purely relative check cannot distinguish from the
  // real one.
  it("fails closed end-to-end when --expected-repo is omitted and the origin cannot be resolved at all, instead of silently accepting two run URLs that merely agree with each other", () => {
    const bundle = buildValidBundle();
    (bundle.shared_dev_deploy as any).run_url =
      "https://github.com/example-org/unrelated/actions/runs/1001";
    (bundle.operational_acceptance as any).run_url =
      "https://github.com/example-org/unrelated/actions/runs/1002";
    const evidencePath = writeEvidence(bundle);
    const nonGitDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "drv-onb-012-dev-no-origin-gate-"),
    );
    try {
      const result = runDriverOnboardingAcceptanceGate({
        evidencePath,
        expectedSha: CANDIDATE_SHA,
        repoRoot: nonGitDir,
      });
      expect(result.ok).toBe(false);
      expect(result.failures).toContain("EXPECTED_REPO_UNRESOLVABLE");
    } finally {
      fs.rmSync(nonGitDir, { recursive: true, force: true });
    }
  });
});

describe("DRV-ONB-012-DEV: one-time enforcement must actually be confirmed", () => {
  it("flags a bound case that does not confirm one-time enforcement", () => {
    const bundle = buildValidBundle();
    (bundle.cases[0] as any).binding_outcome.one_time_enforced = false;
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-001",
    );
    expect(caseReport?.missing).toContain("ONE_TIME_ENFORCEMENT_NOT_CONFIRMED");
    expect(result.ok).toBe(false);
  });

  it("rejects a bundle where no bound case confirms one-time enforcement", () => {
    const bundle = buildValidBundle();
    for (const c of bundle.cases) {
      (c as any).binding_outcome.one_time_enforced = false;
    }
    const result = evaluateBundle(bundle);
    expect(result.ok).toBe(false);
    // Every scenario whose case actually bound a device is no longer
    // verified; replay_rejection/existing_session_not_replaced never bind,
    // so one_time_enforced is not meaningful for them and they are
    // unaffected.
    expect(result.report?.missing_scenarios).toEqual(
      expect.arrayContaining([
        "android_sms_cold_start",
        "ios_email_cold_start",
        "ios_email_background_return",
      ]),
    );
  });
});

describe("DRV-ONB-012-DEV: replay rejection must reference a real prior bind", () => {
  it("marks a replay-rejection case incomplete when no sibling case proves the original bind", () => {
    const bundle = buildValidBundle();
    const replayCase = bundle.cases.find(
      (c: any) => c.scenario === "replay_rejection",
    ) as any;
    // Retag every correlation index consistently with the new
    // invitation_ref, so this stays an isolated "no sibling proves the
    // original bind" case rather than also tripping the (separate)
    // RECEIPT_REF_INVITATION_MISMATCH/REPLAY_ORIGINAL_BINDING_REF_MISMATCH
    // contradictions that a merely-relabeled invitation_ref would trigger.
    const newInvitationRef = "inv-with-no-original-bind";
    replayCase.invitation_ref = newInvitationRef;
    replayCase.channels.sms.receipt_ref = receiptRef(newInvitationRef, "sms");
    replayCase.channels.email.receipt_ref = receiptRef(
      newInvitationRef,
      "email",
    );
    replayCase.binding_outcome.replay_of_binding_ref =
      bindingRef(newInvitationRef);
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

  it("does not mark a replay case verified when its only sibling binding is itself a duplicate consumption", () => {
    // Before the cross-case passes were reordered, the duplicate-consumption
    // contradiction on the sibling bind was attached *after* the replay
    // check had already read that sibling as "verified".
    const bundle = buildValidBundle();
    const duplicate = androidSmsColdStart("inv-001");
    (duplicate as any).case_id = "android-inv-001-second-device";
    bundle.cases.push(duplicate as any);
    const result = evaluateBundle(bundle);
    const replayReport = result.report?.cases.find(
      (c: any) => c.scenario === "replay_rejection",
    );
    expect(replayReport?.status).not.toBe("verified");
    expect(replayReport?.missing).toContain(
      "MISSING_ORIGINAL_BINDING_FOR_REPLAY",
    );
    expect(result.ok).toBe(false);
  });

  it("marks a replay-rejection case incomplete when it does not record which channel was replayed", () => {
    const bundle = buildValidBundle();
    const replayCase = bundle.cases.find(
      (c: any) => c.scenario === "replay_rejection",
    ) as any;
    replayCase.channel_used = null;
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.scenario === "replay_rejection",
    );
    expect(caseReport?.missing).toContain("REPLAY_CHANNEL_USED_MISSING");
    expect(result.ok).toBe(false);
  });

  it("marks a replay-rejection case incomplete when the replayed channel was never actually attempted", () => {
    const bundle = buildValidBundle();
    const replayCase = bundle.cases.find(
      (c: any) => c.scenario === "replay_rejection",
    ) as any;
    replayCase.channels.email.attempted = false;
    replayCase.channels.email.actual_receipt = null;
    replayCase.channels.email.masked_status = "not_applicable";
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.scenario === "replay_rejection",
    );
    expect(caseReport?.missing).toContain("REPLAY_NOT_ATTEMPTED");
    expect(result.ok).toBe(false);
  });
});

// Reviewer-identified gap: evaluateChannelReceipt's matchesCaseRef only
// checks that a receipt_ref's *prefix* names the right invitation/channel;
// nothing previously cross-checked that every case attempting the same
// invitation+channel referenced the *same* receipt. Two different receipts
// for the same (invitation, channel) - e.g. a fabricated second receipt
// introduced on an otherwise-correctly-prefixed ref - went undetected.
describe("DRV-ONB-012-DEV: two different receipts for the same invitation and channel is a contradiction", () => {
  it("flags both cases when the replay case's email receipt_ref diverges from the original case's, for the same invitation", () => {
    const bundle = buildValidBundle();
    // cases[0] (android cold start) and cases[3] (replay) both legitimately
    // share inv-001's email receipt by default; corrupt only the replay's.
    (bundle.cases[3] as any).channels.email.receipt_ref =
      "inv-001__email__second";
    const result = evaluateBundle(bundle);
    expect(result.ok).toBe(false);
    const flagged = result.report?.cases.filter((c: any) =>
      c.contradictions.includes("DUPLICATE_RECEIPT_FOR_INVITATION_CHANNEL"),
    );
    expect(flagged?.length).toBe(2);
  });

  it("does not flag a legitimate replay that reuses the exact same receipt_ref as the original", () => {
    const result = evaluateBundle(buildValidBundle(), {
      expectedRepo: REAL_REPO,
    });
    expect(
      result.report?.cases.some((c: any) =>
        c.contradictions.includes("DUPLICATE_RECEIPT_FOR_INVITATION_CHANNEL"),
      ),
    ).toBe(false);
    expect(result.ok).toBe(true);
  });
});

describe("DRV-ONB-012-DEV: de-identified correlation indices catch cross-invitation misappropriation, receipt reuse and wrong artifacts", () => {
  it("accepts the baseline bundle, where every receipt_ref/binding_ref/expected_build_ref already correctly correlates to its own invitation and platform", () => {
    const result = evaluateBundle(buildValidBundle(), {
      expectedRepo: REAL_REPO,
    });
    expect(result.ok).toBe(true);
  });

  it("flags both cases when their invitation_ref labels are swapped, even though every other field stays internally self-reported as before", () => {
    // Only the top-level invitation_ref labels move; each case's own
    // channels.*.receipt_ref and binding_outcome.binding_ref still carry the
    // *original* invitation's prefix, so the swap becomes internally
    // detectable without any external ground truth.
    const bundle = buildValidBundle();
    const tmp = (bundle.cases[1] as any).invitation_ref;
    (bundle.cases[1] as any).invitation_ref = (
      bundle.cases[2] as any
    ).invitation_ref;
    (bundle.cases[2] as any).invitation_ref = tmp;
    const result = evaluateBundle(bundle);
    expect(result.ok).toBe(false);
    const swapped = result.report?.cases.filter((c: any) =>
      c.contradictions.some((reason: string) =>
        reason.startsWith("RECEIPT_REF_INVITATION_MISMATCH"),
      ),
    );
    expect(swapped?.length).toBe(2);
  });

  it("flags a channel whose receipt_ref was copied from a different invitation's receipt (receipt reuse)", () => {
    const bundle = buildValidBundle();
    (bundle.cases[1] as any).channels.sms.receipt_ref = receiptRef(
      "inv-001",
      "sms",
    );
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "ios-cold-inv-002",
    );
    expect(caseReport?.contradictions).toContain(
      "RECEIPT_REF_INVITATION_MISMATCH:sms",
    );
    expect(result.ok).toBe(false);
  });

  it("flags every case when the Android and iOS signing artifact build_ref values are swapped at the top level", () => {
    // signing_relation_verified alone (a self-reported boolean) cannot
    // detect this; expected_build_ref cross-references the specific
    // top-level artifact for the case's own platform.
    const bundle = buildValidBundle();
    const tmp = (bundle.signing_artifacts as any).android.build_ref;
    (bundle.signing_artifacts as any).android.build_ref = (
      bundle.signing_artifacts as any
    ).ios.build_ref;
    (bundle.signing_artifacts as any).ios.build_ref = tmp;
    const result = evaluateBundle(bundle);
    expect(result.ok).toBe(false);
    expect(
      result.report?.cases.every((c: any) =>
        c.contradictions.includes("SIGNING_ARTIFACT_BUILD_REF_MISMATCH"),
      ),
    ).toBe(true);
  });

  it("flags a replay case whose replay_of_binding_ref does not match the actual original bind's binding_ref", () => {
    const bundle = buildValidBundle();
    const replayCase = bundle.cases.find(
      (c: any) => c.scenario === "replay_rejection",
    ) as any;
    // Point the replay at a different (unrelated, but correctly-shaped)
    // binding_ref instead of the real original bind's own.
    replayCase.binding_outcome.replay_of_binding_ref = bindingRef("inv-004");
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.scenario === "replay_rejection",
    );
    expect(caseReport?.contradictions).toContain(
      "REPLAY_ORIGINAL_BINDING_REF_MISMATCH",
    );
    expect(result.ok).toBe(false);
  });

  it("accepts a legitimate same-invitation replay that correctly references the original bind's own binding_ref", () => {
    // Sanity check isolating exactly the field the previous test corrupts:
    // the baseline fixture's replay_rejection case already does this
    // correctly (replayRejection() sets replay_of_binding_ref to
    // bindingRef(invitationRef), matching androidSmsColdStart's binding_ref
    // for the same inv-001).
    const result = evaluateBundle(buildValidBundle());
    const caseReport = result.report?.cases.find(
      (c: any) => c.scenario === "replay_rejection",
    );
    expect(caseReport?.contradictions).not.toContain(
      "REPLAY_ORIGINAL_BINDING_REF_MISMATCH",
    );
    expect(caseReport?.status).toBe("verified");
  });
});

// DRV-ONB-012-DEV finding #3 (Codex re-review, 2026-12-15): the
// cross-invitation binding_ref ownership check (now pass 3) previously ran
// *after* the replay cross-check (then pass 2), so a replay could still
// read its "original" sibling as verified the instant before that later
// pass invalidated it for sharing its binding_ref with a different
// invitation.
describe("DRV-ONB-012-DEV: a replay cannot stay verified against an 'original' bind that cross-invitation binding_ref reuse has already invalidated (finding #3)", () => {
  it("drops the sms->email replay to not-verified when its own original bind (inv-001) shares its binding_ref with a different invitation (inv-003)", () => {
    const bundle = buildValidBundle();
    const original = bundle.cases.find(
      (c: any) => c.case_id === "android-inv-001",
    ) as any;
    const otherBind = bundle.cases.find(
      (c: any) => c.case_id === "ios-bg-inv-003",
    ) as any;
    otherBind.binding_outcome.binding_ref =
      original.binding_outcome.binding_ref;
    const result = evaluateBundle(bundle);
    const flaggedOwners = result.report?.cases
      .filter((c: any) =>
        c.contradictions.includes("BINDING_REF_MULTIPLE_INVITATION_OWNERS"),
      )
      .map((c: any) => c.case_id);
    expect(flaggedOwners).toEqual(
      expect.arrayContaining(["android-inv-001", "ios-bg-inv-003"]),
    );
    const replayReport = result.report?.cases.find(
      (c: any) => c.case_id === "replay-inv-001",
    );
    expect(replayReport?.status).not.toBe("verified");
    expect(result.report?.scenario_coverage.replay_rejection).toBe(false);
    expect(result.ok).toBe(false);
  });

  it("produces the same result when the binding_ref copy direction is reversed (inv-003's original value copied onto inv-001 instead)", () => {
    const bundle = buildValidBundle();
    const original = bundle.cases.find(
      (c: any) => c.case_id === "android-inv-001",
    ) as any;
    const otherBind = bundle.cases.find(
      (c: any) => c.case_id === "ios-bg-inv-003",
    ) as any;
    original.binding_outcome.binding_ref =
      otherBind.binding_outcome.binding_ref;
    const result = evaluateBundle(bundle);
    const replayReport = result.report?.cases.find(
      (c: any) => c.case_id === "replay-inv-001",
    );
    expect(replayReport?.status).not.toBe("verified");
    expect(result.report?.scenario_coverage.replay_rejection).toBe(false);
    expect(result.ok).toBe(false);
  });
});

// DRV-ONB-012-DEV finding #5 (Codex re-review, 2026-12-15): a null
// replay_of_binding_ref was independently flagged as MISSING by
// evaluateCaseOwnFields *and* as a MISMATCH by the cross-case replay check
// (null !== any real binding_ref), producing a contradictory result for
// what is actually just incomplete evidence.
describe("DRV-ONB-012-DEV: a missing replay_of_binding_ref is incomplete, never also flagged as pointing at the wrong binding (finding #5)", () => {
  it("marks the replay case incomplete, not contradictory, when replay_of_binding_ref is null even though a verified original bind exists", () => {
    const bundle = buildValidBundle();
    const replayCase = bundle.cases.find(
      (c: any) => c.case_id === "replay-inv-001",
    ) as any;
    replayCase.binding_outcome.replay_of_binding_ref = null;
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "replay-inv-001",
    );
    expect(caseReport?.missing).toContain(
      "REPLAY_ORIGINAL_BINDING_REF_MISSING",
    );
    expect(caseReport?.contradictions).not.toContain(
      "REPLAY_ORIGINAL_BINDING_REF_MISMATCH",
    );
    expect(caseReport?.status).toBe("incomplete");
    expect(result.report?.scenario_coverage.replay_rejection).toBe(false);
    expect(result.ok).toBe(false);
  });

  it("still flags a genuinely wrong (non-null) replay_of_binding_ref as a mismatch, not merely incomplete", () => {
    const bundle = buildValidBundle();
    const replayCase = bundle.cases.find(
      (c: any) => c.case_id === "replay-inv-001",
    ) as any;
    replayCase.binding_outcome.replay_of_binding_ref = bindingRef("inv-004");
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "replay-inv-001",
    );
    expect(caseReport?.contradictions).toContain(
      "REPLAY_ORIGINAL_BINDING_REF_MISMATCH",
    );
    expect(caseReport?.missing).not.toContain(
      "REPLAY_ORIGINAL_BINDING_REF_MISSING",
    );
    expect(caseReport?.status).toBe("contradictory");
    expect(result.ok).toBe(false);
  });
});

// DRV-ONB-012-DEV finding #6 (Codex re-review, 2026-12-15): when a
// replay_rejection case's invitation has no sibling bind at all yet (so the
// cross-case replay check in evaluateCases never even reaches the point of
// comparing against an "original"), a non-null replay_of_binding_ref that
// names a wrong invitation entirely (or that merely satisfies
// isCompositeRefShape without matching this invitation's own prefix/suffix
// shape) was silently downgraded to just MISSING_ORIGINAL_BINDING_FOR_REPLAY
// - present but never inspected - instead of being proven wrong on its own
// terms. inv-004 here only ever has existingSessionNotReplaced's case (no
// android/iOS cold-start bind), matching that gap exactly.
describe("DRV-ONB-012-DEV: a replay's own invitation index is independently checked even when no original bind exists for it (finding #6)", () => {
  function buildBundleWithWrongOriginalReplay(
    replayOfBindingRef: unknown,
    order: "append" | "prepend",
  ) {
    const bundle = buildValidBundle();
    const extra = replayRejection("inv-004", {
      case_id: "replay-inv-004-wrong-original",
    });
    (extra as any).binding_outcome.replay_of_binding_ref = replayOfBindingRef;
    if (order === "append") {
      bundle.cases.push(extra as any);
    } else {
      bundle.cases.unshift(extra as any);
    }
    return bundle;
  }

  function assertFlaggedAsInvitationMismatch(
    replayOfBindingRef: unknown,
    order: "append" | "prepend",
  ) {
    const bundle = buildBundleWithWrongOriginalReplay(
      replayOfBindingRef,
      order,
    );
    const result = evaluateBundle(bundle, { expectedRepo: REAL_REPO });
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "replay-inv-004-wrong-original",
    );
    expect(caseReport?.contradictions).toContain(
      "REPLAY_ORIGINAL_BINDING_REF_INVITATION_MISMATCH",
    );
    expect(caseReport?.missing).not.toContain(
      "MISSING_ORIGINAL_BINDING_FOR_REPLAY",
    );
    expect(caseReport?.status).toBe("contradictory");
    expect(result.ok).toBe(false);
  }

  it("flags it when replay_of_binding_ref copies a different invitation's own binding_ref verbatim (appended last)", () => {
    assertFlaggedAsInvitationMismatch(bindingRef("inv-001"), "append");
  });

  it("flags it when replay_of_binding_ref copies a different invitation's own binding_ref verbatim (prepended first)", () => {
    assertFlaggedAsInvitationMismatch(bindingRef("inv-001"), "prepend");
  });

  it("flags it when replay_of_binding_ref is a 43-character run that matches no invitation's prefix at all (appended last)", () => {
    assertFlaggedAsInvitationMismatch("A".repeat(43), "append");
  });

  it("flags it when replay_of_binding_ref is a 43-character run that matches no invitation's prefix at all (prepended first)", () => {
    assertFlaggedAsInvitationMismatch("A".repeat(43), "prepend");
  });

  it("flags it when replay_of_binding_ref has the correct own-invitation prefix but an oversized (43-character) suffix (appended last)", () => {
    assertFlaggedAsInvitationMismatch(
      `inv-004__bind__${"A".repeat(43)}`,
      "append",
    );
  });

  it("flags it when replay_of_binding_ref has the correct own-invitation prefix but an oversized (43-character) suffix (prepended first)", () => {
    assertFlaggedAsInvitationMismatch(
      `inv-004__bind__${"A".repeat(43)}`,
      "prepend",
    );
  });

  it("still only reports missing (not contradictory) evidence when replay_of_binding_ref correctly names this case's own invitation but no original bind exists yet", () => {
    const bundle = buildBundleWithWrongOriginalReplay(
      bindingRef("inv-004"),
      "append",
    );
    const result = evaluateBundle(bundle, { expectedRepo: REAL_REPO });
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "replay-inv-004-wrong-original",
    );
    expect(caseReport?.missing).toContain(
      "MISSING_ORIGINAL_BINDING_FOR_REPLAY",
    );
    expect(caseReport?.contradictions).not.toContain(
      "REPLAY_ORIGINAL_BINDING_REF_INVITATION_MISMATCH",
    );
    expect(caseReport?.status).toBe("incomplete");
    // An extra case that is merely incomplete (not contradictory) and does
    // not erase any required scenario's own coverage must not sink the
    // whole bundle - only a genuinely wrong (contradictory) reference does.
    expect(result.ok).toBe(true);
  });

  it("accepts a correctly-shaped composite ref whose total length happens to equal a 43-character activation token's, without over-rejecting it", () => {
    // prefix "inv-004__bind__" is 15 characters; a 28-character suffix
    // brings the whole ref to exactly 43 characters - the same length as
    // ACTIVATION_TOKEN_PATTERN - while still correctly naming this case's
    // own invitation and staying within isCaseIdentifier's 42-character
    // suffix cap.
    const exactLengthRef = `inv-004__bind__${"x".repeat(28)}`;
    expect(exactLengthRef.length).toBe(43);
    const bundle = buildBundleWithWrongOriginalReplay(exactLengthRef, "append");
    const result = evaluateBundle(bundle, { expectedRepo: REAL_REPO });
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "replay-inv-004-wrong-original",
    );
    expect(caseReport?.missing).toContain(
      "MISSING_ORIGINAL_BINDING_FOR_REPLAY",
    );
    expect(caseReport?.contradictions).not.toContain(
      "REPLAY_ORIGINAL_BINDING_REF_INVITATION_MISMATCH",
    );
    expect(caseReport?.status).toBe("incomplete");
    expect(result.ok).toBe(true);
  });

  it("rejects end-to-end through the CLI, without echoing the synthetic replay_of_binding_ref value", () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "drv-onb-012-dev-finding-6-cli-"),
    );
    try {
      const wrongRef = bindingRef("inv-001");
      const bundle = buildBundleWithWrongOriginalReplay(wrongRef, "append");
      const evidencePath = path.join(tempDir, "evidence.json");
      fs.writeFileSync(evidencePath, JSON.stringify(bundle), "utf-8");

      const directResult = runDriverOnboardingAcceptanceGate({
        evidencePath,
        expectedSha: CANDIDATE_SHA,
        expectedRepo: REAL_REPO,
      });
      expect(directResult.ok).toBe(false);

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
            "--expected-repo",
            REAL_REPO,
          ],
          { encoding: "utf-8", timeout: 5000 },
        );
      } catch (err: any) {
        threw = true;
        expect(err.status).toBe(1);
        expect(err.stdout).not.toContain(wrongRef);
        expect(err.stderr).not.toContain(wrongRef);
      }
      expect(threw).toBe(true);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

// DRV-ONB-012-DEV finding #7 (Codex re-review, 2026-12-15): the same
// invitation+channel's provider-reported outcome is a single outbox row
// (driver-onboarding-outbox.repository.ts); two cases attempting the same
// (invitation_ref, channel) must never disagree on which settled outcome it
// reached, even when the fabricated case reuses the original's own
// receipt_ref verbatim (or leaves it null) - the only prior cross-case
// check (DUPLICATE_RECEIPT_FOR_INVITATION_CHANNEL) only ever fires on a
// *differing* receipt_ref, so it missed this entirely.
describe("DRV-ONB-012-DEV: the same invitation+channel's provider-reported outcome cannot disagree across cases (finding #7)", () => {
  function buildBundleWithConflictingSmsOutcome(
    receiptRefOverride: string | null | undefined,
  ) {
    const bundle = buildValidBundle();
    const extra = existingSessionNotReplaced("inv-001");
    (extra as any).case_id = "existing-inv-001-skip-conflict";
    (extra as any).channel_used = "email";
    (extra as any).channels.sms.provider_status = "skipped";
    (extra as any).channels.sms.actual_receipt = false;
    if (receiptRefOverride !== undefined) {
      (extra as any).channels.sms.receipt_ref = receiptRefOverride;
    }
    bundle.cases.push(extra as any);
    return bundle;
  }

  function assertSmsOutcomeConflictDetected(
    receiptRefOverride: string | null | undefined,
  ) {
    const bundle = buildBundleWithConflictingSmsOutcome(receiptRefOverride);
    const result = evaluateBundle(bundle, { expectedRepo: REAL_REPO });
    const flagged = new Set(
      result.report?.cases
        .filter((c: any) =>
          c.contradictions.includes(
            "PROVIDER_STATUS_MUTUALLY_EXCLUSIVE_FOR_INVITATION_CHANNEL:sms",
          ),
        )
        .map((c: any) => c.case_id),
    );
    // The original first bind, its legitimate cross-channel replay, and the
    // newly-added conflicting case all share invitation_ref "inv-001" and
    // must all three be invalidated - not just the one newly-added case.
    expect(flagged).toEqual(
      new Set([
        "android-inv-001",
        "replay-inv-001",
        "existing-inv-001-skip-conflict",
      ]),
    );
    for (const caseId of ["android-inv-001", "replay-inv-001"]) {
      const caseReport = result.report?.cases.find(
        (c: any) => c.case_id === caseId,
      );
      expect(caseReport?.status).not.toBe("verified");
    }
    expect(result.report?.scenario_coverage.replay_rejection).toBe(false);
    expect(result.ok).toBe(false);
  }

  it("detects the conflict when the fabricated case reuses the original's own sms receipt_ref verbatim", () => {
    assertSmsOutcomeConflictDetected(undefined);
  });

  it("detects the conflict even when the fabricated case's sms receipt_ref is left null", () => {
    assertSmsOutcomeConflictDetected(null);
  });

  it("does not let an independent invitation's own legitimately skipped channel affect unrelated cases", () => {
    const bundle = buildValidBundle();
    const skippedElsewhere = existingSessionNotReplaced("inv-005");
    (skippedElsewhere as any).case_id = "existing-inv-005-independent-skip";
    (skippedElsewhere as any).channel_used = "email";
    (skippedElsewhere as any).channels.sms.provider_status = "skipped";
    (skippedElsewhere as any).channels.sms.actual_receipt = false;
    bundle.cases.push(skippedElsewhere as any);
    const result = evaluateBundle(bundle, { expectedRepo: REAL_REPO });
    expect(
      result.report?.cases.some((c: any) =>
        c.contradictions.some((reason: string) =>
          reason.startsWith(
            "PROVIDER_STATUS_MUTUALLY_EXCLUSIVE_FOR_INVITATION_CHANNEL",
          ),
        ),
      ),
    ).toBe(false);
    const originalBind = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-001",
    );
    expect(originalBind?.status).toBe("verified");
  });

  it("does not treat a transitional/unknown provider_status as conflicting with an already-settled one for the same invitation+channel", () => {
    const bundle = buildValidBundle();
    const stillInFlight = existingSessionNotReplaced("inv-001");
    (stillInFlight as any).case_id = "existing-inv-001-still-sending";
    (stillInFlight as any).channel_used = "email";
    (stillInFlight as any).channels.sms.provider_status = "sending";
    (stillInFlight as any).channels.sms.actual_receipt = null;
    bundle.cases.push(stillInFlight as any);
    const result = evaluateBundle(bundle, { expectedRepo: REAL_REPO });
    expect(
      result.report?.cases.some((c: any) =>
        c.contradictions.some((reason: string) =>
          reason.startsWith(
            "PROVIDER_STATUS_MUTUALLY_EXCLUSIVE_FOR_INVITATION_CHANNEL",
          ),
        ),
      ),
    ).toBe(false);
    const originalBind = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-001",
    );
    expect(originalBind?.status).toBe("verified");
  });

  it("rejects end-to-end through the CLI", () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "drv-onb-012-dev-finding-7-cli-"),
    );
    try {
      const bundle = buildBundleWithConflictingSmsOutcome(undefined);
      const evidencePath = path.join(tempDir, "evidence.json");
      fs.writeFileSync(evidencePath, JSON.stringify(bundle), "utf-8");

      const directResult = runDriverOnboardingAcceptanceGate({
        evidencePath,
        expectedSha: CANDIDATE_SHA,
        expectedRepo: REAL_REPO,
      });
      expect(directResult.ok).toBe(false);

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
            "--expected-repo",
            REAL_REPO,
          ],
          { encoding: "utf-8", timeout: 5000 },
        );
      } catch (err: any) {
        threw = true;
        expect(err.status).toBe(1);
      }
      expect(threw).toBe(true);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

// DRV-ONB-012-DEV finding #8 (Codex re-review, 2026-12-15): an unattempted
// channel's own provider_status is still a real terminal read of its single
// outbox row - driver-onboarding-delivery.service.ts enqueues a row (and
// therefore a real settled provider_status) for an invitation+channel even
// when the evidence bundle's own `attempted` flag is false (e.g. a
// missing-Email case still queues with an empty payload and settles
// "skipped"). evaluateCases previously nulled out an unattempted channel's
// provider_status before pass 5's cross-case mutual-exclusivity check,
// letting a fabricated unattempted+"skipped" case for an invitation+channel
// another case had already proven "accepted"/"delivered" for pass straight
// through as merely excluded, instead of contradicting both.
describe("DRV-ONB-012-DEV: an unattempted channel's settled provider_status still conflicts across cases for the same invitation+channel (finding #8)", () => {
  function buildBundleWithUnattemptedSkipConflict(
    channelName: "sms" | "email",
    actualReceiptOverride: boolean | null,
  ) {
    const bundle = buildValidBundle();
    // Every case independently settles to "accepted" on the channel under
    // test, so the fix is proven against a provider_status value other than
    // the fixture's "delivered" default, not merely by coincidence.
    for (const c of bundle.cases as any[]) {
      c.channels[channelName].provider_status = "accepted";
    }
    const usedChannel = channelName === "email" ? "sms" : "email";
    const extra = existingSessionNotReplaced("inv-001");
    (extra as any).case_id = `existing-inv-001-unattempted-skip-${channelName}`;
    (extra as any).channel_used = usedChannel;
    (extra as any).channels[channelName] = {
      attempted: false,
      masked_status: "not_applicable",
      provider_status: "skipped",
      actual_receipt: actualReceiptOverride,
      receipt_ref: null,
    };
    bundle.cases.push(extra as any);
    return bundle;
  }

  function assertUnattemptedSkipConflictDetected(
    channelName: "sms" | "email",
    order: "append" | "prepend",
    actualReceiptOverride: boolean | null,
  ) {
    const bundle = buildBundleWithUnattemptedSkipConflict(
      channelName,
      actualReceiptOverride,
    );
    if (order === "prepend") {
      const extra = bundle.cases.pop();
      bundle.cases.unshift(extra as any);
    }
    const result = evaluateBundle(bundle, {
      expectedRepo: REAL_REPO,
      expectedSha: CANDIDATE_SHA,
    });
    const flagged = new Set(
      result.report?.cases
        .filter((c: any) =>
          c.contradictions.includes(
            `PROVIDER_STATUS_MUTUALLY_EXCLUSIVE_FOR_INVITATION_CHANNEL:${channelName}`,
          ),
        )
        .map((c: any) => c.case_id),
    );
    // The original first bind, its legitimate cross-channel replay, and the
    // newly-added unattempted-but-settled case all share invitation_ref
    // "inv-001" and must all three be invalidated - not just the one
    // newly-added case.
    expect(flagged).toEqual(
      new Set([
        "android-inv-001",
        "replay-inv-001",
        `existing-inv-001-unattempted-skip-${channelName}`,
      ]),
    );
    for (const caseId of ["android-inv-001", "replay-inv-001"]) {
      const caseReport = result.report?.cases.find(
        (c: any) => c.case_id === caseId,
      );
      expect(caseReport?.status).not.toBe("verified");
    }
    expect(result.report?.scenario_coverage.replay_rejection).toBe(false);
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual([]);
  }

  it("detects the conflict on email when the unattempted sibling's actual_receipt is false", () => {
    assertUnattemptedSkipConflictDetected("email", "append", false);
  });

  it("detects the conflict on email in reverse case order", () => {
    assertUnattemptedSkipConflictDetected("email", "prepend", false);
  });

  it("detects the conflict on email even when the unattempted sibling's actual_receipt is null", () => {
    assertUnattemptedSkipConflictDetected("email", "append", null);
  });

  it("detects the symmetric conflict when it is sms (the other channel) that is unattempted and skipped", () => {
    assertUnattemptedSkipConflictDetected("sms", "append", false);
  });

  it("detects the symmetric sms conflict in reverse case order", () => {
    assertUnattemptedSkipConflictDetected("sms", "prepend", false);
  });

  it("still flags the matching control where the conflicting sibling is actually attempted", () => {
    const bundle = buildValidBundle();
    for (const c of bundle.cases as any[]) {
      c.channels.email.provider_status = "accepted";
    }
    const extra = existingSessionNotReplaced("inv-001");
    (extra as any).case_id = "existing-inv-001-attempted-skip-conflict";
    (extra as any).channel_used = "sms";
    (extra as any).channels.email = {
      attempted: true,
      masked_status: "masked",
      provider_status: "skipped",
      actual_receipt: false,
      receipt_ref: receiptRef("inv-001", "email"),
    };
    bundle.cases.push(extra as any);
    const result = evaluateBundle(bundle, {
      expectedRepo: REAL_REPO,
      expectedSha: CANDIDATE_SHA,
    });
    const flagged = new Set(
      result.report?.cases
        .filter((c: any) =>
          c.contradictions.includes(
            "PROVIDER_STATUS_MUTUALLY_EXCLUSIVE_FOR_INVITATION_CHANNEL:email",
          ),
        )
        .map((c: any) => c.case_id),
    );
    expect(flagged).toEqual(
      new Set([
        "android-inv-001",
        "replay-inv-001",
        "existing-inv-001-attempted-skip-conflict",
      ]),
    );
    expect(result.ok).toBe(false);
  });

  it("does not let an independent invitation's own unattempted-and-skipped channel affect unrelated cases", () => {
    const bundle = buildValidBundle();
    const extra = existingSessionNotReplaced("inv-005");
    (extra as any).case_id = "existing-inv-005-unattempted-skip-independent";
    (extra as any).channel_used = "sms";
    (extra as any).channels.email = {
      attempted: false,
      masked_status: "not_applicable",
      provider_status: "skipped",
      actual_receipt: false,
      receipt_ref: null,
    };
    bundle.cases.push(extra as any);
    const result = evaluateBundle(bundle, {
      expectedRepo: REAL_REPO,
      expectedSha: CANDIDATE_SHA,
    });
    expect(
      result.report?.cases.some((c: any) =>
        c.contradictions.some((reason: string) =>
          reason.startsWith(
            "PROVIDER_STATUS_MUTUALLY_EXCLUSIVE_FOR_INVITATION_CHANNEL",
          ),
        ),
      ),
    ).toBe(false);
    const originalBind = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-001",
    );
    expect(originalBind?.status).toBe("verified");
  });

  it("does not treat an unattempted transitional/unknown provider_status as conflicting with an already-settled one", () => {
    const bundle = buildValidBundle();
    const extra = existingSessionNotReplaced("inv-001");
    (extra as any).case_id = "existing-inv-001-unattempted-indeterminate";
    (extra as any).channel_used = "sms";
    (extra as any).channels.email = {
      attempted: false,
      masked_status: "not_applicable",
      provider_status: "sending",
      actual_receipt: null,
      receipt_ref: null,
    };
    bundle.cases.push(extra as any);
    const result = evaluateBundle(bundle, {
      expectedRepo: REAL_REPO,
      expectedSha: CANDIDATE_SHA,
    });
    expect(
      result.report?.cases.some((c: any) =>
        c.contradictions.some((reason: string) =>
          reason.startsWith(
            "PROVIDER_STATUS_MUTUALLY_EXCLUSIVE_FOR_INVITATION_CHANNEL",
          ),
        ),
      ),
    ).toBe(false);
    const originalBind = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-001",
    );
    expect(originalBind?.status).toBe("verified");
  });

  it("the baseline bundle with every case's email settled to accepted still passes", () => {
    const bundle = buildValidBundle();
    for (const c of bundle.cases as any[]) {
      c.channels.email.provider_status = "accepted";
    }
    const result = evaluateBundle(bundle, {
      expectedRepo: REAL_REPO,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.ok).toBe(true);
    expect(result.failures).toEqual([]);
  });

  it("rejects end-to-end through the CLI", () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "drv-onb-012-dev-finding-8-cli-"),
    );
    try {
      const bundle = buildBundleWithUnattemptedSkipConflict("email", false);
      const evidencePath = path.join(tempDir, "evidence.json");
      fs.writeFileSync(evidencePath, JSON.stringify(bundle), "utf-8");

      const directResult = runDriverOnboardingAcceptanceGate({
        evidencePath,
        expectedSha: CANDIDATE_SHA,
        expectedRepo: REAL_REPO,
      });
      expect(directResult.ok).toBe(false);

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
            "--expected-repo",
            REAL_REPO,
          ],
          { encoding: "utf-8", timeout: 5000 },
        );
      } catch (err: any) {
        threw = true;
        expect(err.status).toBe(1);
      }
      expect(threw).toBe(true);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

// Codex re-review, 2026-12-15 (DRV-ONB-012-DEV finding #9): the replay
// cross-check only ever treated a sibling bind as a trustworthy "original"
// when it was fully deriveStatus === "verified" - which also requires zero
// *missing* evidence, not just zero contradictions. An unrelated missing
// field on the sibling (e.g. a null provider_status on the channel the
// replay itself never even touches) therefore silently downgraded a real,
// provably-wrong replay_of_binding_ref from a REPLAY_ORIGINAL_BINDING_REF_
// MISMATCH contradiction to a mere MISSING_ORIGINAL_BINDING_FOR_REPLAY -
// which does not fail the bundle once every required scenario is otherwise
// already covered by the base fixture.
describe("DRV-ONB-012-DEV: a replay's binding_ref mismatch cannot be masked by an unrelated missing channel on its original bind (finding #9)", () => {
  function buildMismatchBundle(corruptOriginal: (original: any) => void) {
    const bundle = buildValidBundle();
    const original = androidSmsColdStart("inv-004");
    corruptOriginal(original as any);
    const replay = replayRejection("inv-004", {
      case_id: "replay-inv-004-mismatch",
    });
    (replay as any).binding_outcome.replay_of_binding_ref =
      bindingRef("inv-004") + "-other";
    bundle.cases.push(original as any, replay as any);
    return bundle;
  }

  function assertMismatchDetected(
    corruptOriginal: (original: any) => void,
    order: "append" | "prepend",
  ) {
    const bundle = buildMismatchBundle(corruptOriginal);
    if (order === "prepend") {
      const replay = bundle.cases.pop();
      const original = bundle.cases.pop();
      bundle.cases.unshift(replay as any, original as any);
    }
    const result = evaluateBundle(bundle, { expectedRepo: REAL_REPO });
    const replayReport = result.report?.cases.find(
      (c: any) => c.case_id === "replay-inv-004-mismatch",
    );
    expect(replayReport?.contradictions).toContain(
      "REPLAY_ORIGINAL_BINDING_REF_MISMATCH",
    );
    expect(replayReport?.missing).not.toContain(
      "MISSING_ORIGINAL_BINDING_FOR_REPLAY",
    );
    expect(result.ok).toBe(false);
  }

  it("flags the mismatch when the original bind is fully attested (append order)", () => {
    assertMismatchDetected(() => {}, "append");
  });

  it("flags the mismatch when the original bind is fully attested (prepend order)", () => {
    assertMismatchDetected(() => {}, "prepend");
  });

  it("still flags the mismatch when the original bind's email provider_status is missing (append order)", () => {
    assertMismatchDetected((original) => {
      original.channels.email.provider_status = null;
    }, "append");
  });

  it("still flags the mismatch when the original bind's email provider_status is missing (prepend order)", () => {
    assertMismatchDetected((original) => {
      original.channels.email.provider_status = null;
    }, "prepend");
  });

  it("still flags the mismatch when the original bind's email receipt_ref is missing (append order)", () => {
    assertMismatchDetected((original) => {
      original.channels.email.receipt_ref = null;
    }, "append");
  });

  it("still flags the mismatch when the original bind's email receipt_ref is missing (prepend order)", () => {
    assertMismatchDetected((original) => {
      original.channels.email.receipt_ref = null;
    }, "prepend");
  });

  it("flags both replay cases when no original bind exists at all and they name two different binding refs", () => {
    const bundle = buildValidBundle();
    const replayA = replayRejection("inv-004", {
      case_id: "replay-inv-004-a",
    });
    (replayA as any).binding_outcome.replay_of_binding_ref =
      bindingRef("inv-004");
    const replayB = replayRejection("inv-004", {
      case_id: "replay-inv-004-b",
    });
    (replayB as any).binding_outcome.replay_of_binding_ref =
      bindingRef("inv-004") + "-other";
    bundle.cases.push(replayA as any, replayB as any);
    const result = evaluateBundle(bundle, { expectedRepo: REAL_REPO });
    for (const caseId of ["replay-inv-004-a", "replay-inv-004-b"]) {
      const caseReport = result.report?.cases.find(
        (c: any) => c.case_id === caseId,
      );
      expect(caseReport?.contradictions).toContain(
        "REPLAY_ORIGINAL_BINDING_REF_MISMATCH",
      );
      expect(caseReport?.missing).not.toContain(
        "MISSING_ORIGINAL_BINDING_FOR_REPLAY",
      );
    }
    expect(result.ok).toBe(false);
  });

  it("accepts the unmodified baseline bundle", () => {
    const result = evaluateBundle(buildValidBundle(), {
      expectedRepo: REAL_REPO,
    });
    expect(result.ok).toBe(true);
  });

  it("rejects end-to-end through the CLI without echoing the synthetic replay_of_binding_ref value", () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "drv-onb-012-dev-finding-9-cli-"),
    );
    try {
      const bundle = buildMismatchBundle((original) => {
        original.channels.email.provider_status = null;
      });
      const evidencePath = path.join(tempDir, "evidence.json");
      fs.writeFileSync(evidencePath, JSON.stringify(bundle), "utf-8");

      const directResult = runDriverOnboardingAcceptanceGate({
        evidencePath,
        expectedSha: CANDIDATE_SHA,
        expectedRepo: REAL_REPO,
      });
      expect(directResult.ok).toBe(false);

      let threw = false;
      let output = "";
      try {
        output = execFileSync(
          process.execPath,
          [
            SCRIPT_PATH,
            "--evidence",
            evidencePath,
            "--expected-sha",
            CANDIDATE_SHA,
            "--expected-repo",
            REAL_REPO,
          ],
          { encoding: "utf-8", timeout: 5000 },
        );
      } catch (err: any) {
        threw = true;
        expect(err.status).toBe(1);
        output = `${err.stdout ?? ""}${err.stderr ?? ""}`;
      }
      expect(threw).toBe(true);
      expect(output).not.toContain(`${bindingRef("inv-004")}-other`);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

// Codex re-review, 2026-12-15 (DRV-ONB-012-DEV finding #10): a single
// outbox row (driver-onboarding-outbox.repository.ts's
// fleet.driver_onboarding_deliveries, V0142) cannot simultaneously belong to
// a drill-number flow (.github/workflows/deploy-dev.yml's development drill
// number, for which driver-onboarding-transport.ts skips the SMS send
// entirely) and a real controlled-recipient delivery for the same
// invitation+channel. Pass 2 (receipt_ref) and pass 5 (provider_status) only
// ever compared *values* for divergence; when a fabricated drill-labeled
// case reused a real sibling's identical receipt_ref/provider_status
// verbatim, neither check fired, so the drill exclusion only ever removed
// the one newly-added case while the real first bind and its replay stayed
// "verified".
describe("DRV-ONB-012-DEV: a drill-number case cannot silently reuse a real sibling's receipt or provider outcome for the same invitation+channel (finding #10)", () => {
  function buildReceiptConflictBundle(order: "append" | "prepend") {
    const bundle = buildValidBundle();
    // Duplicate of bundle.cases[3] (replayRejection("inv-001")): same
    // invitation, same sms/email receipt_ref by construction, only case_id
    // and test_type differ.
    const drillCase = replayRejection("inv-001", {
      case_id: "extra",
      test_type: "drill",
    });
    if (order === "append") {
      bundle.cases.push(drillCase as any);
    } else {
      bundle.cases.unshift(drillCase as any);
    }
    return bundle;
  }

  function assertReceiptConflictDetected(order: "append" | "prepend") {
    const bundle = buildReceiptConflictBundle(order);
    const result = evaluateBundle(bundle, { expectedRepo: REAL_REPO });
    for (const caseId of ["android-inv-001", "replay-inv-001", "extra"]) {
      const caseReport = result.report?.cases.find(
        (c: any) => c.case_id === caseId,
      );
      expect(
        caseReport?.contradictions.some((reason: string) =>
          reason.startsWith("DRILL_NUMBER_RECEIPT_CONFLICT"),
        ),
      ).toBe(true);
      expect(caseReport?.status).toBe("contradictory");
    }
    expect(result.ok).toBe(false);
  }

  it("flags the real first bind and its replay when a drill-labeled duplicate reuses their exact inv-001 receipt (append order)", () => {
    assertReceiptConflictDetected("append");
  });

  it("flags the real first bind and its replay when a drill-labeled duplicate reuses their exact inv-001 receipt (prepend order)", () => {
    assertReceiptConflictDetected("prepend");
  });

  it("flags the conflict via the settled provider_status check even when it is only existing_session_not_replaced reusing the email receipt", () => {
    const bundle = buildValidBundle();
    const drillCase = existingSessionNotReplaced("inv-001", {
      case_id: "existing-inv-001-drill-email",
      channel_used: "email",
      test_type: "drill",
    });
    bundle.cases.push(drillCase as any);
    const result = evaluateBundle(bundle, { expectedRepo: REAL_REPO });
    for (const caseId of [
      "android-inv-001",
      "replay-inv-001",
      "existing-inv-001-drill-email",
    ]) {
      const caseReport = result.report?.cases.find(
        (c: any) => c.case_id === caseId,
      );
      expect(
        caseReport?.contradictions.some(
          (reason: string) =>
            reason.startsWith("DRILL_NUMBER_RECEIPT_CONFLICT") ||
            reason.startsWith("DRILL_NUMBER_PROVIDER_STATUS_CONFLICT"),
        ),
      ).toBe(true);
    }
    expect(result.ok).toBe(false);
  });

  it("does not flag a legitimate same-invitation real replay that is not a drill number", () => {
    const result = evaluateBundle(buildValidBundle(), {
      expectedRepo: REAL_REPO,
    });
    expect(
      result.report?.cases.some((c: any) =>
        c.contradictions.some(
          (reason: string) =>
            reason.startsWith("DRILL_NUMBER_RECEIPT_CONFLICT") ||
            reason.startsWith("DRILL_NUMBER_PROVIDER_STATUS_CONFLICT"),
        ),
      ),
    ).toBe(false);
    expect(result.ok).toBe(true);
  });

  it("still only excludes an independent drill invitation (inv-005) that shares no receipt with any real case", () => {
    const bundle = buildValidBundle();
    const drillCase = androidSmsColdStart("inv-005");
    (drillCase as any).test_type = "drill";
    bundle.cases.push(drillCase as any);
    const result = evaluateBundle(bundle, { expectedRepo: REAL_REPO });
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-005",
    );
    expect(caseReport?.status).toBe("excluded");
    expect(caseReport?.exclusions).toContain("DRILL_NUMBER_EXCLUDED");
    expect(
      caseReport?.contradictions.some(
        (reason: string) =>
          reason.startsWith("DRILL_NUMBER_RECEIPT_CONFLICT") ||
          reason.startsWith("DRILL_NUMBER_PROVIDER_STATUS_CONFLICT"),
      ),
    ).toBe(false);
    const originalBind = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-001",
    );
    expect(originalBind?.status).toBe("verified");
    expect(result.ok).toBe(true);
  });

  it("rejects end-to-end through the CLI", () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "drv-onb-012-dev-finding-10-cli-"),
    );
    try {
      const bundle = buildReceiptConflictBundle("append");
      const evidencePath = path.join(tempDir, "evidence.json");
      fs.writeFileSync(evidencePath, JSON.stringify(bundle), "utf-8");

      const directResult = runDriverOnboardingAcceptanceGate({
        evidencePath,
        expectedSha: CANDIDATE_SHA,
        expectedRepo: REAL_REPO,
      });
      expect(directResult.ok).toBe(false);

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
            "--expected-repo",
            REAL_REPO,
          ],
          { encoding: "utf-8", timeout: 5000 },
        );
      } catch (err: any) {
        threw = true;
        expect(err.status).toBe(1);
      }
      expect(threw).toBe(true);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

// Codex re-review, 2026-12-15 (DRV-ONB-012-DEV finding #11): finding #10's
// fix only ever compared receipt_ref/provider_status *values* across a
// same-invitation+channel group, so it never fires when a fabricated
// drill-labeled sibling leaves every one of those four fields null for
// both channels - it simply never enters either comparison group. The
// underlying conflict (one invitation fixed to a single phone number,
// therefore a single test_type, for its entire lifetime) is provable from
// invitation_ref and test_type alone, independent of whether either side's
// receipt_ref/provider_status fields are even populated.
describe("DRV-ONB-012-DEV: a same-invitation drill/real test_type conflict cannot be masked by leaving receipt_ref and provider_status null (finding #11)", () => {
  function nullReceiptAndProviderStatus(c: any) {
    for (const name of ["sms", "email"]) {
      c.channels[name].receipt_ref = null;
      c.channels[name].provider_status = null;
    }
  }

  function buildReplayVariantBundle(order: "append" | "prepend") {
    const bundle = buildValidBundle();
    const drillCase = replayRejection("inv-001", {
      case_id: "extra",
      test_type: "drill",
    });
    nullReceiptAndProviderStatus(drillCase);
    if (order === "append") {
      bundle.cases.push(drillCase as any);
    } else {
      bundle.cases.unshift(drillCase as any);
    }
    return bundle;
  }

  function buildExistingSessionVariantBundle(order: "append" | "prepend") {
    const bundle = buildValidBundle();
    const drillCase = existingSessionNotReplaced("inv-001", {
      case_id: "extra",
      test_type: "drill",
      channel_used: "email",
    });
    nullReceiptAndProviderStatus(drillCase);
    if (order === "append") {
      bundle.cases.push(drillCase as any);
    } else {
      bundle.cases.unshift(drillCase as any);
    }
    return bundle;
  }

  function assertInvitationConflictDetected(
    bundle: ReturnType<typeof buildValidBundle>,
  ) {
    const result = evaluateBundle(bundle, { expectedRepo: REAL_REPO });
    for (const caseId of ["android-inv-001", "replay-inv-001", "extra"]) {
      const caseReport = result.report?.cases.find(
        (c: any) => c.case_id === caseId,
      );
      expect(caseReport?.contradictions).toContain(
        "DRILL_NUMBER_INVITATION_TEST_TYPE_CONFLICT",
      );
      expect(caseReport?.status).toBe("contradictory");
    }
    expect(result.ok).toBe(false);
  }

  it("flags the conflict when the drill duplicate is a replay_rejection copy with every receipt/provider-status field null (append order)", () => {
    assertInvitationConflictDetected(buildReplayVariantBundle("append"));
  });

  it("flags the conflict when the drill duplicate is a replay_rejection copy with every receipt/provider-status field null (prepend order)", () => {
    assertInvitationConflictDetected(buildReplayVariantBundle("prepend"));
  });

  it("flags the conflict when the drill duplicate is an existing_session_not_replaced copy with every receipt/provider-status field null (append order)", () => {
    assertInvitationConflictDetected(
      buildExistingSessionVariantBundle("append"),
    );
  });

  it("flags the conflict when the drill duplicate is an existing_session_not_replaced copy with every receipt/provider-status field null (prepend order)", () => {
    assertInvitationConflictDetected(
      buildExistingSessionVariantBundle("prepend"),
    );
  });

  it("does not flag a legitimate same-invitation real replay that is not a drill number", () => {
    const result = evaluateBundle(buildValidBundle(), {
      expectedRepo: REAL_REPO,
    });
    expect(
      result.report?.cases.some((c: any) =>
        c.contradictions.includes("DRILL_NUMBER_INVITATION_TEST_TYPE_CONFLICT"),
      ),
    ).toBe(false);
    expect(result.ok).toBe(true);
  });

  it("still only excludes an independent drill invitation (inv-005) that shares no invitation_ref with any real case", () => {
    const bundle = buildValidBundle();
    const drillCase = androidSmsColdStart("inv-005");
    (drillCase as any).test_type = "drill";
    bundle.cases.push(drillCase as any);
    const result = evaluateBundle(bundle, { expectedRepo: REAL_REPO });
    const caseReport = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-005",
    );
    expect(caseReport?.status).toBe("excluded");
    expect(caseReport?.contradictions).not.toContain(
      "DRILL_NUMBER_INVITATION_TEST_TYPE_CONFLICT",
    );
    const originalBind = result.report?.cases.find(
      (c: any) => c.case_id === "android-inv-001",
    );
    expect(originalBind?.status).toBe("verified");
    expect(result.ok).toBe(true);
  });

  it("rejects end-to-end through the CLI without echoing synthetic evidence values", () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "drv-onb-012-dev-finding-11-cli-"),
    );
    try {
      const bundle = buildReplayVariantBundle("append");
      const evidencePath = path.join(tempDir, "evidence.json");
      fs.writeFileSync(evidencePath, JSON.stringify(bundle), "utf-8");

      const directResult = runDriverOnboardingAcceptanceGate({
        evidencePath,
        expectedSha: CANDIDATE_SHA,
        expectedRepo: REAL_REPO,
      });
      expect(directResult.ok).toBe(false);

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
            "--expected-repo",
            REAL_REPO,
          ],
          { encoding: "utf-8", timeout: 5000 },
        );
      } catch (err: any) {
        threw = true;
        expect(err.status).toBe(1);
      }
      expect(threw).toBe(true);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("DRV-ONB-012-DEV: real-device scenario fields cannot be swapped or dropped", () => {
  it("flags a background-return case whose channel_used does not match the scenario's channel", () => {
    const bundle = buildValidBundle();
    const bgCase = bundle.cases.find(
      (c: any) => c.scenario === "ios_email_background_return",
    ) as any;
    bgCase.channel_used = "sms";
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.scenario === "ios_email_background_return",
    );
    expect(caseReport?.missing).toContain("CHANNEL_USED_MISMATCH");
    expect(result.report?.missing_scenarios).toContain(
      "ios_email_background_return",
    );
    expect(result.ok).toBe(false);
  });

  it("marks an existing-session case incomplete when it does not record which channel's link was clicked", () => {
    const bundle = buildValidBundle();
    const existingCase = bundle.cases.find(
      (c: any) => c.scenario === "existing_session_not_replaced",
    ) as any;
    existingCase.channel_used = null;
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.scenario === "existing_session_not_replaced",
    );
    expect(caseReport?.missing).toContain(
      "EXISTING_SESSION_CHANNEL_USED_MISSING",
    );
    expect(result.ok).toBe(false);
  });

  it("marks an existing-session case incomplete when no channel click was actually attempted", () => {
    const bundle = buildValidBundle();
    const existingCase = bundle.cases.find(
      (c: any) => c.scenario === "existing_session_not_replaced",
    ) as any;
    existingCase.channels.sms.attempted = false;
    existingCase.channels.sms.actual_receipt = null;
    existingCase.channels.sms.masked_status = "not_applicable";
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.scenario === "existing_session_not_replaced",
    );
    expect(caseReport?.missing).toContain("EXISTING_SESSION_NOT_ATTEMPTED");
    expect(result.ok).toBe(false);
  });

  it("marks an existing-session case incomplete when both sides never attempted and never received anything", () => {
    const bundle = buildValidBundle();
    const existingCase = bundle.cases.find(
      (c: any) => c.scenario === "existing_session_not_replaced",
    ) as any;
    existingCase.channel_used = null;
    for (const name of ["sms", "email"]) {
      existingCase.channels[name].attempted = false;
      existingCase.channels[name].actual_receipt = null;
      existingCase.channels[name].masked_status = "not_applicable";
      existingCase.channels[name].provider_status = null;
    }
    const result = evaluateBundle(bundle);
    const caseReport = result.report?.cases.find(
      (c: any) => c.scenario === "existing_session_not_replaced",
    );
    expect(caseReport?.missing).toContain(
      "EXISTING_SESSION_CHANNEL_USED_MISSING",
    );
    expect(result.ok).toBe(false);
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

  it("fails closed end-to-end when --expected-sha is omitted and git cannot resolve HEAD", () => {
    const evidencePath = writeEvidence(buildValidBundle());
    const nonGitDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "drv-onb-012-dev-no-git-gate-"),
    );
    try {
      const result = runDriverOnboardingAcceptanceGate({
        evidencePath,
        repoRoot: nonGitDir,
      });
      expect(result.ok).toBe(false);
      expect(result.failures).toContain("EXPECTED_SHA_UNRESOLVABLE");
      expect(result.report).toBeNull();
    } finally {
      fs.rmSync(nonGitDir, { recursive: true, force: true });
    }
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
    // The all-digit phone number also trivially contains a run of six
    // consecutive digits, so SIX_DIGIT_CODE legitimately fires alongside
    // PHONE_NUMBER now that the boundary-anchored six-digit check (easily
    // defeated by gluing a code onto an alnum prefix) was replaced with a
    // plain substring test.
    expect(result.failures).toEqual(
      expect.arrayContaining([
        "SENSITIVE_CONTENT_REJECTED:PHONE_NUMBER",
        "SENSITIVE_CONTENT_REJECTED:SIX_DIGIT_CODE",
      ]),
    );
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

  it("rejects the real activation-link shape, which uses a URL fragment rather than a query string", () => {
    // apps/api/.../driver-onboarding-transport.ts puts the token after `#`,
    // not `?`/`&`, specifically to keep it out of ordinary link scanners.
    const bundle = buildValidBundle();
    const syntheticToken = "A".repeat(43);
    (bundle.shared_dev_deploy as any).run_url =
      `https://api.smarttransport.tw/driver-activate#token=${syntheticToken}`;
    const evidencePath = writeEvidence(bundle);
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual([
      "SENSITIVE_CONTENT_REJECTED:ACTIVATION_LINK",
    ]);
    expect(result.report).toBeNull();
    for (const failure of result.failures) {
      expect(failure).not.toContain(syntheticToken);
    }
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

  it("rejects a six-digit code disguised with a prefix, without echoing it back", () => {
    const bundle = buildValidBundle();
    (bundle.cases[0] as any).case_id = "code-000000";
    const evidencePath = writeEvidence(bundle);
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual([
      "SENSITIVE_CONTENT_REJECTED:SIX_DIGIT_CODE",
    ]);
    expect(result.report).toBeNull();
    for (const failure of result.failures) {
      expect(failure).not.toContain("code-000000");
      expect(failure).not.toContain("000000");
    }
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

  it("rejects a phone number disguised with 4-3-3 hyphen grouping, without echoing it back", () => {
    // apps/api/src/common/driver-onboarding-contact.ts's
    // normalizeDriverOnboardingMobile strips the same `[ -]` separators
    // before matching, so this grouped display form is the same raw number.
    const bundle = buildValidBundle();
    (bundle.cases[0] as any).invitation_ref = "0912-345-678";
    const evidencePath = writeEvidence(bundle);
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual([
      "SENSITIVE_CONTENT_REJECTED:PHONE_NUMBER",
    ]);
    for (const failure of result.failures) {
      expect(failure).not.toContain("0912-345-678");
    }
  });

  it("does not false-positive-reject a full candidate SHA whose hex digits incidentally contain a phone-shaped run", () => {
    // 129c477d9a5257bfd49511c4f09619121590cb51 contains "0961912159" at
    // position 25, which standing alone matches PHONE_NUMBER - a strict,
    // already-validated 40-hex-character SHA must not be rejected for it.
    const collidingSha = "129c477d9a5257bfd49511c4f09619121590cb51";
    expect(isFullSha(collidingSha)).toBe(true);
    const bundle = JSON.parse(
      JSON.stringify(buildValidBundle())
        .split(CANDIDATE_SHA)
        .join(collidingSha),
    );
    const evidencePath = writeEvidence(bundle);
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: collidingSha,
    });
    expect(result.failures).not.toContain(
      "SENSITIVE_CONTENT_REJECTED:PHONE_NUMBER",
    );
    expect(result.ok).toBe(true);
  });

  it("does not false-positive-reject a GitHub Actions run URL whose run id incidentally contains a phone-shaped digit run", () => {
    const bundle = buildValidBundle();
    (bundle.shared_dev_deploy as any).run_url =
      `https://github.com/${REAL_REPO}/actions/runs/0988888888`;
    (bundle.operational_acceptance as any).run_url =
      `https://github.com/${REAL_REPO}/actions/runs/0988888888`;
    const evidencePath = writeEvidence(bundle);
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.failures).not.toContain(
      "SENSITIVE_CONTENT_REJECTED:PHONE_NUMBER",
    );
    expect(result.ok).toBe(true);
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

  // Reviewer-identified gap: scanParsedTree used to exempt
  // PHONE_NUMBER/SIX_DIGIT_CODE purely because a value *looked like* a full
  // SHA or GitHub Actions run URL (isStrictFormatValue), regardless of
  // which field actually held it - so a free-text identifier field crafted
  // to resemble a SHA inherited that exemption for free.
  it("rejects a case_id that borrows a full-SHA shape to smuggle an embedded phone number past the value-based exemption", () => {
    const bundle = buildValidBundle();
    // Exactly 40 lowercase hex characters - matches isFullSha's own shape -
    // but lives in case_id, not any of the bundle's actual SHA fields, and
    // embeds "09" + eight zeros, itself a phone-number-shaped run.
    const disguised = "a".repeat(30) + "09" + "0".repeat(8);
    expect(disguised).toHaveLength(40);
    expect(isFullSha(disguised)).toBe(true);
    (bundle.cases[0] as any).case_id = disguised;
    const evidencePath = writeEvidence(bundle);
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual(
      expect.arrayContaining(["SENSITIVE_CONTENT_REJECTED:PHONE_NUMBER"]),
    );
    expect(result.report).toBeNull();
    for (const failure of result.failures) {
      expect(failure).not.toContain(disguised);
    }
  });

  it("rejects a six-digit code glued directly onto an alnum prefix with no separator at all", () => {
    const bundle = buildValidBundle();
    (bundle.cases[0] as any).case_id = "code000000";
    const evidencePath = writeEvidence(bundle);
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual([
      "SENSITIVE_CONTENT_REJECTED:SIX_DIGIT_CODE",
    ]);
    expect(result.report).toBeNull();
    for (const failure of result.failures) {
      expect(failure).not.toContain("code000000");
      expect(failure).not.toContain("000000");
    }
  });

  it("does not false-positive-reject a legitimate composite receipt_ref that happens to be exactly 43 characters long", () => {
    // "inv-002__email__" (16 chars) + 27 "x"s = 43 chars total - the exact
    // length of a real activation token, purely because the ref's own
    // invitation/channel prefix shares the same character alphabet as the
    // token. This must not be misread as a smuggled token.
    const bundle = buildValidBundle();
    const suffix = "x".repeat(27);
    const sharedRef = `inv-002__email__${suffix}`;
    expect(sharedRef).toHaveLength(43);
    // cases[1] (iosEmailColdStart) and cases[5] (the inv-002 email->sms
    // replay) both attempt inv-002's email channel and must therefore share
    // the exact same receipt_ref (one outbox row per invitation+channel) -
    // update both, or the mismatch would itself be flagged as
    // DUPLICATE_RECEIPT_FOR_INVITATION_CHANNEL, unrelated to what this test
    // is actually exercising.
    (bundle.cases[1] as any).channels.email.receipt_ref = sharedRef;
    (bundle.cases[5] as any).channels.email.receipt_ref = sharedRef;
    const evidencePath = writeEvidence(bundle);
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.failures).not.toContain(
      "SENSITIVE_CONTENT_REJECTED:ACTIVATION_TOKEN",
    );
    expect(result.ok).toBe(true);
  });
});

describe("DRV-ONB-012-DEV: a same-object duplicate JSON key must be rejected, not silently resolved by JSON.parse's own last-value-wins behavior (2026-12-15 P1 finding)", () => {
  const tempDir = path.join(os.tmpdir(), "drv-onb-012-dev-duplicate-key-tests");

  beforeEach(() => {
    fs.mkdirSync(tempDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function writeEvidence(text: string) {
    const evidencePath = path.join(
      tempDir,
      `evidence-${Date.now()}-${Math.random()}.json`,
    );
    fs.writeFileSync(evidencePath, text, "utf-8");
    return evidencePath;
  }

  function rawValidBundle() {
    return JSON.stringify(buildValidBundle());
  }

  it("sanity: the baseline bundle serializes with the exact literal keys/values these tests tamper with", () => {
    const raw = rawValidBundle();
    expect(raw).toContain(`"case_id":"android-inv-001"`);
    expect(raw).toContain(`"existing_session_preserved":true`);
    expect(raw).toContain(`"provider_status":"delivered"`);
  });

  it("rejects a duplicate case_id where a synthetic six-digit-code-shaped occurrence would otherwise be discarded by JSON.parse in favor of the legitimate one", () => {
    const raw = rawValidBundle();
    const tampered = raw.replace(
      `"case_id":"android-inv-001"`,
      `"case_id":"000000","case_id":"android-inv-001"`,
    );
    // Confirms this really does exercise the "earlier value overwritten
    // before anything downstream can see it" gap, not some other failure:
    // JSON.parse alone keeps only the second occurrence here.
    expect(JSON.parse(tampered).cases[0].case_id).toBe("android-inv-001");
    const evidencePath = writeEvidence(tampered);
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual(["EVIDENCE_DUPLICATE_OBJECT_KEY"]);
    expect(result.report).toBeNull();
  });

  it("rejects a duplicate existing_session_preserved where an explicit false (session replaced) occurrence would otherwise be discarded in favor of a passing true", () => {
    const raw = rawValidBundle();
    const tampered = raw.replace(
      `"existing_session_preserved":true`,
      `"existing_session_preserved":false,"existing_session_preserved":true`,
    );
    expect(
      JSON.parse(tampered).cases.find(
        (c: any) => c.scenario === "existing_session_not_replaced",
      ).binding_outcome.existing_session_preserved,
    ).toBe(true);
    const evidencePath = writeEvidence(tampered);
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual(["EVIDENCE_DUPLICATE_OBJECT_KEY"]);
    expect(result.report).toBeNull();
  });

  it("rejects a duplicate channel provider_status where a skipped (not-delivered) occurrence would otherwise be discarded in favor of a passing delivered", () => {
    const raw = rawValidBundle();
    const tampered = raw.replace(
      `"provider_status":"delivered"`,
      `"provider_status":"skipped","provider_status":"delivered"`,
    );
    const evidencePath = writeEvidence(tampered);
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual(["EVIDENCE_DUPLICATE_OBJECT_KEY"]);
    expect(result.report).toBeNull();
  });

  it("rejects the same case_id duplicate even when the discarded occurrence's key is written with an equivalent Unicode escape", () => {
    const raw = rawValidBundle();
    // "case_id" decodes to the same key as the literal "case_id" - the
    // duplicate must be caught by decoded key identity, not raw text form.
    const tampered = raw.replace(
      `"case_id":"android-inv-001"`,
      `"\\u0063ase_id":"000000","case_id":"android-inv-001"`,
    );
    expect(JSON.parse(tampered).cases[0].case_id).toBe("android-inv-001");
    const evidencePath = writeEvidence(tampered);
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual(["EVIDENCE_DUPLICATE_OBJECT_KEY"]);
  });

  it("rejects a duplicate key regardless of order - including when the problem value is the one JSON.parse actually keeps", () => {
    // Same ambiguity, reversed: once any key was duplicated inside one
    // object, the bundle cannot be trusted no matter which value "wins".
    const raw = rawValidBundle();
    const tampered = raw.replace(
      `"provider_status":"delivered"`,
      `"provider_status":"delivered","provider_status":"skipped"`,
    );
    expect(JSON.parse(tampered).cases[0].channels.sms.provider_status).toBe(
      "skipped",
    );
    const evidencePath = writeEvidence(tampered);
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual(["EVIDENCE_DUPLICATE_OBJECT_KEY"]);
  });

  it("rejects a duplicate key nested two levels deep (cases[*].channels.email) the same way as a top-level duplicate", () => {
    const raw = rawValidBundle();
    const emailStatusNeedle = `"email":{"attempted":true,"masked_status":"masked","provider_status":"delivered"`;
    expect(raw).toContain(emailStatusNeedle);
    const tampered = raw.replace(
      emailStatusNeedle,
      `"email":{"attempted":true,"masked_status":"masked","provider_status":"skipped","provider_status":"delivered"`,
    );
    const evidencePath = writeEvidence(tampered);
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual(["EVIDENCE_DUPLICATE_OBJECT_KEY"]);
  });

  it("does not reject the same key name legitimately reused across different sibling/nested objects", () => {
    // Every one of the 6 case objects has its own "case_id" key, both
    // channels of every case have their own "provider_status" key, and both
    // signing_artifacts.android/ios have their own "build_ref" key - none of
    // that is a same-object duplicate and must still pass untouched.
    const evidencePath = writeEvidence(rawValidBundle());
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.failures).not.toContain("EVIDENCE_DUPLICATE_OBJECT_KEY");
    expect(result.ok).toBe(true);
  });

  it("still rejects a non-duplicated, unambiguous bad value for its usual, unrelated reason (no duplicate-key regression)", () => {
    const bundle = buildValidBundle();
    (bundle.cases[0] as any).channels.sms.provider_status = "skipped";
    const evidencePath = writeEvidence(JSON.stringify(bundle));
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.ok).toBe(false);
    expect(result.failures).not.toContain("EVIDENCE_DUPLICATE_OBJECT_KEY");
  });

  it("still rejects the same single (non-duplicated) bad value when it is instead the sole survivor at the duplicated field's last position", () => {
    // Control: moving the bad value to the position JSON.parse would have
    // kept anyway (no duplicate at all) must still be rejected - by the
    // gate's existing checks, not by EVIDENCE_DUPLICATE_OBJECT_KEY.
    const raw = rawValidBundle();
    const tampered = raw.replace(
      `"provider_status":"delivered"`,
      `"provider_status":"skipped"`,
    );
    const evidencePath = writeEvidence(tampered);
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.ok).toBe(false);
    expect(result.failures).not.toContain("EVIDENCE_DUPLICATE_OBJECT_KEY");
  });

  it("rejects the duplicate case_id end-to-end through the CLI, without echoing the discarded value", () => {
    const raw = rawValidBundle();
    const tampered = raw.replace(
      `"case_id":"android-inv-001"`,
      `"case_id":"000000","case_id":"android-inv-001"`,
    );
    const evidencePath = writeEvidence(tampered);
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
      expect(err.stderr).toContain("EVIDENCE_DUPLICATE_OBJECT_KEY");
      expect(err.stdout).not.toContain("000000");
      expect(err.stderr).not.toContain("000000");
    }
    expect(threw).toBe(true);
  });

  it("fails closed (no false 'no duplicate' result) on malformed JSON the scanner's own tokenizer cannot parse, deferring to JSON.parse's EVIDENCE_INVALID_JSON", () => {
    const evidencePath = writeEvidence("{ not valid json");
    const result = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toContain("EVIDENCE_INVALID_JSON");
    expect(result.failures).not.toContain("EVIDENCE_DUPLICATE_OBJECT_KEY");
  });
});

describe("DRV-ONB-012-DEV: build artifact references cannot embed a disguised token/session shape either", () => {
  it("rejects a signing artifact build_ref built from an innocuous prefix plus a full 43-character activation-token-shaped run", () => {
    const bundle = buildValidBundle();
    (bundle.signing_artifacts as any).ios.build_ref =
      "release-" + "A".repeat(43);
    expect(validateProvenance(bundle)).toContain(
      "SIGNING_ARTIFACT_BUILD_REF_INVALID:ios",
    );
  });

  it("rejects a signing artifact build_ref built from an innocuous prefix plus a drvrefresh_<32-hex> session-token-shaped run", () => {
    const bundle = buildValidBundle();
    (bundle.signing_artifacts as any).ios.build_ref =
      "release-drvrefresh_" + "a".repeat(32);
    expect(validateProvenance(bundle)).toContain(
      "SIGNING_ARTIFACT_BUILD_REF_INVALID:ios",
    );
  });

  it("rejects a case's expected_build_ref built the same disguised way", () => {
    const bundle = buildValidBundle();
    (bundle.cases[1] as any).expected_build_ref = "release-" + "A".repeat(43);
    const { failures } = evaluateCases(
      bundle.cases as any,
      CANDIDATE_SHA,
      bundle.signing_artifacts as any,
    );
    expect(failures).toContain("CASE_SHAPE_INVALID:1");
  });

  it("still accepts a realistic, short build_ref", () => {
    const bundle = buildValidBundle();
    expect(validateProvenance(bundle, { expectedRepo: REAL_REPO })).toEqual([]);
  });
});

describe("DRV-ONB-012-DEV: identifier fields cannot embed a disguised token/session shape behind a prefix", () => {
  // A boundary-anchored regex alone cannot tell a 43-character activation
  // token (or a `drvrefresh_<32-hex>` session token shape) apart from one
  // with a "case-" prefix glued on, since "-" is itself part of both
  // alphabets: the prefix just extends the same unbroken run. Capping
  // case_id/invitation_ref strictly below 43 characters (isCaseIdentifier)
  // makes embedding either shape structurally impossible regardless of
  // prefix length, instead of relying on that regex.
  const tempDir = path.join(
    os.tmpdir(),
    "drv-onb-012-dev-identifier-cli-tests",
  );

  beforeEach(() => {
    fs.mkdirSync(tempDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function assertRejectedAndNotEchoed(disguisedCaseId: string) {
    const bundle = buildValidBundle();
    (bundle.cases[0] as any).case_id = disguisedCaseId;
    const evidencePath = path.join(
      tempDir,
      `evidence-${Date.now()}-${Math.random()}.json`,
    );
    fs.writeFileSync(evidencePath, JSON.stringify(bundle), "utf-8");

    const directResult = runDriverOnboardingAcceptanceGate({
      evidencePath,
      expectedSha: CANDIDATE_SHA,
    });
    expect(directResult.ok).toBe(false);
    expect(directResult.failures).toContain("CASE_SHAPE_INVALID:0");
    const caseReport = directResult.report?.cases[0];
    expect(caseReport?.case_id).toBeNull();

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
      expect(err.stdout).not.toContain(disguisedCaseId);
      expect(err.stderr).not.toContain(disguisedCaseId);
    }
    expect(threw).toBe(true);
  }

  it("rejects a case_id built from a 'case-' prefix plus a full 43-character activation-token-shaped run", () => {
    assertRejectedAndNotEchoed("case-" + "A".repeat(43));
  });

  it("rejects a case_id built from a 'case-' prefix plus a drvrefresh_<32-hex> session-token-shaped run", () => {
    // Mirrors the literal shape produced by
    // driver-device-session.service.ts's createOpaqueToken("drvrefresh"):
    // `drvrefresh_` + a 32-hex-character (UUID-without-dashes) suffix. The
    // specific hex digits are chosen to avoid any coincidental run of six
    // consecutive decimal digits, so this test exercises the length-cap
    // rejection path specifically, not the separate SIX_DIGIT_CODE scan.
    assertRejectedAndNotEchoed(
      "case-drvrefresh_" + "3fa85fa64b7c1d562a3fc2c963fa6a1a",
    );
  });

  it("still accepts a realistic, short opaque case_id", () => {
    expect(isCaseIdentifier("android-inv-001")).toBe(true);
  });

  it("rejects an identifier at or beyond the 43-character activation-token length, even without any prefix", () => {
    expect(isCaseIdentifier("A".repeat(42))).toBe(true);
    expect(isCaseIdentifier("A".repeat(43))).toBe(false);
  });
});

// DRV-ONB-012-DEV finding #4 (Codex re-review, 2026-12-15): a shape-invalid
// case's status was set to "invalid" where it is first pushed, but the
// final report map unconditionally recomputed status via deriveStatus on
// that same (always-empty) exclusions/contradictions/missing - which falls
// through to deriveStatus's "verified" default, silently overwriting
// "invalid" and making the CLI print `[VERIFIED] (invalid)`.
describe("DRV-ONB-012-DEV: a shape-invalid case must never report as verified (finding #4)", () => {
  const tempDir = path.join(os.tmpdir(), "drv-onb-012-dev-invalid-case-tests");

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

  it("reports status 'invalid', not 'verified', with case_id/scenario kept null, when a case fails shape validation (missing platform)", () => {
    const bundle = buildValidBundle();
    delete (bundle.cases[2] as any).platform;
    const result = evaluateBundle(bundle);
    expect(result.ok).toBe(false);
    expect(result.failures).toContain("CASE_SHAPE_INVALID:2");
    const caseReport = result.report?.cases[2];
    expect(caseReport?.status).toBe("invalid");
    expect(caseReport?.case_id).toBeNull();
    expect(caseReport?.scenario).toBeNull();
  });

  it("reports status 'invalid' for a double-underscore invitation_ref (the previously-reviewed symptom of the same defect)", () => {
    const bundle = buildValidBundle();
    (bundle.cases[2] as any).invitation_ref = "inv__double__underscore";
    const result = evaluateBundle(bundle);
    expect(result.failures).toContain("CASE_SHAPE_INVALID:2");
    const caseReport = result.report?.cases[2];
    expect(caseReport?.status).toBe("invalid");
  });

  it("prints [INVALID], never [VERIFIED] (invalid), for a shape-invalid case through the CLI", () => {
    const bundle = buildValidBundle();
    delete (bundle.cases[2] as any).platform;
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
      expect(err.stdout).toContain("[INVALID] (invalid) scenario=(unknown)");
      // The other five legitimately-verified cases still print [VERIFIED];
      // only this exact (previously buggy) combination must never appear.
      expect(err.stdout).not.toContain("[VERIFIED] (invalid)");
    }
    expect(threw).toBe(true);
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

  it("writes the aggregate report to a brand-new --output path without echoing the path", () => {
    const evidencePath = writeEvidence(buildValidBundle());
    const outputPath = path.join(tempDir, "report.json");
    const output = execFileSync(
      process.execPath,
      [
        SCRIPT_PATH,
        "--evidence",
        evidencePath,
        "--expected-sha",
        CANDIDATE_SHA,
        "--output",
        outputPath,
      ],
      { encoding: "utf-8" },
    );
    expect(output).toContain("Saved aggregate report.");
    expect(output).not.toContain(outputPath);
    expect(output).not.toContain(evidencePath);
    const saved = JSON.parse(fs.readFileSync(outputPath, "utf-8"));
    expect(saved.ok).toBe(true);
  });

  it("refuses to overwrite an existing file via --output, even the evidence file itself, without echoing the path", () => {
    const evidencePath = writeEvidence(buildValidBundle());
    const originalBytes = fs.readFileSync(evidencePath, "utf-8");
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
          "--output",
          evidencePath,
        ],
        { encoding: "utf-8" },
      );
    } catch (err: any) {
      threw = true;
      expect(err.status).toBe(1);
      expect(err.stderr).toContain(
        "--output refuses to overwrite an existing file",
      );
      expect(err.stdout).not.toContain(evidencePath);
      expect(err.stderr).not.toContain(evidencePath);
    }
    expect(threw).toBe(true);
    // The evidence file itself must be byte-for-byte untouched.
    expect(fs.readFileSync(evidencePath, "utf-8")).toBe(originalBytes);
  });

  it("refuses to overwrite an unrelated pre-existing file via --output", () => {
    const evidencePath = writeEvidence(buildValidBundle());
    const outputPath = path.join(tempDir, "pre-existing.json");
    fs.writeFileSync(outputPath, "not a report", "utf-8");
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
          "--output",
          outputPath,
        ],
        { encoding: "utf-8" },
      );
    } catch (err: any) {
      threw = true;
      expect(err.status).toBe(1);
    }
    expect(threw).toBe(true);
    expect(fs.readFileSync(outputPath, "utf-8")).toBe("not a report");
  });

  it("does not echo the --evidence path (including an address-shaped filename segment) in stdout or stderr on ENOENT", () => {
    // Synthetic, non-existent path whose filename itself looks like it
    // carries a recipient address - the kind of content this gate must
    // never echo back, even when the path doesn't resolve to a real file
    // (DRV-ONB-012-DEV 2026-12-15 P2 finding).
    const sensitiveEvidencePath =
      "/no-such-offline-evidence-directory/controlled-test@example.invalid.json";
    let threw = false;
    try {
      execFileSync(
        process.execPath,
        [
          SCRIPT_PATH,
          "--evidence",
          sensitiveEvidencePath,
          "--expected-sha",
          CANDIDATE_SHA,
        ],
        { encoding: "utf-8" },
      );
    } catch (err: any) {
      threw = true;
      expect(err.status).toBe(1);
      expect(err.stderr).toContain("EVIDENCE_NOT_FOUND:ENOENT");
      expect(err.stdout).not.toContain("controlled-test@example.invalid");
      expect(err.stderr).not.toContain("controlled-test@example.invalid");
    }
    expect(threw).toBe(true);
  });
});
