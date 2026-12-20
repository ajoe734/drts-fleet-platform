import { isDeepStrictEqual } from "node:util";
import { isUint8Array } from "node:util/types";
import {
  digestBytes,
  manifestBytes,
  observedShape,
} from "../evidence/format.mjs";
import { createCorrelationHasher } from "../evidence/validate.mjs";
import { decodeWavPcm16 } from "../sip-to-llm-sim/audio-synth.mjs";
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
const MIN_EFFECTIVE_JITTER_MS = JITTER_TOLERANCE_MS;
const SEQUENCE_MODULO = 0x10000;

export const isRtpDigest = (value) =>
  typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const digest = isRtpDigest;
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
  provenance,
  capture,
  bidirectional,
  byDirection,
) {
  if (!plainObject(trackEvidence) || !plainObject(provenance)) return false;
  if (!isUint8Array(provenance.runKey)) return false;
  if (Reflect.get(Uint8Array.prototype, "byteLength", provenance.runKey) < 32)
    return false;
  if (
    !digest(provenance.runNamespaceHash) ||
    !digest(provenance.externalMediaIdHash) ||
    !digest(provenance.rtpTraceSha256) ||
    provenance.externalMediaIdHash === capture.channelIdHash
  )
    return false;

  try {
    observedShape({ media: trackEvidence }, "observed");
  } catch {
    return false;
  }

  if (trackEvidence.callIdHash !== capture.callIdHash) return false;
  if (trackEvidence.caller.ssrcHash === trackEvidence.assistant.ssrcHash)
    return false;

  const keyBuf = Buffer.from(
    provenance.runKey.buffer,
    provenance.runKey.byteOffset,
    provenance.runKey.byteLength,
  );
  let id;
  try {
    id = createCorrelationHasher(keyBuf);
  } catch {
    return false;
  }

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
    if (
      !nat(trackEvidence[startedKey]) ||
      trackEvidence[startedKey] > firstArrival.arrivalMs
    )
      return false;

    const timestampAt = (sequence) =>
      (firstArrival.timestamp +
        (sequence - firstArrival.sequenceNumber) * profile.samplesPerPacket) >>>
      0;
    const wavSha256 = digestBytes(measured.wavBytes);
    const expectedSsrcHash = id("ssrc", String(measured.analysis.ssrc));
    const expectedPackets = measured.analysis.receivedPacketCount;
    const expectedPayloadBytes = expectedPackets * profile.samplesPerPacket;
    const expectedLostPackets = measured.analysis.lostPacketCount;
    const expectedJitterUs = Math.round(measured.analysis.jitterMs * 1000);
    const firstSequence = measured.analysis.minSequence & 0xffff;
    const lastSequence = measured.analysis.maxSequence & 0xffff;
    const firstTimestamp = timestampAt(measured.analysis.minSequence);
    const lastTimestamp = timestampAt(measured.analysis.maxSequence);

    let expectedSilencePpm;
    try {
      const { pcm16Bytes } = decodeWavPcm16(measured.wavBytes);
      const samples = new DataView(
        pcm16Bytes.buffer,
        pcm16Bytes.byteOffset,
        pcm16Bytes.byteLength,
      );
      let zeros = 0;
      for (let offset = 0; offset < samples.byteLength; offset += 2) {
        if (samples.getInt16(offset, true) === 0) zeros += 1;
      }
      expectedSilencePpm = Math.round(
        (zeros * 1_000_000) / (samples.byteLength / 2),
      );
    } catch {
      return false;
    }

    const expectedTraceSha256 = digestBytes(
      manifestBytes({
        runNamespaceHash: provenance.runNamespaceHash,
        callIdHash: capture.callIdHash,
        channelIdHash: capture.channelIdHash,
        externalMediaIdHash: provenance.externalMediaIdHash,
        rtpTraceSha256: provenance.rtpTraceSha256,
        source: RTP_SOURCE_BY_DIRECTION[direction],
        captureStartedMs: trackEvidence[startedKey],
        packets: expectedPackets,
        payloadBytes: expectedPayloadBytes,
        lostPackets: expectedLostPackets,
        jitterUs: expectedJitterUs,
        ssrcHash: expectedSsrcHash,
        firstSequence,
        lastSequence,
        firstTimestamp,
        lastTimestamp,
        wavSha256,
      }),
    );

    if (
      track.channelIdHash !== capture.channelIdHash ||
      track.source !== RTP_SOURCE_BY_DIRECTION[direction] ||
      track.payloadType !== profile.payloadType ||
      track.packets !== expectedPackets ||
      track.payloadBytes !== expectedPayloadBytes ||
      track.lostPackets !== expectedLostPackets ||
      track.jitterUs !== expectedJitterUs ||
      track.ssrcHash !== expectedSsrcHash ||
      track.firstSequence !== firstSequence ||
      track.lastSequence !== lastSequence ||
      track.firstTimestamp !== firstTimestamp ||
      track.lastTimestamp !== lastTimestamp ||
      track.durationMs !== measured.description.durationMs ||
      track.silencePpm !== expectedSilencePpm ||
      track.clippedSamples !== measured.description.clippedSampleCount ||
      track.wav?.sha256 !== wavSha256 ||
      track.trace?.sha256 !== expectedTraceSha256
    )
      return false;
  }

  const { assistantOutput, assistantCaptureStartedMs, assistant } =
    trackEvidence;
  if (
    !plainObject(assistantOutput) ||
    assistantOutput.echoAssessment !== "checked_non_echo" ||
    assistantOutput.firstCapturedMs < assistantCaptureStartedMs ||
    assistantOutput.firstCapturedMs >= assistantOutput.captureEndedMs ||
    assistantOutput.captureEndedMs >
      assistantCaptureStartedMs + assistant.durationMs
  )
    return false;

  try {
    const { pcm16Bytes } = decodeWavPcm16(bidirectional.tracks.callee.wavBytes);
    const offset = (ms) => (ms - assistantCaptureStartedMs) * 16;
    const segmentDigest = digestBytes(
      pcm16Bytes.subarray(
        offset(assistantOutput.firstCapturedMs),
        offset(assistantOutput.captureEndedMs),
      ),
    );
    if (segmentDigest !== assistantOutput.pcmSha256) return false;
  } catch {
    return false;
  }

  return true;
}

function medianNumber(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

function extractUniqueTrackEntries(packets) {
  const unwrappedSeqs = unwrapSequenceNumbers(packets);
  const firstArrivalBySeq = new Map();
  const uniqueEntries = [];
  for (let index = 0; index < packets.length; index += 1) {
    const seq = unwrappedSeqs[index];
    if (firstArrivalBySeq.has(seq)) continue;
    const entry = {
      packet: packets[index],
      seq,
      arrivalMs: packets[index].arrivalMs,
    };
    firstArrivalBySeq.set(seq, entry);
    uniqueEntries.push(entry);
  }
  return { uniqueEntries, firstArrivalBySeq };
}

function resolveTriggerSequence(rawSequence, minSequence, maxSequence) {
  if (rawSequence === undefined) return null;
  if (!Number.isInteger(rawSequence) || rawSequence < 0 || rawSequence > 0xffff)
    return null;
  const center = (minSequence + maxSequence) / 2;
  const baseK = Math.round((center - rawSequence) / SEQUENCE_MODULO);
  let best = null;
  let bestDist = Infinity;
  for (let k = baseK - 1; k <= baseK + 1; k += 1) {
    const candidate = rawSequence + k * SEQUENCE_MODULO;
    const dist =
      candidate < minSequence
        ? minSequence - candidate
        : candidate > maxSequence
          ? candidate - maxSequence
          : 0;
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
    } else if (
      dist === bestDist &&
      Math.abs(candidate - center) < Math.abs(best - center)
    ) {
      best = candidate;
    }
  }
  return best;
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
    !digest(scope.channelIdHash) ||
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
  if (capture.channelIdHash !== scope.channelIdHash)
    return fail("capture_channel_mismatch");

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
    if (packet.sessionIdHash !== capture.sessionIdHash)
      return fail("packet_session_mismatch");
    if (packet.generation !== capture.generation)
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
    capture.trackEvidence === undefined &&
    capture.trackEvidenceProvenance !== undefined
  )
    return fail("track_evidence_mismatch");

  if (
    capture.trackEvidence !== undefined &&
    !verifyOptionalTrackEvidence(
      capture.trackEvidence,
      capture.trackEvidenceProvenance,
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
  dispatchedAtMs,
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
    !digest(trigger?.channelIdHash) ||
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

  if (dispatchedAtMs !== undefined) {
    if (
      !nat(dispatchedAtMs) ||
      dispatchedAtMs < trigger.triggeredAtMs ||
      dispatchedAtMs >= trigger.recoveryDeadlineMs ||
      dispatchedAtMs > nowMs
    )
      return fail("fault", "invalid_fault");
    if (fault.atMs < dispatchedAtMs)
      return fail("fault", "fault_before_dispatch");
  }

  if (fault.direction !== trigger.direction)
    return fail("fault", "direction_mismatch");
  if (
    Object.hasOwn(fault, "channelIdHash") &&
    fault.channelIdHash !== trigger.channelIdHash
  )
    return fail("fault", "channel_mismatch");

  const verified = verifyBidirectionalRtpCapture(capture, trigger, nowMs);
  if (!verified.ok) return fail("fault", verified.reason);

  const otherDirection = trigger.direction === "caller" ? "callee" : "caller";
  const dirPackets = verified.byDirection[trigger.direction];
  const otherDirPackets = verified.byDirection[otherDirection];
  const profile = verified.bidirectional.profile;
  const fullTrack = verified.bidirectional.tracks[trigger.direction];
  const { uniqueEntries, firstArrivalBySeq } =
    extractUniqueTrackEntries(dirPackets);
  const { uniqueEntries: otherUniqueEntries } =
    extractUniqueTrackEntries(otherDirPackets);

  const activeWindowStartMs =
    dispatchedAtMs !== undefined
      ? Math.max(trigger.triggeredAtMs, dispatchedAtMs)
      : trigger.triggeredAtMs;
  const maxWindowEndMs = Math.min(nowMs, trigger.recoveryDeadlineMs - 1);
  const hasValidRecoveryTime =
    plainObject(recovery) &&
    nat(recovery.atMs) &&
    recovery.atMs > fault.atMs &&
    recovery.atMs <= maxWindowEndMs;
  const faultWindowEndMs = hasValidRecoveryTime
    ? recovery.atMs
    : maxWindowEndMs;

  const entriesBySeq = [...uniqueEntries].sort((a, b) => a.seq - b.seq);
  const preEntries = uniqueEntries.filter(
    (entry) => entry.arrivalMs < trigger.triggeredAtMs,
  );
  const otherPreEntries = otherUniqueEntries.filter(
    (entry) => entry.arrivalMs < trigger.triggeredAtMs,
  );

  if (preEntries.length < 1) return fail("fault", "missing_pre_trigger_window");
  if (otherPreEntries.length < 1)
    return fail("fault", "incomplete_bidirectional_capture");

  // Active loss is defined strictly against full-track unique sequences (so
  // late arrivals never become false loss) and RTP nominal timing bounded by
  // activeWindowStartMs and faultWindowEndMs (and optional pinned trigger seq).
  const minSeq = entriesBySeq[0].seq;
  const maxSeq = entriesBySeq[entriesBySeq.length - 1].seq;
  const triggerSeq = resolveTriggerSequence(
    trigger.sequenceNumber,
    minSeq,
    maxSeq,
  );
  // An independently received frame at the event instant fixes its RTP
  // sequence even when the scheduling event omitted sequenceNumber. A single
  // pre-dispatch frame must not be recycled as both baseline and trigger.
  const eventEntries = entriesBySeq.filter(
    (entry) => entry.arrivalMs === trigger.triggeredAtMs,
  );
  if (
    eventEntries.length > 1 ||
    (eventEntries.length === 1 &&
      triggerSeq !== null &&
      eventEntries[0].seq !== triggerSeq)
  )
    return fail("fault", "unverified_rtp_fault");
  const eventSeq = eventEntries[0]?.seq ?? triggerSeq;
  if (trigger.sequenceNumber !== undefined) {
    if (triggerSeq === null || triggerSeq < minSeq || triggerSeq > maxSeq)
      return fail("fault", "unverified_rtp_fault");
    let pred = null;
    let succ = null;
    for (const entry of entriesBySeq) {
      if (entry.seq < triggerSeq) pred = entry;
      else if (entry.seq > triggerSeq) {
        succ = entry;
        break;
      }
    }
    const nominalMatchesTrigger = (neighbor) => {
      if (!neighbor) return false;
      const nominalMs =
        neighbor.arrivalMs +
        (triggerSeq - neighbor.seq) * profile.packetizationMs;
      return (
        Math.abs(nominalMs - trigger.triggeredAtMs) < profile.packetizationMs
      );
    };
    const pinnedEntry = firstArrivalBySeq.get(triggerSeq);
    if (pinnedEntry) {
      const arrivalDiff = pinnedEntry.arrivalMs - trigger.triggeredAtMs;
      const directOk = Math.abs(arrivalDiff) < profile.packetizationMs;
      const delayedTriggerOk =
        arrivalDiff >= profile.packetizationMs &&
        nominalMatchesTrigger(pred) &&
        nominalMatchesTrigger(succ);
      if (!directOk && !delayedTriggerOk)
        return fail("fault", "unverified_rtp_fault");
    } else if (
      !pred ||
      !succ ||
      !nominalMatchesTrigger(pred) ||
      !nominalMatchesTrigger(succ)
    ) {
      return fail("fault", "unverified_rtp_fault");
    }
  }

  const offsetOf = (entry) =>
    entry.arrivalMs - entry.seq * profile.packetizationMs;
  const transitDiffMs = (a, b) =>
    Math.abs(
      a.arrivalMs - b.arrivalMs - (a.seq - b.seq) * profile.packetizationMs,
    );
  const findMajorityOffset = (entries) => {
    for (const candidate of entries) {
      const candidateOffset = offsetOf(candidate);
      let count = 0;
      for (const entry of entries) {
        if (
          Math.abs(offsetOf(entry) - candidateOffset) <= MIN_EFFECTIVE_JITTER_MS
        ) {
          count += 1;
        }
      }
      if (count * 2 > entries.length) return candidateOffset;
    }
    return null;
  };

  const preActiveEntries = uniqueEntries.filter(
    (entry) => entry.arrivalMs < activeWindowStartMs,
  );
  let maxPreActiveSeq = -Infinity;
  for (const entry of preActiveEntries) {
    if (entry.seq > maxPreActiveSeq) maxPreActiveSeq = entry.seq;
  }
  const entriesThroughFaultWindow = uniqueEntries.filter(
    (entry) => entry.arrivalMs <= faultWindowEndMs,
  );
  if (
    !entriesThroughFaultWindow.some(
      (entry) => entry.arrivalMs >= activeWindowStartMs,
    )
  )
    return fail("fault", "missing_active_window");
  // A pin (if present) and a pinless event must agree with an independent
  // clock supported by *multiple distinct RTP sequences*. Do not derive the
  // epoch from a single pre-dispatch sample, the impaired packet itself, or
  // the post-window tail. The event time fixes the phase; the earliest
  // corroborated phase wins over a later shifted run of packets. Ambiguous
  // or unsupported clocks cannot establish a measured fault.
  const clockGroups = [];
  for (const entry of entriesThroughFaultWindow) {
    if (entry.seq === eventSeq) continue;
    const origin = offsetOf(entry);
    let group = clockGroups.find(
      (candidate) =>
        Math.abs(candidate.origin - origin) <= MIN_EFFECTIVE_JITTER_MS,
    );
    if (!group) {
      group = { origin, entries: [] };
      clockGroups.push(group);
    }
    group.entries.push(entry);
  }
  const clockCandidates = clockGroups
    .filter(({ entries }) => entries.length >= 2)
    .map((group) => {
      const eventSeq = Math.round(
        (trigger.triggeredAtMs - group.origin) / profile.packetizationMs,
      );
      return {
        ...group,
        eventSeq,
        residual: Math.abs(
          group.origin +
            eventSeq * profile.packetizationMs -
            trigger.triggeredAtMs,
        ),
        earliest: Math.min(...group.entries.map((entry) => entry.arrivalMs)),
      };
    })
    .filter(
      ({ eventSeq: candidateSeq, earliest, entries, origin }) =>
        candidateSeq >= minSeq &&
        candidateSeq <= maxSeq &&
        earliest <= fault.atMs &&
        (eventSeq === null || candidateSeq === eventSeq) &&
        (triggerSeq !== null ||
          entries.some(
            (entry) =>
              entry.arrivalMs < activeWindowStartMs &&
              Math.abs(offsetOf(entry) - origin) <= MIN_EFFECTIVE_JITTER_MS,
          ) ||
          (eventEntries.length === 1 &&
            preEntries.some(
              (entry) =>
                entry.seq < eventSeq &&
                Math.abs(
                  offsetOf(entry) -
                    (trigger.triggeredAtMs -
                      eventSeq * profile.packetizationMs),
                ) <
                  profile.packetizationMs / 2,
            ))),
    )
    .sort((a, b) => a.residual - b.residual || a.earliest - b.earliest);
  const anchoredOrigin =
    eventSeq === null
      ? null
      : trigger.triggeredAtMs - eventSeq * profile.packetizationMs;
  const independentPreAnchor =
    eventEntries.length === 1 &&
    preEntries.some(
      (entry) =>
        entry.seq < eventSeq &&
        Math.abs(offsetOf(entry) - anchoredOrigin) <
          profile.packetizationMs / 2,
    );
  // A verified event frame plus a distinct earlier frame already establish
  // the epoch. A legitimate reordered active run may have no two later
  // packets sharing that epoch (e.g. 1003@40, 1002@50, 1004@60).
  const clock =
    clockCandidates[0] ??
    (independentPreAnchor
      ? {
          eventSeq,
          residual: 0,
          origin: anchoredOrigin,
        }
      : null);
  if (!clock || clock.residual >= profile.packetizationMs / 2)
    return fail("fault", "unverified_rtp_fault");
  if (
    triggerSeq !== null &&
    (clock.eventSeq !== triggerSeq ||
      Math.abs(
        clock.origin +
          triggerSeq * profile.packetizationMs -
          trigger.triggeredAtMs,
      ) >=
        profile.packetizationMs / 2)
  )
    return fail("fault", "unverified_rtp_fault");
  const verifiedEventSeq = eventSeq ?? clock.eventSeq;
  const nominalOrigin =
    trigger.triggeredAtMs - verifiedEventSeq * profile.packetizationMs;
  const nominalMs = (seq) => nominalOrigin + seq * profile.packetizationMs;
  const verifiedPreBaseline = findMajorityOffset(preActiveEntries);

  const activeEntries = [];
  for (const entry of uniqueEntries) {
    if (
      entry.arrivalMs < activeWindowStartMs ||
      entry.arrivalMs > faultWindowEndMs
    )
      continue;
    if (entry.seq < verifiedEventSeq) continue;
    if (entry.seq <= maxPreActiveSeq) continue;
    const mediaTime = nominalMs(entry.seq);
    if (
      mediaTime < activeWindowStartMs - JITTER_TOLERANCE_MS ||
      mediaTime > faultWindowEndMs + JITTER_TOLERANCE_MS
    )
      continue;
    activeEntries.push(entry);
  }

  if (activeEntries.length < 1) return fail("fault", "missing_active_window");

  const otherPreActiveEntries = otherUniqueEntries.filter(
    (entry) => entry.arrivalMs < activeWindowStartMs,
  );
  let otherMaxPreActiveSeq = -Infinity;
  for (const entry of otherPreActiveEntries) {
    if (entry.seq > otherMaxPreActiveSeq) otherMaxPreActiveSeq = entry.seq;
  }
  const otherPreOrigin = medianNumber(otherPreActiveEntries.map(offsetOf));
  const otherNominalMs = (entry) =>
    otherPreOrigin + entry.seq * profile.packetizationMs;
  const isOtherInClosedWindow = (entry, startMs, endMs, minExclusiveSeq) => {
    if (
      entry.arrivalMs < startMs ||
      entry.arrivalMs > endMs ||
      entry.seq <= minExclusiveSeq
    )
      return false;
    const nominalMs = otherNominalMs(entry);
    return (
      nominalMs >= startMs - JITTER_TOLERANCE_MS &&
      nominalMs <= endMs + JITTER_TOLERANCE_MS
    );
  };

  const otherInFaultWindow = otherUniqueEntries.filter((entry) =>
    isOtherInClosedWindow(
      entry,
      activeWindowStartMs,
      faultWindowEndMs,
      otherMaxPreActiveSeq,
    ),
  );
  if (otherInFaultWindow.length < 1)
    return fail("fault", "incomplete_bidirectional_capture");

  const prePackets = preEntries.map((entry) => entry.packet);
  const activePackets = activeEntries.map((entry) => entry.packet);
  const preAnalysis = analyzeTrackPackets(prePackets, { profile });
  const activeAnalysis = analyzeTrackPackets(activePackets, { profile });

  let activeLostPacketCount = 0;
  let maxActiveLostSeq = -Infinity;
  let maxActiveLostNominalMs = -Infinity;
  for (let i = 1; i < entriesBySeq.length; i += 1) {
    const pred = entriesBySeq[i - 1];
    const succ = entriesBySeq[i];
    if (succ.seq - pred.seq <= 1) continue;
    if (succ.arrivalMs > faultWindowEndMs) continue;
    for (let s = pred.seq + 1; s < succ.seq; s += 1) {
      if (s < verifiedEventSeq) continue;
      if (s <= maxPreActiveSeq) continue;
      const lossTime = nominalMs(s);
      if (
        lossTime >= activeWindowStartMs - JITTER_TOLERANCE_MS &&
        lossTime <= faultWindowEndMs + JITTER_TOLERANCE_MS
      ) {
        activeLostPacketCount += 1;
        if (s > maxActiveLostSeq) maxActiveLostSeq = s;
        if (lossTime > maxActiveLostNominalMs)
          maxActiveLostNominalMs = lossTime;
      }
    }
  }

  const activeJitterMs = activeAnalysis.jitterMs;
  let lastActiveJitterIndex = -1;
  for (let i = 1; i < activeEntries.length; i += 1) {
    if (
      transitDiffMs(activeEntries[i], activeEntries[i - 1]) >
      MIN_EFFECTIVE_JITTER_MS
    ) {
      lastActiveJitterIndex = i;
    }
  }
  let lastActiveJitterEntry = null;
  if (lastActiveJitterIndex !== -1) {
    const k = lastActiveJitterIndex;
    const curr = activeEntries[k];
    const prev = activeEntries[k - 1];
    const sameOffset = (a, b) => transitDiffMs(a, b) <= MIN_EFFECTIVE_JITTER_MS;
    const prevWasSteadyInActive =
      k >= 2 && sameOffset(prev, activeEntries[k - 2]);
    const returnedToBaseline =
      !prevWasSteadyInActive &&
      verifiedPreBaseline !== null &&
      Math.abs(offsetOf(curr) - verifiedPreBaseline) <=
        MIN_EFFECTIVE_JITTER_MS &&
      Math.abs(offsetOf(prev) - verifiedPreBaseline) > MIN_EFFECTIVE_JITTER_MS;
    lastActiveJitterEntry = returnedToBaseline ? prev : curr;
  }

  const activeReorderedPacketCount = activeAnalysis.reorderedPacketCount;
  let runningMaxActiveSeq = -Infinity;
  let maxActiveReorderArrivalMs = -Infinity;
  let maxActiveReorderSeq = -Infinity;
  for (const entry of activeEntries) {
    if (entry.seq < runningMaxActiveSeq) {
      if (entry.arrivalMs > maxActiveReorderArrivalMs)
        maxActiveReorderArrivalMs = entry.arrivalMs;
      if (runningMaxActiveSeq > maxActiveReorderSeq)
        maxActiveReorderSeq = runningMaxActiveSeq;
    } else {
      runningMaxActiveSeq = entry.seq;
    }
  }

  let measuredImpairmentMs = -Infinity;
  let measuredImpairmentSeq = -Infinity;
  if (trigger.kind === "rtp_loss") {
    if (!(fullTrack.analysis.lostPacketCount > 0 && activeLostPacketCount > 0))
      return fail("fault", "unverified_rtp_fault");
    if (
      Object.hasOwn(fault, "lostPacketCount") &&
      fault.lostPacketCount !== activeLostPacketCount
    )
      return fail("fault", "self_reported_metric_mismatch");
    measuredImpairmentMs = maxActiveLostNominalMs;
    measuredImpairmentSeq = maxActiveLostSeq;
  } else if (trigger.kind === "rtp_jitter") {
    if (
      !(
        activeJitterMs > MIN_EFFECTIVE_JITTER_MS &&
        lastActiveJitterEntry !== null
      )
    )
      return fail("fault", "unverified_rtp_fault");
    if (
      Object.hasOwn(fault, "jitterMs") &&
      (!Number.isFinite(fault.jitterMs) ||
        fault.jitterMs <= MIN_EFFECTIVE_JITTER_MS ||
        Math.abs(fault.jitterMs - activeJitterMs) > JITTER_TOLERANCE_MS)
    )
      return fail("fault", "self_reported_metric_mismatch");
    measuredImpairmentMs = lastActiveJitterEntry.arrivalMs;
    measuredImpairmentSeq = lastActiveJitterEntry.seq;
  } else if (trigger.kind === "rtp_reorder") {
    if (
      !(
        fullTrack.analysis.reorderedPacketCount > 0 &&
        activeReorderedPacketCount > 0 &&
        maxActiveReorderArrivalMs > -Infinity
      )
    )
      return fail("fault", "unverified_rtp_fault");
    if (
      Object.hasOwn(fault, "reorderedPacketCount") &&
      fault.reorderedPacketCount !== activeReorderedPacketCount
    )
      return fail("fault", "self_reported_metric_mismatch");
    measuredImpairmentMs = maxActiveReorderArrivalMs;
    measuredImpairmentSeq = maxActiveReorderSeq;
  }

  const activeFaultPhaseEndMs = Math.max(fault.atMs, measuredImpairmentMs);
  const otherActiveFaultEntries = otherUniqueEntries.filter((entry) =>
    isOtherInClosedWindow(
      entry,
      activeWindowStartMs,
      activeFaultPhaseEndMs,
      otherMaxPreActiveSeq,
    ),
  );
  if (otherActiveFaultEntries.length < 1)
    return fail("fault", "incomplete_bidirectional_capture");

  const measured = {
    direction: trigger.direction,
    correlation: { ...verified.correlation },
    windowBounds: {
      triggeredAtMs: trigger.triggeredAtMs,
      dispatchedAtMs: dispatchedAtMs ?? null,
      activeWindowStartMs,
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
  if (
    Object.hasOwn(recovery, "channelIdHash") &&
    recovery.channelIdHash !== trigger.channelIdHash
  )
    return fail("recovery", "channel_mismatch", true, measured);
  if (recovery.echoAssessment !== "checked_non_echo")
    return fail("recovery", "missing_recovery_proof", true, measured);

  const recoveryFloorMs = activeFaultPhaseEndMs;
  let maxSeqThroughRecoveryFloor = measuredImpairmentSeq;
  for (const entry of uniqueEntries) {
    if (
      entry.arrivalMs <= recoveryFloorMs &&
      entry.seq > maxSeqThroughRecoveryFloor
    )
      maxSeqThroughRecoveryFloor = entry.seq;
  }
  const ownNominalMs = (entry) => nominalMs(entry.seq);
  const recoveryEntries = uniqueEntries.filter((entry) => {
    if (
      entry.arrivalMs <= recoveryFloorMs ||
      entry.arrivalMs > recovery.atMs ||
      entry.seq <= maxSeqThroughRecoveryFloor
    )
      return false;
    const nominalMs = ownNominalMs(entry);
    if (!(nominalMs > recoveryFloorMs + JITTER_TOLERANCE_MS)) return false;
    return true;
  });
  if (recoveryEntries.length === 0)
    return fail("recovery", "missing_recovery_audio", true, measured);

  let otherMaxPreRecoverySeq = otherMaxPreActiveSeq;
  for (const entry of otherUniqueEntries) {
    if (
      entry.arrivalMs <= recoveryFloorMs &&
      entry.seq > otherMaxPreRecoverySeq
    )
      otherMaxPreRecoverySeq = entry.seq;
  }
  const otherRecoveryEntries = otherUniqueEntries.filter((entry) => {
    if (
      entry.arrivalMs <= recoveryFloorMs ||
      entry.arrivalMs > recovery.atMs ||
      entry.seq <= otherMaxPreRecoverySeq
    )
      return false;
    const nominalMs = otherNominalMs(entry);
    return (
      nominalMs > recoveryFloorMs + JITTER_TOLERANCE_MS &&
      nominalMs <= recovery.atMs + JITTER_TOLERANCE_MS
    );
  });
  if (otherRecoveryEntries.length === 0)
    return fail("recovery", "incomplete_bidirectional_capture", true, measured);

  const recoveryPackets = recoveryEntries.map((entry) => entry.packet);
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
