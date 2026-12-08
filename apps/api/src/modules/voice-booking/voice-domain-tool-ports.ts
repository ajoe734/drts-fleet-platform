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
  type VoiceToolErrorCode,
  type VoiceToolExecutionResult,
} from "@drts/contracts";
import { ApiRequestError } from "../../common/api-envelope";
import { GeoService } from "../geo/geo.service";
import {
  VoiceLocationService,
  type ConversationalLocationStore,
  type ConversationalLocationTaskState,
  type ResolveLocationToolInput,
} from "../geo/voice-location.service";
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
} from "./voice-booking.repository";
import {
  decryptDialogueSnapshotContent,
  encryptDialogueSnapshotContent,
  resolveDialogueSnapshotEncryptionKey,
} from "./voice-dialogue-snapshot-crypto";
import { VoiceBookingDraftService } from "./voice-booking-draft.service";
import { VoiceBookingCommandService } from "./voice-booking-command.service";
import { VoiceCallbackService } from "./voice-callback.service";
import { VoiceConfirmationService } from "./voice-confirmation.service";
import { VoiceContactService } from "./voice-contact.service";
import { VoiceDispatchProjectionService } from "./voice-dispatch-projection.service";
import { VoiceHandoffToolPorts } from "./voice-handoff-tool-ports";
import { VoiceHandoffService } from "./voice-handoff.service";
import { VoicePolicyService } from "./voice-policy.service";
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
  destination: string;
  maskedDestination: string;
  otpChallenge: string;
  expiresAt: string;
  resourceRefs: string[];
}

const VALID_VOICE_TOOL_ERROR_CODES = new Set<VoiceToolErrorCode>([
  "IDENTITY_REQUIRED",
  "GRANT_EXPIRED",
  "RESOURCE_NOT_ACCESSIBLE",
  "LOCATION_AMBIGUOUS",
  "PICKUP_NOT_SERVICEABLE",
  "PROPOSAL_EXPIRED",
  "ORDER_VERSION_CHANGED",
  "CONFIRMATION_NOT_ARMED",
  "CONFIRMATION_SOURCE_AMBIGUOUS",
  "NEWER_INPUT_PENDING",
  "HANDOFF_WAIT_ACTIVE",
  "OWNER_CHANGED",
  "OPERATION_PENDING",
  "NO_AGENT_AVAILABLE",
  "TOO_LATE_CONNECTING",
  "REFUND_REVIEW_REQUIRED",
  "REFUND_NOT_ELIGIBLE",
  "CAPABILITY_UNAVAILABLE",
]);

function toVoiceToolErrorCode(code: unknown): VoiceToolErrorCode | undefined {
  return typeof code === "string" &&
    VALID_VOICE_TOOL_ERROR_CODES.has(code as VoiceToolErrorCode)
    ? (code as VoiceToolErrorCode)
    : undefined;
}

function formatRecoveredReceiptData(
  proposal: VoiceProposalRecord,
  receipt: VoiceOperationReceiptView,
): Record<string, unknown> {
  const resourceRef = receipt.resourceRef ?? null;
  const base: Record<string, unknown> = {
    effect: proposal.effect,
    operation_ref: proposal.operationRef,
    task_ref: proposal.taskRef,
    receipt_status: receipt.state,
    idempotent_replay: true,
  };
  switch (proposal.effect) {
    case "create_booking":
    case "change_booking":
    case "cancel_booking":
      return { ...base, booking_ref: resourceRef };
    case "create_customer_case":
    case "append_customer_case":
    case "submit_refund_review":
      return { ...base, case_ref: resourceRef };
    case "execute_policy_refund":
      return { ...base, refund_ref: resourceRef };
    case "schedule_callback":
      return { ...base, callback_ref: resourceRef };
    default:
      return { ...base, resource_ref: resourceRef };
  }
}

type ConfirmedEffectResult =
  | { ok: true; data: Record<string, unknown>; resourceVersion?: string }
  | {
      ok: false;
      errorCode: VoiceToolErrorCode;
      message: string;
      data?: Record<string, unknown>;
    };

function isConfirmedEffectResult(
  value: unknown,
): value is ConfirmedEffectResult {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { ok?: unknown }).ok === "boolean"
  );
}

const repoChallengeStores = new WeakMap<
  object,
  Map<string, PendingVerificationChallenge>
>();
const repoVerifiedContacts = new WeakMap<object, Map<string, string>>();

function getRepoChallengeMap(
  repo: object,
): Map<string, PendingVerificationChallenge> {
  let map = repoChallengeStores.get(repo);
  if (!map) {
    map = new Map<string, PendingVerificationChallenge>();
    repoChallengeStores.set(repo, map);
  }
  return map;
}

function getRepoVerifiedContactMap(repo: object): Map<string, string> {
  let map = repoVerifiedContacts.get(repo);
  if (!map) {
    map = new Map<string, string>();
    repoVerifiedContacts.set(repo, map);
  }
  return map;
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
    private readonly domain?: {
      locationService?: VoiceLocationService;
      ownedMobility?: OwnedMobilityService;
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

    const outcome = await locService.executeConversationalResolve({
      voiceSessionId: context.claims.voiceSessionId,
      input,
      store,
      productKind,
      ...(approvedAutonomousZoneIds ? { approvedAutonomousZoneIds } : {}),
      pickupHints: hintAddresses,
    });
    return {
      tool: "resolve_location",
      outcome: outcome.outcome,
      ...(outcome.errorCode ? { error_code: outcome.errorCode } : {}),
      data: outcome.data,
      correlation_ref: corr,
    };
  }

  private challengeAad(voiceSessionId: string, challengeRef: string): string {
    return JSON.stringify([
      "voice.identity_challenge.v1",
      voiceSessionId,
      challengeRef,
    ]);
  }

  private async persistVerificationChallenge(
    repo: VoiceBookingRepository,
    challenge: PendingVerificationChallenge,
    corr: string,
  ): Promise<void> {
    getRepoChallengeMap(repo).set(challenge.challengeRef, challenge);
    if (typeof repo.appendApplicationEvent !== "function") return;
    const key = resolveDialogueSnapshotEncryptionKey();
    const sealed = key
      ? encryptDialogueSnapshotContent(
          { destination: challenge.destination },
          key,
          this.challengeAad(challenge.voiceSessionId, challenge.challengeRef),
        )
      : null;
    await repo
      .appendApplicationEvent({
        eventRef: `evt_chal_iss_${challenge.challengeRef}`,
        voiceSessionId: challenge.voiceSessionId,
        causationRef: corr,
        eventType: "identity_challenge_issued",
        publicProjection: {
          challenge_ref: challenge.challengeRef,
          purpose: challenge.purpose,
          method: challenge.method,
          masked_destination: challenge.maskedDestination,
          otp_challenge: challenge.otpChallenge,
          expires_at: challenge.expiresAt,
          resource_refs: challenge.resourceRefs,
          ...(sealed
            ? {
                sealed_destination: {
                  keyVersion: sealed.keyVersion,
                  nonce: sealed.nonce.toString("base64"),
                  ciphertext: sealed.ciphertext.toString("base64"),
                  authTag: sealed.authTag.toString("base64"),
                },
              }
            : {}),
        },
        occurredAt: new Date().toISOString(),
      })
      .catch(() => undefined);
  }

  private async loadVerificationChallenge(
    repo: VoiceBookingRepository,
    voiceSessionId: string,
    challengeRef: string,
  ): Promise<PendingVerificationChallenge | undefined> {
    const memoryHit = getRepoChallengeMap(repo).get(challengeRef);
    if (memoryHit) return memoryHit;
    if (typeof repo.listApplicationEvents !== "function") return undefined;
    const events = await repo
      .listApplicationEvents(voiceSessionId, 0)
      .catch(() => []);
    let issued: PendingVerificationChallenge | undefined;
    for (const ev of events) {
      const proj = ev.publicProjection ?? {};
      if (proj.challenge_ref !== challengeRef) continue;
      if (ev.eventType === "identity_challenge_consumed") {
        issued = undefined;
      } else if (ev.eventType === "identity_challenge_issued") {
        let destination = "";
        const sealed = proj.sealed_destination as
          | {
              keyVersion?: string;
              nonce?: string;
              ciphertext?: string;
              authTag?: string;
            }
          | undefined;
        const key = resolveDialogueSnapshotEncryptionKey();
        if (
          sealed &&
          key &&
          sealed.keyVersion === key.version &&
          typeof sealed.nonce === "string" &&
          typeof sealed.ciphertext === "string" &&
          typeof sealed.authTag === "string"
        ) {
          try {
            const decrypted = decryptDialogueSnapshotContent(
              {
                keyVersion: sealed.keyVersion,
                nonce: Buffer.from(sealed.nonce, "base64"),
                ciphertext: Buffer.from(sealed.ciphertext, "base64"),
                authTag: Buffer.from(sealed.authTag, "base64"),
              },
              (v) => (v === key.version ? key.key : null),
              this.challengeAad(voiceSessionId, challengeRef),
            ) as { destination?: unknown };
            if (typeof decrypted?.destination === "string") {
              destination = decrypted.destination;
            }
          } catch {
            destination = "";
          }
        }
        if (destination) {
          issued = {
            challengeRef,
            voiceSessionId,
            purpose: proj.purpose as PendingVerificationChallenge["purpose"],
            method: proj.method as PendingVerificationChallenge["method"],
            destination,
            maskedDestination: String(proj.masked_destination ?? ""),
            otpChallenge: String(proj.otp_challenge ?? challengeRef),
            expiresAt: String(proj.expires_at ?? ""),
            resourceRefs: Array.isArray(proj.resource_refs)
              ? proj.resource_refs.map((r) => String(r))
              : [],
          };
        }
      }
    }
    return issued;
  }

  private async markVerificationChallengeConsumed(
    repo: VoiceBookingRepository,
    voiceSessionId: string,
    challengeRef: string,
    corr: string,
  ): Promise<void> {
    getRepoChallengeMap(repo).delete(challengeRef);
    if (typeof repo.appendApplicationEvent !== "function") return;
    await repo
      .appendApplicationEvent({
        eventRef: `evt_chal_con_${challengeRef}`,
        voiceSessionId,
        causationRef: corr,
        eventType: "identity_challenge_consumed",
        publicProjection: { challenge_ref: challengeRef },
        occurredAt: new Date().toISOString(),
      })
      .catch(() => undefined);
  }

  private async resolveUnmaskedContactDestination(
    repo: VoiceBookingRepository,
    voiceSessionId: string,
    targetContactRef: string,
  ): Promise<string | null> {
    const cached = getRepoVerifiedContactMap(repo).get(
      `${voiceSessionId}:${targetContactRef}`,
    );
    if (cached) return cached;

    const contactsAny = this.booking?.contacts as unknown as
      | {
          getEffectiveContactsDurable?: (sid: string) => Promise<{
            assertedCallerPhone?: string;
            bookerContact?: { phone?: string };
            passengerContact?: { phone?: string };
            callbackRecipient?: { phone?: string };
          } | null>;
        }
      | undefined;
    if (typeof contactsAny?.getEffectiveContactsDurable === "function") {
      const effective = await contactsAny
        .getEffectiveContactsDurable(voiceSessionId)
        .catch(() => null);
      if (effective) {
        const candidates = [
          effective.callbackRecipient?.phone,
          effective.passengerContact?.phone,
          effective.bookerContact?.phone,
          effective.assertedCallerPhone,
        ];
        for (const candidate of candidates) {
          if (
            typeof candidate === "string" &&
            candidate.trim() &&
            !candidate.includes("*")
          ) {
            // Confirm this contact_ref belongs to an active grant in this session
            const grants = await repo.listActiveIdentityGrants(voiceSessionId);
            if (grants.some((g) => g.contactRef === targetContactRef)) {
              return candidate.trim();
            }
          }
        }
      }
    }
    return null;
  }

  private async handleBeginIdentityVerification(
    args: Extract<
      VoiceAgentToolCall,
      { name: "begin_identity_verification" }
    >["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const repo = this.booking?.repository;
    if (!repo) {
      return this.unavailable(
        "begin_identity_verification",
        "Verification storage unavailable.",
        corr,
      );
    }
    const otpBoundary = this.domain?.otp as unknown as
      | {
          request?: (
            command: { provider: "phone"; purpose: "login"; target: string },
            identity: null,
            ip: string,
          ) => Promise<{ success?: boolean; challenge?: string } | undefined>;
        }
      | undefined;
    if (!otpBoundary || typeof otpBoundary.request !== "function") {
      return this.unavailable(
        "begin_identity_verification",
        "OTP delivery service is unavailable.",
        corr,
      );
    }

    let destination = "";
    if (args.target.kind === "claimed_contact") {
      destination = args.target.phone;
    } else {
      const targetContactRef = args.target.contact_ref;
      const resolvedPhone = await this.resolveUnmaskedContactDestination(
        repo,
        context.claims.voiceSessionId,
        targetContactRef,
      );
      if (!resolvedPhone) {
        return this.rejected(
          "begin_identity_verification",
          "RESOURCE_NOT_ACCESSIBLE",
          "Contact reference is not available or unmasked destination is missing in this session.",
          corr,
        );
      }
      destination = resolvedPhone;
    }

    const challengeRef = `chal_${randomUUID().slice(0, 12)}`;
    const expiresAt = new Date(Date.now() + 300_000).toISOString();
    const maskedDestination = maskPhone(destination);
    let otpChallenge = challengeRef;
    try {
      const otpRes = await otpBoundary.request(
        { provider: "phone", purpose: "login", target: destination },
        null,
        "127.0.0.1",
      );
      if (otpRes && otpRes.success === false) {
        return this.unavailable(
          "begin_identity_verification",
          "OTP delivery failed.",
          corr,
        );
      }
      if (
        otpRes &&
        typeof otpRes.challenge === "string" &&
        otpRes.challenge.trim()
      ) {
        otpChallenge = otpRes.challenge.trim();
      }
    } catch (error) {
      if (error instanceof ApiRequestError && error.getStatus() === 429) {
        return this.rejected(
          "begin_identity_verification",
          "CAPABILITY_UNAVAILABLE",
          error.message,
          corr,
        );
      }
      return this.unavailable(
        "begin_identity_verification",
        error instanceof Error ? error.message : "OTP delivery unavailable.",
        corr,
      );
    }

    await this.persistVerificationChallenge(
      repo,
      {
        challengeRef,
        voiceSessionId: context.claims.voiceSessionId,
        purpose: args.purpose,
        method: args.method,
        destination,
        maskedDestination,
        otpChallenge,
        expiresAt,
        resourceRefs: context.authorizedOrderIds,
      },
      corr,
    );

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
    const repo = this.booking?.repository;
    if (!repo) {
      return this.unavailable(
        "complete_identity_verification",
        "Verification storage unavailable.",
        corr,
      );
    }
    const otpBoundary = this.domain?.otp as unknown as
      | {
          verify?: (
            command: {
              provider: "phone";
              target: string;
              code: string;
              challenge: string;
            },
            identity: null,
          ) => Promise<{ verified?: boolean; success?: boolean } | undefined>;
        }
      | undefined;
    if (!otpBoundary || typeof otpBoundary.verify !== "function") {
      return this.unavailable(
        "complete_identity_verification",
        "OTP verification service is unavailable.",
        corr,
      );
    }

    const challenge = await this.loadVerificationChallenge(
      repo,
      context.claims.voiceSessionId,
      args.challenge_ref,
    );
    if (
      !challenge ||
      challenge.voiceSessionId !== context.claims.voiceSessionId ||
      Date.parse(challenge.expiresAt) <= Date.now()
    ) {
      return this.rejected(
        "complete_identity_verification",
        "IDENTITY_REQUIRED",
        "Verification code is invalid or expired.",
        corr,
      );
    }

    try {
      const verified = await otpBoundary.verify(
        {
          provider: "phone",
          target: challenge.destination,
          code: args.code.trim(),
          challenge: challenge.otpChallenge,
        },
        null,
      );
      if (
        verified &&
        (verified.verified === false || verified.success === false)
      ) {
        return this.rejected(
          "complete_identity_verification",
          "IDENTITY_REQUIRED",
          "Verification code is invalid or expired.",
          corr,
        );
      }
    } catch {
      return this.rejected(
        "complete_identity_verification",
        "IDENTITY_REQUIRED",
        "Verification code is invalid or expired.",
        corr,
      );
    }

    await this.markVerificationChallengeConsumed(
      repo,
      context.claims.voiceSessionId,
      args.challenge_ref,
      corr,
    );

    const isCallbackOnly = challenge.purpose === "callback_contact";
    const grantRef = `grant_${randomUUID().slice(0, 12)}`;
    const contactRef = `cref_${randomUUID().slice(0, 12)}`;
    const expiresAt = new Date(Date.now() + 1_800_000).toISOString();
    const grant = await repo.createIdentityGrant({
      grantRef,
      voiceSessionId: context.claims.voiceSessionId,
      purpose: challenge.purpose,
      subjectRef: isCallbackOnly
        ? null
        : `pax_${hashPayload(challenge.destination).slice(0, 12)}`,
      actorRole: isCallbackOnly ? "callback_recipient" : "passenger",
      contactRef,
      maskedDestination: challenge.maskedDestination,
      verifiedMethod: challenge.method,
      accountVerified: !isCallbackOnly,
      allowedResourceRefs: isCallbackOnly ? [] : challenge.resourceRefs,
      expiresAt,
    });
    getRepoVerifiedContactMap(repo).set(
      `${context.claims.voiceSessionId}:${contactRef}`,
      challenge.destination,
    );

    return this.ok(
      "complete_identity_verification",
      {
        grant_ref: grant.grantRef,
        purpose: grant.purpose,
        contact_ref: grant.contactRef,
        masked_destination: grant.maskedDestination,
        account_verified: grant.accountVerified,
        expires_at: grant.expiresAt,
      },
      corr,
    );
  }

  private async handleListBookings(
    _args: Extract<VoiceAgentToolCall, { name: "list_bookings" }>["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    if (context.authorizedOrderIds.length === 0) {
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
        requested_at:
          order?.bookingQualification?.requestedAt ?? order?.createdAt ?? null,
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
        dispatch_announcement: proj?.announcement ?? null,
        pickup_address: order?.pickup?.address ?? null,
        dropoff_address: order?.dropoff?.address ?? null,
        requested_at:
          order?.bookingQualification?.requestedAt ?? order?.createdAt ?? null,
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
    const pickupAddr =
      (pickupLoc.address as { normalizedAddress?: string; address?: string })
        ?.normalizedAddress ??
      (pickupLoc.address as { address?: string })?.address ??
      "已驗證上車點";
    const dropoffAddr =
      (dropoffLoc.address as { normalizedAddress?: string; address?: string })
        ?.normalizedAddress ??
      (dropoffLoc.address as { address?: string })?.address ??
      "已驗證下車點";
    const authoritativeReadback = `請確認本次${timingLabel}：上車地點 ${pickupAddr}，下車地點 ${dropoffAddr}，乘客 ${args.passenger_count} 位${args.required_capabilities?.length ? `，需求 ${args.required_capabilities.join("、")}` : ""}。如果資料正確請告訴我確認。`;

    const payload = {
      taskRef,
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
      policyVersion: `scope-v${context.claims.routeProfileVersion}`,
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
    if (order.status === "cancelled" || order.status === "completed") {
      return this.rejected(
        "prepare_booking_change",
        "ORDER_VERSION_CHANGED",
        `Order in '${order.status}' status cannot be changed.`,
        corr,
      );
    }

    const taskRef =
      args.task_ref ??
      this.deterministicRef(
        "task_chg",
        context.claims.voiceSessionId,
        "prepare_booking_change",
        corr,
      );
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
      payloadHash: hashPayload(payload),
      resourceVersions: {
        [args.booking_ref]: String(order.aggregateVersion ?? 1),
      },
      policyVersion: `order-v${order.aggregateVersion ?? 1}`,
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
    const grants = await repo.listActiveIdentityGrants(
      context.claims.voiceSessionId,
    );
    const contactGrant = grants.find((g) => g.contactRef === args.contact_ref);
    if (!contactGrant) {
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
    const authoritativeReadback = `請確認安排回撥至 ${contactGrant.maskedDestination ?? "已驗證聯絡方式"}，時段 ${args.callback_window}${replaceNote ? `，${replaceNote}` : ""}。確認後才會建立回撥工作。`;
    const payload = {
      contactRef: args.contact_ref,
      maskedDestination: contactGrant.maskedDestination,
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
      payloadHash: hashPayload(payload),
      resourceVersions: {},
      policyVersion: "callback-v1",
      identityGrantRef: contactGrant.grantRef,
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
    });
    if (!res.ok) {
      return this.rejected(
        "present_confirmation",
        res.errorCode,
        res.message,
        corr,
      );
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

    let onConfirmedInvoked = false;
    let onConfirmedResult: ConfirmedEffectResult | undefined;

    const res = await this.booking.confirmation.respondToProposalConfirmation({
      voiceSessionId: context.claims.voiceSessionId,
      proposalRef: args.proposal_ref,
      decision: args.decision,
      trustedContext: context.trustedContext,
      releaseSessionLockBeforeEffect: true,
      onConfirmed: async (_tx, proposal, confirmationId) => {
        onConfirmedInvoked = true;
        onConfirmedResult = await this.executeConfirmedProposalEffect(
          proposal,
          confirmationId,
          context,
          brandId,
          callId,
        );
        return onConfirmedResult;
      },
    });
    if (!res.ok) {
      return this.rejected(
        "respond_to_confirmation",
        res.errorCode,
        res.message,
        corr,
      );
    }
    if (res.status !== "accepted") {
      return this.ok(
        "respond_to_confirmation",
        {
          decision_status: res.status,
          proposal_ref: res.proposal.proposalRef,
          confirmation_id: res.confirmationId,
        },
        corr,
      );
    }

    if (res.idempotentReplay) {
      if (!res.recoveredReceipt) {
        return this.rejected(
          "respond_to_confirmation",
          "OPERATION_PENDING",
          "Proposal was already consumed; reconcile operation status via get_operation_status.",
          corr,
        );
      }
      const replayData = formatRecoveredReceiptData(
        res.proposal,
        res.recoveredReceipt,
      );
      if (
        res.recoveredReceipt.state === "failed" ||
        res.recoveredReceipt.state === "rejected"
      ) {
        return this.rejected(
          "respond_to_confirmation",
          toVoiceToolErrorCode(res.recoveredReceipt.rejectionCode) ??
            "CAPABILITY_UNAVAILABLE",
          "Confirmed operation previously failed.",
          corr,
          replayData,
        );
      }
      return this.ok("respond_to_confirmation", replayData, corr);
    }

    const p = res.proposal;
    const executed: ConfirmedEffectResult | null =
      onConfirmedInvoked && onConfirmedResult
        ? onConfirmedResult
        : isConfirmedEffectResult(res.executionResult)
          ? res.executionResult
          : null;
    if (!executed) {
      return this.rejected(
        "respond_to_confirmation",
        "OPERATION_PENDING",
        "Confirmation accepted without effect execution result; reconcile via get_operation_status.",
        corr,
      );
    }
    if (!executed.ok) {
      await repo
        .bindIntentResource({
          intentId: p.intentId,
          status: "failed",
        })
        .catch(() => undefined);
      await repo
        .appendApplicationEvent({
          eventRef: `evt_${randomUUID().slice(0, 12)}`,
          voiceSessionId: context.claims.voiceSessionId,
          taskRef: p.taskRef,
          operationRef: p.operationRef,
          resourceVersion: "1",
          causationRef: corr,
          eventType: `${p.effect}_failed`,
          publicProjection: {
            effect: p.effect,
            operation_ref: p.operationRef,
            error_code: executed.errorCode,
            receipt_status: "failed",
            ...(executed.data ?? {}),
          },
          occurredAt: new Date().toISOString(),
        })
        .catch(() => undefined);
      return this.rejected(
        "respond_to_confirmation",
        executed.errorCode,
        executed.message,
        corr,
        executed.data,
      );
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
  ): Promise<ConfirmedEffectResult> {
    const repo = this.booking!.repository;
    const sid = context.claims.voiceSessionId;
    const assertedCallerPhone =
      (await this.booking?.sessionRepository
        ?.findAssertedCallerPhone(sid)
        .catch(() => null)) ?? null;

    if (proposal.effect === "create_booking") {
      if (!this.domain?.ownedMobility) {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message: "OwnedMobilityService unavailable.",
        };
      }
      if (!assertedCallerPhone) {
        return {
          ok: false,
          errorCode: "IDENTITY_REQUIRED",
          message:
            "Verified or asserted caller phone number is required to create a booking.",
        };
      }
      const orderId = `ord_v_${randomUUID().slice(0, 12)}`;
      const payload = proposal.payload;
      const pickupLoc =
        payload.pickupLocation as BookingQualification["pickup"];
      const dropoffLoc =
        payload.dropoffLocation as BookingQualification["dropoff"];
      const timing = payload.timing as
        | { mode: "on_demand" }
        | { mode: "scheduled"; pickup_at: string; time_zone: string };
      const dialPhone = assertedCallerPhone;
      const isScheduled = timing.mode === "scheduled";
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const requestedMs = isScheduled ? Date.parse(timing.pickup_at) : nowMs;
      if (isScheduled) {
        if (
          !Number.isFinite(requestedMs) ||
          requestedMs <= nowMs + 5 * 60_000 ||
          requestedMs > nowMs + 30 * 24 * 60 * 60_000
        ) {
          return {
            ok: false,
            errorCode: "PICKUP_NOT_SERVICEABLE",
            message:
              "Scheduled pickup time must be between 5 minutes and 30 days in the future.",
          };
        }
      }
      const requestedAtIso = new Date(requestedMs).toISOString();
      const serviceProductCode = isScheduled
        ? "taxi_reservation"
        : "taxi_realtime";
      const baseRequirements: Omit<
        BookingRequirements,
        "policyVersion" | "validationReference"
      > = {
        passengerCount: Number(payload.passengerCount ?? 1),
        luggageCount: Number(payload.luggageCount ?? 0),
        luggageSize:
          (payload.luggageSize as "standard" | "oversized") ?? "standard",
        requiredCapabilities:
          (payload.requiredCapabilities as Array<
            "wheelchair" | "child_seat"
          >) ?? [],
        bookerContact: { name: "Voice Caller", phone: dialPhone },
        passengerContact: { name: "Voice Caller", phone: dialPhone },
        driverContactRole: "passenger",
      };

      const pickupCandidateId = (pickupLoc as { candidateId?: unknown })
        .candidateId;
      const dropoffCandidateId = (dropoffLoc as { candidateId?: unknown })
        .candidateId;
      let requirements: BookingRequirements;
      let qualification: BookingQualification;

      if (
        typeof this.booking?.drafts?.qualify === "function" &&
        typeof pickupCandidateId === "string" &&
        pickupCandidateId.trim() &&
        typeof dropoffCandidateId === "string" &&
        dropoffCandidateId.trim()
      ) {
        try {
          const qualified = await this.booking.drafts.qualify(sid, {
            pickup: {
              rawText: String(
                pickupLoc.address?.normalizedAddress ??
                  pickupLoc.address?.address ??
                  "",
              ),
              candidateId: pickupCandidateId,
            },
            dropoff: {
              rawText: String(
                dropoffLoc.address?.normalizedAddress ??
                  dropoffLoc.address?.address ??
                  "",
              ),
              candidateId: dropoffCandidateId,
            },
            timingMode: timing.mode,
            requestedAt: requestedAtIso,
            timeZone: "Asia/Taipei",
            requirements: baseRequirements,
          });
          requirements = qualified.bookingRequirements;
          qualification = qualified.bookingQualification;
        } catch (error) {
          return {
            ok: false,
            errorCode:
              error instanceof ApiRequestError &&
              error.code === "VOICE_PRODUCT_HANDOFF_REQUIRED"
                ? "CAPABILITY_UNAVAILABLE"
                : "PICKUP_NOT_SERVICEABLE",
            message:
              error instanceof Error
                ? error.message
                : "Canonical booking qualification failed.",
          };
        }
      } else {
        const draftAreas = (
          this.booking?.drafts as unknown as
            | {
                areas?: {
                  evaluate?: (cmd: {
                    serviceProductType: BookingQualification["serviceProductCode"];
                    pickup: BookingQualification["pickup"]["address"];
                    dropoff: BookingQualification["dropoff"]["address"];
                    requestedAt: string;
                  }) => BookingQualification["serviceArea"];
                };
              }
            | undefined
        )?.areas;
        if (typeof draftAreas?.evaluate !== "function") {
          return {
            ok: false,
            errorCode: "CAPABILITY_UNAVAILABLE",
            message:
              "Service area and booking qualification evaluator is unavailable.",
          };
        }
        const evaluatedServiceArea = draftAreas.evaluate({
          serviceProductType: serviceProductCode,
          pickup: pickupLoc.address,
          dropoff: dropoffLoc.address,
          requestedAt: requestedAtIso,
        });
        if (evaluatedServiceArea.decision !== "serviceable") {
          return {
            ok: false,
            errorCode: "PICKUP_NOT_SERVICEABLE",
            message:
              evaluatedServiceArea.reasonMessages?.[0] ??
              "Pickup or dropoff is outside the serviceable area.",
          };
        }
        requirements = {
          ...baseRequirements,
          policyVersion: proposal.policyVersion,
          validationReference: proposal.proposalRef,
        };
        qualification = {
          resourceScopeId: context.claims.resourceScopeId,
          scopeVersion: 1,
          runtimeProfileCode: "ordinary_taxi",
          serviceProductCode,
          requestedAt: requestedAtIso,
          timeZone: "Asia/Taipei",
          timingMode: timing.mode,
          pickup: pickupLoc,
          dropoff: dropoffLoc,
          serviceArea: evaluatedServiceArea,
          validatedAt: nowIso,
          validUntil: proposal.expiresAt,
        };
      }

      const created = await this.domain.ownedMobility.createVoiceOrder(
        {
          orderId,
          orderNo: `VOICE-${orderId}`,
          orderDomain: "owned",
          orderSource: "phone",
          serviceBucket: "standard_taxi",
          dispatchSemantics: isScheduled ? "reservation" : "realtime",
          businessDispatchSubtype: null,
          runtimeProfileCode: "ordinary_taxi",
          serviceProductCode: qualification.serviceProductCode,
          timingMode: timing.mode,
          reservationWindowStart: isScheduled ? requestedAtIso : null,
          reservationWindowEnd: null,
          operatingAuthorizationId: null,
          brandId,
          callId,
          voiceIntentId: proposal.intentId,
          customerConfirmationId: confirmationId,
          bookingActor: {
            type: "voice_agent",
            voiceSessionId: sid,
            principalId: context.claims.servicePrincipalId,
          },
          pickup: pickupLoc.address,
          dropoff: dropoffLoc.address,
          passenger: requirements.passengerContact,
          luggageCount: requirements.luggageCount,
          bookingQualification: qualification,
          bookingRequirements: requirements,
          status: "created",
          createdAt: nowIso,
          updatedAt: nowIso,
        } as unknown as OwnedOrderRecord,
        "voice-domain-tool-ports:create_booking",
      );
      await repo.bindIntentResource({
        intentId: proposal.intentId,
        boundOrderId: created.orderId,
        targetResourceRef: created.orderId,
        status: "committed",
      });
      await repo.upsertCallResourceLink({
        voiceSessionId: sid,
        callId,
        intentId: proposal.intentId,
        resourceType: "order",
        resourceRef: created.orderId,
      });
      return {
        ok: true,
        resourceVersion: String(created.aggregateVersion ?? 1),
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
      const bookingRef = String(proposal.payload.bookingRef);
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
            )
          : null;
      if (typeof changes.pickup_location_ref === "string" && !updatedPickup) {
        return {
          ok: false,
          errorCode: "LOCATION_AMBIGUOUS",
          message:
            "Updated pickup_location_ref is invalid or expired; re-resolve location first.",
        };
      }
      const updatedDropoff =
        typeof changes.dropoff_location_ref === "string"
          ? await this.findLocationByLocationRef(
              sid,
              changes.dropoff_location_ref,
            )
          : null;
      if (typeof changes.dropoff_location_ref === "string" && !updatedDropoff) {
        return {
          ok: false,
          errorCode: "LOCATION_AMBIGUOUS",
          message:
            "Updated dropoff_location_ref is invalid or expired; re-resolve location first.",
        };
      }

      const changedTiming =
        changes.timing && typeof changes.timing === "object"
          ? (changes.timing as { mode?: string; pickup_at?: string })
          : null;
      let scheduledIso: string | null = null;
      if (changedTiming?.mode === "scheduled") {
        const parsedMs = changedTiming.pickup_at
          ? Date.parse(String(changedTiming.pickup_at))
          : NaN;
        const nowMs = Date.now();
        if (
          !Number.isFinite(parsedMs) ||
          parsedMs <= nowMs + 5 * 60_000 ||
          parsedMs > nowMs + 30 * 24 * 60 * 60_000
        ) {
          return {
            ok: false,
            errorCode: "PICKUP_NOT_SERVICEABLE",
            message:
              "Scheduled pickup time must be between 5 minutes and 30 days in the future.",
          };
        }
        scheduledIso = new Date(parsedMs).toISOString();
      }

      const draftAreas = (
        this.booking?.drafts as unknown as
          | {
              areas?: {
                evaluate?: (cmd: {
                  serviceProductType: BookingQualification["serviceProductCode"];
                  pickup: BookingQualification["pickup"]["address"];
                  dropoff: BookingQualification["dropoff"]["address"];
                  requestedAt: string;
                }) => BookingQualification["serviceArea"];
              };
            }
          | undefined
      )?.areas;

      let updated: OwnedOrderRecord;
      try {
        updated = await this.domain.ownedMobility.commitVoiceOrderMutation(
          bookingRef,
          "voice-domain-tool-ports:change_booking",
          (current, currentVersion) => {
            if (currentVersion !== expectedVersion) {
              throw new ApiRequestError(
                409,
                "ORDER_VERSION_CHANGED",
                "Order changed concurrently before confirmation commit.",
              );
            }
            const hasRequirementChanges =
              typeof changes.passenger_count === "number" ||
              typeof changes.luggage_count === "number" ||
              changes.luggage_size === "standard" ||
              changes.luggage_size === "oversized" ||
              Array.isArray(changes.required_capabilities);
            const nextLuggageSize: "standard" | "oversized" | undefined =
              changes.luggage_size === "standard" ||
              changes.luggage_size === "oversized"
                ? changes.luggage_size
                : undefined;
            const nextRequirements: BookingRequirements | undefined =
              hasRequirementChanges && current.bookingRequirements
                ? {
                    ...current.bookingRequirements,
                    ...(typeof changes.passenger_count === "number"
                      ? { passengerCount: changes.passenger_count }
                      : {}),
                    ...(typeof changes.luggage_count === "number"
                      ? { luggageCount: changes.luggage_count }
                      : {}),
                    ...(nextLuggageSize !== undefined
                      ? { luggageSize: nextLuggageSize }
                      : {}),
                    ...(Array.isArray(changes.required_capabilities)
                      ? {
                          requiredCapabilities:
                            changes.required_capabilities as BookingRequirements["requiredCapabilities"],
                        }
                      : {}),
                  }
                : current.bookingRequirements;

            const resolvedPickupAddress = updatedPickup
              ? ((updatedPickup.address as
                  | OwnedOrderRecord["pickup"]
                  | undefined) ??
                (updatedPickup as unknown as OwnedOrderRecord["pickup"]))
              : current.pickup;

            let nextPickup: OwnedOrderRecord["pickup"] | undefined =
              updatedPickup ? resolvedPickupAddress : undefined;
            if (typeof changes.pickup_point_ref === "string") {
              const pickupPointOptions =
                (updatedPickup as { pickupPointOptions?: unknown } | null)
                  ?.pickupPointOptions ??
                (
                  current.bookingQualification?.pickup as
                    | { pickupPointOptions?: unknown }
                    | undefined
                )?.pickupPointOptions;
              if (Array.isArray(pickupPointOptions)) {
                const matchedOption = pickupPointOptions.find((opt) => {
                  if (!opt || typeof opt !== "object") return false;
                  const o = opt as Record<string, unknown>;
                  return (
                    o.pickup_point_ref === changes.pickup_point_ref ||
                    o.pickupPointRef === changes.pickup_point_ref ||
                    o.id === changes.pickup_point_ref ||
                    o.ref === changes.pickup_point_ref
                  );
                }) as Record<string, unknown> | undefined;
                if (!matchedOption) {
                  throw new ApiRequestError(
                    409,
                    "LOCATION_AMBIGUOUS",
                    "Requested pickup_point_ref is not in the verified pickup point options.",
                  );
                }
                nextPickup = {
                  ...resolvedPickupAddress,
                  addressId: changes.pickup_point_ref,
                  ...(typeof matchedOption.lat === "number"
                    ? { lat: matchedOption.lat }
                    : {}),
                  ...(typeof matchedOption.lng === "number"
                    ? { lng: matchedOption.lng }
                    : {}),
                };
              } else {
                nextPickup = {
                  ...resolvedPickupAddress,
                  addressId: changes.pickup_point_ref,
                };
              }
            }

            const resolvedDropoffAddress = updatedDropoff
              ? ((updatedDropoff.address as
                  | OwnedOrderRecord["dropoff"]
                  | undefined) ??
                (updatedDropoff as unknown as OwnedOrderRecord["dropoff"]))
              : undefined;

            const nextTimingMode =
              changedTiming?.mode === "scheduled" ||
              changedTiming?.mode === "on_demand"
                ? changedTiming.mode
                : current.timingMode;
            const nextServiceProductCode: BookingQualification["serviceProductCode"] =
              nextTimingMode === "scheduled"
                ? "taxi_reservation"
                : "taxi_realtime";
            const nextRequestedAt =
              changedTiming?.mode === "scheduled" && scheduledIso
                ? scheduledIso
                : changedTiming?.mode === "on_demand"
                  ? new Date().toISOString()
                  : (current.bookingQualification?.requestedAt ??
                    current.reservationWindowStart ??
                    current.createdAt);

            let nextServiceArea = current.bookingQualification?.serviceArea;
            if (
              (updatedPickup ||
                updatedDropoff ||
                typeof changes.pickup_point_ref === "string" ||
                changedTiming !== null) &&
              typeof draftAreas?.evaluate === "function"
            ) {
              const evalPickup = (
                nextPickup
                  ? {
                      ...(current.bookingQualification?.pickup.address ?? {}),
                      ...nextPickup,
                    }
                  : (current.bookingQualification?.pickup.address ??
                    current.pickup)
              ) as BookingQualification["pickup"]["address"];
              const evalDropoff = (
                resolvedDropoffAddress
                  ? {
                      ...(current.bookingQualification?.dropoff.address ?? {}),
                      ...resolvedDropoffAddress,
                    }
                  : (current.bookingQualification?.dropoff.address ??
                    current.dropoff)
              ) as BookingQualification["dropoff"]["address"];
              const evaluated = draftAreas.evaluate({
                serviceProductType: nextServiceProductCode,
                pickup: evalPickup,
                dropoff: evalDropoff,
                requestedAt: nextRequestedAt,
              });
              if (evaluated.decision !== "serviceable") {
                throw new ApiRequestError(
                  409,
                  "PICKUP_NOT_SERVICEABLE",
                  evaluated.reasonMessages?.[0] ??
                    "Updated booking location or timing is outside the serviceable area.",
                );
              }
              nextServiceArea = evaluated;
            }

            const nextQualification: BookingQualification | undefined =
              current.bookingQualification
                ? {
                    ...current.bookingQualification,
                    serviceProductCode: nextServiceProductCode,
                    timingMode:
                      nextTimingMode === "scheduled"
                        ? "scheduled"
                        : "on_demand",
                    requestedAt: nextRequestedAt,
                    ...(updatedPickup
                      ? {
                          pickup:
                            updatedPickup as unknown as BookingQualification["pickup"],
                        }
                      : nextPickup
                        ? {
                            pickup: {
                              ...current.bookingQualification.pickup,
                              address: {
                                ...current.bookingQualification.pickup.address,
                                ...nextPickup,
                                lat:
                                  typeof nextPickup.lat === "number"
                                    ? nextPickup.lat
                                    : current.bookingQualification.pickup
                                        .address.lat,
                                lng:
                                  typeof nextPickup.lng === "number"
                                    ? nextPickup.lng
                                    : current.bookingQualification.pickup
                                        .address.lng,
                                coordinateSource:
                                  nextPickup.coordinateSource ??
                                  current.bookingQualification.pickup.address
                                    .coordinateSource,
                              } as BookingQualification["pickup"]["address"],
                            },
                          }
                        : {}),
                    ...(updatedDropoff
                      ? {
                          dropoff:
                            updatedDropoff as unknown as BookingQualification["dropoff"],
                        }
                      : {}),
                    ...(nextServiceArea
                      ? { serviceArea: nextServiceArea }
                      : {}),
                    validatedAt: new Date().toISOString(),
                  }
                : undefined;

            const nextOrder: OwnedOrderRecord = {
              ...current,
              ...(nextRequirements
                ? { bookingRequirements: nextRequirements }
                : {}),
              ...(typeof changes.luggage_count === "number"
                ? { luggageCount: changes.luggage_count }
                : {}),
              ...(nextPickup ? { pickup: nextPickup } : {}),
              ...(resolvedDropoffAddress
                ? { dropoff: resolvedDropoffAddress }
                : {}),
              ...(changedTiming?.mode === "scheduled"
                ? {
                    timingMode: "scheduled",
                    dispatchSemantics: "reservation",
                    serviceProductCode: "taxi_reservation",
                    reservationWindowStart: scheduledIso,
                    reservationWindowEnd: null,
                  }
                : changedTiming?.mode === "on_demand"
                  ? {
                      timingMode: "on_demand",
                      dispatchSemantics: "realtime",
                      serviceProductCode: "taxi_realtime",
                      reservationWindowStart: null,
                      reservationWindowEnd: null,
                    }
                  : {}),
              ...(nextQualification
                ? { bookingQualification: nextQualification }
                : {}),
              ...(typeof changes.passenger_instructions === "string"
                ? { notes: changes.passenger_instructions }
                : {}),
            };
            return { order: nextOrder, result: nextOrder };
          },
        );
      } catch (error) {
        const mappedCode =
          error instanceof ApiRequestError
            ? (toVoiceToolErrorCode(error.code) ?? "ORDER_VERSION_CHANGED")
            : "ORDER_VERSION_CHANGED";
        return {
          ok: false,
          errorCode: mappedCode,
          message:
            error instanceof Error
              ? error.message
              : "Failed to commit booking change.",
        };
      }
      await repo.bindIntentResource({
        intentId: proposal.intentId,
        boundOrderId: bookingRef,
        targetResourceRef: bookingRef,
        status: "committed",
      });
      await repo.upsertCallResourceLink({
        voiceSessionId: sid,
        callId,
        intentId: proposal.intentId,
        resourceType: "order",
        resourceRef: bookingRef,
      });
      return {
        ok: true,
        resourceVersion: String(
          updated.aggregateVersion ?? expectedVersion + 1,
        ),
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
      const bookingRef = String(proposal.payload.bookingRef);
      const reason = String(proposal.payload.reason ?? "passenger_requested");
      const mobilityRead = this.domain.ownedMobility as unknown as {
        getOrderForRead?: (
          id: string,
        ) => Promise<OwnedOrderRecord | null> | OwnedOrderRecord | null;
        getOrder?: (
          id: string,
        ) => Promise<OwnedOrderRecord | null> | OwnedOrderRecord | null;
      };
      const readOrderFn =
        typeof mobilityRead.getOrderForRead === "function"
          ? mobilityRead.getOrderForRead.bind(mobilityRead)
          : typeof mobilityRead.getOrder === "function"
            ? mobilityRead.getOrder.bind(mobilityRead)
            : null;
      if (!readOrderFn) {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message:
            "Order reader is unavailable to verify state before cancellation.",
        };
      }
      let currentOrder: OwnedOrderRecord | null;
      try {
        currentOrder = await Promise.resolve(readOrderFn(bookingRef));
      } catch {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message: "Failed to read current order before cancellation.",
        };
      }
      if (!currentOrder) {
        return {
          ok: false,
          errorCode: "RESOURCE_NOT_ACCESSIBLE",
          message: "Order not found for cancellation.",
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
      const cancelled = await this.domain.ownedMobility.cancelOwnedOrder(
        bookingRef,
        { reason },
      );
      await repo.bindIntentResource({
        intentId: proposal.intentId,
        boundOrderId: bookingRef,
        targetResourceRef: bookingRef,
        status: "committed",
      });
      await repo.upsertCallResourceLink({
        voiceSessionId: sid,
        callId,
        intentId: proposal.intentId,
        resourceType: "order",
        resourceRef: bookingRef,
      });
      return {
        ok: true,
        data: {
          effect: "cancel_booking",
          booking_ref: bookingRef,
          operation_ref: proposal.operationRef,
          status: (cancelled as { status?: string })?.status ?? "cancelled",
          fee_minor: proposal.amountMinor ?? null,
          fee_known: Boolean(
            proposal.payload.feeKnown ??
            typeof proposal.amountMinor === "number",
          ),
          receipt_status: "succeeded",
        },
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
                scope: "voice_operation",
                key: `${sid}:${proposal.operationRef}`,
              },
            },
          ),
        );
        const updatedCase = unwrapComplaintCaseResult(updatedCaseRaw);
        await repo.bindIntentResource({
          intentId: proposal.intentId,
          targetResourceRef: updatedCase.caseNo,
          status: "committed",
        });
        await repo.upsertCallResourceLink({
          voiceSessionId: sid,
          callId,
          intentId: proposal.intentId,
          resourceType: "customer_case",
          resourceRef: updatedCase.caseNo,
        });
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
              scope: "voice_operation",
              key: `${sid}:${proposal.operationRef}`,
            },
          },
        ),
      );
      const created = unwrapComplaintCaseResult(createdRaw);
      await repo.bindIntentResource({
        intentId: proposal.intentId,
        targetResourceRef: created.caseNo,
        status: "committed",
      });
      await repo.upsertCallResourceLink({
        voiceSessionId: sid,
        callId,
        intentId: proposal.intentId,
        resourceType: "customer_case",
        resourceRef: created.caseNo,
      });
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
      const rawCurrentMax = runtimeMapping?.voiceAutoRefundMaxMinor;
      const currentPolicyMax =
        typeof rawCurrentMax === "number" &&
        Number.isFinite(rawCurrentMax) &&
        rawCurrentMax > 0
          ? rawCurrentMax
          : 0;
      const rawProposalMax = proposal.payload.policyAutoMaxMinor;
      const proposalPolicyMax =
        typeof rawProposalMax === "number" &&
        Number.isFinite(rawProposalMax) &&
        rawProposalMax > 0
          ? rawProposalMax
          : 0;
      const authoritativePolicyMax =
        currentPolicyMax > 0 && proposalPolicyMax > 0
          ? Math.min(currentPolicyMax, proposalPolicyMax)
          : currentPolicyMax;
      const requestedRefundMinor = Number(
        proposal.payload.refundableAmountMinor ?? proposal.amountMinor ?? 0,
      );
      if (
        authoritativePolicyMax <= 0 ||
        !Number.isFinite(requestedRefundMinor) ||
        requestedRefundMinor <= 0 ||
        requestedRefundMinor > authoritativePolicyMax
      ) {
        return {
          ok: false,
          errorCode: "REFUND_NOT_ELIGIBLE",
          message:
            "Refund is ineligible or exceeds authoritative auto-refund policy maximum at commit time.",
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
      await repo.bindIntentResource({
        intentId: proposal.intentId,
        targetResourceRef: refunded.refundId,
        status: "committed",
      });
      await repo.upsertCallResourceLink({
        voiceSessionId: sid,
        callId,
        intentId: proposal.intentId,
        resourceType: "refund",
        resourceRef: refunded.refundId,
      });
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
              scope: "voice_operation",
              key: `${sid}:${proposal.operationRef}`,
            },
          },
        ),
      );
      const reviewCase = unwrapComplaintCaseResult(reviewCaseRaw);
      await repo.bindIntentResource({
        intentId: proposal.intentId,
        targetResourceRef: reviewCase.caseNo,
        status: "committed",
      });
      await repo.upsertCallResourceLink({
        voiceSessionId: sid,
        callId,
        intentId: proposal.intentId,
        resourceType: "customer_case",
        resourceRef: reviewCase.caseNo,
      });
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

    // schedule_callback
    if (!this.domain?.callbacks) {
      return {
        ok: false,
        errorCode: "CAPABILITY_UNAVAILABLE",
        message: "VoiceCallbackService unavailable.",
      };
    }
    const contactRefKey = proposal.payload.contactRef
      ? `${sid}:${String(proposal.payload.contactRef)}`
      : null;
    const contactsAny = this.booking?.contacts as unknown as
      | {
          updateContactRole?: VoiceContactService["updateContactRole"];
          getEffectiveContactsDurable?: VoiceContactService["getEffectiveContactsDurable"];
        }
      | undefined;
    const verifiedFromStore = contactRefKey
      ? getRepoVerifiedContactMap(repo).get(contactRefKey)
      : undefined;
    let durableCallbackPhone: string | null = null;
    let currentContactRevisionNumber: number | undefined;
    if (typeof contactsAny?.getEffectiveContactsDurable === "function") {
      const effective = await contactsAny
        .getEffectiveContactsDurable(sid)
        .catch(() => null);
      if (effective?.callbackRecipient?.phone) {
        durableCallbackPhone = effective.callbackRecipient.phone;
      }
      if (typeof effective?.callbackRecipientRevisionNumber === "number") {
        currentContactRevisionNumber =
          effective.callbackRecipientRevisionNumber;
      }
    }
    const dialablePhone =
      verifiedFromStore ??
      durableCallbackPhone ??
      assertedCallerPhone ??
      (proposal.payload.contactPhone
        ? String(proposal.payload.contactPhone)
        : null);
    if (!dialablePhone) {
      return {
        ok: false,
        errorCode: "IDENTITY_REQUIRED",
        message: "Dialable verified callback phone number is unavailable.",
      };
    }
    const replaceHandoffRef = proposal.payload.replaceHandoffRef
      ? String(proposal.payload.replaceHandoffRef)
      : null;
    if (replaceHandoffRef && this.domain?.handoffService) {
      const cancelled = await this.domain.handoffService.cancelHandoff({
        voiceSessionId: sid,
        handoffRef: replaceHandoffRef,
        expectedLeaseEpoch: context.claims.leaseEpoch,
      });
      if (!cancelled.ok) {
        return {
          ok: false,
          errorCode: cancelled.errorCode,
          message: cancelled.message,
        };
      }
    }
    if (typeof contactsAny?.updateContactRole === "function") {
      try {
        const contactUpdate = await contactsAny.updateContactRole({
          voiceSessionId: sid,
          role: "callbackRecipient",
          phone: dialablePhone,
          consentRef: confirmationId,
          reason: "voice_confirmed_callback",
          invalidateConfirmation: false,
        });
        currentContactRevisionNumber = contactUpdate.newRevision.revision;
      } catch (error) {
        if (
          !(error instanceof ApiRequestError) ||
          error.code !== "VOICE_CONTACT_NOT_FOUND"
        ) {
          return {
            ok: false,
            errorCode: "CAPABILITY_UNAVAILABLE",
            message:
              error instanceof Error
                ? error.message
                : "Failed to persist callback contact revision and consent.",
            ...(replaceHandoffRef
              ? { data: { replaced_handoff_ref: replaceHandoffRef } }
              : {}),
          };
        }
      }
    }
    const parsedSchedule = parseCallbackWindowSchedule(
      proposal.payload.callbackWindow,
    );
    const callbacksAny = this.domain.callbacks as unknown as {
      isDbBacked?: () => boolean;
      databaseService?: { isEnabled?: () => boolean };
      createCallbackDurable?: VoiceCallbackService["createCallbackDurable"];
      createCallback?: VoiceCallbackService["createCallback"];
    };
    const canUseDurable =
      typeof callbacksAny.createCallbackDurable === "function" &&
      (callbacksAny.isDbBacked?.() === true ||
        callbacksAny.databaseService?.isEnabled?.() === true ||
        typeof callbacksAny.createCallback !== "function");
    const callbackReason = proposal.payload.callbackWindow
      ? `${String(proposal.payload.pendingGoal ?? "voice_callback")} (${String(proposal.payload.callbackWindow)})`
      : String(proposal.payload.pendingGoal ?? "voice_callback");
    let createdCallback:
      | Awaited<ReturnType<VoiceCallbackService["createCallbackDurable"]>>
      | Awaited<ReturnType<VoiceCallbackService["createCallback"]>>;
    try {
      createdCallback = canUseDurable
        ? await callbacksAny.createCallbackDurable!({
            voiceSessionId: sid,
            resourceScopeId: context.claims.resourceScopeId,
            actionKey: `${sid}:create_callback:${proposal.operationRef}`,
            consentRef: confirmationId,
            consentSnapshotHash: hashPayload(proposal.payload),
            ...(currentContactRevisionNumber !== undefined
              ? { contactRevisionNumber: currentContactRevisionNumber }
              : {}),
            contactPhoneEncrypted: dialablePhone,
            reason: callbackReason,
            scheduledAt: parsedSchedule.scheduledAt,
            dueAt: parsedSchedule.dueAt,
          })
        : await this.domain.callbacks.createCallback({
            voiceSessionId: sid,
            resourceScopeId: context.claims.resourceScopeId,
            brandId,
            callId,
            contactPhone: dialablePhone,
            consentRef: confirmationId,
            reason: callbackReason,
            actionSuffix: proposal.operationRef,
            ...(parsedSchedule.scheduledAt
              ? { scheduledAt: parsedSchedule.scheduledAt }
              : {}),
            ...(parsedSchedule.dueAt ? { dueAt: parsedSchedule.dueAt } : {}),
          });
    } catch (error) {
      return {
        ok: false,
        errorCode: "CAPABILITY_UNAVAILABLE",
        message:
          error instanceof Error
            ? error.message
            : "Failed to persist callback task.",
        ...(replaceHandoffRef
          ? { data: { replaced_handoff_ref: replaceHandoffRef } }
          : {}),
      };
    }
    await repo.bindIntentResource({
      intentId: proposal.intentId,
      targetResourceRef: createdCallback.task.taskId,
      status: "committed",
    });
    await repo.upsertCallResourceLink({
      voiceSessionId: sid,
      callId,
      intentId: proposal.intentId,
      resourceType: "callback",
      resourceRef: createdCallback.task.taskId,
    });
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
    if (typeof repo.findOperationReceiptByExecutionRef === "function") {
      const receiptView = await repo.findOperationReceiptByExecutionRef(
        context.claims.voiceSessionId,
        operationRef,
      );
      if (receiptView) {
        return this.ok(
          "get_operation_status",
          {
            operation_ref: receiptView.operationRef,
            task_ref: receiptView.taskRef,
            effect: receiptView.effect,
            status: receiptView.state,
            resource_ref: receiptView.resourceRef,
          },
          corr,
        );
      }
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
        status: receipt?.status ?? intent.status,
        resource_ref: intent.targetResourceRef ?? intent.boundOrderId ?? null,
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
  ): Promise<Record<string, unknown> | null> {
    const repo = this.booking?.repository;
    if (!repo) return null;
    return repo.findResolvedLocationByRef(voiceSessionId, locationRef);
  }
}
