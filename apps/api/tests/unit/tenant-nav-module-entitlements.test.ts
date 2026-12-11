import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Reflector } from "@nestjs/core";
import type { ExecutionContext } from "@nestjs/common";

import type { IdentityContext } from "@drts/contracts";
import { ApiRequestError } from "../../src/common/api-envelope";
import {
  AUTH_ALLOWED_REALMS_KEY,
  AUTH_OPEN_ROUTE_KEY,
} from "../../src/common/auth/auth.constants";
import { resolveRouteAuthPolicy } from "../../src/common/auth/auth.policy";
import { BootstrapAuthGuard } from "../../src/common/auth/bootstrap-auth.guard";
import { JwtAuthService } from "../../src/common/auth/jwt-auth.service";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import type { BillingSettlementService } from "../../src/modules/billing-settlement/billing-settlement.service";
import type { OwnedMobilityService } from "../../src/modules/owned-mobility/owned-mobility.service";
import { TenantsService } from "../../src/modules/platform-admin/tenants.service";
import { TenantPartnerController } from "../../src/modules/tenant-partner/tenant-partner.controller";
import { TenantPartnerService } from "../../src/modules/tenant-partner/tenant-partner.service";

function createWiredFixture() {
  const auditService = new AuditNotificationService();
  const tenantPartnerService = new TenantPartnerService(auditService);
  const tenantsService = new TenantsService(auditService);

  // Mirrors PlatformAdminModule.onModuleInit verbatim without importing the
  // full Nest module graph (which pulls in optional nodemailer).
  tenantPartnerService.registerTenantModulesProvider(
    (tenantId) =>
      tenantsService.list().find((tenant) => tenant.id === tenantId)
        ?.enabledModules ?? [],
  );

  const jwtAuthService = new JwtAuthService();
  const controller = new TenantPartnerController(
    tenantPartnerService,
    {} as BillingSettlementService,
    {} as OwnedMobilityService,
    jwtAuthService,
    {} as never,
  );

  return {
    controller,
    tenantPartnerService,
    tenantsService,
    jwtAuthService,
  };
}

function makeTenantIdentity(
  tenantId: string,
  overrides: Partial<IdentityContext> = {},
): IdentityContext {
  return {
    actorType: "tenant_admin",
    actorId: `user-${tenantId}`,
    realm: "tenant",
    authMode: "jwt_bearer",
    roleFamilies: ["tenant"],
    roles: ["tc_admin"],
    scopes: ["tenant:read"],
    tenantId,
    ...overrides,
  };
}

function createGuardExecutionContext(
  handler: (...args: any[]) => unknown,
  request: {
    method: string;
    url: string;
    headers: Record<string, string | undefined>;
    query?: Record<string, string | undefined>;
    identity?: unknown;
  },
): ExecutionContext {
  return {
    getHandler: () => handler,
    getClass: () => TenantPartnerController,
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => ({}),
      getNext: () => undefined,
    }),
  } as unknown as ExecutionContext;
}

async function expectApiError(
  action: Promise<unknown>,
  expectedStatus: number,
  expectedCode: string,
) {
  try {
    await action;
    throw new Error(
      `Expected ApiRequestError(${expectedStatus}, ${expectedCode}) to be thrown`,
    );
  } catch (error) {
    expect(error).toBeInstanceOf(ApiRequestError);
    const apiError = error as ApiRequestError;
    expect(apiError.getStatus()).toBe(expectedStatus);
    expect(apiError.code).toBe(expectedCode);
  }
}

describe("GET /api/tenant/modules (signed-in tenant-scoped module entitlements)", () => {
  const savedEnv = {
    JWT_SECRET: process.env.JWT_SECRET,
    JWT_ISSUER: process.env.JWT_ISSUER,
    JWT_AUDIENCE: process.env.JWT_AUDIENCE,
  };

  beforeEach(() => {
    process.env.JWT_SECRET = "tenant-nav-module-entitlements-test-secret";
    process.env.JWT_ISSUER = "drts-tests";
    process.env.JWT_AUDIENCE = "drts-api";
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it("rejects a missing session with 401 AUTHENTICATION_REQUIRED", async () => {
    const { controller } = createWiredFixture();

    await expectApiError(
      controller.getTenantModules(null, "tenant-a", undefined, "req-missing"),
      401,
      "AUTHENTICATION_REQUIRED",
    );

    const blankActorIdentity = makeTenantIdentity("tenant-a", {
      actorId: "   ",
    });
    await expectApiError(
      controller.getTenantModules(
        blankActorIdentity,
        "tenant-a",
        undefined,
        "req-blank-actor",
      ),
      401,
      "AUTHENTICATION_REQUIRED",
    );
  });

  it("denies cross-tenant header, cross-tenant query, non-tenant realm, and missing tenantId with 403 TENANT_SCOPE_MISMATCH", async () => {
    const { controller, tenantsService } = createWiredFixture();
    const tenantA = await tenantsService.create({
      name: "Tenant Alpha",
      code: "nav-alpha",
      enabledModules: ["enterprise_dispatch", "billing"],
    });
    const tenantB = await tenantsService.create({
      name: "Tenant Beta",
      code: "nav-beta",
      enabledModules: ["webhooks", "reporting"],
    });

    const identityA = makeTenantIdentity(tenantA.id);

    await expectApiError(
      controller.getTenantModules(
        identityA,
        tenantB.id,
        undefined,
        "req-cross-header",
      ),
      403,
      "TENANT_SCOPE_MISMATCH",
    );

    await expectApiError(
      controller.getTenantModules(
        identityA,
        tenantA.id,
        tenantB.id,
        "req-cross-query",
      ),
      403,
      "TENANT_SCOPE_MISMATCH",
    );

    const platformIdentity: IdentityContext = {
      actorType: "platform_admin",
      actorId: "platform-admin-1",
      realm: "platform",
      authMode: "jwt_bearer",
      roleFamilies: ["platform"],
      roles: ["platform_admin"],
      scopes: ["tenant:read"],
      tenantId: null,
    };
    await expectApiError(
      controller.getTenantModules(
        platformIdentity,
        tenantA.id,
        undefined,
        "req-platform-denied",
      ),
      403,
      "TENANT_SCOPE_MISMATCH",
    );

    const partnerIdentity: IdentityContext = {
      actorType: "partner_user",
      actorId: "partner-1",
      realm: "partner",
      authMode: "jwt_bearer",
      roleFamilies: ["partner"],
      roles: ["partner_operator"],
      scopes: ["partner:read"],
      tenantId: tenantA.id,
    };
    await expectApiError(
      controller.getTenantModules(
        partnerIdentity,
        tenantA.id,
        undefined,
        "req-partner-denied",
      ),
      403,
      "TENANT_SCOPE_MISMATCH",
    );

    const missingTenantIdentity = makeTenantIdentity(tenantA.id, {
      tenantId: null,
    });
    await expectApiError(
      controller.getTenantModules(
        missingTenantIdentity,
        tenantA.id,
        undefined,
        "req-missing-tenant-id",
      ),
      403,
      "TENANT_SCOPE_MISMATCH",
    );
  });

  it("returns only the signed-in tenant's authoritative enabledModules from the registered provider and omits disabled modules", async () => {
    const { controller, tenantsService } = createWiredFixture();
    const tenantA = await tenantsService.create({
      name: "Tenant Alpha",
      code: "ent-alpha",
      enabledModules: ["enterprise_dispatch", "billing"],
    });
    const tenantB = await tenantsService.create({
      name: "Tenant Beta",
      code: "ent-beta",
      enabledModules: ["webhooks"],
    });

    const identityA = makeTenantIdentity(tenantA.id);
    const responseA = await controller.getTenantModules(
      identityA,
      tenantA.id,
      undefined,
      "req-valid-a",
    );

    expect(responseA.data).toEqual({
      tenantId: tenantA.id,
      enabledModules: ["enterprise_dispatch", "billing"],
    });
    expect(responseA.data.enabledModules).not.toContain("reporting");
    expect(responseA.data.enabledModules).not.toContain("webhooks");

    // Works when x-tenant-id header is omitted because tenant scope is enforced
    // from the signed session identity.
    const responseImplicit = await controller.getTenantModules(
      identityA,
      undefined,
      undefined,
      "req-valid-a-implicit",
    );
    expect(responseImplicit.data).toEqual({
      tenantId: tenantA.id,
      enabledModules: ["enterprise_dispatch", "billing"],
    });

    // Live updates in TenantsService immediately reflect on subsequent reads.
    await tenantsService.updateSettings(tenantA.id, {
      enabledModules: ["reporting"],
    });
    const responseAfterUpdate = await controller.getTenantModules(
      identityA,
      tenantA.id,
      undefined,
      "req-valid-a-updated",
    );
    expect(responseAfterUpdate.data).toEqual({
      tenantId: tenantA.id,
      enabledModules: ["reporting"],
    });

    // Tenant B receives only Tenant B's own modules, never Tenant A's.
    const responseB = await controller.getTenantModules(
      makeTenantIdentity(tenantB.id),
      tenantB.id,
      undefined,
      "req-valid-b",
    );
    expect(responseB.data).toEqual({
      tenantId: tenantB.id,
      enabledModules: ["webhooks"],
    });

    // An unregistered tenant returns an empty list rather than leaking other
    // tenants or throwing.
    const unknownTenantId = "tenant-unregistered-999";
    const responseUnknown = await controller.getTenantModules(
      makeTenantIdentity(unknownTenantId),
      unknownTenantId,
      undefined,
      "req-unknown",
    );
    expect(responseUnknown.data).toEqual({
      tenantId: unknownTenantId,
      enabledModules: [],
    });
  });

  it("keeps server authorization intact via route policy, route metadata, and BootstrapAuthGuard", async () => {
    const { jwtAuthService } = createWiredFixture();
    const handler = TenantPartnerController.prototype.getTenantModules;

    expect(Reflect.getMetadata("path", handler)).toBe("tenant/modules");
    expect(Reflect.getMetadata(AUTH_OPEN_ROUTE_KEY, handler)).toBeUndefined();
    expect(Reflect.getMetadata(AUTH_ALLOWED_REALMS_KEY, handler)).toEqual([
      "tenant",
    ]);

    const policy = resolveRouteAuthPolicy("GET", "/api/tenant/modules");
    expect(policy).not.toBeNull();
    expect(policy?.requiredScopes).toContain("tenant:read");
    expect(policy?.allowedRealms).toContain("tenant");
    expect(policy?.allowedRealms).not.toContain("partner");
    expect(policy?.allowedRealms).not.toContain("driver");
    expect(policy?.allowedRealms).not.toContain("passenger");
    expect(policy?.allowedRealms).not.toContain("agency");

    const guard = new BootstrapAuthGuard(new Reflector(), jwtAuthService);

    // Unauthenticated request (missing session) is blocked by the guard.
    const unauthContext = createGuardExecutionContext(handler, {
      method: "GET",
      url: "/api/tenant/modules",
      headers: { "x-tenant-id": "tenant-guard-001" },
    });
    expect(() => guard.canActivate(unauthContext)).toThrow(ApiRequestError);

    // Valid signed tenant JWT passes the guard and populates request.identity.
    const issued = await jwtAuthService.issueSessionToken({
      actorId: "user-guard-001",
      actorType: "tenant_admin",
      realm: "tenant",
      tenantId: "tenant-guard-001",
      roleFamilies: ["tenant"],
      roles: ["tc_admin"],
      scopes: ["tenant:read"],
    });
    const authRequest: {
      method: string;
      url: string;
      headers: Record<string, string | undefined>;
      identity?: IdentityContext;
    } = {
      method: "GET",
      url: "/api/tenant/modules",
      headers: {
        authorization: `Bearer ${issued.token}`,
        "x-tenant-id": "tenant-guard-001",
      },
    };
    const authContext = createGuardExecutionContext(handler, authRequest);
    const allowed = await Promise.resolve(guard.canActivate(authContext));
    expect(allowed).toBe(true);
    expect(authRequest.identity?.tenantId).toBe("tenant-guard-001");
    expect(authRequest.identity?.realm).toBe("tenant");
  });
});
