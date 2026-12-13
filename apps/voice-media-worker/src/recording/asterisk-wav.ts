export const ASTERISK_WAV_HEADER_BYTES = 44;
export const ASTERISK_WAV_SAMPLE_RATE = 8_000;
export const ASTERISK_WAV_SAMPLE_BYTES = 2;

/** The pilot's Asterisk "wav" format is mono 8 kHz, 16-bit PCM. Asterisk
 * leaves both RIFF sizes zero until it closes the writer. The live caller
 * separately checks material availability and active recording identity. */
export function getAsteriskWavPcm(
  bytes: Uint8Array,
  state: "open" | "closed",
): Uint8Array | null {
  const sampleBytes = ASTERISK_WAV_SAMPLE_BYTES;
  const byteRate = ASTERISK_WAV_SAMPLE_RATE * sampleBytes;
  const dataSize = bytes.byteLength - ASTERISK_WAV_HEADER_BYTES;
  if (dataSize < byteRate / 1_000 || dataSize % sampleBytes !== 0) return null;

  const wav = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    wav.toString("latin1", 0, 4) !== "RIFF" ||
    wav.readUInt32LE(4) !== (state === "open" ? 0 : bytes.byteLength - 8) ||
    wav.toString("latin1", 8, 16) !== "WAVEfmt " ||
    wav.readUInt32LE(16) !== 16 ||
    wav.readUInt16LE(20) !== 1 ||
    wav.readUInt16LE(22) !== 1 ||
    wav.readUInt32LE(24) !== ASTERISK_WAV_SAMPLE_RATE ||
    wav.readUInt32LE(28) !== byteRate ||
    wav.readUInt16LE(32) !== sampleBytes ||
    wav.readUInt16LE(34) !== 16 ||
    wav.toString("latin1", 36, 40) !== "data" ||
    wav.readUInt32LE(40) !== (state === "open" ? 0 : dataSize)
  ) return null;
  return bytes.subarray(ASTERISK_WAV_HEADER_BYTES);
}
