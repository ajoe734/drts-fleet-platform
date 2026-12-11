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
afterEach(() => {
  clearPartnerEntryAuthorityCacheForTests();
  localeControl.locale = "en";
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
   * PARTNER-BOOKING-CANCEL-20261209 R1 (reopen review): the cancel action's
   * handoff call carried only entrySlug+partnerUserRef, which strict
   * (production/staging) environments reject with
   * PARTNER_ISSUER_SESSION_REQUIRED once PARTNER-EMBED-SIGNED-SESSION-REQUIRED
   * is enforced (verified separately against the real TenantPartnerService in
   * apps/api/tests/unit/partner-booking-cancel.service.test.ts -- this unit
   * BFF transport only proves the wiring: does the page forward whatever
   * issuerSession the caller supplies, and otherwise fall back to today's
   * bare-ref behavior unchanged). The strict-mode signature/expiry/jti
   * verification itself lives in apps/api and is intentionally mocked at this
   * BFF boundary, not re-derived here.
   */
  it("forwards an issuerSession from the page query into the cancel handoff when the caller supplies one", async () => {
    const api = transport();
    const page: any = await ConfirmedPage(
      args({ issuerSession: "SIM-bank-signed-session-token" }),
    );
    const cancelAction = page.props.cancelAction as (
      formData: FormData,
    ) => Promise<void>;
    const formData = new FormData();
    formData.set("bookingId", "booking-SIM-cancel");
    const handoffsBeforeCancel = api.handoffRequests.length;

    try {
      await cancelAction(formData);
    } catch {
      // NEXT_REDIRECT is expected; the handoff capture below is what this
      // test verifies.
    }

    expect(api.handoffRequests).toHaveLength(handoffsBeforeCancel + 1);
    expect(api.handoffRequests.at(-1)!.body).toMatchObject({
      entrySlug: "sim-cancel",
      partnerUserRef: "SIM-cancel-ref",
      issuerSession: "SIM-bank-signed-session-token",
    });
  });

  it("omits issuerSession from the cancel handoff when the page query carries none, matching today's bare-ref behavior", async () => {
    const api = transport();
    const page: any = await ConfirmedPage(args());
    const cancelAction = page.props.cancelAction as (
      formData: FormData,
    ) => Promise<void>;
    const formData = new FormData();
    formData.set("bookingId", "booking-SIM-cancel");
    const handoffsBeforeCancel = api.handoffRequests.length;

    try {
      await cancelAction(formData);
    } catch {
      // NEXT_REDIRECT is expected; the handoff capture below is what this
      // test verifies.
    }

    expect(api.handoffRequests).toHaveLength(handoffsBeforeCancel + 1);
    expect(api.handoffRequests.at(-1)!.body).not.toHaveProperty(
      "issuerSession",
    );
  });
});
