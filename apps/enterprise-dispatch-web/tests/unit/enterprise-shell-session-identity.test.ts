// @vitest-environment node
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as sharedApi from "@drts/api-client";
import * as contracts from "@drts/contracts";
import * as uiTokens from "@drts/ui-tokens";
import * as uiWeb from "@drts/ui-web";
import { resolve } from "node:path";
import { createUiModuleLoader } from "../../../../tests/unit/system-remediation/sr-wire-001/ui-module-loader";
import {
  loadEnterpriseShellSessionContext,
  matchSessionTenantUser,
  verifyEnterpriseTenantSession,
} from "@/lib/enterprise-session.server";

const APP_ROOT = resolve(__dirname, "../..");

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify({ data: body, meta: {} }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createLoader(options?: {
  cookieToken?: string | undefined;
  pathname?: string;
  locale?: "zh" | "en";
}) {
  const cookieToken = options?.cookieToken;
  const pathname = options?.pathname ?? "/";
  const locale = options?.locale ?? "zh";

  return createUiModuleLoader(APP_ROOT, {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/api-client": sharedApi,
    "@drts/contracts": contracts,
    "@drts/ui-tokens": uiTokens,
    "@drts/ui-web": uiWeb,
    "next/navigation": {
      usePathname: () => pathname,
      useRouter: () => ({ refresh: () => undefined }),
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
    "next/headers": {
      cookies: async () => ({
        get: (name: string) =>
          name === "drts_tenant_session" && cookieToken
            ? { name, value: cookieToken }
            : name === "drts_locale"
              ? { name, value: locale }
              : undefined,
      }),
    },
  });
}

function renderWithLanguage(
  loadUi: ReturnType<typeof createLoader>,
  locale: "zh" | "en",
  element: React.ReactElement,
): string {
  const { LanguageProvider } = loadUi<typeof import("@/lib/i18n")>(
    resolve(APP_ROOT, "lib/i18n.tsx"),
  );
  return renderToStaticMarkup(
    React.createElement(LanguageProvider, {
      defaultLocale: locale,
      children: element,
    }),
  );
}

const SESSION_FIXTURES = {
  "token-alpha": {
    tenantId: "tenant-alpha-01",
    tenantName: "星辰精密工業",
    actorId: "user-alpha-1",
    displayName: "王大明",
    roleCode: "tenant_admin",
    email: "wang@starprecision.example",
    usedConfirmed: 4,
    usedPending: 1,
    limitRides: 25,
    enforcementMode: "require_approval" as const,
  },
  "token-beta": {
    tenantId: "tenant-beta-02",
    tenantName: "遠航生技股份",
    actorId: "user-beta-9",
    displayName: "陳美玲",
    roleCode: "tenant_ops_admin",
    email: "chen@farbio.example",
    usedConfirmed: 11,
    usedPending: 2,
    limitRides: 60,
    enforcementMode: "warn_only" as const,
  },
} as const;

function stubMultiSessionFetch(options?: {
  quotaStatus?: number;
  dashboardStatus?: number;
  billingStatus?: number;
  usersStatus?: number;
  scopes?: string[];
  limitRidesOverride?: number | null;
}) {
  const requestedPaths: string[] = [];
  vi.stubEnv("DRTS_API_URL", "http://enterprise-identity.invalid");
  vi.stubEnv("DRTS_API_AUTH_AUDIENCE", "");

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://enterprise-identity.invalid");
      requestedPaths.push(url.pathname);
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization") ?? "";
      const token = auth.replace(
        /^Bearer\s+/i,
        "",
      ) as keyof typeof SESSION_FIXTURES;
      const spec = SESSION_FIXTURES[token];
      if (!spec) {
        return jsonResponse({ active: false }, 401);
      }

      if (url.pathname === "/api/auth/session") {
        return jsonResponse({
          active: true,
          identity: {
            realm: "tenant",
            tenant_id: spec.tenantId,
            actor_id: spec.actorId,
            roles: [spec.roleCode],
            scopes: options?.scopes ?? [
              "tenant:read",
              "tenant:write",
              "tenant:billing:read",
            ],
          },
        });
      }
      if (url.pathname === "/api/tenant/dashboard") {
        if (options?.dashboardStatus && options.dashboardStatus >= 400) {
          return jsonResponse({ error: "dashboard failed" }, options.dashboardStatus);
        }
        return jsonResponse({
          tenantId: spec.tenantId,
          periodMonth: "2026-12",
          bookingCount: spec.usedConfirmed + spec.usedPending,
          completedTripCount: spec.usedConfirmed,
          cancelledTripCount: 0,
          noShowTripCount: 0,
          pendingApprovalCount: spec.usedPending,
          pendingExceptionCount: 0,
          estimatedPayableAmountMinor: 0,
          issuedInvoiceAmountMinor: 0,
          unpaidInvoiceAmountMinor: 0,
          costCenterWarnings: [],
          upcomingBookings: [],
        });
      }
      if (url.pathname === "/api/tenant/quotas") {
        if (options?.quotaStatus && options.quotaStatus >= 400) {
          return jsonResponse({ error: "quota failed" }, options.quotaStatus);
        }
        const limitRides =
          options && "limitRidesOverride" in options
            ? options.limitRidesOverride
            : spec.limitRides;
        return jsonResponse({
          tenantId: spec.tenantId,
          period: "monthly",
          periodKey: "2026-12",
          limit: {
            bookingCountLimit: limitRides ?? null,
            amountMinorLimit: 100000,
            currency: "TWD",
            enforcementMode: spec.enforcementMode,
          },
          usage: {
            pendingReservedBookingCount: spec.usedPending,
            confirmedBookingCount: spec.usedConfirmed,
            pendingReservedAmountMinor: 0,
            confirmedAmountMinor: 0,
            bookingCountRemaining:
              typeof limitRides === "number"
                ? limitRides - (spec.usedConfirmed + spec.usedPending)
                : null,
            amountMinorRemaining: 100000,
            remainingPercent: 80,
          },
          refreshedAt: "2026-12-09T12:00:00Z",
        });
      }
      if (url.pathname === "/api/tenant/users") {
        if (options?.usersStatus && options.usersStatus >= 400) {
          return jsonResponse({ error: "users failed" }, options.usersStatus);
        }
        return jsonResponse({
          items: [
            {
              userId: spec.actorId,
              tenantId: spec.tenantId,
              email: spec.email,
              displayName: spec.displayName,
              roleCode: spec.roleCode,
              status: "active",
              approvalNotificationOptOut: false,
              invitedAt: "2026-01-01T00:00:00Z",
              updatedAt: "2026-12-01T00:00:00Z",
            },
          ],
        });
      }
      if (url.pathname === "/api/tenant/billing/profile") {
        if (options?.billingStatus && options.billingStatus >= 400) {
          return jsonResponse({ error: "billing failed" }, options.billingStatus);
        }
        return jsonResponse({
          tenantId: spec.tenantId,
          invoiceTitle: spec.tenantName,
          taxId: "12345678",
          address: null,
          contactName: spec.displayName,
          email: spec.email,
          updatedAt: "2026-12-01T00:00:00Z",
        });
      }
      throw new Error(`Unexpected fetch: ${url.pathname}`);
    }),
  );

  return requestedPaths;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("ENTERPRISE-SHELL-SESSION-IDENTITY-20261209 regression", () => {
  it("EnterpriseShell renders neutral unknown state when no session is provided (no hardcoded fixture tenant/user/quota)", () => {
    const loadUi = createLoader({ locale: "zh" });
    const { EnterpriseShell } = loadUi<
      typeof import("@/components/enterprise-shell")
    >(resolve(APP_ROOT, "components/enterprise-shell.tsx"));

    const html = renderWithLanguage(
      loadUi,
      "zh",
      React.createElement(EnterpriseShell, {
        env: "dev",
        children: "content",
      }),
    );

    expect(html).toContain('data-session-status="unauthenticated"');
    expect(html).toContain('data-quota-status="unavailable"');
    expect(html).toContain("未知企業");
    expect(html).toContain("未登入");
    expect(html).toContain("未提供");
    expect(html).not.toContain("鴻碩科技");
    expect(html).not.toContain("林宜君");
    expect(html).not.toContain("23 / 40 趟");
    expect(html).not.toContain(">鴻<");
  });

  it("loadEnterpriseShellSessionContext + EnterpriseShell render distinct tenant, user, role, and quota for two different sessions", async () => {
    stubMultiSessionFetch();

    const alphaContext = await loadEnterpriseShellSessionContext(
      "token-alpha",
      "http://enterprise-identity.invalid",
    );
    const betaContext = await loadEnterpriseShellSessionContext(
      "token-beta",
      "http://enterprise-identity.invalid",
    );

    expect(alphaContext.status).toBe("authenticated");
    expect(alphaContext.tenantName).toBe("星辰精密工業");
    expect(alphaContext.userName).toBe("王大明");
    expect(alphaContext.quota).toMatchObject({
      status: "ready",
      usedRides: 5,
      limitRides: 25,
      source: "tenant_quota",
    });

    expect(betaContext.status).toBe("authenticated");
    expect(betaContext.tenantName).toBe("遠航生技股份");
    expect(betaContext.userName).toBe("陳美玲");
    expect(betaContext.quota).toMatchObject({
      status: "ready",
      usedRides: 13,
      limitRides: 60,
      source: "tenant_quota",
    });

    const loadUi = createLoader({ locale: "zh" });
    const { EnterpriseShell } = loadUi<
      typeof import("@/components/enterprise-shell")
    >(resolve(APP_ROOT, "components/enterprise-shell.tsx"));

    const alphaZhHtml = renderWithLanguage(
      loadUi,
      "zh",
      React.createElement(EnterpriseShell, {
        env: "dev",
        sessionContext: alphaContext,
        children: "alpha",
      }),
    );
    const betaZhHtml = renderWithLanguage(
      loadUi,
      "zh",
      React.createElement(EnterpriseShell, {
        env: "dev",
        sessionContext: betaContext,
        children: "beta",
      }),
    );
    const alphaEnHtml = renderWithLanguage(
      loadUi,
      "en",
      React.createElement(EnterpriseShell, {
        env: "dev",
        sessionContext: alphaContext,
        children: "alpha-en",
      }),
    );

    expect(alphaZhHtml).toContain(">星<");
    expect(alphaZhHtml).toContain("星辰精密工業");
    expect(alphaZhHtml).toContain("王大明");
    expect(alphaZhHtml).toContain("企業管理員");
    expect(alphaZhHtml).toContain("5 / 25 趟");
    expect(alphaZhHtml).not.toContain("鴻碩科技");
    expect(alphaZhHtml).not.toContain("林宜君");
    expect(alphaZhHtml).not.toContain("23 / 40 趟");

    expect(betaZhHtml).toContain(">遠<");
    expect(betaZhHtml).toContain("遠航生技股份");
    expect(betaZhHtml).toContain("陳美玲");
    expect(betaZhHtml).toContain("營運管理員");
    expect(betaZhHtml).toContain("13 / 60 趟");
    expect(betaZhHtml).not.toContain("星辰精密工業");
    expect(betaZhHtml).not.toContain("王大明");

    expect(alphaEnHtml).toContain("5 / 25 rides");
    expect(alphaEnHtml).toContain("Tenant admin");
  });

  it("degrades honestly to error/unknown states on upstream failure and skips billing profile without billing scope", async () => {
    const paths = stubMultiSessionFetch({
      scopes: ["tenant:read", "tenant:write"],
      quotaStatus: 503,
      dashboardStatus: 503,
      usersStatus: 503,
    });

    const context = await loadEnterpriseShellSessionContext(
      "token-alpha",
      "http://enterprise-identity.invalid",
    );

    expect(paths).not.toContain("/api/tenant/billing/profile");
    expect(context.status).toBe("authenticated");
    expect(context.tenantId).toBe("tenant-alpha-01");
    expect(context.tenantName).toBeNull();
    expect(context.userName).toBe("user-alpha-1");
    expect(context.quota.status).toBe("error");

    const loadUi = createLoader({ locale: "zh" });
    const { EnterpriseShell } = loadUi<
      typeof import("@/components/enterprise-shell")
    >(resolve(APP_ROOT, "components/enterprise-shell.tsx"));

    const html = renderWithLanguage(
      loadUi,
      "zh",
      React.createElement(EnterpriseShell, {
        env: "dev",
        sessionContext: context,
        children: "body",
      }),
    );

    expect(html).toContain("tenant-alpha-01");
    expect(html).toContain("user-alpha-1");
    expect(html).toContain("額度讀取失敗");
    expect(html).not.toContain("鴻碩科技");
    expect(html).not.toContain("林宜君");
    expect(html).not.toContain("23 / 40 趟");
  });

  it("reports explicit error state when session verification itself fails with 503", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: "upstream down" }, 503)),
    );

    const context = await loadEnterpriseShellSessionContext(
      "token-alpha",
      "http://enterprise-identity.invalid",
    );

    expect(context.status).toBe("error");
    expect(context.quota.status).toBe("error");

    const loadUi = createLoader({ locale: "zh" });
    const { EnterpriseShell } = loadUi<
      typeof import("@/components/enterprise-shell")
    >(resolve(APP_ROOT, "components/enterprise-shell.tsx"));

    const html = renderWithLanguage(
      loadUi,
      "zh",
      React.createElement(EnterpriseShell, {
        env: "dev",
        sessionContext: context,
        children: "body",
      }),
    );

    expect(html).toContain('data-session-status="error"');
    expect(html).toContain("企業資料讀取失敗");
    expect(html).toContain("身分讀取失敗");
    expect(html).toContain("額度讀取失敗");
    expect(html).not.toContain("鴻碩科技");
    expect(html).not.toContain("林宜君");
  });

  it("reserves fixture identity strictly for explicit demoMode on EnterpriseShell and EnterpriseEmbedShell", () => {
    const loadUi = createLoader({ locale: "zh" });
    const { EnterpriseShell, EnterpriseEmbedShell } = loadUi<
      typeof import("@/components/enterprise-shell")
    >(resolve(APP_ROOT, "components/enterprise-shell.tsx"));

    const demoShellHtml = renderWithLanguage(
      loadUi,
      "zh",
      React.createElement(EnterpriseShell, {
        env: "mock",
        demoMode: true,
        children: "demo",
      }),
    );
    expect(demoShellHtml).toContain("鴻碩科技");
    expect(demoShellHtml).toContain("林宜君");
    expect(demoShellHtml).toContain("23 / 40 趟");

    const liveEmbedHtml = renderWithLanguage(
      loadUi,
      "zh",
      React.createElement(EnterpriseEmbedShell, { children: "embed" }),
    );
    expect(liveEmbedHtml).toContain("未知企業");
    expect(liveEmbedHtml).not.toContain("鴻碩科技");
    expect(liveEmbedHtml).not.toContain("hongshuo-workspace");

    const namedEmbedHtml = renderWithLanguage(
      loadUi,
      "zh",
      React.createElement(EnterpriseEmbedShell, {
        tenantName: "星辰精密工業",
        host: "star-workspace",
        children: "embed",
      }),
    );
    expect(namedEmbedHtml).toContain("星辰精密工業");
    expect(namedEmbedHtml).toContain("star-workspace");
  });

  it("HomePage renders distinct tenant/user identity and real quota for two different sessions", async () => {
    stubMultiSessionFetch();

    const loadAlpha = createLoader({ cookieToken: "token-alpha", locale: "zh" });
    const { default: HomePageAlpha } = loadAlpha<typeof import("@/app/page")>(
      resolve(APP_ROOT, "app/page.tsx"),
    );
    const alphaHtml = renderToStaticMarkup(await HomePageAlpha());

    const loadBeta = createLoader({ cookieToken: "token-beta", locale: "zh" });
    const { default: HomePageBeta } = loadBeta<typeof import("@/app/page")>(
      resolve(APP_ROOT, "app/page.tsx"),
    );
    const betaHtml = renderToStaticMarkup(await HomePageBeta());

    expect(alphaHtml).toContain("星辰精密工業");
    expect(alphaHtml).toContain("王大明");
    expect(alphaHtml).toContain("5 / 25 趟");
    expect(alphaHtml).toContain("wang@starprecision.example");
    expect(alphaHtml).not.toContain("鴻碩科技");
    expect(alphaHtml).not.toContain("林宜君");
    expect(alphaHtml).not.toContain("0800-200-118");
    expect(alphaHtml).not.toContain("NT$ 1,500");

    expect(betaHtml).toContain("遠航生技股份");
    expect(betaHtml).toContain("陳美玲");
    expect(betaHtml).toContain("13 / 60 趟");
    expect(betaHtml).toContain("chen@farbio.example");
    expect(betaHtml).not.toContain("星辰精密工業");
    expect(betaHtml).not.toContain("王大明");
    expect(betaHtml).not.toContain("鴻碩科技");
    expect(betaHtml).not.toContain("林宜君");
  });

  it("enforces tenant isolation when matching session user records and parses camelCase/snake_case session payloads", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          active: true,
          identity: {
            realm: "tenant",
            tenantId: "tenant-camel-01",
            actorId: "actor-camel-1",
            principalId: "principal-camel-1",
            roles: ["tenant_requester"],
            scopes: ["tenant:read"],
          },
        }),
      ),
    );

    const verified = await verifyEnterpriseTenantSession(
      "token-camel",
      "http://enterprise-identity.invalid",
    );
    expect(verified.session).toMatchObject({
      tenantId: "tenant-camel-01",
      actorId: "actor-camel-1",
      principalId: "principal-camel-1",
      roles: ["tenant_requester"],
      scopes: ["tenant:read"],
    });

    const crossTenantMatch = matchSessionTenantUser(verified.session!, [
      {
        userId: "actor-camel-1",
        tenantId: "other-tenant-999",
        email: "wrong@other.example",
        displayName: "Cross Tenant User",
        roleCode: "tenant_admin",
        status: "active",
        approvalNotificationOptOut: false,
        invitedAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ]);
    expect(crossTenantMatch).toBeNull();
  });

  it("RootLayout resolves the session cookie itself and wires distinct identity through EnterpriseAppFrame into EnterpriseShell for two sessions", async () => {
    stubMultiSessionFetch();

    const loadAlpha = createLoader({
      cookieToken: "token-alpha",
      pathname: "/",
      locale: "zh",
    });
    const { default: RootLayoutAlpha } = loadAlpha<
      typeof import("@/app/layout")
    >(resolve(APP_ROOT, "app/layout.tsx"));
    const alphaHtml = renderToStaticMarkup(
      await RootLayoutAlpha({
        children: React.createElement("div", null, "alpha-page-body"),
      }),
    );

    const loadBeta = createLoader({
      cookieToken: "token-beta",
      pathname: "/",
      locale: "zh",
    });
    const { default: RootLayoutBeta } = loadBeta<
      typeof import("@/app/layout")
    >(resolve(APP_ROOT, "app/layout.tsx"));
    const betaHtml = renderToStaticMarkup(
      await RootLayoutBeta({
        children: React.createElement("div", null, "beta-page-body"),
      }),
    );

    expect(alphaHtml).toContain('data-session-status="authenticated"');
    expect(alphaHtml).toContain("星辰精密工業");
    expect(alphaHtml).toContain("王大明");
    expect(alphaHtml).toContain("5 / 25 趟");
    expect(alphaHtml).toContain("alpha-page-body");
    expect(alphaHtml).not.toContain("鴻碩科技");
    expect(alphaHtml).not.toContain("林宜君");
    expect(alphaHtml).not.toContain("23 / 40 趟");
    // the raw bearer token must never reach the rendered client markup
    expect(alphaHtml).not.toContain("token-alpha");

    expect(betaHtml).toContain("遠航生技股份");
    expect(betaHtml).toContain("陳美玲");
    expect(betaHtml).toContain("13 / 60 趟");
    expect(betaHtml).toContain("beta-page-body");
    expect(betaHtml).not.toContain("星辰精密工業");
    expect(betaHtml).not.toContain("王大明");
    expect(betaHtml).not.toContain("token-beta");
  });

  it("RootLayout renders an honest unauthenticated shell header (no fixture fallback) when no session cookie is present", async () => {
    vi.stubEnv("DRTS_API_URL", "http://enterprise-identity.invalid");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("unexpected fetch without a session token");
      }),
    );

    const loadUi = createLoader({ pathname: "/", locale: "zh" });
    const { default: RootLayoutAnon } = loadUi<typeof import("@/app/layout")>(
      resolve(APP_ROOT, "app/layout.tsx"),
    );
    const html = renderToStaticMarkup(
      await RootLayoutAnon({
        children: React.createElement("div", null, "anon-page-body"),
      }),
    );

    expect(html).toContain('data-session-status="unauthenticated"');
    expect(html).toContain('data-quota-status="unavailable"');
    expect(html).toContain("未登入");
    expect(html).toContain("anon-page-body");
    expect(html).not.toContain("鴻碩科技");
    expect(html).not.toContain("林宜君");
    expect(html).not.toContain("23 / 40 趟");
  });
});
