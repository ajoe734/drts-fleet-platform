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
  if (
    !pricing ||
    !isPositiveFiniteNumber(pricing.cloud_run_job_vcpu_second_usd) ||
    !isPositiveFiniteNumber(pricing.cloud_run_job_gib_second_usd) ||
    !isPositiveFiniteNumber(job_vcpu) ||
    !isPositiveFiniteNumber(job_memory_gib) ||
    !isPositiveFiniteNumber(job_max_seconds) ||
    job_max_seconds > EXECUTION_ENVELOPE.taskTimeoutSeconds ||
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

  const jobComputeUsd =
    job_max_seconds *
    (job_vcpu * pricing.cloud_run_job_vcpu_second_usd +
      job_memory_gib * pricing.cloud_run_job_gib_second_usd);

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

  let perSessionUsd = 0;
  if (provider === "gemini_live") {
    const requiredRates = [
      pricing.gemini_live_audio_input_tokens_per_second,
      pricing.gemini_live_audio_output_tokens_per_second,
      pricing.gemini_live_max_context_text_tokens_per_session,
      pricing.gemini_live_audio_input_usd_per_million_tokens,
      pricing.gemini_live_audio_output_usd_per_million_tokens,
      pricing.gemini_live_text_input_usd_per_million_tokens,
      pricing.gemini_live_text_output_usd_per_million_tokens,
    ];
    if (!requiredRates.every(isPositiveFiniteNumber)) {
      return {
        ok: false,
        reason: "budget_unverified",
        detail_code: "missing_gemini_pricing",
        reserved_usd: null,
        max_budget_usd,
      };
    }
    const audioInTokens =
      EXECUTION_ENVELOPE.perCaseSyntheticCallerAudioMaxSeconds *
      pricing.gemini_live_audio_input_tokens_per_second;
    const audioOutTokens =
      EXECUTION_ENVELOPE.perCaseProviderOutputAudioMaxSeconds *
      pricing.gemini_live_audio_output_tokens_per_second;
    const textTokens = pricing.gemini_live_max_context_text_tokens_per_session;
    perSessionUsd =
      (audioInTokens / 1_000_000) *
        pricing.gemini_live_audio_input_usd_per_million_tokens +
      (audioOutTokens / 1_000_000) *
        pricing.gemini_live_audio_output_usd_per_million_tokens +
      (textTokens / 1_000_000) *
        pricing.gemini_live_text_input_usd_per_million_tokens +
      (textTokens / 1_000_000) *
        pricing.gemini_live_text_output_usd_per_million_tokens;
  } else if (provider === "openai_realtime") {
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
      return {
        ok: false,
        reason: "budget_unverified",
        detail_code: "missing_openai_pricing",
        reserved_usd: null,
        max_budget_usd,
      };
    }
    const audioInMin =
      EXECUTION_ENVELOPE.perCaseSyntheticCallerAudioMaxSeconds / 60;
    const audioOutMin =
      EXECUTION_ENVELOPE.perCaseProviderOutputAudioMaxSeconds / 60;
    perSessionUsd =
      audioInMin * pricing.openai_realtime_audio_input_usd_per_minute +
      audioOutMin * pricing.openai_realtime_audio_output_usd_per_minute +
      pricing.openai_realtime_text_overhead_usd_per_session;
  } else {
    return {
      ok: false,
      reason: "budget_unverified",
      detail_code: "unknown_provider_pricing",
      reserved_usd: null,
      max_budget_usd,
    };
  }

  let ttsUsd = 0;
  if (includes_tts) {
    if (
      !isPositiveFiniteNumber(pricing.cloud_tts_usd_per_million_chars) ||
      !isPositiveFiniteNumber(pricing.cloud_tts_max_chars_per_case)
    ) {
      return {
        ok: false,
        reason: "budget_unverified",
        detail_code: "missing_tts_pricing",
        reserved_usd: null,
        max_budget_usd,
      };
    }
    const ttsCases =
      cases.filter((id) => LIVE_SESSION_CASE_IDS.has(id)).length +
      (withReadonlyProbe ? 1 : 0);
    ttsUsd =
      ((ttsCases * pricing.cloud_tts_max_chars_per_case) / 1_000_000) *
      pricing.cloud_tts_usd_per_million_chars;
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
