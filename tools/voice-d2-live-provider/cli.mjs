import { PREPARED_CASE_IDS } from "./prepared-case-requirements.mjs";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  D2_CASE_IDS,
  parseDispatchInputs,
  validateEvidenceEvent,
} from "./offline-contract.mjs";
import {
  formatSafeStructuredLog,
  hashOpaqueId,
  reserveRunBudget,
  scanObjectForDeniedPatterns,
} from "./budget-and-privacy.mjs";
import {
  buildCaseResultsReport,
  buildCohortReport,
  buildManifest,
  loadCohortReportSchema,
  validateAgainstCohortSchema,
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

const FULL_SHA_RE = /^[a-f0-9]{40}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const ZERO_SHA256 = "0".repeat(64);
const IMAGE_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const ISO_DATE_TIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const SAFE_CODE_RE = /^[a-z0-9_]+$/;
const PROFILE_IDENTITY_KEYS = Object.freeze([
  "provider",
  "model_version",
  "audio_config_version",
  "prompt_version",
  "tool_contract_version",
  "tool_registry_sha256",
]);
const PLACEHOLDER_JOB_EXECUTIONS = new Set(["", "not_executed", "local"]);
const PLACEHOLDER_JOB_NAMES = new Set(["", "not_deployed", "local"]);
const PLACEHOLDER_RUN_IDS = new Set(["", "local"]);
const PLACEHOLDER_RUN_URLS = new Set(["", "not_dispatched"]);
const ARTIFACT_FILENAMES = Object.freeze([
  "manifest.json",
  "case-results.json",
  "cohort-report.json",
  "timeline.json",
  "caller-matrix.json",
]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidIsoDateTime(value) {
  return (
    typeof value === "string" &&
    ISO_DATE_TIME_RE.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function isValidToolContractVersion(value) {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.trim() !== "unknown"
  );
}

function isValidToolRegistrySha256(value) {
  return (
    typeof value === "string" &&
    SHA256_HEX_RE.test(value) &&
    value !== ZERO_SHA256
  );
}

function extractCallerMatrixToolIdentity(callerMatrix) {
  if (!isPlainObject(callerMatrix) || !isPlainObject(callerMatrix.va_a02)) {
    return null;
  }
  const { tool_contract_version, tool_registry_sha256 } = callerMatrix.va_a02;
  if (
    !isValidToolContractVersion(tool_contract_version) ||
    !isValidToolRegistrySha256(tool_registry_sha256)
  ) {
    return null;
  }
  return { tool_contract_version, tool_registry_sha256 };
}

export function resolveCandidateToolIdentity(candidateRoot) {
  if (
    typeof candidateRoot !== "string" ||
    !candidateRoot.trim() ||
    !existsSync(candidateRoot)
  ) {
    return {
      ok: false,
      reason: "candidate_source_inspection_unavailable",
      tool_contract_version: null,
      tool_registry_sha256: null,
    };
  }
  const inspection = inspectCandidateSource(candidateRoot);
  const identity = extractCallerMatrixToolIdentity(inspection);
  if (!identity) {
    return {
      ok: false,
      reason: "candidate_tool_identity_unavailable",
      tool_contract_version: null,
      tool_registry_sha256: null,
    };
  }
  return { ok: true, reason: null, ...identity };
}

function isValidProfileIdentity(value) {
  if (!isPlainObject(value)) return false;
  if (Object.keys(value).length !== PROFILE_IDENTITY_KEYS.length) {
    return false;
  }
  for (const key of PROFILE_IDENTITY_KEYS) {
    if (typeof value[key] !== "string" || value[key].trim().length === 0) {
      return false;
    }
  }
  return (
    isValidToolContractVersion(value.tool_contract_version) &&
    isValidToolRegistrySha256(value.tool_registry_sha256)
  );
}

function hasValidCallerMatrix(value) {
  return isPlainObject(value) && Object.keys(value).length > 0;
}

function validateCollectResultObject(collectResult) {
  if (!isPlainObject(collectResult)) return false;
  if (
    collectResult.ok !== true ||
    collectResult.verified_job_bundle !== true ||
    collectResult.fallback_report !== false ||
    collectResult.bundle_source !== "verified_job_bundle" ||
    collectResult.bundle_rejection_reason !== null ||
    collectResult.schema_check?.ok !== true ||
    !Array.isArray(collectResult.timeline_rejections) ||
    collectResult.timeline_rejections.length !== 0 ||
    !isPlainObject(collectResult.files)
  ) {
    return false;
  }
  return ARTIFACT_FILENAMES.every(
    (filename) => collectResult.files[filename]?.published === true,
  );
}

function isNonPlaceholderString(value, placeholders) {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    !placeholders.has(value.trim())
  );
}

function validateExpectedRunMetadata(expected) {
  const errors = [];
  if (!expected || typeof expected !== "object") {
    return [
      "invalid_gcp_target",
      "invalid_tool_sha",
      "missing_job_execution",
      "missing_job_name",
      "invalid_run_metadata",
      "invalid_image_digest",
    ];
  }
  const target = validateGcpTarget({
    project_id: expected.project_id,
    region: expected.region,
  });
  if (!target.ok || target.project_id === "unverified") {
    errors.push("invalid_gcp_target");
  }
  if (
    typeof expected.tool_sha !== "string" ||
    !FULL_SHA_RE.test(expected.tool_sha)
  ) {
    errors.push("invalid_tool_sha");
  }
  if (
    !isNonPlaceholderString(expected.job_execution, PLACEHOLDER_JOB_EXECUTIONS)
  ) {
    errors.push("missing_job_execution");
  }
  if (!isNonPlaceholderString(expected.job_name, PLACEHOLDER_JOB_NAMES)) {
    errors.push("missing_job_name");
  }
  const runId = String(expected.run_id ?? "").trim();
  if (
    PLACEHOLDER_RUN_IDS.has(runId) ||
    !isNonPlaceholderString(expected.run_url, PLACEHOLDER_RUN_URLS)
  ) {
    errors.push("invalid_run_metadata");
  }
  if (
    typeof expected.image_digest !== "string" ||
    !IMAGE_DIGEST_RE.test(expected.image_digest)
  ) {
    errors.push("invalid_image_digest");
  }
  return errors;
}

function readJsonFileStrict(filePath, missingCode, emptyCode, invalidCode) {
  if (!filePath || !existsSync(filePath)) {
    return { ok: false, reason: missingCode, data: null };
  }
  let raw;
  try {
    raw = readFileSync(filePath, "utf8").trim();
  } catch {
    return { ok: false, reason: invalidCode, data: null };
  }
  if (!raw) {
    return { ok: false, reason: emptyCode, data: null };
  }
  try {
    return { ok: true, reason: null, data: JSON.parse(raw) };
  } catch {
    return { ok: false, reason: invalidCode, data: null };
  }
}

function hasJobRuntimePreflight(iamPreflight) {
  return (
    iamPreflight !== null &&
    typeof iamPreflight === "object" &&
    !Array.isArray(iamPreflight) &&
    iamPreflight.blocked !== true &&
    typeof iamPreflight.metadata_server_reachable === "boolean" &&
    typeof iamPreflight.metadata_token_obtained === "boolean" &&
    typeof iamPreflight.api_health_reachable === "boolean" &&
    iamPreflight.negative_config_subprocess_check !== null &&
    typeof iamPreflight.negative_config_subprocess_check === "object" &&
    !Array.isArray(iamPreflight.negative_config_subprocess_check)
  );
}

export function validateSameRunReportConsistency({
  manifest,
  caseResults,
  cohortReport,
  callerMatrix,
  inputs,
  expectedRunId,
  candidateRoot = null,
  candidateToolCheck = null,
}) {
  const reasons = [];
  if (
    !isPlainObject(manifest) ||
    !isPlainObject(caseResults) ||
    !isPlainObject(cohortReport) ||
    !Array.isArray(caseResults.case_results) ||
    !isPlainObject(caseResults.summary) ||
    !isPlainObject(cohortReport.denominator_integrity)
  ) {
    return { ok: false, reasons: ["report_structure_invalid"] };
  }

  const normalizedRunId = String(expectedRunId ?? "").trim();
  const expectedReportId = `voice-d2-${inputs.candidate_sha.slice(0, 12)}-${normalizedRunId}`;
  if (
    !normalizedRunId ||
    manifest.run_id !== normalizedRunId ||
    cohortReport.report_id !== expectedReportId
  ) {
    reasons.push("cohort_report_id_mismatch");
  }

  if (
    manifest.candidate_sha !== inputs.candidate_sha ||
    caseResults.candidate_sha !== inputs.candidate_sha ||
    cohortReport.candidate_sha !== inputs.candidate_sha
  ) {
    reasons.push("report_candidate_sha_mismatch");
  }

  if (
    manifest.synthetic !== true ||
    caseResults.synthetic !== true ||
    manifest.dry_run !== inputs.dry_run ||
    caseResults.dry_run !== inputs.dry_run
  ) {
    reasons.push("report_mode_mismatch");
  }

  if (
    JSON.stringify(manifest.selected_cases) !== JSON.stringify(inputs.cases)
  ) {
    reasons.push("report_selected_cases_mismatch");
  }

  const executedAtValid =
    isValidIsoDateTime(manifest.executed_at) &&
    caseResults.executed_at === manifest.executed_at &&
    cohortReport.executed_at === manifest.executed_at;
  if (!executedAtValid) {
    reasons.push("report_executed_at_mismatch");
  }

  const profileValid =
    isValidProfileIdentity(manifest.profile_identity) &&
    isValidProfileIdentity(cohortReport.profile_identity) &&
    isDeepStrictEqual(cohortReport.profile_identity, manifest.profile_identity);
  if (!profileValid) {
    reasons.push("report_profile_identity_mismatch");
  }

  const matrixToolIdentity = extractCallerMatrixToolIdentity(callerMatrix);
  if (!matrixToolIdentity) {
    reasons.push("caller_matrix_va_a02_invalid");
  } else if (
    profileValid &&
    (matrixToolIdentity.tool_contract_version !==
      manifest.profile_identity.tool_contract_version ||
      matrixToolIdentity.tool_registry_sha256 !==
        manifest.profile_identity.tool_registry_sha256 ||
      matrixToolIdentity.tool_contract_version !==
        cohortReport.profile_identity.tool_contract_version ||
      matrixToolIdentity.tool_registry_sha256 !==
        cohortReport.profile_identity.tool_registry_sha256)
  ) {
    reasons.push("caller_matrix_profile_identity_mismatch");
  }

  const resolvedCandidateTool =
    candidateToolCheck ?? resolveCandidateToolIdentity(candidateRoot);
  if (!resolvedCandidateTool.ok) {
    reasons.push(resolvedCandidateTool.reason);
  } else {
    const manifestMatchesCandidate =
      isValidProfileIdentity(manifest.profile_identity) &&
      manifest.profile_identity.tool_contract_version ===
        resolvedCandidateTool.tool_contract_version &&
      manifest.profile_identity.tool_registry_sha256 ===
        resolvedCandidateTool.tool_registry_sha256;
    const cohortMatchesCandidate =
      isValidProfileIdentity(cohortReport.profile_identity) &&
      cohortReport.profile_identity.tool_contract_version ===
        resolvedCandidateTool.tool_contract_version &&
      cohortReport.profile_identity.tool_registry_sha256 ===
        resolvedCandidateTool.tool_registry_sha256;
    const matrixMatchesCandidate =
      matrixToolIdentity !== null &&
      matrixToolIdentity.tool_contract_version ===
        resolvedCandidateTool.tool_contract_version &&
      matrixToolIdentity.tool_registry_sha256 ===
        resolvedCandidateTool.tool_registry_sha256;
    if (
      !manifestMatchesCandidate ||
      !cohortMatchesCandidate ||
      !matrixMatchesCandidate
    ) {
      reasons.push("candidate_tool_identity_mismatch");
    }
  }

  const prepared = inputs.cases.filter((id) => PREPARED_CASE_IDS.includes(id));
  const expectedCaseIds = [...D2_CASE_IDS, ...prepared];
  const rows = caseResults.case_results;
  let passCount = 0;
  let failCount = 0;
  let notRunCount = 0;
  let rowsValid =
    rows.length === expectedCaseIds.length &&
    JSON.stringify(rows.map((row) => row?.case_id)) ===
      JSON.stringify(expectedCaseIds);
  if (rowsValid) {
    for (const row of rows) {
      if (
        !isPlainObject(row) ||
        typeof row.reason !== "string" ||
        row.reason.trim().length === 0
      ) {
        rowsValid = false;
        break;
      }
      const isSelected = inputs.cases.includes(row.case_id);
      if (!isSelected) {
        if (row.status !== "not_run" || row.reason !== "not_selected") {
          rowsValid = false;
          break;
        }
      } else if (inputs.dry_run) {
        if (row.status !== "not_run" || row.reason !== "dry_run") {
          rowsValid = false;
          break;
        }
      } else if (
        PREPARED_CASE_IDS.includes(row.case_id) &&
        row.status === "pass"
      ) {
        rowsValid = false;
        break;
      }
      if (row.status === "pass") passCount += 1;
      else if (row.status === "fail") failCount += 1;
      else if (row.status === "not_run") notRunCount += 1;
      else {
        rowsValid = false;
        break;
      }
    }
  }
  const summaryValid =
    rowsValid &&
    caseResults.summary.total === rows.length &&
    caseResults.summary.pass === passCount &&
    caseResults.summary.fail === failCount &&
    caseResults.summary.not_run === notRunCount;
  if (!summaryValid) {
    reasons.push("case_results_consistency_invalid");
  }

  const rawSyntheticCalls =
    cohortReport.denominator_integrity.synthetic_audio_or_text_count;
  const syntheticCallsValid = inputs.dry_run
    ? rawSyntheticCalls === 0
    : Number.isInteger(rawSyntheticCalls) &&
      rawSyntheticCalls >= 0 &&
      rawSyntheticCalls <= inputs.cases.length;
  if (!syntheticCallsValid) {
    reasons.push("cohort_synthetic_calls_invalid");
  }

  if (
    summaryValid &&
    syntheticCallsValid &&
    isValidProfileIdentity(manifest.profile_identity) &&
    isValidIsoDateTime(manifest.executed_at) &&
    normalizedRunId
  ) {
    const expectedCohort = buildCohortReport({
      report_id: expectedReportId,
      candidate_sha: inputs.candidate_sha,
      profile_identity: manifest.profile_identity,
      case_results_report: caseResults,
      executed_synthetic_calls_count: inputs.dry_run ? 0 : rawSyntheticCalls,
      executed_at: manifest.executed_at,
    });
    if (!isDeepStrictEqual(cohortReport, expectedCohort)) {
      reasons.push("cohort_report_inconsistent_with_run");
    }
  }

  const uniqueReasons = [...new Set(reasons)];
  return { ok: uniqueReasons.length === 0, reasons: uniqueReasons };
}

// Reject a stale, foreign, incomplete, or fallback Job bundle for ALL runs
// (both standard 8-case D2 and prepared companion cases).
export function matchesPreparedRun(bundle, inputs, expected) {
  const results = bundle?.case_results;
  const manifest = bundle?.manifest;
  const prepared = inputs.cases.filter((id) => PREPARED_CASE_IDS.includes(id));
  const rows = results?.case_results;
  if (!Array.isArray(rows)) return false;
  if (validateExpectedRunMetadata(expected).length > 0) return false;
  if (
    expected.job_status !== undefined &&
    expected.job_status !== "succeeded"
  ) {
    return false;
  }
  const target = validateGcpTarget({
    project_id: expected.project_id,
    region: expected.region,
  });
  const expectedRunId = String(expected.run_id ?? "").trim();
  const expectedJobExecution = expected.job_execution.trim();
  const expectedJobName = expected.job_name.trim();
  if (
    bundle.ok !== true ||
    bundle.privacy_blocked === true ||
    !manifest ||
    manifest.synthetic !== true ||
    manifest.dry_run !== inputs.dry_run ||
    results.synthetic !== true ||
    results.dry_run !== inputs.dry_run ||
    results.candidate_sha !== inputs.candidate_sha ||
    manifest.candidate_sha !== inputs.candidate_sha ||
    manifest.tool_sha !== expected.tool_sha ||
    manifest.run_id !== expectedRunId ||
    manifest.run_url !== expected.run_url ||
    manifest.job_execution !== expectedJobExecution ||
    manifest.job_name !== expectedJobName ||
    manifest.image_digest !== expected.image_digest ||
    !IMAGE_DIGEST_RE.test(manifest.image_digest) ||
    manifest.gcp_project_id !== target.project_id ||
    manifest.gcp_region !== target.region ||
    manifest.iam_preflight?.blocked === true ||
    JSON.stringify(manifest.selected_cases) !== JSON.stringify(inputs.cases) ||
    JSON.stringify(rows.map((row) => row?.case_id)) !==
      JSON.stringify([...D2_CASE_IDS, ...prepared])
  ) {
    return false;
  }
  if (prepared.length > 0) {
    if (manifest.approval_sha256 !== inputs.prepared_budget?.approval_sha256) {
      return false;
    }
  } else if (
    manifest.approval_sha256 !== undefined ||
    rows.some((row) => PREPARED_CASE_IDS.includes(row?.case_id))
  ) {
    return false;
  }
  if (manifest.executed_at !== undefined) {
    if (
      !isValidIsoDateTime(manifest.executed_at) ||
      results.executed_at !== manifest.executed_at
    ) {
      return false;
    }
  }
  if (bundle.cohort_report !== undefined) {
    const expectedReportId = `voice-d2-${inputs.candidate_sha.slice(0, 12)}-${expectedRunId}`;
    if (
      !isPlainObject(bundle.cohort_report) ||
      bundle.cohort_report.candidate_sha !== inputs.candidate_sha ||
      bundle.cohort_report.report_id !== expectedReportId
    ) {
      return false;
    }
    if (
      manifest.executed_at !== undefined &&
      bundle.cohort_report.executed_at !== manifest.executed_at
    ) {
      return false;
    }
    if (
      manifest.profile_identity !== undefined &&
      (!isValidProfileIdentity(manifest.profile_identity) ||
        !isDeepStrictEqual(
          bundle.cohort_report.profile_identity,
          manifest.profile_identity,
        ))
    ) {
      return false;
    }
  }
  return rows.every((row) => {
    if (inputs.dry_run || !inputs.cases.includes(row.case_id)) {
      return row.status === "not_run";
    }
    return (
      !prepared.includes(row.case_id) ||
      ["not_run", "fail"].includes(row.status)
    );
  });
}

function finalizeCollectResult(writeResult, meta, resultOutFile) {
  const result = {
    ...writeResult,
    ...meta,
  };
  if (resultOutFile) {
    writeFileSync(
      resultOutFile,
      `${formatSafeStructuredLog(result)}\n`,
      "utf8",
    );
  }
  return result;
}

export function collectAndVerifyArtifacts({
  bundlePath,
  outDir,
  schemaPath,
  candidateRoot,
  fallbackMeta,
  resultOutFile = null,
}) {
  const cohortSchema = loadCohortReportSchema(schemaPath);
  const inputs = parseDispatchInputs({
    candidate_sha: fallbackMeta.candidate_sha,
    cases: fallbackMeta.cases,
    dry_run: fallbackMeta.dry_run,
  });

  let parsedBundle = null;
  let bundleRejectionReason = null;

  const loaded = readJsonFileStrict(
    bundlePath,
    "bundle_file_missing",
    "bundle_file_empty",
    "bundle_json_invalid",
  );
  if (!loaded.ok) {
    bundleRejectionReason = loaded.reason;
  } else {
    const candidate = loaded.data;
    if (
      !isPlainObject(candidate) ||
      candidate.d2_harness_channel !== "sanitized_bundle" ||
      !isPlainObject(candidate.manifest)
    ) {
      bundleRejectionReason = "bundle_channel_invalid";
    } else if (candidate.privacy_blocked === true) {
      bundleRejectionReason = "bundle_privacy_blocked";
    } else if (
      !isPlainObject(candidate.case_results) ||
      !isPlainObject(candidate.cohort_report) ||
      !Array.isArray(candidate.timeline_events) ||
      !hasValidCallerMatrix(candidate.caller_matrix)
    ) {
      bundleRejectionReason = "bundle_missing_required_sections";
    } else if (
      fallbackMeta.job_status !== undefined &&
      fallbackMeta.job_status !== "succeeded"
    ) {
      bundleRejectionReason = "job_not_succeeded";
    } else if (!matchesPreparedRun(candidate, inputs, fallbackMeta)) {
      bundleRejectionReason = "bundle_run_mismatch";
    } else if (!scanObjectForDeniedPatterns(candidate).ok) {
      bundleRejectionReason = "bundle_privacy_violation";
    } else if (
      !validateAgainstCohortSchema(candidate.cohort_report, cohortSchema).ok
    ) {
      bundleRejectionReason = "bundle_cohort_schema_invalid";
    } else {
      let timelineOk = true;
      for (const event of candidate.timeline_events) {
        try {
          validateEvidenceEvent(event);
        } catch {
          timelineOk = false;
          break;
        }
      }
      if (!timelineOk) {
        bundleRejectionReason = "bundle_timeline_invalid";
      } else if (
        !validateSameRunReportConsistency({
          manifest: candidate.manifest,
          caseResults: candidate.case_results,
          cohortReport: candidate.cohort_report,
          callerMatrix: candidate.caller_matrix,
          inputs,
          expectedRunId: fallbackMeta.run_id,
          candidateRoot,
        }).ok
      ) {
        bundleRejectionReason = "bundle_report_consistency_mismatch";
      } else {
        parsedBundle = candidate;
      }
    }
  }

  if (parsedBundle) {
    const writeResult = writeVerifiedArtifactBundle({
      outDir,
      manifest: parsedBundle.manifest,
      caseResults: parsedBundle.case_results,
      cohortReport: parsedBundle.cohort_report,
      timeline: parsedBundle.timeline_events,
      callerMatrix: parsedBundle.caller_matrix,
      cohortSchema,
    });
    if (writeResult.ok) {
      return finalizeCollectResult(
        writeResult,
        {
          bundle_source: "verified_job_bundle",
          verified_job_bundle: true,
          fallback_report: false,
          bundle_rejection_reason: null,
        },
        resultOutFile,
      );
    }
    for (const filename of ARTIFACT_FILENAMES) {
      rmSync(join(outDir, filename), { force: true });
    }
    if (!writeResult.schema_check?.ok) {
      bundleRejectionReason = "bundle_cohort_schema_invalid";
    } else if (
      Array.isArray(writeResult.timeline_rejections) &&
      writeResult.timeline_rejections.length > 0
    ) {
      bundleRejectionReason = "bundle_timeline_invalid";
    } else if (
      Object.values(writeResult.files ?? {}).some(
        (f) => f?.reason === "privacy_deny_pattern_blocked",
      )
    ) {
      bundleRejectionReason = "bundle_privacy_violation";
    } else {
      bundleRejectionReason = "verified_bundle_write_failed";
    }
  }

  // Fail-closed fallback artifact generation preserves sanitized diagnostic
  // attachments when Cloud Run Job did not succeed or no matching bundle exists.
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
      ...(bundleRejectionReason
        ? { bundle_rejection_reason: bundleRejectionReason }
        : {}),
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

  const writeResult = writeVerifiedArtifactBundle({
    outDir,
    manifest,
    caseResults,
    cohortReport,
    timeline: [],
    callerMatrix: staticInspection,
    cohortSchema,
  });
  return finalizeCollectResult(
    writeResult,
    {
      bundle_source: "fallback_missing_evidence",
      verified_job_bundle: false,
      fallback_report: true,
      bundle_rejection_reason: bundleRejectionReason,
    },
    resultOutFile,
  );
}

function validateDryRunCaseResults(caseResults, inputs, expectedRowsCount) {
  if (!isPlainObject(caseResults) || !isPlainObject(caseResults.summary)) {
    return false;
  }
  const rows = caseResults.case_results;
  const summary = caseResults.summary;
  const prepared = inputs.cases.filter((id) => PREPARED_CASE_IDS.includes(id));
  const expectedCaseIds = [...D2_CASE_IDS, ...prepared];
  if (
    caseResults.candidate_sha !== inputs.candidate_sha ||
    !Array.isArray(rows) ||
    rows.length !== expectedRowsCount ||
    rows.length !== expectedCaseIds.length ||
    JSON.stringify(rows.map((row) => row?.case_id)) !==
      JSON.stringify(expectedCaseIds)
  ) {
    return false;
  }
  if (
    caseResults.dry_run !== true ||
    caseResults.synthetic !== true ||
    summary.total !== expectedRowsCount ||
    summary.pass !== 0 ||
    summary.fail !== 0 ||
    summary.not_run !== expectedRowsCount
  ) {
    return false;
  }
  return rows.every((row) => {
    if (!isPlainObject(row)) return false;
    const expectedReason = inputs.cases.includes(row.case_id)
      ? "dry_run"
      : "not_selected";
    return (
      row.status === "not_run" &&
      row.reason === expectedReason &&
      Array.isArray(row.evidence_refs) &&
      row.evidence_refs.length === 0 &&
      (row.observed_events_count ?? 0) === 0
    );
  });
}

export function evaluateDryRunVerdict({
  expected,
  jobStatus,
  preflightOk = true,
  iamCheckOk = true,
  collectOutcome = "success",
  collectResult = null,
  collectResultPath = null,
  bundlePath,
  artifactDir = null,
  schemaPath,
  candidateRoot = null,
}) {
  const reasons = [];
  let inputs;
  try {
    inputs = parseDispatchInputs({
      candidate_sha: expected?.candidate_sha,
      cases: expected?.cases,
      dry_run: expected?.dry_run ?? "true",
    });
  } catch (err) {
    const code =
      err instanceof Error && SAFE_CODE_RE.test(err.message)
        ? err.message
        : "invalid_dispatch_inputs";
    return {
      ok: false,
      verdict: "dry_run_failed",
      reasons: [code],
      job_status: typeof jobStatus === "string" ? jobStatus : "",
      verified_job_bundle: false,
      zero_provider_sessions_verified: false,
      not_vcs_integration_001_acceptance: false,
      candidate_sha: null,
      tool_sha:
        typeof expected?.tool_sha === "string" &&
        FULL_SHA_RE.test(expected.tool_sha)
          ? expected.tool_sha
          : null,
      job_execution:
        typeof expected?.job_execution === "string"
          ? expected.job_execution
          : null,
      selected_cases: [],
    };
  }

  if (!inputs.dry_run) {
    reasons.push("not_dry_run");
  }
  if (preflightOk !== true) {
    reasons.push("preflight_failed");
  }
  if (iamCheckOk !== true) {
    reasons.push("iam_check_failed");
  }
  if (collectOutcome !== "success") {
    reasons.push("collect_step_failed");
  }

  const normalizedJobStatus =
    typeof jobStatus === "string" ? jobStatus.trim() : "";
  if (normalizedJobStatus === "deploy_failed") {
    reasons.push("job_deploy_failed");
  } else if (normalizedJobStatus === "execute_failed") {
    reasons.push("job_execute_failed");
  } else if (normalizedJobStatus === "failed") {
    reasons.push("job_execution_failed");
  } else if (normalizedJobStatus === "timeout") {
    reasons.push("job_execution_timeout");
  } else if (normalizedJobStatus !== "succeeded") {
    reasons.push("job_not_succeeded");
  }

  for (const err of validateExpectedRunMetadata(expected)) {
    reasons.push(err);
  }

  let effectiveCollectResult = null;
  let collectVerified = false;
  if (collectResult !== null && collectResult !== undefined) {
    if (!isPlainObject(collectResult)) {
      reasons.push("collect_result_missing_or_invalid");
    } else {
      effectiveCollectResult = collectResult;
    }
  } else if (collectResultPath) {
    const loadedCollect = readJsonFileStrict(
      collectResultPath,
      "collect_result_missing_or_invalid",
      "collect_result_missing_or_invalid",
      "collect_result_missing_or_invalid",
    );
    if (!loadedCollect.ok || !isPlainObject(loadedCollect.data)) {
      reasons.push("collect_result_missing_or_invalid");
    } else {
      effectiveCollectResult = loadedCollect.data;
    }
  } else {
    reasons.push("collect_result_missing_or_invalid");
  }

  if (effectiveCollectResult) {
    collectVerified = validateCollectResultObject(effectiveCollectResult);
    if (!collectVerified) {
      reasons.push("missing_verified_job_bundle");
      const rejection = effectiveCollectResult.bundle_rejection_reason;
      if (typeof rejection === "string" && SAFE_CODE_RE.test(rejection)) {
        reasons.push(rejection);
      }
    }
  }

  const cohortSchema = schemaPath ? loadCohortReportSchema(schemaPath) : null;
  const candidateToolCheck = resolveCandidateToolIdentity(candidateRoot);
  const prepared = inputs.cases.filter((id) => PREPARED_CASE_IDS.includes(id));
  const expectedRowsCount = D2_CASE_IDS.length + prepared.length;

  let bundleVerified = false;
  let zeroProviderSessionsVerified = false;
  let notAcceptanceFlag = false;
  let loadedBundleObj = null;

  const loadedBundle = readJsonFileStrict(
    bundlePath,
    "bundle_file_missing",
    "bundle_file_empty",
    "bundle_json_invalid",
  );
  if (!loadedBundle.ok) {
    reasons.push(loadedBundle.reason);
  } else if (!isPlainObject(loadedBundle.data)) {
    reasons.push("bundle_channel_invalid");
  } else {
    const bundle = loadedBundle.data;
    loadedBundleObj = bundle;
    if (
      bundle.d2_harness_channel !== "sanitized_bundle" ||
      !isPlainObject(bundle.manifest)
    ) {
      reasons.push("bundle_channel_invalid");
    }
    const bundleSectionsOk =
      isPlainObject(bundle.manifest) &&
      isPlainObject(bundle.case_results) &&
      isPlainObject(bundle.cohort_report) &&
      Array.isArray(bundle.timeline_events) &&
      hasValidCallerMatrix(bundle.caller_matrix);
    if (!bundleSectionsOk) {
      reasons.push("bundle_missing_required_sections");
    }
    if (bundle.privacy_blocked === true) {
      reasons.push("bundle_privacy_blocked");
    }
    if (bundle.ok !== true) {
      reasons.push("bundle_not_ok");
    }
    if (!scanObjectForDeniedPatterns(bundle).ok) {
      reasons.push("bundle_privacy_violation");
    }
    if (
      !matchesPreparedRun(bundle, inputs, {
        ...expected,
        job_status: normalizedJobStatus,
      })
    ) {
      reasons.push("bundle_run_mismatch");
    }

    const manifest = bundle.manifest;
    notAcceptanceFlag = manifest?.not_vcs_integration_001_acceptance === true;
    if (!notAcceptanceFlag) {
      reasons.push("missing_non_acceptance_flag");
    }
    if (!hasJobRuntimePreflight(manifest?.iam_preflight)) {
      reasons.push("missing_job_runtime_preflight");
    }

    const cohort = bundle.cohort_report;
    const cohortSchemaOk =
      isPlainObject(cohort) &&
      cohort.candidate_sha === inputs.candidate_sha &&
      (cohortSchema
        ? validateAgainstCohortSchema(cohort, cohortSchema).ok
        : true);
    if (!cohortSchemaOk) {
      reasons.push("cohort_report_schema_invalid");
    }

    const budget = manifest?.budget_reservation;
    const plannedZeroOk =
      budget?.ok === true &&
      budget?.dry_run === true &&
      budget?.planned_provider_sessions === 0;
    if (!plannedZeroOk) {
      reasons.push("nonzero_planned_provider_sessions");
    }
    const breakdownZeroOk =
      budget?.breakdown_usd?.provider_sessions_usd === 0 &&
      budget?.breakdown_usd?.tts_synthesis_usd === 0;
    if (!breakdownZeroOk) {
      reasons.push("nonzero_provider_budget_breakdown");
    }

    const syntheticCountZero =
      cohort?.denominator_integrity?.synthetic_audio_or_text_count === 0;
    if (!syntheticCountZero) {
      reasons.push("nonzero_executed_synthetic_calls");
    }
    const realHumanCountZero =
      cohort?.denominator_integrity?.real_human_audio_count === 0;
    if (!realHumanCountZero) {
      reasons.push("nonzero_real_human_audio");
    }
    const unexecutedCountOk =
      cohort?.denominator_integrity?.unexecuted_or_blocked_tasks_count ===
      expectedRowsCount;
    if (!unexecutedCountOk) {
      reasons.push("unexecuted_task_count_mismatch");
    }
    const completionMetricOk =
      cohort?.metrics?.ai_task_completion_rate?.numerator === 0 &&
      cohort?.metrics?.ai_task_completion_rate?.rate === null;
    if (!completionMetricOk) {
      reasons.push("nonzero_dry_run_completion_metric");
    }

    const timelineEmpty =
      Array.isArray(bundle.timeline_events) &&
      bundle.timeline_events.length === 0;
    if (!timelineEmpty) {
      reasons.push("nonzero_timeline_events");
    }

    const caseResultsOk = validateDryRunCaseResults(
      bundle.case_results,
      inputs,
      expectedRowsCount,
    );
    if (!caseResultsOk) {
      reasons.push("dry_run_case_results_invalid");
    }

    const bundleConsistency = validateSameRunReportConsistency({
      manifest: bundle.manifest,
      caseResults: bundle.case_results,
      cohortReport: bundle.cohort_report,
      callerMatrix: bundle.caller_matrix,
      inputs,
      expectedRunId: expected?.run_id,
      candidateToolCheck,
    });
    if (!bundleConsistency.ok) {
      reasons.push("bundle_report_consistency_mismatch");
      for (const code of bundleConsistency.reasons) {
        reasons.push(code);
      }
    }

    zeroProviderSessionsVerified =
      bundleConsistency.ok &&
      plannedZeroOk &&
      breakdownZeroOk &&
      syntheticCountZero &&
      realHumanCountZero &&
      unexecutedCountOk &&
      completionMetricOk &&
      timelineEmpty &&
      caseResultsOk;
    bundleVerified =
      bundle.d2_harness_channel === "sanitized_bundle" &&
      bundleSectionsOk &&
      bundle.privacy_blocked !== true &&
      bundle.ok === true &&
      scanObjectForDeniedPatterns(bundle).ok &&
      matchesPreparedRun(bundle, inputs, {
        ...expected,
        job_status: normalizedJobStatus,
      }) &&
      notAcceptanceFlag &&
      hasJobRuntimePreflight(manifest?.iam_preflight) &&
      cohortSchemaOk &&
      bundleConsistency.ok;
  }

  let artifactDirOk = true;
  if (!artifactDir) {
    reasons.push("artifact_dir_missing");
    artifactDirOk = false;
  } else {
    const loadedArtifacts = {};
    for (const filename of ARTIFACT_FILENAMES) {
      const loaded = readJsonFileStrict(
        join(artifactDir, filename),
        "artifact_file_missing",
        "artifact_file_invalid",
        "artifact_file_invalid",
      );
      if (!loaded.ok) {
        reasons.push(loaded.reason);
        artifactDirOk = false;
        continue;
      }
      if (!isPlainObject(loaded.data)) {
        reasons.push("artifact_file_invalid");
        artifactDirOk = false;
        continue;
      }
      if (!scanObjectForDeniedPatterns(loaded.data).ok) {
        reasons.push("artifact_privacy_violation");
        artifactDirOk = false;
        continue;
      }
      loadedArtifacts[filename] = loaded.data;
    }

    const artManifest = loadedArtifacts["manifest.json"];
    const artCaseResults = loadedArtifacts["case-results.json"];
    const artCohort = loadedArtifacts["cohort-report.json"];
    const artTimeline = loadedArtifacts["timeline.json"];
    const artCallerMatrix = loadedArtifacts["caller-matrix.json"];

    const target = validateGcpTarget({
      project_id: expected?.project_id,
      region: expected?.region,
    });
    const expectedRunId = String(expected?.run_id ?? "").trim();
    const artBudget = artManifest?.budget_reservation;
    if (
      artManifest &&
      (artManifest.synthetic !== true ||
        artManifest.dry_run !== true ||
        artManifest.not_vcs_integration_001_acceptance !== true ||
        artManifest.candidate_sha !== inputs.candidate_sha ||
        artManifest.tool_sha !== expected?.tool_sha ||
        artManifest.run_id !== expectedRunId ||
        artManifest.run_url !== expected?.run_url ||
        artManifest.job_name !== expected?.job_name?.trim() ||
        artManifest.job_execution !== expected?.job_execution?.trim() ||
        artManifest.image_digest !== expected?.image_digest ||
        !IMAGE_DIGEST_RE.test(artManifest.image_digest) ||
        artManifest.gcp_project_id !== target.project_id ||
        artManifest.gcp_region !== target.region ||
        JSON.stringify(artManifest.selected_cases) !==
          JSON.stringify(inputs.cases) ||
        (prepared.length > 0
          ? artManifest.approval_sha256 !==
            inputs.prepared_budget?.approval_sha256
          : artManifest.approval_sha256 !== undefined) ||
        artBudget?.ok !== true ||
        artBudget?.dry_run !== true ||
        artBudget?.planned_provider_sessions !== 0 ||
        artBudget?.breakdown_usd?.provider_sessions_usd !== 0 ||
        artBudget?.breakdown_usd?.tts_synthesis_usd !== 0 ||
        artManifest.iam_preflight?.blocked === true ||
        !hasJobRuntimePreflight(artManifest.iam_preflight))
    ) {
      reasons.push("artifact_manifest_mismatch");
      artifactDirOk = false;
    }

    if (
      artCaseResults &&
      !validateDryRunCaseResults(artCaseResults, inputs, expectedRowsCount)
    ) {
      reasons.push("artifact_case_results_invalid");
      artifactDirOk = false;
    }

    if (
      artCohort &&
      (artCohort.candidate_sha !== inputs.candidate_sha ||
        (cohortSchema &&
          !validateAgainstCohortSchema(artCohort, cohortSchema).ok) ||
        artCohort.denominator_integrity?.synthetic_audio_or_text_count !== 0 ||
        artCohort.denominator_integrity?.real_human_audio_count !== 0 ||
        artCohort.denominator_integrity?.unexecuted_or_blocked_tasks_count !==
          expectedRowsCount ||
        artCohort.metrics?.ai_task_completion_rate?.numerator !== 0 ||
        artCohort.metrics?.ai_task_completion_rate?.rate !== null)
    ) {
      reasons.push("artifact_cohort_invalid");
      artifactDirOk = false;
    }

    if (
      artTimeline &&
      (artTimeline.synthetic !== true ||
        artTimeline.event_count !== 0 ||
        artTimeline.rejected_count !== 0 ||
        !Array.isArray(artTimeline.events) ||
        artTimeline.events.length !== 0)
    ) {
      reasons.push("artifact_timeline_invalid");
      artifactDirOk = false;
    }

    if (artCallerMatrix && !hasValidCallerMatrix(artCallerMatrix)) {
      reasons.push("artifact_caller_matrix_invalid");
      artifactDirOk = false;
    }

    if (artManifest && artCaseResults && artCohort) {
      const artifactConsistency = validateSameRunReportConsistency({
        manifest: artManifest,
        caseResults: artCaseResults,
        cohortReport: artCohort,
        callerMatrix: artCallerMatrix,
        inputs,
        expectedRunId: expected?.run_id,
        candidateToolCheck,
      });
      if (!artifactConsistency.ok) {
        reasons.push("artifact_report_consistency_mismatch");
        artifactDirOk = false;
      }
    }

    if (loadedBundleObj) {
      const sameRunMismatch =
        (artManifest &&
          isPlainObject(loadedBundleObj.manifest) &&
          !isDeepStrictEqual(artManifest, loadedBundleObj.manifest)) ||
        (artCaseResults &&
          isPlainObject(loadedBundleObj.case_results) &&
          !isDeepStrictEqual(artCaseResults, loadedBundleObj.case_results)) ||
        (artCohort &&
          isPlainObject(loadedBundleObj.cohort_report) &&
          !isDeepStrictEqual(artCohort, loadedBundleObj.cohort_report)) ||
        (artCallerMatrix &&
          isPlainObject(loadedBundleObj.caller_matrix) &&
          !isDeepStrictEqual(artCallerMatrix, loadedBundleObj.caller_matrix)) ||
        (artTimeline &&
          Array.isArray(loadedBundleObj.timeline_events) &&
          !isDeepStrictEqual(
            artTimeline.events,
            loadedBundleObj.timeline_events,
          ));
      if (sameRunMismatch) {
        reasons.push("artifact_bundle_mismatch");
        artifactDirOk = false;
      }
    }
  }

  const verifiedJobBundle = collectVerified && bundleVerified && artifactDirOk;
  const effectiveZeroSessions =
    verifiedJobBundle && zeroProviderSessionsVerified && artifactDirOk;
  if (
    reasons.length === 0 &&
    (!verifiedJobBundle || !effectiveZeroSessions || !notAcceptanceFlag)
  ) {
    reasons.push("dry_run_verification_incomplete");
  }
  const uniqueReasons = [...new Set(reasons)];
  const ok =
    uniqueReasons.length === 0 &&
    verifiedJobBundle &&
    effectiveZeroSessions &&
    notAcceptanceFlag;
  return {
    ok,
    verdict: ok ? "dry_run_verified" : "dry_run_failed",
    reasons: uniqueReasons,
    job_status: normalizedJobStatus,
    verified_job_bundle: verifiedJobBundle,
    zero_provider_sessions_verified: effectiveZeroSessions,
    not_vcs_integration_001_acceptance: notAcceptanceFlag,
    candidate_sha: inputs.candidate_sha,
    tool_sha:
      typeof expected?.tool_sha === "string" &&
      FULL_SHA_RE.test(expected.tool_sha)
        ? expected.tool_sha
        : null,
    job_execution:
      typeof expected?.job_execution === "string"
        ? expected.job_execution
        : null,
    selected_cases: inputs.cases,
  };
}

export function evaluateLiveCollectVerdict({
  collectOutcome = "success",
  collectResult = null,
  collectResultPath = null,
}) {
  const reasons = [];
  if (collectOutcome !== "success") {
    reasons.push("collect_step_failed");
  }

  let effectiveCollectResult = null;
  let collectVerified = false;
  if (collectResult !== null && collectResult !== undefined) {
    if (!isPlainObject(collectResult)) {
      reasons.push("collect_result_missing_or_invalid");
    } else {
      effectiveCollectResult = collectResult;
    }
  } else if (collectResultPath) {
    const loadedCollect = readJsonFileStrict(
      collectResultPath,
      "collect_result_missing_or_invalid",
      "collect_result_missing_or_invalid",
      "collect_result_missing_or_invalid",
    );
    if (!loadedCollect.ok || !isPlainObject(loadedCollect.data)) {
      reasons.push("collect_result_missing_or_invalid");
    } else {
      effectiveCollectResult = loadedCollect.data;
    }
  } else {
    reasons.push("collect_result_missing_or_invalid");
  }

  if (effectiveCollectResult) {
    collectVerified = validateCollectResultObject(effectiveCollectResult);
    if (!collectVerified) {
      reasons.push("missing_verified_job_bundle");
      const rejection = effectiveCollectResult.bundle_rejection_reason;
      if (typeof rejection === "string" && SAFE_CODE_RE.test(rejection)) {
        reasons.push(rejection);
      }
    }
  }

  const uniqueReasons = [...new Set(reasons)];
  const ok = uniqueReasons.length === 0 && collectVerified;
  return {
    ok,
    verdict: ok ? "live_collect_verified" : "live_collect_failed",
    reasons: uniqueReasons,
    verified_job_bundle: collectVerified,
  };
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
      resultOutFile: process.env.D2_COLLECT_RESULT_OUT || null,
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
        ...("D2_JOB_STATUS" in process.env
          ? { job_status: process.env.D2_JOB_STATUS }
          : {}),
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

  if (command === "verify-dry-run") {
    const verdict = evaluateDryRunVerdict({
      expected: {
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
      },
      jobStatus: process.env.D2_JOB_STATUS ?? "",
      preflightOk: (process.env.D2_PREFLIGHT_OK ?? "true") === "true",
      iamCheckOk: (process.env.D2_IAM_CHECK_OK ?? "true") === "true",
      collectOutcome: process.env.D2_COLLECT_OUTCOME ?? "",
      collectResultPath: process.env.D2_COLLECT_RESULT_PATH || null,
      bundlePath: process.env.D2_JOB_BUNDLE_PATH || null,
      artifactDir: process.env.D2_ARTIFACT_DIR || null,
      schemaPath:
        process.env.D2_COHORT_SCHEMA_PATH ||
        join(
          process.env.D2_CANDIDATE_ROOT || "candidate",
          "tests/fixtures/voice-customer-service/cohort-report.schema.json",
        ),
      candidateRoot: process.env.D2_CANDIDATE_ROOT || "candidate",
    });
    process.stdout.write(`${formatSafeStructuredLog(verdict)}\n`);
    if (!verdict.ok) process.exitCode = 1;
    return;
  }

  if (command === "verify-live-collect") {
    const verdict = evaluateLiveCollectVerdict({
      collectOutcome: process.env.D2_COLLECT_OUTCOME ?? "",
      collectResultPath: process.env.D2_COLLECT_RESULT_PATH || null,
    });
    process.stdout.write(`${formatSafeStructuredLog(verdict)}\n`);
    if (!verdict.ok) process.exitCode = 1;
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
