import { z } from "zod";
import { voiceDatetimeUtcRegex } from "./voice-datetime";

export const BookingActorTypeSchema = z.enum(["voice_agent", "human"]);
export type BookingActorType = z.infer<typeof BookingActorTypeSchema>;

export const VoiceAgentBookingActorSchema = z
  .object({
    type: z.literal("voice_agent"),
    voiceSessionId: z.string().guid(),
    principalId: z.string().min(1),
  })
  .strict();
export type VoiceAgentBookingActor = z.infer<
  typeof VoiceAgentBookingActorSchema
>;

export const HumanBookingActorSchema = z
  .object({
    type: z.literal("human"),
    agentId: z.string().min(1),
  })
  .strict();
export type HumanBookingActor = z.infer<typeof HumanBookingActorSchema>;

export const BookingActorSchema = z.discriminatedUnion("type", [
  VoiceAgentBookingActorSchema,
  HumanBookingActorSchema,
]);
export type BookingActor = z.infer<typeof BookingActorSchema>;

export const VoiceControlCutoffSchema = z
  .object({
    mediaEpoch: z.number().int(),
    controlSequence: z.number().int(),
  })
  .strict();
export type VoiceControlCutoff = z.infer<typeof VoiceControlCutoffSchema>;

export const VoiceSpeechEvidenceSchema = z
  .object({
    turnId: z.string().guid(),
    finalEventId: z.string().guid(),
  })
  .strict();
export type VoiceSpeechEvidence = z.infer<typeof VoiceSpeechEvidenceSchema>;

export const DTMF_DIGIT_REGEX = /^[0-9*#A-Da-d]$/;

export const VoiceDtmfEvidenceSchema = z
  .object({
    eventId: z.string().guid(),
    digit: z
      .string()
      .regex(
        DTMF_DIGIT_REGEX,
        "Must be a single valid CTI DTMF digit (0-9, *, #, A-D)",
      ),
  })
  .strict();
export type VoiceDtmfEvidence = z.infer<typeof VoiceDtmfEvidenceSchema>;

export const SpeechProofSchema = z
  .object({
    confirmationMethod: z.literal("speech"),
    evidence: VoiceSpeechEvidenceSchema,
  })
  .strict();
export type SpeechProof = z.infer<typeof SpeechProofSchema>;

export const DtmfProofSchema = z
  .object({
    confirmationMethod: z.literal("dtmf"),
    evidence: VoiceDtmfEvidenceSchema,
  })
  .strict();
export type DtmfProof = z.infer<typeof DtmfProofSchema>;

export const SpeechLlmEvidenceSchema = z
  .object({
    utteranceRefs: z.array(z.string().min(1)).min(1),
    proposalRef: z.string().min(1),
    proposalVersion: z.number().int().positive(),
    readbackPlaybackId: z.string().guid(),
    decision: z.literal("confirm"),
    lastProcessedInputSequence: z.number().int().nonnegative(),
  })
  .strict();
export type SpeechLlmEvidence = z.infer<typeof SpeechLlmEvidenceSchema>;

export const SpeechLlmProofSchema = z
  .object({
    confirmationMethod: z.literal("speech_llm"),
    evidence: SpeechLlmEvidenceSchema,
  })
  .strict();
export type SpeechLlmProof = z.infer<typeof SpeechLlmProofSchema>;

export const VoiceProofUnionSchema = z.discriminatedUnion(
  "confirmationMethod",
  [SpeechProofSchema, DtmfProofSchema, SpeechLlmProofSchema],
);
export type VoiceProofUnion = z.infer<typeof VoiceProofUnionSchema>;

export const BaseVoiceProofSchema = z.object({
  confirmationId: z.string().guid(),
  voiceSessionId: z.string().guid(),
  intentId: z.string().guid(),
  action: z.string(),
  draftVersion: z.number().int(),
  snapshotHash: z.string().min(1),
  readbackPlaybackId: z.string().guid(),
  readbackCompletedEventId: z.string().guid(),
  inputEpoch: z.number().int(),
  controlCutoff: VoiceControlCutoffSchema,
  leaseEpoch: z.number().int(),
  recordingCheckpointId: z.string().guid(),
  confirmedAt: z.string().regex(voiceDatetimeUtcRegex),
  expiresAt: z.string().regex(voiceDatetimeUtcRegex),
});

export const SpeechVoiceProofSchema = BaseVoiceProofSchema.extend({
  confirmationMethod: z.literal("speech"),
  evidence: VoiceSpeechEvidenceSchema,
}).strict();
export type SpeechVoiceProof = z.infer<typeof SpeechVoiceProofSchema>;

export const DtmfVoiceProofSchema = BaseVoiceProofSchema.extend({
  confirmationMethod: z.literal("dtmf"),
  evidence: VoiceDtmfEvidenceSchema,
}).strict();
export type DtmfVoiceProof = z.infer<typeof DtmfVoiceProofSchema>;

export const SpeechLlmVoiceProofSchema = BaseVoiceProofSchema.extend({
  confirmationMethod: z.literal("speech_llm"),
  evidence: SpeechLlmEvidenceSchema,
}).strict();
export type SpeechLlmVoiceProof = z.infer<typeof SpeechLlmVoiceProofSchema>;

export const VoiceProofSchema = z.discriminatedUnion("confirmationMethod", [
  SpeechVoiceProofSchema,
  DtmfVoiceProofSchema,
  SpeechLlmVoiceProofSchema,
]);
export type VoiceProof = z.infer<typeof VoiceProofSchema>;

export const VoiceScopeProfileSchema = z
  .object({
    resourceScopeId: z.string().guid(),
    brandId: z.string(),
    operatingProfileId: z.string(),
    operatingProfileVersion: z.number().int(),
  })
  .strict();
export type VoiceScopeProfile = z.infer<typeof VoiceScopeProfileSchema>;

export const VOICE_ERROR_CODES = [
  // SD §10.3 error codes
  "VOICE_LINE_NOT_BOUND",
  "VOICE_SCOPE_DENIED",
  "VOICE_SESSION_NOT_OWNER",
  "VOICE_DRAFT_STALE",
  "VOICE_CONFIRMATION_REQUIRED",
  "VOICE_CONFIRMATION_EXPIRED",
  "VOICE_RECORDING_NOT_DURABLE",
  "VOICE_LOCATION_AMBIGUOUS",
  "VOICE_SERVICE_NOT_AVAILABLE",
  "VOICE_ACTION_PAYLOAD_CONFLICT",
  "VOICE_PASSENGER_PROOF_REQUIRED",
  "VOICE_PROVIDER_CAPACITY",
  "VOICE_PROVIDER_UNAVAILABLE",
  // Verification, proof and capability error codes
  "VOICE_INVALID_PROOF",
  "VOICE_PROOF_EXPIRED",
  "VOICE_UNAUTHORIZED_SCOPE",
  "VOICE_INVALID_ACTOR",
  "VOICE_CAPABILITY_REJECTED",
  "VOICE_UNSUPPORTED_ACTION",
  // Ordered-event / control-cutoff error codes (SD §5.3/§5.4)
  "VOICE_CONTROL_CUTOFF_NOT_REACHED",
  "VOICE_UNRESOLVED_INPUT",
] as const;

export const VoiceErrorCodeSchema = z.enum(VOICE_ERROR_CODES);
export type VoiceErrorCode = z.infer<typeof VoiceErrorCodeSchema>;

export const VoiceDialogStateSchema = z.enum([
  "admitted",
  "greeting",
  "collecting",
  "resolving",
  "confirming",
  "committing",
  "reconciling",
  "awaiting_dispatch",
  "reporting",
  "handoff_wait",
  "handoff_pending",
  "connecting",
  "human_controlled",
  "callback_pending",
  "closed",
]);
export type VoiceDialogState = z.infer<typeof VoiceDialogStateSchema>;

export const VoiceMediaStateSchema = z.enum([
  "connecting",
  "active",
  "reconnecting",
  "ended",
]);
export type VoiceMediaState = z.infer<typeof VoiceMediaStateSchema>;

export const VoiceControlOwnerSchema = z.enum([
  "ai",
  "coordinator",
  "handoff",
  "human",
  "none",
]);
export type VoiceControlOwner = z.infer<typeof VoiceControlOwnerSchema>;

export const VoiceCommitStatusSchema = z.enum([
  "none",
  "pending",
  "succeeded",
  "rejected",
]);
export type VoiceCommitStatus = z.infer<typeof VoiceCommitStatusSchema>;

export const VoiceRecordingStateSchema = z.enum([
  "starting",
  "capturing",
  "checkpoint_ready",
  "finalizing",
  "finalized",
  "failed",
  "expired",
]);
export type VoiceRecordingState = z.infer<typeof VoiceRecordingStateSchema>;

export const VoiceConfirmationStateSchema = z.enum([
  "absent",
  "readback_playing",
  "awaiting_answer",
  "accepted",
  "invalidated",
  "consumed",
]);
export type VoiceConfirmationState = z.infer<
  typeof VoiceConfirmationStateSchema
>;

export const VoiceOutcomeSchema = z.enum([
  "auto_booking_created",
  "auto_no_service",
  "auto_query_completed",
  "human_handoff",
  "callback_scheduled",
  "abandoned",
  "technical_failure",
]);
export type VoiceOutcome = z.infer<typeof VoiceOutcomeSchema>;

export const VoiceSessionSchema = z.object({
  voiceSessionId: z.string().guid(),
  callId: z.string().min(1),
  callLegId: z.string().guid().optional(),
  scope: VoiceScopeProfileSchema,
  dialogState: VoiceDialogStateSchema,
  mediaState: VoiceMediaStateSchema,
  controlOwner: VoiceControlOwnerSchema.optional(),
  leaseEpoch: z.number().int().optional(),
  sessionVersion: z.number().int().optional(),
  commitStatus: VoiceCommitStatusSchema.optional(),
  recordingState: VoiceRecordingStateSchema.optional(),
  confirmationState: VoiceConfirmationStateSchema.optional(),
  outcome: VoiceOutcomeSchema.optional(),
  inputEpoch: z.number().int().optional(),
  pendingInput: z.boolean().optional(),
  lastResolvedInputEpoch: z.number().int().optional(),
  lastAppliedControlSequence: z.number().int().optional(),
});
export type VoiceSession = z.infer<typeof VoiceSessionSchema>;

export const VoiceDraftSlotSchema = z.object({
  rawText: z.string().optional(),
  normalizedValue: z.unknown().optional(),
  sourceTurnIds: z.array(z.string().guid()).optional(),
  sourceSegmentIds: z.array(z.string()).optional(),
  providerConfidence: z.number().nullable().optional(),
  validationState: z.string().optional(),
  confirmedByCustomerAt: z
    .string()
    .regex(voiceDatetimeUtcRegex)
    .nullable()
    .optional(),
});
export type VoiceDraftSlot = z.infer<typeof VoiceDraftSlotSchema>;

export const VoiceDraftSchema = z.object({
  intentId: z.string().guid(),
  draftVersion: z.number().int(),
  rawText: z.string().optional(),
  normalizedValue: z.unknown().optional(),
  sourceTurnIds: z.array(z.string().guid()).optional(),
  sourceSegmentIds: z.array(z.string()).optional(),
  providerConfidence: z.number().nullable().optional(),
  validationState: z.string().optional(),
  confirmedByCustomerAt: z
    .string()
    .regex(voiceDatetimeUtcRegex)
    .nullable()
    .optional(),
  slots: z.record(z.string(), VoiceDraftSlotSchema).optional(),
  snapshotHash: z.string().optional(),
  canonicalSnapshot: z.record(z.string(), z.unknown()).optional(),
  validationRefs: z.array(z.string()).optional(),
});
export type VoiceDraft = z.infer<typeof VoiceDraftSchema>;

export const VoiceDraftRevisionSchema = z.object({
  intentId: z.string().guid(),
  draftVersion: z.number().int(),
  slots: z.record(z.string(), VoiceDraftSlotSchema),
  validationRefs: z.array(z.string()).optional(),
  canonicalSnapshot: z.record(z.string(), z.unknown()).optional(),
  snapshotHash: z.string().min(1),
  createdAt: z.string().regex(voiceDatetimeUtcRegex).optional(),
});
export type VoiceDraftRevision = z.infer<typeof VoiceDraftRevisionSchema>;

export const VOICE_RECEIPT_STATUSES = [
  "pending",
  "succeeded",
  "rejected",
] as const;

export const VoiceReceiptStatusSchema = z.enum(VOICE_RECEIPT_STATUSES);
export type VoiceReceiptStatus = z.infer<typeof VoiceReceiptStatusSchema>;

export const VoicePendingReceiptSchema = z
  .object({
    commandId: z.string().guid(),
    status: z.literal("pending"),
    orderId: z.null().optional(),
    nextAction: z.string().optional(),
    pollAfterMs: z.number().int().optional(),
    actionKey: z.string().optional(),
  })
  .strict();
export type VoicePendingReceipt = z.infer<typeof VoicePendingReceiptSchema>;

export const VoiceSucceededReceiptSchema = z
  .object({
    commandId: z.string().guid(),
    status: z.literal("succeeded"),
    orderId: z.string().guid(),
    nextAction: z.string().optional(),
    pollAfterMs: z.number().int().optional(),
    actionKey: z.string().optional(),
  })
  .strict();
export type VoiceSucceededReceipt = z.infer<typeof VoiceSucceededReceiptSchema>;

export const VoiceRejectedReceiptSchema = z
  .object({
    commandId: z.string().guid(),
    status: z.literal("rejected"),
    orderId: z.null().optional(),
    rejectionReason: z.string().optional(),
    nextAction: z.string().optional(),
    pollAfterMs: z.number().int().optional(),
    actionKey: z.string().optional(),
  })
  .strict();
export type VoiceRejectedReceipt = z.infer<typeof VoiceRejectedReceiptSchema>;

export const VoiceReceiptSchema = z.discriminatedUnion("status", [
  VoicePendingReceiptSchema,
  VoiceSucceededReceiptSchema,
  VoiceRejectedReceiptSchema,
]);
export type VoiceReceipt = z.infer<typeof VoiceReceiptSchema>;

export const VoicePendingReceiptRecordSchema = z
  .object({
    actionKey: z.string().min(1),
    commandId: z.string().guid(),
    status: z.literal("pending"),
    orderId: z.null().optional(),
    payloadHash: z.string().optional(),
    resultVersion: z.number().int().optional(),
    rejectionReason: z.string().optional(),
    createdAt: z.string().regex(voiceDatetimeUtcRegex).optional(),
    updatedAt: z.string().regex(voiceDatetimeUtcRegex).optional(),
  })
  .strict();
export type VoicePendingReceiptRecord = z.infer<
  typeof VoicePendingReceiptRecordSchema
>;

export const VoiceSucceededReceiptRecordSchema = z
  .object({
    actionKey: z.string().min(1),
    commandId: z.string().guid(),
    status: z.literal("succeeded"),
    orderId: z.string().guid(),
    payloadHash: z.string().optional(),
    resultVersion: z.number().int().optional(),
    rejectionReason: z.string().optional(),
    createdAt: z.string().regex(voiceDatetimeUtcRegex).optional(),
    updatedAt: z.string().regex(voiceDatetimeUtcRegex).optional(),
  })
  .strict();
export type VoiceSucceededReceiptRecord = z.infer<
  typeof VoiceSucceededReceiptRecordSchema
>;

export const VoiceRejectedReceiptRecordSchema = z
  .object({
    actionKey: z.string().min(1),
    commandId: z.string().guid(),
    status: z.literal("rejected"),
    orderId: z.null().optional(),
    rejectionReason: z.string().optional(),
    payloadHash: z.string().optional(),
    resultVersion: z.number().int().optional(),
    createdAt: z.string().regex(voiceDatetimeUtcRegex).optional(),
    updatedAt: z.string().regex(voiceDatetimeUtcRegex).optional(),
  })
  .strict();
export type VoiceRejectedReceiptRecord = z.infer<
  typeof VoiceRejectedReceiptRecordSchema
>;

export const VoiceReceiptRecordSchema = z.discriminatedUnion("status", [
  VoicePendingReceiptRecordSchema,
  VoiceSucceededReceiptRecordSchema,
  VoiceRejectedReceiptRecordSchema,
]);
export type VoiceReceiptRecord = z.infer<typeof VoiceReceiptRecordSchema>;

export const VoiceActionKeyRecordSchema = VoiceReceiptRecordSchema;
export type VoiceActionKeyRecord = VoiceReceiptRecord;

export const VOICE_CALLBACK_STATUSES = [
  "pending",
  "claimed",
  "in_progress",
  "completed",
  "cancelled",
  "unreachable",
] as const;

export const VoiceCallbackStatusSchema = z.enum(VOICE_CALLBACK_STATUSES);
export type VoiceCallbackStatus = z.infer<typeof VoiceCallbackStatusSchema>;

export const VOICE_CALLBACK_TERMINAL_STATUSES = [
  "completed",
  "cancelled",
  "unreachable",
] as const;

export const VoiceCallbackTerminalStatusSchema = z.enum(
  VOICE_CALLBACK_TERMINAL_STATUSES,
);
export type VoiceCallbackTerminalStatus = z.infer<
  typeof VoiceCallbackTerminalStatusSchema
>;

export const VOICE_CALLBACK_ATTEMPT_OUTCOMES = [
  "answered",
  "no_answer",
  "busy",
  "failed",
  "succeeded",
] as const;

export const VoiceCallbackAttemptOutcomeSchema = z.enum(
  VOICE_CALLBACK_ATTEMPT_OUTCOMES,
);
export type VoiceCallbackAttemptOutcome = z.infer<
  typeof VoiceCallbackAttemptOutcomeSchema
>;

export const VoiceCallbackAttemptSchema = z
  .object({
    attemptId: z.string().guid().optional(),
    taskId: z.string().guid(),
    attemptNumber: z.number().int().positive().optional(),
    operatorId: z.string().min(1).optional(),
    startedAt: z.string().regex(voiceDatetimeUtcRegex).optional(),
    endedAt: z.string().regex(voiceDatetimeUtcRegex).nullable().optional(),
    outcome: VoiceCallbackAttemptOutcomeSchema,
    nextAction: z.string().optional(),
  })
  .strict();
export type VoiceCallbackAttempt = z.infer<typeof VoiceCallbackAttemptSchema>;

export const VoiceCallbackSchema = z.object({
  callbackId: z.string().guid(),
  voiceSessionId: z.string().guid(),
  contactPhone: z.string(),
  consentSnapshotHash: z.string(),
  status: VoiceCallbackStatusSchema,
  scheduledAt: z.string().regex(voiceDatetimeUtcRegex).optional(),
  attemptCount: z.number().int().nonnegative().optional(),
  lastOutcome: VoiceCallbackAttemptOutcomeSchema.optional(),
  resourceScopeId: z.string().guid().optional(),
  contactRole: z.string().optional(),
  reason: z.string().optional(),
  priority: z.string().optional(),
  dueAt: z.string().regex(voiceDatetimeUtcRegex).optional(),
  ownerClaimLease: z.string().optional(),
  version: z.number().int().optional(),
});
export type VoiceCallback = z.infer<typeof VoiceCallbackSchema>;

export const VOICE_CAPABILITY_SCOPES = [
  "session_execute",
  "address_resolve",
  "order_create_bound",
  "order_read_bound",
  "handoff_request",
  "cancel_bound",
  // UV-RAG-002: gates `search_service_knowledge` -- a capability missing
  // this scope cannot reach the passenger knowledge tool even though it
  // may hold other, unrelated scopes (e.g. address_resolve).
  "knowledge_search",
] as const;

export const VoiceCapabilityScopeSchema = z.enum(VOICE_CAPABILITY_SCOPES);
export type VoiceCapabilityScope = z.infer<typeof VoiceCapabilityScopeSchema>;

export const VoiceCapabilitySchema = z
  .object({
    iss: z.string().min(1).optional(),
    aud: z.literal("voice-tool-gateway"),
    exp: z.number().int().positive().optional(),
    iat: z.number().int().positive().optional(),
    nbf: z.number().int().positive().optional(),
    servicePrincipalId: z.string().min(1),
    voiceSessionId: z.string().guid(),
    resourceScopeId: z.string().guid(),
    routeProfileVersion: z.number().int(),
    leaseEpoch: z.number().int(),
    scopes: z.array(VoiceCapabilityScopeSchema),
  })
  .strict();
export type VoiceCapability = z.infer<typeof VoiceCapabilitySchema>;

export const VoiceCapabilityTokenClaimsSchema = z
  .object({
    iss: z.string().min(1),
    aud: z.literal("voice-tool-gateway"),
    exp: z.number().int().positive(),
    iat: z.number().int().positive().optional(),
    nbf: z.number().int().positive().optional(),
    servicePrincipalId: z.string().min(1),
    voiceSessionId: z.string().guid(),
    resourceScopeId: z.string().guid(),
    routeProfileVersion: z.number().int(),
    leaseEpoch: z.number().int(),
    scopes: z.array(VoiceCapabilityScopeSchema),
  })
  .strict();
export type VoiceCapabilityTokenClaims = z.infer<
  typeof VoiceCapabilityTokenClaimsSchema
>;

export const VoiceCapabilityClaimsSchema = VoiceCapabilityTokenClaimsSchema;
export type VoiceCapabilityClaims = VoiceCapabilityTokenClaims;

export const VoiceCapabilityTokenEnvelopeSchema = z
  .object({
    token: z.string().min(1),
    tokenType: z.literal("Bearer").default("Bearer"),
    expiresIn: z.number().int().positive(),
    claims: VoiceCapabilityTokenClaimsSchema,
  })
  .strict();
export type VoiceCapabilityTokenEnvelope = z.infer<
  typeof VoiceCapabilityTokenEnvelopeSchema
>;

/** SD §7.6: Voice Dispatch Projection states and presentation view */
export const VoiceDispatchProjectionStateSchema = z.enum([
  "matching",
  "offered",
  "accepted",
  "arrived",
  "retrying",
  "manual_intervention",
  "terminal",
]);
export type VoiceDispatchProjectionState = z.infer<
  typeof VoiceDispatchProjectionStateSchema
>;

export const VoiceDispatchProjectionViewSchema = z.object({
  projection: VoiceDispatchProjectionStateSchema,
  announcement: z.string(),
  orderId: z.string(),
  orderStatus: z.string(),
  orderVersion: z.number().int().optional(),
  assignmentId: z.string().nullable().optional(),
  assignmentVersion: z.number().int().nullable().optional(),
  driverTaskId: z.string().nullable().optional(),
  driverTaskStatus: z.string().nullable().optional(),
  observedAt: z.string().regex(voiceDatetimeUtcRegex),
  acceptedAt: z.string().regex(voiceDatetimeUtcRegex).nullable().optional(),
  etaMinutes: z.number().nullable().optional(),
  etaSource: z.string().nullable().optional(),
  driverId: z.string().nullable().optional(),
  vehicleId: z.string().nullable().optional(),
  licensePlate: z.string().nullable().optional(),
  driverName: z.string().nullable().optional(),
  reasonCode: z.string().nullable().optional(),
  reasonNote: z.string().nullable().optional(),
});
export type VoiceDispatchProjectionView = z.infer<
  typeof VoiceDispatchProjectionViewSchema
>;

/** SD §7.6: Autonomous Dispatch Executor contract types */
export interface AutonomousDispatchOfferResult {
  status: "offered" | "no_supply" | "already_assigned" | "terminal";
  orderId: string;
  dispatchJobId: string;
  round: number;
  assignmentId?: string | null;
  taskId?: string | null;
  driverId?: string | null;
  vehicleId?: string | null;
  acceptanceDeadline?: string | null;
  etaMinutes?: number | null;
  candidateCount?: number;
  operationKey?: string;
  outboxId?: string;
}

export interface AutonomousDispatchTimeoutCommand {
  targetJobId: string;
  round: number;
  targetAssignmentId: string;
  assignmentVersion?: number;
  acceptanceDeadline: string;
  orderId: string;
  requestId?: string;
}

export interface AutonomousDispatchTimeoutResult {
  outcome: "timed_out_and_retried" | "superseded_or_no_op" | "not_expired";
  reason?: string;
  orderId: string;
  targetAssignmentId: string;
  nextRound?: number;
  nextOffer?: AutonomousDispatchOfferResult;
}
