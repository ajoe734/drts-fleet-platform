import { createHash, randomInt, randomUUID } from "node:crypto";
import {
  type BookingQualification,
  type BookingRequirements,
  type OwnedOrderRecord,
  type TrustedExecutionContext,
  type VoiceAgentToolCall,
  type VoiceCapabilityTokenClaims,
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
  code: string;
  expiresAt: string;
  resourceRefs: string[];
}

function maskPhone(phone: string): string {
  const trimmed = phone.trim();
  if (trimmed.length <= 4) return "****";
  return `${trimmed.slice(0, 4)}***${trimmed.slice(-3)}`;
}

function hashPayload(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function isOrderCancelableWindow(order: OwnedOrderRecord): {
  cancelable: boolean;
  feeMinor: number;
  policyNote: string;
} {
  if (order.status === "cancelled" || order.status === "completed") {
    return {
      cancelable: false,
      feeMinor: 0,
      policyNote: `訂單狀態為 ${order.status}，無法再次取消。`,
    };
  }
  if (order.dispatchSemantics === "reservation" && order.cancelableUntil) {
    const deadlineMs = Date.parse(order.cancelableUntil);
    if (Number.isFinite(deadlineMs) && Date.now() > deadlineMs) {
      return {
        cancelable: false,
        feeMinor: 0,
        policyNote: `已超過可免費取消截止時間（${order.cancelableUntil}），須由客服協調。`,
      };
    }
  }
  const policyFee =
    typeof (order as unknown as Record<string, unknown>)
      .cancellationFeeMinor === "number"
      ? ((order as unknown as Record<string, unknown>)
          .cancellationFeeMinor as number)
      : 0;
  return {
    cancelable: true,
    feeMinor: Math.max(0, Math.trunc(policyFee)),
    policyNote:
      policyFee > 0
        ? `依該產品取消條款，取消費用為 ${policyFee} 元。`
        : "依目前訂單階段與產品政策，本次取消免收手續費。",
  };
}

/**
 * Single authoritative domain tool execution port covering all 19 canonical
 * tools (Doc 3 §2). Zero mock cancellation or hardcoded fees.
 */
export class VoiceDomainToolPorts implements VoiceToolDomainPorts {
  private readonly challenges = new Map<string, PendingVerificationChallenge>();
  private readonly verifiedContactDestinations = new Map<string, string>();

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

    let destination = "";
    if (args.target.kind === "claimed_contact") {
      destination = args.target.phone;
    } else {
      const targetContactRef = args.target.contact_ref;
      // contact_ref must belong to this session's recorded contacts/grants
      const grants = await repo.listActiveIdentityGrants(
        context.claims.voiceSessionId,
      );
      const matched = grants.find((g) => g.contactRef === targetContactRef);
      if (!matched?.maskedDestination) {
        return this.rejected(
          "begin_identity_verification",
          "RESOURCE_NOT_ACCESSIBLE",
          "Contact reference is not available in this session.",
          corr,
        );
      }
      destination = matched.maskedDestination;
    }

    const challengeRef = `chal_${randomUUID().slice(0, 12)}`;
    const code = String(randomInt(100_000, 999_999));
    const expiresAt = new Date(Date.now() + 300_000).toISOString();
    const maskedDestination = maskPhone(destination);
    this.challenges.set(challengeRef, {
      challengeRef,
      voiceSessionId: context.claims.voiceSessionId,
      purpose: args.purpose,
      method: args.method,
      destination,
      maskedDestination,
      code,
      expiresAt,
      resourceRefs: context.authorizedOrderIds,
    });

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
    const challenge = this.challenges.get(args.challenge_ref);
    if (
      !challenge ||
      challenge.voiceSessionId !== context.claims.voiceSessionId ||
      Date.parse(challenge.expiresAt) <= Date.now() ||
      challenge.code !== args.code.trim()
    ) {
      return this.rejected(
        "complete_identity_verification",
        "IDENTITY_REQUIRED",
        "Verification code is invalid or expired.",
        corr,
      );
    }
    this.challenges.delete(args.challenge_ref);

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
    this.verifiedContactDestinations.set(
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

    const taskRef = args.task_ref ?? `task_${randomUUID().slice(0, 12)}`;
    const operationRef = `op_book_${randomUUID().slice(0, 12)}`;
    const proposalRef = `prop_${randomUUID().slice(0, 12)}`;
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

    const taskRef = args.task_ref ?? `task_chg_${randomUUID().slice(0, 10)}`;
    const operationRef = `op_chg_${randomUUID().slice(0, 12)}`;
    const proposalRef = `prop_${randomUUID().slice(0, 12)}`;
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
    if (args.changes.required_capabilities !== undefined) {
      diffDescriptions.push(
        `特殊需求改為 ${args.changes.required_capabilities.join("、") || "無"}`,
      );
    }
    if (args.changes.pickup_location_ref) {
      diffDescriptions.push("更新上車地點");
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

    const taskRef = args.task_ref ?? `task_cancel_${randomUUID().slice(0, 10)}`;
    const operationRef = `op_cancel_${randomUUID().slice(0, 12)}`;
    const proposalRef = `prop_${randomUUID().slice(0, 12)}`;
    const authoritativeReadback = `請確認是否取消訂單 ${args.booking_ref}：${evaluation.policyNote}`;
    const payload = {
      bookingRef: args.booking_ref,
      reason: args.reason ?? "passenger_requested",
      feeMinor: evaluation.feeMinor,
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
      amountBasis: "fixed",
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
    const effect: VoiceProposalEffect =
      args.mode === "append" ? "append_customer_case" : "create_customer_case";
    const taskRef = args.task_ref ?? `task_case_${randomUUID().slice(0, 10)}`;
    const operationRef = `op_case_${randomUUID().slice(0, 12)}`;
    const proposalRef = `prop_${randomUUID().slice(0, 12)}`;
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

    const effect: VoiceProposalEffect =
      eligibility.eligibility === "eligible_auto"
        ? "execute_policy_refund"
        : "submit_refund_review";
    const taskRef = args.task_ref ?? `task_refund_${randomUUID().slice(0, 10)}`;
    const operationRef = `op_refund_${randomUUID().slice(0, 12)}`;
    const proposalRef = `prop_${randomUUID().slice(0, 12)}`;
    const authoritativeReadback =
      effect === "execute_policy_refund"
        ? `此筆訂單符合自動退款條件，金額 ${eligibility.refundableAmountMinor} 元將退回原付款方式，請問確認執行嗎？`
        : `此筆退款申請需要提交人工審核（${eligibility.reason}），確認後我會為您送出審核申請。`;

    const grants = await repo.listActiveIdentityGrants(
      context.claims.voiceSessionId,
      "refund_access",
    );
    const activeGrantRef =
      grants[0]?.grantRef ?? `call-bound:${context.claims.voiceSessionId}`;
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
    const taskRef = args.task_ref ?? `task_cb_${randomUUID().slice(0, 10)}`;
    const operationRef = `op_cb_${randomUUID().slice(0, 12)}`;
    const proposalRef = `prop_${randomUUID().slice(0, 12)}`;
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
    const res = await this.booking.confirmation.respondToProposalConfirmation({
      voiceSessionId: context.claims.voiceSessionId,
      proposalRef: args.proposal_ref,
      decision: args.decision,
      trustedContext: context.trustedContext,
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

    const session = await repo.findSessionById(context.claims.voiceSessionId);
    const brandId =
      context.verifiedCallScope?.resourceScope.brandId ?? "default";
    const callId = session?.callId ?? context.claims.voiceSessionId;
    const p = res.proposal;
    const executed = await this.executeConfirmedProposalEffect(
      p,
      res.confirmationId,
      context,
      brandId,
      callId,
    );
    if (!executed.ok) {
      await repo.updateProposalStatus(p.proposalId, "failed");
      return this.rejected(
        "respond_to_confirmation",
        executed.errorCode,
        executed.message,
        corr,
        executed.data,
      );
    }
    await repo.updateProposalStatus(p.proposalId, "executed");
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
  ): Promise<
    | { ok: true; data: Record<string, unknown>; resourceVersion?: string }
    | {
        ok: false;
        errorCode: VoiceToolErrorCode;
        message: string;
        data?: Record<string, unknown>;
      }
  > {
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
      const orderId = `ord_v_${randomUUID().slice(0, 12)}`;
      const payload = proposal.payload;
      const pickupLoc =
        payload.pickupLocation as BookingQualification["pickup"];
      const dropoffLoc =
        payload.dropoffLocation as BookingQualification["dropoff"];
      const timing = payload.timing as
        | { mode: "on_demand" }
        | { mode: "scheduled"; pickup_at: string; time_zone: string };
      const dialPhone = assertedCallerPhone ?? "+886900000000";
      const requirements: BookingRequirements = {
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
        policyVersion: proposal.policyVersion,
        validationReference: proposal.proposalRef,
      };
      const qualification: BookingQualification = {
        resourceScopeId: context.claims.resourceScopeId,
        scopeVersion: 1,
        runtimeProfileCode: "ordinary_taxi",
        serviceProductCode:
          timing.mode === "scheduled" ? "taxi_reservation" : "taxi_realtime",
        requestedAt:
          timing.mode === "scheduled"
            ? new Date(timing.pickup_at).toISOString()
            : new Date().toISOString(),
        timeZone: "Asia/Taipei",
        timingMode: timing.mode,
        pickup: pickupLoc,
        dropoff: dropoffLoc,
        serviceArea: {
          serviceable: true,
          pickupZoneId: "taipei-metro",
          dropoffZoneId: "taipei-metro",
          reasonCode: "within_service_area",
        } as unknown as BookingQualification["serviceArea"],
        validatedAt: new Date().toISOString(),
        validUntil: proposal.expiresAt,
      };
      const created = await this.domain.ownedMobility.createVoiceOrder(
        {
          orderId,
          brandId,
          callId,
          voiceIntentId: proposal.intentId,
          customerConfirmationId: confirmationId,
          bookingActor: {
            type: "voice_agent",
            voiceSessionId: sid,
            principalId: context.claims.servicePrincipalId,
          },
          bookingQualification: qualification,
          bookingRequirements: requirements,
          status: "created",
          createdAt: new Date().toISOString(),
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
      const updatedDropoff =
        typeof changes.dropoff_location_ref === "string"
          ? await this.findLocationByLocationRef(
              sid,
              changes.dropoff_location_ref,
            )
          : null;
      const updated = await this.domain.ownedMobility.commitVoiceOrderMutation(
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
          const nextRequirements =
            typeof changes.passenger_count === "number" &&
            current.bookingRequirements
              ? {
                  ...current.bookingRequirements,
                  passengerCount: changes.passenger_count,
                }
              : current.bookingRequirements;
          const nextOrder: OwnedOrderRecord = {
            ...current,
            ...(nextRequirements
              ? { bookingRequirements: nextRequirements }
              : {}),
            ...(updatedPickup
              ? {
                  pickup:
                    updatedPickup as unknown as OwnedOrderRecord["pickup"],
                }
              : {}),
            ...(updatedDropoff
              ? {
                  dropoff:
                    updatedDropoff as unknown as OwnedOrderRecord["dropoff"],
                }
              : {}),
            ...(changes.timing &&
            typeof changes.timing === "object" &&
            (changes.timing as { pickup_at?: string }).pickup_at
              ? {
                  requestedAt: new Date(
                    String((changes.timing as { pickup_at: string }).pickup_at),
                  ).toISOString(),
                }
              : {}),
            ...(typeof changes.passenger_instructions === "string"
              ? { notes: changes.passenger_instructions }
              : {}),
          };
          return { order: nextOrder, result: nextOrder };
        },
      );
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
      const cancelled = await this.domain.ownedMobility.cancelOwnedOrder(
        bookingRef,
        { reason },
      );
      return {
        ok: true,
        data: {
          effect: "cancel_booking",
          booking_ref: bookingRef,
          operation_ref: proposal.operationRef,
          status: (cancelled as { status?: string })?.status ?? "cancelled",
          fee_minor: proposal.amountMinor ?? 0,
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
        const updatedCase = await Promise.resolve(
          this.domain.complaints.addComplaintCaseNote(
            String(proposal.payload.caseRef),
            { note: String(proposal.payload.description) },
            proposal.operationRef,
          ),
        );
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
      const created = await Promise.resolve(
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
        ),
      );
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
      const refunded = await this.domain.paymentRefund.executeVoicePolicyRefund(
        {
          voiceSessionId: sid,
          grantRef: String(proposal.payload.grantRef ?? ""),
          orderId: String(proposal.payload.bookingRef),
          reason: String(proposal.payload.reason),
          policyAutoMaxMinor: Number(proposal.payload.policyAutoMaxMinor ?? 0),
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
      const reviewCase = await Promise.resolve(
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
        ),
      );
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
    const dialablePhone =
      (contactRefKey
        ? this.verifiedContactDestinations.get(contactRefKey)
        : undefined) ??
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
    const createdCallback = await this.domain.callbacks.createCallback({
      voiceSessionId: sid,
      resourceScopeId: context.claims.resourceScopeId,
      brandId,
      callId,
      contactPhone: dialablePhone,
      consentRef: confirmationId,
      reason: String(proposal.payload.pendingGoal ?? "voice_callback"),
      actionSuffix: proposal.operationRef,
    });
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

  private async findLocationByLocationRef(
    voiceSessionId: string,
    locationRef: string,
  ): Promise<Record<string, unknown> | null> {
    const repo = this.booking?.repository;
    if (!repo) return null;
    return repo.findResolvedLocationByRef(voiceSessionId, locationRef);
  }
}
