import React from "react";
import { act, create } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FetchOptions, FetchResponse } from "@drts/passenger-client";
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
import { NativePassengerRuntime } from "../../../lib/native-passenger-runtime";
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const BASE = "https://deletion-navigation.example.invalid";
const PAIR = { accessToken: "fixture-access", refreshToken: "fixture-refresh" };
const rendered: any[] = [];
afterEach(async () => {
  await act(() => {
    for (const r of rendered.splice(0)) r.unmount();
  });
});
function reply(status: number, data: unknown): FetchResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}
const account = {
  drts_passenger_id: "fixture-A",
  display_name: "示意甲",
  contact_phone: "+886900000000",
  contact_phone_verified: false,
  fee_acknowledgement_version: "fixture-fare",
  status: "active",
  created_at: "2026-10-14T00:00:00Z",
};
async function flush() {
  for (let i = 0; i < 40; ++i) await Promise.resolve();
}
function setup(deleteBody: unknown = { success: true }) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let stored: typeof PAIR | null = { ...PAIR };
  let failClear = false;
  const calls: string[] = [];
  const store = {
    read: vi.fn(async () => stored),
    write: vi.fn(async (v: typeof PAIR) => {
      stored = { ...v };
    }),
    clear: vi.fn(async () => {
      if (failClear) throw new Error("fixture clear failure");
      stored = null;
    }),
  };
  const fetchFn = async (url: string, options?: FetchOptions) => {
    if (url.endsWith("/me") && options?.method === "DELETE") {
      calls.push("DELETE");
      await gate;
      return reply(200, { data: deleteBody });
    }
    if (url.endsWith("/me")) return reply(200, { data: { account } });
    if (url.includes("/rides?")) return reply(200, { data: { rides: [] } });
    if (url.endsWith("/payment-methods"))
      return reply(200, { data: { methods: [] } });
    if (url.endsWith("/auth/providers"))
      return reply(200, { data: { providers: ["email"] } });
    if (url.endsWith("/fares") || url.endsWith("/settings"))
      return reply(404, { error: { code: "not_found" } });
    return reply(404, { error: { code: "not_found" } });
  };
  const runtime = new NativePassengerRuntime({
    baseUrl: BASE,
    mode: "demo",
    callbackUri: "drtspassenger://auth/callback",
    fetchFn,
    store,
    browser: { status: "unavailable" },
    paymentFields: { status: "unavailable" },
    paymentBrowser: { status: "unavailable" },
    bookingMap: { status: "unavailable" },
    newRequestId: () => "fixture-request",
    now: () => Date.parse("2026-10-14T16:00:00.000Z"),
  } as any);
  return {
    runtime,
    store,
    calls,
    release: () => release(),
    stored: () => stored,
    failClear: () => (failClear = true),
  };
}
async function mount(runtime: NativePassengerRuntime) {
  let r: any;
  await act(async () => {
    r = create(<NativePassengerApplication runtime={runtime} />);
    await flush();
  });
  rendered.push(r);
  return r;
}
const present = (r: any, id: string) =>
  r.root.findAllByProps({ testID: id }).length > 0;
async function press(r: any, id: string) {
  await act(async () => {
    await r.root.findByProps({ testID: id }).props.onPress();
    await flush();
  });
}
async function startDeletion(r: any) {
  await press(r, "app-nav-account");
  await press(r, "account-open-delete");
  await act(async () => {
    void r.root
      .findByProps({ testID: "account-confirm-delete" })
      .props.onPress();
    await flush();
  });
}
async function finish(release: () => void) {
  await act(async () => {
    release();
    await flush();
  });
}

describe.each([
  ["app-nav-history", "history"],
  ["app-nav-payment", "payment"],
] as const)(
  "leaving the account screen via %s during deletion",
  (nav, route) => {
    it("still signs out after confirmed deletion and local clear", async () => {
      const s = setup();
      const r = await mount(s.runtime);
      const signedOut = vi.spyOn(s.runtime, "signedOut");
      await startDeletion(r);
      await press(r, nav);
      expect(s.runtime.getSnapshot().route.kind).toBe(route);
      await finish(s.release);
      expect(s.calls).toEqual(["DELETE"]);
      expect(s.stored()).toBeNull();
      expect(signedOut).toHaveBeenCalledTimes(1);
      expect(signedOut.mock.calls[0]![0]).toMatchObject({ reason: "deleted" });
      expect(s.runtime.getSnapshot().phase).toBe("signed_out");
      expect(present(r, "app-login")).toBe(true);
      expect(
        r.root.findByProps({ testID: "app-session-message" }).children.join(""),
      ).toContain("帳號已刪除");
    });

    it("does not sign out or clear when the service does not confirm deletion", async () => {
      const s = setup({ success: false });
      const r = await mount(s.runtime);
      const signedOut = vi.spyOn(s.runtime, "signedOut");
      await startDeletion(r);
      await press(r, nav);
      await finish(s.release);
      expect(signedOut).not.toHaveBeenCalled();
      expect(s.store.clear).not.toHaveBeenCalled();
      expect(s.stored()).not.toBeNull();
      expect(s.runtime.getSnapshot().phase).toBe("active");
    });

    it("does not claim sign-out when local clearing fails after leaving", async () => {
      const s = setup();
      s.failClear();
      const r = await mount(s.runtime);
      const signedOut = vi.spyOn(s.runtime, "signedOut");
      await startDeletion(r);
      await press(r, nav);
      await finish(s.release);
      expect(signedOut).not.toHaveBeenCalled();
      expect(s.runtime.getSnapshot().phase).toBe("active");
      expect(present(r, "app-login")).toBe(false);
    });
  },
);

describe("staying on the account screen", () => {
  it("deletes once, clears locally and signs out once", async () => {
    const s = setup();
    const r = await mount(s.runtime);
    const signedOut = vi.spyOn(s.runtime, "signedOut");
    await startDeletion(r);
    await finish(s.release);
    expect(s.calls).toEqual(["DELETE"]);
    expect(signedOut).toHaveBeenCalledTimes(1);
    expect(present(r, "app-login")).toBe(true);
  });
});
