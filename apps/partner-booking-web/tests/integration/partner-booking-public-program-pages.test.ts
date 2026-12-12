import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import PartnerLandingPage from "@/app/[tenantSlug]/(public)/page";
import PartnerHelpPage from "@/app/[tenantSlug]/(public)/help/page";
import { clearPartnerEntryAuthorityCacheForTests } from "@/lib/api-client";
import { PARTNER_LOCALE_COOKIE } from "@/lib/locale-config";

// Replace the Next request store and API transport. Render the actual pages
// and let the BFF resolve and normalize the entry before rendering.
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === PARTNER_LOCALE_COOKIE ? { value: "en" } : undefined,
  }),
}));

afterEach(() => {
  clearPartnerEntryAuthorityCacheForTests();
  vi.unstubAllGlobals();
});

const pageProps = { params: Promise.resolve({ tenantSlug: "acme" }) };

function useEntryAuthority({ contact = true, status = 200 } = {}) {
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
              status === 404
                ? "PARTNER_ENTRY_NOT_FOUND"
                : status === 409
                  ? "PARTNER_ENTRY_INACTIVE"
                  : "PARTNER_AUTHORITY_UNAVAILABLE",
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
    const markup = renderToStaticMarkup(await PartnerLandingPage(props));

    expect(markup).toContain("SIM Verified Booking Brand");
    expect(markup).toContain("SIM-AIRPORT-0024");
    expect(markup).toContain(
      "Open your original partner booking link to view your trips.",
    );
    expect(markup).toContain('href="/acme/help"');
    expect(markup).not.toContain("PB_Landing");
    expect(markup).not.toContain("unverified-query-ref");
    expect(fetchEntry).toHaveBeenCalledTimes(1);
  });

  it("uses only the support contacts configured for the tenant entry", async () => {
    useEntryAuthority();
    const markup = renderToStaticMarkup(await PartnerHelpPage(pageProps));

    expect(markup).toContain("SIM Verified Booking Brand");
    expect(markup).toContain('href="tel:+886255500123"');
    expect(markup).toContain('href="mailto:booking-help@example.test"');
    expect(markup).not.toContain("24-hour hotline");
    expect(markup).not.toContain("PB_Help");
  });

  it("states when an active entry has no configured support contact", async () => {
    useEntryAuthority({ contact: false });
    const markup = renderToStaticMarkup(await PartnerHelpPage(pageProps));

    expect(markup).toContain(
      "This partner has not published a support contact.",
    );
    expect(markup).not.toContain("tel:");
    expect(markup).not.toContain("mailto:");
  });

  it("renders a clear unavailable state during an entry authority outage", async () => {
    useEntryAuthority({ status: 503 });
    const markup = renderToStaticMarkup(await PartnerLandingPage(pageProps));

    expect(markup).toContain("Partner booking is temporarily unavailable.");
    expect(markup).not.toContain("PB_Landing");
    expect(markup).not.toContain("Synthetic upstream detail");
  });

  it("does not serve a reference landing for a missing entry", async () => {
    useEntryAuthority({ status: 404 });
    await expect(PartnerLandingPage(pageProps)).rejects.toMatchObject({
      digest: "NEXT_HTTP_ERROR_FALLBACK;404",
    });
  });

  it("keeps the inactive gate for a revoked entry", async () => {
    useEntryAuthority({ status: 409 });
    await expect(PartnerHelpPage(pageProps)).rejects.toMatchObject({
      digest: expect.stringContaining("/acme/inactive"),
    });
  });
});
