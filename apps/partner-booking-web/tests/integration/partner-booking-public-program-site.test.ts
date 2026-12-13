/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import Selector from "@/app/[tenantSlug]/program/page";
import Embed from "@/app/[tenantSlug]/program/embed/page";
import ProgramSite from "@/app/[tenantSlug]/program/site/page";
import SiteScreen from "@/app/[tenantSlug]/program/site/[screen]/page";
import { clearPartnerEntryAuthorityCacheForTests } from "@/lib/api-client";

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
}));

afterEach(() => {
  cleanup();
  clearPartnerEntryAuthorityCacheForTests();
  vi.unstubAllGlobals();
});

it.each([
  ["acme", "credit_card_airport_transfer"],
  ["tailspin", "insurance_replacement_vehicle"],
  ["adventureworks", "travel_agency_transfer"],
])(
  "keeps %s and direct state links closed without a partner session",
  async (tenantSlug, subtype) => {
    const mode =
      tenantSlug === "acme" ? "bank_card_inline" : "reference_required";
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
