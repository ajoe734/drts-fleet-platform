import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let activeLocaleCookie: string | undefined = "zh";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({
    get: (name: string) =>
      name === "drts-locale-v2" && activeLocaleCookie
        ? { value: activeLocaleCookie }
        : undefined,
  }),
}));

import * as uiWeb from "@drts/ui-web";
import * as channelData from "@/lib/channel-portal-data.server";
import {
  loadReferralDashboard,
  loadReferralRevenue,
  loadReferralStatementDetail,
  loadReferralStatements,
  loadReferralUsage,
} from "@/lib/channel-portal-data.server";
import {
  FX_REFERRAL_DASHBOARD,
  FX_REFERRAL_STATEMENT_LINES,
  FX_REFERRAL_STATEMENTS,
  FX_REFERRAL_USAGE_DAILY,
  FX_REFERRAL_USAGE_PERIODS,
} from "@/lib/referral-portal-fixtures";
import { t } from "@/lib/translations";

// Transpile real Next.js TSX page modules on demand because channel-partner-portal-web
// uses `jsx: "preserve"` for Next.js and its vitest.config.ts has no React plugin.
// Only Next.js request/router boundaries (`next/headers`, `next/navigation`) are stubbed;
// all production page components, data loaders, tables, and translations execute live.
function loadPortalPageModule<T>(relativePagePath: string): T {
  const appRoot = resolve(import.meta.dirname, "../..");
  const cache = new Map<string, { exports: unknown }>();

  function load(targetPath: string): unknown {
    const file = [targetPath, `${targetPath}.ts`, `${targetPath}.tsx`].find(
      (candidate) => {
        try {
          return statSync(candidate).isFile();
        } catch {
          return false;
        }
      },
    );
    if (!file) {
      throw new Error(`Missing production module: ${targetPath}`);
    }
    if (cache.has(file)) {
      return cache.get(file)!.exports;
    }
    const mod = { exports: {} };
    cache.set(file, mod);
    const transpiled = ts.transpileModule(readFileSync(file, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    }).outputText;

    const requireLocal = (id: string): unknown => {
      if (id === "@drts/ui-web") return uiWeb;
      if (id === "@/lib/channel-portal-data.server") return channelData;
      if (id === "next/headers") {
        return {
          headers: async () => new Headers(),
          cookies: async () => ({
            get: (name: string) =>
              name === "drts-locale-v2" && activeLocaleCookie
                ? { value: activeLocaleCookie }
                : undefined,
          }),
        };
      }
      if (id === "next/navigation") {
        return {
          useRouter: () => ({ push: vi.fn() }),
          usePathname: () => "/dashboard",
          useSearchParams: () => new URLSearchParams(),
        };
      }
      if (id === "next/link") {
        return {
          default: ({
            href,
            children,
            ...rest
          }: {
            href: string;
            children?: unknown;
          }) => createElement("a", { href, ...rest }, children as never),
        };
      }
      if (id.startsWith("@/")) return load(resolve(appRoot, id.slice(2)));
      if (id.startsWith(".")) return load(resolve(dirname(file), id));
      return createRequire(file)(id);
    };

    new Function("exports", "require", "module", transpiled)(
      mod.exports,
      requireLocal,
      mod,
    );
    return mod.exports;
  }

  return load(resolve(appRoot, relativePagePath)) as T;
}

const FABRICATED_ROUTES = [
  "社區 → 台北車站",
  "社區 → 內湖科技園區",
  "信義威秀 → 社區",
  "社區 → 台北榮總",
  "松山機場 → 社區",
];

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify({ data }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeStatement(
  lines: Array<Record<string, unknown>>,
  period = "2026-06",
) {
  return {
    statementId: `referral-statement-yuhe-residence-${period}`,
    partnerEntrySlug: "yuhe-residence",
    period,
    periodStart: `${period}-01T00:00:00.000Z`,
    periodEnd: `${period}-30T23:59:59.999Z`,
    channelKey: "referral",
    direction: "drts_pays_partner",
    currency: "TWD",
    status: "due" as const,
    lines,
    totals: {
      tripCount: lines.length,
      activeRiderCount: lines.length,
      gmv: { currency: "TWD", amountMinor: 50000 },
      shareTotal: { currency: "TWD", amountMinor: 7500 },
    },
    artifactRef: {
      artifactId: `referral-statement-yuhe-residence-${period}`,
      kind: "referral_settlement_statement" as const,
      manifestHash: "abc123def456",
    },
    generatedAt: `${period}-30T12:00:00.000Z`,
  };
}

async function renderDashboardPage(period?: string): Promise<string> {
  const { default: ReferralDashboardPage } = loadPortalPageModule<{
    default: (props: {
      searchParams?: Promise<{ period?: string }>;
    }) => Promise<ReactElement>;
  }>("app/dashboard/page.tsx");
  const element = await ReferralDashboardPage(
    period ? { searchParams: Promise.resolve({ period }) } : {},
  );
  return renderToStaticMarkup(createElement("main", null, element));
}

async function renderUsagePage(): Promise<string> {
  const { default: ReferralUsagePage } = loadPortalPageModule<{
    default: () => Promise<ReactElement>;
  }>("app/usage/page.tsx");
  const element = await ReferralUsagePage();
  return renderToStaticMarkup(createElement("main", null, element));
}

describe("CHANNEL-PORTAL-NO-FABRICATED-STATEMENT-DATA-20261209", () => {
  beforeEach(() => {
    activeLocaleCookie = "zh";
    vi.stubEnv("DRTS_API_URL", "http://channel-portal.test");
    vi.stubEnv("DRTS_API_AUTH_AUDIENCE", "");
    vi.stubEnv("DRTS_ENV", "");
    vi.stubEnv("DRTS_CHANNEL_PORTAL_DEMO_MODE", "");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  describe("API success with real masked route and rider data", () => {
    it("displays real API-provided route and masked rider fields without fabricating values", async () => {
      const statement = makeStatement([
        {
          tripId: "TRIP-REAL-001",
          completedAt: "2026-06-15T09:30:00.000Z",
          partnerEntrySlug: "yuhe-residence",
          fare: { currency: "TWD", amountMinor: 32000 },
          rateType: "percent",
          rateValue: 15,
          shareAmount: { currency: "TWD", amountMinor: 4800 },
          route: "Banqiao Station → Taoyuan Airport T2",
          maskedRider: "RIDER-••••9K1",
        },
        {
          tripId: "TRIP-REAL-002",
          completedAt: "2026-06-15T14:15:00.000Z",
          partnerEntrySlug: "yuhe-residence",
          fare: { currency: "TWD", amountMinor: 18000 },
          rateType: "percent",
          rateValue: 15,
          shareAmount: { currency: "TWD", amountMinor: 2700 },
          pickupLabel: "Xindian District",
          dropoffLabel: "Taipei 101",
          riderRef: "RIDER-••••9K1",
        },
      ]);

      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request) => {
          const pathname = new URL(input.toString()).pathname;
          if (pathname.endsWith("/usage")) {
            return jsonResponse({
              items: [
                {
                  partnerEntrySlug: "yuhe-residence",
                  period: "2026-06",
                  activeUserCount: 1,
                  tripCount: 2,
                  gmv: { currency: "TWD", amountMinor: 50000 },
                },
              ],
            });
          }
          if (pathname.endsWith("/statements")) {
            return jsonResponse({ items: [statement] });
          }
          if (pathname.endsWith("/statements/2026-06")) {
            return jsonResponse(statement);
          }
          return jsonResponse({ items: [] });
        }),
      );

      const detail = await loadReferralStatementDetail("2026-06");
      expect(detail.source).toBe("live");
      expect(detail.statement?.lines[0]).toMatchObject({
        trip: "TRIP-REAL-001",
        route: "Banqiao Station → Taoyuan Airport T2",
        rider: "RIDER-••••9K1",
      });
      expect(detail.statement?.lines[1]).toMatchObject({
        trip: "TRIP-REAL-002",
        route: "Xindian District → Taipei 101",
        rider: "RIDER-••••9K1",
      });

      const usage = await loadReferralUsage();
      expect(usage.source).toBe("live");
      expect(usage.tripRows[0]?.route).toBe(
        "Banqiao Station → Taoyuan Airport T2",
      );
      expect(usage.tripRows[0]?.rider).toBe("RIDER-••••9K1");
      expect(usage.dailyRows[0]).toMatchObject({
        day: "2026-06-15",
        users: "1",
        trips: "2",
      });
    });
  });

  describe("API success with missing route and rider fields", () => {
    it("renders localized '未提供' in zh and 'Not provided' in en instead of hashed routes or '住戶 ••••'", async () => {
      const statement = makeStatement([
        {
          tripId: "TRIP-MISSING-77A",
          completedAt: "2026-06-16T10:00:00.000Z",
          partnerEntrySlug: "yuhe-residence",
          fare: { currency: "TWD", amountMinor: 25000 },
          rateType: "percent",
          rateValue: 15,
          shareAmount: { currency: "TWD", amountMinor: 3750 },
        },
        {
          tripId: "TRIP-BLANK-88B",
          completedAt: "2026-06-16T11:30:00.000Z",
          partnerEntrySlug: "yuhe-residence",
          fare: { currency: "TWD", amountMinor: 25000 },
          rateType: "percent",
          rateValue: 15,
          shareAmount: { currency: "TWD", amountMinor: 3750 },
          route: "   ",
          maskedRider: "",
        },
      ]);

      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request) => {
          const pathname = new URL(input.toString()).pathname;
          if (pathname.endsWith("/usage")) {
            return jsonResponse({
              items: [
                {
                  partnerEntrySlug: "yuhe-residence",
                  period: "2026-06",
                  activeUserCount: 2,
                  tripCount: 2,
                  gmv: { currency: "TWD", amountMinor: 50000 },
                },
              ],
            });
          }
          if (pathname.endsWith("/statements")) {
            return jsonResponse({ items: [statement] });
          }
          if (pathname.endsWith("/statements/2026-06")) {
            return jsonResponse(statement);
          }
          return jsonResponse({ items: [] });
        }),
      );

      activeLocaleCookie = "zh";
      const zhDetail = await loadReferralStatementDetail("2026-06");
      expect(zhDetail.source).toBe("live");
      for (const line of zhDetail.statement!.lines) {
        expect(line.route).toBe("未提供");
        expect(line.rider).toBe("未提供");
        expect(FABRICATED_ROUTES).not.toContain(line.route);
        expect(line.rider).not.toContain("住戶");
      }

      const zhUsage = await loadReferralUsage();
      expect(zhUsage.tripRows[0]?.route).toBe("未提供");
      expect(zhUsage.tripRows[0]?.rider).toBe("未提供");
      expect(zhUsage.dailyRows[0]?.users).toBe("—");

      const zhUsageHtml = await renderUsagePage();
      expect(zhUsageHtml).toContain("未提供");
      expect(zhUsageHtml).not.toContain("住戶 ••••");
      for (const route of FABRICATED_ROUTES) {
        expect(zhUsageHtml).not.toContain(route);
      }

      activeLocaleCookie = "en";
      const enDetail = await loadReferralStatementDetail("2026-06");
      expect(enDetail.source).toBe("live");
      for (const line of enDetail.statement!.lines) {
        expect(line.route).toBe("Not provided");
        expect(line.rider).toBe("Not provided");
        expect(line.route).not.toMatch(/[\u4e00-\u9fff]/);
        expect(line.rider).not.toMatch(/[\u4e00-\u9fff]/);
      }

      const enStatements = await loadReferralStatements();
      expect(enStatements.rows[0]?.lines[0]?.route).toBe("Not provided");
      expect(enStatements.rows[0]?.lines[0]?.rider).toBe("Not provided");

      const enUsageHtml = await renderUsagePage();
      expect(enUsageHtml).toContain("Not provided");
      expect(enUsageHtml).not.toContain("住戶 ••••");
      expect(enUsageHtml).not.toContain("未提供");
      for (const route of FABRICATED_ROUTES) {
        expect(enUsageHtml).not.toContain(route);
      }
    });
  });

  describe("API failure returns explicit error state without fixture substitution", () => {
    it("does not substitute FX_REFERRAL_* fixtures on API failure in data loaders", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockRejectedValue(new Error("upstream API unavailable")),
      );

      const dashboard = await loadReferralDashboard();
      expect(dashboard.source).toBe("fallback");
      expect(dashboard.summary).toBeNull();
      expect(dashboard.periods).toEqual([]);
      expect(dashboard.error).toBeTruthy();
      expect(dashboard.demoMode).toBe(false);

      const dashboardWithFixturePeriod = await loadReferralDashboard("2026-05");
      expect(dashboardWithFixturePeriod.summary).toBeNull();
      expect(dashboardWithFixturePeriod.periods).toEqual([]);
      expect(dashboardWithFixturePeriod.error).toBeTruthy();

      const usage = await loadReferralUsage();
      expect(usage.source).toBe("fallback");
      expect(usage.periods).toEqual([]);
      expect(usage.dailyRows).toEqual([]);
      expect(usage.tripRows).toEqual([]);
      expect(usage.error).toBeTruthy();
      expect(usage.demoMode).toBe(false);

      const revenue = await loadReferralRevenue();
      expect(revenue.source).toBe("fallback");
      expect(revenue.rows).toEqual([]);
      expect(revenue.error).toBeTruthy();

      const statements = await loadReferralStatements();
      expect(statements.source).toBe("fallback");
      expect(statements.rows).toEqual([]);
      expect(statements.error).toBeTruthy();
      expect(statements.demoMode).toBe(false);

      const detail = await loadReferralStatementDetail("2026-05");
      expect(detail.source).toBe("fallback");
      expect(detail.statement).toBeNull();
      expect(detail.error).toBeTruthy();
      expect(detail.demoMode).toBe(false);
    });

    it("renders explicit error state in Dashboard and Usage pages without fixture figures", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockRejectedValue(new Error("connect ECONNREFUSED")),
      );

      for (const locale of ["zh", "en"] as const) {
        activeLocaleCookie = locale;

        const dashboardHtml = await renderDashboardPage();
        expect(dashboardHtml).toContain(
          t("referral.error.dashboardTitle", locale),
        );
        expect(dashboardHtml).toContain(
          t("referral.error.dashboardBody", locale),
        );
        expect(dashboardHtml).not.toContain(FX_REFERRAL_DASHBOARD.gmv);
        expect(dashboardHtml).not.toContain(
          FX_REFERRAL_DASHBOARD.estimatedShare,
        );
        expect(dashboardHtml).not.toContain(FX_REFERRAL_DASHBOARD.statementId);

        const usageHtml = await renderUsagePage();
        expect(usageHtml).toContain(t("referral.error.usageTitle", locale));
        expect(usageHtml).toContain(t("referral.error.usageBody", locale));
        expect(usageHtml).not.toContain(FX_REFERRAL_STATEMENT_LINES[0]!.trip);
        expect(usageHtml).not.toContain(FX_REFERRAL_USAGE_DAILY[0]!.gmv);
        expect(usageHtml).not.toContain(FX_REFERRAL_USAGE_PERIODS[0]!.gmv);
      }
    });

    it("allows fixtures only in explicit non-production demo mode and stays fail-closed in production/staging", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockRejectedValue(new Error("offline in demo")),
      );

      vi.stubEnv("DRTS_CHANNEL_PORTAL_DEMO_MODE", "true");
      vi.stubEnv("DRTS_ENV", "local");

      const demoDashboard = await loadReferralDashboard();
      expect(demoDashboard.source).toBe("fallback");
      expect(demoDashboard.demoMode).toBe(true);
      expect(demoDashboard.error).toBeNull();
      expect(demoDashboard.summary).toEqual(FX_REFERRAL_DASHBOARD);
      expect(demoDashboard.periods).toEqual(FX_REFERRAL_USAGE_PERIODS);

      const demoDashboardHtml = await renderDashboardPage();
      expect(demoDashboardHtml).toContain(t("referral.demoNotice", "zh"));

      const demoUsageHtml = await renderUsagePage();
      expect(demoUsageHtml).toContain(t("referral.demoNotice", "zh"));

      const demoStatements = await loadReferralStatements();
      expect(demoStatements.demoMode).toBe(true);
      expect(demoStatements.rows).toEqual(FX_REFERRAL_STATEMENTS);

      vi.stubEnv("DRTS_ENV", "production");
      vi.stubEnv(
        "DRTS_PARTNER_ID",
        "partner_ead6bf3d-e858-47cc-bfe1-5a3742524118",
      );
      vi.stubEnv("DRTS_TENANT_ID", "tenant-demo-001");
      vi.stubEnv("DRTS_PARTNER_PROGRAM_ID", "program-referral-community");
      vi.stubEnv("DRTS_PARTNER_ENTRY_SLUG", "yuhe-residence");

      const prodDashboard = await loadReferralDashboard();
      expect(prodDashboard.demoMode).toBe(false);
      expect(prodDashboard.summary).toBeNull();
      expect(prodDashboard.periods).toEqual([]);
      expect(prodDashboard.error).toBeTruthy();

      vi.stubEnv("DRTS_ENV", "staging");
      const stagingStatements = await loadReferralStatements();
      expect(stagingStatements.demoMode).toBe(false);
      expect(stagingStatements.rows).toEqual([]);
      expect(stagingStatements.error).toBeTruthy();
    });
  });
});
