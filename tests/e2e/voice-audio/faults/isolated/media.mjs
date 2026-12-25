// The RTP of one call as the packet capture has it: while the call is up, to
// see where a fault may start, and afterwards, to judge what it did.

import { readFileSync } from "node:fs";
import { decodeRtpPacket } from "../../sip-to-llm-sim/sip-rtp-ua.mjs";
import { computeUlawRms } from "../../sip-to-llm-sim/audio-synth.mjs";
import { readCall, readUdpDatagrams } from "../../rtp/pbx-capture.mjs";
import { observeCallerSpeech } from "../fault-conversation-media.mjs";

import { RTP_SOURCE_BY_DIRECTION } from "../fault-media-evidence.mjs";
import { canonical } from "./provider-peer.mjs";

const FRAME_MS = 20;
const FILE_HEADER = 24;
const RECORD_HEADER = 16;
// Of the UA, as scenario/ua-caller.mjs configures it.
const UA_RTP_PORT = 16_000;
const AUDIBLE_RMS = 400 / 32768;

const audible = ({ payload }) => computeUlawRms(payload) >= AUDIBLE_RMS;

/** tcpdump may be in the middle of its last record. */
export function wholeRecords(bytes) {
  let end = FILE_HEADER;
  while (end + RECORD_HEADER <= bytes.length) {
    const next = end + RECORD_HEADER + bytes.readUInt32LE(end + 8);
    if (next > bytes.length) break;
    end = next;
  }
  return bytes.subarray(0, end);
}

/** One side of the caller's RTP up to now. `side` is `from` or `to` the UA. */
const rtpUpToNow = (path, side) =>
  readUdpDatagrams(wholeRecords(readFileSync(path)))
    .filter((datagram) => datagram[side] === UA_RTP_PORT)
    .map(({ atUs, payload, to }) => ({
      ...decodeRtpPacket(payload),
      arrivalMs: atUs / 1000,
      to,
    }));

/** What the caller has sent up to now, and the PBX port it goes to. */
export function callerRtp(path) {
  const packets = rtpUpToNow(path, "from");
  return { port: packets.at(-1)?.to, packets };
}

/**
 * What the model said, in order. Only the provider's own response gives a
 * playback its identity, and each response has audio of its own.
 */
export const playbacksOf = (notes, hashId) =>
  notes
    .filter(({ type }) => type === "spoke")
    .map(({ prompt, nth, responseId, audio }, at) => ({
      prompt,
      nth,
      playbackIdHash: hashId("playback", responseId),
      playbackGeneration: at + 1,
      frames: audio.length / 160,
      audio: canonical(audio),
    }));

const isOf = ({ audio }, { payload }) => audio.includes(canonical(payload));

/** The packets of one playback that were sent to the caller up to now. */
export const heardUpToNow = (path, playback) =>
  rtpUpToNow(path, "to").filter((packet) => isOf(playback, packet));

/**
 * The newest packet that came when its predecessors make it due. Another one
 * would give the fault a start that the stream's own clock contradicts.
 */
export function packetOnTime(packets, sinceMs) {
  const recent = packets.slice(-100);
  const offsets = recent
    .map(
      ({ arrivalMs, sequenceNumber }) =>
        arrivalMs -
        ((sequenceNumber - recent[0].sequenceNumber) & 0xffff) * FRAME_MS,
    )
    .sort((a, b) => a - b);
  const usual = offsets[Math.floor(offsets.length / 2)];
  return recent.findLast(
    ({ arrivalMs, sequenceNumber }) =>
      arrivalMs >= sinceMs &&
      Math.abs(
        arrivalMs -
          ((sequenceNumber - recent[0].sequenceNumber) & 0xffff) * FRAME_MS -
          usual,
      ) < 1,
  );
}

/** Both directions of the finished call, in the form fault-policy.mjs judges. */
export function mediaCapture(pcap, scope) {
  return {
    ...scope,
    packets: readCall(pcap).packets.map(({ atUs, direction, ...packet }) => ({
      payloadType: packet.payloadType,
      sequenceNumber: packet.sequenceNumber,
      timestamp: packet.timestamp,
      ssrc: packet.ssrc,
      marker: packet.marker, // Where the sender resumes after a pause.
      payload: new Uint8Array(packet.payload),
      arrivalMs: atUs / 1000,
      direction,
      source: RTP_SOURCE_BY_DIRECTION[direction],
      ...scope,
    })),
  };
}

/**
 * The finished call from the end of the playback before `since`, in the form
 * that the judge of an interruption or echo reads: with the response that each
 * packet is part of, and with what the Worker's detectors make of the caller.
 */
export function conversationCapture(pcap, scope, playbacks, since) {
  const { callIdHash } = scope;
  const { packets } = mediaCapture(pcap, scope);
  const attributed = packets.map((packet) => {
    const whole = { ...packet, arrivalMs: Math.floor(packet.arrivalMs) };
    if (packet.direction === "caller") return whole;
    const playback = playbacks.find((known) => isOf(known, packet));
    const { playbackIdHash, playbackGeneration } = playback ?? {};
    return {
      ...whole,
      attribution: playback
        ? { callIdHash, playbackIdHash, playbackGeneration }
        : null,
    };
  });
  const start = attributed.findLastIndex(
    ({ attribution }) => attribution?.playbackGeneration < since,
  );
  return {
    ...scope,
    packets: observeCallerSpeech(attributed.slice(start + 1)),
  };
}

/**
 * Whose audio the caller's side sent between two times. The caller is known if
 * it is the clip `clipId`, frame by frame, and none of what the assistant sent.
 */
export function assessCallerAudio(
  { packets },
  { sinceMs, untilMs, clipId, recognise },
) {
  const within = packets.filter(
    ({ arrivalMs }) => arrivalMs > sinceMs && arrivalMs <= untilMs,
  );
  const caller = within.filter(({ direction }) => direction === "caller");
  const heard = recognise(Buffer.concat(caller.map(({ payload }) => payload)));
  const said = new Set(
    packets
      .filter(
        (packet) =>
          packet.direction === "callee" &&
          packet.arrivalMs <= untilMs &&
          audible(packet),
      )
      .map(({ payload }) => Buffer.from(payload).toString("latin1")),
  );
  const repeated = caller.filter(
    (packet) =>
      audible(packet) &&
      said.has(Buffer.from(packet.payload).toString("latin1")),
  ).length;
  return {
    clip: heard.id,
    share: heard.heard,
    repeated,
    ...(heard.id === clipId &&
      repeated === 0 && { echoAssessment: "checked_non_echo" }),
  };
}
