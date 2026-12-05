/**
 * Wire contract for the `DRTS_PAIRED_RECORDING()` dialplan function's GET
 * value, pinned to the worker-side consumer at commit
 * 16f368d055c1eb1ce9493106c78a892e26313ceb
 * (`apps/voice-media-worker/src/recording/pbx-paired-pcm.ts`,
 * `parsePbxPairedCaptureCursor` / `decodePbxPairedCapture` /
 * `pairedCaptureBytes`). That commit lives on a sibling, not-yet-merged
 * branch (Claude2's UV-REC-002 worker/API wiring), so it cannot be imported
 * here without widening this task's write_scopes — these are a literal,
 * SHA-pinned reproduction of its validation rules, used so this task's
 * fixtures prove the producer below (lib/paired-recording-producer.ts)
 * emits a cursor the worker's own parser actually accepts, not just one
 * this task's own tests invented. When that branch merges, a follow-up
 * task should replace this file's body with a direct re-export from the
 * real consumer module and delete the duplication.
 */

/** Asterisk's pilot "wav"/paired-capture sample rate (8 kHz), pinned alongside ASTERISK_WAV_SAMPLE_RATE in asterisk-wav.ts at the cited SHA. */
export const PAIRED_RECORDING_SAMPLE_RATE_HZ = 8_000;
/** 20ms at 8kHz — the ARI active-capture frame size the cited consumer reads in (`sampleCount`/`FRAME_SAMPLES`). */
export const PAIRED_RECORDING_FRAME_SAMPLES = 160;
/** 2 bytes/sample/leg * 2 legs (inbound + outbound), interleaved per sample. */
export const PAIRED_RECORDING_STEREO_SAMPLE_BYTES = 4;
/** 15 minutes at 8kHz, mirrors MAX_PAIRED_CAPTURE_SAMPLES in the cited consumer module. */
export const PAIRED_RECORDING_MAX_SAMPLES =
  PAIRED_RECORDING_SAMPLE_RATE_HZ * 15 * 60;
export const PAIRED_RECORDING_CAPTURE_ID_PATTERN =
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export interface PairedRecordingCursorWire {
  captureId: string;
  carrierChannelId: string;
  rateHz: number;
  sampleZeroUtc: string;
  committedSamples: number;
  prefixSha256: string;
  gapFree: true;
}

export interface PairedRecordingCursor {
  captureId: string;
  carrierChannelId: string;
  sampleZeroUtc: string;
  committedSamples: number;
  prefixSha256: string;
}

/**
 * Re-implements `parsePbxPairedCaptureCursor` byte-for-byte against the raw
 * GET-channel-variable string value, so a fixture that round-trips through
 * this function is evidence the producer's wire format is actually
 * consumable by the pinned worker-side parser, not merely self-consistent.
 */
export function parsePairedRecordingCursorWire(
  raw: unknown,
  channelId: string,
  captureId: string,
): PairedRecordingCursor | null {
  if (
    typeof raw !== "string" ||
    raw.length > 2048 ||
    !PAIRED_RECORDING_CAPTURE_ID_PATTERN.test(captureId) ||
    !channelId.trim()
  ) {
    return null;
  }
  let value: Partial<PairedRecordingCursorWire> | null;
  try {
    value = JSON.parse(raw) as Partial<PairedRecordingCursorWire>;
  } catch {
    return null;
  }
  const origin =
    typeof value?.sampleZeroUtc === "string" && value.sampleZeroUtc.length === 24
      ? Date.parse(value.sampleZeroUtc)
      : NaN;
  if (
    value?.captureId !== captureId ||
    value.carrierChannelId !== channelId ||
    value.rateHz !== PAIRED_RECORDING_SAMPLE_RATE_HZ ||
    value.gapFree !== true ||
    !Number.isFinite(origin) ||
    value.sampleZeroUtc !== new Date(origin).toISOString() ||
    typeof value.committedSamples !== "number" ||
    !Number.isSafeInteger(value.committedSamples) ||
    value.committedSamples < PAIRED_RECORDING_FRAME_SAMPLES ||
    value.committedSamples > PAIRED_RECORDING_MAX_SAMPLES ||
    value.committedSamples % PAIRED_RECORDING_FRAME_SAMPLES !== 0 ||
    typeof value.prefixSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.prefixSha256)
  ) {
    return null;
  }
  return {
    captureId,
    carrierChannelId: channelId,
    sampleZeroUtc: new Date(origin).toISOString(),
    committedSamples: value.committedSamples,
    prefixSha256: value.prefixSha256,
  };
}

export function pairedRecordingCaptureBytes(
  cursor: PairedRecordingCursor,
): number {
  return cursor.committedSamples * PAIRED_RECORDING_STEREO_SAMPLE_BYTES;
}

/** Re-implements `decodePbxPairedCapture`: verifies length + digest, then de-interleaves into separate inbound/outbound sample buffers. */
export function decodePairedRecordingCapture(
  raw: Uint8Array,
  cursor: PairedRecordingCursor,
  sha256Hex: (bytes: Uint8Array) => string,
): { inbound: Buffer; outbound: Buffer } | null {
  if (
    raw.byteLength !== pairedRecordingCaptureBytes(cursor) ||
    sha256Hex(raw) !== cursor.prefixSha256
  ) {
    return null;
  }
  const inbound = Buffer.alloc(cursor.committedSamples * 2);
  const outbound = Buffer.alloc(inbound.byteLength);
  for (let i = 0; i < cursor.committedSamples; i++) {
    const offset = i * PAIRED_RECORDING_STEREO_SAMPLE_BYTES;
    inbound[i * 2] = raw[offset]!;
    inbound[i * 2 + 1] = raw[offset + 1]!;
    outbound[i * 2] = raw[offset + 2]!;
    outbound[i * 2 + 1] = raw[offset + 3]!;
  }
  return { inbound, outbound };
}
