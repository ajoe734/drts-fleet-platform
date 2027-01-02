import { isDeepStrictEqual } from "node:util";
import {
  type DurableApplicationEvent,
  type OwnedOrderRecord,
  type PreparedProposal,
  type VoiceOperationReceiptView,
  type VoiceProposalEffect,
  voiceRecordingContinuationEventSchema,
  type VoiceRecordingContinuationEvent,
} from "@drts/contracts";
import { randomUUID } from "node:crypto";
import { Injectable, Logger, Optional } from "@nestjs/common";
import type { PoolClient, QueryResult, QueryResultRow } from "pg";

import { DatabaseService } from "../../common/db";
import { ApiRequestError } from "../../common/api-envelope";
import type { VoiceStatePersistencePort } from "./voice-customer-service-ports";

const VALID_V0147_PROPOSAL_STATUSES = new Set([
  "prepared",
  "presenting",
  "awaiting_confirmation",
  "confirmed",
  "invalidated",
  "expired",
  "consumed",
]);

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
  dialogueSnapshotHistoryUnavailableFloor?: number;
  conversationMode?: string;
  activeConfirmationId?: string | null;
  replyLanguagePreference?: string | null;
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
  taskRef?: string | null;
  operationRef?: string | null;
  effect?: string | null;
  targetResourceType?: string | null;
  targetResourceRef?: string | null;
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
  confirmationMethod: "speech" | "dtmf" | "speech_llm";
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
  proposalId?: string | null;
  confirmationPurpose?: string;
  sourceUtteranceRefs?: string[];
  decision?: string | null;
  playbackGeneration?: number;
  armedAfterPlaybackSeq?: number | null;
};

export type VoiceCallResourceLinkRecord = {
  linkId: string;
  voiceSessionId: string;
  callId: string;
  intentId: string | null;
  resourceType: "order" | "customer_case" | "refund" | "callback" | "operation";
  resourceRef: string;
  ownershipSource: string;
  createdAt: string;
};

export type VoiceProposalRecord = {
  proposalId: string;
  proposalRef: string;
  voiceSessionId: string;
  intentId: string;
  taskRef: string;
  operationRef: string;
  proposalVersion: number;
  effect: string;
  resourceRefs: string[];
  payload: Record<string, unknown>;
  payloadHash: string;
  resourceVersions: Record<string, string>;
  policyVersion: string;
  identityGrantRef: string | null;
  locationEvidenceRefs: string[];
  amountMinor: number | null;
  currency: string | null;
  amountBasis: "fixed" | "estimate" | null;
  authoritativeReadback: string;
  readbackVersion: string;
  confirmationPurpose: string;
  status: string;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
};

export type VoiceIdentityGrantRecord = {
  grantId: string;
  grantRef: string;
  voiceSessionId: string;
  purpose:
    | "booking_access"
    | "case_access"
    | "refund_access"
    | "callback_contact";
  subjectRef: string | null;
  actorRole: "passenger" | "booker" | "delegate" | "callback_recipient";
  contactRef: string | null;
  maskedDestination: string | null;
  verifiedMethod: string;
  accountVerified: boolean;
  allowedResourceRefs: string[];
  expiresAt: string;
  revokedAt: string | null;
  createdAt: string;
};

export type VoiceLocationTaskRecord = {
  locationTaskId: string;
  locationTaskRef: string;
  voiceSessionId: string;
  taskRef: string;
  field: "pickup" | "dropoff";
  resolutionVersion: number;
  resolutionState: string;
  currentClues: Array<{ clue_ref: string; field: string; value: unknown }>;
  rejectedCandidateRefs: string[];
  candidates: Array<Record<string, unknown>>;
  selectedCandidateRef: string | null;
  locationRef: string | null;
  locationKind: string | null;
  resolvedLocation: Record<string, unknown> | null;
  pickupPlan: Record<string, unknown> | null;
  operationalStatus: string;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type VoiceApplicationEventRecord = {
  applicationEventId: string;
  eventRef: string;
  voiceSessionId: string;
  eventSequence: number;
  taskRef: string | null;
  operationRef: string | null;
  handoffRef: string | null;
  resourceVersion: string | null;
  causationRef: string | null;
  eventType: string;
  publicProjection: Record<string, unknown>;
  occurredAt: string;
  createdAt: string;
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

/** Whom a scope row belongs to now. The same row can be given to others. */
export type VoiceScopeOwner = {
  brandId: string;
  operatingUnitId: string | null;
};

export const scopeOwnerOf = (
  scope: Pick<VoiceResourceScopeRecord, "brandId" | "operatingUnitId">,
): VoiceScopeOwner => ({
  brandId: scope.brandId,
  operatingUnitId: scope.operatingUnitId ?? null,
});

export interface VoiceHistoricalOrderScope {
  resourceScopeId: string;
  brandId: string;
  operatingUnitId?: string | null;
  tenantId?: string | null;
}

export function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Extracts the authoritative tenant identifier from a `voice.resource_scope`
 * runtime mapping when present (null for consumer brand scopes without tenant).
 */
export function extractTenantIdFromRuntimeMapping(
  runtimeMapping: Record<string, unknown> | null | undefined,
): string | null {
  return nonEmptyString(runtimeMapping?.tenantId);
}

/** The resource scope an order names itself, or `null` if it names none. */
function orderResourceScopeId(order: OwnedOrderRecord): string | null {
  return (
    nonEmptyString(
      (order as unknown as Record<string, unknown>).resourceScopeId,
    ) ?? nonEmptyString(order.bookingQualification?.resourceScopeId)
  );
}

/**
 * Fails closed unless an order is strictly bound to the voice session's
 * brand, optional operating unit, resource scope, and tenant.
 */
export function isOrderWithinVoiceScope(
  order: OwnedOrderRecord,
  scope: VoiceHistoricalOrderScope,
  resolvedScopeMeta?: {
    scopeId?: string | null;
    brandId?: string | null;
    operatingUnitId?: string | null;
  } | null,
): boolean {
  const sessionBrandId = nonEmptyString(scope.brandId);
  const sessionScopeId = nonEmptyString(scope.resourceScopeId);
  if (!sessionBrandId || !sessionScopeId) {
    return false;
  }

  const sessionTenantId = nonEmptyString(scope.tenantId);
  const orderTenantId = nonEmptyString(order.tenantId);
  if (orderTenantId !== sessionTenantId) {
    return false;
  }

  const rawRecord = order as unknown as Record<string, unknown>;
  const explicitBrandId = nonEmptyString(rawRecord.brandId);
  const explicitOperatingUnitId = nonEmptyString(rawRecord.operatingUnitId);
  const orderScopeId = orderResourceScopeId(order);
  const resolvedScopeId = nonEmptyString(resolvedScopeMeta?.scopeId);
  const resolvedBrandId = nonEmptyString(resolvedScopeMeta?.brandId);
  const resolvedOperatingUnitId = nonEmptyString(
    resolvedScopeMeta?.operatingUnitId,
  );
  const hasResolvedScopeMeta = Boolean(
    resolvedScopeId || resolvedBrandId || resolvedOperatingUnitId,
  );
  const sessionOperatingUnitId = nonEmptyString(scope.operatingUnitId);

  if (explicitBrandId && explicitBrandId !== sessionBrandId) {
    return false;
  }
  if (resolvedBrandId && resolvedBrandId !== sessionBrandId) {
    return false;
  }
  if (resolvedScopeId && resolvedScopeId !== sessionScopeId) {
    return false;
  }
  if (
    explicitOperatingUnitId !== null &&
    explicitOperatingUnitId !== sessionOperatingUnitId
  ) {
    return false;
  }
  if (
    hasResolvedScopeMeta &&
    resolvedOperatingUnitId !== sessionOperatingUnitId
  ) {
    return false;
  }

  if (orderScopeId !== null) {
    return orderScopeId === sessionScopeId;
  }

  return (
    explicitBrandId === sessionBrandId &&
    explicitOperatingUnitId === sessionOperatingUnitId
  );
}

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

type VoiceIntentRow = QueryResultRow & {
  intent_id: string;
  voice_session_id: string;
  action: string;
  current_draft_version: number;
  bound_order_id: string | null;
  status: string;
  task_ref?: string | null;
  operation_ref?: string | null;
  effect?: string | null;
  target_resource_type?: string | null;
  target_resource_ref?: string | null;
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
    ...(row.task_ref !== undefined ? { taskRef: row.task_ref } : {}),
    ...(row.operation_ref !== undefined
      ? { operationRef: row.operation_ref }
      : {}),
    ...(row.effect !== undefined ? { effect: row.effect } : {}),
    ...(row.target_resource_type !== undefined
      ? { targetResourceType: row.target_resource_type }
      : {}),
    ...(row.target_resource_ref !== undefined
      ? { targetResourceRef: row.target_resource_ref }
      : {}),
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
  confirmation_method: "speech" | "dtmf" | "speech_llm";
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
  proposal_id?: string | null;
  confirmation_purpose?: string;
  source_utterance_refs?: unknown;
  decision?: string | null;
  playback_generation?: number;
  armed_after_playback_seq?: string | number | null;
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
    ...(row.proposal_id !== undefined ? { proposalId: row.proposal_id } : {}),
    ...(row.confirmation_purpose !== undefined
      ? { confirmationPurpose: row.confirmation_purpose }
      : {}),
    ...(Array.isArray(row.source_utterance_refs)
      ? {
          sourceUtteranceRefs: row.source_utterance_refs.map((v) => String(v)),
        }
      : {}),
    ...(row.decision !== undefined ? { decision: row.decision } : {}),
    ...(row.playback_generation !== undefined
      ? { playbackGeneration: Number(row.playback_generation) }
      : {}),
    ...(row.armed_after_playback_seq !== undefined
      ? {
          armedAfterPlaybackSeq:
            row.armed_after_playback_seq === null
              ? null
              : Number(row.armed_after_playback_seq),
        }
      : {}),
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
      !events.some(
        (event) =>
          event.kind === "attachment" &&
          isDeepStrictEqual(event.scope, admission.scope) &&
          isDeepStrictEqual(event.payload, admission.payload),
      ) ||
      events.some(
        (event) =>
          event.kind === "closure" &&
          isDeepStrictEqual(event.scope, admission.scope),
      )
    ) {
      return null;
    }
    const resource = await this.findResourceScopeById(session.resourceScopeId);
    if (resource?.brandId !== admission.scope.brandId) return null;
    const legId = await this.findCurrentPbxCarrierLeg(
      session,
      mediaEpoch,
      admission.scope.legId,
    );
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
    )
      return null;
    const result = await this.requireDatabase().query<{ leg_id: string }>(
      `SELECT leg_id FROM voice.call_leg
       WHERE ($1::uuid IS NULL OR leg_id = $1) AND voice_session_id = $2
         AND provider_account_id = $3 AND provider_leg_id = $4 AND media_epoch = $5
         AND leg_role = 'inbound_carrier' AND ended_at IS NULL`,
      [
        attachedLegId ?? null,
        session.voiceSessionId,
        session.providerAccountId,
        session.providerCallId,
        mediaEpoch,
      ],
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
   * transaction. Supports multiple tasks/orders per call by keying off
   * `operationRef` / `taskRef` rather than limiting a session to one intent. */
  async promoteQualifiedDialogueDraft(input: {
    session: VoiceSessionRecord;
    sourceSnapshotId: string;
    contactRevision: number;
    canonicalSnapshot: Record<string, unknown>;
    snapshotHash: string;
    slots: unknown;
    signal: AbortSignal;
    taskRef?: string;
    operationRef?: string;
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

      const taskRef = input.taskRef ?? `task_${input.sourceSnapshotId}`;
      const operationRef = input.operationRef ?? `op_create_${taskRef}`;
      const intent = await this.createOrGetTaskIntent(
        {
          voiceSessionId: current.voiceSessionId,
          taskRef,
          operationRef,
          action: "create_owned_order",
          effect: "create_booking",
        },
        tx,
      );
      if (intent.boundOrderId)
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

  async createOrGetTaskIntent(
    input: {
      voiceSessionId: string;
      taskRef: string;
      operationRef: string;
      action: string;
      effect: string;
      targetResourceType?: string | null;
      targetResourceRef?: string | null;
    },
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceIntentRecord> {
    const db = executor ?? this.requireDatabase();
    const existing = await this.findIntentByOperationRef(
      input.voiceSessionId,
      input.operationRef,
      db,
    );
    if (existing) return existing;
    const inserted = await db.query<VoiceIntentRow>(
      `INSERT INTO voice.intent (
         voice_session_id, action, task_ref, operation_ref, effect,
         target_resource_type, target_resource_ref, status
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (voice_session_id, operation_ref)
         WHERE operation_ref IS NOT NULL
       DO UPDATE SET updated_at = now()
       RETURNING *`,
      [
        input.voiceSessionId,
        input.action,
        input.taskRef,
        input.operationRef,
        input.effect,
        input.targetResourceType ?? null,
        input.targetResourceRef ?? null,
        input.effect === "create_booking" ? "drafting" : "collecting",
      ],
    );
    return mapIntentRow(inserted.rows[0]!);
  }

  async listSessionIntents(
    voiceSessionId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceIntentRecord[]> {
    if (!this.isEnabled()) {
      return [];
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceIntentRow>(
      `SELECT * FROM voice.intent
       WHERE voice_session_id = $1
       ORDER BY updated_at DESC, created_at DESC${executor ? " FOR SHARE" : ""}`,
      [voiceSessionId],
    );
    return result.rows.map(mapIntentRow);
  }

  async findIntentByOperationRef(
    voiceSessionId: string,
    operationRef: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceIntentRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceIntentRow>(
      `SELECT * FROM voice.intent
       WHERE voice_session_id = $1 AND operation_ref = $2
       LIMIT 1`,
      [voiceSessionId, operationRef],
    );
    const row = result.rows[0];
    return row ? mapIntentRow(row) : null;
  }

  async findActiveSessionConfirmation(
    voiceSessionId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceConfirmationRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceConfirmationRow>(
      `SELECT * FROM voice.confirmation
       WHERE voice_session_id = $1
         AND state IN ('readback_playing', 'awaiting_answer', 'accepted')
       ORDER BY created_at DESC
       LIMIT 1`,
      [voiceSessionId],
    );
    const row = result.rows[0];
    return row ? mapConfirmationRow(row) : null;
  }

  // Read the last slot first. A later presentation, even one without an
  // answer, supersedes the caller's earlier decision. Called under the
  // session lock shared with present, respond and proposal replacement.
  async findDeclinedBooking(
    session: VoiceSessionRecord,
    tx: VoiceQueryExecutor,
  ): Promise<VoiceProposalRecord | null> {
    const { rows } = await tx.query(
      `SELECT p.* FROM (
         SELECT * FROM voice.confirmation
         WHERE voice_session_id = $1 ORDER BY created_at DESC LIMIT 1
       ) c
       JOIN voice.proposal p ON p.proposal_id = c.proposal_id
         AND p.voice_session_id = c.voice_session_id AND p.intent_id = c.intent_id
         AND p.effect = c.action AND p.confirmation_purpose = c.confirmation_purpose
         AND p.payload_hash = c.snapshot_hash
       WHERE c.lease_epoch = $2 AND c.state = 'invalidated'
         AND c.decision IN ('reject', 'correct') AND c.armed_after_playback_seq IS NOT NULL
         AND c.confirmed_at IS NULL AND c.consumed_command_id IS NULL
         AND p.effect = 'create_booking' AND p.confirmation_purpose = 'create_booking'`,
      [session.voiceSessionId, session.leaseEpoch],
    );
    return rows[0] ? mapProposalRow(rows[0]) : null;
  }

  async upsertCallResourceLink(
    input: {
      voiceSessionId: string;
      callId: string;
      intentId?: string | null;
      resourceType: VoiceCallResourceLinkRecord["resourceType"];
      resourceRef: string;
      ownershipSource?: string;
    },
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceCallResourceLinkRecord> {
    const db = executor ?? this.requireDatabase();
    const res = await db.query<QueryResultRow>(
      `INSERT INTO voice.call_resource_link (
         voice_session_id, call_id, intent_id, resource_type, resource_ref, ownership_source
       ) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (voice_session_id, resource_type, resource_ref) DO UPDATE SET
         intent_id = COALESCE(voice.call_resource_link.intent_id, EXCLUDED.intent_id)
       RETURNING *`,
      [
        input.voiceSessionId,
        input.callId,
        input.intentId ?? null,
        input.resourceType,
        input.resourceRef,
        input.ownershipSource ?? "receipt_bound",
      ],
    );
    const row = res.rows[0]!;
    return {
      linkId: String(row.link_id),
      voiceSessionId: String(row.voice_session_id),
      callId: String(row.call_id),
      intentId: row.intent_id ? String(row.intent_id) : null,
      resourceType:
        row.resource_type as VoiceCallResourceLinkRecord["resourceType"],
      resourceRef: String(row.resource_ref),
      ownershipSource: String(row.ownership_source),
      createdAt: new Date(
        row.created_at as string | number | Date,
      ).toISOString(),
    };
  }

  async listCallResourceLinks(
    voiceSessionId: string,
    resourceType?: VoiceCallResourceLinkRecord["resourceType"],
    executor?: VoiceQueryExecutor,
    // A caller can also supply a read-only snapshot for recording readback.
    forShare = false,
  ): Promise<VoiceCallResourceLinkRecord[]> {
    if (!this.isEnabled()) {
      return [];
    }
    const db = executor ?? this.requireDatabase();
    const res = resourceType
      ? await db.query<QueryResultRow>(
          `SELECT * FROM voice.call_resource_link
           WHERE voice_session_id = $1 AND resource_type = $2
           ORDER BY created_at DESC${forShare ? " FOR SHARE" : ""}`,
          [voiceSessionId, resourceType],
        )
      : await db.query<QueryResultRow>(
          `SELECT * FROM voice.call_resource_link
           WHERE voice_session_id = $1
           ORDER BY created_at DESC${forShare ? " FOR SHARE" : ""}`,
          [voiceSessionId],
        );
    return res.rows.map((row) => ({
      linkId: String(row.link_id),
      voiceSessionId: String(row.voice_session_id),
      callId: String(row.call_id),
      intentId: row.intent_id ? String(row.intent_id) : null,
      resourceType:
        row.resource_type as VoiceCallResourceLinkRecord["resourceType"],
      resourceRef: String(row.resource_ref),
      ownershipSource: String(row.ownership_source),
      createdAt: new Date(
        row.created_at as string | number | Date,
      ).toISOString(),
    }));
  }

  async createProposal(
    input: {
      proposalRef: string;
      voiceSessionId: string;
      intentId: string;
      taskRef: string;
      operationRef: string;
      proposalVersion: number;
      effect: string;
      resourceRefs: string[];
      payload: Record<string, unknown>;
      payloadHash: string;
      resourceVersions: Record<string, string>;
      policyVersion: string;
      identityGrantRef?: string | null;
      locationEvidenceRefs: string[];
      amountMinor?: number | null;
      currency?: string | null;
      amountBasis?: "fixed" | "estimate" | null;
      authoritativeReadback: string;
      readbackVersion: string;
      confirmationPurpose: string;
      expiresAt: string;
    },
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceProposalRecord> {
    const db = executor ?? this.requireDatabase();
    const res = await db.query<QueryResultRow>(
      `INSERT INTO voice.proposal (
         proposal_ref, voice_session_id, intent_id, task_ref, operation_ref,
         proposal_version, effect, resource_refs, payload, payload_hash,
         resource_versions, policy_version, identity_grant_ref, location_evidence_refs,
         amount_minor, currency, amount_basis, authoritative_readback,
         readback_version, confirmation_purpose, status, expires_at
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11::jsonb,$12,$13,$14::jsonb,$15,$16,$17,$18,$19,$20,'prepared',$21
       )
       ON CONFLICT (proposal_ref) DO NOTHING
       RETURNING *`,
      [
        input.proposalRef,
        input.voiceSessionId,
        input.intentId,
        input.taskRef,
        input.operationRef,
        input.proposalVersion,
        input.effect,
        JSON.stringify(input.resourceRefs),
        JSON.stringify(input.payload),
        input.payloadHash,
        JSON.stringify(input.resourceVersions),
        input.policyVersion,
        input.identityGrantRef ?? null,
        JSON.stringify(input.locationEvidenceRefs),
        input.amountMinor ?? null,
        input.currency ?? null,
        input.amountBasis ?? null,
        input.authoritativeReadback,
        input.readbackVersion,
        input.confirmationPurpose,
        input.expiresAt,
      ],
    );
    if (res.rows[0]) return mapProposalRow(res.rows[0]);
    const existing = await this.findProposalByRef(input.proposalRef, db);
    if (!existing) {
      throw new Error(
        `Proposal conflict readback failed: ${input.proposalRef}`,
      );
    }
    return existing;
  }

  async findProposalByRef(
    proposalRef: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceProposalRecord | null> {
    if (!this.isEnabled()) return null;
    const res = await (
      executor ?? this.requireDatabase()
    ).query<QueryResultRow>(
      `SELECT * FROM voice.proposal WHERE proposal_ref = $1 LIMIT 1`,
      [proposalRef],
    );
    return res.rows[0] ? mapProposalRow(res.rows[0]) : null;
  }

  async findActiveProposal(
    voiceSessionId: string,
    proposalRef: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceProposalRecord | null> {
    if (!this.isEnabled()) return null;
    const res = await (
      executor ?? this.requireDatabase()
    ).query<QueryResultRow>(
      `SELECT * FROM voice.proposal
       WHERE voice_session_id = $1
         AND proposal_ref = $2
         AND status IN ('prepared', 'presenting', 'awaiting_confirmation', 'confirmed')
         AND expires_at > now()
       LIMIT 1`,
      [voiceSessionId, proposalRef],
    );
    return res.rows[0] ? mapProposalRow(res.rows[0]) : null;
  }

  async invalidateProposalsForTask(
    voiceSessionId: string,
    taskRef: string,
    executor?: VoiceQueryExecutor,
  ): Promise<void> {
    await this.invalidateProposalsForTaskCount(
      voiceSessionId,
      taskRef,
      executor,
    );
  }

  async invalidateProposalsForTaskCount(
    voiceSessionId: string,
    taskRef: string,
    executor?: VoiceQueryExecutor,
  ): Promise<number> {
    if (!this.isEnabled()) return 0;
    const res = await (executor ?? this.requireDatabase()).query<{
      proposal_id: string;
    }>(
      `UPDATE voice.proposal
       SET status = 'invalidated', updated_at = now()
       WHERE voice_session_id = $1 AND task_ref = $2
         AND status IN ('prepared', 'presenting', 'awaiting_confirmation')
       RETURNING proposal_id`,
      [voiceSessionId, taskRef],
    );
    return res.rows.length;
  }

  async findOperationReceiptByExecutionRef(
    voiceSessionId: string,
    executionRef: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceOperationReceiptView | null> {
    if (!this.isEnabled()) return null;
    const res = await (
      executor ?? this.requireDatabase()
    ).query<QueryResultRow>(
      `SELECT i.intent_id, i.task_ref, i.operation_ref, i.action, i.effect,
              i.target_resource_type, i.target_resource_ref, i.bound_order_id,
              i.status AS intent_status, i.updated_at AS intent_updated_at,
              r.command_id, r.brand_id, r.call_id, r.status AS receipt_status,
              r.order_id, r.result_version, r.error_code, r.updated_at AS receipt_updated_at
       FROM voice.intent AS i
       LEFT JOIN voice.command_receipt AS r
         ON r.intent_id = i.intent_id
       WHERE i.voice_session_id = $1 AND i.operation_ref = $2
       ORDER BY r.updated_at DESC NULLS LAST
       LIMIT 1`,
      [voiceSessionId, executionRef],
    );
    return res.rows[0] ? mapOperationReceiptRow(res.rows[0]) : null;
  }

  async findOperationReceiptByActionKey(
    actionKey: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceOperationReceiptView | null> {
    if (!this.isEnabled()) return null;
    const parts = actionKey.split(":");
    const res =
      parts.length === 4
        ? await (executor ?? this.requireDatabase()).query<QueryResultRow>(
            `SELECT i.intent_id, i.task_ref, i.operation_ref, i.action, i.effect,
                    i.target_resource_type, i.target_resource_ref, i.bound_order_id,
                    i.status AS intent_status, i.updated_at AS intent_updated_at,
                    r.command_id, r.brand_id, r.call_id, r.status AS receipt_status,
                    r.order_id, r.result_version, r.error_code, r.updated_at AS receipt_updated_at
             FROM voice.command_receipt AS r
             JOIN voice.intent AS i ON i.intent_id = r.intent_id
             WHERE r.brand_id = $1 AND r.call_id = $2
               AND r.intent_id::text = $3 AND r.action = $4
             LIMIT 1`,
            [parts[0], parts[1], parts[2], parts[3]],
          )
        : await (executor ?? this.requireDatabase()).query<QueryResultRow>(
            `SELECT i.intent_id, i.task_ref, i.operation_ref, i.action, i.effect,
                    i.target_resource_type, i.target_resource_ref, i.bound_order_id,
                    i.status AS intent_status, i.updated_at AS intent_updated_at,
                    r.command_id, r.brand_id, r.call_id, r.status AS receipt_status,
                    r.order_id, r.result_version, r.error_code, r.updated_at AS receipt_updated_at
             FROM voice.intent AS i
             LEFT JOIN voice.command_receipt AS r ON r.intent_id = i.intent_id
             WHERE r.command_id::text = $1 OR i.operation_ref = $1
             ORDER BY r.updated_at DESC NULLS LAST
             LIMIT 1`,
            [actionKey],
          );
    return res.rows[0] ? mapOperationReceiptRow(res.rows[0]) : null;
  }

  async updateProposalStatus(
    proposalId: string,
    status: string,
    executor?: VoiceQueryExecutor,
  ): Promise<void> {
    if (!VALID_V0147_PROPOSAL_STATUSES.has(status)) {
      throw new ApiRequestError(
        400,
        "INVALID_PROPOSAL_STATUS",
        `Unsupported voice.proposal status '${status}'; allowed values are ${[...VALID_V0147_PROPOSAL_STATUSES].join(", ")}.`,
      );
    }
    if (!this.isEnabled()) return;
    await (executor ?? this.requireDatabase()).query(
      `UPDATE voice.proposal SET status = $2, updated_at = now() WHERE proposal_id = $1`,
      [proposalId, status],
    );
  }

  async createIdentityGrant(
    input: Omit<
      VoiceIdentityGrantRecord,
      "grantId" | "createdAt" | "revokedAt"
    >,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceIdentityGrantRecord> {
    const db = executor ?? this.requireDatabase();
    const res = await db.query<QueryResultRow>(
      `INSERT INTO voice.identity_grant (
         grant_ref, voice_session_id, purpose, subject_ref, actor_role,
         contact_ref, masked_destination, verified_method, account_verified,
         allowed_resource_refs, expires_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)
       RETURNING *`,
      [
        input.grantRef,
        input.voiceSessionId,
        input.purpose,
        input.subjectRef,
        input.actorRole,
        input.contactRef,
        input.maskedDestination,
        input.verifiedMethod,
        input.accountVerified,
        JSON.stringify(input.allowedResourceRefs),
        input.expiresAt,
      ],
    );
    return mapIdentityGrantRow(res.rows[0]!);
  }

  async listActiveIdentityGrants(
    voiceSessionId: string,
    purpose?: VoiceIdentityGrantRecord["purpose"],
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceIdentityGrantRecord[]> {
    if (!this.isEnabled()) return [];
    const db = executor ?? this.requireDatabase();
    const res = purpose
      ? await db.query<QueryResultRow>(
          `SELECT * FROM voice.identity_grant
           WHERE voice_session_id = $1 AND purpose = $2
             AND revoked_at IS NULL AND expires_at > now()
           ORDER BY created_at DESC${executor ? " FOR SHARE" : ""}`,
          [voiceSessionId, purpose],
        )
      : await db.query<QueryResultRow>(
          `SELECT * FROM voice.identity_grant
           WHERE voice_session_id = $1
             AND revoked_at IS NULL AND expires_at > now()
           ORDER BY created_at DESC${executor ? " FOR SHARE" : ""}`,
          [voiceSessionId],
        );
    return this.keepGrantsInSessionScope(
      voiceSessionId,
      res.rows.map(mapIdentityGrantRow),
      executor,
    );
  }

  /**
   * Removes the orders that a grant may not open in the call's current scope,
   * and the grants that are left without any. All readers of booking and
   * refund grants pass through here, so none can rely on the stored list alone.
   *
   * `voice.identity_grant` does not store the scope it was issued for. At issue
   * every order in it belonged to that scope, so an order that names its scope
   * proves it. An order known only by brand and operating unit does not, because
   * a revoked scope can be replaced by another one for the same pair. Only one
   * scope per pair is active at a time, so it is accepted when the current scope
   * has not changed since the grant was issued. Otherwise the caller has to be
   * verified again.
   */
  private async keepGrantsInSessionScope(
    voiceSessionId: string,
    grants: VoiceIdentityGrantRecord[],
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceIdentityGrantRecord[]> {
    const opensOrders = (grant: VoiceIdentityGrantRecord) =>
      (grant.purpose === "booking_access" ||
        grant.purpose === "refund_access") &&
      grant.allowedResourceRefs.length > 0;
    const forOrders = grants.filter(opensOrders);
    if (forOrders.length === 0) return grants;

    const inScope = await this.findOrdersInSessionScope(
      voiceSessionId,
      forOrders.flatMap((grant) => grant.allowedResourceRefs),
      executor,
    );
    const namesScope = (orderId: string) =>
      orderResourceScopeId(inScope.get(orderId)!) !== null;
    const sinceScopeChange = new Set<string>();
    if (![...inScope.keys()].every(namesScope)) {
      const { rows } = await (
        executor ?? this.requireDatabase()
      ).query<QueryResultRow>(
        `SELECT g.grant_id FROM voice.identity_grant g
         JOIN voice.session s ON s.voice_session_id = g.voice_session_id
         JOIN voice.resource_scope r ON r.scope_id = s.resource_scope_id
         WHERE g.grant_id = ANY($1::uuid[]) AND r.updated_at <= g.created_at`,
        [forOrders.map((grant) => grant.grantId)],
      );
      for (const row of rows) sinceScopeChange.add(String(row.grant_id));
    }

    return grants.flatMap((grant) => {
      if (!opensOrders(grant)) return [grant];
      const allowedResourceRefs = grant.allowedResourceRefs.filter(
        (ref) =>
          inScope.has(ref) &&
          (namesScope(ref) || sinceScopeChange.has(grant.grantId)),
      );
      return allowedResourceRefs.length > 0
        ? [{ ...grant, allowedResourceRefs }]
        : [];
    });
  }

  /**
   * The given orders that provably belong to the call's current resource scope,
   * by the stored order and scope rows. None does while the scope is not active.
   *
   * A scope row can be given to another brand, operating unit or tenant under
   * the same id. So its id proves nothing, nor does the time of its last change.
   * The order has to state the brand and operating unit it was made for, also
   * when it had no operating unit. Its receipt can state the brand instead.
   *
   * In a transaction the scope stays locked against changes until commit. The
   * order row is not locked here: it is the last lock of the fixed order (SD
   * §7.1), and the commit compares the order version under that lock.
   */
  async findOrdersInSessionScope(
    voiceSessionId: string,
    orderIds: readonly string[],
    executor?: VoiceQueryExecutor,
  ): Promise<Map<string, OwnedOrderRecord>> {
    const inScope = new Map<string, OwnedOrderRecord>();
    if (!this.isEnabled() || orderIds.length === 0) return inScope;
    const db = executor ?? this.requireDatabase();
    const scopes = await db.query<VoiceResourceScopeRow>(
      `SELECT r.* FROM voice.session s
       JOIN voice.resource_scope r ON r.scope_id = s.resource_scope_id
       WHERE s.voice_session_id = $1 AND r.status = 'active'${
         executor ? " FOR SHARE OF r" : ""
       }`,
      [voiceSessionId],
    );
    if (!scopes.rows[0]) return inScope;
    const row = mapResourceScopeRow(scopes.rows[0]);
    const scope: VoiceHistoricalOrderScope = {
      resourceScopeId: row.scopeId,
      brandId: row.brandId,
      operatingUnitId: row.operatingUnitId,
      tenantId: extractTenantIdFromRuntimeMapping(row.runtimeMapping),
    };
    const orders = await db.query<
      QueryResultRow & {
        record: OwnedOrderRecord;
        receipt_brand_id: string | null;
      }
    >(
      `SELECT o.order_id, o.record, c.brand_id AS receipt_brand_id
       FROM ops.phase1_owned_orders o
       LEFT JOIN voice.command_receipt c ON c.order_id = o.order_id
         AND c.command_id = CASE
           WHEN o.record->>'commandId' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
           THEN (o.record->>'commandId')::uuid END
       WHERE o.order_id = ANY($1)`,
      [[...new Set(orderIds)]],
    );
    for (const { order_id, record, receipt_brand_id } of orders.rows) {
      const own = record as unknown as Record<string, unknown>;
      const brandId = nonEmptyString(own.brandId) ?? receipt_brand_id;
      if (
        isOrderWithinVoiceScope(record, scope) &&
        brandId === scope.brandId &&
        own.operatingUnitId !== undefined &&
        nonEmptyString(own.operatingUnitId) ===
          nonEmptyString(scope.operatingUnitId)
      )
        inScope.set(String(order_id), record);
    }
    return inScope;
  }

  async findLocationTaskByRef(
    locationTaskRef: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceLocationTaskRecord | null> {
    if (!this.isEnabled()) return null;
    const res = await (
      executor ?? this.requireDatabase()
    ).query<QueryResultRow>(
      `SELECT * FROM voice.location_task WHERE location_task_ref = $1 LIMIT 1`,
      [locationTaskRef],
    );
    return res.rows[0] ? mapLocationTaskRow(res.rows[0]) : null;
  }

  /** Returns the resolved location evidence for `locationRef`, enriched with
   * the server's own `pickup_plan`/`operational_status` columns so callers
   * (VOICE-R03-QUALIFICATION-REQUALIFY-20261210) can refuse a `needs_input`/
   * `ineligible` location before it reaches `prepare_booking`/
   * `prepare_booking_change`, and can validate a caller-stated
   * `pickup_point_ref` against the server's own pickup-plan selection
   * instead of trusting the caller's ref blind. `operationalStatus`/
   * `pickupPlan` are additive fields alongside the existing resolved
   * address payload; callers that only read `.address` are unaffected. */
  async findResolvedLocationByRef(
    voiceSessionId: string,
    locationRef: string,
    executor?: VoiceQueryExecutor,
  ): Promise<Record<string, unknown> | null> {
    if (!this.isEnabled()) return null;
    const res = await (executor ?? this.requireDatabase()).query<{
      resolved_location: Record<string, unknown> | null;
      pickup_plan: Record<string, unknown> | null;
      operational_status: string | null;
      expires_at: string | Date | null;
    }>(
      `SELECT resolved_location, pickup_plan, operational_status, expires_at
       FROM voice.location_task
       WHERE voice_session_id = $1 AND location_ref = $2
       LIMIT 1`,
      [voiceSessionId, locationRef],
    );
    const row = res.rows[0];
    if (!row?.resolved_location || row.operational_status !== "eligible")
      return null;
    if (
      !row.expires_at ||
      !Number.isFinite(Date.parse(String(row.expires_at))) ||
      Date.parse(String(row.expires_at)) <= Date.now()
    ) {
      return null;
    }
    return {
      ...row.resolved_location,
      pickupPlan: row.pickup_plan ?? null,
      operationalStatus: row.operational_status ?? null,
    };
  }

  async findResolvedPickupByPointRef(
    voiceSessionId: string,
    pickupPointRef: string,
    executor?: VoiceQueryExecutor,
  ): Promise<Record<string, unknown> | null> {
    if (!this.isEnabled()) return null;
    const result = await (executor ?? this.requireDatabase()).query<{
      location_ref: string;
    }>(
      `SELECT location_ref FROM voice.location_task
       WHERE voice_session_id = $1 AND field = 'pickup'
         AND pickup_plan->>'pickupPointRef' = $2
         AND operational_status = 'eligible' AND expires_at > now()
       ORDER BY updated_at DESC LIMIT 1`,
      [voiceSessionId, pickupPointRef],
    );
    return result.rows[0]
      ? this.findResolvedLocationByRef(
          voiceSessionId,
          result.rows[0].location_ref,
          executor,
        )
      : null;
  }

  async bindIntentResource(
    input: {
      intentId: string;
      boundOrderId?: string | null;
      targetResourceRef?: string | null;
      status?: string;
      expectedUnboundStatus?: "drafting" | "collecting";
    },
    executor?: VoiceQueryExecutor,
  ): Promise<void> {
    if (!this.isEnabled()) return;
    const result = await (executor ?? this.requireDatabase()).query(
      `UPDATE voice.intent
       SET bound_order_id = COALESCE($2, bound_order_id),
           target_resource_ref = COALESCE($3, target_resource_ref),
           status = COALESCE($4, status),
           updated_at = now()
       WHERE intent_id = $1
         AND ($5::text IS NULL OR (status = $5 AND bound_order_id IS NULL))`,
      [
        input.intentId,
        input.boundOrderId ?? null,
        input.targetResourceRef ?? null,
        input.status ?? "committed",
        input.expectedUnboundStatus ?? null,
      ],
    );
    if (input.expectedUnboundStatus && result.rowCount !== 1)
      throw new Error("Voice intent no longer unbound at expected status");
  }

  async upsertLocationTask(
    input: {
      locationTaskRef: string;
      voiceSessionId: string;
      taskRef: string;
      field: "pickup" | "dropoff";
      expectedVersion?: number;
      resolutionState: string;
      currentClues: Array<{ clue_ref: string; field: string; value: unknown }>;
      rejectedCandidateRefs: string[];
      candidates: Array<Record<string, unknown>>;
      selectedCandidateRef: string | null;
      locationRef: string | null;
      locationKind: string | null;
      resolvedLocation: Record<string, unknown> | null;
      pickupPlan: Record<string, unknown> | null;
      operationalStatus: string;
      expiresAt: string | null;
    },
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceLocationTaskRecord | null> {
    const db = executor ?? this.requireDatabase();
    if (input.expectedVersion !== undefined) {
      const updated = await db.query<QueryResultRow>(
        `UPDATE voice.location_task
         SET resolution_version = resolution_version + 1,
             resolution_state = $3,
             current_clues = $4::jsonb,
             rejected_candidate_refs = $5::jsonb,
             candidates = $6::jsonb,
             selected_candidate_ref = $7,
             location_ref = $8,
             location_kind = $9,
             resolved_location = $10::jsonb,
             pickup_plan = $11::jsonb,
             operational_status = $12,
             expires_at = $13,
             updated_at = now()
         WHERE location_task_ref = $1
           AND resolution_version = $2
           AND voice_session_id = $14
         RETURNING *`,
        [
          input.locationTaskRef,
          input.expectedVersion,
          input.resolutionState,
          JSON.stringify(input.currentClues),
          JSON.stringify(input.rejectedCandidateRefs),
          JSON.stringify(input.candidates),
          input.selectedCandidateRef,
          input.locationRef,
          input.locationKind,
          input.resolvedLocation
            ? JSON.stringify(input.resolvedLocation)
            : null,
          input.pickupPlan ? JSON.stringify(input.pickupPlan) : null,
          input.operationalStatus,
          input.expiresAt,
          input.voiceSessionId,
        ],
      );
      return updated.rows[0] ? mapLocationTaskRow(updated.rows[0]) : null;
    }
    const inserted = await db.query<QueryResultRow>(
      `INSERT INTO voice.location_task (
         location_task_ref, voice_session_id, task_ref, field,
         resolution_version, resolution_state, current_clues,
         rejected_candidate_refs, candidates, selected_candidate_ref,
         location_ref, location_kind, resolved_location, pickup_plan,
         operational_status, expires_at
       ) VALUES (
         $1,$2,$3,$4,1,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9,$10,$11,$12::jsonb,$13::jsonb,$14,$15
       )
       ON CONFLICT (voice_session_id, task_ref, field) DO UPDATE SET
         resolution_version = voice.location_task.resolution_version + 1,
         resolution_state = EXCLUDED.resolution_state,
         current_clues = EXCLUDED.current_clues,
         rejected_candidate_refs = EXCLUDED.rejected_candidate_refs,
         candidates = EXCLUDED.candidates,
         selected_candidate_ref = EXCLUDED.selected_candidate_ref,
         location_ref = EXCLUDED.location_ref,
         location_kind = EXCLUDED.location_kind,
         resolved_location = EXCLUDED.resolved_location,
         pickup_plan = EXCLUDED.pickup_plan,
         operational_status = EXCLUDED.operational_status,
         expires_at = EXCLUDED.expires_at,
         updated_at = now()
       RETURNING *`,
      [
        input.locationTaskRef,
        input.voiceSessionId,
        input.taskRef,
        input.field,
        input.resolutionState,
        JSON.stringify(input.currentClues),
        JSON.stringify(input.rejectedCandidateRefs),
        JSON.stringify(input.candidates),
        input.selectedCandidateRef,
        input.locationRef,
        input.locationKind,
        input.resolvedLocation ? JSON.stringify(input.resolvedLocation) : null,
        input.pickupPlan ? JSON.stringify(input.pickupPlan) : null,
        input.operationalStatus,
        input.expiresAt,
      ],
    );
    return inserted.rows[0] ? mapLocationTaskRow(inserted.rows[0]) : null;
  }

  async appendApplicationEvent(
    input: {
      eventRef: string;
      voiceSessionId: string;
      taskRef?: string | null;
      operationRef?: string | null;
      handoffRef?: string | null;
      resourceVersion?: string | null;
      causationRef?: string | null;
      eventType: string;
      publicProjection: Record<string, unknown>;
      occurredAt: string;
    },
    executor?: VoiceQueryExecutor,
    // Run after waiting for the session lock, before allocating the next
    // sequence. The event itself remains plain serializable data.
    verifyUnderSessionLock?: (tx: VoiceQueryExecutor) => Promise<void>,
  ): Promise<VoiceApplicationEventRecord> {
    const run = async (
      exec: VoiceQueryExecutor,
    ): Promise<VoiceApplicationEventRecord> => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await exec.query(
          `SELECT voice_session_id FROM voice.session WHERE voice_session_id = $1 FOR UPDATE`,
          [input.voiceSessionId],
        );
        await verifyUnderSessionLock?.(exec);
        try {
          const res = await exec.query<QueryResultRow>(
            `INSERT INTO voice.application_event (
               event_ref, voice_session_id, event_sequence, task_ref, operation_ref,
               handoff_ref, resource_version, causation_ref, event_type,
               public_projection, occurred_at
             )
             SELECT
               $1, $2, COALESCE(MAX(event_sequence), 0) + 1, $3, $4, $5, $6, $7, $8, $9::jsonb, $10
             FROM voice.application_event
             WHERE voice_session_id = $2
             ON CONFLICT (event_ref) DO NOTHING
             RETURNING *`,
            [
              input.eventRef,
              input.voiceSessionId,
              input.taskRef ?? null,
              input.operationRef ?? null,
              input.handoffRef ?? null,
              input.resourceVersion ?? null,
              input.causationRef ?? null,
              input.eventType,
              JSON.stringify(input.publicProjection),
              input.occurredAt,
            ],
          );
          if (res.rows[0]) return mapApplicationEventRow(res.rows[0]);
          const existing = await exec.query<QueryResultRow>(
            `SELECT * FROM voice.application_event WHERE event_ref = $1 LIMIT 1`,
            [input.eventRef],
          );
          if (existing.rows[0]) return mapApplicationEventRow(existing.rows[0]);
        } catch (err) {
          const code = (err as { code?: string } | null)?.code;
          if (code === "23505" && attempt < 2) continue;
          throw err;
        }
      }
      throw new Error(
        `Failed to append application event after retries: ${input.eventRef}`,
      );
    };
    return executor ? run(executor) : this.withTransaction((tx) => run(tx));
  }

  async listApplicationEvents(
    voiceSessionId: string,
    afterSequence = 0,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceApplicationEventRecord[]> {
    if (!this.isEnabled()) return [];
    const res = await (
      executor ?? this.requireDatabase()
    ).query<QueryResultRow>(
      `SELECT * FROM voice.application_event
       WHERE voice_session_id = $1 AND event_sequence > $2
       ORDER BY event_sequence ASC`,
      [voiceSessionId, afterSequence],
    );
    return res.rows.map(mapApplicationEventRow);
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

  async findConsumedProposalConfirmation(
    voiceSessionId: string,
    proposalId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<VoiceConfirmationRecord | null> {
    const result = await (
      executor ?? this.requireDatabase()
    ).query<VoiceConfirmationRow>(
      `SELECT * FROM voice.confirmation
       WHERE voice_session_id = $1 AND proposal_id = $2 AND state = 'consumed'
       ORDER BY created_at DESC LIMIT 1`,
      [voiceSessionId, proposalId],
    );
    return result.rows[0] ? mapConfirmationRow(result.rows[0]) : null;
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
        LIMIT 1${executor ? " FOR SHARE" : ""}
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

function mapProposalRow(row: QueryResultRow): VoiceProposalRecord {
  return {
    proposalId: String(row.proposal_id),
    proposalRef: String(row.proposal_ref),
    voiceSessionId: String(row.voice_session_id),
    intentId: String(row.intent_id),
    taskRef: String(row.task_ref),
    operationRef: String(row.operation_ref),
    proposalVersion: Number(row.proposal_version),
    effect: String(row.effect),
    resourceRefs: Array.isArray(row.resource_refs)
      ? row.resource_refs.map((v) => String(v))
      : [],
    payload:
      row.payload &&
      typeof row.payload === "object" &&
      !Array.isArray(row.payload)
        ? (row.payload as Record<string, unknown>)
        : {},
    payloadHash: String(row.payload_hash),
    resourceVersions:
      row.resource_versions &&
      typeof row.resource_versions === "object" &&
      !Array.isArray(row.resource_versions)
        ? (row.resource_versions as Record<string, string>)
        : {},
    policyVersion: String(row.policy_version),
    identityGrantRef: row.identity_grant_ref
      ? String(row.identity_grant_ref)
      : null,
    locationEvidenceRefs: Array.isArray(row.location_evidence_refs)
      ? row.location_evidence_refs.map((v) => String(v))
      : [],
    amountMinor:
      row.amount_minor !== null && row.amount_minor !== undefined
        ? Number(row.amount_minor)
        : null,
    currency: row.currency ? String(row.currency) : null,
    amountBasis: row.amount_basis
      ? (String(row.amount_basis) as "fixed" | "estimate")
      : null,
    authoritativeReadback: String(row.authoritative_readback),
    readbackVersion: String(row.readback_version),
    confirmationPurpose: String(row.confirmation_purpose),
    status: String(row.status),
    expiresAt: new Date(row.expires_at as string | number | Date).toISOString(),
    createdAt: new Date(row.created_at as string | number | Date).toISOString(),
    updatedAt: new Date(row.updated_at as string | number | Date).toISOString(),
  };
}

function mapIdentityGrantRow(row: QueryResultRow): VoiceIdentityGrantRecord {
  return {
    grantId: String(row.grant_id),
    grantRef: String(row.grant_ref),
    voiceSessionId: String(row.voice_session_id),
    purpose: String(row.purpose) as VoiceIdentityGrantRecord["purpose"],
    subjectRef: row.subject_ref ? String(row.subject_ref) : null,
    actorRole: String(row.actor_role) as VoiceIdentityGrantRecord["actorRole"],
    contactRef: row.contact_ref ? String(row.contact_ref) : null,
    maskedDestination: row.masked_destination
      ? String(row.masked_destination)
      : null,
    verifiedMethod: String(row.verified_method),
    accountVerified: Boolean(row.account_verified),
    allowedResourceRefs: Array.isArray(row.allowed_resource_refs)
      ? row.allowed_resource_refs.map((v) => String(v))
      : [],
    expiresAt: new Date(row.expires_at as string | number | Date).toISOString(),
    revokedAt: row.revoked_at
      ? new Date(row.revoked_at as string | number | Date).toISOString()
      : null,
    createdAt: new Date(row.created_at as string | number | Date).toISOString(),
  };
}

function mapLocationTaskRow(row: QueryResultRow): VoiceLocationTaskRecord {
  return {
    locationTaskId: String(row.location_task_id),
    locationTaskRef: String(row.location_task_ref),
    voiceSessionId: String(row.voice_session_id),
    taskRef: String(row.task_ref),
    field: String(row.field) as "pickup" | "dropoff",
    resolutionVersion: Number(row.resolution_version),
    resolutionState: String(row.resolution_state),
    currentClues: Array.isArray(row.current_clues)
      ? (row.current_clues as Array<{
          clue_ref: string;
          field: string;
          value: unknown;
        }>)
      : [],
    rejectedCandidateRefs: Array.isArray(row.rejected_candidate_refs)
      ? row.rejected_candidate_refs.map((v) => String(v))
      : [],
    candidates: Array.isArray(row.candidates)
      ? (row.candidates as Array<Record<string, unknown>>)
      : [],
    selectedCandidateRef: row.selected_candidate_ref
      ? String(row.selected_candidate_ref)
      : null,
    locationRef: row.location_ref ? String(row.location_ref) : null,
    locationKind: row.location_kind ? String(row.location_kind) : null,
    resolvedLocation:
      row.resolved_location &&
      typeof row.resolved_location === "object" &&
      !Array.isArray(row.resolved_location)
        ? (row.resolved_location as Record<string, unknown>)
        : null,
    pickupPlan:
      row.pickup_plan &&
      typeof row.pickup_plan === "object" &&
      !Array.isArray(row.pickup_plan)
        ? (row.pickup_plan as Record<string, unknown>)
        : null,
    operationalStatus: String(row.operational_status),
    expiresAt: row.expires_at
      ? new Date(row.expires_at as string | number | Date).toISOString()
      : null,
    createdAt: new Date(row.created_at as string | number | Date).toISOString(),
    updatedAt: new Date(row.updated_at as string | number | Date).toISOString(),
  };
}

function mapApplicationEventRow(
  row: QueryResultRow,
): VoiceApplicationEventRecord {
  return {
    applicationEventId: String(row.application_event_id),
    eventRef: String(row.event_ref),
    voiceSessionId: String(row.voice_session_id),
    eventSequence: Number(row.event_sequence),
    taskRef: row.task_ref ? String(row.task_ref) : null,
    operationRef: row.operation_ref ? String(row.operation_ref) : null,
    handoffRef: row.handoff_ref ? String(row.handoff_ref) : null,
    resourceVersion: row.resource_version ? String(row.resource_version) : null,
    causationRef: row.causation_ref ? String(row.causation_ref) : null,
    eventType: String(row.event_type),
    publicProjection:
      row.public_projection &&
      typeof row.public_projection === "object" &&
      !Array.isArray(row.public_projection)
        ? (row.public_projection as Record<string, unknown>)
        : {},
    occurredAt: new Date(
      row.occurred_at as string | number | Date,
    ).toISOString(),
    createdAt: new Date(row.created_at as string | number | Date).toISOString(),
  };
}

const PORT_TASK_KIND_MAP: Readonly<
  Record<
    | "booking"
    | "booking_change"
    | "booking_cancel"
    | "customer_case"
    | "refund"
    | "callback"
    | "inquiry",
    { action: string; effect: VoiceProposalEffect }
  >
> = {
  booking: { action: "create_owned_order", effect: "create_booking" },
  booking_change: { action: "change_booking", effect: "change_booking" },
  booking_cancel: { action: "cancel_booking", effect: "cancel_booking" },
  customer_case: {
    action: "create_customer_case",
    effect: "create_customer_case",
  },
  refund: { action: "execute_policy_refund", effect: "execute_policy_refund" },
  callback: { action: "schedule_callback", effect: "schedule_callback" },
  inquiry: { action: "service_inquiry", effect: "create_customer_case" },
};

const PORT_RESOURCE_TYPE_MAP: Readonly<
  Record<
    "booking" | "case" | "refund" | "callback" | "handoff",
    VoiceCallResourceLinkRecord["resourceType"]
  >
> = {
  booking: "order",
  case: "customer_case",
  refund: "refund",
  callback: "callback",
  handoff: "operation",
};

function mapOperationReceiptRow(
  row: QueryResultRow,
): VoiceOperationReceiptView | null {
  const receiptStatus = row.receipt_status ? String(row.receipt_status) : null;
  const intentStatus = row.intent_status
    ? String(row.intent_status)
    : "drafting";
  // V0086 also stores unsubmitted intents as collecting. A rolled-back
  // confirmation leaves the task intact without a durable command (SD §7.1).
  if (
    !receiptStatus &&
    (intentStatus === "collecting" ||
      intentStatus === "drafting" ||
      intentStatus === "qualified")
  ) {
    return null;
  }
  const state: VoiceOperationReceiptView["state"] =
    receiptStatus === "succeeded"
      ? "succeeded"
      : receiptStatus === "rejected"
        ? "rejected"
        : receiptStatus === "pending"
          ? "pending"
          : intentStatus === "committed"
            ? "succeeded"
            : intentStatus === "failed"
              ? "failed"
              : intentStatus === "abandoned"
                ? "rejected"
                : "accepted";
  const operationRef = String(row.operation_ref ?? `op_${row.intent_id}`);
  const taskRef = String(row.task_ref ?? `task_${row.intent_id}`);
  const actionKey =
    row.brand_id && row.call_id && row.action
      ? `${String(row.brand_id)}:${String(row.call_id)}:${String(row.intent_id)}:${String(row.action)}`
      : operationRef;
  const rawEffect = String(row.effect ?? "create_booking");
  const effect: VoiceProposalEffect =
    rawEffect === "change_booking" ||
    rawEffect === "cancel_booking" ||
    rawEffect === "create_customer_case" ||
    rawEffect === "append_customer_case" ||
    rawEffect === "execute_policy_refund" ||
    rawEffect === "submit_refund_review" ||
    rawEffect === "schedule_callback"
      ? rawEffect
      : "create_booking";
  const resourceRef = row.order_id
    ? String(row.order_id)
    : row.target_resource_ref
      ? String(row.target_resource_ref)
      : row.bound_order_id
        ? String(row.bound_order_id)
        : null;
  const resourceType = row.target_resource_type
    ? String(row.target_resource_type)
    : resourceRef
      ? "order"
      : null;
  const updatedAt = new Date(
    (row.receipt_updated_at ?? row.intent_updated_at ?? Date.now()) as
      | string
      | number
      | Date,
  ).toISOString();
  return {
    operationRef,
    taskRef,
    actionKey,
    effect,
    state,
    receiptVersion:
      row.result_version !== null && row.result_version !== undefined
        ? Math.max(1, Number(row.result_version))
        : 1,
    resourceType,
    resourceRef,
    ...(row.error_code ? { rejectionCode: String(row.error_code) } : {}),
    updatedAt,
  };
}

function toPreparedProposal(record: VoiceProposalRecord): PreparedProposal {
  const effect: VoiceProposalEffect =
    record.effect === "change_booking" ||
    record.effect === "cancel_booking" ||
    record.effect === "create_customer_case" ||
    record.effect === "append_customer_case" ||
    record.effect === "execute_policy_refund" ||
    record.effect === "submit_refund_review" ||
    record.effect === "schedule_callback"
      ? record.effect
      : "create_booking";
  return {
    proposalRef: record.proposalRef,
    proposalVersion: record.proposalVersion,
    taskRef: record.taskRef,
    operationRef: record.operationRef,
    effect,
    resourceRefs: record.resourceRefs,
    payloadHash: record.payloadHash,
    resourceVersions: record.resourceVersions,
    policyVersion: record.policyVersion,
    ...(record.identityGrantRef
      ? { identityGrantRef: record.identityGrantRef }
      : {}),
    locationEvidenceRefs: record.locationEvidenceRefs,
    ...(record.amountMinor !== null &&
    record.amountMinor !== undefined &&
    record.currency &&
    record.amountBasis
      ? {
          amount: {
            amountMinor: record.amountMinor,
            currency: record.currency,
            basis: record.amountBasis,
          },
        }
      : {}),
    authoritativeReadback: record.authoritativeReadback,
    readbackVersion: record.readbackVersion,
    confirmationPurpose: record.confirmationPurpose,
    expiresAt: record.expiresAt,
  };
}

/**
 * Exposes frozen `VoiceStatePersistencePort` primitives backed by
 * `VoiceBookingRepository` for downstream W2/W3 services (`VCS-STATE-001`).
 */
export function createVoiceStatePersistencePort(
  repository: VoiceBookingRepository,
): VoiceStatePersistencePort {
  return {
    async getOrCreateSessionTask(input) {
      const existing = await repository.findIntentByOperationRef(
        input.voiceSessionId,
        input.executionRef,
      );
      if (existing) {
        return {
          taskRef:
            existing.taskRef ?? input.taskRef ?? `task_${existing.intentId}`,
          created: false,
        };
      }
      const mapped = PORT_TASK_KIND_MAP[input.kind];
      const taskRef = input.taskRef ?? `task_${randomUUID()}`;
      const record = await repository.createOrGetTaskIntent({
        voiceSessionId: input.voiceSessionId,
        taskRef,
        operationRef: input.executionRef,
        action: mapped.action,
        effect: mapped.effect,
      });
      return {
        taskRef: record.taskRef ?? taskRef,
        created: true,
      };
    },

    findOperationByExecutionRef(voiceSessionId, executionRef) {
      return repository.findOperationReceiptByExecutionRef(
        voiceSessionId,
        executionRef,
      );
    },

    findOperationByActionKey(actionKey) {
      return repository.findOperationReceiptByActionKey(actionKey);
    },

    async recordProposal({ voiceSessionId, proposal, payloadJson }) {
      const parsedPayload = JSON.parse(payloadJson) as Record<string, unknown>;
      const intent =
        (await repository.findIntentByOperationRef(
          voiceSessionId,
          proposal.operationRef,
        )) ??
        (await repository.createOrGetTaskIntent({
          voiceSessionId,
          taskRef: proposal.taskRef,
          operationRef: proposal.operationRef,
          action: proposal.effect,
          effect: proposal.effect,
        }));
      const saved = await repository.createProposal({
        proposalRef: proposal.proposalRef,
        voiceSessionId,
        intentId: intent.intentId,
        taskRef: proposal.taskRef,
        operationRef: proposal.operationRef,
        proposalVersion: proposal.proposalVersion,
        effect: proposal.effect,
        resourceRefs: proposal.resourceRefs,
        payload: parsedPayload,
        payloadHash: proposal.payloadHash,
        resourceVersions: proposal.resourceVersions,
        policyVersion: proposal.policyVersion,
        identityGrantRef: proposal.identityGrantRef ?? null,
        locationEvidenceRefs: proposal.locationEvidenceRefs,
        amountMinor: proposal.amount?.amountMinor ?? null,
        currency: proposal.amount?.currency ?? null,
        amountBasis: proposal.amount?.basis ?? null,
        authoritativeReadback: proposal.authoritativeReadback,
        readbackVersion: proposal.readbackVersion,
        confirmationPurpose: proposal.confirmationPurpose,
        expiresAt: proposal.expiresAt,
      });
      return toPreparedProposal(saved);
    },

    async getActiveProposal(voiceSessionId, proposalRef) {
      const record = await repository.findActiveProposal(
        voiceSessionId,
        proposalRef,
      );
      return record ? toPreparedProposal(record) : null;
    },

    invalidateProposalsForTask(voiceSessionId, taskRef) {
      return repository.invalidateProposalsForTaskCount(
        voiceSessionId,
        taskRef,
      );
    },

    async linkCallResource(input) {
      await repository.upsertCallResourceLink({
        voiceSessionId: input.voiceSessionId,
        callId: input.callId,
        resourceType: PORT_RESOURCE_TYPE_MAP[input.resourceKind],
        resourceRef: input.resourceRef,
        ownershipSource: `task:${input.taskRef}:action:${input.actionKey}`,
      });
    },

    async listCallResourceRefs(voiceSessionId, resourceKind) {
      const mappedType = resourceKind
        ? PORT_RESOURCE_TYPE_MAP[resourceKind]
        : undefined;
      const rows = await repository.listCallResourceLinks(
        voiceSessionId,
        mappedType,
      );
      return rows.map((row) => row.resourceRef);
    },

    async appendApplicationEvent(event: DurableApplicationEvent) {
      await repository.appendApplicationEvent({
        eventRef: event.event_ref,
        voiceSessionId: event.session_ref,
        taskRef: event.task_ref ?? null,
        operationRef: event.operation_ref ?? null,
        handoffRef: event.handoff_ref ?? null,
        resourceVersion: event.resource_version ?? null,
        causationRef: event.causation_ref ?? null,
        eventType: event.event_type,
        publicProjection: event.public_projection,
        occurredAt: event.occurred_at,
      });
    },
  };
}
