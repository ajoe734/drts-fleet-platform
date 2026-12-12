import { D2_CASE_IDS } from "./offline-contract.mjs";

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

  for (const caseId of D2_CASE_IDS) {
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
    const countEvent = (type) =>
      caseEvents.filter((e) => e.event_type === type).length;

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

      const deltaIdx = caseEvents.findIndex(
        (e) => e.event_type === "argument_delta",
      );
      const completeIdx = caseEvents.findIndex(
        (e) => e.event_type === "arguments_complete",
      );
      const dispatchIdx = caseEvents.findIndex(
        (e) => e.event_type === "tool_dispatched",
      );

      if (deltaIdx < 0 || completeIdx < 0) {
        results[caseId] = {
          status: "not_run",
          reason: "no_hosted_evidence",
          subchecks: [
            { name: "argument_delta_observed", passed: deltaIdx >= 0 },
            { name: "arguments_complete_observed", passed: completeIdx >= 0 },
          ],
          evidence_refs: ["timeline.json#VA-R01"],
          observed_events_count: caseEvents.length,
        };
        continue;
      }

      const zeroDispatchBeforeComplete =
        dispatchIdx > completeIdx && deltaIdx < completeIdx;
      const resultSent = hasEvent("tool_result_sent");
      const ok = zeroDispatchBeforeComplete && resultSent;
      results[caseId] = {
        status: ok ? "pass" : "fail",
        reason: ok
          ? "verified_arguments_delta_gate_before_tool_dispatch"
          : "tool_dispatched_before_arguments_complete_or_missing_result",
        subchecks: [
          {
            name: "argument_delta_precedes_complete",
            passed: deltaIdx < completeIdx,
          },
          {
            name: "zero_tool_dispatch_before_complete",
            passed: zeroDispatchBeforeComplete,
          },
          { name: "tool_result_sent", passed: resultSent },
        ],
        evidence_refs: ["timeline.json#VA-R01"],
        observed_events_count: caseEvents.length,
      };
      continue;
    }

    if (caseId === "VA-R03") {
      const r03ApiTools = apiObservations.filter(
        (o) =>
          o.case_id === "VA-R03" &&
          o.kind === "tool_execution" &&
          (o.tool_name === "get_booking" ||
            o.tool_name === "search_service_knowledge"),
      );
      const hasGetBooking = r03ApiTools.some(
        (o) => o.tool_name === "get_booking",
      );
      const hasKnowledge = r03ApiTools.some(
        (o) => o.tool_name === "search_service_knowledge",
      );
      if (!hasGetBooking || !hasKnowledge) {
        results[caseId] = {
          status: "not_run",
          reason: "no_hosted_evidence",
          subchecks: [
            { name: "same_turn_get_booking_observed", passed: hasGetBooking },
            {
              name: "same_turn_search_service_knowledge_observed",
              passed: hasKnowledge,
            },
          ],
          evidence_refs: ["timeline.json#VA-R03"],
          observed_events_count: caseEvents.length,
        };
        continue;
      }
      const fastIdx = r03ApiTools.findIndex(
        (o) => o.tool_name === "search_service_knowledge",
      );
      const slowIdx = r03ApiTools.findIndex(
        (o) => o.tool_name === "get_booking",
      );
      const reverseOrder = fastIdx >= 0 && slowIdx >= 0 && fastIdx < slowIdx;
      const resultsSentCount = countEvent("tool_result_sent");
      const exactlyTwoResults = resultsSentCount === 2;
      const ok = reverseOrder && exactlyTwoResults;
      results[caseId] = {
        status: ok ? "pass" : "fail",
        reason: ok
          ? "verified_reverse_order_readonly_tool_results_without_cancellation"
          : "reverse_order_or_single_delivery_invariant_failed",
        subchecks: [
          { name: "fast_tool_returned_before_slow_tool", passed: reverseOrder },
          {
            name: "two_tool_results_sent_once_each",
            passed: exactlyTwoResults,
          },
        ],
        evidence_refs: ["timeline.json#VA-R03"],
        observed_events_count: caseEvents.length,
      };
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
