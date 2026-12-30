import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceToolExecutionResult } from "@drts/contracts";
import {
  muLawToPcm16,
  pcm16ToMuLaw,
} from "../../../apps/voice-media-worker/src/media/audio-codec";
import { VoiceMediaOutputFence } from "../../../apps/voice-media-worker/src/media/output-fence";
import { ExternalMediaSocket } from "../../../apps/voice-media-worker/src/pbx/external-media-socket";
import type { PbxWebSocketEvent } from "../../../apps/voice-media-worker/src/pbx/pbx-websocket-transport";
import type {
  NativeVoiceDuplexEvent,
  NativeVoiceTransportEvent,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import {
  createNativeConfirmationReadbackPlayer,
  createNativeToolCallExecutor,
  createPbxConfirmationReadbackAudioPlayer,
} from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";
import { NativeVoiceCallRoute } from "../../../apps/voice-media-worker/src/server/native-voice-route";
import type { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";
import {
  makeSpeechMuLawFrame,
  makeValidAsteriskWav,
} from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";

const FRAME_BYTES = 160;
const SILENCE_FRAME = new Uint8Array(FRAME_BYTES).fill(0xff);
const SPEECH_FRAME = makeSpeechMuLawFrame();
// Decoded RMS ~313: below default 400 threshold, above custom vadRmsThreshold=200.
const QUIET_SPEECH_FRAME = pcm16ToMuLaw(
  Int16Array.from(muLawToPcm16(SPEECH_FRAME), (v) => Math.round(v * 0.06)),
);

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

// 20ms at 24 kHz = 480 PCM16 samples (encodes to 160 μ-law bytes = 1 carrier frame).
const MODEL_20MS_NON_SILENT_PCM = Buffer.from(
  Int16Array.from({ length: 480 }, (_, i) => (i % 2 === 0 ? 4_000 : -4_000))
    .buffer,
).toString("base64");

// 10ms at 24 kHz = 240 PCM16 samples (encodes to 80 μ-law bytes = unsent sub-frame tail).
const MODEL_10MS_NON_SILENT_PCM = Buffer.from(
  Int16Array.from({ length: 240 }, (_, i) => (i % 2 === 0 ? 4_000 : -4_000))
    .buffer,
).toString("base64");

// 20ms silent (480 zeros -> 160 μ-law 0xff) + 10ms non-silent (240 samples -> 80 μ-law tail).
const MODEL_SILENT_160_PLUS_TAIL_80_PCM = Buffer.from(
  Int16Array.from({ length: 720 }, (_, i) =>
    i < 480 ? 0 : i % 2 === 0 ? 4_000 : -4_000,
  ).buffer,
).toString("base64");

// 20ms silent (160B) + 20ms non-silent (160B) = two full carrier frames.
const MODEL_SILENT_160_PLUS_LOUD_160_PCM = Buffer.from(
  Int16Array.from({ length: 960 }, (_, i) =>
    i < 480 ? 0 : i % 2 === 0 ? 4_000 : -4_000,
  ).buffer,
).toString("base64");

const MODEL_20MS_SILENT_PCM = Buffer.from(new Int16Array(480).buffer).toString(
  "base64",
);

// 480 PCM16 samples all equal to 1: encodes to μ-law 0xff, decodes to all 0.
const MODEL_20MS_SUB_ULAW_PCM = Buffer.from(
  Int16Array.from({ length: 480 }, () => 1).buffer,
).toString("base64");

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

  open(sessionId = "probe-wire") {
    this.openSocket();
    this.completeSetup(sessionId);
  }

  openSocket() {
    this.emit("open");
  }

  completeSetup(sessionId = "probe-wire") {
    this.message({ setupComplete: { sessionId } });
  }

  message(payload: Record<string, unknown>) {
    this.emit("message", { data: JSON.stringify(payload) });
  }

  isTranscriptionRequested(): boolean {
    return this.transcriptionRequested;
  }

  private emit(type: string, event: NativeVoiceTransportEvent = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

class CarrierWire {
  private readonly listeners = new Map<
    string,
    Array<(event: PbxWebSocketEvent) => void>
  >();
  private playedUntil = 0;
  private queueGeneration = 0;
  readonly transmittedChunks: Uint8Array[] = [];
  flushes = 0;

  addEventListener(type: string, listener: (event: PbxWebSocketEvent) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  send(data: string | Uint8Array) {
    if (typeof data !== "string") {
      this.transmittedChunks.push(data.slice());
      this.playedUntil =
        Math.max(this.playedUntil, performance.now()) + data.byteLength / 8;
      return;
    }
    if (data.startsWith("FLUSH_MEDIA")) {
      this.flushes += 1;
      this.queueGeneration += 1;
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

function toolResponses(wire: RealisticGeminiWire) {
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

function createProbeCall(
  sessionId: string,
  options?: { deferSetupComplete?: boolean; vadRmsThreshold?: number },
) {
  const carrier = new CarrierWire();
  const media = new ExternalMediaSocket(
    `conn-${sessionId}`,
    carrier as never,
    {
      handleExternalMediaTextFrame: (_connectionId: string, text: string) => {
        if (text === "MEDIA_START") {
          return {
            kind: "media_start",
            sessionId,
            optimalFrameSize: FRAME_BYTES,
          };
        }
        if (text === "MEDIA_XOFF") return { kind: "xoff" };
        if (text === "MEDIA_XON") return { kind: "xon" };
        if (text.startsWith("MEDIA_BUFFERING_COMPLETED ")) {
          return {
            kind: "media_buffering_completed",
            sessionId,
            markerId: text.split(" ")[1],
          };
        }
        return { kind: "rejected", reason: "unexpected_frame" };
      },
    } as never,
  );
  carrier.receive("MEDIA_START");

  let tx = 0;
  let drop = 0;
  const pbx = {
    sendAudio: (
      _session: string,
      chunk: Uint8Array,
      sent?: () => void,
      dropped?: () => void,
    ) =>
      media.sendAudio(
        chunk,
        () => {
          tx += 1;
          sent?.();
        },
        () => {
          drop += 1;
          dropped?.();
        },
      ),
    flush: () => media.flush(),
    endAudioSegment: (_session: string, mode: "complete" | "discard") =>
      media.endAudioSegment(mode),
    getOutboundFrameLayout: () => media.getReframingState(),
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

  const executed: string[] = [];
  const client = {
    getSession: async () => ({
      session: {
        voiceSessionId: sessionId,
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
      request: { toolCall: { name: string } },
    ): Promise<VoiceToolExecutionResult> => {
      executed.push(request.toolCall.name);
      return {
        tool: request.toolCall.name,
        outcome: "ok",
        data: {},
        correlation_ref: `exec_${executed.length}`,
      } as VoiceToolExecutionResult;
    },
    markConfirmationReadbackCompleted: vi.fn(),
  } as unknown as VoiceApiClient;

  const execute = createNativeToolCallExecutor(client);
  const wires: RealisticGeminiWire[] = [];
  const events: NativeVoiceDuplexEvent[] = [];
  let session!: GeminiLiveDuplexSession;
  const route = new NativeVoiceCallRoute({
    sessionId,
    scopeId: "scope",
    principalId: "native_voice_provider",
    pbx,
    outputSampleRateHz: 8_000,
    ...(options?.vadRmsThreshold !== undefined
      ? { vadRmsThreshold: options.vadRmsThreshold }
      : {}),
    createDuplexSession: () => {
      session = new GeminiLiveDuplexSession(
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
        },
      );
      session.onEvent((event) => events.push(event));
      return session;
    },
    executeToolCall: (proposal, callId, signal, meta) =>
      execute(sessionId, proposal, callId, signal, meta),
    playConfirmationReadback: async () => true,
  });

  const primary = wires[0]!;
  if (options?.deferSetupComplete) {
    primary.openSocket();
  } else {
    primary.open(`gem-${sessionId}`);
  }

  const sendToolCall = (
    id: string,
    args: Record<string, unknown> = ON_DEMAND_ARGS,
  ) =>
    primary.message({
      toolCall: {
        functionCalls: [{ id, name: "prepare_booking", args }],
      },
    });
  const sendModelAudio = (data = MODEL_20MS_NON_SILENT_PCM, endTurn = true) =>
    primary.message({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data } }],
        },
        ...(endTurn ? { turnComplete: true } : {}),
      },
    });
  const sendFrames = (frame: Uint8Array, count = 12) => {
    for (let i = 0; i < count; i += 1) route.handleInboundAudio(frame);
  };
  const sendSpeech = (count = 12) => {
    sendFrames(SPEECH_FRAME, count);
  };
  const sendSilence = (count = 40) => {
    sendFrames(SILENCE_FRAME, count);
  };
  const proposalCount = () =>
    events.filter((e) => e.kind === "tool_proposal").length;
  const responseFor = (id: string) =>
    toolResponses(primary).find((r) => r.id === id)?.response;
  const flushAsync = async (ms = 20) => {
    await vi.advanceTimersByTimeAsync(ms);
  };

  return {
    carrier,
    media,
    route,
    session,
    primary,
    executed,
    stats: () => ({
      tx,
      drop,
      proposals: proposalCount(),
      executions: executed.length,
      flushes: carrier.flushes,
    }),
    sendToolCall,
    sendModelAudio,
    sendFrames,
    sendSpeech,
    sendSilence,
    completeSetup: () => primary.completeSetup(`gem-${sessionId}`),
    responseFor,
    flushAsync,
    wires,
  };
}

describe("Codex 9-case formal ExternalMediaSocket N2 probe", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("Case 1: continuous caller speech across model audio without silence gap stays blocked (0/0)", async () => {
    const c = createProbeCall("case-1");
    try {
      await c.flushAsync();
      expect(c.primary.isTranscriptionRequested()).toBe(false);
      c.sendToolCall("ask");
      await c.flushAsync();
      expect(c.responseFor("ask")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
      c.sendSpeech(12);
      c.sendModelAudio();
      c.sendSpeech(12);
      c.sendSilence(40);
      c.sendToolCall("od");
      await c.flushAsync();
      expect(c.stats()).toMatchObject({ proposals: 0, executions: 0 });
      expect(c.responseFor("od")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      c.route.close();
    }
  });

  it("Case 2 (control): intervening silence before model audio allows new onset once (1/1)", async () => {
    const c = createProbeCall("case-2");
    try {
      await c.flushAsync();
      c.sendToolCall("ask");
      await c.flushAsync();
      c.sendSpeech(12);
      c.sendSilence(40);
      c.sendModelAudio();
      c.sendSpeech(12);
      c.sendSilence(40);
      c.sendToolCall("od");
      await c.flushAsync();
      expect(c.stats()).toMatchObject({
        tx: 1,
        drop: 0,
        proposals: 1,
        executions: 1,
      });
      expect(c.responseFor("od")).toMatchObject({ outcome: "ok" });
    } finally {
      c.route.close();
    }
  });

  it("Case 3: same functionCalls array [now, retry] allows only the first (1/1, retry needs_input)", async () => {
    const c = createProbeCall("case-3");
    try {
      await c.flushAsync();
      c.sendToolCall("ask");
      await c.flushAsync();
      c.sendModelAudio();
      c.sendSpeech(12);
      c.sendSilence(40);
      c.primary.message({
        toolCall: {
          functionCalls: [
            { id: "now", name: "prepare_booking", args: ON_DEMAND_ARGS },
            { id: "retry", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      await c.flushAsync();
      expect(c.stats()).toMatchObject({ proposals: 1, executions: 1 });
      expect(c.responseFor("now")).toMatchObject({ outcome: "ok" });
      expect(c.responseFor("retry")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      c.route.close();
    }
  });

  it("Case 4: sequential retry after first ok stays blocked (1/1, retry needs_input)", async () => {
    const c = createProbeCall("case-4");
    try {
      await c.flushAsync();
      c.sendToolCall("ask");
      await c.flushAsync();
      c.sendModelAudio();
      c.sendSpeech(12);
      c.sendSilence(40);
      c.sendToolCall("now");
      await c.flushAsync();
      expect(c.responseFor("now")).toMatchObject({ outcome: "ok" });
      c.sendToolCall("retry");
      await c.flushAsync();
      expect(c.stats()).toMatchObject({ proposals: 1, executions: 1 });
      expect(c.responseFor("retry")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      c.route.close();
    }
  });

  it("Case 5 (Finding #3a): MEDIA_XOFF -> queued 20ms audio + turnComplete -> barge-in flush (tx=0, drop=1) -> MEDIA_XON -> silence -> on_demand stays blocked (0/0)", async () => {
    const c = createProbeCall("case-5");
    try {
      await c.flushAsync();
      c.sendToolCall("ask");
      await c.flushAsync();
      c.carrier.receive("MEDIA_XOFF");
      c.sendModelAudio();
      expect(c.stats()).toMatchObject({ tx: 0, drop: 0 });
      c.sendSpeech(12);
      c.carrier.receive("MEDIA_XON");
      c.sendSilence(40);
      c.sendToolCall("od");
      await c.flushAsync();
      expect(c.stats()).toMatchObject({
        tx: 0,
        drop: 1,
        proposals: 0,
        executions: 0,
      });
      expect(c.responseFor("od")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      c.route.close();
    }
  });

  it("Case 6 (Finding #3b): 480 PCM16 samples all equal to 1 (u-law decodes to all 0) stays blocked (0/0)", async () => {
    const c = createProbeCall("case-6");
    try {
      await c.flushAsync();
      c.sendToolCall("ask");
      await c.flushAsync();
      c.sendModelAudio(MODEL_20MS_SUB_ULAW_PCM);
      c.sendSpeech(12);
      c.sendSilence(40);
      c.sendToolCall("od");
      await c.flushAsync();
      expect(c.stats()).toMatchObject({ proposals: 0, executions: 0 });
      expect(c.responseFor("od")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      c.route.close();
    }
  });

  it("Case 7 (control for #3a): MEDIA_XOFF -> queued 20ms audio + turnComplete -> MEDIA_XON (tx=1, drop=0) -> new speech onset allows once (1/1)", async () => {
    const c = createProbeCall("case-7");
    try {
      await c.flushAsync();
      c.sendToolCall("ask");
      await c.flushAsync();
      c.carrier.receive("MEDIA_XOFF");
      c.sendModelAudio();
      expect(c.stats()).toMatchObject({ tx: 0, drop: 0 });
      c.carrier.receive("MEDIA_XON");
      expect(c.stats()).toMatchObject({ tx: 1, drop: 0 });
      c.sendSpeech(12);
      c.sendSilence(40);
      c.sendToolCall("od");
      await c.flushAsync();
      expect(c.stats()).toMatchObject({
        tx: 1,
        drop: 0,
        proposals: 1,
        executions: 1,
      });
      expect(c.responseFor("od")).toMatchObject({ outcome: "ok" });
      c.sendToolCall("od2");
      await c.flushAsync();
      expect(c.stats()).toMatchObject({ proposals: 1, executions: 1 });
      expect(c.responseFor("od2")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      c.route.close();
    }
  });

  it("Case 8: no model audio stays blocked (0/0)", async () => {
    const c = createProbeCall("case-8");
    try {
      await c.flushAsync();
      c.sendToolCall("ask");
      await c.flushAsync();
      c.sendSpeech(12);
      c.sendSilence(40);
      c.sendToolCall("od");
      await c.flushAsync();
      expect(c.stats()).toMatchObject({
        tx: 0,
        drop: 0,
        proposals: 0,
        executions: 0,
      });
      expect(c.responseFor("od")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      c.route.close();
    }
  });

  it("Case 9: transmitted model audio without caller speech stays blocked (0/0)", async () => {
    const c = createProbeCall("case-9");
    try {
      await c.flushAsync();
      c.sendToolCall("ask");
      await c.flushAsync();
      c.sendModelAudio();
      c.sendToolCall("od");
      await c.flushAsync();
      expect(c.stats()).toMatchObject({
        tx: 1,
        drop: 0,
        proposals: 0,
        executions: 0,
      });
      expect(c.responseFor("od")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      c.route.close();
    }
  });
});

describe("N2 wire-confirmed transmission negative & isolation regressions", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("unknown delivery (bare mock sendAudio never invoking onTransmitted) stays blocked (0/0)", async () => {
    const wires: RealisticGeminiWire[] = [];
    const executed: string[] = [];
    const route = new NativeVoiceCallRoute({
      sessionId: "unknown-delivery",
      scopeId: "scope",
      principalId: "native_voice_provider",
      pbx: { sendAudio: () => undefined, flush: () => undefined },
      outputSampleRateHz: 8_000,
      createDuplexSession: () =>
        new GeminiLiveDuplexSession(
          () => {
            const w = new RealisticGeminiWire();
            wires.push(w);
            return w;
          },
          {
            url: "wss://example.invalid/gemini",
            headers: {},
            model: "gemini-live-2.5-flash-native-audio",
            voice: "Aoede",
          },
        ),
      executeToolCall: async (proposal) => {
        executed.push(proposal.name);
        return {
          tool: proposal.name,
          outcome: "ok",
          data: {},
          correlation_ref: "exec_1",
        } as VoiceToolExecutionResult;
      },
      playConfirmationReadback: async () => true,
    });
    try {
      const wire = wires[0]!;
      wire.open("gem-unknown");
      await vi.advanceTimersByTimeAsync(20);
      wire.message({
        toolCall: {
          functionCalls: [
            { id: "ask", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      await vi.advanceTimersByTimeAsync(20);
      wire.message({
        serverContent: {
          modelTurn: {
            parts: [
              {
                inlineData: {
                  mimeType: "audio/pcm;rate=24000",
                  data: MODEL_20MS_NON_SILENT_PCM,
                },
              },
            ],
          },
          turnComplete: true,
        },
      });
      for (let i = 0; i < 12; i += 1) route.handleInboundAudio(SPEECH_FRAME);
      for (let i = 0; i < 40; i += 1) route.handleInboundAudio(SILENCE_FRAME);
      wire.message({
        toolCall: {
          functionCalls: [
            { id: "od", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ],
        },
      });
      await vi.advanceTimersByTimeAsync(20);
      expect(executed).toEqual([]);
      expect(
        toolResponses(wire).find((r) => r.id === "od")?.response,
      ).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      route.close();
    }
  });

  it("stale onTransmitted callback after localClear, transfer, or reconnect never unlocks", async () => {
    const scenarios = ["localClear", "transfer", "reconnect"] as const;
    for (const mode of scenarios) {
      const queuedCallbacks: Array<{
        tx?: (() => void) | undefined;
        drop?: (() => void) | undefined;
      }> = [];
      const wires: RealisticGeminiWire[] = [];
      const executed: string[] = [];
      const route = new NativeVoiceCallRoute({
        sessionId: `stale-${mode}`,
        scopeId: "scope",
        principalId: "native_voice_provider",
        pbx: {
          sendAudio: (_sid, _chunk, onTransmitted, onDiscarded) => {
            queuedCallbacks.push({ tx: onTransmitted, drop: onDiscarded });
            return "queued";
          },
          flush: () => undefined,
        },
        outputSampleRateHz: 8_000,
        createDuplexSession: () =>
          new GeminiLiveDuplexSession(
            () => {
              const w = new RealisticGeminiWire();
              wires.push(w);
              return w;
            },
            {
              url: "wss://example.invalid/gemini",
              headers: {},
              model: "gemini-live-2.5-flash-native-audio",
              voice: "Aoede",
            },
          ),
        executeToolCall: async (proposal) => {
          executed.push(proposal.name);
          return {
            tool: proposal.name,
            outcome: "ok",
            data: {},
            correlation_ref: "exec_1",
          } as VoiceToolExecutionResult;
        },
        playConfirmationReadback: async () => true,
      });
      try {
        const w1 = wires[0]!;
        w1.open("gem-stale-1");
        await vi.advanceTimersByTimeAsync(20);
        w1.message({
          toolCall: {
            functionCalls: [
              { id: "ask", name: "prepare_booking", args: ON_DEMAND_ARGS },
            ],
          },
        });
        await vi.advanceTimersByTimeAsync(20);
        w1.message({
          serverContent: {
            modelTurn: {
              parts: [
                {
                  inlineData: {
                    mimeType: "audio/pcm;rate=24000",
                    data: MODEL_20MS_NON_SILENT_PCM,
                  },
                },
              ],
            },
            turnComplete: true,
          },
        });
        expect(queuedCallbacks).toHaveLength(1);
        const fence = (route as unknown as { fence: VoiceMediaOutputFence })
          .fence;
        if (mode === "localClear") {
          fence.localClear();
        } else if (mode === "transfer") {
          const access = fence.issueAccess("native_voice_provider")!;
          expect(fence.transfer(access, "human", "agent-1")).toBe(true);
        } else {
          const session = (
            route as unknown as { duplexSession: GeminiLiveDuplexSession }
          ).duplexSession;
          const reconnecting = session.reconnect();
          const w2 = wires[1]!;
          w2.open("gem-stale-2");
          await reconnecting;
          w2.message({
            toolCall: {
              functionCalls: [
                { id: "ask2", name: "prepare_booking", args: ON_DEMAND_ARGS },
              ],
            },
          });
          await vi.advanceTimersByTimeAsync(20);
        }
        // Late transmission callback for the stale frame fires after invalidation.
        queuedCallbacks[0]!.tx?.();
        for (let i = 0; i < 12; i += 1) route.handleInboundAudio(SPEECH_FRAME);
        for (let i = 0; i < 40; i += 1) route.handleInboundAudio(SILENCE_FRAME);
        const activeWire = wires.at(-1)!;
        activeWire.message({
          toolCall: {
            functionCalls: [
              { id: "od", name: "prepare_booking", args: ON_DEMAND_ARGS },
            ],
          },
        });
        await vi.advanceTimersByTimeAsync(20);
        expect(executed).toEqual([]);
        expect(
          toolResponses(activeWire).find((r) => r.id === "od")?.response,
        ).toMatchObject({
          outcome: "needs_input",
          data: { reason: "timing_mode_mismatch" },
        });
      } finally {
        route.close();
      }
    }
  });

  it("cross-call isolation: Call B transmitting gemini-response-1 never unlocks Call A behind MEDIA_XOFF", async () => {
    const callA = createProbeCall("iso-a");
    const callB = createProbeCall("iso-b");
    try {
      await callA.flushAsync();
      await callB.flushAsync();
      callA.sendToolCall("askA");
      callB.sendToolCall("askB");
      await callA.flushAsync();
      await callB.flushAsync();

      callA.carrier.receive("MEDIA_XOFF");
      callA.sendModelAudio();
      // Call B transmits its own gemini-response-1 freely.
      callB.sendModelAudio();
      expect(callA.stats()).toMatchObject({ tx: 0, drop: 0 });
      expect(callB.stats()).toMatchObject({ tx: 1, drop: 0 });

      callA.sendSpeech(12);
      callA.carrier.receive("MEDIA_XON");
      callA.sendSilence(40);
      callA.sendToolCall("odA");
      await callA.flushAsync();
      expect(callA.stats()).toMatchObject({
        tx: 0,
        drop: 1,
        proposals: 0,
        executions: 0,
      });
      expect(callA.responseFor("odA")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });

      // Call B itself still unlocks once from its own transmitted audio.
      callB.sendSpeech(12);
      callB.sendSilence(40);
      callB.sendToolCall("odB");
      await callB.flushAsync();
      expect(callB.stats()).toMatchObject({
        tx: 1,
        drop: 0,
        proposals: 1,
        executions: 1,
      });
    } finally {
      callA.route.close();
      callB.route.close();
    }
  });

  it("stale question: audio queued under ask1 drained after ask2 (or scheduled/rejected clear + ask2) never unlocks ask2", async () => {
    for (const resetMode of ["reask", "scheduled", "rejected"] as const) {
      const c = createProbeCall(`stale-q-${resetMode}`);
      try {
        await c.flushAsync();
        c.sendToolCall("ask1");
        await c.flushAsync();
        c.carrier.receive("MEDIA_XOFF");
        c.sendModelAudio();
        expect(c.stats()).toMatchObject({ tx: 0, drop: 0 });

        if (resetMode === "scheduled") {
          c.sendToolCall("sched", SCHEDULED_ARGS);
          await c.flushAsync();
          c.primary.message({ serverContent: { turnComplete: true } });
          expect(c.executed).toEqual(["prepare_booking"]);
        } else if (resetMode === "rejected") {
          c.session.relayConfirmationResult({
            tool: "respond_to_confirmation",
            outcome: "ok",
            data: {
              decision_status: "rejected",
              proposal_ref: "prop_stale",
              confirmation_id: "conf_stale",
            },
            correlation_ref: "corr_stale",
          });
        }

        c.sendToolCall("ask2");
        await c.flushAsync();
        expect(c.responseFor("ask2")).toMatchObject({
          outcome: "needs_input",
          data: { reason: "timing_mode_mismatch" },
        });

        // Now ask1's queued audio finally transmits!
        c.carrier.receive("MEDIA_XON");
        expect(c.stats()).toMatchObject({ tx: 1, drop: 0 });
        c.sendSpeech(12);
        c.sendSilence(40);
        c.sendToolCall("od");
        await c.flushAsync();
        const expectedExecs = resetMode === "scheduled" ? 1 : 0;
        expect(c.stats()).toMatchObject({
          proposals: expectedExecs,
          executions: expectedExecs,
        });
        expect(c.responseFor("od")).toMatchObject({
          outcome: "needs_input",
          data: { reason: "timing_mode_mismatch" },
        });
      } finally {
        c.route.close();
      }
    }
  });

  it("unsent sub-frame tail and per-piece non-silence: only a transmitted non-silent slice unlocks", async () => {
    // 1. Sub-frame non-silent tail (80B) held in frameCarry (turn still open) never unlocks.
    const tailOnly = createProbeCall("tail-only");
    tailOnly.media.startPairedPlayout("ulaw", () => true);
    try {
      await tailOnly.flushAsync();
      tailOnly.sendToolCall("ask");
      await tailOnly.flushAsync();
      tailOnly.sendModelAudio(MODEL_10MS_NON_SILENT_PCM, false);
      expect(tailOnly.stats()).toMatchObject({ tx: 0, drop: 0 });
      tailOnly.sendSpeech(12);
      tailOnly.primary.message({ serverContent: { turnComplete: true } });
      tailOnly.sendSilence(40);
      tailOnly.sendToolCall("od");
      await tailOnly.flushAsync();
      expect(tailOnly.stats()).toMatchObject({
        tx: 0,
        drop: 1,
        proposals: 0,
        executions: 0,
      });
      expect(tailOnly.responseFor("od")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      tailOnly.route.close();
      tailOnly.media.close();
    }

    // 2. Silent 160B transmitted + non-silent 80B tail held in frameCarry (turn still open) -> stays blocked.
    const silentPlusTail = createProbeCall("silent-plus-tail");
    silentPlusTail.media.startPairedPlayout("ulaw", () => true);
    try {
      await silentPlusTail.flushAsync();
      silentPlusTail.sendToolCall("ask");
      await silentPlusTail.flushAsync();
      silentPlusTail.sendModelAudio(MODEL_SILENT_160_PLUS_TAIL_80_PCM, false);
      expect(silentPlusTail.stats()).toMatchObject({ tx: 1, drop: 0 });
      silentPlusTail.sendSpeech(12);
      await silentPlusTail.flushAsync();
      silentPlusTail.primary.message({ serverContent: { turnComplete: true } });
      silentPlusTail.sendSilence(40);
      silentPlusTail.sendToolCall("od");
      await silentPlusTail.flushAsync();
      expect(silentPlusTail.stats()).toMatchObject({
        tx: 1,
        drop: 1,
        proposals: 0,
        executions: 0,
      });
      expect(silentPlusTail.responseFor("od")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      silentPlusTail.route.close();
      silentPlusTail.media.close();
    }

    // 3. Silent 160B transmitted synchronously, then non-silent 160B dropped under XOFF/flush -> stays blocked.
    const silentTxLoudDrop = createProbeCall("silent-tx-loud-drop");
    try {
      await silentTxLoudDrop.flushAsync();
      silentTxLoudDrop.sendToolCall("ask");
      await silentTxLoudDrop.flushAsync();
      silentTxLoudDrop.sendModelAudio(MODEL_20MS_SILENT_PCM);
      expect(silentTxLoudDrop.stats()).toMatchObject({ tx: 1, drop: 0 });
      silentTxLoudDrop.carrier.receive("MEDIA_XOFF");
      silentTxLoudDrop.sendModelAudio(MODEL_20MS_NON_SILENT_PCM);
      expect(silentTxLoudDrop.stats()).toMatchObject({ tx: 1, drop: 0 });
      silentTxLoudDrop.sendSpeech(12);
      silentTxLoudDrop.carrier.receive("MEDIA_XON");
      silentTxLoudDrop.sendSilence(40);
      silentTxLoudDrop.sendToolCall("od");
      await silentTxLoudDrop.flushAsync();
      expect(silentTxLoudDrop.stats()).toMatchObject({
        tx: 1,
        drop: 1,
        proposals: 0,
        executions: 0,
      });
      expect(silentTxLoudDrop.responseFor("od")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      silentTxLoudDrop.route.close();
    }

    // 4. Control: silent 160B + loud 160B BOTH transmitted (reframing enabled) -> unlocks once.
    const bothTx = createProbeCall("silent-plus-loud-tx");
    bothTx.media.startPairedPlayout("ulaw", () => true);
    try {
      await bothTx.flushAsync();
      bothTx.sendToolCall("ask");
      await bothTx.flushAsync();
      bothTx.sendModelAudio(MODEL_SILENT_160_PLUS_LOUD_160_PCM);
      expect(bothTx.stats()).toMatchObject({ tx: 2, drop: 0 });
      bothTx.sendSpeech(12);
      bothTx.sendSilence(40);
      bothTx.sendToolCall("od");
      await bothTx.flushAsync();
      expect(bothTx.stats()).toMatchObject({
        tx: 2,
        drop: 0,
        proposals: 1,
        executions: 1,
      });
      expect(bothTx.responseFor("od")).toMatchObject({ outcome: "ok" });
    } finally {
      bothTx.route.close();
      bothTx.media.close();
    }
  });

  it("echo-rejected speech frame followed by fence.localClear() never unlocks; subsequent genuine onset unlocks once", async () => {
    const c = createProbeCall("echo-then-clear");
    try {
      await c.flushAsync();
      c.sendToolCall("ask");
      await c.flushAsync();
      c.sendModelAudio();
      expect(c.stats()).toMatchObject({ tx: 1, drop: 0 });

      // Simulate an echo-rejected speech frame: sendAudioFrame runs before route VAD marks it likelyEcho.
      const routeInternal = c.route as unknown as {
        fence: VoiceMediaOutputFence;
        echoReference:
          | { isLikelyEcho: () => boolean; dispose: () => void }
          | undefined;
      };
      routeInternal.echoReference = {
        isLikelyEcho: () => true,
        dispose: () => undefined,
      };
      c.route.handleInboundAudio(SPEECH_FRAME);
      // Now localClear() invokes sink.clear() -> holdEmptyTurnNudge() inside localClear depth.
      routeInternal.fence.localClear();
      c.sendSilence(40);
      c.sendToolCall("od_echo");
      await c.flushAsync();
      expect(c.stats()).toMatchObject({ proposals: 0, executions: 0 });
      expect(c.responseFor("od_echo")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });

      // Now genuine non-echo model audio + caller speech onset unlocks once.
      routeInternal.echoReference = {
        isLikelyEcho: () => false,
        dispose: () => undefined,
      };
      c.sendModelAudio();
      c.sendSpeech(12);
      c.sendSilence(40);
      c.sendToolCall("od_real");
      await c.flushAsync();
      expect(c.stats()).toMatchObject({ proposals: 1, executions: 1 });
      expect(c.responseFor("od_real")).toMatchObject({ outcome: "ok" });
    } finally {
      c.route.close();
    }
  });
});

describe("Round 4 Codex regressions: pre-connect replay and custom vadRmsThreshold N2 alignment", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("Finding 1 (default threshold, normal mode): pre-connect speech continuing across model audio stays blocked (0/0)", async () => {
    const c = createProbeCall("r4-f1-normal", { deferSetupComplete: true });
    try {
      c.sendSpeech(12);
      c.completeSetup();
      await c.flushAsync();
      expect(c.primary.isTranscriptionRequested()).toBe(false);
      c.sendToolCall("ask");
      await c.flushAsync();
      expect(c.responseFor("ask")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
      expect((c.route as unknown as { inSpeech: boolean }).inSpeech).toBe(true);
      const flushesBefore = c.stats().flushes;
      c.sendModelAudio();
      expect(c.stats()).toMatchObject({ tx: 1, drop: 0 });
      c.sendSpeech(12);
      c.sendSilence(40);
      c.sendToolCall("now");
      await c.flushAsync();
      expect(c.stats().flushes - flushesBefore).toBe(0);
      expect(c.stats()).toMatchObject({ proposals: 0, executions: 0 });
      expect(c.responseFor("now")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      c.route.close();
    }
  });

  it("Finding 1 (paired playout mode): pre-connect speech continuing across model audio stays blocked (0/0)", async () => {
    const c = createProbeCall("r4-f1-paired", { deferSetupComplete: true });
    c.media.startPairedPlayout("ulaw", () => true);
    try {
      c.sendSpeech(12);
      c.completeSetup();
      await c.flushAsync();
      c.sendToolCall("ask");
      await c.flushAsync();
      expect(c.responseFor("ask")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
      expect((c.route as unknown as { inSpeech: boolean }).inSpeech).toBe(true);
      const flushesBefore = c.stats().flushes;
      c.sendModelAudio();
      expect(c.stats()).toMatchObject({ tx: 1, drop: 0 });
      c.sendSpeech(12);
      c.sendSilence(40);
      c.sendToolCall("now");
      await c.flushAsync();
      expect(c.stats().flushes - flushesBefore).toBe(0);
      expect(c.stats()).toMatchObject({ proposals: 0, executions: 0 });
      expect(c.responseFor("now")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      c.route.close();
      c.media.close();
    }
  });

  it("Finding 1 control A: silence before model audio allows new onset once (1/1)", async () => {
    const c = createProbeCall("r4-f1-ctrl-silence", {
      deferSetupComplete: true,
    });
    try {
      c.sendSpeech(12);
      c.completeSetup();
      await c.flushAsync();
      c.sendToolCall("ask");
      await c.flushAsync();
      c.sendSilence(40);
      c.sendModelAudio();
      c.sendSpeech(12);
      c.sendSilence(40);
      c.sendToolCall("now");
      await c.flushAsync();
      expect(c.stats()).toMatchObject({
        tx: 1,
        drop: 0,
        proposals: 1,
        executions: 1,
      });
      expect(c.responseFor("now")).toMatchObject({ outcome: "ok" });
      c.sendToolCall("now2");
      await c.flushAsync();
      expect(c.stats()).toMatchObject({ proposals: 1, executions: 1 });
      expect(c.responseFor("now2")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      c.route.close();
    }
  });

  it("Finding 1 control B: extra speech frame before model audio without silence stays blocked (0/0)", async () => {
    const c = createProbeCall("r4-f1-ctrl-extra-speech", {
      deferSetupComplete: true,
    });
    try {
      c.sendSpeech(12);
      c.completeSetup();
      await c.flushAsync();
      c.sendToolCall("ask");
      await c.flushAsync();
      c.sendSpeech(1);
      c.sendModelAudio();
      c.sendSpeech(12);
      c.sendSilence(40);
      c.sendToolCall("now");
      await c.flushAsync();
      expect(c.stats()).toMatchObject({ proposals: 0, executions: 0 });
      expect(c.responseFor("now")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      c.route.close();
    }
  });

  it("Finding 1 edge A: pre-connect [12 speech, 1 silence] leaves route.inSpeech=false so post-audio speech unlocks once (1/1)", async () => {
    const c = createProbeCall("r4-f1-edge-ends-silence", {
      deferSetupComplete: true,
    });
    try {
      c.sendSpeech(12);
      c.sendSilence(1);
      c.completeSetup();
      await c.flushAsync();
      expect((c.route as unknown as { inSpeech: boolean }).inSpeech).toBe(
        false,
      );
      c.sendToolCall("ask");
      await c.flushAsync();
      c.sendModelAudio();
      expect(c.stats()).toMatchObject({ tx: 1, drop: 0 });
      c.sendSpeech(12);
      c.sendSilence(40);
      c.sendToolCall("now");
      await c.flushAsync();
      expect(c.stats()).toMatchObject({
        tx: 1,
        drop: 0,
        proposals: 1,
        executions: 1,
      });
      expect(c.responseFor("now")).toMatchObject({ outcome: "ok" });
    } finally {
      c.route.close();
    }
  });

  it("Finding 1 edge B: pre-connect [1 silence, 12 speech] leaves route.inSpeech=true so post-audio continuation stays blocked (0/0)", async () => {
    const c = createProbeCall("r4-f1-edge-ends-speech", {
      deferSetupComplete: true,
    });
    try {
      c.sendSilence(1);
      c.sendSpeech(12);
      c.completeSetup();
      await c.flushAsync();
      expect((c.route as unknown as { inSpeech: boolean }).inSpeech).toBe(true);
      c.sendToolCall("ask");
      await c.flushAsync();
      const flushesBefore = c.stats().flushes;
      c.sendModelAudio();
      expect(c.stats()).toMatchObject({ tx: 1, drop: 0 });
      c.sendSpeech(12);
      c.sendSilence(40);
      c.sendToolCall("now");
      await c.flushAsync();
      expect(c.stats().flushes - flushesBefore).toBe(0);
      expect(c.stats()).toMatchObject({ proposals: 0, executions: 0 });
      expect(c.responseFor("now")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      c.route.close();
    }
  });

  it("Finding 2a (vadRmsThreshold=200): ask -> 12 quiet -> modelAudio -> 12 speech stays blocked (0/0)", async () => {
    const c = createProbeCall("r4-f2a", { vadRmsThreshold: 200 });
    try {
      await c.flushAsync();
      c.sendToolCall("ask");
      await c.flushAsync();
      c.sendFrames(QUIET_SPEECH_FRAME, 12);
      const flushesBefore = c.stats().flushes;
      c.sendModelAudio();
      expect(c.stats()).toMatchObject({ tx: 1, drop: 0 });
      c.sendSpeech(12);
      c.sendSilence(40);
      c.sendToolCall("now");
      await c.flushAsync();
      expect(c.stats().flushes - flushesBefore).toBe(0);
      expect(c.stats()).toMatchObject({ proposals: 0, executions: 0 });
      expect(c.responseFor("now")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      c.route.close();
    }
  });

  it("Finding 2b (vadRmsThreshold=200): ask -> 12 speech -> modelAudio -> 1 quiet -> 12 speech stays blocked (0/0)", async () => {
    const c = createProbeCall("r4-f2b", { vadRmsThreshold: 200 });
    try {
      await c.flushAsync();
      c.sendToolCall("ask");
      await c.flushAsync();
      c.sendSpeech(12);
      const flushesBefore = c.stats().flushes;
      c.sendModelAudio();
      expect(c.stats()).toMatchObject({ tx: 1, drop: 0 });
      c.sendFrames(QUIET_SPEECH_FRAME, 1);
      c.sendSpeech(12);
      c.sendSilence(40);
      c.sendToolCall("now");
      await c.flushAsync();
      expect(c.stats().flushes - flushesBefore).toBe(0);
      expect(c.stats()).toMatchObject({ proposals: 0, executions: 0 });
      expect(c.responseFor("now")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      c.route.close();
    }
  });

  it("Finding 2c control (vadRmsThreshold=200): ask -> modelAudio -> 12 quiet unlocks once (1/1)", async () => {
    const c = createProbeCall("r4-f2c", { vadRmsThreshold: 200 });
    try {
      await c.flushAsync();
      c.sendToolCall("ask");
      await c.flushAsync();
      const flushesBefore = c.stats().flushes;
      c.sendModelAudio();
      expect(c.stats()).toMatchObject({ tx: 1, drop: 0 });
      c.sendFrames(QUIET_SPEECH_FRAME, 12);
      c.sendSilence(40);
      c.sendToolCall("now");
      await c.flushAsync();
      expect(c.stats().flushes - flushesBefore).toBeGreaterThanOrEqual(1);
      expect(c.stats()).toMatchObject({
        tx: 1,
        drop: 0,
        proposals: 1,
        executions: 1,
      });
      expect(c.responseFor("now")).toMatchObject({ outcome: "ok" });
      c.sendToolCall("now2");
      await c.flushAsync();
      expect(c.stats()).toMatchObject({ proposals: 1, executions: 1 });
      expect(c.responseFor("now2")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      c.route.close();
    }
  });

  it("Finding 2d control (default threshold 400): ask -> 12 speech -> modelAudio -> 1 quiet -> 12 speech unlocks once (1/1)", async () => {
    const c = createProbeCall("r4-f2d");
    try {
      await c.flushAsync();
      c.sendToolCall("ask");
      await c.flushAsync();
      c.sendSpeech(12);
      c.sendModelAudio();
      expect(c.stats()).toMatchObject({ tx: 1, drop: 0 });
      c.sendFrames(QUIET_SPEECH_FRAME, 1);
      expect((c.route as unknown as { inSpeech: boolean }).inSpeech).toBe(
        false,
      );
      c.sendSpeech(12);
      c.sendSilence(40);
      c.sendToolCall("now");
      await c.flushAsync();
      expect(c.stats()).toMatchObject({
        tx: 1,
        drop: 0,
        proposals: 1,
        executions: 1,
      });
      expect(c.responseFor("now")).toMatchObject({ outcome: "ok" });
    } finally {
      c.route.close();
    }
  });

  it("Finding 2e (combined pre-connect + vadRmsThreshold=200 + paired playout): 12 quiet before setupComplete stays blocked (0/0)", async () => {
    const c = createProbeCall("r4-f2e", {
      deferSetupComplete: true,
      vadRmsThreshold: 200,
    });
    c.media.startPairedPlayout("ulaw", () => true);
    try {
      c.sendFrames(QUIET_SPEECH_FRAME, 12);
      c.completeSetup();
      await c.flushAsync();
      expect((c.route as unknown as { inSpeech: boolean }).inSpeech).toBe(true);
      c.sendToolCall("ask");
      await c.flushAsync();
      const flushesBefore = c.stats().flushes;
      c.sendModelAudio();
      expect(c.stats()).toMatchObject({ tx: 1, drop: 0 });
      c.sendSpeech(12);
      c.sendSilence(40);
      c.sendToolCall("now");
      await c.flushAsync();
      expect(c.stats().flushes - flushesBefore).toBe(0);
      expect(c.stats()).toMatchObject({ proposals: 0, executions: 0 });
      expect(c.responseFor("now")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      c.route.close();
      c.media.close();
    }
  });
});

describe("Round 5 Codex regressions: N3 invalid_input scheduled prepare_booking clears ask record", () => {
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
  const BAD_PASSENGERS_ON_DEMAND_ARGS = {
    ...ON_DEMAND_ARGS,
    passenger_count: 9,
  };

  const sendRawFunctionCalls = (
    c: ReturnType<typeof createProbeCall>,
    functionCalls: Array<{
      id: string;
      name: string;
      args: Record<string, unknown>;
    }>,
    cancelledIds?: string[],
  ) =>
    c.primary.message({
      ...(cancelledIds ? { toolCallCancellation: { ids: cancelledIds } } : {}),
      toolCall: { functionCalls },
    });

  const advanceToReady = async (c: ReturnType<typeof createProbeCall>) => {
    await c.flushAsync();
    expect(c.primary.isTranscriptionRequested()).toBe(false);
    c.sendToolCall("ask");
    await c.flushAsync();
    expect(c.responseFor("ask")).toMatchObject({
      outcome: "needs_input",
      data: { reason: "timing_mode_mismatch" },
    });
    c.sendModelAudio();
    expect(c.stats()).toMatchObject({ tx: 1, drop: 0 });
    c.sendSpeech(12);
    c.sendSilence(40);
  };

  it("missing timing.time_zone after ready returns invalid_input and clears ready so now is blocked (0/0)", async () => {
    const c = createProbeCall("r5-n3-missing-tz");
    try {
      await advanceToReady(c);
      sendRawFunctionCalls(c, [
        {
          id: "sched",
          name: "prepare_booking",
          args: MISSING_TZ_SCHEDULED_ARGS,
        },
      ]);
      await c.flushAsync();
      expect(c.responseFor("sched")).toMatchObject({
        tool: "prepare_booking",
        outcome: "invalid_input",
        error_code: "INVALID_TOOL_ARGUMENTS",
      });
      c.sendToolCall("now");
      await c.flushAsync();
      expect(c.stats()).toMatchObject({ proposals: 0, executions: 0 });
      expect(c.responseFor("now")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      c.route.close();
    }
  });

  it("pickup_at missing timezone offset after ready returns invalid_input and clears ready (0/0)", async () => {
    const c = createProbeCall("r5-n3-missing-offset");
    try {
      await advanceToReady(c);
      sendRawFunctionCalls(c, [
        {
          id: "sched",
          name: "prepare_booking",
          args: MISSING_OFFSET_SCHEDULED_ARGS,
        },
      ]);
      await c.flushAsync();
      expect(c.responseFor("sched")).toMatchObject({
        tool: "prepare_booking",
        outcome: "invalid_input",
        error_code: "INVALID_TOOL_ARGUMENTS",
      });
      c.sendToolCall("now");
      await c.flushAsync();
      expect(c.stats()).toMatchObject({ proposals: 0, executions: 0 });
      expect(c.responseFor("now")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      c.route.close();
    }
  });

  it("full scheduled timing with passenger_count=9 after ready returns invalid_input and clears ready (0/0)", async () => {
    const c = createProbeCall("r5-n3-bad-passengers");
    try {
      await advanceToReady(c);
      sendRawFunctionCalls(c, [
        {
          id: "sched",
          name: "prepare_booking",
          args: BAD_PASSENGERS_SCHEDULED_ARGS,
        },
      ]);
      await c.flushAsync();
      expect(c.responseFor("sched")).toMatchObject({
        tool: "prepare_booking",
        outcome: "invalid_input",
        error_code: "INVALID_TOOL_ARGUMENTS",
      });
      c.sendToolCall("now");
      await c.flushAsync();
      expect(c.stats()).toMatchObject({ proposals: 0, executions: 0 });
      expect(c.responseFor("now")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      c.route.close();
    }
  });

  it("same functionCalls batch [invalid scheduled, now] after ready clears ready before now (0/0)", async () => {
    const c = createProbeCall("r5-n3-same-batch");
    try {
      await advanceToReady(c);
      sendRawFunctionCalls(c, [
        {
          id: "sched",
          name: "prepare_booking",
          args: MISSING_TZ_SCHEDULED_ARGS,
        },
        { id: "now", name: "prepare_booking", args: ON_DEMAND_ARGS },
      ]);
      await c.flushAsync();
      expect(c.responseFor("sched")).toMatchObject({
        tool: "prepare_booking",
        outcome: "invalid_input",
        error_code: "INVALID_TOOL_ARGUMENTS",
      });
      expect(c.stats()).toMatchObject({ proposals: 0, executions: 0 });
      expect(c.responseFor("now")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      c.route.close();
    }
  });

  it("missing time_zone scheduled during awaiting_audio (before audio plays and while queued behind XOFF) clears ask record (0/0)", async () => {
    // Before model audio plays.
    const beforeAudio = createProbeCall("r5-n3-awaiting-audio");
    try {
      await beforeAudio.flushAsync();
      beforeAudio.sendToolCall("ask");
      await beforeAudio.flushAsync();
      sendRawFunctionCalls(beforeAudio, [
        {
          id: "sched",
          name: "prepare_booking",
          args: MISSING_TZ_SCHEDULED_ARGS,
        },
      ]);
      await beforeAudio.flushAsync();
      expect(beforeAudio.responseFor("sched")).toMatchObject({
        outcome: "invalid_input",
        error_code: "INVALID_TOOL_ARGUMENTS",
      });
      beforeAudio.sendModelAudio();
      beforeAudio.sendSpeech(12);
      beforeAudio.sendSilence(40);
      beforeAudio.sendToolCall("now");
      await beforeAudio.flushAsync();
      expect(beforeAudio.stats()).toMatchObject({
        proposals: 0,
        executions: 0,
      });
      expect(beforeAudio.responseFor("now")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      beforeAudio.route.close();
    }

    // While ask's model audio is queued behind MEDIA_XOFF.
    const behindXoff = createProbeCall("r5-n3-awaiting-audio-xoff");
    try {
      await behindXoff.flushAsync();
      behindXoff.sendToolCall("ask");
      await behindXoff.flushAsync();
      behindXoff.carrier.receive("MEDIA_XOFF");
      behindXoff.sendModelAudio();
      expect(behindXoff.stats()).toMatchObject({ tx: 0, drop: 0 });
      sendRawFunctionCalls(behindXoff, [
        {
          id: "sched",
          name: "prepare_booking",
          args: MISSING_TZ_SCHEDULED_ARGS,
        },
      ]);
      await behindXoff.flushAsync();
      expect(behindXoff.responseFor("sched")).toMatchObject({
        outcome: "invalid_input",
        error_code: "INVALID_TOOL_ARGUMENTS",
      });
      behindXoff.carrier.receive("MEDIA_XON");
      expect(behindXoff.stats()).toMatchObject({ tx: 1, drop: 0 });
      behindXoff.sendSpeech(12);
      behindXoff.sendSilence(40);
      behindXoff.sendToolCall("now");
      await behindXoff.flushAsync();
      expect(behindXoff.stats()).toMatchObject({ proposals: 0, executions: 0 });
      expect(behindXoff.responseFor("now")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      behindXoff.route.close();
    }
  });

  it("missing time_zone scheduled during awaiting_caller clears ask record so subsequent speech cannot unlock now (0/0)", async () => {
    const c = createProbeCall("r5-n3-awaiting-caller");
    try {
      await c.flushAsync();
      c.sendToolCall("ask");
      await c.flushAsync();
      c.sendModelAudio();
      expect(c.stats()).toMatchObject({ tx: 1, drop: 0 });
      sendRawFunctionCalls(c, [
        {
          id: "sched",
          name: "prepare_booking",
          args: MISSING_TZ_SCHEDULED_ARGS,
        },
      ]);
      await c.flushAsync();
      expect(c.responseFor("sched")).toMatchObject({
        outcome: "invalid_input",
        error_code: "INVALID_TOOL_ARGUMENTS",
      });
      c.sendSpeech(12);
      c.sendSilence(40);
      c.sendToolCall("now");
      await c.flushAsync();
      expect(c.stats()).toMatchObject({ proposals: 0, executions: 0 });
      expect(c.responseFor("now")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      c.route.close();
    }
  });

  it("controls: valid scheduled, no scheduled, cancelled invalid sched, replayed invalid sched ID, invalid on_demand, and N4 escalation count", async () => {
    // Valid full SCHEDULED_ARGS -> ok (1/1), subsequent now blocked.
    const validSched = createProbeCall("r5-n3-ctrl-valid-sched");
    try {
      await advanceToReady(validSched);
      validSched.sendToolCall("sched", SCHEDULED_ARGS);
      await validSched.flushAsync();
      expect(validSched.responseFor("sched")).toMatchObject({ outcome: "ok" });
      validSched.sendToolCall("now");
      await validSched.flushAsync();
      expect(validSched.stats()).toMatchObject({ proposals: 1, executions: 1 });
      expect(validSched.responseFor("now")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      validSched.route.close();
    }

    // No sched -> now ok (1/1).
    const noSched = createProbeCall("r5-n3-ctrl-no-sched");
    try {
      await advanceToReady(noSched);
      noSched.sendToolCall("now");
      await noSched.flushAsync();
      expect(noSched.stats()).toMatchObject({ proposals: 1, executions: 1 });
      expect(noSched.responseFor("now")).toMatchObject({ outcome: "ok" });
    } finally {
      noSched.route.close();
    }

    // Cancelled invalid sched -> no toolResponse for sched, ready preserved -> now ok (1/1).
    const cancelled = createProbeCall("r5-n3-ctrl-cancelled");
    try {
      await advanceToReady(cancelled);
      sendRawFunctionCalls(
        cancelled,
        [
          {
            id: "sched",
            name: "prepare_booking",
            args: MISSING_TZ_SCHEDULED_ARGS,
          },
        ],
        ["sched"],
      );
      await cancelled.flushAsync();
      expect(cancelled.responseFor("sched")).toBeUndefined();
      cancelled.sendToolCall("now");
      await cancelled.flushAsync();
      expect(cancelled.stats()).toMatchObject({ proposals: 1, executions: 1 });
      expect(cancelled.responseFor("now")).toMatchObject({ outcome: "ok" });
    } finally {
      cancelled.route.close();
    }

    // Replayed duplicate invalid sched ID -> ignored, ready preserved -> now ok (1/1).
    const replayed = createProbeCall("r5-n3-ctrl-replayed");
    try {
      await replayed.flushAsync();
      sendRawFunctionCalls(replayed, [
        {
          id: "sched",
          name: "prepare_booking",
          args: MISSING_TZ_SCHEDULED_ARGS,
        },
      ]);
      await replayed.flushAsync();
      expect(replayed.responseFor("sched")).toMatchObject({
        outcome: "invalid_input",
      });
      await advanceToReady(replayed);
      sendRawFunctionCalls(replayed, [
        {
          id: "sched",
          name: "prepare_booking",
          args: MISSING_TZ_SCHEDULED_ARGS,
        },
      ]);
      await replayed.flushAsync();
      replayed.sendToolCall("now");
      await replayed.flushAsync();
      expect(replayed.stats()).toMatchObject({ proposals: 1, executions: 1 });
      expect(replayed.responseFor("now")).toMatchObject({ outcome: "ok" });
    } finally {
      replayed.route.close();
    }

    // Invalid on_demand (passenger_count=9) -> invalid_input, ready preserved -> now ok (1/1).
    const badOnDemand = createProbeCall("r5-n3-ctrl-bad-od");
    try {
      await advanceToReady(badOnDemand);
      sendRawFunctionCalls(badOnDemand, [
        {
          id: "bad_od",
          name: "prepare_booking",
          args: BAD_PASSENGERS_ON_DEMAND_ARGS,
        },
      ]);
      await badOnDemand.flushAsync();
      expect(badOnDemand.responseFor("bad_od")).toMatchObject({
        outcome: "invalid_input",
        error_code: "INVALID_TOOL_ARGUMENTS",
      });
      badOnDemand.sendToolCall("now");
      await badOnDemand.flushAsync();
      expect(badOnDemand.stats()).toMatchObject({
        proposals: 1,
        executions: 1,
      });
      expect(badOnDemand.responseFor("now")).toMatchObject({ outcome: "ok" });
    } finally {
      badOnDemand.route.close();
    }

    // N4 escalation count preserved across invalid_input scheduled clears.
    const escalation = createProbeCall("r5-n3-ctrl-n4");
    try {
      await escalation.flushAsync();
      escalation.sendToolCall("ask1");
      await escalation.flushAsync();
      expect(escalation.responseFor("ask1")).toMatchObject({
        outcome: "needs_input",
        data: { clarification_count: 1, escalation_recommended: false },
      });
      escalation.sendModelAudio();
      sendRawFunctionCalls(escalation, [
        {
          id: "sched1",
          name: "prepare_booking",
          args: MISSING_TZ_SCHEDULED_ARGS,
        },
      ]);
      escalation.sendToolCall("ask2");
      await escalation.flushAsync();
      expect(escalation.responseFor("ask2")).toMatchObject({
        outcome: "needs_input",
        data: { clarification_count: 2, escalation_recommended: false },
      });
      escalation.sendModelAudio();
      escalation.sendSpeech(12);
      escalation.sendSilence(40);
      sendRawFunctionCalls(escalation, [
        {
          id: "sched2",
          name: "prepare_booking",
          args: MISSING_TZ_SCHEDULED_ARGS,
        },
      ]);
      escalation.sendToolCall("ask3");
      await escalation.flushAsync();
      expect(escalation.responseFor("ask3")).toMatchObject({
        outcome: "needs_input",
        data: { clarification_count: 3, escalation_recommended: true },
      });
      expect(escalation.stats()).toMatchObject({ proposals: 0, executions: 0 });
    } finally {
      escalation.route.close();
    }
  });
});

describe("Round 5 Codex regressions: N2 route onset after >200 pre-connect queue eviction", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const routeState = (c: ReturnType<typeof createProbeCall>) =>
    c.route as unknown as {
      inSpeech: boolean;
      callerUtteranceSeq: number;
      fence: VoiceMediaOutputFence;
    };

  const sendPaced = async (
    c: ReturnType<typeof createProbeCall>,
    sequence: Array<{ frame: Uint8Array; count: number }>,
  ) => {
    for (const { frame, count } of sequence) {
      for (let i = 0; i < count; i += 1) {
        c.route.handleInboundAudio(frame);
        await vi.advanceTimersByTimeAsync(20);
      }
    }
  };

  const runEvictionUnlockProbe = async (
    id: string,
    opts: { paired?: boolean; paced?: boolean; firstSilence?: boolean },
  ) => {
    const c = createProbeCall(id, { deferSetupComplete: true });
    if (opts.paired) c.media.startPairedPlayout("ulaw", () => true);
    try {
      const seq = [
        {
          frame: opts.firstSilence ? SILENCE_FRAME : SPEECH_FRAME,
          count: 1,
        },
        { frame: SILENCE_FRAME, count: 187 },
        { frame: SPEECH_FRAME, count: 12 },
        { frame: QUIET_SPEECH_FRAME, count: 1 },
      ];
      if (opts.paced) {
        await sendPaced(c, seq);
      } else {
        for (const step of seq) c.sendFrames(step.frame, step.count);
      }
      c.completeSetup();
      await c.flushAsync();
      expect(routeState(c).inSpeech).toBe(false);
      const seqAfterSetup = routeState(c).callerUtteranceSeq;
      expect(seqAfterSetup).toBe(opts.firstSilence ? 1 : 2);
      c.sendToolCall("ask");
      await c.flushAsync();
      expect(c.responseFor("ask")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
      c.sendModelAudio();
      expect(c.stats()).toMatchObject({ tx: 1, drop: 0 });
      const flushesBefore = c.stats().flushes;
      c.sendSpeech(12);
      c.sendSilence(40);
      expect(c.stats().flushes - flushesBefore).toBe(1);
      expect(routeState(c).callerUtteranceSeq).toBe(seqAfterSetup + 1);
      c.sendToolCall("now");
      await c.flushAsync();
      expect(c.stats()).toMatchObject({
        tx: 1,
        drop: 0,
        proposals: 1,
        executions: 1,
      });
      expect(c.responseFor("now")).toMatchObject({ outcome: "ok" });
      c.sendToolCall("now2");
      await c.flushAsync();
      expect(c.stats()).toMatchObject({ proposals: 1, executions: 1 });
      expect(c.responseFor("now2")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      c.route.close();
      if (opts.paired) c.media.close();
    }
  };

  const runThreshold200ContinuationProbe = async (
    id: string,
    opts: { paired?: boolean; paced?: boolean },
  ) => {
    const c = createProbeCall(id, {
      deferSetupComplete: true,
      vadRmsThreshold: 200,
    });
    if (opts.paired) c.media.startPairedPlayout("ulaw", () => true);
    try {
      const seq = [
        { frame: SILENCE_FRAME, count: 188 },
        { frame: SPEECH_FRAME, count: 12 },
        { frame: QUIET_SPEECH_FRAME, count: 1 },
      ];
      if (opts.paced) {
        await sendPaced(c, seq);
      } else {
        for (const step of seq) c.sendFrames(step.frame, step.count);
      }
      c.completeSetup();
      await c.flushAsync();
      expect(routeState(c).inSpeech).toBe(true);
      c.sendToolCall("ask");
      await c.flushAsync();
      c.sendModelAudio();
      expect(c.stats()).toMatchObject({ tx: 1, drop: 0 });
      const flushesBefore = c.stats().flushes;
      c.sendSpeech(12);
      c.sendSilence(40);
      expect(c.stats().flushes - flushesBefore).toBe(0);
      c.sendToolCall("now");
      await c.flushAsync();
      expect(c.stats()).toMatchObject({ proposals: 0, executions: 0 });
      expect(c.responseFor("now")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      c.route.close();
      if (opts.paired) c.media.close();
    }
  };

  it("exact Codex repro (normal mode, threshold 400, 201 pre-connect frames): new onset unlocks once (1/1)", async () => {
    await runEvictionUnlockProbe("r5-n2-evict-normal", {});
  });

  it("exact Codex repro (paired playout mode, threshold 400, 201 pre-connect frames): new onset unlocks once (1/1)", async () => {
    await runEvictionUnlockProbe("r5-n2-evict-paired", { paired: true });
  });

  it("control (threshold 400, first frame silence): new onset unlocks once (1/1)", async () => {
    await runEvictionUnlockProbe("r5-n2-ctrl-400-silence", {
      firstSilence: true,
    });
  });

  it("continuation control (threshold 200, identical 200-frame replay sequence): stays blocked (0/0) in normal and paired modes", async () => {
    await runThreshold200ContinuationProbe("r5-n2-ctrl-200-normal", {});
    await runThreshold200ContinuationProbe("r5-n2-ctrl-200-paired", {
      paired: true,
    });
  });

  it("additional >200-frame boundaries, mid-response truncate branch, and continuing-speech localClear", async () => {
    // 1. 5 speech + 184 silence + 12 speech (default 400) -> inSpeech=true -> blocked (0/0).
    const endsSpeech = createProbeCall("r5-n2-bound-ends-speech", {
      deferSetupComplete: true,
    });
    try {
      endsSpeech.sendSpeech(5);
      endsSpeech.sendSilence(184);
      endsSpeech.sendSpeech(12);
      endsSpeech.completeSetup();
      await endsSpeech.flushAsync();
      expect(routeState(endsSpeech).inSpeech).toBe(true);
      endsSpeech.sendToolCall("ask");
      await endsSpeech.flushAsync();
      endsSpeech.sendModelAudio();
      const flushesBefore = endsSpeech.stats().flushes;
      endsSpeech.sendSpeech(12);
      endsSpeech.sendSilence(40);
      expect(endsSpeech.stats().flushes - flushesBefore).toBe(0);
      endsSpeech.sendToolCall("now");
      await endsSpeech.flushAsync();
      expect(endsSpeech.stats()).toMatchObject({ proposals: 0, executions: 0 });
      expect(endsSpeech.responseFor("now")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      endsSpeech.route.close();
    }

    // 2. 5 speech + 183 silence + 12 speech + 1 quiet (default 400) -> inSpeech=false -> unlocks once (1/1).
    const endsQuiet400 = createProbeCall("r5-n2-bound-ends-quiet-400", {
      deferSetupComplete: true,
    });
    try {
      endsQuiet400.sendSpeech(5);
      endsQuiet400.sendSilence(183);
      endsQuiet400.sendSpeech(12);
      endsQuiet400.sendFrames(QUIET_SPEECH_FRAME, 1);
      endsQuiet400.completeSetup();
      await endsQuiet400.flushAsync();
      expect(routeState(endsQuiet400).inSpeech).toBe(false);
      endsQuiet400.sendToolCall("ask");
      await endsQuiet400.flushAsync();
      endsQuiet400.sendModelAudio();
      const flushesBefore = endsQuiet400.stats().flushes;
      endsQuiet400.sendSpeech(12);
      endsQuiet400.sendSilence(40);
      expect(endsQuiet400.stats().flushes - flushesBefore).toBe(1);
      endsQuiet400.sendToolCall("now");
      await endsQuiet400.flushAsync();
      expect(endsQuiet400.stats()).toMatchObject({
        proposals: 1,
        executions: 1,
      });
      expect(endsQuiet400.responseFor("now")).toMatchObject({ outcome: "ok" });
    } finally {
      endsQuiet400.route.close();
    }

    // 3. 5 speech + 183 silence + 12 speech + 1 quiet (threshold 200) -> inSpeech=true -> blocked (0/0).
    const endsQuiet200 = createProbeCall("r5-n2-bound-ends-quiet-200", {
      deferSetupComplete: true,
      vadRmsThreshold: 200,
    });
    try {
      endsQuiet200.sendSpeech(5);
      endsQuiet200.sendSilence(183);
      endsQuiet200.sendSpeech(12);
      endsQuiet200.sendFrames(QUIET_SPEECH_FRAME, 1);
      endsQuiet200.completeSetup();
      await endsQuiet200.flushAsync();
      expect(routeState(endsQuiet200).inSpeech).toBe(true);
      endsQuiet200.sendToolCall("ask");
      await endsQuiet200.flushAsync();
      endsQuiet200.sendModelAudio();
      const flushesBefore = endsQuiet200.stats().flushes;
      endsQuiet200.sendSpeech(12);
      endsQuiet200.sendSilence(40);
      expect(endsQuiet200.stats().flushes - flushesBefore).toBe(0);
      endsQuiet200.sendToolCall("now");
      await endsQuiet200.flushAsync();
      expect(endsQuiet200.stats()).toMatchObject({
        proposals: 0,
        executions: 0,
      });
      expect(endsQuiet200.responseFor("now")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      endsQuiet200.route.close();
    }

    // 4. Mid-response barge-in (endTurn=false so handleBargeIn takes truncate() branch).
    const midResponse = createProbeCall("r5-n2-mid-response-truncate", {
      deferSetupComplete: true,
    });
    try {
      midResponse.sendSpeech(1);
      midResponse.sendSilence(187);
      midResponse.sendSpeech(12);
      midResponse.sendFrames(QUIET_SPEECH_FRAME, 1);
      midResponse.completeSetup();
      await midResponse.flushAsync();
      midResponse.sendToolCall("ask");
      await midResponse.flushAsync();
      const truncateSpy = vi.spyOn(midResponse.session, "truncate");
      midResponse.sendModelAudio(MODEL_20MS_NON_SILENT_PCM, false);
      expect(midResponse.stats()).toMatchObject({ tx: 1, drop: 0 });
      midResponse.sendSpeech(12);
      midResponse.sendSilence(40);
      expect(truncateSpy).toHaveBeenCalledTimes(1);
      await midResponse.flushAsync();
      midResponse.primary.message({ serverContent: { turnComplete: true } });
      midResponse.sendToolCall("now");
      await midResponse.flushAsync();
      expect(midResponse.stats()).toMatchObject({
        proposals: 1,
        executions: 1,
      });
      expect(midResponse.responseFor("now")).toMatchObject({ outcome: "ok" });
    } finally {
      midResponse.route.close();
    }

    // 5. Continuing speech followed synchronously by fence.localClear() stays blocked (0/0).
    const contClear = createProbeCall("r5-n2-continuing-localclear", {
      deferSetupComplete: true,
    });
    try {
      contClear.sendSpeech(12);
      contClear.completeSetup();
      await contClear.flushAsync();
      expect(routeState(contClear).inSpeech).toBe(true);
      contClear.sendToolCall("ask");
      await contClear.flushAsync();
      contClear.sendModelAudio();
      contClear.sendSpeech(1);
      routeState(contClear).fence.localClear();
      contClear.sendSilence(40);
      contClear.sendToolCall("now");
      await contClear.flushAsync();
      expect(contClear.stats()).toMatchObject({ proposals: 0, executions: 0 });
      expect(contClear.responseFor("now")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
    } finally {
      contClear.route.close();
    }
  });

  it("real 20ms-per-frame pacing (~4s, 201 pre-connect frames): default 400 unlocks once, threshold 200 stays blocked", async () => {
    await runEvictionUnlockProbe("r5-n2-paced-400-normal", { paced: true });
    await runEvictionUnlockProbe("r5-n2-paced-400-paired", {
      paired: true,
      paced: true,
    });
    await runThreshold200ContinuationProbe("r5-n2-paced-200-normal", {
      paced: true,
    });
    await runThreshold200ContinuationProbe("r5-n2-paced-200-paired", {
      paired: true,
      paced: true,
    });
  });
});

describe("Round 6 Codex regressions: N3 route-level in-flight reject/correct (main & isolated child)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function createConfirmationProbeCall(
    sessionId: string,
    options?: { respondDelayMs?: number },
  ) {
    const respondDelayMs = options?.respondDelayMs ?? 80;
    const carrier = new CarrierWire();
    const media = new ExternalMediaSocket(
      `conn-${sessionId}`,
      carrier as never,
      {
        handleExternalMediaTextFrame: (_connectionId: string, text: string) => {
          if (text === "MEDIA_START") {
            return {
              kind: "media_start",
              sessionId,
              optimalFrameSize: FRAME_BYTES,
            };
          }
          if (text === "MEDIA_XOFF") return { kind: "xoff" };
          if (text === "MEDIA_XON") return { kind: "xon" };
          if (text.startsWith("MEDIA_BUFFERING_COMPLETED ")) {
            return {
              kind: "media_buffering_completed",
              sessionId,
              markerId: text.split(" ")[1],
            };
          }
          return { kind: "rejected", reason: "unexpected_frame" };
        },
      } as never,
    );
    carrier.receive("MEDIA_START");

    let tx = 0;
    let drop = 0;
    const pbx = {
      sendAudio: (
        _session: string,
        chunk: Uint8Array,
        sent?: () => void,
        dropped?: () => void,
        fence?: Parameters<typeof media.sendAudio>[3],
      ) =>
        media.sendAudio(
          chunk,
          () => {
            tx += 1;
            sent?.();
          },
          () => {
            drop += 1;
            dropped?.();
          },
          fence,
        ),
      flush: () => media.flush(),
      endAudioSegment: (_session: string, mode: "complete" | "discard") =>
        media.endAudioSegment(mode),
      getOutboundFrameLayout: () => media.getReframingState(),
      capturePlaybackFence: () => media.capturePlaybackFence(),
      releasePlaybackFence: (
        _session: string,
        fence: Parameters<typeof media.releasePlaybackFence>[0],
      ) => media.releasePlaybackFence(fence),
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

    const executed: Array<{
      name: string;
      args: Record<string, unknown>;
      result: VoiceToolExecutionResult;
    }> = [];
    let prepareSeq = 0;
    let confirmSeq = 0;
    const markReadback = vi.fn(
      async (
        _sessionId: string,
        _token: string,
        confirmationId: string,
        input: { playbackSequence: number; playbackGeneration: number },
      ) => ({
        armed: true,
        confirmationId,
        playbackSequence: input.playbackSequence,
        playbackGeneration: input.playbackGeneration,
      }),
    );
    const client = {
      getSession: async () => ({
        session: {
          voiceSessionId: sessionId,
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
        const corr = `exec_${executed.length + 1}`;
        let result: VoiceToolExecutionResult;
        if (name === "prepare_booking") {
          const proposalRef = ++prepareSeq === 1 ? "prop_one" : "prop_two";
          result = {
            tool: "prepare_booking",
            outcome: "ok",
            data: {
              proposal_ref: proposalRef,
              effect: "create_booking",
            },
            correlation_ref: corr,
          };
        } else if (name === "present_confirmation") {
          const confirmationId =
            ++confirmSeq === 1 ? "conf_first" : `conf_${confirmSeq}`;
          result = {
            tool: "present_confirmation",
            outcome: "ok",
            data: {
              confirmation_id: confirmationId,
              proposal_ref: String(args.proposal_ref ?? "prop_one"),
              authoritative_readback: "請確認預約行程",
            },
            correlation_ref: corr,
          };
        } else if (name === "respond_to_confirmation") {
          if (respondDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, respondDelayMs));
          }
          const decision = args.decision;
          const decisionStatus =
            decision === "correct"
              ? "corrected"
              : decision === "reject"
                ? "rejected"
                : decision === "confirm"
                  ? "accepted"
                  : "unclear";
          result = {
            tool: "respond_to_confirmation",
            outcome: "ok",
            data: {
              decision_status: decisionStatus,
              proposal_ref: String(args.proposal_ref ?? "prop_one"),
              confirmation_id: "conf_first",
            },
            correlation_ref: corr,
          };
        } else {
          result = {
            tool: name,
            outcome: "ok",
            data: {},
            correlation_ref: corr,
          } as VoiceToolExecutionResult;
        }
        executed.push({ name, args, result });
        return result;
      },
      markConfirmationReadbackCompleted: markReadback,
    } as unknown as VoiceApiClient;

    const execute = createNativeToolCallExecutor(client);
    const readbackWav = makeValidAsteriskWav(320);
    const playConfirmationReadback = createNativeConfirmationReadbackPlayer({
      voiceApiClient: client,
      playAudio: createPbxConfirmationReadbackAudioPlayer(
        pbx,
        async () => readbackWav,
      ),
    });

    const wires: RealisticGeminiWire[] = [];
    const events: NativeVoiceDuplexEvent[] = [];
    let session!: GeminiLiveDuplexSession;
    const route = new NativeVoiceCallRoute({
      sessionId,
      scopeId: "scope",
      principalId: "native_voice_provider",
      pbx,
      outputSampleRateHz: 8_000,
      createDuplexSession: () => {
        session = new GeminiLiveDuplexSession(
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
          },
        );
        session.onEvent((event) => events.push(event));
        return session;
      },
      executeToolCall: (proposal, callId, signal, meta) =>
        execute(sessionId, proposal, callId, signal, meta),
      playConfirmationReadback: (result, signal, meta) =>
        playConfirmationReadback(sessionId, result, signal, meta),
    });

    const primary = wires[0]!;
    primary.open(`gem-${sessionId}`);

    const sendCall = (
      id: string,
      name: string,
      args: Record<string, unknown>,
    ) =>
      primary.message({
        toolCall: { functionCalls: [{ id, name, args }] },
      });
    const sendBatch = (
      calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
    ) => primary.message({ toolCall: { functionCalls: calls } });
    const sendModelAudio = (data = MODEL_20MS_NON_SILENT_PCM) =>
      primary.message({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data } }],
          },
          turnComplete: true,
        },
      });
    const sendSpeech = (count = 12) => {
      for (let i = 0; i < count; i += 1) route.handleInboundAudio(SPEECH_FRAME);
    };
    const sendSilence = (count = 40) => {
      for (let i = 0; i < count; i += 1) {
        route.handleInboundAudio(SILENCE_FRAME);
      }
    };
    const flushAsync = async (ms = 20) => {
      await vi.advanceTimersByTimeAsync(ms);
    };
    const responseFor = (id: string) =>
      toolResponses(primary).find((r) => r.id === id)?.response;
    const onDemandExecutions = () =>
      executed.filter(
        (e) =>
          e.name === "prepare_booking" &&
          (e.args.timing as { mode?: string } | undefined)?.mode ===
            "on_demand",
      );
    const onDemandProposals = () =>
      events.filter(
        (e) =>
          e.kind === "tool_proposal" &&
          e.proposal.name === "prepare_booking" &&
          e.proposal.args.timing.mode === "on_demand",
      );
    const doAskCycle = async (askId: string) => {
      sendCall(askId, "prepare_booking", ON_DEMAND_ARGS);
      await flushAsync();
      expect(responseFor(askId)).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
      primary.message({ serverContent: { turnComplete: true } });
      sendModelAudio();
      sendSpeech(12);
      sendSilence(40);
      await flushAsync();
    };
    const hasActivityEnd = (wire: RealisticGeminiWire) =>
      wire.sent.some(
        (frame) =>
          (frame.realtimeInput as { activityEnd?: unknown } | undefined)
            ?.activityEnd !== undefined,
      );

    return {
      carrier,
      media,
      route,
      session,
      primary,
      wires,
      executed,
      events,
      markReadback,
      stats: () => ({ tx, drop }),
      sendCall,
      sendBatch,
      sendModelAudio,
      sendSpeech,
      sendSilence,
      flushAsync,
      responseFor,
      onDemandExecutions,
      onDemandProposals,
      doAskCycle,
      hasActivityEnd,
    };
  }

  const startConfirmedScheduledCall = async (
    sessionId: string,
    opts: { askBeforePresent: boolean; respondDelayMs: number },
  ) => {
    const c = createConfirmationProbeCall(sessionId, {
      respondDelayMs: opts.respondDelayMs,
    });
    await c.flushAsync();
    c.sendCall("sched", "prepare_booking", SCHEDULED_ARGS);
    await c.flushAsync();
    expect(c.responseFor("sched")).toMatchObject({
      outcome: "ok",
      data: { proposal_ref: "prop_one" },
    });
    if (opts.askBeforePresent) {
      await c.doAskCycle("ask");
    }
    c.sendCall("present", "present_confirmation", { proposal_ref: "prop_one" });
    await c.flushAsync(1_200);
    expect(c.markReadback).toHaveBeenCalledTimes(1);
    expect(c.responseFor("present")).toMatchObject({
      outcome: "ok",
      data: { confirmation_id: "conf_first" },
    });
    c.primary.message({ serverContent: { turnComplete: true } });
    if (!opts.askBeforePresent) {
      await c.doAskCycle("ask");
    } else {
      c.sendSpeech(12);
      c.sendSilence(40);
      await c.flushAsync();
    }
    return c;
  };

  it.each([
    {
      askBeforePresent: false,
      respondDelayMs: 80,
      source: "main_batch",
      decision: "reject",
      status: "rejected",
    },
    {
      askBeforePresent: false,
      respondDelayMs: 80,
      source: "main_batch",
      decision: "correct",
      status: "corrected",
    },
    {
      askBeforePresent: false,
      respondDelayMs: 80,
      source: "main_staggered",
      decision: "reject",
      status: "rejected",
    },
    {
      askBeforePresent: false,
      respondDelayMs: 80,
      source: "main_staggered",
      decision: "correct",
      status: "corrected",
    },
    {
      askBeforePresent: false,
      respondDelayMs: 80,
      source: "child",
      decision: "reject",
      status: "rejected",
    },
    {
      askBeforePresent: false,
      respondDelayMs: 80,
      source: "child",
      decision: "correct",
      status: "corrected",
    },
    {
      askBeforePresent: true,
      respondDelayMs: 180,
      source: "main_batch",
      decision: "reject",
      status: "rejected",
    },
    {
      askBeforePresent: true,
      respondDelayMs: 180,
      source: "main_batch",
      decision: "correct",
      status: "corrected",
    },
    {
      askBeforePresent: true,
      respondDelayMs: 180,
      source: "main_staggered",
      decision: "reject",
      status: "rejected",
    },
    {
      askBeforePresent: true,
      respondDelayMs: 180,
      source: "main_staggered",
      decision: "correct",
      status: "corrected",
    },
    {
      askBeforePresent: true,
      respondDelayMs: 180,
      source: "child",
      decision: "reject",
      status: "rejected",
    },
    {
      askBeforePresent: true,
      respondDelayMs: 180,
      source: "child",
      decision: "correct",
      status: "corrected",
    },
  ] as const)(
    "blocks queued on_demand during in-flight $source $decision (askBeforePresent=$askBeforePresent, delay=$respondDelayMs ms)",
    async ({ askBeforePresent, respondDelayMs, source, decision, status }) => {
      const c = await startConfirmedScheduledCall(
        `r6-${source}-${decision}-${askBeforePresent ? "pre" : "post"}`,
        { askBeforePresent, respondDelayMs },
      );
      try {
        if (source === "main_batch") {
          c.sendBatch([
            {
              id: "respond",
              name: "respond_to_confirmation",
              args: { proposal_ref: "prop_one", decision },
            },
            { id: "now", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ]);
        } else if (source === "main_staggered") {
          c.sendCall("respond", "respond_to_confirmation", {
            proposal_ref: "prop_one",
            decision,
          });
          await c.flushAsync(20);
          c.sendCall("now", "prepare_booking", ON_DEMAND_ARGS);
        } else {
          const child = c.wires.at(-1)!;
          expect(child).not.toBe(c.primary);
          child.open("gem-iso-child");
          await c.flushAsync(20);
          expect(c.hasActivityEnd(child)).toBe(true);
          child.message({
            toolCall: {
              functionCalls: [
                {
                  id: "child_resp",
                  name: "respond_to_confirmation",
                  args: { proposal_ref: "prop_one", decision },
                },
              ],
            },
          });
          child.message({ serverContent: { turnComplete: true } });
          await c.flushAsync(20);
          c.sendCall("now", "prepare_booking", ON_DEMAND_ARGS);
        }

        await c.flushAsync(respondDelayMs + 200);

        const respondExec = c.executed.find(
          (e) => e.name === "respond_to_confirmation",
        );
        expect(respondExec?.result).toMatchObject({
          outcome: "ok",
          data: { decision_status: status, proposal_ref: "prop_one" },
        });
        expect(c.responseFor("now")).toMatchObject({
          outcome: "needs_input",
          data: { reason: "timing_mode_mismatch" },
        });
        expect(c.onDemandProposals()).toHaveLength(0);
        expect(c.onDemandExecutions()).toHaveLength(0);
      } finally {
        c.route.close();
      }
    },
  );

  it("controls: waiting for respond result blocks now, and fresh ask unlocks now2", async () => {
    // 1. Wait for main reject result -> now blocked -> re-ask -> now2 ok (1/1)
    const waitMain = await startConfirmedScheduledCall("r6-ctrl-wait-main", {
      askBeforePresent: false,
      respondDelayMs: 80,
    });
    try {
      waitMain.sendCall("respond", "respond_to_confirmation", {
        proposal_ref: "prop_one",
        decision: "reject",
      });
      await waitMain.flushAsync(200);
      expect(waitMain.responseFor("respond")).toMatchObject({
        outcome: "ok",
        data: { decision_status: "rejected" },
      });
      waitMain.sendCall("now1", "prepare_booking", ON_DEMAND_ARGS);
      await waitMain.flushAsync();
      expect(waitMain.responseFor("now1")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
      expect(waitMain.onDemandExecutions()).toHaveLength(0);
      await waitMain.doAskCycle("ask2");
      waitMain.sendCall("now2", "prepare_booking", ON_DEMAND_ARGS);
      await waitMain.flushAsync();
      expect(waitMain.responseFor("now2")).toMatchObject({ outcome: "ok" });
      expect(waitMain.onDemandProposals()).toHaveLength(1);
      expect(waitMain.onDemandExecutions()).toHaveLength(1);
    } finally {
      waitMain.route.close();
    }

    // 2. Wait for isolated child reject result -> now blocked -> re-ask -> now2 ok (1/1)
    const waitChild = await startConfirmedScheduledCall("r6-ctrl-wait-child", {
      askBeforePresent: true,
      respondDelayMs: 180,
    });
    try {
      const child = waitChild.wires.at(-1)!;
      expect(child).not.toBe(waitChild.primary);
      child.open("gem-iso-ctrl");
      await waitChild.flushAsync(20);
      expect(waitChild.hasActivityEnd(child)).toBe(true);
      child.message({
        toolCall: {
          functionCalls: [
            {
              id: "child_resp",
              name: "respond_to_confirmation",
              args: { proposal_ref: "prop_one", decision: "reject" },
            },
          ],
        },
      });
      child.message({ serverContent: { turnComplete: true } });
      await waitChild.flushAsync(350);
      expect(
        waitChild.executed.find((e) => e.name === "respond_to_confirmation")
          ?.result,
      ).toMatchObject({
        outcome: "ok",
        data: { decision_status: "rejected" },
      });
      waitChild.sendCall("now1", "prepare_booking", ON_DEMAND_ARGS);
      await waitChild.flushAsync();
      expect(waitChild.responseFor("now1")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
      expect(waitChild.onDemandExecutions()).toHaveLength(0);
      await waitChild.doAskCycle("ask2");
      waitChild.sendCall("now2", "prepare_booking", ON_DEMAND_ARGS);
      await waitChild.flushAsync();
      expect(waitChild.responseFor("now2")).toMatchObject({ outcome: "ok" });
      expect(waitChild.onDemandProposals()).toHaveLength(1);
      expect(waitChild.onDemandExecutions()).toHaveLength(1);
    } finally {
      waitChild.route.close();
    }

    // 3. Queued MEDIA_XOFF model audio invalidated when proposal-time respond(reject) runs before MEDIA_XON
  });

  it("queued MEDIA_XOFF model audio is invalidated when respond(reject) is proposed before MEDIA_XON drains while API is still in flight", async () => {
    const xoff = createConfirmationProbeCall("r6-ctrl-xoff-reject", {
      respondDelayMs: 500,
    });
    try {
      await xoff.flushAsync();
      xoff.sendCall("sched", "prepare_booking", SCHEDULED_ARGS);
      await xoff.flushAsync();
      xoff.sendCall("present", "present_confirmation", {
        proposal_ref: "prop_one",
      });
      await xoff.flushAsync(1_200);
      expect(xoff.markReadback).toHaveBeenCalledTimes(1);
      xoff.primary.message({ serverContent: { turnComplete: true } });
      xoff.sendCall("ask", "prepare_booking", ON_DEMAND_ARGS);
      await xoff.flushAsync();
      expect(xoff.responseFor("ask")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
      const txBefore = xoff.stats().tx;
      xoff.carrier.receive("MEDIA_XOFF");
      xoff.sendModelAudio();
      expect(xoff.stats().tx).toBe(txBefore);
      xoff.sendCall("respond", "respond_to_confirmation", {
        proposal_ref: "prop_one",
        decision: "reject",
      });
      xoff.primary.message({ serverContent: { turnComplete: true } });
      xoff.carrier.receive("MEDIA_XON");
      expect(xoff.stats().tx).toBe(txBefore + 1);
      xoff.sendSpeech(12);
      xoff.sendSilence(40);
      xoff.sendCall("now", "prepare_booking", ON_DEMAND_ARGS);
      await xoff.flushAsync(700);
      expect(
        xoff.executed.find((e) => e.name === "respond_to_confirmation")?.result,
      ).toMatchObject({
        outcome: "ok",
        data: { decision_status: "rejected", proposal_ref: "prop_one" },
      });
      expect(xoff.responseFor("now")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
      expect(xoff.onDemandProposals()).toHaveLength(0);
      expect(xoff.onDemandExecutions()).toHaveLength(0);
    } finally {
      xoff.route.close();
    }
  });

  const startArmedScheduledNoPriorAsk = async (
    sessionId: string,
    respondDelayMs = 300,
  ) => {
    const c = createConfirmationProbeCall(sessionId, { respondDelayMs });
    await c.flushAsync();
    c.sendCall("sched", "prepare_booking", SCHEDULED_ARGS);
    await c.flushAsync();
    expect(c.responseFor("sched")).toMatchObject({
      outcome: "ok",
      data: { proposal_ref: "prop_one" },
    });
    c.sendCall("present", "present_confirmation", { proposal_ref: "prop_one" });
    await c.flushAsync(1_200);
    expect(c.markReadback).toHaveBeenCalledTimes(1);
    expect(c.responseFor("present")).toMatchObject({
      outcome: "ok",
      data: { confirmation_id: "conf_first" },
    });
    c.primary.message({ serverContent: { turnComplete: true } });
    for (let i = 0; i < 12; i += 1) {
      c.route.handleInboundAudio(SPEECH_FRAME);
      await c.flushAsync(20);
    }
    for (let i = 0; i < 40; i += 1) {
      c.route.handleInboundAudio(SILENCE_FRAME);
      await c.flushAsync(20);
    }
    return c;
  };

  const playPacedAudioAndCallerSpeech = async (
    c: ReturnType<typeof createConfirmationProbeCall>,
    audioFrames: number,
  ) => {
    c.primary.message({ serverContent: { turnComplete: true } });
    const { tx: txBefore, drop: dropBefore } = c.stats();
    for (let i = 0; i < audioFrames; i += 1) {
      c.primary.message({
        serverContent: {
          modelTurn: {
            parts: [
              {
                inlineData: {
                  mimeType: "audio/pcm;rate=24000",
                  data: MODEL_20MS_NON_SILENT_PCM,
                },
              },
            ],
          },
        },
      });
      await c.flushAsync(20);
    }
    c.primary.message({ serverContent: { turnComplete: true } });
    await c.flushAsync(180);
    for (let i = 0; i < 12; i += 1) {
      c.route.handleInboundAudio(SPEECH_FRAME);
      await c.flushAsync(20);
    }
    for (let i = 0; i < 40; i += 1) {
      c.route.handleInboundAudio(SILENCE_FRAME);
      await c.flushAsync(20);
    }
    const { tx: txAfter, drop: dropAfter } = c.stats();
    expect(txAfter - txBefore).toBe(audioFrames);
    expect(dropAfter - dropBefore).toBe(0);
  };

  describe.each([30, 1] as const)(
    "Round 7 Codex regressions: route-level N2 continuation without prior ask (audioFrames=%i)",
    (audioFrames) => {
      it.each([
        { source: "main_batch", decision: "reject", status: "rejected" },
        { source: "main_batch", decision: "correct", status: "corrected" },
        { source: "main_staggered", decision: "reject", status: "rejected" },
        { source: "main_staggered", decision: "correct", status: "corrected" },
        { source: "child", decision: "reject", status: "rejected" },
        { source: "child", decision: "correct", status: "corrected" },
      ] as const)(
        "continues first needs_input ask across in-flight $source $decision settlement",
        async ({ source, decision, status }) => {
          const c = await startArmedScheduledNoPriorAsk(
            `r7-${audioFrames}-${source}-${decision}`,
            300,
          );
          try {
            if (source === "main_batch") {
              c.sendBatch([
                {
                  id: "respond",
                  name: "respond_to_confirmation",
                  args: { proposal_ref: "prop_one", decision },
                },
                { id: "ask", name: "prepare_booking", args: ON_DEMAND_ARGS },
              ]);
              await c.flushAsync(20);
            } else if (source === "main_staggered") {
              c.sendCall("respond", "respond_to_confirmation", {
                proposal_ref: "prop_one",
                decision,
              });
              await c.flushAsync(40);
              c.sendCall("ask", "prepare_booking", ON_DEMAND_ARGS);
              await c.flushAsync(20);
            } else {
              const child = c.wires.at(-1)!;
              expect(child).not.toBe(c.primary);
              child.open("gem-r7-child");
              await c.flushAsync(20);
              expect(c.hasActivityEnd(child)).toBe(true);
              child.message({
                toolCall: {
                  functionCalls: [
                    {
                      id: "child_resp",
                      name: "respond_to_confirmation",
                      args: { proposal_ref: "prop_one", decision },
                    },
                  ],
                },
              });
              child.message({ serverContent: { turnComplete: true } });
              await c.flushAsync(40);
              c.sendCall("ask", "prepare_booking", ON_DEMAND_ARGS);
              await c.flushAsync(20);
            }

            expect(c.responseFor("ask")).toMatchObject({
              outcome: "needs_input",
              data: { reason: "timing_mode_mismatch" },
            });
            expect(c.onDemandProposals()).toHaveLength(0);
            expect(c.onDemandExecutions()).toHaveLength(0);

            await c.flushAsync(450);
            const respondExec = c.executed.find(
              (e) => e.name === "respond_to_confirmation",
            );
            expect(respondExec?.result).toMatchObject({
              outcome: "ok",
              data: { decision_status: status, proposal_ref: "prop_one" },
            });

            await playPacedAudioAndCallerSpeech(c, audioFrames);
            c.sendCall("now", "prepare_booking", ON_DEMAND_ARGS);
            await c.flushAsync();
            expect(c.responseFor("now")).toMatchObject({ outcome: "ok" });
            expect(c.onDemandProposals()).toHaveLength(1);
            expect(c.onDemandExecutions()).toHaveLength(1);

            c.sendCall("retry", "prepare_booking", ON_DEMAND_ARGS);
            await c.flushAsync();
            expect(c.responseFor("retry")).toMatchObject({
              outcome: "needs_input",
              data: { reason: "timing_mode_mismatch" },
            });
            expect(c.onDemandProposals()).toHaveLength(1);
            expect(c.onDemandExecutions()).toHaveLength(1);
          } finally {
            c.route.close();
          }
        },
      );

      it.each([
        { source: "main", decision: "reject", status: "rejected" },
        { source: "main", decision: "correct", status: "corrected" },
        { source: "child", decision: "reject", status: "rejected" },
        { source: "child", decision: "correct", status: "corrected" },
      ] as const)(
        "control: ask sent after $source $decision settles at 490ms unlocks now once",
        async ({ source, decision, status }) => {
          const c = await startArmedScheduledNoPriorAsk(
            `r7-ctrl-${audioFrames}-${source}-${decision}`,
            300,
          );
          try {
            if (source === "main") {
              c.sendCall("respond", "respond_to_confirmation", {
                proposal_ref: "prop_one",
                decision,
              });
            } else {
              const child = c.wires.at(-1)!;
              expect(child).not.toBe(c.primary);
              child.open("gem-r7-ctrl-child");
              await c.flushAsync(20);
              expect(c.hasActivityEnd(child)).toBe(true);
              child.message({
                toolCall: {
                  functionCalls: [
                    {
                      id: "child_resp",
                      name: "respond_to_confirmation",
                      args: { proposal_ref: "prop_one", decision },
                    },
                  ],
                },
              });
              child.message({ serverContent: { turnComplete: true } });
            }
            await c.flushAsync(490);
            expect(
              c.executed.find((e) => e.name === "respond_to_confirmation")
                ?.result,
            ).toMatchObject({
              outcome: "ok",
              data: { decision_status: status, proposal_ref: "prop_one" },
            });
            c.sendCall("ask", "prepare_booking", ON_DEMAND_ARGS);
            await c.flushAsync(20);
            expect(c.responseFor("ask")).toMatchObject({
              outcome: "needs_input",
              data: { reason: "timing_mode_mismatch" },
            });
            await playPacedAudioAndCallerSpeech(c, audioFrames);
            c.sendCall("now", "prepare_booking", ON_DEMAND_ARGS);
            await c.flushAsync();
            expect(c.responseFor("now")).toMatchObject({ outcome: "ok" });
            expect(c.onDemandProposals()).toHaveLength(1);
            expect(c.onDemandExecutions()).toHaveLength(1);
            c.sendCall("retry", "prepare_booking", ON_DEMAND_ARGS);
            await c.flushAsync();
            expect(c.responseFor("retry")).toMatchObject({
              outcome: "needs_input",
              data: { reason: "timing_mode_mismatch" },
            });
          } finally {
            c.route.close();
          }
        },
      );
    },
  );

  describe("Round 7 Codex regressions: route-level N2 continuation with prior ask (startConfirmedScheduledCall)", () => {
    it.each([
      {
        askBeforePresent: false,
        source: "main_batch",
        decision: "reject",
        status: "rejected",
      },
      {
        askBeforePresent: false,
        source: "main_batch",
        decision: "correct",
        status: "corrected",
      },
      {
        askBeforePresent: false,
        source: "main_staggered",
        decision: "reject",
        status: "rejected",
      },
      {
        askBeforePresent: false,
        source: "main_staggered",
        decision: "correct",
        status: "corrected",
      },
      {
        askBeforePresent: false,
        source: "child",
        decision: "reject",
        status: "rejected",
      },
      {
        askBeforePresent: false,
        source: "child",
        decision: "correct",
        status: "corrected",
      },
      {
        askBeforePresent: true,
        source: "main_batch",
        decision: "reject",
        status: "rejected",
      },
      {
        askBeforePresent: true,
        source: "main_batch",
        decision: "correct",
        status: "corrected",
      },
      {
        askBeforePresent: true,
        source: "main_staggered",
        decision: "reject",
        status: "rejected",
      },
      {
        askBeforePresent: true,
        source: "main_staggered",
        decision: "correct",
        status: "corrected",
      },
      {
        askBeforePresent: true,
        source: "child",
        decision: "reject",
        status: "rejected",
      },
      {
        askBeforePresent: true,
        source: "child",
        decision: "correct",
        status: "corrected",
      },
    ] as const)(
      "continues first needs_input ask across $source $decision (askBeforePresent=$askBeforePresent)",
      async ({ askBeforePresent, source, decision, status }) => {
        const c = await startConfirmedScheduledCall(
          `r7-prior-${source}-${decision}-${askBeforePresent ? "pre" : "post"}`,
          { askBeforePresent, respondDelayMs: 300 },
        );
        try {
          if (source === "main_batch") {
            c.sendBatch([
              {
                id: "respond",
                name: "respond_to_confirmation",
                args: { proposal_ref: "prop_one", decision },
              },
              { id: "ask_new", name: "prepare_booking", args: ON_DEMAND_ARGS },
            ]);
            await c.flushAsync(20);
          } else if (source === "main_staggered") {
            c.sendCall("respond", "respond_to_confirmation", {
              proposal_ref: "prop_one",
              decision,
            });
            await c.flushAsync(40);
            c.sendCall("ask_new", "prepare_booking", ON_DEMAND_ARGS);
            await c.flushAsync(20);
          } else {
            const child = c.wires.at(-1)!;
            expect(child).not.toBe(c.primary);
            child.open("gem-r7-prior-child");
            await c.flushAsync(20);
            expect(c.hasActivityEnd(child)).toBe(true);
            child.message({
              toolCall: {
                functionCalls: [
                  {
                    id: "child_resp",
                    name: "respond_to_confirmation",
                    args: { proposal_ref: "prop_one", decision },
                  },
                ],
              },
            });
            child.message({ serverContent: { turnComplete: true } });
            await c.flushAsync(40);
            c.sendCall("ask_new", "prepare_booking", ON_DEMAND_ARGS);
            await c.flushAsync(20);
          }

          expect(c.responseFor("ask_new")).toMatchObject({
            outcome: "needs_input",
            data: { reason: "timing_mode_mismatch", clarification_count: 2 },
          });
          await c.flushAsync(450);
          expect(
            c.executed.find((e) => e.name === "respond_to_confirmation")
              ?.result,
          ).toMatchObject({
            outcome: "ok",
            data: { decision_status: status, proposal_ref: "prop_one" },
          });

          await playPacedAudioAndCallerSpeech(c, 1);
          c.sendCall("now", "prepare_booking", ON_DEMAND_ARGS);
          await c.flushAsync();
          expect(c.responseFor("now")).toMatchObject({ outcome: "ok" });
          expect(c.onDemandProposals()).toHaveLength(1);
          expect(c.onDemandExecutions()).toHaveLength(1);

          c.sendCall("retry", "prepare_booking", ON_DEMAND_ARGS);
          await c.flushAsync();
          expect(c.responseFor("retry")).toMatchObject({
            outcome: "needs_input",
            suggested_next_actions: ["prepare_booking", "request_handoff"],
            data: {
              reason: "timing_mode_mismatch",
              clarification_count: 3,
              escalation_recommended: true,
            },
          });
          expect(c.onDemandProposals()).toHaveLength(1);
          expect(c.onDemandExecutions()).toHaveLength(1);
        } finally {
          c.route.close();
        }
      },
    );
  });

  it("Round 7 Codex regression: isolated child disconnect fallback relayConfirmationResult preserves post-decision ask, while subsequent relay still clears", async () => {
    const c = await startArmedScheduledNoPriorAsk("r7-child-disconnect", 300);
    try {
      const child = c.wires.at(-1)!;
      expect(child).not.toBe(c.primary);
      child.open("gem-r7-child-dc");
      await c.flushAsync(20);
      expect(c.hasActivityEnd(child)).toBe(true);
      child.message({
        toolCall: {
          functionCalls: [
            {
              id: "child_resp",
              name: "respond_to_confirmation",
              args: { proposal_ref: "prop_one", decision: "reject" },
            },
          ],
        },
      });
      child.message({ serverContent: { turnComplete: true } });
      await c.flushAsync(40);
      c.sendCall("ask", "prepare_booking", ON_DEMAND_ARGS);
      await c.flushAsync(20);
      expect(c.responseFor("ask")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });

      // Disconnect child before API settles so route hits catch -> relayConfirmationResult fallback.
      child.close();
      await c.flushAsync(450);
      expect(
        c.executed.find((e) => e.name === "respond_to_confirmation")?.result,
      ).toMatchObject({
        outcome: "ok",
        data: { decision_status: "rejected", proposal_ref: "prop_one" },
      });

      await playPacedAudioAndCallerSpeech(c, 1);
      c.sendCall("now", "prepare_booking", ON_DEMAND_ARGS);
      await c.flushAsync();
      expect(c.responseFor("now")).toMatchObject({ outcome: "ok" });
      expect(c.onDemandProposals()).toHaveLength(1);
      expect(c.onDemandExecutions()).toHaveLength(1);

      // Control: a later direct relayConfirmationResult(rejected) still clears ready.
      c.primary.message({ serverContent: { turnComplete: true } });
      c.sendCall("ask2", "prepare_booking", ON_DEMAND_ARGS);
      await c.flushAsync(20);
      await playPacedAudioAndCallerSpeech(c, 1);
      c.session.relayConfirmationResult({
        tool: "respond_to_confirmation",
        outcome: "ok",
        data: {
          decision_status: "rejected",
          proposal_ref: "prop_one",
          confirmation_id: "conf_first",
        },
        correlation_ref: "exec_late_relay",
      });
      c.sendCall("now_blocked", "prepare_booking", ON_DEMAND_ARGS);
      await c.flushAsync();
      expect(c.responseFor("now_blocked")).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });
      expect(c.onDemandProposals()).toHaveLength(1);
      expect(c.onDemandExecutions()).toHaveLength(1);
    } finally {
      c.route.close();
    }
  });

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

  describe("Round 8 Codex regressions: route-level PCM remainder isolation & 65-batch confirmation map", () => {
    it.each(
      [false, true].flatMap((pairedPlayout) =>
        [481, 482, 1024, 4096].map((sampleCount) => ({
          pairedPlayout,
          sampleCount,
        })),
      ),
    )(
      "Finding 1 (route, pairedPlayout=$pairedPlayout): $sampleCount stale pre-ask PCM samples cannot unlock on post-ask silence",
      async ({ pairedPlayout, sampleCount }) => {
        const c = createProbeCall(
          `r8-stale-${pairedPlayout ? "paired" : "std"}-${sampleCount}`,
        );
        try {
          if (pairedPlayout) c.media.startPairedPlayout("ulaw", () => true);
          await c.flushAsync();
          c.sendModelAudio(makeWave24kBase64(sampleCount), false);
          await c.flushAsync(60);
          c.sendToolCall("ask");
          await c.flushAsync(60);
          expect(c.responseFor("ask")).toMatchObject({
            outcome: "needs_input",
            data: { reason: "timing_mode_mismatch" },
          });
          c.sendModelAudio(MODEL_20MS_SILENT_PCM, true);
          await c.flushAsync(180);
          for (let i = 0; i < 12; i += 1) {
            c.route.handleInboundAudio(SPEECH_FRAME);
            await c.flushAsync(20);
          }
          for (let i = 0; i < 40; i += 1) {
            c.route.handleInboundAudio(SILENCE_FRAME);
            await c.flushAsync(20);
          }
          c.sendToolCall("now");
          await c.flushAsync();
          expect(c.responseFor("now")).toMatchObject({
            outcome: "needs_input",
            data: { reason: "timing_mode_mismatch" },
          });
          expect(c.stats().proposals).toBe(0);
          expect(c.stats().executions).toBe(0);
        } finally {
          c.route.close();
        }
      },
    );

    it.each([false, true])(
      "Finding 1 controls (route, pairedPlayout=%s): aligned/ended/silent stay blocked, real audio unlocks once",
      async (pairedPlayout) => {
        for (const variant of [
          { name: "aligned480", data: makeWave24kBase64(480), end: false },
          { name: "ended481", data: makeWave24kBase64(481), end: true },
          {
            name: "silent481",
            data: makeLowAmplitude24kBase64(481, 0),
            end: false,
          },
        ]) {
          const c = createProbeCall(
            `r8-ctrl-${pairedPlayout ? "p" : "s"}-${variant.name}`,
          );
          try {
            if (pairedPlayout) c.media.startPairedPlayout("ulaw", () => true);
            await c.flushAsync();
            c.sendModelAudio(variant.data, variant.end);
            await c.flushAsync(60);
            c.sendToolCall("ask");
            await c.flushAsync(60);
            c.sendModelAudio(MODEL_20MS_SILENT_PCM, true);
            await c.flushAsync(180);
            c.sendSpeech(12);
            c.sendSilence(40);
            c.sendToolCall("now");
            await c.flushAsync();
            expect(c.responseFor("now")).toMatchObject({
              outcome: "needs_input",
            });
            expect(c.stats().proposals).toBe(0);
            expect(c.stats().executions).toBe(0);
          } finally {
            c.route.close();
          }
        }

        const cReal = createProbeCall(`r8-real-${pairedPlayout ? "p" : "s"}`);
        try {
          if (pairedPlayout) cReal.media.startPairedPlayout("ulaw", () => true);
          await cReal.flushAsync();
          cReal.sendModelAudio(makeWave24kBase64(481), false);
          await cReal.flushAsync(60);
          cReal.sendToolCall("ask");
          await cReal.flushAsync(60);
          cReal.sendModelAudio(makeWave24kBase64(480), true);
          await cReal.flushAsync(180);
          cReal.sendSpeech(12);
          cReal.sendSilence(40);
          cReal.sendToolCall("now");
          await cReal.flushAsync();
          cReal.sendToolCall("retry");
          await cReal.flushAsync();
          expect(cReal.responseFor("now")).toMatchObject({ outcome: "ok" });
          expect(cReal.responseFor("retry")).toMatchObject({
            outcome: "needs_input",
          });
          expect(cReal.stats().proposals).toBe(1);
          expect(cReal.stats().executions).toBe(1);
        } finally {
          cReal.route.close();
        }
      },
    );

    it.each([false, true])(
      "Finding 1 (route, pairedPlayout=%s): low-amp post-ask audio, MEDIA_XOFF, same-message, scheduled, and re-ask stay blocked",
      async (pairedPlayout) => {
        // Low-amplitude post-ask audio after stale remainder.
        const cLow = createProbeCall(`r8-low-${pairedPlayout ? "p" : "s"}`);
        try {
          if (pairedPlayout) cLow.media.startPairedPlayout("ulaw", () => true);
          await cLow.flushAsync();
          cLow.sendModelAudio(makeWave24kBase64(481), false);
          await cLow.flushAsync(60);
          cLow.sendToolCall("ask");
          await cLow.flushAsync(60);
          cLow.sendModelAudio(makeLowAmplitude24kBase64(480, 2), true);
          await cLow.flushAsync(180);
          cLow.sendSpeech(12);
          cLow.sendSilence(40);
          cLow.sendToolCall("now");
          await cLow.flushAsync();
          expect(cLow.responseFor("now")).toMatchObject({
            outcome: "needs_input",
          });
          expect(cLow.stats().proposals).toBe(0);
          expect(cLow.stats().executions).toBe(0);
        } finally {
          cLow.route.close();
        }

        // MEDIA_XOFF with stale pre-ask remainder.
        const cXoff = createProbeCall(`r8-xoff-${pairedPlayout ? "p" : "s"}`);
        try {
          if (pairedPlayout) cXoff.media.startPairedPlayout("ulaw", () => true);
          await cXoff.flushAsync();
          cXoff.carrier.receive("MEDIA_XOFF");
          cXoff.sendModelAudio(makeWave24kBase64(481), false);
          await cXoff.flushAsync(60);
          cXoff.sendToolCall("ask");
          await cXoff.flushAsync(60);
          cXoff.sendModelAudio(MODEL_20MS_SILENT_PCM, true);
          cXoff.carrier.receive("MEDIA_XON");
          await cXoff.flushAsync(180);
          cXoff.sendSpeech(12);
          cXoff.sendSilence(40);
          cXoff.sendToolCall("now");
          await cXoff.flushAsync();
          expect(cXoff.responseFor("now")).toMatchObject({
            outcome: "needs_input",
          });
          expect(cXoff.stats().proposals).toBe(0);
          expect(cXoff.stats().executions).toBe(0);
        } finally {
          cXoff.route.close();
        }

        // Legitimate post-ask split chunks queued behind MEDIA_XOFF unlock once.
        const cXoffOk = createProbeCall(
          `r8-xoff-ok-${pairedPlayout ? "p" : "s"}`,
        );
        try {
          if (pairedPlayout) {
            cXoffOk.media.startPairedPlayout("ulaw", () => true);
          }
          await cXoffOk.flushAsync();
          cXoffOk.sendToolCall("ask");
          await cXoffOk.flushAsync(60);
          cXoffOk.carrier.receive("MEDIA_XOFF");
          cXoffOk.sendModelAudio(
            Buffer.from(Int16Array.of(6500, 6500).buffer).toString("base64"),
            false,
          );
          cXoffOk.sendModelAudio(
            Buffer.from(Int16Array.of(6500).buffer).toString("base64"),
            false,
          );
          cXoffOk.sendModelAudio(MODEL_20MS_SILENT_PCM, true);
          cXoffOk.carrier.receive("MEDIA_XON");
          await cXoffOk.flushAsync(180);
          cXoffOk.sendSpeech(12);
          cXoffOk.sendSilence(40);
          cXoffOk.sendToolCall("now");
          await cXoffOk.flushAsync();
          expect(cXoffOk.responseFor("now")).toMatchObject({ outcome: "ok" });
          expect(cXoffOk.stats().proposals).toBe(1);
          expect(cXoffOk.stats().executions).toBe(1);
        } finally {
          cXoffOk.route.close();
        }

        // Same-message stale audio + ask.
        const cSame = createProbeCall(`r8-same-${pairedPlayout ? "p" : "s"}`);
        try {
          if (pairedPlayout) cSame.media.startPairedPlayout("ulaw", () => true);
          await cSame.flushAsync();
          cSame.primary.message({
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
          await cSame.flushAsync(60);
          expect(cSame.responseFor("ask")).toMatchObject({
            outcome: "needs_input",
          });
          cSame.sendModelAudio(MODEL_20MS_SILENT_PCM, true);
          await cSame.flushAsync(180);
          cSame.sendSpeech(12);
          cSame.sendSilence(40);
          cSame.sendToolCall("now");
          await cSame.flushAsync();
          expect(cSame.responseFor("now")).toMatchObject({
            outcome: "needs_input",
          });
          expect(cSame.stats().proposals).toBe(0);
          expect(cSame.stats().executions).toBe(0);
        } finally {
          cSame.route.close();
        }

        // Interleaved scheduled + re-ask with stale remainder.
        const cReask = createProbeCall(`r8-reask-${pairedPlayout ? "p" : "s"}`);
        try {
          if (pairedPlayout) {
            cReask.media.startPairedPlayout("ulaw", () => true);
          }
          await cReask.flushAsync();
          cReask.sendToolCall("ask1");
          await cReask.flushAsync(40);
          cReask.sendModelAudio(makeWave24kBase64(481), false);
          await cReask.flushAsync(40);
          cReask.sendToolCall("ask2");
          await cReask.flushAsync(40);
          cReask.sendModelAudio(MODEL_20MS_SILENT_PCM, true);
          await cReask.flushAsync(180);
          cReask.sendSpeech(12);
          cReask.sendSilence(40);
          cReask.sendToolCall("now");
          await cReask.flushAsync();
          expect(cReask.responseFor("ask1")).toMatchObject({
            data: { clarification_count: 1 },
          });
          expect(cReask.responseFor("ask2")).toMatchObject({
            data: { clarification_count: 2 },
          });
          expect(cReask.responseFor("now")).toMatchObject({
            outcome: "needs_input",
            data: { clarification_count: 2 },
          });
          expect(cReask.stats().proposals).toBe(0);
          expect(cReask.stats().executions).toBe(0);
        } finally {
          cReask.route.close();
        }
      },
    );

    it.each(["reject", "correct"] as const)(
      "Finding 1 (confirmation route, %s): stale wave(481) before batch [decision, ask] stays blocked on post-decision silence",
      async (decision) => {
        const c = await startArmedScheduledNoPriorAsk(
          `r8-conf-stale-${decision}`,
          0,
        );
        try {
          c.sendCall("old_ask", "prepare_booking", ON_DEMAND_ARGS);
          await c.flushAsync(20);
          c.primary.message({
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
          await c.flushAsync(20);
          c.sendBatch([
            {
              id: "resp",
              name: "respond_to_confirmation",
              args: { proposal_ref: "prop_one", decision },
            },
            { id: "new_ask", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ]);
          await c.flushAsync(60);
          expect(c.responseFor("new_ask")).toMatchObject({
            outcome: "needs_input",
            data: { reason: "timing_mode_mismatch" },
          });
          c.sendModelAudio(MODEL_20MS_SILENT_PCM);
          await c.flushAsync(180);
          c.sendSpeech(12);
          c.sendSilence(40);
          c.sendCall("now", "prepare_booking", ON_DEMAND_ARGS);
          await c.flushAsync();
          expect(c.responseFor("now")).toMatchObject({
            outcome: "needs_input",
            data: { reason: "timing_mode_mismatch" },
          });
          expect(c.onDemandProposals()).toHaveLength(0);
          expect(c.onDemandExecutions()).toHaveLength(0);
        } finally {
          c.route.close();
        }
      },
    );

    it.each(
      ([1, 64, 65] as const).flatMap((count) =>
        (["reject", "correct"] as const).map((decision) => ({
          count,
          decision,
        })),
      ),
    )(
      "Finding 2 (confirmation route, respondDelayMs=0): batch of $count $decision + ask unlocks now once and blocks retry",
      async ({ count, decision }) => {
        const c = await startArmedScheduledNoPriorAsk(
          `r8-conf-batch-${count}-${decision}`,
          0,
        );
        try {
          c.sendBatch([
            ...Array.from({ length: count }, (_, i) => ({
              id: `r${i}`,
              name: "respond_to_confirmation",
              args: { proposal_ref: "prop_one", decision },
            })),
            { id: "ask", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ]);
          await c.flushAsync(200);
          expect(c.responseFor("ask")).toMatchObject({
            outcome: "needs_input",
            data: { reason: "timing_mode_mismatch" },
          });
          for (let i = 0; i < count; i += 1) {
            expect(c.responseFor(`r${i}`)).toBeDefined();
          }
          await playPacedAudioAndCallerSpeech(c, 1);
          c.sendCall("now", "prepare_booking", ON_DEMAND_ARGS);
          await c.flushAsync();
          c.sendCall("retry", "prepare_booking", ON_DEMAND_ARGS);
          await c.flushAsync();
          expect(c.responseFor("now")).toMatchObject({ outcome: "ok" });
          expect(c.responseFor("retry")).toMatchObject({
            outcome: "needs_input",
            data: { reason: "timing_mode_mismatch" },
          });
          expect(c.onDemandProposals()).toHaveLength(1);
          expect(c.onDemandExecutions()).toHaveLength(1);
        } finally {
          c.route.close();
        }
      },
    );

    it.each(
      ([1, 64, 65] as const).flatMap((count) =>
        (["reject", "correct"] as const).map((decision) => ({
          count,
          decision,
        })),
      ),
    )(
      "Finding 2 N4 (confirmation route, respondDelayMs=0): batch of $count $decision + ask2 keeps counts 1,2,3,4 with handoff at 3",
      async ({ count, decision }) => {
        const c = await startArmedScheduledNoPriorAsk(
          `r8-conf-n4-${count}-${decision}`,
          0,
        );
        try {
          c.sendCall("ask1", "prepare_booking", ON_DEMAND_ARGS);
          await c.flushAsync(20);
          c.sendModelAudio(makeWave24kBase64(480));
          await c.flushAsync(60);
          c.sendSilence(10);
          c.sendBatch([
            ...Array.from({ length: count }, (_, i) => ({
              id: `r${i}`,
              name: "respond_to_confirmation",
              args: { proposal_ref: "prop_one", decision },
            })),
            { id: "ask2", name: "prepare_booking", args: ON_DEMAND_ARGS },
          ]);
          await c.flushAsync(200);
          for (let i = 0; i < count; i += 1) {
            expect(c.responseFor(`r${i}`)).toBeDefined();
          }
          c.sendModelAudio(makeWave24kBase64(480));
          await c.flushAsync(60);
          c.sendSilence(10);
          c.sendCall("ask3", "prepare_booking", ON_DEMAND_ARGS);
          await c.flushAsync(20);
          c.sendModelAudio(makeWave24kBase64(480));
          await c.flushAsync(60);
          c.sendSilence(10);
          c.sendCall("ask4", "prepare_booking", ON_DEMAND_ARGS);
          await c.flushAsync(20);
          const responses = ["ask1", "ask2", "ask3", "ask4"].map((id) =>
            c.responseFor(id),
          );
          expect(
            responses.map(
              (r) =>
                (r?.data as { clarification_count: number })
                  .clarification_count,
            ),
          ).toEqual([1, 2, 3, 4]);
          expect(responses[2]).toMatchObject({
            suggested_next_actions: ["prepare_booking", "request_handoff"],
            data: { clarification_count: 3, escalation_recommended: true },
          });
          expect(responses[3]).toMatchObject({
            suggested_next_actions: ["prepare_booking", "request_handoff"],
            data: { clarification_count: 4, escalation_recommended: true },
          });
        } finally {
          c.route.close();
        }
      },
    );
  });
});
