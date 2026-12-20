import {
  check,
  controlledArtifact,
  digestBytes,
  EvidenceError,
  hash,
  manifestBytes,
  nat,
  observedShape,
  oneOf,
  shape,
} from "../evidence/format.mjs";
import { verifyArtifactBytes } from "../evidence/store.mjs";
import { createCorrelationHasher } from "../evidence/validate.mjs";
import { decodeWavPcm16 } from "../sip-to-llm-sim/audio-synth.mjs";
import { measureInterruptCutoff } from "./interrupt-cutoff.mjs";
import {
  analyzeBidirectionalCall,
  unwrapSequenceNumbers,
} from "./track-analysis.mjs";

const callerSource = "ua_to_pbx_rtp";
const assistantSource = "pbx_to_ua_rtp";
const trackRefs = (source) =>
  shape({
    source: oneOf(source),
    wav: controlledArtifact,
    trace: controlledArtifact,
  });

function checkCapture(packets, callIdHash, channelIdHash) {
  check(Array.isArray(packets), "packets", "missing_capture");
  for (const packet of packets) {
    check(
      packet?.callIdHash === callIdHash &&
        packet.channelIdHash === channelIdHash,
      "packets",
      "packet_correlation_mismatch",
    );
    check(
      (packet.direction === "caller" && packet.source === callerSource) ||
        (packet.direction === "callee" && packet.source === assistantSource),
      "packets",
      "packet_source_mismatch",
    );
    check(
      packet.payload instanceof Uint8Array &&
        Number.isFinite(packet.arrivalMs) &&
        packet.arrivalMs >= 0,
      "packets",
      "invalid_capture_sample",
    );
  }
}

function checkCaptureWindow(packets, { inviteMs, answeredMs, endedMs }) {
  check(
    inviteMs <= answeredMs && answeredMs < endedMs,
    "sip",
    "invalid_sip_lifecycle",
  );
  // The analyzer has verified a nonempty, arrival-ordered merged capture.
  // Include duplicates and compare durations since the two clocks may differ.
  const lastMs = packets.at(-1).arrivalMs;
  const spanMs = lastMs - packets[0].arrivalMs;
  // A common decimal shift can round the two arrivals in opposite directions.
  // Allow less than one representable step at lastMs, never a whole ms.
  // Compare the excess directly so adding the bound cannot round it up.
  const roundoffMs = Number.isInteger(spanMs)
    ? 0
    : lastMs * (Number.EPSILON / 2);
  check(
    spanMs - (endedMs - inviteMs) <= roundoffMs,
    "packets",
    "arrival_span_exceeds_sip_window",
  );
}

// Map the meter's onset back to the caller WAV. A pass excludes loss and
// reordering, so only a new sequence advances the sample position. Distinct
// frames can share an arrival time, including silence before the onset.
function callerOnsetOffsetMs(packets, { bargeInStartMs, precisionMs }) {
  const caller = packets.filter((packet) => packet.direction === "caller");
  const sequences = unwrapSequenceNumbers(caller);
  let lastSequence = -1;
  let inSpeech = false;
  for (const [i, packet] of caller.entries()) {
    if (sequences[i] <= lastSequence) continue;
    lastSequence = sequences[i];
    const { speechCandidate, likelyEcho } = packet.speech;
    const speaking = speechCandidate && !likelyEcho;
    if (packet.arrivalMs === bargeInStartMs && speaking && !inSpeech) {
      return (lastSequence - sequences[0]) * precisionMs;
    }
    inSpeech = speaking;
  }
  throw new EvidenceError("media.bargeInCutoffMs", "unbound_caller_onset");
}

function bindInterruptCutoff(result, packets, selector, sip) {
  const path = "media.bargeInCutoffMs";
  const claimed = Object.hasOwn(result, "bargeInCutoffMs");
  if (!claimed && selector === undefined) return;
  if (claimed) nat(result.bargeInCutoffMs, path);
  check(selector != null, path, "missing_interrupt_selector");

  // The meter checks both playback ID/generation pairs against per-frame
  // attribution and the call ID against every packet, including duplicates.
  const measured = measureInterruptCutoff(packets, { ...selector });
  check(
    measured.callIdHash === result.callIdHash,
    path,
    "capture_correlation_mismatch",
  );
  const { verdict, reasons, bargeInCutoffMs, bargeInStartMs } = measured;
  if (!measured.determinable || verdict !== "pass") {
    // The media schema has no verdict field. A diagnostic number alone
    // would lose the distinction between a failed SLA and a passing one.
    const error = new EvidenceError(path, `interrupt_cutoff_${verdict}`);
    error.verdict = verdict;
    error.reasons = reasons;
    if (verdict === "fail") error.bargeInCutoffMs = bargeInCutoffMs;
    throw error;
  }

  // The capture clock can shift independently of SIP. Both the elapsed
  // capture span and the caller sample position bound the time left.
  const elapsedMs = bargeInStartMs - packets[0].arrivalMs;
  const remainingMs = Math.min(
    sip.endedMs - sip.inviteMs - elapsedMs,
    sip.endedMs -
      result.callerCaptureStartedMs -
      callerOnsetOffsetMs(packets, measured),
  );
  check(
    bargeInCutoffMs <= remainingMs && measured.cutoffDeadlineMs <= remainingMs,
    path,
    "interrupt_window_exceeds_sip_window",
  );
  check(
    !claimed || result.bargeInCutoffMs === bargeInCutoffMs,
    path,
    "interrupt_cutoff_mismatch",
  );
  result.bargeInCutoffMs = bargeInCutoffMs;
}

function projectTrack(context, role, direction, counters) {
  const { media, packets, tracks, id, profile, rtp } = context;
  const { analysis, description, wavBytes } = tracks[direction];
  const { channelIdHash } = rtp;
  const refs = media[role];
  const path = `media.${role}`;
  const firstArrival = packets.find((packet) => packet.direction === direction);
  verifyArtifactBytes(refs.wav, wavBytes);
  const ssrcHash = id("ssrc", String(analysis.ssrc));
  const measured = {
    packets: analysis.receivedPacketCount,
    payloadBytes: analysis.receivedPacketCount * profile.samplesPerPacket,
    lostPackets: analysis.lostPacketCount,
    jitterUs: Math.round(analysis.jitterMs * 1000),
    ssrcHash,
  };
  for (const [field, value] of Object.entries(measured)) {
    check(
      counters?.[field] === value,
      `${path}.${field}`,
      "rtp_counter_mismatch",
    );
  }

  // The first arrival may be later in sequence space than the earliest
  // frame. Both extrema are relative to this same unwrapped anchor.
  const timestampAt = (sequence) =>
    (firstArrival.timestamp +
      (sequence - firstArrival.sequenceNumber) * profile.samplesPerPacket) >>>
    0;
  const span = {
    firstSequence: analysis.minSequence & 0xffff,
    lastSequence: analysis.maxSequence & 0xffff,
    firstTimestamp: timestampAt(analysis.minSequence),
    lastTimestamp: timestampAt(analysis.maxSequence),
  };
  // Each controlled track trace binds the independently collected lifecycle
  // trace to one call, direction, sample origin and reconstructed WAV.
  verifyArtifactBytes(
    refs.trace,
    manifestBytes({
      runNamespaceHash: rtp.runNamespaceHash,
      callIdHash: rtp.callIdHash,
      channelIdHash,
      externalMediaIdHash: rtp.externalMediaIdHash,
      rtpTraceSha256: rtp.trace.sha256,
      source: refs.source,
      captureStartedMs: media[`${role}CaptureStartedMs`],
      ...measured,
      ...span,
      wavSha256: refs.wav.sha256,
    }),
  );

  const { pcm16Bytes } = decodeWavPcm16(wavBytes);
  const samples = new DataView(
    pcm16Bytes.buffer,
    pcm16Bytes.byteOffset,
    pcm16Bytes.byteLength,
  );
  let zeros = 0;
  for (let offset = 0; offset < samples.byteLength; offset += 2) {
    if (samples.getInt16(offset, true) === 0) zeros++;
  }
  return {
    ...measured,
    channelIdHash,
    source: refs.source,
    wav: refs.wav,
    trace: refs.trace,
    payloadType: profile.payloadType,
    ...span,
    durationMs: description.durationMs,
    silencePpm: Math.round((zeros * 1_000_000) / (samples.byteLength / 2)),
    clippedSamples: description.clippedSampleCount,
  };
}

/** Project a merged PCMU capture into execution.observed.media. The collector
 * supplies case-clock observations, controlled objects and independent RTP
 * counters. No raw packet, run key or reconstructed audio leaves this entry. */
export function buildTrackEvidence({
  runKey,
  runNamespaceHash,
  correlation,
  sip,
  ari,
  rtp,
  packets,
  media,
  interruptSelector,
}) {
  const id = createCorrelationHasher(runKey);
  hash(runNamespaceHash, "runNamespaceHash");
  hash(correlation?.callIdHash, "correlation.callIdHash");
  hash(correlation?.channelIdHash, "correlation.channelIdHash");
  const { callIdHash, channelIdHash } = correlation;
  observedShape({ sip, ari }, "observed");
  check(
    rtp?.runNamespaceHash === runNamespaceHash &&
      rtp.callIdHash === callIdHash &&
      sip.callIdHash === callIdHash &&
      ari.callIdHash === callIdHash &&
      media?.callIdHash === callIdHash &&
      ari.channelIdHash === channelIdHash &&
      rtp.channelIdHash === channelIdHash &&
      rtp.externalMediaIdHash === ari.externalMediaIdHash &&
      ari.externalMediaIdHash !== channelIdHash,
    "rtp",
    "capture_correlation_mismatch",
  );
  controlledArtifact(rtp.trace, "rtp.trace");
  trackRefs(callerSource)(media.caller, "media.caller");
  trackRefs(assistantSource)(media.assistant, "media.assistant");
  nat(media.callerCaptureStartedMs, "media.callerCaptureStartedMs");
  nat(media.assistantCaptureStartedMs, "media.assistantCaptureStartedMs");
  checkCapture(packets, callIdHash, channelIdHash);
  const { profile, tracks } = analyzeBidirectionalCall(packets);
  checkCaptureWindow(packets, sip);
  check(
    tracks.caller.description.sha256 !== tracks.callee.description.sha256,
    "media",
    "copied_track_audio",
  );
  const context = { id, media, packets, tracks, profile, rtp };
  const caller = projectTrack(context, "caller", "caller", rtp.uaToPbx);
  const assistant = projectTrack(context, "assistant", "callee", rtp.pbxToUa);
  const result = { ...media, caller, assistant };
  bindInterruptCutoff(result, packets, interruptSelector, sip);
  observedShape({ media: result }, "observed");
  const { callerCaptureStartedMs, assistantCaptureStartedMs, assistantOutput } =
    result;
  const firstAudio = sip.answeredMs + result.firstAssistantAudioMs;
  check(
    callerCaptureStartedMs >= sip.inviteMs &&
      callerCaptureStartedMs + caller.durationMs <= sip.endedMs &&
      assistantCaptureStartedMs >= sip.answeredMs &&
      assistantCaptureStartedMs + assistant.durationMs <= sip.endedMs &&
      firstAudio >= assistantCaptureStartedMs &&
      assistantOutput &&
      firstAudio <= assistantOutput.firstCapturedMs &&
      assistantOutput.firstCapturedMs < assistantOutput.captureEndedMs &&
      assistantOutput.captureEndedMs <=
        assistantCaptureStartedMs + assistant.durationMs,
    "media",
    "unbound_capture_window",
  );
  const { pcm16Bytes } = decodeWavPcm16(tracks.callee.wavBytes);
  const offset = (ms) => (ms - assistantCaptureStartedMs) * 16;
  check(
    digestBytes(
      pcm16Bytes.subarray(
        offset(assistantOutput.firstCapturedMs),
        offset(assistantOutput.captureEndedMs),
      ),
    ) === assistantOutput.pcmSha256,
    "media.assistantOutput",
    "segment_digest_mismatch",
  );
  // Detach the validated manifest from mutable collector-owned objects.
  return JSON.parse(manifestBytes(result));
}
