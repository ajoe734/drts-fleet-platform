import assert from "node:assert/strict";
import test from "node:test";
import {
  pcm16LeToUlaw,
  ulawToPcm16Le,
} from "../sip-to-llm-sim/audio-synth.mjs";
import { corpusInput } from "./judge-saved.mjs";
import {
  collectStatistics,
  ECHO_WINDOW_FRAMES,
  echoWindowRange,
  warmUpSpeechGate,
} from "./pbx-peer.mjs";
import { FRAME_BYTES, playbackFrames } from "./pbx-scenarios.mjs";
import { createSpeechGate } from "./production-voice.mjs";

test("echoWindowRange tracks only the previous and current playback chunks", () => {
  assert.deepEqual(echoWindowRange(-1, 0), { start: 0, end: 0 });
  assert.deepEqual(echoWindowRange(-1, 200), { start: 0, end: 10 });
  assert.deepEqual(echoWindowRange(-1, 6), { start: 0, end: 6 });
  assert.deepEqual(echoWindowRange(9, 200), { start: 0, end: 20 });
  assert.deepEqual(echoWindowRange(19, 200), { start: 10, end: 30 });
  assert.deepEqual(echoWindowRange(59, 200), { start: 50, end: 70 });
  assert.deepEqual(echoWindowRange(199, 200), { start: 190, end: 200 });
  assert.equal(ECHO_WINDOW_FRAMES, 20);
});

test("warmed 400 ms causal echo window catches direct and reflected echoes and clears real speech", () => {
  const gate = createSpeechGate();
  warmUpSpeechGate(gate);
  // Idempotent on subsequent calls.
  warmUpSpeechGate(gate);

  const allFrames = playbackFrames("live-old", 70);
  const { start, end } = echoWindowRange(59, allFrames.length);
  assert.deepEqual({ start, end }, { start: 50, end: 70 });

  gate.startPlayback();
  for (let i = start; i < end; i += 1) gate.recordSent(allFrames[i]);

  assert.deepEqual(gate.assess(allFrames[start]), {
    speechCandidate: true,
    likelyEcho: true,
    echoChecked: true,
  });
  assert.deepEqual(gate.assess(allFrames[end - 1]), {
    speechCandidate: true,
    likelyEcho: true,
    echoChecked: true,
  });

  // Two-path attenuated delayed reflection inside the active window.
  const currentPcm = Buffer.from(ulawToPcm16Le(allFrames[60]));
  const prevPcm = Buffer.from(ulawToPcm16Le(allFrames[59]));
  const reflectedPcm = Buffer.alloc(FRAME_BYTES * 2);
  for (let i = 0; i < FRAME_BYTES; i += 1) {
    const direct = currentPcm.readInt16LE(i * 2);
    const delayed =
      i >= 16
        ? currentPcm.readInt16LE((i - 16) * 2)
        : prevPcm.readInt16LE((FRAME_BYTES + i - 16) * 2);
    reflectedPcm.writeInt16LE(Math.round(0.6 * direct + 0.35 * delayed), i * 2);
  }
  assert.deepEqual(gate.assess(pcm16LeToUlaw(reflectedPcm)), {
    speechCandidate: true,
    likelyEcho: true,
    echoChecked: true,
  });

  // Real caller interruption onset is accepted with a definitive echo check.
  const { ulaw } = corpusInput("c04-correction-kokoro");
  const onsetGate = createSpeechGate();
  const interruptOnset = Array.from(
    { length: ulaw.length / FRAME_BYTES },
    (_, i) => ulaw.subarray(i * FRAME_BYTES, (i + 1) * FRAME_BYTES),
  ).find((frame) => onsetGate.assess(frame).speechCandidate);
  assert.deepEqual(gate.assess(interruptOnset), {
    speechCandidate: true,
    likelyEcho: false,
    echoChecked: true,
  });
});

test("collectStatistics gathers extra samples when initial reads are slow and bounds retries", async () => {
  const makeReader = (durationsUs) => {
    let clockUs = 1_000_000;
    let index = 0;
    const now = () => clockUs;
    const sleepFn = async (ms) => {
      clockUs += ms * 1000;
    };
    const readOnce = async () => {
      const duration = durationsUs[index] ?? durationsUs.at(-1);
      index += 1;
      clockUs += duration;
      return {
        local_ssrc: 1,
        remote_ssrc: 2,
        txcount: index,
        rxcount: index,
        txploss: 0,
        rxploss: 0,
        txjitter: 0,
        rxjitter: 0,
      };
    };
    return { readOnce, now, sleepFn };
  };

  // All fast reads: stops at minimum 6 reads.
  const fast = makeReader([3000]);
  const fastSamples = await collectStatistics(fast.readOnce, {
    now: fast.now,
    sleepFn: fast.sleepFn,
  });
  assert.equal(fastSamples.length, 6);

  // Six slow reads followed by three fast reads: continues until 3 fast reads exist.
  const mixed = makeReader([
    25_000, 22_000, 18_000, 15_000, 12_000, 11_000, 4000, 5000, 6000, 4000,
  ]);
  const mixedSamples = await collectStatistics(mixed.readOnce, {
    now: mixed.now,
    sleepFn: mixed.sleepFn,
  });
  assert.equal(mixedSamples.length, 9);
  assert.equal(
    mixedSamples.filter((s) => s.afterUs - s.beforeUs < 10_000).length,
    3,
  );

  // All slow reads: stops at cap 24.
  const slow = makeReader([25_000]);
  const slowSamples = await collectStatistics(slow.readOnce, {
    now: slow.now,
    sleepFn: slow.sleepFn,
  });
  assert.equal(slowSamples.length, 24);
});
