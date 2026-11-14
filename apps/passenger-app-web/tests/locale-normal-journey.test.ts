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
import { OtpFlow } from "../components/auth/otp-flow";
import { DemoRideScreen } from "../components/demo/demo-ride-screen";
import { getDemoState, resetDemo, updateDemoState } from "../lib/demo/store";
import { demoFetch } from "../lib/demo/transport";
import { PassengerAuthClient } from "../lib/auth/client";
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
