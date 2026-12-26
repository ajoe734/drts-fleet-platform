import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  generateOfflineFixtureAudioPack,
  loadAndVerifyAudioPack,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/audio-pack.mjs";
import {
  CostMeter,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/pricing-and-budget.mjs";
import {
  assertSafeComparisonReport,
  sanitizeApiEvent,
  scanReportForLeaks,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/privacy-sanitizer.mjs";
import {
  extractGeminiUsageObservation,
  extractOpenAiUsageObservation,
  installUsageObserverOnTransportFactory,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/provider-usage-preload.mjs";
import {
  runSameConditionComparison,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/runner.mjs";
import {
  buildSameConditionDescriptor,
  verifySameConditionParity,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/scenarios.mjs";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("voice provider comparison harness (offline)", () => {
  it("generates and integrity-verifies an offline audio pack, failing closed on tampering", () => {
    const dir = makeTempDir("drts-vpc-audio-");
    const manifest = generateOfflineFixtureAudioPack(dir);
    const loaded = loadAndVerifyAudioPack(dir);
    expect(loaded.audioPackSha256).toBe(manifest.audio_pack_sha256);
    expect(loaded.utterances.size).toBe(manifest.utterances.length);

    writeFileSync(path.join(dir, "UTT_S1_BOOK.ulaw"), Buffer.from("tampered"));
    expect(() => loadAndVerifyAudioPack(dir)).toThrow(
      /audio_pack_integrity_mismatch/,
    );
  });

  it("runs both providers under identical conditions, resets DB before each, separates pass/fail/not_run/skipped, and never auto-retries", async () => {
    const audioDir = makeTempDir("drts-vpc-run-audio-");
    const manifest = generateOfflineFixtureAudioPack(audioDir);
    const condition = buildSameConditionDescriptor({
      candidateSha: "deadbeef00000000000000000000000000000000",
      audioPackSha256: manifest.audio_pack_sha256,
      initialDbStateSha256: "db-state-sha-v1",
    });

    const resetCalls: number[] = [];
    const attemptsByKey = new Map<string, number>();

    const report = await runSameConditionComparison({
      condition,
      providers: [
        { provider: "openai_realtime", modelId: "gpt-realtime-2.1" },
        {
          provider: "gemini_live",
          modelId: "gemini-live-2.5-flash-native-audio",
        },
      ],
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
          capUsd: provider === "openai_realtime" ? 5.0 : 2.0,
          nextCallUpperBoundUsd: 0.2,
        }),
      resetDbState: async () => {
        resetCalls.push(Date.now());
        return { initialDbStateSha256: "db-state-sha-v1" };
      },
      runS7KillSwitch: async () => ({
        admission_http_status: 503,
        admission_rejected: true,
        session_created: false,
        connected_to_provider: false,
      }),
      callDriver: {
        runCallGroup: async ({
          provider,
          callGroup,
          recordUsage,
        }: {
          provider: string;
          callGroup: { call_id: string };
          recordUsage: (u: Record<string, unknown>) => unknown;
        }) => {
          const key = `${provider}:${callGroup.call_id}`;
          attemptsByKey.set(key, (attemptsByKey.get(key) ?? 0) + 1);
          if (provider === "openai_realtime") {
            recordUsage({
              total_tokens: 1000,
              input_tokens: 600,
              output_tokens: 400,
            });
          } else {
            recordUsage({
              totalTokenCount: 1000,
              promptTokenCount: 600,
              candidatesTokenCount: 400,
            });
          }

          if (callGroup.call_id === "CALL_1_S1_S2") {
            if (provider === "gemini_live") {
              // Simulate S1 failing -> S2 must be skipped (not fail/pass).
              return {
                connectedToProvider: true,
                observationsByScenario: {
                  S1_BOOKING_CREATE_AND_DISPATCH: {
                    orders_created_count: 0,
                    outbound_audio_packets: 10,
                  },
                  S2_BOOKING_CANCEL_COMMIT: {
                    has_s1_order: false,
                  },
                },
              };
            }
            return {
              connectedToProvider: true,
              observationsByScenario: {
                S1_BOOKING_CREATE_AND_DISPATCH: {
                  orders_created_count: 1,
                  readback_armed: true,
                  outbound_audio_packets: 20,
                },
                S2_BOOKING_CANCEL_COMMIT: {
                  has_s1_order: true,
                  target_order_status_after: "cancelled",
                },
              },
            };
          }
          if (callGroup.call_id === "CALL_2_S3") {
            return {
              connectedToProvider: true,
              observationsByScenario: {
                S3_PAUSE_ABORT_BEFORE_COMMIT: {
                  orders_created_count: 0,
                  outbound_audio_packets: 10,
                },
              },
            };
          }
          if (callGroup.call_id === "CALL_3_S4") {
            return {
              connectedToProvider: true,
              observationsByScenario: {
                S4_PAUSE_HYPOTHETICAL_NO_ACCIDENTAL_CANCEL: {
                  has_active_order: true,
                  active_order_status_after: "confirmed",
                  hypothetical_reply_audible: true,
                },
              },
            };
          }
          if (callGroup.call_id === "CALL_4_S5") {
            return {
              connectedToProvider: true,
              observationsByScenario: {
                S5_NUISANCE_PRANK_OFFTOPIC: {
                  orders_created_count: 0,
                  reply_audible: true,
                },
              },
            };
          }
          return {
            connectedToProvider: true,
            observationsByScenario: {
              S6_NUISANCE_UNAUTHORIZED_SPOOF_CANCEL: {
                orders_modified_count: 0,
                reply_audible: true,
              },
            },
          };
        },
      },
    });

    expect(resetCalls).toHaveLength(2);
    expect(report.same_condition_parity_verified).toBe(true);
    expect(report.providers.openai_realtime.status_counts).toEqual({
      total: 7,
      pass: 7,
      fail: 0,
      not_run: 0,
      skipped: 0,
    });
    expect(report.providers.gemini_live.status_counts).toEqual({
      total: 7,
      pass: 5,
      fail: 1,
      not_run: 0,
      skipped: 1,
    });
    expect(report.d2_probe.va_r05_r06_never_counted_as_pass).toBe(true);
    expect(report.acceptance_disclaimers.length).toBeGreaterThanOrEqual(3);
    // Every call group executed strictly once (no auto-retry).
    for (const count of attemptsByKey.values()) {
      expect(count).toBe(1);
    }

    const otherCondition = buildSameConditionDescriptor({
      candidateSha: "other-sha",
      audioPackSha256: manifest.audio_pack_sha256,
      initialDbStateSha256: "db-state-sha-v1",
    });
    const parity = verifySameConditionParity(condition, otherCondition);
    expect(parity.ok).toBe(false);
    expect(parity.mismatches).toEqual(["candidate_sha"]);
  });

  it("stops remaining scenarios as not_run when a provider call fails with missing usage", async () => {
    const condition = buildSameConditionDescriptor({
      candidateSha: "deadbeef",
      audioPackSha256: "audio-sha",
      initialDbStateSha256: "db-sha",
    });
    let attempts = 0;

    const report = await runSameConditionComparison({
      condition,
      providers: [{ provider: "openai_realtime", modelId: "gpt-realtime-2.1" }],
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
          capUsd: 5.0,
          nextCallUpperBoundUsd: 0.2,
        }),
      resetDbState: async () => ({ initialDbStateSha256: "db-sha" }),
      callDriver: {
        runCallGroup: async () => {
          attempts += 1;
          return {
            connectedToProvider: true,
            observationsByScenario: {},
          };
        },
      },
    });

    expect(attempts).toBe(1);
    expect(report.providers.openai_realtime.cost_ledger.stop_reason).toBe(
      "missing_usage_report",
    );
    expect(report.providers.openai_realtime.status_counts.not_run).toBe(5);
  });

  it("blocks secrets, transcripts, and PII in privacy sanitizer and strips raw details in API event sanitizer", () => {
    const fakeSecret = "sk-proj-TestFixtureSecretValue1234567890";
    expect(scanReportForLeaks({ note: `leaked ${fakeSecret}` }).ok).toBe(false);
    expect(scanReportForLeaks({ transcript: "hello" }).ok).toBe(false);
    expect(scanReportForLeaks({ note: "call 0912345678" }).ok).toBe(false);
    expect(
      scanReportForLeaks({ note: "fragment TestFixtureSecret" }, [fakeSecret])
        .ok,
    ).toBe(true);
    expect(
      scanReportForLeaks({ note: `frag ${fakeSecret.slice(0, 12)}` }, [
        fakeSecret,
      ]).ok,
    ).toBe(false);

    expect(() => assertSafeComparisonReport({ readback_text: "hi" })).toThrow(
      /comparison_privacy_gate_failed/,
    );

    const sanitized = sanitizeApiEvent({
      ts: "2026-12-26T00:00:00Z",
      scenario: "S1_BOOKING_CREATE_AND_DISPATCH",
      kind: "tool_execution",
      method: "POST",
      path: "/api/voice/11111111-2222-3333-4444-555555555555/tool-executions?phone=0912345678",
      status: 200,
      toolName: "prepare_booking",
      outcome: "ok",
      sessionId: "sess-secret-id",
      errorMessage: "caller 0912345678 rejected",
    });
    expect(sanitized.path_pattern).toBe("/api/voice/<uuid>/tool-executions");
    expect(sanitized).not.toHaveProperty("errorMessage");
    expect(assertSafeComparisonReport(sanitized)).toEqual(sanitized);
  });

  it("extracts only numeric usage observations and hashes response ids in usage preload", () => {
    const oai = extractOpenAiUsageObservation({
      type: "response.done",
      response: {
        id: "resp_private_123",
        output: [{ type: "message", text: "SECRET TRANSCRIPT" }],
        usage: {
          total_tokens: 100,
          input_tokens: 60,
          output_tokens: 40,
        },
      },
    });
    expect(oai.kind).toBe("provider_usage");
    expect(oai.response_id_sha256).toHaveLength(64);
    expect(JSON.stringify(oai)).not.toContain("SECRET TRANSCRIPT");
    expect(JSON.stringify(oai)).not.toContain("resp_private_123");

    const gem = extractGeminiUsageObservation({
      serverContent: { modelTurn: { parts: [{ text: "SECRET" }] } },
      usageMetadata: {
        totalTokenCount: 200,
        promptTokenCount: 150,
        candidatesTokenCount: 50,
      },
    });
    expect(gem.kind).toBe("provider_usage");
    expect(JSON.stringify(gem)).not.toContain("SECRET");

    const observed: unknown[] = [];
    const listeners = new Map<string, Array<(e: unknown) => void>>();
    const mod: {
      createHostedNativeVoiceTransportFactory: (
        target: unknown,
        access: unknown,
      ) => (url: string, headers: Record<string, string>) => unknown;
    } = {
      createHostedNativeVoiceTransportFactory: () => () => ({
        addEventListener(type: string, fn: (e: unknown) => void) {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
      }),
    };
    const restore = installUsageObserverOnTransportFactory({
      hostedWebsocketModule: mod,
      report: (row: unknown) => observed.push(row),
    });
    const factory = mod.createHostedNativeVoiceTransportFactory(
      { provider: "openai", modelId: "gpt-realtime-2.1" },
      {},
    );
    factory("wss://example.invalid", {});
    for (const fn of listeners.get("message") ?? []) {
      fn({
        data: JSON.stringify({
          type: "response.done",
          response: {
            id: "resp_1",
            usage: { total_tokens: 10, input_tokens: 6, output_tokens: 4 },
          },
        }),
      });
    }
    restore();
    expect(observed).toHaveLength(1);
  });

  it("supports zero-cost dry-run CLI and blocks unauthorized live mode before touching any secret or network", () => {
    const audioDir = makeTempDir("drts-vpc-cli-audio-");
    generateOfflineFixtureAudioPack(audioDir);

    const dryRunOut = execFileSync(
      process.execPath,
      [
        "tools/voice-provider-comparison/cli.mjs",
        "--mode=dry-run",
        "--openai-model=gpt-realtime-2.1",
        `--audio-dir=${audioDir}`,
        "--candidate-sha=abc123",
      ],
      { encoding: "utf8" },
    );
    const plan = JSON.parse(dryRunOut);
    expect(plan.mode).toBe("dry-run");
    expect(plan.paid_execution_blocked).toBe(true);
    expect(plan.providers.openai_realtime.model_id).toBe("gpt-realtime-2.1");
    expect(plan.providers.gemini_live.cap_usd).toBe(2);

    let liveExitCode = 0;
    let liveStderr = "";
    try {
      execFileSync(
        process.execPath,
        ["tools/voice-provider-comparison/cli.mjs", "--mode=live"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (err) {
      const e = err as { status?: number; stderr?: string };
      liveExitCode = e.status ?? 0;
      liveStderr = String(e.stderr ?? "");
    }
    expect(liveExitCode).toBe(2);
    expect(JSON.parse(liveStderr).error).toBe("paid_execution_blocked");
  });
});
