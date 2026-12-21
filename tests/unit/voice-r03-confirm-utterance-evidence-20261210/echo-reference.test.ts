import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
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

  const corpus = process.env.DRTS_CONFIRMATION_PCMU;
  if (corpus) {
    it("reproduces the isolated frame 19 collision on the 24.92s single-rider readback", () => {
      const outgoing = readFileSync(`${corpus}/summary.ulaw`);
      const answer = readFileSync(`${corpus}/reject.ulaw`);
      expect(outgoing.length).toBe(1246 * frame);
      const ref = referenceFor(outgoing);
      try {
        const pcm = muLawToPcm16(answer);
        expect(ref.isLikelyEcho(pcm.subarray(19 * frame, 20 * frame))).toBe(
          true,
        );
      } finally {
        ref.dispose();
      }
    });
  }

  it.each([false, true])(
    "screens a 24.92s Mandarin readback with repeated history=%s",
    (repeat) => {
      const seed = readFileSync(
        "tests/fixtures/voice-audio-e2e/seeds/r05-barge-in.ulaw",
      );
      const audio = Buffer.concat([seed, seed, seed, seed], 1246 * frame);
      const ref = new ConfirmationEchoReference(
        repeat ? [audio.subarray(-24000)] : [],
      );
      try {
        for (let i = 0; i < audio.length; i += frame)
          ref.recordSent(audio.subarray(i, i + frame));
        for (const frequency of [1501, 1661])
          expect(
            ref.isLikelyEcho(muLawToPcm16(makeSpeechMuLawFrame(frequency))),
          ).toBe(false);
        const played = muLawToPcm16(audio);
        expect(ref.isLikelyEcho(played.subarray(2945, 2945 + frame))).toBe(
          true,
        );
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
