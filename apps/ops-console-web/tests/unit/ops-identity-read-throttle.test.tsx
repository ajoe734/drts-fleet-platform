// @vitest-environment node
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInThisContext } from "node:vm";
import React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as apiClientPkg from "@drts/api-client";
import * as contracts from "@drts/contracts";
import * as controlPlaneAuth from "@drts/control-plane-auth";
import * as uiWeb from "@drts/ui-web";
import * as apiClientServerLib from "../../lib/api-client.server";
import * as canvasWorkflowLib from "../../lib/canvas-workflow";
import * as i18nLib from "../../lib/i18n";
import * as localizedLabelsLib from "../../lib/localized-labels";
import * as opsAnalyticsLib from "../../lib/ops-analytics";
import * as opsAssistantContextLib from "../../lib/ops-assistant-context.server";
import * as opsCrossAppLinksLib from "../../lib/ops-cross-app-links";
import * as opsShellNavLib from "../../lib/ops-shell-nav";
import * as queueSemanticsLib from "../../lib/queue-semantics";
import * as runtimeConfigLib from "../../lib/runtime-config";
import * as serverLocaleLib from "../../lib/server-locale";
import * as translationsLib from "../../lib/translations";
import * as workingListsLib from "../../lib/working-lists";

const HERE = dirname(fileURLToPath(import.meta.url));
const OPS_ROOT = resolve(HERE, "../..");
const REPO_ROOT = resolve(OPS_ROOT, "../..");
const API_REQUIRE = createRequire(resolve(REPO_ROOT, "apps/api/package.json"));

API_REQUIRE("reflect-metadata");
const getReflectMetadata = (
  Reflect as typeof Reflect & {
    getMetadata: (metadataKey: string, target: object) => unknown;
  }
).getMetadata;

const THROTTLE_CONSTANTS = API_REQUIRE(
  "@nestjs/throttler/dist/throttler.constants",
) as {
  THROTTLER_LIMIT: string;
  THROTTLER_TTL: string;
};
const { Reflector } = API_REQUIRE("@nestjs/core") as {
  Reflector: new () => unknown;
};

type ApiModuleCacheEntry = { exports: unknown };
const apiModuleCache = new Map<string, ApiModuleCacheEntry>();

function loadApiModule<T>(relativeOrAbsolute: string): T {
  const file = resolve(REPO_ROOT, relativeOrAbsolute);
  const cached = apiModuleCache.get(file);
  if (cached) {
    return cached.exports as T;
  }

  const sourceRequire = createRequire(file);
  const mod = { exports: {} as unknown };
  apiModuleCache.set(file, mod);

  const output = ts.transpileModule(readFileSync(file, "utf8"), {
    fileName: file,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      experimentalDecorators: true,
      emitDecoratorMetadata: true,
      esModuleInterop: true,
    },
  });

  const requireSource = (id: string): unknown => {
    if (id === "@drts/contracts") {
      return contracts;
    }
    if (id === "@drts/control-plane-auth") {
      return controlPlaneAuth;
    }
    if (id.startsWith(".")) {
      const base = resolve(dirname(file), id);
      for (const candidate of [base + ".ts", resolve(base, "index.ts")]) {
        if (existsSync(candidate)) {
          return loadApiModule(candidate);
        }
      }
    }
    return sourceRequire(id);
  };

  const evaluate = runInThisContext(
    `(function(require,module,exports,__filename,__dirname){${output.outputText}\n})`,
    { filename: file },
  ) as (
    req: (id: string) => unknown,
    m: { exports: unknown },
    e: unknown,
    f: string,
    d: string,
  ) => void;

  evaluate(requireSource, mod, mod.exports, file, dirname(file));
  return mod.exports as T;
}

type StorageInstance = {
  increment: (...args: unknown[]) => Promise<unknown>;
  onApplicationShutdown: () => void;
  storage: Map<string, unknown>;
};

type GuardInstance = {
  onModuleInit?: () => Promise<void>;
  canActivate: (context: unknown) => boolean | Promise<boolean>;
};

type IdentityRepoInstance = {
  onModuleInit: () => Promise<void>;
  ensurePrincipalRecord: (
    record: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  ensureMembershipRecord: (
    record: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  ensureRoleBindingRecord: (
    record: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  getSession: (sessionId: string) => Promise<{ status: string } | null>;
};

type JwtServiceInstance = {
  issueSessionToken: (
    identity: Record<string, unknown>,
    options: Record<string, unknown>,
  ) => Promise<{ token: string; sessionId: string }>;
  revokeCurrentSession: (sessionId: string, reason: string) => Promise<unknown>;
};

type HttpControllerResponse = {
  data: unknown;
};

type IdentityControllerInstance = {
  getContext: (
    identity: Record<string, unknown>,
    requestId?: string,
  ) => HttpControllerResponse;
};

type AuthControllerInstance = {
  getAuthSession: (
    identity: Record<string, unknown> | null,
    requestId?: string,
  ) => HttpControllerResponse;
};

const { BootstrapAuthGuard } = loadApiModule<{
  BootstrapAuthGuard: new (...args: unknown[]) => GuardInstance;
}>("apps/api/src/common/auth/bootstrap-auth.guard.ts");

const { JwtAuthService } = loadApiModule<{
  JwtAuthService: new (...args: unknown[]) => JwtServiceInstance;
}>("apps/api/src/common/auth/jwt-auth.service.ts");

const { BootstrapThrottlerGuard } = loadApiModule<{
  BootstrapThrottlerGuard: new (...args: unknown[]) => GuardInstance;
}>("apps/api/src/common/throttling/bootstrap-throttler.guard.ts");

const { KeyScopedThrottlerStorage } = loadApiModule<{
  KeyScopedThrottlerStorage: new () => StorageInstance;
}>("apps/api/src/common/throttling/key-scoped-throttler.storage.ts");

const { GLOBAL_RATE_LIMIT, OPEN_ROUTE_RATE_LIMIT, READ_HEAVY_RATE_LIMIT } =
  loadApiModule<{
    GLOBAL_RATE_LIMIT: readonly Record<string, unknown>[];
    OPEN_ROUTE_RATE_LIMIT: { default: { limit: number; ttl: number } };
    READ_HEAVY_RATE_LIMIT: { default: { limit: number; ttl: number } };
  }>("apps/api/src/common/throttling/rate-limit.constants.ts");

const { IdentityRepository } = loadApiModule<{
  IdentityRepository: new () => IdentityRepoInstance;
}>("apps/api/src/modules/identity/identity.repository.ts");

const { IAPSubjectAdapter } = loadApiModule<{
  IAPSubjectAdapter: new (...args: unknown[]) => unknown;
}>("apps/api/src/modules/auth/iap-subject.adapter.ts");

const { IdentityController } = loadApiModule<{
  IdentityController: {
    new (...args: unknown[]): IdentityControllerInstance;
    prototype: { getContext: (...args: unknown[]) => unknown };
  };
}>("apps/api/src/modules/identity/identity.controller.ts");

const { AuthController } = loadApiModule<{
  AuthController: {
    new (...args: unknown[]): AuthControllerInstance;
    prototype: { getAuthSession: (...args: unknown[]) => unknown };
  };
}>("apps/api/src/modules/auth/auth.controller.ts");

const navState = vi.hoisted(() => ({
  requestHeaders: {} as Record<string, string>,
  locale: "en" as "en" | "zh",
}));

vi.mock("next/headers", () => ({
  headers: async () => new Headers(navState.requestHeaders),
  cookies: async () => ({
    get: (name: string) =>
      name === "drts-locale-v2" ? { name, value: navState.locale } : undefined,
  }),
}));

type CapturedNavItem = { key?: string; href?: string; divider?: string };
type CapturedAssistantIdentity = {
  actorType: string;
  realm: string;
  tenant?: string;
  env: string;
};
type CapturedLayoutRender = {
  nav: CapturedNavItem[];
  assistantIdentity: CapturedAssistantIdentity | null;
};

type OpsRootLayoutFn = (props: {
  children: React.ReactNode;
}) => Promise<React.ReactElement>;

type OpsDispatchPageFn = (props: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) => Promise<React.ReactElement>;

function OpsShellStub(props: {
  nav: CapturedNavItem[];
  children?: React.ReactNode;
}) {
  return React.createElement(
    "div",
    { "data-testid": "ops-shell" },
    props.children,
  );
}

function OpsAssistantContextProviderStub(props: {
  identity: CapturedAssistantIdentity;
  children?: React.ReactNode;
}) {
  return React.createElement(
    "div",
    { "data-testid": "ops-assistant-provider" },
    props.children,
  );
}

function NullLeaf() {
  return null;
}

function loadOpsModule<T>(relativePath: string): T {
  const entryPath = resolve(OPS_ROOT, relativePath);
  const cache = new Map<string, Record<string, unknown>>();

  const NextLink = ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children?: React.ReactNode;
    [key: string]: unknown;
  }) => React.createElement("a", { href: String(href), ...rest }, children);

  const moduleTable: Record<string, unknown> = {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "next/link": { __esModule: true, default: NextLink },
    "next/headers": {
      headers: async () => new Headers(navState.requestHeaders),
      cookies: async () => ({
        get: (name: string) =>
          name === "drts-locale-v2"
            ? { name, value: navState.locale }
            : undefined,
      }),
    },
    "@drts/ui-web": uiWeb,
    "@drts/contracts": contracts,
    "@drts/api-client": apiClientPkg,
    "@drts/control-plane-auth": controlPlaneAuth,
    "@/lib/runtime-config": runtimeConfigLib,
    "@/lib/api-client.server": apiClientServerLib,
    "@/lib/i18n": i18nLib,
    "@/lib/server-locale": serverLocaleLib,
    "@/lib/translations": translationsLib,
    "@/lib/ops-shell-nav": opsShellNavLib,
    "@/lib/ops-assistant-context.server": opsAssistantContextLib,
    "@/lib/canvas-workflow": canvasWorkflowLib,
    "@/lib/localized-labels": localizedLabelsLib,
    "@/lib/ops-analytics": opsAnalyticsLib,
    "@/lib/ops-cross-app-links": opsCrossAppLinksLib,
    "@/lib/queue-semantics": queueSemanticsLib,
    "@/lib/working-lists": workingListsLib,
    "@/components/ops-shell": { OpsShell: OpsShellStub },
    "@/components/ops-assistant": {
      OpsAssistantContextProvider: OpsAssistantContextProviderStub,
      OpsAssistantWidget: NullLeaf,
      PublishAssistantScope: NullLeaf,
    },
    "../components/platform-notice-banner": { PlatformNoticeBanner: NullLeaf },
    "@/components/dispatch-auto-refresh": { DispatchAutoRefresh: NullLeaf },
    "@/components/google-map-base-layer": { GoogleMapBaseLayer: NullLeaf },
    "./forwarded-order-board": { ForwardedOrderBoard: NullLeaf },
    "./globals.css": {},
  };

  function resolveLocalFile(baseDir: string, request: string): string {
    const candidateBase = resolve(baseDir, request);
    for (const ext of ["", ".ts", ".tsx"]) {
      const candidate = `${candidateBase}${ext}`;
      if (existsSync(candidate)) {
        return candidate;
      }
    }
    throw new Error(`Cannot resolve local module "${request}" in "${baseDir}"`);
  }

  function evaluate(filePath: string): Record<string, unknown> {
    const existing = cache.get(filePath);
    if (existing) {
      return existing;
    }

    const transpiled = ts.transpileModule(readFileSync(filePath, "utf8"), {
      fileName: filePath,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    }).outputText;

    const mod = { exports: {} as Record<string, unknown> };
    cache.set(filePath, mod.exports);

    const customRequire = (id: string): unknown => {
      if (id in moduleTable) {
        return moduleTable[id];
      }
      if (id.startsWith("./") || id.startsWith("../")) {
        return evaluate(resolveLocalFile(dirname(filePath), id));
      }
      throw new Error(`Unexpected module import in ${filePath}: ${id}`);
    };

    new Function("require", "module", "exports", transpiled)(
      customRequire,
      mod,
      mod.exports,
    );
    cache.set(filePath, mod.exports);
    return mod.exports;
  }

  return evaluate(entryPath) as T;
}

function findElementByType(
  node: React.ReactNode,
  targetType: unknown,
): React.ReactElement | null {
  if (!node) {
    return null;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findElementByType(item, targetType);
      if (found) {
        return found;
      }
    }
    return null;
  }
  if (!React.isValidElement(node)) {
    return null;
  }
  if (node.type === targetType) {
    return node;
  }
  const props = node.props as { children?: React.ReactNode };
  return findElementByType(props.children, targetType);
}

function extractLayoutRender(tree: React.ReactElement): CapturedLayoutRender {
  const shellEl = findElementByType(tree, OpsShellStub);
  const assistantEl = findElementByType(tree, OpsAssistantContextProviderStub);
  const nav =
    ((shellEl?.props as { nav?: CapturedNavItem[] } | undefined)?.nav as
      | CapturedNavItem[]
      | undefined) ?? [];
  const assistantIdentity =
    ((
      assistantEl?.props as { identity?: CapturedAssistantIdentity } | undefined
    )?.identity as CapturedAssistantIdentity | undefined) ?? null;
  return { nav, assistantIdentity };
}

function hasApprovalQueueEntry(nav: CapturedNavItem[]): boolean {
  return nav.some(
    (item) =>
      item.key === "approval-requests" || item.href === "/approval-requests",
  );
}

type IdentityCallRecord = {
  path: string;
  status: number;
  limit: number | null;
  retryAfter: number | null;
  atMs: number;
};

type IdentityFixture = {
  repository: IdentityRepoInstance;
  jwt: JwtServiceInstance;
  storage: StorageInstance;
  identityCalls: IdentityCallRecord[];
  dispatchIdentityHttp: (
    path: "/api/identity/context" | "/api/auth/session",
    headers: Record<string, string>,
  ) => Promise<{
    status: number;
    headers: Record<string, number>;
    body: Record<string, unknown>;
  }>;
  createOpsAccount: (opts: {
    principalId: string;
    email: string;
    subject: string;
    roles: string[];
    tenantId?: string | null;
  }) => Promise<{
    principalId: string;
    membershipId: string;
    token: string;
    sessionId: string;
  }>;
  installFetchTransport: (options?: {
    overrideIdentityHeaders?: Record<string, string>;
    overrideIdentityResponse?: (
      path: string,
    ) => { status: number; body: Record<string, unknown> } | null;
  }) => void;
};

const TEST_JWT_SECRET = "ops-identity-throttle-unit-only-signing-secret";
const TEST_JWT_ISSUER = "https://auth.ops-throttle-unit.internal";
const TEST_JWT_AUDIENCE = "https://api.ops-throttle-unit.internal";
const TEST_IAP_SECRET = "ops-identity-throttle-iap-unit-only-secret";
const TEST_IAP_AUDIENCE = "/projects/123/apps/drts-ops-unit";
const TEST_API_URL = "http://api.ops-throttle.test";

describe("DEV-FIX-00FACEFE96E51128 ops identity read throttle", () => {
  const stores = new Set<StorageInstance>();
  let RootLayout: OpsRootLayoutFn;
  let DispatchPage: OpsDispatchPageFn;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T12:00:00.000Z"));
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("DRTS_ENV", "development");
    vi.stubEnv("DRTS_API_URL", TEST_API_URL);
    vi.stubEnv("STRICT_IAP_MODE", "false");
    vi.stubEnv("CONTROL_PLANE_IAP_ENABLED", "false");
    vi.stubEnv("JWT_KEY_RING_JSON", "");
    vi.stubEnv("JWT_SECRET", TEST_JWT_SECRET);
    vi.stubEnv("JWT_ISSUER", TEST_JWT_ISSUER);
    vi.stubEnv("JWT_AUDIENCE", TEST_JWT_AUDIENCE);
    navState.requestHeaders = {};
    navState.locale = "en";

    const layoutMod = loadOpsModule<{ default: OpsRootLayoutFn }>(
      "app/layout.tsx",
    );
    const dispatchMod = loadOpsModule<{ default: OpsDispatchPageFn }>(
      "app/dispatch/page.tsx",
    );
    RootLayout = layoutMod.default;
    DispatchPage = dispatchMod.default;
  });

  afterEach(() => {
    stores.forEach((store) => store.onApplicationShutdown());
    stores.clear();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function createHarness(): Promise<IdentityFixture> {
    const repository = new IdentityRepository();
    await repository.onModuleInit();

    const jwt = new JwtAuthService(repository);
    const iapAdapter = new IAPSubjectAdapter(repository);
    const identityController = new IdentityController(repository);
    const authController = new AuthController(jwt, {} as never, {} as never);
    const authGuard = new BootstrapAuthGuard(
      new Reflector(),
      jwt,
      undefined,
      undefined,
      iapAdapter,
    );
    const storage = new KeyScopedThrottlerStorage();
    stores.add(storage);
    const throttlerGuard = new BootstrapThrottlerGuard(
      [...GLOBAL_RATE_LIMIT],
      storage,
      new Reflector(),
    );
    await throttlerGuard.onModuleInit?.();

    const identityCalls: IdentityCallRecord[] = [];

    const createOpsAccount: IdentityFixture["createOpsAccount"] = async ({
      principalId,
      email,
      subject,
      roles,
      tenantId = null,
    }) => {
      const now = new Date().toISOString();
      const membershipId = `mem:${principalId}`;
      await repository.ensurePrincipalRecord({
        principalId,
        sourceRef: `unit:${principalId}`,
        issuer: "google_iap",
        subject,
        email,
        emailVerified: true,
        displayName: email,
        status: "active",
        metadata: {},
        createdAt: now,
        updatedAt: now,
      });
      await repository.ensureMembershipRecord({
        membershipId,
        sourceRef: `unit:${membershipId}`,
        principalId,
        realm: "ops",
        tenantId,
        status: "active",
        metadata: {},
        createdAt: now,
        updatedAt: now,
      });
      for (const roleCode of roles) {
        await repository.ensureRoleBindingRecord({
          roleBindingId: `rb:${membershipId}:${roleCode}`,
          sourceRef: `unit:rb:${membershipId}:${roleCode}`,
          membershipId,
          roleCode,
          scopeCode: null,
          validFrom: now,
          validTo: null,
          grantedByPrincipalId: null,
          metadata: {},
          createdAt: now,
          updatedAt: now,
        });
      }

      const issued = await jwt.issueSessionToken(
        {
          authMode: "jwt_bearer",
          actorType: "ops_user",
          actorId: principalId,
          principalId,
          membershipId,
          realm: "ops",
          tenantId,
          roles,
          roleFamilies: ["ops"],
          scopes: [...contracts.getIamActorScopePreset("ops_user")],
        },
        {
          ensurePrincipal: false,
          tokenVersion: Date.parse(now),
          expiresIn: "8h",
          amr: [],
          acr: "aal1",
        },
      );
      expect((await repository.getSession(issued.sessionId))?.status).toBe(
        "active",
      );
      return {
        principalId,
        membershipId,
        token: issued.token,
        sessionId: issued.sessionId,
      };
    };

    const dispatchIdentityHttp: IdentityFixture["dispatchIdentityHttp"] =
      async (path, incomingHeaders) => {
        const lowerHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(incomingHeaders)) {
          lowerHeaders[k.toLowerCase()] = v;
        }
        const request: {
          method: string;
          originalUrl: string;
          ip: string;
          headers: Record<string, string>;
          identity?: Record<string, unknown>;
        } = {
          method: "GET",
          originalUrl: path,
          ip: "192.0.2.25",
          headers: lowerHeaders,
        };
        const responseHeaders: Record<string, number> = {};
        const isContext = path === "/api/identity/context";
        const executionContext = {
          getClass: () => (isContext ? IdentityController : AuthController),
          getHandler: () =>
            isContext
              ? IdentityController.prototype.getContext
              : AuthController.prototype.getAuthSession,
          switchToHttp: () => ({
            getRequest: () => request,
            getResponse: () => ({
              header: (name: string, value: number) => {
                responseHeaders[name] = value;
              },
            }),
          }),
        };

        let status = 200;
        let body: Record<string, unknown>;
        try {
          await authGuard.canActivate(executionContext);
          await throttlerGuard.canActivate(executionContext);
          const envelope = isContext
            ? identityController.getContext(
                request.identity ?? {},
                lowerHeaders["x-request-id"],
              )
            : authController.getAuthSession(
                request.identity ?? null,
                lowerHeaders["x-request-id"],
              );
          body = envelope as unknown as Record<string, unknown>;
        } catch (error) {
          if (
            error instanceof Error &&
            "getStatus" in error &&
            typeof error.getStatus === "function"
          ) {
            status = error.getStatus() as number;
            const errResp =
              "getResponse" in error && typeof error.getResponse === "function"
                ? (error.getResponse() as Record<string, unknown>)
                : { error: { message: error.message } };
            body = errResp;
          } else {
            throw error;
          }
        }

        const limitHeader = responseHeaders["X-RateLimit-Limit"];
        const retryAfterHeader = responseHeaders["Retry-After"];
        identityCalls.push({
          path,
          status,
          limit: typeof limitHeader === "number" ? limitHeader : null,
          retryAfter:
            typeof retryAfterHeader === "number" ? retryAfterHeader : null,
          atMs: Date.now(),
        });

        return { status, headers: responseHeaders, body };
      };

    const installFetchTransport: IdentityFixture["installFetchTransport"] = (
      options,
    ) => {
      const fetchMock = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url,
          );
          const rawHeaders = new Headers(init?.headers);
          const headersObj: Record<string, string> = {};
          rawHeaders.forEach((value, key) => {
            headersObj[key] = value;
          });

          if (
            url.pathname === "/api/identity/context" ||
            url.pathname === "/api/auth/session"
          ) {
            const override = options?.overrideIdentityResponse?.(url.pathname);
            if (override) {
              identityCalls.push({
                path: url.pathname,
                status: override.status,
                limit: null,
                retryAfter: null,
                atMs: Date.now(),
              });
              return new Response(JSON.stringify(override.body), {
                status: override.status,
                headers: { "content-type": "application/json" },
              });
            }
            const res = await dispatchIdentityHttp(
              url.pathname,
              options?.overrideIdentityHeaders ?? headersObj,
            );
            const resHeaders = new Headers({
              "content-type": "application/json",
            });
            for (const [k, v] of Object.entries(res.headers)) {
              resHeaders.set(k, String(v));
            }
            return new Response(JSON.stringify(res.body), {
              status: res.status,
              headers: resHeaders,
            });
          }

          if (url.pathname === "/api/health" || url.pathname === "/health") {
            return new Response(
              JSON.stringify({
                service: "api",
                status: "healthy",
                timestamp: new Date().toISOString(),
              }),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            );
          }

          return new Response(
            JSON.stringify({
              data: { items: [] },
              meta: { requestId: "unit", timestamp: new Date().toISOString() },
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        },
      );
      vi.stubGlobal("fetch", fetchMock);
    };

    return {
      repository,
      jwt,
      storage,
      identityCalls,
      dispatchIdentityHttp,
      createOpsAccount,
      installFetchTransport,
    };
  }

  it("keeps identity/context at 30/min and auth/session at 180/min", () => {
    expect(
      getReflectMetadata(
        THROTTLE_CONSTANTS.THROTTLER_LIMIT + "default",
        IdentityController.prototype.getContext,
      ),
    ).toBe(OPEN_ROUTE_RATE_LIMIT.default.limit);
    expect(OPEN_ROUTE_RATE_LIMIT.default.limit).toBe(30);
    expect(
      getReflectMetadata(
        THROTTLE_CONSTANTS.THROTTLER_TTL + "default",
        IdentityController.prototype.getContext,
      ),
    ).toBe(OPEN_ROUTE_RATE_LIMIT.default.ttl);

    expect(
      getReflectMetadata(
        THROTTLE_CONSTANTS.THROTTLER_LIMIT + "default",
        AuthController.prototype.getAuthSession,
      ),
    ).toBe(READ_HEAVY_RATE_LIMIT.default.limit);
    expect(READ_HEAVY_RATE_LIMIT.default.limit).toBe(180);
    expect(
      getReflectMetadata(
        THROTTLE_CONSTANTS.THROTTLER_TTL + "default",
        AuthController.prototype.getAuthSession,
      ),
    ).toBe(READ_HEAVY_RATE_LIMIT.default.ttl);
  });

  it("verifies auth/session vs identity/context roles across Ops server-side auth modes (including IAP route divergence)", async () => {
    const f = await createHarness();

    // 1. Bootstrap headers mode (no JWT_SECRET, no IAP)
    const bootstrapAuth = await controlPlaneAuth.issueControlPlaneRequestAuth({
      actorType: "ops_user",
      defaultEmail: "ops-bootstrap@platform.drts",
      strictIapMode: false,
      iapEnabled: false,
    });
    const bootstrapCtx = await f.dispatchIdentityHttp(
      "/api/identity/context",
      bootstrapAuth.headers,
    );
    const bootstrapSession = await f.dispatchIdentityHttp(
      "/api/auth/session",
      bootstrapAuth.headers,
    );
    expect(bootstrapCtx.status).toBe(200);
    expect(bootstrapSession.status).toBe(200);
    expect(
      (bootstrapSession.body.data as { identity: { roles: string[] } }).identity
        .roles,
    ).toEqual((bootstrapCtx.body.data as { roles: string[] }).roles);

    // 2. Control-plane proxy JWT mode (JWT_SECRET set, no IAP)
    const proxyAuth = await controlPlaneAuth.issueControlPlaneRequestAuth({
      actorType: "ops_user",
      defaultEmail: "ops-proxy@platform.drts",
      strictIapMode: false,
      iapEnabled: false,
      jwtSecret: TEST_JWT_SECRET,
      jwtIssuer: TEST_JWT_ISSUER,
      jwtAudience: TEST_JWT_AUDIENCE,
    });
    const proxyCtx = await f.dispatchIdentityHttp(
      "/api/identity/context",
      proxyAuth.headers,
    );
    const proxySession = await f.dispatchIdentityHttp(
      "/api/auth/session",
      proxyAuth.headers,
    );
    expect(proxyCtx.status).toBe(200);
    expect(proxySession.status).toBe(200);
    expect(
      (proxySession.body.data as { identity: { roles: string[] } }).identity
        .roles,
    ).toEqual((proxyCtx.body.data as { roles: string[] }).roles);

    // 3. Durable Ops session JWT mode (with ops_manager role binding)
    const manager = await f.createOpsAccount({
      principalId: "ops-manager-modes",
      email: "manager@platform.drts",
      subject: "sub-ops-manager-modes",
      roles: ["ops_user", "ops_manager"],
    });
    const sessionHeaders = {
      authorization: `Bearer ${manager.token}`,
    };
    const durableCtx = await f.dispatchIdentityHttp(
      "/api/identity/context",
      sessionHeaders,
    );
    const durableSession = await f.dispatchIdentityHttp(
      "/api/auth/session",
      sessionHeaders,
    );
    expect(durableCtx.status).toBe(200);
    expect(durableSession.status).toBe(200);
    expect(
      (durableSession.body.data as { identity: { roles: string[] } }).identity
        .roles,
    ).toEqual((durableCtx.body.data as { roles: string[] }).roles);
    expect(
      (durableSession.body.data as { identity: { roles: string[] } }).identity
        .roles,
    ).toContain("ops_manager");

    // 4. Verified IAP assertion mode (resolves persisted DB roles via IAPSubjectAdapter)
    vi.stubEnv("STRICT_IAP_MODE", "true");
    vi.stubEnv("CONTROL_PLANE_IAP_ENABLED", "true");
    vi.stubEnv("IAP_JWT_SECRET_OR_PUBLIC_KEY", TEST_IAP_SECRET);
    vi.stubEnv("IAP_EXPECTED_AUDIENCE", TEST_IAP_AUDIENCE);
    const iapAssertion = controlPlaneAuth.signTestIapJwtAssertion(
      {
        sub: "sub-ops-manager-modes",
        email: "manager@platform.drts",
        aud: TEST_IAP_AUDIENCE,
      },
      TEST_IAP_SECRET,
      { expiresIn: "15m" },
    );
    const iapAuth = await controlPlaneAuth.issueControlPlaneRequestAuth({
      actorType: "ops_user",
      headers: { "x-goog-iap-jwt-assertion": iapAssertion },
      strictIapMode: true,
      iapEnabled: true,
      iapJwtSecretOrPublicKey: TEST_IAP_SECRET,
      expectedIapAudience: TEST_IAP_AUDIENCE,
      jwtSecret: TEST_JWT_SECRET,
      jwtIssuer: TEST_JWT_ISSUER,
      jwtAudience: TEST_JWT_AUDIENCE,
    });
    const iapCtx = await f.dispatchIdentityHttp(
      "/api/identity/context",
      iapAuth.headers,
    );
    const iapSession = await f.dispatchIdentityHttp(
      "/api/auth/session",
      iapAuth.headers,
    );
    expect(iapCtx.status).toBe(200);
    expect(iapSession.status).toBe(200);
    const iapCtxRoles = (iapCtx.body.data as { roles: string[] }).roles;
    const iapSessionIdentity = (
      iapSession.body.data as {
        identity: { roles: string[]; realm: string; actorType: string };
      }
    ).identity;
    // OpenRoute /api/identity/context bypasses IAPSubjectAdapter and returns proxy placeholder roles only.
    expect(iapCtxRoles).toEqual(["ops_user"]);
    expect(iapCtxRoles).not.toContain("ops_manager");
    // Authenticated /api/auth/session runs IAPSubjectAdapter and returns persisted DB effectiveRoles.
    expect(iapSessionIdentity.roles).toContain("ops_manager");
    expect(iapSessionIdentity.roles).not.toEqual(iapCtxRoles);
    expect(iapSessionIdentity.realm).toBe("ops");

    // 5. Strict IAP with both platform and ops memberships
    const dualAccount = await f.createOpsAccount({
      principalId: "ops-dual-realm",
      email: "dual-realm@platform.drts",
      subject: "sub-dual-realm",
      roles: ["ops_user", "ops_manager"],
    });
    const now = new Date().toISOString();
    await f.repository.ensureMembershipRecord({
      membershipId: "mem:plat-dual-realm",
      sourceRef: "unit:plat-dual-realm",
      principalId: dualAccount.principalId,
      realm: "platform",
      tenantId: null,
      status: "active",
      metadata: {},
      createdAt: now,
      updatedAt: now,
    });
    await f.repository.ensureRoleBindingRecord({
      roleBindingId: "rb:plat-dual-realm:platform_admin",
      sourceRef: "unit:rb:plat-dual-realm:platform_admin",
      membershipId: "mem:plat-dual-realm",
      roleCode: "platform_admin",
      scopeCode: null,
      validFrom: now,
      validTo: null,
      grantedByPrincipalId: null,
      metadata: {},
      createdAt: now,
      updatedAt: now,
    });
    const dualIapAssertion = controlPlaneAuth.signTestIapJwtAssertion(
      {
        sub: "sub-dual-realm",
        email: "dual-realm@platform.drts",
        aud: TEST_IAP_AUDIENCE,
      },
      TEST_IAP_SECRET,
      { expiresIn: "15m" },
    );
    const dualIapAuth = await controlPlaneAuth.issueControlPlaneRequestAuth({
      actorType: "ops_user",
      headers: { "x-goog-iap-jwt-assertion": dualIapAssertion },
      strictIapMode: true,
      iapEnabled: true,
      iapJwtSecretOrPublicKey: TEST_IAP_SECRET,
      expectedIapAudience: TEST_IAP_AUDIENCE,
      jwtSecret: TEST_JWT_SECRET,
      jwtIssuer: TEST_JWT_ISSUER,
      jwtAudience: TEST_JWT_AUDIENCE,
    });
    const dualCtx = await f.dispatchIdentityHttp(
      "/api/identity/context",
      dualIapAuth.headers,
    );
    const dualSession = await f.dispatchIdentityHttp(
      "/api/auth/session",
      dualIapAuth.headers,
    );
    expect(dualCtx.status).toBe(200);
    expect(dualCtx.body.data).toMatchObject({
      realm: "ops",
      roles: ["ops_user"],
    });
    expect(dualSession.status).toBe(200);
    expect(
      (
        dualSession.body.data as {
          identity: { actorType: string; realm: string; roles: string[] };
        }
      ).identity,
    ).toMatchObject({
      actorType: "platform_admin",
      realm: "platform",
      roles: ["platform_admin"],
    });
    navState.requestHeaders = {
      "x-goog-iap-jwt-assertion": dualIapAssertion,
    };
    f.installFetchTransport();
    const dualRender = extractLayoutRender(
      await RootLayout({ children: null }),
    );
    expect(hasApprovalQueueEntry(dualRender.nav)).toBe(false);
    expect(dualRender.assistantIdentity).toEqual({
      actorType: "platform_admin",
      realm: "platform",
      env: "development",
    });
  });

  it("reads identity once per layout render via auth/session and shares it with nav and assistant", async () => {
    const f = await createHarness();
    const manager = await f.createOpsAccount({
      principalId: "ops-layout-single",
      email: "layout-single@platform.drts",
      subject: "sub-layout-single",
      roles: ["ops_user", "ops_manager"],
      tenantId: "tenant-ops-shared",
    });
    vi.stubEnv("STRICT_IAP_MODE", "true");
    vi.stubEnv("CONTROL_PLANE_IAP_ENABLED", "true");
    vi.stubEnv("IAP_JWT_SECRET_OR_PUBLIC_KEY", TEST_IAP_SECRET);
    vi.stubEnv("IAP_EXPECTED_AUDIENCE", TEST_IAP_AUDIENCE);
    navState.requestHeaders = {
      "x-goog-iap-jwt-assertion": controlPlaneAuth.signTestIapJwtAssertion(
        {
          sub: "sub-layout-single",
          email: "layout-single@platform.drts",
          aud: TEST_IAP_AUDIENCE,
        },
        TEST_IAP_SECRET,
        { expiresIn: "15m" },
      ),
    };
    f.installFetchTransport();

    const tree = await RootLayout({ children: null });
    const { nav, assistantIdentity } = extractLayoutRender(tree);

    expect(f.identityCalls).toHaveLength(1);
    expect(f.identityCalls[0]).toMatchObject({
      path: "/api/auth/session",
      status: 200,
    });
    expect(
      f.identityCalls.filter((call) => call.path === "/api/identity/context"),
    ).toHaveLength(0);
    expect(hasApprovalQueueEntry(nav)).toBe(true);
    expect(assistantIdentity).toEqual({
      actorType: "ops_user",
      realm: "ops",
      env: "development",
    });
    expect(manager.principalId).toBe("ops-layout-single");
  });

  it("passes non-default identity fields (including tenantId) from auth/session to OpsAssistantContextProvider in RootLayout", async () => {
    const f = await createHarness();
    const manager = await f.createOpsAccount({
      principalId: "ops-layout-tenant",
      email: "layout-tenant@platform.drts",
      subject: "sub-layout-tenant",
      roles: ["ops_user", "ops_manager"],
      tenantId: "tenant-ops-shared",
    });
    f.installFetchTransport({
      overrideIdentityHeaders: {
        authorization: `Bearer ${manager.token}`,
      },
    });

    const tree = await RootLayout({ children: null });
    const { nav, assistantIdentity } = extractLayoutRender(tree);

    expect(f.identityCalls).toHaveLength(1);
    expect(f.identityCalls[0]).toMatchObject({
      path: "/api/auth/session",
      status: 200,
    });
    expect(
      f.identityCalls.filter((call) => call.path === "/api/identity/context"),
    ).toHaveLength(0);
    expect(hasApprovalQueueEntry(nav)).toBe(true);
    expect(assistantIdentity?.tenant).toBe("tenant-ops-shared");
    expect(assistantIdentity).toEqual({
      actorType: "ops_user",
      realm: "ops",
      tenant: "tenant-ops-shared",
      env: "development",
    });
  });

  it("keeps approval queue visible across 2 /dispatch pages for 1 minute when HTTP context returns ops_manager (entry visible before 429 and dropped after 429 on baseline)", async () => {
    const f = await createHarness();
    const manager = await f.createOpsAccount({
      principalId: "ops-two-tabs-session",
      email: "two-tabs-session@platform.drts",
      subject: "sub-two-tabs-session",
      roles: ["ops_user", "ops_manager"],
      tenantId: "tenant-ops-2tab",
    });
    f.installFetchTransport({
      overrideIdentityHeaders: {
        authorization: `Bearer ${manager.token}`,
      },
    });

    const tickSummaries: Array<{
      tick: number;
      tab: number;
      elapsedSec: number;
      hasApproval: boolean;
      statuses: number[];
    }> = [];
    for (let tick = 0; tick < 12; tick += 1) {
      for (let tab = 0; tab < 2; tab += 1) {
        const beforeCount = f.identityCalls.length;
        const [layoutTree] = await Promise.all([
          RootLayout({ children: null }),
          DispatchPage({ searchParams: Promise.resolve({}) }),
        ]);
        const { nav } = extractLayoutRender(layoutTree);
        const statuses = f.identityCalls
          .slice(beforeCount)
          .map((call) => call.status);
        tickSummaries.push({
          tick,
          tab,
          elapsedSec: tick * 5,
          hasApproval: hasApprovalQueueEntry(nav),
          statuses,
        });
      }
      if (tick < 11) {
        await vi.advanceTimersByTimeAsync(5_000);
      }
    }

    const before429 = tickSummaries.filter((s) =>
      s.statuses.every((status) => status === 200),
    );
    const after429 = tickSummaries.filter((s) =>
      s.statuses.some((status) => status === 429),
    );
    const visibleBefore429 = before429.filter((s) => s.hasApproval).length;
    const visibleAfter429 = after429.filter((s) => s.hasApproval).length;
    expect(before429.length).toBeGreaterThan(0);
    expect(
      visibleBefore429,
      `expected approval entry visible on all ${before429.length} renders before 429, got ${visibleBefore429}/${before429.length}`,
    ).toBe(before429.length);

    const first429Index = f.identityCalls.findIndex(
      (call) => call.status === 429,
    );
    const first429 = first429Index >= 0 ? f.identityCalls[first429Index] : null;
    const count429 = f.identityCalls.filter(
      (call) => call.status === 429,
    ).length;
    const missingApproval = tickSummaries.filter((s) => !s.hasApproval).length;
    expect(
      count429,
      `expected 0 HTTP 429 responses in 1 minute, got ${count429}/${f.identityCalls.length} (first429 at call #${first429Index + 1}, path=${first429?.path}, retryAfter=${first429?.retryAfter}, elapsedMs=${first429 ? first429.atMs - Date.parse("2026-12-25T12:00:00.000Z") : null}, visibleBefore429=${visibleBefore429}/${before429.length}, visibleAfter429=${visibleAfter429}/${after429.length}, missingApprovalRenders=${missingApproval}/${tickSummaries.length})`,
    ).toBe(0);
    expect(
      missingApproval,
      `expected /approval-requests on all ${tickSummaries.length} renders, missing on ${missingApproval}`,
    ).toBe(0);
    expect(
      f.identityCalls.every(
        (call) => call.path === "/api/auth/session" && call.status === 200,
      ),
    ).toBe(true);
    expect(f.identityCalls).toHaveLength(48);
  }, 15_000);

  it("keeps approval queue visible when 2 /dispatch pages refresh every 5s for 1 minute", async () => {
    const f = await createHarness();
    await f.createOpsAccount({
      principalId: "ops-two-tabs",
      email: "two-tabs@platform.drts",
      subject: "sub-two-tabs",
      roles: ["ops_user", "ops_manager"],
    });
    vi.stubEnv("STRICT_IAP_MODE", "true");
    vi.stubEnv("CONTROL_PLANE_IAP_ENABLED", "true");
    vi.stubEnv("IAP_JWT_SECRET_OR_PUBLIC_KEY", TEST_IAP_SECRET);
    vi.stubEnv("IAP_EXPECTED_AUDIENCE", TEST_IAP_AUDIENCE);
    navState.requestHeaders = {
      "x-goog-iap-jwt-assertion": controlPlaneAuth.signTestIapJwtAssertion(
        {
          sub: "sub-two-tabs",
          email: "two-tabs@platform.drts",
          aud: TEST_IAP_AUDIENCE,
        },
        TEST_IAP_SECRET,
        { expiresIn: "1h" },
      ),
    };
    f.installFetchTransport();

    const tickSummaries: Array<{
      tick: number;
      tab: number;
      hasApproval: boolean;
      newStatuses: number[];
    }> = [];
    for (let tick = 0; tick < 12; tick += 1) {
      for (let tab = 0; tab < 2; tab += 1) {
        const beforeCount = f.identityCalls.length;
        const [layoutTree] = await Promise.all([
          RootLayout({ children: null }),
          DispatchPage({ searchParams: Promise.resolve({}) }),
        ]);
        const { nav } = extractLayoutRender(layoutTree);
        const newStatuses = f.identityCalls
          .slice(beforeCount)
          .map((call) => call.status);
        tickSummaries.push({
          tick,
          tab,
          hasApproval: hasApprovalQueueEntry(nav),
          newStatuses,
        });
      }
      if (tick < 11) {
        await vi.advanceTimersByTimeAsync(5_000);
      }
    }

    const first429Index = f.identityCalls.findIndex(
      (call) => call.status === 429,
    );
    const first429 = first429Index >= 0 ? f.identityCalls[first429Index] : null;
    const count429 = f.identityCalls.filter(
      (call) => call.status === 429,
    ).length;
    const missingApproval = tickSummaries.filter((s) => !s.hasApproval).length;
    expect(
      count429,
      `expected 0 HTTP 429 responses in 1 minute, got ${count429}/${f.identityCalls.length} (first429 at call #${first429Index + 1}, path=${first429?.path}, retryAfter=${first429?.retryAfter}, elapsedMs=${first429 ? first429.atMs - Date.parse("2026-12-25T12:00:00.000Z") : null}, missingApprovalRenders=${missingApproval}/${tickSummaries.length})`,
    ).toBe(0);
    expect(
      missingApproval,
      `expected /approval-requests on all ${tickSummaries.length} renders, missing on ${missingApproval}`,
    ).toBe(0);

    expect(
      f.identityCalls.every((call) => call.path === "/api/auth/session"),
    ).toBe(true);
    expect(f.identityCalls).toHaveLength(48);
  }, 15_000);

  it("still enforces 30/min + 5-min block on public GET /api/identity/context and drops approval queue on 429", async () => {
    const f = await createHarness();
    const manager = await f.createOpsAccount({
      principalId: "ops-ctx-throttle",
      email: "ctx-throttle@platform.drts",
      subject: "sub-ctx-throttle",
      roles: ["ops_user", "ops_manager"],
    });
    const headers = { authorization: `Bearer ${manager.token}` };

    const observed: Array<{
      read: number;
      status: number;
      retryAfter: number | null;
      hasApproval: boolean;
    }> = [];
    for (let read = 1; read <= 31; read += 1) {
      const res = await f.dispatchIdentityHttp(
        "/api/identity/context",
        headers,
      );
      const roles =
        res.status === 200
          ? ((res.body.data as { roles?: string[] } | undefined)?.roles ?? [])
          : [];
      const nav = opsShellNavLib.buildOpsShellNav("en", roles);
      observed.push({
        read,
        status: res.status,
        retryAfter: res.headers["Retry-After"] ?? null,
        hasApproval: hasApprovalQueueEntry(nav),
      });
    }

    expect(
      observed.slice(0, 30).every((r) => r.status === 200 && r.hasApproval),
    ).toBe(true);
    expect(observed[30]).toMatchObject({
      read: 31,
      status: 429,
      retryAfter: 300,
      hasApproval: false,
    });
  });

  it("keeps all identity reads 200 and approval queue visible across 6 /dispatch pages for 5 minutes", async () => {
    const f = await createHarness();
    await f.createOpsAccount({
      principalId: "ops-six-tabs",
      email: "six-tabs@platform.drts",
      subject: "sub-six-tabs",
      roles: ["ops_user", "ops_manager"],
    });
    vi.stubEnv("STRICT_IAP_MODE", "true");
    vi.stubEnv("CONTROL_PLANE_IAP_ENABLED", "true");
    vi.stubEnv("IAP_JWT_SECRET_OR_PUBLIC_KEY", TEST_IAP_SECRET);
    vi.stubEnv("IAP_EXPECTED_AUDIENCE", TEST_IAP_AUDIENCE);
    navState.requestHeaders = {
      "x-goog-iap-jwt-assertion": controlPlaneAuth.signTestIapJwtAssertion(
        {
          sub: "sub-six-tabs",
          email: "six-tabs@platform.drts",
          aud: TEST_IAP_AUDIENCE,
        },
        TEST_IAP_SECRET,
        { expiresIn: "1h" },
      ),
    };
    f.installFetchTransport();

    const totalTicks = 61; // t=0s .. t=300s every 5s
    for (let tick = 0; tick < totalTicks; tick += 1) {
      const results = await Promise.all(
        Array.from({ length: 6 }, async () => {
          const [layoutTree] = await Promise.all([
            RootLayout({ children: null }),
            DispatchPage({ searchParams: Promise.resolve({}) }),
          ]);
          return extractLayoutRender(layoutTree);
        }),
      );
      for (let tab = 0; tab < results.length; tab += 1) {
        expect(
          hasApprovalQueueEntry(results[tab]!.nav),
          `tick ${tick} (t=${tick * 5}s) tab ${tab} lost /approval-requests`,
        ).toBe(true);
      }
      if (tick < totalTicks - 1) {
        await vi.advanceTimersByTimeAsync(5_000);
      }
    }

    expect(f.identityCalls).toHaveLength(totalTicks * 6 * 2);
    expect(f.identityCalls.every((call) => call.status === 200)).toBe(true);
    expect(
      f.identityCalls.every((call) => call.path === "/api/auth/session"),
    ).toBe(true);
    expect(f.identityCalls.filter((call) => call.status === 429)).toHaveLength(
      0,
    );
  }, 30_000);

  it("hides approval queue for non-approval roles and when identity read fails", async () => {
    const f = await createHarness();
    await f.createOpsAccount({
      principalId: "ops-no-approval",
      email: "dispatcher-only@platform.drts",
      subject: "sub-dispatcher-only",
      roles: ["ops_user", "ops_dispatcher"],
    });
    vi.stubEnv("STRICT_IAP_MODE", "true");
    vi.stubEnv("CONTROL_PLANE_IAP_ENABLED", "true");
    vi.stubEnv("IAP_JWT_SECRET_OR_PUBLIC_KEY", TEST_IAP_SECRET);
    vi.stubEnv("IAP_EXPECTED_AUDIENCE", TEST_IAP_AUDIENCE);
    navState.requestHeaders = {
      "x-goog-iap-jwt-assertion": controlPlaneAuth.signTestIapJwtAssertion(
        {
          sub: "sub-dispatcher-only",
          email: "dispatcher-only@platform.drts",
          aud: TEST_IAP_AUDIENCE,
        },
        TEST_IAP_SECRET,
        { expiresIn: "15m" },
      ),
    };
    f.installFetchTransport();

    const noApprovalTree = await RootLayout({ children: null });
    expect(hasApprovalQueueEntry(extractLayoutRender(noApprovalTree).nav)).toBe(
      false,
    );

    // Now simulate an identity read failure (500)
    f.installFetchTransport({
      overrideIdentityResponse: () => ({
        status: 500,
        body: { error: { code: "INTERNAL", message: "boom" } },
      }),
    });
    const failedTree = await RootLayout({ children: null });
    const failedRender = extractLayoutRender(failedTree);
    expect(hasApprovalQueueEntry(failedRender.nav)).toBe(false);
    expect(failedRender.assistantIdentity).toEqual({
      actorType: "ops_user",
      realm: "ops",
      env: "development",
    });
  });

  it("preserves safe fallback without foreign identity or default approval roles when unauthenticated or revoked", async () => {
    const f = await createHarness();

    // Create another user that must NEVER leak when unauthenticated/revoked
    const otherUser = await f.createOpsAccount({
      principalId: "ops-other-manager",
      email: "other-manager@platform.drts",
      subject: "sub-other-manager",
      roles: ["ops_user", "ops_manager"],
      tenantId: "tenant-secret",
    });

    // 1. Unauthenticated (no bearer / no bootstrap headers)
    const unauthSession = await f.dispatchIdentityHttp("/api/auth/session", {});
    expect(unauthSession.status).toBe(401);

    vi.stubEnv("STRICT_IAP_MODE", "true");
    vi.stubEnv("CONTROL_PLANE_IAP_ENABLED", "true");
    vi.stubEnv("IAP_JWT_SECRET_OR_PUBLIC_KEY", TEST_IAP_SECRET);
    vi.stubEnv("IAP_EXPECTED_AUDIENCE", TEST_IAP_AUDIENCE);
    f.installFetchTransport({
      overrideIdentityResponse: () => ({
        status: 401,
        body: {
          error: {
            code: "AUTHENTICATION_REQUIRED",
            message: "Active session required.",
          },
        },
      }),
    });
    // Use real IAP header only to satisfy getServerOpsClient() transport construction;
    // the session endpoint responds 401 representing unauthenticated/expired state.
    navState.requestHeaders = {
      "x-goog-iap-jwt-assertion": controlPlaneAuth.signTestIapJwtAssertion(
        {
          sub: "sub-unauth-probe",
          email: "unauth-probe@platform.drts",
          aud: TEST_IAP_AUDIENCE,
        },
        TEST_IAP_SECRET,
        { expiresIn: "15m" },
      ),
    };

    const [unauthLayout, unauthDispatch] = await Promise.all([
      RootLayout({ children: null }),
      DispatchPage({ searchParams: Promise.resolve({}) }),
    ]);
    const unauthRender = extractLayoutRender(unauthLayout);
    expect(hasApprovalQueueEntry(unauthRender.nav)).toBe(false);
    expect(unauthRender.assistantIdentity).toEqual({
      actorType: "ops_user",
      realm: "ops",
      env: "development",
    });
    expect(unauthRender.assistantIdentity?.tenant).toBeUndefined();
    expect(JSON.stringify(unauthRender)).not.toContain("tenant-secret");
    expect(unauthDispatch).toBeTruthy();

    // 2. Revoked durable session -> real guard returns 401 immediately
    await f.jwt.revokeCurrentSession(otherUser.sessionId, "test-revocation");
    const revokedRes = await f.dispatchIdentityHttp("/api/auth/session", {
      authorization: `Bearer ${otherUser.token}`,
    });
    expect(revokedRes.status).toBe(401);
  });
});
