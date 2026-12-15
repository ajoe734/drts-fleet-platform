import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DriverPushRegistrationSDK } from "@/lib/driver-push";

const { permissionsAndroidCheck, permissionsAndroidRequest, platformState } =
  vi.hoisted(() => ({
    permissionsAndroidCheck: vi.fn(),
    permissionsAndroidRequest: vi.fn(),
    platformState: { Version: 30 as number },
  }));

vi.mock("react-native", () => ({
  Platform: platformState,
  PermissionsAndroid: {
    PERMISSIONS: { POST_NOTIFICATIONS: "android.permission.POST_NOTIFICATIONS" },
    RESULTS: { GRANTED: "granted", DENIED: "denied" },
    check: permissionsAndroidCheck,
    request: permissionsAndroidRequest,
  },
}));

const AuthorizationStatus = {
  NOT_DETERMINED: -1,
  DENIED: 0,
  AUTHORIZED: 1,
  PROVISIONAL: 2,
  EPHEMERAL: 3,
} as const;

async function flush() {
  for (let n = 0; n < 10; ++n) await Promise.resolve();
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function createFakeSdk() {
  const messaging = {} as ReturnType<DriverPushRegistrationSDK["getMessaging"]>;
  return {
    AuthorizationStatus,
    getMessaging: vi
      .fn<DriverPushRegistrationSDK["getMessaging"]>()
      .mockReturnValue(messaging),
    getToken: vi
      .fn<DriverPushRegistrationSDK["getToken"]>()
      .mockResolvedValue("fake-fcm-token"),
    deleteToken: vi
      .fn<DriverPushRegistrationSDK["deleteToken"]>()
      .mockResolvedValue(undefined),
    onTokenRefresh: vi
      .fn<DriverPushRegistrationSDK["onTokenRefresh"]>()
      .mockReturnValue(vi.fn()),
    hasPermission: vi
      .fn<DriverPushRegistrationSDK["hasPermission"]>()
      .mockResolvedValue(AuthorizationStatus.AUTHORIZED),
    requestPermission: vi
      .fn<DriverPushRegistrationSDK["requestPermission"]>()
      .mockResolvedValue(AuthorizationStatus.AUTHORIZED),
    isDeviceRegisteredForRemoteMessages: vi
      .fn<DriverPushRegistrationSDK["isDeviceRegisteredForRemoteMessages"]>()
      .mockReturnValue(true),
    registerDeviceForRemoteMessages: vi
      .fn<DriverPushRegistrationSDK["registerDeviceForRemoteMessages"]>()
      .mockResolvedValue(undefined),
  } satisfies DriverPushRegistrationSDK;
}

async function loadDriverPush() {
  return import("@/lib/driver-push");
}

let createDriverPushRegistration: Awaited<
  ReturnType<typeof loadDriverPush>
>["createDriverPushRegistration"];

beforeEach(async () => {
  vi.clearAllMocks();
  platformState.Version = 30;
  permissionsAndroidCheck.mockResolvedValue(true);
  permissionsAndroidRequest.mockResolvedValue("granted");
  ({ createDriverPushRegistration } = await loadDriverPush());
});

describe("createDriverPushRegistration: permission-denied refresh gating", () => {
  it("does not fetch or deliver a token for a native refresh received after permission is denied", async () => {
    const sdk = createFakeSdk();
    const registration = createDriverPushRegistration({
      platform: "ios",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    const listener = vi.fn();
    registration.onTokenChanged(listener);
    await flush();
    const refreshCallback = sdk.onTokenRefresh.mock.calls[0][1];

    sdk.requestPermission.mockResolvedValue(AuthorizationStatus.DENIED);
    await expect(registration.register()).resolves.toEqual({
      status: "permission_denied",
    });

    sdk.getToken.mockClear();
    refreshCallback("rotated-token-while-denied");
    await flush();

    expect(sdk.getToken).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
  });
});

describe("createDriverPushRegistration: logout/resubscribe race safety", () => {
  it("does not notify a new subscriber with a token fetch that was still pending at logout", async () => {
    const sdk = createFakeSdk();
    const registration = createDriverPushRegistration({
      platform: "android",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    const listenerA = vi.fn();
    registration.onTokenChanged(listenerA);
    await flush();
    await expect(registration.register()).resolves.toEqual({
      status: "registered",
      token: "fake-fcm-token",
    });
    const refreshCallback = sdk.onTokenRefresh.mock.calls[0][1];

    const deferredToken = createDeferred<string>();
    sdk.getToken.mockReturnValueOnce(deferredToken.promise);
    refreshCallback("refresh-event-before-logout");
    await flush();

    await registration.unregister();

    const listenerB = vi.fn();
    registration.onTokenChanged(listenerB);
    await flush();

    deferredToken.resolve("stale-token-from-old-generation");
    await flush();

    expect(listenerB).not.toHaveBeenCalled();
    expect(listenerA).not.toHaveBeenCalled();
  });

  it("does not reinstall the native listener from a stale pre-logout SDK load onto the new subscription", async () => {
    const sdkGen0 = createFakeSdk();
    const sdkGen1 = createFakeSdk();
    const gen0Load = createDeferred<DriverPushRegistrationSDK>();
    const gen1Load = createDeferred<DriverPushRegistrationSDK>();
    const loadSDK = vi
      .fn<() => Promise<DriverPushRegistrationSDK>>()
      .mockImplementationOnce(() => gen0Load.promise)
      .mockImplementationOnce(() => gen1Load.promise);

    const registration = createDriverPushRegistration({
      platform: "android",
      nativeConfigured: true,
      loadSDK,
    });

    const listenerA = vi.fn();
    registration.onTokenChanged(listenerA);
    await flush();
    expect(loadSDK).toHaveBeenCalledTimes(1);

    registration.unregister();

    const listenerB = vi.fn();
    registration.onTokenChanged(listenerB);
    await flush();
    expect(loadSDK).toHaveBeenCalledTimes(2);

    gen0Load.resolve(sdkGen0);
    await flush();
    expect(sdkGen0.onTokenRefresh).not.toHaveBeenCalled();

    gen1Load.resolve(sdkGen1);
    await flush();
    expect(sdkGen1.onTokenRefresh).toHaveBeenCalledTimes(1);
  });
});

describe("createDriverPushRegistration: authorized lifecycle stays correct", () => {
  it("keeps authorized registration and refresh delivery working, and cleans up only once on final unsubscribe", async () => {
    const sdk = createFakeSdk();
    const removeNativeListener = vi.fn();
    sdk.onTokenRefresh.mockReturnValue(removeNativeListener);
    const registration = createDriverPushRegistration({
      platform: "ios",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    const listener = vi.fn();
    const unsubscribe = registration.onTokenChanged(listener);
    await flush();

    await expect(registration.register()).resolves.toEqual({
      status: "registered",
      token: "fake-fcm-token",
    });

    const refreshCallback = sdk.onTokenRefresh.mock.calls[0][1];
    sdk.getToken.mockResolvedValueOnce("refreshed-fcm-token");
    refreshCallback("refreshed-fcm-token");
    await flush();
    expect(listener).toHaveBeenCalledWith("refreshed-fcm-token");

    await registration.unregister();
    expect(sdk.deleteToken).toHaveBeenCalledTimes(1);
    expect(removeNativeListener).toHaveBeenCalledTimes(1);

    unsubscribe();
    await registration.unregister();

    expect(sdk.deleteToken).toHaveBeenCalledTimes(1);
    expect(removeNativeListener).toHaveBeenCalledTimes(1);
  });
});
