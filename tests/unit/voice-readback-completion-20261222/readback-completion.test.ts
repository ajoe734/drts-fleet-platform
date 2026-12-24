import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceToolExecutionResult } from "@drts/contracts";
import { muLawToPcm16 } from "../../../apps/voice-media-worker/src/media/audio-codec";
import { AriHttpClient } from "../../../apps/voice-media-worker/src/pbx/ari-http-client";
import { PbxGateway } from "../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import type {
  PbxWebSocketEvent,
  PbxWebSocketLike,
} from "../../../apps/voice-media-worker/src/pbx/pbx-websocket-transport";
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
import { attachNativeVoiceCallBridge } from "../../../apps/voice-media-worker/src/server/native-voice-route";
import type { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";
// @ts-expect-error -- untyped harness module
import { AriLoopbackProtocolCore } from "../../../tools/voice-d2-live-provider/ari-loopback-leg.mjs";
import {
  makeSpeechMuLawFrame,
  makeValidAsteriskWav,
} from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";

const SESSION = "readback-completion-session";
const PROPOSAL_REF = "prop_readback_completion";
const CONFIRMATION_ID = "conf_readback_completion";
const FRAME_MS = 20;
const SILENCE = new Uint8Array(160).fill(0xff);
const USERNAME = "synthetic-user";
const PASSWORD = "synthetic-pass";
const APP = "synthetic-app";
const TRUNK = "synthetic-trunk";

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** In-memory socket. Both ends are production or loopback code; only the TCP
 * connection between them is replaced. */
class Socket implements PbxWebSocketLike, NativeVoiceTransportLike {
  readonly sent: any[] = [];
  private readonly listeners = new Map<string, (event: any) => void>();
  constructor(private readonly onSend?: (data: string | Uint8Array) => void) {}
  addEventListener(
    type: string,
    listener: (event: PbxWebSocketEvent & NativeVoiceTransportEvent) => void,
  ) {
    this.listeners.set(type, listener);
  }
  send(data: string | Uint8Array) {
    if (this.onSend) this.onSend(data);
    else this.sent.push(JSON.parse(data.toString()));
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

interface Options {
  readbackSeconds: number;
  synthesisMs?: number;
  /** As in full-booking: the harness's own RTP clock drains the queue. */
  externalPacing?: boolean;
}

async function startCall({
  readbackSeconds,
  synthesisMs = 0,
  externalPacing = false,
}: Options) {
  const core = new AriLoopbackProtocolCore({
    ariUsername: USERNAME,
    ariPassword: PASSWORD,
    stasisAppName: APP,
    carrierEndpointName: TRUNK,
    externalPlaybackPacing: externalPacing,
  });
  const textToPbx: string[] = [];
  let connectionId = "";
  let unplayed = 0;
  const pacer = externalPacing
    ? setInterval(() => {
        if (unplayed === 0) return;
        unplayed--;
        core.drainExternalPlaybackFrame(connectionId);
      }, FRAME_MS)
    : undefined;

  const gateway = new PbxGateway(
    {
      stasisAppName: APP,
      carrierEndpointName: TRUNK,
      negotiatedFormat: "ulaw",
      ariHttpBaseUrl: "http://ari.invalid",
      ariWsBaseUrl: "ws://ari.invalid",
      ariUsername: USERNAME,
      ariPassword: PASSWORD,
    },
    new AriHttpClient({
      baseUrl: "http://ari.invalid",
      ariUsername: USERNAME,
      ariPassword: PASSWORD,
      fetchImpl: (async (url: URL, init: RequestInit) => {
        const { status, body } = core.handleAriHttpRequest({
          method: init.method ?? "GET",
          path: url.pathname,
          query: Object.fromEntries(url.searchParams),
          authHeader: (init.headers as Record<string, string>).authorization,
        });
        return {
          ok: status < 300,
          status,
          json: async () => body,
          text: async () => JSON.stringify(body),
        };
      }) as unknown as typeof fetch,
    }),
    {
      admitCall: async () => ({
        sessionId: SESSION,
        callAuthorityToken: "authority",
        lineCapability: { token: "line" } as never,
      }),
    },
    (url) => {
      connectionId = new URL(url).pathname.split("/").at(-1)!;
      const socket = new Socket((data) => {
        if (typeof data === "string") {
          textToPbx.push(data);
          if (data === "FLUSH_MEDIA") unplayed = 0;
        } else unplayed++;
        core.handleWorkerMediaFrame(connectionId, data);
      });
      core.mediaSockets.set(connectionId, {
        closed: false,
        sendText: (data: string) => socket.fire("message", { data }),
        sendBinary: (chunk: Uint8Array) =>
          socket.fire("message", { data: chunk.slice().buffer }),
      });
      setTimeout(() => {
        socket.fire("open");
        socket.fire("message", {
          data: core.buildMediaStartGreeting(connectionId),
        });
      }, 1);
      return socket;
    },
    () => {
      const socket = new Socket(() => undefined);
      core.eventListeners.add((data: string) =>
        socket.fire("message", { data }),
      );
      setTimeout(() => socket.fire("open"), 1);
      return socket;
    },
  );

  // Records the API's own state so the test reads the outcome, not a mock.
  const api = {
    confirmation: "absent",
    presents: 0,
    acks: [] as { playbackSequence: number; playbackGeneration: number }[],
    decisions: [] as string[],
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
      { toolCall }: { toolCall: { name: string; args: any } },
    ) => {
      let data: Record<string, unknown> = {};
      if (toolCall.name === "present_confirmation") {
        api.presents++;
        api.confirmation = "readback_playing";
        data = {
          proposal_ref: PROPOSAL_REF,
          confirmation_id: CONFIRMATION_ID,
          authoritative_readback: "請確認行程摘要",
          expires_at: new Date(Date.now() + 600_000).toISOString(),
        };
      } else if (toolCall.name === "respond_to_confirmation")
        api.decisions.push(toolCall.args.decision);
      return {
        tool: toolCall.name,
        outcome: "ok",
        data,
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
      api.acks.push(input);
      api.confirmation = "awaiting_answer";
      return { armed: true, confirmationId, ...input };
    },
  } as unknown as VoiceApiClient;

  const providers: Socket[] = [];
  // Separates "never returned" from "returned false".
  const playback = { settled: undefined as boolean | undefined, aborted: "" };
  const play = createNativeConfirmationReadbackPlayer({
    voiceApiClient: client,
    playAudio: createPbxConfirmationReadbackAudioPlayer(gateway, async () => {
      if (synthesisMs) await wait(synthesisMs);
      return readbackWav(readbackSeconds);
    }),
  });
  const bridge = attachNativeVoiceCallBridge(gateway, {
    decision: { enabled: true, reason: "" },
    createDuplexSession: () =>
      new GeminiLiveDuplexSession(
        () => {
          const socket = new Socket();
          providers.push(socket);
          return socket;
        },
        {
          url: "wss://fixture.invalid",
          headers: {},
          model: "models/test",
          voice: "Aoede",
        },
      ),
    executeToolCall: createNativeToolCallExecutor(client),
    playConfirmationReadback: async (session, result, signal, meta) => {
      signal.addEventListener("abort", () => {
        playback.aborted ||= signal.reason?.name ?? String(signal.reason);
      });
      const completed = await play(session, result, signal, meta);
      playback.settled = completed;
      return completed;
    },
  });

  gateway.start();
  await vi.advanceTimersByTimeAsync(5);
  const { channelId } = core.triggerSyntheticInboundCall({ dnis: "19000" });
  await vi.advanceTimersByTimeAsync(20);
  expect(bridge.get(SESSION)).toBeDefined();
  const provider = providers[0]!;
  provider.fire("open");
  provider.message({ setupComplete: {} });
  await vi.advanceTimersByTimeAsync(0);

  return {
    api,
    core,
    gateway,
    playback,
    provider,
    providers,
    textToPbx,
    markers: () =>
      core.getMediaAudioSummary(connectionId).buffering_markers_count as number,
    outboundFrames: () =>
      core.getMediaAudioSummary(connectionId).outbound_frames as number,
    toWorker: (text: string) =>
      core.mediaSockets.get(connectionId).sendText(text),
    hangup: () => core.hangupSyntheticCall(channelId),
    /** The caller leg never stops: 20 ms packets on the playout clock. */
    async caller(ms: number, audio: Uint8Array = SILENCE) {
      for (let elapsed = 0; elapsed < ms; elapsed += FRAME_MS) {
        const offset = (elapsed * 8) % audio.length;
        core.mediaSockets
          .get(connectionId)
          .sendBinary(audio.slice(offset, offset + 160));
        await vi.advanceTimersByTimeAsync(FRAME_MS);
      }
    },
    stop() {
      clearInterval(pacer);
      bridge.close();
      gateway.stop();
      core.closeMediaConnection(connectionId);
    },
  };
}

function callTool(wire: Socket, id: string, name: string, args: object) {
  wire.message({ toolCall: { functionCalls: [{ id, name, args }] } });
  wire.message({ serverContent: { turnComplete: true } });
}
const present = (wire: Socket, id: string) =>
  callTool(wire, id, "present_confirmation", { proposal_ref: PROPOSAL_REF });

function speak(wire: Socket) {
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
      turnComplete: true,
    },
  });
}

const toolReplies = (wire: Socket, id: string) =>
  wire.sent
    .flatMap(({ toolResponse }) => toolResponse?.functionResponses ?? [])
    .filter((reply) => reply.id === id);
const readbackEvents = (wire: Socket) =>
  wire.sent.flatMap(
    ({ clientContent }) =>
      /confirmation_readback_(completed|interrupted)/.exec(
        clientContent?.turns[0].parts[0].text ?? "",
      )?.[1] ?? [],
  );

let call: Awaited<ReturnType<typeof startCall>> | undefined;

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
  call?.stop();
  call = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("a readback that played to its end is reported as completed", () => {
  it.each([
    ["the loopback's own clock", false, "reject"],
    ["the harness RTP clock", true, "reject"],
    ["the harness RTP clock", true, "confirm"],
  ] as const)(
    "run 51017955639: 24 s on %s, present repeated at 0.5 s, then the caller's answer (%#)",
    async (_name, externalPacing, decision) => {
      call = await startCall({ readbackSeconds: 24, externalPacing });
      const { api, caller, markers, playback, provider, providers } = call;

      present(provider, "present-1");
      await caller(500);
      expect(api.confirmation).toBe("readback_playing");
      // The PBX sends MEDIA_XOFF at 900 frames and drops audio at 1,000.
      expect(call.outboundFrames()).toBeLessThan(900);
      present(provider, "present-2");
      await caller(20);
      expect(toolReplies(provider, "present-2")).toHaveLength(1);
      expect(JSON.stringify(toolReplies(provider, "present-2"))).toContain(
        "readback_instruction",
      );
      // The receipt's extra model turn: its audio must not reach the caller.
      speak(provider);

      await caller(23_000);
      expect(playback).toEqual({ settled: undefined, aborted: "" });
      expect(call.outboundFrames()).toBe(1_200);
      expect(markers()).toBe(0);
      expect(api.acks).toEqual([]);
      expect(readbackEvents(provider)).toEqual([]);

      await caller(1_200);
      expect(markers()).toBe(1);
      expect(playback).toEqual({ settled: true, aborted: "" });
      expect(api.presents).toBe(1);
      expect(api.acks).toHaveLength(1);
      expect(api.acks[0]!.playbackSequence).toBe(1);
      expect(api.confirmation).toBe("awaiting_answer");
      expect(readbackEvents(provider)).toEqual(["completed"]);

      await caller(600, makeSpeechMuLawFrame());
      await caller(400);
      expect(providers).toHaveLength(2);
      const isolated = providers[1]!;
      isolated.fire("open");
      isolated.message({ setupComplete: {} });
      await vi.advanceTimersByTimeAsync(0);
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
      expect(api.decisions).toEqual([decision]);
    },
  );

  // The caller is asked to wait after 8 s of silence. The second attempt then
  // takes the synthesis of the first one (VOICE-SILENT-CALL-GUARD-20261224).
  it("covers the slowest synthesis the TTS adapter allows plus the longest readback", async () => {
    call = await startCall({ readbackSeconds: 30, synthesisMs: 14_900 });
    present(call.provider, "present-1");
    await call.caller(46_000);
    expect(call.playback).toEqual({
      settled: true,
      aborted: "confirmation_readback_stalled",
    });
    expect(call.api.presents).toBe(2);
    expect(call.api.acks).toHaveLength(1);
    expect(call.markers()).toBe(1);
    expect(call.api.confirmation).toBe("awaiting_answer");
    expect(readbackEvents(call.provider)).toEqual(["completed"]);
  });

  it("ignores a foreign marker and a second fence capture during playback", async () => {
    call = await startCall({ readbackSeconds: 4 });
    const { api, caller, gateway, playback, provider } = call;
    present(provider, "present-1");
    await caller(1_000);
    expect(() => gateway.capturePlaybackFence(SESSION)).toThrow(
      "pbx_playback_boundary_unavailable",
    );
    call.toWorker(
      "MEDIA_BUFFERING_COMPLETED 00000000-0000-4000-8000-000000000000",
    );
    await caller(1_000);
    expect(playback.settled).toBeUndefined();
    expect(api.acks).toEqual([]);
    await caller(2_600);
    expect(playback.settled).toBe(true);
    expect(readbackEvents(provider)).toEqual(["completed"]);
  });
});

// Recorded speech: a steady tone can match part of a long prompt by chance, and
// the echo check then rightly refuses to call it an interruption.
const interruption = new Uint8Array(
  readFileSync(
    "tests/fixtures/voice-audio-e2e/seeds/l01-booking-correction.ulaw",
  ),
);

describe("a readback that was cut short is never reported as completed", () => {
  it("barge-in", async () => {
    call = await startCall({ readbackSeconds: 24 });
    const { api, caller, markers, playback, provider } = call;
    present(provider, "present-1");
    await caller(5_000);
    await caller(600, interruption);
    // From 8 s on, nobody answering the caller is a silent call.
    await caller(7_500);
    expect(call.textToPbx.at(-1)).toBe("FLUSH_MEDIA");
    expect(markers()).toBe(0);
    expect(playback.settled).toBe(false);
    expect(api.acks).toEqual([]);
    expect(api.confirmation).toBe("readback_playing");
    expect(readbackEvents(provider)).toEqual(["interrupted"]);
    expect(api.presents).toBe(1);
  });

  // Not the caller's doing, so it is played once more, under a new
  // confirmation (VOICE-SILENT-CALL-GUARD-20261224).
  it("PBX flush", async () => {
    call = await startCall({ readbackSeconds: 24 });
    const { api, caller, gateway, markers, playback, provider } = call;
    present(provider, "present-1");
    await caller(5_000);
    gateway.flush(SESSION);
    await caller(1_000);
    expect(api.presents).toBe(2);
    await caller(22_000);
    expect(markers()).toBe(0);
    expect(playback.settled).toBe(false);
    expect(api.acks).toEqual([]);
    expect(api.confirmation).toBe("readback_playing");
    expect(readbackEvents(provider)).toEqual([]);
    await caller(2_500);
    expect(markers()).toBe(1);
    expect(api.acks.map(({ playbackSequence }) => playbackSequence)).toEqual([
      2,
    ]);
    expect(readbackEvents(provider)).toEqual(["completed"]);
  });

  it("hangup", async () => {
    call = await startCall({ readbackSeconds: 24 });
    present(call.provider, "present-1");
    await call.caller(5_000);
    call.hangup();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(call.playback.settled).toBe(false);
    expect(call.api.acks).toEqual([]);
    expect(readbackEvents(call.provider)).not.toContain("completed");
  });
});
