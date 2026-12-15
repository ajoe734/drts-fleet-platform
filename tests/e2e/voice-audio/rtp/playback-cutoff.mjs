import {
  PCMU_SILENCE_BYTE,
  PCMU_TRACK_PROFILE,
  analyzeTrackPackets,
  unwrapSequenceNumbers,
  validateTrackProfile,
} from "./track-analysis.mjs";

export const CUTOFF_REASONS = Object.freeze({
  NO_NEW_GENERATION_FRAMES: "no_new_generation_frames_observed",
  NO_OLD_GENERATION_FRAMES: "no_old_generation_frames_observed",
  RESIDUAL_SILENCE_ONLY: "residual_frames_are_silence_only",
  UNATTRIBUTED_IN_WINDOW: "unattributed_frames_in_window",
  OTHER_GENERATION_PRESENT: "other_generation_frames_present",
  PACKET_LOSS_PRESENT: "packet_loss_present",
});

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function isPositiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function mergeProfile(options) {
  return validateTrackProfile({ ...PCMU_TRACK_PROFILE, ...options?.profile });
}

function validateSelector(selector) {
  requireValue(
    selector && typeof selector === "object",
    "invalid_selector",
  );
  requireValue(isNonEmptyString(selector.callIdHash), "invalid_selector");
  requireValue(
    isPositiveSafeInteger(selector.oldPlaybackGeneration),
    "invalid_selector",
  );
  requireValue(
    isPositiveSafeInteger(selector.newPlaybackGeneration),
    "invalid_selector",
  );
  requireValue(
    selector.newPlaybackGeneration > selector.oldPlaybackGeneration,
    "invalid_selector",
  );
  return selector;
}

// `attribution` is an explicit per-packet tag supplied by the capture, never
// inferred from `ssrc` -- a single assistant-leg SSRC carries every playback
// generation in sequence, so the SSRC alone cannot distinguish them.
function validateAttribution(attribution, selector) {
  if (attribution === null || attribution === undefined) return null;
  requireValue(typeof attribution === "object", "malformed_attribution");
  requireValue(
    isNonEmptyString(attribution.callIdHash) &&
      isNonEmptyString(attribution.playbackIdHash) &&
      isPositiveSafeInteger(attribution.playbackGeneration),
    "malformed_attribution",
  );
  requireValue(
    attribution.callIdHash === selector.callIdHash,
    "cross_call_attribution_packet",
  );
  return attribution;
}

function sameAttribution(a, b) {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return (
    a.playbackIdHash === b.playbackIdHash &&
    a.playbackGeneration === b.playbackGeneration
  );
}

function isSilentPayload(payload) {
  const bytes = payload instanceof Uint8Array ? payload : Uint8Array.from(payload);
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] !== PCMU_SILENCE_BYTE) return false;
  }
  return true;
}

/**
 * Measures how much of a previous playback generation's audio was still
 * being emitted after a newer generation observably started, using only the
 * explicit per-packet `attribution` already carried alongside each RTP
 * record (never derived from `ssrc`, `sequenceNumber` or `timestamp` alone).
 *
 * `packets` is the same single-direction, single-SSRC, arrival-ordered PCMU
 * array accepted by `analyzeTrackPackets`/`reconstructTrackPcm`, with one
 * addition: every record carries `attribution`, either `null` (no playback
 * identity could be attached to that frame) or
 * `{ callIdHash, playbackIdHash, playbackGeneration }`.
 *
 * `selector` declares which call and which two generations (the interrupted
 * one and the one that should replace it) this call is measuring; a single
 * capture may contain other generations (chained barge-ins) which are
 * reported but do not participate in the cutoff arithmetic.
 *
 * Returns computed arrival-clock and media-clock evidence plus an explicit
 * list of reasons that bound confidence or block a field entirely. A field
 * is only ever `null` when there is no observed evidence to compute it from
 * -- this function never fabricates a "clean cutoff" result for silence-only
 * or unattributed evidence.
 */
export function measurePlaybackCutoff(packets, selector, options = {}) {
  const profile = mergeProfile(options);
  validateSelector(selector);

  // Reuses the existing single-SSRC structural/consistency validation
  // (payload shape, timestamp-vs-sequence agreement, SSRC, arrival
  // monotonicity, non-empty capture) and loss/duplicate/reorder stats --
  // this module adds no RTP parsing of its own.
  const trackStats = analyzeTrackPackets(packets, { profile });
  const unwrappedSeq = unwrapSequenceNumbers(packets);
  const baseSeq = unwrappedSeq[0];
  const baseTimestamp = packets[0].timestamp;

  const firstArrivalIndexBySeq = new Map();
  for (let index = 0; index < packets.length; index += 1) {
    const seq = unwrappedSeq[index];
    const existingIndex = firstArrivalIndexBySeq.get(seq);
    if (existingIndex === undefined) {
      firstArrivalIndexBySeq.set(seq, index);
      continue;
    }
    requireValue(
      sameAttribution(
        validateAttribution(packets[existingIndex].attribution, selector),
        validateAttribution(packets[index].attribution, selector),
      ),
      "conflicting_attribution_for_duplicate_sequence",
    );
  }

  const generationByPlaybackId = new Map();
  const playbackIdByGeneration = new Map();
  const frames = [...firstArrivalIndexBySeq.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([seq, index]) => {
      const packet = packets[index];
      const attribution = validateAttribution(packet.attribution, selector);
      if (attribution) {
        const { playbackIdHash, playbackGeneration } = attribution;
        const knownGeneration = generationByPlaybackId.get(playbackIdHash);
        requireValue(
          knownGeneration === undefined || knownGeneration === playbackGeneration,
          "inconsistent_generation_for_playback_id",
        );
        generationByPlaybackId.set(playbackIdHash, playbackGeneration);
        const knownPlaybackId = playbackIdByGeneration.get(playbackGeneration);
        requireValue(
          knownPlaybackId === undefined || knownPlaybackId === playbackIdHash,
          "inconsistent_playback_id_for_generation",
        );
        playbackIdByGeneration.set(playbackGeneration, playbackIdHash);
      }
      const mediaTimestampTicks =
        baseTimestamp + (seq - baseSeq) * profile.samplesPerPacket;
      return {
        sequence: seq,
        arrivalMs: packet.arrivalMs,
        mediaTimestampTicks,
        mediaTimeMs: (mediaTimestampTicks / profile.sampleRateHz) * 1000,
        silent: isSilentPayload(packet.payload),
        attribution,
      };
    });

  const oldFrames = frames.filter(
    (frame) =>
      frame.attribution?.playbackGeneration === selector.oldPlaybackGeneration,
  );
  const newFrames = frames.filter(
    (frame) =>
      frame.attribution?.playbackGeneration === selector.newPlaybackGeneration,
  );
  const otherGenerationFrameCount = frames.filter(
    (frame) =>
      frame.attribution !== null &&
      frame.attribution.playbackGeneration !== selector.oldPlaybackGeneration &&
      frame.attribution.playbackGeneration !== selector.newPlaybackGeneration,
  ).length;
  const unattributedFrameCount = frames.filter(
    (frame) => frame.attribution === null,
  ).length;

  const reasons = [];
  if (otherGenerationFrameCount > 0) {
    reasons.push(CUTOFF_REASONS.OTHER_GENERATION_PRESENT);
  }
  if (trackStats.lostPacketCount > 0) {
    reasons.push(CUTOFF_REASONS.PACKET_LOSS_PRESENT);
  }

  const lastOldFrame =
    oldFrames.length === 0
      ? null
      : oldFrames.reduce((latest, frame) =>
          frame.sequence > latest.sequence ? frame : latest,
        );
  const firstNewFrame =
    newFrames.length === 0
      ? null
      : newFrames.reduce((earliest, frame) =>
          frame.sequence < earliest.sequence ? frame : earliest,
        );

  if (!firstNewFrame) reasons.push(CUTOFF_REASONS.NO_NEW_GENERATION_FRAMES);
  if (!lastOldFrame) reasons.push(CUTOFF_REASONS.NO_OLD_GENERATION_FRAMES);

  const bargeInStartMs = firstNewFrame ? firstNewFrame.arrivalMs : null;

  let residualFrameCount = null;
  let residualAudibleFrameCount = null;
  let residualSilentFrameCount = null;
  let cutoffDelayMs = null;

  if (bargeInStartMs !== null && lastOldFrame !== null) {
    const residualFrames = oldFrames.filter(
      (frame) => frame.arrivalMs >= bargeInStartMs,
    );
    residualFrameCount = residualFrames.length;
    residualAudibleFrameCount = residualFrames.filter(
      (frame) => !frame.silent,
    ).length;
    residualSilentFrameCount = residualFrameCount - residualAudibleFrameCount;
    if (residualFrameCount > 0 && residualAudibleFrameCount === 0) {
      reasons.push(CUTOFF_REASONS.RESIDUAL_SILENCE_ONLY);
    }

    const windowStartMs = Math.min(bargeInStartMs, lastOldFrame.arrivalMs);
    const windowEndMs = Math.max(bargeInStartMs, lastOldFrame.arrivalMs);
    const hasUnattributedInWindow = frames.some(
      (frame) =>
        frame.attribution === null &&
        frame.arrivalMs >= windowStartMs &&
        frame.arrivalMs <= windowEndMs,
    );
    if (hasUnattributedInWindow) {
      reasons.push(CUTOFF_REASONS.UNATTRIBUTED_IN_WINDOW);
    }

    cutoffDelayMs =
      lastOldFrame.arrivalMs + profile.packetizationMs - bargeInStartMs;
  }

  return {
    callIdHash: selector.callIdHash,
    oldPlaybackGeneration: selector.oldPlaybackGeneration,
    newPlaybackGeneration: selector.newPlaybackGeneration,
    precisionMs: profile.packetizationMs,
    determinable: reasons.length === 0,
    reasons,
    bargeInStartMs,
    lastOldFrame,
    firstNewFrame,
    residualFrameCount,
    residualAudibleFrameCount,
    residualSilentFrameCount,
    cutoffDelayMs,
    counts: {
      oldFrameCount: oldFrames.length,
      newFrameCount: newFrames.length,
      otherGenerationFrameCount,
      unattributedFrameCount,
      lostPacketCount: trackStats.lostPacketCount,
      duplicatePacketCount: trackStats.duplicatePacketCount,
      reorderedPacketCount: trackStats.reorderedPacketCount,
    },
  };
}
