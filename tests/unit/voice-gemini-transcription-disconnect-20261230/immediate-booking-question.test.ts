import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceToolExecutionResult } from "@drts/contracts";
import {
  TIMING_MODE_MISMATCH_CLARIFICATION_ACTION,
  TIMING_MODE_MISMATCH_ESCALATION_ACTION,
} from "../../../apps/voice-media-worker/src/providers/native-voice/booking-timing-intent";
import { ImmediateBookingQuestionGuard } from "../../../apps/voice-media-worker/src/providers/native-voice/immediate-booking-question";
import type {
  NativeVoiceDuplexEvent,
  NativeVoiceTransportEvent,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import { OpenAiRealtimeDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import { ExternalMediaSocket } from "../../../apps/voice-media-worker/src/pbx/external-media-socket";
import type { PbxWebSocketEvent } from "../../../apps/voice-media-worker/src/pbx/pbx-websocket-transport";
import { createNativeToolCallExecutor } from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";
import { NativeVoiceCallRoute } from "../../../apps/voice-media-worker/src/server/native-voice-route";
import type { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";
import { makeSpeechMuLawFrame } from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";

const SESSION_ID = "n1-n5-route-session";
const FRAME_BYTES = 160;
const SILENCE_FRAME = new Uint8Array(FRAME_BYTES).fill(0xff);
const SPEECH_FRAME = makeSpeechMuLawFrame();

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
    pickup_at: "2026-12-31T06:30:00+08:00",
    time_zone: "Asia/Taipei",
  },
  passenger_count: 1,
};

const NON_EMPTY_MODEL_PCM = Buffer.from(
  Int16Array.from({ length: 6 }, (_, i) => (i % 2 === 0 ? 4_000 : -4_000))
    .buffer,
).toString("base64");

const ALL_ZERO_MODEL_PCM = Buffer.from(new Int16Array(6).buffer).toString(
  "base64",
);

const SHORT_MODEL_PCM = Buffer.from(
  Int16Array.of(5_000, -5_000).buffer,
).toString("base64");

// 480 PCM16 samples all equal to 1 (20ms at 24 kHz): encodes to μ-law 0xff and
// decodes back to all zeros on the carrier leg.
const SUB_ULAW_MODEL_PCM = Buffer.from(
  Int16Array.from({ length: 480 }, () => 1).buffer,
).toString("base64");

const RESERVATION_TEXT = "我要預約明天早上六點半的一般計程車 0912345678";
const IMMEDIATE_TEXT = "我現在就要出發";

type WireListener = (event: NativeVoiceTransportEvent) => void;

class RealisticGeminiWire implements NativeVoiceTransportLike {
  readonly sent: Record<string, unknown>[] = [];
  private readonly listeners = new Map<string, WireListener[]>();
  private transcriptionRequested = false;

  addEventListener(type: string, listener: WireListener) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  send(data: string | Uint8Array) {
    if (typeof data !== "string") return;
    const parsed = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(parsed);
    const setup = parsed.setup as Record<string, unknown> | undefined;
    if (setup) {
      this.transcriptionRequested = setup.inputAudioTranscription !== undefined;
    }
  }

  close() {
    this.emit("close");
  }

  open(sessionId = "gem-wire") {
    this.emit("open");
    this.message({ setupComplete: { sessionId } });
  }

  message(payload: Record<string, unknown>) {
    this.emit("message", { data: JSON.stringify(payload) });
  }

  isTranscriptionRequested(): boolean {
    return this.transcriptionRequested;
  }

  /** Emits inputTranscription ONLY if setup requested inputAudioTranscription. */
  emitTranscriptIfRequested(text: string, finished = true) {
    if (!this.transcriptionRequested) return;
    this.message({ serverContent: { inputTranscription: { text, finished } } });
  }

  private emit(type: string, event: NativeVoiceTransportEvent = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

class RealisticOpenAiWire implements NativeVoiceTransportLike {
  readonly sent: Record<string, unknown>[] = [];
  private readonly listeners = new Map<string, WireListener[]>();
  private transcriptionRequested = false;
  private seq = 0;

  addEventListener(type: string, listener: WireListener) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  send(data: string | Uint8Array) {
    if (typeof data !== "string") return;
    const parsed = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(parsed);
    if (parsed.type === "session.update") {
      const session = parsed.session as
        | { audio?: { input?: { transcription?: unknown } } }
        | undefined;
      this.transcriptionRequested =
        session?.audio?.input?.transcription != null;
    }
  }

  close() {
    this.emit("close");
  }

  open(sessionId = "oai-wire") {
    this.emit("open");
    this.sendServer({
      type: "session.created",
      session: { id: sessionId, type: "realtime" },
    });
  }

  sendServer(payload: Record<string, unknown>) {
    this.emit("message", {
      data: JSON.stringify({ event_id: `oai_${++this.seq}`, ...payload }),
    });
  }

  isTranscriptionRequested(): boolean {
    return this.transcriptionRequested;
  }

  /** Emits input_audio_transcription.completed ONLY when configured. */
  emitTranscriptIfRequested(itemId: string, transcript: string) {
    if (!this.transcriptionRequested) return;
    this.sendServer({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: itemId,
      content_index: 0,
      transcript,
    });
  }

  private emit(type: string, event: NativeVoiceTransportEvent = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function geminiToolResponses(wire: RealisticGeminiWire) {
  return wire.sent
    .filter((frame) => "toolResponse" in frame)
    .flatMap(
      (frame) =>
        (
          frame.toolResponse as {
            functionResponses: Array<{
              id: string;
              name: string;
              response: Record<string, unknown>;
            }>;
          }
        ).functionResponses,
    );
}

function openAiFunctionOutputs(wire: RealisticOpenAiWire) {
  return wire.sent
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
}

function createGeminiSessionRig(enableMainDialogueInputTranscription = false) {
  const wires: RealisticGeminiWire[] = [];
  const events: NativeVoiceDuplexEvent[] = [];
  const session = new GeminiLiveDuplexSession(
    () => {
      const wire = new RealisticGeminiWire();
      wires.push(wire);
      return wire;
    },
    {
      url: "wss://example.invalid/gemini",
      headers: {},
      model: "gemini-live-2.5-flash-native-audio",
      voice: "Aoede",
      now: () => new Date("2026-12-30T05:00:00Z"),
      ...(enableMainDialogueInputTranscription
        ? { enableMainDialogueInputTranscription: true }
        : {}),
    },
  );
  session.onEvent((event) => events.push(event));

  const connect = async (sessionId = "gem-1") => {
    const p = session.connect();
    const wire = wires.at(-1)!;
    wire.open(sessionId);
    await p;
    return wire;
  };
  const reconnect = async (sessionId = "gem-2") => {
    const p = session.reconnect();
    const wire = wires.at(-1)!;
    wire.open(sessionId);
    await p;
    return wire;
  };
  const callTool = (
    wire: RealisticGeminiWire,
    id: string,
    name: string,
    args: Record<string, unknown>,
  ) => wire.message({ toolCall: { functionCalls: [{ id, name, args }] } });
  const playModelAudio = (
    wire: RealisticGeminiWire,
    data = NON_EMPTY_MODEL_PCM,
  ) =>
    wire.message({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data } }],
        },
        turnComplete: true,
      },
    });
  const proposals = () => events.filter((e) => e.kind === "tool_proposal");
  return {
    session,
    wires,
    events,
    connect,
    reconnect,
    callTool,
    playModelAudio,
    proposals,
  };
}

class CarrierWire {
  private readonly listeners = new Map<
    string,
    Array<(event: PbxWebSocketEvent) => void>
  >();
  private playedUntil = 0;
  private queueGeneration = 0;

  addEventListener(type: string, listener: (event: PbxWebSocketEvent) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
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
    setTimeout(
      () => {
        if (generation !== this.queueGeneration) return;
        this.receive(`MEDIA_BUFFERING_COMPLETED ${marker}`);
      },
      Math.max(0, this.playedUntil - performance.now()),
    );
  }

  close() {}

  receive(data: string) {
    for (const listener of this.listeners.get("message") ?? []) {
      listener({ data });
    }
  }
}

function createRoutePbx() {
  const carrier = new CarrierWire();
  const media = new ExternalMediaSocket(
    "conn-n1n5",
    carrier as never,
    {
      handleExternalMediaTextFrame: (_connectionId: string, text: string) =>
        text === "MEDIA_START"
          ? {
              kind: "media_start",
              sessionId: SESSION_ID,
              optimalFrameSize: 160,
            }
          : {
              kind: "media_buffering_completed",
              sessionId: SESSION_ID,
              markerId: text.split(" ")[1],
            },
    } as never,
  );
  carrier.receive("MEDIA_START");
  return {
    pbx: {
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
    },
    media,
  };
}

function createRouteApiClient(
  tools: string[],
  customHandler?: (
    name: string,
    args: Record<string, unknown>,
  ) => VoiceToolExecutionResult,
) {
  return {
    getSession: async () => ({
      session: {
        voiceSessionId: SESSION_ID,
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
      const { name, args } = request.toolCall;
      tools.push(name);
      if (customHandler) return customHandler(name, args);
      return {
        tool: name,
        outcome: "ok",
        data: {},
        correlation_ref: `exec_${tools.length}`,
      } as VoiceToolExecutionResult;
    },
    markConfirmationReadbackCompleted: vi.fn(),
  } as unknown as VoiceApiClient;
}

function setupGeminiRoute(options?: {
  enableMainDialogueInputTranscription?: boolean;
  customHandler?: (
    name: string,
    args: Record<string, unknown>,
  ) => VoiceToolExecutionResult;
}) {
  const { pbx } = createRoutePbx();
  const tools: string[] = [];
  const client = createRouteApiClient(tools, options?.customHandler);
  const execute = createNativeToolCallExecutor(client);
  const wires: RealisticGeminiWire[] = [];
  let sessionRef!: GeminiLiveDuplexSession;
  const route = new NativeVoiceCallRoute({
    sessionId: SESSION_ID,
    scopeId: "scope",
    principalId: "native_voice_provider",
    pbx,
    outputSampleRateHz: 8_000,
    createDuplexSession: () => {
      sessionRef = new GeminiLiveDuplexSession(
        () => {
          const wire = new RealisticGeminiWire();
          wires.push(wire);
          return wire;
        },
        {
          url: "wss://example.invalid/gemini",
          headers: {},
          model: "gemini-live-2.5-flash-native-audio",
          voice: "Aoede",
          now: () => new Date("2026-12-30T05:00:00Z"),
          ...(options?.enableMainDialogueInputTranscription
            ? { enableMainDialogueInputTranscription: true }
            : {}),
        },
      );
      return sessionRef;
    },
    executeToolCall: (proposal, callId, signal, meta) =>
      execute(SESSION_ID, proposal, callId, signal, meta),
    playConfirmationReadback: async () => true,
  });
  const primary = wires[0]!;
  primary.open("gem-route-1");
  return { route, session: sessionRef, primary, wires, tools };
}

function setupOpenAiRoute() {
  const { pbx } = createRoutePbx();
  const tools: string[] = [];
  const client = createRouteApiClient(tools);
  const execute = createNativeToolCallExecutor(client);
  const wires: RealisticOpenAiWire[] = [];
  const route = new NativeVoiceCallRoute({
    sessionId: SESSION_ID,
    scopeId: "scope",
    principalId: "native_voice_provider",
    pbx,
    outputSampleRateHz: 8_000,
    createDuplexSession: () => {
      const session = new OpenAiRealtimeDuplexSession(
        () => {
          const wire = new RealisticOpenAiWire();
          wires.push(wire);
          return wire;
        },
        "wss://example.invalid/openai",
        "offline-test-token",
        undefined,
        { now: () => new Date("2026-12-30T05:00:00Z") },
      );
      session.configureInputTranscription("whisper-1");
      return session;
    },
    executeToolCall: (proposal, callId, signal, meta) =>
      execute(SESSION_ID, proposal, callId, signal, meta),
    playConfirmationReadback: async () => true,
  });
  const primary = wires[0]!;
  primary.open("oai-route-1");
  return { route, primary, wires, tools };
}

const flushAsync = async (ms = 20) => {
  await vi.advanceTimersByTimeAsync(ms);
};

describe("ImmediateBookingQuestionGuard unit state machine (N1-N4)", () => {
  it("enforces N1 -> N2 -> N3 -> N4 strictly with zero PII in snapshots/responses", () => {
    const guard = new ImmediateBookingQuestionGuard();
    const onDemand = { name: "prepare_booking" as const, args: ON_DEMAND_ARGS };
    const scheduled = {
      name: "prepare_booking" as const,
      args: SCHEDULED_ARGS,
    };

    // N1: initial on_demand blocked
    const r1 = guard.checkToolCall(onDemand, "c1");
    expect(r1).toMatchObject({
      tool: "prepare_booking",
      outcome: "needs_input",
      retryable: true,
      suggested_next_actions: ["prepare_booking"],
      data: {
        clarification_required: true,
        reason: "timing_mode_mismatch",
        requested_mode: "on_demand",
        clarification_count: 1,
        escalation_recommended: false,
        action_required: TIMING_MODE_MISMATCH_CLARIFICATION_ACTION,
      },
    });
    expect(r1?.data).not.toHaveProperty("expected_mode");

    // Consecutive retry without model audio stays blocked and does not increment count.
    const r1Retry = guard.checkToolCall(onDemand, "c2");
    expect(r1Retry?.data.clarification_count).toBe(1);

    // Model audio moves to awaiting_caller; caller speech moves to ready.
    guard.noteModelAudio();
    expect(guard.getSnapshot().phase).toBe("awaiting_caller");
    const r2 = guard.checkToolCall(onDemand, "c3");
    expect(r2?.data.clarification_count).toBe(2);
    expect(guard.getSnapshot().phase).toBe("awaiting_audio");

    guard.noteModelAudio();
    guard.noteCallerSpeech();
    expect(guard.getSnapshot().phase).toBe("ready");
    // Single-use unlock: first on_demand passes and consumes ready -> idle.
    expect(guard.checkToolCall(onDemand, "c4")).toBeNull();
    expect(guard.getSnapshot().phase).toBe("idle");

    // Immediate duplicate on_demand is blocked again and increments count.
    const r3 = guard.checkToolCall(onDemand, "c4_dup");
    expect(r3).toMatchObject({
      outcome: "needs_input",
      suggested_next_actions: ["prepare_booking", "request_handoff"],
      data: {
        clarification_count: 3,
        escalation_recommended: true,
        action_required: TIMING_MODE_MISMATCH_ESCALATION_ACTION,
      },
    });

    // N3: scheduled still clears a fresh ready state without blocking.
    guard.noteModelAudio();
    guard.noteCallerSpeech();
    expect(guard.getSnapshot().phase).toBe("ready");
    expect(guard.checkToolCall(scheduled, "c5")).toBeNull();
    expect(guard.getSnapshot().phase).toBe("idle");

    // N4: subsequent on_demand after scheduled remains blocked and escalated.
    const r4 = guard.checkToolCall(onDemand, "c6");
    expect(r4).toMatchObject({
      outcome: "needs_input",
      suggested_next_actions: ["prepare_booking", "request_handoff"],
      data: {
        clarification_count: 4,
        escalation_recommended: true,
        action_required: TIMING_MODE_MISMATCH_ESCALATION_ACTION,
      },
    });

    // Privacy invariant: only fixed fields, no transcript/audio/phone keys.
    expect(Object.keys(guard.getSnapshot()).sort()).toEqual([
      "clarificationCount",
      "escalationRequired",
      "phase",
    ]);
    guard.reset();
    expect(guard.getSnapshot()).toEqual({
      phase: "idle",
      clarificationCount: 0,
      escalationRequired: false,
    });
  });
});

describe("GeminiLiveDuplexSession direct N1-N4 enforcement (no transcripts)", () => {
  it("blocks reservation->on_demand, consecutive retries, missing/empty/zero/same-message audio, missing/silent caller speech, and interrupted", async () => {
    const rig = createGeminiSessionRig(false);
    try {
      const wire = await rig.connect();
      expect(wire.isTranscriptionRequested()).toBe(false);

      // Realistic mock never sends inputTranscription when unrequested.
      wire.emitTranscriptIfRequested(RESERVATION_TEXT);

      // N1: first on_demand blocked; consecutive retry stays at count 1.
      rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(0);
      expect(geminiToolResponses(wire).map((r) => r.response.data)).toEqual([
        expect.objectContaining({ clarification_count: 1 }),
        expect.objectContaining({ clarification_count: 1 }),
      ]);

      // Empty parts, <3 samples, and all-zero silent PCM do NOT advance Step 2.
      wire.message({ serverContent: { modelTurn: { parts: [] } } });
      rig.playModelAudio(wire, SHORT_MODEL_PCM);
      rig.playModelAudio(wire, ALL_ZERO_MODEL_PCM);
      rig.session.sendAudioFrame(SPEECH_FRAME);
      rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(0);
      expect(geminiToolResponses(wire).at(-1)?.response.data).toMatchObject({
        clarification_count: 1,
      });

      // Same-message toolCall + non-empty audio does NOT advance Step 2.
      wire.message({
        toolCall: {
          functionCalls: [
            { id: "c4", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
        serverContent: {
          modelTurn: {
            parts: [
              {
                inlineData: {
                  mimeType: "audio/pcm;rate=24000",
                  data: NON_EMPTY_MODEL_PCM,
                },
              },
            ],
          },
        },
      });
      rig.session.sendAudioFrame(SPEECH_FRAME);
      rig.callTool(wire, "c5", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(0);

      // Non-empty model audio advances Step 2, but silence / empty frame / interrupted do NOT advance Step 3.
      rig.playModelAudio(wire, NON_EMPTY_MODEL_PCM);
      rig.session.sendAudioFrame(new Uint8Array(0));
      rig.session.sendAudioFrame(SILENCE_FRAME);
      wire.message({ serverContent: { interrupted: true } });
      wire.message({ serverContent: { turnComplete: true } });
      rig.callTool(wire, "c6", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(0);
      expect(geminiToolResponses(wire).at(-1)?.response.data).toMatchObject({
        clarification_count: 2,
      });

      // Genuine non-empty model audio + caller speech completes N2 -> allowed.
      rig.playModelAudio(wire, NON_EMPTY_MODEL_PCM);
      rig.session.sendAudioFrame(SPEECH_FRAME);
      rig.callTool(wire, "c7", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(1);
      expect(rig.proposals()[0]).toMatchObject({
        callId: "1:c7",
        proposal: { name: "prepare_booking", args: ON_DEMAND_ARGS },
      });
      const serialized = JSON.stringify(geminiToolResponses(wire));
      expect(serialized).not.toContain("0912345678");
      expect(serialized).not.toContain("我要預約");
    } finally {
      rig.session.terminate();
    }
  });

  it("clears ask record on reconnect, scheduled, and confirmation rejection/correction (N3), and escalates on 3rd ask (N4)", async () => {
    const rig = createGeminiSessionRig(false);
    try {
      const wire1 = await rig.connect("g1");
      // Complete N2 -> ready
      rig.callTool(wire1, "c1", "prepare_booking", ON_DEMAND_ARGS);
      rig.playModelAudio(wire1);
      rig.session.sendAudioFrame(SPEECH_FRAME);
      rig.session.sendAudioFrame(SILENCE_FRAME);

      // Reconnect clears ready record -> next on_demand blocked (count 2).
      const wire2 = await rig.reconnect("g2");
      rig.callTool(wire2, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(0);
      expect(geminiToolResponses(wire2).at(-1)?.response.data).toMatchObject({
        clarification_count: 2,
      });

      // Complete N2 -> ready, then scheduled is unaffected and clears record.
      rig.playModelAudio(wire2);
      rig.session.sendAudioFrame(SPEECH_FRAME);
      rig.session.sendAudioFrame(SILENCE_FRAME);
      rig.callTool(wire2, "c_sched", "prepare_booking", SCHEDULED_ARGS);
      expect(rig.proposals()).toHaveLength(1);
      expect(rig.proposals()[0]).toMatchObject({ callId: "2:c_sched" });

      // Next on_demand after scheduled must ask again -> 3rd clarification escalates (N4).
      rig.callTool(wire2, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(geminiToolResponses(wire2).at(-1)?.response).toMatchObject({
        outcome: "needs_input",
        suggested_next_actions: ["prepare_booking", "request_handoff"],
        data: {
          clarification_count: 3,
          escalation_recommended: true,
          action_required: TIMING_MODE_MISMATCH_ESCALATION_ACTION,
        },
      });

      // Complete N2 -> ready, then relayConfirmationResult(rejected) clears record.
      rig.playModelAudio(wire2);
      rig.session.sendAudioFrame(SPEECH_FRAME);
      rig.session.sendAudioFrame(SILENCE_FRAME);
      rig.session.relayConfirmationResult({
        tool: "respond_to_confirmation",
        outcome: "ok",
        data: {
          decision_status: "rejected",
          proposal_ref: "prop_1",
          confirmation_id: "conf_1",
        },
        correlation_ref: "corr_rej",
      });
      rig.callTool(wire2, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(1);
      expect(geminiToolResponses(wire2).at(-1)?.response.data).toMatchObject({
        clarification_count: 4,
        escalation_recommended: true,
      });

      // Complete N2 -> ready, then relayConfirmationResult(corrected) clears record.
      rig.playModelAudio(wire2);
      rig.session.sendAudioFrame(SPEECH_FRAME);
      rig.session.sendAudioFrame(SILENCE_FRAME);
      rig.session.relayConfirmationResult({
        tool: "respond_to_confirmation",
        outcome: "ok",
        data: {
          decision_status: "corrected",
          proposal_ref: "prop_2",
          confirmation_id: "conf_2",
        },
        correlation_ref: "corr_corr",
      });
      rig.callTool(wire2, "c5", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(1);
    } finally {
      rig.session.terminate();
    }
  });

  it("rejects continuous speech without new onset, consumes single-use unlock, and rejects sub-u-law silent PCM", async () => {
    // Finding #1 (direct session): continuous speech across model audio is NOT a new onset.
    const continuous = createGeminiSessionRig(false);
    try {
      const wire = await continuous.connect("cont");
      continuous.callTool(wire, "ask", "prepare_booking", ON_DEMAND_ARGS);
      for (let i = 0; i < 12; i += 1)
        continuous.session.sendAudioFrame(SPEECH_FRAME);
      continuous.playModelAudio(wire, NON_EMPTY_MODEL_PCM);
      for (let i = 0; i < 12; i += 1)
        continuous.session.sendAudioFrame(SPEECH_FRAME);
      for (let i = 0; i < 40; i += 1)
        continuous.session.sendAudioFrame(SILENCE_FRAME);
      continuous.callTool(wire, "od", "prepare_booking", ON_DEMAND_ARGS);
      expect(continuous.proposals()).toHaveLength(0);
      expect(geminiToolResponses(wire).at(-1)?.response).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      continuous.session.terminate();
    }

    // Control for Finding #1 (direct session): intervening silence before model audio allows once.
    const separated = createGeminiSessionRig(false);
    try {
      const wire = await separated.connect("sep");
      separated.callTool(wire, "ask", "prepare_booking", ON_DEMAND_ARGS);
      for (let i = 0; i < 12; i += 1)
        separated.session.sendAudioFrame(SPEECH_FRAME);
      for (let i = 0; i < 40; i += 1)
        separated.session.sendAudioFrame(SILENCE_FRAME);
      separated.playModelAudio(wire, NON_EMPTY_MODEL_PCM);
      for (let i = 0; i < 12; i += 1)
        separated.session.sendAudioFrame(SPEECH_FRAME);
      for (let i = 0; i < 40; i += 1)
        separated.session.sendAudioFrame(SILENCE_FRAME);
      separated.callTool(wire, "od", "prepare_booking", ON_DEMAND_ARGS);
      expect(separated.proposals()).toHaveLength(1);
    } finally {
      separated.session.terminate();
    }

    // Finding #2 (direct session): same functionCalls array allows only the first on_demand.
    const dupArray = createGeminiSessionRig(false);
    try {
      const wire = await dupArray.connect("dup-arr");
      dupArray.callTool(wire, "ask", "prepare_booking", ON_DEMAND_ARGS);
      dupArray.playModelAudio(wire, NON_EMPTY_MODEL_PCM);
      dupArray.session.sendAudioFrame(SPEECH_FRAME);
      dupArray.session.sendAudioFrame(SILENCE_FRAME);
      wire.message({
        toolCall: {
          functionCalls: [
            { id: "now", name: "prepare_booking", args: ON_DEMAND_ARGS },
            { id: "retry", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      expect(dupArray.proposals()).toHaveLength(1);
      expect(dupArray.proposals()[0]).toMatchObject({ callId: "1:now" });
      expect(geminiToolResponses(wire).at(-1)).toMatchObject({
        id: "retry",
        response: {
          outcome: "needs_input",
          data: { reason: "timing_mode_mismatch" },
        },
      });
    } finally {
      dupArray.session.terminate();
    }

    // Finding #3b (direct session): 480 PCM16 samples of 1 decode to all zeros in μ-law.
    const subUlaw = createGeminiSessionRig(false);
    try {
      const wire = await subUlaw.connect("sub-ulaw");
      subUlaw.callTool(wire, "ask", "prepare_booking", ON_DEMAND_ARGS);
      subUlaw.playModelAudio(wire, SUB_ULAW_MODEL_PCM);
      subUlaw.session.sendAudioFrame(SPEECH_FRAME);
      subUlaw.session.sendAudioFrame(SILENCE_FRAME);
      subUlaw.callTool(wire, "od", "prepare_booking", ON_DEMAND_ARGS);
      expect(subUlaw.proposals()).toHaveLength(0);
      expect(geminiToolResponses(wire).at(-1)?.response).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      subUlaw.session.terminate();
    }
  });
});

describe("NativeVoiceCallRoute integration: default Gemini (N1-N4) vs transcript-enabled Gemini & OpenAI (N5)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("default Gemini route blocks on_demand until model audio + genuine caller speech, ignores silence/clear/interrupted, allows after answer, and re-asks after rejection", async () => {
    const h = setupGeminiRoute();
    try {
      await flushAsync();
      expect(h.primary.isTranscriptionRequested()).toBe(false);
      h.primary.emitTranscriptIfRequested(RESERVATION_TEXT);

      // Scheduled works immediately on turn 1.
      h.primary.message({
        toolCall: {
          functionCalls: [
            { id: "c_sched_1", name: "prepare_booking", args: SCHEDULED_ARGS },
          ],
        },
      });
      await flushAsync();
      expect(h.tools).toEqual(["prepare_booking"]);

      // on_demand blocked until full N2 sequence.
      h.primary.message({
        toolCall: {
          functionCalls: [
            { id: "c_od_1", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      await flushAsync();
      expect(h.tools).toEqual(["prepare_booking"]);

      // Non-empty model audio, then only silence + interrupted + no caller speech -> still blocked.
      h.primary.message({
        serverContent: {
          modelTurn: {
            parts: [
              {
                inlineData: {
                  mimeType: "audio/pcm;rate=24000",
                  data: NON_EMPTY_MODEL_PCM,
                },
              },
            ],
          },
          turnComplete: true,
        },
      });
      h.route.handleInboundAudio(SILENCE_FRAME);
      h.primary.message({ serverContent: { interrupted: true } });
      h.primary.message({ serverContent: { turnComplete: true } });
      // sink.clear() without preceding non-silent frame must NOT advance Step 3.
      h.session.holdEmptyTurnNudge();
      h.primary.message({
        toolCall: {
          functionCalls: [
            { id: "c_od_2", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      await flushAsync();
      expect(h.tools).toEqual(["prepare_booking"]);

      // Model plays audio again, then genuine caller speech frame triggers route's non-echo VAD hook.
      h.primary.message({
        serverContent: {
          modelTurn: {
            parts: [
              {
                inlineData: {
                  mimeType: "audio/pcm;rate=24000",
                  data: NON_EMPTY_MODEL_PCM,
                },
              },
            ],
          },
          turnComplete: true,
        },
      });
      h.route.handleInboundAudio(SPEECH_FRAME);
      for (let i = 0; i < 4; i += 1) {
        h.route.handleInboundAudio(SILENCE_FRAME);
      }

      // Caller answered "now" -> on_demand proceeds to API execution.
      h.primary.message({
        toolCall: {
          functionCalls: [
            { id: "c_od_3", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      await flushAsync();
      expect(h.tools).toEqual(["prepare_booking", "prepare_booking"]);

      // Caller rejects confirmation readback -> record cleared -> next on_demand blocked again.
      h.session.relayConfirmationResult({
        tool: "respond_to_confirmation",
        outcome: "ok",
        data: {
          decision_status: "rejected",
          proposal_ref: "prop_route_1",
          confirmation_id: "conf_route_1",
        },
        correlation_ref: "corr_route_rej",
      });
      h.primary.message({
        toolCall: {
          functionCalls: [
            { id: "c_od_4", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      await flushAsync();
      expect(h.tools).toEqual(["prepare_booking", "prepare_booking"]);
      expect(geminiToolResponses(h.primary).at(-1)?.response).toMatchObject({
        outcome: "needs_input",
        suggested_next_actions: ["prepare_booking", "request_handoff"],
        data: {
          reason: "timing_mode_mismatch",
          requested_mode: "on_demand",
          clarification_count: 3,
          escalation_recommended: true,
          action_required: TIMING_MODE_MISMATCH_ESCALATION_ACTION,
        },
      });

      // After completing N2 again, caller correcting confirmation readback also clears the record (N3).
      h.primary.message({
        serverContent: {
          modelTurn: {
            parts: [
              {
                inlineData: {
                  mimeType: "audio/pcm;rate=24000",
                  data: NON_EMPTY_MODEL_PCM,
                },
              },
            ],
          },
          turnComplete: true,
        },
      });
      h.route.handleInboundAudio(SPEECH_FRAME);
      for (let i = 0; i < 4; i += 1) {
        h.route.handleInboundAudio(SILENCE_FRAME);
      }
      h.session.relayConfirmationResult({
        tool: "respond_to_confirmation",
        outcome: "ok",
        data: {
          decision_status: "corrected",
          proposal_ref: "prop_route_2",
          confirmation_id: "conf_route_2",
        },
        correlation_ref: "corr_route_corr",
      });
      h.primary.message({
        toolCall: {
          functionCalls: [
            { id: "c_od_5", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      await flushAsync();
      expect(h.tools).toEqual(["prepare_booking", "prepare_booking"]);
      expect(geminiToolResponses(h.primary).at(-1)?.response).toMatchObject({
        outcome: "needs_input",
        suggested_next_actions: ["prepare_booking", "request_handoff"],
        data: {
          reason: "timing_mode_mismatch",
          requested_mode: "on_demand",
          clarification_count: 4,
          escalation_recommended: true,
          action_required: TIMING_MODE_MISMATCH_ESCALATION_ACTION,
        },
      });
    } finally {
      h.route.close();
    }
  });

  it("N5 opt-in Gemini route (transcription enabled) does NOT apply N1-N3: normal immediate passes immediately, reservation clue before/together blocks, late transcript matches timing-39", async () => {
    // Normal immediate booking passes immediately on turn 1.
    const immediate = setupGeminiRoute({
      enableMainDialogueInputTranscription: true,
    });
    try {
      await flushAsync();
      expect(immediate.primary.isTranscriptionRequested()).toBe(true);
      immediate.primary.emitTranscriptIfRequested(IMMEDIATE_TEXT);
      immediate.primary.message({
        toolCall: {
          functionCalls: [
            { id: "g_now", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      await flushAsync();
      expect(immediate.tools).toEqual(["prepare_booking"]);
    } finally {
      immediate.route.close();
    }

    // Reservation clue before tool call blocks with expected_mode=scheduled.
    const before = setupGeminiRoute({
      enableMainDialogueInputTranscription: true,
    });
    try {
      await flushAsync();
      before.primary.emitTranscriptIfRequested(RESERVATION_TEXT);
      before.primary.message({
        toolCall: {
          functionCalls: [
            { id: "g_before", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      await flushAsync();
      expect(before.tools).toEqual([]);
      expect(
        geminiToolResponses(before.primary).at(-1)?.response,
      ).toMatchObject({
        outcome: "needs_input",
        data: { expected_mode: "scheduled", reason: "timing_mode_mismatch" },
      });
    } finally {
      before.route.close();
    }

    // Reservation clue in the same message blocks.
    const together = setupGeminiRoute({
      enableMainDialogueInputTranscription: true,
    });
    try {
      await flushAsync();
      together.primary.message({
        serverContent: {
          inputTranscription: { text: RESERVATION_TEXT, finished: true },
        },
        toolCall: {
          functionCalls: [
            { id: "g_together", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      await flushAsync();
      expect(together.tools).toEqual([]);
    } finally {
      together.route.close();
    }

    // Late transcript arriving after tool call (timing-39 parity): R1-R4 only sees prior text.
    const late = setupGeminiRoute({
      enableMainDialogueInputTranscription: true,
    });
    try {
      await flushAsync();
      late.primary.message({
        toolCall: {
          functionCalls: [
            { id: "g_late", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      late.primary.emitTranscriptIfRequested(RESERVATION_TEXT);
      await flushAsync();
      expect(late.tools).toEqual(["prepare_booking"]);
    } finally {
      late.route.close();
    }
  });

  it("N5 OpenAI route (transcription enabled) does NOT apply N1-N3: normal immediate passes, reservation clue blocks per R1-R4, scheduled unaffected", async () => {
    const h = setupOpenAiRoute();
    try {
      await flushAsync();
      expect(h.primary.isTranscriptionRequested()).toBe(true);

      // Normal immediate booking allowed on turn 1 (no N1 gate).
      h.primary.sendServer({
        type: "input_audio_buffer.speech_started",
        audio_start_ms: 0,
        item_id: "u_now",
      });
      h.primary.sendServer({
        type: "input_audio_buffer.speech_stopped",
        audio_end_ms: 800,
        item_id: "u_now",
      });
      h.primary.emitTranscriptIfRequested("u_now", IMMEDIATE_TEXT);
      h.primary.sendServer({
        type: "response.created",
        response: { id: "r_now", status: "in_progress" },
      });
      h.primary.sendServer({
        type: "response.function_call_arguments.done",
        response_id: "r_now",
        item_id: "fc_now",
        output_index: 0,
        call_id: "oai_now",
        name: "prepare_booking",
        arguments: JSON.stringify(ON_DEMAND_ARGS),
      });
      h.primary.sendServer({
        type: "response.done",
        response: { id: "r_now", status: "completed", output: [] },
      });
      await flushAsync();
      expect(h.tools).toEqual(["prepare_booking"]);

      // Reservation clue blocks subsequent on_demand per R1-R4.
      h.primary.sendServer({
        type: "input_audio_buffer.speech_started",
        audio_start_ms: 1000,
        item_id: "u_res",
      });
      h.primary.sendServer({
        type: "input_audio_buffer.speech_stopped",
        audio_end_ms: 2000,
        item_id: "u_res",
      });
      h.primary.emitTranscriptIfRequested("u_res", RESERVATION_TEXT);
      h.primary.sendServer({
        type: "response.created",
        response: { id: "r_res", status: "in_progress" },
      });
      h.primary.sendServer({
        type: "response.function_call_arguments.done",
        response_id: "r_res",
        item_id: "fc_res",
        output_index: 0,
        call_id: "oai_res",
        name: "prepare_booking",
        arguments: JSON.stringify(ON_DEMAND_ARGS),
      });
      h.primary.sendServer({
        type: "response.done",
        response: { id: "r_res", status: "completed", output: [] },
      });
      await flushAsync();
      expect(h.tools).toEqual(["prepare_booking"]);
      expect(openAiFunctionOutputs(h.primary).at(-1)?.response).toMatchObject({
        outcome: "needs_input",
        data: { expected_mode: "scheduled", reason: "timing_mode_mismatch" },
      });

      // scheduled remains unaffected.
      h.primary.sendServer({
        type: "response.created",
        response: { id: "r_sched", status: "in_progress" },
      });
      h.primary.sendServer({
        type: "response.function_call_arguments.done",
        response_id: "r_sched",
        item_id: "fc_sched",
        output_index: 0,
        call_id: "oai_sched",
        name: "prepare_booking",
        arguments: JSON.stringify(SCHEDULED_ARGS),
      });
      h.primary.sendServer({
        type: "response.done",
        response: { id: "r_sched", status: "completed", output: [] },
      });
      await flushAsync();
      expect(h.tools).toEqual(["prepare_booking", "prepare_booking"]);
    } finally {
      h.route.close();
    }
  });

  it("route regression: rejects continuous speech without onset, consumes single-use unlock (array & sequential), and rejects sub-u-law silent PCM", async () => {
    const emitAudio = (wire: RealisticGeminiWire, data = NON_EMPTY_MODEL_PCM) =>
      wire.message({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data } }],
          },
          turnComplete: true,
        },
      });
    const emitSpeechBurst = (
      route: NativeVoiceCallRoute,
      silenceAfter = 40,
    ) => {
      for (let i = 0; i < 12; i += 1) route.handleInboundAudio(SPEECH_FRAME);
      for (let i = 0; i < silenceAfter; i += 1)
        route.handleInboundAudio(SILENCE_FRAME);
    };

    // Finding #1 (route): continuous speech across model audio without silence -> 0/0.
    const cont = setupGeminiRoute();
    try {
      await flushAsync();
      cont.primary.message({
        toolCall: {
          functionCalls: [
            { id: "ask", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      await flushAsync();
      emitSpeechBurst(cont.route, 0);
      emitAudio(cont.primary);
      emitSpeechBurst(cont.route, 40);
      cont.primary.message({
        toolCall: {
          functionCalls: [
            { id: "od", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      await flushAsync();
      expect(cont.tools).toEqual([]);
      expect(geminiToolResponses(cont.primary).at(-1)?.response).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      cont.route.close();
    }

    // Control for Finding #1 (route): 40 silence frames before model audio -> allowed once.
    const sep = setupGeminiRoute();
    try {
      await flushAsync();
      sep.primary.message({
        toolCall: {
          functionCalls: [
            { id: "ask", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      await flushAsync();
      emitSpeechBurst(sep.route, 40);
      emitAudio(sep.primary);
      emitSpeechBurst(sep.route, 40);
      sep.primary.message({
        toolCall: {
          functionCalls: [
            { id: "od", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      await flushAsync();
      expect(sep.tools).toEqual(["prepare_booking"]);
    } finally {
      sep.route.close();
    }

    // Finding #2a (route): same functionCalls array [now, retry] -> 1/1 + 2nd needs_input.
    const dupArr = setupGeminiRoute();
    try {
      await flushAsync();
      dupArr.primary.message({
        toolCall: {
          functionCalls: [
            { id: "ask", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      await flushAsync();
      emitAudio(dupArr.primary);
      emitSpeechBurst(dupArr.route, 40);
      dupArr.primary.message({
        toolCall: {
          functionCalls: [
            { id: "now", name: "prepare_booking", args: ON_DEMAND_ARGS },
            { id: "retry", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      await flushAsync();
      expect(dupArr.tools).toEqual(["prepare_booking"]);
      expect(
        geminiToolResponses(dupArr.primary).find((r) => r.id === "retry"),
      ).toMatchObject({
        id: "retry",
        response: {
          outcome: "needs_input",
          data: { reason: "timing_mode_mismatch" },
        },
      });
    } finally {
      dupArr.route.close();
    }

    // Finding #2b (route): sequential retry after first ok -> 1/1 + 2nd needs_input.
    const dupSeq = setupGeminiRoute();
    try {
      await flushAsync();
      dupSeq.primary.message({
        toolCall: {
          functionCalls: [
            { id: "ask", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      await flushAsync();
      emitAudio(dupSeq.primary);
      emitSpeechBurst(dupSeq.route, 40);
      dupSeq.primary.message({
        toolCall: {
          functionCalls: [
            { id: "now", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      await flushAsync();
      expect(dupSeq.tools).toEqual(["prepare_booking"]);
      dupSeq.primary.message({
        toolCall: {
          functionCalls: [
            { id: "retry", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      await flushAsync();
      expect(dupSeq.tools).toEqual(["prepare_booking"]);
      expect(geminiToolResponses(dupSeq.primary).at(-1)).toMatchObject({
        id: "retry",
        response: {
          outcome: "needs_input",
          data: { reason: "timing_mode_mismatch" },
        },
      });
    } finally {
      dupSeq.route.close();
    }

    // Finding #3b (route): 480 PCM16 samples of 1 (μ-law decodes to all 0) -> 0/0.
    const subUlaw = setupGeminiRoute();
    try {
      await flushAsync();
      subUlaw.primary.message({
        toolCall: {
          functionCalls: [
            { id: "ask", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      await flushAsync();
      emitAudio(subUlaw.primary, SUB_ULAW_MODEL_PCM);
      emitSpeechBurst(subUlaw.route, 40);
      subUlaw.primary.message({
        toolCall: {
          functionCalls: [
            { id: "od", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      await flushAsync();
      expect(subUlaw.tools).toEqual([]);
      expect(
        geminiToolResponses(subUlaw.primary).at(-1)?.response,
      ).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      subUlaw.route.close();
    }
  });
});

describe("Round 5 Codex regressions: direct GeminiLiveDuplexSession N3 invalid_input scheduled clear", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const MISSING_TZ_SCHEDULED_ARGS = {
    ...SCHEDULED_ARGS,
    timing: {
      mode: "scheduled" as const,
      pickup_at: SCHEDULED_ARGS.timing.pickup_at,
    },
  };
  const MISSING_OFFSET_SCHEDULED_ARGS = {
    ...SCHEDULED_ARGS,
    timing: {
      mode: "scheduled" as const,
      pickup_at: "2026-12-31T06:30:00",
      time_zone: "Asia/Taipei",
    },
  };
  const BAD_PASSENGERS_SCHEDULED_ARGS = {
    ...SCHEDULED_ARGS,
    passenger_count: 9,
  };

  const advanceDirectToReady = async (
    rig: ReturnType<typeof createGeminiSessionRig>,
    wire: RealisticGeminiWire,
  ) => {
    rig.callTool(wire, "ask", "prepare_booking", ON_DEMAND_ARGS);
    expect(geminiToolResponses(wire).at(-1)).toMatchObject({
      id: "ask",
      response: {
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      },
    });
    rig.playModelAudio(wire);
    rig.session.sendAudioFrame(SPEECH_FRAME);
    rig.session.sendAudioFrame(SILENCE_FRAME);
  };

  it("missing timing.time_zone after ready returns invalid_input and clears ready (0 proposals)", async () => {
    const rig = createGeminiSessionRig();
    try {
      const wire = await rig.connect("gem-r5-missing-tz");
      await advanceDirectToReady(rig, wire);
      rig.callTool(wire, "sched", "prepare_booking", MISSING_TZ_SCHEDULED_ARGS);
      expect(
        geminiToolResponses(wire).find((r) => r.id === "sched")?.response,
      ).toMatchObject({
        tool: "prepare_booking",
        outcome: "invalid_input",
        error_code: "INVALID_TOOL_ARGUMENTS",
      });
      rig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(0);
      expect(
        geminiToolResponses(wire).find((r) => r.id === "now")?.response,
      ).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      rig.session.terminate();
    }
  });

  it("pickup_at missing timezone offset after ready clears ready (0 proposals)", async () => {
    const rig = createGeminiSessionRig();
    try {
      const wire = await rig.connect("gem-r5-missing-offset");
      await advanceDirectToReady(rig, wire);
      rig.callTool(
        wire,
        "sched",
        "prepare_booking",
        MISSING_OFFSET_SCHEDULED_ARGS,
      );
      expect(
        geminiToolResponses(wire).find((r) => r.id === "sched")?.response,
      ).toMatchObject({ outcome: "invalid_input" });
      rig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(0);
      expect(
        geminiToolResponses(wire).find((r) => r.id === "now")?.response,
      ).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      rig.session.terminate();
    }
  });

  it("full scheduled timing with passenger_count=9 after ready clears ready (0 proposals)", async () => {
    const rig = createGeminiSessionRig();
    try {
      const wire = await rig.connect("gem-r5-bad-passengers");
      await advanceDirectToReady(rig, wire);
      rig.callTool(
        wire,
        "sched",
        "prepare_booking",
        BAD_PASSENGERS_SCHEDULED_ARGS,
      );
      expect(
        geminiToolResponses(wire).find((r) => r.id === "sched")?.response,
      ).toMatchObject({ outcome: "invalid_input" });
      rig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(0);
      expect(
        geminiToolResponses(wire).find((r) => r.id === "now")?.response,
      ).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      rig.session.terminate();
    }
  });

  it("same functionCalls batch [invalid scheduled, now] after ready clears ready before now (0 proposals)", async () => {
    const rig = createGeminiSessionRig();
    try {
      const wire = await rig.connect("gem-r5-batch");
      await advanceDirectToReady(rig, wire);
      wire.message({
        toolCall: {
          functionCalls: [
            {
              id: "sched",
              name: "prepare_booking",
              args: MISSING_TZ_SCHEDULED_ARGS,
            },
            { id: "now", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      expect(
        geminiToolResponses(wire).find((r) => r.id === "sched")?.response,
      ).toMatchObject({ outcome: "invalid_input" });
      expect(rig.proposals()).toHaveLength(0);
      expect(
        geminiToolResponses(wire).find((r) => r.id === "now")?.response,
      ).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      rig.session.terminate();
    }
  });

  it("missing timing.time_zone during awaiting_audio clears ask record (0 proposals)", async () => {
    const rig = createGeminiSessionRig();
    try {
      const wire = await rig.connect("gem-r5-awaiting-audio");
      rig.callTool(wire, "ask", "prepare_booking", ON_DEMAND_ARGS);
      rig.callTool(wire, "sched", "prepare_booking", MISSING_TZ_SCHEDULED_ARGS);
      expect(
        geminiToolResponses(wire).find((r) => r.id === "sched")?.response,
      ).toMatchObject({ outcome: "invalid_input" });
      rig.playModelAudio(wire);
      rig.session.sendAudioFrame(SPEECH_FRAME);
      rig.session.sendAudioFrame(SILENCE_FRAME);
      rig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(0);
      expect(
        geminiToolResponses(wire).find((r) => r.id === "now")?.response,
      ).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      rig.session.terminate();
    }
  });

  it("missing timing.time_zone during awaiting_caller clears ask record (0 proposals)", async () => {
    const rig = createGeminiSessionRig();
    try {
      const wire = await rig.connect("gem-r5-awaiting-caller");
      rig.callTool(wire, "ask", "prepare_booking", ON_DEMAND_ARGS);
      rig.playModelAudio(wire);
      rig.callTool(wire, "sched", "prepare_booking", MISSING_TZ_SCHEDULED_ARGS);
      expect(
        geminiToolResponses(wire).find((r) => r.id === "sched")?.response,
      ).toMatchObject({ outcome: "invalid_input" });
      rig.session.sendAudioFrame(SPEECH_FRAME);
      rig.session.sendAudioFrame(SILENCE_FRAME);
      rig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(0);
      expect(
        geminiToolResponses(wire).find((r) => r.id === "now")?.response,
      ).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      rig.session.terminate();
    }
  });

  it("controls: valid scheduled, no scheduled, and transcript-enabled Gemini (N5/R1-R4)", async () => {
    const validSched = createGeminiSessionRig();
    try {
      const wire = await validSched.connect("gem-r5-ctrl-valid-sched");
      await advanceDirectToReady(validSched, wire);
      validSched.callTool(wire, "sched", "prepare_booking", SCHEDULED_ARGS);
      expect(validSched.proposals()).toHaveLength(1);
      validSched.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
      expect(validSched.proposals()).toHaveLength(1);
      expect(
        geminiToolResponses(wire).find((r) => r.id === "now")?.response,
      ).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      validSched.session.terminate();
    }

    const noSched = createGeminiSessionRig();
    try {
      const wire = await noSched.connect("gem-r5-ctrl-no-sched");
      await advanceDirectToReady(noSched, wire);
      noSched.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
      expect(noSched.proposals()).toHaveLength(1);
    } finally {
      noSched.session.terminate();
    }

    const transcriptEnabled = createGeminiSessionRig(true);
    try {
      const wire = await transcriptEnabled.connect("gem-r5-ctrl-n5");
      expect(wire.isTranscriptionRequested()).toBe(true);
      wire.message({
        serverContent: {
          inputTranscription: { text: "我要現在叫車", finished: true },
        },
      });
      transcriptEnabled.callTool(
        wire,
        "sched",
        "prepare_booking",
        MISSING_TZ_SCHEDULED_ARGS,
      );
      expect(
        geminiToolResponses(wire).find((r) => r.id === "sched")?.response,
      ).toMatchObject({ outcome: "invalid_input" });
      transcriptEnabled.callTool(
        wire,
        "now",
        "prepare_booking",
        ON_DEMAND_ARGS,
      );
      expect(transcriptEnabled.proposals()).toHaveLength(1);
    } finally {
      transcriptEnabled.session.terminate();
    }
  });
});

describe("Round 6 Codex regressions: N3 proposal-time reject/correct invalidation", () => {
  const advanceDirectToReadyLocal = (
    rig: ReturnType<typeof createGeminiSessionRig>,
    wire: RealisticGeminiWire,
    askId = "ask",
  ) => {
    rig.callTool(wire, askId, "prepare_booking", ON_DEMAND_ARGS);
    expect(
      geminiToolResponses(wire).find((r) => r.id === askId)?.response,
    ).toMatchObject({
      outcome: "needs_input",
      data: { reason: "timing_mode_mismatch" },
    });
    rig.playModelAudio(wire);
    rig.session.sendAudioFrame(SPEECH_FRAME);
    rig.session.sendAudioFrame(SILENCE_FRAME);
  };

  it("unit guard: respond_to_confirmation reject/correct clears ready, awaiting_caller, and awaiting_audio while preserving N4 count", () => {
    const onDemand = {
      name: "prepare_booking" as const,
      args: ON_DEMAND_ARGS,
    };
    for (const decision of ["reject", "correct"] as const) {
      const respond = {
        name: "respond_to_confirmation" as const,
        args: { proposal_ref: "prop_one", decision },
      };

      // ready -> respond(reject|correct) -> idle (N4 count preserved)
      const gReady = new ImmediateBookingQuestionGuard();
      expect(gReady.checkToolCall(onDemand, "c1")?.outcome).toBe("needs_input");
      expect(gReady.noteModelAudio()).toBe(true);
      gReady.noteCallerSpeech();
      expect(gReady.getSnapshot()).toMatchObject({
        phase: "ready",
        clarificationCount: 1,
      });
      expect(gReady.checkToolCall(respond, "c_resp")).toBeNull();
      expect(gReady.getSnapshot()).toMatchObject({
        phase: "idle",
        clarificationCount: 1,
      });
      expect(gReady.checkToolCall(onDemand, "c2")?.data).toMatchObject({
        reason: "timing_mode_mismatch",
        clarification_count: 2,
      });

      // awaiting_caller -> respond(reject|correct) -> idle
      const gCaller = new ImmediateBookingQuestionGuard();
      expect(gCaller.checkToolCall(onDemand, "c1")?.outcome).toBe(
        "needs_input",
      );
      expect(gCaller.noteModelAudio()).toBe(true);
      expect(gCaller.getSnapshot().phase).toBe("awaiting_caller");
      expect(gCaller.checkToolCall(respond, "c_resp")).toBeNull();
      expect(gCaller.getSnapshot()).toMatchObject({
        phase: "idle",
        clarificationCount: 1,
      });
      gCaller.noteCallerSpeech();
      expect(gCaller.getSnapshot().phase).toBe("idle");

      // awaiting_audio -> respond(reject|correct) -> idle & invalidates old audio generation
      const gAudio = new ImmediateBookingQuestionGuard();
      expect(gAudio.checkToolCall(onDemand, "c1")?.outcome).toBe("needs_input");
      const oldGen = gAudio.getAwaitingAudioGeneration()!;
      expect(oldGen).toBeGreaterThan(0);
      expect(gAudio.checkToolCall(respond, "c_resp")).toBeNull();
      expect(gAudio.getSnapshot()).toMatchObject({
        phase: "idle",
        clarificationCount: 1,
      });
      expect(gAudio.noteModelAudio(oldGen)).toBe(false);
      gAudio.noteCallerSpeech();
      expect(gAudio.getSnapshot().phase).toBe("idle");
    }

    // confirm / unclear do NOT clear ready
    for (const decision of ["confirm", "unclear"] as const) {
      const g = new ImmediateBookingQuestionGuard();
      expect(g.checkToolCall(onDemand, "c1")?.outcome).toBe("needs_input");
      expect(g.noteModelAudio()).toBe(true);
      g.noteCallerSpeech();
      expect(
        g.checkToolCall(
          {
            name: "respond_to_confirmation",
            args: { proposal_ref: "prop_one", decision },
          },
          "c_keep",
        ),
      ).toBeNull();
      expect(g.getSnapshot().phase).toBe("ready");
      expect(g.checkToolCall(onDemand, "c2")).toBeNull();
    }
  });

  it.each([
    { decision: "reject", status: "rejected", mode: "batch" },
    { decision: "reject", status: "rejected", mode: "back_to_back" },
    { decision: "correct", status: "corrected", mode: "batch" },
    { decision: "correct", status: "corrected", mode: "back_to_back" },
  ] as const)(
    "direct session ($mode): respond($decision) before submitToolResult blocks now (0 proposals)",
    async ({ decision, status, mode }) => {
      const rig = createGeminiSessionRig(false);
      try {
        const wire = await rig.connect(`gem-r6-${decision}-${mode}`);
        advanceDirectToReadyLocal(rig, wire);
        if (mode === "batch") {
          wire.message({
            toolCall: {
              functionCalls: [
                {
                  id: "respond",
                  name: "respond_to_confirmation",
                  args: { proposal_ref: "prop_one", decision },
                },
                { id: "now", name: "prepare_booking", args: ON_DEMAND_ARGS },
              ],
            },
          });
        } else {
          rig.callTool(wire, "respond", "respond_to_confirmation", {
            proposal_ref: "prop_one",
            decision,
          });
          rig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
        }

        rig.session.submitToolResult("1:respond", {
          tool: "respond_to_confirmation",
          outcome: "ok",
          data: {
            decision_status: status,
            proposal_ref: "prop_one",
            confirmation_id: "conf_first",
          },
          correlation_ref: "exec_1:respond",
        });

        expect(
          geminiToolResponses(wire).find((r) => r.id === "now")?.response,
        ).toMatchObject({
          outcome: "needs_input",
          data: { reason: "timing_mode_mismatch" },
        });
        expect(
          rig.proposals().filter((e) => e.callId === "1:now"),
        ).toHaveLength(0);
        expect(rig.proposals().map((e) => e.callId)).toEqual(["1:respond"]);
      } finally {
        rig.session.terminate();
      }
    },
  );

  it("direct session: respond(reject) during awaiting_audio and respond(correct) during awaiting_caller clear ask cycle", async () => {
    const audioRig = createGeminiSessionRig(false);
    try {
      const wire = await audioRig.connect("gem-r6-awaiting-audio");
      audioRig.callTool(wire, "ask", "prepare_booking", ON_DEMAND_ARGS);
      audioRig.callTool(wire, "respond", "respond_to_confirmation", {
        proposal_ref: "prop_one",
        decision: "reject",
      });
      audioRig.playModelAudio(wire);
      audioRig.session.sendAudioFrame(SPEECH_FRAME);
      audioRig.session.sendAudioFrame(SILENCE_FRAME);
      audioRig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
      expect(
        audioRig.proposals().filter((e) => e.callId === "1:now"),
      ).toHaveLength(0);
      expect(
        geminiToolResponses(wire).find((r) => r.id === "now")?.response,
      ).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      audioRig.session.terminate();
    }

    const callerRig = createGeminiSessionRig(false);
    try {
      const wire = await callerRig.connect("gem-r6-awaiting-caller");
      callerRig.callTool(wire, "ask", "prepare_booking", ON_DEMAND_ARGS);
      callerRig.playModelAudio(wire);
      callerRig.callTool(wire, "respond", "respond_to_confirmation", {
        proposal_ref: "prop_one",
        decision: "correct",
      });
      callerRig.session.sendAudioFrame(SPEECH_FRAME);
      callerRig.session.sendAudioFrame(SILENCE_FRAME);
      callerRig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
      expect(
        callerRig.proposals().filter((e) => e.callId === "1:now"),
      ).toHaveLength(0);
      expect(
        geminiToolResponses(wire).find((r) => r.id === "now")?.response,
      ).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      callerRig.session.terminate();
    }
  });

  it("direct session: N4 escalation count is preserved across proposal-time reject/correct", async () => {
    const rig = createGeminiSessionRig(false);
    try {
      const wire = await rig.connect("gem-r6-n4");
      advanceDirectToReadyLocal(rig, wire, "ask1");
      rig.callTool(wire, "resp1", "respond_to_confirmation", {
        proposal_ref: "prop_one",
        decision: "reject",
      });
      advanceDirectToReadyLocal(rig, wire, "ask2");
      rig.callTool(wire, "resp2", "respond_to_confirmation", {
        proposal_ref: "prop_one",
        decision: "correct",
      });
      rig.callTool(wire, "ask3", "prepare_booking", ON_DEMAND_ARGS);
      expect(
        geminiToolResponses(wire).find((r) => r.id === "ask3")?.response,
      ).toMatchObject({
        outcome: "needs_input",
        data: {
          reason: "timing_mode_mismatch",
          clarification_count: 3,
          escalation_recommended: true,
          action_required: TIMING_MODE_MISMATCH_ESCALATION_ACTION,
        },
      });
    } finally {
      rig.session.terminate();
    }
  });

  it("direct session controls: result-first re-ask, confirm/unclear, cancelled/duplicate respond, invalid respond, and N5/R1-R4", async () => {
    // 1. submitToolResult before now blocks now; fresh full ask unlocks now2.
    const reaskRig = createGeminiSessionRig(false);
    try {
      const wire = await reaskRig.connect("gem-r6-ctrl-reask");
      advanceDirectToReadyLocal(reaskRig, wire, "ask1");
      reaskRig.callTool(wire, "respond", "respond_to_confirmation", {
        proposal_ref: "prop_one",
        decision: "reject",
      });
      reaskRig.session.submitToolResult("1:respond", {
        tool: "respond_to_confirmation",
        outcome: "ok",
        data: {
          decision_status: "rejected",
          proposal_ref: "prop_one",
          confirmation_id: "conf_first",
        },
        correlation_ref: "exec_1:respond",
      });
      reaskRig.callTool(wire, "now1", "prepare_booking", ON_DEMAND_ARGS);
      expect(
        geminiToolResponses(wire).find((r) => r.id === "now1")?.response,
      ).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
      advanceDirectToReadyLocal(reaskRig, wire, "ask2");
      reaskRig.callTool(wire, "now2", "prepare_booking", ON_DEMAND_ARGS);
      expect(
        reaskRig.proposals().filter((e) => e.callId === "1:now2"),
      ).toHaveLength(1);
    } finally {
      reaskRig.session.terminate();
    }

    // 2. confirm and unclear do NOT clear ready.
    for (const decision of ["confirm", "unclear"] as const) {
      const keepRig = createGeminiSessionRig(false);
      try {
        const wire = await keepRig.connect(`gem-r6-ctrl-${decision}`);
        advanceDirectToReadyLocal(keepRig, wire);
        wire.message({
          toolCall: {
            functionCalls: [
              {
                id: "respond",
                name: "respond_to_confirmation",
                args: { proposal_ref: "prop_one", decision },
              },
              { id: "now", name: "prepare_booking", args: ON_DEMAND_ARGS },
            ],
          },
        });
        expect(
          keepRig.proposals().filter((e) => e.callId === "1:now"),
        ).toHaveLength(1);
      } finally {
        keepRig.session.terminate();
      }
    }

    // 3. Cancelled respond(reject) and duplicate wire ID replay do NOT clear ready.
    const cancelDupRig = createGeminiSessionRig(false);
    try {
      const wire = await cancelDupRig.connect("gem-r6-ctrl-cancel-dup");
      advanceDirectToReadyLocal(cancelDupRig, wire, "ask1");
      wire.message({
        toolCallCancellation: { ids: ["resp_cancel"] },
        toolCall: {
          functionCalls: [
            {
              id: "resp_cancel",
              name: "respond_to_confirmation",
              args: { proposal_ref: "prop_one", decision: "reject" },
            },
          ],
        },
      });
      cancelDupRig.callTool(wire, "now1", "prepare_booking", ON_DEMAND_ARGS);
      expect(
        cancelDupRig.proposals().filter((e) => e.callId === "1:now1"),
      ).toHaveLength(1);

      // Register resp_dup once, then re-ask to ready, then replay resp_dup.
      cancelDupRig.callTool(wire, "resp_dup", "respond_to_confirmation", {
        proposal_ref: "prop_one",
        decision: "reject",
      });
      advanceDirectToReadyLocal(cancelDupRig, wire, "ask2");
      cancelDupRig.callTool(wire, "resp_dup", "respond_to_confirmation", {
        proposal_ref: "prop_one",
        decision: "reject",
      });
      cancelDupRig.callTool(wire, "now2", "prepare_booking", ON_DEMAND_ARGS);
      expect(
        cancelDupRig.proposals().filter((e) => e.callId === "1:now2"),
      ).toHaveLength(1);
    } finally {
      cancelDupRig.session.terminate();
    }

    // 4. Invalid respond_to_confirmation (missing proposal_ref) does NOT clear ready.
    const invalidRig = createGeminiSessionRig(false);
    try {
      const wire = await invalidRig.connect("gem-r6-ctrl-invalid");
      advanceDirectToReadyLocal(invalidRig, wire);
      invalidRig.callTool(wire, "resp_bad", "respond_to_confirmation", {
        decision: "reject",
      });
      expect(
        geminiToolResponses(wire).find((r) => r.id === "resp_bad")?.response,
      ).toMatchObject({ outcome: "invalid_input" });
      invalidRig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
      expect(
        invalidRig.proposals().filter((e) => e.callId === "1:now"),
      ).toHaveLength(1);
    } finally {
      invalidRig.session.terminate();
    }

    // 5. Transcript-enabled Gemini (N5/R1-R4): obeys R1-R4 regardless of respond(reject).
    const n5AllowRig = createGeminiSessionRig(true);
    try {
      const wire = await n5AllowRig.connect("gem-r6-ctrl-n5-allow");
      expect(wire.isTranscriptionRequested()).toBe(true);
      wire.message({
        serverContent: {
          inputTranscription: { text: IMMEDIATE_TEXT, finished: true },
        },
      });
      wire.message({
        toolCall: {
          functionCalls: [
            {
              id: "respond",
              name: "respond_to_confirmation",
              args: { proposal_ref: "prop_one", decision: "reject" },
            },
            { id: "now", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      expect(
        n5AllowRig.proposals().filter((e) => e.callId === "1:now"),
      ).toHaveLength(1);
    } finally {
      n5AllowRig.session.terminate();
    }

    const n5BlockRig = createGeminiSessionRig(true);
    try {
      const wire = await n5BlockRig.connect("gem-r6-ctrl-n5-block");
      expect(wire.isTranscriptionRequested()).toBe(true);
      wire.message({
        serverContent: {
          inputTranscription: { text: RESERVATION_TEXT, finished: true },
        },
      });
      wire.message({
        toolCall: {
          functionCalls: [
            {
              id: "respond",
              name: "respond_to_confirmation",
              args: { proposal_ref: "prop_one", decision: "reject" },
            },
            { id: "now", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      expect(
        n5BlockRig.proposals().filter((e) => e.callId === "1:now"),
      ).toHaveLength(0);
      expect(
        geminiToolResponses(wire).find((r) => r.id === "now")?.response,
      ).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      n5BlockRig.session.terminate();
    }
  });
});

describe("Round 7 Codex regressions: same-decision confirmation settlement preserves post-decision needs_input (N2/N4)", () => {
  it("unit guard: clearRecord(throughGeneration) preserves newer ask cycles while unconditional clearRecord() clears", () => {
    const onDemand = {
      name: "prepare_booking" as const,
      args: ON_DEMAND_ARGS,
    };

    // awaiting_audio preserved
    const gAudio = new ImmediateBookingQuestionGuard();
    const genBeforeAudioAsk = gAudio.getGeneration();
    expect(gAudio.checkToolCall(onDemand, "c1")?.outcome).toBe("needs_input");
    gAudio.clearRecord(genBeforeAudioAsk);
    expect(gAudio.getSnapshot()).toMatchObject({
      phase: "awaiting_audio",
      clarificationCount: 1,
    });
    gAudio.clearRecord();
    expect(gAudio.getSnapshot().phase).toBe("idle");

    // awaiting_caller preserved
    const gCaller = new ImmediateBookingQuestionGuard();
    const genBeforeCallerAsk = gCaller.getGeneration();
    expect(gCaller.checkToolCall(onDemand, "c1")?.outcome).toBe("needs_input");
    expect(gCaller.noteModelAudio()).toBe(true);
    gCaller.clearRecord(genBeforeCallerAsk);
    expect(gCaller.getSnapshot().phase).toBe("awaiting_caller");
    gCaller.clearRecord(gCaller.getGeneration());
    expect(gCaller.getSnapshot().phase).toBe("idle");

    // ready preserved
    const gReady = new ImmediateBookingQuestionGuard();
    const genBeforeReadyAsk = gReady.getGeneration();
    expect(gReady.checkToolCall(onDemand, "c1")?.outcome).toBe("needs_input");
    expect(gReady.noteModelAudio()).toBe(true);
    gReady.noteCallerSpeech();
    gReady.clearRecord(genBeforeReadyAsk);
    expect(gReady.getSnapshot().phase).toBe("ready");
    gReady.clearRecord();
    expect(gReady.getSnapshot().phase).toBe("idle");
  });

  const sendRespondAndAsk = (
    rig: ReturnType<typeof createGeminiSessionRig>,
    wire: RealisticGeminiWire,
    decision: "reject" | "correct",
    mode: "batch" | "back_to_back",
    askId = "ask",
  ) => {
    if (mode === "batch") {
      wire.message({
        toolCall: {
          functionCalls: [
            {
              id: "respond",
              name: "respond_to_confirmation",
              args: { proposal_ref: "prop_one", decision },
            },
            { id: askId, name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
    } else {
      rig.callTool(wire, "respond", "respond_to_confirmation", {
        proposal_ref: "prop_one",
        decision,
      });
      rig.callTool(wire, askId, "prepare_booking", ON_DEMAND_ARGS);
    }
  };

  const makeRespondResult = (
    status: "rejected" | "corrected",
    corr = "exec_1:respond",
  ): VoiceToolExecutionResult => ({
    tool: "respond_to_confirmation",
    outcome: "ok",
    data: {
      decision_status: status,
      proposal_ref: "prop_one",
      confirmation_id: "conf_first",
    },
    correlation_ref: corr,
  });

  const MODEL_20MS_PCM = Buffer.from(
    Int16Array.from({ length: 480 }, (_, i) => (i % 2 === 0 ? 4_000 : -4_000))
      .buffer,
  ).toString("base64");

  it.each([
    { decision: "reject", status: "rejected", mode: "batch" },
    { decision: "reject", status: "rejected", mode: "back_to_back" },
    { decision: "correct", status: "corrected", mode: "batch" },
    { decision: "correct", status: "corrected", mode: "back_to_back" },
  ] as const)(
    "direct session ($mode): submitToolResult for $decision preserves post-decision ask so N2 unlocks now once and blocks retry",
    async ({ decision, status, mode }) => {
      const rig = createGeminiSessionRig(false);
      try {
        const wire = await rig.connect(`gem-r7-n2-${decision}-${mode}`);
        sendRespondAndAsk(rig, wire, decision, mode, "ask");
        expect(
          geminiToolResponses(wire).find((r) => r.id === "ask")?.response,
        ).toMatchObject({
          outcome: "needs_input",
          data: { reason: "timing_mode_mismatch", clarification_count: 1 },
        });

        rig.session.submitToolResult("1:respond", makeRespondResult(status));
        rig.playModelAudio(wire, MODEL_20MS_PCM);
        rig.session.sendAudioFrame(SPEECH_FRAME);
        rig.session.sendAudioFrame(SILENCE_FRAME);
        rig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
        rig.callTool(wire, "retry", "prepare_booking", ON_DEMAND_ARGS);

        expect(
          rig.proposals().filter((e) => e.callId === "1:now"),
        ).toHaveLength(1);
        expect(
          rig.proposals().filter((e) => e.callId === "1:retry"),
        ).toHaveLength(0);
        expect(
          geminiToolResponses(wire).find((r) => r.id === "retry")?.response,
        ).toMatchObject({
          outcome: "needs_input",
          data: { reason: "timing_mode_mismatch", clarification_count: 2 },
        });
      } finally {
        rig.session.terminate();
      }
    },
  );

  it("direct session: sendToolResponse for same reject/correct also preserves post-decision ask", async () => {
    for (const [decision, status] of [
      ["reject", "rejected"],
      ["correct", "corrected"],
    ] as const) {
      const rig = createGeminiSessionRig(false);
      try {
        const wire = await rig.connect(`gem-r7-sendresp-${decision}`);
        sendRespondAndAsk(rig, wire, decision, "batch", "ask");
        expect(
          geminiToolResponses(wire).find((r) => r.id === "ask")?.response,
        ).toMatchObject({
          outcome: "needs_input",
          data: { reason: "timing_mode_mismatch", clarification_count: 1 },
        });
        rig.session.sendToolResponse(
          "1:respond",
          makeRespondResult(status) as unknown as Record<string, unknown>,
        );
        rig.playModelAudio(wire, MODEL_20MS_PCM);
        rig.session.sendAudioFrame(SPEECH_FRAME);
        rig.session.sendAudioFrame(SILENCE_FRAME);
        rig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
        rig.callTool(wire, "retry", "prepare_booking", ON_DEMAND_ARGS);
        expect(
          rig.proposals().filter((e) => e.callId === "1:now"),
        ).toHaveLength(1);
        expect(
          rig.proposals().filter((e) => e.callId === "1:retry"),
        ).toHaveLength(0);
      } finally {
        rig.session.terminate();
      }
    }
  });

  it.each([
    { decision: "reject", status: "rejected" },
    { decision: "correct", status: "corrected" },
  ] as const)(
    "direct session controls ($decision): ask after result allows once; missing audio, missing speech, second rejection, scheduled, and result-only reject still block",
    async ({ decision, status }) => {
      // 1. Control: ask after submitToolResult
      const afterRig = createGeminiSessionRig(false);
      try {
        const wire = await afterRig.connect(`gem-r7-ctrl-after-${decision}`);
        afterRig.callTool(wire, "respond", "respond_to_confirmation", {
          proposal_ref: "prop_one",
          decision,
        });
        afterRig.session.submitToolResult(
          "1:respond",
          makeRespondResult(status),
        );
        afterRig.callTool(wire, "ask", "prepare_booking", ON_DEMAND_ARGS);
        afterRig.playModelAudio(wire, MODEL_20MS_PCM);
        afterRig.session.sendAudioFrame(SPEECH_FRAME);
        afterRig.session.sendAudioFrame(SILENCE_FRAME);
        afterRig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
        afterRig.callTool(wire, "retry", "prepare_booking", ON_DEMAND_ARGS);
        expect(
          afterRig.proposals().filter((e) => e.callId === "1:now"),
        ).toHaveLength(1);
        expect(
          afterRig.proposals().filter((e) => e.callId === "1:retry"),
        ).toHaveLength(0);
      } finally {
        afterRig.session.terminate();
      }

      // 2. Missing model audio still blocks
      const noAudioRig = createGeminiSessionRig(false);
      try {
        const wire = await noAudioRig.connect(
          `gem-r7-ctrl-noaudio-${decision}`,
        );
        sendRespondAndAsk(noAudioRig, wire, decision, "batch", "ask");
        noAudioRig.session.submitToolResult(
          "1:respond",
          makeRespondResult(status),
        );
        noAudioRig.session.sendAudioFrame(SPEECH_FRAME);
        noAudioRig.session.sendAudioFrame(SILENCE_FRAME);
        noAudioRig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
        expect(
          noAudioRig.proposals().filter((e) => e.callId === "1:now"),
        ).toHaveLength(0);
      } finally {
        noAudioRig.session.terminate();
      }

      // 3. Missing caller speech still blocks
      const noSpeechRig = createGeminiSessionRig(false);
      try {
        const wire = await noSpeechRig.connect(
          `gem-r7-ctrl-nospeech-${decision}`,
        );
        sendRespondAndAsk(noSpeechRig, wire, decision, "batch", "ask");
        noSpeechRig.session.submitToolResult(
          "1:respond",
          makeRespondResult(status),
        );
        noSpeechRig.playModelAudio(wire, MODEL_20MS_PCM);
        noSpeechRig.session.sendAudioFrame(SILENCE_FRAME);
        noSpeechRig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
        expect(
          noSpeechRig.proposals().filter((e) => e.callId === "1:now"),
        ).toHaveLength(0);
      } finally {
        noSpeechRig.session.terminate();
      }

      // 4. Another rejection (proposal and relay) after ask clears again
      const secondRejRig = createGeminiSessionRig(false);
      try {
        const wire = await secondRejRig.connect(`gem-r7-ctrl-rej2-${decision}`);
        sendRespondAndAsk(secondRejRig, wire, decision, "batch", "ask");
        secondRejRig.session.submitToolResult(
          "1:respond",
          makeRespondResult(status),
        );
        secondRejRig.playModelAudio(wire, MODEL_20MS_PCM);
        secondRejRig.session.sendAudioFrame(SPEECH_FRAME);
        secondRejRig.session.sendAudioFrame(SILENCE_FRAME);
        secondRejRig.session.relayConfirmationResult(
          makeRespondResult(status, "exec_2:relay"),
        );
        secondRejRig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
        expect(
          secondRejRig.proposals().filter((e) => e.callId === "1:now"),
        ).toHaveLength(0);
      } finally {
        secondRejRig.session.terminate();
      }

      // 5. Scheduled after post-decision ask clears and blocks subsequent now
      const schedRig = createGeminiSessionRig(false);
      try {
        const wire = await schedRig.connect(`gem-r7-ctrl-sched-${decision}`);
        sendRespondAndAsk(schedRig, wire, decision, "batch", "ask");
        schedRig.session.submitToolResult(
          "1:respond",
          makeRespondResult(status),
        );
        schedRig.playModelAudio(wire, MODEL_20MS_PCM);
        schedRig.session.sendAudioFrame(SPEECH_FRAME);
        schedRig.session.sendAudioFrame(SILENCE_FRAME);
        schedRig.callTool(wire, "sched", "prepare_booking", SCHEDULED_ARGS);
        schedRig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
        expect(
          schedRig.proposals().filter((e) => e.callId === "1:sched"),
        ).toHaveLength(1);
        expect(
          schedRig.proposals().filter((e) => e.callId === "1:now"),
        ).toHaveLength(0);
      } finally {
        schedRig.session.terminate();
      }
    },
  );

  it("direct session result-only clear: respond(confirm) whose submitToolResult returns rejected/corrected still clears ready", async () => {
    for (const status of ["rejected", "corrected"] as const) {
      const rig = createGeminiSessionRig(false);
      try {
        const wire = await rig.connect(`gem-r7-result-only-${status}`);
        rig.callTool(wire, "ask", "prepare_booking", ON_DEMAND_ARGS);
        rig.playModelAudio(wire, MODEL_20MS_PCM);
        rig.session.sendAudioFrame(SPEECH_FRAME);
        rig.session.sendAudioFrame(SILENCE_FRAME);
        rig.callTool(wire, "respond", "respond_to_confirmation", {
          proposal_ref: "prop_one",
          decision: "confirm",
        });
        rig.session.submitToolResult("1:respond", makeRespondResult(status));
        rig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
        expect(
          rig.proposals().filter((e) => e.callId === "1:now"),
        ).toHaveLength(0);
        expect(
          geminiToolResponses(wire).find((r) => r.id === "now")?.response,
        ).toMatchObject({
          outcome: "needs_input",
          data: { reason: "timing_mode_mismatch" },
        });
      } finally {
        rig.session.terminate();
      }
    }
  });

  it.each([
    { decision: "reject", status: "rejected", mode: "batch" },
    { decision: "reject", status: "rejected", mode: "back_to_back" },
    { decision: "correct", status: "corrected", mode: "batch" },
    { decision: "correct", status: "corrected", mode: "back_to_back" },
  ] as const)(
    "direct session N4 ($mode/$decision): clarification counts advance 1,2,3,4 with request_handoff on 3rd ask",
    async ({ decision, status, mode }) => {
      const rig = createGeminiSessionRig(false);
      try {
        const wire = await rig.connect(`gem-r7-n4-${decision}-${mode}`);
        sendRespondAndAsk(rig, wire, decision, mode, "ask1");
        rig.session.submitToolResult("1:respond", makeRespondResult(status));

        for (const askId of ["ask2", "ask3", "ask4"]) {
          rig.playModelAudio(wire, MODEL_20MS_PCM);
          rig.session.sendAudioFrame(SILENCE_FRAME);
          rig.callTool(wire, askId, "prepare_booking", ON_DEMAND_ARGS);
        }

        const responses = ["ask1", "ask2", "ask3", "ask4"].map(
          (id) => geminiToolResponses(wire).find((r) => r.id === id)!.response,
        );
        expect(
          responses.map(
            (r) =>
              (r.data as { clarification_count: number }).clarification_count,
          ),
        ).toEqual([1, 2, 3, 4]);
        expect(responses[0]?.suggested_next_actions).toEqual([
          "prepare_booking",
        ]);
        expect(responses[1]?.suggested_next_actions).toEqual([
          "prepare_booking",
        ]);
        expect(responses[2]).toMatchObject({
          suggested_next_actions: ["prepare_booking", "request_handoff"],
          data: {
            clarification_count: 3,
            escalation_recommended: true,
            action_required: TIMING_MODE_MISMATCH_ESCALATION_ACTION,
          },
        });
        expect(responses[3]).toMatchObject({
          suggested_next_actions: ["prepare_booking", "request_handoff"],
          data: {
            clarification_count: 4,
            escalation_recommended: true,
            action_required: TIMING_MODE_MISMATCH_ESCALATION_ACTION,
          },
        });
      } finally {
        rig.session.terminate();
      }
    },
  );

  it.each([
    { decision: "reject", status: "rejected" },
    { decision: "correct", status: "corrected" },
  ] as const)(
    "direct session N4 control ($decision): ask1 after submitToolResult counts 1,2,3,4 with request_handoff on 3rd ask",
    async ({ decision, status }) => {
      const rig = createGeminiSessionRig(false);
      try {
        const wire = await rig.connect(`gem-r7-n4-ctrl-${decision}`);
        rig.callTool(wire, "respond", "respond_to_confirmation", {
          proposal_ref: "prop_one",
          decision,
        });
        rig.session.submitToolResult("1:respond", makeRespondResult(status));
        rig.callTool(wire, "ask1", "prepare_booking", ON_DEMAND_ARGS);
        for (const askId of ["ask2", "ask3", "ask4"]) {
          rig.playModelAudio(wire, MODEL_20MS_PCM);
          rig.session.sendAudioFrame(SILENCE_FRAME);
          rig.callTool(wire, askId, "prepare_booking", ON_DEMAND_ARGS);
        }
        const responses = ["ask1", "ask2", "ask3", "ask4"].map(
          (id) => geminiToolResponses(wire).find((r) => r.id === id)!.response,
        );
        expect(
          responses.map(
            (r) =>
              (r.data as { clarification_count: number }).clarification_count,
          ),
        ).toEqual([1, 2, 3, 4]);
        expect(responses[2]?.suggested_next_actions).toEqual([
          "prepare_booking",
          "request_handoff",
        ]);
      } finally {
        rig.session.terminate();
      }
    },
  );
});

describe("Round 8 Codex regressions: PCM remainder isolation & confirmation map capacity", () => {
  const MODEL_20MS_SILENT_PCM = Buffer.from(
    new Int16Array(480).buffer,
  ).toString("base64");

  const makeWave24kBase64 = (sampleCount: number, amplitude = 6500): string => {
    const pcm = new Int16Array(sampleCount);
    for (let i = 0; i < sampleCount; i += 1) {
      pcm[i] = Math.round(
        amplitude * Math.sin((2 * Math.PI * 331 * i) / 24000),
      );
    }
    return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString(
      "base64",
    );
  };

  const makeLowAmplitude24kBase64 = (sampleCount: number, value = 2): string =>
    Buffer.from(
      Int16Array.from({ length: sampleCount }, () => value).buffer,
    ).toString("base64");

  const makeRespondResult = (
    status: "rejected" | "corrected" | "not_armed",
    correlationRef = "exec_r8",
  ): VoiceToolExecutionResult =>
    status === "not_armed"
      ? {
          tool: "respond_to_confirmation",
          outcome: "rejected",
          data: {},
          error_code: "CONFIRMATION_NOT_ARMED",
          error_message: "Confirmation is no longer armed.",
          retryable: false,
          correlation_ref: correlationRef,
        }
      : {
          tool: "respond_to_confirmation",
          outcome: "ok",
          data: {
            decision_status: status,
            proposal_ref: "prop_one",
            confirmation_id: "conf_first",
          },
          correlation_ref: correlationRef,
        };

  const sendRawModelAudio = (
    wire: RealisticGeminiWire,
    data: string,
    turnComplete: boolean,
  ) =>
    wire.message({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data } }],
        },
        ...(turnComplete ? { turnComplete: true } : {}),
      },
    });

  it.each([481, 482, 1024, 4096])(
    "Finding 1 (direct): %i stale pre-ask PCM samples without turnComplete cannot unlock on post-ask silence",
    async (sampleCount) => {
      const rig = createGeminiSessionRig(false);
      try {
        const wire = await rig.connect(`gem-r8-stale-${sampleCount}`);
        sendRawModelAudio(wire, makeWave24kBase64(sampleCount), false);
        rig.callTool(wire, "ask", "prepare_booking", ON_DEMAND_ARGS);
        expect(
          geminiToolResponses(wire).find((r) => r.id === "ask")?.response,
        ).toMatchObject({
          outcome: "needs_input",
          data: { reason: "timing_mode_mismatch" },
        });
        sendRawModelAudio(wire, MODEL_20MS_SILENT_PCM, true);
        rig.session.sendAudioFrame(SPEECH_FRAME);
        rig.session.sendAudioFrame(SILENCE_FRAME);
        rig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
        expect(
          geminiToolResponses(wire).find((r) => r.id === "now")?.response,
        ).toMatchObject({
          outcome: "needs_input",
          data: { reason: "timing_mode_mismatch" },
        });
        expect(rig.proposals()).toHaveLength(0);
      } finally {
        rig.session.terminate();
      }
    },
  );

  it.each([
    {
      label: "480 samples (aligned)",
      data: () => makeWave24kBase64(480),
      endOldTurn: false,
    },
    {
      label: "481 samples with turnComplete",
      data: () => makeWave24kBase64(481),
      endOldTurn: true,
    },
    {
      label: "all-zero 481 samples",
      data: () => makeLowAmplitude24kBase64(481, 0),
      endOldTurn: false,
    },
  ])(
    "Finding 1 control (direct): $label stays blocked on post-ask silence",
    async ({ data, endOldTurn }) => {
      const rig = createGeminiSessionRig(false);
      try {
        const wire = await rig.connect("gem-r8-ctrl");
        sendRawModelAudio(wire, data(), endOldTurn);
        rig.callTool(wire, "ask", "prepare_booking", ON_DEMAND_ARGS);
        sendRawModelAudio(wire, MODEL_20MS_SILENT_PCM, true);
        rig.session.sendAudioFrame(SPEECH_FRAME);
        rig.session.sendAudioFrame(SILENCE_FRAME);
        rig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
        expect(
          geminiToolResponses(wire).find((r) => r.id === "now")?.response,
        ).toMatchObject({
          outcome: "needs_input",
          data: { reason: "timing_mode_mismatch" },
        });
        expect(rig.proposals()).toHaveLength(0);
      } finally {
        rig.session.terminate();
      }
    },
  );

  it("Finding 1 (direct): genuine post-ask audio unlocks once and blocks retry", async () => {
    const rig = createGeminiSessionRig(false);
    try {
      const wire = await rig.connect("gem-r8-real-audio");
      sendRawModelAudio(wire, makeWave24kBase64(481), false);
      rig.callTool(wire, "ask", "prepare_booking", ON_DEMAND_ARGS);
      sendRawModelAudio(wire, makeWave24kBase64(480), true);
      rig.session.sendAudioFrame(SPEECH_FRAME);
      rig.session.sendAudioFrame(SILENCE_FRAME);
      rig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
      rig.callTool(wire, "retry", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(1);
      expect(
        geminiToolResponses(wire).find((r) => r.id === "retry")?.response,
      ).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      rig.session.terminate();
    }
  });

  it("Finding 1 (direct): below-ulaw-precision post-ask audio after stale remainder stays blocked", async () => {
    const rig = createGeminiSessionRig(false);
    try {
      const wire = await rig.connect("gem-r8-low-amp");
      sendRawModelAudio(wire, makeWave24kBase64(481), false);
      rig.callTool(wire, "ask", "prepare_booking", ON_DEMAND_ARGS);
      sendRawModelAudio(wire, makeLowAmplitude24kBase64(480, 2), true);
      rig.session.sendAudioFrame(SPEECH_FRAME);
      rig.session.sendAudioFrame(SILENCE_FRAME);
      rig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
      expect(
        geminiToolResponses(wire).find((r) => r.id === "now")?.response,
      ).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
      expect(rig.proposals()).toHaveLength(0);
    } finally {
      rig.session.terminate();
    }
  });

  it("Finding 1 (direct): same-message stale audio with ask stays blocked on subsequent silence", async () => {
    const rig = createGeminiSessionRig(false);
    try {
      const wire = await rig.connect("gem-r8-same-msg");
      wire.message({
        toolCall: {
          functionCalls: [
            { id: "ask", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
        serverContent: {
          modelTurn: {
            parts: [
              {
                inlineData: {
                  mimeType: "audio/pcm;rate=24000",
                  data: makeWave24kBase64(481),
                },
              },
            ],
          },
        },
      });
      expect(
        geminiToolResponses(wire).find((r) => r.id === "ask")?.response,
      ).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
      sendRawModelAudio(wire, MODEL_20MS_SILENT_PCM, true);
      rig.session.sendAudioFrame(SPEECH_FRAME);
      rig.session.sendAudioFrame(SILENCE_FRAME);
      rig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
      expect(
        geminiToolResponses(wire).find((r) => r.id === "now")?.response,
      ).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
      expect(rig.proposals()).toHaveLength(0);
    } finally {
      rig.session.terminate();
    }
  });

  it("Finding 1 (direct): interleaved scheduled and re-ask isolate stale remainder and keep N4 count", async () => {
    const rig = createGeminiSessionRig(false);
    try {
      const wire = await rig.connect("gem-r8-sched-reask");
      sendRawModelAudio(wire, makeWave24kBase64(481), false);
      rig.callTool(wire, "sched", "prepare_booking", SCHEDULED_ARGS);
      rig.callTool(wire, "ask1", "prepare_booking", ON_DEMAND_ARGS);
      sendRawModelAudio(wire, makeWave24kBase64(481), false);
      rig.callTool(wire, "ask2", "prepare_booking", ON_DEMAND_ARGS);
      sendRawModelAudio(wire, MODEL_20MS_SILENT_PCM, true);
      rig.session.sendAudioFrame(SPEECH_FRAME);
      rig.session.sendAudioFrame(SILENCE_FRAME);
      rig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
      expect(
        geminiToolResponses(wire).find((r) => r.id === "ask1")?.response,
      ).toMatchObject({
        outcome: "needs_input",
        data: { clarification_count: 1 },
      });
      expect(
        geminiToolResponses(wire).find((r) => r.id === "ask2")?.response,
      ).toMatchObject({
        outcome: "needs_input",
        data: { clarification_count: 2 },
      });
      expect(
        geminiToolResponses(wire).find((r) => r.id === "now")?.response,
      ).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch", clarification_count: 2 },
      });
      expect(
        rig
          .proposals()
          .filter(
            (e) =>
              e.kind === "tool_proposal" &&
              e.proposal.name === "prepare_booking" &&
              e.proposal.args.timing.mode === "on_demand",
          ),
      ).toHaveLength(0);
    } finally {
      rig.session.terminate();
    }
  });

  it("Finding 1 (direct): re-ask after real audio + stale tail stays blocked and preserves N4 counts 1, 2", async () => {
    const rig = createGeminiSessionRig(false);
    try {
      const wire = await rig.connect("gem-r8-reask-n4");
      rig.callTool(wire, "ask1", "prepare_booking", ON_DEMAND_ARGS);
      sendRawModelAudio(wire, makeWave24kBase64(481), false);
      rig.callTool(wire, "ask2", "prepare_booking", ON_DEMAND_ARGS);
      sendRawModelAudio(wire, MODEL_20MS_SILENT_PCM, true);
      rig.session.sendAudioFrame(SPEECH_FRAME);
      rig.session.sendAudioFrame(SILENCE_FRAME);
      rig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
      expect(
        geminiToolResponses(wire).find((r) => r.id === "ask1")?.response,
      ).toMatchObject({ data: { clarification_count: 1 } });
      expect(
        geminiToolResponses(wire).find((r) => r.id === "ask2")?.response,
      ).toMatchObject({ data: { clarification_count: 2 } });
      expect(
        geminiToolResponses(wire).find((r) => r.id === "now")?.response,
      ).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch", clarification_count: 2 },
      });
      expect(rig.proposals()).toHaveLength(0);
    } finally {
      rig.session.terminate();
    }
  });

  it("Finding 1 (direct): legitimate post-ask multi-chunk PCM downsampling unlocks once", async () => {
    const rig = createGeminiSessionRig(false);
    try {
      const wire = await rig.connect("gem-r8-legit-split");
      rig.callTool(wire, "ask", "prepare_booking", ON_DEMAND_ARGS);
      // First chunk has 1 non-zero sample (amplitude 6500 at phase pi/2 -> >0);
      // second chunk completes the 3-sample group.
      const singleLoud = Buffer.from(Int16Array.of(6500).buffer).toString(
        "base64",
      );
      sendRawModelAudio(wire, singleLoud, false);
      sendRawModelAudio(wire, MODEL_20MS_SILENT_PCM, true);
      rig.session.sendAudioFrame(SPEECH_FRAME);
      rig.session.sendAudioFrame(SILENCE_FRAME);
      rig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
      rig.callTool(wire, "retry", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(1);
      expect(
        geminiToolResponses(wire).find((r) => r.id === "retry")?.response,
      ).toMatchObject({ outcome: "needs_input" });

      // 2 samples + 1 sample within the same question cycle.
      rig.callTool(wire, "ask2", "prepare_booking", ON_DEMAND_ARGS);
      sendRawModelAudio(
        wire,
        Buffer.from(Int16Array.of(6500, 6500).buffer).toString("base64"),
        false,
      );
      sendRawModelAudio(wire, singleLoud, true);
      rig.session.sendAudioFrame(SPEECH_FRAME);
      rig.session.sendAudioFrame(SILENCE_FRAME);
      rig.callTool(wire, "now2", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(2);
    } finally {
      rig.session.terminate();
    }
  });

  const batchCounts = [1, 63, 64, 65, 66, 200] as const;
  const decisions = [
    { decision: "reject", status: "rejected" },
    { decision: "correct", status: "corrected" },
  ] as const;

  it.each(
    batchCounts.flatMap((count) =>
      decisions.map(({ decision, status }) => ({ count, decision, status })),
    ),
  )(
    "Finding 2 (direct submitToolResult): batch of $count $decision + ask preserves ask after settling all results",
    async ({ count, decision, status }) => {
      const rig = createGeminiSessionRig(false);
      try {
        const wire = await rig.connect(`gem-r8-map-${count}-${decision}`);
        const calls = [
          ...Array.from({ length: count }, (_, i) => ({
            id: `r${i}`,
            name: "respond_to_confirmation",
            args: { proposal_ref: "prop_one", decision },
          })),
          { id: "ask", name: "prepare_booking", args: ON_DEMAND_ARGS },
        ];
        wire.message({ toolCall: { functionCalls: calls } });
        expect(
          geminiToolResponses(wire).find((r) => r.id === "ask")?.response,
        ).toMatchObject({
          outcome: "needs_input",
          data: { reason: "timing_mode_mismatch" },
        });
        for (let i = 0; i < count; i += 1) {
          rig.session.submitToolResult(
            `1:r${i}`,
            makeRespondResult(i === 0 ? status : "not_armed", `exec_r${i}`),
          );
        }
        sendRawModelAudio(wire, makeWave24kBase64(480), true);
        rig.session.sendAudioFrame(SPEECH_FRAME);
        rig.session.sendAudioFrame(SILENCE_FRAME);
        wire.message({
          toolCall: {
            functionCalls: [
              { id: "now", name: "prepare_booking", args: ON_DEMAND_ARGS },
              { id: "retry", name: "prepare_booking", args: ON_DEMAND_ARGS },
            ],
          },
        });
        const onDemandProposals = rig
          .proposals()
          .filter(
            (e) =>
              e.kind === "tool_proposal" &&
              e.proposal.name === "prepare_booking" &&
              e.proposal.args.timing.mode === "on_demand",
          );
        expect(onDemandProposals).toHaveLength(1);
        expect(onDemandProposals[0]).toMatchObject({ callId: "1:now" });
        expect(
          geminiToolResponses(wire).find((r) => r.id === "retry")?.response,
        ).toMatchObject({
          outcome: "needs_input",
          data: { reason: "timing_mode_mismatch" },
        });
      } finally {
        rig.session.terminate();
      }
    },
  );

  it("Finding 2 (direct sendToolResponse): 65 pending reject + ask preserves ask", async () => {
    const rig = createGeminiSessionRig(false);
    try {
      const wire = await rig.connect("gem-r8-send-tool-resp-65");
      const calls = [
        ...Array.from({ length: 65 }, (_, i) => ({
          id: `r${i}`,
          name: "respond_to_confirmation",
          args: { proposal_ref: "prop_one", decision: "reject" },
        })),
        { id: "ask", name: "prepare_booking", args: ON_DEMAND_ARGS },
      ];
      wire.message({ toolCall: { functionCalls: calls } });
      expect(
        geminiToolResponses(wire).find((r) => r.id === "ask")?.response,
      ).toMatchObject({ outcome: "needs_input" });
      rig.session.sendToolResponse(
        "1:r0",
        makeRespondResult("rejected", "exec_r0") as unknown as Record<
          string,
          unknown
        >,
      );
      sendRawModelAudio(wire, makeWave24kBase64(480), true);
      rig.session.sendAudioFrame(SPEECH_FRAME);
      rig.session.sendAudioFrame(SILENCE_FRAME);
      rig.callTool(wire, "now", "prepare_booking", ON_DEMAND_ARGS);
      const onDemandProposals = rig
        .proposals()
        .filter(
          (e) =>
            e.kind === "tool_proposal" &&
            e.proposal.name === "prepare_booking" &&
            e.proposal.args.timing.mode === "on_demand",
        );
      expect(onDemandProposals).toHaveLength(1);
    } finally {
      rig.session.terminate();
    }
  });

  it.each(
    ([1, 64, 65] as const).flatMap((count) =>
      decisions.map(({ decision, status }) => ({ count, decision, status })),
    ),
  )(
    "Finding 2 N4 (direct): batch of $count $decision + ask2 keeps clarification counts 1,2,3,4 with handoff at 3",
    async ({ count, decision, status }) => {
      const rig = createGeminiSessionRig(false);
      try {
        const wire = await rig.connect(`gem-r8-n4-${count}-${decision}`);
        rig.callTool(wire, "ask1", "prepare_booking", ON_DEMAND_ARGS);
        sendRawModelAudio(wire, makeWave24kBase64(480), true);
        rig.session.sendAudioFrame(SILENCE_FRAME);
        wire.message({
          toolCall: {
            functionCalls: [
              ...Array.from({ length: count }, (_, i) => ({
                id: `r${i}`,
                name: "respond_to_confirmation",
                args: { proposal_ref: "prop_one", decision },
              })),
              { id: "ask2", name: "prepare_booking", args: ON_DEMAND_ARGS },
            ],
          },
        });
        for (let i = 0; i < count; i += 1) {
          rig.session.submitToolResult(
            `1:r${i}`,
            makeRespondResult(i === 0 ? status : "not_armed", `exec_r${i}`),
          );
        }
        sendRawModelAudio(wire, makeWave24kBase64(480), true);
        rig.session.sendAudioFrame(SILENCE_FRAME);
        rig.callTool(wire, "ask3", "prepare_booking", ON_DEMAND_ARGS);
        sendRawModelAudio(wire, makeWave24kBase64(480), true);
        rig.session.sendAudioFrame(SILENCE_FRAME);
        rig.callTool(wire, "ask4", "prepare_booking", ON_DEMAND_ARGS);
        const responses = ["ask1", "ask2", "ask3", "ask4"].map(
          (id) => geminiToolResponses(wire).find((r) => r.id === id)!.response,
        );
        expect(
          responses.map(
            (r) =>
              (r.data as { clarification_count: number }).clarification_count,
          ),
        ).toEqual([1, 2, 3, 4]);
        expect(responses[2]).toMatchObject({
          suggested_next_actions: ["prepare_booking", "request_handoff"],
          data: {
            clarification_count: 3,
            escalation_recommended: true,
            action_required: TIMING_MODE_MISMATCH_ESCALATION_ACTION,
          },
        });
        expect(responses[3]).toMatchObject({
          suggested_next_actions: ["prepare_booking", "request_handoff"],
          data: {
            clarification_count: 4,
            escalation_recommended: true,
            action_required: TIMING_MODE_MISMATCH_ESCALATION_ACTION,
          },
        });
      } finally {
        rig.session.terminate();
      }
    },
  );

  it("Finding 2 controls (direct): result-only confirm->rejected, new reject after ask, and reconnect still clear", async () => {
    const rig = createGeminiSessionRig(false);
    try {
      const wire1 = await rig.connect("gem-r8-ctrl-clear-1");
      // 1. Result-only confirm settling as rejected still clears.
      rig.callTool(wire1, "c1", "respond_to_confirmation", {
        proposal_ref: "prop_one",
        decision: "confirm",
      });
      rig.callTool(wire1, "ask1", "prepare_booking", ON_DEMAND_ARGS);
      sendRawModelAudio(wire1, makeWave24kBase64(480), true);
      rig.session.sendAudioFrame(SPEECH_FRAME);
      rig.session.sendAudioFrame(SILENCE_FRAME);
      rig.session.submitToolResult("1:c1", makeRespondResult("rejected"));
      rig.callTool(wire1, "now1", "prepare_booking", ON_DEMAND_ARGS);
      expect(
        geminiToolResponses(wire1).find((r) => r.id === "now1")?.response,
      ).toMatchObject({ outcome: "needs_input" });

      // 2. New reject arriving after ask still clears.
      sendRawModelAudio(wire1, makeWave24kBase64(480), true);
      rig.session.sendAudioFrame(SPEECH_FRAME);
      rig.session.sendAudioFrame(SILENCE_FRAME);
      rig.callTool(wire1, "rej2", "respond_to_confirmation", {
        proposal_ref: "prop_one",
        decision: "reject",
      });
      rig.callTool(wire1, "now2", "prepare_booking", ON_DEMAND_ARGS);
      expect(
        geminiToolResponses(wire1).find((r) => r.id === "now2")?.response,
      ).toMatchObject({ outcome: "needs_input" });

      // 3. Reconnect clears pending ask record.
      sendRawModelAudio(wire1, makeWave24kBase64(480), true);
      rig.session.sendAudioFrame(SPEECH_FRAME);
      rig.session.sendAudioFrame(SILENCE_FRAME);
      const wire2 = await rig.reconnect("gem-r8-ctrl-clear-2");
      rig.callTool(wire2, "now3", "prepare_booking", ON_DEMAND_ARGS);
      expect(
        geminiToolResponses(wire2).find((r) => r.id === "now3")?.response,
      ).toMatchObject({ outcome: "needs_input" });
      expect(
        rig
          .proposals()
          .filter(
            (e) =>
              e.kind === "tool_proposal" &&
              e.proposal.name === "prepare_booking",
          ),
      ).toHaveLength(0);
    } finally {
      rig.session.terminate();
    }
  });
});
