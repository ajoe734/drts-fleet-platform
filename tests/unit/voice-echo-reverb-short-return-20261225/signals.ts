import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  muLawToPcm16,
  pcm16ToMuLaw,
  VoiceVadEchoGate,
} from "../../../apps/voice-media-worker/src/media/audio-codec";
import {
  type ConfirmationEchoReference,
  RecentCarrierAudio,
} from "../../../apps/voice-media-worker/src/media/confirmation-echo-reference";

export const FRAME = 160;
const QUIET_PACKETS = 15; // the 300 ms that end a turn by default

export const rms = (pcm: ArrayLike<number>) => {
  let power = 0;
  for (let i = 0; i < pcm.length; i++) power += pcm[i]! ** 2;
  return Math.sqrt(power / pcm.length);
};
export const packets = (audio: Uint8Array) =>
  Array.from({ length: Math.ceil(audio.length / FRAME) }, (_, i) => {
    const packet = new Uint8Array(FRAME).fill(0xff);
    packet.set(audio.subarray(i * FRAME, (i + 1) * FRAME));
    return packet;
  });

/** One of the committed recordings, from its first loud packet to its last.
 * They all come from one deterministic synthesizer. */
export function recording(name: string): Int16Array {
  const file = new URL(
    `../../fixtures/voice-audio-e2e/seeds/${name}.ulaw`,
    import.meta.url,
  );
  const pcm = muLawToPcm16(readFileSync(fileURLToPath(file)));
  const loud = Array.from(
    { length: Math.floor(pcm.length / FRAME) },
    (_, i) => rms(pcm.subarray(i * FRAME, (i + 1) * FRAME)) >= 500,
  );
  return pcm.subarray(
    loud.indexOf(true) * FRAME,
    (loud.lastIndexOf(true) + 1) * FRAME,
  );
}

/** Played at another speed it has another pitch and vocal tract, and counts
 * as somebody else's voice. */
export function otherVoice(name: string, speed: number, samples = 9_600) {
  const pcm = recording(name);
  const length = Math.min(samples, Math.floor((pcm.length - 1) / speed));
  return Int16Array.from({ length }, (_, i) => {
    const at = i * speed;
    const k = Math.floor(at);
    return Math.round(pcm[k]! + (pcm[k + 1]! - pcm[k]!) * (at - k));
  });
}

export const joined = (...parts: readonly Int16Array[]) =>
  Int16Array.from(parts.flatMap((part) => [...part]));

/** Uniform numbers in [0, 1) that depend only on the seed. */
export function randomFrom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

export type Verdict = "kept" | "echo" | "unsure" | "unfinished" | "silent";

/** We ask, read the booking back, and then something comes in. */
export function startCall(
  asked: readonly Int16Array[],
  readback: Int16Array,
  packetsHeard?: (ms: number) => void,
) {
  const history = new RecentCarrierAudio();
  let now = 1_000;
  const play = (pcm: Int16Array, record: (packet: Uint8Array) => void) => {
    for (const packet of packets(pcm16ToMuLaw(pcm))) {
      record(packet);
      now += 20;
    }
  };
  asked.forEach((pcm, i) => {
    play(pcm, (packet) => history.recordSent(`question ${i}`, packet, now));
    now += 5_000;
  });
  const reference = history.beginReadback();
  play(readback, (packet) => reference.recordSent(packet, now));

  return (pcm: Int16Array, when: { delay?: number; lead?: number } = {}) =>
    hearTurn(reference, now, pcm, { ...when, packetsHeard });
}

/** What becomes of one turn that starts `delay` ms after we finished. */
export function hearTurn(
  reference: ConfirmationEchoReference,
  finished: number,
  pcm: Int16Array,
  {
    delay = 60,
    lead = 0,
    packetsHeard,
  }: {
    delay?: number;
    lead?: number;
    packetsHeard?: ((ms: number) => void) | undefined;
  } = {},
): { verdict: Verdict; voiced: number } {
  const shifted = new Int16Array(lead + pcm.length);
  shifted.set(pcm, lead);
  let at = finished + delay;
  let result: boolean | undefined = false;
  let voiced = 0;
  let quiet = 0;
  reference.resetAnswer();
  const check = (packet: Int16Array, loud: boolean, left?: number) => {
    const started = performance.now();
    result = reference.checkAnswerPacket(packet, loud, at, left);
    packetsHeard?.(performance.now() - started);
    return result;
  };
  const vad = new VoiceVadEchoGate({
    speechRmsThreshold: 500,
    isLikelyEcho: (packet) => check(packet, true),
  });
  const silence = new Uint8Array(QUIET_PACKETS * FRAME).fill(0xff);
  for (const packet of [
    ...packets(pcm16ToMuLaw(shifted)),
    ...packets(silence),
  ]) {
    const heard = muLawToPcm16(packet);
    if (vad.assessPcm16(heard).speechCandidate) {
      voiced++;
      quiet = 0;
    } else if (voiced) {
      if (++quiet > QUIET_PACKETS) break;
      check(heard, false, QUIET_PACKETS - quiet);
    }
    if (result !== false)
      return { verdict: result ? "echo" : "unsure", voiced };
    at += 20;
  }
  if (!voiced) return { verdict: "silent", voiced };
  return {
    verdict: reference.canIsolateAnswer() ? "kept" : "unfinished",
    voiced,
  };
}

export interface Return {
  /** What we said, and where the part that comes back starts. */
  source: Int16Array;
  start: number;
  samples: number;
  /** Up to 30 ms apart, and how loud each path is. */
  delays: readonly number[];
  gains: readonly number[];
  /** Up to 100 ms of weaker paths after each of them. */
  room?: { level: number; decay: number; random: () => number } | undefined;
  /** Hiss on the line, in dB below the return. */
  hiss?: { below: number; random: () => number } | undefined;
}

/** What comes back of what we said, loud enough to hear every packet of it. */
export function returned(back: Return): Int16Array {
  const { source, start, samples, delays, gains, room, hiss } = back;
  let echo = Float64Array.from({ length: samples }, (_, i) =>
    delays.reduce(
      (sum, delay, d) => sum + gains[d]! * (source[start + i - delay] ?? 0),
      0,
    ),
  );
  if (room) {
    const paths = Float64Array.from({ length: 800 }, (_, i) =>
      i ? room.level * (room.random() * 2 - 1) * Math.exp(-i / room.decay) : 1,
    );
    const dry = echo;
    echo = dry.map((_, i) => {
      let sum = 0;
      for (let k = 0; k <= Math.min(i, paths.length - 1); k++)
        sum += paths[k]! * dry[i - k]!;
      return sum;
    });
  }
  const gain = 2_000 / rms(echo);
  const noise = hiss && echo.map(() => hiss.random() - hiss.random());
  const loudness = noise ? 2_000 / 10 ** (hiss.below / 20) / rms(noise) : 0;
  return Int16Array.from(echo, (sample, i) =>
    Math.max(
      -32_000,
      Math.min(
        32_000,
        Math.round(gain * sample + loudness * (noise?.[i] ?? 0)),
      ),
    ),
  );
}

/** Where that many samples of it have no pause inside. */
function starts(source: Int16Array, samples: number): number[] {
  const found: number[] = [];
  let since = 240;
  for (let at = since; at + FRAME <= source.length; at += 40) {
    if (rms(source.subarray(at, at + FRAME)) < 700) since = at + 40;
    else if (at + FRAME - since >= samples) found.push(at + FRAME - samples);
  }
  if (!found.length) throw new Error("No stretch of that length");
  return found;
}

/** Returns of all kinds from a fixed seed. */
export function* returns(
  sources: readonly Int16Array[],
  {
    count,
    seed,
    packets: [least, most],
    room = false,
  }: {
    count: number;
    seed: number;
    packets: readonly [number, number];
    room?: boolean;
  },
) {
  for (let nth = 0; nth < count; nth++) {
    const random = randomFrom(Math.imul(nth + 1, 2_654_435_761) ^ seed);
    const any = <T>(from: readonly T[]) =>
      from[Math.floor(random() * from.length)]!;
    const source = sources[nth % sources.length]!;
    const samples = Math.floor((least + random() * (most + 1 - least)) * FRAME);
    const delays = [0];
    while (delays.length < 1 + (nth % 3))
      delays.push(1 + Math.floor(random() * 240));
    const gains = delays.map(
      () => (random() < 0.5 ? -1 : 1) * (0.25 + 0.75 * random()),
    );
    const start = any(starts(source, samples));
    const below = any([undefined, 20, 12]);
    yield {
      delay: any([20, 60, 100, 300, 1_000]),
      lead: Math.floor(random() * FRAME), // where in a packet it starts
      pcm: returned({
        source,
        start,
        samples,
        delays,
        gains,
        room: room
          ? {
              level: any([0.08, 0.12, 0.18]),
              decay: any([150, 250, 500]),
              random,
            }
          : undefined,
        hiss: below === undefined ? undefined : { below, random },
      }),
    };
  }
}
