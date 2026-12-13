/** @vitest-environment jsdom */
// Real existing pages/components/BFF; API responses are synthetic unit transport.
// No hosted browser, normal authority admission or PostgreSQL proof is claimed.
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import ProgramSite from "@/app/[tenantSlug]/program/site/page";
import { prepareBooking } from "@/app/[tenantSlug]/program/site/booking";
import { siteContent } from "@/app/[tenantSlug]/program/site/site";
import {
  loadSiteEntry,
  siteScope,
} from "@/app/[tenantSlug]/program/site/authority";
import EligibilityPage from "@/app/[tenantSlug]/(public)/eligibility/page";
import BookPage from "@/app/[tenantSlug]/(authenticated)/book/page";
import ConfirmedPage from "@/app/[tenantSlug]/(authenticated)/confirmed/page";
import ReceiptPage from "@/app/[tenantSlug]/(authenticated)/receipt/page";
import TripsPage from "@/app/[tenantSlug]/(authenticated)/trips/page";
import { clearPartnerEntryAuthorityCacheForTests } from "@/lib/api-client";
import {
  createDefaultPartnerBookingDraft,
  createPartnerAirportMapProvider,
  type PartnerAirportMapAction,
  type PartnerAirportMapResult,
  type PartnerBookingSubmission,
} from "@/lib/partner-booking-form";
import { submitPartnerProgramBooking } from "@/lib/submit-partner-booking";

vi.mock("@/lib/server-locale", () => ({ getServerLocale: async () => "zh" }));
const jar = new Map<string, string>();
const setCookie = vi.fn((name: string, value: string) => {
  jar.set(name, value);
});
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => ({ value: jar.get(name) }),
    set: setCookie,
  }),
}));
afterEach(() => {
  jar.clear();
  setCookie.mockClear();
  cleanup();
  clearPartnerEntryAuthorityCacheForTests();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function fixture(mode = "bank_card_inline") {
  vi.stubGlobal("React", React);
  const entry = {
    entrySlug: "sim-airport",
    displayName: "SIM Airport Program",
    partnerId: "SIM-airport-partner",
    partnerCode: "ACME",
    partnerType: "bank_partner",
    programId: "SIM-airport-program",
    programCode: "SIM-AIRPORT",
    tenantId: "SIM-airport-tenant",
    bankCode: "ACME",
    businessDispatchSubtype: "credit_card_airport_transfer",
    authMode: "partner_api_key",
    eligibilityMode: mode,
    eligibilityContract: {
      contractId: "SIM-card",
      adapterKind: "issuer_card_lookup",
      adapterCode: "sim",
      adapterVersion: "v1",
      eligibilityMode: mode,
    },
    status: "active",
    activeFlag: true,
    auditMetadata: {
      source: "synthetic-unit",
      requestId: null,
      createdBy: null,
      updatedBy: null,
    },
  };
  const calls: {
    path: string;
    body: Record<string, unknown> | null;
    headers: Headers;
  }[] = [];
  const commands: Record<string, unknown>[] = [];
  let verificationStatus = "eligible";
  let verificationFailure = false;
  let readFailures = 0;
  let wrongFlight = false;
  let geoFailure = false;
  let omitEvaluation = false;
  let routeDecision: "serviceable" | "not_serviceable" = "serviceable";
  let routeHold: Promise<void> | null = null;
  const places = [
    {
      candidateId: "mock-taoyuan-airport-t1",
      provider: "mock",
      displayName: "Taoyuan Airport Terminal 1",
      address: "桃園市大園區航站南路9號",
      location: { lat: 25.0797, lng: 121.2342 },
      confidence: "exact",
    },
    {
      candidateId: "mock-taipei-city-hall",
      provider: "mock",
      displayName: "Taipei City Hall",
      address: "台北市信義區市府路1號",
      location: { lat: 25.0375, lng: 121.5637 },
      confidence: "exact",
    },
  ];
  const verificationId = "elig-SIM-authority-airport-result";
  const verification = {
    eligibilityVerificationId: verificationId,
    tenantId: entry.tenantId,
    partnerId: entry.partnerId,
    partnerProgramId: entry.programId,
    partnerProgramCode: entry.programCode,
    partnerEntrySlug: entry.entrySlug,
    businessDispatchSubtype: entry.businessDispatchSubtype,
    cardProgramCode: "SIM card program",
    benefitReference: "SIM-benefit-private",
    issuerAuthorizationRef: "SIM-issuer-private",
    adapterCode: "sim",
    adapterVersion: "v1",
    contractSnapshot: entry.eligibilityContract,
    manualFallback: { required: false },
    expiresAt: "2099-01-01T00:00:00Z",
    decisionSource: "issuer_realtime",
    requestMetadata: {
      cardholderName: "SIM untrusted holder",
      flightNo: "SIM untrusted flight",
    },
  };
  const principal = {
    actorId: "SIM-airport-passenger",
    partnerId: entry.partnerId,
  };
  let rejectIngress = false;
  let wrongReadback = false;
  const orderId = "6ddfa143-f827-4c97-8d42-92533d31e334";
  const bookingId = "booking-SIM-airport-result";
  const record = () => {
    const command = commands.at(-1) ?? {};
    return {
      ...command,
      bookingId,
      orderId,
      orderNo: "SIM-AIRPORT-ORDER",
      tenantId: entry.tenantId,
      partnerId: entry.partnerId,
      partnerProgramId: wrongReadback ? "other" : entry.programId,
      partnerEntrySlug: entry.entrySlug,
      businessDispatchSubtype: entry.businessDispatchSubtype,
      status: "created",
      orderStatus: "created",
      flightNo: wrongFlight ? "SIM-OTHER-FLIGHT" : command.flightNo,
      quotedFare: null,
    };
  };
  const envelope = (data: unknown) =>
    Response.json({
      data,
      meta: {
        requestId: "SIM-airport-unit",
        timestamp: "2026-11-12T00:00:00Z",
      },
    });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : null;
      calls.push({
        path: url.pathname,
        body,
        headers: new Headers(init?.headers),
      });
      if (url.pathname.startsWith("/api/geo/")) {
        if (geoFailure)
          return Response.json(
            {
              error: {
                code: "GEO_PROVIDER_NOT_CONFIGURED",
                message: "SIM external provider missing configuration",
              },
            },
            { status: 503 },
          );
        if (url.pathname === "/api/geo/health")
          return envelope({
            provider: "mock",
            mode: "mock",
            status: "healthy",
            failClosed: false,
            mockAllowed: true,
          });
        if (url.pathname === "/api/geo/search")
          return envelope({
            provider: "mock",
            generatedAt: "2026-11-12T00:00:00Z",
            candidates: places.filter((p) =>
              /airport/i.test(url.searchParams.get("q") ?? "")
                ? p.candidateId.includes("airport")
                : p.candidateId.includes("hall"),
            ),
          });
        if (
          url.pathname === "/api/geo/resolve" ||
          url.pathname === "/api/geo/reverse"
        ) {
          const selected =
            places.find(
              (p) =>
                p.candidateId === body?.candidateId ||
                p.location.lat ===
                  (body?.location as { lat?: number } | undefined)?.lat,
            ) ?? places[0]!;
          return envelope({
            provider: "mock",
            resolvedAt: "2026-11-12T00:00:00Z",
            address: {
              addressName: selected.displayName,
              address: selected.address,
              ...selected.location,
              coordinateSource: "provider_candidate",
              geocodeProvider: "mock",
              surface: "partner_booking",
            },
            candidate: selected,
          });
        }
        if (url.pathname === "/api/geo/route") {
          if (routeHold) await routeHold;
          return envelope({
            provider: "mock",
            generatedAt: "2026-11-12T00:00:00Z",
            distanceMeters: 30000,
            durationSeconds: 1800,
            encodedPolyline: null,
            ...(!omitEvaluation
              ? {
                  serviceAreaEvaluation: {
                    decision: routeDecision,
                    serviceProductType: "credit_card_airport_transfer",
                    evaluatedAt: "2026-11-12T00:00:00Z",
                    serviceAreaCodes: ["SIM-CITY", "SIM-AIRPORT"],
                    geometryVersionRefs: [
                      "service_area:SIM-CITY@1",
                      "service_area:SIM-AIRPORT@1",
                    ],
                    reasonCodes:
                      routeDecision === "serviceable"
                        ? []
                        : ["AIRPORT_DROPOFF_REQUIRED"],
                    reasonMessages: [],
                    stops: [
                      {
                        kind: "pickup",
                        location: body!.origin,
                        serviceAreaCodes: [],
                        policyCodes: [],
                        geometryVersionRefs: [],
                        decision: routeDecision,
                        reasonCodes: [],
                        reasonMessages: [],
                      },
                      {
                        kind: "dropoff",
                        location: body!.destination,
                        serviceAreaCodes: [],
                        policyCodes: [],
                        geometryVersionRefs: [],
                        decision: routeDecision,
                        reasonCodes: [],
                        reasonMessages: [],
                      },
                    ],
                  },
                }
              : {}),
          });
        }
      }
      if (url.pathname === "/api/partner/entries/" + entry.entrySlug)
        return envelope(entry);
      if (url.pathname === "/api/partner/ingress/handoff" && rejectIngress)
        return Response.json(
          { error: { code: "PARTNER_ISSUER_SESSION_INVALID" } },
          { status: 401 },
        );
      if (url.pathname === "/api/partner/ingress/handoff")
        return envelope({
          accessToken: "SIM-server-only-airport-session",
          tokenType: "Bearer",
          expiresIn: "15m",
          partnerEntrySlug: entry.entrySlug,
          drtsPassengerId: "SIM-airport-passenger",
          identity: {
            actorType: "referral_passenger",
            actorId: "SIM-airport-passenger",
            realm: "partner",
            authMode: "jwt_bearer",
            roleFamilies: ["partner"],
            roles: ["referral_passenger"],
            scopes: ["partner:book", "partner:eligibility:write"],
            tenantId: entry.tenantId,
            partnerId: entry.partnerId,
            partnerProgramId: entry.programId,
            partnerEntrySlug: entry.entrySlug,
          },
        });
      if (url.pathname === "/api/auth/session")
        return envelope({
          active: true,
          identity: {
            actorType: "referral_passenger",
            actorId: principal.actorId,
            realm: "partner",
            roles: ["referral_passenger"],
            tenantId: entry.tenantId,
            partnerId: principal.partnerId,
            partnerProgramId: entry.programId,
            partnerEntrySlug: entry.entrySlug,
          },
        });
      if (url.pathname === "/api/partner/eligibility/" + verificationId)
        return Response.json(
          { error: { code: "EVIDENCE_ACCESS_FORBIDDEN" } },
          { status: 403 },
        );
      if (url.pathname === "/api/partner/eligibility/verify") {
        if (verificationFailure)
          return Response.json(
            {
              error: {
                code: "PARTNER_ELIGIBILITY_UNAVAILABLE",
                message: "SIM adapter unavailable",
              },
            },
            { status: 503 },
          );
        return envelope({
          ...verification,
          verificationStatus,
          verificationReasonCode: "SIM-EXTERNAL-ISSUER-" + verificationStatus,
        });
      }
      if (url.pathname === "/api/partner/bookings" && init?.method === "POST") {
        commands.push(body!);
        return envelope({ booking: record(), order: record() });
      }
      if (url.pathname === "/api/partner/bookings")
        return envelope({
          items: [record()],
          pagination: { page: 1, pageSize: 20, totalItems: 1, totalPages: 1 },
        });
      if (
        url.pathname === "/api/partner/orders/" + orderId + "/receipt" &&
        init?.method === "GET"
      ) {
        const order = record();
        return envelope({
          orderId: order.orderId,
          bookingId: order.bookingId,
          orderNo: order.orderNo,
          orderStatus: order.status,
          quotedFare: order.quotedFare,
          completion: null,
          payment: { availability: "not_recorded", status: null, amount: null },
        });
      }
      if (
        url.pathname === "/api/partner/bookings/" + bookingId ||
        url.pathname === "/api/partner/orders/" + orderId
      ) {
        if (readFailures-- > 0)
          return Response.json(
            {
              error: {
                code: "PARTNER_AUTHORITY_UNAVAILABLE",
                message: "SIM readback failure",
              },
            },
            { status: 503 },
          );
        return envelope(record());
      }
      throw new Error("Unexpected airport unit route " + url.pathname);
    }),
  );
  const draft = {
    ...createDefaultPartnerBookingDraft("2099-06-05T02:00:00Z"),
    pickupAddress: "SIM Home",
    dropoffAddress: "SIM Airport",
    reservationWindowStart: "2099-06-05T10:00:00+08:00",
    reservationWindowEnd: "2099-06-05T11:00:00+08:00",
    passengerName: "SIM Airport Rider",
    passengerPhone: "0900000000",
    cardTier: "SIM card program",
    flightNo: "SIM-101",
    terminal: "SIM T1",
    direction: "pickup" as const,
    luggageCount: "2",
  };
  const submission: PartnerBookingSubmission = {
    draft,
    idempotencyKey: "SIM-one-airport-submit-key",
    eligibilityVerificationId: verificationId,
    pickup: {
      address: draft.pickupAddress,
      lat: 25.033,
      lng: 121.565,
      coordinateSource: "manual_pin" as const,
      manualOverrideReason: "SIM manual location",
      surface: "partner_booking" as const,
    },
    dropoff: {
      address: draft.dropoffAddress,
      lat: 25.048,
      lng: 121.517,
      coordinateSource: "manual_pin" as const,
      manualOverrideReason: "SIM manual location",
      surface: "partner_booking" as const,
    },
    serviceability: null,
    providerState: {
      available: true,
      degraded: false,
      reasonCode: "available",
    },
  };
  const submit = (value: PartnerBookingSubmission = submission) =>
    submitPartnerProgramBooking({
      tenantSlug: entry.entrySlug,
      partnerUserRef: "SIM-existing-airport-owner",
      referenceToken: null,
      eligibilityVerificationId: null,
      submission: value,
      locale: "zh",
    });
  return {
    entry,
    verification,
    principal,
    rejectIngress: () => {
      rejectIngress = true;
    },
    wrongReadback: () => {
      wrongReadback = true;
    },
    calls,
    commands,
    draft,
    submission,
    submit,
    verificationId,
    orderId,
    bookingId,
    setVerification: (value: string) => {
      verificationStatus = value;
    },
    failVerification: () => {
      verificationFailure = true;
    },
    failRead: () => {
      readFailures = 1;
    },
    wrongFlight: () => {
      wrongFlight = true;
    },
    failGeo: () => {
      geoFailure = true;
    },
    omitEvaluation: () => {
      omitEvaluation = true;
    },
    setRouteDecision: (value: "serviceable" | "not_serviceable") => {
      routeDecision = value;
    },
    holdRoute: () => {
      let release!: () => void;
      routeHold = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    },
  };
}

function args(query: Record<string, string> = {}) {
  return {
    params: Promise.resolve({ tenantSlug: "sim-airport" }),
    searchParams: Promise.resolve({
      partnerUserRef: "SIM-existing-airport-owner",
      ...query,
    }),
  };
}

async function verifyThroughExistingPage(
  f: ReturnType<typeof fixture>,
  query: Record<string, string> = {},
) {
  render(await EligibilityPage(args(query)));
  if (f.entry.eligibilityMode === "bank_card_inline") {
    fireEvent.change(screen.getByLabelText("卡號末四碼"), {
      target: { value: "1234" },
    });
    fireEvent.change(screen.getByLabelText("持卡人姓名"), {
      target: { value: "SIM Airport Rider" },
    });
  }
  fireEvent.click(screen.getByRole("button", { name: "確認資格" }));
}

async function chooseMapLocations(
  container: HTMLElement,
  direction: "pickup" | "dropoff" = "pickup",
) {
  const pickers = container.querySelectorAll("[data-address-map-picker]");
  const queries =
    direction === "pickup"
      ? ["taoyuan airport", "taipei city hall"]
      : ["taipei city hall", "taoyuan airport"];
  for (const [index, query] of queries.entries()) {
    const picker = within(pickers[index] as HTMLElement);
    fireEvent.change(picker.getByRole("textbox", { name: "搜尋地址" }), {
      target: { value: query },
    });
    fireEvent.click(picker.getByRole("button", { name: "搜尋" }));
    fireEvent.click(
      await picker.findByRole("button", {
        name:
          query === "taoyuan airport"
            ? /Taoyuan Airport Terminal 1/
            : /Taipei City Hall/,
      }),
    );
  }
}

describe("normal airport eligibility, booking and actual record routes", () => {
  it.each(["pickup", "dropoff"] as const)(
    "creates an airport %s through the existing helper and rereads the exact IDs and airport fields",
    async (direction) => {
      const f = fixture();
      const result = await f.submit({
        ...f.submission,
        draft: { ...f.draft, direction },
      });
      expect(result).toMatchObject({
        ok: true,
        confirmation: {
          bookingId: f.bookingId,
          orderId: f.orderId,
          eligibilityVerificationId: f.verificationId,
          businessDispatchSubtype: "credit_card_airport_transfer",
          direction,
          flightNo: "SIM-101",
          terminal: "SIM T1",
        },
      });
      expect(f.commands).toHaveLength(1);
      expect(f.commands[0]).toMatchObject({
        businessDispatchSubtype: "credit_card_airport_transfer",
        idempotencyKey: f.submission.idempotencyKey,
        eligibilityVerificationId: f.verificationId,
        pickup: f.submission.pickup,
        dropoff: f.submission.dropoff,
        reservationWindowStart: "2099-06-05T02:00:00.000Z",
        reservationWindowEnd: "2099-06-05T03:00:00.000Z",
      });
      expect(f.commands[0]).not.toHaveProperty("partnerBookingDetails");
      expect(f.calls.map((call) => call.path)).toContain(
        "/api/partner/bookings/" + f.bookingId,
      );
      expect(f.calls.map((call) => call.path)).toContain(
        "/api/partner/orders/" + f.orderId,
      );
    },
  );

  it("obtains real API verification from the existing eligibility page, then books and reloads the same confirmation, record and program history", async () => {
    const f = fixture();
    await verifyThroughExistingPage(f);
    const continuation = await screen.findByRole("link", {
      name: "繼續建立預約",
    });
    const href = continuation.getAttribute("href")!;
    const url = new URL(href, "https://unit.example.test");
    expect(url.searchParams.get("eligibilityVerificationId")).toBe(
      f.verificationId,
    );
    expect(url.searchParams.get("partnerUserRef")).toBe(
      "SIM-existing-airport-owner",
    );
    expect(href).not.toContain("SIM-server-only-airport-session");
    const verificationCall = f.calls.find(
      (call) => call.path === "/api/partner/eligibility/verify",
    );
    expect(verificationCall?.body).toMatchObject({
      entrySlug: f.entry.entrySlug,
      cardLast4: "1234",
      cardholderName: "SIM Airport Rider",
    });
    expect(verificationCall?.headers.get("authorization")).toBe(
      "Bearer SIM-server-only-airport-session",
    );
    cleanup();
    const query = Object.fromEntries(url.searchParams);
    const { container } = render(await BookPage(args(query)));
    for (const [label, value] of [
      ["預約開始時間", "2099-06-05T10:00"],
      ["預約結束時間", "2099-06-05T11:00"],
      ["乘客姓名", "SIM Airport Rider"],
      ["乘客電話", "0900000000"],
      ["卡別", "SIM card program"],
      ["航班號碼", "SIM-101"],
      ["航廈", "SIM T1"],
      ["接送方向", "pickup"],
    ]) {
      fireEvent.change(screen.getByLabelText(new RegExp("^" + label)), {
        target: { value },
      });
    }
    await chooseMapLocations(container);
    const submit = screen.getByRole("button", { name: "建立預約" });
    await waitFor(() =>
      expect((submit as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(submit);
    await screen.findByTestId("partner-booking-confirmation");
    expect(screen.getByTestId("partner-booking-id").textContent).toBe(
      f.bookingId,
    );
    expect(screen.getByTestId("partner-order-id").textContent).toBe(f.orderId);
    expect(container.textContent).toContain("SIM-101");
    expect(container.textContent).not.toContain("表單驗證通過");
    const confirmationHref = screen
      .getByRole("link", { name: "預約確認" })
      .getAttribute("href")!;
    const confirmationQuery = Object.fromEntries(
      new URL(confirmationHref, "https://unit.example.test").searchParams,
    );
    cleanup();
    const confirmed = render(await ConfirmedPage(args(confirmationQuery)));
    expect(confirmed.container.textContent).toContain(f.bookingId);
    expect(confirmed.container.textContent).toContain(f.orderId);
    expect(confirmed.container.textContent).toContain("SIM-101");
    cleanup();
    const receipt = render(await ReceiptPage(args({ orderId: f.orderId })));
    expect(receipt.container.textContent).toContain("不代表已付款");
    expect(receipt.container.textContent).toContain(f.orderId);
    cleanup();
    const history = render(await TripsPage(args()));
    expect(history.container.textContent).toContain(f.bookingId);
    expect(history.container.textContent).not.toContain(
      "SIM-server-only-airport-session",
    );
    expect(f.commands).toHaveLength(1);
  });

  it.each(["pickup", "dropoff"] as const)(
    "submits two bags from the actual airport %s form through the normal action",
    async (direction) => {
      const f = fixture();
      await verifyThroughExistingPage(f);
      const continuation = await screen.findByRole("link", {
        name: "繼續建立預約",
      });
      const url = new URL(
        continuation.getAttribute("href")!,
        "https://unit.example.test",
      );
      expect(url.searchParams.get("eligibilityVerificationId")).toBe(
        f.verificationId,
      );
      cleanup();
      const { container } = render(
        await BookPage(args(Object.fromEntries(url.searchParams))),
      );
      for (const [label, value] of [
        ["預約開始時間", "2099-06-05T10:00"],
        ["預約結束時間", "2099-06-05T11:00"],
        ["乘客姓名", "SIM Airport Rider"],
        ["乘客電話", "0900000000"],
        ["卡別", "SIM card program"],
        ["航班號碼", "SIM-101"],
        ["航廈", "SIM T1"],
        ["接送方向", direction],
      ]) {
        fireEvent.change(screen.getByLabelText(new RegExp("^" + label)), {
          target: { value },
        });
      }
      const luggage = screen.getByRole("spinbutton", {
        name: "行李件數",
      }) as HTMLInputElement;
      expect(luggage.type).toBe("number");
      fireEvent.change(luggage, { target: { value: "2" } });
      expect(luggage.value).toBe("2");
      await chooseMapLocations(container, direction);
      const submit = screen.getByRole("button", { name: "建立預約" });
      await waitFor(() =>
        expect((submit as HTMLButtonElement).disabled).toBe(false),
      );
      fireEvent.click(submit);
      await screen.findByTestId("partner-booking-confirmation");
      const airport = { lat: 25.0797, lng: 121.2342 };
      const city = { lat: 25.0375, lng: 121.5637 };
      expect(f.commands).toHaveLength(1);
      expect(f.commands[0]).toMatchObject({
        businessDispatchSubtype: "credit_card_airport_transfer",
        eligibilityVerificationId: f.verificationId,
        direction,
        flightNo: "SIM-101",
        terminal: "SIM T1",
        luggageCount: 2,
        pickup: direction === "pickup" ? airport : city,
        dropoff: direction === "pickup" ? city : airport,
      });
      const bookingPosts = f.calls.filter(
        (call) => call.path === "/api/partner/bookings" && call.body !== null,
      );
      expect(bookingPosts).toHaveLength(1);
      expect(bookingPosts[0]!.body).toMatchObject({
        direction,
        luggageCount: 2,
      });
      expect(screen.getByTestId("partner-booking-id").textContent).toBe(
        f.bookingId,
      );
      expect(screen.getByTestId("partner-order-id").textContent).toBe(
        f.orderId,
      );
    },
  );

  it.each(["manual_review", "ineligible"])(
    "keeps the real %s eligibility outcome and never creates a booking",
    async (status) => {
      const f = fixture();
      f.setVerification(status);
      await verifyThroughExistingPage(f);
      await waitFor(() =>
        expect(
          document
            .querySelector("[data-verification-status]")
            ?.getAttribute("data-verification-status"),
        ).toBe(status),
      );
      expect(screen.queryByRole("link", { name: "繼續建立預約" })).toBeNull();
      expect(f.commands).toHaveLength(0);
    },
  );

  it("uses an existing issuer reference only on the server and returns a public verified-ID link", async () => {
    const f = fixture("reference_required");
    await verifyThroughExistingPage(f, {
      referenceToken: "SIM-private-issuer-reference",
    });
    const link = await screen.findByRole("link", { name: "繼續建立預約" });
    expect(
      f.calls.find((call) => call.path === "/api/partner/eligibility/verify")
        ?.body,
    ).toMatchObject({
      referenceToken: "SIM-private-issuer-reference",
      entrySlug: f.entry.entrySlug,
    });
    expect(document.body.innerHTML).not.toContain(
      "SIM-private-issuer-reference",
    );
    expect(document.body.innerHTML).not.toContain(
      "SIM-server-only-airport-session",
    );
    expect(link.getAttribute("href")).toContain(
      encodeURIComponent(f.verificationId),
    );
  });

  it("preserves the original missing-verification booking gate and original identity in the eligibility link", async () => {
    const f = fixture();
    const { container } = render(await BookPage(args()));
    const link = screen.getByRole("link", { name: "前往資格驗證" });
    expect(link.getAttribute("href")).toBe(
      "/sim-airport/eligibility?partnerUserRef=SIM-existing-airport-owner",
    );
    const button = screen.getByRole("button", { name: "建立預約" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(container.textContent).not.toContain("預約已建立並完成讀回");
    const result = await f.submit({
      ...f.submission,
      eligibilityVerificationId: "",
    });
    expect(result).toMatchObject({
      ok: false,
      errorCode: "ELIGIBILITY_VERIFICATION_REQUIRED",
    });
    expect(f.commands).toHaveLength(0);
  });

  it("keeps the same command and key after a real readback failure instead of claiming a local success", async () => {
    const f = fixture();
    f.failRead();
    expect(await f.submit()).toMatchObject({
      ok: false,
      errorCode: "PARTNER_AUTHORITY_UNAVAILABLE",
      eligibilityVerificationId: f.verificationId,
    });
    expect(await f.submit()).toMatchObject({
      ok: true,
      confirmation: { orderId: f.orderId, bookingId: f.bookingId },
    });
    expect(f.commands).toHaveLength(2);
    expect(f.commands[1]).toEqual(f.commands[0]);
  });

  it("does not confirm a created order whose airport readback belongs to a different flight", async () => {
    const f = fixture();
    f.wrongFlight();
    expect(await f.submit()).toMatchObject({
      ok: false,
      errorCode: "PARTNER_BOOKING_READBACK_MISMATCH",
    });
  });

  it("shows the normal API eligibility failure and never invents an eligible record", async () => {
    const f = fixture();
    f.failVerification();
    await verifyThroughExistingPage(f);
    await screen.findByRole("alert");
    expect(
      screen.queryByTestId("partner-eligibility-verification-id"),
    ).toBeNull();
    expect(screen.queryByRole("link", { name: "繼續建立預約" })).toBeNull();
    expect(f.commands).toHaveLength(0);
  });
});

/** Reads an existing real page first, so V-only against the old page fails a behavior assertion. */
async function normalMapAction() {
  const page = await BookPage(
    args({ eligibilityVerificationId: "elig-SIM-authority-airport-result" }),
  );
  const action = page.props.readMapAction as
    | undefined
    | ((
        request: Record<string, unknown>,
      ) => Promise<{ ok: boolean; data?: unknown; errorCode?: string }>);
  expect(typeof action).toBe("function");
  return action!;
}

describe("normal airport map ServerAction and canonical preview", () => {
  it.each(["pickup", "dropoff"] as const)(
    "uses the actual normal Partner bearer and canonical %s route evaluation",
    async (direction) => {
      const f = fixture();
      const action = await normalMapAction();
      const airport = { lat: 25.0797, lng: 121.2342 };
      const city = { lat: 25.0375, lng: 121.5637 };
      const origin = direction === "pickup" ? airport : city;
      const destination = direction === "pickup" ? city : airport;
      const result = await action({
        operation: "route",
        origin,
        destination,
        direction,
        requestedAt: "1900-01-01T00:00:00Z",
        requestedByActorId: "foreign-client-actor",
      });
      expect(result).toMatchObject({
        ok: true,
        data: {
          serviceAreaEvaluation: {
            decision: "serviceable",
            serviceProductType: "credit_card_airport_transfer",
          },
        },
      });
      const call = f.calls.find((c) => c.path === "/api/geo/route");
      expect(call?.body).toEqual({
        origin,
        destination,
        travelMode: "drive",
        locale: "zh",
        requestedByActorId: "SIM-airport-passenger",
        airportTransfer: { direction },
      });
      expect(call?.headers.get("authorization")).toBe(
        "Bearer SIM-server-only-airport-session",
      );
      expect(call?.headers.get("x-tenant-id")).toBe(f.entry.tenantId);
      expect(
        f.calls.find((c) => c.path === "/api/partner/ingress/handoff")?.body,
      ).toEqual({
        entrySlug: f.entry.entrySlug,
        partnerUserRef: "SIM-existing-airport-owner",
      });
      expect(JSON.stringify(result)).not.toContain(
        "SIM-server-only-airport-session",
      );
      expect(f.commands).toHaveLength(0);
    },
  );

  it("uses server-side normal geo search/resolve/reverse and returns only consumed provider health", async () => {
    const f = fixture();
    const action = await normalMapAction();
    expect(await action({ operation: "health" })).toEqual({
      ok: true,
      data: {
        provider: "mock",
        mode: "mock",
        status: "healthy",
        failClosed: false,
        mockAllowed: true,
      },
    });
    expect(
      await action({
        operation: "search",
        query: {
          q: "taoyuan airport",
          surface: "platform_admin",
          requestedByActorId: "foreign-client",
        },
      }),
    ).toMatchObject({
      ok: true,
      data: { candidates: [{ candidateId: "mock-taoyuan-airport-t1" }] },
    });
    expect(
      await action({
        operation: "resolve",
        command: {
          candidateId: "mock-taoyuan-airport-t1",
          addressText: "SIM airport",
          surface: "platform_admin",
          selectedByActorId: "foreign-client",
        },
      }),
    ).toMatchObject({
      ok: true,
      data: { address: { lat: 25.0797, lng: 121.2342 } },
    });
    expect(
      await action({
        operation: "reverse",
        command: {
          location: { lat: 25.0375, lng: 121.5637 },
          surface: "platform_admin",
          requestedByActorId: "foreign-client",
        },
      }),
    ).toMatchObject({
      ok: true,
      data: { address: { lat: 25.0375, lng: 121.5637 } },
    });
    const resolve = f.calls.find((c) => c.path === "/api/geo/resolve");
    expect(resolve?.body).toMatchObject({
      surface: "partner_booking",
      selectedByActorId: "SIM-airport-passenger",
    });
    expect(
      f.calls
        .filter((c) => c.path.startsWith("/api/geo/"))
        .every(
          (c) =>
            c.headers.get("authorization") ===
            "Bearer SIM-server-only-airport-session",
        ),
    ).toBe(true);
    expect(f.commands).toHaveLength(0);
  });

  it.each(["provider_unavailable", "missing_evaluation"])(
    "keeps %s explicit instead of fabricating serviceability",
    async (mode) => {
      const f = fixture();
      if (mode === "provider_unavailable") f.failGeo();
      else f.omitEvaluation();
      const action = await normalMapAction();
      expect(
        await action({
          operation: "route",
          origin: { lat: 25.0797, lng: 121.2342 },
          destination: { lat: 25.0375, lng: 121.5637 },
          direction: "pickup",
        }),
      ).toMatchObject({
        ok: false,
        errorCode:
          mode === "provider_unavailable"
            ? "GEO_PROVIDER_NOT_CONFIGURED"
            : "PARTNER_MAP_PREVIEW_UNAVAILABLE",
      });
      expect(f.commands).toHaveLength(0);
    },
  );

  it("requires the two actual points before route preview and marks external map SIM in the normal form", async () => {
    const f = fixture();
    const page = await BookPage(
      args({ eligibilityVerificationId: f.verificationId }),
    );
    expect(typeof page.props.readMapAction).toBe("function");
    const { container } = render(page);
    await screen.findByText(
      "地圖與地址資料為模擬；服務區域規則仍由預約系統實際判定。",
    );
    fireEvent.change(screen.getByLabelText("接送方向"), {
      target: { value: "pickup" },
    });
    const first = within(
      container.querySelectorAll("[data-address-map-picker]")[0] as HTMLElement,
    );
    fireEvent.change(first.getByRole("textbox", { name: "搜尋地址" }), {
      target: { value: "taoyuan airport" },
    });
    fireEvent.click(first.getByRole("button", { name: "搜尋" }));
    fireEvent.click(
      await first.findByRole("button", { name: /Taoyuan Airport Terminal 1/ }),
    );
    expect(f.calls.filter((c) => c.path === "/api/geo/route")).toHaveLength(0);
    expect(screen.queryByText("位於服務範圍內")).toBeNull();
    const second = within(
      container.querySelectorAll("[data-address-map-picker]")[1] as HTMLElement,
    );
    fireEvent.change(second.getByRole("textbox", { name: "搜尋地址" }), {
      target: { value: "taipei city hall" },
    });
    fireEvent.click(second.getByRole("button", { name: "搜尋" }));
    fireEvent.click(
      await second.findByRole("button", { name: /Taipei City Hall/ }),
    );
    await screen.findByText("位於服務範圍內");
    expect(
      f.calls.find((c) => c.path === "/api/geo/route")?.body,
    ).toMatchObject({
      origin: { lat: 25.0797, lng: 121.2342 },
      destination: { lat: 25.0375, lng: 121.5637 },
      airportTransfer: { direction: "pickup" },
    });
    expect(container.innerHTML).not.toContain(
      "SIM-server-only-airport-session",
    );
  });

  it("clears an old direction preview while the new read is pending and preserves a canonical refusal", async () => {
    const f = fixture();
    const page = await BookPage(
      args({ eligibilityVerificationId: f.verificationId }),
    );
    expect(typeof page.props.readMapAction).toBe("function");
    const { container } = render(
      React.cloneElement(page, { initialDraft: f.draft }),
    );
    await chooseMapLocations(container);
    await screen.findByText("位於服務範圍內");
    const button = screen.getByRole("button", {
      name: "建立預約",
    }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    const release = f.holdRoute();
    f.setRouteDecision("not_serviceable");
    fireEvent.change(screen.getByLabelText("接送方向"), {
      target: { value: "dropoff" },
    });
    await waitFor(() => expect(button.disabled).toBe(true));
    expect(screen.queryByText("位於服務範圍內")).toBeNull();
    release();
    await screen.findByText("不在服務範圍內");
    expect(button.disabled).toBe(true);
    expect(
      f.calls.filter((c) => c.path === "/api/geo/route").at(-1)?.body,
    ).toMatchObject({ airportTransfer: { direction: "dropoff" } });
    expect(f.commands).toHaveLength(0);
  });
});

describe("normal airport map provider concurrent health reads", () => {
  const healthy = {
    provider: "mock",
    mode: "mock",
    status: "healthy",
    failClosed: false,
    mockAllowed: true,
  } as const;
  const healthyResult: PartnerAirportMapResult = { ok: true, data: healthy };

  function healthReader(action: PartnerAirportMapAction) {
    const provider = createPartnerAirportMapProvider(action, "pickup");
    const getHealth = provider.getHealth;
    if (!getHealth)
      throw new Error("Existing provider health reader is missing");
    return getHealth;
  }

  it("coalesces simultaneous health callers on the same provider into one action", async () => {
    let finish: (result: PartnerAirportMapResult) => void = () => {
      throw new Error("Unit response gate is not initialized");
    };
    const response = new Promise<PartnerAirportMapResult>((resolve) => {
      finish = resolve;
    });
    const action = vi.fn<PartnerAirportMapAction>(() => response);
    const getHealth = healthReader(action);
    const first = getHealth();
    const second = getHealth();
    const third = getHealth();
    const admittedCalls = action.mock.calls.length;
    finish(healthyResult);
    expect(await Promise.all([first, second, third])).toEqual([
      healthy,
      healthy,
      healthy,
    ]);
    expect(admittedCalls).toBe(1);
    expect(first).toBe(second);
    expect(second).toBe(third);
    expect(action).toHaveBeenCalledExactlyOnceWith({ operation: "health" });
  });

  it("reads fresh health after success instead of retaining a completed snapshot", async () => {
    const changed = {
      ...healthy,
      status: "unhealthy",
      failClosed: true,
    } as const;
    const action = vi
      .fn<PartnerAirportMapAction>()
      .mockResolvedValueOnce(healthyResult)
      .mockResolvedValueOnce({ ok: true, data: changed });
    const getHealth = healthReader(action);
    const first = getHealth();
    expect(await first).toEqual(healthy);
    const next = getHealth();
    expect(next).not.toBe(first);
    expect(await next).toEqual(changed);
    expect(action).toHaveBeenCalledTimes(2);
    expect(action.mock.calls).toEqual([
      [{ operation: "health" }],
      [{ operation: "health" }],
    ]);
  });

  it.each(["action rejection", "reported unavailable"] as const)(
    "clears a shared %s so the next health call can recover",
    async (failure) => {
      const upstream = new Error("SIM external health failure");
      const action = vi.fn<PartnerAirportMapAction>();
      if (failure === "action rejection")
        action.mockRejectedValueOnce(upstream);
      else
        action.mockResolvedValueOnce({
          ok: false,
          errorCode: "SIM_HEALTH_UNAVAILABLE",
        });
      action.mockResolvedValue(healthyResult);
      const getHealth = healthReader(action);
      const first = getHealth();
      const second = getHealth();
      const admittedCalls = action.mock.calls.length;
      const outcomes = await Promise.allSettled([first, second]);
      expect(admittedCalls).toBe(1);
      expect(outcomes.map((outcome) => outcome.status)).toEqual([
        "rejected",
        "rejected",
      ]);
      for (const outcome of outcomes) {
        if (outcome.status !== "rejected")
          throw new Error("A failed health request must not appear healthy");
        if (failure === "action rejection")
          expect(outcome.reason).toBe(upstream);
        else
          expect(outcome.reason).toMatchObject({
            name: "AddressProviderUnavailableError",
            reasonCode: "SIM_HEALTH_UNAVAILABLE",
          });
      }
      const recovered = getHealth();
      expect(recovered).not.toBe(first);
      expect(await recovered).toEqual(healthy);
      expect(action).toHaveBeenCalledTimes(2);
    },
  );

  it("keeps separate provider instances independent even with the same action", async () => {
    const action = vi
      .fn<PartnerAirportMapAction>()
      .mockResolvedValue(healthyResult);
    const firstProvider = healthReader(action);
    const secondProvider = healthReader(action);
    const first = firstProvider();
    const second = secondProvider();
    expect(first).not.toBe(second);
    expect(await Promise.all([first, second])).toEqual([healthy, healthy]);
    expect(action).toHaveBeenCalledTimes(2);
    expect(action.mock.calls).toEqual([
      [{ operation: "health" }],
      [{ operation: "health" }],
    ]);
  });
});

const siteCookie = "drts_partner_embed_session_sim-airport";

async function signIn(f: ReturnType<typeof fixture>, failed = false) {
  const entry = (await loadSiteEntry(f.entry.entrySlug))!;
  const form = await siteContent(
    entry,
    { issuerSession: "SIM-signed", partnerUserRef: "untrusted" },
    "zh",
  );
  expect(form.type).toBe("form");
  expect(
    f.calls.every((call) => call.path.startsWith("/api/partner/entries/")),
  ).toBe(true);
  await expect(form.props.action()).rejects.toMatchObject({
    digest: expect.stringContaining(
      "/sim-airport/program/site" + (failed ? "?signInFailed=1" : ";"),
    ),
  });
}

async function approvedForm(f: ReturnType<typeof fixture>) {
  const entry = (await loadSiteEntry(f.entry.entrySlug))!;
  const result = await prepareBooking(
    {
      slug: entry.entrySlug,
      scope: siteScope(entry),
      actorId: f.principal.actorId,
    },
    "zh",
    "1234",
  );
  if (result.status !== "ready") throw new Error("Expected an approved form");
  return result.form.props.submitBookingAction as (
    submission: PartnerBookingSubmission,
  ) => Promise<{ ok: boolean; errorCode?: string }>;
}

describe("standalone airport site", () => {
  it("exchanges once, verifies, uses the authenticated map and retries the same booking after failed readback", async () => {
    const f = fixture();
    await signIn(f);
    expect(setCookie).toHaveBeenCalledWith(
      siteCookie,
      "SIM-server-only-airport-session",
      expect.objectContaining({
        httpOnly: true,
        secure: true,
        sameSite: "lax",
        path: "/sim-airport",
      }),
    );
    const { container } = render(
      await ProgramSite(
        args({
          eligibilityVerificationId: "forged",
          cardholderName: "untrusted",
          flightNo: "untrusted",
        }),
      ),
    );
    fireEvent.change(screen.getByLabelText("卡號末四碼"), {
      target: { value: "1234" },
    });
    fireEvent.click(screen.getByRole("button", { name: "確認資格" }));
    const tier = await screen.findByLabelText("卡別");
    expect((tier as HTMLInputElement).value).toBe("SIM card program");
    expect(container.innerHTML).not.toMatch(
      /untrusted|forged|SIM-issuer-private|SIM-benefit-private|SIM-server-only|BR198|0912-555-401/,
    );
    for (const [label, value] of [
      ["乘客姓名", "SIM passenger"],
      ["乘客電話", "0900000000"],
      ["航班號碼", "SIM-101"],
      ["航廈", "SIM T1"],
      ["接送方向", "pickup"],
    ] as const) {
      const input = screen.getByLabelText(label);
      expect((input as HTMLInputElement).value).toBe("");
      fireEvent.change(input, { target: { value } });
    }
    await chooseMapLocations(container);
    const submit = screen.getByRole("button", { name: "建立預約" });
    await waitFor(() =>
      expect((submit as HTMLButtonElement).disabled).toBe(false),
    );
    f.failRead();
    fireEvent.click(submit);
    fireEvent.click(submit);
    await screen.findByText(/PARTNER_AUTHORITY_UNAVAILABLE/);
    expect(screen.queryByTestId("partner-booking-confirmation")).toBeNull();
    expect(f.commands).toHaveLength(1);
    fireEvent.click(submit);
    await screen.findByTestId("partner-booking-confirmation");
    expect(screen.getByTestId("partner-booking-id").textContent).toBe(
      f.bookingId,
    );
    expect(screen.getByTestId("partner-order-id").textContent).toBe(f.orderId);
    expect(f.commands).toHaveLength(2);
    expect(f.commands[0]).toMatchObject({
      idempotencyKey: expect.any(String),
      eligibilityVerificationId: f.verificationId,
      flightNo: "SIM-101",
      passenger: { name: "SIM passenger", phone: "0900000000" },
    });
    expect(f.commands[0]).toEqual(f.commands[1]);
    expect(
      f.calls.filter((c) => c.path.endsWith("handoff")).map((c) => c.body),
    ).toEqual([
      {
        entrySlug: f.entry.entrySlug,
        partnerUserRef: "",
        issuerSession: "SIM-signed",
      },
    ]);
    expect(
      f.calls.filter((c) => c.path.endsWith("verify")).map((c) => c.body),
    ).toEqual([{ entrySlug: f.entry.entrySlug, cardLast4: "1234" }]);
    for (const call of f.calls.filter(
      (c) => !c.path.includes("/entries/") && !c.path.endsWith("handoff"),
    )) {
      expect(call.headers.get("Authorization")).toBe(
        "Bearer SIM-server-only-airport-session",
      );
      expect(call.headers.get("x-tenant-id")).toBe(f.entry.tenantId);
    }
    cleanup();
    expect(
      f.calls
        .filter((c) => c.path.startsWith("/api/partner/eligibility/"))
        .map((c) => c.path),
    ).toEqual(["/api/partner/eligibility/verify"]);
    render(
      await ConfirmedPage({
        params: args().params,
        searchParams: Promise.resolve({ bookingId: f.bookingId }),
      }),
    );
    expect(document.body.textContent).toContain(f.bookingId);
    expect(f.calls.filter((c) => c.path.endsWith("handoff"))).toHaveLength(1);
  }, 15000);

  it("does not reuse the previous account when fresh signed ingress fails", async () => {
    const f = fixture();
    jar.set(siteCookie, "old-session");
    f.rejectIngress();
    await signIn(f, true);
    render(await ProgramSite(args({ signInFailed: "1" })));
    expect(screen.queryByRole("button")).toBeNull();
    expect(setCookie).not.toHaveBeenCalled();
    expect(f.calls.some((c) => c.path === "/api/auth/session")).toBe(false);
  });

  it.each([
    ["manual_review", {}, "manual_review"],
    ["ineligible", {}, "ineligible"],
    ["eligible", { issuerAuthorizationRef: null }, "manual_review"],
    ["eligible", { cardProgramCode: null }, "manual_review"],
    ["eligible", { benefitReference: null }, "manual_review"],
    ["eligible", { tenantId: "another" }, "failed"],
    ["eligible", { partnerId: "another" }, "failed"],
    ["eligible", { partnerProgramId: "another" }, "failed"],
    ["eligible", { partnerEntrySlug: "another" }, "failed"],
    ["eligible", { expiresAt: "2001-01-01T00:00:00Z" }, "failed"],
    ["eligible", { eligibilityVerificationId: "" }, "failed"],
  ] as const)("blocks %s with %j", async (status, change, expected) => {
    const f = fixture();
    jar.set(siteCookie, "session");
    f.setVerification(status);
    Object.assign(f.verification, change);
    render(await ProgramSite(args()));
    fireEvent.change(screen.getByLabelText("卡號末四碼"), {
      target: { value: "1234" },
    });
    fireEvent.click(screen.getByRole("button", { name: "確認資格" }));
    await waitFor(() =>
      expect(
        document
          .querySelector("[data-verification-status]")
          ?.getAttribute("data-verification-status"),
      ).toBe(expected),
    );
    expect(screen.queryByRole("button", { name: "建立預約" })).toBeNull();
    expect(f.commands).toHaveLength(0);
  });

  it("closes a session that resolves to a different partner", async () => {
    const f = fixture();
    f.principal.partnerId = "another";
    jar.set(siteCookie, "session");
    render(await ProgramSite(args()));
    expect(screen.queryByRole("button")).toBeNull();
    expect(document.body.textContent).toContain("請回到合作夥伴登入");
    expect(f.calls.map((call) => call.path)).toEqual([
      "/api/partner/entries/" + f.entry.entrySlug,
      "/api/auth/session",
    ]);
  });

  it("rejects client replacement, changed card program, account switch, logout and program changes before booking", async () => {
    const f = fixture();
    jar.set(siteCookie, "session");
    const submit = await approvedForm(f);
    expect(
      await submit({ ...f.submission, eligibilityVerificationId: "other" }),
    ).toMatchObject({ errorCode: "ELIGIBILITY_VERIFICATION_MISMATCH" });
    expect(
      await submit({
        ...f.submission,
        draft: { ...f.submission.draft, cardTier: "changed" },
      }),
    ).toMatchObject({
      errorCode: "ELIGIBILITY_VERIFICATION_MISMATCH",
    });
    f.principal.actorId = "other";
    expect(await submit(f.submission)).toMatchObject({
      errorCode: "PARTNER_SESSION_UNAVAILABLE",
    });
    f.principal.actorId = "SIM-airport-passenger";
    jar.clear();
    expect(await submit(f.submission)).toMatchObject({
      errorCode: "PARTNER_SESSION_UNAVAILABLE",
    });
    jar.set(siteCookie, "session");
    f.entry.programId = "other";
    expect(await submit(f.submission)).toMatchObject({
      errorCode: "PARTNER_SESSION_UNAVAILABLE",
    });
    expect(f.commands).toHaveLength(0);
  });

  it("blocks an expired form before posting a booking", async () => {
    const f = fixture();
    jar.set(siteCookie, "session");
    const submit = await approvedForm(f);
    const now = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.parse("2100-01-01T00:00:00Z"));
    try {
      expect(await submit(f.submission)).toMatchObject({
        ok: false,
        errorCode: "ELIGIBILITY_VERIFICATION_EXPIRED",
      });
      expect(f.commands).toHaveLength(0);
    } finally {
      now.mockRestore();
    }
  });

  it("rejects an otherwise matching read from another program", async () => {
    const f = fixture();
    jar.set(siteCookie, "session");
    const submit = await approvedForm(f);
    f.wrongReadback();
    expect(await submit(f.submission)).toMatchObject({
      ok: false,
      errorCode: "PARTNER_BOOKING_READBACK_MISMATCH",
    });
    expect(f.commands).toHaveLength(1);
  });
});
