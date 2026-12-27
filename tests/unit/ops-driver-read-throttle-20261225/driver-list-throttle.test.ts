import { createRequire } from "node:module";
import type { ExecutionContext } from "../../../apps/api/node_modules/@nestjs/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth/auth.types";
import type { KeyScopedThrottlerStorage as KeyScopedThrottlerStorageType } from "../../../apps/api/src/common/throttling/key-scoped-throttler.storage";

const apiRequire = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
);
apiRequire("reflect-metadata");

const { Reflector } = apiRequire(
  "@nestjs/core",
) as typeof import("../../../apps/api/node_modules/@nestjs/core");
const {
  THROTTLER_BLOCK_DURATION,
  THROTTLER_LIMIT,
  THROTTLER_SKIP,
  THROTTLER_TTL,
} = apiRequire(
  "@nestjs/throttler/dist/throttler.constants",
) as typeof import("../../../apps/api/node_modules/@nestjs/throttler/dist/throttler.constants");

const { BootstrapAuthGuard } =
  await import("../../../apps/api/src/common/auth/bootstrap-auth.guard");
const { JwtAuthService } =
  await import("../../../apps/api/src/common/auth/jwt-auth.service");
const { BootstrapThrottlerGuard } =
  await import("../../../apps/api/src/common/throttling/bootstrap-throttler.guard");
const { KeyScopedThrottlerStorage } =
  await import("../../../apps/api/src/common/throttling/key-scoped-throttler.storage");
const { GLOBAL_RATE_LIMIT, READ_HEAVY_RATE_LIMIT } =
  await import("../../../apps/api/src/common/throttling/rate-limit.constants");
const { IdentityRepository } =
  await import("../../../apps/api/src/modules/identity/identity.repository");
const { RegulatoryRegistryController } =
  await import("../../../apps/api/src/modules/regulatory-registry/regulatory-registry.controller");

const DRIVER_LIST_PATH =
  "/api/regulatory-registry/drivers?driverIds=driver-001";
const VEHICLE_LIST_PATH = "/api/regulatory-registry/vehicles";

const stubDrivers = [
  {
    driverId: "driver-001",
    name: "Unit Test Driver",
  },
];

describe("GET regulatory-registry/drivers throttle policy", () => {
  it("applies READ_HEAVY_RATE_LIMIT only to listDrivers without changing global or sibling metadata", () => {
    expect(GLOBAL_RATE_LIMIT).toEqual([
      {
        ttl: 60_000,
        limit: 60,
        blockDuration: 300_000,
      },
    ]);

    expect(
      Reflect.getMetadata(
        THROTTLER_LIMIT + "default",
        RegulatoryRegistryController.prototype.listDrivers,
      ),
    ).toBe(READ_HEAVY_RATE_LIMIT.default.limit);
    expect(
      Reflect.getMetadata(
        THROTTLER_TTL + "default",
        RegulatoryRegistryController.prototype.listDrivers,
      ),
    ).toBe(READ_HEAVY_RATE_LIMIT.default.ttl);
    expect(
      Reflect.getMetadata(
        THROTTLER_BLOCK_DURATION + "default",
        RegulatoryRegistryController.prototype.listDrivers,
      ),
    ).toBeUndefined();

    expect(
      Reflect.getMetadata(
        THROTTLER_LIMIT + "default",
        RegulatoryRegistryController,
      ),
    ).toBeUndefined();
    expect(
      Reflect.getMetadata(
        THROTTLER_SKIP + "default",
        RegulatoryRegistryController,
      ),
    ).toBeUndefined();

    for (const handler of [
      RegulatoryRegistryController.prototype.listVehicles,
      RegulatoryRegistryController.prototype.listDriverLocations,
      RegulatoryRegistryController.prototype.createDriver,
      RegulatoryRegistryController.prototype.listContracts,
      RegulatoryRegistryController.prototype.listPolicies,
    ]) {
      expect(
        Reflect.getMetadata(THROTTLER_LIMIT + "default", handler),
      ).toBeUndefined();
      expect(
        Reflect.getMetadata(THROTTLER_TTL + "default", handler),
      ).toBeUndefined();
      expect(
        Reflect.getMetadata(THROTTLER_BLOCK_DURATION + "default", handler),
      ).toBeUndefined();
    }
  });
});

describe("GET regulatory-registry/drivers through the real guards and storage", () => {
  const stores = new Set<KeyScopedThrottlerStorageType>();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T19:00:00.000Z"));
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("DRTS_ENV", "development");
    vi.stubEnv("STRICT_IAP_MODE", "false");
    vi.stubEnv("CONTROL_PLANE_IAP_ENABLED", "false");
    vi.stubEnv("JWT_KEY_RING_JSON", "");
    vi.stubEnv("JWT_SECRET", "ops-driver-read-throttle-unit-only-key");
    vi.stubEnv("JWT_ISSUER", "ops-driver-read-unit-issuer");
    vi.stubEnv("JWT_AUDIENCE", "ops-driver-read-unit-audience");
  });

  afterEach(() => {
    stores.forEach((store) => store.onApplicationShutdown());
    stores.clear();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function createFixture(
    options: {
      suffix?: string;
      storage?: KeyScopedThrottlerStorageType;
      realm?: "ops" | "tenant";
      actorType?: "ops_user" | "tenant_admin";
      roleCode?: "ops_user" | "tenant_admin";
      roleFamilies?: ("ops" | "tenant")[];
      scopes?: string[];
      tenantId?: string | null;
    } = {},
  ) {
    // Only the clock, HTTP context, and backing registry service reads are
    // synthetic; auth verification, authorization policy, tracker derivation,
    // throttle metadata resolution, and counter/block storage are all real.
    const suffix = options.suffix ?? "ops-a";
    const realm = options.realm ?? "ops";
    const actorType = options.actorType ?? "ops_user";
    const roleCode = options.roleCode ?? "ops_user";
    const roleFamilies = options.roleFamilies ?? ["ops"];
    const scopes = options.scopes ?? ["regulatory:read"];
    const tenantId = options.tenantId ?? null;
    const storage = options.storage ?? new KeyScopedThrottlerStorage();
    stores.add(storage);

    const repository = new IdentityRepository();
    await repository.onModuleInit();
    const base = await repository.ensureDefaultPlatformAccount();
    const [baseBinding] = await repository.findRoleBindingsByMembershipId(
      base.membership.membershipId,
    );
    if (!baseBinding) {
      throw new Error("Canonical base role binding is missing");
    }

    const principal = await repository.ensurePrincipalRecord({
      ...base.principal,
      principalId: `principal_${suffix}`,
      sourceRef: `ops_driver_throttle:${suffix}:principal`,
      subject: `ops-driver-throttle-${suffix}@platform.drts`,
      email: `${suffix}@ops-driver-throttle.example`,
      displayName: `Ops Driver Throttle ${suffix}`,
      status: "active",
    });
    const membership = await repository.ensureMembershipRecord({
      ...base.membership,
      membershipId: `membership_${suffix}`,
      sourceRef: `ops_driver_throttle:${suffix}:membership`,
      principalId: principal.principalId,
      realm,
      scopeRef: tenantId ? `tenant:${tenantId}` : `${realm}:root`,
      tenantId,
      status: "active",
    });
    const binding = await repository.ensureRoleBindingRecord({
      ...baseBinding,
      roleBindingId: `role_binding_${suffix}`,
      sourceRef: `ops_driver_throttle:${suffix}:role_binding`,
      membershipId: membership.membershipId,
      roleCode,
    });

    const jwt = new JwtAuthService(repository);
    const issued = await jwt.issueSessionToken(
      {
        authMode: "jwt_bearer",
        actorType,
        actorId: principal.principalId,
        principalId: principal.principalId,
        membershipId: membership.membershipId,
        realm,
        tenantId,
        roles: [binding.roleCode],
        roleFamilies,
        scopes,
      },
      {
        ensurePrincipal: false,
        tokenVersion: Math.max(
          ...[principal, membership, binding].map((row) =>
            Date.parse(row.updatedAt),
          ),
        ),
        expiresIn: "8h",
        amr: [],
        acr: "aal1",
      },
    );

    const registryService = {
      listDriversByIdsForRead: vi.fn(async (ids: string[]) =>
        stubDrivers.filter((driver) => ids.includes(driver.driverId)),
      ),
      listDrivers: vi.fn(() => stubDrivers),
      prepareMatchingSuppressions: vi.fn(() => undefined),
      listVehicles: vi.fn(() => []),
    };
    const controller = new RegulatoryRegistryController(
      registryService as never,
    );
    const auth = new BootstrapAuthGuard(new Reflector(), jwt);
    const throttle = new BootstrapThrottlerGuard(
      [...GLOBAL_RATE_LIMIT],
      storage,
      new Reflector(),
    );
    await throttle.onModuleInit();

    const listDriversSpy = vi.spyOn(controller, "listDrivers");
    const listVehiclesSpy = vi.spyOn(controller, "listVehicles");

    const call = async (
      reqOptions: {
        token?: string | null;
        path?: string;
        headers?: Record<string, string>;
        ip?: string;
      } = {},
    ) => {
      const token =
        reqOptions.token === undefined ? issued.token : reqOptions.token;
      const originalUrl = reqOptions.path ?? DRIVER_LIST_PATH;
      const isVehicles = originalUrl.startsWith(VEHICLE_LIST_PATH);
      const request: {
        method: string;
        originalUrl: string;
        ip: string;
        headers: Record<string, string>;
        identity?: BootstrapRequestIdentity;
      } = {
        method: "GET",
        originalUrl,
        ip: reqOptions.ip ?? "192.0.2.10",
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...reqOptions.headers,
        },
      };
      const responseHeaders: Record<string, number> = {};
      const context = {
        getClass: () => RegulatoryRegistryController,
        getHandler: () =>
          isVehicles
            ? RegulatoryRegistryController.prototype.listVehicles
            : RegulatoryRegistryController.prototype.listDrivers,
        switchToHttp: () => ({
          getRequest: () => request,
          getResponse: () => ({
            header: (name: string, value: number) => {
              responseHeaders[name] = value;
            },
          }),
        }),
      } as unknown as ExecutionContext;

      try {
        // Match AppModule's guard order; never prefill request.identity.
        await auth.canActivate(context);
        await throttle.canActivate(context);
        if (isVehicles) {
          const res = controller.listVehicles(request.headers["x-request-id"]);
          return { status: 200, headers: responseHeaders, data: res.data };
        }
        const query = new URL(originalUrl, "http://ops.local").searchParams;
        const res = await controller.listDrivers(
          request.headers["x-request-id"],
          query.get("driverIds") ?? undefined,
        );
        return { status: 200, headers: responseHeaders, data: res.data };
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !("getStatus" in error) ||
          typeof error.getStatus !== "function"
        ) {
          throw error;
        }
        return {
          status: error.getStatus() as number,
          headers: responseHeaders,
          data: null,
        };
      }
    };

    return {
      principal,
      issued,
      storage,
      controller,
      registryService,
      listDriversSpy,
      listVehiclesSpy,
      call,
    };
  }

  it("allows 180 same-Ops driver list reads per minute, then enforces a 5-minute 429 block", async () => {
    const f = await createFixture();
    for (let n = 1; n <= READ_HEAVY_RATE_LIMIT.default.limit; n++) {
      const response = await f.call();
      expect(
        {
          status: response.status,
          retryAfter: response.headers["Retry-After"],
        },
        `ops driver list read #${n}`,
      ).toEqual({
        status: 200,
        retryAfter: undefined,
      });
    }
    expect(f.listDriversSpy).toHaveBeenCalledTimes(180);

    expect(await f.call()).toMatchObject({
      status: 429,
      headers: { "Retry-After": 300 },
    });
    expect(f.listDriversSpy).toHaveBeenCalledTimes(180);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(await f.call()).toMatchObject({ status: 429 });
    await vi.advanceTimersByTimeAsync(239_999);
    expect(await f.call()).toMatchObject({ status: 429 });
    await vi.advanceTimersByTimeAsync(1);
    expect(await f.call()).toMatchObject({
      status: 200,
      headers: { "X-RateLimit-Limit": 180 },
    });
  });

  it("sustains 6 dispatch pages refreshing every 5 seconds for 5 continuous minutes without 429", async () => {
    const f = await createFixture({ suffix: "six-tabs" });
    let totalReads = 0;
    for (let tick = 0; tick <= 60; tick++) {
      for (let tab = 1; tab <= 6; tab++) {
        const response = await f.call();
        totalReads += 1;
        expect(
          response,
          `tick ${tick} tab ${tab} (read #${totalReads})`,
        ).toMatchObject({ status: 200 });
      }
      if (tick < 60) {
        await vi.advanceTimersByTimeAsync(5_000);
      }
    }
    expect(totalReads).toBe(366);
    expect(f.listDriversSpy).toHaveBeenCalledTimes(366);
  });

  it("keeps sibling GET regulatory-registry/vehicles on the global 60/min + 5-min block", async () => {
    const f = await createFixture({ suffix: "sibling-vehicles" });
    for (let n = 1; n <= 60; n++) {
      expect(
        await f.call({ path: VEHICLE_LIST_PATH }),
        `vehicles read #${n}`,
      ).toMatchObject({ status: 200 });
    }
    expect(f.listVehiclesSpy).toHaveBeenCalledTimes(60);

    expect(await f.call({ path: VEHICLE_LIST_PATH })).toMatchObject({
      status: 429,
      headers: { "Retry-After": 300 },
    });
    expect(f.listVehiclesSpy).toHaveBeenCalledTimes(60);
  });

  it("isolates distinct Ops identities on shared storage and ignores forged identity headers", async () => {
    const first = await createFixture({ suffix: "iso-a" });
    for (let n = 1; n <= READ_HEAVY_RATE_LIMIT.default.limit; n++) {
      expect(await first.call(), `iso-a read #${n}`).toMatchObject({
        status: 200,
      });
    }
    expect(
      await first.call({
        headers: {
          "x-actor-id": "forged-ops",
          "x-principal-id": "forged-ops",
          "x-forwarded-for": "203.0.113.99",
          "x-realm": "platform",
        },
      }),
    ).toMatchObject({
      status: 429,
      headers: { "Retry-After": 300 },
    });

    const second = await createFixture({
      suffix: "iso-b",
      storage: first.storage,
    });
    expect(await second.call({ ip: "192.0.2.10" })).toMatchObject({
      status: 200,
    });
    expect(second.listDriversSpy).toHaveBeenCalledTimes(1);
  });

  it.each(["missing", "invalid-signature", "expired"] as const)(
    "rejects %s bearer with 401 before throttling or calling listDrivers",
    async (kind) => {
      const f = await createFixture({ suffix: `unauth-${kind}` });
      if (kind === "expired") {
        await vi.advanceTimersByTimeAsync(8 * 60 * 60 * 1000 + 1);
      }
      const token =
        kind === "missing"
          ? null
          : kind === "invalid-signature"
            ? f.issued.token.replace(/\.[^.]+$/, ".invalid-signature")
            : f.issued.token;
      expect(await f.call({ token })).toMatchObject({ status: 401 });
      expect(f.listDriversSpy).not.toHaveBeenCalled();
      expect(f.storage.storage.size).toBe(0);
    },
  );

  it("rejects a disallowed realm with 403 before throttling or calling listDrivers", async () => {
    const f = await createFixture({
      suffix: "wrong-realm",
      realm: "tenant",
      actorType: "tenant_admin",
      roleCode: "tenant_admin",
      roleFamilies: ["tenant"],
      scopes: ["regulatory:read"],
      tenantId: "tenant-unit-001",
    });
    expect(await f.call()).toMatchObject({ status: 403 });
    expect(f.listDriversSpy).not.toHaveBeenCalled();
    expect(f.storage.storage.size).toBe(0);
  });

  it("rejects an Ops caller missing regulatory:read even with a forged x-scopes header", async () => {
    const f = await createFixture({
      suffix: "missing-scope",
      scopes: ["identity:read"],
    });
    expect(
      await f.call({ headers: { "x-scopes": "regulatory:read" } }),
    ).toMatchObject({ status: 403 });
    expect(f.listDriversSpy).not.toHaveBeenCalled();
    expect(f.storage.storage.size).toBe(0);
  });
});
