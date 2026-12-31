import { createRequire } from "node:module";
import type { ExecutionContext } from "../../../apps/api/node_modules/@nestjs/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth/auth.types";
import type { KeyScopedThrottlerStorage as KeyScopedThrottlerStorageType } from "../../../apps/api/src/common/throttling/key-scoped-throttler.storage";

const apiRequire = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
);
apiRequire("reflect-metadata");

const { Logger } = apiRequire(
  "@nestjs/common",
) as typeof import("../../../apps/api/node_modules/@nestjs/common");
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
const rateLimitConstants =
  await import("../../../apps/api/src/common/throttling/rate-limit.constants");
const { GLOBAL_RATE_LIMIT, OPEN_ROUTE_RATE_LIMIT } = rateLimitConstants;
const { IdentityRepository } =
  await import("../../../apps/api/src/modules/identity/identity.repository");
const { AuthController } =
  await import("../../../apps/api/src/modules/auth/auth.controller");
const { RegulatoryRegistryController } =
  await import("../../../apps/api/src/modules/regulatory-registry/regulatory-registry.controller");
const { VoiceBookingController } =
  await import("../../../apps/api/src/modules/voice-booking/voice-booking.controller");
const { VoiceCallbackController } =
  await import("../../../apps/api/src/modules/voice-booking/voice-callback.controller");
const { VoiceGovernanceController } =
  await import("../../../apps/api/src/modules/voice-booking/voice-governance.controller");

const SESSION_A_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_B_ID = "22222222-2222-4222-8222-222222222222";
const RESOURCE_SCOPE_ID = "44444444-4444-4444-8444-444444444444";
const EXPECTED_VOICE_INTERNAL = {
  ttl: 60_000,
  limit: 1200,
  blockDuration: 1_000,
};
const EXPECTED_VOICE_OPS = {
  ttl: 60_000,
  limit: 300,
  blockDuration: 1_000,
};

const VOICE_OPS_HANDLERS = [
  "getCohortMetrics",
  "listUsageRecords",
  "listRateCards",
  "reconcileInvoice",
  "repairWorkItem",
  "returnHandoffToAi",
  "getContacts",
  "writeContacts",
] as const;

type ThrottleConstantsModule = typeof rateLimitConstants & {
  VOICE_INTERNAL_RATE_LIMIT?: {
    default: { ttl: number; limit: number; blockDuration: number };
  };
  VOICE_OPS_RATE_LIMIT?: {
    default: { ttl: number; limit: number; blockDuration: number };
  };
};

const constants = rateLimitConstants as ThrottleConstantsModule;

function readHandlerMeta(key: string, target: object) {
  return Reflect.getMetadata(key, target);
}

describe("voice internal throttle metadata and untouched global/public policies", () => {
  it("preserves GLOBAL_RATE_LIMIT and OPEN_ROUTE_RATE_LIMIT and defines bounded voice constants", () => {
    expect(GLOBAL_RATE_LIMIT).toEqual([
      {
        ttl: 60_000,
        limit: 60,
        blockDuration: 300_000,
      },
    ]);
    expect(OPEN_ROUTE_RATE_LIMIT).toEqual({
      default: {
        ttl: 60_000,
        limit: 30,
      },
    });
    expect(constants.VOICE_INTERNAL_RATE_LIMIT).toEqual({
      default: EXPECTED_VOICE_INTERNAL,
    });
    expect(constants.VOICE_OPS_RATE_LIMIT).toEqual({
      default: EXPECTED_VOICE_OPS,
    });
  });

  it("applies VOICE_INTERNAL_RATE_LIMIT to VoiceBookingController and VOICE_OPS_RATE_LIMIT to ops/callback/governance routes", () => {
    expect(
      readHandlerMeta(THROTTLER_LIMIT + "default", VoiceBookingController),
    ).toBe(EXPECTED_VOICE_INTERNAL.limit);
    expect(
      readHandlerMeta(THROTTLER_TTL + "default", VoiceBookingController),
    ).toBe(EXPECTED_VOICE_INTERNAL.ttl);
    expect(
      readHandlerMeta(
        THROTTLER_BLOCK_DURATION + "default",
        VoiceBookingController,
      ),
    ).toBe(EXPECTED_VOICE_INTERNAL.blockDuration);
    expect(
      readHandlerMeta(THROTTLER_SKIP + "default", VoiceBookingController),
    ).toBeUndefined();

    for (const methodName of VOICE_OPS_HANDLERS) {
      const handler = VoiceBookingController.prototype[methodName];
      expect(
        readHandlerMeta(THROTTLER_LIMIT + "default", handler),
        `VoiceBookingController.${methodName} limit`,
      ).toBe(EXPECTED_VOICE_OPS.limit);
      expect(
        readHandlerMeta(THROTTLER_TTL + "default", handler),
        `VoiceBookingController.${methodName} ttl`,
      ).toBe(EXPECTED_VOICE_OPS.ttl);
      expect(
        readHandlerMeta(THROTTLER_BLOCK_DURATION + "default", handler),
        `VoiceBookingController.${methodName} blockDuration`,
      ).toBe(EXPECTED_VOICE_OPS.blockDuration);
    }

    for (const controller of [
      VoiceCallbackController,
      VoiceGovernanceController,
    ]) {
      expect(
        readHandlerMeta(THROTTLER_LIMIT + "default", controller),
        `${controller.name} limit`,
      ).toBe(EXPECTED_VOICE_OPS.limit);
      expect(
        readHandlerMeta(THROTTLER_TTL + "default", controller),
        `${controller.name} ttl`,
      ).toBe(EXPECTED_VOICE_OPS.ttl);
      expect(
        readHandlerMeta(THROTTLER_BLOCK_DURATION + "default", controller),
        `${controller.name} blockDuration`,
      ).toBe(EXPECTED_VOICE_OPS.blockDuration);
      expect(
        readHandlerMeta(THROTTLER_SKIP + "default", controller),
        `${controller.name} skip`,
      ).toBeUndefined();
    }
  });

  it("leaves public AuthController.passwordLogin on OPEN_ROUTE_RATE_LIMIT and general listVehicles on GLOBAL_RATE_LIMIT", () => {
    expect(
      readHandlerMeta(
        THROTTLER_LIMIT + "default",
        AuthController.prototype.passwordLogin,
      ),
    ).toBe(OPEN_ROUTE_RATE_LIMIT.default.limit);
    expect(
      readHandlerMeta(
        THROTTLER_TTL + "default",
        AuthController.prototype.passwordLogin,
      ),
    ).toBe(OPEN_ROUTE_RATE_LIMIT.default.ttl);

    expect(
      readHandlerMeta(
        THROTTLER_LIMIT + "default",
        RegulatoryRegistryController.prototype.listVehicles,
      ),
    ).toBeUndefined();
    expect(
      readHandlerMeta(
        THROTTLER_TTL + "default",
        RegulatoryRegistryController.prototype.listVehicles,
      ),
    ).toBeUndefined();
    expect(
      readHandlerMeta(
        THROTTLER_BLOCK_DURATION + "default",
        RegulatoryRegistryController.prototype.listVehicles,
      ),
    ).toBeUndefined();
  });
});

describe("voice internal throttling through real guards, storage, and structured logging", () => {
  const stores = new Set<KeyScopedThrottlerStorageType>();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-31T22:50:00.000Z"));
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("DRTS_ENV", "development");
    vi.stubEnv("STRICT_IAP_MODE", "false");
    vi.stubEnv("CONTROL_PLANE_IAP_ENABLED", "false");
    vi.stubEnv("JWT_KEY_RING_JSON", "");
    vi.stubEnv("JWT_SECRET", "voice-internal-throttle-unit-only-key");
    vi.stubEnv("JWT_ISSUER", "voice-internal-throttle-unit-issuer");
    vi.stubEnv("JWT_AUDIENCE", "voice-internal-throttle-unit-audience");
  });

  afterEach(() => {
    stores.forEach((store) => store.onApplicationShutdown());
    stores.clear();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function createHarness(sharedStorage?: KeyScopedThrottlerStorageType) {
    const storage = sharedStorage ?? new KeyScopedThrottlerStorage();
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

    const jwt = new JwtAuthService(repository);

    async function mintActor(options: {
      suffix: string;
      realm: "system" | "ops" | "platform" | "tenant";
      actorType: "system" | "ops_user" | "platform_admin" | "tenant_admin";
      roleCode: string;
      roleFamilies: ("ops" | "platform" | "tenant")[];
      scopes: string[];
      tenantId?: string | null;
    }) {
      const tenantId = options.tenantId ?? null;
      const principal = await repository.ensurePrincipalRecord({
        ...base.principal,
        principalId: `principal_${options.suffix}`,
        sourceRef: `voice_throttle:${options.suffix}:principal`,
        subject: `voice-throttle-${options.suffix}@platform.drts`,
        email: `${options.suffix}@voice-throttle.example`,
        displayName: `Voice Throttle ${options.suffix}`,
        status: "active",
      });
      const membership = await repository.ensureMembershipRecord({
        ...base.membership,
        membershipId: `membership_${options.suffix}`,
        sourceRef: `voice_throttle:${options.suffix}:membership`,
        principalId: principal.principalId,
        realm: options.realm,
        scopeRef: tenantId ? `tenant:${tenantId}` : `${options.realm}:root`,
        tenantId,
        status: "active",
      });
      const binding = await repository.ensureRoleBindingRecord({
        ...baseBinding,
        roleBindingId: `role_binding_${options.suffix}`,
        sourceRef: `voice_throttle:${options.suffix}:role_binding`,
        membershipId: membership.membershipId,
        roleCode: options.roleCode,
      });

      const issued = await jwt.issueSessionToken(
        {
          authMode: "jwt_bearer",
          actorType: options.actorType,
          actorId: principal.principalId,
          principalId: principal.principalId,
          membershipId: membership.membershipId,
          realm: options.realm,
          tenantId,
          roles: [binding.roleCode],
          roleFamilies: options.roleFamilies,
          scopes: options.scopes,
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

      return { principal, token: issued.token };
    }

    const voiceWorker = await mintActor({
      suffix: "voice-media-worker",
      realm: "system",
      actorType: "system",
      roleCode: "system",
      roleFamilies: [],
      scopes: ["voice:capability:issue"],
    });
    const opsActor = await mintActor({
      suffix: "voice-ops-user",
      realm: "ops",
      actorType: "ops_user",
      roleCode: "ops_user",
      roleFamilies: ["ops"],
      scopes: ["callcenter:read", "regulatory:read"],
    });
    const tenantActor = await mintActor({
      suffix: "external-tenant-admin",
      realm: "tenant",
      actorType: "tenant_admin",
      roleCode: "tenant_admin",
      roleFamilies: ["tenant"],
      scopes: ["tenant:read", "regulatory:read"],
      tenantId: "tenant-ext-001",
    });

    // Synthetic backing services only; auth, authorization, tracker derivation,
    // throttle metadata, clamping, logging, and storage are all production code.
    const voiceBookingMetricsService = {
      deriveCohortFromDurableEvidence: vi.fn(async () => ({ cohort: "ok" })),
    };
    const voiceUsageService = {
      listUsageRecords: vi.fn(() => []),
      listRateCards: vi.fn(() => []),
      reconcileInvoice: vi.fn(() => ({ reconciled: true })),
    };
    const voiceSessionService = {
      getSession: vi.fn(async (sessionId: string) => ({
        voiceSessionId: sessionId,
        resourceScopeId: "scope-voice-test",
        callId: `call-${sessionId}`,
        status: "active",
      })),
    };
    const voiceBookingController = new VoiceBookingController(
      voiceBookingMetricsService as never,
      voiceUsageService as never,
      undefined,
      undefined,
      undefined,
      voiceSessionService as never,
    );
    const voiceCallbackController = new VoiceCallbackController(
      { listTasksForRead: vi.fn(async () => []) } as never,
      {} as never,
    );
    const voiceGovernanceController = new VoiceGovernanceController(
      { listKillSwitchesDurable: vi.fn(async () => []) } as never,
      {} as never,
      { isEnabled: () => true } as never,
    );
    const registryController = new RegulatoryRegistryController({
      listVehicles: vi.fn(() => []),
    } as never);

    const reflector = new Reflector();
    const auth = new BootstrapAuthGuard(reflector, jwt);
    const throttle = new BootstrapThrottlerGuard(
      [...GLOBAL_RATE_LIMIT],
      storage,
      reflector,
    );
    await throttle.onModuleInit();

    const invoke = async (options: {
      controller: new (...args: never[]) => unknown;
      handler: (...args: never[]) => unknown;
      method: "GET" | "POST";
      originalUrl: string;
      routePath?: string;
      token?: string | null;
      headers?: Record<string, string>;
      ip?: string;
      execute?: () => Promise<unknown> | unknown;
    }) => {
      const request: {
        method: string;
        originalUrl: string;
        route?: { path: string };
        ip: string;
        headers: Record<string, string>;
        identity?: BootstrapRequestIdentity;
      } = {
        method: options.method,
        originalUrl: options.originalUrl,
        ...(options.routePath ? { route: { path: options.routePath } } : {}),
        ip: options.ip ?? "198.51.100.77",
        headers: {
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
          ...options.headers,
        },
      };
      const responseHeaders: Record<string, number> = {};
      const context = {
        getClass: () => options.controller,
        getHandler: () => options.handler,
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
        await auth.canActivate(context);
        await throttle.canActivate(context);
        if (options.execute) {
          await options.execute();
        }
        return { status: 200, headers: responseHeaders };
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
        };
      }
    };

    const callGetSession = (
      sessionId: string,
      opts: {
        token?: string | null;
        headers?: Record<string, string>;
        ip?: string;
        query?: string;
      } = {},
    ) =>
      invoke({
        controller: VoiceBookingController as never,
        handler: VoiceBookingController.prototype.getSession as never,
        method: "GET",
        originalUrl: `/api/callcenter/voice/sessions/${sessionId}${opts.query ?? ""}`,
        token: opts.token === undefined ? voiceWorker.token : opts.token,
        headers: opts.headers,
        ip: opts.ip,
        execute: () =>
          voiceBookingController.getSession(
            sessionId,
            opts.headers?.["x-request-id"],
          ),
      });

    const callCapabilityEvent = (
      sessionId: string,
      opts: {
        token?: string | null;
        headers?: Record<string, string>;
        ip?: string;
      } = {},
    ) =>
      invoke({
        controller: VoiceBookingController as never,
        handler: VoiceBookingController.prototype.recordControlEvent as never,
        method: "POST",
        originalUrl: `/api/callcenter/voice/sessions/${sessionId}/events`,
        token: opts.token,
        headers: opts.headers,
        ip: opts.ip,
      });

    const callCohortMetrics = (
      opts: {
        token?: string | null;
        headers?: Record<string, string>;
      } = {},
    ) =>
      invoke({
        controller: VoiceBookingController as never,
        handler: VoiceBookingController.prototype.getCohortMetrics as never,
        method: "GET",
        originalUrl: "/api/callcenter/voice/metrics/cohort",
        token: opts.token === undefined ? opsActor.token : opts.token,
        headers: opts.headers,
        execute: () => voiceBookingController.getCohortMetrics(),
      });

    const callCallbacksList = (
      opts: {
        token?: string | null;
        headers?: Record<string, string>;
      } = {},
    ) =>
      invoke({
        controller: VoiceCallbackController as never,
        handler: VoiceCallbackController.prototype.list as never,
        method: "GET",
        originalUrl: `/api/voice/callbacks?resourceScopeId=${RESOURCE_SCOPE_ID}`,
        token: opts.token === undefined ? opsActor.token : opts.token,
        headers: opts.headers,
        execute: () => voiceCallbackController.list(RESOURCE_SCOPE_ID),
      });

    const callGovernanceKillSwitches = (
      opts: {
        token?: string | null;
        headers?: Record<string, string>;
      } = {},
    ) =>
      invoke({
        controller: VoiceGovernanceController as never,
        handler: VoiceGovernanceController.prototype.listKillSwitches as never,
        method: "GET",
        originalUrl: "/api/admin/voice/governance/kill-switches",
        token: opts.token === undefined ? opsActor.token : opts.token,
        headers: opts.headers,
        execute: () => voiceGovernanceController.listKillSwitches(),
      });

    const callPublicLogin = (ip = "203.0.113.55") =>
      invoke({
        controller: AuthController as never,
        handler: AuthController.prototype.passwordLogin as never,
        method: "POST",
        originalUrl: "/api/auth/tenant/password-login",
        token: null,
        ip,
      });

    const callGeneralVehicles = (token = opsActor.token) =>
      invoke({
        controller: RegulatoryRegistryController as never,
        handler: RegulatoryRegistryController.prototype.listVehicles as never,
        method: "GET",
        originalUrl: "/api/regulatory-registry/vehicles",
        token,
        execute: () => registryController.listVehicles(),
      });

    return {
      storage,
      voiceWorker,
      opsActor,
      tenantActor,
      voiceSessionService,
      callGetSession,
      callCapabilityEvent,
      callCohortMetrics,
      callCallbacksList,
      callGovernanceKillSwitches,
      callPublicLogin,
      callGeneralVehicles,
    };
  }

  it("allows 2 concurrent calls (130 req/min) and 10 concurrent handoff calls (650 req/min) sharing one internal voice identity without 429", async () => {
    const h = await createHarness();

    // Two concurrent calls: 65 polls each = 130/min on the same internal actor.
    const twoCallLimits: Array<number | undefined> = [];
    for (let tick = 0; tick < 65; tick++) {
      const a = await h.callGetSession(SESSION_A_ID);
      expect(a, `call A tick ${tick} (poll #${tick * 2 + 1})`).toMatchObject({
        status: 200,
      });
      twoCallLimits.push(a.headers["X-RateLimit-Limit"]);
      const b = await h.callGetSession(SESSION_B_ID);
      expect(b, `call B tick ${tick} (poll #${tick * 2 + 2})`).toMatchObject({
        status: 200,
      });
      twoCallLimits.push(b.headers["X-RateLimit-Limit"]);
    }
    expect(twoCallLimits.every((l) => l === EXPECTED_VOICE_INTERNAL.limit)).toBe(
      true,
    );
    expect(h.voiceSessionService.getSession).toHaveBeenCalledTimes(130);

    // Advance past 1-minute window and sustain 10 concurrent handoff calls (650 req/min).
    await vi.advanceTimersByTimeAsync(60_001);
    for (let callIdx = 0; callIdx < 10; callIdx++) {
      const sessionId = `33333333-3333-4333-8333-33333333330${callIdx}`;
      for (let tick = 0; tick < 65; tick++) {
        expect(await h.callGetSession(sessionId)).toMatchObject({
          status: 200,
        });
      }
    }
    expect(h.voiceSessionService.getSession).toHaveBeenCalledTimes(780);
  });

  it("allows authenticated capability-bearer voice routes above 60/min (200 req/min) without 429", async () => {
    const h = await createHarness();
    const capabilityToken = "voice-cap-test-opaque-token-for-throttler";
    for (let i = 1; i <= 200; i++) {
      expect(
        await h.callCapabilityEvent(SESSION_A_ID, {
          headers: { authorization: `Bearer ${capabilityToken}` },
        }),
        `capability event #${i}`,
      ).toMatchObject({
        status: 200,
        headers: { "X-RateLimit-Limit": EXPECTED_VOICE_INTERNAL.limit },
      });
    }
  });

  it("enforces the VOICE_INTERNAL_RATE_LIMIT upper bound (1200/min) with a 1-second 429 block and recovery", async () => {
    const h = await createHarness();
    for (let i = 1; i <= EXPECTED_VOICE_INTERNAL.limit; i++) {
      expect(await h.callGetSession(SESSION_A_ID), `poll #${i}`).toMatchObject({
        status: 200,
      });
    }
    expect(await h.callGetSession(SESSION_A_ID)).toMatchObject({
      status: 429,
      headers: { "Retry-After": 1 },
    });
    expect(h.voiceSessionService.getSession).toHaveBeenCalledTimes(
      EXPECTED_VOICE_INTERNAL.limit,
    );

    await vi.advanceTimersByTimeAsync(999);
    expect(await h.callGetSession(SESSION_A_ID)).toMatchObject({
      status: 429,
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(await h.callGetSession(SESSION_A_ID)).toMatchObject({
      status: 200,
      headers: { "X-RateLimit-Limit": EXPECTED_VOICE_INTERNAL.limit },
    });
  });

  it("allows up to 300 req/min on VoiceCallbackController, VoiceGovernanceController, and VoiceBookingController ops routes, then returns 429 with 1s block", async () => {
    const h = await createHarness();

    for (const [label, call] of [
      ["callback.list", () => h.callCallbacksList()],
      ["governance.listKillSwitches", () => h.callGovernanceKillSwitches()],
      ["booking.getCohortMetrics", () => h.callCohortMetrics()],
    ] as const) {
      for (let i = 1; i <= EXPECTED_VOICE_OPS.limit; i++) {
        expect(await call(), `${label} #${i}`).toMatchObject({ status: 200 });
      }
      expect(await call(), `${label} #301`).toMatchObject({
        status: 429,
        headers: { "Retry-After": 1 },
      });
      await vi.advanceTimersByTimeAsync(999);
      expect(await call(), `${label} +999ms`).toMatchObject({ status: 429 });
      await vi.advanceTimersByTimeAsync(1);
      expect(await call(), `${label} +1000ms`).toMatchObject({
        status: 200,
        headers: { "X-RateLimit-Limit": EXPECTED_VOICE_OPS.limit },
      });
      await vi.advanceTimersByTimeAsync(60_001);
    }
  });

  it("clamps unauthenticated @VoiceCapabilityRoute() requests to GLOBAL_RATE_LIMIT (60/min, 300s block) and isolates them from authenticated voice workers on the same IP", async () => {
    const h = await createHarness();
    const sharedIp = "198.51.100.200";
    for (let i = 1; i <= 60; i++) {
      expect(
        await h.callCapabilityEvent(SESSION_A_ID, {
          token: null,
          ip: sharedIp,
        }),
        `unauth event #${i}`,
      ).toMatchObject({
        status: 200,
        headers: { "X-RateLimit-Limit": 60 },
      });
    }
    expect(
      await h.callCapabilityEvent(SESSION_A_ID, {
        token: null,
        ip: sharedIp,
      }),
    ).toMatchObject({
      status: 429,
      headers: { "Retry-After": 300 },
    });

    // Authenticated voice worker from the same IP is unaffected.
    expect(
      await h.callCapabilityEvent(SESSION_A_ID, {
        headers: { authorization: "Bearer valid-cap-token-shape" },
        ip: sharedIp,
      }),
    ).toMatchObject({
      status: 200,
      headers: { "X-RateLimit-Limit": EXPECTED_VOICE_INTERNAL.limit },
    });
  });

  it("rejects unauthenticated (401) and external tenant (403) callers before throttling on protected voice controllers", async () => {
    const h = await createHarness();
    expect(await h.callGetSession(SESSION_A_ID, { token: null })).toMatchObject(
      { status: 401 },
    );
    expect(
      await h.callGetSession(SESSION_A_ID, { token: h.tenantActor.token }),
    ).toMatchObject({ status: 403 });
    expect(await h.callCallbacksList({ token: null })).toMatchObject({
      status: 401,
    });
    expect(
      await h.callCallbacksList({ token: h.tenantActor.token }),
    ).toMatchObject({ status: 403 });
    expect(await h.callGovernanceKillSwitches({ token: null })).toMatchObject({
      status: 401,
    });
    expect(
      await h.callGovernanceKillSwitches({ token: h.tenantActor.token }),
    ).toMatchObject({ status: 403 });
    expect(h.storage.storage.size).toBe(0);
  });

  it("keeps public open route on 30/min + 300s block and general route on 60/min + 300s block", async () => {
    const h = await createHarness();

    for (let i = 1; i <= OPEN_ROUTE_RATE_LIMIT.default.limit; i++) {
      expect(await h.callPublicLogin(), `login #${i}`).toMatchObject({
        status: 200,
      });
    }
    expect(await h.callPublicLogin()).toMatchObject({
      status: 429,
      headers: { "Retry-After": 300 },
    });

    for (let i = 1; i <= GLOBAL_RATE_LIMIT[0].limit; i++) {
      expect(await h.callGeneralVehicles(), `vehicles #${i}`).toMatchObject({
        status: 200,
      });
    }
    expect(await h.callGeneralVehicles()).toMatchObject({
      status: 429,
      headers: { "Retry-After": 300 },
    });
  });

  it("emits structured, PII/secret-free JSON logs when voice routes hit rate limits", async () => {
    const h = await createHarness();
    const warnSpy = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});

    const secretBearer = h.voiceWorker.token;
    const secretInternalKey = "super-secret-internal-key-value";
    const secretCapability = "super-secret-voice-capability-jwt";
    const secretPhone = "0912345678";
    const clientIp = "198.51.100.88";

    for (let i = 1; i <= EXPECTED_VOICE_INTERNAL.limit; i++) {
      await h.callGetSession(SESSION_A_ID, {
        ip: clientIp,
        query: `?phone=${secretPhone}&token=raw-query-secret`,
        headers: {
          "x-request-id": "req-voice-limit-001",
          "x-drts-internal-key": secretInternalKey,
          "x-drts-voice-capability": secretCapability,
        },
      });
    }
    expect(
      await h.callGetSession(SESSION_A_ID, {
        ip: clientIp,
        query: `?phone=${secretPhone}&token=raw-query-secret`,
        headers: {
          "x-request-id": "req-voice-limit-001",
          "x-drts-internal-key": secretInternalKey,
          "x-drts-voice-capability": secretCapability,
        },
      }),
    ).toMatchObject({ status: 429, headers: { "Retry-After": 1 } });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const rawLog = String(warnSpy.mock.calls[0]?.[0] ?? "");
    const parsed = JSON.parse(rawLog) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      event: "api_rate_limit_exceeded",
      voiceRoute: true,
      controller: "VoiceBookingController",
      handler: "getSession",
      method: "GET",
      route: "/api/callcenter/voice/sessions/:id",
      requestId: "req-voice-limit-001",
      realm: "system",
      actorType: "system",
      trackerKind: "actor",
      limit: EXPECTED_VOICE_INTERNAL.limit,
      ttlMs: EXPECTED_VOICE_INTERNAL.ttl,
      totalHits: EXPECTED_VOICE_INTERNAL.limit + 1,
      retryAfterSeconds: 1,
    });
    expect(parsed.trackerHash).toMatch(/^[0-9a-f]{16}$/);
    expect(parsed.keyHash).toMatch(/^[0-9a-f]{16}$/);

    for (const forbidden of [
      secretBearer,
      secretInternalKey,
      secretCapability,
      secretPhone,
      "raw-query-secret",
      h.voiceWorker.principal.principalId,
      clientIp,
      SESSION_A_ID,
    ]) {
      expect(rawLog).not.toContain(forbidden);
    }

    // Also verify VoiceCallbackController and VoiceGovernanceController emit structured logs.
    warnSpy.mockClear();
    for (let i = 1; i <= EXPECTED_VOICE_OPS.limit + 1; i++) {
      await h.callCallbacksList({
        headers: { "x-request-id": "req-callback-limit-001" },
      });
    }
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warnSpy.mock.calls[0]?.[0]))).toMatchObject({
      event: "api_rate_limit_exceeded",
      voiceRoute: true,
      controller: "VoiceCallbackController",
      handler: "list",
      method: "GET",
      requestId: "req-callback-limit-001",
      realm: "ops",
      actorType: "ops_user",
      trackerKind: "actor",
      limit: EXPECTED_VOICE_OPS.limit,
      retryAfterSeconds: 1,
    });

    warnSpy.mockClear();
    for (let i = 1; i <= EXPECTED_VOICE_OPS.limit + 1; i++) {
      await h.callGovernanceKillSwitches({
        headers: { "x-request-id": "req-governance-limit-001" },
      });
    }
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warnSpy.mock.calls[0]?.[0]))).toMatchObject({
      event: "api_rate_limit_exceeded",
      voiceRoute: true,
      controller: "VoiceGovernanceController",
      handler: "listKillSwitches",
      method: "GET",
      requestId: "req-governance-limit-001",
      realm: "ops",
      actorType: "ops_user",
      trackerKind: "actor",
      limit: EXPECTED_VOICE_OPS.limit,
      retryAfterSeconds: 1,
    });
  });
});
