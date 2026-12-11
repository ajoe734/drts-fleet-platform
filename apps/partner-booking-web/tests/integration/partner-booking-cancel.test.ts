// Finite page + real BFF unit transport. Not hosted auth/HTTP/PG evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import ConfirmedPage from "@/app/[tenantSlug]/(authenticated)/confirmed/page";
import ReceiptPage from "@/app/[tenantSlug]/(authenticated)/receipt/page";
import { clearPartnerEntryAuthorityCacheForTests } from "@/lib/api-client";

const localeControl = vi.hoisted(() => ({ locale: "en" as "en" | "zh" }));
vi.mock("@/lib/server-locale", () => ({
  getServerLocale: async () => localeControl.locale,
}));

// Stands in for the real next/headers-backed cookie jar (which has no
// request context to attach to when calling these page functions directly
// in a unit test) with a plain in-memory map, keyed the same way the real
// module scopes it: one slot per partner entrySlug.
const embedSessionCookieJar = vi.hoisted(() => new Map<string, string>());
vi.mock(
  "@/app/[tenantSlug]/(authenticated)/_lib/partner-embed-session-cookie",
  () => ({
    readEmbedSessionCookie: async (entrySlug: string) =>
      embedSessionCookieJar.get(entrySlug) ?? null,
    writeEmbedSessionCookie: async (entrySlug: string, accessToken: string) => {
      embedSessionCookieJar.set(entrySlug, accessToken);
    },
  }),
);

afterEach(() => {
  clearPartnerEntryAuthorityCacheForTests();
  localeControl.locale = "en";
  embedSessionCookieJar.clear();
  vi.unstubAllGlobals();
});

/**
 * PARTNER-BOOKING-CANCEL-20261209: before this change `partner/bookings` had
 * no cancel route at all, so the confirmed/receipt pages had nowhere to send
 * a cancel request and rendered no cancel affordance. These tests exercise
 * the real page functions (not a mock of the cancel action) against a unit
 * BFF transport: the confirmed/receipt page must render a cancel control
 * while the booking is active, the bound "use server" action must call the
 * actual new `/api/partner/bookings/:bookingId/cancel` endpoint with the
 * partner bearer, and the page must stop offering cancellation once the
 * booking is cancelled.
 */

function transport() {
  const entry = {
    entrySlug: "sim-cancel",
    partnerId: "SIM-cancel-partner",
    partnerCode: "SIM",
    programId: "SIM-cancel-program",
    tenantId: "SIM-cancel-tenant",
    displayName: "SIM Cancel Program",
    partnerType: "bank",
    programCode: "SIM",
    businessDispatchSubtype: "credit_card_airport_transfer",
    eligibilityMode: "none",
    authMode: "partner_api_key",
    status: "active",
    activeFlag: true,
    auditMetadata: {
      source: "synthetic-unit",
      requestId: null,
      createdBy: null,
      updatedBy: null,
    },
  };
  let status: "active" | "cancelled" = "active";
  let cancelShouldFail = false;
  const cancelRequests: {
    path: string;
    body: unknown;
    authorization: string | null;
    idempotencyKey: string | null;
  }[] = [];
  const handoffRequests: { body: unknown }[] = [];
  const record = () => ({
    bookingId: "booking-SIM-cancel",
    orderId: "SIM-cancel-order",
    tenantId: entry.tenantId,
    partnerId: entry.partnerId,
    partnerProgramId: entry.programId,
    partnerEntrySlug: entry.entrySlug,
    businessDispatchSubtype: entry.businessDispatchSubtype,
    status,
    orderStatus: status === "cancelled" ? "cancelled" : "created",
    reservationWindowStart: "2099-01-01T10:00:00Z",
    reservationWindowEnd: "2099-01-01T11:00:00Z",
    pickup: { address: "SIM cancel pickup" },
    dropoff: { address: "SIM cancel dropoff" },
    passenger: { name: "SIM Cancel Rider", phone: "0900000001" },
    quotedFare: { currency: "TWD", amountMinor: 3300 },
    quotedFareSource: "platform_pricing_rule",
    flightNo: "SIM-201",
    terminal: "T2",
    direction: "pickup",
  });
  const envelope = (data: unknown) =>
    Response.json({
      data,
      meta: { requestId: "SIM-cancel-read", timestamp: "2026-12-11T00:00:00Z" },
    });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/partner/entries/" + entry.entrySlug)
        return envelope(entry);
      if (url.pathname === "/api/partner/ingress/handoff") {
        handoffRequests.push({
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return envelope({
          accessToken: "SIM-cancel-session",
          tokenType: "Bearer",
          expiresIn: "15m",
          partnerEntrySlug: entry.entrySlug,
          drtsPassengerId: "SIM-cancel-resident",
          identity: {
            actorType: "referral_passenger",
            actorId: "SIM-cancel-resident",
            realm: "partner",
            authMode: "jwt_bearer",
            roleFamilies: ["partner"],
            roles: ["referral_passenger"],
            scopes: ["partner:book"],
            tenantId: entry.tenantId,
            partnerId: entry.partnerId,
            partnerProgramId: entry.programId,
            partnerEntrySlug: entry.entrySlug,
          },
        });
      }
      if (url.pathname === "/api/auth/session") {
        return Response.json({
          data: {
            active: true,
            identity: {
              actor_type: "referral_passenger",
              actor_id: "SIM-cancel-resident",
              realm: "partner",
              roles: ["referral_passenger"],
              tenant_id: entry.tenantId,
              partner_id: entry.partnerId,
              partner_program_id: entry.programId,
              partner_entry_slug: entry.entrySlug,
            },
          },
          meta: { request_id: "SIM-cancel-principal", timestamp: "2026-12-11T00:00:00Z" },
        });
      }
      if (
        url.pathname === "/api/partner/bookings/booking-SIM-cancel/cancel" &&
        init?.method === "POST"
      ) {
        cancelRequests.push({
          path: url.pathname,
          body: init?.body ? JSON.parse(String(init.body)) : null,
          authorization: new Headers(init?.headers).get("Authorization"),
          idempotencyKey: new Headers(init?.headers).get("idempotency-key"),
        });
        if (cancelShouldFail)
          return Response.json(
            {
              error: {
                code: "ORDER_NOT_CANCELABLE",
                message: "The order can no longer be cancelled.",
              },
            },
            { status: 409 },
          );
        status = "cancelled";
        return envelope(record());
      }
      if (
        url.pathname === "/api/partner/bookings/booking-SIM-cancel" ||
        url.pathname === "/api/partner/orders/SIM-cancel-order"
      )
        return envelope(record());
      if (url.pathname === "/api/partner/orders/SIM-cancel-order/receipt")
        return envelope({
          orderId: "SIM-cancel-order",
          bookingId: "booking-SIM-cancel",
          orderNo: "SIM-cancel-order-no",
          orderStatus: status === "cancelled" ? "cancelled" : "created",
          quotedFare: { currency: "TWD", amountMinor: 3300 },
          completion: null,
          payment: { availability: "not_recorded", status: null, amount: null },
        });
      throw new Error("Unexpected unit transport route " + url.pathname);
    }),
  );
  return {
    cancelRequests,
    handoffRequests,
    failNextCancel: () => {
      cancelShouldFail = true;
    },
    getStatus: () => status,
  };
}

function args(query: Record<string, string> = {}) {
  return {
    params: Promise.resolve({ tenantSlug: "sim-cancel" }),
    searchParams: Promise.resolve({
      partnerUserRef: "SIM-cancel-ref",
      bookingId: "booking-SIM-cancel",
      ...query,
    }),
  };
}

describe("partner booking confirmed/receipt cancel action", () => {
  it("renders a cancel control while active, posts the real cancel endpoint with the partner bearer, and redirects back to the same booking", async () => {
    const api = transport();
    const page: any = await ConfirmedPage(args());
    const html = renderToStaticMarkup(page);
    expect(html).toContain('data-testid="partner-booking-cancel-form"');
    expect(html).not.toContain('data-testid="partner-booking-cancelled"');

    const cancelAction = page.props.cancelAction as (
      formData: FormData,
    ) => Promise<void>;
    expect(typeof cancelAction).toBe("function");

    const formData = new FormData();
    formData.set("bookingId", "booking-SIM-cancel");

    let redirectDigest: string | undefined;
    try {
      await cancelAction(formData);
    } catch (error) {
      redirectDigest = (error as { digest?: string }).digest;
    }

    expect(redirectDigest).toContain("NEXT_REDIRECT");
    expect(redirectDigest).toContain("/sim-cancel/confirmed");
    expect(redirectDigest).not.toContain("cancelError");

    expect(api.cancelRequests).toHaveLength(1);
    expect(api.cancelRequests[0]).toMatchObject({
      path: "/api/partner/bookings/booking-SIM-cancel/cancel",
      body: { reason: "partner_requested_cancel" },
      authorization: "Bearer SIM-cancel-session",
    });
    expect(api.cancelRequests[0]!.idempotencyKey).toBeTruthy();
    expect(api.getStatus()).toBe("cancelled");

    const reloaded = renderToStaticMarkup(await ConfirmedPage(args()));
    expect(reloaded).toContain('data-testid="partner-booking-cancelled"');
    expect(reloaded).not.toContain('data-testid="partner-booking-cancel-form"');
  });

  it("redirects with a cancel-error marker (not a thrown page crash) when the backend refuses the cancel, and shows the error banner on reload", async () => {
    const api = transport();
    api.failNextCancel();
    const page: any = await ConfirmedPage(args());
    const cancelAction = page.props.cancelAction as (
      formData: FormData,
    ) => Promise<void>;
    const formData = new FormData();
    formData.set("bookingId", "booking-SIM-cancel");

    let redirectDigest: string | undefined;
    try {
      await cancelAction(formData);
    } catch (error) {
      redirectDigest = (error as { digest?: string }).digest;
    }

    expect(redirectDigest).toContain("NEXT_REDIRECT");
    expect(redirectDigest).toContain("cancelError=1");
    expect(api.getStatus()).toBe("active");

    const reloaded = renderToStaticMarkup(
      await ConfirmedPage(args({ cancelError: "1" })),
    );
    expect(reloaded).toContain('data-testid="partner-booking-cancel-error"');
    expect(reloaded).toContain('data-testid="partner-booking-cancel-form"');
  });

  it("offers the same real cancel action from the receipt page", async () => {
    const api = transport();
    const page: any = await ReceiptPage(args());
    const html = renderToStaticMarkup(page);
    expect(html).toContain('data-testid="partner-booking-cancel-form"');

    const recordElement = page.props.children[0];
    const cancelAction = recordElement.props.cancelAction as (
      formData: FormData,
    ) => Promise<void>;
    const formData = new FormData();
    formData.set("bookingId", "booking-SIM-cancel");

    let redirectDigest: string | undefined;
    try {
      await cancelAction(formData);
    } catch (error) {
      redirectDigest = (error as { digest?: string }).digest;
    }
    expect(redirectDigest).toContain("/sim-cancel/receipt");
    expect(api.cancelRequests).toHaveLength(1);
  });

  it("sends the same idempotency key for repeated cancel clicks on the same booking, so a lost-response retry can replay instead of double-cancelling", async () => {
    const api = transport();
    const page: any = await ConfirmedPage(args());
    const cancelAction = page.props.cancelAction as (
      formData: FormData,
    ) => Promise<void>;
    const formData = new FormData();
    formData.set("bookingId", "booking-SIM-cancel");

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await cancelAction(formData);
      } catch {
        // NEXT_REDIRECT is expected after every call; the request capture
        // below is what this test actually verifies.
      }
    }

    expect(api.cancelRequests).toHaveLength(2);
    expect(api.cancelRequests[0]!.idempotencyKey).toBeTruthy();
    expect(api.cancelRequests[1]!.idempotencyKey).toBe(
      api.cancelRequests[0]!.idempotencyKey,
    );
  });

  /**
   * PARTNER-BOOKING-CANCEL-20261209 R1 (second reopen): the page used to
   * read with a bare handoff (no issuerSession at all) and then mint a
   * *second*, separate handoff for the cancel action using the same
   * issuerSession query value. In a strict environment a bank-issuer-signed
   * issuerSession is single-use (verified against the real
   * TenantPartnerService in apps/api/tests/unit/partner-booking-cancel.
   * service.test.ts), so the read's own handoff would already have to carry
   * issuerSession too -- and burn it -- leaving the action's second mint
   * attempt to fail with PARTNER_ISSUER_SESSION_REPLAYED. There was also no
   * way for a *reload* after a successful cancel to get a working session
   * at all, since the one-time issuerSession was already spent on the
   * original read.
   *
   * The fix: read mints the handoff *once* per bank-issued issuerSession,
   * and persists its resulting accessToken into an HttpOnly cookie this app
   * controls (never a query string/href -- see
   * partner-embed-session-cookie.ts) the moment the cancel action runs.
   * Read, the cancel action, and a later reload all prefer that cookie over
   * minting a new handoff, so the single-use issuerSession is presented
   * (and burned) at most once per visit. This unit BFF transport mocks the
   * cookie jar itself (next/headers has no request context outside a real
   * server) but exercises the real page functions and the real
   * resolvePartnerEmbedSession/cancelPartnerBooking wiring around it.
   */
  it("mints the embed handoff once during read (forwarding issuerSession when present) when no session cookie exists yet", async () => {
    const api = transport();
    await ConfirmedPage(
      args({ issuerSession: "SIM-bank-signed-session-token" }),
    );

    expect(api.handoffRequests).toHaveLength(1);
    expect(api.handoffRequests[0]!.body).toMatchObject({
      entrySlug: "sim-cancel",
      partnerUserRef: "SIM-cancel-ref",
      issuerSession: "SIM-bank-signed-session-token",
    });
  });

  it("omits issuerSession from read's handoff when the page query carries none, matching today's bare-ref behavior", async () => {
    const api = transport();
    await ConfirmedPage(args());

    expect(api.handoffRequests).toHaveLength(1);
    expect(api.handoffRequests[0]!.body).not.toHaveProperty("issuerSession");
  });

  it("reuses the read's session for the cancel action instead of minting a second handoff, persists it to the embed-session cookie, and a reload reuses the cookie instead of needing another issuerSession", async () => {
    const api = transport();
    const page: any = await ConfirmedPage(
      args({ issuerSession: "SIM-bank-signed-session-token" }),
    );
    expect(api.handoffRequests).toHaveLength(1);
    expect(embedSessionCookieJar.get("sim-cancel")).toBeUndefined();

    const cancelAction = page.props.cancelAction as (
      formData: FormData,
    ) => Promise<void>;
    const formData = new FormData();
    formData.set("bookingId", "booking-SIM-cancel");

    try {
      await cancelAction(formData);
    } catch {
      // NEXT_REDIRECT is expected; the handoff/cancel/cookie capture below
      // is what this test verifies.
    }

    // No second handoff: the action reused the session read() established,
    // instead of re-presenting (and re-burning) the single-use issuerSession.
    expect(api.handoffRequests).toHaveLength(1);
    expect(api.cancelRequests).toHaveLength(1);
    expect(api.cancelRequests[0]!.authorization).toBe(
      "Bearer SIM-cancel-session",
    );
    expect(embedSessionCookieJar.get("sim-cancel")).toBe(
      "SIM-cancel-session",
    );

    // The bank's one-time issuerSession was already spent on the read
    // above; this reload carries none at all and must rely on the cookie.
    const reloaded = renderToStaticMarkup(await ConfirmedPage(args()));
    expect(reloaded).toContain('data-testid="partner-booking-cancelled"');
    expect(api.handoffRequests).toHaveLength(1);
  });
});
