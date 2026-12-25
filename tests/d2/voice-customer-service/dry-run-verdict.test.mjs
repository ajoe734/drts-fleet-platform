import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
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
  evaluateLiveCollectVerdict,
  matchesPreparedRun,
} from "../../../tools/voice-d2-live-provider/cli.mjs";
import {
  reserveRunBudget,
  scanObjectForDeniedPatterns,
} from "../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import {
  D2_CASE_IDS,
  parseDispatchInputs,
} from "../../../tools/voice-d2-live-provider/offline-contract.mjs";
import { PREPARED_CASE_IDS } from "../../../tools/voice-d2-live-provider/prepared-case-requirements.mjs";
import {
  buildCaseResultsReport,
  buildCohortReport,
  buildManifest,
  loadCohortReportSchema,
  validateAgainstCohortSchema,
} from "../../../tools/voice-d2-live-provider/report-builder.mjs";
import { inspectCandidateSource } from "../../../tools/voice-d2-live-provider/static-inspector.mjs";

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

const REPO_STATIC_INSPECTION = inspectCandidateSource(REPO_ROOT);

function makeCandidateProfileIdentity(
  staticInspection = REPO_STATIC_INSPECTION,
) {
  return {
    provider: "vertex_gemini_live",
    model_version: "gemini-live-2.5-flash-native-audio",
    audio_config_version: "2026-12-12.synthetic.v1:ulaw-8khz-20ms",
    prompt_version: "2026-12-12.synthetic.v1",
    tool_contract_version: staticInspection.va_a02.tool_contract_version,
    tool_registry_sha256: staticInspection.va_a02.tool_registry_sha256,
  };
}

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
  const callerMatrix = structuredClone(REPO_STATIC_INSPECTION);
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
    profile_identity: makeCandidateProfileIdentity(callerMatrix),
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
    schema_check: structuredClone(callerMatrix.migrations),
    executed_at: executedAt,
  });
  const cohortReport = buildCohortReport({
    report_id: `voice-d2-${inputs.candidate_sha.slice(0, 12)}-${meta.run_id}`,
    candidate_sha: inputs.candidate_sha,
    profile_identity: makeCandidateProfileIdentity(callerMatrix),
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
    caller_matrix: callerMatrix,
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

function assertSafeArtifacts(artifactDir, forbiddenSubstrings = []) {
  assertFiveArtifactFiles(artifactDir);
  for (const filename of [
    "caller-matrix.json",
    "case-results.json",
    "cohort-report.json",
    "manifest.json",
    "timeline.json",
  ]) {
    const raw = readFileSync(join(artifactDir, filename), "utf8");
    const parsed = JSON.parse(raw);
    assert.equal(
      scanObjectForDeniedPatterns(parsed).ok,
      true,
      `${filename} failed privacy scan`,
    );
    for (const forbidden of forbiddenSubstrings) {
      assert.equal(
        raw.includes(forbidden),
        false,
        `${filename} leaked forbidden text`,
      );
    }
  }
}

function extractRunJobScript(workflowText, templateValues) {
  const lines = workflowText.split(/\r?\n/);
  const idIdx = lines.findIndex((line) => /^\s+id:\s*run_job\s*$/.test(line));
  assert.ok(idIdx > 0, "id: run_job step not found");
  const runIdx = lines.findIndex(
    (line, idx) => idx > idIdx && /^\s+run:\s*\|\s*$/.test(line),
  );
  assert.ok(runIdx > idIdx, "run: | block for run_job not found");
  const stepIndent = lines[idIdx].match(/^(\s*)/)[1].length;
  const bodyLines = [];
  for (let i = runIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === "") {
      bodyLines.push("");
      continue;
    }
    const indent = line.match(/^(\s*)/)[1].length;
    if (indent <= stepIndent && /^\s*-\s+name:/.test(line)) {
      break;
    }
    bodyLines.push(line);
  }
  const nonEmptyIndents = bodyLines
    .filter((line) => line.trim() !== "")
    .map((line) => line.match(/^(\s*)/)[1].length);
  const baseIndent = Math.min(...nonEmptyIndents);
  let script = bodyLines
    .map((line) => (line.trim() === "" ? "" : line.slice(baseIndent)))
    .join("\n");
  script = script.replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (_, expr) => {
    const key = expr.trim();
    assert.ok(
      Object.prototype.hasOwnProperty.call(templateValues, key),
      `missing template value for \${{ ${key} }}`,
    );
    return templateValues[key];
  });
  assert.doesNotMatch(script, /\$\{\{/, "unexpanded workflow expression");
  return script;
}

function runJobStepWithStubs({
  workDir,
  dryRun,
  cases = D2_CASE_IDS,
  gcloudScript,
  stubSleep = false,
}) {
  const workflow = readFileSync(WORKFLOW_PATH, "utf8");
  const templateValues = {
    "steps.target.outputs.project_id": RUN_50642240561.project_id,
    "steps.target.outputs.region": RUN_50642240561.region,
    "steps.inputs.outputs.job_name": RUN_50642240561.job_name,
    "steps.target.outputs.registry": `us-central1-docker.pkg.dev/${RUN_50642240561.project_id}/drts`,
    "steps.build.outputs.digest": RUN_50642240561.image_digest,
    "steps.iam_check.outputs.secret_mounts": "",
    "steps.iam_check.outputs.api_url": "https://api.example.invalid",
    "steps.target.outputs.cloudsql": "",
    "steps.inputs.outputs.candidate_sha": RUN_50642240561.candidate_sha,
    "steps.inputs.outputs.tool_sha": RUN_50642240561.tool_sha,
    "steps.inputs.outputs.cases": cases.join(","),
    "steps.inputs.outputs.dry_run": String(dryRun),
    "github.run_id": RUN_50642240561.run_id,
    "steps.inputs.outputs.run_url": RUN_50642240561.run_url,
    "steps.runtime_identity.outputs.runtime_principal_sha256": "2".repeat(64),
  };
  const script = extractRunJobScript(workflow, templateValues);
  const binDir = join(workDir, "bin");
  mkdirSync(binDir, { recursive: true });
  const gcloudPath = join(binDir, "gcloud");
  writeFileSync(gcloudPath, gcloudScript, "utf8");
  chmodSync(gcloudPath, 0o755);
  if (stubSleep) {
    const sleepPath = join(binDir, "sleep");
    writeFileSync(sleepPath, "#!/usr/bin/env bash\nexit 0\n", "utf8");
    chmodSync(sleepPath, 0o755);
  }
  const outputPath = join(workDir, "github-output.txt");
  writeFileSync(outputPath, "", "utf8");
  const res = spawnSync("bash", ["-c", script], {
    env: {
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      GITHUB_OUTPUT: outputPath,
      RUNTIME_SA: "runtime-sa@example.invalid",
      VOICE_D2_SYNTHETIC_DNIS_VAL: "",
      PREPARED_LIVE: "false",
      D2_PREPARED_GRANT_SHA256: "",
      VOICE_D2_PREPARED_GRANT_SECRET_VERSION: "",
      DEV_VOICE_NATIVE_PROVIDER: "gemini_live",
      VOICE_D2_G08_PGSERVICE_SECRET_VERSION: "",
      VOICE_D2_C07_PGSERVICE_SECRET_VERSION: "",
      VOICE_PBX_CARRIER_ENDPOINT_NAME: "",
      VOICE_PBX_STASIS_APP_NAME: "",
    },
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.ifError(res.error);
  const outputs = {};
  for (const line of readFileSync(outputPath, "utf8").split(/\r?\n/)) {
    if (!line) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx > 0) {
      outputs[line.slice(0, eqIdx)] = line.slice(eqIdx + 1);
    }
  }
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    outputs,
  };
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
      assert.equal(collect.status, 0, `${label}: ${collect.stderr}`);
      assertSafeArtifacts(env.D2_ARTIFACT_DIR, [secretToken]);
      const verdict = runCli(
        ["verify-dry-run"],
        makeCliEnv(workDir, {
          D2_COLLECT_OUTCOME: collect.status === 0 ? "success" : "failure",
        }),
      );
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
        candidateRoot: REPO_ROOT,
      });
      assert.equal(direct.ok, true, sc.name);
    });
  }
});

test("F1: missing or invalid caller_matrix, null collect-result/artifacts, and tampered on-disk artifacts fail dry-run verdict", () => {
  // Missing / invalid caller_matrix in bundle must not be silently replaced with {}.
  for (const [label, mutate] of [
    ["missing_caller_matrix", (b) => delete b.caller_matrix],
    ["null_caller_matrix", (b) => (b.caller_matrix = null)],
    ["array_caller_matrix", (b) => (b.caller_matrix = [])],
    ["empty_caller_matrix", (b) => (b.caller_matrix = {})],
  ]) {
    withTempDir((workDir) => {
      const env = makeCliEnv(workDir);
      const bundle = makeValidDryRunBundle();
      mutate(bundle);
      writeFileSync(env.D2_JOB_BUNDLE_PATH, JSON.stringify(bundle), "utf8");

      const collect = runCli(["collect"], env);
      assert.equal(collect.status, 0, `${label}: ${collect.stderr}`);
      const collectJson = JSON.parse(collect.stdout);
      assert.equal(collectJson.ok, true, label);
      assert.equal(collectJson.verified_job_bundle, false, label);
      assert.equal(collectJson.fallback_report, true, label);
      assert.equal(
        collectJson.bundle_rejection_reason,
        "bundle_missing_required_sections",
        label,
      );
      assertSafeArtifacts(env.D2_ARTIFACT_DIR);

      const verdict = runCli(
        ["verify-dry-run"],
        makeCliEnv(workDir, {
          D2_COLLECT_OUTCOME: collect.status === 0 ? "success" : "failure",
        }),
      );
      assert.equal(verdict.status, 1, label);
      const verdictJson = JSON.parse(verdict.stdout);
      assert.equal(verdictJson.ok, false, label);
      assert.equal(verdictJson.verified_job_bundle, false, label);
      assert.ok(
        verdictJson.reasons.includes("missing_verified_job_bundle"),
        `${label}: ${JSON.stringify(verdictJson.reasons)}`,
      );
      assert.ok(
        verdictJson.reasons.includes("bundle_missing_required_sections"),
        `${label}: ${JSON.stringify(verdictJson.reasons)}`,
      );
    });
  }

  // Invalid collect-result.json values (including JSON null) must fail closed without ok=true contradiction.
  for (const [label, content, expectedCode] of [
    ["collect_result_null", "null", "collect_result_missing_or_invalid"],
    ["collect_result_array", "[]", "collect_result_missing_or_invalid"],
    ["collect_result_bool", "true", "collect_result_missing_or_invalid"],
    ["collect_result_empty_obj", "{}", "missing_verified_job_bundle"],
  ]) {
    withTempDir((workDir) => {
      const env = makeCliEnv(workDir);
      writeFileSync(
        env.D2_JOB_BUNDLE_PATH,
        JSON.stringify(makeValidDryRunBundle()),
        "utf8",
      );
      const collect = runCli(["collect"], env);
      assert.equal(collect.status, 0, `${label}: ${collect.stderr}`);
      writeFileSync(env.D2_COLLECT_RESULT_PATH, content, "utf8");

      const verdict = runCli(
        ["verify-dry-run"],
        makeCliEnv(workDir, {
          D2_COLLECT_OUTCOME: collect.status === 0 ? "success" : "failure",
        }),
      );
      assert.equal(verdict.status, 1, label);
      const verdictJson = JSON.parse(verdict.stdout);
      assert.equal(verdictJson.ok, false, label);
      assert.equal(verdictJson.verified_job_bundle, false, label);
      assert.ok(
        verdictJson.reasons.includes(expectedCode),
        `${label}: expected ${expectedCode} in ${JSON.stringify(verdictJson.reasons)}`,
      );
    });
  }

  // Any on-disk artifact overwritten with JSON null must fail closed.
  for (const filename of [
    "manifest.json",
    "case-results.json",
    "cohort-report.json",
    "timeline.json",
    "caller-matrix.json",
  ]) {
    withTempDir((workDir) => {
      const env = makeCliEnv(workDir);
      writeFileSync(
        env.D2_JOB_BUNDLE_PATH,
        JSON.stringify(makeValidDryRunBundle()),
        "utf8",
      );
      const collect = runCli(["collect"], env);
      assert.equal(collect.status, 0, `${filename}: ${collect.stderr}`);
      writeFileSync(join(env.D2_ARTIFACT_DIR, filename), "null", "utf8");

      const verdict = runCli(
        ["verify-dry-run"],
        makeCliEnv(workDir, {
          D2_COLLECT_OUTCOME: collect.status === 0 ? "success" : "failure",
        }),
      );
      assert.equal(verdict.status, 1, filename);
      const verdictJson = JSON.parse(verdict.stdout);
      assert.equal(verdictJson.ok, false, filename);
      assert.equal(verdictJson.verified_job_bundle, false, filename);
      assert.ok(
        verdictJson.reasons.includes("artifact_file_invalid"),
        `${filename}: ${JSON.stringify(verdictJson.reasons)}`,
      );
    });
  }

  // On-disk artifact tampering relative to the read-back bundle must fail closed.
  const artifactMutations = [
    {
      label: "case_results_candidate_sha_mismatch",
      filename: "case-results.json",
      mutate: (d) => {
        d.candidate_sha = "f".repeat(40);
      },
      expectedCodes: [
        "artifact_case_results_invalid",
        "artifact_bundle_mismatch",
      ],
    },
    {
      label: "case_results_swapped_case_ids",
      filename: "case-results.json",
      mutate: (d) => {
        const first = d.case_results[0];
        d.case_results[0] = d.case_results[1];
        d.case_results[1] = first;
      },
      expectedCodes: [
        "artifact_case_results_invalid",
        "artifact_bundle_mismatch",
      ],
    },
    {
      label: "manifest_selected_cases_mismatch",
      filename: "manifest.json",
      mutate: (d) => {
        d.selected_cases = ["VA-A01"];
      },
      expectedCodes: ["artifact_manifest_mismatch", "artifact_bundle_mismatch"],
    },
    {
      label: "manifest_nonzero_planned_sessions",
      filename: "manifest.json",
      mutate: (d) => {
        d.budget_reservation.planned_provider_sessions = 1;
      },
      expectedCodes: ["artifact_manifest_mismatch", "artifact_bundle_mismatch"],
    },
    {
      label: "caller_matrix_emptied",
      filename: "caller-matrix.json",
      mutate: () => ({}),
      expectedCodes: [
        "artifact_caller_matrix_invalid",
        "artifact_bundle_mismatch",
      ],
    },
  ];
  for (const tc of artifactMutations) {
    withTempDir((workDir) => {
      const env = makeCliEnv(workDir);
      writeFileSync(
        env.D2_JOB_BUNDLE_PATH,
        JSON.stringify(makeValidDryRunBundle()),
        "utf8",
      );
      const collect = runCli(["collect"], env);
      assert.equal(collect.status, 0, `${tc.label}: ${collect.stderr}`);
      const targetPath = join(env.D2_ARTIFACT_DIR, tc.filename);
      const data = JSON.parse(readFileSync(targetPath, "utf8"));
      const mutated = tc.mutate(data);
      writeFileSync(
        targetPath,
        JSON.stringify(mutated === undefined ? data : mutated, null, 2),
        "utf8",
      );

      const verdict = runCli(
        ["verify-dry-run"],
        makeCliEnv(workDir, {
          D2_COLLECT_OUTCOME: collect.status === 0 ? "success" : "failure",
        }),
      );
      assert.equal(verdict.status, 1, tc.label);
      const verdictJson = JSON.parse(verdict.stdout);
      assert.equal(verdictJson.ok, false, tc.label);
      assert.equal(verdictJson.verified_job_bundle, false, tc.label);
      for (const code of tc.expectedCodes) {
        assert.ok(
          verdictJson.reasons.includes(code),
          `${tc.label}: expected ${code} in ${JSON.stringify(verdictJson.reasons)}`,
        );
      }
    });
  }
});

test("F2: schema, privacy, and timeline failures preserve 5 sanitized fallback attachments without publishing rejected content and fail final verdict", () => {
  const cohortSchema = loadCohortReportSchema(SCHEMA_PATH);
  const cases = [
    {
      label: "missing_cohort_metrics",
      mutate: (b) => delete b.cohort_report.metrics,
      expectedReason: "bundle_cohort_schema_invalid",
      forbidden: [],
    },
    {
      label: "raw_audio_privacy_violation",
      mutate: (b) => (b.caller_matrix = { raw_audio: "synthetic-test" }),
      expectedReason: "bundle_privacy_violation",
      forbidden: ["raw_audio", "synthetic-test"],
    },
    {
      label: "invalid_timeline_event",
      mutate: (b) => (b.timeline_events = [{ bad: "event" }]),
      expectedReason: "bundle_timeline_invalid",
      forbidden: ["bad"],
    },
  ];
  for (const tc of cases) {
    withTempDir((workDir) => {
      const env = makeCliEnv(workDir);
      const bundle = makeValidDryRunBundle();
      tc.mutate(bundle);
      writeFileSync(env.D2_JOB_BUNDLE_PATH, JSON.stringify(bundle), "utf8");

      const collect = runCli(["collect"], env);
      assert.equal(collect.status, 0, `${tc.label}: ${collect.stderr}`);
      const collectJson = JSON.parse(collect.stdout);
      assert.equal(collectJson.ok, true, tc.label);
      assert.equal(collectJson.bundle_source, "fallback_missing_evidence");
      assert.equal(collectJson.verified_job_bundle, false, tc.label);
      assert.equal(collectJson.fallback_report, true, tc.label);
      assert.equal(
        collectJson.bundle_rejection_reason,
        tc.expectedReason,
        tc.label,
      );
      for (const f of tc.forbidden) {
        assert.equal(collect.stdout.includes(f), false, tc.label);
        assert.equal(
          readFileSync(env.D2_COLLECT_RESULT_OUT, "utf8").includes(f),
          false,
          tc.label,
        );
      }

      assertSafeArtifacts(env.D2_ARTIFACT_DIR, tc.forbidden);
      const cohort = JSON.parse(
        readFileSync(join(env.D2_ARTIFACT_DIR, "cohort-report.json"), "utf8"),
      );
      assert.equal(
        validateAgainstCohortSchema(cohort, cohortSchema).ok,
        true,
        tc.label,
      );
      const caseResults = JSON.parse(
        readFileSync(join(env.D2_ARTIFACT_DIR, "case-results.json"), "utf8"),
      );
      assert.equal(caseResults.summary.pass, 0, tc.label);
      const timeline = JSON.parse(
        readFileSync(join(env.D2_ARTIFACT_DIR, "timeline.json"), "utf8"),
      );
      assert.equal(timeline.event_count, 0, tc.label);
      assert.equal(timeline.rejected_count, 0, tc.label);
      assert.deepEqual(timeline.events, [], tc.label);
      const manifest = JSON.parse(
        readFileSync(join(env.D2_ARTIFACT_DIR, "manifest.json"), "utf8"),
      );
      assert.equal(manifest.iam_preflight.blocked, true, tc.label);
      assert.equal(
        manifest.iam_preflight.bundle_rejection_reason,
        tc.expectedReason,
        tc.label,
      );

      const verdict = runCli(
        ["verify-dry-run"],
        makeCliEnv(workDir, {
          D2_COLLECT_OUTCOME: collect.status === 0 ? "success" : "failure",
        }),
      );
      assert.equal(verdict.status, 1, tc.label);
      const verdictJson = JSON.parse(verdict.stdout);
      assert.equal(verdictJson.ok, false, tc.label);
      assert.equal(verdictJson.verified_job_bundle, false, tc.label);
      assert.ok(
        verdictJson.reasons.includes("missing_verified_job_bundle"),
        `${tc.label}: ${JSON.stringify(verdictJson.reasons)}`,
      );
      assert.ok(
        verdictJson.reasons.includes(tc.expectedReason),
        `${tc.label}: ${JSON.stringify(verdictJson.reasons)}`,
      );
      for (const f of tc.forbidden) {
        assert.equal(verdict.stdout.includes(f), false, tc.label);
      }
    });
  }

  // Live bundle rejection preserves 5 safe fallback files and fails verify-live-collect; valid live bundle passes.
  for (const [label, mutate, expectedOk, expectedReason] of [
    [
      "live_missing_cohort_metrics",
      (b) => delete b.cohort_report.metrics,
      false,
      "bundle_cohort_schema_invalid",
    ],
    [
      "live_raw_audio_violation",
      (b) => (b.caller_matrix = { raw_audio: "synthetic-test" }),
      false,
      "bundle_privacy_violation",
    ],
    ["live_valid_bundle", () => {}, true, null],
  ]) {
    withTempDir((workDir) => {
      const inputs = parseDispatchInputs({
        candidate_sha: RUN_50642240561.candidate_sha,
        cases: RUN_50642240561.cases,
        dry_run: false,
      });
      const executedAt = "2026-12-20T15:14:00.000Z";
      const callerMatrix = structuredClone(REPO_STATIC_INSPECTION);
      const caseResults = buildCaseResultsReport({
        inputs,
        evaluatedCases: null,
        defaultNotRunReason: "no_hosted_evidence",
        executed_at: executedAt,
      });
      const manifest = buildManifest({
        candidate_sha: inputs.candidate_sha,
        tool_sha: RUN_50642240561.tool_sha,
        image_digest: RUN_50642240561.image_digest,
        run_id: RUN_50642240561.run_id,
        run_url: RUN_50642240561.run_url,
        job_name: RUN_50642240561.job_name,
        job_execution: RUN_50642240561.job_execution,
        project_id: RUN_50642240561.project_id,
        region: RUN_50642240561.region,
        dry_run: false,
        selected_cases: inputs.cases,
        profile_identity: makeCandidateProfileIdentity(callerMatrix),
        budget_reservation: reserveRunBudget({
          cases: inputs.cases,
          dry_run: false,
          includes_tts: true,
        }),
        iam_preflight: {
          metadata_server_reachable: true,
          metadata_token_obtained: true,
          api_health_reachable: true,
          negative_config_subprocess_check: { ok: true },
        },
        schema_check: structuredClone(callerMatrix.migrations),
        executed_at: executedAt,
      });
      const cohortReport = buildCohortReport({
        report_id: `voice-d2-${inputs.candidate_sha.slice(0, 12)}-${RUN_50642240561.run_id}`,
        candidate_sha: inputs.candidate_sha,
        profile_identity: makeCandidateProfileIdentity(callerMatrix),
        case_results_report: caseResults,
        executed_synthetic_calls_count: 0,
        executed_at: executedAt,
      });
      const bundle = {
        d2_harness_channel: "sanitized_bundle",
        ok: true,
        manifest,
        case_results: caseResults,
        cohort_report: cohortReport,
        timeline_events: [],
        caller_matrix: callerMatrix,
      };
      mutate(bundle);

      const env = makeCliEnv(workDir, { DRY_RUN: "false" });
      writeFileSync(env.D2_JOB_BUNDLE_PATH, JSON.stringify(bundle), "utf8");
      const collect = runCli(["collect"], env);
      assert.equal(collect.status, 0, `${label}: ${collect.stderr}`);
      assertSafeArtifacts(env.D2_ARTIFACT_DIR, ["raw_audio", "synthetic-test"]);

      const liveCheck = runCli(
        ["verify-live-collect"],
        makeCliEnv(workDir, {
          DRY_RUN: "false",
          D2_COLLECT_OUTCOME: collect.status === 0 ? "success" : "failure",
        }),
      );
      assert.equal(liveCheck.status, expectedOk ? 0 : 1, label);
      const liveJson = JSON.parse(liveCheck.stdout);
      assert.equal(liveJson.ok, expectedOk, label);
      if (expectedReason) {
        assert.ok(liveJson.reasons.includes(expectedReason), label);
      }
      assert.equal(
        evaluateLiveCollectVerdict({
          collectOutcome: "success",
          collectResultPath: env.D2_COLLECT_RESULT_PATH,
        }).ok,
        expectedOk,
        label,
      );
    });
  }
});

test("F3: extracted run_job bash preserves non-zero failure exits for live and dry-run errors while keeping outputs for always collect", () => {
  const cases = [
    {
      label: "live_execute_exit_17",
      dryRun: false,
      expectedExit: 17,
      expectedStatus: "execute_failed",
      expectedExec: "",
      stubSleep: false,
      gcloudScript: `#!/usr/bin/env bash
if [[ "$1 $2 $3" == "run jobs deploy" ]]; then exit 0; fi
if [[ "$1 $2 $3" == "run jobs execute" ]]; then exit 17; fi
exit 99
`,
    },
    {
      label: "live_execute_empty_stdout",
      dryRun: false,
      expectedExit: 1,
      expectedStatus: "execute_failed",
      expectedExec: "",
      stubSleep: false,
      gcloudScript: `#!/usr/bin/env bash
if [[ "$1 $2 $3" == "run jobs deploy" ]]; then exit 0; fi
if [[ "$1 $2 $3" == "run jobs execute" ]]; then printf "   \\n"; exit 0; fi
exit 99
`,
    },
    {
      label: "live_deploy_failed",
      dryRun: false,
      expectedExit: 1,
      expectedStatus: "deploy_failed",
      expectedExec: "",
      stubSleep: false,
      gcloudScript: `#!/usr/bin/env bash
if [[ "$1 $2 $3" == "run jobs deploy" ]]; then exit 1; fi
exit 99
`,
    },
    {
      label: "live_execution_failed_count",
      dryRun: false,
      expectedExit: 1,
      expectedStatus: "failed",
      expectedExec: RUN_50642240561.job_execution,
      stubSleep: false,
      gcloudScript: `#!/usr/bin/env bash
if [[ "$1 $2 $3" == "run jobs deploy" ]]; then exit 0; fi
if [[ "$1 $2 $3" == "run jobs execute" ]]; then echo "${RUN_50642240561.job_execution}"; exit 0; fi
if [[ "$1 $2 $3 $4" == "run jobs executions describe" ]]; then echo '{"status":{"failedCount":1}}'; exit 0; fi
exit 99
`,
    },
    {
      label: "live_execution_cancelled_count",
      dryRun: false,
      expectedExit: 1,
      expectedStatus: "failed",
      expectedExec: RUN_50642240561.job_execution,
      stubSleep: false,
      gcloudScript: `#!/usr/bin/env bash
if [[ "$1 $2 $3" == "run jobs deploy" ]]; then exit 0; fi
if [[ "$1 $2 $3" == "run jobs execute" ]]; then echo "${RUN_50642240561.job_execution}"; exit 0; fi
if [[ "$1 $2 $3 $4" == "run jobs executions describe" ]]; then echo '{"status":{"cancelledCount":1}}'; exit 0; fi
exit 99
`,
    },
    {
      label: "live_execution_timeout",
      dryRun: false,
      expectedExit: 1,
      expectedStatus: "timeout",
      expectedExec: RUN_50642240561.job_execution,
      stubSleep: true,
      gcloudScript: `#!/usr/bin/env bash
if [[ "$1 $2 $3" == "run jobs deploy" ]]; then exit 0; fi
if [[ "$1 $2 $3" == "run jobs execute" ]]; then echo "${RUN_50642240561.job_execution}"; exit 0; fi
if [[ "$1 $2 $3 $4" == "run jobs executions describe" ]]; then echo '{"status":{"runningCount":1}}'; exit 0; fi
exit 99
`,
    },
    {
      label: "live_execution_succeeded",
      dryRun: false,
      expectedExit: 0,
      expectedStatus: "succeeded",
      expectedExec: RUN_50642240561.job_execution,
      stubSleep: false,
      gcloudScript: `#!/usr/bin/env bash
if [[ "$1 $2 $3" == "run jobs deploy" ]]; then exit 0; fi
if [[ "$1 $2 $3" == "run jobs execute" ]]; then echo "${RUN_50642240561.job_execution}"; exit 0; fi
if [[ "$1 $2 $3 $4" == "run jobs executions describe" ]]; then echo '{"status":{"succeededCount":1}}'; exit 0; fi
exit 99
`,
    },
    {
      label: "dry_run_deploy_failed",
      dryRun: true,
      expectedExit: 1,
      expectedStatus: "deploy_failed",
      expectedExec: "",
      stubSleep: false,
      gcloudScript: `#!/usr/bin/env bash
if [[ "$1 $2 $3" == "run jobs deploy" ]]; then exit 1; fi
exit 99
`,
    },
  ];

  for (const tc of cases) {
    withTempDir((workDir) => {
      const run = runJobStepWithStubs({
        workDir,
        dryRun: tc.dryRun,
        gcloudScript: tc.gcloudScript,
        stubSleep: tc.stubSleep,
      });
      assert.equal(run.status, tc.expectedExit, `${tc.label}: ${run.stderr}`);
      assert.equal(run.outputs.status, tc.expectedStatus, tc.label);
      assert.equal(run.outputs.execution, tc.expectedExec, tc.label);
      if (tc.expectedExit !== 0) {
        assert.equal(
          run.outputs.blocker_reason,
          "no_hosted_evidence",
          tc.label,
        );
        const env = makeCliEnv(workDir, {
          DRY_RUN: String(tc.dryRun),
          D2_JOB_STATUS: run.outputs.status,
          D2_JOB_EXECUTION: run.outputs.execution || "not_executed",
          D2_BLOCKER_REASON: run.outputs.blocker_reason,
        });
        const collect = runCli(["collect"], env);
        assert.equal(collect.status, 0, `${tc.label}: ${collect.stderr}`);
        assertSafeArtifacts(env.D2_ARTIFACT_DIR);
      } else {
        assert.equal(run.outputs.blocker_reason, "", tc.label);
      }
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
  const verifyLiveIdx = workflow.indexOf(
    "Verify live Job bundle collection succeeded",
  );
  const cleanupIdx = workflow.indexOf(
    "Cancel active execution and delete ephemeral Cloud Run Job",
  );
  assert.ok(deployIdx > 0);
  assert.ok(deployIdx < collectIdx);
  assert.ok(collectIdx < uploadIdx);
  assert.ok(uploadIdx < verifyIdx);
  assert.ok(verifyIdx < verifyLiveIdx);
  assert.ok(verifyLiveIdx < cleanupIdx);
  assert.match(
    workflow.slice(collectIdx, uploadIdx),
    /if:\s*always\(\) && steps\.inputs\.outcome == 'success'/,
  );
  assert.match(
    workflow.slice(uploadIdx, verifyIdx),
    /if:\s*always\(\) && steps\.inputs\.outcome == 'success' && steps\.collect\.outcome == 'success'/,
  );
  assert.match(
    workflow.slice(verifyIdx, verifyLiveIdx),
    /if:\s*always\(\) && steps\.inputs\.outcome == 'success' && steps\.inputs\.outputs\.dry_run == 'true'/,
  );
  assert.match(
    workflow.slice(verifyIdx, verifyLiveIdx),
    /cli\.mjs verify-dry-run/,
  );
  assert.match(
    workflow.slice(verifyLiveIdx, cleanupIdx),
    /if:\s*always\(\) && steps\.inputs\.outcome == 'success' && steps\.inputs\.outputs\.dry_run == 'false' && steps\.run_job\.outcome == 'success'/,
  );
  assert.match(
    workflow.slice(verifyLiveIdx, cleanupIdx),
    /cli\.mjs verify-live-collect/,
  );
  assert.match(
    workflow.slice(cleanupIdx),
    /if:\s*always\(\) && steps\.auth\.outcome == 'success'/,
  );
});

test("F4: cross-report mismatches across cohort_report, case_results, and manifest are rejected in collect and verify-dry-run while preserving safe fallback", () => {
  const cohortSchema = loadCohortReportSchema(SCHEMA_PATH);
  const cases = [
    {
      label: "foreign_run_and_cases_cohort",
      mutate: (b) => {
        b.cohort_report = makeValidDryRunBundle({
          ...RUN_50642240561,
          run_id: "50642240562",
          cases: ["VA-A01"],
        }).cohort_report;
      },
      expectedCollectRejection: "bundle_run_mismatch",
      expectedVerdictCodes: [
        "missing_verified_job_bundle",
        "bundle_run_mismatch",
        "bundle_report_consistency_mismatch",
        "cohort_report_id_mismatch",
        "cohort_report_inconsistent_with_run",
      ],
    },
    {
      label: "foreign_run_only_cohort",
      mutate: (b) => {
        b.cohort_report = makeValidDryRunBundle({
          ...RUN_50642240561,
          run_id: "50642240562",
        }).cohort_report;
      },
      expectedCollectRejection: "bundle_run_mismatch",
      expectedVerdictCodes: [
        "missing_verified_job_bundle",
        "bundle_run_mismatch",
        "bundle_report_consistency_mismatch",
        "cohort_report_id_mismatch",
      ],
    },
    {
      label: "foreign_cases_only_cohort",
      mutate: (b) => {
        b.cohort_report = makeValidDryRunBundle({
          ...RUN_50642240561,
          cases: ["VA-A01"],
        }).cohort_report;
      },
      expectedCollectRejection: "bundle_report_consistency_mismatch",
      expectedVerdictCodes: [
        "missing_verified_job_bundle",
        "bundle_report_consistency_mismatch",
        "cohort_report_inconsistent_with_run",
      ],
    },
    {
      label: "cohort_tool_registry_sha_mismatch",
      mutate: (b) => {
        b.cohort_report.profile_identity.tool_registry_sha256 = "b".repeat(64);
      },
      expectedCollectRejection: "bundle_run_mismatch",
      expectedVerdictCodes: [
        "missing_verified_job_bundle",
        "bundle_run_mismatch",
        "bundle_report_consistency_mismatch",
        "report_profile_identity_mismatch",
      ],
    },
    {
      label: "cohort_total_tasks_tampered_to_1",
      mutate: (b) => {
        b.cohort_report.denominator_integrity.total_cohort_tasks = 1;
      },
      expectedCollectRejection: "bundle_report_consistency_mismatch",
      expectedVerdictCodes: [
        "missing_verified_job_bundle",
        "bundle_report_consistency_mismatch",
        "cohort_report_inconsistent_with_run",
      ],
    },
    {
      label: "case_results_executed_at_mismatch",
      mutate: (b) => {
        b.case_results.executed_at = "2026-12-19T00:00:00.000Z";
      },
      expectedCollectRejection: "bundle_run_mismatch",
      expectedVerdictCodes: [
        "missing_verified_job_bundle",
        "bundle_run_mismatch",
        "bundle_report_consistency_mismatch",
        "report_executed_at_mismatch",
      ],
    },
    {
      label: "cohort_executed_at_mismatch",
      mutate: (b) => {
        b.cohort_report.executed_at = "2026-12-19T00:00:00.000Z";
      },
      expectedCollectRejection: "bundle_run_mismatch",
      expectedVerdictCodes: [
        "missing_verified_job_bundle",
        "bundle_run_mismatch",
        "bundle_report_consistency_mismatch",
        "report_executed_at_mismatch",
      ],
    },
    {
      label: "cohort_total_calls_tampered_to_2",
      mutate: (b) => {
        b.cohort_report.denominator_integrity.total_cohort_calls = 2;
      },
      expectedCollectRejection: "bundle_report_consistency_mismatch",
      expectedVerdictCodes: [
        "missing_verified_job_bundle",
        "bundle_report_consistency_mismatch",
        "cohort_report_inconsistent_with_run",
      ],
    },
  ];

  for (const tc of cases) {
    withTempDir((workDir) => {
      const env = makeCliEnv(workDir);
      const bundle = makeValidDryRunBundle();
      tc.mutate(bundle);
      writeFileSync(env.D2_JOB_BUNDLE_PATH, JSON.stringify(bundle), "utf8");

      const collect = runCli(["collect"], env);
      assert.equal(collect.status, 0, `${tc.label}: ${collect.stderr}`);
      const collectJson = JSON.parse(collect.stdout);
      assert.equal(collectJson.ok, true, tc.label);
      assert.equal(collectJson.verified_job_bundle, false, tc.label);
      assert.equal(collectJson.fallback_report, true, tc.label);
      assert.equal(
        collectJson.bundle_source,
        "fallback_missing_evidence",
        tc.label,
      );
      assert.equal(
        collectJson.bundle_rejection_reason,
        tc.expectedCollectRejection,
        tc.label,
      );

      assertSafeArtifacts(env.D2_ARTIFACT_DIR);
      const manifest = JSON.parse(
        readFileSync(join(env.D2_ARTIFACT_DIR, "manifest.json"), "utf8"),
      );
      assert.equal(manifest.iam_preflight.blocked, true, tc.label);
      assert.equal(
        manifest.iam_preflight.bundle_rejection_reason,
        tc.expectedCollectRejection,
        tc.label,
      );
      const caseResults = JSON.parse(
        readFileSync(join(env.D2_ARTIFACT_DIR, "case-results.json"), "utf8"),
      );
      assert.equal(caseResults.summary.pass, 0, tc.label);
      const cohort = JSON.parse(
        readFileSync(join(env.D2_ARTIFACT_DIR, "cohort-report.json"), "utf8"),
      );
      assert.equal(
        validateAgainstCohortSchema(cohort, cohortSchema).ok,
        true,
        tc.label,
      );
      assert.equal(
        cohort.report_id,
        `voice-d2-${RUN_50642240561.candidate_sha.slice(0, 12)}-${RUN_50642240561.run_id}`,
        tc.label,
      );

      const verdict = runCli(
        ["verify-dry-run"],
        makeCliEnv(workDir, {
          D2_COLLECT_OUTCOME: collect.status === 0 ? "success" : "failure",
        }),
      );
      assert.equal(verdict.status, 1, tc.label);
      const verdictJson = JSON.parse(verdict.stdout);
      assert.equal(verdictJson.ok, false, tc.label);
      assert.equal(verdictJson.verdict, "dry_run_failed", tc.label);
      assert.equal(verdictJson.verified_job_bundle, false, tc.label);
      assert.equal(
        verdictJson.zero_provider_sessions_verified,
        false,
        tc.label,
      );
      for (const code of tc.expectedVerdictCodes) {
        assert.ok(
          verdictJson.reasons.includes(code),
          `${tc.label}: expected ${code} in ${JSON.stringify(verdictJson.reasons)}`,
        );
      }
    });
  }
});

test("F4 defense-in-depth: evaluateDryRunVerdict rejects inconsistent reports even when collectResult claims verified and on-disk artifacts match the mismatched bundle verbatim", () => {
  withTempDir((workDir) => {
    const bundlePath = join(workDir, "job-sanitized-bundle.json");
    const artifactDir = join(workDir, "artifacts");
    mkdirSync(artifactDir, { recursive: true });

    const bundle = makeValidDryRunBundle();
    bundle.cohort_report = makeValidDryRunBundle({
      ...RUN_50642240561,
      cases: ["VA-A01"],
    }).cohort_report;

    writeFileSync(bundlePath, JSON.stringify(bundle), "utf8");
    writeFileSync(
      join(artifactDir, "manifest.json"),
      JSON.stringify(bundle.manifest, null, 2),
      "utf8",
    );
    writeFileSync(
      join(artifactDir, "case-results.json"),
      JSON.stringify(bundle.case_results, null, 2),
      "utf8",
    );
    writeFileSync(
      join(artifactDir, "cohort-report.json"),
      JSON.stringify(bundle.cohort_report, null, 2),
      "utf8",
    );
    writeFileSync(
      join(artifactDir, "timeline.json"),
      JSON.stringify({
        synthetic: true,
        event_count: 0,
        rejected_count: 0,
        events: [],
      }),
      "utf8",
    );
    writeFileSync(
      join(artifactDir, "caller-matrix.json"),
      JSON.stringify(bundle.caller_matrix, null, 2),
      "utf8",
    );

    const syntheticCollectResult = {
      ok: true,
      verified_job_bundle: true,
      fallback_report: false,
      bundle_source: "verified_job_bundle",
      bundle_rejection_reason: null,
      schema_check: { ok: true, errors: [] },
      timeline_rejections: [],
      files: {
        "manifest.json": { published: true },
        "case-results.json": { published: true },
        "cohort-report.json": { published: true },
        "timeline.json": { published: true },
        "caller-matrix.json": { published: true },
      },
    };

    const verdict = evaluateDryRunVerdict({
      expected: RUN_50642240561,
      jobStatus: "succeeded",
      preflightOk: true,
      iamCheckOk: true,
      collectOutcome: "success",
      collectResult: syntheticCollectResult,
      bundlePath,
      artifactDir,
      schemaPath: SCHEMA_PATH,
      candidateRoot: REPO_ROOT,
    });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.verdict, "dry_run_failed");
    assert.equal(verdict.verified_job_bundle, false);
    assert.equal(verdict.zero_provider_sessions_verified, false);
    assert.ok(
      verdict.reasons.includes("bundle_report_consistency_mismatch"),
      JSON.stringify(verdict.reasons),
    );
    assert.ok(
      verdict.reasons.includes("artifact_report_consistency_mismatch"),
      JSON.stringify(verdict.reasons),
    );
  });
});

test("F4 live runs: mismatched cohort_report is rejected while consistent live bundle passes verify-live-collect", () => {
  function makeLiveBundle({
    runId = RUN_50642240561.run_id,
    cases = ["VA-A01", "VA-A02"],
    evaluatedCases = {
      "VA-A01": { status: "pass", reason: "ok", observed_events_count: 1 },
      "VA-A02": {
        status: "fail",
        reason: "tool_mismatch",
        observed_events_count: 1,
      },
    },
    executedSyntheticCallsCount = 2,
  } = {}) {
    const inputs = parseDispatchInputs({
      candidate_sha: RUN_50642240561.candidate_sha,
      cases,
      dry_run: false,
    });
    const executedAt = "2026-12-20T15:14:00.000Z";
    const callerMatrix = structuredClone(REPO_STATIC_INSPECTION);
    const caseResults = buildCaseResultsReport({
      inputs,
      evaluatedCases,
      defaultNotRunReason: "no_hosted_evidence",
      executed_at: executedAt,
    });
    const manifest = buildManifest({
      candidate_sha: inputs.candidate_sha,
      tool_sha: RUN_50642240561.tool_sha,
      image_digest: RUN_50642240561.image_digest,
      run_id: runId,
      run_url: RUN_50642240561.run_url,
      job_name: RUN_50642240561.job_name,
      job_execution: RUN_50642240561.job_execution,
      project_id: RUN_50642240561.project_id,
      region: RUN_50642240561.region,
      dry_run: false,
      selected_cases: inputs.cases,
      profile_identity: makeCandidateProfileIdentity(callerMatrix),
      budget_reservation: reserveRunBudget({
        cases: inputs.cases,
        dry_run: false,
        includes_tts: true,
      }),
      iam_preflight: {
        metadata_server_reachable: true,
        metadata_token_obtained: true,
        api_health_reachable: true,
        negative_config_subprocess_check: { ok: true },
      },
      schema_check: structuredClone(callerMatrix.migrations),
      executed_at: executedAt,
    });
    const cohortReport = buildCohortReport({
      report_id: `voice-d2-${inputs.candidate_sha.slice(0, 12)}-${runId}`,
      candidate_sha: inputs.candidate_sha,
      profile_identity: makeCandidateProfileIdentity(callerMatrix),
      case_results_report: caseResults,
      executed_synthetic_calls_count: executedSyntheticCallsCount,
      executed_at: executedAt,
    });
    return {
      d2_harness_channel: "sanitized_bundle",
      ok: true,
      manifest,
      case_results: caseResults,
      cohort_report: cohortReport,
      timeline_events: [],
      caller_matrix: callerMatrix,
    };
  }

  for (const tc of [
    {
      label: "live_foreign_run_cohort",
      mutate: (b) => {
        b.cohort_report = makeLiveBundle({
          runId: "50642240562",
        }).cohort_report;
      },
      expectedOk: false,
      expectedRejection: "bundle_run_mismatch",
    },
    {
      label: "live_foreign_cases_cohort",
      mutate: (b) => {
        b.cohort_report = makeLiveBundle({
          cases: ["VA-A01"],
          evaluatedCases: {
            "VA-A01": {
              status: "pass",
              reason: "ok",
              observed_events_count: 1,
            },
          },
          executedSyntheticCallsCount: 1,
        }).cohort_report;
      },
      expectedOk: false,
      expectedRejection: "bundle_report_consistency_mismatch",
    },
    {
      label: "live_valid_consistent_bundle",
      mutate: () => {},
      expectedOk: true,
      expectedRejection: null,
    },
  ]) {
    withTempDir((workDir) => {
      const env = makeCliEnv(workDir, {
        DRY_RUN: "false",
        CASES: "VA-A01,VA-A02",
      });
      const bundle = makeLiveBundle();
      tc.mutate(bundle);
      writeFileSync(env.D2_JOB_BUNDLE_PATH, JSON.stringify(bundle), "utf8");

      const collect = runCli(["collect"], env);
      assert.equal(collect.status, 0, `${tc.label}: ${collect.stderr}`);
      const collectJson = JSON.parse(collect.stdout);
      assert.equal(collectJson.verified_job_bundle, tc.expectedOk, tc.label);
      assert.equal(collectJson.fallback_report, !tc.expectedOk, tc.label);
      assert.equal(
        collectJson.bundle_rejection_reason,
        tc.expectedRejection,
        tc.label,
      );
      assertSafeArtifacts(env.D2_ARTIFACT_DIR);

      const liveCheck = runCli(
        ["verify-live-collect"],
        makeCliEnv(workDir, {
          DRY_RUN: "false",
          CASES: "VA-A01,VA-A02",
          D2_COLLECT_OUTCOME: collect.status === 0 ? "success" : "failure",
        }),
      );
      assert.equal(liveCheck.status, tc.expectedOk ? 0 : 1, tc.label);
      const liveJson = JSON.parse(liveCheck.stdout);
      assert.equal(liveJson.ok, tc.expectedOk, tc.label);
      if (tc.expectedRejection) {
        assert.ok(
          liveJson.reasons.includes(tc.expectedRejection),
          `${tc.label}: ${JSON.stringify(liveJson.reasons)}`,
        );
      }
    });
  }
});

test("F5: caller_matrix.va_a02 and candidate checkout tool identity mismatches are rejected in collect and verify-dry-run while preserving safe fallback", () => {
  const cohortSchema = loadCohortReportSchema(SCHEMA_PATH);
  const realHash = REPO_STATIC_INSPECTION.va_a02.tool_registry_sha256;
  const realVersion = REPO_STATIC_INSPECTION.va_a02.tool_contract_version;
  const fakeHash = "b".repeat(64);
  const fakeVersion = "2025-01-01.v1";

  // Control: preflight -> collect -> verify-dry-run succeeds with real candidate tool identity.
  withTempDir((workDir) => {
    const env = makeCliEnv(workDir);
    const preflight = runCli(["preflight"], env);
    assert.equal(preflight.status, 0, preflight.stderr);
    const preflightJson = JSON.parse(preflight.stdout);
    assert.equal(
      preflightJson.static_inspection_summary.tool_contract_version,
      realVersion,
    );
    assert.equal(
      preflightJson.static_inspection_summary.tool_registry_sha256,
      realHash,
    );

    const bundle = makeValidDryRunBundle();
    writeFileSync(env.D2_JOB_BUNDLE_PATH, JSON.stringify(bundle), "utf8");

    const collect = runCli(["collect"], env);
    assert.equal(collect.status, 0, collect.stderr);
    const collectJson = JSON.parse(collect.stdout);
    assert.equal(collectJson.ok, true);
    assert.equal(collectJson.verified_job_bundle, true);
    assert.equal(collectJson.fallback_report, false);
    assert.equal(collectJson.bundle_source, "verified_job_bundle");
    assertSafeArtifacts(env.D2_ARTIFACT_DIR);

    const verdict = runCli(
      ["verify-dry-run"],
      makeCliEnv(workDir, {
        D2_COLLECT_OUTCOME: collect.status === 0 ? "success" : "failure",
      }),
    );
    assert.equal(verdict.status, 0, verdict.stdout);
    const verdictJson = JSON.parse(verdict.stdout);
    assert.equal(verdictJson.ok, true);
    assert.equal(verdictJson.verdict, "dry_run_verified");
    assert.equal(verdictJson.verified_job_bundle, true);
    assert.equal(verdictJson.zero_provider_sessions_verified, true);
    assert.deepEqual(verdictJson.reasons, []);
  });

  const negativeCases = [
    {
      label: "a_caller_matrix_hash_mismatch",
      mutate: (b) => {
        b.caller_matrix.va_a02.tool_registry_sha256 = fakeHash;
      },
      forbiddenArtifacts: [fakeHash],
      expectedVerdictCodes: [
        "missing_verified_job_bundle",
        "bundle_report_consistency_mismatch",
        "caller_matrix_profile_identity_mismatch",
        "candidate_tool_identity_mismatch",
      ],
    },
    {
      label: "b_caller_matrix_version_mismatch",
      mutate: (b) => {
        b.caller_matrix.va_a02.tool_contract_version = fakeVersion;
      },
      forbiddenArtifacts: [fakeVersion],
      expectedVerdictCodes: [
        "missing_verified_job_bundle",
        "bundle_report_consistency_mismatch",
        "caller_matrix_profile_identity_mismatch",
        "candidate_tool_identity_mismatch",
      ],
    },
    {
      label: "c_caller_matrix_missing_va_a02",
      mutate: (b) => {
        delete b.caller_matrix.va_a02;
      },
      forbiddenArtifacts: [],
      expectedVerdictCodes: [
        "missing_verified_job_bundle",
        "bundle_report_consistency_mismatch",
        "caller_matrix_va_a02_invalid",
        "candidate_tool_identity_mismatch",
      ],
    },
    {
      label: "d_all_three_hash_mismatch_checkout",
      mutate: (b) => {
        b.caller_matrix.va_a02.tool_registry_sha256 = fakeHash;
        b.manifest.profile_identity.tool_registry_sha256 = fakeHash;
        b.cohort_report.profile_identity.tool_registry_sha256 = fakeHash;
      },
      forbiddenArtifacts: [fakeHash],
      expectedVerdictCodes: [
        "missing_verified_job_bundle",
        "bundle_report_consistency_mismatch",
        "candidate_tool_identity_mismatch",
      ],
    },
    {
      label: "e_all_three_version_mismatch_checkout",
      mutate: (b) => {
        b.caller_matrix.va_a02.tool_contract_version = fakeVersion;
        b.manifest.profile_identity.tool_contract_version = fakeVersion;
        b.cohort_report.profile_identity.tool_contract_version = fakeVersion;
      },
      forbiddenArtifacts: [fakeVersion],
      expectedVerdictCodes: [
        "missing_verified_job_bundle",
        "bundle_report_consistency_mismatch",
        "candidate_tool_identity_mismatch",
      ],
    },
  ];

  for (const tc of negativeCases) {
    withTempDir((workDir) => {
      const env = makeCliEnv(workDir);
      const bundle = makeValidDryRunBundle();
      tc.mutate(bundle);
      writeFileSync(env.D2_JOB_BUNDLE_PATH, JSON.stringify(bundle), "utf8");

      const collect = runCli(["collect"], env);
      assert.equal(collect.status, 0, `${tc.label}: ${collect.stderr}`);
      const collectJson = JSON.parse(collect.stdout);
      assert.equal(collectJson.ok, true, tc.label);
      assert.equal(collectJson.verified_job_bundle, false, tc.label);
      assert.equal(collectJson.fallback_report, true, tc.label);
      assert.equal(
        collectJson.bundle_source,
        "fallback_missing_evidence",
        tc.label,
      );
      assert.equal(
        collectJson.bundle_rejection_reason,
        "bundle_report_consistency_mismatch",
        tc.label,
      );

      assertSafeArtifacts(env.D2_ARTIFACT_DIR, tc.forbiddenArtifacts);
      const publishedMatrix = JSON.parse(
        readFileSync(join(env.D2_ARTIFACT_DIR, "caller-matrix.json"), "utf8"),
      );
      assert.equal(
        publishedMatrix.va_a02?.tool_registry_sha256,
        realHash,
        tc.label,
      );
      assert.equal(
        publishedMatrix.va_a02?.tool_contract_version,
        realVersion,
        tc.label,
      );
      const publishedManifest = JSON.parse(
        readFileSync(join(env.D2_ARTIFACT_DIR, "manifest.json"), "utf8"),
      );
      assert.equal(publishedManifest.iam_preflight.blocked, true, tc.label);
      assert.equal(
        publishedManifest.iam_preflight.bundle_rejection_reason,
        "bundle_report_consistency_mismatch",
        tc.label,
      );
      const caseResults = JSON.parse(
        readFileSync(join(env.D2_ARTIFACT_DIR, "case-results.json"), "utf8"),
      );
      assert.equal(caseResults.summary.pass, 0, tc.label);
      const cohort = JSON.parse(
        readFileSync(join(env.D2_ARTIFACT_DIR, "cohort-report.json"), "utf8"),
      );
      assert.equal(
        validateAgainstCohortSchema(cohort, cohortSchema).ok,
        true,
        tc.label,
      );

      const verdict = runCli(
        ["verify-dry-run"],
        makeCliEnv(workDir, {
          D2_COLLECT_OUTCOME: collect.status === 0 ? "success" : "failure",
        }),
      );
      assert.equal(verdict.status, 1, tc.label);
      const verdictJson = JSON.parse(verdict.stdout);
      assert.equal(verdictJson.ok, false, tc.label);
      assert.equal(verdictJson.verdict, "dry_run_failed", tc.label);
      assert.equal(verdictJson.verified_job_bundle, false, tc.label);
      assert.equal(
        verdictJson.zero_provider_sessions_verified,
        false,
        tc.label,
      );
      for (const code of tc.expectedVerdictCodes) {
        assert.ok(
          verdictJson.reasons.includes(code),
          `${tc.label}: expected ${code} in ${JSON.stringify(verdictJson.reasons)}`,
        );
      }
    });
  }
});

test("F5 defense-in-depth, missing candidateRoot, non-gating static ok, and live run caller_matrix rejection", () => {
  const fakeHash = "b".repeat(64);
  const syntheticCollectResult = {
    ok: true,
    verified_job_bundle: true,
    fallback_report: false,
    bundle_source: "verified_job_bundle",
    bundle_rejection_reason: null,
    schema_check: { ok: true, errors: [] },
    timeline_rejections: [],
    files: {
      "manifest.json": { published: true },
      "case-results.json": { published: true },
      "cohort-report.json": { published: true },
      "timeline.json": { published: true },
      "caller-matrix.json": { published: true },
    },
  };

  function writeBundleAndArtifacts(workDir, bundle) {
    const bundlePath = join(workDir, "job-sanitized-bundle.json");
    const artifactDir = join(workDir, "artifacts");
    mkdirSync(artifactDir, { recursive: true });
    writeFileSync(bundlePath, JSON.stringify(bundle), "utf8");
    writeFileSync(
      join(artifactDir, "manifest.json"),
      JSON.stringify(bundle.manifest, null, 2),
      "utf8",
    );
    writeFileSync(
      join(artifactDir, "case-results.json"),
      JSON.stringify(bundle.case_results, null, 2),
      "utf8",
    );
    writeFileSync(
      join(artifactDir, "cohort-report.json"),
      JSON.stringify(bundle.cohort_report, null, 2),
      "utf8",
    );
    writeFileSync(
      join(artifactDir, "timeline.json"),
      JSON.stringify({
        synthetic: true,
        event_count: 0,
        rejected_count: 0,
        events: [],
      }),
      "utf8",
    );
    writeFileSync(
      join(artifactDir, "caller-matrix.json"),
      JSON.stringify(bundle.caller_matrix, null, 2),
      "utf8",
    );
    return { bundlePath, artifactDir };
  }

  // Defense-in-depth: forged collectResult and matching on-disk files still fail.
  for (const [label, mutate] of [
    [
      "a_hash_mismatch",
      (b) => {
        b.caller_matrix.va_a02.tool_registry_sha256 = fakeHash;
      },
    ],
    [
      "c_missing_va_a02",
      (b) => {
        delete b.caller_matrix.va_a02;
      },
    ],
    [
      "d_all_three_mismatch",
      (b) => {
        b.caller_matrix.va_a02.tool_registry_sha256 = fakeHash;
        b.manifest.profile_identity.tool_registry_sha256 = fakeHash;
        b.cohort_report.profile_identity.tool_registry_sha256 = fakeHash;
      },
    ],
  ]) {
    withTempDir((workDir) => {
      const bundle = makeValidDryRunBundle();
      mutate(bundle);
      const { bundlePath, artifactDir } = writeBundleAndArtifacts(
        workDir,
        bundle,
      );
      const verdict = evaluateDryRunVerdict({
        expected: RUN_50642240561,
        jobStatus: "succeeded",
        preflightOk: true,
        iamCheckOk: true,
        collectOutcome: "success",
        collectResult: syntheticCollectResult,
        bundlePath,
        artifactDir,
        schemaPath: SCHEMA_PATH,
        candidateRoot: REPO_ROOT,
      });
      assert.equal(verdict.ok, false, label);
      assert.equal(verdict.verified_job_bundle, false, label);
      assert.equal(verdict.zero_provider_sessions_verified, false, label);
      assert.ok(
        verdict.reasons.includes("bundle_report_consistency_mismatch"),
        `${label}: ${JSON.stringify(verdict.reasons)}`,
      );
      assert.ok(
        verdict.reasons.includes("artifact_report_consistency_mismatch"),
        `${label}: ${JSON.stringify(verdict.reasons)}`,
      );
    });
  }

  // Missing candidateRoot fails closed without granting verified/zero-session status.
  withTempDir((workDir) => {
    const bundle = makeValidDryRunBundle();
    const { bundlePath, artifactDir } = writeBundleAndArtifacts(
      workDir,
      bundle,
    );
    const verdict = evaluateDryRunVerdict({
      expected: RUN_50642240561,
      jobStatus: "succeeded",
      preflightOk: true,
      iamCheckOk: true,
      collectOutcome: "success",
      collectResult: syntheticCollectResult,
      bundlePath,
      artifactDir,
      schemaPath: SCHEMA_PATH,
      candidateRoot: join(workDir, "does-not-exist"),
    });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.verified_job_bundle, false);
    assert.equal(verdict.zero_provider_sessions_verified, false);
    assert.ok(
      verdict.reasons.includes("candidate_source_inspection_unavailable"),
      JSON.stringify(verdict.reasons),
    );
  });

  // Static audit ok=false must not fail dry-run when version/hash match candidateRoot and both profiles.
  withTempDir((workDir) => {
    const env = makeCliEnv(workDir);
    const bundle = makeValidDryRunBundle();
    bundle.caller_matrix.va_a02.ok = false;
    writeFileSync(env.D2_JOB_BUNDLE_PATH, JSON.stringify(bundle), "utf8");
    const collect = runCli(["collect"], env);
    assert.equal(collect.status, 0, collect.stderr);
    const collectJson = JSON.parse(collect.stdout);
    assert.equal(collectJson.verified_job_bundle, true);
    assert.equal(collectJson.fallback_report, false);
    const verdict = runCli(
      ["verify-dry-run"],
      makeCliEnv(workDir, {
        D2_COLLECT_OUTCOME: collect.status === 0 ? "success" : "failure",
      }),
    );
    assert.equal(verdict.status, 0, verdict.stdout);
    const verdictJson = JSON.parse(verdict.stdout);
    assert.equal(verdictJson.ok, true);
    assert.equal(verdictJson.verdict, "dry_run_verified");
    assert.equal(verdictJson.zero_provider_sessions_verified, true);
  });

  // Live run (DRY_RUN=false) rejects caller_matrix mismatch with safe fallback and fails verify-live-collect.
  for (const [label, mutate] of [
    [
      "live_a_matrix_hash_mismatch",
      (b) => {
        b.caller_matrix.va_a02.tool_registry_sha256 = fakeHash;
      },
    ],
    [
      "live_d_all_three_hash_mismatch",
      (b) => {
        b.caller_matrix.va_a02.tool_registry_sha256 = fakeHash;
        b.manifest.profile_identity.tool_registry_sha256 = fakeHash;
        b.cohort_report.profile_identity.tool_registry_sha256 = fakeHash;
      },
    ],
  ]) {
    withTempDir((workDir) => {
      const inputs = parseDispatchInputs({
        candidate_sha: RUN_50642240561.candidate_sha,
        cases: ["VA-A01", "VA-A02"],
        dry_run: false,
      });
      const executedAt = "2026-12-20T15:14:00.000Z";
      const callerMatrix = structuredClone(REPO_STATIC_INSPECTION);
      const caseResults = buildCaseResultsReport({
        inputs,
        evaluatedCases: {
          "VA-A01": { status: "pass", reason: "ok", observed_events_count: 1 },
          "VA-A02": {
            status: "fail",
            reason: "tool_mismatch",
            observed_events_count: 1,
          },
        },
        defaultNotRunReason: "no_hosted_evidence",
        executed_at: executedAt,
      });
      const manifest = buildManifest({
        candidate_sha: inputs.candidate_sha,
        tool_sha: RUN_50642240561.tool_sha,
        image_digest: RUN_50642240561.image_digest,
        run_id: RUN_50642240561.run_id,
        run_url: RUN_50642240561.run_url,
        job_name: RUN_50642240561.job_name,
        job_execution: RUN_50642240561.job_execution,
        project_id: RUN_50642240561.project_id,
        region: RUN_50642240561.region,
        dry_run: false,
        selected_cases: inputs.cases,
        profile_identity: makeCandidateProfileIdentity(callerMatrix),
        budget_reservation: reserveRunBudget({
          cases: inputs.cases,
          dry_run: false,
          includes_tts: true,
        }),
        iam_preflight: {
          metadata_server_reachable: true,
          metadata_token_obtained: true,
          api_health_reachable: true,
          negative_config_subprocess_check: { ok: true },
        },
        schema_check: structuredClone(callerMatrix.migrations),
        executed_at: executedAt,
      });
      const cohortReport = buildCohortReport({
        report_id: `voice-d2-${inputs.candidate_sha.slice(0, 12)}-${RUN_50642240561.run_id}`,
        candidate_sha: inputs.candidate_sha,
        profile_identity: makeCandidateProfileIdentity(callerMatrix),
        case_results_report: caseResults,
        executed_synthetic_calls_count: 2,
        executed_at: executedAt,
      });
      const bundle = {
        d2_harness_channel: "sanitized_bundle",
        ok: true,
        manifest,
        case_results: caseResults,
        cohort_report: cohortReport,
        timeline_events: [],
        caller_matrix: callerMatrix,
      };
      mutate(bundle);

      const env = makeCliEnv(workDir, {
        DRY_RUN: "false",
        CASES: "VA-A01,VA-A02",
      });
      writeFileSync(env.D2_JOB_BUNDLE_PATH, JSON.stringify(bundle), "utf8");

      const collect = runCli(["collect"], env);
      assert.equal(collect.status, 0, `${label}: ${collect.stderr}`);
      const collectJson = JSON.parse(collect.stdout);
      assert.equal(collectJson.verified_job_bundle, false, label);
      assert.equal(collectJson.fallback_report, true, label);
      assert.equal(
        collectJson.bundle_rejection_reason,
        "bundle_report_consistency_mismatch",
        label,
      );
      assertSafeArtifacts(env.D2_ARTIFACT_DIR, [fakeHash]);

      const liveCheck = runCli(
        ["verify-live-collect"],
        makeCliEnv(workDir, {
          DRY_RUN: "false",
          CASES: "VA-A01,VA-A02",
          D2_COLLECT_OUTCOME: collect.status === 0 ? "success" : "failure",
        }),
      );
      assert.equal(liveCheck.status, 1, label);
      const liveJson = JSON.parse(liveCheck.stdout);
      assert.equal(liveJson.ok, false, label);
      assert.ok(
        liveJson.reasons.includes("bundle_report_consistency_mismatch"),
        `${label}: ${JSON.stringify(liveJson.reasons)}`,
      );
    });
  }
});
