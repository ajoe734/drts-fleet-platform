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

function createDeferredPermission() {
  return createDeferred<
    Awaited<ReturnType<DriverPushRegistrationSDK["hasPermission"]>>
  >();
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

  it("does not deliver a token fetch to a subscriber who joined after the original recipient unsubscribed mid-flight", async () => {
    const sdk = createFakeSdk();
    const registration = createDriverPushRegistration({
      platform: "android",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    const listenerA = vi.fn();
    const unsubscribeA = registration.onTokenChanged(listenerA);
    await flush();
    await expect(registration.register()).resolves.toEqual({
      status: "registered",
      token: "fake-fcm-token",
    });
    const refreshCallback = sdk.onTokenRefresh.mock.calls[0][1];

    const deferredToken = createDeferred<string>();
    sdk.getToken.mockReturnValueOnce(deferredToken.promise);
    refreshCallback("refresh-event-before-unsubscribe");
    await flush();

    unsubscribeA();

    const listenerB = vi.fn();
    registration.onTokenChanged(listenerB);
    await flush();

    deferredToken.resolve("from-A");
    await flush();

    expect(listenerA).not.toHaveBeenCalled();
    expect(listenerB).not.toHaveBeenCalled();
  });

  it("only notifies a recipient who was subscribed when the refresh started, not a subscriber who joined afterward", async () => {
    const sdk = createFakeSdk();
    const registration = createDriverPushRegistration({
      platform: "android",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    const listenerA = vi.fn();
    const listenerC = vi.fn();
    const unsubscribeA = registration.onTokenChanged(listenerA);
    registration.onTokenChanged(listenerC);
    await flush();
    await expect(registration.register()).resolves.toEqual({
      status: "registered",
      token: "fake-fcm-token",
    });
    const refreshCallback = sdk.onTokenRefresh.mock.calls[0][1];

    const deferredToken = createDeferred<string>();
    sdk.getToken.mockReturnValueOnce(deferredToken.promise);
    refreshCallback("refresh-event-before-unsubscribe");
    await flush();

    unsubscribeA();

    const listenerB = vi.fn();
    registration.onTokenChanged(listenerB);
    await flush();

    deferredToken.resolve("from-refresh");
    await flush();

    expect(listenerC).toHaveBeenCalledTimes(1);
    expect(listenerC).toHaveBeenCalledWith("from-refresh");
    expect(listenerA).not.toHaveBeenCalled();
    expect(listenerB).not.toHaveBeenCalled();
  });

  it("ignores an invocation of an already torn-down native refresh listener after resubscription installs a new one", async () => {
    const sdk = createFakeSdk();
    const registration = createDriverPushRegistration({
      platform: "android",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    const listenerA = vi.fn();
    const unsubscribeA = registration.onTokenChanged(listenerA);
    await flush();
    await expect(registration.register()).resolves.toEqual({
      status: "registered",
      token: "fake-fcm-token",
    });
    const staleRefreshCallback = sdk.onTokenRefresh.mock.calls[0][1];

    unsubscribeA();

    const listenerB = vi.fn();
    registration.onTokenChanged(listenerB);
    await flush();
    expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(2);

    sdk.getToken.mockClear();
    staleRefreshCallback("rotated-token-from-stale-listener");
    await flush();

    expect(sdk.getToken).not.toHaveBeenCalled();
    expect(listenerB).not.toHaveBeenCalled();
  });

  it("does not let a stale pre-logout unsubscribe remove a post-logout resubscription that reuses the same listener function", async () => {
    const sdk = createFakeSdk();
    const registration = createDriverPushRegistration({
      platform: "android",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    const listener = vi.fn();
    const unsubscribeBeforeLogout = registration.onTokenChanged(listener);
    await flush();
    await expect(registration.register()).resolves.toEqual({
      status: "registered",
      token: "fake-fcm-token",
    });

    await registration.unregister();

    registration.onTokenChanged(listener);
    await flush();
    await expect(registration.register()).resolves.toEqual({
      status: "registered",
      token: "fake-fcm-token",
    });

    unsubscribeBeforeLogout();

    const refreshCallback =
      sdk.onTokenRefresh.mock.calls[sdk.onTokenRefresh.mock.calls.length - 1][1];
    sdk.getToken.mockResolvedValueOnce("post-logout-refresh-token");
    refreshCallback("post-logout-refresh-token");
    await flush();

    expect(listener).toHaveBeenCalledWith("post-logout-refresh-token");
  });
});

describe("createDriverPushRegistration: stale permission reads cannot override a newer generation's authorization", () => {
  it("does not let a delayed getStatus() read from before logout re-authorize a denied resubscription and trigger its refresh", async () => {
    const sdk = createFakeSdk();
    const registration = createDriverPushRegistration({
      platform: "ios",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    const deferredHasPermission = createDeferredPermission();
    sdk.hasPermission.mockReturnValueOnce(deferredHasPermission.promise);
    const staleStatus = registration.permission.getStatus();
    await flush();

    await registration.unregister();

    const listenerB = vi.fn();
    registration.onTokenChanged(listenerB);
    await flush();
    sdk.requestPermission.mockResolvedValueOnce(AuthorizationStatus.DENIED);
    await expect(registration.register()).resolves.toEqual({
      status: "permission_denied",
    });
    const refreshCallback =
      sdk.onTokenRefresh.mock.calls[sdk.onTokenRefresh.mock.calls.length - 1][1];

    deferredHasPermission.resolve(AuthorizationStatus.AUTHORIZED);
    await flush();
    await expect(staleStatus).resolves.toBe("granted");

    sdk.getToken.mockClear();
    refreshCallback("rotated-token-after-stale-authorize");
    await flush();

    expect(sdk.getToken).not.toHaveBeenCalled();
    expect(listenerB).not.toHaveBeenCalled();
  });

  it("does not let a register() call stuck on requestPermission from before logout resolve as registered or re-authorize a denied resubscription", async () => {
    const sdk = createFakeSdk();
    const registration = createDriverPushRegistration({
      platform: "ios",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    const deferredRequestPermission = createDeferredPermission();
    sdk.requestPermission.mockReturnValueOnce(deferredRequestPermission.promise);
    const staleRegister = registration.register();
    await flush();

    await registration.unregister();

    const listenerB = vi.fn();
    registration.onTokenChanged(listenerB);
    await flush();
    sdk.requestPermission.mockResolvedValueOnce(AuthorizationStatus.DENIED);
    await expect(registration.register()).resolves.toEqual({
      status: "permission_denied",
    });
    const refreshCallback =
      sdk.onTokenRefresh.mock.calls[sdk.onTokenRefresh.mock.calls.length - 1][1];

    deferredRequestPermission.resolve(AuthorizationStatus.AUTHORIZED);
    await flush();
    await expect(staleRegister).resolves.toEqual({
      status: "registration_failed",
    });

    sdk.getToken.mockClear();
    refreshCallback("rotated-token-after-stale-authorize");
    await flush();

    expect(sdk.getToken).not.toHaveBeenCalled();
    expect(listenerB).not.toHaveBeenCalled();
  });

  it("does not deliver a refresh's token once permission.getStatus() reports a denial while the fetch is still in flight", async () => {
    const sdk = createFakeSdk();
    const registration = createDriverPushRegistration({
      platform: "ios",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    const listener = vi.fn();
    registration.onTokenChanged(listener);
    await flush();
    await expect(registration.register()).resolves.toEqual({
      status: "registered",
      token: "fake-fcm-token",
    });
    const refreshCallback = sdk.onTokenRefresh.mock.calls[0][1];

    const deferredToken = createDeferred<string>();
    sdk.getToken.mockReturnValueOnce(deferredToken.promise);
    refreshCallback("refresh-in-flight");
    await flush();

    sdk.hasPermission.mockResolvedValueOnce(AuthorizationStatus.DENIED);
    await expect(registration.permission.getStatus()).resolves.toBe("denied");

    deferredToken.resolve("after-denial-token");
    await flush();

    expect(listener).not.toHaveBeenCalled();
  });

  it("delivers a refresh normally after permission is re-authorized following an earlier denial", async () => {
    const sdk = createFakeSdk();
    const registration = createDriverPushRegistration({
      platform: "ios",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    const listener = vi.fn();
    registration.onTokenChanged(listener);
    await flush();

    sdk.requestPermission.mockResolvedValueOnce(AuthorizationStatus.DENIED);
    await expect(registration.register()).resolves.toEqual({
      status: "permission_denied",
    });

    sdk.requestPermission.mockResolvedValueOnce(AuthorizationStatus.AUTHORIZED);
    await expect(registration.register()).resolves.toEqual({
      status: "registered",
      token: "fake-fcm-token",
    });

    const refreshCallback = sdk.onTokenRefresh.mock.calls[0][1];
    sdk.getToken.mockResolvedValueOnce("reauthorized-refresh-token");
    refreshCallback("reauthorized-refresh-token");
    await flush();

    expect(listener).toHaveBeenCalledWith("reauthorized-refresh-token");
  });
});

describe("createDriverPushRegistration: overlapping permission checks within the same generation", () => {
  it("does not let a delayed getStatus() read started before an unsubscribe re-authorize a denied replacement subscriber in the same generation", async () => {
    const sdk = createFakeSdk();
    const registration = createDriverPushRegistration({
      platform: "ios",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    const listenerA = vi.fn();
    const offA = registration.onTokenChanged(listenerA);
    await flush();

    const deferredHasPermission = createDeferredPermission();
    sdk.hasPermission.mockReturnValueOnce(deferredHasPermission.promise);
    const staleStatus = registration.permission.getStatus();
    await flush();

    offA();

    const listenerB = vi.fn();
    registration.onTokenChanged(listenerB);
    await flush();
    sdk.requestPermission.mockResolvedValueOnce(AuthorizationStatus.DENIED);
    await expect(registration.register()).resolves.toEqual({
      status: "permission_denied",
    });
    const refreshCallback =
      sdk.onTokenRefresh.mock.calls[sdk.onTokenRefresh.mock.calls.length - 1][1];

    sdk.getToken.mockClear();
    refreshCallback("refresh-before-stale-resolves");
    await flush();
    expect(sdk.getToken).not.toHaveBeenCalled();
    expect(listenerB).not.toHaveBeenCalled();

    deferredHasPermission.resolve(AuthorizationStatus.AUTHORIZED);
    await flush();
    await expect(staleStatus).resolves.toBe("granted");

    sdk.getToken.mockClear();
    refreshCallback("refresh-after-stale-resolves");
    await flush();

    expect(sdk.getToken).not.toHaveBeenCalled();
    expect(listenerB).not.toHaveBeenCalled();
  });

  it("does not let a register() call stuck on requestPermission before an unsubscribe resolve as registered or re-authorize a denied replacement subscriber", async () => {
    const sdk = createFakeSdk();
    const registration = createDriverPushRegistration({
      platform: "ios",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    const listenerA = vi.fn();
    const offA = registration.onTokenChanged(listenerA);
    await flush();

    const deferredRequestPermission = createDeferredPermission();
    sdk.requestPermission.mockReturnValueOnce(deferredRequestPermission.promise);
    const staleRegister = registration.register();
    await flush();

    offA();

    const listenerB = vi.fn();
    registration.onTokenChanged(listenerB);
    await flush();
    sdk.requestPermission.mockResolvedValueOnce(AuthorizationStatus.DENIED);
    await expect(registration.register()).resolves.toEqual({
      status: "permission_denied",
    });
    const refreshCallback =
      sdk.onTokenRefresh.mock.calls[sdk.onTokenRefresh.mock.calls.length - 1][1];

    deferredRequestPermission.resolve(AuthorizationStatus.AUTHORIZED);
    await flush();
    await expect(staleRegister).resolves.toEqual({
      status: "registration_failed",
    });
    expect(sdk.getToken).not.toHaveBeenCalled();

    sdk.getToken.mockClear();
    refreshCallback("refresh-after-stale-register-resolves");
    await flush();

    expect(sdk.getToken).not.toHaveBeenCalled();
    expect(listenerB).not.toHaveBeenCalled();
  });

  it("does not resolve a register() call as registered or deliver its token if permission is denied while its getToken() call is still in flight", async () => {
    const sdk = createFakeSdk();
    const registration = createDriverPushRegistration({
      platform: "ios",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    const deferredToken = createDeferred<string>();
    sdk.getToken.mockReturnValueOnce(deferredToken.promise);
    const staleRegister = registration.register();
    await flush();

    sdk.hasPermission.mockResolvedValueOnce(AuthorizationStatus.DENIED);
    await expect(registration.permission.getStatus()).resolves.toBe("denied");

    deferredToken.resolve("late-token-after-denial");
    await flush();

    await expect(staleRegister).resolves.toEqual({
      status: "registration_failed",
    });
  });

  it("does not let a stale denied permission read from before an unsubscribe override a replacement subscriber's legitimate successful registration", async () => {
    const sdk = createFakeSdk();
    const registration = createDriverPushRegistration({
      platform: "ios",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    const listenerA = vi.fn();
    const offA = registration.onTokenChanged(listenerA);
    await flush();

    const deferredHasPermission = createDeferredPermission();
    sdk.hasPermission.mockReturnValueOnce(deferredHasPermission.promise);
    const staleStatus = registration.permission.getStatus();
    await flush();

    offA();

    const listenerB = vi.fn();
    registration.onTokenChanged(listenerB);
    await flush();
    await expect(registration.register()).resolves.toEqual({
      status: "registered",
      token: "fake-fcm-token",
    });
    const refreshCallback =
      sdk.onTokenRefresh.mock.calls[sdk.onTokenRefresh.mock.calls.length - 1][1];

    deferredHasPermission.resolve(AuthorizationStatus.DENIED);
    await flush();
    await expect(staleStatus).resolves.toBe("denied");

    sdk.getToken.mockResolvedValueOnce("legit-refresh-token");
    refreshCallback("legit-refresh-token");
    await flush();

    expect(listenerB).toHaveBeenCalledWith("legit-refresh-token");
  });

  it("does not deliver a refresh to a post-logout resubscription when OS permission is still denied and has not been rechecked", async () => {
    const sdk = createFakeSdk();
    const registration = createDriverPushRegistration({
      platform: "ios",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    sdk.requestPermission.mockResolvedValueOnce(AuthorizationStatus.DENIED);
    await expect(registration.register()).resolves.toEqual({
      status: "permission_denied",
    });

    await registration.unregister();

    const listenerB = vi.fn();
    registration.onTokenChanged(listenerB);
    await flush();
    const refreshCallback =
      sdk.onTokenRefresh.mock.calls[sdk.onTokenRefresh.mock.calls.length - 1][1];

    sdk.getToken.mockClear();
    refreshCallback("refresh-while-still-denied");
    await flush();

    expect(sdk.getToken).not.toHaveBeenCalled();
    expect(listenerB).not.toHaveBeenCalled();
  });

  it("does not let a stale pre-unregister SDK load's deferred cleanup delete a newer registration's token on a shared native instance", async () => {
    const sdk = createFakeSdk();
    const genALoad = createDeferred<DriverPushRegistrationSDK>();
    const loadSDK = vi
      .fn<() => Promise<DriverPushRegistrationSDK>>()
      .mockImplementationOnce(() => genALoad.promise)
      .mockImplementationOnce(async () => sdk);

    const registration = createDriverPushRegistration({
      platform: "android",
      nativeConfigured: true,
      loadSDK,
    });

    registration.onTokenChanged(vi.fn());
    await flush();
    expect(loadSDK).toHaveBeenCalledTimes(1);

    void registration.unregister();

    const listenerB = vi.fn();
    registration.onTokenChanged(listenerB);
    await flush();
    expect(loadSDK).toHaveBeenCalledTimes(2);

    await expect(registration.register()).resolves.toEqual({
      status: "registered",
      token: "fake-fcm-token",
    });
    expect(sdk.getToken).toHaveBeenCalledTimes(1);

    genALoad.resolve(sdk);
    await flush();

    expect(sdk.deleteToken).not.toHaveBeenCalled();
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
