import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { D2_CASE_IDS } from "../../../tools/voice-d2-live-provider/offline-contract.mjs";
import { reserveRunBudget } from "../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import {
  buildCaseResultsReport,
  buildCohortReport,
  buildManifest,
  loadCohortReportSchema,
  validateAgainstCohortSchema,
  writeVerifiedArtifactBundle,
} from "../../../tools/voice-d2-live-provider/report-builder.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const SCHEMA_PATH = join(
  REPO_ROOT,
  "tests/fixtures/voice-customer-service/cohort-report.schema.json",
);
const SAMPLE_SHA = "2ae74ce396874c9a9fb5306faddda313fc585a8c";
const SAMPLE_PROFILE = {
  provider: "vertex_gemini_live",
  model_version: "gemini-live-2.5-flash-native-audio",
  audio_config_version: "2026-12-12.synthetic.v1:ulaw-8khz-20ms",
  prompt_version: "2026-12-12.synthetic.v1",
  tool_contract_version: "2026-12-07.v1",
  tool_registry_sha256: "a".repeat(64),
};

test("dry-run cohort report strictly conforms to cohort-report.schema.json with synthetic boundaries", () => {
  const schema = loadCohortReportSchema(SCHEMA_PATH);
  const caseResults = buildCaseResultsReport({
    inputs: {
      candidate_sha: SAMPLE_SHA,
      cases: [...D2_CASE_IDS],
      dry_run: true,
    },
    defaultNotRunReason: "dry_run",
  });
  const cohort = buildCohortReport({
    report_id: "voice-d2-dry-run-test",
    candidate_sha: SAMPLE_SHA,
    profile_identity: SAMPLE_PROFILE,
    case_results_report: caseResults,
    executed_synthetic_calls_count: 0,
  });

  const validation = validateAgainstCohortSchema(cohort, schema);
  assert.deepEqual(validation, { ok: true, errors: [] });
  assert.equal(cohort.evidence_class, "live_provider");
  assert.equal(cohort.denominator_integrity.real_human_audio_count, 0);
  assert.equal(cohort.denominator_integrity.synthetic_audio_or_text_count, 0);
  assert.equal(
    cohort.denominator_integrity.unexecuted_or_blocked_tasks_count,
    8,
  );
  assert.equal(cohort.language_strata_breakdown.length, 5);
  assert.ok(
    cohort.language_strata_breakdown.every(
      (s) =>
        s.sample_count === 0 &&
        s.sufficiency_status === "insufficient_not_acquired",
    ),
  );
  assert.equal(cohort.taiwanese_output_evaluation.evaluated, false);
  assert.equal(
    cohort.taiwanese_output_evaluation.taiwanese_speech_output_verified,
    false,
  );
  assert.equal(cohort.metrics.ai_task_completion_rate.rate, null);
});

test("schema validator rejects additionalProperties at root (e.g. case_results or synthetic injected into cohort)", () => {
  const schema = loadCohortReportSchema(SCHEMA_PATH);
  const caseResults = buildCaseResultsReport({
    inputs: {
      candidate_sha: SAMPLE_SHA,
      cases: ["VA-A04"],
      dry_run: true,
    },
    defaultNotRunReason: "dry_run",
  });
  const cohort = buildCohortReport({
    report_id: "voice-d2-negative-schema",
    candidate_sha: SAMPLE_SHA,
    profile_identity: SAMPLE_PROFILE,
    case_results_report: caseResults,
    executed_synthetic_calls_count: 0,
  });

  const polluted = { ...cohort, synthetic: true, case_results: [] };
  const validation = validateAgainstCohortSchema(polluted, schema);
  assert.equal(validation.ok, false);
  assert.ok(
    validation.errors.some((e) => e.includes("additional_property_forbidden")),
  );
});

test("writeVerifiedArtifactBundle writes clean bundle and blocks any artifact failing deny-pattern gate", () => {
  const schema = loadCohortReportSchema(SCHEMA_PATH);
  const tmpDir = mkdtempSync(join(tmpdir(), "voice-d2-bundle-"));
  try {
    const inputs = {
      candidate_sha: SAMPLE_SHA,
      cases: [...D2_CASE_IDS],
      dry_run: true,
    };
    const manifest = buildManifest({
      candidate_sha: SAMPLE_SHA,
      tool_sha: SAMPLE_SHA,
      selected_cases: inputs.cases,
      dry_run: true,
      profile_identity: SAMPLE_PROFILE,
      budget_reservation: reserveRunBudget({
        cases: inputs.cases,
        dry_run: true,
      }),
      iam_preflight: { ok: true },
      schema_check: { ok: true },
    });
    const caseResults = buildCaseResultsReport({
      inputs,
      defaultNotRunReason: "dry_run",
    });
    const cohortReport = buildCohortReport({
      report_id: "voice-d2-bundle-ok",
      candidate_sha: SAMPLE_SHA,
      profile_identity: SAMPLE_PROFILE,
      case_results_report: caseResults,
      executed_synthetic_calls_count: 0,
    });

    const cleanWrite = writeVerifiedArtifactBundle({
      outDir: join(tmpDir, "clean"),
      manifest,
      caseResults,
      cohortReport,
      timeline: [
        {
          case_id: "VA-A04",
          event_type: "worker_started",
          elapsed_ms: 120,
        },
      ],
      callerMatrix: { ok: true },
      cohortSchema: schema,
    });
    assert.equal(cleanWrite.ok, true);
    const savedCohort = JSON.parse(
      readFileSync(join(tmpDir, "clean", "cohort-report.json"), "utf8"),
    );
    assert.equal(savedCohort.candidate_sha, SAMPLE_SHA);

    const leakedWrite = writeVerifiedArtifactBundle({
      outDir: join(tmpDir, "leaked"),
      manifest: {
        ...manifest,
        run_url: "Bearer ya29.leaked_token_should_block_publish",
      },
      caseResults,
      cohortReport,
      timeline: [],
      callerMatrix: {},
      cohortSchema: schema,
    });
    assert.equal(leakedWrite.ok, false);
    assert.equal(leakedWrite.files["manifest.json"].published, false);
    assert.equal(
      leakedWrite.files["manifest.json"].reason,
      "privacy_deny_pattern_blocked",
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
