import { isDeepStrictEqual } from "node:util";
import { isUint8Array } from "node:util/types";
import { digestBytes } from "../evidence/format.mjs";
import {
  analyzeBidirectionalCall,
  analyzeTrackPackets,
  buildTrackWav,
  describeTrackWav,
  reconstructTrackPcm,
  unwrapSequenceNumbers,
} from "../rtp/track-analysis.mjs";

export const RTP_FAULT_KINDS = Object.freeze([
  "rtp_loss",
  "rtp_jitter",
  "rtp_reorder",
]);
export const RTP_DIRECTIONS = Object.freeze(["caller", "callee"]);
export const RTP_SOURCE_BY_DIRECTION = Object.freeze({
  caller: "ua_to_pbx_rtp",
  callee: "pbx_to_ua_rtp",
});

const JITTER_TOLERANCE_MS = 1e-9;

const digest = (value) =>
  typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const nat = (value) => Number.isSafeInteger(value) && value >= 0;
const plainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function isRtpFault(kind) {
  return RTP_FAULT_KINDS.includes(kind);
}

export function isRtpDirection(value) {
  return RTP_DIRECTIONS.includes(value);
}

export function isRtpSourceForDirection(direction, source) {
  return (
    isRtpDirection(direction) && RTP_SOURCE_BY_DIRECTION[direction] === source
  );
}

function sameBytes(actual, expected) {
  if (!isUint8Array(actual) || !isUint8Array(expected)) return false;
  const a = Buffer.from(actual.buffer, actual.byteOffset, actual.byteLength);
  const b = Buffer.from(
    expected.buffer,
    expected.byteOffset,
    expected.byteLength,
  );
  return Buffer.compare(a, b) === 0;
}

function freezeDeep(value) {
  if (value === null || typeof value !== "object") return value;
  for (const key of Object.keys(value)) {
    freezeDeep(value[key]);
  }
  return Object.freeze(value);
}

function summarizeTrack({ analysis, reconstruction, description }) {
  return {
    analysis: { ...analysis },
    reconstruction: { ...reconstruction },
    description: { ...description },
  };
}

function verifyOptionalAnalysis(supplied, bidirectional) {
  if (
    !plainObject(supplied) ||
    !isDeepStrictEqual(supplied.profile, bidirectional.profile) ||
    !isDeepStrictEqual(supplied.roles, bidirectional.roles) ||
    !plainObject(supplied.tracks)
  )
    return false;
  for (const role of RTP_DIRECTIONS) {
    const actual = supplied.tracks[role];
    const expected = bidirectional.tracks[role];
    if (
      !plainObject(actual) ||
      !isDeepStrictEqual(actual.analysis, expected.analysis) ||
      !isDeepStrictEqual(actual.reconstruction, expected.reconstruction) ||
      !isDeepStrictEqual(actual.description, expected.description) ||
      !sameBytes(actual.wavBytes, expected.wavBytes)
    )
      return false;
  }
  return true;
}

function verifyOptionalTrackEvidence(
  trackEvidence,
  capture,
  bidirectional,
  byDirection,
) {
  if (!plainObject(trackEvidence)) return false;
  if (trackEvidence.callIdHash !== capture.callIdHash) return false;
  const profile = bidirectional.profile;
  const mappings = [
    ["caller", "caller", "callerCaptureStartedMs"],
    ["callee", "assistant", "assistantCaptureStartedMs"],
  ];
  for (const [direction, role, startedKey] of mappings) {
    const track = trackEvidence[role];
    const measured = bidirectional.tracks[direction];
    const dirPackets = byDirection[direction];
    const firstArrival = dirPackets[0];
    if (!plainObject(track) || !firstArrival) return false;
    const timestampAt = (sequence) =>
      (firstArrival.timestamp +
        (sequence - firstArrival.sequenceNumber) * profile.samplesPerPacket) >>>
      0;
    const wavSha256 = digestBytes(measured.wavBytes);
    if (
      track.channelIdHash !== capture.channelIdHash ||
      track.source !== RTP_SOURCE_BY_DIRECTION[direction] ||
      track.payloadType !== profile.payloadType ||
      track.packets !== measured.analysis.receivedPacketCount ||
      track.payloadBytes !==
        measured.analysis.receivedPacketCount * profile.samplesPerPacket ||
      track.lostPackets !== measured.analysis.lostPacketCount ||
      track.jitterUs !== Math.round(measured.analysis.jitterMs * 1000) ||
      track.firstSequence !== (measured.analysis.minSequence & 0xffff) ||
      track.lastSequence !== (measured.analysis.maxSequence & 0xffff) ||
      track.firstTimestamp !== timestampAt(measured.analysis.minSequence) ||
      track.lastTimestamp !== timestampAt(measured.analysis.maxSequence) ||
      track.durationMs !== measured.description.durationMs ||
      track.clippedSamples !== measured.description.clippedSampleCount ||
      track.wav?.sha256 !== wavSha256
    )
      return false;
    if (
      Object.hasOwn(trackEvidence, startedKey) &&
      (!nat(trackEvidence[startedKey]) ||
        trackEvidence[startedKey] > firstArrival.arrivalMs)
    )
      return false;
  }
  return true;
}

/**
 * Verifies a bidirectional PCMU RTP capture against the expected call scope
 * and the official track analyzer. Returns no raw packets or audio on failure;
 * callers using the result as public diagnostics must strip `byDirection` and
 * `bidirectional.tracks.*.wavBytes`.
 */
export function verifyBidirectionalRtpCapture(capture, scope, nowMs) {
  const fail = (reason) => ({ ok: false, reason });
  if (
    !plainObject(capture) ||
    !plainObject(scope) ||
    !nat(nowMs) ||
    !digest(scope.callIdHash) ||
    !digest(scope.sessionIdHash) ||
    !nat(scope.generation)
  )
    return fail("missing_capture");

  if (!digest(capture.callIdHash) || capture.callIdHash !== scope.callIdHash)
    return fail("capture_call_mismatch");
  if (
    !digest(capture.sessionIdHash) ||
    capture.sessionIdHash !== scope.sessionIdHash
  )
    return fail("capture_session_mismatch");
  if (!nat(capture.generation) || capture.generation !== scope.generation)
    return fail("capture_generation_mismatch");
  if (!digest(capture.channelIdHash)) return fail("invalid_capture_channel");

  if (capture.captureStartedMs !== undefined && !nat(capture.captureStartedMs))
    return fail("capture_bounds_mismatch");
  if (
    capture.captureEndedMs !== undefined &&
    (!nat(capture.captureEndedMs) || capture.captureEndedMs > nowMs)
  )
    return fail("capture_bounds_mismatch");

  if (!Array.isArray(capture.packets) || capture.packets.length === 0)
    return fail("missing_capture");

  const byDirection = { caller: [], callee: [] };
  for (const packet of capture.packets) {
    if (!plainObject(packet)) return fail("invalid_capture_sample");
    if (packet.callIdHash !== capture.callIdHash)
      return fail("packet_call_mismatch");
    if (packet.channelIdHash !== capture.channelIdHash)
      return fail("packet_channel_mismatch");
    if (
      Object.hasOwn(packet, "sessionIdHash") &&
      packet.sessionIdHash !== capture.sessionIdHash
    )
      return fail("packet_session_mismatch");
    if (
      Object.hasOwn(packet, "generation") &&
      packet.generation !== capture.generation
    )
      return fail("packet_generation_mismatch");
    if (
      !isRtpDirection(packet.direction) ||
      !isRtpSourceForDirection(packet.direction, packet.source)
    )
      return fail("packet_source_mismatch");
    if (
      !Number.isFinite(packet.arrivalMs) ||
      packet.arrivalMs < 0 ||
      packet.arrivalMs > nowMs
    )
      return fail("packet_time_out_of_bounds");
    if (!isUint8Array(packet.payload)) return fail("invalid_payload_bytes");
    byDirection[packet.direction].push(packet);
  }

  const firstArrivalMs = capture.packets[0].arrivalMs;
  const lastArrivalMs = capture.packets[capture.packets.length - 1].arrivalMs;
  if (
    capture.captureStartedMs !== undefined &&
    capture.captureStartedMs > firstArrivalMs
  )
    return fail("capture_bounds_mismatch");
  if (
    capture.captureEndedMs !== undefined &&
    capture.captureEndedMs < lastArrivalMs
  )
    return fail("capture_bounds_mismatch");
  if (
    capture.captureStartedMs !== undefined &&
    capture.captureEndedMs !== undefined &&
    capture.captureStartedMs > capture.captureEndedMs
  )
    return fail("capture_bounds_mismatch");

  let bidirectional;
  try {
    bidirectional = analyzeBidirectionalCall(capture.packets);
  } catch (error) {
    return fail(error?.message || "invalid_capture");
  }

  if (
    bidirectional.tracks.caller.description.sha256 ===
    bidirectional.tracks.callee.description.sha256
  )
    return fail("copied_track_audio");

  if (
    capture.analysis !== undefined &&
    !verifyOptionalAnalysis(capture.analysis, bidirectional)
  )
    return fail("analysis_capture_mismatch");

  if (
    capture.trackEvidence !== undefined &&
    !verifyOptionalTrackEvidence(
      capture.trackEvidence,
      capture,
      bidirectional,
      byDirection,
    )
  )
    return fail("track_evidence_mismatch");

  return {
    ok: true,
    bidirectional,
    byDirection,
    correlation: Object.freeze({
      callIdHash: capture.callIdHash,
      sessionIdHash: capture.sessionIdHash,
      generation: capture.generation,
      channelIdHash: capture.channelIdHash,
    }),
  };
}

/**
 * Pure verifier binding an RTP fault trigger, fault observation, and optional
 * recovery observation to measured bidirectional RTP track analysis across
 * pre-trigger, active-fault, and post-fault recovery windows.
 */
export function assessRtpFaultMedia({
  trigger,
  fault,
  recovery,
  capture,
  nowMs,
} = {}) {
  const fail = (stage, reason, faultVerified = false, measured = null) =>
    freezeDeep({
      ok: false,
      faultVerified,
      recoveryVerified: false,
      stage,
      reason,
      measured,
    });

  if (
    !isRtpFault(trigger?.kind) ||
    !isRtpDirection(trigger?.direction) ||
    !nat(trigger?.triggeredAtMs) ||
    !nat(trigger?.recoveryDeadlineMs) ||
    !nat(nowMs) ||
    !plainObject(fault) ||
    !nat(fault.atMs) ||
    fault.atMs < trigger.triggeredAtMs ||
    fault.atMs >= trigger.recoveryDeadlineMs ||
    fault.atMs > nowMs
  )
    return fail("fault", "invalid_fault");

  if (fault.direction !== trigger.direction)
    return fail("fault", "direction_mismatch");

  const verified = verifyBidirectionalRtpCapture(capture, trigger, nowMs);
  if (!verified.ok) return fail("fault", verified.reason);

  const dirPackets = verified.byDirection[trigger.direction];
  const profile = verified.bidirectional.profile;
  const fullTrack = verified.bidirectional.tracks[trigger.direction];
  const unwrappedSeqs = unwrapSequenceNumbers(dirPackets);
  const allReceivedSeqs = new Set(unwrappedSeqs);

  const maxWindowEndMs = Math.min(nowMs, trigger.recoveryDeadlineMs - 1);
  const hasValidRecoveryTime =
    plainObject(recovery) &&
    nat(recovery.atMs) &&
    recovery.atMs > fault.atMs &&
    recovery.atMs <= maxWindowEndMs;
  const faultWindowEndMs = hasValidRecoveryTime
    ? recovery.atMs
    : maxWindowEndMs;

  const prePackets = [];
  const preSeqs = [];
  const activePackets = [];
  const activeSeqs = [];
  for (let index = 0; index < dirPackets.length; index += 1) {
    const packet = dirPackets[index];
    const seq = unwrappedSeqs[index];
    if (packet.arrivalMs < trigger.triggeredAtMs) {
      prePackets.push(packet);
      preSeqs.push(seq);
    } else if (
      packet.arrivalMs >= trigger.triggeredAtMs &&
      packet.arrivalMs <= faultWindowEndMs
    ) {
      activePackets.push(packet);
      activeSeqs.push(seq);
    }
  }

  if (prePackets.length < 1) return fail("fault", "missing_pre_trigger_window");
  if (activePackets.length < 1) return fail("fault", "missing_active_window");

  const preAnalysis = analyzeTrackPackets(prePackets, { profile });
  const activeAnalysis = analyzeTrackPackets(activePackets, { profile });
  const maxPreSeq = Math.max(...preSeqs);
  const maxActiveSeq = Math.max(...activeSeqs);
  let activeLostPacketCount = 0;
  for (let seq = maxPreSeq + 1; seq <= maxActiveSeq; seq += 1) {
    if (!allReceivedSeqs.has(seq)) activeLostPacketCount += 1;
  }
  const activeJitterMs = activeAnalysis.jitterMs;
  const activeReorderedPacketCount = activeAnalysis.reorderedPacketCount;

  if (trigger.kind === "rtp_loss") {
    if (!(fullTrack.analysis.lostPacketCount > 0 && activeLostPacketCount > 0))
      return fail("fault", "unverified_rtp_fault");
    if (
      Object.hasOwn(fault, "lostPacketCount") &&
      fault.lostPacketCount !== activeLostPacketCount
    )
      return fail("fault", "self_reported_metric_mismatch");
  } else if (trigger.kind === "rtp_jitter") {
    if (!(fullTrack.analysis.jitterMs > 0 && activeJitterMs > 0))
      return fail("fault", "unverified_rtp_fault");
    if (
      Object.hasOwn(fault, "jitterMs") &&
      (!Number.isFinite(fault.jitterMs) ||
        Math.abs(fault.jitterMs - activeJitterMs) > JITTER_TOLERANCE_MS)
    )
      return fail("fault", "self_reported_metric_mismatch");
  } else if (trigger.kind === "rtp_reorder") {
    if (
      !(
        fullTrack.analysis.reorderedPacketCount > 0 &&
        activeReorderedPacketCount > 0
      )
    )
      return fail("fault", "unverified_rtp_fault");
    if (
      Object.hasOwn(fault, "reorderedPacketCount") &&
      fault.reorderedPacketCount !== activeReorderedPacketCount
    )
      return fail("fault", "self_reported_metric_mismatch");
  }

  const measured = {
    direction: trigger.direction,
    correlation: { ...verified.correlation },
    windowBounds: {
      triggeredAtMs: trigger.triggeredAtMs,
      faultAtMs: fault.atMs,
      faultWindowEndMs,
      recoveryAtMs: hasValidRecoveryTime ? recovery.atMs : null,
    },
    fullTrack: {
      caller: summarizeTrack(verified.bidirectional.tracks.caller),
      callee: summarizeTrack(verified.bidirectional.tracks.callee),
    },
    preTriggerWindow: {
      packetCount: prePackets.length,
      lostPacketCount: preAnalysis.lostPacketCount,
      jitterMs: preAnalysis.jitterMs,
      reorderedPacketCount: preAnalysis.reorderedPacketCount,
    },
    activeWindow: {
      packetCount: activePackets.length,
      lostPacketCount: activeLostPacketCount,
      jitterMs: activeJitterMs,
      reorderedPacketCount: activeReorderedPacketCount,
    },
  };

  if (!hasValidRecoveryTime)
    return fail("recovery", "missing_recovery", true, measured);

  if (recovery.direction !== trigger.direction)
    return fail("recovery", "direction_mismatch", true, measured);
  if (recovery.echoAssessment !== "checked_non_echo")
    return fail("recovery", "missing_recovery_proof", true, measured);

  const recoveryPackets = dirPackets.filter(
    (packet) =>
      packet.arrivalMs > fault.atMs && packet.arrivalMs <= recovery.atMs,
  );
  if (recoveryPackets.length === 0)
    return fail("recovery", "missing_recovery_audio", true, measured);

  const recoveryRecon = reconstructTrackPcm(recoveryPackets, { profile });
  const recoveryDescription = describeTrackWav(
    buildTrackWav(recoveryRecon, { profile }),
    { profile },
  );
  if (!(recoveryRecon.receivedFrameCount > 0))
    return fail("recovery", "missing_recovery_audio", true, measured);
  if (
    !(
      recoveryDescription.silentFrameCount < recoveryDescription.totalFrameCount
    )
  )
    return fail("recovery", "silent_recovery_audio", true, measured);
  if (
    Object.hasOwn(recovery, "receivedFrameCount") &&
    recovery.receivedFrameCount !== recoveryRecon.receivedFrameCount
  )
    return fail("recovery", "self_reported_metric_mismatch", true, measured);

  measured.recoveryWindow = {
    receivedFrameCount: recoveryRecon.receivedFrameCount,
    filledFrameCount: recoveryRecon.filledFrameCount,
    totalFrameCount: recoveryRecon.totalFrameCount,
    silentFrameCount: recoveryDescription.silentFrameCount,
    durationMs: recoveryDescription.durationMs,
  };

  return freezeDeep({
    ok: true,
    faultVerified: true,
    recoveryVerified: true,
    stage: null,
    reason: null,
    measured,
  });
}
