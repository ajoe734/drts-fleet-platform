import React from "react";
import { act, create } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  FetchOptions,
  FetchResponse,
  NativePassengerPushRegistration,
  NativePassengerTokenPair,
} from "@drts/passenger-client";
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
import type { NativePassengerPendingPaymentBind } from "../../../lib/platform/native-passenger-platform-ports";
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const BASE = "https://deletion-navigation.example.invalid";
const PAIR: NativePassengerTokenPair = {
  accessToken: "fixture-access",
  refreshToken: "fixture-refresh",
};
const PAIR_B: NativePassengerTokenPair = {
  accessToken: "fixture-access-B",
  refreshToken: "fixture-refresh-B",
};
const PAIR_C: NativePassengerTokenPair = {
  accessToken: "fixture-access-C",
  refreshToken: "fixture-refresh-C",
};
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
const accountB = {
  drts_passenger_id: "fixture-B",
  display_name: "示意乙",
  contact_phone: "+886900000001",
  contact_phone_verified: false,
  fee_acknowledgement_version: "fixture-fare",
  status: "active",
  created_at: "2026-10-14T01:00:00Z",
};
const accountC = {
  drts_passenger_id: "fixture-C",
  display_name: "示意丙",
  contact_phone: "+886900000002",
  contact_phone_verified: false,
  fee_acknowledgement_version: "fixture-fare",
  status: "active",
  created_at: "2026-10-14T02:00:00Z",
};
async function flush() {
  for (let i = 0; i < 40; ++i) await Promise.resolve();
}
const PUSH_APP_ID = "tw.smarttransport.passenger.fixture";
function setup(
  deleteReply: { status: number; body: unknown } = {
    status: 200,
    body: { data: { success: true } },
  },
  options: {
    withPush?: boolean;
    withPendingBind?: boolean;
    holdBDelete?: boolean;
  } = {},
) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let releaseB!: () => void;
  const gateB = new Promise<void>((resolve) => (releaseB = resolve));
  let stored: NativePassengerTokenPair | null = { ...PAIR };
  let pushRecord: NativePassengerPushRegistration | null = null;
  let pendingBindRecord: NativePassengerPendingPaymentBind | null =
    options.withPendingBind
      ? { passengerId: "fixture-A", beforeIds: ["pm-1"] }
      : null;
  let deviceSeq = 0;
  let unregisterConfirmed = true;
  let failClearRemaining = 0;
  const knobs = {
    expired: false,
    failWrites: 0,
    failAccountBRead: false,
    deleteAuth: [] as string[],
    holdLogout: null as Promise<void> | null,
    verifyPair: PAIR_B,
    bDeleteReply: {
      status: 200,
      body: { data: { success: true } } as unknown,
    },
  };
  const calls: string[] = [];
  const pushRegisters: Array<{
    authorization: string | undefined;
    body: Record<string, unknown>;
  }> = [];
  const pushUnregisters: Array<{
    url: string;
    authorization: string | undefined;
  }> = [];
  const store = {
    read: vi.fn(async () => stored),
    write: vi.fn(async (v: NativePassengerTokenPair) => {
      if (knobs.failWrites > 0) {
        knobs.failWrites -= 1;
        throw new Error("fixture write failure");
      }
      stored = { ...v };
    }),
    clear: vi.fn(async () => {
      if (failClearRemaining > 0) {
        failClearRemaining -= 1;
        throw new Error("fixture clear failure");
      }
      stored = null;
    }),
  };
  const pushStore = {
    read: vi.fn(async () => (pushRecord ? { ...pushRecord } : null)),
    write: vi.fn(async (v: NativePassengerPushRegistration) => {
      pushRecord = { ...v };
    }),
    clear: vi.fn(async () => {
      pushRecord = null;
    }),
  };
  const pendingBindStore = {
    read: vi.fn(async () =>
      pendingBindRecord ? { ...pendingBindRecord } : null,
    ),
    write: vi.fn(async (v: NativePassengerPendingPaymentBind) => {
      pendingBindRecord = { ...v, beforeIds: [...v.beforeIds] };
    }),
    clear: vi.fn(async () => {
      pendingBindRecord = null;
    }),
  };
  const fetchFn = async (url: string, options2?: FetchOptions) => {
    if (url.endsWith("/push-devices") && options2?.method === "POST") {
      const body =
        typeof options2.body === "string"
          ? (JSON.parse(options2.body) as Record<string, unknown>)
          : {};
      pushRegisters.push({
        authorization: options2.headers?.Authorization,
        body,
      });
      return reply(200, {
        data: { deviceId: `fixture-device-${++deviceSeq}` },
      });
    }
    if (url.includes("/push-devices/") && options2?.method === "DELETE") {
      pushUnregisters.push({
        url,
        authorization: options2.headers?.Authorization,
      });
      return reply(200, { data: { success: unregisterConfirmed } });
    }
    if (url.endsWith("/me") && options2?.method === "DELETE") {
      calls.push("DELETE");
      knobs.deleteAuth.push(String(options2.headers?.Authorization));
      if (options2.headers?.Authorization === `Bearer ${PAIR_B.accessToken}`) {
        if (options.holdBDelete) await gateB;
        return reply(knobs.bDeleteReply.status, knobs.bDeleteReply.body);
      }
      await gate;
      return reply(deleteReply.status, deleteReply.body);
    }
    if (url.endsWith("/auth/logout")) {
      if (knobs.holdLogout) await knobs.holdLogout;
      return reply(200, { data: { success: true } });
    }
    if (url.endsWith("/me/identities"))
      return reply(200, { data: { identities: [] } });
    if (url.endsWith("/me")) {
      const auth = options2?.headers?.Authorization;
      if (knobs.failAccountBRead && auth === `Bearer ${PAIR_B.accessToken}`)
        return reply(503, { error: { code: "unavailable" } });
      return reply(200, {
        data: {
          account:
            auth === `Bearer ${PAIR_C.accessToken}`
              ? accountC
              : auth === `Bearer ${PAIR_B.accessToken}`
                ? accountB
                : account,
        },
      });
    }
    if (knobs.expired && url.endsWith("/auth/refresh"))
      return reply(401, { error: { code: "invalid_grant" } });
    if (knobs.expired && url.includes("/rides?"))
      return reply(401, { error: { code: "unauthorized" } });
    if (url.includes("/rides?")) return reply(200, { data: { rides: [] } });
    if (url.endsWith("/payment-methods"))
      return reply(200, { data: { methods: [] } });
    if (url.endsWith("/auth/providers"))
      return reply(200, { data: { providers: ["email"] } });
    if (url.endsWith("/auth/otp/request"))
      return reply(200, {
        data: {
          success: true,
          challenge: "fixture-challenge-B",
          message: "示意訊息",
        },
      });
    if (url.endsWith("/auth/otp/verify"))
      return reply(200, {
        data: {
          result: "logged_in",
          access_token: knobs.verifyPair.accessToken,
          refresh_token: knobs.verifyPair.refreshToken,
        },
      });
    if (url.endsWith("/fares") || url.endsWith("/settings"))
      return reply(404, { error: { code: "not_found" } });
    return reply(404, { error: { code: "not_found" } });
  };
  const createRuntime = () =>
    new NativePassengerRuntime({
      baseUrl: BASE,
      mode: "demo",
      callbackUri: "drtspassenger://auth/callback",
      fetchFn,
      store,
      browser: { status: "unavailable" },
      paymentFields: { status: "unavailable" },
      paymentBrowser: { status: "unavailable" },
      bookingMap: { status: "unavailable" },
      ...(options.withPendingBind
        ? { pendingPaymentBindStore: pendingBindStore }
        : {}),
      ...(options.withPush
        ? {
            notifications: {
              status: "ready" as const,
              enabled: true,
              platform: "ios" as const,
              appId: PUSH_APP_ID,
              appVersion: "1.0.0",
              notificationConsentVersion: "2026-10-14",
              fcm: {
                status: "available" as const,
                getToken: async () => ({
                  provider: "fcm_v1" as const,
                  token: "fixture-fcm-token-1",
                }),
                onTokenChanged: () => () => {},
              },
              permission: {
                getStatus: async () => "granted" as const,
                request: async () => "granted" as const,
                subscribe: () => () => {},
              },
              clicks: {
                subscribe: () => () => {},
              },
              store: pushStore,
            },
          }
        : {}),
      newRequestId: () => "fixture-request",
      now: () => Date.parse("2026-10-14T16:00:00.000Z"),
    });
  const runtime = createRuntime();
  return {
    knobs,
    runtime,
    createRuntime,
    store,
    pushStore,
    pendingBindStore,
    calls,
    pushRegisters,
    pushUnregisters,
    release: () => release(),
    releaseB: () => releaseB(),
    stored: () => stored,
    pushStored: () => (pushRecord ? { ...pushRecord } : null),
    pendingBindStored: () =>
      pendingBindRecord ? { ...pendingBindRecord } : null,
    setUnregisterConfirmed: (value: boolean) => {
      unregisterConfirmed = value;
    },
    failClear: () => {
      failClearRemaining = Number.POSITIVE_INFINITY;
    },
    failClearOnce: () => {
      failClearRemaining = 1;
    },
  };
}
async function unmountApp(r: any) {
  await act(() => {
    r.unmount();
  });
  const index = rendered.indexOf(r);
  if (index >= 0) rendered.splice(index, 1);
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
const text = (r: any, id: string) =>
  r.root.findByProps({ testID: id }).children.join("");
async function enter(r: any, id: string, value: string) {
  await act(() => {
    r.root.findByProps({ testID: id }).props.onChangeText(value);
  });
}
async function press(r: any, id: string) {
  await act(async () => {
    await r.root.findByProps({ testID: id }).props.onPress();
    await flush();
  });
}
async function loginAsAccountB(r: any) {
  await press(r, "auth-channel-email");
  await enter(r, "auth-target", "member-b@example.invalid");
  await press(r, "auth-request-otp");
  await enter(r, "auth-code", "123456");
  await press(r, "auth-verify-otp");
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
      expect(signedOut.mock.calls[0]![0]).toMatchObject({
        reason: "deleted",
        message: expect.stringContaining("帳號已刪除"),
      });
      expect(s.runtime.getSnapshot().phase).toBe("signed_out");
      expect(present(r, "app-login")).toBe(true);
      expect(
        r.root.findByProps({ testID: "app-session-message" }).children.join(""),
      ).toContain("帳號已刪除");
    });

    it("does not sign out or clear when the service rejects deletion with HTTP 409", async () => {
      const s = setup({
        status: 409,
        body: {
          error: {
            code: "pending_payment_block",
            message: "尚有未結清款項，請處理後再刪除帳號。",
          },
        },
      });
      const r = await mount(s.runtime);
      const signedOut = vi.spyOn(s.runtime, "signedOut");
      await startDeletion(r);
      await press(r, nav);
      await finish(s.release);
      expect(signedOut).not.toHaveBeenCalled();
      expect(s.store.clear).not.toHaveBeenCalled();
      expect(s.stored()).toEqual(PAIR);
      expect(s.runtime.getSnapshot().phase).toBe("active");
    });

    it("does not sign out or clear when the service does not confirm deletion", async () => {
      const s = setup({ status: 200, body: { data: { success: false } } });
      const r = await mount(s.runtime);
      const signedOut = vi.spyOn(s.runtime, "signedOut");
      await startDeletion(r);
      await press(r, nav);
      await finish(s.release);
      expect(signedOut).not.toHaveBeenCalled();
      expect(s.store.clear).not.toHaveBeenCalled();
      expect(s.stored()).toEqual(PAIR);
      expect(s.runtime.getSnapshot().phase).toBe("active");
    });

    it("moves to login with retry prompt when local clearing fails after leaving", async () => {
      const s = setup();
      s.failClear();
      const r = await mount(s.runtime);
      await startDeletion(r);
      await press(r, nav);
      await finish(s.release);
      expect(s.calls).toEqual(["DELETE"]);
      expect(s.stored()).toEqual(PAIR);
      expect(s.runtime.getSnapshot().phase).toBe("signed_out");
      expect(s.runtime.getSnapshot().localCleanupPending).toBe(true);
      expect(present(r, "app-login")).toBe(true);
      expect(present(r, "native-passenger-application")).toBe(false);
      expect(present(r, "app-nav-account")).toBe(false);
      expect(present(r, nav)).toBe(false);
      expect(present(r, "app-local-cleanup-pending")).toBe(true);
      expect(text(r, "app-local-cleanup-message")).toContain("帳號已刪除");
      expect(text(r, "app-local-cleanup-message")).toContain("尚未清除");
      expect(present(r, "app-retry-local-cleanup")).toBe(true);
    });

    it("clears unconfirmed push registration after deletion while off-screen so a new account registers push after restart", async () => {
      const s = setup(undefined, { withPush: true });
      const r = await mount(s.runtime);
      expect(s.pushRegisters).toHaveLength(1);
      expect(s.pushRegisters[0]?.authorization).toBe(
        `Bearer ${PAIR.accessToken}`,
      );
      expect(s.pushStored()).toEqual({
        deviceId: "fixture-device-1",
        accountId: "fixture-A",
        appId: PUSH_APP_ID,
      });

      s.setUnregisterConfirmed(false);
      const signedOut = vi.spyOn(s.runtime, "signedOut");
      await startDeletion(r);
      expect(s.pushUnregisters).toHaveLength(1);
      expect(s.pushStored()?.accountId).toBe("fixture-A");

      await press(r, nav);
      expect(s.runtime.getSnapshot().route.kind).toBe(route);
      await finish(s.release);

      expect(s.calls).toEqual(["DELETE"]);
      expect(s.stored()).toBeNull();
      expect(signedOut).toHaveBeenCalledTimes(1);
      expect(signedOut.mock.calls[0]![0]).toMatchObject({
        reason: "deleted",
        message: expect.stringContaining("帳號已刪除"),
      });
      expect(signedOut.mock.calls[0]![0].message).toContain(
        "推播裝置註銷尚未確認",
      );
      expect(s.runtime.getSnapshot().phase).toBe("signed_out");
      expect(present(r, "app-login")).toBe(true);
      expect(s.pushStored()).toBeNull();

      await unmountApp(r);
      const restartedRuntime = s.createRuntime();
      const r2 = await mount(restartedRuntime);
      expect(restartedRuntime.getSnapshot().phase).toBe("signed_out");
      expect(present(r2, "app-login")).toBe(true);

      await loginAsAccountB(r2);
      await act(async () => {
        await flush();
      });

      expect(restartedRuntime.getSnapshot().phase).toBe("active");
      expect(restartedRuntime.getSnapshot().account?.drtsPassengerId).toBe(
        "fixture-B",
      );
      expect(s.pushRegisters).toHaveLength(2);
      expect(s.pushRegisters[1]?.authorization).toBe(
        `Bearer ${PAIR_B.accessToken}`,
      );
      expect(s.pushRegisters[1]?.body.previousDeviceId).toBeUndefined();
      expect(s.pushStored()).toEqual({
        deviceId: "fixture-device-2",
        accountId: "fixture-B",
        appId: PUSH_APP_ID,
      });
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
    expect(signedOut.mock.calls[0]![0]).toMatchObject({ reason: "deleted" });
    expect(present(r, "app-login")).toBe(true);
  });

  it("retries local storage cleanup after acknowledged deletion without deleting twice", async () => {
    const s = setup(undefined, { withPush: true });
    s.setUnregisterConfirmed(false);
    s.failClearOnce();
    const r = await mount(s.runtime);
    expect(s.pushStored()).toEqual({
      deviceId: "fixture-device-1",
      accountId: "fixture-A",
      appId: PUSH_APP_ID,
    });
    await startDeletion(r);
    await finish(s.release);
    expect(s.calls).toEqual(["DELETE"]);
    expect(s.runtime.getSnapshot().phase).toBe("signed_out");
    expect(s.runtime.getSnapshot().localCleanupPending).toBe(true);
    expect(present(r, "app-login")).toBe(true);
    expect(present(r, "native-passenger-application")).toBe(false);
    expect(present(r, "app-local-cleanup-pending")).toBe(true);
    expect(text(r, "app-local-cleanup-message")).toContain("帳號已刪除");
    expect(text(r, "app-local-cleanup-message")).toContain("尚未清除");
    expect(present(r, "app-retry-local-cleanup")).toBe(true);
    expect(s.stored()).toEqual(PAIR);
    await press(r, "app-retry-local-cleanup");
    expect(s.calls).toEqual(["DELETE"]);
    expect(s.store.clear).toHaveBeenCalledTimes(2);
    expect(s.stored()).toBeNull();
    expect(s.pushStored()).toBeNull();
    expect(s.runtime.getSnapshot().phase).toBe("signed_out");
    expect(s.runtime.getSnapshot().localCleanupPending).toBe(false);
    expect(present(r, "app-login")).toBe(true);
    expect(present(r, "app-local-cleanup-pending")).toBe(false);
    expect(present(r, "app-local-cleanup-message")).toBe(false);
    expect(present(r, "app-retry-local-cleanup")).toBe(false);
    expect(text(r, "app-session-message")).toContain(
      "帳號已刪除，本機登入資料已清除",
    );
  });

  it("runs push registration and pending payment bind cleanup only once on normal confirmed deletion", async () => {
    const s = setup(undefined, { withPush: true, withPendingBind: true });
    s.setUnregisterConfirmed(false);
    const r = await mount(s.runtime);
    const pushSpy = vi.spyOn(
      s.runtime as any,
      "clearDeletedAccountPushRegistration",
    );
    const bindSpy = vi.spyOn(s.runtime as any, "clearPendingPaymentBind");
    await startDeletion(r);
    await finish(s.release);
    expect(pushSpy).toHaveBeenCalledTimes(1);
    expect(bindSpy).toHaveBeenCalledTimes(1);
    expect(s.pushStored()).toBeNull();
    expect(s.pendingBindStored()).toBeNull();
    expect(s.stored()).toBeNull();
    expect(s.runtime.getSnapshot().phase).toBe("signed_out");
  });
});

describe("retrying local cleanup across failed login attempts", () => {
  it("still clears Account A's tokens on retry after Account B's login fails local store.write", async () => {
    const s = setup();
    s.failClearOnce();
    const r = await mount(s.runtime);
    await startDeletion(r);
    await finish(s.release);
    expect(present(r, "app-retry-local-cleanup")).toBe(true);
    expect(s.stored()).toEqual(PAIR);
    s.knobs.failWrites = 1;
    await loginAsAccountB(r);
    expect(s.stored()).toEqual(PAIR);
    expect(present(r, "app-retry-local-cleanup")).toBe(true);
    await press(r, "app-retry-local-cleanup");
    expect(s.store.clear).toHaveBeenCalledTimes(2);
    expect(s.stored()).toBeNull();
    expect(present(r, "app-retry-local-cleanup")).toBe(false);
    expect(text(r, "app-session-message")).toContain(
      "帳號已刪除，本機登入資料已清除",
    );
  });

  it("preserves Account B's tokens and updates stale cleanup message on retry when B's tokens were written before GET /me failed", async () => {
    const s = setup();
    s.failClearOnce();
    const r = await mount(s.runtime);
    await startDeletion(r);
    await finish(s.release);
    expect(present(r, "app-retry-local-cleanup")).toBe(true);
    s.knobs.failAccountBRead = true;
    await loginAsAccountB(r);
    await press(r, "app-retry-local-cleanup");
    expect(s.stored()).toEqual(PAIR_B);
    expect(s.store.clear).toHaveBeenCalledTimes(1);
    expect(present(r, "app-retry-local-cleanup")).toBe(false);
    expect(present(r, "app-session-message")).toBe(true);
    const shown = text(r, "app-session-message");
    expect(shown).not.toContain("尚未清除");
    expect(shown).not.toContain("重試清除");
  });
});

describe("switching identity during deletion", () => {
  it("sends Account B's own DELETE /me while Account A's deletion is still unanswered", async () => {
    const s = setup();
    const r = await mount(s.runtime);
    await startDeletion(r);
    s.knobs.expired = true;
    await press(r, "app-nav-history");
    expect(s.runtime.getSnapshot().phase).toBe("signed_out");
    s.knobs.expired = false;
    await loginAsAccountB(r);
    expect(s.runtime.getSnapshot().account?.drtsPassengerId).toBe("fixture-B");
    await startDeletion(r);
    expect(s.knobs.deleteAuth).toContain(`Bearer ${PAIR_B.accessToken}`);
    expect(s.runtime.getSnapshot().phase).toBe("signed_out");
    expect(s.stored()).toBeNull();
    await finish(s.release);
    expect(s.knobs.deleteAuth).toEqual([
      `Bearer ${PAIR.accessToken}`,
      `Bearer ${PAIR_B.accessToken}`,
    ]);
    expect(s.runtime.getSnapshot().phase).toBe("signed_out");
  });

  it("does not surface Account A's HTTP 409 deletion refusal to Account B", async () => {
    const s = setup(
      {
        status: 409,
        body: {
          error: {
            code: "pending_payment_block",
            message: "A-only refusal",
          },
        },
      },
      { holdBDelete: true },
    );
    const r = await mount(s.runtime);
    await startDeletion(r);
    s.knobs.expired = true;
    await press(r, "app-nav-history");
    expect(s.runtime.getSnapshot().phase).toBe("signed_out");
    s.knobs.expired = false;
    await loginAsAccountB(r);
    await startDeletion(r);
    expect(s.knobs.deleteAuth).toContain(`Bearer ${PAIR_B.accessToken}`);
    await finish(s.release);
    expect(present(r, "account-error")).toBe(false);
    await finish(s.releaseB);
    expect(s.runtime.getSnapshot().phase).toBe("signed_out");
    expect(s.stored()).toBeNull();
  });

  it("automatically registers Account B's push once Account A's delayed deletion clears A's unconfirmed push record", async () => {
    const s = setup(undefined, { withPush: true });
    const r = await mount(s.runtime);
    s.setUnregisterConfirmed(false);
    await startDeletion(r);
    s.knobs.expired = true;
    await press(r, "app-nav-history");
    expect(s.runtime.getSnapshot().phase).toBe("signed_out");
    s.knobs.expired = false;
    await loginAsAccountB(r);
    expect(s.runtime.getSnapshot().phase).toBe("active");
    expect(s.pushStored()?.accountId).toBe("fixture-A");
    expect(s.pushRegisters).toHaveLength(1);
    await finish(s.release);
    expect(s.pushStored()?.accountId).toBe("fixture-B");
    expect(s.pushRegisters).toHaveLength(2);
    expect(s.pushRegisters[1]?.authorization).toBe(
      `Bearer ${PAIR_B.accessToken}`,
    );
    expect(s.pushRegisters[1]?.body.previousDeviceId).toBeUndefined();
    expect(s.runtime.getSnapshot().pushMessage).toContain("推播裝置已登錄");
  });

  it("ignores an in-flight deletion result from Account A after Account B signs in", async () => {
    const s = setup();
    const r = await mount(s.runtime);
    await startDeletion(r);
    await press(r, "app-nav-history");
    await act(async () => {
      await s.runtime.sessionUnavailable();
      await flush();
    });
    expect(present(r, "app-login")).toBe(true);
    await loginAsAccountB(r);
    expect(s.runtime.getSnapshot().phase).toBe("active");
    expect(s.runtime.getSnapshot().account?.drtsPassengerId).toBe("fixture-B");
    await finish(s.release);
    expect(s.runtime.getSnapshot().phase).toBe("active");
    expect(s.runtime.getSnapshot().account?.drtsPassengerId).toBe("fixture-B");
    expect(present(r, "app-login")).toBe(false);
    expect(s.stored()).toEqual(PAIR_B);
  });

  it("ignores a stale identityVersion passed to runtime.signedOut", async () => {
    const s = setup();
    const r = await mount(s.runtime);
    const oldVersion = s.runtime.getSnapshot().identityVersion;
    await act(async () => {
      await s.runtime.sessionUnavailable();
      await flush();
    });
    expect(present(r, "app-login")).toBe(true);
    await loginAsAccountB(r);
    expect(s.runtime.getSnapshot().identityVersion).toBeGreaterThan(oldVersion);
    await act(async () => {
      await s.runtime.signedOut(
        {
          reason: "deleted",
          message: "帳號已刪除，本機登入資料已清除。",
        },
        oldVersion,
      );
      await flush();
    });
    expect(s.runtime.getSnapshot().phase).toBe("active");
    expect(s.runtime.getSnapshot().account?.drtsPassengerId).toBe("fixture-B");
    expect(present(r, "app-login")).toBe(false);
    expect(s.stored()).toEqual(PAIR_B);
  });

  it("does not re-register Account B's push when Account A's delayed deletion completes while B is logging out, allowing Account C to register push", async () => {
    const s = setup(undefined, { withPush: true });
    const r = await mount(s.runtime);
    expect(s.pushStored()?.accountId).toBe("fixture-A");
    expect(s.pushRegisters).toHaveLength(1);
    s.setUnregisterConfirmed(false);
    await startDeletion(r);
    s.knobs.expired = true;
    await press(r, "app-nav-history");
    s.knobs.expired = false;
    await loginAsAccountB(r);
    expect(s.runtime.getSnapshot().phase).toBe("active");
    expect(s.pushStored()?.accountId).toBe("fixture-A");
    expect(s.pushRegisters).toHaveLength(1);
    s.setUnregisterConfirmed(true);
    await press(r, "app-nav-account");
    let releaseLogout!: () => void;
    s.knobs.holdLogout = new Promise<void>(
      (resolve) => (releaseLogout = resolve),
    );
    await act(async () => {
      void r.root.findByProps({ testID: "account-logout" }).props.onPress();
      await flush();
    });
    const registersBefore = s.pushRegisters.length;
    await finish(s.release);
    expect(s.pushRegisters).toHaveLength(registersBefore);
    expect(s.pushStored()).toBeNull();
    await finish(releaseLogout);
    expect(s.runtime.getSnapshot().phase).toBe("signed_out");
    expect(s.stored()).toBeNull();
    expect(s.pushStored()).toBeNull();
    s.knobs.verifyPair = PAIR_C;
    await loginAsAccountB(r);
    expect(s.runtime.getSnapshot().phase).toBe("active");
    expect(s.runtime.getSnapshot().account?.drtsPassengerId).toBe("fixture-C");
    expect(s.pushStored()?.accountId).toBe("fixture-C");
    expect(s.runtime.getSnapshot().pushMessage).toContain("推播裝置已登錄");
  });

  it("restores Account B's push when B's deletion is refused after Account A's delayed deletion", async () => {
    const s = setup(undefined, { withPush: true });
    const r = await mount(s.runtime);
    s.setUnregisterConfirmed(false);
    await startDeletion(r);
    s.knobs.expired = true;
    await press(r, "app-nav-history");
    s.knobs.expired = false;
    await loginAsAccountB(r);
    await finish(s.release);
    expect(s.pushStored()?.accountId).toBe("fixture-B");
    s.knobs.bDeleteReply = {
      status: 200,
      body: { data: { success: false } },
    };
    s.setUnregisterConfirmed(true);
    await startDeletion(r);
    expect(s.runtime.getSnapshot().phase).toBe("active");
    expect(s.stored()).toEqual(PAIR_B);
    expect(s.pushStored()?.accountId).toBe("fixture-B");
  });

  it("still clears the deleted account's push registration after two transient push-store read failures", async () => {
    const s = setup(undefined, { withPush: true });
    s.setUnregisterConfirmed(false);
    const r = await mount(s.runtime);
    await startDeletion(r);
    s.pushStore.read
      .mockRejectedValueOnce(new Error("busy"))
      .mockRejectedValueOnce(new Error("busy"));
    await finish(s.release);
    expect(s.runtime.getSnapshot().phase).toBe("signed_out");
    expect(s.stored()).toBeNull();
    expect(s.pushStored()).toBeNull();
  });

  it("still clears Account A's push record and auto-registers Account B after two transient push-store read failures", async () => {
    const s = setup(undefined, { withPush: true });
    s.setUnregisterConfirmed(false);
    const r = await mount(s.runtime);
    await startDeletion(r);
    s.knobs.expired = true;
    await press(r, "app-nav-history");
    s.knobs.expired = false;
    await loginAsAccountB(r);
    s.pushStore.read
      .mockRejectedValueOnce(new Error("busy"))
      .mockRejectedValueOnce(new Error("busy"));
    await finish(s.release);
    expect(s.pushStored()?.accountId).toBe("fixture-B");
    expect(s.runtime.getSnapshot().pushMessage).toContain("推播裝置已登錄");
  });
});
