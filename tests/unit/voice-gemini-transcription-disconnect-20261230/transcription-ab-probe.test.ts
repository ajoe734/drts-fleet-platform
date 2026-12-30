import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  NativeVoiceTransportEvent,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import {
  assertLiveProbeAuthorized,
  AUTHORIZED_LIVE_LOCATION,
  AUTHORIZED_LIVE_MODEL_ID,
  AUTHORIZED_LIVE_PROJECT,
  calculateGeminiUsageMicros,
  DEFAULT_TRAILING_SILENCE_FRAMES,
  loadDefaultProbeFixtures,
  MAX_CONNECTION_DURATION_MS,
  MAX_TOTAL_BUDGET_MICROS,
  MAX_TOTAL_CONNECTIONS,
  runControlledTranscriptionAbProbe,
  UNMETERED_CONNECTION_UPPER_BOUND_MICROS,
  type ProbeAudioFixture,
} from "./transcription-ab-probe";

interface StubSocketBehavior {
  readonly closeWith1011AfterTurn?: number;
  readonly closeWith1011OnGroups?: readonly string[];
  readonly emitUsage?: (turn: number) => {
    promptTokenCount: number;
    responseTokenCount: number;
    totalTokenCount: number;
  } | null;
  readonly emitToolCallOnTurn?: number;
  readonly emitTranscriptionText?: string;
  readonly hangOnTurn?: number;
}

interface CapturedSocket {
  readonly setup: Record<string, unknown> | undefined;
  readonly audioFramesCount: number;
  readonly toolResponses: Record<string, unknown>[];
  readonly closedByClient: boolean;
}

function makeTinyFixtures(): readonly ProbeAudioFixture[] {
  return [1, 2, 3].map((idx) => {
    const turnIndex = idx as 1 | 2 | 3;
    const bytes = new Uint8Array(320).fill(0x70 + idx); // 2 x 20ms μ-law frames
    return {
      turnIndex,
      filename: `stub-turn-${idx}.ulaw`,
      bytes,
      byteLength: bytes.byteLength,
      durationMs: 40,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  });
}

function createStubTransportFactory(
  behavior: StubSocketBehavior,
  captured: CapturedSocket[],
) {
  return () => {
    const listeners = new Map<
      string,
      Array<(event: NativeVoiceTransportEvent) => void>
    >();
    let setup: Record<string, unknown> | undefined;
    let audioFramesCount = 0;
    const toolResponses: Record<string, unknown>[] = [];
    let closed = false;
    let closedByClient = false;
    let currentTurn = 0;
    let currentTurnFrames = 0;
    const record: CapturedSocket = {
      get setup() {
        return setup;
      },
      get audioFramesCount() {
        return audioFramesCount;
      },
      toolResponses,
      get closedByClient() {
        return closedByClient;
      },
    };
    captured.push(record);

    const emit = (type: string, event: NativeVoiceTransportEvent = {}) => {
      for (const listener of listeners.get(type) ?? []) listener(event);
    };

    const transport: NativeVoiceTransportLike = {
      send(data) {
        if (closed || typeof data !== "string") return;
        const frame = JSON.parse(data) as Record<string, unknown>;
        if (frame.setup && typeof frame.setup === "object") {
          setup = structuredClone(frame.setup as Record<string, unknown>);
          queueMicrotask(() => {
            if (!closed) {
              emit("message", {
                data: JSON.stringify({
                  setupComplete: { sessionId: `stub-${captured.length}` },
                }),
              });
            }
          });
          return;
        }
        if (frame.toolResponse) {
          toolResponses.push(frame);
          return;
        }
        if (frame.realtimeInput) {
          audioFramesCount += 1;
          const b64 = (
            frame.realtimeInput as { audio?: { data?: string } }
          ).audio?.data;
          const pcm = b64 ? Buffer.from(b64, "base64") : undefined;
          const isSilence = pcm !== undefined && pcm.every((byte) => byte === 0);
          if (isSilence) {
            return;
          }
          currentTurnFrames += 1;
          // Each tiny stub fixture has exactly 2 frames.
          if (currentTurnFrames === 2) {
            currentTurnFrames = 0;
            currentTurn += 1;
            const turn = currentTurn;
            const hasTranscription =
              setup?.inputAudioTranscription !== undefined;
            const should1011 =
              behavior.closeWith1011AfterTurn === turn &&
              (!behavior.closeWith1011OnGroups ||
                (behavior.closeWith1011OnGroups.includes("omitted") &&
                  !hasTranscription) ||
                (behavior.closeWith1011OnGroups.includes("empty_object") &&
                  hasTranscription &&
                  Object.keys(
                    setup.inputAudioTranscription as Record<string, unknown>,
                  ).length === 0) ||
                (behavior.closeWith1011OnGroups.includes("cmn") &&
                  hasTranscription &&
                  Array.isArray(
                    (setup.inputAudioTranscription as Record<string, unknown>)
                      .languageCodes,
                  )));

            queueMicrotask(() => {
              if (closed) return;
              if (behavior.hangOnTurn === turn) {
                return;
              }
              if (hasTranscription && behavior.emitTranscriptionText) {
                emit("message", {
                  data: JSON.stringify({
                    serverContent: {
                      inputTranscription: {
                        text: behavior.emitTranscriptionText,
                        finished: true,
                      },
                    },
                  }),
                });
              }
              const usage = behavior.emitUsage ? behavior.emitUsage(turn) : null;
              if (usage) {
                emit("message", {
                  data: JSON.stringify({ usageMetadata: usage }),
                });
              }
              if (should1011) {
                closed = true;
                emit("close", { code: 1011 } as NativeVoiceTransportEvent);
                return;
              }
              if (behavior.emitToolCallOnTurn === turn) {
                emit("message", {
                  data: JSON.stringify({
                    toolCall: {
                      functionCalls: [
                        {
                          id: `stub_call_${turn}`,
                          name: "prepare_booking",
                          args: {
                            pickup_location_ref: "loc_pickup",
                            dropoff_location_ref: "loc_dropoff",
                            timing: { mode: "on_demand" },
                            passenger_count: 1,
                          },
                        },
                      ],
                    },
                  }),
                });
              }
              emit("message", {
                data: JSON.stringify({
                  serverContent: { turnComplete: true },
                }),
              });
            });
          }
        }
      },
      close() {
        if (closed) return;
        closed = true;
        closedByClient = true;
        emit("close", { code: 1000 } as NativeVoiceTransportEvent);
      },
      addEventListener(type, listener) {
        if (type === "open") {
          const list = listeners.get(type) ?? [];
          list.push(listener);
          listeners.set(type, list);
          queueMicrotask(() => {
            if (!closed) emit("open");
          });
          return;
        }
        const list = listeners.get(type) ?? [];
        list.push(listener);
        listeners.set(type, list);
      },
    };
    return transport;
  };
}

describe("VOICE-GEMINI-TRANSCRIPTION-DISCONNECT-20261230: controlled A/B/C probe (stub-verified)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("loads the three checked-in synthetic audio fixtures with stable SHA-256 metadata", () => {
    const fixtures = loadDefaultProbeFixtures();
    expect(fixtures).toHaveLength(3);
    expect(fixtures.map((f) => f.filename)).toEqual([
      "l01-booking-correction.ulaw",
      "l01-pickup.ulaw",
      "l01-booking-confirm-kokoro.ulaw",
    ]);
    for (const fixture of fixtures) {
      expect(fixture.byteLength).toBeGreaterThan(0);
      expect(fixture.durationMs).toBeGreaterThan(0);
      expect(fixture.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("isolates ONLY setup.inputAudioTranscription across 3 groups x 3 runs with identical prompt, tools, and audio", async () => {
    const captured: CapturedSocket[] = [];
    const report = await runControlledTranscriptionAbProbe({
      transportFactory: createStubTransportFactory(
        {
          // 1,000 in * $3/M + 50 out * $12/M = 3,600 micros/turn = 10,800/conn,
          // 97,200 total across 9 connections (<= 150,000 cap).
          emitUsage: () => ({
            promptTokenCount: 1000,
            responseTokenCount: 50,
            totalTokenCount: 1050,
          }),
          emitToolCallOnTurn: 1,
        },
        captured,
      ),
      fixtures: makeTinyFixtures(),
      frameIntervalMs: 0,
      trailingSilenceFrames: 0,
      now: () => new Date("2026-12-30T06:00:00Z"),
    });

    expect(report.stoppedReason).toBe("completed_all_runs");
    expect(report.connectionsOpened).toBe(9);
    expect(report.totalCostMicros).toBe(97_200);
    expect(captured).toHaveLength(9);

    // Strip ONLY inputAudioTranscription and verify every other setup field is identical.
    const stripTranscription = (setup: Record<string, unknown> | undefined) => {
      const copy = structuredClone(setup ?? {});
      delete copy.inputAudioTranscription;
      return copy;
    };
    const baselineSetup = stripTranscription(captured[0]!.setup);
    const baselineAudioDigest = report.connections[0]!.audioFramesSha256;

    for (let i = 0; i < 9; i += 1) {
      expect(stripTranscription(captured[i]!.setup)).toEqual(baselineSetup);
      expect(report.connections[i]!.audioFramesSha256).toBe(
        baselineAudioDigest,
      );
      expect(report.connections[i]!.outcome).toBe("completed_3_turns");
      expect(report.connections[i]!.turnsSent).toBe(3);
      expect(report.connections[i]!.turnsCompleted).toBe(3);
      expect(report.connections[i]!.toolCallsObserved).toBe(1);
      expect(report.connections[i]!.costBasis).toBe("metered");
      // Tool proposals must receive strictly local non-mutating stub responses.
      expect(captured[i]!.toolResponses).toHaveLength(1);
      expect(captured[i]!.toolResponses[0]).toMatchObject({
        toolResponse: {
          functionResponses: [
            {
              name: "prepare_booking",
              response: {
                outcome: "needs_input",
              },
            },
          ],
        },
      });
    }

    const byGroup = new Map(report.groupSummaries.map((g) => [g.group, g]));
    expect(byGroup.get("no_transcription")?.completed3Turns).toBe(3);
    expect(byGroup.get("transcription_auto")?.completed3Turns).toBe(3);
    expect(byGroup.get("transcription_cmn")?.completed3Turns).toBe(3);

    const setupsByGroup = {
      omitted: captured.filter(
        (c) => c.setup?.inputAudioTranscription === undefined,
      ),
      empty: captured.filter(
        (c) =>
          c.setup?.inputAudioTranscription !== undefined &&
          Object.keys(c.setup.inputAudioTranscription as object).length === 0,
      ),
      cmn: captured.filter(
        (c) =>
          JSON.stringify(c.setup?.inputAudioTranscription) ===
          JSON.stringify({ languageCodes: ["cmn"] }),
      ),
    };
    expect(setupsByGroup.omitted).toHaveLength(3);
    expect(setupsByGroup.empty).toHaveLength(3);
    expect(setupsByGroup.cmn).toHaveLength(3);
  });

  it("handles WebSocket 1011 after Turn 2, stops Turn 3 immediately, and charges unmetered upper bound when usageMetadata is absent", async () => {
    const captured: CapturedSocket[] = [];
    const report = await runControlledTranscriptionAbProbe({
      transportFactory: createStubTransportFactory(
        {
          closeWith1011AfterTurn: 2,
          closeWith1011OnGroups: ["empty_object"],
          // Only report usage on non-1011 groups so unmetered path is exercised.
          emitUsage: () => null,
        },
        captured,
      ),
      fixtures: makeTinyFixtures(),
      frameIntervalMs: 0,
      trailingSilenceFrames: 0,
      budgetCapMicros: MAX_TOTAL_BUDGET_MICROS,
    });

    expect(report.connectionsOpened).toBe(9);
    expect(report.stoppedReason).toBe("completed_all_runs");

    const autoRuns = report.connections.filter(
      (c) => c.group === "transcription_auto",
    );
    expect(autoRuns).toHaveLength(3);
    for (const run of autoRuns) {
      expect(run.outcome).toBe("closed_1011");
      expect(run.closeCode).toBe(1011);
      expect(run.turnsSent).toBe(2);
      expect(run.turnsCompleted).toBe(1);
      expect(run.costBasis).toBe("unmetered_upper_bound");
      expect(run.costMicros).toBe(UNMETERED_CONNECTION_UPPER_BOUND_MICROS);
    }

    const noTransRuns = report.connections.filter(
      (c) => c.group === "no_transcription",
    );
    expect(noTransRuns.every((r) => r.outcome === "completed_3_turns")).toBe(
      true,
    );
    const cmnRuns = report.connections.filter(
      (c) => c.group === "transcription_cmn",
    );
    expect(cmnRuns.every((r) => r.outcome === "completed_3_turns")).toBe(true);
    expect(report.totalCostMicros).toBe(
      9 * UNMETERED_CONNECTION_UPPER_BOUND_MICROS,
    );
    expect(report.totalCostMicros).toBeLessThanOrEqual(MAX_TOTAL_BUDGET_MICROS);
  });

  it("enforces the per-connection timeout and cleans up timers when a turn hangs", async () => {
    vi.useFakeTimers();
    const captured: CapturedSocket[] = [];
    const probePromise = runControlledTranscriptionAbProbe({
      transportFactory: createStubTransportFactory(
        {
          hangOnTurn: 2,
          emitUsage: () => ({
            promptTokenCount: 1200,
            responseTokenCount: 60,
            totalTokenCount: 1260,
          }),
        },
        captured,
      ),
      groups: ["no_transcription"],
      runsPerGroup: 1,
      maxConnectionDurationMs: MAX_CONNECTION_DURATION_MS,
      fixtures: makeTinyFixtures(),
      frameIntervalMs: 0,
      trailingSilenceFrames: 0,
    });

    await vi.advanceTimersByTimeAsync(MAX_CONNECTION_DURATION_MS);
    const report = await probePromise;

    expect(report.connectionsOpened).toBe(1);
    expect(report.connections[0]!.outcome).toBe("timeout_45s");
    expect(report.connections[0]!.turnsSent).toBe(2);
    expect(report.connections[0]!.turnsCompleted).toBe(1);
    expect(report.connections[0]!.costBasis).toBe("metered");
    expect(report.connections[0]!.costMicros).toBe(
      calculateGeminiUsageMicros({
        promptTokenCount: 1200,
        responseTokenCount: 60,
        totalTokenCount: 1260,
      })!.micros,
    );
  });

  it("fails closed before opening sockets when plan exceeds connection, duration, or budget hard caps", async () => {
    let opened = 0;
    const countingFactory = () => {
      opened += 1;
      throw new Error("should_not_open");
    };

    await expect(
      runControlledTranscriptionAbProbe({
        transportFactory: countingFactory,
        runsPerGroup: 4,
        fixtures: makeTinyFixtures(),
      }),
    ).rejects.toThrow(/runs_per_group_out_of_bounds/);

    await expect(
      runControlledTranscriptionAbProbe({
        transportFactory: countingFactory,
        budgetCapMicros: MAX_TOTAL_BUDGET_MICROS + 1,
        fixtures: makeTinyFixtures(),
      }),
    ).rejects.toThrow(/budget_cap_exceeded/);

    await expect(
      runControlledTranscriptionAbProbe({
        transportFactory: countingFactory,
        maxConnectionDurationMs: MAX_CONNECTION_DURATION_MS + 1,
        fixtures: makeTinyFixtures(),
      }),
    ).rejects.toThrow(/connection_duration_cap_exceeded/);

    expect(opened).toBe(0);
    expect(MAX_TOTAL_CONNECTIONS).toBe(9);
  });

  it("appends 50 trailing 0xff μ-law silence frames (1,000 ms) per turn by default for automatic VAD", async () => {
    expect(DEFAULT_TRAILING_SILENCE_FRAMES).toBe(50);
    const captured: CapturedSocket[] = [];
    const report = await runControlledTranscriptionAbProbe({
      transportFactory: createStubTransportFactory(
        {
          emitUsage: () => ({
            promptTokenCount: 200,
            responseTokenCount: 10,
            totalTokenCount: 210,
          }),
        },
        captured,
      ),
      groups: ["no_transcription"],
      runsPerGroup: 1,
      fixtures: makeTinyFixtures(),
      frameIntervalMs: 0,
    });

    expect(report.connectionsOpened).toBe(1);
    expect(report.connections[0]!.outcome).toBe("completed_3_turns");
    // Each tiny fixture has 2 speech frames + 50 default silence frames = 52 frames/turn * 3 turns.
    expect(report.connections[0]!.audioFramesSent).toBe(156);
    expect(captured[0]!.audioFramesCount).toBe(156);
  });

  it("stops the active connection immediately on mid-connection budget overrun and blocks next connection pre-flight", async () => {
    // Case 1: Turn 1 itself crosses 150,000 micros (13,000 out * $12/M = 156,000).
    const activeCaptured: CapturedSocket[] = [];
    const activeReport = await runControlledTranscriptionAbProbe({
      transportFactory: createStubTransportFactory(
        {
          emitUsage: () => ({
            promptTokenCount: 0,
            responseTokenCount: 13_000,
            totalTokenCount: 13_000,
          }),
        },
        activeCaptured,
      ),
      fixtures: makeTinyFixtures(),
      frameIntervalMs: 0,
      trailingSilenceFrames: 0,
    });

    expect(activeReport.connectionsOpened).toBe(1);
    expect(activeCaptured).toHaveLength(1);
    expect(activeReport.connections[0]!.outcome).toBe("budget_stop");
    expect(activeReport.connections[0]!.turnsSent).toBe(1);
    expect(activeReport.stoppedReason).toBe("budget_limit_reached");
    expect(activeReport.totalCostMicros).toBe(156_000);

    // Case 2: Connection 1 finishes at 144,000 micros (< 150,000); Connection 2
    // is blocked pre-flight because 144,000 + 15,000 reserve > 150,000.
    const captured: CapturedSocket[] = [];
    const report = await runControlledTranscriptionAbProbe({
      transportFactory: createStubTransportFactory(
        {
          // 4,000 out * $12/M = 48,000 micros/turn * 3 turns = 144,000 micros/conn.
          emitUsage: () => ({
            promptTokenCount: 0,
            responseTokenCount: 4_000,
            totalTokenCount: 4_000,
          }),
        },
        captured,
      ),
      fixtures: makeTinyFixtures(),
      frameIntervalMs: 0,
      trailingSilenceFrames: 0,
    });

    expect(report.connectionsOpened).toBe(1);
    expect(captured).toHaveLength(1);
    expect(report.connections[0]!.outcome).toBe("completed_3_turns");
    expect(report.stoppedReason).toBe("budget_limit_reached");
    expect(report.totalCostMicros).toBe(144_000);
    expect(report.totalCostMicros).toBeLessThanOrEqual(MAX_TOTAL_BUDGET_MICROS);
  });

  it("halts mid-run when unmetered upper-bound reservation cannot fit another connection", async () => {
    const captured: CapturedSocket[] = [];
    const report = await runControlledTranscriptionAbProbe({
      transportFactory: createStubTransportFactory(
        { emitUsage: () => null },
        captured,
      ),
      budgetCapMicros: 35_000,
      fixtures: makeTinyFixtures(),
      frameIntervalMs: 0,
      trailingSilenceFrames: 0,
    });

    // 2 * 15,000 = 30,000 <= 35,000; 3rd reserve would be 45,000 > 35,000.
    expect(report.connectionsOpened).toBe(2);
    expect(report.stoppedReason).toBe("budget_limit_reached");
    expect(report.totalCostMicros).toBe(30_000);
  });

  it("keeps transcripts, audio bytes, and phone numbers out of the report and enforces live-auth fail-closed guard", async () => {
    const captured: CapturedSocket[] = [];
    const sensitiveTranscript = "我要預約明天早上六點半 電話 0912345678";
    const report = await runControlledTranscriptionAbProbe({
      transportFactory: createStubTransportFactory(
        {
          emitTranscriptionText: sensitiveTranscript,
          emitUsage: () => ({
            promptTokenCount: 500,
            responseTokenCount: 20,
            totalTokenCount: 520,
          }),
        },
        captured,
      ),
      groups: ["transcription_auto"],
      runsPerGroup: 1,
      fixtures: makeTinyFixtures(),
      frameIntervalMs: 0,
      trailingSilenceFrames: 0,
    });

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("預約");
    expect(serialized).not.toContain("明天");
    expect(serialized).not.toContain("0912345678");
    expect(report.connections[0]!.inputTranscriptionEvents).toBe(3);
    expect(report.connections[0]!.inputTranscriptionFinishedCount).toBe(3);
    expect(report.connections[0]!.inputTranscriptionCharCount).toBe(
      sensitiveTranscript.length * 3,
    );

    expect(() => assertLiveProbeAuthorized({})).toThrow(/live_probe_unauthorized/);
    expect(() =>
      assertLiveProbeAuthorized({ VOICE_GEMINI_AB_LIVE_AUTHORIZED: "1" }),
    ).toThrow(/live_probe_unauthorized/);
    expect(() =>
      assertLiveProbeAuthorized(
        {
          VOICE_GEMINI_AB_LIVE_AUTHORIZED: "1",
          VOICE_GEMINI_AB_SUPERVISOR_APPROVAL_REF: "SUP-TEST-REF",
        },
        { project: "wrong-project" },
      ),
    ).toThrow(/live_probe_target_mismatch/);
    expect(() =>
      assertLiveProbeAuthorized(
        {
          VOICE_GEMINI_AB_LIVE_AUTHORIZED: "1",
          VOICE_GEMINI_AB_SUPERVISOR_APPROVAL_REF: "SUP-TEST-REF",
        },
        {
          project: AUTHORIZED_LIVE_PROJECT,
          location: AUTHORIZED_LIVE_LOCATION,
          modelId: AUTHORIZED_LIVE_MODEL_ID,
        },
      ),
    ).not.toThrow();
  });
});
