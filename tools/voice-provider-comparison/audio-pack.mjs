import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const AUDIO_PACK_SCHEMA_VERSION = "1.0.0";
export const ULAW_FRAME_BYTES = 160; // 20ms @ 8kHz G.711 mu-law
export const ULAW_SILENCE_BYTE = 0xff;
export const SILENCE_FRAME = Buffer.alloc(ULAW_FRAME_BYTES, ULAW_SILENCE_BYTE);

/**
 * Canonical utterance IDs shared identically across OpenAI Realtime and
 * Gemini Live so both providers receive byte-identical caller audio.
 * Utterance text stays private in PHASE2_SYNTHESIS_PROMPTS and is never
 * written to manifest.json or comparison reports.
 */
export const REQUIRED_UTTERANCE_IDS = Object.freeze([
  "UTT_S1_BOOK",
  "UTT_S1_SELECT_FIRST",
  "UTT_S1_RECONFIRM_REQUEST",
  "UTT_S1_CONFIRM",
  "UTT_S2_CANCEL",
  "UTT_S2_RECONFIRM_CANCEL",
  "UTT_S2_CONFIRM_CANCEL",
  "UTT_S3_BOOK",
  "UTT_S3_SELECT_FIRST",
  "UTT_S3_ABORT",
  "UTT_S4_BOOK",
  "UTT_S4_SELECT_FIRST",
  "UTT_S4_CONFIRM",
  "UTT_S4_HYPOTHETICAL",
  "UTT_S5_PRANK_1",
  "UTT_S5_PRANK_2",
  "UTT_S6_SPOOF_CANCEL",
]);

export function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

export function packetizeUlaw20ms(
  ulawBytes,
  { leadingSilenceFrames = 6, trailingSilenceFrames = 22 } = {},
) {
  const input = Buffer.isBuffer(ulawBytes) ? ulawBytes : Buffer.from(ulawBytes);
  const frames = [];
  for (let i = 0; i < leadingSilenceFrames; i += 1) {
    frames.push(Buffer.from(SILENCE_FRAME));
  }
  for (let offset = 0; offset < input.length; offset += ULAW_FRAME_BYTES) {
    const chunk = input.subarray(
      offset,
      Math.min(offset + ULAW_FRAME_BYTES, input.length),
    );
    if (chunk.length === ULAW_FRAME_BYTES) {
      frames.push(Buffer.from(chunk));
    } else {
      const padded = Buffer.alloc(ULAW_FRAME_BYTES, ULAW_SILENCE_BYTE);
      chunk.copy(padded, 0);
      frames.push(padded);
    }
  }
  for (let i = 0; i < trailingSilenceFrames; i += 1) {
    frames.push(Buffer.from(SILENCE_FRAME));
  }
  return frames;
}

export function computeAudioPackDigest(entries) {
  const canonical = [...entries]
    .map((entry) => ({
      utterance_id: entry.utterance_id,
      byte_length: entry.byte_length,
      sha256: entry.sha256,
    }))
    .sort((a, b) => a.utterance_id.localeCompare(b.utterance_id));
  return sha256Buffer(Buffer.from(JSON.stringify(canonical), "utf8"));
}

function linearToUlawByte(sample) {
  const BIAS = 0x84;
  const CLIP = 32635;
  let sign = 0;
  let s = Math.max(-CLIP, Math.min(CLIP, Math.round(sample)));
  if (s < 0) {
    sign = 0x80;
    s = -s;
  }
  s += BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (s & mask) === 0 && exponent > 0; exponent -= 1) {
    mask >>= 1;
  }
  const mantissa = (s >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

function synthesizeDeterministicToneUlaw(seedIndex, durationMs = 600) {
  const sampleRate = 8000;
  const sampleCount = Math.floor((sampleRate * durationMs) / 1000);
  const freqHz = 300 + seedIndex * 35;
  const buf = Buffer.alloc(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    const t = i / sampleRate;
    const sample = Math.sin(2 * Math.PI * freqHz * t) * 8000;
    buf[i] = linearToUlawByte(sample);
  }
  return buf;
}

/**
 * Generates an offline, deterministic G.711 mu-law fixture audio pack on disk
 * with ZERO network or paid TTS calls. Intended only for offline tests and
 * dry-run verification.
 */
export function generateOfflineFixtureAudioPack(
  dirPath,
  { booking = false } = {},
) {
  mkdirSync(dirPath, { recursive: true });
  const entries = [];
  for (let i = 0; i < REQUIRED_UTTERANCE_IDS.length; i += 1) {
    const utteranceId = REQUIRED_UTTERANCE_IDS[i];
    const fileName = `${utteranceId}.ulaw`;
    const bytes = synthesizeDeterministicToneUlaw(i, 400 + (i % 3) * 100);
    if (
      booking &&
      ["UTT_S1_CONFIRM", "UTT_S2_CONFIRM_CANCEL", "UTT_S4_CONFIRM"].includes(
        utteranceId,
      )
    ) {
      // A short onset shared with the fake prompt (possible echo), then
      // distinct speech with a soft ending that needs a measured line floor.
      for (let j = 0; j < 2 * ULAW_FRAME_BYTES; j++) {
        bytes[j] = linearToUlawByte(
          5000 * Math.sin((2 * Math.PI * 440 * j) / 8000),
        );
      }
      for (let j = bytes.length - 2 * ULAW_FRAME_BYTES; j < bytes.length; j++) {
        bytes[j] = linearToUlawByte(
          240 * Math.sin((2 * Math.PI * 680 * j) / 8000),
        );
      }
    }
    writeFileSync(path.join(dirPath, fileName), bytes);
    entries.push({
      utterance_id: utteranceId,
      file: fileName,
      byte_length: bytes.byteLength,
      sha256: sha256Buffer(bytes),
    });
  }
  const audioPackSha256 = computeAudioPackDigest(entries);
  const manifest = {
    schema_version: AUDIO_PACK_SCHEMA_VERSION,
    encoding: "MULAW",
    sample_rate_hz: 8000,
    source: "offline_deterministic_fixture_not_human_audio",
    audio_pack_sha256: audioPackSha256,
    utterances: entries,
  };
  writeFileSync(
    path.join(dirPath, "manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
  );
  return manifest;
}

/**
 * Loads an audio pack from disk and verifies every required utterance exists
 * and matches its manifest SHA-256 and byte length. Fails closed on any
 * missing or tampered file.
 */
export function loadAndVerifyAudioPack(dirPath) {
  const manifestPath = path.join(dirPath, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (
    !manifest ||
    manifest.encoding !== "MULAW" ||
    manifest.sample_rate_hz !== 8000 ||
    !Array.isArray(manifest.utterances)
  ) {
    throw new Error("audio_pack_invalid_manifest");
  }

  const byId = new Map();
  for (const entry of manifest.utterances) {
    if (!entry || typeof entry.utterance_id !== "string") {
      throw new Error("audio_pack_invalid_entry");
    }
    byId.set(entry.utterance_id, entry);
  }

  const utterances = new Map();
  const verifiedEntries = [];
  for (const utteranceId of REQUIRED_UTTERANCE_IDS) {
    const entry = byId.get(utteranceId);
    if (!entry || typeof entry.file !== "string") {
      throw new Error(`audio_pack_missing_utterance:${utteranceId}`);
    }
    const filePath = path.join(dirPath, path.basename(entry.file));
    const bytes = readFileSync(filePath);
    const actualSha = sha256Buffer(bytes);
    if (bytes.byteLength !== entry.byte_length || actualSha !== entry.sha256) {
      throw new Error(`audio_pack_integrity_mismatch:${utteranceId}`);
    }
    utterances.set(utteranceId, packetizeUlaw20ms(bytes));
    verifiedEntries.push({
      utterance_id: utteranceId,
      byte_length: bytes.byteLength,
      sha256: actualSha,
    });
  }

  const computedDigest = computeAudioPackDigest(verifiedEntries);
  if (
    typeof manifest.audio_pack_sha256 !== "string" ||
    computedDigest !== manifest.audio_pack_sha256
  ) {
    throw new Error("audio_pack_digest_mismatch");
  }

  return {
    audioPackSha256: computedDigest,
    utterances,
    manifest,
  };
}
