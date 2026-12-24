// A synthetic telephone line with a known echo, for calibration only.
import { readFileSync } from "node:fs";
import {
  muLawToPcm16,
  pcm16ToMuLaw,
} from "../../../apps/voice-media-worker/src/media/audio-codec";

export const FRAME = 160;

/** Committed synthetic Mandarin, joined. Pauses inside it are kept. */
export function speech(names: readonly string[]): Int16Array {
  return muLawToPcm16(
    Buffer.concat(
      names.map((name) => {
        const bytes = readFileSync(
          `tests/fixtures/voice-audio-e2e/seeds/${name}.ulaw`,
        );
        return bytes.subarray(0, bytes.length - (bytes.length % FRAME));
      }),
    ),
  );
}

/** The same words from another speaker: pitch and formants move by `factor`.
 * The synthetic voice repeats a phrase sample for sample, which no caller can
 * do, so never let it answer itself. */
export function otherSpeaker(samples: Int16Array, factor = 1.17): Int16Array {
  return Int16Array.from(
    { length: Math.floor((samples.length - 1) / factor) },
    (_, i) => {
      const at = Math.floor(i * factor);
      const part = i * factor - at;
      return samples[at]! * (1 - part) + samples[at + 1]! * part;
    },
  );
}

export const rms = (samples: ArrayLike<number>) => {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i]! ** 2;
  return Math.sqrt(sum / (samples.length || 1));
};

/** Repeatable random numbers in [0, 1). */
export function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}
const gaussian = (next: () => number) =>
  Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next());

/** What the path does to the echo apart from making it quieter and late. */
export type Path = "copy" | "hybrid" | "codec";

/** The echo of a two-wire junction: a few milliseconds of decaying ripple. */
const HYBRID = Array.from(
  { length: 40 },
  (_, i) => Math.exp(-i / 8) * Math.cos(i * 1.1),
);

/** Keeps the loudness every 10 ms and replaces the waveform, which is the
 * worst a mobile codec can do to the estimate. */
export function rebuilt(
  samples: Float64Array,
  next: () => number,
): Float64Array {
  const out = new Float64Array(samples.length);
  let low = 0;
  const noise = out.map(() => (low = 0.7 * low + gaussian(next)));
  const step = 80;
  for (let at = 0; at < samples.length; at += step) {
    const level = rms(samples.subarray(at, at + step));
    const own = rms(noise.subarray(at, at + step)) || 1;
    for (let i = at; i < Math.min(samples.length, at + step); i++)
      out[i] = (noise[i]! * level) / own;
  }
  return out;
}

export interface Line {
  ratio: number;
  delayMs: number;
  path?: Path;
  /** White noise, RMS. */
  noise?: number;
  /** Somebody else speaking, RMS while they do. */
  voice?: { samples: Int16Array; rms: number };
  /** Clock error between the two directions, parts per million. */
  driftPpm?: number;
  /** Constant offset. */
  offset?: number;
  seed?: number;
}

/** What comes back while `played` plays and for `tailMs` after it. The echo
 * has exactly `ratio` of the level played, before G.711 rounds it. */
export function returned(
  played: Int16Array,
  line: Line,
  tailMs = 0,
): Int16Array {
  const next = random(line.seed ?? 1);
  const length = played.length + tailMs * 8;
  let echo: Float64Array = new Float64Array(length);
  const delay = line.delayMs * 8;
  for (let i = 0; i < length; i++) {
    const at = i * (1 + (line.driftPpm ?? 0) / 1e6) - delay;
    const whole = Math.floor(at);
    const part = at - whole;
    echo[i] =
      (played[whole] ?? 0) * (1 - part) + (played[whole + 1] ?? 0) * part;
  }
  const clean = rms(echo);
  if (line.path === "hybrid") {
    const dry = echo;
    echo = dry.map((_, i) =>
      HYBRID.reduce((sum, tap, k) => sum + tap * (dry[i - k] ?? 0), 0),
    );
  } else if (line.path === "codec") echo = rebuilt(echo, next);
  const gain = (line.ratio * clean) / (rms(echo) || 1);
  const voice = line.voice;
  const voiceGain = voice ? voice.rms / rms(voice.samples) : 0;
  return muLawToPcm16(
    pcm16ToMuLaw(
      Int16Array.from(echo, (sample, i) =>
        Math.max(
          -32_768,
          Math.min(
            32_767,
            Math.round(
              sample * gain +
                (line.noise ?? 0) * gaussian(next) +
                (voice?.samples[i % voice.samples.length] ?? 0) * voiceGain +
                (line.offset ?? 0),
            ),
          ),
        ),
      ),
    ),
  );
}
