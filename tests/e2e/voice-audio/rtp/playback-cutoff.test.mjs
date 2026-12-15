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
// index is this track's own arrival order. `attributionFor` maps a position
// to its explicit playback attribution and is only ever consulted for the
// "callee" direction -- the caller leg never carries playback attribution.
function buildTrack({
  direction,
  ssrc,
  baseSeq,
  baseTs,
  baseArrivalMs = 0,
  spacingMs = 20,
  positions,
  payloadByte = () => 0x3c,
  attributionFor = () => null,
}) {
  return positions.map((pos, arrivalIndex) => ({
    direction,
    ssrc,
    payloadType: 0,
    sequenceNumber: (baseSeq + pos) % SEQ_MOD,
    timestamp: (baseTs + pos * 160) % TS_MOD,
    arrivalMs: baseArrivalMs + arrivalIndex * spacingMs,
    payload: new Uint8Array(160).fill(payloadByte(pos)),
    attribution: direction === "callee" ? attributionFor(pos, arrivalIndex) : null,
  }));
}

function buildCallerTrack(opts) {
  return buildTrack({ direction: "caller", ssrc: 1111, baseSeq: 2000, baseTs: 900000, ...opts });
}

function buildCalleeTrack(opts) {
  return buildTrack({ direction: "callee", ssrc: 2222, baseSeq: 1000, baseTs: 500000, ...opts });
}

// A single audible caller frame at the given arrival time -- the minimal
// evidence needed for `bargeInStartMs` to resolve to that instant.
function callerBargeInAt(arrivalMs) {
  return buildCallerTrack({ baseArrivalMs: arrivalMs, positions: [0] });
}

function mergeCall(...tracks) {
  return tracks.flat().sort((a, b) => a.arrivalMs - b.arrivalMs);
}

const selector = Object.freeze({
  callIdHash: CALL_ID,
  oldPlaybackGeneration: 1,
  oldPlaybackIdHash: "pb-1",
  newPlaybackGeneration: 2,
  newPlaybackIdHash: "pb-2",
});

test("minimal counterexample: barge-in start comes from the caller's own speech onset, not the callee's new-generation frame", () => {
  // Callee: 4 old-generation frames then 1 new-generation frame, all
  // audible. Caller: silent, then 3 audible frames -- the first audible
  // caller frame (at 20ms) is the real barge-in onset, well before the
  // callee's new generation is even observed (at 80ms).
  const callee = buildCalleeTrack({
    positions: [0, 1, 2, 3, 4],
    attributionFor: (pos) => attribution(pos < 4 ? 1 : 2),
  });
  const caller = buildCallerTrack({
    positions: [0, 1, 2, 3],
    payloadByte: (pos) => (pos === 0 ? 0xff : 0x31),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, true);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.bargeInStartMs, 20);
  assert.equal(result.lastOldFrame.arrivalMs, 60);
  assert.equal(result.firstNewFrame.arrivalMs, 80);
  assert.equal(result.residualFrameCount, 3);
  assert.equal(result.residualAudibleFrameCount, 3);
  assert.equal(result.residualSilentFrameCount, 0);
  assert.equal(result.cutoffDelayMs, 60);
  assert.equal(result.bargeInCutoffMs, 60);
});

test("clean cutoff: old generation's last arrival is strictly before the caller's barge-in onset", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1, 2, 3, 4, 5],
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  // The caller's barge-in is observed exactly when the new generation's
  // first frame arrives (60ms); the old generation's last frame already
  // arrived at 40ms, so there is zero residual.
  const caller = callerBargeInAt(60);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, true);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.bargeInStartMs, 60);
  assert.equal(result.lastOldFrame.arrivalMs, 40);
  assert.equal(result.residualFrameCount, 0);
  assert.equal(result.cutoffDelayMs, 0); // 40 + 20 - 60
  assert.equal(result.bargeInCutoffMs, 0);
});

test("cutoffDelayMs can be negative (old generation already stopped before the barge-in); bargeInCutoffMs clamps to the non-negative value the evidence contract's `nat` field requires", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  const caller = callerBargeInAt(100);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.cutoffDelayMs, -80); // 0 + 20 - 100
  assert.equal(result.bargeInCutoffMs, 0);
  assert.equal(result.determinable, true);
});

test("minimal counterexample: residual old-generation frames are silence-only, so no audible leak can be claimed", () => {
  // p0 (old) arrives at 0ms, p2 (new) at 20ms, p1 (old) arrives late at
  // 60ms -- after the caller's barge-in (observed at 20ms) -- but p1's
  // payload is silence, so this cannot be reported as a confirmed leak.
  const callee = buildCalleeTrack({
    positions: [0, 2, 3, 1],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
    payloadByte: (pos) => (pos === 1 ? PCMU_SILENCE_BYTE : 0x3c),
  });
  const caller = callerBargeInAt(20);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.RESIDUAL_SILENCE_ONLY]);
  assert.equal(result.residualFrameCount, 1);
  assert.equal(result.residualAudibleFrameCount, 0);
  assert.equal(result.residualSilentFrameCount, 1);
  // The silence-only residual frame's timing is still reported; only the
  // audible-leak claim is withheld.
  assert.equal(result.cutoffDelayMs, 60); // 60 + 20 - 20
});

test("minimal counterexample: an unattributed packet after the known anchors still blocks a confident claim", () => {
  // p2 (unattributed) arrives at 40ms, after both bargeInStartMs (20ms,
  // from p1/new) and lastOldFrame.arrivalMs (0ms, from p0/old) -- a window
  // bounded only by those two anchors would miss it entirely.
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    attributionFor: (pos) => {
      if (pos === 0) return attribution(1);
      if (pos === 1) return attribution(2);
      return null; // observed, but no playback identity at all
    },
  });
  const caller = callerBargeInAt(20);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.UNATTRIBUTED_IN_WINDOW]);
  assert.equal(result.counts.unattributedFrameCount, 1);
  assert.equal(result.residualFrameCount, 0);
});

test("no evidence: zero new-generation frames still reports residual against observed old frames, but is not determinable", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    attributionFor: () => attribution(1),
  });
  const caller = callerBargeInAt(1000);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.NO_NEW_GENERATION_FRAMES]);
  assert.equal(result.firstNewFrame, null);
  // bargeInStartMs is caller-derived, independent of whether any new
  // generation frame was ever observed on the callee leg.
  assert.equal(result.bargeInStartMs, 1000);
  assert.equal(result.lastOldFrame.arrivalMs, 40);
  assert.equal(result.residualFrameCount, 0);
  assert.equal(result.cutoffDelayMs, -940); // 40 + 20 - 1000
});

test("no evidence: zero old-generation frames observed means the prior playback's end cannot be located", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    attributionFor: () => attribution(2),
  });
  const caller = callerBargeInAt(5);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.NO_OLD_GENERATION_FRAMES]);
  assert.equal(result.lastOldFrame, null);
  assert.equal(result.residualFrameCount, null);
  assert.equal(result.cutoffDelayMs, null);
  assert.equal(result.bargeInCutoffMs, null);
  assert.equal(result.bargeInStartMs, 5);
  assert.ok(result.firstNewFrame);
});

test("no evidence: a present but entirely silent caller leg cannot support a barge-in claim, even with a clean callee transition", () => {
  const caller = buildCallerTrack({
    positions: [0, 1],
    payloadByte: () => PCMU_SILENCE_BYTE,
  });
  const callee = buildCalleeTrack({
    positions: [0, 1, 2, 3],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.NO_CALLER_BARGE_IN_OBSERVED]);
  assert.equal(result.bargeInStartMs, null);
  assert.equal(result.residualFrameCount, null);
  assert.equal(result.cutoffDelayMs, null);
  assert.equal(result.bargeInCutoffMs, null);
  assert.ok(result.lastOldFrame);
  assert.ok(result.firstNewFrame);
});

test("no evidence: a generation whose every frame decodes silent cannot be shown to have ever played, even with zero residual", () => {
  // Both the single old-generation frame and the single new-generation
  // frame are literal PCMU silence; a byte-literal check and an
  // arrival-only check would both report a clean `true` cutoff here.
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
    payloadByte: () => PCMU_SILENCE_BYTE,
  });
  const caller = callerBargeInAt(5);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.OLD_GENERATION_SILENT_ONLY,
    CUTOFF_REASONS.NEW_GENERATION_SILENT_ONLY,
  ]);
});

test("decoded (not byte-literal) silence classification: a near-silent mu-law code that is not the literal silence byte is still silent", () => {
  // p1 (old, late reorder arrival) carries 0x7f -- mu-law's other
  // near-zero code, distinct from PCMU_SILENCE_BYTE (0xff) but decoding to
  // the same inaudible amplitude.
  const callee = buildCalleeTrack({
    positions: [0, 2, 1],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
    payloadByte: (pos) => (pos === 1 ? 0x7f : 0x3c),
  });
  const caller = callerBargeInAt(20);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.RESIDUAL_SILENCE_ONLY]);
  assert.equal(result.residualFrameCount, 1);
  assert.equal(result.residualAudibleFrameCount, 0);
  assert.equal(result.residualSilentFrameCount, 1);
});

test("cross-generation: a third playback attempt present in the capture is reported, not treated as old or new", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1, 2, 3, 4, 5],
    attributionFor: (pos) => {
      if (pos < 2) return attribution(1);
      if (pos < 4) return attribution(2);
      return attribution(3, "pb-3"); // a later, third generation (chained barge-in)
    },
  });
  const caller = callerBargeInAt(40);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.OTHER_PLAYBACK_PRESENT]);
  assert.equal(result.counts.otherPlaybackFrameCount, 2);
  assert.equal(result.counts.oldFrameCount, 2);
  assert.equal(result.counts.newFrameCount, 2);
});

test("a retried playback attempt within the selected old generation is reported as other-playback, not rejected as a contradiction", () => {
  // p1 shares the old generation (1) but was presented under a different
  // playbackIdHash -- a legitimate retry, per timeline.mjs's own convention
  // that one generation may be re-presented under more than one playback
  // ID (see output-fence.ts's accepted re-presentation path).
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    attributionFor: (pos) => {
      if (pos === 0) return attribution(1, "pb-1");
      if (pos === 1) return attribution(1, "pb-1-retry");
      return attribution(2, "pb-2");
    },
  });
  const caller = callerBargeInAt(40);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.counts.oldFrameCount, 1);
  assert.equal(result.counts.newFrameCount, 1);
  assert.equal(result.counts.otherPlaybackFrameCount, 1);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.OTHER_PLAYBACK_PRESENT]);
});

test("loss: a lost callee sequence near the boundary is surfaced as a caveat rather than crashing or being silently ignored", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1, 2, 4, 5], // position 3 (new generation's first frame) never arrives
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  const caller = callerBargeInAt(60);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.PACKET_LOSS_PRESENT]);
  assert.equal(result.counts.lostPacketCount, 1);
  assert.equal(result.firstNewFrame.arrivalMs, 60); // pos=4 is the first observed new frame
});

test("loss: a lost caller sequence is also surfaced, not just loss on the callee leg", () => {
  const caller = buildCallerTrack({
    positions: [0, 2], // position 1 never arrives
    payloadByte: (pos) => (pos === 0 ? PCMU_SILENCE_BYTE : 0x3c),
  });
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.PACKET_LOSS_PRESENT]);
  assert.equal(result.counts.callerLostPacketCount, 1);
  assert.equal(result.counts.lostPacketCount, 0);
  assert.equal(result.bargeInStartMs, 20); // the caller's one audible frame
  assert.equal(result.residualFrameCount, 0);
});

test("reorder: arrival-time (not media-sequence) extremes select lastOldFrame when a lower-sequence old frame arrives last", () => {
  // p1 (old, sequence 1001) is the lowest-sequence old frame but arrives
  // last (60ms), after p2 (old, sequence 1002, arrives at 20ms). Selecting
  // lastOldFrame by max sequence would wrongly pick p2 (20ms) instead of
  // the frame that actually arrived last.
  const callee = buildCalleeTrack({
    positions: [0, 2, 3, 1],
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  const caller = callerBargeInAt(40);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, true);
  assert.equal(result.lastOldFrame.sequence, 1001);
  assert.equal(result.lastOldFrame.arrivalMs, 60);
  assert.equal(result.residualFrameCount, 1);
  assert.equal(result.cutoffDelayMs, 40); // 60 + 20 - 40
  assert.equal(result.bargeInCutoffMs, 40);
});

test("reorder: arrival-time (not media-sequence) extremes select firstNewFrame when a higher-sequence new frame arrives first", () => {
  // p3 (new, sequence 1003) arrives first (20ms), before p2 (new,
  // sequence 1002, arrives at 60ms). Selecting firstNewFrame by min
  // sequence would wrongly pick p2 (60ms), missing the earlier evidence.
  const callee = buildCalleeTrack({
    positions: [0, 3, 1, 2],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  const caller = callerBargeInAt(0);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, true);
  assert.equal(result.firstNewFrame.sequence, 1003);
  assert.equal(result.firstNewFrame.arrivalMs, 20);
  assert.equal(result.lastOldFrame.sequence, 1001);
  assert.equal(result.lastOldFrame.arrivalMs, 40);
  assert.equal(result.residualFrameCount, 2);
  assert.equal(result.cutoffDelayMs, 60); // 40 + 20 - 0
});

test("duplicate: a retransmitted old-generation frame after cutover is not double-counted as a second residual frame", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1, 2, 3, 4, 1], // position 1 (old generation) retransmitted last
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  const caller = callerBargeInAt(60);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.counts.duplicatePacketCount, 1);
  assert.equal(result.lastOldFrame.sequence, 1002);
  assert.equal(result.lastOldFrame.arrivalMs, 40);
  assert.equal(result.residualFrameCount, 0);
  assert.equal(result.determinable, true);
});

test("16-bit sequence wraparound on the callee leg spans the generation boundary without misclassification", () => {
  const callee = buildCalleeTrack({
    baseSeq: 65534,
    positions: [0, 1, 2, 3],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  const caller = callerBargeInAt(40);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, true);
  assert.equal(result.lastOldFrame.sequence, 65535);
  assert.equal(result.firstNewFrame.sequence, 65536);
  assert.equal(result.residualFrameCount, 0);
});

test("16-bit sequence wraparound on the caller leg does not introduce spurious loss or reorder", () => {
  const caller = buildCallerTrack({
    baseSeq: 65534,
    positions: [0, 1, 2],
    payloadByte: (pos) => (pos === 0 ? PCMU_SILENCE_BYTE : 0x3c),
  });
  assert.equal(caller[0].sequenceNumber, 65534);
  assert.equal(caller[2].sequenceNumber, 0); // wraps
  const callee = buildCalleeTrack({
    baseArrivalMs: 10,
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, true);
  assert.equal(result.counts.callerReorderedPacketCount, 0);
  assert.equal(result.counts.callerLostPacketCount, 0);
  assert.equal(result.bargeInStartMs, 20);
  assert.equal(result.residualFrameCount, 0);
});

test("rejects a callee packet whose attribution names a different call", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    attributionFor: (pos) =>
      pos === 1
        ? { callIdHash: "other-call", playbackIdHash: "pb-1", playbackGeneration: 1 }
        : attribution(pos < 2 ? 1 : 2),
  });
  const caller = callerBargeInAt(0);
  assert.throws(
    () => measurePlaybackCutoff(mergeCall(caller, callee), selector),
    /cross_call_attribution_packet/,
  );
});

test("rejects a duplicate arrival whose attribution disagrees with the first arrival of the same sequence", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1, 2, 1],
    attributionFor: (pos, index) => attribution(1, index === 3 ? "pb-conflict" : "pb-1"),
  });
  const caller = callerBargeInAt(0);
  assert.throws(
    () => measurePlaybackCutoff(mergeCall(caller, callee), selector),
    /conflicting_attribution_for_duplicate_sequence/,
  );
});

test("rejects a playback ID that is reported under two different generations", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    attributionFor: (pos) => ({
      callIdHash: CALL_ID,
      playbackIdHash: "pb-shared",
      playbackGeneration: pos < 2 ? 1 : 2,
    }),
  });
  const caller = callerBargeInAt(0);
  assert.throws(
    () => measurePlaybackCutoff(mergeCall(caller, callee), selector),
    /inconsistent_generation_for_playback_id/,
  );
});

test("rejects malformed attribution missing a required field", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: () => ({ callIdHash: CALL_ID, playbackGeneration: 1 }),
  });
  const caller = callerBargeInAt(0);
  assert.throws(
    () => measurePlaybackCutoff(mergeCall(caller, callee), selector),
    /malformed_attribution/,
  );
});

test("rejects a caller packet that carries playback attribution -- the caller leg is never itself a playback", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  const caller = [
    {
      direction: "caller",
      ssrc: 1111,
      payloadType: 0,
      sequenceNumber: 2000,
      timestamp: 900000,
      arrivalMs: 0,
      payload: new Uint8Array(160).fill(0x3c),
      attribution: attribution(1),
    },
  ];
  assert.throws(
    () => measurePlaybackCutoff(mergeCall(caller, callee), selector),
    /unexpected_caller_attribution/,
  );
});

test("rejects an empty capture and a capture missing one direction entirely", () => {
  assert.throws(() => measurePlaybackCutoff([], selector), /empty_track/);
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  assert.throws(() => measurePlaybackCutoff(callee, selector), /empty_track:caller/);
  const caller = callerBargeInAt(0);
  assert.throws(() => measurePlaybackCutoff(caller, selector), /empty_track:callee/);
});

test("rejects a packet tagged with an unknown direction", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  const caller = callerBargeInAt(0);
  const packets = mergeCall(caller, callee);
  packets[0] = { ...packets[0], direction: "echo" };
  assert.throws(
    () => measurePlaybackCutoff(packets, selector),
    /unknown_source_direction:echo/,
  );
});

test("rejects a shared SSRC across directions", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  const caller = callerBargeInAt(0).map((packet) => ({ ...packet, ssrc: 2222 }));
  assert.throws(
    () => measurePlaybackCutoff(mergeCall(caller, callee), selector),
    /cross_direction_ssrc_reuse/,
  );
});

test("rejects invalid arrival times: null, a numeric string, and a negative value", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  const caller = callerBargeInAt(0);
  const withNullArrival = mergeCall(caller, callee);
  withNullArrival[withNullArrival.length - 1] = {
    ...withNullArrival[withNullArrival.length - 1],
    arrivalMs: null,
  };
  assert.throws(() => measurePlaybackCutoff(withNullArrival, selector), /invalid_arrival_time/);

  const withStringArrivals = mergeCall(caller, callee).map((packet) => ({
    ...packet,
    arrivalMs: String(packet.arrivalMs),
  }));
  assert.throws(() => measurePlaybackCutoff(withStringArrivals, selector), /invalid_arrival_time/);

  const withNegativeArrival = mergeCall(caller, callee);
  withNegativeArrival[0] = { ...withNegativeArrival[0], arrivalMs: -1 };
  assert.throws(() => measurePlaybackCutoff(withNegativeArrival, selector), /invalid_arrival_time/);
});

test("rejects a profile override that deviates from the canonical PCMU 8kHz/20ms contract, even when internally consistent", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  const caller = callerBargeInAt(0);
  const packets = mergeCall(caller, callee);
  // PT8 / 16kHz / 10ms / 160 samples is internally consistent
  // (10ms * 16000Hz / 1000 === 160) but is not the PCMU contract this
  // module's silence-decoding and precision assumptions depend on.
  assert.throws(
    () =>
      measurePlaybackCutoff(packets, selector, {
        profile: { payloadType: 8, sampleRateHz: 16000, packetizationMs: 10, samplesPerPacket: 160 },
      }),
    /unsupported_profile_override/,
  );
});

test("rejects a selector whose new generation is not strictly greater than the old one", () => {
  const callee = buildCalleeTrack({ positions: [0, 1], attributionFor: () => attribution(1) });
  const caller = callerBargeInAt(0);
  const packets = mergeCall(caller, callee);
  assert.throws(
    () =>
      measurePlaybackCutoff(packets, {
        callIdHash: CALL_ID,
        oldPlaybackGeneration: 2,
        oldPlaybackIdHash: "pb-2",
        newPlaybackGeneration: 2,
        newPlaybackIdHash: "pb-2b",
      }),
    /invalid_selector/,
  );
});

test("rejects a selector missing callIdHash or either playbackIdHash", () => {
  const callee = buildCalleeTrack({ positions: [0, 1], attributionFor: () => attribution(1) });
  const caller = callerBargeInAt(0);
  const packets = mergeCall(caller, callee);
  assert.throws(
    () =>
      measurePlaybackCutoff(packets, {
        oldPlaybackGeneration: 1,
        oldPlaybackIdHash: "pb-1",
        newPlaybackGeneration: 2,
        newPlaybackIdHash: "pb-2",
      }),
    /invalid_selector/,
  );
  assert.throws(
    () =>
      measurePlaybackCutoff(packets, {
        callIdHash: CALL_ID,
        oldPlaybackGeneration: 1,
        newPlaybackGeneration: 2,
        newPlaybackIdHash: "pb-2",
      }),
    /invalid_selector/,
  );
});

test("precisionMs reports the fixed PCMU packetization bound on every result", () => {
  const callee = buildCalleeTrack({ positions: [0, 1], attributionFor: (pos) => attribution(pos < 1 ? 1 : 2) });
  const caller = callerBargeInAt(0);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.precisionMs, 20);
});
