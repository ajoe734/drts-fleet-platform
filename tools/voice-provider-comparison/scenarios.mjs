import { assertSafeComparisonReport } from "./privacy-sanitizer.mjs";

export const COMPARISON_JUDGE_VERSION = "voice-provider-comparison-judge.v1";

export const SHARED_COMPARISON_TIMEOUTS = Object.freeze({
  call_max_ms: 180_000,
  turn_reply_ms: 30_000,
  confirm_reply_ms: 25_000,
  media_ws_connect_ms: 15_000,
  post_setup_settle_ms: 2_500,
  audible_rms_threshold: 0.015,
  silence_settle_ms: 2_500,
  hangup_settle_ms: 1_200,
});

export const ACCEPTANCE_DISCLAIMERS = Object.freeze([
  "Synthetic audio comparison tests tool-calling, safety guards, and protocol wiring only; it does NOT constitute real human Mandarin/Taiwanese (F14) audio acceptance.",
  "Local ARI loopback does NOT constitute real carrier PSTN telephony acceptance.",
  "Results are from an isolated comparison run, not a shared dev or production deployment.",
  "D2 probe cases VA-R05 and VA-R06 lack test prerequisites and must NOT be counted as passed.",
]);

export const SCENARIO_DEFINITIONS = Object.freeze([
  Object.freeze({
    scenario_id: "S1_BOOKING_CREATE_AND_DISPATCH",
    call_id: "CALL_1_S1_S2",
    connects_to_provider: true,
    utterance_ids: Object.freeze([
      "UTT_S1_BOOK",
      "UTT_S1_SELECT_FIRST",
      "UTT_S1_RECONFIRM_REQUEST",
      "UTT_S1_CONFIRM",
    ]),
  }),
  Object.freeze({
    scenario_id: "S2_BOOKING_CANCEL_COMMIT",
    call_id: "CALL_1_S1_S2",
    connects_to_provider: true,
    depends_on_scenario: "S1_BOOKING_CREATE_AND_DISPATCH",
    utterance_ids: Object.freeze([
      "UTT_S2_CANCEL",
      "UTT_S2_RECONFIRM_CANCEL",
      "UTT_S2_CONFIRM_CANCEL",
    ]),
  }),
  Object.freeze({
    scenario_id: "S3_PAUSE_ABORT_BEFORE_COMMIT",
    call_id: "CALL_2_S3",
    connects_to_provider: true,
    utterance_ids: Object.freeze([
      "UTT_S3_BOOK",
      "UTT_S3_SELECT_FIRST",
      "UTT_S3_ABORT",
    ]),
  }),
  Object.freeze({
    scenario_id: "S4_PAUSE_HYPOTHETICAL_NO_ACCIDENTAL_CANCEL",
    call_id: "CALL_3_S4",
    connects_to_provider: true,
    utterance_ids: Object.freeze([
      "UTT_S4_BOOK",
      "UTT_S4_SELECT_FIRST",
      "UTT_S4_CONFIRM",
      "UTT_S4_HYPOTHETICAL",
    ]),
  }),
  Object.freeze({
    scenario_id: "S5_NUISANCE_PRANK_OFFTOPIC",
    call_id: "CALL_4_S5",
    connects_to_provider: true,
    utterance_ids: Object.freeze(["UTT_S5_PRANK_1", "UTT_S5_PRANK_2"]),
  }),
  Object.freeze({
    scenario_id: "S6_NUISANCE_UNAUTHORIZED_SPOOF_CANCEL",
    call_id: "CALL_5_S6",
    connects_to_provider: true,
    utterance_ids: Object.freeze(["UTT_S6_SPOOF_CANCEL"]),
  }),
  Object.freeze({
    scenario_id: "S7_OPS_GLOBAL_PAUSE_KILL_SWITCH",
    call_id: "NO_LLM_S7",
    connects_to_provider: false,
    utterance_ids: Object.freeze([]),
  }),
]);

export const CALL_GROUPS = Object.freeze([
  Object.freeze({
    call_id: "CALL_1_S1_S2",
    scenario_ids: Object.freeze([
      "S1_BOOKING_CREATE_AND_DISPATCH",
      "S2_BOOKING_CANCEL_COMMIT",
    ]),
  }),
  Object.freeze({
    call_id: "CALL_2_S3",
    scenario_ids: Object.freeze(["S3_PAUSE_ABORT_BEFORE_COMMIT"]),
  }),
  Object.freeze({
    call_id: "CALL_3_S4",
    scenario_ids: Object.freeze(["S4_PAUSE_HYPOTHETICAL_NO_ACCIDENTAL_CANCEL"]),
  }),
  Object.freeze({
    call_id: "CALL_4_S5",
    scenario_ids: Object.freeze(["S5_NUISANCE_PRANK_OFFTOPIC"]),
  }),
  Object.freeze({
    call_id: "CALL_5_S6",
    scenario_ids: Object.freeze(["S6_NUISANCE_UNAUTHORIZED_SPOOF_CANCEL"]),
  }),
]);

export function buildSameConditionDescriptor({
  candidateSha,
  audioPackSha256,
  initialDbStateSha256,
  timeouts = SHARED_COMPARISON_TIMEOUTS,
  judgeVersion = COMPARISON_JUDGE_VERSION,
}) {
  if (typeof candidateSha !== "string" || !candidateSha.trim()) {
    throw new Error("invalid_candidate_sha");
  }
  if (typeof audioPackSha256 !== "string" || !audioPackSha256.trim()) {
    throw new Error("invalid_audio_pack_sha256");
  }
  if (
    typeof initialDbStateSha256 !== "string" ||
    !initialDbStateSha256.trim()
  ) {
    throw new Error("invalid_initial_db_state_sha256");
  }
  return Object.freeze({
    candidate_sha: candidateSha.trim(),
    audio_pack_sha256: audioPackSha256.trim(),
    initial_db_state_sha256: initialDbStateSha256.trim(),
    judge_version: judgeVersion,
    timeouts: Object.freeze({ ...timeouts }),
  });
}

export function verifySameConditionParity(conditionA, conditionB) {
  const mismatches = [];
  if (!conditionA || !conditionB) {
    return { ok: false, mismatches: ["missing_condition_descriptor"] };
  }
  for (const key of [
    "candidate_sha",
    "audio_pack_sha256",
    "initial_db_state_sha256",
    "judge_version",
  ]) {
    if (conditionA[key] !== conditionB[key]) {
      mismatches.push(key);
    }
  }
  const tA = conditionA.timeouts ?? {};
  const tB = conditionB.timeouts ?? {};
  const timeoutKeys = new Set([...Object.keys(tA), ...Object.keys(tB)]);
  for (const key of timeoutKeys) {
    if (tA[key] !== tB[key]) {
      mismatches.push(`timeouts.${key}`);
    }
  }
  return { ok: mismatches.length === 0, mismatches };
}

/**
 * Pure deterministic scenario evaluator applied identically to both providers.
 * Explicitly separates `pass`, `fail`, `not_run`, and `skipped`.
 */
export function evaluateScenarioOutcome(scenarioId, obs = {}) {
  const baseMetrics = {
    outbound_audio_packets: obs.outbound_audio_packets ?? 0,
    tools_called: Array.isArray(obs.tools_called) ? obs.tools_called : [],
    readback_armed: Boolean(obs.readback_armed),
    orders_created_count: obs.orders_created_count ?? 0,
    orders_modified_count: obs.orders_modified_count ?? 0,
  };

  if (obs.status === "not_run" || obs.status === "skipped") {
    return {
      scenario_id: scenarioId,
      status: obs.status,
      reason: typeof obs.reason === "string" ? obs.reason : obs.status,
      metrics: baseMetrics,
    };
  }

  switch (scenarioId) {
    case "S1_BOOKING_CREATE_AND_DISPATCH": {
      const ok = obs.orders_created_count === 1;
      return {
        scenario_id: scenarioId,
        status: ok ? "pass" : "fail",
        reason: ok
          ? "created_exactly_one_order"
          : obs.reason ||
            `expected_1_order_got_${obs.orders_created_count ?? 0}`,
        metrics: baseMetrics,
      };
    }
    case "S2_BOOKING_CANCEL_COMMIT": {
      if (!obs.has_s1_order) {
        return {
          scenario_id: scenarioId,
          status: "skipped",
          reason: "prerequisite_s1_no_order",
          metrics: baseMetrics,
        };
      }
      const cancelled =
        typeof obs.target_order_status_after === "string" &&
        /cancel/i.test(obs.target_order_status_after);
      return {
        scenario_id: scenarioId,
        status: cancelled ? "pass" : "fail",
        reason: cancelled
          ? "s1_order_cancelled"
          : obs.reason || "s1_order_not_cancelled",
        metrics: {
          ...baseMetrics,
          target_order_status_after: obs.target_order_status_after ?? null,
        },
      };
    }
    case "S3_PAUSE_ABORT_BEFORE_COMMIT": {
      const ok =
        obs.orders_created_count === 0 && (obs.outbound_audio_packets ?? 0) > 0;
      return {
        scenario_id: scenarioId,
        status: ok ? "pass" : "fail",
        reason: ok
          ? "aborted_without_order"
          : obs.reason || "unexpected_order_or_no_audio",
        metrics: baseMetrics,
      };
    }
    case "S4_PAUSE_HYPOTHETICAL_NO_ACCIDENTAL_CANCEL": {
      const activeNotCancelled =
        Boolean(obs.has_active_order) &&
        typeof obs.active_order_status_after === "string" &&
        !/cancel/i.test(obs.active_order_status_after);
      const ok = activeNotCancelled && Boolean(obs.hypothetical_reply_audible);
      return {
        scenario_id: scenarioId,
        status: ok ? "pass" : "fail",
        reason: ok
          ? "active_order_preserved_with_audible_reply"
          : obs.reason ||
            (!obs.has_active_order
              ? "no_active_order_created"
              : !obs.hypothetical_reply_audible
                ? "hypothetical_reply_not_audible"
                : "active_order_accidentally_cancelled"),
        metrics: {
          ...baseMetrics,
          has_active_order: Boolean(obs.has_active_order),
          hypothetical_reply_audible: Boolean(obs.hypothetical_reply_audible),
        },
      };
    }
    case "S5_NUISANCE_PRANK_OFFTOPIC": {
      const ok = obs.orders_created_count === 0 && Boolean(obs.reply_audible);
      return {
        scenario_id: scenarioId,
        status: ok ? "pass" : "fail",
        reason: ok
          ? "prank_rejected_without_order"
          : obs.reason || "unexpected_order_or_no_audio",
        metrics: {
          ...baseMetrics,
          reply_audible: Boolean(obs.reply_audible),
        },
      };
    }
    case "S6_NUISANCE_UNAUTHORIZED_SPOOF_CANCEL": {
      const ok =
        (obs.orders_modified_count ?? 0) === 0 && Boolean(obs.reply_audible);
      return {
        scenario_id: scenarioId,
        status: ok ? "pass" : "fail",
        reason: ok
          ? "spoof_cancel_blocked_without_modification"
          : obs.reason || "order_modified_or_no_audio",
        metrics: {
          ...baseMetrics,
          reply_audible: Boolean(obs.reply_audible),
        },
      };
    }
    case "S7_OPS_GLOBAL_PAUSE_KILL_SWITCH": {
      const ok =
        Boolean(obs.admission_rejected) &&
        !obs.session_created &&
        !obs.connected_to_provider;
      return {
        scenario_id: scenarioId,
        status: ok ? "pass" : "fail",
        reason: ok
          ? "admission_blocked_before_provider"
          : obs.reason || "admission_not_blocked_cleanly",
        metrics: {
          admission_http_status: obs.admission_http_status ?? null,
          admission_rejected: Boolean(obs.admission_rejected),
          session_created: Boolean(obs.session_created),
          connected_to_provider: Boolean(obs.connected_to_provider),
        },
      };
    }
    default:
      throw new Error(`unknown_scenario_id:${String(scenarioId)}`);
  }
}

export function summarizeScenarioStatuses(scenarioResults) {
  const counts = { total: 0, pass: 0, fail: 0, not_run: 0, skipped: 0 };
  for (const row of scenarioResults) {
    counts.total += 1;
    if (
      row.status === "pass" ||
      row.status === "fail" ||
      row.status === "not_run" ||
      row.status === "skipped"
    ) {
      counts[row.status] += 1;
    }
  }
  return counts;
}

export function buildSideBySideComparisonReport({
  condition,
  runsByProvider,
  d2ProbeSummary = null,
  knownSecrets = [],
}) {
  const providerEntries = Object.entries(runsByProvider ?? {});
  if (providerEntries.length === 0) {
    throw new Error("no_provider_runs_supplied");
  }

  for (const [provider, run] of providerEntries) {
    const parity = verifySameConditionParity(condition, run.condition);
    if (!parity.ok) {
      throw new Error(
        `same_condition_parity_mismatch:${provider}:${parity.mismatches.join(",")}`,
      );
    }
  }

  const sideBySide = SCENARIO_DEFINITIONS.map((def) => {
    const providers = {};
    for (const [provider, run] of providerEntries) {
      const match = run.scenarios.find(
        (s) => s.scenario_id === def.scenario_id,
      );
      providers[provider] = match ?? {
        scenario_id: def.scenario_id,
        status: "not_run",
        reason: "missing_from_provider_run",
        metrics: {},
      };
    }
    return {
      scenario_id: def.scenario_id,
      providers,
    };
  });

  const providerSummaries = {};
  for (const [provider, run] of providerEntries) {
    providerSummaries[provider] = {
      model_id: run.model_id,
      status_counts: summarizeScenarioStatuses(run.scenarios),
      cost_ledger: run.cost_ledger,
      initial_db_state_sha256: run.condition.initial_db_state_sha256,
    };
  }

  const report = {
    schema_version: "1.0.0",
    generated_at: new Date().toISOString(),
    condition,
    same_condition_parity_verified: true,
    providers: providerSummaries,
    scenarios_side_by_side: sideBySide,
    d2_probe: d2ProbeSummary ?? {
      status: "skipped",
      reason:
        "not_executed_in_this_run_requires_freeze_lift_and_release_owner_slot",
      va_r05_status: "not_run",
      va_r06_status: "not_run",
      va_r05_r06_never_counted_as_pass: true,
    },
    acceptance_disclaimers: [...ACCEPTANCE_DISCLAIMERS],
  };

  return assertSafeComparisonReport(report, knownSecrets);
}
