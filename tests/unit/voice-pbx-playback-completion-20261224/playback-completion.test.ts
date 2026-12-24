import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceToolExecutionResult } from "@drts/contracts";
import { AriHttpClient } from "../../../apps/voice-media-worker/src/pbx/ari-http-client";
import { PbxGateway } from "../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import type {
  PbxWebSocketEvent,
  PbxWebSocketLike,
} from "../../../apps/voice-media-worker/src/pbx/pbx-websocket-transport";
import { wavToMuLawCarrierFrames } from "../../../apps/voice-media-worker/src/server/native-booking-output";
import { createPbxConfirmationReadbackAudioPlayer } from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";
// @ts-expect-error -- untyped harness module
import { AriLoopbackProtocolCore } from "../../../tools/voice-d2-live-provider/ari-loopback-leg.mjs";
import { makeValidAsteriskWav } from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";

const SESSION = "playback-completion-session";
const FRAME_BYTES = 160;
const FRAME_MS = 20;
const NETWORK_MS = 1;
const ARI = {
  ariUsername: "synthetic-user",
  ariPassword: "synthetic-pass",
  stasisAppName: "synthetic-app",
  carrierEndpointName: "synthetic-trunk",
};

/** The media leg of Asterisk 22.12.0, written from channels/chan_websocket.c.
 * Messages cross the network as separate event loop tasks, as they do on a
 * real socket. It stands in for the PBX and proves nothing about a real one. */
class PinnedPbx implements PbxWebSocketLike {
  /** L144-L146 */
  static readonly QUEUE_MAX = 1_000;
  static readonly XOFF_LEVEL = 900;
  static readonly XON_LEVEL = 800;

  readonly commands: string[] = [];
  readonly replies: string[] = [];
  readonly played: string[] = [];
  /** Timer ticks that found no audio although more was still to come. */
  gaps = 0;
  ignored = 0;
  longestQueue = 0;
  buffering = false;
  private queue: Array<{ audio?: string; reply?: string }> = [];
  private queued = 0;
  private full = false;
  private readonly listeners = new Map<
    string,
    (event: PbxWebSocketEvent) => void
  >();
  /** Ticks for which nothing reads the channel, so its queue does not move. */
  stalledTicks = 0;
  /** `webchan_read` runs on the channel timer (L638-L649, L1555-L1574). */
  private readonly timer = setInterval(() => this.tick(), FRAME_MS);

  addEventListener(
    type: string,
    listener: (event: PbxWebSocketEvent) => void,
  ): void {
    this.listeners.set(type, listener);
  }

  send(data: string | Uint8Array): void {
    const message = typeof data === "string" ? data : data.slice();
    setTimeout(() => this.receive(message), NETWORK_MS);
  }

  close(): void {
    clearInterval(this.timer);
    this.listeners.get("close")?.({});
  }

  greet(greeting: string): void {
    this.listeners.get("open")?.({});
    this.listeners.get("message")?.({ data: greeting });
  }

  private reply(text: string): void {
    this.replies.push(text);
    setTimeout(
      () => this.listeners.get("message")?.({ data: text }),
      NETWORK_MS,
    );
  }

  private receive(message: string | Uint8Array): void {
    if (typeof message !== "string") {
      // `process_binary_message`, L1028-L1032: ignored without any reply.
      if (this.queued >= PinnedPbx.QUEUE_MAX) {
        this.ignored++;
        return;
      }
      if (message.byteLength !== FRAME_BYTES)
        throw new Error(`unexpected ${message.byteLength} byte frame`);
      this.queue.push({ audio: Buffer.from(message).toString("latin1") });
      this.longestQueue = Math.max(this.longestQueue, ++this.queued);
      // `queue_frame_from_buffer`, L684-L689
      if (!this.full && this.queued >= PinnedPbx.XOFF_LEVEL) {
        this.full = true;
        this.reply("MEDIA_XOFF");
      }
      return;
    }
    this.commands.push(message);
    const [command, id] = message.split(" ");
    if (command === "START_MEDIA_BUFFERING") {
      // L796-L808
      if (this.buffering) {
        this.error(
          "START_MEDIA_BUFFERING can't be called when media buffering is already active.",
        );
      } else this.buffering = true;
    } else if (command === "STOP_MEDIA_BUFFERING") {
      // L810-L848. Whole frames only, so there is never a leftover to queue.
      if (!this.buffering) {
        this.error(
          "STOP_MEDIA_BUFFERING can't be called when media buffering isn't active.",
        );
        return;
      }
      this.buffering = false;
      this.queue.push({ reply: `MEDIA_BUFFERING_COMPLETED ${id}` });
    } else if (command === "FLUSH_MEDIA") {
      // L874-L888. `queue_full` is left for the next tick to clear.
      this.queue = [];
      this.queued = 0;
      this.buffering = false;
    }
  }

  private error(text: string): void {
    this.reply(`ERROR channel_id:1798052089.1 error_text:${text}\n`);
  }

  /** `dequeue_frame`, L493-L572 */
  private tick(): void {
    if (this.stalledTicks > 0) {
      this.stalledTicks--;
      return;
    }
    if (this.full && this.queued < PinnedPbx.XON_LEVEL) {
      this.full = false;
      this.reply("MEDIA_XON");
    }
    let head = this.queue.shift();
    while (head?.reply) {
      this.reply(head.reply);
      head = this.queue.shift();
    }
    if (!head?.audio) {
      if (this.played.length > 0) this.gaps++;
      return;
    }
    this.queued--;
    this.played.push(head.audio);
  }
}

const wire = (frames: readonly Uint8Array[]) =>
  frames.map((frame) => Buffer.from(frame).toString("latin1"));

/** Every 20 ms frame differs from its neighbours, so a missing, repeated or
 * reordered one shows. */
function readbackWav(seconds: number, seed = 1): Uint8Array {
  const samples = seconds * 8_000;
  const wav = makeValidAsteriskWav(samples);
  const view = new DataView(wav.buffer);
  let state = seed;
  for (let i = 0; i < samples; i++) {
    state = (state * 1_103_515_245 + 12_345) & 0x7fffffff;
    view.setInt16(44 + i * 2, (state >> 12) % 20_000, true);
  }
  return wav;
}

function speech(frames: number, value: number): Uint8Array[] {
  return Array.from({ length: frames }, (_, i) =>
    new Uint8Array(FRAME_BYTES).fill(value).fill(i & 0xff, 0, 1),
  );
}

async function answeredCall() {
  const core = new AriLoopbackProtocolCore(ARI);
  let pbx: PinnedPbx | undefined;
  const gateway = new PbxGateway(
    {
      ...ARI,
      negotiatedFormat: "ulaw",
      ariHttpBaseUrl: "http://ari.invalid",
      ariWsBaseUrl: "ws://ari.invalid",
    },
    new AriHttpClient({
      ...ARI,
      baseUrl: "http://ari.invalid",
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
      const connectionId = new URL(url).pathname.split("/").at(-1)!;
      const media = (pbx = new PinnedPbx());
      setTimeout(
        () => media.greet(core.buildMediaStartGreeting(connectionId)),
        NETWORK_MS,
      );
      return media;
    },
    () => {
      const listeners = new Map<string, (event: PbxWebSocketEvent) => void>();
      core.eventListeners.add((data: string) =>
        listeners.get("message")?.({ data }),
      );
      setTimeout(() => listeners.get("open")?.({}), NETWORK_MS);
      return {
        send: () => undefined,
        close: () => undefined,
        addEventListener: (type, listener) =>
          void listeners.set(type, listener),
      };
    },
  );
  const closed: unknown[] = [];
  gateway.on("media.closed", (event) => closed.push(event));
  gateway.start();
  await vi.advanceTimersByTimeAsync(5);
  core.triggerSyntheticInboundCall({ dnis: "19000" });
  await vi.advanceTimersByTimeAsync(20);
  if (!pbx) throw new Error("the worker never opened the media leg");
  const media = pbx;

  /** Starts one readback through the production player. */
  const readback = (seconds: number, seed?: number) => {
    const wav = readbackWav(seconds, seed);
    const cancel = new AbortController();
    const state = {
      cancel,
      expected: wire(wavToMuLawCarrierFrames(wav)!),
      transmitted: 0,
      result: undefined as boolean | undefined,
      playedAtResult: 0,
    };
    void createPbxConfirmationReadbackAudioPlayer(gateway, async () => wav)(
      {
        sessionId: SESSION,
        confirmationId: "conf_playback_completion",
        text: "請確認行程摘要",
        result: {} as VoiceToolExecutionResult,
      },
      cancel.signal,
      () => state.transmitted++,
    ).then((result) => {
      state.result = result;
      state.playedAtResult = media.played.length;
    });
    return state;
  };
  return { gateway, pbx: media, closed, readback };
}

const seconds = (value: number) => vi.advanceTimersByTimeAsync(value * 1_000);

// Up to 75 s of 20 ms ticks run on fake timers, which is slow on a busy machine.
vi.setConfig({ testTimeout: 30_000 });
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("a confirmation readback on the pinned Asterisk 22.12.0 queue", () => {
  it.each([1, 19, 21, 24, 26, 30])(
    "reports a %i second readback played only after the PBX played every frame in order",
    async (length) => {
      const { pbx, readback, closed } = await answeredCall();
      const playing = readback(length);

      await seconds(length - 0.5);
      expect(playing.result).toBeUndefined();
      await seconds(2);

      expect(playing.result).toBe(true);
      expect(playing.expected).toHaveLength(length * 50);
      expect(pbx.played).toEqual(playing.expected);
      expect(playing.playedAtResult).toBe(playing.expected.length);
      expect(playing.transmitted).toBe(playing.expected.length);
      expect(pbx.ignored).toBe(0);
      expect(pbx.longestQueue).toBeLessThan(PinnedPbx.XOFF_LEVEL);
      expect(pbx.replies.filter((text) => !text.includes("COMPLETED"))).toEqual(
        [],
      );
      expect(closed).toEqual([]);
    },
  );

  it("keeps the PBX supplied, so a long readback has no pause in it", async () => {
    const { pbx, readback } = await answeredCall();
    const playing = readback(30);
    await seconds(29.9);
    expect(pbx.gaps).toBe(0);
    expect(playing.result).toBeUndefined();
    await seconds(1);
    expect(playing.result).toBe(true);
  });

  it("starts buffering before it stops it, after the last frame", async () => {
    const { pbx, readback } = await answeredCall();
    const playing = readback(1);
    await seconds(2);
    expect(playing.result).toBe(true);
    expect(pbx.commands).toEqual([
      "START_MEDIA_BUFFERING",
      expect.stringMatching(/^STOP_MEDIA_BUFFERING [0-9a-f-]{36}$/),
    ]);
    expect(pbx.buffering).toBe(false);
  });

  it("confirms two readbacks in a row", async () => {
    const { pbx, readback, closed } = await answeredCall();
    const first = readback(24, 1);
    await seconds(25);
    const second = readback(24, 2);
    await seconds(25);
    expect([first.result, second.result]).toEqual([true, true]);
    expect(pbx.played).toEqual([...first.expected, ...second.expected]);
    expect(pbx.replies.filter((text) => text.startsWith("ERROR"))).toEqual([]);
    expect(pbx.buffering).toBe(false);
    expect(closed).toEqual([]);
  });

  it.each([
    ["while part of it is still held back", 3],
    ["after all of it was handed over", 16],
  ])(
    "fails a readback cut off %s and plays the next one whole",
    async (_when, cutAt) => {
      const { gateway, pbx, readback, closed } = await answeredCall();
      const interrupted = readback(24, 1);
      await seconds(cutAt);
      expect(interrupted.transmitted < interrupted.expected.length).toBe(
        cutAt === 3,
      );
      gateway.flush(SESSION);
      const heard = pbx.played.length;
      await seconds(0.1);
      expect(interrupted.result).toBe(false);
      expect(pbx.played.length - heard).toBeLessThanOrEqual(1);
      expect(pbx.buffering).toBe(false);

      const before = pbx.played.length;
      const again = readback(24, 2);
      await seconds(25);
      expect(again.result).toBe(true);
      expect(pbx.played.slice(before)).toEqual(again.expected);
      expect(pbx.replies.filter((text) => text.startsWith("ERROR"))).toEqual(
        [],
      );
      expect(closed).toEqual([]);
    },
  );

  it("counts speech the PBX is still playing when the readback starts", async () => {
    const { gateway, pbx, readback } = await answeredCall();
    const answer = speech(850, 0x55);
    for (const frame of answer) gateway.sendAudio(SESSION, frame);
    const playing = readback(21);
    await seconds(17 + 22);
    expect(playing.result).toBe(true);
    expect(pbx.ignored).toBe(0);
    expect(pbx.played).toEqual([...wire(answer), ...playing.expected]);
  });

  it("starts a readback at once after a flush cleared the speech ahead of it", async () => {
    const { gateway, pbx, readback } = await answeredCall();
    for (const frame of speech(850, 0x44)) gateway.sendAudio(SESSION, frame);
    await seconds(1);
    gateway.flush(SESSION);
    await seconds(0.1);
    const before = pbx.played.length;
    const playing = readback(1);
    await seconds(1.2);
    expect(playing.result).toBe(true);
    expect(pbx.played.slice(before)).toEqual(playing.expected);
  });

  it("does not hold a readback back for speech that finished long ago", async () => {
    const { gateway, pbx, readback } = await answeredCall();
    for (let turn = 0; turn < 3; turn++) {
      for (const frame of speech(500, 0x40 + turn))
        gateway.sendAudio(SESSION, frame);
      await seconds(11);
    }
    const before = pbx.played.length;
    const playing = readback(1);
    await seconds(1.2);
    expect(playing.result).toBe(true);
    expect(pbx.played.slice(before)).toEqual(playing.expected);
  });

  it("fails a readback the PBX cut short because it was further behind than estimated", async () => {
    const { gateway, pbx, readback, closed } = await answeredCall();
    for (const frame of speech(700, 0x77)) gateway.sendAudio(SESSION, frame);
    pbx.stalledTicks = 750;
    await seconds(15);
    const playing = readback(21);
    await seconds(45);
    expect(pbx.ignored).toBeGreaterThan(0);
    expect(pbx.replies).toContain("MEDIA_XOFF");
    expect(playing.result).toBe(false);
    expect(closed).toEqual([]);

    // The leg itself still works.
    const before = pbx.played.length;
    const again = readback(21, 2);
    await seconds(22);
    expect(again.result).toBe(true);
    expect(pbx.played.slice(before)).toEqual(again.expected);
  });

  it.each([
    ["plays it whole after a pause of", 5, true],
    ["does not vouch for it after a pause of", 12, false],
  ])("%s %i s in the PBX", async (_what, pause, whole) => {
    const { pbx, readback } = await answeredCall();
    const playing = readback(30);
    await seconds(2);
    pbx.stalledTicks = pause * 50;
    await seconds(pause + 30);
    expect(playing.result).toBe(whole);
    expect(pbx.replies.includes("MEDIA_XOFF")).toBe(!whole);
    if (whole) expect(pbx.played).toEqual(playing.expected);
  });

  it("fails a readback whose sender does not wait and outruns the limit", async () => {
    const { gateway, pbx } = await answeredCall();
    const fence = gateway.capturePlaybackFence(SESSION);
    let sent = 0;
    let dropped = 0;
    for (const frame of speech(1_100, 0x66)) {
      gateway.sendAudio(
        SESSION,
        frame,
        () => sent++,
        () => dropped++,
      );
    }
    expect({ sent, dropped }).toEqual({ sent: 1_100, dropped: 0 });
    expect(gateway.isRecordingNoticeCurrent(SESSION, fence)).toBe(false);
    await expect(
      gateway.awaitPlaybackBoundary(
        SESSION,
        fence,
        new AbortController().signal,
      ),
    ).rejects.toThrow("pbx_playback_fence_stale");
    // This is the loss the refusal stands for.
    await seconds(1);
    expect(pbx.ignored).toBeGreaterThan(0);
  });
});

describe("speech outside a readback", () => {
  it.each([
    ["on a fresh leg", async () => undefined],
    [
      "after a readback completed",
      async ({ readback }: Awaited<ReturnType<typeof answeredCall>>) => {
        const playing = readback(24);
        await seconds(25);
        expect(playing.result).toBe(true);
      },
    ],
  ])("is still handed over at once %s", async (_when, prepare) => {
    const call = await answeredCall();
    await prepare(call);
    const { gateway, pbx } = call;
    const before = pbx.played.length;
    const answer = speech(1_000, 0x33);
    let dropped = 0;
    const returned = answer.map((frame) =>
      gateway.sendAudio(SESSION, frame, undefined, () => dropped++),
    );
    expect(returned.filter((status) => status !== undefined)).toEqual([]);
    await seconds(21);
    expect(dropped).toBe(0);
    expect(pbx.played.slice(before)).toEqual(wire(answer));
  });

  it("loses nothing to the limit of a readback that was given up", async () => {
    const { gateway, pbx, readback } = await answeredCall();
    const abandoned = readback(1);
    await vi.advanceTimersByTimeAsync(0);
    abandoned.cancel.abort();
    await seconds(2);
    expect(abandoned.result).toBe(false);

    const second = readback(30);
    await seconds(1);
    second.cancel.abort();
    await seconds(17);
    expect(second.result).toBe(false);

    const before = pbx.played.length;
    const answer = speech(1_000, 0x22);
    let dropped = 0;
    for (const frame of answer)
      gateway.sendAudio(SESSION, frame, undefined, () => dropped++);
    await seconds(25);
    expect(dropped).toBe(0);
    expect(pbx.ignored).toBe(0);
    expect(pbx.played.slice(before).slice(-1_000)).toEqual(wire(answer));
  });
});
