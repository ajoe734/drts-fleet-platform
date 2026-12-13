// @vitest-environment jsdom
import { resolve } from "node:path";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as apiClient from "@drts/api-client";
import * as contracts from "@drts/contracts";
import * as uiTokens from "@drts/ui-tokens";
import * as uiWeb from "@drts/ui-web";
import { createUiModuleLoader } from "../../../../tests/unit/system-remediation/sr-wire-001/ui-module-loader";
import { enterpriseDispatchBookingRecord } from "../fixtures/dispatch-booking-fixture";

const appRoot = resolve(__dirname, "../..");
function loadBookingUi(locale: "en" | "zh") {
  const modules: Record<string, unknown> = {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/api-client": apiClient,
    "@drts/contracts": contracts,
    "@drts/ui-tokens": uiTokens,
    "@drts/ui-web": uiWeb,
    "@drts/ui-web/client": uiWeb,
    "next/headers": {
      cookies: async () => ({
        get: (name: string) =>
          name === "drts-locale-v2"
            ? { value: locale }
            : name === "drts_tenant_session"
              ? { value: "signed-session" }
              : undefined,
      }),
    },
    "next/link": { __esModule: true, default: "a" },
    "next/navigation": {
      useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
    },
  };
  const load = createUiModuleLoader(appRoot, modules);
  modules["@/components/booking-form"] = load<
    typeof import("@/components/booking-form")
  >(resolve(appRoot, "components/booking-form/index.ts"));
  return load;
}
const loadUi = loadBookingUi("en");
const { LanguageProvider } = loadUi<typeof import("@/lib/i18n")>(
  resolve(appRoot, "lib/i18n"),
);
const { EnterpriseBookingDetail, EnterpriseBookingHistory } = loadUi<
  typeof import("@/components/enterprise-booking-lifecycle")
>(resolve(appRoot, "components/enterprise-booking-lifecycle"));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each([
  { decision: "block", quotaBlocked: false, blocked: true },
  { decision: null, quotaBlocked: true, blocked: true },
  { decision: "allow", quotaBlocked: false, blocked: false },
  { decision: "require_approval", quotaBlocked: false, blocked: false },
  { decision: null, quotaBlocked: false, blocked: false },
])(
  "gates confirmation POST with decision=$decision and quotaBlocked=$quotaBlocked",
  async ({ decision, quotaBlocked, blocked }) => {
    const { default: ReviewBookingPage } = loadUi<
      typeof import("@/app/bookings/review/page")
    >(resolve(appRoot, "app/bookings/review/page.tsx"));
    vi.stubEnv("DRTS_API_URL", "https://enterprise.invalid");
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://enterprise.invalid");
    vi.stubEnv("DRTS_API_AUTH_AUDIENCE", "");
    const fare = { amountMinor: 72525, currency: "TWD" };
    const submit = vi.fn();
    vi.stubGlobal("fetch", async (input: URL | string, init?: RequestInit) => {
      const { pathname } = new URL(input, window.location.origin);
      const respond = (data: unknown) => Response.json({ data });
      switch (pathname) {
        case "/api/auth/session":
          return respond({
            active: true,
            identity: {
              realm: "tenant",
              tenantId: "tenant-eng",
              scopes: ["tenant:read", "tenant:write"],
            },
          });
        case "/api/tenant/cost-centers":
          return respond({
            items: [{ code: "ENG", name: "Engineering", activeFlag: true }],
          });
        case "/api/tenant/bookings/fare-preview":
          return respond({
            quotedFare: fare,
            inputSnapshot: {
              costCenterCode: "ENG",
              reservationWindowStart: "2099-01-05T02:00:00.000Z",
            },
          });
        case "/api/tenant/quotas/preview":
          return respond({
            periodKey: "2099-01",
            impacts: quotaBlocked
              ? [
                  {
                    scope: "tenant",
                    dimension: "booking_count",
                    delta: 1,
                    remainingAfter: 0,
                    triggered: "block",
                  },
                ]
              : [],
            combinedTriggered: quotaBlocked ? "block" : "none",
          });
        case "/api/tenant/approval-rules/evaluate":
          if (decision) return respond({ outcome: { decision } });
          return new Response(null, { status: 503 });
        case "/api/tenant/bookings":
          submit(init?.method, JSON.parse(String(init?.body)));
          return respond({
            bookingId: "booking-eng",
            orderId: "order-eng",
            status: "active",
          });
        default:
          return new Response(null, { status: 404 });
      }
    });
    render(
      React.createElement(LanguageProvider, {
        defaultLocale: "en",
        children: await ReviewBookingPage({
          searchParams: Promise.resolve({
            cc: "ENG",
            ccLabel: "ENG · Engineering",
            date: "2099-01-05",
            time: "10:00",
          }),
        }),
      }),
    );
    const button = screen.getByTestId<HTMLButtonElement>(
      "enterprise-booking-submit",
    );
    expect(screen.getByText(/725\.25/)).toBeDefined();
    expect(button.dataset.ready).toBe("true");
    const disabledBeforeClick = button.disabled;
    fireEvent.click(button);
    if (blocked) {
      expect.soft(disabledBeforeClick).toBe(true);
      expect.soft(submit).not.toHaveBeenCalled();
      expect(button.textContent).toContain(
        "Booking blocked by policy or quota",
      );
    } else {
      await waitFor(() =>
        expect(submit).toHaveBeenCalledExactlyOnceWith(
          "POST",
          expect.objectContaining({ costCenter: "ENG" }),
        ),
      );
    }
  },
);

it.each([true, false])(
  "shows the receipt entry in booking details only when the server confirms availability (%s)",
  async (available) => {
    const fetchBooking = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/download")) {
        expect(init?.method).toBe("HEAD");
        return new Response(null, { status: available ? 204 : 409 });
      }
      return Response.json({
        data: {
          ...enterpriseDispatchBookingRecord,
          status: "completed",
          orderStatus: "completed",
        },
      });
    });
    vi.stubGlobal("fetch", fetchBooking);
    render(
      React.createElement(LanguageProvider, {
        defaultLocale: "en",
        children: React.createElement(EnterpriseBookingDetail, {
          bookingId: enterpriseDispatchBookingRecord.bookingId,
          tenantId: enterpriseDispatchBookingRecord.tenantId,
        }),
      }),
    );
    expect(await screen.findByText("Booked by")).toBeDefined();
    expect(screen.getByText("Completed")).toBeDefined();
    expect(
      screen.getByRole("link", { name: "My bookings" }).getAttribute("href"),
    ).toBe("/bookings");
    const receiptPath = `/receipts/${enterpriseDispatchBookingRecord.bookingId}`;
    await vi.waitFor(() =>
      expect(fetchBooking).toHaveBeenCalledWith(
        `${receiptPath}/download`,
        expect.objectContaining({ method: "HEAD" }),
      ),
    );
    if (available) {
      expect(
        (
          await screen.findByRole("link", { name: "View receipt" })
        ).getAttribute("href"),
      ).toBe(receiptPath);
    } else {
      expect(screen.queryByRole("link", { name: "View receipt" })).toBeNull();
    }
  },
);

it("renders the English dispatch outcome on the actual history row", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      data: {
        items: [
          { ...enterpriseDispatchBookingRecord, orderStatus: "no_supply" },
        ],
        pagination: { page: 1, pageSize: 20, totalItems: 1, totalPages: 1 },
      },
    }),
  );
  render(
    React.createElement(LanguageProvider, {
      defaultLocale: "en",
      children: React.createElement(EnterpriseBookingHistory, {
        tenantId: enterpriseDispatchBookingRecord.tenantId,
      }),
    }),
  );
  expect(await screen.findByText("No available vehicle")).toBeDefined();
});

it("opens the cancelled trip outcome from booking details", async () => {
  const booking = {
    ...enterpriseDispatchBookingRecord,
    status: "cancelled",
    orderStatus: "cancelled",
  };
  const fetchBooking = vi.fn(async () => Response.json({ data: booking }));
  vi.stubGlobal("fetch", fetchBooking);
  render(
    React.createElement(LanguageProvider, {
      defaultLocale: "en",
      children: React.createElement(EnterpriseBookingDetail, {
        bookingId: booking.bookingId,
        tenantId: booking.tenantId,
      }),
    }),
  );
  const outcome = await screen.findByRole("link", {
    name: "View trip outcome",
  });
  expect(outcome.getAttribute("href")).toBe(`/receipts/${booking.bookingId}`);
  expect(screen.queryByRole("link", { name: "View receipt" })).toBeNull();
  expect(fetchBooking).toHaveBeenCalledTimes(1);
});

it.each([
  {
    locale: "en",
    cancelLabel: "Cancel booking",
    outcomeLabel: "View trip outcome",
    outcomeReason:
      "Trip cancelled through Enterprise Dispatch. Cancelled trips do not have a receipt.",
  },
  {
    locale: "zh",
    cancelLabel: "取消預約",
    outcomeLabel: "查看行程結果",
    outcomeReason: "行程已透過企業派車取消。已取消的行程不提供收據。",
  },
] as const)(
  "shows the recorded Enterprise Dispatch cancellation after clicking Cancel in $locale",
  async ({ locale, cancelLabel, outcomeLabel, outcomeReason }) => {
    const load = loadBookingUi(locale);
    const { LanguageProvider } = load<typeof import("@/lib/i18n")>(
      resolve(appRoot, "lib/i18n"),
    );
    const { EnterpriseBookingDetail } = load<
      typeof import("@/components/enterprise-booking-lifecycle")
    >(resolve(appRoot, "components/enterprise-booking-lifecycle"));
    const { default: ReceiptPage } = load<
      typeof import("@/app/receipts/[bookingId]/page")
    >(resolve(appRoot, "app/receipts/[bookingId]/page.tsx"));
    const booking: contracts.BookingRecord = {
      ...enterpriseDispatchBookingRecord,
      status: "active",
      orderStatus: "created",
      approvalState: "not_required",
      cancelableUntil: "2099-01-04T02:00:00Z",
    };
    const apiOrigin = "https://enterprise.invalid";
    const bookingPath = `/api/tenant/bookings/${booking.bookingId}`;
    const orderPath = `/api/tenant/orders/${booking.orderId}`;
    const receiptPath = `/receipts/${booking.bookingId}`;
    let recordedReason: string | null = null;
    vi.stubEnv("DRTS_API_URL", apiOrigin);
    vi.stubEnv("NEXT_PUBLIC_API_URL", apiOrigin);
    vi.stubEnv("DRTS_API_AUTH_AUDIENCE", "");
    const fetchBooking = vi.fn(
      async (input: URL | string, init?: RequestInit) => {
        const path = new URL(input, apiOrigin).pathname.replace(
          /^\/control-plane-proxy(?=\/)/,
          "",
        );
        const respond = (data: unknown) => Response.json({ data });
        switch (path) {
          case "/api/auth/session":
            return respond({
              active: true,
              identity: {
                realm: "tenant",
                tenantId: booking.tenantId,
                scopes: ["tenant:read", "tenant:write"],
              },
            });
          case bookingPath:
            return respond(booking);
          case `${bookingPath}/cancel`:
            expect(init?.method).toBe("POST");
            recordedReason = JSON.parse(String(init?.body)).reason;
            booking.status = booking.orderStatus = "cancelled";
            return respond(booking);
          case orderPath:
            return respond({ ...booking, cancelReason: recordedReason });
          default:
            return new Response(null, { status: 404 });
        }
      },
    );
    vi.stubGlobal("fetch", fetchBooking);
    const wrap = (children: React.ReactNode) =>
      React.createElement(LanguageProvider, {
        defaultLocale: locale,
        children,
      });
    const detail = render(
      wrap(
        React.createElement(EnterpriseBookingDetail, {
          bookingId: booking.bookingId,
          tenantId: booking.tenantId,
        }),
      ),
    );
    const cancel = await screen.findByRole<HTMLButtonElement>("button", {
      name: cancelLabel,
    });
    expect(cancel.disabled).toBe(false);
    fireEvent.click(cancel);
    const outcome = await screen.findByRole("link", { name: outcomeLabel });
    expect(outcome.getAttribute("href")).toBe(receiptPath);
    expect(recordedReason).toBe("Cancelled from Enterprise Dispatch");
    detail.unmount();

    const receipt = render(
      wrap(
        await ReceiptPage({
          params: Promise.resolve({ bookingId: booking.bookingId }),
        }),
      ),
    );
    const reads = fetchBooking.mock.calls.map(
      ([input]) => new URL(input, apiOrigin).pathname,
    );
    expect(reads).toContain(orderPath);
    expect(reads).not.toContain(`${bookingPath}/receipt`);
    expect(
      receipt.container.querySelector(`a[href="${receiptPath}/download"]`),
    ).toBeNull();
    expect(screen.getByText(outcomeReason)).toBeDefined();
  },
);

it.each([
  { locale: "en", editLabel: "Edit", placardLabel: "Placard", changed: false },
  { locale: "zh", editLabel: "修改", placardLabel: "舉牌", changed: true },
] as const)(
  "round-trips a saved welcome placard through the $locale editor and confirmation",
  async ({ locale, editLabel, placardLabel, changed }) => {
    const load = loadBookingUi(locale);
    const { LanguageProvider } = load<typeof import("@/lib/i18n")>(
      resolve(appRoot, "lib/i18n"),
    );
    const { EnterpriseBookingDetail } = load<
      typeof import("@/components/enterprise-booking-lifecycle")
    >(resolve(appRoot, "components/enterprise-booking-lifecycle"));
    const { default: NewBookingPage } = load<
      typeof import("@/app/bookings/new/page")
    >(resolve(appRoot, "app/bookings/new/page.tsx"));
    const { default: ReviewBookingPage } = load<
      typeof import("@/app/bookings/review/page")
    >(resolve(appRoot, "app/bookings/review/page.tsx"));
    const notes = "Meet by the lobby. Ask for 張小姐.";
    const placard = "Guest 「A」";
    const booking = {
      ...enterpriseDispatchBookingRecord,
      reservationWindowStart: "2099-01-05T02:00:00.000Z",
      reservationWindowEnd: "2099-01-05T03:00:00.000Z",
      modifiableUntil: "2099-01-05T01:00:00.000Z",
      costCenter: null,
      notes: `${notes} · 需舉牌「${placard}」`,
    };
    const bookingPath = `/api/tenant/bookings/${booking.bookingId}`;
    const apiOrigin = "https://enterprise.invalid";
    const update = vi.fn();
    vi.stubEnv("DRTS_API_URL", apiOrigin);
    vi.stubEnv("NEXT_PUBLIC_API_URL", apiOrigin);
    vi.stubEnv("DRTS_API_AUTH_AUDIENCE", "");
    vi.stubGlobal("fetch", async (input: URL | string, init?: RequestInit) => {
      const path = new URL(input, apiOrigin).pathname.replace(
        /^\/control-plane-proxy(?=\/)/,
        "",
      );
      const respond = (data: unknown) => Response.json({ data });
      if (path === bookingPath) {
        if (init?.method === "PUT") update(JSON.parse(String(init.body)));
        return respond(booking);
      }
      if (path === "/api/auth/session") {
        return respond({
          active: true,
          identity: {
            realm: "tenant",
            tenantId: booking.tenantId,
            scopes: ["tenant:read", "tenant:write"],
          },
        });
      }
      if (
        ["passengers", "addresses", "cost-centers"].some(
          (name) => path === `/api/tenant/${name}`,
        )
      ) {
        return respond({ items: [] });
      }
      return new Response(null, { status: 404 });
    });
    const wrap = (children: React.ReactNode) =>
      React.createElement(LanguageProvider, {
        defaultLocale: locale,
        children,
      });
    const detail = render(
      wrap(
        React.createElement(EnterpriseBookingDetail, {
          bookingId: booking.bookingId,
          tenantId: booking.tenantId,
        }),
      ),
    );
    const editLink = await screen.findByRole<HTMLAnchorElement>("link", {
      name: editLabel,
    });
    expect(editLink.getAttribute("aria-disabled")).toBe("false");
    const editParams = Object.fromEntries(new URL(editLink.href).searchParams);
    detail.unmount();

    const form = render(
      wrap(await NewBookingPage({ searchParams: Promise.resolve(editParams) })),
    );
    expect(screen.getByRole("textbox", { name: /notes/i })).toHaveProperty(
      "value",
      notes,
    );
    const placardInput = screen.getByRole("textbox", { name: /placard/i });
    expect(placardInput).toHaveProperty("value", placard);
    const expectedPlacard = changed ? "Updated Guest" : placard;
    if (changed)
      fireEvent.change(placardInput, { target: { value: expectedPlacard } });
    const reviewLink = form.container.querySelector<HTMLAnchorElement>(
      '[data-drt-intent="enterprise-review"]',
    )!;
    expect(reviewLink.getAttribute("aria-disabled")).not.toBe("true");
    const reviewParams = Object.fromEntries(
      new URL(reviewLink.href).searchParams,
    );
    form.unmount();

    render(
      wrap(
        await ReviewBookingPage({
          searchParams: Promise.resolve(reviewParams),
        }),
      ),
    );
    expect(screen.getByText(placardLabel)).toBeDefined();
    expect(screen.getByText(expectedPlacard)).toBeDefined();
    expect(screen.getByText(notes)).toBeDefined();
    expect(screen.queryByText(/需舉牌「/)).toBeNull();
    fireEvent.click(screen.getByTestId("enterprise-booking-submit"));
    await waitFor(() =>
      expect(update).toHaveBeenCalledExactlyOnceWith(
        changed ? { notes: `${notes} · 需舉牌「${expectedPlacard}」` } : {},
      ),
    );
  },
);

it("refreshes the actual draft preview when pickup changes", async () => {
  const { EnterpriseBookingForm } = loadUi<
    typeof import("@/components/booking-form/enterprise-booking-form")
  >(resolve(appRoot, "components/booking-form/enterprise-booking-form.tsx"));
  const { createEnterpriseBookingDraft } = loadUi<
    typeof import("@/lib/enterprise-booking-draft")
  >(resolve(appRoot, "lib/enterprise-booking-draft"));
  const fetchPreview = vi.fn(async (path: string, request: RequestInit) => {
    expect(path).toBe("/bookings/preview");
    const body = JSON.parse(String(request.body));
    expect(body.costCenterCode).toBe("ENG");
    const changed = body.command.pickup.address === "Second office";
    return Response.json({
      quota: null,
      fare: { currency: "TWD", amountMinor: changed ? 123456 : 45525 },
      impact: null,
      decision: changed ? "allow" : "block",
    });
  });
  vi.stubGlobal("fetch", fetchPreview);
  render(
    React.createElement(LanguageProvider, {
      defaultLocale: "en",
      children: React.createElement(EnterpriseBookingForm, {
        initialDraft: {
          ...createEnterpriseBookingDraft("en"),
          pickup: "First office",
          pickupAddressId: "saved-pickup",
          reservationDate: "2099-01-05",
          reservationTime: "10:00",
          costCenterCode: "ENG",
          costCenterLabel: "ENG · Engineering",
        },
        passengers: [],
        addresses: [],
        costCenters: ["ENG · Engineering"],
      }),
    }),
  );
  expect(await screen.findByText("Blocked by policy")).toBeDefined();
  expect(screen.getByText(/455\.25/)).toBeDefined();

  fireEvent.change(screen.getByDisplayValue("First office"), {
    target: { value: "Second office" },
  });
  expect(screen.queryByText("Blocked by policy")).toBeNull();
  expect(await screen.findByText("No approval required")).toBeDefined();
  expect(screen.getByText(/1,234\.56/)).toBeDefined();
  const requests = fetchPreview.mock.calls.map(([, request]) =>
    JSON.parse(String(request.body)),
  );
  expect(requests[0].command.pickupAddressId).toBe("saved-pickup");
  expect(requests[1].command).not.toHaveProperty("pickupAddressId");
});

it.each([
  {
    locale: "en",
    centerBalance: /Rides left: 8/,
    approvalUnavailable: "Approval preview unavailable",
    quotaBlocked: "Booking blocked by quota",
  },
  {
    locale: "zh",
    centerBalance: /可用趟次：8/,
    approvalUnavailable: "暫時無法預覽審批結果",
    quotaBlocked: "額度限制，無法預約",
  },
] as const)(
  "shows the tenant quota block in the $locale draft when only approval evaluation fails",
  async ({ locale, centerBalance, approvalUnavailable, quotaBlocked }) => {
    const load = loadBookingUi(locale);
    const { LanguageProvider } = load<typeof import("@/lib/i18n")>(
      resolve(appRoot, "lib/i18n"),
    );
    const { EnterpriseBookingForm } = load<
      typeof import("@/components/booking-form/enterprise-booking-form")
    >(resolve(appRoot, "components/booking-form/enterprise-booking-form.tsx"));
    const { createEnterpriseBookingDraft } = load<
      typeof import("@/lib/enterprise-booking-draft")
    >(resolve(appRoot, "lib/enterprise-booking-draft"));
    const { POST: postPreview } = load<
      typeof import("@/app/bookings/preview/route")
    >(resolve(appRoot, "app/bookings/preview/route.ts"));
    const { default: ReviewBookingPage } = load<
      typeof import("@/app/bookings/review/page")
    >(resolve(appRoot, "app/bookings/review/page.tsx"));
    const apiOrigin = "https://enterprise.invalid";
    const center = { code: "ENG", name: "Engineering", activeFlag: true };
    const fare = { currency: "TWD", amountMinor: 72525 };
    const periodKey = "2099-01";
    const reservationWindowStart = "2099-01-05T02:00:00.000Z";
    const evaluateApproval = vi.fn(() => new Response(null, { status: 503 }));
    const submit = vi.fn();
    vi.stubEnv("DRTS_API_URL", apiOrigin);
    vi.stubEnv("NEXT_PUBLIC_API_URL", apiOrigin);
    vi.stubEnv("DRTS_API_AUTH_AUDIENCE", "");
    vi.stubGlobal("fetch", async (input: URL | string, init?: RequestInit) => {
      const url = new URL(input, apiOrigin);
      const respond = (data: unknown) => Response.json({ data });
      switch (url.pathname) {
        case "/bookings/preview":
          return postPreview(new Request(url, init));
        case "/api/auth/session":
          return respond({
            active: true,
            identity: {
              realm: "tenant",
              tenantId: "tenant-eng",
              scopes: ["tenant:read", "tenant:write"],
            },
          });
        case "/api/tenant/cost-centers":
          return respond({ items: [center] });
        case "/api/tenant/cost-centers/ENG/quota":
          return respond({
            periodKey,
            limit: { currency: fare.currency },
            usage: { amountMinorRemaining: 372525 },
          });
        case "/api/tenant/bookings/fare-preview":
          return respond({
            quotedFare: fare,
            inputSnapshot: {
              costCenterCode: center.code,
              reservationWindowStart,
            },
          });
        case "/api/tenant/quotas/preview":
          return respond({
            periodKey,
            impacts: [
              {
                scope: "tenant",
                dimension: "booking_count",
                remainingAfter: -1,
                triggered: "block",
              },
              {
                scope: "tenant",
                dimension: "amount_minor",
                remainingAfter: 100000,
                triggered: "none",
              },
              {
                scope: "cost_center",
                dimension: "booking_count",
                remainingAfter: 8,
                triggered: "none",
              },
              {
                scope: "cost_center",
                dimension: "amount_minor",
                remainingAfter: 300000,
                triggered: "none",
              },
            ],
            combinedTriggered: "block",
          });
        case "/api/tenant/approval-rules/evaluate":
          return evaluateApproval();
        case "/api/tenant/bookings":
        case "/control-plane-proxy/api/tenant/bookings":
          submit(init?.method);
          return new Response(null, { status: 409 });
        default:
          return new Response(null, { status: 404 });
      }
    });
    const wrap = (children: React.ReactNode) =>
      React.createElement(LanguageProvider, {
        defaultLocale: locale,
        children,
      });
    const form = render(
      wrap(
        React.createElement(EnterpriseBookingForm, {
          initialDraft: {
            ...createEnterpriseBookingDraft(locale),
            pickup: "Office",
            dropoff: "Station",
            costCenterCode: center.code,
            costCenterLabel: "ENG · Engineering",
            reservationDate: "2099-01-05",
            reservationTime: "10:00",
          },
          passengers: [],
          addresses: [],
          costCenters: ["ENG · Engineering"],
        }),
      ),
    );
    expect(await screen.findByText(centerBalance)).toBeDefined();
    expect(screen.getByText(approvalUnavailable)).toBeDefined();
    expect(evaluateApproval).toHaveBeenCalledTimes(1);
    expect.soft(screen.queryByText(quotaBlocked)).not.toBeNull();

    const reviewLink = form.container.querySelector<HTMLAnchorElement>(
      '[data-drt-intent="enterprise-review"]',
    )!;
    expect(reviewLink.getAttribute("aria-disabled")).not.toBe("true");
    const searchParams = Object.fromEntries(
      new URL(reviewLink.href).searchParams,
    );
    form.unmount();
    render(
      wrap(
        await ReviewBookingPage({
          searchParams: Promise.resolve(searchParams),
        }),
      ),
    );
    const submitButton = screen.getByTestId<HTMLButtonElement>(
      "enterprise-booking-submit",
    );
    expect(evaluateApproval).toHaveBeenCalledTimes(2);
    expect(submitButton.dataset.ready).toBe("true");
    expect(submitButton.disabled).toBe(true);
    fireEvent.click(submitButton);
    expect(submit).not.toHaveBeenCalled();
  },
);
