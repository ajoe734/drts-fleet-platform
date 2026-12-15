import { createHash, randomUUID } from "node:crypto";
import {
  type BookingQualification,
  type BookingRequirements,
  type OwnedOrderRecord,
  type TrustedExecutionContext,
  type VoiceAgentToolCall,
  type VoiceCapabilityTokenClaims,
  type VoiceOperationReceiptView,
  type VoiceProposalEffect,
  type VoiceResolvedLocation,
  type VoiceToolErrorCode,
  type VoiceToolExecutionResult,
  verificationTargetSchema,
  voiceToolErrorCodeSchema,
} from "@drts/contracts";
import {
  beginPreflight,
  cancellationCommitted,
  bookingCommand,
  canPrepareVoiceChange,
  changesVehicleNeeds,
  assessChange,
  assignedChangeHash,
  isDispatched,
  lockAssignedChange,
  lockDispatch,
  replacementDispatchHash,
  isRebook,
  latestRequest,
  matchesRequest,
  matchesOriginalRoute,
  originalLuggageCount,
  originalPickupTime,
  isReplacementTask,
  replacementTaskRef,
  originalConditions,
  qualificationHash,
  rebookContacts,
  rebookEvent,
  rebookReadbackVersion,
  rebookRefs,
  rebookSeal,
  requestProjection,
  verifiedBinding,
  type RebookBinding,
  type RebookRequest,
} from "./voice-rebook-preflight";
import {
  unsubmittedReplacement,
  recordRebookFailure,
} from "./voice-rebook-confirmation";
import {
  hasBookingCapacity,
  lockRebookProducts,
  readCapacity,
  type CapacitySources,
} from "./voice-rebook-capacity";
import { ApiRequestError } from "../../common/api-envelope";
import { computePayloadHash } from "../../common/idempotency/canonical-json";
import { GeoCallScope, withGeoCallScope } from "../geo/geo.provider";
import { GeoService } from "../geo/geo.service";
import {
  VoiceLocationService,
  type ConversationalLocationStore,
  type ConversationalLocationTaskState,
  type ResolveLocationToolInput,
} from "../geo/voice-location.service";
import { newVoiceOrderDefaults } from "../owned-mobility/voice-order-preparation";
import { verifiedRebookPassengerHash } from "../owned-mobility/voice-booking-qualification";
import {
  DEFAULT_HISTORICAL_ORDER_LOOKBACK_DAYS,
  OwnedMobilityRepository,
  normalizePhoneForOwnershipMatch,
} from "../owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../owned-mobility/owned-mobility.service";
import { ComplaintService } from "../complaint/complaint.service";
import { PaymentRefundService } from "../passenger-app/payment/payment-refund.service";
import { PassengerOtpService } from "../passenger-app/otp/passenger-otp.service";
import { PassengerKnowledgeRetrievalService } from "../voice-passenger-knowledge/passenger-knowledge-retrieval.service";
import {
  deriveTrustedPassengerKnowledgeScope,
  defaultPassengerKnowledgeAuditSink,
  sanitizePassengerKnowledgeToolResult,
  sourceVersionsOf,
  type PassengerKnowledgeAuditSink,
} from "../voice-passenger-knowledge/passenger-knowledge-tool";
import type { FrequentPickupPlace } from "../callcenter-assist/frequent-places";
import {
  VoiceBookingRepository,
  type VoiceProposalRecord,
  type VoiceQueryExecutor,
  type VoiceSessionRecord,
  type VoiceResourceScopeRecord,
} from "./voice-booking.repository";
import {
  CALL_RESOURCE_LINK_OWNERSHIP_GRANT_BOUND_OPERATION,
  VoiceBookingAuthorizationService,
  isOrderWithinVoiceScope,
  extractTenantIdFromRuntimeMapping,
  resolveSessionConversationMode,
} from "./voice-booking-authorization.service";
import { VoiceBookingDraftService } from "./voice-booking-draft.service";
import { VoiceBookingCommandService } from "./voice-booking-command.service";
import { recordBookingAuditAndEnqueueFollowUp } from "./voice-command-runner.service";
import { VoiceCallbackService } from "./voice-callback.service";
import { VoiceConfirmationService } from "./voice-confirmation.service";
import { VoiceContactService } from "./voice-contact.service";
import { VoiceDispatchProjectionService } from "./voice-dispatch-projection.service";
import { VoiceGeoCallBudget } from "./voice-geo-call-budget";
import { VoiceHandoffToolPorts } from "./voice-handoff-tool-ports";
import { VoiceHandoffService } from "./voice-handoff.service";
import { VoicePolicyService } from "./voice-policy.service";
import {
  decryptDialogueSnapshotContent,
  encryptDialogueSnapshotContent,
  resolveDialogueSnapshotEncryptionKey,
} from "./voice-dialogue-snapshot-crypto";
import { readFinalizedCallRecording } from "./voice-recording-context";
import { VoiceSessionRepository } from "./voice-session.repository";
import { VoiceSessionService } from "./voice-session.service";
import type { VoiceToolDomainPorts } from "./voice-tool-gateway.service";

export type VoicePickupHints = (
  voiceSessionId: string,
) => Promise<FrequentPickupPlace[]>;

interface PendingVerificationChallenge {
  challengeRef: string;
  voiceSessionId: string;
  purpose:
    | "booking_access"
    | "case_access"
    | "refund_access"
    | "callback_contact";
  method: "sms_otp" | "voice_otp" | "callback_otp" | "agent_assisted";
  otpChallenge: string;
  destination: string;
  maskedDestination: string;
  expiresAt: string;
  resourceRefs: string[];
}

interface SealedEventPayload {
  keyVersion: string;
  nonce: string;
  ciphertext: string;
  authTag: string;
}

const IDENTITY_CHALLENGE_ISSUED_EVENT =
  "identity_verification_challenge_issued";
const IDENTITY_CHALLENGE_CONSUMED_EVENT =
  "identity_verification_challenge_consumed";
const IDENTITY_CONTACT_VERIFIED_EVENT =
  "identity_verification_contact_verified";

// Repo-scoped store for non-DB test harnesses so separate per-request
// `VoiceDomainToolPorts` instances sharing a repository share OTP challenges
// and verified callback contacts cleanly without leaking into plaintext events.
const REPO_CHALLENGES = new WeakMap<
  object,
  Map<string, PendingVerificationChallenge>
>();
const REPO_VERIFIED_CONTACTS = new WeakMap<object, Map<string, string>>();

function getRepoChallengeMap(
  repo: object,
): Map<string, PendingVerificationChallenge> {
  let map = REPO_CHALLENGES.get(repo);
  if (!map) {
    map = new Map();
    REPO_CHALLENGES.set(repo, map);
  }
  return map;
}

function getRepoVerifiedContactMap(repo: object): Map<string, string> {
  let map = REPO_VERIFIED_CONTACTS.get(repo);
  if (!map) {
    map = new Map();
    REPO_VERIFIED_CONTACTS.set(repo, map);
  }
  return map;
}

function parseSealedEventPayload(raw: unknown): SealedEventPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.keyVersion !== "string" ||
    typeof r.nonce !== "string" ||
    typeof r.ciphertext !== "string" ||
    typeof r.authTag !== "string"
  ) {
    return null;
  }
  return {
    keyVersion: r.keyVersion,
    nonce: r.nonce,
    ciphertext: r.ciphertext,
    authTag: r.authTag,
  };
}

class ConfirmedEffectRejectedError extends Error {
  readonly errorCode: VoiceToolErrorCode;
  readonly data?: Record<string, unknown>;

  constructor(input: {
    errorCode: VoiceToolErrorCode;
    message: string;
    data?: Record<string, unknown>;
  }) {
    super(input.message);
    this.name = "ConfirmedEffectRejectedError";
    this.errorCode = input.errorCode;
    if (input.data !== undefined) {
      this.data = input.data;
    }
  }
}

function assertValidScheduledWindowIso(
  pickupAt: string,
  nowMs = Date.now(),
):
  | { ok: true; requestedAtIso: string; windowEndIso: string }
  | { ok: false; message: string } {
  const requestedMs = Date.parse(pickupAt);
  if (!Number.isFinite(requestedMs)) {
    return {
      ok: false,
      message: "Scheduled pickup_at must be a valid ISO timestamp.",
    };
  }
  if (
    requestedMs <= nowMs + 5 * 60_000 ||
    requestedMs > nowMs + 30 * 24 * 60 * 60_000
  ) {
    return {
      ok: false,
      message:
        "Scheduled pickup time must be between 5 minutes and 30 days in the future.",
    };
  }
  return {
    ok: true,
    requestedAtIso: new Date(requestedMs).toISOString(),
    windowEndIso: new Date(requestedMs + 30 * 60_000).toISOString(),
  };
}

function buildRecoveredReceiptProjection(
  proposal: VoiceProposalRecord,
  receipt: VoiceOperationReceiptView,
): Record<string, unknown> {
  const resourceRef = receipt.resourceRef ?? null;
  const resourceField =
    proposal.effect === "create_customer_case" ||
    proposal.effect === "append_customer_case" ||
    proposal.effect === "submit_refund_review"
      ? "case_ref"
      : proposal.effect === "execute_policy_refund"
        ? "refund_ref"
        : proposal.effect === "schedule_callback"
          ? "callback_ref"
          : "booking_ref";
  return {
    effect: proposal.effect,
    operation_ref: receipt.operationRef ?? proposal.operationRef,
    task_ref: receipt.taskRef ?? proposal.taskRef,
    ...(resourceRef ? { [resourceField]: resourceRef } : {}),
    status:
      proposal.effect === "cancel_booking"
        ? "cancelled"
        : proposal.effect === "submit_refund_review"
          ? "review_submitted"
          : receipt.state,
    receipt_status: receipt.state,
    idempotent_replay: true,
  };
}

function maskPhone(phone: string): string {
  const trimmed = phone.trim();
  if (trimmed.length <= 4) return "****";
  return `${trimmed.slice(0, 4)}***${trimmed.slice(-3)}`;
}

function hashPayload(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function unwrapComplaintCaseResult(result: unknown): { caseNo: string } {
  if (
    result &&
    typeof result === "object" &&
    "data" in result &&
    (result as { data?: unknown }).data &&
    typeof (result as { data: { caseNo?: unknown } }).data.caseNo === "string"
  ) {
    return (result as { data: { caseNo: string } }).data;
  }
  return result as { caseNo: string };
}

function parseCallbackWindowSchedule(rawWindow: unknown): {
  scheduledAt: string | null;
  dueAt: string | null;
} {
  if (typeof rawWindow !== "string") {
    return { scheduledAt: null, dueAt: null };
  }
  const trimmed = rawWindow.trim();
  if (!trimmed) {
    return { scheduledAt: null, dueAt: null };
  }
  const rangeParts = trimmed.split(/\s*(?:\.\.|\/|to|~|至)\s*/i);
  if (rangeParts.length === 2) {
    const startMs = Date.parse(rangeParts[0]!);
    const endMs = Date.parse(rangeParts[1]!);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      return {
        scheduledAt: new Date(startMs).toISOString(),
        dueAt: new Date(endMs).toISOString(),
      };
    }
  }
  const singleMs = Date.parse(trimmed);
  if (Number.isFinite(singleMs)) {
    return {
      scheduledAt: new Date(singleMs).toISOString(),
      dueAt: new Date(singleMs + 30 * 60_000).toISOString(),
    };
  }
  return { scheduledAt: null, dueAt: null };
}

function isOrderCancelableWindow(order: OwnedOrderRecord): {
  cancelable: boolean;
  feeMinor: number | null;
  feeKnown: boolean;
  policyNote: string;
} {
  if (order.status === "cancelled" || order.status === "completed") {
    return {
      cancelable: false,
      feeMinor: 0,
      feeKnown: true,
      policyNote: `訂單狀態為 ${order.status}，無法再次取消。`,
    };
  }
  if (order.dispatchSemantics === "reservation" && order.cancelableUntil) {
    const deadlineMs = Date.parse(order.cancelableUntil);
    if (Number.isFinite(deadlineMs) && Date.now() > deadlineMs) {
      return {
        cancelable: false,
        feeMinor: 0,
        feeKnown: true,
        policyNote: `已超過可免費取消截止時間（${order.cancelableUntil}），須由客服協調。`,
      };
    }
  }
  const rawFee = (order as unknown as Record<string, unknown>)
    .cancellationFeeMinor;
  if (typeof rawFee === "number" && Number.isFinite(rawFee)) {
    const feeMinor = Math.max(0, Math.trunc(rawFee));
    return {
      cancelable: true,
      feeMinor,
      feeKnown: true,
      policyNote:
        feeMinor > 0
          ? `依該產品取消條款，取消費用為 ${feeMinor} 元。`
          : "依目前訂單階段與產品政策，本次取消免收手續費。",
    };
  }
  return {
    cancelable: true,
    feeMinor: null,
    feeKnown: false,
    policyNote:
      "尚未取得確定取消費用快照（費用依實際產品條款與派車階段為準，不能預先宣稱免費）。",
  };
}

/**
 * Single authoritative domain tool execution port covering all 19 canonical
 * tools (Doc 3 §2). Zero mock cancellation or hardcoded fees.
 */
export class VoiceDomainToolPorts implements VoiceToolDomainPorts {
  constructor(
    private readonly handoffPorts: VoiceHandoffToolPorts,
    private readonly geo: GeoService | undefined,
    private readonly dispatchProjection:
      | VoiceDispatchProjectionService
      | undefined,
    private readonly booking?: {
      sessions: VoiceSessionService;
      sessionRepository?: VoiceSessionRepository;
      contacts: VoiceContactService;
      repository: VoiceBookingRepository;
      drafts: VoiceBookingDraftService;
      confirmation: VoiceConfirmationService;
      credential: string;
      commands?: VoiceBookingCommandService;
    },
    private readonly pickupHints?: VoicePickupHints,
    private readonly knowledge?: {
      retrieval: PassengerKnowledgeRetrievalService;
      policy: VoicePolicyService;
      audit?: PassengerKnowledgeAuditSink;
    },
    private readonly domain?: CapacitySources & {
      locationService?: VoiceLocationService;
      ownedMobility?: OwnedMobilityService;
      ownedMobilityRepository?: OwnedMobilityRepository;
      complaints?: ComplaintService;
      paymentRefund?: PaymentRefundService;
      otp?: PassengerOtpService;
      callbacks?: VoiceCallbackService;
      handoffService?: VoiceHandoffService;
    },
  ) {}

  async executeToolCall(
    toolCall: VoiceAgentToolCall,
    context: {
      claims: VoiceCapabilityTokenClaims;
      trustedContext: TrustedExecutionContext;
      authorizedOrderIds: string[];
      verifiedCallScope?: {
        lineBindingId: string;
        resourceScope: {
          brandId: string;
          runtimeMapping: Record<string, unknown>;
        };
      } | null;
      signal: AbortSignal;
    },
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    context.signal.throwIfAborted();

    switch (toolCall.name) {
      case "request_handoff":
      case "get_handoff_status":
      case "cancel_handoff":
        return this.handoffPorts.executeHandoffTool(toolCall, {
          claims: context.claims,
          trustedContext: context.trustedContext,
          signal: context.signal,
        });

      case "search_service_knowledge":
        return this.handleSearchKnowledge(
          toolCall.args.query,
          context.claims.voiceSessionId,
          context.verifiedCallScope,
          corr,
          context.signal,
        );

      case "resolve_location":
        return this.handleResolveLocation(
          toolCall.args as ResolveLocationToolInput,
          context,
        );

      case "begin_identity_verification":
        return this.handleBeginIdentityVerification(toolCall.args, context);

      case "complete_identity_verification":
        return this.handleCompleteIdentityVerification(toolCall.args, context);

      case "list_bookings":
        return this.handleListBookings(toolCall.args, context);

      case "get_booking":
        return this.handleGetBooking(toolCall.args.booking_ref, context);

      case "prepare_booking":
        return this.handlePrepareBooking(toolCall.args, context);

      case "prepare_booking_change":
        return this.handlePrepareBookingChange(toolCall.args, context);

      case "prepare_booking_cancellation":
        return this.handlePrepareBookingCancellation(toolCall.args, context);

      case "present_confirmation":
        return this.handlePresentConfirmation(
          toolCall.args.proposal_ref,
          context,
        );

      case "respond_to_confirmation":
        return this.handleRespondToConfirmation(toolCall.args, context);

      case "get_operation_status":
        return this.handleGetOperationStatus(
          toolCall.args.operation_ref,
          context,
        );

      case "prepare_customer_case":
        return this.handlePrepareCustomerCase(toolCall.args, context);

      case "get_customer_case":
        return this.handleGetCustomerCase(toolCall.args, context);

      case "prepare_refund":
        return this.handlePrepareRefund(toolCall.args, context);

      case "prepare_callback":
        return this.handlePrepareCallback(toolCall.args, context);
    }
  }

  private ok(
    tool: VoiceAgentToolCall["name"],
    data: Record<string, unknown>,
    corr: string,
    suggestedNextActions?: VoiceAgentToolCall["name"][],
  ): VoiceToolExecutionResult {
    return {
      tool,
      outcome: "ok",
      data,
      ...(suggestedNextActions
        ? { suggested_next_actions: suggestedNextActions }
        : {}),
      correlation_ref: corr,
    };
  }

  private rejected(
    tool: VoiceAgentToolCall["name"],
    errorCode: VoiceToolErrorCode,
    message: string,
    corr: string,
    data: Record<string, unknown> = {},
  ): VoiceToolExecutionResult {
    return {
      tool,
      outcome: "rejected",
      error_code: errorCode,
      error_message: message,
      data,
      correlation_ref: corr,
    };
  }

  private unavailable(
    tool: VoiceAgentToolCall["name"],
    message: string,
    corr: string,
    data: Record<string, unknown> = {},
  ): VoiceToolExecutionResult {
    return {
      tool,
      outcome: "unavailable",
      error_code: "CAPABILITY_UNAVAILABLE",
      error_message: message,
      data,
      correlation_ref: corr,
    };
  }

  private async handleSearchKnowledge(
    query: string,
    voiceSessionId: string,
    verifiedCallScope:
      | {
          lineBindingId: string;
          resourceScope: {
            brandId: string;
            runtimeMapping: Record<string, unknown>;
          };
        }
      | null
      | undefined,
    corr: string,
    signal: AbortSignal,
  ): Promise<VoiceToolExecutionResult> {
    if (!this.knowledge) {
      return this.unavailable(
        "search_service_knowledge",
        "Passenger knowledge service is unavailable.",
        corr,
      );
    }
    const audit = this.knowledge.audit ?? defaultPassengerKnowledgeAuditSink;
    const correlationId = randomUUID();
    const auditedQuery =
      this.knowledge.policy.maskSensitiveData(query).maskedText;
    const scope = deriveTrustedPassengerKnowledgeScope(
      verifiedCallScope,
      new Date(),
    );
    if (!scope) {
      audit({
        query: auditedQuery,
        decision: "out_of_scope",
        sourceVersions: [],
        correlationId,
        voiceSessionId,
      });
      return this.ok(
        "search_service_knowledge",
        { status: "out_of_scope", evidence: [], correlationId },
        corr,
      );
    }
    signal.throwIfAborted();
    const result = await this.knowledge.retrieval.search(query, scope);
    signal.throwIfAborted();
    const sanitized = sanitizePassengerKnowledgeToolResult(result);
    audit({
      query: auditedQuery,
      decision: sanitized.status,
      sourceVersions: sourceVersionsOf(result),
      correlationId,
      voiceSessionId,
    });
    return this.ok(
      "search_service_knowledge",
      { ...sanitized, correlationId },
      corr,
    );
  }

  private async handleResolveLocation(
    input: ResolveLocationToolInput,
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const locService =
      this.domain?.locationService ??
      (this.geo ? new VoiceLocationService(this.geo) : undefined);
    const repo = this.booking?.repository;
    if (!locService || !repo) {
      return this.unavailable(
        "resolve_location",
        "Location resolution service is unavailable.",
        corr,
      );
    }
    const store: ConversationalLocationStore = {
      findLocationTaskByRef: (ref) =>
        repo.findLocationTaskByRef(
          ref,
        ) as Promise<ConversationalLocationTaskState | null>,
      upsertLocationTask: (row) =>
        repo.upsertLocationTask(
          row,
        ) as Promise<ConversationalLocationTaskState | null>,
      invalidateProposalsForTask: (sid, taskRef) =>
        repo.invalidateProposalsForTask(sid, taskRef),
    };
    const hints = this.pickupHints
      ? await this.pickupHints(context.claims.voiceSessionId).catch(() => [])
      : [];
    const hintAddresses = hints
      .map((h) =>
        typeof h.address === "string"
          ? h.address
          : (h.address?.address ?? h.label ?? ""),
      )
      .filter((s): s is string => s.length > 0);
    const runtimeMapping =
      context.verifiedCallScope?.resourceScope.runtimeMapping;
    const productKind =
      runtimeMapping?.runtimeProfileCode === "av_pilot"
        ? "autonomous"
        : "ordinary_taxi";
    const approvedAutonomousZoneIds = Array.isArray(
      runtimeMapping?.approvedPickupZones,
    )
      ? runtimeMapping.approvedPickupZones.map((z) => String(z))
      : undefined;

    // Bind the per-call Google Destinations budget to the gateway-verified
    // call identity (never a tool argument) before any geo provider request.
    const geoCallScope = new GeoCallScope(
      new VoiceGeoCallBudget(this.booking?.sessionRepository, {
        claims: context.claims,
        ...(context.verifiedCallScope !== undefined
          ? { verifiedCallScope: context.verifiedCallScope }
          : {}),
      }),
    );
    const outcome = await withGeoCallScope(geoCallScope, () =>
      locService.executeConversationalResolve({
        voiceSessionId: context.claims.voiceSessionId,
        input,
        store,
        productKind,
        ...(approvedAutonomousZoneIds ? { approvedAutonomousZoneIds } : {}),
        pickupHints: hintAddresses,
      }),
    );
    return {
      tool: "resolve_location",
      outcome: outcome.outcome,
      ...(outcome.errorCode ? { error_code: outcome.errorCode } : {}),
      data: outcome.data,
      correlation_ref: corr,
    };
  }

  private async handleBeginIdentityVerification(
    args: Extract<
      VoiceAgentToolCall,
      { name: "begin_identity_verification" }
    >["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const sid = context.claims.voiceSessionId;
    const repo = this.booking?.repository;
    if (!repo) {
      return this.unavailable(
        "begin_identity_verification",
        "Verification storage unavailable.",
        corr,
      );
    }
    const otpService = this.domain?.otp;
    if (!otpService || typeof otpService.request !== "function") {
      return this.unavailable(
        "begin_identity_verification",
        "OTP verification service unavailable.",
        corr,
      );
    }

    if (typeof repo.findSessionById === "function") {
      const session = await repo.findSessionById(sid);
      const modeCheck = this.checkSessionAllowsVerificationPurpose(
        session,
        args.purpose,
      );
      if (!modeCheck.ok) {
        return this.rejected(
          "begin_identity_verification",
          modeCheck.errorCode,
          modeCheck.message,
          corr,
          modeCheck.data,
        );
      }
    }

    let destination = "";
    if (args.target.kind === "claimed_contact") {
      destination = args.target.phone;
    } else {
      const targetContactRef = args.target.contact_ref;
      const grants = await repo.listActiveIdentityGrants(sid);
      const matched = grants.find((g) => g.contactRef === targetContactRef);
      const verifiedContact = matched
        ? await this.resolveVerifiedContactDestination(
            repo,
            sid,
            targetContactRef,
          )
        : null;
      if (!matched || !verifiedContact) {
        return this.rejected(
          "begin_identity_verification",
          "RESOURCE_NOT_ACCESSIBLE",
          "Unmasked verified contact destination is not available in this session.",
          corr,
        );
      }
      if (
        matched.purpose === "callback_contact" &&
        args.purpose !== "callback_contact"
      ) {
        return this.rejected(
          "begin_identity_verification",
          "RESOURCE_NOT_ACCESSIBLE",
          "Callback-only contact reference cannot be escalated to booking, case, or refund access.",
          corr,
        );
      }
      destination = verifiedContact.phone;
    }

    const dbBacked =
      typeof repo.isEnabled === "function" ? repo.isEnabled() : false;
    const encryptionKey = resolveDialogueSnapshotEncryptionKey();
    if (dbBacked && !encryptionKey) {
      return this.unavailable(
        "begin_identity_verification",
        "Identity challenge encryption is unconfigured.",
        corr,
      );
    }

    let otpResponse: { challenge?: string } | undefined;
    try {
      otpResponse = await otpService.request(
        {
          provider: "phone",
          purpose: "login",
          target: destination,
        },
        null,
        "127.0.0.1",
      );
    } catch (err) {
      if (err instanceof ApiRequestError && err.getStatus() === 400) {
        return this.rejected(
          "begin_identity_verification",
          "IDENTITY_REQUIRED",
          err.message,
          corr,
        );
      }
      return this.unavailable(
        "begin_identity_verification",
        err instanceof Error
          ? err.message
          : "Failed to dispatch OTP challenge.",
        corr,
      );
    }

    const challengeRef = `chal_${randomUUID().slice(0, 12)}`;
    const otpChallenge =
      typeof otpResponse?.challenge === "string" &&
      otpResponse.challenge.length > 0
        ? otpResponse.challenge
        : challengeRef;
    const expiresAt = new Date(Date.now() + 300_000).toISOString();
    const maskedDestination = maskPhone(destination);
    const challengeRecord: PendingVerificationChallenge = {
      challengeRef,
      voiceSessionId: sid,
      purpose: args.purpose,
      method: args.method,
      otpChallenge,
      destination,
      maskedDestination,
      expiresAt,
      resourceRefs: [],
    };

    const repoAny = repo as unknown as {
      appendApplicationEvent?: VoiceBookingRepository["appendApplicationEvent"];
    };
    if (
      encryptionKey &&
      typeof repoAny.appendApplicationEvent === "function" &&
      (dbBacked ||
        typeof (repo as unknown as { listApplicationEvents?: unknown })
          .listApplicationEvents === "function")
    ) {
      const sealed = encryptDialogueSnapshotContent(
        challengeRecord,
        encryptionKey,
        `${sid}:${challengeRef}`,
      );
      await repoAny.appendApplicationEvent({
        eventRef: `evt_${randomUUID().slice(0, 12)}`,
        voiceSessionId: sid,
        operationRef: challengeRef,
        causationRef: corr,
        eventType: IDENTITY_CHALLENGE_ISSUED_EVENT,
        publicProjection: {
          challenge_ref: challengeRef,
          purpose: args.purpose,
          method: args.method,
          masked_destination: maskedDestination,
          expires_at: expiresAt,
          sealed_payload: {
            keyVersion: sealed.keyVersion,
            nonce: sealed.nonce.toString("base64"),
            ciphertext: sealed.ciphertext.toString("base64"),
            authTag: sealed.authTag.toString("base64"),
          },
        },
        occurredAt: new Date().toISOString(),
      });
    } else {
      getRepoChallengeMap(repo).set(`${sid}:${challengeRef}`, challengeRecord);
    }

    return this.ok(
      "begin_identity_verification",
      {
        challenge_ref: challengeRef,
        purpose: args.purpose,
        method: args.method,
        masked_destination: maskedDestination,
        expires_at: expiresAt,
      },
      corr,
      ["complete_identity_verification"],
    );
  }

  private async handleCompleteIdentityVerification(
    args: Extract<
      VoiceAgentToolCall,
      { name: "complete_identity_verification" }
    >["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const sid = context.claims.voiceSessionId;
    const repo = this.booking?.repository;
    if (!repo) {
      return this.unavailable(
        "complete_identity_verification",
        "Verification storage unavailable.",
        corr,
      );
    }
    const otpService = this.domain?.otp;
    if (!otpService || typeof otpService.verify !== "function") {
      return this.unavailable(
        "complete_identity_verification",
        "OTP verification service unavailable.",
        corr,
      );
    }

    const challenge = await this.loadPendingChallenge(
      repo,
      sid,
      args.challenge_ref,
    );
    if (
      !challenge ||
      challenge.voiceSessionId !== sid ||
      Date.parse(challenge.expiresAt) <= Date.now()
    ) {
      return this.rejected(
        "complete_identity_verification",
        "IDENTITY_REQUIRED",
        "Verification code is invalid or expired.",
        corr,
      );
    }

    if (typeof repo.findSessionById === "function") {
      const session = await repo.findSessionById(sid);
      const modeCheck = this.checkSessionAllowsVerificationPurpose(
        session,
        challenge.purpose,
      );
      if (!modeCheck.ok) {
        return this.rejected(
          "complete_identity_verification",
          modeCheck.errorCode,
          modeCheck.message,
          corr,
          modeCheck.data,
        );
      }
    }

    try {
      await otpService.verify(
        {
          provider: "phone",
          target: challenge.destination,
          code: args.code.trim(),
          challenge: challenge.otpChallenge,
        },
        null,
      );
    } catch {
      return this.rejected(
        "complete_identity_verification",
        "IDENTITY_REQUIRED",
        "Verification code is invalid or expired.",
        corr,
      );
    }

    await this.consumePendingChallenge(repo, sid, args.challenge_ref, corr);

    const isCallbackOnly = challenge.purpose === "callback_contact";
    let grantPlans: Array<{
      actorRole: "passenger" | "booker" | "callback_recipient";
      allowedResourceRefs: string[];
    }> = [
      {
        actorRole: isCallbackOnly ? "callback_recipient" : "passenger",
        allowedResourceRefs: [],
      },
    ];
    if (!isCallbackOnly) {
      const authService = new VoiceBookingAuthorizationService(
        repo,
        this.domain?.ownedMobilityRepository,
      );
      const dbBackedRepo =
        typeof repo.isEnabled === "function" &&
        repo.isEnabled() &&
        typeof (repo as unknown as { withTransaction?: unknown })
          .withTransaction === "function";
      const dbBackedOwnedRepo =
        typeof this.domain?.ownedMobilityRepository?.isEnabled === "function" &&
        this.domain.ownedMobilityRepository.isEnabled();
      const fallbackOrders =
        !dbBackedRepo &&
        !dbBackedOwnedRepo &&
        typeof this.domain?.ownedMobility?.listOrdersForRead === "function"
          ? await this.domain.ownedMobility
              .listOrdersForRead(undefined, {
                createdSince: new Date(
                  Date.now() -
                    DEFAULT_HISTORICAL_ORDER_LOOKBACK_DAYS * 86_400_000,
                ),
              })
              .catch(() => [])
          : undefined;
      const resolved =
        await authService.resolveAuthorizedHistoricalOrdersForVerifiedPhone({
          voiceSessionId: sid,
          resourceScopeId: context.claims.resourceScopeId,
          verifiedPhone: challenge.destination,
          purpose: challenge.purpose,
          verifiedScopeFallback:
            context.verifiedCallScope?.resourceScope ?? null,
          ...(this.domain?.ownedMobilityRepository
            ? { ownedMobilityRepository: this.domain.ownedMobilityRepository }
            : {}),
          ...(fallbackOrders ? { fallbackOrders } : {}),
        });
      const rolePlans: typeof grantPlans = [];
      if (resolved.orderIdsByRole.passenger.length > 0) {
        rolePlans.push({
          actorRole: "passenger",
          allowedResourceRefs: resolved.orderIdsByRole.passenger,
        });
      }
      if (resolved.orderIdsByRole.booker.length > 0) {
        rolePlans.push({
          actorRole: "booker",
          allowedResourceRefs: resolved.orderIdsByRole.booker,
        });
      }
      if (rolePlans.length > 0) {
        grantPlans = rolePlans;
      }
    }

    const normalizedSubjectPhone =
      normalizePhoneForOwnershipMatch(challenge.destination) ||
      challenge.destination;
    const subjectRef = isCallbackOnly
      ? null
      : `pax_${hashPayload(normalizedSubjectPhone).slice(0, 12)}`;
    const contactRef = `cref_${randomUUID().slice(0, 12)}`;
    const expiresAt = new Date(Date.now() + 1_800_000).toISOString();
    const createPlannedGrants = async (tx?: VoiceQueryExecutor) => {
      const created = [];
      for (const plan of grantPlans) {
        const grantRef = `grant_${randomUUID().slice(0, 12)}`;
        const grantInput = {
          grantRef,
          voiceSessionId: sid,
          purpose: challenge.purpose,
          subjectRef,
          actorRole: plan.actorRole,
          contactRef,
          maskedDestination: challenge.maskedDestination,
          verifiedMethod: challenge.method,
          accountVerified: !isCallbackOnly,
          allowedResourceRefs: plan.allowedResourceRefs,
          expiresAt,
        };
        const stored = tx
          ? await repo.createIdentityGrant(grantInput, tx)
          : await repo.createIdentityGrant(grantInput);
        created.push(stored);
      }
      return created;
    };
    const dbBackedForGrantTx =
      typeof repo.isEnabled === "function" &&
      repo.isEnabled() &&
      typeof (repo as unknown as { withTransaction?: unknown })
        .withTransaction === "function";
    const txResult = dbBackedForGrantTx
      ? await repo.withTransaction(async (tx) => {
          await tx.query(
            "SELECT voice_session_id FROM voice.session WHERE voice_session_id = $1 FOR UPDATE",
            [sid],
          );
          const liveSession = await repo.findSessionById(sid, tx);
          const modeCheck = this.checkSessionAllowsVerificationPurpose(
            liveSession,
            challenge.purpose,
          );
          if (!modeCheck.ok) {
            return { ok: false as const, check: modeCheck };
          }
          return {
            ok: true as const,
            grants: await createPlannedGrants(tx),
          };
        })
      : await (async () => {
          if (typeof repo.findSessionById === "function") {
            const liveSession = await repo.findSessionById(sid);
            const modeCheck = this.checkSessionAllowsVerificationPurpose(
              liveSession,
              challenge.purpose,
            );
            if (!modeCheck.ok) {
              return { ok: false as const, check: modeCheck };
            }
          }
          return {
            ok: true as const,
            grants: await createPlannedGrants(),
          };
        })();
    if (!txResult.ok) {
      return this.rejected(
        "complete_identity_verification",
        txResult.check.errorCode,
        txResult.check.message,
        corr,
        txResult.check.data,
      );
    }
    const createdGrants = txResult.grants;
    const primaryGrant = createdGrants[0]!;
    await this.storeVerifiedContactDestination(
      repo,
      sid,
      contactRef,
      challenge.destination,
      corr,
    );

    return this.ok(
      "complete_identity_verification",
      {
        grant_ref: primaryGrant.grantRef,
        ...(createdGrants.length > 1
          ? {
              grant_refs: createdGrants.map((g) => g.grantRef),
              grants: createdGrants.map((g) => ({
                grant_ref: g.grantRef,
                actor_role: g.actorRole,
              })),
            }
          : {}),
        purpose: primaryGrant.purpose,
        actor_role: primaryGrant.actorRole,
        contact_ref: primaryGrant.contactRef,
        masked_destination: primaryGrant.maskedDestination,
        account_verified: primaryGrant.accountVerified,
        expires_at: primaryGrant.expiresAt,
      },
      corr,
    );
  }

  private async loadPendingChallenge(
    repo: VoiceBookingRepository,
    sid: string,
    challengeRef: string,
  ): Promise<PendingVerificationChallenge | null> {
    const repoAny = repo as unknown as {
      listApplicationEvents?: VoiceBookingRepository["listApplicationEvents"];
    };
    const encryptionKey = resolveDialogueSnapshotEncryptionKey();
    if (encryptionKey && typeof repoAny.listApplicationEvents === "function") {
      const events = await repoAny.listApplicationEvents(sid, 0);
      const consumed = events.some(
        (ev) =>
          ev.eventType === IDENTITY_CHALLENGE_CONSUMED_EVENT &&
          ev.operationRef === challengeRef,
      );
      if (consumed) return null;
      const issued = [...events]
        .reverse()
        .find(
          (ev) =>
            ev.eventType === IDENTITY_CHALLENGE_ISSUED_EVENT &&
            ev.operationRef === challengeRef,
        );
      const sealed = parseSealedEventPayload(
        issued?.publicProjection?.sealed_payload,
      );
      if (sealed) {
        try {
          return decryptDialogueSnapshotContent(
            {
              keyVersion: sealed.keyVersion,
              nonce: Buffer.from(sealed.nonce, "base64"),
              ciphertext: Buffer.from(sealed.ciphertext, "base64"),
              authTag: Buffer.from(sealed.authTag, "base64"),
            },
            (version) =>
              version === encryptionKey.version ? encryptionKey.key : null,
            `${sid}:${challengeRef}`,
          ) as PendingVerificationChallenge;
        } catch {
          return null;
        }
      }
    }
    return getRepoChallengeMap(repo).get(`${sid}:${challengeRef}`) ?? null;
  }

  private async consumePendingChallenge(
    repo: VoiceBookingRepository,
    sid: string,
    challengeRef: string,
    corr: string,
  ): Promise<void> {
    getRepoChallengeMap(repo).delete(`${sid}:${challengeRef}`);
    const dbBacked =
      typeof repo.isEnabled === "function" ? repo.isEnabled() : false;
    const repoAny = repo as unknown as {
      appendApplicationEvent?: VoiceBookingRepository["appendApplicationEvent"];
    };
    if (
      typeof repoAny.appendApplicationEvent === "function" &&
      (dbBacked ||
        (resolveDialogueSnapshotEncryptionKey() !== null &&
          typeof (repo as unknown as { listApplicationEvents?: unknown })
            .listApplicationEvents === "function"))
    ) {
      await repoAny.appendApplicationEvent({
        eventRef: `evt_${randomUUID().slice(0, 12)}`,
        voiceSessionId: sid,
        operationRef: challengeRef,
        causationRef: corr,
        eventType: IDENTITY_CHALLENGE_CONSUMED_EVENT,
        publicProjection: { challenge_ref: challengeRef },
        occurredAt: new Date().toISOString(),
      });
    }
  }

  private async storeVerifiedContactDestination(
    repo: VoiceBookingRepository,
    sid: string,
    contactRef: string,
    phone: string,
    corr: string,
  ): Promise<void> {
    const dbBacked =
      typeof repo.isEnabled === "function" ? repo.isEnabled() : false;
    const encryptionKey = resolveDialogueSnapshotEncryptionKey();
    const repoAny = repo as unknown as {
      appendApplicationEvent?: VoiceBookingRepository["appendApplicationEvent"];
    };
    if (
      encryptionKey &&
      typeof repoAny.appendApplicationEvent === "function" &&
      (dbBacked ||
        typeof (repo as unknown as { listApplicationEvents?: unknown })
          .listApplicationEvents === "function")
    ) {
      const sealed = encryptDialogueSnapshotContent(
        { contactRef, phone },
        encryptionKey,
        `${sid}:${contactRef}`,
      );
      await repoAny.appendApplicationEvent({
        eventRef: `evt_${randomUUID().slice(0, 12)}`,
        voiceSessionId: sid,
        operationRef: contactRef,
        causationRef: corr,
        eventType: IDENTITY_CONTACT_VERIFIED_EVENT,
        publicProjection: {
          contact_ref: contactRef,
          masked_destination: maskPhone(phone),
          sealed_payload: {
            keyVersion: sealed.keyVersion,
            nonce: sealed.nonce.toString("base64"),
            ciphertext: sealed.ciphertext.toString("base64"),
            authTag: sealed.authTag.toString("base64"),
          },
        },
        occurredAt: new Date().toISOString(),
      });
      return;
    }
    getRepoVerifiedContactMap(repo).set(`${sid}:${contactRef}`, phone);
  }

  private async resolveVerifiedContactDestination(
    repo: VoiceBookingRepository,
    sid: string,
    contactRef: string,
    tx?: VoiceQueryExecutor,
  ): Promise<{ phone: string; eventRef: string | null } | null> {
    const encryptionKey = resolveDialogueSnapshotEncryptionKey();
    const repoAny = repo as unknown as {
      listApplicationEvents?: VoiceBookingRepository["listApplicationEvents"];
    };
    if (encryptionKey && typeof repoAny.listApplicationEvents === "function") {
      const events = await repoAny.listApplicationEvents(sid, 0, tx);
      const matched = [...events]
        .reverse()
        .find(
          (ev) =>
            ev.eventType === IDENTITY_CONTACT_VERIFIED_EVENT &&
            ev.operationRef === contactRef,
        );
      const sealed = parseSealedEventPayload(
        matched?.publicProjection?.sealed_payload,
      );
      if (matched && sealed) {
        try {
          const decrypted = decryptDialogueSnapshotContent(
            {
              keyVersion: sealed.keyVersion,
              nonce: Buffer.from(sealed.nonce, "base64"),
              ciphertext: Buffer.from(sealed.ciphertext, "base64"),
              authTag: Buffer.from(sealed.authTag, "base64"),
            },
            (version) =>
              version === encryptionKey.version ? encryptionKey.key : null,
            `${sid}:${contactRef}`,
          ) as { contactRef?: unknown; phone?: unknown };
          if (
            decrypted?.contactRef === contactRef &&
            typeof decrypted.phone === "string" &&
            decrypted.phone.trim()
          ) {
            return { phone: decrypted.phone, eventRef: matched.eventRef };
          }
        } catch {
          return null;
        }
      }
    }
    const phone = getRepoVerifiedContactMap(repo).get(`${sid}:${contactRef}`);
    return phone ? { phone, eventRef: null } : null;
  }

  private async handleListBookings(
    _args: Extract<VoiceAgentToolCall, { name: "list_bookings" }>["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    if (context.authorizedOrderIds.length === 0) {
      const repo = this.booking?.repository;
      const hasActiveBookingGrant =
        repo && typeof repo.listActiveIdentityGrants === "function"
          ? (
              await repo.listActiveIdentityGrants(
                context.claims.voiceSessionId,
                "booking_access",
              )
            ).some(
              (g) =>
                g.purpose === "booking_access" &&
                !g.revokedAt &&
                (!g.expiresAt || Date.parse(g.expiresAt) > Date.now()),
            )
          : false;
      if (hasActiveBookingGrant) {
        return this.ok("list_bookings", { bookings: [] }, corr);
      }
      return {
        tool: "list_bookings",
        outcome: "needs_identity",
        error_code: "IDENTITY_REQUIRED",
        error_message:
          "No bookings are bound to this call yet; complete identity verification to look up historical bookings.",
        data: { bookings: [] },
        suggested_next_actions: ["begin_identity_verification"],
        correlation_ref: corr,
      };
    }

    const items: Array<Record<string, unknown>> = [];
    for (const orderId of context.authorizedOrderIds) {
      const order = this.domain?.ownedMobility
        ? await this.domain.ownedMobility
            .getOrderForRead(orderId)
            .catch(() => null)
        : null;
      const proj = this.dispatchProjection
        ? await this.dispatchProjection
            .projectDispatch(orderId)
            .catch(() => null)
        : null;
      items.push({
        booking_ref: orderId,
        status: order?.status ?? (proj ? "active" : "unknown"),
        dispatch_announcement: proj?.announcement ?? null,
        pickup_address: order?.pickup?.address ?? null,
        dropoff_address: order?.dropoff?.address ?? null,
        ...originalPickupTime(order),
      });
    }
    return this.ok("list_bookings", { bookings: items }, corr);
  }

  private async handleGetBooking(
    bookingRef: string,
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    if (!context.authorizedOrderIds.includes(bookingRef)) {
      return this.rejected(
        "get_booking",
        "RESOURCE_NOT_ACCESSIBLE",
        "The requested booking is not accessible under this session.",
        corr,
      );
    }
    const order = this.domain?.ownedMobility
      ? await this.domain.ownedMobility
          .getOrderForRead(bookingRef)
          .catch(() => null)
      : null;
    const proj = this.dispatchProjection
      ? await this.dispatchProjection
          .projectDispatch(bookingRef)
          .catch(() => null)
      : null;
    if (!order && !proj) {
      return this.rejected(
        "get_booking",
        "RESOURCE_NOT_ACCESSIBLE",
        "The requested booking is not accessible under this session.",
        corr,
      );
    }
    return this.ok(
      "get_booking",
      {
        booking_ref: bookingRef,
        status: order?.status ?? "active",
        order_version: order?.aggregateVersion ?? 1,
        ...(order && order.orderId === bookingRef
          ? {
              replacement_task_ref: replacementTaskRef(
                context.claims.voiceSessionId,
                order,
              ),
            }
          : {}),
        service_product_code: order?.serviceProductCode ?? null,
        passenger_count: order?.bookingRequirements?.passengerCount ?? null,
        luggage_count: order ? originalLuggageCount(order) : null,
        luggage_size: order?.bookingRequirements?.luggageSize ?? null,
        required_capabilities:
          order?.bookingRequirements?.requiredCapabilities ?? null,
        dispatch_announcement: proj?.announcement ?? null,
        pickup_address: order?.pickup?.address ?? null,
        dropoff_address: order?.dropoff?.address ?? null,
        ...originalPickupTime(order),
        data_as_of: new Date().toISOString(),
      },
      corr,
    );
  }

  private async handlePrepareBooking(
    args: Extract<VoiceAgentToolCall, { name: "prepare_booking" }>["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const repo = this.booking?.repository;
    if (!repo || !this.booking) {
      return this.unavailable(
        "prepare_booking",
        "Booking preparation service unavailable.",
        corr,
      );
    }

    const session = await repo.findSessionById(context.claims.voiceSessionId);
    if (!session) {
      return this.rejected(
        "prepare_booking",
        "OWNER_CHANGED",
        "Session unavailable.",
        corr,
      );
    }

    let request: RebookRequest | null = null;
    if (args.task_ref && isReplacementTask(args.task_ref)) {
      const sid = context.claims.voiceSessionId;
      request = await beginPreflight(
        repo,
        sid,
        args.task_ref,
        this.deterministicRef("rebook", sid, "prepare_booking", corr),
        context.authorizedOrderIds,
        context.claims.leaseEpoch,
      );
      if (!request)
        return this.rejected(
          "prepare_booking",
          "RESOURCE_NOT_ACCESSIBLE",
          "無法核對本次換車要求。",
          corr,
        );
    }

    const pickupLoc = await this.findLocationByLocationRef(
      context.claims.voiceSessionId,
      args.pickup_location_ref,
    );
    const dropoffLoc = await this.findLocationByLocationRef(
      context.claims.voiceSessionId,
      args.dropoff_location_ref,
    );
    if (!pickupLoc || !dropoffLoc) {
      return this.rejected(
        "prepare_booking",
        "LOCATION_AMBIGUOUS",
        "Pickup or dropoff location_ref is invalid or expired; re-resolve location first.",
        corr,
      );
    }
    const scope = await repo.findResourceScopeById(
      context.claims.resourceScopeId,
    );
    if (!scope)
      return this.unavailable(
        "prepare_booking",
        "Resource scope unavailable.",
        corr,
      );

    const taskRef =
      args.task_ref ??
      this.deterministicRef(
        "task",
        context.claims.voiceSessionId,
        "prepare_booking",
        corr,
      );
    const operationRef = this.deterministicRef(
      "op_book",
      context.claims.voiceSessionId,
      "prepare_booking",
      corr,
    );
    const proposalRef = this.deterministicRef(
      "prop",
      context.claims.voiceSessionId,
      "prepare_booking",
      corr,
    );
    const timingLabel =
      args.timing.mode === "scheduled"
        ? `預約時間 ${args.timing.pickup_at} (${args.timing.time_zone})`
        : "即時叫車";
    // Read back the same display address the driver receives, including
    // passenger directions. The provider's normalized address omits them.
    const readbackAddress = (location: Record<string, unknown>) => {
      const address = location.address as
        | VoiceResolvedLocation["address"]
        | undefined;
      return address?.address || address?.normalizedAddress;
    };
    const pickupAddr = readbackAddress(pickupLoc) || "已驗證上車點";
    const dropoffAddr = readbackAddress(dropoffLoc) || "已驗證下車點";
    const authoritativeReadback = `請確認本次${timingLabel}：上車地點 ${pickupAddr}，下車地點 ${dropoffAddr}，乘客 ${args.passenger_count} 位${args.required_capabilities?.length ? `，需求 ${args.required_capabilities.join("、")}` : ""}。如果資料正確請告訴我確認。`;

    const payload = {
      taskRef,
      qualificationScope: {
        resourceScopeId: scope.scopeId,
        scopeVersion: scope.version,
      },
      pickupLocation: pickupLoc,
      dropoffLocation: dropoffLoc,
      timing: args.timing,
      passengerCount: args.passenger_count,
      luggageCount: args.luggage_count ?? 0,
      luggageSize: args.luggage_size ?? "standard",
      requiredCapabilities: args.required_capabilities ?? [],
      productPreference: args.product_preference ?? "ordinary_taxi",
      passengerInstructions: args.passenger_instructions ?? null,
    };
    if (request) {
      return this.prepareReplacement(
        request,
        args,
        context,
        session.callId,
        scope,
        payload,
        `${timingLabel}，上車地點 ${pickupAddr}，下車地點 ${dropoffAddr}，乘客 ${args.passenger_count} 位，行李 ${payload.luggageCount} 件`,
      );
    }
    const payloadHash = hashPayload(payload);
    const expiresAt = new Date(Date.now() + 180_000).toISOString();

    const intent = await repo.createOrGetTaskIntent({
      voiceSessionId: context.claims.voiceSessionId,
      taskRef,
      operationRef,
      action: "create_owned_order",
      effect: "create_booking",
    });

    const proposal = await repo.createProposal({
      proposalRef,
      voiceSessionId: context.claims.voiceSessionId,
      intentId: intent.intentId,
      taskRef,
      operationRef,
      proposalVersion: 1,
      effect: "create_booking",
      resourceRefs: [],
      payload,
      payloadHash,
      resourceVersions: {},
      policyVersion: `scope-v${scope.version}`,
      locationEvidenceRefs: [
        args.pickup_location_ref,
        args.dropoff_location_ref,
      ],
      authoritativeReadback,
      readbackVersion: "v1",
      confirmationPurpose: "create_booking",
      expiresAt,
    });

    return this.ok(
      "prepare_booking",
      {
        task_ref: taskRef,
        operation_ref: operationRef,
        proposal_ref: proposal.proposalRef,
        effect: "create_booking",
        timing_mode: args.timing.mode,
        authoritative_readback: authoritativeReadback,
        expires_at: expiresAt,
      },
      corr,
      ["present_confirmation"],
    );
  }

  // The catalogs are locked and qualifyResolved has refreshed the same
  // service. Recheck time-dependent conditions synchronously in ORDERCORE's
  // precondition as even the final aggregate read can cross a deadline.
  private stillQualified(result: {
    bookingQualification: BookingQualification;
    bookingRequirements: BookingRequirements;
  }) {
    const q = result.bookingQualification;
    const products = this.domain?.products;
    if (
      !products ||
      !(Date.parse(q.validUntil) > Date.now()) ||
      (q.timingMode === "scheduled" &&
        !assertValidScheduledWindowIso(q.requestedAt).ok)
    )
      return false;
    const product = products.getRuntimeServiceProductByType(
      q.serviceProductCode,
    );
    if (
      !product?.active ||
      product.timing !==
        (q.timingMode === "scheduled" ? "reservation" : "realtime")
    )
      return false;
    try {
      const policy = products.assertRuntimeProfileServiceProductActive(
        q.runtimeProfileCode,
        q.serviceProductCode,
      );
      return (
        result.bookingRequirements.policyVersion ===
        `voice-v1:${q.scopeVersion}:${policy.updatedAt}:${product.updatedAt}`
      );
    } catch (error) {
      if (error instanceof ApiRequestError) return false;
      throw error;
    }
  }

  private async qualifyReplacement(
    original: OwnedOrderRecord,
    payload: Record<string, unknown>,
    locations: string[],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
    tx?: VoiceQueryExecutor,
  ) {
    const sid = context.claims.voiceSessionId;
    const [pickupRef, dropoffRef] = locations;
    const contacts = rebookContacts(original);
    if (
      !contacts ||
      !pickupRef ||
      !dropoffRef ||
      !this.booking?.commands?.enqueue ||
      !this.domain?.ownedMobility?.createVoiceOrder ||
      !this.booking.drafts?.qualifyResolved
    )
      return null;
    const [phone, pickup, dropoff] = await Promise.all([
      this.booking.sessionRepository?.findAssertedCallerPhone(sid),
      this.findLocationByLocationRef(sid, pickupRef, tx),
      this.findLocationByLocationRef(sid, dropoffRef, tx),
    ]);
    if (
      !phone?.trim() ||
      !pickup ||
      !dropoff ||
      computePayloadHash([pickup, dropoff]) !==
        computePayloadHash([payload.pickupLocation, payload.dropoffLocation]) ||
      (typeof payload.pickupPointRef === "string" &&
        !this.isPickupPointRefConsistent(pickup, payload.pickupPointRef))
    )
      return null;
    const timing = payload.timing as Extract<
      VoiceAgentToolCall,
      { name: "prepare_booking" }
    >["args"]["timing"];
    if (timing.mode === "scheduled" && timing.time_zone !== "Asia/Taipei")
      return null;
    try {
      const taxi =
        original.serviceProductCode === "taxi_realtime" ||
        original.serviceProductCode === "taxi_reservation";
      // Use ORDERCORE's assignment/task/job/order lock order. During
      // cancellation these locks and the matrix lock live until outer commit.
      // Previews release their short-lived assignment read before playback.
      let locked;
      if (taxi || tx) {
        const orders = this.domain.ownedMobilityRepository;
        if (!orders) return null;
        const lock = (client: VoiceQueryExecutor) =>
          lockDispatch(orders, client, original.orderId);
        locked = tx
          ? await lock(tx)
          : await this.booking.repository.withTransaction(lock);
        if (
          !locked ||
          originalConditions(locked.order) !== originalConditions(original)
        )
          return null;
      }
      const capacity = await readCapacity(this.domain, tx);
      if (tx) await lockRebookProducts(tx);
      if (taxi && locked?.assignment && original.bookingQualification) {
        await capacity?.vehicles.prepareVehicleCapabilities([
          locked.assignment.vehicleId,
        ]);
        await this.domain.products?.prepareRuntimeProfileServiceProduct(
          "ordinary_taxi",
          original.bookingQualification.serviceProductCode,
        );
      }
      const command = bookingCommand(
        payload,
        pickup,
        dropoff,
        contacts,
        timing.mode === "scheduled"
          ? timing.pickup_at
          : new Date().toISOString(),
      );
      const result = await this.booking.drafts.qualifyResolved(
        sid,
        command,
        tx,
      );
      if (
        taxi &&
        (original.bookingQualification?.resourceScopeId !==
          result.bookingQualification.resourceScopeId ||
          (original.status !== "assigned" &&
            original.status !== "driver_accepted"))
      )
        return null;
      if (!this.stillQualified(result) || !hasBookingCapacity(capacity, result))
        return null;
      const dispatchHash =
        taxi && locked
          ? replacementDispatchHash(
              original,
              locked,
              result.bookingRequirements,
              capacity,
            )
          : null;
      if (taxi && !dispatchHash) return null;
      return { ...result, callerPhone: phone, capacity, dispatchHash, locked };
    } catch (err) {
      if (err instanceof ApiRequestError) return null;
      throw err;
    }
  }

  private async prepareReplacement(
    request: RebookRequest,
    args: Extract<VoiceAgentToolCall, { name: "prepare_booking" }>["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
    callId: string,
    voiceScope: VoiceResourceScopeRecord,
    booking: Record<string, unknown>,
    trip: string,
  ) {
    const { voiceSessionId: sid, leaseEpoch } = context.claims;
    const corr = context.trustedContext.executionRef;
    const repo = this.booking!.repository;
    const bookingRef = request.publicProjection.booking_ref;
    if (
      !request.attemptRef ||
      !request.taskRef ||
      request.taskRef !== args.task_ref ||
      typeof bookingRef !== "string" ||
      !context.authorizedOrderIds.includes(bookingRef)
    ) {
      return this.rejected(
        "prepare_booking",
        "RESOURCE_NOT_ACCESSIBLE",
        "無法核對本次換車要求。",
        corr,
      );
    }
    const authorization = await new VoiceBookingAuthorizationService(
      repo,
      this.domain?.ownedMobilityRepository,
    ).resolveOrderMutationAuthorization({
      voiceSessionId: sid,
      resourceScopeId: context.claims.resourceScopeId,
      orderId: bookingRef,
    });
    if (!authorization.authorized) {
      return this.rejected(
        "prepare_booking",
        "RESOURCE_NOT_ACCESSIBLE",
        "無法核對原單的換車授權。",
        corr,
      );
    }
    const order = await this.domain?.ownedMobility
      ?.getOrderForRead(bookingRef)
      .catch(() => null);
    const scope = booking.qualificationScope as {
      resourceScopeId: string;
      scopeVersion: number;
    };
    if (
      !order?.aggregateVersion ||
      order.orderId !== bookingRef ||
      !isOrderWithinVoiceScope(order, {
        brandId: voiceScope.brandId,
        resourceScopeId: voiceScope.scopeId,
        operatingUnitId: voiceScope.operatingUnitId,
        tenantId: extractTenantIdFromRuntimeMapping(voiceScope.runtimeMapping),
      }) ||
      !order.serviceProductCode ||
      !args.product_preference ||
      !isOrderCancelableWindow(order).cancelable ||
      !matchesRequest(
        request,
        args,
        order,
        callId,
        leaseEpoch,
        scope.resourceScopeId,
        scope.scopeVersion,
      )
    ) {
      return this.rejected(
        "prepare_booking",
        "ORDER_VERSION_CHANGED",
        "無法核對原單或換車條件，原單保留。請補齊接送點、時間、人數、行李及特殊需求，仍無法核對時請轉人工。",
        corr,
      );
    }
    if (
      args.booker_contact_ref ||
      args.passenger_contact_ref ||
      !rebookContacts(order)
    ) {
      return this.unavailable(
        "prepare_booking",
        "無法核對原單乘客與聯絡資料，原單保留，請轉人工協助。",
        corr,
      );
    }
    const locations = [args.pickup_location_ref, args.dropoff_location_ref];
    const payload = {
      ...booking,
      taskRef: request.taskRef,
      pickupPointRef: args.pickup_point_ref ?? null,
    };
    const result = await this.qualifyReplacement(
      order,
      payload,
      locations,
      context,
    );
    if (
      !result ||
      !matchesOriginalRoute(request, order, result.bookingQualification) ||
      result.bookingQualification.serviceProductCode ===
        order.serviceProductCode
    ) {
      return this.unavailable(
        "prepare_booking",
        "無法核實新產品、車型、人數或服務資格，原單保留，請轉人工協助。",
        corr,
      );
    }
    const q = result.bookingQualification;
    const expiresAt = new Date(
      Math.min(
        Date.parse(String(request.publicProjection.expires_at)),
        Date.parse(q.validUntil),
      ),
    ).toISOString();
    const rebook: RebookBinding = {
      attemptRef: request.attemptRef,
      bookingRef,
      identityGrantRef: authorization.grantRef,
      originalVersion: order.aggregateVersion,
      originalStatus: order.status,
      originalHash: originalConditions(order),
      dispatchHash: result.dispatchHash,
      qualificationHash: qualificationHash(result),
      product: q.serviceProductCode,
      lease: leaseEpoch,
      callId,
      expiresAt,
    };
    const refs = rebookRefs(request.attemptRef);
    const driverContact =
      result.bookingRequirements.driverContactRole === "booker"
        ? "代訂人"
        : "乘客";
    const summary = `一般計程車，${trip}。沿用原單乘客及代訂資料，司機聯絡${driverContact}`;
    const readback = `原訂單 ${bookingRef} 的取消與重訂分開處理。請另行確認是否建立新訂單：${summary}。新單與派車都不保證成功。`;
    const sealed = {
      ...payload,
      rebook,
      summary,
      readbackSeal: rebookSeal(readback, locations),
    };
    const intent = await repo.createOrGetTaskIntent({
      voiceSessionId: sid,
      taskRef: request.taskRef,
      operationRef: refs.createOp,
      action: "create_owned_order",
      effect: "create_booking",
    });
    const proposal = await repo.createProposal({
      voiceSessionId: sid,
      intentId: intent.intentId,
      taskRef: request.taskRef,
      operationRef: refs.createOp,
      proposalRef: refs.create,
      proposalVersion: 1,
      effect: "create_booking",
      resourceRefs: [bookingRef],
      resourceVersions: { [bookingRef]: request.resourceVersion! },
      payload: sealed,
      payloadHash: computePayloadHash(sealed),
      identityGrantRef: rebook.identityGrantRef,
      policyVersion: result.bookingRequirements.policyVersion,
      locationEvidenceRefs: locations,
      authoritativeReadback: readback,
      readbackVersion: rebookReadbackVersion,
      confirmationPurpose: "create_booking",
      expiresAt,
    });
    const stored = await verifiedBinding(repo, proposal, request);
    if (
      !stored ||
      proposal.status !== "prepared" ||
      stored.qualificationHash !== rebook.qualificationHash ||
      computePayloadHash({ ...sealed, rebook: stored }) !== proposal.payloadHash
    ) {
      return this.rejected(
        "prepare_booking",
        "ORDER_VERSION_CHANGED",
        "請重新核對換車要求。",
        corr,
      );
    }
    return this.ok(
      "prepare_booking",
      {
        task_ref: request.taskRef,
        operation_ref: refs.createOp,
        proposal_ref: refs.create,
        effect: "create_booking",
        service_product_code: q.serviceProductCode,
        booking_ref: bookingRef,
        expires_at: proposal.expiresAt,
        replacement_summary: summary,
        message:
          "新方案通過資格預查，尚未取消原單，未保留車輛，新單不保證成功。",
      },
      corr,
      ["prepare_booking_cancellation"],
    );
  }

  private async prepareRebookCancellation(
    order: OwnedOrderRecord,
    request: RebookRequest,
    grantRef: string | null,
    reason: string | undefined,
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ) {
    const repo = this.booking!.repository;
    const { voiceSessionId: sid, leaseEpoch } = context.claims;
    const corr = context.trustedContext.executionRef;
    if (!request.attemptRef)
      return this.unavailable(
        "prepare_booking_cancellation",
        "請先預查新方案，尚未取消原單。",
        corr,
      );
    const refs = rebookRefs(request.attemptRef);
    const replacement = await repo.findProposalByRef(refs.create);
    const b =
      replacement && (await verifiedBinding(repo, replacement, request));
    if (
      !replacement ||
      !b ||
      replacement.status !== "prepared" ||
      grantRef !== b.identityGrantRef ||
      leaseEpoch !== b.lease ||
      b.originalHash !== originalConditions(order) ||
      b.bookingRef !== order.orderId ||
      b.callId !== (await repo.findSessionById(sid))?.callId
    ) {
      return this.rejected(
        "prepare_booking_cancellation",
        "ORDER_VERSION_CHANGED",
        "新方案或原單條件已失效，請重新核對。",
        corr,
      );
    }
    const result = await this.qualifyReplacement(
      order,
      replacement.payload,
      replacement.locationEvidenceRefs,
      context,
    );
    if (
      !result ||
      result.dispatchHash !== b.dispatchHash ||
      qualificationHash(result) !== b.qualificationHash ||
      !(Date.parse(b.expiresAt) > Date.now())
    ) {
      return this.unavailable(
        "prepare_booking_cancellation",
        "新方案資格已變動，原單保留。",
        corr,
      );
    }
    const terms = isOrderCancelableWindow(order);
    const deadline = order.cancelableUntil
      ? `取消期限為 ${order.cancelableUntil}。`
      : "";
    const release = b.dispatchHash ? "取消會一併解除原派車。" : "";
    const readback = `換車需要兩次確認。這次只取消原訂單 ${order.orderId}。${release}${deadline}${terms.policyNote}取消後原單不會自動恢復。新方案為${replacement.payload.summary}。需另行確認重訂，尚未保留車輛，新單與派車都不保證成功。請確認是否只取消原單？`;
    const payload = {
      bookingRef: order.orderId,
      expectedAggregateVersion: b.originalVersion,
      reason: reason ?? "passenger_requested",
      feeMinor: terms.feeMinor,
      feeKnown: terms.feeKnown,
      rebook: b,
      replacementHash: replacement.payloadHash,
      readbackSeal: rebookSeal(readback, []),
    };
    const intent = await repo.createOrGetTaskIntent({
      voiceSessionId: sid,
      taskRef: replacement.taskRef,
      operationRef: refs.cancelOp,
      action: "cancel_booking",
      effect: "cancel_booking",
      targetResourceType: "order",
      targetResourceRef: order.orderId,
    });
    const proposal = await repo.createProposal({
      voiceSessionId: sid,
      intentId: intent.intentId,
      taskRef: replacement.taskRef,
      operationRef: refs.cancelOp,
      proposalRef: refs.cancel,
      proposalVersion: 1,
      effect: "cancel_booking",
      resourceRefs: [order.orderId],
      resourceVersions: { [order.orderId]: String(b.originalVersion) },
      payload,
      payloadHash: computePayloadHash(payload),
      policyVersion: `cancel-policy-v1:${order.runtimeProfileCode}`,
      identityGrantRef: b.identityGrantRef,
      locationEvidenceRefs: [],
      amountMinor: terms.feeMinor,
      currency: "TWD",
      amountBasis: terms.feeKnown ? "fixed" : "estimate",
      authoritativeReadback: readback,
      readbackVersion: rebookReadbackVersion,
      confirmationPurpose: "cancel_booking",
      expiresAt: b.expiresAt,
    });
    if (
      proposal.status !== "prepared" ||
      proposal.payloadHash !== computePayloadHash(payload) ||
      !(await verifiedBinding(repo, proposal, request))
    ) {
      return this.rejected(
        "prepare_booking_cancellation",
        "ORDER_VERSION_CHANGED",
        "請重新核對取消條件。",
        corr,
      );
    }
    return this.ok(
      "prepare_booking_cancellation",
      {
        task_ref: proposal.taskRef,
        operation_ref: refs.cancelOp,
        proposal_ref: refs.cancel,
        effect: "cancel_booking",
        booking_ref: order.orderId,
        fee_minor: terms.feeMinor,
        fee_known: terms.feeKnown,
        currency: "TWD",
        policy_note: terms.policyNote,
        replacement_proposal_ref: refs.create,
        authoritative_readback: readback,
        expires_at: b.expiresAt,
      },
      corr,
      ["present_confirmation"],
    );
  }

  private async handlePrepareBookingChange(
    args: Extract<
      VoiceAgentToolCall,
      { name: "prepare_booking_change" }
    >["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const repo = this.booking?.repository;
    if (!repo || !this.domain?.ownedMobility) {
      return this.unavailable(
        "prepare_booking_change",
        "Booking change domain service is unavailable.",
        corr,
      );
    }
    if (!context.authorizedOrderIds.includes(args.booking_ref)) {
      return this.rejected(
        "prepare_booking_change",
        "RESOURCE_NOT_ACCESSIBLE",
        "Order is not accessible in this session.",
        corr,
      );
    }
    const authorization = new VoiceBookingAuthorizationService(
      repo,
      this.domain?.ownedMobilityRepository,
    );
    const prepareAuth = await authorization.resolveOrderMutationAuthorization({
      voiceSessionId: context.claims.voiceSessionId,
      resourceScopeId: context.claims.resourceScopeId,
      orderId: args.booking_ref,
    });
    if (
      !prepareAuth.authorized &&
      typeof repo.isEnabled === "function" &&
      repo.isEnabled()
    ) {
      return this.rejected(
        "prepare_booking_change",
        "RESOURCE_NOT_ACCESSIBLE",
        "Order is not accessible in this session.",
        corr,
      );
    }
    const order = await this.domain.ownedMobility
      .getOrderForRead(args.booking_ref)
      .catch(() => null);
    if (!order) {
      return this.rejected(
        "prepare_booking_change",
        "RESOURCE_NOT_ACCESSIBLE",
        "Order not found.",
        corr,
      );
    }
    if (!canPrepareVoiceChange(order)) {
      return this.rejected(
        "prepare_booking_change",
        "ORDER_VERSION_CHANGED",
        `Order in '${order.status}' status cannot be changed.`,
        corr,
      );
    }

    const scope = await repo.findResourceScopeById(
      context.claims.resourceScopeId,
    );
    if (!scope)
      return this.unavailable(
        "prepare_booking_change",
        "Resource scope unavailable.",
        corr,
      );

    const taskRef =
      args.task_ref ??
      this.deterministicRef(
        "task_chg",
        context.claims.voiceSessionId,
        "prepare_booking_change",
        corr,
      );
    // A correction to this order supersedes its pending replacement even
    // if the model drops task_ref or changes only an ordinary field.
    const sid = context.claims.voiceSessionId;
    const assessment =
      isReplacementTask(args.task_ref) ||
      (typeof repo.listApplicationEvents === "function" &&
        (await latestRequest(repo, sid, { bookingRef: args.booking_ref })))
        ? { kind: "replace" as const }
        : await assessChange(order, args.changes, this.domain, repo);
    if (assessment.kind === "handoff") {
      return this.unavailable(
        "prepare_booking_change",
        "無法確認原派車能承接變更，原單保留，請轉人工協助。",
        corr,
      );
    }
    if (assessment.kind === "replace") {
      const session = await repo.findSessionById(sid);
      if (
        !session ||
        session.leaseEpoch !== context.claims.leaseEpoch ||
        order.orderId !== args.booking_ref
      ) {
        return this.rejected(
          "prepare_booking_change",
          "OWNER_CHANGED",
          "Session or order changed.",
          corr,
        );
      }
      const replacementTask = replacementTaskRef(sid, order);
      if (
        isReplacementTask(args.task_ref) &&
        args.task_ref !== replacementTask
      ) {
        return this.rejected(
          "prepare_booking_change",
          "ORDER_VERSION_CHANGED",
          "原單已變更，請重新查詢。",
          corr,
        );
      }
      const projection = requestProjection(
        order,
        args.changes,
        session.callId,
        session.leaseEpoch,
        scope.scopeId,
        scope.version,
      );
      let request;
      try {
        request = await repo.appendApplicationEvent(
          {
            eventRef: this.deterministicRef(
              "rebook",
              sid,
              "prepare_booking_change",
              corr,
            ),
            voiceSessionId: sid,
            taskRef: replacementTask,
            eventType: rebookEvent,
            resourceVersion: String(order.aggregateVersion),
            publicProjection: projection,
            occurredAt: new Date().toISOString(),
          },
          undefined,
          async (tx) => {
            const current = await repo.findSessionById(sid, tx);
            // A grant can expire while another writer owns this order.
            // Check its lifetime and the request only after the lock wait.
            const locked =
              await this.domain?.ownedMobilityRepository?.findOrderForUpdate(
                tx,
                args.booking_ref,
              );
            const liveScope = await repo.findResourceScopeById(
              scope.scopeId,
              tx,
            );
            if (
              !current ||
              current.callId !== session.callId ||
              current.leaseEpoch !== context.claims.leaseEpoch ||
              current.resourceScopeId !== scope.scopeId ||
              current.controlOwner !== "ai" ||
              current.dialogState === "closed" ||
              resolveSessionConversationMode(current) !== "active" ||
              liveScope?.status !== "active" ||
              liveScope.version !== scope.version
            )
              throw new ApiRequestError(
                409,
                "OWNER_CHANGED",
                "通話或服務範圍已變更。",
              );
            const latest = await latestRequest(
              repo,
              sid,
              { bookingRef: args.booking_ref },
              tx,
            );
            if (await cancellationCommitted(repo, sid, latest, tx))
              throw new ApiRequestError(
                409,
                "ORDER_VERSION_CHANGED",
                "原取消操作已受理，請查詢兩筆操作。",
              );
            const access =
              await authorization.resolveOrderMutationAuthorization({
                voiceSessionId: sid,
                resourceScopeId: scope.scopeId,
                orderId: args.booking_ref,
                expectedGrantRef: prepareAuth.authorized
                  ? prepareAuth.grantRef
                  : null,
                executor: tx,
              });
            if (!access.authorized)
              throw new ApiRequestError(
                403,
                "RESOURCE_NOT_ACCESSIBLE",
                "無法核對原單授權。",
              );
            if (
              !locked ||
              originalConditions(locked.order) !== projection.original_hash ||
              !(Date.parse(projection.expires_at) > Date.now())
            )
              throw new ApiRequestError(
                409,
                "ORDER_VERSION_CHANGED",
                "原單已變更或要求已過期，請重新查詢。",
              );
          },
        );
      } catch (err) {
        if (!(err instanceof ApiRequestError)) throw err;
        return this.rejected(
          "prepare_booking_change",
          err.code === "OWNER_CHANGED" || err.code === "RESOURCE_NOT_ACCESSIBLE"
            ? err.code
            : "ORDER_VERSION_CHANGED",
          err.message,
          corr,
        );
      }
      return this.ok(
        "prepare_booking_change",
        {
          task_ref: request.taskRef,
          booking_ref: order.orderId,
          requires_rebooking: true,
          order_version: order.aggregateVersion,
          message:
            "跨產品換車須另訂新單。請以此 task_ref 及指定產品預查新方案，未核對前保留原單。",
        },
        corr,
        ["prepare_booking"],
      );
    }
    const operationRef = this.deterministicRef(
      "op_chg",
      context.claims.voiceSessionId,
      "prepare_booking_change",
      corr,
    );
    const proposalRef = this.deterministicRef(
      "prop",
      context.claims.voiceSessionId,
      "prepare_booking_change",
      corr,
    );
    const diffDescriptions: string[] = [];
    if (args.changes.timing) {
      diffDescriptions.push(
        args.changes.timing.mode === "scheduled"
          ? `乘車時間改為 ${args.changes.timing.pickup_at}`
          : "改為即時乘車",
      );
    }
    if (args.changes.passenger_count !== undefined) {
      diffDescriptions.push(`乘客人數改為 ${args.changes.passenger_count} 位`);
    }
    if (args.changes.luggage_count !== undefined) {
      diffDescriptions.push(`行李數改為 ${args.changes.luggage_count} 件`);
    }
    if (args.changes.luggage_size !== undefined) {
      diffDescriptions.push(`行李尺寸改為 ${args.changes.luggage_size}`);
    }
    if (args.changes.required_capabilities !== undefined) {
      diffDescriptions.push(
        `特殊需求改為 ${args.changes.required_capabilities.join("、") || "無"}`,
      );
    }
    if (args.changes.pickup_location_ref) {
      diffDescriptions.push("更新上車地點");
    }
    if (args.changes.pickup_point_ref) {
      diffDescriptions.push(`更新上車點 ${args.changes.pickup_point_ref}`);
    }
    if (args.changes.dropoff_location_ref) {
      diffDescriptions.push("更新下車地點");
    }
    const authoritativeReadback = `請確認修改訂單 ${args.booking_ref}：${diffDescriptions.join("、")}。確認後才會送出變更。`;
    const payload = {
      bookingRef: args.booking_ref,
      changes: args.changes,
      ...(assessment.dispatchHash
        ? { dispatchHash: assessment.dispatchHash }
        : {}),
      qualificationScope: {
        resourceScopeId: scope.scopeId,
        scopeVersion: scope.version,
      },
      expectedAggregateVersion: order.aggregateVersion ?? 1,
    };
    const expiresAt = new Date(Date.now() + 180_000).toISOString();

    const intent = await repo.createOrGetTaskIntent({
      voiceSessionId: context.claims.voiceSessionId,
      taskRef,
      operationRef,
      action: "change_booking",
      effect: "change_booking",
      targetResourceType: "order",
      targetResourceRef: args.booking_ref,
    });
    const proposal = await repo.createProposal({
      proposalRef,
      voiceSessionId: context.claims.voiceSessionId,
      intentId: intent.intentId,
      taskRef,
      operationRef,
      proposalVersion: 1,
      effect: "change_booking",
      resourceRefs: [args.booking_ref],
      payload,
      payloadHash: computePayloadHash(payload),
      resourceVersions: {
        [args.booking_ref]: String(order.aggregateVersion ?? 1),
      },
      policyVersion: `order-v${order.aggregateVersion ?? 1}`,
      identityGrantRef: prepareAuth.authorized ? prepareAuth.grantRef : null,
      locationEvidenceRefs: [
        ...(args.changes.pickup_location_ref
          ? [args.changes.pickup_location_ref]
          : []),
        ...(args.changes.dropoff_location_ref
          ? [args.changes.dropoff_location_ref]
          : []),
      ],
      authoritativeReadback,
      readbackVersion: "v1",
      confirmationPurpose: "change_booking",
      expiresAt,
    });

    return this.ok(
      "prepare_booking_change",
      {
        task_ref: taskRef,
        operation_ref: operationRef,
        proposal_ref: proposal.proposalRef,
        effect: "change_booking",
        booking_ref: args.booking_ref,
        diff_summary: diffDescriptions.join("、"),
        authoritative_readback: authoritativeReadback,
        expires_at: expiresAt,
      },
      corr,
      ["present_confirmation"],
    );
  }

  private async handlePrepareBookingCancellation(
    args: Extract<
      VoiceAgentToolCall,
      { name: "prepare_booking_cancellation" }
    >["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const repo = this.booking?.repository;
    if (!repo || !this.domain?.ownedMobility) {
      return this.unavailable(
        "prepare_booking_cancellation",
        "Cancellation domain service is unavailable.",
        corr,
      );
    }
    if (!context.authorizedOrderIds.includes(args.booking_ref)) {
      return this.rejected(
        "prepare_booking_cancellation",
        "RESOURCE_NOT_ACCESSIBLE",
        "Order is not accessible in this session.",
        corr,
      );
    }
    const prepareAuth = await new VoiceBookingAuthorizationService(
      repo,
      this.domain?.ownedMobilityRepository,
    ).resolveOrderMutationAuthorization({
      voiceSessionId: context.claims.voiceSessionId,
      resourceScopeId: context.claims.resourceScopeId,
      orderId: args.booking_ref,
    });
    if (
      !prepareAuth.authorized &&
      typeof repo.isEnabled === "function" &&
      repo.isEnabled()
    ) {
      return this.rejected(
        "prepare_booking_cancellation",
        "RESOURCE_NOT_ACCESSIBLE",
        "Order is not accessible in this session.",
        corr,
      );
    }
    const order = await this.domain.ownedMobility
      .getOrderForRead(args.booking_ref)
      .catch(() => null);
    if (!order) {
      return this.rejected(
        "prepare_booking_cancellation",
        "RESOURCE_NOT_ACCESSIBLE",
        "Order not found.",
        corr,
      );
    }

    const evaluation = isOrderCancelableWindow(order);
    if (!evaluation.cancelable) {
      return this.rejected(
        "prepare_booking_cancellation",
        "ORDER_VERSION_CHANGED",
        evaluation.policyNote,
        corr,
        { booking_ref: args.booking_ref, status: order.status },
      );
    }

    const sid = context.claims.voiceSessionId;
    const request =
      typeof repo.listApplicationEvents === "function" &&
      (await latestRequest(repo, sid, {
        bookingRef: args.booking_ref,
        ...(args.task_ref ? { taskRef: args.task_ref } : {}),
      }));
    if (request || isReplacementTask(args.task_ref)) {
      if (
        !request ||
        request.publicProjection.booking_ref !== args.booking_ref ||
        request.taskRef !== args.task_ref
      ) {
        return this.unavailable(
          "prepare_booking_cancellation",
          "請先核對這張原單的新方案，尚未取消。",
          corr,
        );
      }
      return this.prepareRebookCancellation(
        order,
        request,
        prepareAuth.authorized ? prepareAuth.grantRef : null,
        args.reason,
        context,
      );
    }

    const taskRef =
      args.task_ref ??
      this.deterministicRef(
        "task_cancel",
        context.claims.voiceSessionId,
        "prepare_booking_cancellation",
        corr,
      );
    const operationRef = this.deterministicRef(
      "op_cancel",
      context.claims.voiceSessionId,
      "prepare_booking_cancellation",
      corr,
    );
    const proposalRef = this.deterministicRef(
      "prop",
      context.claims.voiceSessionId,
      "prepare_booking_cancellation",
      corr,
    );
    const authoritativeReadback = `請確認是否取消訂單 ${args.booking_ref}：${evaluation.policyNote}`;
    const payload = {
      bookingRef: args.booking_ref,
      reason: args.reason ?? "passenger_requested",
      feeMinor: evaluation.feeMinor,
      feeKnown: evaluation.feeKnown,
      expectedAggregateVersion: order.aggregateVersion ?? 1,
    };
    const expiresAt = new Date(Date.now() + 180_000).toISOString();

    const intent = await repo.createOrGetTaskIntent({
      voiceSessionId: context.claims.voiceSessionId,
      taskRef,
      operationRef,
      action: "cancel_booking",
      effect: "cancel_booking",
      targetResourceType: "order",
      targetResourceRef: args.booking_ref,
    });
    const proposal = await repo.createProposal({
      proposalRef,
      voiceSessionId: context.claims.voiceSessionId,
      intentId: intent.intentId,
      taskRef,
      operationRef,
      proposalVersion: 1,
      effect: "cancel_booking",
      resourceRefs: [args.booking_ref],
      payload,
      payloadHash: hashPayload(payload),
      resourceVersions: {
        [args.booking_ref]: String(order.aggregateVersion ?? 1),
      },
      policyVersion: `cancel-policy-v1:${order.runtimeProfileCode}`,
      identityGrantRef: prepareAuth.authorized ? prepareAuth.grantRef : null,
      locationEvidenceRefs: [],
      amountMinor: evaluation.feeMinor,
      currency: "TWD",
      amountBasis: evaluation.feeKnown ? "fixed" : "estimate",
      authoritativeReadback,
      readbackVersion: "v1",
      confirmationPurpose: "cancel_booking",
      expiresAt,
    });

    return this.ok(
      "prepare_booking_cancellation",
      {
        task_ref: taskRef,
        operation_ref: operationRef,
        proposal_ref: proposal.proposalRef,
        effect: "cancel_booking",
        booking_ref: args.booking_ref,
        fee_minor: evaluation.feeMinor,
        fee_known: evaluation.feeKnown,
        currency: "TWD",
        policy_note: evaluation.policyNote,
        authoritative_readback: authoritativeReadback,
        expires_at: expiresAt,
      },
      corr,
      ["present_confirmation"],
    );
  }

  private async handlePrepareCustomerCase(
    args: Extract<
      VoiceAgentToolCall,
      { name: "prepare_customer_case" }
    >["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const repo = this.booking?.repository;
    if (!repo) {
      return this.unavailable(
        "prepare_customer_case",
        "Customer case repository unavailable.",
        corr,
      );
    }
    if (
      args.booking_ref &&
      !context.authorizedOrderIds.includes(args.booking_ref)
    ) {
      return this.rejected(
        "prepare_customer_case",
        "RESOURCE_NOT_ACCESSIBLE",
        "Referenced booking is not accessible under this session.",
        corr,
      );
    }
    if (args.mode === "append") {
      if (
        !args.case_ref ||
        !(await this.isCaseAuthorizedForSession(
          repo,
          context.claims.voiceSessionId,
          args.case_ref,
          context.authorizedOrderIds,
        ))
      ) {
        return this.rejected(
          "prepare_customer_case",
          "RESOURCE_NOT_ACCESSIBLE",
          "Customer case is not accessible under this session.",
          corr,
        );
      }
    }
    const effect: VoiceProposalEffect =
      args.mode === "append" ? "append_customer_case" : "create_customer_case";
    const taskRef =
      args.task_ref ??
      this.deterministicRef(
        "task_case",
        context.claims.voiceSessionId,
        "prepare_customer_case",
        corr,
      );
    const operationRef = this.deterministicRef(
      "op_case",
      context.claims.voiceSessionId,
      "prepare_customer_case",
      corr,
    );
    const proposalRef = this.deterministicRef(
      "prop",
      context.claims.voiceSessionId,
      "prepare_customer_case",
      corr,
    );
    const categoryLabel =
      args.category === "lost_property"
        ? "遺失物協尋"
        : args.category === "complaint"
          ? "客服反映"
          : "一般諮詢";
    const authoritativeReadback =
      args.mode === "append"
        ? `我將為您補充案件 ${args.case_ref} 的說明內容，請確認是否送出。`
        : `我為您建立${categoryLabel}案件：${args.description.slice(0, 120)}，確認後會立即立案。`;
    const payload = {
      mode: args.mode,
      category: args.category,
      bookingRef: args.booking_ref ?? null,
      caseRef: args.case_ref ?? null,
      description: args.description,
      contactRef: args.contact_ref ?? null,
    };
    const expiresAt = new Date(Date.now() + 180_000).toISOString();
    const intent = await repo.createOrGetTaskIntent({
      voiceSessionId: context.claims.voiceSessionId,
      taskRef,
      operationRef,
      action: effect,
      effect,
      targetResourceType: "customer_case",
      targetResourceRef: args.case_ref ?? null,
    });
    const proposal = await repo.createProposal({
      proposalRef,
      voiceSessionId: context.claims.voiceSessionId,
      intentId: intent.intentId,
      taskRef,
      operationRef,
      proposalVersion: 1,
      effect,
      resourceRefs: [
        ...(args.booking_ref ? [args.booking_ref] : []),
        ...(args.case_ref ? [args.case_ref] : []),
      ],
      payload,
      payloadHash: hashPayload(payload),
      resourceVersions: {},
      policyVersion: "case-intake-v1",
      locationEvidenceRefs: [],
      authoritativeReadback,
      readbackVersion: "v1",
      confirmationPurpose: effect,
      expiresAt,
    });
    return this.ok(
      "prepare_customer_case",
      {
        task_ref: taskRef,
        operation_ref: operationRef,
        proposal_ref: proposal.proposalRef,
        effect,
        category: args.category,
        authoritative_readback: authoritativeReadback,
        expires_at: expiresAt,
      },
      corr,
      ["present_confirmation"],
    );
  }

  private async handleGetCustomerCase(
    args: Extract<VoiceAgentToolCall, { name: "get_customer_case" }>["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const repo = this.booking?.repository;
    if (!repo || !this.domain?.complaints) {
      return this.unavailable(
        "get_customer_case",
        "Customer case service unavailable.",
        corr,
      );
    }
    const links = await repo.listCallResourceLinks(
      context.claims.voiceSessionId,
      "customer_case",
    );
    const grants = await repo.listActiveIdentityGrants(
      context.claims.voiceSessionId,
      "case_access",
    );
    const accessibleRefs = new Set([
      ...links.map((l) => l.resourceRef),
      ...grants.flatMap((g) => g.allowedResourceRefs),
    ]);
    const targetCaseNo = args.case_ref ?? [...accessibleRefs][0];
    if (!targetCaseNo || !accessibleRefs.has(targetCaseNo)) {
      return this.rejected(
        "get_customer_case",
        "RESOURCE_NOT_ACCESSIBLE",
        "Customer case is not accessible in this session.",
        corr,
      );
    }
    const c = await this.domain.complaints.getComplaintCaseForOps(targetCaseNo);
    if (!c) {
      return this.rejected(
        "get_customer_case",
        "RESOURCE_NOT_ACCESSIBLE",
        "Customer case not found.",
        corr,
      );
    }
    // Passenger-safe projection only: never return raw internal ops investigation notes
    return this.ok(
      "get_customer_case",
      {
        case_ref: c.caseNo,
        category: c.category,
        status: c.status,
        created_at: c.createdAt,
        updated_at: c.updatedAt,
      },
      corr,
    );
  }

  private async handlePrepareRefund(
    args: Extract<VoiceAgentToolCall, { name: "prepare_refund" }>["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const repo = this.booking?.repository;
    if (!repo || !this.domain?.paymentRefund) {
      return this.unavailable(
        "prepare_refund",
        "Payment refund domain service is unavailable.",
        corr,
      );
    }
    if (!context.authorizedOrderIds.includes(args.booking_ref)) {
      return this.rejected(
        "prepare_refund",
        "RESOURCE_NOT_ACCESSIBLE",
        "Order is not accessible for refund.",
        corr,
      );
    }
    const grants = await repo.listActiveIdentityGrants(
      context.claims.voiceSessionId,
      "refund_access",
    );
    const activeGrant = grants.find((g) =>
      this.isRefundGrantAuthorizedForOrder(g, args.booking_ref),
    );
    if (!activeGrant) {
      return this.rejected(
        "prepare_refund",
        "IDENTITY_REQUIRED",
        "An active refund_access identity grant covering this booking is required.",
        corr,
      );
    }

    const runtimeMapping =
      context.verifiedCallScope?.resourceScope.runtimeMapping;
    const policyAutoMaxMinor =
      typeof runtimeMapping?.voiceAutoRefundMaxMinor === "number"
        ? runtimeMapping.voiceAutoRefundMaxMinor
        : 0;
    const eligibility =
      await this.domain.paymentRefund.evaluateVoiceRefundEligibility({
        orderId: args.booking_ref,
        ...(args.requested_amount_minor !== undefined
          ? { requestedAmountMinor: args.requested_amount_minor }
          : {}),
        policyAutoMaxMinor,
      });

    if (eligibility.eligibility === "ineligible") {
      return this.rejected(
        "prepare_refund",
        "REFUND_NOT_ELIGIBLE",
        eligibility.reason,
        corr,
        {
          booking_ref: args.booking_ref,
          eligibility: "ineligible",
          payment_status: eligibility.paymentStatus,
        },
      );
    }

    const effect: VoiceProposalEffect =
      eligibility.eligibility === "eligible_auto"
        ? "execute_policy_refund"
        : "submit_refund_review";
    const taskRef =
      args.task_ref ??
      this.deterministicRef(
        "task_refund",
        context.claims.voiceSessionId,
        "prepare_refund",
        corr,
      );
    const operationRef = this.deterministicRef(
      "op_refund",
      context.claims.voiceSessionId,
      "prepare_refund",
      corr,
    );
    const proposalRef = this.deterministicRef(
      "prop",
      context.claims.voiceSessionId,
      "prepare_refund",
      corr,
    );
    const authoritativeReadback =
      effect === "execute_policy_refund"
        ? `此筆訂單符合自動退款條件，金額 ${eligibility.refundableAmountMinor} 元將退回原付款方式，請問確認執行嗎？`
        : `此筆退款申請需要提交人工審核（${eligibility.reason}），確認後我會為您送出審核申請。`;

    const activeGrantRef = activeGrant.grantRef;
    const payload = {
      bookingRef: args.booking_ref,
      reason: args.reason,
      requestedAmountMinor: args.requested_amount_minor ?? null,
      refundableAmountMinor: eligibility.refundableAmountMinor,
      policyAutoMaxMinor,
      grantRef: activeGrantRef,
    };
    const expiresAt = new Date(Date.now() + 180_000).toISOString();
    const intent = await repo.createOrGetTaskIntent({
      voiceSessionId: context.claims.voiceSessionId,
      taskRef,
      operationRef,
      action: effect,
      effect,
      targetResourceType: "refund",
      targetResourceRef: args.booking_ref,
    });
    const proposal = await repo.createProposal({
      proposalRef,
      voiceSessionId: context.claims.voiceSessionId,
      intentId: intent.intentId,
      taskRef,
      operationRef,
      proposalVersion: 1,
      effect,
      resourceRefs: [args.booking_ref],
      payload,
      payloadHash: hashPayload(payload),
      resourceVersions: {},
      policyVersion: `refund-policy-v1:auto-${policyAutoMaxMinor}`,
      identityGrantRef: activeGrantRef,
      locationEvidenceRefs: [],
      amountMinor: eligibility.refundableAmountMinor,
      currency: eligibility.currency,
      amountBasis: effect === "execute_policy_refund" ? "fixed" : "estimate",
      authoritativeReadback,
      readbackVersion: "v1",
      confirmationPurpose: effect,
      expiresAt,
    });

    return this.ok(
      "prepare_refund",
      {
        task_ref: taskRef,
        operation_ref: operationRef,
        proposal_ref: proposal.proposalRef,
        eligibility: eligibility.eligibility,
        effect,
        amount_minor: eligibility.refundableAmountMinor,
        currency: eligibility.currency,
        authoritative_readback: authoritativeReadback,
        expires_at: expiresAt,
      },
      corr,
      ["present_confirmation"],
    );
  }

  private async verifiedCallbackDestination(
    repo: VoiceBookingRepository,
    sid: string,
    contactRef: string,
    tx?: VoiceQueryExecutor,
  ) {
    const grants = await repo.listActiveIdentityGrants(
      sid,
      "callback_contact",
      tx,
    );
    const grant = grants.find(
      (g) =>
        g.voiceSessionId === sid &&
        g.purpose === "callback_contact" &&
        g.actorRole === "callback_recipient" &&
        g.contactRef === contactRef &&
        !g.revokedAt &&
        Date.parse(g.expiresAt) > Date.now(),
    );
    if (!grant?.maskedDestination) return null;
    const destination = await this.resolveVerifiedContactDestination(
      repo,
      sid,
      contactRef,
      tx,
    );
    if (!destination?.eventRef) return null;
    const { phone, eventRef } = destination;
    if (
      !verificationTargetSchema.safeParse({ kind: "claimed_contact", phone })
        .success ||
      maskPhone(phone) !== grant.maskedDestination
    )
      return null;
    return {
      phone,
      eventRef,
      grantRef: grant.grantRef,
      maskedDestination: grant.maskedDestination,
    };
  }

  private async handlePrepareCallback(
    args: Extract<VoiceAgentToolCall, { name: "prepare_callback" }>["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const repo = this.booking?.repository;
    if (!repo) {
      return this.unavailable(
        "prepare_callback",
        "Callback storage unavailable.",
        corr,
      );
    }
    const sid = context.claims.voiceSessionId;
    const destination = await this.verifiedCallbackDestination(
      repo,
      sid,
      args.contact_ref,
    );
    const contactVersion = destination
      ? await this.booking!.contacts.getCallbackContactVersion(sid)
      : null;
    if (!destination || contactVersion === null) {
      return this.rejected(
        "prepare_callback",
        "IDENTITY_REQUIRED",
        "A verified callback contact_ref is required before scheduling a callback.",
        corr,
      );
    }
    const taskRef =
      args.task_ref ??
      this.deterministicRef(
        "task_cb",
        context.claims.voiceSessionId,
        "prepare_callback",
        corr,
      );
    const operationRef = this.deterministicRef(
      "op_cb",
      context.claims.voiceSessionId,
      "prepare_callback",
      corr,
    );
    const proposalRef = this.deterministicRef(
      "prop",
      context.claims.voiceSessionId,
      "prepare_callback",
      corr,
    );
    const replaceNote = args.replace_handoff_ref
      ? "並取消目前專員排隊等候"
      : "";
    const authoritativeReadback = `請確認安排回撥至 ${destination.maskedDestination}，時段 ${args.callback_window}${replaceNote ? `，${replaceNote}` : ""}。確認後才會建立回撥工作。`;
    const payload = {
      contactRef: args.contact_ref,
      // Pin the append-only verification event, even for numbers sharing a mask.
      verificationEventRef: destination.eventRef,
      contactVersion,
      maskedDestination: destination.maskedDestination,
      callbackWindow: args.callback_window,
      pendingGoal: args.pending_goal,
      replaceHandoffRef: args.replace_handoff_ref ?? null,
    };
    const expiresAt = new Date(Date.now() + 180_000).toISOString();
    const intent = await repo.createOrGetTaskIntent({
      voiceSessionId: context.claims.voiceSessionId,
      taskRef,
      operationRef,
      action: "schedule_callback",
      effect: "schedule_callback",
      targetResourceType: "callback",
    });
    const proposal = await repo.createProposal({
      proposalRef,
      voiceSessionId: context.claims.voiceSessionId,
      intentId: intent.intentId,
      taskRef,
      operationRef,
      proposalVersion: 1,
      effect: "schedule_callback",
      resourceRefs: args.replace_handoff_ref ? [args.replace_handoff_ref] : [],
      payload,
      payloadHash: computePayloadHash(payload),
      resourceVersions: {},
      policyVersion: "callback-v1",
      identityGrantRef: destination.grantRef,
      locationEvidenceRefs: [],
      authoritativeReadback,
      readbackVersion: "v1",
      confirmationPurpose: "schedule_callback",
      expiresAt,
    });
    return this.ok(
      "prepare_callback",
      {
        task_ref: taskRef,
        operation_ref: operationRef,
        proposal_ref: proposal.proposalRef,
        effect: "schedule_callback",
        authoritative_readback: authoritativeReadback,
        expires_at: expiresAt,
      },
      corr,
      ["present_confirmation"],
    );
  }

  private async handlePresentConfirmation(
    proposalRef: string,
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    if (!this.booking) {
      return this.unavailable(
        "present_confirmation",
        "Confirmation service unavailable.",
        corr,
      );
    }
    const res = await this.booking.confirmation.presentProposalConfirmation({
      voiceSessionId: context.claims.voiceSessionId,
      proposalRef,
      trustedContext: context.trustedContext,
      authorizedOrderIds: context.authorizedOrderIds,
    });
    if (!res.ok) {
      const rejected = this.rejected(
        "present_confirmation",
        res.errorCode,
        res.message,
        corr,
        res.expiry,
      );
      if (res.expiry)
        rejected.suggested_next_actions = [
          "get_operation_status",
          "request_handoff",
        ];
      return rejected;
    }
    return this.ok(
      "present_confirmation",
      {
        confirmation_id: res.confirmationId,
        readback_playback_id: res.readbackPlaybackId,
        proposal_ref: res.proposal.proposalRef,
        proposal_version: res.proposal.proposalVersion,
        effect: res.proposal.effect,
        authoritative_readback: res.proposal.authoritativeReadback,
        expires_at: res.proposal.expiresAt,
      },
      corr,
      ["respond_to_confirmation"],
    );
  }

  private async handleRespondToConfirmation(
    args: Extract<
      VoiceAgentToolCall,
      { name: "respond_to_confirmation" }
    >["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const repo = this.booking?.repository;
    if (!this.booking || !repo) {
      return this.unavailable(
        "respond_to_confirmation",
        "Confirmation service unavailable.",
        corr,
      );
    }
    const session = await repo.findSessionById(context.claims.voiceSessionId);
    const brandId =
      context.verifiedCallScope?.resourceScope.brandId ?? "default";
    const callId = session?.callId ?? context.claims.voiceSessionId;

    let uncertainFailure: Record<string, unknown> | undefined;
    let onConfirmedInvoked = false;
    let onConfirmedResult:
      | Awaited<
          ReturnType<VoiceDomainToolPorts["executeConfirmedProposalEffect"]>
        >
      | undefined;

    let res: Awaited<
      ReturnType<VoiceConfirmationService["respondToProposalConfirmation"]>
    >;
    try {
      res = await this.booking.confirmation.respondToProposalConfirmation({
        voiceSessionId: context.claims.voiceSessionId,
        proposalRef: args.proposal_ref,
        decision: args.decision,
        trustedContext: context.trustedContext,
        authorizedOrderIds: context.authorizedOrderIds,
        signal: context.signal,
        onConfirmed: async (tx, proposal, confirmationId) => {
          onConfirmedInvoked = true;
          // Only a classified rejection keeps the answer consumed. Thrown
          // errors (including a create receipt write failure) still roll
          // back the whole confirmation and allow the original retry.
          const binding = isRebook(proposal)
            ? (proposal.payload.rebook as RebookBinding)
            : null;
          if (binding) await tx.query("SAVEPOINT voice_rebook_effect");
          const effectOutcome = await this.executeConfirmedProposalEffect(
            proposal,
            confirmationId,
            context,
            brandId,
            callId,
            tx,
          );
          if (!effectOutcome.ok) {
            if (!binding) throw new ConfirmedEffectRejectedError(effectOutcome);
            const refs = rebookRefs(binding.attemptRef);
            uncertainFailure = {
              original_booking_ref: binding.bookingRef,
              operation_ref: proposal.operationRef,
              ...(proposal.effect === "create_booking"
                ? {
                    original_status: "cancelled",
                    cancellation_operation_ref: refs.cancelOp,
                  }
                : { replacement_operation_ref: refs.createOp }),
            };
            // Undo any staged domain changes without releasing the session
            // lock or committing an unverified failure.
            await tx.query("ROLLBACK TO SAVEPOINT voice_rebook_effect");
            const data = await recordRebookFailure(
              repo,
              tx,
              proposal,
              corr,
              effectOutcome.errorCode,
              uncertainFailure,
            );
            onConfirmedResult = { ...effectOutcome, data };
            return onConfirmedResult;
          }
          onConfirmedResult = effectOutcome;
          return effectOutcome;
        },
      });
    } catch (err) {
      if (uncertainFailure) {
        return {
          tool: "respond_to_confirmation",
          outcome: "pending",
          error_code: "OPERATION_PENDING",
          error_message: "換車結果尚未確認，請分別查詢取消及重訂進度。",
          suggested_next_actions: ["get_operation_status"],
          correlation_ref: corr,
          data: { ...uncertainFailure, receipt_status: "unknown" },
        };
      }
      if (err instanceof ConfirmedEffectRejectedError) {
        const failedProposal = await repo
          .findProposalByRef?.(args.proposal_ref)
          .catch(() => null);
        if (failedProposal) {
          await repo
            .bindIntentResource({
              intentId: failedProposal.intentId,
              status: "failed",
            })
            .catch(() => undefined);
          await repo
            .appendApplicationEvent({
              eventRef: `evt_${randomUUID().slice(0, 12)}`,
              voiceSessionId: context.claims.voiceSessionId,
              taskRef: failedProposal.taskRef,
              operationRef: failedProposal.operationRef,
              resourceVersion: "1",
              causationRef: corr,
              eventType: `${failedProposal.effect}_failed`,
              publicProjection: {
                effect: failedProposal.effect,
                operation_ref: failedProposal.operationRef,
                error_code: err.errorCode,
                receipt_status: "failed",
                ...(err.data ?? {}),
              },
              occurredAt: new Date().toISOString(),
            })
            .catch(() => undefined);
        }
        return this.rejected(
          "respond_to_confirmation",
          err.errorCode,
          err.message,
          corr,
          err.data,
        );
      }
      throw err;
    }

    if (!res.ok) {
      const rejected = this.rejected(
        "respond_to_confirmation",
        res.errorCode,
        res.message,
        corr,
        res.expiry,
      );
      if (res.expiry)
        rejected.suggested_next_actions = [
          "get_operation_status",
          "request_handoff",
        ];
      return rejected;
    }
    if (res.status !== "accepted") {
      return this.ok(
        "respond_to_confirmation",
        {
          decision_status: res.status,
          proposal_ref: res.proposal.proposalRef,
          confirmation_id: res.confirmationId,
          ...res.unsubmitted,
        },
        corr,
        res.unsubmitted
          ? ["get_operation_status", "request_handoff"]
          : undefined,
      );
    }

    if (res.idempotentReplay && res.recoveredReceipt) {
      return this.ok(
        "respond_to_confirmation",
        buildRecoveredReceiptProjection(res.proposal, res.recoveredReceipt),
        corr,
      );
    }

    if (!onConfirmedInvoked || !onConfirmedResult) {
      return this.rejected(
        "respond_to_confirmation",
        "OPERATION_PENDING",
        "Confirmation accepted without bound domain execution; reconcile via get_operation_status.",
        corr,
      );
    }

    const p = res.proposal;
    const executed = onConfirmedResult;
    if (!executed.ok) {
      return this.rejected(
        "respond_to_confirmation",
        executed.errorCode,
        executed.message,
        corr,
        executed.data,
      );
    }
    // `respondToProposalConfirmation` above has already returned, which
    // means the transaction wrapping `onConfirmed` (including this effect)
    // has durably committed -- only now is it safe to run work that must
    // never apply on a rolled-back attempt (in-memory projection, quota
    // release; see `cancelOwnedOrder`'s `finalize`).
    if (typeof executed.finalize === "function") {
      await executed.finalize();
    }
    await repo.appendApplicationEvent({
      eventRef: `evt_${randomUUID().slice(0, 12)}`,
      voiceSessionId: context.claims.voiceSessionId,
      taskRef: p.taskRef,
      operationRef: p.operationRef,
      resourceVersion: executed.resourceVersion ?? "1",
      causationRef: corr,
      eventType: `${p.effect}_completed`,
      publicProjection: executed.data,
      occurredAt: new Date().toISOString(),
    });
    return this.ok("respond_to_confirmation", executed.data, corr);
  }

  private async executeConfirmedProposalEffect(
    proposal: VoiceProposalRecord,
    confirmationId: string,
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
    brandId: string,
    callId: string,
    tx?: VoiceQueryExecutor,
  ): Promise<
    | {
        ok: true;
        data: Record<string, unknown>;
        resourceVersion?: string;
        /**
         * Work that must not run until the transaction this effect ran in
         * (the `voice.session FOR UPDATE` lock in `onConfirmed`) has
         * actually committed -- e.g. `cancelOwnedOrder`'s in-memory
         * projection and quota release. The caller runs this only after
         * `respondToProposalConfirmation` has returned successfully.
         */
        finalize?: () => Promise<void>;
      }
    | {
        ok: false;
        errorCode: VoiceToolErrorCode;
        message: string;
        data?: Record<string, unknown>;
      }
  > {
    const rebook = isRebook(proposal)
      ? (proposal.payload.rebook as RebookBinding)
      : null;
    if (
      rebook &&
      (!tx ||
        rebook.callId !== callId ||
        rebook.lease !== context.claims.leaseEpoch ||
        !context.authorizedOrderIds.includes(rebook.bookingRef))
    ) {
      return {
        ok: false,
        errorCode: "RESOURCE_NOT_ACCESSIBLE",
        message: "換車授權已失效。",
      };
    }
    const repo = this.booking!.repository;
    const sid = context.claims.voiceSessionId;
    if (proposal.effect === "create_booking") {
      if (!this.domain?.ownedMobility) {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message: "OwnedMobilityService unavailable.",
        };
      }
      if (typeof this.booking?.drafts?.qualifyResolved !== "function") {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message: "Booking qualification service unavailable.",
        };
      }
      const assertedCallerPhone =
        (await this.booking?.sessionRepository
          ?.findAssertedCallerPhone(sid)
          .catch(() => null)) ?? null;
      if (!assertedCallerPhone?.trim()) {
        return {
          ok: false,
          errorCode: "IDENTITY_REQUIRED",
          message: rebook
            ? "原單已取消。因無法核實您的電話號碼，未建立新單。請分別查詢取消與重訂結果。"
            : "Verified or asserted caller phone number is required to create a booking.",
        };
      }
      let originalContacts;
      let originalPassenger;
      if (rebook) {
        const original = await this.domain.ownedMobility
          .getOrderForRead(rebook.bookingRef)
          .catch(() => null);
        originalContacts = original && rebookContacts(original);
        if (
          !original ||
          !originalContacts ||
          original.orderId !== rebook.bookingRef ||
          original.status !== "cancelled" ||
          original.aggregateVersion !== rebook.originalVersion + 1 ||
          // Cancellation changes status and version. The trip that was
          // authorized must still match the preview on the second step.
          originalConditions({
            ...original,
            status: rebook.originalStatus,
            aggregateVersion: rebook.originalVersion,
          }) !== rebook.originalHash
        ) {
          return {
            ok: false,
            errorCode: "ORDER_VERSION_CHANGED",
            message: "請查詢原單的取消收據與最新狀態，未建立新單。",
          };
        }
        const { passengerId, roles } = original.passenger;
        originalPassenger = {
          ...originalContacts.passengerContact,
          ...(passengerId != null ? { passengerId } : {}),
          ...(roles?.length ? { roles: [...roles] } : {}),
        };
      }
      // Capture the authorized profile before handing the mutable order to
      // the writer. The returned order must match this same snapshot.
      const originalPassengerHash = originalPassenger
        ? computePayloadHash(originalPassenger)
        : undefined;
      const orderId = `ord_v_${randomUUID().slice(0, 12)}`;
      const payload = proposal.payload;
      const [pickupRef, dropoffRef] = proposal.locationEvidenceRefs;
      if (!pickupRef || !dropoffRef)
        return {
          ok: false,
          errorCode: "LOCATION_AMBIGUOUS",
          message: "Pickup and dropoff location evidence is required.",
        };
      const [pickupLoc, dropoffLoc] = await Promise.all([
        repo.findResolvedLocationByRef(sid, pickupRef, tx),
        repo.findResolvedLocationByRef(sid, dropoffRef, tx),
      ]);
      if (!pickupLoc || !dropoffLoc)
        return {
          ok: false,
          errorCode: "LOCATION_AMBIGUOUS",
          message:
            "Resolve eligible pickup and dropoff locations again before confirmation.",
        };
      const timing = payload.timing as
        | { mode: "on_demand" }
        | { mode: "scheduled"; pickup_at: string; time_zone: string };
      const isScheduled = timing.mode === "scheduled";
      const rebookCapacity = rebook
        ? await readCapacity(this.domain, tx)
        : null;
      if (rebook && tx) await lockRebookProducts(tx);
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      let requestedAtIso = nowIso;
      let reservationWindowStart: string | null = null;
      let reservationWindowEnd: string | null = null;
      if (isScheduled) {
        const scheduledWindow = assertValidScheduledWindowIso(
          timing.pickup_at,
          nowMs,
        );
        if (!scheduledWindow.ok) {
          return {
            ok: false,
            errorCode: "PICKUP_NOT_SERVICEABLE",
            message: scheduledWindow.message,
          };
        }
        requestedAtIso = scheduledWindow.requestedAtIso;
        reservationWindowStart = scheduledWindow.requestedAtIso;
        reservationWindowEnd = scheduledWindow.windowEndIso;
      }
      let qualifyResult: {
        bookingRequirements: BookingRequirements;
        bookingQualification: BookingQualification;
      };
      try {
        qualifyResult = await this.booking!.drafts.qualifyResolved(
          sid,
          bookingCommand(
            payload,
            pickupLoc,
            dropoffLoc,
            originalContacts ?? assertedCallerPhone,
            requestedAtIso,
          ),
          tx,
        );
      } catch (err) {
        if (rebook && err instanceof ApiRequestError) {
          return {
            ok: false,
            errorCode: "CAPABILITY_UNAVAILABLE",
            message: "原單已取消，新方案資格已變動，未建立新單。請協助追蹤。",
          };
        }
        const mapped = this.mapQualificationError(err);
        if (mapped) return mapped;
        throw err;
      }
      if (
        rebook &&
        (!hasBookingCapacity(rebookCapacity, qualifyResult) ||
          qualificationHash({
            ...qualifyResult,
            callerPhone: assertedCallerPhone,
          }) !== rebook.qualificationHash ||
          !(Date.parse(rebook.expiresAt) > Date.now()))
      ) {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message: "原單已取消，新方案已變更或過期，未建立新單。",
        };
      }
      const requirements = qualifyResult.bookingRequirements;
      const qualification = qualifyResult.bookingQualification;
      // VOICE-R03-QUALIFICATION-REQUALIFY-20261210 user decision
      // (2026-12-11): the follow-up enqueue below (command receipt, booking
      // audit, dispatch) must never be silently skipped once the order is
      // written -- a confirmation that cannot enqueue dispatch is a hard
      // failure, not a quiet no-op that still reports `succeeded`. Checked
      // before `createVoiceOrder` so a missing `tx`/`commands` never leaves
      // behind an order with no dispatch follow-up.
      if (!tx || typeof this.booking?.commands?.enqueue !== "function") {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message:
            "Booking confirmation transaction or command service is unavailable; cannot durably enqueue dispatch follow-up.",
        };
      }
      const finalizedRecording =
        tx && typeof tx.query === "function"
          ? await readFinalizedCallRecording(tx, callId)
          : null;
      const boundRecording =
        finalizedRecording &&
        finalizedRecording.recordingId.trim().length > 0 &&
        finalizedRecording.recordingEvidenceRef.trim().length > 0
          ? {
              recordingId: finalizedRecording.recordingId.trim(),
              recordingEvidenceRef:
                finalizedRecording.recordingEvidenceRef.trim(),
            }
          : null;
      const confirmationMetadata = {
        brandId,
        resourceScopeId: context.claims.resourceScopeId,
        customerConfirmationId: confirmationId,
        bookingActor: {
          type: "voice_agent" as const,
          voiceSessionId: sid,
          principalId: context.claims.servicePrincipalId,
        },
      };
      const order: OwnedOrderRecord &
        typeof confirmationMetadata & { recordingEvidenceRef?: string } = {
        ...newVoiceOrderDefaults(),
        ...confirmationMetadata,
        orderId,
        orderNo: `VOICE-${orderId}`,
        orderDomain: "owned",
        orderSource: "phone",
        serviceBucket: "standard_taxi",
        dispatchSemantics: isScheduled ? "reservation" : "realtime",
        businessDispatchSubtype: null,
        runtimeProfileCode: qualification.runtimeProfileCode,
        serviceProductCode: qualification.serviceProductCode,
        timingMode: qualification.timingMode,
        reservationWindowStart,
        reservationWindowEnd,
        operatingAuthorizationId: null,
        callId,
        voiceIntentId: proposal.intentId,
        aggregateVersion: 1,
        recordingId: boundRecording?.recordingId ?? null,
        ...(boundRecording
          ? { recordingEvidenceRef: boundRecording.recordingEvidenceRef }
          : {}),
        pickup: qualification.pickup.address,
        dropoff: qualification.dropoff.address,
        passenger: originalPassenger ?? requirements.passengerContact,
        ...(originalPassengerHash
          ? { [verifiedRebookPassengerHash]: originalPassengerHash }
          : {}),
        luggageCount: requirements.luggageCount,
        notes:
          typeof payload.passengerInstructions === "string"
            ? payload.passengerInstructions
            : typeof payload.pickupNotes === "string"
              ? payload.pickupNotes
              : null,
        bookingQualification: qualification,
        bookingRequirements: requirements,
        complianceFlags: [
          boundRecording ? "recording_bound" : "recording_pending",
        ],
        status: "created",
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      if (
        rebook &&
        (!this.stillQualified(qualifyResult) ||
          !hasBookingCapacity(rebookCapacity, qualifyResult) ||
          !(Date.parse(rebook.expiresAt) > Date.now()))
      ) {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message: "原單已取消，新方案已過期，未建立新單。請協助追蹤。",
        };
      }
      let created: OwnedOrderRecord;
      let finalizeCreation: (() => Promise<void>) | undefined;
      try {
        const result = await this.domain.ownedMobility.createVoiceOrder(
          order,
          "voice-domain-tool-ports:create_booking",
          tx,
        );
        // As with cancellation, an outer transaction returns staged work;
        // standalone calls and existing test doubles return the order itself.
        if ("order" in result) {
          created = result.order;
          finalizeCreation = result.finalize;
        } else {
          created = result;
        }
      } catch (err) {
        // Another writer already committed an order for this exact
        // voiceIntentId/callId (SD §7.2/§7.5 unique constraints) -- most
        // often this same confirmation retried after an earlier attempt's
        // order commit outraced a later step in the same transaction.
        // Recover that order instead of failing the retry permanently.
        if (
          err instanceof ApiRequestError &&
          err.code === "VOICE_ORDER_DUPLICATE_LINK"
        ) {
          const existing =
            await this.domain.ownedMobility.findOrderByVoiceIntentOrCallId(
              proposal.intentId,
              rebook ? null : callId,
              tx,
            );
          if (!existing) throw err;
          created = existing;
        } else {
          throw err;
        }
      }
      if (
        rebook &&
        (created.orderId === rebook.bookingRef ||
          created.voiceIntentId !== proposal.intentId ||
          created.callId !== callId ||
          created.serviceProductCode !== rebook.product ||
          computePayloadHash(created.passenger) !== originalPassengerHash)
      ) {
        return {
          ok: false,
          errorCode: "ORDER_VERSION_CHANGED",
          message: "新單與本次換車意圖不符，請查詢兩筆操作結果。",
        };
      }
      await repo.bindIntentResource(
        {
          intentId: proposal.intentId,
          boundOrderId: created.orderId,
          targetResourceRef: created.orderId,
          status: "committed",
        },
        tx,
      );
      await repo.upsertCallResourceLink(
        {
          voiceSessionId: sid,
          callId,
          intentId: proposal.intentId,
          resourceType: "order",
          resourceRef: created.orderId,
        },
        tx,
      );
      // Record the succeeded command receipt and booking audit intent, and
      // enqueue dispatch/notify/audit follow-up work in the same
      // transaction as the order commit above (SD §7.2;
      // VOICE-R03-CONFIRM-TX-DISPATCH-20261210) -- without this, a
      // voice-confirmed order was never picked up for dispatch. `tx`/
      // `this.booking.commands` are already asserted present above (fail
      // closed, VOICE-R03-QUALIFICATION-REQUALIFY-20261210); this never
      // runs on a confirmation that could not durably enqueue it.
      {
        const commandId = randomUUID();
        const payloadHash = createHash("sha256")
          .update(
            JSON.stringify({
              proposalRef: proposal.proposalRef,
              operationRef: proposal.operationRef,
              intentId: proposal.intentId,
            }),
          )
          .digest("hex");
        const inserted = await tx.query<{ command_id: string }>(
          `INSERT INTO voice.command_receipt
             (command_id, intent_id, brand_id, call_id, action, payload_hash, status, order_id)
           VALUES ($1,$2,$3,$4,'create_owned_order',$5,'succeeded',$6)
           ON CONFLICT (brand_id, call_id, intent_id, action) DO NOTHING
           RETURNING command_id`,
          [
            commandId,
            proposal.intentId,
            brandId,
            callId,
            payloadHash,
            created.orderId,
          ],
        );
        let resolvedCommandId = inserted.rows[0]?.command_id;
        if (!resolvedCommandId) {
          const existingReceipt = await tx.query<{ command_id: string }>(
            `SELECT command_id FROM voice.command_receipt
             WHERE brand_id = $1 AND call_id = $2 AND intent_id = $3 AND action = 'create_owned_order'`,
            [brandId, callId, proposal.intentId],
          );
          resolvedCommandId = existingReceipt.rows[0]?.command_id ?? commandId;
        }
        await recordBookingAuditAndEnqueueFollowUp(
          this.booking.commands,
          tx,
          resolvedCommandId,
          created.orderId,
          sid,
          {
            action: "voice.booking.created",
            actorType: "voice_agent",
            actorId: context.claims.servicePrincipalId,
            brandId,
            resourceScopeId: context.claims.resourceScopeId,
            callId,
            intentId: proposal.intentId,
            confirmationId,
            operationRef: proposal.operationRef,
          },
        );
      }
      return {
        ok: true,
        resourceVersion: String(created.aggregateVersion ?? 1),
        ...(finalizeCreation ? { finalize: finalizeCreation } : {}),
        data: {
          effect: "create_booking",
          booking_ref: created.orderId,
          operation_ref: proposal.operationRef,
          task_ref: proposal.taskRef,
          status: created.status,
          receipt_status: "succeeded",
        },
      };
    }

    if (proposal.effect === "change_booking") {
      if (!this.domain?.ownedMobility) {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message: "OwnedMobilityService unavailable.",
        };
      }
      if (typeof this.booking?.drafts?.qualifyResolved !== "function") {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message: "Booking qualification service unavailable.",
        };
      }
      const bookingRef = String(proposal.payload.bookingRef);
      const commitAuth = await new VoiceBookingAuthorizationService(
        repo,
        this.domain?.ownedMobilityRepository,
      ).resolveOrderMutationAuthorization({
        voiceSessionId: sid,
        resourceScopeId: context.claims.resourceScopeId,
        orderId: bookingRef,
        expectedGrantRef: proposal.identityGrantRef ?? null,
        ...(tx ? { executor: tx } : {}),
      });
      if (!commitAuth.authorized) {
        return {
          ok: false,
          errorCode: "RESOURCE_NOT_ACCESSIBLE",
          message:
            "Order authorization is missing, revoked, or expired at confirmation commit time.",
        };
      }
      const expectedVersion = Number(
        proposal.payload.expectedAggregateVersion ?? 1,
      );
      const changes = (proposal.payload.changes ?? {}) as Record<
        string,
        unknown
      >;
      const updatedPickup =
        typeof changes.pickup_location_ref === "string"
          ? await this.findLocationByLocationRef(
              sid,
              changes.pickup_location_ref,
              tx,
            )
          : typeof changes.pickup_point_ref === "string"
            ? await repo.findResolvedPickupByPointRef(
                sid,
                changes.pickup_point_ref,
                tx,
              )
            : null;
      const updatedDropoff =
        typeof changes.dropoff_location_ref === "string"
          ? await this.findLocationByLocationRef(
              sid,
              changes.dropoff_location_ref,
              tx,
            )
          : null;
      if (
        ((typeof changes.pickup_location_ref === "string" ||
          typeof changes.pickup_point_ref === "string") &&
          !updatedPickup) ||
        (typeof changes.dropoff_location_ref === "string" && !updatedDropoff)
      ) {
        return {
          ok: false,
          errorCode: "LOCATION_AMBIGUOUS",
          message:
            "Updated pickup or dropoff location still needs input or is ineligible.",
        };
      }
      if (
        typeof changes.pickup_point_ref === "string" &&
        !this.isPickupPointRefConsistent(
          updatedPickup,
          changes.pickup_point_ref,
        )
      ) {
        return {
          ok: false,
          errorCode: "LOCATION_AMBIGUOUS",
          message:
            "pickup_point_ref is not part of the resolved pickup location's pickup plan.",
        };
      }
      const changedTimingInput =
        changes.timing && typeof changes.timing === "object"
          ? (changes.timing as { mode?: string; pickup_at?: string })
          : null;
      let scheduledTimingWindow: {
        requestedAtIso: string;
        windowEndIso: string;
      } | null = null;
      if (
        changedTimingInput?.mode === "scheduled" &&
        changedTimingInput.pickup_at
      ) {
        const checkedWindow = assertValidScheduledWindowIso(
          String(changedTimingInput.pickup_at),
        );
        if (!checkedWindow.ok) {
          return {
            ok: false,
            errorCode: "PICKUP_NOT_SERVICEABLE",
            message: checkedWindow.message,
          };
        }
        scheduledTimingWindow = {
          requestedAtIso: checkedWindow.requestedAtIso,
          windowEndIso: checkedWindow.windowEndIso,
        };
      }
      // VOICE-R03-QUALIFICATION-REQUALIFY-20261210 finding 1+2: a change
      // must re-run the same formal qualification core as create_booking
      // and overwrite `bookingQualification`/`bookingRequirements` with its
      // result, not merely patch the changed fields onto the old snapshot.
      // `commitVoiceOrderMutation`'s `prepare` callback is synchronous, so
      // the (async) requalification runs on a pre-read here; the in-tx
      // version check below (against the proposal's locked-in
      // `expectedVersion`) still guards the authoritative commit against a
      // concurrent change in that narrow window, same as the pre-existing
      // CAS contract.
      const currentOrder = await this.domain.ownedMobility
        .getOrderForRead(bookingRef)
        .catch(() => null);
      if (!currentOrder) {
        return {
          ok: false,
          errorCode: "RESOURCE_NOT_ACCESSIBLE",
          message: "Order not found at change commit time.",
        };
      }
      if ((currentOrder.aggregateVersion ?? 1) !== expectedVersion) {
        return {
          ok: false,
          errorCode: "ORDER_VERSION_CHANGED",
          message: "Order changed concurrently before confirmation commit.",
        };
      }
      const existingQualification = currentOrder.bookingQualification;
      const existingRequirements = currentOrder.bookingRequirements;
      if (!existingQualification || !existingRequirements) {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message:
            "Order is missing a qualification snapshot; cannot requalify this change.",
        };
      }
      const nextLuggageSize: "standard" | "oversized" | undefined =
        changes.luggage_size === "standard" ||
        changes.luggage_size === "oversized"
          ? changes.luggage_size
          : undefined;
      const mergedRequirementsInput: Omit<
        BookingRequirements,
        "policyVersion" | "validationReference"
      > = {
        passengerCount:
          typeof changes.passenger_count === "number"
            ? changes.passenger_count
            : existingRequirements.passengerCount,
        luggageCount:
          typeof changes.luggage_count === "number"
            ? changes.luggage_count
            : existingRequirements.luggageCount,
        luggageSize: nextLuggageSize ?? existingRequirements.luggageSize,
        requiredCapabilities: Array.isArray(changes.required_capabilities)
          ? (changes.required_capabilities as BookingRequirements["requiredCapabilities"])
          : existingRequirements.requiredCapabilities,
        bookerContact: existingRequirements.bookerContact,
        passengerContact: existingRequirements.passengerContact,
        driverContactRole: existingRequirements.driverContactRole,
      };
      const mergedPickup: VoiceResolvedLocation = updatedPickup
        ? (updatedPickup as unknown as VoiceResolvedLocation)
        : existingQualification.pickup;
      const mergedDropoff: VoiceResolvedLocation = updatedDropoff
        ? (updatedDropoff as unknown as VoiceResolvedLocation)
        : existingQualification.dropoff;
      const mergedTimingMode: "on_demand" | "scheduled" =
        changedTimingInput?.mode === "scheduled" ||
        changedTimingInput?.mode === "on_demand"
          ? changedTimingInput.mode
          : existingQualification.timingMode;
      const dispatched = isDispatched(currentOrder);
      const dispatchHash = proposal.payload.dispatchHash;
      const invalidVehicle = {
        ok: false,
        errorCode: "CAPABILITY_UNAVAILABLE",
        message: "原派車或資格已變更，原單保留，請重新核對或轉人工。",
      } as const;
      if (
        !canPrepareVoiceChange(currentOrder) ||
        dispatched !== (typeof dispatchHash === "string") ||
        (dispatched &&
          computePayloadHash(proposal.payload) !== proposal.payloadHash)
      )
        return invalidVehicle;
      const assigned =
        dispatched && tx
          ? await lockAssignedChange(
              currentOrder,
              mergedTimingMode === "scheduled"
                ? "taxi_reservation"
                : "taxi_realtime",
              this.domain,
              tx,
            )
          : null;
      if (dispatched && !assigned) return invalidVehicle;
      const mergedRequestedAtIso =
        mergedTimingMode === "on_demand"
          ? new Date().toISOString()
          : scheduledTimingWindow
            ? scheduledTimingWindow.requestedAtIso
            : existingQualification.requestedAt;
      let qualifyResult: {
        bookingRequirements: BookingRequirements;
        bookingQualification: BookingQualification;
      };
      try {
        qualifyResult = await this.booking!.drafts.qualifyResolved(
          sid,
          {
            pickup: mergedPickup,
            dropoff: mergedDropoff,
            timingMode: mergedTimingMode,
            requestedAt: mergedRequestedAtIso,
            timeZone: "Asia/Taipei",
            requirements: mergedRequirementsInput,
            expectedScope: proposal.payload.qualificationScope as {
              resourceScopeId: string;
              scopeVersion: number;
            },
          },
          tx,
        );
      } catch (err) {
        const mapped = this.mapQualificationError(err);
        if (mapped) return mapped;
        throw err;
      }
      if (assigned) {
        if (
          !this.stillQualified(qualifyResult) ||
          assignedChangeHash(currentOrder, assigned, qualifyResult) !==
            dispatchHash
        )
          return invalidVehicle;
      } else if (changesVehicleNeeds(changes) || changedTimingInput) {
        if (
          !hasBookingCapacity(await readCapacity(this.domain), qualifyResult)
        ) {
          return {
            ok: false,
            errorCode: "CAPABILITY_UNAVAILABLE",
            message: "沒有符合修改需求的車型，原單保留，請重新核對。",
          };
        }
      }
      const nextQualification = qualifyResult.bookingQualification;
      const nextRequirements = qualifyResult.bookingRequirements;
      const nextPickupAddress: VoiceResolvedLocation["address"] =
        typeof changes.pickup_point_ref === "string"
          ? {
              ...nextQualification.pickup.address,
              addressId: changes.pickup_point_ref,
            }
          : nextQualification.pickup.address;
      nextQualification.pickup = {
        ...nextQualification.pickup,
        address: nextPickupAddress,
      };

      let updated: OwnedOrderRecord;
      let finalizeChange: (() => Promise<void>) | undefined;
      try {
        const result = await this.domain.ownedMobility.commitVoiceOrderMutation(
          bookingRef,
          "voice-domain-tool-ports:change_booking",
          (current, currentVersion) => {
            if (
              currentVersion !== expectedVersion ||
              !canPrepareVoiceChange(current) ||
              isDispatched(current) !== dispatched ||
              (assigned &&
                (!(Date.parse(proposal.expiresAt) > Date.now()) ||
                  !this.stillQualified(qualifyResult) ||
                  assignedChangeHash(current, assigned, qualifyResult) !==
                    dispatchHash))
            ) {
              throw new ApiRequestError(
                409,
                "ORDER_VERSION_CHANGED",
                "Order changed concurrently before confirmation commit.",
              );
            }
            const nextOrder: OwnedOrderRecord = {
              ...current,
              bookingQualification: nextQualification,
              bookingRequirements: nextRequirements,
              luggageCount: nextRequirements.luggageCount,
              pickup: nextPickupAddress,
              dropoff: nextQualification.dropoff.address,
              timingMode: nextQualification.timingMode,
              dispatchSemantics:
                nextQualification.timingMode === "scheduled"
                  ? "reservation"
                  : "realtime",
              serviceProductCode: nextQualification.serviceProductCode,
              reservationWindowStart: scheduledTimingWindow
                ? scheduledTimingWindow.requestedAtIso
                : nextQualification.timingMode === "on_demand"
                  ? null
                  : current.reservationWindowStart,
              reservationWindowEnd: scheduledTimingWindow
                ? scheduledTimingWindow.windowEndIso
                : nextQualification.timingMode === "on_demand"
                  ? null
                  : current.reservationWindowEnd,
              ...(typeof changes.passenger_instructions === "string"
                ? { notes: changes.passenger_instructions }
                : {}),
            };
            return { order: nextOrder, result: nextOrder };
          },
          tx,
        );
        if ("order" in result) {
          updated = result.order;
          finalizeChange = result.finalize;
        } else {
          updated = result;
        }
      } catch (err) {
        if (err instanceof ApiRequestError) {
          return {
            ok: false,
            errorCode:
              err.code === "LOCATION_AMBIGUOUS"
                ? "LOCATION_AMBIGUOUS"
                : "ORDER_VERSION_CHANGED",
            message: err.message,
          };
        }
        throw err;
      }
      await repo.bindIntentResource(
        {
          intentId: proposal.intentId,
          boundOrderId: bookingRef,
          targetResourceRef: bookingRef,
          status: "committed",
        },
        tx,
      );
      await repo.upsertCallResourceLink(
        {
          voiceSessionId: sid,
          callId,
          intentId: proposal.intentId,
          resourceType: "order",
          resourceRef: bookingRef,
          ownershipSource:
            commitAuth.source === "same_call_bound"
              ? "receipt_bound"
              : CALL_RESOURCE_LINK_OWNERSHIP_GRANT_BOUND_OPERATION,
        },
        tx,
      );
      return {
        ok: true,
        resourceVersion: String(
          updated.aggregateVersion ?? expectedVersion + 1,
        ),
        ...(finalizeChange ? { finalize: finalizeChange } : {}),
        data: {
          effect: "change_booking",
          booking_ref: bookingRef,
          operation_ref: proposal.operationRef,
          status: updated.status,
          receipt_status: "succeeded",
        },
      };
    }

    if (proposal.effect === "cancel_booking") {
      if (!this.domain?.ownedMobility) {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message: "OwnedMobilityService unavailable.",
        };
      }
      const bookingRef = proposal.payload.bookingRef;
      if (typeof bookingRef !== "string" || !bookingRef) {
        return {
          ok: false,
          errorCode: "RESOURCE_NOT_ACCESSIBLE",
          message: "取消提案缺少原訂單參照。",
        };
      }
      const commitAuth = await new VoiceBookingAuthorizationService(
        repo,
        this.domain?.ownedMobilityRepository,
      ).resolveOrderMutationAuthorization({
        voiceSessionId: sid,
        resourceScopeId: context.claims.resourceScopeId,
        orderId: bookingRef,
        expectedGrantRef: proposal.identityGrantRef ?? null,
        ...(tx ? { executor: tx } : {}),
      });
      if (!commitAuth.authorized) {
        return {
          ok: false,
          errorCode: "RESOURCE_NOT_ACCESSIBLE",
          message:
            "Order authorization is missing, revoked, or expired at confirmation commit time.",
        };
      }
      const reason = String(proposal.payload.reason ?? "passenger_requested");
      const mobilityRead = this.domain.ownedMobility as unknown as {
        getOrderForRead?: (
          id: string,
        ) => Promise<OwnedOrderRecord | null> | OwnedOrderRecord | null;
        getOrder?: (
          id: string,
        ) => Promise<OwnedOrderRecord | null> | OwnedOrderRecord | null;
      };
      const orderReader =
        typeof mobilityRead.getOrderForRead === "function"
          ? mobilityRead.getOrderForRead.bind(mobilityRead)
          : typeof mobilityRead.getOrder === "function"
            ? mobilityRead.getOrder.bind(mobilityRead)
            : null;
      if (!orderReader) {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message:
            "Order reader unavailable; cannot verify current order state before cancellation.",
        };
      }
      let currentOrder: OwnedOrderRecord | null;
      try {
        currentOrder = await Promise.resolve(orderReader(bookingRef));
      } catch {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message:
            "Unable to verify current order state before cancellation; please retry.",
        };
      }
      if (!currentOrder) {
        return {
          ok: false,
          errorCode: "RESOURCE_NOT_ACCESSIBLE",
          message: "Order not found at cancellation commit time.",
        };
      }
      const expectedVersion =
        typeof proposal.payload.expectedAggregateVersion === "number"
          ? proposal.payload.expectedAggregateVersion
          : null;
      if (
        expectedVersion !== null &&
        (currentOrder.aggregateVersion ?? 1) !== expectedVersion
      ) {
        return {
          ok: false,
          errorCode: "ORDER_VERSION_CHANGED",
          message:
            "Order version changed after cancellation preview; please re-confirm.",
        };
      }
      const reEvaluated = isOrderCancelableWindow(currentOrder);
      if (!reEvaluated.cancelable) {
        return {
          ok: false,
          errorCode: "ORDER_VERSION_CHANGED",
          message: reEvaluated.policyNote,
        };
      }
      const expectedFeeKnown = Boolean(
        proposal.payload.feeKnown ?? typeof proposal.amountMinor === "number",
      );
      const expectedFeeMinor =
        proposal.payload.feeMinor !== undefined
          ? (proposal.payload.feeMinor as number | null)
          : (proposal.amountMinor ?? null);
      if (
        reEvaluated.feeKnown !== expectedFeeKnown ||
        reEvaluated.feeMinor !== expectedFeeMinor
      ) {
        return {
          ok: false,
          errorCode: "ORDER_VERSION_CHANGED",
          message:
            "Cancellation fee or policy changed after preview; please re-confirm.",
        };
      }
      let replacementQualification: Awaited<
        ReturnType<VoiceDomainToolPorts["qualifyReplacement"]>
      > = null;
      if (rebook) {
        const replacement = await repo.findProposalByRef(
          rebookRefs(rebook.attemptRef).create,
          tx,
        );
        const qualified =
          replacement &&
          replacement.status === "prepared" &&
          replacement.payloadHash === proposal.payload.replacementHash &&
          (await this.qualifyReplacement(
            currentOrder,
            replacement.payload,
            replacement.locationEvidenceRefs,
            context,
            tx,
          ));
        if (
          !qualified ||
          qualified.dispatchHash !== rebook.dispatchHash ||
          qualificationHash(qualified) !== rebook.qualificationHash ||
          rebook.product === currentOrder.serviceProductCode
        ) {
          return {
            ok: false,
            errorCode: "CAPABILITY_UNAVAILABLE",
            message: "新方案已失效，未取消原訂單。",
          };
        }
        replacementQualification = qualified;
      }
      // The checks above ran against `currentOrder`, read before this call
      // took the `FOR UPDATE` lock -- a stale-read race, not a guarantee.
      // `verifyAggregatePrecondition` re-runs the same comparison against
      // the row `cancelOwnedOrder` just locked, inside the same transaction
      // as the voice.session lock, so a real concurrent change is always
      // caught even when the fast check above happened to pass.
      const verifyAggregatePrecondition = (lockedOrder: OwnedOrderRecord) => {
        if (
          rebook &&
          (!replacementQualification ||
            !this.stillQualified(replacementQualification) ||
            !hasBookingCapacity(
              replacementQualification.capacity,
              replacementQualification,
            ) ||
            (rebook.dispatchHash !== null &&
              (!replacementQualification.locked ||
                replacementDispatchHash(
                  lockedOrder,
                  replacementQualification.locked,
                  replacementQualification.bookingRequirements,
                  replacementQualification.capacity,
                ) !== rebook.dispatchHash)) ||
            originalConditions(lockedOrder) !== rebook.originalHash ||
            !(Date.parse(rebook.expiresAt) > Date.now()))
        ) {
          throw new ApiRequestError(
            409,
            "ORDER_VERSION_CHANGED",
            "原單條件已變更或預查已過期。",
          );
        }
        if (
          expectedVersion !== null &&
          (lockedOrder.aggregateVersion ?? 1) !== expectedVersion
        ) {
          throw new ApiRequestError(
            409,
            "ORDER_VERSION_CHANGED",
            "Order version changed after cancellation preview; please re-confirm.",
          );
        }
        const lockedReEvaluated = isOrderCancelableWindow(lockedOrder);
        if (!lockedReEvaluated.cancelable) {
          throw new ApiRequestError(
            409,
            "ORDER_VERSION_CHANGED",
            lockedReEvaluated.policyNote,
          );
        }
        if (
          lockedReEvaluated.feeKnown !== expectedFeeKnown ||
          lockedReEvaluated.feeMinor !== expectedFeeMinor
        ) {
          throw new ApiRequestError(
            409,
            "ORDER_VERSION_CHANGED",
            "Cancellation fee or policy changed after preview; please re-confirm.",
          );
        }
      };
      let cancelled: OwnedOrderRecord;
      let finalizeCancellation: (() => Promise<void>) | undefined;
      try {
        if (tx) {
          const result = await this.domain.ownedMobility.cancelOwnedOrder(
            bookingRef,
            { reason },
            undefined,
            { executor: tx, verifyAggregatePrecondition },
          );
          // Mocked `OwnedMobilityService` test doubles that predate this
          // overload (and ignore the extra `executor` argument) resolve
          // with a bare `OwnedOrderRecord` rather than `{ order, finalize }`.
          // Tolerate both shapes instead of assuming the new one just
          // because `tx` was truthy.
          if (result && typeof result === "object" && "order" in result) {
            cancelled = (result as { order: OwnedOrderRecord }).order;
            finalizeCancellation = (
              result as { finalize?: () => Promise<void> }
            ).finalize;
          } else {
            cancelled = result as unknown as OwnedOrderRecord;
          }
        } else {
          cancelled = await this.domain.ownedMobility.cancelOwnedOrder(
            bookingRef,
            { reason },
          );
        }
      } catch (err) {
        if (err instanceof ApiRequestError) {
          return {
            ok: false,
            errorCode:
              err.code === "OWNED_ORDER_NOT_FOUND"
                ? "RESOURCE_NOT_ACCESSIBLE"
                : "ORDER_VERSION_CHANGED",
            message: err.message,
          };
        }
        throw err;
      }
      await repo.bindIntentResource(
        {
          intentId: proposal.intentId,
          boundOrderId: bookingRef,
          targetResourceRef: bookingRef,
          status: "committed",
        },
        tx,
      );
      // The upsert fills a null intent on conflict. Keep a historical link
      // independent of this cancellation so the next step can still use it.
      const alreadyLinked =
        rebook &&
        (await repo.listCallResourceLinks(sid, "order", tx)).some(
          (link) => link.resourceRef === bookingRef && link.callId === callId,
        );
      if (!alreadyLinked) {
        await repo.upsertCallResourceLink(
          {
            voiceSessionId: sid,
            callId,
            intentId: proposal.intentId,
            resourceType: "order",
            resourceRef: bookingRef,
            ownershipSource:
              commitAuth.source === "same_call_bound"
                ? "receipt_bound"
                : CALL_RESOURCE_LINK_OWNERSHIP_GRANT_BOUND_OPERATION,
          },
          tx,
        );
      }
      return {
        ok: true,
        resourceVersion: String(
          cancelled.aggregateVersion ?? currentOrder.aggregateVersion ?? 1,
        ),
        data: {
          effect: "cancel_booking",
          booking_ref: bookingRef,
          operation_ref: proposal.operationRef,
          ...(rebook
            ? {
                replacement_proposal_ref: rebookRefs(rebook.attemptRef).create,
                replacement_operation_ref: rebookRefs(rebook.attemptRef)
                  .createOp,
                replacement_status: "awaiting_separate_confirmation",
              }
            : {}),
          status: cancelled.status ?? "cancelled",
          fee_minor: proposal.amountMinor ?? null,
          fee_known: Boolean(
            proposal.payload.feeKnown ??
            typeof proposal.amountMinor === "number",
          ),
          receipt_status: "succeeded",
        },
        ...(finalizeCancellation ? { finalize: finalizeCancellation } : {}),
      };
    }

    if (
      proposal.effect === "create_customer_case" ||
      proposal.effect === "append_customer_case"
    ) {
      if (!this.domain?.complaints) {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message: "ComplaintService unavailable.",
        };
      }
      if (
        proposal.effect === "append_customer_case" &&
        proposal.payload.caseRef
      ) {
        const targetCaseRef = String(proposal.payload.caseRef);
        const authorizedCase = await this.isCaseAuthorizedForSession(
          repo,
          sid,
          targetCaseRef,
          context.authorizedOrderIds,
        );
        if (!authorizedCase) {
          return {
            ok: false,
            errorCode: "RESOURCE_NOT_ACCESSIBLE",
            message: "Customer case is not accessible under this session.",
          };
        }
        const updatedCaseRaw = await Promise.resolve(
          this.domain.complaints.addComplaintCaseNote(
            targetCaseRef,
            { note: String(proposal.payload.description) },
            proposal.operationRef,
            {
              captureAudit: true,
              commandIdentity: {
                scope: "voice_booking_tool",
                key: `${sid}:${proposal.effect}:${proposal.operationRef}`,
              },
            },
          ),
        );
        const updatedCase = unwrapComplaintCaseResult(updatedCaseRaw);
        await repo.bindIntentResource(
          {
            intentId: proposal.intentId,
            targetResourceRef: updatedCase.caseNo,
            status: "committed",
          },
          tx,
        );
        await repo.upsertCallResourceLink(
          {
            voiceSessionId: sid,
            callId,
            intentId: proposal.intentId,
            resourceType: "customer_case",
            resourceRef: updatedCase.caseNo,
          },
          tx,
        );
        return {
          ok: true,
          data: {
            effect: proposal.effect,
            case_ref: updatedCase.caseNo,
            operation_ref: proposal.operationRef,
            receipt_status: "succeeded",
          },
        };
      }
      const categoryMap = {
        complaint: "driver_service",
        lost_property: "lost_and_found",
        general_inquiry: "other",
      } as const;
      const categoryKey = String(
        proposal.payload.category ?? "general_inquiry",
      ) as "complaint" | "lost_property" | "general_inquiry";
      const createdRaw = await Promise.resolve(
        this.domain.complaints.createComplaintCase(
          {
            caseSource: "phone",
            relatedOrderId: proposal.payload.bookingRef
              ? String(proposal.payload.bookingRef)
              : null,
            relatedCallId: callId,
            category: categoryMap[categoryKey],
            severity: "normal",
            description: String(proposal.payload.description),
          },
          proposal.operationRef,
          {
            captureAudit: true,
            commandIdentity: {
              scope: "voice_booking_tool",
              key: `${sid}:${proposal.effect}:${proposal.operationRef}`,
            },
          },
        ),
      );
      const created = unwrapComplaintCaseResult(createdRaw);
      await repo.bindIntentResource(
        {
          intentId: proposal.intentId,
          targetResourceRef: created.caseNo,
          status: "committed",
        },
        tx,
      );
      await repo.upsertCallResourceLink(
        {
          voiceSessionId: sid,
          callId,
          intentId: proposal.intentId,
          resourceType: "customer_case",
          resourceRef: created.caseNo,
        },
        tx,
      );
      return {
        ok: true,
        data: {
          effect: proposal.effect,
          case_ref: created.caseNo,
          operation_ref: proposal.operationRef,
          receipt_status: "succeeded",
        },
      };
    }

    if (proposal.effect === "execute_policy_refund") {
      if (!this.domain?.paymentRefund) {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message: "PaymentRefundService unavailable.",
        };
      }
      const bookingRef = String(proposal.payload.bookingRef);
      const expectedGrantRef = String(proposal.payload.grantRef ?? "");
      const activeGrants = await repo.listActiveIdentityGrants(
        sid,
        "refund_access",
      );
      const currentGrant = activeGrants.find(
        (g) =>
          g.grantRef === expectedGrantRef &&
          this.isRefundGrantAuthorizedForOrder(g, bookingRef),
      );
      if (!currentGrant) {
        return {
          ok: false,
          errorCode: "IDENTITY_REQUIRED",
          message:
            "Refund identity grant is missing, revoked, expired, or not authorized for this booking.",
        };
      }
      const runtimeMapping =
        context.verifiedCallScope?.resourceScope.runtimeMapping;
      const authoritativePolicyMax =
        typeof runtimeMapping?.voiceAutoRefundMaxMinor === "number" &&
        Number.isFinite(runtimeMapping.voiceAutoRefundMaxMinor)
          ? runtimeMapping.voiceAutoRefundMaxMinor
          : 0;
      const requestedRefundMinor = Number(
        proposal.payload.refundableAmountMinor ?? proposal.amountMinor ?? 0,
      );
      if (
        authoritativePolicyMax <= 0 ||
        requestedRefundMinor <= 0 ||
        requestedRefundMinor > authoritativePolicyMax
      ) {
        return {
          ok: false,
          errorCode: "REFUND_NOT_ELIGIBLE",
          message:
            "Refund exceeds authoritative auto-refund policy maximum at commit time.",
        };
      }
      const refunded = await this.domain.paymentRefund.executeVoicePolicyRefund(
        {
          voiceSessionId: sid,
          grantRef: currentGrant.grantRef,
          orderId: bookingRef,
          reason: String(proposal.payload.reason),
          policyAutoMaxMinor: authoritativePolicyMax,
        },
      );
      await repo.bindIntentResource(
        {
          intentId: proposal.intentId,
          targetResourceRef: refunded.refundId,
          status: "committed",
        },
        tx,
      );
      await repo.upsertCallResourceLink(
        {
          voiceSessionId: sid,
          callId,
          intentId: proposal.intentId,
          resourceType: "refund",
          resourceRef: refunded.refundId,
        },
        tx,
      );
      return {
        ok: true,
        data: {
          effect: "execute_policy_refund",
          refund_ref: refunded.refundId,
          amount_minor: refunded.amountMinor,
          operation_ref: proposal.operationRef,
          receipt_status: "succeeded",
        },
      };
    }

    if (proposal.effect === "submit_refund_review") {
      if (!this.domain?.complaints) {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message: "ComplaintService unavailable for refund review.",
        };
      }
      const reviewCaseRaw = await Promise.resolve(
        this.domain.complaints.createComplaintCase(
          {
            caseSource: "phone",
            relatedOrderId: String(proposal.payload.bookingRef),
            relatedCallId: callId,
            category: "fare_dispute",
            severity: "normal",
            description: `退款審核申請：${String(proposal.payload.reason)}`,
          },
          proposal.operationRef,
          {
            captureAudit: true,
            commandIdentity: {
              scope: "voice_booking_tool",
              key: `${sid}:${proposal.effect}:${proposal.operationRef}`,
            },
          },
        ),
      );
      const reviewCase = unwrapComplaintCaseResult(reviewCaseRaw);
      await repo.bindIntentResource(
        {
          intentId: proposal.intentId,
          targetResourceRef: reviewCase.caseNo,
          status: "committed",
        },
        tx,
      );
      await repo.upsertCallResourceLink(
        {
          voiceSessionId: sid,
          callId,
          intentId: proposal.intentId,
          resourceType: "customer_case",
          resourceRef: reviewCase.caseNo,
        },
        tx,
      );
      return {
        ok: true,
        data: {
          effect: "submit_refund_review",
          case_ref: reviewCase.caseNo,
          operation_ref: proposal.operationRef,
          status: "review_submitted",
          receipt_status: "succeeded",
        },
      };
    }

    // schedule_callback runs under the confirmation's voice.session lock.
    const callbacks = this.domain?.callbacks;
    if (!callbacks || !tx || proposal.effect !== "schedule_callback") {
      return {
        ok: false,
        errorCode: "CAPABILITY_UNAVAILABLE",
        message: "Transactional callback creation unavailable.",
      };
    }
    const {
      contactRef,
      contactVersion,
      maskedDestination,
      verificationEventRef,
    } = proposal.payload;
    const destination =
      typeof contactRef === "string"
        ? await this.verifiedCallbackDestination(repo, sid, contactRef, tx)
        : null;
    if (
      !destination ||
      proposal.confirmationPurpose !== "schedule_callback" ||
      destination.grantRef !== proposal.identityGrantRef ||
      destination.eventRef !== verificationEventRef ||
      maskPhone(destination.phone) !== maskedDestination ||
      typeof contactVersion !== "number" ||
      computePayloadHash(proposal.payload) !== proposal.payloadHash
    ) {
      return {
        ok: false,
        errorCode: "IDENTITY_REQUIRED",
        message:
          "Verify the callback destination and prepare a new confirmation.",
      };
    }
    const replaceHandoffRef = proposal.payload.replaceHandoffRef
      ? String(proposal.payload.replaceHandoffRef)
      : null;
    const parsedSchedule = parseCallbackWindowSchedule(
      proposal.payload.callbackWindow,
    );
    const callbackReason = proposal.payload.callbackWindow
      ? `${String(proposal.payload.pendingGoal ?? "voice_callback")} (${String(proposal.payload.callbackWindow)})`
      : String(proposal.payload.pendingGoal ?? "voice_callback");
    let createdCallback: {
      task: { taskId: string };
    };
    try {
      const binding =
        await this.booking!.contacts.bindConfirmedCallbackRecipient(
          sid,
          contactVersion,
          destination.phone,
          confirmationId,
          tx,
        );
      if (replaceHandoffRef) {
        if (!this.domain?.handoffService) {
          return {
            ok: false,
            errorCode: "CAPABILITY_UNAVAILABLE",
            message: "Handoff replacement unavailable.",
          };
        }
        const cancelled = await this.domain.handoffService.cancelHandoff({
          voiceSessionId: sid,
          handoffRef: replaceHandoffRef,
          expectedLeaseEpoch: context.claims.leaseEpoch,
          executor: tx,
        });
        if (!cancelled.ok) {
          return {
            ok: false,
            errorCode: cancelled.errorCode,
            message: cancelled.message,
          };
        }
      }
      createdCallback = await callbacks.createCallbackDurable(
        {
          voiceSessionId: sid,
          resourceScopeId: context.claims.resourceScopeId,
          actionKey: `${sid}:create_callback:${proposal.operationRef}`,
          ...binding,
          verifiedContactPhone: destination.phone,
          consentSnapshotHash: proposal.payloadHash,
          reason: callbackReason,
          scheduledAt: parsedSchedule.scheduledAt,
          dueAt: parsedSchedule.dueAt,
        },
        tx,
      );
    } catch (err) {
      if (err instanceof ApiRequestError) {
        return {
          ok: false,
          errorCode:
            err.code === "CALLBACK_CONTACT_CONSENT_REQUIRED" ||
            err.code === "CALLBACK_CONTACT_REVISION_CHANGED"
              ? "IDENTITY_REQUIRED"
              : "CAPABILITY_UNAVAILABLE",
          message: err.message,
        };
      }
      throw err;
    }
    await repo.bindIntentResource(
      {
        intentId: proposal.intentId,
        targetResourceRef: createdCallback.task.taskId,
        status: "committed",
      },
      tx,
    );
    await repo.upsertCallResourceLink(
      {
        voiceSessionId: sid,
        callId,
        intentId: proposal.intentId,
        resourceType: "callback",
        resourceRef: createdCallback.task.taskId,
      },
      tx,
    );
    return {
      ok: true,
      data: {
        effect: "schedule_callback",
        callback_ref: createdCallback.task.taskId,
        operation_ref: proposal.operationRef,
        replaced_handoff_ref: replaceHandoffRef,
        receipt_status: "succeeded",
      },
    };
  }

  private async handleGetOperationStatus(
    operationRef: string,
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const repo = this.booking?.repository;
    if (!repo) {
      return this.unavailable(
        "get_operation_status",
        "Operation status repository unavailable.",
        corr,
      );
    }
    const intent = await repo.findIntentByOperationRef(
      context.claims.voiceSessionId,
      operationRef,
    );
    if (!intent) {
      return this.rejected(
        "get_operation_status",
        "RESOURCE_NOT_ACCESSIBLE",
        "Operation reference not found in this session.",
        corr,
      );
    }
    if (
      intent.status === "abandoned" &&
      intent.effect === "create_booking" &&
      intent.taskRef &&
      isReplacementTask(intent.taskRef)
    ) {
      const sid = context.claims.voiceSessionId;
      const unsubmitted = await repo.withTransaction(async (tx) => {
        const session = await repo.findSessionById(sid, tx, true);
        const request = await latestRequest(
          repo,
          sid,
          { taskRef: intent.taskRef! },
          tx,
        );
        if (!session || !request?.attemptRef) return null;
        const proposal = await repo.findProposalByRef(
          rebookRefs(request.attemptRef).create,
          tx,
        );
        if (
          proposal?.operationRef !== operationRef ||
          proposal.intentId !== intent.intentId
        )
          return null;
        return unsubmittedReplacement(
          repo,
          tx,
          session,
          proposal,
          context,
          "read",
        );
      });
      if (!unsubmitted)
        return this.rejected(
          "get_operation_status",
          "RESOURCE_NOT_ACCESSIBLE",
          "無法核對換車操作授權與收據。",
          corr,
        );
      return this.ok(
        "get_operation_status",
        {
          ...unsubmitted,
          task_ref: intent.taskRef,
          status: unsubmitted.receipt_status,
          resource_ref: null,
        },
        corr,
        ["request_handoff"],
      );
    }
    const executionReceipt =
      typeof (
        repo as unknown as { findOperationReceiptByExecutionRef?: unknown }
      ).findOperationReceiptByExecutionRef === "function"
        ? await repo.findOperationReceiptByExecutionRef(
            context.claims.voiceSessionId,
            operationRef,
          )
        : null;
    const session = await repo.findSessionById(context.claims.voiceSessionId);
    const brandId =
      context.verifiedCallScope?.resourceScope.brandId ?? "default";
    const receipt = session
      ? await repo.findReceiptByActionKey(
          brandId,
          session.callId,
          intent.intentId,
          intent.action,
        )
      : null;

    return this.ok(
      "get_operation_status",
      {
        operation_ref: operationRef,
        task_ref: intent.taskRef ?? intent.intentId,
        effect: intent.effect ?? intent.action,
        status: executionReceipt?.state ?? receipt?.status ?? intent.status,
        resource_ref:
          executionReceipt?.resourceRef ??
          intent.targetResourceRef ??
          intent.boundOrderId ??
          null,
      },
      corr,
    );
  }

  private deterministicRef(
    prefix: string,
    voiceSessionId: string,
    toolName: string,
    executionRef: string | undefined,
  ): string {
    const trimmed = executionRef?.trim();
    if (!trimmed) {
      return `${prefix}_${randomUUID().slice(0, 12)}`;
    }
    const digest = createHash("sha256")
      .update(`${voiceSessionId}:${toolName}:${trimmed}`)
      .digest("hex")
      .slice(0, 12);
    return `${prefix}_${digest}`;
  }

  private async isCaseAuthorizedForSession(
    repo: VoiceBookingRepository,
    voiceSessionId: string,
    caseRef: string,
    authorizedOrderIds: readonly string[],
  ): Promise<boolean> {
    const [links, grants] = await Promise.all([
      repo.listCallResourceLinks(voiceSessionId, "customer_case"),
      repo.listActiveIdentityGrants(voiceSessionId, "case_access"),
    ]);
    if (
      links.some((l) => l.resourceRef === caseRef) ||
      grants.some(
        (g) =>
          !g.revokedAt &&
          (!g.expiresAt || Date.parse(g.expiresAt) > Date.now()) &&
          Array.isArray(g.allowedResourceRefs) &&
          g.allowedResourceRefs.includes(caseRef),
      )
    ) {
      return true;
    }
    if (this.domain?.complaints) {
      const existingCase = await Promise.resolve(
        this.domain.complaints.getComplaintCaseForOps(caseRef),
      ).catch(() => null);
      if (
        existingCase?.relatedOrderId &&
        authorizedOrderIds.includes(existingCase.relatedOrderId)
      ) {
        return true;
      }
    }
    return false;
  }

  private isRefundGrantAuthorizedForOrder(
    grant: {
      revokedAt?: string | null;
      expiresAt?: string;
      allowedResourceRefs?: string[];
    },
    bookingRef: string,
  ): boolean {
    if (grant.revokedAt) return false;
    if (grant.expiresAt && Date.parse(grant.expiresAt) <= Date.now()) {
      return false;
    }
    if (Array.isArray(grant.allowedResourceRefs)) {
      return grant.allowedResourceRefs.includes(bookingRef);
    }
    return true;
  }

  private async findLocationByLocationRef(
    voiceSessionId: string,
    locationRef: string,
    executor?: VoiceQueryExecutor,
  ): Promise<Record<string, unknown> | null> {
    const repo = this.booking?.repository;
    if (!repo) return null;
    return repo.findResolvedLocationByRef(
      voiceSessionId,
      locationRef,
      executor,
    );
  }

  /** The pickup point must be the selection stored in the server's location task. */
  private isPickupPointRefConsistent(
    loc: Record<string, unknown> | null,
    pickupPointRef: string,
  ): boolean {
    if (!loc) return false;
    const pickupPlan = (loc as { pickupPlan?: unknown }).pickupPlan;
    if (!pickupPlan || typeof pickupPlan !== "object") return false;
    const ref = (pickupPlan as { pickupPointRef?: unknown }).pickupPointRef;
    return ref === pickupPointRef;
  }

  /** Maps an `ApiRequestError` thrown by `VoiceBookingDraftService.qualifyResolved`
   * into a `{ok:false}` effect result when (and only when) its code is a
   * valid `VoiceToolErrorCode` the voice tool contract can carry -- e.g.
   * the area-review failure is remapped onto the pre-existing
   * `PICKUP_NOT_SERVICEABLE` code callers already handle. Anything else
   * (`VOICE_PRODUCT_HANDOFF_REQUIRED`, `VOICE_QUALIFICATION_STALE`,
   * `VOICE_SESSION_NOT_OWNER`, `VOICE_ABSOLUTE_TIME_REQUIRED`,
   * `VOICE_RESERVATION_WINDOW_INVALID`, `BOOKING_REQUIREMENTS_UNSUPPORTED`,
   * ...) is not in that contract and is returned as `null` so the caller
   * rethrows it as a genuine failure instead of inventing a tool error code
   * for it. */
  private mapQualificationError(
    err: unknown,
  ): { ok: false; errorCode: VoiceToolErrorCode; message: string } | null {
    if (!(err instanceof ApiRequestError)) return null;
    if (err.code === "VOICE_SERVICE_AREA_REVIEW_REQUIRED") {
      return {
        ok: false,
        errorCode: "PICKUP_NOT_SERVICEABLE",
        message: err.message,
      };
    }
    const parsed = voiceToolErrorCodeSchema.safeParse(err.code);
    if (parsed.success) {
      return { ok: false, errorCode: parsed.data, message: err.message };
    }
    return null;
  }

  private checkSessionAllowsVerificationPurpose(
    session: Pick<
      VoiceSessionRecord,
      "dialogState" | "controlOwner" | "conversationMode"
    > | null,
    purpose: PendingVerificationChallenge["purpose"],
  ):
    | { ok: true }
    | {
        ok: false;
        errorCode: "OWNER_CHANGED" | "HANDOFF_WAIT_ACTIVE";
        message: string;
        data?: Record<string, unknown>;
      } {
    if (
      !session ||
      session.dialogState === "closed" ||
      (session.controlOwner && session.controlOwner !== "ai")
    ) {
      return {
        ok: false,
        errorCode: "OWNER_CHANGED",
        message: "Session is closed or no longer controlled by AI.",
      };
    }
    const mode = resolveSessionConversationMode(session);
    if (mode === "connecting" || mode === "human") {
      return {
        ok: false,
        errorCode: "OWNER_CHANGED",
        message:
          "Session is currently connecting or controlled by a human agent.",
        data: { conversation_mode: mode },
      };
    }
    if (mode === "handoff_wait" && purpose !== "callback_contact") {
      return {
        ok: false,
        errorCode: "HANDOFF_WAIT_ACTIVE",
        message:
          "Only callback_contact verification is permitted while waiting for handoff.",
        data: { conversation_mode: mode, purpose },
      };
    }
    return { ok: true };
  }
}
