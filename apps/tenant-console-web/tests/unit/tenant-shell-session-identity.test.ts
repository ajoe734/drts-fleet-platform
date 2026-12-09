import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as apiClientPkg from "@drts/api-client";
import * as contractsPkg from "@drts/contracts";
import * as tenantAuthConstants from "@drts/tenant-auth/constants";
import * as tenantAuthSession from "@drts/tenant-auth/session";
import * as tenantAuthVerifiedSession from "@drts/tenant-auth/verified-tenant-session.server";
import * as uiWebPkg from "@drts/ui-web";
import { TENANT_SESSION_COOKIE_NAME } from "@/lib/auth/constants";
import { TENANT_LOCALE_COOKIE } from "@/lib/locale-config";
import { createTenantNavEntries } from "@/lib/navigation";
import { t } from "@/lib/translations";

const APP_ROOT = resolve(__dirname, "../..");

const mockState = {
  pathname: "/",
  locale: "en" as "en" | "zh",
  sessionToken: null as string | null,
};

function createAppModuleLoader(extraMocks: Record<string, unknown> = {}) {
  const realRequire = createRequire(resolve(APP_ROOT, "package.json"));
  const mocks: Record<string, unknown> = {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/api-client": apiClientPkg,
    "@drts/contracts": contractsPkg,
    "@drts/ui-web": uiWebPkg,
    "@drts/tenant-auth/constants": tenantAuthConstants,
    "@drts/tenant-auth/session": tenantAuthSession,
    "@drts/tenant-auth/verified-tenant-session.server":
      tenantAuthVerifiedSession,
    "next/headers": {
      cookies: async () => ({
        get: (name: string) => {
          if (name === TENANT_SESSION_COOKIE_NAME && mockState.sessionToken) {
            return { value: mockState.sessionToken };
          }
          if (name === TENANT_LOCALE_COOKIE) {
            return { value: mockState.locale };
          }
          return undefined;
        },
      }),
    },
    "next/navigation": {
      usePathname: () => mockState.pathname,
      useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
      redirect: vi.fn((url: string) => {
        throw new Error(`NEXT_REDIRECT:${url}`);
      }),
    },
    "next/link": {
      __esModule: true,
      default: ({
        href,
        children,
        ...rest
      }: {
        href: string;
        children?: React.ReactNode;
        [key: string]: unknown;
      }) => React.createElement("a", { href, ...rest }, children),
    },
    ...extraMocks,
  };

  const cache = new Map<string, unknown>();

  function load<T>(targetPath: string): T {
    const file = [targetPath, `${targetPath}.ts`, `${targetPath}.tsx`].find(
      existsSync,
    );
    if (!file) {
      throw new Error(`Missing module: ${targetPath}`);
    }
    if (cache.has(file)) {
      return cache.get(file) as T;
    }

    const module = { exports: {} as Record<string, unknown> };
    cache.set(file, module.exports);
    const output = ts.transpileModule(readFileSync(file, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    }).outputText;

    const requireLocal = (id: string): unknown => {
      if (Object.hasOwn(mocks, id)) return mocks[id];
      if (id.endsWith(".css")) return {};
      if (id.startsWith("@/")) return load(resolve(APP_ROOT, id.slice(2)));
      if (id.startsWith(".")) return load(resolve(dirname(file), id));
      return realRequire(id);
    };

    new Function("require", "module", "exports", output)(
      requireLocal,
      module,
      module.exports,
    );
    return module.exports as T;
  }

  return load;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeBooking(id: string, tenantId: string, orderStatus: string) {
  return {
    bookingId: id,
    orderId: `ord-${id}`,
    tenantId,
    orderStatus,
    approvalState: "approved",
    serviceBucket: "airport",
    businessDispatchSubtype: null,
    reservationWindowStart: "2026-12-10T09:00:00.000Z",
    createdAt: "2026-12-09T09:00:00.000Z",
    passenger: { name: "Rider", phone: "+886900000001" },
    pickup: { address: "Taipei 101" },
    dropoff: { address: "Taoyuan Airport" },
  };
}

function stubTenantApiFetch(
  tenants: Record<
    string,
    {
      tenantId: string;
      invoiceTitle?: string | null;
      billingStatus?: number;
      bookings?: ReturnType<typeof makeBooking>[];
      bookingsStatus?: number;
    }
  >,
) {
  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const headers = new Headers(init?.headers);
    const auth = headers.get("authorization") ?? "";
    const token = auth.replace(/^Bearer\s+/i, "").trim();
    const config = tenants[token];

    if (url.endsWith("/api/auth/session")) {
      if (!config) {
        return jsonResponse({ error: "AUTHENTICATION_REQUIRED" }, 401);
      }
      return jsonResponse({
        data: {
          active: true,
          identity: {
            realm: "tenant",
            tenant_id: config.tenantId,
          },
        },
      });
    }

    if (!config) {
      return jsonResponse({ error: "AUTHENTICATION_REQUIRED" }, 401);
    }

    if (url.endsWith("/api/identity/context")) {
      return jsonResponse({
        data: {
          actorType: "tenant_admin",
          actorId: `admin-${config.tenantId}`,
          realm: "tenant",
          authMode: "jwt_bearer",
          roleFamilies: ["tenant"],
          roles: ["tc_admin"],
          scopes: ["tenant:billing:read", "tenant:bookings:read"],
          tenantId: config.tenantId,
        },
      });
    }

    if (url.endsWith("/api/tenant/billing/profile")) {
      if (config.billingStatus && config.billingStatus >= 400) {
        return jsonResponse({ error: "FORBIDDEN" }, config.billingStatus);
      }
      return jsonResponse({
        data: {
          tenantId: config.tenantId,
          invoiceTitle: config.invoiceTitle ?? "",
          taxId: "12345678",
          address: "Taipei",
          contactName: "Billing Contact",
          email: `billing@${config.tenantId}.example`,
          updatedAt: "2026-12-09T00:00:00.000Z",
        },
      });
    }

    if (url.includes("/api/tenant/bookings")) {
      if (config.bookingsStatus && config.bookingsStatus >= 400) {
        return jsonResponse({ error: "UPSTREAM_ERROR" }, config.bookingsStatus);
      }
      const items = config.bookings ?? [];
      return jsonResponse({
        data: {
          items,
          pagination: {
            page: 1,
            page_size: 100,
            total_items: items.length,
            total_pages: 1,
          },
        },
      });
    }

    if (url.endsWith("/api/tenant/quotas")) {
      return jsonResponse({ data: null });
    }

    return jsonResponse({ data: [] });
  });

  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("Tenant console shell session identity, real bookings badge, and runtime env/stage", () => {
  beforeEach(() => {
    mockState.pathname = "/";
    mockState.locale = "en";
    mockState.sessionToken = null;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    delete (globalThis as { window?: unknown }).window;
  });

  it("renders distinct session tenant identities, real pending booking counts, and runtime env across two different tenants", async () => {
    stubTenantApiFetch({
      "token-alpha": {
        tenantId: "tenant-alpha-001",
        invoiceTitle: "Alpha Mobility Corp",
        bookings: [
          makeBooking("a-1", "tenant-alpha-001", "ready_for_dispatch"),
          makeBooking("a-2", "tenant-alpha-001", "driver_accepted"),
          makeBooking("a-3", "tenant-alpha-001", "exception_hold"),
          makeBooking("a-4", "tenant-alpha-001", "completed"),
          makeBooking("a-5", "tenant-alpha-001", "cancelled"),
        ],
      },
      "token-beta": {
        tenantId: "tenant-beta-002",
        invoiceTitle: "星辰商旅有限公司",
        bookings: [
          makeBooking("b-1", "tenant-beta-002", "created"),
          makeBooking("b-2", "tenant-beta-002", "assigned"),
          makeBooking("b-3", "tenant-beta-002", "enroute_pickup"),
          makeBooking("b-4", "tenant-beta-002", "arrived_pickup"),
          makeBooking("b-5", "tenant-beta-002", "on_trip"),
          makeBooking("b-6", "tenant-beta-002", "proof_pending"),
          makeBooking("b-7", "tenant-beta-002", "redispatch_required"),
          makeBooking("b-8", "tenant-beta-002", "completed"),
        ],
      },
    });

    const load = createAppModuleLoader();
    const RootLayout = load<{
      default: (props: {
        children: React.ReactNode;
      }) => Promise<React.ReactElement>;
    }>(resolve(APP_ROOT, "app/layout.tsx")).default;

    // Tenant A (en, development)
    vi.stubEnv("DRTS_ENV", "development");
    mockState.locale = "en";
    mockState.sessionToken = "token-alpha";
    const alphaHtml = renderToStaticMarkup(
      await RootLayout({ children: React.createElement("div", null, "Alpha") }),
    );

    expect(alphaHtml).toContain("Alpha Mobility Corp");
    expect(alphaHtml).toContain(">AM<");
    expect(alphaHtml).toContain('data-tenant-id="tenant-alpha-001"');
    expect(alphaHtml).toContain('data-environment="development"');
    expect(alphaHtml).toContain('"env":"development"');
    expect(alphaHtml).toContain(">3<");
    expect(alphaHtml).not.toContain("YAMATO");
    expect(alphaHtml).not.toContain("大和");
    expect(alphaHtml).not.toContain(">YA<");
    expect(alphaHtml).not.toContain(">5<");

    // Tenant B (zh, staging)
    vi.stubEnv("DRTS_ENV", "staging");
    mockState.locale = "zh";
    mockState.sessionToken = "token-beta";
    const betaHtml = renderToStaticMarkup(
      await RootLayout({ children: React.createElement("div", null, "Beta") }),
    );

    expect(betaHtml).toContain("星辰商旅有限公司");
    expect(betaHtml).toContain(">星辰<");
    expect(betaHtml).toContain('data-tenant-id="tenant-beta-002"');
    expect(betaHtml).toContain('data-environment="staging"');
    expect(betaHtml).toContain('"env":"staging"');
    expect(betaHtml).toContain(">7<");
    expect(betaHtml).not.toContain("Alpha Mobility Corp");
    expect(betaHtml).not.toContain("YAMATO");
    expect(betaHtml).not.toContain("大和");
    expect(betaHtml).not.toContain(">5<");
  });

  it("falls back to session tenantId when billing profile is unavailable and hides bookings badge when count is zero", async () => {
    vi.stubEnv("DRTS_ENV", "production");
    mockState.locale = "en";
    mockState.sessionToken = "token-gamma";
    stubTenantApiFetch({
      "token-gamma": {
        tenantId: "tenant-gamma-003",
        billingStatus: 403,
        bookings: [
          makeBooking("g-1", "tenant-gamma-003", "completed"),
          makeBooking("g-2", "tenant-gamma-003", "cancelled"),
        ],
      },
    });

    const load = createAppModuleLoader();
    const RootLayout = load<{
      default: (props: {
        children: React.ReactNode;
      }) => Promise<React.ReactElement>;
    }>(resolve(APP_ROOT, "app/layout.tsx")).default;

    const html = renderToStaticMarkup(
      await RootLayout({ children: React.createElement("div", null, "Gamma") }),
    );

    expect(html).toContain("tenant-gamma-003");
    expect(html).toContain(">GA<");
    expect(html).toContain('data-environment="production"');
    expect(html).not.toContain("YAMATO");
    expect(html).not.toContain("大和");
    expect(html).not.toContain(">5<");
  });

  it("renders a neutral state with no demo tenant or hardcoded badge when session cannot be read", async () => {
    vi.stubEnv("DRTS_ENV", "");
    mockState.locale = "zh";
    mockState.sessionToken = null;
    stubTenantApiFetch({});

    const load = createAppModuleLoader();
    const RootLayout = load<{
      default: (props: {
        children: React.ReactNode;
      }) => Promise<React.ReactElement>;
    }>(resolve(APP_ROOT, "app/layout.tsx")).default;

    const html = renderToStaticMarkup(
      await RootLayout({
        children: React.createElement("div", null, "Unauthenticated"),
      }),
    );

    expect(html).toContain(t("shell.context", "zh"));
    expect(html).not.toContain("YAMATO");
    expect(html).not.toContain("Yamato");
    expect(html).not.toContain("大和");
    expect(html).not.toContain(">YA<");
    expect(html).not.toContain(">5<");
    expect(html).toContain('data-environment="unknown"');
  });

  it("reads runtime env from RuntimeConfigScript when TenantShell is mounted without an explicit env prop", () => {
    const load = createAppModuleLoader();
    const { RuntimeConfigScript } = load<{
      RuntimeConfigScript: React.FC;
    }>(resolve(APP_ROOT, "lib/runtime-config.tsx"));
    const { LanguageProvider } = load<{
      LanguageProvider: React.FC<{
        defaultLocale: "en" | "zh";
        children?: React.ReactNode;
      }>;
    }>(resolve(APP_ROOT, "lib/i18n.tsx"));
    const { TenantShell } = load<{
      TenantShell: React.FC<{
        children?: React.ReactNode;
        env?: string;
        tenantName?: string | null;
        tenantId?: string | null;
        pendingBookingsCount?: number | null;
      }>;
    }>(resolve(APP_ROOT, "components/tenant-shell.tsx"));

    vi.stubEnv("DRTS_ENV", "staging");
    const scriptHtml = renderToStaticMarkup(
      React.createElement(RuntimeConfigScript),
    );
    const match = scriptHtml.match(
      /window\.__DRTS_TENANT_CONSOLE_CONFIG__=(\{.*?\});/,
    );
    expect(match).not.toBeNull();
    const parsedConfig = JSON.parse(match![1]!) as { env?: string };
    expect(parsedConfig.env).toBe("staging");

    // Simulate browser environment where process.env.DRTS_ENV is absent
    vi.stubEnv("DRTS_ENV", "");
    vi.stubGlobal("window", {
      __DRTS_TENANT_CONSOLE_CONFIG__: parsedConfig,
    });

    const shellHtml = renderToStaticMarkup(
      React.createElement(
        LanguageProvider,
        { defaultLocale: "en" },
        React.createElement(
          TenantShell,
          { tenantName: "Delta Fleet Co", tenantId: "tenant-delta-004" },
          React.createElement("div", null, "Body"),
        ),
      ),
    );

    expect(shellHtml).toContain('data-environment="staging"');
    expect(shellHtml).toContain("staging");
    expect(shellHtml).toContain("Delta Fleet Co");
    expect(shellHtml).toContain(">DF<");
    expect(shellHtml).not.toContain("YAMATO");
  });

  it("renders STAGE from runtime config on the settings page instead of a hardcoded unknown constant", async () => {
    vi.stubEnv("DRTS_ENV", "staging");
    mockState.locale = "en";
    mockState.sessionToken = "token-alpha";
    stubTenantApiFetch({
      "token-alpha": {
        tenantId: "tenant-alpha-001",
        invoiceTitle: "Alpha Mobility Corp",
        bookings: [],
      },
    });

    const load = createAppModuleLoader();
    const SettingsPage = load<{
      default: () => Promise<React.ReactElement>;
    }>(resolve(APP_ROOT, "app/settings/page.tsx")).default;

    const stagingHtml = renderToStaticMarkup(await SettingsPage());
    expect(stagingHtml).toContain("STAGE");
    expect(stagingHtml).toContain("staging");
    expect(stagingHtml).not.toMatch(/STAGE<\/dt><dd[^>]*>unknown<\/dd>/);

    vi.stubEnv("DRTS_ENV", "");
    const unknownHtml = renderToStaticMarkup(await SettingsPage());
    expect(unknownHtml).toContain("STAGE");
    expect(unknownHtml).toContain("unknown");
  });

  it("keeps translation fallbacks neutral and derives navigation bookings badge only from real positive counts", () => {
    expect(t("shell.context", "en")).not.toMatch(/yamato/i);
    expect(t("shell.context", "zh")).not.toMatch(/yamato|大和/i);
    expect(t("shell.identity.actor", "en")).not.toMatch(/yamato/i);
    expect(t("shell.identity.actor", "zh")).not.toMatch(/yamato|大和/i);

    const defaultEntries = createTenantNavEntries((key) => t(key, "en"));
    const defaultBookings = defaultEntries.find(
      (entry) => "key" in entry && entry.key === "bookings",
    );
    expect(
      defaultBookings && "badge" in defaultBookings
        ? defaultBookings.badge
        : undefined,
    ).toBeUndefined();

    const zeroEntries = createTenantNavEntries((key) => t(key, "en"), {
      pendingBookingsCount: 0,
    });
    const zeroBookings = zeroEntries.find(
      (entry) => "key" in entry && entry.key === "bookings",
    );
    expect(
      zeroBookings && "badge" in zeroBookings ? zeroBookings.badge : undefined,
    ).toBeUndefined();

    const positiveEntries = createTenantNavEntries((key) => t(key, "en"), {
      pendingBookingsCount: 9,
    });
    const positiveBookings = positiveEntries.find(
      (entry) => "key" in entry && entry.key === "bookings",
    );
    expect(positiveBookings).toMatchObject({ badge: "9", badgeTone: "accent" });
  });

  it("ignores mismatched cross-tenant billing profile and bookings payloads", async () => {
    vi.stubEnv("DRTS_ENV", "development");
    mockState.locale = "en";
    mockState.sessionToken = "token-isolated";

    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/auth/session")) {
        return jsonResponse({
          data: {
            active: true,
            identity: { realm: "tenant", tenant_id: "tenant-iso-001" },
          },
        });
      }
      if (url.endsWith("/api/identity/context")) {
        return jsonResponse({
          data: {
            actorType: "tenant_admin",
            actorId: "admin-iso",
            realm: "tenant",
            authMode: "jwt_bearer",
            roleFamilies: ["tenant"],
            roles: ["tc_admin"],
            scopes: ["tenant:bookings:read"],
            tenantId: "tenant-iso-001",
          },
        });
      }
      if (url.endsWith("/api/tenant/billing/profile")) {
        return jsonResponse({
          data: {
            tenantId: "tenant-other-999",
            invoiceTitle: "Wrong Other Tenant Corp",
            taxId: "99999999",
            address: null,
            contactName: null,
            email: "wrong@other.example",
            updatedAt: "2026-12-09T00:00:00.000Z",
          },
        });
      }
      if (url.includes("/api/tenant/bookings")) {
        return jsonResponse({
          data: {
            items: [
              makeBooking("iso-1", "tenant-iso-001", "ready_for_dispatch"),
              makeBooking("other-1", "tenant-other-999", "ready_for_dispatch"),
              makeBooking("other-2", "tenant-other-999", "on_trip"),
            ],
            pagination: {
              page: 1,
              page_size: 100,
              total_items: 3,
              total_pages: 1,
            },
          },
        });
      }
      return jsonResponse({ data: [] });
    });
    vi.stubGlobal("fetch", fetchMock);

    const load = createAppModuleLoader();
    const RootLayout = load<{
      default: (props: {
        children: React.ReactNode;
      }) => Promise<React.ReactElement>;
    }>(resolve(APP_ROOT, "app/layout.tsx")).default;

    const html = renderToStaticMarkup(
      await RootLayout({ children: React.createElement("div", null, "Iso") }),
    );

    expect(html).toContain("tenant-iso-001");
    expect(html).not.toContain("Wrong Other Tenant Corp");
    expect(html).toContain(">1<");
    expect(html).not.toContain(">3<");
  });
});
