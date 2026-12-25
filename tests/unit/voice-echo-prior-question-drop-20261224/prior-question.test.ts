import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  muLawToPcm16,
  pcm16ToMuLaw,
  VoiceVadEchoGate,
} from "../../../apps/voice-media-worker/src/media/audio-codec";
import { RecentCarrierAudio } from "../../../apps/voice-media-worker/src/media/confirmation-echo-reference";

// We ask two questions, read the booking back and the caller answers. The
// answer was dropped as an echo of something we had said, on every retry.
const FRAME = 160;
const QUIET_PACKETS = 15; // the 300 ms that end a turn by default
const TIMEOUT = 60_000;

const rms = (pcm: ArrayLike<number>) => {
  let power = 0;
  for (let i = 0; i < pcm.length; i++) power += pcm[i]! ** 2;
  return Math.sqrt(power / pcm.length);
};
const frames = (pcm: Int16Array) =>
  Array.from({ length: Math.floor(pcm.length / FRAME) }, (_, i) =>
    pcm.subarray(i * FRAME, (i + 1) * FRAME),
  );
const packets = (audio: Uint8Array) =>
  Array.from({ length: Math.ceil(audio.length / FRAME) }, (_, i) => {
    const packet = new Uint8Array(FRAME).fill(0xff);
    packet.set(audio.subarray(i * FRAME, (i + 1) * FRAME));
    return packet;
  });

// The committed recordings all come from one deterministic synthesizer. Played
// at another speed they have another pitch and vocal tract, and count as
// somebody else's voice.
function recording(name: string): Int16Array {
  const file = new URL(
    `../../fixtures/voice-audio-e2e/seeds/${name}.ulaw`,
    import.meta.url,
  );
  const pcm = muLawToPcm16(readFileSync(fileURLToPath(file)));
  const loud = frames(pcm).map((frame) => rms(frame) >= 500);
  return pcm.subarray(
    loud.indexOf(true) * FRAME,
    (loud.lastIndexOf(true) + 1) * FRAME,
  );
}
function otherVoice(name: string, speed: number, samples = 9_600) {
  const pcm = recording(name);
  const length = Math.min(samples, Math.floor((pcm.length - 1) / speed));
  return Int16Array.from({ length }, (_, i) => {
    const at = i * speed;
    const k = Math.floor(at);
    return Math.round(pcm[k]! + (pcm[k + 1]! - pcm[k]!) * (at - k));
  });
}

const questions = ["c02-booking-request", "b04-cancel"].map(recording);
const readback = recording("b03-change");

function startCall(asked = questions, read = readback) {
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
  play(read, (packet) => reference.recordSent(packet, now));

  /** What becomes of one caller turn that starts `delay` ms after us. */
  const hear = (
    pcm: Int16Array,
    { delay = 60, lead = 0, quietPackets = QUIET_PACKETS } = {},
  ): "kept" | "echo" | "unsure" | "unfinished" | "silent" => {
    const shifted = new Int16Array(lead + pcm.length);
    shifted.set(pcm, lead);
    let at = now + delay;
    let verdict: boolean | undefined = false;
    let spoken = false;
    let quiet = 0;
    reference.resetAnswer();
    const vad = new VoiceVadEchoGate({
      speechRmsThreshold: 500,
      isLikelyEcho: (packet) =>
        (verdict = reference.checkAnswerPacket(packet, true, at)),
    });
    const silence = new Uint8Array(quietPackets * FRAME).fill(0xff);
    for (const packet of [
      ...packets(pcm16ToMuLaw(shifted)),
      ...packets(silence),
    ]) {
      const heard = muLawToPcm16(packet);
      if (vad.assessPcm16(heard).speechCandidate) {
        spoken = true;
        quiet = 0;
      } else if (spoken) {
        if (++quiet > quietPackets) break;
        verdict = reference.checkAnswerPacket(
          heard,
          false,
          at,
          quietPackets - quiet,
        );
      }
      if (verdict !== false) return verdict ? "echo" : "unsure";
      at += 20;
    }
    if (!spoken) return "silent";
    return reference.canIsolateAnswer() ? "kept" : "unfinished";
  };
  /** Asks again, which the caller may answer again. */
  const ask = (id: string, pcm: Int16Array) => {
    now += 1_500;
    play(pcm, (packet) =>
      expect(reference.recordFollowUp(id, packet, now)).toBe(true),
    );
  };
  return { hear, ask };
}

// Three paths through what we said fitted 160 ms of these well enough.
const ALIKE = [
  ["b02-confirm", 0.72],
  ["b04-confirm", 0.72],
  ["l01-booking-correction", 0.72],
  ["l01-pickup", 0.72],
  ["h05-withdraw-handoff", 0.66],
  ["r05-barge-in", 0.66],
] as const;
// These had more likely delays than the 192 that can wait for a fit.
const CROWDED = [
  ["l01-booking-correction", 1.12],
  ["h08-request-handoff", 1.24],
] as const;

describe("an answer after two questions and a readback", () => {
  const call = startCall();
  it.each([20, 60, 100, 300, 1_000])(
    "is kept when it starts %i ms after the readback",
    (delay) => {
      const dropped = [...ALIKE, ...CROWDED].flatMap(([name, speed], i) => {
        const lead = (i % 4) * 40; // where in a packet it starts
        const result = call.hear(otherVoice(name, speed), { delay, lead });
        return result === "kept" ? [] : [`${name} at ${speed}: ${result}`];
      });
      expect(dropped).toEqual([]);
    },
    TIMEOUT,
  );

  // Every period of a vowel on our own pitch looks like a delay to fit, and
  // one delay alone can fit the low harmonics of a whole window.
  it.each([
    {
      asked: [...questions].reverse(),
      read: ["b02-reservation", "l01-booking-correction"],
      name: "b01-instant-booking",
    },
    {
      asked: questions,
      read: ["b03-change", "g01-intersection"],
      name: "g05-emergency-side",
    },
  ])(
    "is kept in almost our voice after a readback of over 20 seconds: $name",
    ({ asked, read, name }) => {
      const all = read.flatMap((part) => [...recording(part)]);
      const { hear } = startCall(asked, Int16Array.from(all));
      expect(hear(otherVoice(name, 1.06), { delay: 2_500 })).toBe("kept");
    },
    TIMEOUT,
  );

  it(
    "is kept three times in a row, each after another question",
    () => {
      const heard = [ALIKE, CROWDED].map((answers) => {
        const { hear, ask } = startCall();
        return [0, 1, 2].map((turn) => {
          if (turn) ask(`again ${turn}`, recording("c04-correction"));
          const [name, speed] = answers[turn % answers.length]!;
          return hear(otherVoice(name, speed));
        });
      });
      expect(heard).toEqual(Array(2).fill(Array(3).fill("kept")));
    },
    TIMEOUT,
  );
});

describe("what we said coming back", () => {
  const call = startCall();
  const LAYOUTS = {
    "one path": [0],
    "two close paths": [0, 23],
    "two distant paths": [0, 171],
    "three close paths": [0, 12, 31],
    "three distant paths": [0, 88, 233],
  };
  const GAINS = [
    [0.8, 0.45, 0.3],
    [-0.6, 0.5, -0.35],
    [0.5, -0.4, 0.3],
    [0.9, 0.9, 0.9],
  ];
  /** A stretch without a pause, so that every packet of it is heard. */
  const stretch = (source: Int16Array, nth: number, length: number) => {
    const loud = frames(source).map((frame) => rms(frame) >= 700);
    const starts = loud.flatMap((_, i) =>
      i > 1 && loud.slice(i, i + length + 1).filter(Boolean).length > length
        ? [i * FRAME + 37 * (nth % 4)]
        : [],
    );
    return starts[(nth * 7) % starts.length]!;
  };
  const hiss = (seed: number) => {
    let state = seed;
    return Int16Array.from({ length: 9_600 }, () => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state / 2 ** 17 - 2 ** 14;
    });
  };
  const caller = otherVoice("r05-barge-in", 0.7);
  const NOISES = [
    { name: "nothing", noise: undefined, below: 0 },
    { name: "hiss 14 dB below", noise: hiss(1), below: 14 },
    { name: "hiss 6 dB below", noise: hiss(2), below: 6 },
    { name: "a caller 12 dB below", noise: caller, below: 12 },
  ];
  // The questions as far as the call still remembers them.
  const SOURCES = { question: questions[1]!.subarray(-24_000), readback };

  interface Return {
    source: Int16Array;
    start: number;
    /** In packets. */
    size: number;
    delays: readonly number[];
    gains: readonly number[];
    path?: "clear" | "muffled" | "thin";
    noise?: Int16Array | undefined;
    /** Of the noise, in dB below the echo. */
    below?: number;
  }
  function returned({ source, start, size, delays, gains, ...rest }: Return) {
    const { path = "clear", noise, below = 0 } = rest;
    let echo = Float64Array.from({ length: size * FRAME }, (_, i) =>
      delays.reduce(
        (sum, delay, d) => sum + gains[d]! * source[start + i - delay]!,
        0,
      ),
    );
    if (path === "muffled")
      echo = echo.map((x, i) => (x + (echo[i - 1] ?? x)) / 2);
    if (path === "thin") {
      let [before, high, low] = [0, 0, 0];
      echo = echo.map((x) => {
        high = 0.9 * (high + x - before);
        before = x;
        return (low += 0.6 * (high - low));
      });
    }
    // Loud enough to hear every packet of it.
    const gain = 2_000 / rms(echo);
    const other = noise
      ? 2_000 / 10 ** (below / 20) / rms(noise.subarray(0, echo.length))
      : 0;
    return Int16Array.from(echo, (x, i) =>
      Math.round(gain * x + other * (noise?.[i] ?? 0)),
    );
  }

  it.each(
    Object.entries(SOURCES).flatMap(([name, source]) =>
      NOISES.map((noise) => ({ said: name, source, ...noise })),
    ),
  )(
    "is never an answer: the $said with $name",
    ({ source, noise, below }) => {
      const missed: string[] = [];
      Object.entries(LAYOUTS).forEach(([layout, delays], l) =>
        GAINS.forEach((gains, g) => {
          const nth = 4 * l + g;
          const size = 10 + (nth % 4);
          const start = stretch(source, nth, size);
          const path = (["clear", "muffled", "thin"] as const)[(l + g) % 3]!;
          const result = call.hear(
            returned({
              source,
              start,
              size,
              delays,
              gains,
              path,
              noise,
              below,
            }),
            { delay: [20, 60, 300][nth % 3]! },
          );
          if (result === "kept" || result === "silent")
            missed.push(`${layout} ${gains}: ${result}`);
        }),
      );
      expect(missed).toEqual([]);
    },
    TIMEOUT,
  );

  it.each([
    ["question", 9_876, 11, "three distant paths", GAINS[3]!, hiss(4), 8],
    ["question", 2_324, 12, "two close paths", GAINS[3]!, hiss(3), 8],
    ["question", 13_002, 11, "three close paths", GAINS[3]!, hiss(2), 8],
    ["readback", 60_079, 10, "three close paths", GAINS[1]!, hiss(3), 10],
  ] as const)(
    "is no answer over a thin line with loud hiss: %s from %i",
    (said, start, size, layout, gains, noise, below) => {
      const echo = returned({
        source: SOURCES[said],
        start,
        size,
        delays: LAYOUTS[layout],
        gains,
        path: "thin",
        noise,
        below,
      });
      expect(["kept", "silent"]).not.toContain(call.hear(echo));
    },
  );

  // Hundreds of weak paths on top of the direct one. The best three explain
  // less of the samples then, but still most of what cannot be predicted.
  it.each([
    ["question", 6_031, 13, 107, 0.2, 250, undefined],
    ["readback", 62_191, 13, 103, 0.12, 500, undefined],
    ["readback", 62_437, 11, 121, 0.2, 250, undefined],
    ["readback", 55_520, 10, 104, 0.15, 250, hiss(504)],
  ] as const)(
    "is no answer out of a room that echoes itself: %s from %i",
    (said, start, size, seed, level, decay, noise) => {
      const paths = [...hiss(seed).subarray(0, 800)].map((x, i) =>
        i ? (level * x * Math.exp(-i / decay)) / 2 ** 14 : 1,
      );
      const echo = returned({
        source: SOURCES[said],
        start,
        size,
        delays: paths.map((_, i) => i),
        gains: paths,
        noise,
        below: 12,
      });
      expect(["kept", "silent"]).not.toContain(call.hear(echo));
    },
  );

  it("is no answer either when the turn ends before all of it is checked", () => {
    const echo = returned({
      source: SOURCES.question,
      start: 6_169,
      size: 11,
      delays: LAYOUTS["three distant paths"],
      gains: [0.9, 0.9, 0.9],
      noise: caller,
      below: 14,
    });
    const result = call.hear(echo, { quietPackets: 0 });
    expect(["kept", "silent"]).not.toContain(result);
  });
});
