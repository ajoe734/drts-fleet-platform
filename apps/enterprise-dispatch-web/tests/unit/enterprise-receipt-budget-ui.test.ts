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
const loadUi = createUiModuleLoader(appRoot, {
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
          ? { value: "en" }
          : name === "drts_tenant_session"
            ? { value: "signed-session" }
            : undefined,
    }),
  },
  "next/link": { __esModule: true, default: "a" },
  "next/navigation": {
    useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  },
});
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
      expect(button.textContent).toContain("Booking blocked by policy or quota");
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
