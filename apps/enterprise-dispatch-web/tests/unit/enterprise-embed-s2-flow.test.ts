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
let locale: "zh" | "en";
const identity = {
  authMode: "jwt_bearer",
  realm: "tenant",
  tenantId: booking.tenantId,
  subject: "employee-01",
  sessionId: "session-01",
  actorId: "employee-01",
  displayName: "Avery",
  scopes: ["tenant:read", "tenant:write"],
  expiresAt: "2099-03-01T00:00:00Z",
};
const grant: EnterpriseAppHandoff = {
  hostVerified: true,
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
        get: (name: string) => {
          if (name === "drts-locale-v2") return { value: locale };
          return name === "drts_tenant_session" && cookie
            ? { value: cookie }
            : undefined;
        },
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
    page: async (path: string, bookingId?: string, orderId?: string) => {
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
const fetchBoundary = vi.fn<
  (url: URL | string, init?: RequestInit) => Promise<Response>
>(async () => respond({ active: true, identity }));
beforeEach(() => {
  locale = "zh";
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
  {
    override: { hostVerified: false, host: "other-app" },
    state: "unsupported-host",
  },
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

function summary(
  record: contracts.BookingRecord,
): contracts.TenantBookingSummary {
  return {
    bookingId: record.bookingId,
    orderId: record.orderId,
    serviceProduct: record.businessDispatchSubtype,
    status: record.orderStatus,
    pickupAddress: record.pickup.address,
    dropoffAddress: record.dropoff.address,
    reservationWindowStart: record.reservationWindowStart,
    reservationWindowEnd: record.reservationWindowEnd,
    passengerName: record.passenger.name,
    costCenterCode: record.costCenter,
    tenantServiceProgramId: record.partnerProgramId ?? "company-program",
  };
}

function bookingApi() {
  const record: contracts.BookingRecord = {
    ...booking,
    reservationWindowStart: "2099-02-01T02:00:00.000Z",
    reservationWindowEnd: "2099-02-01T02:30:00.000Z",
    cancelableUntil: "2099-02-01T01:15:00.000Z",
    approvalState: "pending",
    orderStatus: "created",
  };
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
    record,
    status: 200,
    posts: [] as RequestInit[],
    previews: [] as contracts.CreateTenantBookingCommand[],
    failures: new Map<string, number>(),
    passengers: [
      {
        passengerId: "p1",
        fullName: "Jordan",
        employeeNo: "A01",
        activeFlag: true,
        tenantId: booking.tenantId,
      },
      {
        passengerId: "p2",
        fullName: "Jordan",
        employeeNo: "B02",
        activeFlag: true,
        tenantId: booking.tenantId,
      },
    ],
    addresses: [
      {
        addressId: "a1",
        addressName: "HQ",
        addressText: "West gate",
        activeFlag: true,
        tenantId: booking.tenantId,
      },
      {
        addressId: "a2",
        addressName: "Hotel",
        addressText: "East gate",
        activeFlag: true,
        tenantId: booking.tenantId,
      },
    ],
    bookings: [] as contracts.BookingRecord[][],
    upcoming: [summary(record)],
    details: new Map([[record.bookingId, record]]),
    loseResponse: false,
    processing: false,
  };
  fetchBoundary.mockImplementation(async (input, init) => {
    const path = new URL(input).pathname;
    const status = state.failures.get(path);
    if (status) return new Response(null, { status });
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
        return respond(state.passengers);
      case "/api/tenant/addresses":
        return respond(state.addresses);
      case "/api/tenant/cost-centers/OPS/quota":
        return respond({
          periodKey: "2099-02",
          limit: { currency: "TWD" },
          usage: { amountMinorRemaining: 500000 },
        });
      case "/api/tenant/bookings/fare-preview":
        state.previews.push(JSON.parse(String(init?.body)));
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
        if (init?.method === "GET") {
          const page = Number(new URL(input).searchParams.get("page") ?? 1);
          return respond({
            items: state.bookings[page - 1] ?? [],
            pagination: { page, totalPages: state.bookings.length },
          });
        }
        state.posts.push(init!);
        if (state.processing)
          return Response.json(
            {
              error: {
                code: "IDEMPOTENCY_IN_PROGRESS",
                message: "processing",
                retryable: true,
                trace_id: "trace1",
              },
            },
            { status: 409 },
          );
        if (state.loseResponse) {
          state.loseResponse = false;
          state.quota = "block";
          throw new TypeError("Lost booking response");
        }
        return respond(state.result);
      case "/api/tenant/dashboard":
        return respond({
          tenantId: booking.tenantId,
          upcomingBookings: state.upcoming,
        });
      default: {
        const detail = state.details.get(
          path.replace("/api/tenant/bookings/", ""),
        );
        if (!detail) return new Response(null, { status: 404 });
        return state.status === 200
          ? respond(detail)
          : new Response(null, { status: state.status });
      }
    }
  });
  return state;
}

const { default: Layout } = app.load<typeof import("@/app/embed/layout")>(
  resolve(root, "app/embed/layout.tsx"),
);
const wrapped = (children: React.ReactElement) =>
  React.createElement(Layout, { children });
async function toReview(fromDirectory = false) {
  const view = render(wrapped(await app.page("new")));
  const change = (name: string, value: string) =>
    fireEvent.change(view.container.querySelector(`[name="${name}"]`)!, {
      target: { value },
    });
  expect(view.container.innerHTML).not.toMatch(
    /Foreign center|tenant-session|session-01|EB-7K2E1D/,
  );
  change("passengerMode", "other");
  if (fromDirectory) {
    const options = view.container.querySelectorAll(
      'select[name="passengerId"] option',
    );
    expect([...options].map((row) => row.textContent)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/Jordan.*A01/),
        expect.stringMatching(/Jordan.*B02/),
      ]),
    );
    change("passengerId", "p1");
    change("pickupAddressId", "a1");
    change("dropoffAddressId", "a2");
  } else {
    change("passenger", "Jordan");
    change("pickup", "West gate");
    change("dropoff", "East gate");
  }
  change("onsiteContactPhone", "0900000000");
  change("reservationDate", "2099-02-01");
  change("reservationTime", "10:00");
  change("vehicle", "van");
  change("notes", "Meet outside");
  fireEvent.click(
    screen.getByRole("button", { name: /前往確認頁|Go to review/ }),
  );
  await waitFor(() => expect(push).toHaveBeenCalledWith("/embed/review"));
  view.rerender(wrapped(await app.page("review")));
  return view;
}
const clickRetry = () =>
  fireEvent.click(screen.getByRole("button", { name: "重試原預約" }));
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
  clickRetry();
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
    state.identity.actorId = state.identity.subject;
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

it("reads pending submission and then refreshes the actual booking and active trip", async () => {
  const state = bookingApi();
  const view = await toReview();
  submit();
  await waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
  const url = new URL(replace.mock.calls[0]![0], "https://dispatch.invalid");
  const id = url.searchParams.get("bookingId")!;
  view.rerender(
    wrapped(await app.page("submitted", id, url.searchParams.get("orderId")!)),
  );
  expect(view.container.textContent).toMatch(
    /已受理.*已建立.*booking-001.*order-001.*待審批/,
  );
  expect(view.container.textContent).not.toContain("已完成");
  expect(
    view.container.querySelector('a[href="/embed/booking/booking-001"]'),
  ).not.toBeNull();
  const lookup = fetchBoundary.mock.calls.find(([url]) =>
    String(url).endsWith("/bookings/booking-001"),
  );
  expect(lookup?.[1]?.method).toBe("GET");
  expect(new Headers(lookup?.[1]?.headers).get("x-tenant-id")).toBe(
    booking.tenantId,
  );
  state.record.orderStatus = "assigned";
  state.record.approvalState = "approved";
  view.rerender(wrapped(await app.page("booking/[bookingId]", id)));
  expect(view.container.textContent).toMatch(/已派車.*已核准/);
  expect(
    view.container.querySelector('a[href="/embed/trip?bookingId=booking-001"]'),
  ).not.toBeNull();
  view.rerender(wrapped(await app.page("trip", id)));
  expect(view.container.textContent).toContain(state.record.passenger.name);
  view.rerender(wrapped(await app.page("home")));
  expect(view.container.textContent).toContain(
    "1 Dispatch Plaza → 99 Fleet Avenue",
  );
  expect(state.posts).toHaveLength(1);
});
it.each([
  "tenant",
  "id",
  "order",
  "type",
  "missing",
  "not-found",
  "outage",
  "logout",
] as const)(
  "does not show false proof or fall back to sample data for %s",
  async (reason) => {
    const state = bookingApi();
    if (reason === "tenant") state.record.tenantId = "other";
    if (reason === "id") state.record.bookingId = "different";
    if (reason === "order") state.record.orderId = "different";
    if (reason === "type")
      state.record.businessDispatchSubtype = "credit_card_airport_transfer";
    if (reason === "not-found") state.status = 404;
    if (reason === "outage") state.status = 503;
    if (reason === "logout") state.status = 401;
    const view = render(
      await app.page(
        "submitted",
        reason === "missing" ? "" : booking.bookingId,
        booking.orderId,
      ),
    );
    expect(view.container.textContent).not.toMatch(
      /已受理|Taylor Dispatch|EB-7K2E1D/,
    );
    expect(
      view.container.querySelector("a[href^='/embed/booking/']"),
    ).toBeNull();
    expect(view.container.textContent).toContain(
      reason === "logout" ? "登入狀態已逾時" : "預約尚未確認",
    );
    if (reason === "missing") expect(fetchBoundary).toHaveBeenCalledTimes(1);
  },
);
it("keeps the actual adapter closed even for direct Server Actions", async () => {
  const state = bookingApi();
  const actions = real.load<typeof import("@/app/embed/actions")>(
    resolve(root, "app/embed/actions.ts"),
  );
  const draft = new FormData();
  draft.set("tenantId", identity.tenantId);
  draft.set("consent", "granted");
  expect(await actions.reviewEmbedBooking("ignored", draft)).toEqual({
    kind: "denied",
    reason: "fallback-to-web",
  });
  expect(
    await actions.submitEmbedBooking(
      "ignored",
      draft,
      "ignored",
      "enterprise-embed-attempt123",
    ),
  ).toEqual({ kind: "denied", reason: "fallback-to-web" });
  expect(state.posts).toHaveLength(0);
  expect(
    fetchBoundary.mock.calls.every(([url]) =>
      String(url).endsWith("/api/auth/session"),
    ),
  ).toBe(true);
});

it.each(["rejected", "blocked", "cancelled_by_re_evaluation"] as const)(
  "reports %s without a success heading",
  async (approvalState) => {
    const state = bookingApi();
    state.record.approvalState = approvalState;
    const view = render(
      await app.page("submitted", booking.bookingId, booking.orderId),
    );
    expect(view.container.textContent).toContain(booking.bookingId);
    expect(screen.getByRole("heading").textContent).toBe("預約狀態");
  },
);
it("does not disclose a partner booking under the same tenant", async () => {
  const state = bookingApi();
  state.record.partnerId = "other-program";
  const view = render(await app.page("booking/[bookingId]", booking.bookingId));
  expect(view.container.textContent).toContain("找不到這筆預約");
  expect(view.container.textContent).not.toContain(booking.passenger.name);
});
it("preserves the review on edit and requires a fresh decision for a changed policy", async () => {
  const state = bookingApi();
  const view = await toReview();
  expect(screen.getByRole("link").getAttribute("href")).toBe("/embed/new");
  view.rerender(wrapped(await app.page("new")));
  expect(screen.getByDisplayValue("Jordan")).toBeTruthy();
  expect(screen.getByDisplayValue("West gate")).toBeTruthy();
  view.rerender(wrapped(await app.page("review")));
  state.decision = "allow";
  submit();
  expect((await screen.findByRole("alert")).textContent).toContain("重新確認");
  expect(state.posts).toHaveLength(0);
  submit();
  await waitFor(() => expect(state.posts).toHaveLength(1));
});
it("rejects incomplete, expired and stale directory data on the server", async () => {
  const state = bookingApi();
  const { getEmbedAccess } = app.load<
    typeof import("@/app/embed/access.server")
  >(resolve(root, "app/embed/access.server.ts"));
  const { reviewEmbedBooking } = app.load<typeof import("@/app/embed/actions")>(
    resolve(root, "app/embed/actions.ts"),
  );
  const access = await getEmbedAccess();
  if (access.kind !== "handoff-ok") throw Error("Expected a verified handoff");
  const form = new FormData();
  const review = () => reviewEmbedBooking(access.binding, form);
  expect((await review()).kind).toBe("invalid");
  Object.entries({
    pickup: "A",
    dropoff: "B",
    passengerMode: "self",
    bookedBy: "untrusted",
    reservationDate: "2020-01-01",
    reservationTime: "10:00",
    vehicle: "sedan",
    onsiteContactPhone: "0900000000",
    costCenterCode: "OPS",
  }).forEach(([key, value]) => form.set(key, value));
  expect((await review()).kind).toBe("invalid");
  form.set("reservationDate", "2099-02-01");
  expect(await review()).toMatchObject({
    kind: "review",
    draft: { passenger: "Avery", bookedBy: "Avery" },
  });
  state.active = false;
  expect((await review()).kind).toBe("invalid");
  expect(state.posts).toHaveLength(0);
});
it.each([
  "other realm",
  "unverified identity",
  "expired session",
  "no consent proof",
] as const)("closes the entry for %s", async (why) => {
  const state = bookingApi();
  if (why === "other realm") state.identity.realm = "partner";
  if (why === "unverified identity")
    state.identity.authMode = "tenant_bootstrap_fixture";
  if (why === "expired session")
    state.identity.expiresAt = "2000-01-01T00:00:00Z";
  if (why === "no consent proof")
    handoff = {
      ...grant,
      consent: undefined,
    } as unknown as EnterpriseAppHandoff;
  const view = render(await app.page("new"));
  expect(screen.getByRole("link").getAttribute("href")).toBe("/");
  expect(view.container.querySelector("form")).toBeNull();
  expect(fetchBoundary).toHaveBeenCalledTimes(1);
});

async function actionDraft() {
  const { getEmbedAccess } = app.load<
    typeof import("@/app/embed/access.server")
  >(resolve(root, "app/embed/access.server.ts"));
  const actions = app.load<typeof import("@/app/embed/actions")>(
    resolve(root, "app/embed/actions.ts"),
  );
  const access = await getEmbedAccess();
  if (access.kind !== "handoff-ok") throw Error("Expected App access");
  const fields = new FormData();
  Object.entries({
    pickup: "West gate",
    dropoff: "East gate",
    passenger: "Jordan",
    passengerMode: "other",
    reservationDate: "2099-02-01",
    reservationTime: "10:00",
    vehicle: "van",
    onsiteContactPhone: "0900000000",
    costCenterCode: "OPS",
    passengerId: "p1",
    pickupAddressId: "a1",
    dropoffAddressId: "a2",
  }).forEach(([name, value]) => fields.set(name, value));
  return {
    fields,
    review: () => actions.reviewEmbedBooking(access.binding, fields),
    confirm: (review: import("@/app/embed/actions").EmbedReviewData) =>
      actions.submitEmbedBooking(
        access.binding,
        fields,
        review.version,
        review.idempotencyKey,
      ),
  };
}

it("keeps distinct directory IDs from the actual controls through both previews and creation", async () => {
  const state = bookingApi();
  await toReview(true);
  submit();
  await waitFor(() => expect(state.posts).toHaveLength(1));
  expect(state.previews).toHaveLength(2);
  for (const command of [
    ...state.previews,
    JSON.parse(String(state.posts[0]?.body)),
  ]) {
    expect(command).toMatchObject({
      passengerId: "p1",
      pickupAddressId: "a1",
      dropoffAddressId: "a2",
      passenger: { name: "Jordan" },
      pickup: { address: "West gate" },
      dropoff: { address: "East gate" },
    });
  }
});

it("restores directory choices on edit and clears only the IDs edited manually", async () => {
  const state = bookingApi();
  const view = await toReview(true);
  view.rerender(wrapped(await app.page("new")));
  const form = view.container.querySelector("form")!;
  const data = () => Object.fromEntries(new FormData(form));
  expect(data()).toMatchObject({
    passengerId: "p1",
    pickupAddressId: "a1",
    dropoffAddressId: "a2",
  });
  fireEvent.change(form.querySelector("[name=passenger]")!, {
    target: { value: "Guest" },
  });
  fireEvent.change(form.querySelector("[name=pickup]")!, {
    target: { value: "New pickup" },
  });
  expect(data()).toMatchObject({
    passengerId: "",
    pickupAddressId: "",
    dropoffAddressId: "a2",
  });
  fireEvent.change(form.querySelector("[name=dropoff]")!, {
    target: { value: "New dropoff" },
  });
  push.mockClear();
  fireEvent.click(screen.getByRole("button", { name: "前往確認頁" }));
  await waitFor(() => expect(push).toHaveBeenCalledWith("/embed/review"));
  view.rerender(wrapped(await app.page("review")));
  submit();
  await waitFor(() => expect(state.posts).toHaveLength(1));
  const command = JSON.parse(String(state.posts[0]?.body));
  expect(command.passenger.name).toBe("Guest");
  for (const id of ["passengerId", "pickupAddressId", "dropoffAddressId"]) {
    expect(state.previews.at(-1)).not.toHaveProperty(id);
    expect(command).not.toHaveProperty(id);
  }
});

it.each([
  "disabled passenger",
  "disabled pickup",
  "foreign dropoff",
  "foreign passenger",
  "renamed",
  "self",
  "unknown",
])(
  "rejects inconsistent directory data before review and confirmation (%s)",
  async (reason) => {
    const state = bookingApi();
    const form = await actionDraft();
    const reviewed = await form.review();
    if (reviewed.kind !== "review") throw Error("Expected directory review");
    if (reason === "disabled passenger")
      state.passengers[0]!.activeFlag = false;
    if (reason === "disabled pickup") state.addresses[0]!.activeFlag = false;
    if (reason === "foreign dropoff")
      state.addresses[1]!.tenantId = "other-tenant";
    if (reason === "foreign passenger")
      state.passengers[0]!.tenantId = "other-tenant";
    if (reason === "renamed") state.addresses[0]!.addressText = "Replacement";
    if (reason === "self") form.fields.set("passengerMode", "self");
    if (reason === "unknown") form.fields.set("passengerId", "missing");
    expect(await form.confirm(reviewed)).toMatchObject({ kind: "invalid" });
    expect(await form.review()).toMatchObject({ kind: "invalid" });
    expect(state.previews).toHaveLength(1);
    expect(state.posts).toHaveLength(0);
  },
);

it("replays the original POST after losing the response to the last available ride", async () => {
  const state = bookingApi();
  await toReview();
  state.loseResponse = true;
  submit();
  expect((await screen.findByRole("alert")).textContent).toContain(
    "無法確認送單結果",
  );
  clickRetry();
  await waitFor(() => expect(state.posts).toHaveLength(2));
  expect(state.posts[1]?.body).toBe(state.posts[0]?.body);
  expect(new Headers(state.posts[1]?.headers).get("idempotency-key")).toBe(
    new Headers(state.posts[0]?.headers).get("idempotency-key"),
  );
  expect(replace).toHaveBeenCalledWith(
    "/embed/submitted?bookingId=booking-001&orderId=order-001",
  );
});

it("filters same-subtype referrals and cancelled orders before taking three upcoming bookings", async () => {
  const state = bookingApi();
  const row = (
    id: string,
    overrides: Partial<contracts.BookingRecord> = {},
  ) => ({
    ...state.record,
    bookingId: id,
    orderId: "order-" + id,
    pickup: { address: id + " pickup" },
    dropoff: { address: id + " dropoff" },
    ...overrides,
  });
  const records = [
    row("referral", {
      partnerId: "community",
      partnerProgramId: "referral-program",
      partnerEntrySlug: "referral-entry",
    }),
    row("cancelled", { status: "cancelled", orderStatus: "cancelled" }),
    state.record,
    row("second", { approvalState: "approved", orderStatus: "assigned" }),
    row("third", { approvalState: "not_required" }),
  ];
  state.upcoming = records.map(summary);
  state.details = new Map(records.map((record) => [record.bookingId, record]));
  const view = render(await app.page("home"));
  const links = () =>
    [...view.container.querySelectorAll('a[href^="/embed/booking/"]')].map(
      (link) => link.getAttribute("href"),
    );
  expect
    .soft(links())
    .toEqual([
      "/embed/booking/booking-001",
      "/embed/booking/second",
      "/embed/booking/third",
    ]);
  expect
    .soft(view.container.textContent)
    .not.toMatch(/referral (pickup|dropoff)|cancelled (pickup|dropoff)/);
  expect
    .soft(view.container.textContent)
    .toContain("third pickup → third dropoff");
  // The dashboard can lag a cancellation. A fresh detail must win.
  state.record.status = "cancelled";
  state.record.orderStatus = "cancelled";
  view.rerender(await app.page("home"));
  expect(links()).toEqual(["/embed/booking/second", "/embed/booking/third"]);
  expect(view.container.textContent).not.toContain(booking.pickup.address);
});

it.each([
  { tenantId: "foreign" },
  { orderId: "different" },
  { bookingId: "different" },
  { partnerProgramId: "another-program" },
  { partnerEntrySlug: "another-entry" },
  { partnerId: undefined },
  { approvalState: "rejected" },
  { status: "completed" },
  { orderStatus: "cancelled" },
  { orderStatus: "no_supply" },
  { reservationWindowStart: "2000-01-01T00:00:00Z" },
])("omits an unverified or inactive upcoming booking %j", async (detail) => {
  const state = bookingApi();
  Object.assign(state.record, detail);
  const view = render(await app.page("home"));
  expect(view.container.querySelector('a[href^="/embed/booking/"]')).toBeNull();
  expect(view.container.textContent).not.toContain(booking.pickup.address);
});

it("uses verified booking addresses instead of stale upcoming summary text", async () => {
  const state = bookingApi();
  state.record.pickup = { address: "Updated pickup" };
  state.record.dropoff = { address: "Updated dropoff" };
  const view = render(await app.page("home"));
  expect(view.container.textContent).toContain(
    "Updated pickup → Updated dropoff",
  );
  expect(view.container.textContent).not.toContain(booking.pickup.address);
});

it("finds the nearest three enterprise bookings beyond a dashboard filled by referrals", async () => {
  const state = bookingApi();
  const referrals = Array.from({ length: 5 }, (_, index) => ({
    ...state.record,
    bookingId: "partner-" + index,
    orderId: "order-partner-" + index,
    partnerId: "community",
    pickup: { address: "Private pickup" },
  }));
  state.upcoming = referrals.map(summary);
  const later = [5, 4, 3, 2].map((day) => ({
    ...state.record,
    bookingId: "day-" + day,
    orderId: "order-day-" + day,
    reservationWindowStart: `2099-02-0${day}T02:00:00Z`,
    reservationWindowEnd: `2099-02-0${day}T02:30:00Z`,
  }));
  state.bookings = [later.slice(0, 2), [...later.slice(2), ...referrals]];
  for (const row of [...referrals, ...later])
    state.details.set(row.bookingId, row);
  const view = render(await app.page("home"));
  expect(view.container.textContent).not.toContain("Private pickup");
  expect(
    [...view.container.querySelectorAll('a[href^="/embed/booking/"]')].map(
      (link) => link.getAttribute("href"),
    ),
  ).toEqual([
    "/embed/booking/day-2",
    "/embed/booking/day-3",
    "/embed/booking/day-4",
  ]);
});

it.each(["zh", "en"] as const)(
  "explains the unavailable cancellation deadline and quota on the real %s review",
  async (language) => {
    locale = language;
    const state = bookingApi();
    const view = await toReview();
    expect(state.previews).toHaveLength(1);
    expect(view.container.textContent).not.toMatch(/1 小時|1 趟|1h|1 ride/i);
    expect(view.container.textContent).toMatch(
      language === "zh"
        ? /預覽.*取消期限.*預約詳情.*額度/
        : /preview.*cancellation deadline.*booking details.*quota/i,
    );
    expect(state.posts).toHaveLength(0);
  },
);

it("shows the returned cancellation deadline in Taipei time only when available", async () => {
  const state = bookingApi();
  const detail = () => app.page("booking/[bookingId]", booking.bookingId);
  const view = render(await detail());
  expect(view.container.querySelector("time")?.getAttribute("datetime")).toBe(
    state.record.cancelableUntil,
  );
  expect(view.container.textContent).toMatch(
    /取消期限.*台北時間.*02\/01 09:15/,
  );
  state.record.cancelableUntil = null;
  view.rerender(await detail());
  expect(view.container.querySelector("time")).toBeNull();
  expect(view.container.textContent).toMatch(/取消期限.*未提供/);
});

it("finds an already started trip outside the upcoming dashboard on home and parameterless trip", async () => {
  const state = bookingApi();
  state.upcoming = [];
  state.record.orderStatus = "on_trip";
  state.record.approvalState = "approved";
  state.record.reservationWindowStart = new Date(
    Date.now() - 600000,
  ).toISOString();
  state.bookings = [
    [
      { ...state.record, tenantId: "other", bookingId: "foreign" },
      { ...state.record, partnerId: "partner", bookingId: "partner" },
      {
        ...state.record,
        businessDispatchSubtype: "credit_card_airport_transfer",
        bookingId: "card",
      },
      {
        ...state.record,
        orderStatus: "assigned",
        bookingId: "future",
        reservationWindowStart: "2099-09-01T12:00:00Z",
      },
    ],
    [state.record],
  ];
  const view = render(await app.page("home"));
  expect
    .soft(
      view.container.querySelector(
        'a[href="/embed/trip?bookingId=booking-001"]',
      ),
    )
    .not.toBeNull();
  view.rerender(await app.page("trip"));
  expect(
    view.container.querySelector('[data-booking-status="on_trip"]'),
  ).not.toBeNull();
  expect(view.container.textContent).toContain(booking.bookingId);
  expect.soft(view.container.textContent).toContain("ETA 暫不提供");
  expect.soft(view.container.textContent).toMatch(/企業 App.*客服.*預約編號/);
  expect(view.container.querySelector('a[href^="tel:"]')).toBeNull();
  locale = "en";
  view.rerender(await app.page("trip", booking.bookingId));
  expect.soft(view.container.textContent).toContain("ETA not available");
  expect(view.container.textContent).toMatch(
    /enterprise app.*support.*booking ID/i,
  );
});
it.each(["empty", "terminal", "partner", "other tenant", "other product"])(
  "keeps an %s list out of the active trip",
  async (reason) => {
    const state = bookingApi();
    state.upcoming = [];
    state.record.orderStatus = "on_trip";
    if (reason === "terminal") state.record.orderStatus = "completed";
    if (reason === "partner") state.record.partnerEntrySlug = "p";
    if (reason === "other tenant") state.record.tenantId = "foreign";
    if (reason === "other product")
      state.record.businessDispatchSubtype = "credit_card_airport_transfer";
    if (reason !== "empty") state.bookings = [[state.record]];
    const view = render(await app.page("home"));
    expect(view.container.querySelector('a[href^="/embed/trip"]')).toBeNull();
    view.rerender(await app.page("trip"));
    expect(view.container.textContent).toContain("目前沒有進行中的行程");
    expect(view.container.textContent).not.toContain(booking.passenger.name);
  },
);

const failures = [
  [401, "reauth-required"],
  [403, "unsupported-host"],
  [503, "degraded"],
] as const;
it.each(failures)(
  "handles upstream %i on the dashboard, booking list and directory",
  async (status, reason) => {
    const state = bookingApi();
    for (const [page, endpoint] of [
      ["home", "dashboard"],
      ["home", "bookings/booking-001"],
      ["home", "bookings"],
      ["new", "passengers"],
      ["new", "addresses"],
      ["new", "cost-centers"],
    ] as const) {
      state.failures.set("/api/tenant/" + endpoint, status);
      const view = render(wrapped(await app.page(page)));
      expect
        .soft(view.container.textContent)
        .not.toContain(booking.pickup.address);
      expect
        .soft(
          view.container
            .querySelector("[data-embed-state]")
            ?.getAttribute("data-embed-state"),
          endpoint,
        )
        .toBe(reason);
      expect
        .soft(
          view.container.querySelector('a[href="/embed/new"],form'),
          endpoint,
        )
        .toBeNull();
      state.failures.clear();
      view.unmount();
    }
  },
);
it.each(failures)(
  "prevents creation on %i from every preview endpoint",
  async (status, reason) => {
    const state = bookingApi();
    const form = await actionDraft();
    const confirmed = await form.review();
    if (confirmed.kind !== "review") throw Error("Expected review");
    for (const endpoint of [
      "cost-centers/OPS/quota",
      "bookings/fare-preview",
      "quotas/preview",
      "approval-rules/evaluate",
    ]) {
      state.failures.set("/api/tenant/" + endpoint, status);
      const result = await form.review();
      expect.soft(result, endpoint).toMatchObject({ kind: "denied", reason });
      expect
        .soft(
          await form.confirm(result.kind === "review" ? result : confirmed),
          endpoint,
        )
        .toMatchObject({ kind: "denied", reason });
      state.failures.clear();
    }
    expect(state.posts).toHaveLength(0);
  },
);

it("distinguishes duplicate directory labels and excludes inactive and foreign options", async () => {
  const state = bookingApi();
  state.passengers[1]!.employeeNo = "A01";
  state.passengers.push({
    ...state.passengers[0]!,
    passengerId: "disabled",
    activeFlag: false,
  });
  state.addresses.push({
    ...state.addresses[0]!,
    addressId: "foreign",
    tenantId: "another",
  });
  const view = render(wrapped(await app.page("new")));
  fireEvent.change(view.container.querySelector('[name="passengerMode"]')!, {
    target: { value: "other" },
  });
  const labels = [
    ...view.container.querySelectorAll('select[name="passengerId"] option'),
  ].map((row) => row.textContent);
  expect(labels).toEqual([
    expect.any(String),
    "Jordan · A01 · p1",
    "Jordan · A01 · p2",
  ]);
  expect(view.container.querySelector('option[value="foreign"]')).toBeNull();
});

it.each([
  "consent",
  "logout",
  "host",
  "subject",
  "tenant",
  "scope",
  "lost handoff",
])("rechecks %s before replaying a lost submission", async (reason) => {
  const state = bookingApi();
  const form = await actionDraft();
  const reviewed = await form.review();
  if (reviewed.kind !== "review") throw Error("Expected review");
  state.loseResponse = true;
  const attempt = await form.confirm(reviewed);
  if (attempt.kind !== "retry") throw Error("Expected uncertain submission");
  if (reason === "consent") handoff = { ...grant, consent: "required" };
  if (reason === "logout") cookie = undefined;
  if (reason === "host") handoff = { ...grant, host: "other-app" };
  if (reason === "subject") {
    state.identity.subject = state.identity.actorId = "other";
    handoff = { ...grant, subject: "other" };
  }
  if (reason === "tenant") {
    state.identity.tenantId = "other";
    handoff = { ...grant, tenantId: "other" };
  }
  if (reason === "scope") state.identity.scopes = ["tenant:read"];
  if (reason === "lost handoff") handoff = null;
  expect(await attempt.retry()).toMatchObject({ kind: "denied" });
  expect(state.posts).toHaveLength(1);
});
it("binds retries to the confirmed command, even when the original fields change", async () => {
  const state = bookingApi();
  const form = await actionDraft();
  const reviewed = await form.review();
  if (reviewed.kind !== "review") throw Error("Expected review");
  state.loseResponse = true;
  const attempt = await form.confirm(reviewed);
  if (attempt.kind !== "retry") throw Error("Expected uncertain submission");
  form.fields.set("passengerId", "p2");
  form.fields.set("notes", "other draft");
  expect(await form.confirm(reviewed)).toMatchObject({
    kind: "review",
    blocked: true,
  });
  expect(state.posts).toHaveLength(1);
  state.processing = true;
  const pending = await attempt.retry();
  if (pending.kind !== "retry") throw Error("Expected retryable 409");
  state.processing = false;
  expect(await pending.retry()).toMatchObject({ kind: "created" });
  expect(state.posts[2]?.body).toBe(state.posts[0]?.body);
  expect(state.posts[1]?.body).toBe(state.posts[0]?.body);
  expect(JSON.parse(String(state.posts[1]?.body)).passengerId).toBe("p1");
});

it("rechecks list identity and active status against the latest detail", async () => {
  const state = bookingApi();
  state.bookings = [[{ ...state.record, orderStatus: "on_trip" }]];
  state.record.status = "completed";
  state.record.orderStatus = "completed";
  const view = render(await app.page("trip"));
  expect(view.container.textContent).toContain("目前沒有進行中的行程");
  const request = fetchBoundary.mock.calls.find(
    ([url]) => new URL(url).pathname === "/api/tenant/bookings",
  )!;
  const query = new URL(request[0]).searchParams;
  expect(request[1]?.method).toBe("GET");
  expect(new Headers(request[1]?.headers).get("x-tenant-id")).toBe(
    booking.tenantId,
  );
  expect(query.get("orderStatus")?.split(",")).toContain("on_trip");
  expect(query.has("dateFrom")).toBe(false);
  expect(query.get("subtype")).toBe("enterprise_dispatch");
  state.record.status = "active";
  state.record.orderStatus = "on_trip";
  state.record.partnerProgramId = "partner";
  view.rerender(await app.page("trip"));
  expect(view.container.textContent).toContain("找不到這筆預約");
  expect(view.container.textContent).not.toContain(booking.passenger.name);
});

it.each(failures)(
  "keeps S1 partial preview behavior on HTTP %i",
  async (status) => {
    const state = bookingApi();
    state.failures.set("/api/tenant/bookings/fare-preview", status);
    const { POST } = app.load<typeof import("@/app/bookings/preview/route")>(
      resolve(root, "app/bookings/preview/route.ts"),
    );
    const response = await POST(
      new Request("https://enterprise.invalid/bookings/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          costCenterCode: "OPS",
          command: { businessDispatchSubtype: "enterprise_dispatch" },
        }),
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      fare: null,
      impact: null,
      decision: null,
      quota: { periodKey: "2099-02" },
    });
  },
);

it.each(failures)(
  "stops a reviewed order when the directory returns %i",
  async (status, reason) => {
    const state = bookingApi();
    const form = await actionDraft();
    const reviewed = await form.review();
    if (reviewed.kind !== "review") throw Error("Expected review");
    for (const endpoint of ["passengers", "addresses", "cost-centers"]) {
      state.failures.set("/api/tenant/" + endpoint, status);
      expect(await form.confirm(reviewed)).toEqual({ kind: "denied", reason });
      state.failures.clear();
    }
    expect(state.posts).toHaveLength(0);
    expect(state.previews).toHaveLength(1);
  },
);

it.each([401, 403])(
  "leaves review on upstream %i at confirmation",
  async (status) => {
    const state = bookingApi();
    await toReview();
    state.failures.set("/api/tenant/approval-rules/evaluate", status);
    submit();
    await waitFor(() =>
      expect(replace).toHaveBeenCalledWith(
        status === 401 ? "/embed/reauth-required" : "/embed/unsupported-host",
      ),
    );
    expect(state.posts).toHaveLength(0);
  },
);
