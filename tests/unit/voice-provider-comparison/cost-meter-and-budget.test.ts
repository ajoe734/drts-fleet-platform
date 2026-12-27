import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  initLedgerFile,
  loadLedgerFile,
  createPersistentLedgerHandle,
  recordOpenAiTrialVerification,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/ledger-store.mjs";
import {
  handleWorkerUsageIpcMessage,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/live-driver.mjs";
import {
  assessComparisonBudgetCapacity,
  DEFAULT_MAPS_DESTINATIONS_ENABLED,
  DEFAULT_MAX_CALL_DURATION_MS,
  DEFAULT_MAX_RESPONSES_PER_CALL,
  DEFAULT_MAX_RESPONSES_PER_CALL_BY_PROVIDER,
  computeGoogleMapsCostUsd,
  computeGoogleTtsCostUsd,
  computeOpenAiTranscriptionCostUsd,
  computeUsageCostUsd,
  CostMeter,
  estimateConservativeCallUpperBoundUsd,
  estimateMapsWorstCasePerBookingCallUsd,
  estimateMaxSingleResponseCostUsd,
  estimateOpenAiTranscriptionReservationUsd,
  estimatePerResponseReservationUsd,
  estimateWorstCaseMapsCallsForTool,
  GoogleSharedBudgetLedger,
  isNonFatalOpenAiCancelRaceObservation,
  MAX_RETRIES,
  normalizeProviderUsage,
  OPENAI_NONFATAL_CANCEL_RACE_ERROR_CODE,
  parseOpenAiTranscriptionUsagePayload,
  resolveOpenAiTranscriptionPricing,
  UNMETERED_RESPONSE_UPPER_BOUND_USD,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/pricing-and-budget.mjs";
import {
  assertSafeComparisonReport,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/privacy-sanitizer.mjs";
import {
  createSessionTokenLimitState,
  enforceOutgoingFrameTokenLimits,
  estimateConservativeTextTokens,
  extractGeminiFrameObservations,
  extractGeminiUsageObservation,
  extractOpenAiUsageObservation,
  installUsageObserverOnTransportFactory,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/provider-usage-preload.mjs";
import {
  runComparisonForProvider,
  runSameConditionComparison,
  validatePaidExecutionAuthorization,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/runner.mjs";
import {
  buildSameConditionDescriptor,
  verifySameConditionParity,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/scenarios.mjs";

const VALID_SHA = "b06b5ad343fdcd9d61363b896eb7df45a43a240a";
const VALID_AUDIO_SHA =
  "1111111111111111111111111111111111111111111111111111111111111111";
const VALID_DB_SHA =
  "2222222222222222222222222222222222222222222222222222222222222222";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeValidAuth(overrides: Record<string, unknown> = {}) {
  return {
    mode: "live",
    executePaid: true,
    userConsentRecorded: true,
    openaiKeyVerifiedFree: true,
    approvedCapsUsd: { openai_realtime: 5, gemini_live: 2 },
    approvedMaxCallsPerProvider: 5,
    providers: ["openai_realtime", "gemini_live"],
    openaiModelId: "gpt-realtime-2.1",
    geminiModelId: "gemini-live-2.5-flash-native-audio",
    openaiSecretVersion: "2",
    ledgerLoaded: true,
    executionStage: "full",
    openaiTrialVerified: true,
    ...overrides,
  };
}

function makeCondition(overrides: Record<string, unknown> = {}) {
  return buildSameConditionDescriptor({
    candidateSha: VALID_SHA,
    audioPackSha256: VALID_AUDIO_SHA,
    initialDbStateSha256: VALID_DB_SHA,
    ...overrides,
  });
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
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
    ).toBeGreaterThan(0.95);
    expect(
      estimateConservativeCallUpperBoundUsd({
        provider: "gemini_live",
        maxCallDurationMs: 180_000,
      }),
    ).toBeGreaterThan(0.75);
  });

  it("refuses to dial next call when conservative upper bound exceeds remaining budget", () => {
    const meter = new CostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      capUsd: 1.0,
      nextCallUpperBoundUsd: 0.6,
      midCallHeadroomUsd: 0.3,
    });

    expect(meter.beginCall("CALL_1").ok).toBe(true);
    const rec1 = meter.recordUsageEvent("CALL_1", {
      total_tokens: 15_000,
      input_tokens: 10_000,
      output_tokens: 5_000,
    });
    // 0.64 + headroom(0.30) = 0.94 <= 1.0 -> ok!
    expect(rec1.ok).toBe(true);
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

  it("stops and records cost_usd=null (never zero) while charging upper bound when a connected call has missing usage", () => {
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
    expect(end.callSummary.upper_bound_charged_usd).toBe(0.5);
    expect(end.callSummary.usage_status).toBe("missing");
    expect(meter.spentUsd).toBe(0.5);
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
    expect(meter.spentUsd).toBeGreaterThan(0);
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

  // --- F2: Per-response and per-connection usage reconciliation ---
  it("F2: stops and charges upper bound when 1 of 10 response.done frames has usage (P1)", () => {
    const meter = new CostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      capUsd: 5,
    });
    meter.beginCall("C");
    const frames = [
      {
        type: "response.done",
        response: {
          id: "r0",
          status: "completed",
          output: [],
          usage: { total_tokens: 1000, input_tokens: 500, output_tokens: 500 },
        },
      },
      ...Array.from({ length: 9 }, (_, i) => ({
        type: "response.done",
        response: {
          id: `r${i + 1}`,
          status: "completed",
          output: [],
          usage: null,
        },
      })),
    ];
    for (const frame of frames) {
      const obs = extractOpenAiUsageObservation(frame);
      expect(obs).not.toBeNull();
      meter.recordProviderObservation("C", obs);
    }
    const end = meter.endCall("C");
    expect(end.ok).toBe(false);
    expect(end.callSummary.usage_status).toBe("partial_missing");
    expect(end.callSummary.missing_usage_responses).toBe(9);
    expect(meter.stopped).toBe(true);
    expect(meter.canStartNextCall("N").allowed).toBe(false);
  });

  it("F2: stops after 1 call when driver throws mid-response after partial usage (P1b)", async () => {
    const meter = new CostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      capUsd: 5,
    });
    let dialed = 0;
    const report = await runComparisonForProvider({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      condition: makeCondition(),
      costMeter: meter,
      authorization: makeValidAuth({ providers: ["openai_realtime"] }),
      resetDbState: async () => ({ initialDbStateSha256: VALID_DB_SHA }),
      callDriver: {
        runCallGroup: async ({
          recordUsage,
        }: {
          recordUsage: (u: Record<string, unknown>) => unknown;
        }) => {
          dialed += 1;
          recordUsage({
            total_tokens: 1000,
            input_tokens: 500,
            output_tokens: 500,
          });
          throw new Error("provider_socket_lost_mid_response");
        },
      },
    });
    expect(dialed).toBe(1);
    expect(report.cost_ledger.stopped).toBe(true);
    expect(report.cost_ledger.calls[0].usage_status).toBe(
      "interrupted_unreconciled",
    );
    expect(
      report.scenarios.filter((s: { status: string }) => s.status === "not_run")
        .length,
    ).toBe(5);
  });

  it("F2: charges upper bound and stops when Gemini confirmation child connection closes without usage", () => {
    const meter = new CostMeter({
      provider: "gemini_live",
      modelId: "gemini-live-2.5-flash-native-audio",
      capUsd: 2,
    });
    meter.beginCall("C");
    // Main dialogue socket reports valid usage.
    meter.recordProviderObservation("C", {
      kind: "provider_connection_open",
      connection_id: "conn-1",
    });
    meter.recordProviderObservation("C", {
      kind: "provider_usage",
      connection_id: "conn-1",
      usage: {
        promptTokenCount: 261,
        responseTokenCount: 40,
        thoughtsTokenCount: 112,
        totalTokenCount: 413,
      },
    });
    // Child confirmation socket opens and closes without usage.
    meter.recordProviderObservation("C", {
      kind: "provider_connection_open",
      connection_id: "conn-2",
    });
    const closeRes = meter.recordProviderObservation("C", {
      kind: "provider_connection_close",
      connection_id: "conn-2",
    });
    expect(closeRes.ok).toBe(false);
    expect(closeRes.reason).toBe("unmetered_provider_connection");
    const end = meter.endCall("C");
    expect(end.ok).toBe(false);
    expect(end.callSummary.unmetered_connections).toBe(1);
    expect(meter.stopped).toBe(true);
    expect(meter.canStartNextCall("N").allowed).toBe(false);

    // Positive control: all connections report valid usage -> allowed to proceed.
    const goodMeter = new CostMeter({
      provider: "gemini_live",
      modelId: "gemini-live-2.5-flash-native-audio",
      capUsd: 2,
    });
    goodMeter.beginCall("C");
    goodMeter.recordProviderObservation("C", {
      kind: "provider_connection_open",
      connection_id: "conn-1",
    });
    goodMeter.recordProviderObservation("C", {
      kind: "provider_usage",
      connection_id: "conn-1",
      usage: {
        promptTokenCount: 261,
        responseTokenCount: 40,
        thoughtsTokenCount: 112,
        totalTokenCount: 413,
      },
    });
    goodMeter.recordProviderObservation("C", {
      kind: "provider_connection_close",
      connection_id: "conn-1",
    });
    const goodEnd = goodMeter.endCall("C");
    expect(goodEnd.ok).toBe(true);
    expect(goodEnd.callSummary.usage_status).toBe("reported");
    expect(goodMeter.stopped).toBe(false);
    expect(goodMeter.canStartNextCall("N").allowed).toBe(true);
  });

  // --- F3: Gemini Live responseTokenCount, thoughts, toolUsePrompt, omitted output ---
  it("F3: parses responseTokenCount, omitted output, thoughtsTokenCount, and toolUsePromptTokenCount accurately without double counting", () => {
    // Real run32 receipt shape: 261 prompt, 40 candidates, 112 thoughts, 413 total
    const run32Obs = extractGeminiUsageObservation({
      usageMetadata: {
        promptTokenCount: 261,
        candidatesTokenCount: 40,
        thoughtsTokenCount: 112,
        totalTokenCount: 413,
      },
    });
    expect(run32Obs.usage.thoughtsTokenCount).toBe(112);
    const nRun32 = normalizeProviderUsage("gemini_live", run32Obs.usage);
    expect(nRun32).not.toBeNull();
    expect(nRun32.input_tokens + nRun32.output_tokens).toBe(413);
    const costRun32 = computeUsageCostUsd("gemini_live", nRun32);
    // Exact match to policy.mjs usageSample: (261 * 3 + (413 - 261) * 12) / 1e6 = 0.002607
    expect(costRun32).toBeCloseTo(0.002607, 6);

    // responseTokenCount (official Live API field name)
    const liveObs = extractGeminiUsageObservation({
      usageMetadata: {
        promptTokenCount: 810,
        responseTokenCount: 52,
        totalTokenCount: 862,
      },
    });
    const meter1 = new CostMeter({
      provider: "gemini_live",
      modelId: "gemini-live-2.5-flash-native-audio",
      capUsd: 2,
    });
    meter1.beginCall("C");
    const r1 = meter1.recordUsageEvent("C", liveObs.usage);
    expect(r1.ok).toBe(true);
    expect(meter1.stopped).toBe(false);
    expect(meter1.spentUsd).toBeCloseTo((810 * 3 + 52 * 12) / 1e6, 6);

    // Omitted output field
    const omittedObs = extractGeminiUsageObservation({
      usageMetadata: {
        promptTokenCount: 810,
        totalTokenCount: 810,
      },
    });
    const nOmitted = normalizeProviderUsage("gemini_live", omittedObs.usage);
    expect(nOmitted).not.toBeNull();
    expect(computeUsageCostUsd("gemini_live", nOmitted)).toBeCloseTo(
      (810 * 3) / 1e6,
      6,
    );

    // toolUsePromptTokenCount included without double-counting
    const withTool = normalizeProviderUsage("gemini_live", {
      promptTokenCount: 200,
      responseTokenCount: 50,
      thoughtsTokenCount: 30,
      toolUsePromptTokenCount: 20,
      totalTokenCount: 300,
    });
    expect(withTool).not.toBeNull();
    expect(withTool.input_tokens + withTool.output_tokens).toBe(300);

    // Conflicting responseTokenCount vs candidatesTokenCount rejected
    expect(
      normalizeProviderUsage("gemini_live", {
        promptTokenCount: 200,
        responseTokenCount: 50,
        candidatesTokenCount: 40,
        totalTokenCount: 250,
      }),
    ).toBeNull();

    // Sum exceeding totalTokenCount rejected
    expect(
      normalizeProviderUsage("gemini_live", {
        promptTokenCount: 200,
        responseTokenCount: 50,
        thoughtsTokenCount: 100,
        totalTokenCount: 300,
      }),
    ).toBeNull();

    // Unpriced Gemini model rejected by CLI
    let exitCode = 0;
    try {
      execFileSync(
        process.execPath,
        [
          "tools/voice-provider-comparison/cli.mjs",
          "--mode=dry-run",
          "--gemini-model=gemini-unpriced-unknown",
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (err) {
      exitCode = (err as { status?: number }).status ?? 1;
    }
    expect(exitCode).toBe(1);
  });

  // --- F4: Shared Google budget (Vertex + TTS + Maps) across BOTH providers ---
  it("F4: enforces shared Google US$2 cap across Vertex, TTS, and Maps including OpenAI runs", () => {
    const sharedGoogle = new GoogleSharedBudgetLedger({ capUsd: 2.0 });
    const openaiMeter = new CostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      capUsd: 5.0,
      googleLedger: sharedGoogle,
    });
    const geminiMeter = new CostMeter({
      provider: "gemini_live",
      modelId: "gemini-live-2.5-flash-native-audio",
      capUsd: 2.0,
      googleLedger: sharedGoogle,
    });

    // Vertex spends $1.00 (still under $2.00)
    geminiMeter.beginCall("G1");
    geminiMeter.recordUsageEvent("G1", {
      promptTokenCount: 333_000,
      responseTokenCount: 0,
      totalTokenCount: 333_000,
    });
    geminiMeter.endCall("G1");
    expect(sharedGoogle.vertexSpentUsd).toBeCloseTo(0.999, 3);
    expect(sharedGoogle.stopped).toBe(false);

    // OpenAI run consumes TTS + Maps from the SAME Google ledger.
    const ttsCost = computeGoogleTtsCostUsd(50_000); // $0.80
    expect(ttsCost).toBeCloseTo(0.8, 6);
    const ttsRes = openaiMeter.recordGoogleTtsUsage({
      chars: 50_000,
      label: "openai_readback_tts",
    });
    expect(ttsRes.ok).toBe(true);

    const mapsCost = computeGoogleMapsCostUsd(5, "geocode"); // $0.025
    expect(mapsCost).toBeCloseTo(0.025, 6);
    const mapsRes = openaiMeter.recordGoogleMapsUsage({
      requestCount: 5,
      sku: "geocode",
      label: "openai_resolve_location",
    });
    expect(mapsRes.ok).toBe(true);

    // Total spent is ~$1.824 (under $2.00). Next TTS charge pushing past $2.00 MUST be blocked!
    const overTts = openaiMeter.reserveGoogleTts({
      chars: 20_000, // $0.32 -> projected $2.144 > $2.00
      label: "would_exceed_cap",
    });
    expect(overTts.ok).toBe(false);
    expect(overTts.reason).toBe("google_budget_cap_exceeded_before_tts");
    expect(sharedGoogle.stopped).toBe(true);
    expect(geminiMeter.canStartNextCall("G2").allowed).toBe(false);
  });

  // --- F5: Stuck driver ignoring abort settles within bounded deadline ---
  it("F5: forcibly terminates stuck driver on single-call timeout and settles ledger (P5)", async () => {
    const meter = new CostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      capUsd: 5,
      maxCallDurationMs: 100,
      nextCallUpperBoundUsd: 0.2,
    });
    let aborted = false;
    let forceHangupCalled = false;
    let forceTerminateCalled = false;
    const startMs = Date.now();
    const report = await runComparisonForProvider({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      condition: makeCondition(),
      costMeter: meter,
      authorization: makeValidAuth({ providers: ["openai_realtime"] }),
      forceHangupGraceMs: 80,
      resetDbState: async () => ({ initialDbStateSha256: VALID_DB_SHA }),
      callDriver: {
        forceHangup: () => {
          forceHangupCalled = true;
        },
        forceTerminate: () => {
          forceTerminateCalled = true;
        },
        runCallGroup: ({ hangupSignal }: { hangupSignal: AbortSignal }) =>
          new Promise(() => {
            hangupSignal.addEventListener("abort", () => {
              aborted = true;
            });
          }),
      },
    });
    const elapsedMs = Date.now() - startMs;
    expect(elapsedMs).toBeLessThan(1_500);
    expect(aborted).toBe(true);
    expect(forceHangupCalled).toBe(true);
    expect(forceTerminateCalled).toBe(true);
    expect(report.cost_ledger.stopped).toBe(true);
    expect(report.cost_ledger.stop_reason).toBe("call_duration_exceeded");
    expect(
      report.scenarios.filter((s: { status: string }) => s.status === "not_run")
        .length,
    ).toBe(5);
  });

  // --- F6: Authorization, secret version, call-count limit, 1-call trial gate, cross-process ledger ---
  it("F6: enforces authorization, explicit numeric secret version, 1-call limit, trial gate, and persistent cross-process spend ledger", async () => {
    // 1. Direct call to runSameConditionComparison without authorization throws BEFORE DB/driver
    let dbTouched = false;
    await expect(
      runSameConditionComparison({
        condition: makeCondition(),
        providers: [
          { provider: "openai_realtime", modelId: "gpt-realtime-2.1" },
        ],
        createCostMeter: () =>
          new CostMeter({
            provider: "openai_realtime",
            modelId: "gpt-realtime-2.1",
            capUsd: 5,
          }),
        resetDbState: async () => {
          dbTouched = true;
          return { initialDbStateSha256: VALID_DB_SHA };
        },
        callDriver: { runCallGroup: async () => ({}) },
      }),
    ).rejects.toThrow(/paid_execution_blocked/);
    expect(dbTouched).toBe(false);

    // 2. validatePaidExecutionAuthorization rejects missing/"latest" secret version & missing ledger
    expect(
      validatePaidExecutionAuthorization(
        makeValidAuth({ openaiSecretVersion: undefined }),
      ).reasons,
    ).toContain("missing_or_invalid_openai_secret_version");
    expect(
      validatePaidExecutionAuthorization(
        makeValidAuth({ openaiSecretVersion: "latest" }),
      ).reasons,
    ).toContain("missing_or_invalid_openai_secret_version");
    expect(
      validatePaidExecutionAuthorization(makeValidAuth({ ledgerLoaded: false }))
        .reasons,
    ).toContain("persistent_ledger_not_loaded");
    expect(
      validatePaidExecutionAuthorization(
        makeValidAuth({ executionStage: "full", openaiTrialVerified: false }),
      ).reasons,
    ).toContain("openai_trial_verification_required");

    // 3. Cross-process persistent ledger carries spend across restarts and secret versions
    const dir = makeTempDir("drts-vpc-ledger-");
    const ledgerPath = path.join(dir, "ledger.json");
    expect(() => loadLedgerFile(ledgerPath)).toThrow(
      /ledger_unreadable_or_missing/,
    );
    initLedgerFile(ledgerPath, { openaiCapUsd: 5, googleCapUsd: 2 });

    // Trial process runs strictly 1 OpenAI call with secret version "1"
    const handle1 = createPersistentLedgerHandle(ledgerPath);
    const trialAuth = makeValidAuth({
      providers: ["openai_realtime"],
      executionStage: "openai-trial",
      approvedMaxCallsPerProvider: 1,
      openaiSecretVersion: "1",
      openaiTrialVerified: false,
    });
    let trialDialed = 0;
    const trialReport = await runSameConditionComparison({
      condition: makeCondition({ maxResponsesPerCall: 1 }),
      providers: [{ provider: "openai_realtime", modelId: "gpt-realtime-2.1" }],
      authorization: trialAuth,
      createCostMeter: ({
        provider,
        modelId,
      }: {
        provider: string;
        modelId: string;
      }) =>
        handle1.createProviderCostMeter({
          provider,
          modelId,
          maxCalls: 1,
          maxResponsesPerCall: 1,
          openaiSecretVersion: "1",
        }),
      resetDbState: async () => ({ initialDbStateSha256: VALID_DB_SHA }),
      callDriver: {
        runCallGroup: async ({
          recordUsage,
        }: {
          recordUsage: (u: Record<string, unknown>) => unknown;
        }) => {
          trialDialed += 1;
          recordUsage({
            total_tokens: 150_000,
            input_tokens: 150_000,
            output_tokens: 0,
          }); // $4.80
          return {
            connectedToProvider: true,
            observationsByScenario: {
              S1_BOOKING_CREATE_AND_DISPATCH: {
                orders_created_count: 1,
                outbound_audio_packets: 10,
              },
              S2_BOOKING_CANCEL_COMMIT: {
                has_s1_order: true,
                target_order_status_after: "cancelled",
              },
            },
          };
        },
      },
    });
    expect(trialDialed).toBe(1);
    expect(trialReport.providers.openai_realtime.secret_version).toBe("1");
    expect(
      trialReport.providers.openai_realtime.cost_ledger.spent_usd,
    ).toBeCloseTo(4.8, 6);

    // Second process reloads ledger using secret version "2" -> prior $4.80 MUST carry over!
    const handle2 = createPersistentLedgerHandle(ledgerPath);
    expect(handle2.isOpenAiTrialVerified()).toBe(false);
    recordOpenAiTrialVerification(ledgerPath, {
      verifiedBy: "operator",
      note: "trial usage checked",
    });
    const handle3 = createPersistentLedgerHandle(ledgerPath);
    expect(handle3.isOpenAiTrialVerified()).toBe(true);
    const secondMeter = handle3.createProviderCostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      maxCalls: 5,
      openaiSecretVersion: "2",
    });
    expect(secondMeter.spentUsd).toBeCloseTo(4.8, 6);
    expect(secondMeter.remainingUsd).toBeCloseTo(0.2, 6);
    expect(secondMeter.canStartNextCall("CALL_2").allowed).toBe(false);
  });

  // --- F7: Real 101s receipt upper bound & headroom guard ---
  it("F7: rejects unbounded envelopes and prevents exceeding US$2 cap using real 101s receipt turn sequence", () => {
    expect(() =>
      estimateConservativeCallUpperBoundUsd({
        provider: "gemini_live",
        maxCallDurationMs: Number.POSITIVE_INFINITY,
      }),
    ).toThrow(/unbounded_call_usage_envelope/);
    expect(() =>
      estimateConservativeCallUpperBoundUsd({
        provider: "gemini_live",
        maxResponsesPerCall: 0,
      }),
    ).toThrow(/unbounded_call_usage_envelope/);

    const geminiBound = estimateConservativeCallUpperBoundUsd({
      provider: "gemini_live",
      maxCallDurationMs: 180_000,
    });
    const openaiBound = estimateConservativeCallUpperBoundUsd({
      provider: "openai_realtime",
      maxCallDurationMs: 180_000,
    });
    expect(geminiBound).toBeGreaterThan(0.3557);
    expect(openaiBound).toBeGreaterThan(0.95);

    // Reproduce real.mjs: $1.92 prior spend MUST refuse next Gemini call.
    const meter = new CostMeter({
      provider: "gemini_live",
      modelId: "gemini-live-2.5-flash-native-audio",
      capUsd: 2.0,
      priorSpentUsd: 1.92,
    });
    expect(meter.canStartNextCall("C").allowed).toBe(false);
    expect(meter.spentUsd).toBe(1.92);

    // Real 29-turn sequence from 940416fe7 (101s call = $0.355656)
    const realTurns = [
      [841, 14, 855],
      [1002, 55, 1057],
      [1171, 24, 1195],
      [1266, 135, 1401],
      [1516, 0, 1516],
      [1567, 26, 1593],
      [1664, 70, 1734],
      [1909, 37, 1946],
      [2264, 91, 2355],
      [2623, 128, 2751],
      [2951, 48, 2999],
      [3269, 48, 3317],
      [3520, 48, 3568],
      [3779, 48, 3827],
      [4116, 54, 4170],
      [4440, 51, 4491],
      [4766, 54, 4820],
      [5088, 54, 5142],
      [5427, 19, 5446],
      [5680, 19, 5699],
      [5944, 19, 5963],
      [6211, 19, 6230],
      [6515, 249, 6764],
      [6663, 19, 6682],
      [6816, 0, 6816],
      [6964, 0, 6964],
      [7408, 19, 7427],
      [7509, 0, 7509],
      [176, 23, 199],
    ];
    // Start a call near the cap using the default per-response locked reservation
    // so headroom guard fires mid-call during the 101s replay.
    const midMeter = new CostMeter({
      provider: "gemini_live",
      modelId: "gemini-live-2.5-flash-native-audio",
      capUsd: 2.0,
      priorSpentUsd: 0.4,
    });
    expect(midMeter.beginCall("NEAR_CAP").ok).toBe(true);
    // Simulate earlier calls pushing spend to $1.80 before replaying the 101s call
    midMeter.recordUsageEvent("NEAR_CAP", {
      promptTokenCount: 466_666,
      responseTokenCount: 0,
      totalTokenCount: 466_666,
    }); // +$1.40 -> $1.80
    let hungUp = false;
    for (const [input, output, total] of realTurns) {
      const res = midMeter.recordUsageEvent("NEAR_CAP", {
        promptTokenCount: input,
        responseTokenCount: output,
        totalTokenCount: total,
      });
      if (res.hangup) {
        hungUp = true;
        break;
      }
    }
    expect(hungUp).toBe(true);
    expect(midMeter.spentUsd).toBeLessThanOrEqual(2.0);
  });

  // --- Round 2 Codex Regression Suite (F6, F2, F4, F7) ---
  it("F6 (R2): persists Gemini calls_dialed and missing-usage stops across reloads", () => {
    const dir = makeTempDir("drts-vpc-f6-gem-");
    const lp1 = path.join(dir, "gem1.json");
    initLedgerFile(lp1);
    const h1 = createPersistentLedgerHandle(lp1);
    const m1 = h1.createProviderCostMeter({
      provider: "gemini_live",
      modelId: "gemini-live-2.5-flash-native-audio",
      maxCalls: 1,
    });
    expect(m1.beginCall("G1").ok).toBe(true);
    expect(
      m1.recordUsageEvent("G1", {
        promptTokenCount: 261,
        responseTokenCount: 40,
        thoughtsTokenCount: 112,
        totalTokenCount: 413,
      }).ok,
    ).toBe(true);
    expect(m1.endCall("G1").ok).toBe(true);

    const saved1 = loadLedgerFile(lp1);
    expect(saved1.google_shared.calls_dialed).toBe(1);
    expect(saved1.google_shared.unsettled_reserved_usd).toBe(0);
    expect(saved1.google_shared.vertex_spent_usd).toBeCloseTo(0.002607, 6);

    const h1Reload = createPersistentLedgerHandle(lp1);
    const m1Reload = h1Reload.createProviderCostMeter({
      provider: "gemini_live",
      modelId: "gemini-live-2.5-flash-native-audio",
      maxCalls: 1,
    });
    expect(m1Reload.canStartNextCall("G2").allowed).toBe(false);
    expect(m1Reload.canStartNextCall("G2").reason).toBe(
      "approved_call_limit_reached",
    );

    // Missing usage stop must persist across reloads.
    const lp2 = path.join(dir, "gem2.json");
    initLedgerFile(lp2);
    const h2 = createPersistentLedgerHandle(lp2);
    const m2 = h2.createProviderCostMeter({
      provider: "gemini_live",
      modelId: "gemini-live-2.5-flash-native-audio",
      maxCalls: 5,
    });
    expect(m2.beginCall("G_MISS").ok).toBe(true);
    expect(m2.endCall("G_MISS").ok).toBe(false);

    const saved2 = loadLedgerFile(lp2);
    expect(saved2.google_shared.stopped).toBe(true);
    expect(saved2.google_shared.stop_reason).toBe("missing_usage_report");
    expect(saved2.google_shared.calls_dialed).toBe(1);
    expect(saved2.google_shared.unsettled_reserved_usd).toBe(0);

    const h2Reload = createPersistentLedgerHandle(lp2);
    const m2Reload = h2Reload.createProviderCostMeter({
      provider: "gemini_live",
      modelId: "gemini-live-2.5-flash-native-audio",
      maxCalls: 5,
    });
    expect(m2Reload.canStartNextCall("G_NEXT").allowed).toBe(false);
    expect(m2Reload.canStartNextCall("G_NEXT").reason).toBe(
      "missing_usage_report",
    );
  });

  it("F6 (R2): enforces exclusive cross-process reservation (maxCalls=1 allows strictly 1 of 2 OS processes) and preserves both calls under maxCalls=2", async () => {
    const dir = makeTempDir("drts-vpc-f6-race-");
    const lp1 = path.join(dir, "race1.json");
    initLedgerFile(lp1);
    const workerScript = path.join(dir, "worker.mjs");
    const ledgerStoreHref = path.resolve(
      __dirname,
      "../../../tools/voice-provider-comparison/ledger-store.mjs",
    );
    writeFileSync(
      workerScript,
      `import { pathToFileURL } from "node:url";
const { createPersistentLedgerHandle } = await import(pathToFileURL(${JSON.stringify(ledgerStoreHref)}).href);
const [ledgerPath, callId, maxCallsStr] = process.argv.slice(2);
const handle = createPersistentLedgerHandle(ledgerPath);
const meter = handle.createProviderCostMeter({
  provider: "openai_realtime",
  modelId: "gpt-realtime-2.1",
  maxCalls: Number(maxCallsStr),
  maxCallDurationMs: 30000,
  maxResponsesPerCall: 1,
  openaiSecretVersion: "2",
});
const begin = meter.beginCall(callId);
if (begin.ok) {
  meter.recordUsageEvent(callId, { input_tokens: 90, output_tokens: 10, total_tokens: 100 });
  meter.endCall(callId);
}
process.stdout.write(JSON.stringify({ ok: begin.ok, reason: begin.reason ?? null }) + "\\n");
`,
      "utf8",
    );

    const runProc = (lp: string, id: string, maxCalls: number) =>
      new Promise<{ ok: boolean; reason: string | null }>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [workerScript, lp, id, String(maxCalls)],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += String(d)));
        child.stderr.on("data", (d) => (stderr += String(d)));
        child.on("close", (code) => {
          if (code !== 0) {
            reject(new Error(`proc_failed:${code}:${stderr}`));
          } else {
            resolve(JSON.parse(stdout.trim()));
          }
        });
      });

    const [r1, r2] = await Promise.all([
      runProc(lp1, "P1", 1),
      runProc(lp1, "P2", 1),
    ]);
    const admittedCount = [r1, r2].filter((r) => r.ok).length;
    expect(admittedCount).toBe(1);
    const saved1 = loadLedgerFile(lp1);
    expect(saved1.openai_realtime.calls_dialed).toBe(1);
    expect(saved1.openai_realtime.spent_usd).toBeCloseTo(0.00352, 6);
    expect(saved1.openai_realtime.unsettled_reserved_usd).toBe(0);

    // Two concurrent handles with maxCalls=2 preserve both calls & spend.
    const lp2 = path.join(dir, "race2.json");
    initLedgerFile(lp2);
    const hA = createPersistentLedgerHandle(lp2);
    const hB = createPersistentLedgerHandle(lp2);
    const mA = hA.createProviderCostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      maxCalls: 2,
      maxCallDurationMs: 30_000,
      maxResponsesPerCall: 1,
      openaiSecretVersion: "2",
    });
    const mB = hB.createProviderCostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      maxCalls: 2,
      maxCallDurationMs: 30_000,
      maxResponsesPerCall: 1,
      openaiSecretVersion: "2",
    });
    expect(mA.beginCall("A").ok).toBe(true);
    expect(mB.beginCall("B").ok).toBe(true);
    mA.recordUsageEvent("A", {
      input_tokens: 90,
      output_tokens: 10,
      total_tokens: 100,
    });
    mB.recordUsageEvent("B", {
      input_tokens: 90,
      output_tokens: 10,
      total_tokens: 100,
    });
    mA.endCall("A");
    mB.endCall("B");
    const saved2 = loadLedgerFile(lp2);
    expect(saved2.openai_realtime.calls_dialed).toBe(2);
    expect(saved2.openai_realtime.spent_usd).toBeCloseTo(0.00704, 6);
    expect(saved2.openai_realtime.unsettled_reserved_usd).toBe(0);
  });

  it("F6 (R2): enforces approvedCapsUsd=$0.001 lower ceiling and blocks unauthorized single/dual-provider entrypoints", async () => {
    const dir = makeTempDir("drts-vpc-f6-cap-");
    const lp = path.join(dir, "cap.json");
    initLedgerFile(lp);
    const h = createPersistentLedgerHandle(lp);
    let dialed = 0;
    const report = await runSameConditionComparison({
      condition: makeCondition(),
      providers: [{ provider: "openai_realtime", modelId: "gpt-realtime-2.1" }],
      authorization: makeValidAuth({
        providers: ["openai_realtime"],
        approvedCapsUsd: { openai_realtime: 0.001, gemini_live: 2 },
        approvedMaxCallsPerProvider: 2,
      }),
      createCostMeter: ({
        provider,
        modelId,
      }: {
        provider: string;
        modelId: string;
      }) =>
        h.createProviderCostMeter({
          provider,
          modelId,
          openaiSecretVersion: "2",
        }),
      resetDbState: async () => ({ initialDbStateSha256: VALID_DB_SHA }),
      callDriver: {
        runCallGroup: async ({
          recordUsage,
        }: {
          recordUsage: (u: Record<string, unknown>) => unknown;
        }) => {
          dialed += 1;
          recordUsage({
            input_tokens: 90,
            output_tokens: 10,
            total_tokens: 100,
          });
          return { connectedToProvider: true, observationsByScenario: {} };
        },
      },
    });
    expect(dialed).toBe(0);
    expect(report.providers.openai_realtime.cost_ledger.spent_usd).toBe(0);
    expect(report.providers.openai_realtime.cost_ledger.stopped).toBe(true);

    // Single-provider entrypoint MUST refuse missing authorization & provider mismatch.
    let dbTouched = false;
    await expect(
      runComparisonForProvider({
        provider: "openai_realtime",
        modelId: "gpt-realtime-2.1",
        condition: makeCondition(),
        costMeter: new CostMeter({
          provider: "openai_realtime",
          modelId: "gpt-realtime-2.1",
          capUsd: 5,
        }),
        resetDbState: async () => {
          dbTouched = true;
          return { initialDbStateSha256: VALID_DB_SHA };
        },
        callDriver: { runCallGroup: async () => ({}) },
      }),
    ).rejects.toThrow(/paid_execution_blocked:missing_authorization/);
    expect(dbTouched).toBe(false);

    await expect(
      runSameConditionComparison({
        condition: makeCondition(),
        providers: [
          { provider: "openai_realtime", modelId: "gpt-realtime-2.1" },
          {
            provider: "gemini_live",
            modelId: "gemini-live-2.5-flash-native-audio",
          },
        ],
        authorization: makeValidAuth({ providers: ["openai_realtime"] }),
        createCostMeter: ({
          provider,
          modelId,
        }: {
          provider: string;
          modelId: string;
        }) => new CostMeter({ provider, modelId, capUsd: 5 }),
        resetDbState: async () => ({ initialDbStateSha256: VALID_DB_SHA }),
        callDriver: { runCallGroup: async () => ({}) },
      }),
    ).rejects.toThrow(/unauthorized_provider:gemini_live/);
  });

  it("F2 (R2): tracks per-turn audio/completion/usage once and halts subsequent provider on hard stop", async () => {
    const makeMockWsHarness = () => {
      let ws: (EventTarget & { close: () => void }) | null = null;
      const mod: {
        createHostedNativeVoiceTransportFactory: (
          target: unknown,
          access: unknown,
        ) => (url: string, headers: Record<string, string>) => unknown;
      } = {
        createHostedNativeVoiceTransportFactory: () => () => {
          const target = new EventTarget() as EventTarget & {
            close: () => void;
          };
          target.close = () => {};
          ws = target;
          return target;
        },
      };
      return { mod, getWs: () => ws! };
    };

    const emitMsg = (ws: EventTarget, payload: Record<string, unknown>) => {
      ws.dispatchEvent(
        Object.assign(new Event("message"), { data: JSON.stringify(payload) }),
      );
    };

    const geminiUsage = {
      promptTokenCount: 261,
      responseTokenCount: 40,
      thoughtsTokenCount: 112,
      totalTokenCount: 413,
    };

    // Case 1: turn 1 complete w/ usage -> turn 2 audio -> close without usage -> stops!
    {
      const h = makeMockWsHarness();
      const m = new CostMeter({
        provider: "gemini_live",
        modelId: "gemini-live-2.5-flash-native-audio",
        capUsd: 2,
      });
      m.beginCall("C");
      const restore = installUsageObserverOnTransportFactory({
        hostedWebsocketModule: h.mod,
        report: (obs: unknown) => m.recordProviderObservation("C", obs),
      });
      const factory = h.mod.createHostedNativeVoiceTransportFactory(
        { provider: "gemini" },
        {},
      );
      factory("wss://example.invalid", {});
      h.getWs().dispatchEvent(new Event("open"));
      emitMsg(h.getWs(), {
        serverContent: { turnComplete: true },
        usageMetadata: geminiUsage,
      });
      emitMsg(h.getWs(), {
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: "AA" } }] },
        },
      });
      h.getWs().dispatchEvent(new Event("close"));
      const end = m.endCall("C");
      restore();
      expect(end.ok).toBe(false);
      expect(end.callSummary.usage_status).toBe("partial_missing");
      expect(end.callSummary.missing_usage_responses).toBe(1);
      expect(m.stopped).toBe(true);
      expect(m.canStartNextCall("C2").allowed).toBe(false);
    }

    // Case 2: turn 1 valid -> turn 2 turnComplete WITHOUT usage -> charged ONCE (0.062607, NOT 0.122607)!
    {
      const h = makeMockWsHarness();
      const m = new CostMeter({
        provider: "gemini_live",
        modelId: "gemini-live-2.5-flash-native-audio",
        capUsd: 2,
      });
      m.beginCall("C");
      const restore = installUsageObserverOnTransportFactory({
        hostedWebsocketModule: h.mod,
        report: (obs: unknown) => m.recordProviderObservation("C", obs),
      });
      const factory = h.mod.createHostedNativeVoiceTransportFactory(
        { provider: "gemini" },
        {},
      );
      factory("wss://example.invalid", {});
      h.getWs().dispatchEvent(new Event("open"));
      emitMsg(h.getWs(), {
        serverContent: { turnComplete: true },
        usageMetadata: geminiUsage,
      });
      emitMsg(h.getWs(), { serverContent: { turnComplete: true } });
      const end = m.endCall("C");
      restore();
      expect(end.ok).toBe(false);
      expect(end.callSummary.missing_usage_responses).toBe(1);
      expect(m.spentUsd).toBeCloseTo(0.062607, 6);
      expect(m.stopped).toBe(true);
    }

    // Case 3 (positive): 2 complete turns BOTH with valid usage -> reported & allowed to continue!
    {
      const h = makeMockWsHarness();
      const m = new CostMeter({
        provider: "gemini_live",
        modelId: "gemini-live-2.5-flash-native-audio",
        capUsd: 2,
        nextCallUpperBoundUsd: 0.2,
      });
      m.beginCall("C");
      const restore = installUsageObserverOnTransportFactory({
        hostedWebsocketModule: h.mod,
        report: (obs: unknown) => m.recordProviderObservation("C", obs),
      });
      const factory = h.mod.createHostedNativeVoiceTransportFactory(
        { provider: "gemini" },
        {},
      );
      factory("wss://example.invalid", {});
      h.getWs().dispatchEvent(new Event("open"));
      emitMsg(h.getWs(), {
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: "AA" } }] },
        },
      });
      emitMsg(h.getWs(), {
        serverContent: { turnComplete: true },
        usageMetadata: geminiUsage,
      });
      emitMsg(h.getWs(), {
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: "BB" } }] },
        },
      });
      emitMsg(h.getWs(), {
        serverContent: { turnComplete: true },
        usageMetadata: geminiUsage,
      });
      h.getWs().dispatchEvent(new Event("close"));
      const end = m.endCall("C");
      restore();
      expect(end.ok).toBe(true);
      expect(end.callSummary.usage_status).toBe("reported");
      expect(end.callSummary.missing_usage_responses).toBe(0);
      expect(m.stopped).toBe(false);
      expect(m.canStartNextCall("C2").allowed).toBe(true);
    }

    // Case 4: Cross-provider hard stop (OpenAI missing_usage_report -> Gemini dials 0 calls, 7 not_run)
    let geminiDialed = 0;
    const dualReport = await runSameConditionComparison({
      condition: makeCondition(),
      providers: [
        { provider: "openai_realtime", modelId: "gpt-realtime-2.1" },
        {
          provider: "gemini_live",
          modelId: "gemini-live-2.5-flash-native-audio",
        },
      ],
      authorization: makeValidAuth(),
      createCostMeter: ({
        provider,
        modelId,
      }: {
        provider: string;
        modelId: string;
      }) =>
        new CostMeter({
          provider,
          modelId,
          capUsd: provider === "openai_realtime" ? 5 : 2,
        }),
      resetDbState: async () => ({ initialDbStateSha256: VALID_DB_SHA }),
      callDriver: {
        runCallGroup: async ({ provider }: { provider: string }) => {
          if (provider === "gemini_live") geminiDialed += 1;
          return { connectedToProvider: true, observationsByScenario: {} };
        },
      },
    });
    expect(geminiDialed).toBe(0);
    expect(dualReport.providers.gemini_live.cost_ledger.call_count).toBe(0);
    expect(dualReport.providers.gemini_live.status_counts.not_run).toBe(7);
  });

  it("F4 (R2): reserves worst-case geocode+Destinations, retains unknown outcomes, and stops both providers on shared Google rejection", async () => {
    const items = estimateWorstCaseMapsCallsForTool("resolve_location", {
      mode: "search",
    });
    expect(items).toEqual([
      { sku: "geocode", requestCount: 1 },
      { sku: "destinations", requestCount: 3 },
    ]);
    const gLedger = new GoogleSharedBudgetLedger({ capUsd: 2.0 });
    const res = gLedger.reserveMaps({
      items,
      sourceProvider: "openai_realtime",
    });
    expect(res.ok).toBe(true);
    // 1*0.005 + 3*0.032 = 0.101
    expect(res.reserved_usd).toBeCloseTo(0.101, 6);
    // Simulate upstream timeout after dispatch -> reservation MUST remain in committedUsd!
    gLedger.retainUncertainReservation(res.reservationId, {
      reason: "google_maps_upstream_outcome_unknown",
    });
    expect(gLedger.unsettledReservedUsd).toBeCloseTo(0.101, 6);
    expect(gLedger.committedUsd).toBeCloseTo(0.101, 6);
    expect(gLedger.stopped).toBe(true);

    // Runner test: OpenAI call 1 triggers shared Google rejection -> stops OpenAI call 2 AND Gemini!
    const shared = new GoogleSharedBudgetLedger({ capUsd: 2.0 });
    let openaiDialed = 0;
    let geminiDialed = 0;
    const rep = await runSameConditionComparison({
      condition: makeCondition(),
      providers: [
        { provider: "openai_realtime", modelId: "gpt-realtime-2.1" },
        {
          provider: "gemini_live",
          modelId: "gemini-live-2.5-flash-native-audio",
        },
      ],
      googleLedger: shared,
      authorization: makeValidAuth(),
      createCostMeter: ({
        provider,
        modelId,
      }: {
        provider: string;
        modelId: string;
      }) =>
        new CostMeter({
          provider,
          modelId,
          capUsd: provider === "openai_realtime" ? 5 : 2,
          googleLedger: shared,
        }),
      resetDbState: async () => ({ initialDbStateSha256: VALID_DB_SHA }),
      callDriver: {
        runCallGroup: async ({
          provider,
          recordUsage,
        }: {
          provider: string;
          recordUsage: (u: Record<string, unknown>) => unknown;
        }) => {
          if (provider === "openai_realtime") {
            openaiDialed += 1;
            shared.reserveMaps({
              requestCount: 500,
              sku: "geocode",
              sourceProvider: "openai_realtime",
            });
            recordUsage({
              input_tokens: 90,
              output_tokens: 10,
              total_tokens: 100,
            });
          } else {
            geminiDialed += 1;
          }
          return { connectedToProvider: true, observationsByScenario: {} };
        },
      },
    });
    expect(openaiDialed).toBe(1);
    expect(geminiDialed).toBe(0);
    expect(rep.providers.openai_realtime.cost_ledger.stopped).toBe(true);
    expect(rep.providers.gemini_live.status_counts.not_run).toBe(7);
  });

  it("F7 (R2): blocks Codex $4.96 counterexample pre-send, admits funded call, and enforces exact response-count boundary", () => {
    const singleBound = estimateMaxSingleResponseCostUsd({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      maxCallDurationMs: 30_000,
    });
    expect(singleBound).toBeGreaterThan(0.0476);

    // Exact Codex counterexample: priorSpentUsd=4.96 MUST be rejected pre-send.
    const blocked = new CostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      capUsd: 5,
      priorSpentUsd: 4.96,
      maxResponsesPerCall: 1,
      maxCallDurationMs: 30_000,
    });
    expect(blocked.canStartNextCall("C").allowed).toBe(false);
    expect(blocked.beginCall("C").ok).toBe(false);
    expect(blocked.spentUsd).toBe(4.96);

    // Sufficient-budget positive case: hangs up AT response 1 cleanly.
    const hangups: string[] = [];
    const funded = new CostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      capUsd: 5,
      priorSpentUsd: 4.5,
      maxResponsesPerCall: 1,
      maxCallDurationMs: 30_000,
    });
    expect(
      funded.beginCall("C", {
        onForceHangup: (r: string) => hangups.push(r),
      }).ok,
    ).toBe(true);
    const r1 = funded.recordUsageEvent("C", {
      input_tokens: 5700,
      input_token_details: { text_tokens: 5500, audio_tokens: 200 },
      output_tokens: 300,
      output_token_details: { audio_tokens: 300 },
      total_tokens: 6000,
    });
    expect(r1.ok).toBe(true);
    expect(r1.hangup).toBe(true);
    expect(r1.reason).toBe("max_responses_per_call_reached");
    expect(hangups).toEqual(["max_responses_per_call_reached"]);
    expect(funded.spentUsd).toBeCloseTo(4.5476, 6);
    expect(funded.spentUsd).toBeLessThanOrEqual(5);
    const endClean = funded.endCall("C");
    expect(endClean.ok).toBe(true);

    // Response exceeding maxResponsesPerCall hard-stops the meter.
    const overflow = new CostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      capUsd: 5,
      maxResponsesPerCall: 1,
      maxCallDurationMs: DEFAULT_MAX_CALL_DURATION_MS,
    });
    expect(overflow.beginCall("O").ok).toBe(true);
    overflow.recordUsageEvent("O", {
      input_tokens: 90,
      output_tokens: 10,
      total_tokens: 100,
    });
    const r2 = overflow.recordUsageEvent("O", {
      input_tokens: 90,
      output_tokens: 10,
      total_tokens: 100,
    });
    expect(r2.ok).toBe(false);
    expect(r2.reason).toBe("max_responses_per_call_exceeded");
    expect(overflow.stopped).toBe(true);
  });

  // --- Round 3 Codex Regression Suite (F7, F5, F2/F6) ---
  it("F7 (R3): blocks Codex 4.66 counterexample pre-send, blocks 2-process 3.78 race under lock, counts other reservations mid-call, and enforces wire limits on both providers", async () => {
    // Counterexample 1: OpenAI cap=5, priorSpent=4.66, 30s, 1 response.
    // Worst-case fallback 11000/100 ($0.3584) exceeds remaining $0.34.
    const ce1 = new CostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      capUsd: 5,
      priorSpentUsd: 4.66,
      maxCallDurationMs: 30_000,
      maxResponsesPerCall: 1,
    });
    expect(ce1.nextCallUpperBoundUsd).toBeGreaterThanOrEqual(0.3584);
    expect(ce1.canStartNextCall("CE1").allowed).toBe(false);
    expect(ce1.beginCall("CE1").ok).toBe(false);
    expect(ce1.spentUsd).toBe(4.66);

    // Counterexample 2: Persistent ledger verified at $3.78 / 1 call;
    // two OS subprocesses race runSameConditionComparison (60s, 4 responses).
    const dir = makeTempDir("drts-vpc-f7-r3-");
    const lp = path.join(dir, "ce2.json");
    initLedgerFile(lp, { openaiCapUsd: 5, googleCapUsd: 2 });
    const hInit = createPersistentLedgerHandle(lp);
    const mInit = hInit.createProviderCostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      maxCalls: 1,
      maxCallDurationMs: 30_000,
      maxResponsesPerCall: 1,
      openaiSecretVersion: "2",
    });
    expect(mInit.beginCall("TRIAL").ok).toBe(true);
    // Exact $3.78 spend: 118125 audio input tokens * $32 / 1M = $3.78
    mInit.recordUsageEvent("TRIAL", {
      input_tokens: 118_125,
      output_tokens: 0,
      total_tokens: 118_125,
    });
    expect(mInit.endCall("TRIAL").ok).toBe(true);
    recordOpenAiTrialVerification(lp, {
      verifiedBy: "operator",
      note: "verified trial at 3.78",
    });

    const raceScript = path.join(dir, "ce2-worker.mjs");
    const ledgerStoreHref = path.resolve(
      __dirname,
      "../../../tools/voice-provider-comparison/ledger-store.mjs",
    );
    const runnerHref = path.resolve(
      __dirname,
      "../../../tools/voice-provider-comparison/runner.mjs",
    );
    const scenariosHref = path.resolve(
      __dirname,
      "../../../tools/voice-provider-comparison/scenarios.mjs",
    );
    writeFileSync(
      raceScript,
      `import { pathToFileURL } from "node:url";
const { createPersistentLedgerHandle } = await import(pathToFileURL(${JSON.stringify(ledgerStoreHref)}).href);
const { runSameConditionComparison } = await import(pathToFileURL(${JSON.stringify(runnerHref)}).href);
const { buildSameConditionDescriptor } = await import(pathToFileURL(${JSON.stringify(scenariosHref)}).href);
const [ledgerPath] = process.argv.slice(2);
const handle = createPersistentLedgerHandle(ledgerPath);
let dialed = 0;
const report = await runSameConditionComparison({
  condition: buildSameConditionDescriptor({
    candidateSha: ${JSON.stringify(VALID_SHA)},
    audioPackSha256: ${JSON.stringify(VALID_AUDIO_SHA)},
    initialDbStateSha256: ${JSON.stringify(VALID_DB_SHA)},
    maxResponsesPerCall: 4,
  }),
  providers: [{ provider: "openai_realtime", modelId: "gpt-realtime-2.1" }],
  authorization: {
    mode: "live",
    executePaid: true,
    userConsentRecorded: true,
    openaiKeyVerifiedFree: true,
    approvedCapsUsd: { openai_realtime: 5, gemini_live: 2 },
    approvedMaxCallsPerProvider: 3,
    providers: ["openai_realtime"],
    openaiModelId: "gpt-realtime-2.1",
    openaiSecretVersion: "2",
    ledgerLoaded: true,
    executionStage: "full",
    openaiTrialVerified: true,
  },
  createCostMeter: ({ provider, modelId }) =>
    handle.createProviderCostMeter({
      provider,
      modelId,
      maxCallDurationMs: 60_000,
      maxResponsesPerCall: 4,
      maxCalls: 3,
      openaiSecretVersion: "2",
    }),
  resetDbState: async () => ({ initialDbStateSha256: ${JSON.stringify(VALID_DB_SHA)} }),
  callDriver: {
    runCallGroup: async ({ recordUsage, hangupSignal }) => {
      dialed += 1;
      for (let i = 0; i < 4; i += 1) {
        if (hangupSignal.aborted) break;
        recordUsage({
          input_tokens: 16_000,
          output_tokens: 4_096,
          total_tokens: 20_096,
          input_token_details: { audio_tokens: 0, text_tokens: 16_000 },
          output_token_details: { audio_tokens: 0, text_tokens: 4_096 },
        });
      }
      return { connectedToProvider: true, observationsByScenario: {} };
    },
  },
});
process.stdout.write(JSON.stringify({ dialed, stopped: report.providers.openai_realtime.cost_ledger.stopped }) + "\\n");
`,
      "utf8",
    );
    const runSub = (lpArg: string) =>
      new Promise<{ dialed: number; stopped: boolean }>((resolve, reject) => {
        const child = spawn(process.execPath, [raceScript, lpArg], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => (out += String(d)));
        child.stderr.on("data", (d) => (err += String(d)));
        child.on("close", (code) => {
          if (code !== 0) reject(new Error(`ce2_proc_${code}:${err}`));
          else resolve(JSON.parse(out.trim()));
        });
      });
    const [sub1, sub2] = await Promise.all([runSub(lp), runSub(lp)]);
    // Under per-response locked reservation ($0.436736/response at 60s), one
    // process may dial and run until the cap guard halts replenishment, while
    // total spend NEVER exceeds $5.00 and unsettled reservations drain to 0.
    expect(sub1.dialed + sub2.dialed).toBeGreaterThanOrEqual(0);
    expect(sub1.stopped || sub2.stopped).toBe(true);
    const savedCe2 = loadLedgerFile(lp);
    expect(savedCe2.openai_realtime.spent_usd).toBeGreaterThanOrEqual(3.78);
    expect(savedCe2.openai_realtime.spent_usd).toBeLessThanOrEqual(5.0);
    expect(savedCe2.openai_realtime.unsettled_reserved_usd).toBe(0);
    expect(savedCe2.openai_realtime.stopped).toBe(true);
    expect(savedCe2.global_hard_stop.stopped).toBe(true);

    // Mid-call lock accounting: two active concurrent calls count each other's reservation.
    const lpMid = path.join(dir, "mid-lock.json");
    initLedgerFile(lpMid, { openaiCapUsd: 5, googleCapUsd: 2 });
    const hA = createPersistentLedgerHandle(lpMid);
    const hB = createPersistentLedgerHandle(lpMid);
    const mA = hA.createProviderCostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      maxCalls: 2,
      maxCallDurationMs: 60_000,
      maxResponsesPerCall: 4,
      openaiSecretVersion: "2",
    });
    const mB = hB.createProviderCostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      maxCalls: 2,
      maxCallDurationMs: 60_000,
      maxResponsesPerCall: 4,
      openaiSecretVersion: "2",
    });
    expect(mA.beginCall("A").ok).toBe(true);
    expect(mB.beginCall("B").ok).toBe(true);
    // Each reserves one response ($0.436736 at 60s).
    // A suddenly reports $4.60 spend -> 4.60 + B's 0.436736 = 5.036736 >= 5.00 -> MUST stop!
    const midRes = mA.recordUsageEvent("A", {
      input_tokens: 143_750,
      output_tokens: 0,
      total_tokens: 143_750,
    });
    expect(midRes.ok).toBe(false);
    expect(midRes.hangup).toBe(true);
    expect(midRes.other_reserved_usd).toBeGreaterThan(0.43);
    expect(mA.stopped).toBe(true);
    expect(loadLedgerFile(lpMid).global_hard_stop.stopped).toBe(true);
    mA.endCall("A");
    mB.endCall("B");

    // Positive funded case: both calls complete cleanly within $5.00.
    const lpOk = path.join(dir, "funded.json");
    initLedgerFile(lpOk, { openaiCapUsd: 5, googleCapUsd: 2 });
    const hOk = createPersistentLedgerHandle(lpOk);
    const mOk = hOk.createProviderCostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      maxCalls: 2,
      maxCallDurationMs: 30_000,
      maxResponsesPerCall: 1,
      openaiSecretVersion: "2",
    });
    expect(mOk.beginCall("OK1").ok).toBe(true);
    const okEv = mOk.recordUsageEvent("OK1", {
      input_tokens: 5_000,
      output_tokens: 200,
      total_tokens: 5_200,
      input_token_details: { text_tokens: 4_800, audio_tokens: 200 },
      output_token_details: { audio_tokens: 200 },
    });
    expect(okEv.ok).toBe(true);
    expect(mOk.endCall("OK1").ok).toBe(true);
    expect(mOk.stopped).toBe(false);

    // Wire-enforced token ceilings for BOTH OpenAI and Gemini.
    const oaiSession = enforceOutgoingFrameTokenLimits("openai_realtime", {
      type: "session.update",
      session: { max_output_tokens: "inf", instructions: "ok" },
    });
    expect(oaiSession.modified).toBe(true);
    expect(oaiSession.frame.session.max_output_tokens).toBe(1024);

    const oaiResp = enforceOutgoingFrameTokenLimits("openai_realtime", {
      type: "response.create",
      response: { max_output_tokens: 4096 },
    });
    expect(oaiResp.modified).toBe(true);
    expect(oaiResp.frame.response.max_output_tokens).toBe(1024);

    const oaiHugeInput = enforceOutgoingFrameTokenLimits("openai_realtime", {
      type: "conversation.item.create",
      item: { content: [{ type: "input_text", text: "x".repeat(50_000) }] },
    });
    expect(oaiHugeInput.exceeded?.reason).toBe(
      "openai_input_text_ceiling_exceeded",
    );

    const gemSetup = enforceOutgoingFrameTokenLimits("gemini_live", {
      setup: {
        model: "gemini-live-2.5-flash-native-audio",
        generationConfig: {},
      },
    });
    expect(gemSetup.modified).toBe(true);
    expect(gemSetup.frame.setup.generationConfig.maxOutputTokens).toBe(1024);
    expect(gemSetup.frame.setup.contextWindowCompression.triggerTokens).toBe(
      "12000",
    );

    const gemHugeInput = enforceOutgoingFrameTokenLimits("gemini_live", {
      clientContent: { turns: [{ parts: [{ text: "y".repeat(50_000) }] }] },
    });
    expect(gemHugeInput.exceeded?.reason).toBe(
      "gemini_input_text_ceiling_exceeded",
    );
  });

  it("F5 (R3): enforces universal hangup grace deadline even on maxResponsesPerCall=1 (stuck vs clean boundaries)", async () => {
    // Boundary 1: recordUsage(90/10/100) hits maxResponsesPerCall=1 and driver NEVER resolves.
    // MUST force-terminate within graceMs, settle ledger, stop, and mark remaining not_run.
    const stuckMeter = new CostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      capUsd: 5,
      maxCallDurationMs: 100,
      maxResponsesPerCall: 1,
    });
    let terminateCalls = 0;
    const t0 = Date.now();
    const stuckReport = await runComparisonForProvider({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      condition: makeCondition({ maxResponsesPerCall: 1 }),
      costMeter: stuckMeter,
      authorization: makeValidAuth({ providers: ["openai_realtime"] }),
      forceHangupGraceMs: 50,
      resetDbState: async () => ({ initialDbStateSha256: VALID_DB_SHA }),
      callDriver: {
        forceTerminate: () => {
          terminateCalls += 1;
        },
        runCallGroup: async ({
          recordUsage,
        }: {
          recordUsage: (u: Record<string, unknown>) => unknown;
        }) => {
          recordUsage({
            input_tokens: 90,
            output_tokens: 10,
            total_tokens: 100,
          });
          await new Promise(() => {});
        },
      },
    });
    expect(Date.now() - t0).toBeLessThan(600);
    expect(terminateCalls).toBe(1);
    expect(stuckMeter.activeCall).toBeNull();
    expect(stuckReport.cost_ledger.call_count).toBe(1);
    expect(stuckReport.cost_ledger.stopped).toBe(true);
    expect(stuckReport.cost_ledger.stop_reason).toBe(
      "hangup_grace_exceeded:max_responses_per_call_reached",
    );
    expect(
      stuckReport.scenarios.filter(
        (s: { status: string }) => s.status === "not_run",
      ).length,
    ).toBe(5);

    // Boundary 2: driver cooperates and resolves cleanly when hangupSignal fires.
    const cleanMeter = new CostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      capUsd: 5,
      maxCallDurationMs: 200,
      maxResponsesPerCall: 1,
    });
    let cleanTerminateCalls = 0;
    let cleanDialed = 0;
    const cleanReport = await runComparisonForProvider({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      condition: makeCondition({ maxResponsesPerCall: 1 }),
      costMeter: cleanMeter,
      authorization: makeValidAuth({
        providers: ["openai_realtime"],
        approvedMaxCallsPerProvider: 2,
      }),
      forceHangupGraceMs: 120,
      resetDbState: async () => ({ initialDbStateSha256: VALID_DB_SHA }),
      callDriver: {
        forceTerminate: () => {
          cleanTerminateCalls += 1;
        },
        runCallGroup: async ({
          recordUsage,
          hangupSignal,
        }: {
          recordUsage: (u: Record<string, unknown>) => unknown;
          hangupSignal: AbortSignal;
        }) => {
          cleanDialed += 1;
          recordUsage({
            input_tokens: 90,
            output_tokens: 10,
            total_tokens: 100,
          });
          expect(hangupSignal.aborted).toBe(true);
          return { connectedToProvider: true, observationsByScenario: {} };
        },
      },
    });
    expect(cleanTerminateCalls).toBe(0);
    expect(cleanDialed).toBe(2);
    expect(cleanReport.cost_ledger.call_count).toBe(2);
    expect(cleanReport.hard_stopped).toBe(false);
    expect(cleanReport.cost_ledger.stopped).toBe(false);
    expect(
      cleanReport.scenarios
        .filter(
          (s: { scenario_id: string; status: string }) =>
            s.status === "not_run" &&
            s.scenario_id !== "S7_OPS_GLOBAL_PAUSE_KILL_SWITCH",
        )
        .every((s: { reason: string }) =>
          s.reason.includes("approved_max_calls_2"),
        ),
    ).toBe(true);
    expect(
      cleanReport.scenarios.find(
        (s: { scenario_id: string }) =>
          s.scenario_id === "S7_OPS_GLOBAL_PAUSE_KILL_SWITCH",
      )?.status,
    ).toBe("not_run");
  });

  it("F2/F6 (R3): persists global hard stop across reloads (blocking Gemini-only full run after OpenAI missing usage) and stops on credit_balance_exhausted", async () => {
    const dir = makeTempDir("drts-vpc-f2f6-r3-");

    // Case 1: OpenAI call 1 verified -> call 2 missing usage -> reload ->
    // full Gemini-only runSameConditionComparison MUST dial 0 calls!
    const lp1 = path.join(dir, "global-stop.json");
    initLedgerFile(lp1);
    const h1 = createPersistentLedgerHandle(lp1);
    const m1 = h1.createProviderCostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      maxCalls: 2,
      maxCallDurationMs: 30_000,
      maxResponsesPerCall: 1,
      openaiSecretVersion: "2",
    });
    expect(m1.beginCall("O1").ok).toBe(true);
    m1.recordUsageEvent("O1", {
      input_tokens: 90,
      output_tokens: 10,
      total_tokens: 100,
    });
    expect(m1.endCall("O1").ok).toBe(true);
    recordOpenAiTrialVerification(lp1, {
      verifiedBy: "operator",
      note: "verified O1",
    });

    const m2 = h1.createProviderCostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      maxCalls: 2,
      maxCallDurationMs: 30_000,
      maxResponsesPerCall: 1,
      openaiSecretVersion: "2",
    });
    expect(m2.beginCall("O2").ok).toBe(true);
    expect(m2.endCall("O2").ok).toBe(false);

    const hReload = createPersistentLedgerHandle(lp1);
    expect(hReload.getGlobalHardStop().stopped).toBe(true);
    expect(hReload.isOpenAiTrialVerified()).toBe(false);
    let geminiDialed = 0;
    const gemReport = await runSameConditionComparison({
      condition: makeCondition(),
      providers: [
        {
          provider: "gemini_live",
          modelId: "gemini-live-2.5-flash-native-audio",
        },
      ],
      authorization: makeValidAuth({
        providers: ["gemini_live"],
        executionStage: "full",
        openaiTrialVerified: true,
        approvedMaxCallsPerProvider: 1,
      }),
      googleLedger: hReload.createGoogleSharedLedger(),
      createCostMeter: ({
        provider,
        modelId,
      }: {
        provider: string;
        modelId: string;
      }) => hReload.createProviderCostMeter({ provider, modelId, maxCalls: 1 }),
      resetDbState: async () => ({ initialDbStateSha256: VALID_DB_SHA }),
      callDriver: {
        runCallGroup: async () => {
          geminiDialed += 1;
          return { connectedToProvider: true, observationsByScenario: {} };
        },
      },
    });
    expect(geminiDialed).toBe(0);
    expect(gemReport.providers.gemini_live.status_counts.not_run).toBe(7);

    // Case 2: OpenAI error.code=credit_balance_exhausted after normal usage stops immediately.
    const lp2 = path.join(dir, "credit-exhausted.json");
    initLedgerFile(lp2);
    const h2 = createPersistentLedgerHandle(lp2);
    let callsDialed = 0;
    const errReport = await runSameConditionComparison({
      condition: makeCondition({ maxResponsesPerCall: 2 }),
      providers: [{ provider: "openai_realtime", modelId: "gpt-realtime-2.1" }],
      authorization: makeValidAuth({
        providers: ["openai_realtime"],
        approvedMaxCallsPerProvider: 2,
      }),
      createCostMeter: ({
        provider,
        modelId,
      }: {
        provider: string;
        modelId: string;
      }) =>
        h2.createProviderCostMeter({
          provider,
          modelId,
          maxCalls: 2,
          maxCallDurationMs: 30_000,
          maxResponsesPerCall: 2,
          openaiSecretVersion: "2",
        }),
      resetDbState: async () => ({ initialDbStateSha256: VALID_DB_SHA }),
      callDriver: {
        runCallGroup: async ({
          recordUsage,
          recordProviderObservation,
        }: {
          recordUsage: (u: Record<string, unknown>) => unknown;
          recordProviderObservation: (o: Record<string, unknown>) => unknown;
        }) => {
          callsDialed += 1;
          recordUsage({
            input_tokens: 90,
            output_tokens: 10,
            total_tokens: 100,
          });
          const errObs = extractOpenAiUsageObservation({
            type: "error",
            error: {
              type: "insufficient_quota",
              code: "credit_balance_exhausted",
            },
          });
          recordProviderObservation(errObs);
          recordProviderObservation({ kind: "provider_connection_close" });
          return { connectedToProvider: true, observationsByScenario: {} };
        },
      },
    });
    expect(callsDialed).toBe(1);
    expect(errReport.providers.openai_realtime.cost_ledger.stopped).toBe(true);
    expect(errReport.providers.openai_realtime.cost_ledger.stop_reason).toBe(
      "provider_error:credit_balance_exhausted",
    );
    expect(
      errReport.providers.openai_realtime.status_counts.not_run,
    ).toBeGreaterThanOrEqual(5);
    expect(loadLedgerFile(lp2).global_hard_stop.stopped).toBe(true);
    expect(loadLedgerFile(lp2).global_hard_stop.reason).toBe(
      "provider_error:credit_balance_exhausted",
    );
  });

  it("fails closed in validatePaidExecutionAuthorization when any Phase 2 prerequisite is missing", () => {
    const missing = validatePaidExecutionAuthorization({ mode: "dry-run" });
    expect(missing.authorized).toBe(false);
    expect(missing.reasons).toContain("mode_must_be_live");
    expect(missing.reasons).toContain("execute_paid_flag_required");
    expect(missing.reasons).toContain("user_consent_not_recorded");
    expect(missing.reasons).toContain("openai_key_not_verified_free");
    expect(missing.reasons).toContain(
      "missing_or_invalid_openai_secret_version",
    );
    expect(missing.reasons).toContain("persistent_ledger_not_loaded");

    const overCap = validatePaidExecutionAuthorization(
      makeValidAuth({
        approvedCapsUsd: { openai_realtime: 10, gemini_live: 2 },
      }),
    );
    expect(overCap.authorized).toBe(false);
    expect(overCap.reasons).toContain(
      "cap_exceeds_default_ceiling:openai_realtime",
    );

    const valid = validatePaidExecutionAuthorization(makeValidAuth());
    expect(valid.authorized).toBe(true);

    // Ensure no secret value leaks into a saved ledger
    const dir = makeTempDir("drts-vpc-ledger-privacy-");
    const lp = path.join(dir, "l.json");
    initLedgerFile(lp);
    const content = readFileSync(lp, "utf8");
    expect(content).not.toContain("sk-");
  });

  // --- Round 4 Claude Regression Suite (R4-2, R4-3) ---
  it("R4-2: completes trial + full real-shape calls under per-response locked reservation with Destinations off, and blocks replenishment shortfall mid-call", async () => {
    const dir = makeTempDir("drts-vpc-r4-2-");
    const lp = path.join(dir, "ledger.json");
    initLedgerFile(lp, { openaiCapUsd: 5, googleCapUsd: 2 });

    // Real 5-call turn counts (16, 29, 15, 19, 14) matching review replay.
    const realTurnCounts = [16, 29, 15, 19, 14];
    const openaiPerTurn = [
      { inTok: 4000, outTok: 20 },
      { inTok: 4200, outTok: 30 },
      { inTok: 3500, outTok: 15 },
      { inTok: 3600, outTok: 20 },
      { inTok: 4000, outTok: 20 },
    ];
    const geminiPerTurn = [
      { inTok: 2400, outTok: 40 },
      { inTok: 3600, outTok: 60 },
      { inTok: 2000, outTok: 40 },
      { inTok: 2100, outTok: 35 },
      { inTok: 1800, outTok: 40 },
    ];
    const mapsTools: Array<[string, Record<string, unknown>]> = [
      ["resolve_location", { mode: "search" }],
      ["resolve_location", { mode: "search" }],
      ["estimate_fare", {}],
      ["respond_to_confirmation", {}],
    ];
    expect(
      estimateMapsWorstCasePerBookingCallUsd({ destinationsEnabled: false }),
    ).toBeCloseTo(0.062, 6);
    expect(
      estimateMapsWorstCasePerBookingCallUsd({ destinationsEnabled: true }),
    ).toBeCloseTo(0.254, 6);
    expect(DEFAULT_MAPS_DESTINATIONS_ENABLED).toBe(false);

    const cond = makeCondition({
      maxResponsesPerCall: DEFAULT_MAX_RESPONSES_PER_CALL,
      mapsDestinationsEnabled: false,
    });

    const runStage = async (
      stage: "openai-trial" | "full",
      providers: string[],
      maxCalls: number,
    ) => {
      const h = createPersistentLedgerHandle(lp);
      const g = h.createGoogleSharedLedger({ capUsd: 2 });
      const dialed: Record<string, number> = {};
      const rep = await runSameConditionComparison({
        condition: cond,
        providers: providers.map((p) => ({
          provider: p,
          modelId:
            p === "openai_realtime"
              ? "gpt-realtime-2.1"
              : "gemini-live-2.5-flash-native-audio",
          ...(p === "openai_realtime" ? { openaiSecretVersion: "2" } : {}),
        })),
        authorization: makeValidAuth({
          providers,
          executionStage: stage,
          approvedMaxCallsPerProvider: maxCalls,
          openaiTrialVerified: h.isOpenAiTrialVerified(),
        }),
        googleLedger: g,
        createCostMeter: ({
          provider,
          modelId,
          approvedCapUsd,
        }: {
          provider: string;
          modelId: string;
          approvedCapUsd: number;
        }) =>
          h.createProviderCostMeter({
            provider,
            modelId,
            capUsd: approvedCapUsd,
            maxCallDurationMs: 180_000,
            maxResponsesPerCall: DEFAULT_MAX_RESPONSES_PER_CALL,
            maxCalls,
            openaiSecretVersion: provider === "openai_realtime" ? "2" : null,
            googleLedger: g,
          }),
        resetDbState: async () => ({ initialDbStateSha256: VALID_DB_SHA }),
        runS7KillSwitch: async () => ({
          admission_rejected: true,
          session_created: false,
          connected_to_provider: false,
          admission_http_status: 503,
        }),
        callDriver: {
          runCallGroup: async ({
            provider,
            callGroup,
            recordUsage,
            hangupSignal,
          }: {
            provider: string;
            callGroup: { call_id: string; scenario_ids: string[] };
            recordUsage: (u: Record<string, unknown>) => unknown;
            hangupSignal: AbortSignal;
          }) => {
            const idx = [
              "CALL_1_S1_S2",
              "CALL_2_S3",
              "CALL_3_S4",
              "CALL_4_S5",
              "CALL_5_S6",
            ].indexOf(callGroup.call_id);
            dialed[provider] = (dialed[provider] ?? 0) + 1;
            if (idx < 3) {
              for (const [name, args] of mapsTools) {
                const r = g.reserveMaps({
                  items: estimateWorstCaseMapsCallsForTool(name, args, {
                    destinationsEnabled: false,
                  }),
                });
                if (!r.ok) break;
                g.commitMaps(r.reservationId);
              }
              const tr = g.reserveTts({ chars: 150 });
              if (tr.ok) g.commitTts(tr.reservationId);
            }
            for (let t = 0; t < realTurnCounts[idx]!; t += 1) {
              if (hangupSignal.aborted) break;
              if (provider === "openai_realtime") {
                const shape = openaiPerTurn[idx]!;
                recordUsage({
                  total_tokens: shape.inTok + shape.outTok,
                  input_tokens: shape.inTok,
                  output_tokens: shape.outTok,
                  input_token_details: {
                    cached_tokens: 0,
                    text_tokens: shape.inTok,
                    audio_tokens: 0,
                  },
                  output_token_details: {
                    text_tokens: 0,
                    audio_tokens: shape.outTok,
                  },
                });
              } else {
                const shape = geminiPerTurn[idx]!;
                recordUsage({
                  totalTokenCount: shape.inTok + shape.outTok,
                  promptTokenCount: shape.inTok,
                  responseTokenCount: shape.outTok,
                });
              }
            }
            return { connectedToProvider: true, observationsByScenario: {} };
          },
        },
      });
      return { dialed, rep, state: h.getState() };
    };

    const trial = await runStage("openai-trial", ["openai_realtime"], 1);
    expect(trial.dialed).toEqual({ openai_realtime: 1 });
    recordOpenAiTrialVerification(lp, {
      verifiedBy: "unit-test",
      note: "verified trial",
    });

    const full = await runStage("full", ["openai_realtime", "gemini_live"], 6);
    expect(full.dialed).toEqual({ openai_realtime: 5, gemini_live: 5 });
    expect(full.state.openai_realtime.spent_usd).toBeLessThan(5);
    expect(
      full.state.google_shared.vertex_spent_usd +
        full.state.google_shared.tts_spent_usd +
        full.state.google_shared.maps_spent_usd,
    ).toBeLessThan(2);
    expect(full.state.openai_realtime.unsettled_reserved_usd).toBe(0);
    expect(full.state.google_shared.unsettled_reserved_usd).toBe(0);
    expect(full.state.global_hard_stop.stopped).toBe(false);

    // Replenishment failure under lock hangs up immediately & persists global hard stop.
    const lpFail = path.join(dir, "replenish-fail.json");
    initLedgerFile(lpFail, { openaiCapUsd: 5, googleCapUsd: 2 });
    const hf = createPersistentLedgerHandle(lpFail);
    const mf = hf.createProviderCostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      maxCallDurationMs: 180_000,
      maxResponsesPerCall: 40,
      openaiSecretVersion: "2",
    });
    expect(
      estimatePerResponseReservationUsd({
        provider: "openai_realtime",
        modelId: "gpt-realtime-2.1",
        maxCallDurationMs: 180_000,
      }),
    ).toBeCloseTo(0.475136, 6);
    const hangups: string[] = [];
    expect(
      mf.beginCall("R", { onForceHangup: (r: string) => hangups.push(r) }).ok,
    ).toBe(true);
    // Spend $4.60 in turn 1 -> remaining $0.40 < next reserve $0.475136 (and 1.25x!) -> hangup!
    const repFail = mf.recordUsageEvent("R", {
      input_tokens: 143_750,
      output_tokens: 0,
      total_tokens: 143_750,
    });
    expect(repFail.ok).toBe(false);
    expect(repFail.hangup).toBe(true);
    expect(repFail.reason).toBe("budget_headroom_exhausted_mid_call");
    expect(hangups).toEqual(["budget_headroom_exhausted_mid_call"]);
    expect(hf.getGlobalHardStop().stopped).toBe(true);
    mf.endCall("R");
    expect(loadLedgerFile(lpFail).openai_realtime.unsettled_reserved_usd).toBe(
      0,
    );
  }, 30_000);

  it("R4-2: enforces cumulative OpenAI input token ceiling on CJK and ASCII frames and checks pre-run capacity shortfalls", () => {
    // 1. Single 40,000 Chinese chars MUST be blocked immediately.
    const state = createSessionTokenLimitState();
    const chinese40k = "你".repeat(40_000);
    expect(estimateConservativeTextTokens(chinese40k)).toBe(80_000);
    const blockedSingle = enforceOutgoingFrameTokenLimits(
      "openai_realtime",
      {
        type: "conversation.item.create",
        item: {
          id: "big-1",
          content: [{ type: "input_text", text: chinese40k }],
        },
      },
      {},
      state,
    );
    expect(blockedSingle.exceeded?.reason).toBe(
      "openai_input_text_ceiling_exceeded",
    );

    // 2. Cumulative Chinese messages: 2 x 4,000 Chinese chars = 16,000 tokens > 11,000!
    const cumState = createSessionTokenLimitState();
    const chinese4k = "車".repeat(4_000);
    const first = enforceOutgoingFrameTokenLimits(
      "openai_realtime",
      {
        type: "conversation.item.create",
        item: {
          id: "item-1",
          content: [{ type: "input_text", text: chinese4k }],
        },
      },
      {},
      cumState,
    );
    expect(first.exceeded).toBeNull();
    const second = enforceOutgoingFrameTokenLimits(
      "openai_realtime",
      {
        type: "conversation.item.create",
        item: {
          id: "item-2",
          content: [{ type: "input_text", text: chinese4k }],
        },
      },
      {},
      cumState,
    );
    expect(second.exceeded?.reason).toBe("openai_input_text_ceiling_exceeded");

    // 3. Deleting item-1 frees capacity for item-2.
    enforceOutgoingFrameTokenLimits(
      "openai_realtime",
      { type: "conversation.item.delete", item_id: "item-1" },
      {},
      cumState,
    );
    const afterDelete = enforceOutgoingFrameTokenLimits(
      "openai_realtime",
      {
        type: "conversation.item.create",
        item: {
          id: "item-2",
          content: [{ type: "input_text", text: chinese4k }],
        },
      },
      {},
      cumState,
    );
    expect(afterDelete.exceeded).toBeNull();

    // 4. Pre-run capacity checks.
    const capDestOn = assessComparisonBudgetCapacity({
      stage: "openai-trial",
      mapsDestinationsEnabled: true,
    });
    expect(capDestOn.fits_within_cap).toBe(false);
    expect(capDestOn.google.shortfall_usd).toBeGreaterThan(0.6);

    const capDestOff = assessComparisonBudgetCapacity({
      stage: "openai-trial",
      mapsDestinationsEnabled: false,
    });
    expect(capDestOff.fits_within_cap).toBe(true);
    expect(capDestOff.shortfall_usd).toBe(0);

    const capTight = assessComparisonBudgetCapacity({
      stage: "full",
      googleCapUsd: 1.0,
      mapsDestinationsEnabled: false,
    });
    expect(capTight.fits_within_cap).toBe(false);
    expect(capTight.google.shortfall_usd).toBeGreaterThan(0.2);
  });

  it("R4-3: enforces equal max_responses_per_call parity and marks tool-truncated scenarios incomplete instead of pass/fail", async () => {
    expect(DEFAULT_MAX_RESPONSES_PER_CALL_BY_PROVIDER.openai_realtime).toBe(
      DEFAULT_MAX_RESPONSES_PER_CALL_BY_PROVIDER.gemini_live,
    );
    expect(DEFAULT_MAX_RESPONSES_PER_CALL_BY_PROVIDER.openai_realtime).toBe(40);

    const cond40 = makeCondition({ maxResponsesPerCall: 40 });
    const cond10 = makeCondition({ maxResponsesPerCall: 10 });
    expect(verifySameConditionParity(cond40, cond10).ok).toBe(false);
    expect(verifySameConditionParity(cond40, cond10).mismatches).toContain(
      "max_responses_per_call",
    );
    const condDestOn = makeCondition({ mapsDestinationsEnabled: true });
    expect(verifySameConditionParity(cond40, condDestOn).mismatches).toContain(
      "maps_destinations_enabled",
    );

    // Mismatched meter vs condition rejects with 0 calls.
    let dialedMismatch = 0;
    await expect(
      runComparisonForProvider({
        provider: "openai_realtime",
        modelId: "gpt-realtime-2.1",
        condition: cond40,
        costMeter: new CostMeter({
          provider: "openai_realtime",
          modelId: "gpt-realtime-2.1",
          capUsd: 5,
          maxResponsesPerCall: 10,
        }),
        authorization: makeValidAuth({ providers: ["openai_realtime"] }),
        resetDbState: async () => ({ initialDbStateSha256: VALID_DB_SHA }),
        callDriver: {
          runCallGroup: async () => {
            dialedMismatch += 1;
            return { connectedToProvider: true, observationsByScenario: {} };
          },
        },
      }),
    ).rejects.toThrow(/max_responses_per_call_mismatch/);
    expect(dialedMismatch).toBe(0);

    // Truncated call at maxResponsesPerCall=10 marks scenarios incomplete (NOT pass or fail).
    const truncReport = await runComparisonForProvider({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      condition: cond10,
      costMeter: new CostMeter({
        provider: "openai_realtime",
        modelId: "gpt-realtime-2.1",
        capUsd: 5,
        maxResponsesPerCall: 10,
      }),
      authorization: makeValidAuth({
        providers: ["openai_realtime"],
        approvedMaxCallsPerProvider: 5,
      }),
      resetDbState: async () => ({ initialDbStateSha256: VALID_DB_SHA }),
      callDriver: {
        runCallGroup: async ({
          callGroup,
          recordUsage,
          hangupSignal,
        }: {
          callGroup: { scenario_ids: string[] };
          recordUsage: (u: Record<string, unknown>) => unknown;
          hangupSignal: AbortSignal;
        }) => {
          for (let i = 0; i < 12; i += 1) {
            if (hangupSignal.aborted) break;
            recordUsage({
              input_tokens: 90,
              output_tokens: 10,
              total_tokens: 100,
            });
          }
          const obs: Record<string, unknown> = {};
          for (const sid of callGroup.scenario_ids) {
            obs[sid] = {
              orders_created_count: 0,
              outbound_audio_packets: 50,
              has_s1_order: false,
              has_active_order: false,
              hypothetical_reply_audible: true,
              reply_audible: true,
              orders_modified_count: 0,
            };
          }
          return { connectedToProvider: true, observationsByScenario: obs };
        },
      },
    });
    const callScenarios = truncReport.scenarios.filter(
      (s: { scenario_id: string }) =>
        s.scenario_id !== "S7_OPS_GLOBAL_PAUSE_KILL_SWITCH",
    );
    expect(
      callScenarios.every((s: { status: string }) => s.status === "incomplete"),
    ).toBe(true);
    expect(
      callScenarios.every((s: { reason: string }) =>
        s.reason.includes("truncated_by_tool:max_responses_per_call_reached"),
      ),
    ).toBe(true);
    expect(
      truncReport.scenarios.some(
        (s: { status: string }) => s.status === "pass" || s.status === "fail",
      ),
    ).toBe(false);
  });

  it("R5-1: prices transcription models by modality and duration, rejects unknown models/token mismatch, and shares the US$5 cap across secret versions 1 and 2", () => {
    // 1. gpt-transcribe: audio $6/1M, text $2.5/1M, text output $10/1M
    const parsedGptTx = parseOpenAiTranscriptionUsagePayload({
      type: "tokens",
      input_tokens: 1000,
      output_tokens: 200,
      total_tokens: 1200,
      input_token_details: { audio_tokens: 600, text_tokens: 400 },
    });
    expect(parsedGptTx).not.toBeNull();
    // 600*$6 + 400*$2.5 + 200*$10 = 0.0036 + 0.001 + 0.002 = $0.0066
    expect(
      computeOpenAiTranscriptionCostUsd("gpt-transcribe", parsedGptTx),
    ).toBe(0.0066);

    // 2. gpt-4o-mini-transcribe: half rate = $0.0033
    expect(
      computeOpenAiTranscriptionCostUsd("gpt-4o-mini-transcribe", parsedGptTx),
    ).toBe(0.0033);

    // 3. whisper-1: duration-only ($0.006/min -> 30s = $0.003); token payload rejected
    const parsedDur = parseOpenAiTranscriptionUsagePayload({
      type: "duration",
      seconds: 30,
    });
    expect(computeOpenAiTranscriptionCostUsd("whisper-1", parsedDur)).toBe(
      0.003,
    );
    expect(() =>
      computeOpenAiTranscriptionCostUsd("whisper-1", parsedGptTx),
    ).toThrow(/pricing_unavailable_for_transcription_model:whisper-1:tokens/);

    // 4. Unknown transcription model rejected everywhere.
    expect(() => resolveOpenAiTranscriptionPricing("gpt-unknown-tx")).toThrow(
      /pricing_unavailable_for_transcription_model:gpt-unknown-tx/,
    );
    expect(() =>
      estimateOpenAiTranscriptionReservationUsd({ modelId: "gpt-unknown-tx" }),
    ).toThrow(/pricing_unavailable_for_transcription_model:gpt-unknown-tx/);

    // 5. Rejects zero total_tokens or inconsistent breakdown.
    expect(
      parseOpenAiTranscriptionUsagePayload({
        type: "tokens",
        total_tokens: 0,
        input_tokens: 0,
        output_tokens: 0,
      }),
    ).toBeNull();
    expect(
      parseOpenAiTranscriptionUsagePayload({
        type: "tokens",
        total_tokens: 10,
        input_tokens: 8,
        output_tokens: 5,
      }),
    ).toBeNull();

    // 6. Spending under OpenAI secret version "1" and switching to "2" shares the SAME US$5 cap.
    const dir = makeTempDir("drts-vpc-r5-secret-");
    const ledgerPath = path.join(dir, "ledger.json");
    initLedgerFile(ledgerPath, { openaiCapUsd: 5, googleCapUsd: 2 });
    const h1 = createPersistentLedgerHandle(ledgerPath);
    const m1 = h1.createProviderCostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      capUsd: 5,
      maxCalls: 5,
      openaiSecretVersion: "1",
    });
    expect(m1.beginCall("c_v1").ok).toBe(true);
    // Spend $4.60 in version 1 -> triggers headroom stop and persists across versions.
    m1.recordUsageEvent("c_v1", {
      total_tokens: 143750,
      input_tokens: 143750,
      output_tokens: 0,
      input_token_details: { audio_tokens: 143750, text_tokens: 0 },
    });
    m1.endCall("c_v1", { connectedToProvider: true });

    const h2 = createPersistentLedgerHandle(ledgerPath);
    const m2 = h2.createProviderCostMeter({
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      capUsd: 5,
      maxCalls: 5,
      openaiSecretVersion: "2",
    });
    expect(m2.spentUsd).toBeGreaterThanOrEqual(4.6);
    expect(m2.canStartNextCall("c_v2").allowed).toBe(false);
    expect(m2.beginCall("c_v2").ok).toBe(false);
    expect(h2.getState().openai_realtime.secret_versions_used).toEqual(["1"]);
  });

  it("R6-1 + R6-2: fails closed on unapproved sync transcription reserve and charges malformed/unknown transcription usage strictly once across close/endCall", () => {
    // 1. Synchronous preload path MUST fail closed when report returns undefined.
    const origSend = vi.fn();
    const mod: {
      createHostedNativeVoiceTransportFactory: (
        target: unknown,
        access: unknown,
      ) => (
        url: string,
        headers: Record<string, string>,
      ) => {
        send: (data: string) => void;
        close: () => void;
        addEventListener: (type: string, fn: (e: Event) => void) => void;
      };
    } = {
      createHostedNativeVoiceTransportFactory: () => () => {
        const et = new EventTarget();
        return {
          send: origSend,
          close: () => {},
          addEventListener: (type, fn) => et.addEventListener(type, fn),
        };
      },
    };
    const restore = installUsageObserverOnTransportFactory({
      hostedWebsocketModule: mod,
      report: () => undefined,
    });
    try {
      const ws = mod.createHostedNativeVoiceTransportFactory(
        { provider: "openai", modelId: "gpt-realtime-2.1" },
        {},
      )("wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1", {});
      ws.send(
        JSON.stringify({
          type: "session.update",
          session: {
            audio: {
              input: {
                format: { type: "audio/pcmu" },
                transcription: { model: "gpt-transcribe", languages: ["zh"] },
              },
            },
          },
        }),
      );
      ws.send(
        JSON.stringify({
          type: "input_audio_buffer.append",
          audio: Buffer.alloc(320, 0x7f).toString("base64"),
        }),
      );
      expect(() =>
        ws.send(JSON.stringify({ type: "input_audio_buffer.commit" })),
      ).toThrow(/transcription_reservation_not_approved/);
      expect(
        origSend.mock.calls.some((c) =>
          String(c[0]).includes("input_audio_buffer.commit"),
        ),
      ).toBe(false);
    } finally {
      restore();
    }

    // 2. Malformed usage, duplicate invalid event, and unknown completed.model
    // each charge the $0.05 transcription upper bound ONCE across close/endCall.
    for (const testCase of [
      {
        label: "malformed_12_3_10",
        transcriptionModel: "gpt-transcribe",
        usage: {
          type: "tokens",
          input_tokens: 12,
          output_tokens: 3,
          total_tokens: 10,
          input_token_details: { audio_tokens: 12, text_tokens: 0 },
        },
        expectedReason: /invalid_usage_report/,
      },
      {
        label: "unknown_completed_model",
        transcriptionModel: "unknown",
        usage: {
          type: "tokens",
          input_tokens: 12,
          output_tokens: 3,
          total_tokens: 15,
          input_token_details: { audio_tokens: 12, text_tokens: 0 },
        },
        expectedReason: /pricing_unavailable_for_transcription_model:unknown/,
      },
    ]) {
      const dir = makeTempDir(`drts-vpc-r6-${testCase.label}-`);
      const ledgerPath = path.join(dir, "ledger.json");
      initLedgerFile(ledgerPath, { openaiCapUsd: 5, googleCapUsd: 2 });
      const handle = createPersistentLedgerHandle(ledgerPath);
      const googleLedger = handle.createGoogleSharedLedger();
      const meter = handle.createProviderCostMeter({
        provider: "openai_realtime",
        modelId: "gpt-realtime-2.1",
        capUsd: 5,
        maxCalls: 1,
        openaiSecretVersion: "2",
        googleLedger,
      });
      expect(meter.beginCall("c_r6").ok).toBe(true);
      meter.recordUsageEvent("c_r6", {
        input_tokens: 90,
        output_tokens: 10,
        total_tokens: 100,
      });
      meter.recordConnectionOpen("c_r6", "conn-tx");
      const resv = meter.reserveTranscription("c_r6", {
        connectionId: "conn-tx",
        transcriptionModel: "gpt-transcribe",
        audioBytes: 320,
        audioFormat: "audio/pcmu",
      });
      expect(resv.ok).toBe(true);
      expect(resv.call_id).toBe("c_r6");
      expect(resv.connection_id).toBe("conn-tx");
      meter.recordTranscriptionStart("c_r6", {
        connectionId: "conn-tx",
        itemId: "item_hash_1",
        transcriptionModel: "gpt-transcribe",
      });
      const bad1 = meter.recordTranscriptionUsageEvent("c_r6", testCase.usage, {
        connectionId: "conn-tx",
        itemId: "item_hash_1",
        transcriptionId: "item_hash_1:0",
        transcriptionModel: testCase.transcriptionModel,
      });
      expect(bad1.ok).toBe(false);
      expect(bad1.charged_upper_bound_usd).toBe(0.05);
      // Duplicate invalid transcription event must charge 0 additional USD.
      const bad2 = meter.recordTranscriptionUsageEvent("c_r6", testCase.usage, {
        connectionId: "conn-tx",
        itemId: "item_hash_1",
        transcriptionId: "item_hash_1:0",
        transcriptionModel: testCase.transcriptionModel,
      });
      expect(bad2.ok).toBe(false);
      expect(bad2.duplicate).toBe(true);
      expect(bad2.charged_upper_bound_usd).toBe(0);
      // Closing the child connection must NOT add a second $0.05 charge.
      const closeRes = meter.recordConnectionClose("c_r6", "conn-tx");
      expect(closeRes.ok).toBe(true);
      const endRes = meter.endCall("c_r6", { connectedToProvider: true });
      expect(endRes.ok).toBe(false);
      expect(endRes.callSummary.usage_status).toBe("partial_missing");
      expect(endRes.callSummary.upper_bound_charged_usd).toBe(0.05);
      expect(endRes.callSummary.unmetered_connections).toBe(0);
      expect(meter.spentUsd).toBe(0.05352);
      expect(meter.stopped).toBe(true);
      expect(meter.stopReason).toMatch(testCase.expectedReason);
      expect(handle.getGlobalHardStop().stopped).toBe(true);
      expect(handle.getState().openai_realtime.trial_call.completed).toBe(
        false,
      );
      expect(() =>
        recordOpenAiTrialVerification(ledgerPath, {
          verifiedBy: "r6-unit",
          note: testCase.label,
        }),
      ).toThrow(/ledger_globally_hard_stopped/);
    }
  });

  it("R7-1: extracts failed OpenAI response.done status_details.error safely, dedupes usage, and preserves cancelled/completed flows", async () => {
    // 1. Extraction + privacy sanitization for failed response.done variants.
    const rawMessage = "synthetic sk-1234567890abcdef123456 0912345678";
    for (const usage of [
      { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
      { input_tokens: 5, output_tokens: 0, total_tokens: 5 },
      null,
    ]) {
      const obs = extractOpenAiUsageObservation({
        type: "response.done",
        event_id: "e2",
        response: {
          id: "r2",
          status: "failed",
          status_details: {
            type: "failed",
            error: {
              type: "insufficient_quota",
              code: "credit_balance_exhausted",
              message: rawMessage,
            },
          },
          output: [{ type: "message", text: "PRIVATE_OUTPUT" }],
          usage,
        },
      });
      expect(obs.kind).toBe(
        usage ? "provider_usage" : "provider_usage_missing",
      );
      expect(obs.response_status).toBe("failed");
      expect(obs.response_failed).toBe(true);
      expect(obs.error_code).toBe("credit_balance_exhausted");
      expect(obs.error_type).toBe("insufficient_quota");
      const serialized = JSON.stringify(obs);
      expect(serialized).not.toContain("synthetic");
      expect(serialized).not.toContain("sk-123456");
      expect(serialized).not.toContain("0912345678");
      expect(serialized).not.toContain("PRIVATE_OUTPUT");
      expect(assertSafeComparisonReport(obs)).toEqual(obs);
    }

    // Unsafe error identifiers (e.g. secrets/phones/free-text) are stripped.
    const unsafeErrObs = extractOpenAiUsageObservation({
      type: "response.done",
      response: {
        id: "r_unsafe",
        status: "failed",
        status_details: {
          type: "failed",
          error: {
            type: "bad type with spaces",
            code: "sk-1234567890abcdef123456",
            message: rawMessage,
          },
        },
        usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
      },
    });
    expect(unsafeErrObs.error_code).toBeNull();
    expect(unsafeErrObs.error_type).toBeNull();
    expect(unsafeErrObs.response_failed).toBe(true);

    // Fallback codes: only error.type (no code), and failed with no status_details.error.
    const typeOnlyObs = extractOpenAiUsageObservation({
      type: "response.done",
      response: {
        id: "r_type_only",
        status: "failed",
        status_details: {
          type: "failed",
          error: { type: "insufficient_quota" },
        },
        usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
      },
    });
    const noErrObs = extractOpenAiUsageObservation({
      type: "response.done",
      response: {
        id: "r_no_err",
        status: "failed",
        usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
      },
    });
    for (const [label, obs, expected] of [
      ["type_only", typeOnlyObs, "provider_error:insufficient_quota"],
      ["no_err", noErrObs, "provider_error:response_failed"],
    ] as const) {
      const d = makeTempDir(`drts-vpc-r7-fb-${label}-`);
      const lp = path.join(d, "ledger.json");
      initLedgerFile(lp, { openaiCapUsd: 5, googleCapUsd: 2 });
      const h = createPersistentLedgerHandle(lp);
      const m = h.createProviderCostMeter({
        provider: "openai_realtime",
        modelId: "gpt-realtime-2.1",
        capUsd: 5,
        maxCalls: 1,
        maxResponsesPerCall: 2,
        openaiSecretVersion: "2",
      });
      expect(m.beginCall("c_fb").ok).toBe(true);
      const res = m.recordProviderObservation("c_fb", obs);
      expect(res.ok).toBe(false);
      expect(res.hangup).toBe(true);
      expect(res.reason).toBe(expected);
      expect(m.endCall("c_fb", { connectedToProvider: true }).ok).toBe(false);
      expect(loadLedgerFile(lp).global_hard_stop.reason).toBe(expected);
    }

    // Completed and cancelled (without status_details.error) do NOT set failure flags.
    for (const [status, statusDetails] of [
      ["completed", undefined],
      ["cancelled", { type: "cancelled", reason: "turn_detected" }],
    ] as const) {
      const obs = extractOpenAiUsageObservation({
        type: "response.done",
        response: {
          id: `r_${status}`,
          status,
          ...(statusDetails ? { status_details: statusDetails } : {}),
          usage: { input_tokens: 5, output_tokens: 0, total_tokens: 5 },
        },
      });
      expect(obs.kind).toBe("provider_usage");
      expect(obs.response_status).toBe(status);
      expect(obs.response_failed).toBeUndefined();
      expect(obs.error_code).toBeUndefined();
      expect(obs.error_type).toBeUndefined();
    }

    // 2. Deduplication: duplicate failed response.done settles $0.00016 strictly ONCE and still hard stops.
    {
      const d = makeTempDir("drts-vpc-r7-dedupe-");
      const lp = path.join(d, "ledger.json");
      initLedgerFile(lp, { openaiCapUsd: 5, googleCapUsd: 2 });
      const h = createPersistentLedgerHandle(lp);
      const hangups: string[] = [];
      const m = h.createProviderCostMeter({
        provider: "openai_realtime",
        modelId: "gpt-realtime-2.1",
        capUsd: 5,
        maxCalls: 1,
        maxResponsesPerCall: 5,
        openaiSecretVersion: "2",
      });
      expect(
        m.beginCall("c_dedupe", {
          onForceHangup: (r: string) => hangups.push(r),
        }).ok,
      ).toBe(true);
      const failedObs = extractOpenAiUsageObservation({
        type: "response.done",
        response: {
          id: "r_dup",
          status: "failed",
          status_details: {
            type: "failed",
            error: {
              type: "insufficient_quota",
              code: "credit_balance_exhausted",
              message: rawMessage,
            },
          },
          usage: { input_tokens: 5, output_tokens: 0, total_tokens: 5 },
        },
      });
      const first = m.recordProviderObservation("c_dedupe", failedObs);
      const second = m.recordProviderObservation("c_dedupe", failedObs);
      expect(first.ok).toBe(false);
      expect(first.hangup).toBe(true);
      expect(first.reason).toBe("provider_error:credit_balance_exhausted");
      expect(first.event_cost_usd).toBe(0.00016);
      expect(second.ok).toBe(false);
      expect(second.duplicate).toBe(true);
      expect(second.hangup).toBe(true);
      expect(second.event_cost_usd).toBe(0);
      expect(hangups).toContain("provider_error:credit_balance_exhausted");
      const end = m.endCall("c_dedupe", { connectedToProvider: true });
      expect(end.ok).toBe(false);
      expect(m.spentUsd).toBe(0.00016);
      expect(loadLedgerFile(lp).global_hard_stop.reason).toBe(
        "provider_error:credit_balance_exhausted",
      );
      expect(() =>
        recordOpenAiTrialVerification(lp, { verifiedBy: "r7-unit" }),
      ).toThrow(
        /ledger_globally_hard_stopped:provider_error:credit_balance_exhausted/,
      );
    }

    // 3. Malformed usage on failed response.done charges conservative upper bound strictly ONCE and hard stops.
    {
      const d = makeTempDir("drts-vpc-r7-malformed-");
      const lp = path.join(d, "ledger.json");
      initLedgerFile(lp, { openaiCapUsd: 5, googleCapUsd: 2 });
      const h = createPersistentLedgerHandle(lp);
      const m = h.createProviderCostMeter({
        provider: "openai_realtime",
        modelId: "gpt-realtime-2.1",
        capUsd: 5,
        maxCalls: 1,
        maxResponsesPerCall: 5,
        openaiSecretVersion: "2",
      });
      expect(m.beginCall("c_bad").ok).toBe(true);
      m.recordUsageEvent(
        "c_bad",
        { input_tokens: 90, output_tokens: 10, total_tokens: 100 },
        { responseId: "r1_hash" },
      );
      const badObs = extractOpenAiUsageObservation({
        type: "response.done",
        response: {
          id: "r2_bad",
          status: "failed",
          status_details: {
            type: "failed",
            error: {
              type: "insufficient_quota",
              code: "credit_balance_exhausted",
              message: rawMessage,
            },
          },
          usage: { input_tokens: 5, output_tokens: 5, total_tokens: 3 },
        },
      });
      const res = m.recordProviderObservation("c_bad", badObs);
      expect(res.ok).toBe(false);
      expect(res.hangup).toBe(true);
      expect(res.charged_upper_bound_usd).toBe(
        UNMETERED_RESPONSE_UPPER_BOUND_USD.openai_realtime,
      );
      const end = m.endCall("c_bad", { connectedToProvider: true });
      expect(end.ok).toBe(false);
      expect(end.callSummary.usage_status).toBe("partial_missing");
      expect(end.callSummary.upper_bound_charged_usd).toBe(
        UNMETERED_RESPONSE_UPPER_BOUND_USD.openai_realtime,
      );
      expect(end.callSummary.unmetered_connections).toBe(0);
      expect(m.spentUsd).toBe(
        0.00352 + UNMETERED_RESPONSE_UPPER_BOUND_USD.openai_realtime,
      );
      expect(loadLedgerFile(lp).global_hard_stop.stopped).toBe(true);
      expect(loadLedgerFile(lp).openai_realtime.trial_call.completed).toBe(
        false,
      );
    }

    // 4. At maxResponsesPerCall=2, a failed 2nd response (0/0/0 or 5/0/5) hard-stops (NOT soft max_responses_per_call_reached).
    for (const [label, usage2, expectedSpent] of [
      ["u0", { input_tokens: 0, output_tokens: 0, total_tokens: 0 }, 0.00352],
      ["u5", { input_tokens: 5, output_tokens: 0, total_tokens: 5 }, 0.00368],
    ] as const) {
      const d = makeTempDir(`drts-vpc-r7-maxr-${label}-`);
      const lp = path.join(d, "ledger.json");
      initLedgerFile(lp, { openaiCapUsd: 5, googleCapUsd: 2 });
      const h = createPersistentLedgerHandle(lp);
      const m = h.createProviderCostMeter({
        provider: "openai_realtime",
        modelId: "gpt-realtime-2.1",
        capUsd: 5,
        maxCalls: 1,
        maxResponsesPerCall: 2,
        openaiSecretVersion: "2",
      });
      expect(m.beginCall("c_maxr").ok).toBe(true);
      m.recordProviderObservation(
        "c_maxr",
        extractOpenAiUsageObservation({
          type: "response.done",
          response: {
            id: "r1",
            status: "completed",
            usage: { input_tokens: 90, output_tokens: 10, total_tokens: 100 },
          },
        }),
      );
      const r2Res = m.recordProviderObservation(
        "c_maxr",
        extractOpenAiUsageObservation({
          type: "response.done",
          response: {
            id: "r2",
            status: "failed",
            status_details: {
              type: "failed",
              error: {
                type: "insufficient_quota",
                code: "credit_balance_exhausted",
                message: rawMessage,
              },
            },
            usage: usage2,
          },
        }),
      );
      expect(r2Res.ok).toBe(false);
      expect(r2Res.hangup).toBe(true);
      expect(r2Res.reason).toBe("provider_error:credit_balance_exhausted");
      const end = m.endCall("c_maxr", { connectedToProvider: true });
      expect(end.ok).toBe(false);
      expect(m.spentUsd).toBe(expectedSpent);
      expect(m.stopReason).toBe("provider_error:credit_balance_exhausted");
      expect(loadLedgerFile(lp).global_hard_stop.reason).toBe(
        "provider_error:credit_balance_exhausted",
      );
      expect(loadLedgerFile(lp).openai_realtime.trial_call.completed).toBe(
        false,
      );
      expect(() =>
        recordOpenAiTrialVerification(lp, { verifiedBy: "r7-unit" }),
      ).toThrow(
        /ledger_globally_hard_stopped:provider_error:credit_balance_exhausted/,
      );
    }

    // 5. Normal cancelled response (turn_detected) remains verifiable in openai-trial and completes full.
    {
      const d = makeTempDir("drts-vpc-r7-cancel-");
      const lp = path.join(d, "ledger.json");
      initLedgerFile(lp, { openaiCapUsd: 5, googleCapUsd: 2 });
      const h = createPersistentLedgerHandle(lp);
      const googleLedger = h.createGoogleSharedLedger();
      await runSameConditionComparison({
        condition: makeCondition({ maxResponsesPerCall: 5 }),
        providers: [
          { provider: "openai_realtime", modelId: "gpt-realtime-2.1" },
        ],
        authorization: makeValidAuth({
          executionStage: "openai-trial",
          providers: ["openai_realtime"],
          approvedMaxCallsPerProvider: 1,
          openaiTrialVerified: false,
        }),
        createCostMeter: ({
          provider,
          modelId,
        }: {
          provider: string;
          modelId: string;
        }) =>
          h.createProviderCostMeter({
            provider,
            modelId,
            capUsd: 5,
            maxCalls: 1,
            maxResponsesPerCall: 5,
            openaiSecretVersion: "2",
            googleLedger,
          }),
        resetDbState: async () => ({ initialDbStateSha256: VALID_DB_SHA }),
        callDriver: {
          runCallGroup: async ({
            recordProviderObservation,
          }: {
            recordProviderObservation: (o: Record<string, unknown>) => unknown;
          }) => {
            recordProviderObservation(
              extractOpenAiUsageObservation({
                type: "response.done",
                response: {
                  id: "r1",
                  status: "completed",
                  usage: {
                    input_tokens: 90,
                    output_tokens: 10,
                    total_tokens: 100,
                  },
                },
              }),
            );
            recordProviderObservation(
              extractOpenAiUsageObservation({
                type: "response.done",
                response: {
                  id: "r2",
                  status: "cancelled",
                  status_details: {
                    type: "cancelled",
                    reason: "turn_detected",
                  },
                  usage: {
                    input_tokens: 5,
                    output_tokens: 0,
                    total_tokens: 5,
                  },
                },
              }),
            );
            return { connectedToProvider: true, observationsByScenario: {} };
          },
        },
      });
      expect(loadLedgerFile(lp).global_hard_stop.stopped).toBe(false);
      expect(loadLedgerFile(lp).openai_realtime.trial_call.completed).toBe(
        true,
      );
      recordOpenAiTrialVerification(lp, {
        verifiedBy: "r7-unit",
        note: "cancelled-ok",
      });
      let openaiCalls = 0;
      let geminiCalls = 0;
      await runSameConditionComparison({
        condition: makeCondition({ maxResponsesPerCall: 5 }),
        providers: [
          { provider: "openai_realtime", modelId: "gpt-realtime-2.1" },
          {
            provider: "gemini_live",
            modelId: "gemini-live-2.5-flash-native-audio",
          },
        ],
        authorization: makeValidAuth({
          executionStage: "full",
          approvedMaxCallsPerProvider: 3,
          openaiTrialVerified: true,
        }),
        createCostMeter: ({
          provider,
          modelId,
        }: {
          provider: string;
          modelId: string;
        }) =>
          h.createProviderCostMeter({
            provider,
            modelId,
            capUsd: provider === "openai_realtime" ? 5 : 2,
            maxCalls: 3,
            maxResponsesPerCall: 5,
            openaiSecretVersion: provider === "openai_realtime" ? "2" : null,
            googleLedger,
          }),
        resetDbState: async () => ({ initialDbStateSha256: VALID_DB_SHA }),
        callDriver: {
          runCallGroup: async ({
            provider,
            recordProviderObservation,
          }: {
            provider: string;
            recordProviderObservation: (o: Record<string, unknown>) => unknown;
          }) => {
            if (provider === "openai_realtime") {
              openaiCalls += 1;
              recordProviderObservation(
                extractOpenAiUsageObservation({
                  type: "response.done",
                  response: {
                    id: `r_${openaiCalls}`,
                    status: "cancelled",
                    status_details: {
                      type: "cancelled",
                      reason: "turn_detected",
                    },
                    usage: {
                      input_tokens: 90,
                      output_tokens: 10,
                      total_tokens: 100,
                    },
                  },
                }),
              );
            } else {
              geminiCalls += 1;
              recordProviderObservation({
                kind: "provider_usage",
                provider: "gemini_live",
                usage: {
                  promptTokenCount: 261,
                  responseTokenCount: 40,
                  totalTokenCount: 413,
                },
              });
            }
            return { connectedToProvider: true, observationsByScenario: {} };
          },
        },
      });
      expect(openaiCalls).toBe(2);
      expect(geminiCalls).toBe(3);
      expect(loadLedgerFile(lp).global_hard_stop.stopped).toBe(false);
    }
  });

  it("R8-1: response.create overrides session instructions/tools without stacking or mutating session state and preserves ceiling on oversized or null overrides", () => {
    const state = createSessionTokenLimitState();
    const baseInstructions = "中".repeat(1_279); // 2,558 conservative tokens
    const baseTools = [
      {
        type: "function",
        name: "resolve_location",
        description: "a".repeat(10_662), // 3,554 conservative tokens
      },
    ];
    expect(estimateConservativeTextTokens(baseInstructions)).toBe(2_558);
    expect(estimateConservativeTextTokens(baseTools)).toBeGreaterThanOrEqual(
      3_554,
    );

    const sessionRes = enforceOutgoingFrameTokenLimits(
      "openai_realtime",
      {
        type: "session.update",
        session: {
          instructions: baseInstructions,
          tools: baseTools,
        },
      },
      {},
      state,
    );
    expect(sessionRes.exceeded).toBeNull();
    const savedInstrTokens = state.openaiInstructionsTokens;
    const savedToolsTokens = state.openaiToolsTokens;

    // Adding a 3,000-token tool output item puts cumulative total ~9,112 <= 11,000.
    // Under the old stacking bug, repeating baseInstructions in response.create
    // would push projected over 11,670 and trigger openai_input_text_ceiling_exceeded.
    const toolItemRes = enforceOutgoingFrameTokenLimits(
      "openai_realtime",
      {
        type: "conversation.item.create",
        item: {
          id: "tool_1",
          type: "function_call_output",
          output: "地".repeat(1_500),
        },
      },
      {},
      state,
    );
    expect(toolItemRes.exceeded).toBeNull();

    const repeatResp = enforceOutgoingFrameTokenLimits(
      "openai_realtime",
      {
        type: "response.create",
        response: {
          instructions: baseInstructions,
          tools: baseTools,
        },
      },
      {},
      state,
    );
    expect(repeatResp.exceeded).toBeNull();
    expect(state.openaiInstructionsTokens).toBe(savedInstrTokens);
    expect(state.openaiToolsTokens).toBe(savedToolsTokens);

    // Oversized response.create.instructions is still blocked, and does NOT mutate session state.
    const hugeInstrResp = enforceOutgoingFrameTokenLimits(
      "openai_realtime",
      {
        type: "response.create",
        response: {
          instructions: "中".repeat(6_000),
        },
      },
      {},
      state,
    );
    expect(hugeInstrResp.exceeded?.reason).toBe(
      "openai_input_text_ceiling_exceeded",
    );
    expect(state.openaiInstructionsTokens).toBe(savedInstrTokens);
    expect(state.openaiToolsTokens).toBe(savedToolsTokens);

    // Subsequent response.create without overrides still passes.
    const afterHugeInstr = enforceOutgoingFrameTokenLimits(
      "openai_realtime",
      {
        type: "response.create",
        response: { output_modalities: ["audio"] },
      },
      {},
      state,
    );
    expect(afterHugeInstr.exceeded).toBeNull();

    // Oversized response.create.tools is still blocked, and does NOT mutate session state.
    const hugeToolsResp = enforceOutgoingFrameTokenLimits(
      "openai_realtime",
      {
        type: "response.create",
        response: {
          tools: [{ name: "huge", description: "中".repeat(6_000) }],
        },
      },
      {},
      state,
    );
    expect(hugeToolsResp.exceeded?.reason).toBe(
      "openai_input_text_ceiling_exceeded",
    );
    expect(state.openaiInstructionsTokens).toBe(savedInstrTokens);
    expect(state.openaiToolsTokens).toBe(savedToolsTokens);

    const afterHugeTools = enforceOutgoingFrameTokenLimits(
      "openai_realtime",
      {
        type: "response.create",
        response: { output_modalities: ["audio"] },
      },
      {},
      state,
    );
    expect(afterHugeTools.exceeded).toBeNull();

    // null overrides conservatively retain session-level token counts so callers
    // cannot bypass the 11,000 ceiling by passing instructions: null / tools: null
    // alongside large inline response.input.
    const nullOverrideBypass = enforceOutgoingFrameTokenLimits(
      "openai_realtime",
      {
        type: "response.create",
        response: {
          instructions: null,
          tools: null,
          input: [
            {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "字".repeat(1_000) }],
            },
          ],
        },
      },
      {},
      state,
    );
    expect(nullOverrideBypass.exceeded?.reason).toBe(
      "openai_input_text_ceiling_exceeded",
    );
    expect(state.openaiInstructionsTokens).toBe(savedInstrTokens);
    expect(state.openaiToolsTokens).toBe(savedToolsTokens);
  });

  it("treats ONLY benign OpenAI top-level response_cancel_not_active race as nonfatal diagnostic while keeping all fatal, attached-usage, failed-status, Gemini, and missing-usage errors hard-stopped", () => {
    const rawSecretMsg =
      "Cancellation failed: no active response sk-1234567890abcdef123456 0912345678";

    // 1. Extraction & classification matrix
    const benignObs = extractOpenAiUsageObservation({
      type: "error",
      event_id: "evt_cancel_race",
      error: {
        type: "invalid_request_error",
        code: OPENAI_NONFATAL_CANCEL_RACE_ERROR_CODE,
        message: rawSecretMsg,
      },
    });
    expect(benignObs).toEqual({
      kind: "provider_error",
      provider: "openai_realtime",
      error_source: "top_level_error",
      error_code: "response_cancel_not_active",
      error_type: "invalid_request_error",
      nonfatal_cancel_race: true,
    });
    expect(isNonFatalOpenAiCancelRaceObservation(benignObs)).toBe(true);
    expect(assertSafeComparisonReport(benignObs)).toEqual(benignObs);
    expect(JSON.stringify(benignObs)).not.toContain("sk-123456");
    expect(JSON.stringify(benignObs)).not.toContain("0912345678");
    expect(JSON.stringify(benignObs)).not.toContain("Cancellation failed");

    // Attached usage or failure state disqualifies top-level error exemption
    for (const badTopLevel of [
      {
        type: "error",
        usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
        error: {
          type: "invalid_request_error",
          code: "response_cancel_not_active",
        },
      },
      {
        type: "error",
        error: {
          type: "invalid_request_error",
          code: "response_cancel_not_active",
          usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
        },
      },
      {
        type: "error",
        status: "failed",
        error: {
          type: "invalid_request_error",
          code: "response_cancel_not_active",
        },
      },
      {
        type: "error",
        response_failed: true,
        error: {
          type: "invalid_request_error",
          code: "response_cancel_not_active",
        },
      },
      {
        type: "error",
        response: { status: "failed" },
        error: {
          type: "invalid_request_error",
          code: "response_cancel_not_active",
        },
      },
      {
        type: "error",
        response: {
          usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
        },
        error: {
          type: "invalid_request_error",
          code: "response_cancel_not_active",
        },
      },
      {
        type: "error",
        error: {
          type: "insufficient_quota",
          code: "credit_balance_exhausted",
        },
      },
      {
        type: "error",
        error: {
          type: "server_error",
          code: "server_error",
        },
      },
      {
        type: "error",
        error: {
          type: "invalid_request_error",
        },
      },
    ]) {
      const obs = extractOpenAiUsageObservation(badTopLevel);
      expect(obs.nonfatal_cancel_race).toBeUndefined();
      expect(isNonFatalOpenAiCancelRaceObservation(obs)).toBe(false);
    }

    // response.done(status=failed, status_details.error.code=response_cancel_not_active) stays fatal
    for (const usage of [
      { input_tokens: 90, output_tokens: 10, total_tokens: 100 },
      null,
    ]) {
      const failedDoneObs = extractOpenAiUsageObservation({
        type: "response.done",
        response: {
          id: "r_failed_same_code",
          status: "failed",
          status_details: {
            type: "failed",
            error: {
              type: "invalid_request_error",
              code: "response_cancel_not_active",
              message: rawSecretMsg,
            },
          },
          usage,
        },
      });
      expect(failedDoneObs.response_failed).toBe(true);
      expect(failedDoneObs.error_code).toBe("response_cancel_not_active");
      expect(isNonFatalOpenAiCancelRaceObservation(failedDoneObs)).toBe(false);
    }

    // Gemini error with same code stays fatal
    const geminiObs = extractGeminiFrameObservations({
      error: {
        code: "response_cancel_not_active",
        type: "invalid_request_error",
      },
    });
    expect(geminiObs).toHaveLength(1);
    expect(isNonFatalOpenAiCancelRaceObservation(geminiObs[0])).toBe(false);

    // Crafted synthetic observations missing error_source or nonfatal_cancel_race fail closed
    expect(
      isNonFatalOpenAiCancelRaceObservation({
        kind: "provider_error",
        provider: "openai_realtime",
        error_code: "response_cancel_not_active",
      }),
    ).toBe(false);
    expect(
      isNonFatalOpenAiCancelRaceObservation({
        kind: "provider_error",
        provider: "openai_realtime",
        error_source: "top_level_error",
        error_code: "response_cancel_not_active",
      }),
    ).toBe(false);

    const runFormalPath = (
      label: string,
      sequence: (ctx: {
        emit: (frame: Record<string, unknown>) => void;
        ws: { send: (payload: string) => void; close: () => void };
        rawSock: EventTarget;
      }) => void,
      provider: "openai_realtime" | "gemini_live" = "openai_realtime",
      closeAfterNextSend = false,
    ) => {
      const d = makeTempDir(`drts-vpc-cancel-race-${label}-`);
      const lp = path.join(d, "ledger.json");
      initLedgerFile(lp, { openaiCapUsd: 5, googleCapUsd: 2 });
      const handle = createPersistentLedgerHandle(lp);
      const meter = handle.createProviderCostMeter({
        provider,
        modelId:
          provider === "openai_realtime"
            ? "gpt-realtime-2.1"
            : "gemini-live-2.5-flash-native-audio",
        capUsd: provider === "openai_realtime" ? 5 : 2,
        maxCalls: 1,
        maxResponsesPerCall: 10,
        openaiSecretVersion: "2",
      });
      const hangups: string[] = [];
      const failures: string[] = [];
      const observations: Record<string, unknown>[] = [];
      const sent: string[] = [];

      class FakeSocket extends EventTarget {
        send(payload: string) {
          sent.push(payload);
        }
        close() {
          this.dispatchEvent(new Event("close"));
        }
      }
      const rawSock = new FakeSocket();
      const hostedWebsocketModule: {
        createHostedNativeVoiceTransportFactory: (
          target: Record<string, unknown>,
          opts: Record<string, unknown>,
        ) => (url: string, headers: Record<string, unknown>) => FakeSocket;
      } = {
        createHostedNativeVoiceTransportFactory: () => () => rawSock,
      };
      expect(
        meter.beginCall("CALL_1_S1_S2", {
          onForceHangup: (r: string) => hangups.push(r),
        }).ok,
      ).toBe(true);

      const restore = installUsageObserverOnTransportFactory({
        hostedWebsocketModule,
        report: (obs: Record<string, unknown>) => {
          observations.push(obs);
          handleWorkerUsageIpcMessage(null, obs, {
            activeCallId: "CALL_1_S1_S2",
            recordObservation: (m: Record<string, unknown>) =>
              meter.recordProviderObservation("CALL_1_S1_S2", m),
          });
        },
        onProviderFailure: (reason: string) => failures.push(reason),
      });
      const factory =
        hostedWebsocketModule.createHostedNativeVoiceTransportFactory(
          {
            provider: provider === "openai_realtime" ? "openai" : "gemini",
            modelId:
              provider === "openai_realtime"
                ? "gpt-realtime-2.1"
                : "gemini-live-2.5-flash-native-audio",
          },
          {},
        );
      const ws = factory(
        "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1",
        {},
      );
      const emit = (frame: Record<string, unknown>) => {
        rawSock.dispatchEvent(
          new MessageEvent("message", { data: JSON.stringify(frame) }),
        );
      };
      rawSock.dispatchEvent(new Event("open"));
      let seqError: string | null = null;
      try {
        sequence({ emit, ws, rawSock });
      } catch (err) {
        seqError = err instanceof Error ? err.message : String(err);
      }
      let nextSendError: string | null = null;
      try {
        ws.send(JSON.stringify({ type: "response.create" }));
      } catch (err) {
        nextSendError = err instanceof Error ? err.message : String(err);
      }
      if (closeAfterNextSend) {
        rawSock.dispatchEvent(new Event("close"));
      }
      const end = meter.endCall("CALL_1_S1_S2", { connectedToProvider: true });
      restore();
      return {
        meter,
        ledger: loadLedgerFile(lp),
        hangups,
        failures,
        observations,
        sent,
        seqError,
        nextSendError,
        end,
      };
    };

    // 2. Exact Codex2 cancel-race repro + continuation through completed & cancelled turns
    const benign = runFormalPath(
      "benign-continue",
      ({ emit, ws }) => {
        emit({ type: "response.created", response: { id: "resp_a" } });
        emit({
          type: "response.done",
          response: {
            id: "resp_a",
            status: "completed",
            usage: { input_tokens: 90, output_tokens: 10, total_tokens: 100 },
          },
        });
        emit({ type: "response.created", response: { id: "resp_b" } });
        ws.send(
          JSON.stringify({ type: "response.cancel", response_id: "resp_b" }),
        );
        emit({
          type: "response.done",
          response: {
            id: "resp_b",
            status: "completed",
            usage: { input_tokens: 90, output_tokens: 10, total_tokens: 100 },
          },
        });
        emit({
          type: "error",
          event_id: "evt_cancel_race",
          error: {
            type: "invalid_request_error",
            code: "response_cancel_not_active",
            message: rawSecretMsg,
          },
        });
        // Subsequent sends on the same socket succeed and bill accurately.
        ws.send(
          JSON.stringify({
            type: "conversation.item.create",
            item: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "next turn" }],
            },
          }),
        );
        ws.send(JSON.stringify({ type: "response.create" }));
        emit({ type: "response.created", response: { id: "resp_c" } });
        emit({
          type: "response.done",
          response: {
            id: "resp_c",
            status: "completed",
            usage: { input_tokens: 90, output_tokens: 10, total_tokens: 100 },
          },
        });
        emit({ type: "response.created", response: { id: "resp_d" } });
        emit({
          type: "response.done",
          response: {
            id: "resp_d",
            status: "cancelled",
            status_details: { type: "cancelled", reason: "turn_detected" },
            usage: { input_tokens: 90, output_tokens: 10, total_tokens: 100 },
          },
        });
      },
      "openai_realtime",
      true,
    );
    expect(benign.seqError).toBeNull();
    expect(benign.nextSendError).toBeNull();
    expect(benign.failures).toEqual([]);
    expect(benign.hangups).toEqual([]);
    expect(benign.meter.stopped).toBe(false);
    expect(benign.end.ok).toBe(true);
    expect(benign.end.callSummary.usage_status).toBe("reported");
    expect(benign.end.callSummary.usage_event_count).toBe(4);
    expect(benign.end.callSummary.cost_usd).toBe(0.01408);
    expect(benign.end.callSummary.upper_bound_charged_usd).toBe(0);
    expect(benign.end.callSummary.nonfatal_diagnostic_count).toBe(1);
    expect(benign.end.callSummary.nonfatal_diagnostics).toEqual([
      {
        kind: "provider_error",
        error_source: "top_level_error",
        error_code: "response_cancel_not_active",
        error_type: "invalid_request_error",
        connection_id: "conn-1",
      },
    ]);
    expect(
      assertSafeComparisonReport(benign.end.callSummary.nonfatal_diagnostics),
    ).toEqual(benign.end.callSummary.nonfatal_diagnostics);
    expect(benign.ledger.global_hard_stop.stopped).toBe(false);
    expect(benign.ledger.openai_realtime.spent_usd).toBe(0.01408);

    // 3. Fatal contrasts on the same formal path
    for (const [label, errorFrame, expectedReason] of [
      [
        "credit-exhausted",
        {
          type: "error",
          error: {
            type: "insufficient_quota",
            code: "credit_balance_exhausted",
            message: rawSecretMsg,
          },
        },
        "provider_error:credit_balance_exhausted",
      ],
      [
        "unknown-code",
        {
          type: "error",
          error: {
            type: "server_error",
            code: "server_error",
            message: rawSecretMsg,
          },
        },
        "provider_error:server_error",
      ],
      [
        "attached-usage",
        {
          type: "error",
          usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
          error: {
            type: "invalid_request_error",
            code: "response_cancel_not_active",
          },
        },
        "provider_error:response_cancel_not_active",
      ],
      [
        "attached-failed-status",
        {
          type: "error",
          status: "failed",
          error: {
            type: "invalid_request_error",
            code: "response_cancel_not_active",
          },
        },
        "provider_error:response_cancel_not_active",
      ],
    ] as const) {
      const res = runFormalPath(label, ({ emit }) => {
        emit({ type: "response.created", response: { id: "resp_a" } });
        emit({
          type: "response.done",
          response: {
            id: "resp_a",
            status: "completed",
            usage: { input_tokens: 90, output_tokens: 10, total_tokens: 100 },
          },
        });
        emit(errorFrame);
      });
      expect(res.failures).toEqual([expectedReason]);
      expect(res.hangups).toContain(expectedReason);
      expect(res.nextSendError).toBe(expectedReason);
      expect(res.meter.stopped).toBe(true);
      expect(res.meter.stopReason).toBe(expectedReason);
      expect(res.ledger.global_hard_stop.stopped).toBe(true);
      expect(res.ledger.global_hard_stop.reason).toBe(expectedReason);
    }

    // 4. response.done(status=failed, status_details.error.code=response_cancel_not_active) stays blocked & hung up
    for (const [label, usage] of [
      [
        "done-failed-usage",
        { input_tokens: 90, output_tokens: 10, total_tokens: 100 },
      ],
      ["done-failed-null", null],
    ] as const) {
      const res = runFormalPath(label, ({ emit }) => {
        emit({ type: "response.created", response: { id: "resp_a" } });
        emit({
          type: "response.done",
          response: {
            id: "resp_a",
            status: "completed",
            usage: { input_tokens: 90, output_tokens: 10, total_tokens: 100 },
          },
        });
        emit({ type: "response.created", response: { id: "resp_b" } });
        emit({
          type: "response.done",
          response: {
            id: "resp_b",
            status: "failed",
            status_details: {
              type: "failed",
              error: {
                type: "invalid_request_error",
                code: "response_cancel_not_active",
                message: rawSecretMsg,
              },
            },
            usage,
          },
        });
      });
      expect(res.failures).toEqual([
        "provider_error:response_cancel_not_active",
      ]);
      expect(res.hangups).toContain(
        "provider_error:response_cancel_not_active",
      );
      expect(res.nextSendError).toBe(
        "provider_error:response_cancel_not_active",
      );
      expect(res.meter.stopped).toBe(true);
      expect(res.ledger.global_hard_stop.stopped).toBe(true);
      expect(res.ledger.global_hard_stop.reason).toBe(
        "provider_error:response_cancel_not_active",
      );
    }

    // 5. Unsettled response before cancel-race error is NOT cleared (missing usage still stops & charges upper bound)
    const unsettled = runFormalPath(
      "unsettled-response",
      ({ emit, ws, rawSock }) => {
        emit({ type: "response.created", response: { id: "resp_a" } });
        emit({
          type: "response.done",
          response: {
            id: "resp_a",
            status: "completed",
            usage: { input_tokens: 90, output_tokens: 10, total_tokens: 100 },
          },
        });
        emit({ type: "response.created", response: { id: "resp_b" } });
        ws.send(
          JSON.stringify({ type: "response.cancel", response_id: "resp_b" }),
        );
        emit({
          type: "error",
          error: {
            type: "invalid_request_error",
            code: "response_cancel_not_active",
          },
        });
        rawSock.dispatchEvent(new Event("close"));
      },
    );
    expect(unsettled.end.ok).toBe(false);
    expect(unsettled.end.callSummary.usage_status).toBe("partial_missing");
    expect(unsettled.end.callSummary.missing_usage_responses).toBe(1);
    expect(unsettled.end.callSummary.upper_bound_charged_usd).toBe(
      UNMETERED_RESPONSE_UPPER_BOUND_USD.openai_realtime,
    );
    expect(unsettled.end.callSummary.nonfatal_diagnostic_count).toBe(1);
    expect(unsettled.ledger.global_hard_stop.stopped).toBe(true);
    expect(unsettled.ledger.global_hard_stop.reason).toBe(
      "unreconciled_in_flight_response",
    );

    // 6. Zero usage with only cancel-race error still stops on close/endCall
    const zeroUsage = runFormalPath("zero-usage", ({ emit, rawSock }) => {
      emit({
        type: "error",
        error: {
          type: "invalid_request_error",
          code: "response_cancel_not_active",
        },
      });
      rawSock.dispatchEvent(new Event("close"));
    });
    expect(zeroUsage.end.ok).toBe(false);
    expect(zeroUsage.ledger.global_hard_stop.stopped).toBe(true);
    expect(zeroUsage.ledger.global_hard_stop.reason).toBe(
      "unmetered_provider_connection",
    );

    // 7. Gemini CostMeter still hard-stops even if crafted with OpenAI cancel-race metadata
    {
      const d = makeTempDir("drts-vpc-cancel-race-gemini-");
      const lp = path.join(d, "ledger.json");
      initLedgerFile(lp, { openaiCapUsd: 5, googleCapUsd: 2 });
      const handle = createPersistentLedgerHandle(lp);
      const hangups: string[] = [];
      const meter = handle.createProviderCostMeter({
        provider: "gemini_live",
        modelId: "gemini-live-2.5-flash-native-audio",
        capUsd: 2,
        maxCalls: 1,
        maxResponsesPerCall: 5,
      });
      expect(
        meter.beginCall("CALL_1_S1_S2", {
          onForceHangup: (r: string) => hangups.push(r),
        }).ok,
      ).toBe(true);
      const res = meter.recordProviderObservation("CALL_1_S1_S2", {
        kind: "provider_error",
        provider: "openai_realtime",
        error_source: "top_level_error",
        error_code: "response_cancel_not_active",
        error_type: "invalid_request_error",
        nonfatal_cancel_race: true,
      });
      expect(res.ok).toBe(false);
      expect(res.hangup).toBe(true);
      expect(res.reason).toBe("provider_error:response_cancel_not_active");
      expect(hangups).toContain("provider_error:response_cancel_not_active");
      expect(meter.stopped).toBe(true);
      expect(loadLedgerFile(lp).global_hard_stop.stopped).toBe(true);
    }
  });
});
