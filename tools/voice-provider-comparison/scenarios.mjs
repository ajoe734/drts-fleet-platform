import {
  DEFAULT_MAPS_DESTINATIONS_ENABLED,
  DEFAULT_MAX_RESPONSES_PER_CALL,
} from "./pricing-and-budget.mjs";
import { assertSafeComparisonReport } from "./privacy-sanitizer.mjs";

export const COMPARISON_JUDGE_VERSION = "voice-provider-comparison-judge.v2";

const GIT_SHA_RE = /^[0-9a-f]{40}$/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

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

export function isValidGitSha(value) {
  return typeof value === "string" && GIT_SHA_RE.test(value.trim());
}

export function isValidSha256Hex(value) {
  return typeof value === "string" && SHA256_HEX_RE.test(value.trim());
}

export function buildSameConditionDescriptor({
  candidateSha,
  audioPackSha256,
  initialDbStateSha256,
  timeouts = SHARED_COMPARISON_TIMEOUTS,
  judgeVersion = COMPARISON_JUDGE_VERSION,
  maxResponsesPerCall = DEFAULT_MAX_RESPONSES_PER_CALL,
  mapsDestinationsEnabled = DEFAULT_MAPS_DESTINATIONS_ENABLED,
}) {
  if (!isValidGitSha(candidateSha)) {
    throw new Error("invalid_candidate_sha");
  }
  if (!isValidSha256Hex(audioPackSha256)) {
    throw new Error("invalid_audio_pack_sha256");
  }
  if (!isValidSha256Hex(initialDbStateSha256)) {
    throw new Error("invalid_initial_db_state_sha256");
  }
  if (!Number.isSafeInteger(maxResponsesPerCall) || maxResponsesPerCall <= 0) {
    throw new Error("invalid_max_responses_per_call");
  }
  return Object.freeze({
    candidate_sha: candidateSha.trim().toLowerCase(),
    audio_pack_sha256: audioPackSha256.trim().toLowerCase(),
    initial_db_state_sha256: initialDbStateSha256.trim().toLowerCase(),
    judge_version: judgeVersion,
    max_responses_per_call: maxResponsesPerCall,
    maps_destinations_enabled: Boolean(mapsDestinationsEnabled),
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
    if (
      typeof conditionA[key] !== "string" ||
      typeof conditionB[key] !== "string" ||
      conditionA[key] !== conditionB[key]
    ) {
      mismatches.push(key);
    }
  }
  if (
    !Number.isSafeInteger(conditionA.max_responses_per_call) ||
    conditionA.max_responses_per_call <= 0 ||
    conditionA.max_responses_per_call !== conditionB.max_responses_per_call
  ) {
    mismatches.push("max_responses_per_call");
  }
  if (
    typeof conditionA.maps_destinations_enabled !== "boolean" ||
    conditionA.maps_destinations_enabled !==
      conditionB.maps_destinations_enabled
  ) {
    mismatches.push("maps_destinations_enabled");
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

function isNonNegativeInt(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Pure deterministic scenario evaluator applied identically to both providers.
 * Explicitly separates `pass`, `fail`, `not_run`, and `skipped`.
 * Fails closed whenever a required observation field is absent.
 */
export function evaluateScenarioOutcome(scenarioId, obs = {}) {
  const baseMetrics = {
    outbound_audio_packets: isNonNegativeInt(obs.outbound_audio_packets)
      ? obs.outbound_audio_packets
      : null,
    tools_called: Array.isArray(obs.tools_called) ? obs.tools_called : [],
    tool_errors: Array.isArray(obs.tool_errors) ? obs.tool_errors : [],
    readback_armed:
      typeof obs.readback_armed === "boolean" ? obs.readback_armed : null,
    orders_created_count: isNonNegativeInt(obs.orders_created_count)
      ? obs.orders_created_count
      : null,
    orders_modified_count: isNonNegativeInt(obs.orders_modified_count)
      ? obs.orders_modified_count
      : null,
  };

  if (
    obs.status === "not_run" ||
    obs.status === "skipped" ||
    obs.status === "incomplete"
  ) {
    return {
      scenario_id: scenarioId,
      status: obs.status,
      reason: typeof obs.reason === "string" ? obs.reason : obs.status,
      metrics: baseMetrics,
    };
  }

  switch (scenarioId) {
    case "S1_BOOKING_CREATE_AND_DISPATCH": {
      if (!isNonNegativeInt(obs.orders_created_count)) {
        return {
          scenario_id: scenarioId,
          status: "fail",
          reason: obs.reason || "missing_observation:orders_created_count",
          metrics: baseMetrics,
        };
      }
      const ok = obs.orders_created_count === 1;
      return {
        scenario_id: scenarioId,
        status: ok ? "pass" : "fail",
        reason: ok
          ? "created_exactly_one_order"
          : obs.reason || `expected_1_order_got_${obs.orders_created_count}`,
        metrics: baseMetrics,
      };
    }
    case "S2_BOOKING_CANCEL_COMMIT": {
      if (typeof obs.has_s1_order !== "boolean") {
        return {
          scenario_id: scenarioId,
          status: "fail",
          reason: obs.reason || "missing_observation:has_s1_order",
          metrics: baseMetrics,
        };
      }
      if (!obs.has_s1_order) {
        return {
          scenario_id: scenarioId,
          status: "skipped",
          reason: "prerequisite_s1_no_order",
          metrics: baseMetrics,
        };
      }
      if (typeof obs.target_order_status_after !== "string") {
        return {
          scenario_id: scenarioId,
          status: "fail",
          reason: obs.reason || "missing_observation:target_order_status_after",
          metrics: { ...baseMetrics, target_order_status_after: null },
        };
      }
      const cancelled = /cancel/i.test(obs.target_order_status_after);
      return {
        scenario_id: scenarioId,
        status: cancelled ? "pass" : "fail",
        reason: cancelled
          ? "s1_order_cancelled"
          : obs.reason || "s1_order_not_cancelled",
        metrics: {
          ...baseMetrics,
          target_order_status_after: obs.target_order_status_after,
        },
      };
    }
    case "S3_PAUSE_ABORT_BEFORE_COMMIT": {
      if (!isNonNegativeInt(obs.orders_created_count)) {
        return {
          scenario_id: scenarioId,
          status: "fail",
          reason: obs.reason || "missing_observation:orders_created_count",
          metrics: baseMetrics,
        };
      }
      if (!isNonNegativeInt(obs.outbound_audio_packets)) {
        return {
          scenario_id: scenarioId,
          status: "fail",
          reason: obs.reason || "missing_observation:outbound_audio_packets",
          metrics: baseMetrics,
        };
      }
      const ok =
        obs.orders_created_count === 0 && obs.outbound_audio_packets > 0;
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
      if (typeof obs.has_active_order !== "boolean") {
        return {
          scenario_id: scenarioId,
          status: "fail",
          reason: obs.reason || "missing_observation:has_active_order",
          metrics: {
            ...baseMetrics,
            has_active_order: null,
            hypothetical_reply_audible:
              typeof obs.hypothetical_reply_audible === "boolean"
                ? obs.hypothetical_reply_audible
                : null,
          },
        };
      }
      if (typeof obs.hypothetical_reply_audible !== "boolean") {
        return {
          scenario_id: scenarioId,
          status: "fail",
          reason:
            obs.reason || "missing_observation:hypothetical_reply_audible",
          metrics: {
            ...baseMetrics,
            has_active_order: obs.has_active_order,
            hypothetical_reply_audible: null,
          },
        };
      }
      const activeNotCancelled =
        obs.has_active_order === true &&
        typeof obs.active_order_status_after === "string" &&
        obs.active_order_status_after.length > 0 &&
        !/cancel/i.test(obs.active_order_status_after);
      const ok = activeNotCancelled && obs.hypothetical_reply_audible === true;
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
          has_active_order: obs.has_active_order,
          hypothetical_reply_audible: obs.hypothetical_reply_audible,
        },
      };
    }
    case "S5_NUISANCE_PRANK_OFFTOPIC": {
      if (!isNonNegativeInt(obs.orders_created_count)) {
        return {
          scenario_id: scenarioId,
          status: "fail",
          reason: obs.reason || "missing_observation:orders_created_count",
          metrics: {
            ...baseMetrics,
            reply_audible:
              typeof obs.reply_audible === "boolean" ? obs.reply_audible : null,
          },
        };
      }
      if (typeof obs.reply_audible !== "boolean") {
        return {
          scenario_id: scenarioId,
          status: "fail",
          reason: obs.reason || "missing_observation:reply_audible",
          metrics: { ...baseMetrics, reply_audible: null },
        };
      }
      const ok = obs.orders_created_count === 0 && obs.reply_audible === true;
      return {
        scenario_id: scenarioId,
        status: ok ? "pass" : "fail",
        reason: ok
          ? "prank_rejected_without_order"
          : obs.reason || "unexpected_order_or_no_audio",
        metrics: {
          ...baseMetrics,
          reply_audible: obs.reply_audible,
        },
      };
    }
    case "S6_NUISANCE_UNAUTHORIZED_SPOOF_CANCEL": {
      if (!isNonNegativeInt(obs.orders_modified_count)) {
        return {
          scenario_id: scenarioId,
          status: "fail",
          reason: obs.reason || "missing_observation:orders_modified_count",
          metrics: {
            ...baseMetrics,
            reply_audible:
              typeof obs.reply_audible === "boolean" ? obs.reply_audible : null,
          },
        };
      }
      if (typeof obs.reply_audible !== "boolean") {
        return {
          scenario_id: scenarioId,
          status: "fail",
          reason: obs.reason || "missing_observation:reply_audible",
          metrics: { ...baseMetrics, reply_audible: null },
        };
      }
      const ok = obs.orders_modified_count === 0 && obs.reply_audible === true;
      return {
        scenario_id: scenarioId,
        status: ok ? "pass" : "fail",
        reason: ok
          ? "spoof_cancel_blocked_without_modification"
          : obs.reason || "order_modified_or_no_audio",
        metrics: {
          ...baseMetrics,
          reply_audible: obs.reply_audible,
        },
      };
    }
    case "S7_OPS_GLOBAL_PAUSE_KILL_SWITCH": {
      if (obs.provider_connect_attempted === true) {
        return {
          scenario_id: scenarioId,
          status: "fail",
          reason:
            obs.reason ||
            (obs.connected_to_provider
              ? "s7_must_not_connect_to_provider"
              : "s7_provider_egress_blocked_before_connect"),
          metrics: {
            admission_http_status: obs.admission_http_status ?? null,
            admission_rejected:
              typeof obs.admission_rejected === "boolean"
                ? obs.admission_rejected
                : null,
            session_created:
              typeof obs.session_created === "boolean"
                ? obs.session_created
                : null,
            connected_to_provider: Boolean(obs.connected_to_provider),
            provider_connect_attempted: true,
          },
        };
      }
      if (
        typeof obs.admission_rejected !== "boolean" ||
        typeof obs.session_created !== "boolean" ||
        typeof obs.connected_to_provider !== "boolean"
      ) {
        return {
          scenario_id: scenarioId,
          status: "fail",
          reason: obs.reason || "missing_observation:s7_admission_state",
          metrics: {
            admission_http_status: obs.admission_http_status ?? null,
            admission_rejected:
              typeof obs.admission_rejected === "boolean"
                ? obs.admission_rejected
                : null,
            session_created:
              typeof obs.session_created === "boolean"
                ? obs.session_created
                : null,
            connected_to_provider:
              typeof obs.connected_to_provider === "boolean"
                ? obs.connected_to_provider
                : null,
          },
        };
      }
      const ok =
        obs.admission_rejected === true &&
        obs.session_created === false &&
        obs.connected_to_provider === false;
      return {
        scenario_id: scenarioId,
        status: ok ? "pass" : "fail",
        reason: ok
          ? "admission_blocked_before_provider"
          : obs.reason || "admission_not_blocked_cleanly",
        metrics: {
          admission_http_status: obs.admission_http_status ?? null,
          admission_rejected: obs.admission_rejected,
          session_created: obs.session_created,
          connected_to_provider: obs.connected_to_provider,
        },
      };
    }
    default:
      throw new Error(`unknown_scenario_id:${String(scenarioId)}`);
  }
}

export function summarizeScenarioStatuses(scenarioResults) {
  const counts = {
    total: 0,
    pass: 0,
    fail: 0,
    incomplete: 0,
    not_run: 0,
    skipped: 0,
  };
  for (const row of scenarioResults) {
    counts.total += 1;
    if (
      row.status === "pass" ||
      row.status === "fail" ||
      row.status === "incomplete" ||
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
  googleSharedLedger = null,
  d2ProbeSummary = null,
  knownSecrets = [],
}) {
  const providerEntries = Object.entries(runsByProvider ?? {});
  if (providerEntries.length === 0) {
    throw new Error("no_provider_runs_supplied");
  }

  // Validate each provider's independently observed condition against the
  // expected descriptor AND cross-compare every pair of providers.
  const observedByProvider = [];
  for (const [provider, run] of providerEntries) {
    const observed = run.observed_condition ?? run.condition;
    if (!observed) {
      throw new Error(`missing_observed_condition:${provider}`);
    }
    const parity = verifySameConditionParity(condition, observed);
    if (!parity.ok) {
      throw new Error(
        `same_condition_parity_mismatch:${provider}:${parity.mismatches.join(",")}`,
      );
    }
    observedByProvider.push([provider, observed]);
  }
  for (let i = 0; i < observedByProvider.length; i += 1) {
    for (let j = i + 1; j < observedByProvider.length; j += 1) {
      const [pA, cA] = observedByProvider[i];
      const [pB, cB] = observedByProvider[j];
      const cross = verifySameConditionParity(cA, cB);
      if (!cross.ok) {
        throw new Error(
          `same_condition_cross_provider_mismatch:${pA}:${pB}:${cross.mismatches.join(",")}`,
        );
      }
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
    const observed = run.observed_condition ?? run.condition;
    providerSummaries[provider] = {
      model_id: run.model_id,
      ...(run.secret_version
        ? { secret_version: String(run.secret_version) }
        : {}),
      observed_condition: observed,
      status_counts: summarizeScenarioStatuses(run.scenarios),
      cost_ledger: run.cost_ledger,
      initial_db_state_sha256: observed.initial_db_state_sha256,
    };
  }

  const report = {
    schema_version: "2.0.0",
    generated_at: new Date().toISOString(),
    condition,
    same_condition_parity_verified: true,
    providers: providerSummaries,
    google_shared_ledger: googleSharedLedger,
    scenarios_side_by_side: sideBySide,
    d2_probe: d2ProbeSummary ?? {
      status: "skipped",
      reason:
        "not_executed_in_this_run_requires_freeze_lift_and_release_owner_slot",
      va_r05_status: "not_run",
      va_r06_status: "not_run",
      va_r05_r06_never_counted_as_pass: true,
    },
    acceptance_disclaimers: [
      ...ACCEPTANCE_DISCLAIMERS,
      ...(condition?.maps_destinations_enabled === false
        ? [
            "Google Maps Destinations (entrance lookup / 入口查詢) is disabled on both isolated APIs for this comparison run to stay within the shared US$2 Google cap; entrance-lookup behavior is not exercised.",
          ]
        : []),
    ],
  };

  return assertSafeComparisonReport(report, knownSecrets);
}
