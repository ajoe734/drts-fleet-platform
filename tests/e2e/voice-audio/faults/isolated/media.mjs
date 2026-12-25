// The RTP of one call as the packet capture has it: while the call is up, to
// see where a fault may start, and afterwards, to judge what it did.

import { readFileSync } from "node:fs";
import { decodeRtpPacket } from "../../sip-to-llm-sim/sip-rtp-ua.mjs";
import { computeUlawRms } from "../../sip-to-llm-sim/audio-synth.mjs";
import { readCall, readUdpDatagrams } from "../../rtp/pbx-capture.mjs";
import { RTP_SOURCE_BY_DIRECTION } from "../fault-media-evidence.mjs";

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

/** What the caller has sent up to now, and the PBX port it goes to. */
export function callerRtp(path) {
  const sent = readUdpDatagrams(wholeRecords(readFileSync(path))).filter(
    ({ from }) => from === UA_RTP_PORT,
  );
  return {
    port: sent.at(-1)?.to,
    packets: sent.map(({ atUs, payload }) => ({
      ...decodeRtpPacket(payload),
      arrivalMs: atUs / 1000,
    })),
  };
}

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
