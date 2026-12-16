import assert from "node:assert/strict";
import { test } from "node:test";
import { EvidenceError } from "../evidence/format.mjs";
import { CUTOFF_REASONS } from "./playback-cutoff.mjs";
import {
  INTERRUPT_CUTOFF_REASONS,
  INTERRUPT_CUTOFF_VERDICTS,
  measureInterruptCutoff,
} from "./interrupt-cutoff.mjs";

const SEQ_MOD = 0x10000;
const TS_MOD = 0x100000000;

// Every `*IdHash` fixture must be a real 64-character lowercase-hex digest --
// the format `measurePlaybackCutoff` (reused here unchanged) requires. Not a
// literal SHA-256 of anything; just a deterministic, readable stand-in.
function idHash(label) {
  return Buffer.from(label, "utf8")
    .toString("hex")
    .padEnd(64, "0")
    .slice(0, 64);
}

const CALL_ID = idHash("call-abc");

function attribution(generation, playbackIdHash = idHash(`pb-${generation}`)) {
  return {
    callIdHash: CALL_ID,
    playbackIdHash,
    playbackGeneration: generation,
  };
}

const BASE_SELECTOR = Object.freeze({
  callIdHash: CALL_ID,
  oldPlaybackGeneration: 1,
  oldPlaybackIdHash: idHash("pb-1"),
  newPlaybackGeneration: 2,
  newPlaybackIdHash: idHash("pb-2"),
});

// 0x3c decodes to a large-magnitude, clearly audible PCM16 sample; 0xff is
// PCMU silence (see `audio-synth.mjs`'s `ulawSampleToLinear16`).
const AUDIBLE_BYTE = 0x3c;
const SILENT_BYTE = 0xff;

// Hand-built `speech` evidence, not routed through the real production VAD
// (unlike `playback-cutoff.test.mjs`, which specifically exists to verify
// fidelity against that production gate) -- this module reuses
// `measurePlaybackCutoff`'s onset/attribution logic verbatim and only adds a
// fixed-deadline threshold on top of its already-validated output, so its
// own tests only need `speech` evidence that is internally consistent and
// agrees with its own payload, exactly what `measurePlaybackCutoff` itself
// checks.
function speechFor(byte) {
  const audible = byte !== SILENT_BYTE;
  return {
    speechCandidate: audible,
    likelyEcho: false,
    echoChecked: audible,
  };
}

function buildTrack({
  direction,
  ssrc,
  baseSeq,
  baseTs,
  positions,
  arrivals,
  payloadByte = () => AUDIBLE_BYTE,
  attributionFor = () => null,
}) {
  return positions.map((pos, index) => {
    const byte = payloadByte(pos, index);
    const payload = new Uint8Array(160).fill(byte);
    return {
      direction,
      ssrc,
      callIdHash: CALL_ID,
      payloadType: 0,
      sequenceNumber: (baseSeq + pos) % SEQ_MOD,
      timestamp: (baseTs + pos * 160) % TS_MOD,
      arrivalMs: arrivals[index],
      payload,
      attribution: direction === "callee" ? attributionFor(pos, index) : null,
      ...(direction === "caller" ? { speech: speechFor(byte) } : {}),
    };
  });
}

function buildCallerTrack(opts) {
  return buildTrack({
    direction: "caller",
    ssrc: 1111,
    baseSeq: 2000,
    baseTs: 900000,
    ...opts,
  });
}

function buildCalleeTrack(opts) {
  return buildTrack({
    direction: "callee",
    ssrc: 2222,
    baseSeq: 1000,
    baseTs: 500000,
    ...opts,
  });
}

// A single non-echo speech caller frame at the given arrival time -- the
// minimal evidence needed for `bargeInStartMs` to resolve to that instant.
function callerBargeInAt(arrivalMs) {
  return buildCallerTrack({ positions: [0], arrivals: [arrivalMs] });
}

function mergeCall(...tracks) {
  return tracks.flat().sort((a, b) => a.arrivalMs - b.arrivalMs);
}

function assertValidVerdict(result) {
  assert.ok(INTERRUPT_CUTOFF_VERDICTS.includes(result.verdict));
}

test("normal interrupt: brief residual stops before the deadline passes", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1, 2, 3, 4],
    arrivals: [0, 20, 40, 60, 80], // 80ms: new-generation reply continues, proving deadline coverage
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  const caller = callerBargeInAt(40); // onset coincides with the last old frame
  const result = measureInterruptCutoff(mergeCall(caller, callee), {
    ...BASE_SELECTOR,
    cutoffDeadlineMs: 50,
  });
  assertValidVerdict(result);
  assert.equal(result.verdict, "pass");
  assert.equal(result.determinable, true);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.bargeInStartMs, 40);
  assert.equal(result.windowEndMs, 90);
  assert.equal(result.bargeInCutoffMs, 20); // 40 + 20 - 40
  assert.equal(result.residualAudibleFrameCount, 1);
});

test("clean cutoff: old generation already stopped before the caller's barge-in", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1, 2, 3, 4],
    arrivals: [0, 20, 40, 60, 140],
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  const caller = callerBargeInAt(60); // coincides with the new generation's first frame
  const result = measureInterruptCutoff(mergeCall(caller, callee), {
    ...BASE_SELECTOR,
    cutoffDeadlineMs: 100,
  });
  assertValidVerdict(result);
  assert.equal(result.verdict, "pass");
  assert.equal(result.determinable, true);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.bargeInCutoffMs, 0);
  assert.equal(result.residualFrameCount, 0);
});

test("delayed stop: old-generation audio still leaks well past the deadline", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    arrivals: [40, 100, 120],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2), // pos 1 (old) leaks late
  });
  const caller = callerBargeInAt(40);
  const result = measureInterruptCutoff(mergeCall(caller, callee), {
    ...BASE_SELECTOR,
    cutoffDeadlineMs: 50,
  });
  assertValidVerdict(result);
  assert.equal(result.verdict, "fail");
  assert.equal(result.determinable, true);
  assert.deepEqual(result.reasons, [
    INTERRUPT_CUTOFF_REASONS.RESIDUAL_AFTER_CUTOFF_DEADLINE,
  ]);
  assert.equal(result.bargeInCutoffMs, 80); // 100 + 20 - 40
  assert.equal(result.residualAudibleFrameCount, 2);
});

test("boundary: an old frame whose own end time lands exactly at the deadline is not a leak", () => {
  // lastOldFrame ends at 80 + 20 = 100; bargeInStartMs=40, cutoffDeadlineMs=60
  // -> cutoffDelayMs is exactly 60, not strictly greater than the deadline.
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    arrivals: [40, 80, 100],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  const caller = callerBargeInAt(40);
  const result = measureInterruptCutoff(mergeCall(caller, callee), {
    ...BASE_SELECTOR,
    cutoffDeadlineMs: 60,
  });
  assert.equal(result.verdict, "pass");
  assert.equal(result.bargeInCutoffMs, 60);
});

test("boundary: one extra millisecond of old-frame latency past the same deadline is a leak", () => {
  // pos 0 (old) at 40ms, pos 1 (new) at 50ms -- giving `measurePlaybackCutoff`
  // its required new-generation evidence -- then pos 2 (old again) straggles
  // in late at 81ms: lastOldFrame ends at 81 + 20 = 101, one ms past the
  // same 100ms end-time boundary the previous test found clean.
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    arrivals: [40, 50, 81],
    attributionFor: (pos) => (pos === 1 ? attribution(2) : attribution(1)),
  });
  const caller = callerBargeInAt(40);
  const result = measureInterruptCutoff(mergeCall(caller, callee), {
    ...BASE_SELECTOR,
    cutoffDeadlineMs: 60,
  });
  assert.equal(result.verdict, "fail");
  assert.equal(result.bargeInCutoffMs, 61);
});

test("a legitimate new-generation frame arriving long after the deadline window is never misclassified as old-generation residual", () => {
  // Old generation cleanly stopped *before* the barge-in (bargeInCutoffMs=0),
  // but the new generation's own reply only starts being observed at 1250ms
  // -- past windowEndMs (1200ms). A naive "any audible frame after
  // windowEndMs" scan would wrongly flag this as a leak; attribution-scoped
  // residual evidence must not.
  const callee = buildCalleeTrack({
    positions: [0, 1],
    arrivals: [980, 1250],
    attributionFor: (pos) => attribution(pos === 0 ? 1 : 2),
  });
  const caller = callerBargeInAt(1000);
  const result = measureInterruptCutoff(mergeCall(caller, callee), {
    ...BASE_SELECTOR,
    cutoffDeadlineMs: 200,
  });
  assertValidVerdict(result);
  assert.equal(result.verdict, "pass");
  assert.equal(result.determinable, true);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.windowEndMs, 1200);
  assert.equal(result.bargeInCutoffMs, 0);
  assert.equal(result.residualFrameCount, 0);
});

test("blocked: capture stops being observed before the cutoff deadline window closes", () => {
  // Only one callee observation exists at or after the barge-in (at the
  // barge-in instant itself); nothing was captured for the rest of the
  // 200ms deadline window. `measurePlaybackCutoff` itself is determinable
  // (it only requires *some* post-barge-in observation), but this module's
  // own deadline is never actually covered by evidence.
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    arrivals: [960, 980, 1000],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  const caller = callerBargeInAt(1000); // coincides with the new generation's first frame
  const result = measureInterruptCutoff(mergeCall(caller, callee), {
    ...BASE_SELECTOR,
    cutoffDeadlineMs: 200,
  });
  assertValidVerdict(result);
  assert.equal(result.verdict, "blocked");
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    INTERRUPT_CUTOFF_REASONS.NO_OBSERVATION_THROUGH_CUTOFF_DEADLINE,
  ]);
  assert.equal(result.windowEndMs, 1200);
});

test("blocked: a tail-truncated capture (no observation at all past the barge-in instant) cannot be silently judged pass", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1],
    arrivals: [980, 1000],
    attributionFor: (pos) => attribution(pos === 0 ? 1 : 2),
  });
  const caller = callerBargeInAt(1000);
  const result = measureInterruptCutoff(mergeCall(caller, callee), {
    ...BASE_SELECTOR,
    cutoffDeadlineMs: 200,
  });
  assert.equal(result.verdict, "blocked");
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    INTERRUPT_CUTOFF_REASONS.NO_OBSERVATION_THROUGH_CUTOFF_DEADLINE,
  ]);
});

test("blocked: any of measurePlaybackCutoff's own non-determinable reasons propagate instead of being silently skipped", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1, 2, 4, 5], // position 3 (new generation's first frame) never arrives
    arrivals: [0, 20, 40, 80, 100],
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  const caller = callerBargeInAt(60);
  const result = measureInterruptCutoff(mergeCall(caller, callee), {
    ...BASE_SELECTOR,
    cutoffDeadlineMs: 50,
  });
  assertValidVerdict(result);
  assert.equal(result.verdict, "blocked");
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.PACKET_LOSS_PRESENT,
    INTERRUPT_CUTOFF_REASONS.PLAYBACK_CUTOFF_NOT_DETERMINABLE,
  ]);
});

test("rejects a missing selector", () => {
  const callee = buildCalleeTrack({
    positions: [0],
    arrivals: [0],
    attributionFor: () => attribution(1),
  });
  const caller = callerBargeInAt(0);
  const packets = mergeCall(caller, callee);
  assert.throws(() => measureInterruptCutoff(packets, undefined), {
    message: "missing_selector",
  });
  assert.throws(() => measureInterruptCutoff(packets, null), {
    message: "missing_selector",
  });
});

test("rejects a selector with a missing, negative, or non-integer cutoffDeadlineMs", () => {
  const callee = buildCalleeTrack({
    positions: [0],
    arrivals: [0],
    attributionFor: () => attribution(1),
  });
  const caller = callerBargeInAt(0);
  const packets = mergeCall(caller, callee);
  assert.throws(
    () => measureInterruptCutoff(packets, { ...BASE_SELECTOR }),
    EvidenceError,
  );
  assert.throws(
    () =>
      measureInterruptCutoff(packets, {
        ...BASE_SELECTOR,
        cutoffDeadlineMs: -1,
      }),
    EvidenceError,
  );
  assert.throws(
    () =>
      measureInterruptCutoff(packets, {
        ...BASE_SELECTOR,
        cutoffDeadlineMs: 1.5,
      }),
    EvidenceError,
  );
});

test("rejects a cutoffDeadlineMs large enough to risk overflowing the deadline-window arithmetic", () => {
  const callee = buildCalleeTrack({
    positions: [0],
    arrivals: [0],
    attributionFor: () => attribution(1),
  });
  const caller = callerBargeInAt(0);
  const packets = mergeCall(caller, callee);
  assert.throws(
    () =>
      measureInterruptCutoff(packets, {
        ...BASE_SELECTOR,
        cutoffDeadlineMs: 1_000_001,
      }),
    { message: "cutoff_deadline_too_large" },
  );
});

test("rejects a non-canonical profile override instead of silently decoding at the wrong sample rate", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1],
    arrivals: [0, 20],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  const caller = callerBargeInAt(0);
  assert.throws(
    () =>
      measureInterruptCutoff(mergeCall(caller, callee), {
        ...BASE_SELECTOR,
        cutoffDeadlineMs: 50,
        profile: {
          payloadType: 8,
          sampleRateHz: 16000,
          packetizationMs: 10,
          samplesPerPacket: 160,
        },
      }),
    { message: "unsupported_profile_override" },
  );
});

test("rejects an invalid (NaN) arrivalMs instead of silently treating it as earliest", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1],
    arrivals: [0, 20],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  const caller = callerBargeInAt(0);
  const packets = mergeCall(caller, callee);
  packets[packets.length - 1] = {
    ...packets[packets.length - 1],
    arrivalMs: NaN,
  };
  assert.throws(
    () =>
      measureInterruptCutoff(packets, {
        ...BASE_SELECTOR,
        cutoffDeadlineMs: 50,
      }),
    /invalid_arrival_time/,
  );
});

test("rejects a payload that is only a length-bearing object, not real bytes", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1],
    arrivals: [0, 20],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  callee[0].payload = { length: 160 };
  const caller = callerBargeInAt(0);
  assert.throws(
    () =>
      measureInterruptCutoff(mergeCall(caller, callee), {
        ...BASE_SELECTOR,
        cutoffDeadlineMs: 50,
      }),
    /invalid_payload_bytes/,
  );
});

test("rejects an empty capture", () => {
  assert.throws(
    () =>
      measureInterruptCutoff([], { ...BASE_SELECTOR, cutoffDeadlineMs: 50 }),
    /empty_track/,
  );
});
