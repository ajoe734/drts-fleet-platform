import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  collectAndVerifyArtifacts,
  evaluateDryRunVerdict,
  matchesPreparedRun,
} from "../../../tools/voice-d2-live-provider/cli.mjs";
import { reserveRunBudget } from "../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import {
  D2_CASE_IDS,
  parseDispatchInputs,
} from "../../../tools/voice-d2-live-provider/offline-contract.mjs";
import { PREPARED_CASE_IDS } from "../../../tools/voice-d2-live-provider/prepared-case-requirements.mjs";
import {
  buildCaseResultsReport,
  buildCohortReport,
  buildManifest,
} from "../../../tools/voice-d2-live-provider/report-builder.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const CLI_PATH = join(REPO_ROOT, "tools/voice-d2-live-provider/cli.mjs");
const WORKFLOW_PATH = join(
  REPO_ROOT,
  ".github/workflows/voice-d2-live-provider-probe.yml",
);
const SCHEMA_PATH = join(
  REPO_ROOT,
  "tests/fixtures/voice-customer-service/cohort-report.schema.json",
);
const OFFLINE_FETCH_GUARD =
  'data:text/javascript,globalThis.fetch=async()=>{throw new Error("offline_network_disabled")}';

// Exact identifiers from run 50642240561 documented in
// docs/04-uat/project-progress-verification-20261220.md §4.2.
const RUN_50642240561 = Object.freeze({
  candidate_sha: "06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d",
  tool_sha: "5dc60feff7d3b0c087433b3a985906cf35c091de",
  run_id: "50642240561",
  run_url:
    "https://github.com/ajoe734/drts-fleet-platform/actions/runs/50642240561",
  job_name: "voice-d2-probe-50642240561",
  job_execution: "voice-d2-probe-50642240561-exec1",
  image_digest:
    "sha256:793bf00a0b7c00757ad7f57764f528d45ac4c44db9fe76e31f75100e21de6934",
  project_id: "drts-dev-devcc-20260825",
  region: "us-central1",
  cases: [...D2_CASE_IDS],
  dry_run: true,
});

const SAMPLE_PROFILE = Object.freeze({
  provider: "vertex_gemini_live",
  model_version: "gemini-live-2.5-flash-native-audio",
  audio_config_version: "2026-12-12.synthetic.v1:ulaw-8khz-20ms",
  prompt_version: "2026-12-12.synthetic.v1",
  tool_contract_version: "2026-12-07.v1",
  tool_registry_sha256: "a".repeat(64),
});

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "voice-d2-dry-run-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCli(args, env) {
  const res = spawnSync(
    process.execPath,
    ["--import", OFFLINE_FETCH_GUARD, CLI_PATH, ...args],
    {
      env: {
        PATH: process.env.PATH ?? "",
        ...env,
      },
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  assert.ifError(res.error);
  return res;
}

function makeCliEnv(workDir, overrides = {}) {
  return {
    CANDIDATE_SHA: RUN_50642240561.candidate_sha,
    CASES: RUN_50642240561.cases.join(","),
    DRY_RUN: "true",
    TOOL_SHA: RUN_50642240561.tool_sha,
    IMAGE_DIGEST: RUN_50642240561.image_digest,
    GITHUB_RUN_ID: RUN_50642240561.run_id,
    GITHUB_RUN_URL: RUN_50642240561.run_url,
    D2_JOB_NAME: RUN_50642240561.job_name,
    D2_JOB_EXECUTION: RUN_50642240561.job_execution,
    D2_JOB_STATUS: "succeeded",
    D2_PREFLIGHT_OK: "true",
    D2_IAM_CHECK_OK: "true",
    D2_COLLECT_OUTCOME: "success",
    DEV_GCP_PROJECT_ID: RUN_50642240561.project_id,
    DEV_GCP_REGION: RUN_50642240561.region,
    D2_CANDIDATE_ROOT: REPO_ROOT,
    D2_COHORT_SCHEMA_PATH: SCHEMA_PATH,
    D2_ARTIFACT_DIR: join(workDir, "artifacts"),
    D2_JOB_BUNDLE_PATH: join(workDir, "job-sanitized-bundle.json"),
    D2_COLLECT_RESULT_OUT: join(workDir, "collect-result.json"),
    D2_COLLECT_RESULT_PATH: join(workDir, "collect-result.json"),
    D2_DEPLOYER_PRINCIPAL_SHA256: "1".repeat(64),
    D2_RUNTIME_PRINCIPAL_SHA256: "2".repeat(64),
    D2_BLOCKER_REASON: "no_hosted_evidence",
    ...overrides,
  };
}

function makeValidDryRunBundle(meta = RUN_50642240561) {
  const inputs = parseDispatchInputs({
    candidate_sha: meta.candidate_sha,
    cases: meta.cases,
    dry_run: true,
  });
  const executedAt = "2026-12-20T15:14:00.000Z";
  const caseResults = buildCaseResultsReport({
    inputs,
    evaluatedCases: null,
    defaultNotRunReason: "dry_run",
    executed_at: executedAt,
  });
  const manifest = buildManifest({
    candidate_sha: inputs.candidate_sha,
    tool_sha: meta.tool_sha,
    image_digest: meta.image_digest,
    run_id: meta.run_id,
    run_url: meta.run_url,
    job_name: meta.job_name,
    job_execution: meta.job_execution,
    project_id: meta.project_id,
    region: meta.region,
    dry_run: true,
    selected_cases: inputs.cases,
    profile_identity: SAMPLE_PROFILE,
    budget_reservation: reserveRunBudget({
      cases: inputs.cases,
      dry_run: true,
    }),
    iam_preflight: {
      metadata_server_reachable: true,
      metadata_token_obtained: true,
      api_health_reachable: true,
      api_sha_match: {
        ok: true,
        exact_match: false,
        observed_sha: "absent_or_invalid",
      },
      negative_config_subprocess_check: {
        ok: true,
        health_ok: true,
        ready_status_code: 503,
        ready_reason: "voice_runtime_not_production_capable",
      },
    },
    schema_check: { ok: true, candidate_migration_count: 1 },
    executed_at: executedAt,
  });
  const cohortReport = buildCohortReport({
    report_id: `voice-d2-${inputs.candidate_sha.slice(0, 12)}-${meta.run_id}`,
    candidate_sha: inputs.candidate_sha,
    profile_identity: SAMPLE_PROFILE,
    case_results_report: caseResults,
    executed_synthetic_calls_count: 0,
    executed_at: executedAt,
  });
  return {
    d2_harness_channel: "sanitized_bundle",
    ok: true,
    manifest,
    case_results: caseResults,
    cohort_report: cohortReport,
    timeline_events: [],
    caller_matrix: { va_a01: { ok: true } },
  };
}

function assertFiveArtifactFiles(artifactDir) {
  const files = readdirSync(artifactDir).sort();
  assert.deepEqual(files, [
    "caller-matrix.json",
    "case-results.json",
    "cohort-report.json",
    "manifest.json",
    "timeline.json",
  ]);
}

test("reproduces run 50642240561: deploy_failed with empty execution preserves sanitized fallback artifacts and fails verdict", () => {
  withTempDir((workDir) => {
    const env = makeCliEnv(workDir, {
      D2_JOB_EXECUTION: "",
      D2_JOB_STATUS: "deploy_failed",
      D2_BLOCKER_REASON: "no_hosted_evidence",
    });
    const collect = runCli(["collect"], env);
    assert.equal(collect.status, 0, collect.stderr);
    const collectJson = JSON.parse(collect.stdout);
    assert.equal(collectJson.ok, true);
    assert.equal(collectJson.bundle_source, "fallback_missing_evidence");
    assert.equal(collectJson.verified_job_bundle, false);
    assert.equal(collectJson.fallback_report, true);
    assert.equal(collectJson.bundle_rejection_reason, "bundle_file_missing");

    assertFiveArtifactFiles(env.D2_ARTIFACT_DIR);
    const caseResults = JSON.parse(
      readFileSync(join(env.D2_ARTIFACT_DIR, "case-results.json"), "utf8"),
    );
    assert.equal(caseResults.summary.pass, 0);
    assert.equal(caseResults.summary.not_run, 8);
    assert.ok(
      caseResults.case_results.every(
        (r) => r.status === "not_run" && r.reason === "no_hosted_evidence",
      ),
    );
    const manifest = JSON.parse(
      readFileSync(join(env.D2_ARTIFACT_DIR, "manifest.json"), "utf8"),
    );
    assert.equal(manifest.not_vcs_integration_001_acceptance, true);
    assert.equal(manifest.iam_preflight.blocked, true);
    assert.equal(manifest.iam_preflight.blocker_reason, "no_hosted_evidence");

    const verdict = runCli(["verify-dry-run"], env);
    assert.equal(verdict.status, 1);
    const verdictJson = JSON.parse(verdict.stdout);
    assert.equal(verdictJson.ok, false);
    assert.equal(verdictJson.verdict, "dry_run_failed");
    assert.equal(verdictJson.verified_job_bundle, false);
    assert.equal(verdictJson.zero_provider_sessions_verified, false);
    for (const code of [
      "job_deploy_failed",
      "missing_job_execution",
      "missing_verified_job_bundle",
      "bundle_file_missing",
    ]) {
      assert.ok(
        verdictJson.reasons.includes(code),
        `expected ${code} in ${JSON.stringify(verdictJson.reasons)}`,
      );
    }
  });
});

test("execute_failed, empty execution, failed, and timeout always preserve fallback artifacts and fail verdict even if a bundle exists", () => {
  const cases = [
    {
      label: "execute_failed_empty_execution",
      overrides: { D2_JOB_STATUS: "execute_failed", D2_JOB_EXECUTION: "" },
      expectedCodes: ["job_execute_failed", "missing_job_execution"],
    },
    {
      label: "execution_failed",
      overrides: { D2_JOB_STATUS: "failed" },
      expectedCodes: ["job_execution_failed", "job_not_succeeded"],
    },
    {
      label: "execution_timeout",
      overrides: { D2_JOB_STATUS: "timeout" },
      expectedCodes: ["job_execution_timeout", "job_not_succeeded"],
    },
    {
      label: "succeeded_without_execution",
      overrides: { D2_JOB_STATUS: "succeeded", D2_JOB_EXECUTION: "" },
      expectedCodes: ["missing_job_execution", "bundle_run_mismatch"],
    },
  ];
  for (const tc of cases) {
    withTempDir((workDir) => {
      const env = makeCliEnv(workDir, tc.overrides);
      // Even when a bundle file is present on disk, non-succeeded job status must reject it.
      writeFileSync(
        env.D2_JOB_BUNDLE_PATH,
        JSON.stringify(makeValidDryRunBundle()),
        "utf8",
      );
      const collect = runCli(["collect"], env);
      assert.equal(collect.status, 0, `${tc.label}: ${collect.stderr}`);
      const collectJson = JSON.parse(collect.stdout);
      assert.equal(collectJson.verified_job_bundle, false, tc.label);
      assert.equal(collectJson.fallback_report, true, tc.label);
      assertFiveArtifactFiles(env.D2_ARTIFACT_DIR);

      const verdict = runCli(["verify-dry-run"], env);
      assert.equal(verdict.status, 1, tc.label);
      const verdictJson = JSON.parse(verdict.stdout);
      assert.equal(verdictJson.ok, false, tc.label);
      for (const code of tc.expectedCodes) {
        assert.ok(
          verdictJson.reasons.includes(code),
          `${tc.label}: expected ${code} in ${JSON.stringify(verdictJson.reasons)}`,
        );
      }
    });
  }
});

test("missing, empty, invalid JSON, wrong channel, and privacy_blocked bundles preserve fallback artifacts and fail verdict", () => {
  const variants = [
    {
      name: "missing",
      write: null,
      expectedReason: "bundle_file_missing",
    },
    {
      name: "empty",
      write: () => "   \n",
      expectedReason: "bundle_file_empty",
    },
    {
      name: "invalid_json",
      write: () => "{not-json",
      expectedReason: "bundle_json_invalid",
    },
    {
      name: "wrong_channel",
      write: () =>
        JSON.stringify({
          ...makeValidDryRunBundle(),
          d2_harness_channel: "job_runner_error",
        }),
      expectedReason: "bundle_channel_invalid",
    },
    {
      name: "privacy_blocked",
      write: () =>
        JSON.stringify({
          ...makeValidDryRunBundle(),
          ok: false,
          privacy_blocked: true,
        }),
      expectedReason: "bundle_privacy_blocked",
    },
  ];
  for (const v of variants) {
    withTempDir((workDir) => {
      const env = makeCliEnv(workDir);
      if (v.write) {
        writeFileSync(env.D2_JOB_BUNDLE_PATH, v.write(), "utf8");
      }
      const collect = runCli(["collect"], env);
      assert.equal(collect.status, 0, `${v.name}: ${collect.stderr}`);
      const collectJson = JSON.parse(collect.stdout);
      assert.equal(collectJson.verified_job_bundle, false, v.name);
      assert.equal(collectJson.fallback_report, true, v.name);
      assert.equal(
        collectJson.bundle_rejection_reason,
        v.expectedReason,
        v.name,
      );
      assertFiveArtifactFiles(env.D2_ARTIFACT_DIR);

      const verdict = runCli(["verify-dry-run"], env);
      assert.equal(verdict.status, 1, v.name);
      const verdictJson = JSON.parse(verdict.stdout);
      assert.equal(verdictJson.ok, false, v.name);
      assert.ok(verdictJson.reasons.includes(v.expectedReason), v.name);
    });
  }
});

test("matchesPreparedRun and collect reject version, identity, and target mismatches on standard 8-case dry runs", () => {
  const inputs = parseDispatchInputs({
    candidate_sha: RUN_50642240561.candidate_sha,
    cases: RUN_50642240561.cases,
    dry_run: true,
  });
  const baseExpected = {
    tool_sha: RUN_50642240561.tool_sha,
    run_id: RUN_50642240561.run_id,
    run_url: RUN_50642240561.run_url,
    job_name: RUN_50642240561.job_name,
    job_execution: RUN_50642240561.job_execution,
    image_digest: RUN_50642240561.image_digest,
    project_id: RUN_50642240561.project_id,
    region: RUN_50642240561.region,
    job_status: "succeeded",
  };
  const validBundle = makeValidDryRunBundle();
  assert.equal(matchesPreparedRun(validBundle, inputs, baseExpected), true);

  const mutations = [
    [
      "manifest_candidate_sha",
      (b) => (b.manifest.candidate_sha = "f".repeat(40)),
    ],
    [
      "results_candidate_sha",
      (b) => (b.case_results.candidate_sha = "f".repeat(40)),
    ],
    [
      "cohort_candidate_sha",
      (b) => (b.cohort_report.candidate_sha = "f".repeat(40)),
    ],
    ["tool_sha", (b) => (b.manifest.tool_sha = "e".repeat(40))],
    [
      "image_digest_mismatch",
      (b) => (b.manifest.image_digest = "sha256:" + "0".repeat(64)),
    ],
    ["image_digest_not_built", (b) => (b.manifest.image_digest = "not_built")],
    [
      "job_execution_mismatch",
      (b) => (b.manifest.job_execution = "other-exec"),
    ],
    ["job_name_mismatch", (b) => (b.manifest.job_name = "other-job")],
    ["run_id_mismatch", (b) => (b.manifest.run_id = "999")],
    [
      "run_url_mismatch",
      (b) => (b.manifest.run_url = "https://example.invalid/run"),
    ],
    [
      "project_id_mismatch",
      (b) => (b.manifest.gcp_project_id = "other-project"),
    ],
    [
      "suspended_project",
      (b) => (b.manifest.gcp_project_id = "nodal-alloy-503700-s3"),
    ],
    ["region_mismatch", (b) => (b.manifest.gcp_region = "asia-east1")],
    [
      "selected_cases_mismatch",
      (b) => (b.manifest.selected_cases = ["VA-A01"]),
    ],
    ["fallback_blocked_flag", (b) => (b.manifest.iam_preflight.blocked = true)],
    ["dry_run_false_in_manifest", (b) => (b.manifest.dry_run = false)],
    ["dry_run_false_in_results", (b) => (b.case_results.dry_run = false)],
    [
      "unexpected_prepared_row",
      (b) =>
        b.case_results.case_results.push({
          case_id: "VA-C07",
          status: "not_run",
          reason: "dry_run",
          evidence_refs: [],
        }),
    ],
  ];

  for (const [label, mutate] of mutations) {
    const bundle = structuredClone(validBundle);
    mutate(bundle);
    assert.equal(
      matchesPreparedRun(bundle, inputs, baseExpected),
      false,
      label,
    );
    withTempDir((workDir) => {
      const bundlePath = join(workDir, "bundle.json");
      const outDir = join(workDir, "artifacts");
      writeFileSync(bundlePath, JSON.stringify(bundle), "utf8");
      const collected = collectAndVerifyArtifacts({
        bundlePath,
        outDir,
        schemaPath: SCHEMA_PATH,
        candidateRoot: REPO_ROOT,
        fallbackMeta: {
          ...RUN_50642240561,
          job_status: "succeeded",
          blocker_reason: "no_hosted_evidence",
        },
      });
      assert.equal(collected.verified_job_bundle, false, label);
      assert.equal(collected.fallback_report, true, label);
      assert.equal(
        collected.bundle_rejection_reason,
        "bundle_run_mismatch",
        label,
      );
      assertFiveArtifactFiles(outDir);
    });
  }

  for (const [label, expectedPatch] of [
    ["expected_not_executed", { job_execution: "not_executed" }],
    ["expected_local_execution", { job_execution: "local" }],
    ["expected_unverified_project", { project_id: "unverified" }],
    ["expected_suspended_project", { project_id: "nodal-alloy-503700-s3" }],
  ]) {
    assert.equal(
      matchesPreparedRun(validBundle, inputs, {
        ...baseExpected,
        ...expectedPatch,
      }),
      false,
      label,
    );
  }
});

test("zero provider sessions, non-acceptance flag, case verdicts, runtime preflight, and privacy violations fail dry-run verdict", () => {
  const secretToken = "ya29.synthetic_secret_token_never_echoed_123456";
  const cases = [
    [
      "nonzero_planned_sessions",
      (b) => (b.manifest.budget_reservation.planned_provider_sessions = 1),
      "nonzero_planned_provider_sessions",
    ],
    [
      "nonzero_provider_usd",
      (b) =>
        (b.manifest.budget_reservation.breakdown_usd.provider_sessions_usd = 0.01),
      "nonzero_provider_budget_breakdown",
    ],
    [
      "nonzero_tts_usd",
      (b) =>
        (b.manifest.budget_reservation.breakdown_usd.tts_synthesis_usd = 0.01),
      "nonzero_provider_budget_breakdown",
    ],
    [
      "nonzero_executed_synthetic_calls",
      (b) =>
        (b.cohort_report.denominator_integrity.synthetic_audio_or_text_count = 1),
      "nonzero_executed_synthetic_calls",
    ],
    [
      "nonzero_real_human_audio",
      (b) => (b.cohort_report.denominator_integrity.real_human_audio_count = 1),
      "nonzero_real_human_audio",
    ],
    [
      "nonzero_completion_metric",
      (b) => {
        b.cohort_report.metrics.ai_task_completion_rate.numerator = 1;
        b.cohort_report.metrics.ai_task_completion_rate.rate = 0.125;
      },
      "nonzero_dry_run_completion_metric",
    ],
    [
      "nonzero_timeline_events",
      (b) =>
        b.timeline_events.push({
          case_id: "VA-A01",
          event_type: "session_opened",
          elapsed_ms: 100,
        }),
      "nonzero_timeline_events",
    ],
    [
      "missing_non_acceptance_flag",
      (b) => (b.manifest.not_vcs_integration_001_acceptance = false),
      "missing_non_acceptance_flag",
    ],
    [
      "case_pass_in_dry_run",
      (b) => {
        b.case_results.case_results[0].status = "pass";
        b.case_results.summary.pass = 1;
        b.case_results.summary.not_run = 7;
      },
      "dry_run_case_results_invalid",
    ],
    [
      "case_wrong_reason",
      (b) => (b.case_results.case_results[0].reason = "no_hosted_evidence"),
      "dry_run_case_results_invalid",
    ],
    [
      "case_evidence_refs_present",
      (b) => (b.case_results.case_results[0].evidence_refs = ["ref-1"]),
      "dry_run_case_results_invalid",
    ],
    [
      "case_observed_events_nonzero",
      (b) => (b.case_results.case_results[0].observed_events_count = 1),
      "dry_run_case_results_invalid",
    ],
    [
      "missing_runtime_preflight",
      (b) => (b.manifest.iam_preflight = { blocked: false }),
      "missing_job_runtime_preflight",
    ],
    [
      "privacy_violation",
      (b) => (b.caller_matrix = { note: secretToken }),
      "bundle_privacy_violation",
    ],
  ];

  for (const [label, mutate, expectedCode] of cases) {
    withTempDir((workDir) => {
      const env = makeCliEnv(workDir);
      const bundle = makeValidDryRunBundle();
      mutate(bundle);
      writeFileSync(env.D2_JOB_BUNDLE_PATH, JSON.stringify(bundle), "utf8");
      const collect = runCli(["collect"], env);
      const verdict = runCli(["verify-dry-run"], env);
      assert.equal(verdict.status, 1, label);
      assert.ok(!verdict.stdout.includes(secretToken), label);
      assert.ok(!collect.stdout.includes(secretToken), label);
      const verdictJson = JSON.parse(verdict.stdout);
      assert.equal(verdictJson.ok, false, label);
      assert.ok(
        verdictJson.reasons.includes(expectedCode),
        `${label}: expected ${expectedCode} in ${JSON.stringify(verdictJson.reasons)}`,
      );
    });
  }
});

test("preflight and IAM check failures fail dry-run verdict while preserving fallback artifacts", () => {
  for (const [override, expectedCode] of [
    [{ D2_PREFLIGHT_OK: "false" }, "preflight_failed"],
    [{ D2_IAM_CHECK_OK: "false" }, "iam_check_failed"],
  ]) {
    withTempDir((workDir) => {
      const env = makeCliEnv(workDir, {
        ...override,
        D2_JOB_STATUS: "",
        D2_JOB_EXECUTION: "",
      });
      const collect = runCli(["collect"], env);
      assert.equal(collect.status, 0);
      assertFiveArtifactFiles(env.D2_ARTIFACT_DIR);

      const verdict = runCli(["verify-dry-run"], env);
      assert.equal(verdict.status, 1);
      const verdictJson = JSON.parse(verdict.stdout);
      assert.equal(verdictJson.ok, false);
      assert.ok(verdictJson.reasons.includes(expectedCode));
    });
  }
});

test("valid same-version succeeded dry-run bundles (8-case, subset, and prepared) pass verify-dry-run without counting 8-case passes", () => {
  const scenarios = [
    { name: "full_8_cases", cases: [...D2_CASE_IDS], expectedTotal: 8 },
    { name: "subset_cases", cases: ["VA-A01", "VA-A02"], expectedTotal: 8 },
    {
      name: "prepared_cases",
      cases: [...PREPARED_CASE_IDS],
      expectedTotal: 8 + PREPARED_CASE_IDS.length,
    },
  ];

  for (const sc of scenarios) {
    withTempDir((workDir) => {
      const meta = { ...RUN_50642240561, cases: sc.cases };
      const env = makeCliEnv(workDir, { CASES: sc.cases.join(",") });
      writeFileSync(
        env.D2_JOB_BUNDLE_PATH,
        JSON.stringify(makeValidDryRunBundle(meta)),
        "utf8",
      );

      const collect = runCli(["collect"], env);
      assert.equal(collect.status, 0, `${sc.name}: ${collect.stderr}`);
      const collectJson = JSON.parse(collect.stdout);
      assert.equal(collectJson.ok, true, sc.name);
      assert.equal(collectJson.bundle_source, "verified_job_bundle", sc.name);
      assert.equal(collectJson.verified_job_bundle, true, sc.name);
      assert.equal(collectJson.fallback_report, false, sc.name);
      assert.equal(collectJson.bundle_rejection_reason, null, sc.name);
      assert.ok(existsSync(env.D2_COLLECT_RESULT_OUT), sc.name);
      assertFiveArtifactFiles(env.D2_ARTIFACT_DIR);

      const verdict = runCli(["verify-dry-run"], env);
      assert.equal(verdict.status, 0, `${sc.name}: ${verdict.stdout}`);
      const verdictJson = JSON.parse(verdict.stdout);
      assert.equal(verdictJson.ok, true, sc.name);
      assert.equal(verdictJson.verdict, "dry_run_verified", sc.name);
      assert.deepEqual(verdictJson.reasons, [], sc.name);
      assert.equal(verdictJson.verified_job_bundle, true, sc.name);
      assert.equal(verdictJson.zero_provider_sessions_verified, true, sc.name);
      assert.equal(
        verdictJson.not_vcs_integration_001_acceptance,
        true,
        sc.name,
      );

      const caseResults = JSON.parse(
        readFileSync(join(env.D2_ARTIFACT_DIR, "case-results.json"), "utf8"),
      );
      assert.equal(caseResults.summary.total, sc.expectedTotal, sc.name);
      assert.equal(caseResults.summary.pass, 0, sc.name);
      assert.equal(caseResults.summary.fail, 0, sc.name);
      assert.equal(caseResults.summary.not_run, sc.expectedTotal, sc.name);

      const timeline = JSON.parse(
        readFileSync(join(env.D2_ARTIFACT_DIR, "timeline.json"), "utf8"),
      );
      assert.equal(timeline.event_count, 0, sc.name);
      assert.deepEqual(timeline.events, [], sc.name);

      // Direct exported call also passes.
      const direct = evaluateDryRunVerdict({
        expected: meta,
        jobStatus: "succeeded",
        preflightOk: true,
        iamCheckOk: true,
        collectOutcome: "success",
        collectResultPath: env.D2_COLLECT_RESULT_PATH,
        bundlePath: env.D2_JOB_BUNDLE_PATH,
        artifactDir: env.D2_ARTIFACT_DIR,
        schemaPath: SCHEMA_PATH,
      });
      assert.equal(direct.ok, true, sc.name);
    });
  }
});

test("workflow preserves PR #4166 fix, manual trigger, masking, live guards, failure upload, dry-run verdict gate, and cleanup order", () => {
  const workflow = readFileSync(WORKFLOW_PATH, "utf8");
  assert.match(workflow, /^on:\n\s+workflow_dispatch:/m);
  const onBlock = workflow.slice(
    workflow.indexOf("\non:\n"),
    workflow.indexOf("\npermissions:"),
  );
  assert.doesNotMatch(onBlock, /^\s+(push|pull_request|schedule):/m);
  assert.match(workflow, /sed -n 's\/\^secret_mounts=\/\/p'/);
  assert.doesNotMatch(workflow, /awk -F= '\{print \$2\}'/);
  assert.match(workflow, /::add-mask::/);
  assert.match(workflow, /export -n D2_PREPARED_GRANT_BASE64/);
  assert.doesNotMatch(workflow, /set -x/);
  assert.match(workflow, /VOICE_D2_PREPARED_GRANT_SECRET_VERSION/);
  assert.match(workflow, /VOICE_D2_C07_PGSERVICE_SECRET_VERSION/);
  assert.match(workflow, /VOICE_D2_G08_PGSERVICE_SECRET_VERSION/);
  assert.match(workflow, /vertex_ai_api_not_enabled/);
  assert.doesNotMatch(
    workflow,
    /status=deploy_failed[\s\S]{0,120}blocker_reason=missing_iam/,
  );
  assert.match(workflow, /status=execute_failed/);

  const deployIdx = workflow.indexOf(
    "Deploy and execute ephemeral Cloud Run Job",
  );
  const collectIdx = workflow.indexOf("Collect sanitized Job bundle");
  const uploadIdx = workflow.indexOf("Upload verified D2 artifact bundle");
  const verifyIdx = workflow.indexOf(
    "Verify dry-run Job execution, read-back bundle, and zero-session evidence",
  );
  const cleanupIdx = workflow.indexOf(
    "Cancel active execution and delete ephemeral Cloud Run Job",
  );
  assert.ok(deployIdx > 0);
  assert.ok(deployIdx < collectIdx);
  assert.ok(collectIdx < uploadIdx);
  assert.ok(uploadIdx < verifyIdx);
  assert.ok(verifyIdx < cleanupIdx);
  assert.match(
    workflow.slice(verifyIdx, cleanupIdx),
    /if:\s*always\(\) && steps\.inputs\.outcome == 'success' && steps\.inputs\.outputs\.dry_run == 'true'/,
  );
  assert.match(
    workflow.slice(verifyIdx, cleanupIdx),
    /cli\.mjs verify-dry-run/,
  );
  assert.match(
    workflow.slice(cleanupIdx),
    /if:\s*always\(\) && steps\.auth\.outcome == 'success'/,
  );
});
