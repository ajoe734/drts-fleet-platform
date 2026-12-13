import type {
  CallSessionRecord,
  DurableApplicationEvent,
  PreparedProposal,
  TrustedExecutionContext,
  VoiceAgentToolCall,
  VoiceCallbackContactCandidate,
  VoiceConfirmationSlot,
  VoiceHandoffPublicStatus,
  VoiceIdentityGrant,
  VoiceLocationClueUpdate,
  VoiceLocationClues,
  VoiceLocationField,
  VoiceLocationOperationalStatus,
  VoiceLocationResolutionState,
  VoiceOperationReceiptView,
  VoiceProposalEffect,
  VoiceSessionConversationMode,
  VoiceToolExecutionResult,
  VoiceUtteranceEvidence,
  VoiceVerificationPurpose,
} from "@drts/contracts";

/**
 * VOICE-LLM-REDESIGN-20261207 (VCS-CONTRACT-001):
 * Frozen typed ports between the single `/tool-executions` gateway and all
 * downstream domain/persistence/media modules (`STATE`, `AUTH`, `CONFIRM`,
 * `AUDIO`, `ORDERCORE`, `BOOK`, `QUERY`, `CHANGE`, `CASE`, `REFUND`, `GEO`,
 * `RAG`, `HANDOFF`, `CALLBACK`, `RECORDING`, `UI`).
 */

export interface VoiceVerifiedExecutionContext {
  readonly trusted: TrustedExecutionContext;
  readonly conversationMode: VoiceSessionConversationMode;
  readonly grant: VoiceIdentityGrant | null;
  readonly activeTaskRef: string | null;
}

// ---------------------------------------------------------------------------
// STATE / Persistence Ports (VCS-STATE-001)
// ---------------------------------------------------------------------------

export interface VoiceStatePersistencePort {
  getOrCreateSessionTask(input: {
    voiceSessionId: string;
    taskRef?: string | undefined;
    kind:
      | "booking"
      | "booking_change"
      | "booking_cancel"
      | "customer_case"
      | "refund"
      | "callback"
      | "inquiry";
    executionRef: string;
  }): Promise<{ taskRef: string; created: boolean }>;

  findOperationByExecutionRef(
    voiceSessionId: string,
    executionRef: string,
  ): Promise<VoiceOperationReceiptView | null>;

  findOperationByActionKey(
    actionKey: string,
  ): Promise<VoiceOperationReceiptView | null>;

  recordProposal(input: {
    voiceSessionId: string;
    proposal: PreparedProposal;
    payloadJson: string;
  }): Promise<PreparedProposal>;

  getActiveProposal(
    voiceSessionId: string,
    proposalRef: string,
  ): Promise<PreparedProposal | null>;

  invalidateProposalsForTask(
    voiceSessionId: string,
    taskRef: string,
    reason: string,
  ): Promise<number>;

  linkCallResource(input: {
    voiceSessionId: string;
    callId: string;
    taskRef: string;
    resourceKind: "booking" | "case" | "refund" | "callback" | "handoff";
    resourceRef: string;
    actionKey: string;
  }): Promise<void>;

  listCallResourceRefs(
    voiceSessionId: string,
    resourceKind?: "booking" | "case" | "refund" | "callback" | "handoff",
  ): Promise<readonly string[]>;

  appendApplicationEvent(event: DurableApplicationEvent): Promise<void>;
}

// ---------------------------------------------------------------------------
// AUTH / Identity Grant & Callback Contact Ports (VCS-AUTH-001)
// ---------------------------------------------------------------------------

export interface VoiceIdentityToolPort {
  beginVerification(
    args: Extract<
      VoiceAgentToolCall,
      { name: "begin_identity_verification" }
    >["args"],
    ctx: VoiceVerifiedExecutionContext,
  ): Promise<VoiceToolExecutionResult>;

  completeVerification(
    args: Extract<
      VoiceAgentToolCall,
      { name: "complete_identity_verification" }
    >["args"],
    ctx: VoiceVerifiedExecutionContext,
  ): Promise<VoiceToolExecutionResult>;

  resolveActiveGrant(
    voiceSessionId: string,
    principalGrantRef?: string | undefined,
  ): Promise<VoiceIdentityGrant | null>;

  assertGrantScope(
    grant: VoiceIdentityGrant | null,
    purpose: VoiceVerificationPurpose,
    resourceRef?: string | undefined,
  ): VoiceIdentityGrant;

  listCallbackContacts(
    voiceSessionId: string,
  ): Promise<readonly VoiceCallbackContactCandidate[]>;
}

// ---------------------------------------------------------------------------
// CONFIRM / AUDIO / Command Admission Ports (VCS-CONFIRM-001, VCS-AUDIO-001)
// ---------------------------------------------------------------------------

export interface VoiceConfirmationEffectInput {
  readonly voiceSessionId: string;
  readonly proposal: PreparedProposal;
  readonly slot: VoiceConfirmationSlot;
  readonly evidence: VoiceUtteranceEvidence;
  readonly grant: VoiceIdentityGrant | null;
}

export interface VoiceConfirmationEffectHandler {
  readonly effect: VoiceProposalEffect;
  executeConfirmedEffect(
    input: VoiceConfirmationEffectInput,
  ): Promise<VoiceOperationReceiptView>;
}

export interface VoiceConfirmationPort {
  presentConfirmation(
    args: Extract<VoiceAgentToolCall, { name: "present_confirmation" }>["args"],
    ctx: VoiceVerifiedExecutionContext,
  ): Promise<VoiceToolExecutionResult>;

  respondToConfirmation(
    args: Extract<
      VoiceAgentToolCall,
      { name: "respond_to_confirmation" }
    >["args"],
    ctx: VoiceVerifiedExecutionContext,
    effectHandler: VoiceConfirmationEffectHandler,
  ): Promise<VoiceToolExecutionResult>;

  markPlaybackCompleted(input: {
    voiceSessionId: string;
    proposalRef: string;
    readbackPlaybackId: string;
    playbackGeneration: number;
    armedAfterPlaybackSeq: number;
  }): Promise<VoiceConfirmationSlot>;
}

export interface VoicePlaybackCoordinatorPort {
  enqueueCriticalReadback(input: {
    voiceSessionId: string;
    proposalRef: string;
    authoritativeReadback: string;
    leaseEpoch: number;
  }): Promise<{
    readbackPlaybackId: string;
    playbackGeneration: number;
  }>;

  handleCallerSpeechStarted(input: {
    voiceSessionId: string;
    playbackSequence: number;
  }): Promise<{
    truncatedActiveOutput: boolean;
    preservedArmedSlot: boolean;
  }>;
}

// ---------------------------------------------------------------------------
// ORDERCORE / BOOK / QUERY / CHANGE / CASE / REFUND Ports (W3)
// ---------------------------------------------------------------------------

export interface VoiceOrderTransactionPort {
  commitPreparedBooking(input: {
    actionKey: string;
    proposal: PreparedProposal;
    grant: VoiceIdentityGrant | null;
  }): Promise<VoiceOperationReceiptView>;

  commitPreparedChange(input: {
    actionKey: string;
    proposal: PreparedProposal;
    bookingRef: string;
    expectedOrderVersion: number;
    grant: VoiceIdentityGrant;
  }): Promise<VoiceOperationReceiptView>;

  commitPreparedCancellation(input: {
    actionKey: string;
    proposal: PreparedProposal;
    bookingRef: string;
    expectedOrderVersion: number;
    grant: VoiceIdentityGrant;
  }): Promise<VoiceOperationReceiptView>;
}

export interface VoiceBookingCreateToolPort {
  prepareBooking(
    args: Extract<VoiceAgentToolCall, { name: "prepare_booking" }>["args"],
    ctx: VoiceVerifiedExecutionContext,
  ): Promise<VoiceToolExecutionResult>;
}

export interface VoiceBookingQueryToolPort {
  listBookings(
    args: Extract<VoiceAgentToolCall, { name: "list_bookings" }>["args"],
    ctx: VoiceVerifiedExecutionContext,
  ): Promise<VoiceToolExecutionResult>;

  getBooking(
    args: Extract<VoiceAgentToolCall, { name: "get_booking" }>["args"],
    ctx: VoiceVerifiedExecutionContext,
  ): Promise<VoiceToolExecutionResult>;

  getOperationStatus(
    args: Extract<VoiceAgentToolCall, { name: "get_operation_status" }>["args"],
    ctx: VoiceVerifiedExecutionContext,
  ): Promise<VoiceToolExecutionResult>;
}

export interface VoiceBookingChangeToolPort {
  prepareBookingChange(
    args: Extract<
      VoiceAgentToolCall,
      { name: "prepare_booking_change" }
    >["args"],
    ctx: VoiceVerifiedExecutionContext,
  ): Promise<VoiceToolExecutionResult>;

  prepareBookingCancellation(
    args: Extract<
      VoiceAgentToolCall,
      { name: "prepare_booking_cancellation" }
    >["args"],
    ctx: VoiceVerifiedExecutionContext,
  ): Promise<VoiceToolExecutionResult>;
}

export interface VoiceCustomerCaseToolPort {
  prepareCustomerCase(
    args: Extract<
      VoiceAgentToolCall,
      { name: "prepare_customer_case" }
    >["args"],
    ctx: VoiceVerifiedExecutionContext,
  ): Promise<VoiceToolExecutionResult>;

  getCustomerCase(
    args: Extract<VoiceAgentToolCall, { name: "get_customer_case" }>["args"],
    ctx: VoiceVerifiedExecutionContext,
  ): Promise<VoiceToolExecutionResult>;

  createLinkedReviewCaseForRefund(input: {
    voiceSessionId: string;
    bookingRef: string;
    description: string;
    grant: VoiceIdentityGrant;
    actionKey: string;
  }): Promise<{ caseRef: string }>;
}

export interface VoiceRefundToolPort {
  prepareRefund(
    args: Extract<VoiceAgentToolCall, { name: "prepare_refund" }>["args"],
    ctx: VoiceVerifiedExecutionContext,
  ): Promise<VoiceToolExecutionResult>;
}

// ---------------------------------------------------------------------------
// GEO & RAG Ports (W4)
// ---------------------------------------------------------------------------

export interface VoiceLocationTaskSnapshot {
  readonly locationRef: string;
  readonly taskRef: string;
  readonly locationTaskRef: string;
  readonly field: VoiceLocationField;
  readonly resolutionVersion: number;
  readonly resolutionState: VoiceLocationResolutionState;
  readonly operationalStatus: VoiceLocationOperationalStatus;
  readonly clues: VoiceLocationClues;
  readonly appliedUpdates: readonly VoiceLocationClueUpdate[];
  readonly expiresAt: string;
}

export interface VoiceConversationalGeoPort {
  resolveLocation(
    args: Extract<VoiceAgentToolCall, { name: "resolve_location" }>["args"],
    ctx: VoiceVerifiedExecutionContext,
  ): Promise<VoiceToolExecutionResult>;

  getVerifiedLocationSnapshot(
    voiceSessionId: string,
    locationRef: string,
  ): Promise<VoiceLocationTaskSnapshot | null>;
}

export interface VoiceKnowledgeSearchPort {
  searchServiceKnowledge(
    args: Extract<
      VoiceAgentToolCall,
      { name: "search_service_knowledge" }
    >["args"],
    ctx: VoiceVerifiedExecutionContext,
  ): Promise<VoiceToolExecutionResult>;
}

// ---------------------------------------------------------------------------
// HANDOFF, CALLBACK, RECORDING & UI Projection Ports (W5)
// ---------------------------------------------------------------------------

export interface VoiceHandoffCoordinationPort {
  requestHandoff(
    args: Extract<VoiceAgentToolCall, { name: "request_handoff" }>["args"],
    ctx: VoiceVerifiedExecutionContext,
  ): Promise<VoiceToolExecutionResult>;

  getHandoffStatus(
    args: Extract<VoiceAgentToolCall, { name: "get_handoff_status" }>["args"],
    ctx: VoiceVerifiedExecutionContext,
  ): Promise<VoiceToolExecutionResult>;

  cancelHandoff(
    args: Extract<VoiceAgentToolCall, { name: "cancel_handoff" }>["args"],
    ctx: VoiceVerifiedExecutionContext,
  ): Promise<VoiceToolExecutionResult>;

  replaceOpenHandoffForCallback(input: {
    voiceSessionId: string;
    handoffRef: string;
    callbackRef: string;
    expectedLeaseEpoch: number;
  }): Promise<{
    replaced: boolean;
    status: VoiceHandoffPublicStatus;
    reason?: string | undefined;
  }>;
}

export interface VoiceCallbackToolPort {
  prepareCallback(
    args: Extract<VoiceAgentToolCall, { name: "prepare_callback" }>["args"],
    ctx: VoiceVerifiedExecutionContext,
  ): Promise<VoiceToolExecutionResult>;
}

export interface VoiceRecordingConsentPort {
  recordPurposeConsent(input: {
    voiceSessionId: string;
    purpose: string;
    evidenceRef: string;
    granted: boolean;
  }): Promise<void>;
}

export interface VoiceCallcenterProjectionPort {
  getMultiTaskCallSessionProjection(
    callId: string,
  ): Promise<CallSessionRecord | null>;
}

// ---------------------------------------------------------------------------
// Single Formal Execution Gateway Port (VCS-COMPOSE-001)
// ---------------------------------------------------------------------------

export interface VoiceToolGatewayExecutionPort {
  executeToolCall(input: {
    toolCall: VoiceAgentToolCall;
    trustedContext: TrustedExecutionContext;
    signal: AbortSignal;
  }): Promise<VoiceToolExecutionResult>;
}
