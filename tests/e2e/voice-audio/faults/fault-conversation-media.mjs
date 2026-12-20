import { Buffer } from "node:buffer";
import {
  isRtpDigest,
  verifyBidirectionalRtpCapture,
} from "./fault-media-evidence.mjs";
import {
  CUTOFF_REASONS,
  measurePlaybackCutoff,
} from "../rtp/playback-cutoff.mjs";
import {
  buildTrackWav,
  describeTrackWav,
  reconstructTrackPcm,
  unwrapSequenceNumbers,
} from "../rtp/track-analysis.mjs";

export const CONVERSATION_MEDIA_FAULT_KINDS = Object.freeze([
  "barge_in",
  "echo",
]);

const MAX_SAFE_ARRIVAL_MS = Number.MAX_SAFE_INTEGER - 1_000_000;
const ECHO_HISTORY_RETENTION_MS = 3_000;

const RECOVERY_ONLY_CUTOFF_REASONS = new Set([
  CUTOFF_REASONS.NO_NEW_GENERATION_FRAMES,
  CUTOFF_REASONS.NEW_GENERATION_SILENT_ONLY,
]);

const nat = (value) => Number.isSafeInteger(value) && value >= 0;
const positive = (value) => nat(value) && value > 0;
const plainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function isConversationMediaFault(kind) {
  return CONVERSATION_MEDIA_FAULT_KINDS.includes(kind);
}

function freezeDeep(value) {
  if (value === null || typeof value !== "object") return value;
  for (const key of Object.keys(value)) {
    freezeDeep(value[key]);
  }
  return Object.freeze(value);
}

function isAudibleFrame(packet, profile) {
  const reconstruction = reconstructTrackPcm([packet], { profile });
  const wav = buildTrackWav(reconstruction, { profile });
  return describeTrackWav(wav, { profile }).silentFrameCount === 0;
}

function payloadHex(packet) {
  return Buffer.from(
    packet.payload.buffer,
    packet.payload.byteOffset,
    packet.payload.byteLength,
  ).toString("hex");
}

function dedupWrappedEntries(wrappedEntries, onDuplicate) {
  const firstArrivalBySeq = new Map();
  const uniqueEntries = [];
  for (const entry of wrappedEntries) {
    const existing = firstArrivalBySeq.get(entry.seq);
    if (existing !== undefined) {
      onDuplicate?.(existing.packet, entry.packet);
      continue;
    }
    firstArrivalBySeq.set(entry.seq, entry);
    uniqueEntries.push(entry);
  }
  return { uniqueEntries, firstArrivalBySeq };
}

function extractUniqueEntries(packets, onDuplicate) {
  const unwrappedSeqs = unwrapSequenceNumbers(packets);
  const wrappedEntries = packets.map((packet, index) => ({
    packet,
    seq: unwrappedSeqs[index],
    arrivalMs: packet.arrivalMs,
  }));
  return dedupWrappedEntries(wrappedEntries, onDuplicate);
}

function isMonotonicPlaybackSequence(orderedEntries) {
  let maxGen = 0;
  let currentPlaybackId = null;
  const retiredPlaybackIds = new Set();
  for (const entry of orderedEntries) {
    const { playbackIdHash, playbackGeneration } = entry.packet.attribution;
    if (playbackGeneration < maxGen) return false;
    if (currentPlaybackId !== null && playbackIdHash !== currentPlaybackId) {
      if (retiredPlaybackIds.has(playbackIdHash)) return false;
      retiredPlaybackIds.add(currentPlaybackId);
    }
    maxGen = playbackGeneration;
    currentPlaybackId = playbackIdHash;
  }
  return true;
}

function hasPlaybackProgressionViolation(entries) {
  if (!isMonotonicPlaybackSequence(entries)) return true;
  const bySeq = [...entries].sort((a, b) => a.seq - b.seq);
  return !isMonotonicPlaybackSequence(bySeq);
}

function resolveEchoReference(entry, calleeEntries, trigger) {
  const { referencePlaybackIdHash, referencePlaybackGeneration } =
    entry.packet.speech;
  if (referencePlaybackIdHash !== undefined) {
    return {
      playbackIdHash: referencePlaybackIdHash,
      playbackGeneration: referencePlaybackGeneration,
    };
  }
  const calleeUpToEntry = calleeEntries.filter(
    (c) => c.arrivalMs <= entry.arrivalMs && c.packet.attribution,
  );
  const allDistinct = new Map();
  for (const c of calleeUpToEntry) {
    const { playbackIdHash, playbackGeneration } = c.packet.attribution;
    allDistinct.set(`${playbackGeneration}:${playbackIdHash}`, {
      playbackIdHash,
      playbackGeneration,
    });
  }
  if (allDistinct.size === 1) return [...allDistinct.values()][0];
  const triggerDistinct = new Map();
  for (const c of calleeUpToEntry) {
    const { playbackIdHash, playbackGeneration } = c.packet.attribution;
    if (playbackGeneration >= trigger.playbackGeneration) {
      triggerDistinct.set(`${playbackGeneration}:${playbackIdHash}`, {
        playbackIdHash,
        playbackGeneration,
      });
    }
  }
  if (triggerDistinct.size === 1) return [...triggerDistinct.values()][0];
  return null;
}

function hasEchoAudioContradiction(
  callerEntries,
  calleeEntries,
  trigger,
  profile,
) {
  const audibleCallee = calleeEntries
    .filter((c) => c.packet.attribution && isAudibleFrame(c.packet, profile))
    .map((c) => ({ ...c, hex: payloadHex(c.packet) }));

  // Rule 2A: same payload, opposite speechCandidate
  const candidateByHex = new Map();
  const checkedItems = [];
  for (const entry of callerEntries) {
    const speech = entry.packet.speech;
    const hex = payloadHex(entry.packet);
    const knownCandidate = candidateByHex.get(hex);
    if (
      knownCandidate !== undefined &&
      knownCandidate !== speech.speechCandidate
    ) {
      return true;
    }
    candidateByHex.set(hex, speech.speechCandidate);

    if (speech.echoChecked) {
      const ref = resolveEchoReference(entry, calleeEntries, trigger);
      // Rule 2B: verbatim audible callee payload claimed echoChecked && !likelyEcho
      if (!speech.likelyEcho) {
        const matchesCallee = audibleCallee.some(
          (c) =>
            c.arrivalMs <= entry.arrivalMs &&
            c.hex === hex &&
            ((ref !== null &&
              samePlayback(
                c.packet.attribution,
                ref.playbackIdHash,
                ref.playbackGeneration,
              )) ||
              entry.arrivalMs - c.arrivalMs <= ECHO_HISTORY_RETENTION_MS),
        );
        if (matchesCallee) return true;
      }
      checkedItems.push({ entry, hex, ref, likelyEcho: speech.likelyEcho });
    }
  }

  // Rule 2C: same payload, opposite likelyEcho among echoChecked caller frames
  for (let i = 0; i < checkedItems.length; i += 1) {
    const a = checkedItems[i];
    for (let j = i + 1; j < checkedItems.length; j += 1) {
      const b = checkedItems[j];
      if (a.hex !== b.hex || a.likelyEcho === b.likelyEcho) continue;
      const echoItem = a.likelyEcho ? a : b;
      const nonEchoItem = a.likelyEcho ? b : a;
      const sameRef =
        echoItem.ref !== null &&
        nonEchoItem.ref !== null &&
        echoItem.ref.playbackIdHash === nonEchoItem.ref.playbackIdHash &&
        echoItem.ref.playbackGeneration === nonEchoItem.ref.playbackGeneration;
      if (echoItem.entry.arrivalMs <= nonEchoItem.entry.arrivalMs) {
        if (
          sameRef ||
          nonEchoItem.entry.arrivalMs - echoItem.entry.arrivalMs <=
            ECHO_HISTORY_RETENTION_MS
        ) {
          return true;
        }
      } else if (sameRef) {
        const hadNewCalleeBetween = audibleCallee.some(
          (c) =>
            c.arrivalMs > nonEchoItem.entry.arrivalMs &&
            c.arrivalMs <= echoItem.entry.arrivalMs &&
            samePlayback(
              c.packet.attribution,
              echoItem.ref.playbackIdHash,
              echoItem.ref.playbackGeneration,
            ),
        );
        if (!hadNewCalleeBetween) return true;
      }
    }
  }
  return false;
}

function isValidNewPlayback(idHash, generation, oldIdHash, oldGeneration) {
  return (
    isRtpDigest(idHash) &&
    idHash !== oldIdHash &&
    positive(generation) &&
    generation > oldGeneration
  );
}

function hasValidSpeechEchoShape(speech) {
  return (
    (!speech.likelyEcho || speech.echoChecked) &&
    (!speech.echoChecked || speech.speechCandidate)
  );
}

function validateSpeechObject(speech) {
  if (!plainObject(speech))
    return { ok: false, reason: "invalid_caller_speech_evidence" };
  if (
    typeof speech.speechCandidate !== "boolean" ||
    typeof speech.likelyEcho !== "boolean" ||
    typeof speech.echoChecked !== "boolean" ||
    !hasValidSpeechEchoShape(speech)
  ) {
    return { ok: false, reason: "invalid_caller_speech_evidence" };
  }
  const hasRefId =
    Object.hasOwn(speech, "referencePlaybackIdHash") &&
    speech.referencePlaybackIdHash !== undefined;
  const hasRefGen =
    Object.hasOwn(speech, "referencePlaybackGeneration") &&
    speech.referencePlaybackGeneration !== undefined;
  if (hasRefId !== hasRefGen) {
    return { ok: false, reason: "invalid_caller_speech_evidence" };
  }
  if (
    hasRefId &&
    (!isRtpDigest(speech.referencePlaybackIdHash) ||
      !positive(speech.referencePlaybackGeneration) ||
      !speech.echoChecked)
  ) {
    return { ok: false, reason: "invalid_caller_speech_evidence" };
  }
  return { ok: true };
}

function sameSpeechEvidence(a, b) {
  return (
    a.speechCandidate === b.speechCandidate &&
    a.likelyEcho === b.likelyEcho &&
    a.echoChecked === b.echoChecked &&
    a.referencePlaybackIdHash === b.referencePlaybackIdHash &&
    a.referencePlaybackGeneration === b.referencePlaybackGeneration
  );
}

function sameAttribution(a, b) {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return (
    a.callIdHash === b.callIdHash &&
    a.playbackIdHash === b.playbackIdHash &&
    a.playbackGeneration === b.playbackGeneration
  );
}

function samePlayback(attribution, playbackIdHash, playbackGeneration) {
  return (
    attribution !== null &&
    attribution.playbackIdHash === playbackIdHash &&
    attribution.playbackGeneration === playbackGeneration
  );
}

function hasStaleOldAfterNew(calleeEntries, selector) {
  let newStarted = false;
  for (const entry of calleeEntries) {
    const attr = entry.packet.attribution;
    if (!attr) continue;
    if (
      samePlayback(
        attr,
        selector.newPlaybackIdHash,
        selector.newPlaybackGeneration,
      )
    ) {
      newStarted = true;
      continue;
    }
    if (
      newStarted &&
      samePlayback(
        attr,
        selector.oldPlaybackIdHash,
        selector.oldPlaybackGeneration,
      )
    ) {
      return true;
    }
  }
  return false;
}

function maxSeqBefore(entries, cutoffMs, inclusive) {
  let maxSeq = -Infinity;
  for (const entry of entries) {
    const matches = inclusive
      ? entry.arrivalMs <= cutoffMs
      : entry.arrivalMs < cutoffMs;
    if (matches && entry.seq > maxSeq) maxSeq = entry.seq;
  }
  return maxSeq;
}

function makeFail(
  stage,
  reason,
  faultVerified = false,
  missingObservations = [],
  measured = null,
) {
  return freezeDeep({
    ok: false,
    faultVerified,
    recoveryVerified: false,
    stage,
    reason,
    missingObservations: [...new Set(missingObservations)],
    measured,
  });
}

function missingObservationsForCutoffError(errorMessage) {
  switch (errorMessage) {
    case "invalid_caller_speech_evidence":
      return ["caller_vad_echo_observations"];
    case "malformed_attribution":
      return ["callee_playback_attribution"];
    default:
      return [];
  }
}

function assessBargeInMedia({
  trigger,
  fault,
  recovery,
  capture,
  verified,
  activeWindowStartMs,
  nowMs,
  dispatchedAtMs,
}) {
  const profile = verified.bidirectional.profile;
  const calleePackets = verified.byDirection.callee;
  const callerPackets = verified.byDirection.caller;

  if (fault.assistantPlaying !== true || fault.outputCleared !== true) {
    return makeFail("fault", "contradictory_fault_observation");
  }

  const hasFaultNewId = Object.hasOwn(fault, "newPlaybackIdHash");
  const hasFaultNewGen = Object.hasOwn(fault, "newPlaybackGeneration");
  if (hasFaultNewId !== hasFaultNewGen) {
    return makeFail("fault", "contradictory_fault_observation");
  }
  if (
    hasFaultNewId &&
    !isValidNewPlayback(
      fault.newPlaybackIdHash,
      fault.newPlaybackGeneration,
      trigger.playbackIdHash,
      trigger.playbackGeneration,
    )
  ) {
    return makeFail("fault", "contradictory_fault_observation");
  }

  const hasRecoveryObj = plainObject(recovery);
  const hasRecoveryNewId =
    hasRecoveryObj && Object.hasOwn(recovery, "playbackIdHash");
  const hasRecoveryNewGen =
    hasRecoveryObj && Object.hasOwn(recovery, "playbackGeneration");
  const recoveryHasValidNewPlayback =
    hasRecoveryNewId &&
    hasRecoveryNewGen &&
    isValidNewPlayback(
      recovery.playbackIdHash,
      recovery.playbackGeneration,
      trigger.playbackIdHash,
      trigger.playbackGeneration,
    );

  if (hasFaultNewId && (hasRecoveryNewId || hasRecoveryNewGen)) {
    if (
      recovery.playbackIdHash !== fault.newPlaybackIdHash ||
      recovery.playbackGeneration !== fault.newPlaybackGeneration
    ) {
      return makeFail("fault", "contradictory_fault_observation");
    }
  }

  let selectorNewIdHash = null;
  let selectorNewGeneration = null;
  const explicitRecoverySelector = recoveryHasValidNewPlayback;
  if (recoveryHasValidNewPlayback) {
    selectorNewIdHash = recovery.playbackIdHash;
    selectorNewGeneration = recovery.playbackGeneration;
  } else if (hasFaultNewId) {
    selectorNewIdHash = fault.newPlaybackIdHash;
    selectorNewGeneration = fault.newPlaybackGeneration;
  } else {
    const candidates = new Map();
    for (const packet of calleePackets) {
      const attr = packet.attribution;
      if (
        plainObject(attr) &&
        attr.callIdHash === trigger.callIdHash &&
        isValidNewPlayback(
          attr.playbackIdHash,
          attr.playbackGeneration,
          trigger.playbackIdHash,
          trigger.playbackGeneration,
        )
      ) {
        const key = `${attr.playbackGeneration}:${attr.playbackIdHash}`;
        if (!candidates.has(key)) {
          candidates.set(key, {
            playbackIdHash: attr.playbackIdHash,
            playbackGeneration: attr.playbackGeneration,
          });
        }
      }
    }
    if (candidates.size > 0) {
      const sorted = [...candidates.values()].sort(
        (a, b) =>
          a.playbackGeneration - b.playbackGeneration ||
          (a.playbackIdHash < b.playbackIdHash
            ? -1
            : a.playbackIdHash > b.playbackIdHash
              ? 1
              : 0),
      );
      selectorNewIdHash = sorted[0].playbackIdHash;
      selectorNewGeneration = sorted[0].playbackGeneration;
    } else {
      selectorNewIdHash =
        trigger.playbackIdHash === "0".repeat(64)
          ? "1".repeat(64)
          : "0".repeat(64);
      selectorNewGeneration = trigger.playbackGeneration + 1;
    }
  }

  const selector = {
    callIdHash: trigger.callIdHash,
    oldPlaybackGeneration: trigger.playbackGeneration,
    oldPlaybackIdHash: trigger.playbackIdHash,
    newPlaybackGeneration: selectorNewGeneration,
    newPlaybackIdHash: selectorNewIdHash,
  };

  let cutoff;
  try {
    cutoff = measurePlaybackCutoff(capture.packets, selector);
  } catch (error) {
    const message = error?.message || "invalid_barge_in_capture";
    return makeFail(
      "fault",
      message,
      false,
      missingObservationsForCutoffError(message),
    );
  }

  const measured = {
    kind: "barge_in",
    correlation: { ...verified.correlation },
    windowBounds: {
      triggeredAtMs: trigger.triggeredAtMs,
      dispatchedAtMs: dispatchedAtMs ?? null,
      activeWindowStartMs,
      faultAtMs: fault.atMs,
      recoveryAtMs: null,
    },
    cutoff: {
      oldPlaybackGeneration: cutoff.oldPlaybackGeneration,
      oldPlaybackIdHash: cutoff.oldPlaybackIdHash,
      newPlaybackGeneration: cutoff.newPlaybackGeneration,
      newPlaybackIdHash: cutoff.newPlaybackIdHash,
      precisionMs: cutoff.precisionMs,
      determinable: cutoff.determinable,
      reasons: [...cutoff.reasons],
      bargeInStartMs: cutoff.bargeInStartMs,
      lastOldFrameArrivalMs: cutoff.lastOldFrame?.arrivalMs ?? null,
      firstNewFrameArrivalMs: cutoff.firstNewFrame?.arrivalMs ?? null,
      residualFrameCount: cutoff.residualFrameCount,
      residualAudibleFrameCount: cutoff.residualAudibleFrameCount,
      residualSilentFrameCount: cutoff.residualSilentFrameCount,
      cutoffDelayMs: cutoff.cutoffDelayMs,
      bargeInCutoffMs: cutoff.bargeInCutoffMs,
      counts: { ...cutoff.counts },
    },
  };

  const faultBlockingReasons = cutoff.reasons.filter(
    (reason) => !RECOVERY_ONLY_CUTOFF_REASONS.has(reason),
  );
  if (faultBlockingReasons.length > 0) {
    return makeFail(
      "fault",
      "unverified_barge_in_cutoff",
      false,
      faultBlockingReasons,
      measured,
    );
  }

  if (cutoff.bargeInStartMs === null || cutoff.lastOldFrame === null) {
    return makeFail(
      "fault",
      "unverified_barge_in_cutoff",
      false,
      cutoff.reasons,
      measured,
    );
  }

  if (cutoff.lastOldFrame.arrivalMs < trigger.triggeredAtMs) {
    return makeFail(
      "fault",
      "old_playback_ended_before_trigger",
      false,
      [],
      measured,
    );
  }

  const { uniqueEntries: callerEntries } = extractUniqueEntries(callerPackets);
  const callerOnsetEntries = [];
  let inSpeech = false;
  for (const entry of callerEntries) {
    const speech = entry.packet.speech;
    if (speech.speechCandidate === true && speech.likelyEcho === false) {
      if (!inSpeech) callerOnsetEntries.push(entry);
      inSpeech = true;
    } else {
      inSpeech = false;
    }
  }
  const matchingOnsetEntries = callerOnsetEntries.filter(
    (entry) => entry.arrivalMs === cutoff.bargeInStartMs,
  );
  if (matchingOnsetEntries.length === 0) {
    return makeFail("fault", "unverified_barge_in_cutoff", false, [], measured);
  }

  if (dispatchedAtMs !== undefined) {
    const maxPreDispatchCallerSeq = maxSeqBefore(
      callerEntries,
      dispatchedAtMs,
      false,
    );
    if (
      cutoff.bargeInStartMs < dispatchedAtMs ||
      matchingOnsetEntries.some((entry) => entry.seq <= maxPreDispatchCallerSeq)
    ) {
      return makeFail("fault", "fault_before_dispatch", false, [], measured);
    }
  }

  const maxPreTriggerCallerSeq = maxSeqBefore(
    callerEntries,
    trigger.triggeredAtMs,
    false,
  );
  if (
    cutoff.bargeInStartMs < activeWindowStartMs ||
    matchingOnsetEntries.some((entry) => entry.seq <= maxPreTriggerCallerSeq)
  ) {
    return makeFail("fault", "barge_in_before_trigger", false, [], measured);
  }

  if (cutoff.bargeInStartMs > fault.atMs) {
    return makeFail(
      "fault",
      "barge_in_after_fault_observation",
      false,
      [],
      measured,
    );
  }

  if (
    Object.hasOwn(fault, "bargeInStartMs") &&
    fault.bargeInStartMs !== cutoff.bargeInStartMs
  ) {
    return makeFail(
      "fault",
      "self_reported_metric_mismatch",
      false,
      [],
      measured,
    );
  }

  if (
    Object.hasOwn(fault, "bargeInCutoffMs") &&
    fault.bargeInCutoffMs !== cutoff.bargeInCutoffMs
  ) {
    return makeFail(
      "fault",
      "self_reported_metric_mismatch",
      false,
      [],
      measured,
    );
  }

  const { uniqueEntries: calleeEntries } = extractUniqueEntries(calleePackets);
  if (hasStaleOldAfterNew(calleeEntries, selector)) {
    return makeFail(
      "fault",
      "stale_old_playback_after_new_generation",
      false,
      [],
      measured,
    );
  }

  if (
    cutoff.firstNewFrame !== null &&
    cutoff.firstNewFrame.arrivalMs < cutoff.bargeInStartMs
  ) {
    return makeFail(
      "fault",
      "new_playback_started_before_barge_in",
      false,
      [],
      measured,
    );
  }

  // Recovery stage
  const hasValidRecoveryTime =
    hasRecoveryObj &&
    nat(recovery.atMs) &&
    recovery.atMs > fault.atMs &&
    recovery.atMs < trigger.recoveryDeadlineMs &&
    recovery.atMs <= nowMs;
  if (!hasValidRecoveryTime) {
    return makeFail("recovery", "missing_recovery", true, [], measured);
  }
  measured.windowBounds.recoveryAtMs = recovery.atMs;

  if (!explicitRecoverySelector) {
    return makeFail(
      "recovery",
      "invalid_recovery_playback",
      true,
      ["recovery_playback_identity"],
      measured,
    );
  }

  if (
    Object.hasOwn(recovery, "channelIdHash") &&
    recovery.channelIdHash !== trigger.channelIdHash
  ) {
    return makeFail("recovery", "channel_mismatch", true, [], measured);
  }

  if (recovery.echoAssessment !== "checked_non_echo") {
    return makeFail("recovery", "missing_recovery_proof", true, [], measured);
  }

  if (!cutoff.determinable) {
    return makeFail(
      "recovery",
      "unverified_barge_in_recovery",
      true,
      cutoff.reasons,
      measured,
    );
  }

  if (
    cutoff.lastOldFrame.arrivalMs + cutoff.precisionMs > recovery.atMs ||
    cutoff.lastOldFrame.arrivalMs >= cutoff.firstNewFrame.arrivalMs
  ) {
    return makeFail(
      "recovery",
      "old_playback_not_stopped_by_recovery",
      true,
      [],
      measured,
    );
  }

  if (
    Object.hasOwn(recovery, "bargeInCutoffMs") &&
    recovery.bargeInCutoffMs !== cutoff.bargeInCutoffMs
  ) {
    return makeFail(
      "recovery",
      "self_reported_metric_mismatch",
      true,
      [],
      measured,
    );
  }

  const maxPreRecoveryCalleeSeq = maxSeqBefore(calleeEntries, fault.atMs, true);
  const recoveryCalleeEntries = calleeEntries.filter(
    (entry) =>
      entry.arrivalMs > fault.atMs &&
      entry.arrivalMs <= recovery.atMs &&
      entry.seq > maxPreRecoveryCalleeSeq &&
      samePlayback(
        entry.packet.attribution,
        recovery.playbackIdHash,
        recovery.playbackGeneration,
      ),
  );
  if (recoveryCalleeEntries.length === 0) {
    return makeFail("recovery", "missing_recovery_audio", true, [], measured);
  }

  const recoveryRecon = reconstructTrackPcm(
    recoveryCalleeEntries.map((entry) => entry.packet),
    { profile },
  );
  const recoveryDesc = describeTrackWav(
    buildTrackWav(recoveryRecon, { profile }),
    { profile },
  );
  if (!(recoveryRecon.receivedFrameCount > 0)) {
    return makeFail("recovery", "missing_recovery_audio", true, [], measured);
  }
  if (!(recoveryDesc.silentFrameCount < recoveryDesc.totalFrameCount)) {
    return makeFail("recovery", "silent_recovery_audio", true, [], measured);
  }
  if (
    Object.hasOwn(recovery, "receivedFrameCount") &&
    recovery.receivedFrameCount !== recoveryRecon.receivedFrameCount
  ) {
    return makeFail(
      "recovery",
      "self_reported_metric_mismatch",
      true,
      [],
      measured,
    );
  }

  const maxPreRecoveryCallerSeq = maxSeqBefore(callerEntries, fault.atMs, true);
  const recoveryCallerEntries = callerEntries.filter(
    (entry) =>
      entry.arrivalMs > fault.atMs &&
      entry.arrivalMs <= recovery.atMs &&
      entry.seq > maxPreRecoveryCallerSeq,
  );
  if (recoveryCallerEntries.length === 0) {
    return makeFail(
      "recovery",
      "incomplete_bidirectional_capture",
      true,
      ["caller_capture_in_recovery_window"],
      measured,
    );
  }
  if (recoveryCallerEntries.some((entry) => entry.packet.speech.likelyEcho)) {
    return makeFail(
      "recovery",
      "residual_echo_in_recovery_window",
      true,
      [],
      measured,
    );
  }
  if (
    recoveryCallerEntries.some(
      (entry) =>
        entry.packet.speech.speechCandidate && !entry.packet.speech.echoChecked,
    )
  ) {
    return makeFail(
      "recovery",
      "unchecked_speech_in_recovery_window",
      true,
      ["echo_checked_recovery_frames"],
      measured,
    );
  }
  const upToRecoveryCallerEntries = callerEntries.filter(
    (entry) => entry.arrivalMs <= recovery.atMs,
  );
  const upToRecoveryCalleeEntries = calleeEntries.filter(
    (entry) => entry.arrivalMs <= recovery.atMs,
  );
  if (
    hasEchoAudioContradiction(
      upToRecoveryCallerEntries,
      upToRecoveryCalleeEntries,
      trigger,
      profile,
    )
  ) {
    return makeFail(
      "recovery",
      "contradictory_echo_observation",
      true,
      [],
      measured,
    );
  }

  measured.recoveryWindow = {
    receivedFrameCount: recoveryRecon.receivedFrameCount,
    filledFrameCount: recoveryRecon.filledFrameCount,
    totalFrameCount: recoveryRecon.totalFrameCount,
    silentFrameCount: recoveryDesc.silentFrameCount,
    durationMs: recoveryDesc.durationMs,
    callerFrameCount: recoveryCallerEntries.length,
  };

  return freezeDeep({
    ok: true,
    faultVerified: true,
    recoveryVerified: true,
    stage: null,
    reason: null,
    missingObservations: [],
    measured,
  });
}

function assessEchoMedia({
  trigger,
  fault,
  recovery,
  verified,
  activeWindowStartMs,
  nowMs,
  dispatchedAtMs,
}) {
  const profile = verified.bidirectional.profile;
  const calleePackets = verified.byDirection.callee;
  const callerPackets = verified.byDirection.caller;

  if (Object.hasOwn(fault, "echoFiltered") && fault.echoFiltered !== true) {
    return makeFail("fault", "contradictory_fault_observation");
  }

  const calleeUnwrapped = unwrapSequenceNumbers(calleePackets);
  const callerUnwrapped = unwrapSequenceNumbers(callerPackets);
  const calleeWrapped = calleePackets.map((packet, index) => ({
    packet,
    seq: calleeUnwrapped[index],
    arrivalMs: packet.arrivalMs,
  }));
  const callerWrapped = callerPackets.map((packet, index) => ({
    packet,
    seq: callerUnwrapped[index],
    arrivalMs: packet.arrivalMs,
  }));

  // Fault phase: validate only packets up to fault.atMs so recovery-only
  // missing or invalid fields never get blamed on the fault stage.
  const faultCalleeWrapped = calleeWrapped.filter(
    (entry) => entry.arrivalMs <= fault.atMs,
  );
  const faultCallerWrapped = callerWrapped.filter(
    (entry) => entry.arrivalMs <= fault.atMs,
  );

  const missingObservations = [];
  let missingCalleeAttr = false;
  for (const { packet } of faultCalleeWrapped) {
    const attr = packet.attribution;
    if (attr === undefined || attr === null) {
      missingCalleeAttr = true;
      continue;
    }
    if (
      !plainObject(attr) ||
      !isRtpDigest(attr.callIdHash) ||
      !isRtpDigest(attr.playbackIdHash) ||
      !positive(attr.playbackGeneration) ||
      attr.callIdHash !== trigger.callIdHash
    ) {
      return makeFail("fault", "cross_call_or_malformed_attribution");
    }
  }
  if (missingCalleeAttr) {
    missingObservations.push("callee_playback_attribution");
  }

  let missingCallerSpeech = false;
  for (const { packet } of faultCallerWrapped) {
    if (packet.attribution !== null && packet.attribution !== undefined) {
      return makeFail("fault", "unexpected_caller_attribution");
    }
    const speech = packet.speech;
    if (speech === undefined || speech === null) {
      missingCallerSpeech = true;
      continue;
    }
    const check = validateSpeechObject(speech);
    if (!check.ok) {
      return makeFail("fault", check.reason);
    }
  }
  if (missingCallerSpeech) {
    missingObservations.push("caller_vad_echo_observations");
  }

  if (missingObservations.length > 0) {
    return makeFail(
      "fault",
      "missing_echo_observations",
      false,
      missingObservations,
    );
  }

  for (const { packet } of faultCallerWrapped) {
    if (packet.speech.speechCandidate && !isAudibleFrame(packet, profile)) {
      return makeFail("fault", "speech_evidence_contradicts_silent_payload");
    }
  }

  let faultCalleeEntries;
  try {
    ({ uniqueEntries: faultCalleeEntries } = dedupWrappedEntries(
      faultCalleeWrapped,
      (first, duplicate) => {
        if (!sameAttribution(first.attribution, duplicate.attribution)) {
          throw new Error("conflicting_attribution_for_duplicate_sequence");
        }
      },
    ));
  } catch (error) {
    return makeFail(
      "fault",
      error?.message || "conflicting_attribution_for_duplicate_sequence",
    );
  }

  const faultGenerationByPlaybackId = new Map();
  for (const entry of faultCalleeEntries) {
    const { playbackIdHash, playbackGeneration } = entry.packet.attribution;
    const known = faultGenerationByPlaybackId.get(playbackIdHash);
    if (known !== undefined && known !== playbackGeneration) {
      return makeFail("fault", "inconsistent_generation_for_playback_id");
    }
    faultGenerationByPlaybackId.set(playbackIdHash, playbackGeneration);
  }

  if (hasPlaybackProgressionViolation(faultCalleeEntries)) {
    return makeFail("fault", "stale_playback_generation");
  }

  let faultCallerEntries;
  try {
    ({ uniqueEntries: faultCallerEntries } = dedupWrappedEntries(
      faultCallerWrapped,
      (first, duplicate) => {
        if (!sameSpeechEvidence(first.speech, duplicate.speech)) {
          throw new Error("conflicting_caller_speech_for_duplicate_sequence");
        }
      },
    ));
  } catch (error) {
    return makeFail(
      "fault",
      error?.message || "conflicting_caller_speech_for_duplicate_sequence",
    );
  }

  const maxPreActiveCallerSeq = maxSeqBefore(
    faultCallerEntries,
    activeWindowStartMs,
    false,
  );
  const activeCallerEntries = faultCallerEntries.filter(
    (entry) =>
      entry.arrivalMs >= activeWindowStartMs &&
      entry.arrivalMs <= fault.atMs &&
      entry.seq > maxPreActiveCallerSeq,
  );
  const activeEchoEntries = activeCallerEntries.filter(
    (entry) =>
      entry.packet.speech.speechCandidate &&
      entry.packet.speech.echoChecked &&
      entry.packet.speech.likelyEcho,
  );
  const uncheckedActiveSpeechEntries = activeCallerEntries.filter(
    (entry) =>
      entry.packet.speech.speechCandidate && !entry.packet.speech.echoChecked,
  );

  if (activeEchoEntries.length === 0) {
    if (
      dispatchedAtMs !== undefined &&
      faultCallerEntries.some(
        (entry) =>
          entry.packet.speech.likelyEcho &&
          (entry.arrivalMs < dispatchedAtMs ||
            (entry.arrivalMs <= fault.atMs &&
              entry.seq <= maxPreActiveCallerSeq)),
      )
    ) {
      return makeFail("fault", "fault_before_dispatch");
    }
    return makeFail("fault", "unverified_echo_fault", false, [
      "verified_echo_frame_in_fault_window",
    ]);
  }

  const firstActiveEcho = activeEchoEntries[0];
  const audibleTriggeredCalleeBeforeEcho = faultCalleeEntries.filter(
    (entry) =>
      samePlayback(
        entry.packet.attribution,
        trigger.playbackIdHash,
        trigger.playbackGeneration,
      ) &&
      entry.arrivalMs <= firstActiveEcho.arrivalMs &&
      isAudibleFrame(entry.packet, profile),
  );
  const hasTriggeredPlaybackActiveAtTrigger =
    audibleTriggeredCalleeBeforeEcho.some(
      (entry) =>
        entry.arrivalMs + profile.packetizationMs > trigger.triggeredAtMs,
    );
  if (
    audibleTriggeredCalleeBeforeEcho.length === 0 ||
    !hasTriggeredPlaybackActiveAtTrigger
  ) {
    return makeFail("fault", "missing_echo_observations", false, [
      "audible_assistant_playback_before_echo",
    ]);
  }

  for (const entry of activeEchoEntries) {
    const { referencePlaybackIdHash, referencePlaybackGeneration } =
      entry.packet.speech;
    if (referencePlaybackIdHash !== undefined) {
      if (
        referencePlaybackIdHash !== trigger.playbackIdHash ||
        referencePlaybackGeneration !== trigger.playbackGeneration
      ) {
        return makeFail("fault", "cross_playback_echo_reference");
      }
    } else {
      const hasOtherPlaybackBeforeEcho = faultCalleeEntries.some(
        (calleeEntry) =>
          calleeEntry.arrivalMs <= entry.arrivalMs &&
          !samePlayback(
            calleeEntry.packet.attribution,
            trigger.playbackIdHash,
            trigger.playbackGeneration,
          ),
      );
      if (hasOtherPlaybackBeforeEcho) {
        return makeFail("fault", "ambiguous_echo_reference_playback", false, [
          "unambiguous_echo_reference_playback",
        ]);
      }
    }
  }

  for (const entry of faultCallerEntries) {
    const { referencePlaybackIdHash, referencePlaybackGeneration } =
      entry.packet.speech;
    if (referencePlaybackIdHash === undefined) continue;
    const existsUpToEntry = faultCalleeEntries.some(
      (calleeEntry) =>
        calleeEntry.arrivalMs <= entry.arrivalMs &&
        samePlayback(
          calleeEntry.packet.attribution,
          referencePlaybackIdHash,
          referencePlaybackGeneration,
        ),
    );
    if (!existsUpToEntry) {
      return makeFail("fault", "cross_playback_echo_reference");
    }
  }

  if (
    hasEchoAudioContradiction(
      faultCallerEntries,
      faultCalleeEntries,
      trigger,
      profile,
    )
  ) {
    return makeFail("fault", "contradictory_echo_observation");
  }

  if (
    Object.hasOwn(fault, "echoFrameCount") &&
    fault.echoFrameCount !== activeEchoEntries.length
  ) {
    return makeFail("fault", "self_reported_metric_mismatch");
  }
  if (
    Object.hasOwn(fault, "echoObservedAtMs") &&
    fault.echoObservedAtMs !== firstActiveEcho.arrivalMs
  ) {
    return makeFail("fault", "self_reported_metric_mismatch");
  }

  const measured = {
    kind: "echo",
    correlation: { ...verified.correlation },
    windowBounds: {
      triggeredAtMs: trigger.triggeredAtMs,
      dispatchedAtMs: dispatchedAtMs ?? null,
      activeWindowStartMs,
      faultAtMs: fault.atMs,
      recoveryAtMs: null,
    },
    echoWindow: {
      echoFrameCount: activeEchoEntries.length,
      firstEchoAtMs: firstActiveEcho.arrivalMs,
      lastEchoAtMs: activeEchoEntries[activeEchoEntries.length - 1].arrivalMs,
      uncheckedActiveSpeechFrameCount: uncheckedActiveSpeechEntries.length,
      audibleTriggeredCalleeFrameCount: audibleTriggeredCalleeBeforeEcho.length,
    },
  };

  // Recovery stage
  const hasRecoveryObj = plainObject(recovery);
  const hasValidRecoveryTime =
    hasRecoveryObj &&
    nat(recovery.atMs) &&
    recovery.atMs > fault.atMs &&
    recovery.atMs < trigger.recoveryDeadlineMs &&
    recovery.atMs <= nowMs;
  if (!hasValidRecoveryTime) {
    return makeFail("recovery", "missing_recovery", true, [], measured);
  }
  measured.windowBounds.recoveryAtMs = recovery.atMs;

  if (
    Object.hasOwn(recovery, "channelIdHash") &&
    recovery.channelIdHash !== trigger.channelIdHash
  ) {
    return makeFail("recovery", "channel_mismatch", true, [], measured);
  }

  if (recovery.echoAssessment !== "checked_non_echo") {
    return makeFail("recovery", "missing_recovery_proof", true, [], measured);
  }

  const hasRecoveryPlaybackId = Object.hasOwn(recovery, "playbackIdHash");
  const hasRecoveryPlaybackGen = Object.hasOwn(recovery, "playbackGeneration");
  if (hasRecoveryPlaybackId !== hasRecoveryPlaybackGen) {
    return makeFail(
      "recovery",
      "invalid_recovery_playback",
      true,
      [],
      measured,
    );
  }
  if (hasRecoveryPlaybackId) {
    if (
      !isRtpDigest(recovery.playbackIdHash) ||
      !positive(recovery.playbackGeneration) ||
      recovery.playbackGeneration < trigger.playbackGeneration ||
      (recovery.playbackIdHash === trigger.playbackIdHash &&
        recovery.playbackGeneration !== trigger.playbackGeneration)
    ) {
      return makeFail(
        "recovery",
        "invalid_recovery_playback",
        true,
        [],
        measured,
      );
    }
  }

  // Recovery-phase packet validation (faultVerified = true)
  const recCalleeWrapped = calleeWrapped.filter(
    (entry) => entry.arrivalMs > fault.atMs && entry.arrivalMs <= recovery.atMs,
  );
  const recCallerWrapped = callerWrapped.filter(
    (entry) => entry.arrivalMs > fault.atMs && entry.arrivalMs <= recovery.atMs,
  );
  const recMissingObs = [];
  let missingRecCalleeAttr = false;
  for (const { packet } of recCalleeWrapped) {
    const attr = packet.attribution;
    if (attr === undefined || attr === null) {
      missingRecCalleeAttr = true;
      continue;
    }
    if (
      !plainObject(attr) ||
      !isRtpDigest(attr.callIdHash) ||
      !isRtpDigest(attr.playbackIdHash) ||
      !positive(attr.playbackGeneration) ||
      attr.callIdHash !== trigger.callIdHash
    ) {
      return makeFail(
        "recovery",
        "cross_call_or_malformed_attribution",
        true,
        [],
        measured,
      );
    }
  }
  if (missingRecCalleeAttr) {
    recMissingObs.push("callee_playback_attribution");
  }

  let missingRecCallerSpeech = false;
  for (const { packet } of recCallerWrapped) {
    if (packet.attribution !== null && packet.attribution !== undefined) {
      return makeFail(
        "recovery",
        "unexpected_caller_attribution",
        true,
        [],
        measured,
      );
    }
    const speech = packet.speech;
    if (speech === undefined || speech === null) {
      missingRecCallerSpeech = true;
      continue;
    }
    const check = validateSpeechObject(speech);
    if (!check.ok) {
      return makeFail("recovery", check.reason, true, [], measured);
    }
  }
  if (missingRecCallerSpeech) {
    recMissingObs.push("caller_vad_echo_observations");
  }

  if (recMissingObs.length > 0) {
    return makeFail(
      "recovery",
      "missing_echo_observations",
      true,
      recMissingObs,
      measured,
    );
  }

  for (const { packet } of recCallerWrapped) {
    if (packet.speech.speechCandidate && !isAudibleFrame(packet, profile)) {
      return makeFail(
        "recovery",
        "speech_evidence_contradicts_silent_payload",
        true,
        [],
        measured,
      );
    }
  }

  const upToRecoveryCalleeWrapped = calleeWrapped.filter(
    (entry) => entry.arrivalMs <= recovery.atMs,
  );
  const upToRecoveryCallerWrapped = callerWrapped.filter(
    (entry) => entry.arrivalMs <= recovery.atMs,
  );

  let upToRecoveryCalleeEntries;
  try {
    ({ uniqueEntries: upToRecoveryCalleeEntries } = dedupWrappedEntries(
      upToRecoveryCalleeWrapped,
      (first, duplicate) => {
        if (!sameAttribution(first.attribution, duplicate.attribution)) {
          throw new Error("conflicting_attribution_for_duplicate_sequence");
        }
      },
    ));
  } catch (error) {
    return makeFail(
      "recovery",
      error?.message || "conflicting_attribution_for_duplicate_sequence",
      true,
      [],
      measured,
    );
  }

  let upToRecoveryCallerEntries;
  try {
    ({ uniqueEntries: upToRecoveryCallerEntries } = dedupWrappedEntries(
      upToRecoveryCallerWrapped,
      (first, duplicate) => {
        if (!sameSpeechEvidence(first.speech, duplicate.speech)) {
          throw new Error("conflicting_caller_speech_for_duplicate_sequence");
        }
      },
    ));
  } catch (error) {
    return makeFail(
      "recovery",
      error?.message || "conflicting_caller_speech_for_duplicate_sequence",
      true,
      [],
      measured,
    );
  }

  const generationByPlaybackId = new Map();
  for (const entry of upToRecoveryCalleeEntries) {
    const { playbackIdHash, playbackGeneration } = entry.packet.attribution;
    const known = generationByPlaybackId.get(playbackIdHash);
    if (known !== undefined && known !== playbackGeneration) {
      return makeFail(
        "recovery",
        "inconsistent_generation_for_playback_id",
        true,
        [],
        measured,
      );
    }
    generationByPlaybackId.set(playbackIdHash, playbackGeneration);
  }

  if (hasPlaybackProgressionViolation(upToRecoveryCalleeEntries)) {
    return makeFail(
      "recovery",
      "stale_playback_in_recovery_window",
      true,
      [],
      measured,
    );
  }

  const maxPreRecoveryCalleeSeq = maxSeqBefore(
    faultCalleeEntries,
    fault.atMs,
    true,
  );
  const maxPreRecoveryCallerSeq = maxSeqBefore(
    faultCallerEntries,
    fault.atMs,
    true,
  );

  const callerRecoveryEntries = upToRecoveryCallerEntries.filter(
    (entry) =>
      entry.arrivalMs > fault.atMs &&
      entry.arrivalMs <= recovery.atMs &&
      entry.seq > maxPreRecoveryCallerSeq,
  );
  if (callerRecoveryEntries.length === 0) {
    return makeFail(
      "recovery",
      "incomplete_bidirectional_capture",
      true,
      ["caller_capture_in_recovery_window"],
      measured,
    );
  }
  if (callerRecoveryEntries.some((entry) => entry.packet.speech.likelyEcho)) {
    return makeFail(
      "recovery",
      "residual_echo_in_recovery_window",
      true,
      [],
      measured,
    );
  }
  if (
    callerRecoveryEntries.some(
      (entry) =>
        entry.packet.speech.speechCandidate && !entry.packet.speech.echoChecked,
    )
  ) {
    return makeFail(
      "recovery",
      "unchecked_speech_in_recovery_window",
      true,
      ["echo_checked_recovery_frames"],
      measured,
    );
  }

  for (const entry of callerRecoveryEntries) {
    const calleeUpToEntry = upToRecoveryCalleeEntries.filter(
      (c) => c.arrivalMs <= entry.arrivalMs,
    );
    const { referencePlaybackIdHash, referencePlaybackGeneration } =
      entry.packet.speech;
    if (referencePlaybackIdHash !== undefined) {
      if (
        referencePlaybackGeneration < trigger.playbackGeneration ||
        calleeUpToEntry.length === 0
      ) {
        return makeFail(
          "recovery",
          "invalid_echo_recovery_reference",
          true,
          [],
          measured,
        );
      }
      const hasAudibleRef = calleeUpToEntry.some(
        (c) =>
          samePlayback(
            c.packet.attribution,
            referencePlaybackIdHash,
            referencePlaybackGeneration,
          ) && isAudibleFrame(c.packet, profile),
      );
      const latestCallee = calleeUpToEntry[calleeUpToEntry.length - 1];
      const matchesLatest = samePlayback(
        latestCallee.packet.attribution,
        referencePlaybackIdHash,
        referencePlaybackGeneration,
      );
      if (!hasAudibleRef || !matchesLatest) {
        return makeFail(
          "recovery",
          "invalid_echo_recovery_reference",
          true,
          [],
          measured,
        );
      }
    } else if (
      entry.packet.speech.speechCandidate &&
      entry.packet.speech.echoChecked &&
      !entry.packet.speech.likelyEcho
    ) {
      const candidates = new Map();
      for (const c of calleeUpToEntry) {
        const { playbackIdHash, playbackGeneration } = c.packet.attribution;
        if (playbackGeneration >= trigger.playbackGeneration) {
          candidates.set(`${playbackGeneration}:${playbackIdHash}`, {
            playbackIdHash,
            playbackGeneration,
          });
        }
      }
      if (candidates.size === 0) {
        return makeFail(
          "recovery",
          "missing_echo_observations",
          true,
          ["audible_assistant_playback_before_echo"],
          measured,
        );
      }
      if (candidates.size > 1) {
        return makeFail(
          "recovery",
          "ambiguous_echo_reference_playback",
          true,
          ["unambiguous_echo_reference_playback"],
          measured,
        );
      }
      const only = [...candidates.values()][0];
      const hasAudibleOnly = calleeUpToEntry.some(
        (c) =>
          samePlayback(
            c.packet.attribution,
            only.playbackIdHash,
            only.playbackGeneration,
          ) && isAudibleFrame(c.packet, profile),
      );
      if (!hasAudibleOnly) {
        return makeFail(
          "recovery",
          "missing_echo_observations",
          true,
          ["audible_assistant_playback_before_echo"],
          measured,
        );
      }
    }
  }

  const checkedNonEchoCallerEntries = callerRecoveryEntries.filter(
    (entry) =>
      entry.packet.speech.speechCandidate &&
      entry.packet.speech.echoChecked &&
      !entry.packet.speech.likelyEcho,
  );
  if (checkedNonEchoCallerEntries.length === 0) {
    return makeFail(
      "recovery",
      "missing_non_echo_recovery_audio",
      true,
      ["checked_non_echo_audio_in_recovery_window"],
      measured,
    );
  }

  if (
    hasEchoAudioContradiction(
      upToRecoveryCallerEntries,
      upToRecoveryCalleeEntries,
      trigger,
      profile,
    )
  ) {
    return makeFail(
      "recovery",
      "contradictory_echo_observation",
      true,
      [],
      measured,
    );
  }

  const rawCalleeRecoveryEntries = upToRecoveryCalleeEntries.filter(
    (entry) =>
      entry.arrivalMs > fault.atMs &&
      entry.arrivalMs <= recovery.atMs &&
      entry.seq > maxPreRecoveryCalleeSeq,
  );
  if (rawCalleeRecoveryEntries.length === 0) {
    return makeFail("recovery", "missing_recovery_audio", true, [], measured);
  }
  if (
    rawCalleeRecoveryEntries.some(
      (entry) =>
        entry.packet.attribution.playbackGeneration <
        trigger.playbackGeneration,
    )
  ) {
    return makeFail(
      "recovery",
      "stale_playback_in_recovery_window",
      true,
      [],
      measured,
    );
  }
  let calleeRecoveryEntries = rawCalleeRecoveryEntries;
  if (hasRecoveryPlaybackId) {
    const knownRecoveryGen = generationByPlaybackId.get(
      recovery.playbackIdHash,
    );
    const latestRaw =
      rawCalleeRecoveryEntries[rawCalleeRecoveryEntries.length - 1];
    if (
      (knownRecoveryGen !== undefined &&
        knownRecoveryGen !== recovery.playbackGeneration) ||
      !samePlayback(
        latestRaw.packet.attribution,
        recovery.playbackIdHash,
        recovery.playbackGeneration,
      )
    ) {
      return makeFail(
        "recovery",
        "invalid_recovery_playback",
        true,
        [],
        measured,
      );
    }
    calleeRecoveryEntries = rawCalleeRecoveryEntries.filter((entry) =>
      samePlayback(
        entry.packet.attribution,
        recovery.playbackIdHash,
        recovery.playbackGeneration,
      ),
    );
  }
  if (calleeRecoveryEntries.length === 0) {
    return makeFail("recovery", "missing_recovery_audio", true, [], measured);
  }

  const recoveryRecon = reconstructTrackPcm(
    calleeRecoveryEntries.map((entry) => entry.packet),
    { profile },
  );
  const recoveryDesc = describeTrackWav(
    buildTrackWav(recoveryRecon, { profile }),
    { profile },
  );
  if (!(recoveryRecon.receivedFrameCount > 0)) {
    return makeFail("recovery", "missing_recovery_audio", true, [], measured);
  }
  if (!(recoveryDesc.silentFrameCount < recoveryDesc.totalFrameCount)) {
    return makeFail("recovery", "silent_recovery_audio", true, [], measured);
  }
  if (
    Object.hasOwn(recovery, "receivedFrameCount") &&
    recovery.receivedFrameCount !== recoveryRecon.receivedFrameCount
  ) {
    return makeFail(
      "recovery",
      "self_reported_metric_mismatch",
      true,
      [],
      measured,
    );
  }

  measured.recoveryWindow = {
    receivedFrameCount: recoveryRecon.receivedFrameCount,
    filledFrameCount: recoveryRecon.filledFrameCount,
    totalFrameCount: recoveryRecon.totalFrameCount,
    silentFrameCount: recoveryDesc.silentFrameCount,
    durationMs: recoveryDesc.durationMs,
    callerFrameCount: callerRecoveryEntries.length,
    checkedNonEchoCallerFrameCount: checkedNonEchoCallerEntries.length,
  };

  return freezeDeep({
    ok: true,
    faultVerified: true,
    recoveryVerified: true,
    stage: null,
    reason: null,
    missingObservations: [],
    measured,
  });
}

/**
 * Pure verifier binding a conversation media fault (`barge_in` or `echo`)
 * trigger, fault observation, and optional recovery observation to a verified
 * bidirectional PCMU RTP capture with explicit playback attribution and
 * `VoiceVadEchoGate`-shaped caller observations.
 */
export function assessConversationFaultMedia({
  trigger,
  fault,
  recovery,
  capture,
  nowMs,
  dispatchedAtMs,
} = {}) {
  if (
    !isConversationMediaFault(trigger?.kind) ||
    !isRtpDigest(trigger?.channelIdHash) ||
    !isRtpDigest(trigger?.playbackIdHash) ||
    !positive(trigger?.playbackGeneration) ||
    !nat(trigger?.triggeredAtMs) ||
    !nat(trigger?.recoveryDeadlineMs) ||
    !nat(nowMs) ||
    !plainObject(fault) ||
    !nat(fault.atMs) ||
    fault.atMs < trigger.triggeredAtMs ||
    fault.atMs >= trigger.recoveryDeadlineMs ||
    fault.atMs > nowMs
  ) {
    return makeFail("fault", "invalid_fault");
  }

  if (dispatchedAtMs !== undefined) {
    if (
      !nat(dispatchedAtMs) ||
      dispatchedAtMs < trigger.triggeredAtMs ||
      dispatchedAtMs >= trigger.recoveryDeadlineMs ||
      dispatchedAtMs > nowMs
    ) {
      return makeFail("fault", "invalid_fault");
    }
    if (fault.atMs < dispatchedAtMs) {
      return makeFail("fault", "fault_before_dispatch");
    }
  }

  if (
    Object.hasOwn(fault, "channelIdHash") &&
    fault.channelIdHash !== trigger.channelIdHash
  ) {
    return makeFail("fault", "channel_mismatch");
  }
  if (
    (Object.hasOwn(fault, "playbackIdHash") &&
      fault.playbackIdHash !== trigger.playbackIdHash) ||
    (Object.hasOwn(fault, "oldPlaybackIdHash") &&
      fault.oldPlaybackIdHash !== trigger.playbackIdHash)
  ) {
    return makeFail("fault", "playback_mismatch");
  }
  if (
    (Object.hasOwn(fault, "playbackGeneration") &&
      fault.playbackGeneration !== trigger.playbackGeneration) ||
    (Object.hasOwn(fault, "oldPlaybackGeneration") &&
      fault.oldPlaybackGeneration !== trigger.playbackGeneration)
  ) {
    return makeFail("fault", "playback_generation_mismatch");
  }

  const verified = verifyBidirectionalRtpCapture(capture, trigger, nowMs);
  if (!verified.ok) {
    return makeFail(
      "fault",
      verified.reason,
      false,
      verified.reason === "missing_capture"
        ? ["bidirectional_media_capture"]
        : [],
    );
  }

  for (const packet of capture.packets) {
    if (!nat(packet.arrivalMs) || packet.arrivalMs > MAX_SAFE_ARRIVAL_MS) {
      return makeFail("fault", "invalid_arrival_time");
    }
  }

  const activeWindowStartMs =
    dispatchedAtMs !== undefined
      ? Math.max(trigger.triggeredAtMs, dispatchedAtMs)
      : trigger.triggeredAtMs;

  if (trigger.kind === "barge_in") {
    return assessBargeInMedia({
      trigger,
      fault,
      recovery,
      capture,
      verified,
      activeWindowStartMs,
      nowMs,
      dispatchedAtMs,
    });
  }
  return assessEchoMedia({
    trigger,
    fault,
    recovery,
    verified,
    activeWindowStartMs,
    nowMs,
    dispatchedAtMs,
  });
}
