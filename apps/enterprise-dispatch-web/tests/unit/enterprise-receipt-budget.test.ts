import { resolve } from "node:path";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as apiClient from "@drts/api-client";
import * as contracts from "@drts/contracts";
import type { BookingRecord, OwnedOrderRecord } from "@drts/contracts";
import * as uiTokens from "@drts/ui-tokens";
import * as uiWeb from "@drts/ui-web";
import { createUiModuleLoader } from "../../../../tests/unit/system-remediation/sr-wire-001/ui-module-loader";

const appRoot = resolve(__dirname, "../..");
const costCenterCode = "CC-ENG-2";
const quotaPath = `/api/tenant/cost-centers/${encodeURIComponent(costCenterCode)}/quota`;
const bookingId = "EB-7K2E1D";
const bookingPath = `/api/tenant/bookings/${bookingId}`;
const orderPath = "/api/tenant/orders/order-eng";

function loadBookingPage(locale: "en" | "zh", signedIn = true) {
  return createUiModuleLoader(appRoot, {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/api-client": apiClient,
    "@drts/contracts": contracts,
    "@drts/ui-tokens": uiTokens,
    "@drts/ui-web": uiWeb,
    "next/headers": {
      cookies: async () => ({
        get: (name: string) =>
          name === "drts-locale-v2"
            ? { value: locale }
            : name === "drts_tenant_session" && signedIn
              ? { value: "signed-session" }
              : undefined,
      }),
    },
    "next/link": {
      __esModule: true,
      default: ({
        href,
        children,
      }: {
        href: string;
        children: React.ReactNode;
      }) => React.createElement("a", { href }, children),
    },
    "next/navigation": {
      useRouter: () => ({}),
      notFound: () => {
        throw new Error("Not found");
      },
    },
  });
}

function apiResponse(data: unknown, status = 200) {
  return Response.json({ data }, { status });
}

function mockEnterpriseApi(
  quotaStatus = 200,
  remaining: number | null = 524675,
  booking?: Partial<
    Pick<
      BookingRecord,
      "status" | "tenantId" | "orderStatus" | "approvalState" | "notes"
    >
  > & {
    responseStatus?: number;
    businessDispatchSubtype?: BookingRecord["businessDispatchSubtype"] | null;
    cancelledOrder?: Partial<
      Pick<
        OwnedOrderRecord,
        "tenantId" | "bookingId" | "orderId" | "status" | "cancelReason"
      >
    >;
  },
  receipt?: { tenantId?: string; pdf?: boolean },
  policy?: {
    requests: { path: string; body: unknown }[];
    decision: "require_approval" | "allow" | "block";
  },
  directory = [{ code: costCenterCode, name: "Engineering", activeFlag: true }],
) {
  vi.stubEnv("DRTS_API_URL", "https://enterprise.invalid");
  vi.stubEnv("DRTS_API_AUTH_AUDIENCE", "");
  const requests: {
    path: string;
    authorization: string | null;
    tenantId: string | null;
  }[] = [];
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const { pathname: path, searchParams } = new URL(input);
    const headers = new Headers(init?.headers);
    requests.push({
      path,
      authorization: headers.get("authorization"),
      tenantId: headers.get("x-tenant-id"),
    });
    if (path === "/api/auth/session") {
      return apiResponse({
        active: true,
        identity: {
          realm: "tenant",
          tenantId: "tenant-eng",
          scopes: ["tenant:read", "tenant:write"],
        },
      });
    }
    if (path === "/api/tenant/cost-centers") {
      return apiResponse({
        items:
          searchParams.get("activeOnly") === "true"
            ? directory.filter((row) => row.activeFlag)
            : directory,
      });
    }
    if (booking && path === bookingPath) {
      if (booking.responseStatus) {
        return apiResponse(null, booking.responseStatus);
      }
      return apiResponse({
        bookingId,
        orderId: "order-eng",
        tenantId: booking.tenantId ?? "tenant-eng",
        status: booking.status,
        orderStatus: booking.orderStatus,
        approvalState: booking.approvalState,
        notes: booking.notes,
        serviceBucket: "business_dispatch",
        businessDispatchSubtype:
          booking.businessDispatchSubtype === undefined
            ? "enterprise_dispatch"
            : booking.businessDispatchSubtype,
        pickup: { address: "Engineering office" },
        dropoff: { address: "Taipei Main Station" },
        passenger: { name: "Test passenger" },
        reservationWindowStart: "2026-12-15T10:00:00+08:00",
        costCenter: costCenterCode,
        quotedFare: { amountMinor: 218000, currency: "TWD" },
      });
    }
    if (booking?.cancelledOrder && path === orderPath) {
      return apiResponse({
        bookingId,
        orderId: "order-eng",
        tenantId: "tenant-eng",
        status: "cancelled",
        cancelReason: "no_supply_cancelled",
        ...booking.cancelledOrder,
      });
    }
    if (path === `${bookingPath}/receipt`) {
      if (!receipt) return apiResponse(null, 409);
      return apiResponse({
        tenantId: receipt.tenantId ?? "tenant-eng",
        orderId: "order-eng",
        bookingId,
        completedAt: "2026-12-15T03:00:00Z",
        actualFare: { currency: "TWD", amountMinor: 72525 },
      });
    }
    if (receipt?.pdf && path === `${bookingPath}/receipt/pdf`) {
      return apiResponse({
        orderId: "order-eng",
        mimeType: "application/pdf",
        contentBase64: Buffer.from("%PDF-1.4 sample").toString("base64"),
        bytes: 15,
      });
    }
    if (policy && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      policy.requests.push({ path, body });
      const money = { currency: "TWD", amountMinor: 72525 };
      const reservationWindowStart = "2099-01-05T02:00:00.000Z";
      if (path === "/api/tenant/bookings/fare-preview") {
        return apiResponse({
          quotedFare: money,
          inputSnapshot: {
            amountMinor: money.amountMinor,
            currency: money.currency,
            passengerRole: "employee",
            passengerId: "passenger-1",
            costCenterCode: body.costCenter,
            reservationWindowStart,
          },
        });
      }
      if (path === "/api/tenant/quotas/preview") {
        return apiResponse({
          periodKey: "2099-01",
          impacts: [
            {
              scope: "cost_center",
              dimension: "booking_count",
              delta: 1,
              remainingAfter: 3,
            },
            {
              scope: "cost_center",
              dimension: "amount_minor",
              delta: money.amountMinor,
              remainingAfter: 31775,
            },
          ],
          combinedTriggered: "approval",
        });
      }
      if (path === "/api/tenant/approval-rules/evaluate") {
        return apiResponse({ outcome: { decision: policy.decision } });
      }
    }
    if (path === quotaPath) {
      return apiResponse(
        {
          tenantId: "tenant-eng",
          costCenterCode,
          period: "monthly",
          periodKey: "2026-12",
          usage: { amountMinorRemaining: remaining },
          limit: {
            currency: "TWD",
            amountMinorLimit: remaining === null ? null : 700000,
          },
        },
        quotaStatus,
      );
    }
    return apiResponse(null, 404);
  });
  return requests;
}

async function renderReview(
  costCenter = costCenterCode,
  signedIn = true,
  costCenterLabel = costCenter,
  vehicle?: "sedan" | "van",
) {
  const loadUi = loadBookingPage("en", signedIn);
  const { default: ReviewBookingPage } = loadUi<
    typeof import("@/app/bookings/review/page")
  >(resolve(appRoot, "app/bookings/review/page.tsx"));
  const { LanguageProvider } = loadUi<typeof import("@/lib/i18n")>(
    resolve(appRoot, "lib/i18n.tsx"),
  );
  return renderToStaticMarkup(
    React.createElement(LanguageProvider, {
      defaultLocale: "en",
      children: await ReviewBookingPage({
        searchParams: Promise.resolve({
          cc: costCenter,
          ccLabel: costCenterLabel,
          vehicle,
          date: "2099-01-05",
          time: "10:00",
        }),
      }),
    }),
  );
}

async function loadReceipt(signedIn = true, locale: "en" | "zh" = "en") {
  const loadUi = loadBookingPage(locale, signedIn);
  const { default: ReceiptPage } = loadUi<
    typeof import("@/app/receipts/[bookingId]/page")
  >(resolve(appRoot, "app/receipts/[bookingId]/page.tsx"));
  return ReceiptPage({ params: Promise.resolve({ bookingId }) });
}

async function renderSubmitted(locale: "en" | "zh") {
  const loadUi = loadBookingPage(locale);
  const { default: SubmittedBookingPage } = loadUi<
    typeof import("@/app/bookings/submitted/page")
  >(resolve(appRoot, "app/bookings/submitted/page.tsx"));
  return renderToStaticMarkup(
    await SubmittedBookingPage({
      searchParams: Promise.resolve({ bookingId, approvalState: "pending" }),
    }),
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("enterprise booking detail session", () => {
  it.each([
    ["en", 503, "Service is temporarily degraded"],
    ["zh", 503, "服務暫時降級"],
    ["en", 401, "Sign-in required again"],
  ] as const)(
    "renders the %s gate for session API status %i",
    async (locale, status, title) => {
      vi.stubEnv("DRTS_API_URL", "https://enterprise.invalid");
      vi.stubEnv("DRTS_API_AUTH_AUDIENCE", "");
      const fetchSession = vi.fn(async () => apiResponse(null, status));
      vi.stubGlobal("fetch", fetchSession);
      const loadUi = loadBookingPage(locale);
      const { default: BookingDetailPage } = loadUi<
        typeof import("@/app/bookings/[bookingId]/page")
      >(resolve(appRoot, "app/bookings/[bookingId]/page.tsx"));
      const page = await BookingDetailPage({
        params: Promise.resolve({ bookingId }),
      });
      const html = renderToStaticMarkup(await page.type(page.props));

      expect(html).toContain(title);
      expect(fetchSession).toHaveBeenCalledExactlyOnceWith(
        new URL("https://enterprise.invalid/api/auth/session"),
        expect.objectContaining({ cache: "no-store" }),
      );
    },
  );
});

describe("enterprise booking and receipt access", () => {
  it.each([
    [
      "app/bookings/[bookingId]/page.tsx",
      "en",
      "Access is not available right now",
    ],
    ["app/bookings/page.tsx", "zh", "目前沒有使用權限"],
    [
      "app/bookings/submitted/page.tsx",
      "en",
      "Access is not available right now",
    ],
    ["app/receipts/[bookingId]/page.tsx", "zh", "目前沒有使用權限"],
  ] as const)(
    "shows the localized no-access gate on %s (%s) when the session API denies access",
    async (path, locale, title) => {
      vi.stubEnv("DRTS_API_URL", "https://enterprise.invalid");
      vi.stubEnv("DRTS_API_AUTH_AUDIENCE", "");
      const fetchSession = vi.fn(async () => apiResponse(null, 403));
      vi.stubGlobal("fetch", fetchSession);
      const loadUi = loadBookingPage(locale);
      const { EnterpriseGatePage } = loadUi<
        typeof import("@/components/enterprise-state-page")
      >(resolve(appRoot, "components/enterprise-state-page.tsx"));
      const { default: Page } = loadUi<{
        default: (props: {
          params: Promise<{ bookingId: string }>;
          searchParams: Promise<{ bookingId: string }>;
        }) => Promise<React.JSX.Element>;
      }>(resolve(appRoot, path));
      const page = await Page({
        params: Promise.resolve({ bookingId }),
        searchParams: Promise.resolve({ bookingId }),
      });
      const html = renderToStaticMarkup(
        page.type === EnterpriseGatePage
          ? await EnterpriseGatePage(page.props)
          : page,
      );

      expect(html).toContain(title);
      expect(fetchSession).toHaveBeenCalledExactlyOnceWith(
        new URL("https://enterprise.invalid/api/auth/session"),
        expect.objectContaining({ cache: "no-store" }),
      );
    },
  );
});

describe("enterprise booking review and history", () => {
  it.each(["sedan", "van"] as const)(
    "does not promise an approval outcome or quota impact when a %s has no authoritative quote",
    async (vehicle) => {
      mockEnterpriseApi();
      const html = await renderReview(
        costCenterCode,
        true,
        "Engineering",
        vehicle,
      );

      expect(html).toContain("5,246.75");
      expect(html).toContain("Fare estimate unavailable");
      expect(html).toContain("Quota impact unavailable");
      expect(html).toContain("Approval preview unavailable");
      expect(html).toContain('data-testid="enterprise-booking-submit"');
      expect(html).toContain("Submit booking");
      expect(html).not.toContain("Submit for Approval");
      expect(html).not.toContain("Reserves 1 ride this trip");
      expect(html).not.toContain("NT$ 1,500");
    },
  );

  it("renders the fresh fare, scheduled quota and actual approval decision", async () => {
    const policy = { requests: [], decision: "require_approval" as const };
    const requests = mockEnterpriseApi(
      200,
      524675,
      undefined,
      undefined,
      policy,
    );
    const html = await renderReview(
      costCenterCode,
      true,
      "Engineering",
      "sedan",
    );

    expect(html).toContain("725.25");
    expect(html).toContain("317.75");
    expect(html).toContain("Approval required");
    expect(html).toContain("2099-01");
    expect(requests.map(({ path }) => path)).toContain(quotaPath);
    expect(policy.requests).toEqual([
      {
        path: "/api/tenant/bookings/fare-preview",
        body: expect.objectContaining({ vehiclePreference: "sedan" }),
      },
      {
        path: "/api/tenant/quotas/preview",
        body: {
          costCenterCode,
          estimatedAmountMinor: 72525,
          currency: "TWD",
          reservationWindowStart: "2099-01-05T02:00:00.000Z",
        },
      },
      {
        path: "/api/tenant/approval-rules/evaluate",
        body: {
          subject: {
            subjectType: "booking",
            bookingId: null,
            draftId: null,
            operation: "dry_run",
          },
          inputSnapshot: expect.objectContaining({
            passengerId: "passenger-1",
            passengerRole: "employee",
            amountMinor: 72525,
          }),
          quotaImpacts: expect.arrayContaining([
            expect.objectContaining({
              dimension: "amount_minor",
              remainingAfter: 31775,
            }),
          ]),
        },
      },
    ]);
  });

  it("previews a legacy cost center without requesting a directory-only balance", async () => {
    const legacyCode = "LEGACY-OPS";
    const policy = { requests: [], decision: "allow" as const };
    const requests = mockEnterpriseApi(
      200,
      null,
      undefined,
      undefined,
      policy,
      [],
    );
    const html = await renderReview(legacyCode);

    expect(policy.requests).toEqual([
      {
        path: "/api/tenant/bookings/fare-preview",
        body: expect.objectContaining({ costCenter: legacyCode }),
      },
      {
        path: "/api/tenant/quotas/preview",
        body: expect.objectContaining({
          costCenterCode: legacyCode,
          estimatedAmountMinor: 72525,
        }),
      },
      {
        path: "/api/tenant/approval-rules/evaluate",
        body: expect.objectContaining({
          inputSnapshot: expect.objectContaining({ costCenterCode: legacyCode }),
        }),
      },
    ]);
    expect(requests.some(({ path }) => path.endsWith("/quota"))).toBe(false);
    expect(html).toContain("725.25");
    expect(html).toContain("No approval required");
    expect(html).toContain("Manually entered");
    expect(html).not.toContain("No active cost center matches this code");
  });

  it.each(["CC-DISABLED", "CC-UNKNOWN"])(
    "does not preview %s when the directory has only disabled entries",
    async (code) => {
      const policy = { requests: [], decision: "allow" as const };
      const requests = mockEnterpriseApi(
        200,
        null,
        undefined,
        undefined,
        policy,
        [{ code: "CC-DISABLED", name: "Former team", activeFlag: false }],
      );
      const html = await renderReview(code);

      expect(policy.requests).toEqual([]);
      expect(requests.some(({ path }) => path.endsWith("/quota"))).toBe(false);
      expect(html).toContain("No active cost center matches this code");
    },
  );

  it("uses verified same-origin session context for the editable preview route", async () => {
    const policy = { requests: [], decision: "block" as const };
    const requests = mockEnterpriseApi(
      200,
      524675,
      undefined,
      undefined,
      policy,
    );
    const routePath = resolve(appRoot, "app/bookings/preview/route.ts");
    const { POST } =
      loadBookingPage("en")<typeof import("@/app/bookings/preview/route")>(
        routePath,
      );
    const request = () =>
      new Request("https://enterprise.invalid/bookings/preview", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-tenant-id": "other-tenant",
        },
        body: JSON.stringify({
          costCenterCode,
          command: { businessDispatchSubtype: "enterprise_dispatch" },
        }),
      });
    const response = await POST(request());
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    await expect(response.json()).resolves.toMatchObject({
      fare: { amountMinor: 72525 },
      decision: "block",
    });
    expect(
      requests.filter(({ path }) => path !== "/api/auth/session"),
    ).toHaveLength(4);
    expect(
      requests
        .filter(({ path }) => path !== "/api/auth/session")
        .every(
          (read) =>
            read.tenantId === "tenant-eng" &&
            read.authorization === "Bearer signed-session",
        ),
    ).toBe(true);

    requests.length = 0;
    const signedOut = loadBookingPage(
      "en",
      false,
    )<{ POST: typeof POST }>(routePath);
    expect((await signedOut.POST(request())).status).toBe(401);
    expect(requests).toEqual([]);
  });

  it("reads the selected cost center's current-period balance with the verified session", async () => {
    const requests = mockEnterpriseApi();
    const html = await renderReview();

    expect(requests).toContainEqual({
      path: quotaPath,
      authorization: "Bearer signed-session",
      tenantId: "tenant-eng",
    });
    expect(html).toContain("2026-12");
    expect(html).toContain("5,246.75");
  });

  it("shows an unavailable balance when the selected cost center's quota read fails", async () => {
    const requests = mockEnterpriseApi(503);

    expect(await renderReview()).toContain(
      "Cost center balance is unavailable",
    );
    expect(requests.map((request) => request.path)).toContain(quotaPath);
  });

  it("shows the active directory name instead of a stale label from the draft", async () => {
    mockEnterpriseApi();
    const html = await renderReview(costCenterCode, true, "Old department");

    expect(html).toContain(`${costCenterCode} · Engineering`);
    expect(html).not.toContain(">Old department<");
  });

  it("reports a stale cost center on the review and skips the quota request", async () => {
    const requests = mockEnterpriseApi();
    const staleCode = "CC-RETIRED";
    const html = await renderReview(staleCode);

    expect(html).toContain("No active cost center matches this code");
    expect(requests.map(({ path }) => path)).not.toContain(
      `/api/tenant/cost-centers/${staleCode}/quota`,
    );
  });

  it("shows the absence of a monetary limit", async () => {
    mockEnterpriseApi(200, null);

    expect(await renderReview()).toContain("No monetary limit");
  });

  it("skips the quota read without a cost center or a verified session", async () => {
    const requests = mockEnterpriseApi();

    await renderReview("");
    await renderReview(costCenterCode, false);

    expect(requests.map((request) => request.path)).toEqual([
      "/api/auth/session",
      "/api/tenant/cost-centers",
    ]);
  });

  it("renders the English sign-in prompt on booking history", async () => {
    const loadUi = loadBookingPage("en", false);
    const { default: BookingsHistoryPage } = loadUi<
      typeof import("@/app/bookings/page")
    >(resolve(appRoot, "app/bookings/page.tsx"));

    expect(renderToStaticMarkup(await BookingsHistoryPage())).toContain(
      "Sign in with an active enterprise account to view your bookings.",
    );
  });
});

describe("enterprise booking submission", () => {
  it("localizes dispatch status and shows when the backend requires no approval", async () => {
    const requests = mockEnterpriseApi(200, null, {
      status: "active",
      orderStatus: "ready_for_dispatch",
      approvalState: "not_required",
    });

    const html = await renderSubmitted("en");

    expect(html).toContain(">Ready for dispatch<");
    expect(html).toContain(">No approval required<");
    expect(html).not.toContain("Wait for manager approval");
    expect(html).not.toContain(">ready_for_dispatch<");
    expect(requests).toContainEqual({
      path: bookingPath,
      authorization: "Bearer signed-session",
      tenantId: "tenant-eng",
    });
  });

  it("shows an accepted booking with pending approval in both languages", async () => {
    mockEnterpriseApi(200, null, {
      status: "active",
      orderStatus: "created",
      approvalState: "pending",
    });

    const english = await renderSubmitted("en");
    const chinese = await renderSubmitted("zh");

    expect(english).toContain(">Accepted<");
    expect(english).toContain(">Awaiting approval<");
    expect(english).toContain(">Enterprise Dispatch<");
    expect(english).not.toContain(">enterprise_dispatch<");
    expect(chinese).toContain(">已受理<");
    expect(chinese).toContain(">待審批<");
    expect(chinese).toContain(">企業派車<");
  });

  it("localizes the generated custom placard on submitted readback and preserves customer notes", async () => {
    const { buildEnterpriseBookingCommand, parseEnterpriseBookingDraft } =
      loadBookingPage("en")<typeof import("@/lib/enterprise-booking-draft")>(
        resolve(appRoot, "lib/enterprise-booking-draft.ts"),
      );
    const notes = "Meet by the lobby. Ask for 張小姐.";
    const draft = parseEnterpriseBookingDraft(
      {
        notes,
        placard: "Welcome Guest",
        date: "2099-01-05",
        time: "10:00",
      },
      "en",
    );
    const command = buildEnterpriseBookingCommand(draft);
    const storedNotes = `${notes} · 需舉牌「Welcome Guest」`;
    expect(command.notes).toBe(storedNotes);
    mockEnterpriseApi(200, null, {
      status: "active",
      notes: command.notes ?? null,
    });

    const english = await renderSubmitted("en");
    expect(english).toContain(`${notes} · Hold a sign reading “Welcome Guest”`);
    expect(english).not.toContain("需舉牌「Welcome Guest」");
    expect(await renderSubmitted("zh")).toContain(storedNotes);
  });

  it.each([
    ["需舉牌「Guest 「A」」", "Hold a sign reading “Guest 「A」”"],
    ["Ask for 「需舉牌」 at the desk.", "Ask for 「需舉牌」 at the desk."],
  ])("renders historical notes in English (%s)", async (notes, displayed) => {
    mockEnterpriseApi(200, null, { status: "active", notes });
    expect(await renderSubmitted("en")).toContain(displayed);
  });

  it("localizes the service category when a historical booking has no subtype", async () => {
    mockEnterpriseApi(200, null, {
      status: "active",
      businessDispatchSubtype: null,
    });

    expect(await renderSubmitted("en")).toContain(">Business dispatch<");
    expect(await renderSubmitted("zh")).toContain(">商務派車<");
  });

  it("offers a refresh when the readback is unavailable without inferring approval", async () => {
    mockEnterpriseApi(200, null, { responseStatus: 503 });

    const html = await renderSubmitted("en");

    expect(html).toContain('data-submission-state="degraded"');
    expect(html).toContain("Refresh to check the latest status.");
    expect(html).not.toContain("View pending approval state");
    expect(html).not.toContain("submit again");
    expect(html).not.toContain("Backend write confirmed");
  });

  it("submits a van booking without turning the approval preview into a completion signature", async () => {
    vi.stubEnv("DRTS_API_URL", "https://enterprise.invalid");
    const fetchBooking = vi.fn<typeof fetch>(async () =>
      apiResponse({ bookingId, orderId: "order-eng", status: "created" }),
    );
    vi.stubGlobal("fetch", fetchBooking);
    const loadUi = loadBookingPage("en");
    const { submitEnterpriseBookingDraft } = loadUi<
      typeof import("@/app/bookings/review/booking-submit-button")
    >(resolve(appRoot, "app/bookings/review/booking-submit-button.tsx"));
    const { createEnterpriseBookingDraft } = loadUi<
      typeof import("@/lib/enterprise-booking-draft")
    >(resolve(appRoot, "lib/enterprise-booking-draft.ts"));
    const clickNow = new Date("2026-12-10T01:00:00.000Z");
    const router = { push: vi.fn(), refresh: vi.fn() };

    await submitEnterpriseBookingDraft({
      draft: {
        ...createEnterpriseBookingDraft("en", clickNow),
        vehicle: "van",
      },
      tenantId: "tenant-eng",
      idempotencyKey: "enterprise-van-booking",
      clickNow,
      router,
    });

    expect(fetchBooking).toHaveBeenCalledExactlyOnceWith(
      "https://enterprise.invalid/api/tenant/bookings",
      expect.objectContaining({ method: "POST", body: expect.any(String) }),
    );
    const body = JSON.parse(String(fetchBooking.mock.calls[0]?.[1]?.body));
    expect(body).toMatchObject({
      businessDispatchSubtype: "enterprise_dispatch",
      vehiclePreference: "van",
    });
    expect(body).not.toHaveProperty("signoffRequired");
    expect(router.push).toHaveBeenCalledWith(
      expect.stringContaining(`/bookings/submitted?bookingId=${bookingId}`),
    );
  });
});

describe("enterprise receipt outcome", () => {
  it("uses the authenticated booking read for an active trip", async () => {
    const requests = mockEnterpriseApi(200, null, { status: "active" });
    const html = renderToStaticMarkup(await loadReceipt());

    expect(requests).toContainEqual({
      path: bookingPath,
      authorization: "Bearer signed-session",
      tenantId: "tenant-eng",
    });
    expect(html).toContain("Engineering office");
    expect(html).toContain("Trip has not been completed");
    expect(html).not.toContain("Trip completed");
    expect(html).not.toContain("2,180");
  });

  it.each([
    ["en", "Cancelled trips do not have a receipt.", "Approval rejected"],
    ["zh", "已取消的行程不提供收據。", "審批遭拒"],
  ] as const)(
    "shows a cancelled receipt outcome and only the recorded reason in %s",
    async (locale, unavailable, rejected) => {
      const historicalRequests = mockEnterpriseApi(200, null, {
        status: "cancelled",
      });
      const historical = renderToStaticMarkup(await loadReceipt(true, locale));
      expect(historical).toContain(unavailable);
      expect(historical).not.toContain(rejected);
      expect(historical).not.toContain("/download");
      expect(historicalRequests.map(({ path }) => path)).not.toContain(
        `${bookingPath}/receipt`,
      );

      const rejectedRequests = mockEnterpriseApi(200, null, {
        status: "cancelled",
        orderStatus: "cancelled",
        approvalState: "rejected",
      });
      const outcome = renderToStaticMarkup(await loadReceipt(true, locale));
      expect(outcome).toContain(unavailable);
      expect(outcome).toContain(rejected);
      expect(outcome).not.toContain("/download");
      expect(rejectedRequests.map(({ path }) => path)).toEqual([
        "/api/auth/session",
        bookingPath,
      ]);
    },
  );

  it.each([
    [
      "en",
      "no_supply_cancelled",
      "No available vehicles. Cancelled trips do not have a receipt.",
    ],
    ["zh", "no_supply_cancelled", "無可用車輛。已取消的行程不提供收據。"],
    [
      "en",
      "booking_approval_rejected",
      "Approval rejected. Cancelled trips do not have a receipt.",
    ],
  ] as const)(
    "shows a recorded cancellation reason in %s for %s",
    async (locale, cancelReason, explanation) => {
      const requests = mockEnterpriseApi(200, null, {
        status: "cancelled",
        orderStatus: "cancelled",
        ...(cancelReason === "no_supply_cancelled"
          ? { approvalState: "not_required" as const }
          : {}),
        cancelledOrder: { cancelReason },
      });

      const html = renderToStaticMarkup(await loadReceipt(true, locale));

      expect(html).toContain(explanation);
      expect(html).not.toContain("/download");
      expect(requests).toContainEqual({
        path: orderPath,
        authorization: "Bearer signed-session",
        tenantId: "tenant-eng",
      });
      expect(requests.map(({ path }) => path)).toEqual([
        "/api/auth/session",
        bookingPath,
        orderPath,
      ]);
    },
  );

  it.each([
    { tenantId: "wrong-tenant" },
    { bookingId: "wrong-booking" },
    { orderId: "wrong-order" },
    { status: "completed" as const },
    { cancelReason: "Internal operator note" },
    { cancelReason: null },
  ])(
    "keeps the generic receipt outcome for an unusable cancellation reason (%j)",
    async (cancelledOrder) => {
      const requests = mockEnterpriseApi(200, null, {
        status: "cancelled",
        orderStatus: "cancelled",
        approvalState: "not_required",
        cancelledOrder,
      });

      const html = renderToStaticMarkup(await loadReceipt());

      expect(requests.map(({ path }) => path)).toContain(orderPath);
      expect(html).toContain("Cancelled trips do not have a receipt.");
      expect(html).not.toMatch(
        /No available vehicles|Internal operator note|\/download/,
      );
    },
  );

  it.each([
    ["en", "no_supply", "No available vehicle"],
    ["zh", "dispatch_timeout", "派車逾時"],
  ] as const)(
    "shows the actual dispatch outcome in %s when the order is %s",
    async (locale, orderStatus, heading) => {
      mockEnterpriseApi(200, null, { status: "active", orderStatus });

      const html = renderToStaticMarkup(await loadReceipt(true, locale));

      expect(html).toContain(`>${heading}</h2>`);
      expect(html).not.toContain("2,180");
    },
  );

  it.each([
    [
      "en",
      "Awaiting trip proof",
      "A receipt is unavailable until the required trip proof is recorded.",
    ],
    ["zh", "等待行程憑證", "須補齊所需的行程憑證，才能開立收據。"],
  ] as const)(
    "explains the proof pending state in %s",
    async (locale, heading, explanation) => {
      mockEnterpriseApi(200, null, {
        status: "active",
        orderStatus: "proof_pending",
      });

      const html = renderToStaticMarkup(await loadReceipt(true, locale));

      expect(html).toContain(heading);
      expect(html).toContain(explanation);
      expect(html).not.toContain("2,180");
    },
  );

  it("shows the authorized receipt amount and links to the download", async () => {
    const requests = mockEnterpriseApi(200, null, { status: "completed" }, {});
    const html = renderToStaticMarkup(await loadReceipt());
    expect(requests).toContainEqual({
      path: `${bookingPath}/receipt`,
      tenantId: "tenant-eng",
      authorization: "Bearer signed-session",
    });
    expect(html).toContain("725.25");
    expect(html).toContain("12/15 11:00");
    expect(html).toContain(`/receipts/${bookingId}/download`);
    expect(html).not.toContain("2,180");
  });

  it("downloads a PDF with the verified session and denies signed-out access", async () => {
    const requests = mockEnterpriseApi(
      200,
      null,
      { status: "completed" },
      { pdf: true },
    );
    const path = `/receipts/${bookingId}/download`;
    const routePath = resolve(
      appRoot,
      "app/receipts/[bookingId]/download/route.ts",
    );
    const { GET } =
      loadBookingPage("en")<
        typeof import("@/app/receipts/[bookingId]/download/route")
      >(routePath);
    const request = new Request(`https://enterprise.invalid${path}`);
    const context = { params: Promise.resolve({ bookingId }) };
    const response = await GET(request, context);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(await response.text()).toBe("%PDF-1.4 sample");
    expect(requests).toContainEqual({
      path: `${bookingPath}/receipt/pdf`,
      tenantId: "tenant-eng",
      authorization: "Bearer signed-session",
    });

    requests.length = 0;
    const signedOut = loadBookingPage(
      "en",
      false,
    )<{ GET: typeof GET }>(routePath);
    expect((await signedOut.GET(request, context)).status).toBe(401);
    expect(requests).toEqual([]);
  });

  it.each([
    [{}, 204],
    [{ tenantId: "another-tenant" }, 404],
    [undefined, 409],
  ] as const)(
    "authorizes the detail receipt availability check against the verified tenant",
    async (receipt, status) => {
      const requests = mockEnterpriseApi(
        200,
        null,
        { status: "completed" },
        receipt,
      );
      const { HEAD } = loadBookingPage("en")<
        typeof import("@/app/receipts/[bookingId]/download/route")
      >(resolve(appRoot, "app/receipts/[bookingId]/download/route.ts"));
      const response = await HEAD(
        new Request(
          `https://enterprise.invalid/receipts/${bookingId}/download`,
          {
            method: "HEAD",
          },
        ),
        { params: Promise.resolve({ bookingId }) },
      );
      expect(response.status).toBe(status);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.text()).toBe("");
      expect(requests).toContainEqual({
        path: `${bookingPath}/receipt`,
        tenantId: "tenant-eng",
        authorization: "Bearer signed-session",
      });
    },
  );

  it("hides a mismatched receipt response", async () => {
    mockEnterpriseApi(
      200,
      null,
      { status: "completed" },
      { tenantId: "another-tenant" },
    );
    const html = renderToStaticMarkup(await loadReceipt());
    expect(html).not.toContain("725.25");
    expect(html).not.toContain("Download receipt PDF");
  });

  it("does not turn a completed booking quote into a receipt", async () => {
    mockEnterpriseApi(200, null, { status: "completed" });

    const html = renderToStaticMarkup(await loadReceipt());

    expect(html).toContain("Trip completed");
    expect(html).toContain("does not have a downloadable receipt yet");
    expect(html).not.toContain("2,180");
    expect(html).not.toContain("Download receipt PDF");
  });

  it("rejects missing and mismatched tenant bookings", async () => {
    mockEnterpriseApi();
    await expect(loadReceipt()).rejects.toThrow("Not found");

    mockEnterpriseApi(200, null, {
      status: "completed",
      tenantId: "another-tenant",
    });
    await expect(loadReceipt()).rejects.toThrow("Not found");
  });

  it("requires a session before reading any booking data", async () => {
    const requests = mockEnterpriseApi();
    const page = await loadReceipt(false);

    expect(page.props.kind).toBe("auth-required");
    expect(requests).toEqual([]);
  });
});
