import {
  RecordingContinuation,
  type RecordingContinuationSource,
  type RecordingContinuationJournal,
} from "./recording-continuation";
import { MediaRecordingAdapter } from "./media-recording-adapter";
import type { RecordingClosureLedger } from "./final-manifest";
import { ObjectStoreRecorderObjectStore } from "./object-store-recorder";
import type { ObjectStoreClient } from "./object-store-client";
import { S3ObjectStoreClient } from "./s3-object-store-client";
import { resolveVoiceRecordingS3StorageConfig } from "./s3-object-store-client.config";
import { GcsObjectStoreClient } from "./gcs-object-store-client";
import { resolveVoiceRecordingGcsStorageConfig } from "./gcs-object-store-client.config";
import { GoogleMetadataGcsAccessTokenSource } from "../server/workload-identity-token-source";

/**
 * Honest "no trusted call-close source configured yet" `RecordingClosureLedger`
 * (Codex reopen round 5/6, R4): resolving the S3 object-store gap (below)
 * does not by itself unblock `MediaRecordingAdapter.sealFinalRecording` --
 * that method also needs a genuine trusted call-close event from the real
 * call/line authority, which is the same missing
 * `apps/api/src/modules/cti-ivr` `callAuthorityVerifier` channel
 * `server.ts` already documents as absent. This ledger never fabricates a
 * closure: `resolve` always returns `null` (the documented "no closure
 * found" outcome `FinalRecordingManifests.seal`/`sealFinalRecording` both
 * already handle by failing with `RecordingEvidenceError`), so constructing
 * a real `MediaRecordingAdapter` here cannot silently manufacture success
 * once a caller actually reaches it.
 */
class UnconfiguredRecordingClosureLedger implements RecordingClosureLedger {
  async resolve(): ReturnType<RecordingClosureLedger["resolve"]> {
    return null;
  }
}

/**
 * Resolves this worker's configured recording object-store backend --
 * GCS when `VOICE_RECORDING_OBJECT_STORE_PROVIDER=gcs`, S3/S3-compatible
 * when configured that way, or `undefined` when unconfigured. UV-REC-002:
 * the GCS client, config resolver and bucket validation already existed
 * (UV-REC-001), but both call sites below previously only ever tried
 * `resolveVoiceRecordingS3StorageConfig` -- a deployment that set
 * `VOICE_RECORDING_OBJECT_STORE_PROVIDER=gcs` with an otherwise-complete
 * GCS configuration still failed closed at startup, because the S3
 * resolver rejects any mode other than `s3`/`s3-compatible`/`disabled`.
 * Dispatches on the raw env value first (rather than try/catching both
 * resolvers) so a genuine GCS misconfiguration (e.g. a missing bucket)
 * still throws its own specific error instead of being swallowed into a
 * silent `undefined`. The GCS branch mints its own short-lived,
 * `devstorage`-scoped workload-identity access token from the real
 * GCE/Cloud Run metadata server (`GoogleMetadataGcsAccessTokenSource`) --
 * never a static/long-lived GCS credential.
 */
function createRecordingObjectStoreClient(
  env: NodeJS.ProcessEnv,
): ObjectStoreClient | undefined {
  const mode = env.VOICE_RECORDING_OBJECT_STORE_PROVIDER?.trim().toLowerCase();
  if (mode === "gcs") {
    const gcsConfig = resolveVoiceRecordingGcsStorageConfig(env);
    if (!gcsConfig) return undefined;
    return new GcsObjectStoreClient(gcsConfig, {
      accessTokenSource: new GoogleMetadataGcsAccessTokenSource(),
    });
  }
  const s3Config = resolveVoiceRecordingS3StorageConfig(env);
  if (!s3Config) return undefined;
  return new S3ObjectStoreClient(s3Config);
}

/**
 * Constructs a real `MediaRecordingAdapter` when this worker's own
 * recording object-store (GCS or S3, see `createRecordingObjectStoreClient`)
 * is configured, or `undefined` when it is not -- the same opt-in,
 * fail-closed-when-absent posture every other provider seam in this worker
 * already uses (see `../server/provider-composition.ts`). The
 * `RecordingClosureLedger` constructed here is always
 * `UnconfiguredRecordingClosureLedger` today, since no trusted call-close
 * event source exists yet (see its own doc) -- that is a separate, still-
 * genuinely-missing gate, not a reason to leave the object-store seam
 * itself unconsumed. `/recording/finalize` in
 * `../server/media-worker-server.ts` still correctly refuses every request
 * with a 503 either way: with this adapter configured, it now fails at its
 * `callAuthorityVerifier` check specifically (the real remaining blocker)
 * instead of its generic "adapter not configured" one.
 */
export function createVoiceRecordingAdapter(
  env: NodeJS.ProcessEnv = process.env,
): MediaRecordingAdapter | undefined {
  const client = createRecordingObjectStoreClient(env);
  if (!client) return undefined;

  const store = new ObjectStoreRecorderObjectStore(client);
  return new MediaRecordingAdapter(
    store,
    new UnconfiguredRecordingClosureLedger(),
  );
}

/** Shares the approved immutable GCS/S3 conventions with the existing
 * adapter. Missing upstream fork/closure authority is explicit; ASR/TTS
 * never supplies synthetic recording tracks or a fabricated call-close
 * event. `source` is the trusted PBX recording-fork/closure feed -- still
 * only ever supplied by a test today (UV-REC-002: the real ARI/Stasis
 * surface exposes no recording port or event yet, see
 * `../pbx/pbx-gateway.ts`'s own doc; wiring a genuine one in is tracked
 * separately, not fabricated here). */
export function createVoiceRecordingContinuation(
  env: NodeJS.ProcessEnv,
  source: RecordingContinuationSource | undefined,
  journal: RecordingContinuationJournal | undefined,
): RecordingContinuation | undefined {
  const client = createRecordingObjectStoreClient(env);
  if (!client || !source || !journal) return undefined;
  return new RecordingContinuation(
    new ObjectStoreRecorderObjectStore(client),
    journal,
    source,
  );
}
