import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceToolExecutionResult } from "@drts/contracts";
import { muLawToPcm16 } from "../../../apps/voice-media-worker/src/media/audio-codec";
import { ExternalMediaSocket } from "../../../apps/voice-media-worker/src/pbx/external-media-socket";
import type { PbxWebSocketEvent } from "../../../apps/voice-media-worker/src/pbx/pbx-websocket-transport";
import type {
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

const SESSION = "turn-stall-session";
const PROPOSAL_REF = "prop_turn_stall";
const CONFIRMATION_ID = "conf_turn_stall";
const FRAME_BYTES = 160;
const FRAME_MS = 20;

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
    this.sent.push(JSON.parse(data.toString()));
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

/** Asterisk chan_websocket double: plays 8 kHz G.711 in real time and echoes
 * the marker only once everything queued before it has been played. */
class CarrierWire {
  bytes = 0;
  markers = 0;
  echoMarkers = true;
  private playedUntil = 0;
  private queueGeneration = 0;
  private readonly listeners = new Map<string, Listener>();
  addEventListener(type: string, listener: (event: PbxWebSocketEvent) => void) {
    this.listeners.set(type, listener as Listener);
  }
  send(data: string | Uint8Array) {
    if (typeof data !== "string") {
      this.bytes += data.byteLength;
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
    if (!marker || !this.echoMarkers) return;
    const generation = this.queueGeneration;
    setTimeout(() => {
      if (generation !== this.queueGeneration) return;
      this.markers++;
      this.receive(`MEDIA_BUFFERING_COMPLETED ${marker}`);
    }, this.playedUntil - performance.now());
  }
  close() {}
  receive(data: string) {
    this.listeners.get("message")?.({ data });
  }
}

/** Non-periodic speech, so the production echo check sees a realistic prompt. */
function readbackWav(seconds: number): Uint8Array {
  const samples = seconds * 8_000;
  const seed = muLawToPcm16(
    readFileSync("tests/fixtures/voice-audio-e2e/seeds/r05-barge-in.ulaw"),
  );
  const wav = makeValidAsteriskWav(samples);
  const view = new DataView(wav.buffer);
  for (let i = 0; i < samples; i++)
    view.setInt16(44 + i * 2, seed[i % seed.length]!, true);
  return wav;
}

function setup(readbackSeconds = 1) {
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

  const decisions: string[] = [];
  const tools: string[] = [];
  const armed = vi.fn(
    async (
      _session: string,
      _token: string,
      confirmationId: string,
      input: { playbackSequence: number; playbackGeneration: number },
    ) => ({ armed: true, confirmationId, ...input }),
  );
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
      request: { toolCall: { name: string; args: Record<string, string> } },
    ): Promise<VoiceToolExecutionResult> => {
      const { name, args } = request.toolCall;
      tools.push(name);
      if (name === "respond_to_confirmation") decisions.push(args.decision!);
      return {
        tool: name,
        outcome: "ok",
        data:
          name === "present_confirmation"
            ? {
                proposal_ref: PROPOSAL_REF,
                confirmation_id: CONFIRMATION_ID,
                authoritative_readback: "請確認行程摘要",
                expires_at: new Date(Date.now() + 600_000).toISOString(),
              }
            : {},
        correlation_ref: "test",
      } as VoiceToolExecutionResult;
    },
    markConfirmationReadbackCompleted: armed,
  } as unknown as VoiceApiClient;

  const sockets: ProviderWire[] = [];
  const execute = createNativeToolCallExecutor(client);
  const play = createNativeConfirmationReadbackPlayer({
    voiceApiClient: client,
    playAudio: createPbxConfirmationReadbackAudioPlayer(pbx, async () =>
      readbackWav(readbackSeconds),
    ),
  });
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
        },
      ),
    executeToolCall: (proposal, callId, signal, meta) =>
      execute(SESSION, proposal, callId, signal, meta),
    playConfirmationReadback: (result, signal, meta) =>
      play(SESSION, result, signal, meta),
  });
  const primary = sockets[0]!;
  primary.open();
  return { armed, carrier, decisions, primary, route, sockets, tools };
}

const texts = (wire: ProviderWire): string[] =>
  wire.sent.flatMap(({ clientContent }) =>
    clientContent ? [clientContent.turns[0].parts[0].text as string] : [],
  );
const nudges = (wire: ProviderWire) =>
  texts(wire).filter((text) => text.startsWith("[EMPTY_TURN]"));
const readbackEvents = (wire: ProviderWire) =>
  texts(wire).flatMap(
    (text) =>
      /confirmation_readback_(completed|interrupted)/.exec(text)?.[1] ?? [],
  );

/** The caller leg never stops: 20 ms packets on the same clock as playout. */
async function caller(route: NativeVoiceCallRoute, ms: number, speech = false) {
  const frame = speech
    ? makeSpeechMuLawFrame()
    : new Uint8Array(FRAME_BYTES).fill(0xff);
  for (let elapsed = 0; elapsed < ms; elapsed += FRAME_MS) {
    route.handleInboundAudio(frame);
    await vi.advanceTimersByTimeAsync(FRAME_MS);
  }
}

function emptyTurn(wire: ProviderWire, interrupted = false) {
  wire.message({
    serverContent: {
      ...(interrupted ? { interrupted } : {}),
      turnComplete: true,
    },
    usageMetadata: {
      promptTokenCount: 1013,
      candidatesTokenCount: 0,
      totalTokenCount: 1013,
    },
  });
}

function speak(wire: ProviderWire) {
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

const present = (wire: ProviderWire) =>
  callTool(wire, "present", "present_confirmation", {
    proposal_ref: PROPOSAL_REF,
  });

const search = (wire: ProviderWire) =>
  callTool(wire, "find", "search_service_knowledge", { query: "服務範圍" });

let call: ReturnType<typeof setup> | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  // Fake timers do not cover AbortSignal.timeout. Left on the real clock, the
  // worker's own deadlines never expire during a simulated long readback.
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

describe("B01-reject: readback that never arms", () => {
  it.each([
    [2, "reject"],
    [26, "reject"],
    [26, "confirm"],
  ] as const)(
    "arms a %d s readback at the playback marker, then isolates the caller's %s",
    async (seconds, decision) => {
      call = setup(seconds);
      const { armed, carrier, decisions, primary, route, sockets } = call;
      present(primary);
      await caller(route, seconds * 1_000 - 200);
      expect(carrier.bytes).toBe(seconds * 8_000);
      expect(carrier.markers).toBe(0);
      expect(armed).not.toHaveBeenCalled();
      expect(sockets).toHaveLength(1);

      await caller(route, 400);
      expect(carrier.markers).toBe(1);
      expect(readbackEvents(primary)).toEqual(["completed"]);
      expect(armed).toHaveBeenCalledTimes(1);

      await caller(route, 600, true);
      await caller(route, 400);
      expect(sockets).toHaveLength(2);
      const isolated = sockets[1]!;
      isolated.open();
      await vi.advanceTimersByTimeAsync(0);
      expect(decisions).toEqual([]);
      isolated.message({
        toolCall: {
          functionCalls: [
            {
              id: "decision",
              name: "respond_to_confirmation",
              args: { proposal_ref: PROPOSAL_REF, decision },
            },
          ],
        },
      });
      isolated.message({
        serverContent: {
          inputTranscription: {
            text: decision === "confirm" ? "好" : "不要",
            finished: true,
          },
        },
      });
      await vi.advanceTimersByTimeAsync(300);
      expect(decisions).toEqual([decision]);
    },
  );

  // VOICE-SILENT-CALL-GUARD-20261224: a lost marker is retried once. Then a
  // human takes over, instead of 55 s of silence and an unspoken event.
  it("does not arm when the completion marker never arrives", async () => {
    call = setup(26);
    const { armed, carrier, primary, route, sockets, tools } = call;
    carrier.echoMarkers = false;
    present(primary);
    await caller(route, 75_000);
    expect(tools).toEqual([
      "present_confirmation",
      "present_confirmation",
      "request_handoff",
    ]);
    expect(readbackEvents(primary)).toEqual([]);
    expect(
      texts(primary).filter((text) =>
        text.startsWith("[CONFIRMATION_READBACK_HANDOFF_REQUESTED]"),
      ),
    ).toHaveLength(1);
    await caller(route, 600, true);
    await caller(route, 400);
    expect(armed).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1);
  }, 20_000);

  it.each(["barge-in", "hangup"])(
    "does not arm after a %s 5 s into the readback",
    async (reason) => {
      call = setup(26);
      const { armed, primary, route, sockets } = call;
      present(primary);
      await caller(route, 5_000);
      if (reason === "hangup") route.close();
      else await caller(route, 600, true);
      await caller(route, 30_000);
      expect(armed).not.toHaveBeenCalled();
      expect(sockets).toHaveLength(1);
      expect(readbackEvents(primary)).not.toContain("completed");
    },
  );
});

describe("B01: model silent after an empty turn", () => {
  it.each([
    ["an empty turn", false],
    ["an interrupted empty turn", true],
  ] as const)(
    "prompts once if the provider closes %s mid-utterance and ignores the rest",
    async (_name, interrupted) => {
      call = setup();
      const { primary, route } = call;
      await caller(route, 2_000, true);
      emptyTurn(primary, interrupted);
      await caller(route, 4_000, true);
      expect(nudges(primary)).toHaveLength(0);
      await caller(route, 3_000);
      expect(nudges(primary)).toHaveLength(0);
      await caller(route, 57_000);
      expect(nudges(primary)).toHaveLength(1);
    },
  );

  it.each(["audio", "tool"])(
    "does not prompt if the provider answers the rest with %s",
    async (output) => {
      call = setup();
      const { primary, route } = call;
      await caller(route, 2_000, true);
      emptyTurn(primary);
      await caller(route, 1_000, true);
      await caller(route, 1_000);
      if (output === "audio") {
        speak(primary);
        primary.message({ serverContent: { turnComplete: true } });
      } else search(primary);
      await caller(route, 10_000);
      expect(nudges(primary)).toHaveLength(0);
    },
  );

  it("prompts after a tool result is followed by an empty turn", async () => {
    call = setup();
    const { primary, route } = call;
    search(primary);
    await caller(route, 200);
    expect(primary.sent.some((message) => message.toolResponse)).toBe(true);
    emptyTurn(primary);
    await caller(route, 10_000);
    expect(nudges(primary)).toHaveLength(1);
  });

  it("leaves a caller's confirmation answer to the isolated decision", async () => {
    call = setup(2);
    const { primary, route, sockets } = call;
    present(primary);
    await caller(route, 2_400);
    emptyTurn(primary);
    await caller(route, 600, true);
    await caller(route, 8_000);
    expect(sockets).toHaveLength(2);
    expect(nudges(primary)).toHaveLength(0);
  });
});
