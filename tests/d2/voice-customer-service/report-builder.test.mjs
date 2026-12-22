import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { D2_CASE_IDS } from "../../../tools/voice-d2-live-provider/offline-contract.mjs";
import { reserveRunBudget } from "../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import { evaluateAllCases } from "../../../tools/voice-d2-live-provider/scenario-evaluator.mjs";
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

// VCS-INTEGRATION-001-DEV: reproduces the exact hosted D2 probe runs
// (50736618075, 50703973620, 50650451487; candidate 06dfb32bc7bb8697c1198f-
// 05a2c0b4bf26706f8d) where every selected non-R01 case reached
// `worker_started` then `session_closed` roughly 15s later with zero
// intervening events -- job-runner.mjs's bounded wait for
// `media_ws_connected` (ari-loopback-leg.mjs) timed out every time, and the
// failure was swallowed into the same generic `no_hosted_evidence` reason
// regardless of case. This fixture de-identifies that real timeline shape
// (same event types/ordering, no candidate- or caller-specific data) and
// verifies the case-results report now attributes a precise, provable
// reason distinguishing "the media leg never connected" from a genuine
// evidence gap after a real session opened -- without ever marking any
// case `pass` or widening a threshold.
test("case-results report attributes a precise reason when worker_started fires but the media leg never reaches session_opened (D2 hosted-run reproduction)", () => {
  const SELECTED = [
    "VA-R01",
    "VA-R03",
    "VA-R05",
    "VA-R06",
    "VA-A01",
    "VA-A02",
    "VA-A04",
    "VA-A05",
  ];
  const staticInspection = {
    va_a01: { ok: true },
    va_a02: { ok: true },
    va_a05: { ok: true, default_unverified_branches: [] },
  };
  const negativeConfigCheck = { ok: true, ready_status_code: 503 };

  // Same shape as timeline.json from the real runs: worker_started then
  // session_closed ~15.2s later for every case that actually began, and
  // nothing for VA-R03 (reserved for same-turn-results.mjs, out of scope).
  const hostedShapeEvents = [
    { case_id: "VA-R05", event_type: "worker_started", elapsed_ms: 18541 },
    { case_id: "VA-R05", event_type: "session_closed", elapsed_ms: 33972 },
    { case_id: "VA-R06", event_type: "worker_started", elapsed_ms: 33972 },
    { case_id: "VA-R06", event_type: "session_closed", elapsed_ms: 49156 },
    { case_id: "VA-A02", event_type: "worker_started", elapsed_ms: 49156 },
    { case_id: "VA-A02", event_type: "session_closed", elapsed_ms: 64395 },
    { case_id: "VA-A04", event_type: "worker_started", elapsed_ms: 64395 },
    { case_id: "VA-A04", event_type: "session_closed", elapsed_ms: 79637 },
    { case_id: "VA-A05", event_type: "worker_started", elapsed_ms: 79637 },
    { case_id: "VA-A05", event_type: "session_closed", elapsed_ms: 94822 },
    { case_id: "VA-A01", event_type: "worker_started", elapsed_ms: 94822 },
    { case_id: "VA-A01", event_type: "session_closed", elapsed_ms: 109984 },
  ];

  const evaluated = evaluateAllCases({
    selectedCases: SELECTED,
    dryRun: false,
    provider: "gemini_live",
    events: hostedShapeEvents,
    apiObservations: [],
    mediaAudioSummaries: {},
    staticInspection,
    negativeConfigCheck,
  });

  const caseResults = buildCaseResultsReport({
    inputs: { candidate_sha: SAMPLE_SHA, cases: SELECTED, dry_run: false },
    evaluatedCases: evaluated,
    executed_at: "2026-12-21T05:40:33.666Z",
  });

  assert.deepEqual(caseResults.summary, {
    total: 8,
    pass: 0,
    fail: 0,
    not_run: 8,
  });
  const byId = Object.fromEntries(
    caseResults.case_results.map((row) => [row.case_id, row]),
  );

  // Every case that reached worker_started but never session_opened now
  // carries the precise, provable reason -- still not_run, never pass.
  for (const caseId of [
    "VA-R05",
    "VA-R06",
    "VA-A01",
    "VA-A02",
    "VA-A04",
    "VA-A05",
  ]) {
    assert.equal(byId[caseId].status, "not_run");
    assert.equal(byId[caseId].reason, "live_session_media_not_connected");
  }

  // VA-R01 keeps its own, pre-existing protocol-boundary reason untouched.
  assert.equal(byId["VA-R01"].status, "not_run");
  assert.equal(
    byId["VA-R01"].reason,
    "provider_protocol_has_no_arguments_delta",
  );
  // VA-R03 is evaluated by same-turn-results.mjs (out of this task's write
  // scope); it genuinely never started here and keeps the generic reason.
  assert.equal(byId["VA-R03"].status, "not_run");
  assert.equal(byId["VA-R03"].reason, "no_hosted_evidence");

  // Contrast: a case that never even reached worker_started keeps the
  // generic reason -- the new reason is never emitted without the specific
  // worker_started-then-no-session_opened evidence that proves it.
  const neverStarted = evaluateAllCases({
    selectedCases: ["VA-A02"],
    dryRun: false,
    provider: "gemini_live",
    events: [],
    apiObservations: [],
    mediaAudioSummaries: {},
    staticInspection,
    negativeConfigCheck,
  });
  assert.equal(neverStarted["VA-A02"].reason, "no_hosted_evidence");

  // Contrast: a case whose media leg DID connect (session_opened present)
  // but still lacks the case-specific evidence keeps the generic
  // no_hosted_evidence reason -- the fix never masks a genuine gap that
  // exists after a real session opened as if it were a media-connect failure.
  const sessionOpenedButNoSetupAck = evaluateAllCases({
    selectedCases: ["VA-A02"],
    dryRun: false,
    provider: "gemini_live",
    events: [
      { case_id: "VA-A02", event_type: "worker_started", elapsed_ms: 10 },
      {
        case_id: "VA-A02",
        event_type: "session_opened",
        elapsed_ms: 20,
        correlation_sha256: "a".repeat(64),
        generation: 1,
      },
      { case_id: "VA-A02", event_type: "session_closed", elapsed_ms: 15020 },
    ],
    apiObservations: [],
    mediaAudioSummaries: {},
    staticInspection,
    negativeConfigCheck,
  });
  assert.equal(sessionOpenedButNoSetupAck["VA-A02"].status, "not_run");
  assert.equal(
    sessionOpenedButNoSetupAck["VA-A02"].reason,
    "no_hosted_evidence",
  );
});
