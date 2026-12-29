import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import {
  ImmutableRecordingManifests,
  type RecordingManifestRef,
} from "../../../../apps/voice-media-worker/src/recording/immutable-manifest";
import { ObjectStoreRecorderObjectStore } from "../../../../apps/voice-media-worker/src/recording/object-store-recorder";
import {
  RecordingEvidenceError,
  type RecordingScope,
} from "../../../../apps/voice-media-worker/src/recording/sealed-recorder";
import type { ObjectStoreClient } from "../../../../apps/voice-media-worker/src/recording/object-store-client";
// @ts-expect-error -- untyped harness module
import { matchesHeardNoticeAudio } from "../scenario/ua-caller.mjs";
import {
  encodeWavPcm16,
  ulawToPcm16Le,
  // @ts-expect-error -- untyped harness module
} from "../sip-to-llm-sim/audio-synth.mjs";

import type { VoiceRecordingFinalization } from "@drts/contracts";
import type { PbxPairedCapture } from "../../../../apps/voice-media-worker/src/recording/pbx-paired-pcm";
import type {
  RecordingContinuation,
  RecordingContinuationSource,
} from "../../../../apps/voice-media-worker/src/recording/recording-continuation";
import {
  recordingChecksum,
  type RecorderSegment,
} from "../../../../apps/voice-media-worker/src/recording/sealed-recorder";
import type {
  PairedArchiveBinding,
  PairedArchiveEvidence,
} from "./paired-archive";
import { ArchiveTestStore } from "./paired-archive-store";

/** Preserve the spike's create-once policy and the archive's versioned reads. */
export class PbxFixtureStore extends ArchiveTestStore {
  private readonly keys = new Set<string>();
  override async putObjectVersion(
    key: string,
    bytes: Uint8Array,
    metadata: Readonly<Record<string, string>>,
  ) {
    if (this.keys.has(key)) throw new Error("Duplicate recording object");
    this.keys.add(key);
    return super.putObjectVersion(key, bytes, metadata);
  }
  override clear() {
    this.keys.clear();
    super.clear();
  }
}

function checkSegments(
  parts: readonly RecorderSegment[],
  capture: PbxPairedCapture,
) {
  for (const channel of ["inbound", "outbound"] as const) {
    let start = 0;
    const origin = Date.parse(capture.utcStart);
    for (const s of parts.filter((p) => p.channel === channel)) {
      assert.equal(s.startMs, start, "Segment gap or overlap");
      assert(
        Number.isSafeInteger(s.endMs) &&
          s.endMs > start &&
          s.endMs <= capture.endMs,
      );
      assert.equal(Date.parse(s.utcStart), origin + start);
      assert.equal(Date.parse(s.utcEnd), origin + s.endMs);
      const original = capture[channel].subarray(start * 16, s.endMs * 16);
      assert.equal(s.byteLength, original.byteLength);
      assert.equal(
        s.checksum,
        recordingChecksum(original),
        "Segment differs from paired audio",
      );
      start = s.endMs;
    }
    assert.equal(start, capture.endMs, "Incomplete paired recording");
  }
}

/** Seal the active PBX prefix through the same subscription as the final
 * recording. This is an audio checkpoint, never a booking confirmation. */
export async function checkpointLivePbx(
  binding: PairedArchiveBinding,
  source: RecordingContinuationSource,
  continuation: RecordingContinuation,
  live: PbxPairedCapture,
) {
  const {
    client,
    journal,
    scope,
    voiceSessionId: id,
    carrierChannelId,
    captureId,
  } = binding;
  assert(client instanceof ArchiveTestStore && source.sealLiveSegments);
  assert.equal(live.captureId, captureId);
  assert.equal(live.carrierChannelId, carrierChannelId);
  assert(!live.terminalCutoff && live.startMs === 0 && live.endMs > 0);
  assert.equal(
    scope.recordingId,
    recordingChecksum(Buffer.from(JSON.stringify([id, scope.legId]))),
  );
  const history = () => journal.read(id, scope);
  assert.deepEqual(
    (await history()).map((e) => e.kind),
    ["admission", "attachment"],
  );
  await source.sealLiveSegments(
    id,
    scope,
    live.endMs,
    AbortSignal.timeout(8000),
  );
  const parts = async () =>
    (await history()).flatMap((e) => (e.kind === "segment" ? [e.payload] : []));
  const first = await parts();
  assert.equal(first.length, 2);
  checkSegments(first, live);
  const reader = new ImmutableRecordingManifests(
    new ObjectStoreRecorderObjectStore(client),
  );
  const prefix = {
    schemaVersion: 1 as const,
    scope,
    startMs: 0,
    endMs: live.endMs,
    segments: first,
  };
  const checkpoint = await reader.seal(prefix);
  await continuation.recordCheckpoint(id, scope, checkpoint);
  const checkPrefix = async () =>
    assert.deepEqual(await reader.read(scope, checkpoint), prefix);
  await checkPrefix();
  const verify = async (
    capture: PbxPairedCapture,
    receipt: VoiceRecordingFinalization,
  ): Promise<PairedArchiveEvidence> => {
    assert.equal(capture.captureId, captureId);
    assert.equal(capture.carrierChannelId, carrierChannelId);
    assert.equal(capture.utcStart, live.utcStart);
    assert(capture.terminalCutoff && capture.endMs >= live.endMs);
    await checkPrefix();
    const final = await reader.read(scope, receipt.manifestRef);
    assert.deepEqual(final.scope, scope);
    assert.equal(final.startMs, 0);
    assert.equal(final.endMs, capture.endMs);
    assert.deepEqual(final.finalization, {
      closedEventId: receipt.coverage.closedEventId,
      endedAt: capture.utcEnd,
      checkpointRefs: [checkpoint],
    });
    assert.deepEqual(final.segments, await parts());
    assert.deepEqual(final.segments.slice(0, 2), first);
    checkSegments(final.segments, capture);
    const stored = new Map<string, Uint8Array>();
    for (const ref of [checkpoint, receipt.manifestRef, ...final.segments]) {
      const o = await client.getObjectVersion(ref.objectKey, ref.objectVersion);
      assert.equal(o.versionId, ref.objectVersion, "Version changed");
      assert.equal(o.storedAt, ref.durableAt, "Storage time changed");
      assert.equal(o.body.byteLength, ref.byteLength, "Length changed");
      assert.equal(recordingChecksum(o.body), ref.checksum, "Digest changed");
      assert(!stored.has(o.versionId), "Reused recording version");
      stored.set(o.versionId, o.body);
    }
    assert.equal(stored.size, client.size, "Unreferenced recording version");
    for (const ch of ["inbound", "outbound"] as const) {
      const bytes = Buffer.concat(
        final.segments
          .filter((p) => p.channel === ch)
          .map((p) => stored.get(p.objectVersion)!),
      );
      assert(
        bytes.equals(capture[ch]),
        "Archived track differs from original PBX capture",
      );
    }
    return {
      storage: "ephemeral_memory",
      gcsVerified: false,
      livePasses: 0,
      prefixMs: live.endMs,
      terminalMs: capture.endMs,
      inboundBytes: capture.inbound.byteLength,
      outboundBytes: capture.outbound.byteLength,
      segments: final.segments.length,
      versions: stored.size,
    };
  };
  return { checkpoint, checkPrefix, verify };
}
interface Clip {
  ulaw: Uint8Array;
  sha256: string;
}
/** The spool decoder and the Worker already agree. Prove which participant
 * actually said what, using the validated caller clip and PBX disclosure. */
export function verifyPairedDirections(
  pcm: { inbound: Uint8Array; outbound: Uint8Array },
  caller: Clip,
  disclosure: Clip,
) {
  for (const input of [caller, disclosure]) {
    assert(input.ulaw.byteLength > 0);
    assert.equal(
      createHash("sha256").update(input.ulaw).digest("hex"),
      input.sha256,
    );
  }
  assert.notEqual(caller.sha256, disclosure.sha256);
  const match = (audio: Uint8Array, expected: Clip) => {
    const result = matchesHeardNoticeAudio(
      encodeWavPcm16(audio),
      expected.ulaw,
    );
    return (
      result.matched === true &&
      result.coverageRatio === 1 &&
      [
        result.correlation,
        result.headCorrelation,
        result.tailCorrelation,
      ].every(
        (value: unknown) =>
          typeof value === "number" && Number.isFinite(value) && value >= 0.85,
      )
    );
  };
  const foreign = (audio: Uint8Array, other: Clip) =>
    strongestForeignCorrelation(audio, other.ulaw);
  assert(match(pcm.inbound, caller), "missing caller in inbound recording");
  assert(
    match(pcm.outbound, disclosure),
    "missing disclosure in outbound recording",
  );
  assert(
    !match(pcm.inbound, disclosure) && !match(pcm.outbound, caller),
    "crossed or mixed tracks",
  );
  // Whole-track scan: the other participant's clip must not appear at ANY
  // offset (late appends or mixes included), not only near the start.
  assert(
    foreign(pcm.inbound, disclosure) < FOREIGN_CORRELATION_LIMIT,
    "disclosure audio present in inbound recording",
  );
  assert(
    foreign(pcm.outbound, caller) < FOREIGN_CORRELATION_LIMIT,
    "caller audio present in outbound recording",
  );
}

/** Above this normalized correlation a clip counts as present, even when
 * mixed with other legitimate sound. Unrelated audio stays far below. */
const FOREIGN_CORRELATION_LIMIT = 0.3;

/** Highest normalized correlation of the full clip against every 1-sample
 * offset of the track (8 kHz PCM16 LE). */
function strongestForeignCorrelation(
  track: Uint8Array,
  clipUlaw: Uint8Array,
): number {
  const toSamples = (b: Uint8Array) => {
    const buf = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
    const out = new Float64Array(buf.byteLength >> 1);
    for (let i = 0; i < out.length; i++) out[i] = buf.readInt16LE(i * 2);
    return out;
  };
  const x = toSamples(track);
  const c = toSamples(ulawToPcm16Le(clipUlaw));
  const n = c.length;
  if (n === 0 || x.length < n) return 0;
  let clipEnergy = 0;
  for (let i = 0; i < n; i++) clipEnergy += c[i]! * c[i]!;
  if (clipEnergy === 0) return 0;
  const energy = new Float64Array(x.length + 1);
  for (let i = 0; i < x.length; i++) energy[i + 1] = energy[i]! + x[i]! * x[i]!;
  let best = 0;
  for (let off = 0; off + n <= x.length; off++) {
    const window = energy[off + n]! - energy[off]!;
    if (window < clipEnergy * 0.01) continue;
    let dot = 0;
    for (let i = 0; i < n; i++) dot += x[off + i]! * c[i]!;
    const score = dot / Math.sqrt(window * clipEnergy);
    if (score > best) best = score;
  }
  return best;
}

/** While dispatch is still on hold, exercise the *real* immutable manifest
 * reader against this checkpoint and three unusable references. No writes. */
export async function verifyCheckpointIsolation(
  client: ObjectStoreClient,
  scope: RecordingScope,
  checkpoint: RecordingManifestRef,
) {
  const reader = new ImmutableRecordingManifests(
    new ObjectStoreRecorderObjectStore(client),
  );
  const prefix = await reader.read(scope, checkpoint);
  assert.equal(prefix.finalization, undefined);
  assert.equal(prefix.startMs, 0);
  assert(prefix.endMs > 0);
  await assert.rejects(
    reader.read({ ...scope, callId: scope.callId + "-other" }, checkpoint),
    RecordingEvidenceError,
  );
  await assert.rejects(
    reader.read(scope, {
      ...checkpoint,
      objectVersion: checkpoint.objectVersion + "-unavailable",
    }),
    RecordingEvidenceError,
  );
  const other =
    (checkpoint.checksum.startsWith("0") ? "1" : "0") +
    checkpoint.checksum.slice(1);
  await assert.rejects(
    reader.read(scope, { ...checkpoint, checksum: other }),
    RecordingEvidenceError,
  );
  assert.deepEqual(await reader.read(scope, checkpoint), prefix);
  return prefix.endMs;
}
