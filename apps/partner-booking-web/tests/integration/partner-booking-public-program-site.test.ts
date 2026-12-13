/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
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
    const fetch = vi.fn(async () =>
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
    for (const call of fetch.mock.calls as unknown as [string, RequestInit][]) {
      expect(new URL(call[0]).pathname).toBe(
        "/api/partner/entries/" + tenantSlug,
      );
    }
  },
);
