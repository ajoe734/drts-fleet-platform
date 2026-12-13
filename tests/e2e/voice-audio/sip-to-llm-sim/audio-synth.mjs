import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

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

export function ulawToPcm16Le(ulawBytes) {
  const out = Buffer.alloc(ulawBytes.byteLength * 2);
  for (let i = 0; i < ulawBytes.byteLength; i += 1) {
    out.writeInt16LE(ulawSampleToLinear16(ulawBytes[i]), i * 2);
  }
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export function encodeWavPcm16(pcm16Bytes, sampleRate = 8000, channels = 1) {
  const dataSize = pcm16Bytes.byteLength;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, Buffer.from(pcm16Bytes)]);
}

export function decodeWavPcm16(wavBuffer) {
  const buf = Buffer.from(wavBuffer);
  if (
    buf.byteLength < 44 ||
    buf.subarray(0, 4).toString("ascii") !== "RIFF" ||
    buf.subarray(8, 12).toString("ascii") !== "WAVE"
  ) {
    throw new Error("invalid_wav_header");
  }
  let offset = 12;
  let sampleRate = 8000;
  let channels = 1;
  while (offset + 8 <= buf.byteLength) {
    const chunkId = buf.subarray(offset, offset + 4).toString("ascii");
    const chunkSize = buf.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (chunkId === "fmt " && chunkSize >= 16) {
      channels = buf.readUInt16LE(bodyStart + 2);
      sampleRate = buf.readUInt32LE(bodyStart + 4);
    } else if (chunkId === "data") {
      return {
        sampleRate,
        channels,
        pcm16Bytes: new Uint8Array(
          buf.subarray(bodyStart, Math.min(buf.byteLength, bodyStart + chunkSize)),
        ),
      };
    }
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }
  throw new Error("wav_data_chunk_missing");
}

export function packetizeUlaw20ms(ulawBytes, maxSeconds = 20) {
  const frameSize = 160;
  const maxFrames = Math.floor((maxSeconds * 1000) / 20);
  const frames = [];
  for (
    let offset = 0;
    offset < ulawBytes.byteLength && frames.length < maxFrames;
    offset += frameSize
  ) {
    const slice = ulawBytes.subarray(offset, offset + frameSize);
    if (slice.byteLength === frameSize) {
      frames.push(new Uint8Array(slice));
    } else {
      const padded = new Uint8Array(frameSize);
      padded.fill(0xff);
      padded.set(slice, 0);
      frames.push(padded);
    }
  }
  return frames;
}

export function computeUlawRms(ulawBytes) {
  if (!ulawBytes || ulawBytes.byteLength === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < ulawBytes.byteLength; i += 1) {
    const norm = ulawSampleToLinear16(ulawBytes[i]) / 32768;
    sumSq += norm * norm;
  }
  return Math.sqrt(sumSq / ulawBytes.byteLength);
}

export function mixAdditiveNoise(ulawBytes, noiseProfile = "quiet_indoor") {
  if (noiseProfile === "quiet_indoor" || ulawBytes.byteLength === 0) {
    return ulawBytes;
  }
  const amplitude = noiseProfile === "street_traffic" ? 260 : 140;
  const pcm = Buffer.from(ulawToPcm16Le(ulawBytes));
  let seed = 0x9e3779b9;
  for (let i = 0; i + 1 < pcm.byteLength; i += 2) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const white = ((seed >>> 16) / 65535) * 2 - 1;
    const mixed = Math.max(
      -32767,
      Math.min(32767, Math.round(pcm.readInt16LE(i) + white * amplitude)),
    );
    pcm.writeInt16LE(mixed, i);
  }
  return pcm16LeToUlaw(pcm);
}

async function runEdgeTtsOnce({ text, voice, workDir }) {
  const id = randomUUID().slice(0, 8);
  const mp3Path = path.join(workDir, `${id}.mp3`);
  const ulawPath = path.join(workDir, `${id}.ulaw`);
  try {
    await execFileAsync(
      "edge-tts",
      ["--voice", voice, "--text", text, "--write-media", mp3Path],
      { timeout: 15_000 },
    );
    await execFileAsync(
      "ffmpeg",
      ["-y", "-i", mp3Path, "-ar", "8000", "-ac", "1", "-f", "mulaw", ulawPath],
      { timeout: 15_000 },
    );
    const bytes = new Uint8Array(await readFile(ulawPath));
    if (bytes.byteLength < 320) throw new Error("edge_tts_too_short");
    return { synthesizer: "edge-tts", ulawBytes: bytes };
  } finally {
    await Promise.allSettled([rm(mp3Path, { force: true }), rm(ulawPath, { force: true })]);
  }
}

async function synthesizeViaEdgeTts({ text, voice, workDir }) {
  const primaryVoice = voice || "zh-TW-HsiaoChenNeural";
  try {
    return await runEdgeTtsOnce({ text, voice: primaryVoice, workDir });
  } catch (err) {
    if (primaryVoice === "zh-TW-HsiaoChenNeural") throw err;
    return await runEdgeTtsOnce({
      text,
      voice: "zh-TW-HsiaoChenNeural",
      workDir,
    });
  }
}

async function synthesizeViaCloudTts({ text, accessToken }) {
  if (!accessToken) throw new Error("cloud_tts_token_missing");
  const res = await fetch("https://texttospeech.googleapis.com/v1/text:synthesize", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      input: { text },
      voice: { languageCode: "cmn-TW", name: "cmn-TW-Standard-A" },
      audioConfig: { audioEncoding: "MULAW", sampleRateHertz: 8000 },
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`cloud_tts_http_${res.status}`);
  const payload = await res.json();
  if (typeof payload?.audioContent !== "string" || !payload.audioContent) {
    throw new Error("cloud_tts_empty");
  }
  const raw = Buffer.from(payload.audioContent, "base64");
  const ulawBytes =
    raw.byteLength > 44 && raw.subarray(0, 4).toString("ascii") === "RIFF"
      ? new Uint8Array(raw.subarray(44))
      : new Uint8Array(raw);
  return { synthesizer: "gcp-cloud-tts", ulawBytes };
}

async function synthesizeViaEspeak({ text, workDir }) {
  const id = randomUUID().slice(0, 8);
  const wavPath = path.join(workDir, `${id}.wav`);
  const ulawPath = path.join(workDir, `${id}.ulaw`);
  try {
    await execFileAsync(
      "espeak-ng",
      ["-v", "cmn", "-s", "155", "-a", "95", "-w", wavPath, "--", text],
      { timeout: 10_000 },
    );
    await execFileAsync(
      "ffmpeg",
      ["-y", "-i", wavPath, "-ar", "8000", "-ac", "1", "-f", "mulaw", ulawPath],
      { timeout: 10_000 },
    );
    const bytes = new Uint8Array(await readFile(ulawPath));
    if (bytes.byteLength < 320) throw new Error("espeak_too_short");
    return { synthesizer: "espeak-ng", ulawBytes: bytes };
  } finally {
    await Promise.allSettled([rm(wavPath, { force: true }), rm(ulawPath, { force: true })]);
  }
}

export async function synthesizeSpeechToUlawFrames({
  text,
  voice = "zh-TW-HsiaoChenNeural",
  noiseProfile = "quiet_indoor",
  accessToken = null,
  workDir = "/tmp/sip-sim-audio",
}) {
  await mkdir(workDir, { recursive: true });
  let synth = null;
  const attempts = [];
  for (const fn of [
    () => synthesizeViaEdgeTts({ text, voice, workDir }),
    () => synthesizeViaCloudTts({ text, accessToken }),
    () => synthesizeViaEspeak({ text, workDir }),
  ]) {
    try {
      synth = await fn();
      break;
    } catch (err) {
      attempts.push(err instanceof Error ? err.message : String(err));
    }
  }
  if (!synth) {
    throw new Error(`all_synthesizers_failed: ${attempts.join("; ")}`);
  }
  const mixed = mixAdditiveNoise(synth.ulawBytes, noiseProfile);
  const frames = packetizeUlaw20ms(mixed, 20);
  return {
    synthesizer: synth.synthesizer,
    ulawBytes: mixed,
    frames,
    durationMs: frames.length * 20,
    rms: computeUlawRms(mixed),
    sha256: createHash("sha256").update(mixed).digest("hex"),
  };
}
