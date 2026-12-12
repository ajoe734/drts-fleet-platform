import { PREPARED_CASE_IDS } from "./prepared-case-requirements.mjs";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { D2_CASE_IDS, parseDispatchInputs } from "./offline-contract.mjs";
import {
  formatSafeStructuredLog,
  hashOpaqueId,
  reserveRunBudget,
} from "./budget-and-privacy.mjs";
import {
  buildCaseResultsReport,
  buildCohortReport,
  buildManifest,
  loadCohortReportSchema,
  writeVerifiedArtifactBundle,
} from "./report-builder.mjs";
import { inspectCandidateSource } from "./static-inspector.mjs";
import { SYNTHETIC_AUDIO_CATALOG_VERSION } from "./synthetic-audio.mjs";

const SUSPENDED_HISTORICAL_PROJECT = "nodal-alloy-503700-s3";

export function validateGcpTarget({ project_id, region }) {
  if (
    typeof project_id !== "string" ||
    !project_id.trim() ||
    project_id.trim() === SUSPENDED_HISTORICAL_PROJECT
  ) {
    return { ok: false, reason: "invalid_or_suspended_gcp_project" };
  }
  if (
    typeof region !== "string" ||
    !/^[a-z]+-[a-z]+[0-9]+$/.test(region.trim())
  ) {
    return { ok: false, reason: "invalid_gcp_region" };
  }
  return { ok: true, project_id: project_id.trim(), region: region.trim() };
}

export function runPreflight({
  candidateSha,
  cases,
  dryRun,
  projectId,
  region,
  candidateRoot,
  provider = "gemini_live",
  outFile = null,
}) {
  const inputs = parseDispatchInputs({
    candidate_sha: candidateSha,
    cases,
    dry_run: dryRun,
  });
  const target = validateGcpTarget({ project_id: projectId, region });
  if (!target.ok) {
    return { ok: false, reason: target.reason, inputs };
  }

  const budget = reserveRunBudget({
    cases: inputs.cases,
    dry_run: inputs.dry_run,
    provider,
    includes_tts: !inputs.dry_run,
    prepared_budget: inputs.prepared_budget,
  });
  const staticInspection = existsSync(candidateRoot)
    ? inspectCandidateSource(candidateRoot)
    : null;

  const summary = {
    ok: budget.ok && Boolean(staticInspection),
    inputs,
    gcp_target: target,
    budget_reservation: budget,
    static_inspection_summary: staticInspection
      ? {
          va_a01_ok: staticInspection.va_a01.ok,
          va_a02_ok: staticInspection.va_a02.ok,
          tool_count: staticInspection.va_a02.tool_count,
          tool_contract_version: staticInspection.va_a02.tool_contract_version,
          tool_registry_sha256: staticInspection.va_a02.tool_registry_sha256,
          va_a05_ok: staticInspection.va_a05.ok,
          candidate_migration_count:
            staticInspection.migrations.candidate_migration_count,
        }
      : null,
  };

  if (outFile) {
    writeFileSync(outFile, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  }
  return summary;
}

// Reject a stale or foreign Job bundle and any attempt to turn a companion
// row into independent hosted approval. A fallback produces only not_run.
export function matchesPreparedRun(bundle, inputs, expected) {
  const results = bundle?.case_results;
  const manifest = bundle?.manifest;
  const prepared = inputs.cases.filter((id) => PREPARED_CASE_IDS.includes(id));
  const rows = results?.case_results;
  if (!Array.isArray(rows)) return false;
  if (!prepared.length)
    return !rows.some((row) => PREPARED_CASE_IDS.includes(row?.case_id));
  if (
    bundle.ok !== true ||
    !manifest ||
    manifest.synthetic !== true ||
    manifest.dry_run !== inputs.dry_run ||
    results.dry_run !== inputs.dry_run ||
    results.candidate_sha !== inputs.candidate_sha ||
    manifest.candidate_sha !== inputs.candidate_sha ||
    manifest.tool_sha !== expected.tool_sha ||
    manifest.run_id !== String(expected.run_id) ||
    manifest.run_url !== expected.run_url ||
    manifest.job_execution !== expected.job_execution ||
    manifest.job_name !== expected.job_name ||
    manifest.image_digest !== expected.image_digest ||
    !/^sha256:[a-f0-9]{64}$/.test(manifest.image_digest) ||
    manifest.gcp_project_id !== expected.project_id ||
    manifest.gcp_region !== expected.region ||
    manifest.approval_sha256 !== inputs.prepared_budget?.approval_sha256 ||
    JSON.stringify(manifest.selected_cases) !== JSON.stringify(inputs.cases) ||
    JSON.stringify(rows.map((row) => row?.case_id)) !==
      JSON.stringify([...D2_CASE_IDS, ...prepared])
  )
    return false;
  return rows.every((row) => {
    if (inputs.dry_run || !inputs.cases.includes(row.case_id))
      return row.status === "not_run";
    return (
      !prepared.includes(row.case_id) ||
      ["not_run", "fail"].includes(row.status)
    );
  });
}

export function collectAndVerifyArtifacts({
  bundlePath,
  outDir,
  schemaPath,
  candidateRoot,
  fallbackMeta,
}) {
  const cohortSchema = loadCohortReportSchema(schemaPath);
  let parsedBundle = null;
  if (bundlePath && existsSync(bundlePath)) {
    const raw = readFileSync(bundlePath, "utf8").trim();
    if (raw) {
      try {
        const candidate = JSON.parse(raw);
        if (
          candidate?.d2_harness_channel === "sanitized_bundle" &&
          candidate.manifest
        ) {
          parsedBundle = candidate;
        }
      } catch {
        // Fall through to fail-closed fallback report.
      }
    }
  }

  const inputs = parseDispatchInputs({
    candidate_sha: fallbackMeta.candidate_sha,
    cases: fallbackMeta.cases,
    dry_run: fallbackMeta.dry_run,
  });
  if (
    parsedBundle &&
    !parsedBundle.privacy_blocked &&
    matchesPreparedRun(parsedBundle, inputs, fallbackMeta)
  ) {
    return writeVerifiedArtifactBundle({
      outDir,
      manifest: parsedBundle.manifest,
      caseResults: parsedBundle.case_results,
      cohortReport: parsedBundle.cohort_report,
      timeline: parsedBundle.timeline_events ?? [],
      callerMatrix: parsedBundle.caller_matrix ?? {},
      cohortSchema,
    });
  }

  // Fail-closed artifact generation when Cloud Run Job did not run (e.g., IAM/budget blocker).
  const staticInspection = existsSync(candidateRoot)
    ? inspectCandidateSource(candidateRoot)
    : {};
  const executedAt = new Date().toISOString();
  const reason = fallbackMeta.blocker_reason || "no_hosted_evidence";

  const caseResults = buildCaseResultsReport({
    inputs,
    evaluatedCases: null,
    defaultNotRunReason: reason,
    executed_at: executedAt,
  });

  const profileIdentity = {
    provider: "vertex_gemini_live",
    model_version: "gemini-live-2.5-flash-native-audio",
    audio_config_version: `${SYNTHETIC_AUDIO_CATALOG_VERSION}:ulaw-8khz-20ms`,
    prompt_version: SYNTHETIC_AUDIO_CATALOG_VERSION,
    tool_contract_version:
      staticInspection.va_a02?.tool_contract_version || "2026-12-07.v1",
    tool_registry_sha256:
      staticInspection.va_a02?.tool_registry_sha256 || "0".repeat(64),
  };

  const manifest = buildManifest({
    candidate_sha: inputs.candidate_sha,
    tool_sha: fallbackMeta.tool_sha || inputs.candidate_sha,
    image_digest: fallbackMeta.image_digest || "not_built",
    run_id: fallbackMeta.run_id || "local",
    run_url: fallbackMeta.run_url || "not_dispatched",
    job_name: fallbackMeta.job_name || "not_deployed",
    job_execution: fallbackMeta.job_execution || "not_executed",
    project_id: fallbackMeta.project_id || "unverified",
    region: fallbackMeta.region || "us-central1",
    dry_run: inputs.dry_run,
    selected_cases: inputs.cases,
    profile_identity: profileIdentity,
    budget_reservation: reserveRunBudget({
      cases: inputs.cases,
      dry_run: inputs.dry_run,
      includes_tts: !inputs.dry_run,
      prepared_budget: inputs.prepared_budget,
    }),
    iam_preflight: {
      blocked: true,
      blocker_reason: reason,
      ...(fallbackMeta.deployer_principal_sha256
        ? { deployer_principal_sha256: fallbackMeta.deployer_principal_sha256 }
        : {}),
      ...(fallbackMeta.runtime_principal_sha256
        ? { runtime_principal_sha256: fallbackMeta.runtime_principal_sha256 }
        : {}),
      missing_permissions: fallbackMeta.missing_permissions ?? [],
    },
    schema_check: staticInspection.migrations ?? { ok: false },
    executed_at: executedAt,
  });

  const cohortReport = buildCohortReport({
    report_id: `voice-d2-${inputs.candidate_sha.slice(0, 12)}-${fallbackMeta.run_id || "local"}`,
    candidate_sha: inputs.candidate_sha,
    profile_identity: profileIdentity,
    case_results_report: caseResults,
    executed_synthetic_calls_count: 0,
    extra_blockers: fallbackMeta.missing_permissions ?? [],
    executed_at: executedAt,
  });

  return writeVerifiedArtifactBundle({
    outDir,
    manifest,
    caseResults,
    cohortReport,
    timeline: [],
    callerMatrix: staticInspection,
    cohortSchema,
  });
}

function main() {
  const command = process.argv[2];
  if (command === "hash-principal") {
    const raw = process.env.PRINCIPAL_VALUE || "";
    if (!raw.trim()) {
      process.stdout.write("unset\n");
      return;
    }
    process.stdout.write(`${hashOpaqueId(raw.trim())}\n`);
    return;
  }

  if (command === "preflight") {
    const result = runPreflight({
      candidateSha: process.env.CANDIDATE_SHA,
      cases: process.env.CASES,
      dryRun: process.env.DRY_RUN ?? "true",
      projectId: process.env.DEV_GCP_PROJECT_ID,
      region: process.env.DEV_GCP_REGION,
      candidateRoot: process.env.D2_CANDIDATE_ROOT || "candidate",
      provider: process.env.VOICE_NATIVE_PROVIDER || "gemini_live",
      outFile: process.env.D2_PREFLIGHT_OUT || null,
    });
    process.stdout.write(`${formatSafeStructuredLog(result)}\n`);
    if (!result.ok) process.exitCode = 2;
    return;
  }

  if (command === "collect") {
    const outDir = process.env.D2_ARTIFACT_DIR || ".artifacts/voice-d2";
    mkdirSync(outDir, { recursive: true });
    const missingPermissions = (process.env.D2_MISSING_PERMISSIONS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const result = collectAndVerifyArtifacts({
      bundlePath: process.env.D2_JOB_BUNDLE_PATH || null,
      outDir,
      schemaPath:
        process.env.D2_COHORT_SCHEMA_PATH ||
        join(
          process.env.D2_CANDIDATE_ROOT || "candidate",
          "tests/fixtures/voice-customer-service/cohort-report.schema.json",
        ),
      candidateRoot: process.env.D2_CANDIDATE_ROOT || "candidate",
      fallbackMeta: {
        candidate_sha: process.env.CANDIDATE_SHA,
        cases: process.env.CASES,
        dry_run: process.env.DRY_RUN ?? "true",
        tool_sha: process.env.TOOL_SHA,
        image_digest: process.env.IMAGE_DIGEST,
        run_id: process.env.GITHUB_RUN_ID,
        run_url: process.env.GITHUB_RUN_URL,
        job_name: process.env.D2_JOB_NAME,
        job_execution: process.env.D2_JOB_EXECUTION,
        project_id: process.env.DEV_GCP_PROJECT_ID,
        region: process.env.DEV_GCP_REGION,
        blocker_reason: process.env.D2_BLOCKER_REASON || "no_hosted_evidence",
        deployer_principal_sha256: process.env.D2_DEPLOYER_PRINCIPAL_SHA256,
        runtime_principal_sha256: process.env.D2_RUNTIME_PRINCIPAL_SHA256,
        missing_permissions: missingPermissions,
      },
    });
    process.stdout.write(`${formatSafeStructuredLog(result)}\n`);
    if (!result.ok) process.exitCode = 1;
    return;
  }

  process.stderr.write("unknown_cli_command\n");
  process.exitCode = 2;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main();
}
