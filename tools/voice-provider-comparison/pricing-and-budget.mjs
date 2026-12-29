import { scanTextForLeaks } from "./privacy-sanitizer.mjs";

export const PRICING_SCHEDULE_VERSION =
  "2026-12-27.voice-provider-comparison.v3";

export const DEFAULT_PROVIDER_BUDGET_CAPS_USD = Object.freeze({
  openai_realtime: 5.0,
  gemini_live: 2.0,
});

export const DEFAULT_MAX_CALL_DURATION_MS = 180_000;
export const MAX_ALLOWED_CALL_DURATION_MS = 3_600_000;
export const DEFAULT_MAX_RESPONSES_PER_CALL = 40;
export const DEFAULT_MAX_RESPONSES_PER_CALL_BY_PROVIDER = Object.freeze({
  openai_realtime: DEFAULT_MAX_RESPONSES_PER_CALL,
  gemini_live: DEFAULT_MAX_RESPONSES_PER_CALL,
});
export const DEFAULT_MAPS_DESTINATIONS_ENABLED = false;
export const MAX_ALLOWED_RESPONSES_PER_CALL = 500;
export const MAX_RETRIES = 0;

export const DEFAULT_BOOKING_MAPS_TOOLS = Object.freeze([
  Object.freeze(["resolve_location", Object.freeze({ mode: "search" })]),
  Object.freeze(["resolve_location", Object.freeze({ mode: "search" })]),
  Object.freeze(["estimate_fare", Object.freeze({})]),
  Object.freeze(["respond_to_confirmation", Object.freeze({})]),
]);
export const DEFAULT_EMPIRICAL_GEMINI_CALL_COSTS_USD = Object.freeze([
  0.14, 0.356, 0.119, 0.15, 0.098,
]);
export const DEFAULT_EMPIRICAL_OPENAI_TEXT_CALL_COSTS_USD = Object.freeze([
  0.275, 0.54, 0.21, 0.272, 0.226,
]);
export const DEFAULT_TTS_COST_PER_BOOKING_CALL_USD = 0.003;

/**
 * Explicit enforceable worst-case per-turn token ceilings (used instead of
 * unenforceable average ratios or 55% duration heuristics).
 * Both OpenAI (`max_output_tokens`, prompt text guard) and Gemini
 * (`generationConfig.maxOutputTokens`, `contextWindowCompression` sliding
 * window, prompt text guard) are enforced on outgoing wire frames in
 * `provider-usage-preload.mjs`.
 */
export const DEFAULT_OPENAI_MAX_PROMPT_TEXT_TOKENS_PER_TURN = 11_000;
export const DEFAULT_OPENAI_MAX_OUTPUT_TOKENS_PER_RESPONSE = 1_024;
export const DEFAULT_GEMINI_MAX_PROMPT_TOKENS_PER_TURN = 2_000;
export const DEFAULT_GEMINI_MAX_INPUT_TOKENS_PER_TURN = 12_000;
export const DEFAULT_GEMINI_MAX_OUTPUT_TOKENS_PER_RESPONSE = 1_024;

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

export const UNMETERED_TRANSCRIPTION_UPPER_BOUND_USD = 0.05;

/**
 * Per-model USD pricing schedule for OpenAI Realtime input audio transcription
 * child connections (e.g. `gpt-transcribe` in `openai-answer-transcript.ts`).
 *
 * `whisper-1` is duration-only (no token rates); passing token usage for it
 * fails closed with `pricing_unavailable_for_transcription_model`.
 */
export const OPENAI_TRANSCRIPTION_MODEL_PRICING = Object.freeze({
  "gpt-transcribe": Object.freeze({
    audio_input_usd_per_million: 6.0,
    text_input_usd_per_million: 2.5,
    cached_audio_input_usd_per_million: 6.0,
    cached_text_input_usd_per_million: 2.5,
    text_output_usd_per_million: 10.0,
    audio_output_usd_per_million: 10.0,
    duration_usd_per_minute: 0.0045,
  }),
  "gpt-4o-transcribe": Object.freeze({
    audio_input_usd_per_million: 6.0,
    text_input_usd_per_million: 2.5,
    cached_audio_input_usd_per_million: 6.0,
    cached_text_input_usd_per_million: 2.5,
    text_output_usd_per_million: 10.0,
    audio_output_usd_per_million: 10.0,
    duration_usd_per_minute: 0.006,
  }),
  "gpt-4o-mini-transcribe": Object.freeze({
    audio_input_usd_per_million: 3.0,
    text_input_usd_per_million: 1.25,
    cached_audio_input_usd_per_million: 3.0,
    cached_text_input_usd_per_million: 1.25,
    text_output_usd_per_million: 5.0,
    audio_output_usd_per_million: 5.0,
    duration_usd_per_minute: 0.003,
  }),
  "whisper-1": Object.freeze({
    audio_input_usd_per_million: null,
    text_input_usd_per_million: null,
    cached_audio_input_usd_per_million: null,
    cached_text_input_usd_per_million: null,
    text_output_usd_per_million: null,
    audio_output_usd_per_million: null,
    duration_usd_per_minute: 0.006,
  }),
});

export const SUPPORTED_OPENAI_TRANSCRIPTION_MODELS = Object.freeze(
  Object.keys(OPENAI_TRANSCRIPTION_MODEL_PRICING),
);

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
    max_prompt_text_tokens_per_turn:
      DEFAULT_OPENAI_MAX_PROMPT_TEXT_TOKENS_PER_TURN,
    max_output_tokens_per_response:
      DEFAULT_OPENAI_MAX_OUTPUT_TOKENS_PER_RESPONSE,
    text_output_tokens_per_turn: 100,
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
    max_prompt_tokens_per_turn: DEFAULT_GEMINI_MAX_PROMPT_TOKENS_PER_TURN,
    max_input_tokens_per_turn: DEFAULT_GEMINI_MAX_INPUT_TOKENS_PER_TURN,
    context_tokens_per_second: 75,
    output_overhead_tokens_per_turn: 120,
    max_output_tokens_per_response:
      DEFAULT_GEMINI_MAX_OUTPUT_TOKENS_PER_RESPONSE,
    max_confirmation_child_connections: 3,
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
  maps_destinations_usd_per_1000_requests: 32.0,
  maps_default_usd_per_1000_requests: 32.0,
});

const MAPS_SKU_RATE_KEY = Object.freeze({
  geocode: "maps_geocode_usd_per_1000_requests",
  places_autocomplete: "maps_places_autocomplete_usd_per_1000_requests",
  places_search: "maps_places_search_usd_per_1000_requests",
  destinations: "maps_destinations_usd_per_1000_requests",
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

export function isSupportedOpenAiTranscriptionModel(modelId) {
  if (typeof modelId !== "string" || !modelId.trim()) return false;
  return Object.hasOwn(OPENAI_TRANSCRIPTION_MODEL_PRICING, modelId.trim());
}

export function resolveOpenAiTranscriptionPricing(modelId) {
  const trimmed = typeof modelId === "string" ? modelId.trim() : "";
  if (!trimmed || !Object.hasOwn(OPENAI_TRANSCRIPTION_MODEL_PRICING, trimmed)) {
    throw new Error(
      `pricing_unavailable_for_transcription_model:${trimmed || "missing"}`,
    );
  }
  return OPENAI_TRANSCRIPTION_MODEL_PRICING[trimmed];
}

/**
 * Parses OpenAI `conversation.item.input_audio_transcription.completed.usage`
 * into a strict validated breakdown (supporting both `type: "tokens"` and
 * `type: "duration"`). Never reads or retains transcript text.
 */
export function parseOpenAiTranscriptionUsagePayload(raw) {
  if (!isPlainObject(raw)) return null;
  if (raw.type === "duration") {
    if (!isPositiveFiniteNumber(raw.seconds)) return null;
    return {
      usage_type: "duration",
      duration_seconds: raw.seconds,
      total_tokens: 0,
      input_tokens: 0,
      output_tokens: 0,
      uncached_audio_input_tokens: 0,
      cached_audio_input_tokens: 0,
      uncached_text_input_tokens: 0,
      cached_text_input_tokens: 0,
      audio_output_tokens: 0,
      text_output_tokens: 0,
      breakdown_available: false,
    };
  }
  if (raw.type !== undefined && raw.type !== "tokens") {
    return null;
  }
  const totalTokens = raw.total_tokens;
  const inputTokens = raw.input_tokens;
  const outputTokens = raw.output_tokens;
  if (
    !isPositiveInt(totalTokens) ||
    !isNonNegativeInt(inputTokens) ||
    !isNonNegativeInt(outputTokens)
  ) {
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
  const unattributedTotal = totalTokens - inputTokens - outputTokens;
  if (outDetails) {
    const outText = outDetails.text_tokens;
    const outAudio = outDetails.audio_tokens;
    if (outText !== undefined && !isNonNegativeInt(outText)) return null;
    if (outAudio !== undefined && !isNonNegativeInt(outAudio)) return null;
    if (outText !== undefined || outAudio !== undefined) {
      const a = outAudio ?? 0;
      const t = outText ?? 0;
      if (a + t > outputTokens) return null;
      audioOutputTokens = a;
      textOutputTokens = t + (outputTokens - a - t) + unattributedTotal;
    } else {
      textOutputTokens = outputTokens + unattributedTotal;
    }
  } else {
    textOutputTokens = outputTokens + unattributedTotal;
  }

  return {
    usage_type: "tokens",
    duration_seconds: 0,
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

export function computeOpenAiTranscriptionCostUsd(modelId, normalizedUsage) {
  const rates = resolveOpenAiTranscriptionPricing(modelId);
  if (!isPlainObject(normalizedUsage)) {
    throw new Error("invalid_transcription_usage");
  }
  if (normalizedUsage.usage_type === "duration") {
    if (
      !isPositiveFiniteNumber(rates.duration_usd_per_minute) ||
      !isPositiveFiniteNumber(normalizedUsage.duration_seconds)
    ) {
      throw new Error(
        `pricing_unavailable_for_transcription_model:${String(modelId)}:duration`,
      );
    }
    return ceilUsdMicros(
      (normalizedUsage.duration_seconds / 60) * rates.duration_usd_per_minute,
    );
  }
  if (
    !isPositiveFiniteNumber(rates.audio_input_usd_per_million) ||
    !isPositiveFiniteNumber(rates.text_input_usd_per_million) ||
    !isPositiveFiniteNumber(rates.text_output_usd_per_million)
  ) {
    throw new Error(
      `pricing_unavailable_for_transcription_model:${String(modelId)}:tokens`,
    );
  }
  const perMillion = 1_000_000;
  const cachedAudioRate =
    rates.cached_audio_input_usd_per_million ??
    rates.audio_input_usd_per_million;
  const cachedTextRate =
    rates.cached_text_input_usd_per_million ?? rates.text_input_usd_per_million;
  const audioOutRate =
    rates.audio_output_usd_per_million ?? rates.text_output_usd_per_million;
  const rawCost =
    (normalizedUsage.uncached_audio_input_tokens / perMillion) *
      rates.audio_input_usd_per_million +
    (normalizedUsage.cached_audio_input_tokens / perMillion) * cachedAudioRate +
    (normalizedUsage.uncached_text_input_tokens / perMillion) *
      rates.text_input_usd_per_million +
    (normalizedUsage.cached_text_input_tokens / perMillion) * cachedTextRate +
    (normalizedUsage.audio_output_tokens / perMillion) * audioOutRate +
    (normalizedUsage.text_output_tokens / perMillion) *
      rates.text_output_usd_per_million;
  if (!Number.isFinite(rawCost) || rawCost < 0) {
    throw new Error("invalid_computed_transcription_cost");
  }
  return ceilUsdMicros(rawCost);
}

export function estimateOpenAiTranscriptionReservationUsd({
  modelId,
  audioBytes = 0,
  audioFormat = "audio/pcmu",
  maxOutputTokens = DEFAULT_OPENAI_MAX_OUTPUT_TOKENS_PER_RESPONSE,
  maxCallDurationMs = DEFAULT_MAX_CALL_DURATION_MS,
} = {}) {
  const rates = resolveOpenAiTranscriptionPricing(modelId);
  const bytesPerSec = audioFormat === "audio/pcm" ? 48_000 : 8_000;
  const safeBytes =
    typeof audioBytes === "number" &&
    Number.isFinite(audioBytes) &&
    audioBytes > 0
      ? audioBytes
      : 0;
  const audioSeconds =
    safeBytes > 0
      ? Math.max(1, safeBytes / bytesPerSec)
      : Math.max(1, Math.min(30, maxCallDurationMs / 1000));
  let tokenCost = 0;
  if (
    isPositiveFiniteNumber(rates.audio_input_usd_per_million) &&
    isPositiveFiniteNumber(rates.text_output_usd_per_million)
  ) {
    const audioInputTokens = Math.ceil(audioSeconds * 25);
    const textInputTokens = 500;
    const outTokens = isPositiveInt(maxOutputTokens)
      ? maxOutputTokens
      : DEFAULT_OPENAI_MAX_OUTPUT_TOKENS_PER_RESPONSE;
    tokenCost =
      (audioInputTokens / 1_000_000) * rates.audio_input_usd_per_million +
      (textInputTokens / 1_000_000) *
        (rates.text_input_usd_per_million ??
          rates.audio_input_usd_per_million) +
      (outTokens / 1_000_000) * rates.text_output_usd_per_million;
  }
  const durationCost = isPositiveFiniteNumber(rates.duration_usd_per_minute)
    ? (audioSeconds / 60) * rates.duration_usd_per_minute
    : 0;
  return Math.max(0.01, ceilUsdMicros(Math.max(tokenCost, durationCost)));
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
 * Computes the enforceable worst-case Google Maps SKU breakdown for a voice
 * tool execution, matching `GeoProviderConfigService.googleDestinations()`
 * (at most 3 Destinations requests per search / 1 per resolve).
 */
export function estimateWorstCaseMapsCallsForTool(
  toolName,
  toolInput = {},
  { destinationsEnabled = true, maxDestinationsPerSearch = 3 } = {},
) {
  const maxDest = destinationsEnabled
    ? Math.max(0, Math.min(3, Math.floor(maxDestinationsPerSearch)))
    : 0;
  const mode =
    isPlainObject(toolInput) && typeof toolInput.mode === "string"
      ? toolInput.mode.trim().toLowerCase()
      : null;

  if (toolName === "resolve_location") {
    if (mode === "select") {
      return [
        { sku: "geocode", requestCount: 1 },
        ...(maxDest > 0 ? [{ sku: "destinations", requestCount: 1 }] : []),
      ];
    }
    return [
      { sku: "geocode", requestCount: 1 },
      ...(maxDest > 0 ? [{ sku: "destinations", requestCount: maxDest }] : []),
    ];
  }
  if (toolName === "geocode_address") {
    return [
      { sku: "geocode", requestCount: 1 },
      ...(maxDest > 0 ? [{ sku: "destinations", requestCount: maxDest }] : []),
    ];
  }
  if (toolName === "estimate_fare") {
    return [
      { sku: "default", requestCount: 1 },
      { sku: "geocode", requestCount: 2 },
    ];
  }
  // Changing timing (or confirming a change) when committed pickup/dropoff
  // snapshots have expired re-geocodes both stops inside
  // `voice-booking-draft.service.ts:273-283` -> `revalidateCommitted`.
  if (
    toolName === "prepare_booking_change" ||
    toolName === "respond_to_confirmation"
  ) {
    return [{ sku: "geocode", requestCount: 2 }];
  }
  return [{ sku: "default", requestCount: 1 }];
}

/**
 * Computes the worst-case Google Maps USD charge for a single booking call
 * using `DEFAULT_BOOKING_MAPS_TOOLS`.
 */
export function estimateMapsWorstCasePerBookingCallUsd({
  destinationsEnabled = DEFAULT_MAPS_DESTINATIONS_ENABLED,
  maxDestinationsPerSearch = 3,
  pricing = GOOGLE_ANCILLARY_PRICING,
} = {}) {
  let total = 0;
  for (const [toolName, toolInput] of DEFAULT_BOOKING_MAPS_TOOLS) {
    const items = estimateWorstCaseMapsCallsForTool(toolName, toolInput, {
      destinationsEnabled,
      maxDestinationsPerSearch,
    });
    for (const item of items) {
      total += computeGoogleMapsCostUsd(item.requestCount, item.sku, pricing);
    }
  }
  return ceilUsdMicros(total);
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
 * Enforceable worst-case USD cost of ONE single response at full call duration
 * and configured/default input/output token ceilings, priced at worst-case
 * modality rates (handles missing modality breakdown fallback with zero
 * caching and zero average-ratio heuristics).
 */
export function estimateMaxSingleResponseCostUsd({
  provider,
  modelId,
  maxCallDurationMs = DEFAULT_MAX_CALL_DURATION_MS,
  maxPromptTextTokensPerTurn,
  maxInputTokensPerTurn,
  maxOutputTokensPerResponse,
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
  const maxInputRate = Math.max(
    rates.audio_input_usd_per_million,
    rates.text_input_usd_per_million,
  );
  const maxOutputRate = Math.max(
    rates.audio_output_usd_per_million,
    rates.text_output_usd_per_million,
  );
  if (provider === "gemini_live") {
    const promptBase =
      maxPromptTextTokensPerTurn ??
      rates.max_prompt_tokens_per_turn ??
      DEFAULT_GEMINI_MAX_PROMPT_TOKENS_PER_TURN;
    const maxInputCap =
      maxInputTokensPerTurn ??
      rates.max_input_tokens_per_turn ??
      DEFAULT_GEMINI_MAX_INPUT_TOKENS_PER_TURN;
    const maxOutputTokens =
      maxOutputTokensPerResponse ??
      rates.max_output_tokens_per_response ??
      DEFAULT_GEMINI_MAX_OUTPUT_TOKENS_PER_RESPONSE;
    if (
      !isPositiveInt(promptBase) ||
      !isPositiveInt(maxInputCap) ||
      !isPositiveInt(maxOutputTokens)
    ) {
      throw new Error("unbounded_call_usage_envelope:token_ceiling");
    }
    const maxInputTokens = Math.min(
      maxInputCap,
      promptBase + maxSeconds * (rates.context_tokens_per_second ?? 75),
    );
    const computed =
      (maxInputTokens / 1_000_000) * maxInputRate +
      (maxOutputTokens / 1_000_000) * maxOutputRate;
    return Math.max(
      UNMETERED_RESPONSE_UPPER_BOUND_USD.gemini_live,
      ceilUsdMicros(computed),
    );
  }
  if (provider === "openai_realtime") {
    const promptText =
      maxPromptTextTokensPerTurn ??
      rates.max_prompt_text_tokens_per_turn ??
      DEFAULT_OPENAI_MAX_PROMPT_TEXT_TOKENS_PER_TURN;
    const maxOutputTokens =
      maxOutputTokensPerResponse ??
      rates.max_output_tokens_per_response ??
      DEFAULT_OPENAI_MAX_OUTPUT_TOKENS_PER_RESPONSE;
    if (!isPositiveInt(promptText) || !isPositiveInt(maxOutputTokens)) {
      throw new Error("unbounded_call_usage_envelope:token_ceiling");
    }
    const maxInputTokens =
      promptText + maxSeconds * rates.audio_input_tokens_per_second;
    const computed =
      (maxInputTokens / 1_000_000) * maxInputRate +
      (maxOutputTokens / 1_000_000) * maxOutputRate;
    return Math.max(
      UNMETERED_RESPONSE_UPPER_BOUND_USD.openai_realtime,
      ceilUsdMicros(computed),
    );
  }
  throw new Error(`pricing_unavailable_for_provider:${String(provider)}`);
}

/**
 * Enforceable worst-case single-call USD upper bound. Every single turn up to
 * `maxResponsesPerCall` is bounded at full input & output ceiling and worst-case
 * modality rate (zero caching, zero average-proportion heuristics, zero
 * missing-breakdown shortfall). Throws if the envelope is unbounded.
 */
export function estimateConservativeCallUpperBoundUsd({
  provider,
  modelId,
  maxCallDurationMs = DEFAULT_MAX_CALL_DURATION_MS,
  maxResponsesPerCall,
  maxPromptTextTokensPerTurn,
  maxInputTokensPerTurn,
  maxOutputTokensPerResponse,
  pricingSchedule = PROVIDER_UNIT_PRICING,
}) {
  if (
    !isPositiveFiniteNumber(maxCallDurationMs) ||
    maxCallDurationMs > MAX_ALLOWED_CALL_DURATION_MS
  ) {
    throw new Error("unbounded_call_usage_envelope:max_call_duration_ms");
  }
  const effectiveMaxResponses =
    maxResponsesPerCall !== undefined
      ? maxResponsesPerCall
      : (DEFAULT_MAX_RESPONSES_PER_CALL_BY_PROVIDER[provider] ??
        DEFAULT_MAX_RESPONSES_PER_CALL);
  if (
    !isPositiveInt(effectiveMaxResponses) ||
    effectiveMaxResponses > MAX_ALLOWED_RESPONSES_PER_CALL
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
  const turns = effectiveMaxResponses;
  const maxInputRate = Math.max(
    rates.audio_input_usd_per_million,
    rates.text_input_usd_per_million,
  );
  const maxOutputRate = Math.max(
    rates.audio_output_usd_per_million,
    rates.text_output_usd_per_million,
  );

  const singleTurnWorstCase = estimateMaxSingleResponseCostUsd({
    provider,
    modelId,
    maxCallDurationMs,
    maxPromptTextTokensPerTurn,
    maxInputTokensPerTurn,
    maxOutputTokensPerResponse,
    pricingSchedule,
  });

  if (provider === "gemini_live") {
    const promptBase =
      maxPromptTextTokensPerTurn ??
      rates.max_prompt_tokens_per_turn ??
      DEFAULT_GEMINI_MAX_PROMPT_TOKENS_PER_TURN;
    const maxInputCap =
      maxInputTokensPerTurn ??
      rates.max_input_tokens_per_turn ??
      DEFAULT_GEMINI_MAX_INPUT_TOKENS_PER_TURN;
    const maxOutPerResp =
      maxOutputTokensPerResponse ??
      rates.max_output_tokens_per_response ??
      DEFAULT_GEMINI_MAX_OUTPUT_TOKENS_PER_RESPONSE;
    const contextPerSec = rates.context_tokens_per_second ?? 75;
    const inputPerTurn = Math.min(
      maxInputCap,
      promptBase + maxSeconds * contextPerSec,
    );
    const rawTurnUsd =
      (inputPerTurn / 1_000_000) * maxInputRate +
      (maxOutPerResp / 1_000_000) * maxOutputRate;
    const childConnections = rates.max_confirmation_child_connections ?? 3;
    const childConnectionsUsd =
      childConnections * UNMETERED_CONNECTION_UPPER_BOUND_USD.gemini_live;
    return Math.max(
      singleTurnWorstCase,
      ceilUsdMicros(turns * rawTurnUsd + childConnectionsUsd),
    );
  }

  if (provider === "openai_realtime") {
    const promptText =
      maxPromptTextTokensPerTurn ??
      rates.max_prompt_text_tokens_per_turn ??
      DEFAULT_OPENAI_MAX_PROMPT_TEXT_TOKENS_PER_TURN;
    const maxOutPerResp =
      maxOutputTokensPerResponse ??
      rates.max_output_tokens_per_response ??
      DEFAULT_OPENAI_MAX_OUTPUT_TOKENS_PER_RESPONSE;
    const inputPerTurn =
      promptText + maxSeconds * rates.audio_input_tokens_per_second;
    const rawTurnUsd =
      (inputPerTurn / 1_000_000) * maxInputRate +
      (maxOutPerResp / 1_000_000) * maxOutputRate;
    return Math.max(singleTurnWorstCase, ceilUsdMicros(turns * rawTurnUsd));
  }

  throw new Error(`pricing_unavailable_for_provider:${String(provider)}`);
}

/**
 * Worst-case reservation held under the ledger lock for ONE response (plus
 * Gemini confirmation child-connection upper bound). Replaces whole-call
 * upfront reservation so normal multi-turn calls fit within US$5 / US$2 while
 * still failing closed before any single response or child connection can
 * breach the cap.
 */
export function estimatePerResponseReservationUsd({
  provider,
  modelId,
  maxCallDurationMs = DEFAULT_MAX_CALL_DURATION_MS,
  maxPromptTextTokensPerTurn,
  maxInputTokensPerTurn,
  maxOutputTokensPerResponse,
  pricingSchedule = PROVIDER_UNIT_PRICING,
}) {
  const single = estimateMaxSingleResponseCostUsd({
    provider,
    modelId,
    maxCallDurationMs,
    maxPromptTextTokensPerTurn,
    maxInputTokensPerTurn,
    maxOutputTokensPerResponse,
    pricingSchedule,
  });
  if (provider === "gemini_live") {
    const rates =
      modelId && pricingSchedule === PROVIDER_UNIT_PRICING
        ? resolveModelPricing(provider, modelId)
        : pricingSchedule?.[provider];
    const childConnections = rates?.max_confirmation_child_connections ?? 3;
    const childConnectionsUsd =
      childConnections * UNMETERED_CONNECTION_UPPER_BOUND_USD.gemini_live;
    return ceilUsdMicros(single + childConnectionsUsd);
  }
  return single;
}

/**
 * Pre-run capacity & shortfall estimator for the planned comparison run
 * (including trial + full when running `openai-trial`, so we refuse pre-run
 * with 0 calls instead of spending trial money on a plan that cannot fit).
 */
export function assessComparisonBudgetCapacity({
  stage = "full",
  providers = ["openai_realtime", "gemini_live"],
  approvedMaxCallsPerProvider = 5,
  openaiCapUsd = DEFAULT_PROVIDER_BUDGET_CAPS_USD.openai_realtime,
  googleCapUsd = DEFAULT_PROVIDER_BUDGET_CAPS_USD.gemini_live,
  priorOpenAiSpentUsd = 0,
  priorOpenAiReservedUsd = 0,
  priorGoogleSpentUsd = 0,
  priorGoogleReservedUsd = 0,
  mapsDestinationsEnabled = DEFAULT_MAPS_DESTINATIONS_ENABLED,
  maxDestinationsPerSearch = 3,
  maxCallDurationMs = DEFAULT_MAX_CALL_DURATION_MS,
  openaiModelId = "gpt-realtime-2.1",
  geminiModelId = "gemini-live-2.5-flash-native-audio",
  plannedCallGroupsCount = 5,
  pricing = GOOGLE_ANCILLARY_PRICING,
} = {}) {
  const providerSet = new Set(providers);
  const mapsPerBooking = estimateMapsWorstCasePerBookingCallUsd({
    destinationsEnabled: mapsDestinationsEnabled,
    maxDestinationsPerSearch,
    pricing,
  });
  const priorOpenAiCommitted = ceilUsdMicros(
    priorOpenAiSpentUsd + priorOpenAiReservedUsd,
  );
  const priorGoogleCommitted = ceilUsdMicros(
    priorGoogleSpentUsd + priorGoogleReservedUsd,
  );

  const sumFirstN = (arr, count) => {
    let sum = 0;
    for (let i = 0; i < count; i += 1) {
      sum += arr[Math.min(i, arr.length - 1)] ?? 0;
    }
    return ceilUsdMicros(sum);
  };

  const fullCallsPerProvider = Math.min(
    plannedCallGroupsCount,
    Math.max(1, approvedMaxCallsPerProvider),
  );
  const openaiPlannedCalls =
    stage === "openai-trial"
      ? 1
      : providerSet.has("openai_realtime")
        ? fullCallsPerProvider
        : 0;
  const geminiPlannedCalls =
    stage === "openai-trial"
      ? 0
      : providerSet.has("gemini_live")
        ? fullCallsPerProvider
        : 0;

  // When running openai-trial, evaluate the entire comparison plan
  // (1 trial booking + full OpenAI + full Gemini) so we refuse 0 calls if the
  // combined plan cannot fit under the shared US$2 Google cap.
  const bookingCallsForGoogle =
    stage === "openai-trial"
      ? 1 + Math.min(3, plannedCallGroupsCount) * 2
      : Math.min(3, openaiPlannedCalls) + Math.min(3, geminiPlannedCalls);
  const geminiCallsForGoogle =
    stage === "openai-trial" ? plannedCallGroupsCount : geminiPlannedCalls;

  const projectedMapsUsd = ceilUsdMicros(
    bookingCallsForGoogle * mapsPerBooking,
  );
  const projectedVertexUsd = sumFirstN(
    DEFAULT_EMPIRICAL_GEMINI_CALL_COSTS_USD,
    geminiCallsForGoogle,
  );
  const projectedTtsUsd = ceilUsdMicros(
    bookingCallsForGoogle * DEFAULT_TTS_COST_PER_BOOKING_CALL_USD,
  );
  const geminiPerResponseReserve = estimatePerResponseReservationUsd({
    provider: "gemini_live",
    modelId: geminiModelId,
    maxCallDurationMs,
  });
  const projectedGoogleTotalUsd = ceilUsdMicros(
    priorGoogleCommitted +
      projectedMapsUsd +
      projectedVertexUsd +
      projectedTtsUsd,
  );
  const googleMinRequiredUsd =
    stage === "full" && providerSet.has("gemini_live")
      ? Math.max(
          projectedGoogleTotalUsd,
          ceilUsdMicros(priorGoogleCommitted + geminiPerResponseReserve),
        )
      : projectedGoogleTotalUsd;
  const googleShortfallUsd = Math.max(
    0,
    ceilUsdMicros(googleMinRequiredUsd - googleCapUsd),
  );

  const openaiPerResponseReserve = estimatePerResponseReservationUsd({
    provider: "openai_realtime",
    modelId: openaiModelId,
    maxCallDurationMs,
  });
  const openaiCallsToCheck =
    stage === "openai-trial" ? 1 + plannedCallGroupsCount : openaiPlannedCalls;
  const projectedOpenAiCallsUsd =
    stage === "openai-trial"
      ? ceilUsdMicros(
          DEFAULT_EMPIRICAL_OPENAI_TEXT_CALL_COSTS_USD[0] +
            sumFirstN(
              DEFAULT_EMPIRICAL_OPENAI_TEXT_CALL_COSTS_USD,
              plannedCallGroupsCount,
            ),
        )
      : sumFirstN(
          DEFAULT_EMPIRICAL_OPENAI_TEXT_CALL_COSTS_USD,
          openaiCallsToCheck,
        );
  const includesOpenAi =
    stage === "openai-trial" || providerSet.has("openai_realtime");
  const projectedOpenAiTotalUsd = includesOpenAi
    ? ceilUsdMicros(priorOpenAiCommitted + projectedOpenAiCallsUsd)
    : priorOpenAiCommitted;
  const openaiMinRequiredUsd = includesOpenAi
    ? Math.max(
        projectedOpenAiTotalUsd,
        ceilUsdMicros(priorOpenAiCommitted + openaiPerResponseReserve),
      )
    : priorOpenAiCommitted;
  const openaiShortfallUsd = includesOpenAi
    ? Math.max(0, ceilUsdMicros(openaiMinRequiredUsd - openaiCapUsd))
    : 0;

  const notes = [];
  if (!mapsDestinationsEnabled) {
    notes.push(
      "Google Maps Destinations (entrance lookup / 入口查詢) is disabled on both isolated APIs by default to fit within the shared US$2 Google cap.",
    );
  } else if (googleShortfallUsd > 0) {
    notes.push(
      `Google Maps Destinations enabled requires ~$${projectedGoogleTotalUsd.toFixed(3)} (> $${googleCapUsd.toFixed(2)} cap, shortfall $${googleShortfallUsd.toFixed(3)}). Disable Destinations on both APIs or obtain user cap approval.`,
    );
  }
  if (stage === "openai-trial") {
    notes.push(
      "Capacity check covers trial call #1 plus the subsequent full comparison (5 OpenAI + 5 Gemini calls, 7 booking calls total for Maps/TTS).",
    );
  }

  return {
    fits_within_cap: googleShortfallUsd === 0 && openaiShortfallUsd === 0,
    stage,
    maps_destinations_enabled: Boolean(mapsDestinationsEnabled),
    maps_worst_case_per_booking_call_usd: mapsPerBooking,
    booking_calls_counted_for_google: bookingCallsForGoogle,
    google: {
      cap_usd: googleCapUsd,
      prior_committed_usd: priorGoogleCommitted,
      per_response_reservation_usd: geminiPerResponseReserve,
      projected_maps_usd: projectedMapsUsd,
      projected_vertex_usd: projectedVertexUsd,
      projected_tts_usd: projectedTtsUsd,
      projected_total_usd: projectedGoogleTotalUsd,
      remaining_after_plan_usd: Math.max(
        0,
        ceilUsdMicros(googleCapUsd - projectedGoogleTotalUsd),
      ),
      shortfall_usd: googleShortfallUsd,
      fits_within_cap: googleShortfallUsd === 0,
    },
    openai: {
      cap_usd: openaiCapUsd,
      prior_committed_usd: priorOpenAiCommitted,
      per_response_reservation_usd: openaiPerResponseReserve,
      projected_calls_usd: includesOpenAi ? projectedOpenAiCallsUsd : 0,
      projected_total_usd: projectedOpenAiTotalUsd,
      remaining_after_plan_usd: Math.max(
        0,
        ceilUsdMicros(openaiCapUsd - projectedOpenAiTotalUsd),
      ),
      shortfall_usd: openaiShortfallUsd,
      fits_within_cap: openaiShortfallUsd === 0,
    },
    shortfall_usd: ceilUsdMicros(googleShortfallUsd + openaiShortfallUsd),
    notes,
  };
}

/**
 * Shared Google budget ledger covering Vertex Gemini Live, Cloud TTS, and Maps
 * (including Destinations) across BOTH OpenAI and Gemini comparison runs under
 * a single hard cap (US$2). Supports cross-process atomic persistence via
 * `persistentAdapter` and permanent retention of uncertain post-dispatch
 * reservations.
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
    persistentAdapter = null,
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
    this.persistentAdapter = persistentAdapter ?? null;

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
    this.stopListeners = new Set();
    this.stopped = false;
    this.stopReason = null;
    if (this.spentUsd >= this.capUsd) {
      this.stopped = true;
      this.stopReason = "google_budget_exhausted_prior_spend";
    }
  }

  addStopListener(listener) {
    if (typeof listener !== "function") return () => {};
    this.stopListeners.add(listener);
    return () => {
      this.stopListeners.delete(listener);
    };
  }

  #emitStop(reason) {
    for (const listener of [...this.stopListeners]) {
      try {
        listener(reason);
      } catch {
        // Never mask a budget stop with a listener error.
      }
    }
  }

  #applyGoogleStateSnapshot(g) {
    if (!g) return;
    const wasStopped = this.stopped;
    this.vertexSpentUsd = ceilUsdMicros(g.vertex_spent_usd);
    this.ttsSpentUsd = ceilUsdMicros(g.tts_spent_usd);
    this.mapsSpentUsd = ceilUsdMicros(g.maps_spent_usd);
    this.unsettledReservedUsd = ceilUsdMicros(g.unsettled_reserved_usd);
    this.ttsCharsTotal = isNonNegativeInt(g.tts_chars_total)
      ? g.tts_chars_total
      : this.ttsCharsTotal;
    this.ttsRequestCount = isNonNegativeInt(g.tts_request_count)
      ? g.tts_request_count
      : this.ttsRequestCount;
    this.mapsRequestCount = isNonNegativeInt(g.maps_request_count)
      ? g.maps_request_count
      : this.mapsRequestCount;
    if (g.maps_by_sku && isPlainObject(g.maps_by_sku)) {
      this.mapsBySku = { ...g.maps_by_sku };
    }
    if (g.stopped) {
      this.stopped = true;
      this.stopReason =
        this.stopReason ?? g.stop_reason ?? "google_ledger_previously_stopped";
    } else if (this.spentUsd >= this.capUsd && !this.stopped) {
      this.stopped = true;
      this.stopReason = "google_budget_exhausted_prior_spend";
    }
    if (!wasStopped && this.stopped) {
      this.#emitStop(this.stopReason);
    }
  }

  syncFromDisk() {
    if (!this.persistentAdapter?.readGoogleState) return;
    this.#applyGoogleStateSnapshot(this.persistentAdapter.readGoogleState());
  }

  applyCapCeiling(capUsd) {
    if (!isPositiveFiniteNumber(capUsd)) {
      throw new Error("invalid_google_cap_usd");
    }
    const wasStopped = this.stopped;
    this.capUsd = Math.min(this.capUsd, capUsd);
    if (this.spentUsd >= this.capUsd && !this.stopped) {
      this.stopped = true;
      this.stopReason = "google_budget_exhausted_prior_spend";
    }
    if (!wasStopped && this.stopped) {
      this.#emitStop(this.stopReason);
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
    // When persistentAdapter is active, disk unsettled_reserved_usd already
    // holds all active + permanently retained uncertain reservations.
    if (this.persistentAdapter) {
      return ceilUsdMicros(this.spentUsd + this.unsettledReservedUsd);
    }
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

  #normalizeMapsItems({ requestCount = 1, sku = "default", items = null }) {
    if (Array.isArray(items) && items.length > 0) {
      return items.map((entry) => {
        const c = entry?.requestCount;
        const s = entry?.sku ?? "default";
        return {
          sku: s,
          requestCount: c,
          costUsd: computeGoogleMapsCostUsd(c, s, this.pricing),
        };
      });
    }
    return [
      {
        sku,
        requestCount,
        costUsd: computeGoogleMapsCostUsd(requestCount, sku, this.pricing),
      },
    ];
  }

  canReserve(amountUsd, reasonCode = "google_budget_cap_exceeded") {
    if (!isNonNegativeFiniteNumber(amountUsd)) {
      throw new Error("invalid_google_reservation_amount");
    }
    if (this.persistentAdapter) {
      this.syncFromDisk();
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
      if (this.persistentAdapter) {
        const { googleState } = this.persistentAdapter.mutateGoogleState(
          (g, root) => {
            g.stopped = true;
            g.stop_reason = g.stop_reason ?? reasonCode;
            root.entries.push({
              ts: new Date().toISOString(),
              event: "google:budget_stop",
              reason: reasonCode,
              requested_usd: ceilUsdMicros(amountUsd),
            });
          },
        );
        this.#applyGoogleStateSnapshot(googleState);
      } else {
        this.#notify("budget_stop", {
          reason: reasonCode,
          requestedUsd: amountUsd,
        });
        this.#emitStop(reasonCode);
      }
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
    const reasonCode = "google_budget_cap_exceeded_before_tts";

    if (this.persistentAdapter) {
      const { result, googleState } = this.persistentAdapter.mutateGoogleState(
        (g, root) => {
          const totalSpent = ceilUsdMicros(
            g.vertex_spent_usd + g.tts_spent_usd + g.maps_spent_usd,
          );
          const committed = ceilUsdMicros(
            totalSpent + g.unsettled_reserved_usd,
          );
          const effCap = Math.min(this.capUsd, g.cap_usd);
          if (g.stopped || this.stopped) {
            return {
              ok: false,
              allowed: false,
              reason:
                g.stop_reason ??
                this.stopReason ??
                "google_ledger_previously_stopped",
              committed_usd: committed,
              cap_usd: effCap,
              requested_usd: costUsd,
            };
          }
          const projected = ceilUsdMicros(committed + costUsd);
          if (committed >= effCap || projected > effCap) {
            g.stopped = true;
            g.stop_reason = g.stop_reason ?? reasonCode;
            root.entries.push({
              ts: new Date().toISOString(),
              event: "google:budget_stop",
              reason: reasonCode,
              requested_usd: costUsd,
            });
            return {
              ok: false,
              allowed: false,
              reason: reasonCode,
              committed_usd: committed,
              projected_usd: projected,
              cap_usd: effCap,
              requested_usd: costUsd,
            };
          }
          const reservationId = this.#nextReservationId("tts");
          g.unsettled_reserved_usd = ceilUsdMicros(
            g.unsettled_reserved_usd + costUsd,
          );
          root.entries.push({
            ts: new Date().toISOString(),
            event: "google:reserve_tts",
            reservation_id: reservationId,
            amount_usd: costUsd,
            chars,
          });
          this.activeReservations.set(reservationId, {
            kind: "tts",
            amountUsd: costUsd,
            chars,
            sourceProvider,
            label,
          });
          return {
            ok: true,
            allowed: true,
            reservationId,
            reserved_usd: costUsd,
            committed_usd: projected,
            cap_usd: effCap,
          };
        },
      );
      this.#applyGoogleStateSnapshot(googleState);
      if (!result.ok) {
        this.stopped = true;
        this.stopReason = this.stopReason ?? result.reason;
        this.#emitStop(this.stopReason);
      }
      return result;
    }

    const check = this.canReserve(costUsd, reasonCode);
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

    if (this.persistentAdapter) {
      const { googleState } = this.persistentAdapter.mutateGoogleState(
        (g, root) => {
          g.unsettled_reserved_usd = Math.max(
            0,
            ceilUsdMicros(g.unsettled_reserved_usd - res.amountUsd),
          );
          g.tts_spent_usd = ceilUsdMicros(g.tts_spent_usd + actualCostUsd);
          g.tts_chars_total += chars;
          g.tts_request_count += 1;
          const totalSpent = ceilUsdMicros(
            g.vertex_spent_usd + g.tts_spent_usd + g.maps_spent_usd,
          );
          if (totalSpent >= Math.min(this.capUsd, g.cap_usd) && !g.stopped) {
            g.stopped = true;
            g.stop_reason = "google_budget_cap_reached_after_tts";
          }
          root.entries.push({
            ts: new Date().toISOString(),
            event: "google:commit_tts",
            reservation_id: reservationId,
            cost_usd: actualCostUsd,
            total_spent_usd: totalSpent,
            stopped: g.stopped,
          });
        },
      );
      this.#applyGoogleStateSnapshot(googleState);
      return {
        ok: !this.stopped,
        cost_usd: actualCostUsd,
        total_spent_usd: this.spentUsd,
        stopped: this.stopped,
        stop_reason: this.stopReason,
      };
    }

    const wasStopped = this.stopped;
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
    if (!wasStopped && this.stopped) {
      this.#emitStop(this.stopReason);
    }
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
    items = null,
    sourceProvider = "unknown",
    label = null,
  } = {}) {
    const normalizedItems = this.#normalizeMapsItems({
      requestCount,
      sku,
      items,
    });
    const costUsd = ceilUsdMicros(
      normalizedItems.reduce((sum, entry) => sum + entry.costUsd, 0),
    );
    const totalCount = normalizedItems.reduce(
      (sum, entry) => sum + entry.requestCount,
      0,
    );
    const reasonCode = "google_budget_cap_exceeded_before_maps";

    if (this.persistentAdapter) {
      const { result, googleState } = this.persistentAdapter.mutateGoogleState(
        (g, root) => {
          const totalSpent = ceilUsdMicros(
            g.vertex_spent_usd + g.tts_spent_usd + g.maps_spent_usd,
          );
          const committed = ceilUsdMicros(
            totalSpent + g.unsettled_reserved_usd,
          );
          const effCap = Math.min(this.capUsd, g.cap_usd);
          if (g.stopped || this.stopped) {
            return {
              ok: false,
              allowed: false,
              reason:
                g.stop_reason ??
                this.stopReason ??
                "google_ledger_previously_stopped",
              committed_usd: committed,
              cap_usd: effCap,
              requested_usd: costUsd,
            };
          }
          const projected = ceilUsdMicros(committed + costUsd);
          if (committed >= effCap || projected > effCap) {
            g.stopped = true;
            g.stop_reason = g.stop_reason ?? reasonCode;
            root.entries.push({
              ts: new Date().toISOString(),
              event: "google:budget_stop",
              reason: reasonCode,
              requested_usd: costUsd,
            });
            return {
              ok: false,
              allowed: false,
              reason: reasonCode,
              committed_usd: committed,
              projected_usd: projected,
              cap_usd: effCap,
              requested_usd: costUsd,
            };
          }
          const reservationId = this.#nextReservationId("maps");
          g.unsettled_reserved_usd = ceilUsdMicros(
            g.unsettled_reserved_usd + costUsd,
          );
          root.entries.push({
            ts: new Date().toISOString(),
            event: "google:reserve_maps",
            reservation_id: reservationId,
            amount_usd: costUsd,
            request_count: totalCount,
          });
          this.activeReservations.set(reservationId, {
            kind: "maps",
            amountUsd: costUsd,
            requestCount: totalCount,
            sku:
              normalizedItems.length === 1 ? normalizedItems[0].sku : "mixed",
            items: normalizedItems,
            sourceProvider,
            label,
          });
          return {
            ok: true,
            allowed: true,
            reservationId,
            reserved_usd: costUsd,
            committed_usd: projected,
            cap_usd: effCap,
            items: normalizedItems.map(({ sku: s, requestCount: c }) => ({
              sku: s,
              requestCount: c,
            })),
          };
        },
      );
      this.#applyGoogleStateSnapshot(googleState);
      if (!result.ok) {
        this.stopped = true;
        this.stopReason = this.stopReason ?? result.reason;
        this.#emitStop(this.stopReason);
      }
      return result;
    }

    const check = this.canReserve(costUsd, reasonCode);
    if (!check.allowed) {
      return { ok: false, allowed: false, ...check };
    }
    const reservationId = this.#nextReservationId("maps");
    this.activeReservations.set(reservationId, {
      kind: "maps",
      amountUsd: costUsd,
      requestCount: totalCount,
      sku: normalizedItems.length === 1 ? normalizedItems[0].sku : "mixed",
      items: normalizedItems,
      sourceProvider,
      label,
    });
    this.#notify("reserve_maps", {
      reservationId,
      amountUsd: costUsd,
      requestCount: totalCount,
      sku: normalizedItems.length === 1 ? normalizedItems[0].sku : "mixed",
      sourceProvider,
    });
    return {
      ok: true,
      allowed: true,
      reservationId,
      reserved_usd: costUsd,
      committed_usd: this.committedUsd,
      cap_usd: this.capUsd,
      items: normalizedItems.map(({ sku: s, requestCount: c }) => ({
        sku: s,
        requestCount: c,
      })),
    };
  }

  commitMaps(reservationId, { actualRequestCount, sku, actualItems } = {}) {
    const res = this.activeReservations.get(reservationId);
    if (!res || res.kind !== "maps") {
      throw new Error(`unknown_maps_reservation:${String(reservationId)}`);
    }
    let committedItems;
    if (Array.isArray(actualItems) && actualItems.length > 0) {
      committedItems = this.#normalizeMapsItems({ items: actualItems });
    } else if (actualRequestCount !== undefined || sku !== undefined) {
      committedItems = this.#normalizeMapsItems({
        requestCount: actualRequestCount ?? res.requestCount,
        sku: sku ?? (res.sku !== "mixed" ? res.sku : "default"),
      });
    } else {
      committedItems = res.items;
    }
    const actualCostUsd = ceilUsdMicros(
      committedItems.reduce((sum, entry) => sum + entry.costUsd, 0),
    );
    const totalCount = committedItems.reduce(
      (sum, entry) => sum + entry.requestCount,
      0,
    );
    this.activeReservations.delete(reservationId);

    if (this.persistentAdapter) {
      const { googleState } = this.persistentAdapter.mutateGoogleState(
        (g, root) => {
          g.unsettled_reserved_usd = Math.max(
            0,
            ceilUsdMicros(g.unsettled_reserved_usd - res.amountUsd),
          );
          g.maps_spent_usd = ceilUsdMicros(g.maps_spent_usd + actualCostUsd);
          g.maps_request_count += totalCount;
          g.maps_by_sku = isPlainObject(g.maps_by_sku)
            ? { ...g.maps_by_sku }
            : {};
          for (const item of committedItems) {
            g.maps_by_sku[item.sku] =
              (g.maps_by_sku[item.sku] ?? 0) + item.requestCount;
          }
          const totalSpent = ceilUsdMicros(
            g.vertex_spent_usd + g.tts_spent_usd + g.maps_spent_usd,
          );
          if (totalSpent >= Math.min(this.capUsd, g.cap_usd) && !g.stopped) {
            g.stopped = true;
            g.stop_reason = "google_budget_cap_reached_after_maps";
          }
          root.entries.push({
            ts: new Date().toISOString(),
            event: "google:commit_maps",
            reservation_id: reservationId,
            cost_usd: actualCostUsd,
            request_count: totalCount,
            total_spent_usd: totalSpent,
            stopped: g.stopped,
          });
        },
      );
      this.#applyGoogleStateSnapshot(googleState);
      return {
        ok: !this.stopped,
        cost_usd: actualCostUsd,
        total_spent_usd: this.spentUsd,
        stopped: this.stopped,
        stop_reason: this.stopReason,
      };
    }

    const wasStopped = this.stopped;
    this.mapsSpentUsd = ceilUsdMicros(this.mapsSpentUsd + actualCostUsd);
    this.mapsRequestCount += totalCount;
    for (const item of committedItems) {
      this.mapsBySku[item.sku] =
        (this.mapsBySku[item.sku] ?? 0) + item.requestCount;
    }
    if (this.spentUsd >= this.capUsd && !this.stopped) {
      this.stopped = true;
      this.stopReason = "google_budget_cap_reached_after_maps";
    }
    this.#notify("commit_maps", {
      reservationId,
      actualCostUsd,
      requestCount: totalCount,
      sourceProvider: res.sourceProvider,
    });
    if (!wasStopped && this.stopped) {
      this.#emitStop(this.stopReason);
    }
    return {
      ok: !this.stopped,
      cost_usd: actualCostUsd,
      total_spent_usd: this.spentUsd,
      stopped: this.stopped,
      stop_reason: this.stopReason,
    };
  }

  /**
   * Permanently retains a reservation when an upstream Google request was
   * already dispatched and its outcome (timeout/network error) is unknown.
   * Stops the shared ledger and notifies all subscribed meters.
   */
  retainUncertainReservation(
    reservationId,
    { reason = "google_upstream_outcome_unknown" } = {},
  ) {
    const res = this.activeReservations.get(reservationId);
    if (!res) return false;
    this.activeReservations.delete(reservationId);

    if (this.persistentAdapter) {
      const { googleState } = this.persistentAdapter.mutateGoogleState(
        (g, root) => {
          // Reservation stays inside g.unsettled_reserved_usd permanently!
          g.stopped = true;
          g.stop_reason = g.stop_reason ?? reason;
          root.entries.push({
            ts: new Date().toISOString(),
            event: "google:retain_uncertain_reservation",
            reservation_id: reservationId,
            retained_usd: res.amountUsd,
            reason,
          });
        },
      );
      this.#applyGoogleStateSnapshot(googleState);
      return true;
    }

    this.unsettledReservedUsd = ceilUsdMicros(
      this.unsettledReservedUsd + res.amountUsd,
    );
    this.stopped = true;
    this.stopReason = this.stopReason ?? reason;
    this.#notify("retain_uncertain_reservation", {
      reservationId,
      retainedUsd: res.amountUsd,
      reason,
    });
    this.#emitStop(this.stopReason);
    return true;
  }

  /**
   * Releases an active reservation ONLY when a request was definitively NOT
   * dispatched upstream. Never call after fetch() has started.
   */
  releaseReservation(reservationId) {
    const res = this.activeReservations.get(reservationId);
    if (!res) return false;
    this.activeReservations.delete(reservationId);
    if (this.persistentAdapter) {
      const { googleState } = this.persistentAdapter.mutateGoogleState(
        (g, root) => {
          g.unsettled_reserved_usd = Math.max(
            0,
            ceilUsdMicros(g.unsettled_reserved_usd - res.amountUsd),
          );
          root.entries.push({
            ts: new Date().toISOString(),
            event: "google:release_reservation",
            reservation_id: reservationId,
            released_usd: res.amountUsd,
          });
        },
      );
      this.#applyGoogleStateSnapshot(googleState);
      return true;
    }
    this.#notify("release_reservation", { reservationId });
    return true;
  }

  reserveVertexCall(callId, upperBoundUsd) {
    const reasonCode = "google_budget_exhausted_before_call";
    if (this.persistentAdapter) {
      const { result, googleState } = this.persistentAdapter.mutateGoogleState(
        (g, root) => {
          const totalSpent = ceilUsdMicros(
            g.vertex_spent_usd + g.tts_spent_usd + g.maps_spent_usd,
          );
          const committed = ceilUsdMicros(
            totalSpent + g.unsettled_reserved_usd,
          );
          const effCap = Math.min(this.capUsd, g.cap_usd);
          if (g.stopped || this.stopped) {
            return {
              ok: false,
              allowed: false,
              reason:
                g.stop_reason ??
                this.stopReason ??
                "google_ledger_previously_stopped",
              committed_usd: committed,
              cap_usd: effCap,
            };
          }
          const projected = ceilUsdMicros(committed + upperBoundUsd);
          if (committed >= effCap || projected > effCap) {
            g.stopped = true;
            g.stop_reason = g.stop_reason ?? reasonCode;
            root.entries.push({
              ts: new Date().toISOString(),
              event: "google:budget_stop",
              reason: reasonCode,
              requested_usd: ceilUsdMicros(upperBoundUsd),
            });
            return {
              ok: false,
              allowed: false,
              reason: reasonCode,
              committed_usd: committed,
              projected_usd: projected,
              cap_usd: effCap,
            };
          }
          const key = `vertex:${callId}`;
          g.unsettled_reserved_usd = ceilUsdMicros(
            g.unsettled_reserved_usd + ceilUsdMicros(upperBoundUsd),
          );
          this.activeReservations.set(key, {
            kind: "vertex",
            callId,
            amountUsd: ceilUsdMicros(upperBoundUsd),
            originalUpperBoundUsd: ceilUsdMicros(upperBoundUsd),
            recordedSpendUsd: 0,
            sourceProvider: "gemini_live",
          });
          return { ok: true, allowed: true, reservationId: key };
        },
      );
      this.#applyGoogleStateSnapshot(googleState);
      if (!result.ok) {
        this.stopped = true;
        this.stopReason = this.stopReason ?? result.reason;
        this.#emitStop(this.stopReason);
      }
      return result;
    }

    const check = this.canReserve(upperBoundUsd, reasonCode);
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
    if (this.persistentAdapter) {
      const key = `vertex:${callId}`;
      const res = this.activeReservations.get(key);
      let releaseUsd = 0;
      if (res) {
        const nextRecorded = ceilUsdMicros(res.recordedSpendUsd + deltaUsd);
        const nextRemaining = Math.max(
          0,
          ceilUsdMicros(res.originalUpperBoundUsd - nextRecorded),
        );
        releaseUsd = Math.max(0, ceilUsdMicros(res.amountUsd - nextRemaining));
        res.recordedSpendUsd = nextRecorded;
        res.amountUsd = nextRemaining;
      }
      const { googleState } = this.persistentAdapter.mutateGoogleState((g) => {
        g.vertex_spent_usd = ceilUsdMicros(g.vertex_spent_usd + deltaUsd);
        g.unsettled_reserved_usd = Math.max(
          0,
          ceilUsdMicros(g.unsettled_reserved_usd - releaseUsd),
        );
        const totalSpent = ceilUsdMicros(
          g.vertex_spent_usd + g.tts_spent_usd + g.maps_spent_usd,
        );
        if (totalSpent >= Math.min(this.capUsd, g.cap_usd) && !g.stopped) {
          g.stopped = true;
          g.stop_reason = "budget_cap_exceeded_mid_call";
        }
      });
      this.#applyGoogleStateSnapshot(googleState);
      return;
    }

    const wasStopped = this.stopped;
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
    if (!wasStopped && this.stopped) {
      this.#emitStop(this.stopReason);
    }
  }

  /**
   * Atomically settles one response delta and replenishes the in-memory
   * reservation for the next response. If the cap cannot fund the next
   * response (taking other active reservations into account), releases this
   * call's old reservation and stops the ledger immediately.
   */
  replenishVertexCall(
    callId,
    { deltaUsd = 0, nextReserveUsd = 0, isFinalResponse = false } = {},
  ) {
    const key = `vertex:${callId}`;
    const res = this.activeReservations.get(key);
    const prevReserved = res?.amountUsd ?? 0;
    const wasStopped = this.stopped;
    if (isPositiveFiniteNumber(deltaUsd)) {
      this.vertexSpentUsd = ceilUsdMicros(this.vertexSpentUsd + deltaUsd);
    }
    const otherReservedUsd = Math.max(
      0,
      ceilUsdMicros(
        this.unsettledReservedUsd + this.activeReservedUsd - prevReserved,
      ),
    );
    const effectiveCommitted = ceilUsdMicros(this.spentUsd + otherReservedUsd);

    let stopped = this.stopped;
    let stopReason = this.stopReason;
    let newReservedUsd = 0;

    if (!stopped && effectiveCommitted >= this.capUsd) {
      stopped = true;
      stopReason = "budget_cap_exceeded_mid_call";
    } else if (!stopped && isFinalResponse) {
      newReservedUsd = 0;
    } else if (
      !stopped &&
      isPositiveFiniteNumber(nextReserveUsd) &&
      ceilUsdMicros(effectiveCommitted + nextReserveUsd) > this.capUsd
    ) {
      stopped = true;
      stopReason = "budget_headroom_exhausted_mid_call";
    } else if (!stopped) {
      newReservedUsd = ceilUsdMicros(nextReserveUsd);
    }

    if (res) {
      if (newReservedUsd > 0) {
        res.amountUsd = newReservedUsd;
        res.recordedSpendUsd = ceilUsdMicros(res.recordedSpendUsd + deltaUsd);
      } else {
        res.amountUsd = 0;
      }
    }

    if (stopped) {
      this.stopped = true;
      this.stopReason = this.stopReason ?? stopReason;
    }
    if (!wasStopped && this.stopped) {
      this.#emitStop(this.stopReason);
    }
    return {
      ok: !stopped,
      stopped,
      stopReason: this.stopReason,
      effectiveCommittedWithOthers: effectiveCommitted,
      otherReservedUsd,
      newReservedUsd,
    };
  }

  settleVertexCall(callId, { additionalChargedUsd = 0 } = {}) {
    const key = `vertex:${callId}`;
    const res = this.activeReservations.get(key);
    this.activeReservations.delete(key);

    if (this.persistentAdapter) {
      const remainingOnDisk = res?.amountUsd ?? 0;
      const { googleState } = this.persistentAdapter.mutateGoogleState(
        (g, root) => {
          g.unsettled_reserved_usd = Math.max(
            0,
            ceilUsdMicros(g.unsettled_reserved_usd - remainingOnDisk),
          );
          if (
            isNonNegativeFiniteNumber(additionalChargedUsd) &&
            additionalChargedUsd > 0
          ) {
            g.vertex_spent_usd = ceilUsdMicros(
              g.vertex_spent_usd + additionalChargedUsd,
            );
          }
          const totalSpent = ceilUsdMicros(
            g.vertex_spent_usd + g.tts_spent_usd + g.maps_spent_usd,
          );
          if (totalSpent >= Math.min(this.capUsd, g.cap_usd) && !g.stopped) {
            g.stopped = true;
            g.stop_reason = "google_budget_exhausted_after_call";
          }
          root.entries.push({
            ts: new Date().toISOString(),
            event: "google:settle_vertex",
            call_id: callId,
            total_spent_usd: totalSpent,
            stopped: g.stopped,
          });
        },
      );
      this.#applyGoogleStateSnapshot(googleState);
      return;
    }

    const wasStopped = this.stopped;
    if (
      isNonNegativeFiniteNumber(additionalChargedUsd) &&
      additionalChargedUsd > 0
    ) {
      this.vertexSpentUsd = ceilUsdMicros(
        this.vertexSpentUsd + additionalChargedUsd,
      );
    }
    if (this.spentUsd >= this.capUsd && !this.stopped) {
      this.stopped = true;
      this.stopReason = "google_budget_exhausted_after_call";
    }
    this.#notify("settle_vertex", {
      callId,
      originalReservedUsd: res?.originalUpperBoundUsd ?? 0,
      additionalChargedUsd,
    });
    if (!wasStopped && this.stopped) {
      this.#emitStop(this.stopReason);
    }
  }

  getSummary() {
    return {
      cap_usd: this.capUsd,
      vertex_spent_usd: this.vertexSpentUsd,
      tts_spent_usd: this.ttsSpentUsd,
      maps_spent_usd: this.mapsSpentUsd,
      total_spent_usd: this.spentUsd,
      unsettled_reserved_usd: this.unsettledReservedUsd,
      active_reserved_usd: this.persistentAdapter ? 0 : this.activeReservedUsd,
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

export const OPENAI_NONFATAL_CANCEL_RACE_ERROR_CODE =
  "response_cancel_not_active";

const SAFE_DIAGNOSTIC_IDENTIFIER_RE = /^[A-Za-z0-9._:-]{1,96}$/;

function sanitizeDiagnosticIdentifier(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || !SAFE_DIAGNOSTIC_IDENTIFIER_RE.test(trimmed)) return null;
  if (!scanTextForLeaks(trimmed).ok) return null;
  return trimmed;
}

export function isNonFatalOpenAiCancelRaceObservation(obs) {
  if (!obs || typeof obs !== "object") return false;
  if (obs.provider !== "openai_realtime") return false;
  if (obs.kind !== "provider_error") return false;
  if (obs.error_source !== "top_level_error") return false;
  if (obs.error_code !== OPENAI_NONFATAL_CANCEL_RACE_ERROR_CODE) return false;
  if (obs.nonfatal_cancel_race !== true) return false;
  if (obs.response_failed === true) return false;
  if (obs.response_status === "failed") return false;
  if (obs.has_attached_usage === true) return false;
  if (obs.has_failure_state === true) return false;
  if (obs.usage !== undefined && obs.usage !== null) return false;
  return true;
}

function isFailedResponseObservation(obs) {
  if (!obs || typeof obs !== "object") return false;
  if (obs.response_failed === true) return true;
  if (obs.response_status === "failed") return true;
  if (typeof obs.error_code === "string" && obs.error_code.trim()) return true;
  if (typeof obs.error_type === "string" && obs.error_type.trim()) return true;
  return false;
}

function resolveProviderErrorReason(obs, fallbackCode = "unknown") {
  const code =
    (typeof obs?.error_code === "string" && obs.error_code.trim()) ||
    (typeof obs?.error_type === "string" && obs.error_type.trim()) ||
    fallbackCode;
  return `provider_error:${code}`;
}

export class CostMeter {
  constructor({
    provider,
    modelId,
    capUsd,
    perCallCapUsd = null,
    maxCallDurationMs = DEFAULT_MAX_CALL_DURATION_MS,
    maxResponsesPerCall,
    maxPromptTextTokensPerTurn,
    maxInputTokensPerTurn,
    maxOutputTokensPerResponse,
    nextCallUpperBoundUsd,
    midCallHeadroomUsd,
    priorSpentUsd = 0,
    priorUnsettledReservedUsd = 0,
    priorCallsDialed = 0,
    maxCalls = null,
    requireKnownModelPricing = false,
    googleLedger = null,
    secretVersion = null,
    persistentAdapter = null,
    onLedgerMutation = null,
    pricingSchedule = PROVIDER_UNIT_PRICING,
    now = () => Date.now(),
  }) {
    const effectiveMaxResponsesPerCall =
      maxResponsesPerCall !== undefined
        ? maxResponsesPerCall
        : (DEFAULT_MAX_RESPONSES_PER_CALL_BY_PROVIDER[provider] ??
          DEFAULT_MAX_RESPONSES_PER_CALL);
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
      !isPositiveInt(effectiveMaxResponsesPerCall) ||
      effectiveMaxResponsesPerCall > MAX_ALLOWED_RESPONSES_PER_CALL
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
    // Default dial reservation holds worst-case cost for ONE response (plus
    // Gemini child-connection upper bound), replenished under lock after each
    // response instead of reserving the entire call upfront.
    const defaultPerResponseReserve = estimatePerResponseReservationUsd({
      provider,
      modelId: trimmedModelId,
      maxCallDurationMs,
      maxPromptTextTokensPerTurn,
      maxInputTokensPerTurn,
      maxOutputTokensPerResponse,
      pricingSchedule,
    });
    const upperBound = nextCallUpperBoundUsd ?? defaultPerResponseReserve;
    if (!isPositiveFiniteNumber(upperBound)) {
      throw new Error("invalid_next_call_upper_bound_usd");
    }

    const headroom =
      midCallHeadroomUsd !== undefined
        ? midCallHeadroomUsd
        : defaultPerResponseReserve;
    if (!isNonNegativeFiniteNumber(headroom)) {
      throw new Error("invalid_mid_call_headroom_usd");
    }

    this.provider = provider;
    this.modelId = trimmedModelId;
    this.capUsd = capUsd;
    this.perCallCapUsd = perCallCapUsd;
    this.maxCallDurationMs = maxCallDurationMs;
    this.maxResponsesPerCall = effectiveMaxResponsesPerCall;
    this.nextCallUpperBoundUsd = upperBound;
    this.midCallHeadroomUsd = headroom;
    this.perResponseReserveUsd = headroom;
    this.priorSpentUsd = ceilUsdMicros(priorSpentUsd);
    this.unsettledReservedUsd = ceilUsdMicros(priorUnsettledReservedUsd);
    this.priorCallsDialed = priorCallsDialed;
    this.diskCallsDialed = priorCallsDialed;
    this.maxCalls = maxCalls;
    this.secretVersion = secretVersion;
    this.pricingSchedule = pricingSchedule;
    this.now = now;
    this.persistentAdapter = persistentAdapter ?? null;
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
    this.transcriptionTotals = emptyTokenTotals();
    this.transcriptionCostUsd = 0;
    this.transcriptionDurationSeconds = 0;
    this.missingUsageCalls = 0;

    if (this.spentUsd >= this.capUsd) {
      this.stopped = true;
      this.stopReason = "budget_exhausted_prior_spend";
    }

    // Bind BOTH OpenAI and Gemini meters to the shared Google ledger stop signal.
    if (this.googleLedger) {
      this.googleLedger.addStopListener((reason) => {
        this.stopped = true;
        this.stopReason =
          this.stopReason ?? reason ?? "google_ledger_previously_stopped";
        this.#triggerHangup(this.stopReason);
      });
      if (this.googleLedger.stopped) {
        this.stopped = true;
        this.stopReason =
          this.stopReason ??
          this.googleLedger.stopReason ??
          "google_ledger_previously_stopped";
      }
    }
  }

  #syncFromDisk() {
    if (!this.persistentAdapter?.syncState) return;
    const fresh = this.persistentAdapter.syncState();
    if (!fresh) return;
    if (fresh.global_hard_stop?.stopped) {
      this.stopped = true;
      this.stopReason =
        this.stopReason ?? fresh.global_hard_stop.reason ?? "global_hard_stop";
    }
    if (fresh.google_shared?.stopped) {
      this.stopped = true;
      this.stopReason =
        this.stopReason ??
        fresh.google_shared.stop_reason ??
        "google_ledger_previously_stopped";
    }
    this.googleLedger?.syncFromDisk?.();
    if (this.provider === "openai_realtime" && fresh.openai_realtime) {
      const oai = fresh.openai_realtime;
      this.spentUsd = ceilUsdMicros(oai.spent_usd);
      this.unsettledReservedUsd = ceilUsdMicros(oai.unsettled_reserved_usd);
      this.diskCallsDialed = oai.calls_dialed;
      if (oai.stopped) {
        this.stopped = true;
        this.stopReason =
          this.stopReason ??
          oai.stop_reason ??
          "openai_ledger_previously_stopped";
      }
    } else if (this.provider === "gemini_live" && fresh.google_shared) {
      const g = fresh.google_shared;
      this.spentUsd = ceilUsdMicros(
        g.vertex_spent_usd + g.tts_spent_usd + g.maps_spent_usd,
      );
      this.unsettledReservedUsd = ceilUsdMicros(g.unsettled_reserved_usd);
      this.diskCallsDialed = g.calls_dialed;
      if (g.stopped) {
        this.stopped = true;
        this.stopReason =
          this.stopReason ??
          g.stop_reason ??
          "google_ledger_previously_stopped";
      }
    }
  }

  #persistStopIfNeeded(reason) {
    if (!this.persistentAdapter?.persistStop) return;
    this.persistentAdapter.persistStop({
      provider: this.provider,
      reason,
    });
  }

  applyCapCeiling(capUsd) {
    if (!isPositiveFiniteNumber(capUsd)) {
      throw new Error("invalid_cap_usd");
    }
    this.capUsd = Math.min(this.capUsd, capUsd);
    if (this.provider === "gemini_live" && this.googleLedger) {
      this.googleLedger.applyCapCeiling(this.capUsd);
    }
    if (this.spentUsd >= this.capUsd && !this.stopped) {
      this.stopped = true;
      this.stopReason = "budget_exhausted_prior_spend";
    }
  }

  applyMaxCallsCeiling(maxCalls) {
    if (maxCalls === null || maxCalls === undefined) return;
    if (!isPositiveInt(maxCalls)) {
      throw new Error("invalid_max_calls");
    }
    this.maxCalls =
      this.maxCalls === null ? maxCalls : Math.min(this.maxCalls, maxCalls);
  }

  get committedUsd() {
    if (this.persistentAdapter) {
      const diskCommitted = ceilUsdMicros(
        this.spentUsd + this.unsettledReservedUsd,
      );
      if (this.provider === "gemini_live" && this.googleLedger) {
        return Math.max(diskCommitted, this.googleLedger.committedUsd);
      }
      return diskCommitted;
    }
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
    return this.persistentAdapter
      ? this.diskCallsDialed
      : this.priorCallsDialed + this.callsStarted;
  }

  #ensureGoogleLedger() {
    if (!this.googleLedger) {
      this.googleLedger = new GoogleSharedBudgetLedger({
        capUsd: DEFAULT_PROVIDER_BUDGET_CAPS_USD.gemini_live,
      });
      this.googleLedger.addStopListener((reason) => {
        this.stopped = true;
        this.stopReason =
          this.stopReason ?? reason ?? "google_ledger_previously_stopped";
        this.#triggerHangup(this.stopReason);
      });
    }
    return this.googleLedger;
  }

  canStartNextCall(callId = "next") {
    this.#syncFromDisk();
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
    // Check shared Google ledger stop for BOTH OpenAI and Gemini!
    if (this.googleLedger) {
      this.googleLedger.syncFromDisk?.();
      if (this.googleLedger.stopped) {
        this.stopped = true;
        this.stopReason =
          this.googleLedger.stopReason ?? "google_ledger_previously_stopped";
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
      if (this.provider === "gemini_live") {
        const googleProjected = ceilUsdMicros(
          this.googleLedger.committedUsd + this.nextCallUpperBoundUsd,
        );
        if (googleProjected > this.googleLedger.capUsd) {
          this.stopped = true;
          this.stopReason = "budget_exhausted_before_call";
          this.#persistStopIfNeeded(this.stopReason);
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
    }
    const projected = ceilUsdMicros(
      this.committedUsd + this.nextCallUpperBoundUsd,
    );
    if (this.committedUsd >= this.capUsd || projected > this.capUsd) {
      this.stopped = true;
      this.stopReason = "budget_exhausted_before_call";
      this.#persistStopIfNeeded(this.stopReason);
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
    if (!active) return;
    if (active.hungUpReason) {
      // Allow escalating from the soft max-responses hangup to a hard stop reason.
      if (
        active.hungUpReason === "max_responses_per_call_reached" &&
        reason &&
        reason !== "max_responses_per_call_reached"
      ) {
        active.hungUpReason = reason;
        try {
          active.onForceHangup?.(reason);
        } catch {
          // Never let a hangup callback error mask the cost/timeout stop.
        }
      }
      return;
    }
    active.hungUpReason = reason;
    // Keep the call-duration watchdog alive on soft max-responses hangup until endCall().
    if (active.timer && reason !== "max_responses_per_call_reached") {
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
    if (this.persistentAdapter?.recordIncrementalSpend) {
      const releaseUsd = Math.min(active.diskReservedRemainingUsd, charged);
      active.diskReservedRemainingUsd = Math.max(
        0,
        ceilUsdMicros(active.diskReservedRemainingUsd - releaseUsd),
      );
      this.persistentAdapter.recordIncrementalSpend({
        provider: this.provider,
        callId: active.callId,
        deltaUsd: charged,
        reservationReleaseUsd: releaseUsd,
        remainingReservedAfterUsd: active.diskReservedRemainingUsd,
        effectiveCapUsd: this.capUsd,
        nextTurnHeadroomUsd: 0,
        isFinalResponse: true,
      });
      this.#syncFromDisk();
    } else if (this.provider === "gemini_live") {
      if (this.persistentAdapter?.recordVertexIncrementalSpend) {
        const releaseUsd = Math.min(active.diskReservedRemainingUsd, charged);
        active.diskReservedRemainingUsd = Math.max(
          0,
          ceilUsdMicros(active.diskReservedRemainingUsd - releaseUsd),
        );
        this.persistentAdapter.recordVertexIncrementalSpend({
          callId: active.callId,
          deltaUsd: charged,
          reservationReleaseUsd: releaseUsd,
        });
        this.googleLedger?.syncFromDisk?.();
      } else if (this.googleLedger) {
        this.googleLedger.recordVertexIncrementalSpend(active.callId, charged);
      }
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
        invalidUsageCount: 0,
        inFlightTurn: false,
        turnHasUsage: false,
        chargedUnmetered: false,
        blockedBeforeSend: false,
        startedResponses: new Set(),
        startedTranscriptions: new Set(),
        pendingTranscriptionCommits: 0,
        transcriptionReservedUsd: 0,
        transcriptionReservationQueue: [],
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

    // Atomic cross-process reservation under file lock when persistentAdapter is attached.
    if (this.persistentAdapter?.acquireCallReservation) {
      const reserve = this.persistentAdapter.acquireCallReservation({
        provider: this.provider,
        callId,
        reservedUsd: this.nextCallUpperBoundUsd,
        effectiveCapUsd: this.capUsd,
        maxCalls: this.maxCalls,
        secretVersion: this.secretVersion,
      });
      if (!reserve.ok) {
        this.#syncFromDisk();
        this.stopped = true;
        this.stopReason = reserve.reason;
        return { ok: false, reason: reserve.reason, check: reserve };
      }
      this.#syncFromDisk();
    } else if (this.provider === "gemini_live" && this.googleLedger) {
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
      diskReservedRemainingUsd: this.nextCallUpperBoundUsd,
      mainResponseReservedUsd: this.nextCallUpperBoundUsd,
      transcriptionReservedUsd: 0,
      usageEventCount: 0,
      transcriptionUsageCount: 0,
      transcriptionCostUsd: 0,
      transcriptionDurationSeconds: 0,
      tokens: emptyTokenTotals(),
      transcriptionTokens: emptyTokenTotals(),
      callCostUsd: 0,
      upperBoundAdjustmentUsd: 0,
      maxObservedEventCostUsd: 0,
      connections: new Map(),
      openResponses: new Set(),
      openTranscriptions: new Set(),
      recordedResponseIds: new Set(),
      recordedTranscriptionIds: new Set(),
      reconciledInvalidTranscriptionIds: new Set(),
      missingUsageResponses: 0,
      unmeteredConnections: 0,
      invalidUsageCount: 0,
      nonfatalDiagnosticCount: 0,
      nonfatalDiagnostics: [],
      hungUpReason: null,
      timer: null,
    };
    active.timer = setTimeout(() => {
      if (this.activeCall !== active) return;
      this.stopped = true;
      this.stopReason = "call_duration_exceeded";
      this.#persistStopIfNeeded("call_duration_exceeded");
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

  recordTurnActivity(callId, connectionId = "default") {
    const active = this.activeCall;
    if (!active || active.callId !== callId) return { ok: false };
    const conn = this.#getOrCreateConnection(active, connectionId);
    conn.inFlightTurn = true;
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

    // 1. Reconcile any started OpenAI responses on this connection ONCE.
    if (conn.startedResponses.size > 0) {
      const missingIds = [...conn.startedResponses];
      conn.startedResponses.clear();
      for (const id of missingIds) {
        active.openResponses.delete(id);
      }
      conn.inFlightTurn = false;
      conn.turnHasUsage = false;
      conn.missingUsageCount += missingIds.length;
      active.missingUsageResponses += missingIds.length;
      const charged = this.#chargeAdjustment(
        active,
        missingIds.length * UNMETERED_RESPONSE_UPPER_BOUND_USD[this.provider],
      );
      this.stopped = true;
      this.stopReason =
        this.stopReason ??
        (error
          ? "provider_connection_error_unmetered"
          : "unreconciled_in_flight_response");
      this.#persistStopIfNeeded(this.stopReason);
      this.#triggerHangup(this.stopReason);
      return {
        ok: false,
        hangup: true,
        reason: this.stopReason,
        charged_upper_bound_usd: charged,
      };
    }

    // 1b. Reconcile any started or committed OpenAI transcription child items ONCE.
    if (
      conn.startedTranscriptions.size > 0 ||
      conn.pendingTranscriptionCommits > 0
    ) {
      const missingTxIds = [...conn.startedTranscriptions];
      const missingCount =
        missingTxIds.length + conn.pendingTranscriptionCommits;
      conn.startedTranscriptions.clear();
      conn.pendingTranscriptionCommits = 0;
      for (const id of missingTxIds) {
        active.openTranscriptions.delete(`${conn.id}:${id}`);
      }
      this.#releaseAllConnectionTranscriptionReserves(active, conn);
      conn.missingUsageCount += missingCount;
      active.missingUsageResponses += missingCount;
      const charged = this.#chargeAdjustment(
        active,
        missingCount * UNMETERED_TRANSCRIPTION_UPPER_BOUND_USD,
      );
      this.stopped = true;
      this.stopReason =
        this.stopReason ??
        (error
          ? "provider_connection_error_unmetered"
          : "unreconciled_in_flight_transcription");
      this.#persistStopIfNeeded(this.stopReason);
      this.#triggerHangup(this.stopReason);
      return {
        ok: false,
        hangup: true,
        reason: this.stopReason,
        charged_upper_bound_usd: charged,
      };
    }

    // 2. Reconcile any in-flight Gemini turn that produced output without usage ONCE.
    if (conn.inFlightTurn && !conn.turnHasUsage) {
      conn.inFlightTurn = false;
      conn.turnHasUsage = false;
      return this.recordResponseMissingUsage(callId, {
        connectionId: conn.id,
        reason: error
          ? "provider_connection_error_unmetered"
          : "unreconciled_in_flight_turn",
      });
    }

    // 3. Reconcile an opened connection that closed with zero usage reports.
    if (
      conn.opened &&
      conn.usageCount === 0 &&
      conn.missingUsageCount === 0 &&
      conn.invalidUsageCount === 0 &&
      !conn.chargedUnmetered &&
      !conn.blockedBeforeSend
    ) {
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
      this.#persistStopIfNeeded(this.stopReason);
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
      this.#persistStopIfNeeded(this.stopReason);
      this.#triggerHangup(this.stopReason);
      return {
        ok: false,
        hangup: true,
        reason: this.stopReason,
      };
    }
    return { ok: true, hangup: false };
  }

  #releaseNextTranscriptionReserve(active, conn) {
    const released = conn.transcriptionReservationQueue.shift() ?? 0;
    if (released > 0) {
      conn.transcriptionReservedUsd = Math.max(
        0,
        ceilUsdMicros(conn.transcriptionReservedUsd - released),
      );
      active.transcriptionReservedUsd = Math.max(
        0,
        ceilUsdMicros(active.transcriptionReservedUsd - released),
      );
    }
    return released;
  }

  #releaseAllConnectionTranscriptionReserves(active, conn) {
    let total = 0;
    while (conn.transcriptionReservationQueue.length > 0) {
      total += conn.transcriptionReservationQueue.shift() ?? 0;
    }
    if (total > 0) {
      conn.transcriptionReservedUsd = Math.max(
        0,
        ceilUsdMicros(conn.transcriptionReservedUsd - total),
      );
      active.transcriptionReservedUsd = Math.max(
        0,
        ceilUsdMicros(active.transcriptionReservedUsd - total),
      );
    }
    return ceilUsdMicros(total);
  }

  reserveTranscription(
    callId,
    {
      connectionId = "default",
      transcriptionModel,
      audioBytes = 0,
      audioFormat = "audio/pcmu",
      estimatedCostUsd = null,
    } = {},
  ) {
    const active = this.activeCall;
    if (!active || active.callId !== callId) {
      return {
        ok: false,
        blocked: true,
        hangup: false,
        call_id: active?.callId ?? null,
        connection_id: connectionId,
        reason: "no_matching_active_call",
      };
    }
    const conn = this.#getOrCreateConnection(active, connectionId);
    if (conn.closed) {
      return {
        ok: false,
        blocked: true,
        hangup: false,
        call_id: active.callId,
        connection_id: conn.id,
        reason: "connection_already_closed",
      };
    }
    let computedReserveUsd;
    try {
      computedReserveUsd = estimateOpenAiTranscriptionReservationUsd({
        modelId: transcriptionModel,
        audioBytes,
        audioFormat,
        maxCallDurationMs: this.maxCallDurationMs,
      });
    } catch (err) {
      conn.blockedBeforeSend = true;
      const reason =
        err instanceof Error
          ? err.message
          : `pricing_unavailable_for_transcription_model:${String(transcriptionModel || "missing")}`;
      this.stopped = true;
      this.stopReason = this.stopReason ?? reason;
      this.#persistStopIfNeeded(this.stopReason);
      this.#triggerHangup(this.stopReason);
      return {
        ok: false,
        blocked: true,
        hangup: true,
        call_id: active.callId,
        connection_id: conn.id,
        reason: this.stopReason,
      };
    }
    const reserveUsd = Math.max(
      computedReserveUsd,
      isPositiveFiniteNumber(estimatedCostUsd)
        ? ceilUsdMicros(estimatedCostUsd)
        : 0,
    );
    this.#syncFromDisk();
    if (this.stopped || this.googleLedger?.stopped) {
      conn.blockedBeforeSend = true;
      const reason =
        this.stopReason ??
        this.googleLedger?.stopReason ??
        "budget_exhausted_before_transcription";
      this.stopped = true;
      this.stopReason = reason;
      this.#triggerHangup(reason);
      return {
        ok: false,
        blocked: true,
        hangup: true,
        call_id: active.callId,
        connection_id: conn.id,
        reason,
      };
    }
    if (this.persistentAdapter?.reserveAdditionalCallBudget) {
      const res = this.persistentAdapter.reserveAdditionalCallBudget({
        provider: this.provider,
        callId,
        additionalReservedUsd: reserveUsd,
        effectiveCapUsd: this.capUsd,
      });
      if (!res.ok) {
        this.#syncFromDisk();
        conn.blockedBeforeSend = true;
        this.stopped = true;
        this.stopReason =
          this.stopReason ??
          res.reason ??
          "budget_exhausted_before_transcription";
        this.#persistStopIfNeeded(this.stopReason);
        this.#triggerHangup(this.stopReason);
        return {
          ok: false,
          blocked: true,
          hangup: true,
          call_id: active.callId,
          connection_id: conn.id,
          reason: this.stopReason,
        };
      }
      this.#syncFromDisk();
    } else {
      const projectedTotal = ceilUsdMicros(this.committedUsd + reserveUsd);
      const projectedPerCall =
        this.perCallCapUsd !== null
          ? ceilUsdMicros(
              active.callCostUsd + active.transcriptionReservedUsd + reserveUsd,
            )
          : 0;
      if (
        projectedTotal > this.capUsd ||
        (this.perCallCapUsd !== null && projectedPerCall > this.perCallCapUsd)
      ) {
        conn.blockedBeforeSend = true;
        this.stopped = true;
        this.stopReason =
          this.stopReason ?? "budget_exhausted_before_transcription";
        this.#triggerHangup(this.stopReason);
        return {
          ok: false,
          blocked: true,
          hangup: true,
          call_id: active.callId,
          connection_id: conn.id,
          reason: this.stopReason,
        };
      }
    }
    active.reservedUsd = ceilUsdMicros(active.reservedUsd + reserveUsd);
    active.transcriptionReservedUsd = ceilUsdMicros(
      active.transcriptionReservedUsd + reserveUsd,
    );
    active.remainingReservedUsd = ceilUsdMicros(
      active.remainingReservedUsd + reserveUsd,
    );
    active.diskReservedRemainingUsd = ceilUsdMicros(
      active.diskReservedRemainingUsd + reserveUsd,
    );
    conn.transcriptionReservedUsd = ceilUsdMicros(
      conn.transcriptionReservedUsd + reserveUsd,
    );
    conn.transcriptionReservationQueue.push(reserveUsd);
    conn.pendingTranscriptionCommits += 1;
    return {
      ok: true,
      call_id: active.callId,
      connection_id: conn.id,
      reserved_usd: reserveUsd,
    };
  }

  recordTranscriptionStart(
    callId,
    { connectionId = "default", itemId = null, transcriptionModel = null } = {},
  ) {
    const active = this.activeCall;
    if (!active || active.callId !== callId) return { ok: false };
    const conn = this.#getOrCreateConnection(active, connectionId);
    if (conn.blockedBeforeSend) {
      conn.blockedBeforeSend = false;
      this.stopped = true;
      this.stopReason = this.stopReason ?? "transcription_sent_after_block";
      this.#persistStopIfNeeded(this.stopReason);
      this.#triggerHangup(this.stopReason);
    }
    if (conn.pendingTranscriptionCommits > 0) {
      conn.pendingTranscriptionCommits -= 1;
    }
    if (transcriptionModel !== null && transcriptionModel !== undefined) {
      try {
        resolveOpenAiTranscriptionPricing(transcriptionModel);
      } catch (err) {
        const reason =
          err instanceof Error
            ? err.message
            : `pricing_unavailable_for_transcription_model:${String(transcriptionModel)}`;
        this.stopped = true;
        this.stopReason = this.stopReason ?? reason;
        this.#persistStopIfNeeded(this.stopReason);
        this.#triggerHangup(this.stopReason);
        return { ok: false, hangup: true, reason: this.stopReason };
      }
    }
    const id =
      typeof itemId === "string" && itemId.length > 0
        ? itemId
        : `tx-anon-${conn.startedTranscriptions.size + active.transcriptionUsageCount + 1}`;
    conn.startedTranscriptions.add(id);
    active.openTranscriptions.add(`${conn.id}:${id}`);
    return { ok: true, itemId: id };
  }

  recordTranscriptionBlocked(
    callId,
    {
      connectionId = "default",
      reason = "transcription_blocked_before_send",
    } = {},
  ) {
    const active = this.activeCall;
    if (!active || active.callId !== callId) {
      return { ok: false, blocked: true, hangup: false, reason };
    }
    const conn = this.#getOrCreateConnection(active, connectionId);
    conn.blockedBeforeSend = true;
    this.stopped = true;
    this.stopReason = this.stopReason ?? reason;
    this.#persistStopIfNeeded(this.stopReason);
    this.#triggerHangup(this.stopReason);
    return { ok: false, blocked: true, hangup: true, reason: this.stopReason };
  }

  recordTranscriptionMissingUsage(
    callId,
    {
      connectionId = "default",
      itemId = null,
      reason = "partial_missing_transcription_usage",
    } = {},
  ) {
    const active = this.activeCall;
    if (!active || active.callId !== callId) {
      return { ok: false, hangup: false, reason: "no_matching_active_call" };
    }
    const conn = this.#getOrCreateConnection(active, connectionId);
    if (itemId && conn.startedTranscriptions.has(itemId)) {
      conn.startedTranscriptions.delete(itemId);
      active.openTranscriptions.delete(`${conn.id}:${itemId}`);
    } else if (conn.pendingTranscriptionCommits > 0) {
      conn.pendingTranscriptionCommits -= 1;
    }
    this.#releaseNextTranscriptionReserve(active, conn);
    conn.missingUsageCount += 1;
    active.missingUsageResponses += 1;
    const charged = this.#chargeAdjustment(
      active,
      UNMETERED_TRANSCRIPTION_UPPER_BOUND_USD,
    );
    this.stopped = true;
    this.stopReason = this.stopReason ?? reason;
    this.#persistStopIfNeeded(this.stopReason);
    this.#triggerHangup(reason);
    return {
      ok: false,
      hangup: true,
      reason,
      charged_upper_bound_usd: charged,
      spent_usd: this.spentUsd,
    };
  }

  recordTranscriptionUsageEvent(
    callId,
    rawUsage,
    {
      connectionId = "default",
      itemId = null,
      transcriptionId = null,
      transcriptionModel = null,
    } = {},
  ) {
    const active = this.activeCall;
    if (!active || active.callId !== callId) {
      return {
        ok: false,
        hangup: false,
        reason: "no_matching_active_call",
      };
    }
    const conn = this.#getOrCreateConnection(active, connectionId);
    const dedupeToken = transcriptionId ?? itemId;
    const dedupeKey = dedupeToken ? `${conn.id}:${dedupeToken}` : null;
    if (dedupeKey && active.recordedTranscriptionIds.has(dedupeKey)) {
      return {
        ok: true,
        duplicate: true,
        hangup: false,
        reason: null,
        event_cost_usd: 0,
        call_cost_usd: active.callCostUsd,
        spent_usd: this.spentUsd,
        cap_usd: this.capUsd,
      };
    }
    if (dedupeKey && active.reconciledInvalidTranscriptionIds.has(dedupeKey)) {
      return {
        ok: false,
        duplicate: true,
        hangup: true,
        reason: this.stopReason ?? "invalid_usage_report",
        charged_upper_bound_usd: 0,
      };
    }
    if (itemId && conn.startedTranscriptions.has(itemId)) {
      conn.startedTranscriptions.delete(itemId);
      active.openTranscriptions.delete(`${conn.id}:${itemId}`);
    } else if (conn.pendingTranscriptionCommits > 0) {
      conn.pendingTranscriptionCommits -= 1;
    }
    const prevReservedUsd = this.persistentAdapter
      ? active.diskReservedRemainingUsd
      : active.remainingReservedUsd;
    this.#releaseNextTranscriptionReserve(active, conn);

    let eventCostUsd;
    let normalized;
    try {
      resolveOpenAiTranscriptionPricing(transcriptionModel);
      normalized = parseOpenAiTranscriptionUsagePayload(rawUsage);
      if (!normalized) {
        throw new Error("invalid_usage_report");
      }
      eventCostUsd = computeOpenAiTranscriptionCostUsd(
        transcriptionModel,
        normalized,
      );
    } catch (err) {
      const reason =
        err instanceof Error && err.message
          ? err.message
          : "invalid_usage_report";
      if (dedupeKey) {
        active.reconciledInvalidTranscriptionIds.add(dedupeKey);
      }
      conn.invalidUsageCount += 1;
      active.invalidUsageCount += 1;
      const charged = this.#chargeAdjustment(
        active,
        UNMETERED_TRANSCRIPTION_UPPER_BOUND_USD,
      );
      this.stopped = true;
      this.stopReason = this.stopReason ?? reason;
      this.#persistStopIfNeeded(this.stopReason);
      this.#triggerHangup(this.stopReason);
      return {
        ok: false,
        hangup: true,
        reason: this.stopReason,
        charged_upper_bound_usd: charged,
      };
    }

    if (dedupeKey) {
      active.recordedTranscriptionIds.add(dedupeKey);
    }
    conn.usageCount += 1;
    // NOTE: intentionally do NOT increment active.usageEventCount so a
    // transcription child connection is NEVER counted as an extra dialogue response.
    active.transcriptionUsageCount += 1;
    addTokenTotals(active.tokens, normalized);
    addTokenTotals(this.totals, normalized);
    addTokenTotals(active.transcriptionTokens, normalized);
    addTokenTotals(this.transcriptionTotals, normalized);
    if (normalized.duration_seconds > 0) {
      active.transcriptionDurationSeconds += normalized.duration_seconds;
      this.transcriptionDurationSeconds += normalized.duration_seconds;
    }
    active.transcriptionCostUsd = ceilUsdMicros(
      active.transcriptionCostUsd + eventCostUsd,
    );
    this.transcriptionCostUsd = ceilUsdMicros(
      this.transcriptionCostUsd + eventCostUsd,
    );
    active.callCostUsd = ceilUsdMicros(active.callCostUsd + eventCostUsd);
    this.spentUsd = ceilUsdMicros(this.spentUsd + eventCostUsd);

    const nextTotalReserveUsd = ceilUsdMicros(
      active.mainResponseReservedUsd + active.transcriptionReservedUsd,
    );
    const isFinalResponse = nextTotalReserveUsd === 0;
    let lockedIncRes = null;
    if (this.persistentAdapter?.recordIncrementalSpend) {
      lockedIncRes = this.persistentAdapter.recordIncrementalSpend({
        provider: this.provider,
        callId,
        deltaUsd: eventCostUsd,
        previousReservedUsd: prevReservedUsd,
        nextResponseReserveUsd: nextTotalReserveUsd,
        effectiveCapUsd: this.capUsd,
        nextTurnHeadroomUsd: nextTotalReserveUsd,
        isFinalResponse,
      });
      const updatedReserved =
        typeof lockedIncRes.newReservedUsd === "number"
          ? lockedIncRes.newReservedUsd
          : 0;
      active.diskReservedRemainingUsd = updatedReserved;
      active.remainingReservedUsd = updatedReserved;
      this.#syncFromDisk();
    } else {
      const projected = ceilUsdMicros(
        this.spentUsd + this.unsettledReservedUsd + nextTotalReserveUsd,
      );
      if (
        ceilUsdMicros(this.spentUsd + this.unsettledReservedUsd) <
          this.capUsd &&
        (isFinalResponse || projected <= this.capUsd)
      ) {
        active.remainingReservedUsd = nextTotalReserveUsd;
      } else {
        active.remainingReservedUsd = 0;
      }
    }

    if (lockedIncRes?.stopped) {
      const reason =
        lockedIncRes.stopReason ??
        this.stopReason ??
        "budget_cap_exceeded_mid_call";
      this.stopped = true;
      this.stopReason = reason;
      this.#persistStopIfNeeded(reason);
      this.#triggerHangup(reason);
      return {
        ok: false,
        hangup: true,
        reason,
        event_cost_usd: eventCostUsd,
        transcription_model: transcriptionModel,
        call_cost_usd: active.callCostUsd,
        spent_usd: this.spentUsd,
        cap_usd: this.capUsd,
      };
    }

    const otherReservedUsd = lockedIncRes
      ? lockedIncRes.otherReservedUsd
      : Math.max(
          0,
          this.persistentAdapter
            ? ceilUsdMicros(
                this.unsettledReservedUsd - active.diskReservedRemainingUsd,
              )
            : this.unsettledReservedUsd,
        );
    const effectiveSpent = ceilUsdMicros(this.spentUsd + otherReservedUsd);
    const exceededTotal = effectiveSpent >= this.capUsd;
    const exceededPerCall =
      this.perCallCapUsd !== null && active.callCostUsd >= this.perCallCapUsd;
    if (exceededTotal || exceededPerCall) {
      const reason = exceededTotal
        ? "budget_cap_exceeded_mid_call"
        : "per_call_budget_cap_exceeded";
      this.stopped = true;
      this.stopReason = reason;
      this.#persistStopIfNeeded(reason);
      this.#triggerHangup(reason);
      return {
        ok: false,
        hangup: true,
        reason,
        event_cost_usd: eventCostUsd,
        transcription_model: transcriptionModel,
        call_cost_usd: active.callCostUsd,
        spent_usd: this.spentUsd,
        cap_usd: this.capUsd,
      };
    }

    if (
      active.mainResponseReservedUsd > 0 &&
      active.usageEventCount < this.maxResponsesPerCall &&
      ceilUsdMicros(effectiveSpent + nextTotalReserveUsd) > this.capUsd
    ) {
      this.stopped = true;
      this.stopReason = "budget_headroom_exhausted_mid_call";
      this.#persistStopIfNeeded(this.stopReason);
      this.#triggerHangup(this.stopReason);
      return {
        ok: false,
        hangup: true,
        reason: this.stopReason,
        event_cost_usd: eventCostUsd,
        transcription_model: transcriptionModel,
        call_cost_usd: active.callCostUsd,
        spent_usd: this.spentUsd,
        cap_usd: this.capUsd,
      };
    }

    return {
      ok: true,
      hangup: false,
      reason: null,
      event_cost_usd: eventCostUsd,
      transcription_model: transcriptionModel,
      call_cost_usd: active.callCostUsd,
      spent_usd: this.spentUsd,
      cap_usd: this.capUsd,
    };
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
    const conn = this.#getOrCreateConnection(active, connectionId);
    if (responseId) {
      active.openResponses.delete(responseId);
      conn.startedResponses.delete(responseId);
    }
    conn.inFlightTurn = false;
    conn.turnHasUsage = false;
    conn.missingUsageCount += 1;
    active.missingUsageResponses += 1;
    const charged = this.#chargeAdjustment(
      active,
      UNMETERED_RESPONSE_UPPER_BOUND_USD[this.provider],
    );
    this.stopped = true;
    this.stopReason = this.stopReason ?? reason;
    this.#persistStopIfNeeded(this.stopReason);
    this.#triggerHangup(reason);
    return {
      ok: false,
      hangup: true,
      reason,
      charged_upper_bound_usd: charged,
      spent_usd: this.spentUsd,
    };
  }

  recordNonFatalProviderDiagnostic(
    callId,
    { connectionId = "default", obs = null } = {},
  ) {
    const active = this.activeCall;
    if (!active || active.callId !== callId) {
      return {
        ok: false,
        ignored: true,
        nonfatal: true,
        hangup: false,
        reason: "no_matching_active_call",
      };
    }
    active.nonfatalDiagnosticCount += 1;
    if (active.nonfatalDiagnostics.length < 32) {
      active.nonfatalDiagnostics.push({
        kind: "provider_error",
        error_source: "top_level_error",
        error_code: OPENAI_NONFATAL_CANCEL_RACE_ERROR_CODE,
        error_type: sanitizeDiagnosticIdentifier(obs?.error_type),
        connection_id: sanitizeDiagnosticIdentifier(connectionId) ?? "default",
      });
    }
    if (this.stopped) {
      return {
        ok: false,
        ignored: true,
        nonfatal: true,
        hangup: false,
        reason: this.stopReason,
        diagnostic_code: OPENAI_NONFATAL_CANCEL_RACE_ERROR_CODE,
        nonfatal_diagnostic_count: active.nonfatalDiagnosticCount,
      };
    }
    return {
      ok: true,
      ignored: false,
      nonfatal: true,
      hangup: false,
      reason: null,
      diagnostic_code: OPENAI_NONFATAL_CANCEL_RACE_ERROR_CODE,
      nonfatal_diagnostic_count: active.nonfatalDiagnosticCount,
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
      case "provider_transcription_reserve":
        return this.reserveTranscription(callId, {
          connectionId: connId,
          transcriptionModel: obs.transcription_model,
          audioBytes: obs.estimated_audio_bytes,
          audioFormat: obs.audio_format,
          estimatedCostUsd: obs.estimated_cost_usd,
        });
      case "provider_transcription_start":
        return this.recordTranscriptionStart(callId, {
          connectionId: connId,
          itemId: obs.item_id_sha256 ?? null,
          transcriptionModel: obs.transcription_model ?? null,
        });
      case "provider_transcription_usage":
        return this.recordTranscriptionUsageEvent(callId, obs.usage, {
          connectionId: connId,
          itemId: obs.item_id_sha256 ?? null,
          transcriptionId: obs.transcription_id ?? obs.item_id_sha256 ?? null,
          transcriptionModel: obs.transcription_model ?? null,
        });
      case "provider_transcription_usage_missing":
        return this.recordTranscriptionMissingUsage(callId, {
          connectionId: connId,
          itemId: obs.item_id_sha256 ?? null,
          reason: "partial_missing_transcription_usage",
        });
      case "provider_transcription_failed": {
        const txCode =
          (typeof obs.error_code === "string" && obs.error_code.trim()) ||
          (typeof obs.error_type === "string" && obs.error_type.trim()) ||
          null;
        return this.recordTranscriptionMissingUsage(callId, {
          connectionId: connId,
          itemId: obs.item_id_sha256 ?? null,
          reason: txCode
            ? `provider_transcription_failed:${txCode}`
            : "provider_transcription_failed",
        });
      }
      case "provider_transcription_blocked":
        return this.recordTranscriptionBlocked(callId, {
          connectionId: connId,
          reason:
            typeof obs.reason === "string" && obs.reason.trim()
              ? obs.reason.trim()
              : "transcription_blocked_before_send",
        });
      case "provider_turn_activity":
        return this.recordTurnActivity(callId, connId);
      case "provider_usage": {
        const failureReason = isFailedResponseObservation(obs)
          ? resolveProviderErrorReason(obs, "response_failed")
          : null;
        const usageRes = this.recordUsageEvent(callId, obs.usage, {
          connectionId: connId,
          responseId: obs.response_id_sha256 ?? null,
          failureReason,
        });
        if (failureReason && !this.stopped) {
          this.stopped = true;
          this.stopReason = this.stopReason ?? failureReason;
          this.#persistStopIfNeeded(this.stopReason);
          this.#triggerHangup(this.stopReason);
          return {
            ...usageRes,
            ok: false,
            hangup: true,
            reason: this.stopReason,
          };
        }
        return usageRes;
      }
      case "provider_usage_missing": {
        const failureReason = isFailedResponseObservation(obs)
          ? resolveProviderErrorReason(obs, "response_failed")
          : null;
        const missingRes = this.recordResponseMissingUsage(callId, {
          connectionId: connId,
          responseId: obs.response_id_sha256 ?? null,
          reason: failureReason ?? "partial_missing_usage_report",
        });
        if (failureReason && !this.stopped) {
          this.stopped = true;
          this.stopReason = this.stopReason ?? failureReason;
          this.#persistStopIfNeeded(this.stopReason);
          this.#triggerHangup(this.stopReason);
          return {
            ...missingRes,
            ok: false,
            hangup: true,
            reason: this.stopReason,
          };
        }
        return missingRes;
      }
      case "provider_turn_complete": {
        const active = this.activeCall;
        if (!active || active.callId !== callId) {
          return { ok: false, ignored: true };
        }
        const conn = this.#getOrCreateConnection(active, connId);
        const accounted = obs.has_usage === true || conn.turnHasUsage === true;
        conn.turnHasUsage = false;
        conn.inFlightTurn = false;
        if (!accounted) {
          return this.recordResponseMissingUsage(callId, {
            connectionId: connId,
            reason: "partial_missing_usage_report",
          });
        }
        return { ok: true, ignored: false };
      }
      case "google_budget_stop": {
        const reason =
          typeof obs.reason === "string" && obs.reason
            ? obs.reason
            : "google_budget_cap_exceeded";
        this.stopped = true;
        this.stopReason = this.stopReason ?? reason;
        this.#persistStopIfNeeded(this.stopReason);
        this.#triggerHangup(this.stopReason);
        return { ok: false, hangup: true, reason: this.stopReason };
      }
      case "provider_error": {
        if (
          this.provider === "openai_realtime" &&
          isNonFatalOpenAiCancelRaceObservation(obs)
        ) {
          return this.recordNonFatalProviderDiagnostic(callId, {
            connectionId: connId,
            obs,
          });
        }
        const reason = resolveProviderErrorReason(obs, "unknown");
        this.stopped = true;
        this.stopReason = this.stopReason ?? reason;
        this.#persistStopIfNeeded(this.stopReason);
        this.#triggerHangup(this.stopReason);
        return { ok: false, hangup: true, reason: this.stopReason };
      }
      default:
        return { ok: true, ignored: true };
    }
  }

  recordUsageEvent(
    callId,
    rawUsage,
    { connectionId = "default", responseId = null, failureReason = null } = {},
  ) {
    const active = this.activeCall;
    if (!active || active.callId !== callId) {
      return {
        ok: false,
        hangup: false,
        reason: "no_matching_active_call",
      };
    }
    const conn = this.#getOrCreateConnection(active, connectionId);
    const responseDedupeKey = responseId ? `${conn.id}:${responseId}` : null;
    if (
      responseDedupeKey &&
      active.recordedResponseIds.has(responseDedupeKey)
    ) {
      if (failureReason) {
        this.stopped = true;
        this.stopReason = this.stopReason ?? failureReason;
        this.#persistStopIfNeeded(this.stopReason);
        this.#triggerHangup(this.stopReason);
        return {
          ok: false,
          duplicate: true,
          hangup: true,
          reason: this.stopReason,
          event_cost_usd: 0,
          call_cost_usd: active.callCostUsd,
          spent_usd: this.spentUsd,
          cap_usd: this.capUsd,
        };
      }
      return {
        ok: true,
        duplicate: true,
        hangup: false,
        reason: null,
        event_cost_usd: 0,
        call_cost_usd: active.callCostUsd,
        spent_usd: this.spentUsd,
        cap_usd: this.capUsd,
      };
    }
    if (responseId) {
      active.openResponses.delete(responseId);
      conn.startedResponses.delete(responseId);
    }
    const normalized = normalizeProviderUsage(this.provider, rawUsage);
    if (!normalized) {
      conn.invalidUsageCount += 1;
      conn.inFlightTurn = false;
      conn.turnHasUsage = false;
      active.invalidUsageCount += 1;
      const charged = this.#chargeAdjustment(
        active,
        UNMETERED_RESPONSE_UPPER_BOUND_USD[this.provider],
      );
      this.stopped = true;
      this.stopReason = "invalid_usage_report";
      this.#persistStopIfNeeded("invalid_usage_report");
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
    if (responseDedupeKey) {
      active.recordedResponseIds.add(responseDedupeKey);
    }
    conn.usageCount += 1;
    conn.turnHasUsage = true;
    conn.inFlightTurn = false;

    active.usageEventCount += 1;
    addTokenTotals(active.tokens, normalized);
    addTokenTotals(this.totals, normalized);
    active.callCostUsd = ceilUsdMicros(active.callCostUsd + eventCostUsd);
    active.maxObservedEventCostUsd = Math.max(
      active.maxObservedEventCostUsd,
      eventCostUsd,
    );
    this.spentUsd = ceilUsdMicros(this.spentUsd + eventCostUsd);
    const effectiveHeadroomForTurn =
      active.usageEventCount >= 2
        ? Math.max(
            this.perResponseReserveUsd,
            ceilUsdMicros(active.maxObservedEventCostUsd * 1.25),
          )
        : this.perResponseReserveUsd;
    const isFinalMainResponse =
      Boolean(failureReason) ||
      active.usageEventCount >= this.maxResponsesPerCall;
    const prevReservedUsd = this.persistentAdapter
      ? active.diskReservedRemainingUsd
      : active.remainingReservedUsd;
    const nextMainReserveUsd = isFinalMainResponse
      ? 0
      : effectiveHeadroomForTurn;
    active.mainResponseReservedUsd = nextMainReserveUsd;
    const nextReserveUsd = ceilUsdMicros(
      nextMainReserveUsd + active.transcriptionReservedUsd,
    );
    const isFinalResponse =
      isFinalMainResponse && active.transcriptionReservedUsd === 0;

    let lockedIncRes = null;
    if (this.persistentAdapter?.recordIncrementalSpend) {
      lockedIncRes = this.persistentAdapter.recordIncrementalSpend({
        provider: this.provider,
        callId,
        deltaUsd: eventCostUsd,
        previousReservedUsd: prevReservedUsd,
        nextResponseReserveUsd: nextReserveUsd,
        effectiveCapUsd: this.capUsd,
        nextTurnHeadroomUsd: effectiveHeadroomForTurn,
        isFinalResponse,
      });
      const updatedReserved =
        typeof lockedIncRes.newReservedUsd === "number"
          ? lockedIncRes.newReservedUsd
          : 0;
      active.diskReservedRemainingUsd = updatedReserved;
      active.remainingReservedUsd = updatedReserved;
      this.#syncFromDisk();
    } else if (this.provider === "gemini_live") {
      if (this.persistentAdapter?.recordVertexIncrementalSpend) {
        const releaseUsd = Math.min(
          active.diskReservedRemainingUsd,
          eventCostUsd,
        );
        active.diskReservedRemainingUsd = Math.max(
          0,
          ceilUsdMicros(active.diskReservedRemainingUsd - releaseUsd),
        );
        active.remainingReservedUsd = active.diskReservedRemainingUsd;
        this.persistentAdapter.recordVertexIncrementalSpend({
          callId,
          deltaUsd: eventCostUsd,
          reservationReleaseUsd: releaseUsd,
        });
        this.googleLedger?.syncFromDisk?.();
      } else if (this.googleLedger) {
        lockedIncRes = this.googleLedger.replenishVertexCall(callId, {
          deltaUsd: eventCostUsd,
          nextReserveUsd,
          isFinalResponse,
        });
        active.remainingReservedUsd = lockedIncRes.newReservedUsd;
      }
    } else {
      // In-memory OpenAI per-response reservation replenishment.
      const projectedOpenAi = ceilUsdMicros(
        this.spentUsd + this.unsettledReservedUsd + nextReserveUsd,
      );
      if (
        ceilUsdMicros(this.spentUsd + this.unsettledReservedUsd) <
          this.capUsd &&
        (isFinalResponse || projectedOpenAi <= this.capUsd)
      ) {
        active.remainingReservedUsd = nextReserveUsd;
      } else {
        active.remainingReservedUsd = 0;
      }
    }

    if (lockedIncRes?.stopped) {
      const reason =
        lockedIncRes.stopReason ??
        this.stopReason ??
        "budget_cap_exceeded_mid_call";
      this.stopped = true;
      this.stopReason = reason;
      this.#persistStopIfNeeded(reason);
      this.#triggerHangup(reason);
      return {
        ok: false,
        hangup: true,
        reason,
        event_cost_usd: eventCostUsd,
        call_cost_usd: active.callCostUsd,
        spent_usd: this.spentUsd,
        committed_with_others_usd: lockedIncRes.effectiveCommittedWithOthers,
        other_reserved_usd: lockedIncRes.otherReservedUsd,
        headroom_usd: effectiveHeadroomForTurn,
        cap_usd: this.capUsd,
      };
    }

    // Check shared Google ledger stop for BOTH providers!
    if (this.googleLedger) {
      this.googleLedger.syncFromDisk?.();
      if (this.googleLedger.stopped) {
        this.stopped = true;
        this.stopReason =
          this.stopReason ??
          this.googleLedger.stopReason ??
          "google_ledger_previously_stopped";
        this.#persistStopIfNeeded(this.stopReason);
        this.#triggerHangup(this.stopReason);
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
    }

    if (active.usageEventCount > this.maxResponsesPerCall) {
      this.stopped = true;
      this.stopReason = "max_responses_per_call_exceeded";
      this.#persistStopIfNeeded(this.stopReason);
      this.#triggerHangup(this.stopReason);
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

    const otherReservedUsd = lockedIncRes
      ? lockedIncRes.otherReservedUsd
      : Math.max(
          0,
          this.persistentAdapter
            ? ceilUsdMicros(
                this.unsettledReservedUsd - active.diskReservedRemainingUsd,
              )
            : this.unsettledReservedUsd,
        );
    const effectiveSpent = ceilUsdMicros(
      (this.provider === "gemini_live" && this.googleLedger
        ? Math.max(this.spentUsd, this.googleLedger.spentUsd)
        : this.spentUsd) + otherReservedUsd,
    );
    const effectiveHeadroom = effectiveHeadroomForTurn;

    const exceededTotal = effectiveSpent >= this.capUsd;
    const exceededPerCall =
      this.perCallCapUsd !== null && active.callCostUsd >= this.perCallCapUsd;
    if (exceededTotal || exceededPerCall) {
      const reason = exceededTotal
        ? "budget_cap_exceeded_mid_call"
        : "per_call_budget_cap_exceeded";
      this.stopped = true;
      this.stopReason = reason;
      this.#persistStopIfNeeded(reason);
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

    if (failureReason) {
      this.stopped = true;
      this.stopReason = this.stopReason ?? failureReason;
      this.#persistStopIfNeeded(this.stopReason);
      this.#triggerHangup(this.stopReason);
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

    // Reached exact response cap for this call: hang up NOW before an (N+1)th
    // response can be emitted. Does not stop subsequent calls if budget allows.
    if (active.usageEventCount === this.maxResponsesPerCall) {
      this.#triggerHangup("max_responses_per_call_reached");
      return {
        ok: true,
        hangup: true,
        reason: "max_responses_per_call_reached",
        event_cost_usd: eventCostUsd,
        call_cost_usd: active.callCostUsd,
        spent_usd: this.spentUsd,
        cap_usd: this.capUsd,
      };
    }

    const exceededHeadroom =
      effectiveHeadroom > 0 &&
      ceilUsdMicros(effectiveSpent + effectiveHeadroom) > this.capUsd;
    const exceededPerCallHeadroom =
      this.perCallCapUsd !== null &&
      effectiveHeadroom > 0 &&
      ceilUsdMicros(active.callCostUsd + effectiveHeadroom) >
        this.perCallCapUsd;

    if (exceededHeadroom || exceededPerCallHeadroom) {
      const reason = exceededHeadroom
        ? "budget_headroom_exhausted_mid_call"
        : "per_call_headroom_exhausted_mid_call";
      this.stopped = true;
      this.stopReason = reason;
      this.#persistStopIfNeeded(reason);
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
      this.#persistStopIfNeeded(res.reason);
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
      this.#persistStopIfNeeded(res.stop_reason);
      this.#triggerHangup(res.stop_reason);
    }
    return res;
  }

  recordGoogleTtsUsage({ chars, label = null }) {
    const reserve = this.reserveGoogleTts({ chars, label });
    if (!reserve.ok) return reserve;
    return this.commitGoogleTts(reserve.reservationId, { actualChars: chars });
  }

  reserveGoogleMaps({
    requestCount = 1,
    sku = "default",
    items = null,
    label = null,
  } = {}) {
    const ledger = this.#ensureGoogleLedger();
    const res = ledger.reserveMaps({
      requestCount,
      sku,
      items,
      sourceProvider: this.provider,
      label,
    });
    if (!res.ok) {
      this.stopped = true;
      this.stopReason = res.reason;
      this.#persistStopIfNeeded(res.reason);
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
      this.#persistStopIfNeeded(res.stop_reason);
      this.#triggerHangup(res.stop_reason);
    }
    return res;
  }

  recordGoogleMapsUsage({
    requestCount = 1,
    sku = "default",
    items = null,
    label = null,
  } = {}) {
    const reserve = this.reserveGoogleMaps({
      requestCount,
      sku,
      items,
      label,
    });
    if (!reserve.ok) return reserve;
    return this.commitGoogleMaps(reserve.reservationId, {
      actualRequestCount: items ? undefined : requestCount,
      sku: items ? undefined : sku,
      actualItems: items ?? undefined,
    });
  }

  #settlePersistence(active, { chargedUsd, usageStatus }) {
    if (this.persistentAdapter?.settleCall) {
      this.persistentAdapter.settleCall({
        provider: this.provider,
        callId: active.callId,
        reservedUsd: active.reservedUsd,
        remainingReservedOnDisk: active.diskReservedRemainingUsd,
        chargedUsd,
        deltaSpendNotYetPersisted: 0,
        usageStatus,
        stopped: this.stopped,
        stopReason: this.stopReason,
        secretVersion: this.secretVersion,
      });
      this.#syncFromDisk();
    } else if (this.provider === "gemini_live" && this.googleLedger) {
      this.googleLedger.settleVertexCall(active.callId, {
        additionalChargedUsd: 0,
      });
    }
    this.onLedgerMutation?.({
      event: "end_call",
      provider: this.provider,
      callId: active.callId,
      reservedUsd: active.reservedUsd,
      chargedUsd,
      usageStatus,
      stopped: this.stopped,
      stopReason: this.stopReason,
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

    // Sync shared Google ledger stop state for BOTH providers before finalizing.
    if (this.googleLedger) {
      this.googleLedger.syncFromDisk?.();
      if (this.googleLedger.stopped) {
        this.stopped = true;
        this.stopReason =
          this.stopReason ??
          this.googleLedger.stopReason ??
          "google_ledger_previously_stopped";
      }
    }

    // Reconcile any in-flight Gemini turns that never closed or reported usage.
    for (const conn of active.connections.values()) {
      if (conn.inFlightTurn && !conn.turnHasUsage) {
        conn.inFlightTurn = false;
        conn.missingUsageCount += 1;
        active.missingUsageResponses += 1;
        this.#chargeAdjustment(
          active,
          UNMETERED_RESPONSE_UPPER_BOUND_USD[this.provider],
        );
        if (!this.stopped) {
          this.stopped = true;
          this.stopReason = "unreconciled_in_flight_turn";
        }
      }
    }

    // Reconcile any unclosed connections that still have pending/started transcriptions.
    for (const conn of active.connections.values()) {
      if (
        conn.startedTranscriptions.size > 0 ||
        conn.pendingTranscriptionCommits > 0
      ) {
        const missingTxIds = [...conn.startedTranscriptions];
        const missingCount =
          missingTxIds.length + conn.pendingTranscriptionCommits;
        conn.startedTranscriptions.clear();
        conn.pendingTranscriptionCommits = 0;
        for (const id of missingTxIds) {
          active.openTranscriptions.delete(`${conn.id}:${id}`);
        }
        this.#releaseAllConnectionTranscriptionReserves(active, conn);
        conn.missingUsageCount += missingCount;
        active.missingUsageResponses += missingCount;
        this.#chargeAdjustment(
          active,
          missingCount * UNMETERED_TRANSCRIPTION_UPPER_BOUND_USD,
        );
        if (!this.stopped) {
          this.stopped = true;
          this.stopReason = "unreconciled_in_flight_transcription";
        }
      }
    }

    // Reconcile any unclosed connections that never reported valid usage.
    for (const conn of active.connections.values()) {
      if (
        conn.opened &&
        conn.usageCount === 0 &&
        conn.missingUsageCount === 0 &&
        conn.invalidUsageCount === 0 &&
        !conn.chargedUnmetered &&
        !conn.blockedBeforeSend
      ) {
        conn.chargedUnmetered = true;
        active.unmeteredConnections += 1;
        this.#chargeAdjustment(
          active,
          UNMETERED_CONNECTION_UPPER_BOUND_USD[this.provider],
        );
        if (!this.stopped) {
          this.stopped = true;
          this.stopReason = "unmetered_provider_connection";
        }
      }
    }

    // Reconcile any in-flight OpenAI responses that never reported usage before hangup.
    if (connectedToProvider && active.openResponses.size > 0) {
      const missingCount = active.openResponses.size;
      active.missingUsageResponses += missingCount;
      active.openResponses.clear();
      this.#chargeAdjustment(
        active,
        missingCount * UNMETERED_RESPONSE_UPPER_BOUND_USD[this.provider],
      );
      if (!this.stopped) {
        this.stopped = true;
        this.stopReason = "unreconciled_in_flight_response";
      }
    }

    const completelyMissing =
      connectedToProvider &&
      ((active.usageEventCount === 0 && active.transcriptionUsageCount === 0) ||
        (active.tokens.total_tokens === 0 &&
          active.transcriptionDurationSeconds === 0));

    if (completelyMissing) {
      this.missingUsageCalls += 1;
      const chargeGap = Math.max(0, active.reservedUsd - active.callCostUsd);
      if (chargeGap > 0) {
        this.#chargeAdjustment(active, chargeGap);
      }
      if (!this.stopped) {
        this.stopped = true;
        this.stopReason = "missing_usage_report";
      }
      const callSummary = {
        call_id: active.callId,
        connected_to_provider: true,
        duration_seconds: durationSeconds,
        usage_event_count: active.usageEventCount,
        transcription_usage_count: active.transcriptionUsageCount,
        transcription_cost_usd: active.transcriptionCostUsd,
        usage_status: "missing",
        missing_usage_responses: active.missingUsageResponses,
        unmetered_connections: active.unmeteredConnections,
        nonfatal_diagnostic_count: active.nonfatalDiagnosticCount,
        nonfatal_diagnostics: active.nonfatalDiagnostics.map((d) => ({ ...d })),
        tokens: active.tokens,
        cost_usd: null,
        upper_bound_charged_usd: active.callCostUsd,
        hung_up_reason: active.hungUpReason ?? "missing_usage_report",
      };
      this.calls.push(callSummary);
      this.#settlePersistence(active, {
        chargedUsd: active.callCostUsd,
        usageStatus: "missing",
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
            this.#chargeAdjustment(active, delta);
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
      const usageStatus = partialMissing
        ? "partial_missing"
        : "interrupted_unreconciled";
      const callSummary = {
        call_id: active.callId,
        connected_to_provider: true,
        duration_seconds: durationSeconds,
        usage_event_count: active.usageEventCount,
        transcription_usage_count: active.transcriptionUsageCount,
        transcription_cost_usd: active.transcriptionCostUsd,
        usage_status: usageStatus,
        missing_usage_responses: active.missingUsageResponses,
        unmetered_connections: active.unmeteredConnections,
        nonfatal_diagnostic_count: active.nonfatalDiagnosticCount,
        nonfatal_diagnostics: active.nonfatalDiagnostics.map((d) => ({ ...d })),
        tokens: active.tokens,
        cost_usd: active.callCostUsd,
        upper_bound_charged_usd: active.upperBoundAdjustmentUsd,
        hung_up_reason:
          active.hungUpReason ?? interruptionReason ?? this.stopReason,
      };
      this.calls.push(callSummary);
      this.#settlePersistence(active, {
        chargedUsd: active.callCostUsd,
        usageStatus,
      });
      return {
        ok: false,
        reason: this.stopReason,
        callSummary,
      };
    }

    const chargedUsd = connectedToProvider ? active.callCostUsd : 0;
    const usageStatus = connectedToProvider
      ? "reported"
      : "not_applicable_no_provider_connection";
    const callSummary = {
      call_id: active.callId,
      connected_to_provider: Boolean(connectedToProvider),
      duration_seconds: durationSeconds,
      usage_event_count: active.usageEventCount,
      transcription_usage_count: active.transcriptionUsageCount,
      transcription_cost_usd: active.transcriptionCostUsd,
      usage_status: usageStatus,
      missing_usage_responses: 0,
      unmetered_connections: 0,
      nonfatal_diagnostic_count: active.nonfatalDiagnosticCount,
      nonfatal_diagnostics: active.nonfatalDiagnostics.map((d) => ({ ...d })),
      tokens: active.tokens,
      cost_usd: chargedUsd,
      upper_bound_charged_usd: 0,
      hung_up_reason: active.hungUpReason,
    };
    this.calls.push(callSummary);
    this.#settlePersistence(active, { chargedUsd, usageStatus });

    if (this.stopped) {
      return { ok: false, reason: this.stopReason, callSummary };
    }
    if (
      active.hungUpReason &&
      active.hungUpReason !== "max_responses_per_call_reached"
    ) {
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
      reservation_mode: "per_response_locked",
      per_response_reserve_usd: this.perResponseReserveUsd,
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
      transcription_totals: { ...this.transcriptionTotals },
      transcription_cost_usd: this.transcriptionCostUsd,
      transcription_duration_seconds: this.transcriptionDurationSeconds,
      call_count: this.calls.length,
      calls: this.calls.map((c) => ({
        ...c,
        tokens: { ...c.tokens },
        nonfatal_diagnostics: (c.nonfatal_diagnostics ?? []).map((d) => ({
          ...d,
        })),
      })),
      google_ledger: this.googleLedger ? this.googleLedger.getSummary() : null,
    };
  }
}
