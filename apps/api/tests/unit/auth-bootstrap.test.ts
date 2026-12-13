import { generateKeyPairSync } from "node:crypto";

import { Logger } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { EventEmitter2 } from "@nestjs/event-emitter";
import jwt from "jsonwebtoken";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "../../src/common/api-envelope";
import { OpsDispatchEventsService } from "../../src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { AuthController } from "../../src/modules/auth/auth.controller";
import { OidcPkceService } from "../../src/modules/auth/oidc-pkce.service";
import type { OidcBoundTenantUser } from "../../src/modules/identity/identity.repository";
import { DriverDeviceSessionService } from "../../src/modules/auth/driver-device-session.service";
import { GoogleWorkloadIdentityAdapter } from "../../src/modules/auth/google-workload-identity.adapter";
import { DriverProfileService } from "../../src/modules/driver-profile/driver-profile.service";
import { IdentityRepository } from "../../src/modules/identity/identity.repository";
import { MultiTaxiController } from "../../src/modules/multi-taxi/multi-taxi.controller";
import { RegulatoryRegistryService } from "../../src/modules/regulatory-registry/regulatory-registry.service";
import { RegulatoryRegistryRepository } from "../../src/modules/regulatory-registry/regulatory-registry.repository";
import { SecurityEventsService } from "../../src/modules/security-events/security-events.service";
import { TenantPartnerService } from "../../src/modules/tenant-partner/tenant-partner.service";
import {
  AUTH_REALM_PATH_MATRIX,
  BootstrapAuthGuard,
  InternalKeyMiddleware,
  JwtAuthService,
  OpenRoute,
  RequireRealms,
  RequireScopes,
  extractBootstrapRequestIdentity,
  isHealthRequest,
  resolveRouteAuthPolicy,
  validateInternalKey,
} from "../../src/common/auth";
import type { AuthenticatedRequestLike } from "../../src/common/auth";

function createExecutionContext(
  request: AuthenticatedRequestLike,
  handler: () => void = function handler() {},
  target: abstract new () => unknown = class GuardTarget {},
) {
  return {
    switchToHttp: () => ({
      getRequest: () => request,
    }),
    getHandler: () => handler,
    getClass: () => target,
  } as never;
}

function createAuthFixture() {
  const auditNotificationService = new AuditNotificationService();
  const driverProfileService = new DriverProfileService(
    auditNotificationService,
  );
  // Unit database boundary: read back this fixture's actual seeded/saved
  // master rows through the production repository, including suspensions.
  const driverRows = new Map<string, unknown>();
  const registryRepository = new RegulatoryRegistryRepository({
    isEnabled: () => true,
    query: async (sql: string, values: unknown[] = []) => {
      if (sql.includes("INSERT INTO reg.phase1_registry_drivers"))
        driverRows.set(values[0] as string, JSON.parse(values[5] as string));
      const driver = driverRows.get(values[0] as string);
      return {
        rows:
          sql.includes("SELECT record FROM reg.phase1_registry_drivers") &&
          driver
            ? [{ record: structuredClone(driver) }]
            : [],
      };
    },
  } as never);
  const regulatoryRegistryService = new RegulatoryRegistryService(
    new OpsDispatchEventsService(new EventEmitter2()),
    auditNotificationService,
    driverProfileService,
    registryRepository,
  );
  for (const driver of regulatoryRegistryService.listDrivers())
    driverRows.set(driver.driverId, structuredClone(driver));
  const tenantPartnerService = new TenantPartnerService(
    auditNotificationService,
  );
  const identityRepository = new IdentityRepository();
  const securityEventsService = new SecurityEventsService();
  const jwtAuthService = new JwtAuthService(
    identityRepository,
    tenantPartnerService,
    regulatoryRegistryService,
  );
  const driverDeviceSessionService = new DriverDeviceSessionService(
    jwtAuthService,
    driverProfileService,
    undefined,
    regulatoryRegistryService,
    securityEventsService,
  );
  const controller = new AuthController(
    jwtAuthService,
    tenantPartnerService,
    driverDeviceSessionService,
    undefined, // securityEventsService
    undefined, // iapSubjectAdapter
    undefined, // serviceWorkloadIdentityAdapter
    identityRepository,
  );

  return {
    auditNotificationService,
    controller,
    driverDeviceSessionService,
    driverProfileService,
    identityRepository,
    jwtAuthService,
    regulatoryRegistryService,
    tenantPartnerService,
  };
}

async function createOidcAuthFixture() {
  const repo = new IdentityRepository();
  const tenant = new TenantPartnerService(
    new AuditNotificationService(),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    repo,
    repo,
  );
  const user = tenant.findTenantUserBySubject("sub_oidc_admin_acme")!;
  await repo.syncLegacyTenantUserRole({
    ...user,
    oidcIssuer: process.env.TENANT_OIDC_ISSUER!,
    subjectId: "sub_oidc_admin_acme",
  } as OidcBoundTenantUser);
  const signer = new JwtAuthService(repo, tenant);
  return {
    controller: new AuthController(
      signer,
      tenant,
      {} as never,
      undefined,
      undefined,
      undefined,
      repo,
      new OidcPkceService(signer, tenant),
    ),
  };
}

async function issueDurableBearerToken(
  jwtAuthService: JwtAuthService,
  identity: Parameters<JwtAuthService["issueSessionToken"]>[0],
) {
  const issued = await jwtAuthService.issueSessionToken(identity);
  return issued.token;
}

async function expectApiRequestError(
  action: () => unknown | Promise<unknown>,
  assertions?: (error: ApiRequestError) => void | Promise<void>,
) {
  try {
    await action();
    throw new Error("Expected ApiRequestError");
  } catch (error) {
    expect(error).toBeInstanceOf(ApiRequestError);
    if (error instanceof ApiRequestError && assertions) {
      await assertions(error);
    }
  }
}

describe("bootstrap auth extraction", () => {
  it("returns null when protected routes receive no auth signal", () => {
    const identity = extractBootstrapRequestIdentity(
      { "x-request-id": "req-001" },
      { allowAnonymous: false },
    );

    expect(identity).toBeNull();
  });

  it("parses actor, realm, roles, and scopes from bootstrap headers", () => {
    const identity = extractBootstrapRequestIdentity(
      {
        "x-actor-type": "tenant_admin",
        "x-actor-id": "tenant-admin-001",
        "x-realm": "tenant",
        "x-tenant-id": "tenant-001",
        "x-roles": "tenant_admin, tenant_support",
        "x-scopes": "tenant:read tenant:write tenant:webhooks:write",
        "x-request-id": "req-002",
      },
      { allowAnonymous: false },
    );

    expect(identity).toMatchObject({
      authMode: "bootstrap_headers",
      actorType: "tenant_admin",
      actorId: "tenant-admin-001",
      realm: "tenant",
      tenantId: "tenant-001",
      roleFamilies: ["tenant"],
      roles: ["tenant_admin", "tenant_support"],
      scopes: ["tenant:read", "tenant:write", "tenant:webhooks:write"],
      requestId: "req-002",
    });
  });

  it("parses partner bootstrap identity extensions from headers", () => {
    const identity = extractBootstrapRequestIdentity(
      {
        "x-actor-type": "partner_api_key",
        "x-actor-id": "partner-key-alpha-demo",
        "x-realm": "partner",
        "x-tenant-id": "tenant-demo-001",
        "x-partner-id": "partner-bank-demo-001",
        "x-partner-program-id": "program-airport-alpha",
        "x-partner-entry-slug": "bank-demo-alpha-airport",
      },
      { allowAnonymous: false },
    );

    expect(identity).toMatchObject({
      actorType: "partner_api_key",
      realm: "partner",
      tenantId: "tenant-demo-001",
      partnerId: "partner-bank-demo-001",
      partnerProgramId: "program-airport-alpha",
      partnerEntrySlug: "bank-demo-alpha-airport",
      roleFamilies: ["partner"],
      scopes: expect.arrayContaining([
        "partner:eligibility:read",
        "partner:eligibility:write",
      ]),
    });
  });

  it("resolves a meaningful policy for protected route groups", () => {
    const policy = resolveRouteAuthPolicy("POST", "/api/tenant/webhooks");

    expect(policy).toEqual({
      routeKey: "tenant:webhooks:POST",
      requiredScopes: ["tenant:webhooks:write"],
      allowedRealms: ["system", "platform", "tenant"],
      description: "Tenant webhook administration",
    });
  });

  it("resolves platform-admin routes to platform-scoped foundation access", () => {
    const policy = resolveRouteAuthPolicy(
      "POST",
      "/api/platform-admin/public-info",
    );

    expect(policy).toEqual({
      routeKey: "platform-admin:POST",
      requiredScopes: ["foundation:write"],
      allowedRealms: ["system", "platform"],
      description: "Platform admin master-data management",
    });
  });

  it("resolves partner eligibility routes to partner-scoped access", () => {
    const policy = resolveRouteAuthPolicy(
      "POST",
      "/api/partner/eligibility/verify",
    );

    expect(policy).toEqual({
      routeKey: "partner:eligibility:verify",
      requiredScopes: ["partner:eligibility:write"],
      allowedRealms: ["system", "partner"],
      description: "Partner eligibility verification",
    });
  });

  it("resolves dedicated partner booking routes without tenant-admin semantics", () => {
    expect(resolveRouteAuthPolicy("POST", "/api/partner/bookings")).toEqual({
      routeKey: "partner:bookings:create",
      requiredScopes: ["partner:book"],
      allowedRealms: ["system", "partner"],
      description: "Partner-scoped booking creation",
    });
    expect(
      resolveRouteAuthPolicy("GET", "/api/partner/bookings/booking-001"),
    ).toEqual({
      routeKey: "partner:bookings:get",
      requiredScopes: ["partner:book"],
      allowedRealms: ["system", "partner"],
      description: "Partner-scoped booking confirmation and receipt access",
    });
    expect(
      resolveRouteAuthPolicy("GET", "/api/partner/orders/order-001"),
    ).toEqual({
      routeKey: "partner:orders:get",
      requiredScopes: ["partner:book"],
      allowedRealms: ["system", "partner"],
      description: "Partner-scoped booking confirmation and receipt access",
    });
  });

  it("allows platform health views to read forwarder adapter health", () => {
    const policy = resolveRouteAuthPolicy(
      "GET",
      "/api/forwarder/adapters/health",
    );

    expect(policy).toEqual({
      routeKey: "forwarder:adapters:health:GET",
      requiredScopes: ["forwarder:read"],
      allowedRealms: ["system", "platform", "ops"],
      description: "Forwarder adapter health",
    });
  });

  it("resolves driver profile routes to driver-scoped self-service access", () => {
    const policy = resolveRouteAuthPolicy("PATCH", "/api/driver/profile");

    expect(policy).toEqual({
      routeKey: "driver:profile:PATCH",
      requiredScopes: ["driver:write"],
      allowedRealms: ["system", "driver"],
      description: "Driver self-service profile access",
    });
  });

  it("requires authenticated driver or control-plane identity for driver-device revoke routes", () => {
    const policy = resolveRouteAuthPolicy(
      "POST",
      "/api/auth/driver/device/revoke",
    );

    expect(policy).toEqual({
      routeKey: "auth:driver-device:revoke",
      requiredScopes: [],
      allowedRealms: ["system", "platform", "ops", "driver"],
      description: "Authenticated driver-device revoke access",
    });
  });

  it("resolves POST /api/identity/step-up-proofs for authenticated realms without requiring identity:write", () => {
    const policy = resolveRouteAuthPolicy(
      "POST",
      "/api/identity/step-up-proofs",
    );

    expect(policy).toEqual({
      routeKey: "identity:step-up-proofs:create",
      requiredScopes: [],
      allowedRealms: [
        "system",
        "platform",
        "tenant",
        "ops",
        "partner",
        "driver",
      ],
      description: "Creation of step-up proof for privileged action",
    });
  });

  it("keeps call-center order creation on ops-only callcenter scopes", () => {
    const policy = resolveRouteAuthPolicy("POST", "/api/call-center/orders");

    expect(policy).toEqual({
      routeKey: "callcenter:orders:POST",
      requiredScopes: ["callcenter:write"],
      allowedRealms: ["system", "ops"],
      description: "Callcenter phone-order management",
    });
  });

  it("protects ROC routes behind ops or system realm access", () => {
    const policy = resolveRouteAuthPolicy(
      "POST",
      "/api/roc/alerts/alert-001/ack",
    );

    expect(policy).toEqual({
      routeKey: "roc:POST",
      requiredScopes: [],
      allowedRealms: ["system", "ops"],
      description: "ROC operational read models and human-only actions",
    });
  });

  it("protects fleet partner admin billing routes with billing scopes", () => {
    const policy = resolveRouteAuthPolicy(
      "GET",
      "/api/admin/fleet-partners/fleet-demo-001/statements",
    );

    expect(policy).toEqual({
      routeKey: "admin:fleet-partners:billing:GET",
      requiredScopes: ["billing:read"],
      allowedRealms: ["system", "platform", "ops"],
      description: "Fleet partner billing administration",
    });
  });

  it.each([
    [
      "/api/fleet-partner/dashboard",
      "fleet-partner:dashboard:GET",
      ["fleet:read", "fleet:finance:read"],
    ],
    ["/api/fleet-partner/drivers", "fleet-partner:drivers:GET", ["fleet:read"]],
    [
      "/api/fleet-partner/vehicles",
      "fleet-partner:vehicles:GET",
      ["fleet:read"],
    ],
    [
      "/api/fleet-partner/trips",
      "fleet-partner:trips:GET",
      ["fleet:read", "fleet:finance:read"],
    ],
    [
      "/api/fleet-partner/statements",
      "fleet-partner:statements:GET",
      ["fleet:finance:read"],
    ],
    [
      "/api/fleet-partner/quality-metrics",
      "fleet-partner:quality-metrics:GET",
      ["fleet:read", "fleet:finance:read"],
    ],
  ])(
    "protects fleet partner portal route %s with only its own Fleet capabilities",
    (path, routeKey, requiredScopes) => {
      const policy = resolveRouteAuthPolicy("GET", path);

      expect(policy).toEqual({
        routeKey,
        requiredScopes,
        allowedRealms: ["system", "partner"],
        description: "Fleet partner self-service access",
      });
    },
  );

  it.each([
    ["/api/partner/referral/dashboard", "partner:referral:dashboard:GET"],
    ["/api/partner/referral/usage", "partner:referral:usage:GET"],
    ["/api/partner/referral/revenue", "partner:referral:revenue:GET"],
    ["/api/partner/referral/statements", "partner:referral:statements:GET"],
    [
      "/api/partner/referral/statements/2026-06",
      "partner:referral:statements/2026-06:GET",
    ],
    [
      "/api/partner/referral/statements/2026-06/artifact",
      "partner:referral:statements/2026-06/artifact:GET",
    ],
  ])(
    "protects referral partner portal route %s with partner realm access",
    (path, routeKey) => {
      const policy = resolveRouteAuthPolicy("GET", path);

      expect(policy).toEqual({
        routeKey,
        requiredScopes: ["billing:read"],
        allowedRealms: ["system", "partner"],
        description: "Referral partner self-service access",
      });
    },
  );
});

describe("auth token issuance", () => {
  it("rejects internal-key bootstrap sessions now that INTERNAL_KEY_EXCP_002 is retired -- the granted Google workload identity CI probe test right below is the live equivalent (SEC-INTERNAL-KEY-WIF-MIGRATION-20260930)", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.JWT_ISSUER = "drts-tests";
    process.env.JWT_AUDIENCE = "drts-api";
    process.env.DRTS_INTERNAL_KEY = "test-internal-secret";
    process.env.AUTH_MODE = "explicit";

    const { controller } = createAuthFixture();

    await expect(
      controller.issueToken({
        headers: {
          "x-drts-internal-key": "test-internal-secret",
          "x-actor-type": "tenant_admin",
          "x-actor-id": "tenant-user-demo-001",
          "x-realm": "tenant",
          "x-tenant-id": "tenant-demo-001",
          "x-roles": "tenant_viewer",
          "x-scopes": "tenant:read",
        },
        method: "POST",
        originalUrl: "/api/auth/token",
        url: "/api/auth/token",
      }),
    ).rejects.toMatchObject({ code: "INTERNAL_KEY_INVALID" });

    delete process.env.JWT_SECRET;
    delete process.env.JWT_ISSUER;
    delete process.env.JWT_AUDIENCE;
    delete process.env.DRTS_INTERNAL_KEY;
    delete process.env.AUTH_MODE;
  });

  it("issues the same durable tenant claims for a granted Google workload identity CI probe, with no internal key", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.JWT_ISSUER = "drts-tests";
    process.env.JWT_AUDIENCE = "drts-api";
    process.env.AUTH_MODE = "explicit";
    process.env.WORKLOAD_IDENTITY_CI_TENANT_ACTOR_ENABLED = "true";
    delete process.env.DRTS_INTERNAL_KEY;

    const audience = "https://api.dev.drts.internal";
    const serviceAccountEmail =
      "deploy-dev-ci@dev-project.iam.gserviceaccount.com";
    const { publicKey, privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const jwk = publicKey.export({ format: "jwk" }) as {
      kty: string;
      n: string;
      e: string;
    };
    const kid = "ci-probe-test-key";
    process.env.WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS = JSON.stringify([
      {
        serviceAccountEmail,
        principalId: "svc-deploy-dev-ci",
        allowedTokenAudiences: [audience],
        routeScopes: ["POST auth/token"],
        ciTenantActorGrants: [
          {
            tenantId: "tenant-demo-001",
            actorType: "tenant_admin",
            actorId: "tenant-user-demo-001",
          },
        ],
      },
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              keys: [{ kty: jwk.kty, kid, n: jwk.n, e: jwk.e }],
            }),
            { status: 200 },
          ),
      ),
    );

    const {
      jwtAuthService,
      tenantPartnerService,
      identityRepository,
      driverDeviceSessionService,
    } = createAuthFixture();
    const googleWorkloadIdentityAdapter = new GoogleWorkloadIdentityAdapter(
      identityRepository,
    );
    const controllerWithGoogle = new AuthController(
      jwtAuthService,
      tenantPartnerService,
      driverDeviceSessionService,
      undefined,
      undefined,
      undefined,
      identityRepository,
      undefined,
      googleWorkloadIdentityAdapter,
    );

    const tenantUser = tenantPartnerService.findTenantUser(
      "tenant-demo-001",
      "tenant-user-demo-001",
    );
    expect(tenantUser).not.toBeNull();

    const now = Math.floor(Date.now() / 1000);
    const googleToken = jwt.sign(
      {
        iss: "https://accounts.google.com",
        sub: "111111111111111111111",
        email: serviceAccountEmail,
        email_verified: true,
        aud: audience,
        iat: now,
        exp: now + 300,
      },
      privateKey,
      { algorithm: "RS256", keyid: kid },
    );

    const issued = await controllerWithGoogle.issueToken({
      headers: {
        "x-drts-google-id-token": googleToken,
        "x-actor-type": "tenant_admin",
        "x-actor-id": "tenant-user-demo-001",
        "x-realm": "tenant",
        "x-tenant-id": "tenant-demo-001",
      },
      method: "POST",
      originalUrl: "/api/auth/token",
      url: "/api/auth/token",
    });

    const payload = jwtAuthService.verify(issued.token);
    expect(payload).toMatchObject({
      sub: "tenant-user-demo-001",
      roles: [tenantUser!.roleCode],
      tokenVersion: Date.parse(tenantUser!.updatedAt),
    });

    vi.unstubAllGlobals();
    delete process.env.JWT_SECRET;
    delete process.env.JWT_ISSUER;
    delete process.env.JWT_AUDIENCE;
    delete process.env.AUTH_MODE;
    delete process.env.WORKLOAD_IDENTITY_CI_TENANT_ACTOR_ENABLED;
    delete process.env.WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS;
  });

  it("issues a session for the first POST auth/token call with a granted Google assertion, then rejects a second call replaying the identical assertion", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.JWT_ISSUER = "drts-tests";
    process.env.JWT_AUDIENCE = "drts-api";
    process.env.AUTH_MODE = "explicit";
    process.env.WORKLOAD_IDENTITY_CI_TENANT_ACTOR_ENABLED = "true";
    delete process.env.DRTS_INTERNAL_KEY;

    const audience = "https://api.dev.drts.internal";
    const serviceAccountEmail =
      "deploy-dev-ci@dev-project.iam.gserviceaccount.com";
    const { publicKey, privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const jwk = publicKey.export({ format: "jwk" }) as {
      kty: string;
      n: string;
      e: string;
    };
    const kid = "ci-probe-replay-test-key";
    process.env.WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS = JSON.stringify([
      {
        serviceAccountEmail,
        principalId: "svc-deploy-dev-ci",
        allowedTokenAudiences: [audience],
        routeScopes: ["POST auth/token"],
        ciTenantActorGrants: [
          {
            tenantId: "tenant-demo-001",
            actorType: "tenant_admin",
            actorId: "tenant-user-demo-001",
          },
        ],
      },
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              keys: [{ kty: jwk.kty, kid, n: jwk.n, e: jwk.e }],
            }),
            { status: 200 },
          ),
      ),
    );

    const {
      jwtAuthService,
      tenantPartnerService,
      identityRepository,
      driverDeviceSessionService,
    } = createAuthFixture();
    const googleWorkloadIdentityAdapter = new GoogleWorkloadIdentityAdapter(
      identityRepository,
    );
    const controllerWithGoogle = new AuthController(
      jwtAuthService,
      tenantPartnerService,
      driverDeviceSessionService,
      undefined,
      undefined,
      undefined,
      identityRepository,
      undefined,
      googleWorkloadIdentityAdapter,
    );

    const tenantUser = tenantPartnerService.findTenantUser(
      "tenant-demo-001",
      "tenant-user-demo-001",
    );
    expect(tenantUser).not.toBeNull();

    const now = Math.floor(Date.now() / 1000);
    const googleToken = jwt.sign(
      {
        iss: "https://accounts.google.com",
        sub: "111111111111111111111",
        email: serviceAccountEmail,
        email_verified: true,
        aud: audience,
        iat: now,
        exp: now + 300,
      },
      privateKey,
      { algorithm: "RS256", keyid: kid },
    );

    const requestOptions = {
      headers: {
        "x-drts-google-id-token": googleToken,
        "x-actor-type": "tenant_admin",
        "x-actor-id": "tenant-user-demo-001",
        "x-realm": "tenant",
        "x-tenant-id": "tenant-demo-001",
      },
      method: "POST",
      originalUrl: "/api/auth/token",
      url: "/api/auth/token",
    };

    const issued = await controllerWithGoogle.issueToken(requestOptions);
    const payload = jwtAuthService.verify(issued.token);
    expect(payload).toMatchObject({
      sub: "tenant-user-demo-001",
      roles: [tenantUser!.roleCode],
    });

    // Session issuance (unlike the general proxy path) must stay strictly
    // one-time-use: replaying the identical Google assertion on a second
    // POST auth/token call must be denied, not silently re-issued.
    await expectApiRequestError(
      () => controllerWithGoogle.issueToken(requestOptions),
      (error) => {
        expect(error.code).toBe("WORKLOAD_ASSERTION_REPLAYED");
      },
    );

    vi.unstubAllGlobals();
    delete process.env.JWT_SECRET;
    delete process.env.JWT_ISSUER;
    delete process.env.JWT_AUDIENCE;
    delete process.env.AUTH_MODE;
    delete process.env.WORKLOAD_IDENTITY_CI_TENANT_ACTOR_ENABLED;
    delete process.env.WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS;
  });

  it("rejects a Google workload identity CI probe requesting a tenant actor it was not granted", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.JWT_ISSUER = "drts-tests";
    process.env.JWT_AUDIENCE = "drts-api";
    process.env.AUTH_MODE = "explicit";
    process.env.WORKLOAD_IDENTITY_CI_TENANT_ACTOR_ENABLED = "true";
    delete process.env.DRTS_INTERNAL_KEY;

    const audience = "https://api.dev.drts.internal";
    const serviceAccountEmail =
      "deploy-dev-ci@dev-project.iam.gserviceaccount.com";
    const { publicKey, privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const jwk = publicKey.export({ format: "jwk" }) as {
      kty: string;
      n: string;
      e: string;
    };
    const kid = "ci-probe-test-key-2";
    process.env.WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS = JSON.stringify([
      {
        serviceAccountEmail,
        principalId: "svc-deploy-dev-ci",
        allowedTokenAudiences: [audience],
        routeScopes: ["POST auth/token"],
        ciTenantActorGrants: [
          {
            tenantId: "tenant-demo-001",
            actorType: "tenant_admin",
            actorId: "tenant-user-demo-001",
          },
        ],
      },
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              keys: [{ kty: jwk.kty, kid, n: jwk.n, e: jwk.e }],
            }),
            { status: 200 },
          ),
      ),
    );

    const {
      jwtAuthService,
      tenantPartnerService,
      identityRepository,
      driverDeviceSessionService,
    } = createAuthFixture();
    const googleWorkloadIdentityAdapter = new GoogleWorkloadIdentityAdapter(
      identityRepository,
    );
    const controllerWithGoogle = new AuthController(
      jwtAuthService,
      tenantPartnerService,
      driverDeviceSessionService,
      undefined,
      undefined,
      undefined,
      identityRepository,
      undefined,
      googleWorkloadIdentityAdapter,
    );

    const now = Math.floor(Date.now() / 1000);
    const googleToken = jwt.sign(
      {
        iss: "https://accounts.google.com",
        sub: "111111111111111111111",
        email: serviceAccountEmail,
        email_verified: true,
        aud: audience,
        iat: now,
        exp: now + 300,
      },
      privateKey,
      { algorithm: "RS256", keyid: kid },
    );

    await expectApiRequestError(
      () =>
        controllerWithGoogle.issueToken({
          headers: {
            "x-drts-google-id-token": googleToken,
            // Not the granted actor id -- must be denied, not silently
            // widened to "any tenant_admin in this tenant".
            "x-actor-type": "tenant_admin",
            "x-actor-id": "some-other-admin",
            "x-realm": "tenant",
            "x-tenant-id": "tenant-demo-001",
          },
          method: "POST",
          originalUrl: "/api/auth/token",
          url: "/api/auth/token",
        }),
      (error) => {
        expect(error.code).toBe("WORKLOAD_CI_TENANT_ACTOR_DENIED");
      },
    );

    vi.unstubAllGlobals();
    delete process.env.JWT_SECRET;
    delete process.env.JWT_ISSUER;
    delete process.env.JWT_AUDIENCE;
    delete process.env.AUTH_MODE;
    delete process.env.WORKLOAD_IDENTITY_CI_TENANT_ACTOR_ENABLED;
    delete process.env.WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS;
  });

  it("rejects a Google-assertion caller while the CI tenant actor gate is off, with no internal-key fallback anymore (SEC-INTERNAL-KEY-WIF-MIGRATION-20260930: INTERNAL_KEY_EXCP_002 retired)", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.JWT_ISSUER = "drts-tests";
    process.env.JWT_AUDIENCE = "drts-api";
    process.env.DRTS_INTERNAL_KEY = "test-internal-secret";
    process.env.AUTH_MODE = "explicit";
    // Deliberately not set: WORKLOAD_IDENTITY_CI_TENANT_ACTOR_ENABLED and
    // WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS -- this is the state of a
    // freshly merged candidate before ops has populated the registry.
    delete process.env.WORKLOAD_IDENTITY_CI_TENANT_ACTOR_ENABLED;
    delete process.env.WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS;

    const { controller } = createAuthFixture();

    await expect(
      controller.issueToken({
        headers: {
          "x-drts-google-id-token": "not-a-real-google-token",
          "x-drts-internal-key": "test-internal-secret",
          "x-actor-type": "tenant_admin",
          "x-actor-id": "tenant-user-demo-001",
          "x-realm": "tenant",
          "x-tenant-id": "tenant-demo-001",
        },
        method: "POST",
        originalUrl: "/api/auth/token",
        url: "/api/auth/token",
      }),
    ).rejects.toMatchObject({ code: "INTERNAL_KEY_INVALID" });

    delete process.env.JWT_SECRET;
    delete process.env.JWT_ISSUER;
    delete process.env.JWT_AUDIENCE;
    delete process.env.DRTS_INTERNAL_KEY;
    delete process.env.AUTH_MODE;
  });

  it("rejects an unregistered caller's dual-sent Google assertion + internal key alike, now that INTERNAL_KEY_EXCP_002 is retired (SEC-INTERNAL-KEY-WIF-MIGRATION-20260930)", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.JWT_ISSUER = "drts-tests";
    process.env.JWT_AUDIENCE = "drts-api";
    process.env.DRTS_INTERNAL_KEY = "test-internal-secret";
    process.env.AUTH_MODE = "explicit";
    delete process.env.WORKLOAD_IDENTITY_CI_TENANT_ACTOR_ENABLED;

    const audience = "https://api.dev.drts.internal";
    const registeredEmail =
      "some-other-caller@dev-project.iam.gserviceaccount.com";
    const unregisteredEmail =
      "not-yet-onboarded@dev-project.iam.gserviceaccount.com";
    const { publicKey, privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const jwk = publicKey.export({ format: "jwk" }) as {
      kty: string;
      n: string;
      e: string;
    };
    const kid = "unregistered-caller-test-key";
    process.env.WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS = JSON.stringify([
      {
        serviceAccountEmail: registeredEmail,
        principalId: "svc-some-other-caller",
        allowedTokenAudiences: [audience],
        routeScopes: ["* *"],
      },
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              keys: [{ kty: jwk.kty, kid, n: jwk.n, e: jwk.e }],
            }),
            { status: 200 },
          ),
      ),
    );

    const {
      jwtAuthService,
      tenantPartnerService,
      identityRepository,
      driverDeviceSessionService,
    } = createAuthFixture();
    const googleWorkloadIdentityAdapter = new GoogleWorkloadIdentityAdapter(
      identityRepository,
    );
    const controllerWithGoogle = new AuthController(
      jwtAuthService,
      tenantPartnerService,
      driverDeviceSessionService,
      undefined,
      undefined,
      undefined,
      identityRepository,
      undefined,
      googleWorkloadIdentityAdapter,
    );

    const tenantUser = tenantPartnerService.findTenantUser(
      "tenant-demo-001",
      "tenant-user-demo-001",
    );
    expect(tenantUser).not.toBeNull();

    const now = Math.floor(Date.now() / 1000);
    const googleToken = jwt.sign(
      {
        iss: "https://accounts.google.com",
        sub: "222222222222222222222",
        email: unregisteredEmail,
        email_verified: true,
        aud: audience,
        iat: now,
        exp: now + 300,
      },
      privateKey,
      { algorithm: "RS256", keyid: kid },
    );

    // AuthController.issueToken's internal-key fallback call (the line this
    // test exercises) never passes googleWorkloadIdentityAdapter to
    // validateInternalKey, so a dual-sent unregistered Google assertion
    // never reaches WORKLOAD_PRINCIPAL_NOT_REGISTERED here regardless --
    // it falls straight to the (now permanently undocumented) internal key.
    await expect(
      controllerWithGoogle.issueToken({
        headers: {
          "x-drts-google-id-token": googleToken,
          "x-drts-internal-key": "test-internal-secret",
          "x-actor-type": "tenant_admin",
          "x-actor-id": "tenant-user-demo-001",
          "x-realm": "tenant",
          "x-tenant-id": "tenant-demo-001",
        },
        method: "POST",
        originalUrl: "/api/auth/token",
        url: "/api/auth/token",
      }),
    ).rejects.toMatchObject({ code: "INTERNAL_KEY_INVALID" });

    expect(tenantUser).not.toBeNull();

    vi.unstubAllGlobals();
    delete process.env.JWT_SECRET;
    delete process.env.JWT_ISSUER;
    delete process.env.JWT_AUDIENCE;
    delete process.env.DRTS_INTERNAL_KEY;
    delete process.env.AUTH_MODE;
    delete process.env.WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS;
  });

  it("rejects internal-key bootstrap platform tokens now that INTERNAL_KEY_EXCP_002 is retired (SEC-INTERNAL-KEY-WIF-MIGRATION-20260930)", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.JWT_ISSUER = "drts-tests";
    process.env.JWT_AUDIENCE = "drts-api";
    process.env.DRTS_INTERNAL_KEY = "test-internal-secret";
    process.env.AUTH_MODE = "explicit";

    const { controller, identityRepository } = createAuthFixture();

    vi.spyOn(
      identityRepository,
      "findMembershipsByPrincipalId",
    ).mockResolvedValue([
      {
        membershipId: "mem-platform-123",
        principalId: "platform-admin-001",
        realm: "platform",
        roleCode: "platform_admin",
        status: "active",
      } as any,
    ]);
    await expect(
      controller.issueToken({
        headers: {
          "x-drts-internal-key": "test-internal-secret",
          "x-actor-type": "platform_admin",
          "x-actor-id": "platform-admin-001",
          "x-realm": "platform",
          "x-request-id": "req-auth-token-platform-001",
        },
        method: "POST",
        originalUrl: "/api/auth/token",
        url: "/api/auth/token",
      }),
    ).rejects.toMatchObject({ code: "INTERNAL_KEY_INVALID" });

    delete process.env.JWT_SECRET;
    delete process.env.JWT_ISSUER;
    delete process.env.JWT_AUDIENCE;
    delete process.env.DRTS_INTERNAL_KEY;
    delete process.env.AUTH_MODE;
  });
});

describe("bootstrap auth guard", () => {
  it("does not let a proxy-marked durable token bypass durable session checks", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.JWT_ISSUER = "drts-tests";
    process.env.JWT_AUDIENCE = "drts-api";

    const fixture = createAuthFixture();
    const issued = await fixture.jwtAuthService.issueSessionToken({
      authMode: "jwt_bearer",
      actorType: "platform_admin",
      actorId: "platform-admin-001",
      realm: "platform",
      tenantId: null,
      roleFamilies: ["platform"],
      roles: ["platform_admin"],
      scopes: ["foundation:read"],
      requestId: null,
    });
    const payload = jwt.decode(issued.token) as jwt.JwtPayload;
    const proxyMarkedToken = jwt.sign(
      { ...payload, controlPlaneProxy: true },
      process.env.JWT_SECRET,
    );
    const session = await fixture.identityRepository.getSession(
      issued.sessionId,
    );
    expect(session).not.toBeNull();
    if (!session) {
      throw new Error("expected issued session");
    }

    const getSession = vi.spyOn(fixture.identityRepository, "getSession");
    getSession.mockResolvedValue({
      ...session,
      currentTokenId: "rotated-token-id",
    });
    await expect(
      fixture.jwtAuthService.verifyAccessToken(proxyMarkedToken, {
        allowControlPlaneProxyToken: true,
      }),
    ).resolves.toBeNull();

    getSession.mockResolvedValue({
      ...session,
      tokenVersion: session.tokenVersion + 1,
    });
    await expect(
      fixture.jwtAuthService.verifyAccessToken(proxyMarkedToken, {
        allowControlPlaneProxyToken: true,
      }),
    ).resolves.toBeNull();
    getSession.mockRestore();

    await fixture.identityRepository.revokeSession(
      issued.sessionId,
      "test revocation",
    );

    await expect(
      fixture.jwtAuthService.verifyAccessToken(proxyMarkedToken, {
        allowControlPlaneProxyToken: true,
      }),
    ).resolves.toBeNull();
  });

  it("rejects tenant bearer sessions for invited users until invitation proof is consumed", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.JWT_ISSUER = "drts-tests";
    process.env.JWT_AUDIENCE = "drts-api";

    const fixture = createAuthFixture();
    const invitedUser = await fixture.tenantPartnerService.createTenantUser(
      "tenant-demo-001",
      {
        email: "proof.pending@example.com",
        displayName: "Proof Pending",
        roleCode: "tenant_viewer",
      },
      "req-proof-pending-create-001",
      {
        authMode: "bootstrap_headers",
        actorType: "tenant_admin",
        actorId: "tenant-user-demo-001",
        realm: "tenant",
        tenantId: "tenant-demo-001",
        roleFamilies: ["tenant"],
        roles: ["tenant_admin"],
        scopes: ["tenant:read", "tenant:write"],
        requestId: "req-proof-pending-create-001",
      },
    );
    const invitedSnapshot =
      await fixture.identityRepository.syncLegacyTenantUserRole(invitedUser);

    const invitedToken = await issueDurableBearerToken(fixture.jwtAuthService, {
      authMode: "jwt_bearer",
      actorType: "tenant_admin",
      actorId: invitedUser.userId,
      principalId: invitedSnapshot.principal.principalId,
      membershipId: invitedSnapshot.membership.membershipId,
      subject: invitedUser.userId,
      realm: "tenant",
      tenantId: invitedUser.tenantId,
      roleFamilies: ["tenant"],
      roles: [invitedUser.roleCode],
      scopes: ["tenant:read"],
      requestId: "req-proof-pending-token-001",
    });

    await expect(
      fixture.jwtAuthService.verifyAccessToken(invitedToken),
    ).resolves.toBeNull();
  });

  it("honors OpenRoute metadata for public endpoints", () => {
    const guard = new BootstrapAuthGuard(new Reflector());
    const request: AuthenticatedRequestLike = {
      headers: {},
      method: "GET",
      originalUrl: "/api/identity/context",
    };
    class PublicHandler {
      handler() {}
    }
    const descriptor = Object.getOwnPropertyDescriptor(
      PublicHandler.prototype,
      "handler",
    );
    expect(descriptor).toBeDefined();
    if (!descriptor) {
      throw new Error("expected descriptor");
    }
    OpenRoute()(PublicHandler.prototype, "handler", descriptor);

    const context = createExecutionContext(
      request,
      PublicHandler.prototype.handler,
      PublicHandler,
    );

    expect(guard.canActivate(context)).toBe(true);
  });

  it("still resolves bearer identity on OpenRoute endpoints when a token is present", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.JWT_ISSUER = "drts-tests";
    process.env.JWT_AUDIENCE = "drts-api";

    const jwtAuthService = new JwtAuthService();
    const token = await issueDurableBearerToken(jwtAuthService, {
      authMode: "jwt_bearer",
      actorType: "tenant_admin",
      actorId: "tenant-admin-001",
      realm: "tenant",
      tenantId: "tenant-demo-001",
      roleFamilies: ["tenant"],
      roles: ["tenant_admin"],
      scopes: ["tenant:read"],
      requestId: null,
    });
    const guard = new BootstrapAuthGuard(new Reflector(), jwtAuthService);
    const request: AuthenticatedRequestLike = {
      headers: {
        authorization: `Bearer ${token}`,
      },
      method: "GET",
      originalUrl: "/api/identity/context",
    };
    class PublicHandler {
      handler() {}
    }
    const descriptor = Object.getOwnPropertyDescriptor(
      PublicHandler.prototype,
      "handler",
    );
    expect(descriptor).toBeDefined();
    if (!descriptor) {
      throw new Error("expected descriptor");
    }
    OpenRoute()(PublicHandler.prototype, "handler", descriptor);

    const context = createExecutionContext(
      request,
      PublicHandler.prototype.handler,
      PublicHandler,
    );

    expect(await guard.canActivate(context)).toBe(true);
    expect(request.identity).toMatchObject({
      authMode: "jwt_bearer",
      actorId: "tenant-admin-001",
      tenantId: "tenant-demo-001",
    });

    delete process.env.JWT_SECRET;
    delete process.env.JWT_ISSUER;
    delete process.env.JWT_AUDIENCE;
    delete process.env.DRTS_TENANT_BOOTSTRAP_MODE;
  });

  it("rejects bootstrap identities on OpenRoute endpoints in strict auth environments", () => {
    process.env.APP_ENV = "staging";

    const guard = new BootstrapAuthGuard(new Reflector());
    const request: AuthenticatedRequestLike = {
      headers: {
        "x-actor-type": "platform_admin",
        "x-actor-id": "spoofed-admin",
        "x-realm": "platform",
      },
      method: "GET",
      originalUrl: "/api/identity/context",
    };
    class PublicHandler {
      handler() {}
    }
    const descriptor = Object.getOwnPropertyDescriptor(
      PublicHandler.prototype,
      "handler",
    );
    expect(descriptor).toBeDefined();
    if (!descriptor) {
      throw new Error("expected descriptor");
    }
    OpenRoute()(PublicHandler.prototype, "handler", descriptor);

    expect(() =>
      guard.canActivate(
        createExecutionContext(
          request,
          PublicHandler.prototype.handler,
          PublicHandler,
        ),
      ),
    ).toThrowError(ApiRequestError);

    delete process.env.APP_ENV;
  });

  it("fails closed for an unclassified controller route in a strict environment", () => {
    process.env.APP_ENV = "staging";
    const guard = new BootstrapAuthGuard(new Reflector());
    const request: AuthenticatedRequestLike = {
      headers: {},
      method: "GET",
      originalUrl: "/api/future-unclassified-route",
    };

    expect(() =>
      guard.canActivate(createExecutionContext(request)),
    ).toThrowError(ApiRequestError);

    delete process.env.APP_ENV;
  });

  it("rejects tenant bootstrap identities on call-center order creation", () => {
    const guard = new BootstrapAuthGuard(new Reflector());
    const request: AuthenticatedRequestLike = {
      headers: {
        "x-actor-type": "tenant_admin",
        "x-actor-id": "tenant-admin-001",
        "x-realm": "tenant",
        "x-tenant-id": "tenant-demo-001",
        "x-roles": "tenant_admin",
        "x-scopes": "tenant:read tenant:write owned:write",
      },
      method: "POST",
      originalUrl: "/api/call-center/orders",
    };

    expect(() =>
      guard.canActivate(createExecutionContext(request)),
    ).toThrowError(ApiRequestError);

    try {
      guard.canActivate(createExecutionContext(request));
    } catch (error) {
      const apiError = error as ApiRequestError;
      expect(apiError.getStatus()).toBe(403);
      expect(apiError.getResponse()).toMatchObject({
        error: {
          code: "AUTH_REALM_DENIED",
        },
      });
    }
  });

  it("prefers x-drts-authorization for app JWTs when outer authorization is used elsewhere", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.JWT_ISSUER = "drts-tests";
    process.env.JWT_AUDIENCE = "drts-api";

    const jwtAuthService = new JwtAuthService();
    const token = await issueDurableBearerToken(jwtAuthService, {
      authMode: "jwt_bearer",
      actorType: "platform_admin",
      actorId: "platform-admin-001",
      realm: "platform",
      tenantId: null,
      roleFamilies: ["platform"],
      roles: ["platform_admin"],
      scopes: ["foundation:read", "foundation:write"],
      requestId: null,
    });
    const guard = new BootstrapAuthGuard(new Reflector(), jwtAuthService);
    const request: AuthenticatedRequestLike = {
      headers: {
        authorization: "Bearer outer-iap-token",
        "x-drts-authorization": `Bearer ${token}`,
      },
      method: "GET",
      originalUrl: "/api/identity/context",
    };
    class PublicHandler {
      handler() {}
    }
    const descriptor = Object.getOwnPropertyDescriptor(
      PublicHandler.prototype,
      "handler",
    );
    expect(descriptor).toBeDefined();
    if (!descriptor) {
      throw new Error("expected descriptor");
    }
    OpenRoute()(PublicHandler.prototype, "handler", descriptor);

    const context = createExecutionContext(
      request,
      PublicHandler.prototype.handler,
      PublicHandler,
    );

    expect(await guard.canActivate(context)).toBe(true);
    expect(request.identity).toMatchObject({
      authMode: "jwt_bearer",
      actorId: "platform-admin-001",
      realm: "platform",
    });

    delete process.env.JWT_SECRET;
    delete process.env.JWT_ISSUER;
    delete process.env.JWT_AUDIENCE;
    delete process.env.DRTS_TENANT_BOOTSTRAP_MODE;
  });

  it("rejects decorator-scoped endpoints when scopes are missing", () => {
    const guard = new BootstrapAuthGuard(new Reflector());
    const request: AuthenticatedRequestLike = {
      headers: {
        "x-actor-type": "platform_admin",
        "x-actor-id": "platform-admin-001",
        "x-realm": "platform",
        "x-scopes": "foundation:write",
      },
      method: "POST",
      originalUrl:
        "/api/platform-admin/multi-taxi-ratings/rating-001/invalidate",
    };
    class ScopedHandler {
      handler() {}
    }
    const descriptor = Object.getOwnPropertyDescriptor(
      ScopedHandler.prototype,
      "handler",
    );
    expect(descriptor).toBeDefined();
    if (!descriptor) {
      throw new Error("expected descriptor");
    }
    RequireScopes("tenant:write")(
      ScopedHandler.prototype,
      "handler",
      descriptor,
    );

    const context = createExecutionContext(
      request,
      ScopedHandler.prototype.handler,
      ScopedHandler,
    );

    expect(() => guard.canActivate(context)).toThrowError(ApiRequestError);
  });

  it("allows protected endpoints when the bootstrap identity has matching scopes", () => {
    const guard = new BootstrapAuthGuard(new Reflector());
    const request: AuthenticatedRequestLike = {
      headers: {
        "x-actor-type": "tenant_admin",
        "x-actor-id": "tenant-admin-001",
        "x-realm": "tenant",
        "x-scopes": "tenant:webhooks:write tenant:read",
      },
      method: "POST",
      originalUrl: "/api/unmatched-route",
    };
    class ScopedHandler {
      handler() {}
    }
    const descriptor = Object.getOwnPropertyDescriptor(
      ScopedHandler.prototype,
      "handler",
    );
    expect(descriptor).toBeDefined();
    if (!descriptor) {
      throw new Error("expected descriptor");
    }
    RequireScopes("tenant:webhooks:write")(
      ScopedHandler.prototype,
      "handler",
      descriptor,
    );

    const context = createExecutionContext(
      request,
      ScopedHandler.prototype.handler,
      ScopedHandler,
    );

    expect(guard.canActivate(context)).toBe(true);
    expect(request.identity?.actorType).toBe("tenant_admin");
    expect(request.identity?.scopes).toContain("tenant:webhooks:write");
  });

  it("returns 403 when rating moderation capability is missing", () => {
    const guard = new BootstrapAuthGuard(new Reflector());
    const request: AuthenticatedRequestLike = {
      headers: {
        "x-actor-type": "platform_admin",
        "x-actor-id": "platform-admin-001",
        "x-realm": "platform",
        "x-scopes": "audit:read",
      },
      method: "POST",
      originalUrl: "/api/unmatched-route",
    };
    const context = createExecutionContext(
      request,
      MultiTaxiController.prototype.invalidatePassengerRating as never,
      MultiTaxiController as never,
    );

    expect(() => guard.canActivate(context)).toThrowError(ApiRequestError);
    try {
      guard.canActivate(context);
    } catch (error) {
      const apiError = error as ApiRequestError;
      expect(apiError.getStatus()).toBe(403);
      expect(apiError.getResponse()).toMatchObject({
        error: {
          code: "AUTH_SCOPE_DENIED",
          details: expect.objectContaining({
            requiredScopes: expect.arrayContaining([
              "multi_taxi_ratings:moderate",
            ]),
          }),
        },
      });
    }
  });

  it("allows platform rating moderation with the required capability", () => {
    const guard = new BootstrapAuthGuard(new Reflector());
    const request: AuthenticatedRequestLike = {
      headers: {
        "x-actor-type": "platform_admin",
        "x-actor-id": "platform-admin-001",
        "x-realm": "platform",
        "x-scopes": "foundation:write multi_taxi_ratings:moderate",
      },
      method: "POST",
      originalUrl:
        "/api/platform-admin/multi-taxi-ratings/rating-001/invalidate",
    };
    const context = createExecutionContext(
      request,
      MultiTaxiController.prototype.invalidatePassengerRating as never,
      MultiTaxiController as never,
    );

    expect(guard.canActivate(context)).toBe(true);
    expect(request.identity).toMatchObject({
      actorId: "platform-admin-001",
      realm: "platform",
      scopes: ["foundation:write", "multi_taxi_ratings:moderate"],
    });
  });

  it("returns 403 when rating read capability is missing", () => {
    const guard = new BootstrapAuthGuard(new Reflector());
    const request: AuthenticatedRequestLike = {
      headers: {
        "x-actor-type": "platform_admin",
        "x-actor-id": "platform-admin-001",
        "x-realm": "platform",
        "x-scopes": "foundation:read",
      },
      method: "GET",
      originalUrl: "/api/platform-admin/multi-taxi-ratings",
    };
    const context = createExecutionContext(
      request,
      MultiTaxiController.prototype.listPassengerRatingReviews as never,
      MultiTaxiController as never,
    );

    expect(() => guard.canActivate(context)).toThrowError(ApiRequestError);
    try {
      guard.canActivate(context);
    } catch (error) {
      const apiError = error as ApiRequestError;
      expect(apiError.getStatus()).toBe(403);
      expect(apiError.getResponse()).toMatchObject({
        error: {
          code: "AUTH_SCOPE_DENIED",
          details: expect.objectContaining({
            requiredScopes: expect.arrayContaining([
              "foundation:read",
              "multi_taxi_ratings:read",
            ]),
          }),
        },
      });
    }
  });

  it("allows platform rating reads with the required capability", () => {
    const guard = new BootstrapAuthGuard(new Reflector());
    const request: AuthenticatedRequestLike = {
      headers: {
        "x-actor-type": "platform_admin",
        "x-actor-id": "platform-admin-001",
        "x-realm": "platform",
        "x-scopes": "foundation:read multi_taxi_ratings:read",
      },
      method: "GET",
      originalUrl:
        "/api/platform-admin/multi-taxi-rating-authorities/driver-001",
    };
    const context = createExecutionContext(
      request,
      MultiTaxiController.prototype.getDriverRatingAuthority as never,
      MultiTaxiController as never,
    );

    expect(guard.canActivate(context)).toBe(true);
    expect(request.identity).toMatchObject({
      actorId: "platform-admin-001",
      realm: "platform",
      scopes: ["foundation:read", "multi_taxi_ratings:read"],
    });
  });

  it("denies ops identities from requesting sandbox legal-hold release", () => {
    const guard = new BootstrapAuthGuard(new Reflector());
    const request: AuthenticatedRequestLike = {
      headers: {
        "x-actor-type": "ops_user",
        "x-actor-id": "roc-operator-001",
        "x-realm": "ops",
        "x-scopes": "sandbox.investigation.read sandbox.evidence.preview",
      },
      method: "POST",
      originalUrl: "/api/unmatched-route",
    };
    class ScopedHandler {
      handler() {}
    }
    const descriptor = Object.getOwnPropertyDescriptor(
      ScopedHandler.prototype,
      "handler",
    );
    expect(descriptor).toBeDefined();
    if (!descriptor) {
      throw new Error("expected descriptor");
    }
    RequireRealms("platform")(ScopedHandler);
    RequireScopes("sandbox.legal_hold.release.request")(
      ScopedHandler.prototype,
      "handler",
      descriptor,
    );

    const context = createExecutionContext(
      request,
      ScopedHandler.prototype.handler,
      ScopedHandler,
    );

    expect(() => guard.canActivate(context)).toThrowError(ApiRequestError);

    try {
      guard.canActivate(context);
    } catch (error) {
      const apiError = error as ApiRequestError;
      expect(apiError.getStatus()).toBe(403);
      expect(apiError.getResponse()).toMatchObject({
        error: {
          code: "AUTH_REALM_DENIED",
        },
      });
    }
  });

  it("keeps route-policy scopes active when class-level realms are present", () => {
    const guard = new BootstrapAuthGuard(new Reflector());
    const request: AuthenticatedRequestLike = {
      headers: {
        "x-actor-type": "ops_user",
        "x-actor-id": "ops-user-001",
        "x-realm": "ops",
        "x-scopes": "reports:read",
      },
      method: "POST",
      originalUrl: "/api/regulatory/notifications",
    };
    class RegulatoryControllerLike {}
    RequireRealms("platform", "ops")(RegulatoryControllerLike);

    const context = createExecutionContext(
      request,
      function createNotificationHandler() {},
      RegulatoryControllerLike,
    );

    expect(() => guard.canActivate(context)).toThrowError(ApiRequestError);
  });

  it("accepts SSE bootstrap identity from query params on ops dispatch streams", () => {
    const guard = new BootstrapAuthGuard(new Reflector());
    const request: AuthenticatedRequestLike = {
      headers: {},
      method: "GET",
      originalUrl:
        "/api/ops/dispatch-events?actorType=ops_user&actorId=ops-007&realm=ops",
      query: {
        actorType: "ops_user",
        actorId: "ops-007",
        realm: "ops",
      },
    };

    const context = createExecutionContext(request);

    expect(guard.canActivate(context)).toBe(true);
    expect(request.identity).toMatchObject({
      actorType: "ops_user",
      actorId: "ops-007",
      realm: "ops",
    });
    expect(request.identity?.scopes).toContain("dispatch:read");
  });

  it("accepts verified bearer tokens and marks authMode as jwt_bearer", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.JWT_ISSUER = "drts-tests";
    process.env.JWT_AUDIENCE = "drts-api";

    const jwtAuthService = new JwtAuthService();
    const token = await issueDurableBearerToken(jwtAuthService, {
      authMode: "jwt_bearer",
      actorType: "platform_admin",
      actorId: "platform-admin-001",
      realm: "platform",
      tenantId: null,
      roleFamilies: ["platform"],
      roles: ["platform_admin"],
      scopes: ["foundation:write"],
      requestId: null,
    });
    const guard = new BootstrapAuthGuard(new Reflector(), jwtAuthService);
    const request: AuthenticatedRequestLike = {
      headers: {
        authorization: `Bearer ${token}`,
      },
      method: "POST",
      originalUrl: "/api/platform-admin/public-info",
    };

    const context = createExecutionContext(request);

    expect(await guard.canActivate(context)).toBe(true);
    expect(request.identity).toMatchObject({
      authMode: "jwt_bearer",
      actorType: "platform_admin",
      actorId: "platform-admin-001",
      realm: "platform",
    });

    delete process.env.JWT_SECRET;
    delete process.env.JWT_ISSUER;
    delete process.env.JWT_AUDIENCE;
  });

  it("applies queue read realm and scope policy to verified bearer tokens", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.JWT_ISSUER = "drts-tests";
    process.env.JWT_AUDIENCE = "drts-api";
    const jwtAuthService = new JwtAuthService();
    const createToken = (realm: "ops" | "tenant", scopes: string[]) =>
      issueDurableBearerToken(jwtAuthService, {
        authMode: "jwt_bearer",
        actorType: realm === "ops" ? "ops_user" : "tenant_admin",
        actorId: `${realm}-queue-reader-001`,
        realm,
        tenantId: realm === "tenant" ? "tenant-demo-001" : null,
        roleFamilies: [realm],
        roles: [realm === "ops" ? "ops_dispatcher" : "tenant_admin"],
        scopes,
        requestId: null,
      });
    const guard = new BootstrapAuthGuard(new Reflector(), jwtAuthService);
    const createQueueRequest = (token: string): AuthenticatedRequestLike => ({
      headers: { authorization: `Bearer ${token}` },
      method: "GET",
      originalUrl: "/api/dispatch/queue",
    });

    await expectApiRequestError(async () =>
      guard.canActivate(
        createExecutionContext(
          createQueueRequest(await createToken("tenant", ["dispatch:read"])),
        ),
      ),
    );
    await expectApiRequestError(async () =>
      guard.canActivate(
        createExecutionContext(
          createQueueRequest(await createToken("ops", [])),
        ),
      ),
    );
    expect(
      await guard.canActivate(
        createExecutionContext(
          createQueueRequest(await createToken("ops", ["dispatch:read"])),
        ),
      ),
    ).toBe(true);

    delete process.env.JWT_SECRET;
    delete process.env.JWT_ISSUER;
    delete process.env.JWT_AUDIENCE;
  });

  it("accepts bearer tokens even when issuer and audience are not configured", async () => {
    process.env.JWT_SECRET = "test-secret";
    delete process.env.JWT_ISSUER;
    delete process.env.JWT_AUDIENCE;

    const jwtAuthService = new JwtAuthService();
    const token = await issueDurableBearerToken(jwtAuthService, {
      authMode: "jwt_bearer",
      actorType: "tenant_admin",
      actorId: "tenant-admin-001",
      realm: "tenant",
      tenantId: "tenant-demo-001",
      roleFamilies: ["tenant"],
      roles: ["tenant_admin"],
      scopes: ["tenant:read", "identity:read"],
      requestId: null,
    });
    const guard = new BootstrapAuthGuard(new Reflector(), jwtAuthService);
    const request: AuthenticatedRequestLike = {
      headers: {
        authorization: `Bearer ${token}`,
      },
      method: "GET",
      originalUrl: "/api/identity/context",
    };

    const context = createExecutionContext(request);

    expect(await guard.canActivate(context)).toBe(true);
    expect(request.identity).toMatchObject({
      authMode: "jwt_bearer",
      actorId: "tenant-admin-001",
      tenantId: "tenant-demo-001",
    });

    delete process.env.JWT_SECRET;
    delete process.env.DRTS_TENANT_BOOTSTRAP_MODE;
  });

  it("rejects bearer tokens with the wrong audience", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.JWT_ISSUER = "drts-tests";
    process.env.JWT_AUDIENCE = "drts-api";

    const signingService = new JwtAuthService();
    delete process.env.JWT_AUDIENCE;
    process.env.JWT_AUDIENCE = "wrong-audience";
    const wrongAudienceToken = await issueDurableBearerToken(signingService, {
      authMode: "jwt_bearer",
      actorType: "platform_admin",
      actorId: "platform-admin-001",
      realm: "platform",
      tenantId: null,
      roleFamilies: ["platform"],
      roles: ["platform_admin"],
      scopes: ["foundation:write"],
      requestId: null,
    });
    process.env.JWT_AUDIENCE = "drts-api";

    const guard = new BootstrapAuthGuard(new Reflector(), new JwtAuthService());
    const request: AuthenticatedRequestLike = {
      headers: {
        authorization: `Bearer ${wrongAudienceToken}`,
      },
      method: "POST",
      originalUrl: "/api/platform-admin/public-info",
    };

    const context = createExecutionContext(request);

    await expectApiRequestError(() => guard.canActivate(context));

    delete process.env.JWT_SECRET;
    delete process.env.JWT_ISSUER;
    delete process.env.JWT_AUDIENCE;
  });
});

describe("bootstrap auth guard: Cloud Scheduler OIDC token reuse on idempotent system routes", () => {
  const SCHEDULER_AUDIENCE = "https://api.dev.drts.internal";
  const SCHEDULER_SERVICE_ACCOUNT_EMAIL =
    "drts-dev-scheduler@dev-project.iam.gserviceaccount.com";
  const SCHEDULER_PRINCIPAL_ID = "svc-drts-dev-scheduler";

  function configureSchedulerRegistry(routeScopes: string[], scopes: string[]) {
    process.env.WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS = JSON.stringify([
      {
        serviceAccountEmail: SCHEDULER_SERVICE_ACCOUNT_EMAIL,
        principalId: SCHEDULER_PRINCIPAL_ID,
        actorId: "drts-dev-scheduler",
        roles: [],
        scopes,
        allowedTokenAudiences: [SCHEDULER_AUDIENCE],
        routeScopes,
      },
    ]);
  }

  let schedulerKidCounter = 0;

  function signSchedulerToken(): string {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const jwk = publicKey.export({ format: "jwk" }) as {
      kty: string;
      n: string;
      e: string;
    };
    // A fresh kid per signing call (rather than a fixed constant) avoids
    // colliding with this adapter module's own cross-test JWKS cache
    // (`fetchGoogleJwks`'s 10-minute TTL is a module-level singleton, not
    // reset between tests) -- a repeated kid here would make a later test's
    // freshly generated keypair get "verified" against an earlier test's
    // still-cached public key for that same kid and fail closed for the
    // wrong reason.
    const kid = `scheduler-test-key-${schedulerKidCounter++}`;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              keys: [{ kty: jwk.kty, kid, n: jwk.n, e: jwk.e }],
            }),
            { status: 200 },
          ),
      ),
    );
    const now = Math.floor(Date.now() / 1000);
    return jwt.sign(
      {
        iss: "https://accounts.google.com",
        sub: "scheduler-subject-001",
        email: SCHEDULER_SERVICE_ACCOUNT_EMAIL,
        email_verified: true,
        aud: SCHEDULER_AUDIENCE,
        iat: now,
        exp: now + 300,
      },
      privateKey,
      { algorithm: "RS256", keyid: kid },
    );
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS;
  });

  it("reproduces the root cause: the adapter's default one-time-use ledger rejects Cloud Scheduler's second presentation of its own cached, still-valid OIDC token", async () => {
    // Cloud Scheduler mints one OIDC token per HTTP target and reuses the
    // identical cached assertion across the job's successive firings for
    // most of that token's validity window -- it does not mint a fresh one
    // per invocation. `verifyServicePrincipal` defaults to one-time-use
    // (`enforceReplayProtection` default `true`), so the *second* firing with
    // the still-valid, unexpired, never-before-rejected token is the one that
    // 401s -- an intermittent failure driven purely by call order, not by
    // anything wrong with the token itself.
    configureSchedulerRegistry(
      ["POST internal/scheduled-tasks/mail-outbox/drain"],
      ["notification-delivery:drain"],
    );
    const adapter = new GoogleWorkloadIdentityAdapter(new IdentityRepository());
    const token = signSchedulerToken();
    const context = {
      requestMethod: "POST",
      requestPath: "/api/internal/scheduled-tasks/mail-outbox/drain",
    };

    const first = await adapter.verifyServicePrincipal(
      { "x-drts-google-id-token": token },
      context,
    );
    expect(first.principalId).toBe(SCHEDULER_PRINCIPAL_ID);

    await expect(
      adapter.verifyServicePrincipal(
        { "x-drts-google-id-token": token },
        context,
      ),
    ).rejects.toMatchObject({ code: "WORKLOAD_ASSERTION_REPLAYED" });
  });

  it.each([
    [
      "mail-outbox drain",
      "POST",
      "internal/scheduled-tasks/mail-outbox/drain",
      "notification-delivery:drain",
    ],
    [
      "approval-timeout-reminders run",
      "POST",
      "internal/scheduled-tasks/approval-timeout-reminders/run",
      "tenant-partner:approval-timeout-reminders:run",
    ],
  ])(
    "lets the guard accept the same reused, still-valid scheduler token every time on the idempotent %s route",
    async (_label, method, routePath, scope) => {
      configureSchedulerRegistry([`${method} ${routePath}`], [scope]);
      const googleWorkloadIdentityAdapter = new GoogleWorkloadIdentityAdapter(
        new IdentityRepository(),
      );
      const guard = new BootstrapAuthGuard(
        new Reflector(),
        new JwtAuthService(),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        googleWorkloadIdentityAdapter,
      );
      const token = signSchedulerToken();

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const request: AuthenticatedRequestLike = {
          headers: { authorization: `Bearer ${token}` },
          method,
          originalUrl: `/api/${routePath}`,
        };
        const context = createExecutionContext(request);
        expect(await guard.canActivate(context)).toBe(true);
        expect(request.identity).toMatchObject({
          authMode: "jwt_bearer",
          actorType: "system",
          realm: "system",
          principalId: SCHEDULER_PRINCIPAL_ID,
        });
      }
    },
  );

  it("still enforces one-time-use (and still denies an out-of-scope route) for a system-only route that is not on the idempotent allowlist", async () => {
    configureSchedulerRegistry(
      ["POST identity/privileged-role-grants/process-expiries"],
      ["identity:write"],
    );
    const googleWorkloadIdentityAdapter = new GoogleWorkloadIdentityAdapter(
      new IdentityRepository(),
    );
    const guard = new BootstrapAuthGuard(
      new Reflector(),
      new JwtAuthService(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      googleWorkloadIdentityAdapter,
    );
    const token = signSchedulerToken();
    const makeRequest = (): AuthenticatedRequestLike => ({
      headers: { authorization: `Bearer ${token}` },
      method: "POST",
      originalUrl: "/api/identity/privileged-role-grants/process-expiries",
    });

    expect(await guard.canActivate(createExecutionContext(makeRequest()))).toBe(
      true,
    );

    const warnSpy = vi
      .spyOn(Logger.prototype, "warn")
      .mockImplementation(() => undefined);

    await expectApiRequestError(
      () => guard.canActivate(createExecutionContext(makeRequest())),
      (error) => {
        expect(error.code).toBe("JWT_INVALID");
      },
    );

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("WORKLOAD_ASSERTION_REPLAYED"),
    );
    const anyLoggedCallIncludesToken = warnSpy.mock.calls.some(([message]) =>
      typeof message === "string" ? message.includes(token) : false,
    );
    expect(anyLoggedCallIncludesToken).toBe(false);

    warnSpy.mockRestore();
  });

  it("logs the denial reason code (never the token) when a reused scheduler token fails a check other than replay, e.g. an out-of-scope route", async () => {
    configureSchedulerRegistry(
      ["POST internal/scheduled-tasks/mail-outbox/drain"],
      ["notification-delivery:drain"],
    );
    const googleWorkloadIdentityAdapter = new GoogleWorkloadIdentityAdapter(
      new IdentityRepository(),
    );
    const guard = new BootstrapAuthGuard(
      new Reflector(),
      new JwtAuthService(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      googleWorkloadIdentityAdapter,
    );
    const token = signSchedulerToken();
    const warnSpy = vi
      .spyOn(Logger.prototype, "warn")
      .mockImplementation(() => undefined);

    // This principal's routeScopes only cover the mail-outbox drain route, so
    // a request to the other scheduled-task route must still be denied.
    await expectApiRequestError(
      () =>
        guard.canActivate(
          createExecutionContext({
            headers: { authorization: `Bearer ${token}` },
            method: "POST",
            originalUrl:
              "/api/internal/scheduled-tasks/approval-timeout-reminders/run",
          }),
        ),
      (error) => {
        expect(error.code).toBe("JWT_INVALID");
      },
    );

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("WORKLOAD_ROUTE_SCOPE_DENIED"),
    );
    const anyLoggedCallIncludesToken = warnSpy.mock.calls.some(([message]) =>
      typeof message === "string" ? message.includes(token) : false,
    );
    expect(anyLoggedCallIncludesToken).toBe(false);

    warnSpy.mockRestore();
  });
});

describe("internal key middleware", () => {
  it("skips enforcement when DRTS_INTERNAL_KEY is not configured", async () => {
    await expect(
      validateInternalKey(
        {
          headers: {},
          originalUrl: "/api/tenant/webhooks",
          method: "POST",
        },
        "",
      ),
    ).resolves.not.toThrow();
  });

  it("allows health endpoints without the internal key", async () => {
    expect(isHealthRequest("/health")).toBe(true);
    expect(isHealthRequest("/api/health?probe=1")).toBe(true);
    await expect(
      validateInternalKey(
        {
          headers: {},
          originalUrl: "/api/health?probe=1",
          method: "GET",
        },
        "staging-secret",
      ),
    ).resolves.not.toThrow();
  });

  it("allows browser preflight requests without the internal key", async () => {
    await expect(
      validateInternalKey(
        {
          headers: {},
          method: "OPTIONS",
          originalUrl: "/api/tenant/webhooks",
        },
        "staging-secret",
      ),
    ).resolves.not.toThrow();
  });

  it("rejects bootstrap headers on protected routes without the internal key", async () => {
    await expect(
      validateInternalKey(
        {
          headers: {
            "x-actor-type": "tenant_admin",
            "x-actor-id": "tenant-admin-001",
            "x-realm": "tenant",
          },
          method: "POST",
          originalUrl: "/api/tenant/webhooks",
        },
        "staging-secret",
      ),
    ).rejects.toBeInstanceOf(ApiRequestError);
  });

  it("rejects x-realm-only requests that do not provide a validated bootstrap identity", async () => {
    await expect(
      validateInternalKey(
        {
          headers: {
            "x-realm": "tenant",
          },
          method: "POST",
          originalUrl: "/api/tenant/webhooks",
        },
        "staging-secret",
      ),
    ).rejects.toBeInstanceOf(ApiRequestError);
  });

  it("allows explicit public routes without the internal key", async () => {
    await expect(
      validateInternalKey(
        {
          headers: {},
          method: "GET",
          originalUrl: "/api/identity/context",
        },
        "staging-secret",
      ),
    ).resolves.not.toThrow();
  });

  it("allows public tenant role-catalog reads without the internal key", async () => {
    await expect(
      validateInternalKey(
        {
          headers: {},
          method: "GET",
          originalUrl: "/api/tenant/roles",
        },
        "staging-secret",
      ),
    ).resolves.not.toThrow();
  });

  it("allows tenant bootstrap-session issuance without the internal key", async () => {
    await expect(
      validateInternalKey(
        {
          headers: {},
          method: "POST",
          originalUrl: "/api/auth/tenant/bootstrap-session",
        },
        "staging-secret",
      ),
    ).resolves.not.toThrow();
  });

  it("allows partner bootstrap-session issuance without the internal key", async () => {
    await expect(
      validateInternalKey(
        {
          headers: {},
          method: "POST",
          originalUrl: "/api/auth/partner/bootstrap-session",
        },
        "staging-secret",
      ),
    ).resolves.not.toThrow();
  });

  it("allows bearer-authenticated tenant routes without the internal key", async () => {
    await expect(
      validateInternalKey(
        {
          headers: {
            authorization: "Bearer session-token-001",
          },
          method: "GET",
          originalUrl: "/api/tenant/passengers",
        },
        "staging-secret",
      ),
    ).resolves.not.toThrow();
  });

  it("rejects uncovered admin routes without the internal key", async () => {
    await expect(
      validateInternalKey(
        {
          headers: {},
          method: "GET",
          originalUrl: "/api/admin/flags",
        },
        "staging-secret",
      ),
    ).rejects.toBeInstanceOf(ApiRequestError);
  });

  it("rejects uncovered driver-settings routes without the internal key", async () => {
    await expect(
      validateInternalKey(
        {
          headers: {},
          method: "PATCH",
          originalUrl: "/api/driver-settings/drv-001",
        },
        "staging-secret",
      ),
    ).rejects.toBeInstanceOf(ApiRequestError);
  });

  it("rejects bootstrap headers on uncovered driver-settings routes", async () => {
    await expect(
      validateInternalKey(
        {
          headers: {
            "x-actor-type": "driver_user",
            "x-actor-id": "driver-001",
            "x-realm": "driver",
          },
          method: "PATCH",
          originalUrl: "/api/driver-settings/drv-001",
        },
        "staging-secret",
      ),
    ).rejects.toBeInstanceOf(ApiRequestError);
  });

  it("rejects system-scoped protected routes when the internal key header is missing", async () => {
    await expect(
      validateInternalKey(
        {
          headers: {
            "x-realm": "system",
          },
          method: "POST",
          originalUrl: "/api/tenant/webhooks",
        },
        "staging-secret",
      ),
    ).rejects.toBeInstanceOf(ApiRequestError);
  });

  it("rejects protected routes when the internal key header is invalid", async () => {
    await expect(
      validateInternalKey(
        {
          headers: {
            "x-realm": "system",
            "x-drts-internal-key": "wrong-secret",
          },
          method: "POST",
          originalUrl: "/api/tenant/webhooks",
        },
        "staging-secret",
      ),
    ).rejects.toBeInstanceOf(ApiRequestError);
  });

  it("rejects a matching internal key header now that INTERNAL_KEY_EXCP_002 is retired -- no registry entry uses that header anymore (SEC-INTERNAL-KEY-WIF-MIGRATION-20260930)", async () => {
    let error: ApiRequestError | null = null;
    try {
      await validateInternalKey(
        {
          headers: {
            "x-realm": "system",
            "x-drts-internal-key": "staging-secret",
          },
          method: "POST",
          originalUrl: "/api/tenant/webhooks",
        },
        "staging-secret",
      );
    } catch (caught) {
      error = caught as ApiRequestError;
    }
    expect(error?.getStatus()).toBe(401);
    expect(error?.code).toBe("INTERNAL_KEY_INVALID");
  });

  it("allows protected routes when the control-plane inner bearer header is present", async () => {
    await expect(
      validateInternalKey(
        {
          headers: {
            "x-drts-authorization": "Bearer inner-control-plane-token",
          },
          method: "POST",
          originalUrl: "/api/platform-admin/public-info",
        },
        "staging-secret",
      ),
    ).resolves.not.toThrow();
  });

  it("no longer falls back to the internal key when Google workload identity verification is not configured (INTERNAL_KEY_EXCP_002 retired, SEC-INTERNAL-KEY-WIF-MIGRATION-20260930)", async () => {
    let error: ApiRequestError | null = null;
    try {
      await validateInternalKey(
        {
          headers: {
            "x-realm": "system",
            "x-drts-internal-key": "staging-secret",
            "x-drts-google-id-token": "not-a-real-token",
          },
          method: "POST",
          originalUrl: "/api/tenant/webhooks",
        },
        "staging-secret",
      );
    } catch (caught) {
      error = caught as ApiRequestError;
    }
    expect(error?.getStatus()).toBe(401);
    expect(error?.code).toBe("INTERNAL_KEY_INVALID");
  });

  it("invokes next() after successful validation (health endpoint bypass, unaffected by INTERNAL_KEY_EXCP_002's retirement)", async () => {
    const middleware = new InternalKeyMiddleware();
    const next = vi.fn();

    await middleware.use(
      {
        headers: {},
        method: "GET",
        originalUrl: "/api/health",
      },
      {},
      next,
    );

    expect(next).toHaveBeenCalledOnce();
  });
});

describe("tenant bootstrap-session auth controller", () => {
  it("exchanges a verified tenant OIDC login with trusted MFA for a DRTS session", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.JWT_ISSUER = "drts-tests";
    process.env.JWT_AUDIENCE = "drts-api";
    process.env.TENANT_OIDC_ISSUER = "https://tenant-idp.tests";
    process.env.TENANT_OIDC_AUDIENCE = "tenant-portal-tests";
    process.env.TENANT_OIDC_JWT_SECRET = "tenant-oidc-test-secret";
    const { controller } = await createOidcAuthFixture();
    const idToken = jwt.sign(
      {
        sub: "sub_oidc_admin_acme",
        email: "admin@acme.example",
        email_verified: true,
        amr: ["pwd", "webauthn"],
        acr: "aal2",
      },
      process.env.TENANT_OIDC_JWT_SECRET,
      {
        algorithm: "HS256",
        issuer: process.env.TENANT_OIDC_ISSUER,
        audience: process.env.TENANT_OIDC_AUDIENCE,
        expiresIn: "5m",
      },
    );

    const response = await controller.issueTenantOidcSession(
      { idToken },
      undefined,
      undefined,
      undefined,
      "req-tenant-oidc-001",
    );

    expect(response.data).toMatchObject({
      tokenType: "Bearer",
      profile: { email: "admin@acme.example", roleCode: "tenant_admin" },
    });
    const decoded = jwt.decode(response.data.accessToken) as jwt.JwtPayload;
    expect(decoded.amr).toEqual(expect.arrayContaining(["webauthn"]));
    expect(decoded.acr).toBe("aal2");

    delete process.env.JWT_SECRET;
    delete process.env.JWT_ISSUER;
    delete process.env.JWT_AUDIENCE;
    delete process.env.TENANT_OIDC_ISSUER;
    delete process.env.TENANT_OIDC_AUDIENCE;
    delete process.env.TENANT_OIDC_JWT_SECRET;
  });

  it("rejects tenant-admin OIDC login without a trusted MFA assertion", async () => {
    process.env.TENANT_OIDC_ISSUER = "https://tenant-idp.tests";
    process.env.TENANT_OIDC_AUDIENCE = "tenant-portal-tests";
    process.env.TENANT_OIDC_JWT_SECRET = "tenant-oidc-test-secret";
    const { controller } = await createOidcAuthFixture();
    const idToken = jwt.sign(
      {
        sub: "sub_oidc_admin_acme",
        email: "admin@acme.example",
        email_verified: true,
        amr: ["pwd"],
      },
      process.env.TENANT_OIDC_JWT_SECRET,
      {
        issuer: process.env.TENANT_OIDC_ISSUER,
        audience: process.env.TENANT_OIDC_AUDIENCE,
        expiresIn: "5m",
      },
    );

    await expectApiRequestError(
      () => controller.issueTenantOidcSession({ idToken }),
      (apiError) => expect(apiError.getStatus()).toBe(403),
    );

    delete process.env.TENANT_OIDC_ISSUER;
    delete process.env.TENANT_OIDC_AUDIENCE;
    delete process.env.TENANT_OIDC_JWT_SECRET;
  });

  it("issues a bearer session envelope for tenant portal login", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.JWT_ISSUER = "drts-tests";
    process.env.JWT_AUDIENCE = "drts-api";
    process.env.DRTS_TENANT_BOOTSTRAP_MODE = "fixture";

    const { controller, jwtAuthService } = createAuthFixture();

    const response = await controller.issueTenantBootstrapSession(
      {
        email: "ops@acme.example",
      },
      "req-tenant-bootstrap-001",
    );

    expect(response.data).toMatchObject({
      tokenType: "Bearer",
      expiresIn: "8h",
      profile: {
        email: "ops@acme.example",
        roleCode: "tenant_ops_admin",
        tenantId: "tenant-demo-001",
      },
      identity: {
        actorType: "tenant_admin",
        authMode: "jwt_bearer",
        realm: "tenant",
        roles: ["tenant_ops_admin"],
        scopes: expect.arrayContaining([
          "tenant:write",
          "tenant:webhooks:write",
          "owned:read",
          "owned:write",
        ]),
        tenantId: "tenant-demo-001",
      },
    });
    expect(response.data.accessToken).toMatch(/\S+/);
    const verifiedPayload = jwtAuthService.verify(response.data.accessToken);
    expect(verifiedPayload).toMatchObject({
      sub: response.data.profile.id,
      actorType: "tenant_admin",
      realm: "tenant",
      tenantId: "tenant-demo-001",
      roles: ["tenant_ops_admin"],
      scopes: expect.arrayContaining([
        "tenant:write",
        "tenant:webhooks:write",
        "owned:read",
        "owned:write",
      ]),
    });
    expect(
      verifiedPayload &&
        jwtAuthService.toRequestIdentity(verifiedPayload).authMode,
    ).toBe("jwt_bearer");

    delete process.env.JWT_SECRET;
    delete process.env.JWT_ISSUER;
    delete process.env.JWT_AUDIENCE;
  });

  it("prefers the server-side tenant user record when the email already exists", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.JWT_ISSUER = "drts-tests";
    process.env.JWT_AUDIENCE = "drts-api";
    process.env.DRTS_TENANT_BOOTSTRAP_MODE = "fixture";

    const { controller } = createAuthFixture();

    const response = await controller.issueTenantBootstrapSession(
      {
        email: "admin@acme.example",
      },
      "req-tenant-bootstrap-002",
    );

    expect(response.data.profile).toMatchObject({
      id: "tenant-user-demo-001",
      fullName: "Acme Tenant Admin",
      email: "admin@acme.example",
      roleCode: "tenant_admin",
      tenantId: "tenant-demo-001",
    });

    delete process.env.JWT_SECRET;
    delete process.env.JWT_ISSUER;
    delete process.env.JWT_AUDIENCE;
  });

  it("still issues a tenant bearer session when issuer and audience are unset", async () => {
    process.env.JWT_SECRET = "test-secret";
    delete process.env.JWT_ISSUER;
    delete process.env.JWT_AUDIENCE;
    process.env.DRTS_TENANT_BOOTSTRAP_MODE = "fixture";

    const { controller } = createAuthFixture();

    const response = await controller.issueTenantBootstrapSession(
      {
        email: "viewer@acme.example",
      },
      "req-tenant-bootstrap-003",
    );

    expect(response.data).toMatchObject({
      tokenType: "Bearer",
      profile: {
        email: "viewer@acme.example",
        roleCode: "tenant_viewer",
        tenantId: "tenant-demo-001",
      },
      identity: {
        roles: ["tenant_viewer"],
        scopes: expect.arrayContaining(["tenant:read", "reports:read"]),
      },
    });
    expect(response.data.accessToken).toMatch(/\S+/);

    delete process.env.JWT_SECRET;
    delete process.env.DRTS_TENANT_BOOTSTRAP_MODE;
  });

  it("rejects bootstrap session issuance for emails without an invited tenant user", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.DRTS_TENANT_BOOTSTRAP_MODE = "fixture";

    const { controller } = createAuthFixture();

    await expectApiRequestError(
      () =>
        controller.issueTenantBootstrapSession(
          {
            email: "unknown@acme.example",
          },
          "req-tenant-bootstrap-004",
        ),
      (apiError) => {
        expect(apiError.getStatus()).toBe(403);
        expect(apiError.getResponse()).toMatchObject({
          error: {
            code: "AUTH_SESSION_EXCHANGE_DENIED",
            message:
              "The authentication proof could not be matched to an active session exchange.",
          },
        });
      },
    );

    delete process.env.JWT_SECRET;
    delete process.env.DRTS_TENANT_BOOTSTRAP_MODE;
  });

  it("rejects bootstrap session issuance for suspended tenant users", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.DRTS_TENANT_BOOTSTRAP_MODE = "fixture";

    const { controller, tenantPartnerService } = createAuthFixture();
    const suspendedUser = tenantPartnerService
      .listTenantUsers("tenant-demo-001")
      .find((user) => user.email === "viewer@acme.example");
    expect(suspendedUser).toBeDefined();
    if (!suspendedUser) {
      throw new Error("expected seeded tenant user");
    }

    await tenantPartnerService.updateTenantUserRole(
      "tenant-demo-001",
      suspendedUser.userId,
      {
        roleCode: suspendedUser.roleCode,
        status: "suspended",
      },
      "req-tenant-bootstrap-suspend-001",
    );

    await expectApiRequestError(
      () =>
        controller.issueTenantBootstrapSession(
          {
            email: "viewer@acme.example",
          },
          "req-tenant-bootstrap-005",
        ),
      (apiError) => {
        expect(apiError.getStatus()).toBe(403);
        expect(apiError.getResponse()).toMatchObject({
          error: {
            code: "AUTH_SESSION_EXCHANGE_DENIED",
          },
        });
      },
    );

    delete process.env.JWT_SECRET;
    delete process.env.DRTS_TENANT_BOOTSTRAP_MODE;
  });

  it("rejects bootstrap session issuance when the tenant scope does not match the invited user", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.DRTS_TENANT_BOOTSTRAP_MODE = "fixture";

    const { controller, tenantPartnerService } = createAuthFixture();
    await tenantPartnerService.createTenantUser(
      "tenant-other-001",
      {
        email: "cross-tenant@acme.example",
        displayName: "Cross Tenant Admin",
        roleCode: "tenant_admin",
      },
      "req-tenant-bootstrap-cross-001",
    );

    await expectApiRequestError(
      () =>
        controller.issueTenantBootstrapSession(
          {
            email: "cross-tenant@acme.example",
            tenantId: "tenant-demo-001",
          },
          "req-tenant-bootstrap-006",
        ),
      (apiError) => {
        expect(apiError.getStatus()).toBe(403);
        expect(apiError.getResponse()).toMatchObject({
          error: {
            code: "AUTH_SESSION_EXCHANGE_DENIED",
          },
        });
      },
    );

    delete process.env.JWT_SECRET;
    delete process.env.DRTS_TENANT_BOOTSTRAP_MODE;
  });

  it("rejects email-only tenant bootstrap outside explicit local fixture mode", async () => {
    process.env.JWT_SECRET = "test-secret";

    const { controller } = createAuthFixture();

    await expectApiRequestError(
      () =>
        controller.issueTenantBootstrapSession(
          {
            email: "ops@acme.example",
          },
          "req-tenant-bootstrap-no-fixture-001",
        ),
      (apiError) => {
        expect(apiError.getStatus()).toBe(403);
        expect(apiError.getResponse()).toMatchObject({
          error: {
            code: "AUTH_SESSION_EXCHANGE_DENIED",
            message:
              "The authentication proof could not be matched to an active session exchange.",
          },
        });
      },
    );

    delete process.env.JWT_SECRET;
  });

  it("rejects email-only tenant bootstrap in production even when fixture mode is configured", async () => {
    process.env.APP_ENV = "production";
    process.env.JWT_SECRET = "test-secret";
    process.env.DRTS_TENANT_BOOTSTRAP_MODE = "fixture";

    const { controller } = createAuthFixture();

    await expectApiRequestError(
      () =>
        controller.issueTenantBootstrapSession(
          {
            email: "ops@acme.example",
          },
          "req-tenant-bootstrap-prod-001",
        ),
      (apiError) => {
        expect(apiError.getStatus()).toBe(403);
        expect(apiError.getResponse()).toMatchObject({
          error: {
            code: "AUTH_SESSION_EXCHANGE_DENIED",
            message:
              "The authentication proof could not be matched to an active session exchange.",
          },
        });
      },
    );

    delete process.env.APP_ENV;
    delete process.env.JWT_SECRET;
    delete process.env.DRTS_TENANT_BOOTSTRAP_MODE;
  });
});

describe("partner bootstrap-session auth controller", () => {
  it("issues a bearer session envelope for partner ingress", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.JWT_ISSUER = "drts-tests";
    process.env.JWT_AUDIENCE = "drts-api";
    process.env.PARTNER_INGRESS_KEY_BANK_DEMO_ALPHA_AIRPORT =
      "pk_demo_alpha_airport_20260428";

    const { controller, jwtAuthService } = createAuthFixture();

    const response = await controller.issuePartnerBootstrapSession(
      {
        entrySlug: "bank-demo-alpha-airport",
        apiKey: "pk_demo_alpha_airport_20260428",
      },
      "req-partner-bootstrap-001",
    );

    expect(response.data).toMatchObject({
      tokenType: "Bearer",
      expiresIn: "1h",
      partnerEntry: {
        entrySlug: "bank-demo-alpha-airport",
        partnerId: "partner-bank-demo-001",
        authMode: "partner_api_key",
      },
      identity: {
        actorType: "partner_api_key",
        actorId: "partner-key-alpha-demo",
        authMode: "jwt_bearer",
        realm: "partner",
        tenantId: "tenant-demo-001",
        partnerId: "partner-bank-demo-001",
        partnerProgramId: "program-airport-alpha",
        partnerEntrySlug: "bank-demo-alpha-airport",
        scopes: expect.arrayContaining([
          "partner:eligibility:read",
          "partner:eligibility:write",
        ]),
      },
    });
    const verifiedPayload = jwtAuthService.verify(response.data.accessToken);
    expect(verifiedPayload).toMatchObject({
      sub: "partner-key-alpha-demo",
      actorType: "partner_api_key",
      realm: "partner",
      tenantId: "tenant-demo-001",
      partnerId: "partner-bank-demo-001",
      partnerProgramId: "program-airport-alpha",
      partnerEntrySlug: "bank-demo-alpha-airport",
    });

    delete process.env.JWT_SECRET;
    delete process.env.JWT_ISSUER;
    delete process.env.JWT_AUDIENCE;
    delete process.env.PARTNER_INGRESS_KEY_BANK_DEMO_ALPHA_AIRPORT;
  });

  it("rejects partner bootstrap-session issuance for an invalid api key", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.PARTNER_INGRESS_KEY_BANK_DEMO_ALPHA_AIRPORT =
      "pk_demo_alpha_airport_20260428";

    const { controller } = createAuthFixture();

    await expectApiRequestError(() =>
      controller.issuePartnerBootstrapSession(
        {
          entrySlug: "bank-demo-alpha-airport",
          apiKey: "wrong-demo-key",
        },
        "req-partner-bootstrap-002",
      ),
    );

    delete process.env.JWT_SECRET;
    delete process.env.PARTNER_INGRESS_KEY_BANK_DEMO_ALPHA_AIRPORT;
  });

  it("rejects partner bootstrap-session issuance for inactive entries and records the audit reason", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.PARTNER_INGRESS_KEY_BANK_DEMO_ALPHA_AIRPORT =
      "pk_demo_alpha_airport_20260428";

    const { controller, tenantPartnerService, auditNotificationService } =
      createAuthFixture();
    await tenantPartnerService.updatePlatformPartnerEntry(
      "bank-demo-alpha-airport",
      {
        status: "inactive",
      },
      "req-partner-entry-inactive-001",
    );

    await expectApiRequestError(() =>
      controller.issuePartnerBootstrapSession(
        {
          entrySlug: "bank-demo-alpha-airport",
          apiKey: "pk_demo_alpha_airport_20260428",
        },
        "req-partner-bootstrap-003",
      ),
    );

    const auditRecord = auditNotificationService
      .listAuditLogs()
      .find((entry) => entry.actionName === "partner_ingress_rejected");
    expect(auditRecord).toMatchObject({
      resourceId: "bank-demo-alpha-airport",
      newValuesSummary: expect.objectContaining({
        reason: "entry_inactive",
        outcome: "rejected",
      }),
    });

    delete process.env.JWT_SECRET;
    delete process.env.PARTNER_INGRESS_KEY_BANK_DEMO_ALPHA_AIRPORT;
  });
});

describe("driver device-session auth controller", () => {
  it("registers a device and issues a driver-bound bearer session", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.JWT_ISSUER = "drts-tests";
    process.env.JWT_AUDIENCE = "drts-api";

    const { driverDeviceSessionService, controller, jwtAuthService } = createAuthFixture();

    const response = await controller.issueDriverDeviceSession(
      {
        activationToken: (await driverDeviceSessionService.issueRegistrationInvitation({ driverId: "drv-demo-001" })).activationToken,
        deviceId: "device-test-001",
        deviceLabel: "Pixel QA",
      },
      "req-driver-device-001",
    );

    expect(response.data).toMatchObject({
      tokenType: "Bearer",
      driverId: "drv-demo-001",
      deviceId: "device-test-001",
      identity: {
        actorType: "driver_user",
        authMode: "jwt_bearer",
        realm: "driver",
        scopes: expect.arrayContaining(["driver:read", "driver:write"]),
      },
    });
    const payload = jwtAuthService.verify(response.data.accessToken);
    expect(payload).toMatchObject({
      sub: "drv-demo-001",
      actorType: "driver_user",
      realm: "driver",
      driverBindingId: response.data.bindingId,
      driverDeviceId: "device-test-001",
    });

    delete process.env.JWT_SECRET;
    delete process.env.JWT_ISSUER;
    delete process.env.JWT_AUDIENCE;
  });

  it("rejects revoked driver device bearer sessions on protected driver routes", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.JWT_ISSUER = "drts-tests";
    process.env.JWT_AUDIENCE = "drts-api";

    const { controller, driverDeviceSessionService, jwtAuthService } =
      createAuthFixture();

    const firstSession = (
      await controller.issueDriverDeviceSession(
        {
          activationToken: (await driverDeviceSessionService.issueRegistrationInvitation({ driverId: "drv-demo-001" })).activationToken,
          deviceId: "device-test-002",
        },
        "req-driver-device-002",
      )
    ).data;

    const refreshedSession = (
      await controller.refreshDriverDeviceSession(
        {
          refreshToken: firstSession.refreshToken,
          deviceId: "device-test-002",
        },
        "req-driver-device-003",
      )
    ).data;

    expect(refreshedSession.refreshToken).not.toBe(firstSession.refreshToken);
    await controller.revokeDriverDeviceSession(
      {
        actorType: "driver_user",
        actorId: "drv-demo-001",
        authMode: "jwt_bearer",
        realm: "driver",
        tenantId: null,
        partnerId: null,
        partnerProgramId: null,
        partnerEntrySlug: null,
        roleFamilies: ["driver"],
        roles: ["driver_user"],
        scopes: ["driver:read", "driver:write"],
        requestId: null,
      },
      {
        bindingId: refreshedSession.bindingId,
        deviceId: "device-test-002",
      },
      "req-driver-device-004",
    );

    const guard = new BootstrapAuthGuard(
      new Reflector(),
      jwtAuthService,
      driverDeviceSessionService,
    );
    const request: AuthenticatedRequestLike = {
      headers: {
        authorization: `Bearer ${refreshedSession.accessToken}`,
      },
      method: "GET",
      originalUrl: "/api/driver/profile",
    };

    await expectApiRequestError(() =>
      guard.canActivate(createExecutionContext(request)),
    );

    delete process.env.JWT_SECRET;
    delete process.env.JWT_ISSUER;
    delete process.env.JWT_AUDIENCE;
  });

  it("allows platform admins to revoke a driver device binding for operational recovery", async () => {
    process.env.JWT_SECRET = "test-secret";

    const { driverDeviceSessionService, controller, driverProfileService } = createAuthFixture();

    const session = (
      await controller.issueDriverDeviceSession(
        {
          activationToken: (await driverDeviceSessionService.issueRegistrationInvitation({ driverId: "drv-demo-001" })).activationToken,
          deviceId: "device-test-admin-revoke-001",
          deviceLabel: "QA iPhone",
        },
        "req-driver-device-admin-001",
      )
    ).data;

    const response = await controller.revokeDriverDeviceSession(
      {
        actorType: "platform_admin",
        actorId: "platform-admin-001",
        authMode: "bootstrap_headers",
        realm: "platform",
        tenantId: null,
        partnerId: null,
        partnerProgramId: null,
        partnerEntrySlug: null,
        roleFamilies: ["platform"],
        roles: ["platform_admin"],
        scopes: ["foundation:write"],
        requestId: "req-driver-device-admin-002",
      },
      {
        bindingId: session.bindingId,
        deviceId: session.deviceId,
      },
      "req-driver-device-admin-002",
    );

    expect(response.data).toMatchObject({
      bindingId: session.bindingId,
      deviceId: session.deviceId,
      driverId: session.driverId,
    });

    expect(
      driverProfileService.getProfileForDriver(session.driverId),
    ).toMatchObject({
      deviceBindings: [
        expect.objectContaining({
          bindingId: session.bindingId,
          status: "revoked",
        }),
      ],
    });

    delete process.env.JWT_SECRET;
  });

  it("rejects unauthenticated driver device binding revoke attempts", async () => {
    process.env.JWT_SECRET = "test-secret";

    const { driverDeviceSessionService, controller } = createAuthFixture();

    const session = (
      await controller.issueDriverDeviceSession(
        {
          activationToken: (await driverDeviceSessionService.issueRegistrationInvitation({ driverId: "drv-demo-001" })).activationToken,
          deviceId: "device-test-anon-revoke-001",
        },
        "req-driver-device-anon-revoke-001",
      )
    ).data;

    await expectApiRequestError(
      () =>
        controller.revokeDriverDeviceSession(
          null,
          {
            bindingId: session.bindingId,
            deviceId: session.deviceId,
          },
          "req-driver-device-anon-revoke-002",
        ),
      (apiError) => {
        expect(apiError.getStatus()).toBe(403);
        expect(apiError.getResponse()).toMatchObject({
          error: {
            code: "DRIVER_DEVICE_BINDING_FORBIDDEN",
          },
        });
      },
    );

    delete process.env.JWT_SECRET;
  });

  it("rebinds a device by revoking the prior binding before issuing the replacement session", async () => {
    process.env.JWT_SECRET = "test-secret";

    const { driverDeviceSessionService, controller, driverProfileService, auditNotificationService } =
      createAuthFixture();

    const firstSession = (
      await controller.issueDriverDeviceSession(
        {
          activationToken: (await driverDeviceSessionService.issueRegistrationInvitation({ driverId: "drv-demo-001" })).activationToken,
          deviceId: "device-test-rebind-001",
          deviceLabel: "Shared Tablet",
        },
        "req-driver-device-rebind-001",
      )
    ).data;

    const secondSession = (
      await controller.issueDriverDeviceSession(
        {
          activationToken: (await driverDeviceSessionService.issueRegistrationInvitation({ driverId: "drv-demo-002" })).activationToken,
          deviceId: "device-test-rebind-001",
          deviceLabel: "Shared Tablet",
        },
        "req-driver-device-rebind-002",
      )
    ).data;

    expect(secondSession.bindingId).not.toBe(firstSession.bindingId);

    expect(
      driverProfileService.getProfileForDriver("drv-demo-001").deviceBindings,
    ).toEqual([
      expect.objectContaining({
        bindingId: firstSession.bindingId,
        status: "revoked",
      }),
    ]);
    expect(
      driverProfileService.getProfileForDriver("drv-demo-002").deviceBindings,
    ).toEqual([
      expect.objectContaining({
        bindingId: secondSession.bindingId,
        deviceId: "device-test-rebind-001",
        status: "active",
      }),
    ]);

    expect(
      auditNotificationService
        .listAuditLogs()
        .filter((entry) => entry.actionName === "revoke_driver_device_binding")
        .some((entry) => entry.resourceId === firstSession.bindingId),
    ).toBe(true);

    delete process.env.JWT_SECRET;
  });

  it("rejects device registration when the driver certifications are invalid", async () => {
    process.env.JWT_SECRET = "test-secret";

    const { driverDeviceSessionService, controller } = createAuthFixture();

    await expectApiRequestError(
      async () =>
        controller.issueDriverDeviceSession(
          {
            activationToken: (await driverDeviceSessionService.issueRegistrationInvitation({ driverId: "drv-demo-003" })).activationToken,
            deviceId: "device-test-invalid-cert-001",
          },
          "req-driver-device-005",
        ),
      (apiError) => {
        expect(apiError.getStatus()).toBe(403);
        expect(apiError.getResponse()).toMatchObject({
          error: {
            code: "DRIVER_CERT_INVALID",
          },
        });
      },
    );

    delete process.env.JWT_SECRET;
  });

  it("rejects driver bearer access after the driver is suspended", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.JWT_ISSUER = "drts-tests";
    process.env.JWT_AUDIENCE = "drts-api";

    const {
      controller,
      driverDeviceSessionService,
      jwtAuthService,
      regulatoryRegistryService,
    } = createAuthFixture();

    const session = (
      await controller.issueDriverDeviceSession(
        {
          activationToken: (await driverDeviceSessionService.issueRegistrationInvitation({ driverId: "drv-demo-001" })).activationToken,
          deviceId: "device-test-003",
        },
        "req-driver-device-006",
      )
    ).data;
    await regulatoryRegistryService.updateDriverLifecycle("drv-demo-001", {
      lifecycleStatus: "suspended",
      reason: "manual compliance hold",
    });

    const guard = new BootstrapAuthGuard(
      new Reflector(),
      jwtAuthService,
      driverDeviceSessionService,
    );
    const request: AuthenticatedRequestLike = {
      headers: {
        authorization: `Bearer ${session.accessToken}`,
      },
      method: "GET",
      originalUrl: "/api/driver/profile",
    };

    await expectApiRequestError(
      () => guard.canActivate(createExecutionContext(request)),
      (apiError) => {
        expect(apiError.getStatus()).toBe(401);
        expect(apiError.getResponse()).toMatchObject({
          error: {
            code: "JWT_INVALID",
          },
        });
      },
    );

    delete process.env.JWT_SECRET;
    delete process.env.JWT_ISSUER;
    delete process.env.JWT_AUDIENCE;
  });

  it("rejects refresh immediately after the driver is suspended", async () => {
    process.env.JWT_SECRET = "test-secret";

    const { driverDeviceSessionService, controller, regulatoryRegistryService } = createAuthFixture();

    const session = (
      await controller.issueDriverDeviceSession(
        {
          activationToken: (await driverDeviceSessionService.issueRegistrationInvitation({ driverId: "drv-demo-001" })).activationToken,
          deviceId: "device-test-suspended-refresh-001",
        },
        "req-driver-device-suspended-refresh-001",
      )
    ).data;

    await regulatoryRegistryService.updateDriverLifecycle("drv-demo-001", {
      lifecycleStatus: "suspended",
      reason: "manual compliance hold",
    });

    await expectApiRequestError(
      () =>
        controller.refreshDriverDeviceSession(
          {
            refreshToken: session.refreshToken,
            deviceId: session.deviceId,
          },
          "req-driver-device-suspended-refresh-002",
        ),
      (apiError) => {
        expect(apiError.getStatus()).toBe(403);
        expect(apiError.getResponse()).toMatchObject({
          error: {
            code: "DRIVER_AUTH_SUSPENDED",
          },
        });
      },
    );

    delete process.env.JWT_SECRET;
  });
});

describe("auth plane-separation matrix", () => {
  it("keeps control-plane realms on inner or service bearer paths only", () => {
    const realmMap = new Map(
      AUTH_REALM_PATH_MATRIX.map((record) => [record.realm, record]),
    );

    expect(realmMap.get("system")).toMatchObject({
      plane: "control_plane",
      primaryPath: "service_bearer",
      defaultIapProtected: true,
      bearerHeader: "authorization",
    });
    expect(realmMap.get("platform")).toMatchObject({
      plane: "control_plane",
      primaryPath: "control_plane_inner_bearer",
      defaultIapProtected: true,
      bearerHeader: "x-drts-authorization",
    });
    expect(realmMap.get("ops")).toMatchObject({
      plane: "control_plane",
      primaryPath: "control_plane_inner_bearer",
      defaultIapProtected: true,
      bearerHeader: "x-drts-authorization",
    });
  });

  it("keeps tenant, partner, and driver realms off the default IAP path", () => {
    const businessRealms = AUTH_REALM_PATH_MATRIX.filter(
      (record) =>
        record.realm === "tenant" ||
        record.realm === "partner" ||
        record.realm === "driver",
    );

    expect(businessRealms).toHaveLength(3);
    expect(businessRealms).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          realm: "tenant",
          plane: "business_plane",
          primaryPath: "tenant_bootstrap_bearer",
          tokenIssuancePath: "/api/auth/tenant/bootstrap-session",
          defaultIapProtected: false,
        }),
        expect.objectContaining({
          realm: "partner",
          plane: "business_plane",
          primaryPath: "partner_bootstrap_bearer",
          tokenIssuancePath: "/api/auth/partner/bootstrap-session",
          defaultIapProtected: false,
        }),
        expect.objectContaining({
          realm: "driver",
          plane: "business_plane",
          primaryPath: "driver_device_bearer",
          tokenIssuancePath: "/api/auth/driver/device/register",
          refreshPath: "/api/auth/driver/device/refresh",
          defaultIapProtected: false,
        }),
      ]),
    );
  });
});
