import { evaluateSameTurnResults } from "./same-turn-results.mjs";
import { PREPARED_CASE_IDS } from "./prepared-case-requirements.mjs";
import { evaluatePreparedCase } from "./prepared-case-caller.mjs";
import { D2_CASE_IDS } from "./offline-contract.mjs";

const CALL_DIGEST = /^[0-9a-f]{64}$/;
const isCallDigest = (value) =>
  typeof value === "string" && CALL_DIGEST.test(value);

// VA-R01 (OpenAI) requires honest, single-call evidence: argument_delta ->
// arguments_complete -> tool_dispatched -> api_response_received ->
// tool_result_sent, all tied to the SAME provider call.
//
// The provider's own wire-level stages (argument_delta, arguments_complete,
// tool_result_sent -- native-provider-observation.ts) carry call_id_sha256,
// connection_sha256, and (on arguments_complete/tool_result_sent) tool_name
// and provider_turn_sha256 directly; those three stages are grouped and
// cross-checked on those fields.
//
// tool_dispatched and api_response_received are a DIFFERENT source
// (live-observation-bridge.mjs onApiRequest/onApiObservation) and NEVER
// carry call_id_sha256, connection_sha256 or tool_name -- only a
// correlation_sha256 (the request's call_id_sha256, or a session-scoped
// fallback when no call id was present) and a generation number. Treating
// that correlation as call proof on its own would let a session-scoped
// fallback masquerade as a specific call, so these two markers are bound to
// a call ONLY through the apiObservations entry that already proved the
// formal backend dispatch: correlation_sha256 must equal that entry's own
// call_id_sha256, and generation must match it too.
//
// The apiObservations tool_execution record itself (case_id + call_id_sha256
// + tool_name match exactly; a 2xx status_code with a non-failure outcome)
// is the sole authority that the call was actually dispatched -- the
// timeline's tool_dispatched/api_response_received markers only prove WHEN,
// relative to the provider wire stages, that dispatch was witnessed. A call
// group with no matching apiObservations entry (or only a failed/duplicated
// one, or duplicated bridge markers) must never pass.
//
// A global findIndex across the whole case let four unrelated calls splice
// into a fake pass; this groups provider-wire events by call identity first.
// It scans ALL call groups before deciding: a witnessed violation
// (contamination, order violation, or a failed/duplicated/unbound API
// dispatch) in ANY group fails the whole case even when a different call in
// the same case has a clean, bound pass -- a parallel successful call must
// never mask a witnessed violation, and a violation is checked (and can fail
// the case) even when that call's provider-side timeline is otherwise
// incomplete (e.g. missing tool_result_sent), so a missing final stage can
// never mask an already-witnessed dispatch failure. This is a dedicated
// algorithm for VA-R01's single-call lifecycle and must not be confused with
// evaluateSameTurnResults' VA-R03 cross-call same-turn match, which compares
// provider_turn_sha256 only within the provider's own wire events -- not
// against apiObservations' provider_turn_sha256, which the backend API hashes
// from a different raw input and is never byte-comparable to the provider's
// connection-scoped turn digest.
const PROVIDER_CALL_STAGES = new Set([
  "argument_delta",
  "arguments_complete",
  "tool_result_sent",
]);
const DEDUPE_SENSITIVE_PROVIDER_STAGES = [
  "arguments_complete",
  "tool_result_sent",
];

const SUCCESSFUL_DISPATCH_OUTCOMES = new Set([
  "ok",
  "accepted",
  "pending",
  "needs_input",
  "completed",
  "succeeded",
]);

function isSuccessfulDispatchObservation(obs) {
  return (
    typeof obs.status_code === "number" &&
    obs.status_code >= 200 &&
    obs.status_code < 300 &&
    SUCCESSFUL_DISPATCH_OUTCOMES.has(obs.outcome)
  );
}

// Strict equality on every field: an apiObservations tool_execution record
// only proves THIS call was formally dispatched when it names the same case,
// call AND tool. Treating an undefined field on either side as a wildcard
// would let an API observation for a different tool silently satisfy the
// binding.
function matchesApiObservation(obs, { caseId, callId, toolName }) {
  return (
    obs &&
    obs.kind === "tool_execution" &&
    obs.case_id === caseId &&
    obs.call_id_sha256 === callId &&
    obs.tool_name === toolName
  );
}

function sameOptionalGeneration(a, b) {
  if (a === undefined && b === undefined) return true;
  return typeof a === "number" && typeof b === "number" && a === b;
}

// live-observation-bridge.mjs's onApiRequest/onApiObservation only ever stamp
// `correlation_sha256` and `generation` on tool_dispatched/api_response_received
// -- never call_id_sha256. A bridge marker is bound to the call ONLY when its
// correlation_sha256 equals the apiObservations entry's own call_id_sha256
// (the authoritative identity) and its generation matches that entry's
// generation.
function matchesBridgeMarker(event, eventType, { callId, generation }) {
  return (
    event.event_type === eventType &&
    event.correlation_sha256 === callId &&
    sameOptionalGeneration(event.generation, generation)
  );
}

function evaluateArgumentDispatchBinding(
  caseId,
  caseEvents,
  apiObservations = [],
) {
  const evidenceRefs = [`timeline.json#${caseId}`];
  function verdict(status, reason, subchecks) {
    return {
      status,
      reason,
      subchecks,
      evidence_refs: status === "not_run" ? [] : evidenceRefs,
      observed_events_count: caseEvents.length,
    };
  }

  const byCall = new Map();
  caseEvents.forEach((event, index) => {
    if (!PROVIDER_CALL_STAGES.has(event.event_type)) return;
    if (!isCallDigest(event.call_id_sha256)) return;
    const bucket = byCall.get(event.call_id_sha256) ?? [];
    bucket.push({ event, index });
    byCall.set(event.call_id_sha256, bucket);
  });

  const indexedEvents = caseEvents.map((event, index) => ({ event, index }));

  const anyCorrelatedEvidence = byCall.size > 0;
  let sawOrderViolation = false;
  let sawContamination = false;
  let sawApiDispatchViolation = false;
  let validPassGroup = false;

  for (const [callId, rows] of byCall.entries()) {
    const stageCounts = new Map();
    for (const { event } of rows) {
      stageCounts.set(
        event.event_type,
        (stageCounts.get(event.event_type) ?? 0) + 1,
      );
    }
    const hasDuplicateStage = DEDUPE_SENSITIVE_PROVIDER_STAGES.some(
      (stage) => (stageCounts.get(stage) ?? 0) > 1,
    );

    const connectionIds = new Set(
      rows
        .map(({ event }) => event.connection_sha256)
        .filter((v) => v !== undefined),
    );
    const toolNames = new Set(
      rows.map(({ event }) => event.tool_name).filter((v) => v !== undefined),
    );
    const turnIds = new Set(
      rows
        .map(({ event }) => event.provider_turn_sha256)
        .filter((v) => v !== undefined),
    );
    const inconsistentContext =
      connectionIds.size > 1 || toolNames.size > 1 || turnIds.size > 1;

    if (hasDuplicateStage || inconsistentContext) {
      sawContamination = true;
      continue;
    }

    // Stripping connection/tool/turn down to nothing but the shared call
    // digest is not honest correlation -- it stays unverified rather than
    // passing on bare call-identity alone.
    const missingRequiredContext =
      connectionIds.size === 0 || toolNames.size === 0 || turnIds.size === 0;
    if (missingRequiredContext) continue;

    const deltaIndexes = rows
      .filter(({ event }) => event.event_type === "argument_delta")
      .map(({ index }) => index);
    const completeRow = rows.find(
      ({ event }) => event.event_type === "arguments_complete",
    );
    const resultRow = rows.find(
      ({ event }) => event.event_type === "tool_result_sent",
    );

    // Every delta chunk must precede arguments_complete, not just the
    // earliest one -- a delta that arrives again later is a witnessed
    // re-ordering, not harmless streaming noise. Checked as soon as
    // arguments_complete is known, independent of whether the dispatch/
    // response/result stages ever arrive.
    if (
      completeRow &&
      deltaIndexes.some((index) => index >= completeRow.index)
    ) {
      sawOrderViolation = true;
      continue;
    }

    const [toolName] = toolNames;

    // Bind to the authoritative apiObservations record first, independent of
    // whether this call's provider-side timeline is otherwise complete, so a
    // witnessed dispatch failure/duplicate is never masked by a missing
    // tool_result_sent.
    const matchedApi = apiObservations.filter((obs) =>
      matchesApiObservation(obs, { caseId, callId, toolName }),
    );
    const successfulApi = matchedApi.filter(isSuccessfulDispatchObservation);
    const failedApi = matchedApi.filter(
      (obs) => !isSuccessfulDispatchObservation(obs),
    );

    if (failedApi.length > 0 || successfulApi.length > 1) {
      // A failed/rejected dispatch for this exact call contradicts a
      // timeline that claims tool_result_sent, and a duplicated successful
      // dispatch for one call is itself a witnessed violation -- neither may
      // be masked by treating the call group as simply "not_run".
      sawApiDispatchViolation = true;
      continue;
    }
    if (successfulApi.length !== 1) {
      // Zero matches: no bound API dispatch evidence for this call yet. Not
      // a witnessed violation by itself -- falls through to not_run unless
      // another group in this case supplies one.
      continue;
    }
    const obs = successfulApi[0];

    // Bind the bridge's own tool_dispatched/api_response_received timeline
    // markers to this exact apiObservations entry via correlation_sha256 +
    // generation (see matchesBridgeMarker). Duplicated markers for the same
    // call are themselves a witnessed violation; zero of either just means
    // the formal dispatch is bound but not yet witnessed on the timeline.
    const dispatchMatches = indexedEvents.filter(({ event }) =>
      matchesBridgeMarker(event, "tool_dispatched", {
        callId,
        generation: obs.generation,
      }),
    );
    const responseMatches = indexedEvents.filter(({ event }) =>
      matchesBridgeMarker(event, "api_response_received", {
        callId,
        generation: obs.generation,
      }),
    );

    if (dispatchMatches.length > 1 || responseMatches.length > 1) {
      sawApiDispatchViolation = true;
      continue;
    }
    if (dispatchMatches.length === 0 || responseMatches.length === 0) {
      continue;
    }
    const dispatchRow = dispatchMatches[0];
    const responseRow = responseMatches[0];

    if (!completeRow || !resultRow) {
      // Dispatch is bound and witnessed, but the provider side of this call
      // is not yet fully bracketed -- stays unverified for now.
      continue;
    }

    const orderedOk =
      completeRow.index < dispatchRow.index &&
      dispatchRow.index < responseRow.index &&
      responseRow.index < resultRow.index;

    if (!orderedOk) {
      sawOrderViolation = true;
      continue;
    }

    validPassGroup = true;
  }

  if (sawContamination || sawOrderViolation || sawApiDispatchViolation) {
    const reason = sawContamination
      ? "cross_connection_or_tool_call_identity_conflict"
      : sawOrderViolation
        ? "tool_dispatched_before_arguments_complete_or_result_before_dispatch"
        : "api_dispatch_observation_failed_duplicated_or_unbound_for_call";
    return verdict("fail", reason, [
      { name: "same_call_identity_across_stages", passed: !sawContamination },
      { name: "correct_dispatch_order", passed: !sawOrderViolation },
      {
        name: "bound_successful_api_dispatch_observation",
        passed: !sawApiDispatchViolation,
      },
    ]);
  }

  if (validPassGroup) {
    return verdict(
      "pass",
      "verified_single_call_argument_delta_gate_before_dispatch_and_result",
      [
        { name: "same_call_identity_across_stages", passed: true },
        { name: "consistent_connection_and_tool", passed: true },
        { name: "argument_delta_precedes_complete", passed: true },
        { name: "arguments_complete_precedes_dispatch", passed: true },
        { name: "tool_dispatched_precedes_api_response", passed: true },
        { name: "api_response_precedes_result", passed: true },
        {
          name: "bound_successful_api_dispatch_observation",
          passed: true,
        },
      ],
    );
  }

  return verdict("not_run", "no_hosted_evidence", [
    {
      name: "single_call_argument_delta_through_result_observed",
      passed: false,
    },
    {
      name: "call_identity_correlation_present",
      passed: anyCorrelatedEvidence,
    },
  ]);
}

/**
 * Pure, deterministic evaluator for the 8 VCS-INTEGRATION-001 D2 cases.
 *
 * Strict honesty rules (per design §3 and Codex2 review):
 * - VA-R01: Gemini Live receives complete functionCalls[].args with no
 *   arguments-delta stream; when provider is gemini_live, MUST return
 *   status="not_run", reason="provider_protocol_has_no_arguments_delta".
 *   Network packet fragmentation NEVER counts as arguments-delta.
 * - VA-R03: Requires real provider same-turn get_booking + search_service_knowledge,
 *   reverse-order API completion (fast before slow), original call IDs preserved,
 *   each sent once. Missing two same-turn calls -> not_run.
 * - VA-R05: Requires genuine API accepted/pending operation, caller barge-in,
 *   output_fenced, and delayed terminal_receipt_observed back to same session.
 *   Missing pending fixture/readback -> not_run.
 * - VA-R06: Requires provider disconnect on isolated receipt+expired-proposal
 *   session and formal runtime self-recovery (generation+1, snapshot_loaded,
 *   proposal_revalidated, stale_generation_rejected). Harness NEVER calls
 *   reconnect() itself. If formal runtime closes without reconnecting -> FAIL.
 * - VA-A01: Static source scan alone is NEVER pass; requires hosted boot trace.
 * - VA-A02: 19-tool schema/catalog/handler matrix + live provider_setup_acknowledged.
 * - VA-A04: Unmodified main boot + live provider tool->API/DB->audible output +
 *   handoff subscription + negative subprocess check (missing provider config ->
 *   unavailable / HTTP 503, no fixture fallback).
 * - VA-A05: A/B/C/D/E formal caller matrix + isolated fixture API/DB receipts,
 *   explicitly listing unverified branches (never conflating synthetic leg with PSTN).
 */
export function evaluateAllCases({
  selectedCases,
  dryRun = true,
  provider = "gemini_live",
  events = [],
  apiObservations = [],
  mediaAudioSummaries = {},
  staticInspection = {},
  negativeConfigCheck = null,
  fixtureStatus = {},
}) {
  const selectedSet = new Set(selectedCases);
  const results = {};

  for (const caseId of [
    ...D2_CASE_IDS,
    ...PREPARED_CASE_IDS.filter((id) => selectedSet.has(id)),
  ]) {
    if (!selectedSet.has(caseId)) {
      results[caseId] = {
        status: "not_run",
        reason: "not_selected",
        subchecks: [],
        evidence_refs: [],
        observed_events_count: 0,
      };
      continue;
    }

    if (dryRun) {
      results[caseId] = {
        status: "not_run",
        reason: "dry_run",
        subchecks: [
          {
            name: "dry_run_no_provider_session",
            passed: true,
          },
        ],
        evidence_refs: [],
        observed_events_count: 0,
      };
      continue;
    }

    const caseEvents = events.filter((e) => e.case_id === caseId);
    const hasEvent = (type) => caseEvents.some((e) => e.event_type === type);

    if (PREPARED_CASE_IDS.includes(caseId)) {
      results[caseId] = evaluatePreparedCase(
        caseId,
        caseEvents,
        apiObservations,
        fixtureStatus[caseId],
      );
      continue;
    }

    if (caseId === "VA-R01") {
      if (provider === "gemini_live") {
        results[caseId] = {
          status: "not_run",
          reason: "provider_protocol_has_no_arguments_delta",
          subchecks: [
            {
              name: "gemini_live_no_arguments_delta_protocol_boundary",
              passed: false,
            },
          ],
          evidence_refs: ["timeline.json#VA-R01"],
          observed_events_count: caseEvents.length,
        };
        continue;
      }

      results[caseId] = evaluateArgumentDispatchBinding(
        caseId,
        caseEvents,
        apiObservations,
      );
      continue;
    }

    if (caseId === "VA-R03") {
      results[caseId] = evaluateSameTurnResults(caseEvents, apiObservations);
      continue;
    }

    if (caseId === "VA-R05") {
      if (fixtureStatus["VA-R05"] === "fixture_unavailable") {
        results[caseId] = {
          status: "not_run",
          reason: "fixture_unavailable",
          subchecks: [],
          evidence_refs: ["timeline.json#VA-R05"],
          observed_events_count: caseEvents.length,
        };
        continue;
      }
      const accepted = hasEvent("operation_accepted");
      const interrupted = hasEvent("caller_interrupted");
      const fenced = hasEvent("output_fenced");
      const terminal = hasEvent("terminal_receipt_observed");
      if (!accepted) {
        results[caseId] = {
          status: "not_run",
          reason: "no_hosted_evidence",
          subchecks: [{ name: "genuine_operation_accepted", passed: false }],
          evidence_refs: ["timeline.json#VA-R05"],
          observed_events_count: caseEvents.length,
        };
        continue;
      }
      const ok = accepted && interrupted && fenced && terminal;
      results[caseId] = {
        status: ok ? "pass" : "fail",
        reason: ok
          ? "verified_late_terminal_receipt_after_barge_in_with_output_fence"
          : "missing_barge_in_fence_or_terminal_receipt_convergence",
        subchecks: [
          { name: "operation_accepted", passed: accepted },
          { name: "caller_interrupted", passed: interrupted },
          { name: "output_fenced", passed: fenced },
          { name: "terminal_receipt_observed", passed: terminal },
        ],
        evidence_refs: ["timeline.json#VA-R05"],
        observed_events_count: caseEvents.length,
      };
      continue;
    }

    if (caseId === "VA-R06") {
      if (fixtureStatus["VA-R06"] === "fixture_unavailable") {
        results[caseId] = {
          status: "not_run",
          reason: "fixture_unavailable",
          subchecks: [],
          evidence_refs: ["timeline.json#VA-R06"],
          observed_events_count: caseEvents.length,
        };
        continue;
      }
      const disconnected = hasEvent("provider_disconnected");
      if (!disconnected) {
        results[caseId] = {
          status: "not_run",
          reason: "no_hosted_evidence",
          subchecks: [{ name: "provider_disconnect_observed", passed: false }],
          evidence_refs: ["timeline.json#VA-R06"],
          observed_events_count: caseEvents.length,
        };
        continue;
      }
      const reconnected = caseEvents.some(
        (e) =>
          e.event_type === "session_reconnected" &&
          typeof e.generation === "number" &&
          e.generation >= 2,
      );
      const snapshotLoaded = hasEvent("snapshot_loaded");
      const proposalRevalidated = hasEvent("proposal_revalidated");
      const staleRejected = hasEvent("stale_generation_rejected");
      const ok =
        reconnected && snapshotLoaded && proposalRevalidated && staleRejected;
      results[caseId] = {
        status: ok ? "pass" : "fail",
        reason: ok
          ? "verified_runtime_self_reconnect_snapshot_and_generation_fence"
          : !reconnected
            ? "runtime_did_not_reconnect_after_provider_disconnect"
            : "missing_snapshot_revalidation_or_stale_generation_fence",
        subchecks: [
          { name: "provider_disconnected", passed: disconnected },
          {
            name: "runtime_self_reconnected_generation_plus_1",
            passed: reconnected,
          },
          { name: "authoritative_snapshot_loaded", passed: snapshotLoaded },
          { name: "expired_proposal_revalidated", passed: proposalRevalidated },
          { name: "stale_generation_rejected", passed: staleRejected },
        ],
        evidence_refs: ["timeline.json#VA-R06"],
        observed_events_count: caseEvents.length,
      };
      continue;
    }

    if (caseId === "VA-A01") {
      const staticOk = staticInspection?.va_a01?.ok === true;
      const bootObserved =
        hasEvent("worker_started") && hasEvent("session_opened");
      if (!bootObserved) {
        results[caseId] = {
          status: "not_run",
          reason: "no_hosted_evidence",
          subchecks: [
            {
              name: "static_sole_entry_and_no_legacy_router",
              passed: staticOk,
            },
            { name: "hosted_formal_main_boot_trace", passed: false },
          ],
          evidence_refs: ["caller-matrix.json#va_a01", "timeline.json#VA-A01"],
          observed_events_count: caseEvents.length,
        };
        continue;
      }
      const ok = staticOk && bootObserved;
      results[caseId] = {
        status: ok ? "pass" : "fail",
        reason: ok
          ? "verified_sole_formal_entry_static_and_hosted_boot"
          : "static_caller_chain_or_legacy_router_violation",
        subchecks: [
          { name: "static_sole_entry_and_no_legacy_router", passed: staticOk },
          { name: "hosted_formal_main_boot_trace", passed: bootObserved },
        ],
        evidence_refs: ["caller-matrix.json#va_a01", "timeline.json#VA-A01"],
        observed_events_count: caseEvents.length,
      };
      continue;
    }

    if (caseId === "VA-A02") {
      const staticOk = staticInspection?.va_a02?.ok === true;
      const setupAck = hasEvent("provider_setup_acknowledged");
      if (!setupAck) {
        results[caseId] = {
          status: "not_run",
          reason: "no_hosted_evidence",
          subchecks: [
            {
              name: "nineteen_tool_schema_and_catalog_matrix",
              passed: staticOk,
            },
            { name: "live_provider_setup_acknowledged", passed: false },
          ],
          evidence_refs: ["caller-matrix.json#va_a02", "timeline.json#VA-A02"],
          observed_events_count: caseEvents.length,
        };
        continue;
      }
      const ok = staticOk && setupAck;
      results[caseId] = {
        status: ok ? "pass" : "fail",
        reason: ok
          ? "verified_19_tool_catalog_matrix_and_live_provider_setup_ack"
          : "tool_catalog_matrix_mismatch",
        subchecks: [
          { name: "nineteen_tool_schema_and_catalog_matrix", passed: staticOk },
          { name: "live_provider_setup_acknowledged", passed: setupAck },
        ],
        evidence_refs: ["caller-matrix.json#va_a02", "timeline.json#VA-A02"],
        observed_events_count: caseEvents.length,
      };
      continue;
    }

    if (caseId === "VA-A04") {
      const workerStarted = hasEvent("worker_started");
      const toolExecuted =
        hasEvent("tool_dispatched") && hasEvent("tool_result_sent");
      const audioSummary = mediaAudioSummaries["VA-A04"];
      const audibleOutput =
        hasEvent("audio_output_observed") &&
        audioSummary?.outbound_audible === true;
      const handoffObserved = hasEvent("handoff_event_observed");
      const negativeRejected =
        negativeConfigCheck?.ok === true &&
        negativeConfigCheck?.ready_status_code === 503;

      if (!workerStarted || !toolExecuted) {
        results[caseId] = {
          status: "not_run",
          reason: "no_hosted_evidence",
          subchecks: [
            {
              name: "formal_main_started_without_test_factory",
              passed: workerStarted,
            },
            { name: "live_provider_tool_loop_executed", passed: toolExecuted },
            {
              name: "negative_missing_config_rejected_503",
              passed: negativeRejected,
            },
          ],
          evidence_refs: ["timeline.json#VA-A04"],
          observed_events_count: caseEvents.length,
        };
        continue;
      }
      const ok =
        workerStarted &&
        toolExecuted &&
        audibleOutput &&
        handoffObserved &&
        negativeRejected;
      results[caseId] = {
        status: ok ? "pass" : "fail",
        reason: ok
          ? "verified_formal_main_live_provider_loop_and_negative_config_rejection"
          : "missing_audible_output_handoff_or_negative_config_rejection",
        subchecks: [
          {
            name: "formal_main_started_without_test_factory",
            passed: workerStarted,
          },
          { name: "live_provider_tool_loop_executed", passed: toolExecuted },
          { name: "audible_non_silent_provider_output", passed: audibleOutput },
          {
            name: "handoff_event_subscription_observed",
            passed: handoffObserved,
          },
          {
            name: "negative_missing_config_rejected_503",
            passed: negativeRejected,
          },
        ],
        evidence_refs: ["timeline.json#VA-A04"],
        observed_events_count: caseEvents.length,
      };
      continue;
    }

    if (caseId === "VA-A05") {
      const staticOk = staticInspection?.va_a05?.ok === true;
      const receipts = apiObservations.filter(
        (o) =>
          o.case_id === "VA-A05" &&
          o.kind === "tool_execution" &&
          o.status_code >= 200 &&
          o.status_code < 300,
      );
      const unverifiedBranches =
        staticInspection?.va_a05?.default_unverified_branches ?? [];
      if (receipts.length === 0) {
        results[caseId] = {
          status: "not_run",
          reason: "no_hosted_evidence",
          subchecks: [
            { name: "static_abcde_formal_caller_matrix", passed: staticOk },
            {
              name: "isolated_fixture_api_db_invocation_observed",
              passed: false,
            },
          ],
          evidence_refs: ["caller-matrix.json#va_a05", "timeline.json#VA-A05"],
          observed_events_count: caseEvents.length,
          unverified_branches: unverifiedBranches,
        };
        continue;
      }
      const ok = staticOk && receipts.length > 0;
      results[caseId] = {
        status: ok ? "pass" : "fail",
        reason: ok
          ? "verified_selective_reuse_caller_matrix_and_isolated_api_receipts"
          : "static_caller_matrix_or_memory_fallback_violation",
        subchecks: [
          { name: "static_abcde_formal_caller_matrix", passed: staticOk },
          {
            name: "isolated_fixture_api_db_invocation_observed",
            passed: receipts.length > 0,
          },
        ],
        evidence_refs: ["caller-matrix.json#va_a05", "timeline.json#VA-A05"],
        observed_events_count: caseEvents.length,
        unverified_branches: unverifiedBranches,
      };
    }
  }

  return results;
}
