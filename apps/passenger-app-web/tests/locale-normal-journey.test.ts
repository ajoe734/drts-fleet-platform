/** @vitest-environment jsdom */
import React, { useState } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  PassengerBookingClient,
  PassengerClient,
} from "@drts/passenger-client";
import { PassengerLocaleProvider, usePassengerLocale } from "../lib/i18n";
import {
  PassengerRidePage,
  RatingCard,
} from "../components/ride/passenger-ride-page";
import {
  BookingForm,
  type BookingDraft,
} from "../components/booking/booking-form";
import { BookingScreen } from "../components/booking/booking-screen";
import { CurrentLocationButton } from "../components/booking/current-location-button";
import { OtpFlow } from "../components/auth/otp-flow";
import { DemoRideScreen } from "../components/demo/demo-ride-screen";
import { getDemoState, resetDemo, updateDemoState } from "../lib/demo/store";
import { demoFetch } from "../lib/demo/transport";
import { PassengerAuthClient } from "../lib/auth/client";
import { getPassengerMessages } from "../lib/translations";
import { mapPassengerRideAuthorityToFixture } from "../lib/ride/passenger-live";
import {
  authority,
  tracking,
  NOW,
} from "../../../tests/unit/pax-live-tracking-20261017/fixture";
import type {
  PassengerRideAuthorityView,
  ResolvedAddressPayload,
} from "@drts/contracts";

const navigation = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => navigation,
}));
function Switch() {
  const { locale, setLocale } = usePassengerLocale();
  return React.createElement(
    "button",
    { onClick: () => setLocale(locale === "en-US" ? "zh-TW" : "en-US") },
    "toggle-locale",
  );
}
function mount(children: React.ReactNode, locale: "zh-TW" | "en-US" = "en-US") {
  return render(
    React.createElement(PassengerLocaleProvider, {
      initialLocale: locale,
      children: React.createElement(
        React.Fragment,
        null,
        React.createElement(Switch),
        children,
      ),
    }),
  );
}
class TestEventSource {
  static instances: TestEventSource[] = [];
  onopen?: () => void;
  onerror?: () => void;
  listeners = new Map<string, (event: { data: string }) => void>();
  close = vi.fn();
  constructor() {
    TestEventSource.instances.push(this);
  }
  addEventListener(name: string, handler: (event: { data: string }) => void) {
    this.listeners.set(name, handler);
  }
  emit(data: PassengerRideAuthorityView, eventVersion: number) {
    this.listeners.get("driver_location_updated")?.({
      data: JSON.stringify({
        eventId: `locale-${eventVersion}`,
        eventType: "driver_location_updated",
        assignmentVersion: 1,
        eventVersion,
        orderId: "ETA-ORDER",
        occurredAt: new Date(NOW).toISOString(),
        data,
      }),
    });
  }
}
const rideView = () => ({ ...authority("assigned"), tracking: tracking() });
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(NOW);
  localStorage.clear();
  sessionStorage.clear();
  TestEventSource.instances = [];
  vi.stubGlobal("EventSource", TestEventSource);
  navigation.push.mockClear();
  navigation.refresh.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it("reprojects a mounted same-order authority snapshot on a locale switch without a GET, SSE restart or lost later event", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({ data: rideView() }),
  );
  vi.stubGlobal("fetch", fetch);
  const mounted = mount(
    React.createElement(PassengerRidePage, {
      token: "ETA-TOKEN",
      authMode: "token",
      kind: "ride",
    }),
  );
  await screen.findByText("Arriving in 3 min");
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(TestEventSource.instances).toHaveLength(1);
  const source = TestEventSource.instances[0];
  if (!source) throw new Error("Expected the normal EventSource");
  fireEvent.click(screen.getByText("toggle-locale"));
  await screen.findByText("預計 3 分鐘抵達");
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(TestEventSource.instances).toHaveLength(1);
  expect(source.close).not.toHaveBeenCalled();
  const next = { ...authority("on_trip"), tracking: tracking() };
  await act(async () => source.emit(next, 1));
  await screen.findByText("行程進行中");
  fireEvent.click(screen.getByText("toggle-locale"));
  await screen.findByText("Ride in progress");
  expect(screen.getByText("Test pickup")).toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(navigation.refresh).not.toHaveBeenCalled();
  mounted.unmount();
  expect(source.close).toHaveBeenCalledTimes(1);
});
it("keeps a pending receipt request alive through a language change and releases its original pending state", async () => {
  let finish: ((value: Response) => void) | undefined;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const view = authority("completed");
  view.actions.canReadReceipt = true;
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) =>
    String(input).endsWith("/receipt")
      ? pending
      : Response.json({ data: view }),
  );
  vi.stubGlobal("fetch", fetch);
  mount(
    React.createElement(PassengerRidePage, {
      token: "ETA-TOKEN",
      authMode: "token",
      kind: "receipt",
    }),
  );
  const read = await screen.findByRole("button", {
    name: "Read ride certificate again",
  });
  await act(async () => {
    await Promise.resolve();
  });
  fireEvent.click(read);
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  expect(fetch.mock.calls.map((call) => String(call[0]))).toEqual([
    "/api/passenger-rides/ETA-TOKEN",
    "/api/passenger-rides/ETA-TOKEN/receipt",
  ]);
  expect(
    (await screen.findByRole("button", { name: "Reading…" })).hasAttribute(
      "disabled",
    ),
  ).toBe(true);
  fireEvent.click(screen.getByText("toggle-locale"));
  expect(
    screen.getByRole("button", { name: "讀取中..." }).hasAttribute("disabled"),
  ).toBe(true);
  if (!finish) throw new Error("Expected the original receipt read");
  await act(async () => finish?.(Response.json({ data: null })));
  await screen.findByRole("button", { name: "重新讀取乘車證明" });
  expect(fetch).toHaveBeenCalledTimes(2);
});
it("preserves the real address picker values and schedule when the normal booking form changes language", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({ data: { candidates: [] } }),
  );
  const client = new PassengerBookingClient({ baseUrl: "", fetchFn: fetch });
  function Form() {
    const origin: ResolvedAddressPayload = {
      address: "板橋上車 A",
      lat: 25.01,
      lng: 121.4,
      coordinateSource: "manual_pin",
      geocodeConfidence: "manual",
      resolvedAt: "2026-10-17T04:50:00Z",
    };
    const destination: ResolvedAddressPayload = {
      address: "板橋下車 B",
      lat: 25.02,
      lng: 121.5,
      coordinateSource: "manual_pin",
      geocodeConfidence: "manual",
      resolvedAt: "2026-10-17T04:50:00Z",
    };
    const [draft, setDraft] = useState<BookingDraft>({
      origin,
      destination,
      localTime: "2027-01-01T15:40",
      localTimeAuto: false,
    });
    return React.createElement(
      React.Fragment,
      null,
      React.createElement(BookingForm, {
        client,
        settings: { minLeadTimeMinutes: 1, requireSmsVerification: false },
        draft,
        onChange: setDraft,
        onQuote: () => undefined,
        busy: false,
      }),
      React.createElement(
        "output",
        { "data-testid": "draft" },
        JSON.stringify(draft),
      ),
    );
  }
  mount(React.createElement(Form));
  expect(
    await screen.findAllByPlaceholderText("Enter a street, place or landmark"),
  ).toHaveLength(2);
  const first = await screen.findByText("板橋上車 A");
  const scheduled = screen.getByDisplayValue("2027-01-01T15:40");
  const before = screen.getByTestId("draft").textContent;
  fireEvent.click(screen.getByText("toggle-locale"));
  expect(screen.getByText("板橋上車 A")).toBe(first);
  expect(screen.getByDisplayValue("2027-01-01T15:40")).toBe(scheduled);
  expect(screen.getByTestId("draft").textContent).toBe(before);
  expect(fetch).not.toHaveBeenCalled();
});
// Google answers the documented `language` parameter in that language, so any
// locale sent with the search would change the address written on the order.
async function bookThroughRealScreen(locale: "zh-TW" | "en-US") {
  const requests: { path: string; body: unknown }[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(String(input), "http://passenger.test");
    const path = url.pathname.replace("/api/passenger-app/", "");
    requests.push({
      path: `${init?.method ?? "GET"} ${path}${url.search}`,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const data = (value: unknown) => Response.json({ data: value });
    if (path === "me")
      return data({
        account: {
          drtsPassengerId: "owned-passenger",
          displayName: "Alex",
          contactPhone: "0912345678",
          contactPhoneVerified: true,
          feeAcknowledgementVersion: "taipei-20230401",
          status: "active",
        },
      });
    if (path === "fares")
      return data({
        currentVersion: {
          version: "taipei-20230401",
          effectiveAt: "2023-04-01T00:00:00+08:00",
          baseFare: 85,
          baseDistanceMeters: 1250,
          distanceRate: 5,
          distanceIncrementMeters: 200,
          delayRate: 5,
          delayIncrementSeconds: 60,
          nightSurcharge: 20,
          nightApplication: "pickup",
          nightSurchargeWindowStart: "23:00",
          nightSurchargeWindowEnd: "06:00",
          additionalFees: {},
        },
      });
    if (path === "settings")
      return data({ minLeadTimeMinutes: 15, requireSmsVerification: false });
    if (path === "geo/search") {
      const pickup = url.searchParams.get("q") === "pickup";
      const english = url.searchParams.get("locale")?.startsWith("en");
      const address = pickup
        ? english
          ? "No. 7, Section 5, Xinyi Rd, Taipei City"
          : "臺北市信義區信義路五段7號"
        : english
          ? "No. 7, Section 2, Xianmin Blvd, New Taipei City"
          : "新北市板橋區縣民大道二段7號";
      return data({
        candidates: [
          {
            candidateId: pickup ? "place-pickup" : "place-dropoff",
            displayName: pickup ? "place-pickup" : "place-dropoff",
            address,
            normalizedAddress: address,
            location: pickup
              ? { lat: 25.033, lng: 121.565 }
              : { lat: 25.014, lng: 121.464 },
            placeId: "place",
            provider: "google",
            confidence: "rooftop",
            providerCandidateId: pickup ? "place-pickup" : "place-dropoff",
          },
        ],
        provider: "google",
        generatedAt: new Date(NOW).toISOString(),
      });
    }
    if (path === "quotes")
      return data({
        estimatedMin: 250,
        estimatedMax: 300,
        currency: "TWD",
        fareVersion: "taipei-20230401",
        fareSnapshotId: "owned-snapshot",
        expiresAt: new Date(NOW + 600_000).toISOString(),
        serviceAreaResult: "serviceable",
        route: { distanceMeters: 9000, durationSeconds: 1200 },
        breakdown: {},
      });
    if (path === "rides") return data({ ride: authority("created") });
    return Response.json({ error: { code: "not_found" } }, { status: 404 });
  });
  const { booking: T } = getPassengerMessages(locale);
  mount(
    React.createElement(BookingScreen, {
      client: new PassengerBookingClient({ baseUrl: "", fetchFn: fetch }),
      paymentSelection: { paymentMethodId: "own-card", label: "VISA 4242" },
      paymentSlot: null,
    }),
    locale,
  );
  const search = T.picker.searchPlaceholder;
  await screen.findAllByPlaceholderText(search);
  for (const [index, query] of ["pickup", "dropoff"].entries()) {
    const field = screen.getAllByPlaceholderText(search)[index]!;
    fireEvent.change(field, { target: { value: query } });
    fireEvent.keyDown(field, { key: "Enter" });
    fireEvent.click(await screen.findByText(`place-${query}`));
  }
  fireEvent.change(screen.getByLabelText(T.time), {
    target: { value: "2027-01-01T15:40" },
  });
  fireEvent.click(screen.getByRole("button", { name: T.quote }));
  fireEvent.click(await screen.findByLabelText(T.checkbox));
  fireEvent.click(screen.getByRole("button", { name: T.confirm }));
  await waitFor(() =>
    expect(requests.some(({ path }) => path === "POST rides")).toBe(true),
  );
  cleanup();
  sessionStorage.clear();
  return requests;
}
it("writes the same order whichever language the passenger books in", async () => {
  const chinese = await bookThroughRealScreen("zh-TW");
  const english = await bookThroughRealScreen("en-US");
  const command = (requests: typeof chinese) => {
    const { passengerConfirmedAt, ...body } = requests.find(
      ({ path }) => path === "POST rides",
    )!.body as Record<string, unknown>;
    expect(passengerConfirmedAt).toEqual(expect.any(String));
    return body;
  };
  expect(command(chinese)).toMatchObject({
    origin: { address: "臺北市信義區信義路五段7號", lat: 25.033, lng: 121.565 },
    destination: {
      address: "新北市板橋區縣民大道二段7號",
      lat: 25.014,
      lng: 121.464,
    },
  });
  expect(command(english)).toEqual(command(chinese));
  const searches = (requests: typeof chinese) =>
    requests.map(({ path }) => path).filter((path) => path.includes("geo/"));
  expect(searches(english)).toEqual(searches(chinese));
});
it("reports an address search failure in the chosen language", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json(
      { error: { code: "GEO_PROVIDER_UNAVAILABLE", message: "x" } },
      { status: 503 },
    ),
  );
  const form = React.createElement(BookingForm, {
    client: new PassengerBookingClient({ baseUrl: "", fetchFn: fetch }),
    settings: { minLeadTimeMinutes: 1, requireSmsVerification: false },
    draft: { origin: null, destination: null, localTime: "" },
    onChange: () => undefined,
    onQuote: () => undefined,
    busy: false,
  });
  for (const [locale, placeholder, message] of [
    [
      "en-US",
      "Enter a street, place or landmark",
      "Address search is currently unavailable. Please try again later.",
    ],
    ["zh-TW", "請輸入街道、地點或地標", "目前無法搜尋地址，請稍後重試。"],
  ] as const) {
    mount(form, locale);
    const field = (await screen.findAllByPlaceholderText(placeholder))[0]!;
    fireEvent.change(field, { target: { value: "x" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(await screen.findByText(message)).toBeTruthy();
    cleanup();
  }
});
it("switches the language of a current-location error already on screen", async () => {
  vi.stubGlobal("navigator", {});
  mount(
    React.createElement(CurrentLocationButton, {
      value: null,
      reverse: vi.fn(),
      onSelect: vi.fn(),
      disabled: false,
    }),
    "zh-TW",
  );
  fireEvent.click(screen.getByRole("button", { name: "使用目前位置" }));
  const chinese = (await screen.findByRole("alert")).textContent;
  expect(chinese).toMatch(/\p{Script=Han}/u);
  fireEvent.click(screen.getByText("toggle-locale"));
  expect(screen.getByRole("alert").textContent).not.toMatch(/\p{Script=Han}/u);
  fireEvent.click(screen.getByText("toggle-locale"));
  expect(screen.getByRole("alert").textContent).toBe(chinese);
});
it.each([
  ["ride", "assigned", "token"],
  ["ride", "on_trip", "id"],
  ["ride", "completed", "id"],
  ["ride", "cancelled", "id"],
  ["receipt", "completed", "id"],
  ["receipt", "completed", "token"],
] as const)(
  "offers the language switch on the real %s page (%s, %s) and keeps the order",
  async (kind, status, authMode) => {
    const view = { ...authority(status), tracking: tracking() };
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) =>
      String(input).includes("fares")
        ? Response.json({ data: {} })
        : Response.json({
            data: authMode === "token" ? view : { ride: view },
          }),
    );
    vi.stubGlobal("fetch", fetch);
    // Without the toggle-locale helper: only the page's own control counts.
    render(
      React.createElement(PassengerLocaleProvider, {
        initialLocale: "zh-TW",
        children: React.createElement(PassengerRidePage, {
          token: "ETA-ORDER",
          authMode,
          kind,
        }),
      }),
    );
    const footer = await waitFor(() => {
      const element = document.querySelector("[data-pax-footer]");
      if (!element) throw new Error("Expected the page's own footer");
      return element;
    });
    expect(screen.getAllByText(/ETA-ORDER-NO/).length).toBeGreaterThan(0);
    const rideReads = () =>
      fetch.mock.calls.filter(([input]) => !String(input).includes("fares"))
        .length;
    const before = rideReads();
    fireEvent.click(screen.getByRole("button", { name: "切換為英文" }));
    expect(document.documentElement.lang).toBe("en-US");
    expect(footer.textContent).not.toMatch(/\p{Script=Han}/u);
    expect(screen.getAllByText(/ETA-ORDER-NO/).length).toBeGreaterThan(0);
    fireEvent.click(
      screen.getByRole("button", { name: "Switch to Traditional Chinese" }),
    );
    expect(footer.textContent).toContain("本服務僅提供預約叫車");
    expect(rideReads()).toBe(before);
  },
);
it("keeps the rating draft when the language is switched from the ride page itself", async () => {
  const view = authority("completed");
  view.actions.canRate = true;
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) =>
    String(input).endsWith("/ratings")
      ? Response.json({ data: { score: 2 } })
      : Response.json({ data: view }),
  );
  vi.stubGlobal("fetch", fetch);
  render(
    React.createElement(PassengerLocaleProvider, {
      initialLocale: "zh-TW",
      children: React.createElement(PassengerRidePage, {
        token: "ETA-TOKEN",
        authMode: "token",
        kind: "ride",
      }),
    }),
  );
  fireEvent.click(await screen.findByRole("button", { name: "2 星" }));
  fireEvent.click(screen.getByRole("button", { name: "繞路" }));
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "乘客原文評論" },
  });
  fireEvent.click(screen.getByRole("button", { name: "切換為英文" }));
  expect(
    screen
      .getByRole("button", { name: "2 stars" })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  expect(screen.getByDisplayValue("乘客原文評論")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Submit rating" }));
  await waitFor(() =>
    expect(
      fetch.mock.calls.some(([input]) => String(input).endsWith("/ratings")),
    ).toBe(true),
  );
  const rating = fetch.mock.calls.find(([input]) =>
    String(input).endsWith("/ratings"),
  )!;
  expect(JSON.parse(String(rating[1]?.body))).toEqual({
    score: 2,
    tags: ["繞路"],
    comment: "乘客原文評論",
    // A 1–2 star rating offers support contact, on by default.
    contactRequested: true,
  });
});
it("keeps the real OTP challenge and target without resending when the locale changes", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({ data: { success: true, challenge: "owned-challenge" } }),
  );
  const client = new PassengerAuthClient(
    new PassengerClient({ baseUrl: "", fetchFn: fetch }),
  );
  mount(
    React.createElement(OtpFlow, {
      client,
      provider: "phone",
      purpose: "login",
      onBack: () => undefined,
      onSuccess: () => undefined,
    }),
  );
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "0900000001" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: "Get verification code" }),
  );
  await screen.findByLabelText("6-digit verification code");
  expect(fetch).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText("toggle-locale"));
  expect(screen.getByText("0900000001")).toBeTruthy();
  expect(screen.getByLabelText("6 位數驗證碼")).toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(1);
});
it("submits canonical Chinese rating tag values after English labels and a two-way locale switch", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({ data: { score: 5 } }),
  );
  vi.stubGlobal("fetch", fetch);
  const view = authority("completed");
  view.actions.canRate = true;
  const fixture = mapPassengerRideAuthorityToFixture(view, "ETA-TOKEN", "ride");
  mount(
    React.createElement(RatingCard, {
      fixture,
      token: "ETA-TOKEN",
      authMode: "token",
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "5 stars" }));
  fireEvent.click(screen.getByRole("button", { name: "Clean vehicle" }));
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "乘客原文評論" },
  });
  fireEvent.click(screen.getByText("toggle-locale"));
  fireEvent.click(screen.getByText("toggle-locale"));
  expect(
    screen
      .getByRole("button", { name: "Clean vehicle" })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Submit rating" }));
  await screen.findByText("Rating submitted");
  const request = fetch.mock.calls[0];
  if (!request) throw new Error("Expected the normal rating HTTP call");
  expect(request[0]).toBe("/api/passenger-rides/ETA-TOKEN/ratings");
  expect(JSON.parse(String(request[1]?.body))).toEqual({
    score: 5,
    tags: ["車內整潔"],
    comment: "乘客原文評論",
    contactRequested: false,
  });
});

it("keeps offline demo tag values canonical and renders its existing download channels in English without translating ride facts", async () => {
  resetDemo();
  updateDemoState((state) => {
    state.loggedIn = true;
    state.rides = [
      {
        id: "own-demo",
        orderNo: "DEMO-ORDER",
        status: "completed",
        origin: { address: "原始上車地點", lat: 25.01, lng: 121.4 },
        destination: { address: "原始下車地點", lat: 25.02, lng: 121.5 },
        scheduledAt: "2026-10-17T04:56:00Z",
        createdAt: "2026-10-17T04:00:00Z",
        completedAt: "2026-10-17T05:15:00Z",
        cancelledAt: null,
        paymentMethodId: "own-demo-card",
        paymentStatus: "paid",
        amount: 300,
        estimatedMin: 280,
        estimatedMax: 320,
        driver: {
          name: "示意司機 小林",
          plate: "DEMO-001",
          vehicle: "示意車款",
        },
        operator: "示意業者",
        rating: null,
        ratingTags: [],
        ratingComment: "",
        contactRequested: false,
        complaints: [],
      },
    ];
  });
  mount(React.createElement(DemoRideScreen, { rideId: "own-demo" }));
  const tag = await screen.findByRole("button", { name: "Clean vehicle" });
  fireEvent.click(screen.getByRole("button", { name: "5 star" }));
  expect(tag.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(screen.getByText("toggle-locale"));
  fireEvent.click(screen.getByText("toggle-locale"));
  expect(
    screen
      .getByRole("button", { name: "Clean vehicle" })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Save demo rating" }));
  await waitFor(() => expect(getDemoState()?.rides[0]?.rating).toBe(5));
  expect(getDemoState()?.rides[0]?.ratingTags).toContain("車內整潔");
  expect(getDemoState()?.rides[0]?.ratingTags).not.toContain("Clean vehicle");
  const download = document.querySelector<HTMLAnchorElement>(
    'a[download="DEMO-ORDER.html"]',
  );
  if (!download) throw new Error("Expected the existing demo receipt download");
  const html = decodeURIComponent(
    download.href.slice(download.href.indexOf(",") + 1),
  );
  expect(html).toContain('lang="en-US"');
  expect(html).toContain("原始上車地點");
  expect(html).toContain("DEMO-001");
  expect(html).not.toContain("示意起跳費");
  const response = await demoFetch(
    "/api/passenger-app/rides/own-demo/receipt/artifacts/html",
  );
  expect(response.status).toBe(200);
  const apiHtml = await response.text();
  expect(apiHtml).toContain('lang="en-US"');
  expect(apiHtml).toContain("Simulated ride receipt");
  expect(apiHtml).toContain("原始下車地點");
});
