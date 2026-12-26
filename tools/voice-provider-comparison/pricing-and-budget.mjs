export const PRICING_SCHEDULE_VERSION =
  "2026-12-26.voice-provider-comparison.v1";

export const DEFAULT_PROVIDER_BUDGET_CAPS_USD = Object.freeze({
  openai_realtime: 5.0,
  gemini_live: 2.0,
});

export const DEFAULT_MAX_CALL_DURATION_MS = 180_000;
export const MAX_RETRIES = 0;

/**
 * Per-1M-token USD unit pricing.
 * OpenAI rates match the task brief (audio input $32, audio output $64,
 * cached input $0.40) and published text rates.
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
    conservative_text_input_tokens_per_call: 4_000,
    conservative_text_output_tokens_per_call: 800,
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
    conservative_text_input_tokens_per_call: 12_000,
    conservative_text_output_tokens_per_call: 12_000,
    conservative_context_audio_multiplier: 1.25,
  }),
});

function isNonNegativeInt(value) {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0
  );
}

function isPositiveFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function ceilUsdMicros(amount) {
  return Math.ceil(amount * 1_000_000) / 1_000_000;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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
      // Without cached_tokens_details, attribute cached tokens conservatively
      // to text first so audio stays uncached unless explicitly reported.
      const textCap = textTotal ?? 0;
      cachedTextInputTokens = Math.min(cachedTotal, textCap);
      cachedAudioInputTokens = cachedTotal - cachedTextInputTokens;
    }

    if (textTotal !== undefined || audioTotal !== undefined) {
      const reportedAudio = audioTotal ?? 0;
      const reportedText = textTotal ?? 0;
      if (reportedAudio + reportedText > inputTokens) {
        // Allow small image tokens gap only downward; reject impossible sums.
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
      // Price any unattributed input tokens conservatively as uncached audio.
      uncachedAudioInputTokens += unattributedInput;
      // Rebalance in case cached exceeded one modality bucket slightly.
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
      // No modality breakdown: price all uncached input conservatively as audio.
      uncachedAudioInputTokens = inputTokens - cachedTotal;
      cachedAudioInputTokens = cachedTotal;
      cachedTextInputTokens = 0;
    }
  } else {
    // Missing input_token_details: price all input conservatively as audio.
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

  return {
    total_tokens: totalTokens,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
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
 * Returns `null` on missing, negative, non-finite, or inconsistent payloads.
 */
export function parseGeminiUsagePayload(raw) {
  if (!isPlainObject(raw)) return null;
  const totalTokens = raw.totalTokenCount;
  const inputTokens = raw.promptTokenCount;
  const outputTokens = raw.candidatesTokenCount;
  if (
    !isNonNegativeInt(totalTokens) ||
    !isNonNegativeInt(inputTokens) ||
    !isNonNegativeInt(outputTokens)
  ) {
    return null;
  }
  const cachedTotal = raw.cachedContentTokenCount ?? 0;
  if (!isNonNegativeInt(cachedTotal) || cachedTotal > inputTokens) {
    return null;
  }
  if (totalTokens === 0 && (inputTokens > 0 || outputTokens > 0)) {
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
  if (Array.isArray(raw.responseTokensDetails)) {
    const audio = sumGeminiModalityDetails(raw.responseTokensDetails, "AUDIO");
    const text = sumGeminiModalityDetails(raw.responseTokensDetails, "TEXT");
    if (!audio || !text) return null;
    if (audio.matched + text.matched > outputTokens) return null;
    audioOutputTokens =
      audio.matched + (outputTokens - audio.matched - text.matched);
    textOutputTokens = text.matched;
  } else {
    audioOutputTokens = outputTokens;
  }

  return {
    total_tokens: totalTokens,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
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
) {
  const rates = pricingSchedule?.[provider];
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
 * Conservative worst-case single-call USD upper bound assuming zero cache hits,
 * full call duration, and full audio + text overhead. Used BEFORE dialing the
 * next call so remaining budget is never knowingly exceeded.
 */
export function estimateConservativeCallUpperBoundUsd({
  provider,
  maxCallDurationMs = DEFAULT_MAX_CALL_DURATION_MS,
  pricingSchedule = PROVIDER_UNIT_PRICING,
}) {
  const rates = pricingSchedule?.[provider];
  if (!rates) {
    throw new Error(`pricing_unavailable_for_provider:${String(provider)}`);
  }
  if (!isPositiveFiniteNumber(maxCallDurationMs)) {
    throw new Error("invalid_max_call_duration_ms");
  }
  const maxSeconds = maxCallDurationMs / 1000;
  // Assume up to 45% caller audio and 55% model audio across the full call
  // duration, scaled by conservative_context_audio_multiplier for uncached
  // turn rollover.
  const audioInTokens =
    maxSeconds *
    0.45 *
    rates.audio_input_tokens_per_second *
    rates.conservative_context_audio_multiplier;
  const audioOutTokens =
    maxSeconds * 0.55 * rates.audio_output_tokens_per_second;
  const cost =
    (audioInTokens / 1_000_000) * rates.audio_input_usd_per_million +
    (audioOutTokens / 1_000_000) * rates.audio_output_usd_per_million +
    (rates.conservative_text_input_tokens_per_call / 1_000_000) *
      rates.text_input_usd_per_million +
    (rates.conservative_text_output_tokens_per_call / 1_000_000) *
      rates.text_output_usd_per_million;
  return ceilUsdMicros(cost);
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
    target[key] += delta[key];
  }
}

export class CostMeter {
  constructor({
    provider,
    modelId,
    capUsd,
    perCallCapUsd = null,
    maxCallDurationMs = DEFAULT_MAX_CALL_DURATION_MS,
    nextCallUpperBoundUsd,
    pricingSchedule = PROVIDER_UNIT_PRICING,
    now = () => Date.now(),
  }) {
    if (!PROVIDER_UNIT_PRICING[provider]) {
      throw new Error(`unsupported_provider:${String(provider)}`);
    }
    if (typeof modelId !== "string" || !modelId.trim()) {
      throw new Error("invalid_model_id");
    }
    if (!isPositiveFiniteNumber(capUsd)) {
      throw new Error("invalid_cap_usd");
    }
    if (perCallCapUsd !== null && !isPositiveFiniteNumber(perCallCapUsd)) {
      throw new Error("invalid_per_call_cap_usd");
    }
    if (!isPositiveFiniteNumber(maxCallDurationMs)) {
      throw new Error("invalid_max_call_duration_ms");
    }
    const upperBound =
      nextCallUpperBoundUsd ??
      estimateConservativeCallUpperBoundUsd({
        provider,
        maxCallDurationMs,
        pricingSchedule,
      });
    if (!isPositiveFiniteNumber(upperBound)) {
      throw new Error("invalid_next_call_upper_bound_usd");
    }

    this.provider = provider;
    this.modelId = modelId.trim();
    this.capUsd = capUsd;
    this.perCallCapUsd = perCallCapUsd;
    this.maxCallDurationMs = maxCallDurationMs;
    this.nextCallUpperBoundUsd = upperBound;
    this.pricingSchedule = pricingSchedule;
    this.now = now;

    this.spentUsd = 0;
    this.stopped = false;
    this.stopReason = null;
    this.activeCall = null;
    this.calls = [];
    this.totals = emptyTokenTotals();
    this.missingUsageCalls = 0;
  }

  get remainingUsd() {
    return Math.max(0, ceilUsdMicros(this.capUsd - this.spentUsd));
  }

  canStartNextCall(callId = "next") {
    if (this.stopped) {
      return {
        allowed: false,
        call_id: callId,
        reason: this.stopReason,
        spent_usd: ceilUsdMicros(this.spentUsd),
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
        cap_usd: this.capUsd,
        next_call_upper_bound_usd: this.nextCallUpperBoundUsd,
      };
    }
    const projected = ceilUsdMicros(this.spentUsd + this.nextCallUpperBoundUsd);
    if (this.spentUsd >= this.capUsd || projected > this.capUsd) {
      this.stopped = true;
      this.stopReason = "budget_exhausted_before_call";
      return {
        allowed: false,
        call_id: callId,
        reason: this.stopReason,
        spent_usd: ceilUsdMicros(this.spentUsd),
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

  beginCall(callId, { onForceHangup } = {}) {
    const check = this.canStartNextCall(callId);
    if (!check.allowed) {
      return { ok: false, reason: check.reason, check };
    }
    const startedAtMs = this.now();
    const active = {
      callId,
      startedAtMs,
      onForceHangup: typeof onForceHangup === "function" ? onForceHangup : null,
      usageEventCount: 0,
      tokens: emptyTokenTotals(),
      callCostUsd: 0,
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
    return { ok: true, callId, startedAtMs };
  }

  recordUsageEvent(callId, rawUsage) {
    const active = this.activeCall;
    if (!active || active.callId !== callId) {
      return {
        ok: false,
        hangup: false,
        reason: "no_matching_active_call",
      };
    }
    const normalized = normalizeProviderUsage(this.provider, rawUsage);
    if (!normalized) {
      this.stopped = true;
      this.stopReason = "invalid_usage_report";
      this.#triggerHangup("invalid_usage_report");
      return {
        ok: false,
        hangup: true,
        reason: "invalid_usage_report",
      };
    }
    const eventCostUsd = computeUsageCostUsd(
      this.provider,
      normalized,
      this.pricingSchedule,
    );
    active.usageEventCount += 1;
    addTokenTotals(active.tokens, normalized);
    addTokenTotals(this.totals, normalized);
    active.callCostUsd = ceilUsdMicros(active.callCostUsd + eventCostUsd);
    this.spentUsd = ceilUsdMicros(this.spentUsd + eventCostUsd);

    const exceededTotal = this.spentUsd >= this.capUsd;
    const exceededPerCall =
      this.perCallCapUsd !== null && active.callCostUsd >= this.perCallCapUsd;
    if (exceededTotal || exceededPerCall) {
      const reason = exceededTotal
        ? "budget_cap_exceeded_mid_call"
        : "per_call_budget_cap_exceeded";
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

  endCall(callId, { connectedToProvider = true } = {}) {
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

    if (
      connectedToProvider &&
      (active.usageEventCount === 0 || active.tokens.total_tokens === 0)
    ) {
      this.missingUsageCalls += 1;
      if (!this.stopped) {
        this.stopped = true;
        this.stopReason = "missing_usage_report";
      }
      const callSummary = {
        call_id: active.callId,
        connected_to_provider: true,
        duration_seconds: durationSeconds,
        usage_event_count: active.usageEventCount,
        usage_status: "missing",
        tokens: active.tokens,
        cost_usd: null,
        hung_up_reason: active.hungUpReason ?? "missing_usage_report",
      };
      this.calls.push(callSummary);
      return {
        ok: false,
        reason: "missing_usage_report",
        callSummary,
      };
    }

    const callSummary = {
      call_id: active.callId,
      connected_to_provider: Boolean(connectedToProvider),
      duration_seconds: durationSeconds,
      usage_event_count: active.usageEventCount,
      usage_status: connectedToProvider
        ? "reported"
        : "not_applicable_no_provider_connection",
      tokens: active.tokens,
      cost_usd: connectedToProvider ? active.callCostUsd : 0,
      hung_up_reason: active.hungUpReason,
    };
    this.calls.push(callSummary);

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
      next_call_upper_bound_usd: this.nextCallUpperBoundUsd,
      max_retries: MAX_RETRIES,
      spent_usd: ceilUsdMicros(this.spentUsd),
      remaining_usd: this.remainingUsd,
      stopped: this.stopped,
      stop_reason: this.stopReason,
      missing_usage_calls: this.missingUsageCalls,
      totals: { ...this.totals },
      call_count: this.calls.length,
      calls: this.calls.map((c) => ({ ...c, tokens: { ...c.tokens } })),
    };
  }
}
