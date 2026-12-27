/** @vitest-environment jsdom */
import type { BusinessDispatchSubtype } from "@drts/contracts";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import Selector from "@/app/[tenantSlug]/program/page";
import Embed from "@/app/[tenantSlug]/program/embed/page";
import ProgramSite from "@/app/[tenantSlug]/program/site/page";
import SiteScreen from "@/app/[tenantSlug]/program/site/[screen]/page";
import { clearPartnerEntryAuthorityCacheForTests } from "@/lib/api-client";
import { PARTNER_LOCALE_COOKIE } from "@/lib/locale-config";
import { LanguageProvider } from "@/lib/i18n";
import { AIRPORT_BANK_ORDER } from "@/lib/airport-site-data";

vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh: vi.fn() }),
}));

let locale: "en" | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (key: string) =>
      key === PARTNER_LOCALE_COOKIE && locale ? { value: locale } : undefined,
  }),
}));

afterEach(() => {
  locale = undefined;
  cleanup();
  clearPartnerEntryAuthorityCacheForTests();
  vi.unstubAllGlobals();
});

function mockActiveEntry(tenantSlug: string, subtype: BusinessDispatchSubtype) {
  const mode =
    subtype === "credit_card_airport_transfer"
      ? "bank_card_inline"
      : "reference_required";
  const fetch = vi.fn<(url: string) => Promise<Response>>(async () =>
    Response.json({
      data: {
        entrySlug: tenantSlug,
        tenantId: "tenant",
        partnerId: "partner",
        programId: "program",
        displayName: "SIM persisted partner",
        status: "active",
        activeFlag: true,
        businessDispatchSubtype: subtype,
        eligibilityMode: mode,
        authMode: "partner_api_key",
        eligibilityContract: {
          contractId: "sim",
          eligibilityMode: mode,
          adapterKind:
            mode === "bank_card_inline"
              ? "issuer_card_lookup"
              : "issuer_reference_lookup",
          adapterCode: "sim",
          adapterVersion: "v1",
        },
      },
      meta: { requestId: "sim", timestamp: "2026-12-12T00:00:00Z" },
    }),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

it.each(["zh", "en"] as const)(
  "shows manual flight changes, per-booking deadlines and illustrative fees in %s",
  async (language) => {
    const en = language === "en";
    locale = en ? "en" : undefined;
    for (const tenantSlug of AIRPORT_BANK_ORDER) {
      const fetch = mockActiveEntry(tenantSlug, "credit_card_airport_transfer");
      const form = await Embed({
        params: Promise.resolve({ tenantSlug }),
        searchParams: Promise.resolve({ partnerUserRef: "SIM-preview" }),
      });
      const { container, unmount } = render(
        createElement(LanguageProvider, {
          defaultLocale: language,
          children: form,
        }),
      );
      expect(container.textContent).toContain(
        en ? "cancellation and change deadlines" : "取消與改期期限",
      );
      expect(container.textContent).toContain(
        en ? "Report flight changes to support" : "航班異動請聯絡客服",
      );
      expect(container.textContent).toContain(en ? "waiting fees" : "等候費用");
      expect(container.textContent).not.toMatch(
        /自動追蹤|自動同步航班|延誤自動順延|免費等候|3 小時內取消|live flight tracking|auto-rescheduled/i,
      );
      fireEvent.click(
        screen.getByRole("button", { name: en ? "Start booking" : "開始預約" }),
      );
      fireEvent.click(
        screen.getByRole("button", {
          name: en ? "Continue to review" : "前往確認",
        }),
      );
      expect(container.textContent).toContain(
        en ? "The figures above are examples" : "以上金額為模擬示意",
      );
      expect(container.textContent).toContain(
        en ? "Subject to issuer confirmation" : "待發卡機構確認",
      );
      expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
        "/api/partner/entries/" + tenantSlug,
      ]);
      unmount();
    }
  },
);

it.each([
  ["acme", "credit_card_airport_transfer"],
  ["tailspin", "insurance_replacement_vehicle"],
  ["adventureworks", "travel_agency_transfer"],
] as const)(
  "keeps %s and direct state links closed without a partner session",
  async (tenantSlug, subtype) => {
    const fetch = mockActiveEntry(tenantSlug, subtype);
    const query = {
      searchParams: Promise.resolve({
        partnerUserRef: "self-reported",
        eligibilityVerificationId: "forged",
        cardholderName: "untrusted",
      }),
    };
    for (const segment of [
      "",
      "landing",
      "eligibility",
      "review",
      "success",
      "tracking",
    ]) {
      const props = {
        params: Promise.resolve({ tenantSlug, screen: segment }),
        ...query,
      };
      const { container, unmount } = render(
        await (segment ? SiteScreen(props) : ProgramSite(props)),
      );
      expect(container.textContent).toContain("請回到合作夥伴登入");
      expect(container.innerHTML).not.toMatch(
        /untrusted|self-reported|forged|8842|BR198|0912-555-401|已將您的需求送至派車中心|預約成功|program\/site\/success/,
      );
      expect(screen.queryByRole("button")).toBeNull();
      unmount();
    }
    const params = Promise.resolve({ tenantSlug });
    const selector = render(await Selector({ params }));
    expect(selector.container.textContent).toContain("SIM persisted partner");
    expect(
      selector.container.querySelector('a[href$="/program/site"]'),
    ).toBeTruthy();
    expect(
      Boolean(selector.container.querySelector('a[href$="/program/embed"]')),
    ).toBe(tenantSlug === "acme");
    selector.unmount();
    if (tenantSlug === "acme") {
      const embed = render(
        await Embed({ params, searchParams: Promise.resolve({}) }),
      );
      expect(
        embed.container.querySelector('[data-program-surface="embed"]')
          ?.textContent,
      ).toContain("未偵測到銀行登入");
      embed.unmount();
    } else if (tenantSlug === "tailspin") {
      for (const segment of [
        "insurance_policy",
        "insurance_replacement_vehicle",
        "insurance_roster",
        "insurance_pending",
        "insurance_missing",
        "insurance_expired",
        "insurance_cancelled",
      ]) {
        const view = render(
          await SiteScreen({
            params: Promise.resolve({ tenantSlug, screen: segment }),
          }),
        );
        expect(
          view.container.querySelector('[data-program-state="' + segment + '"]')
            ?.textContent,
        ).toContain("此連結無法顯示個人資格結果");
        expect(view.container.innerHTML).not.toMatch(
          /POL-558|CLM-2026|<form|預約成功/,
        );
        view.unmount();
      }
    }
    for (const call of fetch.mock.calls) {
      expect(new URL(call[0]).pathname).toBe(
        "/api/partner/entries/" + tenantSlug,
      );
    }
  },
);

it.each([
  [
    "bank-demo-alpha-airport",
    "credit_card_airport_transfer",
    "landing",
    "Credit-card airport transfer",
  ],
  [
    "tailspin",
    "insurance_replacement_vehicle",
    "insurance_policy",
    "Insurance replacement vehicle",
  ],
  [
    "adventureworks",
    "travel_agency_transfer",
    "review",
    "Travel agency transfer",
  ],
] as const)(
  "localizes the anonymous %s site from the English locale cookie",
  async (tenantSlug, subtype, segment, title) => {
    locale = "en";
    const fetch = mockActiveEntry(tenantSlug, subtype);
    const { container } = render(
      await SiteScreen({
        params: Promise.resolve({ tenantSlug, screen: segment }),
      }),
    );
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(title);
    const status = screen.getByRole("status");
    if (segment === "insurance_policy") {
      expect(status.dataset.programState).toBe(segment);
      expect(status.textContent).toContain("Booking help for Policy check");
      expect(status.textContent).toContain(
        "This link does not show an individual eligibility decision.",
      );
    } else {
      expect(status.textContent).toBe(
        "Sign in with your partner and reopen the booking link.",
      );
    }
    expect(
      screen.getByRole("link", { name: "Booking help" }).getAttribute("href"),
    ).toBe(`/${tenantSlug}/help`);
    expect(container.textContent).not.toMatch(
      /請回到合作夥伴登入|保單驗證|預約協助|View eligibility|Policy eligibility failed|Group transfer · segment 1/,
    );
    expect(container.querySelector("form, button")).toBeNull();
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      `/api/partner/entries/${tenantSlug}`,
    ]);
  },
);
