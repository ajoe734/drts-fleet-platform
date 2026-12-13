import { Injectable, Logger, Optional } from "@nestjs/common";
import type { PoolClient, QueryResult, QueryResultRow } from "pg";

import { DatabaseService } from "../../common/db";
import type {
  VoiceCommandReceiptRecord,
  VoiceConfirmationRecord,
  VoiceSessionEventRecord,
  VoiceSessionRecord,
} from "./voice-booking.repository";
import { voiceCommandPayloadHash } from "./voice-booking-command.service";

/**
 * Writer-side counterpart to `VoiceBookingRepository` (which is deliberately
 * reader-only, see its module docstring). This repository owns every mutable
 * write to the session state machine and ordered-event ledger described in
 * SD §5/§9.1: control-event ingestion with dedup, the CAS advance of
 * `voice.session`'s control watermarks, dialog-state/lease transitions, and
 * confirmation invalidation. All writes are optimistic-concurrency (CAS) on
 * `session_version`/`lease_epoch` -- there is no blind UPDATE here.
 */

export type VoiceQueryExecutor = {
  query<T extends QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<T>>;
};

export type InsertControlEventInput = {
  voiceSessionId: string;
  legId?: string | null;
  source: string;
  providerAccountId?: string | null;
  sourceEventId?: string | null;
  occurredAt: string;
  sequence: number;
  mediaEpoch: number;
  inputEpoch: number;
  leaseEpoch: number;
  eventType: string;
  payload?: unknown;
  payloadRef?: string | null;
};

export type SessionControlPatch = {
  dialogState?: string;
  mediaState?: string;
  controlOwner?: string;
  leaseEpoch?: number;
  commitStatus?: string;
  recordingState?: string;
  confirmationState?: string;
  outcome?: string | null;
  inputEpoch?: number;
  pendingInput?: boolean;
  lastResolvedInputEpoch?: number;
  lastAppliedControlSequence?: number;
  conversationMode?: string;
  activeConfirmationId?: string | null;
  replyLanguagePreference?: string | null;
  invalidateConfirmationsForHandoffWait?: true;
};

type VoiceSessionRow = QueryResultRow & {
  voice_session_id: string;
  call_id: string;
  provider_account_id: string;
  provider_call_id: string;
  resource_scope_id: string;
  line_binding_id: string;
  route_profile_id: string;
  route_profile_version: number;
  dialog_state: string;
  media_state: string;
  control_owner: string;
  lease_epoch: number;
  session_version: number;
  commit_status: string;
  recording_state: string;
  confirmation_state: string;
  outcome: string | null;
  input_epoch: number;
  pending_input: boolean;
  last_resolved_input_epoch: number;
  last_applied_control_sequence: number;
  dialogue_snapshot_fence_version: number;
  dialogue_snapshot_history_unavailable_floor: number;
  conversation_mode?: string;
  active_confirmation_id?: string | null;
  reply_language_preference?: string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

function mapSessionRow(row: VoiceSessionRow): VoiceSessionRecord {
  return {
    voiceSessionId: row.voice_session_id,
    callId: row.call_id,
    providerAccountId: row.provider_account_id,
    providerCallId: row.provider_call_id,
    resourceScopeId: row.resource_scope_id,
    lineBindingId: row.line_binding_id,
    routeProfileId: row.route_profile_id,
    routeProfileVersion: row.route_profile_version,
    dialogState: row.dialog_state,
    mediaState: row.media_state,
    controlOwner:
      row.control_owner === "handoff" && row.dialog_state === "handoff_pending"
        ? "coordinator"
        : row.control_owner,
    leaseEpoch: row.lease_epoch,
    sessionVersion: row.session_version,
    commitStatus: row.commit_status,
    recordingState: row.recording_state,
    confirmationState: row.confirmation_state,
    outcome: row.outcome,
    inputEpoch: row.input_epoch,
    pendingInput: row.pending_input,
    lastResolvedInputEpoch: row.last_resolved_input_epoch,
    lastAppliedControlSequence: row.last_applied_control_sequence,
    dialogueSnapshotFenceVersion: row.dialogue_snapshot_fence_version,
    dialogueSnapshotHistoryUnavailableFloor:
      row.dialogue_snapshot_history_unavailable_floor,
    ...(row.conversation_mode !== undefined
      ? { conversationMode: row.conversation_mode }
      : {}),
    ...(row.active_confirmation_id !== undefined
      ? { activeConfirmationId: row.active_confirmation_id }
      : {}),
    ...(row.reply_language_preference !== undefined
      ? { replyLanguagePreference: row.reply_language_preference }
      : {}),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

type VoiceSessionEventRow = QueryResultRow & {
  event_id: string;
  voice_session_id: string;
  leg_id: string | null;
  source: string;
  provider_account_id: string | null;
  source_event_id: string | null;
  occurred_at: Date | string;
  received_at: Date | string;
  sequence: string | number;
  media_epoch: number;
  input_epoch: number;
  lease_epoch: number;
  event_type: string;
  payload: unknown;
  payload_ref: string | null;
};

function mapSessionEventRow(
  row: VoiceSessionEventRow,
): VoiceSessionEventRecord {
  return {
    eventId: row.event_id,
    voiceSessionId: row.voice_session_id,
    legId: row.leg_id,
    source: row.source,
    providerAccountId: row.provider_account_id,
    sourceEventId: row.source_event_id,
    occurredAt: new Date(row.occurred_at).toISOString(),
    receivedAt: new Date(row.received_at).toISOString(),
    sequence: Number(row.sequence),
    mediaEpoch: row.media_epoch,
    inputEpoch: row.input_epoch,
    leaseEpoch: row.lease_epoch,
    eventType: row.event_type,
    payload: row.payload,
    payloadRef: row.payload_ref,
  };
}

export type InsertDialogueSnapshotInput = {
  voiceSessionId: string;
  sessionVersion: number;
  resourceScopeId: string;
  routeProfileVersion: number;
  leaseEpoch: number;
  inputEpoch: number;
  mediaEpoch: number;
  turnId: string;
  contentKeyVersion: string;
  contentNonce: Buffer;
  contentCiphertext: Buffer;
  contentAuthTag: Buffer;
  retentionExpiresAt: string;
};

export type DialogueSnapshotRow = {
  snapshotId: string;
  voiceSessionId: string;
  sessionVersion: number;
  resourceScopeId: string;
  routeProfileVersion: number;
  leaseEpoch: number;
  inputEpoch: number;
  mediaEpoch: number;
  turnId: string;
  contentKeyVersion: string;
  contentNonce: Buffer;
  contentCiphertext: Buffer;
  contentAuthTag: Buffer;
  retentionExpiresAt: string;
  createdAt: string;
};

type VoiceDialogueSnapshotRow = QueryResultRow & {
  snapshot_id: string;
  voice_session_id: string;
  session_version: number;
  resource_scope_id: string;
  route_profile_version: number;
  lease_epoch: number;
  input_epoch: number;
  media_epoch: number;
  turn_id: string;
  content_key_version: string;
  content_nonce: Buffer;
  content_ciphertext: Buffer;
  content_auth_tag: Buffer;
  retention_expires_at: Date | string;
  created_at: Date | string;
};

function mapDialogueSnapshotRow(
  row: VoiceDialogueSnapshotRow,
): DialogueSnapshotRow {
  return {
    snapshotId: row.snapshot_id,
    voiceSessionId: row.voice_session_id,
    sessionVersion: row.session_version,
    resourceScopeId: row.resource_scope_id,
    routeProfileVersion: row.route_profile_version,
    leaseEpoch: row.lease_epoch,
    inputEpoch: row.input_epoch,
    mediaEpoch: row.media_epoch,
    turnId: row.turn_id,
    contentKeyVersion: row.content_key_version,
    contentNonce: row.content_nonce,
    contentCiphertext: row.content_ciphertext,
    contentAuthTag: row.content_auth_tag,
    retentionExpiresAt: new Date(row.retention_expires_at).toISOString(),
    createdAt: new Date(row.created_at).toISOString(),
  };
}

/**
 * AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-resolve governed purge loses
 * accepted-history distinction (Codex reopen, canonical
 * 2026-10-04T01:25:05Z): bounded, non-content proof that a given
 * (voice_session_id, session_version, input_epoch, media_epoch, turn_id)
 * write WAS accepted before its content/row was later governed-purged --
 * see `V0106__voice_dialogue_snapshot.sql`'s own doc on this table. Never
 * the dialogue content itself.
 */
export type DialogueSnapshotPurgeReceiptRow = {
  voiceSessionId: string;
  sessionVersion: number;
  inputEpoch: number;
  mediaEpoch: number;
  turnId: string;
  retentionExpiresAt: string;
  purgedAt: string;
};

/**
 * AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-retention held-page
 * starvation (Codex reopen, canonical 2026-10-04T03:06:22Z): keyset
 * cursor for `findExpiredDialogueSnapshotPurgeReceipts`'s stable
 * `(purged_at, voice_session_id, session_version)` ordering. A plain
 * offset/limit page re-reads the SAME oldest rows every call when the
 * legally-held rows at the front of the ordering are never deleted -- this
 * cursor instead advances past the LAST row the caller examined
 * regardless of whether that row was held, purged, or skipped, so a later
 * unheld receipt behind a held run is reachable on the very next page
 * within the same sweep.
 *
 * Correction (Codex reopen, canonical 2026-10-04T03:36:06Z, "keyset
 * timestamp truncation can repeat the original held rows on EVERY page"):
 * `purgedAt` here MUST be `purgedAtCursor` below's lossless, full-precision
 * text -- never a value round-tripped through a JS `Date` (millisecond
 * resolution only). `purged_at` is a `timestamptz` and can legitimately
 * carry microsecond precision (its column default is `now()`); truncating
 * it to milliseconds before sending it back as the next page's lower bound
 * makes that bound strictly LESS than every already-returned row sharing
 * that millisecond, so the next page's `>` comparison matches them again --
 * repeating the exact same page forever instead of advancing.
 */
export type DialogueSnapshotPurgeReceiptCursor = {
  purgedAtCursor: string;
  voiceSessionId: string;
  sessionVersion: number;
};

/**
 * Row shape specific to `findExpiredDialogueSnapshotPurgeReceipts`'s
 * paginated scan, which (unlike the other two single-row lookups sharing
 * `mapDialogueSnapshotPurgeReceiptRow`) also needs `purgedAtCursor` -- see
 * `DialogueSnapshotPurgeReceiptCursor`'s own doc.
 */
export type DialogueSnapshotPurgeReceiptScanRow =
  DialogueSnapshotPurgeReceiptRow & {
    purgedAtCursor: string;
  };

type VoiceDialogueSnapshotPurgeReceiptRow = QueryResultRow & {
  voice_session_id: string;
  session_version: number;
  input_epoch: number;
  media_epoch: number;
  turn_id: string;
  retention_expires_at: Date | string;
  purged_at: Date | string;
};

type VoiceDialogueSnapshotPurgeReceiptScanRow =
  VoiceDialogueSnapshotPurgeReceiptRow & {
    /**
     * `purged_at::text` cast IN SQL, never parsed into a JS `Date` -- the
     * only lossless carrier of `purged_at`'s full stored precision. See
     * `DialogueSnapshotPurgeReceiptCursor`'s own doc.
     */
    purged_at_raw: string;
  };

/**
 * AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-retention purged revision
 * reuse (Codex reopen, canonical 2026-10-04T02:13:45Z): thrown by
 * `insertDialogueSnapshot` instead of ever inserting a row at a
 * `(voice_session_id, session_version)` key `voice.dialogue_snapshot_purge_receipt`
 * already has a receipt for -- that key is an immutable accepted-then-
 * governed-purged revision (see `deleteDialogueSnapshot`'s own doc), and
 * must never be reused to store NEW content or have its retention window
 * silently renewed by a resubmit/replacement write. Carries the existing
 * receipt so the caller can report the correct historical identity rather
 * than a bare conflict.
 */
export class DialogueSnapshotPurgeReceiptConflictError extends Error {
  constructor(readonly receipt: DialogueSnapshotPurgeReceiptRow) {
    super(
      `voice.dialogue_snapshot insert refused: (voiceSessionId=${receipt.voiceSessionId}, sessionVersion=${receipt.sessionVersion}) is an already governed-purged, immutably accepted revision recorded in voice.dialogue_snapshot_purge_receipt; it can never be reused for a new or replacement write.`,
    );
    this.name = "DialogueSnapshotPurgeReceiptConflictError";
  }
}

function mapDialogueSnapshotPurgeReceiptRow(
  row: VoiceDialogueSnapshotPurgeReceiptRow,
): DialogueSnapshotPurgeReceiptRow {
  return {
    voiceSessionId: row.voice_session_id,
    sessionVersion: row.session_version,
    inputEpoch: row.input_epoch,
    mediaEpoch: row.media_epoch,
    turnId: row.turn_id,
    retentionExpiresAt: new Date(row.retention_expires_at).toISOString(),
    purgedAt: new Date(row.purged_at).toISOString(),
  };
}

function mapDialogueSnapshotPurgeReceiptScanRow(
  row: VoiceDialogueSnapshotPurgeReceiptScanRow,
): DialogueSnapshotPurgeReceiptScanRow {
  return {
    ...mapDialogueSnapshotPurgeReceiptRow(row),
    purgedAtCursor: row.purged_at_raw,
  };
}

type VoiceConfirmationRow = QueryResultRow & {
  confirmation_id: string;
  voice_session_id: string;
  intent_id: string;
  draft_version: number;
  action: string;
  confirmation_method: "speech" | "dtmf";
  snapshot_hash: string;
  readback_playback_id: string;
  readback_completed_event_id: string | null;
  input_epoch: number;
  media_epoch: number;
  control_sequence: number;
  lease_epoch: number;
  recording_checkpoint_id: string | null;
  evidence: unknown;
  state: string;
  consumed_command_id: string | null;
  confirmed_at: Date | string | null;
  expires_at: Date | string;
};

function mapConfirmationRow(
  row: VoiceConfirmationRow,
): VoiceConfirmationRecord {
  return {
    confirmationId: row.confirmation_id,
    voiceSessionId: row.voice_session_id,
    intentId: row.intent_id,
    draftVersion: row.draft_version,
    action: row.action,
    confirmationMethod: row.confirmation_method,
    snapshotHash: row.snapshot_hash,
    readbackPlaybackId: row.readback_playback_id,
    readbackCompletedEventId: row.readback_completed_event_id,
    inputEpoch: row.input_epoch,
    mediaEpoch: row.media_epoch,
    controlSequence: row.control_sequence,
    leaseEpoch: row.lease_epoch,
    recordingCheckpointId: row.recording_checkpoint_id,
    evidence: row.evidence,
    state: row.state,
    consumedCommandId: row.consumed_command_id,
    confirmedAt: row.confirmed_at
      ? new Date(row.confirmed_at).toISOString()
      : null,
    expiresAt: new Date(row.expires_at).toISOString(),
  };
}

/**
 * AUDIT-VOICE-APPLICATION-REGRESSION-20261018 Package C:
 * `voice.contact_role_revision` (V0122__voice_contact_role_revision.sql).
 * `phoneKeyVersion`/`phoneNonce`/`phoneCiphertext`/`phoneAuthTag` are the
 * SAME AES-256-GCM envelope shape `voice-dialogue-snapshot-crypto.ts`
 * already produces for `voice.dialogue_snapshot` -- this repository stores
 * and returns the envelope opaquely; `VoiceContactService` is the only
 * caller that ever encrypts/decrypts it.
 */
export type ContactRoleSource =
  | "default_pointer"
  | "selected_pointer"
  | "explicit";

export type InsertContactRoleRevisionInput = {
  voiceSessionId: string;
  role:
    | "caller"
    | "booker"
    | "passenger"
    | "driverContact"
    | "callbackRecipient";
  revisionNumber: number;
  name: string;
  phoneKeyVersion: string;
  phoneNonce: Buffer;
  phoneCiphertext: Buffer;
  phoneAuthTag: Buffer;
  consentRef: string | null;
  reason: string;
  roleSource: ContactRoleSource;
  replacedRevision: number | null;
  retentionExpiresAt: string;
};

export type ContactRoleRevisionRow = {
  revisionId: string;
  voiceSessionId: string;
  role:
    | "caller"
    | "booker"
    | "passenger"
    | "driverContact"
    | "callbackRecipient";
  revisionNumber: number;
  name: string;
  phoneKeyVersion: string;
  phoneNonce: Buffer;
  phoneCiphertext: Buffer;
  phoneAuthTag: Buffer;
  consentRef: string | null;
  reason: string;
  roleSource: ContactRoleSource;
  replacedRevision: number | null;
  retentionExpiresAt: string;
  createdAt: string;
};

type VoiceContactRoleRevisionRow = QueryResultRow & {
  revision_id: string;
  voice_session_id: string;
  role: string;
  revision_number: number;
  name: string;
  phone_key_version: string;
  phone_nonce: Buffer;
  phone_ciphertext: Buffer;
  phone_auth_tag: Buffer;
  consent_ref: string | null;
  reason: string;
  role_source: string;
  replaced_revision: number | null;
  created_at: Date | string;
  retention_expires_at: Date | string;
};

function mapContactRoleRevisionRow(
  row: VoiceContactRoleRevisionRow,
): ContactRoleRevisionRow {
  return {
    revisionId: row.revision_id,
    voiceSessionId: row.voice_session_id,
    role: row.role as ContactRoleRevisionRow["role"],
    revisionNumber: row.revision_number,
    name: row.name,
    phoneKeyVersion: row.phone_key_version,
    phoneNonce: row.phone_nonce,
    phoneCiphertext: row.phone_ciphertext,
    phoneAuthTag: row.phone_auth_tag,
    consentRef: row.consent_ref,
    reason: row.reason,
    roleSource: row.role_source as ContactRoleSource,
    replacedRevision: row.replaced_revision,
    createdAt: new Date(row.created_at).toISOString(),
    retentionExpiresAt: new Date(row.retention_expires_at).toISOString(),
  };
}

type VoiceCommandReceiptRow = QueryResultRow & {
  command_id: string;
  intent_id: string;
  brand_id: string;
  call_id: string;
  action: string;
  payload_hash: string;
  status: "pending" | "succeeded" | "rejected";
  order_id: string | null;
  result_version: number;
  error_code: string | null;
  error_reason: string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

function mapCommandReceiptRow(
  row: VoiceCommandReceiptRow,
): VoiceCommandReceiptRecord {
  return {
    commandId: row.command_id,
    intentId: row.intent_id,
    brandId: row.brand_id,
    callId: row.call_id,
    action: row.action,
    payloadHash: row.payload_hash,
    status: row.status,
    orderId: row.order_id,
    resultVersion: row.result_version,
    errorCode: row.error_code,
    errorReason: row.error_reason,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

@Injectable()
export class VoiceSessionRepository {
  private readonly logger = new Logger(VoiceSessionRepository.name);

  constructor(@Optional() private readonly databaseService?: DatabaseService) {}

  isEnabled() {
    return this.databaseService?.isEnabled() ?? false;
  }

  async withTransaction<T>(work: (executor: PoolClient) => Promise<T>) {
    if (!this.isEnabled()) {
      throw new Error("DATABASE_URL is not configured");
    }

    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        this.logger.warn(
          `Voice-session transaction rollback failed: ${
            rollbackError instanceof Error
              ? rollbackError.message
              : String(rollbackError)
          }`,
        );
      }
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * `forUpdate` (AUDIT-VOICE-APPLICATION-WIRING-20261003 R4, reviewer WIP
   * feedback 2026-10-03T14:20Z): locks the row for the duration of the
   * caller's transaction, so a concurrent `casUpdateSessionControl` cannot
   * advance scope/route/lease/epoch state in between this read and a
   * later write in the SAME transaction (`VoiceSessionService.
   * persistDialogueSnapshot`'s own fence-check-then-insert). Only
   * meaningful when `executor` is itself a transaction-scoped client
   * (`withTransaction`'s own callback argument) -- `FOR UPDATE` outside an
   * explicit transaction releases its lock immediately after the
   * statement, same as any other single-statement implicit transaction.
   */
  async findSessionById(
    voiceSessionId: string,
    executor?: VoiceQueryExecutor,
    forUpdate = false,
  ): Promise<VoiceSessionRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceSessionRow>(
      `SELECT * FROM voice.session WHERE voice_session_id = $1 LIMIT 1${
        forUpdate ? " FOR UPDATE" : ""
      }`,
      [voiceSessionId],
    );
    const row = result.rows[0];
    return row ? mapSessionRow(row) : null;
  }

  /**
   * SD §9.1/§5.4 dedup: `(source, providerAccountId, sourceEventId)` covers a
   * provider resending the exact same event; `(voiceSessionId, sequence)`
   * (the DB's `uq_voice_session_event_sequence` index) covers a retry that
   * omitted `sourceEventId`, lost process state across a restart, or
   * otherwise arrives with a DIFFERENT `sourceEventId` for the same logical
   * sequence slot than whatever attempt actually landed the row (R4-control,
   * Codex reopen round 19, canonical 2026-10-03T17:41:28Z: an earlier version
   * of this comment claimed a worker that never saw its own `/events` ack
   * "has no way to know it already succeeded" and therefore "must" retry
   * with a new identity -- that is not true. `call-turn-coordinator.ts`'s
   * `TurnSession.pendingSpeechStarts`/`pendingMediaEpochTransitionId` are
   * self-generated by the worker, not received from anywhere, so the worker
   * always CAN retain and reuse one across retries of the same
   * still-unapplied slot, and now does; this
   * fallback lookup exists for the cases retention does not cover -- a
   * process restart, a caller that never retains it, or the `sourceEventId`
   * omitted entirely -- not because retry-with-a-fresh-id is unavoidable).
   * `ON CONFLICT DO NOTHING` fires on EITHER unique index without telling us
   * which one, so the fallback lookup must be able to find the row under
   * either constraint: first by the caller's own
   * (source, providerAccountId, sourceEventId) identity (the literal-retry
   * case), and if that finds nothing, by (voiceSessionId, sequence) (the
   * lost-response case, where the existing row's sourceEventId differs from
   * the one just submitted). Skipping the second lookup is exactly the bug
   * that previously threw "insert conflicted but no existing row could be
   * located" and permanently wedged the attachment -- the caller's retry
   * could never be told the sequence was already durably applied.
   *
   * `provider_account_id` is nullable (this worker never supplies it, see
   * `voice-booking.controller.ts`'s `/events` handler) and ordinary SQL
   * equality (`provider_account_id = $2`) is never true when $2 is NULL, so
   * both lookups use `IS NOT DISTINCT FROM` to stay NULL-safe.
   */
  async insertControlEvent(
    input: InsertControlEventInput,
    executor?: VoiceQueryExecutor,
  ): Promise<{ event: VoiceSessionEventRecord; deduped: boolean }> {
    const exec = executor ?? this.requireDatabase();
    const insertResult = await exec.query<VoiceSessionEventRow>(
      `
        INSERT INTO voice.session_event (
          voice_session_id, leg_id, source, provider_account_id,
          source_event_id, occurred_at, sequence, media_epoch, input_epoch,
          lease_epoch, event_type, payload, payload_ref
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
        ON CONFLICT DO NOTHING
        RETURNING *
      `,
      [
        input.voiceSessionId,
        input.legId ?? null,
        input.source,
        input.providerAccountId ?? null,
        input.sourceEventId ?? null,
        input.occurredAt,
        input.sequence,
        input.mediaEpoch,
        input.inputEpoch,
        input.leaseEpoch,
        input.eventType,
        input.payload ?? null,
        input.payloadRef ?? null,
      ],
    );

    const insertedRow = insertResult.rows[0];
    if (insertedRow) {
      return { event: mapSessionEventRow(insertedRow), deduped: false };
    }

    let existingRow: VoiceSessionEventRow | undefined;
    if (input.sourceEventId) {
      const bySourceEvent = await exec.query<VoiceSessionEventRow>(
        `
          SELECT * FROM voice.session_event
          WHERE source = $1
            AND provider_account_id IS NOT DISTINCT FROM $2
            AND source_event_id = $3
          LIMIT 1
        `,
        [input.source, input.providerAccountId ?? null, input.sourceEventId],
      );
      existingRow = bySourceEvent.rows[0];
    }
    if (!existingRow) {
      const bySequence = await exec.query<VoiceSessionEventRow>(
        `
          SELECT * FROM voice.session_event
          WHERE voice_session_id = $1 AND sequence = $2
          LIMIT 1
        `,
        [input.voiceSessionId, input.sequence],
      );
      existingRow = bySequence.rows[0];
    }

    if (!existingRow) {
      throw new Error(
        "voice.session_event insert conflicted but no existing row could be located",
      );
    }
    return { event: mapSessionEventRow(existingRow), deduped: true };
  }

  async findControlEventsAfter(
    voiceSessionId: string,
    mediaEpoch: number,
    afterSequence: number,
    limit = 200,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceSessionEventRecord[]> {
    if (!this.isEnabled()) {
      return [];
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceSessionEventRow>(
      `
        SELECT * FROM voice.session_event
        WHERE voice_session_id = $1 AND media_epoch = $2 AND sequence > $3
        ORDER BY sequence ASC
        LIMIT $4
      `,
      [voiceSessionId, mediaEpoch, afterSequence, limit],
    );
    return result.rows.map(mapSessionEventRow);
  }

  /**
   * The media epoch of the most recently *applied* control event, i.e. the
   * epoch the session's `last_applied_control_sequence` watermark belongs
   * to. Returns `null` when no control event has ever been applied yet
   * (fresh session) -- callers must not conflate that with epoch `0`.
   */
  async findAppliedMediaEpoch(
    voiceSessionId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<number | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (executor ?? this.requireDatabase()).query<{
      epoch: number | null;
    }>(
      `
        SELECT se.media_epoch AS epoch
        FROM voice.session_event se
        JOIN voice.session s
          ON s.voice_session_id = se.voice_session_id
        WHERE se.voice_session_id = $1
          AND s.last_applied_control_sequence > 0
          AND se.sequence = s.last_applied_control_sequence
        LIMIT 1
      `,
      [voiceSessionId],
    );
    const epoch = result.rows[0]?.epoch;
    return epoch === undefined || epoch === null ? null : Number(epoch);
  }

  /**
   * CAS advance of the session's control-plane state. Every field is
   * optional and left untouched (via `COALESCE`) when omitted; the row is
   * only ever mutated when `session_version` still matches `expected` --
   * this is the single fencing point that keeps a stale worker/epoch from
   * overwriting a newer draft or control state (SD §5.3). Returns `null`
   * (never throws) on a CAS miss so callers can decide the right error.
   */
  async casUpdateSessionControl(
    voiceSessionId: string,
    expectedSessionVersion: number,
    patch: SessionControlPatch,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceSessionRecord | null> {
    if (patch.invalidateConfirmationsForHandoffWait && !executor) {
      return this.withTransaction((tx) =>
        this.casUpdateSessionControl(
          voiceSessionId,
          expectedSessionVersion,
          patch,
          tx,
        ),
      );
    }
    const exec = executor ?? this.requireDatabase();
    const result = await exec.query<VoiceSessionRow>(
      `
        UPDATE voice.session SET
          dialog_state = COALESCE($3, dialog_state),
          media_state = COALESCE($4, media_state),
          control_owner = COALESCE($5, control_owner),
          lease_epoch = COALESCE($6, lease_epoch),
          commit_status = COALESCE($7, commit_status),
          recording_state = COALESCE($8, recording_state),
          confirmation_state = COALESCE($9, confirmation_state),
          outcome = COALESCE($10, outcome),
          input_epoch = COALESCE($11, input_epoch),
          pending_input = COALESCE($12, pending_input),
          last_resolved_input_epoch = COALESCE($13, last_resolved_input_epoch),
          last_applied_control_sequence = COALESCE($14, last_applied_control_sequence),
          conversation_mode = COALESCE($15, conversation_mode),
          active_confirmation_id = CASE WHEN $16::boolean THEN $17::uuid ELSE active_confirmation_id END,
          reply_language_preference = COALESCE($18, reply_language_preference),
          session_version = session_version + 1
        WHERE voice_session_id = $1 AND session_version = $2
        RETURNING *
      `,
      [
        voiceSessionId,
        expectedSessionVersion,
        patch.dialogState ?? null,
        patch.mediaState ?? null,
        patch.controlOwner ?? null,
        patch.leaseEpoch ?? null,
        patch.commitStatus ?? null,
        patch.recordingState ?? null,
        patch.confirmationState ?? null,
        patch.outcome ?? null,
        patch.inputEpoch ?? null,
        patch.pendingInput ?? null,
        patch.lastResolvedInputEpoch ?? null,
        patch.lastAppliedControlSequence ?? null,
        patch.conversationMode ?? null,
        patch.activeConfirmationId !== undefined,
        patch.activeConfirmationId ?? null,
        patch.replyLanguagePreference ?? null,
      ],
    );
    const row = result.rows[0];
    if (row && patch.invalidateConfirmationsForHandoffWait) {
      // The successful UPDATE locks the session before reading or changing
      // tickets, matching command acceptance and execution. Use a separate
      // statement so it sees receipts committed while waiting for that lock.
      await this.invalidateConfirmationsForHandoffWait(voiceSessionId, exec);
    }
    return row ? mapSessionRow(row) : null;
  }

  private async invalidateConfirmationsForHandoffWait(
    voiceSessionId: string,
    tx: VoiceQueryExecutor,
  ): Promise<void> {
    const sealed = await tx.query<{
      confirmation_id: string;
      draft_version: number;
      snapshot_hash: string;
      payload_hash: string;
    }>(
      `
        SELECT c.confirmation_id, c.draft_version, c.snapshot_hash, r.payload_hash
        FROM voice.session s
        JOIN voice.resource_scope scope ON scope.scope_id = s.resource_scope_id
        JOIN voice.confirmation c ON c.voice_session_id = s.voice_session_id
        JOIN voice.intent i ON i.intent_id = c.intent_id
          AND i.voice_session_id = s.voice_session_id AND i.action = c.action
        JOIN voice.command_receipt r ON r.intent_id = i.intent_id
          AND r.call_id = s.call_id AND r.brand_id = scope.brand_id
          AND r.action = i.action AND r.status = 'pending' AND r.order_id IS NULL
        JOIN voice.booking_command_proof p ON p.command_id = r.command_id
          AND p.confirmation_id = c.confirmation_id
        WHERE s.voice_session_id = $1 AND c.action = 'create_owned_order'
          AND c.state = 'accepted' AND c.consumed_command_id IS NULL
          AND i.bound_order_id IS NULL
          AND p.proof->>'callId' = s.call_id
          AND p.proof#>>'{request,voiceSessionId}' = s.voice_session_id::text
          AND p.proof#>>'{request,intentId}' = i.intent_id::text
          AND p.proof#>>'{request,confirmationId}' = c.confirmation_id::text
          AND p.proof#>'{request,draftVersion}' = to_jsonb(c.draft_version)
          AND p.proof#>>'{request,snapshotHash}' = c.snapshot_hash
          AND p.proof#>>'{authority,brandId}' = r.brand_id
          AND p.proof#>>'{authority,resourceScopeId}' = s.resource_scope_id::text
          AND p.proof#>>'{authority,providerAccountId}' = s.provider_account_id
          AND p.proof#>>'{checkpoint,checkpointId}' = c.recording_checkpoint_id::text
          AND p.proof#>>'{checkpoint,callId}' = s.call_id
      `,
      [voiceSessionId],
    );
    const preserved = sealed.rows
      .filter(
        (row) =>
          row.payload_hash ===
          voiceCommandPayloadHash({
            confirmationId: row.confirmation_id,
            draftVersion: row.draft_version,
            snapshotHash: row.snapshot_hash,
          }),
      )
      .map((row) => row.confirmation_id);
    await tx.query(
      `
        UPDATE voice.confirmation
        SET state = 'invalidated'
        WHERE voice_session_id = $1
          AND state IN ('readback_playing', 'awaiting_answer', 'accepted')
          AND NOT (confirmation_id = ANY($2::uuid[]))
      `,
      [voiceSessionId, preserved],
    );
  }

  /**
   * SD §5.4: a substantive correction invalidates whatever confirmation is
   * currently in flight for the session. Scoped to the still-active states
   * only, so an already-consumed or already-invalidated ticket is untouched.
   */
  async invalidateActiveConfirmationForSession(
    voiceSessionId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceConfirmationRecord | null> {
    const exec = executor ?? this.requireDatabase();
    const result = await exec.query<VoiceConfirmationRow>(
      `
        UPDATE voice.confirmation
        SET state = 'invalidated'
        WHERE voice_session_id = $1
          AND state IN ('readback_playing', 'awaiting_answer', 'accepted')
        RETURNING *
      `,
      [voiceSessionId],
    );
    const row = result.rows[0];
    return row ? mapConfirmationRow(row) : null;
  }

  /**
   * AUDIT-VOICE-APPLICATION-REGRESSION-20261018 Package C: append-only
   * insert into `voice.contact_role_revision`. `revisionNumber` is the
   * session-wide counter `VoiceContactService` already allocates
   * (`++state.latestRevisionNumber`); `UNIQUE (voice_session_id,
   * revision_number)` makes a retried insert at an already-used number a
   * conflict, never a silent duplicate or overwrite -- the caller must
   * allocate a fresh number and retry, exactly like a CAS failure.
   */
  async findAssertedCallerPhone(
    voiceSessionId: string,
  ): Promise<string | null> {
    const result = await this.requireDatabase().query<{
      record: Record<string, unknown>;
    }>(
      `SELECT c.record FROM crm.phase1_call_sessions c
       JOIN voice.session s ON s.call_id = c.call_id WHERE s.voice_session_id = $1`,
      [voiceSessionId],
    );
    const phone = result.rows[0]?.record.callerPhone;
    return typeof phone === "string" && phone.trim() && phone !== "unknown"
      ? phone.trim()
      : null;
  }

  async insertContactRoleRevision(
    input: InsertContactRoleRevisionInput,
    executor?: VoiceQueryExecutor,
  ): Promise<ContactRoleRevisionRow> {
    const exec = executor ?? this.requireDatabase();
    const result = await exec.query<VoiceContactRoleRevisionRow>(
      `
        INSERT INTO voice.contact_role_revision (
          voice_session_id, role, revision_number, name,
          phone_key_version, phone_nonce, phone_ciphertext, phone_auth_tag,
          consent_ref, reason, role_source, replaced_revision, retention_expires_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
        RETURNING *
      `,
      [
        input.voiceSessionId,
        input.role,
        input.revisionNumber,
        input.name,
        input.phoneKeyVersion,
        input.phoneNonce,
        input.phoneCiphertext,
        input.phoneAuthTag,
        input.consentRef,
        input.reason,
        input.roleSource,
        input.replacedRevision,
        input.retentionExpiresAt,
      ],
    );
    return mapContactRoleRevisionRow(result.rows[0]!);
  }

  /**
   * Cold reconstruction read: every revision ever written for this
   * session, oldest first -- the same order `VoiceContactService`'s
   * in-memory `revisions` array is built in, so a process restart can
   * replay this list to rebuild identical derived state (active
   * per-role contact, `latestRevisionNumber`) without re-deriving it from
   * anything but this append-only history.
   */
  async listContactRoleRevisions(
    voiceSessionId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<ContactRoleRevisionRow[]> {
    if (!this.isEnabled()) {
      return [];
    }
    const exec = executor ?? this.requireDatabase();
    const result = await exec.query<VoiceContactRoleRevisionRow>(
      `
        SELECT * FROM voice.contact_role_revision
        WHERE voice_session_id = $1 AND retention_expires_at > now()
        ORDER BY revision_number ASC
      `,
      [voiceSessionId],
    );
    return result.rows.map(mapContactRoleRevisionRow);
  }

  /** Governed contact expiry uses the original evidence family and V0093
   * archival transaction. Held sessions are excluded before LIMIT, so a held
   * prefix cannot starve later eligible sessions. Tasks/receipts stay intact. */
  async purgeExpiredContactRoleRevisions(input: {
    dryRun: boolean;
    operatorId: string;
    policyVersion: string;
    retentionDays: number;
  }) {
    return this.withTransaction(async (tx) => {
      const candidates = await tx.query<{ voice_session_id: string }>(
        `SELECT s.voice_session_id FROM voice.session s
         WHERE s.dialog_state = 'closed'
           AND EXISTS (SELECT 1 FROM voice.contact_role_revision r WHERE r.voice_session_id=s.voice_session_id)
           AND NOT EXISTS (SELECT 1 FROM voice.contact_role_revision r WHERE r.voice_session_id=s.voice_session_id AND r.retention_expires_at > now())
           AND NOT EXISTS (SELECT 1 FROM voice.legal_hold l WHERE l.evidence_family='voice_booking_evidence' AND l.subject_ref=s.voice_session_id::text AND l.status='active')
         ORDER BY s.created_at,s.voice_session_id LIMIT 200 FOR UPDATE OF s`,
      );
      let deletedRevisions = 0,
        deletedBindings = 0;
      if (!input.dryRun) {
        await tx.query(`SET LOCAL voice.allow_retention_archival = 'on'`);
        for (const { voice_session_id: id } of candidates.rows) {
          const bindings = await tx.query(
            `DELETE FROM voice.callback_task_contact_binding WHERE voice_session_id=$1`,
            [id],
          );
          const revisions = await tx.query(
            `DELETE FROM voice.contact_role_revision WHERE voice_session_id=$1 AND retention_expires_at <= now()`,
            [id],
          );
          deletedBindings += bindings.rowCount ?? 0;
          deletedRevisions += revisions.rowCount ?? 0;
        }
      }
      await tx.query(
        `INSERT INTO voice.retention_execution_log (evidence_family,mode,retention_days,candidates_count,purged_count,skipped_held_count,operator_id,details)
         VALUES ('voice_booking_evidence',$1,$2,$3,$4,0,$5,$6::jsonb)`,
        [
          input.dryRun ? "dry-run" : "apply",
          input.retentionDays,
          candidates.rows.length,
          input.dryRun ? 0 : candidates.rows.length,
          input.operatorId,
          JSON.stringify({
            kind: "contact_role_revision",
            policyVersion: input.policyVersion,
            deletedRevisions,
            deletedBindings,
          }),
        ],
      );
      return {
        examinedSessions: candidates.rows.length,
        deletedRevisions,
        deletedBindings,
      };
    });
  }

  /**
   * AUDIT-VOICE-APPLICATION-REGRESSION-20261018 review round 2 (F5): pins a
   * single `voice.callback_task` to the `callbackRecipient` revision that
   * was effective when the binding was written. Called once at task
   * creation (`VoiceCallbackService.createCallbackDurable`) -- see
   * `voice.callback_task_contact_binding`'s migration doc for why this is a
   * new append-only row, never an UPDATE.
   */
  async insertCallbackTaskContactBinding(
    taskId: string,
    voiceSessionId: string,
    revisionNumber: number,
    bindReason: string,
    executor?: VoiceQueryExecutor,
    replacesTaskId?: string,
  ): Promise<void> {
    const exec = executor ?? this.requireDatabase();
    await exec.query(
      `
        INSERT INTO voice.callback_task_contact_binding (
          task_id, voice_session_id, role, revision_number, bind_reason, replaces_task_id
        ) VALUES ($1,$2,'callbackRecipient',$3,$4,$5)
      `,
      [
        taskId,
        voiceSessionId,
        revisionNumber,
        bindReason,
        replacesTaskId ?? null,
      ],
    );
  }

  /**
   * Reads back the CURRENT (latest) binding for a task -- the full row
   * history (every binding this task has ever had) is available by
   * querying `voice.callback_task_contact_binding` directly for audit UI,
   * this is only the pointer `VoiceCallbackService.loadDbTask` consumes.
   */
  async getLatestCallbackTaskContactBinding(
    taskId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<{
    revisionNumber: number;
    boundAt: string;
    bindReason: string;
  } | null> {
    const exec = executor ?? this.requireDatabase();
    const result = await exec.query<{
      revision_number: number;
      bound_at: Date | string;
      bind_reason: string;
    }>(
      `
        SELECT revision_number, bound_at, bind_reason
        FROM voice.callback_task_contact_binding
        WHERE task_id = $1
        ORDER BY bound_at DESC
        LIMIT 1
      `,
      [taskId],
    );
    const row = result.rows[0];
    return row
      ? {
          revisionNumber: row.revision_number,
          boundAt: new Date(row.bound_at).toISOString(),
          bindReason: row.bind_reason,
        }
      : null;
  }

  /**
   * Full binding history for a task, oldest first -- the "replacement
   * history" the review required, surfaced to the callback workbench (F8).
   */
  async listCallbackTaskContactBindings(
    taskId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<
    Array<{ revisionNumber: number; boundAt: string; bindReason: string }>
  > {
    const exec = executor ?? this.requireDatabase();
    const result = await exec.query<{
      revision_number: number;
      bound_at: Date | string;
      bind_reason: string;
    }>(
      `
        SELECT revision_number, bound_at, bind_reason
        FROM voice.callback_task_contact_binding
        WHERE task_id = $1
        ORDER BY bound_at ASC
      `,
      [taskId],
    );
    return result.rows.map((row) => ({
      revisionNumber: row.revision_number,
      boundAt: new Date(row.bound_at).toISOString(),
      bindReason: row.bind_reason,
    }));
  }

  /**
   * SD §6.4 "允許新 revision 取代有效值並使相關確認失效" for a contact-role
   * correction specifically -- deliberately NOT the same rule as
   * `invalidateActiveConfirmationForSession` above (a blanket SD §5.4
   * substantive-correction invalidation that includes `accepted`
   * confirmations). A contact change must still invalidate an unconsumed
   * `readback_playing`/`awaiting_answer` draft confirmation (the customer
   * has not yet heard/approved anything using the stale contact), but must
   * NOT void a confirmation whose underlying command has already reached
   * `commit_status = 'pending'` on `voice.session` -- that confirmation's
   * proof is already sealed into an in-flight command execution (same
   * "preservedPendingProof" rule `VoiceConfirmationService.invalidate`
   * applies per-intent; this is the session-wide equivalent for a contact
   * correction that is not scoped to one intent).
   */
  async invalidateUnconsumedConfirmationForContactChange(
    voiceSessionId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceConfirmationRecord | null> {
    const exec = executor ?? this.requireDatabase();
    const result = await exec.query<VoiceConfirmationRow>(
      `
        UPDATE voice.confirmation c
        SET state = 'invalidated'
        FROM voice.session s
        WHERE c.voice_session_id = $1
          AND s.voice_session_id = $1
          AND s.commit_status IS DISTINCT FROM 'pending'
          AND c.state IN ('readback_playing', 'awaiting_answer', 'accepted')
        RETURNING c.*
      `,
      [voiceSessionId],
    );
    const row = result.rows[0];
    return row ? mapConfirmationRow(row) : null;
  }

  /**
   * SD §7.3 restart/lease-reaper recovery: pending commands are keyed by
   * durable receipts, not by session/dialog liveness, so this intentionally
   * has no `dialog_state` filter and returns results even for a session
   * that is already `closed`.
   */
  async findPendingReceiptsForSession(
    voiceSessionId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceCommandReceiptRecord[]> {
    if (!this.isEnabled()) {
      return [];
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceCommandReceiptRow>(
      `
        SELECT cr.* FROM voice.command_receipt cr
        JOIN voice.intent i ON i.intent_id = cr.intent_id
        WHERE i.voice_session_id = $1 AND cr.status = 'pending'
        ORDER BY cr.created_at ASC
      `,
      [voiceSessionId],
    );
    return result.rows.map(mapCommandReceiptRow);
  }

  /**
   * Dedup key is `(voice_session_id, session_version)` -- a snapshot is only
   * ever written immediately after a `resolveInput` CAS advances the
   * session's revision for the turn whose content this row records, so a
   * retried write for the same already-advanced revision is a safe no-op
   * (same convention as `insertControlEvent`'s `ON CONFLICT DO NOTHING`
   * above), never a duplicate or a silently-discarded second attempt.
   *
   * AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-retention purged revision
   * reuse (Codex reopen, canonical 2026-10-04T02:13:45Z, "purged revision
   * remains writable, reintroducing content and losing acceptance
   * identity"): the `ON CONFLICT` above only protects against a row that is
   * STILL present -- once `deleteDialogueSnapshot` has governed-purged a
   * version's row, that same unique index no longer blocks a brand new
   * INSERT at the vacated key, which would silently reintroduce content (and
   * a freshly-renewed `retention_expires_at`) at a key that is supposed to
   * be an immutable, already-adjudicated accepted-then-purged revision. The
   * `WHERE NOT EXISTS` guard makes the insert itself a no-op (0 rows,
   * `RETURNING` empty, same shape as the existing unique-conflict path) the
   * instant `voice.dialogue_snapshot_purge_receipt` already has a row for
   * this exact key, in the SAME statement/transaction as the insert attempt
   * -- never a separate, racy check-then-insert.
   */
  async insertDialogueSnapshot(
    input: InsertDialogueSnapshotInput,
    executor?: VoiceQueryExecutor,
  ): Promise<{ snapshot: DialogueSnapshotRow; deduped: boolean }> {
    const exec = executor ?? this.requireDatabase();
    const insertResult = await exec.query<VoiceDialogueSnapshotRow>(
      `
        INSERT INTO voice.dialogue_snapshot (
          voice_session_id, session_version, resource_scope_id,
          route_profile_version, lease_epoch, input_epoch, media_epoch,
          turn_id, content_key_version, content_nonce, content_ciphertext,
          content_auth_tag, retention_expires_at
        )
        SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13
        WHERE NOT EXISTS (
          SELECT 1 FROM voice.dialogue_snapshot_purge_receipt
          WHERE voice_session_id = $1 AND session_version = $2
        )
        ON CONFLICT (voice_session_id, session_version) DO NOTHING
        RETURNING *
      `,
      [
        input.voiceSessionId,
        input.sessionVersion,
        input.resourceScopeId,
        input.routeProfileVersion,
        input.leaseEpoch,
        input.inputEpoch,
        input.mediaEpoch,
        input.turnId,
        input.contentKeyVersion,
        input.contentNonce,
        input.contentCiphertext,
        input.contentAuthTag,
        input.retentionExpiresAt,
      ],
    );

    const insertedRow = insertResult.rows[0];
    if (insertedRow) {
      return { snapshot: mapDialogueSnapshotRow(insertedRow), deduped: false };
    }

    const existing = await exec.query<VoiceDialogueSnapshotRow>(
      `
        SELECT * FROM voice.dialogue_snapshot
        WHERE voice_session_id = $1 AND session_version = $2
        LIMIT 1
      `,
      [input.voiceSessionId, input.sessionVersion],
    );
    const existingRow = existing.rows[0];
    if (existingRow) {
      return { snapshot: mapDialogueSnapshotRow(existingRow), deduped: true };
    }

    const receipt = await exec.query<VoiceDialogueSnapshotPurgeReceiptRow>(
      `
        SELECT * FROM voice.dialogue_snapshot_purge_receipt
        WHERE voice_session_id = $1 AND session_version = $2
        LIMIT 1
      `,
      [input.voiceSessionId, input.sessionVersion],
    );
    const receiptRow = receipt.rows[0];
    if (receiptRow) {
      throw new DialogueSnapshotPurgeReceiptConflictError(
        mapDialogueSnapshotPurgeReceiptRow(receiptRow),
      );
    }
    throw new Error(
      "voice.dialogue_snapshot insert conflicted but no existing row or purge receipt could be located",
    );
  }

  /**
   * Excludes a row whose `retention_expires_at` has already passed
   * (reviewer WIP feedback 2026-10-03T14:20Z: "current latest-snapshot read
   * ignores expiry") -- a restoration read must fail closed to "no
   * snapshot" for content past its own retention window, not resurrect it,
   * even if the append-only table has not been purged yet.
   */
  async findLatestDialogueSnapshot(
    voiceSessionId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<DialogueSnapshotRow | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceDialogueSnapshotRow>(
      `
        SELECT * FROM voice.dialogue_snapshot
        WHERE voice_session_id = $1 AND retention_expires_at > now()
        ORDER BY session_version DESC
        LIMIT 1
      `,
      [voiceSessionId],
    );
    const row = result.rows[0];
    return row ? mapDialogueSnapshotRow(row) : null;
  }

  /**
   * AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-persist late-acceptance
   * fence: exact-version lookup (never "latest") for
   * `VoiceSessionService.resolveDialogueSnapshotOutcome`'s own atomic
   * adjudication -- distinct from `findLatestDialogueSnapshot` above,
   * which answers "what is current" rather than "did THIS exact pending
   * write already land." Deliberately includes an already-expired row
   * (unlike `findLatestDialogueSnapshot`): a write that durably landed and
   * only later expired still proves this exact commit was ACCEPTED, which
   * is the only question this lookup answers.
   */
  async findDialogueSnapshotByVersion(
    voiceSessionId: string,
    sessionVersion: number,
    executor?: VoiceQueryExecutor,
  ): Promise<DialogueSnapshotRow | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceDialogueSnapshotRow>(
      `
        SELECT * FROM voice.dialogue_snapshot
        WHERE voice_session_id = $1 AND session_version = $2
        LIMIT 1
      `,
      [voiceSessionId, sessionVersion],
    );
    const row = result.rows[0];
    return row ? mapDialogueSnapshotRow(row) : null;
  }

  /**
   * AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-persist late-acceptance
   * fence: the only writer of `voice.session.dialogue_snapshot_fence_version`
   * (see that column's own doc in `V0106__voice_dialogue_snapshot.sql`).
   * Monotonic (`GREATEST`) so a concurrent call fencing an OLDER version
   * can never un-fence a newer one a different call already raised.
   * Callers must already hold this session row `FOR UPDATE` in the SAME
   * transaction as whatever existence check preceded this (see
   * `VoiceSessionService.resolveDialogueSnapshotOutcome`) -- this call's
   * own `UPDATE` re-acquires that same row's write lock regardless, which
   * is what makes the check-then-fence sequence atomic with respect to a
   * concurrent `insertDialogueSnapshot` doing its own check-then-insert
   * against the exact same row.
   *
   * Returns the resulting (monotonic) fence value so
   * `resolveDialogueSnapshotOutcome` can echo it back to the caller as the
   * "committed fence correlation" half of an authoritative rejection
   * (AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-persist incomplete
   * discriminated response validation, Codex reopen, canonical
   * 2026-10-04T01:25:05Z): a bare `{accepted: false}` carries no proof it
   * answers THIS exact adjudication call rather than a foreign/contradictory
   * body, so the worker-side validator now requires this server-generated
   * value to correlate instead of trusting the literal alone.
   */
  async raiseDialogueSnapshotFence(
    voiceSessionId: string,
    sessionVersion: number,
    executor?: VoiceQueryExecutor,
  ): Promise<number> {
    const exec = executor ?? this.requireDatabase();
    const result = await exec.query<{
      dialogue_snapshot_fence_version: number;
    }>(
      `
        UPDATE voice.session
        SET dialogue_snapshot_fence_version =
          GREATEST(dialogue_snapshot_fence_version, $2)
        WHERE voice_session_id = $1
        RETURNING dialogue_snapshot_fence_version
      `,
      [voiceSessionId, sessionVersion],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error(
        `voice.session row ${voiceSessionId} vanished while raising its dialogue_snapshot_fence_version`,
      );
    }
    return row.dialogue_snapshot_fence_version;
  }

  /**
   * Governed purge candidate scan (reviewer WIP feedback 2026-10-03T14:20Z:
   * "a retention_expires_at label alone is not bounded retention ... a
   * governed purge path"). Returns rows past their own retention window for
   * `VoiceSessionService.purgeExpiredDialogueSnapshots` to run through the
   * existing `VoiceRetentionService.executePurge` legal-hold-aware policy
   * engine before this repository ever deletes anything.
   */
  async findExpiredDialogueSnapshots(
    asOf: string,
    limit = 200,
    executor?: VoiceQueryExecutor,
  ): Promise<DialogueSnapshotRow[]> {
    if (!this.isEnabled()) {
      return [];
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceDialogueSnapshotRow>(
      `
        SELECT * FROM voice.dialogue_snapshot
        WHERE retention_expires_at <= $1
        ORDER BY retention_expires_at ASC
        LIMIT $2
      `,
      [asOf, limit],
    );
    return result.rows.map(mapDialogueSnapshotRow);
  }

  /**
   * The only caller of this must be `VoiceSessionService.
   * purgeExpiredDialogueSnapshots`, after `VoiceRetentionService.
   * executePurge` has already decided (legal-hold-aware) that THIS exact
   * row is eligible. `voice.dialogue_snapshot` is append-only
   * (`voice._make_append_only`, V0106) -- `DELETE` is rejected by
   * `voice.raise_append_only()` unless the SAME privileged session setting
   * `V0093__voice_retention_and_legal_hold.sql` already defined for
   * `voice.retention_execution_log`'s own lawful purge sweeps is set in
   * THIS transaction boundary; `SET LOCAL` requires `executor` to be a
   * transaction-scoped client, never the bare pool.
   *
   * AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-resolve governed purge loses
   * accepted-history distinction (Codex reopen, canonical
   * 2026-10-04T01:25:05Z): before the content row is ever deleted, this
   * records a bounded, non-content receipt of its own identity and
   * original `retention_expires_at` into `voice
   * .dialogue_snapshot_purge_receipt` -- an `INSERT ... SELECT` from the
   * about-to-be-deleted row itself, in the SAME transaction as the
   * `DELETE` below, so the two can never diverge (a crash between them
   * leaves either both committed or neither, never a deleted row with no
   * receipt). `ON CONFLICT DO NOTHING` makes a retried purge attempt for
   * an already-receipted row a safe no-op, same append-only-table
   * dedup convention `voice.dialogue_snapshot`'s own unique index already
   * uses.
   */
  async deleteDialogueSnapshot(
    voiceSessionId: string,
    sessionVersion: number,
    executor?: VoiceQueryExecutor,
  ): Promise<boolean> {
    const run = async (exec: VoiceQueryExecutor) => {
      await exec.query(`SET LOCAL voice.allow_retention_archival = 'on'`);
      await exec.query(
        `
          INSERT INTO voice.dialogue_snapshot_purge_receipt
            (voice_session_id, session_version, input_epoch, media_epoch, turn_id, retention_expires_at)
          SELECT voice_session_id, session_version, input_epoch, media_epoch, turn_id, retention_expires_at
          FROM voice.dialogue_snapshot
          WHERE voice_session_id = $1 AND session_version = $2
          ON CONFLICT (voice_session_id, session_version) DO NOTHING
        `,
        [voiceSessionId, sessionVersion],
      );
      const result = await exec.query(
        `DELETE FROM voice.dialogue_snapshot WHERE voice_session_id = $1 AND session_version = $2`,
        [voiceSessionId, sessionVersion],
      );
      return (result.rowCount ?? 0) > 0;
    };
    if (executor) {
      return run(executor);
    }
    return this.withTransaction((tx) => run(tx));
  }

  /**
   * The only caller of this must be `VoiceSessionService.
   * resolveDialogueSnapshotOutcome`, consulted ONLY when `
   * findDialogueSnapshotByVersion` finds no row at all (never when a row
   * exists but belongs to a different input/media epoch or turn -- that is
   * a genuinely different write occupying this version, not this one
   * having been purged). See `V0106__voice_dialogue_snapshot.sql`'s own
   * doc on this table's bounded, non-content scope.
   */
  async findDialogueSnapshotPurgeReceipt(
    voiceSessionId: string,
    sessionVersion: number,
    executor?: VoiceQueryExecutor,
  ): Promise<DialogueSnapshotPurgeReceiptRow | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceDialogueSnapshotPurgeReceiptRow>(
      `
        SELECT * FROM voice.dialogue_snapshot_purge_receipt
        WHERE voice_session_id = $1 AND session_version = $2
        LIMIT 1
      `,
      [voiceSessionId, sessionVersion],
    );
    const row = result.rows[0];
    return row ? mapDialogueSnapshotPurgeReceiptRow(row) : null;
  }

  /**
   * AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-retention purge-receipt
   * lifecycle (Codex reopen, canonical 2026-10-04T02:13:45Z): the only
   * writer of `voice.session.dialogue_snapshot_history_unavailable_floor`
   * -- see that column's own doc in `V0106__voice_dialogue_snapshot.sql`
   * and `VoiceSessionRecord.dialogueSnapshotHistoryUnavailableFloor`.
   * Monotonic (`GREATEST`), same convention as `raiseDialogueSnapshotFence`
   * above, but a SEPARATE column: this one is raised only by
   * `retireDialogueSnapshotPurgeReceipt` below, when a receipt's OWN
   * governed metadata retention ages it out, never when a write is simply
   * known to have never landed.
   */
  async raiseDialogueSnapshotHistoryUnavailableFloor(
    voiceSessionId: string,
    sessionVersion: number,
    executor?: VoiceQueryExecutor,
  ): Promise<number> {
    const exec = executor ?? this.requireDatabase();
    const result = await exec.query<{
      dialogue_snapshot_history_unavailable_floor: number;
    }>(
      `
        UPDATE voice.session
        SET dialogue_snapshot_history_unavailable_floor =
          GREATEST(dialogue_snapshot_history_unavailable_floor, $2)
        WHERE voice_session_id = $1
        RETURNING dialogue_snapshot_history_unavailable_floor
      `,
      [voiceSessionId, sessionVersion],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error(
        `voice.session row ${voiceSessionId} vanished while raising its dialogue_snapshot_history_unavailable_floor`,
      );
    }
    return row.dialogue_snapshot_history_unavailable_floor;
  }

  /**
   * Governed purge-receipt lifecycle scan (Codex reopen, canonical
   * 2026-10-04T02:13:45Z, "new purge receipts have no governed lifetime").
   * Returns receipts whose own `purged_at` is at or before `purgedBefore`
   * (the caller derives this from the EXISTING approved
   * `voice_booking_evidence` policy's `hotRetentionDays` -- see
   * `VoiceSessionService.purgeExpiredDialogueSnapshotPurgeReceipts` -- never
   * a new registered family) for that service to run through the SAME
   * legal-hold-aware check every other evidence family's purge already
   * uses before this repository ever deletes anything.
   *
   * AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-retention held-page
   * starvation (Codex reopen, canonical 2026-10-04T03:06:22Z): `cursor`
   * (see `DialogueSnapshotPurgeReceiptCursor`'s own doc) is an optional
   * keyset bound -- when supplied, only rows STRICTLY after it in the
   * `(purged_at, voice_session_id, session_version)` ordering are
   * returned. Without one, this still starts from the oldest eligible row
   * (unchanged for a caller with no need to page past a held run).
   */
  async findExpiredDialogueSnapshotPurgeReceipts(
    purgedBefore: string,
    limit = 200,
    cursor?: DialogueSnapshotPurgeReceiptCursor,
    executor?: VoiceQueryExecutor,
  ): Promise<DialogueSnapshotPurgeReceiptScanRow[]> {
    if (!this.isEnabled()) {
      return [];
    }
    const params: unknown[] = [purgedBefore, limit];
    let cursorClause = "";
    if (cursor) {
      params.push(
        cursor.purgedAtCursor,
        cursor.voiceSessionId,
        cursor.sessionVersion,
      );
      cursorClause =
        "AND (purged_at, voice_session_id, session_version) > ($3, $4, $5)";
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceDialogueSnapshotPurgeReceiptScanRow>(
      `
        SELECT *, purged_at::text AS purged_at_raw
        FROM voice.dialogue_snapshot_purge_receipt
        WHERE purged_at <= $1
        ${cursorClause}
        ORDER BY purged_at ASC, voice_session_id ASC, session_version ASC
        LIMIT $2
      `,
      params,
    );
    return result.rows.map(mapDialogueSnapshotPurgeReceiptScanRow);
  }

  /**
   * AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-retention held-page
   * starvation (Codex reopen, canonical 2026-10-04T03:36:06Z): a single
   * invocation's bounded `MAX_PURGE_RECEIPT_SCAN_PAGES` walk can still land
   * entirely inside a held run deep enough to exceed it; without a durable,
   * cross-invocation cursor the NEXT invocation always restarts at the
   * SAME oldest row, never reaching an unheld receipt behind that run no
   * matter how many times it runs. This singleton row holds the keyset
   * position the scan stopped at mid-backlog; `null` once the scan has
   * caught up to the end of the eligible backlog (so the next invocation
   * legitimately restarts from the oldest row, to re-check any holds that
   * may have since been released).
   */
  async getDialogueSnapshotPurgeReceiptScanCursor(
    executor?: VoiceQueryExecutor,
  ): Promise<DialogueSnapshotPurgeReceiptCursor | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (executor ?? this.requireDatabase()).query<{
      purged_at_text: string | null;
      voice_session_id: string | null;
      session_version: number | null;
    }>(
      `
        SELECT purged_at_text, voice_session_id, session_version
        FROM voice.dialogue_snapshot_purge_receipt_scan_cursor
        WHERE id
      `,
    );
    const row = result.rows[0];
    if (
      !row ||
      row.purged_at_text === null ||
      row.voice_session_id === null ||
      row.session_version === null
    ) {
      return null;
    }
    return {
      purgedAtCursor: row.purged_at_text,
      voiceSessionId: row.voice_session_id,
      sessionVersion: row.session_version,
    };
  }

  /** Counterpart to `getDialogueSnapshotPurgeReceiptScanCursor` -- `null`
   * clears the cursor (scan has caught up to the end of the backlog). */
  async saveDialogueSnapshotPurgeReceiptScanCursor(
    cursor: DialogueSnapshotPurgeReceiptCursor | null,
    executor?: VoiceQueryExecutor,
  ): Promise<void> {
    if (!this.isEnabled()) {
      return;
    }
    await (executor ?? this.requireDatabase()).query(
      `
        UPDATE voice.dialogue_snapshot_purge_receipt_scan_cursor
        SET
          purged_at_text = $1,
          voice_session_id = $2,
          session_version = $3,
          updated_at = now()
        WHERE id
      `,
      [
        cursor?.purgedAtCursor ?? null,
        cursor?.voiceSessionId ?? null,
        cursor?.sessionVersion ?? null,
      ],
    );
  }

  /**
   * The only caller of this must be `VoiceSessionService.
   * purgeExpiredDialogueSnapshotPurgeReceipts`, after
   * `VoiceRetentionService.isSubjectUnderHold` has already decided (under
   * the `voice_booking_evidence` family) that THIS exact receipt is
   * eligible. Raises `dialogue_snapshot_history_unavailable_floor` to this
   * exact `sessionVersion` BEFORE deleting the receipt, in the SAME
   * transaction, so the two can never diverge (a crash between them leaves
   * either both committed or neither, never a deleted receipt with no
   * floor raised to replace it) -- see that column's own doc on why this
   * is a SEPARATE watermark from `dialogue_snapshot_fence_version`. Same
   * append-only privileged-bypass convention as `deleteDialogueSnapshot`.
   */
  async retireDialogueSnapshotPurgeReceipt(
    voiceSessionId: string,
    sessionVersion: number,
    executor?: VoiceQueryExecutor,
  ): Promise<boolean> {
    const run = async (exec: VoiceQueryExecutor) => {
      await this.raiseDialogueSnapshotHistoryUnavailableFloor(
        voiceSessionId,
        sessionVersion,
        exec,
      );
      await exec.query(`SET LOCAL voice.allow_retention_archival = 'on'`);
      const result = await exec.query(
        `
          DELETE FROM voice.dialogue_snapshot_purge_receipt
          WHERE voice_session_id = $1 AND session_version = $2
        `,
        [voiceSessionId, sessionVersion],
      );
      return (result.rowCount ?? 0) > 0;
    };
    if (executor) {
      return run(executor);
    }
    return this.withTransaction((tx) => run(tx));
  }

  private requireDatabase(): VoiceQueryExecutor {
    if (!this.isEnabled()) {
      throw new Error("DATABASE_URL is not configured");
    }
    return this.databaseService!;
  }
}
