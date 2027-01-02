import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  packetizeUlaw20ms,
  pcm16LeToUlaw,
  ulawSampleToLinear16,
} from "../../../tools/voice-d2-live-provider/synthetic-audio.mjs";

const RTP_RATE_HZ = 8000;
const MAX_MULAW_INPUT = 32635;
const PCM_BYTES_PER_SAMPLE = 2;

export const TRANSCODE_PROFILE = Object.freeze({
  container: "raw",
  sample_format: "g711_mulaw",
  sample_rate_hz: RTP_RATE_HZ,
  channels: 1,
  profile: "pcmu_8khz_mono_20ms",
  packetization_ms: 20,
  command:
    "node tests/fixtures/voice-audio-e2e/wav.mjs <input.wav> <output.ulaw>",
  version: "voice-audio-box-pcmu-v1",
});

export function inspectWav(bytes) {
  if (
    bytes.length < 12 ||
    bytes.toString("latin1", 0, 4) !== "RIFF" ||
    bytes.toString("latin1", 8, 12) !== "WAVE" ||
    bytes.readUInt32LE(4) !== bytes.length - 8
  ) {
    throw new Error("invalid_riff_wave");
  }

  let format;
  let pcm;
  for (let offset = 12; offset < bytes.length; ) {
    if (offset + 8 > bytes.length) throw new Error("truncated_wav_chunk");
    const kind = bytes.toString("latin1", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    offset = end + (size % 2);
    if (offset > bytes.length) throw new Error("truncated_wav_chunk");
    if (kind === "fmt ") {
      if (format) throw new Error("duplicate_wav_format");
      format = bytes.subarray(start, end);
    }
    if (kind === "data") {
      if (pcm) throw new Error("duplicate_wav_data");
      pcm = bytes.subarray(start, end);
    }
  }

  if (
    !format ||
    (format.length !== 16 &&
      !(format.length === 18 && format.readUInt16LE(16) === 0)) ||
    format.readUInt16LE(0) !== 1 ||
    format.readUInt16LE(14) !== 16
  ) {
    throw new Error("unsupported_wav_format");
  }
  const channels = format.readUInt16LE(2);
  const sampleRate = format.readUInt32LE(4);
  const frameBytes = channels * PCM_BYTES_PER_SAMPLE;
  if (
    (channels !== 1 && channels !== 2) ||
    sampleRate < RTP_RATE_HZ ||
    sampleRate > 192000 ||
    format.readUInt16LE(12) !== frameBytes ||
    format.readUInt32LE(8) !== sampleRate * frameBytes
  ) {
    throw new Error("invalid_wav_format");
  }
  if (!pcm?.length) throw new Error("empty_wav_audio");
  if (pcm.length % frameBytes !== 0) throw new Error("partial_wav_frame");

  const firstSample = pcm.readInt16LE(0);
  let varies = false;
  for (let offset = 0; offset < pcm.length; offset += PCM_BYTES_PER_SAMPLE) {
    const sample = pcm.readInt16LE(offset);
    if (sample === -32768 || sample === 32767)
      throw new Error("clipped_wav_audio");
    if (sample !== firstSample) varies = true;
  }
  const frameCount = pcm.length / frameBytes;
  const duration = Math.round((frameCount * 1000) / sampleRate);
  if (!varies || duration === 0) throw new Error("empty_wav_audio");

  return {
    pcm,
    format: {
      container: "wav",
      sample_format: "pcm_s16le",
      sample_rate_hz: sampleRate,
      channels,
      frame_count: frameCount,
      duration_ms: duration,
    },
  };
}

export function transcodeWavToPcmu(wav) {
  const { pcm, format } = inspectWav(wav);
  const {
    sample_rate_hz: sourceRate,
    channels,
    frame_count: sourceFrames,
  } = format;
  const frameCount = Math.floor((sourceFrames * RTP_RATE_HZ) / sourceRate);
  const resampled = Buffer.alloc(frameCount * PCM_BYTES_PER_SAMPLE);

  // Average each output frame's exact source interval before μ-law encoding.
  for (let frame = 0; frame < frameCount; frame += 1) {
    const end = (frame + 1) * sourceRate;
    let position = frame * sourceRate;
    let weightedSum = 0;
    while (position < end) {
      const inputFrame = Math.floor(position / RTP_RATE_HZ);
      const next = Math.min(end, (inputFrame + 1) * RTP_RATE_HZ);
      const offset = inputFrame * channels * PCM_BYTES_PER_SAMPLE;
      let sum = pcm.readInt16LE(offset);
      if (channels === 2) sum += pcm.readInt16LE(offset + PCM_BYTES_PER_SAMPLE);
      weightedSum += sum * (next - position);
      position = next;
    }
    const sample = Math.round(weightedSum / (sourceRate * channels));
    if (Math.abs(sample) > MAX_MULAW_INPUT)
      throw new Error("clipped_pcmu_audio");
    resampled.writeInt16LE(sample, frame * PCM_BYTES_PER_SAMPLE);
  }

  const encoded = pcm16LeToUlaw(resampled);
  const firstDecoded = ulawSampleToLinear16(encoded[0]);
  if (encoded.every((byte) => ulawSampleToLinear16(byte) === firstDecoded))
    throw new Error("empty_pcmu_audio");
  // The upstream packetizer pads with μ-law silence. Corpus conversion retains
  // all frames. Run budgets belong to the hosted per-call scheduler.
  const bytes = Buffer.concat(packetizeUlaw20ms(encoded, Infinity));
  return {
    bytes,
    originalFormat: format,
    transcodedFormat: {
      ...TRANSCODE_PROFILE,
      frame_count: bytes.length,
      duration_ms: bytes.length / (RTP_RATE_HZ / 1000),
    },
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output || process.argv.length !== 4) {
    console.error("usage: wav.mjs <input.wav> <output.ulaw>");
    process.exitCode = 1;
  } else {
    try {
      writeFileSync(output, transcodeWavToPcmu(readFileSync(input)).bytes, {
        flag: "wx",
      });
    } catch (error) {
      console.error(error.code ?? error.message);
      process.exitCode = 1;
    }
  }
}
