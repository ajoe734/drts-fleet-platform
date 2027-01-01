import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("ua_caller.py", import.meta.url));
const DTMF_DIGIT = /^[0-9#*]$/u;
const SHA256_HEX = /^[0-9a-f]{64}$/u;
const CAPTURE_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const MIN_DTMF_DURATION_MS = 40;
const MAX_DTMF_DURATION_MS = 2000;
const DEFAULT_DTMF_DURATION_MS = 160;
const SAMPLE_RATE = 8000;
const SAMPLES_PER_MS = SAMPLE_RATE / 1000;
const SAMPLE_BYTES = 2;
const STEREO_SAMPLE_BYTES = SAMPLE_BYTES * 2;
const FRAME_SAMPLES = 160;
const MAX_PAIRED_CAPTURE_SAMPLES = SAMPLE_RATE * 15 * 60;
const LOUD_RMS = 300;
const MAX_TERMINAL_CURSOR_BYTES = 2048;

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isSha256(value) {
  return typeof value === "string" && SHA256_HEX.test(value);
}

function isCanonicalIso(value) {
  if (typeof value !== "string" || value.length !== 24) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

function parseIsoMs(value) {
  if (typeof value !== "string" || value.length === 0) return NaN;
  return Date.parse(value);
}

function decodeUlawSamples(ulaw) {
  const out = new Int16Array(ulaw.length);
  for (let i = 0; i < ulaw.length; i++) {
    const code = ~ulaw[i] & 255;
    const magnitude = (((code & 15) << 3) + 132) << ((code >> 4) & 7);
    out[i] = code & 128 ? 132 - magnitude : magnitude - 132;
  }
  return out;
}

function parsePcm16Mono8kWav(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 44) return null;
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    buf.toString("ascii", 0, 4) !== "RIFF" ||
    buf.toString("ascii", 8, 12) !== "WAVE"
  ) {
    return null;
  }
  let fmt = null;
  let data = null;
  let offset = 12;
  while (offset + 8 <= buf.byteLength) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end > buf.byteLength) return null;
    if (id === "fmt " && size >= 16) {
      fmt = {
        audioFormat: buf.readUInt16LE(start),
        channels: buf.readUInt16LE(start + 2),
        sampleRate: buf.readUInt32LE(start + 4),
        bitsPerSample: buf.readUInt16LE(start + 14),
      };
    } else if (id === "data") {
      data = buf.subarray(start, end);
    }
    offset = end + (size % 2);
  }
  if (
    !fmt ||
    !data ||
    fmt.audioFormat !== 1 ||
    fmt.channels !== 1 ||
    fmt.sampleRate !== SAMPLE_RATE ||
    fmt.bitsPerSample !== 16 ||
    data.byteLength % 2 !== 0
  ) {
    return null;
  }
  const samples = new Int16Array(data.byteLength / 2);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = data.readInt16LE(i * 2);
  }
  return samples;
}

function frameRms(samples, start, end) {
  let sum = 0;
  for (let i = start; i < end; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / (end - start));
}

function activeRegion(samples) {
  let first = -1;
  let last = -1;
  const frameCount = Math.ceil(samples.length / FRAME_SAMPLES);
  for (let f = 0; f < frameCount; f++) {
    const base = f * FRAME_SAMPLES;
    const end = Math.min(base + FRAME_SAMPLES, samples.length);
    if (frameRms(samples, base, end) >= LOUD_RMS) {
      if (first < 0) first = base;
      last = end;
    }
  }
  return first < 0 ? new Int16Array(0) : samples.subarray(first, last);
}

/**
 * Full-expected normalized correlation where `expected[i]` aligns with
 * `heard[i + lag]`. Out-of-bounds samples in `heard` count as zero while
 * `normExpected` always covers the entire expected slice so truncation or
 * missing head/tail samples penalize the score directly.
 */
function fullNormalizedCorrelation(
  expected,
  heard,
  lag,
  start = 0,
  end = expected.length,
) {
  let dot = 0;
  let normE = 0;
  let normH = 0;
  for (let i = start; i < end; i++) {
    const x = expected[i];
    const j = i + lag;
    const y = j >= 0 && j < heard.length ? heard[j] : 0;
    dot += x * y;
    normE += x * x;
    normH += y * y;
  }
  if (normE === 0 || normH === 0) return 0;
  return dot / Math.sqrt(normE * normH);
}

/**
 * Compares the WAV recorded by `ua_caller.py` against the approved u-law
 * opening notice clip before sending post-notice consent DTMF. Requires full
 * duration coverage at one alignment, including every interior frame.
 */
export function matchesHeardNoticeAudio(
  heardWavBytes,
  expectedNoticeUlaw,
  { minMatchRatio = 0.85, minDurationRatio = 1 } = {},
) {
  if (
    !Number.isFinite(minMatchRatio) ||
    minMatchRatio <= 0 ||
    minMatchRatio > 1 ||
    !Number.isFinite(minDurationRatio) ||
    minDurationRatio <= 0 ||
    minDurationRatio > 1
  ) {
    return {
      matched: false,
      correlation: 0,
      headCorrelation: 0,
      tailCorrelation: 0,
      coverageRatio: 0,
      expectedDurationMs: 0,
      heardDurationMs: 0,
      reason: "invalid_threshold",
    };
  }
  const heardSamples = parsePcm16Mono8kWav(heardWavBytes);
  if (!heardSamples) {
    return {
      matched: false,
      correlation: 0,
      headCorrelation: 0,
      tailCorrelation: 0,
      coverageRatio: 0,
      expectedDurationMs: 0,
      heardDurationMs: 0,
      reason: "invalid_wav",
    };
  }
  if (
    !(expectedNoticeUlaw instanceof Uint8Array) ||
    !expectedNoticeUlaw.length
  ) {
    return {
      matched: false,
      correlation: 0,
      headCorrelation: 0,
      tailCorrelation: 0,
      coverageRatio: 0,
      expectedDurationMs: 0,
      heardDurationMs: Math.round((heardSamples.length * 1000) / SAMPLE_RATE),
      reason: "invalid_expected_notice",
    };
  }
  const expectedActive = activeRegion(decodeUlawSamples(expectedNoticeUlaw));
  const heardActive = activeRegion(heardSamples);
  const expectedDurationMs = Math.round(
    (expectedActive.length * 1000) / SAMPLE_RATE,
  );
  const heardDurationMs = Math.round((heardActive.length * 1000) / SAMPLE_RATE);
  if (!expectedActive.length || !heardActive.length) {
    return {
      matched: false,
      correlation: 0,
      headCorrelation: 0,
      tailCorrelation: 0,
      coverageRatio: 0,
      expectedDurationMs,
      heardDurationMs,
      reason: "silent_audio",
    };
  }
  if (heardActive.length < expectedActive.length * minDurationRatio) {
    return {
      matched: false,
      correlation: 0,
      headCorrelation: 0,
      tailCorrelation: 0,
      coverageRatio: heardActive.length / expectedActive.length,
      expectedDurationMs,
      heardDurationMs,
      reason: "notice_truncated",
    };
  }

  const maxLeadLag = Math.min(
    320,
    Math.floor(expectedActive.length * (1 - minDurationRatio)) + FRAME_SAMPLES,
  );
  const maxTrailLag = Math.min(
    16000,
    Math.max(320, heardActive.length - expectedActive.length + 320),
  );
  let bestLag = 0;
  let bestScore = -Infinity;
  for (let lag = -maxLeadLag; lag <= maxTrailLag; lag += 8) {
    const score = fullNormalizedCorrelation(expectedActive, heardActive, lag);
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }
  const refineStart = Math.max(-maxLeadLag, bestLag - 16);
  const refineEnd = Math.min(maxTrailLag, bestLag + 16);
  for (let lag = refineStart; lag <= refineEnd; lag++) {
    const score = fullNormalizedCorrelation(expectedActive, heardActive, lag);
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }

  const overlapStart = Math.max(0, -bestLag);
  const overlapEnd = Math.min(
    expectedActive.length,
    heardActive.length - bestLag,
  );
  const overlap = Math.max(0, overlapEnd - overlapStart);
  const spanRatio = overlap / expectedActive.length;
  if (overlap < expectedActive.length * minDurationRatio) {
    return {
      matched: false,
      correlation: 0,
      headCorrelation: 0,
      tailCorrelation: 0,
      coverageRatio: spanRatio,
      expectedDurationMs,
      heardDurationMs,
      reason: "notice_truncated",
    };
  }

  const edgeLen = Math.min(
    expectedActive.length,
    Math.max(FRAME_SAMPLES, Math.floor(expectedActive.length * 0.25)),
  );
  const correlation = Number.isFinite(bestScore) ? Math.max(0, bestScore) : 0;
  const headCorrelation = Math.max(
    0,
    fullNormalizedCorrelation(expectedActive, heardActive, bestLag, 0, edgeLen),
  );
  const tailCorrelation = Math.max(
    0,
    fullNormalizedCorrelation(
      expectedActive,
      heardActive,
      bestLag,
      expectedActive.length - edgeLen,
      expectedActive.length,
    ),
  );

  // Use the same alignment throughout. A missing or replaced interior
  // frame can score highly on the whole clip and leave both edges intact.
  // Require quiet where the approved clip itself pauses.
  let covered = 0;
  for (let start = 0; start < expectedActive.length; start += FRAME_SAMPLES) {
    const end = Math.min(start + FRAME_SAMPLES, expectedActive.length);
    if (start < overlapStart || end > overlapEnd) continue;
    // This isolated PCMU loop has no transcoder. Reject even a partial
    // replacement that leaves a highly correlated tone in the same frame.
    if (
      !expectedActive
        .subarray(start, end)
        .every((sample, i) => sample === heardActive[start + bestLag + i])
    )
      continue;
    covered += end - start;
  }
  const coverageRatio = covered / expectedActive.length;
  let reason = null;
  if (correlation < minMatchRatio) reason = "audio_mismatch";
  else if (headCorrelation < minMatchRatio) reason = "notice_head_mismatch";
  else if (tailCorrelation < minMatchRatio) reason = "notice_tail_mismatch";
  else if (covered !== overlap || coverageRatio < minDurationRatio)
    reason = "notice_frame_mismatch";

  return {
    matched: reason === null,
    correlation,
    headCorrelation,
    tailCorrelation,
    coverageRatio,
    expectedDurationMs,
    heardDurationMs,
    reason,
  };
}

/** Pure JS mirror of `apps/voice-media-worker/src/recording/pbx-paired-pcm.ts`. */
export function isPbxPairedCaptureId(value) {
  return typeof value === "string" && CAPTURE_ID.test(value);
}

/** Pure JS mirror of `parsePbxPairedCaptureCursor` in `pbx-paired-pcm.ts`. */
export function parsePbxPairedCaptureCursor(
  raw,
  channelId,
  captureId,
  phase = "active",
) {
  if (
    typeof raw !== "string" ||
    raw.length > MAX_TERMINAL_CURSOR_BYTES ||
    !isPbxPairedCaptureId(captureId) ||
    !isNonEmptyString(channelId)
  ) {
    return null;
  }
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const origin =
    typeof value?.sampleZeroUtc === "string" &&
    value.sampleZeroUtc.length === 24
      ? Date.parse(value.sampleZeroUtc)
      : NaN;
  if (
    value?.captureId !== captureId ||
    value.carrierChannelId !== channelId ||
    value.rateHz !== SAMPLE_RATE ||
    value.gapFree !== true ||
    (phase === "terminal"
      ? value.terminal !== true
      : value.terminal === true || value.terminalCutoff !== undefined) ||
    !Number.isFinite(origin) ||
    value.sampleZeroUtc !== new Date(origin).toISOString() ||
    typeof value.committedSamples !== "number" ||
    !Number.isSafeInteger(value.committedSamples) ||
    value.committedSamples < FRAME_SAMPLES ||
    value.committedSamples > MAX_PAIRED_CAPTURE_SAMPLES ||
    value.committedSamples % FRAME_SAMPLES !== 0 ||
    typeof value.prefixSha256 !== "string" ||
    !isSha256(value.prefixSha256)
  ) {
    return null;
  }
  let terminalCutoff;
  if (phase === "terminal") {
    const carrierEndSample = value.terminalCutoff?.carrierEndSample;
    const stasisEndAt = value.terminalCutoff?.stasisEndAt;
    const eventMs =
      typeof stasisEndAt === "string" ? Date.parse(stasisEndAt) : NaN;
    if (
      typeof carrierEndSample !== "number" ||
      !Number.isSafeInteger(carrierEndSample) ||
      carrierEndSample < SAMPLES_PER_MS ||
      carrierEndSample > value.committedSamples ||
      carrierEndSample % SAMPLES_PER_MS !== 0 ||
      typeof stasisEndAt !== "string" ||
      !Number.isFinite(eventMs) ||
      stasisEndAt !== new Date(eventMs).toISOString() ||
      origin + carrierEndSample / SAMPLES_PER_MS > eventMs
    ) {
      return null;
    }
    terminalCutoff = { carrierEndSample, stasisEndAt };
  }
  return {
    captureId,
    carrierChannelId: channelId,
    sampleZeroUtc: new Date(origin).toISOString(),
    committedSamples: value.committedSamples,
    prefixSha256: value.prefixSha256,
    ...(terminalCutoff && { terminalCutoff }),
  };
}

/** Pure JS mirror of `decodePbxPairedCapture` in `pbx-paired-pcm.ts`. */
export function decodePbxPairedCapture(raw, cursor) {
  if (
    !(raw instanceof Uint8Array) ||
    !cursor ||
    raw.byteLength !== cursor.committedSamples * STEREO_SAMPLE_BYTES ||
    sha256Hex(raw) !== cursor.prefixSha256
  ) {
    return null;
  }
  const inbound = Buffer.alloc(cursor.committedSamples * SAMPLE_BYTES);
  const outbound = Buffer.alloc(inbound.byteLength);
  for (let i = 0; i < cursor.committedSamples; i++) {
    const offset = i * STEREO_SAMPLE_BYTES;
    inbound[i * 2] = raw[offset];
    inbound[i * 2 + 1] = raw[offset + 1];
    outbound[i * 2] = raw[offset + 2];
    outbound[i * 2 + 1] = raw[offset + 3];
  }
  const endMs = cursor.committedSamples / SAMPLES_PER_MS;
  return {
    captureId: cursor.captureId,
    carrierChannelId: cursor.carrierChannelId,
    startMs: 0,
    endMs,
    utcStart: cursor.sampleZeroUtc,
    utcEnd: new Date(Date.parse(cursor.sampleZeroUtc) + endMs).toISOString(),
    ...(cursor.terminalCutoff && { terminalCutoff: cursor.terminalCutoff }),
    inbound,
    outbound,
  };
}

/** Pure JS mirror of `cutPbxPairedCaptureAtStasisEnd` in `pbx-paired-pcm.ts`. */
export function cutPbxPairedCaptureAtStasisEnd(capture, endedAt) {
  const terminal = capture?.terminalCutoff;
  if (!terminal || terminal.stasisEndAt !== endedAt) return null;
  const endMs = terminal.carrierEndSample / SAMPLES_PER_MS;
  if (!Number.isSafeInteger(endMs) || endMs <= 0 || endMs > capture.endMs) {
    return null;
  }
  const bytes = terminal.carrierEndSample * SAMPLE_BYTES;
  return {
    ...capture,
    stasisEndAt: endedAt,
    endMs,
    utcEnd: new Date(Date.parse(capture.utcStart) + endMs).toISOString(),
    inbound: capture.inbound.subarray(0, bytes),
    outbound: capture.outbound.subarray(0, bytes),
  };
}

function matchesRecordingScope(binding, legId) {
  const { sessionId, apiCallId, scope } = binding ?? {};
  return (
    isNonEmptyString(sessionId) &&
    isNonEmptyString(apiCallId) &&
    isNonEmptyString(legId) &&
    isNonEmptyString(scope?.brandId) &&
    scope.callId === apiCallId &&
    scope.legId === legId &&
    scope.recordingId === sha256Hex(JSON.stringify([sessionId, legId]))
  );
}

/**
 * Verifies post-notice DTMF consent and real PBX same-leg paired recording
 * closure using the exact formal paired-capture cursor, prefix digest,
 * de-interleaved stereo PCM, and StasisEnd cutoff contract. Rejects synthetic
 * D1 runs, cross-call/cross-leg mixes, gaps, truncated tracks, and drift.
 */
export function verifyNoticeDtmfAndPairedClosure(input) {
  const reasons = [];
  if (!input || typeof input !== "object") {
    return {
      ok: false,
      reasons: ["invalid_input"],
      summary: null,
    };
  }
  const {
    callId,
    carrierChannelId,
    carrierLegId,
    notice,
    dtmfSent,
    pbxDtmf,
    stasisEnd,
    pairedRecording,
    allowSyntheticD1,
  } = input;

  if (
    allowSyntheticD1 === true ||
    pairedRecording?.source !== "pbx_paired_recording" ||
    pairedRecording?.asteriskEvidence !== true ||
    pairedRecording?.simulated === true
  ) {
    reasons.push("non_pbx_recording_rejected");
  }
  if (!isNonEmptyString(callId)) reasons.push("call_id_missing");
  if (!isNonEmptyString(carrierChannelId)) {
    reasons.push("carrier_channel_id_missing");
  }
  if (!isNonEmptyString(carrierLegId)) reasons.push("carrier_leg_id_missing");

  if (notice?.callId !== callId) reasons.push("notice_call_mismatch");
  if (notice?.carrierChannelId !== carrierChannelId) {
    reasons.push("notice_channel_mismatch");
  }
  if (notice?.carrierLegId !== carrierLegId) {
    reasons.push("notice_leg_mismatch");
  }
  const noticePbxEndedMs = parseIsoMs(notice?.pbxEndedAt);
  const noticeDurationInvalid =
    !Number.isFinite(notice?.expectedDurationMs) ||
    notice.expectedDurationMs <= 0 ||
    !Number.isFinite(notice?.heardDurationMs) ||
    notice.heardDurationMs < notice.expectedDurationMs;
  if (
    !Number.isSafeInteger(notice?.speechId) ||
    notice.speechId < 1 ||
    typeof notice?.expectedDigit !== "string" ||
    !DTMF_DIGIT.test(notice.expectedDigit) ||
    notice?.audioMatched !== true ||
    !isSha256(notice?.expectedSha256) ||
    !isSha256(notice?.heardWavSha256) ||
    !Number.isFinite(notice?.heardStartedAtMs) ||
    !Number.isFinite(notice?.heardEndedAtMs) ||
    notice.heardEndedAtMs < notice.heardStartedAtMs ||
    !Number.isFinite(noticePbxEndedMs) ||
    !isNonEmptyString(notice?.asteriskId) ||
    !isNonEmptyString(notice?.sourceEventId) ||
    noticeDurationInvalid
  ) {
    reasons.push("notice_evidence_invalid");
  }

  if (dtmfSent?.callId !== callId) reasons.push("dtmf_sent_call_mismatch");
  if (dtmfSent?.digit !== notice?.expectedDigit) {
    reasons.push("dtmf_sent_digit_mismatch");
  }
  if (dtmfSent?.afterSpeechId !== notice?.speechId) {
    reasons.push("dtmf_sent_speech_mismatch");
  }
  if (
    !Number.isFinite(dtmfSent?.startedAtMs) ||
    !Number.isFinite(notice?.heardEndedAtMs) ||
    dtmfSent.startedAtMs < notice.heardEndedAtMs ||
    (dtmfSent?.atMs !== undefined &&
      (!Number.isFinite(dtmfSent.atMs) || dtmfSent.atMs < dtmfSent.startedAtMs))
  ) {
    reasons.push("dtmf_sent_before_notice_heard");
  }
  if (
    !Number.isSafeInteger(dtmfSent?.durationMs) ||
    dtmfSent.durationMs < MIN_DTMF_DURATION_MS ||
    dtmfSent.durationMs > MAX_DTMF_DURATION_MS
  ) {
    reasons.push("dtmf_sent_duration_invalid");
  }

  const pbxDtmfMs = parseIsoMs(pbxDtmf?.occurredAt);
  if (pbxDtmf?.callId !== callId) reasons.push("pbx_dtmf_call_mismatch");
  if (pbxDtmf?.channelId !== carrierChannelId) {
    reasons.push("pbx_dtmf_channel_mismatch");
  }
  if (pbxDtmf?.carrierLegId !== carrierLegId) {
    reasons.push("pbx_dtmf_leg_mismatch");
  }
  if (pbxDtmf?.asteriskId !== notice?.asteriskId) {
    reasons.push("pbx_dtmf_asterisk_mismatch");
  }
  if (
    !isNonEmptyString(pbxDtmf?.sourceEventId) ||
    pbxDtmf?.noticeSourceEventId !== notice?.sourceEventId
  ) {
    reasons.push("pbx_dtmf_source_mismatch");
  }
  if (pbxDtmf?.digit !== notice?.expectedDigit) {
    reasons.push("pbx_dtmf_digit_mismatch");
  }
  if (!Number.isSafeInteger(pbxDtmf?.durationMs) || pbxDtmf.durationMs < 1) {
    reasons.push("pbx_dtmf_duration_invalid");
  } else if (
    !Number.isFinite(pbxDtmfMs) ||
    !Number.isFinite(noticePbxEndedMs) ||
    pbxDtmfMs - pbxDtmf.durationMs <= noticePbxEndedMs
  ) {
    reasons.push("pbx_dtmf_precedes_notice");
  }

  if (pairedRecording?.callId !== callId) {
    reasons.push("paired_recording_call_mismatch");
  }
  if (pairedRecording?.carrierChannelId !== carrierChannelId) {
    reasons.push("paired_recording_channel_mismatch");
  }
  if (pairedRecording?.carrierLegId !== carrierLegId) {
    reasons.push("paired_recording_leg_mismatch");
  }
  if (pairedRecording?.asteriskId !== notice?.asteriskId) {
    reasons.push("paired_recording_asterisk_mismatch");
  }
  if (!isNonEmptyString(pairedRecording?.recordingId)) {
    reasons.push("paired_recording_id_missing");
  } else if (
    !matchesRecordingScope(input.binding, carrierLegId) ||
    pairedRecording.recordingId !== input.binding.scope.recordingId ||
    pairedRecording.captureId !== input.binding.captureId ||
    pairedRecording.carrierChannelId !== input.binding.carrierChannelId
  ) {
    reasons.push("paired_recording_id_mismatch");
  }

  const captureId = pairedRecording?.captureId;
  const stasisEndAt = pairedRecording?.stasisEndAt;
  if (
    !stasisEnd ||
    stasisEnd.callId !== callId ||
    stasisEnd.channelId !== carrierChannelId ||
    stasisEnd.carrierLegId !== carrierLegId ||
    stasisEnd.asteriskId !== notice?.asteriskId ||
    stasisEnd.occurredAt !== stasisEndAt
  ) {
    reasons.push("paired_recording_stasis_end_mismatch");
  }

  const rawCursor =
    typeof pairedRecording?.terminalCursorJson === "string"
      ? pairedRecording.terminalCursorJson
      : pairedRecording?.terminalCursor &&
          typeof pairedRecording.terminalCursor === "object"
        ? JSON.stringify(pairedRecording.terminalCursor)
        : null;
  const cursor =
    isPbxPairedCaptureId(captureId) &&
    isNonEmptyString(carrierChannelId) &&
    rawCursor !== null
      ? parsePbxPairedCaptureCursor(
          rawCursor,
          carrierChannelId,
          captureId,
          "terminal",
        )
      : null;
  if (
    !cursor ||
    (pairedRecording?.terminal !== undefined &&
      pairedRecording.terminal !== true) ||
    (pairedRecording?.gapFree !== undefined && pairedRecording.gapFree !== true)
  ) {
    reasons.push("paired_recording_cursor_invalid");
  }

  const decoded = cursor
    ? decodePbxPairedCapture(pairedRecording?.rawPcmBytes, cursor)
    : null;
  if (cursor && !decoded) {
    reasons.push("paired_recording_pcm_invalid");
  }

  const finalCapture =
    decoded && isCanonicalIso(stasisEndAt)
      ? cutPbxPairedCaptureAtStasisEnd(decoded, stasisEndAt)
      : null;
  if (decoded && !finalCapture) {
    reasons.push("paired_recording_cutoff_invalid");
  }

  let inboundPcmSha256 = null;
  let outboundPcmSha256 = null;
  if (finalCapture) {
    inboundPcmSha256 = sha256Hex(finalCapture.inbound);
    outboundPcmSha256 = sha256Hex(finalCapture.outbound);
    const utcStartMs = Date.parse(finalCapture.utcStart);
    const utcEndMs = Date.parse(finalCapture.utcEnd);
    const stasisEndMs = Date.parse(stasisEndAt);
    // Even when the caller uses a diagnostic callback without a Worker,
    // never attest a terminal spool without the actual approved disclosure.
    const { disclosure, pairedDisclosureUlaw } = input;
    const startMs = parseIsoMs(disclosure?.startedAt) - utcStartMs;
    const endMs = parseIsoMs(disclosure?.completedAt) - utcStartMs;
    if (
      disclosure?.captureId !== captureId ||
      disclosure.carrierChannelId !== carrierChannelId ||
      disclosure.carrierLegId !== carrierLegId ||
      disclosure.callId !== callId ||
      disclosure.asteriskId !== notice?.asteriskId ||
      disclosure.coverageRatio !== 1 ||
      !isSha256(disclosure.heardSha256) ||
      !isNonEmptyString(disclosure.marker) ||
      !(pairedDisclosureUlaw instanceof Uint8Array) ||
      !pairedDisclosureUlaw.length ||
      disclosure.audioSha256 !== sha256Hex(pairedDisclosureUlaw) ||
      !(startMs >= 0 && endMs > startMs && endMs <= finalCapture.endMs)
    ) {
      reasons.push("paired_disclosure_invalid");
    } else {
      const bytesPerMs = SAMPLES_PER_MS * SAMPLE_BYTES;
      const window = finalCapture.outbound.subarray(
        startMs * bytesPerMs,
        endMs * bytesPerMs,
      );
      const samples = decodeUlawSamples(pairedDisclosureUlaw);
      const approved = Buffer.alloc(samples.length * SAMPLE_BYTES);
      samples.forEach((sample, i) =>
        approved.writeInt16LE(sample, i * SAMPLE_BYTES),
      );
      const offset = window.indexOf(approved);
      if (
        !samples.some(Boolean) ||
        offset < 0 ||
        offset % bytesPerMs !== 0 ||
        window.indexOf(approved, offset + SAMPLE_BYTES) !== -1
      ) {
        reasons.push("paired_disclosure_audio_mismatch");
      }
    }
    if (!Number.isFinite(pbxDtmfMs) || utcStartMs < pbxDtmfMs) {
      reasons.push("paired_recording_precedes_consent");
    }
    if (
      utcEndMs <= utcStartMs ||
      utcEndMs > stasisEndMs ||
      utcEndMs - utcStartMs !== finalCapture.endMs ||
      (pairedRecording?.endMs !== undefined &&
        pairedRecording.endMs !== finalCapture.endMs) ||
      (pairedRecording?.startedAt !== undefined &&
        pairedRecording.startedAt !== finalCapture.utcStart) ||
      (pairedRecording?.endedAt !== undefined &&
        pairedRecording.endedAt !== finalCapture.utcEnd)
    ) {
      reasons.push("paired_recording_window_invalid");
    }
    for (const [track, expectedSha, expectedBytes] of [
      [
        pairedRecording?.inbound,
        inboundPcmSha256,
        finalCapture.inbound.byteLength,
      ],
      [
        pairedRecording?.outbound,
        outboundPcmSha256,
        finalCapture.outbound.byteLength,
      ],
    ]) {
      if (track === undefined) continue;
      if (!track || typeof track !== "object") {
        reasons.push("paired_recording_incomplete");
        continue;
      }
      if (track.channelId !== carrierChannelId) {
        reasons.push("paired_recording_leg_channel_mismatch");
      }
      if (
        (track.state !== undefined && track.state !== "closed") ||
        track.durationMs !== finalCapture.endMs ||
        (track.byteLength !== undefined &&
          track.byteLength !== expectedBytes) ||
        (track.pcmSha256 !== undefined && track.pcmSha256 !== expectedSha)
      ) {
        reasons.push("paired_recording_incomplete");
      }
    }
  }

  return {
    ok: reasons.length === 0,
    reasons,
    summary: {
      callId: isNonEmptyString(callId) ? callId : null,
      carrierChannelId: isNonEmptyString(carrierChannelId)
        ? carrierChannelId
        : null,
      carrierLegId: isNonEmptyString(carrierLegId) ? carrierLegId : null,
      asteriskId: isNonEmptyString(notice?.asteriskId)
        ? notice.asteriskId
        : null,
      captureId: isPbxPairedCaptureId(captureId) ? captureId : null,
      recordingId: isNonEmptyString(pairedRecording?.recordingId)
        ? pairedRecording.recordingId
        : null,
      digit: typeof pbxDtmf?.digit === "string" ? pbxDtmf.digit : null,
      endMs: finalCapture?.endMs ?? null,
      utcStart: finalCapture?.utcStart ?? null,
      utcEnd: finalCapture?.utcEnd ?? null,
      stasisEndAt: finalCapture?.stasisEndAt ?? null,
      prefixSha256: cursor?.prefixSha256 ?? null,
      inboundPcmSha256,
      outboundPcmSha256,
    },
  };
}

/**
 * Runs ua_caller.py as the `ua` of createCallSource and hands each call/media
 * frame to `onFrame`, with times on the run clock. `dtmf_sent` receipts are
 * handled internally here (never passed to `onFrame`) so `call-source.mjs`
 * never sees an unknown frame type.
 *
 * @param directory Private directory for the audio the caller heard.
 * @param assetRoot File URL of the corpus the clips are read from.
 */
export function createUaCaller({
  directory,
  playbackAssets,
  assetRoot,
  clock,
  onFrame,
  onDtmfSent,
  onLifecycle,
  callerSlot = 0,
  numberedLine = false,
  python = "python3",
}) {
  if (
    ![0, 1, 2].includes(callerSlot) ||
    typeof numberedLine !== "boolean" ||
    (numberedLine && !callerSlot)
  )
    throw new RangeError("invalid local caller slot");
  if (onLifecycle !== undefined && typeof onLifecycle !== "function")
    throw new TypeError("invalid lifecycle observer");
  const clips = new Map(
    playbackAssets.map(({ transcoded }) => [transcoded.sha256, transcoded]),
  );
  const exited = Promise.withResolvers();
  let child;
  let stderr = "";
  let unplayed = 0;
  const waiting = [];
  let activeCallId = null;
  let closed = false;
  let activeSpeechId = null;
  const speechStartedAt = new Map();
  const heardSpeech = new Map();
  const pendingDtmf = [];
  const dtmfReceipts = [];
  const dtmfWaiting = [];
  let dtmfFailure = null;
  // Every report of this call, as the caller process wrote it. `onFrame` gets
  // an object of its own, so whoever passes that on cannot change this record.
  const reports = [];

  function settleDtmfFailure(error) {
    dtmfFailure ??= error;
    pendingDtmf.length = 0;
    for (const waiter of dtmfWaiting.splice(0)) waiter.reject(dtmfFailure);
  }

  function handleDtmfSent(observed) {
    const durationMs = observed.duration_ms;
    const afterSpeechId = observed.after_speech_id;
    const callId = observed.call_id;
    const startedAtMs =
      observed.started_us !== undefined
        ? clock.fromMonotonicUs(observed.started_us)
        : NaN;
    const atMs =
      observed.at_us !== undefined
        ? clock.fromMonotonicUs(observed.at_us)
        : NaN;
    const expected = pendingDtmf.shift();
    const matches =
      expected &&
      callId === expected.callId &&
      observed.digit === expected.digit &&
      durationMs === expected.durationMs &&
      (expected.afterSpeechId === undefined
        ? afterSpeechId === undefined
        : afterSpeechId === expected.afterSpeechId) &&
      Number.isFinite(startedAtMs) &&
      Number.isFinite(atMs) &&
      atMs >= startedAtMs;
    if (!matches) {
      settleDtmfFailure(new Error("dtmf_receipt_mismatch"));
      return;
    }
    const receipt = {
      type: "dtmf_sent",
      callId,
      digit: observed.digit,
      durationMs,
      ...(afterSpeechId !== undefined && { afterSpeechId }),
      startedAtMs,
      atMs,
    };
    dtmfReceipts.push(receipt);
    onDtmfSent?.(structuredClone(receipt));
    if (pendingDtmf.length === 0) {
      for (const waiter of dtmfWaiting.splice(0)) {
        waiter.resolve(structuredClone(receipt));
      }
    }
  }

  function deliver(frame) {
    reports.push(structuredClone(frame));
    if (frame.type === "played") unplayed--;
    if (frame.type === "speech_started" && Number.isInteger(frame.id)) {
      activeSpeechId = frame.id;
      speechStartedAt.set(frame.id, frame.atMs);
    }
    if (frame.type === "speech_ended" && Number.isInteger(frame.id)) {
      if (activeSpeechId === frame.id) activeSpeechId = null;
      heardSpeech.set(frame.id, {
        id: frame.id,
        callId: activeCallId,
        startedAtMs: speechStartedAt.get(frame.id),
        atMs: frame.atMs,
        audio: frame.audio,
      });
    }
    if (frame.type === "closed") {
      closed = true;
      activeSpeechId = null;
      unplayed = 0;
    }
    if (unplayed === 0) for (const resolve of waiting.splice(0)) resolve();
    onFrame(frame);
  }

  function clip(sha256) {
    const { location } = clips.get(sha256) ?? {};
    if (!location) throw new Error("The clip is not in the validated corpus");
    return { path: fileURLToPath(new URL(location, assetRoot)), sha256 };
  }
  function command(message) {
    if (child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`);
  }
  function heardNotice({
    noticeSpeechId,
    expectedNoticeUlaw,
    expectedNoticeSha256,
    pbxNoticeEndedAt,
    pbxPlaybackCompleted,
    callId,
  } = {}) {
    if (closed || !activeCallId || !child?.stdin?.writable) {
      throw new Error("ua_not_active");
    }
    if (callId !== activeCallId) {
      throw new Error("notice_call_id_mismatch");
    }
    if (
      !Number.isSafeInteger(noticeSpeechId) ||
      noticeSpeechId < 1 ||
      activeSpeechId === noticeSpeechId ||
      !heardSpeech.has(noticeSpeechId)
    ) {
      throw new Error("notice_not_heard");
    }
    if (
      pbxPlaybackCompleted !== true ||
      !isCanonicalIso(pbxNoticeEndedAt) ||
      parseIsoMs(pbxNoticeEndedAt) > Date.now()
    ) {
      throw new Error("notice_playback_incomplete");
    }
    if (
      !(expectedNoticeUlaw instanceof Uint8Array) ||
      expectedNoticeUlaw.length === 0
    ) {
      throw new Error("notice_audio_mismatch:missing_expected_notice");
    }
    const expectedSha256 = sha256Hex(expectedNoticeUlaw);
    if (
      !isSha256(expectedNoticeSha256) ||
      expectedNoticeSha256 !== expectedSha256
    ) {
      throw new Error("notice_audio_mismatch:expected_sha256_mismatch");
    }
    const heard = heardSpeech.get(noticeSpeechId);
    if (
      !Number.isFinite(heard.startedAtMs) ||
      !Number.isFinite(heard.atMs) ||
      heard.atMs <= heard.startedAtMs
    ) {
      throw new Error("notice_not_heard");
    }
    if (!isNonEmptyString(heard.audio?.path)) {
      throw new Error("notice_audio_mismatch:missing_audio");
    }
    let wavBytes;
    try {
      wavBytes = readFileSync(heard.audio.path);
    } catch {
      throw new Error("notice_audio_mismatch:missing_audio");
    }
    const heardWavSha256 = sha256Hex(wavBytes);
    if (
      !isSha256(heard.audio.sha256) ||
      heard.audio.sha256 !== heardWavSha256
    ) {
      throw new Error("notice_audio_mismatch:audio_digest_mismatch");
    }
    const match = matchesHeardNoticeAudio(wavBytes, expectedNoticeUlaw);
    if (!match.matched) {
      throw new Error(
        `notice_audio_mismatch:${match.reason} heardMs=${match.heardDurationMs} expectedMs=${match.expectedDurationMs} coverage=${match.coverageRatio}`,
      );
    }
    return {
      callId: activeCallId,
      noticeSpeechId,
      heard,
      expectedSha256,
      heardWavSha256,
      match,
    };
  }

  function sendDtmf(
    digit,
    { durationMs = DEFAULT_DTMF_DURATION_MS, afterSpeechId } = {},
  ) {
    if (closed || !activeCallId || !child?.stdin?.writable) {
      throw new Error("ua_not_active");
    }
    if (typeof digit !== "string" || !DTMF_DIGIT.test(digit)) {
      throw new Error("Invalid DTMF digit");
    }
    if (
      !Number.isInteger(durationMs) ||
      durationMs < MIN_DTMF_DURATION_MS ||
      durationMs > MAX_DTMF_DURATION_MS
    ) {
      throw new Error("Invalid DTMF durationMs");
    }
    if (
      afterSpeechId !== undefined &&
      (!Number.isInteger(afterSpeechId) || afterSpeechId < 1)
    ) {
      throw new Error("Invalid afterSpeechId");
    }
    pendingDtmf.push({
      callId: activeCallId,
      digit,
      durationMs,
      afterSpeechId,
    });
    command({
      type: "dtmf",
      digit,
      duration_ms: durationMs,
      ...(afterSpeechId !== undefined && { after_speech_id: afterSpeechId }),
    });
  }

  return {
    dial(callId, { snapshots = false, pairedClock = false } = {}) {
      activeCallId = callId;
      closed = false;
      activeSpeechId = null;
      speechStartedAt.clear();
      heardSpeech.clear();
      pendingDtmf.length = 0;
      dtmfReceipts.length = 0;
      dtmfFailure = null;
      reports.length = 0;
      const options = snapshots ? ["--snapshots"] : [];
      if (callerSlot) options.push(`--slot=${callerSlot}`);
      if (numberedLine) options.push("--numbered");
      if (pairedClock) options.push("--paired-clock");
      child = spawn(python, ["-B", SCRIPT, directory, callId, ...options], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.stdin.on("error", () => {}); // The exit below reports a lost UA.
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const lines = createInterface({ input: child.stdout });
      lines.on("line", (line) => {
        let observed;
        try {
          observed = JSON.parse(line);
        } catch {
          return deliver({ type: "malformed" });
        }
        // Preserve the caller's monotonic microseconds before the run clock
        // converts them. Never include speech or DTMF payloads in this stream.
        if (
          onLifecycle &&
          ["calling", "answered", "ended"].includes(observed?.type)
        ) {
          const { type, at_us, call_id, status } = observed;
          onLifecycle({ type, at_us, call_id, status });
        }
        if (observed?.type === "dtmf_sent") {
          handleDtmfSent(observed);
          return;
        }
        const {
          at_us: atUs,
          started_us: startedUs,
          call_id: observedCallId,
          ...frame
        } = observed;
        deliver({
          ...frame,
          callId: observedCallId,
          atMs: clock.fromMonotonicUs(atUs),
          ...(startedUs !== undefined && {
            startedAtMs: clock.fromMonotonicUs(startedUs),
          }),
        });
      });
      child.on("error", (error) => {
        if (
          pendingDtmf.length > 0 ||
          (dtmfWaiting.length > 0 && dtmfReceipts.length === 0)
        ) {
          settleDtmfFailure(new Error("dtmf_not_sent_before_close:error"));
        }
        deliver({ type: "closed" });
        exited.resolve({ code: null, stderr: error.message });
      });
      child.on("close", (code) => {
        if (
          pendingDtmf.length > 0 ||
          (dtmfWaiting.length > 0 && dtmfReceipts.length === 0)
        ) {
          settleDtmfFailure(new Error(`dtmf_not_sent_before_close:${code}`));
        }
        deliver({ type: "closed" });
        exited.resolve({ code, stderr });
      });
    },
    play({ transcoded_sha256, overlays }) {
      command({
        type: "play",
        ...clip(transcoded_sha256),
        overlays: overlays.map((item) => clip(item.transcoded_sha256)),
      });
      unplayed++;
    },
    sendDtmf,
    dtmfSent() {
      if (dtmfFailure) return Promise.reject(dtmfFailure);
      if (pendingDtmf.length > 0) {
        return new Promise((resolve, reject) =>
          dtmfWaiting.push({ resolve, reject }),
        );
      }
      if (dtmfReceipts.length > 0) {
        return Promise.resolve(structuredClone(dtmfReceipts.at(-1)));
      }
      if (closed) {
        return Promise.reject(new Error("dtmf_not_sent_before_close"));
      }
      return new Promise((resolve, reject) =>
        dtmfWaiting.push({ resolve, reject }),
      );
    },
    dtmfReceipts: () => structuredClone(dtmfReceipts),
    heardNotice,
    sendNoticeConsent({
      digit,
      durationMs = DEFAULT_DTMF_DURATION_MS,
      ...evidence
    } = {}) {
      const verified = heardNotice(evidence);
      sendDtmf(digit, { durationMs, afterSpeechId: verified.noticeSpeechId });
      return verified;
    },
    hangup: () => command({ type: "hangup" }),
    /** The nth report of this call, from 0, as a copy, or undefined. */
    report: (n) => structuredClone(reports[n]),
    /**
     * Settles once every clip was spoken or the call is over. executeCase is
     * done when it has sent the last clip, so wait here before hanging up.
     */
    spoken: () =>
      unplayed === 0
        ? Promise.resolve()
        : new Promise((resolve) => waiting.push(resolve)),
    exited: exited.promise,
  };
}

// Same first argument as StasisCallController. A SIP display name or
// the test seed alone is never evidence of the actual incoming line.
export function pairedCarrierDnis(event, callId, expectedDnis) {
  const actual = Array.isArray(event?.args) ? event.args[0] : undefined;
  if (
    event?.type !== "StasisStart" ||
    !isNonEmptyString(callId) ||
    event?.channel?.protocol_id !== callId ||
    !isNonEmptyString(event?.channel?.id) ||
    !/^PJSIP\/spike-endpoint-/u.test(event?.channel?.name) ||
    typeof actual !== "string" ||
    !/^700[1-9]\d{31,38}$/u.test(actual) ||
    actual !== expectedDnis
  ) {
    throw new Error("paired_carrier_line_mismatch");
  }
  return actual;
}

/**
 * Drives one real Asterisk + PJSUA2 call over a `drts_paired` bridge:
 * plays the opening notice, verifies the UA heard the full clip, sends
 * post-notice RFC 4733 DTMF, arms `func_drts_paired_recording.so`, captures
 * bidirectional paired PCM through hangup/`StasisEnd`, reads the terminal
 * cursor and raw PCM spool from ARI, and verifies same-call/same-leg closure.
 */
export async function drivePbxPairedConsentCall({
  ariBaseUrl,
  ariUsername,
  ariPassword,
  app = "media-spike",
  directory,
  callId = `${randomUUID()}@gap1`,
  expectedDnis,
  noticeUlaw,
  expectedDigit = "1",
  pairedDisclosureUlaw,
  callerClip,
  playbackAssets,
  assetRoot,
  clock,
  python = "python3",
  onUaFrame,
  onStasisStart,
  onNoticeAndConsent,
  onCaptureArmed,
  onBeforeHangup,
  timeoutMs = 20_000,
}) {
  const baseUrl = new URL(ariBaseUrl);
  const wsOrigin = `${baseUrl.protocol === "https:" ? "wss:" : "ws:"}//${baseUrl.host}`;
  const authorization = `Basic ${Buffer.from(`${ariUsername}:${ariPassword}`).toString("base64")}`;

  async function ari(method, path, query = {}, accept404 = false) {
    const url = new URL(`/ari/${path}`, baseUrl);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const response = await fetch(url, {
      method,
      headers: { authorization },
      signal: AbortSignal.timeout(5_000),
    });
    if (response.status === 404 && (method === "DELETE" || accept404)) {
      return null;
    }
    if (!response.ok) {
      throw new Error(`ARI ${method} ${path}: HTTP ${response.status}`);
    }
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }

  async function ariBytes(path) {
    const url = new URL(`/ari/${path}`, baseUrl);
    const response = await fetch(url, {
      headers: { authorization },
      signal: AbortSignal.timeout(5_000),
    });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`ARI GET ${path}: HTTP ${response.status}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  function opened(socket) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("websocket_open_timeout")),
        timeoutMs,
      );
      socket.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      socket.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(new Error("websocket_open_failed"));
        },
        { once: true },
      );
    });
  }

  function waitForSocket(socket, matcher, label, ms = timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.removeEventListener("message", onMessage);
        reject(new Error(`timeout:${label}`));
      }, ms);
      function onMessage({ data }) {
        const value = matcher(data);
        if (value === undefined) return;
        clearTimeout(timer);
        socket.removeEventListener("message", onMessage);
        resolve(value);
      }
      socket.addEventListener("message", onMessage);
    });
  }

  const events = new WebSocket(
    `${wsOrigin}/ari/events?app=${encodeURIComponent(app)}`,
    { headers: { authorization } },
  );
  await opened(events);

  let carrierChannelId;
  let receivedDtmfCount = 0;
  let carrierEnded = false;
  const eventWaiters = [];
  events.addEventListener("message", ({ data }) => {
    if (typeof data !== "string") return;
    let parsed;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    if (
      carrierChannelId &&
      parsed.type === "ChannelDtmfReceived" &&
      parsed.channel?.id === carrierChannelId
    ) {
      receivedDtmfCount++;
    }
    if (
      carrierChannelId &&
      parsed.type === "StasisEnd" &&
      parsed.channel?.id === carrierChannelId
    )
      carrierEnded = true;
    for (const waiter of [...eventWaiters]) {
      if (waiter.matches(parsed)) {
        eventWaiters.splice(eventWaiters.indexOf(waiter), 1);
        waiter.resolve(parsed);
      }
    }
  });

  function untilEvent(matches, label, ms = timeoutMs) {
    const pending = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = eventWaiters.indexOf(entry);
        if (index >= 0) eventWaiters.splice(index, 1);
        reject(new Error(`timeout:${label}`));
      }, ms);
      const entry = {
        matches,
        resolve(event) {
          clearTimeout(timer);
          resolve(event);
        },
      };
      eventWaiters.push(entry);
    });
    pending.catch(() => {});
    return pending;
  }

  const speechWaiters = new Map();
  let ua;
  let media;
  let mediaChannelId;
  let bridgeId;
  let carrierChannelName;
  let asteriskId;
  let carrierLegId;

  function awaitSpeechEnded(id, ms = timeoutMs) {
    const pending = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        speechWaiters.delete(id);
        reject(new Error(`timeout:speech_ended:${id}`));
      }, ms);
      speechWaiters.set(id, (frame) => {
        clearTimeout(timer);
        speechWaiters.delete(id);
        resolve(frame);
      });
    });
    pending.catch(() => {});
    return pending;
  }

  function ulawFrames(bytes) {
    const out = [];
    for (let i = 0; i < bytes.byteLength; i += 160) {
      const slice = bytes.subarray(i, i + 160);
      if (slice.byteLength === 160) {
        out.push(slice);
      } else {
        const padded = Buffer.alloc(160, 0xff);
        padded.set(slice, 0);
        out.push(padded);
      }
    }
    return out;
  }

  let mediaXoff = false;
  let silencePumpTimer = null;
  function stopSilencePump() {
    if (silencePumpTimer !== null) {
      clearInterval(silencePumpTimer);
      silencePumpTimer = null;
    }
  }
  function sendSilenceFrames(count) {
    if (!media || media.readyState !== WebSocket.OPEN || mediaXoff) return;
    const silence = Buffer.alloc(160, 0xff);
    for (let i = 0; i < count; i++) media.send(silence);
  }
  async function sendBufferedUlaw(bytes, label) {
    const markerId = randomUUID();
    const completed = waitForSocket(
      media,
      (data) =>
        typeof data === "string" &&
        data === `MEDIA_BUFFERING_COMPLETED ${markerId}`
          ? markerId
          : undefined,
      `buffering:${label}`,
    );
    media.send("START_MEDIA_BUFFERING");
    for (const chunk of ulawFrames(bytes)) media.send(chunk);
    media.send(`STOP_MEDIA_BUFFERING ${markerId}`);
    await completed;
    return markerId;
  }

  async function carrierTime(noticeMarkerId) {
    const noticeVarsetPromise = untilEvent(
      (event) =>
        event.type === "ChannelVarset" &&
        event.channel?.id === carrierChannelId &&
        event.variable === "DRTS_RECORDING_NOTICE_CLOCK" &&
        event.value === noticeMarkerId,
      "notice_clock_varset",
    );
    await ari(
      "POST",
      `channels/${encodeURIComponent(carrierChannelId)}/variable`,
      { variable: "DRTS_RECORDING_NOTICE_CLOCK", value: noticeMarkerId },
    );
    const noticeVarset = await noticeVarsetPromise;
    if (noticeVarset.asterisk_id !== asteriskId) {
      throw new Error("notice_asterisk_mismatch");
    }
    return new Date(Date.parse(noticeVarset.timestamp)).toISOString();
  }

  const rtpDirections = new Set();
  ua = createUaCaller({
    directory,
    playbackAssets,
    assetRoot,
    clock,
    python,
    onFrame(frame) {
      onUaFrame?.(frame);
      if (frame.type === "rtp") rtpDirections.add(frame.direction);
      if (frame.type === "speech_ended") {
        speechWaiters.get(frame.id)?.(frame);
      }
    },
  });

  try {
    const carrierStartPromise = untilEvent(
      (event) =>
        event.type === "StasisStart" && event.channel?.protocol_id === callId,
      "carrier_stasis_start",
    );
    ua.dial(callId, { pairedClock: true });

    const carrierStart = await carrierStartPromise;
    carrierChannelId = carrierStart.channel.id;
    carrierChannelName = carrierStart.channel.name;
    asteriskId = carrierStart.asterisk_id;

    const stasisEndPromise = untilEvent(
      (event) =>
        event.type === "StasisEnd" && event.channel?.id === carrierChannelId,
      "carrier_stasis_end",
    );

    const dnis = pairedCarrierDnis(carrierStart, callId, expectedDnis);
    const admitted = await onStasisStart({
      dnis,
      sipCallId: callId,
      carrierChannelId,
      carrierChannelName,
      asteriskId,
    });
    carrierLegId = admitted.carrierLegId;
    if (
      admitted.recordingNotice?.audioSha256 !== sha256Hex(noticeUlaw) ||
      admitted.recordingNotice.expectedDigit !== expectedDigit ||
      admitted.recordingNotice.pairedDisclosure?.audioSha256 !==
        sha256Hex(pairedDisclosureUlaw)
    ) {
      throw new Error("notice_policy_mismatch");
    }

    bridgeId = `bridge-paired-${randomUUID()}`;
    mediaChannelId = `media-${randomUUID()}`;
    await ari("POST", "bridges", { bridgeId, type: "drts_paired" });
    const mediaStartPromise = untilEvent(
      (event) =>
        event.type === "StasisStart" && event.channel?.id === mediaChannelId,
      "media_stasis_start",
    );
    // Plain-ASCII chan_websocket framing (no transport_data: "f(json)") matches
    // apps/voice-media-worker/src/pbx/external-media-protocol.ts verbatim.
    // The drts paired mixer reads on 20 ms UTC boundaries. Give a
    // locally timed external-media source most of its first period to deliver.
    const periodMs = FRAME_SAMPLES / SAMPLES_PER_MS;
    await new Promise((resolve) =>
      setTimeout(
        resolve,
        periodMs - (Date.now() % periodMs) + Math.floor(periodMs / 5),
      ),
    );
    const ext = await ari("POST", "channels/externalMedia", {
      channelId: mediaChannelId,
      app,
      external_host: "INCOMING",
      connection_type: "server",
      transport: "websocket",
      encapsulation: "none",
      format: "ulaw",
    });
    const connectionId =
      ext?.channelvars?.MEDIA_WEBSOCKET_CONNECTION_ID ??
      (
        await ari(
          "GET",
          `channels/${encodeURIComponent(mediaChannelId)}/variable`,
          {
            variable: "MEDIA_WEBSOCKET_CONNECTION_ID",
          },
        )
      )?.value;
    if (!isNonEmptyString(connectionId)) {
      throw new Error("missing_media_websocket_connection_id");
    }
    media = new WebSocket(`${wsOrigin}/media/${connectionId}`, "media");
    media.binaryType = "arraybuffer";
    media.addEventListener("message", ({ data }) => {
      if (data === "MEDIA_XOFF") mediaXoff = true;
      else if (data === "MEDIA_XON") mediaXoff = false;
    });
    const mediaGreeting = waitForSocket(
      media,
      (data) =>
        typeof data === "string" && data.startsWith("MEDIA_START ")
          ? data
          : undefined,
      "media_start_greeting",
    );
    await opened(media);
    await mediaGreeting;
    await mediaStartPromise;

    await ari("POST", `bridges/${encodeURIComponent(bridgeId)}/addChannel`, {
      channel: `${carrierChannelId},${mediaChannelId}`,
    });
    await ari(
      "POST",
      `channels/${encodeURIComponent(carrierChannelId)}/answer`,
    );

    // An ARI answer can precede PJSUA2 attaching its audio port. Establish
    // duplex RTP with silence first, outside the approved notice and its marker.
    await sendBufferedUlaw(Buffer.alloc(25 * FRAME_SAMPLES, 0xff), "rtp");
    if (
      !rtpDirections.has("ua_to_pbx_rtp") ||
      !rtpDirections.has("pbx_to_ua_rtp")
    ) {
      throw new Error("notice_rtp_not_ready");
    }
    const noticeSpeechPromise = awaitSpeechEnded(1);
    const noticeMarkerId = await sendBufferedUlaw(noticeUlaw, "notice");
    const noticePbxEndedAt = await carrierTime(noticeMarkerId);
    const noticeSourceEventId = `asterisk-recording-notice:${noticeMarkerId}`;

    await noticeSpeechPromise;
    const consentResult = ua.sendNoticeConsent({
      digit: expectedDigit,
      noticeSpeechId: 1,
      durationMs: DEFAULT_DTMF_DURATION_MS,
      expectedNoticeUlaw: noticeUlaw,
      expectedNoticeSha256: admitted.recordingNotice.audioSha256,
      pbxNoticeEndedAt: noticePbxEndedAt,
      pbxPlaybackCompleted: true,
      callId,
    });
    const [dtmfSent, dtmfEvent] = await Promise.all([
      ua.dtmfSent(),
      untilEvent(
        (event) =>
          event.type === "ChannelDtmfReceived" &&
          event.channel?.id === carrierChannelId,
        "pbx_dtmf_received",
      ),
    ]);
    if (
      receivedDtmfCount !== 1 ||
      dtmfEvent.asterisk_id !== asteriskId ||
      dtmfEvent.digit !== dtmfSent.digit
    ) {
      throw new Error("pbx_consent_mismatch");
    }
    const pbxDtmfOccurredAt = new Date(
      Date.parse(dtmfEvent.timestamp),
    ).toISOString();
    const pbxDtmfSourceEventId = `asterisk-dtmf:${sha256Hex(
      `${carrierChannelId}:${dtmfEvent.timestamp}:${dtmfEvent.digit}:${dtmfEvent.duration_ms}`,
    )}`;

    const notice = {
      callId,
      carrierChannelId,
      carrierLegId,
      asteriskId,
      sourceEventId: noticeSourceEventId,
      playbackMarkerId: noticeMarkerId,
      speechId: consentResult.noticeSpeechId,
      expectedDigit,
      audioMatched: consentResult.match.matched,
      expectedSha256: consentResult.expectedSha256,
      heardWavSha256: consentResult.heardWavSha256,
      expectedDurationMs: consentResult.match.expectedDurationMs,
      heardDurationMs: consentResult.match.heardDurationMs,
      coverageRatio: consentResult.match.coverageRatio,
      correlation: consentResult.match.correlation,
      headCorrelation: consentResult.match.headCorrelation,
      tailCorrelation: consentResult.match.tailCorrelation,
      heardStartedAtMs: consentResult.heard.startedAtMs,
      heardEndedAtMs: consentResult.heard.atMs,
      pbxEndedAt: noticePbxEndedAt,
    };
    const pbxDtmf = {
      callId,
      channelId: carrierChannelId,
      carrierLegId,
      asteriskId: dtmfEvent.asterisk_id,
      sourceEventId: pbxDtmfSourceEventId,
      noticeSourceEventId,
      digit: dtmfEvent.digit,
      durationMs: dtmfEvent.duration_ms,
      occurredAt: pbxDtmfOccurredAt,
    };

    const scope = await onNoticeAndConsent({
      notice,
      dtmfSent,
      pbxDtmf,
      isCurrent: () => !carrierEnded,
    });
    const binding = {
      sessionId: admitted.sessionId,
      apiCallId: admitted.apiCallId,
      scope,
    };
    if (carrierEnded || !matchesRecordingScope(binding, carrierLegId)) {
      throw new Error("paired_recording_not_authorized");
    }

    const captureId = randomUUID();
    const consentVarsetPromise = untilEvent(
      (event) =>
        event.type === "ChannelVarset" &&
        event.channel?.id === carrierChannelId &&
        event.variable === "DRTS_RECORDING_CONSENT" &&
        event.value === captureId,
      "recording_consent_varset",
    );
    await ari(
      "POST",
      `channels/${encodeURIComponent(carrierChannelId)}/variable`,
      { variable: "DRTS_RECORDING_CONSENT", value: captureId },
    );
    if (
      (await consentVarsetPromise).asterisk_id !== asteriskId ||
      carrierEnded
    ) {
      throw new Error("paired_consent_carrier_changed");
    }
    // Keep Asterisk's chan_websocket playback buffer continuously fed from
    // before arming through StasisEnd so softmix never sees an empty peer tick
    // during booking work or hangup teardown.
    media.send("START_MEDIA_BUFFERING");
    sendSilenceFrames(25);
    silencePumpTimer = setInterval(() => sendSilenceFrames(5), 100);
    // RFC 4733 can interrupt the caller's audio stream. The first
    // paired sample is binding. Wait for media on THIS answered carrier
    // after the digit, before arming. Never repair a missing recorded slot.
    const statsPath = `channels/${encodeURIComponent(carrierChannelId)}/rtp_statistics`;
    const readRtp = async () => {
      const data = await ari("GET", statsPath);
      const counters = [data?.rxoctetcount, data?.txoctetcount];
      if (!counters.every((x) => Number.isSafeInteger(x) && x >= 0)) {
        throw new Error("paired_recording_rtp_not_ready");
      }
      return counters;
    };
    const baseline = await readRtp();
    const resumeDeadline = performance.now() + 2_000;
    let resumed = false;
    while (performance.now() < resumeDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      const current = await readRtp();
      if (current.some((x, i) => x < baseline[i])) break;
      if (current.every((x, i) => x - baseline[i] >= 10 * FRAME_SAMPLES)) {
        resumed = true;
        break;
      }
    }
    if (!resumed || carrierEnded)
      throw new Error("paired_recording_rtp_not_ready");
    await ari(
      "POST",
      `channels/${encodeURIComponent(carrierChannelId)}/variable`,
      { variable: "DRTS_PAIRED_RECORDING()", value: captureId },
    );
    async function readActiveCursor() {
      const cursorDeadline = Date.now() + 8_000;
      let activeCursor = null;
      while (Date.now() < cursorDeadline) {
        const value = (
          await ari(
            "GET",
            `channels/${encodeURIComponent(carrierChannelId)}/variable`,
            { variable: "DRTS_PAIRED_RECORDING()" },
            true,
          ).catch((error) => {
            // Asterisk returns HTTP 500 ("Unable to read provided function")
            // before the first committed 20 ms paired slot has flushed.
            if (/HTTP 500$/.test(error?.message ?? "")) return null;
            throw error;
          })
        )?.value;
        activeCursor = parsePbxPairedCaptureCursor(
          value,
          carrierChannelId,
          captureId,
          "active",
        );
        if (activeCursor) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!activeCursor) {
        throw new Error("paired_recording_active_cursor_unavailable");
      }

      return activeCursor;
    }
    const openedCursor = await readActiveCursor();
    const disclosureStartedAt = await carrierTime(randomUUID());
    if (
      Date.parse(disclosureStartedAt) < Date.parse(openedCursor.sampleZeroUtc)
    ) {
      throw new Error("paired_disclosure_outside_capture");
    }
    const marker = randomUUID();
    const heardDisclosure = awaitSpeechEnded(2);
    const drained = waitForSocket(
      media,
      (data) =>
        data === `MEDIA_MARK_PROCESSED ${marker}` ? marker : undefined,
      "paired_disclosure_playback",
    );
    for (const chunk of ulawFrames(pairedDisclosureUlaw)) media.send(chunk);
    // Let the tail pass through the mixer before marking the end boundary.
    sendSilenceFrames(5);
    media.send(`MARK_MEDIA ${marker}`);
    ua.play(callerClip);
    const [, completedAt] = await Promise.all([
      heardDisclosure,
      drained.then(() => carrierTime(marker)),
      ua.spoken(),
    ]);
    const proof = ua.heardNotice({
      callId,
      noticeSpeechId: 2,
      expectedNoticeUlaw: pairedDisclosureUlaw,
      expectedNoticeSha256:
        admitted.recordingNotice.pairedDisclosure.audioSha256,
      pbxNoticeEndedAt: completedAt,
      pbxPlaybackCompleted: true,
    });
    const activeCursor = await readActiveCursor();
    if (
      activeCursor.sampleZeroUtc !== openedCursor.sampleZeroUtc ||
      activeCursor.committedSamples <= openedCursor.committedSamples
    ) {
      throw new Error("paired_disclosure_cursor_changed");
    }
    const disclosure = {
      captureId,
      carrierChannelId,
      carrierLegId,
      asteriskId,
      callId,
      startedAt: disclosureStartedAt,
      completedAt,
      audioSha256: proof.expectedSha256,
      heardSha256: proof.heardWavSha256,
      coverageRatio: proof.match.coverageRatio,
      marker,
    };
    if (carrierEnded) throw new Error("paired_disclosure_carrier_ended");
    await onCaptureArmed?.({ captureId, activeCursor, disclosure });
    if (carrierEnded) throw new Error("paired_booking_carrier_ended");
    await onBeforeHangup?.({ captureId, activeCursor });

    ua.hangup();
    const exit = await ua.exited;
    if (exit.code !== 0) {
      throw new Error(`ua_exited_nonzero:${exit.code}:${exit.stderr}`);
    }
    const stasisEndEvent = await stasisEndPromise;
    stopSilencePump();
    const sentDtmfCount = ua.dtmfReceipts().length;
    if (sentDtmfCount !== 1 || receivedDtmfCount !== 1) {
      throw new Error("dtmf_count_mismatch");
    }
    // A late duplicate or mismatched UA frame also invalidates the receipt.
    await ua.dtmfSent();
    const stasisEndAt = new Date(
      Date.parse(stasisEndEvent.timestamp),
    ).toISOString();
    const stasisEnd = {
      callId,
      channelId: carrierChannelId,
      carrierLegId,
      asteriskId: stasisEndEvent.asterisk_id,
      occurredAt: stasisEndAt,
    };

    const spoolDeadline = Date.now() + 12_000;
    let terminalCursorBytes = null;
    while (Date.now() < spoolDeadline) {
      terminalCursorBytes = await ariBytes(
        `recordings/stored/${encodeURIComponent(`${captureId}-final`)}/file`,
      );
      if (terminalCursorBytes) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (!terminalCursorBytes) {
      throw new Error("paired_recording_terminal_cursor_timeout");
    }
    const terminalCursorJson = new TextDecoder().decode(terminalCursorBytes);
    const rawPcmBytes = await ariBytes(
      `recordings/stored/${encodeURIComponent(captureId)}/file`,
    );
    if (!rawPcmBytes) {
      throw new Error("paired_recording_spool_missing");
    }

    const verification = verifyNoticeDtmfAndPairedClosure({
      binding: { ...binding, captureId, carrierChannelId },
      disclosure,
      pairedDisclosureUlaw,
      callId,
      carrierChannelId,
      carrierLegId,
      notice,
      dtmfSent,
      pbxDtmf,
      stasisEnd,
      pairedRecording: {
        source: "pbx_paired_recording",
        asteriskEvidence: true,
        simulated: false,
        callId,
        carrierChannelId,
        carrierLegId,
        asteriskId,
        recordingId: scope.recordingId,
        captureId,
        stasisEndAt,
        terminalCursorJson,
        rawPcmBytes,
      },
    });

    return {
      sipCallId: callId,
      dnis,
      rtpDirections: [...rtpDirections],
      carrierChannelId,
      carrierChannelName,
      carrierLegId,
      asteriskId,
      bridgeId,
      captureId,
      recordingId: scope.recordingId,
      activeCursor,
      disclosure,
      sentDtmfCount,
      receivedDtmfCount,
      notice,
      dtmfSent,
      pbxDtmf,
      stasisEnd,
      terminalCursorJson,
      rawPcmBytes,
      verification,
    };
  } finally {
    stopSilencePump();
    // An unadmitted call hasn't answered, so the UA cannot accept a
    // hangup command yet. Release the actual carrier before waiting on it.
    if (carrierChannelId && !carrierEnded) {
      await ari(
        "DELETE",
        `channels/${encodeURIComponent(carrierChannelId)}`,
      ).catch(() => {});
    }
    for (const waiter of eventWaiters.splice(0)) waiter.resolve(undefined);
    for (const clearWaiter of [...speechWaiters.values()])
      clearWaiter(undefined);
    try {
      ua?.hangup();
    } catch {
      // Best-effort cleanup if the UA already exited.
    }
    try {
      await ua?.exited;
    } catch {
      // Ignore exit wait errors during teardown.
    }
    if (mediaChannelId) {
      await ari(
        "DELETE",
        `channels/${encodeURIComponent(mediaChannelId)}`,
      ).catch(() => {});
    }
    if (bridgeId) {
      await ari("DELETE", `bridges/${encodeURIComponent(bridgeId)}`).catch(
        () => {},
      );
    }
    media?.close();
    events.close();
  }
}
