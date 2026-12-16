import { measurePlaybackCutoff } from "./playback-cutoff.mjs";
import {
  PCMU_TRACK_PROFILE,
  buildTrackWav,
  describeTrackWav,
  reconstructTrackPcm,
  unwrapSequenceNumbers,
} from "./track-analysis.mjs";
import { nat } from "../evidence/format.mjs";

export const INTERRUPT_CUTOFF_REASONS = Object.freeze({
  PLAYBACK_CUTOFF_NOT_DETERMINABLE: "playback_cutoff_not_determinable",
  REORDERED_PACKETS_PRESENT: "reordered_packets_present",
  NO_OBSERVATION_THROUGH_CUTOFF_DEADLINE:
    "no_callee_observation_through_cutoff_deadline",
  STALE_OLD_FRAME_AFTER_NEW_GENERATION_STARTED:
    "stale_old_generation_frame_after_new_generation_started",
  RESIDUAL_AFTER_CUTOFF_DEADLINE:
    "residual_audible_playback_after_cutoff_deadline",
});

// Matches `evidence/format.mjs`'s STATUSES vocabulary ("pass"/"fail"/"blocked")
// rather than inventing a fourth "rejected" word for the same "cannot trust
// this verdict" meaning.
export const INTERRUPT_CUTOFF_VERDICTS = Object.freeze([
  "pass",
  "fail",
  "blocked",
]);

// `measurePlaybackCutoff`'s own accepted `arrivalMs` range already leaves a
// 1_000_000ms margin below `Number.MAX_SAFE_INTEGER` (see its
// `MAX_SAFE_ARRIVAL_MS`) specifically so its own ms arithmetic can never
// overflow. Capping `cutoffDeadlineMs` at that same margin means
// `bargeInStartMs + cutoffDeadlineMs` below can likewise never exceed
// `Number.MAX_SAFE_INTEGER`, for every `bargeInStartMs` that module could
// ever actually return.
const MAX_CUTOFF_DEADLINE_MS = 1_000_000;

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

// Decodes exactly one captured callee frame through the same mu-law -> PCM16
// -> WAV pipeline `measurePlaybackCutoff` already uses for its own silence
// classification (its own `isAudibleFrame`, not itself exported). Reusing the
// same exported primitives here -- rather than guessing from a raw payload
// byte -- keeps "audible" in agreement with what `measurePlaybackCutoff`
// would report for the same bytes. By the time this runs, `measurePlaybackCutoff`
// has already required this module's profile override to equal the
// canonical PCMU contract exactly, so decoding against that same canonical
// `PCMU_TRACK_PROFILE` constant here is safe.
function isAudiblePacket(packet) {
  const reconstruction = reconstructTrackPcm([packet], {
    profile: PCMU_TRACK_PROFILE,
  });
  const wav = buildTrackWav(reconstruction, { profile: PCMU_TRACK_PROFILE });
  return (
    describeTrackWav(wav, { profile: PCMU_TRACK_PROFILE }).silentFrameCount ===
    0
  );
}

// Resolves the callee ("playback") track down to one frame per unwrapped
// sequence number, keeping only each sequence's *first* arrival -- the same
// first-arrival-wins convention `measurePlaybackCutoff` and `track-analysis.mjs`
// already use for their own dedup. Without this, a duplicate (retransmitted)
// arrival of an already-seen sequence can report a later `arrivalMs` than the
// capture's real first-observed coverage, which is exactly what let a
// duplicate-masked tail truncation slip past the deadline-coverage check
// below.
function dedupeCalleeFramesByFirstArrival(packets) {
  const calleePackets = packets.filter(
    (packet) => packet.direction === "callee",
  );
  const unwrappedSeq = unwrapSequenceNumbers(calleePackets);
  const seenSequences = new Set();
  const deduped = [];
  for (let index = 0; index < calleePackets.length; index += 1) {
    const seq = unwrappedSeq[index];
    if (seenSequences.has(seq)) continue;
    seenSequences.add(seq);
    deduped.push(calleePackets[index]);
  }
  return deduped;
}

// True only once a frame actually attributed to the selected *new* playback
// attempt has been observed, and a frame attributed to the selected *old*
// attempt is then observed arriving after it. `calleeFrames` is already in
// first-arrival order (see `dedupeCalleeFramesByFirstArrival`), so this
// reflects real arrival order, including same-millisecond ties exactly as
// the capture itself presented them -- not a sequence- or generation-number
// guess. `measurePlaybackCutoff`'s own `bargeInCutoffMs` only bounds the
// *last*-arriving old frame against the barge-in instant; it has no way to
// flag an old frame that arrives interleaved *after* the new generation has
// already started but still *before* that bound or the fixed deadline, which
// is itself an ordering defect this module's own fixed-deadline question
// does not excuse.
function hasStaleOldFrameAfterNewGenerationStarted(calleeFrames, selector) {
  let newGenerationStarted = false;
  for (const packet of calleeFrames) {
    const attribution = packet.attribution;
    if (!attribution) continue;
    if (
      attribution.playbackGeneration === selector.newPlaybackGeneration &&
      attribution.playbackIdHash === selector.newPlaybackIdHash
    ) {
      newGenerationStarted = true;
      continue;
    }
    if (
      newGenerationStarted &&
      attribution.playbackGeneration === selector.oldPlaybackGeneration &&
      attribution.playbackIdHash === selector.oldPlaybackIdHash
    ) {
      return true;
    }
  }
  return false;
}

// The latest end time (`arrivalMs` + one frame's own playback duration) among
// every *audible* old-generation frame, or `null` if the old generation has
// no audible frame at all. `measurePlaybackCutoff`'s own `bargeInCutoffMs` is
// derived from `lastOldFrame` regardless of whether that specific frame is
// silent -- a trailing silent old frame can report a `bargeInCutoffMs` well
// past the deadline while the old generation's own last *audible* frame
// already ended on time (a false fail), and conversely an old frame's own
// natural one-frame playout can still extend audible leakage past the
// deadline even when it arrived before the caller's barge-in was ever
// observed, which `bargeInCutoffMs`'s own `>= bargeInStartMs` residual filter
// would otherwise miss entirely (a false pass). Scoping this to each frame's
// own decoded audibility and its own end time -- not `bargeInCutoffMs`, and
// not restricted to frames arriving at or after the barge-in -- is what
// actually answers "was the old generation still audibly playing past the
// deadline", independent of either gap.
function lastAudibleOldFrameEndMs(calleeFrames, selector) {
  let lastEndMs = null;
  for (const packet of calleeFrames) {
    const attribution = packet.attribution;
    if (
      !attribution ||
      attribution.playbackGeneration !== selector.oldPlaybackGeneration ||
      attribution.playbackIdHash !== selector.oldPlaybackIdHash
    ) {
      continue;
    }
    if (!isAudiblePacket(packet)) continue;
    const endMs = packet.arrivalMs + PCMU_TRACK_PROFILE.packetizationMs;
    if (lastEndMs === null || endMs > lastEndMs) lastEndMs = endMs;
  }
  return lastEndMs;
}

/**
 * Applies a fixed-deadline SLA check on top of `playback-cutoff.mjs`'s
 * (`VOICE-E2E-RTP-001-DEV-2`) own generation-attributed, caller/assistant
 * dual-track cutoff measurement.
 *
 * `packets` and `selector` are exactly the merged, arrival-ordered
 * caller+callee capture and the old/new playback-attempt selector
 * `measurePlaybackCutoff` already accepts, plus one addition specific to
 * this module: `selector.cutoffDeadlineMs`, the fixed SLA (in ms) the old
 * generation's own residual audible playback must stop within, measured
 * from the caller's own barge-in onset.
 *
 * Every envelope and consistency check `measurePlaybackCutoff` already
 * performs (canonical PCMU profile, safe-integer non-decreasing `arrivalMs`,
 * real `Uint8Array` payloads, loss/reorder/duplicate/unattributed/
 * silence-only detection, generation attribution) is reused verbatim, and
 * any of its own non-determinable reasons propagate here as `blocked`, never
 * silently as `pass`. This module adds exactly three more requirements of
 * its own, each independently necessary because `measurePlaybackCutoff`'s
 * own output does not -- and, as a shared, already-merged interface, must
 * not be made to -- expose them:
 *
 * - a reordered callee or caller arrival (`counts.reorderedPacketCount` /
 *   `counts.callerReorderedPacketCount`) undermines trusting *any* arrival
 *   order this module's own deadline arithmetic depends on, so it is
 *   reported `blocked`, not silently folded into a `pass`.
 * - the capture must actually have been observed for long enough to prove
 *   the assistant stopped by the deadline (deduped by first arrival -- see
 *   `dedupeCalleeFramesByFirstArrival` -- so a duplicate retransmission can
 *   never stand in for real coverage); otherwise this is reported `blocked`.
 * - an old-generation frame observed arriving after the new generation has
 *   already started, or an old-generation frame whose own decoded-audible
 *   playback extends past the deadline window regardless of its arrival
 *   relative to the barge-in instant, each independently fail this module's
 *   own cutoff question even when neither is visible from
 *   `measurePlaybackCutoff`'s own `bargeInCutoffMs` alone.
 */
export function measureInterruptCutoff(packets, selector) {
  requireValue(
    selector !== null && typeof selector === "object",
    "missing_selector",
  );
  nat(selector.cutoffDeadlineMs, "selector.cutoffDeadlineMs");
  requireValue(
    selector.cutoffDeadlineMs <= MAX_CUTOFF_DEADLINE_MS,
    "cutoff_deadline_too_large",
  );

  const cutoffResult = measurePlaybackCutoff(packets, selector, {
    profile: selector.profile,
  });

  const reasons = [...cutoffResult.reasons];
  const shared = {
    callIdHash: cutoffResult.callIdHash,
    oldPlaybackGeneration: cutoffResult.oldPlaybackGeneration,
    oldPlaybackIdHash: cutoffResult.oldPlaybackIdHash,
    newPlaybackGeneration: cutoffResult.newPlaybackGeneration,
    newPlaybackIdHash: cutoffResult.newPlaybackIdHash,
    precisionMs: cutoffResult.precisionMs,
    cutoffDeadlineMs: selector.cutoffDeadlineMs,
    bargeInStartMs: cutoffResult.bargeInStartMs,
    bargeInCutoffMs: cutoffResult.bargeInCutoffMs,
    residualFrameCount: cutoffResult.residualFrameCount,
    residualAudibleFrameCount: cutoffResult.residualAudibleFrameCount,
    residualSilentFrameCount: cutoffResult.residualSilentFrameCount,
    counts: cutoffResult.counts,
  };

  if (!cutoffResult.determinable) {
    reasons.push(INTERRUPT_CUTOFF_REASONS.PLAYBACK_CUTOFF_NOT_DETERMINABLE);
    return {
      ...shared,
      windowEndMs: null,
      determinable: false,
      verdict: "blocked",
      reasons,
    };
  }

  if (
    cutoffResult.counts.reorderedPacketCount > 0 ||
    cutoffResult.counts.callerReorderedPacketCount > 0
  ) {
    reasons.push(INTERRUPT_CUTOFF_REASONS.REORDERED_PACKETS_PRESENT);
    return {
      ...shared,
      windowEndMs: null,
      determinable: false,
      verdict: "blocked",
      reasons,
    };
  }

  // Safe: capped by `MAX_CUTOFF_DEADLINE_MS` against `measurePlaybackCutoff`'s
  // own `bargeInStartMs` margin (see that constant's own comment above).
  const windowEndMs = cutoffResult.bargeInStartMs + selector.cutoffDeadlineMs;

  const calleeFrames = dedupeCalleeFramesByFirstArrival(packets);
  // Non-empty: `splitByDirection` inside `measurePlaybackCutoff` already
  // guarantees at least one callee packet reached this point
  // (`determinable: true` can only follow a successful call), and dedup only
  // ever removes duplicate-sequence arrivals, never every arrival.
  const lastCalleeArrivalMs = calleeFrames[calleeFrames.length - 1].arrivalMs;
  const coveredThroughDeadline =
    lastCalleeArrivalMs + cutoffResult.precisionMs >= windowEndMs;

  if (!coveredThroughDeadline) {
    reasons.push(
      INTERRUPT_CUTOFF_REASONS.NO_OBSERVATION_THROUGH_CUTOFF_DEADLINE,
    );
    return {
      ...shared,
      windowEndMs,
      determinable: false,
      verdict: "blocked",
      reasons,
    };
  }

  const staleOldAfterNew = hasStaleOldFrameAfterNewGenerationStarted(
    calleeFrames,
    selector,
  );
  if (staleOldAfterNew) {
    reasons.push(
      INTERRUPT_CUTOFF_REASONS.STALE_OLD_FRAME_AFTER_NEW_GENERATION_STARTED,
    );
  }

  const lastAudibleOldEndMs = lastAudibleOldFrameEndMs(calleeFrames, selector);
  const residualAfterDeadline =
    lastAudibleOldEndMs !== null && lastAudibleOldEndMs > windowEndMs;
  if (residualAfterDeadline) {
    reasons.push(INTERRUPT_CUTOFF_REASONS.RESIDUAL_AFTER_CUTOFF_DEADLINE);
  }

  return {
    ...shared,
    windowEndMs,
    determinable: true,
    verdict: staleOldAfterNew || residualAfterDeadline ? "fail" : "pass",
    reasons,
  };
}
