import { strict as assert } from "node:assert";
import type {
  VoiceRecordingAdmission,
  VoiceRecordingFinalization,
} from "@drts/contracts";
import {
  ASTERISK_WAV_SAMPLE_BYTES,
  ASTERISK_WAV_SAMPLE_RATE,
} from "../../../../apps/voice-media-worker/src/recording/asterisk-wav";
import {
  ImmutableRecordingManifests,
  type RecordingManifestRef,
} from "../../../../apps/voice-media-worker/src/recording/immutable-manifest";
import { ObjectStoreRecorderObjectStore } from "../../../../apps/voice-media-worker/src/recording/object-store-recorder";
import {
  isPbxPairedCaptureId,
  MAX_PAIRED_CAPTURE_SAMPLES,
  type PbxPairedCapture,
  type PbxTerminalPairedCapture,
} from "../../../../apps/voice-media-worker/src/recording/pbx-paired-pcm";
import {
  RecordingContinuation,
  type RecordingContinuationJournal,
} from "../../../../apps/voice-media-worker/src/recording/recording-continuation";
import {
  recordingChecksum,
  type RecorderSegment,
  type RecordingScope,
} from "../../../../apps/voice-media-worker/src/recording/sealed-recorder";
import { ArchiveTestStore } from "./paired-archive-store";

const channels = ["inbound", "outbound"] as const;
const samplesPerMs = ASTERISK_WAV_SAMPLE_RATE / 1000;
const bytesPerMs = samplesPerMs * ASTERISK_WAV_SAMPLE_BYTES;

export interface PairedArchiveBinding {
  voiceSessionId: string;
  carrierChannelId: string;
  /** The UUID the PBX recording was armed with. Not the recording ID. */
  captureId: string;
  /** Exactly as the API authorized it. */
  scope: RecordingScope;
  journal: RecordingContinuationJournal;
  /** Only the in-memory store. A real bucket client is refused. */
  client: ArchiveTestStore;
}
export interface PairedArchiveEnd {
  closedEventId: string;
  /** From the persisted call-end event, not from the capture under test. */
  stasisEndAt: string;
  /** From the separately decoded PBX spool, in carrier order. */
  inboundSha256: string;
  outboundSha256: string;
}
/** Carries no call, session, object or audio identity. */
export interface PairedArchiveEvidence {
  storage: "ephemeral_memory";
  gcsVerified: false;
  livePasses: 0;
  prefixMs: number;
  terminalMs: number;
  inboundBytes: number;
  outboundBytes: number;
  segments: number;
  versions: number;
}

function snapshot(
  input: PbxPairedCapture,
  captureId: string,
  channelId: string,
) {
  assert.equal(input.captureId, captureId, "PBX capture ID");
  assert.equal(input.carrierChannelId, channelId, "Capture carrier channel");
  assert.equal(input.startMs, 0, "Capture must start at zero");
  assert(
    Number.isSafeInteger(input.endMs) &&
      input.endMs > 0 &&
      input.endMs * samplesPerMs <= MAX_PAIRED_CAPTURE_SAMPLES,
    "Capture length",
  );
  assert.equal(
    input.utcStart,
    new Date(input.utcStart).toISOString(),
    "Capture UTC start",
  );
  assert.equal(
    input.utcEnd,
    new Date(Date.parse(input.utcStart) + input.endMs).toISOString(),
    "Capture UTC end",
  );
  for (const channel of channels)
    assert.equal(
      input[channel].byteLength,
      input.endMs * bytesPerMs,
      `Capture ${channel} track length`,
    );
  return {
    ...input,
    inbound: Buffer.from(input.inbound),
    outbound: Buffer.from(input.outbound),
  };
}

/** Archive one call through the Worker's own recording components. Call this
 * once per recording, while the PBX capture is still active. A retry after a
 * failure must pass the same prefix. The result is an audio checkpoint. It is
 * no evidence that the passenger confirmed a booking. */
export async function checkpointPairedArchive(
  binding: PairedArchiveBinding,
  active: PbxPairedCapture,
) {
  const { voiceSessionId, carrierChannelId, captureId, client, journal } =
    binding;
  const scope = Object.freeze({ ...binding.scope });
  assert(client instanceof ArchiveTestStore, "Isolated memory store required");
  assert(
    voiceSessionId.trim() &&
      carrierChannelId.trim() &&
      isPbxPairedCaptureId(captureId) &&
      scope.legId.trim() &&
      // VoicePbxAdmissionService derives the recording ID like this. A match
      // binds session and leg. It does not show that recording was authorized.
      scope.recordingId ===
        recordingChecksum(
          Buffer.from(JSON.stringify([voiceSessionId, scope.legId])),
        ),
    "Archive identity",
  );
  const prefix = snapshot(active, captureId, carrierChannelId);
  assert(!prefix.terminalCutoff, "Checkpoint needs an active capture");
  // Refuse before writing. A second checkpoint would break the first closure.
  const started = await journal.read(voiceSessionId, scope);
  assert(
    !started.some((e) =>
      ["checkpoint", "closure", "finalized"].includes(e.kind),
    ),
    "Recording already has a checkpoint",
  );
  const store = new ObjectStoreRecorderObjectStore(client);
  const manifests = new ImmutableRecordingManifests(store);
  let closure:
    | {
        closedEventId: string;
        endedAt: string;
        endMs: number;
        checkpointRefs: RecordingManifestRef[];
      }
    | undefined;
  let hungUpAt: string | undefined;
  let sealed:
    | {
        result: VoiceRecordingFinalization;
        authority: VoiceRecordingAdmission | undefined;
      }
    | undefined;
  // Every close returns a handle to this one recording, so all of them share
  // the outcome of the latest attempt.
  let verified: PairedArchiveEvidence | undefined;
  let attempt = 0;
  function begin() {
    verified = undefined;
    return ++attempt;
  }
  // Once an admission was seen, losing it is an error. The recording must not
  // pass as one that never had a grant.
  let admitted = started.some((event) => event.kind === "admission");
  const continuation = new RecordingContinuation(store, journal, {
    subscribe() {
      throw new Error("Driver owns PBX event delivery");
    },
    // Only this function can reach the recorder, so there is no grant to check.
    ingress: {
      async authorize() {
        return { source: "recording_fork", channels };
      },
    },
    closure: {
      async resolve() {
        return closure ? structuredClone(closure) : null;
      },
    },
  });
  async function readAuthority() {
    const events = await journal.read(voiceSessionId);
    admitted ||= events.some((event) => event.kind === "admission");
    return admitted
      ? continuation.readAttachedAdmission(voiceSessionId, scope)
      : undefined;
  }
  async function appendRange(capture: PbxPairedCapture, startMs: number) {
    const segments: RecorderSegment[] = [];
    for (const channel of channels)
      segments.push(
        await continuation.recordFork(voiceSessionId, scope, "driver", {
          ...scope,
          channel,
          startMs,
          endMs: capture.endMs,
          utcStart: new Date(
            Date.parse(capture.utcStart) + startMs,
          ).toISOString(),
          utcEnd: capture.utcEnd,
          bytes: capture[channel].subarray(startMs * bytesPerMs),
        }),
      );
    return segments;
  }
  const initial = await appendRange(prefix, 0);
  const checkpoint = await manifests.seal({
    schemaVersion: 1,
    scope,
    startMs: 0,
    endMs: prefix.endMs,
    segments: initial,
  });
  await continuation.recordCheckpoint(voiceSessionId, scope, checkpoint);

  async function close(
    terminal: PbxTerminalPairedCapture,
    proof: PairedArchiveEnd,
  ) {
    const end = snapshot(terminal, captureId, carrierChannelId);
    const { closedEventId, stasisEndAt, inboundSha256, outboundSha256 } = proof;
    const digests = { inbound: inboundSha256, outbound: outboundSha256 };
    // Every check on the capture runs before the first write.
    assert(closedEventId.trim(), "Closing event ID");
    assert.equal(terminal.stasisEndAt, stasisEndAt, "Capture StasisEnd");
    assert.deepEqual(
      end.terminalCutoff,
      { carrierEndSample: end.endMs * samplesPerMs, stasisEndAt },
      "PBX terminal cutoff",
    );
    assert(
      Date.parse(end.utcEnd) <= Date.parse(stasisEndAt),
      "Audio after StasisEnd",
    );
    assert(
      Date.parse(checkpoint.durableAt) <= Date.parse(stasisEndAt),
      "Checkpoint was stored after StasisEnd",
    );
    assert.equal(end.utcStart, prefix.utcStart, "Capture UTC origin changed");
    assert(end.endMs >= prefix.endMs, "Capture ends before the checkpoint");
    assert.notEqual(inboundSha256, outboundSha256, "Tracks are identical");
    for (const channel of channels) {
      assert(
        end[channel].some((byte) => byte !== 0),
        `Track ${channel} is silent`,
      );
      assert.equal(
        recordingChecksum(end[channel]),
        digests[channel],
        `PBX ${channel} digest`,
      );
      assert(
        end[channel]
          .subarray(0, prefix[channel].length)
          .equals(prefix[channel]),
        `Checkpoint ${channel} prefix changed`,
      );
    }
    const requested = {
      closedEventId,
      endMs: end.endMs,
      endedAt: end.utcEnd,
      checkpointRefs: [checkpoint],
    };
    // The first valid close fixes the event, its time and the audio end.
    closure ??= requested;
    hungUpAt ??= stasisEndAt;
    assert.deepEqual(requested, closure, "Closing evidence changed");
    assert.equal(stasisEndAt, hungUpAt, "StasisEnd changed");
    begin();
    const tail =
      end.endMs > prefix.endMs ? await appendRange(end, prefix.endMs) : [];
    await continuation.recordClosure(voiceSessionId, scope, "driver");

    /** Use as the runner's finalizeRecording. Reads every version back. */
    async function finalize(expected: RecordingScope) {
      const current = begin();
      assert.deepEqual(expected, scope, "Finalize scope");
      const authority = await readAuthority();
      const seal = () =>
        continuation.finalize(voiceSessionId, scope, authority);
      sealed ??= { result: await seal(), authority };
      const { result } = sealed;
      // The repeat must return the same version, also in a later call.
      assert.deepEqual(await seal(), result, "Final recording changed");

      const { manifestRef } = result;
      assert.deepEqual(
        await manifests.read(scope, checkpoint),
        {
          schemaVersion: 1,
          scope,
          startMs: 0,
          endMs: prefix.endMs,
          segments: initial,
        },
        "Checkpoint manifest",
      );
      const saved = await manifests.read(scope, manifestRef);
      assert.deepEqual(
        saved,
        {
          schemaVersion: 1,
          scope,
          startMs: 0,
          endMs: end.endMs,
          segments: [...initial, ...tail],
          finalization: {
            closedEventId,
            endedAt: end.utcEnd,
            checkpointRefs: [checkpoint],
          },
        },
        "Final manifest",
      );

      const refs = [checkpoint, manifestRef, ...saved.segments];
      const stored = new Map<string, Uint8Array>();
      for (const ref of refs) {
        const object = await client.getObjectVersion(
          ref.objectKey,
          ref.objectVersion,
        );
        assert.equal(object.versionId, ref.objectVersion, "Stored version");
        assert.equal(object.storedAt, ref.durableAt, "Stored time");
        assert.equal(object.body.byteLength, ref.byteLength, "Stored length");
        assert.equal(
          recordingChecksum(object.body),
          ref.checksum,
          "Stored digest",
        );
        stored.set(ref.objectVersion, object.body);
      }
      for (const channel of channels)
        assert(
          Buffer.concat(
            saved.segments
              .filter((segment) => segment.channel === channel)
              .map((segment) => stored.get(segment.objectVersion)!),
          ).equals(end[channel]),
          `Stored ${channel} track differs from the PBX`,
        );

      const events = await journal.read(voiceSessionId, scope);
      for (const [kind, payloads] of [
        ["segment", [...initial, ...tail]],
        ["checkpoint", [checkpoint]],
        ["closure", [requested]],
        ["finalized", [result]],
      ] as const)
        assert.deepEqual(
          events.filter((e) => e.kind === kind).map((e) => e.payload),
          payloads,
          `Journal ${kind} index`,
        );
      assert.deepEqual(
        events.filter((e) => e.kind === "finalized").map((e) => e.authority),
        [sealed.authority],
        "Journal final authority",
      );
      assert.deepEqual(
        await readAuthority(),
        sealed.authority,
        "Recording authority changed",
      );
      // A newer attempt decides, also when it already failed.
      if (current === attempt)
        verified = {
          storage: "ephemeral_memory",
          gcsVerified: false,
          livePasses: 0,
          prefixMs: prefix.endMs,
          terminalMs: end.endMs,
          inboundBytes: end.inbound.byteLength,
          outboundBytes: end.outbound.byteLength,
          segments: saved.segments.length,
          versions: stored.size,
        };
      return result;
    }
    return {
      finalize,
      /** Available only after the latest finalize of any handle verified
       * everything. A repeated close needs a new finalize. */
      evidence() {
        assert(verified, "Archive is not verified");
        return { ...verified };
      },
    };
  }
  return { checkpoint, close };
}
