import {
  Body,
  Controller,
  Get,
  Headers,
  Optional,
  Param,
  Post,
  Query,
} from "@nestjs/common";
import {
  VoiceCapabilityScopeSchema,
  VoiceContactCorrectionSchema,
  voiceRecordingManifestRefSchema,
  voiceRecordingScopeSchema,
  type VoiceCapabilityScope,
} from "@drts/contracts";

import {
  ApiRequestError,
  toApiSuccessEnvelope,
} from "../../common/api-envelope";
import {
  OpenRoute,
  RequireRealms,
  RequireScopes,
  CurrentIdentity,
} from "../../common/auth";
import type { BootstrapRequestIdentity } from "../../common/auth";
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
  VoiceSessionService,
  type InputResolution,
} from "./voice-session.service";
import { VoiceBookingRepository } from "./voice-booking.repository";
import { VoiceBookingAuthorizationService } from "./voice-booking-authorization.service";
import {
  VoicePbxAdmissionService,
  type VoicePbxCallAuthorityOperation,
} from "./voice-pbx-admission.service";
import {
  handOffOnKeypress,
  isHumanHandoffKeypress,
} from "./voice-dtmf-handoff";
import { VoiceHandoffService } from "./voice-handoff.service";
import { VoiceToolGatewayService } from "./voice-tool-gateway.service";
import { VoiceHandoffOnlyToolPorts } from "./voice-handoff-tool-ports";
import { VoiceBookingDraftService } from "./voice-booking-draft.service";
import { VoiceConfirmationService } from "./voice-confirmation.service";
import { VoiceContactService } from "./voice-contact.service";
import { VoiceSessionRepository } from "./voice-session.repository";
import {
  VoiceDomainToolPorts,
  type VoicePickupHints,
} from "./voice-domain-tool-ports";
import { CallcenterFrequentPlacesService } from "../callcenter-assist/frequent-places.service";
import { GeoService } from "../geo/geo.service";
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

@Controller("callcenter/voice")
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
    @Optional()
    private readonly frequentPlaces?: CallcenterFrequentPlacesService,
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
  ) {}

  /** CALLCENTER-AI-ASSIST-20261111: frequent pickups of the call's asserted
   * caller ID, used only to order address candidates. */
  private pickupHints(): VoicePickupHints | undefined {
    const places = this.frequentPlaces;
    const sessions = this.voiceSessionRepository;
    if (!places || !sessions) return undefined;
    return async (voiceSessionId) =>
      places.forPhoneBestEffort(
        await sessions.findAssertedCallerPhone(voiceSessionId),
      );
  }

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
  listRateCards(@Headers("x-request-id") requestId?: string) {
    const cards = this.voiceUsageService.listRateCards();
    return toApiSuccessEnvelope({ items: cards }, requestId);
  }

  @Post("usage/reconcile")
  @RequireRealms("ops", "platform")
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
    body: { providerAccountId: string; dnis: string; providerCallId: string },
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
      const checkpoint = await evidence.checkpoint(credential, {
        callId: session.callId,
        recordingId,
        manifestVersion,
        manifest: manifest.data,
      }, session);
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
  async readPbxRecordingConfirmation(
    @Headers("authorization") credential: string,
    @Body() body: {
      scope?: unknown;
      snapshotHash?: unknown;
      readbackPlaybackId?: unknown;
      mediaEpoch?: unknown;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    const scope = voiceRecordingScopeSchema.safeParse(body?.scope);
    if (
      typeof credential !== "string" ||
      !scope.success ||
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
    const receipt = await evidence.resolveRecordingConfirmation(credential, {
      scope: scope.data,
      snapshotHash: body.snapshotHash,
      readbackPlaybackId: body.readbackPlaybackId,
      mediaEpoch: body.mediaEpoch,
    });
    return toApiSuccessEnvelope({ receipt }, requestId);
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
    if (
      typeof command?.sourceEventId !== "string" ||
      !command.sourceEventId.trim() ||
      command.sourceEventId.length > 150 ||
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
    const legId = session &&
      session.leaseEpoch === claims.leaseEpoch &&
      session.resourceScopeId === claims.resourceScopeId &&
      session.routeProfileVersion === claims.routeProfileVersion
        ? isPbxRecordingConsentEvent(command.eventType)
          ? await repository.findCurrentPbxCarrierLeg(session, command.mediaEpoch)
          : await repository.resolvePbxRecordingLeg(session, principalId, command.mediaEpoch)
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
        claims, legId, command.mediaEpoch, command.sourceEventId,
      );
      if (recordingAuthorityToken) {
        return toApiSuccessEnvelope({ ...result, recordingAuthorityToken }, requestId);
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
  @Post("sessions/:sessionId/handoffs")
  @OpenRoute()
  async requestHandoff(
    @Param("sessionId") sessionId: string,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Body()
    body: {
      inputEpoch: number;
      deadlineMs?: number;
      output: unknown;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    // Defense in depth, same as `resolveInput` above: the gateway itself
    // re-authenticates the capability per-proposal regardless, but a
    // mismatched path/token pair is rejected before any proposal runs.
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
    const claims = await voiceCapabilityGuard.authenticate(headers);
    if (claims.voiceSessionId !== sessionId) {
      throw new ApiRequestError(
        403,
        "VOICE_SESSION_NOT_OWNER",
        "Voice capability is bound to a different session id.",
      );
    }
    const deadlineMs = Math.min(
      body.deadlineMs ?? DEFAULT_TOOL_TURN_TIMEOUT_MS,
      MAX_TOOL_TURN_TIMEOUT_MS,
    );
    const signal = AbortSignal.timeout(deadlineMs + 1_000);
    const gateway = new VoiceToolGatewayService(
      voiceCapabilityGuard,
      voiceBookingRepository,
      voiceBookingAuthorizationService,
      new VoiceDomainToolPorts(
        new VoiceHandoffOnlyToolPorts(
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
              contacts: this.voiceContactService,
              repository: voiceBookingRepository,
              drafts: this.voiceBookingDraftService,
              confirmation: this.voiceConfirmationService,
              credential: String(headers.authorization ?? ""),
            }
          : undefined,
        this.pickupHints(),
        this.passengerKnowledgeRetrievalService && this.voicePolicyService
          ? {
              retrieval: this.passengerKnowledgeRetrievalService,
              policy: this.voicePolicyService,
            }
          : undefined,
      ),
      {
        headers,
        inputEpoch: body.inputEpoch,
        deadline: Date.now() + deadlineMs,
        signal,
      },
    );
    const results = await gateway.execute(body.output);
    return toApiSuccessEnvelope({ results }, requestId);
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
