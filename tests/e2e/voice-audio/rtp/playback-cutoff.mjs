import {
  PCMU_TRACK_PROFILE,
  analyzeTrackPackets,
  buildTrackWav,
  describeTrackWav,
  reconstructTrackPcm,
  unwrapSequenceNumbers,
  validateTrackProfile,
} from "./track-analysis.mjs";

export const CUTOFF_REASONS = Object.freeze({
  NO_CALLER_BARGE_IN_OBSERVED: "no_caller_barge_in_observed",
  NO_NEW_GENERATION_FRAMES: "no_new_generation_frames_observed",
  NO_OLD_GENERATION_FRAMES: "no_old_generation_frames_observed",
  RESIDUAL_SILENCE_ONLY: "residual_frames_are_silence_only",
  UNATTRIBUTED_IN_WINDOW: "unattributed_frames_in_window",
  OTHER_PLAYBACK_PRESENT: "other_playback_frames_present",
  OLD_GENERATION_SILENT_ONLY: "old_generation_silent_only",
  NEW_GENERATION_SILENT_ONLY: "new_generation_silent_only",
  PACKET_LOSS_PRESENT: "packet_loss_present",
});

const ROLES = Object.freeze(["caller", "callee"]);

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function isPositiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

// This module's silence-byte and precision assumptions only hold for the
// canonical PCMU 8 kHz / 20 ms contract, so -- unlike `track-analysis.mjs`'s
// own generic `mergeProfile`, which only requires internal consistency --
// any override here must match the canonical profile exactly; a
// structurally-consistent but different profile (e.g. PT8 at 16 kHz/10 ms)
// is rejected rather than silently measured against the wrong contract.
function mergeProfile(options) {
  const profile = validateTrackProfile({
    ...PCMU_TRACK_PROFILE,
    ...options?.profile,
  });
  requireValue(
    profile.payloadType === PCMU_TRACK_PROFILE.payloadType &&
      profile.sampleRateHz === PCMU_TRACK_PROFILE.sampleRateHz &&
      profile.channels === PCMU_TRACK_PROFILE.channels &&
      profile.packetizationMs === PCMU_TRACK_PROFILE.packetizationMs &&
      profile.samplesPerPacket === PCMU_TRACK_PROFILE.samplesPerPacket,
    "unsupported_profile_override",
  );
  return profile;
}

// `selector` names the exact playback attempt on each side of the barge-in,
// not just a generation number -- a generation may legitimately be
// re-presented under more than one `playbackIdHash` (e.g. a retried
// confirmation readback), so the measurement must pin down which specific
// attempt is "old" and which is "new", not merely "generation 1" and
// "generation 2".
function validateSelector(selector) {
  requireValue(selector && typeof selector === "object", "invalid_selector");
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
  requireValue(isNonEmptyString(selector.oldPlaybackIdHash), "invalid_selector");
  requireValue(isNonEmptyString(selector.newPlaybackIdHash), "invalid_selector");
  requireValue(
    selector.oldPlaybackIdHash !== selector.newPlaybackIdHash,
    "invalid_selector",
  );
  return selector;
}

// `arrivalMs` must be an actual finite, non-negative number -- not `null`
// (which would otherwise sail through `>=` comparisons as `0`) and not a
// numeric string (which would otherwise sail through `+`/`-` arithmetic via
// implicit coercion, corrupting every downstream millisecond computation).
function requireValidArrivalTimes(packets) {
  for (let index = 0; index < packets.length; index += 1) {
    const arrivalMs = packets[index].arrivalMs;
    requireValue(
      typeof arrivalMs === "number" &&
        Number.isFinite(arrivalMs) &&
        arrivalMs >= 0,
      "invalid_arrival_time",
    );
    if (index > 0) {
      requireValue(
        arrivalMs >= packets[index - 1].arrivalMs,
        "arrival_times_must_be_non_decreasing",
      );
    }
  }
}

// `attribution` is an explicit per-packet tag supplied by the capture, never
// inferred from `ssrc` -- a single assistant-leg SSRC carries every playback
// generation in sequence, so the SSRC alone cannot distinguish them.
function validateCalleeAttribution(attribution, selector) {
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

// Decodes exactly one captured frame through the same mu-law -> PCM16 -> WAV
// pipeline `track-analysis.mjs` already uses for its own aggregate silence
// counts, so "audible" here always agrees with what `describeTrackWav` would
// report for the same bytes -- never a raw byte-equality guess against a
// single literal silence code (which misses near-silent codes such as
// `0x7f`, and would call an all-`0xff` generation "audible" if any other
// byte happened to appear).
function isAudibleFrame(packet, profile) {
  const reconstruction = reconstructTrackPcm([packet], { profile });
  const wav = buildTrackWav(reconstruction, { profile });
  return describeTrackWav(wav, { profile }).silentFrameCount === 0;
}

// Splits the merged, arrival-ordered capture into its two single-SSRC
// directional tracks, the same `direction` contract `analyzeBidirectionalCall`
// uses. Any value besides the two declared roles is rejected, and both
// roles must contribute at least one observed frame -- a direction with zero
// packets is a capture defect, not "no barge-in evidence" (that distinction
// is reasons-based and applies only to the *content* of an otherwise
// present caller track; see `CUTOFF_REASONS.NO_CALLER_BARGE_IN_OBSERVED`).
function splitByDirection(packets) {
  const byRole = new Map(ROLES.map((role) => [role, []]));
  for (const packet of packets) {
    const bucket = byRole.get(packet.direction);
    requireValue(
      bucket !== undefined,
      `unknown_source_direction:${packet.direction}`,
    );
    bucket.push(packet);
  }
  for (const role of ROLES) {
    requireValue(byRole.get(role).length > 0, `empty_track:${role}`);
  }
  return byRole;
}

/**
 * Measures how much of a previous playback generation's audio was still
 * being emitted after the caller's own barge-in speech was actually
 * observed, using the explicit per-packet `attribution` already carried
 * alongside each assistant-leg ("callee") RTP record (never derived from
 * `ssrc`, `sequenceNumber` or `timestamp` alone) together with the caller
 * ("caller") leg of the same call.
 *
 * `packets` is a single merged, arrival-ordered capture of both directions
 * of one call, in the same per-record shape `analyzeBidirectionalCall`
 * accepts (`direction`, `ssrc`, `payloadType`, `sequenceNumber`,
 * `timestamp`, `arrivalMs`, `payload`), with one addition: every "callee"
 * record carries `attribution`, either `null` (observed, but no playback
 * identity could be attached to that frame) or
 * `{ callIdHash, playbackIdHash, playbackGeneration }`. "caller" records
 * must carry no `attribution` at all -- the caller leg is never itself a
 * playback.
 *
 * The caller's own first audible frame, not the callee's first new-
 * generation frame, is what actually defines "the barge-in happened" (the
 * production route only clears its output fence and starts a new
 * generation in reaction to a detected, non-echo caller speech onset -- see
 * `apps/voice-media-worker/src/server/native-voice-route.ts`'s
 * `handleBargeIn()` call site). A capture with no audible caller frame at
 * all cannot support a cutoff claim, no matter what the callee track shows.
 *
 * `selector` declares which call and which two specific playback attempts
 * (not just generations -- a generation may be re-presented under more
 * than one `playbackIdHash`, e.g. a retried confirmation readback) this
 * call is measuring; a single capture may contain other playback attempts
 * (chained barge-ins, retries within either target generation) which are
 * reported but do not participate in the cutoff arithmetic.
 *
 * Returns computed arrival-clock and media-clock evidence plus an explicit
 * list of reasons that bound confidence or block a field entirely. A field
 * is only ever `null` when there is no observed evidence to compute it from
 * -- this function never fabricates a "clean cutoff" result for silence-only
 * or unattributed evidence, and never claims a cutoff without an actual
 * observed caller barge-in.
 */
export function measurePlaybackCutoff(packets, selector, options = {}) {
  const profile = mergeProfile(options);
  validateSelector(selector);
  requireValue(Array.isArray(packets), "invalid_packets");
  requireValidArrivalTimes(packets);

  const byRole = splitByDirection(packets);
  const callerPackets = byRole.get("caller");
  const calleePackets = byRole.get("callee");

  for (const packet of callerPackets) {
    requireValue(
      packet.attribution === null || packet.attribution === undefined,
      "unexpected_caller_attribution",
    );
  }

  // Reuses the existing single-SSRC structural/consistency validation
  // (payload shape, timestamp-vs-sequence agreement, SSRC, arrival
  // monotonicity) and loss/duplicate/reorder stats, independently per
  // direction -- this module adds no RTP parsing of its own.
  const trackStats = {
    caller: analyzeTrackPackets(callerPackets, { profile }),
    callee: analyzeTrackPackets(calleePackets, { profile }),
  };
  // A shared SSRC across directions means the two "sides" are not isolated
  // sources (the same defect `analyzeBidirectionalCall` guards against).
  requireValue(
    trackStats.caller.ssrc !== trackStats.callee.ssrc,
    "cross_direction_ssrc_reuse",
  );

  const unwrappedSeq = unwrapSequenceNumbers(calleePackets);
  const baseSeq = unwrappedSeq[0];
  const baseTimestamp = calleePackets[0].timestamp;

  const firstArrivalIndexBySeq = new Map();
  for (let index = 0; index < calleePackets.length; index += 1) {
    const seq = unwrappedSeq[index];
    const existingIndex = firstArrivalIndexBySeq.get(seq);
    if (existingIndex === undefined) {
      firstArrivalIndexBySeq.set(seq, index);
      continue;
    }
    requireValue(
      sameAttribution(
        validateCalleeAttribution(
          calleePackets[existingIndex].attribution,
          selector,
        ),
        validateCalleeAttribution(calleePackets[index].attribution, selector),
      ),
      "conflicting_attribution_for_duplicate_sequence",
    );
  }

  // A `playbackIdHash`, once observed, must always report the same
  // generation -- but the reverse is not required: one generation may be
  // re-presented under more than one `playbackIdHash` (a retried readback),
  // so that is not treated as a contradiction.
  const generationByPlaybackId = new Map();
  const frames = [...firstArrivalIndexBySeq.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([seq, index]) => {
      const packet = calleePackets[index];
      const attribution = validateCalleeAttribution(
        packet.attribution,
        selector,
      );
      if (attribution) {
        const { playbackIdHash, playbackGeneration } = attribution;
        const knownGeneration = generationByPlaybackId.get(playbackIdHash);
        requireValue(
          knownGeneration === undefined || knownGeneration === playbackGeneration,
          "inconsistent_generation_for_playback_id",
        );
        generationByPlaybackId.set(playbackIdHash, playbackGeneration);
      }
      const mediaTimestampTicks =
        baseTimestamp + (seq - baseSeq) * profile.samplesPerPacket;
      return {
        sequence: seq,
        arrivalMs: packet.arrivalMs,
        mediaTimestampTicks,
        mediaTimeMs: (mediaTimestampTicks / profile.sampleRateHz) * 1000,
        silent: !isAudibleFrame(packet, profile),
        attribution,
      };
    });

  const isOldFrame = (frame) =>
    frame.attribution?.playbackGeneration === selector.oldPlaybackGeneration &&
    frame.attribution?.playbackIdHash === selector.oldPlaybackIdHash;
  const isNewFrame = (frame) =>
    frame.attribution?.playbackGeneration === selector.newPlaybackGeneration &&
    frame.attribution?.playbackIdHash === selector.newPlaybackIdHash;

  const oldFrames = frames.filter(isOldFrame);
  const newFrames = frames.filter(isNewFrame);
  // Any attributed frame that is neither of the two selected attempts --
  // a genuinely different (chained) generation, or a different playback
  // attempt (retry) within either selected generation.
  const otherPlaybackFrameCount = frames.filter(
    (frame) => frame.attribution !== null && !isOldFrame(frame) && !isNewFrame(frame),
  ).length;
  const unattributedFrameCount = frames.filter(
    (frame) => frame.attribution === null,
  ).length;

  const reasons = [];
  if (otherPlaybackFrameCount > 0) {
    reasons.push(CUTOFF_REASONS.OTHER_PLAYBACK_PRESENT);
  }
  if (trackStats.caller.lostPacketCount > 0 || trackStats.callee.lostPacketCount > 0) {
    reasons.push(CUTOFF_REASONS.PACKET_LOSS_PRESENT);
  }

  // Endpoints are picked by arrival-time extreme, not by media-sequence
  // extreme: a reordered frame can have the highest/lowest sequence number
  // in its generation while arriving earlier/later than that; the question
  // this module answers ("when did we last/first actually receive this
  // generation's audio") is about arrival, not media order.
  const lastOldFrame =
    oldFrames.length === 0
      ? null
      : oldFrames.reduce((latest, frame) =>
          frame.arrivalMs > latest.arrivalMs ? frame : latest,
        );
  const firstNewFrame =
    newFrames.length === 0
      ? null
      : newFrames.reduce((earliest, frame) =>
          frame.arrivalMs < earliest.arrivalMs ? frame : earliest,
        );

  if (!firstNewFrame) reasons.push(CUTOFF_REASONS.NO_NEW_GENERATION_FRAMES);
  if (!lastOldFrame) reasons.push(CUTOFF_REASONS.NO_OLD_GENERATION_FRAMES);
  // An entirely-silent generation (decoded, not a raw byte guess) cannot be
  // shown to have ever actually played or actually ended -- it is
  // indistinguishable from a gap in attribution.
  if (oldFrames.length > 0 && oldFrames.every((frame) => frame.silent)) {
    reasons.push(CUTOFF_REASONS.OLD_GENERATION_SILENT_ONLY);
  }
  if (newFrames.length > 0 && newFrames.every((frame) => frame.silent)) {
    reasons.push(CUTOFF_REASONS.NEW_GENERATION_SILENT_ONLY);
  }

  const callerAudibleFlags = callerPackets.map((packet) =>
    isAudibleFrame(packet, profile),
  );
  const firstCallerAudibleIndex = callerAudibleFlags.findIndex(Boolean);
  const bargeInStartMs =
    firstCallerAudibleIndex === -1
      ? null
      : callerPackets[firstCallerAudibleIndex].arrivalMs;
  if (bargeInStartMs === null) {
    reasons.push(CUTOFF_REASONS.NO_CALLER_BARGE_IN_OBSERVED);
  }

  let residualFrameCount = null;
  let residualAudibleFrameCount = null;
  let residualSilentFrameCount = null;
  let cutoffDelayMs = null;
  let bargeInCutoffMs = null;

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

    // The unattributed-gap check covers the full remainder of the observed
    // capture, not just the span between the two anchors -- an unattributed
    // frame arriving after both anchors could still be an unidentified
    // tail of old-generation audio, and a narrower window would miss it.
    const windowStartMs = Math.min(bargeInStartMs, lastOldFrame.arrivalMs);
    const windowEndMs = Math.max(...frames.map((frame) => frame.arrivalMs));
    const hasUnattributedInWindow = frames.some(
      (frame) =>
        frame.attribution === null &&
        frame.arrivalMs >= windowStartMs &&
        frame.arrivalMs <= windowEndMs,
    );
    if (hasUnattributedInWindow) {
      reasons.push(CUTOFF_REASONS.UNATTRIBUTED_IN_WINDOW);
    }

    // Signed: negative means the old generation had already stopped
    // arriving before the caller's barge-in was even observed. Kept
    // alongside the non-negative `bargeInCutoffMs` (the shape the evidence
    // contract's `media.bargeInCutoffMs` -- a `nat` -- can actually accept)
    // rather than silently clamping the only reported delay value.
    cutoffDelayMs =
      lastOldFrame.arrivalMs + profile.packetizationMs - bargeInStartMs;
    bargeInCutoffMs = Math.max(0, cutoffDelayMs);
  }

  return {
    callIdHash: selector.callIdHash,
    oldPlaybackGeneration: selector.oldPlaybackGeneration,
    oldPlaybackIdHash: selector.oldPlaybackIdHash,
    newPlaybackGeneration: selector.newPlaybackGeneration,
    newPlaybackIdHash: selector.newPlaybackIdHash,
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
    bargeInCutoffMs,
    counts: {
      oldFrameCount: oldFrames.length,
      newFrameCount: newFrames.length,
      otherPlaybackFrameCount,
      unattributedFrameCount,
      callerAudibleFrameCount: callerAudibleFlags.filter(Boolean).length,
      lostPacketCount: trackStats.callee.lostPacketCount,
      duplicatePacketCount: trackStats.callee.duplicatePacketCount,
      reorderedPacketCount: trackStats.callee.reorderedPacketCount,
      callerLostPacketCount: trackStats.caller.lostPacketCount,
      callerDuplicatePacketCount: trackStats.caller.duplicatePacketCount,
      callerReorderedPacketCount: trackStats.caller.reorderedPacketCount,
    },
  };
}
