import { applyFixtureBookingTime } from "../helpers/booking-time";
import React from "react";
import { act, create } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  FetchOptions,
  FetchResponse,
  NativePassengerTokenPair,
  NativePassengerStreamRequest,
  NativePassengerBinaryRequest,
} from "@drts/passenger-client";
import type { PassengerRideAuthorityView } from "@drts/contracts";
vi.mock("react-native", () => ({
  View: "View",
  ScrollView: "ScrollView",
  Text: "Text",
  Pressable: "Pressable",
  TextInput: "TextInput",
  Modal: "Modal",
  Switch: "Switch",
  ActivityIndicator: "ActivityIndicator",
  StyleSheet: { create: <T,>(styles: T) => styles },
}));
import { NativePassengerApplication } from "../../../components/application/native-passenger-application";
import {
  NativePassengerRuntime,
  type NativePassengerRuntimeOptions,
} from "../../../lib/native-passenger-runtime";
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const rendered: any[] = [];
afterEach(async () => {
  await act(() => {
    for (const r of rendered.splice(0)) r.unmount();
  });
});
const BASE = "https://composition.example.invalid";
const NOW = Date.parse("2026-10-14T16:00:00.000Z");
const PAIR = {
  accessToken: "fixture-access-A",
  refreshToken: "fixture-refresh-A",
};
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function flush() {
  for (let i = 0; i < 40; ++i) await Promise.resolve();
}
function snake(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(snake);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => [
      key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`),
      snake(v),
    ]),
  );
}
function reply(status: number, data: unknown): FetchResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}
function success(data: unknown) {
  return reply(200, { data: snake(data) });
}
function fault(status: number, code: string) {
  return reply(status, { error: { code } });
}
function ride(
  id = "one",
  status: PassengerRideAuthorityView["order"]["status"] = "created",
): PassengerRideAuthorityView {
  return {
    order: {
      orderId: id,
      orderNo: `DEMO-${id}`,
      status,
      timingMode: "scheduled",
      requestedPickupAt: "2099-10-11T12:00:00Z",
      pickup: { address: "示意起點" },
      dropoff: { address: "示意終點" },
      completedAt: status === "completed" ? "2026-10-14T16:20:00Z" : null,
      cancelledAt: status === "cancelled" ? "2026-10-14T16:00:00Z" : null,
      cancelableUntil: null,
    },
    assignment: null,
    rating: null,
    payment: null,
    receipt: null,
    actions: {
      canCancel: status === "created",
      canRate: false,
      canContact: false,
      canReadReceipt: false,
    },
  };
}
function withReceipt(id = "one"): PassengerRideAuthorityView {
  const view = ride(id, "completed");
  view.actions.canReadReceipt = true;
  view.receipt = {
    receiptId: "fixture-receipt",
    orderId: id,
    receiptNo: "DEMO-RECEIPT",
    amountMinor: 20000,
    currency: "TWD",
    issuedAt: "2026-10-14T16:20:00Z",
    record: {
      plateNo: "DEMO-7788",
      pickupAt: "2026-10-14T16:00:00Z",
      dropoffAt: "2026-10-14T16:20:00Z",
      travelDurationSeconds: 1200,
      routeSummary: "示意起點到終點",
      distanceMeters: 5000,
      tollMinor: 0,
      consumerServicePhone: "02-2944-0985",
      authorityComplaintPhone: "DEMO-AUTHORITY",
      e04Snapshot: {
        fleetOperatorName: "示意業者",
        driverSurname: "示意姓氏",
        driverRegistrationMasked: "DEMO***88",
        paymentMethodDisplay: "示意卡片",
        fareBreakdown: {
          startMinor: 8500,
          distanceMinor: 11500,
          delayMinor: 0,
          nightMinor: 0,
        },
      },
    },
  };
  return view;
}
class StreamRequest implements NativePassengerStreamRequest {
  readyState = 1;
  status = 0;
  responseText = "";
  url = "";
  headers: Record<string, string> = {};
  aborted = 0;
  onreadystatechange: (() => void) | null = null;
  onprogress: (() => void) | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  open(_method: string, url: string) {
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  getResponseHeader() {
    return "text/event-stream";
  }
  send() {}
  abort() {
    ++this.aborted;
    this.onabort?.();
  }
  event(view: PassengerRideAuthorityView, version: number) {
    this.readyState = 3;
    this.status = 200;
    this.responseText += `data: ${JSON.stringify(snake({ eventId: `event-${version}`, eventType: "trip_cancelled", eventVersion: version, assignmentVersion: null, orderId: view.order.orderId, occurredAt: "2026-10-14T16:00:00Z", data: view }))}\n\n`;
    this.onprogress?.();
  }
}
class BinaryRequest implements NativePassengerBinaryRequest {
  status = 200;
  response: unknown = new Uint8Array([60, 104, 116, 109, 108, 62]).buffer;
  responseType = "";
  url = "";
  headers: Record<string, string> = {};
  aborted = 0;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  open(_method: string, url: string) {
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  getResponseHeader(name: string) {
    return name === "Content-Type"
      ? "text/html"
      : 'attachment; filename="demo-receipt.html"';
  }
  send() {
    this.onload?.();
  }
  abort() {
    ++this.aborted;
    this.onabort?.();
  }
}
function fixture(
  handler: (
    url: string,
    options?: FetchOptions,
  ) => Promise<FetchResponse | undefined> = async () => undefined,
  storedPair: NativePassengerTokenPair | null = PAIR,
) {
  let stored = storedPair ? { ...storedPair } : null;
  const state = {
    account: {
      drtsPassengerId: "fixture-A",
      displayName: "示意甲",
      contactPhone: "+886900000000",
      contactPhoneVerified: false,
      feeAcknowledgementVersion: "fixture-fare",
      status: "active",
      createdAt: "2026-10-14T00:00:00Z",
    },
    views: [ride()],
    loginPair: PAIR,
  };
  const calls: Array<{ url: string; options: FetchOptions | undefined }> = [];
  const store = {
    read: vi.fn(async () => stored),
    write: vi.fn(async (value: NativePassengerTokenPair) => {
      stored = { ...value };
    }),
    clear: vi.fn(async () => {
      stored = null;
    }),
  };
  const fetchFn = async (
    url: string,
    options?: FetchOptions,
  ): Promise<FetchResponse> => {
    calls.push({ url, options });
    const controlled = await handler(url, options);
    if (controlled) return controlled;
    if (url.endsWith("/auth/providers"))
      return success({ providers: ["email"] });
    if (url.endsWith("/auth/otp/request"))
      return success({
        success: true,
        challenge: "fixture-challenge",
        message: "示意訊息",
      });
    if (url.endsWith("/auth/otp/verify"))
      return success({ result: "logged_in", ...state.loginPair });
    if (url.endsWith("/auth/logout")) return success({ success: true });
    if (url.endsWith("/me") && options?.method === "DELETE")
      return success({ success: true });
    if (url.endsWith("/me") && options?.method === "PATCH") {
      state.account = { ...state.account, ...JSON.parse(options.body ?? "{}") };
      return success({ account: state.account });
    }
    if (url.endsWith("/me")) return success({ account: state.account });
    if (url.endsWith("/fares"))
      return success({
        currentVersion: {
          version: "fixture-fare",
          effectiveAt: "2023-04-01T00:00:00Z",
          baseFare: 85,
          baseDistanceMeters: 1250,
          distanceRate: 5,
          distanceIncrementMeters: 200,
          delayRate: 5,
          delayIncrementSeconds: 60,
          nightSurcharge: 20,
          nightSurchargeWindowStart: "23:00",
          nightSurchargeWindowEnd: "06:00",
          additionalFees: {},
        },
      });
    if (url.endsWith("/settings"))
      return success({ minLeadTimeMinutes: 30, requireSmsVerification: false });
    if (url.endsWith("/payment-methods"))
      return success({
        methods: [
          {
            paymentMethodId: "card-A",
            last4: "1111",
            cardType: "VISA",
            expiryMonth: "12",
            expiryYear: "2099",
            isDefault: true,
          },
        ],
      });
    if (url.includes("/api/geo/search?")) {
      const pickup = url.includes("Pickup");
      return success({
        candidates: [
          {
            candidateId: pickup ? "pick" : "drop",
            provider: "fixture-geo",
            displayName: pickup ? "示意起點" : "示意終點",
            address: pickup ? "示意起點" : "示意終點",
            confidence: "exact",
            location: {
              lat: pickup ? 25.01 : 25.02,
              lng: pickup ? 121.01 : 121.02,
            },
          },
        ],
        provider: "fixture-geo",
        generatedAt: new Date(NOW).toISOString(),
      });
    }
    if (url.endsWith("/api/geo/resolve")) {
      const body = JSON.parse(options?.body ?? "{}");
      return success({
        address: {
          address: body.addressText,
          ...body.selectedPoint,
          coordinateSource: "provider_candidate",
          geocodeConfidence: "exact",
          resolvedAt: new Date(NOW).toISOString(),
        },
        provider: "fixture-geo",
        resolvedAt: new Date(NOW).toISOString(),
      });
    }
    if (url.endsWith("/quotes"))
      return success({
        serviceAreaResult: "serviceable",
        estimatedMin: 200,
        estimatedMax: 300,
        fareVersion: "fixture-fare",
        fareSnapshotId: "fixture-quote",
        expiresAt: new Date(NOW + 300000).toISOString(),
      });
    if (url.endsWith("/rides") && options?.method === "POST") {
      const created = ride("created");
      state.views = [created];
      return success({ ride: created });
    }
    if (url.includes("/rides?")) return success({ rides: state.views });
    if (url.endsWith("/receipt/downloads"))
      return success({
        receiptUrl: "/api/passenger-app/rides/one/receipt/artifacts/html",
        htmlUrl: "/api/passenger-app/rides/one/receipt/artifacts/html",
        certificateId: "fixture-receipt",
        orderId: "one",
      });
    if (url.endsWith("/cancel")) {
      state.views = [ride("one", "cancelled")];
      return success({ success: true });
    }
    if (url.endsWith("/complaints"))
      return success({ complaintId: "fixture-case" });
    if (/\/rides\/[^/]+$/.test(url)) {
      const id = url.split("/").at(-1);
      return success({
        ride: state.views.find((view) => view.order.orderId === id) ?? ride(id),
      });
    }
    throw new Error(`Unexpected fixture URL: ${url}`);
  };
  const options: NativePassengerRuntimeOptions = {
    baseUrl: BASE,
    mode: "demo",
    callbackUri: "drtspassenger://auth/callback",
    fetchFn,
    store,
    browser: { status: "unavailable" },
    paymentFields: { status: "unavailable" },
    paymentBrowser: { status: "unavailable" },
    bookingMap: { status: "unavailable" },
    newRequestId() {
      expect(this.baseUrl).toBe(BASE);
      return "fixture-request-1";
    },
    now: () => NOW,
    demoOtpHint: "123456",
  };
  return {
    state,
    calls,
    store,
    options,
    stored: () => stored,
    persist: (pair: NativePassengerTokenPair) => {
      stored = { ...pair };
    },
  };
}
async function mount(
  f: ReturnType<typeof fixture>,
  extra: Partial<NativePassengerRuntimeOptions> = {},
) {
  const runtime = new NativePassengerRuntime({ ...f.options, ...extra });
  let r: any;
  await act(async () => {
    r = create(<NativePassengerApplication runtime={runtime} />);
    await flush();
  });
  rendered.push(r);
  return { r, runtime };
}
async function press(r: any, id: string) {
  await act(async () => {
    await r.root.findByProps({ testID: id }).props.onPress();
    await flush();
  });
}

function notificationPorts(enabled = true) {
  let registration:
    | import("@drts/passenger-client").NativePassengerPushRegistration
    | null = null;
  let permission: "granted" | "undetermined" = "undetermined";
  let click: ((data: unknown) => void) | undefined;
  const unsub = vi.fn();
  const token = vi.fn(async () => ({
    provider: "fcm_v1" as const,
    token: "fixture-native-fcm",
  }));
  const request = vi.fn(async () => {
    permission = "granted";
    return permission;
  });
  const ports = {
    status: "ready" as const,
    enabled,
    platform: "android" as const,
    appId: "com.cctechsupport.drts.passenger",
    appVersion: "0.1.0",
    notificationConsentVersion: "fixture-v1",
    fcm: {
      status: "available" as const,
      getToken: token,
      onTokenChanged: vi.fn(() => unsub),
    },
    permission: {
      getStatus: async () => permission,
      request,
      subscribe: vi.fn(() => unsub),
    },
    clicks: {
      subscribe: vi.fn((listener: (data: unknown) => void) => {
        click = listener;
        return unsub;
      }),
    },
    store: {
      read: async () => registration,
      write: async (next: typeof registration) => {
        registration = next;
      },
      clear: async () => {
        registration = null;
      },
    },
  };
  return {
    ports,
    token,
    request,
    unsub,
    click: (data: unknown) => click?.(data),
    registration: () => registration,
  };
}

describe("mounted Native push integration", () => {
  it("failed push cleanup does not block local logout or claim a confirmed device removal", async () => {
    const push = notificationPorts();
    const f = fixture(async (url, options) => {
      if (url.endsWith("/push-devices") && options?.method === "POST")
        return success({ deviceId: "fixture-device" });
      if (
        url.endsWith("/push-devices/fixture-device") &&
        options?.method === "DELETE"
      )
        return fault(503, "unavailable");
      return undefined;
    });
    const { r } = await mount(f, { notifications: push.ports });
    await press(r, "app-nav-account");
    await press(r, "app-enable-notifications");
    push.ports.store.read = async () => {
      throw new Error("injected device-store outage");
    };
    await press(r, "account-logout");
    expect(f.stored()).toBeNull();
    expect(present(r, "app-login")).toBe(true);
    expect(text(r, "app-session-message")).toContain("推播裝置註銷尚未確認");
    expect(push.unsub).toHaveBeenCalledTimes(3);
  });
  it("uses explicit permission opt-in, acknowledged raw API device ID and current bearer", async () => {
    const push = notificationPorts();
    const f = fixture(async (url, options) =>
      url.endsWith("/push-devices") && options?.method === "POST"
        ? success({ deviceId: "fixture-device" })
        : undefined,
    );
    const { r } = await mount(f, { notifications: push.ports });
    expect(push.request).not.toHaveBeenCalled();
    expect(push.token).not.toHaveBeenCalled();
    expect(present(r, "app-enable-notifications")).toBe(false);
    expect(present(r, "app-push-status")).toBe(false);
    expect(present(r, "app-push-notice")).toBe(false);
    await press(r, "app-nav-account");
    await press(r, "app-enable-notifications");
    expect(push.request).toHaveBeenCalledTimes(1);
    expect(push.token).toHaveBeenCalledTimes(1);
    const call = f.calls.find((c) => c.url.endsWith("/push-devices"));
    expect(call?.options?.headers?.Authorization).toBe(
      `Bearer ${PAIR.accessToken}`,
    );
    expect(JSON.parse(call?.options?.body ?? "{}")).toMatchObject({
      provider: "fcm_v1",
      token: "fixture-native-fcm",
    });
    expect(push.registration()?.deviceId).toBe("fixture-device");
    expect(text(r, "app-push-status")).toContain("已登錄");
    await press(r, "app-nav-home");
    expect(present(r, "app-push-notice")).toBe(false);
  });
  it("disabled flag makes zero platform subscriptions, permission prompts or API registrations", async () => {
    const push = notificationPorts(false);
    const f = fixture();
    const { r } = await mount(f, { notifications: push.ports });
    expect(present(r, "app-enable-notifications")).toBe(false);
    expect(push.token).not.toHaveBeenCalled();
    expect(push.ports.clicks.subscribe).not.toHaveBeenCalled();
    expect(f.calls.some((c) => c.url.includes("push-devices"))).toBe(false);
  });
  it("unregisters own acknowledged device before logout clears its session and detaches clicks", async () => {
    const push = notificationPorts();
    const f = fixture(async (url, options) => {
      if (url.endsWith("/push-devices") && options?.method === "POST")
        return success({ deviceId: "fixture-device" });
      if (
        url.endsWith("/push-devices/fixture-device") &&
        options?.method === "DELETE"
      )
        return success({ success: true });
      return undefined;
    });
    const { r } = await mount(f, { notifications: push.ports });
    await press(r, "app-nav-account");
    await press(r, "app-enable-notifications");
    await press(r, "account-logout");
    const removal = f.calls.findIndex(
      (c) =>
        c.options?.method === "DELETE" &&
        c.url.endsWith("/push-devices/fixture-device"),
    );
    const logout = f.calls.findIndex((c) => c.url.endsWith("/auth/logout"));
    expect(removal).toBeGreaterThan(-1);
    expect(removal).toBeLessThan(logout);
    expect(push.registration()).toBeNull();
    expect(push.unsub).toHaveBeenCalledTimes(3);
    expect(f.stored()).toBeNull();
  });
  it("clicks re-read the owned ride and unmount stops native subscriptions", async () => {
    const push = notificationPorts();
    const f = fixture(async (url, options) =>
      url.endsWith("/push-devices") && options?.method === "POST"
        ? success({ deviceId: "fixture-device" })
        : undefined,
    );
    const { r } = await mount(f, { notifications: push.ports });
    await press(r, "app-nav-account");
    await press(r, "app-enable-notifications");
    await act(async () => {
      push.click({ ride_ref: "one" });
      await flush();
    });
    expect(present(r, "app-ride")).toBe(true);
    expect(f.calls.some((c) => c.url.endsWith("/rides/one"))).toBe(true);
    await act(() => r.unmount());
    expect(push.unsub).toHaveBeenCalledTimes(3);
  });
  it("a tapped notice whose ride cannot be read says so on the screen the passenger is on", async () => {
    const push = notificationPorts();
    const f = fixture(async (url, options) => {
      if (url.endsWith("/push-devices") && options?.method === "POST")
        return success({ deviceId: "fixture-device" });
      if (url.endsWith("/rides/missing")) return fault(503, "unavailable");
      return undefined;
    });
    const { r } = await mount(f, { notifications: push.ports });
    await press(r, "app-nav-account");
    await press(r, "app-enable-notifications");
    await press(r, "app-nav-home");
    expect(present(r, "booking-reservation-only")).toBe(true);
    expect(present(r, "app-push-notice")).toBe(false);
    await act(async () => {
      push.click({ ride_ref: "missing" });
      await flush();
    });
    expect(present(r, "app-ride")).toBe(false);
    expect(text(r, "app-push-notice")).toContain("請至乘車紀錄查看");
    await press(r, "app-nav-account");
    expect(present(r, "app-push-notice")).toBe(false);
    expect(text(r, "app-push-status")).toContain("已登錄");
  });
});
async function enter(r: any, id: string, value: string) {
  await act(() => {
    r.root.findByProps({ testID: id }).props.onChangeText(value);
  });
}
function present(r: any, id: string) {
  return r.root.findAllByProps({ testID: id }).length > 0;
}
function text(r: any, id: string) {
  return r.root.findByProps({ testID: id }).children.join("");
}
async function openAccount(r: any) {
  if (present(r, "app-nav-payment")) return;
  if (present(r, "app-ride")) await press(r, "app-nav-home");
  await press(r, "app-nav-account");
}
async function openHistory(r: any) {
  await openAccount(r);
  await press(r, "app-nav-history");
}
async function openPayment(r: any) {
  await openAccount(r);
  await press(r, "app-nav-payment");
}
async function login(r: any) {
  await press(r, "auth-channel-email");
  await enter(r, "auth-target", "fixture@example.invalid");
  await press(r, "auth-request-otp");
  await enter(r, "auth-code", "123456");
  await press(r, "auth-verify-otp");
}

describe("Native application composition through production components/SDK and only external fixtures", () => {
  it("retries a stalled saved-session account read at 15 seconds and ignores its late result", async () => {
    vi.useFakeTimers();
    try {
      const first = deferred();
      let reads = 0;
      const f = fixture(async (url) => {
        if (!url.endsWith("/me") || ++reads !== 1) return undefined;
        await first.promise;
        return success({
          account: { ...f.state.account, displayName: "舊名稱" },
        });
      });
      const { r, runtime } = await mount(f, { mode: "configured" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(14_999);
      });
      expect(reads).toBe(1);
      expect(present(r, "app-restoring")).toBe(true);
      expect(present(r, "app-retry-start")).toBe(false);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(present(r, "app-start-error")).toBe(true);
      expect(present(r, "app-restoring")).toBe(false);
      expect(present(r, "app-retry-start")).toBe(true);
      expect(f.stored()).toEqual(PAIR);
      await press(r, "app-retry-start");
      const retry = f.calls.filter((call) => call.url.endsWith("/me"))[1];
      expect(retry?.options?.headers?.Authorization).toBe(
        `Bearer ${PAIR.accessToken}`,
      );
      expect(present(r, "booking-reservation-only")).toBe(true);
      expect(runtime.getSnapshot().account?.displayName).toBe("示意甲");
      const version = runtime.getSnapshot().identityVersion;
      await act(async () => {
        first.resolve();
        await flush();
      });
      expect(runtime.getSnapshot().identityVersion).toBe(version);
      expect(runtime.getSnapshot().account?.displayName).toBe("示意甲");
      expect(present(r, "booking-reservation-only")).toBe(true);
      expect(f.store.clear).not.toHaveBeenCalled();
      expect(f.stored()).toEqual(PAIR);
    } finally {
      vi.useRealTimers();
    }
  });
  it("restores once, navigates home/history/P5/payment/account, signs out then replaces clients for the next account", async () => {
    const f = fixture();
    const { r, runtime } = await mount(f);
    const firstClient = runtime.passenger;
    expect(present(r, "booking-reservation-only")).toBe(true);
    expect(present(r, "app-nav-history")).toBe(false);
    expect(present(r, "app-nav-payment")).toBe(false);
    expect(f.store.read).toHaveBeenCalledTimes(1);
    await openHistory(r);
    await press(r, "app-nav-account");
    await press(r, "app-nav-home");
    expect(present(r, "booking-reservation-only")).toBe(true);
    await openHistory(r);
    await press(r, "history-open-one");
    expect(present(r, "native-p5-screen")).toBe(true);
    expect(present(r, "app-events-skipped")).toBe(true);
    await openPayment(r);
    expect(present(r, "payment-method-card-A")).toBe(true);
    await openAccount(r);
    await press(r, "account-logout");
    expect(present(r, "app-login")).toBe(true);
    expect(f.stored()).toBeNull();
    const logout = f.calls.find((call) => call.url.endsWith("/auth/logout"));
    expect(JSON.parse(logout?.options?.body ?? "{}")).toEqual({
      refreshToken: PAIR.refreshToken,
    });
    f.state.account = {
      ...f.state.account,
      drtsPassengerId: "fixture-B",
      displayName: "示意乙",
    };
    f.state.loginPair = {
      accessToken: "fixture-access-B",
      refreshToken: "fixture-refresh-B",
    };
    await login(r);
    expect(runtime.getSnapshot().account?.displayName).toBe("示意乙");
    expect(runtime.passenger).not.toBe(firstClient);
    await openHistory(r);
    expect(f.calls.at(-1)?.options?.headers?.Authorization).toBe(
      "Bearer fixture-access-B",
    );
    expect(present(r, "app-demo-banner")).toBe(true);
  });
  it("awaits cold-login token persistence before me/home, edits account then deletes with local cleanup and login routing", async () => {
    const f = fixture(undefined, null);
    const started = deferred();
    const release = deferred();
    f.store.write.mockImplementationOnce(async (pair) => {
      started.resolve();
      await release.promise;
      f.persist(pair);
    });
    const { r } = await mount(f);
    await press(r, "auth-channel-email");
    await enter(r, "auth-target", "fixture@example.invalid");
    await press(r, "auth-request-otp");
    await enter(r, "auth-code", "123456");
    let operation!: Promise<void>;
    await act(async () => {
      operation = r.root
        .findByProps({ testID: "auth-verify-otp" })
        .props.onPress();
      await started.promise;
    });
    expect(f.calls.some((call) => call.url.endsWith("/me"))).toBe(false);
    await act(async () => {
      release.resolve();
      await operation;
      await flush();
    });
    expect(present(r, "booking-reservation-only")).toBe(true);
    await openAccount(r);
    await enter(r, "account-name", "更新名稱");
    await press(r, "account-save");
    expect(r.root.findByProps({ testID: "account-name" }).props.value).toBe(
      "更新名稱",
    );
    await press(r, "account-open-delete");
    await press(r, "account-confirm-delete");
    expect(f.stored()).toBeNull();
    expect(present(r, "app-login")).toBe(true);
    expect(text(r, "app-session-message")).toContain("帳號已刪除");
    expect(
      f.calls.filter((call) => call.options?.method === "DELETE"),
    ).toHaveLength(1);
    expect(f.calls.some((call) => call.url.endsWith("/auth/logout"))).toBe(
      false,
    );
  });
  it("routes rejected refresh to login while a normal session refresh rotates before retrying owned history", async () => {
    let history = 0;
    const f = fixture(async (url) => {
      if (url.includes("/rides?") && ++history === 1)
        return fault(401, "unauthorized");
      if (url.endsWith("/auth/refresh"))
        return success({
          accessToken: "fixture-rotated",
          refreshToken: "fixture-rotated-refresh",
        });
      return undefined;
    });
    const { r } = await mount(f);
    await openHistory(r);
    expect(present(r, "history-row-one")).toBe(true);
    expect(f.stored()?.accessToken).toBe("fixture-rotated");
    expect(f.calls.at(-1)?.options?.headers?.Authorization).toBe(
      "Bearer fixture-rotated",
    );
    const expired = fixture(async (url) =>
      url.endsWith("/me")
        ? fault(401, "unauthorized")
        : url.endsWith("/auth/refresh")
          ? fault(400, "invalid_grant")
          : undefined,
    );
    const second = await mount(expired);
    expect(present(second.r, "app-login")).toBe(true);
    expect(expired.stored()).toBeNull();
    expect(text(second.r, "app-session-message")).toContain("登入已失效");
  });
  it("keeps a live account on a protected403 and retries original screen behavior without refresh/logout", async () => {
    const f = fixture(async (url) =>
      url.includes("/rides?") ? fault(403, "forbidden") : undefined,
    );
    const { r, runtime } = await mount(f);
    await openHistory(r);
    expect(present(r, "history-error")).toBe(true);
    expect(runtime.getSnapshot().phase).toBe("active");
    expect(f.stored()).toEqual(PAIR);
    expect(
      f.calls.some(
        (call) =>
          call.url.endsWith("/auth/refresh") ||
          call.url.endsWith("/auth/logout"),
      ),
    ).toBe(false);
  });
  it("applies an actual incremental stream frame to terminal P5, then closes XHR/listeners on navigation", async () => {
    const f = fixture();
    const requests: StreamRequest[] = [];
    const listeners = new Set<(state: string) => void>();
    const events = {
      createRequest() {
        expect(this).toBe(events);
        const request = new StreamRequest();
        requests.push(request);
        return request;
      },
      appState: {
        currentState: () => "active",
        subscribe: (listener: (state: string) => void) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      },
    };
    const { r } = await mount(f, { events });
    await openHistory(r);
    await press(r, "history-open-one");
    expect(requests[0]?.url).toBe(`${BASE}/api/passenger-app/rides/one/events`);
    expect(requests[0]?.headers.Authorization).toBe(
      `Bearer ${PAIR.accessToken}`,
    );
    await act(async () => {
      requests[0]!.event(ride("one", "cancelled"), 2);
      await flush();
    });
    expect(present(r, "native-cancelled-card")).toBe(true);
    expect(present(r, "native-cancel-ride")).toBe(false);
    await openAccount(r);
    expect(requests[0]?.aborted).toBe(1);
    expect(listeners.size).toBe(0);
    await press(r, "account-logout");
    expect(present(r, "app-login")).toBe(true);
  });
  it("joins true authority/authorized download metadata and writes actual binary-port bytes before opening a local file", async () => {
    const f = fixture();
    f.state.views = [withReceipt()];
    const binary: BinaryRequest[] = [];
    const files = {
      write: vi.fn(async () => "file:///demo-receipt.html"),
      remove: vi.fn(async () => {}),
      open: vi.fn(async () => {}),
    };
    const receipts = {
      createRequest() {
        expect(this).toBe(receipts);
        const xhr = new BinaryRequest();
        binary.push(xhr);
        return xhr;
      },
      files,
    };
    const { r } = await mount(f, { receipts });
    await openHistory(r);
    await press(r, "history-open-one");
    expect(present(r, "native-download-html")).toBe(true);
    expect(present(r, "native-download-pdf")).toBe(false);
    await press(r, "native-download-html");
    expect(binary[0]?.url).toBe(
      `${BASE}/api/passenger-app/rides/one/receipt/artifacts/html`,
    );
    expect(binary[0]?.headers.Authorization).toBe(`Bearer ${PAIR.accessToken}`);
    expect(files.write).toHaveBeenCalledWith({
      fileName: "demo-receipt.html",
      contentType: "text/html",
      bytes: new Uint8Array([60, 104, 116, 109, 108, 62]),
    });
    expect(files.open).toHaveBeenCalledExactlyOnceWith(
      "file:///demo-receipt.html",
      "text/html",
    );
  });
  it("keeps a newly selected payment screen when an older owned-detail request finishes", async () => {
    const gate = deferred();
    const f = fixture(async (url) => {
      if (url.endsWith("/rides/one")) await gate.promise;
      return undefined;
    });
    const { r } = await mount(f);
    await openHistory(r);
    let opening!: Promise<void>;
    await act(async () => {
      opening = r.root
        .findByProps({ testID: "history-open-one" })
        .props.onPress();
      await flush();
    });
    await openPayment(r);
    await act(async () => {
      gate.resolve();
      await opening;
      await flush();
    });
    expect(present(r, "payment-method-card-A")).toBe(true);
    expect(present(r, "app-ride")).toBe(false);
  });
  it("does not subscribe an older receipt view after another owned ride has been opened", async () => {
    const gate = deferred();
    const f = fixture(async (url) => {
      if (url.endsWith("/rides/one/receipt/downloads")) await gate.promise;
      return undefined;
    });
    f.state.views = [withReceipt("one"), ride("two")];
    const requests: StreamRequest[] = [];
    const { r } = await mount(f, {
      events: {
        createRequest: () => {
          const request = new StreamRequest();
          requests.push(request);
          return request;
        },
        appState: { currentState: () => "active", subscribe: () => () => {} },
      },
    });
    await openHistory(r);
    let opening!: Promise<void>;
    await act(async () => {
      opening = r.root
        .findByProps({ testID: "history-open-one" })
        .props.onPress();
      await flush();
    });
    await openHistory(r);
    await press(r, "history-open-two");
    await act(async () => {
      gate.resolve();
      await opening;
      await flush();
    });
    expect(requests.map((xhr) => xhr.url)).toEqual([
      `${BASE}/api/passenger-app/rides/two/events`,
    ]);
  });
  it("creates through real selected-address booking SDK and opens the created P5, then submits its existing lost-item command", async () => {
    const f = fixture();
    const { r } = await mount(f);
    for (const [field, query, id] of [
      ["origin", "Pickup", "pick"],
      ["destination", "Dropoff", "drop"],
    ] as const) {
      await enter(r, `booking-${field}-query`, query);
      await press(r, `booking-${field}-search`);
      await press(r, `booking-${field}-candidate-${id}`);
    }
    await applyFixtureBookingTime(r, "2099-10-11T12:00");
    await press(r, "booking-quote");
    await press(r, "booking-confirm-checkbox");
    await press(r, "booking-submit");
    expect(present(r, "app-ride")).toBe(true);
    const created = f.calls.filter(
      (call) => call.url.endsWith("/rides") && call.options?.method === "POST",
    );
    expect(created).toHaveLength(1);
    expect(created[0]?.options?.headers?.["x-request-id"]).toBe(
      "fixture-request-1",
    );
    expect(JSON.parse(created[0]?.options?.body ?? "{}").fareSnapshotId).toBe(
      "fixture-quote",
    );
    await press(r, "native-open-lost-item");
    await enter(r, "app-support-content", "示意申報內容");
    const submitButton = () =>
      r.root.findByProps({ testID: "app-support-submit" });
    expect(
      r.root.findByProps({ testID: "app-lost-item" }).props.accessibilityLabel,
    ).toContain("必填");
    expect(submitButton().props.disabled).toBe(true);
    await enter(r, "app-lost-item", "   ");
    await press(r, "app-support-submit");
    expect(f.calls.some((call) => call.url.endsWith("/complaints"))).toBe(
      false,
    );
    for (const category of ["service", "fare", "other"]) {
      await press(r, `app-support-category-${category}`);
      expect(submitButton().props.disabled).toBe(false);
    }
    await press(r, "app-support-category-lost_item");
    expect(submitButton().props.disabled).toBe(true);
    await enter(r, "app-lost-item", "示意雨傘");
    expect(submitButton().props.disabled).toBe(false);
    await act(() =>
      r.root
        .findByProps({ testID: "app-support-consent" })
        .props.onValueChange(true),
    );
    await press(r, "app-support-submit");
    const complaint = f.calls.find((call) =>
      call.url.endsWith("/rides/created/complaints"),
    );
    expect(JSON.parse(complaint?.options?.body ?? "{}")).toEqual({
      rideId: "created",
      category: "lost_item",
      lostItemDescription: "示意雨傘",
      content: "示意申報內容",
      contactConsent: true,
    });
    expect(complaint?.options?.headers?.["idempotency-key"]).toBe(
      "fixture-request-1",
    );
    expect(text(r, "app-support-success")).toContain("fixture-case");
  });
  it("keeps the newer completed same-order manual refresh when an older read returns late without events", async () => {
    const releaseOlder = deferred();
    let manualReads = false;
    let readCount = 0;
    const f = fixture(async (url) => {
      if (!manualReads || !url.endsWith("/rides/one")) return undefined;
      const read = ++readCount;
      if (read === 1) {
        const captured = ride("one", "on_trip");
        await releaseOlder.promise;
        return success({ ride: captured });
      }
      if (read === 2) return success({ ride: ride("one", "completed") });
      throw new Error("Unexpected extra manual ride read");
    });
    f.state.views = [ride("one", "on_trip")];
    const { r, runtime } = await mount(f);
    await openHistory(r);
    await press(r, "history-open-one");
    expect(present(r, "app-events-skipped")).toBe(true);
    expect(runtime.getSnapshot().ride?.order.status).toBe("on_trip");

    manualReads = true;
    let older!: Promise<void>;
    await act(async () => {
      older = r.root
        .findByProps({ testID: "app-refresh-ride" })
        .props.onPress();
      await flush();
    });
    expect(readCount).toBe(1);
    await press(r, "app-refresh-ride");
    expect(runtime.getSnapshot().ride?.order.status).toBe("completed");
    expect(runtime.getSnapshot().presentation?.fixture.screenId).toBe("P5-08");

    await act(async () => {
      releaseOlder.resolve();
      await older;
      await flush();
    });
    expect(readCount).toBe(2);
    expect(runtime.getSnapshot().route).toEqual({
      kind: "ride",
      orderId: "one",
    });
    expect(runtime.getSnapshot().ride?.order.status).toBe("completed");
    expect(runtime.getSnapshot().presentation?.fixture.screenId).toBe("P5-08");
  });
  it("keeps captured payment authority when a manual read returns after receipt setup hands over to streaming", async () => {
    const releaseMetadata = deferred();
    const releaseManual = deferred();
    let manualReads = false;
    let readCount = 0;
    const initial = withReceipt();
    initial.payment = {
      status: "authorized",
      amount: { currency: "TWD", amountMinor: 20000 },
    };
    const captured: PassengerRideAuthorityView = {
      ...initial,
      payment: {
        status: "captured",
        amount: { currency: "TWD", amountMinor: 20000 },
      },
    };
    const f = fixture(async (url) => {
      if (url.endsWith("/rides/one/receipt/downloads")) {
        await releaseMetadata.promise;
        return undefined;
      }
      if (manualReads && url.endsWith("/rides/one") && ++readCount === 1) {
        const snapshot = structuredClone(initial);
        await releaseManual.promise;
        return success({ ride: snapshot });
      }
      return undefined;
    });
    f.state.views = [initial];
    const requests: StreamRequest[] = [];
    const { r, runtime } = await mount(f, {
      events: {
        createRequest: () => {
          const request = new StreamRequest();
          requests.push(request);
          return request;
        },
        appState: { currentState: () => "active", subscribe: () => () => {} },
      },
    });
    await openHistory(r);
    let opening!: Promise<void>;
    await act(async () => {
      opening = r.root
        .findByProps({ testID: "history-open-one" })
        .props.onPress();
      await flush();
    });
    expect(requests).toHaveLength(0);
    expect(runtime.getSnapshot().ride?.payment?.status).toBe("authorized");
    manualReads = true;
    let older!: Promise<void>;
    await act(async () => {
      older = r.root
        .findByProps({ testID: "app-refresh-ride" })
        .props.onPress();
      await flush();
    });
    expect(readCount).toBe(1);
    await act(async () => {
      f.state.views = [captured];
      releaseMetadata.resolve();
      await opening;
      await flush();
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(`${BASE}/api/passenger-app/rides/one/events`);
    await act(async () => {
      const request = requests[0]!;
      request.readyState = 3;
      request.status = 200;
      request.responseText += `event: receipt_ready\ndata: ${JSON.stringify(
        snake({
          eventId: "captured-after-manual-read",
          eventType: "receipt_ready",
          eventVersion: 2,
          assignmentVersion: null,
          orderId: "one",
          occurredAt: "2026-10-14T16:20:00Z",
          data: captured,
        }),
      )}\n\n`;
      request.onprogress?.();
      await flush();
    });
    expect(runtime.getSnapshot().ride?.payment?.status).toBe("captured");
    expect(runtime.getSnapshot().presentation?.fixture.payment?.label).toBe(
      "付款完成",
    );
    await act(async () => {
      releaseManual.resolve();
      await older;
      await flush();
    });
    expect(runtime.getSnapshot().route).toEqual({
      kind: "ride",
      orderId: "one",
    });
    expect(runtime.getSnapshot().ride?.order.status).toBe("completed");
    expect(runtime.getSnapshot().ride?.payment?.status).toBe("captured");
    expect(runtime.getSnapshot().presentation?.fixture.payment?.label).toBe(
      "付款完成",
    );
    expect(requests[0]?.aborted).toBe(0);
  });
  it("shows login retry prompt when local session clear fails after leaving the account screen during deletion and retries without resending DELETE", async () => {
    const deleteStarted = deferred();
    const deleteGate = deferred();
    const f = fixture(async (url, options) => {
      if (url.endsWith("/me") && options?.method === "DELETE") {
        deleteStarted.resolve();
        await deleteGate.promise;
        return success({ success: true });
      }
      return undefined;
    });
    f.store.clear.mockRejectedValueOnce(new Error("storage-unavailable"));
    const { r, runtime } = await mount(f);
    await openAccount(r);
    await press(r, "account-open-delete");
    let deletePress!: Promise<void>;
    await act(async () => {
      deletePress = r.root
        .findByProps({ testID: "account-confirm-delete" })
        .props.onPress();
      await deleteStarted.promise;
    });
    await press(r, "app-nav-history");
    await act(async () => {
      deleteGate.resolve();
      await deletePress;
      await flush();
    });
    expect(runtime.getSnapshot().phase).toBe("signed_out");
    expect(present(r, "app-login")).toBe(true);
    expect(present(r, "app-local-cleanup-pending")).toBe(true);
    expect(text(r, "app-local-cleanup-message")).toContain("帳號已刪除");
    expect(text(r, "app-local-cleanup-message")).toContain("尚未清除");
    expect(present(r, "app-retry-local-cleanup")).toBe(true);
    expect(f.stored()).toEqual(PAIR);
    await press(r, "app-retry-local-cleanup");
    expect(
      f.calls.filter((call) => call.options?.method === "DELETE"),
    ).toHaveLength(1);
    expect(f.store.clear).toHaveBeenCalledTimes(2);
    expect(f.stored()).toBeNull();
    expect(present(r, "app-retry-local-cleanup")).toBe(false);
    expect(text(r, "app-session-message")).toContain(
      "帳號已刪除，本機登入資料已清除",
    );
  });
  it("preserves Account B session, push registration and screen state when Account A's delayed deletion completes after Account B signs in", async () => {
    const deleteStarted = deferred();
    const deleteGate = deferred();
    let ridesUnauthorized = false;
    let refreshInvalidGrant = false;
    const push = notificationPorts();
    const pairB = {
      accessToken: "fixture-access-B",
      refreshToken: "fixture-refresh-B",
    };
    const f = fixture(async (url, options) => {
      if (url.endsWith("/push-devices") && options?.method === "POST")
        return success({
          deviceId:
            options.headers?.Authorization === `Bearer ${pairB.accessToken}`
              ? "fixture-device-B"
              : "fixture-device-A",
        });
      if (url.includes("/push-devices/") && options?.method === "DELETE")
        return success({ success: false });
      if (url.endsWith("/me") && options?.method === "DELETE") {
        deleteStarted.resolve();
        await deleteGate.promise;
        return success({ success: true });
      }
      if (url.includes("/rides?") && ridesUnauthorized)
        return fault(401, "unauthorized");
      if (url.endsWith("/auth/refresh") && refreshInvalidGrant)
        return fault(401, "invalid_grant");
      return undefined;
    });
    const { r, runtime } = await mount(f, { notifications: push.ports });
    await openAccount(r);
    await press(r, "app-enable-notifications");
    expect(push.registration()).toMatchObject({
      deviceId: "fixture-device-A",
      accountId: "fixture-A",
    });

    ridesUnauthorized = true;
    refreshInvalidGrant = true;
    await press(r, "account-open-delete");
    let deletePress!: Promise<void>;
    await act(async () => {
      deletePress = r.root
        .findByProps({ testID: "account-confirm-delete" })
        .props.onPress();
      await deleteStarted.promise;
    });

    // Leave account screen -> 401 signs out Account A.
    await press(r, "app-nav-history");
    expect(runtime.getSnapshot().phase).toBe("signed_out");

    // Sign in as Account B before Account A's DELETE response arrives.
    ridesUnauthorized = false;
    refreshInvalidGrant = false;
    f.state.account = {
      ...f.state.account,
      drtsPassengerId: "fixture-B",
      displayName: "示意乙",
    };
    f.state.loginPair = pairB;
    await login(r);
    expect(runtime.getSnapshot().phase).toBe("active");
    expect(runtime.getSnapshot().account?.drtsPassengerId).toBe("fixture-B");
    expect(f.stored()).toEqual(pairB);
    // Simulate Account B's own push registration being persisted.
    await push.ports.store.write({
      deviceId: "fixture-device-B",
      accountId: "fixture-B",
      appId: push.ports.appId,
    });

    // Release Account A's delayed DELETE /me response.
    await act(async () => {
      deleteGate.resolve();
      await deletePress;
      await flush();
    });

    expect(runtime.getSnapshot().phase).toBe("active");
    expect(runtime.getSnapshot().account?.drtsPassengerId).toBe("fixture-B");
    expect(present(r, "app-login")).toBe(false);
    expect(f.stored()).toEqual(pairB);
    expect(push.registration()).toEqual({
      deviceId: "fixture-device-B",
      accountId: "fixture-B",
      appId: push.ports.appId,
    });
  });
  it.each([
    ["HTTP 409", () => fault(409, "pending_payment_block")],
    ["unconfirmed success:false", () => success({ success: false })],
  ] as const)(
    "preserves account, tokens, push and active state when deletion returns %s",
    async (_label, deleteResponse) => {
      const push = notificationPorts();
      const f = fixture(async (url, options) => {
        if (url.endsWith("/push-devices") && options?.method === "POST")
          return success({ deviceId: "fixture-device-A" });
        if (url.includes("/push-devices/") && options?.method === "DELETE")
          return success({ success: false });
        if (url.endsWith("/me") && options?.method === "DELETE")
          return deleteResponse();
        return undefined;
      });
      const { r, runtime } = await mount(f, { notifications: push.ports });
      await openAccount(r);
      await press(r, "app-enable-notifications");
      await press(r, "account-open-delete");
      await press(r, "account-confirm-delete");
      expect(present(r, "account-error")).toBe(true);
      expect(runtime.getSnapshot().phase).toBe("active");
      expect(f.stored()).toEqual(PAIR);
      expect(f.store.clear).not.toHaveBeenCalled();
      expect(push.registration()).toMatchObject({
        deviceId: "fixture-device-A",
        accountId: "fixture-A",
      });
    },
  );
  it("refreshes the same-session token on 401 during DELETE /me and clears the rotated pair", async () => {
    let deleteAttempts = 0;
    const rotated = {
      accessToken: "fixture-rotated-access",
      refreshToken: "fixture-rotated-refresh",
    };
    const f = fixture(async (url, options) => {
      if (url.endsWith("/auth/refresh")) {
        return success(rotated);
      }
      if (url.endsWith("/me") && options?.method === "DELETE") {
        deleteAttempts += 1;
        if (deleteAttempts === 1) return fault(401, "unauthorized");
        expect(options.headers?.Authorization).toBe(
          `Bearer ${rotated.accessToken}`,
        );
        return success({ success: true });
      }
      return undefined;
    });
    const { r, runtime } = await mount(f);
    await openAccount(r);
    await press(r, "account-open-delete");
    await press(r, "account-confirm-delete");
    expect(deleteAttempts).toBe(2);
    expect(f.stored()).toBeNull();
    expect(runtime.getSnapshot().phase).toBe("signed_out");
    expect(text(r, "app-session-message")).toContain("帳號已刪除");
  });
  it("shows login retry prompt on sessionUnavailable clear failure and clears pending state on retry or new login", async () => {
    const f = fixture();
    f.store.clear.mockRejectedValueOnce(new Error("storage-unavailable"));
    const { r, runtime } = await mount(f);
    await act(async () => {
      await runtime.sessionUnavailable();
      await flush();
    });
    expect(runtime.getSnapshot().phase).toBe("signed_out");
    expect(present(r, "app-local-cleanup-pending")).toBe(true);
    expect(present(r, "app-retry-local-cleanup")).toBe(true);
    expect(f.stored()).toEqual(PAIR);
    await press(r, "app-retry-local-cleanup");
    expect(present(r, "app-retry-local-cleanup")).toBe(false);
    expect(f.stored()).toBeNull();
    expect(text(r, "app-session-message")).toContain("登入已失效");

    // Signing in as Account B while localCleanupPending is true clears pending state cleanly.
    const f2 = fixture();
    f2.store.clear.mockRejectedValueOnce(new Error("storage-unavailable"));
    const second = await mount(f2);
    await act(async () => {
      await second.runtime.sessionUnavailable();
      await flush();
    });
    expect(present(second.r, "app-retry-local-cleanup")).toBe(true);
    f2.state.account = {
      ...f2.state.account,
      drtsPassengerId: "fixture-B",
      displayName: "示意乙",
    };
    f2.state.loginPair = {
      accessToken: "fixture-access-B",
      refreshToken: "fixture-refresh-B",
    };
    await login(second.r);
    expect(second.runtime.getSnapshot().phase).toBe("active");
    expect(second.runtime.getSnapshot().localCleanupPending).toBe(false);
    expect(second.runtime.getSnapshot().account?.drtsPassengerId).toBe(
      "fixture-B",
    );
    expect(f2.stored()).toEqual(f2.state.loginPair);
  });
  it("clears the stored session on restart after deletion cleanup failed and backend rejects the deleted session", async () => {
    let deleted = false;
    const f = fixture(async (url, options) => {
      if (url.endsWith("/me") && options?.method === "DELETE") {
        deleted = true;
        return success({ success: true });
      }
      if (deleted && url.endsWith("/me")) return fault(401, "unauthorized");
      if (deleted && url.endsWith("/auth/refresh"))
        return fault(401, "invalid_grant");
      return undefined;
    });
    f.store.clear.mockRejectedValueOnce(new Error("storage-unavailable"));
    const first = await mount(f);
    await openAccount(first.r);
    await press(first.r, "account-open-delete");
    await press(first.r, "account-confirm-delete");
    expect(first.runtime.getSnapshot().phase).toBe("signed_out");
    expect(present(first.r, "app-retry-local-cleanup")).toBe(true);
    expect(f.stored()).toEqual(PAIR);

    await act(async () => {
      first.r.unmount();
      const index = rendered.indexOf(first.r);
      if (index >= 0) rendered.splice(index, 1);
    });

    const second = await mount(f);
    expect(second.runtime.getSnapshot().phase).toBe("signed_out");
    expect(present(second.r, "app-login")).toBe(true);
    expect(present(second.r, "native-passenger-application")).toBe(false);
    expect(f.stored()).toBeNull();
  });
  it("shows login retry prompt on restart when deletion cleanup failed and store.clear() still fails once", async () => {
    let deleted = false;
    const f = fixture(async (url, options) => {
      if (url.endsWith("/me") && options?.method === "DELETE") {
        deleted = true;
        return success({ success: true });
      }
      if (deleted && url.endsWith("/me")) return fault(401, "unauthorized");
      if (deleted && url.endsWith("/auth/refresh"))
        return fault(401, "invalid_grant");
      return undefined;
    });
    f.store.clear
      .mockRejectedValueOnce(new Error("storage-unavailable-1"))
      .mockRejectedValueOnce(new Error("storage-unavailable-2"))
      .mockRejectedValueOnce(new Error("storage-unavailable-3"));
    const first = await mount(f);
    await openAccount(first.r);
    await press(first.r, "account-open-delete");
    await press(first.r, "account-confirm-delete");
    expect(first.runtime.getSnapshot().phase).toBe("signed_out");
    expect(present(first.r, "app-retry-local-cleanup")).toBe(true);
    expect(f.stored()).toEqual(PAIR);

    await act(async () => {
      first.r.unmount();
      const index = rendered.indexOf(first.r);
      if (index >= 0) rendered.splice(index, 1);
    });

    const second = await mount(f);
    expect(second.runtime.getSnapshot().phase).toBe("signed_out");
    expect(second.runtime.getSnapshot().localCleanupPending).toBe(true);
    expect(present(second.r, "app-login")).toBe(true);
    expect(present(second.r, "app-start-error")).toBe(false);
    expect(present(second.r, "app-local-cleanup-pending")).toBe(true);
    expect(present(second.r, "app-retry-local-cleanup")).toBe(true);
    expect(f.stored()).toEqual(PAIR);

    await press(second.r, "app-retry-local-cleanup");
    expect(second.runtime.getSnapshot().phase).toBe("signed_out");
    expect(second.runtime.getSnapshot().localCleanupPending).toBe(false);
    expect(present(second.r, "app-retry-local-cleanup")).toBe(false);
    expect(f.stored()).toBeNull();
    expect(
      f.calls.filter((call) => call.options?.method === "DELETE"),
    ).toHaveLength(1);
  });
  it("refuses to enter active state on restart when GET /me returns a deleted account status", async () => {
    const f = fixture();
    f.state.account = { ...f.state.account, status: "deleted" };
    const { r, runtime } = await mount(f);
    expect(runtime.getSnapshot().phase).toBe("signed_out");
    expect(present(r, "app-login")).toBe(true);
    expect(present(r, "native-passenger-application")).toBe(false);
    expect(f.stored()).toBeNull();
  });
});
