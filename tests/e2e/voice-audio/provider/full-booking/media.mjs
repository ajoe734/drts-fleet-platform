import { randomInt, randomUUID, createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import {
  computeUlawRms,
  encodeWavPcm16,
  ulawToPcm16Le,
} from "../../sip-to-llm-sim/audio-synth.mjs";
import {
  buildSipInvite,
  buildSipAck,
  buildSipBye,
  parseSipMessage,
  extractSdpRtpTarget,
  encodeRtpPacket,
  decodeRtpPacket,
} from "../../sip-to-llm-sim/sip-rtp-ua.mjs";

import { paceReturnAudio } from "./playback.mjs";

const host = "127.0.0.1";
const digest = (data) => createHash("sha256").update(data).digest("hex");
const wav = (bytes) => encodeWavPcm16(ulawToPcm16Le(bytes));

// A real caller's SIP From carries a dialable number; the ARI bridge reads it
// straight through as CALLERID(num)/ani (pbx-sip-ari-bridge.mjs). NANP reserves
// 555-0100..555-0199 for fictional use, so this can never collide with a real
// subscriber, while still matching the admission service's
// `/^\+?\d{8,15}$/` caller-phone shape (VOICE-CALLER-NUMBER-ADMISSION-20261215).
export const SYNTHETIC_CALLER_NUMBER = "+15555550199";
// Synthetic Taiwan review-demo mobile block (+886900000[0-9]{3}) accepted by
// ReviewSmsPort in isolated non-production environments (PAX_REVIEW_DEMO_ENABLED).
// Never assigned to a real subscriber and never written to receipts or logs.
export const SYNTHETIC_REVIEW_CALLER_NUMBER = "+886900000199";

// espeak-ng counts each Mandarin syllable as a word. At 155 it needed 10.2 s
// for the caller's own route sentence, which the caller says in 4.7 s, and a
// summary with the caller's road names on both stops passed the worker's 30 s
// limit. 240 is still slower than the caller (6.5 s for that sentence).
const readbackRate = "240";

// The worker's authoritative readback retains its dedicated local renderer.
// It has no access to caller clips and is never a caller synthesis fallback.
function render(program, args, input) {
  return new Promise((resolve, reject) => {
    const fail = () => reject(Error("readback_synthesis"));
    const child = execFile(
      program,
      args,
      { timeout: 10000, encoding: "buffer", maxBuffer: 8 * 1024 * 1024 },
      (error, bytes) => (error ? fail() : resolve(bytes)),
    );
    child.stdin.on("error", fail);
    child.stdin.end(input);
  });
}

async function speak(text) {
  const pcm = await render(
    "espeak-ng",
    ["-v", "cmn", "-s", readbackRate, "-a", "95", "--stdin", "--stdout"],
    text,
  );
  const bytes = await render(
    "ffmpeg",
    [
      "-loglevel",
      "error",
      "-i",
      "-",
      "-ar",
      "8000",
      "-ac",
      "1",
      "-f",
      "mulaw",
      "-",
    ],
    pcm,
  );
  if (bytes.length < 320 || computeUlawRms(bytes) < 0.01)
    throw Error("readback_synthesis");
  return bytes;
}
export const renderReadback = async (text) => wav(await speak(text));

// The recording notice of this test line, in the format and under the name
// the Worker reads it by. Its digest is part of the published route profile.
export async function writeNotice(directory, render = speak) {
  const spoken = await render("本通電話會錄音。同意請按一。");
  const bytes = Buffer.alloc(Math.ceil(spoken.length / 160) * 160, 0xff);
  spoken.copy(bytes);
  const sha256 = digest(bytes);
  await writeFile(join(directory, sha256 + ".ulaw"), bytes, { mode: 0o600 });
  return { directory, bytes, sha256 };
}

// Gemini does not provide a programmatic duplex readback. Render only the
// authoritative text requested by the worker through its TTS adapter.
// `renders` gets one row for each request: lengths, times and a fixed result,
// never the text. "format" is audio the worker itself would refuse to play.
// `summary` tells the API's summary from the worker's own fixed sentences.
export async function readbackSpeech(
  onWav,
  {
    renders = [],
    now = () => null,
    render = renderReadback,
    summary = () => null,
  } = {},
) {
  const server = createServer(async (req, res) => {
    const row = {
      at_ms: now(),
      done_ms: null,
      chars: null,
      audio_ms: null,
      summary: null,
      result: "request",
    };
    renders.push(row);
    try {
      if (req.method !== "POST" || req.url !== "/synthesize") throw Error();
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const {
        input: { text },
      } = JSON.parse(Buffer.concat(chunks));
      if (typeof text !== "string" || !text) throw Error();
      row.chars = [...text].length;
      const expected = summary();
      if (expected !== null) row.summary = text.trim() === expected.trim();
      row.result = "text_limit";
      if (text.length > 500) throw Error();
      row.result = "synthesis";
      const bytes = await render(text);
      // 16-bit mono at 8 kHz behind a 44-byte header.
      row.audio_ms = Math.round((bytes.length - 44) / 16);
      row.result = "format";
      onWav(bytes, row.summary !== false);
      row.result = "ok";
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ audioContent: bytes.toString("base64") }));
    } catch {
      res.writeHead(400).end();
    } finally {
      row.done_ms = now();
    }
  });
  server.listen(0, host);
  await once(server, "listening");
  return {
    endpoint: `http://${host}:${server.address().port}/synthesize`,
    close() {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

export function capture() {
  const packets = createHash("sha256");
  const chunks = [];
  let audible = 0;
  let playedAt = 0;
  let nextSeq;
  let lost = false;
  return {
    append(packet) {
      const rtp = decodeRtpPacket(packet);
      if (!rtp || rtp.payloadType !== 0) return;
      if (nextSeq != null && rtp.sequenceNumber !== nextSeq) lost = true;
      nextSeq = (rtp.sequenceNumber + 1) & 0xffff;
      packets.update(packet);
      chunks.push(rtp.payload);
      playedAt = Math.max(performance.now(), playedAt) + rtp.payload.length / 8;
      if (computeUlawRms(rtp.payload) >= 0.01) audible++;
    },
    get count() {
      return chunks.length;
    },
    get remainingMs() {
      return Math.max(0, playedAt - performance.now());
    },
    get drained() {
      return performance.now() >= playedAt;
    },
    since(index) {
      return Buffer.concat(chunks.slice(index));
    },
    summary() {
      return {
        packets: chunks.length,
        audible,
        lost,
        rtp_sha256: packets.copy().digest("hex"),
        wav_sha256: digest(wav(Buffer.concat(chunks))),
      };
    },
  };
}

async function exchange(sip, peer, method, message) {
  const signal = AbortSignal.timeout(9000);
  sip.send(message, peer.targetPort, host);
  while (true) {
    const [bytes, remote] = await once(sip, "message", { signal });
    const msg = parseSipMessage(bytes);
    if (
      remote.address === host &&
      remote.port === peer.targetPort &&
      msg.kind === "response" &&
      msg.statusCode >= 200 &&
      msg.headers["call-id"] === peer.callId &&
      msg.headers.cseq === method
    )
      return msg;
  }
}

export async function dial({
  bridge,
  dnis,
  report,
  dialogue,
  onClipSent,
  onReturned,
  now,
  fromUser = SYNTHETIC_CALLER_NUMBER,
}) {
  const sip = createSocket("udp4"),
    audio = createSocket("udp4"),
    outbound = createSocket("udp4");
  const tx = capture(),
    rx = capture();
  let clock, playback;
  try {
    sip.bind(0, host);
    audio.bind(0, host);
    outbound.bind(0, host);
    await Promise.all(
      [sip, audio, outbound].map((socket) => once(socket, "listening")),
    );
    const peer = {
      targetHost: host,
      targetPort: bridge.sipPort,
      localHost: host,
      localSipPort: sip.address().port,
      localRtpPort: audio.address().port,
      fromUser,
      toUser: dnis,
      callId: report.call_id,
      fromTag: randomUUID(),
    };
    playback = paceReturnAudio(
      bridge,
      rx,
      (packet, payload) => {
        onReturned?.(payload);
        outbound.send(packet, peer.localRtpPort, host);
      },
      now,
    );
    report.diagnostics.playout = playback.stats;
    const returnPort = outbound.address().port;
    audio.on("message", (packet, remote) => {
      if (remote.address === host && remote.port === returnPort)
        playback.receive(packet);
    });
    const branch = () => "z9hG4bK-" + randomUUID();
    const invite = await exchange(
      sip,
      peer,
      "1 INVITE",
      buildSipInvite({ ...peer, tag: peer.fromTag, branch: branch() }),
    );
    report.invite = invite.statusCode;
    const target = extractSdpRtpTarget(invite.body);
    if (
      report.invite !== 200 ||
      target?.host !== host ||
      target.port !== bridge.rtpPort
    )
      throw Error("invite");
    peer.toTag = /;tag=([^;\s]+)/.exec(invite.headers.to)?.[1];
    sip.send(buildSipAck({ ...peer, branch: branch() }), peer.targetPort, host);
    try {
      let seq = 0,
        ts = 0;
      const ssrc = randomInt(1, 0xffffffff);
      const silence = Buffer.alloc(160, 0xff);
      const queue = [];
      const queuedSent = [];
      const txSent = {
        get count() {
          return queuedSent.length;
        },
        since(index) {
          return Buffer.concat(queuedSent.slice(index));
        },
      };
      // RTP packet clock, independent of ASR, API or provider latency. VAD
      // receives digital silence between turns. No timed conversation script.
      clock = setInterval(() => {
        const fromQueue = queue.length > 0;
        const payload = fromQueue ? queue.shift() : silence;
        const packet = encodeRtpPacket({
          sequenceNumber: seq++,
          timestamp: ts,
          ssrc,
          payload,
        });
        ts += payload.length;
        audio.send(packet, target.port, host);
        if (fromQueue) {
          queuedSent.push(Buffer.from(payload));
          onClipSent?.(payload);
        }
        tx.append(packet);
      }, 20);
      await dialogue({ rx, queue, playback, txSent });
    } finally {
      clearInterval(clock);
      playback.stop();
      const bye = await exchange(
        sip,
        peer,
        "2 BYE",
        buildSipBye({ ...peer, branch: branch() }),
      );
      report.bye = bye.statusCode;
    }
  } finally {
    report.tx = tx.summary();
    report.rx = rx.summary();
    playback?.stop();
    report.forwarded = playback?.stats.forwarded ?? 0;
    outbound.close();
    sip.close();
    audio.close();
  }
}
