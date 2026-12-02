import { createHash } from "node:crypto";
import { ASTERISK_WAV_SAMPLE_BYTES, ASTERISK_WAV_SAMPLE_RATE } from "./asterisk-wav";

export const MAX_PAIRED_CAPTURE_SAMPLES = ASTERISK_WAV_SAMPLE_RATE * 15 * 60;
const FRAME_SAMPLES = 160;
const SAMPLES_PER_MS = ASTERISK_WAV_SAMPLE_RATE / 1000;
const STEREO_SAMPLE_BYTES = ASTERISK_WAV_SAMPLE_BYTES * 2;
const CAPTURE_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function isPbxPairedCaptureId(value: string): boolean {
  return CAPTURE_ID.test(value);
}

export interface PbxPairedCaptureCursor {
  captureId: string;
  carrierChannelId: string;
  sampleZeroUtc: string;
  committedSamples: number;
  prefixSha256: string;
}

/** Parse an observation from the configured PBX itself. The reported digest
 * covers the interleaved inbound/outbound PCM prefix up to its committed
 * sample cursor. A gap or discontinuity invalidates the entire prefix. */
export function parsePbxPairedCaptureCursor(
  raw: unknown,
  channelId: string,
  captureId: string,
  phase: "active" | "terminal" = "active",
): PbxPairedCaptureCursor | null {
  if (typeof raw !== "string" || raw.length > 2048 ||
    !isPbxPairedCaptureId(captureId) || !channelId.trim()) return null;
  let value: {
    captureId?: unknown;
    carrierChannelId?: unknown;
    rateHz?: unknown;
    sampleZeroUtc?: unknown;
    committedSamples?: unknown;
    prefixSha256?: unknown;
    gapFree?: unknown;
    terminal?: unknown;
  } | null;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const origin = typeof value?.sampleZeroUtc === "string" && value.sampleZeroUtc.length === 24
    ? Date.parse(value.sampleZeroUtc)
    : NaN;
  if (
    value?.captureId !== captureId || value.carrierChannelId !== channelId ||
    value.rateHz !== ASTERISK_WAV_SAMPLE_RATE || value.gapFree !== true ||
    (phase === "terminal" ? value.terminal !== true : value.terminal === true) ||
    !Number.isFinite(origin) ||
    value.sampleZeroUtc !== new Date(origin).toISOString() ||
    typeof value.committedSamples !== "number" ||
    !Number.isSafeInteger(value.committedSamples) ||
    value.committedSamples < FRAME_SAMPLES || value.committedSamples > MAX_PAIRED_CAPTURE_SAMPLES ||
    value.committedSamples % FRAME_SAMPLES !== 0 ||
    typeof value.prefixSha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.prefixSha256)
  ) return null;
  return {
    captureId,
    carrierChannelId: channelId,
    sampleZeroUtc: new Date(origin).toISOString(),
    committedSamples: value.committedSamples,
    prefixSha256: value.prefixSha256,
  };
}

export function pairedCaptureBytes(cursor: PbxPairedCaptureCursor): number {
  return cursor.committedSamples * STEREO_SAMPLE_BYTES;
}

export function decodePbxPairedCapture(raw: Uint8Array, cursor: PbxPairedCaptureCursor) {
  if (
    raw.byteLength !== pairedCaptureBytes(cursor) ||
    createHash("sha256").update(raw).digest("hex") !== cursor.prefixSha256
  ) return null;
  const inbound = Buffer.alloc(cursor.committedSamples * ASTERISK_WAV_SAMPLE_BYTES);
  const outbound = Buffer.alloc(inbound.byteLength);
  for (let i = 0; i < cursor.committedSamples; i++) {
    const offset = i * STEREO_SAMPLE_BYTES;
    inbound[i * 2] = raw[offset]!;
    inbound[i * 2 + 1] = raw[offset + 1]!;
    outbound[i * 2] = raw[offset + 2]!;
    outbound[i * 2 + 1] = raw[offset + 3]!;
  }
  const endMs = cursor.committedSamples / SAMPLES_PER_MS;
  return {
    captureId: cursor.captureId,
    carrierChannelId: cursor.carrierChannelId,
    startMs: 0,
    endMs,
    utcStart: cursor.sampleZeroUtc,
    utcEnd: new Date(Date.parse(cursor.sampleZeroUtc) + endMs).toISOString(),
    inbound,
    outbound,
  };
}

export type PbxPairedCapture = NonNullable<ReturnType<typeof decodePbxPairedCapture>>;

/** The authenticated StasisEnd is independent of the recorder flush. Use
 * it only if both tracks actually cover that instant on the PBX clock. */
export function cutPbxPairedCaptureAtStasisEnd(
  capture: PbxPairedCapture,
  endedAt: string,
): PbxPairedCapture | null {
  const cutoff = Date.parse(endedAt) - Date.parse(capture.utcStart);
  if (!Number.isSafeInteger(cutoff) || cutoff <= 0 || cutoff > capture.endMs ||
    endedAt !== new Date(Date.parse(capture.utcStart) + cutoff).toISOString()) return null;
  const bytes = cutoff * SAMPLES_PER_MS * ASTERISK_WAV_SAMPLE_BYTES;
  return {
    ...capture,
    endMs: cutoff,
    utcEnd: new Date(Date.parse(capture.utcStart) + cutoff).toISOString(),
    inbound: capture.inbound.subarray(0, bytes),
    outbound: capture.outbound.subarray(0, bytes),
  };
}
