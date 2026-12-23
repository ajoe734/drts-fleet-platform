import { isUint8Array } from "node:util/types";
import {
  check,
  controlledArtifact,
  digestBytes,
  EvidenceError,
  hash,
  list,
  manifestBytes,
  nat,
  observedShape,
  oneOf,
  positive,
  shape,
} from "../evidence/format.mjs";
import { verifyArtifactBytes } from "../evidence/store.mjs";
import { createCorrelationHasher } from "../evidence/validate.mjs";
import { decodeWavPcm16 } from "../sip-to-llm-sim/audio-synth.mjs";
import { measureInterruptCutoff } from "./interrupt-cutoff.mjs";
import {
  analyzeBidirectionalCall,
  buildTrackWav,
  describeTrackWav,
  firstArrivalIndices,
  PCMU_TRACK_PROFILE,
  reconstructTrackPcm,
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

// Preserve missing and malformed records for the meter's own validation.
function snapshotFields(record, fields) {
  if (record === null || typeof record !== "object") return record;
  return Object.fromEntries(fields.map((key) => [key, record[key]]));
}

// Keep the original shape checks meaningful: don't turn class instances into
// plain records, drop unknown fields, or coerce invalid numbers through JSON.
function snapshotRecord(record, path, references = []) {
  check(record !== null && typeof record === "object", path, "expected_object");
  const prototype = Object.getPrototypeOf(record);
  check(
    prototype === Object.prototype || prototype === null,
    path,
    "expected_object",
  );
  const copy = snapshotFields(record, Object.getOwnPropertyNames(record));
  for (const key of references) {
    if (Object.hasOwn(copy, key)) {
      copy[key] = snapshotRecord(copy[key], `${path}.${key}`);
    }
  }
  return copy;
}

function snapshotList(values, path, references) {
  const entries = [];
  list((value, itemPath) => {
    entries.push(
      references ? snapshotRecord(value, itemPath, references) : value,
    );
  })(values, path);
  return entries;
}

function snapshotMedia(raw) {
  // The collector may expose track records and the cutoff claim through
  // getters. Keep the same lookups even when a spread would omit them.
  const fields = new Set(Object.keys(raw));
  fields.add("caller");
  fields.add("assistant");
  if ("bargeInCutoffMs" in raw) fields.add("bargeInCutoffMs");
  const media = snapshotFields(raw, [...fields]);
  for (const role of ["caller", "assistant"]) {
    media[role] = snapshotRecord(media[role], `media.${role}`, [
      "wav",
      "trace",
    ]);
  }
  media.inputs = snapshotList(media.inputs, "media.inputs", [
    "wav",
    "transcoded",
    "provenance",
    "consent",
  ]);
  media.turnLatenciesMs = snapshotList(
    media.turnLatenciesMs,
    "media.turnLatenciesMs",
  );
  if (Object.hasOwn(media, "confirmationReadbacks")) {
    media.confirmationReadbacks = snapshotList(
      media.confirmationReadbacks,
      "media.confirmationReadbacks",
      ["trace"],
    );
  }
  if (Object.hasOwn(media, "assistantOutput")) {
    media.assistantOutput = snapshotRecord(
      media.assistantOutput,
      "media.assistantOutput",
      ["trace"],
    );
  }
  return media;
}

// Read collector-owned fields once. In particular, a view into a reusable
// buffer cannot serve as the common input to WAV verification and the meter.
function checkCapture(packets, callIdHash, channelIdHash, withInterrupt) {
  check(Array.isArray(packets), "packets", "missing_capture");
  const capture = [];
  for (let i = 0; i < packets.length; i++) {
    const packet = packets[i];
    check(
      packet?.callIdHash === callIdHash &&
        packet.channelIdHash === channelIdHash,
      "packets",
      "packet_correlation_mismatch",
    );
    const { direction, source } = packet;
    check(
      (direction === "caller" && source === callerSource) ||
        (direction === "callee" && source === assistantSource),
      "packets",
      "packet_source_mismatch",
    );
    const { arrivalMs, payload } = packet;
    check(
      isUint8Array(payload) && Number.isFinite(arrivalMs) && arrivalMs >= 0,
      "packets",
      "invalid_capture_sample",
    );
    // Bound the copy by the native view length, even for a Buffer slice.
    check(
      Reflect.get(Uint8Array.prototype, "byteLength", payload) ===
        PCMU_TRACK_PROFILE.samplesPerPacket,
      "packets",
      "invalid_payload_sample_count",
    );
    const frame = {
      callIdHash,
      channelIdHash,
      direction,
      source,
      arrivalMs,
      payload: new Uint8Array(payload),
      payloadType: packet.payloadType,
      ssrc: packet.ssrc,
      sequenceNumber: packet.sequenceNumber,
      timestamp: packet.timestamp,
      marker: packet.marker,
    };
    if (withInterrupt) {
      frame.attribution = snapshotFields(packet.attribution, [
        "callIdHash",
        "playbackIdHash",
        "playbackGeneration",
        "bridgeSilence",
      ]);
      if (direction === "caller") {
        frame.speech = snapshotFields(packet.speech, [
          "speechCandidate",
          "likelyEcho",
          "echoChecked",
        ]);
      }
    }
    capture.push(frame);
  }
  return capture;
}

// Keep the first receipt of each unwrapped sequence in arrival order.
// A smaller sequence can be a reordered frame, including across wrap.
function firstArrivals(packets, direction) {
  const track = packets.filter((packet) => packet.direction === direction);
  const indices = firstArrivalIndices(unwrapSequenceNumbers(track));
  return {
    packets: Array.from(indices.values(), (index) => track[index]),
    indices,
  };
}

function checkInterruptWindow(fits) {
  check(fits, "media.bargeInCutoffMs", "interrupt_window_exceeds_sip_window");
}

function checkCaptureWindow(packets, receipts, sip, ari, media, withInterrupt) {
  const { inviteMs, answeredMs, endedMs } = sip;
  const {
    channelStartedMs,
    bridgeJoinedMs,
    externalMediaStartedMs,
    channelEndedMs,
  } = ari;
  // Match validateTransport for the snapshotted call events. Only the
  // complete bundle can bound worker readiness and execution duration.
  check(
    inviteMs <= answeredMs && answeredMs < endedMs,
    "sip",
    "invalid_sip_lifecycle",
  );
  check(
    inviteMs <= channelStartedMs &&
      channelStartedMs <= Math.min(bridgeJoinedMs, externalMediaStartedMs) &&
      Math.max(bridgeJoinedMs, externalMediaStartedMs) < endedMs &&
      endedMs <= channelEndedMs,
    "ari",
    "invalid_ari_lifecycle",
  );
  // The analyzer guarantees a non-silent frame by RMS on each track.
  // Sample zero bounds the first receipt even when the earliest sequence
  // arrives later. Loss fills the WAV only and adds no arrival constraint.
  const caller = receipts.caller.packets;
  const assistant = receipts.callee.packets;
  const firstAudio = firstAudioTime(sip, media);
  const bounds = [
    [Math.max(answeredMs, bridgeJoinedMs), packets[0]],
    [media.callerCaptureStartedMs, caller[0]],
    [media.assistantCaptureStartedMs, assistant[0]],
    [firstAudio, assistant.find(isAudible)],
  ];
  // Only signed arrival differences transfer to the case clock. An anchor
  // may follow the event being checked (e.g. first audio after onset).
  function remainingAt(arrivalMs) {
    const remainingFrom = ([caseMs, packet]) => {
      const spanMs = arrivalMs - packet.arrivalMs;
      const remainingMs = endedMs - caseMs - spanMs;
      // A decimal translation can round the endpoints in opposite
      // directions. Compare the excess directly, never round an integer.
      const roundoffMs = Number.isInteger(spanMs)
        ? 0
        : arrivalMs * (Number.EPSILON / 2);
      return remainingMs < 0 && -remainingMs <= roundoffMs ? 0 : remainingMs;
    };
    return Math.min(...bounds.map(remainingFrom));
  }

  // Include both directions and all retransmissions. Keep the interrupt
  // diagnostic for a cutoff whose observation would extend past hangup.
  const fits = remainingAt(packets.at(-1).arrivalMs) >= 0;
  if (withInterrupt) checkInterruptWindow(fits);
  else check(fits, "packets", "arrival_span_exceeds_sip_window");
  return { firstAudio, caller, remainingAt };
}

function callerOnsetOffsetMs(caller, { bargeInStartMs, precisionMs }) {
  let inSpeech = false;
  for (const [i, packet] of caller.entries()) {
    const { speechCandidate, likelyEcho } = packet.speech;
    const speaking = speechCandidate && !likelyEcho;
    if (packet.arrivalMs === bargeInStartMs && speaking && !inSpeech) {
      return i * precisionMs;
    }
    inSpeech = speaking;
  }
  throw new EvidenceError("media.bargeInCutoffMs", "unbound_caller_onset");
}

function isAudible(packet) {
  // Match the cutoff meter's per-frame PCM classification, including both
  // mu-law zero codes. A silent first packet is not the first audio event.
  const wav = buildTrackWav(reconstructTrackPcm([packet]));
  return describeTrackWav(wav).silentFrameCount === 0;
}

function firstAudioTime(sip, media) {
  positive(media.firstAssistantAudioMs, "media.firstAssistantAudioMs");
  return sip.answeredMs + media.firstAssistantAudioMs;
}

function bindInterruptCutoff(
  result,
  { packets, sip, caller, remainingAt },
  selector,
) {
  const path = "media.bargeInCutoffMs";
  const claimed = Object.hasOwn(result, "bargeInCutoffMs");
  if (!claimed && selector === undefined) return;
  if (claimed) nat(result.bargeInCutoffMs, path);
  check(selector != null, path, "missing_interrupt_selector");

  // The meter checks both playback ID/generation pairs against per-frame
  // attribution and the call ID against every packet, including duplicates.
  // Use the meter's property lookups, including inherited and non-enumerable
  // values. A spread would silently discard an explicit profile override.
  const selection = snapshotFields(selector, [
    "callIdHash",
    "oldPlaybackIdHash",
    "oldPlaybackGeneration",
    "newPlaybackIdHash",
    "newPlaybackGeneration",
    "cutoffDeadlineMs",
    "profile",
  ]);
  const measured = measureInterruptCutoff(packets, selection);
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

  // A pass excludes loss and reordering, so the caller frame index
  // also gives the speech onset's offset from WAV sample zero.
  const remainingMs = Math.min(
    remainingAt(bargeInStartMs),
    sip.endedMs -
      result.callerCaptureStartedMs -
      callerOnsetOffsetMs(caller, measured),
  );
  // Only first receipts prove coverage. Every arrival, even a retry in
  // either direction, must still fit after the caller's speech onset.
  const lastReceiptDelayMs = packets.at(-1).arrivalMs - bargeInStartMs;
  checkInterruptWindow(
    bargeInCutoffMs <= remainingMs &&
      measured.cutoffDeadlineMs <= remainingMs &&
      lastReceiptDelayMs <= remainingMs,
  );
  check(
    !claimed || result.bargeInCutoffMs === bargeInCutoffMs,
    path,
    "interrupt_cutoff_mismatch",
  );
  result.bargeInCutoffMs = bargeInCutoffMs;
}

function projectTrack(context, role, direction, counters) {
  const { media, receipts, tracks, id, profile, rtp } = context;
  const { analysis, description, wavBytes } = tracks[direction];
  const { channelIdHash } = rtp;
  const refs = media[role];
  const path = `media.${role}`;
  const { packets, indices } = receipts[direction];
  const firstArrival = packets[0];
  // The evidence format derives a track's last timestamp and duration from its
  // packet counts alone, so it cannot represent a sender pause.
  check(
    analysis.senderPauses.length === 0,
    path,
    "sender_pause_outside_evidence_contract",
  );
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
  // Missing frames count toward WAV silence. Only first receipts supply
  // extrema, including any actual zeros in those frames.
  const frameSamples = profile.samplesPerPacket;
  let zeros = analysis.lostPacketCount * frameSamples;
  let minimum = Infinity;
  let maximum = -Infinity;
  for (const sequence of indices.keys()) {
    const start = (sequence - analysis.minSequence) * frameSamples;
    for (let i = start; i < start + frameSamples; i++) {
      const sample = samples.getInt16(i * 2, true);
      if (sample === 0) zeros++;
      minimum = Math.min(minimum, sample);
      maximum = Math.max(maximum, sample);
    }
  }
  check(maximum - minimum >= 8, `${path}.wav`, `silent_${role}_wav`);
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
  sip: rawSip,
  ari: rawAri,
  rtp: rawRtp,
  packets: rawPackets,
  media: rawMedia,
  interruptSelector,
}) {
  const id = createCorrelationHasher(runKey);
  hash(runNamespaceHash, "runNamespaceHash");
  const { callIdHash, channelIdHash } = correlation ?? {};
  hash(callIdHash, "correlation.callIdHash");
  hash(channelIdHash, "correlation.channelIdHash");
  const sip = snapshotRecord(rawSip, "sip", ["trace"]);
  const ari = snapshotRecord(rawAri, "ari", ["timeline"]);
  observedShape({ sip, ari }, "observed");
  check(
    rawRtp !== null &&
      typeof rawRtp === "object" &&
      rawMedia !== null &&
      typeof rawMedia === "object",
    "rtp",
    "capture_correlation_mismatch",
  );
  const rtp = snapshotFields(rawRtp, [
    "runNamespaceHash",
    "callIdHash",
    "channelIdHash",
    "externalMediaIdHash",
    "trace",
    "uaToPbx",
    "pbxToUa",
  ]);
  const media = snapshotMedia(rawMedia);
  check(
    rtp.runNamespaceHash === runNamespaceHash &&
      rtp.callIdHash === callIdHash &&
      sip.callIdHash === callIdHash &&
      ari.callIdHash === callIdHash &&
      media.callIdHash === callIdHash &&
      ari.channelIdHash === channelIdHash &&
      rtp.channelIdHash === channelIdHash &&
      rtp.externalMediaIdHash === ari.externalMediaIdHash &&
      ari.externalMediaIdHash !== channelIdHash,
    "rtp",
    "capture_correlation_mismatch",
  );
  rtp.trace = snapshotRecord(rtp.trace, "rtp.trace");
  controlledArtifact(rtp.trace, "rtp.trace");
  trackRefs(callerSource)(media.caller, "media.caller");
  trackRefs(assistantSource)(media.assistant, "media.assistant");
  nat(media.callerCaptureStartedMs, "media.callerCaptureStartedMs");
  nat(media.assistantCaptureStartedMs, "media.assistantCaptureStartedMs");
  const withInterrupt = interruptSelector != null;
  const packets = checkCapture(
    rawPackets,
    callIdHash,
    channelIdHash,
    withInterrupt,
  );
  const { profile, tracks } = analyzeBidirectionalCall(packets);
  const receipts = {
    caller: firstArrivals(packets, "caller"),
    callee: firstArrivals(packets, "callee"),
  };
  const captureWindow = checkCaptureWindow(
    packets,
    receipts,
    sip,
    ari,
    media,
    withInterrupt,
  );
  check(
    tracks.caller.description.sha256 !== tracks.callee.description.sha256,
    "media",
    "copied_track_audio",
  );
  const context = { id, media, receipts, tracks, profile, rtp };
  const caller = projectTrack(context, "caller", "caller", rtp.uaToPbx);
  const assistant = projectTrack(context, "assistant", "callee", rtp.pbxToUa);
  const result = { ...media, caller, assistant };
  bindInterruptCutoff(
    result,
    { packets, sip, ...captureWindow },
    interruptSelector,
  );
  observedShape({ media: result }, "observed");
  const { firstAudio } = captureWindow;
  const { callerCaptureStartedMs, assistantCaptureStartedMs, assistantOutput } =
    result;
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
