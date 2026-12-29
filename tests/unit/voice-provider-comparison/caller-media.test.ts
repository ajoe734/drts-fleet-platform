import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AriLoopbackProtocolCore,
  // @ts-expect-error -- untyped loopback PBX
} from "../../../tools/voice-d2-live-provider/ari-loopback-leg.mjs";
import {
  startCallerMedia,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/caller-media.mjs";

function connect() {
  const core = new AriLoopbackProtocolCore({
    ariUsername: "test",
    ariPassword: "test",
  });
  const { body } = core.handleAriHttpRequest({
    method: "POST",
    path: "/ari/channels/externalMedia",
    authHeader: "Basic " + Buffer.from("test:test").toString("base64"),
  });
  const id = body.channelvars.MEDIA_WEBSOCKET_CONNECTION_ID;
  const sent: { at: number; frame: Buffer }[] = [];
  const socket = Object.assign(new EventEmitter(), {
    sendBinary(frame: Buffer) {
      sent.push({ at: performance.now(), frame });
    },
  });
  core.connectMediaSocket(id, socket);
  const abort = new AbortController();
  const media = startCallerMedia(core, id, {
    quietMs: 100,
    signal: abort.signal,
  });
  return {
    core,
    id,
    sent,
    media,
    socket,
    abort,
    receive: (frame: string | Buffer) => core.handleWorkerMediaFrame(id, frame),
  };
}

describe("comparison caller on the real PBX playback queue", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const silence = Buffer.alloc(160, 0xff);
  const voice = Buffer.alloc(160, 0x80);

  it("uses exactly one 20 ms slot per frame throughout idle, queued playback, speech and idle again", async () => {
    const { media, receive, sent } = connect();
    vi.advanceTimersByTime(40);
    // Both messages arrive at t=40. Drain starts at t=60, with 200 ms
    // followed by 300 ms of audio. Even silence in the queue consumes time.
    receive(Buffer.alloc(1600, 0x80));
    receive(Buffer.alloc(2400, 0xff));
    const speaking = media.speak([voice, voice]);
    expect(() => media.speak([voice])).toThrow("caller_utterance_overlap");
    vi.advanceTimersByTime(619);
    expect(media.isQuiet()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(media.isQuiet()).toBe(true);
    vi.advanceTimersByTime(100);
    await expect(speaking).resolves.toBe(true);
    expect(sent.map(({ at }) => at)).toEqual(
      Array.from({ length: 38 }, (_, i) => (i + 1) * 20),
    );
    expect(
      sent
        .filter(({ frame }) => !frame.equals(silence))
        .map(({ at, frame }) => [at, frame]),
    ).toEqual([
      [660, voice],
      [680, voice],
    ]);
    media.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels the playing and queued portions on FLUSH_MEDIA and rechecks a new prompt during leading silence", async () => {
    const { media, receive, sent } = connect();
    receive(Buffer.alloc(8000, 0x80));
    receive(Buffer.alloc(8000, 0x80));
    const speaking = media.speak([silence, silence, voice]);
    vi.advanceTimersByTime(60);
    receive("FLUSH_MEDIA");
    vi.advanceTimersByTime(120);
    expect(media.isQuiet()).toBe(true);
    receive(Buffer.alloc(800, 0x80));
    vi.advanceTimersByTime(219);
    expect(sent.every(({ frame }) => frame.equals(silence))).toBe(true);
    vi.advanceTimersByTime(21);
    await expect(speaking).resolves.toBe(true);
    expect(
      sent.filter(({ frame }) => frame.equals(voice)).map(({ at }) => at),
    ).toEqual([400]);
    media.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["abort", "close", "hangup"])(
    "stops a pending turn and the idle clock on %s",
    async (reason) => {
      const { media, socket, abort, sent } = connect();
      const speaking = media.speak([voice, voice, voice]);
      vi.advanceTimersByTime(20);
      if (reason === "abort") abort.abort();
      else if (reason === "close") socket.emit("close");
      else media.stop();
      await expect(speaking).resolves.toBe(false);
      vi.advanceTimersByTime(500);
      expect(sent).toHaveLength(1);
      expect(socket.listenerCount("close")).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
