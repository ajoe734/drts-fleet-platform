/**
 * `VOICE-E2E-RTP-001-DEV-5` is an offline, independently verifiable development
 * unit under parent card `VOICE-E2E-RTP-001` (owner `Gemini2`, reviewer
 * `Claude2`).
 *
 * Scope & boundary:
 * - Parent card `VOICE-E2E-RTP-001` retains its original delivery scope and
 *   external acceptance; this card performs no external actions and does not
 *   modify the parent card, its candidate, or any merged module.
 * - Write scope is strictly this single offline Node test file.
 * - Re-attachment point (`接回位置`) for `VOICE-E2E-RTP-001`: once live
 *   bidirectional RTP captures (e.g. PJSUA2/Asterisk) and live fault injection
 *   are wired, the same `scheduleFaults` -> real bidirectional capture ->
 *   `analyzeBidirectionalCall` -> `assessRecovery` contract verifies real
 *   impairments without ever substituting schedule metadata for measurements.
 * - Offline only: synthetic 8 kHz PCMU 20 ms bidirectional packet arrays; no
 *   real audio, no network calls, no PBX, no dev servers, no hosted/D2 claim.
 * - `VOICE-E2E-FAULT-001-DEV-5` synchronized `rtp_frame` events with explicit
 *   `direction`/`source` and migrated `assessRecovery` calls to bind the same
 *   bidirectional `mediaCapture` (removing self-reported RTP counter bypass).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { RTP_SOURCE_BY_DIRECTION } from "../faults/fault-media-evidence.mjs";
import {
  FAULT_KINDS,
  assessRecovery,
  scheduleFaults,
} from "../faults/fault-policy.mjs";
import { ulawSampleToLinear16 } from "../sip-to-llm-sim/audio-synth.mjs";
import {
  PCMU_SILENCE_BYTE,
  PCMU_TRACK_PROFILE,
  analyzeBidirectionalCall,
  reconstructTrackPcm,
} from "./track-analysis.mjs";

const SEQ_MOD = 0x10000;
const TS_MOD = 0x100000000;
const PACKET_COUNT = 20;
const PACKET_SPACING_MS = 20;
const SAMPLES_PER_PACKET = 160;
const SAMPLE_RATE_HZ = 8000;
const BASE_SEQ = 1000;
const BASE_TS = 500000;
const CALLER_SSRC = 1111;
const CALLEE_SSRC = 2222;
const NOW_MS = 400;

const SEED_PRIMARY = "voice-e2e-rtp-001-dev-5-seed-01";
const SEED_SECONDARY = "voice-e2e-rtp-001-dev-5-seed-02";

const SCOPE = Object.freeze({
  callIdHash: "1".repeat(64),
  sessionIdHash: "2".repeat(64),
  generation: 1,
});
const CHANNEL_ID_HASH = "5".repeat(64);

const PLAN_DEFAULTS = Object.freeze({
  ...SCOPE,
  channelIdHash: CHANNEL_ID_HASH,
  operationRef: "op-voice-e2e-rtp-001-dev-5",
  startedAtMs: 40,
  triggerTimeoutMs: 260,
  recoveryTimeoutMs: 500,
  cleanupTimeoutMs: 200,
  faults: ["rtp_loss", "rtp_jitter", "rtp_reorder"],
  handoff: null,
  mediaWindow: 10,
});

function callerByteAt(pos) {
  return 0x20 + pos;
}

function calleeByteAt(pos) {
  return 0xa0 + pos;
}

function buildCleanDirectionTrack({
  direction,
  ssrc,
  byteAtPos,
  count = PACKET_COUNT,
}) {
  return Array.from({ length: count }, (_, pos) => ({
    callIdHash: SCOPE.callIdHash,
    sessionIdHash: SCOPE.sessionIdHash,
    generation: SCOPE.generation,
    channelIdHash: CHANNEL_ID_HASH,
    direction,
    source: RTP_SOURCE_BY_DIRECTION[direction],
    ssrc,
    payloadType: 0,
    sequenceNumber: (BASE_SEQ + pos) % SEQ_MOD,
    timestamp: (BASE_TS + pos * SAMPLES_PER_PACKET) % TS_MOD,
    arrivalMs: pos * PACKET_SPACING_MS,
    payload: new Uint8Array(SAMPLES_PER_PACKET).fill(byteAtPos(pos)),
  }));
}

function buildCleanBidirectionalTracks() {
  return {
    caller: buildCleanDirectionTrack({
      direction: "caller",
      ssrc: CALLER_SSRC,
      byteAtPos: callerByteAt,
    }),
    callee: buildCleanDirectionTrack({
      direction: "callee",
      ssrc: CALLEE_SSRC,
      byteAtPos: calleeByteAt,
    }),
  };
}

function mergeBidirectional(callerPackets, calleePackets) {
  return [...callerPackets, ...calleePackets].sort(
    (a, b) =>
      a.arrivalMs - b.arrivalMs ||
      (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
  );
}

function buildRtpFrameEvents(trackPackets, direction) {
  return trackPackets.map((packet, pos) => ({
    ...SCOPE,
    eventId: `${direction}-rtp-${pos}`,
    type: "rtp_frame",
    direction,
    channelIdHash: CHANNEL_ID_HASH,
    source: RTP_SOURCE_BY_DIRECTION[direction],
    atMs: packet.arrivalMs,
  }));
}

function expectedOccurrenceFromSeed(seed, kind, mediaWindow) {
  const digest = createHash("sha256")
    .update(JSON.stringify([seed, kind]))
    .digest();
  return 1 + (digest.readUInt32BE(0) % mediaWindow);
}

function resolveScheduledFrameIndex(trigger, direction) {
  assert.equal(trigger.status, "triggered");
  assert.equal(trigger.on, "rtp_frame");
  assert.equal(trigger.direction, direction);
  assert.ok(typeof trigger.triggerId === "string");
  const prefix = `${direction}-rtp-`;
  assert.ok(
    trigger.triggerId.startsWith(prefix),
    `unexpected triggerId ${trigger.triggerId} for ${direction}`,
  );
  const pos = Number(trigger.triggerId.slice(prefix.length));
  assert.ok(Number.isInteger(pos));
  assert.equal(trigger.triggeredAtMs, pos * PACKET_SPACING_MS);
  assert.ok(
    pos > 0 && pos < PACKET_COUNT - 2,
    `scheduled frame ${pos} must be strictly interior`,
  );
  return pos;
}

function clonePacket(packet) {
  return {
    ...packet,
    payload: new Uint8Array(packet.payload),
  };
}

function applyScheduledLoss(packets, startPos, dropCount = 2) {
  assert.ok(startPos > 0 && startPos + dropCount < packets.length);
  return packets
    .filter((_, idx) => idx < startPos || idx >= startPos + dropCount)
    .map(clonePacket);
}

function applyScheduledJitter(packets, startPos, offsetsMs = [12, -6, 8]) {
  assert.ok(startPos > 0 && startPos + offsetsMs.length < packets.length);
  const mutated = packets.map((packet, idx) => {
    const copy = clonePacket(packet);
    const offsetIdx = idx - startPos;
    if (offsetIdx >= 0 && offsetIdx < offsetsMs.length) {
      copy.arrivalMs += offsetsMs[offsetIdx];
    }
    return copy;
  });
  for (let i = 1; i < mutated.length; i += 1) {
    assert.ok(
      mutated[i].arrivalMs >= mutated[i - 1].arrivalMs,
      `jitter produced decreasing arrivalMs at index ${i}`,
    );
  }
  return mutated;
}

function applyScheduledReorder(packets, startPos, lateOffsetAfterNextMs = 10) {
  assert.ok(startPos > 0 && startPos + 2 < packets.length);
  assert.ok(
    lateOffsetAfterNextMs > 0 && lateOffsetAfterNextMs < PACKET_SPACING_MS,
  );
  const mutated = packets.map(clonePacket);
  const earlyLatePacket = mutated[startPos];
  const nextPacket = mutated[startPos + 1];
  earlyLatePacket.arrivalMs = nextPacket.arrivalMs + lateOffsetAfterNextMs;
  mutated[startPos] = nextPacket;
  mutated[startPos + 1] = earlyLatePacket;
  return mutated;
}

// Independent RFC 3550 smoothed jitter and WAV SHA-256 calculations that do not
// call track-analysis.mjs internals.
function unwrapSeqIndependent(packets) {
  let highest = null;
  return packets.map((packet) => {
    const raw = packet.sequenceNumber;
    if (highest === null) {
      highest = raw;
      return raw;
    }
    const highestRaw = ((highest % SEQ_MOD) + SEQ_MOD) % SEQ_MOD;
    let delta = raw - highestRaw;
    if (delta > SEQ_MOD / 2) delta -= SEQ_MOD;
    else if (delta < -SEQ_MOD / 2) delta += SEQ_MOD;
    const unwrapped = highest + delta;
    if (unwrapped > highest) highest = unwrapped;
    return unwrapped;
  });
}

function expectedRfc3550JitterMs(trackPackets) {
  const unwrapped = unwrapSeqIndependent(trackPackets);
  const seen = new Set();
  let jitterTicks = 0;
  let prev = null;
  for (let i = 0; i < trackPackets.length; i += 1) {
    const seq = unwrapped[i];
    if (seen.has(seq)) continue;
    seen.add(seq);
    const timestampTicks = (seq - unwrapped[0]) * SAMPLES_PER_PACKET;
    const arrivalTicks = (trackPackets[i].arrivalMs / 1000) * SAMPLE_RATE_HZ;
    if (prev !== null) {
      const diff = Math.abs(
        arrivalTicks -
          prev.arrivalTicks -
          (timestampTicks - prev.timestampTicks),
      );
      jitterTicks += (diff - jitterTicks) / 16;
    }
    prev = { timestampTicks, arrivalTicks };
  }
  return (jitterTicks / SAMPLE_RATE_HZ) * 1000;
}

function expectedPcmSha256(frameCount, byteAtFrame) {
  const pcm = Buffer.alloc(frameCount * SAMPLES_PER_PACKET * 2);
  for (let frame = 0; frame < frameCount; frame += 1) {
    const sample = ulawSampleToLinear16(byteAtFrame(frame));
    for (let s = 0; s < SAMPLES_PER_PACKET; s += 1) {
      pcm.writeInt16LE(sample, (frame * SAMPLES_PER_PACKET + s) * 2);
    }
  }
  return createHash("sha256").update(pcm).digest("hex");
}

function computeIndependentExpectedStats(
  trackPackets,
  { ssrc, cleanByteAtFrame },
) {
  const unwrapped = unwrapSeqIndependent(trackPackets);
  const firstArrivalBySeq = new Map();
  let runningMax = -Infinity;
  let duplicatePacketCount = 0;
  let reorderedPacketCount = 0;

  unwrapped.forEach((seq, index) => {
    if (firstArrivalBySeq.has(seq)) {
      duplicatePacketCount += 1;
      return;
    }
    firstArrivalBySeq.set(seq, index);
    if (seq < runningMax) reorderedPacketCount += 1;
    else runningMax = seq;
  });

  const uniqueSeqs = [...firstArrivalBySeq.keys()];
  const minSequence = Math.min(...uniqueSeqs);
  const maxSequence = Math.max(...uniqueSeqs);
  const expectedPacketCount = maxSequence - minSequence + 1;
  const receivedPacketCount = uniqueSeqs.length;
  const lostPacketCount = expectedPacketCount - receivedPacketCount;

  const byteAtRelativeFrame = (frameIndex) => {
    const seq = minSequence + frameIndex;
    if (!firstArrivalBySeq.has(seq)) return PCMU_SILENCE_BYTE;
    return cleanByteAtFrame(seq - BASE_SEQ);
  };

  let silentFrameCount = 0;
  for (let f = 0; f < expectedPacketCount; f += 1) {
    if (byteAtRelativeFrame(f) === PCMU_SILENCE_BYTE) silentFrameCount += 1;
  }

  return {
    analysis: {
      ssrc,
      minSequence,
      maxSequence,
      expectedPacketCount,
      receivedPacketCount,
      duplicatePacketCount,
      reorderedPacketCount,
      lostPacketCount,
      jitterMs: expectedRfc3550JitterMs(trackPackets),
      senderPauses: [],
    },
    reconstruction: {
      minSequence,
      maxSequence,
      totalFrameCount: expectedPacketCount,
      receivedFrameCount: receivedPacketCount,
      filledFrameCount: lostPacketCount,
      pausedSampleCount: 0,
    },
    silentFrameCount,
    sha256: expectedPcmSha256(expectedPacketCount, byteAtRelativeFrame),
  };
}

function assertMeasuredTrackMatchesIndependent(actualTrack, expected) {
  assert.equal(actualTrack.analysis.ssrc, expected.analysis.ssrc);
  assert.equal(actualTrack.analysis.minSequence, expected.analysis.minSequence);
  assert.equal(actualTrack.analysis.maxSequence, expected.analysis.maxSequence);
  assert.equal(
    actualTrack.analysis.expectedPacketCount,
    expected.analysis.expectedPacketCount,
  );
  assert.equal(
    actualTrack.analysis.receivedPacketCount,
    expected.analysis.receivedPacketCount,
  );
  assert.equal(
    actualTrack.analysis.duplicatePacketCount,
    expected.analysis.duplicatePacketCount,
  );
  assert.equal(
    actualTrack.analysis.reorderedPacketCount,
    expected.analysis.reorderedPacketCount,
  );
  assert.equal(
    actualTrack.analysis.lostPacketCount,
    expected.analysis.lostPacketCount,
  );
  assert.ok(
    Math.abs(actualTrack.analysis.jitterMs - expected.analysis.jitterMs) <=
      1e-12,
    `jitterMs mismatch: actual=${actualTrack.analysis.jitterMs}, expected=${expected.analysis.jitterMs}`,
  );
  assert.deepEqual(
    actualTrack.analysis.senderPauses,
    expected.analysis.senderPauses,
  );
  assert.deepEqual(actualTrack.reconstruction, expected.reconstruction);
  assert.equal(
    actualTrack.description.silentFrameCount,
    expected.silentFrameCount,
  );
  assert.equal(actualTrack.description.sha256, expected.sha256);
}

function assertTrackUnchanged(actualTrack, baselineTrack) {
  assert.deepEqual(actualTrack.analysis, baselineTrack.analysis);
  assert.deepEqual(actualTrack.reconstruction, baselineTrack.reconstruction);
  assert.deepEqual(actualTrack.description, baselineTrack.description);
  assert.equal(Buffer.compare(actualTrack.wavBytes, baselineTrack.wavBytes), 0);
}

const FAULT_TYPE_BY_KIND = Object.freeze({
  rtp_loss: "packet_loss",
  rtp_jitter: "packet_jitter",
  rtp_reorder: "packet_reorder",
});

function buildObservedFromBidirectionalCapture(
  trigger,
  capturePackets,
  analysis,
  overrides = {},
) {
  const booking = {
    action: "create_owned_order",
    intentId: "intent-rtp-001-dev-5",
    operationRef: trigger.operationRef,
    confirmationId: "confirm-rtp-001-dev-5",
    proposalVersion: 1,
    draftVersion: 1,
    receiptId: "receipt-rtp-001-dev-5",
    receiptVersion: 1,
    orderId: "order-rtp-001-dev-5",
    orderVersion: 1,
    dispatchWorkId: "dispatch-rtp-001-dev-5",
    qualificationSha256: "3".repeat(64),
    requirementsSha256: "4".repeat(64),
    callState: "awaiting_dispatch",
    hangup: null,
  };

  const faultType = FAULT_TYPE_BY_KIND[trigger.kind];
  if (!faultType) {
    throw new Error(`unexpected fault kind ${trigger.kind}`);
  }

  const faultObservation = {
    ...SCOPE,
    atMs: trigger.triggeredAtMs + 20,
    triggerId: trigger.triggerId,
    type: faultType,
    direction: trigger.direction,
    ...(overrides.faultOverrides ?? {}),
  };

  return {
    confirmation: {
      ...SCOPE,
      confirmationId: booking.confirmationId,
      proposalVersion: booking.proposalVersion,
      decision: "confirm",
      playbackGeneration: 1,
      atMs: 10,
      expiresMs: 30,
    },
    before: {
      ...SCOPE,
      atMs: 20,
      playbackGeneration: 1,
      booking,
    },
    fault: faultObservation,
    recovery: {
      ...SCOPE,
      type: "audio_resumed",
      direction: trigger.direction,
      triggerId: trigger.triggerId,
      atMs: trigger.triggeredAtMs + 60,
      echoAssessment: "checked_non_echo",
      booking: structuredClone(booking),
      commands: [
        {
          callIdHash: SCOPE.callIdHash,
          commandId: booking.receiptId,
          intentId: booking.intentId,
          action: booking.action,
          status: "succeeded",
          orderId: booking.orderId,
          resultVersion: booking.receiptVersion,
        },
      ],
      durableCommitCount: 1,
      unexpectedWrites: 0,
      handoff: null,
      ...(overrides.recoveryOverrides ?? {}),
    },
    ...(overrides.omitMediaCapture
      ? {}
      : {
          mediaCapture: {
            ...SCOPE,
            channelIdHash: CHANNEL_ID_HASH,
            captureStartedMs: capturePackets[0].arrivalMs,
            captureEndedMs: capturePackets[capturePackets.length - 1].arrivalMs,
            packets: capturePackets,
            analysis,
          },
        }),
    cleanup: {
      callIdHash: SCOPE.callIdHash,
      atMs: trigger.triggeredAtMs + 80,
      openChannels: 0,
      openBridges: 0,
      openExternalMedia: 0,
      openProviderSessions: 0,
      orphanedFixtures: 0,
      orphanedOffers: 0,
      orphanedRecordings: 0,
    },
  };
}

function scheduleRtpFaults(
  trackPackets,
  direction,
  seed = SEED_PRIMARY,
  faultsOrder,
) {
  const events = buildRtpFrameEvents(trackPackets, direction);
  const plan = {
    ...PLAN_DEFAULTS,
    direction,
    seed,
    ...(faultsOrder ? { faults: faultsOrder } : {}),
  };
  const triggers = scheduleFaults(plan, events, NOW_MS);
  const byKind = new Map(triggers.map((trigger) => [trigger.kind, trigger]));
  return { triggers, byKind, events, plan };
}

test("clean baseline: synthetic 8 kHz PCMU 20 ms bidirectional capture matches independent stats", () => {
  const { caller, callee } = buildCleanBidirectionalTracks();
  const merged = mergeBidirectional(caller, callee);
  const result = analyzeBidirectionalCall(merged);

  assert.deepEqual(result.profile, PCMU_TRACK_PROFILE);
  assert.deepEqual(result.roles, ["caller", "callee"]);

  const expectedCaller = computeIndependentExpectedStats(caller, {
    ssrc: CALLER_SSRC,
    cleanByteAtFrame: callerByteAt,
  });
  const expectedCallee = computeIndependentExpectedStats(callee, {
    ssrc: CALLEE_SSRC,
    cleanByteAtFrame: calleeByteAt,
  });

  assertMeasuredTrackMatchesIndependent(result.tracks.caller, expectedCaller);
  assertMeasuredTrackMatchesIndependent(result.tracks.callee, expectedCallee);

  assert.equal(result.tracks.caller.analysis.lostPacketCount, 0);
  assert.equal(result.tracks.caller.analysis.jitterMs, 0);
  assert.equal(result.tracks.caller.analysis.reorderedPacketCount, 0);
  assert.equal(result.tracks.caller.description.durationMs, 400);
  assert.equal(result.tracks.caller.description.clippedSampleCount, 0);

  assert.equal(result.tracks.callee.analysis.lostPacketCount, 0);
  assert.equal(result.tracks.callee.analysis.jitterMs, 0);
  assert.equal(result.tracks.callee.analysis.reorderedPacketCount, 0);
  assert.equal(result.tracks.callee.description.durationMs, 400);
  assert.equal(result.tracks.callee.description.clippedSampleCount, 0);
  assert.notEqual(
    result.tracks.caller.description.sha256,
    result.tracks.callee.description.sha256,
  );
});

test("same fixed-seed schedule drives rtp_loss, rtp_jitter, and rtp_reorder on caller while callee stays unchanged", () => {
  const { caller: cleanCaller, callee: cleanCallee } =
    buildCleanBidirectionalTracks();
  const baseline = analyzeBidirectionalCall(
    mergeBidirectional(cleanCaller, cleanCallee),
  );

  const { triggers, byKind } = scheduleRtpFaults(
    cleanCaller,
    "caller",
    SEED_PRIMARY,
  );
  assert.equal(triggers.length, 3);

  for (const kind of ["rtp_loss", "rtp_jitter", "rtp_reorder"]) {
    const trigger = byKind.get(kind);
    assert.ok(trigger, `missing trigger for ${kind}`);
    assert.equal(
      trigger.occurrence,
      expectedOccurrenceFromSeed(SEED_PRIMARY, kind, PLAN_DEFAULTS.mediaWindow),
    );
  }

  // 1) rtp_loss: drop interior packets at scheduled frame index
  {
    const trigger = byKind.get("rtp_loss");
    const dropStart = resolveScheduledFrameIndex(trigger, "caller");
    const impairedCaller = applyScheduledLoss(cleanCaller, dropStart, 2);
    const mergedLoss = mergeBidirectional(impairedCaller, cleanCallee);
    const result = analyzeBidirectionalCall(mergedLoss);
    const expectedCaller = computeIndependentExpectedStats(impairedCaller, {
      ssrc: CALLER_SSRC,
      cleanByteAtFrame: callerByteAt,
    });

    assertMeasuredTrackMatchesIndependent(result.tracks.caller, expectedCaller);
    assert.equal(result.tracks.caller.analysis.lostPacketCount, 2);
    assert.equal(
      result.tracks.caller.analysis.receivedPacketCount,
      PACKET_COUNT - 2,
    );
    assert.equal(
      result.tracks.caller.analysis.expectedPacketCount,
      PACKET_COUNT,
    );
    assert.equal(result.tracks.caller.analysis.reorderedPacketCount, 0);
    assert.equal(result.tracks.caller.analysis.duplicatePacketCount, 0);
    assert.equal(result.tracks.caller.analysis.jitterMs, 0);
    assert.equal(result.tracks.caller.reconstruction.filledFrameCount, 2);
    assert.equal(result.tracks.caller.description.silentFrameCount, 2);
    assert.notEqual(
      result.tracks.caller.description.sha256,
      baseline.tracks.caller.description.sha256,
    );

    // Verify silence fill occupies exactly the dropped frames in reconstructed PCM
    const pcmRecon = reconstructTrackPcm(impairedCaller);
    for (let offset = 0; offset < 2; offset += 1) {
      const frame = pcmRecon.ulawBytes.subarray(
        (dropStart + offset) * SAMPLES_PER_PACKET,
        (dropStart + offset + 1) * SAMPLES_PER_PACKET,
      );
      assert.ok(frame.every((b) => b === PCMU_SILENCE_BYTE));
    }
    assert.equal(
      pcmRecon.ulawBytes[(dropStart - 1) * SAMPLES_PER_PACKET],
      callerByteAt(dropStart - 1),
    );
    assert.equal(
      pcmRecon.ulawBytes[(dropStart + 2) * SAMPLES_PER_PACKET],
      callerByteAt(dropStart + 2),
    );

    assertTrackUnchanged(result.tracks.callee, baseline.tracks.callee);
    const assessment = assessRecovery(
      trigger,
      buildObservedFromBidirectionalCapture(trigger, mergedLoss, result),
      NOW_MS,
    );
    assert.equal(assessment.ok, true);
  }

  // 2) rtp_jitter: perturb arrival timestamps at scheduled frame index
  {
    const trigger = byKind.get("rtp_jitter");
    const jitterStart = resolveScheduledFrameIndex(trigger, "caller");
    const impairedCaller = applyScheduledJitter(
      cleanCaller,
      jitterStart,
      [12, -6, 8],
    );
    const mergedJitter = mergeBidirectional(impairedCaller, cleanCallee);
    const result = analyzeBidirectionalCall(mergedJitter);
    const expectedCaller = computeIndependentExpectedStats(impairedCaller, {
      ssrc: CALLER_SSRC,
      cleanByteAtFrame: callerByteAt,
    });

    assertMeasuredTrackMatchesIndependent(result.tracks.caller, expectedCaller);
    assert.ok(result.tracks.caller.analysis.jitterMs > 0);
    assert.equal(result.tracks.caller.analysis.lostPacketCount, 0);
    assert.equal(result.tracks.caller.analysis.reorderedPacketCount, 0);
    assert.equal(result.tracks.caller.analysis.duplicatePacketCount, 0);
    assert.equal(
      result.tracks.caller.description.sha256,
      baseline.tracks.caller.description.sha256,
    );

    assertTrackUnchanged(result.tracks.callee, baseline.tracks.callee);
    const assessment = assessRecovery(
      trigger,
      buildObservedFromBidirectionalCapture(trigger, mergedJitter, result),
      NOW_MS,
    );
    assert.equal(assessment.ok, true);
  }

  // 3) rtp_reorder: deliver scheduled frame late after its successor
  {
    const trigger = byKind.get("rtp_reorder");
    const reorderStart = resolveScheduledFrameIndex(trigger, "caller");
    const impairedCaller = applyScheduledReorder(cleanCaller, reorderStart, 10);
    const mergedReorder = mergeBidirectional(impairedCaller, cleanCallee);
    const result = analyzeBidirectionalCall(mergedReorder);
    const expectedCaller = computeIndependentExpectedStats(impairedCaller, {
      ssrc: CALLER_SSRC,
      cleanByteAtFrame: callerByteAt,
    });

    assertMeasuredTrackMatchesIndependent(result.tracks.caller, expectedCaller);
    assert.equal(result.tracks.caller.analysis.reorderedPacketCount, 1);
    assert.equal(result.tracks.caller.analysis.lostPacketCount, 0);
    assert.equal(result.tracks.caller.analysis.duplicatePacketCount, 0);
    assert.ok(result.tracks.caller.analysis.jitterMs > 0);
    // Distinct per-frame payloads reconstructed in true sequence order keep exact baseline WAV hash
    assert.equal(
      result.tracks.caller.description.sha256,
      baseline.tracks.caller.description.sha256,
    );

    assertTrackUnchanged(result.tracks.callee, baseline.tracks.callee);
    const assessment = assessRecovery(
      trigger,
      buildObservedFromBidirectionalCapture(trigger, mergedReorder, result),
      NOW_MS,
    );
    assert.equal(assessment.ok, true);
  }
});

test("bidirectional symmetry: impairments scheduled on callee leave caller unchanged", () => {
  const { caller: cleanCaller, callee: cleanCallee } =
    buildCleanBidirectionalTracks();
  const baseline = analyzeBidirectionalCall(
    mergeBidirectional(cleanCaller, cleanCallee),
  );
  const { byKind } = scheduleRtpFaults(cleanCallee, "callee", SEED_PRIMARY);

  const cases = [
    {
      kind: "rtp_loss",
      mutate: (pos) => applyScheduledLoss(cleanCallee, pos, 2),
      verify: (track) => assert.equal(track.analysis.lostPacketCount, 2),
    },
    {
      kind: "rtp_jitter",
      mutate: (pos) => applyScheduledJitter(cleanCallee, pos, [12, -6, 8]),
      verify: (track) => assert.ok(track.analysis.jitterMs > 0),
    },
    {
      kind: "rtp_reorder",
      mutate: (pos) => applyScheduledReorder(cleanCallee, pos, 10),
      verify: (track) => assert.equal(track.analysis.reorderedPacketCount, 1),
    },
  ];

  for (const { kind, mutate, verify } of cases) {
    const trigger = byKind.get(kind);
    const pos = resolveScheduledFrameIndex(trigger, "callee");
    const impairedCallee = mutate(pos);
    const mergedImpaired = mergeBidirectional(cleanCaller, impairedCallee);
    const result = analyzeBidirectionalCall(mergedImpaired);
    const expectedCallee = computeIndependentExpectedStats(impairedCallee, {
      ssrc: CALLEE_SSRC,
      cleanByteAtFrame: calleeByteAt,
    });

    assertMeasuredTrackMatchesIndependent(result.tracks.callee, expectedCallee);
    verify(result.tracks.callee);
    assertTrackUnchanged(result.tracks.caller, baseline.tracks.caller);

    const assessment = assessRecovery(
      trigger,
      buildObservedFromBidirectionalCapture(trigger, mergedImpaired, result),
      NOW_MS,
    );
    assert.equal(assessment.ok, true);
  }
});

test("negative: triggered schedule with unimpaired packets must fail fault assessment", () => {
  const { caller: cleanCaller, callee: cleanCallee } =
    buildCleanBidirectionalTracks();
  const { byKind } = scheduleRtpFaults(cleanCaller, "caller", SEED_PRIMARY);
  const mergedClean = mergeBidirectional(cleanCaller, cleanCallee);
  const cleanMeasured = analyzeBidirectionalCall(mergedClean);

  assert.equal(cleanMeasured.tracks.caller.analysis.lostPacketCount, 0);
  assert.equal(cleanMeasured.tracks.caller.analysis.jitterMs, 0);
  assert.equal(cleanMeasured.tracks.caller.analysis.reorderedPacketCount, 0);

  const forgedCountersByKind = {
    rtp_loss: { lostPacketCount: 2 },
    rtp_jitter: { jitterMs: 5 },
    rtp_reorder: { reorderedPacketCount: 1 },
  };

  for (const kind of ["rtp_loss", "rtp_jitter", "rtp_reorder"]) {
    const trigger = byKind.get(kind);
    assert.equal(trigger.status, "triggered");
    const cleanAssessment = assessRecovery(
      trigger,
      buildObservedFromBidirectionalCapture(
        trigger,
        mergedClean,
        cleanMeasured,
      ),
      NOW_MS,
    );
    assert.equal(cleanAssessment.ok, false);
    assert.equal(cleanAssessment.firstFailedStage, "fault");
    assert.equal(cleanAssessment.failureCategory, "RTP_INGRESS");
    assert.equal(cleanAssessment.reason, "invalid_fault");

    const forgedCleanAssessment = assessRecovery(
      trigger,
      buildObservedFromBidirectionalCapture(
        trigger,
        mergedClean,
        cleanMeasured,
        {
          faultOverrides: forgedCountersByKind[kind],
          recoveryOverrides: { receivedFrameCount: 2 },
        },
      ),
      NOW_MS,
    );
    assert.equal(forgedCleanAssessment.ok, false);
    assert.equal(forgedCleanAssessment.firstFailedStage, "fault");
    assert.equal(forgedCleanAssessment.failureCategory, "RTP_INGRESS");
    assert.equal(forgedCleanAssessment.reason, "invalid_fault");

    const scheduleOnlyAssessment = assessRecovery(
      trigger,
      buildObservedFromBidirectionalCapture(
        trigger,
        mergedClean,
        cleanMeasured,
        {
          omitMediaCapture: true,
          faultOverrides: forgedCountersByKind[kind],
          recoveryOverrides: { receivedFrameCount: 2 },
        },
      ),
      NOW_MS,
    );
    assert.equal(scheduleOnlyAssessment.ok, false);
    assert.equal(scheduleOnlyAssessment.firstFailedStage, "fault");
    assert.equal(scheduleOnlyAssessment.failureCategory, "RTP_INGRESS");
    assert.equal(scheduleOnlyAssessment.reason, "invalid_fault");
  }
});

test("negative: impairing the wrong direction or dropping boundary packets cannot pass caller fault assessment", () => {
  const { caller: cleanCaller, callee: cleanCallee } =
    buildCleanBidirectionalTracks();
  const { byKind } = scheduleRtpFaults(cleanCaller, "caller", SEED_PRIMARY);

  // Wrong direction: impair callee while evaluating caller's scheduled trigger on caller track
  const wrongDirectionCases = [
    ["rtp_loss", (pos) => applyScheduledLoss(cleanCallee, pos, 2)],
    [
      "rtp_jitter",
      (pos) => applyScheduledJitter(cleanCallee, pos, [12, -6, 8]),
    ],
    ["rtp_reorder", (pos) => applyScheduledReorder(cleanCallee, pos, 10)],
  ];
  for (const [kind, mutateCallee] of wrongDirectionCases) {
    const trigger = byKind.get(kind);
    const pos = resolveScheduledFrameIndex(trigger, "caller");
    const mergedWrongDir = mergeBidirectional(cleanCaller, mutateCallee(pos));
    const result = analyzeBidirectionalCall(mergedWrongDir);
    assert.equal(result.tracks.caller.analysis.lostPacketCount, 0);
    assert.equal(result.tracks.caller.analysis.jitterMs, 0);
    assert.equal(result.tracks.caller.analysis.reorderedPacketCount, 0);

    const calleeCopiedCounters =
      kind === "rtp_loss"
        ? { lostPacketCount: result.tracks.callee.analysis.lostPacketCount }
        : kind === "rtp_jitter"
          ? { jitterMs: result.tracks.callee.analysis.jitterMs }
          : {
              reorderedPacketCount:
                result.tracks.callee.analysis.reorderedPacketCount,
            };

    const assessment = assessRecovery(
      trigger,
      buildObservedFromBidirectionalCapture(trigger, mergedWrongDir, result),
      NOW_MS,
    );
    assert.equal(assessment.ok, false);
    assert.equal(assessment.firstFailedStage, "fault");
    assert.equal(assessment.failureCategory, "RTP_INGRESS");
    assert.equal(assessment.reason, "invalid_fault");

    const copiedAssessment = assessRecovery(
      trigger,
      buildObservedFromBidirectionalCapture(trigger, mergedWrongDir, result, {
        faultOverrides: calleeCopiedCounters,
      }),
      NOW_MS,
    );
    assert.equal(copiedAssessment.ok, false);
    assert.equal(copiedAssessment.firstFailedStage, "fault");
    assert.equal(copiedAssessment.failureCategory, "RTP_INGRESS");
    assert.equal(copiedAssessment.reason, "invalid_fault");
  }

  // Head/tail boundary drops shrink the min..max sequence window instead of creating an interior loss gap
  const lossTrigger = byKind.get("rtp_loss");
  for (const boundaryDrop of [cleanCaller.slice(1), cleanCaller.slice(0, -1)]) {
    const mergedBoundary = mergeBidirectional(boundaryDrop, cleanCallee);
    const result = analyzeBidirectionalCall(mergedBoundary);
    assert.equal(
      result.tracks.caller.analysis.expectedPacketCount,
      PACKET_COUNT - 1,
    );
    assert.equal(result.tracks.caller.analysis.lostPacketCount, 0);
    const assessment = assessRecovery(
      lossTrigger,
      buildObservedFromBidirectionalCapture(
        lossTrigger,
        mergedBoundary,
        result,
      ),
      NOW_MS,
    );
    assert.equal(assessment.ok, false);
    assert.equal(assessment.firstFailedStage, "fault");
    assert.equal(assessment.reason, "invalid_fault");
  }
});

test("rerun consistency and seed sensitivity: identical seed yields identical schedule and outputs; different seed shifts fault positions", () => {
  const runOnce = (
    seed,
    { reverseFaults = false, duplicateEvents = false } = {},
  ) => {
    const { caller: cleanCaller, callee: cleanCallee } =
      buildCleanBidirectionalTracks();
    const events = buildRtpFrameEvents(cleanCaller, "caller");
    const inputEvents = duplicateEvents
      ? [...events, structuredClone(events[0])]
      : events;
    const faults = reverseFaults
      ? ["rtp_reorder", "rtp_jitter", "rtp_loss"]
      : PLAN_DEFAULTS.faults;
    const triggers = scheduleFaults(
      { ...PLAN_DEFAULTS, direction: "caller", seed, faults },
      inputEvents,
      NOW_MS,
    );
    const byKind = new Map(triggers.map((t) => [t.kind, t]));

    const lossPos = resolveScheduledFrameIndex(
      byKind.get("rtp_loss"),
      "caller",
    );
    const jitterPos = resolveScheduledFrameIndex(
      byKind.get("rtp_jitter"),
      "caller",
    );
    const reorderPos = resolveScheduledFrameIndex(
      byKind.get("rtp_reorder"),
      "caller",
    );

    const lossImpaired = applyScheduledLoss(cleanCaller, lossPos, 2);
    const jitterImpaired = applyScheduledJitter(
      cleanCaller,
      jitterPos,
      [12, -6, 8],
    );
    const reorderImpaired = applyScheduledReorder(cleanCaller, reorderPos, 10);

    const lossMerged = mergeBidirectional(lossImpaired, cleanCallee);
    const jitterMerged = mergeBidirectional(jitterImpaired, cleanCallee);
    const reorderMerged = mergeBidirectional(reorderImpaired, cleanCallee);

    const lossResult = analyzeBidirectionalCall(lossMerged);
    const jitterResult = analyzeBidirectionalCall(jitterMerged);
    const reorderResult = analyzeBidirectionalCall(reorderMerged);

    for (const [kind, merged, res, impaired] of [
      ["rtp_loss", lossMerged, lossResult, lossImpaired],
      ["rtp_jitter", jitterMerged, jitterResult, jitterImpaired],
      ["rtp_reorder", reorderMerged, reorderResult, reorderImpaired],
    ]) {
      const expected = computeIndependentExpectedStats(impaired, {
        ssrc: CALLER_SSRC,
        cleanByteAtFrame: callerByteAt,
      });
      assertMeasuredTrackMatchesIndependent(res.tracks.caller, expected);
      const trigger = byKind.get(kind);
      assert.equal(
        assessRecovery(
          trigger,
          buildObservedFromBidirectionalCapture(trigger, merged, res),
          NOW_MS,
        ).ok,
        true,
      );
    }

    return {
      triggers,
      lossResult,
      jitterResult,
      reorderResult,
    };
  };

  const first = runOnce(SEED_PRIMARY);
  const second = runOnce(SEED_PRIMARY, {
    reverseFaults: true,
    duplicateEvents: true,
  });
  const third = runOnce(SEED_PRIMARY);

  assert.deepEqual(second.triggers, first.triggers);
  assert.deepEqual(third.triggers, first.triggers);
  for (const key of ["lossResult", "jitterResult", "reorderResult"]) {
    assert.deepEqual(
      second[key].tracks.caller.analysis,
      first[key].tracks.caller.analysis,
    );
    assert.deepEqual(
      third[key].tracks.caller.analysis,
      first[key].tracks.caller.analysis,
    );
    assert.deepEqual(
      second[key].tracks.caller.reconstruction,
      first[key].tracks.caller.reconstruction,
    );
    assert.deepEqual(
      second[key].tracks.caller.description,
      first[key].tracks.caller.description,
    );
    assert.equal(
      Buffer.compare(
        second[key].tracks.caller.wavBytes,
        first[key].tracks.caller.wavBytes,
      ),
      0,
    );
  }

  // Secondary seed produces distinct scheduled frame positions and distinct loss WAV content
  assert.ok(FAULT_KINDS.includes("rtp_loss"));
  const shifted = runOnce(SEED_SECONDARY);
  assert.notDeepEqual(
    shifted.triggers.map((t) => [t.kind, t.triggerId, t.triggeredAtMs]),
    first.triggers.map((t) => [t.kind, t.triggerId, t.triggeredAtMs]),
  );
  assert.notEqual(
    shifted.lossResult.tracks.caller.description.sha256,
    first.lossResult.tracks.caller.description.sha256,
  );
});
