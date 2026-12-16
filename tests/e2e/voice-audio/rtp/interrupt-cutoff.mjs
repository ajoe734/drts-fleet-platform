import {
  PCMU_TRACK_PROFILE,
  analyzeTrackPackets,
  unwrapSequenceNumbers,
  validateTrackProfile,
} from "./track-analysis.mjs";
import { ulawToPcm16Le } from "../sip-to-llm-sim/audio-synth.mjs";
import { nat } from "../evidence/format.mjs";

export const INTERRUPT_CUTOFF_REASONS = Object.freeze({
  ASSISTANT_TRACK_PACKET_LOSS_PRESENT: "assistant_track_packet_loss_present",
  ASSISTANT_TRACK_REORDERED: "assistant_track_reordered",
  NO_RESIDUAL_AUDIBLE_FRAMES_OBSERVED: "no_residual_audible_frames_observed",
});

// Matches `evidence/format.mjs`'s STATUSES vocabulary ("pass"/"fail"/"blocked")
// rather than inventing a fourth "rejected" word for the same "cannot trust
// this verdict" meaning.
export const INTERRUPT_CUTOFF_VERDICTS = Object.freeze([
  "pass",
  "fail",
  "blocked",
]);

// Mirrors the decoded-PCM16 silence threshold `track-analysis.mjs` applies to
// its *reconstructed, sequence-ordered* timeline (see its `describeTrackWav`).
// That export only returns track-wide aggregate counts, not a per-packet,
// arrival-ordered audibility flag, so this module decodes each packet's own
// payload directly -- the question here ("did audible assistant output keep
// arriving in real time past the cutoff deadline?") is inherently about
// arrival order, not reconstructed media-timeline order.
const RESIDUAL_SILENCE_RMS_THRESHOLD = 1;

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function mergeProfile(selector) {
  return validateTrackProfile({ ...PCMU_TRACK_PROFILE, ...selector?.profile });
}

function isAudiblePacket(packet) {
  const payload =
    packet.payload instanceof Uint8Array
      ? packet.payload
      : Uint8Array.from(packet.payload);
  const pcm16 = ulawToPcm16Le(payload);
  const sampleCount = pcm16.byteLength / 2;
  const view = new DataView(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
  let energy = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = view.getInt16(i * 2, true);
    energy += sample * sample;
  }
  const rms = Math.sqrt(energy / sampleCount);
  return rms >= RESIDUAL_SILENCE_RMS_THRESHOLD;
}

// First-arrival index for each unique unwrapped sequence number, in arrival
// order -- the same "first arrival wins, duplicates don't recount" rule
// `track-analysis.mjs` documents for its own reconstruction, applied here to
// avoid a late duplicate retransmission of already-old content inflating the
// residual-audible count as if it were newly-arriving audio.
function firstArrivalIndicesInOrder(packets) {
  const unwrapped = unwrapSequenceNumbers(packets);
  const firstIndexBySeq = new Map();
  unwrapped.forEach((seq, index) => {
    if (!firstIndexBySeq.has(seq)) firstIndexBySeq.set(seq, index);
  });
  return [...firstIndexBySeq.values()];
}

/**
 * Measures, from a single assistant/callee-direction PCMU packet array
 * (the per-track shape `track-analysis.mjs`'s `analyzeTrackPackets` already
 * consumes and produces loss/reorder/duplicate counts for) and an
 * externally-supplied barge-in instant, whether audible assistant playback
 * kept arriving past a fixed cutoff deadline after that instant.
 *
 * This does not attribute frames to a playback generation/attempt id and
 * does not derive `bargeInStartMs` from caller VAD evidence itself -- both
 * of those are `playback-cutoff.mjs`'s (`VOICE-E2E-RTP-001-DEV-2`) concern.
 * Here `bargeInStartMs` is a caller-side instant the test fixture already
 * knows, and the only question asked is a fixed-deadline SLA check: did
 * audible output stop within `selector.cutoffDeadlineMs` of that instant.
 */
export function measureInterruptCutoff(assistantPackets, selector) {
  requireValue(
    selector !== null && typeof selector === "object",
    "missing_selector",
  );
  nat(selector.bargeInStartMs, "selector.bargeInStartMs");
  nat(selector.cutoffDeadlineMs, "selector.cutoffDeadlineMs");

  const profile = mergeProfile(selector);
  const trackAnalysis = analyzeTrackPackets(assistantPackets, { profile });

  const bargeInStartMs = selector.bargeInStartMs;
  const windowEndMs = bargeInStartMs + selector.cutoffDeadlineMs;

  let residualFrameCount = 0;
  let residualAfterDeadlineCount = 0;
  let lastResidualArrivalMs = null;
  const residualAfterDeadlineArrivalMs = [];

  for (const index of firstArrivalIndicesInOrder(assistantPackets)) {
    const packet = assistantPackets[index];
    if (packet.arrivalMs < bargeInStartMs) continue;
    if (!isAudiblePacket(packet)) continue;
    lastResidualArrivalMs =
      lastResidualArrivalMs === null
        ? packet.arrivalMs
        : Math.max(lastResidualArrivalMs, packet.arrivalMs);
    if (packet.arrivalMs >= windowEndMs) {
      residualAfterDeadlineCount += 1;
      residualAfterDeadlineArrivalMs.push(packet.arrivalMs);
    } else {
      residualFrameCount += 1;
    }
  }

  const reasons = [];
  if (trackAnalysis.lostPacketCount > 0) {
    reasons.push(INTERRUPT_CUTOFF_REASONS.ASSISTANT_TRACK_PACKET_LOSS_PRESENT);
  }
  if (trackAnalysis.reorderedPacketCount > 0) {
    reasons.push(INTERRUPT_CUTOFF_REASONS.ASSISTANT_TRACK_REORDERED);
  }
  if (residualFrameCount === 0 && residualAfterDeadlineCount === 0) {
    reasons.push(INTERRUPT_CUTOFF_REASONS.NO_RESIDUAL_AUDIBLE_FRAMES_OBSERVED);
  }

  // A capture with evidenced loss or reordering anywhere in the assistant
  // track cannot be trusted to have faithfully captured the critical
  // post-barge-in window either -- the same gap or misordering could just
  // as easily have hidden a real residual leak. Per the acceptance
  // criteria, these scenarios must never be silently reported as "pass".
  const determinable =
    trackAnalysis.lostPacketCount === 0 &&
    trackAnalysis.reorderedPacketCount === 0;

  const verdict = !determinable
    ? "blocked"
    : residualAfterDeadlineCount > 0
      ? "fail"
      : "pass";

  return {
    precisionMs: profile.packetizationMs,
    bargeInStartMs,
    windowEndMs,
    determinable,
    reasons,
    verdict,
    residualFrameCount,
    residualAfterDeadlineCount,
    residualAfterDeadlineArrivalMs,
    lastResidualArrivalMs,
    counts: {
      lostPacketCount: trackAnalysis.lostPacketCount,
      duplicatePacketCount: trackAnalysis.duplicatePacketCount,
      reorderedPacketCount: trackAnalysis.reorderedPacketCount,
    },
  };
}
