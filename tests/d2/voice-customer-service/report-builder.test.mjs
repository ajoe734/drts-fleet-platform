import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { D2_CASE_IDS } from "../../../tools/voice-d2-live-provider/offline-contract.mjs";
import { reserveRunBudget } from "../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import { createApiObserverCore } from "../../../tools/voice-d2-live-provider/api-observer-proxy.mjs";
import { AriLoopbackProtocolCore } from "../../../tools/voice-d2-live-provider/ari-loopback-leg.mjs";
import { evaluateAllCases } from "../../../tools/voice-d2-live-provider/scenario-evaluator.mjs";
import { createLiveObservationBridge } from "../../../tools/voice-d2-live-provider/live-observation-bridge.mjs";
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

// Exact shape of timeline.json from the real hosted run (50736618075,
// artifact 17409744682): the one-time negative-config check fired from
// bridge.onWorkerStarted (NOT a retry -- it fires once, immediately, from
// onWorkerStarted, before the per-case loop even starts), then
// worker_started -> session_closed ~15.2s later for every one of the 7
// non-R01 cases including VA-R03, which genuinely started and closed in
// the real run too (previously omitted here, which is what let the
// evaluator's generic same-turn "no_hosted_evidence" go unnoticed -- see
// the VA-R03 branch below).
const HOSTED_SHAPE_EVENTS = [
  {
    case_id: "VA-A04",
    event_type: "configuration_rejected",
    elapsed_ms: 3289,
  },
  { case_id: "VA-R03", event_type: "worker_started", elapsed_ms: 3292 },
  { case_id: "VA-R03", event_type: "session_closed", elapsed_ms: 18540 },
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

// VCS-INTEGRATION-001-DEV: reproduces the exact hosted D2 probe run
// 50736618075 (artifact 17409744682; candidate
// 06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d) -- the only one of the 3 cited
// historical runs (50736618075, 50703973620, 50650451487) whose
// `timeline.json` actually contains any events at all -- where every
// selected non-R01 case reached `worker_started` then `session_closed`
// roughly 15s later with zero intervening events, job-runner.mjs's bounded
// wait for `media_ws_connected` (ari-loopback-leg.mjs) timed out every
// time, and the failure was swallowed into the same generic
// `no_hosted_evidence` reason regardless of case. The other two cited runs
// (50703973620, 50650451487) recorded `timeline.json: {event_count:0,
// events:[]}` -- literally zero events, including no one-time
// `configuration_rejected` marker despite both selecting VA-A04 under the
// same ready_status_code:503 negative-config condition -- so they never
// even reached `bridge.onWorkerStarted`; this fixture does not claim to
// reproduce them (see the contrast test below and
// `.local/VCS-INTEGRATION-001-DEV/delivery-evidence.md` §1 for why those
// two runs' failure boundary cannot be determined from this evidence).
// This fixture de-identifies the third run's real timeline shape (same
// event types/ordering, no candidate- or caller-specific data) and verifies
// the case-results report now attributes a precise, provable reason
// distinguishing "the media leg never connected" from a genuine evidence
// gap after a real session opened -- without ever marking any case `pass`
// or widening a threshold.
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

  const evaluated = evaluateAllCases({
    selectedCases: SELECTED,
    dryRun: false,
    provider: "gemini_live",
    events: HOSTED_SHAPE_EVENTS,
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

  // Every one of the 7 non-R01 cases -- including VA-R03, evaluated by
  // same-turn-results.mjs (out of this task's write scope) but refined here
  // in scenario-evaluator.mjs's own VA-R03 branch -- reached worker_started
  // but never session_opened, and now carries the precise, provable reason;
  // still not_run, never pass.
  for (const caseId of [
    "VA-R03",
    "VA-R05",
    "VA-R06",
    "VA-A01",
    "VA-A02",
    "VA-A04",
    "VA-A05",
  ]) {
    assert.equal(byId[caseId].status, "not_run");
    // No admission record accompanies this timeline, so none is claimed.
    assert.equal(byId[caseId].reason, "media_not_connected_admission_unknown");
  }

  // VA-R01 keeps its own, pre-existing protocol-boundary reason untouched.
  assert.equal(byId["VA-R01"].status, "not_run");
  assert.equal(
    byId["VA-R01"].reason,
    "provider_protocol_has_no_arguments_delta",
  );

  // Per-case observed_events_count regression (Codex round-3, F2): the real
  // run 50736618075's case-results.json records exactly these counts (read
  // directly from
  // .local/vcs-integration-001-dev/evidence/artifact-17409744682/case-results.json),
  // and the report built from this de-identified fixture must match them --
  // VA-R01 saw no events of its own (0), VA-A04 saw its own worker_started +
  // session_closed plus the one-time configuration_rejected marker (3), and
  // every other non-R01 case saw exactly worker_started + session_closed (2).
  assert.deepEqual(
    Object.fromEntries(
      caseResults.case_results.map((row) => [
        row.case_id,
        row.observed_events_count,
      ]),
    ),
    {
      "VA-R01": 0,
      "VA-R03": 2,
      "VA-R05": 2,
      "VA-R06": 2,
      "VA-A01": 2,
      "VA-A02": 2,
      "VA-A04": 3,
      "VA-A05": 2,
    },
  );

  // The one-time VA-A04 configuration_rejected marker (bridge.onWorkerStarted's
  // own negative-config check, fired exactly once -- never a retry) does not
  // get in the way of attributing VA-A04's own later media-leg gap.
  assert.equal(
    HOSTED_SHAPE_EVENTS.filter(
      (e) =>
        e.case_id === "VA-A04" && e.event_type === "configuration_rejected",
    ).length,
    1,
  );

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

  // Contrast (Codex round-3, F2/F3): replays the real empty timelines of the
  // other 2 cited hosted runs (50650451487, 50703973620) -- both
  // `timeline.json: {event_count:0, events:[]}`, confirmed by reading each
  // artifact directly -- across all 8 selected cases. Unlike the third run
  // above, no case here ever saw a single event (not even VA-A04's one-time
  // configuration_rejected marker, despite the same
  // negativeConfigCheck.ready_status_code:503 condition being present in
  // both of those runs' manifests), so every non-R01 case keeps the generic
  // `no_hosted_evidence` reason with observed_events_count 0 -- a
  // media-not-connected reason must never be emitted without the third run's
  // specific worker_started-then-no-session_opened evidence.
  const emptyTimelineAllCases = evaluateAllCases({
    selectedCases: SELECTED,
    dryRun: false,
    provider: "gemini_live",
    events: [],
    apiObservations: [],
    mediaAudioSummaries: {},
    staticInspection,
    negativeConfigCheck,
  });
  const emptyTimelineCaseResults = buildCaseResultsReport({
    inputs: { candidate_sha: SAMPLE_SHA, cases: SELECTED, dry_run: false },
    evaluatedCases: emptyTimelineAllCases,
    executed_at: "2026-12-20T00:00:00.000Z",
  });
  assert.deepEqual(emptyTimelineCaseResults.summary, {
    total: 8,
    pass: 0,
    fail: 0,
    not_run: 8,
  });
  const emptyByIdCount = Object.fromEntries(
    emptyTimelineCaseResults.case_results.map((row) => [
      row.case_id,
      row.observed_events_count,
    ]),
  );
  assert.deepEqual(emptyByIdCount, {
    "VA-R01": 0,
    "VA-R03": 0,
    "VA-R05": 0,
    "VA-R06": 0,
    "VA-A01": 0,
    "VA-A02": 0,
    "VA-A04": 0,
    "VA-A05": 0,
  });
  const emptyByIdReason = Object.fromEntries(
    emptyTimelineCaseResults.case_results.map((row) => [
      row.case_id,
      row.reason,
    ]),
  );
  assert.equal(
    emptyByIdReason["VA-R01"],
    "provider_protocol_has_no_arguments_delta",
  );
  for (const caseId of [
    "VA-R03",
    "VA-R05",
    "VA-R06",
    "VA-A01",
    "VA-A02",
    "VA-A04",
    "VA-A05",
  ]) {
    assert.equal(emptyByIdReason[caseId], "no_hosted_evidence");
  }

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

// VCS-INTEGRATION-001-DEV round 2 (Codex F1): job-runner.mjs's per-case loop
// calls `bridge.beginCase(caseId)` BEFORE fetching/synthesizing caller audio
// -- a missing TTS token or synthesis failure takes the
// `fixtureStatus[caseId] = "fixture_unavailable"` + `bridge.endCase(caseId)`
// + `continue` path WITHOUT ever calling
// `ariServer.core.triggerSyntheticInboundCall()` or `bridge.onSessionClosed`.
// Before this fix, that produced the exact same `worker_started`-then-
// nothing shape as a genuine media-connect timeout, so the previous
// `sessionMediaNotConnectedReason(hasEvent)` (worker_started && !session_
// opened) falsely reported a media-not-connected reason for a call that was
// never attempted at all. This reproduces that exact bridge
// sequence (real `createLiveObservationBridge`, not a hand-built fixture)
// and asserts the fix distinguishes it.
test("case-results report attributes fixture_unavailable, never a media-not-connected reason, for a call whose own caller-audio fixture was never ready", () => {
  const staticInspection = {
    va_a01: { ok: true },
    va_a02: { ok: true },
    va_a05: { ok: true, default_unverified_branches: [] },
  };
  const negativeConfigCheck = { ok: true, ready_status_code: 503 };
  const FIXTURE_UNAVAILABLE_CASES = ["VA-A01", "VA-A02", "VA-A04", "VA-A05"];

  const bridge = createLiveObservationBridge({
    startedAtMs: 0,
    now: () => 1_000,
  });
  bridge.onWorkerStarted({ selectedCases: FIXTURE_UNAVAILABLE_CASES });
  const fixtureStatus = {};
  for (const caseId of FIXTURE_UNAVAILABLE_CASES) {
    bridge.beginCase(caseId);
    fixtureStatus[caseId] = "fixture_unavailable";
    bridge.endCase(caseId);
  }

  // Confirms this reproduction matches the real code path: the bridge never
  // reached onSessionClosed for any of these cases (only beginCase/endCase
  // ran), so the only events it ever recorded are worker_started.
  const events = bridge.getState().evaluationEvents;
  assert.equal(events.length, FIXTURE_UNAVAILABLE_CASES.length);
  assert.ok(events.every((e) => e.event_type === "worker_started"));

  const evaluated = evaluateAllCases({
    selectedCases: FIXTURE_UNAVAILABLE_CASES,
    dryRun: false,
    provider: "gemini_live",
    events,
    apiObservations: [],
    mediaAudioSummaries: {},
    staticInspection,
    negativeConfigCheck,
    fixtureStatus,
  });

  const caseResults = buildCaseResultsReport({
    inputs: {
      candidate_sha: SAMPLE_SHA,
      cases: FIXTURE_UNAVAILABLE_CASES,
      dry_run: false,
    },
    evaluatedCases: evaluated,
    executed_at: "2026-12-22T00:00:00.000Z",
  });
  const byId = Object.fromEntries(
    caseResults.case_results.map((row) => [row.case_id, row]),
  );

  for (const caseId of FIXTURE_UNAVAILABLE_CASES) {
    assert.equal(byId[caseId].status, "not_run");
    assert.equal(byId[caseId].reason, "fixture_unavailable");
  }
});

const DNIS = "synthetic-dnis-001";
const ANI = "0912345678";
const SESSION = "session-synthetic-1";
const TOKEN = "synthetic-call-authority-token";

/** apps/api's error envelope (toApiErrorEnvelope), carrying what a receipt must not. */
const refusal = (status, code) => ({
  status,
  body: {
    error: {
      code,
      message: `refused ${DNIS} for ${ANI}`,
      details: { dnis: DNIS, token: TOKEN },
      retryable: false,
    },
  },
});
const admitted = {
  status: 201,
  body: { data: { session_id: SESSION, call_authority_token: TOKEN } },
};

const NEVER_ASKED = "never_asked";
const NEVER_ANSWERED = "never_answered";
const UNREACHABLE = "unreachable";

/**
 * Replays run 50736618075's seven calls through the real proxy, loopback ARI
 * core and bridge on that run's own clock, giving each call its own admission
 * answer, or one of the three ways of getting none.
 */
async function replayHostedRun(answers) {
  let clock = 0;
  const bridge = createLiveObservationBridge({
    startedAtMs: 0,
    now: () => clock,
  });
  const ari = new AriLoopbackProtocolCore({
    ariUsername: "d2user",
    ariPassword: "d2-loopback-credential",
    stasisAppName: "drts-voice-d2",
    carrierEndpointName: "drts-d2-trunk",
  });
  ari.on("observation", (row) => bridge.onAriObservation(row));
  ari.eventListeners.add(() => {});
  let answer;
  const proxy = createApiObserverCore({
    upstreamBaseUrl: "https://upstream.example.invalid",
    expectedCandidateSha: SAMPLE_SHA,
    onRequest: (row) => bridge.onApiRequest(row),
    onObservation: (row) => bridge.onApiObservation(row),
    fetchImpl: async () => {
      if (answer === UNREACHABLE) throw new Error(`ECONNREFUSED ${ANI}`);
      if (answer === NEVER_ANSWERED) return new Promise(() => {});
      const { status, body, sha = SAMPLE_SHA } = answer;
      return new Response(JSON.stringify(body), {
        status,
        headers: sha ? { "x-drts-candidate-sha": sha } : {},
      });
    },
  });
  const selectedCases = ["VA-R01", ...Object.keys(answers)];
  const negativeConfigCheck = { ok: true, ready_status_code: 503 };
  clock = HOSTED_SHAPE_EVENTS[0].elapsed_ms;
  bridge.onWorkerStarted({ selectedCases, negativeConfigCheck });

  const workerReceived = {};
  for (const [caseId, caseAnswer] of Object.entries(answers)) {
    const [started, closed] = HOSTED_SHAPE_EVENTS.filter(
      (event) =>
        event.case_id === caseId &&
        event.event_type !== "configuration_rejected",
    );
    clock = started.elapsed_ms;
    bridge.beginCase(caseId);
    proxy.setActiveCase(caseId);
    const { channelId } = ari.triggerSyntheticInboundCall({
      dnis: DNIS,
      ani: ANI,
    });
    if (caseAnswer !== NEVER_ASKED) {
      answer = caseAnswer;
      const response = proxy.handleRequest({
        method: "POST",
        url: "/api/callcenter/voice/pbx/admissions",
        headers: { authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({
          providerAccountId: "drts-d2-trunk",
          dnis: DNIS,
          providerCallId: channelId,
          assertedCallerPhone: ANI,
        }),
      });
      if (caseAnswer !== NEVER_ANSWERED) {
        workerReceived[caseId] = await response;
      }
    }
    clock = closed.elapsed_ms;
    bridge.onCaseFailure({ caseId, code: "media_ws_timeout" });
    ari.hangupSyntheticCall(channelId);
    proxy.setActiveCase(null);
    bridge.onSessionClosed({ caseId });
    bridge.endCase(caseId);
  }

  const state = bridge.getState();
  const report = buildCaseResultsReport({
    inputs: { candidate_sha: SAMPLE_SHA, cases: selectedCases, dry_run: false },
    evaluatedCases: evaluateAllCases({
      selectedCases,
      dryRun: false,
      provider: "gemini_live",
      events: state.evaluationEvents,
      apiObservations: state.apiObservations,
      mediaAudioSummaries: state.mediaAudioSummaries,
      staticInspection: {
        va_a01: { ok: true },
        va_a02: { ok: true },
        va_a05: { ok: true, default_unverified_branches: [] },
      },
      negativeConfigCheck,
      mediaAttachStages: state.mediaAttachStages,
    }),
    executed_at: "2026-12-21T05:40:33.666Z",
  });
  // What the real run recorded cannot tell these admissions apart.
  assert.deepEqual(state.timeline, HOSTED_SHAPE_EVENTS);
  assert.deepEqual(report.summary, { total: 8, pass: 0, fail: 0, not_run: 8 });
  const published = JSON.stringify([report, state.apiObservations]);
  for (const secret of [DNIS, ANI, SESSION, TOKEN, "refused", "d2-loopback"]) {
    assert.equal(published.includes(secret), false, secret);
  }
  return {
    workerReceived,
    admissions: Object.fromEntries(
      report.case_results
        .filter((row) => row.case_id !== "VA-R01")
        .map((row) => {
          const { outcome, status_code, error_code } = row.subchecks.find(
            (check) => check.name === "media_attach_stage_admission",
          );
          return [
            row.case_id,
            [row.reason, outcome, status_code, error_code].filter(Boolean),
          ];
        }),
    ),
  };
}

test("run 50736618075's timeline with each refused admission: case-results names the API's own error code", async () => {
  const answers = {
    "VA-R03": refusal(403, "VOICE_PBX_INVALID_ACTOR"),
    "VA-R05": refusal(403, "VOICE_LINE_NOT_BOUND"),
    "VA-R06": refusal(403, "VOICE_SCOPE_DENIED"),
    "VA-A02": refusal(409, "VOICE_PBX_IDEMPOTENCY_KEY_MISMATCH"),
    "VA-A04": refusal(409, "VOICE_PBX_ROUTE_PROFILE_NOT_PUBLISHED"),
    // None of these is a code: free text, and a phone number in its place.
    "VA-A05": refusal(403, `line ${DNIS} refused`),
    "VA-A01": refusal(500, ANI),
  };
  const { admissions, workerReceived } = await replayHostedRun(answers);
  const refused = (...detail) => [
    "admission_http_error",
    "http_error",
    ...detail,
  ];
  assert.deepEqual(admissions, {
    "VA-R03": refused(403, "VOICE_PBX_INVALID_ACTOR"),
    "VA-R05": refused(403, "VOICE_LINE_NOT_BOUND"),
    "VA-R06": refused(403, "VOICE_SCOPE_DENIED"),
    "VA-A02": refused(409, "VOICE_PBX_IDEMPOTENCY_KEY_MISMATCH"),
    "VA-A04": refused(409, "VOICE_PBX_ROUTE_PROFILE_NOT_PUBLISHED"),
    "VA-A05": refused(403),
    "VA-A01": refused(500),
  });
  // The worker still gets the refusal exactly as the API wrote it.
  for (const [caseId, { status, body }] of Object.entries(answers)) {
    assert.equal(workerReceived[caseId].statusCode, status);
    assert.deepEqual(
      workerReceived[caseId].body,
      Buffer.from(JSON.stringify(body)),
    );
  }
});

test("run 50736618075's timeline with every other way to miss the media: each has its own reason", async () => {
  const { admissions } = await replayHostedRun({
    "VA-R03": NEVER_ASKED,
    "VA-R05": NEVER_ANSWERED,
    "VA-R06": UNREACHABLE,
    "VA-A02": { ...refusal(403, "VOICE_SCOPE_DENIED"), sha: "b".repeat(40) },
    "VA-A04": { ...refusal(403, "VOICE_SCOPE_DENIED"), sha: null },
    "VA-A05": refusal(403, "VOICE_SCOPE_DENIED"),
    "VA-A01": admitted,
  });
  // Another version's error code would describe that version, not this one.
  assert.deepEqual(admissions, {
    "VA-R03": ["admission_not_sent"],
    "VA-R05": ["admission_no_response_observed", "no_response_observed"],
    "VA-R06": ["admission_upstream_unreachable", "upstream_unreachable"],
    "VA-A02": [
      "admission_candidate_version_mismatch",
      "candidate_version_mismatch",
      403,
    ],
    "VA-A04": [
      "admission_candidate_version_absent",
      "candidate_version_absent",
      403,
    ],
    "VA-A05": ["admission_http_error", "http_error", 403, "VOICE_SCOPE_DENIED"],
    "VA-A01": ["admitted_media_not_connected", "accepted", 201],
  });
  const reasons = Object.values(admissions).map(([reason]) => reason);
  assert.equal(new Set(reasons).size, reasons.length);
});
