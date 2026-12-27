import { PREPARED_CASE_IDS } from "./prepared-case-requirements.mjs";
import { createHash } from "node:crypto";

export const MAX_DISPATCH_BUDGET_USD = 5.0;

// Gemini Live opens a short child WebSocket connection to judge each spoken
// confirmation answer (gemini-live-duplex-session.ts requestConfirmationDecision).
// With the unchanged 8-session cap per dispatch, all 8 cases cannot run in a
// single Gemini dispatch (12 planned sessions) and must be split into 2 batches.
export const GEMINI_LIVE_BATCH_PLAN = Object.freeze([
  Object.freeze([
    "VA-R01",
    "VA-R03",
    "VA-R05",
    "VA-A01",
    "VA-A02",
    "VA-A04",
    "VA-A05",
  ]),
  Object.freeze(["VA-R06"]),
]);

// OpenAI Realtime opens one as well, to transcribe that answer
// (openai-realtime-duplex-session.ts requestConfirmationDecision). All 8 cases
// take 17 planned sessions there.
export const OPENAI_REALTIME_BATCH_PLAN = Object.freeze([
  Object.freeze(["VA-R05", "VA-A01"]),
  Object.freeze(["VA-R06", "VA-R01", "VA-R03", "VA-A02"]),
  Object.freeze(["VA-A04", "VA-A05"]),
]);

const LIVE_SESSION_CASE_IDS = new Set([
  ...PREPARED_CASE_IDS,
  "VA-R01",
  "VA-R03",
  "VA-R05",
  "VA-R06",
  "VA-A02",
  "VA-A04",
  "VA-A05",
]);

/**
 * Planned per-connection duration limits (seconds) for a single case under the
 * selected provider. Standard connections (including the one that Gemini opens
 * to judge a confirmation answer, and OpenAI to transcribe it) stay capped at
 * 60s. VA-R06's two conversation connections (initial + post-disconnect
 * reconnect) run 60s+ of real measured dialogue/readback turns and therefore
 * reserve 120s each.
 *
 * A transcription is priced like a whole conversation, which is far more than
 * its 8s of audio cost. job-runner.mjs ends a call before the worker opens
 * more connections than are planned here.
 */
export function plannedProviderSessionDurationsForCase(
  caseId,
  provider = "gemini_live",
) {
  if (!LIVE_SESSION_CASE_IDS.has(caseId)) return [];
  const standard = EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds;
  const vaR06Conv = EXECUTION_ENVELOPE.vaR06ConversationSessionMaxSeconds;
  if (caseId === "VA-R06") {
    return [vaR06Conv, vaR06Conv, standard, standard, standard];
  }
  if (caseId === "VA-R05") {
    return Array(provider === "gemini_live" ? 2 : 7).fill(standard);
  }
  return [standard];
}

/**
 * Planned provider connections for a single case under the selected provider.
 * - VA-R06: 2 conversation sessions (initial + reconnect, 120s each) + 3
 *   connections for confirmation answers (60s each: job 1 confirm, expired job 2
 *   confirm, revalidated job 2 confirm) = 5.
 * - VA-R05 on openai_realtime: 1 conversation session + 5 for the most answers
 *   its caller gives + 1 for a reconnect = 7. On gemini_live 2, although
 *   checkR05Readiness never lets it start there.
 * - VA-A01: 0 when bundled with other live-session cases (shares boot trace);
 *   standalone VA-A01 is bumped to 1 by reserveRunBudget.
 */
export function plannedProviderSessionsForCase(
  caseId,
  provider = "gemini_live",
) {
  return plannedProviderSessionDurationsForCase(caseId, provider).length;
}

// Execution envelope limits matching docs/04-uat/voice-d2-live-provider-harness.md §4.
export const EXECUTION_ENVELOPE = Object.freeze({
  concurrency: 1,
  jobTasks: 1,
  maxRetries: 0,
  taskTimeoutSeconds: 900,
  workflowTimeoutMinutes: 30,
  perCaseProviderSessionMaxSeconds: 60,
  vaR06ConversationSessionMaxSeconds: 120,
  maxTotalProviderSessions: 8,
  perCaseSyntheticCallerAudioMaxSeconds: 20,
  perCaseProviderOutputAudioMaxSeconds: 30,
  artifactRetentionDays: 7,
});

// Conservative worst-case upper-bound unit rates (USD).
// Every paid line item must be explicitly bounded and priced; missing or
// non-finite rates fail closed with `budget_unverified` rather than treating
// a wall-clock timeout as a dollar cap.
export const CONSERVATIVE_PRICING_SCHEDULE = Object.freeze({
  pricing_version: "2026-12-12.conservative-upper-bound.v1",
  currency: "USD",
  // Cloud Run Jobs us-central1 upper-bound compute rates (1 vCPU + 1 GiB RAM).
  cloud_run_job_vcpu_second_usd: 0.000024,
  cloud_run_job_gib_second_usd: 0.0000025,
  // Vertex AI Gemini Live 2.5 Flash Native Audio conservative upper bounds:
  // audio input/output + tool context tokens per bounded 60s session.
  gemini_live_audio_input_tokens_per_second: 32,
  gemini_live_audio_output_tokens_per_second: 32,
  gemini_live_max_context_text_tokens_per_session: 12000,
  gemini_live_audio_input_usd_per_million_tokens: 3.0,
  gemini_live_audio_output_usd_per_million_tokens: 12.0,
  gemini_live_text_input_usd_per_million_tokens: 0.5,
  gemini_live_text_output_usd_per_million_tokens: 2.0,
  // OpenAI Realtime conservative upper bounds (if explicitly authorized & enabled).
  openai_realtime_audio_input_usd_per_minute: 0.06,
  openai_realtime_audio_output_usd_per_minute: 0.24,
  openai_realtime_text_overhead_usd_per_session: 0.05,
  // Google Cloud TTS WaveNet/Neural2 conservative upper bound ($16 / 1M chars).
  cloud_tts_usd_per_million_chars: 16.0,
  cloud_tts_max_chars_per_case: 400,
});

function isPositiveFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isNonNegativeFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function roundUsd(amount) {
  return Math.ceil(amount * 1000000) / 1000000;
}

/**
 * Reserves the conservative worst-case USD upper bound BEFORE any paid action
 * or Cloud Run Job compute starts. Never treats a timeout alone as a dollar cap.
 */
export function reserveRunBudget(options) {
  return calculateRunBudget(options, false);
}

// A planning comparison only. One separately initiated, non-case read-only
// probe, using one standard duration and one TTS allowance. Do not add a
// fictitious catalogue case, share the boot trace or price compute twice.
export function previewBudgetWithReadonlyProbe(cases, provider) {
  const deny = (reason) => ({ liveAuthorized: false, reason });
  if (
    !Array.isArray(cases) ||
    !cases.length ||
    !["gemini_live", "openai_realtime"].includes(provider) ||
    new Set(cases).size !== cases.length
  )
    return deny("budget_unverified");
  for (const id of cases) {
    if (!LIVE_SESSION_CASE_IDS.has(id) || PREPARED_CASE_IDS.includes(id))
      return deny("budget_unverified");
  }
  const result = calculateRunBudget(
    { cases, provider, dry_run: false, includes_tts: true },
    true,
  );
  if (!result.ok) return deny(result.detail_code ?? result.reason);
  return {
    liveAuthorized: false,
    reason: null,
    sessions: result.planned_provider_sessions,
    usdMicros: Math.round(result.reserved_usd * 1_000_000),
  };
}

function computeJobComputeUsd({
  jobVcpu,
  jobMemoryGib,
  jobMaxSeconds,
  pricing,
}) {
  if (
    !pricing ||
    !isPositiveFiniteNumber(pricing.cloud_run_job_vcpu_second_usd) ||
    !isPositiveFiniteNumber(pricing.cloud_run_job_gib_second_usd) ||
    !isPositiveFiniteNumber(jobVcpu) ||
    !isPositiveFiniteNumber(jobMemoryGib) ||
    !isPositiveFiniteNumber(jobMaxSeconds) ||
    jobMaxSeconds > EXECUTION_ENVELOPE.taskTimeoutSeconds
  ) {
    return { ok: false, detail_code: "unbounded_or_missing_compute_pricing" };
  }
  return {
    ok: true,
    usd:
      jobMaxSeconds *
      (jobVcpu * pricing.cloud_run_job_vcpu_second_usd +
        jobMemoryGib * pricing.cloud_run_job_gib_second_usd),
  };
}

function computeProviderUnitUsd({
  provider,
  pricing,
  audioInputMaxSecondsPerUnit = EXECUTION_ENVELOPE.perCaseSyntheticCallerAudioMaxSeconds,
  audioOutputMaxSecondsPerUnit = EXECUTION_ENVELOPE.perCaseProviderOutputAudioMaxSeconds,
  maxContextTextTokensPerSession = pricing?.gemini_live_max_context_text_tokens_per_session,
}) {
  if (!pricing) {
    return { ok: false, detail_code: "unknown_provider_pricing" };
  }
  if (
    !isPositiveFiniteNumber(audioInputMaxSecondsPerUnit) ||
    !isPositiveFiniteNumber(audioOutputMaxSecondsPerUnit)
  ) {
    return { ok: false, detail_code: "invalid_audio_bounds" };
  }
  if (provider === "gemini_live") {
    const requiredRates = [
      pricing.gemini_live_audio_input_tokens_per_second,
      pricing.gemini_live_audio_output_tokens_per_second,
      pricing.gemini_live_max_context_text_tokens_per_session,
      maxContextTextTokensPerSession,
      pricing.gemini_live_audio_input_usd_per_million_tokens,
      pricing.gemini_live_audio_output_usd_per_million_tokens,
      pricing.gemini_live_text_input_usd_per_million_tokens,
      pricing.gemini_live_text_output_usd_per_million_tokens,
    ];
    if (!requiredRates.every(isPositiveFiniteNumber)) {
      return { ok: false, detail_code: "missing_gemini_pricing" };
    }
    const audioInTokens =
      audioInputMaxSecondsPerUnit *
      pricing.gemini_live_audio_input_tokens_per_second;
    const audioOutTokens =
      audioOutputMaxSecondsPerUnit *
      pricing.gemini_live_audio_output_tokens_per_second;
    const textTokens = maxContextTextTokensPerSession;
    const audioInUsd =
      (audioInTokens / 1_000_000) *
      pricing.gemini_live_audio_input_usd_per_million_tokens;
    const audioOutUsd =
      (audioOutTokens / 1_000_000) *
      pricing.gemini_live_audio_output_usd_per_million_tokens;
    const textInUsd =
      (textTokens / 1_000_000) *
      pricing.gemini_live_text_input_usd_per_million_tokens;
    const textOutUsd =
      (textTokens / 1_000_000) *
      pricing.gemini_live_text_output_usd_per_million_tokens;
    return {
      ok: true,
      audioUsd: audioInUsd + audioOutUsd,
      fixedPerSessionUsd: textInUsd + textOutUsd,
      usd: audioInUsd + audioOutUsd + textInUsd + textOutUsd,
    };
  }
  if (provider === "openai_realtime") {
    if (
      !isPositiveFiniteNumber(
        pricing.openai_realtime_audio_input_usd_per_minute,
      ) ||
      !isPositiveFiniteNumber(
        pricing.openai_realtime_audio_output_usd_per_minute,
      ) ||
      !isNonNegativeFiniteNumber(
        pricing.openai_realtime_text_overhead_usd_per_session,
      )
    ) {
      return { ok: false, detail_code: "missing_openai_pricing" };
    }
    const audioInMin = audioInputMaxSecondsPerUnit / 60;
    const audioOutMin = audioOutputMaxSecondsPerUnit / 60;
    const audioInUsd =
      audioInMin * pricing.openai_realtime_audio_input_usd_per_minute;
    const audioOutUsd =
      audioOutMin * pricing.openai_realtime_audio_output_usd_per_minute;
    const fixedPerSessionUsd =
      pricing.openai_realtime_text_overhead_usd_per_session;
    return {
      ok: true,
      audioUsd: audioInUsd + audioOutUsd,
      fixedPerSessionUsd,
      usd: audioInUsd + audioOutUsd + fixedPerSessionUsd,
    };
  }
  return { ok: false, detail_code: "unknown_provider_pricing" };
}

function computeTtsUsd({ ttsCharsTotal, pricing }) {
  if (
    !pricing ||
    !isPositiveFiniteNumber(pricing.cloud_tts_usd_per_million_chars) ||
    !isPositiveFiniteNumber(pricing.cloud_tts_max_chars_per_case)
  ) {
    return { ok: false, detail_code: "missing_tts_pricing" };
  }
  return {
    ok: true,
    usd: (ttsCharsTotal / 1_000_000) * pricing.cloud_tts_usd_per_million_chars,
  };
}

function pricingMatchesLockedSchedule(pricing) {
  if (pricing === CONSERVATIVE_PRICING_SCHEDULE) return true;
  if (!pricing || typeof pricing !== "object" || Array.isArray(pricing)) {
    return false;
  }
  const keys = Object.keys(CONSERVATIVE_PRICING_SCHEDULE);
  return (
    Object.keys(pricing).length === keys.length &&
    keys.every((key) => pricing[key] === CONSERVATIVE_PRICING_SCHEDULE[key])
  );
}

/**
 * Pure offline workload cost estimator reusing the exact conservative pricing
 * formula without depending on the legacy 8-case list or reserveRunBudget's
 * VA-A01 boot-sharing rule. Never authorizes live traffic or reserves credit.
 */
export function estimateBoundedWorkloadBudget({
  provider,
  sessions,
  ttsCharsTotal = 0,
  extraQuotaUsdMicros = 0,
  jobVcpu = 1,
  jobMemoryGib = 1,
  jobMaxSeconds = EXECUTION_ENVELOPE.taskTimeoutSeconds,
  pricing = CONSERVATIVE_PRICING_SCHEDULE,
  maxBudgetUsdMicros = Math.round(MAX_DISPATCH_BUDGET_USD * 1_000_000),
} = {}) {
  const deny = (reason, detail_code, extra = {}) => ({
    ok: false,
    liveAuthorized: false,
    livePasses: 0,
    reservable: false,
    reason,
    detail_code,
    ...extra,
  });
  const perRunCapMicros = Math.round(MAX_DISPATCH_BUDGET_USD * 1_000_000);
  if (
    !Number.isSafeInteger(maxBudgetUsdMicros) ||
    maxBudgetUsdMicros <= 0 ||
    maxBudgetUsdMicros > perRunCapMicros
  ) {
    return deny("invalid_cost_ceiling", "invalid_max_budget_usd_micros");
  }
  if (provider !== "gemini_live" && provider !== "openai_realtime") {
    return deny("budget_unverified", "unknown_provider_pricing");
  }
  // The bounded calculator prices only the audited conservative schedule. A
  // caller-supplied rate or text-token ceiling would move the bound it checks.
  if (!pricingMatchesLockedSchedule(pricing)) {
    return deny("budget_unverified", "pricing_schedule_not_locked");
  }
  if (!Array.isArray(sessions) || sessions.length === 0) {
    return deny("budget_unverified", "invalid_session_list");
  }
  if (sessions.length > EXECUTION_ENVELOPE.maxTotalProviderSessions) {
    return deny("budget_exhausted", "session_count_exceeds_envelope", {
      sessions: sessions.length,
      maxTotalProviderSessions: EXECUTION_ENVELOPE.maxTotalProviderSessions,
    });
  }
  if (
    !Number.isSafeInteger(ttsCharsTotal) ||
    ttsCharsTotal < 0 ||
    !Number.isSafeInteger(extraQuotaUsdMicros) ||
    extraQuotaUsdMicros < 0 ||
    !Number.isFinite(jobVcpu) ||
    jobVcpu < 1 ||
    !Number.isFinite(jobMemoryGib) ||
    jobMemoryGib < 1 ||
    !Number.isSafeInteger(jobMaxSeconds) ||
    jobMaxSeconds < 1 ||
    jobMaxSeconds > EXECUTION_ENVELOPE.taskTimeoutSeconds
  ) {
    return deny("budget_unverified", "invalid_workload_bounds");
  }
  if (jobMaxSeconds < EXECUTION_ENVELOPE.taskTimeoutSeconds) {
    return deny("budget_unverified", "compute_envelope_below_baseline");
  }
  const jobCompute = computeJobComputeUsd({
    jobVcpu,
    jobMemoryGib,
    jobMaxSeconds,
    pricing,
  });
  if (!jobCompute.ok) {
    return deny("budget_unverified", jobCompute.detail_code);
  }
  const baseTextTokens =
    pricing?.gemini_live_max_context_text_tokens_per_session;
  let totalUnits = 0;
  let providerSessionsUsd = 0;
  for (const session of sessions) {
    if (!session || typeof session !== "object") {
      return deny("budget_unverified", "invalid_session_entry");
    }
    const {
      durationSeconds,
      audioInputMaxSecondsPerUnit,
      audioOutputMaxSecondsPerUnit,
      maxContextTextTokensPerSession,
    } = session;
    if (
      !Number.isSafeInteger(durationSeconds) ||
      durationSeconds < EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds ||
      durationSeconds > jobMaxSeconds ||
      !isPositiveFiniteNumber(audioInputMaxSecondsPerUnit) ||
      audioInputMaxSecondsPerUnit <
        EXECUTION_ENVELOPE.perCaseSyntheticCallerAudioMaxSeconds ||
      !isPositiveFiniteNumber(audioOutputMaxSecondsPerUnit) ||
      audioOutputMaxSecondsPerUnit <
        EXECUTION_ENVELOPE.perCaseProviderOutputAudioMaxSeconds ||
      (provider === "gemini_live" &&
        (!isPositiveFiniteNumber(baseTextTokens) ||
          !isPositiveFiniteNumber(maxContextTextTokensPerSession) ||
          maxContextTextTokensPerSession < baseTextTokens))
    ) {
      return deny("budget_unverified", "session_bounds_below_baseline");
    }
    // OpenAI text is only priced as a flat per-session overhead. A declared
    // text-token bound above the fixed range has no rate, so refuse it rather
    // than silently ignoring it (SIP layer refuses the same).
    if (
      provider === "openai_realtime" &&
      maxContextTextTokensPerSession !== undefined &&
      (!isPositiveFiniteNumber(maxContextTextTokensPerSession) ||
        !isPositiveFiniteNumber(baseTextTokens) ||
        maxContextTextTokensPerSession > baseTextTokens)
    ) {
      return deny(
        "budget_unverified",
        "openai_text_tokens_exceed_fixed_overhead_range",
      );
    }
    const unitRate = computeProviderUnitUsd({
      provider,
      pricing,
      audioInputMaxSecondsPerUnit,
      audioOutputMaxSecondsPerUnit,
      maxContextTextTokensPerSession:
        provider === "gemini_live"
          ? maxContextTextTokensPerSession
          : baseTextTokens,
    });
    if (!unitRate.ok) {
      return deny("budget_unverified", unitRate.detail_code);
    }
    const unit =
      durationSeconds / EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds;
    const sessionUsd =
      unit >= 1
        ? unit * unitRate.usd
        : unit * unitRate.audioUsd + unitRate.fixedPerSessionUsd;
    totalUnits += unit;
    providerSessionsUsd += sessionUsd;
  }
  let ttsUsd = 0;
  if (ttsCharsTotal > 0) {
    const tts = computeTtsUsd({ ttsCharsTotal, pricing });
    if (!tts.ok) {
      return deny("budget_unverified", tts.detail_code);
    }
    ttsUsd = tts.usd;
  }
  const extraQuotaUsd = extraQuotaUsdMicros / 1_000_000;
  const totalUsd = roundUsd(
    jobCompute.usd + providerSessionsUsd + ttsUsd + extraQuotaUsd,
  );
  const estimatedUsdMicros = Math.round(totalUsd * 1_000_000);
  const breakdownUsdMicros = {
    cloudRunJobComputeUsdMicros: Math.round(
      roundUsd(jobCompute.usd) * 1_000_000,
    ),
    providerSessionsUsdMicros: Math.round(
      roundUsd(providerSessionsUsd) * 1_000_000,
    ),
    ttsSynthesisUsdMicros: Math.round(roundUsd(ttsUsd) * 1_000_000),
    extraQuotaUsdMicros,
  };
  if (estimatedUsdMicros > maxBudgetUsdMicros) {
    return deny("budget_exhausted", "worst_case_exceeds_cap", {
      sessions: sessions.length,
      costUnits: totalUnits,
      estimatedUsdMicros,
      shortfallUsdMicros: estimatedUsdMicros - maxBudgetUsdMicros,
      breakdownUsdMicros,
    });
  }
  return {
    ok: true,
    liveAuthorized: false,
    livePasses: 0,
    reservable: false,
    reason: null,
    pricing_version: pricing.pricing_version ?? "custom",
    provider,
    sessions: sessions.length,
    costUnits: totalUnits,
    estimatedUsdMicros,
    shortfallUsdMicros: 0,
    breakdownUsdMicros,
  };
}

function calculateRunBudget(
  {
    cases,
    dry_run = true,
    provider = "gemini_live",
    includes_tts = false,
    job_vcpu = 1,
    job_memory_gib = 1,
    job_max_seconds = EXECUTION_ENVELOPE.taskTimeoutSeconds,
    pricing = CONSERVATIVE_PRICING_SCHEDULE,
    prepared_budget,
    max_budget_usd = MAX_DISPATCH_BUDGET_USD,
  },
  withReadonlyProbe,
) {
  if (!Array.isArray(cases) || cases.length === 0) {
    return {
      ok: false,
      reason: "budget_unverified",
      detail_code: "invalid_case_list",
      reserved_usd: null,
      max_budget_usd,
    };
  }
  const jobCompute = computeJobComputeUsd({
    jobVcpu: job_vcpu,
    jobMemoryGib: job_memory_gib,
    jobMaxSeconds: job_max_seconds,
    pricing,
  });
  if (
    !jobCompute.ok ||
    !isPositiveFiniteNumber(max_budget_usd) ||
    max_budget_usd > MAX_DISPATCH_BUDGET_USD
  ) {
    return {
      ok: false,
      reason: "budget_unverified",
      detail_code: "unbounded_or_missing_compute_pricing",
      reserved_usd: null,
      max_budget_usd: MAX_DISPATCH_BUDGET_USD,
    };
  }

  const jobComputeUsd = jobCompute.usd;

  if (dry_run === true) {
    const reservedUsd = roundUsd(jobComputeUsd);
    if (reservedUsd > max_budget_usd) {
      return {
        ok: false,
        reason: "budget_exhausted",
        detail_code: "dry_run_compute_exceeds_cap",
        reserved_usd: reservedUsd,
        max_budget_usd,
      };
    }
    return {
      ok: true,
      reason: null,
      pricing_version: pricing.pricing_version ?? "custom",
      dry_run: true,
      planned_provider_sessions: 0,
      max_total_provider_sessions: EXECUTION_ENVELOPE.maxTotalProviderSessions,
      breakdown_usd: {
        cloud_run_job_compute_usd: roundUsd(jobComputeUsd),
        provider_sessions_usd: 0,
        tts_synthesis_usd: 0,
      },
      reserved_usd: reservedUsd,
      max_budget_usd,
    };
  }

  const prepared = cases.some((id) => PREPARED_CASE_IDS.includes(id));
  const geo = cases.some((id) => id === "VA-G08" || id === "VA-G11");
  if (prepared) {
    if (
      !isPositiveFiniteNumber(prepared_budget?.max_budget_usd) ||
      (geo && !isPositiveFiniteNumber(prepared_budget?.geo_quota_usd))
    ) {
      return {
        ok: false,
        reason: "budget_unverified",
        detail_code: "missing_prepared_quota",
        reserved_usd: null,
        max_budget_usd,
      };
    }
    max_budget_usd = Math.min(max_budget_usd, prepared_budget.max_budget_usd);
  }
  const geoUsd = geo ? prepared_budget.geo_quota_usd : 0;

  // Live provider session count includes reconnects AND the separate
  // connections for confirmation answers (see plannedProviderSessionsForCase).
  // VA-A01 shares the formal main() boot/session trace when combined with other
  // live-session cases, or consumes 1 session when dispatched standalone.
  // Cost units scale linearly by each connection's max duration vs the 60s
  // baseline so VA-R06's two 120s conversation connections reserve 2x each.
  const plannedSessionDurations = [];
  for (const caseId of cases) {
    plannedSessionDurations.push(
      ...plannedProviderSessionDurationsForCase(caseId, provider),
    );
  }
  if (plannedSessionDurations.length === 0 && cases.includes("VA-A01")) {
    plannedSessionDurations.push(
      EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
    );
  }
  if (withReadonlyProbe)
    plannedSessionDurations.push(
      EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
    );
  const plannedSessions = plannedSessionDurations.length;
  const plannedSessionCostUnits = plannedSessionDurations.reduce(
    (sum, sec) =>
      sum + sec / EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
    0,
  );

  if (plannedSessions > EXECUTION_ENVELOPE.maxTotalProviderSessions) {
    return {
      ok: false,
      reason: "budget_exhausted",
      detail_code: "session_count_exceeds_envelope",
      planned_provider_sessions: plannedSessions,
      max_total_provider_sessions: EXECUTION_ENVELOPE.maxTotalProviderSessions,
      reserved_usd: null,
      max_budget_usd,
    };
  }

  const unitRate = computeProviderUnitUsd({ provider, pricing });
  if (!unitRate.ok) {
    return {
      ok: false,
      reason: "budget_unverified",
      detail_code: unitRate.detail_code,
      reserved_usd: null,
      max_budget_usd,
    };
  }
  const perSessionUsd = unitRate.usd;

  let ttsUsd = 0;
  if (includes_tts) {
    const ttsCases =
      cases.filter((id) => LIVE_SESSION_CASE_IDS.has(id)).length +
      (withReadonlyProbe ? 1 : 0);
    const tts = computeTtsUsd({
      ttsCharsTotal: ttsCases * pricing.cloud_tts_max_chars_per_case,
      pricing,
    });
    if (!tts.ok) {
      return {
        ok: false,
        reason: "budget_unverified",
        detail_code: tts.detail_code,
        reserved_usd: null,
        max_budget_usd,
      };
    }
    ttsUsd = tts.usd;
  }

  const providerSessionsUsd = plannedSessionCostUnits * perSessionUsd;
  const reservedUsd = roundUsd(
    jobComputeUsd + providerSessionsUsd + ttsUsd + geoUsd,
  );

  if (reservedUsd > max_budget_usd) {
    return {
      ok: false,
      reason: "budget_exhausted",
      detail_code: "worst_case_exceeds_cap",
      planned_provider_sessions: plannedSessions,
      max_total_provider_sessions: EXECUTION_ENVELOPE.maxTotalProviderSessions,
      breakdown_usd: {
        cloud_run_job_compute_usd: roundUsd(jobComputeUsd),
        provider_sessions_usd: roundUsd(providerSessionsUsd),
        tts_synthesis_usd: roundUsd(ttsUsd),
        ...(geo ? { geo_sandbox_quota_usd: geoUsd } : {}),
      },
      reserved_usd: reservedUsd,
      max_budget_usd,
    };
  }

  return {
    ok: true,
    reason: null,
    pricing_version: pricing.pricing_version ?? "custom",
    dry_run: false,
    provider,
    planned_provider_sessions: plannedSessions,
    max_total_provider_sessions: EXECUTION_ENVELOPE.maxTotalProviderSessions,
    breakdown_usd: {
      cloud_run_job_compute_usd: roundUsd(jobComputeUsd),
      provider_sessions_usd: roundUsd(providerSessionsUsd),
      tts_synthesis_usd: roundUsd(ttsUsd),
      ...(geo ? { geo_sandbox_quota_usd: geoUsd } : {}),
    },
    reserved_usd: reservedUsd,
    max_budget_usd,
  };
}

export function hashOpaqueId(value) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("invalid_opaque_id");
  }
  return createHash("sha256").update(value, "utf8").digest("hex");
}

const FORBIDDEN_ARTIFACT_KEYS = new Set([
  "authorization",
  "access_token",
  "id_token",
  "refresh_token",
  "api_key",
  "password",
  "secret_value",
  "private_key",
  "raw_audio",
  "audio_base64",
  "transcript",
  "raw_transcript",
  "raw_payload",
  "raw_response",
  "raw_exception",
  "stack",
  "phone_number",
  "caller_phone",
  "email",
  "service_account_email",
]);

const DENIED_TEXT_PATTERNS = Object.freeze([
  {
    code: "denied_pattern:bearer_token",
    pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*\b/i,
  },
  {
    code: "denied_pattern:gcp_oauth_token",
    pattern: /\bya29\.[A-Za-z0-9._-]{16,}\b/,
  },
  {
    code: "denied_pattern:jwt_token",
    pattern:
      /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  },
  {
    code: "denied_pattern:openai_key",
    pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/,
  },
  {
    code: "denied_pattern:google_api_key",
    pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/,
  },
  {
    code: "denied_pattern:private_key_pem",
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  },
  {
    code: "denied_pattern:email_address",
    pattern: /\b[A-Za-z0-9._%+-]{2,}@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
  },
  {
    code: "denied_pattern:tw_mobile_phone",
    pattern:
      /(?:\+?886[- ]?9\d{2}[- ]?\d{3}[- ]?\d{3}|\b09\d{2}[- ]?\d{3}[- ]?\d{3}\b)/,
  },
  {
    code: "denied_pattern:tw_landline_phone",
    pattern: /\b0[2-8]-\d{3,4}-\d{4}\b/,
  },
  {
    code: "denied_pattern:stack_trace",
    pattern: /\n\s*at\s+(?:async\s+)?[^\s()]+\s*\([^)]+:\d+:\d+\)/,
  },
]);

export function scanTextForDeniedPatterns(text) {
  if (typeof text !== "string") {
    return { ok: false, violations: ["denied_pattern:non_string_input"] };
  }
  const violations = new Set();
  for (const rule of DENIED_TEXT_PATTERNS) {
    if (rule.pattern.test(text)) {
      violations.add(rule.code);
    }
  }
  return { ok: violations.size === 0, violations: [...violations] };
}

export function scanObjectForDeniedPatterns(value) {
  const violations = new Set();

  function walk(node) {
    if (node === null || node === undefined) return;
    if (typeof node === "string") {
      const result = scanTextForDeniedPatterns(node);
      for (const code of result.violations) violations.add(code);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (typeof node === "object") {
      for (const [key, val] of Object.entries(node)) {
        if (FORBIDDEN_ARTIFACT_KEYS.has(key.toLowerCase())) {
          violations.add(`denied_key:${key.toLowerCase()}`);
        }
        walk(val);
      }
    }
  }

  walk(value);
  return { ok: violations.size === 0, violations: [...violations] };
}

/**
 * Emits one allowlisted structured JSON line only if it passes the privacy gate.
 * Never echoes raw tokens, principals, PII, or stack traces.
 */
export function formatSafeStructuredLog(record) {
  const check = scanObjectForDeniedPatterns(record);
  if (!check.ok) {
    return JSON.stringify({
      d2_harness_channel: "privacy_gate_blocked",
      violations: check.violations,
    });
  }
  return JSON.stringify(record);
}
