export const PRICING_SCHEDULE_VERSION =
  "2026-12-26.voice-provider-comparison.v2";

export const DEFAULT_PROVIDER_BUDGET_CAPS_USD = Object.freeze({
  openai_realtime: 5.0,
  gemini_live: 2.0,
});

export const DEFAULT_MAX_CALL_DURATION_MS = 180_000;
export const MAX_ALLOWED_CALL_DURATION_MS = 3_600_000;
export const DEFAULT_MAX_RESPONSES_PER_CALL = 30;
export const MAX_ALLOWED_RESPONSES_PER_CALL = 500;
export const MAX_RETRIES = 0;

export const SUPPORTED_OPENAI_MODELS = Object.freeze([
  "gpt-realtime",
  "gpt-realtime-2.1",
]);

export const SUPPORTED_GEMINI_MODELS = Object.freeze([
  "gemini-live-2.5-flash-native-audio",
  "gemini-3.8-live",
]);

export const UNMETERED_CONNECTION_UPPER_BOUND_USD = Object.freeze({
  openai_realtime: 0.05,
  gemini_live: 0.02,
});

export const UNMETERED_RESPONSE_UPPER_BOUND_USD = Object.freeze({
  openai_realtime: 0.18,
  gemini_live: 0.06,
});

/**
 * Per-1M-token USD unit pricing.
 * OpenAI rates match the task brief / official gpt-realtime-2.1 docs
 * (audio input $32, audio output $64, cached input $0.40).
 * Gemini rates match tests/e2e/voice-audio/provider/full-booking/policy.mjs
 * (audio input $3, audio output $12).
 */
export const PROVIDER_UNIT_PRICING = Object.freeze({
  openai_realtime: Object.freeze({
    audio_input_usd_per_million: 32.0,
    audio_output_usd_per_million: 64.0,
    cached_audio_input_usd_per_million: 0.4,
    text_input_usd_per_million: 4.0,
    text_output_usd_per_million: 24.0,
    cached_text_input_usd_per_million: 0.4,
    audio_input_tokens_per_second: 10,
    audio_output_tokens_per_second: 20,
    base_prompt_text_tokens_per_turn: 1_200,
    conservative_text_input_tokens_per_call: 4_000,
    conservative_text_output_tokens_per_call: 800,
    text_output_tokens_per_turn: 100,
    audio_output_tokens_per_response_max: 300,
    conservative_context_audio_multiplier: 1.5,
  }),
  gemini_live: Object.freeze({
    audio_input_usd_per_million: 3.0,
    audio_output_usd_per_million: 12.0,
    cached_audio_input_usd_per_million: 0.75,
    text_input_usd_per_million: 0.5,
    text_output_usd_per_million: 2.0,
    cached_text_input_usd_per_million: 0.125,
    audio_input_tokens_per_second: 32,
    audio_output_tokens_per_second: 32,
    base_prompt_tokens_per_turn: 1_200,
    context_tokens_per_second: 75,
    output_overhead_tokens_per_turn: 120,
    audio_output_tokens_per_response_max: 320,
    max_confirmation_child_connections: 3,
    conservative_text_input_tokens_per_call: 12_000,
    conservative_text_output_tokens_per_call: 12_000,
    conservative_context_audio_multiplier: 1.25,
  }),
});

export const PROVIDER_MODEL_PRICING = Object.freeze({
  openai_realtime: Object.freeze({
    "gpt-realtime": PROVIDER_UNIT_PRICING.openai_realtime,
    "gpt-realtime-2.1": PROVIDER_UNIT_PRICING.openai_realtime,
  }),
  gemini_live: Object.freeze({
    "gemini-live-2.5-flash-native-audio": PROVIDER_UNIT_PRICING.gemini_live,
    "gemini-3.8-live": Object.freeze({
      ...PROVIDER_UNIT_PRICING.gemini_live,
      text_input_usd_per_million: 0.75,
      text_output_usd_per_million: 4.5,
      cached_text_input_usd_per_million: 0.1875,
    }),
  }),
});

/**
 * Conservative Google ancillary pricing shared across BOTH OpenAI and Gemini
 * comparison runs (charged against the single US$2 Google cap).
 */
export const GOOGLE_ANCILLARY_PRICING = Object.freeze({
  cloud_tts_usd_per_million_chars: 16.0,
  maps_geocode_usd_per_1000_requests: 5.0,
  maps_places_autocomplete_usd_per_1000_requests: 17.0,
  maps_places_search_usd_per_1000_requests: 32.0,
  maps_default_usd_per_1000_requests: 32.0,
});

const MAPS_SKU_RATE_KEY = Object.freeze({
  geocode: "maps_geocode_usd_per_1000_requests",
  places_autocomplete: "maps_places_autocomplete_usd_per_1000_requests",
  places_search: "maps_places_search_usd_per_1000_requests",
  default: "maps_default_usd_per_1000_requests",
});

function isNonNegativeInt(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInt(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isPositiveFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function ceilUsdMicros(amount) {
  // Snap sub-nanodollar IEEE-754 representation noise (e.g. 5 - 4.8 = 0.20000000000000018)
  // before ceiling to integer micros.
  return Math.ceil(Math.round(amount * 1_000_000_000) / 1_000) / 1_000_000;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isSupportedProviderModel(provider, modelId) {
  if (typeof modelId !== "string" || !modelId.trim()) return false;
  const models = PROVIDER_MODEL_PRICING[provider];
  if (!models) return false;
  return Object.hasOwn(models, modelId.trim());
}

export function resolveModelPricing(
  provider,
  modelId,
  { requireKnownModel = false, pricingSchedule = null } = {},
) {
  if (pricingSchedule && pricingSchedule[provider]) {
    if (requireKnownModel && !isSupportedProviderModel(provider, modelId)) {
      throw new Error(
        `pricing_unavailable_for_model:${String(provider)}:${String(modelId)}`,
      );
    }
    return pricingSchedule[provider];
  }
  const models = PROVIDER_MODEL_PRICING[provider];
  if (!models) {
    throw new Error(`pricing_unavailable_for_provider:${String(provider)}`);
  }
  const trimmed = typeof modelId === "string" ? modelId.trim() : "";
  if (Object.hasOwn(models, trimmed)) {
    return models[trimmed];
  }
  if (requireKnownModel) {
    throw new Error(
      `pricing_unavailable_for_model:${String(provider)}:${String(modelId)}`,
    );
  }
  return PROVIDER_UNIT_PRICING[provider];
}

export function computeGoogleTtsCostUsd(
  charCount,
  pricing = GOOGLE_ANCILLARY_PRICING,
) {
  if (!isNonNegativeInt(charCount)) {
    throw new Error("invalid_tts_char_count");
  }
  const rate = pricing?.cloud_tts_usd_per_million_chars;
  if (!isPositiveFiniteNumber(rate)) {
    throw new Error("invalid_tts_pricing");
  }
  return ceilUsdMicros((charCount / 1_000_000) * rate);
}

export function computeGoogleMapsCostUsd(
  requestCount,
  sku = "default",
  pricing = GOOGLE_ANCILLARY_PRICING,
) {
  if (!isNonNegativeInt(requestCount)) {
    throw new Error("invalid_maps_request_count");
  }
  const rateKey = Object.hasOwn(MAPS_SKU_RATE_KEY, sku)
    ? MAPS_SKU_RATE_KEY[sku]
    : null;
  if (!rateKey) {
    throw new Error(`unknown_maps_sku:${String(sku)}`);
  }
  const rate = pricing?.[rateKey];
  if (!isPositiveFiniteNumber(rate)) {
    throw new Error("invalid_maps_pricing");
  }
  return ceilUsdMicros((requestCount / 1_000) * rate);
}

/**
 * Parses OpenAI Realtime `response.done.response.usage` into a strict,
 * validated token breakdown. Returns `null` on missing, negative, non-finite,
 * or inconsistent payloads so callers fail closed instead of treating errors
 * as zero cost.
 */
export function parseOpenAiUsagePayload(raw) {
  if (!isPlainObject(raw)) return null;
  const totalTokens = raw.total_tokens;
  const inputTokens = raw.input_tokens;
  const outputTokens = raw.output_tokens;
  if (
    !isNonNegativeInt(totalTokens) ||
    !isNonNegativeInt(inputTokens) ||
    !isNonNegativeInt(outputTokens)
  ) {
    return null;
  }
  if (totalTokens === 0 && (inputTokens > 0 || outputTokens > 0)) {
    return null;
  }
  if (inputTokens + outputTokens > totalTokens) {
    return null;
  }

  const inDetails = isPlainObject(raw.input_token_details)
    ? raw.input_token_details
    : null;
  const outDetails = isPlainObject(raw.output_token_details)
    ? raw.output_token_details
    : null;

  let cachedAudioInputTokens = 0;
  let cachedTextInputTokens = 0;
  let uncachedAudioInputTokens = 0;
  let uncachedTextInputTokens = 0;
  let breakdownAvailable = false;

  if (inDetails) {
    const cachedTotal = inDetails.cached_tokens ?? 0;
    const textTotal = inDetails.text_tokens;
    const audioTotal = inDetails.audio_tokens;
    if (!isNonNegativeInt(cachedTotal) || cachedTotal > inputTokens) {
      return null;
    }
    if (textTotal !== undefined && !isNonNegativeInt(textTotal)) return null;
    if (audioTotal !== undefined && !isNonNegativeInt(audioTotal)) return null;

    const cachedDetails = isPlainObject(inDetails.cached_tokens_details)
      ? inDetails.cached_tokens_details
      : null;

    if (cachedDetails) {
      const cText = cachedDetails.text_tokens ?? 0;
      const cAudio = cachedDetails.audio_tokens ?? 0;
      if (!isNonNegativeInt(cText) || !isNonNegativeInt(cAudio)) return null;
      if (cText + cAudio > cachedTotal) return null;
      cachedTextInputTokens = cText;
      cachedAudioInputTokens = cAudio;
      const remainderCached = cachedTotal - cText - cAudio;
      if (remainderCached > 0) {
        cachedAudioInputTokens += remainderCached;
      }
    } else if (cachedTotal > 0) {
      const textCap = textTotal ?? 0;
      cachedTextInputTokens = Math.min(cachedTotal, textCap);
      cachedAudioInputTokens = cachedTotal - cachedTextInputTokens;
    }

    if (textTotal !== undefined || audioTotal !== undefined) {
      const reportedAudio = audioTotal ?? 0;
      const reportedText = textTotal ?? 0;
      if (reportedAudio + reportedText > inputTokens) {
        return null;
      }
      const unattributedInput = inputTokens - reportedAudio - reportedText;
      uncachedAudioInputTokens = Math.max(
        0,
        reportedAudio - cachedAudioInputTokens,
      );
      uncachedTextInputTokens = Math.max(
        0,
        reportedText - cachedTextInputTokens,
      );
      uncachedAudioInputTokens += unattributedInput;
      const sumAccounted =
        uncachedAudioInputTokens +
        uncachedTextInputTokens +
        cachedAudioInputTokens +
        cachedTextInputTokens;
      if (sumAccounted !== inputTokens) {
        uncachedAudioInputTokens = Math.max(0, inputTokens - cachedTotal);
        uncachedTextInputTokens = 0;
        cachedAudioInputTokens = cachedTotal;
        cachedTextInputTokens = 0;
      }
      breakdownAvailable = true;
    } else {
      uncachedAudioInputTokens = inputTokens - cachedTotal;
      cachedAudioInputTokens = cachedTotal;
      cachedTextInputTokens = 0;
    }
  } else {
    uncachedAudioInputTokens = inputTokens;
  }

  let audioOutputTokens = 0;
  let textOutputTokens = 0;
  if (outDetails) {
    const outText = outDetails.text_tokens;
    const outAudio = outDetails.audio_tokens;
    if (outText !== undefined && !isNonNegativeInt(outText)) return null;
    if (outAudio !== undefined && !isNonNegativeInt(outAudio)) return null;
    if (outText !== undefined || outAudio !== undefined) {
      const a = outAudio ?? 0;
      const t = outText ?? 0;
      if (a + t > outputTokens) return null;
      audioOutputTokens = a + (outputTokens - a - t);
      textOutputTokens = t;
    } else {
      audioOutputTokens = outputTokens;
    }
  } else {
    audioOutputTokens = outputTokens;
  }

  const unattributedTotal = totalTokens - inputTokens - outputTokens;
  if (unattributedTotal > 0) {
    audioOutputTokens += unattributedTotal;
  }

  return {
    total_tokens: totalTokens,
    input_tokens: inputTokens,
    output_tokens: outputTokens + unattributedTotal,
    uncached_audio_input_tokens: uncachedAudioInputTokens,
    cached_audio_input_tokens: cachedAudioInputTokens,
    uncached_text_input_tokens: uncachedTextInputTokens,
    cached_text_input_tokens: cachedTextInputTokens,
    audio_output_tokens: audioOutputTokens,
    text_output_tokens: textOutputTokens,
    breakdown_available: breakdownAvailable,
  };
}

function sumGeminiModalityDetails(details, targetModality) {
  if (!Array.isArray(details)) return { matched: 0, found: false };
  let matched = 0;
  let found = false;
  for (const entry of details) {
    if (!isPlainObject(entry)) return null;
    const count = entry.tokenCount;
    if (!isNonNegativeInt(count)) return null;
    const modality =
      typeof entry.modality === "string" ? entry.modality.toUpperCase() : "";
    if (modality === targetModality) {
      matched += count;
      found = true;
    }
  }
  return { matched, found };
}

/**
 * Parses Gemini Live `usageMetadata` into a strict, validated token breakdown.
 * Supports BOTH `responseTokenCount` (Live API) and `candidatesTokenCount`
 * (Vertex/generateContent), as well as omitted output field, and prices
 * `thoughtsTokenCount`, `toolUsePromptTokenCount`, and any unattributed
 * `total - prompt - output` remainder conservatively at the audio output rate
 * without double counting.
 */
export function parseGeminiUsagePayload(raw) {
  if (!isPlainObject(raw)) return null;
  const totalTokens = raw.totalTokenCount;
  const inputTokens = raw.promptTokenCount;
  if (!isPositiveInt(totalTokens) || !isNonNegativeInt(inputTokens)) {
    return null;
  }
  if (inputTokens > totalTokens) {
    return null;
  }

  const hasResponseCount = raw.responseTokenCount !== undefined;
  const hasCandidatesCount = raw.candidatesTokenCount !== undefined;
  if (hasResponseCount && !isNonNegativeInt(raw.responseTokenCount)) {
    return null;
  }
  if (hasCandidatesCount && !isNonNegativeInt(raw.candidatesTokenCount)) {
    return null;
  }
  if (
    hasResponseCount &&
    hasCandidatesCount &&
    raw.responseTokenCount !== raw.candidatesTokenCount
  ) {
    // Reject conflicting output counts to avoid silent under- or double-counting.
    return null;
  }

  const thoughtsTokens = raw.thoughtsTokenCount ?? 0;
  const toolUsePromptTokens = raw.toolUsePromptTokenCount ?? 0;
  if (
    !isNonNegativeInt(thoughtsTokens) ||
    !isNonNegativeInt(toolUsePromptTokens)
  ) {
    return null;
  }

  let reportedOutputTokens;
  if (!hasResponseCount && !hasCandidatesCount) {
    if (inputTokens + thoughtsTokens + toolUsePromptTokens > totalTokens) {
      return null;
    }
    reportedOutputTokens =
      totalTokens - inputTokens - thoughtsTokens - toolUsePromptTokens;
  } else {
    reportedOutputTokens = hasResponseCount
      ? raw.responseTokenCount
      : raw.candidatesTokenCount;
    if (
      inputTokens +
        reportedOutputTokens +
        thoughtsTokens +
        toolUsePromptTokens >
      totalTokens
    ) {
      return null;
    }
  }

  const unattributedTokens =
    totalTokens -
    inputTokens -
    reportedOutputTokens -
    thoughtsTokens -
    toolUsePromptTokens;
  const extraOutputPricedTokens =
    thoughtsTokens + toolUsePromptTokens + unattributedTokens;
  const effectiveOutputTokens = totalTokens - inputTokens;

  const cachedTotal = raw.cachedContentTokenCount ?? 0;
  if (!isNonNegativeInt(cachedTotal) || cachedTotal > inputTokens) {
    return null;
  }

  let uncachedAudioInputTokens = 0;
  let cachedAudioInputTokens = 0;
  let uncachedTextInputTokens = 0;
  let cachedTextInputTokens = 0;
  let breakdownAvailable = false;

  if (Array.isArray(raw.promptTokensDetails)) {
    const audio = sumGeminiModalityDetails(raw.promptTokensDetails, "AUDIO");
    const text = sumGeminiModalityDetails(raw.promptTokensDetails, "TEXT");
    if (!audio || !text) return null;
    if (audio.matched + text.matched > inputTokens) return null;
    const unattributed = inputTokens - audio.matched - text.matched;
    const cachedText = Math.min(cachedTotal, text.matched);
    const cachedAudio = Math.min(cachedTotal - cachedText, audio.matched);
    cachedTextInputTokens = cachedText;
    cachedAudioInputTokens = cachedAudio;
    uncachedTextInputTokens = text.matched - cachedText;
    uncachedAudioInputTokens = audio.matched - cachedAudio + unattributed;
    breakdownAvailable = true;
  } else {
    uncachedAudioInputTokens = inputTokens - cachedTotal;
    cachedAudioInputTokens = cachedTotal;
  }

  let audioOutputTokens = 0;
  let textOutputTokens = 0;
  const outDetailsArray = Array.isArray(raw.responseTokensDetails)
    ? raw.responseTokensDetails
    : Array.isArray(raw.candidatesTokensDetails)
      ? raw.candidatesTokensDetails
      : null;
  if (outDetailsArray) {
    const audio = sumGeminiModalityDetails(outDetailsArray, "AUDIO");
    const text = sumGeminiModalityDetails(outDetailsArray, "TEXT");
    if (!audio || !text) return null;
    if (audio.matched + text.matched > reportedOutputTokens) return null;
    audioOutputTokens =
      audio.matched +
      (reportedOutputTokens - audio.matched - text.matched) +
      extraOutputPricedTokens;
    textOutputTokens = text.matched;
  } else {
    audioOutputTokens = effectiveOutputTokens;
  }

  return {
    total_tokens: totalTokens,
    input_tokens: inputTokens,
    output_tokens: effectiveOutputTokens,
    reported_output_tokens: reportedOutputTokens,
    thoughts_tokens: thoughtsTokens,
    tool_use_prompt_tokens: toolUsePromptTokens,
    unattributed_tokens: unattributedTokens,
    uncached_audio_input_tokens: uncachedAudioInputTokens,
    cached_audio_input_tokens: cachedAudioInputTokens,
    uncached_text_input_tokens: uncachedTextInputTokens,
    cached_text_input_tokens: cachedTextInputTokens,
    audio_output_tokens: audioOutputTokens,
    text_output_tokens: textOutputTokens,
    breakdown_available: breakdownAvailable,
  };
}

export function normalizeProviderUsage(provider, raw) {
  if (provider === "openai_realtime") return parseOpenAiUsagePayload(raw);
  if (provider === "gemini_live") return parseGeminiUsagePayload(raw);
  return null;
}

export function computeUsageCostUsd(
  provider,
  normalizedUsage,
  pricingSchedule = PROVIDER_UNIT_PRICING,
  modelId = undefined,
) {
  const rates =
    modelId && pricingSchedule === PROVIDER_UNIT_PRICING
      ? resolveModelPricing(provider, modelId)
      : pricingSchedule?.[provider];
  if (!rates || !isPlainObject(normalizedUsage)) {
    throw new Error(`pricing_unavailable_for_provider:${String(provider)}`);
  }
  const perMillion = 1_000_000;
  const rawCost =
    (normalizedUsage.uncached_audio_input_tokens / perMillion) *
      rates.audio_input_usd_per_million +
    (normalizedUsage.cached_audio_input_tokens / perMillion) *
      rates.cached_audio_input_usd_per_million +
    (normalizedUsage.uncached_text_input_tokens / perMillion) *
      rates.text_input_usd_per_million +
    (normalizedUsage.cached_text_input_tokens / perMillion) *
      rates.cached_text_input_usd_per_million +
    (normalizedUsage.audio_output_tokens / perMillion) *
      rates.audio_output_usd_per_million +
    (normalizedUsage.text_output_tokens / perMillion) *
      rates.text_output_usd_per_million;
  if (!Number.isFinite(rawCost) || rawCost < 0) {
    throw new Error("invalid_computed_usage_cost");
  }
  return ceilUsdMicros(rawCost);
}

/**
 * Conservative worst-case single-call USD upper bound accounting for
 * quadratic multi-turn context re-computation (zero caching), full call
 * duration, maximum enforceable responses per call, and Gemini confirmation
 * child connections. Throws if the usage envelope is unbounded.
 */
export function estimateConservativeCallUpperBoundUsd({
  provider,
  modelId,
  maxCallDurationMs = DEFAULT_MAX_CALL_DURATION_MS,
  maxResponsesPerCall = DEFAULT_MAX_RESPONSES_PER_CALL,
  pricingSchedule = PROVIDER_UNIT_PRICING,
}) {
  if (
    !isPositiveFiniteNumber(maxCallDurationMs) ||
    maxCallDurationMs > MAX_ALLOWED_CALL_DURATION_MS
  ) {
    throw new Error("unbounded_call_usage_envelope:max_call_duration_ms");
  }
  if (
    !isPositiveInt(maxResponsesPerCall) ||
    maxResponsesPerCall > MAX_ALLOWED_RESPONSES_PER_CALL
  ) {
    throw new Error("unbounded_call_usage_envelope:max_responses_per_call");
  }
  const rates =
    modelId && pricingSchedule === PROVIDER_UNIT_PRICING
      ? resolveModelPricing(provider, modelId)
      : pricingSchedule?.[provider];
  if (!rates) {
    throw new Error(`pricing_unavailable_for_provider:${String(provider)}`);
  }

  const maxSeconds = maxCallDurationMs / 1000;
  const turns = maxResponsesPerCall;
  const turnMultiplier = (turns + 1) / 2;

  if (provider === "gemini_live") {
    const basePrompt = rates.base_prompt_tokens_per_turn ?? 1_200;
    const contextPerSec = rates.context_tokens_per_second ?? 75;
    const cumulativeContext = maxSeconds * contextPerSec;
    const totalInputTokens =
      turns * basePrompt + turnMultiplier * cumulativeContext;
    const outputOverhead = rates.output_overhead_tokens_per_turn ?? 120;
    const totalOutputTokens =
      maxSeconds * 0.55 * rates.audio_output_tokens_per_second +
      turns * outputOverhead;
    const childConnections = rates.max_confirmation_child_connections ?? 3;
    const childConnectionsUsd =
      childConnections * UNMETERED_CONNECTION_UPPER_BOUND_USD.gemini_live;
    const cost =
      (totalInputTokens / 1_000_000) * rates.audio_input_usd_per_million +
      (totalOutputTokens / 1_000_000) * rates.audio_output_usd_per_million +
      childConnectionsUsd;
    return ceilUsdMicros(cost);
  }

  if (provider === "openai_realtime") {
    const basePromptText = rates.base_prompt_text_tokens_per_turn ?? 1_200;
    const cumulativeAudioIn = maxSeconds * rates.audio_input_tokens_per_second;
    const reSentAudioIn = turnMultiplier * cumulativeAudioIn;
    const totalTextIn = turns * basePromptText;
    const totalAudioOut =
      maxSeconds * 0.55 * rates.audio_output_tokens_per_second;
    const totalTextOut = turns * (rates.text_output_tokens_per_turn ?? 100);
    const cost =
      (reSentAudioIn / 1_000_000) * rates.audio_input_usd_per_million +
      (totalTextIn / 1_000_000) * rates.text_input_usd_per_million +
      (totalAudioOut / 1_000_000) * rates.audio_output_usd_per_million +
      (totalTextOut / 1_000_000) * rates.text_output_usd_per_million;
    return ceilUsdMicros(cost);
  }

  throw new Error(`pricing_unavailable_for_provider:${String(provider)}`);
}

/**
 * Estimates the worst-case USD cost of ONE additional response at end-of-call
 * context size. Used to hang up BEFORE crossing the provider cap mid-call.
 */
export function estimateMaxSingleResponseCostUsd({
  provider,
  modelId,
  maxCallDurationMs = DEFAULT_MAX_CALL_DURATION_MS,
  pricingSchedule = PROVIDER_UNIT_PRICING,
}) {
  if (
    !isPositiveFiniteNumber(maxCallDurationMs) ||
    maxCallDurationMs > MAX_ALLOWED_CALL_DURATION_MS
  ) {
    throw new Error("unbounded_call_usage_envelope:max_call_duration_ms");
  }
  const rates =
    modelId && pricingSchedule === PROVIDER_UNIT_PRICING
      ? resolveModelPricing(provider, modelId)
      : pricingSchedule?.[provider];
  if (!rates) {
    throw new Error(`pricing_unavailable_for_provider:${String(provider)}`);
  }
  const maxSeconds = maxCallDurationMs / 1000;
  if (provider === "gemini_live") {
    const basePrompt = rates.base_prompt_tokens_per_turn ?? 1_200;
    const contextPerSec = rates.context_tokens_per_second ?? 75;
    const maxInputTokens = basePrompt + maxSeconds * contextPerSec;
    const maxOutputTokens =
      (rates.audio_output_tokens_per_response_max ?? 320) +
      (rates.output_overhead_tokens_per_turn ?? 120);
    const computed =
      (maxInputTokens / 1_000_000) * rates.audio_input_usd_per_million +
      (maxOutputTokens / 1_000_000) * rates.audio_output_usd_per_million;
    return Math.max(
      UNMETERED_RESPONSE_UPPER_BOUND_USD.gemini_live,
      ceilUsdMicros(computed),
    );
  }
  if (provider === "openai_realtime") {
    const basePromptText = rates.base_prompt_text_tokens_per_turn ?? 1_200;
    const maxAudioIn = maxSeconds * rates.audio_input_tokens_per_second;
    const maxAudioOut = rates.audio_output_tokens_per_response_max ?? 300;
    const maxTextOut = rates.text_output_tokens_per_turn ?? 100;
    const computed =
      ((maxAudioIn / 1_000_000) * rates.audio_input_usd_per_million +
        (basePromptText / 1_000_000) * rates.text_input_usd_per_million +
        (maxAudioOut / 1_000_000) * rates.audio_output_usd_per_million +
        (maxTextOut / 1_000_000) * rates.text_output_usd_per_million) *
      2;
    return Math.max(
      UNMETERED_RESPONSE_UPPER_BOUND_USD.openai_realtime,
      ceilUsdMicros(computed),
    );
  }
  throw new Error(`pricing_unavailable_for_provider:${String(provider)}`);
}

/**
 * Shared Google budget ledger covering Vertex Gemini Live, Cloud TTS, and Maps
 * across BOTH OpenAI and Gemini comparison runs under a single hard cap (US$2).
 */
export class GoogleSharedBudgetLedger {
  constructor({
    capUsd = DEFAULT_PROVIDER_BUDGET_CAPS_USD.gemini_live,
    priorVertexSpentUsd = 0,
    priorTtsSpentUsd = 0,
    priorMapsSpentUsd = 0,
    priorUnsettledReservedUsd = 0,
    priorTtsCharsTotal = 0,
    priorTtsRequestCount = 0,
    priorMapsRequestCount = 0,
    pricing = GOOGLE_ANCILLARY_PRICING,
    onMutation = null,
  } = {}) {
    if (!isPositiveFiniteNumber(capUsd)) {
      throw new Error("invalid_google_cap_usd");
    }
    if (
      !isNonNegativeFiniteNumber(priorVertexSpentUsd) ||
      !isNonNegativeFiniteNumber(priorTtsSpentUsd) ||
      !isNonNegativeFiniteNumber(priorMapsSpentUsd) ||
      !isNonNegativeFiniteNumber(priorUnsettledReservedUsd)
    ) {
      throw new Error("invalid_google_prior_spend");
    }
    this.capUsd = capUsd;
    this.pricing = pricing;
    this.onMutation = typeof onMutation === "function" ? onMutation : null;

    this.vertexSpentUsd = ceilUsdMicros(priorVertexSpentUsd);
    this.ttsSpentUsd = ceilUsdMicros(priorTtsSpentUsd);
    this.mapsSpentUsd = ceilUsdMicros(priorMapsSpentUsd);
    this.unsettledReservedUsd = ceilUsdMicros(priorUnsettledReservedUsd);
    this.ttsCharsTotal = isNonNegativeInt(priorTtsCharsTotal)
      ? priorTtsCharsTotal
      : 0;
    this.ttsRequestCount = isNonNegativeInt(priorTtsRequestCount)
      ? priorTtsRequestCount
      : 0;
    this.mapsRequestCount = isNonNegativeInt(priorMapsRequestCount)
      ? priorMapsRequestCount
      : 0;
    this.mapsBySku = {};

    this.activeReservations = new Map();
    this.reservationSeq = 0;
    this.stopped = false;
    this.stopReason = null;
    if (this.spentUsd >= this.capUsd) {
      this.stopped = true;
      this.stopReason = "google_budget_exhausted_prior_spend";
    }
  }

  get spentUsd() {
    return ceilUsdMicros(
      this.vertexSpentUsd + this.ttsSpentUsd + this.mapsSpentUsd,
    );
  }

  get activeReservedUsd() {
    let sum = 0;
    for (const r of this.activeReservations.values()) {
      sum += r.amountUsd;
    }
    return ceilUsdMicros(sum);
  }

  get committedUsd() {
    return ceilUsdMicros(
      this.spentUsd + this.unsettledReservedUsd + this.activeReservedUsd,
    );
  }

  get remainingUsd() {
    return Math.max(0, ceilUsdMicros(this.capUsd - this.committedUsd));
  }

  #nextReservationId(kind) {
    this.reservationSeq += 1;
    return `${kind}-${this.reservationSeq}`;
  }

  #notify(event, payload = {}) {
    this.onMutation?.({
      event,
      ...payload,
      summary: this.getSummary(),
    });
  }

  canReserve(amountUsd, reasonCode = "google_budget_cap_exceeded") {
    if (!isNonNegativeFiniteNumber(amountUsd)) {
      throw new Error("invalid_google_reservation_amount");
    }
    if (this.stopped) {
      return {
        allowed: false,
        reason: this.stopReason,
        committed_usd: this.committedUsd,
        cap_usd: this.capUsd,
        requested_usd: ceilUsdMicros(amountUsd),
      };
    }
    const projected = ceilUsdMicros(this.committedUsd + amountUsd);
    if (this.committedUsd >= this.capUsd || projected > this.capUsd) {
      this.stopped = true;
      this.stopReason = reasonCode;
      this.#notify("budget_stop", {
        reason: reasonCode,
        requestedUsd: amountUsd,
      });
      return {
        allowed: false,
        reason: reasonCode,
        committed_usd: this.committedUsd,
        projected_usd: projected,
        cap_usd: this.capUsd,
        requested_usd: ceilUsdMicros(amountUsd),
      };
    }
    return {
      allowed: true,
      reason: null,
      committed_usd: this.committedUsd,
      projected_usd: projected,
      cap_usd: this.capUsd,
      requested_usd: ceilUsdMicros(amountUsd),
    };
  }

  reserveTts({ chars, sourceProvider = "unknown", label = null }) {
    const costUsd = computeGoogleTtsCostUsd(chars, this.pricing);
    const check = this.canReserve(
      costUsd,
      "google_budget_cap_exceeded_before_tts",
    );
    if (!check.allowed) {
      return { ok: false, allowed: false, ...check };
    }
    const reservationId = this.#nextReservationId("tts");
    this.activeReservations.set(reservationId, {
      kind: "tts",
      amountUsd: costUsd,
      chars,
      sourceProvider,
      label,
    });
    this.#notify("reserve_tts", {
      reservationId,
      amountUsd: costUsd,
      chars,
      sourceProvider,
    });
    return {
      ok: true,
      allowed: true,
      reservationId,
      reserved_usd: costUsd,
      committed_usd: this.committedUsd,
      cap_usd: this.capUsd,
    };
  }

  commitTts(reservationId, { actualChars } = {}) {
    const res = this.activeReservations.get(reservationId);
    if (!res || res.kind !== "tts") {
      throw new Error(`unknown_tts_reservation:${String(reservationId)}`);
    }
    const chars = actualChars !== undefined ? actualChars : res.chars;
    const actualCostUsd = computeGoogleTtsCostUsd(chars, this.pricing);
    this.activeReservations.delete(reservationId);
    this.ttsSpentUsd = ceilUsdMicros(this.ttsSpentUsd + actualCostUsd);
    this.ttsCharsTotal += chars;
    this.ttsRequestCount += 1;
    if (this.spentUsd >= this.capUsd && !this.stopped) {
      this.stopped = true;
      this.stopReason = "google_budget_cap_reached_after_tts";
    }
    this.#notify("commit_tts", {
      reservationId,
      actualCostUsd,
      chars,
      sourceProvider: res.sourceProvider,
    });
    return {
      ok: !this.stopped,
      cost_usd: actualCostUsd,
      total_spent_usd: this.spentUsd,
      stopped: this.stopped,
      stop_reason: this.stopReason,
    };
  }

  reserveMaps({
    requestCount = 1,
    sku = "default",
    sourceProvider = "unknown",
    label = null,
  } = {}) {
    const costUsd = computeGoogleMapsCostUsd(requestCount, sku, this.pricing);
    const check = this.canReserve(
      costUsd,
      "google_budget_cap_exceeded_before_maps",
    );
    if (!check.allowed) {
      return { ok: false, allowed: false, ...check };
    }
    const reservationId = this.#nextReservationId("maps");
    this.activeReservations.set(reservationId, {
      kind: "maps",
      amountUsd: costUsd,
      requestCount,
      sku,
      sourceProvider,
      label,
    });
    this.#notify("reserve_maps", {
      reservationId,
      amountUsd: costUsd,
      requestCount,
      sku,
      sourceProvider,
    });
    return {
      ok: true,
      allowed: true,
      reservationId,
      reserved_usd: costUsd,
      committed_usd: this.committedUsd,
      cap_usd: this.capUsd,
    };
  }

  commitMaps(reservationId, { actualRequestCount, sku } = {}) {
    const res = this.activeReservations.get(reservationId);
    if (!res || res.kind !== "maps") {
      throw new Error(`unknown_maps_reservation:${String(reservationId)}`);
    }
    const count =
      actualRequestCount !== undefined ? actualRequestCount : res.requestCount;
    const effectiveSku = sku ?? res.sku;
    const actualCostUsd = computeGoogleMapsCostUsd(
      count,
      effectiveSku,
      this.pricing,
    );
    this.activeReservations.delete(reservationId);
    this.mapsSpentUsd = ceilUsdMicros(this.mapsSpentUsd + actualCostUsd);
    this.mapsRequestCount += count;
    this.mapsBySku[effectiveSku] = (this.mapsBySku[effectiveSku] ?? 0) + count;
    if (this.spentUsd >= this.capUsd && !this.stopped) {
      this.stopped = true;
      this.stopReason = "google_budget_cap_reached_after_maps";
    }
    this.#notify("commit_maps", {
      reservationId,
      actualCostUsd,
      requestCount: count,
      sku: effectiveSku,
      sourceProvider: res.sourceProvider,
    });
    return {
      ok: !this.stopped,
      cost_usd: actualCostUsd,
      total_spent_usd: this.spentUsd,
      stopped: this.stopped,
      stop_reason: this.stopReason,
    };
  }

  releaseReservation(reservationId) {
    const existed = this.activeReservations.delete(reservationId);
    if (existed) {
      this.#notify("release_reservation", { reservationId });
    }
    return existed;
  }

  reserveVertexCall(callId, upperBoundUsd) {
    const check = this.canReserve(
      upperBoundUsd,
      "google_budget_exhausted_before_call",
    );
    if (!check.allowed) {
      return { ok: false, allowed: false, ...check };
    }
    const key = `vertex:${callId}`;
    this.activeReservations.set(key, {
      kind: "vertex",
      callId,
      amountUsd: ceilUsdMicros(upperBoundUsd),
      originalUpperBoundUsd: ceilUsdMicros(upperBoundUsd),
      recordedSpendUsd: 0,
      sourceProvider: "gemini_live",
    });
    this.#notify("reserve_vertex", { callId, amountUsd: upperBoundUsd });
    return { ok: true, allowed: true, reservationId: key };
  }

  recordVertexIncrementalSpend(callId, deltaUsd) {
    if (!isNonNegativeFiniteNumber(deltaUsd)) return;
    this.vertexSpentUsd = ceilUsdMicros(this.vertexSpentUsd + deltaUsd);
    const key = `vertex:${callId}`;
    const res = this.activeReservations.get(key);
    if (res) {
      res.recordedSpendUsd = ceilUsdMicros(res.recordedSpendUsd + deltaUsd);
      res.amountUsd = Math.max(
        0,
        ceilUsdMicros(res.originalUpperBoundUsd - res.recordedSpendUsd),
      );
    }
    if (this.spentUsd >= this.capUsd && !this.stopped) {
      this.stopped = true;
      this.stopReason = "budget_cap_exceeded_mid_call";
    }
  }

  settleVertexCall(callId, { additionalChargedUsd = 0 } = {}) {
    if (
      isNonNegativeFiniteNumber(additionalChargedUsd) &&
      additionalChargedUsd > 0
    ) {
      this.vertexSpentUsd = ceilUsdMicros(
        this.vertexSpentUsd + additionalChargedUsd,
      );
    }
    const key = `vertex:${callId}`;
    const res = this.activeReservations.get(key);
    this.activeReservations.delete(key);
    if (this.spentUsd >= this.capUsd && !this.stopped) {
      this.stopped = true;
      this.stopReason = "google_budget_exhausted_after_call";
    }
    this.#notify("settle_vertex", {
      callId,
      originalReservedUsd: res?.originalUpperBoundUsd ?? 0,
      additionalChargedUsd,
    });
  }

  getSummary() {
    return {
      cap_usd: this.capUsd,
      vertex_spent_usd: this.vertexSpentUsd,
      tts_spent_usd: this.ttsSpentUsd,
      maps_spent_usd: this.mapsSpentUsd,
      total_spent_usd: this.spentUsd,
      unsettled_reserved_usd: this.unsettledReservedUsd,
      active_reserved_usd: this.activeReservedUsd,
      remaining_usd: this.remainingUsd,
      tts_chars_total: this.ttsCharsTotal,
      tts_request_count: this.ttsRequestCount,
      maps_request_count: this.mapsRequestCount,
      maps_by_sku: { ...this.mapsBySku },
      stopped: this.stopped,
      stop_reason: this.stopReason,
    };
  }
}

function emptyTokenTotals() {
  return {
    total_tokens: 0,
    input_tokens: 0,
    output_tokens: 0,
    uncached_audio_input_tokens: 0,
    cached_audio_input_tokens: 0,
    uncached_text_input_tokens: 0,
    cached_text_input_tokens: 0,
    audio_output_tokens: 0,
    text_output_tokens: 0,
  };
}

function addTokenTotals(target, delta) {
  for (const key of Object.keys(target)) {
    target[key] += delta[key] ?? 0;
  }
}

export class CostMeter {
  constructor({
    provider,
    modelId,
    capUsd,
    perCallCapUsd = null,
    maxCallDurationMs = DEFAULT_MAX_CALL_DURATION_MS,
    maxResponsesPerCall = DEFAULT_MAX_RESPONSES_PER_CALL,
    nextCallUpperBoundUsd,
    midCallHeadroomUsd,
    priorSpentUsd = 0,
    priorUnsettledReservedUsd = 0,
    priorCallsDialed = 0,
    maxCalls = null,
    requireKnownModelPricing = false,
    googleLedger = null,
    onLedgerMutation = null,
    pricingSchedule = PROVIDER_UNIT_PRICING,
    now = () => Date.now(),
  }) {
    if (!PROVIDER_UNIT_PRICING[provider]) {
      throw new Error(`unsupported_provider:${String(provider)}`);
    }
    if (typeof modelId !== "string" || !modelId.trim()) {
      throw new Error("invalid_model_id");
    }
    if (
      requireKnownModelPricing &&
      !isSupportedProviderModel(provider, modelId)
    ) {
      throw new Error(
        `pricing_unavailable_for_model:${String(provider)}:${modelId.trim()}`,
      );
    }
    if (!isPositiveFiniteNumber(capUsd)) {
      throw new Error("invalid_cap_usd");
    }
    if (perCallCapUsd !== null && !isPositiveFiniteNumber(perCallCapUsd)) {
      throw new Error("invalid_per_call_cap_usd");
    }
    if (
      !isPositiveFiniteNumber(maxCallDurationMs) ||
      maxCallDurationMs > MAX_ALLOWED_CALL_DURATION_MS
    ) {
      throw new Error("invalid_max_call_duration_ms");
    }
    if (
      !isPositiveInt(maxResponsesPerCall) ||
      maxResponsesPerCall > MAX_ALLOWED_RESPONSES_PER_CALL
    ) {
      throw new Error("invalid_max_responses_per_call");
    }
    if (!isNonNegativeFiniteNumber(priorSpentUsd)) {
      throw new Error("invalid_prior_spent_usd");
    }
    if (!isNonNegativeFiniteNumber(priorUnsettledReservedUsd)) {
      throw new Error("invalid_prior_unsettled_reserved_usd");
    }
    if (!isNonNegativeInt(priorCallsDialed)) {
      throw new Error("invalid_prior_calls_dialed");
    }
    if (maxCalls !== null && !isPositiveInt(maxCalls)) {
      throw new Error("invalid_max_calls");
    }

    const trimmedModelId = modelId.trim();
    const upperBound =
      nextCallUpperBoundUsd ??
      estimateConservativeCallUpperBoundUsd({
        provider,
        modelId: trimmedModelId,
        maxCallDurationMs,
        maxResponsesPerCall,
        pricingSchedule,
      });
    if (!isPositiveFiniteNumber(upperBound)) {
      throw new Error("invalid_next_call_upper_bound_usd");
    }

    const defaultHeadroom = Math.min(
      estimateMaxSingleResponseCostUsd({
        provider,
        modelId: trimmedModelId,
        maxCallDurationMs,
        pricingSchedule,
      }),
      ceilUsdMicros(upperBound * 0.5),
    );
    const headroom =
      midCallHeadroomUsd !== undefined ? midCallHeadroomUsd : defaultHeadroom;
    if (!isNonNegativeFiniteNumber(headroom)) {
      throw new Error("invalid_mid_call_headroom_usd");
    }

    this.provider = provider;
    this.modelId = trimmedModelId;
    this.capUsd = capUsd;
    this.perCallCapUsd = perCallCapUsd;
    this.maxCallDurationMs = maxCallDurationMs;
    this.maxResponsesPerCall = maxResponsesPerCall;
    this.nextCallUpperBoundUsd = upperBound;
    this.midCallHeadroomUsd = headroom;
    this.priorSpentUsd = ceilUsdMicros(priorSpentUsd);
    this.unsettledReservedUsd = ceilUsdMicros(priorUnsettledReservedUsd);
    this.priorCallsDialed = priorCallsDialed;
    this.maxCalls = maxCalls;
    this.pricingSchedule = pricingSchedule;
    this.now = now;
    this.onLedgerMutation =
      typeof onLedgerMutation === "function" ? onLedgerMutation : null;

    if (googleLedger) {
      this.googleLedger = googleLedger;
    } else if (provider === "gemini_live") {
      this.googleLedger = new GoogleSharedBudgetLedger({
        capUsd,
        priorVertexSpentUsd: this.priorSpentUsd,
        priorUnsettledReservedUsd: this.unsettledReservedUsd,
      });
    } else {
      this.googleLedger = null;
    }

    this.spentUsd = this.priorSpentUsd;
    this.callsStarted = 0;
    this.stopped = false;
    this.stopReason = null;
    this.activeCall = null;
    this.calls = [];
    this.totals = emptyTokenTotals();
    this.missingUsageCalls = 0;

    if (this.spentUsd >= this.capUsd) {
      this.stopped = true;
      this.stopReason = "budget_exhausted_prior_spend";
    }
  }

  get committedUsd() {
    const localCommitted = ceilUsdMicros(
      this.spentUsd +
        this.unsettledReservedUsd +
        (this.activeCall?.remainingReservedUsd ?? 0),
    );
    if (this.provider === "gemini_live" && this.googleLedger) {
      return Math.max(localCommitted, this.googleLedger.committedUsd);
    }
    return localCommitted;
  }

  get remainingUsd() {
    return Math.max(0, ceilUsdMicros(this.capUsd - this.committedUsd));
  }

  get totalCallsDialed() {
    return this.priorCallsDialed + this.callsStarted;
  }

  #ensureGoogleLedger() {
    if (!this.googleLedger) {
      this.googleLedger = new GoogleSharedBudgetLedger({
        capUsd: DEFAULT_PROVIDER_BUDGET_CAPS_USD.gemini_live,
      });
    }
    return this.googleLedger;
  }

  canStartNextCall(callId = "next") {
    if (this.stopped) {
      return {
        allowed: false,
        call_id: callId,
        reason: this.stopReason,
        spent_usd: ceilUsdMicros(this.spentUsd),
        committed_usd: this.committedUsd,
        cap_usd: this.capUsd,
        next_call_upper_bound_usd: this.nextCallUpperBoundUsd,
      };
    }
    if (this.activeCall) {
      return {
        allowed: false,
        call_id: callId,
        reason: "call_already_active",
        spent_usd: ceilUsdMicros(this.spentUsd),
        committed_usd: this.committedUsd,
        cap_usd: this.capUsd,
        next_call_upper_bound_usd: this.nextCallUpperBoundUsd,
      };
    }
    if (this.maxCalls !== null && this.totalCallsDialed >= this.maxCalls) {
      this.stopped = true;
      this.stopReason = "approved_call_limit_reached";
      return {
        allowed: false,
        call_id: callId,
        reason: this.stopReason,
        total_calls_dialed: this.totalCallsDialed,
        max_calls: this.maxCalls,
        spent_usd: ceilUsdMicros(this.spentUsd),
        cap_usd: this.capUsd,
        next_call_upper_bound_usd: this.nextCallUpperBoundUsd,
      };
    }
    if (this.provider === "gemini_live" && this.googleLedger) {
      if (this.googleLedger.stopped) {
        this.stopped = true;
        this.stopReason = this.googleLedger.stopReason;
        return {
          allowed: false,
          call_id: callId,
          reason: this.stopReason,
          spent_usd: this.googleLedger.spentUsd,
          committed_usd: this.googleLedger.committedUsd,
          cap_usd: this.googleLedger.capUsd,
          next_call_upper_bound_usd: this.nextCallUpperBoundUsd,
        };
      }
      const googleProjected = ceilUsdMicros(
        this.googleLedger.committedUsd + this.nextCallUpperBoundUsd,
      );
      if (googleProjected > this.googleLedger.capUsd) {
        this.stopped = true;
        this.stopReason = "budget_exhausted_before_call";
        return {
          allowed: false,
          call_id: callId,
          reason: this.stopReason,
          spent_usd: this.googleLedger.spentUsd,
          committed_usd: this.googleLedger.committedUsd,
          projected_usd: googleProjected,
          cap_usd: this.googleLedger.capUsd,
          next_call_upper_bound_usd: this.nextCallUpperBoundUsd,
        };
      }
    }
    const projected = ceilUsdMicros(
      this.committedUsd + this.nextCallUpperBoundUsd,
    );
    if (this.committedUsd >= this.capUsd || projected > this.capUsd) {
      this.stopped = true;
      this.stopReason = "budget_exhausted_before_call";
      return {
        allowed: false,
        call_id: callId,
        reason: this.stopReason,
        spent_usd: ceilUsdMicros(this.spentUsd),
        committed_usd: this.committedUsd,
        cap_usd: this.capUsd,
        projected_usd: projected,
        next_call_upper_bound_usd: this.nextCallUpperBoundUsd,
      };
    }
    return {
      allowed: true,
      call_id: callId,
      reason: null,
      spent_usd: ceilUsdMicros(this.spentUsd),
      committed_usd: this.committedUsd,
      cap_usd: this.capUsd,
      projected_usd: projected,
      next_call_upper_bound_usd: this.nextCallUpperBoundUsd,
    };
  }

  #triggerHangup(reason) {
    const active = this.activeCall;
    if (!active || active.hungUpReason) return;
    active.hungUpReason = reason;
    if (active.timer) {
      clearTimeout(active.timer);
      active.timer = null;
    }
    try {
      active.onForceHangup?.(reason);
    } catch {
      // Never let a hangup callback error mask the cost/timeout stop.
    }
  }

  #chargeAdjustment(active, amountUsd) {
    if (!isPositiveFiniteNumber(amountUsd)) return 0;
    const charged = ceilUsdMicros(amountUsd);
    active.upperBoundAdjustmentUsd = ceilUsdMicros(
      active.upperBoundAdjustmentUsd + charged,
    );
    active.callCostUsd = ceilUsdMicros(active.callCostUsd + charged);
    this.spentUsd = ceilUsdMicros(this.spentUsd + charged);
    active.remainingReservedUsd = Math.max(
      0,
      ceilUsdMicros(active.reservedUsd - active.callCostUsd),
    );
    if (this.provider === "gemini_live" && this.googleLedger) {
      this.googleLedger.recordVertexIncrementalSpend(active.callId, charged);
    }
    return charged;
  }

  #getOrCreateConnection(active, connectionId = "default") {
    const id =
      typeof connectionId === "string" && connectionId
        ? connectionId
        : "default";
    let conn = active.connections.get(id);
    if (!conn) {
      conn = {
        id,
        opened: false,
        closed: false,
        error: false,
        usageCount: 0,
        missingUsageCount: 0,
        startedResponses: new Set(),
      };
      active.connections.set(id, conn);
    }
    return conn;
  }

  beginCall(callId, { onForceHangup } = {}) {
    const check = this.canStartNextCall(callId);
    if (!check.allowed) {
      return { ok: false, reason: check.reason, check };
    }
    if (this.provider === "gemini_live" && this.googleLedger) {
      const reserve = this.googleLedger.reserveVertexCall(
        callId,
        this.nextCallUpperBoundUsd,
      );
      if (!reserve.ok) {
        this.stopped = true;
        this.stopReason = reserve.reason;
        return { ok: false, reason: reserve.reason, check: reserve };
      }
    }
    const startedAtMs = this.now();
    this.callsStarted += 1;
    const active = {
      callId,
      startedAtMs,
      onForceHangup: typeof onForceHangup === "function" ? onForceHangup : null,
      reservedUsd: this.nextCallUpperBoundUsd,
      remainingReservedUsd: this.nextCallUpperBoundUsd,
      usageEventCount: 0,
      tokens: emptyTokenTotals(),
      callCostUsd: 0,
      upperBoundAdjustmentUsd: 0,
      maxObservedEventCostUsd: 0,
      connections: new Map(),
      openResponses: new Set(),
      missingUsageResponses: 0,
      unmeteredConnections: 0,
      invalidUsageCount: 0,
      hungUpReason: null,
      timer: null,
    };
    active.timer = setTimeout(() => {
      if (this.activeCall !== active) return;
      this.stopped = true;
      this.stopReason = "call_duration_exceeded";
      this.#triggerHangup("call_duration_exceeded");
    }, this.maxCallDurationMs);
    if (typeof active.timer.unref === "function") active.timer.unref();
    this.activeCall = active;
    this.onLedgerMutation?.({
      event: "begin_call",
      provider: this.provider,
      modelId: this.modelId,
      callId,
      reservedUsd: active.reservedUsd,
    });
    return { ok: true, callId, startedAtMs, reservedUsd: active.reservedUsd };
  }

  recordConnectionOpen(callId, connectionId = "default") {
    const active = this.activeCall;
    if (!active || active.callId !== callId) return { ok: false };
    const conn = this.#getOrCreateConnection(active, connectionId);
    conn.opened = true;
    return { ok: true, connectionId: conn.id };
  }

  recordConnectionClose(
    callId,
    connectionId = "default",
    { error = false } = {},
  ) {
    const active = this.activeCall;
    if (!active || active.callId !== callId) return { ok: false };
    const conn = this.#getOrCreateConnection(active, connectionId);
    conn.closed = true;
    if (error) conn.error = true;
    if (conn.opened && conn.usageCount === 0 && !conn.chargedUnmetered) {
      conn.chargedUnmetered = true;
      active.unmeteredConnections += 1;
      const charged = this.#chargeAdjustment(
        active,
        UNMETERED_CONNECTION_UPPER_BOUND_USD[this.provider],
      );
      this.stopped = true;
      this.stopReason =
        this.stopReason ??
        (error
          ? "provider_connection_error_unmetered"
          : "unmetered_provider_connection");
      this.#triggerHangup(this.stopReason);
      return {
        ok: false,
        hangup: true,
        reason: this.stopReason,
        charged_upper_bound_usd: charged,
      };
    }
    if (error) {
      this.stopped = true;
      this.stopReason = this.stopReason ?? "provider_connection_error";
      this.#triggerHangup(this.stopReason);
      return {
        ok: false,
        hangup: true,
        reason: this.stopReason,
      };
    }
    return { ok: true, hangup: false };
  }

  recordResponseStart(callId, { connectionId = "default", responseId } = {}) {
    const active = this.activeCall;
    if (!active || active.callId !== callId) return { ok: false };
    const id =
      typeof responseId === "string" && responseId.length > 0
        ? responseId
        : `anon-${active.openResponses.size + active.usageEventCount + 1}`;
    active.openResponses.add(id);
    const conn = this.#getOrCreateConnection(active, connectionId);
    conn.startedResponses.add(id);
    return { ok: true, responseId: id };
  }

  recordResponseMissingUsage(
    callId,
    {
      connectionId = "default",
      responseId = null,
      reason = "partial_missing_usage_report",
    } = {},
  ) {
    const active = this.activeCall;
    if (!active || active.callId !== callId) {
      return { ok: false, hangup: false, reason: "no_matching_active_call" };
    }
    if (responseId) {
      active.openResponses.delete(responseId);
    }
    const conn = this.#getOrCreateConnection(active, connectionId);
    conn.missingUsageCount += 1;
    active.missingUsageResponses += 1;
    const charged = this.#chargeAdjustment(
      active,
      UNMETERED_RESPONSE_UPPER_BOUND_USD[this.provider],
    );
    this.stopped = true;
    this.stopReason = this.stopReason ?? reason;
    this.#triggerHangup(reason);
    return {
      ok: false,
      hangup: true,
      reason,
      charged_upper_bound_usd: charged,
      spent_usd: this.spentUsd,
    };
  }

  recordProviderObservation(callId, obs) {
    if (!obs || typeof obs !== "object") return { ok: false, ignored: true };
    const connId =
      typeof obs.connection_id === "string" && obs.connection_id
        ? obs.connection_id
        : "default";
    switch (obs.kind) {
      case "provider_connection_open":
        return this.recordConnectionOpen(callId, connId);
      case "provider_connection_close":
        return this.recordConnectionClose(callId, connId, {
          error: Boolean(obs.error),
        });
      case "provider_connection_error":
        return this.recordConnectionClose(callId, connId, { error: true });
      case "provider_response_start":
        return this.recordResponseStart(callId, {
          connectionId: connId,
          responseId: obs.response_id_sha256,
        });
      case "provider_usage":
        return this.recordUsageEvent(callId, obs.usage, {
          connectionId: connId,
          responseId: obs.response_id_sha256 ?? null,
        });
      case "provider_usage_missing":
        return this.recordResponseMissingUsage(callId, {
          connectionId: connId,
          responseId: obs.response_id_sha256 ?? null,
          reason: "partial_missing_usage_report",
        });
      case "provider_turn_complete":
        if (obs.has_usage === false) {
          return this.recordResponseMissingUsage(callId, {
            connectionId: connId,
            reason: "partial_missing_usage_report",
          });
        }
        return { ok: true, ignored: true };
      default:
        return { ok: true, ignored: true };
    }
  }

  recordUsageEvent(
    callId,
    rawUsage,
    { connectionId = "default", responseId = null } = {},
  ) {
    const active = this.activeCall;
    if (!active || active.callId !== callId) {
      return {
        ok: false,
        hangup: false,
        reason: "no_matching_active_call",
      };
    }
    if (responseId) {
      active.openResponses.delete(responseId);
    }
    const normalized = normalizeProviderUsage(this.provider, rawUsage);
    if (!normalized) {
      active.invalidUsageCount += 1;
      const charged = this.#chargeAdjustment(
        active,
        UNMETERED_RESPONSE_UPPER_BOUND_USD[this.provider],
      );
      this.stopped = true;
      this.stopReason = "invalid_usage_report";
      this.#triggerHangup("invalid_usage_report");
      return {
        ok: false,
        hangup: true,
        reason: "invalid_usage_report",
        charged_upper_bound_usd: charged,
      };
    }
    const eventCostUsd = computeUsageCostUsd(
      this.provider,
      normalized,
      this.pricingSchedule,
      this.modelId,
    );
    const conn = this.#getOrCreateConnection(active, connectionId);
    conn.usageCount += 1;

    active.usageEventCount += 1;
    addTokenTotals(active.tokens, normalized);
    addTokenTotals(this.totals, normalized);
    active.callCostUsd = ceilUsdMicros(active.callCostUsd + eventCostUsd);
    active.maxObservedEventCostUsd = Math.max(
      active.maxObservedEventCostUsd,
      eventCostUsd,
    );
    this.spentUsd = ceilUsdMicros(this.spentUsd + eventCostUsd);
    active.remainingReservedUsd = Math.max(
      0,
      ceilUsdMicros(active.reservedUsd - active.callCostUsd),
    );
    if (this.provider === "gemini_live" && this.googleLedger) {
      this.googleLedger.recordVertexIncrementalSpend(callId, eventCostUsd);
    }

    if (active.usageEventCount > this.maxResponsesPerCall) {
      this.stopped = true;
      this.stopReason = "max_responses_per_call_exceeded";
      this.#triggerHangup("max_responses_per_call_exceeded");
      return {
        ok: false,
        hangup: true,
        reason: this.stopReason,
        event_cost_usd: eventCostUsd,
        call_cost_usd: active.callCostUsd,
        spent_usd: this.spentUsd,
        cap_usd: this.capUsd,
      };
    }

    const effectiveSpent =
      this.provider === "gemini_live" && this.googleLedger
        ? Math.max(this.spentUsd, this.googleLedger.spentUsd)
        : this.spentUsd;
    const effectiveHeadroom =
      active.usageEventCount >= 2
        ? Math.max(
            this.midCallHeadroomUsd,
            ceilUsdMicros(active.maxObservedEventCostUsd * 1.25),
          )
        : this.midCallHeadroomUsd;

    const exceededTotal = effectiveSpent >= this.capUsd;
    const exceededHeadroom =
      !exceededTotal &&
      effectiveHeadroom > 0 &&
      ceilUsdMicros(effectiveSpent + effectiveHeadroom) > this.capUsd;
    const exceededPerCall =
      this.perCallCapUsd !== null && active.callCostUsd >= this.perCallCapUsd;
    const exceededPerCallHeadroom =
      this.perCallCapUsd !== null &&
      !exceededPerCall &&
      effectiveHeadroom > 0 &&
      ceilUsdMicros(active.callCostUsd + effectiveHeadroom) >
        this.perCallCapUsd;

    if (
      exceededTotal ||
      exceededHeadroom ||
      exceededPerCall ||
      exceededPerCallHeadroom
    ) {
      const reason = exceededTotal
        ? "budget_cap_exceeded_mid_call"
        : exceededHeadroom
          ? "budget_headroom_exhausted_mid_call"
          : exceededPerCall
            ? "per_call_budget_cap_exceeded"
            : "per_call_headroom_exhausted_mid_call";
      this.stopped = true;
      this.stopReason = reason;
      this.#triggerHangup(reason);
      return {
        ok: false,
        hangup: true,
        reason,
        event_cost_usd: eventCostUsd,
        call_cost_usd: active.callCostUsd,
        spent_usd: this.spentUsd,
        headroom_usd: effectiveHeadroom,
        cap_usd: this.capUsd,
      };
    }

    return {
      ok: true,
      hangup: false,
      reason: null,
      event_cost_usd: eventCostUsd,
      call_cost_usd: active.callCostUsd,
      spent_usd: this.spentUsd,
      cap_usd: this.capUsd,
    };
  }

  reserveGoogleTts({ chars, label = null }) {
    const ledger = this.#ensureGoogleLedger();
    const res = ledger.reserveTts({
      chars,
      sourceProvider: this.provider,
      label,
    });
    if (!res.ok) {
      this.stopped = true;
      this.stopReason = res.reason;
      this.#triggerHangup(res.reason);
    }
    return res;
  }

  commitGoogleTts(reservationId, opts = {}) {
    const ledger = this.#ensureGoogleLedger();
    const res = ledger.commitTts(reservationId, opts);
    if (res.stopped) {
      this.stopped = true;
      this.stopReason = res.stop_reason;
      this.#triggerHangup(res.stop_reason);
    }
    return res;
  }

  recordGoogleTtsUsage({ chars, label = null }) {
    const reserve = this.reserveGoogleTts({ chars, label });
    if (!reserve.ok) return reserve;
    return this.commitGoogleTts(reserve.reservationId, { actualChars: chars });
  }

  reserveGoogleMaps({ requestCount = 1, sku = "default", label = null } = {}) {
    const ledger = this.#ensureGoogleLedger();
    const res = ledger.reserveMaps({
      requestCount,
      sku,
      sourceProvider: this.provider,
      label,
    });
    if (!res.ok) {
      this.stopped = true;
      this.stopReason = res.reason;
      this.#triggerHangup(res.reason);
    }
    return res;
  }

  commitGoogleMaps(reservationId, opts = {}) {
    const ledger = this.#ensureGoogleLedger();
    const res = ledger.commitMaps(reservationId, opts);
    if (res.stopped) {
      this.stopped = true;
      this.stopReason = res.stop_reason;
      this.#triggerHangup(res.stop_reason);
    }
    return res;
  }

  recordGoogleMapsUsage({
    requestCount = 1,
    sku = "default",
    label = null,
  } = {}) {
    const reserve = this.reserveGoogleMaps({ requestCount, sku, label });
    if (!reserve.ok) return reserve;
    return this.commitGoogleMaps(reserve.reservationId, {
      actualRequestCount: requestCount,
      sku,
    });
  }

  endCall(
    callId,
    {
      connectedToProvider = true,
      interrupted = false,
      interruptionReason = null,
    } = {},
  ) {
    const active = this.activeCall;
    if (!active || active.callId !== callId) {
      return {
        ok: false,
        reason: "no_matching_active_call",
        callSummary: null,
      };
    }
    if (active.timer) {
      clearTimeout(active.timer);
      active.timer = null;
    }
    this.activeCall = null;
    const endedAtMs = this.now();
    const durationSeconds =
      Math.round(Math.max(0, endedAtMs - active.startedAtMs)) / 1000;

    let additionalChargedUsd = 0;

    // Reconcile any unclosed connections that never reported valid usage.
    for (const conn of active.connections.values()) {
      if (conn.opened && conn.usageCount === 0 && !conn.chargedUnmetered) {
        conn.chargedUnmetered = true;
        active.unmeteredConnections += 1;
        additionalChargedUsd = ceilUsdMicros(
          additionalChargedUsd +
            this.#chargeAdjustment(
              active,
              UNMETERED_CONNECTION_UPPER_BOUND_USD[this.provider],
            ),
        );
      }
    }

    // Reconcile any in-flight responses that never reported usage before hangup.
    if (connectedToProvider && active.openResponses.size > 0) {
      const missingCount = active.openResponses.size;
      active.missingUsageResponses += missingCount;
      active.openResponses.clear();
      additionalChargedUsd = ceilUsdMicros(
        additionalChargedUsd +
          this.#chargeAdjustment(
            active,
            missingCount * UNMETERED_RESPONSE_UPPER_BOUND_USD[this.provider],
          ),
      );
      if (!this.stopped) {
        this.stopped = true;
        this.stopReason = "unreconciled_in_flight_response";
      }
    }

    const completelyMissing =
      connectedToProvider &&
      (active.usageEventCount === 0 || active.tokens.total_tokens === 0);

    if (completelyMissing) {
      this.missingUsageCalls += 1;
      const chargeGap = Math.max(0, active.reservedUsd - active.callCostUsd);
      if (chargeGap > 0) {
        additionalChargedUsd = ceilUsdMicros(
          additionalChargedUsd + this.#chargeAdjustment(active, chargeGap),
        );
      }
      if (!this.stopped) {
        this.stopped = true;
        this.stopReason = "missing_usage_report";
      }
      if (this.provider === "gemini_live" && this.googleLedger) {
        this.googleLedger.settleVertexCall(callId, { additionalChargedUsd: 0 });
      }
      const callSummary = {
        call_id: active.callId,
        connected_to_provider: true,
        duration_seconds: durationSeconds,
        usage_event_count: active.usageEventCount,
        usage_status: "missing",
        missing_usage_responses: active.missingUsageResponses,
        unmetered_connections: active.unmeteredConnections,
        tokens: active.tokens,
        cost_usd: null,
        upper_bound_charged_usd: active.callCostUsd,
        hung_up_reason: active.hungUpReason ?? "missing_usage_report",
      };
      this.calls.push(callSummary);
      this.onLedgerMutation?.({
        event: "end_call",
        provider: this.provider,
        callId,
        reservedUsd: active.reservedUsd,
        chargedUsd: active.callCostUsd,
        usageStatus: "missing",
        stopped: this.stopped,
        stopReason: this.stopReason,
      });
      return {
        ok: false,
        reason: "missing_usage_report",
        callSummary,
      };
    }

    const partialMissing =
      connectedToProvider &&
      (active.missingUsageResponses > 0 ||
        active.unmeteredConnections > 0 ||
        active.invalidUsageCount > 0);
    const interruptedUnreconciled = connectedToProvider && Boolean(interrupted);

    if (partialMissing || interruptedUnreconciled) {
      if (interruptedUnreconciled) {
        const minCharge = Math.max(
          UNMETERED_RESPONSE_UPPER_BOUND_USD[this.provider],
          Math.max(0, active.reservedUsd - active.callCostUsd),
        );
        if (active.upperBoundAdjustmentUsd < minCharge) {
          const delta = Math.max(
            0,
            ceilUsdMicros(minCharge - active.upperBoundAdjustmentUsd),
          );
          if (delta > 0) {
            additionalChargedUsd = ceilUsdMicros(
              additionalChargedUsd + this.#chargeAdjustment(active, delta),
            );
          }
        }
      }
      if (!this.stopped) {
        this.stopped = true;
        this.stopReason = partialMissing
          ? active.unmeteredConnections > 0
            ? "unmetered_provider_connection"
            : "partial_missing_usage_report"
          : "unreconciled_interrupted_call";
      }
      if (this.provider === "gemini_live" && this.googleLedger) {
        this.googleLedger.settleVertexCall(callId, { additionalChargedUsd: 0 });
      }
      const usageStatus = partialMissing
        ? "partial_missing"
        : "interrupted_unreconciled";
      const callSummary = {
        call_id: active.callId,
        connected_to_provider: true,
        duration_seconds: durationSeconds,
        usage_event_count: active.usageEventCount,
        usage_status: usageStatus,
        missing_usage_responses: active.missingUsageResponses,
        unmetered_connections: active.unmeteredConnections,
        tokens: active.tokens,
        cost_usd: active.callCostUsd,
        upper_bound_charged_usd: active.upperBoundAdjustmentUsd,
        hung_up_reason:
          active.hungUpReason ?? interruptionReason ?? this.stopReason,
      };
      this.calls.push(callSummary);
      this.onLedgerMutation?.({
        event: "end_call",
        provider: this.provider,
        callId,
        reservedUsd: active.reservedUsd,
        chargedUsd: active.callCostUsd,
        usageStatus,
        stopped: this.stopped,
        stopReason: this.stopReason,
      });
      return {
        ok: false,
        reason: this.stopReason,
        callSummary,
      };
    }

    if (this.provider === "gemini_live" && this.googleLedger) {
      this.googleLedger.settleVertexCall(callId, { additionalChargedUsd: 0 });
    }

    const callSummary = {
      call_id: active.callId,
      connected_to_provider: Boolean(connectedToProvider),
      duration_seconds: durationSeconds,
      usage_event_count: active.usageEventCount,
      usage_status: connectedToProvider
        ? "reported"
        : "not_applicable_no_provider_connection",
      missing_usage_responses: 0,
      unmetered_connections: 0,
      tokens: active.tokens,
      cost_usd: connectedToProvider ? active.callCostUsd : 0,
      upper_bound_charged_usd: 0,
      hung_up_reason: active.hungUpReason,
    };
    this.calls.push(callSummary);
    this.onLedgerMutation?.({
      event: "end_call",
      provider: this.provider,
      callId,
      reservedUsd: active.reservedUsd,
      chargedUsd: connectedToProvider ? active.callCostUsd : 0,
      usageStatus: callSummary.usage_status,
      stopped: this.stopped,
      stopReason: this.stopReason,
    });

    if (active.hungUpReason) {
      return { ok: false, reason: active.hungUpReason, callSummary };
    }
    return { ok: true, reason: null, callSummary };
  }

  getSummary() {
    return {
      pricing_version: PRICING_SCHEDULE_VERSION,
      provider: this.provider,
      model_id: this.modelId,
      cap_usd: this.capUsd,
      per_call_cap_usd: this.perCallCapUsd,
      max_call_duration_ms: this.maxCallDurationMs,
      max_responses_per_call: this.maxResponsesPerCall,
      next_call_upper_bound_usd: this.nextCallUpperBoundUsd,
      mid_call_headroom_usd: this.midCallHeadroomUsd,
      max_retries: MAX_RETRIES,
      prior_spent_usd: this.priorSpentUsd,
      unsettled_reserved_usd: this.unsettledReservedUsd,
      spent_usd: ceilUsdMicros(this.spentUsd),
      committed_usd: this.committedUsd,
      remaining_usd: this.remainingUsd,
      total_calls_dialed: this.totalCallsDialed,
      max_calls: this.maxCalls,
      stopped: this.stopped,
      stop_reason: this.stopReason,
      missing_usage_calls: this.missingUsageCalls,
      totals: { ...this.totals },
      call_count: this.calls.length,
      calls: this.calls.map((c) => ({ ...c, tokens: { ...c.tokens } })),
      google_ledger: this.googleLedger ? this.googleLedger.getSummary() : null,
    };
  }
}
