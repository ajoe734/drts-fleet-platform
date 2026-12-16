import assert from "node:assert/strict";
import { test } from "node:test";
import { EvidenceError } from "../evidence/format.mjs";
import {
  INTERRUPT_CUTOFF_REASONS,
  INTERRUPT_CUTOFF_VERDICTS,
  measureInterruptCutoff,
} from "./interrupt-cutoff.mjs";

const SSRC = 2222;
const BASE_SEQ = 5000;
const BASE_TS = 900000;
const SEQ_MOD = 0x10000;
const TS_MOD = 0x100000000;

// `entries` is in arrival order (array index = arrival index); `pos` encodes
// the true/generation sequence offset independently of arrival order, so
// loss/reorder/duplicate scenarios can be constructed explicitly -- mirrors
// `track-analysis.test.mjs`'s own `buildTrack` convention.
function buildAssistantTrack(entries) {
  return entries.map(({ pos, arrivalMs, audible = false }) => ({
    ssrc: SSRC,
    payloadType: 0,
    sequenceNumber: (BASE_SEQ + pos) % SEQ_MOD,
    timestamp: (BASE_TS + pos * 160) % TS_MOD,
    arrivalMs,
    // 0xff is PCMU silence; 0x3c decodes to a large-magnitude, clearly
    // audible PCM16 sample (see `audio-synth.mjs`'s `ulawSampleToLinear16`).
    payload: new Uint8Array(160).fill(audible ? 0x3c : 0xff),
  }));
}

function assertValidVerdict(result) {
  assert.ok(INTERRUPT_CUTOFF_VERDICTS.includes(result.verdict));
}

test("normal interrupt: brief residual stops before the deadline passes", () => {
  const packets = buildAssistantTrack([
    { pos: 0, arrivalMs: 900, audible: true }, // before barge-in: ignored
    { pos: 1, arrivalMs: 1000, audible: true }, // residual, within grace
    { pos: 2, arrivalMs: 1020, audible: true }, // residual, within grace
    { pos: 3, arrivalMs: 1040, audible: false }, // silence: playback stopped
    { pos: 4, arrivalMs: 1060, audible: false },
  ]);
  const result = measureInterruptCutoff(packets, {
    bargeInStartMs: 1000,
    cutoffDeadlineMs: 200,
  });
  assertValidVerdict(result);
  assert.equal(result.verdict, "pass");
  assert.equal(result.determinable, true);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.windowEndMs, 1200);
  assert.equal(result.precisionMs, 20);
  assert.equal(result.residualFrameCount, 2);
  assert.equal(result.residualAfterDeadlineCount, 0);
  assert.deepEqual(result.residualAfterDeadlineArrivalMs, []);
  assert.equal(result.lastResidualArrivalMs, 1020);
  assert.deepEqual(result.counts, {
    lostPacketCount: 0,
    duplicatePacketCount: 0,
    reorderedPacketCount: 0,
  });
});

test("no residual: nothing arrives after the barge-in instant", () => {
  const packets = buildAssistantTrack([
    { pos: 0, arrivalMs: 900, audible: true },
    { pos: 1, arrivalMs: 950, audible: true },
  ]);
  const result = measureInterruptCutoff(packets, {
    bargeInStartMs: 1000,
    cutoffDeadlineMs: 200,
  });
  assertValidVerdict(result);
  assert.equal(result.verdict, "pass");
  assert.equal(result.residualFrameCount, 0);
  assert.equal(result.residualAfterDeadlineCount, 0);
  assert.equal(result.lastResidualArrivalMs, null);
  assert.deepEqual(result.reasons, [
    INTERRUPT_CUTOFF_REASONS.NO_RESIDUAL_AUDIBLE_FRAMES_OBSERVED,
  ]);
});

test("no residual: frames continue after barge-in but are all silent", () => {
  const packets = buildAssistantTrack([
    { pos: 0, arrivalMs: 1000, audible: false },
    { pos: 1, arrivalMs: 1020, audible: false },
    { pos: 2, arrivalMs: 1300, audible: false },
  ]);
  const result = measureInterruptCutoff(packets, {
    bargeInStartMs: 1000,
    cutoffDeadlineMs: 200,
  });
  assertValidVerdict(result);
  assert.equal(result.verdict, "pass");
  assert.equal(result.residualFrameCount, 0);
  assert.equal(result.residualAfterDeadlineCount, 0);
  assert.deepEqual(result.reasons, [
    INTERRUPT_CUTOFF_REASONS.NO_RESIDUAL_AUDIBLE_FRAMES_OBSERVED,
  ]);
});

test("delayed stop: an audible frame still arrives after the cutoff deadline", () => {
  const packets = buildAssistantTrack([
    { pos: 0, arrivalMs: 1000, audible: true }, // within grace
    { pos: 1, arrivalMs: 1250, audible: true }, // past the deadline: a leak
  ]);
  const result = measureInterruptCutoff(packets, {
    bargeInStartMs: 1000,
    cutoffDeadlineMs: 200,
  });
  assertValidVerdict(result);
  assert.equal(result.verdict, "fail");
  assert.equal(result.determinable, true);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.residualFrameCount, 1);
  assert.equal(result.residualAfterDeadlineCount, 1);
  assert.deepEqual(result.residualAfterDeadlineArrivalMs, [1250]);
  assert.equal(result.lastResidualArrivalMs, 1250);
});

test("boundary: a residual frame arriving exactly at the deadline counts as a leak, one just before it does not", () => {
  const packets = buildAssistantTrack([
    { pos: 0, arrivalMs: 1199, audible: true }, // still within grace
    { pos: 1, arrivalMs: 1200, audible: true }, // exactly at the deadline: a leak
  ]);
  const result = measureInterruptCutoff(packets, {
    bargeInStartMs: 1000,
    cutoffDeadlineMs: 200,
  });
  assert.equal(result.verdict, "fail");
  assert.equal(result.residualFrameCount, 1);
  assert.equal(result.residualAfterDeadlineCount, 1);
  assert.deepEqual(result.residualAfterDeadlineArrivalMs, [1200]);
});

test("missing source frames: a never-observed sequence in the track forces a blocked verdict even when the observed residual looks clean", () => {
  // true sequence order is 0,1,3 -- position 2 is never observed at all.
  const packets = buildAssistantTrack([
    { pos: 0, arrivalMs: 900, audible: false },
    { pos: 1, arrivalMs: 1000, audible: true }, // would be "clean" residual
    { pos: 3, arrivalMs: 1020, audible: true }, // would be "clean" residual
  ]);
  const result = measureInterruptCutoff(packets, {
    bargeInStartMs: 1000,
    cutoffDeadlineMs: 200,
  });
  assertValidVerdict(result);
  assert.equal(result.verdict, "blocked");
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    INTERRUPT_CUTOFF_REASONS.ASSISTANT_TRACK_PACKET_LOSS_PRESENT,
  ]);
  assert.equal(result.counts.lostPacketCount, 1);
  // The observed-frame residual counters are still reported for diagnostics,
  // but `verdict` must never read "pass" while the capture is untrustworthy.
  assert.equal(result.residualFrameCount, 2);
  assert.equal(result.residualAfterDeadlineCount, 0);
});

test("reordered frames: a late-arriving, previously-unseen earlier sequence forces a blocked verdict even when the observed residual looks clean", () => {
  // true sequence order is 0,1,2,3; arrival order swaps the last two, so
  // position 2 arrives (new) after position 3 was already the running max.
  const packets = buildAssistantTrack([
    { pos: 0, arrivalMs: 900, audible: false },
    { pos: 1, arrivalMs: 1000, audible: true }, // would be "clean" residual
    { pos: 3, arrivalMs: 1020, audible: true }, // would be "clean" residual
    { pos: 2, arrivalMs: 1040, audible: false }, // arrives late, out of order
  ]);
  const result = measureInterruptCutoff(packets, {
    bargeInStartMs: 1000,
    cutoffDeadlineMs: 200,
  });
  assertValidVerdict(result);
  assert.equal(result.verdict, "blocked");
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    INTERRUPT_CUTOFF_REASONS.ASSISTANT_TRACK_REORDERED,
  ]);
  assert.equal(result.counts.reorderedPacketCount, 1);
  assert.equal(result.counts.lostPacketCount, 0);
  assert.equal(result.residualFrameCount, 2);
  assert.equal(result.residualAfterDeadlineCount, 0);
});

test("a late duplicate retransmission of an already-counted frame does not get re-flagged as a fresh leak past the deadline", () => {
  const packets = buildAssistantTrack([
    { pos: 0, arrivalMs: 1000, audible: true }, // first arrival: within grace
    { pos: 1, arrivalMs: 1020, audible: true }, // within grace
    { pos: 0, arrivalMs: 1300, audible: true }, // duplicate of pos 0, late
  ]);
  const result = measureInterruptCutoff(packets, {
    bargeInStartMs: 1000,
    cutoffDeadlineMs: 200,
  });
  assertValidVerdict(result);
  assert.equal(result.verdict, "pass");
  assert.equal(result.determinable, true);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.residualFrameCount, 2);
  assert.equal(result.residualAfterDeadlineCount, 0);
  assert.deepEqual(result.counts, {
    lostPacketCount: 0,
    duplicatePacketCount: 1,
    reorderedPacketCount: 0,
  });
});

test("rejects a missing selector", () => {
  const packets = buildAssistantTrack([{ pos: 0, arrivalMs: 1000, audible: true }]);
  assert.throws(() => measureInterruptCutoff(packets, undefined), {
    message: "missing_selector",
  });
  assert.throws(() => measureInterruptCutoff(packets, null), {
    message: "missing_selector",
  });
});

test("rejects a selector with a missing or malformed bargeInStartMs", () => {
  const packets = buildAssistantTrack([{ pos: 0, arrivalMs: 1000, audible: true }]);
  assert.throws(
    () => measureInterruptCutoff(packets, { cutoffDeadlineMs: 200 }),
    EvidenceError,
  );
  assert.throws(
    () =>
      measureInterruptCutoff(packets, {
        bargeInStartMs: -5,
        cutoffDeadlineMs: 200,
      }),
    EvidenceError,
  );
  assert.throws(
    () =>
      measureInterruptCutoff(packets, {
        bargeInStartMs: 1.5,
        cutoffDeadlineMs: 200,
      }),
    EvidenceError,
  );
});

test("rejects a selector with a missing or malformed cutoffDeadlineMs", () => {
  const packets = buildAssistantTrack([{ pos: 0, arrivalMs: 1000, audible: true }]);
  assert.throws(
    () => measureInterruptCutoff(packets, { bargeInStartMs: 1000 }),
    EvidenceError,
  );
  assert.throws(
    () =>
      measureInterruptCutoff(packets, {
        bargeInStartMs: 1000,
        cutoffDeadlineMs: -1,
      }),
    EvidenceError,
  );
});

test("rejects an empty assistant track", () => {
  assert.throws(
    () =>
      measureInterruptCutoff([], { bargeInStartMs: 1000, cutoffDeadlineMs: 200 }),
    { message: "empty_track" },
  );
});
