import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  Optional,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";

import { ApiRequestError } from "../api-envelope";
import { DriverDeviceSessionService } from "../../modules/auth/driver-device-session.service";
import { AuditNotificationService } from "../../modules/audit-notification/audit-notification.service";
import { IAPSubjectAdapter } from "../../modules/auth/iap-subject.adapter";
import { extractIapJwtAssertion } from "@drts/control-plane-auth";
import { resolveIapExpectedAudience } from "./iap-expected-audience";
import {
  AUTH_ALLOWED_REALMS_KEY,
  AUTH_OPEN_ROUTE_KEY,
  AUTH_REQUIRED_SCOPES_KEY,
  AUTH_ROUTE_READ_METHODS,
  AUTH_VOICE_CAPABILITY_ROUTE_KEY,
  isAgencyAllowedWriteRoute,
} from "./auth.constants";
import type {
  AuthenticatedRequestLike,
  BootstrapRequestIdentity,
  RequestIdentity,
} from "./auth.types";
import { extractBootstrapRequestIdentity } from "./auth.extractor";
import {
  resolveRouteAuthPolicy,
  VOICE_WORKLOAD_ROUTE_KEY,
} from "./auth.policy";
import { JwtAuthService } from "./jwt-auth.service";
import { PassengerAccountService } from "../../modules/passenger-app/account/passenger-account.service";
import {
  isFacebookDataDeletionRequest,
  verifyGoogleAssertionOrInternalKey,
} from "./internal-key.middleware";
import { StepUpProofService } from "./step-up-proof.service";
import { detectAuthEnvironment } from "../../config/auth-startup-config";
import { SecurityEventsService } from "../../modules/security-events/security-events.service";
import {
  GOOGLE_WORKLOAD_IDENTITY_HEADER,
  GoogleWorkloadIdentityAdapter,
} from "../../modules/auth/google-workload-identity.adapter";
import { AgencyAccessAuditService } from "../../modules/agency-access/agency-access-audit.service";

function asHeaderRecord(
  headers: unknown,
): Record<string, string | string[] | undefined> {
  if (!headers || typeof headers !== "object") {
    return {};
  }

  return headers as Record<string, string | string[] | undefined>;
}

function asQueryRecord(
  query: unknown,
): Record<string, string | string[] | undefined> {
  if (!query || typeof query !== "object") {
    return {};
  }

  return query as Record<string, string | string[] | undefined>;
}

function normalizeRoutePath(url: string): string {
  return url.split("?", 1)[0]?.replace(/^\/+/, "") ?? "";
}

function isSseBootstrapQueryRoute(method: string, url: string): boolean {
  if (method.toUpperCase() !== "GET") {
    return false;
  }

  const routePath = normalizeRoutePath(url).replace(/^api\/+/, "");
  return (
    routePath === "driver/task-events" || routePath === "ops/dispatch-events"
  );
}

function mergeSseBootstrapQueryIdentity(
  headers: Record<string, string | string[] | undefined>,
  query: Record<string, string | string[] | undefined>,
): Record<string, string | string[] | undefined> {
  const merged = { ...headers };
  const queryKeyMap: Record<string, string> = {
    actorType: "x-actor-type",
    actorId: "x-actor-id",
    realm: "x-realm",
    tenantId: "x-tenant-id",
    roles: "x-roles",
    roleFamilies: "x-role-families",
    scopes: "x-scopes",
    requestId: "x-request-id",
  };

  for (const [queryKey, headerKey] of Object.entries(queryKeyMap)) {
    if (merged[headerKey]) {
      continue;
    }
    const value = query[queryKey];
    if (value) {
      merged[headerKey] = value;
    }
  }

  return merged;
}

function includesAll(haystack: string[], needles: string[]): boolean {
  return needles.every((needle) => haystack.includes(needle));
}

function mergeUnique<T>(...values: readonly T[][]): T[] {
  return [...new Set(values.flat())];
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof (value as Promise<T> | null)?.then === "function";
}

function extractBearerToken(
  headers: Record<string, string | string[] | undefined>,
): string | null {
  const authHeader =
    headers["x-drts-authorization"] ?? headers["authorization"];
  const value = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (!value || !value.startsWith("Bearer ")) return null;
  return value.slice(7).trim() || null;
}

function hasControlPlaneInnerBearer(
  headers: Record<string, string | string[] | undefined>,
): boolean {
  const value = headers["x-drts-authorization"];
  const header = Array.isArray(value) ? value[0] : value;
  return Boolean(header?.startsWith("Bearer "));
}

// x-tenant-id is a tenant *resource selector*, not an identity/auth header:
// it must not trip the strict-environment bootstrap-header rejection, or a
// valid Bearer-authenticated request carrying it (as tenant-scoped routes
// require) would be rejected before the token is ever verified.
function hasBootstrapAuthSignal(
  headers: Record<string, string | string[] | undefined>,
): boolean {
  return [
    "x-actor-type",
    "x-actor-id",
    "x-realm",
    "x-roles",
    "x-role-families",
    "x-scopes",
    "x-auth-mode",
    "x-partner-id",
    "x-partner-program-id",
    "x-partner-entry-slug",
  ].some((key) => {
    const value = headers[key];
    return Array.isArray(value)
      ? value.some((entry) => Boolean(entry?.trim()))
      : typeof value === "string" && value.trim().length > 0;
  });
}

function isStrictAuthEnvironment(): boolean {
  const environment = detectAuthEnvironment(process.env);
  return environment === "production" || environment === "staging";
}

// Cloud Scheduler (like the Cloud Run metadata server InternalKeyMiddleware
// already tolerates) caches and reuses the identical OIDC ID token across
// every trigger firing for most of its validity window, not just concurrent
// requests on one firing. These scheduled-task routes are safe to accept
// that same token repeatedly: both are idempotent sweeps with no side effect
// tied to "this exact assertion has never been seen before", unlike
// `POST /api/auth/token` (session issuance, must stay one-time-use) or the
// identity privileged-role-grant expiry sweep (kept strict pending its own
// idempotency review). Route-scope/audience/issuer/email checks below still
// run unchanged; only the one-time-use ledger write is skipped for these.
const REPLAY_TOLERANT_SYSTEM_ROUTE_KEYS = new Set([
  "internal:scheduled-tasks:mail-outbox:drain",
  "internal:scheduled-tasks:driver-onboarding-notifications:drain",
  "internal:scheduled-tasks:approval-timeout-reminders:run",
  "internal:scheduled-tasks:billing-monthly:run",
  "internal:scheduled-tasks:regulatory-expiry:run",
  // GoogleMetadataIdentityTokenSource caches one ID token across admission,
  // session reads and PBX commands. It authenticates the worker, not a single
  // command. Only the enumerated workload routes skip assertion consumption.
  // Each request still verifies the token, registry, route and IAM scope;
  // per-call proofs and command idempotency remain with the handlers.
  VOICE_WORKLOAD_ROUTE_KEY,
]);

interface ResolvedBootstrapAuthPolicy {
  requiredScopes: string[];
  allowedRealms: string[];
  routeKey?: string;
}

@Injectable()
export class BootstrapAuthGuard implements CanActivate {
  private readonly logger = new Logger(BootstrapAuthGuard.name);

  constructor(
    private readonly reflector: Reflector,
    @Optional() private readonly jwtAuthService?: JwtAuthService,
    @Optional()
    private readonly driverDeviceSessionService?: DriverDeviceSessionService,
    @Optional()
    private readonly auditNotificationService?: AuditNotificationService,
    @Optional()
    private readonly iapSubjectAdapter?: IAPSubjectAdapter,
    @Optional() private readonly securityEventsService?: SecurityEventsService,
    @Optional()
    private readonly stepUpProofService?: StepUpProofService,
    @Optional()
    private readonly googleWorkloadIdentityAdapter?: GoogleWorkloadIdentityAdapter,
    @Optional()
    private readonly passengerAccountService?: PassengerAccountService,
    @Optional()
    private readonly agencyAccessAuditService?: AgencyAccessAuditService,
  ) {}

  canActivate(context: ExecutionContext): boolean | Promise<boolean> {
    const request = context
      .switchToHttp()
      .getRequest<AuthenticatedRequestLike>();
    const requestUrl = request.originalUrl ?? request.url ?? "";
    const baseHeaders = asHeaderRecord(request.headers);
    const strictEnvironment = isStrictAuthEnvironment();

    if (strictEnvironment && hasBootstrapAuthSignal(baseHeaders)) {
      throw new ApiRequestError(
        401,
        "AUTH_BOOTSTRAP_HEADERS_FORBIDDEN",
        "Bootstrap identity headers are disabled in strict auth environments.",
        {
          route: request.originalUrl ?? request.url,
          method: request.method ?? "GET",
        },
      );
    }

    const isOpenRoute =
      this.reflector.getAllAndOverride<boolean>(AUTH_OPEN_ROUTE_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? false;

    const passengerPath = normalizeRoutePath(requestUrl)
      .replace(/^api\/+/, "")
      .replace(/\/+$/, "");
    if (
      (passengerPath === "passenger-app" ||
        passengerPath.startsWith("passenger-app/")) &&
      !passengerPath.startsWith("passenger-app/platform/")
    ) {
      // No bootstrap/IAP/legacy IAM fallback for first-party passengers, even in dev.
      if (hasBootstrapAuthSignal(baseHeaders)) {
        throw new ApiRequestError(
          401,
          "unauthorized",
          "Passenger bootstrap headers are forbidden.",
        );
      }
      return this.activatePassenger(
        request,
        baseHeaders,
        isOpenRoute,
        this.reflector.getAllAndOverride<string[]>(AUTH_ALLOWED_REALMS_KEY, [
          context.getHandler(),
          context.getClass(),
        ]) ?? [],
        this.reflector.getAllAndOverride<string[]>(AUTH_REQUIRED_SCOPES_KEY, [
          context.getHandler(),
          context.getClass(),
        ]) ?? [],
      );
    }

    if (isOpenRoute) {
      // Only a marked method can delegate its bearer to a voice verifier.
      // Do not interpret a session capability as an IAM or anonymous identity.
      if (
        this.reflector.getAllAndOverride<boolean>(
          AUTH_VOICE_CAPABILITY_ROUTE_KEY,
          [context.getHandler()],
        )
      ) {
        delete request.identity;
        return true;
      }
      const resolution = this.populateOpenRouteIdentity(
        request,
        baseHeaders,
        requestUrl,
      );
      return isPromiseLike(resolution) ? resolution.then(() => true) : true;
    }

    const routePolicy = resolveRouteAuthPolicy(
      request.method ?? "GET",
      requestUrl,
    );
    const decoratorScopes =
      this.reflector.getAllAndOverride<string[]>(AUTH_REQUIRED_SCOPES_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? [];
    const decoratorRealms =
      this.reflector.getAllAndOverride<string[]>(AUTH_ALLOWED_REALMS_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? [];
    const mergedScopes = mergeUnique(
      routePolicy?.requiredScopes ?? [],
      decoratorScopes,
    );
    const mergedRealms = mergeUnique(
      routePolicy?.allowedRealms ?? [],
      decoratorRealms,
    );
    let policy =
      mergedScopes.length > 0 || mergedRealms.length > 0
        ? {
            requiredScopes: mergedScopes,
            allowedRealms: mergedRealms,
            description: routePolicy
              ? routePolicy.description
              : "Decorator-authenticated route",
            routeKey: routePolicy?.routeKey ?? "decorator",
          }
        : null;

    // Every controller route is either explicitly public, covered by a route
    // policy/decorator, or (outside strict deployments) is an authenticated
    // fallback. Strict environments deliberately do not have a permissive
    // fallback: a newly added route must be classified before it can serve.
    if (!policy) {
      if (strictEnvironment) {
        throw new ApiRequestError(
          403,
          "AUTH_ROUTE_UNCLASSIFIED",
          "This route is not classified for strict environment authorization.",
          {
            route: request.originalUrl ?? request.url,
            method: request.method ?? "GET",
          },
        );
      }
      policy = {
        requiredScopes: [],
        allowedRealms: [],
        description: "Default authenticated controller route",
        routeKey: "default-authenticated",
      };
    }

    // IAP workforce subject resolution if IAP assertion is present
    const rawIapAssertion = extractIapJwtAssertion(baseHeaders);
    if (rawIapAssertion && this.iapSubjectAdapter) {
      return this.resolveIapAssertionAndActivate(request, baseHeaders, policy);
    }

    return this.activateNonIap(request, baseHeaders, requestUrl, policy);
  }

  private async activatePassenger(
    request: AuthenticatedRequestLike,
    headers: Record<string, string | string[] | undefined>,
    open: boolean,
    decoratedRealms: string[],
    requiredScopes: string[],
  ): Promise<boolean> {
    // Clear any earlier identity; only the verified session below may populate it.
    delete request.identity;
    if (
      open &&
      isFacebookDataDeletionRequest(
        request.method ?? "GET",
        request.originalUrl ?? request.url ?? "",
      )
    ) {
      // Meta has no BFF credential. These exact OpenRoutes authenticate their
      // signed_request or receipt HMAC in the controller, independently of any
      // passenger Bearer. Bootstrap identity headers were already rejected.
      return true;
    }
    const token = extractBearerToken(headers);
    if (token && this.passengerAccountService) {
      const identity =
        await this.passengerAccountService.authenticateAccessToken(token);
      if (identity) {
        if (
          !open &&
          decoratedRealms.length &&
          !decoratedRealms.includes("passenger")
        ) {
          throw new ApiRequestError(
            403,
            "AUTH_REALM_DENIED",
            "Passenger realm is not allowed for this route.",
          );
        }
        if (!open && requiredScopes.length) {
          throw new ApiRequestError(
            403,
            "AUTH_SCOPE_DENIED",
            "Passenger session has no IAM scopes.",
          );
        }
        request.identity = identity;
        return true;
      }
    }
    if (open) {
      // Middleware permits Bearer requests because the guard is responsible for verification.
      // Revalidate the BFF credential without that bypass: arbitrary Bearer must not open a strict route.
      await verifyGoogleAssertionOrInternalKey(
        {
          ...request,
          headers: {
            ...headers,
            ...(token && !headers[GOOGLE_WORKLOAD_IDENTITY_HEADER]
              ? { [GOOGLE_WORKLOAD_IDENTITY_HEADER]: token }
              : {}),
          },
        },
        process.env.DRTS_INTERNAL_KEY,
        {
          ...(this.googleWorkloadIdentityAdapter
            ? {
                googleWorkloadIdentityAdapter:
                  this.googleWorkloadIdentityAdapter,
              }
            : {}),
        },
      );
      // Link/verify flows must still require an active identity in their purpose-bound transaction.
      return true;
    }
    throw new ApiRequestError(
      401,
      "unauthorized",
      "An active passenger session is required.",
    );
  }

  private async resolveIapAssertionAndActivate(
    request: AuthenticatedRequestLike,
    baseHeaders: Record<string, string | string[] | undefined>,
    policy: { requiredScopes: string[]; allowedRealms: string[] } | null,
  ): Promise<boolean> {
    const authEnvironment = detectAuthEnvironment(process.env);
    const isStrictIap =
      process.env.STRICT_IAP_MODE === "true" ||
      authEnvironment === "production" ||
      authEnvironment === "staging";
    const expectedAudience = resolveIapExpectedAudience(process.env);
    const expectedIssuer = process.env.IAP_EXPECTED_ISSUER;
    const jwtSecretOrPublicKey =
      process.env.IAP_JWT_SECRET_OR_PUBLIC_KEY || process.env.IAP_JWT_SECRET;

    const resolved = await this.iapSubjectAdapter!.resolveSubject(baseHeaders, {
      strictIapMode: isStrictIap,
      ...(expectedAudience ? { expectedAudience } : {}),
      ...(expectedIssuer ? { expectedIssuer } : {}),
      ...(jwtSecretOrPublicKey ? { jwtSecretOrPublicKey } : {}),
    });

    const identity: BootstrapRequestIdentity = {
      authMode: "jwt_bearer",
      actorType:
        resolved.membership.realm === "platform"
          ? "platform_admin"
          : "ops_user",
      actorId: resolved.principal.principalId,
      subject: resolved.principal.subject,
      realm: resolved.membership.realm as "platform" | "ops",
      tenantId: null,
      principalId: resolved.principal.principalId,
      membershipId: resolved.membership.membershipId,
      // The IAP path has no durable session record yet (that lands with the
      // identity session store), so the membership is the session binding a
      // step-up proof can be tied to.
      sessionId: `iap:${resolved.membership.membershipId}`,
      tokenVersion: resolved.tokenVersion,
      // Server-owned authentication evidence from the verified IAP assertion.
      // The step-up policy reads these; a caller cannot supply them. Without
      // them `verified_iap_workforce` could never satisfy a rule, so the
      // enforcement below would be unclearable rather than merely strict.
      authTime: resolved.authTime,
      amr: resolved.authMethods,
      acr: resolved.assurance,
      roleFamilies: [resolved.membership.realm as "platform" | "ops"],
      roles: resolved.effectiveRoles,
      scopes: resolved.effectiveScopes,
      requestId: (baseHeaders["x-request-id"] as string | undefined) ?? null,
    };

    request.identity = identity;
    if (policy) {
      try {
        this.assertRealmAllowed(identity, policy.allowedRealms, request);
        this.assertScopesAllowed(identity, policy.requiredScopes, request);
        // Privileged actions are gated on the IAP path too. Without this the
        // verified-workforce route would be the one way into a privileged
        // action with no step-up proof.
        this.stepUpProofService?.assertRequestSatisfied(identity, request);
      } catch (error) {
        this.recordAuthorizationDenialAudit(identity, request, error);
        throw error;
      }
    }
    return true;
  }

  private activateNonIap(
    request: AuthenticatedRequestLike,
    baseHeaders: Record<string, string | string[] | undefined>,
    requestUrl: string,
    policy: ResolvedBootstrapAuthPolicy | null,
  ): boolean | Promise<boolean> {
    const strictEnvironment = isStrictAuthEnvironment();
    // JWT fast-path: verify Bearer token if present
    if (this.jwtAuthService) {
      const token = extractBearerToken(baseHeaders);
      if (token) {
        return this.jwtAuthService
          .verifyAccessToken(token, {
            allowControlPlaneProxyToken:
              hasControlPlaneInnerBearer(baseHeaders),
          })
          .then(async (payload) => {
            if (!payload) {
              // Passenger JWTs have a separate issuer/audience and must also
              // prove a live account/session. Only explicitly allowed shared
              // utilities may use this fallback; legacy IAM stays unchanged.
              if (policy?.allowedRealms.includes("passenger")) {
                const passengerIdentity =
                  await this.passengerAccountService?.authenticateAccessToken(
                    token,
                  );
                if (passengerIdentity) {
                  this.assertRealmAllowed(
                    passengerIdentity,
                    policy.allowedRealms,
                    request,
                  );
                  this.assertScopesAllowed(
                    passengerIdentity,
                    policy.requiredScopes,
                    request,
                  );
                  request.identity = passengerIdentity;
                  return true;
                }
              }
              const workloadIdentity = policy
                ? await this.tryGoogleWorkloadIdentityFallback(
                    token,
                    requestUrl,
                    request.method ?? "GET",
                    policy,
                  )
                : null;
              if (!workloadIdentity || !policy) {
                throw new ApiRequestError(
                  401,
                  "JWT_INVALID",
                  "Bearer token is invalid or expired.",
                  { route: requestUrl },
                );
              }
              request.identity = workloadIdentity;
              try {
                this.assertRealmAllowed(
                  workloadIdentity,
                  policy.allowedRealms,
                  request,
                );
                this.assertScopesAllowed(
                  workloadIdentity,
                  policy.requiredScopes,
                  request,
                );
                this.stepUpProofService?.assertRequestSatisfied(
                  workloadIdentity,
                  request,
                );
              } catch (error) {
                this.recordAuthorizationDenialAudit(
                  workloadIdentity,
                  request,
                  error,
                );
                throw error;
              }
              return true;
            }

            const identity = this.jwtAuthService!.toRequestIdentity(payload);
            this.assertDriverProvisioningRoute(identity, request);
            request.identity = identity;
            if (identity.breakGlassGrantId) {
              this.securityEventsService?.recordEvent({
                actorId: identity.actorId,
                actorType: identity.actorType,
                subjectId: identity.principalId ?? identity.actorId,
                realm: identity.realm,
                tenantId: identity.tenantId,
                partnerId: identity.partnerId ?? null,
                eventType: "break_glass.used",
                eventFamily: "break_glass",
                outcome: "success",
                severity: "critical",
                targetType: "break_glass_grant",
                targetId: identity.breakGlassGrantId,
                sessionId: identity.sessionId ?? null,
                tokenId: identity.tokenId ?? null,
                authMethods: identity.amr ?? [],
                sourceIp: null,
                userAgent: null,
                requestId: identity.requestId,
                traceId: null,
                reasonCode: "BREAK_GLASS_USE",
                approvalId: null,
                beforeSummary: null,
                afterSummary: null,
                maskedContext: { grantId: identity.breakGlassGrantId },
              });
            }
            if (policy) {
              try {
                this.assertAgencyRouteBoundary(identity, policy, request);
                this.assertRealmAllowed(
                  identity,
                  policy.allowedRealms,
                  request,
                );
                this.assertScopesAllowed(
                  identity,
                  policy.requiredScopes,
                  request,
                );
                this.stepUpProofService?.assertRequestSatisfied(
                  identity,
                  request,
                );
              } catch (error) {
                this.recordAuthorizationDenialAudit(identity, request, error);
                await this.recordAgencyAuthorizationDenial(
                  identity,
                  request,
                  policy,
                  error,
                );
                throw error;
              }
            }
            return true;
          });
      }
    }
    const headers = isSseBootstrapQueryRoute(
      request.method ?? "GET",
      requestUrl,
    )
      ? mergeSseBootstrapQueryIdentity(
          baseHeaders,
          asQueryRecord((request as { query?: unknown }).query),
        )
      : baseHeaders;

    const bootstrapIdentity = extractBootstrapRequestIdentity(headers, {
      allowAnonymous: false,
      method: request.method ?? undefined,
      requestUrl: requestUrl || undefined,
    });

    if (strictEnvironment && bootstrapIdentity) {
      throw new ApiRequestError(
        401,
        "AUTH_BOOTSTRAP_HEADERS_FORBIDDEN",
        "Bootstrap identity headers are disabled in strict auth environments.",
        {
          route: request.originalUrl ?? request.url,
          method: request.method ?? "GET",
        },
      );
    }

    if (!policy) {
      const anonymousIdentity = extractBootstrapRequestIdentity(headers, {
        allowAnonymous: true,
        method: request.method ?? undefined,
        requestUrl: requestUrl || undefined,
      });
      if (anonymousIdentity) {
        request.identity = anonymousIdentity;
      }
      return true;
    }
    const identity = bootstrapIdentity;

    if (!identity) {
      throw new ApiRequestError(
        401,
        "AUTH_REQUIRED",
        "Bearer token or bootstrap auth headers are required for this route.",
        {
          route: request.originalUrl ?? request.url,
          method: request.method ?? "GET",
          requiredScopes: policy.requiredScopes,
          allowedRealms: policy.allowedRealms,
        },
      );
    }

    request.identity = identity;
    try {
      this.assertAgencyRouteBoundary(identity, policy, request);
      this.assertRealmAllowed(identity, policy.allowedRealms, request);
      this.assertScopesAllowed(identity, policy.requiredScopes, request);
      this.stepUpProofService?.assertRequestSatisfied(identity, request);
    } catch (error) {
      this.recordAuthorizationDenialAudit(identity, request, error);
      if (identity.realm === "agency") {
        return this.recordAgencyAuthorizationDenial(
          identity,
          request,
          policy,
          error,
        ).then(() => {
          throw error;
        });
      }
      throw error;
    }

    return true;
  }

  private populateOpenRouteIdentity(
    request: AuthenticatedRequestLike,
    baseHeaders: Record<string, string | string[] | undefined>,
    requestUrl: string,
  ): void | Promise<void> {
    const strictEnvironment = isStrictAuthEnvironment();
    if (this.jwtAuthService) {
      const token = extractBearerToken(baseHeaders);
      if (token) {
        return this.jwtAuthService
          .verifyAccessToken(token, {
            allowControlPlaneProxyToken:
              hasControlPlaneInnerBearer(baseHeaders),
          })
          .then((payload) => {
            if (!payload) {
              throw new ApiRequestError(
                401,
                "JWT_INVALID",
                "Bearer token is invalid or expired.",
                { route: requestUrl },
              );
            }
            const identity = this.jwtAuthService!.toRequestIdentity(payload);
            this.assertDriverProvisioningRoute(identity, request);
            this.assertAgencyOpenRouteBoundary(identity, request);
            request.identity = identity;
          });
      }
    }

    const bootstrapIdentity = extractBootstrapRequestIdentity(baseHeaders, {
      allowAnonymous: false,
      method: request.method ?? undefined,
      requestUrl: requestUrl || undefined,
    });
    if (strictEnvironment && bootstrapIdentity) {
      throw new ApiRequestError(
        401,
        "AUTH_BOOTSTRAP_HEADERS_FORBIDDEN",
        "Bootstrap identity headers are disabled in strict auth environments.",
        {
          route: request.originalUrl ?? request.url,
          method: request.method ?? "GET",
        },
      );
    }

    const anonymousIdentity = extractBootstrapRequestIdentity(baseHeaders, {
      allowAnonymous: true,
      method: request.method ?? undefined,
      requestUrl: requestUrl || undefined,
    });
    if (anonymousIdentity) {
      request.identity = anonymousIdentity;
    }
  }

  // A realm/scope denial on an authenticated identity is a governance-relevant
  // security event; record it so the audit trail covers rejected/denied
  // control-plane attempts (not just successful mutations). Only AUTH_REALM_DENIED
  // / AUTH_SCOPE_DENIED are audited; other failures propagate untouched.
  private recordAuthorizationDenialAudit(
    identity: BootstrapRequestIdentity,
    request: AuthenticatedRequestLike,
    error: unknown,
  ) {
    if (!this.auditNotificationService) {
      return;
    }
    const code =
      error instanceof ApiRequestError
        ? ((error.getResponse() as { error?: { code?: string } })?.error
            ?.code ?? null)
        : null;
    if (code !== "AUTH_REALM_DENIED" && code !== "AUTH_SCOPE_DENIED") {
      return;
    }
    // The audit actorType union excludes driver_user; coerce that lone case.
    const auditActorType =
      identity.actorType === "driver_user" ? "system" : identity.actorType;
    const method = (request.method ?? "GET").toUpperCase();
    const rawPath =
      (request.originalUrl ?? request.url ?? "").split("?")[0] ?? "";
    const routePath = rawPath
      .replace(/^\/+/, "")
      .replace(/^api\/+/, "")
      .replace(/\/+$/, "");
    // Map denied control-plane mutations to a semantic reject action so the
    // governance audit trail names the operation that was blocked; other routes
    // fall back to the generic marker.
    const denialActionByRoute: Record<string, string> = {
      "POST platform-admin/tenants": "reject_platform_tenant_create",
      "POST platform-admin/pricing-rules": "reject_platform_pricing_publish",
    };
    const denialAction =
      denialActionByRoute[`${method} ${routePath}`] ?? "reject_authorization";
    try {
      this.auditNotificationService.recordAuditLog({
        actorId: identity.actorId ?? null,
        actorType: auditActorType,
        tenantId: identity.tenantId ?? null,
        moduleName: "auth",
        actionName: denialAction,
        resourceType: "route",
        resourceId: `${request.method ?? "GET"} ${
          request.originalUrl ?? request.url ?? ""
        }`,
        newValuesSummary: {
          errorCode: code,
          realm: identity.realm,
        },
      });
    } catch {
      // never let audit recording mask the original authorization error
    }
  }

  // Cloud Scheduler's native OIDC auth always presents its token as
  // `Authorization: Bearer <token>` (there is no way to redirect it to the
  // custom x-drts-google-id-token header GoogleWorkloadIdentityAdapter was
  // originally built for). A Google-signed token never verifies as this
  // app's own JWT, so the fast path above always resolves `payload` to null
  // for it; this fallback re-offers that same bearer token to the adapter
  // before giving up. It is deliberately gated to routes whose resolved
  // policy allows *only* the "system" realm (e.g. the scheduled-task
  // triggers below) so a Google-verified service principal can never reach a
  // user-facing tenant/ops/platform/driver/partner route this way, and any
  // adapter failure (bad signature, wrong audience, unregistered principal,
  // replay) falls through to the caller's original JWT_INVALID rejection
  // rather than a different or looser error.
  private async tryGoogleWorkloadIdentityFallback(
    token: string,
    requestUrl: string,
    requestMethod: string,
    policy: ResolvedBootstrapAuthPolicy,
  ): Promise<BootstrapRequestIdentity | null> {
    if (
      !this.googleWorkloadIdentityAdapter ||
      policy.allowedRealms.length !== 1 ||
      policy.allowedRealms[0] !== "system"
    ) {
      return null;
    }

    const enforceReplayProtection = policy.routeKey
      ? !REPLAY_TOLERANT_SYSTEM_ROUTE_KEYS.has(policy.routeKey)
      : true;

    try {
      const resolved =
        await this.googleWorkloadIdentityAdapter.verifyServicePrincipal(
          { [GOOGLE_WORKLOAD_IDENTITY_HEADER]: token },
          { requestPath: requestUrl, requestMethod, enforceReplayProtection },
        );
      return {
        authMode: "jwt_bearer",
        actorType: "system",
        actorId: resolved.actorId,
        principalId: resolved.principalId,
        subject: resolved.subject,
        realm: "system",
        tenantId: null,
        roleFamilies: [],
        roles: resolved.roles,
        scopes: resolved.scopes,
        requestId: null,
        issuer: "https://accounts.google.com",
        authTime: resolved.authTime,
      };
    } catch (error) {
      // Never log the token itself; the reason code is enough to diagnose a
      // rejected scheduler/service trigger without leaking bearer material.
      const reasonCode =
        error instanceof ApiRequestError ? error.code : "UNKNOWN_ERROR";
      this.logger.warn(
        `[AUTH_GOOGLE_WORKLOAD_IDENTITY_FALLBACK_DENIED] reason=${reasonCode} route=${requestMethod} ${requestUrl}`,
      );
      return null;
    }
  }

  private assertDriverProvisioningRoute(
    identity: BootstrapRequestIdentity,
    request: AuthenticatedRequestLike,
  ) {
    if (identity.driverProvisioningDriverId === undefined) return;
    const path = normalizeRoutePath(
      request.originalUrl ?? request.url ?? "",
    ).replace(/^api\/+/, "");
    const route = `${(request.method ?? "GET").toUpperCase()} ${path}`;
    const allowed = [
      "GET auth/session",
      "POST auth/driver/device/invite",
      "POST auth/driver/device/invite/revoke",
    ];
    if (
      identity.actorType !== "system" ||
      identity.realm !== "system" ||
      !identity.driverProvisioningDriverId ||
      !allowed.includes(route)
    ) {
      throw new ApiRequestError(
        403,
        "AUTH_SCOPE_DENIED",
        "Driver provisioning sessions cannot access this route.",
      );
    }
  }

  /**
   * BUREAU-R13 §2.6 deny-by-default for the agency realm. An agency session
   * may only reach a route whose resolved policy explicitly names `agency`
   * (an empty realm list or the non-strict `default-authenticated` fallback
   * is a denial, not an allowance), and only with a read method unless the
   * exact route is in AGENCY_WRITE_ROUTE_ALLOWLIST. Other realms are untouched.
   */
  private assertAgencyRouteBoundary(
    identity: RequestIdentity,
    policy: ResolvedBootstrapAuthPolicy,
    request: AuthenticatedRequestLike,
  ) {
    if (identity.realm !== "agency") {
      return;
    }
    const method = (request.method ?? "GET").toUpperCase();
    const routePath = normalizeRoutePath(
      request.originalUrl ?? request.url ?? "",
    )
      .replace(/^api\/+/, "")
      .replace(/\/+$/, "");
    if (
      policy.routeKey === "default-authenticated" ||
      !policy.allowedRealms.includes("agency")
    ) {
      throw new ApiRequestError(
        403,
        "AUTH_REALM_DENIED",
        "Agency sessions may only access routes explicitly classified for the agency realm.",
        {
          route: request.originalUrl ?? request.url,
          method,
          realm: identity.realm,
        },
      );
    }
    if (
      !AUTH_ROUTE_READ_METHODS.has(method) &&
      !isAgencyAllowedWriteRoute(method, routePath)
    ) {
      throw new ApiRequestError(
        403,
        "AUTH_REALM_DENIED",
        "Agency sessions are read-only.",
        {
          route: request.originalUrl ?? request.url,
          method,
          realm: identity.realm,
        },
      );
    }
  }

  /** Open routes stay public, but an agency bearer never turns one into a write. */
  private assertAgencyOpenRouteBoundary(
    identity: RequestIdentity,
    request: AuthenticatedRequestLike,
  ) {
    if (identity.realm !== "agency") {
      return;
    }
    const method = (request.method ?? "GET").toUpperCase();
    const routePath = normalizeRoutePath(
      request.originalUrl ?? request.url ?? "",
    )
      .replace(/^api\/+/, "")
      .replace(/\/+$/, "");
    if (
      !AUTH_ROUTE_READ_METHODS.has(method) &&
      !isAgencyAllowedWriteRoute(method, routePath)
    ) {
      throw new ApiRequestError(
        403,
        "AUTH_REALM_DENIED",
        "Agency sessions are read-only.",
        { route: request.originalUrl ?? request.url, method },
      );
    }
  }

  /**
   * §5.3: a realm/scope denial of an agency session on an agency data route
   * is itself an access-log entry (outcome = denied). The guard still throws
   * the original authorization error whether or not the write succeeds.
   */
  private async recordAgencyAuthorizationDenial(
    identity: RequestIdentity,
    request: AuthenticatedRequestLike,
    policy: ResolvedBootstrapAuthPolicy,
    error: unknown,
  ) {
    if (identity.realm !== "agency" || !this.agencyAccessAuditService) {
      return;
    }
    const code =
      error instanceof ApiRequestError
        ? ((error.getResponse() as { error?: { code?: string } })?.error
            ?.code ?? null)
        : null;
    if (code !== "AUTH_REALM_DENIED" && code !== "AUTH_SCOPE_DENIED") {
      return;
    }
    try {
      await this.agencyAccessAuditService.recordGuardDenial(
        identity,
        {
          method: (request.method ?? "GET").toUpperCase(),
          url: request.originalUrl ?? request.url ?? "",
          routeKey: policy.routeKey ?? "unclassified",
          headers: asHeaderRecord(request.headers),
        },
        code,
      );
    } catch {
      // The authorization error is the response; a failed denial record
      // must never turn a 403 into a different status.
    }
  }

  private assertRealmAllowed(
    identity: RequestIdentity,
    allowedRealms: string[],
    request: AuthenticatedRequestLike,
  ) {
    if (allowedRealms.length === 0) {
      return;
    }

    if (allowedRealms.includes(identity.realm)) {
      return;
    }

    throw new ApiRequestError(
      403,
      "AUTH_REALM_DENIED",
      "Bootstrap identity realm is not allowed for this route.",
      {
        route: request.originalUrl ?? request.url,
        method: request.method ?? "GET",
        allowedRealms,
        realm: identity.realm,
      },
    );
  }

  private assertScopesAllowed(
    identity: RequestIdentity,
    requiredScopes: string[],
    request: AuthenticatedRequestLike,
  ) {
    // A directly called API is not obliged to use the portal's Fleet client.
    // Bind the Fleet selector at the backend guard as well: scope possession
    // alone never permits an own-Fleet token to query another Fleet by header.
    const routePath = normalizeRoutePath(
      request.originalUrl ?? request.url ?? "",
    ).replace(/^api\/+/, "");
    if (
      identity.realm === "partner" &&
      routePath.startsWith("fleet-partner/") &&
      !routePath.startsWith("fleet-partner/training/")
    ) {
      const headers = asHeaderRecord(request.headers);
      const rawSelector =
        headers["x-fleet-partner-id"] ?? headers["X-Fleet-Partner-Id"];
      const selector = Array.isArray(rawSelector) ? null : rawSelector?.trim();
      if (
        rawSelector !== undefined &&
        (!selector || selector !== identity.partnerId)
      ) {
        throw new ApiRequestError(
          403,
          "FLEET_SCOPE_DENIED",
          "The Fleet selector differs from the verified partner.",
        );
      }
    }
    // Academy's tenant/ops routes also admit explicitly scoped partner callers.
    // Unlike tenant callers, its controller takes the Fleet selector directly
    // from the query. Bind that selector to the verified partner for ALL
    // authorized partner training identities (including legacy report credentials).
    // Keep the existing scope-denial result for identities lacking either grant.
    const trainingRoute = routePath.startsWith("fleet-partner/training/");
    const assertPartnerTrainingSelector = () => {
      if (identity.realm !== "partner" || !trainingRoute) return;
      const url = request.originalUrl ?? request.url ?? "";
      const params = new URLSearchParams(url.split("?", 2)[1] ?? "");
      const rawQuery = asQueryRecord(
        (request as AuthenticatedRequestLike & { query?: unknown }).query,
      )["fleetPartnerId"];
      const selected = params.getAll("fleetPartnerId");
      if (
        !identity.partnerId?.trim() ||
        selected.length !== 1 ||
        selected[0]?.trim() !== identity.partnerId ||
        (rawQuery !== undefined &&
          (Array.isArray(rawQuery) || rawQuery.trim() !== identity.partnerId))
      ) {
        throw new ApiRequestError(
          403,
          "ACADEMY_FORBIDDEN_FLEET_ACCESS",
          "Fleet partners may only access their own training data.",
        );
      }
    };
    if (requiredScopes.length === 0) {
      assertPartnerTrainingSelector();
      return;
    }

    if (includesAll(identity.scopes, requiredScopes)) {
      assertPartnerTrainingSelector();
      return;
    }

    // A managed Ops membership receives only the own-Fleet Academy read
    // capability, not billing:read or the global reports:read decorator.
    // Match the three original GET handlers only; a future training write or
    // report route must be explicitly classified before this exception applies.
    if (
      trainingRoute &&
      (request.method ?? "GET").toUpperCase() === "GET" &&
      (routePath === "fleet-partner/training/summary" ||
        routePath === "fleet-partner/training/roster" ||
        /^fleet-partner\/training\/drivers\/[^/]+\/attempts\/[^/]+$/.test(
          routePath,
        )) &&
      identity.authMode === "jwt_bearer" &&
      identity.actorType === "partner_user" &&
      identity.realm === "partner" &&
      Boolean(identity.membershipId) &&
      identity.roles.includes("fleet_partner_ops") &&
      identity.scopes.includes("fleet:training:read") &&
      requiredScopes.length === 2 &&
      includesAll(requiredScopes, ["billing:read", "reports:read"])
    ) {
      assertPartnerTrainingSelector();
      return;
    }

    // Explicitly scoped partner credentials retain original own-Fleet operations
    // after human roles move to fleet:*. Non-strict deployments also accept the
    // existing partner_api_key bootstrap fixture when it explicitly carries
    // read AND write scopes. Strict deployments reject bootstrap headers above.
    // This is NOT a Referral/finance grant: ordinary linked subjects lack
    // billing:read and finance cannot write supply. Keep decorator, training
    // reports:read and canonical selector checks intact.
    const route = normalizeRoutePath(
      request.originalUrl ?? request.url ?? "",
    ).replace(/^api\/+/, "");
    const fleetOperation =
      route.startsWith("fleet-partner/") &&
      !route.startsWith("fleet-partner/training/");
    const financeOnly =
      /^fleet-partner\/(?:statements|revenue)(?:\/|$)/.test(route) &&
      requiredScopes.every(
        (scope) =>
          scope === "fleet:finance:read" || scope === "fleet:finance:write",
      );
    const scopedCredential =
      ((identity.authMode === "jwt_bearer" &&
        (identity.actorType === "partner_api_key" ||
          identity.actorType === "partner_user")) ||
        (identity.authMode === "bootstrap_headers" &&
          !isStrictAuthEnvironment() &&
          identity.actorType === "partner_api_key")) &&
      identity.realm === "partner" &&
      !identity.membershipId &&
      Boolean(identity.partnerId?.trim()) &&
      identity.scopes.includes("billing:read") &&
      (financeOnly || identity.scopes.includes("partner:read"));
    if (
      fleetOperation &&
      scopedCredential &&
      requiredScopes.every(
        (scope) =>
          identity.scopes.includes(scope) ||
          (scope === "fleet:finance:read" &&
            identity.scopes.includes("billing:read")) ||
          (scope === "fleet:finance:write" &&
            identity.scopes.includes("billing:write")) ||
          (scope === "fleet:read" &&
            identity.scopes.includes("partner:read")) ||
          (scope === "fleet:supply:write" &&
            identity.scopes.includes("partner:write")),
      )
    ) {
      return;
    }

    throw new ApiRequestError(
      403,
      "AUTH_SCOPE_DENIED",
      "Bootstrap identity is missing one or more required scopes.",
      {
        route: request.originalUrl ?? request.url,
        method: request.method ?? "GET",
        requiredScopes,
        grantedScopes: identity.scopes,
      },
    );
  }
}
