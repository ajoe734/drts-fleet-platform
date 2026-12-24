import {
  voiceRecordingManifestRefSchema,
  voiceRecordingScopeSchema,
} from "@drts/contracts";
import type { VoiceQueryExecutor } from "./voice-booking.repository";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;

export interface VerifiedConfirmationCheckpointBinding {
  checkpointId: string;
  recordingId: string;
  recordingEvidenceRef: string;
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseJsonObject(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try {
      return asPlainObject(JSON.parse(value));
    } catch {
      return null;
    }
  }
  return asPlainObject(value);
}

export async function readVoiceRecordingContext(
  tx: VoiceQueryExecutor,
  voiceSessionId: string,
) {
  const sessionResult = await tx.query<{
    call_id: string;
    brand_id: string;
    bound_order_id: string | null;
    resource_type?: string | null;
    resource_ref?: string | null;
  }>(
    `SELECT s.call_id, scope.brand_id, i.bound_order_id, l.resource_type, l.resource_ref
     FROM voice.session s
     JOIN voice.resource_scope scope ON scope.scope_id = s.resource_scope_id
     LEFT JOIN voice.intent i ON i.voice_session_id = s.voice_session_id
       AND i.action = 'create_owned_order'
     LEFT JOIN voice.call_resource_link l ON l.voice_session_id = s.voice_session_id
     WHERE s.voice_session_id = $1
     ORDER BY i.created_at ASC NULLS LAST, l.created_at ASC NULLS LAST`,
    [voiceSessionId],
  );
  const first = sessionResult.rows[0];
  if (!first) return null;

  const seenResourceKeys = new Set<string>();
  const linkedResources: Array<{ resourceType: string; resourceRef: string }> =
    [];
  const seenOrders = new Set<string>();
  for (const row of sessionResult.rows) {
    if (row.bound_order_id) {
      seenOrders.add(row.bound_order_id);
    }
    if (row.resource_type && row.resource_ref) {
      const resourceKey = `${row.resource_type}:${row.resource_ref}`;
      if (!seenResourceKeys.has(resourceKey)) {
        seenResourceKeys.add(resourceKey);
        linkedResources.push({
          resourceType: row.resource_type,
          resourceRef: row.resource_ref,
        });
      }
      if (row.resource_type === "order") {
        seenOrders.add(row.resource_ref);
      }
    }
  }
  const linkedOrderIds = [...seenOrders];
  return {
    callId: first.call_id,
    brandId: first.brand_id,
    linkedOrderId: linkedOrderIds[0] ?? null,
    linkedOrderIds,
    linkedResources,
  };
}

export async function readFinalizedCallRecording(
  tx: VoiceQueryExecutor,
  callId: string,
) {
  const result = await tx.query<{ record: Record<string, unknown> }>(
    "SELECT record FROM crm.phase1_call_sessions WHERE call_id = $1",
    [callId],
  );
  const record = result.rows[0]?.record;
  return record?.recordingState === "bound" &&
    typeof record.recordingId === "string" &&
    typeof record.recordingEvidenceRef === "string"
    ? {
        recordingId: record.recordingId,
        recordingEvidenceRef: record.recordingEvidenceRef,
      }
    : null;
}

/**
 * Reads a verified confirmation recording checkpoint that matches the exact call
 * and confirmation record (SD §8.2 / §8.3). Fails closed on any missing,
 * unverified, incomplete, hash-mismatched, or scope-mismatched field.
 *
 * Returns `recordingEvidenceRef: checkpointId` to match `prepareVoiceOrder`
 * in `voice-order-preparation.ts`.
 */
export async function readVerifiedConfirmationCheckpoint(
  tx: VoiceQueryExecutor,
  params: {
    callId: string;
    confirmationId: string;
    voiceSessionId?: string | null;
    brandId?: string | null;
  },
): Promise<VerifiedConfirmationCheckpointBinding | null> {
  const callId = params.callId.trim();
  const confirmationId = params.confirmationId.trim();
  const voiceSessionId = params.voiceSessionId?.trim() || null;
  const brandId = params.brandId?.trim() || null;

  if (!callId || !UUID_PATTERN.test(confirmationId)) {
    return null;
  }
  if (voiceSessionId !== null && !UUID_PATTERN.test(voiceSessionId)) {
    return null;
  }

  const result = await tx.query<{
    checkpoint_id: string;
    checkpoint_call_id: string;
    recording_id: string | null;
    manifest_version: number | string;
    manifest: unknown;
    manifest_hash: string;
    coverage: unknown;
    policy_version: string;
    verified_at: Date | string | null;
    confirmation_id: string;
    voice_session_id: string;
    session_call_id: string;
    confirmation_state: string;
    recording_checkpoint_id: string | null;
    snapshot_hash: string;
    readback_playback_id: string;
    media_epoch: number | string;
  }>(
    `SELECT rc.checkpoint_id,
            rc.call_id AS checkpoint_call_id,
            rc.recording_id,
            rc.manifest_version,
            rc.manifest,
            rc.manifest_hash,
            rc.coverage,
            rc.policy_version,
            rc.verified_at,
            c.confirmation_id,
            c.voice_session_id,
            s.call_id AS session_call_id,
            c.state AS confirmation_state,
            c.recording_checkpoint_id,
            c.snapshot_hash,
            c.readback_playback_id,
            c.media_epoch
     FROM voice.confirmation c
     JOIN voice.session s ON s.voice_session_id = c.voice_session_id
     JOIN voice.recording_checkpoint rc ON (
       (c.recording_checkpoint_id IS NOT NULL AND rc.checkpoint_id = c.recording_checkpoint_id)
       OR (
         c.recording_checkpoint_id IS NULL
         AND rc.call_id = s.call_id
         AND rc.coverage ->> 'snapshotHash' = c.snapshot_hash
         AND rc.coverage ->> 'readbackPlaybackId' = c.readback_playback_id::text
       )
     )
     WHERE c.voice_session_id = COALESCE($1::uuid, c.voice_session_id)
       AND c.confirmation_id = $2::uuid
       AND s.call_id = $3
       AND c.state IN ('accepted', 'consumed')
       AND rc.call_id = $3
       AND rc.verified_at IS NOT NULL
     ORDER BY rc.manifest_version DESC, rc.verified_at DESC
     LIMIT 1`,
    [voiceSessionId, confirmationId, callId],
  );

  const row = result.rows[0];
  if (!row) {
    return null;
  }

  const checkpointId =
    typeof row.checkpoint_id === "string" ? row.checkpoint_id.trim() : "";
  if (
    !checkpointId ||
    row.confirmation_id !== confirmationId ||
    row.session_call_id !== callId ||
    row.checkpoint_call_id !== callId ||
    (voiceSessionId !== null && row.voice_session_id !== voiceSessionId)
  ) {
    return null;
  }
  if (
    row.confirmation_state !== "accepted" &&
    row.confirmation_state !== "consumed"
  ) {
    return null;
  }
  if (
    row.recording_checkpoint_id !== null &&
    row.recording_checkpoint_id !== checkpointId
  ) {
    return null;
  }
  const verifiedAtMs =
    row.verified_at instanceof Date
      ? row.verified_at.getTime()
      : typeof row.verified_at === "string"
        ? Date.parse(row.verified_at)
        : Number.NaN;
  if (!Number.isFinite(verifiedAtMs)) {
    return null;
  }

  const recordingId =
    typeof row.recording_id === "string" ? row.recording_id.trim() : "";
  const policyVersion =
    typeof row.policy_version === "string" ? row.policy_version.trim() : "";
  const manifestVersion = Number(row.manifest_version);
  const manifestHash =
    typeof row.manifest_hash === "string" ? row.manifest_hash : "";
  if (
    !recordingId ||
    !policyVersion ||
    !Number.isSafeInteger(manifestVersion) ||
    manifestVersion < 1 ||
    !SHA256_HEX_PATTERN.test(manifestHash)
  ) {
    return null;
  }

  const parsedManifest = voiceRecordingManifestRefSchema.safeParse(
    parseJsonObject(row.manifest),
  );
  if (
    !parsedManifest.success ||
    parsedManifest.data.checksum !== manifestHash
  ) {
    return null;
  }

  const coverage = parseJsonObject(row.coverage);
  if (!coverage) {
    return null;
  }
  const parsedScope = voiceRecordingScopeSchema.safeParse(coverage.scope);
  if (
    !parsedScope.success ||
    parsedScope.data.callId !== callId ||
    parsedScope.data.recordingId !== recordingId ||
    (brandId !== null && parsedScope.data.brandId !== brandId)
  ) {
    return null;
  }

  const expectedMediaEpoch = Number(row.media_epoch);
  if (
    typeof row.snapshot_hash !== "string" ||
    !row.snapshot_hash.trim() ||
    typeof row.readback_playback_id !== "string" ||
    !row.readback_playback_id.trim() ||
    !Number.isSafeInteger(expectedMediaEpoch) ||
    coverage.snapshotHash !== row.snapshot_hash ||
    coverage.readbackPlaybackId !== row.readback_playback_id ||
    coverage.mediaEpoch !== expectedMediaEpoch
  ) {
    return null;
  }

  const startMs = coverage.startMs;
  const endMs = coverage.endMs;
  if (
    typeof startMs !== "number" ||
    !Number.isSafeInteger(startMs) ||
    startMs < 0 ||
    typeof endMs !== "number" ||
    !Number.isSafeInteger(endMs) ||
    endMs <= startMs
  ) {
    return null;
  }

  const receipt = asPlainObject(coverage.confirmationReceipt);
  if (!receipt || Object.keys(receipt).length === 0) {
    return null;
  }
  if ("scope" in receipt && receipt.scope !== undefined) {
    const receiptScope = voiceRecordingScopeSchema.safeParse(receipt.scope);
    if (
      !receiptScope.success ||
      receiptScope.data.brandId !== parsedScope.data.brandId ||
      receiptScope.data.callId !== parsedScope.data.callId ||
      receiptScope.data.recordingId !== parsedScope.data.recordingId ||
      receiptScope.data.legId !== parsedScope.data.legId
    ) {
      return null;
    }
  }
  if (
    ("snapshotHash" in receipt &&
      receipt.snapshotHash !== undefined &&
      receipt.snapshotHash !== row.snapshot_hash) ||
    ("readbackPlaybackId" in receipt &&
      receipt.readbackPlaybackId !== undefined &&
      receipt.readbackPlaybackId !== row.readback_playback_id) ||
    ("mediaEpoch" in receipt &&
      receipt.mediaEpoch !== undefined &&
      receipt.mediaEpoch !== expectedMediaEpoch)
  ) {
    return null;
  }

  return {
    checkpointId,
    recordingId,
    recordingEvidenceRef: checkpointId,
  };
}
