import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import TenantLayout, { generateMetadata } from "@/app/[tenantSlug]/layout";
import PartnerLandingPage from "@/app/[tenantSlug]/(public)/page";
import PartnerHelpPage from "@/app/[tenantSlug]/(public)/help/page";
import PartnerEligiblePage from "@/app/[tenantSlug]/(public)/eligible/page";
import PartnerIneligiblePage from "@/app/[tenantSlug]/(public)/ineligible/page";
import PartnerInactivePage from "@/app/[tenantSlug]/(public)/inactive/page";
import PartnerManualReviewPage from "@/app/[tenantSlug]/(public)/manual_review/page";
import PartnerEligibilityRequiredPage from "@/app/[tenantSlug]/(public)/eligibility-required/page";
import { clearPartnerEntryAuthorityCacheForTests } from "@/lib/api-client";
import { PARTNER_LOCALE_COOKIE } from "@/lib/locale-config";

// Replace the Next request store and API transport. Render the actual pages
// and let the BFF resolve and normalize the entry before rendering.
let locale = "en";
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === PARTNER_LOCALE_COOKIE ? { value: locale } : undefined,
  }),
}));

afterEach(() => {
  locale = "en";
  clearPartnerEntryAuthorityCacheForTests();
  vi.unstubAllGlobals();
});

const pageProps = { params: Promise.resolve({ tenantSlug: "acme" }) };

async function renderTenant(children: ReactNode) {
  return renderToStaticMarkup(await TenantLayout({ ...pageProps, children }));
}

function useEntryAuthority({
  contact = true,
  status = 200,
  errorCode = "",
  entry = {},
} = {}) {
  const fetchEntry = vi.fn(async (input: string | URL) => {
    const path = new URL(String(input)).pathname;
    if (path !== "/api/partner/entries/acme") {
      throw new Error(`Unexpected authority request: ${path}`);
    }
    if (status !== 200) {
      return Response.json(
        {
          error: {
            code:
              errorCode ||
              (status === 404
                ? "PARTNER_ENTRY_NOT_FOUND"
                : status === 409
                  ? "PARTNER_ENTRY_INACTIVE"
                  : "PARTNER_AUTHORITY_UNAVAILABLE"),
            message: "Synthetic upstream detail",
          },
        },
        { status },
      );
    }
    return Response.json({
      data: {
        entry_slug: "acme",
        display_name: "Registry fallback name",
        program_code: "SIM-AIRPORT-0024",
        business_dispatch_subtype: "credit_card_airport_transfer",
        status: "active",
        active_flag: true,
        branding_metadata: {
          display_name: "SIM Verified Booking Brand",
          support_phone: contact ? "+886 2 5550 0123" : null,
          support_email: contact ? "booking-help@example.test" : null,
        },
        ...entry,
      },
      meta: {
        request_id: "sim-public-entry",
        timestamp: "2026-12-12T00:00:00Z",
      },
    });
  });
  vi.stubGlobal("fetch", fetchEntry);
  return fetchEntry;
}

describe("public partner booking pages", () => {
  it("renders authoritative branding and a private trip empty state on the tenant landing", async () => {
    const fetchEntry = useEntryAuthority();
    const props = {
      ...pageProps,
      searchParams: Promise.resolve({ partnerUserRef: "unverified-query-ref" }),
    };
    const markup = await renderTenant(await PartnerLandingPage(props));

    expect(markup).toContain("SIM Verified Booking Brand");
    expect(markup).toContain("SIM-AIRPORT-0024");
    expect(markup).toContain(
      "Open your original partner booking link to view your trips.",
    );
    expect(markup).toContain('href="/acme/help"');
    expect(markup).not.toContain("PB_Landing");
    expect(markup).not.toContain("unverified-query-ref");
    expect(markup).toContain(
      'data-partner-entry-request-id="sim-public-entry"',
    );
    expect(markup).toContain("+886 2 5550 0123");
    expect(markup).not.toMatch(/ACME Elite Demo|Acme Bank|24-hour|8842|••••/);
    expect(fetchEntry).toHaveBeenCalledTimes(1);
  });

  it("uses only the support contacts configured for the tenant entry", async () => {
    useEntryAuthority();
    const markup = await renderTenant(await PartnerHelpPage(pageProps));

    expect(markup).toContain("SIM Verified Booking Brand");
    expect(markup).toContain('href="tel:+886255500123"');
    expect(markup).toContain('href="mailto:booking-help@example.test"');
    expect(markup).not.toContain("24-hour hotline");
    expect(markup).not.toContain("PB_Help");
    expect(markup).not.toMatch(/ACME Elite Demo|8842|24-hour/);
  });

  it.each([
    ["zh", "此合作夥伴尚未公開客服聯絡方式。"],
    ["en", "This partner has not published a support contact."],
  ])(
    "states when an active entry has no configured support contact in %s",
    async (language, notice) => {
      useEntryAuthority({ contact: false });
      locale = language;
      const markup = await renderTenant(await PartnerHelpPage(pageProps));

      expect(markup).toContain(notice);
      expect(markup).not.toMatch(
        /0800-000-101|24 小時|24-hour|8842|艾克米銀行|Acme Bank/,
      );
      expect(markup).not.toContain("tel:");
      expect(markup).not.toContain("mailto:");
    },
  );

  it("renders a clear unavailable state during an entry authority outage", async () => {
    useEntryAuthority({ status: 503 });
    const markup = await renderTenant(await PartnerLandingPage(pageProps));

    expect(markup).toContain("Partner booking is temporarily unavailable.");
    expect(markup).not.toContain("PB_Landing");
    expect(markup).not.toContain("Synthetic upstream detail");
    expect(markup).toContain('data-partner-entry-fallback-status="503"');
    expect(markup).not.toMatch(/0800-000-101|ACME|8842|24-hour/);
  });

  it("uses the registry name and only the supplied email when the hotline is blank", async () => {
    useEntryAuthority({
      entry: {
        branding_metadata: {
          display_name: " ",
          support_phone: "  ",
          support_email: " travel+help@example.test ",
        },
        program_code: null,
      },
    });
    const help = await renderTenant(await PartnerHelpPage(pageProps));
    const landing = await renderTenant(await PartnerLandingPage(pageProps));
    expect(help).toContain('href="mailto:travel%2Bhelp@example.test"');
    expect(help).not.toContain("tel:");
    expect(landing).toContain("Registry fallback name");
    expect(landing + help).not.toMatch(/0800-000-101|8842|ACME|SIM-AIRPORT/);
    const metadata = await generateMetadata(pageProps);
    expect(metadata.title).toContain("Registry fallback name");
    expect(metadata.description).not.toContain("卡友禮賓接送");
  });

  it("keeps the no-contact notice when branding metadata is missing", async () => {
    useEntryAuthority({ entry: { branding_metadata: null } });
    const markup = await renderTenant(await PartnerHelpPage(pageProps));
    expect(markup).toContain("Registry fallback name");
    expect(markup).toContain(
      "This partner has not published a support contact.",
    );
    expect(markup).not.toMatch(/0800-000-101|8842|mailto:|tel:/);
  });

  it.each([
    ["an outage", { status: 503 }],
    [
      "a missing name",
      { entry: { display_name: " ", branding_metadata: null } },
    ],
    ["a different entry", { entry: { entry_slug: "other-entry" } }],
  ] as const)(
    "does not substitute template or other tenant data during %s",
    async (_, options) => {
      useEntryAuthority(options);
      const markup = await renderTenant(await PartnerHelpPage(pageProps));
      expect(markup).toContain("Partner booking is temporarily unavailable.");
      expect(markup).not.toMatch(
        /0800-000-101|8842|ACME|SIM Verified|mailto:|tel:/,
      );
      const metadata = await generateMetadata(pageProps);
      expect(metadata.title).toBe("Partner Booking");
      expect(metadata.description).not.toContain("卡友禮賓接送");
    },
  );

  it("does not serve a reference landing for a missing entry", async () => {
    useEntryAuthority({ status: 404 });
    await expect(PartnerLandingPage(pageProps)).rejects.toMatchObject({
      digest: "NEXT_HTTP_ERROR_FALLBACK;404",
    });
  });

  it("does not publish a template brand in metadata for a missing entry", async () => {
    useEntryAuthority({ status: 404 });
    const metadata = await generateMetadata(pageProps);
    expect(metadata.title).toBe("Partner Booking");
    expect(metadata.description).not.toContain("卡友禮賓接送");
  });

  it("keeps the inactive gate for an inactive entry", async () => {
    useEntryAuthority({ status: 409 });
    await expect(PartnerHelpPage(pageProps)).rejects.toMatchObject({
      digest: expect.stringContaining("/acme/inactive"),
    });
  });

  it.each(["PARTNER_ENTRY_REVOKED", "NOT_FOUND"])(
    "keeps %s on the public 404 path",
    async (errorCode) => {
      useEntryAuthority({ status: 404, errorCode });
      await expect(PartnerHelpPage(pageProps)).rejects.toMatchObject({
        digest: "NEXT_HTTP_ERROR_FALLBACK;404",
      });
      await expect(renderTenant(null)).rejects.toMatchObject({
        digest: "NEXT_HTTP_ERROR_FALLBACK;404",
      });
      expect((await generateMetadata(pageProps)).title).toBe("Partner Booking");
    },
  );

  it("does not advertise inactive entry details even in a successful envelope", async () => {
    useEntryAuthority({ entry: { active_flag: false } });
    await expect(PartnerLandingPage(pageProps)).rejects.toMatchObject({
      digest: expect.stringContaining("/acme/inactive"),
    });
    expect(await renderTenant(null)).not.toMatch(/ACME|SIM Verified|5550|8842/);
    expect((await generateMetadata(pageProps)).title).toBe("Partner Booking");
  });
});

describe("public eligibility gates", () => {
  it("preserves the verified booking link without sample card details", async () => {
    useEntryAuthority();
    const markup = await renderTenant(
      await PartnerEligiblePage({
        ...pageProps,
        searchParams: Promise.resolve({
          eligibilityVerificationId: "elig-012",
        }),
      }),
    );
    expect(markup).toContain("Eligibility approved");
    expect(markup).toContain(
      'href="/acme/book?eligibilityVerificationId=elig-012"',
    );
    expect(markup).not.toMatch(/8842|••••|ACME Elite Demo/);
  });

  it.each([
    ["Benefit eligibility denied", PartnerIneligiblePage, "/acme/eligibility"],
    ["Manual review required", PartnerManualReviewPage, "/acme/help"],
    [
      "Verification required",
      PartnerEligibilityRequiredPage,
      "/acme/eligibility",
    ],
  ] as const)(
    "keeps %s blocked without the sample card preview",
    async (title, page, href) => {
      useEntryAuthority({ contact: false });
      const markup = await renderTenant(await page(pageProps));
      expect(markup).toContain(title);
      expect(markup).toContain(`href="${href}"`);
      expect(markup).not.toContain('href="/acme/book');
      expect(markup).not.toMatch(/0800-000-101|8842|EXCLUSIVE|>eligible</);
    },
  );

  it("routes an inactive public 404 to the gate without a sample identity", async () => {
    useEntryAuthority({ status: 404, errorCode: "PARTNER_ENTRY_INACTIVE" });
    await expect(PartnerHelpPage(pageProps)).rejects.toMatchObject({
      digest: expect.stringContaining("/acme/inactive"),
    });
    const markup = await renderTenant(await PartnerInactivePage(pageProps));
    expect(markup).toContain("Partner entry inactive");
    expect(markup).toContain(
      'data-partner-entry-fallback-code="PARTNER_ENTRY_INACTIVE"',
    );
    expect(markup).not.toContain('href="/acme/book');
    expect(markup).not.toMatch(/0800-000-101|8842|ACME|EXCLUSIVE|>eligible</);
  });
});
