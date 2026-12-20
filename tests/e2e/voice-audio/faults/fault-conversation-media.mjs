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

function extractUniqueEntries(packets, onDuplicate) {
  const unwrappedSeqs = unwrapSequenceNumbers(packets);
  const firstArrivalBySeq = new Map();
  const uniqueEntries = [];
  for (let index = 0; index < packets.length; index += 1) {
    const seq = unwrappedSeqs[index];
    const existing = firstArrivalBySeq.get(seq);
    if (existing !== undefined) {
      onDuplicate?.(existing.packet, packets[index]);
      continue;
    }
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
      !positive(speech.referencePlaybackGeneration))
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

  if (dispatchedAtMs !== undefined && cutoff.bargeInStartMs < dispatchedAtMs) {
    return makeFail("fault", "fault_before_dispatch", false, [], measured);
  }

  if (cutoff.bargeInStartMs < activeWindowStartMs) {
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

  const { uniqueEntries: callerEntries } = extractUniqueEntries(callerPackets);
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

  const missingObservations = [];
  let missingCalleeAttr = false;
  for (const packet of calleePackets) {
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
  for (const packet of callerPackets) {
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

  for (const packet of callerPackets) {
    if (packet.speech.speechCandidate && !isAudibleFrame(packet, profile)) {
      return makeFail("fault", "speech_evidence_contradicts_silent_payload");
    }
  }

  let calleeEntries;
  try {
    ({ uniqueEntries: calleeEntries } = extractUniqueEntries(
      calleePackets,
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

  const generationByPlaybackId = new Map();
  for (const entry of calleeEntries) {
    const { playbackIdHash, playbackGeneration } = entry.packet.attribution;
    const known = generationByPlaybackId.get(playbackIdHash);
    if (known !== undefined && known !== playbackGeneration) {
      return makeFail("fault", "inconsistent_generation_for_playback_id");
    }
    generationByPlaybackId.set(playbackIdHash, playbackGeneration);
  }

  let callerEntries;
  try {
    ({ uniqueEntries: callerEntries } = extractUniqueEntries(
      callerPackets,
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
    callerEntries,
    activeWindowStartMs,
    false,
  );
  const activeCallerEntries = callerEntries.filter(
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
      callerEntries.some(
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
  const audibleTriggeredCalleeBeforeEcho = calleeEntries.filter(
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
      const hasOtherPlaybackBeforeEcho = calleeEntries.some(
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

  const maxPreRecoveryCalleeSeq = maxSeqBefore(calleeEntries, fault.atMs, true);
  const maxPreRecoveryCallerSeq = maxSeqBefore(callerEntries, fault.atMs, true);

  const callerRecoveryEntries = callerEntries.filter(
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

  const checkedNonEchoCallerEntries = callerRecoveryEntries.filter(
    (entry) =>
      entry.packet.speech.speechCandidate &&
      entry.packet.speech.echoChecked &&
      !entry.packet.speech.likelyEcho &&
      (entry.packet.speech.referencePlaybackGeneration === undefined ||
        entry.packet.speech.referencePlaybackGeneration >=
          trigger.playbackGeneration),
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

  const rawCalleeRecoveryEntries = calleeEntries.filter(
    (entry) =>
      entry.arrivalMs > fault.atMs &&
      entry.arrivalMs <= recovery.atMs &&
      entry.seq > maxPreRecoveryCalleeSeq,
  );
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
  const calleeRecoveryEntries = hasRecoveryPlaybackId
    ? rawCalleeRecoveryEntries.filter((entry) =>
        samePlayback(
          entry.packet.attribution,
          recovery.playbackIdHash,
          recovery.playbackGeneration,
        ),
      )
    : rawCalleeRecoveryEntries;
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
