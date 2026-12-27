/** @vitest-environment jsdom */
import { act, cleanup, render } from "@testing-library/react";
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

// Replace the Next request store at its boundary. The actual entry-scoped
// cookie naming, options and expiration checks still run in the server actions.
const embedSessionCookieJar = vi.hoisted(() => new Map<string, string>());
const embedSessionCookieWrites = vi.hoisted(() => vi.fn());
const sessionCookie = "drts_partner_embed_session_sim-cancel";
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = embedSessionCookieJar.get(name);
      return value === undefined ? undefined : { name, value };
    },
    set: (name: string, value: string, options: { maxAge: number }) => {
      embedSessionCookieWrites(name, value, options);
      if (options.maxAge === 0) embedSessionCookieJar.delete(name);
      else embedSessionCookieJar.set(name, value);
    },
  }),
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  clearPartnerEntryAuthorityCacheForTests();
  localeControl.locale = "en";
  embedSessionCookieJar.clear();
  embedSessionCookieWrites.mockClear();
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

function transport(
  options: {
    strict?: boolean;
    rejectedCookieStatus?: 401 | 403;
    loss?: "before" | "after";
    asOf?: string;
    missingWindow?: boolean;
    denied?: boolean;
    completed?: boolean;
    subtype?: "travel_agency_transfer";
  } = {},
) {
  const entry = {
    entrySlug: "sim-cancel",
    partnerId: "SIM-cancel-partner",
    partnerCode: "SIM",
    programId: "SIM-cancel-program",
    tenantId: "SIM-cancel-tenant",
    displayName: "SIM Cancel Program",
    partnerType: "bank",
    programCode: "SIM",
    businessDispatchSubtype: options.subtype ?? "credit_card_airport_transfer",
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
  let cancelFailureStatus: number | null = null;
  let canCancel = true;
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
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        handoffRequests.push({ body });
        if (options.strict && !body?.issuerSession)
          return Response.json(
            {
              error: {
                code: "PARTNER_ISSUER_SESSION_REQUIRED",
                message: "Signed session required.",
              },
            },
            { status: 401 },
          );
        if (body?.issuerSession === "SIM-invalid-issuer")
          return Response.json(
            {
              error: {
                code: "PARTNER_ISSUER_SESSION_INVALID",
                message: "Invalid signature.",
              },
            },
            { status: 401 },
          );
        return envelope({
          accessToken:
            body?.issuerSession === "SIM-fresh-issuer"
              ? "SIM-fresh-session"
              : "SIM-cancel-session",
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
      const bearer = new Headers(init?.headers).get("Authorization");
      if (options.rejectedCookieStatus && bearer === "Bearer SIM-old-cookie")
        return Response.json(
          {
            error: {
              code:
                options.rejectedCookieStatus === 401
                  ? "TOKEN_EXPIRED"
                  : "PARTNER_SCOPE_MISMATCH",
              message: "Old session rejected.",
            },
          },
          { status: options.rejectedCookieStatus },
        );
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
          meta: {
            request_id: "SIM-cancel-principal",
            timestamp: "2026-12-11T00:00:00Z",
          },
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
        if (cancelFailureStatus)
          return Response.json(
            {
              error: {
                code:
                  cancelFailureStatus === 401
                    ? "TOKEN_EXPIRED"
                    : cancelFailureStatus === 403
                      ? "PARTNER_SCOPE_MISMATCH"
                      : "ORDER_NOT_CANCELABLE",
                message: "The order can no longer be cancelled.",
              },
            },
            { status: cancelFailureStatus },
          );
        if (options.loss === "before")
          throw new Error("Request never delivered");
        status = "cancelled";
        if (options.loss === "after")
          throw new Error("Reply lost after commit");
        return envelope(record());
      }
      if (url.pathname === "/api/partner/bookings/booking-SIM-cancel")
        return envelope(record());
      if (url.pathname === "/api/partner/orders/SIM-cancel-order")
        return envelope({
          ...record(),
          status: options.completed ? "completed" : record().orderStatus,
          modifiableUntil: "2099-01-01T08:00:00Z",
          cancellationWindow: options.missingWindow
            ? undefined
            : {
                canCancel: !options.denied && canCancel && status === "active",
                cancelableUntil: "2099-01-01T09:00:00Z",
                asOf: canCancel
                  ? (options.asOf ?? "2099-01-01T09:00:00Z")
                  : "2099-01-01T09:00:00.001Z",
              },
        });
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
    failNextCancel: (status = 409) => {
      cancelFailureStatus = status;
    },
    closeWindow: () => {
      canCancel = false;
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
   * The action reuses the read's session; a later reload without an
   * issuerSession uses that cookie. A new signed ingress always takes
   * precedence over a prior cookie for account switching and recovery. This unit BFF transport mocks the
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
    expect(embedSessionCookieJar.get(sessionCookie)).toBeUndefined();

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
    expect(embedSessionCookieJar.get(sessionCookie)).toBe("SIM-cancel-session");

    // The bank's one-time issuerSession was already spent on the read
    // above; this reload carries none at all and must rely on the cookie.
    const reloaded = renderToStaticMarkup(await ConfirmedPage(args()));
    expect(reloaded).toContain('data-testid="partner-booking-cancelled"');
    expect(api.handoffRequests).toHaveLength(1);
  });
});

// R1-a/R1-b: external HTTP authority and Next cookie storage are substituted;
// production pages, read/session helpers, API client, components and bound
// Server Actions all execute. A stale cookie is rejected at the HTTP boundary.
describe.each([
  ["confirmed", ConfirmedPage],
  ["receipt", ReceiptPage],
] as const)("%s cancellation and signed ingress recovery", (screen, Page) => {
  const recordElement = (page: any) =>
    screen === "receipt" ? page.props.children[0] : page;
  async function cancel(page: any) {
    const data = new FormData();
    data.set("bookingId", "booking-SIM-cancel");
    try {
      await recordElement(page).props.cancelAction(data);
    } catch (error) {
      const digest = (error as { digest?: string }).digest;
      expect(digest).toContain("NEXT_REDIRECT");
      return digest!;
    }
    throw new Error("Cancel action did not redirect");
  }

  it("closes an open page just after the inclusive deadline and stays closed on refresh", async () => {
    const api = transport({ asOf: "2099-01-01T08:59:59.999Z" });
    const page = await Page(args());
    vi.useFakeTimers({
      toFake: ["Date", "performance", "setTimeout", "clearTimeout"],
    });
    // The device clock deliberately differs from the API clock.
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const { container, getByRole, queryByRole } = render(page);
    expect(container.querySelector("time")?.dateTime).toBe(
      "2099-01-01T09:00:00Z",
    );
    expect(container.querySelector("time")?.textContent).toContain("17:00:00");
    expect(container.querySelectorAll("time")[1]?.dateTime).toBe(
      "2099-01-01T08:00:00Z",
    );
    expect(container.textContent).toContain("Report flight changes to support");
    const button = { name: "Cancel this booking" };
    expect(getByRole("button", button)).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(getByRole("button", button)).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(queryByRole("button", button)).toBeNull();
    expect(container.textContent).toContain("can no longer be cancelled");
    api.closeWindow();
    const late = renderToStaticMarkup(await Page(args({ cancelError: "1" })));
    expect(late).not.toContain("partner-booking-cancel-form");
    expect(late).toContain("partner-booking-cancel-error");
    expect(late).toContain("2099-01-01T09:00:00Z");
    expect(api.cancelRequests).toHaveLength(0);
  });

  it.each(["before", "after"] as const)(
    "uses the same booking after a network failure %s cancellation, without automatic retry",
    async (loss) => {
      const api = transport({ loss });
      const digest = await cancel(await Page(args()));
      const target = new URL(digest.split(";")[2]!, "https://local.invalid");
      expect(target.pathname).toBe("/sim-cancel/" + screen);
      expect(target.searchParams.get("bookingId")).toBe("booking-SIM-cancel");
      expect(target.searchParams.get("cancelError")).toBe("1");
      for (let read = 0; read < 2; read++) {
        const html = renderToStaticMarkup(
          await Page(args(Object.fromEntries(target.searchParams))),
        );
        expect(html.includes("partner-booking-cancelled")).toBe(
          loss === "after",
        );
        expect(html.includes("partner-booking-cancel-error")).toBe(
          loss === "before",
        );
        expect(html.includes("partner-booking-cancel-form")).toBe(
          loss === "before",
        );
      }
      expect(api.cancelRequests).toHaveLength(1);
    },
  );

  it("honours a server refusal even with time left", async () => {
    transport({ denied: true, asOf: "2099-01-01T08:30:00Z" });
    const html = renderToStaticMarkup(await Page(args()));
    expect(html).toContain("can no longer be cancelled");
    expect(html).not.toContain("partner-booking-cancel-form");
  });

  it("rechecks elapsed time when a suspended page resumes", async () => {
    const api = transport({ asOf: "2099-01-01T08:59:00Z" });
    const page = await Page(args());
    vi.useFakeTimers({
      toFake: ["Date", "performance", "setTimeout", "clearTimeout"],
    });
    const { queryByTestId } = render(page);
    expect(queryByTestId("partner-booking-cancel-form")).toBeTruthy();
    // No timers run while the tab is frozen.
    vi.setSystemTime(Date.now() + 60_001);
    act(() => {
      window.dispatchEvent(new Event("pageshow"));
    });
    expect(queryByTestId("partner-booking-cancel-form")).toBeNull();
    expect(api.cancelRequests).toHaveLength(0);
  });

  it("respects a completed order even if its booking read was still active", async () => {
    transport({ completed: true });
    const html = renderToStaticMarkup(await Page(args()));
    expect(html).toContain("This trip is complete.");
    expect(html).not.toContain("partner-booking-cancel-form");
  });

  it("requests a fresh read for an unknown airport window without blocking other products", async () => {
    transport({ missingWindow: true });
    const airport = renderToStaticMarkup(await Page(args()));
    expect(airport).toContain("Refresh the trip");
    expect(airport).not.toContain("partner-booking-cancel-form");
    clearPartnerEntryAuthorityCacheForTests();
    transport({ missingWindow: true, subtype: "travel_agency_transfer" });
    expect(renderToStaticMarkup(await Page(args()))).toContain(
      "partner-booking-cancel-form",
    );
  });

  it.each([403, 401] as const)(
    "replaces an old cookie rejected with %s using a fresh issuerSession and persists the new session after cancel",
    async (rejectedCookieStatus) => {
      const api = transport({ strict: true, rejectedCookieStatus });
      embedSessionCookieJar.set(sessionCookie, "SIM-old-cookie");
      const page = await Page(
        args({
          issuerSession: "SIM-fresh-issuer",
          partnerUserRef: "SIM-account-B",
        }),
      );
      expect(renderToStaticMarkup(page)).toContain(
        'data-testid="partner-booking-cancel-form"',
      );
      expect(api.handoffRequests).toEqual([
        {
          body: {
            entrySlug: "sim-cancel",
            partnerUserRef: "SIM-account-B",
            issuerSession: "SIM-fresh-issuer",
          },
        },
      ]);
      expect(await cancel(page)).not.toContain("cancelError");
      expect(api.cancelRequests[0]?.authorization).toBe(
        "Bearer SIM-fresh-session",
      );
      expect(embedSessionCookieJar.get(sessionCookie)).toBe(
        "SIM-fresh-session",
      );
      expect(
        renderToStaticMarkup(
          await Page(args({ partnerUserRef: "SIM-account-B" })),
        ),
      ).toContain('data-testid="partner-booking-cancelled"');
      expect(api.handoffRequests).toHaveLength(1);
    },
  );

  it("accepts strict issuerSession-only ingress, cancels, and reloads without a null ref or another handoff", async () => {
    const api = transport({ strict: true });
    const noRefArgs = (query: Record<string, string> = {}) => ({
      params: Promise.resolve({ tenantSlug: "sim-cancel" }),
      searchParams: Promise.resolve({
        bookingId: "booking-SIM-cancel",
        ...query,
      }),
    });
    const page = await Page(noRefArgs({ issuerSession: "SIM-fresh-issuer" }));
    const html = renderToStaticMarkup(page);
    expect(html).toContain('data-testid="partner-booking-cancel-form"');
    expect(html).not.toContain("partnerUserRef=null");
    expect(html).not.toContain("SIM-fresh-issuer");
    expect(html).not.toContain("SIM-fresh-session");
    expect(api.handoffRequests).toEqual([
      {
        body: {
          entrySlug: "sim-cancel",
          partnerUserRef: "",
          issuerSession: "SIM-fresh-issuer",
        },
      },
    ]);
    const redirect = await cancel(page);
    expect(redirect).not.toContain("cancelError");
    expect(redirect).not.toContain("issuerSession");
    const reloaded = renderToStaticMarkup(await Page(noRefArgs()));
    expect(reloaded).toContain('data-testid="partner-booking-cancelled"');
    expect(reloaded).not.toContain("partnerUserRef=null");
    expect(api.handoffRequests).toHaveLength(1);
  });

  it("does not turn a missing ref on a cookie read into a literal null link", async () => {
    transport({ strict: true });
    embedSessionCookieJar.set(sessionCookie, "SIM-cancel-session");
    const page = await Page({
      params: Promise.resolve({ tenantSlug: "sim-cancel" }),
      searchParams: Promise.resolve({ bookingId: "booking-SIM-cancel" }),
    });
    const html = renderToStaticMarkup(page);
    expect(html).toContain('data-testid="partner-booking-cancel-form"');
    expect(html).not.toContain("partnerUserRef=null");
  });

  it("expires the rejected entry cookie on 401", async () => {
    const api = transport();
    const otherEntryCookie = "drts_partner_embed_session_other-entry";
    embedSessionCookieJar.set(sessionCookie, "SIM-cancel-session");
    embedSessionCookieJar.set(otherEntryCookie, "SIM-other-entry");
    const page = await Page(args());
    api.failNextCancel(401);
    expect(await cancel(page)).toContain("cancelError=1");
    expect(embedSessionCookieWrites).toHaveBeenCalledWith(sessionCookie, "", {
      path: "/sim-cancel",
      maxAge: 0,
      httpOnly: true,
      secure: true,
      sameSite: "lax",
    });
    expect(embedSessionCookieJar.has(sessionCookie)).toBe(false);
    expect(embedSessionCookieJar.get(otherEntryCookie)).toBe("SIM-other-entry");
  });

  it("preserves a newer sign-in when an older action receives 401", async () => {
    const api = transport();
    embedSessionCookieJar.set(sessionCookie, "SIM-cancel-session");
    const olderPage = await Page(args());
    embedSessionCookieJar.set(sessionCookie, "SIM-fresh-session");
    api.failNextCancel(401);
    expect(await cancel(olderPage)).toContain("cancelError=1");
    expect(embedSessionCookieJar.get(sessionCookie)).toBe("SIM-fresh-session");
    expect(embedSessionCookieWrites).not.toHaveBeenCalled();
  });

  it("keeps the session unchanged when a booking action is forbidden", async () => {
    const api = transport();
    embedSessionCookieJar.set(sessionCookie, "SIM-cancel-session");
    const page = await Page(args());
    api.failNextCancel(403);
    expect(await cancel(page)).toContain("cancelError=1");
    expect(api.cancelRequests).toHaveLength(1);
    expect(embedSessionCookieJar.get(sessionCookie)).toBe("SIM-cancel-session");
    expect(embedSessionCookieWrites).not.toHaveBeenCalled();
  });

  it("persists a valid signed session after a business rejection so error reload does not replay the issuer token", async () => {
    const api = transport({ strict: true });
    const page = await Page(args({ issuerSession: "SIM-fresh-issuer" }));
    api.failNextCancel(409);
    expect(await cancel(page)).toContain("cancelError=1");
    expect(embedSessionCookieJar.get(sessionCookie)).toBe("SIM-fresh-session");
    expect(
      renderToStaticMarkup(await Page(args({ cancelError: "1" }))),
    ).toContain('data-testid="partner-booking-cancel-error"');
    expect(api.handoffRequests).toHaveLength(1);
  });

  it("rejects an invalid new signed ingress instead of falling back to a prior valid cookie", async () => {
    const api = transport({ strict: true });
    embedSessionCookieJar.set(sessionCookie, "SIM-cancel-session");
    const html = renderToStaticMarkup(
      await Page(args({ issuerSession: "SIM-invalid-issuer" })),
    );
    expect(html).not.toContain('data-testid="partner-booking-cancel-form"');
    expect(api.handoffRequests).toHaveLength(1);
    expect(embedSessionCookieWrites).not.toHaveBeenCalled();
  });
});
