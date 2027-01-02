import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";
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

const AUDIO_CODEC_URL = new URL(
  "../../../../apps/voice-media-worker/src/media/audio-codec.ts",
  import.meta.url,
);
const CONFIRMATION_ECHO_REFERENCE_URL = new URL(
  "../../../../apps/voice-media-worker/src/media/confirmation-echo-reference.ts",
  import.meta.url,
);
const NATIVE_VOICE_ROUTE_URL = new URL(
  "../../../../apps/voice-media-worker/src/server/native-voice-route.ts",
  import.meta.url,
);

function loadProductionDefaultVadRmsThreshold() {
  const source = readFileSync(fileURLToPath(NATIVE_VOICE_ROUTE_URL), "utf8");
  const match = source.match(
    /const\s+DEFAULT_VAD_RMS_THRESHOLD\s*=\s*([0-9_]+(?:\.[0-9_]+)?)\s*;/u,
  );
  if (!match) {
    throw new Error("missing_production_default_vad_rms_threshold");
  }
  const value = Number(match[1].replaceAll("_", ""));
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error("invalid_production_default_vad_rms_threshold");
  }
  return value;
}

const PRODUCTION_DEFAULT_VAD_RMS_THRESHOLD =
  loadProductionDefaultVadRmsThreshold();

function isValidVadRmsThreshold(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

async function loadProductionEchoContract() {
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier === "./audio-codec" &&
        context.parentURL === CONFIRMATION_ECHO_REFERENCE_URL.href
      ) {
        return nextResolve(AUDIO_CODEC_URL.href, context);
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (
        url === AUDIO_CODEC_URL.href ||
        url === CONFIRMATION_ECHO_REFERENCE_URL.href
      ) {
        return {
          format: "module",
          shortCircuit: true,
          source: stripTypeScriptTypes(
            readFileSync(fileURLToPath(url), "utf8"),
            { mode: "transform" },
          ),
        };
      }
      return nextLoad(url, context);
    },
  });
  try {
    const audioCodec = await import(AUDIO_CODEC_URL.href);
    const echoRef = await import(CONFIRMATION_ECHO_REFERENCE_URL.href);
    return {
      muLawToPcm16: audioCodec.muLawToPcm16,
      VoiceVadEchoGate: audioCodec.VoiceVadEchoGate,
      ConfirmationEchoReference: echoRef.ConfirmationEchoReference,
    };
  } finally {
    hook.deregister();
  }
}

const { muLawToPcm16, VoiceVadEchoGate, ConfirmationEchoReference } =
  await loadProductionEchoContract();

export const CONVERSATION_MEDIA_FAULT_KINDS = Object.freeze([
  "barge_in",
  "echo",
]);

const MAX_SAFE_ARRIVAL_MS = Number.MAX_SAFE_INTEGER - 1_000_000;
const ECHO_HISTORY_RETENTION_MS = 3_000;
const MAX_PRIOR_HISTORY_SAMPLES = 3 * 8_000;
const MAX_STRAY_ECHO_SHARE = 0.05;

const RECOVERY_ONLY_CUTOFF_REASONS = new Set([
  CUTOFF_REASONS.NO_NEW_GENERATION_FRAMES,
  CUTOFF_REASONS.NEW_GENERATION_SILENT_ONLY,
  CUTOFF_REASONS.NO_OBSERVATION_AFTER_BARGE_IN,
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

function pcmKey(packet) {
  const pcm = muLawToPcm16(packet.payload);
  return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString(
    "hex",
  );
}

function hasValidCalleeAttribution(attr, callIdHash) {
  return (
    plainObject(attr) &&
    isRtpDigest(attr.callIdHash) &&
    isRtpDigest(attr.playbackIdHash) &&
    positive(attr.playbackGeneration) &&
    attr.callIdHash === callIdHash
  );
}

function concatUint8Arrays(arrays) {
  let total = 0;
  for (const arr of arrays) total += arr.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.byteLength;
  }
  return out;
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

function isMonotonicPlaybackSequence(orderedEntries) {
  let maxGen = 0;
  let currentPlaybackId = null;
  const retiredPlaybackIds = new Set();
  for (const entry of orderedEntries) {
    const attr = entry.packet.attribution;
    if (!attr) continue;
    const { playbackIdHash, playbackGeneration } = attr;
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

function latestAttributedPlayback(calleeEntries) {
  for (let i = calleeEntries.length - 1; i >= 0; i -= 1) {
    const attr = calleeEntries[i].packet.attribution;
    if (attr) {
      return {
        playbackIdHash: attr.playbackIdHash,
        playbackGeneration: attr.playbackGeneration,
      };
    }
  }
  return null;
}

function resolveEchoReference(
  entry,
  calleeEntries,
  trigger,
  allowFallbackLatest = false,
) {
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
  if (allowFallbackLatest) return latestAttributedPlayback(calleeUpToEntry);
  return null;
}

function splitContiguousSequenceRuns(entries) {
  const runs = [];
  let current = [];
  for (const entry of entries) {
    if (
      current.length > 0 &&
      entry.seq !== current[current.length - 1].seq + 1
    ) {
      runs.push(current);
      current = [];
    }
    current.push(entry);
  }
  if (current.length > 0) runs.push(current);
  return runs;
}

function evaluateRefList(refs, pcmSamples) {
  let sawUndefined = false;
  for (const ref of refs) {
    const res = ref.isLikelyEcho(pcmSamples);
    if (res === true) return true;
    if (res === undefined) sawUndefined = true;
  }
  return sawUndefined ? undefined : false;
}

function buildPriorOnlyRefs(priorRunEntries) {
  const refs = [];
  for (const runEntries of priorRunEntries) {
    for (const contiguous of splitContiguousSequenceRuns(runEntries)) {
      const ref = new ConfirmationEchoReference();
      for (const item of contiguous) ref.recordSent(item.packet.payload);
      refs.push(ref);
    }
  }
  return refs;
}

function analyzeCapturedEchoReference(calleeEntries, targetPlayback) {
  const ordered = calleeEntries
    .filter((c) => c.packet.attribution)
    .sort((a, b) => a.seq - b.seq);
  const priorRuns = [];
  const targetEntries = [];
  let seenTarget = false;
  let currentRunKey = null;
  let currentRunEntries = [];

  for (const item of ordered) {
    const attr = item.packet.attribution;
    if (
      samePlayback(
        attr,
        targetPlayback.playbackIdHash,
        targetPlayback.playbackGeneration,
      )
    ) {
      seenTarget = true;
      if (currentRunEntries.length > 0) {
        priorRuns.push(currentRunEntries);
        currentRunEntries = [];
        currentRunKey = null;
      }
      targetEntries.push(item);
      continue;
    }
    if (seenTarget) continue;
    const key = `${attr.playbackGeneration}:${attr.playbackIdHash}`;
    if (currentRunKey !== null && key !== currentRunKey) {
      priorRuns.push(currentRunEntries);
      currentRunEntries = [];
    }
    currentRunKey = key;
    currentRunEntries.push(item);
  }
  if (currentRunEntries.length > 0) {
    priorRuns.push(currentRunEntries);
  }
  if (targetEntries.length === 0) return null;

  let remaining = MAX_PRIOR_HISTORY_SAMPLES;
  const boundedPriorChunks = [];
  const boundedPriorRunsEntries = [];
  for (let i = priorRuns.length - 1; i >= 0 && remaining > 0; i -= 1) {
    const runEntries = priorRuns[i];
    const chunk = concatUint8Arrays(runEntries.map((e) => e.packet.payload));
    if (chunk.byteLength <= remaining) {
      boundedPriorChunks.unshift(chunk);
      boundedPriorRunsEntries.unshift(runEntries);
      remaining -= chunk.byteLength;
    } else {
      boundedPriorChunks.unshift(chunk.subarray(chunk.byteLength - remaining));
      const keptEntries = [];
      for (let j = runEntries.length - 1; j >= 0 && remaining > 0; j -= 1) {
        const len = runEntries[j].packet.payload.byteLength;
        if (len <= remaining) {
          keptEntries.unshift(runEntries[j]);
          remaining -= len;
        } else {
          remaining = 0;
        }
      }
      if (keptEntries.length > 0) {
        boundedPriorRunsEntries.unshift(keptEntries);
      }
      remaining = 0;
    }
  }

  const includedEntries = [...boundedPriorRunsEntries.flat(), ...targetEntries];
  let hasSequenceGap = false;
  for (let i = 1; i < includedEntries.length; i += 1) {
    if (includedEntries[i].seq !== includedEntries[i - 1].seq + 1) {
      hasSequenceGap = true;
      break;
    }
  }

  const combinedRef = new ConfirmationEchoReference(boundedPriorChunks);
  for (const item of targetEntries) combinedRef.recordSent(item.packet.payload);

  const targetOnlyRefs = splitContiguousSequenceRuns(targetEntries).map(
    (contiguous) => {
      const ref = new ConfirmationEchoReference();
      for (const item of contiguous) ref.recordSent(item.packet.payload);
      return ref;
    },
  );

  return {
    combinedRef,
    targetOnlyRefs,
    priorRunEntries: boundedPriorRunsEntries,
    hasPriorHistory: boundedPriorRunsEntries.length > 0,
    hasSequenceGap,
    minIncludedSeq: includedEntries[0].seq,
    maxIncludedSeq: includedEntries[includedEntries.length - 1].seq,
    maxOrderedSeq: ordered[ordered.length - 1].seq,
  };
}

// The Worker's detector takes about one frame in a hundred of the caller's own
// voice for echo: a single one, right after frames that it clears. What a line
// returns lasts for as long as the assistant spoke. Gives the `seq` of the
// single ones, or none where there are too many of them.
function strayEchoVerdicts(callerEntries) {
  const speechAt = new Map(
    callerEntries.map(({ seq, packet }) => [seq, packet.speech]),
  );
  const isCleared = (seq) => {
    const speech = speechAt.get(seq);
    return Boolean(
      speech?.speechCandidate && speech.echoChecked && !speech.likelyEcho,
    );
  };
  const strays = [...speechAt.keys()].filter(
    (seq) =>
      speechAt.get(seq).likelyEcho &&
      [1, 2, 3].every((before) => isCleared(seq - before)),
  );
  const speechCount = callerEntries.filter(
    ({ packet }) => packet.speech.speechCandidate,
  ).length;
  return new Set(
    strays.length <= speechCount * MAX_STRAY_ECHO_SHARE ? strays : [],
  );
}

function returnsEcho(callerEntries) {
  const strays = strayEchoVerdicts(callerEntries);
  return callerEntries.some(
    ({ seq, packet }) => packet.speech.likelyEcho && !strays.has(seq),
  );
}

// The Worker's detector leaves single frames of genuine speech undecided, the
// more the longer the audio played before. That is no echo, and no proof against
// one either. Accept it only where the detector cannot decide on the captured
// audio, and only next to a larger number of frames that it did clear.
function leavesSpeechUnchecked(callerEntries, calleeEntries) {
  const speech = callerEntries.filter(
    ({ packet }) => packet.speech.speechCandidate,
  );
  const unchecked = speech.filter(({ packet }) => !packet.speech.echoChecked);
  if (unchecked.length === 0) return false;
  if (unchecked.length >= speech.length / 2) return true;
  return unchecked.some(({ packet, arrivalMs }) => {
    const sentBefore = calleeEntries.filter(
      (entry) => entry.arrivalMs < arrivalMs && entry.packet.attribution,
    );
    const playback = latestAttributedPlayback(sentBefore);
    if (!playback) return true;
    const { combinedRef, hasSequenceGap } = analyzeCapturedEchoReference(
      sentBefore,
      playback,
    );
    return (
      hasSequenceGap ||
      combinedRef.isLikelyEcho(muLawToPcm16(packet.payload)) !== undefined
    );
  });
}

/**
 * What the Worker's own voice and echo detectors make of each caller packet,
 * given all that was sent to the caller before it. For a capture that holds
 * audio only. It does not show what the Worker itself decided in the call.
 *
 * @param packets The packets of both directions in order of arrival. Those of
 *   the assistant carry their `attribution` and have no gaps.
 * @returns The same packets, those of the caller with `speech`.
 */
export function observeCallerSpeech(packets) {
  const sent = [];
  let waiting = [];
  let playback = null;
  let reference;
  const gate = new VoiceVadEchoGate({
    speechRmsThreshold: PRODUCTION_DEFAULT_VAD_RMS_THRESHOLD,
    isLikelyEcho: (samples) => reference?.isLikelyEcho(samples),
  });
  const send = (packet) => {
    sent.push({ packet, seq: sent.length });
    const { playbackIdHash, playbackGeneration } = packet.attribution;
    if (samePlayback(playback, playbackIdHash, playbackGeneration))
      return reference.recordSent(packet.payload);
    playback = packet.attribution;
    reference = analyzeCapturedEchoReference(sent, playback).combinedRef;
  };
  return packets.map((packet) => {
    if (packet.direction === "callee") {
      if (packet.attribution) waiting.push(packet);
      return packet;
    }
    // Only audio that was sent before this packet can have come back in it.
    const late = waiting.findIndex(
      ({ arrivalMs }) => arrivalMs >= packet.arrivalMs,
    );
    const earlier = late < 0 ? waiting : waiting.slice(0, late);
    waiting = waiting.slice(earlier.length);
    earlier.forEach(send);
    const { speechCandidate, likelyEcho, echoChecked } = gate.assessPcm16(
      muLawToPcm16(packet.payload),
    );
    return {
      ...packet,
      speech: {
        speechCandidate,
        likelyEcho,
        echoChecked,
        ...(echoChecked && {
          referencePlaybackIdHash: playback.playbackIdHash,
          referencePlaybackGeneration: playback.playbackGeneration,
        }),
      },
    };
  });
}

function verifyCallerEchoObservations({
  windowCallerEntries,
  allCallerEntries,
  allCalleeEntries,
  allCapturedCalleeEntries = allCalleeEntries,
  trigger,
  profile,
  vadGate,
  stage,
  faultVerified,
  measured,
  allowFallbackLatestRef = false,
}) {
  const audibleCallee = allCalleeEntries
    .filter((c) => c.packet.attribution && isAudibleFrame(c.packet, profile))
    .map((c) => ({ ...c, pcm: pcmKey(c.packet) }));

  // Rule A: formal VoiceVadEchoGate decision, same-audio consistency & monotone RMS
  const candidateByPcm = new Map();
  let minCandidateRms = Infinity;
  let maxNonCandidateRms = -Infinity;
  const checkedItems = [];
  for (const entry of allCallerEntries) {
    const speech = entry.packet.speech;
    const pcm = pcmKey(entry.packet);
    const pcmSamples = muLawToPcm16(entry.packet.payload);
    const gateResult = vadGate.assessPcm16(pcmSamples);
    const rms = gateResult.rms;
    if (speech.speechCandidate !== gateResult.speechCandidate) {
      return makeFail(
        stage,
        "contradictory_echo_observation",
        faultVerified,
        [],
        measured,
      );
    }
    const knownCandidate = candidateByPcm.get(pcm);
    if (
      knownCandidate !== undefined &&
      knownCandidate !== speech.speechCandidate
    ) {
      return makeFail(
        stage,
        "contradictory_echo_observation",
        faultVerified,
        [],
        measured,
      );
    }
    candidateByPcm.set(pcm, speech.speechCandidate);
    if (speech.speechCandidate) {
      if (rms < minCandidateRms) minCandidateRms = rms;
    } else if (rms > maxNonCandidateRms) {
      maxNonCandidateRms = rms;
    }
    if (speech.echoChecked) {
      const ref = resolveEchoReference(
        entry,
        allCalleeEntries,
        trigger,
        allowFallbackLatestRef,
      );
      checkedItems.push({ entry, pcm, ref, likelyEcho: speech.likelyEcho });
    }
  }
  if (maxNonCandidateRms >= minCandidateRms) {
    return makeFail(
      stage,
      "contradictory_echo_observation",
      faultVerified,
      [],
      measured,
    );
  }

  // A stray verdict has to be the detector's own, but names no playback.
  const strays =
    stage === "recovery" ? strayEchoVerdicts(windowCallerEntries) : new Set();

  // Rule B: per-entry direct decoded PCM replay & formal ConfirmationEchoReference check
  for (const entry of windowCallerEntries) {
    const speech = entry.packet.speech;
    if (!speech.speechCandidate) continue;
    const pcm = pcmKey(entry.packet);
    const ref = resolveEchoReference(
      entry,
      allCalleeEntries,
      trigger,
      allowFallbackLatestRef,
    );
    const calleeUpToEntry = allCalleeEntries.filter(
      (c) => c.arrivalMs <= entry.arrivalMs && c.packet.attribution,
    );
    const maxArrivedSeq =
      calleeUpToEntry.length > 0
        ? Math.max(...calleeUpToEntry.map((c) => c.seq))
        : -Infinity;
    const calleeForEntry =
      calleeUpToEntry.length > 0
        ? allCalleeEntries.filter(
            (c) =>
              c.packet.attribution &&
              (c.arrivalMs <= entry.arrivalMs || c.seq <= maxArrivedSeq),
          )
        : [];
    const latestCallee = latestAttributedPlayback(calleeUpToEntry);
    const targetRef = ref ?? latestCallee;
    const refInfo = targetRef
      ? analyzeCapturedEchoReference(calleeForEntry, targetRef)
      : null;
    const pcmSamples = muLawToPcm16(entry.packet.payload);
    const observedEcho = refInfo
      ? refInfo.combinedRef.isLikelyEcho(pcmSamples)
      : undefined;

    if (!speech.likelyEcho) {
      // Applies even when speech.echoChecked === false to reject direct echo replay on onset
      const matchesCallee = audibleCallee.some(
        (c) =>
          (c.arrivalMs <= entry.arrivalMs || c.seq <= maxArrivedSeq) &&
          c.pcm === pcm &&
          ((ref !== null &&
            samePlayback(
              c.packet.attribution,
              ref.playbackIdHash,
              ref.playbackGeneration,
            )) ||
            entry.arrivalMs - c.arrivalMs <= ECHO_HISTORY_RETENTION_MS),
      );
      const checkLatestSeparately =
        latestCallee !== null &&
        targetRef !== null &&
        !samePlayback(
          latestCallee,
          targetRef.playbackIdHash,
          targetRef.playbackGeneration,
        );
      const latestRefInfo = checkLatestSeparately
        ? analyzeCapturedEchoReference(calleeForEntry, latestCallee)
        : null;
      const observedLatestEcho = latestRefInfo
        ? latestRefInfo.combinedRef.isLikelyEcho(pcmSamples)
        : undefined;
      if (
        matchesCallee ||
        observedEcho === true ||
        observedLatestEcho === true
      ) {
        return makeFail(
          stage,
          "contradictory_echo_observation",
          faultVerified,
          [],
          measured,
        );
      }

      const inEntrySeqs = new Set(calleeForEntry.map((c) => c.seq));
      const missingPostWindow =
        maxArrivedSeq > -Infinity
          ? allCapturedCalleeEntries.filter(
              (c) =>
                c.packet.attribution &&
                c.seq <= maxArrivedSeq &&
                !inEntrySeqs.has(c.seq),
            )
          : [];
      if (missingPostWindow.length > 0) {
        const postDirectMatch = missingPostWindow.some(
          (c) => isAudibleFrame(c.packet, profile) && pcmKey(c.packet) === pcm,
        );
        const combinedWithPost = [...calleeForEntry, ...missingPostWindow];
        const postTargetEcho = targetRef
          ? analyzeCapturedEchoReference(
              combinedWithPost,
              targetRef,
            )?.combinedRef.isLikelyEcho(pcmSamples)
          : undefined;
        const postLatestEcho = checkLatestSeparately
          ? analyzeCapturedEchoReference(
              combinedWithPost,
              latestCallee,
            )?.combinedRef.isLikelyEcho(pcmSamples)
          : undefined;
        if (
          postDirectMatch ||
          postTargetEcho === true ||
          postLatestEcho === true
        ) {
          return makeFail(
            stage,
            "contradictory_echo_observation",
            faultVerified,
            ["complete_callee_echo_reference"],
            measured,
          );
        }
      }

      const hasIncompleteReference =
        (refInfo !== null && refInfo.hasSequenceGap) ||
        missingPostWindow.length > 0;
      if (
        hasIncompleteReference &&
        (speech.echoChecked || trigger.kind === "echo")
      ) {
        return makeFail(
          stage,
          "missing_echo_observations",
          faultVerified,
          [
            "complete_callee_echo_reference",
            ...(stage === "recovery" ? ["echo_checked_recovery_frames"] : []),
          ],
          measured,
        );
      }

      if (speech.echoChecked) {
        // Positive provenance for echoChecked=true, likelyEcho=false requires
        // strictly prior callee frames (arrivalMs < entry.arrivalMs);
        // simultaneous or late-reordered frames may only reveal contradictions,
        // never establish reliable non-echo verification.
        const calleeStrictlyBeforeEntry = allCalleeEntries.filter(
          (c) => c.arrivalMs < entry.arrivalMs && c.packet.attribution,
        );
        const priorRef = resolveEchoReference(
          entry,
          calleeStrictlyBeforeEntry,
          trigger,
          allowFallbackLatestRef,
        );
        const latestPriorCallee = latestAttributedPlayback(
          calleeStrictlyBeforeEntry,
        );
        const priorTargetRef = priorRef ?? latestPriorCallee;
        const priorRefInfo = priorTargetRef
          ? analyzeCapturedEchoReference(
              calleeStrictlyBeforeEntry,
              priorTargetRef,
            )
          : null;
        if (priorRefInfo === null) {
          return makeFail(
            stage,
            "missing_echo_observations",
            faultVerified,
            [
              "audible_assistant_playback_before_echo",
              ...(stage === "recovery" ? ["echo_checked_recovery_frames"] : []),
            ],
            measured,
          );
        }
        const widerPriorTargetEcho =
          targetRef !== null &&
          samePlayback(
            priorTargetRef,
            targetRef.playbackIdHash,
            targetRef.playbackGeneration,
          )
            ? observedEcho
            : analyzeCapturedEchoReference(
                calleeForEntry,
                priorTargetRef,
              )?.combinedRef.isLikelyEcho(pcmSamples);
        let observedPriorNonEcho;
        if (priorRefInfo.hasSequenceGap) {
          // Legitimate reorder only (real gaps were already rejected by
          // hasIncompleteReference above). Never stitch across a gap and never
          // let prior-generation history qualify target audibility: require at
          // least one contiguous strictly-prior target run to return false,
          // no run to return true, and the complete wider reference to return false.
          const targetResults = priorRefInfo.targetOnlyRefs.map((r) =>
            r.isLikelyEcho(pcmSamples),
          );
          if (targetResults.some((res) => res === true)) {
            observedPriorNonEcho = true;
          } else if (
            widerPriorTargetEcho === false &&
            targetResults.some((res) => res === false)
          ) {
            observedPriorNonEcho = false;
          } else {
            observedPriorNonEcho = undefined;
          }
        } else {
          observedPriorNonEcho =
            priorRefInfo.combinedRef.isLikelyEcho(pcmSamples);
        }
        if (observedPriorNonEcho === true) {
          return makeFail(
            stage,
            "contradictory_echo_observation",
            faultVerified,
            [],
            measured,
          );
        }
        if (
          observedPriorNonEcho === undefined ||
          widerPriorTargetEcho === undefined
        ) {
          const hasAudiblePriorTarget = calleeStrictlyBeforeEntry.some(
            (c) =>
              samePlayback(
                c.packet.attribution,
                priorTargetRef.playbackIdHash,
                priorTargetRef.playbackGeneration,
              ) && isAudibleFrame(c.packet, profile),
          );
          if (!hasAudiblePriorTarget) {
            return makeFail(
              stage,
              "missing_echo_observations",
              faultVerified,
              [
                "audible_assistant_playback_before_echo",
                "reliable_echo_reference_observation",
                stage === "recovery"
                  ? "echo_checked_recovery_frames"
                  : "verified_echo_frame_in_fault_window",
              ],
              measured,
            );
          }
          return makeFail(
            stage,
            "unreliable_echo_observation",
            faultVerified,
            [
              "reliable_echo_reference_observation",
              stage === "recovery"
                ? "echo_checked_recovery_frames"
                : "verified_echo_frame_in_fault_window",
            ],
            measured,
          );
        }
      }
    } else {
      // Positive provenance for likelyEcho=true requires strictly prior callee
      // playback; simultaneous or late-reordered frames may only reveal
      // insufficient timing provenance or contradictions, never prove echo.
      const calleeStrictlyBeforeEntry = allCalleeEntries.filter(
        (c) => c.arrivalMs < entry.arrivalMs && c.packet.attribution,
      );
      const priorRef = resolveEchoReference(
        entry,
        calleeStrictlyBeforeEntry,
        trigger,
        allowFallbackLatestRef,
      );
      const latestPriorCallee = latestAttributedPlayback(
        calleeStrictlyBeforeEntry,
      );
      const priorTargetRef = priorRef ?? latestPriorCallee;
      const priorRefInfo = priorTargetRef
        ? analyzeCapturedEchoReference(
            calleeStrictlyBeforeEntry,
            priorTargetRef,
          )
        : null;
      if (priorRefInfo === null) {
        return makeFail(
          stage,
          "missing_echo_observations",
          faultVerified,
          ["audible_assistant_playback_before_echo"],
          measured,
        );
      }
      const priorCombinedRefs = priorRefInfo.hasSequenceGap
        ? [
            ...priorRefInfo.targetOnlyRefs,
            ...buildPriorOnlyRefs(priorRefInfo.priorRunEntries),
          ]
        : [priorRefInfo.combinedRef];
      const observedPriorEcho = evaluateRefList(priorCombinedRefs, pcmSamples);
      const inEntrySeqs = new Set(calleeForEntry.map((c) => c.seq));
      const postWindowReordered =
        maxArrivedSeq > -Infinity
          ? allCapturedCalleeEntries.filter(
              (c) =>
                c.packet.attribution &&
                c.seq <= maxArrivedSeq &&
                !inEntrySeqs.has(c.seq),
            )
          : [];
      const widerCalleeEntries =
        postWindowReordered.length > 0
          ? [...calleeForEntry, ...postWindowReordered]
          : calleeForEntry;
      const widerRefInfo = analyzeCapturedEchoReference(
        widerCalleeEntries,
        priorTargetRef,
      );
      const nonPriorWiderCallee = widerCalleeEntries.filter(
        (c) =>
          c.arrivalMs >= entry.arrivalMs && isAudibleFrame(c.packet, profile),
      );
      const requireTargetAttribution =
        !strays.has(entry.seq) &&
        (speech.referencePlaybackIdHash !== undefined ||
          trigger.kind === "echo");
      if (requireTargetAttribution) {
        const observedPriorTarget = evaluateRefList(
          priorRefInfo.targetOnlyRefs,
          pcmSamples,
        );
        if (observedPriorTarget === undefined) {
          return makeFail(
            stage,
            "unreliable_echo_observation",
            faultVerified,
            [
              "reliable_echo_reference_observation",
              stage === "fault"
                ? "verified_echo_frame_in_fault_window"
                : "echo_checked_recovery_frames",
            ],
            measured,
          );
        }
        if (observedPriorTarget === false) {
          const hasAudibleNonPriorTarget = nonPriorWiderCallee.some((c) =>
            samePlayback(
              c.packet.attribution,
              priorTargetRef.playbackIdHash,
              priorTargetRef.playbackGeneration,
            ),
          );
          const observedWiderTarget = widerRefInfo
            ? evaluateRefList(widerRefInfo.targetOnlyRefs, pcmSamples)
            : false;
          if (
            observedWiderTarget === true ||
            (observedWiderTarget === undefined && hasAudibleNonPriorTarget)
          ) {
            return makeFail(
              stage,
              "unreliable_echo_observation",
              faultVerified,
              [
                "audible_assistant_playback_before_echo",
                "reliable_echo_reference_observation",
                stage === "fault"
                  ? "verified_echo_frame_in_fault_window"
                  : "echo_checked_recovery_frames",
              ],
              measured,
            );
          }
          if (observedPriorEcho === false) {
            return makeFail(
              stage,
              "contradictory_echo_observation",
              faultVerified,
              [],
              measured,
            );
          }
          if (
            priorRefInfo.hasPriorHistory &&
            evaluateRefList(
              buildPriorOnlyRefs(priorRefInfo.priorRunEntries),
              pcmSamples,
            ) === true
          ) {
            return makeFail(
              stage,
              "cross_playback_echo_reference",
              faultVerified,
              [],
              measured,
            );
          }
          return makeFail(
            stage,
            "unreliable_echo_observation",
            faultVerified,
            [
              "unambiguous_echo_reference_playback",
              stage === "fault"
                ? "verified_echo_frame_in_fault_window"
                : "echo_checked_recovery_frames",
            ],
            measured,
          );
        }
      } else {
        if (observedPriorEcho === undefined) {
          return makeFail(
            stage,
            "unreliable_echo_observation",
            faultVerified,
            [
              "reliable_echo_reference_observation",
              stage === "fault"
                ? "verified_echo_frame_in_fault_window"
                : "echo_checked_recovery_frames",
            ],
            measured,
          );
        }
        if (observedPriorEcho === false) {
          const widerCombinedRefs = widerRefInfo
            ? widerRefInfo.hasSequenceGap
              ? [
                  ...widerRefInfo.targetOnlyRefs,
                  ...buildPriorOnlyRefs(widerRefInfo.priorRunEntries),
                ]
              : [widerRefInfo.combinedRef]
            : [];
          const observedWiderEcho = evaluateRefList(
            widerCombinedRefs,
            pcmSamples,
          );
          if (
            observedWiderEcho === true ||
            (observedWiderEcho === undefined && nonPriorWiderCallee.length > 0)
          ) {
            return makeFail(
              stage,
              "unreliable_echo_observation",
              faultVerified,
              [
                "audible_assistant_playback_before_echo",
                "reliable_echo_reference_observation",
                stage === "fault"
                  ? "verified_echo_frame_in_fault_window"
                  : "echo_checked_recovery_frames",
              ],
              measured,
            );
          }
          return makeFail(
            stage,
            "contradictory_echo_observation",
            faultVerified,
            [],
            measured,
          );
        }
      }
    }
  }

  // Rule C: decoded PCM same-audio, opposite likelyEcho among echoChecked caller frames
  for (let i = 0; i < checkedItems.length; i += 1) {
    const a = checkedItems[i];
    for (let j = i + 1; j < checkedItems.length; j += 1) {
      const b = checkedItems[j];
      if (a.pcm !== b.pcm || a.likelyEcho === b.likelyEcho) continue;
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
          return makeFail(
            stage,
            "contradictory_echo_observation",
            faultVerified,
            [],
            measured,
          );
        }
      } else if (sameRef) {
        const hadNewCalleeBetween = audibleCallee.some(
          (c) =>
            c.arrivalMs > nonEchoItem.entry.arrivalMs &&
            c.arrivalMs < echoItem.entry.arrivalMs &&
            samePlayback(
              c.packet.attribution,
              echoItem.ref.playbackIdHash,
              echoItem.ref.playbackGeneration,
            ),
        );
        if (!hadNewCalleeBetween) {
          return makeFail(
            stage,
            "contradictory_echo_observation",
            faultVerified,
            [],
            measured,
          );
        }
      }
    }
  }
  return null;
}

function verifyRecoveryCallerSequenceCompleteness({
  upToRecoveryCallerEntries,
  allCapturedCallerEntries,
  upToRecoveryCalleeEntries,
  allCapturedCalleeEntries,
  maxPreRecoveryCallerSeq,
  faultAtMs,
  activeWindowStartMs,
  trigger,
  profile,
  vadGate,
  measured,
  allowFallbackLatestRef = false,
}) {
  const sortedCaller = [...upToRecoveryCallerEntries].sort(
    (a, b) => a.seq - b.seq,
  );
  for (let idx = 1; idx < sortedCaller.length; idx += 1) {
    const prev = sortedCaller[idx - 1];
    const next = sortedCaller[idx];
    if (next.seq <= prev.seq + 1) continue;
    const affectsRecoveryOrActive =
      next.arrivalMs > faultAtMs ||
      prev.arrivalMs > faultAtMs ||
      next.seq - 1 > maxPreRecoveryCallerSeq ||
      next.arrivalMs >= activeWindowStartMs;
    if (!affectsRecoveryOrActive) continue;

    const gapFrames = allCapturedCallerEntries.filter(
      (c) => c.seq > prev.seq && c.seq < next.seq,
    );

    // Pass 1: definite residual echo in any captured gap frame takes precedence
    for (const gap of gapFrames) {
      const speech = gap.packet.speech;
      if (
        plainObject(speech) &&
        validateSpeechObject(speech).ok &&
        speech.likelyEcho === true
      ) {
        return makeFail(
          "recovery",
          "residual_echo_in_recovery_window",
          true,
          ["complete_caller_recovery_capture"],
          measured,
        );
      }
    }

    // Pass 2: VAD/payload contradiction or hidden echo replay against callee
    let hasUncheckedSpeech = false;
    let hasInvalidSpeech = false;
    for (const gap of gapFrames) {
      const speech = gap.packet.speech;
      if (!plainObject(speech) || !validateSpeechObject(speech).ok) {
        hasInvalidSpeech = true;
        continue;
      }
      const pcmSamples = muLawToPcm16(gap.packet.payload);
      const gateResult = vadGate.assessPcm16(pcmSamples);
      if (
        speech.speechCandidate !== gateResult.speechCandidate ||
        (speech.speechCandidate && !isAudibleFrame(gap.packet, profile))
      ) {
        return makeFail(
          "recovery",
          "contradictory_echo_observation",
          true,
          ["complete_caller_recovery_capture"],
          measured,
        );
      }
      if (speech.speechCandidate && !speech.likelyEcho) {
        const gapPcm = pcmKey(gap.packet);
        const calleeForGap = allCapturedCalleeEntries.filter(
          (c) =>
            c.packet.attribution &&
            (c.arrivalMs <= gap.arrivalMs ||
              upToRecoveryCalleeEntries.some((u) => u.seq === c.seq)),
        );
        const directMatch = calleeForGap.some(
          (c) =>
            isAudibleFrame(c.packet, profile) && pcmKey(c.packet) === gapPcm,
        );
        const ref = resolveEchoReference(
          gap,
          calleeForGap,
          trigger,
          allowFallbackLatestRef,
        );
        const targetRef = ref ?? latestAttributedPlayback(calleeForGap);
        const refMatch = targetRef
          ? analyzeCapturedEchoReference(
              calleeForGap,
              targetRef,
            )?.combinedRef.isLikelyEcho(pcmSamples)
          : undefined;
        if (directMatch || refMatch === true) {
          return makeFail(
            "recovery",
            "contradictory_echo_observation",
            true,
            ["complete_caller_recovery_capture"],
            measured,
          );
        }
        if (!speech.echoChecked) {
          hasUncheckedSpeech = true;
        }
      }
    }

    if (hasUncheckedSpeech) {
      return makeFail(
        "recovery",
        "unchecked_speech_in_recovery_window",
        true,
        ["complete_caller_recovery_capture", "echo_checked_recovery_frames"],
        measured,
      );
    }
    if (hasInvalidSpeech) {
      return makeFail(
        "recovery",
        "missing_echo_observations",
        true,
        ["complete_caller_recovery_capture", "caller_vad_echo_observations"],
        measured,
      );
    }
    return makeFail(
      "recovery",
      "missing_echo_observations",
      true,
      ["complete_caller_recovery_capture", "caller_capture_in_recovery_window"],
      measured,
    );
  }
  return null;
}

function verifyRecoveryCalleeSequenceCompleteness({
  upToRecoveryCalleeEntries,
  allCapturedCalleeEntries,
  upToRecoveryCallerEntries,
  maxPreRecoveryCalleeSeq,
  faultAtMs,
  activeWindowStartMs,
  bargeInStartMs = null,
  profile,
  measured,
  missingReason = "unverified_barge_in_recovery",
  missingToken = "complete_callee_recovery_capture",
}) {
  const sortedCallee = [...upToRecoveryCalleeEntries].sort(
    (a, b) => a.seq - b.seq,
  );
  for (let idx = 1; idx < sortedCallee.length; idx += 1) {
    const prev = sortedCallee[idx - 1];
    const next = sortedCallee[idx];
    if (next.seq <= prev.seq + 1) continue;
    const affectsCutoffOrRecovery =
      next.arrivalMs > faultAtMs ||
      prev.arrivalMs > faultAtMs ||
      next.seq - 1 > maxPreRecoveryCalleeSeq ||
      next.arrivalMs >= activeWindowStartMs ||
      (bargeInStartMs !== null && next.arrivalMs >= bargeInStartMs);
    if (!affectsCutoffOrRecovery) continue;

    const gapFrames = allCapturedCalleeEntries.filter(
      (c) => c.seq > prev.seq && c.seq < next.seq,
    );
    if (
      gapFrames.length > 0 &&
      assessCalleeReplayingCaller({
        calleeTargetEntries: gapFrames,
        allCallerEntries: upToRecoveryCallerEntries,
        allCalleeEntries: [...upToRecoveryCalleeEntries, ...gapFrames],
        profile,
      }).status === "contradiction"
    ) {
      return makeFail(
        "recovery",
        "contradictory_echo_observation",
        true,
        [missingToken],
        measured,
      );
    }
    return makeFail("recovery", missingReason, true, [missingToken], measured);
  }
  return null;
}

function assessCalleeReplayingCaller({
  calleeTargetEntries,
  requiredIndependentCalleeEntries = [],
  allCallerEntries,
  allCalleeEntries,
  profile,
}) {
  const targetCalleeSeqs = new Set(calleeTargetEntries.map((c) => c.seq));
  const sortedNonTargetCallee = allCalleeEntries
    .filter((c) => c.packet.attribution && !targetCalleeSeqs.has(c.seq))
    .map((c) => ({
      ...c,
      audible: isAudibleFrame(c.packet, profile),
      pcm: pcmKey(c.packet),
    }))
    .sort((a, b) => a.arrivalMs - b.arrivalMs || a.seq - b.seq);

  const candidateCallers = allCallerEntries
    .filter(
      (entry) =>
        !entry.packet.speech.likelyEcho &&
        isAudibleFrame(entry.packet, profile),
    )
    .sort((a, b) => a.arrivalMs - b.arrivalMs || a.seq - b.seq);
  const sortedTargetCallee = [...calleeTargetEntries].sort(
    (a, b) => a.arrivalMs - b.arrivalMs || a.seq - b.seq,
  );
  const timestamps = [
    ...new Set([
      ...candidateCallers.map((c) => c.arrivalMs),
      ...sortedTargetCallee.map((d) => d.arrivalMs),
      ...sortedNonTargetCallee.map((n) => n.arrivalMs),
    ]),
  ].sort((a, b) => a - b);

  const establishedCallee = [];
  const nonEchoCaller = [];
  const verdictByCalleeSeq = new Map();
  let callerIdx = 0;
  let targetIdx = 0;
  let nonTargetIdx = 0;

  const evaluateAgainstNonEchoCaller = (entry, entryPcm) => {
    if (nonEchoCaller.length === 0) return false;
    if (nonEchoCaller.some((c) => c.pcm === entryPcm)) return true;
    const orderedCaller = [...nonEchoCaller].sort((a, b) => a.seq - b.seq);
    const reverseRefs = splitContiguousSequenceRuns(orderedCaller).map(
      (run) => {
        const ref = new ConfirmationEchoReference();
        for (const item of run) ref.recordSent(item.packet.payload);
        return ref;
      },
    );
    return evaluateRefList(reverseRefs, muLawToPcm16(entry.packet.payload));
  };

  for (const ts of timestamps) {
    while (
      callerIdx < candidateCallers.length &&
      candidateCallers[callerIdx].arrivalMs === ts
    ) {
      const entry = candidateCallers[callerIdx];
      callerIdx += 1;
      const pcm = pcmKey(entry.packet);
      // Only established callee frames strictly earlier than this caller frame
      // (arrivalMs < ts) may act as independent prior callee source.
      const priorCallee = establishedCallee.filter((c) => c.arrivalMs < ts);
      if (priorCallee.some((c) => c.audible && c.pcm === pcm)) continue;
      if (priorCallee.some((c) => c.audible)) {
        const orderedPriorCallee = [...priorCallee].sort(
          (a, b) => a.seq - b.seq,
        );
        const forwardRefs = splitContiguousSequenceRuns(orderedPriorCallee).map(
          (run) => {
            const ref = new ConfirmationEchoReference();
            for (const item of run) ref.recordSent(item.packet.payload);
            return ref;
          },
        );
        if (
          evaluateRefList(forwardRefs, muLawToPcm16(entry.packet.payload)) ===
          true
        ) {
          continue;
        }
      }
      nonEchoCaller.push({ ...entry, pcm });
    }

    const establishedAtTs = [];
    while (
      targetIdx < sortedTargetCallee.length &&
      sortedTargetCallee[targetIdx].arrivalMs === ts
    ) {
      const dEntry = sortedTargetCallee[targetIdx];
      targetIdx += 1;
      const dAudible = isAudibleFrame(dEntry.packet, profile);
      if (!dAudible) {
        if (dEntry.packet.attribution) {
          establishedAtTs.push({
            ...dEntry,
            audible: false,
            pcm: pcmKey(dEntry.packet),
          });
        }
        continue;
      }
      const dPcm = pcmKey(dEntry.packet);
      const verdict = evaluateAgainstNonEchoCaller(dEntry, dPcm);
      verdictByCalleeSeq.set(dEntry.seq, verdict);
      if (verdict === true) {
        return { status: "contradiction", verdictByCalleeSeq };
      }
      // Only provably independent target callee frames (verdict === false)
      // become established callee source for strictly later caller frames.
      if (verdict === false && dEntry.packet.attribution) {
        establishedAtTs.push({ ...dEntry, audible: true, pcm: dPcm });
      }
    }
    while (
      nonTargetIdx < sortedNonTargetCallee.length &&
      sortedNonTargetCallee[nonTargetIdx].arrivalMs === ts
    ) {
      const nEntry = sortedNonTargetCallee[nonTargetIdx];
      nonTargetIdx += 1;
      if (!nEntry.audible) {
        establishedAtTs.push(nEntry);
        continue;
      }
      // Non-target callee frames become established callee source only for
      // strictly later caller frames, and never if they replay an earlier or
      // simultaneous non-echo caller frame.
      const verdict = evaluateAgainstNonEchoCaller(nEntry, nEntry.pcm);
      if (verdict !== true) {
        establishedAtTs.push(nEntry);
      }
    }
    if (establishedAtTs.length > 0) {
      establishedCallee.push(...establishedAtTs);
    }
  }

  if (requiredIndependentCalleeEntries.length > 0) {
    const audibleRequired = requiredIndependentCalleeEntries.filter((entry) =>
      isAudibleFrame(entry.packet, profile),
    );
    const hasReliableIndependent = audibleRequired.some(
      (entry) => verdictByCalleeSeq.get(entry.seq) === false,
    );
    const hasUnreliable = audibleRequired.some(
      (entry) => verdictByCalleeSeq.get(entry.seq) === undefined,
    );
    if (!hasReliableIndependent && hasUnreliable) {
      return { status: "inconclusive", verdictByCalleeSeq };
    }
  }

  return { status: "clean", verdictByCalleeSeq };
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
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  return (
    a.callIdHash === b.callIdHash &&
    a.playbackIdHash === b.playbackIdHash &&
    a.playbackGeneration === b.playbackGeneration
  );
}

function assertSameDuplicateAudio(first, duplicate) {
  if (pcmKey(first) !== pcmKey(duplicate)) {
    throw new Error("conflicting_audio_for_duplicate_sequence");
  }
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

const EXPECTED_STAGE_EVENT_TYPE = Object.freeze({
  barge_in: Object.freeze({
    fault: "barge_in",
    recovery: "audio_resumed",
  }),
  echo: Object.freeze({
    fault: "echo_observed",
    recovery: "audio_resumed",
  }),
});

function checkOptionalStageIdentity(
  stageObj,
  trigger,
  stage,
  faultVerified = false,
  measured = null,
) {
  if (Object.hasOwn(stageObj, "type") && stageObj.type !== undefined) {
    const expectedType = EXPECTED_STAGE_EVENT_TYPE[trigger.kind]?.[stage];
    if (stageObj.type !== expectedType) {
      return makeFail(
        stage,
        stage === "fault" ? "invalid_fault_type" : "invalid_recovery_type",
        faultVerified,
        [],
        measured,
      );
    }
  }
  if (
    Object.hasOwn(stageObj, "callIdHash") &&
    stageObj.callIdHash !== undefined &&
    stageObj.callIdHash !== trigger.callIdHash
  ) {
    return makeFail(stage, "call_mismatch", faultVerified, [], measured);
  }
  if (
    Object.hasOwn(stageObj, "sessionIdHash") &&
    stageObj.sessionIdHash !== undefined &&
    stageObj.sessionIdHash !== trigger.sessionIdHash
  ) {
    return makeFail(stage, "session_mismatch", faultVerified, [], measured);
  }
  if (
    Object.hasOwn(stageObj, "generation") &&
    stageObj.generation !== undefined &&
    stageObj.generation !== trigger.generation
  ) {
    return makeFail(stage, "generation_mismatch", faultVerified, [], measured);
  }
  if (
    Object.hasOwn(stageObj, "triggerId") &&
    stageObj.triggerId !== undefined &&
    (typeof trigger.triggerId !== "string" ||
      trigger.triggerId.trim().length === 0 ||
      stageObj.triggerId !== trigger.triggerId)
  ) {
    return makeFail(stage, "trigger_mismatch", faultVerified, [], measured);
  }
  return null;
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
  vadGate,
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

  // Fault stage: validate only packets up to fault.atMs so recovery-only
  // missing or invalid observations never get blamed on the fault stage.
  const faultPackets = capture.packets.filter(
    (packet) => packet.arrivalMs <= fault.atMs,
  );
  const faultCalleeWrapped = calleeWrapped.filter(
    (entry) => entry.arrivalMs <= fault.atMs,
  );
  const faultCallerWrapped = callerWrapped.filter(
    (entry) => entry.arrivalMs <= fault.atMs,
  );

  for (const { packet } of faultCallerWrapped) {
    if (packet.attribution !== null && packet.attribution !== undefined) {
      return makeFail("fault", "unexpected_caller_attribution");
    }
    if (packet.speech === undefined || packet.speech === null) {
      return makeFail("fault", "invalid_caller_speech_evidence", false, [
        "caller_vad_echo_observations",
      ]);
    }
    const check = validateSpeechObject(packet.speech);
    if (!check.ok) {
      return makeFail("fault", check.reason);
    }
    if (packet.speech.speechCandidate && !isAudibleFrame(packet, profile)) {
      return makeFail("fault", "speech_evidence_contradicts_silent_payload");
    }
  }

  let faultCallerEntries;
  try {
    ({ uniqueEntries: faultCallerEntries } = dedupWrappedEntries(
      faultCallerWrapped,
      (first, duplicate) => {
        if (!sameSpeechEvidence(first.speech, duplicate.speech)) {
          throw new Error("conflicting_caller_speech_for_duplicate_sequence");
        }
        assertSameDuplicateAudio(first, duplicate);
      },
    ));
  } catch (error) {
    return makeFail(
      "fault",
      error?.message || "conflicting_caller_speech_for_duplicate_sequence",
    );
  }

  for (const { packet } of faultCalleeWrapped) {
    if (packet.attribution === null || packet.attribution === undefined) {
      continue;
    }
    if (!hasValidCalleeAttribution(packet.attribution, trigger.callIdHash)) {
      return makeFail("fault", "malformed_attribution", false, [
        "callee_playback_attribution",
      ]);
    }
  }

  let faultCutoff;
  try {
    faultCutoff = measurePlaybackCutoff(faultPackets, selector);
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
      oldPlaybackGeneration: faultCutoff.oldPlaybackGeneration,
      oldPlaybackIdHash: faultCutoff.oldPlaybackIdHash,
      newPlaybackGeneration: faultCutoff.newPlaybackGeneration,
      newPlaybackIdHash: faultCutoff.newPlaybackIdHash,
      precisionMs: faultCutoff.precisionMs,
      determinable: faultCutoff.determinable,
      reasons: [...faultCutoff.reasons],
      bargeInStartMs: faultCutoff.bargeInStartMs,
      lastOldFrameArrivalMs: faultCutoff.lastOldFrame?.arrivalMs ?? null,
      firstNewFrameArrivalMs: faultCutoff.firstNewFrame?.arrivalMs ?? null,
      residualFrameCount: faultCutoff.residualFrameCount,
      residualAudibleFrameCount: faultCutoff.residualAudibleFrameCount,
      residualSilentFrameCount: faultCutoff.residualSilentFrameCount,
      cutoffDelayMs: faultCutoff.cutoffDelayMs,
      bargeInCutoffMs: faultCutoff.bargeInCutoffMs,
      counts: { ...faultCutoff.counts },
    },
  };

  const fullTrackHasNoLoss =
    verified.bidirectional.tracks.callee.analysis.lostPacketCount === 0 &&
    verified.bidirectional.tracks.caller.analysis.lostPacketCount === 0;
  const faultBlockingReasons = faultCutoff.reasons.filter((reason) => {
    if (RECOVERY_ONLY_CUTOFF_REASONS.has(reason)) return false;
    if (reason === CUTOFF_REASONS.PACKET_LOSS_PRESENT && fullTrackHasNoLoss) {
      return false;
    }
    return true;
  });
  if (faultBlockingReasons.length > 0) {
    if (
      faultCutoff.bargeInStartMs === null &&
      faultBlockingReasons.length === 1 &&
      faultBlockingReasons[0] === CUTOFF_REASONS.NO_CALLER_BARGE_IN_OBSERVED &&
      callerWrapped.some(
        (entry) =>
          entry.arrivalMs > fault.atMs &&
          plainObject(entry.packet.speech) &&
          entry.packet.speech.speechCandidate === true &&
          entry.packet.speech.likelyEcho === false,
      )
    ) {
      return makeFail(
        "fault",
        "barge_in_after_fault_observation",
        false,
        [],
        measured,
      );
    }
    return makeFail(
      "fault",
      "unverified_barge_in_cutoff",
      false,
      faultBlockingReasons,
      measured,
    );
  }

  if (
    faultCutoff.bargeInStartMs === null ||
    faultCutoff.lastOldFrame === null
  ) {
    return makeFail(
      "fault",
      "unverified_barge_in_cutoff",
      false,
      faultCutoff.reasons,
      measured,
    );
  }

  if (faultCutoff.lastOldFrame.arrivalMs < trigger.triggeredAtMs) {
    return makeFail(
      "fault",
      "old_playback_ended_before_trigger",
      false,
      [],
      measured,
    );
  }

  const callerOnsetEntries = [];
  let inSpeech = false;
  for (const entry of faultCallerEntries) {
    const speech = entry.packet.speech;
    if (speech.speechCandidate === true && speech.likelyEcho === false) {
      if (!inSpeech) callerOnsetEntries.push(entry);
      inSpeech = true;
    } else {
      inSpeech = false;
    }
  }
  const matchingOnsetEntries = callerOnsetEntries.filter(
    (entry) => entry.arrivalMs === faultCutoff.bargeInStartMs,
  );
  if (matchingOnsetEntries.length === 0) {
    return makeFail("fault", "unverified_barge_in_cutoff", false, [], measured);
  }

  if (dispatchedAtMs !== undefined) {
    const maxPreDispatchCallerSeq = maxSeqBefore(
      faultCallerEntries,
      dispatchedAtMs,
      false,
    );
    if (
      faultCutoff.bargeInStartMs < dispatchedAtMs ||
      matchingOnsetEntries.some((entry) => entry.seq <= maxPreDispatchCallerSeq)
    ) {
      return makeFail("fault", "fault_before_dispatch", false, [], measured);
    }
  }

  const maxPreTriggerCallerSeq = maxSeqBefore(
    faultCallerEntries,
    trigger.triggeredAtMs,
    false,
  );
  if (
    faultCutoff.bargeInStartMs < activeWindowStartMs ||
    matchingOnsetEntries.some((entry) => entry.seq <= maxPreTriggerCallerSeq)
  ) {
    return makeFail("fault", "barge_in_before_trigger", false, [], measured);
  }

  if (faultCutoff.bargeInStartMs > fault.atMs) {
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
    fault.bargeInStartMs !== faultCutoff.bargeInStartMs
  ) {
    return makeFail(
      "fault",
      "self_reported_metric_mismatch",
      false,
      [],
      measured,
    );
  }

  // Check cross-generation arrival & unwrapped-sequence progression across all
  // validly attributed callee packets (skip null/malformed recovery-window
  // attributions so Phase 2 attributes those to recovery).
  const validCalleeWrapped = calleeWrapped.filter((entry) =>
    hasValidCalleeAttribution(entry.packet.attribution, trigger.callIdHash),
  );
  const { uniqueEntries: validCalleeEntries } =
    dedupWrappedEntries(validCalleeWrapped);
  if (
    hasStaleOldAfterNew(validCalleeEntries, selector) ||
    hasPlaybackProgressionViolation(validCalleeEntries)
  ) {
    return makeFail(
      "fault",
      "stale_old_playback_after_new_generation",
      false,
      [],
      measured,
    );
  }

  if (
    faultCutoff.firstNewFrame !== null &&
    faultCutoff.firstNewFrame.arrivalMs < faultCutoff.bargeInStartMs
  ) {
    return makeFail(
      "fault",
      "new_playback_started_before_barge_in",
      false,
      [],
      measured,
    );
  }

  let faultCalleeEntries;
  try {
    ({ uniqueEntries: faultCalleeEntries } = dedupWrappedEntries(
      faultCalleeWrapped,
      (first, duplicate) => {
        if (!sameAttribution(first.attribution, duplicate.attribution)) {
          throw new Error("conflicting_attribution_for_duplicate_sequence");
        }
        assertSameDuplicateAudio(first, duplicate);
      },
    ));
  } catch (error) {
    return makeFail(
      "fault",
      error?.message || "conflicting_attribution_for_duplicate_sequence",
      false,
      [],
      measured,
    );
  }
  const hasPostFaultOldCallee = validCalleeEntries.some(
    (entry) =>
      entry.arrivalMs > fault.atMs &&
      samePlayback(
        entry.packet.attribution,
        selector.oldPlaybackIdHash,
        selector.oldPlaybackGeneration,
      ),
  );
  if (
    !hasPostFaultOldCallee &&
    Object.hasOwn(fault, "bargeInCutoffMs") &&
    fault.bargeInCutoffMs !== faultCutoff.bargeInCutoffMs
  ) {
    return makeFail(
      "fault",
      "self_reported_metric_mismatch",
      false,
      [],
      measured,
    );
  }

  // Fault-window explicit playback reference checks
  for (const entry of faultCallerEntries) {
    const { referencePlaybackIdHash, referencePlaybackGeneration } =
      entry.packet.speech;
    if (referencePlaybackIdHash === undefined) continue;
    const calleeUpToEntry = faultCalleeEntries.filter(
      (c) => c.arrivalMs <= entry.arrivalMs && c.packet.attribution,
    );
    if (calleeUpToEntry.length === 0) {
      return makeFail(
        "fault",
        "cross_playback_echo_reference",
        false,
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
        "fault",
        "cross_playback_echo_reference",
        false,
        [],
        measured,
      );
    }
  }

  // Fault-window formal ConfirmationEchoReference & direct replay contradiction check
  const faultEchoError = verifyCallerEchoObservations({
    windowCallerEntries: faultCallerEntries,
    allCallerEntries: faultCallerEntries,
    allCalleeEntries: faultCalleeEntries,
    allCapturedCalleeEntries: validCalleeEntries,
    trigger,
    profile,
    vadGate,
    stage: "fault",
    faultVerified: false,
    measured,
    allowFallbackLatestRef: true,
  });
  if (faultEchoError) return faultEchoError;

  // Recovery stage (faultVerified = true)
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

  const recoveryIdentityError = checkOptionalStageIdentity(
    recovery,
    trigger,
    "recovery",
    true,
    measured,
  );
  if (recoveryIdentityError) return recoveryIdentityError;

  if (
    Object.hasOwn(recovery, "channelIdHash") &&
    recovery.channelIdHash !== trigger.channelIdHash
  ) {
    return makeFail("recovery", "channel_mismatch", true, [], measured);
  }

  if (recovery.echoAssessment !== "checked_non_echo") {
    return makeFail("recovery", "missing_recovery_proof", true, [], measured);
  }

  // Validate post-fault packets before invoking full measurePlaybackCutoff so
  // recovery-only missing/invalid fields are attributed to recovery.
  const postFaultCallerWrapped = callerWrapped.filter(
    (entry) => entry.arrivalMs > fault.atMs,
  );
  for (const { packet } of postFaultCallerWrapped) {
    if (packet.attribution !== null && packet.attribution !== undefined) {
      return makeFail(
        "recovery",
        "unexpected_caller_attribution",
        true,
        [],
        measured,
      );
    }
    if (packet.speech === undefined || packet.speech === null) {
      return makeFail(
        "recovery",
        "invalid_caller_speech_evidence",
        true,
        ["caller_vad_echo_observations"],
        measured,
      );
    }
    const check = validateSpeechObject(packet.speech);
    if (!check.ok) {
      return makeFail("recovery", check.reason, true, [], measured);
    }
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

  const postFaultCalleeWrapped = calleeWrapped.filter(
    (entry) => entry.arrivalMs > fault.atMs,
  );
  for (const { packet } of postFaultCalleeWrapped) {
    if (packet.attribution === null || packet.attribution === undefined) {
      continue;
    }
    if (!hasValidCalleeAttribution(packet.attribution, trigger.callIdHash)) {
      return makeFail(
        "recovery",
        "malformed_attribution",
        true,
        ["callee_playback_attribution"],
        measured,
      );
    }
  }

  let callerEntries;
  try {
    ({ uniqueEntries: callerEntries } = dedupWrappedEntries(
      callerWrapped,
      (first, duplicate) => {
        if (!sameSpeechEvidence(first.speech, duplicate.speech)) {
          throw new Error("conflicting_caller_speech_for_duplicate_sequence");
        }
        assertSameDuplicateAudio(first, duplicate);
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

  let calleeEntries;
  try {
    ({ uniqueEntries: calleeEntries } = dedupWrappedEntries(
      calleeWrapped,
      (first, duplicate) => {
        if (!sameAttribution(first.attribution, duplicate.attribution)) {
          throw new Error("conflicting_attribution_for_duplicate_sequence");
        }
        assertSameDuplicateAudio(first, duplicate);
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

  let cutoff;
  try {
    cutoff = measurePlaybackCutoff(capture.packets, selector);
  } catch (error) {
    const message = error?.message || "invalid_barge_in_capture";
    return makeFail(
      "recovery",
      message,
      true,
      missingObservationsForCutoffError(message),
      measured,
    );
  }

  measured.cutoff = {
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
  };

  if (!cutoff.determinable) {
    return makeFail(
      "recovery",
      "unverified_barge_in_recovery",
      true,
      cutoff.reasons,
      measured,
    );
  }

  if (cutoff.bargeInStartMs !== faultCutoff.bargeInStartMs) {
    return makeFail(
      "recovery",
      "unverified_barge_in_recovery",
      true,
      [],
      measured,
    );
  }

  if (cutoff.firstNewFrame.arrivalMs < cutoff.bargeInStartMs) {
    return makeFail(
      "recovery",
      "new_playback_started_before_barge_in",
      true,
      [],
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
    Object.hasOwn(fault, "bargeInCutoffMs") &&
    fault.bargeInCutoffMs !== cutoff.bargeInCutoffMs
  ) {
    return makeFail(
      "recovery",
      "self_reported_metric_mismatch",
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

  if (hasPlaybackProgressionViolation(calleeEntries)) {
    return makeFail(
      "recovery",
      "stale_old_playback_after_new_generation",
      true,
      [],
      measured,
    );
  }

  const maxPreRecoveryCalleeSeq = maxSeqBefore(calleeEntries, fault.atMs, true);
  const upToRecoveryCalleeEntries = calleeEntries.filter(
    (entry) => entry.arrivalMs <= recovery.atMs,
  );
  const allRecoveryWindowCalleeEntries = upToRecoveryCalleeEntries.filter(
    (entry) => entry.arrivalMs > fault.atMs,
  );
  const recoveryCalleeEntries = allRecoveryWindowCalleeEntries.filter(
    (entry) =>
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
  const upToRecoveryCallerEntries = callerEntries.filter(
    (entry) => entry.arrivalMs <= recovery.atMs,
  );
  const allRecoveryWindowCallerEntries = upToRecoveryCallerEntries.filter(
    (entry) => entry.arrivalMs > fault.atMs,
  );
  const recoveryCallerEntries = allRecoveryWindowCallerEntries.filter(
    (entry) => entry.seq > maxPreRecoveryCallerSeq,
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
  if (returnsEcho(allRecoveryWindowCallerEntries)) {
    return makeFail(
      "recovery",
      "residual_echo_in_recovery_window",
      true,
      [],
      measured,
    );
  }
  if (
    leavesSpeechUnchecked(
      allRecoveryWindowCallerEntries,
      upToRecoveryCalleeEntries,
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

  const bargeInCallerGapError = verifyRecoveryCallerSequenceCompleteness({
    upToRecoveryCallerEntries,
    allCapturedCallerEntries: callerEntries,
    upToRecoveryCalleeEntries,
    allCapturedCalleeEntries: validCalleeEntries,
    maxPreRecoveryCallerSeq,
    faultAtMs: fault.atMs,
    activeWindowStartMs,
    trigger,
    profile,
    vadGate,
    measured,
    allowFallbackLatestRef: true,
  });
  if (bargeInCallerGapError) return bargeInCallerGapError;

  // Recovery-window explicit playback reference checks (include late-reordered frames)
  const latestFaultCallee = latestAttributedPlayback(faultCalleeEntries);
  for (const entry of allRecoveryWindowCallerEntries) {
    const { referencePlaybackIdHash, referencePlaybackGeneration } =
      entry.packet.speech;
    if (referencePlaybackIdHash === undefined) continue;
    const isFresh = entry.seq > maxPreRecoveryCallerSeq;
    const calleeBeforeEntry = upToRecoveryCalleeEntries.filter(
      (c) => c.arrivalMs < entry.arrivalMs && c.packet.attribution,
    );
    const calleeAtSameMs = upToRecoveryCalleeEntries.filter(
      (c) => c.arrivalMs === entry.arrivalMs && c.packet.attribution,
    );
    const latestAtSameMs = latestAttributedPlayback(calleeAtSameMs);
    const matchesSameMsLatest =
      latestAtSameMs !== null &&
      samePlayback(
        latestAtSameMs,
        referencePlaybackIdHash,
        referencePlaybackGeneration,
      );
    if (
      referencePlaybackGeneration < trigger.playbackGeneration ||
      (calleeBeforeEntry.length === 0 && !matchesSameMsLatest)
    ) {
      return makeFail(
        "recovery",
        "invalid_echo_recovery_reference",
        true,
        [],
        measured,
      );
    }
    const latestCallee =
      calleeBeforeEntry.length > 0
        ? calleeBeforeEntry[calleeBeforeEntry.length - 1]
        : null;
    const matchesLatest =
      latestCallee !== null &&
      samePlayback(
        latestCallee.packet.attribution,
        referencePlaybackIdHash,
        referencePlaybackGeneration,
      );
    const matchesFaultActive =
      latestFaultCallee !== null &&
      samePlayback(
        latestFaultCallee,
        referencePlaybackIdHash,
        referencePlaybackGeneration,
      );
    if (
      !(
        matchesLatest ||
        (!isFresh && matchesFaultActive) ||
        matchesSameMsLatest
      )
    ) {
      return makeFail(
        "recovery",
        "invalid_echo_recovery_reference",
        true,
        [],
        measured,
      );
    }
  }

  const recoveryEchoError = verifyCallerEchoObservations({
    windowCallerEntries: allRecoveryWindowCallerEntries,
    allCallerEntries: upToRecoveryCallerEntries,
    allCalleeEntries: upToRecoveryCalleeEntries,
    allCapturedCalleeEntries: validCalleeEntries,
    trigger,
    profile,
    vadGate,
    stage: "recovery",
    faultVerified: true,
    measured,
    allowFallbackLatestRef: true,
  });
  if (recoveryEchoError) return recoveryEchoError;

  const recoveryContradictionCalleeEntries = upToRecoveryCalleeEntries.filter(
    (entry) =>
      entry.arrivalMs > fault.atMs ||
      samePlayback(
        entry.packet.attribution,
        recovery.playbackIdHash,
        recovery.playbackGeneration,
      ),
  );
  const replayAssessment = assessCalleeReplayingCaller({
    calleeTargetEntries: recoveryContradictionCalleeEntries,
    requiredIndependentCalleeEntries: recoveryCalleeEntries,
    allCallerEntries: upToRecoveryCallerEntries,
    allCalleeEntries: upToRecoveryCalleeEntries,
    profile,
  });
  if (replayAssessment.status === "contradiction") {
    return makeFail(
      "recovery",
      "contradictory_echo_observation",
      true,
      [],
      measured,
    );
  }
  if (replayAssessment.status === "inconclusive") {
    return makeFail(
      "recovery",
      "unreliable_echo_observation",
      true,
      [
        "reliable_echo_reference_observation",
        "reliable_independent_recovery_audio",
      ],
      measured,
    );
  }

  const bargeInCalleeGapError = verifyRecoveryCalleeSequenceCompleteness({
    upToRecoveryCalleeEntries,
    allCapturedCalleeEntries: calleeEntries,
    upToRecoveryCallerEntries,
    maxPreRecoveryCalleeSeq,
    faultAtMs: fault.atMs,
    activeWindowStartMs,
    bargeInStartMs: cutoff.bargeInStartMs,
    profile,
    measured,
  });
  if (bargeInCalleeGapError) return bargeInCalleeGapError;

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
  vadGate,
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
        assertSameDuplicateAudio(first, duplicate);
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
        assertSameDuplicateAudio(first, duplicate);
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
      entry.arrivalMs < firstActiveEcho.arrivalMs &&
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

  const { uniqueEntries: allValidCalleeEntries } = dedupWrappedEntries(
    calleeWrapped.filter((entry) =>
      hasValidCalleeAttribution(entry.packet.attribution, trigger.callIdHash),
    ),
  );

  const faultEchoError = verifyCallerEchoObservations({
    windowCallerEntries: faultCallerEntries,
    allCallerEntries: faultCallerEntries,
    allCalleeEntries: faultCalleeEntries,
    allCapturedCalleeEntries: allValidCalleeEntries,
    trigger,
    profile,
    vadGate,
    stage: "fault",
    faultVerified: false,
    measured: null,
    allowFallbackLatestRef: false,
  });
  if (faultEchoError) return faultEchoError;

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

  const recoveryIdentityError = checkOptionalStageIdentity(
    recovery,
    trigger,
    "recovery",
    true,
    measured,
  );
  if (recoveryIdentityError) return recoveryIdentityError;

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
        assertSameDuplicateAudio(first, duplicate);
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
        assertSameDuplicateAudio(first, duplicate);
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

  const allRecoveryWindowCallerEntries = upToRecoveryCallerEntries.filter(
    (entry) => entry.arrivalMs > fault.atMs,
  );
  const callerRecoveryEntries = allRecoveryWindowCallerEntries.filter(
    (entry) => entry.seq > maxPreRecoveryCallerSeq,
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
  if (returnsEcho(allRecoveryWindowCallerEntries)) {
    return makeFail(
      "recovery",
      "residual_echo_in_recovery_window",
      true,
      [],
      measured,
    );
  }
  if (
    leavesSpeechUnchecked(
      allRecoveryWindowCallerEntries,
      upToRecoveryCalleeEntries,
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

  let allCapturedCallerEntries;
  try {
    ({ uniqueEntries: allCapturedCallerEntries } = dedupWrappedEntries(
      callerWrapped,
      (first, duplicate) => {
        if (
          plainObject(first.speech) &&
          plainObject(duplicate.speech) &&
          !sameSpeechEvidence(first.speech, duplicate.speech)
        ) {
          throw new Error("conflicting_caller_speech_for_duplicate_sequence");
        }
        assertSameDuplicateAudio(first, duplicate);
      },
    ));
    dedupWrappedEntries(calleeWrapped, (first, duplicate) => {
      if (
        first.attribution !== undefined &&
        duplicate.attribution !== undefined &&
        !sameAttribution(first.attribution, duplicate.attribution)
      ) {
        throw new Error("conflicting_attribution_for_duplicate_sequence");
      }
      assertSameDuplicateAudio(first, duplicate);
    });
  } catch (error) {
    return makeFail(
      "recovery",
      error?.message || "conflicting_audio_for_duplicate_sequence",
      true,
      [],
      measured,
    );
  }
  const echoCallerGapError = verifyRecoveryCallerSequenceCompleteness({
    upToRecoveryCallerEntries,
    allCapturedCallerEntries,
    upToRecoveryCalleeEntries,
    allCapturedCalleeEntries: allValidCalleeEntries,
    maxPreRecoveryCallerSeq,
    faultAtMs: fault.atMs,
    activeWindowStartMs,
    trigger,
    profile,
    vadGate,
    measured,
    allowFallbackLatestRef: false,
  });
  if (echoCallerGapError) return echoCallerGapError;

  const resolvedRefByEntry = new Map();
  const latestFaultCallee = latestAttributedPlayback(faultCalleeEntries);
  for (const entry of allRecoveryWindowCallerEntries) {
    const isFresh = entry.seq > maxPreRecoveryCallerSeq;
    const calleeBeforeEntry = upToRecoveryCalleeEntries.filter(
      (c) => c.arrivalMs < entry.arrivalMs,
    );
    const calleeAtSameMs = upToRecoveryCalleeEntries.filter(
      (c) => c.arrivalMs === entry.arrivalMs,
    );
    const { referencePlaybackIdHash, referencePlaybackGeneration } =
      entry.packet.speech;
    if (referencePlaybackIdHash !== undefined) {
      const latestAtSameMs = latestAttributedPlayback(calleeAtSameMs);
      const matchesSameMsLatest =
        latestAtSameMs !== null &&
        samePlayback(
          latestAtSameMs,
          referencePlaybackIdHash,
          referencePlaybackGeneration,
        );
      if (
        referencePlaybackGeneration < trigger.playbackGeneration ||
        (calleeBeforeEntry.length === 0 && !matchesSameMsLatest)
      ) {
        return makeFail(
          "recovery",
          "invalid_echo_recovery_reference",
          true,
          [],
          measured,
        );
      }
      const latestCallee =
        calleeBeforeEntry.length > 0
          ? calleeBeforeEntry[calleeBeforeEntry.length - 1]
          : null;
      const matchesLatest =
        latestCallee !== null &&
        samePlayback(
          latestCallee.packet.attribution,
          referencePlaybackIdHash,
          referencePlaybackGeneration,
        );
      const matchesFaultActive =
        latestFaultCallee !== null &&
        samePlayback(
          latestFaultCallee,
          referencePlaybackIdHash,
          referencePlaybackGeneration,
        );
      if (
        !(
          matchesLatest ||
          (!isFresh && matchesFaultActive) ||
          matchesSameMsLatest
        )
      ) {
        return makeFail(
          "recovery",
          "invalid_echo_recovery_reference",
          true,
          [],
          measured,
        );
      }
      resolvedRefByEntry.set(entry, {
        playbackIdHash: referencePlaybackIdHash,
        playbackGeneration: referencePlaybackGeneration,
      });
    } else if (
      isFresh &&
      entry.packet.speech.speechCandidate &&
      entry.packet.speech.echoChecked &&
      !entry.packet.speech.likelyEcho
    ) {
      const candidates = new Map();
      for (const c of calleeBeforeEntry) {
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
          [
            "audible_assistant_playback_before_echo",
            "echo_checked_recovery_frames",
          ],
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
      resolvedRefByEntry.set(entry, only);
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

  const recoveryEchoError = verifyCallerEchoObservations({
    windowCallerEntries: allRecoveryWindowCallerEntries,
    allCallerEntries: upToRecoveryCallerEntries,
    allCalleeEntries: upToRecoveryCalleeEntries,
    allCapturedCalleeEntries: allValidCalleeEntries,
    trigger,
    profile,
    vadGate,
    stage: "recovery",
    faultVerified: true,
    measured,
    allowFallbackLatestRef: false,
  });
  if (recoveryEchoError) return recoveryEchoError;

  const allRecoveryWindowCalleeEntries = upToRecoveryCalleeEntries.filter(
    (entry) => entry.arrivalMs > fault.atMs,
  );
  const rawCalleeRecoveryEntries = allRecoveryWindowCalleeEntries.filter(
    (entry) => entry.seq > maxPreRecoveryCalleeSeq,
  );
  if (rawCalleeRecoveryEntries.length === 0) {
    return makeFail("recovery", "missing_recovery_audio", true, [], measured);
  }
  if (
    allRecoveryWindowCalleeEntries.some(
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

  const sortedCalleeUpToRecovery = [...upToRecoveryCalleeEntries].sort(
    (a, b) => a.seq - b.seq,
  );
  for (const callerEntry of checkedNonEchoCallerEntries) {
    const targetRef = resolvedRefByEntry.get(callerEntry);
    const callerPcm = pcmKey(callerEntry.packet);
    const callerSamples = muLawToPcm16(callerEntry.packet.payload);
    for (let idx = 1; idx < sortedCalleeUpToRecovery.length; idx += 1) {
      const prev = sortedCalleeUpToRecovery[idx - 1];
      const next = sortedCalleeUpToRecovery[idx];
      if (next.seq > prev.seq + 1 && prev.arrivalMs < callerEntry.arrivalMs) {
        const missingGapFrames = allValidCalleeEntries.filter(
          (c) => c.seq > prev.seq && c.seq < next.seq,
        );
        if (missingGapFrames.length > 0) {
          const directMatch = missingGapFrames.some(
            (c) =>
              isAudibleFrame(c.packet, profile) &&
              pcmKey(c.packet) === callerPcm,
          );
          const combinedEcho =
            targetRef !== undefined
              ? analyzeCapturedEchoReference(
                  [...upToRecoveryCalleeEntries, ...missingGapFrames],
                  targetRef,
                )?.combinedRef.isLikelyEcho(callerSamples)
              : undefined;
          if (directMatch || combinedEcho === true) {
            return makeFail(
              "recovery",
              "contradictory_echo_observation",
              true,
              ["complete_callee_echo_reference"],
              measured,
            );
          }
        }
        return makeFail(
          "recovery",
          "missing_echo_observations",
          true,
          ["complete_callee_echo_reference", "echo_checked_recovery_frames"],
          measured,
        );
      }
    }
  }

  const echoCalleeGapError = verifyRecoveryCalleeSequenceCompleteness({
    upToRecoveryCalleeEntries,
    allCapturedCalleeEntries: allValidCalleeEntries,
    upToRecoveryCallerEntries,
    maxPreRecoveryCalleeSeq,
    faultAtMs: fault.atMs,
    activeWindowStartMs,
    profile,
    measured,
    missingReason: "missing_echo_observations",
    missingToken: "complete_callee_echo_reference",
  });
  if (echoCalleeGapError) return echoCalleeGapError;

  const latestRaw =
    rawCalleeRecoveryEntries[rawCalleeRecoveryEntries.length - 1];
  const targetRecoveryPlayback = hasRecoveryPlaybackId
    ? {
        playbackIdHash: recovery.playbackIdHash,
        playbackGeneration: recovery.playbackGeneration,
      }
    : {
        playbackIdHash: latestRaw.packet.attribution.playbackIdHash,
        playbackGeneration: latestRaw.packet.attribution.playbackGeneration,
      };

  const targetRecoveryCalleeEntries = calleeRecoveryEntries.filter((entry) =>
    samePlayback(
      entry.packet.attribution,
      targetRecoveryPlayback.playbackIdHash,
      targetRecoveryPlayback.playbackGeneration,
    ),
  );
  const hasAudibleTargetRecovery = targetRecoveryCalleeEntries.some((entry) =>
    isAudibleFrame(entry.packet, profile),
  );
  if (!hasAudibleTargetRecovery) {
    return makeFail("recovery", "silent_recovery_audio", true, [], measured);
  }

  // Finding #2: checked_non_echo caller evidence must bind to the same
  // playback ID + generation as the audible recovery audio.
  const hasMatchingNonEchoRef = checkedNonEchoCallerEntries.some((entry) => {
    const ref = resolvedRefByEntry.get(entry);
    return (
      ref !== undefined &&
      ref.playbackIdHash === targetRecoveryPlayback.playbackIdHash &&
      ref.playbackGeneration === targetRecoveryPlayback.playbackGeneration
    );
  });
  if (!hasMatchingNonEchoRef) {
    return makeFail(
      "recovery",
      "invalid_echo_recovery_reference",
      true,
      ["checked_non_echo_audio_in_recovery_window"],
      measured,
    );
  }

  const replayAssessment = assessCalleeReplayingCaller({
    calleeTargetEntries: allRecoveryWindowCalleeEntries,
    requiredIndependentCalleeEntries: targetRecoveryCalleeEntries,
    allCallerEntries: upToRecoveryCallerEntries,
    allCalleeEntries: upToRecoveryCalleeEntries,
    profile,
  });
  if (replayAssessment.status === "contradiction") {
    return makeFail(
      "recovery",
      "contradictory_echo_observation",
      true,
      [],
      measured,
    );
  }
  if (replayAssessment.status === "inconclusive") {
    return makeFail(
      "recovery",
      "unreliable_echo_observation",
      true,
      [
        "reliable_echo_reference_observation",
        "reliable_independent_recovery_audio",
      ],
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
  vadRmsThreshold,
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

  const faultIdentityError = checkOptionalStageIdentity(
    fault,
    trigger,
    "fault",
  );
  if (faultIdentityError) return faultIdentityError;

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

  const hasTriggerThreshold =
    Object.hasOwn(trigger, "vadRmsThreshold") &&
    trigger.vadRmsThreshold !== undefined;
  const hasArgThreshold = vadRmsThreshold !== undefined;
  const hasCaptureThreshold =
    plainObject(capture) &&
    Object.hasOwn(capture, "vadRmsThreshold") &&
    capture.vadRmsThreshold !== undefined;
  if (hasTriggerThreshold && !isValidVadRmsThreshold(trigger.vadRmsThreshold)) {
    return makeFail("fault", "missing_echo_observations", false, [
      "valid_vad_rms_threshold",
    ]);
  }
  if (hasArgThreshold && !isValidVadRmsThreshold(vadRmsThreshold)) {
    return makeFail("fault", "missing_echo_observations", false, [
      "valid_vad_rms_threshold",
    ]);
  }
  if (hasCaptureThreshold && !isValidVadRmsThreshold(capture.vadRmsThreshold)) {
    return makeFail("fault", "missing_echo_observations", false, [
      "valid_vad_rms_threshold",
    ]);
  }
  if (
    hasTriggerThreshold &&
    hasArgThreshold &&
    trigger.vadRmsThreshold !== vadRmsThreshold
  ) {
    return makeFail("fault", "contradictory_vad_configuration", false, [
      "valid_vad_rms_threshold",
    ]);
  }
  const hasIndependentThreshold = hasTriggerThreshold || hasArgThreshold;
  const effectiveVadRmsThreshold = hasTriggerThreshold
    ? trigger.vadRmsThreshold
    : hasArgThreshold
      ? vadRmsThreshold
      : PRODUCTION_DEFAULT_VAD_RMS_THRESHOLD;
  if (
    hasCaptureThreshold &&
    capture.vadRmsThreshold !== effectiveVadRmsThreshold
  ) {
    if (!hasIndependentThreshold) {
      return makeFail("fault", "missing_echo_observations", false, [
        "independent_vad_rms_threshold",
      ]);
    }
    return makeFail("fault", "contradictory_vad_configuration", false, [
      "valid_vad_rms_threshold",
    ]);
  }
  const vadGate = new VoiceVadEchoGate({
    speechRmsThreshold: effectiveVadRmsThreshold,
  });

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
      vadGate,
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
    vadGate,
  });
}
