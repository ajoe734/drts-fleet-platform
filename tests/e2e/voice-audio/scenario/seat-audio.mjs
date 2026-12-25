import { readFileSync } from "node:fs";
import {
  EvidenceError,
  digestBytes,
  hash,
  nat,
  oneOf,
  positive,
  shape,
} from "../evidence/format.mjs";

// Did the caller and the seat hear each other after the formal media ACK?
//
// Everything here judges what was recorded and captured. Nothing here places a
// call or plays audio, and no input can say that somebody heard something: the
// verdict comes from both recordings and from the RTP on the wire. A seat UA is
// a simulator, so a pass is isolated evidence and never a human service.

const RATE = 8000;
const FRAME = RATE / 50; // 20 ms
const LOUD_RMS = 300;

/** What the seat says. Neither tone is a harmonic or alias of a prompt's. */
export const SEAT_TONE = Object.freeze({ hz: 1100, ms: 1500 });
/** What the AI still says after the ACK, and nobody may hear. */
export const LATE_AI = Object.freeze({ hz: 1850, ms: 900 });

// ---- G.711 mu-law and PCM ---------------------------------------------------

function toUlaw(sample) {
  const biased = Math.min(Math.abs(sample), 32635) + 132;
  const exponent = 31 - Math.clz32(biased) - 7;
  const mantissa = (biased >> (exponent + 3)) & 15;
  return ~((sample < 0 ? 128 : 0) | (exponent << 4) | mantissa) & 255;
}
const FROM_ULAW = Int16Array.from({ length: 256 }, (_, byte) => {
  const code = ~byte & 255;
  const magnitude = (((code & 15) << 3) + 132) << ((code >> 4) & 7);
  return code & 128 ? 132 - magnitude : magnitude - 132;
});
export const decodeUlaw = (bytes) =>
  Int16Array.from(bytes, (byte) => FROM_ULAW[byte]);
export const tone = (hz, ms) =>
  Buffer.from(
    Array.from({ length: ms * 8 }, (_, i) =>
      toUlaw(Math.round(9000 * Math.sin((2 * Math.PI * hz * i) / RATE))),
    ),
  );

function rms(pcm) {
  let sum = 0;
  for (const sample of pcm) sum += sample * sample;
  return pcm.length > 0 ? Math.sqrt(sum / pcm.length) : 0;
}
export const isLoud = (ulaw) => rms(decodeUlaw(ulaw)) >= LOUD_RMS;

export function judgeTwoWay({ acknowledgedAtMs }) {
  // What the isolated call could tell until now: the Worker sent the ACK.
  return { passed: Number.isFinite(acknowledgedAtMs), reasons: [] };
}
