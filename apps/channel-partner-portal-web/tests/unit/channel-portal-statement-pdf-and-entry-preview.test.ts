import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// CHANNEL-PORTAL-STATEMENT-PDF-AND-ENTRY-PREVIEW-20261209
//
// Gap: the URL index (docs/02-architecture/app-entry-url-index-20260616.md)
// claims the Channel Partner Portal offers a "channel entry configuration
// preview" and PDF statement downloads. Neither existed: the nav had only
// dashboard/usage/statements, and the statement artifact endpoint only ever
// produces CSV (confirmed in docs/02-architecture/
// phase1-artifact-production-audit-20260823.md ss2, and
// `getPartnerReferralStatementArtifact` in tenant-partner.controller.ts,
// which is content-type "text/csv" unconditionally). Backend PDF rendering
// and a referral statement confirm/dispute state machine are out of this
// task's write_scopes (apps/api/**); those are reported to Supervisor as a
// blocker rather than faked in the frontend.
//
// This suite proves: (1) the new entry-preview page renders the real
// `/api/partner/entries/:entrySlug` record end to end, with no fixture
// substitution on failure; (2) the nav now exposes that page; (3) the
// statement page still only advertises the CSV artifact DRTS actually
// produces and does not render inert PDF/confirm/dispute controls that have
// no backing API.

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
import { loadReferralEntryConfig } from "@/lib/channel-portal-data.server";
import { buildReferralPortalNav } from "@/lib/referral-portal-nav";
import { t } from "@/lib/translations";

// Transpile real Next.js TSX page modules on demand, same approach as
// channel-portal-no-fabricated-statement-data.test.ts: only the Next.js
// request/router boundary is stubbed, every production page component, data
// loader and translation executes live.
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
          usePathname: () => "/entry-preview",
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

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify({ data }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const REAL_ENTRY = {
  partnerId: "partner_ead6bf3d-e858-47cc-bfe1-5a3742524118",
  partnerCode: "yuhe",
  partnerType: "referral_channel",
  programId: "program-referral-community",
  programCode: "REFERRAL_COMMUNITY",
  tenantId: "tenant-demo-001",
  bankCode: null,
  entrySlug: "yuhe-residence",
  displayName: "法碧康物業",
  businessDispatchSubtype: "enterprise_dispatch",
  authMode: "partner_api_key",
  eligibilityMode: "none",
  entryHost: "app.fabrikam-living.example",
  entryPath: "/embed/yuhe-residence",
  themeAccent: "#0F766E",
  brandingMetadata: {
    displayName: "法碧康物業",
    themeAccent: "#0F766E",
    supportEmail: null,
    supportPhone: "0800-911-200",
  },
  eligibilityContract: null,
  status: "active",
  activeFlag: true,
  revokedAt: null,
  revokedBy: null,
  revokeReason: null,
  createdAt: "2026-08-01T05:25:49.951Z",
  updatedAt: "2026-08-01T05:25:49.951Z",
  auditMetadata: {
    source: "platform_admin_console",
    requestId: "codex-yuhe-formal-20260801-create",
    createdBy: "platform_admin",
    updatedBy: "platform_admin",
  },
};

async function renderEntryPreviewPage(): Promise<string> {
  const { default: EntryPreviewPage } = loadPortalPageModule<{
    default: () => Promise<ReactElement>;
  }>("app/entry-preview/page.tsx");
  const element = await EntryPreviewPage();
  return renderToStaticMarkup(createElement("main", null, element));
}

async function renderStatementDetailPage(): Promise<string> {
  const { default: StatementDetailPage } = loadPortalPageModule<{
    default: (props: {
      params: Promise<{ period: string }>;
    }) => Promise<ReactElement>;
  }>("app/statements/[period]/page.tsx");
  const element = await StatementDetailPage({
    params: Promise.resolve({ period: "2026-06" }),
  });
  return renderToStaticMarkup(createElement("main", null, element));
}

describe("CHANNEL-PORTAL-STATEMENT-PDF-AND-ENTRY-PREVIEW-20261209", () => {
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

  describe("nav now exposes the entry configuration preview", () => {
    it("adds an entry-preview item alongside dashboard/usage/statements", () => {
      const navZh = buildReferralPortalNav("zh");
      const entries = navZh.filter((item) => "href" in item && item.href);
      const hrefs = entries.map((item) => (item as { href?: string }).href);
      expect(hrefs).toContain("/dashboard");
      expect(hrefs).toContain("/usage");
      expect(hrefs).toContain("/statements");
      expect(hrefs).toContain("/entry-preview");

      const entryItem = entries.find(
        (item) => (item as { href?: string }).href === "/entry-preview",
      ) as { label?: unknown };
      expect(entryItem?.label).toBe(t("referral.nav.entryPreview", "zh"));
    });
  });

  describe("entry-preview loader and page: live API success", () => {
    it("loadReferralEntryConfig maps the real partner-entries record, not a fixture", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request) => {
          const pathname = new URL(input.toString()).pathname;
          expect(pathname).toBe("/api/partner/entries/yuhe-residence");
          return jsonResponse(REAL_ENTRY);
        }),
      );

      const view = await loadReferralEntryConfig();
      expect(view.source).toBe("live");
      expect(view.error).toBeNull();
      expect(view.entry).toMatchObject({
        entrySlug: "yuhe-residence",
        displayName: "法碧康物業",
        partnerCode: "yuhe",
        authMode: "partner_api_key",
        eligibilityMode: "none",
        status: "active",
      });
    });

    it("renders the real entry fields in the page without demo copy", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => jsonResponse(REAL_ENTRY)),
      );

      activeLocaleCookie = "zh";
      const html = await renderEntryPreviewPage();
      expect(html).toContain("yuhe-residence");
      expect(html).toContain("法碧康物業");
      expect(html).toContain("app.fabrikam-living.example");
      expect(html).toContain(t("referral.entryPreview.status.active", "zh"));
      expect(html).toContain(
        t("referral.entryPreview.authMode.partner_api_key", "zh"),
      );
      expect(html).not.toContain(t("referral.error.entryPreviewTitle", "zh"));
    });
  });

  describe("entry-preview loader and page: API failure has no fixture fallback", () => {
    it("loadReferralEntryConfig returns an explicit error, never a sample entry", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockRejectedValue(new Error("upstream API unavailable")),
      );

      const view = await loadReferralEntryConfig();
      expect(view.source).toBe("fallback");
      expect(view.entry).toBeNull();
      expect(view.error).toBeTruthy();
    });

    it("renders an explicit error banner instead of fabricated entry data", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockRejectedValue(new Error("connect ECONNREFUSED")),
      );

      for (const locale of ["zh", "en"] as const) {
        activeLocaleCookie = locale;
        const html = await renderEntryPreviewPage();
        expect(html).toContain(t("referral.error.entryPreviewTitle", locale));
        expect(html).not.toContain("yuhe-residence");
        expect(html).not.toContain("法碧康物業");
      }
    });
  });

  describe("statement page only advertises the artifact DRTS actually produces", () => {
    it("offers server CSV and PDF only for authoritative statement lines", async () => {
      const statement = {
        statementId: "referral-statement-yuhe-residence-2026-06",
        partnerEntrySlug: "yuhe-residence",
        period: "2026-06",
        periodStart: "2026-06-01T00:00:00.000Z",
        periodEnd: "2026-06-30T23:59:59.999Z",
        channelKey: "referral",
        direction: "drts_pays_partner",
        currency: "TWD",
        status: "due" as const,
        lines: [
          {
            tripId: "trip-scoped",
            completedAt: "2026-06-15T01:00:00Z",
            partnerEntrySlug: "yuhe-residence",
            fare: { currency: "TWD", amountMinor: 12345 },
            shareAmount: { currency: "TWD", amountMinor: 456 },
            rateType: "per_trip",
            rateValue: 456,
          },
        ],
        totals: {
          tripCount: 1,
          activeRiderCount: 1,
          gmv: { currency: "TWD", amountMinor: 12345 },
          shareTotal: { currency: "TWD", amountMinor: 456 },
        },
        artifactRef: {
          artifactId: "referral-statement-yuhe-residence-2026-06",
          kind: "referral_settlement_statement" as const,
          manifestHash: "abc123def456",
        },
        generatedAt: "2026-06-30T12:00:00.000Z",
      };

      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request) => {
          const pathname = new URL(input.toString()).pathname;
          if (pathname.endsWith("/statements/2026-06")) {
            return jsonResponse(statement);
          }
          return jsonResponse({ items: [] });
        }),
      );

      const html = await renderStatementDetailPage();
      const csvLink = html.match(
        /<a\b[^>]* data-drt-operation="channel-statement-download"[^>]*>/,
      )?.[0];
      const pdfLink = html.match(
        /<a\b[^>]* data-drt-operation="channel-statement-download-pdf"[^>]*>/,
      )?.[0];
      const artifactPath =
        "/control-plane-proxy/partner/referral/statements/2026-06/artifact";
      expect(csvLink).toContain(`href="${artifactPath}"`);
      expect(pdfLink).toContain(`href="${artifactPath}?format=pdf"`);
      expect(csvLink).not.toMatch(/\sdownload(?:[=>\s])/);
      expect(pdfLink).not.toMatch(/\sdownload(?:[=>\s])/);
      expect(html).toContain(t("referral.statements.downloadArtifact", "zh"));
      expect(html).toContain(t("referral.statements.downloadPdf", "zh"));
      statement.lines = [];
      const empty = await renderStatementDetailPage();
      expect(empty).toContain('data-drt-operation="channel-statement-download"');
      expect(empty).not.toContain("channel-statement-download-pdf");
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => jsonResponse({}, 403)),
      );
      const denied = await renderStatementDetailPage();
      expect(denied).not.toContain("channel-statement-download");
      expect(html).not.toContain(t("referral.statements.confirmReceipt", "zh"));
      expect(html).not.toContain(t("revenue.dispute", "zh"));
    });
  });
});
