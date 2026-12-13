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
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as api from "@drts/api-client";
import * as contracts from "@drts/contracts";
import type { EnterpriseAppHandoff } from "@/app/embed/handoff.server";
import { createUiModuleLoader } from "../../../../tests/unit/system-remediation/sr-wire-001/ui-module-loader";
import { enterpriseDispatchBookingRecord as booking } from "../fixtures/dispatch-booking-fixture";

const root = resolve(__dirname, "../..");
const push = vi.fn();
const replace = vi.fn();
let cookie: string | undefined;
const identity = {
  authMode: "jwt_bearer",
  realm: "tenant",
  tenantId: booking.tenantId,
  subject: "employee-sub",
  sessionId: "session-01",
  actorId: "employee-01",
  displayName: "Avery",
  scopes: ["tenant:read", "tenant:write"],
  expiresAt: "2099-03-01T00:00:00Z",
};
const grant: EnterpriseAppHandoff = {
  host: "employee-app",
  tenantId: identity.tenantId,
  subject: identity.subject,
  sessionId: identity.sessionId,
  expiresAt: identity.expiresAt,
  consent: "granted",
};
let handoff: EnterpriseAppHandoff | null;
function routes(simulateAuthority = false) {
  const load = createUiModuleLoader(root, {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/api-client": api,
    "@drts/contracts": contracts,
    "next/headers": {
      cookies: async () => ({
        get: (name: string) =>
          name === "drts_tenant_session" && cookie
            ? { value: cookie }
            : undefined,
      }),
    },
    "next/navigation": {
      useRouter: () => ({ push, replace, refresh: vi.fn() }),
    },
    "next/link": { __esModule: true, default: "a" },
    // Simulate ONLY the missing external App attestation. The default path
    // below uses the real, closed adapter. Session, binding, expiry, consent,
    // components, Server Actions, draft conversion and API client are real.
    ...(simulateAuthority
      ? {
          "./handoff.server": { readEnterpriseAppHandoff: async () => handoff },
        }
      : {}),
  });
  return {
    load,
    page: async (path: string, bookingId = "unknown", orderId?: string) => {
      const route = load<{
        default: (props: unknown) => Promise<React.ReactElement>;
      }>(resolve(root, "app/embed", path, "page.tsx"));
      return route.default({
        searchParams: Promise.resolve({
          bookingId,
          orderId,
          status: "completed",
          handoff: "ok",
          consent: "granted",
        }),
        params: Promise.resolve({ bookingId }),
      });
    },
  };
}
const real = routes();
const app = routes(true);
const respond = (data: unknown) => Response.json({ data });
const fetchBoundary = vi.fn(async (_url: URL | string, _init?: RequestInit) =>
  respond({ active: true, identity }),
);
beforeEach(() => {
  cookie = "tenant-session";
  handoff = { ...grant };
  vi.stubGlobal("fetch", fetchBoundary);
  vi.stubEnv("DRTS_API_URL", "https://enterprise.invalid");
  vi.stubEnv("NEXT_PUBLIC_API_URL", "https://enterprise.invalid");
  vi.stubEnv("DRTS_API_AUTH_AUDIENCE", "");
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each([
  "",
  "home",
  "new",
  "review",
  "submitted",
  "booking/[bookingId]",
  "trip",
])(
  "keeps /embed/%s closed with no handoff, including a valid S1 login",
  async (path) => {
    for (cookie of [undefined, "tenant-session"]) {
      const view = render(await real.page(path));
      expect(view.getByRole("heading").textContent).toContain(
        "未取得企業 App 身分交接",
      );
      expect(view.getByRole("link").getAttribute("href")).toBe("/");
      expect(view.container.querySelector("button, input, select")).toBeNull();
      expect(view.container.textContent).not.toMatch(
        /已受理|EB-7K2E1D|已透過企業 App 登入|tenant-session/,
      );
      view.unmount();
    }
    expect(fetchBoundary.mock.calls.map(([url]) => String(url))).toEqual([
      "https://enterprise.invalid/api/auth/session",
    ]);
  },
);

it.each([
  ["reauth-required", "登入狀態已逾時"],
  ["unsupported-host", "無法在此環境開啟"],
  ["consent-required", "授權使用企業派車"],
  ["fallback-to-web", "未取得企業 App 身分交接"],
])("provides only a safe web exit on %s", async (path, title) => {
  render(await real.page(path));
  expect(screen.getByRole("heading").textContent).toBe(title);
  expect(screen.getByRole("link").getAttribute("href")).toBe("/");
  expect(fetchBoundary).not.toHaveBeenCalled();
});

it.each([
  { override: { tenantId: "another" }, state: "unsupported-host" },
  { override: { sessionId: "previous" }, state: "unsupported-host" },
  { override: { subject: "other" }, state: "unsupported-host" },
  { override: { host: "" }, state: "unsupported-host" },
  { override: { expiresAt: "invalid" }, state: "reauth-required" },
  { override: { expiresAt: "2001-01-01T00:00:00Z" }, state: "reauth-required" },
  { override: { consent: "required" as const }, state: "consent-required" },
])(
  "rejects a mismatched or incomplete handoff $override",
  async ({ override, state }) => {
    handoff = { ...grant, ...override };
    const view = render(await app.page("review"));
    expect(
      view.container
        .querySelector("[data-embed-state]")
        ?.getAttribute("data-embed-state"),
    ).toBe(state);
    expect(fetchBoundary).toHaveBeenCalledTimes(1);
  },
);
it.each([401, 403, 503])(
  "routes session failure %i to a safe state",
  async (status) => {
    fetchBoundary.mockResolvedValueOnce(new Response(null, { status }));
    const view = render(await app.page(""));
    expect(
      view.container
        .querySelector("[data-embed-state]")
        ?.getAttribute("data-embed-state"),
    ).toBe(
      status === 401
        ? "reauth-required"
        : status === 403
          ? "unsupported-host"
          : "degraded",
    );
  },
);
it("enters the compact flow only with matching server evidence", async () => {
  const view = render(await app.page(""));
  expect(view.getByRole("link").getAttribute("href")).toBe("/embed/home");
  expect(view.container.textContent).toContain("Avery");
  expect(view.container.innerHTML).not.toMatch(
    /tenant-session|session-01|employee-sub/,
  );
});

function bookingApi() {
  const state = {
    decision: "require_approval",
    quota: "none",
    active: true,
    identity: { ...identity },
    result: {
      bookingId: booking.bookingId,
      orderId: booking.orderId,
      businessDispatchSubtype: "enterprise_dispatch",
      serviceBucket: "business_dispatch",
      status: "created",
    },
    record: {
      ...booking,
      approvalState: "pending",
      orderStatus: "created",
    } as contracts.BookingRecord,
    status: 200,
    posts: [] as RequestInit[],
  };
  fetchBoundary.mockImplementation(async (input, init) => {
    const path = new URL(input).pathname;
    switch (path) {
      case "/api/auth/session":
        return respond({ active: true, identity: state.identity });
      case "/api/tenant/cost-centers":
        return respond({
          items: [
            {
              code: "OPS",
              name: "Operations",
              tenantId: booking.tenantId,
              activeFlag: state.active,
            },
            {
              code: "OTHER",
              name: "Foreign center",
              tenantId: "foreign",
              activeFlag: true,
            },
          ],
        });
      case "/api/tenant/passengers":
        return respond([
          { activeFlag: true, tenantId: booking.tenantId, fullName: "Jordan" },
        ]);
      case "/api/tenant/addresses":
        return respond([
          {
            activeFlag: true,
            tenantId: booking.tenantId,
            addressText: "West gate",
          },
        ]);
      case "/api/tenant/cost-centers/OPS/quota":
        return respond({
          periodKey: "2099-02",
          limit: { currency: "TWD" },
          usage: { amountMinorRemaining: 500000 },
        });
      case "/api/tenant/bookings/fare-preview":
        return respond({
          quotedFare: { currency: "TWD", amountMinor: 122500 },
          inputSnapshot: {
            costCenterCode: "OPS",
            reservationWindowStart: "2099-02-01T02:00:00.000Z",
          },
        });
      case "/api/tenant/quotas/preview":
        return respond({
          periodKey: "2099-02",
          impacts: [],
          combinedTriggered: state.quota,
        });
      case "/api/tenant/approval-rules/evaluate":
        return respond({ outcome: { decision: state.decision } });
      case "/api/tenant/bookings":
        state.posts.push(init!);
        return respond(state.result);
      case "/api/tenant/dashboard":
        return respond({
          tenantId: booking.tenantId,
          upcomingBookings: [
            {
              bookingId: booking.bookingId,
              orderId: booking.orderId,
              serviceProduct: "enterprise_dispatch",
              status: "assigned",
              pickupAddress: "Start",
              dropoffAddress: "End",
            },
          ],
        });
      case "/api/tenant/bookings/booking-001":
        return state.status === 200
          ? respond(state.record)
          : new Response(null, { status: state.status });
      default:
        return new Response(null, { status: 404 });
    }
  });
  return state;
}

const { default: Layout } = app.load<typeof import("@/app/embed/layout")>(
  resolve(root, "app/embed/layout.tsx"),
);
const wrapped = (children: React.ReactElement) =>
  React.createElement(Layout, { children });
async function toReview() {
  const view = render(wrapped(await app.page("new")));
  const change = (name: string, value: string) =>
    fireEvent.change(view.container.querySelector(`[name="${name}"]`)!, {
      target: { value },
    });
  expect(view.container.innerHTML).not.toMatch(
    /Foreign center|tenant-session|session-01|EB-7K2E1D/,
  );
  change("passengerMode", "other");
  change("passenger", "Jordan");
  change("pickup", "West gate");
  change("dropoff", "East gate");
  change("onsiteContactPhone", "0900000000");
  change("reservationDate", "2099-02-01");
  change("reservationTime", "10:00");
  change("vehicle", "van");
  change("notes", "Meet outside");
  fireEvent.click(screen.getByRole("button", { name: "前往確認頁" }));
  await waitFor(() => expect(push).toHaveBeenCalledWith("/embed/review"));
  view.rerender(wrapped(await app.page("review")));
  return view;
}
const submit = () =>
  fireEvent.click(screen.getByRole("button", { name: "送出預約" }));

it("reviews real inputs, retries with the same key and navigates using only issued IDs", async () => {
  const state = bookingApi();
  const view = await toReview();
  expect(view.container.textContent).toMatch(
    /OPS · Operations.*1,225.*需要審批.*Jordan.*Avery.*West gate.*East gate/,
  );
  state.result.orderId = "";
  submit();
  await screen.findByRole("alert");
  expect(replace).not.toHaveBeenCalled();
  state.result.orderId = booking.orderId;
  submit();
  await waitFor(() =>
    expect(replace).toHaveBeenCalledWith(
      "/embed/submitted?bookingId=booking-001&orderId=order-001",
    ),
  );
  expect(state.posts).toHaveLength(2);
  const [first, retry] = state.posts;
  const headers = new Headers(first?.headers);
  expect(headers.get("authorization")).toBe("Bearer tenant-session");
  expect(headers.get("x-tenant-id")).toBe(booking.tenantId);
  expect(headers.get("idempotency-key")).toBeTruthy();
  expect(new Headers(retry?.headers).get("idempotency-key")).toBe(
    headers.get("idempotency-key"),
  );
  expect(first?.method).toBe("POST");
  expect(JSON.parse(String(first?.body))).toMatchObject({
    businessDispatchSubtype: "enterprise_dispatch",
    pickup: { address: "West gate" },
    dropoff: { address: "East gate" },
    reservationWindowStart: "2099-02-01T02:00:00.000Z",
    reservationWindowEnd: "2099-02-01T02:30:00.000Z",
    passenger: { name: "Jordan" },
    bookedBy: { name: "Avery" },
    onsiteContact: { phone: "0900000000" },
    costCenter: "OPS",
    vehiclePreference: "van",
    notes: "Meet outside",
  });
});
it.each(["quota", "decision"] as const)(
  "rechecks %s before POST",
  async (key) => {
    const state = bookingApi();
    await toReview();
    state[key] = "block";
    submit();
    await screen.findByRole("alert");
    expect((screen.getByRole("button") as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(state.posts).toHaveLength(0);
  },
);
it.each([
  "logout",
  "switch",
  "consent",
  "expired",
  "scope",
  "lost-handoff",
] as const)("rejects %s after review", async (change) => {
  const state = bookingApi();
  await toReview();
  if (change === "logout") cookie = undefined;
  if (change === "switch") {
    state.identity.subject = "another-employee";
    handoff = { ...grant, subject: state.identity.subject };
  }
  if (change === "consent") handoff = { ...grant, consent: "required" };
  if (change === "expired")
    handoff = { ...grant, expiresAt: "2000-01-01T00:00:00Z" };
  if (change === "scope") state.identity.scopes = ["tenant:read"];
  if (change === "lost-handoff") handoff = null;
  submit();
  await waitFor(() =>
    expect(replace).toHaveBeenCalledWith(
      expect.stringMatching(
        /^\/embed\/(reauth-required|unsupported-host|consent-required|fallback-to-web)$/,
      ),
    ),
  );
  expect(state.posts).toHaveLength(0);
});
it("does not reconstruct a review from URL parameters", async () => {
  bookingApi();
  render(wrapped(await app.page("review")));
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.getByRole("link").getAttribute("href")).toBe("/embed/new");
});
