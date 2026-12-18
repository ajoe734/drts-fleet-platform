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

describe("createDriverPushRegistration: disabled by default", () => {
  it("stays unavailable and never loads the SDK when native config is missing", async () => {
    const loadSDK = vi.fn(async () => createFakeSdk());
    const registration = createDriverPushRegistration({
      platform: "ios",
      nativeConfigured: false,
      loadSDK,
    });

    expect(registration.status).toBe("unavailable");
    await expect(registration.register()).resolves.toEqual({
      status: "unavailable",
    });
    await expect(registration.permission.getStatus()).resolves.toBe(
      "undetermined",
    );
    await registration.unregister();
    expect(loadSDK).not.toHaveBeenCalled();
  });

  it("stays unavailable on an unsupported platform even when flagged configured", async () => {
    const loadSDK = vi.fn(async () => createFakeSdk());
    const registration = createDriverPushRegistration({
      platform: "web",
      nativeConfigured: true,
      loadSDK,
    });

    expect(registration.status).toBe("unavailable");
    await expect(registration.register()).resolves.toEqual({
      status: "unavailable",
    });
    expect(loadSDK).not.toHaveBeenCalled();
  });
});

describe("createDriverPushRegistration: production registration", () => {
  it("registers and returns an FCM token once permission is granted on iOS", async () => {
    const sdk = createFakeSdk();
    sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(false);
    const registration = createDriverPushRegistration({
      platform: "ios",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    await expect(registration.register()).resolves.toEqual({
      status: "registered",
      token: "fake-fcm-token",
    });
    expect(sdk.registerDeviceForRemoteMessages).toHaveBeenCalledTimes(1);
    expect(sdk.requestPermission).toHaveBeenCalledTimes(1);
  });

  it("does not re-register for remote messages on iOS when already registered", async () => {
    const sdk = createFakeSdk();
    sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
    const registration = createDriverPushRegistration({
      platform: "ios",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    await registration.register();
    expect(sdk.registerDeviceForRemoteMessages).not.toHaveBeenCalled();
  });

  it("returns permission_denied and never fetches a token when permission is refused", async () => {
    const sdk = createFakeSdk();
    sdk.requestPermission.mockResolvedValue(AuthorizationStatus.DENIED);
    const registration = createDriverPushRegistration({
      platform: "ios",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    await expect(registration.register()).resolves.toEqual({
      status: "permission_denied",
    });
    expect(sdk.getToken).not.toHaveBeenCalled();
  });

  it("uses the Android 13+ runtime permission instead of the SDK permission call", async () => {
    platformState.Version = 33;
    permissionsAndroidRequest.mockResolvedValue("granted");
    const sdk = createFakeSdk();
    const registration = createDriverPushRegistration({
      platform: "android",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    await expect(registration.register()).resolves.toEqual({
      status: "registered",
      token: "fake-fcm-token",
    });
    expect(permissionsAndroidRequest).toHaveBeenCalledTimes(1);
    expect(sdk.requestPermission).not.toHaveBeenCalled();
  });

  it("treats a refused Android 13+ runtime permission as denied without an SDK call", async () => {
    platformState.Version = 33;
    permissionsAndroidRequest.mockResolvedValue("denied");
    const sdk = createFakeSdk();
    const registration = createDriverPushRegistration({
      platform: "android",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    await expect(registration.register()).resolves.toEqual({
      status: "permission_denied",
    });
    expect(sdk.getToken).not.toHaveBeenCalled();
  });

  it("falls back to the SDK permission call below Android 13", async () => {
    platformState.Version = 30;
    const sdk = createFakeSdk();
    const registration = createDriverPushRegistration({
      platform: "android",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    await expect(registration.register()).resolves.toEqual({
      status: "registered",
      token: "fake-fcm-token",
    });
    expect(permissionsAndroidRequest).not.toHaveBeenCalled();
    expect(sdk.requestPermission).toHaveBeenCalledTimes(1);
  });

  it("resolves registration_failed instead of throwing when the native module is missing", async () => {
    const registration = createDriverPushRegistration({
      platform: "ios",
      nativeConfigured: true,
      loadSDK: async () => {
        throw new Error("native module not linked");
      },
    });

    await expect(registration.register()).resolves.toEqual({
      status: "registration_failed",
    });
  });

  it("resolves registration_failed instead of throwing when getToken rejects", async () => {
    const sdk = createFakeSdk();
    sdk.getToken.mockRejectedValueOnce(new Error("provider unavailable"));
    const registration = createDriverPushRegistration({
      platform: "ios",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    await expect(registration.register()).resolves.toEqual({
      status: "registration_failed",
    });
  });
});

describe("createDriverPushRegistration: token updates and cleanup", () => {
  it("notifies subscribers when the native SDK reports a refreshed token", async () => {
    const sdk = createFakeSdk();
    const registration = createDriverPushRegistration({
      platform: "android",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });
    const listener = vi.fn();
    registration.onTokenChanged(listener);
    await flush();

    expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
    const refreshCallback = sdk.onTokenRefresh.mock.calls[0][1];
    sdk.getToken.mockResolvedValueOnce("refreshed-fcm-token");
    refreshCallback("refreshed-fcm-token");
    await flush();

    expect(listener).toHaveBeenCalledWith("refreshed-fcm-token");
  });

  it("removes the native listener once the last subscriber unsubscribes", async () => {
    const sdk = createFakeSdk();
    const removeNativeListener = vi.fn();
    sdk.onTokenRefresh.mockReturnValue(removeNativeListener);
    const registration = createDriverPushRegistration({
      platform: "android",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });
    const unsubscribe = registration.onTokenChanged(vi.fn());
    await flush();

    expect(removeNativeListener).not.toHaveBeenCalled();
    unsubscribe();
    expect(removeNativeListener).toHaveBeenCalledTimes(1);
  });

  it("deletes the provider token and clears native listeners on unregister", async () => {
    const sdk = createFakeSdk();
    const removeNativeListener = vi.fn();
    sdk.onTokenRefresh.mockReturnValue(removeNativeListener);
    const registration = createDriverPushRegistration({
      platform: "ios",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });
    registration.onTokenChanged(vi.fn());
    await flush();

    await registration.unregister();

    expect(sdk.deleteToken).toHaveBeenCalledTimes(1);
    expect(removeNativeListener).toHaveBeenCalledTimes(1);
  });

  it("still deletes the provider token on a second registration's unregister even though an earlier generation's established-token marker is stale", async () => {
    const sdk = createFakeSdk();
    const registration = createDriverPushRegistration({
      platform: "ios",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    registration.onTokenChanged(vi.fn());
    await flush();
    await expect(registration.register()).resolves.toEqual({
      status: "registered",
      token: "fake-fcm-token",
    });
    await registration.unregister();
    expect(sdk.deleteToken).toHaveBeenCalledTimes(1);

    const removeNativeListener = vi.fn();
    sdk.onTokenRefresh.mockReturnValue(removeNativeListener);
    registration.onTokenChanged(vi.fn());
    await flush();

    await registration.unregister();

    expect(sdk.deleteToken).toHaveBeenCalledTimes(2);
    expect(removeNativeListener).toHaveBeenCalledTimes(1);
  });

  it("is a no-op unregister when the SDK was never loaded", async () => {
    const sdk = createFakeSdk();
    const registration = createDriverPushRegistration({
      platform: "ios",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    await expect(registration.unregister()).resolves.toBeUndefined();
    expect(sdk.deleteToken).not.toHaveBeenCalled();
  });

  it("re-establishes a fresh token after unregister followed by register", async () => {
    const sdk = createFakeSdk();
    const registration = createDriverPushRegistration({
      platform: "ios",
      nativeConfigured: true,
      loadSDK: async () => sdk,
    });

    await registration.register();
    await registration.unregister();
    sdk.getToken.mockResolvedValueOnce("second-fcm-token");
    await expect(registration.register()).resolves.toEqual({
      status: "registered",
      token: "second-fcm-token",
    });
  });
});
