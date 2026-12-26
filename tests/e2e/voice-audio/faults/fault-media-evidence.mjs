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
// Real arrivals always vary. Fewer packets than this do not show by how much.
const NATURAL_JITTER_SAMPLES = 100;
// Above four times what 99% of the packets before the trigger did, and more
// packets than one stall of the sender or of the capture makes late.
const NATURAL_JITTER_FACTOR = 4;
const MIN_LATE_PACKETS = 5;
// A capture clock may differ from the scheduled event by a small arrival
// offset; equality of floating point offsets is not a clock attestation.
const EVENT_CLOCK_TOLERANCE_MS = 4;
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

/**
 * The time of a sequence number on the sender's own clock. Asterisk sends
 * nothing while it has no audio, and goes on with the next sequence number. The
 * analyzer has already checked those pauses against timestamps and arrivals.
 */
function mediaClock({ senderPauses }, { packetizationMs, sampleRateHz }) {
  const runs = [{ from: -Infinity, skippedMs: 0 }];
  for (const { sequence, samples } of senderPauses)
    runs.push({
      from: sequence,
      skippedMs: runs.at(-1).skippedMs + (samples * 1000) / sampleRateHz,
    });
  const at = (seq) =>
    seq * packetizationMs + runs.findLast(({ from }) => from <= seq).skippedMs;
  return {
    at,
    /** The sequence number that is due closest to `mediaMs`. */
    nearest(mediaMs) {
      const due = runs.map(({ from, skippedMs }, index) =>
        Math.min(
          Math.max(Math.round((mediaMs - skippedMs) / packetizationMs), from),
          (runs[index + 1]?.from ?? Infinity) - 1,
        ),
      );
      return due.reduce((best, seq) =>
        Math.abs(at(seq) - mediaMs) < Math.abs(at(best) - mediaMs) ? seq : best,
      );
    },
  };
}

/**
 * How much the arrivals varied before the trigger. 0 if they kept to the RTP
 * clock exactly, as made-up packets do. Null if there are too few to tell.
 */
function naturalJitterMs(entries, clock) {
  const steps = entries
    .slice(1)
    .map((entry, index) =>
      Math.abs(
        entry.arrivalMs -
          entries[index].arrivalMs -
          (clock.at(entry.seq) - clock.at(entries[index].seq)),
      ),
    )
    .sort((a, b) => a - b);
  const share = (part) => steps[Math.floor((steps.length - 1) * part)];
  // In less than 0.4 s any change counts. Real packets then have no recovery.
  if (steps.length < 20 || share(0.5) <= JITTER_TOLERANCE_MS) return 0;
  return steps.length < NATURAL_JITTER_SAMPLES ? null : share(0.99);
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
  // Near-event frames are useful corroboration, not a substitute for a
  // *different, earlier sequence* received before the event. In particular,
  // a wrong pin on the only pre-event packet cannot name that packet as the
  // trigger, even when its arrival is within one packetization interval.
  const eventEntries = entriesBySeq.filter(
    (entry) =>
      Math.abs(entry.arrivalMs - trigger.triggeredAtMs) <=
      EVENT_CLOCK_TOLERANCE_MS,
  );
  // An older sequence may arrive beside the event (even in the same 4 ms
  // band). Resolve the independently anchored event clock before deciding
  // whether it is a competing event or simply a delayed pre-event frame.
  if (trigger.sequenceNumber !== undefined) {
    if (triggerSeq === null || triggerSeq < minSeq || triggerSeq > maxSeq)
      return fail("fault", "unverified_rtp_fault");
    // Nearest neighbors are not clock witnesses: either can itself be late,
    // including an older packet arriving after the fault window. Verify the
    // event with independent pre-event and in-window sequences below instead.
    const pinnedEntry = firstArrivalBySeq.get(triggerSeq);
    if (
      pinnedEntry &&
      pinnedEntry.arrivalMs - trigger.triggeredAtMs <= -profile.packetizationMs
    )
      return fail("fault", "unverified_rtp_fault");
  }

  const clock = mediaClock(fullTrack.analysis, profile);
  const offsetOf = (entry) => entry.arrivalMs - clock.at(entry.seq);
  const transitDiffMs = (a, b) =>
    Math.abs(a.arrivalMs - b.arrivalMs - (clock.at(a.seq) - clock.at(b.seq)));
  const natural = naturalJitterMs(preEntries, clock);
  const minJitterMs = Math.max(
    JITTER_TOLERANCE_MS,
    (natural ?? 0) * NATURAL_JITTER_FACTOR,
  );
  if (trigger.kind === "rtp_jitter" && natural === null)
    return fail("fault", "missing_pre_trigger_window");
  const findMajorityOffset = (entries) => {
    // One sample cannot corroborate a baseline: a later sustained jitter
    // step can coincidentally match its offset while still being impairment.
    if (entries.length < 2) return null;
    for (const candidate of entries) {
      const candidateOffset = offsetOf(candidate);
      let count = 0;
      for (const entry of entries) {
        if (Math.abs(offsetOf(entry) - candidateOffset) <= minJitterMs) {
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
  // An arrival before the cutoff is not necessarily media available within
  // it: an early packet can have a later RTP nominal time. Check this against
  // each proposed clock before accepting a second witness.
  const inCandidateWindow = (entry, origin) =>
    entry.arrivalMs <= faultWindowEndMs &&
    origin + clock.at(entry.seq) <= faultWindowEndMs + JITTER_TOLERANCE_MS;
  if (
    !entriesThroughFaultWindow.some(
      (entry) => entry.arrivalMs >= activeWindowStartMs,
    )
  )
    return fail("fault", "missing_active_window");
  // Resolve the event sequence from an independently received pre-trigger
  // packet. Both its phase and a *second distinct sequence* within the fault
  // window must agree within the same small arrival tolerance. A shifted
  // post-dispatch run without a pre-event anchor is not a competing epoch;
  // two independently anchored epochs are ambiguous and cannot prove fault.
  // Pinning constrains this inference, but never exempts it from verification.
  // A real line now and then holds a packet back for about one packet. That is
  // no epoch either: most of the packets before the event have to agree.
  const usualOffset =
    natural === 0 ? null : medianNumber(preEntries.map(offsetOf));
  const clockCandidates = new Set();
  for (const pre of preEntries) {
    const candidateSeq = clock.nearest(
      clock.at(pre.seq) + trigger.triggeredAtMs - pre.arrivalMs,
    );
    if (
      candidateSeq <= pre.seq ||
      candidateSeq < minSeq ||
      candidateSeq > maxSeq
    )
      continue;
    const origin = trigger.triggeredAtMs - clock.at(candidateSeq);
    if (Math.abs(offsetOf(pre) - origin) > EVENT_CLOCK_TOLERANCE_MS) continue;
    if (
      usualOffset !== null &&
      Math.abs(usualOffset - origin) > EVENT_CLOCK_TOLERANCE_MS
    )
      continue;
    if (
      entriesThroughFaultWindow.some(
        (entry) =>
          entry.seq !== pre.seq &&
          inCandidateWindow(entry, origin) &&
          Math.abs(offsetOf(entry) - origin) <= EVENT_CLOCK_TOLERANCE_MS,
      )
    )
      clockCandidates.add(candidateSeq);
  }
  if (clockCandidates.size !== 1) return fail("fault", "unverified_rtp_fault");
  const [verifiedEventSeq] = clockCandidates;
  if (
    (triggerSeq !== null && triggerSeq !== verifiedEventSeq) ||
    eventEntries.some((entry) => entry.seq > verifiedEventSeq)
  )
    return fail("fault", "unverified_rtp_fault");
  const nominalOrigin = trigger.triggeredAtMs - clock.at(verifiedEventSeq);
  const nominalMs = (seq) => nominalOrigin + clock.at(seq);
  // A packet is available by a window cutoff only when both the capture
  // arrival and the independently verified RTP media clock are in that window.
  // Use the same upper bound for fault attribution and recovery audio: an
  // early arrival cannot prove recovery before its own nominal media time.
  const isOwnThroughEnd = (entry, endMs) =>
    entry.arrivalMs <= endMs &&
    nominalMs(entry.seq) <= endMs + JITTER_TOLERANCE_MS;
  // The independently identified event packet can corroborate a preceding
  // baseline even if dispatch coincides with the event and it is not yet in
  // preActiveEntries. Do not count the same packet twice, nor a late event:
  // neither constitutes a second clock sample before a jitter step.
  const eventPacket = firstArrivalBySeq.get(verifiedEventSeq);
  const baselineAnchors = [...preActiveEntries];
  if (
    eventPacket &&
    eventPacket.arrivalMs >= activeWindowStartMs &&
    Math.abs(eventPacket.arrivalMs - trigger.triggeredAtMs) <=
      EVENT_CLOCK_TOLERANCE_MS &&
    preActiveEntries.some((entry) => entry.seq < verifiedEventSeq)
  )
    baselineAnchors.push(eventPacket);
  const verifiedPreBaseline = natural
    ? medianNumber(preActiveEntries.map(offsetOf))
    : findMajorityOffset(baselineAnchors);

  const activeEntries = [];
  for (const entry of uniqueEntries) {
    if (
      entry.arrivalMs < activeWindowStartMs ||
      !isOwnThroughEnd(entry, faultWindowEndMs)
    )
      continue;
    if (entry.seq < verifiedEventSeq) continue;
    if (entry.seq <= maxPreActiveSeq) continue;
    const mediaTime = nominalMs(entry.seq);
    if (mediaTime < activeWindowStartMs - JITTER_TOLERANCE_MS) continue;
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
  const otherClock = mediaClock(
    verified.bidirectional.tracks[otherDirection].analysis,
    profile,
  );
  const otherPreOrigin = medianNumber(
    otherPreActiveEntries.map(
      (entry) => entry.arrivalMs - otherClock.at(entry.seq),
    ),
  );
  const otherNominalMs = (entry) => otherPreOrigin + otherClock.at(entry.seq);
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
  // The full track proves which sequences never arrived (including late
  // gap-fills). Separately, an in-window *higher* expanded sequence proves
  // the receiver had advanced past each absent sequence by the cutoff. The
  // immediate full-track successor can itself be late while a later sequence
  // was already observed; conversely, a successor seen only after the cutoff
  // cannot establish an in-window loss.
  let maxSeqSeenInFaultWindow = -Infinity;
  for (const entry of entriesThroughFaultWindow) {
    if (
      entry.arrivalMs >= activeWindowStartMs &&
      isOwnThroughEnd(entry, faultWindowEndMs) &&
      entry.seq > maxSeqSeenInFaultWindow
    )
      maxSeqSeenInFaultWindow = entry.seq;
  }
  for (let i = 1; i < entriesBySeq.length; i += 1) {
    const pred = entriesBySeq[i - 1];
    const succ = entriesBySeq[i];
    if (succ.seq - pred.seq <= 1) continue;
    for (let s = pred.seq + 1; s < succ.seq; s += 1) {
      if (s < verifiedEventSeq) continue;
      if (s <= maxPreActiveSeq || s >= maxSeqSeenInFaultWindow) continue;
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
    if (transitDiffMs(activeEntries[i], activeEntries[i - 1]) > minJitterMs) {
      lastActiveJitterIndex = i;
    }
  }
  const latePackets = activeEntries.filter(
    (entry) => Math.abs(offsetOf(entry) - verifiedPreBaseline) > minJitterMs,
  );
  let lastActiveJitterEntry = null;
  if (lastActiveJitterIndex !== -1) {
    const k = lastActiveJitterIndex;
    const curr = activeEntries[k];
    const prev = activeEntries[k - 1];
    const sameOffset = (a, b) => transitDiffMs(a, b) <= minJitterMs;
    const prevWasSteadyInActive =
      k >= 2 && sameOffset(prev, activeEntries[k - 2]);
    const returnedToBaseline =
      !prevWasSteadyInActive &&
      verifiedPreBaseline !== null &&
      Math.abs(offsetOf(curr) - verifiedPreBaseline) <= minJitterMs &&
      Math.abs(offsetOf(prev) - verifiedPreBaseline) > minJitterMs;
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
        activeJitterMs > JITTER_TOLERANCE_MS &&
        lastActiveJitterEntry !== null &&
        (!natural || latePackets.length >= MIN_LATE_PACKETS)
      )
    )
      return fail("fault", "unverified_rtp_fault");
    if (
      Object.hasOwn(fault, "jitterMs") &&
      (!Number.isFinite(fault.jitterMs) ||
        fault.jitterMs <= JITTER_TOLERANCE_MS ||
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
  const recoveryEntries = uniqueEntries.filter((entry) => {
    if (
      entry.arrivalMs <= recoveryFloorMs ||
      !isOwnThroughEnd(entry, recovery.atMs) ||
      entry.seq <= maxSeqThroughRecoveryFloor
    )
      return false;
    return nominalMs(entry.seq) > recoveryFloorMs + JITTER_TOLERANCE_MS;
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
