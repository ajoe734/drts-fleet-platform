import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceToolExecutionResult } from "@drts/contracts";
import { muLawToPcm16 } from "../../../apps/voice-media-worker/src/media/audio-codec";
import { ExternalMediaSocket } from "../../../apps/voice-media-worker/src/pbx/external-media-socket";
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

// Only the combinations of the three run 51017955639 fixes. Each fix alone is
// covered by voice-live-turn-stall-20261222 (#4320),
// voice-readback-completion-20261222 (#4339) and
// voice-model-silent-after-answer-20261222 (#4340).

const SESSION = "no-audio-readback-session";
const PROPOSAL_REF = "prop_no_audio_readback";
const CONFIRMATION_ID = "conf_no_audio_readback";
const FRAME_MS = 20;
const SILENCE = new Uint8Array(160).fill(0xff);
const TONE = makeSpeechMuLawFrame();
const seed = (name: string) =>
  new Uint8Array(readFileSync(`tests/fixtures/voice-audio-e2e/seeds/${name}`));
// Recorded speech: a steady tone can match part of a long readback by chance,
// and the echo check then rightly refuses to call it an interruption.
const INTERRUPTION = seed("l01-booking-correction.ulaw");

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** In-memory socket for either wire. */
class Wire implements NativeVoiceTransportLike {
  readonly sent: any[] = [];
  private readonly listeners = new Map<string, (event: any) => void>();
  addEventListener(
    type: string,
    listener: (event: NativeVoiceTransportEvent) => void,
  ) {
    this.listeners.set(type, listener);
  }
  send(data: string | Uint8Array) {
    this.sent.push(JSON.parse(data.toString()));
  }
  close() {
    this.fire("close");
  }
  fire(type: string, event: object = {}) {
    this.listeners.get(type)?.(event);
  }
  message(event: object) {
    this.fire("message", { data: JSON.stringify(event) });
  }
  open() {
    this.fire("open");
    this.message({ setupComplete: {} });
  }
}

/** Plays 8 kHz G.711 in real time and echoes a marker once everything queued
 * before it has been played. A flush discards the queue and its marker. */
class CarrierWire extends Wire {
  markers = 0;
  holdMarkers = false;
  private playedUntil = 0;
  private flushes = 0;
  private held: string[] = [];
  override send(data: string | Uint8Array) {
    const now = performance.now();
    if (typeof data !== "string") {
      this.playedUntil = Math.max(this.playedUntil, now) + data.byteLength / 8;
      return;
    }
    if (data.startsWith("FLUSH_MEDIA")) {
      this.flushes++;
      this.playedUntil = now;
      return;
    }
    const marker = /^STOP_MEDIA_BUFFERING (\S+)/.exec(data)?.[1];
    if (!marker) return;
    const flushes = this.flushes;
    setTimeout(() => {
      if (flushes !== this.flushes) return;
      if (this.holdMarkers) this.held.push(marker);
      else this.echo(marker);
    }, this.playedUntil - now);
  }
  releaseMarkers() {
    for (const marker of this.held.splice(0)) this.echo(marker);
  }
  private echo(marker: string) {
    this.markers++;
    this.fire("message", { data: `MEDIA_BUFFERING_COMPLETED ${marker}` });
  }
}

function readbackWav(seconds: number): Uint8Array {
  const samples = seconds * 8_000;
  const speech = muLawToPcm16(seed("r05-barge-in.ulaw"));
  const wav = makeValidAsteriskWav(samples);
  const view = new DataView(wav.buffer);
  for (let i = 0; i < samples; i++)
    view.setInt16(44 + i * 2, speech[i % speech.length]!, true);
  return wav;
}

function startCall(readbackSeconds: number, synthesisMs = 0) {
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
  carrier.fire("message", { data: "MEDIA_START" });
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

  // Records every decision that reaches the API. The API's own refusal of an
  // unarmed or unproven decision is outside this test.
  const api = {
    presents: 0,
    acks: [] as number[],
    decisions: [] as { decision: string; isolated: boolean }[],
  };
  const client = {
    getSession: async () => {
      await wait(50);
      return {
        session: {
          voiceSessionId: SESSION,
          resourceScopeId: "scope",
          routeProfileVersion: 1,
          leaseEpoch: 1,
          sessionVersion: 1,
          controlOwner: "ai",
          conversationMode: "active",
        },
      };
    },
    issueCapability: async () => {
      await wait(50);
      return { token: "capability" };
    },
    executeToolCall: async (
      _session: string,
      _token: string,
      request: {
        toolCall: { name: string; args: { decision?: string } };
        trustedContext: { confirmationUtterance?: unknown };
      },
    ) => {
      const { name, args } = request.toolCall;
      if (name === "present_confirmation") api.presents++;
      if (name === "respond_to_confirmation")
        api.decisions.push({
          decision: args.decision!,
          isolated: Boolean(request.trustedContext.confirmationUtterance),
        });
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
    markConfirmationReadbackCompleted: async (
      _session: string,
      _token: string,
      confirmationId: string,
      input: { playbackSequence: number; playbackGeneration: number },
      signal: AbortSignal,
    ) => {
      await wait(50);
      signal.throwIfAborted();
      api.acks.push(input.playbackSequence);
      return { armed: true, confirmationId, ...input };
    },
  } as unknown as VoiceApiClient;

  const providers: Wire[] = [];
  const execute = createNativeToolCallExecutor(client);
  const play = createNativeConfirmationReadbackPlayer({
    voiceApiClient: client,
    playAudio: createPbxConfirmationReadbackAudioPlayer(pbx, async () => {
      if (synthesisMs) await wait(synthesisMs);
      return readbackWav(readbackSeconds);
    }),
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
          const wire = new Wire();
          providers.push(wire);
          return wire;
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
  const provider = providers[0]!;
  provider.open();

  const texts = () =>
    provider.sent.flatMap(({ clientContent }) =>
      clientContent ? [clientContent.turns[0].parts[0].text as string] : [],
    );
  return {
    api,
    carrier,
    provider,
    providers,
    route,
    nudges: () =>
      texts().filter((text) => text.startsWith("[EMPTY_TURN]")).length,
    readbacks: () =>
      texts().flatMap(
        (text) =>
          /confirmation_readback_(completed|interrupted)/.exec(text)?.[1] ?? [],
      ),
    /** The caller leg never stops: 20 ms packets on the playout clock. */
    async caller(ms: number, audio: Uint8Array = SILENCE, from = 0) {
      for (let elapsed = 0; elapsed < ms; elapsed += FRAME_MS) {
        const offset = ((from + elapsed) * 8) % audio.length;
        route.handleInboundAudio(audio.slice(offset, offset + 160));
        await vi.advanceTimersByTimeAsync(FRAME_MS);
      }
    },
  };
}

type Call = ReturnType<typeof startCall>;
let call: Call | undefined;

function emptyTurn(wire: Wire, interrupted = false) {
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

const callTool = (wire: Wire, id: string, name: string, args: object) =>
  wire.message({ toolCall: { functionCalls: [{ id, name, args }] } });

function present(wire: Wire, id: string) {
  callTool(wire, id, "present_confirmation", { proposal_ref: PROPOSAL_REF });
  wire.message({ serverContent: { turnComplete: true } });
}

/** The caller barges in and the provider closes an empty turn mid-utterance. */
async function bargeInWithEmptyTurn({ caller, provider }: Call) {
  await caller(300, INTERRUPTION);
  emptyTurn(provider, true);
  await caller(300, INTERRUPTION, 300);
}

function expectUnconfirmed({ api, providers }: Call) {
  expect(api.acks).toEqual([]);
  expect(api.decisions).toEqual([]);
  // No isolated decision was opened, so nothing could accept an answer.
  expect(providers).toHaveLength(1);
}

/** The caller's answer after a completed readback reaches the API once. */
async function confirmInIsolation({ api, caller, providers }: Call) {
  await caller(600, TONE);
  await caller(400);
  expect(providers).toHaveLength(2);
  expect(api.decisions).toEqual([]);
  const isolated = providers[1]!;
  isolated.open();
  await vi.advanceTimersByTimeAsync(0);
  callTool(isolated, "decision", "respond_to_confirmation", {
    proposal_ref: PROPOSAL_REF,
    decision: "confirm",
  });
  isolated.message({
    serverContent: { inputTranscription: { text: "好", finished: true } },
  });
  await vi.advanceTimersByTimeAsync(300);
  expect(api.decisions).toEqual([{ decision: "confirm", isolated: true }]);
}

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

describe("empty turns around a long confirmation readback", () => {
  it.each([
    ["an empty turn", false],
    ["an interrupted empty turn", true],
  ] as const)(
    "%s is prompted once, then the prompted model's 26 s readback arms at its marker",
    async (_name, interrupted) => {
      call = startCall(26);
      const { api, caller, carrier, nudges, provider, readbacks } = call;
      await caller(2_000, TONE);
      emptyTurn(provider, interrupted);
      await caller(1_000, TONE);
      await caller(4_000);
      expect(nudges()).toBe(1);

      present(provider, "present-1");
      await caller(12_000);
      emptyTurn(provider, interrupted);
      await caller(13_000);
      expect(carrier.markers).toBe(0);
      expect(readbacks()).toEqual([]);
      expectUnconfirmed(call);

      await caller(1_600);
      expect(carrier.markers).toBe(1);
      expect(readbacks()).toEqual(["completed"]);
      expect(api.acks).toEqual([1]);
      expect(nudges()).toBe(1);
      await confirmInIsolation(call);
      expect(nudges()).toBe(1);
    },
  );

  it("empty turns during the slowest synthesis and the longest playout neither prompt nor stop it arming", async () => {
    call = startCall(30, 14_900);
    const { api, caller, nudges, provider, readbacks } = call;
    present(provider, "present-1");
    await caller(8_000);
    emptyTurn(provider);
    await caller(30_000);
    emptyTurn(provider, true);
    await caller(6_000);
    expect(readbacks()).toEqual([]);
    expectUnconfirmed(call);

    await caller(1_600);
    expect(readbacks()).toEqual(["completed"]);
    // After 8 s of silence the caller was asked to wait. The second attempt
    // took over the first synthesis (VOICE-SILENT-CALL-GUARD-20261224).
    expect(api.presents).toBe(2);
    expect(api.acks).toEqual([2]);
    expect(nudges()).toBe(0);
    await confirmInIsolation(call);
  });

  it("a marker that misses the deadline never arms, and the caller's next unanswered turn is prompted", async () => {
    call = startCall(26);
    const { caller, carrier, nudges, provider, readbacks } = call;
    carrier.holdMarkers = true;
    present(provider, "present-1");
    await caller(12_000);
    emptyTurn(provider);
    await caller(40_000);
    expect(readbacks()).toEqual([]);
    expect(nudges()).toBe(0);
    // The marker is 8 s late, so the summary is already played once more.
    expect(call.api.presents).toBe(2);

    // A late marker of the first attempt completes nothing.
    carrier.releaseMarkers();
    expect(carrier.markers).toBe(1);
    expectUnconfirmed(call);
    await bargeInWithEmptyTurn(call);
    await caller(4_000);
    expect(nudges()).toBe(1);
    expect(readbacks()).toEqual(["interrupted"]);
    expectUnconfirmed(call);
  });

  it("a barge-in answered by an empty turn is prompted, and only the replayed readback arms", async () => {
    call = startCall(26);
    const { api, caller, carrier, nudges, provider, readbacks } = call;
    present(provider, "present-1");
    await caller(12_000);
    expect(readbacks()).toEqual([]);
    await bargeInWithEmptyTurn(call);
    await caller(4_000);
    expect(readbacks()).toEqual(["interrupted"]);
    expect(nudges()).toBe(1);
    expectUnconfirmed(call);

    present(provider, "present-2");
    await caller(25_000);
    expect(carrier.markers).toBe(0);
    expectUnconfirmed(call);
    await caller(1_600);
    expect(api.presents).toBe(2);
    expect(carrier.markers).toBe(1);
    expect(readbacks()).toEqual(["interrupted", "completed"]);
    expect(api.acks).toEqual([2]);
    await confirmInIsolation(call);
    expect(nudges()).toBe(1);
  });

  it.each(["an empty turn during playout", "a prompt still pending"])(
    "a hangup with %s never prompts, arms or accepts an answer",
    async (reason) => {
      call = startCall(26);
      const { caller, nudges, provider, readbacks, route } = call;
      present(provider, "present-1");
      await caller(12_000);
      // Still waiting for the marker, so the hangup is what ends it.
      expect(readbacks()).toEqual([]);
      if (reason === "a prompt still pending") {
        await bargeInWithEmptyTurn(call);
        await caller(1_000);
      } else emptyTurn(provider);
      route.close();
      await caller(60_000);
      expect(nudges()).toBe(0);
      expect(readbacks()).not.toContain("completed");
      expectUnconfirmed(call);
    },
  );
});
