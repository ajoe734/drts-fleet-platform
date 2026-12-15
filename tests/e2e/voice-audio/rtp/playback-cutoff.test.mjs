import assert from "node:assert/strict";
import { test } from "node:test";
import { PCMU_SILENCE_BYTE } from "./track-analysis.mjs";
import { CUTOFF_REASONS, measurePlaybackCutoff } from "./playback-cutoff.mjs";

const SEQ_MOD = 0x10000;
const TS_MOD = 0x100000000;
const CALL_ID = "call-abc";

function attribution(generation, playbackIdHash = `pb-${generation}`) {
  return { callIdHash: CALL_ID, playbackIdHash, playbackGeneration: generation };
}

// `positions` is the true generation/sequence order (its value); the array
// index is the arrival order. `attributionFor` maps a position to its
// explicit playback attribution (or null for "no attribution observed").
function buildAttributedTrack({
  ssrc = 2222,
  baseSeq = 1000,
  baseTs = 500000,
  baseArrivalMs = 0,
  spacingMs = 20,
  positions,
  payloadByte = () => 0x3c,
  attributionFor = () => null,
}) {
  return positions.map((pos, arrivalIndex) => ({
    direction: "callee",
    ssrc,
    payloadType: 0,
    sequenceNumber: (baseSeq + pos) % SEQ_MOD,
    timestamp: (baseTs + pos * 160) % TS_MOD,
    arrivalMs: baseArrivalMs + arrivalIndex * spacingMs,
    payload: new Uint8Array(160).fill(payloadByte(pos)),
    attribution: attributionFor(pos, arrivalIndex),
  }));
}

const selector = Object.freeze({
  callIdHash: CALL_ID,
  oldPlaybackGeneration: 1,
  newPlaybackGeneration: 2,
});

test("clean cutoff: old generation ends strictly before the new generation's first observed frame", () => {
  const packets = buildAttributedTrack({
    positions: [0, 1, 2, 3, 4, 5],
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  const result = measurePlaybackCutoff(packets, selector);
  assert.equal(result.determinable, true);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.bargeInStartMs, 60); // arrivalMs of pos=3, index 3 * 20
  assert.equal(result.lastOldFrame.sequence, 1002);
  assert.equal(result.lastOldFrame.arrivalMs, 40);
  assert.equal(result.residualFrameCount, 0);
  assert.equal(result.residualAudibleFrameCount, 0);
  assert.equal(result.residualSilentFrameCount, 0);
  assert.equal(result.cutoffDelayMs, 40 + 20 - 60); // -20ms: already stopped before cutover
  assert.equal(result.counts.oldFrameCount, 3);
  assert.equal(result.counts.newFrameCount, 3);
});

test("minimal counterexample: audible old-generation frames keep arriving after the new generation started", () => {
  // pos 3 (old generation) arrives late, after pos 4-5 (new generation) have
  // already started -- a genuine leak, not reordering within one generation.
  const packets = buildAttributedTrack({
    positions: [0, 1, 2, 4, 5, 3],
    attributionFor: (pos) => attribution(pos < 4 ? 1 : 2),
  });
  const result = measurePlaybackCutoff(packets, selector);
  assert.equal(result.determinable, true);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.bargeInStartMs, 60); // pos=4 arrives at index 3
  assert.equal(result.lastOldFrame.sequence, 1003); // pos=3, the late arrival
  assert.equal(result.lastOldFrame.arrivalMs, 100); // index 5
  assert.equal(result.residualFrameCount, 1);
  assert.equal(result.residualAudibleFrameCount, 1);
  assert.equal(result.residualSilentFrameCount, 0);
  assert.equal(result.cutoffDelayMs, 100 + 20 - 60);
});

test("minimal counterexample: residual old-generation frames are silence-only, so no audible leak can be claimed", () => {
  const packets = buildAttributedTrack({
    positions: [0, 1, 2, 4, 5, 3],
    attributionFor: (pos) => attribution(pos < 4 ? 1 : 2),
    payloadByte: (pos) => (pos === 3 ? PCMU_SILENCE_BYTE : 0x3c),
  });
  const result = measurePlaybackCutoff(packets, selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.RESIDUAL_SILENCE_ONLY]);
  assert.equal(result.residualFrameCount, 1);
  assert.equal(result.residualAudibleFrameCount, 0);
  assert.equal(result.residualSilentFrameCount, 1);
  // The silence-only residual frame's timing is still reported; only the
  // audible-leak claim is withheld.
  assert.equal(result.cutoffDelayMs, 100 + 20 - 60);
});

test("minimal counterexample: an unattributed packet inside the measurement window blocks a confident claim", () => {
  const packets = buildAttributedTrack({
    positions: [0, 1, 2, 3, 4, 5],
    attributionFor: (pos) => {
      if (pos === 3) return null; // observed, but no playback identity at all
      return attribution(pos < 3 ? 1 : 2);
    },
  });
  const result = measurePlaybackCutoff(packets, selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.UNATTRIBUTED_IN_WINDOW]);
  assert.equal(result.counts.unattributedFrameCount, 1);
  // The unattributed frame is excluded from both old and new buckets.
  assert.equal(result.counts.oldFrameCount, 3);
  assert.equal(result.counts.newFrameCount, 2);
});

test("no evidence: zero new-generation frames observed means barge-in start and cutoff cannot be claimed", () => {
  const packets = buildAttributedTrack({
    positions: [0, 1, 2],
    attributionFor: () => attribution(1),
  });
  const result = measurePlaybackCutoff(packets, selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.NO_NEW_GENERATION_FRAMES]);
  assert.equal(result.bargeInStartMs, null);
  assert.equal(result.residualFrameCount, null);
  assert.equal(result.cutoffDelayMs, null);
  assert.ok(result.lastOldFrame);
});

test("no evidence: zero old-generation frames observed means the prior playback's end cannot be located", () => {
  const packets = buildAttributedTrack({
    positions: [0, 1, 2],
    attributionFor: () => attribution(2),
  });
  const result = measurePlaybackCutoff(packets, selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.NO_OLD_GENERATION_FRAMES]);
  assert.equal(result.lastOldFrame, null);
  assert.equal(result.residualFrameCount, null);
  assert.equal(result.cutoffDelayMs, null);
  assert.ok(result.firstNewFrame);
});

test("no evidence: only silence and only missing attribution together leave nothing determinable", () => {
  const packets = buildAttributedTrack({
    positions: [0, 1, 2],
    attributionFor: () => null,
    payloadByte: () => PCMU_SILENCE_BYTE,
  });
  const result = measurePlaybackCutoff(packets, selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons.sort(), [
    CUTOFF_REASONS.NO_NEW_GENERATION_FRAMES,
    CUTOFF_REASONS.NO_OLD_GENERATION_FRAMES,
  ].sort());
  assert.equal(result.bargeInStartMs, null);
  assert.equal(result.cutoffDelayMs, null);
  assert.equal(result.counts.unattributedFrameCount, 3);
});

test("cross-generation: a third generation present in the capture is reported, not treated as old or new", () => {
  const packets = buildAttributedTrack({
    positions: [0, 1, 2, 3, 4, 5],
    attributionFor: (pos) => {
      if (pos < 2) return attribution(1);
      if (pos < 4) return attribution(2);
      return attribution(3); // a later, third generation (chained barge-in)
    },
  });
  const result = measurePlaybackCutoff(packets, selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.OTHER_GENERATION_PRESENT]);
  assert.equal(result.counts.otherGenerationFrameCount, 2);
  assert.equal(result.counts.oldFrameCount, 2);
  assert.equal(result.counts.newFrameCount, 2);
});

test("loss: a lost sequence near the boundary is surfaced as a caveat rather than crashing or being silently ignored", () => {
  // position 3 (new generation's first frame) is never received.
  const packets = buildAttributedTrack({
    positions: [0, 1, 2, 4, 5],
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  const result = measurePlaybackCutoff(packets, selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.PACKET_LOSS_PRESENT]);
  assert.equal(result.counts.lostPacketCount, 1);
  assert.equal(result.bargeInStartMs, 60); // pos=4 is the first observed new frame
});

test("reorder: a late-arriving old-generation frame is classified by its unwrapped sequence, and its late arrival is still counted as residual", () => {
  // pos=1 (old generation, sequence 1001) arrives after pos=2 (new
  // generation, sequence 1002) despite having a lower sequence number.
  const packets = buildAttributedTrack({
    positions: [0, 2, 1, 3, 4],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  const result = measurePlaybackCutoff(packets, selector);
  assert.equal(result.counts.reorderedPacketCount, 1);
  assert.equal(result.lastOldFrame.sequence, 1001);
  assert.equal(result.lastOldFrame.arrivalMs, 40); // arrives late, at index 2
  assert.equal(result.bargeInStartMs, 20); // pos=2 arrives first, at index 1
  assert.equal(result.determinable, true);
  assert.equal(result.residualFrameCount, 1);
  assert.equal(result.residualAudibleFrameCount, 1);
  assert.equal(result.cutoffDelayMs, 40 + 20 - 20);
});

test("duplicate: a retransmitted old-generation frame after cutover is not double-counted as two residual frames", () => {
  const packets = buildAttributedTrack({
    positions: [0, 1, 2, 3, 4, 1], // position 1 (old generation) retransmitted last
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  const result = measurePlaybackCutoff(packets, selector);
  assert.equal(result.counts.duplicatePacketCount, 1);
  // Only one unique old-generation sequence (1001) exists; the duplicate
  // arrival does not create a second residual frame.
  assert.equal(result.residualFrameCount, 0);
  assert.equal(result.lastOldFrame.sequence, 1002);
});

test("16-bit sequence wraparound spans the generation boundary without misclassification", () => {
  const packets = buildAttributedTrack({
    baseSeq: 65534,
    positions: [0, 1, 2, 3],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  assert.equal(packets[0].sequenceNumber, 65534);
  assert.equal(packets[2].sequenceNumber, 0); // wraps
  const result = measurePlaybackCutoff(packets, selector);
  assert.equal(result.determinable, true);
  assert.equal(result.lastOldFrame.sequence, 65535);
  assert.equal(result.firstNewFrame.sequence, 65536);
  assert.equal(result.residualFrameCount, 0);
});

test("rejects a packet whose attribution names a different call", () => {
  const packets = buildAttributedTrack({
    positions: [0, 1, 2],
    attributionFor: (pos) =>
      pos === 1
        ? { callIdHash: "other-call", playbackIdHash: "pb-1", playbackGeneration: 1 }
        : attribution(pos < 2 ? 1 : 2),
  });
  assert.throws(
    () => measurePlaybackCutoff(packets, selector),
    /cross_call_attribution_packet/,
  );
});

test("rejects a duplicate arrival whose attribution disagrees with the first arrival of the same sequence", () => {
  const packets = buildAttributedTrack({
    positions: [0, 1, 2, 1],
    attributionFor: (pos, index) => attribution(1, index === 3 ? "pb-conflict" : "pb-1"),
  });
  assert.throws(
    () => measurePlaybackCutoff(packets, selector),
    /conflicting_attribution_for_duplicate_sequence/,
  );
});

test("rejects a playback ID that is reported under two different generations", () => {
  const packets = buildAttributedTrack({
    positions: [0, 1, 2],
    attributionFor: (pos) => ({
      callIdHash: CALL_ID,
      playbackIdHash: "pb-shared",
      playbackGeneration: pos < 2 ? 1 : 2,
    }),
  });
  assert.throws(
    () => measurePlaybackCutoff(packets, selector),
    /inconsistent_generation_for_playback_id/,
  );
});

test("rejects a generation that is reported under two different playback IDs", () => {
  const packets = buildAttributedTrack({
    positions: [0, 1, 2],
    attributionFor: (pos) => ({
      callIdHash: CALL_ID,
      playbackIdHash: pos < 2 ? "pb-a" : "pb-b",
      playbackGeneration: 1,
    }),
  });
  assert.throws(
    () => measurePlaybackCutoff(packets, selector),
    /inconsistent_playback_id_for_generation/,
  );
});

test("rejects malformed attribution missing a required field", () => {
  const packets = buildAttributedTrack({
    positions: [0, 1],
    attributionFor: () => ({ callIdHash: CALL_ID, playbackGeneration: 1 }),
  });
  assert.throws(
    () => measurePlaybackCutoff(packets, selector),
    /malformed_attribution/,
  );
});

test("rejects an empty capture", () => {
  assert.throws(() => measurePlaybackCutoff([], selector), /empty_track/);
});

test("rejects a selector whose new generation is not strictly greater than the old one", () => {
  const packets = buildAttributedTrack({
    positions: [0, 1],
    attributionFor: () => attribution(1),
  });
  assert.throws(
    () =>
      measurePlaybackCutoff(packets, {
        callIdHash: CALL_ID,
        oldPlaybackGeneration: 2,
        newPlaybackGeneration: 2,
      }),
    /invalid_selector/,
  );
  assert.throws(
    () =>
      measurePlaybackCutoff(packets, {
        callIdHash: CALL_ID,
        oldPlaybackGeneration: 3,
        newPlaybackGeneration: 2,
      }),
    /invalid_selector/,
  );
});

test("rejects a selector missing callIdHash", () => {
  const packets = buildAttributedTrack({
    positions: [0, 1],
    attributionFor: () => attribution(1),
  });
  assert.throws(
    () =>
      measurePlaybackCutoff(packets, {
        oldPlaybackGeneration: 1,
        newPlaybackGeneration: 2,
      }),
    /invalid_selector/,
  );
});

test("precisionMs reports the fixed PCMU packetization bound on every result", () => {
  const packets = buildAttributedTrack({
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  const result = measurePlaybackCutoff(packets, selector);
  assert.equal(result.precisionMs, 20);
});
