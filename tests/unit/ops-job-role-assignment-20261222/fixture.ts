import { createRequire } from "node:module";
import { vi } from "vitest";
import {
  CONTROL_PLANE_IAP_JWT_HEADER,
  DEFAULT_CONTROL_PLANE_JWT_AUDIENCE,
  DEFAULT_CONTROL_PLANE_JWT_ISSUER,
  issueControlPlaneRequestAuth,
  signTestIapJwtAssertion,
} from "@drts/control-plane-auth";
import type { UpdatePlatformAdminUserRoleCommand } from "@drts/contracts";
import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth";
import { BootstrapAuthGuard } from "../../../apps/api/src/common/auth/bootstrap-auth.guard";
import { JwtAuthService } from "../../../apps/api/src/common/auth/jwt-auth.service";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { AuthController } from "../../../apps/api/src/modules/auth/auth.controller";
import { IAPSubjectAdapter } from "../../../apps/api/src/modules/auth/iap-subject.adapter";
import { IdentityRepository } from "../../../apps/api/src/modules/identity/identity.repository";
import { PlatformAdminController } from "../../../apps/api/src/modules/platform-admin/platform-admin.controller";
import { PlatformAdminService } from "../../../apps/api/src/modules/platform-admin/platform-admin.service";

const { Reflector } = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
)("@nestjs/core") as {
  Reflector: new () => ConstructorParameters<typeof BootstrapAuthGuard>[0];
};

const JWT_SECRET = "ops-job-role-unit-only-signing-key-000001";
const IAP_SECRET = "ops-job-role-unit-only-iap-secret-000001";
const IAP_AUDIENCE = "/projects/100200300/apps/ops-job-role-unit";
export const OPS_EMAIL = "ops@platform.drts";

export function stubAuthEnvironment() {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("DRTS_ENV", "development");
  vi.stubEnv("DRTS_DEV_MFA_WAIVED", "true");
  vi.stubEnv("STRICT_IAP_MODE", "false");
  vi.stubEnv("CONTROL_PLANE_IAP_ENABLED", "false");
  vi.stubEnv("DRTS_INTERNAL_KEY", "");
  vi.stubEnv("JWT_SECRET", JWT_SECRET);
  vi.stubEnv("JWT_ISSUER", DEFAULT_CONTROL_PLANE_JWT_ISSUER);
  vi.stubEnv("JWT_AUDIENCE", DEFAULT_CONTROL_PLANE_JWT_AUDIENCE);
  vi.stubEnv("IAP_JWT_SECRET_OR_PUBLIC_KEY", IAP_SECRET);
  vi.stubEnv("IAP_EXPECTED_AUDIENCE", IAP_AUDIENCE);
}

export function platformActor(
  roles: string[],
  overrides: Partial<BootstrapRequestIdentity> = {},
): BootstrapRequestIdentity {
  return {
    authMode: "jwt_bearer",
    actorType: "platform_admin",
    actorId: "principal_platform_admin_default",
    realm: "platform",
    tenantId: null,
    roleFamilies: ["platform"],
    roles,
    scopes: [],
    requestId: null,
    ...overrides,
  };
}

/**
 * Real repository (in-memory storage), personnel service/controller, IAP
 * adapter, session issuer and guard. Only `isEnabled` is reported true to the
 * auth layer, because the proxy exchange refuses to run without a store.
 */
export async function createFixture() {
  const repository = new IdentityRepository();
  await repository.onModuleInit();
  const audit = new AuditNotificationService();
  const service = new PlatformAdminService(audit, undefined, repository);
  await service.onModuleInit();
  const users = new PlatformAdminController(service);
  const store = new Proxy(repository, {
    get(target, key) {
      if (key === "isEnabled") return () => true;
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const jwt = new JwtAuthService(store);
  const adapter = new IAPSubjectAdapter(repository);
  const auth = new AuthController(
    jwt,
    {} as never,
    {} as never,
    undefined,
    adapter,
    undefined,
    store,
  );
  const guard = new BootstrapAuthGuard(
    new Reflector(),
    jwt,
    undefined,
    undefined,
    adapter,
  );

  const findUser = async () =>
    (await service.listPlatformAdminUsers()).find(
      (candidate) => candidate.email === OPS_EMAIL,
    )!;
  const { userId } = await findUser();
  const update = async (
    command: Partial<UpdatePlatformAdminUserRoleCommand>,
    actor: BootstrapRequestIdentity | null = platformActor(["superadmin"]),
  ) =>
    (
      await users.updatePlatformAdminUserRole(
        userId,
        {
          roleCode: "operator",
          status: "active",
          reason: "unit change",
          ...command,
        },
        actor,
      )
    ).data;
  await update({ reason: "activate the seeded Ops account" });
  const user = await findUser();
  const principalId = user.canonicalPrincipalId!;

  const iapHeaders = () => ({
    [CONTROL_PLANE_IAP_JWT_HEADER]: signTestIapJwtAssertion(
      {
        iss: "https://cloud.google.com/iap",
        aud: IAP_AUDIENCE,
        exp: Math.floor(Date.now() / 1000) + 3600,
        sub: "accounts.google.com:ops-job-role-unit",
        email: OPS_EMAIL,
      },
      IAP_SECRET,
    ),
  });
  const authorize = async (headers: Record<string, string>) => {
    const request = {
      headers,
      method: "GET",
      originalUrl: "/api/identity/context",
      identity: undefined as BootstrapRequestIdentity | undefined,
    };
    await guard.canActivate({
      getHandler: () => () => undefined,
      getClass: () => class {},
      switchToHttp: () => ({ getRequest: () => request }),
    } as never);
    return request.identity!;
  };
  const bearer = (token: string) => ({
    "x-drts-authorization": `Bearer ${token}`,
  });
  const exchange = async (headers: Record<string, string>) =>
    auth.issueToken({
      headers,
      method: "POST",
      originalUrl: "/api/auth/token",
    });

  // The first IAP login binds the account to its Google subject, which moves
  // the principal's version once; settle that before issuing sessions.
  await authorize(iapHeaders());

  return {
    repository,
    audit,
    service,
    jwt,
    user,
    principalId,
    findUser,
    update,
    /** The assertion presented on an ordinary API request. */
    iapRequest: () => authorize(iapHeaders()),
    /** The assertion exchanged for a durable session. */
    iapSession: () => exchange(iapHeaders()),
    /** The signed control-plane proxy proof exchanged for a session. */
    proxySession: async () =>
      exchange(
        (
          await issueControlPlaneRequestAuth({
            actorType: "ops_user",
            jwtSecret: JWT_SECRET,
            devCanonicalPrincipalId: principalId,
            strictIapMode: false,
            iapEnabled: false,
          })
        ).headers,
      ),
    sessionIdentity: (token: string) => authorize(bearer(token)),
    addBinding: async (roleCode: string) => {
      const now = new Date().toISOString();
      await repository.ensureRoleBindingRecord({
        roleBindingId: `unit_${roleCode}`,
        sourceRef: `unit:${roleCode}`,
        membershipId: user.userId,
        roleCode,
        grantedByPrincipalId: null,
        approvalId: null,
        validFrom: now,
        validTo: null,
        createdAt: now,
        updatedAt: now,
      });
    },
  };
}
