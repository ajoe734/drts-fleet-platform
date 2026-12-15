import { randomInt, randomUUID, createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import {
  synthesizeSpeechToUlawFrames,
  computeUlawRms,
  encodeWavPcm16,
  ulawToPcm16Le,
  decodeWavPcm16,
  packetizeUlaw20ms,
  pcm16LeToUlaw,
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
import { phrases } from "./policy.mjs";

const host = "127.0.0.1";
const digest = (data) => createHash("sha256").update(data).digest("hex");
const wav = (bytes) => encodeWavPcm16(ulawToPcm16Le(bytes));

// The isolated image has espeak-ng and ffmpeg only. No Edge executable,
// Cloud TTS token, PSTN address or stored audio.
async function speak(text) {
  const audio = await synthesizeSpeechToUlawFrames({ text });
  if (audio.synthesizer !== "espeak-ng" || audio.rms < 0.01)
    throw Error("synthesis");
  return wav(audio.ulawBytes);
}

export async function corpus() {
  const clips = new Map();
  for (const [branch, text] of Object.entries(phrases)) {
    const { pcm16Bytes } = decodeWavPcm16(await speak(text));
    clips.set(branch, packetizeUlaw20ms(pcm16LeToUlaw(pcm16Bytes)));
  }
  return clips;
}

// Gemini does not provide a programmatic duplex readback. Render only the
// authoritative text requested by the worker through its TTS adapter.
export async function readbackSpeech(onWav) {
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "POST" || req.url !== "/synthesize") throw Error();
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const {
        input: { text },
      } = JSON.parse(Buffer.concat(chunks));
      if (typeof text !== "string" || !text || text.length > 500) throw Error();
      const bytes = await speak(text);
      onWav(bytes);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ audioContent: bytes.toString("base64") }));
    } catch {
      res.writeHead(400).end();
    }
  });
  server.listen(0, host);
  await once(server, "listening");
  return {
    endpoint: `http://${host}:${server.address().port}/synthesize`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// Decode only completed model turns, from actual PCMU received by this UA.
export function recognize(bytes, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "/opt/asr/bin/python",
      [fileURLToPath(new URL("listen.py", import.meta.url))],
      { timeout: 12000, signal, maxBuffer: 32768 },
      (error, stdout) => {
        if (error) reject(Error("recognition"));
        else resolve(stdout.trim());
      },
    );
    child.stdin.on("error", () => reject(Error("recognition")));
    child.stdin.end(ulawToPcm16Le(bytes));
  });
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

export async function dial({ bridge, dnis, report, dialogue }) {
  const sip = createSocket("udp4"),
    audio = createSocket("udp4");
  const tx = capture(),
    rx = capture();
  let clock;
  try {
    sip.bind(0, host);
    audio.bind(0, host);
    await Promise.all([once(sip, "listening"), once(audio, "listening")]);
    const peer = {
      targetHost: host,
      targetPort: bridge.sipPort,
      localHost: host,
      localSipPort: sip.address().port,
      localRtpPort: audio.address().port,
      fromUser: "synthetic-b01",
      toUser: dnis,
      callId: report.call_id,
      fromTag: randomUUID(),
    };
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
      audio.on("message", (packet, remote) => {
        if (remote.address === host && remote.port === target.port)
          rx.append(packet);
      });
      let seq = 0,
        ts = 0;
      const ssrc = randomInt(1, 0xffffffff);
      const silence = Buffer.alloc(160, 0xff);
      const queue = [];
      // RTP packet clock, independent of ASR, API or provider latency. VAD
      // receives digital silence between turns. No timed conversation script.
      clock = setInterval(() => {
        const payload = queue.shift() ?? silence;
        const packet = encodeRtpPacket({
          sequenceNumber: seq++,
          timestamp: ts,
          ssrc,
          payload,
        });
        ts += payload.length;
        audio.send(packet, target.port, host);
        tx.append(packet);
      }, 20);
      await dialogue({ rx, queue });
    } finally {
      clearInterval(clock);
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
    report.forwarded = bridge.getOutboundStats().callRtpForwarded;
    sip.close();
    audio.close();
  }
}
