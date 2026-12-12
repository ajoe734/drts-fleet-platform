import { PartnerNotificationNavigationRepository } from "./partner-notification-navigation.repository";
import { PartnerUserIdentityLinkRepository } from "./partner-user-identity-link.repository";
import {
  Body,
  CanActivate,
  Controller,
  Delete,
  ExecutionContext,
  Get,
  Header,
  Headers,
  HttpStatus,
  Inject,
  Injectable,
  Optional,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  StreamableFile,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";

import type {
  AcceptTenantInvitationCommand,
  AcknowledgeOpsApprovalRequestBreachCommand,
  ApproveTenantBookingApprovalRequestCommand,
  CreatePartnerChannelEntryCommand,
  CreatePartnerIngressHandoffCommand,
  CreateReferralEmbedHandoffArtifactCommand,
  IdentityContext,
  RevokeTenantSessionCommand,
  TenantSessionInventoryRecord,
  EscalateTenantBookingApprovalRequestCommand,
  IssuePartnerIngressCredentialCommand,
  CreateTenantUserCommand,
  CreateTenantWebhookEndpointCommand,
  DeleteTenantWebhookEndpointCommand,
  DisableTenantCostCenterCommand,
  EvaluateTenantApprovalRuleCommand,
  ListOpsPendingApprovalRequestsQuery,
  TenantBookingQuotaImpactPreview,
  TenantBookingQuotaImpactQuery,
  TenantCostCenterCoverageReport,
  IssueTenantApiKeyCommand,
  IssuerContractStatusRecord,
  ListTenantBookingApprovalRequestsQuery,
  ListTenantApprovalRulesQuery,
  ListTenantCostCentersQuery,
  NudgeOpsApprovalRequestCommand,
  OpsPendingApprovalRequestRecord,
  PartnerIngressCredentialIssued,
  PartnerIngressCredentialRecord,
  PartnerChannelEntryRecord,
  PartnerEligibilityReviewQueueItem,
  PartnerEligibilityReviewResolution,
  PartnerEligibilityVerificationRecord,
  PartnerIngressHandoffSession,
  PlatformTenantModule,
  RecordReferralEmbedConsentCommand,
  ReferralEmbedHandoffArtifact,
  ReferralEmbedSession,
  RecalculateTenantSlaBookingsCommand,
  ResolvePartnerEligibilityReviewCommand,
  RevokePartnerIngressCredentialCommand,
  RotateTenantApiKeyCommand,
  SendTestWebhookCommand,
  TenantBookingApprovalRequestRecord,
  TenantDashboardSummary,
  TenantAddressExportViewRecord,
  TenantOrderListQuery,
  TenantCostCenterRecord,
  TenantCostCenterQuotaSummary,
  TenantServiceProgramRecord,
  TenantIntegrationGovernancePackage,
  TenantIntegrationReadinessItem,
  TenantIntegrationReadinessSummary,
  TenantPartnerSummary,
  TenantProgramUsageRecord,
  TenantQuotaLedgerEntry,
  TenantQuotaSummary,
  TenantApprovalEvaluationResult,
  TenantApprovalRuleRecord,
  UpdatePartnerChannelEntryCommand,
  UpdateTenantWebhookEndpointCommand,
  UpdateTenantNotificationsCommand,
  UpdateTenantRoleCommand,
  UpdateTenantSlaProfileCommand,
  TenantSlaProfileView,
  UpsertTenantAddressCommand,
  UpsertTenantApprovalRuleCommand,
  UpsertTenantCostCenterCommand,
  UpsertTenantPassengerCommand,
  UpsertTenantQuotaPolicyCommand,
  ReorderTenantApprovalRulesCommand,
  RejectTenantBookingApprovalRequestCommand,
  TenantApiKeyRecord,
  VerifyPartnerEligibilityCommand,
  ApiListData,
  ApiSuccessEnvelope,
} from "@drts/contracts";

import { toCsv } from "../../common/csv";
import {
  ApiRequestError,
  toApiListData,
  toApiSuccessEnvelope,
} from "../../common/api-envelope";
import { CurrentIdentity, OpenRoute, RequireRealms } from "../../common/auth";
import type { BootstrapRequestIdentity } from "../../common/auth";
import { IdempotencyService } from "../../common/idempotency";
import type { PassthroughResponseLike } from "../../common/idempotency-http";
import { applyIdempotentResponseHeaders } from "../../common/idempotency-http";
import { AuditNotificationService } from "../audit-notification/audit-notification.service";
import { GoogleWorkloadIdentityAdapter } from "../auth/google-workload-identity.adapter";
import { IdentityRepository } from "../identity/identity.repository";
import { NotificationDeliveryService } from "../notification-delivery/notification-delivery.service";
import {
  isJwtKeyMaterialNotConfiguredError,
  JwtAuthService,
} from "../../common/auth/jwt-auth.service";
import { verifyGoogleAssertionOrInternalKey } from "../../common/auth/internal-key.middleware";
import {
  OPEN_ROUTE_RATE_LIMIT,
  READ_HEAVY_RATE_LIMIT,
} from "../../common/throttling/rate-limit.constants";
import { BillingSettlementService } from "../billing-settlement/billing-settlement.service";
import { OwnedMobilityService } from "../owned-mobility/owned-mobility.service";
import type { ReferralStatementRecord } from "../billing-settlement/referral-statement.types";
import type {
  PartnerReferralDashboardRecord,
  PartnerReferralRevenuePeriodRecord,
  PartnerReferralUsagePeriodRecord,
} from "./partner-referral-portal.types";
import {
  TenantPartnerService,
  type UpsertReferralRevenueShareRuleCommand,
  type AcceptTenantInvitationWithPasswordCommand,
  type AcceptAgencyInvitationWithPasswordCommand,
} from "./tenant-partner.service";

type JwtExpiresIn = NonNullable<
  Extract<
    NonNullable<Parameters<JwtAuthService["sign"]>[1]>["expiresIn"],
    string
  >
>;

const PARTNER_INGRESS_HANDOFF_EXPIRES_IN: JwtExpiresIn = "15m";

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as any).then === "function"
  );
}

@Injectable()
export class TenantApiKeyAuthGuard implements CanActivate {
  constructor(
    @Inject(TenantPartnerService)
    private readonly tenantPartnerService: TenantPartnerService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<any>();
    const headers = request.headers ?? {};
    const rawKey =
      headers["x-api-key"] ||
      headers["x-tenant-api-key"] ||
      (typeof headers["authorization"] === "string" &&
      headers["authorization"].startsWith("Bearer ")
        ? headers["authorization"].slice(7).trim()
        : undefined);

    if (!rawKey) {
      throw new ApiRequestError(
        HttpStatus.UNAUTHORIZED,
        "TENANT_API_KEY_REQUIRED",
        "Tenant API key must be provided in Authorization header (Bearer tk_...) or x-api-key / x-tenant-api-key header.",
      );
    }

    const tenantId = headers["x-tenant-id"] || request.query?.tenantId;
    const resolution = await Promise.resolve(
      this.tenantPartnerService.authenticateTenantApiKey(rawKey, {
        tenantId: typeof tenantId === "string" ? tenantId : undefined,
        workload: "tenant_api_guard",
        requestId: headers["x-request-id"],
      }),
    );

    request.identity = resolution.identity;
    request.authenticatedApiKey = resolution.apiKey;
    return true;
  }
}

@Controller()
export class TenantPartnerController {
  constructor(
    @Inject(TenantPartnerService)
    private readonly tenantPartnerService: TenantPartnerService,
    @Inject(BillingSettlementService)
    private readonly billingSettlementService: BillingSettlementService,
    @Inject(OwnedMobilityService)
    private readonly ownedMobilityService: OwnedMobilityService,
    @Inject(JwtAuthService)
    private readonly jwtAuthService: JwtAuthService,
    @Inject(IdempotencyService)
    private readonly idempotencyService: IdempotencyService,
    @Optional()
    @Inject(IdentityRepository)
    private readonly identityRepository?: IdentityRepository,
    @Optional()
    @Inject(AuditNotificationService)
    private readonly auditNotificationService?: AuditNotificationService,
    @Optional()
    @Inject(PartnerUserIdentityLinkRepository)
    private readonly partnerUserIdentityLinkRepository?: PartnerUserIdentityLinkRepository,
    @Optional()
    @Inject(PartnerNotificationNavigationRepository)
    private readonly partnerNotificationNavigationRepository?: PartnerNotificationNavigationRepository,
    @Optional()
    @Inject(NotificationDeliveryService)
    private readonly notificationDeliveryService?: NotificationDeliveryService,
    @Optional()
    @Inject(GoogleWorkloadIdentityAdapter)
    private readonly googleWorkloadIdentityAdapter?: GoogleWorkloadIdentityAdapter,
  ) {}

  /**
   * INTERNAL_KEY_EXCP_001 retired (SEC-INTERNAL-KEY-EXCP-001-WIF-MIGRATION-20261002):
   * the three referral embed handoff routes no longer accept
   * `x-drts-referral-handoff-key`. `requestAuthority` in
   * `apps/referral-embed-web/lib/embed-api.ts` already dual-sends a Google
   * workload identity assertion (`x-drts-google-id-token`) on every
   * authority call, verified here against the same
   * `WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS` registry and
   * `GoogleWorkloadIdentityAdapter` every other proxied route uses.
   * `enforceReplayProtection: false` matches `validateInternalKey`'s general
   * proxy path: a Cloud Run metadata server returns the same cached token for
   * every concurrent request within its validity window, so these are not
   * one-time-use session issuance like `POST /api/auth/token`.
   */
  private async requireReferralEmbedWorkloadIdentity(request?: {
    headers?: Record<string, string | string[] | undefined>;
    method?: string;
    originalUrl?: string;
    url?: string;
  }): Promise<void> {
    if (!this.googleWorkloadIdentityAdapter) {
      throw new ApiRequestError(
        503,
        "WORKLOAD_IDENTITY_GOOGLE_NOT_CONFIGURED",
        "Google workload identity verification is not available for referral embed handoff routes.",
        { requiredEnv: ["WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS"] },
      );
    }
    const req = request ?? {};
    await this.googleWorkloadIdentityAdapter.verifyServicePrincipal(
      req.headers ?? {},
      {
        requestPath: req.originalUrl ?? req.url,
        requestMethod: req.method,
        enforceReplayProtection: false,
      },
    );
  }

  /**
   * SR-MAIL-RETRY-SCHEDULE-20261001: scale-to-zero-safe trigger for the
   * retryable mail outbox. `NotificationDeliveryService.drain()` already had
   * correct retry/backoff/lease logic (SR-NOTIFY-001) -- nothing in the repo
   * called it. All three NotificationDeliveryService instances in this app
   * (this one, audit-notification's, regulatory-registry's) share the same
   * `ops.phase1_notification_mail_deliveries` Postgres table and the same
   * env-derived SMTP transport, so draining through any one of them drains
   * every tenant's pending mail, including invitation/approval/audit/registry
   * sends enqueued by the other two modules.
   */
  @Post("internal/scheduled-tasks/mail-outbox/drain")
  async drainMailOutbox(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    if (
      !identity ||
      (identity.realm !== "system" && identity.actorType !== "system")
    ) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "AUTHZ_SCOPE_DENIED",
        "Only internal system/scheduler authority can trigger the mail outbox drain.",
      );
    }
    if (!this.notificationDeliveryService) {
      throw new ApiRequestError(
        HttpStatus.SERVICE_UNAVAILABLE,
        "SERVICE_UNAVAILABLE",
        "Notification delivery outbox is not configured.",
      );
    }
    const receipts = await this.notificationDeliveryService.drain();
    return toApiSuccessEnvelope(
      {
        drained: receipts.length,
        sent: receipts.filter((receipt) => receipt.status === "sent").length,
        failed: receipts.filter((receipt) => receipt.status === "failed")
          .length,
      },
      requestId,
    );
  }

  /**
   * SR-MAIL-RETRY-SCHEDULE-20261001: scale-to-zero-safe trigger for the
   * approval-timeout reminder sweep (previously only an in-process 60s
   * setInterval, inert while this Cloud Run instance is scaled to zero). See
   * `TenantPartnerService.runApprovalTimeoutNotificationSweep` for why a
   * concurrent interval tick or a repeated/overlapping scheduler trigger
   * cannot double-send.
   */
  @Post("internal/scheduled-tasks/approval-timeout-reminders/run")
  async runApprovalTimeoutReminders(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    if (
      !identity ||
      (identity.realm !== "system" && identity.actorType !== "system")
    ) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "AUTHZ_SCOPE_DENIED",
        "Only internal system/scheduler authority can trigger the approval-timeout reminder sweep.",
      );
    }
    const result =
      await this.tenantPartnerService.runApprovalTimeoutNotificationSweep();
    return toApiSuccessEnvelope(result, requestId);
  }

  private requireTenantId(
    tenantId?: string,
    identity?: IdentityContext | null,
  ) {
    const normalizedTenantId = tenantId?.trim();
    if (!normalizedTenantId) {
      throw new ApiRequestError(
        400,
        "TENANT_ID_REQUIRED",
        "x-tenant-id header is required for tenant-partner endpoints.",
      );
    }

    this.tenantPartnerService.assertTenantAccessScope(
      normalizedTenantId,
      identity,
    );
    return normalizedTenantId;
  }

  private requireTenantActorUserId(identity: IdentityContext | null) {
    const actorUserId = identity?.actorId?.trim();
    if (!actorUserId) {
      throw new ApiRequestError(
        401,
        "TENANT_USER_REQUIRED",
        "Authenticated tenant user identity is required for this approval action.",
      );
    }

    return actorUserId;
  }

  private resolveTenantActorRoleCode(identity: IdentityContext | null) {
    return identity?.roles?.[0] ?? null;
  }

  private requireTenantSessionAdmin(identity: IdentityContext | null) {
    const role = identity?.roles?.map((value) => value.toLowerCase()) ?? [];
    if (
      !role.some((value) =>
        [
          "tenant_admin",
          "tc_admin",
          "tenant_integration_mgr",
          "tc_integration_mgr",
        ].includes(value),
      )
    ) {
      throw new ApiRequestError(
        403,
        "TENANT_SESSION_ADMIN_REQUIRED",
        "Tenant session administration is required.",
      );
    }
  }

  private toTenantSessionInventory(
    session: Awaited<
      ReturnType<IdentityRepository["listSessionsByTenant"]>
    >[number],
    tenantId: string,
  ): TenantSessionInventoryRecord {
    return {
      sessionId: session.sessionId,
      tenantId,
      principalId: session.principalId,
      subject: session.subject ?? null,
      authMethod: session.authMethods[0] ?? "unknown",
      status: session.status,
      createdAt: session.createdAt,
      lastSeenAt: session.updatedAt,
      expiresAt: session.absoluteExpiresAt,
      revokedAt: session.revokedAt,
    };
  }

  private toCanonicalEnvelopePromise<T>(
    canonicalPromise: Promise<T>,
    snapshotFactory: () => T,
    requestId?: string,
  ): Promise<ApiSuccessEnvelope<T>> & ApiSuccessEnvelope<T> {
    let resolvedEnvelope: ApiSuccessEnvelope<T> | null = null;
    const envelopePromise = canonicalPromise.then((data) => {
      resolvedEnvelope = toApiSuccessEnvelope(data, requestId);
      return resolvedEnvelope;
    });
    envelopePromise.catch(() => {});
    const getSnapshotEnvelope = () => {
      if (!resolvedEnvelope) {
        resolvedEnvelope = toApiSuccessEnvelope(snapshotFactory(), requestId);
      }
      return resolvedEnvelope;
    };
    return Object.defineProperties(envelopePromise, {
      data: {
        enumerable: true,
        get: () => getSnapshotEnvelope().data,
      },
      meta: {
        enumerable: true,
        get: () => getSnapshotEnvelope().meta,
      },
    }) as Promise<ApiSuccessEnvelope<T>> & ApiSuccessEnvelope<T>;
  }

  private async issueJwtSession(
    identity: Parameters<JwtAuthService["issueSessionToken"]>[0],
    options?: Parameters<JwtAuthService["issueSessionToken"]>[1],
  ) {
    try {
      return await this.jwtAuthService.issueSessionToken(identity, options);
    } catch (error) {
      if (isJwtKeyMaterialNotConfiguredError(error)) {
        throw new ApiRequestError(
          503,
          "JWT_NOT_CONFIGURED",
          "JWT session issuance is not configured for this environment.",
          {
            requiredEnv: error.requiredEnv.join(" or "),
          },
        );
      }

      throw error;
    }
  }

  @Get("tenant-partner/summary")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  getSummary(@Headers("x-request-id") requestId?: string) {
    const summary: TenantPartnerSummary = {
      supportedRoots: ["tenant", "partner", "site", "call_point"],
      sourceOfTruth: "tenant_partner_service",
      notes: [
        "Passenger directory, address book, tenant users/roles, API keys, webhook metadata, and SLA profiles now live in the tenant-partner slice.",
        "Platform admin users remain outside tenant-partner scope.",
      ],
    };

    return toApiSuccessEnvelope(summary, requestId);
  }

  @OpenRoute()
  @Throttle(READ_HEAVY_RATE_LIMIT)
  @Post("partner/ingress/handoff")
  async issuePartnerIngressHandoff(
    @Body() command: CreatePartnerIngressHandoffCommand,
    @Req()
    request?: {
      headers?: Record<string, string | string[] | undefined>;
      method?: string;
      originalUrl?: string;
      url?: string;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    const allowInternalBootstrap = !command.apiKey?.trim();
    if (allowInternalBootstrap) {
      // SEC-INTERNAL-KEY-WIF-MIGRATION-20260930: this bootstrap gate used to
      // require only `x-drts-internal-key` (INTERNAL_KEY_EXCP_002, retired
      // -- see docs/02-architecture/internal-key-exceptions.md section 12).
      // It now also accepts a verified `x-drts-google-id-token` assertion,
      // which is what partner-booking-web and referral-embed-web already
      // send for every call to this route. This route is `@OpenRoute()`
      // with no downstream Bearer-token guard, so it uses
      // verifyGoogleAssertionOrInternalKey directly rather than
      // validateInternalKey -- an arbitrary Authorization: Bearer header
      // must not bypass this check the way it safely can for the general
      // proxy middleware.
      await verifyGoogleAssertionOrInternalKey(
        request ?? {},
        process.env.DRTS_INTERNAL_KEY,
        {
          ...(this.googleWorkloadIdentityAdapter
            ? {
                googleWorkloadIdentityAdapter:
                  this.googleWorkloadIdentityAdapter,
              }
            : {}),
          requireCredential: true,
        },
      );
    }
    const resolved = await this.tenantPartnerService.issuePartnerIngressHandoff(
      command,
      requestId,
      { allowInternalBootstrap },
    );
    const issuedAt = new Date().toISOString();
    const issued = await this.issueJwtSession(
      {
        authMode: "jwt_bearer",
        actorType: resolved.identity.actorType,
        actorId: resolved.identity.actorId,
        principalId: resolved.drtsPassengerId,
        subject: resolved.drtsPassengerId,
        realm: resolved.identity.realm,
        tenantId: resolved.identity.tenantId,
        partnerId: resolved.identity.partnerId ?? null,
        partnerProgramId: resolved.identity.partnerProgramId ?? null,
        partnerEntrySlug: resolved.identity.partnerEntrySlug ?? null,
        roleFamilies: resolved.identity.roleFamilies,
        roles: resolved.identity.roles,
        scopes: resolved.identity.scopes,
        drtsPassengerId: resolved.drtsPassengerId,
        requestId: requestId ?? null,
      },
      {
        expiresIn: PARTNER_INGRESS_HANDOFF_EXPIRES_IN,
        principalId: resolved.drtsPassengerId,
        subject: resolved.drtsPassengerId,
        ensurePrincipal: true,
        authTime: issuedAt,
        amr: ["referral_handoff"],
        acr: "aal1",
        tokenVersion: Date.parse(resolved.partnerEntry.updatedAt),
      },
    );
    const session: PartnerIngressHandoffSession = {
      accessToken: issued.token,
      tokenType: "Bearer",
      expiresIn: PARTNER_INGRESS_HANDOFF_EXPIRES_IN,
      partnerEntrySlug: resolved.partnerEntry.entrySlug,
      drtsPassengerId: resolved.drtsPassengerId,
      identity: {
        actorType: "referral_passenger",
        actorId: resolved.drtsPassengerId,
        realm: "partner",
        authMode: "jwt_bearer",
        roleFamilies: ["partner"],
        roles: [...resolved.identity.roles],
        scopes: [...resolved.identity.scopes],
        tenantId: resolved.identity.tenantId,
        partnerId: resolved.identity.partnerId ?? null,
        partnerProgramId: resolved.identity.partnerProgramId ?? null,
        partnerEntrySlug: resolved.partnerEntry.entrySlug,
        drtsPassengerId: resolved.drtsPassengerId,
      },
    };

    return toApiSuccessEnvelope(session, requestId);
  }

  @OpenRoute()
  @Throttle(OPEN_ROUTE_RATE_LIMIT)
  @Post("partner/ingress/referral-embed-handoff")
  async issueReferralEmbedHandoffArtifact(
    @Body() command: CreateReferralEmbedHandoffArtifactCommand,
    @Req()
    request?: {
      headers?: Record<string, string | string[] | undefined>;
      method?: string;
      originalUrl?: string;
      url?: string;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    const allowInternalBootstrap = !command.apiKey?.trim();
    await this.requireReferralEmbedWorkloadIdentity(request);
    const artifact: ReferralEmbedHandoffArtifact =
      await this.tenantPartnerService.issueReferralEmbedHandoffArtifact(
        command,
        requestId,
        { allowInternalBootstrap },
      );
    return toApiSuccessEnvelope(artifact, requestId);
  }

  /** Exchange only the service-validated single-use handoff/consent result.
   * A workload assertion transports the request; it is never the end-user.
   */
  private async issueReferralEmbedSession(
    session: ReferralEmbedSession,
    requestId?: string,
  ) {
    if (!session.identityActive) return session;
    const entry =
      typeof this.tenantPartnerService.resolvePartnerEntry === "function"
        ? await this.tenantPartnerService.resolvePartnerEntry(
            session.partnerEntrySlug,
          )
        : await this.tenantPartnerService.getPartnerEntry(
            session.partnerEntrySlug,
          );
    const identity = session.identity;
    const grantedAt = Date.parse(session.consent.grantedAt ?? "");
    if (
      entry.status !== "active" ||
      entry.entryHost !== session.entryHost ||
      identity.actorType !== "referral_passenger" ||
      identity.realm !== "partner" ||
      identity.actorId !== session.drtsPassengerId ||
      identity.drtsPassengerId !== session.drtsPassengerId ||
      identity.partnerEntrySlug !== entry.entrySlug ||
      identity.tenantId !== entry.tenantId ||
      identity.partnerId !== entry.partnerId ||
      identity.partnerProgramId !== entry.programId ||
      !identity.scopes.includes("partner:book") ||
      !session.consent.bundleVersion ||
      !Number.isFinite(grantedAt) ||
      grantedAt > Date.now()
    ) {
      throw new ApiRequestError(
        403,
        "REFERRAL_SESSION_SCOPE_MISMATCH",
        "Validated referral consent and current entry scope are required.",
      );
    }
    if (!this.identityRepository) {
      throw new ApiRequestError(
        503,
        "IDENTITY_REPOSITORY_UNAVAILABLE",
        "Referral session storage is unavailable.",
      );
    }
    const issued = await this.issueJwtSession(
      {
        ...identity,
        principalId: session.drtsPassengerId,
        subject: session.drtsPassengerId,
        requestId: requestId ?? null,
      },
      {
        expiresIn: PARTNER_INGRESS_HANDOFF_EXPIRES_IN,
        principalId: session.drtsPassengerId,
        subject: session.drtsPassengerId,
        ensurePrincipal: true,
        authTime: session.consent.grantedAt!,
        amr: ["referral_handoff", "referral_consent"],
        acr: "aal1",
        tokenVersion: Date.parse(entry.updatedAt),
      },
    );
    return {
      ...session,
      accessToken: issued.token,
      tokenType: "Bearer" as const,
      expiresAt: issued.expiresAt,
      sessionId: issued.sessionId,
    };
  }

  @OpenRoute()
  @Throttle(OPEN_ROUTE_RATE_LIMIT)
  @Post("partner/ingress/referral-embed-handoff/consume")
  @Header("Cache-Control", "no-store, max-age=0")
  async consumeReferralEmbedHandoffArtifact(
    @Body()
    command: {
      artifact: string;
      entrySlug: string;
      entryHost: string;
      currentDrtsPassengerId?: string;
      currentPartnerEntrySlug?: string;
    },
    @Req()
    request?: {
      headers?: Record<string, string | string[] | undefined>;
      method?: string;
      originalUrl?: string;
      url?: string;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    await this.requireReferralEmbedWorkloadIdentity(request);
    const session: ReferralEmbedSession =
      await this.tenantPartnerService.consumeReferralEmbedHandoffArtifact(
        command,
      );
    return toApiSuccessEnvelope(
      await this.issueReferralEmbedSession(session, requestId),
      requestId,
    );
  }

  @OpenRoute()
  @Throttle(OPEN_ROUTE_RATE_LIMIT)
  @Post("partner/ingress/referral-embed-handoff/consent")
  @Header("Cache-Control", "no-store, max-age=0")
  async recordReferralEmbedConsent(
    @Body() command: RecordReferralEmbedConsentCommand,
    @Req()
    request?: {
      headers?: Record<string, string | string[] | undefined>;
      method?: string;
      originalUrl?: string;
      url?: string;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    await this.requireReferralEmbedWorkloadIdentity(request);
    const session =
      await this.tenantPartnerService.recordReferralEmbedConsent(command);
    return toApiSuccessEnvelope(
      await this.issueReferralEmbedSession(session, requestId),
      requestId,
    );
  }

  @Get("tenant/dashboard")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async getTenantDashboard(
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const summary: TenantDashboardSummary =
      await this.tenantPartnerService.getTenantDashboardSummary(
        this.requireTenantId(tenantId),
        this.billingSettlementService,
      );
    return toApiSuccessEnvelope(summary, requestId);
  }

  @Get("tenant/orders")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  listTenantOrders(
    @Query() query: TenantOrderListQuery,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      toApiListData(
        this.tenantPartnerService.listTenantOrders(
          this.requireTenantId(tenantId),
          query,
          this.billingSettlementService,
        ),
      ),
      requestId,
    );
  }

  @Get("tenant/orders/:orderId")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  getTenantOrder(
    @Param("orderId") orderId: string,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      this.tenantPartnerService.getTenantOrder(
        this.requireTenantId(tenantId),
        orderId,
      ),
      requestId,
    );
  }

  @Get("tenant/trips")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  listTenantTrips(
    @Query() query: TenantOrderListQuery,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      toApiListData(
        this.tenantPartnerService.listTenantTrips(
          this.requireTenantId(tenantId),
          query,
          this.billingSettlementService,
        ),
      ),
      requestId,
    );
  }

  @Get("tenant/service-programs")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  listTenantServicePrograms(
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const items: TenantServiceProgramRecord[] =
      this.tenantPartnerService.listTenantServicePrograms(
        this.requireTenantId(tenantId),
      );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Get("tenant/service-programs/:programId")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  getTenantServiceProgram(
    @Param("programId") programId: string,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      this.tenantPartnerService.getTenantServiceProgram(
        this.requireTenantId(tenantId),
        programId,
      ),
      requestId,
    );
  }

  @Get("tenant/contracts")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  listTenantContracts(
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const items: IssuerContractStatusRecord[] =
      this.tenantPartnerService.listTenantContracts(
        this.requireTenantId(tenantId),
      );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Get("tenant/contracts/:contractId")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  getTenantContract(
    @Param("contractId") contractId: string,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      this.tenantPartnerService.getTenantContract(
        this.requireTenantId(tenantId),
        contractId,
      ),
      requestId,
    );
  }

  @Get("partner/entries")
  @OpenRoute()
  @Throttle(READ_HEAVY_RATE_LIMIT)
  listPartnerEntries(@Headers("x-request-id") requestId?: string) {
    if (
      this.tenantPartnerService.isPersistenceEnabled?.() &&
      typeof this.tenantPartnerService.resolvePartnerEntries === "function"
    ) {
      return this.toCanonicalEnvelopePromise(
        this.tenantPartnerService
          .resolvePartnerEntries()
          .then((items) => toApiListData(items)),
        () => toApiListData(this.tenantPartnerService.listPartnerEntries()),
        requestId,
      );
    }
    const items: PartnerChannelEntryRecord[] =
      this.tenantPartnerService.listPartnerEntries();
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Get("partner/entries/:entrySlug")
  @OpenRoute()
  @Throttle(READ_HEAVY_RATE_LIMIT)
  getPartnerEntry(
    @Param("entrySlug") entrySlug: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    if (
      this.tenantPartnerService.isPersistenceEnabled?.() &&
      typeof this.tenantPartnerService.resolvePartnerEntry === "function"
    ) {
      return this.toCanonicalEnvelopePromise(
        this.tenantPartnerService.resolvePartnerEntry(entrySlug),
        () => this.tenantPartnerService.getPartnerEntry(entrySlug),
        requestId,
      );
    }
    return toApiSuccessEnvelope(
      this.tenantPartnerService.getPartnerEntry(entrySlug),
      requestId,
    );
  }

  @Get("partner/referral/dashboard")
  @RequireRealms("partner")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async getPartnerReferralDashboard(
    @CurrentIdentity() identity: IdentityContext | null,
    @Query("periodMonth") periodMonth?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const summary: PartnerReferralDashboardRecord =
      await this.tenantPartnerService.getPartnerReferralDashboard(
        identity,
        this.billingSettlementService,
        periodMonth,
        requestId,
      );
    return toApiSuccessEnvelope(summary, requestId);
  }

  @Get("partner/referral/usage")
  @RequireRealms("partner")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async listPartnerReferralUsage(
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const items: PartnerReferralUsagePeriodRecord[] =
      await this.tenantPartnerService.listPartnerReferralUsage(
        identity,
        this.billingSettlementService,
        requestId,
      );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Get("partner/referral/revenue")
  @RequireRealms("partner")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async listPartnerReferralRevenue(
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const items: PartnerReferralRevenuePeriodRecord[] =
      await this.tenantPartnerService.listPartnerReferralRevenue(
        identity,
        this.billingSettlementService,
        requestId,
      );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Get("partner/referral/statements")
  @RequireRealms("partner")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async listPartnerReferralStatements(
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const items: ReferralStatementRecord[] =
      await this.tenantPartnerService.listPartnerReferralStatements(
        identity,
        this.billingSettlementService,
        requestId,
      );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Get("partner/referral/statements/:period/artifact")
  @RequireRealms("partner")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async getPartnerReferralStatementArtifact(
    @CurrentIdentity() identity: IdentityContext | null,
    @Param("period") period: string,
    @Headers("x-request-id") requestId?: string,
    @Query("format") format = "csv",
  ) {
    const statement =
      await this.tenantPartnerService.getPartnerReferralStatement(
        identity,
        this.billingSettlementService,
        period,
        requestId,
      );

    if (format !== "csv" && format !== "pdf") {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "VALIDATION_ERROR",
        "Format must be csv or pdf.",
      );
    }

    if (format === "pdf") {
      const { columns, rows } = this.referralStatementArtifactRows(statement);
      if (!rows.length) {
        throw new ApiRequestError(
          HttpStatus.NOT_FOUND,
          "REFERRAL_STATEMENT_NOT_FOUND",
          "No referral statement is available for this period.",
        );
      }
      const { recordsToPdf } =
        await import("../reporting-filing/report-renderers");
      const bytes = await recordsToPdf(
        rows.map((row) =>
          Object.fromEntries(
            columns.map((column, index) => [column, row[index]]),
          ),
        ),
        [
          `Referral settlement statement | ${statement.period} | ${statement.partnerEntrySlug}`,
          `Trips: ${statement.totals.tripCount} | Total fare: ${this.referralStatementAmount(statement.totals.gmv)} | Partner share: ${this.referralStatementAmount(statement.totals.shareTotal)}`,
        ].join("\n"),
      );
      return new StreamableFile(bytes, {
        type: "application/pdf",
        disposition: `attachment; filename="${statement.artifactRef.artifactId}.pdf"`,
      });
    }

    return new StreamableFile(Buffer.from(this.renderReferralStatementArtifact(statement), "utf8"), {
      type: "text/csv; charset=utf-8",
      disposition: `attachment; filename="${statement.artifactRef.artifactId}.csv"`,
    });
  }

  @Get("partner/referral/statements/:period")
  @RequireRealms("partner")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async getPartnerReferralStatement(
    @CurrentIdentity() identity: IdentityContext | null,
    @Param("period") period: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.getPartnerReferralStatement(
        identity,
        this.billingSettlementService,
        period,
        requestId,
      ),
      requestId,
    );
  }

  private renderReferralStatementArtifact(statement: ReferralStatementRecord) {
    const { columns, rows } = this.referralStatementArtifactRows(statement);
    return toCsv([columns, ...rows]);
  }

  private referralStatementAmount(value: {
    amountMinor: number;
    currency: string;
  }) {
    return `${value.currency} ${(value.amountMinor / 100).toFixed(2)}`;
  }

  private referralStatementArtifactRows(statement: ReferralStatementRecord) {
    const columns = [
      "Statement ID",
      "Period",
      "Trip ID",
      "Completed at",
      "Partner entry",
      "Fare",
      "Share rate type",
      "Share rate value",
      "Share amount",
      "Manifest SHA-256",
    ];
    const rows = statement.lines.map((line) => [
      statement.statementId,
      statement.period,
      line.tripId,
      line.completedAt,
      line.partnerEntrySlug,
      this.referralStatementAmount(line.fare),
      line.rateType,
      line.rateValue,
      this.referralStatementAmount(line.shareAmount),
      statement.artifactRef.manifestHash,
    ]);
    return { columns, rows };
  }

  @Get("platform-admin/partner-entries")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  listPlatformPartnerEntries(@Headers("x-request-id") requestId?: string) {
    if (
      this.tenantPartnerService.isPersistenceEnabled?.() &&
      typeof this.tenantPartnerService.resolvePlatformPartnerEntries ===
        "function"
    ) {
      return this.toCanonicalEnvelopePromise(
        this.tenantPartnerService
          .resolvePlatformPartnerEntries()
          .then((items) => toApiListData(items)),
        () =>
          toApiListData(this.tenantPartnerService.listPlatformPartnerEntries()),
        requestId,
      );
    }
    return toApiSuccessEnvelope(
      toApiListData(this.tenantPartnerService.listPlatformPartnerEntries()),
      requestId,
    );
  }

  @Get("platform-admin/referral-rates")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async listReferralRevenueShareRules(
    @Query("entrySlug") entrySlug?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      toApiListData(
        await this.tenantPartnerService.listReferralRevenueShareRules(
          entrySlug,
        ),
      ),
      requestId,
    );
  }

  @Post("platform-admin/referral-rates")
  async upsertReferralRevenueShareRule(
    @Body() command: UpsertReferralRevenueShareRuleCommand,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.upsertReferralRevenueShareRule(
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Post("platform-admin/partner-entries")
  async createPlatformPartnerEntry(
    @Body() command: CreatePartnerChannelEntryCommand,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.createPlatformPartnerEntry(
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Post("platform-admin/partner-entries/:entrySlug")
  async updatePlatformPartnerEntry(
    @Param("entrySlug") entrySlug: string,
    @Body() command: UpdatePartnerChannelEntryCommand,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.updatePlatformPartnerEntry(
        entrySlug,
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Post("platform-admin/partner-entries/:entrySlug/activate")
  async activatePlatformPartnerEntry(
    @Param("entrySlug") entrySlug: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.setPlatformPartnerEntryStatus(
        entrySlug,
        "active",
        requestId,
      ),
      requestId,
    );
  }

  @Post("platform-admin/partner-entries/:entrySlug/deactivate")
  async deactivatePlatformPartnerEntry(
    @Param("entrySlug") entrySlug: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.setPlatformPartnerEntryStatus(
        entrySlug,
        "inactive",
        requestId,
      ),
      requestId,
    );
  }

  @Post("platform-admin/partner-entries/:entrySlug/revoke")
  async revokePlatformPartnerEntry(
    @Param("entrySlug") entrySlug: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.revokePlatformPartnerEntry(
        entrySlug,
        requestId,
      ),
      requestId,
    );
  }

  @Get("platform-admin/partner-entries/:entrySlug/credentials")
  listPlatformPartnerIngressCredentials(
    @Param("entrySlug") entrySlug: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    if (
      this.tenantPartnerService.isPersistenceEnabled?.() &&
      typeof this.tenantPartnerService
        .resolvePlatformPartnerIngressCredentials === "function"
    ) {
      return this.toCanonicalEnvelopePromise(
        this.tenantPartnerService
          .resolvePlatformPartnerIngressCredentials(entrySlug)
          .then((items) => toApiListData(items)),
        () =>
          toApiListData(
            this.tenantPartnerService.listPlatformPartnerIngressCredentials(
              entrySlug,
            ),
          ),
        requestId,
      );
    }
    const items: PartnerIngressCredentialRecord[] =
      this.tenantPartnerService.listPlatformPartnerIngressCredentials(
        entrySlug,
      );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Post("platform-admin/partner-entries/:entrySlug/credentials/issue")
  async issuePlatformPartnerIngressCredential(
    @Param("entrySlug") entrySlug: string,
    @Body() command: IssuePartnerIngressCredentialCommand,
    @Headers("x-request-id") requestId?: string,
  ) {
    const issued: PartnerIngressCredentialIssued =
      await this.tenantPartnerService.issuePlatformPartnerIngressCredential(
        entrySlug,
        command,
        requestId,
      );
    return toApiSuccessEnvelope(issued, requestId);
  }

  @Post("platform-admin/partner-entries/:entrySlug/credentials/:keyId/revoke")
  async revokePlatformPartnerIngressCredential(
    @Param("entrySlug") entrySlug: string,
    @Param("keyId") keyId: string,
    @Body() command: RevokePartnerIngressCredentialCommand,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.revokePlatformPartnerIngressCredential(
        entrySlug,
        keyId,
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Post("partner/eligibility/verify")
  async verifyPartnerEligibility(
    @Body() command: VerifyPartnerEligibilityCommand,
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const verification: PartnerEligibilityVerificationRecord =
      await this.tenantPartnerService.verifyPartnerEligibility(
        command,
        requestId,
        identity,
      );
    return toApiSuccessEnvelope(verification, requestId);
  }

  @Get("partner/eligibility/:eligibilityVerificationId")
  @RequireRealms("partner", "tenant", "platform", "ops")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async getPartnerEligibilityVerification(
    @Param("eligibilityVerificationId") eligibilityVerificationId: string,
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.resolvePartnerEligibilityVerification(
        eligibilityVerificationId,
        requestId,
        identity,
      ),
      requestId,
    );
  }

  @Get("ops/partner/eligibility/reviews")
  @RequireRealms("platform", "ops")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async listPartnerEligibilityReviewQueue(
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const items: PartnerEligibilityReviewQueueItem[] =
      await this.tenantPartnerService.resolvePartnerEligibilityReviewQueue(
        requestId,
        identity,
      );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Post("ops/partner/eligibility/reviews/resolve")
  @RequireRealms("platform", "ops")
  async resolvePartnerEligibilityReview(
    @Body() command: ResolvePartnerEligibilityReviewCommand,
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const resolution: PartnerEligibilityReviewResolution =
      await this.tenantPartnerService.resolvePartnerEligibilityReview(
        command,
        requestId,
        identity,
      );
    return toApiSuccessEnvelope(resolution, requestId);
  }

  @Get("ops/approval-requests")
  @RequireRealms("platform", "ops")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  listOpsPendingApprovalRequests(
    @Query() query: ListOpsPendingApprovalRequestsQuery,
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const items: OpsPendingApprovalRequestRecord[] =
      this.tenantPartnerService.listOpsPendingApprovalRequests(
        query,
        requestId,
        identity,
      );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Post("ops/approval-requests/:approvalRequestId/nudge")
  @RequireRealms("platform", "ops")
  async nudgeOpsApprovalRequest(
    @Param("approvalRequestId") approvalRequestId: string,
    @Body() command: NudgeOpsApprovalRequestCommand,
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.nudgeOpsApprovalRequest(
        approvalRequestId,
        command,
        identity,
        requestId,
      ),
      requestId,
    );
  }

  @Post("ops/approval-requests/:approvalRequestId/acknowledge-breach")
  @RequireRealms("platform", "ops")
  async acknowledgeOpsApprovalRequestBreach(
    @Param("approvalRequestId") approvalRequestId: string,
    @Body() command: AcknowledgeOpsApprovalRequestBreachCommand,
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.acknowledgeOpsApprovalRequestBreach(
        approvalRequestId,
        command,
        identity,
        requestId,
      ),
      requestId,
    );
  }

  @Post("ops/approval-requests/:approvalRequestId/approve")
  @RequireRealms("platform", "ops")
  async approveOpsApprovalRequest(
    @Param("approvalRequestId") approvalRequestId: string,
    @Body() command: ApproveTenantBookingApprovalRequestCommand,
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.executeOpsBookingApprovalCommand(
        "approve",
        approvalRequestId,
        command,
        identity,
        requestId,
      ),
      requestId,
    );
  }

  @Post("ops/approval-requests/:approvalRequestId/reject")
  @RequireRealms("platform", "ops")
  async rejectOpsApprovalRequest(
    @Param("approvalRequestId") approvalRequestId: string,
    @Body() command: RejectTenantBookingApprovalRequestCommand,
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.executeOpsBookingApprovalCommand(
        "reject",
        approvalRequestId,
        command,
        identity,
        requestId,
      ),
      requestId,
    );
  }

  @Post("ops/approval-requests/:approvalRequestId/escalate")
  @RequireRealms("platform", "ops")
  async escalateOpsApprovalRequest(
    @Param("approvalRequestId") approvalRequestId: string,
    @Body() command: EscalateTenantBookingApprovalRequestCommand,
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.executeOpsBookingApprovalCommand(
        "escalate",
        approvalRequestId,
        command,
        identity,
        requestId,
      ),
      requestId,
    );
  }

  @Get("tenant/passengers")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async listPassengers(
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    const items = await this.tenantPartnerService.listPassengersForRead(
      this.requireTenantId(tenantId, identity),
    );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Post("tenant/passengers")
  async upsertPassenger(
    @Body() command: UpsertTenantPassengerCommand,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.upsertPassenger(
        this.requireTenantId(tenantId, identity),
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Get("tenant/addresses")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async listAddresses(
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    const items = await this.tenantPartnerService.listAddressesForRead(
      this.requireTenantId(tenantId, identity),
    );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Get("tenant/cost-centers")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async listCostCenters(
    @Query("activeOnly") activeOnly?: string,
    @Query("ownerUserId") ownerUserId?: string,
    @Query("search") search?: string,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    const query: ListTenantCostCentersQuery = {};
    if (activeOnly === "true") {
      query.activeOnly = true;
    }
    if (ownerUserId?.trim()) {
      query.ownerUserId = ownerUserId;
    }
    if (search?.trim()) {
      query.search = search;
    }
    const items = await this.tenantPartnerService.listCostCentersForRead(
      this.requireTenantId(tenantId, identity),
      query,
    );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Get("tenant/cost-centers/coverage")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  getCostCenterCoverage(
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const report: TenantCostCenterCoverageReport =
      this.tenantPartnerService.summarizeCostCenterCoverage(
        this.requireTenantId(tenantId),
        requestId,
      );
    return toApiSuccessEnvelope(report, requestId);
  }

  @Get("tenant/cost-centers/:code")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  getCostCenter(
    @Param("code") code: string,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const record: TenantCostCenterRecord =
      this.tenantPartnerService.getCostCenter(
        this.requireTenantId(tenantId),
        code,
      );
    return toApiSuccessEnvelope(record, requestId);
  }

  @Post("tenant/cost-centers")
  async upsertCostCenter(
    @Body() command: UpsertTenantCostCenterCommand,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.upsertCostCenter(
        this.requireTenantId(tenantId, identity),
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Post("tenant/cost-centers/disable")
  async disableCostCenter(
    @Body() command: DisableTenantCostCenterCommand,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.disableCostCenter(
        this.requireTenantId(tenantId),
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Get("tenant/quotas")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  getTenantQuotaSummary(
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    const summary: TenantQuotaSummary =
      this.tenantPartnerService.getTenantQuotaSummary(
        this.requireTenantId(tenantId, identity),
      );
    return toApiSuccessEnvelope(summary, requestId);
  }

  @Get("tenant/program-usage")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  listTenantProgramUsage(
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const items: TenantProgramUsageRecord[] =
      this.tenantPartnerService.listTenantProgramUsage(
        this.requireTenantId(tenantId),
      );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Get("tenant/cost-centers/:code/quota")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  getCostCenterQuotaSummary(
    @Param("code") code: string,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    const summary: TenantCostCenterQuotaSummary =
      this.tenantPartnerService.getCostCenterQuotaSummary(
        this.requireTenantId(tenantId, identity),
        code,
      );
    return toApiSuccessEnvelope(summary, requestId);
  }

  @Post("tenant/quotas/policies")
  async upsertTenantQuotaPolicy(
    @Body() command: UpsertTenantQuotaPolicyCommand,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.upsertTenantQuotaPolicy(
        this.requireTenantId(tenantId, identity),
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Post("tenant/quotas/preview")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  previewTenantBookingQuotaImpact(
    @Body() query: TenantBookingQuotaImpactQuery,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    const preview: TenantBookingQuotaImpactPreview =
      this.tenantPartnerService.previewBookingQuotaImpact(
        this.requireTenantId(tenantId, identity),
        query,
      );
    return toApiSuccessEnvelope(preview, requestId);
  }

  @Get("tenant/quotas/ledger")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  listTenantQuotaLedger(
    @Query("periodKey") periodKey?: string,
    @Query("costCenterCode") costCenterCode?: string,
    @Query("bookingId") bookingId?: string,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    const items: TenantQuotaLedgerEntry[] =
      this.tenantPartnerService.listTenantQuotaLedger(
        this.requireTenantId(tenantId, identity),
        {
          ...(periodKey ? { periodKey } : {}),
          ...(costCenterCode ? { costCenterCode } : {}),
          ...(bookingId ? { bookingId } : {}),
        },
      );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Get("tenant/approval-rules")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  listApprovalRules(
    @Query() query: ListTenantApprovalRulesQuery,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    const items: TenantApprovalRuleRecord[] =
      this.tenantPartnerService.listApprovalRules(
        this.requireTenantId(tenantId, identity),
        query,
      );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Get("tenant/approval-rules/:ruleId")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  getApprovalRule(
    @Param("ruleId") ruleId: string,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    return toApiSuccessEnvelope(
      this.tenantPartnerService.getApprovalRule(
        this.requireTenantId(tenantId, identity),
        ruleId,
      ),
      requestId,
    );
  }

  @Post("tenant/approval-rules")
  async upsertApprovalRule(
    @Body() command: UpsertTenantApprovalRuleCommand,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.upsertApprovalRule(
        this.requireTenantId(tenantId, identity),
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Put("tenant/approval-rules/:ruleId")
  async updateApprovalRule(
    @Param("ruleId") ruleId: string,
    @Body() command: UpsertTenantApprovalRuleCommand,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.upsertApprovalRule(
        this.requireTenantId(tenantId, identity),
        { ...command, ruleId },
        requestId,
      ),
      requestId,
    );
  }

  @Post("tenant/approval-rules/:ruleId/disable")
  async disableApprovalRule(
    @Param("ruleId") ruleId: string,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.disableApprovalRule(
        this.requireTenantId(tenantId, identity),
        ruleId,
        requestId,
      ),
      requestId,
    );
  }

  @Post("tenant/approval-rules/reorder")
  async reorderApprovalRules(
    @Body() command: ReorderTenantApprovalRulesCommand,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.reorderApprovalRules(
        this.requireTenantId(tenantId, identity),
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Post("tenant/approval-rules/evaluate")
  evaluateApprovalRules(
    @Body() command: EvaluateTenantApprovalRuleCommand,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    const evaluation: TenantApprovalEvaluationResult =
      this.tenantPartnerService.evaluateApprovalRules(
        this.requireTenantId(tenantId, identity),
        command,
        requestId,
      );
    return toApiSuccessEnvelope(evaluation, requestId);
  }

  @Get("tenant/approval-requests")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  listApprovalRequests(
    @Query() query: ListTenantBookingApprovalRequestsQuery,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const items: TenantBookingApprovalRequestRecord[] =
      this.tenantPartnerService.listApprovalRequests(
        this.requireTenantId(tenantId),
        query,
      );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Get("tenant/approval-requests/:approvalRequestId")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  getApprovalRequest(
    @Param("approvalRequestId") approvalRequestId: string,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      this.tenantPartnerService.getApprovalRequest(
        this.requireTenantId(tenantId),
        approvalRequestId,
      ),
      requestId,
    );
  }

  @Post("tenant/approval-requests/:approvalRequestId/approve")
  async approveApprovalRequest(
    @Param("approvalRequestId") approvalRequestId: string,
    @Body() command: ApproveTenantBookingApprovalRequestCommand,
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.approveTenantBookingApprovalRequest(
        this.requireTenantId(tenantId),
        approvalRequestId,
        this.requireTenantActorUserId(identity),
        this.resolveTenantActorRoleCode(identity),
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Post("tenant/approval-requests/:approvalRequestId/reject")
  async rejectApprovalRequest(
    @Param("approvalRequestId") approvalRequestId: string,
    @Body() command: RejectTenantBookingApprovalRequestCommand,
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.rejectTenantBookingApprovalRequest(
        this.requireTenantId(tenantId),
        approvalRequestId,
        this.requireTenantActorUserId(identity),
        this.resolveTenantActorRoleCode(identity),
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Post("tenant/approval-requests/:approvalRequestId/escalate")
  async escalateApprovalRequest(
    @Param("approvalRequestId") approvalRequestId: string,
    @Body() command: EscalateTenantBookingApprovalRequestCommand,
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.escalateTenantBookingApprovalRequest(
        this.requireTenantId(tenantId),
        approvalRequestId,
        this.requireTenantActorUserId(identity),
        this.resolveTenantActorRoleCode(identity),
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Post("tenant/approval-requests/process-timeouts")
  runApprovalTimeoutCronStub() {
    throw new ApiRequestError(
      501,
      "APPROVAL_TIMEOUT_AUTOMATION_DEFERRED",
      "Automated approval timeout escalation is deferred to Phase 2. Use the manual escalate route in Phase 1.",
    );
  }

  @Get("tenant/addresses/export-view")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async listAddressExportView(
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    const items: TenantAddressExportViewRecord[] =
      await this.tenantPartnerService.listAddressExportViewForRead(
        this.requireTenantId(tenantId, identity),
      );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }
  @Post("tenant/addresses")
  async upsertAddress(
    @Body() command: UpsertTenantAddressCommand,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.upsertAddress(
        this.requireTenantId(tenantId, identity),
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Get("tenant/users")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  listTenantUsers(
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const items = this.tenantPartnerService.listTenantUsers(
      this.requireTenantId(tenantId),
    );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Get("tenant/sessions")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  listTenantSessions(
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    this.requireTenantSessionAdmin(identity);
    const normalizedTenantId = this.requireTenantId(tenantId);
    return this.identityRepository!.listSessionsByTenant(
      normalizedTenantId,
    ).then((sessions) =>
      toApiSuccessEnvelope(
        toApiListData(
          sessions.map((session) =>
            this.toTenantSessionInventory(session, normalizedTenantId),
          ),
        ),
        requestId,
      ),
    );
  }

  @Post("tenant/sessions/:sessionId/revoke")
  async revokeTenantSession(
    @Param("sessionId") sessionId: string,
    @Body() command: RevokeTenantSessionCommand,
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    this.requireTenantSessionAdmin(identity);
    const normalizedTenantId = this.requireTenantId(tenantId);
    const session = await this.identityRepository!.getSession(sessionId);
    if (
      !session ||
      session.tenantId !== normalizedTenantId ||
      session.realm !== "tenant"
    ) {
      throw new ApiRequestError(
        404,
        "TENANT_SESSION_NOT_FOUND",
        "Tenant session was not found.",
      );
    }
    const revoked = await this.identityRepository!.revokeSession(
      sessionId,
      command.reason?.trim() || "tenant_admin_revocation",
      identity?.principalId ?? identity?.actorId ?? undefined,
    );
    if (revoked) {
      this.auditNotificationService?.recordAuditLog({
        actorId: identity?.actorId ?? null,
        actorType:
          identity?.actorType === "driver_user"
            ? "system"
            : (identity?.actorType ?? "system"),
        tenantId: normalizedTenantId,
        moduleName: "tenant-partner",
        actionName: "tenant_session.revoke",
        resourceType: "tenant_session",
        resourceId: sessionId,
        newValuesSummary: {
          status: "revoked",
          reason: command.reason?.trim() || "tenant_admin_revocation",
        },
        ...(requestId ? { requestId } : {}),
      });
    }
    return toApiSuccessEnvelope(
      revoked
        ? this.toTenantSessionInventory(revoked, normalizedTenantId)
        : null,
      requestId,
    );
  }

  @Get("tenant/roles")
  @OpenRoute()
  @Throttle(READ_HEAVY_RATE_LIMIT)
  listTenantRoles(@Headers("x-request-id") requestId?: string) {
    const items = this.tenantPartnerService.listTenantRoles();
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Post("tenant/users")
  async createTenantUser(
    @Body() command: CreateTenantUserCommand,
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await Promise.resolve(
        this.tenantPartnerService.createTenantUser(
          this.requireTenantId(tenantId),
          command,
          requestId,
          identity,
        ),
      ),
      requestId,
    );
  }

  @Post("tenant/users/:userId/role")
  async updateTenantRole(
    @Param("userId") userId: string,
    @Body() command: UpdateTenantRoleCommand,
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await Promise.resolve(
        this.tenantPartnerService.updateTenantUserRole(
          this.requireTenantId(tenantId),
          userId,
          command,
          requestId,
          identity,
        ),
      ),
      requestId,
    );
  }

  @Post("tenant/users/:userId/invitation/resend")
  async resendTenantInvitation(
    @Param("userId") userId: string,
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.resendTenantInvitation(
        this.requireTenantId(tenantId),
        userId,
        requestId,
        identity,
      ),
      requestId,
    );
  }

  @Post("tenant/users/:userId/invitation/revoke")
  async revokeTenantInvitation(
    @Param("userId") userId: string,
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.revokeTenantInvitation(
        this.requireTenantId(tenantId),
        userId,
        requestId,
        identity,
      ),
      requestId,
    );
  }

  @OpenRoute()
  @Throttle(OPEN_ROUTE_RATE_LIMIT)
  @Post("tenant/invitations/accept")
  async acceptTenantInvitation(
    @Body() command: AcceptTenantInvitationCommand,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.acceptTenantInvitation(
        command,
        requestId,
      ),
      requestId,
    );
  }

  /** PWD-LOGIN-004: "set a password" branch of invitation acceptance
   * (SA/SD §5). Pre-session, same as `tenant/invitations/accept`. */
  @OpenRoute()
  @Throttle(OPEN_ROUTE_RATE_LIMIT)
  @Post("tenant/invitations/accept-with-password")
  async acceptTenantInvitationWithPassword(
    @Body() command: AcceptTenantInvitationWithPasswordCommand,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.acceptTenantInvitationWithPassword(
        command,
        requestId,
      ),
      requestId,
    );
  }

  /** Agency-realm counterpart; see SA/SD §5 "agency/partner 側對等擴充". */
  @OpenRoute()
  @Throttle(OPEN_ROUTE_RATE_LIMIT)
  @Post("agency/invitations/accept-with-password")
  async acceptAgencyInvitationWithPassword(
    @Body() command: AcceptAgencyInvitationWithPasswordCommand,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.acceptAgencyInvitationWithPassword(
        command,
      ),
      requestId,
    );
  }

  listApiKeys(
    tenantId?: string,
    requestId?: string,
    identity?: IdentityContext | null,
  ): ApiSuccessEnvelope<
    ApiListData<TenantApiKeyRecord & Record<string, unknown>>
  >;
  listApiKeys(
    tenantId?: string,
    requestId?: string,
    identity?: IdentityContext | null,
    apiKeyHeader?: string,
    tenantApiKeyHeader?: string,
    authorizationHeader?: string,
  ):
    | ApiSuccessEnvelope<
        ApiListData<TenantApiKeyRecord & Record<string, unknown>>
      >
    | Promise<
        ApiSuccessEnvelope<
          ApiListData<TenantApiKeyRecord & Record<string, unknown>>
        >
      >;
  @Get("tenant/api-keys")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  listApiKeys(
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
    @Headers("x-api-key") apiKeyHeader?: string,
    @Headers("x-tenant-api-key") tenantApiKeyHeader?: string,
    @Headers("authorization") authorizationHeader?: string,
  ):
    | ApiSuccessEnvelope<
        ApiListData<TenantApiKeyRecord & Record<string, unknown>>
      >
    | Promise<
        ApiSuccessEnvelope<
          ApiListData<TenantApiKeyRecord & Record<string, unknown>>
        >
      > {
    const resolvedTenantId = this.requireTenantId(tenantId);
    const resolvedIdentity =
      identity ??
      (typeof requestId === "object"
        ? (requestId as IdentityContext | null)
        : undefined);
    const resolvedRequestId =
      typeof requestId === "string" ? requestId : undefined;

    const apiKey =
      apiKeyHeader ||
      tenantApiKeyHeader ||
      (typeof authorizationHeader === "string" &&
      authorizationHeader.startsWith("Bearer ") &&
      authorizationHeader.includes("tk_")
        ? authorizationHeader.slice(7).trim()
        : undefined);

    if (apiKey) {
      const resolution = this.tenantPartnerService.authenticateTenantApiKey(
        apiKey,
        {
          tenantId: resolvedTenantId,
          requiredScopes: ["tenant:read"],
          requestId: resolvedRequestId,
          workload: "tenant_api_list",
        },
      );
      if (isPromiseLike(resolution)) {
        return resolution.then((res) => {
          const items = this.tenantPartnerService.listApiKeys(
            resolvedTenantId,
            res.identity,
          );
          return toApiSuccessEnvelope(toApiListData(items), resolvedRequestId);
        });
      }
      const items = this.tenantPartnerService.listApiKeys(
        resolvedTenantId,
        resolution.identity,
      );
      return toApiSuccessEnvelope(toApiListData(items), resolvedRequestId);
    }

    const items = this.tenantPartnerService.listApiKeys(
      resolvedTenantId,
      resolvedIdentity,
    );
    return toApiSuccessEnvelope(toApiListData(items), resolvedRequestId);
  }

  @Post("tenant/api-keys/authenticate")
  async authenticateApiKey(
    @Body() command?: { apiKey?: string; requiredScopes?: string[] },
    @Headers("x-api-key") apiKeyHeader?: string,
    @Headers("x-tenant-api-key") tenantApiKeyHeader?: string,
    @Headers("authorization") authorizationHeader?: string,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    void idempotencyKey;
    const rawKey =
      command?.apiKey ||
      apiKeyHeader ||
      tenantApiKeyHeader ||
      (typeof authorizationHeader === "string" &&
      authorizationHeader.startsWith("Bearer ")
        ? authorizationHeader.slice(7).trim()
        : undefined);

    const resolution = await Promise.resolve(
      this.tenantPartnerService.authenticateTenantApiKey(rawKey ?? "", {
        tenantId: tenantId ?? null,
        requiredScopes: command?.requiredScopes,
        workload: "tenant_api_authenticate",
        requestId,
      }),
    );

    return toApiSuccessEnvelope(
      {
        authenticated: true,
        apiKey: this.tenantPartnerService.toApiKeyResponse(resolution.apiKey),
        identity: resolution.identity,
      },
      requestId,
    );
  }

  @Post("tenant/api-keys/exchange")
  async exchangeApiKey(
    @Body() command?: { apiKey?: string; requiredScopes?: string[] },
    @Headers("x-api-key") apiKeyHeader?: string,
    @Headers("x-tenant-api-key") tenantApiKeyHeader?: string,
    @Headers("authorization") authorizationHeader?: string,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    void idempotencyKey;
    const rawKey =
      command?.apiKey ||
      apiKeyHeader ||
      tenantApiKeyHeader ||
      (typeof authorizationHeader === "string" &&
      authorizationHeader.startsWith("Bearer ")
        ? authorizationHeader.slice(7).trim()
        : undefined);

    const resolution = await Promise.resolve(
      this.tenantPartnerService.authenticateTenantApiKey(rawKey ?? "", {
        tenantId: tenantId ?? null,
        requiredScopes: command?.requiredScopes,
        workload: "tenant_api_exchange",
        requestId,
      }),
    );

    return toApiSuccessEnvelope(
      {
        tokenType: "Bearer",
        apiKeyId: resolution.apiKey.apiKeyId,
        tenantId: resolution.apiKey.tenantId,
        scopes: resolution.apiKey.scopes,
        identity: resolution.identity,
      },
      requestId,
    );
  }

  @Post("tenant/api-keys")
  async issueApiKey(
    @Body() command: IssueTenantApiKeyCommand,
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await Promise.resolve(
        this.tenantPartnerService.issueApiKey(
          this.requireTenantId(tenantId),
          command,
          requestId,
          identity,
        ),
      ),
      requestId,
    );
  }

  @Post("tenant/api-keys/:apiKeyId/revoke")
  async revokeApiKey(
    @Param("apiKeyId") apiKeyId: string,
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await Promise.resolve(
        this.tenantPartnerService.revokeApiKey(
          this.requireTenantId(tenantId),
          apiKeyId,
          requestId,
          identity,
        ),
      ),
      requestId,
    );
  }

  @Post("tenant/api-keys/:apiKeyId/rotate")
  async rotateApiKey(
    @Param("apiKeyId") apiKeyId: string,
    @Body() command: RotateTenantApiKeyCommand,
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await Promise.resolve(
        this.tenantPartnerService.rotateApiKey(
          this.requireTenantId(tenantId),
          apiKeyId,
          command,
          requestId,
          identity,
        ),
      ),
      requestId,
    );
  }

  @Get("tenant/notifications")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  getTenantNotifications(
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    return toApiSuccessEnvelope(
      this.tenantPartnerService.getNotificationPreferences(
        this.requireTenantId(tenantId, identity),
      ),
      requestId,
    );
  }

  @Get("tenant/integration-governance")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  getTenantIntegrationGovernancePackage(
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const item: TenantIntegrationGovernancePackage =
      this.tenantPartnerService.getIntegrationGovernancePackage(
        this.requireTenantId(tenantId),
        identity,
      );
    return toApiSuccessEnvelope(item, requestId);
  }

  @Get("tenant/integration-governance/readiness")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async getTenantIntegrationReadiness(
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const resolvedTenantId = this.requireTenantId(tenantId, identity);

    const [
      apiKeys,
      webhookEndpoints,
      notificationPreferences,
      slaView,
      reportJobs,
      tenantModules,
      partnerEntries,
    ] = await Promise.all([
      Promise.resolve(
        this.tenantPartnerService.listApiKeys(resolvedTenantId, identity),
      ),
      Promise.resolve(
        this.tenantPartnerService.listWebhookEndpoints(
          resolvedTenantId,
          identity,
        ),
      ),
      Promise.resolve(
        this.tenantPartnerService.getNotificationPreferences(resolvedTenantId),
      ),
      this.tenantPartnerService.getSlaProfileViewFromPersistence(
        resolvedTenantId,
      ),
      Promise.resolve(
        this.tenantPartnerService.listReportJobsForReadiness(resolvedTenantId),
      ),
      Promise.resolve(
        this.tenantPartnerService.listTenantModulesForReadiness(
          resolvedTenantId,
        ),
      ),
      this.tenantPartnerService.listPlatformPartnerEntriesFromPersistence(),
    ]);

    const items: TenantIntegrationReadinessItem[] = [
      this.buildApiKeyReadinessItem(apiKeys),
      this.buildWebhookReadinessItem(webhookEndpoints),
      this.buildNotificationReadinessItem(notificationPreferences),
      this.buildSlaReadinessItem(slaView),
      this.buildReportJobsReadinessItem(reportJobs),
      this.buildTenantModulesReadinessItem(tenantModules),
      this.buildPartnerEntryReadinessItem(partnerEntries, resolvedTenantId),
    ];

    const summary: TenantIntegrationReadinessSummary = {
      tenantId: resolvedTenantId,
      items,
      computedAt: new Date().toISOString(),
    };
    return toApiSuccessEnvelope(summary, requestId);
  }

  @Get("tenant/modules")
  @RequireRealms("tenant")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async getTenantModules(
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-tenant-id") headerTenantId?: string,
    @Query("tenantId") queryTenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ): Promise<
    ApiSuccessEnvelope<{
      tenantId: string;
      enabledModules: PlatformTenantModule[];
    }>
  > {
    if (!identity || !identity.actorId?.trim()) {
      throw new ApiRequestError(
        HttpStatus.UNAUTHORIZED,
        "AUTHENTICATION_REQUIRED",
        "Authenticated tenant session is required to read enabled modules.",
      );
    }

    const sessionTenantId = identity.tenantId?.trim() ?? "";
    if (identity.realm !== "tenant" || !sessionTenantId) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "TENANT_SCOPE_MISMATCH",
        "A verified own-tenant session is required to read enabled modules.",
      );
    }

    const normalizedHeaderTenantId = headerTenantId?.trim();
    const normalizedQueryTenantId = queryTenantId?.trim();
    if (
      (normalizedHeaderTenantId &&
        normalizedHeaderTenantId !== sessionTenantId) ||
      (normalizedQueryTenantId && normalizedQueryTenantId !== sessionTenantId)
    ) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "TENANT_SCOPE_MISMATCH",
        "Cross-tenant module access is forbidden. Principal tenantId does not match requested tenantId.",
        {
          targetTenantId:
            normalizedHeaderTenantId &&
            normalizedHeaderTenantId !== sessionTenantId
              ? normalizedHeaderTenantId
              : normalizedQueryTenantId,
          principalTenantId: sessionTenantId,
        },
      );
    }

    this.tenantPartnerService.assertTenantAccessScope(
      sessionTenantId,
      identity,
      "read",
    );

    const tenantModules = await Promise.resolve(
      this.tenantPartnerService.listTenantModulesForReadiness(sessionTenantId),
    );
    const enabledModules = Array.from(
      new Set<PlatformTenantModule>(tenantModules),
    );

    return toApiSuccessEnvelope(
      {
        tenantId: sessionTenantId,
        enabledModules,
      },
      requestId,
    );
  }

  private buildApiKeyReadinessItem(
    apiKeys: ReturnType<TenantPartnerService["listApiKeys"]>,
  ): TenantIntegrationReadinessItem {
    if (apiKeys.length === 0) {
      return {
        subSystem: "api_keys",
        status: "not_provisioned",
        nextAction: {
          action: "issue_api_key",
          enabled: true,
          riskLevel: "medium",
        },
      };
    }

    const usable = apiKeys.filter(
      (apiKey) =>
        (apiKey.status === "active" || apiKey.status === "overlap_active") &&
        !apiKey.revokedAt,
    );

    if (usable.length === 0) {
      return {
        subSystem: "api_keys",
        status: "blocked",
        nextAction: {
          action: "issue_api_key",
          enabled: true,
          riskLevel: "medium",
        },
      };
    }

    const degraded = usable.some(
      (apiKey) => apiKey.signals?.approachingExpiry || apiKey.signals?.dormant,
    );
    return { subSystem: "api_keys", status: degraded ? "partial" : "ready" };
  }

  private buildWebhookReadinessItem(
    webhookEndpoints: ReturnType<TenantPartnerService["listWebhookEndpoints"]>,
  ): TenantIntegrationReadinessItem {
    if (webhookEndpoints.length === 0) {
      return {
        subSystem: "webhooks",
        status: "not_provisioned",
        nextAction: {
          action: "create_webhook_endpoint",
          enabled: true,
          riskLevel: "medium",
        },
      };
    }

    const active = webhookEndpoints.filter(
      (endpoint) => endpoint.status === "active",
    );
    const pending = webhookEndpoints.filter(
      (endpoint) => endpoint.status === "test_pending",
    );

    if (active.length === 0 && pending.length === 0) {
      return {
        subSystem: "webhooks",
        status: "blocked",
        nextAction: {
          action: "create_webhook_endpoint",
          enabled: true,
          riskLevel: "medium",
        },
      };
    }

    if (active.length === 0) {
      // Endpoints exist but have not yet passed a test delivery.
      return { subSystem: "webhooks", status: "partial" };
    }

    const degraded =
      pending.length > 0 ||
      active.some(
        (endpoint) =>
          endpoint.credentialSignals?.expired ||
          endpoint.credentialSignals?.approachingExpiry ||
          endpoint.credentialSignals?.autoRevoked,
      );
    return { subSystem: "webhooks", status: degraded ? "partial" : "ready" };
  }

  private buildNotificationReadinessItem(
    preferences: ReturnType<TenantPartnerService["getNotificationPreferences"]>,
  ): TenantIntegrationReadinessItem {
    const subscriptions = preferences.subscriptions;
    if (subscriptions.length === 0) {
      return {
        subSystem: "notifications",
        status: "not_provisioned",
        nextAction: {
          action: "update_notifications",
          enabled: true,
          riskLevel: "low",
        },
      };
    }

    const enabledCount = subscriptions.filter(
      (subscription) => subscription.enabled,
    ).length;
    if (enabledCount === 0) {
      return {
        subSystem: "notifications",
        status: "blocked",
        nextAction: {
          action: "update_notifications",
          enabled: true,
          riskLevel: "low",
        },
      };
    }

    return {
      subSystem: "notifications",
      status: enabledCount === subscriptions.length ? "ready" : "partial",
    };
  }

  private buildSlaReadinessItem(
    slaView: TenantSlaProfileView,
  ): TenantIntegrationReadinessItem {
    if (!slaView.profile) {
      return {
        subSystem: "sla",
        status: "not_provisioned",
        nextAction: slaView.emptyState?.nextAction ?? {
          action: "update_sla_profile",
          enabled: true,
          riskLevel: "high",
        },
      };
    }

    return { subSystem: "sla", status: "ready" };
  }

  private buildReportJobsReadinessItem(
    reportJobs: ReturnType<TenantPartnerService["listReportJobsForReadiness"]>,
  ): TenantIntegrationReadinessItem {
    if (reportJobs.length === 0) {
      return {
        subSystem: "reports",
        status: "not_provisioned",
        nextAction: {
          action: "create_report_job",
          enabled: true,
          riskLevel: "low",
        },
      };
    }

    const completed = reportJobs.filter((job) => job.status === "completed");
    if (completed.length === 0) {
      const unresolved = reportJobs.some(
        (job) => job.status === "failed" || job.status === "expired",
      );
      if (!unresolved) {
        // Jobs exist but are still pending/queued/running; nothing has
        // failed or expired yet, so this is in-progress, not blocked.
        return { subSystem: "reports", status: "partial" };
      }
      return {
        subSystem: "reports",
        status: "blocked",
        nextAction: {
          action: "create_report_job",
          enabled: true,
          riskLevel: "low",
        },
      };
    }

    const degraded = reportJobs.some(
      (job) => job.status === "failed" || job.status === "expired",
    );
    return { subSystem: "reports", status: degraded ? "partial" : "ready" };
  }

  private buildTenantModulesReadinessItem(
    tenantModules: ReturnType<
      TenantPartnerService["listTenantModulesForReadiness"]
    >,
  ): TenantIntegrationReadinessItem {
    if (tenantModules.length === 0) {
      return { subSystem: "modules", status: "not_provisioned" };
    }

    return { subSystem: "modules", status: "ready" };
  }

  private buildPartnerEntryReadinessItem(
    partnerEntries: PartnerChannelEntryRecord[],
    tenantId: string,
  ): TenantIntegrationReadinessItem {
    const tenantEntries = partnerEntries.filter(
      (entry) => entry.tenantId === tenantId,
    );

    if (tenantEntries.length === 0) {
      return { subSystem: "partner_entries", status: "not_provisioned" };
    }

    const active = tenantEntries.filter(
      (entry) => entry.activeFlag && entry.status === "active",
    );
    return {
      subSystem: "partner_entries",
      status: active.length > 0 ? "ready" : "blocked",
    };
  }

  @Get("tenant/notifications/feed")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  listTenantNotificationFeed(
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    const items = this.tenantPartnerService.listTenantNotifications(
      this.requireTenantId(tenantId, identity),
    );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Post("tenant/notifications")
  updateTenantNotifications(
    @Body() command: UpdateTenantNotificationsCommand,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    return toApiSuccessEnvelope(
      this.tenantPartnerService.updateNotificationPreferences(
        this.requireTenantId(tenantId, identity),
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Get("tenant/webhooks")
  listWebhookEndpoints(
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const items = this.tenantPartnerService.listWebhookEndpoints(
      this.requireTenantId(tenantId),
      identity,
    );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Post("tenant/webhooks")
  async createWebhookEndpoint(
    @Body() command: CreateTenantWebhookEndpointCommand,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.createWebhookEndpoint(
        this.requireTenantId(tenantId, identity),
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Post("tenant/webhooks/test")
  async sendTestWebhook(
    @Body() command: SendTestWebhookCommand,
    @Res({ passthrough: true }) response: PassthroughResponseLike,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("idempotency-key") idempotencyKey?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    const resolvedTenantId = this.requireTenantId(tenantId, identity);
    const result = await this.idempotencyService.execute({
      scope: `tenant:${resolvedTenantId}:webhook_test_send`,
      idempotencyKey,
      tenantId: resolvedTenantId,
      requestPath: "tenant/webhooks/test",
      payload: command,
      execute: async () => ({
        data: (await this.tenantPartnerService.sendTestWebhook(
          resolvedTenantId,
          command,
          requestId,
        )) ?? {
          deliveryId: null,
          httpStatus: 404,
        },
        statusCode: HttpStatus.CREATED,
      }),
    });

    applyIdempotentResponseHeaders(response, result);
    return toApiSuccessEnvelope(result.data, requestId);
  }

  @Post("tenant/webhooks/:webhookId")
  async updateWebhookEndpoint(
    @Param("webhookId") webhookId: string,
    @Body() command: UpdateTenantWebhookEndpointCommand,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.updateWebhookEndpoint(
        this.requireTenantId(tenantId, identity),
        webhookId,
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Delete("tenant/webhooks/:webhookId")
  async deleteWebhookEndpoint(
    @Param("webhookId") webhookId: string,
    @Body() command: DeleteTenantWebhookEndpointCommand,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    return toApiSuccessEnvelope(
      (await this.tenantPartnerService.deleteWebhookEndpoint(
        this.requireTenantId(tenantId, identity),
        webhookId,
        command,
        requestId,
      )) ?? {
        status: "not_found",
      },
      requestId,
    );
  }

  @Post("tenant/webhooks/:webhookId/rotate-secret")
  async rotateWebhookSecret(
    @Param("webhookId") webhookId: string,
    @Body()
    command: {
      secret: string;
      rotationReason?: string;
    },
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: IdentityContext | null,
  ) {
    const result = await this.tenantPartnerService.rotateWebhookSecret(
      this.requireTenantId(tenantId, identity),
      {
        webhookId,
        secret: command.secret,
        ...(command.rotationReason !== undefined
          ? { rotationReason: command.rotationReason }
          : {}),
      },
      requestId,
    );

    return toApiSuccessEnvelope(
      result ?? {
        webhookId: null,
        secretVersion: null,
        httpStatus: 404,
      },
      requestId,
    );
  }

  @Get("tenant/webhooks/deliveries")
  @RequireRealms("tenant", "platform", "ops")
  listWebhookDeliveries(
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const items = this.tenantPartnerService.listWebhookDeliveries(
      this.requireTenantId(tenantId),
      requestId,
      identity,
    );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Get("tenant/webhooks/:webhookId/deliveries")
  @RequireRealms("tenant", "platform", "ops")
  listWebhookDeliveriesByEndpoint(
    @Param("webhookId") webhookId: string,
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const items = this.tenantPartnerService.listWebhookDeliveriesByWebhook(
      this.requireTenantId(tenantId),
      webhookId,
      requestId,
      identity,
    );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Post("tenant/webhooks/:webhookId/deliveries/:deliveryId/retry")
  @RequireRealms("tenant", "platform", "ops")
  async retryWebhookDelivery(
    @Param("webhookId") webhookId: string,
    @Param("deliveryId") deliveryId: string,
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.retryWebhookDelivery(
        this.requireTenantId(tenantId),
        webhookId,
        deliveryId,
        requestId,
        identity,
      ),
      requestId,
    );
  }

  @Get("tenant/mail-deliveries/:deliveryId")
  @RequireRealms("tenant", "platform", "ops")
  async getMailDelivery(
    @Param("deliveryId") deliveryId: string,
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const item = await this.tenantPartnerService.getMailDeliveryReceipt(
      this.requireTenantId(tenantId),
      deliveryId,
      requestId,
      identity,
    );
    if (!item) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "MAIL_DELIVERY_NOT_FOUND",
        "The mail delivery could not be found.",
        { deliveryId },
      );
    }
    return toApiSuccessEnvelope(item, requestId);
  }

  @Get("tenant/sla")
  async getSlaProfile(
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.getSlaProfileForRead(
        this.requireTenantId(tenantId),
      ),
      requestId,
    );
  }

  @Get("tenant/sla/view")
  async getSlaProfileView(
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.getSlaProfileViewFromPersistence(
        this.requireTenantId(tenantId),
      ),
      requestId,
    );
  }

  @Post("tenant/sla")
  async updateSlaProfile(
    @Body() command: UpdateTenantSlaProfileCommand,
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-actor-id") actorId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.tenantPartnerService.updateSlaProfile(
        this.requireTenantId(tenantId, identity),
        command,
        actorId,
        requestId,
        identity,
      ),
      requestId,
    );
  }

  @Post("tenant/sla/recalculate")
  recalculateSlaBookings(
    @Body() command: RecalculateTenantSlaBookingsCommand,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-actor-id") actorId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      this.tenantPartnerService.recalculateSlaBookings(
        this.requireTenantId(tenantId),
        command,
        actorId,
        requestId,
      ),
      requestId,
    );
  }

  @Get("tenant/audit")
  @RequireRealms("tenant", "platform", "ops")
  listTenantAudit(
    @CurrentIdentity() identity: IdentityContext | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const items = this.tenantPartnerService.listTenantAudit(
      this.requireTenantId(tenantId),
      requestId,
      identity,
    );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @OpenRoute()
  @Throttle(OPEN_ROUTE_RATE_LIMIT)
  @Post("partner/entries/:entrySlug/notification-navigation/resolve")
  async resolvePartnerNotificationNavigation(
    @Param("entrySlug") entrySlug: string,
    @Body() command: { rideRef: string; partnerUserRef: string },
    @Req() request?: any,
    @Headers("x-request-id") requestId?: string,
  ) {
    const { rideRef, partnerUserRef } = command;
    if (!rideRef || !partnerUserRef) {
      throw new ApiRequestError(
        400,
        "BAD_REQUEST",
        "rideRef and partnerUserRef are required",
      );
    }

    const apiKey =
      request?.headers?.["x-api-key"] || request?.headers?.["x-tenant-api-key"];
    const allowInternalBootstrap = !apiKey?.trim();

    try {
      if (allowInternalBootstrap) {
        // INTERNAL_KEY_EXCP_001 retired (SEC-INTERNAL-KEY-EXCP-001-WIF-MIGRATION-20261002):
        // this bootstrap branch never matched EXCP_001's registered scope
        // (see docs/02-architecture/internal-key-exceptions.md §10.1 row 4),
        // so it always rejected before the retired key existed and must keep
        // rejecting explicitly now that the key is gone -- no caller may
        // reach this route without a valid partner `x-api-key`/`x-tenant-api-key`.
        throw new ApiRequestError(
          401,
          "INTERNAL_KEY_UNDOCUMENTED",
          "No documented exception metadata found for this route.",
        );
      } else {
        const partnerEntry =
          typeof this.tenantPartnerService.resolvePartnerEntry === "function"
            ? await this.tenantPartnerService.resolvePartnerEntry(entrySlug)
            : await this.tenantPartnerService.getPartnerEntry(entrySlug);
        if (!partnerEntry) throw new Error("Entry not found");

        if (
          typeof this.tenantPartnerService
            .resolvePartnerBootstrapAuthentication === "function"
        ) {
          await this.tenantPartnerService.resolvePartnerBootstrapAuthentication(
            {
              entrySlug,
              apiKey: apiKey ?? "",
            },
            requestId,
          );
        } else {
          this.tenantPartnerService.authenticatePartnerBootstrap(
            {
              entrySlug,
              apiKey: apiKey ?? "",
            },
            requestId,
          );
        }
      }

      if (!this.partnerNotificationNavigationRepository) {
        throw new Error("PartnerNotificationNavigationRepository is required");
      }
      const route =
        await this.partnerNotificationNavigationRepository.resolveRoute(
          entrySlug,
          rideRef,
          partnerUserRef,
        );

      if (!route) {
        throw new Error("Route not found");
      }

      const partnerEntry =
        typeof this.tenantPartnerService.resolvePartnerEntry === "function"
          ? await this.tenantPartnerService.resolvePartnerEntry(entrySlug)
          : await this.tenantPartnerService.getPartnerEntry(entrySlug);
      if (!partnerEntry) throw new Error("Entry not found");

      // Cross-tenant bounds check
      if (
        route.tenantId !== partnerEntry.tenantId ||
        route.partnerId !== partnerEntry.partnerId
      ) {
        throw new Error("Route does not belong to the active tenant/partner");
      }

      if (!this.partnerUserIdentityLinkRepository) {
        throw new Error("PartnerUserIdentityLinkRepository is required");
      }
      const link = await this.partnerUserIdentityLinkRepository.find(
        entrySlug,
        partnerUserRef,
      );
      if (
        !link ||
        link.status !== "active" ||
        link.drtsPassengerId !== route.drtsPassengerId
      ) {
        throw new Error("Identity link revoked or passenger mismatch");
      }

      const entryHost = partnerEntry.entryHost;
      if (!entryHost) {
        throw new Error("Partner entry not configured for embedded navigation");
      }

      const screen =
        route.status === "completed"
          ? "receipt"
          : route.status === "cancelled" ||
              route.status === "dispatch_failed" ||
              route.status === "dispatch_timeout" ||
              route.status === "no_supply"
            ? "cancelled"
            : "trip";

      const artifactCommand = {
        entrySlug,
        entryHost,
        partnerUserRef,
        apiKey,
        navigationContext: { orderId: route.orderId, screen },
      };

      const handoffArtifact =
        await this.tenantPartnerService.issueReferralEmbedHandoffArtifact(
          artifactCommand,
          requestId,
          { allowInternalBootstrap },
        );

      const bffBaseUrl =
        process.env.DRTS_REFERRAL_EMBED_BASE_URL ||
        `https://refer.smarttransport.tw`;
      const destinationUrl = `${bffBaseUrl}/api/referral/notification-navigation?artifact=${handoffArtifact.artifact}&entrySlug=${entrySlug}`;

      return toApiSuccessEnvelope(
        { handoffArtifact, destinationUrl },
        requestId,
      );
    } catch {
      throw new ApiRequestError(
        403,
        "FORBIDDEN",
        "Notification link is invalid or expired.",
      );
    }
  }
}
