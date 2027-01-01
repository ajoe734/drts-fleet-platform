import {
  Body,
  Controller,
  type ExecutionContext,
  Get,
  Headers,
  Optional,
  Param,
  Post,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import {
  VoiceCapabilityScopeSchema,
  VoiceContactCorrectionSchema,
  voicePbxBookingReadbackEvidenceSchema,
  voicePbxRecordedDisclosureSchema,
  voiceRecordingManifestRefSchema,
  voiceRecordingScopeSchema,
  type VoiceCapabilityScope,
  type VoiceCapabilityTokenClaims,
} from "@drts/contracts";

import {
  ApiRequestError,
  toApiSuccessEnvelope,
} from "../../common/api-envelope";
import {
  OpenRoute,
  VoiceCapabilityRoute,
  RequireRealms,
  RequireScopes,
  CurrentIdentity,
} from "../../common/auth";
import type { BootstrapRequestIdentity } from "../../common/auth";
import {
  GLOBAL_RATE_LIMIT,
  VOICE_INTERNAL_RATE_LIMIT,
  VOICE_OPS_RATE_LIMIT,
} from "../../common/throttling/rate-limit.constants";
import { IdempotencyService } from "../../common/idempotency";
import {
  VoiceCapabilityService,
  assertVoiceCapabilityScope,
} from "../../common/auth/voice-capability.service";
import { VoiceCapabilityGuard } from "../../common/auth/voice-capability.guard";
import {
  VoiceBookingMetricsService,
  type CohortEvaluationFilter,
} from "../../observability/voice-booking-metrics.service";
import {
  VoiceUsageService,
  type ProviderInvoiceLineItem,
  type VoiceUsageServiceType,
} from "./voice-usage.service";
import { VoiceCommandRunnerService } from "./voice-command-runner.service";
import {
  VoiceBookingCommandService,
  voiceCommandPayloadHash,
} from "./voice-booking-command.service";
import {
  VoiceSessionService,
  type InputResolution,
} from "./voice-session.service";
import { VoiceBookingRepository } from "./voice-booking.repository";
import { VoiceBookingAuthorizationService } from "./voice-booking-authorization.service";
import {
  VoicePbxAdmissionService,
  type PbxTrustedCallAdmission,
  type VoicePbxCallAuthorityOperation,
} from "./voice-pbx-admission.service";
import {
  handOffOnKeypress,
  isHumanHandoffKeypress,
} from "./voice-dtmf-handoff";
import {
  PBX_DIAL_FAILURES,
  VoiceHandoffService,
  type PbxCallbackConsentEvidence,
  type PbxCarrierRecoveryProof,
  type PbxInstanceIdentity,
  type PbxDialFailure,
  type PbxDialOriginProof,
  type PbxDialPlanProof,
  type PbxHandoffBridgeProof,
} from "./voice-handoff.service";
import { VoiceToolGatewayService } from "./voice-tool-gateway.service";
import { VoiceHandoffToolPorts } from "./voice-handoff-tool-ports";
import { VoiceBookingDraftService } from "./voice-booking-draft.service";
import { VoiceConfirmationService } from "./voice-confirmation.service";
import { VoiceContactService } from "./voice-contact.service";
import { VoiceCallbackService } from "./voice-callback.service";
import { VoiceSessionRepository } from "./voice-session.repository";
import { VoiceDomainToolPorts } from "./voice-domain-tool-ports";
import { CallcenterFrequentPlacesService } from "../callcenter-assist/frequent-places.service";
import { GeoService } from "../geo/geo.service";
import { VoiceLocationService } from "../geo/voice-location.service";
import { OwnedMobilityRepository } from "../owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../owned-mobility/owned-mobility.service";
import {
  InjectMaskedCallPort,
  type MaskedCallPort,
} from "../multi-taxi/masked-call.port";
import { ServiceProductService } from "../service-product/service-product.service";
import { VehicleEligibilityRepository } from "../vehicle-eligibility/vehicle-eligibility.repository";
import { VehicleEligibilityService } from "../vehicle-eligibility/vehicle-eligibility.service";
import { ComplaintService } from "../complaint/complaint.service";
import { PaymentRefundService } from "../passenger-app/payment/payment-refund.service";
import { PassengerOtpService } from "../passenger-app/otp/passenger-otp.service";
import { VoiceDispatchProjectionService } from "./voice-dispatch-projection.service";
import { PassengerKnowledgeRetrievalService } from "../voice-passenger-knowledge/passenger-knowledge-retrieval.service";
import { VoicePolicyService } from "./voice-policy.service";
import { CheckpointJournalError } from "./voice-checkpoint.repository";
import {
  PBX_RECORDING_CONSENT,
  PBX_RECORDING_EVIDENCE_SOURCE,
  PBX_RECORDING_EVIDENCE_TYPES,
  isPbxRecordingConsentEvent,
  VoiceEvidenceService,
} from "./voice-evidence.service";

const DEFAULT_TOOL_TURN_TIMEOUT_MS = 8_000;
const MAX_TOOL_TURN_TIMEOUT_MS = 30_000;
const PBX_CREATED_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

type ToolExecutionHttpRequestLike = {
  aborted?: boolean;
  complete?: boolean;
  destroyed?: boolean;
  on?: (event: "aborted" | "close", listener: () => void) => unknown;
  off?: (event: "aborted" | "close", listener: () => void) => unknown;
  removeListener?: (
    event: "aborted" | "close",
    listener: () => void,
  ) => unknown;
};

type ToolExecutionHttpResponseLike = {
  writableEnded?: boolean;
  writableFinished?: boolean;
  finished?: boolean;
  destroyed?: boolean;
  closed?: boolean;
  on?: (event: "close", listener: () => void) => unknown;
  off?: (event: "close", listener: () => void) => unknown;
  removeListener?: (event: "close", listener: () => void) => unknown;
};

function isToolExecutionResponseCompleted(
  response: ToolExecutionHttpResponseLike | undefined,
): boolean {
  return Boolean(
    response?.writableEnded || response?.writableFinished || response?.finished,
  );
}

function createToolExecutionLifecycleSignal(
  timeoutMs: number,
  request?: ToolExecutionHttpRequestLike,
  response?: ToolExecutionHttpResponseLike,
): { signal: AbortSignal; cleanup: () => void } {
  const abortController = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cleanedUp = false;

  const abortFromDisconnect = () => {
    if (!abortController.signal.aborted) {
      abortController.abort(new Error("voice_http_disconnected"));
    }
  };
  const onRequestAborted = () => {
    abortFromDisconnect();
  };
  const onRequestClose = () => {
    // Express body parsing emits `req` "close" with `complete === true` on
    // normal POST requests; only a premature/aborted close is a disconnect.
    if (request?.aborted || request?.complete === false) {
      abortFromDisconnect();
    }
  };
  const onResponseClose = () => {
    if (!isToolExecutionResponseCompleted(response)) {
      abortFromDisconnect();
    }
  };

  const detach = <E extends string>(
    target:
      | {
          off?: (event: E, listener: () => void) => unknown;
          removeListener?: (event: E, listener: () => void) => unknown;
        }
      | undefined,
    event: E,
    listener: () => void,
  ) => {
    if (!target) return;
    if (typeof target.off === "function") {
      target.off(event, listener);
    } else if (typeof target.removeListener === "function") {
      target.removeListener(event, listener);
    }
  };

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    detach(request, "aborted", onRequestAborted);
    detach(request, "close", onRequestClose);
    detach(response, "close", onResponseClose);
  };

  const alreadyDisconnected =
    Boolean(request?.aborted) ||
    Boolean(request?.destroyed && request.complete === false) ||
    Boolean(
      (response?.destroyed || response?.closed) &&
      !isToolExecutionResponseCompleted(response),
    );
  if (alreadyDisconnected) {
    abortFromDisconnect();
    return { signal: abortController.signal, cleanup };
  }

  request?.on?.("aborted", onRequestAborted);
  request?.on?.("close", onRequestClose);
  response?.on?.("close", onResponseClose);
  timer = setTimeout(() => {
    if (!abortController.signal.aborted) {
      abortController.abort(new Error("voice_deadline_timeout"));
    }
  }, timeoutMs);

  return { signal: abortController.signal, cleanup };
}

function readPbxHandoffProof(
  value: unknown,
): PbxHandoffBridgeProof | undefined {
  if (!value || typeof value !== "object") return;
  const proof = value as Partial<PbxHandoffBridgeProof>;
  const { agentChannelId, relayChannelId, bridgeId } = proof;
  const isCreatedId = (id: unknown): id is string =>
    typeof id === "string" && PBX_CREATED_ID.test(id);
  if (
    typeof proof.carrierChannelId !== "string" ||
    !proof.carrierChannelId.trim() ||
    typeof proof.endpointName !== "string" ||
    !/^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(proof.endpointName) ||
    !isCreatedId(agentChannelId) ||
    !isCreatedId(relayChannelId) ||
    !isCreatedId(bridgeId) ||
    new Set([
      proof.carrierChannelId,
      proof.agentChannelId,
      proof.relayChannelId,
      proof.bridgeId,
    ]).size !== 4
  )
    return;
  return {
    carrierChannelId: proof.carrierChannelId,
    agentChannelId,
    relayChannelId,
    bridgeId,
    endpointName: proof.endpointName,
  };
}

function readPbxDialPlanProof(value: unknown): PbxDialPlanProof | undefined {
  if (!value || typeof value !== "object") return;
  const { carrierChannelId, agentChannelId, endpointName } =
    value as Partial<PbxDialPlanProof>;
  if (
    typeof carrierChannelId !== "string" ||
    !carrierChannelId.trim() ||
    carrierChannelId === agentChannelId ||
    typeof agentChannelId !== "string" ||
    !PBX_CREATED_ID.test(agentChannelId) ||
    typeof endpointName !== "string" ||
    !/^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(endpointName)
  )
    return;
  return { carrierChannelId, agentChannelId, endpointName };
}

function readPbxDialOriginProof(
  value: unknown,
): PbxDialOriginProof | undefined {
  const plan = readPbxDialPlanProof(value);
  if (!plan) return;
  const { channelName, channelCreatedAt } =
    value as Partial<PbxDialOriginProof>;
  if (
    typeof channelName !== "string" ||
    typeof channelCreatedAt !== "string" ||
    !Number.isFinite(Date.parse(channelCreatedAt))
  )
    return;
  const prefix = `PJSIP/${plan.endpointName}-`;
  if (
    !channelName.startsWith(prefix) ||
    !/^[a-f0-9]{8}$/.test(channelName.slice(prefix.length))
  )
    return;
  return { ...plan, channelName, channelCreatedAt };
}

function readPbxInstance(value: unknown): PbxInstanceIdentity | undefined {
  if (!value || typeof value !== "object") return;
  const { entityId, startedAt, nodeName } =
    value as Partial<PbxInstanceIdentity>;
  if (
    typeof entityId !== "string" ||
    !/^(?:[a-f0-9]{2}:){5}[a-f0-9]{2}$/i.test(entityId) ||
    entityId === "00:00:00:00:00:00" ||
    typeof startedAt !== "string" ||
    !Number.isFinite(Date.parse(startedAt)) ||
    (nodeName !== undefined &&
      (typeof nodeName !== "string" ||
        !/^drts-pbx-[0-9a-f]{10}$/.test(nodeName)))
  )
    return;
  return {
    entityId: entityId.toLowerCase(),
    startedAt: new Date(startedAt).toISOString(),
    ...(nodeName ? { nodeName } : {}),
  };
}

function readPbxCarrierRecoveryProof(
  value: unknown,
): PbxCarrierRecoveryProof | undefined {
  if (!value || typeof value !== "object") return;
  const {
    carrierChannelId,
    carrierLegId,
    instance: rawInstance,
    channelCreatedAt,
  } = value as Partial<PbxCarrierRecoveryProof>;
  const instance = readPbxInstance(rawInstance);
  if (
    !instance ||
    typeof carrierChannelId !== "string" ||
    !carrierChannelId.trim() ||
    typeof carrierLegId !== "string" ||
    !PBX_CREATED_ID.test(carrierLegId) ||
    typeof channelCreatedAt !== "string" ||
    !Number.isFinite(Date.parse(channelCreatedAt)) ||
    Date.parse(instance.startedAt) > Date.parse(channelCreatedAt)
  )
    return;
  return {
    carrierChannelId,
    carrierLegId,
    channelCreatedAt: new Date(channelCreatedAt).toISOString(),
    instance,
  };
}

type PbxCompletionBody = {
  expectedBridgeAttempt: number;
  expectedSessionVersion: number;
  agentId: string;
  proof: PbxHandoffBridgeProof;
};

function requirePbxCompletion(body: PbxCompletionBody): PbxCompletionBody {
  const proof = readPbxHandoffProof(body?.proof);
  if (
    !proof ||
    typeof body.agentId !== "string" ||
    !body.agentId.trim() ||
    !Number.isSafeInteger(body.expectedBridgeAttempt) ||
    body.expectedBridgeAttempt < 1 ||
    !Number.isSafeInteger(body.expectedSessionVersion) ||
    body.expectedSessionVersion < 1
  ) {
    throw new ApiRequestError(
      400,
      "VOICE_HANDOFF_IDENTITY_MISMATCH",
      "A complete, distinct PBX bridge binding is required.",
    );
  }
  return { ...body, proof };
}

type PbxCallbackCommandBody = {
  agentId: string;
  carrierChannelId: string;
  expectedBridgeAttempt: number;
};

function readPbxCallbackEvidence(
  raw: PbxCallbackConsentEvidence | undefined,
): PbxCallbackConsentEvidence | undefined {
  const readEvent = (
    event:
      | PbxCallbackConsentEvidence["playback"]
      | PbxCallbackConsentEvidence["input"]
      | undefined,
  ) => {
    if (
      !event ||
      typeof event.sessionId !== "string" ||
      typeof event.carrierChannelId !== "string" ||
      typeof event.carrierLegId !== "string" ||
      typeof event.asteriskId !== "string" ||
      !event.asteriskId.trim() ||
      event.asteriskId.length > 128 ||
      typeof event.occurredAt !== "string" ||
      !Number.isFinite(Date.parse(event.occurredAt))
    )
      return;
    return {
      sessionId: event.sessionId,
      carrierChannelId: event.carrierChannelId,
      carrierLegId: event.carrierLegId,
      asteriskId: event.asteriskId,
      occurredAt: new Date(event.occurredAt).toISOString(),
    };
  };
  const playback = readEvent(raw?.playback);
  const input = readEvent(raw?.input);
  if (
    !raw ||
    !playback ||
    !input ||
    typeof raw.offerId !== "string" ||
    !PBX_CREATED_ID.test(raw.offerId) ||
    typeof raw.audioSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(raw.audioSha256) ||
    typeof raw.playback.markerId !== "string" ||
    !PBX_CREATED_ID.test(raw.playback.markerId) ||
    raw.input.digit !== "1" ||
    typeof raw.input.durationMs !== "number" ||
    !Number.isSafeInteger(raw.input.durationMs) ||
    raw.input.durationMs < 1 ||
    raw.input.durationMs > 10_000 ||
    typeof raw.input.sourceEventId !== "string" ||
    !/^asterisk-dtmf:[a-f0-9]{64}$/.test(raw.input.sourceEventId)
  )
    return;
  return {
    offerId: raw.offerId,
    audioSha256: raw.audioSha256,
    playback: { ...playback, markerId: raw.playback.markerId },
    input: {
      ...input,
      digit: "1",
      sourceEventId: raw.input.sourceEventId,
      durationMs: raw.input.durationMs,
    },
  };
}

function firstHeaderValue(header: unknown): string | null {
  if (typeof header === "string") {
    const value = header.trim();
    return value.length > 0 ? value : null;
  }
  if (Array.isArray(header)) {
    for (const item of header) {
      if (typeof item !== "string") continue;
      const value = item.trim();
      if (value.length > 0) return value;
    }
  }
  return null;
}

const voiceCapabilityVerifier = new VoiceCapabilityService();
const verifiedCapabilityCache = new WeakMap<
  object,
  {
    rawAuth: string | null;
    checkedAtMs: number;
    claims: VoiceCapabilityTokenClaims | null;
  }
>();

function verifiedVoiceCapability(
  req: Record<string, unknown> | undefined,
): VoiceCapabilityTokenClaims | null {
  if (!req || typeof req !== "object") {
    return null;
  }
  const headers = req.headers as Record<string, unknown> | undefined;
  const rawAuth =
    firstHeaderValue(headers?.authorization) ??
    firstHeaderValue(headers?.Authorization);
  const nowMs = Date.now();
  const cached = verifiedCapabilityCache.get(req);
  if (cached && cached.rawAuth === rawAuth && cached.checkedAtMs === nowMs) {
    return cached.claims;
  }

  let claims: VoiceCapabilityTokenClaims | null = null;
  if (rawAuth) {
    const token = /^Bearer\s+(.+)$/i.exec(rawAuth)?.[1]?.trim();
    if (token) {
      try {
        claims = voiceCapabilityVerifier.verify(token);
      } catch {
        claims = null;
      }
    }
  }

  verifiedCapabilityCache.set(req, { rawAuth, checkedAtMs: nowMs, claims });
  return claims;
}

const VOICE_CAPABILITY_ROUTE_RATE_LIMIT = {
  default: {
    ttl: VOICE_INTERNAL_RATE_LIMIT.default.ttl,
    limit: (context: ExecutionContext) =>
      verifiedVoiceCapability(
        context.switchToHttp().getRequest<Record<string, unknown>>(),
      )
        ? VOICE_INTERNAL_RATE_LIMIT.default.limit
        : GLOBAL_RATE_LIMIT[0].limit,
    blockDuration: (context: ExecutionContext) =>
      verifiedVoiceCapability(
        context.switchToHttp().getRequest<Record<string, unknown>>(),
      )
        ? VOICE_INTERNAL_RATE_LIMIT.default.blockDuration
        : GLOBAL_RATE_LIMIT[0].blockDuration,
    getTracker: (req: Record<string, unknown>) => {
      const claims = verifiedVoiceCapability(req);
      if (claims) {
        return `voice-capability:${claims.servicePrincipalId}`;
      }
      const headers = req?.headers as Record<string, unknown> | undefined;
      const forwarded = firstHeaderValue(headers?.["x-forwarded-for"]);
      const clientIp = forwarded?.split(",")[0]?.trim() ?? "";
      const fallbackIp =
        typeof req?.ip === "string" && req.ip.trim().length > 0
          ? req.ip.trim()
          : "";
      return `unauth:ip:${clientIp || fallbackIp || "unknown"}`;
    },
  },
};

@Controller("callcenter/voice")
@Throttle(VOICE_INTERNAL_RATE_LIMIT)
export class VoiceBookingController {
  constructor(
    private readonly voiceBookingMetricsService: VoiceBookingMetricsService,
    private readonly voiceUsageService: VoiceUsageService,
    @Optional()
    private readonly voiceCommandRunnerService?: VoiceCommandRunnerService,
    @Optional()
    private readonly voiceCapabilityService?: VoiceCapabilityService,
    @Optional()
    private readonly voiceCapabilityGuard?: VoiceCapabilityGuard,
    @Optional()
    private readonly voiceSessionService?: VoiceSessionService,
    @Optional()
    private readonly voiceBookingRepository?: VoiceBookingRepository,
    @Optional()
    private readonly voiceBookingAuthorizationService?: VoiceBookingAuthorizationService,
    @Optional()
    private readonly voiceHandoffService?: VoiceHandoffService,
    @Optional()
    private readonly idempotencyService?: IdempotencyService,
    @Optional()
    private readonly geoService?: GeoService,
    @Optional()
    private readonly voiceDispatchProjectionService?: VoiceDispatchProjectionService,
    @Optional() private readonly voiceContactService?: VoiceContactService,
    @Optional()
    private readonly voiceSessionRepository?: VoiceSessionRepository,
    @Optional()
    private readonly voiceBookingDraftService?: VoiceBookingDraftService,
    @Optional()
    private readonly voiceConfirmationService?: VoiceConfirmationService,
    // Preserve the positional constructor slot for existing callers.
    @Optional() _frequentPlaces?: CallcenterFrequentPlacesService,
    @Optional()
    private readonly voicePbxAdmissionService?: VoicePbxAdmissionService,
    /** UV-RAG-002: forwarded into `VoiceDomainToolPorts` for the
     * `search_service_knowledge` tool at `requestHandoff` below. Appended
     * at the end so existing positional constructor calls in other test
     * files are unaffected. */
    @Optional()
    private readonly passengerKnowledgeRetrievalService?: PassengerKnowledgeRetrievalService,
    @Optional()
    private readonly voicePolicyService?: VoicePolicyService,
    @Optional()
    private readonly voiceEvidenceService?: VoiceEvidenceService,
    @Optional()
    private readonly voiceBookingCommandService?: VoiceBookingCommandService,
    @Optional()
    private readonly voiceLocationService?: VoiceLocationService,
    @Optional()
    private readonly ownedMobilityService?: OwnedMobilityService,
    @Optional()
    private readonly complaintService?: ComplaintService,
    @Optional()
    private readonly paymentRefundService?: PaymentRefundService,
    @Optional()
    private readonly passengerOtpService?: PassengerOtpService,
    @Optional()
    private readonly voiceCallbackService?: VoiceCallbackService,
    @Optional()
    private readonly vehicleEligibilityService?: VehicleEligibilityService,
    @Optional()
    private readonly vehicleMatrix?: VehicleEligibilityRepository,
    @Optional()
    private readonly ownedMobilityRepository?: OwnedMobilityRepository,
    @Optional() private readonly serviceProducts?: ServiceProductService,
    @Optional()
    @InjectMaskedCallPort()
    private readonly maskedCallPort?: MaskedCallPort,
  ) {}

  /**
   * `voiceCapabilityService`/`voiceCapabilityGuard`/`voiceSessionService`/
   * `voiceBookingRepository`/`voiceBookingAuthorizationService`/
   * `voiceHandoffService` are `@Optional()` only so this controller keeps
   * constructing in call sites (legacy unit tests outside this task's
   * write scope) that predate the SD §4.2/§10.1 routes below and only
   * exercise `repairWorkItem`. The real module (`voice-booking.module.ts`)
   * always provides them; this guard fails closed instead of masking an
   * actually-missing dependency as a silent no-op.
   */
  private requireVoiceApplicationDependency<T>(
    value: T | undefined,
    name: string,
  ): T {
    if (value === undefined) {
      throw new ApiRequestError(
        500,
        "VOICE_APPLICATION_DEPENDENCY_UNAVAILABLE",
        `Voice application dependency '${name}' is unavailable.`,
      );
    }
    return value;
  }

  @Get("metrics/cohort")
  @RequireRealms("ops", "platform")
  @Throttle(VOICE_OPS_RATE_LIMIT)
  async getCohortMetrics(
    @Query("windowStart") windowStart?: string,
    @Query("windowEnd") windowEnd?: string,
    @Query("language") language?: string,
    @Query("routeProfileVersion") routeProfileVersion?: string,
    @Query("provider") provider?: string,
    @Query("brandId") brandId?: string,
    @Query("bookingRole") bookingRole?: "self" | "proxy",
    @Query("lineBindingId") lineBindingId?: string,
    @Query("observationWindowClosed") observationWindowClosed?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const filter: CohortEvaluationFilter = {
      windowStart: windowStart ?? new Date(Date.now() - 86400000).toISOString(),
      windowEnd: windowEnd ?? new Date().toISOString(),
      observationWindowClosed: observationWindowClosed !== "false",
      language,
      routeProfileVersion: routeProfileVersion
        ? Number(routeProfileVersion)
        : undefined,
      provider,
      brandId,
      bookingRole,
      lineBindingId,
    };

    const report =
      await this.voiceBookingMetricsService.deriveCohortFromDurableEvidence(
        filter,
      );

    return toApiSuccessEnvelope(report, requestId);
  }

  @Get("usage/records")
  @RequireRealms("ops", "platform")
  @Throttle(VOICE_OPS_RATE_LIMIT)
  listUsageRecords(
    @Query("voiceSessionId") voiceSessionId?: string,
    @Query("admissionId") admissionId?: string,
    @Query("brandId") brandId?: string,
    @Query("provider") provider?: string,
    @Query("serviceType") serviceType?: VoiceUsageServiceType,
    @Query("usageDate") usageDate?: string,
    @Query("language") language?: string,
    @Query("windowStart") windowStart?: string,
    @Query("windowEnd") windowEnd?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const records = this.voiceUsageService.listUsageRecords({
      voiceSessionId,
      admissionId,
      brandId,
      provider,
      serviceType,
      usageDate,
      language,
      windowStart,
      windowEnd,
    });

    return toApiSuccessEnvelope({ items: records }, requestId);
  }

  @Get("usage/rate-cards")
  @RequireRealms("ops", "platform")
  @Throttle(VOICE_OPS_RATE_LIMIT)
  listRateCards(@Headers("x-request-id") requestId?: string) {
    const cards = this.voiceUsageService.listRateCards();
    return toApiSuccessEnvelope({ items: cards }, requestId);
  }

  @Post("usage/reconcile")
  @RequireRealms("ops", "platform")
  @Throttle(VOICE_OPS_RATE_LIMIT)
  reconcileInvoice(
    @Body()
    body: {
      invoiceRef: string;
      providerAccountId: string;
      invoiceLines: ProviderInvoiceLineItem[];
    },
    @Headers("idempotency-key") _idempotencyKey?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const report = this.voiceUsageService.reconcileInvoice(
      body.invoiceRef,
      body.providerAccountId,
      body.invoiceLines,
    );

    return toApiSuccessEnvelope(report, requestId);
  }

  @Post("work-items/:workId/repair")
  @RequireRealms("ops", "platform")
  @Throttle(VOICE_OPS_RATE_LIMIT)
  async repairWorkItem(
    @Param("workId") workId: string,
    @Body()
    body: {
      requestId?: string;
      actorId: string;
      reason: string;
      expectedLeaseEpoch: number;
      allocatedMaxAttempts?: number;
    },
    @Headers("x-request-id") headerRequestId?: string,
  ) {
    if (!this.voiceCommandRunnerService) {
      throw new ApiRequestError(
        500,
        "RUNNER_SERVICE_UNAVAILABLE",
        "Voice command runner service is unavailable.",
      );
    }

    const effectiveRequestId =
      body.requestId?.trim() || headerRequestId || `req-${Date.now()}`;

    const result = await this.voiceCommandRunnerService.repairFailedWorkItem({
      workId,
      requestId: effectiveRequestId,
      actorId: body.actorId,
      reason: body.reason,
      expectedLeaseEpoch: body.expectedLeaseEpoch,
      allocatedMaxAttempts: body.allocatedMaxAttempts,
    });

    return toApiSuccessEnvelope(result, headerRequestId);
  }

  /**
   * SD §4.2 stage 2: exchanges an already-authenticated workload service
   * principal (stage 1, `BootstrapAuthGuard`/`JwtAuthService` -- a Google
   * workload-identity-verified or dev-bootstrap `actorType=system`
   * identity holding `voice:capability:issue`) for a short-lived,
   * session-bound `voice-tool-gateway` capability token. This is the
   * issuance call site that previously did not exist anywhere in
   * production code (Codex reopen round 5/6, R4) -- `VoiceCapabilityService.issue`
   * itself is unchanged; only this route is new.
   *
   * `issue()` is a stateless JWT mint (no repository write), so a retried
   * call with no key is harmless on its own -- but every other create-type
   * command in this codebase goes through `IdempotencyService`
   * (`tests/security/idempotency-regression-guard.test.ts`,
   * CONF-VERIFY-001), and this worker's own `VoiceApiClient` is a real
   * network caller that can legitimately retry after a timeout without
   * knowing whether the first attempt's response was lost. `required:
   * false` keeps today's caller (which sends no key yet) working
   * unchanged, while a future caller that does supply one gets a real,
   * durable replay of the exact first response instead of a second,
   * independently-expiring token.
   */
  @Post("capabilities")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async issueCapability(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Body()
    body: {
      voiceSessionId: string;
      resourceScopeId: string;
      routeProfileVersion: number;
      leaseEpoch: number;
      scopes: VoiceCapabilityScope[];
      ttlSeconds?: number;
    },
    @Headers("idempotency-key") idempotencyKey?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const scopes = body.scopes.map((scope) =>
      VoiceCapabilityScopeSchema.parse(scope),
    );
    const voiceCapabilityService = this.requireVoiceApplicationDependency(
      this.voiceCapabilityService,
      "voiceCapabilityService",
    );
    const idempotencyService = this.requireVoiceApplicationDependency(
      this.idempotencyService,
      "idempotencyService",
    );
    const command = {
      voiceSessionId: body.voiceSessionId,
      resourceScopeId: body.resourceScopeId,
      routeProfileVersion: body.routeProfileVersion,
      leaseEpoch: body.leaseEpoch,
      scopes,
      ...(body.ttlSeconds !== undefined ? { ttlSeconds: body.ttlSeconds } : {}),
    };
    const result = await idempotencyService.execute({
      scope: "voice:capability:issue",
      idempotencyKey,
      required: false,
      requestPath: "callcenter/voice/capabilities",
      payload: command,
      execute: async () => ({
        data: voiceCapabilityService.issue(identity, command),
      }),
    });
    return toApiSuccessEnvelope(result.data, requestId);
  }

  /**
   * SD §4.1 step 2 / §4.3: the real, previously-missing provider webhook
   * that turns a trusted PJSIP trunk/account + DID admission fact into the
   * call-authority token the ARI controller
   * (apps/voice-media-worker/src/pbx/stasis-call-controller.ts) hands to
   * `MediaWorkerServer`'s `POST /sessions`
   * (apps/voice-media-worker/src/server/media-worker-server.ts).
   * `providerAccountId`/`dnis`/`providerCallId` are never caller-declared
   * SIP headers or body-asserted identity -- the ARI controller derives
   * them from Asterisk's own verified channel identity (the matched
   * PJSIP endpoint name, the Stasis `EXTEN` dialplan argument, and the
   * channel's own id) before this is ever called, and
   * `VoicePbxAdmissionService.admitCall` resolves the rest exclusively
   * through `VoiceLineScopeService.resolveLineScope` (fails closed on an
   * unknown/cross-tenant/ambiguous trunk+DID pair) plus its own durable
   * per-call idempotency ledger. Gated the same way `issueCapability`
   * above is (`RequireRealms("system")` + `voice:capability:issue`):
   * reusing this existing scope rather than defining a dedicated one is
   * deliberate -- a new IAM scope constant would belong in
   * packages/contracts, outside this task's write_scopes -- but
   * `admitCall` itself still re-checks it explicitly rather than relying
   * on the guard alone, the same defense-in-depth convention
   * `VoiceCapabilityService.issue` already follows.
   */
  @Post("pbx/admissions")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async admitPbxCall(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Body()
    body: PbxTrustedCallAdmission,
    @Headers("x-request-id") requestId?: string,
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    const service = this.requireVoiceApplicationDependency(
      this.voicePbxAdmissionService,
      "voicePbxAdmissionService",
    );
    const result = await service.admitCall(
      identity,
      {
        providerAccountId: body.providerAccountId,
        dnis: body.dnis,
        providerCallId: body.providerCallId,
        ...(typeof body.assertedCallerPhone === "string"
          ? { assertedCallerPhone: body.assertedCallerPhone }
          : {}),
      },
      idempotencyKey,
    );
    return toApiSuccessEnvelope(result, requestId);
  }

  /**
   * The verification half of the same boundary: `apps/voice-media-worker`
   * has no DB or signing-key material of its own, so its
   * `VoiceCallAuthorityVerifier` implementation
   * (apps/voice-media-worker/src/pbx/pbx-call-authority-verifier.ts)
   * resolves a presented call-authority token through this route instead
   * of verifying it offline. Operation-scoped per
   * `VoiceCallAuthorityVerifier.verifySessionAuthority`'s own contract: a
   * genuine, unexpired token minted for a different operation is still
   * rejected.
   */
  @Post("pbx/call-authority/verify")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  verifyPbxCallAuthority(
    @Body() body: { token: string; operation: VoicePbxCallAuthorityOperation },
    @Headers("x-request-id") requestId?: string,
  ) {
    const service = this.requireVoiceApplicationDependency(
      this.voicePbxAdmissionService,
      "voicePbxAdmissionService",
    );
    const claims = service.verifyCallAuthorityToken(body.token, body.operation);
    return toApiSuccessEnvelope({ claims }, requestId);
  }

  @Post("sessions/:sessionId/handoffs/:handoffId/pbx-owner/verify")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async verifyPbxHandoffOwner(
    @Param("sessionId") sessionId: string,
    @Param("handoffId") handoffId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-drts-voice-capability") sessionCapability: string,
    @Body()
    body: {
      agentId: string;
      carrierChannelId: string;
      expectedBridgeAttempt: number;
      proof?: PbxHandoffBridgeProof;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    const claims = await this.authenticatePbxHandoffWorkload(
      sessionId,
      identity,
      sessionCapability,
    );
    const proof = readPbxHandoffProof(body?.proof);
    if (
      typeof body?.agentId !== "string" ||
      !body.agentId.trim() ||
      typeof body.carrierChannelId !== "string" ||
      !body.carrierChannelId.trim() ||
      !Number.isSafeInteger(body.expectedBridgeAttempt) ||
      body.expectedBridgeAttempt < 1 ||
      (body.proof !== undefined &&
        (!proof || proof.carrierChannelId !== body.carrierChannelId))
    ) {
      throw new ApiRequestError(
        400,
        "VOICE_HANDOFF_IDENTITY_MISMATCH",
        "Invalid agent, carrier or handoff attempt.",
      );
    }
    const service = this.requireVoiceApplicationDependency(
      this.voiceHandoffService,
      "voiceHandoffService",
    );
    const result = await service.verifyPbxHandoffOwner({
      voiceSessionId: sessionId,
      handoffId,
      resourceScopeId: claims.resourceScopeId,
      routeProfileVersion: claims.routeProfileVersion,
      leaseEpoch: claims.leaseEpoch,
      agentId: body.agentId,
      carrierChannelId: body.carrierChannelId,
      expectedBridgeAttempt: body.expectedBridgeAttempt,
      proof,
    });
    return toApiSuccessEnvelope(result, requestId);
  }

  /**
   * Completes a human-controlled (or explicitly flagged simulated) handoff,
   * records a durable `human_handoff_resolved` event, and atomically returns
   * session control to AI at `leaseEpoch + 1`. Rejects PBX-bridged handoffs
   * whose PBX human media teardown has not been confirmed, regardless of
   * `body.simulated` (Doc 3 §8.2).
   */
  @Post("sessions/:sessionId/handoffs/:handoffId/return-to-ai")
  @RequireRealms("ops", "platform")
  @Throttle(VOICE_OPS_RATE_LIMIT)
  async returnHandoffToAi(
    @Param("sessionId") sessionId: string,
    @Param("handoffId") handoffId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Body()
    body: {
      agentId?: string;
      expectedLeaseEpoch: number;
      expectedSessionVersion: number;
      resolutionSummary: string;
      resolutionOutcome?: "resolved" | "followup_required";
      handledActions?: string[];
      simulated?: boolean;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    const operatorId = identity?.actorId?.trim() ?? "";
    if (
      !identity ||
      !operatorId ||
      identity.realm !== "ops" ||
      identity.actorType !== "ops_user" ||
      !Array.isArray(identity.scopes) ||
      !identity.scopes.includes("callcenter:write")
    ) {
      throw new ApiRequestError(
        403,
        "VOICE_HANDOFF_OPERATOR_FORBIDDEN",
        "Returning a handoff to AI requires an authenticated callcenter operator.",
      );
    }
    if (
      (body?.agentId !== undefined &&
        (typeof body.agentId !== "string" || !body.agentId.trim())) ||
      !Number.isSafeInteger(body?.expectedLeaseEpoch) ||
      body.expectedLeaseEpoch < 1 ||
      !Number.isSafeInteger(body?.expectedSessionVersion) ||
      body.expectedSessionVersion < 1 ||
      typeof body?.resolutionSummary !== "string" ||
      !body.resolutionSummary.trim() ||
      (body.resolutionOutcome !== undefined &&
        body.resolutionOutcome !== "resolved" &&
        body.resolutionOutcome !== "followup_required") ||
      (body.handledActions !== undefined &&
        (!Array.isArray(body.handledActions) ||
          body.handledActions.some((entry) => typeof entry !== "string"))) ||
      (body.simulated !== undefined && typeof body.simulated !== "boolean")
    ) {
      throw new ApiRequestError(
        400,
        "VOICE_HANDOFF_RESOLUTION_INVALID",
        "Invalid handoff return-to-ai payload.",
      );
    }
    if (body.agentId !== undefined && body.agentId.trim() !== operatorId) {
      throw new ApiRequestError(
        403,
        "VOICE_HANDOFF_OPERATOR_FORBIDDEN",
        "Body agentId must match the authenticated callcenter operator.",
      );
    }
    const service = this.requireVoiceApplicationDependency(
      this.voiceHandoffService,
      "voiceHandoffService",
    );
    const result = await service.completeHumanResolutionAndReturnToAi({
      voiceSessionId: sessionId,
      handoffId,
      operator: {
        actorId: operatorId,
        actorType: identity.actorType,
        realm: identity.realm,
        tenantId: identity.tenantId ?? null,
        principalId: identity.principalId ?? null,
        scopes: identity.scopes,
      },
      ...(body.agentId !== undefined ? { agentId: body.agentId } : {}),
      expectedLeaseEpoch: body.expectedLeaseEpoch,
      expectedSessionVersion: body.expectedSessionVersion,
      resolutionSummary: body.resolutionSummary,
      ...(body.resolutionOutcome !== undefined
        ? { resolutionOutcome: body.resolutionOutcome }
        : {}),
      ...(body.handledActions !== undefined
        ? { handledActions: body.handledActions }
        : {}),
      ...(body.simulated !== undefined ? { simulated: body.simulated } : {}),
    });
    return toApiSuccessEnvelope(result, requestId);
  }

  @Post("sessions/:sessionId/pbx-handoff-recovery")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async readRecoverablePbxHandoff(
    @Param("sessionId") sessionId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-drts-voice-capability") sessionCapability: string,
    @Body() body: { carrierChannelId: string },
    @Headers("x-request-id") requestId?: string,
  ) {
    const claims = await this.authenticatePbxHandoffWorkload(
      sessionId,
      identity,
      sessionCapability,
    );
    if (
      typeof body?.carrierChannelId !== "string" ||
      !body.carrierChannelId.trim()
    ) {
      throw new ApiRequestError(
        400,
        "VOICE_HANDOFF_IDENTITY_MISMATCH",
        "A PBX carrier channel is required.",
      );
    }
    const service = this.requireVoiceApplicationDependency(
      this.voiceHandoffService,
      "voiceHandoffService",
    );
    const binding = await service.readRecoverablePbxHandoff({
      voiceSessionId: sessionId,
      resourceScopeId: claims.resourceScopeId,
      routeProfileVersion: claims.routeProfileVersion,
      leaseEpoch: claims.leaseEpoch,
      carrierChannelId: body.carrierChannelId,
    });
    const proof =
      binding?.state === "originated"
        ? readPbxDialOriginProof(binding.proof)
        : binding?.state === "planned"
          ? readPbxDialPlanProof(binding.proof)
          : readPbxHandoffProof(binding?.proof);
    return toApiSuccessEnvelope(
      {
        binding:
          binding && proof?.carrierChannelId === body.carrierChannelId
            ? { ...binding, proof }
            : null,
      },
      requestId,
    );
  }

  @Post("sessions/:sessionId/pbx-handoff-reservation")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async reservePbxHandoff(
    @Param("sessionId") sessionId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-drts-voice-capability") sessionCapability: string,
    @Body() body: { carrierChannelId: string; agentChannelId?: string },
    @Headers("x-request-id") requestId?: string,
  ) {
    const claims = await this.authenticatePbxHandoffWorkload(
      sessionId,
      identity,
      sessionCapability,
    );
    if (
      typeof body?.carrierChannelId !== "string" ||
      !body.carrierChannelId.trim() ||
      (body.agentChannelId !== undefined &&
        (typeof body.agentChannelId !== "string" ||
          !PBX_CREATED_ID.test(body.agentChannelId) ||
          body.agentChannelId === body.carrierChannelId))
    ) {
      throw new ApiRequestError(
        400,
        "VOICE_HANDOFF_IDENTITY_MISMATCH",
        "A PBX carrier channel is required.",
      );
    }
    const service = this.requireVoiceApplicationDependency(
      this.voiceHandoffService,
      "voiceHandoffService",
    );
    const reservation = await service.reservePbxHandoff({
      voiceSessionId: sessionId,
      resourceScopeId: claims.resourceScopeId,
      routeProfileVersion: claims.routeProfileVersion,
      leaseEpoch: claims.leaseEpoch,
      carrierChannelId: body.carrierChannelId,
      ...(body.agentChannelId !== undefined
        ? { agentChannelId: body.agentChannelId }
        : {}),
    });
    return toApiSuccessEnvelope({ reservation }, requestId);
  }

  @Post("sessions/:sessionId/handoffs/:handoffId/pbx-dial-origin")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async recordPbxDialOrigin(
    @Param("sessionId") sessionId: string,
    @Param("handoffId") handoffId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-drts-voice-capability") sessionCapability: string,
    @Body()
    body: Omit<PbxCompletionBody, "proof"> & { proof: PbxDialOriginProof },
    @Headers("x-request-id") requestId?: string,
  ) {
    const claims = await this.authenticatePbxHandoffWorkload(
      sessionId,
      identity,
      sessionCapability,
    );
    const proof = readPbxDialOriginProof(body?.proof);
    if (
      !proof ||
      typeof body.agentId !== "string" ||
      !body.agentId.trim() ||
      !Number.isSafeInteger(body.expectedBridgeAttempt) ||
      body.expectedBridgeAttempt < 1 ||
      !Number.isSafeInteger(body.expectedSessionVersion) ||
      body.expectedSessionVersion < 1
    ) {
      throw new ApiRequestError(
        400,
        "VOICE_HANDOFF_IDENTITY_MISMATCH",
        "Invalid originated PBX channel binding.",
      );
    }
    const service = this.requireVoiceApplicationDependency(
      this.voiceHandoffService,
      "voiceHandoffService",
    );
    const receipt = await service.recordPbxDialOrigin({
      voiceSessionId: sessionId,
      handoffId,
      resourceScopeId: claims.resourceScopeId,
      routeProfileVersion: claims.routeProfileVersion,
      leaseEpoch: claims.leaseEpoch,
      expectedSessionVersion: body.expectedSessionVersion,
      carrierChannelId: proof.carrierChannelId,
      expectedBridgeAttempt: body.expectedBridgeAttempt,
      agentId: body.agentId,
      proof,
    });
    return toApiSuccessEnvelope(receipt, requestId);
  }

  @Post("sessions/:sessionId/handoffs/:handoffId/pbx-completion-prepare")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async preparePbxHandoffCompletion(
    @Param("sessionId") sessionId: string,
    @Param("handoffId") handoffId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-drts-voice-capability") sessionCapability: string,
    @Body() body: PbxCompletionBody,
    @Headers("x-request-id") requestId?: string,
  ) {
    const claims = await this.authenticatePbxHandoffWorkload(
      sessionId,
      identity,
      sessionCapability,
    );
    const command = requirePbxCompletion(body);
    const service = this.requireVoiceApplicationDependency(
      this.voiceHandoffService,
      "voiceHandoffService",
    );
    const receipt = await service.preparePbxHandoffCompletion({
      voiceSessionId: sessionId,
      handoffId,
      resourceScopeId: claims.resourceScopeId,
      expectedLeaseEpoch: claims.leaseEpoch,
      expectedSessionVersion: command.expectedSessionVersion,
      expectedBridgeAttempt: command.expectedBridgeAttempt,
      agentId: command.agentId,
      pbx: {
        routeProfileVersion: claims.routeProfileVersion,
        proof: command.proof,
      },
    });
    return toApiSuccessEnvelope(receipt, requestId);
  }

  @Post("sessions/:sessionId/handoffs/:handoffId/pbx-completion")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async completePbxHandoff(
    @Param("sessionId") sessionId: string,
    @Param("handoffId") handoffId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-drts-voice-capability") sessionCapability: string,
    @Body() body: PbxCompletionBody,
    @Headers("x-request-id") requestId?: string,
  ) {
    const claims = await this.authenticatePbxHandoffWorkload(
      sessionId,
      identity,
      sessionCapability,
    );
    const command = requirePbxCompletion(body);
    const service = this.requireVoiceApplicationDependency(
      this.voiceHandoffService,
      "voiceHandoffService",
    );
    const session = await service.completeHandoffToHuman({
      voiceSessionId: sessionId,
      handoffId,
      resourceScopeId: claims.resourceScopeId,
      expectedLeaseEpoch: claims.leaseEpoch,
      expectedSessionVersion: command.expectedSessionVersion,
      expectedBridgeAttempt: command.expectedBridgeAttempt,
      agentId: command.agentId,
      pbx: {
        routeProfileVersion: claims.routeProfileVersion,
        proof: command.proof,
      },
    });
    return toApiSuccessEnvelope(
      {
        sessionVersion: session.sessionVersion,
        leaseEpoch: session.leaseEpoch,
      },
      requestId,
    );
  }

  @Post("sessions/:sessionId/handoffs/:handoffId/pbx-dial-failure")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async reportPbxDialFailure(
    @Param("sessionId") sessionId: string,
    @Param("handoffId") handoffId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-drts-voice-capability") sessionCapability: string,
    @Body()
    body: {
      agentId: string;
      carrierChannelId: string;
      expectedBridgeAttempt: number;
      reason: PbxDialFailure;
      prepared?: { sessionVersion: number; proof: PbxHandoffBridgeProof };
      originated?: { sessionVersion: number; proof: PbxDialOriginProof };
      planned?: { sessionVersion: number; proof: PbxDialPlanProof };
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    const claims = await this.authenticatePbxHandoffWorkload(
      sessionId,
      identity,
      sessionCapability,
    );
    if (
      typeof body?.agentId !== "string" ||
      !body.agentId.trim() ||
      typeof body.carrierChannelId !== "string" ||
      !body.carrierChannelId.trim() ||
      !Number.isSafeInteger(body.expectedBridgeAttempt) ||
      body.expectedBridgeAttempt < 1 ||
      !PBX_DIAL_FAILURES.includes(body.reason)
    ) {
      throw new ApiRequestError(
        400,
        "VOICE_HANDOFF_IDENTITY_MISMATCH",
        "Invalid PBX dialing outcome.",
      );
    }
    const service = this.requireVoiceApplicationDependency(
      this.voiceHandoffService,
      "voiceHandoffService",
    );
    const prepared = body.prepared;
    const proof = readPbxHandoffProof(prepared?.proof);
    if (
      prepared !== undefined &&
      (!prepared ||
        !proof ||
        proof.carrierChannelId !== body.carrierChannelId ||
        !Number.isSafeInteger(prepared.sessionVersion) ||
        prepared.sessionVersion < 1 ||
        body.reason !== "agent_ended")
    ) {
      throw new ApiRequestError(
        400,
        "VOICE_HANDOFF_IDENTITY_MISMATCH",
        "Invalid prepared PBX retirement binding.",
      );
    }
    const originated = body.originated;
    const origin = readPbxDialOriginProof(originated?.proof);
    if (
      originated !== undefined &&
      (!originated ||
        prepared ||
        !origin ||
        origin.carrierChannelId !== body.carrierChannelId ||
        !Number.isSafeInteger(originated.sessionVersion) ||
        originated.sessionVersion < 1 ||
        body.reason !== "agent_ended")
    ) {
      throw new ApiRequestError(
        400,
        "VOICE_HANDOFF_IDENTITY_MISMATCH",
        "Invalid originated PBX retirement binding.",
      );
    }
    const planned = body.planned;
    const plan = readPbxDialPlanProof(planned?.proof);
    if (
      planned !== undefined &&
      (!planned ||
        prepared ||
        originated ||
        !plan ||
        plan.carrierChannelId !== body.carrierChannelId ||
        !Number.isSafeInteger(planned.sessionVersion) ||
        planned.sessionVersion < 1 ||
        body.reason !== "agent_ended")
    ) {
      throw new ApiRequestError(
        400,
        "VOICE_HANDOFF_IDENTITY_MISMATCH",
        "Invalid planned PBX retirement binding.",
      );
    }
    await service.reportPbxDialFailure({
      voiceSessionId: sessionId,
      handoffId,
      resourceScopeId: claims.resourceScopeId,
      routeProfileVersion: claims.routeProfileVersion,
      leaseEpoch: claims.leaseEpoch,
      agentId: body.agentId,
      carrierChannelId: body.carrierChannelId,
      expectedBridgeAttempt: body.expectedBridgeAttempt,
      reason: body.reason,
      ...(prepared && proof
        ? { prepared: { sessionVersion: prepared.sessionVersion, proof } }
        : {}),
      ...(originated && origin
        ? {
            originated: {
              sessionVersion: originated.sessionVersion,
              proof: origin,
            },
          }
        : {}),
      ...(planned && plan
        ? { planned: { sessionVersion: planned.sessionVersion, proof: plan } }
        : {}),
    });
    return toApiSuccessEnvelope({ status: "unanswered" as const }, requestId);
  }

  @Post("pbx-carrier-recovery")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async queryPbxCarrierRecovery(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Body() body: { instance: PbxInstanceIdentity; afterHandoffId?: string },
    @Headers("x-request-id") requestId?: string,
  ) {
    const principalId = this.requirePbxWorkloadPrincipal(identity);
    const instance = readPbxInstance(body?.instance);
    const after = body?.afterHandoffId ?? null;
    if (
      !instance ||
      (after !== null &&
        (typeof after !== "string" || !PBX_CREATED_ID.test(after)))
    ) {
      throw new ApiRequestError(
        400,
        "VOICE_HANDOFF_IDENTITY_MISMATCH",
        "Invalid PBX recovery instance or cursor.",
      );
    }
    const service = this.requireVoiceApplicationDependency(
      this.voiceHandoffService,
      "voiceHandoffService",
    );
    const result = await service.listPbxCarrierRecovery(
      principalId,
      instance,
      after,
    );
    return toApiSuccessEnvelope(
      {
        ...result,
        candidates: result.candidates.flatMap((candidate) => {
          const proof = readPbxCarrierRecoveryProof(candidate.proof);
          return proof
            ? [{ voiceSessionId: candidate.voiceSessionId, proof }]
            : [];
        }),
      },
      requestId,
    );
  }

  @Post("sessions/:sessionId/pbx-carrier-recovery")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async bindPbxCarrierRecovery(
    @Param("sessionId") sessionId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-drts-voice-capability") sessionCapability: string,
    @Body() body: PbxCarrierRecoveryProof,
    @Headers("x-request-id") requestId?: string,
  ) {
    const claims = await this.authenticatePbxHandoffWorkload(
      sessionId,
      identity,
      sessionCapability,
    );
    const proof = readPbxCarrierRecoveryProof(body);
    if (!proof)
      throw new ApiRequestError(
        400,
        "VOICE_HANDOFF_IDENTITY_MISMATCH",
        "A valid PBX instance binding is required.",
      );
    const service = this.requireVoiceApplicationDependency(
      this.voiceHandoffService,
      "voiceHandoffService",
    );
    const result = await service.bindPbxCarrierRecovery({
      voiceSessionId: sessionId,
      resourceScopeId: claims.resourceScopeId,
      routeProfileVersion: claims.routeProfileVersion,
      leaseEpoch: claims.leaseEpoch,
      principalId: claims.servicePrincipalId,
      carrierChannelId: proof.carrierChannelId,
      proof,
    });
    return toApiSuccessEnvelope(result, requestId);
  }

  @Post("sessions/:sessionId/pbx-handoff-carrier-close")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async closePbxHandoffCarrier(
    @Param("sessionId") sessionId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-drts-voice-capability") sessionCapability: string,
    @Body()
    body: {
      carrierChannelId: string;
      carrierLegId: string;
      occurredAt: string;
      recovery?: PbxCarrierRecoveryProof;
      observedInstance?: PbxInstanceIdentity;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    const claims = await this.authenticatePbxHandoffWorkload(
      sessionId,
      identity,
      sessionCapability,
    );
    if (
      typeof body?.carrierChannelId !== "string" ||
      !body.carrierChannelId.trim() ||
      typeof body.carrierLegId !== "string" ||
      !PBX_CREATED_ID.test(body.carrierLegId) ||
      typeof body.occurredAt !== "string" ||
      !Number.isFinite(Date.parse(body.occurredAt))
    ) {
      throw new ApiRequestError(
        400,
        "VOICE_HANDOFF_IDENTITY_MISMATCH",
        "A verified carrier-end binding is required.",
      );
    }
    const proof = readPbxCarrierRecoveryProof(body.recovery);
    const observedInstance =
      body.observedInstance === undefined
        ? proof?.instance
        : readPbxInstance(body.observedInstance);
    if (
      (body.recovery !== undefined || body.observedInstance !== undefined) &&
      (!proof ||
        !observedInstance ||
        proof.carrierLegId !== body.carrierLegId ||
        proof.carrierChannelId !== body.carrierChannelId ||
        Date.parse(proof.channelCreatedAt) > Date.parse(body.occurredAt))
    ) {
      throw new ApiRequestError(
        400,
        "VOICE_HANDOFF_IDENTITY_MISMATCH",
        "Invalid PBX recovery observation.",
      );
    }
    const service = this.requireVoiceApplicationDependency(
      this.voiceHandoffService,
      "voiceHandoffService",
    );
    const result = await service.closePbxHandoffCarrier({
      voiceSessionId: sessionId,
      resourceScopeId: claims.resourceScopeId,
      routeProfileVersion: claims.routeProfileVersion,
      leaseEpoch: claims.leaseEpoch,
      carrierChannelId: body.carrierChannelId,
      carrierLegId: body.carrierLegId,
      occurredAt: new Date(body.occurredAt).toISOString(),
      ...(proof && observedInstance
        ? {
            recovery: {
              proof,
              observedInstance,
              principalId: claims.servicePrincipalId,
            },
          }
        : {}),
    });
    return toApiSuccessEnvelope(result, requestId);
  }

  @Post("sessions/:sessionId/handoffs/:handoffId/pbx-drop")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async reportPbxHandoffDrop(
    @Param("sessionId") sessionId: string,
    @Param("handoffId") handoffId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-drts-voice-capability") sessionCapability: string,
    @Body()
    body: {
      agentId: string;
      expectedBridgeAttempt: number;
      leg: "caller" | "agent";
      proof: PbxHandoffBridgeProof;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    const claims = await this.authenticatePbxHandoffWorkload(
      sessionId,
      identity,
      sessionCapability,
    );
    const proof = readPbxHandoffProof(body?.proof);
    if (
      !proof ||
      typeof body.agentId !== "string" ||
      !body.agentId.trim() ||
      !Number.isSafeInteger(body.expectedBridgeAttempt) ||
      body.expectedBridgeAttempt < 1 ||
      (body.leg !== "caller" && body.leg !== "agent")
    ) {
      throw new ApiRequestError(
        400,
        "VOICE_HANDOFF_IDENTITY_MISMATCH",
        "Invalid PBX drop binding.",
      );
    }
    const service = this.requireVoiceApplicationDependency(
      this.voiceHandoffService,
      "voiceHandoffService",
    );
    const result = await service.handlePostBridgeDrop({
      voiceSessionId: sessionId,
      handoffId,
      resourceScopeId: claims.resourceScopeId,
      expectedLeaseEpoch: claims.leaseEpoch,
      expectedSessionVersion: undefined,
      expectedBridgeAttempt: body.expectedBridgeAttempt,
      agentId: body.agentId,
      hangupReason: body.leg === "caller" ? "caller_hangup" : "callee_hangup",
      callerStillConnected: body.leg === "agent",
      pbx: { routeProfileVersion: claims.routeProfileVersion, proof },
    });
    return toApiSuccessEnvelope(
      {
        redispatched: result.redispatched,
        sessionClosed: result.sessionClosed,
      },
      requestId,
    );
  }

  @Post("sessions/:sessionId/handoffs/:handoffId/pbx-drop-receipt")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async verifyPbxAgentDrop(
    @Param("sessionId") sessionId: string,
    @Param("handoffId") handoffId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-drts-voice-capability") sessionCapability: string,
    @Body()
    body: {
      agentId: string;
      expectedBridgeAttempt: number;
      priorLeaseEpoch: number;
      proof: PbxHandoffBridgeProof;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    const claims = await this.authenticatePbxHandoffWorkload(
      sessionId,
      identity,
      sessionCapability,
    );
    const proof = readPbxHandoffProof(body?.proof);
    if (
      !proof ||
      typeof body.agentId !== "string" ||
      !body.agentId.trim() ||
      !Number.isSafeInteger(body.expectedBridgeAttempt) ||
      body.expectedBridgeAttempt < 1 ||
      !Number.isSafeInteger(body.priorLeaseEpoch) ||
      body.priorLeaseEpoch < 1 ||
      claims.leaseEpoch !== body.priorLeaseEpoch + 1
    ) {
      throw new ApiRequestError(
        400,
        "VOICE_HANDOFF_IDENTITY_MISMATCH",
        "Invalid PBX drop receipt binding.",
      );
    }
    const service = this.requireVoiceApplicationDependency(
      this.voiceHandoffService,
      "voiceHandoffService",
    );
    const result = await service.verifyPbxAgentDrop({
      voiceSessionId: sessionId,
      handoffId,
      resourceScopeId: claims.resourceScopeId,
      routeProfileVersion: claims.routeProfileVersion,
      leaseEpoch: claims.leaseEpoch,
      agentId: body.agentId,
      expectedBridgeAttempt: body.expectedBridgeAttempt,
      priorLeaseEpoch: body.priorLeaseEpoch,
      carrierChannelId: proof.carrierChannelId,
      proof,
    });
    return toApiSuccessEnvelope(result, requestId);
  }

  @Post("sessions/:sessionId/handoffs/:handoffId/pbx-callback-offer")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async offerPbxCallback(
    @Param("sessionId") sessionId: string,
    @Param("handoffId") handoffId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-drts-voice-capability") sessionCapability: string,
    @Body() body: PbxCallbackCommandBody,
    @Headers("x-request-id") requestId?: string,
  ) {
    const binding = await this.authorisePbxCallback(
      sessionId,
      handoffId,
      identity,
      sessionCapability,
      body,
    );
    const service = this.requireVoiceApplicationDependency(
      this.voiceHandoffService,
      "voiceHandoffService",
    );
    return toApiSuccessEnvelope(
      { offer: await service.offerPbxCallback(binding) },
      requestId,
    );
  }

  @Post("sessions/:sessionId/handoffs/:handoffId/pbx-callback-consent")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async acceptPbxCallback(
    @Param("sessionId") sessionId: string,
    @Param("handoffId") handoffId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-drts-voice-capability") sessionCapability: string,
    @Body()
    body: PbxCallbackCommandBody & { evidence: PbxCallbackConsentEvidence },
    @Headers("x-request-id") requestId?: string,
  ) {
    const binding = await this.authorisePbxCallback(
      sessionId,
      handoffId,
      identity,
      sessionCapability,
      body,
    );
    const evidence = readPbxCallbackEvidence(body.evidence);
    if (!evidence)
      throw new ApiRequestError(
        400,
        "CALLBACK_CONSENT_REQUIRED",
        "Invalid PBX callback consent proof.",
      );
    const service = this.requireVoiceApplicationDependency(
      this.voiceHandoffService,
      "voiceHandoffService",
    );
    return toApiSuccessEnvelope(
      await service.acceptPbxCallback(binding, evidence),
      requestId,
    );
  }

  private async authorisePbxCallback(
    sessionId: string,
    handoffId: string,
    identity: BootstrapRequestIdentity | null,
    sessionCapability: string,
    body: PbxCallbackCommandBody,
  ) {
    const claims = await this.authenticatePbxHandoffWorkload(
      sessionId,
      identity,
      sessionCapability,
    );
    if (
      typeof body?.agentId !== "string" ||
      !body.agentId.trim() ||
      typeof body.carrierChannelId !== "string" ||
      !body.carrierChannelId.trim() ||
      !Number.isSafeInteger(body.expectedBridgeAttempt) ||
      body.expectedBridgeAttempt < 1
    ) {
      throw new ApiRequestError(
        400,
        "VOICE_HANDOFF_IDENTITY_MISMATCH",
        "Invalid PBX callback attempt binding.",
      );
    }
    return {
      voiceSessionId: sessionId,
      handoffId,
      resourceScopeId: claims.resourceScopeId,
      routeProfileVersion: claims.routeProfileVersion,
      leaseEpoch: claims.leaseEpoch,
      servicePrincipalId: claims.servicePrincipalId,
      agentId: body.agentId,
      carrierChannelId: body.carrierChannelId,
      expectedBridgeAttempt: body.expectedBridgeAttempt,
    };
  }

  private requirePbxWorkloadPrincipal(
    identity: BootstrapRequestIdentity | null,
  ): string {
    const principalId = identity?.principalId ?? identity?.actorId;
    if (
      identity?.actorType !== "system" ||
      !principalId ||
      !identity.scopes?.includes("voice:capability:issue")
    ) {
      throw new ApiRequestError(
        403,
        "VOICE_SCOPE_DENIED",
        "PBX handoff verification requires an authenticated voice workload.",
      );
    }
    return principalId;
  }

  private async authenticatePbxHandoffWorkload(
    sessionId: string,
    identity: BootstrapRequestIdentity | null,
    sessionCapability: string,
  ) {
    const principalId = this.requirePbxWorkloadPrincipal(identity);
    const guard = this.requireVoiceApplicationDependency(
      this.voiceCapabilityGuard,
      "voiceCapabilityGuard",
    );
    const claims = await guard.authenticate({
      authorization: sessionCapability,
    });
    assertVoiceCapabilityScope(claims, "session_execute");
    if (
      claims.voiceSessionId !== sessionId ||
      claims.servicePrincipalId !== principalId
    ) {
      throw new ApiRequestError(
        403,
        "VOICE_SESSION_NOT_OWNER",
        "Capability belongs to another session or workload.",
      );
    }
    return claims;
  }

  /**
   * SD §10.1 `GET /sessions/{sessionId}`: the stage-1-workload-
   * authenticated read `MediaWorkerServer`'s own admission path
   * (`resolveSessionBinding`, apps/voice-media-worker) uses to resolve a
   * `VoiceSessionBinding` for a call-authority-admitted session, BEFORE it
   * holds any `voice:capability:issue` token for it -- minting one via
   * `issueCapability` above already requires the caller to supply
   * `resourceScopeId`/`routeProfileVersion`/`leaseEpoch`, so it cannot be
   * how a worker first discovers them (AUDIT-VOICE-APPLICATION-WIRING-
   * 20261003 R4-entry). Authenticated exactly like `issueCapability`
   * (stage-1 workload identity via the standard JWT/realm/scope guards,
   * reusing its `voice:capability:issue` scope rather than minting a new
   * scope definition this task's write_scopes does not cover) -- never the
   * `VoiceCapabilityGuard` used by the routes below, since an attachment
   * that has not minted any capability yet is exactly the caller this
   * route exists for. A session id with no durable row (e.g. the real,
   * still-missing SD §4.1 provider webhook never created one) is reported
   * the same way every other session route here already does -- never a
   * fabricated binding.
   */
  @Get("sessions/:sessionId")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async getSession(
    @Param("sessionId") sessionId: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const voiceSessionService = this.requireVoiceApplicationDependency(
      this.voiceSessionService,
      "voiceSessionService",
    );
    const session = await voiceSessionService.getSession(sessionId);
    if (this.voiceContactService && this.voiceSessionRepository) {
      const callerPhone =
        await this.voiceSessionRepository.findAssertedCallerPhone(sessionId);
      if (callerPhone)
        await this.voiceContactService.initializeContacts({
          voiceSessionId: sessionId,
          callerPhone,
        });
    }
    const resourceScope = this.voiceBookingRepository
      ? await this.voiceBookingRepository.findResourceScopeById(
          session.resourceScopeId,
        )
      : undefined;
    return toApiSuccessEnvelope(
      {
        session,
        ...(resourceScope?.brandId
          ? {
              recordingContext: {
                brandId: resourceScope.brandId,
                callId: session.callId,
              },
            }
          : {}),
      },
      requestId,
    );
  }

  @Post("sessions/:sessionId/recording-events")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async recordRecordingEvent(
    @Param("sessionId") sessionId: string,
    @Body() body: unknown,
    @Headers("x-request-id") requestId?: string,
  ) {
    const repository = this.requireVoiceApplicationDependency(
      this.voiceBookingRepository,
      "voiceBookingRepository",
    );
    return toApiSuccessEnvelope(
      { event: await repository.appendRecordingContinuation(sessionId, body) },
      requestId,
    );
  }
  @Post("sessions/:sessionId/recording-checkpoints")
  @OpenRoute()
  @VoiceCapabilityRoute()
  @Throttle(VOICE_CAPABILITY_ROUTE_RATE_LIMIT)
  async createRecordingCheckpoint(
    @Param("sessionId") sessionId: string,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Body() body: unknown,
    @Headers("x-request-id") requestId?: string,
  ) {
    const guard = this.requireVoiceApplicationDependency(
      this.voiceCapabilityGuard,
      "voiceCapabilityGuard",
    );
    const claims = await guard.authenticate(headers);
    if (claims.voiceSessionId !== sessionId) {
      throw new ApiRequestError(
        403,
        "VOICE_SESSION_NOT_OWNER",
        "Voice capability is bound to a different session id.",
      );
    }
    assertVoiceCapabilityScope(claims, "session_execute");

    const input = body as {
      recordingId?: unknown;
      manifestVersion?: unknown;
      manifest?: unknown;
    } | null;
    const manifest = voiceRecordingManifestRefSchema.safeParse(input?.manifest);
    if (
      typeof input?.recordingId !== "string" ||
      !input.recordingId.trim() ||
      input.recordingId.length > 100 ||
      typeof input.manifestVersion !== "number" ||
      !Number.isSafeInteger(input.manifestVersion) ||
      input.manifestVersion < 1 ||
      input.manifestVersion > 2147483647 ||
      !manifest.success
    ) {
      throw new ApiRequestError(
        400,
        "VOICE_INVALID_RECORDING_CHECKPOINT",
        "A recording ID, manifest version and immutable manifest reference are required.",
      );
    }
    const { recordingId, manifestVersion } = input;
    const repository = this.requireVoiceApplicationDependency(
      this.voiceBookingRepository,
      "voiceBookingRepository",
    );
    const session = await repository.findSessionById(sessionId);
    if (
      !session ||
      session.resourceScopeId !== claims.resourceScopeId ||
      session.routeProfileVersion !== claims.routeProfileVersion ||
      session.leaseEpoch !== claims.leaseEpoch
    ) {
      throw new ApiRequestError(
        403,
        "VOICE_SESSION_NOT_OWNER",
        "Recording checkpoint authority is stale.",
      );
    }
    const evidence = this.requireVoiceApplicationDependency(
      this.voiceEvidenceService,
      "voiceEvidenceService",
    );
    const authorization = headers.authorization ?? headers.Authorization;
    const credential = Array.isArray(authorization)
      ? authorization[0]
      : authorization;
    if (!credential) {
      throw new ApiRequestError(
        401,
        "VOICE_INVALID_PROOF",
        "Missing voice capability bearer token.",
      );
    }
    try {
      const checkpoint = await evidence.checkpoint(
        credential,
        {
          callId: session.callId,
          recordingId,
          manifestVersion,
          manifest: manifest.data,
        },
        session,
      );
      return toApiSuccessEnvelope(
        { checkpointId: checkpoint.checkpointId },
        requestId,
      );
    } catch (error) {
      if (!(error instanceof CheckpointJournalError)) throw error;
      throw new ApiRequestError(
        409,
        error.code,
        "Recording checkpoint could not be verified.",
      );
    }
  }

  @Get("sessions/:sessionId/recording-events")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async getRecordingEvents(
    @Param("sessionId") sessionId: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const repository = this.requireVoiceApplicationDependency(
      this.voiceBookingRepository,
      "voiceBookingRepository",
    );
    return toApiSuccessEnvelope(
      { events: await repository.readRecordingContinuation(sessionId) },
      requestId,
    );
  }

  @Get("sessions/:sessionId/contacts")
  @RequireRealms("ops", "platform")
  @Throttle(VOICE_OPS_RATE_LIMIT)
  async getContacts(
    @Param("sessionId") sessionId: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const contacts = this.requireVoiceApplicationDependency(
      this.voiceContactService,
      "voiceContactService",
    );
    return toApiSuccessEnvelope(
      { contacts: await contacts.getEffectiveContactsDurable(sessionId) },
      requestId,
    );
  }

  @Post("sessions/:sessionId/contacts")
  @RequireRealms("ops", "platform")
  @Throttle(VOICE_OPS_RATE_LIMIT)
  async writeContacts(
    @Param("sessionId") sessionId: string,
    @Body() body: unknown,
    @Headers("x-request-id") requestId?: string,
  ) {
    const parsed = VoiceContactCorrectionSchema.safeParse(body);
    if (!parsed.success)
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "Contact correction is invalid.",
      );
    const contacts = this.requireVoiceApplicationDependency(
      this.voiceContactService,
      "voiceContactService",
    );
    const sessions = this.requireVoiceApplicationDependency(
      this.voiceSessionRepository,
      "voiceSessionRepository",
    );
    const callerPhone = await sessions.findAssertedCallerPhone(sessionId);
    if (!callerPhone)
      throw new ApiRequestError(
        409,
        "VOICE_ASSERTED_CALLER_UNAVAILABLE",
        "The original admitted caller is unavailable.",
      );
    await contacts.initializeContacts({
      voiceSessionId: sessionId,
      callerPhone,
    });
    const result = await contacts.updateContactRole({
      voiceSessionId: sessionId,
      ...parsed.data,
    });
    return toApiSuccessEnvelope(
      {
        revision: result.newRevision,
        confirmationInvalidated: result.confirmationInvalidated,
        contacts: await contacts.getEffectiveContactsDurable(sessionId),
      },
      requestId,
    );
  }

  /**
   * Backs `VoiceDialoguePersistPort`'s `mode: "trusted"` seam
   * (apps/voice-media-worker/src/dialogue/dialogue-persist-port.ts): a
   * turn's CAS-bound input resolution, authenticated by the SD §4.2
   * capability (`VoiceCapabilityGuard`), never by this route's own bearer
   * token claims being trusted blindly -- `VoiceCapabilityGuard.authenticate`
   * re-verifies signature/issuer/audience/expiry and the resolved
   * `voiceSessionId` must match the path; `VoiceSessionService.resolveInput`
   * itself re-checks `expectedSessionVersion`/`inputEpoch` CAS and rejects
   * (never silently no-ops) on a stale caller.
   */
  @Post("sessions/:sessionId/input-resolutions")
  @OpenRoute()
  @VoiceCapabilityRoute()
  @Throttle(VOICE_CAPABILITY_ROUTE_RATE_LIMIT)
  async resolveInput(
    @Param("sessionId") sessionId: string,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Body()
    body: {
      expectedSessionVersion: number;
      inputEpoch: number;
      resolution: InputResolution;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    const voiceCapabilityGuard = this.requireVoiceApplicationDependency(
      this.voiceCapabilityGuard,
      "voiceCapabilityGuard",
    );
    const voiceSessionService = this.requireVoiceApplicationDependency(
      this.voiceSessionService,
      "voiceSessionService",
    );
    const claims = await voiceCapabilityGuard.authenticate(headers);
    if (claims.voiceSessionId !== sessionId) {
      throw new ApiRequestError(
        403,
        "VOICE_SESSION_NOT_OWNER",
        "Voice capability is bound to a different session id.",
      );
    }
    assertVoiceCapabilityScope(claims, "session_execute");
    const session = await voiceSessionService.resolveInput(
      sessionId,
      body.expectedSessionVersion,
      body.inputEpoch,
      body.resolution,
    );
    return toApiSuccessEnvelope({ session }, requestId);
  }

  /**
   * SD §5.3/§5.4/§10.1 `POST /sessions/{sessionId}/events`: durably applies
   * one control-plane event (speech-start, clear, playback terminal, DTMF,
   * owner/language switch) to the session's ordered-event watermark.
   * `VoiceSessionService.recordControlEvent` (SD §5.4) already implements
   * the full dedup/gap/bootstrap/speech-start-watermark machinery this
   * route only exposes -- Codex reopen round 5/6, R4: this worker had no
   * route or client to reach it at all, so the durable speech-start
   * watermark `VoiceSessionService.resolveInput` (above) actually checks
   * against never advanced for any real call. Authenticated the same way
   * as `resolveInput`: the SD §4.2 capability, re-verified here, not this
   * route's own bearer claims trusted blindly, and `leaseEpoch` is always
   * the capability's own bound value -- never a caller-supplied body field
   * -- so a superseded lease can never durably push this watermark
   * forward.
   */
  @Post("sessions/:sessionId/events")
  @OpenRoute()
  @VoiceCapabilityRoute()
  @Throttle(VOICE_CAPABILITY_ROUTE_RATE_LIMIT)
  async recordControlEvent(
    @Param("sessionId") sessionId: string,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Body()
    body: {
      source: string;
      providerAccountId?: string;
      sourceEventId?: string;
      legId?: string;
      occurredAt: string;
      sequence: number;
      mediaEpoch: number;
      eventType: string;
      payload?: unknown;
      payloadRef?: string;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    const voiceCapabilityGuard = this.requireVoiceApplicationDependency(
      this.voiceCapabilityGuard,
      "voiceCapabilityGuard",
    );
    const voiceSessionService = this.requireVoiceApplicationDependency(
      this.voiceSessionService,
      "voiceSessionService",
    );
    const claims = await voiceCapabilityGuard.authenticate(headers);
    if (claims.voiceSessionId !== sessionId) {
      throw new ApiRequestError(
        403,
        "VOICE_SESSION_NOT_OWNER",
        "Voice capability is bound to a different session id.",
      );
    }
    assertVoiceCapabilityScope(claims, "session_execute");
    if (body.source === PBX_RECORDING_EVIDENCE_SOURCE) {
      throw new ApiRequestError(
        403,
        "VOICE_PBX_EVIDENCE_WORKLOAD_REQUIRED",
        "PBX recording evidence requires an authenticated recorder workload.",
      );
    }
    const result = await voiceSessionService.recordControlEvent({
      voiceSessionId: sessionId,
      legId: body.legId ?? null,
      source: body.source,
      providerAccountId: body.providerAccountId ?? null,
      sourceEventId: body.sourceEventId ?? null,
      occurredAt: body.occurredAt,
      sequence: body.sequence,
      mediaEpoch: body.mediaEpoch,
      leaseEpoch: claims.leaseEpoch,
      eventType: body.eventType,
      payload: body.payload,
      payloadRef: body.payloadRef ?? null,
    });
    // CALLCENTER-AI-ASSIST-20261111: pressing 0 asks for a human at any
    // point of an AI-handled call. A replayed (deduped) key press does not
    // transfer twice.
    let session = result.session;
    let humanHandoffRequested = false;
    if (
      !result.deduped &&
      this.voiceHandoffService &&
      isHumanHandoffKeypress(body.eventType, body.payload)
    ) {
      humanHandoffRequested = await handOffOnKeypress(
        this.voiceHandoffService,
        result.session,
        (id) => voiceSessionService.getSession(id).catch(() => null),
        (error) =>
          console.warn(
            `[voice-booking] key-press handoff failed for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
          ),
      );
      if (humanHandoffRequested) {
        session = await voiceSessionService
          .getSession(sessionId)
          .catch(() => result.session);
      }
    }
    return toApiSuccessEnvelope(
      {
        deduped: result.deduped,
        applied: result.applied,
        gap: result.gap,
        appliedThroughSequence: result.appliedThroughSequence,
        session,
        // Present only when this key press transferred the call, so the
        // acknowledgement keeps its existing shape otherwise.
        ...(humanHandoffRequested ? { humanHandoffRequested: true } : {}),
      },
      requestId,
    );
  }

  @Post("recording-confirmation-evidence/query")
  @OpenRoute()
  @VoiceCapabilityRoute()
  @Throttle(VOICE_CAPABILITY_ROUTE_RATE_LIMIT)
  async readPbxRecordingConfirmation(
    @Headers("authorization") credential: string,
    @Body()
    body: {
      scope?: unknown;
      snapshotHash?: unknown;
      readbackPlaybackId?: unknown;
      mediaEpoch?: unknown;
      manifest?: unknown;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    const scope = voiceRecordingScopeSchema.safeParse(body?.scope);
    const manifest =
      body?.manifest === undefined
        ? undefined
        : voiceRecordingManifestRefSchema.safeParse(body.manifest);
    if (
      typeof credential !== "string" ||
      !scope.success ||
      manifest?.success === false ||
      typeof body?.snapshotHash !== "string" ||
      !/^[a-f0-9]{64}$/.test(body.snapshotHash) ||
      typeof body.readbackPlaybackId !== "string" ||
      !body.readbackPlaybackId.trim() ||
      body.readbackPlaybackId.length > 500 ||
      typeof body.mediaEpoch !== "number" ||
      !Number.isSafeInteger(body.mediaEpoch) ||
      body.mediaEpoch < 0
    ) {
      throw new ApiRequestError(
        400,
        "VOICE_INVALID_RECORDING_CONFIRMATION",
        "Invalid recording confirmation binding.",
      );
    }
    const evidence = this.requireVoiceApplicationDependency(
      this.voiceEvidenceService,
      "voiceEvidenceService",
    );
    const receipt = await evidence.resolveRecordingConfirmation(
      credential,
      {
        scope: scope.data,
        snapshotHash: body.snapshotHash,
        readbackPlaybackId: body.readbackPlaybackId,
        mediaEpoch: body.mediaEpoch,
      },
      manifest?.data,
    );
    return toApiSuccessEnvelope({ receipt }, requestId);
  }

  private async requirePbxRecordingWorkload(
    sessionId: string,
    identity: BootstrapRequestIdentity | null,
    sessionCapability: string,
  ) {
    const principalId = identity?.principalId ?? identity?.actorId;
    if (
      identity?.actorType !== "system" ||
      !principalId ||
      !identity.scopes?.includes("voice:capability:issue")
    ) {
      throw new ApiRequestError(
        403,
        "VOICE_PBX_EVIDENCE_WORKLOAD_REQUIRED",
        "PBX recording evidence requires an authenticated recorder workload.",
      );
    }
    const guard = this.requireVoiceApplicationDependency(
      this.voiceCapabilityGuard,
      "voiceCapabilityGuard",
    );
    const claims = await guard.authenticate({
      authorization: sessionCapability,
    });
    assertVoiceCapabilityScope(claims, "session_execute");
    if (
      claims.voiceSessionId !== sessionId ||
      claims.servicePrincipalId !== principalId
    ) {
      throw new ApiRequestError(
        403,
        "VOICE_SESSION_NOT_OWNER",
        "Recording evidence is bound to a different session or workload.",
      );
    }
    return { claims, principalId };
  }

  @Post("sessions/:sessionId/pbx-recorded-disclosure")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async recordPbxRecordedDisclosure(
    @Param("sessionId") sessionId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-drts-voice-capability") credential: string,
    @Body() body: unknown,
    @Headers("x-request-id") requestId?: string,
  ) {
    const { claims, principalId } = await this.requirePbxRecordingWorkload(
      sessionId,
      identity,
      credential,
    );
    const parsed = voicePbxRecordedDisclosureSchema.safeParse(body);
    if (!parsed.success) {
      throw new ApiRequestError(
        400,
        "VOICE_PBX_EVIDENCE_INVALID",
        "Invalid paired recording disclosure.",
      );
    }
    const input = parsed.data;
    if (
      input.startMs >= input.endMs ||
      !(
        Date.parse(input.captureStartedAt) + input.endMs <=
        Date.parse(input.playbackCompletedAt)
      )
    ) {
      throw new ApiRequestError(
        400,
        "VOICE_PBX_EVIDENCE_INVALID",
        "The disclosure is outside the PBX playback window.",
      );
    }
    const repository = this.requireVoiceApplicationDependency(
      this.voiceBookingRepository,
      "voiceBookingRepository",
    );
    const session = await repository.findSessionById(sessionId);
    const admission = this.requireVoiceApplicationDependency(
      this.voicePbxAdmissionService,
      "voicePbxAdmissionService",
    );
    if (
      !session ||
      session.providerCallId !== input.carrierChannelId ||
      session.leaseEpoch !== claims.leaseEpoch ||
      session.routeProfileVersion !== claims.routeProfileVersion ||
      session.resourceScopeId !== claims.resourceScopeId ||
      (await repository.resolvePbxRecordingLeg(
        session,
        principalId,
        input.mediaEpoch,
      )) !== input.carrierLegId ||
      !(await admission.verifyPairedRecordingDisclosure(
        claims,
        input.carrierLegId,
        input,
      ))
    ) {
      throw new ApiRequestError(
        403,
        "VOICE_PBX_EVIDENCE_NOT_ATTACHED",
        "The paired disclosure is not authorized.",
      );
    }
    const sessions = this.requireVoiceApplicationDependency(
      this.voiceSessionService,
      "voiceSessionService",
    );
    const result = await sessions.recordPbxDisclosureEvent(
      input.sessionVersion,
      {
        voiceSessionId: sessionId,
        legId: input.carrierLegId,
        source: PBX_RECORDING_EVIDENCE_SOURCE,
        providerAccountId: session.providerAccountId,
        sourceEventId: `asterisk-recording-disclosure:${input.markerId}`,
        occurredAt: input.playbackCompletedAt,
        sequence: input.controlSequence + 1,
        mediaEpoch: input.mediaEpoch,
        leaseEpoch: claims.leaseEpoch,
        eventType: "recording_disclosure_completed",
        payload: {
          captureId: input.captureId,
          captureStartedAt: input.captureStartedAt,
          audioSha256: input.audioSha256,
          disclosureTextVersion: input.disclosureTextVersion,
          consentSourceEventId: input.consentSourceEventId,
          asteriskId: input.asteriskId,
          playbackMarkerId: input.markerId,
          completionSource: "provider_playback",
          outcome: "completed",
          recordingWindow: {
            startMs: input.startMs,
            endMs: input.endMs,
            timingSource: "provider",
            timingPrecision: "exact",
          },
        },
      },
    );
    return toApiSuccessEnvelope(result, requestId);
  }

  @Post("sessions/:sessionId/pbx-booking-readback-evidence")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async recordPbxBookingReadback(
    @Param("sessionId") sessionId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-drts-voice-capability") credential: string,
    @Body() body: unknown,
    @Headers("x-request-id") requestId?: string,
  ) {
    const { claims, principalId } = await this.requirePbxRecordingWorkload(
      sessionId,
      identity,
      credential,
    );
    const parsed = voicePbxBookingReadbackEvidenceSchema.safeParse(body);
    if (!parsed.success) {
      throw new ApiRequestError(
        400,
        "VOICE_PBX_EVIDENCE_INVALID",
        "Invalid PBX booking readback.",
      );
    }
    const input = parsed.data;
    const origin = Date.parse(input.captureStartedAt);
    const completion = Date.parse(input.playbackCompletedAt);
    const answerAt = Date.parse(input.answer.occurredAt);
    if (
      input.readbackStartMs >= input.readbackEndMs ||
      origin + input.readbackEndMs > completion ||
      !(answerAt - input.answer.durationMs > completion) ||
      answerAt - origin !== input.recordedThroughMs
    ) {
      throw new ApiRequestError(
        400,
        "VOICE_PBX_EVIDENCE_INVALID",
        "PBX playback and answer timing is inconsistent.",
      );
    }
    const repository = this.requireVoiceApplicationDependency(
      this.voiceBookingRepository,
      "voiceBookingRepository",
    );
    const session = await repository.findSessionById(sessionId);
    const confirmation = await repository.findConfirmationById(
      input.confirmationId,
    );
    const plan = confirmation?.evidence as Record<string, unknown> | undefined;
    if (
      !session ||
      session.providerCallId !== input.carrierChannelId ||
      session.leaseEpoch !== claims.leaseEpoch ||
      session.routeProfileVersion !== claims.routeProfileVersion ||
      session.resourceScopeId !== claims.resourceScopeId ||
      !confirmation ||
      confirmation.voiceSessionId !== sessionId ||
      confirmation.state !== "readback_playing" ||
      confirmation.leaseEpoch !== claims.leaseEpoch ||
      confirmation.mediaEpoch !== input.mediaEpoch ||
      confirmation.controlSequence !== input.controlSequence ||
      confirmation.inputEpoch !== input.inputEpoch ||
      confirmation.snapshotHash !== input.snapshotHash ||
      confirmation.readbackPlaybackId !== input.readbackPlaybackId ||
      plan?.sessionVersion !== input.sessionVersion ||
      plan.readbackScriptHash !== input.readbackScriptHash ||
      typeof plan.preparedAt !== "string" ||
      !(origin + input.readbackStartMs >= Date.parse(plan.preparedAt)) ||
      !(answerAt <= Date.parse(confirmation.expiresAt)) ||
      !(Date.parse(confirmation.expiresAt) > Date.now()) ||
      (await repository.resolvePbxRecordingLeg(
        session,
        principalId,
        input.mediaEpoch,
      )) !== input.carrierLegId
    ) {
      throw new ApiRequestError(
        409,
        "VOICE_PBX_EVIDENCE_NOT_ATTACHED",
        "The current PBX readback is unavailable.",
      );
    }
    const bound = {
      voiceSessionId: sessionId,
      legId: input.carrierLegId,
      source: PBX_RECORDING_EVIDENCE_SOURCE,
      providerAccountId: session.providerAccountId,
      leaseEpoch: claims.leaseEpoch,
      mediaEpoch: input.mediaEpoch,
    };
    const sessions = this.requireVoiceApplicationDependency(
      this.voiceSessionService,
      "voiceSessionService",
    );
    const result = await sessions.recordPbxReadbackEvents(input, [
      {
        ...bound,
        sourceEventId: `asterisk-booking-readback:${input.markerId}`,
        occurredAt: input.playbackCompletedAt,
        sequence: input.controlSequence + 1,
        eventType: "playback_completed",
        payload: {
          readbackPlaybackId: input.readbackPlaybackId,
          readbackScriptHash: input.readbackScriptHash,
          audioVersion: input.audioSha256,
          captureId: input.captureId,
          captureStartedAt: input.captureStartedAt,
          asteriskId: input.asteriskId,
          playbackMarkerId: input.markerId,
          completionSource: "provider_playback",
          outcome: "completed",
          recordingWindow: {
            startMs: input.readbackStartMs,
            endMs: input.readbackEndMs,
            timingSource: "provider",
            timingPrecision: "exact",
          },
        },
      },
      {
        ...bound,
        sourceEventId: input.answer.sourceEventId,
        occurredAt: input.answer.occurredAt,
        sequence: input.controlSequence + 2,
        eventType: "dtmf",
        payload: {
          readbackPlaybackId: input.readbackPlaybackId,
          snapshotHash: input.snapshotHash,
          digit: input.answer.digit,
          durationMs: input.answer.durationMs,
          captureId: input.captureId,
          recordedThroughMs: input.recordedThroughMs,
          expectedDigit: "1",
          timingSource: "provider",
          replay: false,
        },
      },
    ]);
    return toApiSuccessEnvelope(result, requestId);
  }

  @Post("sessions/:sessionId/pbx-booking-confirmations")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async acceptPbxBookingConfirmation(
    @Param("sessionId") sessionId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-drts-voice-capability") sessionCapability: string,
    @Body() body: { confirmationId?: unknown; checkpointId?: unknown } | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    await this.requirePbxRecordingWorkload(
      sessionId,
      identity,
      sessionCapability,
    );
    const { confirmationId, checkpointId } = body ?? {};
    const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
    if (
      typeof confirmationId !== "string" ||
      !uuid.test(confirmationId) ||
      typeof checkpointId !== "string" ||
      !uuid.test(checkpointId)
    ) {
      throw new ApiRequestError(
        400,
        "VOICE_INVALID_RECORDING_CONFIRMATION",
        "Confirmation and verified checkpoint IDs are required.",
      );
    }
    const confirmation = this.requireVoiceApplicationDependency(
      this.voiceConfirmationService,
      "voiceConfirmationService",
    );
    try {
      const accepted = await confirmation.acceptRegisteredPbxCheckpoint(
        sessionCapability,
        sessionId,
        { confirmationId, checkpointId },
      );
      return toApiSuccessEnvelope(accepted, requestId);
    } catch (error) {
      if (!(error instanceof CheckpointJournalError)) throw error;
      throw new ApiRequestError(
        409,
        error.code,
        "Recording checkpoint could not be verified.",
      );
    }
  }

  @Post("sessions/:sessionId/pbx-booking-commands")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async submitPbxBookingCommand(
    @Param("sessionId") sessionId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-drts-voice-capability") sessionCapability: string,
    @Body() body: { confirmationId?: unknown } | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const { claims } = await this.requirePbxRecordingWorkload(
      sessionId,
      identity,
      sessionCapability,
    );
    const confirmationId = body?.confirmationId;
    if (
      typeof confirmationId !== "string" ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(confirmationId)
    ) {
      throw new ApiRequestError(
        400,
        "VOICE_INVALID_RECORDING_CONFIRMATION",
        "A confirmation ID is required.",
      );
    }
    const repository = this.requireVoiceApplicationDependency(
      this.voiceBookingRepository,
      "voiceBookingRepository",
    );
    const session = await repository.findSessionById(sessionId);
    const confirmation = await repository.findConfirmationById(confirmationId);
    if (
      !session ||
      confirmation?.voiceSessionId !== sessionId ||
      session.leaseEpoch !== claims.leaseEpoch
    ) {
      throw new ApiRequestError(
        409,
        "VOICE_CONFIRMATION_REQUIRED",
        "A current booking confirmation is required.",
      );
    }
    const commands = this.requireVoiceApplicationDependency(
      this.voiceBookingCommandService,
      "voiceBookingCommandService",
    );
    const receipt = await commands.accept(sessionCapability, {
      voiceSessionId: sessionId,
      intentId: confirmation.intentId,
      confirmationId,
      snapshotHash: confirmation.snapshotHash,
      draftVersion: confirmation.draftVersion,
      sessionVersion: session.sessionVersion,
      inputEpoch: confirmation.inputEpoch,
      leaseEpoch: claims.leaseEpoch,
      controlCutoff: {
        mediaEpoch: confirmation.mediaEpoch,
        controlSequence: confirmation.controlSequence,
      },
    });
    return toApiSuccessEnvelope({ receipt }, requestId);
  }

  @Get([
    "sessions/:sessionId/pbx-booking-receipt",
    "sessions/:sessionId/pbx-booking-receipts/:confirmationId",
  ])
  @OpenRoute()
  @VoiceCapabilityRoute()
  @Throttle(VOICE_CAPABILITY_ROUTE_RATE_LIMIT)
  async readPbxBookingReceipt(
    @Param("sessionId") sessionId: string,
    @Param("confirmationId") confirmationId: string | undefined,
    @Headers("authorization") credential: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const token =
      typeof credential === "string" &&
      /^Bearer\s+(\S+)$/i.exec(credential.trim())?.[1];
    if (!token) {
      throw new ApiRequestError(
        401,
        "VOICE_INVALID_PROOF",
        "A voice capability is required.",
      );
    }
    const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
    if (
      !uuid.test(sessionId) ||
      (confirmationId !== undefined && !uuid.test(confirmationId))
    ) {
      throw new ApiRequestError(
        400,
        "VOICE_INVALID_BOOKING_RECEIPT",
        "Invalid session or confirmation ID.",
      );
    }
    const capability = this.requireVoiceApplicationDependency(
      this.voiceCapabilityService,
      "voiceCapabilityService",
    );
    const claims = capability.verify(token);
    if (claims.voiceSessionId !== sessionId) {
      throw new ApiRequestError(
        403,
        "VOICE_SESSION_NOT_OWNER",
        "The voice capability is bound to another session.",
      );
    }
    if (!claims.scopes.includes("order_read_bound"))
      assertVoiceCapabilityScope(claims, "session_execute");
    const repository = this.requireVoiceApplicationDependency(
      this.voiceBookingRepository,
      "voiceBookingRepository",
    );
    if (confirmationId === undefined) {
      assertVoiceCapabilityScope(claims, "order_read_bound");
    }
    // Both aliases must fence a superseded reader before any receipt lookup,
    // including a retry for a specific confirmation after a lost response.
    const session = await repository.findSessionById(sessionId);
    if (
      !session ||
      session.resourceScopeId !== claims.resourceScopeId ||
      session.routeProfileVersion !== claims.routeProfileVersion ||
      session.leaseEpoch !== claims.leaseEpoch ||
      (confirmationId === undefined &&
        (session.controlOwner !== "ai" || session.dialogState === "closed"))
    ) {
      throw new ApiRequestError(
        403,
        "VOICE_SCOPE_FORBIDDEN",
        "The current booking receipt is unavailable.",
      );
    }
    if (confirmationId === undefined) {
      const commands = this.requireVoiceApplicationDependency(
        this.voiceBookingCommandService,
        "voiceBookingCommandService",
      );
      const intents = await repository.listSessionIntents(sessionId);
      const createIntents = intents.filter(
        (item) => item.action === "create_owned_order",
      );
      const receipts = [];
      for (const intent of createIntents) {
        const found = await commands.query(
          credential,
          sessionId,
          intent.intentId,
        );
        if (found) receipts.push(found);
      }
      const receipt = receipts.at(-1) ?? null;
      return toApiSuccessEnvelope({ receipt, receipts }, requestId);
    }
    const confirmation = await repository.findConfirmationById(confirmationId);
    if (confirmation?.voiceSessionId !== sessionId) {
      return toApiSuccessEnvelope({ receipt: null }, requestId);
    }
    const commands = this.requireVoiceApplicationDependency(
      this.voiceBookingCommandService,
      "voiceBookingCommandService",
    );
    const receipt = await commands.query(
      credential,
      sessionId,
      confirmation.intentId,
    );
    return toApiSuccessEnvelope(
      {
        receipt:
          receipt?.payloadHash === voiceCommandPayloadHash(confirmation)
            ? receipt
            : null,
      },
      requestId,
    );
  }

  @Post("sessions/:sessionId/pbx-recording-events")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async recordPbxRecordingEvidence(
    @Param("sessionId") sessionId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-drts-voice-capability") sessionCapability: string,
    @Body()
    body: {
      sourceEventId: string;
      occurredAt: string;
      sequence: number;
      mediaEpoch: number;
      eventType: string;
      payload?: unknown;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    const command = structuredClone(body);
    const { claims, principalId } = await this.requirePbxRecordingWorkload(
      sessionId,
      identity,
      sessionCapability,
    );
    if (
      typeof command?.sourceEventId !== "string" ||
      !command.sourceEventId.trim() ||
      command.sourceEventId.length > 150 ||
      command.sourceEventId.startsWith("asterisk-recording-disclosure:") ||
      command.sourceEventId.startsWith("asterisk-booking-readback:") ||
      typeof command.occurredAt !== "string" ||
      !Number.isFinite(Date.parse(command.occurredAt)) ||
      !Number.isSafeInteger(command.sequence) ||
      command.sequence < 1 ||
      !Number.isSafeInteger(command.mediaEpoch) ||
      command.mediaEpoch < 0 ||
      !PBX_RECORDING_EVIDENCE_TYPES.has(command.eventType)
    ) {
      throw new ApiRequestError(
        400,
        "VOICE_PBX_EVIDENCE_INVALID",
        "Invalid PBX recording evidence event.",
      );
    }
    const repository = this.requireVoiceApplicationDependency(
      this.voiceBookingRepository,
      "voiceBookingRepository",
    );
    const session = await repository.findSessionById(sessionId);
    const legId =
      session &&
      session.leaseEpoch === claims.leaseEpoch &&
      session.resourceScopeId === claims.resourceScopeId &&
      session.routeProfileVersion === claims.routeProfileVersion
        ? isPbxRecordingConsentEvent(command.eventType)
          ? await repository.findCurrentPbxCarrierLeg(
              session,
              command.mediaEpoch,
            )
          : await repository.resolvePbxRecordingLeg(
              session,
              principalId,
              command.mediaEpoch,
            )
        : null;
    if (!session || !legId) {
      throw new ApiRequestError(
        403,
        "VOICE_PBX_EVIDENCE_NOT_ATTACHED",
        "The current carrier leg has no authorized recording attachment.",
      );
    }
    const sessions = this.requireVoiceApplicationDependency(
      this.voiceSessionService,
      "voiceSessionService",
    );
    const result = await sessions.recordControlEvent({
      voiceSessionId: sessionId,
      legId,
      source: PBX_RECORDING_EVIDENCE_SOURCE,
      providerAccountId: session.providerAccountId,
      sourceEventId: command.sourceEventId,
      occurredAt: command.occurredAt,
      sequence: command.sequence,
      mediaEpoch: command.mediaEpoch,
      leaseEpoch: claims.leaseEpoch,
      eventType: command.eventType,
      payload: command.payload,
    });
    if (
      command.eventType === PBX_RECORDING_CONSENT &&
      !result.gap &&
      result.appliedThroughSequence >= command.sequence
    ) {
      const admission = this.requireVoiceApplicationDependency(
        this.voicePbxAdmissionService,
        "voicePbxAdmissionService",
      );
      const recordingAuthorityToken = await admission.issueRecordingAuthority(
        claims,
        legId,
        command.mediaEpoch,
        command.sourceEventId,
      );
      if (recordingAuthorityToken) {
        return toApiSuccessEnvelope(
          { ...result, recordingAuthorityToken },
          requestId,
        );
      }
    }
    return toApiSuccessEnvelope(result, requestId);
  }

  /**
   * Backs `VoiceCallTurnCoordinator.executeTools`'s (apps/voice-media-worker)
   * real tool outcomes through the actual `VoiceToolGatewayService.execute`
   * repair anchor (Codex reopen round 5/6, R4; generalized beyond
   * `request_handoff` to `resolve_location`/`get_bound_booking_status` by
   * AUDIT-VOICE-APPLICATION-REGRESSION-20261018's `VoiceDomainToolPorts`)
   * instead of leaving it an unconsumed interface. `headers` is
   * forwarded as-is to the gateway, which re-authenticates the capability
   * itself (`this.guard.authenticate`) on every proposal, immediately
   * before and after calling the domain port -- this route performs no
   * authorization decision of its own.
   */
  /**
   * VOICE-LLM-REDESIGN-20261207: Single AI tool execution gateway for the 19-tool
   * continuous voice agent contract. Replaces legacy `/handoffs` output dispatch;
   * server synthesizes TrustedExecutionContext from capability token claims and
   * verified session state.
   */
  @Post("sessions/:sessionId/tool-executions")
  @OpenRoute()
  @VoiceCapabilityRoute()
  @Throttle(VOICE_CAPABILITY_ROUTE_RATE_LIMIT)
  async executeToolCall(
    @Param("sessionId") sessionId: string,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Body() body: unknown,
    @Headers("x-request-id") requestId?: string,
    @Req() request?: ToolExecutionHttpRequestLike,
    @Res({ passthrough: true }) response?: ToolExecutionHttpResponseLike,
  ) {
    const voiceCapabilityGuard = this.requireVoiceApplicationDependency(
      this.voiceCapabilityGuard,
      "voiceCapabilityGuard",
    );
    const voiceBookingRepository = this.requireVoiceApplicationDependency(
      this.voiceBookingRepository,
      "voiceBookingRepository",
    );
    const voiceBookingAuthorizationService =
      this.requireVoiceApplicationDependency(
        this.voiceBookingAuthorizationService,
        "voiceBookingAuthorizationService",
      );
    const voiceHandoffService = this.requireVoiceApplicationDependency(
      this.voiceHandoffService,
      "voiceHandoffService",
    );
    const deadlineMs = Math.min(
      DEFAULT_TOOL_TURN_TIMEOUT_MS,
      MAX_TOOL_TURN_TIMEOUT_MS,
    );
    const { signal, cleanup } = createToolExecutionLifecycleSignal(
      deadlineMs + 1_000,
      request,
      response,
    );
    try {
      if (signal.aborted) {
        throw new Error("voice_aborted");
      }
      const claims = await voiceCapabilityGuard.authenticate(headers);
      if (claims.voiceSessionId !== sessionId) {
        throw new ApiRequestError(
          403,
          "VOICE_SESSION_NOT_OWNER",
          "Voice capability is bound to a different session id.",
        );
      }
      if (signal.aborted) {
        throw new Error("voice_aborted");
      }
      const gateway = new VoiceToolGatewayService(
        voiceCapabilityGuard,
        voiceBookingRepository,
        voiceBookingAuthorizationService,
        new VoiceDomainToolPorts(
          new VoiceHandoffToolPorts(
            voiceBookingRepository,
            voiceHandoffService,
          ),
          this.geoService,
          this.voiceDispatchProjectionService,
          this.voiceSessionService &&
            this.voiceContactService &&
            this.voiceBookingDraftService &&
            this.voiceConfirmationService
            ? {
                sessions: this.voiceSessionService,
                ...(this.voiceSessionRepository
                  ? { sessionRepository: this.voiceSessionRepository }
                  : {}),
                contacts: this.voiceContactService,
                repository: voiceBookingRepository,
                drafts: this.voiceBookingDraftService,
                confirmation: this.voiceConfirmationService,
                credential: String(headers.authorization ?? ""),
                ...(this.voiceBookingCommandService
                  ? { commands: this.voiceBookingCommandService }
                  : {}),
              }
            : undefined,
          // SD §4.1(5): phone-wide pickup history has no order or tenant
          // scope. Ranking before the top-three cutoff exposes addresses
          // in questions. Use only this call's location clues.
          undefined,
          this.passengerKnowledgeRetrievalService && this.voicePolicyService
            ? {
                retrieval: this.passengerKnowledgeRetrievalService,
                policy: this.voicePolicyService,
              }
            : undefined,
          {
            ...(this.voiceLocationService
              ? { locationService: this.voiceLocationService }
              : {}),
            ...(this.ownedMobilityService
              ? { ownedMobility: this.ownedMobilityService }
              : {}),
            ...(this.complaintService
              ? { complaints: this.complaintService }
              : {}),
            ...(this.paymentRefundService
              ? { paymentRefund: this.paymentRefundService }
              : {}),
            ...(this.passengerOtpService
              ? { otp: this.passengerOtpService }
              : {}),
            ...(this.voiceCallbackService
              ? { callbacks: this.voiceCallbackService }
              : {}),
            ...(this.serviceProducts ? { products: this.serviceProducts } : {}),
            ...(this.vehicleEligibilityService
              ? { vehicleEligibility: this.vehicleEligibilityService }
              : {}),
            ...(this.ownedMobilityRepository
              ? { ownedMobilityRepository: this.ownedMobilityRepository }
              : {}),
            ...(this.vehicleMatrix
              ? { vehicleMatrix: this.vehicleMatrix }
              : {}),
            ...(this.maskedCallPort
              ? { maskedCallPort: this.maskedCallPort }
              : {}),
            handoffService: voiceHandoffService,
          },
        ),
        {
          headers,
          deadline: Date.now() + deadlineMs,
          signal,
        },
      );
      const result = await gateway.executeToolCall(body);
      return toApiSuccessEnvelope(result, requestId);
    } catch (error) {
      // Expected once the caller has hung up, so say it. A plain Error becomes
      // a 500 without a reason, like any fault of the server.
      if (error instanceof Error && error.message === "voice_session_not_owner")
        throw new ApiRequestError(
          409,
          "VOICE_SESSION_NOT_OWNER",
          "voice_session_not_owner: this call has ended or has another owner.",
        );
      throw error;
    } finally {
      cleanup();
    }
  }

  /**
   * Arms the active `readback_playing` confirmation slot once authoritative
   * readback audio playback completes uninterrupted on the carrier/native leg.
   */
  @Post("sessions/:sessionId/confirmations/:confirmationId/readback-completed")
  @OpenRoute()
  @VoiceCapabilityRoute()
  @Throttle(VOICE_CAPABILITY_ROUTE_RATE_LIMIT)
  async markConfirmationReadbackCompleted(
    @Param("sessionId") sessionId: string,
    @Param("confirmationId") confirmationId: string,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Body()
    body: {
      playbackSequence?: unknown;
      playbackGeneration?: unknown;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    const voiceCapabilityGuard = this.requireVoiceApplicationDependency(
      this.voiceCapabilityGuard,
      "voiceCapabilityGuard",
    );
    const confirmationService = this.requireVoiceApplicationDependency(
      this.voiceConfirmationService,
      "voiceConfirmationService",
    );
    const claims = await voiceCapabilityGuard.authenticate(headers);
    if (claims.voiceSessionId !== sessionId) {
      throw new ApiRequestError(
        403,
        "VOICE_SESSION_NOT_OWNER",
        "Voice capability is bound to a different session id.",
      );
    }
    assertVoiceCapabilityScope(claims, "session_execute");

    const trimmedConfirmationId = confirmationId?.trim();
    const playbackSequence = body?.playbackSequence;
    const playbackGeneration = body?.playbackGeneration;
    if (
      !trimmedConfirmationId ||
      typeof playbackSequence !== "number" ||
      !Number.isSafeInteger(playbackSequence) ||
      playbackSequence < 0 ||
      typeof playbackGeneration !== "number" ||
      !Number.isSafeInteger(playbackGeneration) ||
      playbackGeneration < 1
    ) {
      throw new ApiRequestError(
        400,
        "VOICE_CONFIRMATION_READBACK_INVALID",
        "confirmationId, non-negative playbackSequence, and positive playbackGeneration are required.",
      );
    }

    const armed = await confirmationService.markProposalReadbackCompleted({
      voiceSessionId: sessionId,
      confirmationId: trimmedConfirmationId,
      playbackSequence,
      playbackGeneration,
    });
    return toApiSuccessEnvelope(
      {
        armed,
        confirmationId: trimmedConfirmationId,
        playbackSequence,
        playbackGeneration,
      },
      requestId,
    );
  }

  /**
   * Transfers AI-session waiting handoff ownership to PBX coordinator right before
   * physical bridge creation; fences further AI bookings/cancellations safely while
   * keeping queue waiting state interruptible prior to this transition.
   */
  @Post("sessions/:sessionId/handoffs/:handoffId/pbx-takeover")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async beginPbxHandoffTakeover(
    @Param("sessionId") sessionId: string,
    @Param("handoffId") handoffId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-drts-voice-capability") sessionCapability: string,
    @Body() body: { agentId: string },
    @Headers("x-request-id") requestId?: string,
  ) {
    const claims = await this.authenticatePbxHandoffWorkload(
      sessionId,
      identity,
      sessionCapability,
    );
    const service = this.requireVoiceApplicationDependency(
      this.voiceHandoffService,
      "voiceHandoffService",
    );
    if (!body?.agentId?.trim()) {
      throw new ApiRequestError(
        400,
        "VOICE_HANDOFF_AGENT_REQUIRED",
        "agentId is required for PBX takeover.",
      );
    }
    const receipt = await service.beginTakeover({
      voiceSessionId: sessionId,
      handoffRef: handoffId,
      agentId: body.agentId.trim(),
      expectedLeaseEpoch: claims.leaseEpoch,
    });
    return toApiSuccessEnvelope(receipt, requestId);
  }

  /**
   * Records carrier-side two-way media activation acknowledgment before operator
   * bridge status transitions to connected.
   */
  @Post("sessions/:sessionId/handoffs/:handoffId/pbx-media-ack")
  @RequireRealms("system")
  @RequireScopes("voice:capability:issue")
  async recordPbxMediaAck(
    @Param("sessionId") sessionId: string,
    @Param("handoffId") handoffId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-drts-voice-capability") sessionCapability: string,
    @Body() body: { mediaAckVersion: number },
    @Headers("x-request-id") requestId?: string,
  ) {
    const claims = await this.authenticatePbxHandoffWorkload(
      sessionId,
      identity,
      sessionCapability,
    );
    const service = this.requireVoiceApplicationDependency(
      this.voiceHandoffService,
      "voiceHandoffService",
    );
    if (
      !Number.isSafeInteger(body?.mediaAckVersion) ||
      body.mediaAckVersion < 1
    ) {
      throw new ApiRequestError(
        400,
        "VOICE_MEDIA_ACK_INVALID",
        "mediaAckVersion must be a positive integer.",
      );
    }
    const receipt = await service.recordMediaActivationAck({
      voiceSessionId: sessionId,
      handoffRef: handoffId,
      expectedLeaseEpoch: claims.leaseEpoch,
      mediaAckVersion: body.mediaAckVersion,
    });
    return toApiSuccessEnvelope(receipt, requestId);
  }

  /**
   * AUDIT-VOICE-APPLICATION-WIRING-20261003 R4: persists this turn's
   * versioned, encrypted dialogue-content snapshot --
   * `VoiceSessionService.persistDialogueSnapshot`'s own doc and
   * `infra/migrations/V0106__voice_dialogue_snapshot.sql` have the full
   * fencing/encryption/retention contract. Authenticated identically to
   * `resolveInput`/`events` above; `resourceScopeId`/`routeProfileVersion`/
   * `leaseEpoch` are always the capability's own bound values -- never
   * caller-supplied body fields -- so a snapshot can never be recorded
   * against a scope/route/lease this capability does not actually hold.
   */
  @Post("sessions/:sessionId/dialogue-snapshot")
  @OpenRoute()
  @VoiceCapabilityRoute()
  @Throttle(VOICE_CAPABILITY_ROUTE_RATE_LIMIT)
  async persistDialogueSnapshot(
    @Param("sessionId") sessionId: string,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Body()
    body: {
      expectedSessionVersion: number;
      inputEpoch: number;
      mediaEpoch: number;
      turnId: string;
      content: unknown;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    const voiceCapabilityGuard = this.requireVoiceApplicationDependency(
      this.voiceCapabilityGuard,
      "voiceCapabilityGuard",
    );
    const voiceSessionService = this.requireVoiceApplicationDependency(
      this.voiceSessionService,
      "voiceSessionService",
    );
    const claims = await voiceCapabilityGuard.authenticate(headers);
    if (claims.voiceSessionId !== sessionId) {
      throw new ApiRequestError(
        403,
        "VOICE_SESSION_NOT_OWNER",
        "Voice capability is bound to a different session id.",
      );
    }
    assertVoiceCapabilityScope(claims, "session_execute");
    const result = await voiceSessionService.persistDialogueSnapshot({
      voiceSessionId: sessionId,
      expectedSessionVersion: body.expectedSessionVersion,
      expectedLeaseEpoch: claims.leaseEpoch,
      expectedResourceScopeId: claims.resourceScopeId,
      expectedRouteProfileVersion: claims.routeProfileVersion,
      inputEpoch: body.inputEpoch,
      mediaEpoch: body.mediaEpoch,
      turnId: body.turnId,
      content: body.content,
    });
    return toApiSuccessEnvelope(result, requestId);
  }

  /**
   * AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-persist late-acceptance
   * fence -- `VoiceSessionService.resolveDialogueSnapshotOutcome`'s own
   * doc has the full atomic-adjudication contract. Same
   * `session_execute`-scoped capability boundary as `persistDialogueSnapshot`
   * above, but deliberately does not require `expectedSessionVersion` to
   * still be the session's current revision -- that is exactly the case
   * this call exists to adjudicate.
   *
   * Correction (Codex reopen, canonical 2026-10-04T00:26:49Z, "no under-lock
   * capability authority checks or upper bound against the current session
   * version exist"): this route used to forward only the caller's own body
   * identifiers, never the authenticated capability's own
   * `resourceScopeId`/`routeProfileVersion`/`leaseEpoch` -- unlike every
   * other mutating route here (`resolveInput`, `events`,
   * `persistDialogueSnapshot`), which always passes those through as the
   * authoritative values a caller cannot override via its own request body.
   * `VoiceSessionService.resolveDialogueSnapshotOutcome` re-verifies these
   * under the SAME row lock it reads the session with, so a capability
   * whose authority has since moved on (a new lease/handoff) can no longer
   * silently raise/read the fence as if it still held the session.
   */
  @Post("sessions/:sessionId/dialogue-snapshot/resolve")
  @OpenRoute()
  @VoiceCapabilityRoute()
  @Throttle(VOICE_CAPABILITY_ROUTE_RATE_LIMIT)
  async resolveDialogueSnapshotOutcome(
    @Param("sessionId") sessionId: string,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Body()
    body: {
      expectedSessionVersion: number;
      inputEpoch: number;
      mediaEpoch: number;
      turnId: string;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    const voiceCapabilityGuard = this.requireVoiceApplicationDependency(
      this.voiceCapabilityGuard,
      "voiceCapabilityGuard",
    );
    const voiceSessionService = this.requireVoiceApplicationDependency(
      this.voiceSessionService,
      "voiceSessionService",
    );
    const claims = await voiceCapabilityGuard.authenticate(headers);
    if (claims.voiceSessionId !== sessionId) {
      throw new ApiRequestError(
        403,
        "VOICE_SESSION_NOT_OWNER",
        "Voice capability is bound to a different session id.",
      );
    }
    assertVoiceCapabilityScope(claims, "session_execute");
    const result = await voiceSessionService.resolveDialogueSnapshotOutcome({
      voiceSessionId: sessionId,
      expectedSessionVersion: body.expectedSessionVersion,
      expectedLeaseEpoch: claims.leaseEpoch,
      expectedResourceScopeId: claims.resourceScopeId,
      expectedRouteProfileVersion: claims.routeProfileVersion,
      inputEpoch: body.inputEpoch,
      mediaEpoch: body.mediaEpoch,
      turnId: body.turnId,
    });
    return toApiSuccessEnvelope(result, requestId);
  }

  /**
   * Restoration read `VoiceCallTurnCoordinator.attach` (worker side) uses to
   * seed a bound attachment's dialogue state and
   * `VoiceSessionBinding.sessionVersion` from authoritative truth instead of
   * starting fresh/blank -- see
   * `VoiceSessionService.getDialogueSnapshotRestoration`'s own doc. Same
   * capability/scope boundary as every other session route above.
   */
  @Get("sessions/:sessionId/dialogue-snapshot")
  @OpenRoute()
  @VoiceCapabilityRoute()
  @Throttle(VOICE_CAPABILITY_ROUTE_RATE_LIMIT)
  async getDialogueSnapshot(
    @Param("sessionId") sessionId: string,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Headers("x-request-id") requestId?: string,
  ) {
    const voiceCapabilityGuard = this.requireVoiceApplicationDependency(
      this.voiceCapabilityGuard,
      "voiceCapabilityGuard",
    );
    const voiceSessionService = this.requireVoiceApplicationDependency(
      this.voiceSessionService,
      "voiceSessionService",
    );
    const claims = await voiceCapabilityGuard.authenticate(headers);
    if (claims.voiceSessionId !== sessionId) {
      throw new ApiRequestError(
        403,
        "VOICE_SESSION_NOT_OWNER",
        "Voice capability is bound to a different session id.",
      );
    }
    assertVoiceCapabilityScope(claims, "session_execute");
    const result =
      await voiceSessionService.getDialogueSnapshotRestoration(sessionId);
    return toApiSuccessEnvelope(result, requestId);
  }
}
