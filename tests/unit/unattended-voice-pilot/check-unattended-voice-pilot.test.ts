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
  let tempDir: string;
  let manifestPath: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "uv-exec-029-pilot-runner-tests-"));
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
  | "dev_deploy_run_url"
  | "operational_acceptance_run_url"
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
/** Replaces only cohort.per_language, leaving the reported totals untouched. */
const perLanguage = (zh: [unknown, unknown], en: [unknown, unknown]) => (evidence: any) => {
  evidence.cohort.per_language = {
    "zh-TW": { total: zh[0], human_exceptions: zh[1] },
    "en-mixed": { total: en[0], human_exceptions: en[1] },
  };
};

const allExceptions = (zh: number, en: number) => (evidence: any) => {
  perLanguage([zh, zh], [en, en])(evidence);
  evidence.cohort.total_incoming_calls = zh + en;
  evidence.cohort.human_exception_count = zh + en;
  evidence.cohort.human_exception_rate = 1;
};

const RUN_URL_FIELDS = [
  { field: "dev_deploy", failure: "DEV_DEPLOY_RUN_URL_MISSING" },
  { field: "operational_acceptance", failure: "OPERATIONAL_ACCEPTANCE_RUN_URL_MISSING" },
] as const;

const INVALID_RUN_URLS = [
  "https://",
  "http:// ",
  "https://?job=1",
  "http://:8080/run",
  "https:///ci.example/run",
  "https://\\ci.example/run",
  "https://ci.example\\run",
  "https://ci.example/run 1",
  "https://ci.example/run ",
  "https://ci.\nexample/run",
  "https://ci.example/\tjob",
  "https://ci.example/\u0000",
  "https://ci.example/\u007f",
  "https://ci.example:/run",
  "https://ci.example:x/run",
  "https://ci.example:65536/run",
  "ftp://ci.example/run",
];

const COHORT: RequiredKey[] = ["human_exception_rate_full_cohort"];
const AC: RequiredKey[] = ["all_applicable_ac_evidence"];
const SIGNOFF: RequiredKey[] = ["language_route_model_profile_signoff"];
const AUTHORIZATION: RequiredKey[] = ["pilot_operational_authorization"];

const COUNTEREXAMPLES: Counterexample[] = [
  {
    name: "a negative rate within rounding tolerance of 0/100",
    baseline: withoutExceptions,
    change: (e) => (e.cohort.human_exception_rate = -0.004),
    failures: ["COHORT_HUMAN_EXCEPTION_RATE_NOT_FULL_COHORT:expected=0.0000:reported=-0.004"],
    failedKeys: COHORT,
  },
  {
    name: "a rate above one within rounding tolerance of 100/100",
    baseline: allExceptions(60, 40),
    change: (e) => (e.cohort.human_exception_rate = 1.004),
    failures: ["COHORT_HUMAN_EXCEPTION_RATE_NOT_FULL_COHORT:expected=1.0000:reported=1.004"],
    failedKeys: COHORT,
  },
  {
    name: "the rate for zh-TW alone (3/60) instead of both languages (4/100)",
    change: (e) => (e.cohort.human_exception_rate = 0.05),
    failures: ["COHORT_HUMAN_EXCEPTION_RATE_NOT_FULL_COHORT:expected=0.0400:reported=0.05"],
    failedKeys: COHORT,
  },
  ...[100.1, 2 ** 53].map((total): Counterexample => ({
    name: `an invalid incoming call total of ${total}`,
    change: (e) => (e.cohort.total_incoming_calls = total),
    failures: ["COHORT_TOTAL_INVALID"],
    failedKeys: COHORT,
  })),
  {
    name: "an unsafe incoming call total even when both language counts are safe",
    baseline: withoutExceptions,
    change: (e) => {
      perLanguage([Number.MAX_SAFE_INTEGER, 0], [2, 0])(e);
      // MAX_SAFE_INTEGER + 2 rounds down to the same number as MAX_SAFE_INTEGER + 1.
      e.cohort.total_incoming_calls = 2 ** 53;
    },
    failures: ["COHORT_TOTAL_INVALID"],
    failedKeys: COHORT,
  },
  ...[4.1, 2 ** 53].map((count): Counterexample => ({
    name: `an invalid human exception count of ${count}`,
    change: (e) => (e.cohort.human_exception_count = count),
    failures: ["COHORT_HUMAN_EXCEPTION_COUNT_INVALID"],
    failedKeys: COHORT,
  })),
  ...RUN_URL_FIELDS.flatMap(({ field, failure }) =>
    INVALID_RUN_URLS.map((url): Counterexample => ({
      name: `${field}.run_url = ${JSON.stringify(url)}`,
      change: (e) => (e[field].run_url = url),
      failures: [failure],
      failedKeys: [`${field}_run_url`],
    })),
  ),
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

  it.each([
    { name: "exactly 0/100", prepare: withoutExceptions },
    { name: "exactly 100/100", prepare: allExceptions(60, 40) },
    { name: "the largest safe call and exception totals", prepare: allExceptions(Number.MAX_SAFE_INTEGER - 2, 2) },
    {
      name: "4/90 rounded to 0.04 across both languages",
      prepare: (e: any) => {
        e.cohort.per_language["en-mixed"].total = 30;
        e.cohort.total_incoming_calls = 90;
      },
    },
    {
      name: "HTTP and HTTPS run URLs with ports, IPv6, encoded spaces, query and fragment",
      prepare: (e: any) => {
        e.dev_deploy.run_url = "http://[::1]:8080/run/1";
        e.operational_acceptance.run_url = "https://other.example:443/run%201?job=2#log";
      },
    },
  ])("accepts $name through both entry points", ({ prepare }) => {
    const evidence = buildCohortEvidence();
    prepare(evidence);
    const cli = runCli(evidence);
    expect(cli.status).toBe(0);
    expect(cli.stdout).toContain(PASS_LINE);
    for (const result of [runGate(evidence), cli.output]) {
      expect(result.ok).toBe(true);
      expect(result.failures).toEqual([]);
      expect(failedKeysOf(result.report)).toEqual([]);
    }
  });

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

const DRILLS = [
  { field: "staffing_callback_drill_evidence", label: "STAFFING_CALLBACK_DRILL" },
  { field: "kill_switch_rollback_drill_evidence", label: "KILL_SWITCH_ROLLBACK_DRILL" },
] as const;

describe.each(DRILLS)("UV-EXEC-029-DEV-3: calendar dates of $field", ({ field, label }) => {
  const NOW = "2026-03-03T00:00:00Z";
  const MAX_DRILL_AGE_HOURS = 720;
  const INVALID = [`${label}_DATE_MISSING_OR_INVALID`];

  /** Failures of validateDrills when only this drill's date changes; the other drill stays compliant. */
  function failuresFor(drillDate: unknown, now = NOW) {
    const clock = new Date(now);
    const compliantDate = new Date(clock.getTime() - 24 * 3600_000).toISOString();
    const evidence: any = buildValidEvidence();
    for (const drill of DRILLS) evidence[drill.field].drill_date = compliantDate;
    expect(validateDrills(evidence, MAX_DRILL_AGE_HOURS, clock)).toEqual([]);
    evidence[field].drill_date = drillDate;
    return validateDrills(evidence, MAX_DRILL_AGE_HOURS, clock);
  }

  it.each([
    "2026-02-29T12:00:00Z",
    "2026-02-30T12:00:00Z",
    "2026-02-31T12:00:00Z",
    "2026-02-30",
    "2026-02-30T12:00:00",
    "2026-02-30T12:00:00.500Z",
    "2026-02-30T12:00:00+0800",
    "2026-02-30 12:00:00+08:00",
    // The UTC instant of this one is 2026-02-28T18:00:00Z, but the day it names does not exist.
    "2026-02-29T02:00:00+08:00",
  ])("rejects the nonexistent day in %s", (drillDate) => {
    expect(failuresFor(drillDate)).toEqual(INVALID);
  });

  it.each([
    ["2026-04-31", "2026-05-02"],
    ["2026-06-31", "2026-07-02"],
    ["2026-09-31", "2026-10-02"],
    ["2026-11-31", "2026-12-02"],
    ["2027-02-29", "2027-03-02"],
    ["2028-02-30", "2028-03-02"],
    ["2100-02-29", "2100-03-02"],
  ])("rejects the invalid month end %s", (day, nowDay) => {
    expect(failuresFor(`${day}T12:00:00Z`, `${nowDay}T00:00:00Z`)).toEqual(INVALID);
  });

  it.each([
    ["2026-01-31", "2026-02-01"],
    ["2026-02-28", "2026-03-01"],
    ["2026-03-31", "2026-04-01"],
    ["2026-04-30", "2026-05-01"],
    ["2026-05-31", "2026-06-01"],
    ["2026-06-30", "2026-07-01"],
    ["2026-07-31", "2026-08-01"],
    ["2026-08-31", "2026-09-01"],
    ["2026-09-30", "2026-10-01"],
    ["2026-10-31", "2026-11-01"],
    ["2026-11-30", "2026-12-01"],
    ["2026-12-31", "2027-01-01"],
    ["2028-02-29", "2028-03-01"],
    ["2000-02-29", "2000-03-01"],
  ])("accepts the last day of the month %s", (day, nextDay) => {
    expect(failuresFor(`${day}T12:00:00Z`, `${nextDay}T00:00:00Z`)).toEqual([]);
  });

  it.each([
    "2026-02-28",
    "2026-02-28T12:00Z",
    "2026-02-28T12:00:00",
    "2026-02-28T12:00:00.123456Z",
    "2026-02-28t12:00:00z",
    "2026-02-28T12:00:00+0800",
    "2026-02-28 12:00:00+08:00",
    "2026-02-28T24:00:00Z",
  ])("still accepts the ISO-8601 form %s", (drillDate) => {
    expect(failuresFor(drillDate)).toEqual([]);
  });

  it.each([
    ["a missing date", undefined],
    ["null", null],
    ["an empty string", ""],
    ["a number", Date.parse("2026-02-28T12:00:00Z")],
    ["day zero", "2026-02-00T12:00:00Z"],
    ["day 32", "2026-01-32T12:00:00Z"],
    ["month 13", "2025-13-01T12:00:00Z"],
    ["hour 25", "2026-02-28T25:00:00Z"],
    ["an offset of 99:99", "2026-02-28T12:00:00+99:99"],
    // Date.parse accepts everything below and may read another day than the one written.
    ["an offset of 24 hours after a space", "2026-02-28 12:00:00+24:00"],
    ["an offset of 60 minutes after a space", "2026-02-28 12:00:00+0860"],
    ["a nonexistent day without zero padding", "2026-2-30"],
    ["a nonexistent day with slashes", "2026/02/30"],
    ["a nonexistent day in English", "Feb 30 2026 12:00:00 GMT"],
    ["text before the date", "around 2026-02-30"],
    ["a month name after the date", "2026-02-28 Mar"],
  ])("rejects %s", (_name, drillDate) => {
    expect(failuresFor(drillDate)).toEqual(INVALID);
  });

  it.each([
    {
      verdict: "in range",
      instant: "2026-02-28T18:00:00.000Z",
      forms: ["2026-02-28T18:00:00Z", "2026-03-01T02:00:00+08:00", "2026-02-28T13:00:00-05:00", "2026-03-01T02:00:00+0800"],
      failures: [],
    },
    {
      verdict: "exactly at the age limit",
      instant: "2026-02-01T00:00:00.000Z",
      forms: ["2026-02-01T00:00:00Z", "2026-02-01T08:00:00+08:00", "2026-01-31T19:00:00-05:00", "2026-01-31T24:00:00Z"],
      failures: [],
    },
    {
      verdict: "one millisecond past the age limit",
      instant: "2026-01-31T23:59:59.999Z",
      forms: ["2026-01-31T23:59:59.999Z", "2026-02-01T07:59:59.999+08:00", "2026-01-31T18:59:59.999-05:00"],
      failures: [`${label}_STALE:age_hours=720.0:max_age_hours=720`],
    },
    {
      verdict: "one hour past the age limit",
      instant: "2026-01-31T23:00:00.000Z",
      forms: ["2026-01-31T23:00:00Z", "2026-02-01T07:00:00+08:00", "2026-01-31T18:00:00-05:00"],
      failures: [`${label}_STALE:age_hours=721.0:max_age_hours=720`],
    },
    {
      verdict: "exactly now",
      instant: "2026-03-03T00:00:00.000Z",
      forms: ["2026-03-03T00:00:00Z", "2026-03-03T08:00:00+08:00", "2026-03-02T19:00:00-05:00"],
      failures: [],
    },
    {
      verdict: "one millisecond in the future",
      instant: "2026-03-03T00:00:00.001Z",
      forms: ["2026-03-03T00:00:00.001Z", "2026-03-03T08:00:00.001+08:00", "2026-03-02T19:00:00.001-05:00"],
      failures: [`${label}_DATE_IN_FUTURE`],
    },
  ])("gives every form of one instant the same verdict: $verdict", ({ instant, forms, failures }) => {
    for (const form of forms) {
      expect(new Date(form).toISOString()).toBe(instant);
      expect({ form, failures: failuresFor(form) }).toEqual({ form, failures });
    }
  });
});

describe("UV-EXEC-029-DEV-3: nonexistent days through the gate and the command line", () => {
  const NOW = new Date("2026-03-03T00:00:00Z");
  // The command line always uses the real clock, so these limits keep the fixed 2026 records in range.
  const NO_AGE_LIMIT = ["--max-age-hours", "1000000", "--max-drill-age-hours", "1000000"];
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "uv-exec-029-dev-3-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  /** Synthetic records at fixed times: approvals -> drills -> cohort window -> submission. */
  function buildFixedEvidence(): any {
    const evidence = buildCohortEvidence();
    evidence.pilot_operational_authorization.approved_at = "2026-02-25T12:00:00Z";
    for (const signoff of evidence.language_route_model_profile_signoff) signoff.approved_at = "2026-02-25T12:00:00Z";
    for (const { field } of DRILLS) evidence[field].drill_date = "2026-02-28T12:00:00Z";
    evidence.cohort.window_start = "2026-02-27T12:00:00Z";
    evidence.cohort.window_end = "2026-03-02T06:00:00Z";
    evidence.submitted_at = "2026-03-02T18:00:00Z";
    return evidence;
  }

  function runBoth(evidence: unknown) {
    const evidencePath = path.join(tempDir, "evidence.json");
    const manifestPath = path.join(tempDir, "manifest.json");
    const outputPath = path.join(tempDir, "report.json");
    fs.writeFileSync(evidencePath, JSON.stringify(evidence), "utf-8");
    fs.writeFileSync(manifestPath, JSON.stringify(FIXTURE_MANIFEST), "utf-8");
    fs.rmSync(outputPath, { force: true });
    const gate = runPilotAcceptanceGate({ evidencePath, manifestPath, expectedSha: EXPECTED_SHA, now: NOW });
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [
        GATE_SCRIPT,
        ...["--evidence", evidencePath, "--manifest", manifestPath],
        ...["--expected-sha", EXPECTED_SHA, "--output", outputPath],
        ...NO_AGE_LIMIT,
      ],
      { encoding: "utf-8" },
    );
    return { gate, cli: { status, stdout, stderr, output: JSON.parse(fs.readFileSync(outputPath, "utf-8")) } };
  }

  function expectPass(evidence: unknown) {
    const { gate, cli } = runBoth(evidence);
    expect(gate.failures).toEqual([]);
    expect(gate.ok).toBe(true);
    expect(cli.output.failures).toEqual([]);
    expect(cli.status).toBe(0);
    expect(cli.stdout).toContain(PASS_LINE);
  }

  it("accepts the fixed bundle, and a leap day in another year", () => {
    const evidence = buildFixedEvidence();
    expectPass(evidence);

    evidence.pilot_operational_authorization.approved_at = "2024-02-29T12:00:00+08:00";
    expectPass(evidence);
  });

  it.each([
    ...DRILLS.flatMap(({ field, label }) =>
      ["2026-02-29T12:00:00Z", "2026-02-30T12:00:00Z"].map((day) => ({
        name: `${field}.drill_date`,
        day,
        change: (e: any) => (e[field].drill_date = day),
        failures: [`${label}_DATE_MISSING_OR_INVALID`],
        failedKeys: [field as string],
      })),
    ),
    {
      name: "submitted_at",
      day: "2026-02-30T18:00:00Z",
      change: (e: any) => (e.submitted_at = "2026-02-30T18:00:00Z"),
      failures: ["EVIDENCE_SUBMITTED_AT_MISSING_OR_INVALID", "COHORT_WINDOW_UNVERIFIABLE_WITHOUT_SUBMITTED_AT"],
      failedKeys: ["human_exception_rate_full_cohort"],
    },
    {
      name: "cohort.window_start",
      day: "2026-02-29T12:00:00Z",
      change: (e: any) => (e.cohort.window_start = "2026-02-29T12:00:00Z"),
      failures: ["COHORT_WINDOW_START_MISSING_OR_INVALID", "AUTHORIZATION_UNVERIFIABLE_WITHOUT_COHORT_WINDOW_START"],
      failedKeys: ["human_exception_rate_full_cohort", "pilot_operational_authorization"],
    },
    {
      name: "cohort.window_end",
      day: "2026-02-30T06:00:00Z",
      change: (e: any) => (e.cohort.window_end = "2026-02-30T06:00:00Z"),
      failures: ["COHORT_WINDOW_END_MISSING_OR_INVALID"],
      failedKeys: ["human_exception_rate_full_cohort"],
    },
    {
      name: "pilot_operational_authorization.approved_at",
      day: "2025-11-31T12:00:00Z",
      change: (e: any) => (e.pilot_operational_authorization.approved_at = "2025-11-31T12:00:00Z"),
      failures: ["AUTHORIZATION_APPROVED_AT_MISSING_OR_INVALID"],
      failedKeys: ["pilot_operational_authorization"],
    },
    {
      name: "language_route_model_profile_signoff[2].approved_at",
      day: "2026-02-30T12:00:00Z",
      change: (e: any) => (e.language_route_model_profile_signoff[2].approved_at = "2026-02-30T12:00:00Z"),
      failures: [
        `SIGNOFF_ENTRY_INCOMPLETE:${JSON.stringify({
          language: "nan-TW",
          route: "airport-express",
          model_profile: "twm_llm_twm",
          approver: "ops-lead@example.com",
          approved_at: "2026-02-30T12:00:00Z",
        })}`,
      ],
      failedKeys: ["language_route_model_profile_signoff"],
    },
  ])("rejects $day in $name", ({ change, failures, failedKeys }) => {
    const evidence = buildFixedEvidence();
    expectPass(evidence);

    change(evidence);

    const { gate, cli } = runBoth(evidence);
    expect(cli.status).toBe(1);
    expect(cli.stdout).not.toContain(PASS_LINE);
    for (const failure of failures) expect(cli.stderr).toContain(`[FAIL] ${failure}`);
    for (const result of [gate, cli.output]) {
      expect(result.ok).toBe(false);
      expect(result.failures).toEqual(failures);
      const { required_acceptance: keys } = result.report;
      expect(Object.keys(keys).filter((key) => !keys[key]).sort()).toEqual([...failedKeys].sort());
    }
  });
});
