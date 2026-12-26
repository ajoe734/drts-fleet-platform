// Answers one call on the isolated PBX as the media worker would: the worker's
// ExternalMedia commands, voice gate and barge-in rule, with fixed playbacks
// instead of a model.
import { randomUUID } from "node:crypto";
import { pcm16LeToUlaw } from "../sip-to-llm-sim/audio-synth.mjs";
import { createSpeechGate, externalMedia } from "./production-voice.mjs";
import {
  FRAME_BYTES,
  NEW_FRAMES,
  OLD_FRAMES,
  playbackFrames,
} from "./pbx-scenarios.mjs";

const ADDRESS = "127.0.0.1:18088";
const APPLICATION = "media-spike";
const MARK_EVERY = 10;
// Keep only the just-completed chunk plus the chunk currently playing (400 ms)
// in the synchronous echo reference: >2.5x the worst-case delay-jitter RTT +
// bridge + acoustic reflection, without stalling or forcing the long-readback
// fallback with unplayed future frames.
export const ECHO_WINDOW_FRAMES = 2 * MARK_EVERY;
// Longer than any pause inside the corpus utterances in use.
const TURN_END_FRAMES = 15;
const WAIT_MS = 20_000;
const MIN_STATISTICS_READS = 6;
const MAX_STATISTICS_READS = 24;
const MIN_FAST_STATISTICS_READS = 3;
const FAST_STATISTICS_READ_US = 10_000;
const STATISTICS = [
  "local_ssrc",
  "remote_ssrc",
  "txcount",
  "rxcount",
  "txploss",
  "rxploss",
  "txjitter",
  "rxjitter",
];

let speechGateWarmedUp = false;

export const nowUs = () =>
  Math.round((performance.timeOrigin + performance.now()) * 1000);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Returns the causal `[start, end)` slice of playback frames currently
 * eligible to echo back: before the first mark only chunk 0 is in playout;
 * after a mark completes, the just-completed chunk and the next chunk are kept.
 */
export function echoWindowRange(
  lastMarkedFrame,
  totalFrames,
  markEvery = MARK_EVERY,
) {
  if (totalFrames <= 0) return { start: 0, end: 0 };
  if (lastMarkedFrame < 0) {
    return { start: 0, end: Math.min(totalFrames, markEvery) };
  }
  return {
    start: Math.max(0, lastMarkedFrame + 1 - markEvery),
    end: Math.min(totalFrames, lastMarkedFrame + 1 + markEvery),
  };
}

/**
 * Builds deterministic `Buffer` probes matching `#onAudio`'s frame type so V8
 * optimizes the short-window speech, reflection-candidate, and exact-echo paths
 * before a live call arrives.
 */
export function createWarmupProbes(referenceFrames, seedOffset = 0) {
  const synth = (sampleAt) => {
    const pcm = Buffer.alloc(FRAME_BYTES * 2);
    for (let i = 0; i < FRAME_BYTES; i += 1) {
      const sample = Math.max(-32768, Math.min(32767, Math.round(sampleAt(i))));
      pcm.writeInt16LE(sample, i * 2);
    }
    return Buffer.from(pcm16LeToUlaw(pcm)).subarray(0, FRAME_BYTES);
  };
  const formant = synth((i) => {
    const env = Math.sin((Math.PI * i) / FRAME_BYTES);
    return (
      env *
      (4500 * Math.sin((2 * Math.PI * 135 * i) / 8000) +
        3200 * Math.sin((2 * Math.PI * 270 * i) / 8000) +
        1800 * Math.sin((2 * Math.PI * 540 * i) / 8000))
    );
  });
  let seed = 17 + seedOffset;
  const noisyVoiced = synth((i) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return (
      3000 * Math.sin((2 * Math.PI * 190 * i) / 8000) +
      (seed / 2_147_483_647 - 0.5) * 3500
    );
  });
  const refCopy = Buffer.from(
    referenceFrames[Math.floor(referenceFrames.length / 2)],
  ).subarray(0, FRAME_BYTES);
  return [formant, noisyVoiced, refCopy];
}

/** Warms up V8 once per Node process against multiple short-window references
 * so TurboFan compiles the speech, reflection, and echo paths before call #0. */
export function warmUpSpeechGate(gate) {
  if (speechGateWarmedUp) return;
  for (let cycle = 0; cycle < 4; cycle += 1) {
    const reference = playbackFrames(
      `warmup-reference-${cycle}`,
      ECHO_WINDOW_FRAMES,
    );
    gate.startPlayback();
    for (const frame of reference) gate.recordSent(frame);
    const probes = createWarmupProbes(reference, cycle * 13);
    for (let run = 0; run < 6; run += 1) {
      for (const probe of probes) gate.assess(probe);
    }
  }
  gate.startPlayback();
  speechGateWarmedUp = true;
}

/**
 * Samples RTP statistics repeatedly so that at least one read is fast enough
 * to land cleanly between 20 ms packets even under host CPU contention.
 */
export async function collectStatistics(
  readOnce,
  {
    sleepFn = sleep,
    now = nowUs,
    minReads = MIN_STATISTICS_READS,
    maxReads = MAX_STATISTICS_READS,
    minFastReads = MIN_FAST_STATISTICS_READS,
    fastReadUs = FAST_STATISTICS_READ_US,
    intervalMs = 7,
  } = {},
) {
  const samples = [];
  let fastReads = 0;
  for (let read = 0; read < maxReads; read += 1) {
    const beforeUs = now();
    const values = await readOnce();
    const afterUs = now();
    samples.push({
      beforeUs,
      afterUs,
      ...Object.fromEntries(STATISTICS.map((key) => [key, values[key]])),
    });
    if (afterUs - beforeUs < fastReadUs) fastReads += 1;
    if (samples.length >= minReads && fastReads >= minFastReads) break;
    if (read + 1 < maxReads) await sleepFn(intervalMs);
  }
  return samples;
}

async function until(name, test, waitMs = WAIT_MS) {
  const deadline = performance.now() + waitMs;
  for (;;) {
    const value = await test();
    if (value) return value;
    if (performance.now() >= deadline) throw new Error(`peer_timeout:${name}`);
    await sleep(10);
  }
}

function open(url, options) {
  const socket = new WebSocket(url, options);
  socket.binaryType = "arraybuffer";
  return socket;
}

const opened = (socket) =>
  new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("close", () => reject(new Error("peer_socket")), {
      once: true,
    });
  });

/**
 * Checks the greeting of the pinned Asterisk 22.12.0 with the worker's own
 * parser, then applies the carrier contract and this peer's fixed profile.
 */
export function checkMediaStart(text, connectionId) {
  const parsed = externalMedia.parseMediaStartFrame(text);
  if (
    !parsed ||
    parsed.connectionId !== connectionId ||
    parsed.format !== "ulaw" ||
    parsed.ptimeMs !== 20 ||
    parsed.optimalFrameSize !== FRAME_BYTES ||
    externalMedia.validateMediaStartAgainstCarrierContract(parsed).length > 0
  ) {
    throw new Error("peer_unexpected_media_start");
  }
}

export class PbxPeer {
  #authorization;
  #options;
  #events = [];
  #sockets = [];
  #media;
  #ids = { bridge: randomUUID(), media: randomUUID() };
  #gate = createSpeechGate();
  #phase = "listening";
  #heard = false;
  #speaking = false;
  #quietFrames = 0;
  #marks = new Map();
  #activePlayback = null;
  #failure;
  #ingress = [];
  #record = { playbacks: [], onsets: [], statistics: [] };

  constructor({
    password,
    bridgeType,
    speaks = true,
    flushes = true,
    callerSound,
  }) {
    this.#authorization = `Basic ${Buffer.from(`${APPLICATION}:${password}`).toString("base64")}`;
    this.#options = { bridgeType, speaks, flushes, callerSound };
  }

  async #ari(method, path, query = {}) {
    const response = await fetch(
      `http://${ADDRESS}/ari/${path}?${new URLSearchParams(query)}`,
      { method, headers: { Authorization: this.#authorization } },
    );
    const body = await response.text();
    if (response.status === 404) return undefined;
    if (!response.ok) {
      throw new Error(`ari_${method}_${path.split("/")[0]}_${response.status}`);
    }
    return body ? JSON.parse(body) : {};
  }

  #event(type, channelId) {
    return this.#events.find(
      (event) =>
        event.type === type &&
        (channelId === undefined || event.channel?.id === channelId),
    );
  }

  /** Subscribes to the PBX. The UA may call once this settles. */
  async listen() {
    // A worker that has taken calls already runs this check as compiled code.
    // Warm up once per process on the short window and voiced/echo shapes.
    warmUpSpeechGate(this.#gate);
    // As the worker does. Otherwise the PBX drops the call's events at
    // StasisEnd, before ChannelDestroyed.
    const events = open(
      `ws://${ADDRESS}/ari/events?app=${APPLICATION}&subscribeAll=true`,
      { headers: { Authorization: this.#authorization } },
    );
    this.#sockets.push(events);
    events.addEventListener("message", ({ data }) =>
      this.#events.push(JSON.parse(data)),
    );
    await opened(events);
    await until("application", () =>
      this.#ari("GET", `applications/${APPLICATION}`),
    );
  }

  /** Bridges the UA's call to ExternalMedia, then answers it. */
  async answer() {
    const { channel } = await until("call", () =>
      this.#events.find(
        ({ type, args }) => type === "StasisStart" && args?.[0] === "caller",
      ),
    );
    const { bridge, media } = this.#ids;
    this.#ids.caller = channel.id;
    this.#record.sipCallId = channel.protocol_id;
    const created = await this.#ari("POST", "bridges", {
      bridgeId: bridge,
      type: this.#options.bridgeType,
    });
    this.#record.bridge = {
      type: this.#options.bridgeType,
      technology: created.technology,
    };
    await this.#ari("POST", "channels/externalMedia", {
      channelId: media,
      app: APPLICATION,
      format: "ulaw",
      encapsulation: "none",
      transport: "websocket",
      connection_type: "server",
      external_host: "INCOMING",
    });
    const { value } = await this.#ari("GET", `channels/${media}/variable`, {
      variable: externalMedia.MEDIA_WEBSOCKET_CONNECTION_ID_VAR,
    });
    this.#media = open(
      `ws://${ADDRESS}/media/${encodeURIComponent(value)}`,
      "media",
    );
    this.#sockets.push(this.#media);
    let start;
    this.#media.addEventListener("message", ({ data }) => {
      const atUs = nowUs();
      try {
        if (typeof data !== "string") this.#onAudio(Buffer.from(data), atUs);
        else if (!start) start = data;
        else this.#onMediaEvent(data, atUs);
      } catch (error) {
        this.#failure ??= error;
      }
    });
    await opened(this.#media);
    this.#record.mediaStart = await until("media_start", () => start);
    checkMediaStart(this.#record.mediaStart, value);
    await until("media_stasis", () => this.#event("StasisStart", media));
    await this.#ari("POST", `bridges/${bridge}/addChannel`, {
      channel: `${channel.id},${media}`,
    });
    this.#record.bridge.technology = (
      await this.#ari("GET", `bridges/${bridge}`)
    ).technology;
    await this.#ari("POST", `channels/${channel.id}/answer`);
    if (this.#options.callerSound) {
      // The pinned PBX has no announcer channel to play into a bridge. This
      // sends the file straight to the worker's leg.
      await this.#ari("POST", `channels/${media}/play`, {
        media: `sound:${this.#options.callerSound}`,
      });
    }
  }

  #onAudio(bytes, atUs) {
    if (bytes.length % FRAME_BYTES) throw new Error("peer_partial_frame");
    for (let start = 0; start < bytes.length; start += FRAME_BYTES) {
      const payload = bytes.subarray(start, start + FRAME_BYTES);
      this.#ingress.push(payload);
      const { speechCandidate, likelyEcho } = this.#gate.assess(payload);
      const speaking = speechCandidate && !likelyEcho;
      const onset = speaking && !this.#speaking;
      this.#speaking = speaking;
      this.#heard ||= speaking;
      this.#quietFrames = speaking ? 0 : this.#quietFrames + 1;
      const turnEnded = this.#heard && this.#quietFrames >= TURN_END_FRAMES;
      if (this.#phase === "listening" && turnEnded) {
        this.#play("old", OLD_FRAMES);
      } else if (this.#phase === "old" && onset) {
        if (this.#options.flushes) {
          this.#media.send(externalMedia.buildFlushMediaCommand());
        }
        this.#record.onsets.push({ atUs, decidedUs: nowUs() });
        // The worker stops comparing with a playback it has interrupted.
        this.#activePlayback = null;
        this.#gate.startPlayback();
        this.#phase = "interrupted";
      } else if (this.#phase === "interrupted" && turnEnded) {
        this.#play("new", NEW_FRAMES);
      }
    }
  }

  #loadEchoWindow(frames, lastMarkedFrame) {
    this.#gate.startPlayback();
    const { start, end } = echoWindowRange(
      lastMarkedFrame,
      frames.length,
      MARK_EVERY,
    );
    for (let i = start; i < end; i += 1) this.#gate.recordSent(frames[i]);
  }

  #play(phase, count) {
    this.#phase = phase;
    const playback = {
      id: randomUUID(),
      generation: this.#record.playbacks.length + 1,
      frames: this.#options.speaks ? count : 0,
      sentUs: nowUs(),
      marks: [],
    };
    this.#record.playbacks.push(playback);
    const frames = playbackFrames(playback.id, playback.frames);
    if (frames.length > 0) {
      this.#activePlayback = { playback, frames };
      this.#loadEchoWindow(frames, -1);
    } else {
      this.#activePlayback = null;
      this.#gate.startPlayback();
    }
    for (let start = 0; start < frames.length; start += MARK_EVERY) {
      const chunk = frames.slice(start, start + MARK_EVERY);
      this.#media.send(Buffer.concat(chunk));
      const mark = randomUUID();
      this.#marks.set(mark, { playback, lastFrame: start + chunk.length - 1 });
      this.#media.send(`MARK_MEDIA ${mark}`);
    }
  }

  #onMediaEvent(text, atUs) {
    const [event, id] = text.trim().split(" ");
    if (event !== "MEDIA_MARK_PROCESSED") return;
    const entry = this.#marks.get(id.replace(/^\w+:/, ""));
    if (!entry) return;
    const { playback, lastFrame } = entry;
    playback.marks.push({ lastFrame, atUs });
    if (this.#activePlayback?.playback === playback) {
      this.#loadEchoWindow(this.#activePlayback.frames, lastFrame);
    }
  }

  /** Settles when the new playback has left the PBX's queue. */
  async finished() {
    await until("playback", () => {
      if (this.#failure) throw this.#failure;
      const playback = this.#record.playbacks[1];
      return (
        playback &&
        (!playback.frames ||
          playback.marks.some(
            ({ lastFrame }) => lastFrame === playback.frames - 1,
          ))
      );
    });
  }

  /** Reads the PBX's own RTP counters, several times so that at least one read
   * falls between two packets. */
  async readStatistics() {
    const samples = await collectStatistics(() =>
      this.#ari("GET", `channels/${this.#ids.caller}/rtp_statistics`),
    );
    this.#record.statistics.push(...samples);
  }

  /** Waits for the UA's hangup, removes what the peer made, and proves that the
   * PBX holds no channel or bridge any more. */
  async close() {
    const { caller, media, bridge } = this.#ids;
    try {
      if (caller) {
        await until("caller_end", () =>
          this.#event("ChannelDestroyed", caller),
        );
      }
    } finally {
      await this.#ari("DELETE", `channels/${media}`);
      await this.#ari("DELETE", `bridges/${bridge}`);
      await until("cleanup", async () => {
        const left = await Promise.all(
          ["channels", "bridges"].map((kind) => this.#ari("GET", kind)),
        );
        return left.every((list) => list.length === 0);
      });
      for (const socket of this.#sockets) socket.close();
    }
    const at = (type, channelId) =>
      Date.parse(
        this.#event(type, channelId)?.timestamp.replace(/(\d\d)$/u, ":$1"),
      );
    return {
      ...this.#record,
      channelId: caller,
      externalMediaId: media,
      bridgeId: bridge,
      ari: {
        channelStarted: at("StasisStart", caller),
        bridgeJoined: at("ChannelEnteredBridge", caller),
        externalMediaStarted: at("StasisStart", media),
        channelEnded: at("ChannelDestroyed", caller),
      },
      ingress: Buffer.concat(this.#ingress),
    };
  }
}
