import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  muLawToPcm16,
  pcm16ToMuLaw,
} from "../../../apps/voice-media-worker/src/media/audio-codec";
import {
  BOUNDS_STEP_PRODUCTS,
  BOUNDS_STEP_SAMPLES,
  ConfirmationEchoReference,
  RecentCarrierAudio,
} from "../../../apps/voice-media-worker/src/media/confirmation-echo-reference";

const FRAME = 160;
const HISTORY_SAMPLES = 3 * 8_000;
const MAX_SAMPLES = 30 * 8_000;
const RESPONSE_BOUNDARY = 4 * FRAME;
const RAMP_SAMPLES = 240;

function loadSpeech(length: number): Uint8Array {
  const seed = readFileSync(
    "tests/fixtures/voice-audio-e2e/seeds/r05-barge-in.ulaw",
  );
  const out = new Uint8Array(length);
  for (let offset = 0; offset < length; offset += seed.length) {
    out.set(
      seed.subarray(0, Math.min(seed.length, length - offset)),
      offset,
    );
  }
  return out;
}

function makeSignal(length: number, freq: number, overtone: number): Uint8Array {
  return pcm16ToMuLaw(
    Int16Array.from({ length }, (_, i) => {
      const t = (2 * Math.PI * i) / 8_000;
      return Math.round(6200 * Math.sin(freq * t) + 2500 * Math.sin(overtone * t));
    }),
  );
}

function makeBroadband(length: number, seedInit = 13): Uint8Array {
  let seed = seedInit;
  return pcm16ToMuLaw(
    Int16Array.from({ length }, () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed >>> 18) - 8192;
    }),
  );
}

function makeReplay(
  pcm: Int16Array,
  start: number,
  gains: readonly [number, number][],
  size = FRAME,
): Int16Array {
  const mixed = Int16Array.from({ length: size }, (_, i) => {
    let sum = 0;
    for (const [offset, gain] of gains) {
      sum += gain * (pcm[start + offset + i] ?? 0);
    }
    return Math.round(sum);
  });
  return muLawToPcm16(pcm16ToMuLaw(mixed));
}

function flushImmediate(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function waitForIndexComplete(ref: ConfirmationEchoReference): Promise<{
  turns: number;
  turnWork: number[];
  turnSamples: number[];
}> {
  const turnWork: number[] = [];
  const turnSamples: number[] = [];
  let turns = 0;
  let prev = ref.getBoundsIndexState();
  while (!prev.complete && !prev.disposed) {
    await flushImmediate();
    turns++;
    const next = ref.getBoundsIndexState();
    turnWork.push(next.totalWork - prev.totalWork);
    turnSamples.push(next.indexedSamples - prev.indexedSamples);
    prev = next;
    if (turns > 500) {
      throw new Error(
        `Background indexing did not finish in 500 turns: ${JSON.stringify(prev)}`,
      );
    }
  }
  return { turns, turnWork, turnSamples };
}

function seedFullHistory(audio: Uint8Array): RecentCarrierAudio {
  const history = new RecentCarrierAudio();
  history.recordSent("prior", audio.subarray(0, HISTORY_SAMPLES), 1_000);
  return history;
}

describe("incremental ReflectionBounds history indexing", () => {
  it("caps synchronous work on frame 1 and every subsequent frame with 3s speech history", () => {
    const historyAudio = loadSpeech(HISTORY_SAMPLES);
    const readbackAudio = makeBroadband(250 * FRAME, 31);
    const history = seedFullHistory(historyAudio);
    const ref = history.beginReadback();

    try {
      const initial = ref.getBoundsIndexState();
      expect(initial.indexedSamples).toBe(0);
      expect(initial.stableSamples).toBe(HISTORY_SAMPLES);
      expect(initial.complete).toBe(false);
      expect(initial.scheduled).toBe(true);
      expect(initial.steps).toBe(0);
      expect(initial.totalWork).toBe(0);

      let prev = initial;
      const frameDeltas: { work: number; samples: number; beforeIndexed: number }[] = [];
      let completedAtFrame = -1;

      for (let f = 0; f < 250; f++) {
        const frame = readbackAudio.subarray(f * FRAME, (f + 1) * FRAME);
        ref.recordSent(frame, history.estimatePlayoutStart(FRAME));
        const next = ref.getBoundsIndexState();
        const deltaWork = next.totalWork - prev.totalWork;
        const deltaSamples = next.indexedSamples - prev.indexedSamples;
        frameDeltas.push({
          work: deltaWork,
          samples: deltaSamples,
          beforeIndexed: prev.indexedSamples,
        });
        // Real speech contains silent intervals (cost 2/sample), so work is
        // the exact CPU bound across all frames including frame 1.
        expect(deltaWork, `frame ${f + 1} work`).toBeLessThanOrEqual(
          BOUNDS_STEP_PRODUCTS,
        );
        if (completedAtFrame === -1 && next.complete) {
          completedAtFrame = f + 1;
        }
        prev = next;
      }

      // Frame 1 must not process the entire 3s history in one shot.
      expect(frameDeltas[0]!.samples).toBeLessThan(HISTORY_SAMPLES);
      expect(frameDeltas[0]!.work).toBeLessThanOrEqual(BOUNDS_STEP_PRODUCTS);
      // Even under synchronous burst sends without event-loop yields,
      // +1 frame net catch-up per frame finishes before the 250-frame readback ends.
      expect(completedAtFrame).toBeGreaterThan(1);
      expect(completedAtFrame).toBeLessThanOrEqual(250);
      expect(prev.complete).toBe(true);
      expect(prev.indexedSamples).toBe(prev.stableSamples);
      expect(prev.scheduled).toBe(false);
    } finally {
      ref.dispose();
      history.clear();
    }

    // With continuous active (non-silent) 3s broadband history, every post-ramp
    // frame also strictly advances at most BOUNDS_STEP_SAMPLES (320) samples.
    const denseHistoryAudio = makeBroadband(HISTORY_SAMPLES, 41);
    const denseHistory = seedFullHistory(denseHistoryAudio);
    const denseRef = denseHistory.beginReadback();
    try {
      let prev = denseRef.getBoundsIndexState();
      let completedAtFrame = -1;
      for (let f = 0; f < 250; f++) {
        const frame = readbackAudio.subarray(f * FRAME, (f + 1) * FRAME);
        denseRef.recordSent(frame, denseHistory.estimatePlayoutStart(FRAME));
        const next = denseRef.getBoundsIndexState();
        const deltaWork = next.totalWork - prev.totalWork;
        const deltaSamples = next.indexedSamples - prev.indexedSamples;
        expect(deltaWork, `dense frame ${f + 1} work`).toBeLessThanOrEqual(
          BOUNDS_STEP_PRODUCTS,
        );
        if (prev.indexedSamples >= RAMP_SAMPLES) {
          expect(
            deltaSamples,
            `dense frame ${f + 1} samples`,
          ).toBeLessThanOrEqual(BOUNDS_STEP_SAMPLES);
        }
        if (completedAtFrame === -1 && next.complete) {
          completedAtFrame = f + 1;
        }
        prev = next;
      }
      expect(completedAtFrame).toBeGreaterThan(1);
      expect(completedAtFrame).toBeLessThanOrEqual(250);
      expect(prev.complete).toBe(true);
    } finally {
      denseRef.dispose();
      denseHistory.clear();
    }
  });

  it("indexes 3s history across multiple event-loop turns before frame 1 arrives", async () => {
    const historyAudio = loadSpeech(HISTORY_SAMPLES);
    const frame1 = makeBroadband(FRAME, 99);
    const history = seedFullHistory(historyAudio);
    const ref = history.beginReadback();

    try {
      expect(ref.getBoundsIndexState().indexedSamples).toBe(0);
      expect(ref.getBoundsIndexState().scheduled).toBe(true);

      const { turns, turnWork, turnSamples } = await waitForIndexComplete(ref);
      expect(turns).toBeGreaterThan(10);
      for (let i = 0; i < turns; i++) {
        expect(turnWork[i]!, `turn ${i + 1} work`).toBeGreaterThan(0);
        expect(turnWork[i]!, `turn ${i + 1} work`).toBeLessThanOrEqual(
          BOUNDS_STEP_PRODUCTS,
        );
        expect(turnSamples[i]!, `turn ${i + 1} samples`).toBeGreaterThan(0);
      }

      const beforeFrame1 = ref.getBoundsIndexState();
      expect(beforeFrame1.complete).toBe(true);
      expect(beforeFrame1.indexedSamples).toBe(HISTORY_SAMPLES);
      expect(beforeFrame1.scheduled).toBe(false);

      // Once background indexing completed during TTS wait, frame 1 only
      // indexes the response boundary + frame 1 itself.
      ref.recordSent(frame1, history.estimatePlayoutStart(FRAME));
      const afterFrame1 = ref.getBoundsIndexState();
      expect(afterFrame1.totalWork - beforeFrame1.totalWork).toBeLessThanOrEqual(
        BOUNDS_STEP_PRODUCTS,
      );
      if (!afterFrame1.complete) {
        const tail = await waitForIndexComplete(ref);
        for (const work of tail.turnWork) {
          expect(work).toBeLessThanOrEqual(BOUNDS_STEP_PRODUCTS);
        }
      }
      expect(ref.getBoundsIndexState().complete).toBe(true);
    } finally {
      ref.dispose();
      history.clear();
    }
  });

  it("caps synchronous work on multi-frame recordFollowUp chunks and finishes in background turns", async () => {
    const history = new RecentCarrierAudio();
    const ref = history.beginReadback();
    try {
      ref.recordSent(makeSignal(FRAME, 413, 727), history.estimatePlayoutStart(FRAME));
      const followUp = makeBroadband(40 * FRAME, 77);
      const before = ref.getBoundsIndexState();
      expect(
        ref.recordFollowUp(
          "follow-up-1",
          followUp,
          history.estimatePlayoutStart(followUp.length),
        ),
      ).toBe(true);
      const after = ref.getBoundsIndexState();
      expect(after.totalWork - before.totalWork).toBeLessThanOrEqual(
        BOUNDS_STEP_PRODUCTS,
      );
      expect(after.complete).toBe(false);
      expect(after.scheduled).toBe(true);

      const bg = await waitForIndexComplete(ref);
      expect(bg.turns).toBeGreaterThan(1);
      for (const work of bg.turnWork) {
        expect(work).toBeLessThanOrEqual(BOUNDS_STEP_PRODUCTS);
      }
      expect(ref.getBoundsIndexState().complete).toBe(true);
    } finally {
      ref.dispose();
      history.clear();
    }
  });

  it("preserves conservative indeterminate behavior while incomplete and matches completed verdicts", async () => {
    const historyAudio = loadSpeech(HISTORY_SAMPLES);
    const historyPcm = muLawToPcm16(historyAudio);
    const readbackAudio = makeBroadband(640, 53);
    const readbackPcm = muLawToPcm16(readbackAudio);
    const caller = muLawToPcm16(makeSignal(FRAME, 233, 1123));

    const incompleteHistory = seedFullHistory(historyAudio);
    const completeHistory = seedFullHistory(historyAudio);
    const completeRef = completeHistory.beginReadback();
    let incompleteRef: ConfirmationEchoReference | undefined;

    try {
      // Wait for completeRef to finish indexing BEFORE creating incompleteRef,
      // otherwise completeRef's event-loop yields would advance incompleteRef too.
      for (let i = 0; i < readbackAudio.length; i += FRAME) {
        completeRef.recordSent(
          readbackAudio.subarray(i, i + FRAME),
          completeHistory.estimatePlayoutStart(FRAME),
        );
      }
      await waitForIndexComplete(completeRef);

      const activeIncompleteRef = incompleteHistory.beginReadback();
      incompleteRef = activeIncompleteRef;
      for (let i = 0; i < readbackAudio.length; i += FRAME) {
        activeIncompleteRef.recordSent(
          readbackAudio.subarray(i, i + FRAME),
          incompleteHistory.estimatePlayoutStart(FRAME),
        );
      }

      // Confirm incompleteRef is genuinely still mid-index.
      expect(activeIncompleteRef.getBoundsIndexState().complete).toBe(false);
      expect(completeRef.getBoundsIndexState().complete).toBe(true);

      const vectors: { name: string; input: Int16Array }[] = [
        {
          name: "single-path history echo",
          input: makeReplay(historyPcm, 5000, [[0, 0.7]]),
        },
        {
          name: "short-delay (<=32) two-path history echo",
          input: makeReplay(historyPcm, 5000, [
            [0, 0.5],
            [-17, -0.5],
          ]),
        },
        {
          name: "extended-delay (33..240) two-path history echo",
          input: makeReplay(historyPcm, 12000, [
            [0, 0.5],
            [-79, 0.5],
          ]),
        },
        {
          name: "extended-delay odd lag (239) readback echo",
          input: makeReplay(readbackPcm, 257, [
            [0, 0.5],
            [-239, -0.5],
          ]),
        },
        {
          name: "three-path history echo",
          input: makeReplay(historyPcm, 10000, [
            [0, 0.4],
            [-41, -0.4],
            [-137, 0.4],
          ]),
        },
        {
          name: "independent caller speech",
          input: caller,
        },
      ];

      // While incomplete: never flip an echo/indeterminate verdict to false.
      const beforeResults = vectors.map((v) => ({
        name: v.name,
        incomplete: activeIncompleteRef.isLikelyEcho(v.input),
        complete: completeRef.isLikelyEcho(v.input),
      }));

      for (const r of beforeResults) {
        if (r.complete === true || r.complete === undefined) {
          expect(r.incomplete, `incomplete ${r.name}`).not.toBe(false);
        }
      }

      // Single-path and short-delay echoes are still immediately caught.
      expect(beforeResults[0]!.incomplete).toBe(true);
      expect(beforeResults[1]!.incomplete).toBe(true);

      // Once incompleteRef finishes background indexing, every verdict matches identically.
      await waitForIndexComplete(activeIncompleteRef);
      for (const v of vectors) {
        expect(
          activeIncompleteRef.isLikelyEcho(v.input),
          `completed ${v.name}`,
        ).toBe(completeRef.isLikelyEcho(v.input));
      }
    } finally {
      incompleteRef?.dispose();
      completeRef.dispose();
      incompleteHistory.clear();
      completeHistory.clear();
    }
  });

  it("matches verdict across no history, short history, 3s multi-response, clipped head, odd offsets, and 30s readback", async () => {
    const speech = loadSpeech(HISTORY_SAMPLES);
    const caller = muLawToPcm16(makeSignal(FRAME, 233, 1123));
    const broadband = makeBroadband(24_000, 31);
    const bbPcm = muLawToPcm16(broadband);
    const prompt = makeSignal(6 * FRAME, 413, 727);
    const promptPcm = muLawToPcm16(prompt);

    async function runPair(
      buildHistory: () => { history: RecentCarrierAudio; ref: ConfirmationEchoReference },
      readback: Uint8Array,
      vectors: { name: string; input: Int16Array }[],
    ) {
      const a = buildHistory();
      const b = buildHistory();
      try {
        await waitForIndexComplete(a.ref);
        for (let i = 0; i < readback.length; i += FRAME) {
          const slice = readback.subarray(i, Math.min(readback.length, i + FRAME));
          a.ref.recordSent(slice, a.history.estimatePlayoutStart(slice.length));
          b.ref.recordSent(slice, b.history.estimatePlayoutStart(slice.length));
        }
        await waitForIndexComplete(a.ref);
        await waitForIndexComplete(b.ref);
        for (const v of vectors) {
          expect(b.ref.isLikelyEcho(v.input), v.name).toBe(
            a.ref.isLikelyEcho(v.input),
          );
        }
      } finally {
        a.ref.dispose();
        b.ref.dispose();
        a.history.clear();
        b.history.clear();
      }
    }

    // 1. No history
    await runPair(
      () => {
        const history = new RecentCarrierAudio();
        return { history, ref: history.beginReadback() };
      },
      prompt,
      [
        { name: "no-history echo", input: makeReplay(promptPcm, 173, [[0, -0.5]]) },
        { name: "no-history caller", input: caller },
      ],
    );

    // 2. Short history (960 samples)
    await runPair(
      () => {
        const history = new RecentCarrierAudio();
        history.recordSent("short", prompt, 1_000);
        return { history, ref: history.beginReadback() };
      },
      broadband.subarray(0, 640),
      [
        { name: "short-history prior echo", input: makeReplay(promptPcm, 160, [[0, 0.6]]) },
        { name: "short-history caller", input: caller },
      ],
    );

    // 3. Full 3s multi-response history + odd offsets/delays
    await runPair(
      () => {
        const history = new RecentCarrierAudio();
        history.recordSent("r1", speech.subarray(0, 12_000), 1_000);
        history.recordSent("r2", broadband.subarray(0, 12_000), 2_500);
        return { history, ref: history.beginReadback() };
      },
      broadband.subarray(12_000, 12_000 + 20 * FRAME),
      [
        {
          name: "odd-offset delay-33",
          input: makeReplay(bbPcm, 257, [
            [0, 0.5],
            [-33, 0.5],
          ]),
        },
        {
          name: "odd-offset delay-239",
          input: makeReplay(bbPcm, 2705, [
            [0, 0.5],
            [-239, -0.5],
          ]),
        },
        { name: "3s-multi caller", input: caller },
      ],
    );

    // 4. Clipped history head (< 80 samples fragment)
    await runPair(
      () => {
        const history = new RecentCarrierAudio();
        history.recordSent("old", prompt.subarray(0, FRAME), 1_000);
        history.recordSent(
          "tail",
          new Uint8Array(HISTORY_SAMPLES - 63).fill(0xff),
          1_020,
        );
        return { history, ref: history.beginReadback() };
      },
      speech.subarray(0, 4800),
      [
        {
          name: "clipped-head fragment",
          input: (() => {
            const clipped = new Int16Array(FRAME);
            clipped.set(promptPcm.subarray(FRAME - 63, FRAME), 32);
            return clipped;
          })(),
        },
        { name: "clipped-head caller", input: caller },
      ],
    );

    // 5. Full 30s readback + overflow retirement
    const fullHistory = new RecentCarrierAudio();
    const fullRef = fullHistory.beginReadback();
    try {
      const silence = new Uint8Array(FRAME).fill(0xff);
      for (let i = 0; i < prompt.length; i += FRAME) {
        fullRef.recordSent(
          prompt.subarray(i, i + FRAME),
          fullHistory.estimatePlayoutStart(FRAME),
        );
      }
      for (let i = prompt.length; i < MAX_SAMPLES; i += FRAME) {
        fullRef.recordSent(silence, fullHistory.estimatePlayoutStart(FRAME));
      }
      await waitForIndexComplete(fullRef);
      expect(fullRef.isLikelyEcho(makeReplay(promptPcm, 277, [[0, -0.45]]))).toBe(
        true,
      );
      expect(fullRef.isLikelyEcho(caller)).toBe(false);
      // One more frame overflows MAX_SAMPLES and stops indexing cleanly.
      fullRef.recordSent(silence, fullHistory.estimatePlayoutStart(FRAME));
      const overflowState = fullRef.getBoundsIndexState();
      expect(overflowState.disposed).toBe(true);
      expect(overflowState.scheduled).toBe(false);
      expect(overflowState.indexedSamples).toBe(0);
      expect(overflowState.stableSamples).toBe(0);
      expect(fullRef.isLikelyEcho(caller)).toBeUndefined();
    } finally {
      fullRef.dispose();
      fullHistory.clear();
    }
  });

  it("stops background indexing on dispose, leaves no residual audio, and unrefs timers", async () => {
    const clearSpy = vi.spyOn(globalThis, "clearImmediate");
    const unrefSpy = vi.fn();
    const realSetImmediate = globalThis.setImmediate;
    const setSpy = vi
      .spyOn(globalThis, "setImmediate")
      .mockImplementation(((cb: (...args: unknown[]) => void, ...args: unknown[]) => {
        const handle = realSetImmediate(cb, ...args);
        const origUnref = handle.unref?.bind(handle);
        handle.unref = () => {
          unrefSpy();
          return origUnref ? origUnref() : handle;
        };
        return handle;
      }) as typeof globalThis.setImmediate);

    const historyAudio = loadSpeech(HISTORY_SAMPLES);
    const history = seedFullHistory(historyAudio);
    const ref = history.beginReadback();

    try {
      expect(setSpy).toHaveBeenCalled();
      expect(unrefSpy).toHaveBeenCalled();
      expect(JSON.stringify(ref)).toBe("{}");
      expect(Object.getOwnPropertyNames(ref)).toEqual([]);

      // Let 2 background steps run, then dispose mid-index (simulates barge-in/hangup).
      await flushImmediate();
      await flushImmediate();
      const mid = ref.getBoundsIndexState();
      expect(mid.steps).toBeGreaterThan(0);
      expect(mid.complete).toBe(false);
      expect(mid.scheduled).toBe(true);

      ref.dispose();
      const afterDispose = ref.getBoundsIndexState();
      expect(clearSpy).toHaveBeenCalled();
      expect(afterDispose.disposed).toBe(true);
      expect(afterDispose.scheduled).toBe(false);
      expect(afterDispose.indexedSamples).toBe(0);
      expect(afterDispose.stableSamples).toBe(0);

      // Post-dispose calls must be no-ops and never re-schedule indexing.
      const callsBefore = setSpy.mock.calls.length;
      ref.recordSent(makeBroadband(FRAME, 5), history.estimatePlayoutStart(FRAME));
      expect(ref.recordFollowUp("late", makeBroadband(FRAME, 6))).toBe(false);
      expect(ref.isLikelyEcho(muLawToPcm16(makeSignal(FRAME, 233, 1123)))).toBeUndefined();
      expect(ref.checkAnswerPacket(new Int16Array(FRAME), true, 1_000)).toBeUndefined();
      expect(setSpy.mock.calls.length).toBe(callsBefore);

      // Wait multiple event-loop turns; work and step counts must not advance.
      await flushImmediate();
      await flushImmediate();
      await new Promise((resolve) => setTimeout(resolve, 20));
      const later = ref.getBoundsIndexState();
      expect(later.steps).toBe(afterDispose.steps);
      expect(later.totalWork).toBe(afterDispose.totalWork);
      expect(later.indexedSamples).toBe(0);
      expect(later.scheduled).toBe(false);

      // Unused constant export sanity (referenced so unused check never warns).
      expect(RESPONSE_BOUNDARY).toBe(640);
    } finally {
      ref.dispose();
      history.clear();
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });

  it("cancels scheduled indexing when disposed before frame 1 arrives", async () => {
    const history = seedFullHistory(loadSpeech(HISTORY_SAMPLES));
    const ref = history.beginReadback();
    try {
      const initial = ref.getBoundsIndexState();
      expect(initial.scheduled).toBe(true);
      expect(initial.indexedSamples).toBe(0);
      ref.dispose();
      const after = ref.getBoundsIndexState();
      expect(after.disposed).toBe(true);
      expect(after.scheduled).toBe(false);
      await flushImmediate();
      await flushImmediate();
      expect(ref.getBoundsIndexState().steps).toBe(0);
      expect(ref.getBoundsIndexState().totalWork).toBe(0);
    } finally {
      ref.dispose();
      history.clear();
    }
  });

  it("completes answer packet isolation identically after incremental indexing finishes", async () => {
    const historyAudio = loadSpeech(HISTORY_SAMPLES);
    const readbackAudio = makeBroadband(8_000, 13);
    const history = seedFullHistory(historyAudio);
    const ref = history.beginReadback();
    try {
      for (let i = 0; i < readbackAudio.length; i += FRAME) {
        ref.recordSent(
          readbackAudio.subarray(i, i + FRAME),
          history.estimatePlayoutStart(FRAME),
        );
      }
      await waitForIndexComplete(ref);
      const caller = muLawToPcm16(makeSignal(FRAME, 233, 1123));
      const now = performance.now() + 30_000;
      ref.resetAnswer();
      for (let i = 0; i < 10; i++) {
        expect(ref.checkAnswerPacket(caller, true, now + i * 20)).toBe(false);
      }
      expect(ref.canIsolateAnswer()).toBe(true);
    } finally {
      ref.dispose();
      history.clear();
    }
  });
});
