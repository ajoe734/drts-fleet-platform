import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeUsageCostUsd,
  CostMeter,
  estimateConservativeCallUpperBoundUsd,
  MAX_RETRIES,
  normalizeProviderUsage,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/pricing-and-budget.mjs";
import {
  validatePaidExecutionAuthorization,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/runner.mjs";

afterEach(() => {
  vi.useRealTimers();
});

describe("voice provider comparison CostMeter and paid execution gate", () => {
  it("computes exact OpenAI and Gemini token costs with conservative fallback when breakdown is missing", () => {
    const detailed = normalizeProviderUsage("openai_realtime", {
      total_tokens: 2000,
      input_tokens: 1500,
      output_tokens: 500,
      input_token_details: {
        cached_tokens: 1000,
        text_tokens: 1000,
        audio_tokens: 500,
        cached_tokens_details: {
          text_tokens: 800,
          audio_tokens: 200,
        },
      },
      output_token_details: {
        text_tokens: 100,
        audio_tokens: 400,
      },
    });
    expect(detailed).not.toBeNull();
    // Uncached audio in: 300 @ $32/M = 0.0096
    // Cached audio in: 200 @ $0.4/M = 0.00008
    // Uncached text in: 200 @ $4/M = 0.0008
    // Cached text in: 800 @ $0.4/M = 0.00032
    // Audio out: 400 @ $64/M = 0.0256
    // Text out: 100 @ $24/M = 0.0024
    // Sum = 0.0388
    expect(computeUsageCostUsd("openai_realtime", detailed)).toBeCloseTo(
      0.0388,
      6,
    );

    const noBreakdown = normalizeProviderUsage("openai_realtime", {
      total_tokens: 1000,
      input_tokens: 600,
      output_tokens: 400,
    });
    expect(noBreakdown).not.toBeNull();
    // Conservative: 600 * 32/M + 400 * 64/M = 0.0192 + 0.0256 = 0.0448
    expect(computeUsageCostUsd("openai_realtime", noBreakdown)).toBeCloseTo(
      0.0448,
      6,
    );

    const gemini = normalizeProviderUsage("gemini_live", {
      totalTokenCount: 1500,
      promptTokenCount: 1000,
      candidatesTokenCount: 500,
      cachedContentTokenCount: 200,
      promptTokensDetails: [
        { modality: "TEXT", tokenCount: 400 },
        { modality: "AUDIO", tokenCount: 600 },
      ],
      responseTokensDetails: [
        { modality: "AUDIO", tokenCount: 400 },
        { modality: "TEXT", tokenCount: 100 },
      ],
    });
    expect(gemini).not.toBeNull();
    expect(computeUsageCostUsd("gemini_live", gemini)).toBeGreaterThan(0);

    expect(MAX_RETRIES).toBe(0);
    expect(
      estimateConservativeCallUpperBoundUsd({
        provider: "openai_realtime",
        maxCallDurationMs: 180_000,
      }),
    ).toBeGreaterThan(0);
    expect(
      estimateConservativeCallUpperBoundUsd({
        provider: "gemini_live",
        maxCallDurationMs: 180_000,
      }),
    ).toBeGreaterThan(0);
  });

  it("refuses to dial next call when conservative upper bound exceeds remaining budget", () => {
    const meter = new CostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      capUsd: 1.0,
      nextCallUpperBoundUsd: 0.6,
    });

    const begin1 = meter.beginCall("CALL_1");
    expect(begin1.ok).toBe(true);
    const rec1 = meter.recordUsageEvent("CALL_1", {
      total_tokens: 15_000,
      input_tokens: 10_000,
      output_tokens: 5_000,
    });
    expect(rec1.ok).toBe(true);
    // 10k * 32/M + 5k * 64/M = $0.64 -> remaining $0.36 < $0.60 upper bound
    const end1 = meter.endCall("CALL_1", { connectedToProvider: true });
    expect(end1.ok).toBe(true);

    const check2 = meter.canStartNextCall("CALL_2");
    expect(check2.allowed).toBe(false);
    expect(check2.reason).toBe("budget_exhausted_before_call");
    expect(meter.stopped).toBe(true);
  });

  it("triggers force hangup and stops permanently when mid-call spend crosses cap", () => {
    const hangups: string[] = [];
    const meter = new CostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      capUsd: 0.5,
      nextCallUpperBoundUsd: 0.4,
    });

    expect(
      meter.beginCall("CALL_1", {
        onForceHangup: (reason: string) => hangups.push(reason),
      }).ok,
    ).toBe(true);

    const rec = meter.recordUsageEvent("CALL_1", {
      total_tokens: 15_000,
      input_tokens: 10_000,
      output_tokens: 5_000,
    });
    expect(rec.ok).toBe(false);
    expect(rec.hangup).toBe(true);
    expect(rec.reason).toBe("budget_cap_exceeded_mid_call");
    expect(hangups).toEqual(["budget_cap_exceeded_mid_call"]);

    const end = meter.endCall("CALL_1", { connectedToProvider: true });
    expect(end.ok).toBe(false);
    expect(meter.canStartNextCall("CALL_2").allowed).toBe(false);
  });

  it("stops and records cost_usd=null (never zero) when a connected call has missing usage report", () => {
    const meter = new CostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      capUsd: 5.0,
      nextCallUpperBoundUsd: 0.5,
    });

    expect(meter.beginCall("CALL_1").ok).toBe(true);
    const end = meter.endCall("CALL_1", { connectedToProvider: true });
    expect(end.ok).toBe(false);
    expect(end.reason).toBe("missing_usage_report");
    expect(end.callSummary.cost_usd).toBeNull();
    expect(end.callSummary.usage_status).toBe("missing");
    expect(meter.stopped).toBe(true);
    expect(meter.stopReason).toBe("missing_usage_report");
    expect(meter.canStartNextCall("CALL_2").allowed).toBe(false);
  });

  it("hangs up and stops on malformed or negative usage payloads", () => {
    const hangups: string[] = [];
    const meter = new CostMeter({
      provider: "gemini_live",
      modelId: "gemini-live-2.5-flash-native-audio",
      capUsd: 2.0,
      nextCallUpperBoundUsd: 0.2,
    });

    expect(
      meter.beginCall("CALL_1", {
        onForceHangup: (reason: string) => hangups.push(reason),
      }).ok,
    ).toBe(true);

    const bad = meter.recordUsageEvent("CALL_1", {
      totalTokenCount: 100,
      promptTokenCount: -5,
      candidatesTokenCount: 105,
    });
    expect(bad.ok).toBe(false);
    expect(bad.hangup).toBe(true);
    expect(bad.reason).toBe("invalid_usage_report");
    expect(hangups).toEqual(["invalid_usage_report"]);
    expect(meter.stopped).toBe(true);
    meter.endCall("CALL_1", { connectedToProvider: true });
  });

  it("forces hangup and stops when a single call exceeds maxCallDurationMs", () => {
    vi.useFakeTimers();
    const hangups: string[] = [];
    const meter = new CostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      capUsd: 5.0,
      maxCallDurationMs: 180_000,
      nextCallUpperBoundUsd: 0.5,
    });

    expect(
      meter.beginCall("CALL_1", {
        onForceHangup: (reason: string) => hangups.push(reason),
      }).ok,
    ).toBe(true);
    meter.recordUsageEvent("CALL_1", {
      total_tokens: 1000,
      input_tokens: 500,
      output_tokens: 500,
    });

    vi.advanceTimersByTime(180_001);
    expect(hangups).toEqual(["call_duration_exceeded"]);
    expect(meter.stopped).toBe(true);
    expect(meter.stopReason).toBe("call_duration_exceeded");
    const end = meter.endCall("CALL_1", { connectedToProvider: true });
    expect(end.ok).toBe(false);
    expect(meter.canStartNextCall("CALL_2").allowed).toBe(false);
  });

  it("fails closed in validatePaidExecutionAuthorization when any Phase 2 prerequisite is missing", () => {
    const missing = validatePaidExecutionAuthorization({ mode: "dry-run" });
    expect(missing.authorized).toBe(false);
    expect(missing.reasons).toContain("mode_must_be_live");
    expect(missing.reasons).toContain("execute_paid_flag_required");
    expect(missing.reasons).toContain("user_consent_not_recorded");
    expect(missing.reasons).toContain("openai_key_not_verified_free");

    const overCap = validatePaidExecutionAuthorization({
      mode: "live",
      executePaid: true,
      userConsentRecorded: true,
      openaiKeyVerifiedFree: true,
      approvedCapsUsd: { openai_realtime: 10, gemini_live: 2 },
      approvedMaxCallsPerProvider: 5,
    });
    expect(overCap.authorized).toBe(false);
    expect(overCap.reasons).toContain(
      "cap_exceeds_default_ceiling:openai_realtime",
    );

    const valid = validatePaidExecutionAuthorization({
      mode: "live",
      executePaid: true,
      userConsentRecorded: true,
      openaiKeyVerifiedFree: true,
      approvedCapsUsd: { openai_realtime: 5, gemini_live: 2 },
      approvedMaxCallsPerProvider: 5,
    });
    expect(valid.authorized).toBe(true);
  });
});
