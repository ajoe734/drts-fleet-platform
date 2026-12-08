import { muLawToPcm16 } from "../media/audio-codec";
import {
  ASTERISK_WAV_SAMPLE_BYTES,
  ASTERISK_WAV_SAMPLE_RATE,
} from "./asterisk-wav";
import type { PbxPairedCapture } from "./pbx-paired-pcm";

const bytesPerMs =
  (ASTERISK_WAV_SAMPLE_RATE * ASTERISK_WAV_SAMPLE_BYTES) / 1_000;

function findAlignedAudio(
  outbound: Buffer,
  expected: Buffer,
  offset = 0,
): number {
  for (
    let found = outbound.indexOf(expected, offset);
    found !== -1;
    found = outbound.indexOf(expected, found + 1)
  ) {
    if (found % ASTERISK_WAV_SAMPLE_BYTES === 0) return found;
  }
  return -1;
}

/** Match the exact decoded carrier prompt once within the observed PBX
 * boundaries. Timing comes from the paired capture's committed sample clock. */
export function matchPbxRecordedAudio(
  capture: PbxPairedCapture,
  encoded: Uint8Array,
  startedAt: string,
  completedAt: string,
): { startMs: number; endMs: number } | undefined {
  const origin = Date.parse(capture.utcStart);
  const startMs = Date.parse(startedAt) - origin;
  const completedMs = Date.parse(completedAt) - origin;
  if (
    capture.startMs !== 0 ||
    !Number.isSafeInteger(capture.endMs) ||
    !Number.isSafeInteger(startMs) ||
    !Number.isSafeInteger(completedMs) ||
    startMs < 0 ||
    completedMs <= startMs ||
    completedMs > capture.endMs ||
    Date.parse(capture.utcEnd) !== origin + capture.endMs ||
    capture.inbound.byteLength !== capture.endMs * bytesPerMs ||
    capture.outbound.byteLength !== capture.inbound.byteLength
  )
    return undefined;

  const decoded = muLawToPcm16(encoded);
  if (!decoded.some((sample) => sample !== 0)) return undefined;
  const expected = Buffer.alloc(decoded.length * ASTERISK_WAV_SAMPLE_BYTES);
  decoded.forEach((sample, index) =>
    expected.writeInt16LE(sample, index * ASTERISK_WAV_SAMPLE_BYTES),
  );

  const window = capture.outbound.subarray(
    startMs * bytesPerMs,
    completedMs * bytesPerMs,
  );
  const startByte = findAlignedAudio(window, expected);
  if (
    startByte === -1 ||
    startByte % bytesPerMs !== 0 ||
    expected.length % bytesPerMs !== 0 ||
    findAlignedAudio(
      window,
      expected,
      startByte + ASTERISK_WAV_SAMPLE_BYTES,
    ) !== -1
  )
    return undefined;

  const measuredStart = startMs + startByte / bytesPerMs;
  return {
    startMs: measuredStart,
    endMs: measuredStart + expected.length / bytesPerMs,
  };
}
