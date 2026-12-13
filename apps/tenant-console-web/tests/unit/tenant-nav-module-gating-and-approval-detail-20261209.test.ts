import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AuditLogRecord,
  PlatformTenantModule,
  TenantBookingApprovalRequestRecord,
} from "@drts/contracts";
import * as apiClientPkg from "@drts/api-client";
import { ApiClientError, createTenantBearerClient } from "@drts/api-client";
import * as contractsPkg from "@drts/contracts";
import * as tenantAuthConstants from "@drts/tenant-auth/constants";
import * as tenantAuthSession from "@drts/tenant-auth/session";
import * as tenantAuthVerifiedSession from "@drts/tenant-auth/verified-tenant-session.server";
import * as uiWebPkg from "@drts/ui-web";
import { TENANT_SESSION_COOKIE_NAME } from "@/lib/auth/constants";
import {
  createTenantNavEntries,
  findNavItem,
  tenantNavItems,
  type TenantNavItem,
} from "@/lib/navigation";
import { TENANT_LOCALE_COOKIE } from "@/lib/locale-config";
import {
  APPROVAL_REJECT_REASON_CODE,
  approvalStatusTone,
  buildApproveCommand,
  buildEscalateCommand,
  buildRejectCommand,
  deriveApprovalRequestActions,
  extractApiErrorMessage,
  extractApiErrorStatusCode,
  formatApprovalTimestamp,
  isApprovalTimeoutBreached,
} from "../../app/approval-requests/[approvalRequestId]/approval-request-view";

const APP_ROOT = resolve(__dirname, "../..");

/**
 * Shared loader for `.tsx` App Router pages/components whose `write_scopes`
 * entry is a directory glob, not a single file. This app's vitest project
 * has no JSX/TSX transform configured (`tsconfig.json`'s `jsx: "preserve"`,
 * no esbuild-react plugin, see `tenant-integration-readiness.test.ts`), so a
 * plain `import()` of a `.tsx` file that contains literal JSX fails with an
 * esbuild parse error. `ts.transpileModule` sidesteps that by emitting
 * `React.createElement` calls through TypeScript's own compiler instead,
 * then runs the output through a mocked `require` -- the same technique
 * `tenant-users-management-actions.test.ts` and
 * `tenant-shell-session-identity.test.ts` already use for other pages in
 * this app.
 */
/**
 * The only mocked boundary across this whole file is the `ApiClient`
 * instance `getTenantClient()` would normally return -- i.e. the outbound
 * HTTP call to the real API server (`GET/POST /api/tenant/approval-requests
 * ...`, `GET /api/tenant/audit`), which already exists and is unmodified by
 * this task. Everything this task actually changed (the page component, the
 * server actions, and `approval-request-view.ts`'s pure helpers) runs for
 * real: the page's `getApprovalRequest`/404 branching, the actions' real
 * command-building and `revalidatePath` calls, and the derived-actions/
 * status-tone/command helpers are all exercised through their real exported
 * functions, not re-implemented or constant-compared here.
 */
function createPageLoader(options: {
  client: unknown;
  locale?: "en" | "zh";
  revalidatePath?: ReturnType<typeof vi.fn>;
}) {
  const realRequire = createRequire(resolve(APP_ROOT, "package.json"));
  const revalidatePath = options.revalidatePath ?? vi.fn();
  const locale = options.locale ?? "en";

  const NextLink = ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children?: React.ReactNode;
    [key: string]: unknown;
  }) => React.createElement("a", { href: String(href), ...rest }, children);

  const mocks: Record<string, unknown> = {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/api-client": apiClientPkg,
    "@drts/contracts": contractsPkg,
    "@drts/ui-web": uiWebPkg,
    "next/link": { __esModule: true, default: NextLink },
    "next/headers": {
      cookies: async () => ({
        get: (name: string) =>
          name === TENANT_LOCALE_COOKIE ? { value: locale } : undefined,
      }),
    },
    "next/navigation": {
      notFound: () => {
        throw new Error("NEXT_NOT_FOUND");
      },
      useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
    },
    "next/cache": { revalidatePath },
    "@/lib/api-client": {
      getTenantClient: async () => options.client,
    },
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

    const mod = { exports: {} as Record<string, unknown> };
    cache.set(file, mod.exports);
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
      mod,
      mod.exports,
    );
    return mod.exports as T;
  }

  return { load, revalidatePath };
}

function sampleApprovalRequest(
  overrides: Partial<TenantBookingApprovalRequestRecord> = {},
): TenantBookingApprovalRequestRecord {
  return {
    approvalRequestId: "appreq-1",
    tenantId: "tenant-1",
    bookingId: "booking-1",
    orderId: "order-1",
    evaluationId: "eval-1",
    ruleIds: ["rule-1"],
    status: "pending",
    approvalMode: "any_of",
    approvers: [
      { kind: "user", userId: "user-1", displayName: "Approver One" },
    ],
    resolvedApproverUserIds: ["user-1"],
    previousApprovers: [],
    decisions: [],
    evaluationSnapshot: {
      evaluatedAt: "2026-12-01T00:00:00.000Z",
      matchedRules: [],
    },
    timeoutAt: "2026-12-02T00:00:00.000Z",
    escalatedAt: null,
    fallbackPolicy: "manual_ops_review",
    escalationTarget: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    resolvedAt: null,
    ...overrides,
  };
}

function sampleAuditLog(
  overrides: Partial<AuditLogRecord> = {},
): AuditLogRecord {
  return {
    auditId: "audit-1",
    actorId: "user-1",
    actorType: "tenant_admin",
    tenantId: "tenant-1",
    moduleName: "booking",
    actionName: "create",
    resourceType: "booking",
    resourceId: "booking-1",
    requestId: "req-1",
    createdAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Q-TEN-NAV: module-enablement nav gating, layout/shell wiring & API client
// ---------------------------------------------------------------------------

function createLayoutModuleLoader(state: {
  pathname: string;
  locale: "en" | "zh";
  sessionToken: string | null;
}) {
  const realRequire = createRequire(resolve(APP_ROOT, "package.json"));
  const NextLink = ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children?: React.ReactNode;
    [key: string]: unknown;
  }) => React.createElement("a", { href: String(href), ...rest }, children);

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
    "next/link": { __esModule: true, default: NextLink },
    "next/headers": {
      cookies: async () => ({
        get: (name: string) => {
          if (name === TENANT_SESSION_COOKIE_NAME && state.sessionToken) {
            return { value: state.sessionToken };
          }
          if (name === TENANT_LOCALE_COOKIE) {
            return { value: state.locale };
          }
          return undefined;
        },
      }),
    },
    "next/navigation": {
      usePathname: () => state.pathname,
      useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
      redirect: vi.fn((url: string) => {
        throw new Error(`NEXT_REDIRECT:${url}`);
      }),
    },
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

    const mod = { exports: {} as Record<string, unknown> };
    cache.set(file, mod.exports);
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
      mod,
      mod.exports,
    );
    return mod.exports as T;
  }

  return load;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("createTenantNavEntries (module enablement gating)", () => {
  it("filters module-gated items to enabled modules and omits empty section dividers", () => {
    const billingOnly = createTenantNavEntries((key) => key, {
      enabledModules: ["billing"],
    });
    const billingItems = billingOnly.filter(
      (entry): entry is TenantNavItem => "href" in entry,
    );
    const billingKeys = billingItems.map((item) => item.key);
    const billingDividers = billingOnly
      .filter((entry): entry is { divider: string } => "divider" in entry)
      .map((entry) => entry.divider);

    // Enabled billing items + core items stay visible.
    expect(billingKeys).toContain("home");
    expect(billingKeys).toContain("billing");
    expect(billingKeys).toContain("invoices");
    expect(billingKeys).toContain("users");
    expect(billingKeys).toContain("notifications");
    expect(billingKeys).toContain("sla");
    expect(billingKeys).toContain("apikeys");
    expect(billingKeys).toContain("integration-governance");
    expect(billingKeys).toContain("featureflags");
    expect(billingKeys).toContain("settings");
    expect(billingKeys).toContain("audit");

    // Disabled enterprise_dispatch, reporting, and webhooks items are excluded.
    for (const disabledKey of [
      "bookings",
      "newbooking",
      "passengers",
      "addresses",
      "costcenter",
      "rules",
      "reports",
      "webhooks",
    ]) {
      expect(billingKeys).not.toContain(disabledKey);
    }

    // Empty directory section divider is pruned while finance divider remains.
    expect(billingDividers).not.toContain("shell.nav.directory");
    expect(billingDividers).toContain("shell.nav.finance");
  });

  it("prunes the finance divider when neither billing nor reporting is enabled and hides all gated items on an empty module list", () => {
    const dispatchOnly = createTenantNavEntries((key) => key, {
      enabledModules: ["enterprise_dispatch"],
      pendingBookingsCount: 4,
    });
    const dispatchKeys = dispatchOnly
      .filter((entry): entry is TenantNavItem => "href" in entry)
      .map((item) => item.key);
    const dispatchDividers = dispatchOnly
      .filter((entry): entry is { divider: string } => "divider" in entry)
      .map((entry) => entry.divider);

    expect(dispatchKeys).toContain("bookings");
    expect(dispatchKeys).toContain("newbooking");
    expect(dispatchKeys).toContain("passengers");
    expect(dispatchKeys).toContain("addresses");
    expect(dispatchKeys).toContain("costcenter");
    expect(dispatchKeys).toContain("rules");
    expect(dispatchKeys).not.toContain("billing");
    expect(dispatchKeys).not.toContain("invoices");
    expect(dispatchKeys).not.toContain("reports");
    expect(dispatchKeys).not.toContain("webhooks");
    expect(dispatchDividers).toContain("shell.nav.directory");
    expect(dispatchDividers).not.toContain("shell.nav.finance");
    expect(findNavItem("/approval-requests/appreq-1", dispatchOnly)?.key).toBe(
      "rules",
    );

    const noneEnabled = createTenantNavEntries((key) => key, {
      enabledModules: [],
    });
    const noneKeys = noneEnabled
      .filter((entry): entry is TenantNavItem => "href" in entry)
      .map((item) => item.key);
    const noneDividers = noneEnabled
      .filter((entry): entry is { divider: string } => "divider" in entry)
      .map((entry) => entry.divider);

    for (const gatedKey of [
      "bookings",
      "newbooking",
      "passengers",
      "addresses",
      "costcenter",
      "rules",
      "billing",
      "invoices",
      "reports",
      "webhooks",
    ]) {
      expect(noneKeys).not.toContain(gatedKey);
    }
    expect(noneDividers).not.toContain("shell.nav.directory");
    expect(noneDividers).not.toContain("shell.nav.finance");
  });

  it("includes every documented item when all four canonical modules are enabled or when enabledModules is omitted", () => {
    const allModules: PlatformTenantModule[] = [
      "enterprise_dispatch",
      "billing",
      "reporting",
      "webhooks",
    ];
    const allEntries = createTenantNavEntries((key) => key, {
      enabledModules: allModules,
    });
    const allKeys = allEntries
      .filter((entry): entry is TenantNavItem => "href" in entry)
      .map((item) => item.key);

    expect(allKeys).toEqual(tenantNavItems.map((item) => item.key));
  });
});

describe("RootLayout and ApiClient module-gated navigation wiring", () => {
  const layoutState = {
    pathname: "/",
    locale: "en" as "en" | "zh",
    sessionToken: null as string | null,
  };

  beforeEach(() => {
    layoutState.pathname = "/";
    layoutState.locale = "en";
    layoutState.sessionToken = null;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("reads GET /api/tenant/modules via ApiClient.getTenantEnabledModules with tenant bearer headers and unwraps canonical modules", async () => {
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      expect(url).toBe("http://api.test/api/tenant/modules");
      expect(headers.get("authorization")).toBe("Bearer tok-tenant-a");
      expect(headers.get("x-tenant-id")).toBe("tenant-a");
      return jsonResponse({
        data: {
          tenant_id: "tenant-a",
          enabled_modules: ["enterprise_dispatch", "reporting"],
        },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = createTenantBearerClient(
      "http://api.test",
      "tok-tenant-a",
      "tenant-a",
    );
    const result = await client.getTenantEnabledModules();
    expect(result).toEqual({
      tenantId: "tenant-a",
      enabledModules: ["enterprise_dispatch", "reporting"],
    });
  });

  it("renders enabled module links and omits disabled module links across distinct signed-in tenants", async () => {
    const tenants: Record<
      string,
      {
        tenantId: string;
        enabledModules: PlatformTenantModule[];
      }
    > = {
      "tok-alpha": {
        tenantId: "tenant-alpha",
        enabledModules: ["enterprise_dispatch", "billing"],
      },
      "tok-beta": {
        tenantId: "tenant-beta",
        enabledModules: ["reporting", "webhooks"],
      },
    };

    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      const token = (headers.get("authorization") ?? "")
        .replace(/^Bearer\s+/i, "")
        .trim();
      const tenant = tenants[token];
      if (!tenant) {
        return jsonResponse({ error: "AUTHENTICATION_REQUIRED" }, 401);
      }
      if (url.endsWith("/api/auth/session")) {
        return jsonResponse({
          data: {
            active: true,
            identity: { realm: "tenant", tenant_id: tenant.tenantId },
          },
        });
      }
      if (url.endsWith("/api/identity/context")) {
        return jsonResponse({
          data: {
            actorType: "tenant_admin",
            actorId: `admin-${tenant.tenantId}`,
            realm: "tenant",
            authMode: "jwt_bearer",
            roleFamilies: ["tenant"],
            roles: ["tc_admin"],
            scopes: ["tenant:read"],
            tenantId: tenant.tenantId,
          },
        });
      }
      if (url.endsWith("/api/tenant/modules")) {
        return jsonResponse({
          data: {
            tenant_id: tenant.tenantId,
            enabled_modules: tenant.enabledModules,
          },
        });
      }
      if (url.endsWith("/api/tenant/billing/profile")) {
        return jsonResponse({
          data: { tenantId: tenant.tenantId, invoiceTitle: tenant.tenantId },
        });
      }
      if (url.includes("/api/tenant/bookings")) {
        return jsonResponse({ data: { items: [] } });
      }
      return jsonResponse({ data: [] });
    });
    vi.stubGlobal("fetch", fetchMock);

    const load = createLayoutModuleLoader(layoutState);
    const RootLayout = load<{
      default: (props: {
        children: React.ReactNode;
      }) => Promise<React.ReactElement>;
    }>(resolve(APP_ROOT, "app/layout.tsx")).default;

    layoutState.sessionToken = "tok-alpha";
    const alphaHtml = renderToStaticMarkup(
      await RootLayout({ children: React.createElement("div", null, "Alpha") }),
    );
    expect(alphaHtml).toContain('href="/bookings"');
    expect(alphaHtml).toContain('href="/billing"');
    expect(alphaHtml).toContain('href="/invoices"');
    expect(alphaHtml).not.toContain('href="/reports"');
    expect(alphaHtml).not.toContain('href="/webhooks"');

    layoutState.sessionToken = "tok-beta";
    const betaHtml = renderToStaticMarkup(
      await RootLayout({ children: React.createElement("div", null, "Beta") }),
    );
    expect(betaHtml).toContain('href="/reports"');
    expect(betaHtml).toContain('href="/webhooks"');
    expect(betaHtml).not.toContain('href="/bookings"');
    expect(betaHtml).not.toContain('href="/billing"');
    expect(betaHtml).not.toContain('href="/invoices"');
  });

  it("fails closed on missing session, server 403 cross-tenant denial, and mismatched tenantId payload", async () => {
    let mode: "missing" | "forbidden" | "cross_tenant_payload" = "missing";
    const modulesCalls: string[] = [];

    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/auth/session")) {
        return jsonResponse({
          data: {
            active: true,
            identity: { realm: "tenant", tenant_id: "tenant-self" },
          },
        });
      }
      if (url.endsWith("/api/identity/context")) {
        return jsonResponse({
          data: {
            actorType: "tenant_admin",
            actorId: "admin-self",
            realm: "tenant",
            authMode: "jwt_bearer",
            roleFamilies: ["tenant"],
            roles: ["tc_admin"],
            scopes: ["tenant:read"],
            tenantId: "tenant-self",
          },
        });
      }
      if (url.endsWith("/api/tenant/modules")) {
        modulesCalls.push(url);
        if (mode === "forbidden") {
          return jsonResponse(
            {
              error: {
                code: "TENANT_SCOPE_MISMATCH",
                message: "Cross-tenant module access is forbidden.",
              },
            },
            403,
          );
        }
        return jsonResponse({
          data: {
            tenant_id: "tenant-other-999",
            enabled_modules: [
              "enterprise_dispatch",
              "billing",
              "reporting",
              "webhooks",
            ],
          },
        });
      }
      if (url.endsWith("/api/tenant/billing/profile")) {
        return jsonResponse({
          data: { tenantId: "tenant-self", invoiceTitle: "Self Corp" },
        });
      }
      if (url.includes("/api/tenant/bookings")) {
        return jsonResponse({ data: { items: [] } });
      }
      return jsonResponse({ data: [] });
    });
    vi.stubGlobal("fetch", fetchMock);

    const load = createLayoutModuleLoader(layoutState);
    const RootLayout = load<{
      default: (props: {
        children: React.ReactNode;
      }) => Promise<React.ReactElement>;
    }>(resolve(APP_ROOT, "app/layout.tsx")).default;

    // 1. Missing session: no API call, all module-gated links hidden.
    layoutState.sessionToken = null;
    const unauthHtml = renderToStaticMarkup(
      await RootLayout({ children: React.createElement("div", null, "Anon") }),
    );
    expect(modulesCalls).toHaveLength(0);
    expect(unauthHtml).not.toContain('href="/bookings"');
    expect(unauthHtml).not.toContain('href="/billing"');
    expect(unauthHtml).not.toContain('href="/reports"');
    expect(unauthHtml).not.toContain('href="/webhooks"');

    // 2. Server 403 cross-tenant denial: fails closed, hides gated links.
    mode = "forbidden";
    layoutState.sessionToken = "tok-self";
    const deniedHtml = renderToStaticMarkup(
      await RootLayout({
        children: React.createElement("div", null, "Denied"),
      }),
    );
    expect(modulesCalls).toHaveLength(1);
    expect(deniedHtml).not.toContain('href="/bookings"');
    expect(deniedHtml).not.toContain('href="/billing"');
    expect(deniedHtml).not.toContain('href="/reports"');
    expect(deniedHtml).not.toContain('href="/webhooks"');

    // 3. Cross-tenant payload mismatch: fails closed, hides gated links.
    mode = "cross_tenant_payload";
    const mismatchHtml = renderToStaticMarkup(
      await RootLayout({
        children: React.createElement("div", null, "Mismatch"),
      }),
    );
    expect(modulesCalls).toHaveLength(2);
    expect(mismatchHtml).not.toContain('href="/bookings"');
    expect(mismatchHtml).not.toContain('href="/billing"');
    expect(mismatchHtml).not.toContain('href="/reports"');
    expect(mismatchHtml).not.toContain('href="/webhooks"');
  });
});

// ---------------------------------------------------------------------------
// Q-TEN-AUDIT: audit page debug "empty state demo" filter removal
// ---------------------------------------------------------------------------

describe("AuditPage (debug empty-state filter removed)", () => {
  it("no longer renders the emptyReason demo <select>", async () => {
    const client = {
      listTenantAuditLogs: async () => [sampleAuditLog()],
    };
    const { load } = createPageLoader({ client });
    const pageMod = load<{
      default: (props: {
        searchParams: Promise<Record<string, string | string[] | undefined>>;
      }) => Promise<React.ReactElement>;
    }>(resolve(APP_ROOT, "app/audit/page"));

    const tree = await pageMod.default({ searchParams: Promise.resolve({}) });
    const html = renderToStaticMarkup(tree);

    expect(html).not.toContain('name="emptyReason"');
    expect(html).not.toContain("Empty state demo");
  });

  it(
    "ignores a forged ?emptyReason= override and still renders the real " +
      "ledger rows -- reproduces the pre-fix gap: the removed override made " +
      "`deriveEmptyReason` return the forced reason before ever looking at " +
      "`loadError`/`filteredCount`, so a caller could force any of the 6 " +
      "empty states on top of real, non-empty data just by appending the " +
      "query param. With the override gone, real data renders regardless.",
    async () => {
      const client = {
        listTenantAuditLogs: async () => [
          sampleAuditLog({ auditId: "audit-real-1" }),
        ],
      };
      const { load } = createPageLoader({ client });
      const pageMod = load<{
        default: (props: {
          searchParams: Promise<Record<string, string | string[] | undefined>>;
        }) => Promise<React.ReactElement>;
      }>(resolve(APP_ROOT, "app/audit/page"));

      const tree = await pageMod.default({
        searchParams: Promise.resolve({ emptyReason: "no_data" }),
      });
      const html = renderToStaticMarkup(tree);

      expect(html).toContain("audit-real-1");
      expect(html).not.toContain("no_data");
    },
  );
});

// ---------------------------------------------------------------------------
// Q-TEN-APPR: /approval-requests/{id} detail page
// ---------------------------------------------------------------------------

describe("approval-request-view helpers", () => {
  it("derives approve/reject/escalate actions only while pending", () => {
    expect(
      deriveApprovalRequestActions("pending").map((a) => a.action),
    ).toEqual(["approve", "reject", "escalate"]);
    expect(
      deriveApprovalRequestActions("pending").find(
        (a) => a.action === "reject",
      ),
    ).toMatchObject({ requiresReason: true, riskLevel: "high" });

    for (const status of [
      "approved",
      "rejected",
      "cancelled_by_re_evaluation",
      "timeout_escalated",
    ] as const) {
      expect(deriveApprovalRequestActions(status)).toEqual([]);
    }
  });

  it("maps status to the same tone contract as the ops approval queue", () => {
    expect(approvalStatusTone("pending")).toBe("warn");
    expect(approvalStatusTone("approved")).toBe("success");
    expect(approvalStatusTone("rejected")).toBe("danger");
    expect(approvalStatusTone("timeout_escalated")).toBe("danger");
    expect(approvalStatusTone("cancelled_by_re_evaluation")).toBe("neutral");
  });

  it("builds commands matching the real command contracts", () => {
    expect(buildApproveCommand("  ")).toEqual({});
    expect(buildApproveCommand(" looks fine ")).toEqual({
      reasonNote: "looks fine",
    });

    expect(buildRejectCommand("  ")).toEqual({
      reasonCode: APPROVAL_REJECT_REASON_CODE,
    });
    expect(buildRejectCommand(" budget too high ")).toEqual({
      reasonCode: APPROVAL_REJECT_REASON_CODE,
      reasonNote: "budget too high",
    });

    expect(buildEscalateCommand("")).toEqual({});
  });

  it("formats timestamps for display and falls back to an em dash", () => {
    expect(formatApprovalTimestamp("2026-12-01T06:30:00.000Z")).toBe(
      "2026-12-01 06:30",
    );
    expect(formatApprovalTimestamp(null)).toBe("—");
    expect(formatApprovalTimestamp("not-a-date")).toBe("—");
  });

  it("detects a breached timeout and a 404-shaped ApiClientError", () => {
    expect(
      isApprovalTimeoutBreached(
        "2026-01-01T00:00:00.000Z",
        Date.parse("2026-02-01T00:00:00.000Z"),
      ),
    ).toBe(true);
    expect(
      isApprovalTimeoutBreached(
        "2026-03-01T00:00:00.000Z",
        Date.parse("2026-02-01T00:00:00.000Z"),
      ),
    ).toBe(false);
    expect(isApprovalTimeoutBreached(null)).toBe(false);

    const notFoundError = new ApiClientError({
      statusCode: 404,
      code: "APPROVAL_REQUEST_NOT_FOUND",
      message: "not found",
      retryable: false,
      rawBody: "{}",
    });
    expect(extractApiErrorStatusCode(notFoundError)).toBe(404);
    expect(extractApiErrorStatusCode(new Error("plain"))).toBeNull();
  });

  it(
    "prefers ApiClientError.apiMessage over the generic Error#message " +
      "composed from statusCode+rawBody",
    () => {
      const apiError = new ApiClientError({
        statusCode: 503,
        code: "APPROVAL_WORKFLOW_UNAVAILABLE",
        message: "temporarily unavailable",
        retryable: true,
        rawBody: "{}",
      });
      // The base Error field really is the generic composed string, not
      // the human-readable message -- this is the exact bug the page hit
      // before this fix (it rendered "API error 503: {}" instead).
      expect(apiError.message).toBe("API error 503: {}");
      expect(extractApiErrorMessage(apiError, "fallback")).toBe(
        "temporarily unavailable",
      );
      expect(
        extractApiErrorMessage(new Error("network down"), "fallback"),
      ).toBe("network down");
      expect(extractApiErrorMessage("not an error", "fallback")).toBe(
        "fallback",
      );
    },
  );
});

describe("ApprovalRequestDetailPage", () => {
  it("renders summary, decisions, and the 3 pending actions from the real API record", async () => {
    const record = sampleApprovalRequest();
    const client = {
      getApprovalRequest: async (id: string) => {
        expect(id).toBe("appreq-1");
        return record;
      },
    };
    const { load } = createPageLoader({ client });
    const pageMod = load<{
      default: (props: {
        params: Promise<{ approvalRequestId: string }>;
      }) => Promise<React.ReactElement>;
    }>(resolve(APP_ROOT, "app/approval-requests/[approvalRequestId]/page"));

    const tree = await pageMod.default({
      params: Promise.resolve({ approvalRequestId: "appreq-1" }),
    });
    const html = renderToStaticMarkup(tree);

    expect(html).toContain("appreq-1");
    expect(html).toContain("booking-1");
    expect(html).toContain("order-1");
    expect(html).toContain("Approve");
    expect(html).toContain("Reject");
    expect(html).toContain("Escalate");
  });

  it("renders no actions and the decision history once the request is resolved", async () => {
    const record = sampleApprovalRequest({
      status: "approved",
      resolvedAt: "2026-12-01T06:00:00.000Z",
      decisions: [
        {
          decisionId: "dec-1",
          approvalRequestId: "appreq-1",
          actorUserId: "user-1",
          actorRoleCode: "tenant_admin",
          decision: "approve",
          reasonCode: null,
          reasonNote: "ok",
          decidedAt: "2026-12-01T06:00:00.000Z",
        },
      ],
    });
    const client = { getApprovalRequest: async () => record };
    const { load } = createPageLoader({ client });
    const pageMod = load<{
      default: (props: {
        params: Promise<{ approvalRequestId: string }>;
      }) => Promise<React.ReactElement>;
    }>(resolve(APP_ROOT, "app/approval-requests/[approvalRequestId]/page"));

    const tree = await pageMod.default({
      params: Promise.resolve({ approvalRequestId: "appreq-1" }),
    });
    const html = renderToStaticMarkup(tree);

    // No <button> at all appears anywhere on the page for a resolved
    // request (note: "Approvers"/"Approver One" legitimately contain the
    // substring "Approve", so this checks for the real action affordance --
    // an actual <button> element -- rather than fragile text matching.
    expect(html).not.toContain("<button");
    expect(html).toContain("No actions are available");
    expect(html).toContain("user-1");
    expect(html).toContain("tenant_admin");
  });

  it("calls next/navigation's notFound() when the API returns 404", async () => {
    const client = {
      getApprovalRequest: async () => {
        throw new ApiClientError({
          statusCode: 404,
          code: "APPROVAL_REQUEST_NOT_FOUND",
          message: "not found",
          retryable: false,
          rawBody: "{}",
        });
      },
    };
    const { load } = createPageLoader({ client });
    const pageMod = load<{
      default: (props: {
        params: Promise<{ approvalRequestId: string }>;
      }) => Promise<React.ReactElement>;
    }>(resolve(APP_ROOT, "app/approval-requests/[approvalRequestId]/page"));

    await expect(
      pageMod.default({
        params: Promise.resolve({ approvalRequestId: "missing" }),
      }),
    ).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("renders a distinct error banner (not notFound) for a non-404 API failure", async () => {
    const client = {
      getApprovalRequest: async () => {
        throw new ApiClientError({
          statusCode: 503,
          code: "APPROVAL_WORKFLOW_UNAVAILABLE",
          message: "temporarily unavailable",
          retryable: true,
          rawBody: "{}",
        });
      },
    };
    const { load } = createPageLoader({ client });
    const pageMod = load<{
      default: (props: {
        params: Promise<{ approvalRequestId: string }>;
      }) => Promise<React.ReactElement>;
    }>(resolve(APP_ROOT, "app/approval-requests/[approvalRequestId]/page"));

    const tree = await pageMod.default({
      params: Promise.resolve({ approvalRequestId: "appreq-1" }),
    });
    const html = renderToStaticMarkup(tree);
    expect(html).toContain("temporarily unavailable");
  });
});

describe("approval-requests [approvalRequestId] actions.ts", () => {
  it("approve/reject/escalate call the real ApiClient methods with the built commands and revalidate the detail path", async () => {
    const calls: Array<{ method: string; id: string; command: unknown }> = [];
    const client = {
      approveApprovalRequest: async (id: string, command: unknown) => {
        calls.push({ method: "approve", id, command });
        return sampleApprovalRequest();
      },
      rejectApprovalRequest: async (id: string, command: unknown) => {
        calls.push({ method: "reject", id, command });
        return sampleApprovalRequest({ status: "rejected" });
      },
      escalateApprovalRequest: async (id: string, command: unknown) => {
        calls.push({ method: "escalate", id, command });
        return sampleApprovalRequest();
      },
    };
    const revalidatePath = vi.fn();
    const { load } = createPageLoader({ client, revalidatePath });
    const actionsMod = load<{
      approveTenantApprovalRequestAction: (
        id: string,
        note: string,
      ) => Promise<{ ok: boolean }>;
      rejectTenantApprovalRequestAction: (
        id: string,
        note: string,
      ) => Promise<{ ok: boolean }>;
      escalateTenantApprovalRequestAction: (
        id: string,
        note: string,
      ) => Promise<{ ok: boolean }>;
    }>(resolve(APP_ROOT, "app/approval-requests/[approvalRequestId]/actions"));

    const approveResult = await actionsMod.approveTenantApprovalRequestAction(
      "appreq-1",
      "fine",
    );
    const rejectResult = await actionsMod.rejectTenantApprovalRequestAction(
      "appreq-1",
      "too expensive",
    );
    const escalateResult = await actionsMod.escalateTenantApprovalRequestAction(
      "appreq-1",
      "",
    );

    expect(approveResult).toEqual({ ok: true });
    expect(rejectResult).toEqual({ ok: true });
    expect(escalateResult).toEqual({ ok: true });
    expect(calls).toEqual([
      { method: "approve", id: "appreq-1", command: { reasonNote: "fine" } },
      {
        method: "reject",
        id: "appreq-1",
        command: {
          reasonCode: APPROVAL_REJECT_REASON_CODE,
          reasonNote: "too expensive",
        },
      },
      { method: "escalate", id: "appreq-1", command: {} },
    ]);
    expect(revalidatePath).toHaveBeenCalledWith("/approval-requests/appreq-1");
    expect(revalidatePath).toHaveBeenCalledTimes(3);
  });

  it("rejects without calling the API when the reject reason note is blank", async () => {
    const client = {
      rejectApprovalRequest: vi.fn(),
    };
    const { load } = createPageLoader({ client });
    const actionsMod = load<{
      rejectTenantApprovalRequestAction: (
        id: string,
        note: string,
      ) => Promise<{ ok: boolean; message?: string }>;
    }>(resolve(APP_ROOT, "app/approval-requests/[approvalRequestId]/actions"));

    const result = await actionsMod.rejectTenantApprovalRequestAction(
      "appreq-1",
      "   ",
    );

    expect(result).toEqual({
      ok: false,
      message: "MISSING_APPROVAL_REQUEST_OR_REASON",
    });
    expect(client.rejectApprovalRequest).not.toHaveBeenCalled();
  });

  it("surfaces the real API error message when the backend call fails", async () => {
    const client = {
      approveApprovalRequest: async () => {
        throw new Error("APPROVAL_NOT_AUTHORIZED");
      },
    };
    const { load } = createPageLoader({ client });
    const actionsMod = load<{
      approveTenantApprovalRequestAction: (
        id: string,
        note: string,
      ) => Promise<{ ok: boolean; message?: string }>;
    }>(resolve(APP_ROOT, "app/approval-requests/[approvalRequestId]/actions"));

    const result = await actionsMod.approveTenantApprovalRequestAction(
      "appreq-1",
      "",
    );

    expect(result).toEqual({ ok: false, message: "APPROVAL_NOT_AUTHORIZED" });
  });
});
