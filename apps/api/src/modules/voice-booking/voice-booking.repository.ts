import { isDeepStrictEqual } from "node:util";
import {
  voiceRecordingContinuationEventSchema,
  type VoiceRecordingContinuationEvent,
} from "@drts/contracts";
import { randomUUID } from "node:crypto";
import { Injectable, Logger, Optional } from "@nestjs/common";
import type { PoolClient, QueryResult, QueryResultRow } from "pg";

import { DatabaseService } from "../../common/db";

/**
 * Read-side records for the voice-booking runtime schema added in
 * UV-EXEC-002 (infra/migrations/V0086-V0088; SD §9.1/§7.5/§7.6).
 *
 * Per SD §15.2 point 1 ("先新增表、actor 型別及相容 readers，再上新 writer"),
 * this repository is reader-only: it exposes the lookups later UV-EXEC-*
 * tasks (session state machine, commit transaction, callback/handoff
 * coordinator) need to reconcile against durable state. Writers land with
 * those tasks, not here.
 */

export type VoiceQueryExecutor = {
  query<T extends QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<T>>;
};

export type VoiceSessionRecord = {
  voiceSessionId: string;
  callId: string;
  providerAccountId: string;
  providerCallId: string;
  resourceScopeId: string;
  lineBindingId: string;
  routeProfileId: string;
  routeProfileVersion: number;
  dialogState: string;
  mediaState: string;
  controlOwner: string;
  leaseEpoch: number;
  sessionVersion: number;
  commitStatus: string;
  recordingState: string;
  confirmationState: string;
  outcome: string | null;
  inputEpoch: number;
  pendingInput: boolean;
  lastResolvedInputEpoch: number;
  lastAppliedControlSequence: number;
  /** AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-persist late-acceptance
   * fence (Codex reopen, canonical 2026-10-03T23:31:57Z) -- see
   * `V0106__voice_dialogue_snapshot.sql`'s own doc and
   * `VoiceSessionService.resolveDialogueSnapshotOutcome`. Any
   * `dialogue_snapshot` insert for a `session_version` at or below this
   * watermark is durably rejected, never silently applied. Optional (never
   * `undefined` for a real DB row, which always has the `NOT NULL DEFAULT
   * 0` column) only so hand-built `VoiceSessionRecord` test fixtures
   * predating this field do not all need updating; every real reader
   * treats an absent value as `0` (never fenced). */
  dialogueSnapshotFenceVersion?: number;
  /** AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-retention purge-receipt
   * lifecycle (Codex reopen, canonical 2026-10-04T02:13:45Z) -- see
   * `V0106__voice_dialogue_snapshot.sql`'s own doc and
   * `VoiceSessionService.resolveDialogueSnapshotOutcome`. A SEPARATE
   * monotonic watermark from `dialogueSnapshotFenceVersion` above: raised
   * only when `voice.dialogue_snapshot_purge_receipt`'s own governed
   * metadata retention ages a receipt out, so a `session_version` at or
   * below this floor whose row/receipt are both now absent is reported as
   * `accepted: "unknown"` (history genuinely unavailable), never a false
   * confirmed non-acceptance. Same optional-for-old-fixtures convention as
   * `dialogueSnapshotFenceVersion`. */
  dialogueSnapshotHistoryUnavailableFloor?: number;
  createdAt: string;
  updatedAt: string;
};

export type VoiceSessionEventRecord = {
  eventId: string;
  voiceSessionId: string;
  legId: string | null;
  source: string;
  providerAccountId: string | null;
  sourceEventId: string | null;
  occurredAt: string;
  receivedAt: string;
  sequence: number;
  mediaEpoch: number;
  inputEpoch: number;
  leaseEpoch: number;
  eventType: string;
  payload: unknown;
  payloadRef: string | null;
};

export type VoiceIntentRecord = {
  intentId: string;
  voiceSessionId: string;
  action: string;
  currentDraftVersion: number;
  boundOrderId: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
};

export type VoiceDraftRevisionRecord = {
  intentId: string;
  draftVersion: number;
  slots: Record<string, unknown>;
  validationRefs: string[];
  canonicalSnapshot: Record<string, unknown> | null;
  snapshotHash: string;
  createdAt: string;
};

export type VoiceConfirmationRecord = {
  confirmationId: string;
  voiceSessionId: string;
  intentId: string;
  draftVersion: number;
  action: string;
  confirmationMethod: "speech" | "dtmf";
  snapshotHash: string;
  readbackPlaybackId: string;
  readbackCompletedEventId: string | null;
  inputEpoch: number;
  mediaEpoch: number;
  controlSequence: number;
  leaseEpoch: number;
  recordingCheckpointId: string | null;
  evidence: unknown;
  state: string;
  consumedCommandId: string | null;
  confirmedAt: string | null;
  expiresAt: string;
};

export type VoiceCommandReceiptRecord = {
  commandId: string;
  intentId: string;
  brandId: string;
  callId: string;
  action: string;
  payloadHash: string;
  status: "pending" | "succeeded" | "rejected";
  orderId: string | null;
  resultVersion: number;
  errorCode: string | null;
  errorReason: string | null;
  createdAt: string;
  updatedAt: string;
};

export type VoiceCallbackTaskRecord = {
  taskId: string;
  voiceSessionId: string;
  contactPhoneLookupToken: string;
  consentSnapshotHash: string;
  status: string;
  scheduledAt: string | null;
  dueAt: string | null;
  priority: string | null;
  reason: string | null;
  resourceScopeId: string | null;
  ownerClaimLease: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
};

export type VoiceHandoffRecord = {
  handoffId: string;
  voiceSessionId: string;
  reason: string;
  queueId: string | null;
  state: string;
  agentId: string | null;
  ownerEpoch: number;
  summaryRef: string | null;
  callbackId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type VoiceResourceScopeRecord = {
  scopeId: string;
  brandId: string;
  operatingUnitId: string | null;
  runtimeMapping: Record<string, unknown>;
  grantedBy: string;
  status: string;
  version: number;
};

export type VoiceRecordingCheckpointRecord = {
  checkpointId: string;
  callId: string;
  recordingId: string | null;
  manifestVersion: number;
  manifest: unknown;
  manifestHash: string;
  coverage: unknown;
  policyVersion: string;
  verifiedAt: string | null;
};

export type DispatchResourceReservationRecord = {
  reservationId: string;
  resourceType: "driver" | "vehicle";
  resourceId: string;
  orderId: string;
  assignmentId: string | null;
  reservationGroupId: string;
  status: "held" | "occupied" | "released";
  expiresAt: string | null;
  version: number;
};

export type VoiceCallAdmissionRecord = {
  admissionId: string;
  providerAccountId: string;
  providerCallId: string;
  receivedAt: string;
  lineBindingId: string | null;
  brandId: string | null;
  outcome: "admitted" | "overflow" | "failed";
  reason: string | null;
  voiceSessionId: string | null;
  createdAt: string;
};

export type VoiceUsageRowRecord = {
  usageId: string;
  providerAccountId: string;
  providerUsageRef: string | null;
  admissionId: string | null;
  voiceSessionId: string | null;
  provider: string;
  model: string | null;
  modelVersion: string | null;
  billingUnit: string;
  quantity: number;
  currency: string;
  rateCardId: string | null;
  rateCardVersion: number | null;
  estimatedCost: number | null;
  actualCost: number | null;
  invoiceRef: string | null;
  brandId: string | null;
  usageDate: string;
  createdAt: string;
};

export type VoiceRateCardRowRecord = {
  rateCardId: string;
  version: number;
  provider: string;
  currency: string;
  taxInclusive: boolean;
  unitPrice: number;
  billingUnit: string;
  effectiveFrom: string;
  effectiveUntil: string | null;
  roundingRule: string | null;
  minimumCharge: number | null;
  conditions: unknown;
  reconciliationStatus: string;
  createdAt: string;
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
    controlOwner: row.control_owner,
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

type VoiceIntentRow = QueryResultRow & {
  intent_id: string;
  voice_session_id: string;
  action: string;
  current_draft_version: number;
  bound_order_id: string | null;
  status: string;
  created_at: Date | string;
  updated_at: Date | string;
};

function mapIntentRow(row: VoiceIntentRow): VoiceIntentRecord {
  return {
    intentId: row.intent_id,
    voiceSessionId: row.voice_session_id,
    action: row.action,
    currentDraftVersion: row.current_draft_version,
    boundOrderId: row.bound_order_id,
    status: row.status,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

type VoiceDraftRevisionRow = QueryResultRow & {
  intent_id: string;
  draft_version: number;
  slots: unknown;
  validation_refs: unknown;
  canonical_snapshot: unknown;
  snapshot_hash: string;
  created_at: Date | string;
};

function mapDraftRevisionRow(
  row: VoiceDraftRevisionRow,
): VoiceDraftRevisionRecord {
  return {
    intentId: row.intent_id,
    draftVersion: row.draft_version,
    slots: (row.slots ?? {}) as Record<string, unknown>,
    validationRefs: (row.validation_refs ?? []) as string[],
    canonicalSnapshot: row.canonical_snapshot as Record<string, unknown> | null,
    snapshotHash: row.snapshot_hash,
    createdAt: new Date(row.created_at).toISOString(),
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

type VoiceCallbackTaskRow = QueryResultRow & {
  task_id: string;
  voice_session_id: string;
  contact_phone_lookup_token: string;
  consent_snapshot_hash: string;
  status: string;
  scheduled_at: Date | string | null;
  due_at: Date | string | null;
  priority: string | null;
  reason: string | null;
  resource_scope_id: string | null;
  owner_claim_lease: string | null;
  version: number;
  created_at: Date | string;
  updated_at: Date | string;
};

function mapCallbackTaskRow(
  row: VoiceCallbackTaskRow,
): VoiceCallbackTaskRecord {
  return {
    taskId: row.task_id,
    voiceSessionId: row.voice_session_id,
    contactPhoneLookupToken: row.contact_phone_lookup_token,
    consentSnapshotHash: row.consent_snapshot_hash,
    status: row.status,
    scheduledAt: row.scheduled_at
      ? new Date(row.scheduled_at).toISOString()
      : null,
    dueAt: row.due_at ? new Date(row.due_at).toISOString() : null,
    priority: row.priority,
    reason: row.reason,
    resourceScopeId: row.resource_scope_id,
    ownerClaimLease: row.owner_claim_lease,
    version: row.version,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

type VoiceHandoffRow = QueryResultRow & {
  handoff_id: string;
  voice_session_id: string;
  reason: string;
  queue_id: string | null;
  state: string;
  agent_id: string | null;
  owner_epoch: number;
  summary_ref: string | null;
  callback_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

function mapHandoffRow(row: VoiceHandoffRow): VoiceHandoffRecord {
  return {
    handoffId: row.handoff_id,
    voiceSessionId: row.voice_session_id,
    reason: row.reason,
    queueId: row.queue_id,
    state: row.state,
    agentId: row.agent_id,
    ownerEpoch: row.owner_epoch,
    summaryRef: row.summary_ref,
    callbackId: row.callback_id,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

type VoiceResourceScopeRow = QueryResultRow & {
  scope_id: string;
  brand_id: string;
  operating_unit_id: string | null;
  runtime_mapping: unknown;
  granted_by: string;
  status: string;
  version: number;
};

function mapResourceScopeRow(
  row: VoiceResourceScopeRow,
): VoiceResourceScopeRecord {
  return {
    scopeId: row.scope_id,
    brandId: row.brand_id,
    operatingUnitId: row.operating_unit_id,
    runtimeMapping: (row.runtime_mapping ?? {}) as Record<string, unknown>,
    grantedBy: row.granted_by,
    status: row.status,
    version: row.version,
  };
}

export type VoiceLineBindingRecord = {
  lineBindingId: string;
  providerAccountId: string;
  dnis: string;
  brandId: string;
  operatingProfileId: string;
  queueId: string | null;
  enabled: boolean;
  version: number;
};

type VoiceLineBindingRow = QueryResultRow & {
  line_binding_id: string;
  provider_account_id: string;
  dnis: string;
  brand_id: string;
  operating_profile_id: string;
  queue_id: string | null;
  enabled: boolean;
  version: number;
};

function mapLineBindingRow(row: VoiceLineBindingRow): VoiceLineBindingRecord {
  return {
    lineBindingId: row.line_binding_id,
    providerAccountId: row.provider_account_id,
    dnis: row.dnis,
    brandId: row.brand_id,
    operatingProfileId: row.operating_profile_id,
    queueId: row.queue_id,
    enabled: row.enabled,
    version: row.version,
  };
}

type VoiceRecordingCheckpointRow = QueryResultRow & {
  checkpoint_id: string;
  call_id: string;
  recording_id: string | null;
  manifest_version: number;
  manifest: unknown;
  manifest_hash: string;
  coverage: unknown;
  policy_version: string;
  verified_at: Date | string | null;
};

function mapRecordingCheckpointRow(
  row: VoiceRecordingCheckpointRow,
): VoiceRecordingCheckpointRecord {
  return {
    checkpointId: row.checkpoint_id,
    callId: row.call_id,
    recordingId: row.recording_id,
    manifestVersion: row.manifest_version,
    manifest: row.manifest,
    manifestHash: row.manifest_hash,
    coverage: row.coverage,
    policyVersion: row.policy_version,
    verifiedAt: row.verified_at
      ? new Date(row.verified_at).toISOString()
      : null,
  };
}

type DispatchResourceReservationRow = QueryResultRow & {
  reservation_id: string;
  resource_type: "driver" | "vehicle";
  resource_id: string;
  order_id: string;
  assignment_id: string | null;
  reservation_group_id: string;
  status: "held" | "occupied" | "released";
  expires_at: Date | string | null;
  version: number;
};

function mapReservationRow(
  row: DispatchResourceReservationRow,
): DispatchResourceReservationRecord {
  return {
    reservationId: row.reservation_id,
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    orderId: row.order_id,
    assignmentId: row.assignment_id,
    reservationGroupId: row.reservation_group_id,
    status: row.status,
    expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
    version: row.version,
  };
}

@Injectable()
export class VoiceBookingRepository {
  private readonly logger = new Logger(VoiceBookingRepository.name);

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
          `Voice-booking transaction rollback failed: ${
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
      `SELECT * FROM voice.session WHERE voice_session_id = $1 LIMIT 1${forUpdate ? " FOR UPDATE" : ""}`,
      [voiceSessionId],
    );
    const row = result.rows[0];
    return row ? mapSessionRow(row) : null;
  }

  async findSessionByCallId(
    callId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceSessionRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceSessionRow>(
      `SELECT * FROM voice.session WHERE call_id = $1 LIMIT 1`,
      [callId],
    );
    const row = result.rows[0];
    return row ? mapSessionRow(row) : null;
  }

  async findSessionByProviderCall(
    providerAccountId: string,
    providerCallId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceSessionRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceSessionRow>(
      `
        SELECT * FROM voice.session
        WHERE provider_account_id = $1 AND provider_call_id = $2
        LIMIT 1
      `,
      [providerAccountId, providerCallId],
    );
    const row = result.rows[0];
    return row ? mapSessionRow(row) : null;
  }

  async listSessionEvents(
    voiceSessionId: string,
    sinceSequence = 0,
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
        WHERE voice_session_id = $1 AND sequence > $2
        ORDER BY sequence ASC
      `,
      [voiceSessionId, sinceSequence],
    );
    return result.rows.map(mapSessionEventRow);
  }

  async resolvePbxRecordingLeg(
    session: VoiceSessionRecord,
    principalId: string,
    mediaEpoch: number,
  ): Promise<string | null> {
    const events = await this.readRecordingContinuation(session.voiceSessionId);
    const admission = events
      .filter((event) => event.kind === "admission")
      .sort((left, right) => right.payload.epoch - left.payload.epoch)[0];
    if (
      !admission ||
      admission.payload.principalId !== principalId ||
      admission.scope.callId !== session.callId ||
      !events.some((event) =>
        event.kind === "attachment" &&
        isDeepStrictEqual(event.scope, admission.scope) &&
        isDeepStrictEqual(event.payload, admission.payload)
      ) ||
      events.some((event) =>
        event.kind === "closure" && isDeepStrictEqual(event.scope, admission.scope)
      )
    ) {
      return null;
    }
    const resource = await this.findResourceScopeById(session.resourceScopeId);
    if (resource?.brandId !== admission.scope.brandId) return null;
    const legId = await this.findCurrentPbxCarrierLeg(session, mediaEpoch, admission.scope.legId);
    return legId === admission.scope.legId ? legId : null;
  }

  async findCurrentPbxCarrierLeg(
    session: VoiceSessionRecord,
    mediaEpoch: number,
    attachedLegId?: string,
  ): Promise<string | null> {
    if (
      session.dialogState === "closed" ||
      session.mediaState === "ended" ||
      session.controlOwner !== "ai"
    ) return null;
    const result = await this.requireDatabase().query<{ leg_id: string }>(
      `SELECT leg_id FROM voice.call_leg
       WHERE ($1::uuid IS NULL OR leg_id = $1) AND voice_session_id = $2
         AND provider_account_id = $3 AND provider_leg_id = $4 AND media_epoch = $5
         AND leg_role = 'inbound_carrier' AND ended_at IS NULL`,
      [attachedLegId ?? null, session.voiceSessionId, session.providerAccountId, session.providerCallId, mediaEpoch],
    );
    return result.rows[0]?.leg_id ?? null;
  }

  async readRecordingContinuation(
    voiceSessionId: string,
    scope?: {
      brandId: string;
      callId: string;
      recordingId: string;
      legId: string;
    },
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceRecordingContinuationEvent[]> {
    const result = await (executor ?? this.requireDatabase()).query<{
      payload: unknown;
    }>(
      `SELECT payload FROM voice.recording_continuation_event WHERE voice_session_id = $1 ORDER BY created_at,event_id`,
      [voiceSessionId],
    );
    const events = result.rows.map((row) =>
      voiceRecordingContinuationEventSchema.parse(row.payload),
    );
    return scope
      ? events.filter((e) => isDeepStrictEqual(e.scope, scope))
      : events;
  }
  async appendRecordingContinuation(
    voiceSessionId: string,
    raw: unknown,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceRecordingContinuationEvent> {
    const event = voiceRecordingContinuationEventSchema.parse(raw);
    const work = async (tx: VoiceQueryExecutor) => {
      await tx.query(
        "SELECT voice_session_id FROM voice.session WHERE voice_session_id = $1 FOR UPDATE",
        [voiceSessionId],
      );
      const session = await this.findSessionById(voiceSessionId, tx);
      const scope =
        session &&
        (await this.findResourceScopeById(session.resourceScopeId, tx));
      if (
        !session ||
        scope?.brandId !== event.scope.brandId ||
        session.callId !== event.scope.callId
      )
        throw new Error("voice_recording_context_mismatch");
      const history = await this.readRecordingContinuation(
        voiceSessionId,
        undefined,
        tx,
      );
      const admissions = history.filter((e) => e.kind === "admission");
      const latestAdmission = admissions.sort(
        (a, b) => b.payload.epoch - a.payload.epoch,
      )[0];
      if (event.kind === "admission") {
        if (
          event.eventKey !== `admission:${event.payload.epoch}` ||
          (latestAdmission &&
            (event.payload.epoch < latestAdmission.payload.epoch ||
              (event.payload.epoch === latestAdmission.payload.epoch &&
                (!isDeepStrictEqual(event.payload, latestAdmission.payload) ||
                  !isDeepStrictEqual(event.scope, latestAdmission.scope)))))
        )
          throw new Error("voice_recording_admission_stale_or_conflicting");
      }
      if (
        event.kind === "attachment" &&
        (event.eventKey !== `attachment:${event.payload.epoch}` ||
          !latestAdmission ||
          !isDeepStrictEqual(event.payload, latestAdmission.payload) ||
          !isDeepStrictEqual(event.scope, latestAdmission.scope))
      )
        throw new Error("voice_recording_attachment_not_current_admission");
      if (event.kind === "finalized" && (latestAdmission || event.authority)) {
        const attached = history.find(
          (e) =>
            e.kind === "attachment" &&
            isDeepStrictEqual(e.payload, latestAdmission?.payload) &&
            isDeepStrictEqual(e.scope, latestAdmission?.scope),
        );
        if (
          !latestAdmission ||
          !attached ||
          !isDeepStrictEqual(event.authority, latestAdmission.payload) ||
          !isDeepStrictEqual(event.scope, latestAdmission.scope)
        )
          throw new Error("voice_recording_finalize_admission_stale");
      }
      if (
        history.some(
          (e) =>
            e.scope.recordingId === event.scope.recordingId &&
            !isDeepStrictEqual(e.scope, event.scope),
        )
      )
        throw new Error("voice_recording_scope_reassigned");
      if (
        (event.kind === "segment" || event.kind === "checkpoint") &&
        history.some(
          (e) =>
            e.scope.recordingId === event.scope.recordingId &&
            e.kind === "closure",
        ) &&
        !history.some(
          (e) =>
            e.scope.recordingId === event.scope.recordingId &&
            e.eventKey === event.eventKey &&
            isDeepStrictEqual(e, event),
        )
      )
        throw new Error("voice_recording_closed_history_immutable");
      if (event.kind === "closure") {
        const payload = JSON.stringify({ ...event.scope, voiceSessionId });
        // The original call-close producer already owns this session work key.
        // Closure metadata joins that durable work rather than enqueueing a
        // second finalization when close and recorder events arrive in either order.
        const dedupeKey = `finalize_recording:ai:${voiceSessionId}`;
        await tx.query(
          `INSERT INTO voice.work_item (voice_session_id,work_type,dedupe_key,payload_ref)
          VALUES ($1,'finalize_recording',$2,$3) ON CONFLICT (dedupe_key) DO NOTHING`,
          [voiceSessionId, dedupeKey, payload],
        );
        const work = await tx.query<{
          voice_session_id: string;
          work_type: string;
          payload_ref: string;
        }>(
          "SELECT voice_session_id,work_type,payload_ref FROM voice.work_item WHERE dedupe_key = $1",
          [dedupeKey],
        );
        const savedWork = work.rows[0];
        const savedPayload = savedWork && JSON.parse(savedWork.payload_ref);
        if (
          savedWork?.voice_session_id !== voiceSessionId ||
          savedWork?.work_type !== "finalize_recording" ||
          savedPayload?.voiceSessionId !== voiceSessionId ||
          ["brandId", "callId", "recordingId", "legId"].some(
            (key) =>
              savedPayload[key] != null &&
              savedPayload[key] !==
                event.scope[key as keyof typeof event.scope],
          )
        )
          throw new Error("voice_recording_work_payload_conflict");
        const checkpointRefs = history
          .filter((prior) => prior.kind === "checkpoint")
          .filter((prior) => isDeepStrictEqual(prior.scope, event.scope))
          .map((prior) => prior.payload);
        if (!isDeepStrictEqual(event.payload.checkpointRefs, checkpointRefs)) {
          throw new Error("voice_recording_closure_checkpoint_index_changed");
        }
      }
      const inserted = await tx.query<{ payload: unknown }>(
        `INSERT INTO voice.recording_continuation_event
        (voice_session_id,recording_id,leg_id,event_key,event_kind,payload) VALUES ($1,$2,$3,$4,$5,$6::jsonb)
        ON CONFLICT (voice_session_id,recording_id,event_key) DO NOTHING RETURNING payload`,
        [
          voiceSessionId,
          event.scope.recordingId,
          event.scope.legId,
          event.eventKey,
          event.kind,
          JSON.stringify(event),
        ],
      );
      if (inserted.rows[0])
        return voiceRecordingContinuationEventSchema.parse(
          inserted.rows[0].payload,
        );
      const prior = await tx.query<{ payload: unknown }>(
        `SELECT payload FROM voice.recording_continuation_event
        WHERE voice_session_id = $1 AND recording_id = $2 AND event_key = $3`,
        [voiceSessionId, event.scope.recordingId, event.eventKey],
      );
      const saved = voiceRecordingContinuationEventSchema.parse(
        prior.rows[0]?.payload,
      );
      if (!isDeepStrictEqual(saved, event))
        throw new Error("voice_recording_event_payload_conflict");
      return saved;
    };
    return executor ? work(executor) : this.withTransaction(work);
  }
  async resolveRecordingContinuationScope(
    voiceSessionId: string,
    executor?: VoiceQueryExecutor,
  ) {
    const events = await this.readRecordingContinuation(
      voiceSessionId,
      undefined,
      executor,
    );
    const scopes = events
      .filter((e) => e.kind === "closure")
      .map((e) => e.scope);
    const unique = scopes.filter(
      (scope, index) =>
        scopes.findIndex((other) => isDeepStrictEqual(scope, other)) === index,
    );
    if (unique.length !== 1)
      throw new Error("voice_recording_identity_unavailable");
    return unique[0]!;
  }

  /** Promote a qualified candidate using the original session/intent/draft
   * transaction. sourceSnapshotId makes response-loss retries reuse the exact
   * immutable draft even though a fresh qualification has transient timestamps. */
  async promoteQualifiedDialogueDraft(input: {
    session: VoiceSessionRecord;
    sourceSnapshotId: string;
    contactRevision: number;
    canonicalSnapshot: Record<string, unknown>;
    snapshotHash: string;
    slots: unknown;
    signal: AbortSignal;
  }): Promise<{
    intentId: string;
    draftVersion: number;
    session: VoiceSessionRecord;
  }> {
    return this.withTransaction(async (tx) => {
      input.signal.throwIfAborted();
      await tx.query(
        "SELECT voice_session_id FROM voice.session WHERE voice_session_id = $1 FOR UPDATE",
        [input.session.voiceSessionId],
      );
      const current = await this.findSessionById(
        input.session.voiceSessionId,
        tx,
      );
      if (
        !current ||
        current.sessionVersion !== input.session.sessionVersion ||
        current.inputEpoch !== input.session.inputEpoch ||
        current.leaseEpoch !== input.session.leaseEpoch ||
        current.resourceScopeId !== input.session.resourceScopeId ||
        current.routeProfileVersion !== input.session.routeProfileVersion ||
        current.controlOwner !== "ai" ||
        current.dialogState === "closed" ||
        current.pendingInput ||
        current.commitStatus !== "none"
      )
        throw new Error("voice_qualified_draft_stale");
      const contacts = await tx.query<{ revision: number }>(
        "SELECT COALESCE(MAX(revision_number), 0)::integer AS revision FROM voice.contact_role_revision WHERE voice_session_id = $1",
        [current.voiceSessionId],
      );
      if (contacts.rows[0]?.revision !== input.contactRevision)
        throw new Error("voice_qualified_contact_stale");
      await tx.query(
        `INSERT INTO voice.intent (voice_session_id, action) VALUES ($1, 'create_owned_order')
        ON CONFLICT (voice_session_id) WHERE action = 'create_owned_order' DO NOTHING`,
        [current.voiceSessionId],
      );
      const intent = await this.findActiveCreateIntent(
        current.voiceSessionId,
        tx,
      );
      if (!intent || intent.boundOrderId)
        throw new Error("voice_create_intent_unavailable");
      const replay = await tx.query<{ draft_version: number }>(
        `SELECT draft_version FROM voice.draft_revision
        WHERE intent_id = $1 AND validation_refs @> $2::jsonb ORDER BY draft_version DESC LIMIT 1`,
        [
          intent.intentId,
          JSON.stringify([
            {
              sourceSnapshotId: input.sourceSnapshotId,
              contactRevision: input.contactRevision,
            },
          ]),
        ],
      );
      if (replay.rows[0])
        return {
          intentId: intent.intentId,
          draftVersion: replay.rows[0].draft_version,
          session: current,
        };
      input.signal.throwIfAborted();
      const version = intent.currentDraftVersion + 1;
      await tx.query(
        `UPDATE voice.confirmation SET state = 'invalidated' WHERE intent_id = $1 AND state IN ('readback_playing','awaiting_answer','accepted')`,
        [intent.intentId],
      );
      await tx.query(
        `INSERT INTO voice.draft_revision (intent_id, draft_version, slots, validation_refs, canonical_snapshot, snapshot_hash)
        VALUES ($1,$2,$3::jsonb,$4::jsonb,$5::jsonb,$6)`,
        [
          intent.intentId,
          version,
          JSON.stringify(input.slots),
          JSON.stringify([
            {
              sourceSnapshotId: input.sourceSnapshotId,
              contactRevision: input.contactRevision,
            },
          ]),
          JSON.stringify(input.canonicalSnapshot),
          input.snapshotHash,
        ],
      );
      await tx.query(
        "UPDATE voice.intent SET current_draft_version = $2, status = 'qualified' WHERE intent_id = $1",
        [intent.intentId, version],
      );
      return {
        intentId: intent.intentId,
        draftVersion: version,
        session: current,
      };
    });
  }

  async findActiveCreateIntent(
    voiceSessionId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceIntentRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceIntentRow>(
      `
        SELECT * FROM voice.intent
        WHERE voice_session_id = $1 AND action = 'create_owned_order'
        LIMIT 1
      `,
      [voiceSessionId],
    );
    const row = result.rows[0];
    return row ? mapIntentRow(row) : null;
  }

  async findIntentById(
    intentId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceIntentRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceIntentRow>(
      `SELECT * FROM voice.intent WHERE intent_id = $1 LIMIT 1`,
      [intentId],
    );
    const row = result.rows[0];
    return row ? mapIntentRow(row) : null;
  }

  async findLatestDraftRevision(
    intentId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceDraftRevisionRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceDraftRevisionRow>(
      `
        SELECT * FROM voice.draft_revision
        WHERE intent_id = $1
        ORDER BY draft_version DESC
        LIMIT 1
      `,
      [intentId],
    );
    const row = result.rows[0];
    return row ? mapDraftRevisionRow(row) : null;
  }

  async findDraftRevision(
    intentId: string,
    draftVersion: number,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceDraftRevisionRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceDraftRevisionRow>(
      `
        SELECT * FROM voice.draft_revision
        WHERE intent_id = $1 AND draft_version = $2
        LIMIT 1
      `,
      [intentId, draftVersion],
    );
    const row = result.rows[0];
    return row ? mapDraftRevisionRow(row) : null;
  }

  async findActiveConfirmation(
    intentId: string,
    draftVersion: number,
    action: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceConfirmationRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceConfirmationRow>(
      `
        SELECT * FROM voice.confirmation
        WHERE intent_id = $1 AND draft_version = $2 AND action = $3
          AND state IN ('readback_playing', 'awaiting_answer', 'accepted')
        LIMIT 1
      `,
      [intentId, draftVersion, action],
    );
    const row = result.rows[0];
    return row ? mapConfirmationRow(row) : null;
  }

  async findConfirmationById(
    confirmationId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceConfirmationRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceConfirmationRow>(
      `
        SELECT * FROM voice.confirmation
        WHERE confirmation_id = $1
        LIMIT 1
      `,
      [confirmationId],
    );
    const row = result.rows[0];
    return row ? mapConfirmationRow(row) : null;
  }

  /**
   * SD §7.2: reconciliation lookup by the durable action key, so a caller
   * that lost the original response can recover the receipt without a
   * commandId (`GET .../sessions/{sessionId}/intents/{intentId}/actions/{action}`).
   */
  async findReceiptByActionKey(
    brandId: string,
    callId: string,
    intentId: string,
    action: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceCommandReceiptRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceCommandReceiptRow>(
      `
        SELECT * FROM voice.command_receipt
        WHERE brand_id = $1 AND call_id = $2 AND intent_id = $3 AND action = $4
        LIMIT 1
      `,
      [brandId, callId, intentId, action],
    );
    const row = result.rows[0];
    return row ? mapCommandReceiptRow(row) : null;
  }

  async findReceiptById(
    commandId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceCommandReceiptRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceCommandReceiptRow>(
      `SELECT * FROM voice.command_receipt WHERE command_id = $1 LIMIT 1`,
      [commandId],
    );
    const row = result.rows[0];
    return row ? mapCommandReceiptRow(row) : null;
  }

  async findActiveCallbackTaskForSession(
    voiceSessionId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceCallbackTaskRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceCallbackTaskRow>(
      `
        SELECT * FROM voice.callback_task
        WHERE voice_session_id = $1
          AND status NOT IN ('completed', 'cancelled', 'unreachable')
        LIMIT 1
      `,
      [voiceSessionId],
    );
    const row = result.rows[0];
    return row ? mapCallbackTaskRow(row) : null;
  }

  async findActiveHandoffForSession(
    voiceSessionId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceHandoffRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceHandoffRow>(
      `
        SELECT * FROM voice.handoff
        WHERE voice_session_id = $1 AND state IN ('queued', 'claimed', 'active')
        LIMIT 1
      `,
      [voiceSessionId],
    );
    const row = result.rows[0];
    return row ? mapHandoffRow(row) : null;
  }

  async findResourceScopeById(
    scopeId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceResourceScopeRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceResourceScopeRow>(
      `SELECT * FROM voice.resource_scope WHERE scope_id = $1 LIMIT 1`,
      [scopeId],
    );
    const row = result.rows[0];
    return row ? mapResourceScopeRow(row) : null;
  }

  async findActiveResourceScopeForBrand(
    brandId: string,
    operatingUnitId: string | null,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceResourceScopeRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceResourceScopeRow>(
      `
        SELECT * FROM voice.resource_scope
        WHERE brand_id = $1
          AND COALESCE(operating_unit_id, '') = COALESCE($2, '')
          AND status = 'active'
        LIMIT 1
      `,
      [brandId, operatingUnitId],
    );
    const row = result.rows[0];
    return row ? mapResourceScopeRow(row) : null;
  }

  /**
   * SD §4.1/§4.3: the only trusted line-scope lookup. Callers must pass the
   * *provider-verified* destination number (DNIS) and provider account, never
   * the caller's asserted ANI -- `voice.line_binding` has no column for the
   * caller's number at all, so there is no way to smuggle it in here.
   *
   * Returns every enabled row for the pair (normally 0 or 1; the DB partial
   * unique index `uq_voice_line_binding_active` already forbids more than
   * one) so the caller can fail closed on an unexpected multi-match instead
   * of silently picking one.
   */
  async findEnabledLineBindings(
    providerAccountId: string,
    dnis: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceLineBindingRecord[]> {
    if (!this.isEnabled()) {
      return [];
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceLineBindingRow>(
      `
        SELECT * FROM voice.line_binding
        WHERE provider_account_id = $1 AND dnis = $2 AND enabled
      `,
      [providerAccountId, dnis],
    );
    return result.rows.map(mapLineBindingRow);
  }

  async findRecordingCheckpointById(
    checkpointId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceRecordingCheckpointRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceRecordingCheckpointRow>(
      `SELECT * FROM voice.recording_checkpoint WHERE checkpoint_id = $1 LIMIT 1`,
      [checkpointId],
    );
    const row = result.rows[0];
    return row ? mapRecordingCheckpointRow(row) : null;
  }

  async findLatestRecordingCheckpointForCall(
    callId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceRecordingCheckpointRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceRecordingCheckpointRow>(
      `
        SELECT * FROM voice.recording_checkpoint
        WHERE call_id = $1
        ORDER BY manifest_version DESC
        LIMIT 1
      `,
      [callId],
    );
    const row = result.rows[0];
    return row ? mapRecordingCheckpointRow(row) : null;
  }

  /**
   * SD §7.6: active (held/occupied) reservations for an order, across every
   * writer that competes for the same driver/vehicle -- not just voice.
   */
  async findActiveReservationsForOrder(
    orderId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<DispatchResourceReservationRecord[]> {
    if (!this.isEnabled()) {
      return [];
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<DispatchResourceReservationRow>(
      `
        SELECT * FROM ops.dispatch_resource_reservations
        WHERE order_id = $1 AND status IN ('held', 'occupied')
        ORDER BY updated_at DESC
      `,
      [orderId],
    );
    return result.rows.map(mapReservationRow);
  }

  async findActiveReservationForResource(
    resourceType: "driver" | "vehicle",
    resourceId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<DispatchResourceReservationRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<DispatchResourceReservationRow>(
      `
        SELECT * FROM ops.dispatch_resource_reservations
        WHERE resource_type = $1 AND resource_id = $2
          AND status IN ('held', 'occupied')
        LIMIT 1
      `,
      [resourceType, resourceId],
    );
    const row = result.rows[0];
    return row ? mapReservationRow(row) : null;
  }

  async findCallAdmissionById(
    admissionId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceCallAdmissionRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<QueryResultRow>(
      `SELECT * FROM voice.call_admission WHERE admission_id = $1 LIMIT 1`,
      [admissionId],
    );
    const row = result.rows[0];
    if (!row) return null;
    return mapCallAdmissionRow(row);
  }

  async findCallAdmissionByProviderCall(
    providerAccountId: string,
    providerCallId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceCallAdmissionRecord | null> {
    if (!this.isEnabled()) return null;
    const result = await (
      executor ?? this.requireDatabase()
    ).query<QueryResultRow>(
      `SELECT * FROM voice.call_admission WHERE provider_account_id = $1 AND provider_call_id = $2 LIMIT 1`,
      [providerAccountId, providerCallId],
    );
    const row = result.rows[0];
    return row ? mapCallAdmissionRow(row) : null;
  }

  async insertCallAdmission(
    record: {
      admissionId?: string;
      providerAccountId: string;
      providerCallId: string;
      receivedAt: string;
      lineBindingId?: string | null;
      brandId?: string | null;
      outcome: "admitted" | "overflow" | "failed";
      reason?: string | null;
      voiceSessionId?: string | null;
    },
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceCallAdmissionRecord> {
    const db = executor ?? this.requireDatabase();
    const admissionId = record.admissionId ?? randomUUID();
    const result = await db.query<QueryResultRow>(
      `
        INSERT INTO voice.call_admission (
          admission_id, provider_account_id, provider_call_id,
          received_at, line_binding_id, brand_id, outcome,
          reason, voice_session_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (provider_account_id, provider_call_id) DO NOTHING
        RETURNING *
      `,
      [
        admissionId,
        record.providerAccountId,
        record.providerCallId,
        record.receivedAt,
        record.lineBindingId ?? null,
        record.brandId ?? null,
        record.outcome,
        record.reason ?? null,
        record.voiceSessionId ?? null,
      ],
    );
    if (result.rows.length > 0 && result.rows[0]) {
      return mapCallAdmissionRow(result.rows[0]);
    }
    const existing = await this.findCallAdmissionByProviderCall(
      record.providerAccountId,
      record.providerCallId,
      executor,
    );
    if (existing) return existing;
    throw new Error(`Failed to insert or fetch call admission ${admissionId}`);
  }

  async listCallAdmissions(
    filter?: {
      windowStart?: string | undefined;
      windowEnd?: string | undefined;
      brandId?: string | undefined;
      outcome?: "admitted" | "overflow" | "failed" | undefined;
    },
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceCallAdmissionRecord[]> {
    if (!this.isEnabled()) return [];
    const conditions: string[] = [];
    const values: unknown[] = [];
    if (filter?.brandId) {
      values.push(filter.brandId);
      conditions.push(`brand_id = $${values.length}`);
    }
    if (filter?.outcome) {
      values.push(filter.outcome);
      conditions.push(`outcome = $${values.length}`);
    }
    if (filter?.windowStart) {
      values.push(filter.windowStart);
      conditions.push(`received_at >= $${values.length}`);
    }
    if (filter?.windowEnd) {
      values.push(filter.windowEnd);
      conditions.push(`received_at <= $${values.length}`);
    }
    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const result = await (
      executor ?? this.requireDatabase()
    ).query<QueryResultRow>(
      `SELECT * FROM voice.call_admission ${whereClause} ORDER BY received_at ASC`,
      values,
    );
    return result.rows.map(mapCallAdmissionRow);
  }

  async listSessions(
    filter?: {
      windowStart?: string;
      windowEnd?: string;
      brandId?: string;
    },
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceSessionRecord[]> {
    if (!this.isEnabled()) return [];
    const conditions: string[] = [];
    const values: unknown[] = [];
    if (filter?.brandId) {
      values.push(filter.brandId);
      conditions.push(`resource_scope_id = $${values.length}`);
    }
    if (filter?.windowStart) {
      values.push(filter.windowStart);
      conditions.push(`created_at >= $${values.length}`);
    }
    if (filter?.windowEnd) {
      values.push(filter.windowEnd);
      conditions.push(`created_at <= $${values.length}`);
    }
    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceSessionRow>(
      `SELECT * FROM voice.session ${whereClause} ORDER BY created_at ASC`,
      values,
    );
    return result.rows.map(mapSessionRow);
  }

  async findUsageRecordsBySession(
    voiceSessionId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceUsageRowRecord[]> {
    if (!this.isEnabled()) {
      return [];
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<QueryResultRow>(
      `SELECT * FROM voice.usage_record WHERE voice_session_id = $1 ORDER BY created_at ASC`,
      [voiceSessionId],
    );
    return result.rows.map(mapVoiceUsageRow);
  }

  async findUsageRecordById(
    usageId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceUsageRowRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<QueryResultRow>(
      `SELECT * FROM voice.usage_record WHERE usage_id = $1 LIMIT 1`,
      [usageId],
    );
    const row = result.rows[0];
    return row ? mapVoiceUsageRow(row) : null;
  }

  async findUsageRecordByProviderRef(
    providerAccountId: string,
    providerUsageRef: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceUsageRowRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<QueryResultRow>(
      `SELECT * FROM voice.usage_record WHERE provider_account_id = $1 AND provider_usage_ref = $2 LIMIT 1`,
      [providerAccountId, providerUsageRef],
    );
    const row = result.rows[0];
    return row ? mapVoiceUsageRow(row) : null;
  }

  async insertUsageRecord(
    record: {
      usageId?: string;
      providerAccountId: string;
      providerUsageRef?: string | null;
      admissionId?: string | null;
      voiceSessionId?: string | null;
      provider: string;
      model?: string | null;
      modelVersion?: string | null;
      billingUnit: string;
      quantity: number;
      currency: string;
      rateCardId?: string | null;
      rateCardVersion?: number | null;
      estimatedCost?: number | null;
      actualCost?: number | null;
      invoiceRef?: string | null;
      brandId?: string | null;
      usageDate: string;
    },
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceUsageRowRecord> {
    const db = executor ?? this.requireDatabase();
    const usageId = record.usageId ?? randomUUID();

    const insertResult = await db.query<QueryResultRow>(
      `
        INSERT INTO voice.usage_record (
          usage_id, provider_account_id, provider_usage_ref, admission_id,
          voice_session_id, provider, model, model_version, billing_unit,
          quantity, currency, rate_card_id, rate_card_version,
          estimated_cost, actual_cost, invoice_ref, brand_id, usage_date
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18
        )
        ON CONFLICT (provider_account_id, provider_usage_ref) WHERE provider_usage_ref IS NOT NULL
        DO NOTHING
        RETURNING *
      `,
      [
        usageId,
        record.providerAccountId,
        record.providerUsageRef ?? null,
        record.admissionId ?? null,
        record.voiceSessionId ?? null,
        record.provider,
        record.model ?? null,
        record.modelVersion ?? null,
        record.billingUnit,
        record.quantity,
        record.currency,
        record.rateCardId ?? null,
        record.rateCardVersion ?? null,
        record.estimatedCost ?? null,
        record.actualCost ?? null,
        record.invoiceRef ?? null,
        record.brandId ?? null,
        record.usageDate,
      ],
    );

    if (insertResult.rows.length > 0 && insertResult.rows[0]) {
      return mapVoiceUsageRow(insertResult.rows[0]);
    }

    // Dedup hit on conflict - return existing row
    if (record.providerUsageRef) {
      const existing = await this.findUsageRecordByProviderRef(
        record.providerAccountId,
        record.providerUsageRef,
        executor,
      );
      if (existing) {
        return existing;
      }
    }

    throw new Error(
      `Failed to insert or fetch existing voice usage record ${usageId}`,
    );
  }

  async listUsageRecords(
    filter?: {
      voiceSessionId?: string;
      admissionId?: string;
      brandId?: string;
      provider?: string;
      serviceType?: string;
      usageDate?: string;
      windowStart?: string;
      windowEnd?: string;
    },
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceUsageRowRecord[]> {
    if (!this.isEnabled()) {
      return [];
    }
    const conditions: string[] = [];
    const values: unknown[] = [];

    if (filter?.voiceSessionId) {
      values.push(filter.voiceSessionId);
      conditions.push(`voice_session_id = $${values.length}`);
    }
    if (filter?.admissionId) {
      values.push(filter.admissionId);
      conditions.push(`admission_id = $${values.length}`);
    }
    if (filter?.brandId) {
      values.push(filter.brandId);
      conditions.push(`brand_id = $${values.length}`);
    }
    if (filter?.provider) {
      values.push(filter.provider);
      conditions.push(`LOWER(provider) = LOWER($${values.length})`);
    }
    if (filter?.usageDate) {
      values.push(filter.usageDate);
      conditions.push(`usage_date = $${values.length}`);
    }
    if (filter?.windowStart) {
      values.push(filter.windowStart);
      conditions.push(`created_at >= $${values.length}`);
    }
    if (filter?.windowEnd) {
      values.push(filter.windowEnd);
      conditions.push(`created_at <= $${values.length}`);
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const queryStr = `SELECT * FROM voice.usage_record ${whereClause} ORDER BY created_at ASC`;
    const result = await (
      executor ?? this.requireDatabase()
    ).query<QueryResultRow>(queryStr, values);
    return result.rows.map(mapVoiceUsageRow);
  }

  async updateUsageRecordReconciliation(
    usageId: string,
    actualCost: number,
    invoiceRef: string,
    executor?: VoiceQueryExecutor,
  ): Promise<void> {
    if (!this.isEnabled()) {
      return;
    }
    await (executor ?? this.requireDatabase()).query(
      `UPDATE voice.usage_record SET actual_cost = $2, invoice_ref = $3 WHERE usage_id = $1`,
      [usageId, actualCost, invoiceRef],
    );
  }

  async findRateCard(
    rateCardId: string,
    version: number,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceRateCardRowRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<QueryResultRow>(
      `SELECT * FROM voice.rate_card WHERE rate_card_id = $1 AND version = $2 LIMIT 1`,
      [rateCardId, version],
    );
    const row = result.rows[0];
    if (!row) return null;
    return mapVoiceRateCardRow(row);
  }

  async listRateCards(
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceRateCardRowRecord[]> {
    if (!this.isEnabled()) {
      return [];
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<QueryResultRow>(
      `SELECT * FROM voice.rate_card ORDER BY provider ASC, rate_card_id ASC, version ASC`,
    );
    return result.rows.map(mapVoiceRateCardRow);
  }

  async insertRateCard(
    rateCard: {
      rateCardId: string;
      version: number;
      provider: string;
      currency: string;
      taxInclusive: boolean;
      unitPrice: number;
      billingUnit: string;
      effectiveFrom: string;
      effectiveUntil?: string | null;
      roundingRule?: string | null;
      minimumCharge?: number | null;
      conditions?: unknown;
      reconciliationStatus?: string;
    },
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceRateCardRowRecord> {
    const db = executor ?? this.requireDatabase();
    const result = await db.query<QueryResultRow>(
      `
        INSERT INTO voice.rate_card (
          rate_card_id, version, provider, currency, tax_inclusive,
          unit_price, billing_unit, effective_from, effective_until,
          rounding_rule, minimum_charge, conditions, reconciliation_status
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13
        )
        ON CONFLICT (rate_card_id, version) DO NOTHING
        RETURNING *
      `,
      [
        rateCard.rateCardId,
        rateCard.version,
        rateCard.provider,
        rateCard.currency,
        rateCard.taxInclusive,
        rateCard.unitPrice,
        rateCard.billingUnit,
        rateCard.effectiveFrom,
        rateCard.effectiveUntil ?? null,
        rateCard.roundingRule ?? null,
        rateCard.minimumCharge ?? null,
        rateCard.conditions ? JSON.stringify(rateCard.conditions) : null,
        rateCard.reconciliationStatus ?? "published",
      ],
    );

    if (result.rows.length > 0 && result.rows[0]) {
      return mapVoiceRateCardRow(result.rows[0]);
    }
    // Existing rate card on conflict
    const existing = await this.findRateCard(
      rateCard.rateCardId,
      rateCard.version,
      executor,
    );
    if (existing) return existing;
    throw new Error(
      `Failed to insert or fetch existing rate card ${rateCard.rateCardId}#${rateCard.version}`,
    );
  }

  private requireDatabase(): VoiceQueryExecutor {
    if (!this.isEnabled()) {
      throw new Error("DATABASE_URL is not configured");
    }
    return this.databaseService!;
  }
}

function mapVoiceUsageRow(row: QueryResultRow): VoiceUsageRowRecord {
  return {
    usageId: String(row.usage_id),
    providerAccountId: String(row.provider_account_id),
    providerUsageRef: row.provider_usage_ref
      ? String(row.provider_usage_ref)
      : null,
    admissionId: row.admission_id ? String(row.admission_id) : null,
    voiceSessionId: row.voice_session_id ? String(row.voice_session_id) : null,
    provider: String(row.provider),
    model: row.model ? String(row.model) : null,
    modelVersion: row.model_version ? String(row.model_version) : null,
    billingUnit: String(row.billing_unit),
    quantity: Number(row.quantity),
    currency: String(row.currency),
    rateCardId: row.rate_card_id ? String(row.rate_card_id) : null,
    rateCardVersion: row.rate_card_version
      ? Number(row.rate_card_version)
      : null,
    estimatedCost:
      row.estimated_cost !== null && row.estimated_cost !== undefined
        ? Number(row.estimated_cost)
        : null,
    actualCost:
      row.actual_cost !== null && row.actual_cost !== undefined
        ? Number(row.actual_cost)
        : null,
    invoiceRef: row.invoice_ref ? String(row.invoice_ref) : null,
    brandId: row.brand_id ? String(row.brand_id) : null,
    usageDate: String(row.usage_date),
    createdAt: new Date(row.created_at as string | number | Date).toISOString(),
  };
}

function mapVoiceRateCardRow(row: QueryResultRow): VoiceRateCardRowRecord {
  return {
    rateCardId: String(row.rate_card_id),
    version: Number(row.version),
    provider: String(row.provider),
    currency: String(row.currency),
    taxInclusive: Boolean(row.tax_inclusive),
    unitPrice: Number(row.unit_price),
    billingUnit: String(row.billing_unit),
    effectiveFrom: new Date(
      row.effective_from as string | number | Date,
    ).toISOString(),
    effectiveUntil: row.effective_until
      ? new Date(row.effective_until as string | number | Date).toISOString()
      : null,
    roundingRule: row.rounding_rule ? String(row.rounding_rule) : null,
    minimumCharge:
      row.minimum_charge !== null && row.minimum_charge !== undefined
        ? Number(row.minimum_charge)
        : null,
    conditions: row.conditions,
    reconciliationStatus: String(row.reconciliation_status),
    createdAt: new Date(row.created_at as string | number | Date).toISOString(),
  };
}

function mapCallAdmissionRow(row: QueryResultRow): VoiceCallAdmissionRecord {
  return {
    admissionId: String(row.admission_id),
    providerAccountId: String(row.provider_account_id),
    providerCallId: String(row.provider_call_id),
    receivedAt: new Date(
      row.received_at as string | number | Date,
    ).toISOString(),
    lineBindingId: row.line_binding_id ? String(row.line_binding_id) : null,
    brandId: row.brand_id ? String(row.brand_id) : null,
    outcome: row.outcome as "admitted" | "overflow" | "failed",
    reason: row.reason ? String(row.reason) : null,
    voiceSessionId: row.voice_session_id ? String(row.voice_session_id) : null,
    createdAt: new Date(row.created_at as string | number | Date).toISOString(),
  };
}
