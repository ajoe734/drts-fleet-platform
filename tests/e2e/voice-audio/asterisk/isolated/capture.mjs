// Turns one call's packet capture into SIP times, RTP counters and both tracks.
// Reading the PCAP, pauses, loss and the WAV files are ../../rtp's work. The
// result holds the raw Call-ID and SSRCs, so the runner hashes them first.

import { readCall, readUdpDatagrams } from "../../rtp/pbx-capture.mjs";
import {
  analyzeTrackPackets,
  buildTrackWav,
  reconstructTrackPcm,
} from "../../rtp/track-analysis.mjs";
import { ulawSampleToLinear16 } from "../../sip-to-llm-sim/audio-synth.mjs";
import { parseSipMessage } from "../../sip-to-llm-sim/sip-rtp-ua.mjs";
import { REPLY_HZ } from "./provider-double.mjs";

export const CALLER_HZ = 450;
const FRAME = 160;
const RATE = 8000;
const NORMAL_CLEARING = 16;

/** The rule of ../../sip-ua-spike/audio.py's has_tone, for one 20 ms PCMU frame. */
function hasTone(frame, hz) {
  let energy = 0;
  let real = 0;
  let imaginary = 0;
  let peak = 0;
  frame.forEach((byte, index) => {
    const sample = ulawSampleToLinear16(byte);
    const angle = (2 * Math.PI * hz * index) / RATE;
    energy += sample ** 2;
    peak = Math.max(peak, Math.abs(sample));
    real += sample * Math.cos(angle);
    imaginary += sample * Math.sin(angle);
  });
  return (
    energy > FRAME * 500 ** 2 &&
    peak < 32000 &&
    real ** 2 + imaginary ** 2 >= 0.35 * FRAME * energy
  );
}

export function countTone(packets, hz) {
  return packets.filter(({ payload }) => hasTone(payload, hz)).length;
}

function track(packets) {
  if (!packets.length) {
    return {
      counters: {
        packets: 0,
        payloadBytes: 0,
        lostPackets: 0,
        jitterUs: 0,
        pauses: 0,
        callerToneFrames: 0,
        replyToneFrames: 0,
      },
      ssrc: undefined,
      wav: undefined,
    };
  }
  const analysis = analyzeTrackPackets(packets);
  return {
    counters: {
      packets: analysis.receivedPacketCount,
      payloadBytes: analysis.receivedPacketCount * FRAME,
      lostPackets: analysis.lostPacketCount,
      jitterUs: Math.round(analysis.jitterMs * 1000),
      pauses: analysis.senderPauses.length,
      callerToneFrames: countTone(packets, CALLER_HZ),
      replyToneFrames: countTone(packets, REPLY_HZ),
    },
    ssrc: analysis.ssrc,
    wav: Buffer.from(buildTrackWav(reconstructTrackPcm(packets))),
  };
}

/** RFC 3398 maps a BYE without a Q.850 Reason to normal clearing. */
export function hangupCause(reason) {
  const cause = /\bQ\.850\s*;(?:[^,]*;)?\s*cause\s*=\s*(\d+)/iu.exec(
    reason ?? "",
  );
  return cause ? Number(cause[1]) : NORMAL_CLEARING;
}

export function readCapture(pcap) {
  const call = readCall(pcap);
  const bye = readUdpDatagrams(pcap)
    .filter(({ atUs }) => atUs === call.byeUs)
    .map(({ payload }) => parseSipMessage(payload))
    .find((sip) => sip?.method === "BYE");
  const direction = (name) =>
    track(
      call.packets
        .filter((packet) => packet.direction === name)
        .map((packet) => ({ ...packet, arrivalMs: packet.atUs / 1000 })),
    );
  const ms = (us) => Math.round(us / 1000);
  return {
    callId: call.callId,
    inviteMs: ms(call.inviteUs),
    answeredMs: ms(call.answeredUs),
    endedMs: ms(call.byeUs),
    hangupCause: hangupCause(bye?.headers.reason),
    uaToPbx: direction("caller"),
    pbxToUa: direction("callee"),
  };
}
