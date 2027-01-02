import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  followUpAudio,
  makeSpeechMuLawFrame,
  threePathEcho,
} from "./bridge-fixture";
import {
  muLawToPcm16,
  pcm16ToMuLaw,
} from "../../../apps/voice-media-worker/src/media/audio-codec";
import {
  BOUNDS_STEP_PRODUCTS,
  ConfirmationEchoReference,
  RecentCarrierAudio,
} from "../../../apps/voice-media-worker/src/media/confirmation-echo-reference";

const frame = 160;
function signal(length: number, frequency: number, overtone: number) {
  return pcm16ToMuLaw(
    Int16Array.from({ length }, (_, i) => {
      const t = (2 * Math.PI * i) / 8_000;
      return Math.round(
        6200 * Math.sin(frequency * t) + 2500 * Math.sin(overtone * t),
      );
    }),
  );
}
const prompt = signal(frame * 6, 413, 727);
const caller = muLawToPcm16(signal(frame, 233, 1123));
const sent = muLawToPcm16(prompt);

function referenceFor(audio: Uint8Array) {
  const reference = new ConfirmationEchoReference();
  for (let i = 0; i < audio.length; i += frame)
    reference.recordSent(audio.subarray(i, i + frame));
  return reference;
}

function replay(start: number, gain: number, size = frame) {
  // The playback reference and returning leg both traverse the real codec.
  const pcm = Int16Array.from({ length: size }, (_, i) =>
    Math.round((sent[start + i] ?? 0) * gain + 42 * Math.sin(i * 0.67)),
  );
  return muLawToPcm16(pcm16ToMuLaw(pcm));
}

describe("per-playback G.711 confirmation echo reference", () => {
  it("keeps only recent sent audio in order across wrap and never qualifies a silent or missing prompt", () => {
    const history = new RecentCarrierAudio();
    const old = pcm16ToMuLaw(caller);
    const recent = pcm16ToMuLaw(
      Int16Array.from({ length: frame }, (_, i) =>
        Math.round(7500 * Math.sin(i * i * 0.037)),
      ),
    );
    history.recordSent("earlier", old);
    history.recordSent("padding", new Uint8Array(3 * 8000 - 223).fill(0xff));
    history.recordSent("recent", recent.slice(0, 23));
    history.recordSent("recent", recent.slice(23));
    expect(JSON.stringify(history)).toBe("{}");
    const ref = history.beginReadback();
    expect(ref.isLikelyEcho(caller)).toBeUndefined();
    ref.recordSent(new Uint8Array(frame).fill(0xff));
    expect(ref.isLikelyEcho(caller)).toBeUndefined();
    ref.recordSent(prompt.subarray(0, frame));
    const echoed = muLawToPcm16(recent.subarray(0, frame));
    history.clear();
    expect(ref.isLikelyEcho(echoed)).toBe(true);
    expect(ref.isLikelyEcho(caller)).toBe(false);
    const next = history.beginReadback();
    next.recordSent(prompt.subarray(0, frame));
    expect(next.isLikelyEcho(echoed)).toBe(false);
    ref.dispose();
    next.dispose();
  });

  it("keeps definite echoes of a clipped history tail and screens the entire new readback", () => {
    const history = new RecentCarrierAudio();
    history.recordSent("old", prompt.subarray(0, frame));
    history.recordSent("silence", new Uint8Array(3 * 8000 - 63).fill(0xff));
    const ref = history.beginReadback();
    const current = readFileSync(
      "tests/fixtures/voice-audio-e2e/seeds/r05-barge-in.ulaw",
    ).subarray(0, 4800);
    try {
      for (let i = 0; i < current.length; i += frame)
        ref.recordSent(current.subarray(i, i + frame));
      const clipped = new Int16Array(frame);
      clipped.set(sent.subarray(frame - 63, frame), 32);
      expect(ref.isLikelyEcho(clipped)).toBe(true);
      for (const packet of threePathEcho([current], current.length)) {
        expect(ref.isLikelyEcho(muLawToPcm16(packet))).not.toBe(false);
      }
      expect(ref.isLikelyEcho(muLawToPcm16(makeSpeechMuLawFrame(329)))).toBe(
        false,
      );
    } finally {
      ref.dispose();
      history.clear();
    }
  });

  it("preserves reflected and contiguous echoes across prior output and the new prompt", () => {
    const history = new RecentCarrierAudio();
    const earlier = prompt.slice();
    history.recordSent(1, earlier);
    earlier.fill(0);
    const ref = history.beginReadback();
    const current = followUpAudio().slice(0, frame);
    ref.recordSent(current);
    const mixed = Buffer.concat([prompt.slice(-80), current.slice(0, 80)]);
    expect(ref.isLikelyEcho(muLawToPcm16(mixed))).toBe(true);
    expect(ref.isLikelyEcho(replay(173, -0.5))).toBe(true);
    ref.dispose();
    history.clear();
  });

  it("rejects the sent frame and re-encoded attenuated, inverted echoes at every delay phase", () => {
    const ref = referenceFor(prompt);
    expect(ref.isLikelyEcho(sent.subarray(0, frame))).toBe(true);
    for (let offset = 0; offset < frame; offset++) {
      const start = frame + offset;
      for (const gain of [0.26, -0.63]) {
        expect(
          ref.isLikelyEcho(replay(start, gain)),
          "sample offset " + offset + " gain " + gain,
        ).toBe(true);
      }
    }
    expect(ref.isLikelyEcho(replay(31, 0.5, 80))).toBe(true);
    ref.dispose();
  });

  it("checks every short two-path delay even with similar gains and phase cancellation", () => {
    // A broadband reference prevents a periodic tone matching at a different
    // offset. Equal-gain paths need not be close to either single copy.
    let seed = 13;
    const audio = pcm16ToMuLaw(
      Int16Array.from({ length: 640 }, () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return (seed >>> 18) - 8192;
      }),
    );
    const played = muLawToPcm16(audio);
    const ref = referenceFor(audio);
    for (let delay = 1; delay <= 32; delay++) {
      for (const gain of [-1, 0.7, 1]) {
        const start = 47 + delay * 7;
        const incoming = Int16Array.from({ length: frame }, (_, i) =>
          Math.round(
            0.5 * (played[start + i]! + gain * played[start + i - delay]!),
          ),
        );
        expect(
          ref.isLikelyEcho(muLawToPcm16(pcm16ToMuLaw(incoming))),
          `delay ${delay}, gain ${gain}`,
        ).toBe(true);
      }
    }
    expect(ref.isLikelyEcho(caller)).toBe(false);
    ref.dispose();
  });

  it("fits three delayed broadband copies even when a pair alone is below the ambiguity threshold", () => {
    let seed = 13;
    const audio = pcm16ToMuLaw(
      Int16Array.from({ length: 1600 }, () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return (seed >>> 18) - 8192;
      }),
    );
    const played = muLawToPcm16(audio);
    const ref = referenceFor(audio);
    try {
      for (const [start, first, second, gain] of [
        [301, 32, 138, -1],
        [606, 67, 223, 1],
        [1094, 75, 239, 1],
      ] as const) {
        const echo = pcm16ToMuLaw(
          Int16Array.from({ length: frame }, (_, i) => {
            const k = start + i;
            return Math.round(
              0.4 *
                (played[k]! + gain * played[k - first]! + played[k - second]!),
            );
          }),
        );
        expect(ref.isLikelyEcho(muLawToPcm16(echo))).toBe(true);
      }
      expect(ref.isLikelyEcho(caller)).toBe(false);
    } finally {
      ref.dispose();
    }
  });

  it("covers adjacent responses with or without a silent boundary, even when the first delta is short", () => {
    const summary = prompt.slice(0, 320);
    const ref = referenceFor(summary);
    const next = followUpAudio();
    for (const part of [
      next.slice(0, 11),
      next.slice(11, 125),
      next.slice(125),
    ])
      expect(ref.recordFollowUp("follow", part)).toBe(true);
    for (const length of [40, 80, 100, 120]) {
      const tail = summary.slice(-length);
      const head = next.slice(0, frame - length);
      for (const audio of [
        Buffer.concat([tail, head]),
        Buffer.concat([Buffer.alloc(length, 0xff), head]),
        Buffer.concat([tail, Buffer.alloc(head.length, 0xff)]),
      ])
        expect(ref.isLikelyEcho(muLawToPcm16(audio))).toBe(true);
    }
    ref.dispose();
  });

  it("detects partial echoes across a silence-padded beginning or end", () => {
    const ref = referenceFor(prompt);
    for (const start of [-131, -41, sent.length - 68, sent.length - 23])
      expect(ref.isLikelyEcho(replay(start, -0.5))).toBe(true);
    ref.dispose();
  });

  it("keeps unrelated speech including a dominant barge-in over a small residual echo", () => {
    const ref = referenceFor(prompt);
    expect(ref.isLikelyEcho(caller)).toBe(false);
    const overlap = caller.map((sample, i) => sample + 0.18 * sent[i]!);
    expect(ref.isLikelyEcho(muLawToPcm16(pcm16ToMuLaw(overlap)))).toBe(false);
    ref.dispose();
  });

  it("does not issue a non-echo decision on missing, malformed, silent or constant audio", () => {
    for (const sample of [0xff, 0x7f, 0x1e, 0xa3]) {
      const ref = referenceFor(new Uint8Array(frame).fill(sample));
      expect(ref.isLikelyEcho(caller)).toBeUndefined();
      ref.dispose();
    }
    const ref = new ConfirmationEchoReference();
    expect(ref.isLikelyEcho(caller)).toBeUndefined();
    ref.recordSent(prompt.subarray(0, frame));
    for (const n of [0, 1, 79, 161, 320])
      expect(ref.isLikelyEcho(new Int16Array(n).fill(5000))).toBeUndefined();
    for (const level of [0, 3000, -3000])
      expect(
        ref.isLikelyEcho(new Int16Array(frame).fill(level)),
      ).toBeUndefined();
    ref.recordSent(new Uint8Array(120));
    ref.recordSent(prompt.subarray(0, frame));
    expect(ref.isLikelyEcho(caller)).toBeUndefined();
  });

  it("owns its samples, isolates readbacks and never exposes raw audio through object fields", () => {
    const mutable = prompt.slice(0, frame);
    const first = referenceFor(mutable);
    const second = referenceFor(pcm16ToMuLaw(caller));
    mutable.fill(0xff);
    expect(first.isLikelyEcho(sent.subarray(0, frame))).toBe(true);
    expect(first.isLikelyEcho(caller)).toBe(false);
    expect(second.isLikelyEcho(caller)).toBe(true);
    expect(JSON.stringify(first)).toBe("{}");
    expect(Object.getOwnPropertyNames(first)).toEqual([]);
    first.dispose();
    first.dispose();
    first.recordSent(prompt.subarray(0, frame));
    expect(first.isLikelyEcho(caller)).toBeUndefined();
    expect(second.isLikelyEcho(caller)).toBe(true);
    second.dispose();
  });

  it("requires sufficient waveform variation and compares all offsets despite repeated anchors", () => {
    const impulse = new Int16Array(frame);
    impulse[2] = 10000;
    const sparse = referenceFor(pcm16ToMuLaw(impulse));
    expect(sparse.isLikelyEcho(caller)).toBeUndefined();
    sparse.dispose();

    const alternating = pcm16ToMuLaw(
      Int16Array.from({ length: frame }, (_, i) => (i % 2 ? -6500 : 6500)),
    );
    const repeated = new ConfirmationEchoReference();
    for (let i = 0; i < 220; i++) repeated.recordSent(alternating);
    // The same short pattern occurs thousands of times. The complete
    // comparison excludes an echo even though the first 61 samples match.
    const partialMatch = caller.slice();
    partialMatch.set(muLawToPcm16(alternating).subarray(0, 61));
    expect(repeated.isLikelyEcho(partialMatch)).toBe(false);

    const tone = muLawToPcm16(alternating);
    const ambiguous = caller.map((sample, i) => sample * 0.9 + tone[i]!);
    expect(repeated.isLikelyEcho(ambiguous)).toBeUndefined();
    repeated.dispose();
  });

  it("reserves the exact remaining samples across history, discarded heads and response boundaries", () => {
    const history = new RecentCarrierAudio();
    history.recordSent("prior", prompt);
    const ref = history.beginReadback();
    expect(ref.reserveFollowUp("a", 1)).toBe("invalid");
    ref.recordSent(prompt.subarray(0, frame));
    const reserve = (response: string, samples: number) => {
      const release = ref.reserveFollowUp(response, samples);
      if (typeof release !== "function") throw new Error(release);
      return release;
    };
    // One boundary from history to prompt, two more for a and b.
    const available = 30 * 8000 - prompt.length - frame - 3 * 4 * frame;
    const discard = reserve("a", 117);
    const first = reserve("a", 83);
    const second = reserve("b", available - 200);
    expect(ref.reserveFollowUp("b", 1)).toBe("full");
    discard();
    discard();
    expect(ref.reserveFollowUp("b", 118)).toBe("full");
    const last = reserve("b", 117);
    expect(ref.recordFollowUp("a", prompt.subarray(0, 83))).toBe(true);
    first();
    expect(ref.reserveFollowUp("b", 1)).toBe("full");
    expect(
      ref.recordFollowUp("b", new Uint8Array(available - 200).fill(255)),
    ).toBe(true);
    second();
    expect(ref.recordFollowUp("b", prompt.subarray(0, 117))).toBe(true);
    last();
    expect(ref.reserveFollowUp("b", 1)).toBe("full");
    expect(ref.isLikelyEcho(replay(277, -0.45))).toBe(true);
    // If an actual transmission bypasses admission it still invalidates
    // the entire reference, just like overflow of the prompt itself.
    expect(ref.recordFollowUp("b", prompt.subarray(0, 1))).toBe(false);
    expect(ref.isLikelyEcho(caller)).toBeUndefined();
    expect(ref.reserveFollowUp("b", 1)).toBe("invalid");
  });

  it("retains early speech for a full 30s playback and retires the entire reference on overflow", () => {
    const ref = referenceFor(prompt);
    const silence = new Uint8Array(frame).fill(0xff);
    for (let i = prompt.length; i < 30 * 8000; i += frame)
      ref.recordSent(silence);
    expect(ref.isLikelyEcho(replay(277, -0.45))).toBe(true);
    expect(ref.isLikelyEcho(caller)).toBe(false);
    ref.recordSent(silence);
    expect(ref.isLikelyEcho(caller)).toBeUndefined();
    expect(ref.isLikelyEcho(replay(277, -0.45))).toBeUndefined();
  });

  it("finds isolated two-path echoes across projection blocks at both parities", () => {
    let seed = 31;
    let previous = 0;
    const audio = pcm16ToMuLaw(
      Int16Array.from({ length: 24000 }, () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        // Keep energy in the adjacent-pair projection for this positive
        // match test. A degenerate projection must remain indeterminate.
        const sample = (seed >>> 16) - 32768;
        const filtered = (previous + sample) / 2;
        previous = sample;
        return filtered;
      }),
    );
    const played = muLawToPcm16(audio);
    const ref = referenceFor(audio);
    try {
      for (const [start, delay] of [
        [255, 1],
        [256, 31],
        [511, 32],
        [512, 33],
        [1025, 239],
        [audio.length - frame, 240],
      ] as const) {
        const mixed = played
          .slice(start, start + frame)
          .map((x, i) =>
            Math.round(
              0.5 * (x + (delay === 1 ? 1 : -1) * played[start + i - delay]!),
            ),
          );
        expect(
          ref.isLikelyEcho(muLawToPcm16(pcm16ToMuLaw(mixed))),
          `offset ${start} delay ${delay}`,
        ).toBe(true);
      }
    } finally {
      ref.dispose();
    }
  });

  // Optional offline data from the single-rider #4054 reproduction.
  // A fixed delay and gains persist even across three consecutive packets.
  // The additive residual alone is below VAD in every packet. Re-encoding
  // the mixture reproduces the original caller bytes, including frame 19.
  const corpus = process.env.DRTS_CONFIRMATION_PCMU;
  if (corpus) {
    it("exhibits indistinguishable mixed echoes in the complete #4054 answers", () => {
      function load(name: string, digest: string) {
        const audio = readFileSync(`${corpus}/${name}.ulaw`);
        expect(createHash("sha256").update(audio).digest("hex")).toBe(digest);
        return audio;
      }
      const outgoing = load(
        "summary",
        "a438f5359c2256800e2849cc86f9671d3e5d22e286d4e6438ec93d9ea4fc44a3",
      );
      const reject = load(
        "reject",
        "3d4a04544a64d9155ebc0f56804c857467f2165c44d0b3ffdc91a301e163143b",
      );
      const confirm = load(
        "confirm",
        "cc8f1a884964ca8c975136061edf81b9c12ab46e9b6a58881fc5bf0960456e84",
      );
      // Same 400 Hz prompt used by the short Wire control.
      const tone = pcm16ToMuLaw(
        Int16Array.from({ length: 2 * frame }, (_, i) =>
          Math.round(6000 * Math.sin((2 * Math.PI * i) / 20)),
        ),
      );
      for (const [audio, answer, first, count, starts, gains] of [
        [outgoing, reject, 19, 1, [169112, 169144], [0.158, 0.181]],
        [outgoing, reject, 39, 3, [70975, 71008, 71041], [-0.25, -0.25, -0.25]],
        [outgoing, confirm, 56, 1, [186463, 186511], [0.655, -0.478]],
        [tone, confirm, 43, 1, [-145, -135, -105], [0.125, -0.348, -0.186]],
        [tone, reject, 47, 1, [-131, -102, -73], [-0.346, -0.256, -0.11]],
      ] as const) {
        const played = muLawToPcm16(audio);
        const ref = referenceFor(audio);
        try {
          const bytes = answer.subarray(first * frame, (first + count) * frame);
          const y = muLawToPcm16(bytes);
          const echo = y.map((_, i) =>
            Math.round(
              gains.reduce<number>(
                (s, g, j) => s + g * (played[starts[j]! + i] ?? 0),
                0,
              ),
            ),
          );
          const residual = y.map((sample, i) => sample - echo[i]!);
          expect(
            Buffer.from(pcm16ToMuLaw(echo.map((x, i) => x + residual[i]!))),
          ).toEqual(bytes);
          for (let offset = 0; offset < y.length; offset += frame) {
            const packet = y.subarray(offset, offset + frame);
            const path = echo.subarray(offset, offset + frame);
            const mean = (v: Int16Array) =>
              v.reduce((s, x) => s + x, 0) / frame;
            const a = mean(packet),
              b = mean(path);
            let xx = 0,
              xy = 0,
              yy = 0,
              noise = 0;
            for (let i = 0; i < frame; i++) {
              const x = path[i]! - b,
                v = packet[i]! - a;
              xx += x * x;
              xy += x * v;
              yy += v * v;
              noise += residual[offset + i]! ** 2;
            }
            expect(xy / Math.sqrt(xx * yy)).toBeGreaterThan(0.86);
            expect(Math.sqrt(noise / frame)).toBeLessThan(400);
            // Exhaustion can prevent a positive match, never prove independence.
            expect(ref.isLikelyEcho(packet)).not.toBe(false);
          }
        } finally {
          ref.dispose();
        }
      }
    }, 15_000);
  }

  it.each([false, true])(
    "screens a 24.92s Mandarin readback with repeated history=%s",
    (repeat) => {
      const seed = readFileSync(
        "tests/fixtures/voice-audio-e2e/seeds/r05-barge-in.ulaw",
      );
      const audio = Buffer.concat([seed, seed, seed, seed], 1246 * frame);
      const history = new RecentCarrierAudio();
      if (repeat) history.recordSent("prior", audio.subarray(-24000));
      const ref = history.beginReadback();
      try {
        for (let i = 0; i < audio.length; i += frame)
          ref.recordSent(audio.subarray(i, i + frame));
        const now = performance.now() + 30000;
        for (const frequency of [1501, 1661]) {
          const input = muLawToPcm16(makeSpeechMuLawFrame(frequency));
          // The strict dev scan cannot clear even one packet here. Only
          // the complete windowed turn can establish independence.
          expect(ref.isLikelyEcho(input)).toBeUndefined();
          ref.resetAnswer();
          for (let j = 0; j < 10; j++) {
            expect(ref.checkAnswerPacket(input, true, now + 20 * j)).toBe(
              false,
            );
            expect(ref.canIsolateAnswer()).toBe(j === 9);
          }
        }
        const played = muLawToPcm16(audio);
        expect(
          ref.isLikelyEcho(played.subarray(2945, 2945 + frame)),
        ).toBeUndefined();
        ref.resetAnswer();
        for (let j = 0; j < 8; j++) {
          const start = 2945 + j * frame;
          expect(
            ref.checkAnswerPacket(
              played.subarray(start, start + frame),
              true,
              now + 20 * j,
            ),
          ).toBe(j === 7);
        }
        for (const delay of [1, 31, 32, 33, 239, 240]) {
          const mixed = played
            .slice(2945, 2945 + frame)
            .map((x, i) => Math.round(0.5 * (x - played[2945 + i - delay]!)));
          expect(
            ref.isLikelyEcho(muLawToPcm16(pcm16ToMuLaw(mixed))),
            `lag ${delay}`,
          ).not.toBe(false);
        }
      } finally {
        ref.dispose();
      }
    },
  );

  it("isolates a single genuine voiced packet after a readback too long for the strict scan's own budget (VOICE-ECHO-ANSWER-DISCARD-LONG-READBACK-20261222)", () => {
    // Below MIN_WINDOWED_SPEECH (one voiced packet), the only path to
    // `canIsolateAnswer()` is the strict single-packet scan
    // (`AnswerEchoScan#checkPending`). Once the readback is long enough
    // that its own pre-check (`requiredProjections * HALF >
    // MAX_SAMPLE_PRODUCTS`) refuses to even attempt `isLikelyEcho`, being
    // unable to afford that attempt must not be treated the same as a
    // confirmed echo or an actually ambiguous result -- a single real,
    // independent answer must still reach the isolated judgment.
    const seed = readFileSync(
      "tests/fixtures/voice-audio-e2e/seeds/r05-barge-in.ulaw",
    );
    const audio = Buffer.concat([seed, seed, seed, seed], 1246 * frame);
    const ref = new RecentCarrierAudio().beginReadback();
    try {
      for (let i = 0; i < audio.length; i += frame)
        ref.recordSent(audio.subarray(i, i + frame));
      const now = performance.now() + 30000;
      expect(ref.checkAnswerPacket(caller, true, now)).toBe(false);
      let result: boolean | undefined = false;
      for (let i = 1; i <= 15; i++)
        result = ref.checkAnswerPacket(
          new Int16Array(frame),
          false,
          now + 20 * i,
          15 - i,
        );
      expect(result).toBe(false);
      expect(ref.canIsolateAnswer()).toBe(true);
    } finally {
      ref.dispose();
    }
  });

  it("fails closed if the bounded scan cannot exclude echo across a dense readback", () => {
    const ref = new ConfirmationEchoReference();
    const packet = prompt.subarray(0, frame);
    for (let i = 0; i < 6 * 8_000; i += frame) ref.recordSent(packet);
    expect(ref.isLikelyEcho(caller)).toBe(false);
    for (let i = 6 * 8_000; i < 30 * 8_000; i += frame) ref.recordSent(packet);
    expect(ref.isLikelyEcho(caller)).toBeUndefined();
    expect(ref.isLikelyEcho(sent.subarray(0, frame))).toBe(true);
    ref.dispose();
  });

  it("detects extended two-path reflections up to 30 ms (240 samples) on broadband and Mandarin speech while keeping independent speech", () => {
    let seed = 13;
    const bbAudio = pcm16ToMuLaw(
      Int16Array.from({ length: 1600 }, () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return (seed >>> 18) - 8192;
      }),
    );
    const bbPcm = muLawToPcm16(bbAudio);
    const bbRef = referenceFor(bbAudio);
    for (const delay of [33, 40, 64, 80, 120, 160, 200, 240]) {
      for (const gain of [-1, 0.7, 0.85, 1]) {
        const start = 260 + (delay % 40) * 5;
        const incoming = Int16Array.from({ length: frame }, (_, i) =>
          Math.round(
            0.5 * (bbPcm[start + i]! + gain * bbPcm[start + i - delay]!),
          ),
        );
        expect(
          bbRef.isLikelyEcho(muLawToPcm16(pcm16ToMuLaw(incoming))),
          `broadband delay=${delay} gain=${gain}`,
        ).toBe(true);
      }
    }
    expect(bbRef.isLikelyEcho(caller)).toBe(false);
    bbRef.dispose();

    const mandarinBytes = readFileSync(
      "tests/fixtures/voice-audio-e2e/seeds/r05-barge-in.ulaw",
    ).subarray(0, 4800);
    const mandarinPcm = muLawToPcm16(mandarinBytes);
    const mandarinRef = referenceFor(mandarinBytes);
    for (const delay of [40, 80, 160, 240]) {
      for (const gain of [0.85, 1]) {
        let matched = false;
        for (let j = 960; j < 1760; j += 160) {
          const incoming = muLawToPcm16(
            pcm16ToMuLaw(
              Int16Array.from({ length: frame }, (_, i) =>
                Math.round(
                  0.55 *
                    (mandarinPcm[j + i]! + gain * mandarinPcm[j + i - delay]!),
                ),
              ),
            ),
          );
          if (mandarinRef.isLikelyEcho(incoming) === true) matched = true;
        }
        expect(matched, `mandarin delay=${delay} gain=${gain}`).toBe(true);
      }
    }
    expect(mandarinRef.isLikelyEcho(caller)).toBe(false);
    const noiseBytes = readFileSync(
      "tests/fixtures/voice-audio-e2e/seeds/l01-procedural-noise.ulaw",
    );
    for (let j = 0; j + frame <= noiseBytes.length; j += frame) {
      expect(
        mandarinRef.isLikelyEcho(
          muLawToPcm16(noiseBytes.subarray(j, j + frame)),
        ),
      ).toBe(false);
    }
    const speech329 = muLawToPcm16(signal(frame, 329, 1123));
    for (const [j, delay, gain] of [
      [2945, 40, 1],
      [3360, 96, 0.85],
      [3200, 80, -1],
      [1276, 80, -1],
    ] as const) {
      const singleFrame = muLawToPcm16(
        pcm16ToMuLaw(
          Int16Array.from({ length: frame }, (_, i) =>
            Math.round(
              0.55 * (mandarinPcm[j + i]! + gain * mandarinPcm[j + i - delay]!),
            ),
          ),
        ),
      );
      expect(
        mandarinRef.isLikelyEcho(singleFrame),
        `single-frame mandarin j=${j} delay=${delay} gain=${gain}`,
      ).toBe(true);
    }
    expect(mandarinRef.isLikelyEcho(speech329)).toBe(false);
    mandarinRef.dispose();
  });

  it.each([
    [4800, 4800],
    [4800, 64000],
    [52000, 64000],
  ])(
    "does not qualify any isolated packet of a three-path replay (%i samples in %i)",
    (samples, total) => {
      const sent = Buffer.alloc(total, 0xff);
      readFileSync(
        "tests/fixtures/voice-audio-e2e/seeds/r05-barge-in.ulaw",
      ).copy(sent, total - samples, 0, samples);
      const ref = referenceFor(sent);
      try {
        for (const [i, frame] of threePathEcho([sent], samples).entries()) {
          expect(ref.isLikelyEcho(muLawToPcm16(frame)), `packet ${i}`).not.toBe(
            false,
          );
        }
        expect(ref.isLikelyEcho(muLawToPcm16(makeSpeechMuLawFrame(329)))).toBe(
          false,
        );
      } finally {
        ref.dispose();
      }
    },
  );

  it("checks isolated three-path returns with cancelling and inverted copies, including odd offsets", () => {
    const audio = readFileSync(
      "tests/fixtures/voice-audio-e2e/seeds/r05-barge-in.ulaw",
    ).subarray(0, 4800);
    const ref = referenceFor(audio);
    const pcm = muLawToPcm16(audio);
    try {
      for (const [start, first, second, gain] of [
        [3840, 12, 48, 0.7],
        [4000, 12, 48, 0.7],
        [4160, 12, 48, 0.7],
        [4320, 12, 48, 0.7],
        [2624, 69, 98, 0.7],
        [2624, 12, 141, -0.7],
        [2705, 97, 142, -0.7],
        [2784, 13, 225, -0.7],
      ] as const) {
        const echo = pcm16ToMuLaw(
          Int16Array.from({ length: frame }, (_, i) => {
            const k = start + i;
            return Math.round(
              0.4 *
                (pcm[k]! + 0.85 * pcm[k - first]! + gain * pcm[k - second]!),
            );
          }),
        );
        expect(
          ref.isLikelyEcho(muLawToPcm16(echo)),
          `offset ${start}, delays ${first}/${second}`,
        ).not.toBe(false);
      }
      const [packet] = threePathEcho([audio], audio.length, {
        start: 2702,
        first: 69,
        second: 97,
        packets: 1,
      });
      expect(ref.isLikelyEcho(muLawToPcm16(packet!))).toBe(true);
      expect(ref.isLikelyEcho(muLawToPcm16(makeSpeechMuLawFrame(329)))).toBe(
        false,
      );
    } finally {
      ref.dispose();
    }
  });

  it("retains a prior rendering that differs by one interior packet even with identical ends", () => {
    const next = new Uint8Array(24000).fill(0xff);
    next.set(prompt);
    next.set(prompt, next.length - prompt.length);
    const previous = next.slice();
    const changed = signal(frame, 881, 1499);
    previous.set(changed, 12000);
    const ref = new ConfirmationEchoReference([previous]);
    try {
      for (let i = 0; i < next.length; i += frame)
        ref.recordSent(next.subarray(i, i + frame));
      expect(ref.isLikelyEcho(muLawToPcm16(changed))).toBe(true);
      expect(ref.isLikelyEcho(caller)).toBe(false);
    } finally {
      ref.dispose();
    }
  });

  it("keeps the padded head of a fragmented follow-up in the long readback scan at odd offsets", () => {
    const ref = referenceFor(new Uint8Array(24000).fill(0xff));
    ref.recordSent(prompt.subarray(0, frame));
    const next = readFileSync(
      "tests/fixtures/voice-audio-e2e/seeds/r05-barge-in.ulaw",
    ).subarray(2945, 3905);
    for (const part of [
      next.subarray(0, 5),
      next.subarray(5, 87),
      next.subarray(87),
    ]) {
      expect(ref.recordFollowUp("fragmented", part)).toBe(true);
    }
    const outgoing = muLawToPcm16(next);
    // Use just the duplicated head and its trailing silence, not the
    // contiguous next packet. Later chunks fill the head retroactively.
    const padded = new Int16Array(2 * frame);
    padded.set(outgoing.subarray(0, frame));
    const headReflection = pcm16ToMuLaw(
      Int16Array.from({ length: frame }, (_, i) =>
        Math.round(0.55 * (padded[i]! + padded[i + 79]!)),
      ),
    );
    expect(ref.isLikelyEcho(muLawToPcm16(headReflection))).toBe(true);
    for (const delay of [33, 79, 159, 239, 240]) {
      const packet = pcm16ToMuLaw(
        Int16Array.from({ length: frame }, (_, i) =>
          Math.round(0.55 * (outgoing[257 + i]! - outgoing[257 + i - delay]!)),
        ),
      );
      expect(ref.isLikelyEcho(muLawToPcm16(packet)), `delay ${delay}`).not.toBe(
        false,
      );
    }
    expect(ref.isLikelyEcho(caller)).toBe(false);
    ref.dispose();
  });

  it("fails closed (undefined) when Stage 2 peak verification exceeds the remaining budget on a dense readback", () => {
    let seed = 42;
    const ortho = Int16Array.from({ length: frame }, () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed >>> 18) - 8192;
    });
    const mixedPacket = pcm16ToMuLaw(
      Int16Array.from({ length: frame }, (_, i) =>
        Math.round(0.35 * caller[i]! + 0.9 * ortho[i]!),
      ),
    );
    const ref = new ConfirmationEchoReference();
    for (let i = 0; i < 6 * 8_000; i += frame) ref.recordSent(mixedPacket);
    expect(ref.isLikelyEcho(caller)).toBeUndefined();
    ref.dispose();
  });
});

describe("business confirmation packet windows", () => {
  function broadband(length: number) {
    let seed = 13;
    return pcm16ToMuLaw(
      Int16Array.from({ length }, () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return (seed >>> 18) - 8192;
      }),
    );
  }

  it("keeps all single-path offsets across blocks, history, both edges and opposite polarity", () => {
    const playback = broadband(8000);
    const history = new RecentCarrierAudio();
    history.recordSent("prior", prompt);
    const ref = history.beginReadback();
    try {
      for (let i = 0; i < playback.length; i += frame)
        ref.recordSent(playback.subarray(i, i + frame));
      const x = muLawToPcm16(playback);
      const now = performance.now() + 30000;
      // A single hit is pending until the short-answer check. It must
      // still reject the entire turn, including an echo from history.
      function rejectShort(packet: Int16Array) {
        ref.resetAnswer();
        expect(ref.checkAnswerPacket(packet, true, now)).toBe(false);
        for (let i = 1; i <= 15; i++)
          expect(
            ref.checkAnswerPacket(new Int16Array(frame), false, now + 20 * i),
          ).toBe(false);
        expect(ref.canIsolateAnswer()).toBe(false);
      }
      rejectShort(sent.subarray(0, frame));
      for (const start of [
        -90, 0, 63, 64, 65, 927, 928, 929, 1791, 4881, 7937,
      ]) {
        const packet = (offset: number) =>
          muLawToPcm16(
            pcm16ToMuLaw(
              Int16Array.from({ length: frame }, (_, i) =>
                Math.round(-0.6 * (x[offset + i] ?? 0)),
              ),
            ),
          );
        rejectShort(packet(start));
        ref.resetAnswer();
        const first = start === 7937 ? start - 7 * frame : start;
        for (let j = 0; j < 8; j++)
          expect(
            ref.checkAnswerPacket(
              packet(first + j * frame),
              true,
              now + 20 * j,
            ),
            String(start),
          ).toBe(j === 7);
      }
      ref.resetAnswer();
      expect(ref.checkAnswerPacket(caller, true, now)).toBe(false);
      expect(
        ref.checkAnswerPacket(new Int16Array(80), true, now),
      ).toBeUndefined();
      ref.resetAnswer();
      expect(ref.checkAnswerPacket(caller, true, now)).toBe(false);
      expect(ref.recordFollowUp("changed", prompt)).toBe(true);
      expect(ref.checkAnswerPacket(caller, true, now)).toBeUndefined();
    } finally {
      ref.dispose();
      history.clear();
    }
  });

  it.each([1, 2, 3])(
    "requires fixed gains and delays across three near or eight distant packets (%i paths)",
    (paths) => {
      const playback = broadband(8000);
      // A gap inside the echo has no energy. It still occupies its time slot.
      const start = 1600;
      playback.fill(255, start + frame, start + frame * 2 + 70);
      const x = muLawToPcm16(playback);
      const packets = Array.from({ length: 8 }, (_, j) =>
        muLawToPcm16(
          pcm16ToMuLaw(
            Int16Array.from({ length: frame }, (_, i) => {
              const k = start + j * frame + i;
              return Math.round(
                0.4 *
                  (x[k]! -
                    (paths >= 2 ? x[k + 33]! : 0) +
                    (paths === 3 ? x[k + 66]! : 0)) +
                  350 * Math.sin(i * 0.71),
              );
            }),
          ),
        ),
      );
      const ref = new RecentCarrierAudio().beginReadback();
      vi.useFakeTimers({ toFake: ["performance"] });
      try {
        for (let i = 0; i < playback.length; i += frame) {
          ref.recordSent(playback.subarray(i, i + frame));
          vi.advanceTimersByTime(20);
        }
        for (const delay of [800, 2000, 2001, 3000]) {
          ref.resetAnswer();
          const n = delay <= 2000 ? 3 : 8;
          for (let i = 0; i < n; i++) {
            const decision = ref.checkAnswerPacket(
              packets[i]!,
              i !== 1,
              start / 8 + delay + 20 * i,
            );
            expect(decision, "delay " + delay + " packet " + i).toBe(
              i === n - 1,
            );
          }
        }
      } finally {
        vi.useRealTimers();
        ref.dispose();
      }
    },
  );

  // Only the final eight-packet window spans both bursts. Noisy copies
  // pass the peak screen but fail the full fit. Separate them by more
  // than the reflection delay so that each needs its own full scan.
  function pendingWindow(copies: number, echo = false) {
    const history = new RecentCarrierAudio();
    history.recordSent("prior", prompt);
    const ref = history.beginReadback();
    history.clear();
    const playback = broadband(9 * frame);
    playback.fill(255, frame, 7 * frame + 66);
    const x = muLawToPcm16(playback);
    const answer = muLawToPcm16(
      pcm16ToMuLaw(
        Int16Array.from({ length: 8 * frame }, (_, i) =>
          Math.round(0.4 * (x[i]! - x[i + 33]! + x[i + 66]!)),
        ),
      ),
    );
    const decoy = pcm16ToMuLaw(
      answer.map((v, i) =>
        v === 0 ? 0 : Math.round(0.6 * v + 0.6 * x[(i + 79) % frame]!),
      ),
    );
    const pad = new Uint8Array(2 * frame).fill(255);
    for (const audio of [
      ...Array<Uint8Array>(copies).fill(decoy),
      ...(echo ? [playback] : []),
    ]) {
      for (const chunk of [pad, audio])
        for (let i = 0; i < chunk.length; i += frame)
          ref.recordSent(chunk.subarray(i, i + frame));
    }
    let now = performance.now() + 30000;
    const feed = (packet: Int16Array, voiced: boolean, left = 15) =>
      ref.checkAnswerPacket(packet, voiced, (now += 20), left);
    function speak(overflow = false) {
      for (let i = 0; i < 8; i++) expect(feed(caller, true)).toBe(false);
      for (let i = 0; i < 8; i++) {
        const result = feed(
          answer.subarray(i * frame, (i + 1) * frame),
          i === 0 || i === 7,
        );
        expect(result).toBe(overflow && i === 7 ? undefined : false);
      }
      // Ten voiced packets cannot bypass an unfinished fit.
      expect(ref.canIsolateAnswer()).toBe(false);
    }
    return { ref, speak, feed };
  }

  it.each([false, true])(
    "finishes a distant queued fit during silence (three-path echo=%s)",
    (echo) => {
      const { ref, speak, feed } = pendingWindow(20, echo);
      try {
        speak();
        let result: boolean | undefined = false;
        for (let i = 1; i <= 15 && result === false; i++)
          result = feed(new Int16Array(frame), false, 15 - i);
        expect(result).toBe(echo);
        expect(ref.canIsolateAnswer()).toBe(!echo);
      } finally {
        ref.dispose();
      }
    },
  );

  it("keeps unfinished work ineligible at 300 ms and discards it on reset or changed playback", () => {
    const { ref, speak, feed } = pendingWindow(90);
    try {
      speak();
      for (let i = 1; i <= 15; i++)
        expect(feed(new Int16Array(frame), false, 15 - i)).toBe(false);
      expect(ref.canIsolateAnswer()).toBe(false);
      ref.resetAnswer();
      for (let i = 0; i < 10; i++) expect(feed(caller, true)).toBe(false);
      expect(ref.canIsolateAnswer()).toBe(true);
      ref.resetAnswer();
      speak();
      expect(ref.recordFollowUp("new", prompt)).toBe(true);
      expect(feed(new Int16Array(frame), false)).toBeUndefined();
      expect(ref.canIsolateAnswer()).toBe(false);
    } finally {
      ref.dispose();
    }
  }, 15000);

  it("rejects and clears overflowing far candidates with prior audio", () => {
    const { ref, speak, feed } = pendingWindow(126);
    try {
      speak(true);
      for (let i = 0; i < 10; i++) expect(feed(caller, true)).toBe(false);
      expect(ref.canIsolateAnswer()).toBe(true);
    } finally {
      ref.dispose();
    }
  });

  it("refuses dense periodic candidates on exhaustion even after a valid onset", () => {
    const ref = new RecentCarrierAudio().beginReadback();
    try {
      const noise = broadband(frame);
      const x = muLawToPcm16(noise);
      for (let i = 0; i < 1500; i++) ref.recordSent(noise);
      const packet = x.map((v, i) =>
        Math.round(
          (v + x[(i + 33) % frame]! + x[(i + 66) % frame]!) / 3 +
            4500 * Math.sin(i * 1.3),
        ),
      );
      const now = performance.now();
      expect(ref.checkAnswerPacket(packet, true, now)).toBe(false);
      expect(ref.checkAnswerPacket(packet, true, now + 20)).toBe(false);
      expect(ref.checkAnswerPacket(packet, true, now + 40)).toBeUndefined();
      expect(ref.canIsolateAnswer()).toBe(false);
    } finally {
      ref.dispose();
    }
  });
});

// VOICE-ECHO-PLAYOUT-CLOCK-20261221: the real playback loop hands every
// frame of a readback to the PBX leg back to back, far faster than the leg
// actually plays it out -- `sentAt` must track the estimated playout
// timeline (RecentCarrierAudio.estimatePlayoutStart), never the mere
// hand-off instant, or the 2s near-field (3-frame) rule starves for
// anything recent enough to compare against.
describe("estimated playout clock (VOICE-ECHO-PLAYOUT-CLOCK-20261221)", () => {
  function clockBroadband(length: number) {
    let seed = 13;
    return pcm16ToMuLaw(
      Int16Array.from({ length }, () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return (seed >>> 18) - 8192;
      }),
    );
  }
  const playbackTone = clockBroadband(8_000);

  it("matches the paced-playout 3-frame near-field rejection when the readback is handed to the PBX in a burst", () => {
    const x = muLawToPcm16(playbackTone);
    const start = 1_600;
    const packets = Array.from({ length: 3 }, (_, j) =>
      muLawToPcm16(
        pcm16ToMuLaw(
          Int16Array.from({ length: frame }, (_, i) => {
            const k = start + j * frame + i;
            return Math.round(0.4 * x[k]! + 350 * Math.sin(i * 0.71));
          }),
        ),
      ),
    );
    function decisionsFor(paced: boolean, delayMs: number) {
      vi.useFakeTimers({ toFake: ["performance"] });
      try {
        const history = new RecentCarrierAudio();
        const ref = history.beginReadback();
        for (let i = 0; i < playbackTone.length; i += frame) {
          if (paced) {
            ref.recordSent(playbackTone.subarray(i, i + frame));
            vi.advanceTimersByTime(20);
          } else {
            // The whole readback is sent in one synchronous burst --
            // `performance.now()` never advances during this loop.
            ref.recordSent(
              playbackTone.subarray(i, i + frame),
              history.estimatePlayoutStart(frame),
            );
          }
        }
        const results: (boolean | undefined)[] = [];
        for (let i = 0; i < 3; i++)
          results.push(
            ref.checkAnswerPacket(
              packets[i]!,
              true,
              start / 8 + delayMs + 20 * i,
            ),
          );
        ref.dispose();
        return results;
      } finally {
        vi.useRealTimers();
      }
    }
    for (const delayMs of [800, 1_900]) {
      expect(decisionsFor(false, delayMs), `delay ${delayMs}`).toEqual(
        decisionsFor(true, delayMs),
      );
    }
    expect(decisionsFor(true, 800)).toEqual([false, false, true]);
  });

  it("advances each frame's start from the later of real time and the previous frame's estimated completion", () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const history = new RecentCarrierAudio();
      const starts = Array.from({ length: 5 }, () =>
        history.estimatePlayoutStart(frame),
      );
      // 20ms/frame reconstructed purely from the running clock, even though
      // real time (frozen under fake timers) never advanced.
      expect(starts).toEqual([0, 20, 40, 60, 80]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resumes from real time instead of compounding drift after a MEDIA_XOFF/XON-style backpressure pause", () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const history = new RecentCarrierAudio();
      history.estimatePlayoutStart(frame); // ends at 20
      history.estimatePlayoutStart(frame); // ends at 40
      // MEDIA_XOFF held the leg; MEDIA_XON only released the next frame
      // 500ms of real time later -- longer than the two queued frames'
      // own 40ms of estimated playout, so the pause is itself the longer
      // interval and must win.
      vi.advanceTimersByTime(500);
      expect(history.estimatePlayoutStart(frame)).toBe(500);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never lets a flush (barge-in, stop, or a generation/ownership change) carry stale drift into what comes next", () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const driftedWithoutReset = new RecentCarrierAudio();
      const resetAfterFlush = new RecentCarrierAudio();
      for (let i = 0; i < 50; i++) {
        driftedWithoutReset.estimatePlayoutStart(frame);
        resetAfterFlush.estimatePlayoutStart(frame);
      }
      // Both drifted ~1000ms ahead of real time from the burst above.
      vi.advanceTimersByTime(5);
      // The route's `sink.clear()` calls this on every real PBX flush
      // (`fence.localClear()`/`transfer()`): barge-in, stop, and every
      // generation/ownership switch all route through it.
      resetAfterFlush.resetPlayoutClock();
      expect(driftedWithoutReset.estimatePlayoutStart(frame)).toBe(1_000);
      expect(resetAfterFlush.estimatePlayoutStart(frame)).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("RecentCarrierAudio.clear() also resets the estimated playout clock", () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const history = new RecentCarrierAudio();
      for (let i = 0; i < 10; i++) history.estimatePlayoutStart(frame);
      vi.advanceTimersByTime(3);
      history.clear();
      expect(history.estimatePlayoutStart(frame)).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an ordinary response that resumes right after a readback on the same estimated playout timeline", () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const history = new RecentCarrierAudio();
      const ref = history.beginReadback();
      // The readback itself is burst-sent, like the real playback loop.
      for (let i = 0; i < 10; i++)
        ref.recordSent(
          prompt.subarray(0, frame),
          history.estimatePlayoutStart(frame),
        );
      // No barge-in or flush happened: the next ordinary business response
      // starts right away, still burst-sent, on the SAME shared clock.
      const sentAt = history.estimatePlayoutStart(frame);
      expect(sentAt).toBe(200); // continues the readback's 10*20ms, not "now"
      expect(
        ref.recordFollowUp("next", prompt.subarray(0, frame), sentAt),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the true 20ms playout cadence through a full burst-sent 30s readback, and still retires on overflow", () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const history = new RecentCarrierAudio();
      const ref = history.beginReadback();
      const silence = new Uint8Array(frame).fill(0xff);
      let sentAt = -1;
      for (let i = 0; i < prompt.length; i += frame) {
        sentAt = history.estimatePlayoutStart(frame);
        ref.recordSent(prompt.subarray(i, i + frame), sentAt);
      }
      for (let i = prompt.length; i < 30 * 8_000; i += frame) {
        sentAt = history.estimatePlayoutStart(frame);
        ref.recordSent(silence, sentAt);
      }
      // Burst-sending the whole 30s readback still reconstructs the true
      // 20ms-per-frame playout cadence, exactly like a paced send would.
      expect(sentAt).toBe(((30 * 8_000) / frame - 1) * 20);
      expect(ref.isLikelyEcho(replay(277, -0.45))).toBe(true);
      expect(ref.isLikelyEcho(caller)).toBe(false);
      // One more frame overflows MAX_SAMPLES -- retirement is unaffected by
      // the timing change.
      ref.recordSent(silence, history.estimatePlayoutStart(frame));
      expect(ref.isLikelyEcho(caller)).toBeUndefined();
      expect(ref.isLikelyEcho(replay(277, -0.45))).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // F2 (2026-12-21 retire): Gemini's ordinary-response path hands an
  // entire multi-frame delta to `writePbxAudio`/`recordFollowUp` as ONE
  // chunk, timed with a single `estimatePlayoutStart(chunk.length)` call --
  // unlike the readback path above, which always calls
  // `estimatePlayoutStart(frame)` once per 20 ms frame. Stamping every
  // sample of that one big chunk with the single start time it was handed
  // off at (instead of each frame's own later estimated instant) made a
  // burst multi-frame delta disagree with the same audio delivered
  // frame-by-frame.
  it("matches the paced per-frame decision when an entire multi-frame ordinary response is handed to recordFollowUp as one chunk", () => {
    const x = muLawToPcm16(playbackTone);
    const start = 1_600;
    const packets = Array.from({ length: 3 }, (_, j) =>
      muLawToPcm16(
        pcm16ToMuLaw(
          Int16Array.from({ length: frame }, (_, i) => {
            const k = start + j * frame + i;
            return Math.round(0.4 * x[k]! + 350 * Math.sin(i * 0.71));
          }),
        ),
      ),
    );
    function decisionsFor(oneChunk: boolean, delayMs: number) {
      vi.useFakeTimers({ toFake: ["performance"] });
      try {
        const history = new RecentCarrierAudio();
        const ref = history.beginReadback();
        // A short readback frame first, purely so `recordFollowUp` below
        // has an audible reference to extend (mirrors the real route,
        // which always plays a readback before any ordinary response).
        ref.recordSent(
          prompt.subarray(0, frame),
          history.estimatePlayoutStart(frame),
        );
        if (oneChunk) {
          const sentAt = history.estimatePlayoutStart(playbackTone.length);
          expect(ref.recordFollowUp("ordinary", playbackTone, sentAt)).toBe(
            true,
          );
        } else {
          for (let i = 0; i < playbackTone.length; i += frame) {
            const sentAt = history.estimatePlayoutStart(frame);
            expect(
              ref.recordFollowUp(
                "ordinary",
                playbackTone.subarray(i, i + frame),
                sentAt,
              ),
            ).toBe(true);
          }
        }
        const results: (boolean | undefined)[] = [];
        for (let i = 0; i < 3; i++)
          results.push(
            ref.checkAnswerPacket(
              packets[i]!,
              true,
              start / 8 + delayMs + 20 * i,
            ),
          );
        ref.dispose();
        return results;
      } finally {
        vi.useRealTimers();
      }
    }
    for (const delayMs of [800, 1_900]) {
      expect(decisionsFor(true, delayMs), `delay ${delayMs}`).toEqual(
        decisionsFor(false, delayMs),
      );
    }
    expect(decisionsFor(false, 800)).toEqual([false, false, true]);
  });

  // F2 (2026-12-21 second retire): the fix above still reset its own
  // per-sample frame floor to 0 at the START of every `recordFollowUp`
  // chunk, so a provider delta whose boundary falls MID-frame (not a
  // multiple of FRAME, as real deltas do -- e.g. a 2000-sample delta
  // followed by a 2800-sample one) silently dropped the 140-sample
  // residual the first chunk left behind instead of continuing to count
  // it, understating every later sample's playout time by up to one
  // frame. Split the same ordinary response at a non-frame-aligned offset
  // and require the exact same decisions as the frame-by-frame baseline.
  it("matches the paced per-frame decision when a multi-frame ordinary response is split at a non-frame-aligned offset", () => {
    const x = muLawToPcm16(playbackTone);
    const start = 1_600;
    const packets = Array.from({ length: 3 }, (_, j) =>
      muLawToPcm16(
        pcm16ToMuLaw(
          Int16Array.from({ length: frame }, (_, i) => {
            const k = start + j * frame + i;
            return Math.round(0.4 * x[k]! + 350 * Math.sin(i * 0.71));
          }),
        ),
      ),
    );
    function decisionsFor(splits: number[], delayMs: number) {
      vi.useFakeTimers({ toFake: ["performance"] });
      try {
        const history = new RecentCarrierAudio();
        const ref = history.beginReadback();
        ref.recordSent(
          prompt.subarray(0, frame),
          history.estimatePlayoutStart(frame),
        );
        let offset = 0;
        for (const splitLength of splits) {
          const chunk = playbackTone.subarray(offset, offset + splitLength);
          const sentAt = history.estimatePlayoutStart(chunk.length);
          expect(ref.recordFollowUp("ordinary", chunk, sentAt)).toBe(true);
          offset += splitLength;
        }
        expect(offset).toBe(playbackTone.length);
        const results: (boolean | undefined)[] = [];
        for (let i = 0; i < 3; i++)
          results.push(
            ref.checkAnswerPacket(
              packets[i]!,
              true,
              start / 8 + delayMs + 20 * i,
            ),
          );
        ref.dispose();
        return results;
      } finally {
        vi.useRealTimers();
      }
    }
    const frameByFrame = Array.from(
      { length: playbackTone.length / frame },
      () => frame,
    );
    for (const delayMs of [800, 1_900, 2_010]) {
      expect(
        decisionsFor([500, playbackTone.length - 500], delayMs),
        `delay ${delayMs}`,
      ).toEqual(decisionsFor(frameByFrame, delayMs));
    }
  });

  // F1 (2026-12-21 retire): `awaitPlaybackBoundary` is the one
  // authoritative signal that a readback genuinely finished playing. If
  // the real completion lands later than every `estimatePlayoutStart`
  // hand-off assumed (the PBX leg delayed the actual start of audible
  // playout), the near-field window around those frames must only widen,
  // never shrink.
  it("reconcilePlayoutBoundary widens (never shrinks) the near-field window when the real boundary lands later than estimated", () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const history = new RecentCarrierAudio();
      const baseline = history.estimatePlayoutStart(0);
      for (let i = 0; i < 10; i++) history.estimatePlayoutStart(frame); // ends at 200
      // The PBX leg actually finished playing 300ms later than every
      // hand-off assumed.
      const delta = history.reconcilePlayoutBoundary(baseline, 500);
      expect(delta).toBe(300);
      // Every timestamp recorded since `baseline` moved forward by the
      // same 300ms gap -- it can only ever widen the near-field window
      // around them, never narrow it.
      expect(history.estimatePlayoutStart(0)).toBe(500);
      // A later, genuinely-earlier-or-equal boundary never pulls the
      // generous existing estimate back (that would shrink the window).
      expect(history.reconcilePlayoutBoundary(baseline, 500)).toBe(0);
      expect(history.reconcilePlayoutBoundary(baseline, 100)).toBe(0);
      expect(history.estimatePlayoutStart(0)).toBe(500);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shiftSentAtFrom mirrors a playout-boundary reconciliation onto this readback's own timeline", () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const history = new RecentCarrierAudio();
      const ref = history.beginReadback();
      const baseline = history.estimatePlayoutStart(0);
      const packets = Array.from({ length: 3 }, (_, j) =>
        muLawToPcm16(
          pcm16ToMuLaw(
            Int16Array.from({ length: frame }, (_, i) => {
              const k = j * frame + i;
              return Math.round(
                0.4 * muLawToPcm16(playbackTone)[k]! + 350 * Math.sin(i * 0.71),
              );
            }),
          ),
        ),
      );
      for (let i = 0; i < 5; i++) {
        const sentAt = history.estimatePlayoutStart(frame);
        ref.recordSent(
          playbackTone.subarray(i * frame, (i + 1) * frame),
          sentAt,
        );
      }
      // The PBX actually finished playing those 5 frames 300ms later than
      // estimated (ends at 100 -> real boundary at 400).
      const delta = history.reconcilePlayoutBoundary(baseline, 400);
      expect(delta).toBe(300);
      ref.shiftSentAtFrom(baseline, delta);
      // The near-field rule at an arrival time consistent with the
      // *corrected* (later) timeline still finds the 3-frame echo -- it
      // would have fallen outside an uncorrected, too-early near window.
      const results = [0, 1, 2].map((i) =>
        ref.checkAnswerPacket(packets[i]!, true, 400 + 1_900 + 20 * i),
      );
      expect(results).toEqual([false, false, true]);
      ref.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps frame-1 and per-frame ReflectionBounds work with 3s speech history and cancels on dispose", () => {
    const speech = readFileSync(
      "tests/fixtures/voice-audio-e2e/seeds/r05-barge-in.ulaw",
    );
    const historyAudio = new Uint8Array(3 * 8_000);
    for (let offset = 0; offset < historyAudio.length; offset += speech.length) {
      historyAudio.set(
        speech.subarray(0, Math.min(speech.length, historyAudio.length - offset)),
        offset,
      );
    }
    const history = new RecentCarrierAudio();
    history.recordSent("prior", historyAudio, 1_000);
    const ref = history.beginReadback();
    try {
      expect(JSON.stringify(ref)).toBe("{}");
      expect(Object.getOwnPropertyNames(ref)).toEqual([]);
      const before = ref.getBoundsIndexState();
      expect(before.indexedSamples).toBe(0);
      expect(before.scheduled).toBe(true);
      let prev = before;
      for (let i = 0; i < 40; i++) {
        ref.recordSent(
          speech.subarray((i * frame) % speech.length, ((i * frame) % speech.length) + frame),
          history.estimatePlayoutStart(frame),
        );
        const next = ref.getBoundsIndexState();
        expect(next.totalWork - prev.totalWork, `frame ${i + 1}`).toBeLessThanOrEqual(
          BOUNDS_STEP_PRODUCTS,
        );
        prev = next;
      }
      expect(prev.indexedSamples).toBeGreaterThan(0);
      expect(prev.indexedSamples).toBeLessThan(prev.stableSamples);
      ref.dispose();
      const disposed = ref.getBoundsIndexState();
      expect(disposed.disposed).toBe(true);
      expect(disposed.scheduled).toBe(false);
      expect(disposed.indexedSamples).toBe(0);
      expect(disposed.stableSamples).toBe(0);
    } finally {
      ref.dispose();
      history.clear();
    }
  });
});
