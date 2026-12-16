import { measurePlaybackCutoff } from "./playback-cutoff.mjs";
import { nat } from "../evidence/format.mjs";

export const INTERRUPT_CUTOFF_REASONS = Object.freeze({
  PLAYBACK_CUTOFF_NOT_DETERMINABLE: "playback_cutoff_not_determinable",
  NO_OBSERVATION_THROUGH_CUTOFF_DEADLINE:
    "no_callee_observation_through_cutoff_deadline",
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
 * This module adds no RTP parsing, attribution, generation-selection, echo
 * or barge-in-onset logic of its own -- every envelope and consistency
 * check `measurePlaybackCutoff` already performs (canonical PCMU profile,
 * safe-integer non-decreasing `arrivalMs`, real `Uint8Array` payloads, loss/
 * reorder/duplicate/unattributed/silence-only detection, generation
 * attribution) is reused verbatim, so a legitimate new-generation frame is
 * never misclassified as old-generation residual just because it happens to
 * arrive late, and any of `measurePlaybackCutoff`'s own non-determinable
 * reasons propagate here as `blocked`, never silently as `pass`.
 *
 * On top of that, this module adds exactly one more determinability
 * requirement, specific to its own fixed deadline: the capture must
 * actually have been observed for long enough to prove the assistant
 * stopped by the deadline. `measurePlaybackCutoff` only requires *some*
 * callee observation at or after the barge-in; it knows nothing about this
 * module's own, independently-chosen `cutoffDeadlineMs`. A capture whose
 * last callee frame arrives before the deadline window closes cannot
 * distinguish "the assistant genuinely fell silent by the deadline" from
 * "the capture (or the assistant's own RTP stream) simply stopped being
 * observed first" -- both produce the exact same (empty) evidence past that
 * point, so that case is reported `blocked`, never a silent `pass`.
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

  // Safe: capped by `MAX_CUTOFF_DEADLINE_MS` against `measurePlaybackCutoff`'s
  // own `bargeInStartMs` margin (see that constant's own comment above).
  const windowEndMs = cutoffResult.bargeInStartMs + selector.cutoffDeadlineMs;

  // `splitByDirection` inside `measurePlaybackCutoff` already guarantees at
  // least one callee packet reached this point (determinable=true can only
  // follow a successful call), so this array is never empty.
  const lastCalleeArrivalMs = Math.max(
    ...packets
      .filter((packet) => packet.direction === "callee")
      .map((packet) => packet.arrivalMs),
  );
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

  // `bargeInCutoffMs` is `measurePlaybackCutoff`'s own
  // `max(0, lastOldFrame.arrivalMs + packetizationMs - bargeInStartMs)` --
  // the old generation's own last-arriving frame's end time, relative to the
  // barge-in onset, already scoped to the *selected old generation only* (an
  // audible new-generation frame, however late it arrives, never
  // contributes to it). Comparing that directly against `cutoffDeadlineMs`
  // (rather than comparing raw frame `arrivalMs` against `windowEndMs`, as a
  // naive per-frame scan would) is what correctly accounts for the frame's
  // own `precisionMs` duration and never misclassifies a legitimate new
  // generation's own (possibly late) arrival as old-generation leakage.
  const residualAfterDeadline =
    cutoffResult.residualAudibleFrameCount > 0 &&
    cutoffResult.bargeInCutoffMs > selector.cutoffDeadlineMs;
  if (residualAfterDeadline) {
    reasons.push(INTERRUPT_CUTOFF_REASONS.RESIDUAL_AFTER_CUTOFF_DEADLINE);
  }

  return {
    ...shared,
    windowEndMs,
    determinable: true,
    verdict: residualAfterDeadline ? "fail" : "pass",
    reasons,
  };
}
