import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
  computeGoogleMapsCostUsd,
  computeGoogleTtsCostUsd,
  computeUsageCostUsd,
  CostMeter,
  estimateConservativeCallUpperBoundUsd,
  GoogleSharedBudgetLedger,
  MAX_RETRIES,
  normalizeProviderUsage,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/pricing-and-budget.mjs";
import {
  extractGeminiUsageObservation,
  extractOpenAiUsageObservation,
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

function makeCondition() {
  return buildSameConditionDescriptor({
    candidateSha: VALID_SHA,
    audioPackSha256: VALID_AUDIO_SHA,
    initialDbStateSha256: VALID_DB_SHA,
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
    });

    expect(meter.beginCall("CALL_1").ok).toBe(true);
    const rec1 = meter.recordUsageEvent("CALL_1", {
      total_tokens: 15_000,
      input_tokens: 10_000,
      output_tokens: 5_000,
    });
    // Wait: 0.64 + headroom(0.30) = 0.94 <= 1.0 -> ok!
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
      condition: makeCondition(),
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
    // Start a call near the cap with custom low prior spend so headroom guard fires mid-call
    const midMeter = new CostMeter({
      provider: "gemini_live",
      modelId: "gemini-live-2.5-flash-native-audio",
      capUsd: 2.0,
      priorSpentUsd: 1.0,
      nextCallUpperBoundUsd: geminiBound,
    });
    expect(midMeter.beginCall("NEAR_CAP").ok).toBe(true);
    // Simulate earlier calls pushing spend to $1.80 before replaying the 101s call
    midMeter.recordUsageEvent("NEAR_CAP", {
      promptTokenCount: 266_666,
      responseTokenCount: 0,
      totalTokenCount: 266_666,
    }); // +$0.80 -> $1.80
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
});
