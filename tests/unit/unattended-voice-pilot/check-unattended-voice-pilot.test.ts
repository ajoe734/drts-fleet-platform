import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { spawnSync } from "child_process";
import {
  runPilotAcceptanceGate,
  getApplicableAcs,
  validateShaConsistency,
  validateCohort,
  validateAuthorization,
  validateDrills,
} from "../../../operations/verification/check-unattended-voice-pilot.mjs";

const EXPECTED_SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);

// One frozen instant for the whole file. Evidence is ordered relative to it:
// authorization/signoff/drills -> cohort window -> submission -> evaluation.
const CLOCK = new Date();
const hoursFromClock = (hours: number) => new Date(CLOCK.getTime() + hours * 3600_000).toISOString();

const FIXTURE_MANIFEST = {
  acceptance_criteria: [
    { ac_id: "UV-AC-001", status_category: "pending" },
    { ac_id: "UV-AC-032", status_category: "pass" },
    { ac_id: "UV-AC-034", status_category: "live" },
    { ac_id: "UV-AC-038", status_category: "conditional" },
  ],
};

function buildValidEvidence(overrides: Record<string, unknown> = {}) {
  const base = {
    candidate_sha: EXPECTED_SHA,
    submitted_at: hoursFromClock(-1),
    dev_deploy: { sha: EXPECTED_SHA, run_url: "https://ci.example/dev-deploy/123" },
    operational_acceptance: { sha: EXPECTED_SHA, run_url: "https://ci.example/ops-accept/123" },
    pilot_operational_authorization: {
      authorized: true,
      approver: "ops-lead@example.com",
      approved_at: hoursFromClock(-72),
      reference: "AUTH-UV-PILOT-20260911-001",
    },
    enabled_scope: {
      languages: ["zh-TW"],
      routes: ["airport-express"],
      model_profiles: ["twm_llm_twm"],
    },
    ac_evidence: [
      { ac_id: "UV-AC-032", result: "pass", mode: "fixture", run_sha: EXPECTED_SHA, evidence_ref: "operations/verification/unattended-voice-eval.mjs#run-1" },
      { ac_id: "UV-AC-034", result: "pass", mode: "live", run_sha: EXPECTED_SHA, evidence_ref: "docs/04-uat/unattended-voice-live-telephony-evidence.md#uv-ac-034" },
      { ac_id: "UV-AC-038", result: "pass", mode: "fixture", run_sha: EXPECTED_SHA, evidence_ref: "operations/verification/unattended-voice-eval.mjs#run-2" },
    ],
    cohort: {
      window_start: hoursFromClock(-48),
      window_end: hoursFromClock(-2),
      total_incoming_calls: 100,
      per_language: {
        "zh-TW": { total: 100, human_exceptions: 4 },
      },
      human_exception_count: 4,
      human_exception_rate: 0.04,
    },
    language_route_model_profile_signoff: [
      {
        language: "zh-TW",
        route: "airport-express",
        model_profile: "twm_llm_twm",
        approver: "ops-lead@example.com",
        approved_at: hoursFromClock(-72),
      },
    ],
    staffing_callback_drill_evidence: {
      drill_date: hoursFromClock(-72),
      executor: "ops-oncall@example.com",
      scenario: "callback queue overflow",
      outcome: "pass",
      artifact_ref: "docs/03-runbooks/unattended-voice-operations.md#drill-1",
    },
    kill_switch_rollback_drill_evidence: {
      drill_date: hoursFromClock(-72),
      executor: "ops-oncall@example.com",
      scenario: "kill-switch rollback",
      outcome: "pass",
      artifact_ref: "docs/03-runbooks/unattended-voice-operations.md#drill-2",
    },
  };
  return { ...base, ...overrides };
}

describe("UV-EXEC-029-PILOT-RUNNER: getApplicableAcs", () => {
  it("excludes pending ACs and keeps conditional/live/pass", () => {
    const applicable = getApplicableAcs(FIXTURE_MANIFEST);
    expect(applicable.map((ac: { ac_id: string }) => ac.ac_id).sort()).toEqual(["UV-AC-032", "UV-AC-034", "UV-AC-038"]);
  });
});

describe("UV-EXEC-029-PILOT-RUNNER: runPilotAcceptanceGate", () => {
  const tempDir = path.join(os.tmpdir(), "uv-exec-029-pilot-runner-tests");
  let manifestPath: string;

  beforeEach(() => {
    fs.mkdirSync(tempDir, { recursive: true });
    manifestPath = path.join(tempDir, `manifest-${Date.now()}-${Math.random()}.json`);
    fs.writeFileSync(manifestPath, JSON.stringify(FIXTURE_MANIFEST), "utf-8");
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function writeEvidence(evidence: unknown) {
    const evidencePath = path.join(tempDir, `evidence-${Date.now()}-${Math.random()}.json`);
    fs.writeFileSync(evidencePath, JSON.stringify(evidence), "utf-8");
    return evidencePath;
  }

  it("accepts a fully compliant pilot evidence bundle", () => {
    const evidencePath = writeEvidence(buildValidEvidence());
    const result = runPilotAcceptanceGate({ manifestPath, evidencePath, expectedSha: EXPECTED_SHA, now: CLOCK });

    expect(result.ok).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.report?.required_acceptance).toEqual({
      pilot_operational_authorization: true,
      dev_deploy_run_url: true,
      dev_deploy_sha: true,
      operational_acceptance_run_url: true,
      operational_acceptance_sha: true,
      all_applicable_ac_evidence: true,
      human_exception_rate_full_cohort: true,
      language_route_model_profile_signoff: true,
      staffing_callback_drill_evidence: true,
      kill_switch_rollback_drill_evidence: true,
    });
  });

  it("rejects evidence missing an applicable AC (partial AC coverage)", () => {
    const evidence = buildValidEvidence();
    evidence.ac_evidence = evidence.ac_evidence.filter((e: any) => e.ac_id !== "UV-AC-034");
    const evidencePath = writeEvidence(evidence);

    const result = runPilotAcceptanceGate({ manifestPath, evidencePath, expectedSha: EXPECTED_SHA, now: CLOCK });

    expect(result.ok).toBe(false);
    expect(result.failures).toContain("AC_MISSING:UV-AC-034");
    expect(result.report?.required_acceptance.all_applicable_ac_evidence).toBe(false);
  });

  it("rejects a wrong candidate SHA", () => {
    const evidence = buildValidEvidence({ candidate_sha: OTHER_SHA });
    const evidencePath = writeEvidence(evidence);

    const result = runPilotAcceptanceGate({ manifestPath, evidencePath, expectedSha: EXPECTED_SHA, now: CLOCK });

    expect(result.ok).toBe(false);
    expect(result.failures.some((f: string) => f.startsWith("SHA_MISMATCH:candidate_sha"))).toBe(true);
  });

  it("rejects an AC evidence entry stamped with a different run SHA than the candidate", () => {
    const evidence = buildValidEvidence();
    evidence.ac_evidence = evidence.ac_evidence.map((e: any) =>
      e.ac_id === "UV-AC-032" ? { ...e, run_sha: OTHER_SHA } : e,
    );
    const evidencePath = writeEvidence(evidence);

    const result = runPilotAcceptanceGate({ manifestPath, evidencePath, expectedSha: EXPECTED_SHA, now: CLOCK });

    expect(result.ok).toBe(false);
    expect(result.failures).toContain(`AC_WRONG_SHA:UV-AC-032:expected=${EXPECTED_SHA}:actual=${OTHER_SHA}`);
  });

  it("rejects a live-category AC claimed via fixture-only mode", () => {
    const evidence = buildValidEvidence();
    evidence.ac_evidence = evidence.ac_evidence.map((e: any) =>
      e.ac_id === "UV-AC-034" ? { ...e, mode: "fixture" } : e,
    );
    const evidencePath = writeEvidence(evidence);

    const result = runPilotAcceptanceGate({ manifestPath, evidencePath, expectedSha: EXPECTED_SHA, now: CLOCK });

    expect(result.ok).toBe(false);
    expect(result.failures).toContain("AC_FIXTURE_ONLY_FOR_LIVE_CATEGORY:UV-AC-034");
  });

  it("rejects a full-cohort denominator mismatch (per-language sum below reported total)", () => {
    const evidence = buildValidEvidence();
    (evidence.cohort as any).total_incoming_calls = 500;
    const evidencePath = writeEvidence(evidence);

    const result = runPilotAcceptanceGate({ manifestPath, evidencePath, expectedSha: EXPECTED_SHA, now: CLOCK });

    expect(result.ok).toBe(false);
    expect(result.failures).toContain("COHORT_DENOMINATOR_MISMATCH:per_language_sum=100:total_incoming_calls=500");
    expect(result.report?.required_acceptance.human_exception_rate_full_cohort).toBe(false);
  });

  it("rejects a human exception rate computed from a subset instead of the full cohort", () => {
    const evidence = buildValidEvidence();
    (evidence.cohort as any).human_exception_rate = 0.4;
    const evidencePath = writeEvidence(evidence);

    const result = runPilotAcceptanceGate({ manifestPath, evidencePath, expectedSha: EXPECTED_SHA, now: CLOCK });

    expect(result.ok).toBe(false);
    expect(result.failures.some((f: string) => f.startsWith("COHORT_HUMAN_EXCEPTION_RATE_NOT_FULL_COHORT"))).toBe(true);
  });

  it("rejects a bare authorization string instead of a structured approval", () => {
    const evidence = buildValidEvidence({ pilot_operational_authorization: "approved by ops" });
    const evidencePath = writeEvidence(evidence);

    const result = runPilotAcceptanceGate({ manifestPath, evidencePath, expectedSha: EXPECTED_SHA, now: CLOCK });

    expect(result.ok).toBe(false);
    expect(result.failures).toContain("AUTHORIZATION_IS_BARE_STRING_NOT_STRUCTURED_APPROVAL");
    expect(result.report?.required_acceptance.pilot_operational_authorization).toBe(false);
  });

  it("rejects missing authorization entirely", () => {
    const evidence = buildValidEvidence();
    delete (evidence as any).pilot_operational_authorization;
    const evidencePath = writeEvidence(evidence);

    const result = runPilotAcceptanceGate({ manifestPath, evidencePath, expectedSha: EXPECTED_SHA, now: CLOCK });

    expect(result.ok).toBe(false);
    expect(result.failures).toContain("AUTHORIZATION_MISSING");
  });

  it("rejects missing staffing/callback drill evidence", () => {
    const evidence = buildValidEvidence();
    delete (evidence as any).staffing_callback_drill_evidence;
    const evidencePath = writeEvidence(evidence);

    const result = runPilotAcceptanceGate({ manifestPath, evidencePath, expectedSha: EXPECTED_SHA, now: CLOCK });

    expect(result.ok).toBe(false);
    expect(result.failures).toContain("STAFFING_CALLBACK_DRILL_MISSING");
    expect(result.report?.required_acceptance.staffing_callback_drill_evidence).toBe(false);
  });

  it("rejects missing kill-switch/rollback drill evidence", () => {
    const evidence = buildValidEvidence();
    delete (evidence as any).kill_switch_rollback_drill_evidence;
    const evidencePath = writeEvidence(evidence);

    const result = runPilotAcceptanceGate({ manifestPath, evidencePath, expectedSha: EXPECTED_SHA, now: CLOCK });

    expect(result.ok).toBe(false);
    expect(result.failures).toContain("KILL_SWITCH_ROLLBACK_DRILL_MISSING");
  });

  it("rejects a drill outcome that did not pass", () => {
    const evidence = buildValidEvidence();
    (evidence.staffing_callback_drill_evidence as any).outcome = "fail";
    const evidencePath = writeEvidence(evidence);

    const result = runPilotAcceptanceGate({ manifestPath, evidencePath, expectedSha: EXPECTED_SHA, now: CLOCK });

    expect(result.ok).toBe(false);
    expect(result.failures).toContain("STAFFING_CALLBACK_DRILL_OUTCOME_NOT_PASS:outcome=fail");
  });

  it("rejects missing language/route/model-profile signoff for an enabled language", () => {
    const evidence = buildValidEvidence();
    evidence.language_route_model_profile_signoff = [];
    const evidencePath = writeEvidence(evidence);

    const result = runPilotAcceptanceGate({ manifestPath, evidencePath, expectedSha: EXPECTED_SHA, now: CLOCK });

    expect(result.ok).toBe(false);
    expect(result.failures).toContain("SIGNOFF_LIST_EMPTY");
    expect(result.failures).toContain("SIGNOFF_MISSING_FOR_LANGUAGE:zh-TW");
    expect(result.failures).toContain("SIGNOFF_MISSING_FOR_ROUTE:airport-express");
    expect(result.failures).toContain("SIGNOFF_MISSING_FOR_MODEL_PROFILE:twm_llm_twm");
  });

  it("rejects stale evidence submitted before the max age window", () => {
    const evidence = buildValidEvidence({
      submitted_at: hoursFromClock(-24 * 30),
    });
    const evidencePath = writeEvidence(evidence);

    const result = runPilotAcceptanceGate({
      manifestPath,
      evidencePath,
      expectedSha: EXPECTED_SHA,
      now: CLOCK,
      maxAgeHours: 168,
    });

    expect(result.ok).toBe(false);
    expect(result.failures.some((f: string) => f.startsWith("EVIDENCE_STALE"))).toBe(true);
  });

  it("fails closed when the evidence file does not exist", () => {
    const result = runPilotAcceptanceGate({
      manifestPath,
      evidencePath: path.join(tempDir, "does-not-exist.json"),
      expectedSha: EXPECTED_SHA,
      now: CLOCK,
    });

    expect(result.ok).toBe(false);
    expect(result.failures.some((f: string) => f.startsWith("EVIDENCE_NOT_FOUND"))).toBe(true);
    expect(result.report).toBeNull();
  });

});

describe("UV-EXEC-029-PILOT-RUNNER: focused validators", () => {
  it("validateShaConsistency flags missing and mismatched fields independently", () => {
    const failures = validateShaConsistency(
      { candidate_sha: EXPECTED_SHA, dev_deploy: { sha: OTHER_SHA }, operational_acceptance: {} },
      EXPECTED_SHA,
    );
    expect(failures).toContain("SHA_MISMATCH:dev_deploy_sha:expected=" + EXPECTED_SHA + ":actual=" + OTHER_SHA);
    expect(failures).toContain("SHA_MISSING:operational_acceptance_sha");
    expect(failures).not.toContain("SHA_MISSING:candidate_sha");
  });

  it("validateShaConsistency fails closed when no expected SHA can be resolved at all", () => {
    const failures = validateShaConsistency({ candidate_sha: EXPECTED_SHA }, null);
    expect(failures).toEqual([
      "SHA_UNRESOLVED: no valid expected candidate SHA available; pass --expected-sha or run inside a git checkout",
    ]);
  });

  it("validateCohort rejects an unknown language key", () => {
    const failures = validateCohort(
      {
        cohort: {
          total_incoming_calls: 10,
          per_language: { "fr-FR": { total: 10, human_exceptions: 0 } },
          human_exception_count: 0,
          human_exception_rate: 0,
        },
      },
      new Set(["fr-FR"]),
    );
    expect(failures).toContain("COHORT_UNKNOWN_LANGUAGE:fr-FR");
  });

  it("validateAuthorization requires a valid AUTH-UV-PILOT reference format", () => {
    const failures = validateAuthorization(
      {
        pilot_operational_authorization: {
          authorized: true,
          approver: "ops",
          approved_at: hoursFromClock(-72),
          reference: "not-a-valid-ref",
        },
      },
      CLOCK,
    );
    expect(failures).toContain("AUTHORIZATION_REFERENCE_INVALID");
  });

  it("validateDrills reports both drill fields independently when both are absent", () => {
    const failures = validateDrills({}, 720, CLOCK);
    expect(failures).toContain("STAFFING_CALLBACK_DRILL_MISSING");
    expect(failures).toContain("KILL_SWITCH_ROLLBACK_DRILL_MISSING");
  });
});

type RequiredKey =
  | "pilot_operational_authorization"
  | "all_applicable_ac_evidence"
  | "human_exception_rate_full_cohort"
  | "language_route_model_profile_signoff";

interface Counterexample {
  name: string;
  /** Adjusts the compliant bundle first; the adjusted bundle must still pass. */
  baseline?: (evidence: any) => void;
  /** The single field that turns the passing bundle into a rejected one. */
  change: (evidence: any, manifest: any) => void;
  failures: string[];
  failedKeys: RequiredKey[];
}

const GATE_SCRIPT = path.resolve(__dirname, "../../../operations/verification/check-unattended-voice-pilot.mjs");
const PASS_LINE = "[PASS] Pilot acceptance gate passed.";

/** Two enabled languages with traffic, plus a signed-off language (nan-TW) that is not enabled. */
function buildCohortEvidence(): any {
  const evidence: any = buildValidEvidence();
  const [signoff] = evidence.language_route_model_profile_signoff;
  evidence.enabled_scope.languages = ["zh-TW", "en-mixed"];
  evidence.cohort.per_language = {
    "zh-TW": { total: 60, human_exceptions: 3 },
    "en-mixed": { total: 40, human_exceptions: 1 },
  };
  evidence.language_route_model_profile_signoff = [
    signoff,
    { ...signoff, language: "en-mixed" },
    { ...signoff, language: "nan-TW" },
  ];
  return evidence;
}

const withoutExceptions = (evidence: any) => {
  evidence.cohort.per_language["zh-TW"].human_exceptions = 0;
  evidence.cohort.per_language["en-mixed"].human_exceptions = 0;
  evidence.cohort.human_exception_count = 0;
  evidence.cohort.human_exception_rate = 0;
};
const withIdleLanguage = (evidence: any) => {
  evidence.cohort.per_language["nan-TW"] = { total: 0, human_exceptions: 0 };
};
/** Replaces cohort.per_language only; every variant keeps the reported totals (100 calls, 4 exceptions). */
const perLanguage = (zh: [unknown, unknown], en: [unknown, unknown]) => (evidence: any) => {
  evidence.cohort.per_language = {
    "zh-TW": { total: zh[0], human_exceptions: zh[1] },
    "en-mixed": { total: en[0], human_exceptions: en[1] },
  };
};

const COHORT: RequiredKey[] = ["human_exception_rate_full_cohort"];
const AC: RequiredKey[] = ["all_applicable_ac_evidence"];
const SIGNOFF: RequiredKey[] = ["language_route_model_profile_signoff"];
const AUTHORIZATION: RequiredKey[] = ["pilot_operational_authorization"];

const COUNTEREXAMPLES: Counterexample[] = [
  {
    name: "a language without human_exceptions",
    baseline: withoutExceptions,
    change: (e) => delete e.cohort.per_language["en-mixed"].human_exceptions,
    failures: ["COHORT_LANGUAGE_COUNT_INVALID:en-mixed:human_exceptions=(none)"],
    failedKeys: COHORT,
  },
  {
    name: "a language without total",
    baseline: withIdleLanguage,
    change: (e) => delete e.cohort.per_language["nan-TW"].total,
    failures: ["COHORT_LANGUAGE_COUNT_INVALID:nan-TW:total=(none)"],
    failedKeys: COHORT,
  },
  {
    name: "a language whose statistics are null",
    baseline: withIdleLanguage,
    change: (e) => (e.cohort.per_language["nan-TW"] = null),
    failures: [
      "COHORT_LANGUAGE_COUNT_INVALID:nan-TW:total=(none)",
      "COHORT_LANGUAGE_COUNT_INVALID:nan-TW:human_exceptions=(none)",
    ],
    failedKeys: COHORT,
  },
  {
    name: "a non-numeric human_exceptions",
    baseline: withoutExceptions,
    change: (e) => (e.cohort.per_language["en-mixed"].human_exceptions = "abc"),
    failures: ['COHORT_LANGUAGE_COUNT_INVALID:en-mixed:human_exceptions="abc"'],
    failedKeys: COHORT,
  },
  {
    name: "a numeric string total",
    change: (e) => (e.cohort.per_language["en-mixed"].total = "40"),
    failures: ['COHORT_LANGUAGE_COUNT_INVALID:en-mixed:total="40"'],
    failedKeys: COHORT,
  },
  {
    name: "a negative human_exceptions offset by another language",
    change: perLanguage([60, 5], [40, -1]),
    failures: ["COHORT_LANGUAGE_COUNT_INVALID:en-mixed:human_exceptions=-1"],
    failedKeys: COHORT,
  },
  {
    name: "a negative total offset by another language",
    change: perLanguage([140, 4], [-40, 0]),
    failures: ["COHORT_LANGUAGE_COUNT_INVALID:en-mixed:total=-40"],
    failedKeys: COHORT,
  },
  {
    name: "fractional human_exceptions",
    change: perLanguage([60, 2.5], [40, 1.5]),
    failures: [
      "COHORT_LANGUAGE_COUNT_INVALID:zh-TW:human_exceptions=2.5",
      "COHORT_LANGUAGE_COUNT_INVALID:en-mixed:human_exceptions=1.5",
    ],
    failedKeys: COHORT,
  },
  {
    name: "fractional totals",
    change: perLanguage([60.5, 3], [39.5, 1]),
    failures: [
      "COHORT_LANGUAGE_COUNT_INVALID:zh-TW:total=60.5",
      "COHORT_LANGUAGE_COUNT_INVALID:en-mixed:total=39.5",
    ],
    failedKeys: COHORT,
  },
  {
    name: "more human exceptions than calls in one language",
    change: perLanguage([98, 1], [2, 3]),
    failures: ["COHORT_LANGUAGE_EXCEPTIONS_EXCEED_TOTAL:en-mixed:human_exceptions=3:total=2"],
    failedKeys: COHORT,
  },
  {
    name: "an enabled language without statistics",
    change: (e) => e.enabled_scope.languages.push("nan-TW"),
    failures: ["COHORT_ENABLED_LANGUAGE_MISSING:nan-TW"],
    failedKeys: COHORT,
  },
  {
    name: "an enabled language with zero calls",
    baseline: withIdleLanguage,
    change: (e) => e.enabled_scope.languages.push("nan-TW"),
    failures: ["COHORT_ENABLED_LANGUAGE_HAS_NO_CALLS:nan-TW"],
    failedKeys: COHORT,
  },
  {
    name: "a missing window_start",
    change: (e) => delete e.cohort.window_start,
    failures: ["COHORT_WINDOW_START_MISSING_OR_INVALID", "AUTHORIZATION_UNVERIFIABLE_WITHOUT_COHORT_WINDOW_START"],
    failedKeys: [...COHORT, ...AUTHORIZATION],
  },
  {
    name: "a missing window_end",
    change: (e) => delete e.cohort.window_end,
    failures: ["COHORT_WINDOW_END_MISSING_OR_INVALID"],
    failedKeys: COHORT,
  },
  {
    name: "a reversed window",
    change: (e) => (e.cohort.window_end = hoursFromClock(-49)),
    failures: [`COHORT_WINDOW_END_NOT_AFTER_START:start=${hoursFromClock(-48)}:end=${hoursFromClock(-49)}`],
    failedKeys: COHORT,
  },
  {
    name: "a zero-length window",
    change: (e) => (e.cohort.window_end = hoursFromClock(-48)),
    failures: [`COHORT_WINDOW_END_NOT_AFTER_START:start=${hoursFromClock(-48)}:end=${hoursFromClock(-48)}`],
    failedKeys: COHORT,
  },
  {
    name: "a window that ends after submission",
    change: (e) => (e.cohort.window_end = hoursFromClock(-0.5)),
    failures: [`COHORT_WINDOW_END_AFTER_SUBMISSION:end=${hoursFromClock(-0.5)}:submitted_at=${hoursFromClock(-1)}`],
    failedKeys: COHORT,
  },
  {
    name: "a missing submitted_at",
    change: (e) => delete e.submitted_at,
    failures: ["EVIDENCE_SUBMITTED_AT_MISSING_OR_INVALID", "COHORT_WINDOW_UNVERIFIABLE_WITHOUT_SUBMITTED_AT"],
    failedKeys: COHORT,
  },
  {
    name: "an enabled route without signoff",
    change: (e) => e.enabled_scope.routes.push("night-line"),
    failures: ["SIGNOFF_MISSING_FOR_ROUTE:night-line"],
    failedKeys: SIGNOFF,
  },
  {
    name: "a signoff approved in the future",
    change: (e) => (e.language_route_model_profile_signoff[2].approved_at = hoursFromClock(24)),
    failures: [
      `SIGNOFF_APPROVED_AT_IN_FUTURE:${JSON.stringify({
        language: "nan-TW",
        route: "airport-express",
        model_profile: "twm_llm_twm",
        approver: "ops-lead@example.com",
        approved_at: hoursFromClock(24),
      })}`,
    ],
    failedKeys: SIGNOFF,
  },
  {
    name: "duplicate AC evidence, fail before pass",
    change: (e) => e.ac_evidence.unshift({ ...e.ac_evidence[0], result: "fail" }),
    failures: ["AC_DUPLICATE_EVIDENCE:UV-AC-032:entries=2"],
    failedKeys: AC,
  },
  {
    name: "duplicate AC evidence, pass before fail",
    change: (e) => e.ac_evidence.push({ ...e.ac_evidence[0], result: "fail" }),
    failures: ["AC_DUPLICATE_EVIDENCE:UV-AC-032:entries=2"],
    failedKeys: AC,
  },
  {
    name: "duplicate AC evidence, both pass",
    change: (e) => e.ac_evidence.push({ ...e.ac_evidence[0] }),
    failures: ["AC_DUPLICATE_EVIDENCE:UV-AC-032:entries=2"],
    failedKeys: AC,
  },
  {
    name: "an authorization approved in the future",
    change: (e) => (e.pilot_operational_authorization.approved_at = hoursFromClock(24)),
    failures: [
      "AUTHORIZATION_APPROVED_AT_IN_FUTURE",
      `AUTHORIZATION_NOT_BEFORE_COHORT_WINDOW:approved_at=${hoursFromClock(24)}:window_start=${hoursFromClock(-48)}`,
    ],
    failedKeys: AUTHORIZATION,
  },
  {
    name: "an authorization approved after the window opened",
    change: (e) => (e.pilot_operational_authorization.approved_at = hoursFromClock(-47)),
    failures: [
      `AUTHORIZATION_NOT_BEFORE_COHORT_WINDOW:approved_at=${hoursFromClock(-47)}:window_start=${hoursFromClock(-48)}`,
    ],
    failedKeys: AUTHORIZATION,
  },
  {
    name: "an authorization approved exactly when the window opened",
    change: (e) => (e.pilot_operational_authorization.approved_at = hoursFromClock(-48)),
    failures: [
      `AUTHORIZATION_NOT_BEFORE_COHORT_WINDOW:approved_at=${hoursFromClock(-48)}:window_start=${hoursFromClock(-48)}`,
    ],
    failedKeys: AUTHORIZATION,
  },
  {
    name: "a manifest without acceptance_criteria",
    change: (_, m) => delete m.acceptance_criteria,
    failures: ["MANIFEST_ACCEPTANCE_CRITERIA_MISSING_OR_INVALID", "AC_NONE_APPLICABLE"],
    failedKeys: AC,
  },
  {
    name: "a manifest whose acceptance_criteria is not a list",
    change: (_, m) => (m.acceptance_criteria = { ...m.acceptance_criteria }),
    failures: ["MANIFEST_ACCEPTANCE_CRITERIA_MISSING_OR_INVALID", "AC_NONE_APPLICABLE"],
    failedKeys: AC,
  },
  {
    name: "a manifest with no acceptance criteria",
    change: (_, m) => (m.acceptance_criteria = []),
    failures: ["AC_NONE_APPLICABLE"],
    failedKeys: AC,
  },
  {
    name: "a manifest whose acceptance criteria are all pending",
    change: (_, m) => (m.acceptance_criteria = [{ ac_id: "UV-AC-001", status_category: "pending" }]),
    failures: ["AC_NONE_APPLICABLE"],
    failedKeys: AC,
  },
  {
    name: "a null manifest entry",
    change: (_, m) => m.acceptance_criteria.push(null),
    failures: ["MANIFEST_AC_ID_MISSING:index=4"],
    failedKeys: AC,
  },
  {
    name: "a manifest entry with an unknown status category",
    change: (_, m) => (m.acceptance_criteria[2].status_category = "Live"),
    failures: ["MANIFEST_AC_STATUS_CATEGORY_INVALID:UV-AC-034:status_category=Live"],
    failedKeys: AC,
  },
  {
    name: "a manifest that lists the same AC twice",
    change: (_, m) => m.acceptance_criteria.push({ ac_id: "UV-AC-032", status_category: "pending" }),
    failures: ["MANIFEST_AC_DUPLICATE:UV-AC-032"],
    failedKeys: AC,
  },
];

describe("UV-EXEC-029-DEV: single-field counterexamples through both entry points", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "uv-exec-029-dev-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function writeInputs(evidence: unknown, manifest: unknown) {
    const evidencePath = path.join(tempDir, "evidence.json");
    const manifestPath = path.join(tempDir, "manifest.json");
    fs.writeFileSync(evidencePath, JSON.stringify(evidence), "utf-8");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest), "utf-8");
    return { evidencePath, manifestPath };
  }

  function runGate(evidence: unknown, manifest: unknown = FIXTURE_MANIFEST) {
    return runPilotAcceptanceGate({ ...writeInputs(evidence, manifest), expectedSha: EXPECTED_SHA, now: CLOCK });
  }

  function runCli(evidence: unknown, manifest: unknown = FIXTURE_MANIFEST, extraArgs: string[] = []) {
    const { evidencePath, manifestPath } = writeInputs(evidence, manifest);
    const outputPath = path.join(tempDir, "report.json");
    fs.rmSync(outputPath, { force: true });
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [
        GATE_SCRIPT,
        "--evidence",
        evidencePath,
        "--manifest",
        manifestPath,
        "--expected-sha",
        EXPECTED_SHA,
        "--output",
        outputPath,
        ...extraArgs,
      ],
      { encoding: "utf-8" },
    );
    const output = fs.existsSync(outputPath) ? JSON.parse(fs.readFileSync(outputPath, "utf-8")) : null;
    return { status, stdout, stderr, output };
  }

  const failedKeysOf = (report: any) =>
    Object.keys(report.required_acceptance).filter((key) => !report.required_acceptance[key]);

  it.each(COUNTEREXAMPLES)("rejects $name", ({ baseline, change, failures, failedKeys }) => {
    const evidence = buildCohortEvidence();
    const manifest = structuredClone(FIXTURE_MANIFEST);
    baseline?.(evidence);
    expect(runGate(evidence, manifest).failures).toEqual([]);

    change(evidence, manifest);

    const result = runGate(evidence, manifest);
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual(failures);
    expect(failedKeysOf(result.report).sort()).toEqual([...failedKeys].sort());

    const cli = runCli(evidence, manifest);
    expect(cli.status).toBe(1);
    expect(cli.stdout).not.toContain(PASS_LINE);
    expect(cli.output.ok).toBe(false);
    expect(cli.output.failures).toEqual(failures);
    expect(failedKeysOf(cli.output.report).sort()).toEqual([...failedKeys].sort());
    for (const failure of failures) {
      expect(cli.stderr).toContain(`[FAIL] ${failure}`);
    }
  });

  it("accepts the compliant bundle from the command line and lists the pending ACs it did not check", () => {
    const evidence = buildCohortEvidence();
    const manifest = {
      acceptance_criteria: [
        ...FIXTURE_MANIFEST.acceptance_criteria,
        { ac_id: "UV-AC-002", status_category: "pending" },
      ],
    };

    const result = runGate(evidence, manifest);
    expect(result.ok).toBe(true);
    expect(result.report?.pending_ac_ids).toEqual(["UV-AC-001", "UV-AC-002"]);
    expect(result.report?.pending_ac_count).toBe(2);

    const cli = runCli(evidence, manifest, ["--max-age-hours", "168", "--max-drill-age-hours", "720"]);
    expect(cli.status).toBe(0);
    expect(cli.stdout).toContain(PASS_LINE);
    expect(cli.stdout).toContain("Pending ACs not checked: 2\n  UV-AC-001, UV-AC-002\n");
    expect(cli.output.report.pending_ac_ids).toEqual(["UV-AC-001", "UV-AC-002"]);
    expect(cli.output.report.pending_ac_count).toBe(2);
  });

  describe.each([
    { option: "maxAgeHours", flag: "--max-age-hours", code: "MAX_AGE_HOURS_INVALID" },
    { option: "maxDrillAgeHours", flag: "--max-drill-age-hours", code: "MAX_DRILL_AGE_HOURS_INVALID" },
  ])("$flag", ({ option, flag, code }) => {
    it.each([
      { label: "a non-number", args: [flag, "abc"], value: NaN },
      { label: "infinity", args: [flag, "Infinity"], value: Infinity },
      { label: "a missing value", args: [flag], value: NaN },
    ])("rejects $label without writing a report", ({ args, value }) => {
      const evidence = buildCohortEvidence();

      const result = runPilotAcceptanceGate({
        ...writeInputs(evidence, FIXTURE_MANIFEST),
        expectedSha: EXPECTED_SHA,
        now: CLOCK,
        [option]: value,
      });
      expect(result).toEqual({ ok: false, failures: [`${code}:${value}`], report: null });

      const cli = runCli(evidence, FIXTURE_MANIFEST, args);
      expect(cli.status).toBe(1);
      expect(cli.stdout).not.toContain(PASS_LINE);
      expect(cli.stderr).toContain(`[FAIL] ${code}:${value}`);
      expect(cli.output).toBeNull();
    });

    it("rejects a negative limit and never reports a pass", () => {
      const cli = runCli(buildCohortEvidence(), FIXTURE_MANIFEST, [flag, "-1"]);
      expect(cli.status).toBe(1);
      expect(cli.stdout).not.toContain(PASS_LINE);
      expect(cli.output.ok).toBe(false);
    });
  });
});
