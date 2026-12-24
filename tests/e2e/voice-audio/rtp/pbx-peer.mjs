// Answers one call on the isolated PBX as the media worker would: the worker's
// ExternalMedia commands, voice gate and barge-in rule, with fixed playbacks
// instead of a model.
import { randomUUID } from "node:crypto";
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
// Longer than any pause inside the corpus utterances in use.
const TURN_END_FRAMES = 15;
const WAIT_MS = 15_000;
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

export const nowUs = () =>
  Math.round((performance.timeOrigin + performance.now()) * 1000);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
 * Checks the greeting of the pinned Asterisk 22.12.0. This peer reads the fields
 * itself, so it does not exercise the worker's own parser, which accepts only
 * the 22.12.0 greeting.
 */
function checkMediaStart(text, connectionId) {
  const [event, ...pairs] = text.trim().split(" ");
  const fields = Object.fromEntries(
    pairs.map((pair) => {
      const colon = pair.indexOf(":");
      return [pair.slice(0, colon), pair.slice(colon + 1)];
    }),
  );
  const problems = externalMedia.validateMediaStartAgainstCarrierContract({
    format: fields.format,
    optimalFrameSize: Number(fields.optimal_frame_size),
    ptimeMs: Number(fields.ptime),
  });
  if (
    event !== externalMedia.MEDIA_START ||
    fields.connection_id !== connectionId ||
    fields.format !== "ulaw" ||
    fields.ptime !== "20" ||
    fields.optimal_frame_size !== String(FRAME_BYTES) ||
    problems.length > 0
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
    // Do so here too, or the first barge-in would time the compiler.
    const [warmup] = playbackFrames("warmup", 1);
    for (const frame of playbackFrames("reference", OLD_FRAMES)) {
      this.#gate.recordSent(frame);
    }
    for (let run = 0; run < 10; run += 1) this.#gate.assess(warmup);
    this.#gate.startPlayback();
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
        this.#gate.startPlayback();
        this.#phase = "interrupted";
      } else if (this.#phase === "interrupted" && turnEnded) {
        this.#play("new", NEW_FRAMES);
      }
    }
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
    this.#gate.startPlayback();
    const frames = playbackFrames(playback.id, playback.frames);
    for (let start = 0; start < frames.length; start += MARK_EVERY) {
      const chunk = frames.slice(start, start + MARK_EVERY);
      for (const frame of chunk) this.#gate.recordSent(frame);
      this.#media.send(Buffer.concat(chunk));
      const mark = randomUUID();
      this.#marks.set(mark, { playback, lastFrame: start + chunk.length - 1 });
      this.#media.send(`MARK_MEDIA ${mark}`);
    }
  }

  #onMediaEvent(text, atUs) {
    const [event, id] = text.trim().split(" ");
    if (event !== "MEDIA_MARK_PROCESSED") return;
    const { playback, lastFrame } = this.#marks.get(id.replace(/^\w+:/, ""));
    playback.marks.push({ lastFrame, atUs });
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
    for (let read = 0; read < 6; read += 1) {
      const beforeUs = nowUs();
      const values = await this.#ari(
        "GET",
        `channels/${this.#ids.caller}/rtp_statistics`,
      );
      this.#record.statistics.push({
        beforeUs,
        afterUs: nowUs(),
        ...Object.fromEntries(STATISTICS.map((key) => [key, values[key]])),
      });
      await sleep(7);
    }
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
