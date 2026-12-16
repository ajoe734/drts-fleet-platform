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
  // Both old frames (40ms, 81ms) arrive before the new generation's own
  // first frame (101ms) -- a pure deadline-boundary case, deliberately not
  // interleaved with the new generation (see the dedicated stale-old-after-
  // new-generation-started regression below for that distinct scenario).
  // lastOldFrame ends at 81 + 20 = 101, one ms past the same 100ms end-time
  // boundary the previous test found clean.
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    arrivals: [40, 81, 101],
    attributionFor: (pos) => (pos === 2 ? attribution(2) : attribution(1)),
  });
  const caller = callerBargeInAt(40);
  const result = measureInterruptCutoff(mergeCall(caller, callee), {
    ...BASE_SELECTOR,
    cutoffDeadlineMs: 60,
  });
  assert.equal(result.verdict, "fail");
  assert.equal(result.determinable, true);
  assert.deepEqual(result.reasons, [
    INTERRUPT_CUTOFF_REASONS.RESIDUAL_AFTER_CUTOFF_DEADLINE,
  ]);
  assert.equal(result.bargeInCutoffMs, 61);
});

test("regression: an old-generation frame arriving after the new generation has already started fails even though it is still within the fixed deadline", () => {
  // old@40, new@50, old@70, new@100: the straggling old frame at 70ms is
  // still well inside the 60ms deadline window (bargeInCutoffMs=50 <= 60,
  // and the old generation's own last audible frame ends at 90ms, before
  // windowEndMs=100) -- a deadline-only check would wrongly call this
  // "pass". The old frame arriving interleaved *after* the new generation
  // had already started is itself a defect this module must reject.
  const callee = buildCalleeTrack({
    positions: [0, 1, 2, 3],
    arrivals: [40, 50, 70, 100],
    attributionFor: (pos) => attribution(pos % 2 === 0 ? 1 : 2),
  });
  const caller = callerBargeInAt(40);
  const result = measureInterruptCutoff(mergeCall(caller, callee), {
    ...BASE_SELECTOR,
    cutoffDeadlineMs: 60,
  });
  assert.equal(result.verdict, "fail");
  assert.equal(result.determinable, true);
  assert.deepEqual(result.reasons, [
    INTERRUPT_CUTOFF_REASONS.STALE_OLD_FRAME_AFTER_NEW_GENERATION_STARTED,
  ]);
  assert.equal(result.bargeInCutoffMs, 50);
});

test("regression: a reordered callee arrival is blocked, never silently folded into pass", () => {
  // Sequence offsets arrive out of order (0, 2, 1, 3, 4), giving
  // reorderedPacketCount=1 in measurePlaybackCutoff's own counts, even
  // though every other anchor (bargeInStartMs, old/new attribution) still
  // resolves cleanly. Any arrival-order-dependent arithmetic downstream of
  // an unreported reorder cannot be trusted.
  const callee = buildCalleeTrack({
    positions: [0, 2, 1, 3, 4],
    arrivals: [0, 20, 40, 60, 80],
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  const caller = callerBargeInAt(40);
  const result = measureInterruptCutoff(mergeCall(caller, callee), {
    ...BASE_SELECTOR,
    cutoffDeadlineMs: 50,
  });
  assert.equal(result.counts.reorderedPacketCount, 1);
  assertValidVerdict(result);
  assert.equal(result.verdict, "blocked");
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    INTERRUPT_CUTOFF_REASONS.REORDERED_PACKETS_PRESENT,
  ]);
});

test("regression: a reordered caller arrival is blocked, never silently folded into pass", () => {
  // Caller sequence offsets arrive out of order (1 before 0), giving
  // callerReorderedPacketCount=1, while the callee track and barge-in onset
  // still resolve cleanly on their own.
  const callee = buildCalleeTrack({
    positions: [0, 1],
    arrivals: [0, 80],
    attributionFor: (pos) => attribution(pos === 0 ? 1 : 2),
  });
  const caller = buildCallerTrack({
    positions: [1, 0],
    arrivals: [40, 60],
    payloadByte: (pos) => (pos === 1 ? AUDIBLE_BYTE : SILENT_BYTE),
  });
  const result = measureInterruptCutoff(mergeCall(caller, callee), {
    ...BASE_SELECTOR,
    cutoffDeadlineMs: 50,
  });
  assert.equal(result.counts.callerReorderedPacketCount, 1);
  assertValidVerdict(result);
  assert.equal(result.verdict, "blocked");
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    INTERRUPT_CUTOFF_REASONS.REORDERED_PACKETS_PRESENT,
  ]);
});

test("fixed: a silent trailing old frame no longer manufactures a false residual-leak fail", () => {
  // old@40 (audible, ends 60ms) and old@80 (silent, ends 100ms) are both
  // "residual" by measurePlaybackCutoff's own arrivalMs>=bargeInStartMs
  // filter, and the silent frame is the one that sets bargeInCutoffMs=60 >
  // cutoffDeadlineMs=50 -- but no *audible* old-generation playback actually
  // extends past windowEndMs=90 (the audible frame already ended at 60ms).
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    arrivals: [40, 80, 100],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
    payloadByte: (pos) => (pos === 1 ? SILENT_BYTE : AUDIBLE_BYTE),
  });
  const caller = callerBargeInAt(40);
  const result = measureInterruptCutoff(mergeCall(caller, callee), {
    ...BASE_SELECTOR,
    cutoffDeadlineMs: 50,
  });
  assert.equal(result.bargeInCutoffMs, 60);
  assertValidVerdict(result);
  assert.equal(result.verdict, "pass");
  assert.equal(result.determinable, true);
  assert.deepEqual(result.reasons, []);
});

test("fixed: an audible old frame already in flight before the barge-in, whose own playout still crosses the deadline, now fails instead of self-contradicting", () => {
  // old@35 (audible, ends 55ms) arrives *before* bargeInStartMs=40, so it is
  // excluded from measurePlaybackCutoff's own arrivalMs>=bargeInStartMs
  // residual filter (residualAudibleFrameCount=0) -- yet it is also the
  // frame that drives bargeInCutoffMs=15, itself already > cutoffDeadlineMs
  // of 10. The old generation's own audible playout genuinely continues
  // past windowEndMs=50 (to 55ms); this must fail, not self-contradictorily
  // pass.
  const callee = buildCalleeTrack({
    positions: [0, 1],
    arrivals: [35, 55],
    attributionFor: (pos) => attribution(pos === 0 ? 1 : 2),
  });
  const caller = callerBargeInAt(40);
  const result = measureInterruptCutoff(mergeCall(caller, callee), {
    ...BASE_SELECTOR,
    cutoffDeadlineMs: 10,
  });
  assert.equal(result.bargeInCutoffMs, 15);
  assertValidVerdict(result);
  assert.equal(result.verdict, "fail");
  assert.equal(result.determinable, true);
  assert.deepEqual(result.reasons, [
    INTERRUPT_CUTOFF_REASONS.RESIDUAL_AFTER_CUTOFF_DEADLINE,
  ]);
});

test("regression: a duplicate retransmission arriving late cannot mask a tail-truncated capture as pass", () => {
  // seq1001 (new generation) genuinely first arrives at 1000ms; a duplicate
  // retransmission of that same sequence then arrives at 1180ms. Scanning
  // raw packets for the maximum arrivalMs (instead of deduping by first
  // arrival first) would wrongly treat 1180ms as real coverage and call the
  // 1200ms deadline window covered, when the capture's real first-arrival
  // observation actually stops at 1000ms.
  const callee = buildCalleeTrack({
    positions: [0, 1, 1],
    arrivals: [980, 1000, 1180],
    attributionFor: (pos) => attribution(pos === 0 ? 1 : 2),
  });
  const caller = callerBargeInAt(1000);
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
