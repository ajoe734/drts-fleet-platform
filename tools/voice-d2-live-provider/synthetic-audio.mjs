import { preparedUtterance } from "./prepared-case-caller.mjs";
import { createHash } from "node:crypto";
import {
  CONSERVATIVE_PRICING_SCHEDULE,
  EXECUTION_ENVELOPE,
} from "./budget-and-privacy.mjs";

export const SYNTHETIC_AUDIO_CATALOG_VERSION = "2026-12-12.synthetic.v1";
export const SYNTHETIC_AUDIO_LICENSE =
  "internal_repo_synthetic_test_only_no_pii";

// Fixed, zero-PII Traditional Chinese prompts authored in-repo for transport,
// scheduler, and composition verification. NEVER counted toward F14 human audio
// strata or real PSTN telephony evidence.
export const SYNTHETIC_UTTERANCES = Object.freeze({
  "VA-A01": Object.freeze({
    case_id: "VA-A01",
    language_code: "cmn-TW",
    text: "你好，我想確認語音客服已經正常接通。",
  }),
  "VA-A02": Object.freeze({
    case_id: "VA-A02",
    language_code: "cmn-TW",
    text: "你好，請問你們的預約服務時間與取消政策是什麼？",
  }),
  "VA-R03": Object.freeze({
    case_id: "VA-R03",
    language_code: "cmn-TW",
    text: "請同時幫我查詢預約編號測資一號的狀態，並查詢無障礙計程車的乘車規範。",
  }),
  "VA-R05": Object.freeze({
    case_id: "VA-R05",
    language_code: "cmn-TW",
    text: "現在叫車，台北車站東三門到松山機場一位。",
    // Source text of the recorded r05-barge-in seed in
    // tests/fixtures/voice-audio-e2e. The live caller speaks `turns`.
    barge_in_text: "等一下，我先插話確認一下剛剛的進度。",
    turns: Object.freeze({
      requestFirst: "現在叫車，台北車站東三門到松山機場一位。",
      confirmFirst: "確認。",
      // The product cancels and rebooks only when the assigned vehicle cannot
      // take the new load and another product is asked for: a reservation.
      requestChange: "改成明天早上九點預約計程車，三件行李。",
      confirmCancellation: "確認。",
      confirmReplacement: "確認。",
      bargeIn: "等一下，進度呢？",
      confirmAgain: "確認。",
      confirmLast: "確認。",
      clarifyLocation: "選第一個。",
    }),
  }),
  "VA-R06": Object.freeze({
    case_id: "VA-R06",
    language_code: "cmn-TW",
    text: "預約明天上午九點台北車站東三門到松山機場一位。",
    turns: Object.freeze({
      requestFirst: "預約明天上午九點台北車站東三門到松山機場一位。",
      confirmFirst: "我確認。",
      requestSecond: "再訂明天下午三點板橋車站到桃園機場第一航廈一位。",
      confirmSecondExpired: "我確認。",
      resumeAfterReconnect: "請重新準備。",
      confirmSecondRevalidated: "確認送出。",
      clarifyLocation: "選第一個。",
    }),
  }),
  "VA-A04": Object.freeze({
    case_id: "VA-A04",
    language_code: "cmn-TW",
    text: "請問你們的預約取消政策是什麼？請查知識庫後語音回覆我。",
  }),
  "VA-A05": Object.freeze({
    case_id: "VA-A05",
    language_code: "cmn-TW",
    text: "請幫我查詢服務知識與台北車站周邊的上車地點資訊。",
  }),
});

export function getUtteranceProvenance(
  caseId,
  entry = SYNTHETIC_UTTERANCES[caseId] ?? preparedUtterance(caseId),
) {
  if (!entry) return null;
  return {
    case_id: entry.case_id,
    synthetic: true,
    source_type: "synthetic_spec_authored",
    catalog_version: SYNTHETIC_AUDIO_CATALOG_VERSION,
    license: SYNTHETIC_AUDIO_LICENSE,
    language_code: entry.language_code,
    text_sha256: createHash("sha256")
      .update(
        entry.turns
          ? Object.values(entry.turns).join("\n")
          : entry.follow_up
            ? [entry.text, entry.follow_up].join("\n")
            : entry.text,
        "utf8",
      )
      .digest("hex"),
  };
}

// Prepare both turns before admission. They share one 20-second caller
// envelope, one provider session and one TTS character reservation.
export async function synthesizePreparedCaller(
  entry,
  accessToken,
  synthesize = synthesizeUtteranceViaCloudTts,
) {
  const texts = [entry.text, entry.follow_up];
  if (
    texts.join("").length >
    CONSERVATIVE_PRICING_SCHEDULE.cloud_tts_max_chars_per_case
  )
    throw new Error("caller_text_budget_exceeded");
  let remaining = EXECUTION_ENVELOPE.perCaseSyntheticCallerAudioMaxSeconds * 50;
  const turns = [];
  for (const text of texts) {
    const { frames } = await synthesize({
      text,
      languageCode: entry.language_code,
      accessToken,
    });
    if (!frames.length || frames.length > remaining)
      throw new Error("caller_audio_budget_exceeded");
    remaining -= frames.length;
    turns.push({ frames });
  }
  return turns;
}

// Product confirmation detection (native-voice-route.ts) requires at least
// DEFAULT_INPUT_SILENCE_DURATION_MS (300ms) of quiet inbound packets after an
// utterance (and after the preceding turn) before calling
// requestConfirmationDecision(). Keep 400ms (20 x 20ms frames) so every turn
// clears the boundary with a 100ms margin.
export const ULAW_SILENCE_BYTE = 0xff;
export const QUIET_FRAME_RMS_THRESHOLD = 0.001;
// Below the worker's own speech threshold (native-voice-route.ts
// DEFAULT_VAD_RMS_THRESHOLD, 400 of 32768), so it never reacts to a caller
// frame that was not counted as audible here.
export const AUDIBLE_FRAME_RMS_THRESHOLD = 0.01;
export function isAudibleFrame(frame) {
  return computeUlawRms(frame) >= AUDIBLE_FRAME_RMS_THRESHOLD;
}
// Lead every turn with at least 100ms (5 x 20ms frames) of mu-law silence so
// the caller's first audible sample never races ahead of the HTTP
// readback-completed response and accidentally triggers barge-in on the worker.
export const MIN_LEADING_SILENCE_MS = 100;
export const MIN_LEADING_SILENCE_FRAMES = MIN_LEADING_SILENCE_MS / 20;

export const MIN_TRAILING_SILENCE_MS = 400;
export const MIN_TRAILING_SILENCE_FRAMES = MIN_TRAILING_SILENCE_MS / 20;

export function createUlawSilenceFrame(frameSize = 160) {
  return new Uint8Array(frameSize).fill(ULAW_SILENCE_BYTE);
}

export function countLeadingQuietFrames(
  frames,
  quietRmsThreshold = QUIET_FRAME_RMS_THRESHOLD,
) {
  if (!Array.isArray(frames) || frames.length === 0) return 0;
  let count = 0;
  for (let i = 0; i < frames.length; i += 1) {
    if (computeUlawRms(frames[i]) < quietRmsThreshold) {
      count += 1;
    } else {
      break;
    }
  }
  return count;
}

export function ensureLeadingSilenceFrames(
  frames,
  minQuietFrames = MIN_LEADING_SILENCE_FRAMES,
  quietRmsThreshold = QUIET_FRAME_RMS_THRESHOLD,
) {
  if (!Array.isArray(frames)) return [];
  const leading = countLeadingQuietFrames(frames, quietRmsThreshold);
  const missing = Math.max(0, minQuietFrames - leading);
  if (missing === 0) return [...frames];
  const prefix = [];
  for (let i = 0; i < missing; i += 1) {
    prefix.push(createUlawSilenceFrame());
  }
  return [...prefix, ...frames];
}

export function countTrailingQuietFrames(
  frames,
  quietRmsThreshold = QUIET_FRAME_RMS_THRESHOLD,
) {
  if (!Array.isArray(frames) || frames.length === 0) return 0;
  let count = 0;
  for (let i = frames.length - 1; i >= 0; i -= 1) {
    if (computeUlawRms(frames[i]) < quietRmsThreshold) {
      count += 1;
    } else {
      break;
    }
  }
  return count;
}

export function ensureTrailingSilenceFrames(
  frames,
  minQuietFrames = MIN_TRAILING_SILENCE_FRAMES,
  quietRmsThreshold = QUIET_FRAME_RMS_THRESHOLD,
) {
  if (!Array.isArray(frames)) return [];
  const trailing = countTrailingQuietFrames(frames, quietRmsThreshold);
  const missing = Math.max(0, minQuietFrames - trailing);
  if (missing === 0) return [...frames];
  const out = [...frames];
  for (let i = 0; i < missing; i += 1) {
    out.push(createUlawSilenceFrame());
  }
  return out;
}

// Synthesize all turns of a multi-turn caller script (e.g. VA-R06) before
// admission. All turns share one 20-second caller envelope (including trailing
// silence frames required by the worker) and one per-case TTS character
// reservation.
export async function synthesizeMultiTurnCaller(
  entry,
  accessToken,
  synthesize = synthesizeUtteranceViaCloudTts,
  {
    minLeadingSilenceFrames = MIN_LEADING_SILENCE_FRAMES,
    minTrailingSilenceFrames = MIN_TRAILING_SILENCE_FRAMES,
  } = {},
) {
  if (!entry?.turns || typeof entry.turns !== "object") {
    throw new Error("caller_turns_missing");
  }
  const pairs = Object.entries(entry.turns);
  const totalChars = pairs.reduce(
    (sum, [, text]) => sum + (typeof text === "string" ? text.length : 0),
    0,
  );
  if (totalChars > CONSERVATIVE_PRICING_SCHEDULE.cloud_tts_max_chars_per_case) {
    throw new Error("caller_text_budget_exceeded");
  }
  let remaining = EXECUTION_ENVELOPE.perCaseSyntheticCallerAudioMaxSeconds * 50;
  const synthesized = {};
  for (const [key, text] of pairs) {
    const result = await synthesize({
      text,
      languageCode: entry.language_code,
      accessToken,
    });
    if (!Array.isArray(result?.frames) || result.frames.length === 0) {
      throw new Error("caller_audio_budget_exceeded");
    }
    if (!result.frames.some(isAudibleFrame)) {
      throw new Error("caller_audio_silent");
    }
    const frames = ensureTrailingSilenceFrames(
      ensureLeadingSilenceFrames(result.frames, minLeadingSilenceFrames),
      minTrailingSilenceFrames,
    );
    if (frames.length > remaining) {
      throw new Error("caller_audio_budget_exceeded");
    }
    remaining -= frames.length;
    synthesized[key] = {
      ...result,
      frames,
      duration_ms: frames.length * 20,
      leading_silence_frames: countLeadingQuietFrames(frames),
      trailing_silence_frames: countTrailingQuietFrames(frames),
    };
  }
  return synthesized;
}

// Digest the actual bounded, padded frames sent on the caller leg as PCM16LE.
export function callerPcmDigest(frames) {
  const digest = createHash("sha256");
  for (const frame of frames) {
    const pcm = Buffer.alloc(frame.length * 2);
    frame.forEach((value, offset) =>
      pcm.writeInt16LE(ulawSampleToLinear16(value), offset * 2),
    );
    digest.update(pcm);
  }
  return digest.digest("hex");
}

// ITU-T G.711 mu-law encoding (16-bit signed linear PCM -> 8-bit mu-law).
const MULAW_BIAS = 0x84;
const MULAW_CLIP = 32635;

export function linear16SampleToUlaw(sample) {
  let sign = 0;
  let pcm = sample;
  if (pcm < 0) {
    sign = 0x80;
    pcm = -pcm;
  }
  if (pcm > MULAW_CLIP) pcm = MULAW_CLIP;
  pcm += MULAW_BIAS;

  let exponent = 7;
  for (
    let expMask = 0x4000;
    (pcm & expMask) === 0 && exponent > 0;
    exponent -= 1, expMask >>= 1
  ) {
    // find highest set bit
  }
  const mantissa = (pcm >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

export function ulawSampleToLinear16(ulawByte) {
  const inverted = ~ulawByte & 0xff;
  const sign = inverted & 0x80;
  const exponent = (inverted >> 4) & 0x07;
  const mantissa = inverted & 0x0f;
  let sample = ((mantissa << 3) + MULAW_BIAS) << exponent;
  sample -= MULAW_BIAS;
  return sign ? -sample : sample;
}

export function pcm16LeToUlaw(pcmBytes) {
  const sampleCount = Math.floor(pcmBytes.byteLength / 2);
  const out = new Uint8Array(sampleCount);
  const view = new DataView(
    pcmBytes.buffer,
    pcmBytes.byteOffset,
    sampleCount * 2,
  );
  for (let i = 0; i < sampleCount; i += 1) {
    out[i] = linear16SampleToUlaw(view.getInt16(i * 2, true));
  }
  return out;
}

/**
 * Splits a G.711 8kHz mu-law buffer into fixed 20ms (160-byte) carrier frames,
 * enforcing the <= 20s per-case synthetic caller audio envelope.
 */
export function packetizeUlaw20ms(
  ulawBytes,
  maxSeconds = EXECUTION_ENVELOPE.perCaseSyntheticCallerAudioMaxSeconds,
) {
  const frameSize = 160; // 8000 Hz * 0.02s
  const maxFrames = Math.floor((maxSeconds * 1000) / 20);
  const frames = [];
  for (
    let offset = 0;
    offset < ulawBytes.byteLength && frames.length < maxFrames;
    offset += frameSize
  ) {
    const slice = ulawBytes.subarray(offset, offset + frameSize);
    if (slice.byteLength === frameSize) {
      frames.push(slice);
    } else {
      const padded = new Uint8Array(frameSize);
      padded.fill(0xff); // mu-law silence
      padded.set(slice, 0);
      frames.push(padded);
    }
  }
  return frames;
}

/**
 * Computes normalized RMS energy [0..1] of mu-law audio bytes so the harness
 * can distinguish non-silent audible output from silence without ever keeping
 * raw audio or transcripts.
 */
export function computeUlawRms(ulawBytes) {
  if (!ulawBytes || ulawBytes.byteLength === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < ulawBytes.byteLength; i += 1) {
    const norm = ulawSampleToLinear16(ulawBytes[i]) / 32768;
    sumSq += norm * norm;
  }
  return Math.sqrt(sumSq / ulawBytes.byteLength);
}

/**
 * Synthesizes a repo-authored zero-PII utterance into 8kHz mu-law 20ms frames
 * via Google Cloud TTS using a GCP metadata OAuth token (Cloud Run Job only).
 * Never runs on dry_run and caps duration at <= 20s.
 */
export async function synthesizeUtteranceViaCloudTts({
  text,
  languageCode = "cmn-TW",
  accessToken,
  fetchImpl = fetch,
}) {
  if (!accessToken) {
    throw new Error("tts_access_token_missing");
  }
  const response = await fetchImpl(
    "https://texttospeech.googleapis.com/v1/text:synthesize",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        input: { text },
        voice: { languageCode, name: "cmn-TW-Standard-A" },
        audioConfig: {
          audioEncoding: "MULAW",
          sampleRateHertz: 8000,
        },
      }),
      signal: AbortSignal.timeout(15_000),
    },
  );
  if (!response.ok) {
    throw new Error(`cloud_tts_http_${response.status}`);
  }
  const payload = await response.json();
  if (typeof payload?.audioContent !== "string" || !payload.audioContent) {
    throw new Error("cloud_tts_empty_audio");
  }
  const raw = Buffer.from(payload.audioContent, "base64");
  // Strip 44-byte RIFF/WAV header if Cloud TTS wraps MULAW in WAV.
  const ulawBytes =
    raw.byteLength > 44 && raw.subarray(0, 4).toString("ascii") === "RIFF"
      ? new Uint8Array(raw.subarray(44))
      : new Uint8Array(raw);
  const frames = packetizeUlaw20ms(ulawBytes);
  const pcmSha256 = createHash("sha256").update(ulawBytes).digest("hex");
  return {
    frames,
    duration_ms: frames.length * 20,
    ulaw_sha256: pcmSha256,
    rms: computeUlawRms(ulawBytes),
  };
}
