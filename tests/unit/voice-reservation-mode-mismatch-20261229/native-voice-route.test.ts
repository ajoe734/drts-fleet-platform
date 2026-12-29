import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceToolExecutionResult } from "@drts/contracts";
import { ExternalMediaSocket } from "../../../apps/voice-media-worker/src/pbx/external-media-socket";
import type { PbxWebSocketEvent } from "../../../apps/voice-media-worker/src/pbx/pbx-websocket-transport";
import type {
  NativeVoiceTransportEvent,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import { TIMING_MODE_MISMATCH_CLARIFICATION_ACTION } from "../../../apps/voice-media-worker/src/providers/native-voice/booking-timing-intent";
import { createNativeToolCallExecutor } from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";
import { NativeVoiceCallRoute } from "../../../apps/voice-media-worker/src/server/native-voice-route";
import type { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";
import { makeSpeechMuLawFrame } from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";

const SESSION = "mode-mismatch-route-session";
const FRAME_BYTES = 160;
const FRAME_MS = 20;

const ON_DEMAND_ARGS = {
  pickup_location_ref: "loc_pickup_verified",
  dropoff_location_ref: "loc_dropoff_verified",
  timing: { mode: "on_demand" as const },
  passenger_count: 1,
};

type Listener = (event: { data?: unknown }) => void;

/** Provider socket double. Everything above the JSON wire is production code. */
class ProviderWire implements NativeVoiceTransportLike {
  readonly sent: Record<string, any>[] = [];
  private readonly listeners = new Map<string, Listener>();

  addEventListener(
    type: string,
    listener: (event: NativeVoiceTransportEvent) => void,
  ) {
    this.listeners.set(type, listener as Listener);
  }

  send(data: string | Uint8Array) {
    if (typeof data === "string") {
      this.sent.push(JSON.parse(data) as Record<string, any>);
    }
  }

  close() {
    this.listeners.get("close")?.({});
  }

  open() {
    this.listeners.get("open")?.({});
    this.message({ setupComplete: {} });
  }

  message(event: object) {
    this.listeners.get("message")?.({ data: JSON.stringify(event) });
  }
}

/** Asterisk chan_websocket double matching turn-stall.test.ts. */
class CarrierWire {
  private readonly listeners = new Map<string, Listener>();
  private playedUntil = 0;
  private queueGeneration = 0;

  addEventListener(type: string, listener: (event: PbxWebSocketEvent) => void) {
    this.listeners.set(type, listener as Listener);
  }

  send(data: string | Uint8Array) {
    if (typeof data !== "string") {
      this.playedUntil =
        Math.max(this.playedUntil, performance.now()) + data.byteLength / 8;
      return;
    }
    if (data.startsWith("FLUSH_MEDIA")) {
      this.queueGeneration++;
      this.playedUntil = performance.now();
      return;
    }
    const marker = /^STOP_MEDIA_BUFFERING (\S+)/.exec(data)?.[1];
    if (!marker) return;
    const generation = this.queueGeneration;
    setTimeout(() => {
      if (generation !== this.queueGeneration) return;
      this.receive(`MEDIA_BUFFERING_COMPLETED ${marker}`);
    }, this.playedUntil - performance.now());
  }

  close() {}

  receive(data: string) {
    this.listeners.get("message")?.({ data });
  }
}

function setup() {
  const carrier = new CarrierWire();
  const media = new ExternalMediaSocket(
    "conn-1",
    carrier as never,
    {
      handleExternalMediaTextFrame: (_connectionId: string, text: string) =>
        text === "MEDIA_START"
          ? { kind: "media_start", sessionId: SESSION, optimalFrameSize: 160 }
          : {
              kind: "media_buffering_completed",
              sessionId: SESSION,
              markerId: text.split(" ")[1],
            },
    } as never,
  );
  carrier.receive("MEDIA_START");

  const pbx = {
    sendAudio: (
      _session: string,
      chunk: Uint8Array,
      sent?: () => void,
      dropped?: () => void,
    ) => media.sendAudio(chunk, sent, dropped),
    flush: () => media.flush(),
    capturePlaybackFence: () => media.capturePlaybackFence(),
    awaitPlaybackBoundary: (
      _session: string,
      fence: Parameters<typeof media.awaitPlaybackBoundary>[0],
      signal: AbortSignal,
    ) => media.awaitPlaybackBoundary(fence, signal),
    isRecordingNoticeCurrent: (
      _session: string,
      fence: Parameters<typeof media.isPlaybackFenceCurrent>[0],
    ) => media.isPlaybackFenceCurrent(fence),
  };

  const tools: string[] = [];
  const client = {
    getSession: async () => ({
      session: {
        voiceSessionId: SESSION,
        resourceScopeId: "scope",
        routeProfileVersion: 1,
        leaseEpoch: 1,
        sessionVersion: 1,
        controlOwner: "ai",
        conversationMode: "active",
      },
    }),
    issueCapability: async () => ({ token: "capability" }),
    executeToolCall: async (
      _session: string,
      _token: string,
      request: { toolCall: { name: string; args: Record<string, unknown> } },
    ): Promise<VoiceToolExecutionResult> => {
      const { name } = request.toolCall;
      tools.push(name);
      return {
        tool: name,
        outcome: "ok",
        data: {},
        correlation_ref: "test",
      } as VoiceToolExecutionResult;
    },
    markConfirmationReadbackCompleted: vi.fn(),
  } as unknown as VoiceApiClient;

  const sockets: ProviderWire[] = [];
  const execute = createNativeToolCallExecutor(client);
  const route = new NativeVoiceCallRoute({
    sessionId: SESSION,
    scopeId: "scope",
    principalId: "native_voice_provider",
    pbx,
    outputSampleRateHz: 8_000,
    createDuplexSession: () =>
      new GeminiLiveDuplexSession(
        () => {
          const socket = new ProviderWire();
          sockets.push(socket);
          return socket;
        },
        {
          url: "wss://fixture.invalid",
          headers: {},
          model: "models/test",
          voice: "Aoede",
          now: () => new Date("2026-12-29T05:00:00Z"),
        },
      ),
    executeToolCall: (proposal, callId, signal, meta) =>
      execute(SESSION, proposal, callId, signal, meta),
    playConfirmationReadback: async () => ({
      completed: true,
      armed: false,
      interrupted: false,
    }),
  });

  const primary = sockets[0]!;
  primary.open();
  return { primary, route, tools };
}

async function caller(route: NativeVoiceCallRoute, ms: number, speech = false) {
  const frame = speech
    ? makeSpeechMuLawFrame()
    : new Uint8Array(FRAME_BYTES).fill(0xff);
  for (let elapsed = 0; elapsed < ms; elapsed += FRAME_MS) {
    route.handleInboundAudio(frame);
    await vi.advanceTimersByTimeAsync(FRAME_MS);
  }
}

function speakAudioOnly(wire: ProviderWire) {
  const pcm = Int16Array.from({ length: 480 }, (_, i) => 6_000 * Math.sin(i));
  wire.message({
    serverContent: {
      modelTurn: {
        parts: [
          {
            inlineData: {
              mimeType: "audio/pcm;rate=24000",
              data: Buffer.from(pcm.buffer).toString("base64"),
            },
          },
        ],
      },
    },
  });
}

function callTool(wire: ProviderWire, id: string, name: string, args: object) {
  wire.message({ toolCall: { functionCalls: [{ id, name, args }] } });
  wire.message({ serverContent: { turnComplete: true } });
}

function toolResponses(wire: ProviderWire) {
  return wire.sent
    .filter((frame) => "toolResponse" in frame)
    .map(
      (frame) =>
        (
          frame.toolResponse as {
            functionResponses: Array<{
              id: string;
              name: string;
              response: Record<string, unknown>;
            }>;
          }
        ).functionResponses[0]!,
    );
}

function expectTimingMismatchClarification(
  entry: { id: string; name: string; response: Record<string, unknown> },
  expectedId: string,
) {
  expect(entry.id).toBe(expectedId);
  expect(entry.name).toBe("prepare_booking");
  expect(entry.response).toMatchObject({
    tool: "prepare_booking",
    outcome: "needs_input",
    retryable: true,
    suggested_next_actions: ["prepare_booking"],
    data: {
      clarification_required: true,
      reason: "timing_mode_mismatch",
      requested_mode: "on_demand",
      expected_mode: "scheduled",
      action_required: TIMING_MODE_MISMATCH_CLARIFICATION_ACTION,
    },
  });
}

function callerUtteranceSeq(route: NativeVoiceCallRoute): number {
  return (route as unknown as { callerUtteranceSeq: number })
    .callerUtteranceSeq;
}

let call: ReturnType<typeof setup> | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(
      () => controller.abort(new DOMException("timeout", "TimeoutError")),
      ms,
    );
    return controller.signal;
  });
});

afterEach(() => {
  call?.route.close();
  call = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("VOICE-RESERVATION-MODE-MISMATCH-20261229: NativeVoiceCallRoute locked behavior", () => {
  it("Finding 1 forward: keeps late tail arriving between model audio and turnComplete blocked with zero API calls", async () => {
    call = setup();
    const { primary, route, tools } = call;

    await caller(route, 400, true);
    await caller(route, 1_040, false);
    primary.message({
      serverContent: {
        inputTranscription: { text: "我要預約明天早上六點半", finished: false },
      },
    });
    expect(callerUtteranceSeq(route)).toBe(1);

    callTool(primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
    expect(tools).toEqual([]);

    // Model speaks clarification; late tail arrives between modelTurn audio and turnComplete with NO new caller speech.
    speakAudioOnly(primary);
    primary.message({
      serverContent: {
        inputTranscription: { text: "的一般計程車", finished: true },
      },
    });
    primary.message({ serverContent: { turnComplete: true } });

    callTool(primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
    callTool(primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
    await vi.advanceTimersByTimeAsync(200);

    expect(callerUtteranceSeq(route)).toBe(1);
    expect(tools).toEqual([]);
    const responses = toolResponses(primary);
    expect(responses).toHaveLength(3);
    expectTimingMismatchClarification(responses[0]!, "c1");
    expectTimingMismatchClarification(responses[1]!, "c2");
    expectTimingMismatchClarification(responses[2]!, "c3");
  });

  it("Acceptance #9 reverse (known limitation deferred to VOICE-RESERVATION-SPEECH-BOUNDARY-20261229): keeps returning clarification with zero proposals when post-clarification caller speech has no transcript", async () => {
    call = setup();
    const { primary, route, tools } = call;

    // Utterance 1: 20 speech frames (400ms) + 52 silence frames (1040ms).
    await caller(route, 20 * FRAME_MS, true);
    await caller(route, 52 * FRAME_MS, false);
    primary.message({
      serverContent: {
        inputTranscription: {
          text: "我要預約明天早上六點半的一般計程車",
          finished: true,
        },
      },
    });
    expect(callerUtteranceSeq(route)).toBe(1);

    callTool(primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
    expect(tools).toEqual([]);

    // Model speaks clarification and completes turn; advance silence so playout & echo gate clear.
    speakAudioOnly(primary);
    primary.message({ serverContent: { turnComplete: true } });
    await caller(route, 1_000, false);

    // Utterance 2: genuine new caller speech (20 speech frames + 52 silence frames), NO provider transcript.
    await caller(route, 20 * FRAME_MS, true);
    await caller(route, 52 * FRAME_MS, false);
    expect(callerUtteranceSeq(route)).toBe(2);

    // Current locked behavior without native-voice-route.ts boundary wiring:
    // still returns needs_input (zero proposals / zero API execution) until a transcript arrives.
    callTool(primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
    callTool(primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
    await vi.advanceTimersByTimeAsync(200);

    expect(tools).toEqual([]);
    const responses = toolResponses(primary);
    expect(responses).toHaveLength(3);
    expectTimingMismatchClarification(responses[0]!, "c1");
    expectTimingMismatchClarification(responses[1]!, "c2");
    expectTimingMismatchClarification(responses[2]!, "c3");

    // Once Gemini subsequently delivers a post-clarification transcript, prepare_booking proceeds.
    primary.message({
      serverContent: {
        inputTranscription: { text: "現在就要", finished: true },
      },
    });
    callTool(primary, "c4", "prepare_booking", ON_DEMAND_ARGS);
    await vi.advanceTimersByTimeAsync(200);
    expect(tools).toEqual(["prepare_booking"]);
  });

  it("Finding 4: allows POI immediate reply on formal NativeVoiceCallRoute after initial clarification", async () => {
    call = setup();
    const { primary, route, tools } = call;

    await caller(route, 400, true);
    await caller(route, 1_040, false);
    primary.message({
      serverContent: {
        inputTranscription: {
          text: "我在七點半星光小築要叫車",
          finished: true,
        },
      },
    });
    callTool(primary, "p1", "prepare_booking", ON_DEMAND_ARGS);
    expect(tools).toEqual([]);
    const firstResponses = toolResponses(primary);
    expect(firstResponses).toHaveLength(1);
    expectTimingMismatchClarification(firstResponses[0]!, "p1");

    await caller(route, 400, true);
    await caller(route, 1_040, false);
    primary.message({
      serverContent: {
        inputTranscription: {
          text: "現在就要，我在七點半星光小築",
          finished: true,
        },
      },
    });
    callTool(primary, "p2", "prepare_booking", ON_DEMAND_ARGS);
    await vi.advanceTimersByTimeAsync(200);
    expect(tools).toEqual(["prepare_booking"]);
  });

  it("Finding 1 (41f424b717): keeps pre-clarification utterance 2 late neutral transcript blocked until new caller speech", async () => {
    call = setup();
    const { primary, route, tools } = call;

    // Utterance 1: reservation finished.
    await caller(route, 400, true);
    await caller(route, 1_040, false);
    primary.message({
      serverContent: {
        inputTranscription: {
          text: "我要預約明天早上六點半的一般計程車",
          finished: true,
        },
      },
    });
    expect(callerUtteranceSeq(route)).toBe(1);

    // Utterance 2 audio completes BEFORE c1, so callerUtteranceSeq is already 2.
    await caller(route, 400, true);
    await caller(route, 1_040, false);
    expect(callerUtteranceSeq(route)).toBe(2);

    callTool(primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
    expect(tools).toEqual([]);

    // Model speaks clarification and completes turn; late neutral transcript for u2 arrives with NO new caller audio.
    speakAudioOnly(primary);
    primary.message({ serverContent: { turnComplete: true } });
    primary.message({
      serverContent: {
        inputTranscription: { text: "從台北車站上車", finished: true },
      },
    });
    callTool(primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
    callTool(primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
    await vi.advanceTimersByTimeAsync(200);

    expect(callerUtteranceSeq(route)).toBe(2);
    expect(tools).toEqual([]);
    const blocked = toolResponses(primary);
    expect(blocked).toHaveLength(3);
    expectTimingMismatchClarification(blocked[0]!, "c1");
    expectTimingMismatchClarification(blocked[1]!, "c2");
    expectTimingMismatchClarification(blocked[2]!, "c3");

    // Genuine post-clarification reply ("對") unlocks c4.
    await caller(route, 400, true);
    await caller(route, 1_040, false);
    expect(callerUtteranceSeq(route)).toBe(3);
    primary.message({
      serverContent: { inputTranscription: { text: "對", finished: true } },
    });
    callTool(primary, "c4", "prepare_booking", ON_DEMAND_ARGS);
    await vi.advanceTimersByTimeAsync(200);
    expect(tools).toEqual(["prepare_booking"]);
  });

  it("Finding 1 control: keeps u2 location transcript arriving before c1 blocked and keeps post-clarification reiterated reservation blocked", async () => {
    call = setup();
    const { primary, route, tools } = call;

    await caller(route, 400, true);
    await caller(route, 1_040, false);
    primary.message({
      serverContent: {
        inputTranscription: {
          text: "我要預約明天早上六點半的一般計程車",
          finished: true,
        },
      },
    });
    await caller(route, 400, true);
    await caller(route, 1_040, false);
    primary.message({
      serverContent: {
        inputTranscription: { text: "從台北車站上車", finished: true },
      },
    });
    expect(callerUtteranceSeq(route)).toBe(2);

    callTool(primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
    speakAudioOnly(primary);
    primary.message({ serverContent: { turnComplete: true } });
    callTool(primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
    callTool(primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
    await vi.advanceTimersByTimeAsync(200);

    expect(tools).toEqual([]);
    expect(toolResponses(primary)).toHaveLength(3);

    // Reiterated reservation after clarification still blocks on_demand.
    await caller(route, 400, true);
    await caller(route, 1_040, false);
    primary.message({
      serverContent: {
        inputTranscription: {
          text: "還是要預約明天早上七點",
          finished: true,
        },
      },
    });
    callTool(primary, "c4", "prepare_booking", ON_DEMAND_ARGS);
    await vi.advanceTimersByTimeAsync(200);
    expect(tools).toEqual([]);
    expect(toolResponses(primary)).toHaveLength(4);
    expectTimingMismatchClarification(toolResponses(primary)[3]!, "c4");
  });

  it("Finding 1 (41f424b717): keeps late tail blocked after serverContent.interrupted=true on formal NativeVoiceCallRoute", async () => {
    call = setup();
    const { primary, route, tools } = call;

    await caller(route, 400, true);
    await caller(route, 1_040, false);
    primary.message({
      serverContent: {
        inputTranscription: { text: "我要預約明天早上六點半", finished: false },
      },
    });
    expect(callerUtteranceSeq(route)).toBe(1);

    callTool(primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
    expect(tools).toEqual([]);

    speakAudioOnly(primary);
    primary.message({ serverContent: { interrupted: true } });
    primary.message({
      serverContent: {
        inputTranscription: { text: "的一般計程車", finished: true },
      },
    });
    primary.message({ serverContent: { turnComplete: true } });

    callTool(primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
    callTool(primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
    await vi.advanceTimersByTimeAsync(200);

    expect(callerUtteranceSeq(route)).toBe(1);
    expect(tools).toEqual([]);
    const responses = toolResponses(primary);
    expect(responses).toHaveLength(3);
    expectTimingMismatchClarification(responses[0]!, "c1");
    expectTimingMismatchClarification(responses[1]!, "c2");
    expectTimingMismatchClarification(responses[2]!, "c3");

    // Genuine new caller utterance unlocks c4.
    await caller(route, 400, true);
    await caller(route, 1_040, false);
    expect(callerUtteranceSeq(route)).toBe(2);
    primary.message({
      serverContent: { inputTranscription: { text: "對", finished: true } },
    });
    callTool(primary, "c4", "prepare_booking", ON_DEMAND_ARGS);
    await vi.advanceTimersByTimeAsync(200);
    expect(tools).toEqual(["prepare_booking"]);
  });

  it("Finding 3 (41f424b717): blocks negated immediate on formal NativeVoiceCallRoute (two-turn and single-turn)", async () => {
    // Two-turn: "不是現在" after full reservation clarification.
    call = setup();
    {
      const { primary, route, tools } = call;
      await caller(route, 400, true);
      await caller(route, 1_040, false);
      primary.message({
        serverContent: {
          inputTranscription: {
            text: "我要預約明天早上六點半的一般計程車",
            finished: true,
          },
        },
      });
      callTool(primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
      speakAudioOnly(primary);
      primary.message({ serverContent: { turnComplete: true } });

      await caller(route, 400, true);
      await caller(route, 1_040, false);
      expect(callerUtteranceSeq(route)).toBe(2);
      primary.message({
        serverContent: {
          inputTranscription: { text: "不是現在", finished: true },
        },
      });
      callTool(primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
      callTool(primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(200);

      expect(tools).toEqual([]);
      const responses = toolResponses(primary);
      expect(responses).toHaveLength(3);
      expectTimingMismatchClarification(responses[0]!, "c1");
      expectTimingMismatchClarification(responses[1]!, "c2");
      expectTimingMismatchClarification(responses[2]!, "c3");
    }
    call.route.close();
    call = undefined;

    // Single-turn: "我要預約明天早上六點半，不是要馬上出發".
    call = setup();
    {
      const { primary, route, tools } = call;
      await caller(route, 400, true);
      await caller(route, 1_040, false);
      primary.message({
        serverContent: {
          inputTranscription: {
            text: "我要預約明天早上六點半，不是要馬上出發",
            finished: true,
          },
        },
      });
      callTool(primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
      callTool(primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(200);

      expect(tools).toEqual([]);
      const responses = toolResponses(primary);
      expect(responses).toHaveLength(2);
      expectTimingMismatchClarification(responses[0]!, "c1");
      expectTimingMismatchClarification(responses[1]!, "c2");
    }
  });

  it("Finding 1 (88150c936a): blocks reiterated reservation regardless of chunk split position on formal NativeVoiceCallRoute", async () => {
    const scenarios = [
      {
        label: "full prefix split before tail",
        u1: "我要預約明天早上六點半",
        u2Chunks: [
          { text: "我要預約明天早上六點半", finished: false },
          { text: "的一般計程車", finished: true },
        ],
      },
      {
        label: "single full chunk",
        u1: "我要預約明天早上六點半",
        u2Chunks: [
          { text: "我要預約明天早上六點半的一般計程車", finished: true },
        ],
      },
      {
        label: "split after 我要預約",
        u1: "我要預約明天早上六點半",
        u2Chunks: [
          { text: "我要預約", finished: false },
          { text: "明天早上六點半的一般計程車", finished: true },
        ],
      },
      {
        label: "shortened u1/u2 repeated prefix",
        u1: "明天",
        u2Chunks: [
          { text: "明天", finished: false },
          { text: "才要出發", finished: true },
        ],
      },
    ];

    for (const scenario of scenarios) {
      call = setup();
      try {
        const { primary, route, tools } = call;
        await caller(route, 400, true);
        await caller(route, 1_040, false);
        primary.message({
          serverContent: {
            inputTranscription: { text: scenario.u1, finished: true },
          },
        });
        expect(callerUtteranceSeq(route), scenario.label).toBe(1);

        callTool(primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
        speakAudioOnly(primary);
        primary.message({ serverContent: { turnComplete: true } });

        await caller(route, 400, true);
        await caller(route, 1_040, false);
        expect(callerUtteranceSeq(route), scenario.label).toBe(2);

        for (const chunk of scenario.u2Chunks) {
          primary.message({
            serverContent: { inputTranscription: chunk },
          });
        }
        callTool(primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
        callTool(primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(200);

        expect(tools, scenario.label).toEqual([]);
        const responses = toolResponses(primary);
        expect(responses, scenario.label).toHaveLength(3);
        expectTimingMismatchClarification(responses[0]!, "c1");
        expectTimingMismatchClarification(responses[1]!, "c2");
        expectTimingMismatchClarification(responses[2]!, "c3");

        // Control: genuine u3 reply ("對") unlocks c4.
        await caller(route, 400, true);
        await caller(route, 1_040, false);
        primary.message({
          serverContent: { inputTranscription: { text: "對", finished: true } },
        });
        callTool(primary, "c4", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(200);
        expect(tools, scenario.label).toEqual(["prepare_booking"]);
      } finally {
        call.route.close();
        call = undefined;
      }
    }
  });

  it("Finding 2 (88150c936a): attributes split-onset u2 crossing c1 to pre-clarification turn while preserving short-noise guard", async () => {
    const splits: Array<[number, number]> = [
      [20, 380],
      [40, 360],
      [60, 340],
      [80, 320],
      [200, 200],
      [400, 0],
    ];
    for (const [preMs, postMs] of splits) {
      const label = `${preMs}+${postMs}ms`;
      call = setup();
      try {
        const { primary, route, tools } = call;
        await caller(route, 400, true);
        await caller(route, 1_040, false);
        primary.message({
          serverContent: {
            inputTranscription: {
              text: "我要預約明天早上六點半的一般計程車",
              finished: true,
            },
          },
        });
        expect(callerUtteranceSeq(route), label).toBe(1);

        await caller(route, preMs, true);
        expect(callerUtteranceSeq(route), label).toBe(2);
        callTool(primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
        if (postMs > 0) {
          await caller(route, postMs, true);
        }
        await caller(route, 1_040, false);
        speakAudioOnly(primary);
        primary.message({ serverContent: { turnComplete: true } });

        primary.message({
          serverContent: {
            inputTranscription: { text: "從台北車站上車", finished: true },
          },
        });
        callTool(primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
        callTool(primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(200);

        expect(callerUtteranceSeq(route), label).toBe(2);
        expect(tools, label).toEqual([]);
        const responses = toolResponses(primary);
        expect(responses, label).toHaveLength(3);
        expectTimingMismatchClarification(responses[0]!, "c1");
        expectTimingMismatchClarification(responses[1]!, "c2");
        expectTimingMismatchClarification(responses[2]!, "c3");
      } finally {
        call.route.close();
        call = undefined;
      }
    }

    // Control: whole u2 starts AFTER c1 -> neutral reply unlocks.
    call = setup();
    try {
      const { primary, route, tools } = call;
      await caller(route, 400, true);
      await caller(route, 1_040, false);
      primary.message({
        serverContent: {
          inputTranscription: {
            text: "我要預約明天早上六點半的一般計程車",
            finished: true,
          },
        },
      });
      callTool(primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
      speakAudioOnly(primary);
      primary.message({ serverContent: { turnComplete: true } });

      await caller(route, 400, true);
      await caller(route, 1_040, false);
      expect(callerUtteranceSeq(route)).toBe(2);
      primary.message({
        serverContent: {
          inputTranscription: { text: "從台北車站上車", finished: true },
        },
      });
      callTool(primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(200);
      expect(tools).toEqual(["prepare_booking"]);
    } finally {
      call.route.close();
      call = undefined;
    }

    // Control: short post-c1 noise does not unlock late pre-c1 neutral transcript; genuine u3 unlocks.
    call = setup();
    try {
      const { primary, route, tools } = call;
      await caller(route, 400, true);
      await caller(route, 1_040, false);
      primary.message({
        serverContent: {
          inputTranscription: {
            text: "我要預約明天早上六點半的一般計程車",
            finished: true,
          },
        },
      });
      await caller(route, 400, true);
      await caller(route, 1_040, false);
      callTool(primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
      speakAudioOnly(primary);
      primary.message({ serverContent: { turnComplete: true } });

      await caller(route, 40, true);
      await caller(route, 1_040, false);
      primary.message({
        serverContent: {
          inputTranscription: { text: "從台北車站上車", finished: true },
        },
      });
      callTool(primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
      callTool(primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(200);
      expect(tools).toEqual([]);

      await caller(route, 400, true);
      await caller(route, 1_040, false);
      primary.message({
        serverContent: { inputTranscription: { text: "對", finished: true } },
      });
      callTool(primary, "c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(200);
      expect(tools).toEqual(["prepare_booking"]);
    } finally {
      call.route.close();
      call = undefined;
    }

    // Control: pre-c1 short noise cancelled by silence does not trap genuine post-c1 u2.
    call = setup();
    try {
      const { primary, route, tools } = call;
      await caller(route, 400, true);
      await caller(route, 1_040, false);
      primary.message({
        serverContent: {
          inputTranscription: {
            text: "我要預約明天早上六點半的一般計程車",
            finished: true,
          },
        },
      });
      await caller(route, 20, true);
      callTool(primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
      await caller(route, 1_040, false);
      speakAudioOnly(primary);
      primary.message({ serverContent: { turnComplete: true } });

      await caller(route, 400, true);
      await caller(route, 1_040, false);
      primary.message({
        serverContent: {
          inputTranscription: { text: "從台北車站上車", finished: true },
        },
      });
      callTool(primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(200);
      expect(tools).toEqual(["prepare_booking"]);
    } finally {
      call.route.close();
      call = undefined;
    }
  });

  it("Finding 3 (88150c936a): treats 現在的位置 as neutral on formal NativeVoiceCallRoute", async () => {
    // Single-turn combined utterance.
    call = setup();
    try {
      const { primary, route, tools } = call;
      await caller(route, 400, true);
      await caller(route, 1_040, false);
      primary.message({
        serverContent: {
          inputTranscription: {
            text: "我要預約明天早上六點半從我現在的位置上車",
            finished: true,
          },
        },
      });
      callTool(primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
      callTool(primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
      callTool(primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(200);
      expect(tools).toEqual([]);
      expect(toolResponses(primary)).toHaveLength(3);
    } finally {
      call.route.close();
      call = undefined;
    }

    // Two-turn pre-c1 audio, late u2 "從我現在的位置上車" after c1.
    call = setup();
    try {
      const { primary, route, tools } = call;
      await caller(route, 400, true);
      await caller(route, 1_040, false);
      primary.message({
        serverContent: {
          inputTranscription: {
            text: "我要預約明天早上六點半的一般計程車",
            finished: true,
          },
        },
      });
      await caller(route, 400, true);
      await caller(route, 1_040, false);
      expect(callerUtteranceSeq(route)).toBe(2);

      callTool(primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
      speakAudioOnly(primary);
      primary.message({ serverContent: { turnComplete: true } });
      primary.message({
        serverContent: {
          inputTranscription: { text: "從我現在的位置上車", finished: true },
        },
      });
      callTool(primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
      callTool(primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(200);
      expect(callerUtteranceSeq(route)).toBe(2);
      expect(tools).toEqual([]);
      expect(toolResponses(primary)).toHaveLength(3);
    } finally {
      call.route.close();
      call = undefined;
    }
  });

  it("Finding 4 (88150c936a): blocks two-turn 我不要你現在派車 and 現在不行 on formal NativeVoiceCallRoute", async () => {
    for (const reply of ["我不要你現在派車", "現在不行"]) {
      call = setup();
      try {
        const { primary, route, tools } = call;
        await caller(route, 400, true);
        await caller(route, 1_040, false);
        primary.message({
          serverContent: {
            inputTranscription: {
              text: "我要預約明天早上六點半的一般計程車",
              finished: true,
            },
          },
        });
        callTool(primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
        speakAudioOnly(primary);
        primary.message({ serverContent: { turnComplete: true } });

        await caller(route, 400, true);
        await caller(route, 1_040, false);
        expect(callerUtteranceSeq(route), reply).toBe(2);
        primary.message({
          serverContent: {
            inputTranscription: { text: reply, finished: true },
          },
        });
        callTool(primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
        callTool(primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(200);

        expect(tools, reply).toEqual([]);
        const responses = toolResponses(primary);
        expect(responses, reply).toHaveLength(3);
        expectTimingMismatchClarification(responses[0]!, "c1");
        expectTimingMismatchClarification(responses[1]!, "c2");
        expectTimingMismatchClarification(responses[2]!, "c3");
      } finally {
        call.route.close();
        call = undefined;
      }
    }
  });
});
