import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("ua_caller.py", import.meta.url));
const DTMF_DIGIT = /^[0-9#*]$/u;
const SHA256_HEX = /^[0-9a-f]{64}$/u;
const MIN_DTMF_DURATION_MS = 40;
const MAX_DTMF_DURATION_MS = 2000;
const DEFAULT_DTMF_DURATION_MS = 160;
const SAMPLE_RATE = 8000;
const FRAME_SAMPLES = 160;
const LOUD_RMS = 300;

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

function activeRegion(samples) {
  let first = -1;
  let last = -1;
  const frameCount = Math.floor(samples.length / FRAME_SAMPLES);
  for (let f = 0; f < frameCount; f++) {
    const base = f * FRAME_SAMPLES;
    let sum = 0;
    for (let i = 0; i < FRAME_SAMPLES; i++) {
      const value = samples[base + i];
      sum += value * value;
    }
    if (Math.sqrt(sum / FRAME_SAMPLES) >= LOUD_RMS) {
      if (first < 0) first = base;
      last = base + FRAME_SAMPLES;
    }
  }
  return first < 0 ? new Int16Array(0) : samples.subarray(first, last);
}

function normalizedCorrelation(a, b, lag) {
  const startA = Math.max(0, -lag);
  const startB = Math.max(0, lag);
  const length = Math.min(a.length - startA, b.length - startB);
  if (length <= 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < length; i++) {
    const x = a[startA + i];
    const y = b[startB + i];
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / Math.sqrt(normA * normB);
}

/**
 * Compares the WAV recorded by `ua_caller.py` against the approved u-law
 * opening notice clip before sending post-notice consent DTMF.
 */
export function matchesHeardNoticeAudio(
  heardWavBytes,
  expectedNoticeUlaw,
  { minMatchRatio = 0.85, minDurationRatio = 0.7 } = {},
) {
  const heardSamples = parsePcm16Mono8kWav(heardWavBytes);
  if (!heardSamples) {
    return {
      matched: false,
      correlation: 0,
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
      expectedDurationMs,
      heardDurationMs,
      reason: "silent_audio",
    };
  }
  if (heardActive.length < expectedActive.length * minDurationRatio) {
    return {
      matched: false,
      correlation: 0,
      expectedDurationMs,
      heardDurationMs,
      reason: "notice_truncated",
    };
  }

  const maxLag = Math.min(
    3200,
    Math.abs(heardActive.length - expectedActive.length) + 320,
  );
  let bestLag = 0;
  let bestScore = -Infinity;
  for (let lag = -maxLag; lag <= maxLag; lag += 8) {
    const score = normalizedCorrelation(expectedActive, heardActive, lag);
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }
  for (let lag = bestLag - 16; lag <= bestLag + 16; lag++) {
    const score = normalizedCorrelation(expectedActive, heardActive, lag);
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }
  const correlation = Number.isFinite(bestScore) ? Math.max(0, bestScore) : 0;
  const matched = correlation >= minMatchRatio;
  return {
    matched,
    correlation,
    expectedDurationMs,
    heardDurationMs,
    reason: matched ? null : "audio_mismatch",
  };
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isSha256(value) {
  return typeof value === "string" && SHA256_HEX.test(value);
}

function parseIsoMs(value) {
  if (typeof value !== "string" || value.length === 0) return NaN;
  return Date.parse(value);
}

/**
 * Verifies post-notice DTMF consent and real PBX same-leg paired recording
 * closure. Rejects synthetic D1 runs and simulated recorders so a separate
 * D1 1/1 receipt can never stand in for real PBX same-call evidence.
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

  const noticePbxEndedMs = parseIsoMs(notice?.pbxEndedAt);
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
    !isNonEmptyString(notice?.asteriskId)
  ) {
    reasons.push("notice_evidence_invalid");
  }

  if (dtmfSent?.digit !== notice?.expectedDigit) {
    reasons.push("dtmf_sent_digit_mismatch");
  }
  if (dtmfSent?.afterSpeechId !== notice?.speechId) {
    reasons.push("dtmf_sent_speech_mismatch");
  }
  if (
    !Number.isFinite(dtmfSent?.startedAtMs) ||
    !Number.isFinite(notice?.heardEndedAtMs) ||
    dtmfSent.startedAtMs < notice.heardEndedAtMs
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
  if (pbxDtmf?.channelId !== carrierChannelId) {
    reasons.push("pbx_dtmf_channel_mismatch");
  }
  if (pbxDtmf?.carrierLegId !== carrierLegId) {
    reasons.push("pbx_dtmf_leg_mismatch");
  }
  if (pbxDtmf?.asteriskId !== notice?.asteriskId) {
    reasons.push("pbx_dtmf_asterisk_mismatch");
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
  }

  const inbound = pairedRecording?.inbound;
  const outbound = pairedRecording?.outbound;
  if (
    !inbound ||
    !outbound ||
    inbound.state !== "closed" ||
    outbound.state !== "closed" ||
    !Number.isFinite(inbound.durationMs) ||
    inbound.durationMs <= 0 ||
    !Number.isFinite(outbound.durationMs) ||
    outbound.durationMs <= 0 ||
    !isSha256(inbound.wavSha256) ||
    !isSha256(outbound.wavSha256) ||
    !isNonEmptyString(inbound.recordingName) ||
    !isNonEmptyString(outbound.recordingName) ||
    inbound.recordingName === outbound.recordingName
  ) {
    reasons.push("paired_recording_incomplete");
  } else if (
    inbound.channelId !== carrierChannelId ||
    outbound.channelId !== carrierChannelId
  ) {
    reasons.push("paired_recording_leg_channel_mismatch");
  }

  const recordingStartMs = parseIsoMs(pairedRecording?.startedAt);
  const recordingEndMs = parseIsoMs(pairedRecording?.endedAt);
  if (
    !Number.isFinite(recordingStartMs) ||
    !Number.isFinite(pbxDtmfMs) ||
    recordingStartMs < pbxDtmfMs
  ) {
    reasons.push("paired_recording_precedes_consent");
  }
  if (
    !Number.isFinite(recordingStartMs) ||
    !Number.isFinite(recordingEndMs) ||
    recordingEndMs <= recordingStartMs ||
    !Number.isFinite(pairedRecording?.endMs) ||
    pairedRecording.endMs <= 0
  ) {
    reasons.push("paired_recording_window_invalid");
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
      recordingId: isNonEmptyString(pairedRecording?.recordingId)
        ? pairedRecording.recordingId
        : null,
      digit: typeof pbxDtmf?.digit === "string" ? pbxDtmf.digit : null,
      inboundWavSha256: isSha256(inbound?.wavSha256) ? inbound.wavSha256 : null,
      outboundWavSha256: isSha256(outbound?.wavSha256)
        ? outbound.wavSha256
        : null,
    },
  };
}

/**
 * Runs ua_caller.py as the `ua` of createCallSource and hands each of its
 * frames to `onFrame`, with times on the run clock.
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
  python = "python3",
}) {
  const clips = new Map(
    playbackAssets.map(({ transcoded }) => [transcoded.sha256, transcoded]),
  );
  const exited = Promise.withResolvers();
  let child;
  let stderr = "";
  let unplayed = 0;
  const waiting = [];
  let pendingDtmf = 0;
  const dtmfWaiting = [];
  const heardSpeech = new Map();

  function deliver(frame) {
    if (frame.type === "played") unplayed--;
    if (frame.type === "dtmf_sent" && pendingDtmf > 0) pendingDtmf--;
    if (frame.type === "speech_ended" && Number.isInteger(frame.id)) {
      heardSpeech.set(frame.id, {
        id: frame.id,
        atMs: frame.atMs,
        audio: frame.audio,
      });
    }
    if (frame.type === "closed") {
      unplayed = 0;
      pendingDtmf = 0;
    }
    if (unplayed === 0) for (const resolve of waiting.splice(0)) resolve();
    if (pendingDtmf === 0) {
      for (const resolve of dtmfWaiting.splice(0)) resolve();
    }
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
  function sendDtmf(
    digit,
    { durationMs = DEFAULT_DTMF_DURATION_MS, afterSpeechId } = {},
  ) {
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
    command({
      type: "dtmf",
      digit,
      duration_ms: durationMs,
      ...(afterSpeechId !== undefined && { after_speech_id: afterSpeechId }),
    });
    pendingDtmf++;
  }

  return {
    dial(callId, { snapshots = false } = {}) {
      const options = snapshots ? ["--snapshots"] : [];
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
        const {
          at_us: atUs,
          started_us: startedUs,
          call_id: callId,
          ...frame
        } = observed;
        deliver({
          ...frame,
          callId,
          atMs: clock.fromMonotonicUs(atUs),
          ...(startedUs !== undefined && {
            startedAtMs: clock.fromMonotonicUs(startedUs),
          }),
        });
      });
      child.on("error", (error) => {
        deliver({ type: "closed" });
        exited.resolve({ code: null, stderr: error.message });
      });
      child.on("close", (code) => {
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
    dtmfSent: () =>
      pendingDtmf === 0
        ? Promise.resolve()
        : new Promise((resolve) => dtmfWaiting.push(resolve)),
    sendNoticeConsent({
      digit,
      noticeSpeechId,
      durationMs = DEFAULT_DTMF_DURATION_MS,
      expectedNoticeUlaw,
      minMatchRatio = 0.85,
    } = {}) {
      const heard = heardSpeech.get(noticeSpeechId);
      if (!heard) {
        throw new Error("notice_not_heard");
      }
      let match;
      if (expectedNoticeUlaw !== undefined) {
        if (!heard.audio?.path) {
          throw new Error("notice_audio_mismatch:missing_audio");
        }
        match = matchesHeardNoticeAudio(
          readFileSync(heard.audio.path),
          expectedNoticeUlaw,
          { minMatchRatio },
        );
        if (!match.matched) {
          throw new Error(`notice_audio_mismatch:${match.reason}`);
        }
      }
      sendDtmf(digit, { durationMs, afterSpeechId: noticeSpeechId });
      return { noticeSpeechId, heard, ...(match ? { match } : {}) };
    },
    hangup: () => command({ type: "hangup" }),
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
