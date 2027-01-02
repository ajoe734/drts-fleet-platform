import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceToolExecutionResult } from "@drts/contracts";
import { ExternalMediaSocket } from "../../../apps/voice-media-worker/src/pbx/external-media-socket";
import type { PbxWebSocketEvent } from "../../../apps/voice-media-worker/src/pbx/pbx-websocket-transport";
import type {
  NativeVoiceTransportEvent,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import { OpenAiRealtimeDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import {
  TIMING_MODE_MISMATCH_CLARIFICATION_ACTION,
  TIMING_MODE_MISMATCH_ESCALATION_ACTION,
} from "../../../apps/voice-media-worker/src/providers/native-voice/booking-timing-intent";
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

const SCHEDULED_ARGS = {
  pickup_location_ref: "loc_pickup_verified",
  dropoff_location_ref: "loc_dropoff_verified",
  timing: {
    mode: "scheduled" as const,
    pickup_at: "2026-12-30T06:30:00+08:00",
    time_zone: "Asia/Taipei",
  },
  passenger_count: 1,
};

const CHANGE_TO_ON_DEMAND_ARGS = {
  booking_ref: "bkg_existing_1",
  changes: { timing: { mode: "on_demand" as const } },
};

const CANCEL_ARGS = {
  booking_ref: "bkg_existing_1",
  reason: "行程取消",
};

const HANDOFF_ARGS = {
  initiated_by: "customer_request" as const,
  reason_summary: "customer_requested",
  customer_goal: "確認出發時間",
};

const CLUE_COUNTEREXAMPLES = [
  "我要預約明天早上六點半的一般計程車",
  "請問可以幫我預約明天早上六點半的車嗎",
  "我要預約明天早上六點半，不要馬上出發",
  "不是明天是後天早上六點半",
  "請十分鐘後來接我",
  "我要預約明天早上六點半，不是要馬上出發",
  "明天早上六點半，不要現在馬上出發",
  "請問可以預約司機明天早上六點半來接我嗎",
  "請三天後來接我",
  "半個鐘頭後來接我",
  "我要預約明天早上六點半從我現在的位置上車",
  "我要預約明天早上六點半，不是要你馬上派車",
  "我要預約明天早上六點半，不是七點半",
  "不是預約明天是後天早上六點半",
  "幫我看看能不能預約明天早上六點半",
  "我想預約明天早上六點半的車請問在哪裡等",
  "再等十分鐘來接我",
  "晚點再來接我",
  "晚一點再來接我",
  "稍後再來接我",
  "幾分鐘後來接我",
  "幾小時後來接我",
  "下星期一早上八點",
] as const;

const NON_UNLOCK_FOLLOWUPS = [
  "從我現在的位置上車",
  "不是要你馬上派車",
  "我不要你現在派車",
  "現在不行",
  "不是現在",
  "不要現在",
  "對",
  "從台北車站上車",
] as const;

type Listener = (event: { data?: unknown }) => void;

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

  listenersOpen() {
    this.listeners.get("open")?.({});
  }

  message(event: object) {
    this.listeners.get("message")?.({ data: JSON.stringify(event) });
  }
}

class CarrierWire {
  private readonly listeners = new Map<string, Listener>();
  private playedUntil = 0;
  private queueGeneration = 0;
  sentAudioBytes = 0;

  addEventListener(type: string, listener: (event: PbxWebSocketEvent) => void) {
    this.listeners.set(type, listener as Listener);
  }

  send(data: string | Uint8Array) {
    if (typeof data !== "string") {
      this.sentAudioBytes += data.byteLength;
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
          enableMainDialogueInputTranscription: true,
        },
      ),
    executeToolCall: (proposal, callId, signal, meta) =>
      execute(SESSION, proposal, callId, signal, meta),
    playConfirmationReadback: async () => true,
  });

  const primary = sockets[0]!;
  primary.open();
  return { primary, route, tools, carrier };
}

function setupOpenAi() {
  const carrier = new CarrierWire();
  const media = new ExternalMediaSocket(
    "conn-oai-1",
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
  let seq = 0;
  let respSeq = 0;
  const route = new NativeVoiceCallRoute({
    sessionId: SESSION,
    scopeId: "scope",
    principalId: "native_voice_provider",
    pbx,
    outputSampleRateHz: 8_000,
    createDuplexSession: () => {
      const session = new OpenAiRealtimeDuplexSession(
        () => {
          const socket = new ProviderWire();
          sockets.push(socket);
          return socket;
        },
        "wss://fixture.invalid/openai",
        "offline-test-token",
        undefined,
        { now: () => new Date("2026-12-29T05:00:00Z") },
      );
      session.configureInputTranscription("whisper-1");
      return session;
    },
    executeToolCall: (proposal, callId, signal, meta) =>
      execute(SESSION, proposal, callId, signal, meta),
    playConfirmationReadback: async () => true,
  });

  const primary = sockets[0]!;
  const sendServer = (event: Record<string, unknown>) => {
    primary.message({ event_id: `oai_evt_${++seq}`, ...event });
  };
  const speechStart = (itemId: string) =>
    sendServer({
      type: "input_audio_buffer.speech_started",
      audio_start_ms: 0,
      item_id: itemId,
    });
  const speechStop = (itemId: string) =>
    sendServer({
      type: "input_audio_buffer.speech_stopped",
      audio_end_ms: 1000,
      item_id: itemId,
    });
  const transcribe = (itemId: string, transcript: string, contentIndex = 0) =>
    sendServer({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: itemId,
      content_index: contentIndex,
      transcript,
    });
  const say = (itemId: string, transcript: string) => {
    speechStart(itemId);
    speechStop(itemId);
    transcribe(itemId, transcript);
  };
  const playModelAudio = (
    delta = Buffer.from(Uint8Array.of(0x7f, 0x7e)).toString("base64"),
  ) => {
    const responseId = `oai_resp_audio_${++respSeq}`;
    sendServer({
      type: "response.created",
      response: { id: responseId, status: "in_progress" },
    });
    sendServer({
      type: "response.output_audio.delta",
      response_id: responseId,
      item_id: `item_${responseId}`,
      output_index: 0,
      content_index: 0,
      delta,
    });
    sendServer({
      type: "response.done",
      response: { id: responseId, status: "completed", output: [] },
    });
  };
  const callTool = (callId: string, name: string, args: object) => {
    const responseId = `oai_resp_${++respSeq}`;
    sendServer({
      type: "response.created",
      response: { id: responseId, status: "in_progress" },
    });
    sendServer({
      type: "response.function_call_arguments.done",
      response_id: responseId,
      item_id: `item_${callId}`,
      output_index: 0,
      call_id: callId,
      name,
      arguments: JSON.stringify(args),
    });
    sendServer({
      type: "response.done",
      response: { id: responseId, status: "completed", output: [] },
    });
  };
  const functionOutputs = () =>
    primary.sent
      .filter(
        (frame) =>
          frame.type === "conversation.item.create" &&
          (frame.item as { type?: string } | undefined)?.type ===
            "function_call_output",
      )
      .map((frame) => {
        const item = frame.item as { call_id: string; output: string };
        return {
          call_id: item.call_id,
          response: JSON.parse(item.output) as Record<string, unknown>,
        };
      });

  primary.listenersOpen();
  sendServer({
    type: "session.created",
    session: { id: "oai-route-1", type: "realtime" },
  });
  return {
    primary,
    route,
    tools,
    carrier,
    sendServer,
    speechStart,
    speechStop,
    transcribe,
    say,
    playModelAudio,
    callTool,
    functionOutputs,
  };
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
  expectedCount: number,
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
      clarification_count: expectedCount,
      escalation_recommended: false,
      action_required: TIMING_MODE_MISMATCH_CLARIFICATION_ACTION,
    },
  });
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

describe("VOICE-RESERVATION-MODE-MISMATCH-20261229: NativeVoiceCallRoute (R1-R4)", () => {
  it("blocks every Round 1-3 clue counterexample with zero simulated API calls", async () => {
    for (const sentence of CLUE_COUNTEREXAMPLES) {
      call = setup();
      await caller(call.route, 400, true);
      await caller(call.route, 1040, false);
      call.primary.message({
        serverContent: {
          inputTranscription: { text: sentence, finished: true },
        },
      });
      callTool(call.primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
      callTool(call.primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
      callTool(call.primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);

      expect(call.tools, sentence).toEqual([]);
      const resps = toolResponses(call.primary);
      expect(resps, sentence).toHaveLength(3);
      expectTimingMismatchClarification(resps[0]!, "c1", 1);
      expectTimingMismatchClarification(resps[1]!, "c2", 1);
      expectTimingMismatchClarification(resps[2]!, "c3", 1);
      call.route.close();
      call = undefined;
    }
  });

  it("blocks late tail between modelTurn audio and turnComplete", async () => {
    call = setup();
    await caller(call.route, 400, true);
    await caller(call.route, 1040, false);
    call.primary.message({
      serverContent: {
        inputTranscription: { text: "我要預約明天早上六點半", finished: false },
      },
    });
    callTool(call.primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
    speakAudioOnly(call.primary);
    call.primary.message({
      serverContent: {
        inputTranscription: { text: "的一般計程車", finished: true },
      },
    });
    call.primary.message({ serverContent: { turnComplete: true } });
    callTool(call.primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
    callTool(call.primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
    await vi.advanceTimersByTimeAsync(100);

    expect(call.tools).toEqual([]);
    expect(toolResponses(call.primary)).toHaveLength(3);
  });

  it("blocks interrupted turn + late tail and pre-c1/cross-c1 late neutral transcripts", async () => {
    // Interrupted + late tail
    call = setup();
    await caller(call.route, 400, true);
    await caller(call.route, 1040, false);
    call.primary.message({
      serverContent: {
        inputTranscription: { text: "我要預約明天早上六點半", finished: false },
      },
    });
    callTool(call.primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
    speakAudioOnly(call.primary);
    call.primary.message({ serverContent: { interrupted: true } });
    call.primary.message({
      serverContent: {
        inputTranscription: { text: "的一般計程車", finished: true },
      },
    });
    call.primary.message({ serverContent: { turnComplete: true } });
    callTool(call.primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
    callTool(call.primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
    await vi.advanceTimersByTimeAsync(100);
    expect(call.tools).toEqual([]);
    call.route.close();
    call = undefined;

    // Pre-c1 u2 (full and cross-c1 20+380 / 40+360) late neutral transcripts
    for (const [leadMs, tailMs, lateText] of [
      [400, 0, "從台北車站上車"],
      [400, 0, "從我現在的位置上車"],
      [20, 380, "從台北車站上車"],
      [40, 360, "從台北車站上車"],
    ] as const) {
      call = setup();
      await caller(call.route, 400, true);
      await caller(call.route, 1040, false);
      call.primary.message({
        serverContent: {
          inputTranscription: {
            text: "我要預約明天早上六點半的一般計程車",
            finished: true,
          },
        },
      });
      await caller(call.route, leadMs, true);
      callTool(call.primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
      if (tailMs > 0) await caller(call.route, tailMs, true);
      await caller(call.route, 1040, false);
      speakAudioOnly(call.primary);
      call.primary.message({ serverContent: { turnComplete: true } });
      call.primary.message({
        serverContent: {
          inputTranscription: { text: lateText, finished: true },
        },
      });
      callTool(call.primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
      callTool(call.primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);

      expect(call.tools, `${leadMs}+${tailMs} ${lateText}`).toEqual([]);
      expect(toolResponses(call.primary)).toHaveLength(3);
      call.route.close();
      call = undefined;
    }
  });

  it("blocks reiterated reservation chunk splits, non-unlocking follow-ups, and missing transcript without new caller speech; allows single fallback after genuine post-clarification speech", async () => {
    for (const [u1, chunk1, chunk2] of [
      ["我要預約明天早上六點半", "我要預約明天早上六點半", "的一般計程車"],
      ["明天", "明天", "才要出發"],
    ] as const) {
      call = setup();
      await caller(call.route, 400, true);
      await caller(call.route, 1040, false);
      call.primary.message({
        serverContent: { inputTranscription: { text: u1, finished: true } },
      });
      callTool(call.primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
      speakAudioOnly(call.primary);
      call.primary.message({ serverContent: { turnComplete: true } });
      await caller(call.route, 400, true);
      await caller(call.route, 1040, false);
      call.primary.message({
        serverContent: {
          inputTranscription: { text: chunk1, finished: false },
        },
      });
      call.primary.message({
        serverContent: { inputTranscription: { text: chunk2, finished: true } },
      });
      callTool(call.primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
      callTool(call.primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(call.tools, `${u1} -> ${chunk1}+${chunk2}`).toEqual([]);
      call.route.close();
      call = undefined;
    }

    for (const followup of NON_UNLOCK_FOLLOWUPS) {
      call = setup();
      await caller(call.route, 400, true);
      await caller(call.route, 1040, false);
      call.primary.message({
        serverContent: {
          inputTranscription: {
            text: "我要預約明天早上六點半",
            finished: true,
          },
        },
      });
      callTool(call.primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
      speakAudioOnly(call.primary);
      call.primary.message({ serverContent: { turnComplete: true } });
      await caller(call.route, 400, true);
      await caller(call.route, 1040, false);
      call.primary.message({
        serverContent: {
          inputTranscription: { text: followup, finished: true },
        },
      });
      callTool(call.primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
      callTool(call.primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(call.tools, followup).toEqual([]);
      call.route.close();
      call = undefined;
    }

    // Missing transcript without new post-clarification caller speech stays blocked.
    call = setup();
    await caller(call.route, 400, true);
    await caller(call.route, 1040, false);
    call.primary.message({
      serverContent: {
        inputTranscription: {
          text: "我要預約明天早上六點半",
          finished: true,
        },
      },
    });
    callTool(call.primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
    speakAudioOnly(call.primary);
    call.primary.message({ serverContent: { turnComplete: true } });
    callTool(call.primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
    callTool(call.primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
    await vi.advanceTimersByTimeAsync(100);
    expect(call.tools, "null without new caller speech").toEqual([]);
    expect(toolResponses(call.primary)).toHaveLength(3);
    call.route.close();
    call = undefined;

    // Missing transcript after genuine post-clarification caller speech consumes one fallback pass; immediate retry stays blocked.
    call = setup();
    await caller(call.route, 400, true);
    await caller(call.route, 1040, false);
    call.primary.message({
      serverContent: {
        inputTranscription: {
          text: "我要預約明天早上六點半",
          finished: true,
        },
      },
    });
    callTool(call.primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
    speakAudioOnly(call.primary);
    call.primary.message({ serverContent: { turnComplete: true } });
    await caller(call.route, 400, true);
    await caller(call.route, 1040, false);
    callTool(call.primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
    await vi.advanceTimersByTimeAsync(100);
    callTool(call.primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
    await vi.advanceTimersByTimeAsync(100);
    expect(
      call.tools,
      "null after genuine post-clarification caller speech",
    ).toEqual(["prepare_booking"]);
    const fallbackResponses = toolResponses(call.primary);
    expect(fallbackResponses).toHaveLength(3);
    expectTimingMismatchClarification(
      fallbackResponses.find((r) => r.id === "c1")!,
      "c1",
      1,
    );
    expect(
      fallbackResponses.find((r) => r.id === "c2")?.response,
    ).toMatchObject({
      tool: "prepare_booking",
      outcome: "ok",
    });
    expectTimingMismatchClarification(
      fallbackResponses.find((r) => r.id === "c3")!,
      "c3",
      2,
    );
    call.route.close();
    call = undefined;
  });

  it("allows direct immediate, exception, clue-then-immediate, POI/inquiry recovery, and re-locks on new clue", async () => {
    for (const phrase of [
      "現在就要",
      "不要預約，現在就要",
      "從台北車站到松山機場",
    ]) {
      call = setup();
      call.primary.message({
        serverContent: { inputTranscription: { text: phrase, finished: true } },
      });
      callTool(call.primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(call.tools, phrase).toEqual(["prepare_booking"]);
      call.route.close();
      call = undefined;
    }

    for (const [clue, unlock] of [
      ["明天", "現在就要出發"],
      ["我想查我明天的預約單", "現在就要"],
      ["我在七點半便利商店要叫車", "現在就要"],
    ] as const) {
      call = setup();
      call.primary.message({
        serverContent: { inputTranscription: { text: clue, finished: true } },
      });
      callTool(call.primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(call.tools, clue).toEqual([]);

      speakAudioOnly(call.primary);
      call.primary.message({ serverContent: { turnComplete: true } });
      call.primary.message({
        serverContent: { inputTranscription: { text: unlock, finished: true } },
      });
      callTool(call.primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(call.tools, `${clue} -> ${unlock}`).toEqual(["prepare_booking"]);

      call.primary.message({
        serverContent: {
          inputTranscription: { text: "改後天早上八點", finished: true },
        },
      });
      callTool(call.primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(call.tools, `${clue} -> ${unlock} -> re-lock`).toEqual([
        "prepare_booking",
      ]);
      call.route.close();
      call = undefined;
    }
  });

  it("escalates on the 3rd clarification separated by model audio and keeps scheduled/change/cancel/handoff unblocked", async () => {
    call = setup();
    call.primary.message({
      serverContent: {
        inputTranscription: { text: "我要預約明天早上六點半", finished: true },
      },
    });
    callTool(call.primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
    callTool(call.primary, "c1b", "prepare_booking", ON_DEMAND_ARGS);
    speakAudioOnly(call.primary);
    call.primary.message({ serverContent: { turnComplete: true } });
    callTool(call.primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
    speakAudioOnly(call.primary);
    call.primary.message({ serverContent: { turnComplete: true } });
    callTool(call.primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
    await vi.advanceTimersByTimeAsync(100);

    expect(call.tools).toEqual([]);
    const resps = toolResponses(call.primary);
    expect(resps).toHaveLength(4);
    expectTimingMismatchClarification(resps[0]!, "c1", 1);
    expectTimingMismatchClarification(resps[1]!, "c1b", 1);
    expectTimingMismatchClarification(resps[2]!, "c2", 2);
    expect(resps[3]!.response).toMatchObject({
      outcome: "needs_input",
      suggested_next_actions: ["prepare_booking", "request_handoff"],
      data: {
        clarification_count: 3,
        escalation_recommended: true,
        action_required: TIMING_MODE_MISMATCH_ESCALATION_ACTION,
      },
    });

    callTool(call.primary, "c_sched", "prepare_booking", SCHEDULED_ARGS);
    callTool(
      call.primary,
      "c_chg",
      "prepare_booking_change",
      CHANGE_TO_ON_DEMAND_ARGS,
    );
    callTool(
      call.primary,
      "c_can",
      "prepare_booking_cancellation",
      CANCEL_ARGS,
    );
    callTool(call.primary, "c_ho", "request_handoff", HANDOFF_ARGS);
    await vi.advanceTimersByTimeAsync(100);
    expect(call.tools).toEqual([
      "prepare_booking",
      "prepare_booking_change",
      "prepare_booking_cancellation",
      "request_handoff",
    ]);
  });

  it("blocks Gemini negated tail across turnComplete and interrupted turns, allowing genuine new immediate (Finding 1)", async () => {
    for (const mode of ["turnComplete", "interrupted"] as const) {
      call = setup();
      await caller(call.route, 400, true);
      await caller(call.route, 1040, false);
      call.primary.message({
        serverContent: {
          inputTranscription: {
            text: "我要預約明天早上六點半，不是要你",
            finished: false,
          },
        },
      });
      callTool(call.primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
      speakAudioOnly(call.primary);
      if (mode === "interrupted") {
        call.primary.message({ serverContent: { interrupted: true } });
        call.primary.message({
          serverContent: {
            inputTranscription: { text: "馬上派車", finished: true },
          },
        });
        call.primary.message({ serverContent: { turnComplete: true } });
      } else {
        call.primary.message({ serverContent: { turnComplete: true } });
        call.primary.message({
          serverContent: {
            inputTranscription: { text: "馬上派車", finished: true },
          },
        });
      }
      callTool(call.primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
      callTool(call.primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);

      expect(call.tools, mode).toEqual([]);
      expect(toolResponses(call.primary), mode).toHaveLength(3);

      await caller(call.route, 400, true);
      await caller(call.route, 1040, false);
      call.primary.message({
        serverContent: {
          inputTranscription: { text: "現在就要", finished: true },
        },
      });
      callTool(call.primary, "c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(call.tools, `${mode} -> genuine new immediate`).toEqual([
        "prepare_booking",
      ]);

      call.route.close();
      call = undefined;
    }
  });

  it("blocks unfinished '現在' before '不行' and allows completed immediate controls (Finding 2)", async () => {
    call = setup();
    await caller(call.route, 400, true);
    await caller(call.route, 1040, false);
    call.primary.message({
      serverContent: { inputTranscription: { text: "明天", finished: true } },
    });
    callTool(call.primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
    speakAudioOnly(call.primary);
    call.primary.message({ serverContent: { turnComplete: true } });
    await caller(call.route, 400, true);
    await caller(call.route, 1040, false);
    call.primary.message({
      serverContent: { inputTranscription: { text: "現在", finished: false } },
    });
    callTool(call.primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
    call.primary.message({
      serverContent: { inputTranscription: { text: "不行", finished: true } },
    });
    callTool(call.primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
    await vi.advanceTimersByTimeAsync(100);

    expect(call.tools).toEqual([]);
    expect(toolResponses(call.primary)).toHaveLength(3);
    call.route.close();
    call = undefined;

    for (const seq of [
      [{ text: "現在", finished: true }],
      [
        { text: "現在", finished: false },
        { text: "", finished: true },
      ],
      [{ text: "現在就要", finished: true }],
      [{ text: "不要預約，現在就要", finished: true }],
    ]) {
      call = setup();
      call.primary.message({
        serverContent: { inputTranscription: { text: "明天", finished: true } },
      });
      callTool(call.primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
      speakAudioOnly(call.primary);
      call.primary.message({ serverContent: { turnComplete: true } });
      for (const chunk of seq) {
        call.primary.message({
          serverContent: { inputTranscription: chunk },
        });
      }
      callTool(call.primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(call.tools, JSON.stringify(seq)).toEqual(["prepare_booking"]);
      call.route.close();
      call = undefined;
    }
  });

  it("orders OpenAI out-of-order transcripts by inputSequence in NativeVoiceCallRoute (Finding 3)", async () => {
    // Forward stale immediate: u1="現在就要" arrives after u2="明天"
    let oai = setupOpenAi();
    try {
      oai.speechStart("u1");
      oai.speechStop("u1");
      oai.say("u2", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      oai.playModelAudio();
      oai.transcribe("u1", "現在就要");
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual([]);
      expect(oai.functionOutputs()).toHaveLength(3);
    } finally {
      oai.route.close();
    }

    // In-order control: u1="現在就要", u2="明天" -> blocked
    oai = setupOpenAi();
    try {
      oai.say("u1", "現在就要");
      oai.say("u2", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual([]);
      expect(oai.functionOutputs()).toHaveLength(1);
    } finally {
      oai.route.close();
    }

    // Reverse late older clue: u2="現在就要出發" arrives before u1="明天"
    oai = setupOpenAi();
    try {
      oai.speechStart("u1");
      oai.speechStop("u1");
      oai.speechStart("u2");
      oai.speechStop("u2");
      oai.transcribe("u2", "現在就要出發");
      oai.transcribe("u1", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
    } finally {
      oai.route.close();
    }

    // Neutral out-of-order: u2="從台北車站上車" arrives before u1="我要預約明天早上六點半"
    oai = setupOpenAi();
    try {
      oai.speechStart("u1");
      oai.speechStop("u1");
      oai.say("u2", "從台北車站上車");
      oai.transcribe("u1", "我要預約明天早上六點半");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual([]);
      expect(oai.functionOutputs()).toHaveLength(2);
    } finally {
      oai.route.close();
    }
  });

  it("blocks split punctuation time clues and >500-char clues on Gemini NativeVoiceCallRoute (Finding 4)", async () => {
    call = setup();
    call.primary.message({
      serverContent: { inputTranscription: { text: "6", finished: false } },
    });
    call.primary.message({
      serverContent: { inputTranscription: { text: ":", finished: false } },
    });
    call.primary.message({
      serverContent: { inputTranscription: { text: "30 am", finished: true } },
    });
    callTool(call.primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
    callTool(call.primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
    callTool(call.primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
    await vi.advanceTimersByTimeAsync(100);
    expect(call.tools).toEqual([]);
    expect(toolResponses(call.primary)).toHaveLength(3);
    call.route.close();
    call = undefined;

    call = setup();
    call.primary.message({
      serverContent: {
        inputTranscription: {
          text: `${"好".repeat(499)}明天`,
          finished: true,
        },
      },
    });
    callTool(call.primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
    callTool(call.primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
    callTool(call.primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
    await vi.advanceTimersByTimeAsync(100);
    expect(call.tools).toEqual([]);
    expect(toolResponses(call.primary)).toHaveLength(3);
  });

  it("counts R4 clarifications when Gemini emits audio between calls in the same turn (Finding 5)", async () => {
    call = setup();
    call.primary.message({
      serverContent: { inputTranscription: { text: "明天", finished: true } },
    });
    call.primary.message({
      toolCall: {
        functionCalls: [
          { id: "c1", name: "prepare_booking", args: ON_DEMAND_ARGS },
        ],
      },
    });
    await vi.advanceTimersByTimeAsync(140);
    const bytesBeforeC1 = call.carrier.sentAudioBytes;

    for (let i = 0; i < 5; i += 1) speakAudioOnly(call.primary);
    await vi.advanceTimersByTimeAsync(140);
    const bytesBeforeC2 = call.carrier.sentAudioBytes;
    call.primary.message({
      toolCall: {
        functionCalls: [
          { id: "c2", name: "prepare_booking", args: ON_DEMAND_ARGS },
        ],
      },
    });

    for (let i = 0; i < 5; i += 1) speakAudioOnly(call.primary);
    await vi.advanceTimersByTimeAsync(140);
    const bytesBeforeC3 = call.carrier.sentAudioBytes;
    call.primary.message({
      toolCall: {
        functionCalls: [
          { id: "c3", name: "prepare_booking", args: ON_DEMAND_ARGS },
        ],
      },
    });
    call.primary.message({ serverContent: { turnComplete: true } });
    await vi.advanceTimersByTimeAsync(100);

    expect([bytesBeforeC1, bytesBeforeC2, bytesBeforeC3]).toEqual([
      0, 800, 1600,
    ]);
    expect(call.tools).toEqual([]);
    const resps = toolResponses(call.primary);
    expect(resps).toHaveLength(3);
    expectTimingMismatchClarification(resps[0]!, "c1", 1);
    expectTimingMismatchClarification(resps[1]!, "c2", 2);
    expect(resps[2]!.response).toMatchObject({
      outcome: "needs_input",
      suggested_next_actions: ["prepare_booking", "request_handoff"],
      data: {
        clarification_count: 3,
        escalation_recommended: true,
        action_required: TIMING_MODE_MISMATCH_ESCALATION_ACTION,
      },
    });
    call.route.close();
    call = undefined;

    // Control: no audio between c1/c2/c3 stays at 1/1/1
    call = setup();
    call.primary.message({
      serverContent: { inputTranscription: { text: "明天", finished: true } },
    });
    call.primary.message({
      toolCall: {
        functionCalls: [
          { id: "c1", name: "prepare_booking", args: ON_DEMAND_ARGS },
        ],
      },
    });
    call.primary.message({
      toolCall: {
        functionCalls: [
          { id: "c2", name: "prepare_booking", args: ON_DEMAND_ARGS },
        ],
      },
    });
    call.primary.message({
      toolCall: {
        functionCalls: [
          { id: "c3", name: "prepare_booking", args: ON_DEMAND_ARGS },
        ],
      },
    });
    call.primary.message({ serverContent: { turnComplete: true } });
    await vi.advanceTimersByTimeAsync(100);
    expect(call.tools).toEqual([]);
    const noAudioResps = toolResponses(call.primary);
    expect(noAudioResps).toHaveLength(3);
    expectTimingMismatchClarification(noAudioResps[0]!, "c1", 1);
    expectTimingMismatchClarification(noAudioResps[1]!, "c2", 1);
    expectTimingMismatchClarification(noAudioResps[2]!, "c3", 1);
  });

  it("preserves OpenAI timing order when transcribe precedes speechStop and beyond 50 utterances in NativeVoiceCallRoute (Codex Finding 1)", async () => {
    // Repro 1A forward
    let oai = setupOpenAi();
    try {
      oai.speechStart("u1");
      oai.speechStop("u1");
      oai.speechStart("u2");
      oai.transcribe("u2", "明天");
      oai.speechStop("u2");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      oai.playModelAudio();
      oai.transcribe("u1", "現在就要");
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual([]);
      expect(oai.functionOutputs()).toHaveLength(3);
    } finally {
      oai.route.close();
    }

    // Repro 1A reverse
    oai = setupOpenAi();
    try {
      oai.speechStart("u1");
      oai.speechStop("u1");
      oai.speechStart("u2");
      oai.transcribe("u2", "現在就要出發");
      oai.speechStop("u2");
      oai.transcribe("u1", "明天");
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking", "prepare_booking"]);
    } finally {
      oai.route.close();
    }

    // 50-utterance control & 51-utterance eviction repro
    for (const total of [50, 51]) {
      oai = setupOpenAi();
      try {
        oai.speechStart("u1");
        oai.speechStop("u1");
        for (let i = 2; i < total; i += 1) {
          oai.say(`u${i}`, "從台北車站上車");
        }
        oai.say(`u${total}`, "明天");
        oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
        oai.playModelAudio();
        oai.transcribe("u1", "現在就要");
        oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
        oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(100);
        expect(oai.tools, `route cap fwd ${total}`).toEqual([]);
        expect(oai.functionOutputs(), `route cap fwd ${total}`).toHaveLength(3);
      } finally {
        oai.route.close();
      }

      oai = setupOpenAi();
      try {
        oai.speechStart("u1");
        oai.speechStop("u1");
        for (let i = 2; i < total; i += 1) {
          oai.say(`u${i}`, "從台北車站上車");
        }
        oai.say(`u${total}`, "現在就要出發");
        oai.transcribe("u1", "明天");
        oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
        oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(100);
        expect(oai.tools, `route cap rev ${total}`).toEqual([
          "prepare_booking",
          "prepare_booking",
        ]);
      } finally {
        oai.route.close();
      }
    }
  });

  it("merges OpenAI same-item content_index parts in NativeVoiceCallRoute (Codex Finding 2)", async () => {
    // Split clues
    for (const [label, parts] of [
      [
        "明天 0->1",
        [
          [0, "明"],
          [1, "天"],
        ],
      ],
      [
        "預約 0->1",
        [
          [0, "預"],
          [1, "約"],
        ],
      ],
    ] as const) {
      const oai = setupOpenAi();
      try {
        oai.speechStart("u1");
        oai.speechStop("u1");
        for (const [idx, text] of parts) oai.transcribe("u1", text, idx);
        oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
        oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
        oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(100);
        expect(oai.tools, label).toEqual([]);
        expect(oai.functionOutputs(), label).toHaveLength(3);
      } finally {
        oai.route.close();
      }
    }

    // Post-clue split negated immediate (0->1 and 1->0)
    for (const [label, parts] of [
      [
        "不是要你+馬上派車 0->1",
        [
          [0, "不是要你"],
          [1, "馬上派車"],
        ],
      ],
      [
        "不是要你+馬上派車 1->0",
        [
          [1, "馬上派車"],
          [0, "不是要你"],
        ],
      ],
      [
        "現在+不行 0->1",
        [
          [0, "現在"],
          [1, "不行"],
        ],
      ],
      [
        "現在+不行 1->0",
        [
          [1, "不行"],
          [0, "現在"],
        ],
      ],
    ] as const) {
      const oai = setupOpenAi();
      try {
        oai.say("u1", "明天");
        oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
        oai.playModelAudio();
        oai.speechStart("u2");
        oai.speechStop("u2");
        for (const [idx, text] of parts) oai.transcribe("u2", text, idx);
        oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
        oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(100);
        expect(oai.tools, label).toEqual([]);
        expect(oai.functionOutputs(), label).toHaveLength(3);
      } finally {
        oai.route.close();
      }
    }

    // Post-clue split unlock (0->1 and 1->0)
    for (const [label, parts] of [
      [
        "現+在就要 0->1",
        [
          [0, "現"],
          [1, "在就要"],
        ],
      ],
      [
        "現+在就要 1->0",
        [
          [1, "在就要"],
          [0, "現"],
        ],
      ],
      [
        "不要+預約，現在就要 0->1",
        [
          [0, "不要"],
          [1, "預約，現在就要"],
        ],
      ],
      [
        "不要+預約，現在就要 1->0",
        [
          [1, "預約，現在就要"],
          [0, "不要"],
        ],
      ],
    ] as const) {
      const oai = setupOpenAi();
      try {
        oai.say("u1", "明天");
        oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
        oai.playModelAudio();
        oai.speechStart("u2");
        oai.speechStop("u2");
        for (const [idx, text] of parts) oai.transcribe("u2", text, idx);
        oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
        oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(100);
        expect(oai.tools, label).toEqual([
          "prepare_booking",
          "prepare_booking",
        ]);
      } finally {
        oai.route.close();
      }
    }

    // Cross-utterance controls
    let oai = setupOpenAi();
    try {
      oai.say("u1", "明");
      oai.say("u2", "天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
    } finally {
      oai.route.close();
    }

    oai = setupOpenAi();
    try {
      oai.say("u1", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      oai.playModelAudio();
      oai.say("u2", "不是要你");
      oai.say("u3", "馬上派車");
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
    } finally {
      oai.route.close();
    }
  });

  it("excludes empty audio deltas from R4 clarification count in NativeVoiceCallRoute (Codex Finding 3)", async () => {
    const audio160 = Buffer.alloc(160, 0x7f).toString("base64");

    // Empty delta: sentAudioBytes 0/0/0 -> clarification_count 1/1/1
    let oai = setupOpenAi();
    try {
      oai.say("u1", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(140);
      const b1 = oai.carrier.sentAudioBytes;
      oai.playModelAudio("");
      await vi.advanceTimersByTimeAsync(140);
      const b2 = oai.carrier.sentAudioBytes;
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      oai.playModelAudio("");
      await vi.advanceTimersByTimeAsync(140);
      const b3 = oai.carrier.sentAudioBytes;
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect([b1, b2, b3]).toEqual([0, 0, 0]);
      expect(oai.tools).toEqual([]);
      const outs = oai.functionOutputs();
      expect(
        outs.map(
          (o) =>
            (o.response.data as { clarification_count: number })
              .clarification_count,
        ),
      ).toEqual([1, 1, 1]);
      expect(
        outs.map(
          (o) =>
            (o.response.data as { escalation_recommended: boolean })
              .escalation_recommended,
        ),
      ).toEqual([false, false, false]);
    } finally {
      oai.route.close();
    }

    // No-delta control: 0/0/0 -> 1/1/1
    oai = setupOpenAi();
    try {
      const emptyTurn = (id: string) => {
        oai.sendServer({
          type: "response.created",
          response: { id, status: "in_progress" },
        });
        oai.sendServer({
          type: "response.done",
          response: { id, status: "completed", output: [] },
        });
      };
      oai.say("u1", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(140);
      const b1 = oai.carrier.sentAudioBytes;
      emptyTurn("oai_empty_1");
      await vi.advanceTimersByTimeAsync(140);
      const b2 = oai.carrier.sentAudioBytes;
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      emptyTurn("oai_empty_2");
      await vi.advanceTimersByTimeAsync(140);
      const b3 = oai.carrier.sentAudioBytes;
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect([b1, b2, b3]).toEqual([0, 0, 0]);
      expect(oai.tools).toEqual([]);
      expect(
        oai
          .functionOutputs()
          .map(
            (o) =>
              (o.response.data as { clarification_count: number })
                .clarification_count,
          ),
      ).toEqual([1, 1, 1]);
    } finally {
      oai.route.close();
    }

    // Real 160-byte delta control: 0/160/320 -> 1/2/3 and escalates on c3
    oai = setupOpenAi();
    try {
      oai.say("u1", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(140);
      const b1 = oai.carrier.sentAudioBytes;
      oai.playModelAudio(audio160);
      await vi.advanceTimersByTimeAsync(140);
      const b2 = oai.carrier.sentAudioBytes;
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      oai.playModelAudio(audio160);
      await vi.advanceTimersByTimeAsync(140);
      const b3 = oai.carrier.sentAudioBytes;
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect([b1, b2, b3]).toEqual([0, 160, 320]);
      expect(oai.tools).toEqual([]);
      const outs = oai.functionOutputs();
      expect(
        outs.map(
          (o) =>
            (o.response.data as { clarification_count: number })
              .clarification_count,
        ),
      ).toEqual([1, 2, 3]);
      expect(
        outs.map(
          (o) =>
            (o.response.data as { escalation_recommended: boolean })
              .escalation_recommended,
        ),
      ).toEqual([false, false, true]);
    } finally {
      oai.route.close();
    }
  });

  it("blocks incomplete OpenAI content_index gaps in NativeVoiceCallRoute (Codex 60f5ce8c82 Finding 1)", async () => {
    const audio160 = Buffer.alloc(160, 0x7f).toString("base64");

    // Repro 1a: missing content_index 0
    let oai = setupOpenAi();
    try {
      oai.say("u1", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      oai.playModelAudio(audio160);
      oai.speechStart("u2");
      oai.speechStop("u2");
      oai.transcribe("u2", "馬上派車", 1);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      oai.transcribe("u2", "不是要你", 0);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      oai.say("u3", "現在就要");
      oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
      const outs = oai.functionOutputs();
      expect(outs.map((o) => [o.call_id, o.response.outcome])).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
        ["c4", "ok"],
      ]);
    } finally {
      oai.route.close();
    }

    // Repro 1b: missing middle content_index 1
    oai = setupOpenAi();
    try {
      oai.say("u1", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      oai.playModelAudio(audio160);
      oai.speechStart("u2");
      oai.speechStop("u2");
      oai.transcribe("u2", "我", 0);
      oai.transcribe("u2", "現在派車", 2);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      oai.transcribe("u2", "不要你", 1);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      oai.say("u3", "現在就要");
      oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
      const outs = oai.functionOutputs();
      expect(outs.map((o) => [o.call_id, o.response.outcome])).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
        ["c4", "ok"],
      ]);
    } finally {
      oai.route.close();
    }

    // Incomplete exception unlock stays blocked until index 0 arrives, then unlocks
    oai = setupOpenAi();
    try {
      oai.say("u1", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      oai.playModelAudio(audio160);
      oai.speechStart("u2");
      oai.speechStop("u2");
      oai.transcribe("u2", "預約，現在就要", 1);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      oai.transcribe("u2", "不要", 0);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
      const outs = oai.functionOutputs();
      expect(outs.map((o) => [o.call_id, o.response.outcome])).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "ok"],
      ]);
    } finally {
      oai.route.close();
    }

    // Positive control: single-part "現在" unlocks
    oai = setupOpenAi();
    try {
      oai.say("u1", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      oai.playModelAudio(audio160);
      oai.say("u2", "現在");
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
    } finally {
      oai.route.close();
    }
  });

  it("reorders OpenAI utterances by speech timing in NativeVoiceCallRoute (Codex 60f5ce8c82 Finding 2)", async () => {
    const audio160 = Buffer.alloc(160, 0x7f).toString("base64");
    const startAt = (
      oai: ReturnType<typeof setupOpenAi>,
      itemId: string,
      audioStartMs: number,
    ) =>
      oai.sendServer({
        type: "input_audio_buffer.speech_started",
        audio_start_ms: audioStartMs,
        item_id: itemId,
      });
    const stopAt = (
      oai: ReturnType<typeof setupOpenAi>,
      itemId: string,
      audioEndMs: number,
    ) =>
      oai.sendServer({
        type: "input_audio_buffer.speech_stopped",
        audio_end_ms: audioEndMs,
        item_id: itemId,
      });

    // Repro 2a forward: swapped speech_started
    let oai = setupOpenAi();
    try {
      startAt(oai, "u2", 2000);
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      oai.playModelAudio(audio160);
      oai.transcribe("u1", "現在就要");
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual([]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
      ]);

      // Newer u3 explicit unlock still unlocks
      startAt(oai, "u3", 4000);
      stopAt(oai, "u3", 5000);
      oai.transcribe("u3", "現在就要");
      oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
    } finally {
      oai.route.close();
    }

    // Repro 2a reverse
    oai = setupOpenAi();
    try {
      startAt(oai, "u2", 2000);
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "現在就要出發");
      oai.transcribe("u1", "明天");
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking", "prepare_booking"]);
    } finally {
      oai.route.close();
    }

    // Repro 2b forward: transcribe(u2) before all starts/stops
    oai = setupOpenAi();
    try {
      oai.transcribe("u2", "明天");
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      oai.playModelAudio(audio160);
      oai.transcribe("u1", "現在就要");
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual([]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
      ]);
    } finally {
      oai.route.close();
    }

    // Repro 2b reverse: transcribe(u2,"現在就要出發") before all starts/stops
    oai = setupOpenAi();
    try {
      oai.transcribe("u2", "現在就要出發");
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u1", "明天");
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking", "prepare_booking"]);
    } finally {
      oai.route.close();
    }

    // Late sole clue control
    oai = setupOpenAi();
    try {
      startAt(oai, "u2", 2000);
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "從台北車站上車");
      oai.transcribe("u1", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual([]);
      expect(oai.functionOutputs()).toHaveLength(1);
    } finally {
      oai.route.close();
    }
  });

  it("prevents unpositioned OpenAI utterances from unlocking clues in NativeVoiceCallRoute (Codex 300ecb987f Finding 1)", async () => {
    const audio160 = Buffer.alloc(160, 0x7f).toString("base64");
    const startAt = (
      oai: ReturnType<typeof setupOpenAi>,
      itemId: string,
      audioStartMs: number,
    ) =>
      oai.sendServer({
        type: "input_audio_buffer.speech_started",
        audio_start_ms: audioStartMs,
        item_id: itemId,
      });
    const stopAt = (
      oai: ReturnType<typeof setupOpenAi>,
      itemId: string,
      audioEndMs: number,
    ) =>
      oai.sendServer({
        type: "input_audio_buffer.speech_stopped",
        audio_end_ms: audioEndMs,
        item_id: itemId,
      });

    // Repro 1A: start(u1) with no transcript between c1 and c2
    let oai = setupOpenAi();
    try {
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "現在就要");
      oai.transcribe("u3", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u1", 0);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      stopAt(oai, "u1", 1000);
      startAt(oai, "u3", 4000);
      stopAt(oai, "u3", 5000);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u4", 6000);
      stopAt(oai, "u4", 7000);
      oai.transcribe("u4", "現在就要");
      oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
        ["c4", "ok"],
      ]);
    } finally {
      oai.route.close();
    }

    // Repro 1A variant: playModelAudio(160) + start/stop(u1) + neutral u1 between c1 and c2
    oai = setupOpenAi();
    try {
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "現在就要");
      oai.transcribe("u3", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.playModelAudio(audio160);
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "從台北車站上車");
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u3", 4000);
      stopAt(oai, "u3", 5000);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u4", 6000);
      stopAt(oai, "u4", 7000);
      oai.transcribe("u4", "現在就要");
      oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
        ["c4", "ok"],
      ]);
    } finally {
      oai.route.close();
    }

    // Control 1A without u1
    oai = setupOpenAi();
    try {
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "現在就要");
      oai.transcribe("u3", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u3", 4000);
      stopAt(oai, "u3", 5000);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u4", 6000);
      stopAt(oai, "u4", 7000);
      oai.transcribe("u4", "現在就要");
      oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
        ["c4", "ok"],
      ]);
    } finally {
      oai.route.close();
    }

    // Control 1A with start/stop(u3) before c1
    oai = setupOpenAi();
    try {
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "現在就要");
      startAt(oai, "u3", 4000);
      stopAt(oai, "u3", 5000);
      oai.transcribe("u3", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u1", 0);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      stopAt(oai, "u1", 1000);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u4", 6000);
      stopAt(oai, "u4", 7000);
      oai.transcribe("u4", "現在就要");
      oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
        ["c4", "ok"],
      ]);
    } finally {
      oai.route.close();
    }

    // Positive reverse control: untimed u1="明天" blocks until start/stop(u1, 0..1000) proves it older
    oai = setupOpenAi();
    try {
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "現在就要");
      oai.transcribe("u1", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "ok"],
      ]);
    } finally {
      oai.route.close();
    }

    // Repro 1B: untimed u1="現在就要" must NOT unlock u2="明天"
    oai = setupOpenAi();
    try {
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.playModelAudio(audio160);
      oai.transcribe("u1", "現在就要");
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u4", 6000);
      stopAt(oai, "u4", 7000);
      oai.transcribe("u4", "現在就要");
      oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
        ["c4", "ok"],
      ]);
    } finally {
      oai.route.close();
    }

    // Positive control for 1B: untimed u3="現在就要" unlocks once start/stop(u3, 4000..5000) proves it newer
    oai = setupOpenAi();
    try {
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.playModelAudio(audio160);
      oai.transcribe("u3", "現在就要");
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u3", 4000);
      stopAt(oai, "u3", 5000);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "ok"],
      ]);
    } finally {
      oai.route.close();
    }
  });

  it("blocks unlock on failed OpenAI content_index parts in NativeVoiceCallRoute (Codex 300ecb987f Finding 2)", async () => {
    const audio160 = Buffer.alloc(160, 0x7f).toString("base64");
    const startAt = (
      oai: ReturnType<typeof setupOpenAi>,
      itemId: string,
      audioStartMs: number,
    ) =>
      oai.sendServer({
        type: "input_audio_buffer.speech_started",
        audio_start_ms: audioStartMs,
        item_id: itemId,
      });
    const stopAt = (
      oai: ReturnType<typeof setupOpenAi>,
      itemId: string,
      audioEndMs: number,
    ) =>
      oai.sendServer({
        type: "input_audio_buffer.speech_stopped",
        audio_end_ms: audioEndMs,
        item_id: itemId,
      });
    const failTranscribe = (
      oai: ReturnType<typeof setupOpenAi>,
      itemId: string,
      contentIndex: number,
    ) =>
      oai.sendServer({
        type: "conversation.item.input_audio_transcription.failed",
        item_id: itemId,
        content_index: contentIndex,
        error: { type: "server_error", message: "asr failed" },
      });

    // Repro 2A: failed(u2, 1) before completed(u2, "現在", 0)
    let oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.playModelAudio(audio160);
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      failTranscribe(oai, "u2", 1);
      oai.transcribe("u2", "現在", 0);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u4", 6000);
      stopAt(oai, "u4", 7000);
      oai.transcribe("u4", "現在就要");
      oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
        ["c4", "ok"],
      ]);
    } finally {
      oai.route.close();
    }

    // Repro 2B: completed(u2, "現在", 0) before failed(u2, 1)
    oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.playModelAudio(audio160);
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "現在", 0);
      failTranscribe(oai, "u2", 1);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u4", 6000);
      stopAt(oai, "u4", 7000);
      oai.transcribe("u4", "現在就要");
      oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
        ["c4", "ok"],
      ]);
    } finally {
      oai.route.close();
    }

    // Repro 2C: late completed (1, "不行") after c2
    oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.playModelAudio(audio160);
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      failTranscribe(oai, "u2", 1);
      oai.transcribe("u2", "現在", 0);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.transcribe("u2", "不行", 1);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u4", 6000);
      stopAt(oai, "u4", 7000);
      oai.transcribe("u4", "現在就要");
      oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
        ["c4", "ok"],
      ]);
    } finally {
      oai.route.close();
    }

    // Control: single-part "現在" without failed unlocks c2
    oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.playModelAudio(audio160);
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "現在", 0);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
    } finally {
      oai.route.close();
    }

    // Control: no clue + failed does not intervene
    oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      failTranscribe(oai, "u1", 0);
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
    } finally {
      oai.route.close();
    }

    // Control: failure on other item u2 does not block complete u3="現在就要"
    oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.playModelAudio(audio160);
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      failTranscribe(oai, "u2", 1);
      startAt(oai, "u3", 4000);
      stopAt(oai, "u3", 5000);
      oai.transcribe("u3", "現在就要", 0);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
    } finally {
      oai.route.close();
    }

    // Control: arrived clue with failed tail still locks immediately
    oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "明天", 0);
      failTranscribe(oai, "u1", 1);
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual([]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([["c1", "needs_input"]]);
    } finally {
      oai.route.close();
    }

    // Positive: filling failed tail "現在"+"就要" unlocks
    oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.playModelAudio(audio160);
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      failTranscribe(oai, "u2", 1);
      oai.transcribe("u2", "現在", 0);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.transcribe("u2", "就要", 1);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "ok"],
      ]);
    } finally {
      oai.route.close();
    }
  });

  it("retains clues and negations across conflicting same-item same-index OpenAI redeliveries in NativeVoiceCallRoute (Codex f36587593a Finding 1)", async () => {
    const startAt = (
      oai: ReturnType<typeof setupOpenAi>,
      itemId: string,
      audioStartMs: number,
    ) =>
      oai.sendServer({
        type: "input_audio_buffer.speech_started",
        audio_start_ms: audioStartMs,
        item_id: itemId,
      });
    const stopAt = (
      oai: ReturnType<typeof setupOpenAi>,
      itemId: string,
      audioEndMs: number,
    ) =>
      oai.sendServer({
        type: "input_audio_buffer.speech_stopped",
        audio_end_ms: audioEndMs,
        item_id: itemId,
      });

    // Primary repro + overwrite variants (neutral, empty, immediate)
    for (const [label, second] of [
      ["neutral", "從台北車站上車"],
      ["empty", ""],
      ["immediate", "現在就要"],
    ] as const) {
      const oai = setupOpenAi();
      try {
        startAt(oai, "u1", 0);
        stopAt(oai, "u1", 1000);
        oai.transcribe("u1", "明天", 0);
        oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(100);
        oai.transcribe("u1", second, 0);
        oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(100);
        oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(100);
        startAt(oai, "u2", 2000);
        stopAt(oai, "u2", 3000);
        oai.transcribe("u2", "現在就要", 0);
        oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(100);
        expect(oai.tools, label).toEqual(["prepare_booking"]);
        expect(
          oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
          label,
        ).toEqual([
          ["c1", "needs_input"],
          ["c2", "needs_input"],
          ["c3", "needs_input"],
          ["c4", "ok"],
        ]);
      } finally {
        oai.route.close();
      }
    }

    // Both completed before c1
    let oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "明天", 0);
      oai.transcribe("u1", "從台北車站上車", 0);
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "現在就要", 0);
      oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
        ["c4", "ok"],
      ]);
    } finally {
      oai.route.close();
    }

    // Split clue overwrite
    oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "明", 0);
      oai.transcribe("u1", "天", 1);
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.transcribe("u1", "好", 1);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "現在就要", 0);
      oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
        ["c4", "ok"],
      ]);
    } finally {
      oai.route.close();
    }

    // Post-clue negation overwrite on u2
    oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "明天", 0);
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "不是要你馬上派車", 0);
      oai.transcribe("u2", "馬上派車", 0);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u3", 4000);
      stopAt(oai, "u3", 5000);
      oai.transcribe("u3", "現在就要", 0);
      oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
        ["c4", "ok"],
      ]);
    } finally {
      oai.route.close();
    }

    // No-clue conflicting neutral does not intervene
    oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "從台北車站上車", 0);
      oai.transcribe("u1", "到松山機場", 0);
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
    } finally {
      oai.route.close();
    }
  });

  it("compares OpenAI speech timing on shared basis in NativeVoiceCallRoute (Codex f36587593a Finding 2)", async () => {
    const startAt = (
      oai: ReturnType<typeof setupOpenAi>,
      itemId: string,
      audioStartMs: number,
    ) =>
      oai.sendServer({
        type: "input_audio_buffer.speech_started",
        audio_start_ms: audioStartMs,
        item_id: itemId,
      });
    const stopAt = (
      oai: ReturnType<typeof setupOpenAi>,
      itemId: string,
      audioEndMs: number,
    ) =>
      oai.sendServer({
        type: "input_audio_buffer.speech_stopped",
        audio_end_ms: audioEndMs,
        item_id: itemId,
      });

    // Primary repro: stop(u1,1000) -> start(u2,900) -> stop(u2,2000)
    let oai = setupOpenAi();
    try {
      stopAt(oai, "u1", 1000);
      startAt(oai, "u2", 900);
      stopAt(oai, "u2", 2000);
      oai.transcribe("u2", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.transcribe("u1", "現在就要");
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u1", 0);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u3", 4000);
      stopAt(oai, "u3", 5000);
      oai.transcribe("u3", "現在就要");
      oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
        ["c4", "ok"],
      ]);
    } finally {
      oai.route.close();
    }

    // Reverse 900..2000: c2 allowed immediately
    oai = setupOpenAi();
    try {
      stopAt(oai, "u1", 1000);
      startAt(oai, "u2", 900);
      stopAt(oai, "u2", 2000);
      oai.transcribe("u1", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.transcribe("u2", "現在就要");
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "ok"],
      ]);
    } finally {
      oai.route.close();
    }

    // Equal-timestamp 0/1000 forward + reverse
    oai = setupOpenAi();
    try {
      oai.speechStop("u1");
      oai.speechStart("u2");
      oai.speechStop("u2");
      oai.transcribe("u2", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.transcribe("u1", "現在就要");
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.speechStart("u1");
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.speechStart("u3");
      oai.speechStop("u3");
      oai.transcribe("u3", "現在就要");
      oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
        ["c4", "ok"],
      ]);
    } finally {
      oai.route.close();
    }

    oai = setupOpenAi();
    try {
      oai.speechStop("u1");
      oai.speechStart("u2");
      oai.speechStop("u2");
      oai.transcribe("u1", "明天");
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.transcribe("u2", "現在就要");
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "ok"],
      ]);
    } finally {
      oai.route.close();
    }
  });

  it("retains observed clues across split parts and finished chunks in NativeVoiceCallRoute (Codex cd321196d8 Finding 1)", async () => {
    const audio160 = Buffer.alloc(160, 0x7f).toString("base64");
    const startAt = (
      oai: ReturnType<typeof setupOpenAi>,
      itemId: string,
      audioStartMs: number,
    ) =>
      oai.sendServer({
        type: "input_audio_buffer.speech_started",
        audio_start_ms: audioStartMs,
        item_id: itemId,
      });
    const stopAt = (
      oai: ReturnType<typeof setupOpenAi>,
      itemId: string,
      audioEndMs: number,
    ) =>
      oai.sendServer({
        type: "input_audio_buffer.speech_stopped",
        audio_end_ms: audioEndMs,
        item_id: itemId,
      });

    // OpenAI primary repro
    let oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "in 15 min", 0);
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.transcribe("u1", "u", 1);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.transcribe("u1", "tes", 2);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "現在就要", 0);
      oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
        ["c4", "ok"],
      ]);
    } finally {
      oai.route.close();
    }

    // OpenAI split "ut" + "es" with 160-byte audio
    oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "in 15 min", 0);
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.playModelAudio(audio160);
      oai.transcribe("u1", "ut", 1);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.playModelAudio(audio160);
      oai.transcribe("u1", "es", 2);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "現在就要", 0);
      oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
        ["c4", "ok"],
      ]);
    } finally {
      oai.route.close();
    }

    // OpenAI two parts delivered before c1..c3
    oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "in 15 min", 0);
      oai.transcribe("u1", "u", 1);
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.transcribe("u1", "tes", 2);
      oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "現在就要", 0);
      oai.callTool("c5", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
        ["c4", "needs_input"],
        ["c5", "ok"],
      ]);
    } finally {
      oai.route.close();
    }

    // Gemini truncated finish repro in NativeVoiceCallRoute
    call = setup();
    try {
      call.primary.message({
        serverContent: {
          inputTranscription: { text: "in 15 min", finished: false },
        },
      });
      callTool(call.primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      call.primary.message({
        serverContent: { inputTranscription: { text: "u", finished: false } },
      });
      call.primary.message({
        serverContent: { inputTranscription: { text: "", finished: true } },
      });
      callTool(call.primary, "c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      call.primary.message({
        serverContent: { inputTranscription: { text: "好", finished: true } },
      });
      callTool(call.primary, "c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      call.primary.message({
        serverContent: {
          inputTranscription: { text: "現在就要", finished: true },
        },
      });
      callTool(call.primary, "c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(call.tools).toEqual(["prepare_booking"]);
      expect(
        toolResponses(call.primary).map((r) => [r.id, r.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
        ["c4", "ok"],
      ]);
    } finally {
      call.route.close();
      call = undefined;
    }
  });

  it("allows equivalent complete immediate unlock variants in NativeVoiceCallRoute (Codex cd321196d8 Finding 2)", async () => {
    const audio160 = Buffer.alloc(160, 0x7f).toString("base64");
    const startAt = (
      oai: ReturnType<typeof setupOpenAi>,
      itemId: string,
      audioStartMs: number,
    ) =>
      oai.sendServer({
        type: "input_audio_buffer.speech_started",
        audio_start_ms: audioStartMs,
        item_id: itemId,
      });
    const stopAt = (
      oai: ReturnType<typeof setupOpenAi>,
      itemId: string,
      audioEndMs: number,
    ) =>
      oai.sendServer({
        type: "input_audio_buffer.speech_stopped",
        audio_end_ms: audioEndMs,
        item_id: itemId,
      });

    // Primary repro: u1 POI -> c1 -> u2 "現在就要" + "現在就要 " -> c2, c3 ok
    let oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "我在七點半便利商店要叫車", 0);
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "現在就要", 0);
      oai.transcribe("u2", "現在就要 ", 0);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking", "prepare_booking"]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "ok"],
        ["c3", "ok"],
      ]);
    } finally {
      oai.route.close();
    }

    // Second variant moved after c2
    oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "我在七點半便利商店要叫車", 0);
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "現在就要", 0);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.transcribe("u2", "現在就要 ", 0);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking", "prepare_booking"]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "ok"],
        ["c3", "ok"],
      ]);
    } finally {
      oai.route.close();
    }

    // Reverse order & 現在 / 現在。
    for (const [label, v1, v2] of [
      ["reverse", "現在就要 ", "現在就要"],
      ["now-period", "現在", "現在。"],
    ] as const) {
      oai = setupOpenAi();
      try {
        startAt(oai, "u1", 0);
        stopAt(oai, "u1", 1000);
        oai.transcribe("u1", "我在七點半便利商店要叫車", 0);
        oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(100);
        startAt(oai, "u2", 2000);
        stopAt(oai, "u2", 3000);
        oai.transcribe("u2", v1, 0);
        oai.transcribe("u2", v2, 0);
        oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(100);
        expect(oai.tools, label).toEqual(["prepare_booking"]);
        expect(
          oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
          label,
        ).toEqual([
          ["c1", "needs_input"],
          ["c2", "ok"],
        ]);
      } finally {
        oai.route.close();
      }
    }

    // Existing booking inquiry recovery without escalation
    oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "我想查我明天的預約單", 0);
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.playModelAudio(audio160);
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "現在就要", 0);
      oai.transcribe("u2", "現在就要 ", 0);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual(["prepare_booking"]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "ok"],
      ]);
    } finally {
      oai.route.close();
    }

    // Negative controls: negation, gap, failed part, cross-part "in" + " " + "15 minutes"
    oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "我在七點半便利商店要叫車", 0);
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "現在就要", 0);
      oai.transcribe("u2", "現在不行", 0);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual([]);
    } finally {
      oai.route.close();
    }

    oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "我在七點半便利商店要叫車", 0);
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "現在就要", 1);
      oai.transcribe("u2", "現在就要 ", 1);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual([]);
    } finally {
      oai.route.close();
    }

    oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "我在七點半便利商店要叫車", 0);
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "現在就要", 0);
      oai.transcribe("u2", "現在就要 ", 0);
      oai.sendServer({
        type: "conversation.item.input_audio_transcription.failed",
        item_id: "u2",
        content_index: 1,
        error: { message: "transcription failed" },
      });
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual([]);
    } finally {
      oai.route.close();
    }

    oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "in", 0);
      oai.transcribe("u1", " ", 1);
      oai.transcribe("u1", "15 minutes", 2);
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools).toEqual([]);
    } finally {
      oai.route.close();
    }
  });

  it("retains clues and contiguous prefixes across out-of-order OpenAI arrivals in NativeVoiceCallRoute (Codex 6147594364 Finding 1)", async () => {
    const audio160 = Buffer.alloc(160, 0x7f).toString("base64");
    const startAt = (
      oai: ReturnType<typeof setupOpenAi>,
      itemId: string,
      audioStartMs: number,
    ) =>
      oai.sendServer({
        type: "input_audio_buffer.speech_started",
        audio_start_ms: audioStartMs,
        item_id: itemId,
      });
    const stopAt = (
      oai: ReturnType<typeof setupOpenAi>,
      itemId: string,
      audioEndMs: number,
    ) =>
      oai.sendServer({
        type: "input_audio_buffer.speech_stopped",
        audio_end_ms: audioEndMs,
        item_id: itemId,
      });

    // Group 1 primary: start/stop(u1) -> (1,"u") -> (0,"in 15 min") -> c1, c2 -> (2,"tes") -> c3 -> u2 "現在就要" -> c4
    let oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "u", 1);
      oai.transcribe("u1", "in 15 min", 0);
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.transcribe("u1", "tes", 2);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "現在就要", 0);
      oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools, "g1-primary").toEqual(["prepare_booking"]);
      expect(
        oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
        "g1-primary",
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
        ["c4", "ok"],
      ]);
    } finally {
      oai.route.close();
    }

    // Group 1 variants: "ut" + "es" with and without audio160 between c1 and c2
    for (const withAudio of [false, true]) {
      oai = setupOpenAi();
      try {
        startAt(oai, "u1", 0);
        stopAt(oai, "u1", 1000);
        oai.transcribe("u1", "ut", 1);
        oai.transcribe("u1", "in 15 min", 0);
        oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(100);
        if (withAudio) oai.playModelAudio(audio160);
        oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(100);
        oai.transcribe("u1", "es", 2);
        oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(100);
        startAt(oai, "u2", 2000);
        stopAt(oai, "u2", 3000);
        oai.transcribe("u2", "現在就要", 0);
        oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(100);
        expect(oai.tools, `g1-ut-${withAudio}`).toEqual(["prepare_booking"]);
        expect(
          oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
          `g1-ut-${withAudio}`,
        ).toEqual([
          ["c1", "needs_input"],
          ["c2", "needs_input"],
          ["c3", "needs_input"],
          ["c4", "ok"],
        ]);
      } finally {
        oai.route.close();
      }
    }

    // Group 1 4-part prefix: ["in ", "15 min", "u", "tes"] arriving 2 -> 1 -> 0
    oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "u", 2);
      oai.transcribe("u1", "15 min", 1);
      oai.transcribe("u1", "in ", 0);
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.transcribe("u1", "tes", 3);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "現在就要", 0);
      oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools, "g1-prefix4").toEqual(["prepare_booking"]);
    } finally {
      oai.route.close();
    }

    // Group 1 controls: forward 0->1 and all-3-before-c1
    for (const label of ["forward", "all-before-c1"] as const) {
      oai = setupOpenAi();
      try {
        startAt(oai, "u1", 0);
        stopAt(oai, "u1", 1000);
        if (label === "forward") {
          oai.transcribe("u1", "in 15 min", 0);
          oai.transcribe("u1", "u", 1);
          oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
          await vi.advanceTimersByTimeAsync(100);
          oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
          await vi.advanceTimersByTimeAsync(100);
          oai.transcribe("u1", "tes", 2);
          oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
          await vi.advanceTimersByTimeAsync(100);
        } else {
          oai.transcribe("u1", "u", 1);
          oai.transcribe("u1", "in 15 min", 0);
          oai.transcribe("u1", "tes", 2);
          oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
          await vi.advanceTimersByTimeAsync(100);
          oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
          await vi.advanceTimersByTimeAsync(100);
          oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
          await vi.advanceTimersByTimeAsync(100);
        }
        startAt(oai, "u2", 2000);
        stopAt(oai, "u2", 3000);
        oai.transcribe("u2", "現在就要", 0);
        oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(100);
        expect(oai.tools, `g1-ctrl-${label}`).toEqual(["prepare_booking"]);
      } finally {
        oai.route.close();
      }
    }

    // Group 2 (already-locked): u1 "明天" -> c1 -> audio160 -> u2 reverse/forward -> c2 -> tail -> c3 -> u3 -> c4
    for (const [label, parts, reverse] of [
      ["in-15-min-rev", ["現在就要 in 15 min", "u", "tes"], true],
      ["in-15-min-fwd", ["現在就要 in 15 min", "u", "tes"], false],
      ["6-30-am-rev", ["現在就要 6:30", "a", "m"], true],
      ["6-30-am-fwd", ["現在就要 6:30", "a", "m"], false],
    ] as const) {
      oai = setupOpenAi();
      try {
        startAt(oai, "u1", 0);
        stopAt(oai, "u1", 1000);
        oai.transcribe("u1", "明天", 0);
        oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(100);
        oai.playModelAudio(audio160);
        startAt(oai, "u2", 2000);
        stopAt(oai, "u2", 3000);
        if (reverse) {
          oai.transcribe("u2", parts[1], 1);
          oai.transcribe("u2", parts[0], 0);
        } else {
          oai.transcribe("u2", parts[0], 0);
          oai.transcribe("u2", parts[1], 1);
        }
        oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(100);
        oai.transcribe("u2", parts[2], 2);
        oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(100);
        startAt(oai, "u3", 4000);
        stopAt(oai, "u3", 5000);
        oai.transcribe("u3", "現在就要", 0);
        oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(100);
        expect(oai.tools, `g2-${label}`).toEqual(["prepare_booking"]);
        expect(
          oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
          `g2-${label}`,
        ).toEqual([
          ["c1", "needs_input"],
          ["c2", "needs_input"],
          ["c3", "needs_input"],
          ["c4", "ok"],
        ]);
      } finally {
        oai.route.close();
      }
    }

    // Group 2 4-part prefix variant
    oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "明天", 0);
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.playModelAudio(audio160);
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "u", 2);
      oai.transcribe("u2", "15 min", 1);
      oai.transcribe("u2", "現在就要 in ", 0);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      oai.transcribe("u2", "tes", 3);
      oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u3", 4000);
      stopAt(oai, "u3", 5000);
      oai.transcribe("u3", "現在就要", 0);
      oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools, "g2-prefix4").toEqual(["prepare_booking"]);
    } finally {
      oai.route.close();
    }

    // Reverse exception control: "不要" + "預約，現在就要" arriving 1 -> 0 unlocks
    oai = setupOpenAi();
    try {
      startAt(oai, "u1", 0);
      stopAt(oai, "u1", 1000);
      oai.transcribe("u1", "明天", 0);
      oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(oai, "u2", 2000);
      stopAt(oai, "u2", 3000);
      oai.transcribe("u2", "預約，現在就要", 1);
      oai.transcribe("u2", "不要", 0);
      oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(oai.tools, "exc-rev").toEqual(["prepare_booking"]);
    } finally {
      oai.route.close();
    }
  });

  it("handles OpenAI >256 variant combinations for F (lock) and A (equivalent unlock) on formal NativeVoiceCallRoute (Codex b497c718 Findings 1 & 2)", async () => {
    const audio160 = Buffer.alloc(160, 0x55).toString("base64");
    const startAt = (
      oai: ReturnType<typeof setupOpenAi>,
      itemId: string,
      audioStartMs: number,
    ) => {
      oai.sendServer({
        type: "input_audio_buffer.speech_started",
        audio_start_ms: audioStartMs,
        item_id: itemId,
      });
    };
    const stopAt = (
      oai: ReturnType<typeof setupOpenAi>,
      itemId: string,
      audioEndMs: number,
    ) => {
      oai.sendServer({
        type: "input_audio_buffer.speech_stopped",
        audio_end_ms: audioEndMs,
        item_id: itemId,
      });
    };

    const F = [
      ["請十 ", "分", "鐘", "後", "來", "接", "我"],
      ["請十 ", "分 ", "钟", "后", "来", "接 ", "我。"],
      ["請十 ", " 分", "鐘 ", "後 ", "來 ", "接 ", "我。"],
      ["請十", "分", "鐘", "後", "來", "接", "我"],
    ] as const;
    const A = [
      ["不要", "預", "約", "，", "現在就", "要"],
      ["不要 ", "预", "约", ",", "现在就", "要。"],
      ["不要\u3000", "預", "約 ", "， ", "現在就", "要 "],
    ] as const;

    // Finding 1: F forward, no-audio, reverse column order, and controls
    for (const [label, rows, withAudio, reverseCols] of [
      ["F-fwd-audio", F, true, false],
      ["F-fwd-no-audio", F, false, false],
      ["F-rev-audio", F, true, true],
      ["F-last-only", [F[3]], true, false],
      ["F-last-first", [F[3], F[0], F[1], F[2]], true, false],
      [
        "F-row2-col4",
        [F[0], F[1], ["請十 ", " 分", "鐘 ", "後 ", "來", "接 ", "我。"], F[3]],
        true,
        false,
      ],
    ] as const) {
      const oai = setupOpenAi();
      try {
        startAt(oai, "u1", 0);
        stopAt(oai, "u1", 1000);
        for (const row of rows) {
          const indices = reverseCols
            ? [...row.keys()].reverse()
            : [...row.keys()];
          for (const idx of indices) {
            oai.transcribe("u1", row[idx]!, idx);
          }
        }
        oai.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(100);
        if (withAudio) oai.playModelAudio(audio160);
        oai.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(100);
        startAt(oai, "u2", 2000);
        stopAt(oai, "u2", 3000);
        oai.transcribe("u2", "好", 0);
        oai.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(100);
        startAt(oai, "u3", 4000);
        stopAt(oai, "u3", 5000);
        oai.transcribe("u3", "現在就要", 0);
        oai.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
        await vi.advanceTimersByTimeAsync(100);
        expect(oai.tools, label).toEqual(["prepare_booking"]);
        expect(
          oai.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
          label,
        ).toEqual([
          ["c1", "needs_input"],
          ["c2", "needs_input"],
          ["c3", "needs_input"],
          ["c4", "ok"],
        ]);
      } finally {
        oai.route.close();
      }
    }

    // Finding 2: A after POI clue (only c1 blocked; c2..c4 ok)
    const aPoi = setupOpenAi();
    try {
      startAt(aPoi, "u1", 0);
      stopAt(aPoi, "u1", 1000);
      aPoi.transcribe("u1", "我在七點半便利商店要叫車", 0);
      aPoi.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      aPoi.playModelAudio(audio160);
      startAt(aPoi, "u2", 2000);
      stopAt(aPoi, "u2", 3000);
      for (const row of A) {
        row.forEach((part, idx) => aPoi.transcribe("u2", part, idx));
      }
      aPoi.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      aPoi.playModelAudio(audio160);
      aPoi.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(aPoi, "u3", 4000);
      stopAt(aPoi, "u3", 5000);
      aPoi.transcribe("u3", "現在就要", 0);
      aPoi.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(aPoi.tools).toEqual([
        "prepare_booking",
        "prepare_booking",
        "prepare_booking",
      ]);
      expect(
        aPoi.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "ok"],
        ["c3", "ok"],
        ["c4", "ok"],
      ]);
    } finally {
      aPoi.route.close();
    }

    // Finding 2: existing booking inquiry, c2 after A[0], no re-lock after A[1..2]
    const aInquiry = setupOpenAi();
    try {
      startAt(aInquiry, "u1", 0);
      stopAt(aInquiry, "u1", 1000);
      aInquiry.transcribe("u1", "我想查我明天的預約單", 0);
      aInquiry.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      aInquiry.playModelAudio(audio160);
      startAt(aInquiry, "u2", 2000);
      stopAt(aInquiry, "u2", 3000);
      A[0].forEach((part, idx) => aInquiry.transcribe("u2", part, idx));
      aInquiry.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      A[1].forEach((part, idx) => aInquiry.transcribe("u2", part, idx));
      A[2].forEach((part, idx) => aInquiry.transcribe("u2", part, idx));
      aInquiry.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(aInquiry, "u3", 4000);
      stopAt(aInquiry, "u3", 5000);
      aInquiry.transcribe("u3", "現在就要", 0);
      aInquiry.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(aInquiry.tools).toEqual([
        "prepare_booking",
        "prepare_booking",
        "prepare_booking",
      ]);
      expect(
        aInquiry.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "ok"],
        ["c3", "ok"],
        ["c4", "ok"],
      ]);
    } finally {
      aInquiry.route.close();
    }

    // Finding 2 negative control: conflict variant blocks c2/c3 until u3
    const aConflict = setupOpenAi();
    try {
      startAt(aConflict, "u1", 0);
      stopAt(aConflict, "u1", 1000);
      aConflict.transcribe("u1", "我在七點半便利商店要叫車", 0);
      aConflict.callTool("c1", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      aConflict.playModelAudio(audio160);
      startAt(aConflict, "u2", 2000);
      stopAt(aConflict, "u2", 3000);
      for (const row of A) {
        row.forEach((part, idx) => aConflict.transcribe("u2", part, idx));
      }
      aConflict.transcribe("u2", "現在不行", 5);
      aConflict.callTool("c2", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      aConflict.playModelAudio(audio160);
      aConflict.callTool("c3", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      startAt(aConflict, "u3", 4000);
      stopAt(aConflict, "u3", 5000);
      aConflict.transcribe("u3", "現在就要", 0);
      aConflict.callTool("c4", "prepare_booking", ON_DEMAND_ARGS);
      await vi.advanceTimersByTimeAsync(100);
      expect(aConflict.tools).toEqual(["prepare_booking"]);
      expect(
        aConflict.functionOutputs().map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
        ["c4", "ok"],
      ]);
    } finally {
      aConflict.route.close();
    }
  });
});
