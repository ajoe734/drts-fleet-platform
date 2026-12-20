import { promiseHooks } from "node:v8";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiClientError } from "@drts/api-client";

import type {
  DriverPushRegistrationSDK,
  DriverPushSessionErrorEvent,
  DriverPushTokenReportInput,
} from "@/lib/driver-push";
import {
  createDriverPushRegistration,
  createDriverPushSessionCoordinator,
} from "@/lib/driver-push";

const { permissionsAndroidCheck, permissionsAndroidRequest, platformState } =
  vi.hoisted(() => ({
    permissionsAndroidCheck: vi.fn(),
    permissionsAndroidRequest: vi.fn(),
    platformState: { Version: 33 as number },
  }));

vi.mock("react-native", () => ({
  Platform: platformState,
  PermissionsAndroid: {
    PERMISSIONS: {
      POST_NOTIFICATIONS: "android.permission.POST_NOTIFICATIONS",
    },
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
  for (let n = 0; n < 12; ++n) await Promise.resolve();
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeSdk() {
  const messaging = {} as ReturnType<DriverPushRegistrationSDK["getMessaging"]>;
  const removeNativeListener = vi.fn();
  return {
    AuthorizationStatus,
    removeNativeListener,
    getMessaging: vi
      .fn<DriverPushRegistrationSDK["getMessaging"]>()
      .mockReturnValue(messaging),
    getToken: vi
      .fn<DriverPushRegistrationSDK["getToken"]>()
      .mockResolvedValue("token-initial"),
    deleteToken: vi
      .fn<DriverPushRegistrationSDK["deleteToken"]>()
      .mockResolvedValue(undefined),
    onTokenRefresh: vi
      .fn<DriverPushRegistrationSDK["onTokenRefresh"]>()
      .mockReturnValue(removeNativeListener),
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
  };
}

function createCoordinator(
  options: {
    platform?: string;
    nativeConfigured?: boolean;
    sdk?: ReturnType<typeof createFakeSdk>;
    loadSDK?: () => Promise<DriverPushRegistrationSDK>;
    onError?: (event: DriverPushSessionErrorEvent) => void;
  } = {},
) {
  const sdk = options.sdk ?? createFakeSdk();
  const loadSDK = options.loadSDK ?? vi.fn(async () => sdk);
  const registration = createDriverPushRegistration({
    platform: options.platform ?? "ios",
    nativeConfigured: options.nativeConfigured ?? true,
    loadSDK,
  });
  const coordinator = createDriverPushSessionCoordinator({
    registration,
    ...(options.onError ? { onError: options.onError } : {}),
  });
  return { sdk, loadSDK, registration, coordinator };
}

beforeEach(() => {
  vi.clearAllMocks();
  platformState.Version = 33;
  permissionsAndroidCheck.mockResolvedValue(true);
  permissionsAndroidRequest.mockResolvedValue("granted");
});

describe("createDriverPushSessionCoordinator: initial registration and refresh reporting", () => {
  it("registers once, reports initial token, and forwards subsequent refresh to the active session", async () => {
    const { sdk, coordinator } = createCoordinator();
    const reported: DriverPushTokenReportInput[] = [];
    const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
      reported.push(input);
    });

    await expect(
      coordinator.syncSession({
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      }),
    ).resolves.toEqual({ status: "reported" });
    await flush();

    expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
    expect(reported).toEqual([
      { driverId: "driver-a", token: "token-initial", source: "register" },
    ]);

    const refreshCallback = sdk.onTokenRefresh.mock.calls[0][1];
    sdk.getToken.mockResolvedValueOnce("token-refreshed");
    refreshCallback("token-refreshed");
    await flush();

    expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
    expect(reported).toEqual([
      { driverId: "driver-a", token: "token-initial", source: "register" },
      { driverId: "driver-a", token: "token-refreshed", source: "refresh" },
    ]);
  });

  it("returns already_reported without re-registering or re-subscribing for the same active session", async () => {
    const { sdk, coordinator } = createCoordinator();
    const reportToken = vi.fn(async () => undefined);
    const session = {
      driverId: "driver-a",
      sessionEpoch: 1,
      reportToken,
    };

    await expect(coordinator.syncSession(session)).resolves.toEqual({
      status: "reported",
    });
    await flush();
    await expect(coordinator.syncSession(session)).resolves.toEqual({
      status: "already_reported",
    });

    expect(sdk.requestPermission).toHaveBeenCalledTimes(1);
    expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
    expect(reportToken).toHaveBeenCalledTimes(1);
  });

  it("coalesces overlapping syncSession calls for the same session into one registration and report", async () => {
    const { sdk, coordinator } = createCoordinator();
    const tokenDeferred = createDeferred<string>();
    sdk.getToken.mockReturnValueOnce(tokenDeferred.promise);
    const reportToken = vi.fn(async () => undefined);

    const first = coordinator.syncSession({
      driverId: "driver-a",
      sessionEpoch: 1,
      reportToken,
    });
    const second = coordinator.syncSession({
      driverId: "driver-a",
      sessionEpoch: 1,
      reportToken,
    });

    await flush();
    tokenDeferred.resolve("token-coalesced");

    await expect(Promise.all([first, second])).resolves.toEqual([
      { status: "reported" },
      { status: "reported" },
    ]);
    expect(sdk.getToken).toHaveBeenCalledTimes(1);
    expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
    expect(reportToken).toHaveBeenCalledTimes(1);
    expect(reportToken).toHaveBeenCalledWith({
      driverId: "driver-a",
      token: "token-coalesced",
      source: "register",
    });
  });
});

describe("createDriverPushSessionCoordinator: unauthenticated, unconfigured, denied, and failed gates", () => {
  it("does not load the SDK or report when signed out or given a blank driverId", async () => {
    const loadSDK = vi.fn(async () => createFakeSdk());
    const { coordinator } = createCoordinator({ loadSDK });
    const reportToken = vi.fn(async () => undefined);

    await expect(coordinator.syncSession(null)).resolves.toEqual({
      status: "signed_out",
    });
    await expect(
      coordinator.syncSession({ driverId: "   ", reportToken }),
    ).resolves.toEqual({ status: "signed_out" });

    expect(loadSDK).not.toHaveBeenCalled();
    expect(reportToken).not.toHaveBeenCalled();
  });

  it("stays unavailable without loading the SDK or reporting when native config is absent or platform unsupported", async () => {
    const iosLoadSDK = vi.fn(async () => createFakeSdk());
    const unconfigured = createCoordinator({
      platform: "ios",
      nativeConfigured: false,
      loadSDK: iosLoadSDK,
    });
    const webLoadSDK = vi.fn(async () => createFakeSdk());
    const unsupported = createCoordinator({
      platform: "web",
      nativeConfigured: true,
      loadSDK: webLoadSDK,
    });
    const reportToken = vi.fn(async () => undefined);

    await expect(
      unconfigured.coordinator.syncSession({
        driverId: "driver-a",
        reportToken,
      }),
    ).resolves.toEqual({ status: "unavailable" });
    await expect(
      unsupported.coordinator.syncSession({
        driverId: "driver-a",
        reportToken,
      }),
    ).resolves.toEqual({ status: "unavailable" });

    expect(iosLoadSDK).not.toHaveBeenCalled();
    expect(webLoadSDK).not.toHaveBeenCalled();
    expect(reportToken).not.toHaveBeenCalled();
  });

  it("does not subscribe or report when iOS permission is DENIED or NOT_DETERMINED", async () => {
    for (const status of [
      AuthorizationStatus.DENIED,
      AuthorizationStatus.NOT_DETERMINED,
    ]) {
      const sdk = createFakeSdk();
      sdk.requestPermission.mockResolvedValueOnce(status);
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reportToken = vi.fn(async () => undefined);

      await expect(
        coordinator.syncSession({ driverId: "driver-a", reportToken }),
      ).resolves.toEqual({ status: "permission_denied" });
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(sdk.onTokenRefresh).not.toHaveBeenCalled();
      expect(reportToken).not.toHaveBeenCalled();
    }
  });

  it("does not subscribe or report when Android 13+ POST_NOTIFICATIONS is denied", async () => {
    platformState.Version = 33;
    permissionsAndroidRequest.mockResolvedValueOnce("denied");
    const sdk = createFakeSdk();
    const { coordinator } = createCoordinator({ platform: "android", sdk });
    const reportToken = vi.fn(async () => undefined);

    await expect(
      coordinator.syncSession({ driverId: "driver-a", reportToken }),
    ).resolves.toEqual({ status: "permission_denied" });

    expect(permissionsAndroidRequest).toHaveBeenCalledTimes(1);
    expect(sdk.getToken).not.toHaveBeenCalled();
    expect(sdk.onTokenRefresh).not.toHaveBeenCalled();
    expect(reportToken).not.toHaveBeenCalled();
  });

  it("returns registration_failed without reporting when loadSDK or getToken rejects", async () => {
    const loadFailed = createCoordinator({
      loadSDK: async () => {
        throw new Error("module missing");
      },
    });
    const reportToken = vi.fn(async () => undefined);

    await expect(
      loadFailed.coordinator.syncSession({ driverId: "driver-a", reportToken }),
    ).resolves.toEqual({ status: "registration_failed" });
    expect(reportToken).not.toHaveBeenCalled();

    const sdk = createFakeSdk();
    sdk.getToken.mockRejectedValueOnce(new Error("fcm unavailable"));
    const tokenFailed = createCoordinator({ sdk });

    await expect(
      tokenFailed.coordinator.syncSession({
        driverId: "driver-a",
        reportToken,
      }),
    ).resolves.toEqual({ status: "registration_failed" });
    expect(reportToken).not.toHaveBeenCalled();
  });
});

describe("createDriverPushSessionCoordinator: logout and identity switch races", () => {
  it("supersedes an in-flight registration on logout without reporting and cleans up the token", async () => {
    const { sdk, coordinator } = createCoordinator();
    const tokenA = createDeferred<string>();
    sdk.getToken.mockReturnValueOnce(tokenA.promise);
    const reportA = vi.fn(async () => undefined);

    const syncA = coordinator.syncSession({
      driverId: "driver-a",
      sessionEpoch: 1,
      reportToken: reportA,
    });
    await flush();

    await expect(coordinator.syncSession(null)).resolves.toEqual({
      status: "signed_out",
    });
    tokenA.resolve("token-stale-a");
    await expect(syncA).resolves.toEqual({ status: "superseded" });

    expect(reportA).not.toHaveBeenCalled();
    expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
    expect(sdk.removeNativeListener).toHaveBeenCalledTimes(1);
    expect(sdk.deleteToken).toHaveBeenCalledTimes(1);
  });

  it("prevents a delayed initial registration for driver A from reporting to driver A or B after direct switch", async () => {
    const { sdk, coordinator } = createCoordinator();
    const tokenA = createDeferred<string>();
    sdk.getToken
      .mockReturnValueOnce(tokenA.promise)
      .mockResolvedValueOnce("token-b");
    const reportA = vi.fn(async () => undefined);
    const reportB = vi.fn(async () => undefined);

    const syncA = coordinator.syncSession({
      driverId: "driver-a",
      sessionEpoch: 1,
      reportToken: reportA,
    });
    await flush();

    const syncB = coordinator.syncSession({
      driverId: "driver-b",
      sessionEpoch: 2,
      reportToken: reportB,
    });
    await flush();

    tokenA.resolve("token-stale-a");

    await expect(syncA).resolves.toEqual({ status: "superseded" });
    await expect(syncB).resolves.toEqual({ status: "reported" });
    expect(reportA).not.toHaveBeenCalled();
    expect(reportB).toHaveBeenCalledTimes(1);
    expect(reportB).toHaveBeenCalledWith({
      driverId: "driver-b",
      token: "token-b",
      source: "register",
    });
  });

  it("drops a delayed token refresh from driver A across logout and login as driver B", async () => {
    const { sdk, coordinator } = createCoordinator();
    const reportA = vi.fn(async () => undefined);
    const reportB = vi.fn(async () => undefined);

    await expect(
      coordinator.syncSession({
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken: reportA,
      }),
    ).resolves.toEqual({ status: "reported" });
    await flush();

    const refreshA = sdk.onTokenRefresh.mock.calls[0][1];
    const delayedRefreshA = createDeferred<string>();
    sdk.getToken.mockReturnValueOnce(delayedRefreshA.promise);
    refreshA("token-stale-refresh-a");
    await flush();

    await expect(coordinator.syncSession(null)).resolves.toEqual({
      status: "signed_out",
    });
    sdk.getToken.mockResolvedValueOnce("token-b");
    await expect(
      coordinator.syncSession({
        driverId: "driver-b",
        sessionEpoch: 2,
        reportToken: reportB,
      }),
    ).resolves.toEqual({ status: "reported" });
    await flush();

    delayedRefreshA.resolve("token-stale-refresh-a");
    await flush();

    expect(reportA).toHaveBeenCalledTimes(1);
    expect(reportB).toHaveBeenCalledTimes(1);
    expect(reportB).toHaveBeenCalledWith({
      driverId: "driver-b",
      token: "token-b",
      source: "register",
    });

    const refreshB = sdk.onTokenRefresh.mock.calls[1][1];
    sdk.getToken.mockResolvedValueOnce("token-b-rotated");
    refreshB("token-b-rotated");
    await flush();

    expect(reportB).toHaveBeenLastCalledWith({
      driverId: "driver-b",
      token: "token-b-rotated",
      source: "refresh",
    });
  });

  it("switches cleanly when driverId changes or when sessionEpoch increments for the same driverId", async () => {
    const { sdk, coordinator } = createCoordinator();
    const reportA1 = vi.fn(async () => undefined);
    const reportA2 = vi.fn(async () => undefined);
    const reportB = vi.fn(async () => undefined);

    await expect(
      coordinator.syncSession({
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken: reportA1,
      }),
    ).resolves.toEqual({ status: "reported" });
    await flush();

    sdk.getToken.mockResolvedValueOnce("token-a2");
    await expect(
      coordinator.syncSession({
        driverId: "driver-a",
        sessionEpoch: 2,
        reportToken: reportA2,
      }),
    ).resolves.toEqual({ status: "reported" });
    await flush();

    sdk.getToken.mockResolvedValueOnce("token-b");
    await expect(
      coordinator.syncSession({
        driverId: "driver-b",
        sessionEpoch: 3,
        reportToken: reportB,
      }),
    ).resolves.toEqual({ status: "reported" });

    expect(sdk.deleteToken).toHaveBeenCalledTimes(2);
    expect(reportA1).toHaveBeenCalledTimes(1);
    expect(reportA2).toHaveBeenCalledWith({
      driverId: "driver-a",
      token: "token-a2",
      source: "register",
    });
    expect(reportB).toHaveBeenCalledWith({
      driverId: "driver-b",
      token: "token-b",
      source: "register",
    });
  });

  it("ignores late resolve and late reject from driver A's in-flight reportToken after switching to driver B", async () => {
    for (const settle of ["resolve", "reject"] as const) {
      const onError = vi.fn();
      const { sdk, coordinator } = createCoordinator({ onError });

      const reportADeferred = createDeferred<void>();
      const reportA = vi.fn(() => reportADeferred.promise);
      const reportB = vi.fn(async () => undefined);

      const syncA = coordinator.syncSession({
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken: reportA,
      });
      await flush();

      // Queue a refresh for A while A's initial report is still in flight.
      const refreshA = sdk.onTokenRefresh.mock.calls[0][1];
      sdk.getToken.mockResolvedValueOnce("token-a-queued");
      refreshA("token-a-queued");
      await flush();

      sdk.getToken.mockResolvedValueOnce("token-b");
      await expect(
        coordinator.syncSession({
          driverId: "driver-b",
          sessionEpoch: 2,
          reportToken: reportB,
        }),
      ).resolves.toEqual({ status: "reported" });

      if (settle === "resolve") {
        reportADeferred.resolve(undefined);
      } else {
        reportADeferred.reject(new Error("late failure token-initial"));
      }

      await expect(syncA).resolves.toEqual({ status: "superseded" });
      await flush();

      expect(reportA).toHaveBeenCalledTimes(1);
      expect(reportB).toHaveBeenCalledTimes(1);
      expect(reportB).toHaveBeenCalledWith({
        driverId: "driver-b",
        token: "token-b",
        source: "register",
      });
      expect(onError).not.toHaveBeenCalled();
    }
  });
});

describe("createDriverPushSessionCoordinator: deduplication, failure retry, and serialization", () => {
  it("skips duplicate already-reported tokens and coalesces duplicate in-flight refresh notifications", async () => {
    const { sdk, coordinator } = createCoordinator();
    const reportDeferred = createDeferred<void>();
    const reportToken = vi.fn(() => reportDeferred.promise);

    const syncPromise = coordinator.syncSession({
      driverId: "driver-a",
      sessionEpoch: 1,
      reportToken,
    });
    await flush();

    const refresh = sdk.onTokenRefresh.mock.calls[0][1];
    sdk.getToken.mockResolvedValueOnce("token-initial");
    refresh("token-initial");
    await flush();

    expect(reportToken).toHaveBeenCalledTimes(1);
    reportDeferred.resolve(undefined);
    await expect(syncPromise).resolves.toEqual({ status: "reported" });
    await flush();

    sdk.getToken.mockResolvedValueOnce("token-initial");
    refresh("token-initial");
    await flush();

    expect(reportToken).toHaveBeenCalledTimes(1);
  });

  it("does not record failed initial or rotated tokens as reported and retries on subsequent sync or refresh", async () => {
    const onError = vi.fn();
    const { sdk, coordinator } = createCoordinator({ onError });
    const reportToken = vi
      .fn<(input: DriverPushTokenReportInput) => Promise<void>>()
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce(undefined);

    const session = {
      driverId: "driver-a",
      sessionEpoch: 1,
      reportToken,
    };

    const first = await coordinator.syncSession(session);
    expect(first).toEqual({
      status: "report_failed",
      message: "Driver push token reporting failed",
    });
    await flush();

    // Refresh with the same token retries because the failed initial report was not recorded.
    const refresh = sdk.onTokenRefresh.mock.calls[0][1];
    sdk.getToken.mockResolvedValueOnce("token-initial");
    refresh("token-initial");
    await flush();

    expect(reportToken).toHaveBeenCalledTimes(2);
    // Once succeeded, repeating the same token is skipped.
    sdk.getToken.mockResolvedValueOnce("token-initial");
    refresh("token-initial");
    await flush();
    expect(reportToken).toHaveBeenCalledTimes(2);

    // Rotate to token-2 which fails; foreground syncSession retries and succeeds.
    sdk.getToken.mockResolvedValueOnce("token-2");
    refresh("token-2");
    await flush();
    expect(reportToken).toHaveBeenCalledTimes(3);
    expect(onError).toHaveBeenCalledTimes(2);

    sdk.getToken.mockResolvedValueOnce("token-2");
    await expect(coordinator.syncSession(session)).resolves.toEqual({
      status: "reported",
    });
    expect(reportToken).toHaveBeenCalledTimes(4);
    expect(reportToken).toHaveBeenLastCalledWith({
      driverId: "driver-a",
      token: "token-2",
      source: "register",
    });
  });

  it("serializes overlapping refreshes so token-1 finishes, token-2 is coalesced, and token-3 reports last", async () => {
    const { sdk, coordinator } = createCoordinator();
    const firstReport = createDeferred<void>();
    const calls: DriverPushTokenReportInput[] = [];
    const reportToken = vi.fn((input: DriverPushTokenReportInput) => {
      calls.push(input);
      if (calls.length === 1) return firstReport.promise;
      return Promise.resolve();
    });

    const syncPromise = coordinator.syncSession({
      driverId: "driver-a",
      sessionEpoch: 1,
      reportToken,
    });
    await flush();

    const refresh = sdk.onTokenRefresh.mock.calls[0][1];
    sdk.getToken.mockResolvedValueOnce("token-2");
    refresh("token-2");
    await flush();

    sdk.getToken.mockResolvedValueOnce("token-3");
    refresh("token-3");
    await flush();

    expect(calls).toEqual([
      { driverId: "driver-a", token: "token-initial", source: "register" },
    ]);

    firstReport.resolve(undefined);
    await expect(syncPromise).resolves.toEqual({ status: "reported" });
    await flush();

    expect(calls).toEqual([
      { driverId: "driver-a", token: "token-initial", source: "register" },
      { driverId: "driver-a", token: "token-3", source: "refresh" },
    ]);
  });
});

describe("createDriverPushSessionCoordinator: generation guards and token redaction", () => {
  it("preserves driver-push.ts generation guard when driver A's deferred logout loadSDK finishes after driver B registers", async () => {
    const sdkA = createFakeSdk();
    const sdkB = createFakeSdk();
    sdkB.getToken.mockResolvedValue("token-b");
    const loadADeferred = createDeferred<DriverPushRegistrationSDK>();
    let loadCount = 0;
    const loadSDK = vi.fn(() => {
      loadCount += 1;
      return loadCount === 1 ? loadADeferred.promise : Promise.resolve(sdkB);
    });
    const { coordinator } = createCoordinator({ loadSDK });
    const reportA = vi.fn(async () => undefined);
    const reportB = vi.fn(async () => undefined);

    const syncA = coordinator.syncSession({
      driverId: "driver-a",
      sessionEpoch: 1,
      reportToken: reportA,
    });
    await flush();

    const logoutA = coordinator.syncSession(null);
    await flush();

    await expect(
      coordinator.syncSession({
        driverId: "driver-b",
        sessionEpoch: 2,
        reportToken: reportB,
      }),
    ).resolves.toEqual({ status: "reported" });

    loadADeferred.resolve(sdkA);
    await expect(syncA).resolves.toEqual({ status: "superseded" });
    await expect(logoutA).resolves.toEqual({ status: "signed_out" });

    expect(sdkA.deleteToken).not.toHaveBeenCalled();
    expect(sdkB.deleteToken).not.toHaveBeenCalled();
    expect(reportA).not.toHaveBeenCalled();
    expect(reportB).toHaveBeenCalledWith({
      driverId: "driver-b",
      token: "token-b",
      source: "register",
    });
  });

  it("preserves driver-push.ts pendingDeletes barrier so driver B waits for driver A's deleteToken before fetching", async () => {
    const sdk = createFakeSdk();
    const deleteDeferred = createDeferred<void>();
    sdk.deleteToken.mockReturnValueOnce(deleteDeferred.promise);
    const { coordinator } = createCoordinator({ sdk });
    const reportA = vi.fn(async () => undefined);
    const reportB = vi.fn(async () => undefined);

    await expect(
      coordinator.syncSession({
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken: reportA,
      }),
    ).resolves.toEqual({ status: "reported" });

    const logoutA = coordinator.syncSession(null);
    await flush();

    sdk.getToken.mockClear();
    sdk.getToken.mockResolvedValueOnce("token-b");
    const syncB = coordinator.syncSession({
      driverId: "driver-b",
      sessionEpoch: 2,
      reportToken: reportB,
    });
    await flush();

    expect(sdk.getToken).not.toHaveBeenCalled();
    expect(reportB).not.toHaveBeenCalled();

    deleteDeferred.resolve(undefined);
    await expect(logoutA).resolves.toEqual({ status: "signed_out" });
    await expect(syncB).resolves.toEqual({ status: "reported" });

    expect(sdk.getToken).toHaveBeenCalledTimes(1);
    expect(reportB).toHaveBeenCalledWith({
      driverId: "driver-b",
      token: "token-b",
      source: "register",
    });
  });

  it("disposes by tearing down listeners without deleteToken, blocks late in-flight delivery, and rejects later syncSession calls", async () => {
    const { sdk, coordinator } = createCoordinator();
    const reportToken = vi.fn(async () => undefined);

    await expect(
      coordinator.syncSession({
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      }),
    ).resolves.toEqual({ status: "reported" });
    await flush();

    const refresh = sdk.onTokenRefresh.mock.calls[0][1];
    const delayedRefresh = createDeferred<string>();
    sdk.getToken.mockReturnValueOnce(delayedRefresh.promise);
    refresh("token-late-after-dispose");
    await flush();

    await coordinator.dispose();

    delayedRefresh.resolve("token-late-after-dispose");
    await flush();

    expect(sdk.removeNativeListener).toHaveBeenCalledTimes(1);
    expect(sdk.deleteToken).not.toHaveBeenCalled();

    await expect(
      coordinator.syncSession({
        driverId: "driver-b",
        sessionEpoch: 2,
        reportToken,
      }),
    ).resolves.toEqual({ status: "disposed" });
    expect(reportToken).toHaveBeenCalledTimes(1);
  });

  it("redacts raw, URL-encoded, JSON, Bearer, and error-code token leaks on both register and refresh failures", async () => {
    const rawToken = "fcm_tok/secret+value=123:abc";
    const encodedToken = encodeURIComponent(rawToken);
    const bearerSecret = "Bearer super-secret-bearer-token";
    const events: DriverPushSessionErrorEvent[] = [];
    const sdk = createFakeSdk();
    sdk.getToken.mockResolvedValueOnce(rawToken);

    const { coordinator } = createCoordinator({
      sdk,
      onError: (event) => events.push(event),
    });

    const registerErr = Object.assign(
      new Error(
        `POST failed token=${rawToken} enc=${encodedToken} body={"pushToken":"${rawToken}"} auth=${bearerSecret}`,
      ),
      { code: `ERR_${rawToken}`, statusCode: 500 },
    );
    const refreshErr = Object.assign(
      new Error(
        `Refresh failed {"fcm_token":"${rawToken}"} url=?deviceToken=${encodedToken} ${bearerSecret}`,
      ),
      { code: `CODE_${encodedToken}`, status: 503 },
    );
    const reportToken = vi
      .fn<(input: DriverPushTokenReportInput) => Promise<void>>()
      .mockRejectedValueOnce(registerErr)
      .mockRejectedValueOnce(refreshErr);

    const registerResult = await coordinator.syncSession({
      driverId: "driver-a",
      sessionEpoch: 1,
      reportToken,
    });
    expect(registerResult.status).toBe("report_failed");
    if (registerResult.status === "report_failed") {
      expect(registerResult.message).not.toContain(rawToken);
      expect(registerResult.message).not.toContain(encodedToken);
      expect(registerResult.message).not.toContain("super-secret-bearer-token");
    }

    await flush();
    const refresh = sdk.onTokenRefresh.mock.calls[0][1];
    sdk.getToken.mockResolvedValueOnce(rawToken);
    refresh(rawToken);
    await flush();

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      driverId: "driver-a",
      source: "register",
      statusCode: 500,
    });
    expect(events[1]).toMatchObject({
      driverId: "driver-a",
      source: "refresh",
      statusCode: 503,
    });
    for (const event of events) {
      const serialized = JSON.stringify(event);
      expect(serialized).not.toContain(rawToken);
      expect(serialized).not.toContain(encodedToken);
      expect(serialized).not.toContain("super-secret-bearer-token");
    }
  });
});

describe("createDriverPushSessionCoordinator: Codex2 review round regressions (R1–R4)", () => {
  it("R1-A: blocks a queued refresh from reporting after permission becomes denied and recovers when re-granted", async () => {
    const { sdk, registration, coordinator } = createCoordinator();
    const firstReport = createDeferred<void>();
    const calls: DriverPushTokenReportInput[] = [];
    const reportToken = vi.fn((input: DriverPushTokenReportInput) => {
      calls.push(input);
      if (calls.length === 1) return firstReport.promise;
      return Promise.resolve();
    });
    const session = {
      driverId: "driver-a",
      sessionEpoch: 1,
      reportToken,
    };

    sdk.getToken.mockResolvedValueOnce("v1");
    const syncPromise = coordinator.syncSession(session);
    await flush();

    const refresh = sdk.onTokenRefresh.mock.calls[0][1];
    sdk.getToken.mockResolvedValueOnce("v2");
    refresh("v2");
    await flush();

    sdk.hasPermission.mockResolvedValue(AuthorizationStatus.DENIED);
    sdk.requestPermission.mockResolvedValue(AuthorizationStatus.DENIED);
    await expect(registration.permission.getStatus()).resolves.toBe("denied");

    firstReport.resolve(undefined);
    await expect(syncPromise).resolves.toEqual({ status: "reported" });
    await flush();

    expect(reportToken).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([
      { driverId: "driver-a", token: "v1", source: "register" },
    ]);

    await expect(coordinator.syncSession(session)).resolves.toEqual({
      status: "permission_denied",
    });
    expect(reportToken).toHaveBeenCalledTimes(1);

    sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
    sdk.requestPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
    sdk.getToken.mockResolvedValueOnce("v2");
    await expect(coordinator.syncSession(session)).resolves.toEqual({
      status: "reported",
    });
    expect(reportToken).toHaveBeenCalledTimes(2);
    expect(calls[1]).toEqual({
      driverId: "driver-a",
      token: "v2",
      source: "register",
    });
  });

  it("R1-B: checks permission on foreground same-session sync, blocks refresh while denied, and recovers when restored", async () => {
    const { sdk, coordinator } = createCoordinator();
    const calls: DriverPushTokenReportInput[] = [];
    const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
      calls.push(input);
    });
    const session = {
      driverId: "driver-a",
      sessionEpoch: 1,
      reportToken,
    };

    sdk.getToken.mockResolvedValueOnce("v1");
    await expect(coordinator.syncSession(session)).resolves.toEqual({
      status: "reported",
    });
    await flush();

    sdk.hasPermission.mockResolvedValue(AuthorizationStatus.DENIED);
    sdk.requestPermission.mockResolvedValue(AuthorizationStatus.DENIED);
    await expect(coordinator.syncSession(session)).resolves.toEqual({
      status: "permission_denied",
    });

    const refresh = sdk.onTokenRefresh.mock.calls[0][1];
    sdk.getToken.mockClear();
    refresh("v2-while-denied");
    await flush();

    expect(sdk.getToken).not.toHaveBeenCalled();
    expect(reportToken).toHaveBeenCalledTimes(1);

    sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
    sdk.requestPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
    sdk.getToken.mockResolvedValueOnce("v2");
    await expect(coordinator.syncSession(session)).resolves.toEqual({
      status: "reported",
    });
    expect(calls).toEqual([
      { driverId: "driver-a", token: "v1", source: "register" },
      { driverId: "driver-a", token: "v2", source: "register" },
    ]);

    sdk.getToken.mockResolvedValueOnce("v3");
    refresh("v3");
    await flush();
    expect(calls).toEqual([
      { driverId: "driver-a", token: "v1", source: "register" },
      { driverId: "driver-a", token: "v2", source: "register" },
      { driverId: "driver-a", token: "v3", source: "refresh" },
    ]);
  });

  it("R1-C: preserves logout queue drop, continuous-authorization delivery, and Android 13+ permission contract", async () => {
    // Control 1: logout drops queued v2.
    {
      const { sdk, coordinator } = createCoordinator();
      const firstReport = createDeferred<void>();
      const reportToken = vi.fn(() => firstReport.promise);
      sdk.getToken.mockResolvedValueOnce("v1");
      const syncPromise = coordinator.syncSession({
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      });
      await flush();

      const refresh = sdk.onTokenRefresh.mock.calls[0][1];
      sdk.getToken.mockResolvedValueOnce("v2");
      refresh("v2");
      await flush();

      await expect(coordinator.syncSession(null)).resolves.toEqual({
        status: "signed_out",
      });
      firstReport.resolve(undefined);
      await expect(syncPromise).resolves.toEqual({ status: "superseded" });
      await flush();
      expect(reportToken).toHaveBeenCalledTimes(1);
    }

    // Control 2: continuous authorization delivers queued v2.
    {
      const { sdk, coordinator } = createCoordinator();
      const firstReport = createDeferred<void>();
      const calls: DriverPushTokenReportInput[] = [];
      const reportToken = vi.fn((input: DriverPushTokenReportInput) => {
        calls.push(input);
        if (calls.length === 1) return firstReport.promise;
        return Promise.resolve();
      });
      sdk.getToken.mockResolvedValueOnce("v1");
      const syncPromise = coordinator.syncSession({
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      });
      await flush();

      const refresh = sdk.onTokenRefresh.mock.calls[0][1];
      sdk.getToken.mockResolvedValueOnce("v2");
      refresh("v2");
      await flush();

      firstReport.resolve(undefined);
      await expect(syncPromise).resolves.toEqual({ status: "reported" });
      await flush();
      expect(calls).toEqual([
        { driverId: "driver-a", token: "v1", source: "register" },
        { driverId: "driver-a", token: "v2", source: "refresh" },
      ]);
    }

    // Android 13+ permission contract preserved.
    {
      platformState.Version = 33;
      permissionsAndroidCheck.mockResolvedValue(true);
      permissionsAndroidRequest.mockResolvedValue("granted");
      const sdk = createFakeSdk();
      const { coordinator } = createCoordinator({ platform: "android", sdk });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      sdk.getToken.mockResolvedValueOnce("android-v1");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      await flush();

      sdk.hasPermission.mockClear();
      permissionsAndroidCheck.mockResolvedValue(false);
      permissionsAndroidRequest.mockResolvedValue("denied");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "permission_denied",
      });
      expect(permissionsAndroidCheck).toHaveBeenCalledWith(
        "android.permission.POST_NOTIFICATIONS",
      );
      expect(sdk.hasPermission).not.toHaveBeenCalled();

      const refresh = sdk.onTokenRefresh.mock.calls[0][1];
      sdk.getToken.mockClear();
      refresh("android-v2-denied");
      await flush();
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(reportToken).toHaveBeenCalledTimes(1);

      permissionsAndroidCheck.mockResolvedValue(true);
      permissionsAndroidRequest.mockResolvedValue("granted");
      sdk.getToken.mockResolvedValueOnce("android-v2");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      expect(reportToken).toHaveBeenCalledTimes(2);
    }
  });

  it("R2-A: does not let a slow retry syncSession getToken(v1) overwrite a newer refresh v2 that already succeeded", async () => {
    const { sdk, coordinator } = createCoordinator();
    const calls: Array<{ input: DriverPushTokenReportInput; ok: boolean }> = [];
    let attempt = 0;
    const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
      attempt += 1;
      if (attempt === 1) {
        calls.push({ input, ok: false });
        throw new Error("initial failure");
      }
      calls.push({ input, ok: true });
    });
    const session = {
      driverId: "driver-a",
      sessionEpoch: 1,
      reportToken,
    };

    sdk.getToken.mockResolvedValueOnce("v1");
    await expect(coordinator.syncSession(session)).resolves.toEqual({
      status: "report_failed",
      message: "Driver push token reporting failed",
    });
    await flush();

    const delayedV1 = createDeferred<string>();
    sdk.getToken.mockReturnValueOnce(delayedV1.promise);
    const retrySync = coordinator.syncSession(session);
    await flush();

    const refresh = sdk.onTokenRefresh.mock.calls[0][1];
    sdk.getToken.mockResolvedValue("v2");
    refresh("v2");
    await flush();

    delayedV1.resolve("v1");
    await expect(retrySync).resolves.toEqual({ status: "superseded" });
    await flush();

    expect(calls).toEqual([
      {
        input: { driverId: "driver-a", token: "v1", source: "register" },
        ok: false,
      },
      {
        input: { driverId: "driver-a", token: "v2", source: "refresh" },
        ok: true,
      },
    ]);

    const requestCallsBefore = sdk.requestPermission.mock.calls.length;
    await expect(coordinator.syncSession(session)).resolves.toEqual({
      status: "already_reported",
    });
    expect(sdk.requestPermission).toHaveBeenCalledTimes(requestCallsBefore);
    expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
    expect(reportToken).toHaveBeenCalledTimes(2);

    sdk.getToken.mockResolvedValueOnce("v2");
    refresh("v2");
    await flush();
    expect(reportToken).toHaveBeenCalledTimes(2);
  });

  it("R2-B: drops an older same-generation native refresh getToken(v2) when a newer refresh(v3) already delivered", async () => {
    const { sdk, coordinator } = createCoordinator();
    const calls: DriverPushTokenReportInput[] = [];
    const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
      calls.push(input);
    });

    sdk.getToken.mockResolvedValueOnce("v1");
    await expect(
      coordinator.syncSession({
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      }),
    ).resolves.toEqual({ status: "reported" });
    await flush();

    const refresh = sdk.onTokenRefresh.mock.calls[0][1];
    const delayedV2 = createDeferred<string>();
    sdk.getToken.mockReturnValueOnce(delayedV2.promise);
    refresh("v2");
    await flush();

    sdk.getToken.mockResolvedValueOnce("v3");
    refresh("v3");
    await flush();

    delayedV2.resolve("v2");
    await flush();

    expect(calls).toEqual([
      { driverId: "driver-a", token: "v1", source: "register" },
      { driverId: "driver-a", token: "v3", source: "refresh" },
    ]);

    sdk.getToken.mockResolvedValueOnce("v3");
    refresh("v3");
    await flush();
    expect(calls).toHaveLength(2);

    sdk.getToken.mockResolvedValueOnce("v4");
    refresh("v4");
    await flush();
    expect(calls).toEqual([
      { driverId: "driver-a", token: "v1", source: "register" },
      { driverId: "driver-a", token: "v3", source: "refresh" },
      { driverId: "driver-a", token: "v4", source: "refresh" },
    ]);
  });

  it("R2-C: keeps earlier refresh deliverable when a newer fetch rejects, keeps report failures retryable, and preserves cross-generation switching", async () => {
    const { sdk, coordinator } = createCoordinator();
    const calls: DriverPushTokenReportInput[] = [];
    let failV3Once = true;
    const reportTokenA = vi.fn(async (input: DriverPushTokenReportInput) => {
      if (input.token === "v3" && failV3Once) {
        failV3Once = false;
        throw new Error("transient error");
      }
      calls.push(input);
    });
    const sessionA = {
      driverId: "driver-a",
      sessionEpoch: 1,
      reportToken: reportTokenA,
    };

    sdk.getToken.mockResolvedValueOnce("v1");
    await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
      status: "reported",
    });
    await flush();

    const refreshA = sdk.onTokenRefresh.mock.calls[0][1];
    const delayedV2 = createDeferred<string>();
    sdk.getToken.mockReturnValueOnce(delayedV2.promise);
    refreshA("v2");
    await flush();

    sdk.getToken.mockRejectedValueOnce(new Error("native fetch failed"));
    refreshA("v-failed");
    await flush();

    delayedV2.resolve("v2");
    await flush();
    expect(calls).toEqual([
      { driverId: "driver-a", token: "v1", source: "register" },
      { driverId: "driver-a", token: "v2", source: "refresh" },
    ]);

    sdk.getToken.mockResolvedValueOnce("v3");
    refreshA("v3");
    await flush();
    expect(calls).toHaveLength(2);

    sdk.getToken.mockResolvedValueOnce("v3");
    await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
      status: "reported",
    });
    expect(calls[2]).toEqual({
      driverId: "driver-a",
      token: "v3",
      source: "register",
    });

    const reportTokenB = vi.fn(async () => undefined);
    sdk.getToken.mockResolvedValueOnce("b-v1");
    await expect(
      coordinator.syncSession({
        driverId: "driver-b",
        sessionEpoch: 2,
        reportToken: reportTokenB,
      }),
    ).resolves.toEqual({ status: "reported" });
    expect(reportTokenB).toHaveBeenCalledWith({
      driverId: "driver-b",
      token: "b-v1",
      source: "register",
    });
  });

  it("R3: redacts generic token fields, api-client secret fields, unsafe error codes, plain thrown objects, and historical tokens across both outputs", async () => {
    const querySecret = "synth-query-val-999";
    const jsonSecret = "synth-json-val-888";
    const regCodeSecret = "code-777";
    const codeSecret = "synth-code-666";
    const t1 = "opaque-history-token-T1";
    const t2 = "opaque-history-token-T2";
    const t3 = "opaque-history-token-T3";
    const events: DriverPushSessionErrorEvent[] = [];
    const sdk = createFakeSdk();

    const { coordinator } = createCoordinator({
      sdk,
      onError: (event) => events.push(event),
    });

    const registerErr = Object.assign(
      new Error(
        `GET /push?token=${querySecret} body={"token":"${jsonSecret}"} extra={"registrationCode":"${regCodeSecret}"}`,
      ),
      { code: `ERR?token=${codeSecret}`, statusCode: 400 },
    );
    const refreshErr = Object.assign(
      new Error(
        `POST /push?token=${querySecret} body={"token":"${jsonSecret}"} extra={"registrationCode":"${regCodeSecret}"}`,
      ),
      { code: "PUSH_GATEWAY_TIMEOUT", status: 504 },
    );

    const reportToken = vi
      .fn<(input: DriverPushTokenReportInput) => Promise<void>>()
      .mockRejectedValueOnce(registerErr)
      .mockRejectedValueOnce(refreshErr)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce({ token: t1 })
      .mockRejectedValueOnce(new Error(`conflict with ${t1}`));

    const session = {
      driverId: "driver-a",
      sessionEpoch: 1,
      reportToken,
    };

    sdk.getToken.mockResolvedValueOnce("init-token");
    const regFail = await coordinator.syncSession(session);
    expect(regFail.status).toBe("report_failed");
    if (regFail.status === "report_failed") {
      for (const secret of [
        querySecret,
        jsonSecret,
        regCodeSecret,
        codeSecret,
      ]) {
        expect(regFail.message).not.toContain(secret);
      }
    }

    const refresh = sdk.onTokenRefresh.mock.calls[0][1];
    sdk.getToken.mockResolvedValueOnce("init-token");
    refresh("init-token");
    await flush();

    // Succeed T1 and T2, then fail T3 with a plain object { token: T1 } and with an Error mentioning T1.
    sdk.getToken.mockResolvedValueOnce(t1);
    refresh(t1);
    await flush();

    sdk.getToken.mockResolvedValueOnce(t2);
    refresh(t2);
    await flush();

    sdk.getToken.mockResolvedValueOnce(t3);
    refresh(t3);
    await flush();

    sdk.getToken.mockResolvedValueOnce(t3);
    const t3RetryFail = await coordinator.syncSession(session);
    expect(t3RetryFail.status).toBe("report_failed");
    if (t3RetryFail.status === "report_failed") {
      for (const secret of [t1, t2, t3]) {
        expect(t3RetryFail.message).not.toContain(secret);
      }
    }

    expect(events).toHaveLength(4);
    expect(events[0].code).toBeUndefined();
    expect(events[1].code).toBeUndefined();
    expect(events[1].statusCode).toBe(504);
    expect(events[1].message).toBe("Driver push token reporting failed");
    expect(events[2].message).toBe("Driver push token reporting failed");
    for (const event of events) {
      const serialized = JSON.stringify(event);
      for (const secret of [
        querySecret,
        jsonSecret,
        regCodeSecret,
        codeSecret,
        t1,
        t2,
        t3,
      ]) {
        expect(serialized).not.toContain(secret);
      }
    }
  });

  it("R4: makes dispose({ unregister: true }) idempotent so a stale coordinator cannot tear down a successor on the same registration", async () => {
    // Case 1: A.dispose({ unregister: true }) -> B active -> A.dispose({ unregister: true }) again.
    {
      const sdk = createFakeSdk();
      const registration = createDriverPushRegistration({
        platform: "ios",
        nativeConfigured: true,
        loadSDK: async () => sdk,
      });
      const coordA = createDriverPushSessionCoordinator({ registration });
      const reportA = vi.fn(async () => undefined);

      sdk.getToken.mockResolvedValueOnce("a-v1");
      await expect(
        coordA.syncSession({
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken: reportA,
        }),
      ).resolves.toEqual({ status: "reported" });
      await coordA.dispose({ unregister: true });
      expect(sdk.removeNativeListener).toHaveBeenCalledTimes(1);
      expect(sdk.deleteToken).toHaveBeenCalledTimes(1);

      const coordB = createDriverPushSessionCoordinator({ registration });
      const reportB = vi.fn(async () => undefined);
      const sessionB = {
        driverId: "driver-b",
        sessionEpoch: 2,
        reportToken: reportB,
      };
      sdk.getToken.mockResolvedValueOnce("b-v1");
      await expect(coordB.syncSession(sessionB)).resolves.toEqual({
        status: "reported",
      });
      const refreshB = sdk.onTokenRefresh.mock.calls[1][1];
      sdk.getToken.mockResolvedValueOnce("b-v2");
      refreshB("b-v2");
      await flush();

      await coordA.dispose({ unregister: true });

      expect(sdk.removeNativeListener).toHaveBeenCalledTimes(1);
      expect(sdk.deleteToken).toHaveBeenCalledTimes(1);

      sdk.getToken.mockResolvedValue("b-v3");
      refreshB("b-v3");
      await flush();
      expect(reportB).toHaveBeenCalledTimes(3);
      expect(reportB).toHaveBeenLastCalledWith({
        driverId: "driver-b",
        token: "b-v3",
        source: "refresh",
      });
      await expect(coordB.syncSession(sessionB)).resolves.toEqual({
        status: "already_reported",
      });
      expect(reportB).toHaveBeenCalledTimes(3);
    }

    // Case 2: A.dispose() without unregister -> B active -> A.dispose({ unregister: true }).
    {
      const sdk = createFakeSdk();
      const registration = createDriverPushRegistration({
        platform: "ios",
        nativeConfigured: true,
        loadSDK: async () => sdk,
      });
      const coordA = createDriverPushSessionCoordinator({ registration });
      sdk.getToken.mockResolvedValueOnce("a-v1");
      await expect(
        coordA.syncSession({
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken: vi.fn(async () => undefined),
        }),
      ).resolves.toEqual({ status: "reported" });
      await coordA.dispose();
      expect(sdk.deleteToken).not.toHaveBeenCalled();

      const coordB = createDriverPushSessionCoordinator({ registration });
      const reportB = vi.fn(async () => undefined);
      sdk.getToken.mockResolvedValueOnce("b-v1");
      await expect(
        coordB.syncSession({
          driverId: "driver-b",
          sessionEpoch: 2,
          reportToken: reportB,
        }),
      ).resolves.toEqual({ status: "reported" });

      await coordA.dispose({ unregister: true });
      expect(sdk.removeNativeListener).toHaveBeenCalledTimes(1);
      expect(sdk.deleteToken).not.toHaveBeenCalled();

      const refreshB = sdk.onTokenRefresh.mock.calls[1][1];
      sdk.getToken.mockResolvedValueOnce("b-v2");
      refreshB("b-v2");
      await flush();
      expect(reportB).toHaveBeenLastCalledWith({
        driverId: "driver-b",
        token: "b-v2",
        source: "refresh",
      });
    }

    // Case 3: Concurrent double A.dispose({ unregister: true }) calls unregister only once.
    {
      const sdk = createFakeSdk();
      const deleteDeferred = createDeferred<void>();
      sdk.deleteToken.mockReturnValueOnce(deleteDeferred.promise);
      const registration = createDriverPushRegistration({
        platform: "ios",
        nativeConfigured: true,
        loadSDK: async () => sdk,
      });
      const coordA = createDriverPushSessionCoordinator({ registration });
      sdk.getToken.mockResolvedValueOnce("a-v1");
      await expect(
        coordA.syncSession({
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken: vi.fn(async () => undefined),
        }),
      ).resolves.toEqual({ status: "reported" });

      const d1 = coordA.dispose({ unregister: true });
      const d2 = coordA.dispose({ unregister: true });
      await flush();
      expect(sdk.deleteToken).toHaveBeenCalledTimes(1);

      deleteDeferred.resolve(undefined);
      await Promise.all([d1, d2]);
      expect(sdk.deleteToken).toHaveBeenCalledTimes(1);
    }
  });
});

describe("createDriverPushSessionCoordinator: Codex2 review round-2 regressions (F1–F4)", () => {
  const createDeferredPermission = () =>
    createDeferred<
      Awaited<ReturnType<DriverPushRegistrationSDK["hasPermission"]>>
    >();

  it("F1-A: ignores a stale granted permission read that resolves after a newer denied check on both iOS and Android 13+, plus controls", async () => {
    for (const platform of ["ios", "android"] as const) {
      if (platform === "android") {
        platformState.Version = 33;
      }

      // 1) Initial register obtains v1, runReport pauses on permission check, newer getStatus() returns denied.
      {
        const sdk = createFakeSdk();
        const { registration, coordinator } = createCoordinator({
          platform,
          sdk,
        });
        const reportToken = vi.fn(async () => undefined);
        const staleGrantedIos = createDeferredPermission();
        const staleGrantedAndroid = createDeferred<boolean>();

        if (platform === "android") {
          permissionsAndroidCheck.mockClear();
          sdk.hasPermission.mockClear();
          permissionsAndroidCheck.mockReturnValueOnce(
            staleGrantedAndroid.promise,
          );
        } else {
          sdk.hasPermission.mockClear();
          sdk.hasPermission
            .mockResolvedValueOnce(AuthorizationStatus.AUTHORIZED)
            .mockReturnValueOnce(staleGrantedIos.promise);
        }

        sdk.getToken.mockResolvedValueOnce("v1");
        const syncPromise = coordinator.syncSession({
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken,
        });
        await flush();

        if (platform === "android") {
          expect(permissionsAndroidCheck).toHaveBeenCalledTimes(1);
          expect(sdk.hasPermission).not.toHaveBeenCalled();
          permissionsAndroidCheck.mockResolvedValueOnce(false);
        } else {
          expect(sdk.hasPermission).toHaveBeenCalledTimes(2);
          sdk.hasPermission.mockResolvedValueOnce(AuthorizationStatus.DENIED);
        }

        await expect(registration.permission.getStatus()).resolves.toBe(
          "denied",
        );

        if (platform === "android") {
          staleGrantedAndroid.resolve(true);
        } else {
          staleGrantedIos.resolve(AuthorizationStatus.AUTHORIZED);
        }

        await expect(syncPromise).resolves.toEqual({
          status: "permission_denied",
        });
        expect(reportToken).not.toHaveBeenCalled();
      }

      // 2) After v1 succeeds, refresh v2 pauses on permission check, newer getStatus() returns denied.
      {
        const sdk = createFakeSdk();
        const { registration, coordinator } = createCoordinator({
          platform,
          sdk,
        });
        const reportToken = vi.fn(async () => undefined);
        const session = {
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken,
        };

        if (platform === "android") {
          permissionsAndroidCheck.mockResolvedValue(true);
          permissionsAndroidRequest.mockResolvedValue("granted");
        } else {
          sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
          sdk.requestPermission.mockResolvedValue(
            AuthorizationStatus.AUTHORIZED,
          );
        }

        sdk.getToken.mockResolvedValueOnce("v1");
        await expect(coordinator.syncSession(session)).resolves.toEqual({
          status: "reported",
        });
        expect(reportToken).toHaveBeenCalledTimes(1);
        await flush();

        const staleGrantedIos = createDeferredPermission();
        const staleGrantedAndroid = createDeferred<boolean>();
        if (platform === "android") {
          permissionsAndroidCheck.mockClear();
          sdk.hasPermission.mockClear();
          permissionsAndroidCheck.mockReturnValueOnce(
            staleGrantedAndroid.promise,
          );
        } else {
          sdk.hasPermission.mockClear();
          sdk.hasPermission.mockReturnValueOnce(staleGrantedIos.promise);
        }

        const refresh = sdk.onTokenRefresh.mock.calls[0][1];
        sdk.getToken.mockResolvedValueOnce("v2");
        refresh("v2");
        await flush();

        if (platform === "android") {
          expect(permissionsAndroidCheck).toHaveBeenCalledTimes(1);
          expect(sdk.hasPermission).not.toHaveBeenCalled();
          permissionsAndroidCheck.mockResolvedValueOnce(false);
        } else {
          expect(sdk.hasPermission).toHaveBeenCalledTimes(1);
          sdk.hasPermission.mockResolvedValueOnce(AuthorizationStatus.DENIED);
        }

        await expect(registration.permission.getStatus()).resolves.toBe(
          "denied",
        );

        if (platform === "android") {
          staleGrantedAndroid.resolve(true);
        } else {
          staleGrantedIos.resolve(AuthorizationStatus.AUTHORIZED);
        }
        await flush();

        expect(reportToken).toHaveBeenCalledTimes(1);

        // Legal recovery: restoring permission allows foreground syncSession to report v2.
        if (platform === "android") {
          permissionsAndroidCheck.mockResolvedValue(true);
          permissionsAndroidRequest.mockResolvedValue("granted");
        } else {
          sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
          sdk.requestPermission.mockResolvedValue(
            AuthorizationStatus.AUTHORIZED,
          );
        }
        sdk.getToken.mockResolvedValueOnce("v2");
        await expect(coordinator.syncSession(session)).resolves.toEqual({
          status: "reported",
        });
        expect(reportToken).toHaveBeenCalledTimes(2);
        expect(reportToken).toHaveBeenLastCalledWith({
          driverId: "driver-a",
          token: "v2",
          source: "register",
        });
      }
    }

    // Control: logout while paused on hasPermission supersedes without reporting.
    {
      const sdk = createFakeSdk();
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const paused = createDeferredPermission();
      sdk.hasPermission
        .mockResolvedValueOnce(AuthorizationStatus.AUTHORIZED)
        .mockReturnValueOnce(paused.promise);
      const reportToken = vi.fn(async () => undefined);

      sdk.getToken.mockResolvedValueOnce("v1");
      const syncPromise = coordinator.syncSession({
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      });
      await flush();

      await expect(coordinator.syncSession(null)).resolves.toEqual({
        status: "signed_out",
      });
      paused.resolve(AuthorizationStatus.AUTHORIZED);
      await expect(syncPromise).resolves.toEqual({ status: "superseded" });
      expect(reportToken).not.toHaveBeenCalled();
    }

    // Control: continuous authorization reports v1 and v2 normally.
    {
      const sdk = createFakeSdk();
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reportToken = vi.fn(async () => undefined);
      sdk.getToken.mockResolvedValueOnce("v1");
      await expect(
        coordinator.syncSession({
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken,
        }),
      ).resolves.toEqual({ status: "reported" });
      const refresh = sdk.onTokenRefresh.mock.calls[0][1];
      sdk.getToken.mockResolvedValueOnce("v2");
      refresh("v2");
      await flush();
      expect(reportToken).toHaveBeenCalledTimes(2);
    }

    // Control: stale denied resolving after a newer granted check still reports normally.
    {
      const sdk = createFakeSdk();
      const { registration, coordinator } = createCoordinator({
        platform: "ios",
        sdk,
      });
      const reportToken = vi.fn(async () => undefined);
      const staleDenied = createDeferredPermission();
      sdk.hasPermission
        .mockResolvedValueOnce(AuthorizationStatus.AUTHORIZED)
        .mockReturnValueOnce(staleDenied.promise);

      sdk.getToken.mockResolvedValueOnce("v1");
      const syncPromise = coordinator.syncSession({
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      });
      await flush();

      sdk.hasPermission.mockResolvedValueOnce(AuthorizationStatus.AUTHORIZED);
      await expect(registration.permission.getStatus()).resolves.toBe(
        "granted",
      );

      staleDenied.resolve(AuthorizationStatus.DENIED);
      await expect(syncPromise).resolves.toEqual({ status: "reported" });
      expect(reportToken).toHaveBeenCalledTimes(1);
    }
  });

  it("F1-B: foreground same-session syncSession re-checks permission while a report is waiting on its permission check", async () => {
    // Case 1: Refresh v2 waiting on hasPermission, permission flips denied, foreground syncSession runs.
    {
      const sdk = createFakeSdk();
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      sdk.getToken.mockResolvedValueOnce("v1");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      expect(reportToken).toHaveBeenCalledTimes(1);
      await flush();

      const pausedRefreshPerm = createDeferredPermission();
      sdk.hasPermission.mockClear();
      sdk.hasPermission.mockReturnValueOnce(pausedRefreshPerm.promise);

      const refresh = sdk.onTokenRefresh.mock.calls[0][1];
      sdk.getToken.mockResolvedValueOnce("v2");
      refresh("v2");
      await flush();
      expect(sdk.hasPermission).toHaveBeenCalledTimes(1);

      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      sdk.requestPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "permission_denied",
      });

      pausedRefreshPerm.resolve(AuthorizationStatus.AUTHORIZED);
      await flush();
      expect(reportToken).toHaveBeenCalledTimes(1);

      // Recovery after permission is restored.
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      sdk.requestPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      sdk.getToken.mockResolvedValueOnce("v2");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      expect(reportToken).toHaveBeenCalledTimes(2);
      expect(reportToken).toHaveBeenLastCalledWith({
        driverId: "driver-a",
        token: "v2",
        source: "register",
      });
    }

    // Case 2: Initial syncSession #1 paused on runReport's hasPermission, permission flips denied, foreground syncSession #2 runs.
    {
      const sdk = createFakeSdk();
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };
      const pausedInitialPerm = createDeferredPermission();
      sdk.hasPermission.mockClear();
      sdk.hasPermission
        .mockResolvedValueOnce(AuthorizationStatus.AUTHORIZED)
        .mockReturnValueOnce(pausedInitialPerm.promise);

      sdk.getToken.mockResolvedValueOnce("v1");
      const sync1 = coordinator.syncSession(session);
      await flush();
      expect(sdk.hasPermission).toHaveBeenCalledTimes(2);

      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      sdk.requestPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      const sync2 = await coordinator.syncSession(session);
      expect(sync2).toEqual({ status: "permission_denied" });

      pausedInitialPerm.resolve(AuthorizationStatus.AUTHORIZED);
      await expect(sync1).resolves.toEqual({ status: "permission_denied" });
      expect(reportToken).not.toHaveBeenCalled();
    }

    // Control: while refresh v2 waits on hasPermission and stays AUTHORIZED, foreground sync reports v2 once.
    {
      const sdk = createFakeSdk();
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      sdk.getToken.mockResolvedValueOnce("v1");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      await flush();

      const pausedRefreshPerm = createDeferredPermission();
      sdk.hasPermission.mockClear();
      sdk.hasPermission.mockReturnValueOnce(pausedRefreshPerm.promise);

      const refresh = sdk.onTokenRefresh.mock.calls[0][1];
      sdk.getToken.mockResolvedValueOnce("v2");
      refresh("v2");
      await flush();
      expect(sdk.hasPermission).toHaveBeenCalledTimes(1);

      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      const fgSync = coordinator.syncSession(session);
      await flush();
      pausedRefreshPerm.resolve(AuthorizationStatus.AUTHORIZED);
      await expect(fgSync).resolves.toEqual({ status: "reported" });
      expect(reportToken).toHaveBeenCalledTimes(2);
    }
  });

  it("F2: delivers the newer retry syncSession token v3 in both completion orders against an earlier-started refresh getToken(v2)", async () => {
    for (const order of ["v2-first", "v3-first"] as const) {
      const sdk = createFakeSdk();
      const { coordinator } = createCoordinator({ sdk });
      const succeeded: DriverPushTokenReportInput[] = [];
      let attempt = 0;
      const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
        attempt += 1;
        if (attempt === 1) {
          throw new Error("initial failure");
        }
        succeeded.push(input);
      });
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      sdk.getToken.mockResolvedValueOnce("v1");
      const first = await coordinator.syncSession(session);
      expect(first.status).toBe("report_failed");
      await flush();

      const delayedV2 = createDeferred<string>();
      const delayedV3 = createDeferred<string>();
      sdk.getToken
        .mockReturnValueOnce(delayedV2.promise)
        .mockReturnValueOnce(delayedV3.promise);

      const refresh = sdk.onTokenRefresh.mock.calls[0][1];
      refresh("v2");
      await flush();
      expect(sdk.getToken).toHaveBeenCalledTimes(2);

      const retrySync = coordinator.syncSession(session);
      await flush();
      expect(sdk.getToken).toHaveBeenCalledTimes(3);

      if (order === "v2-first") {
        delayedV2.resolve("v2");
        await flush();
        expect(succeeded.map((c) => c.token)).toContain("v2");

        delayedV3.resolve("v3");
        await expect(retrySync).resolves.toEqual({ status: "reported" });
        await flush();
      } else {
        delayedV3.resolve("v3");
        await expect(retrySync).resolves.toEqual({ status: "reported" });
        await flush();

        delayedV2.resolve("v2");
        await flush();
        expect(succeeded.map((c) => c.token)).not.toContain("v2");
      }

      const v3Reports = succeeded.filter((c) => c.token === "v3");
      expect(v3Reports).toEqual([
        { driverId: "driver-a", token: "v3", source: "register" },
      ]);

      const requestCallsBefore = sdk.requestPermission.mock.calls.length;
      const onTokenRefreshCallsBefore = sdk.onTokenRefresh.mock.calls.length;
      const reportCallsBefore = reportToken.mock.calls.length;
      sdk.getToken.mockResolvedValue("v3");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "already_reported",
      });
      expect(sdk.requestPermission).toHaveBeenCalledTimes(requestCallsBefore);
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(
        onTokenRefreshCallsBefore,
      );
      expect(reportToken).toHaveBeenCalledTimes(reportCallsBefore);
    }
  });

  it("F3: preserves re-fetch state until a valid token read succeeds after permission recovery or refresh getToken rejection", async () => {
    // Case 3A: v1 ok -> denied -> refresh while denied -> re-granted -> first getToken rejects -> subsequent sync recovers v2.
    {
      const sdk = createFakeSdk();
      const { coordinator } = createCoordinator({ sdk });
      const calls: DriverPushTokenReportInput[] = [];
      const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
        calls.push(input);
      });
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      sdk.getToken.mockResolvedValueOnce("v1");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      await flush();

      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      sdk.requestPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "permission_denied",
      });

      const refresh = sdk.onTokenRefresh.mock.calls[0][1];
      refresh("v2-while-denied");
      await flush();

      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      sdk.requestPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      sdk.getToken.mockRejectedValueOnce(new Error("transient getToken error"));
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "registration_failed",
      });

      sdk.getToken.mockResolvedValue("v2");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      expect(calls).toEqual([
        { driverId: "driver-a", token: "v1", source: "register" },
        { driverId: "driver-a", token: "v2", source: "register" },
      ]);

      const requestCallsBefore = sdk.requestPermission.mock.calls.length;
      const onTokenRefreshCallsBefore = sdk.onTokenRefresh.mock.calls.length;
      const reportCallsBefore = reportToken.mock.calls.length;
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "already_reported",
      });
      expect(sdk.requestPermission).toHaveBeenCalledTimes(requestCallsBefore);
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(
        onTokenRefreshCallsBefore,
      );
      expect(reportToken).toHaveBeenCalledTimes(reportCallsBefore);
    }

    // Case 3B: Continuous authorization, refresh getToken rejects once -> subsequent sync recovers v2.
    {
      const sdk = createFakeSdk();
      const { coordinator } = createCoordinator({ sdk });
      const calls: DriverPushTokenReportInput[] = [];
      const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
        calls.push(input);
      });
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      sdk.getToken.mockResolvedValueOnce("v1");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      await flush();

      const refresh = sdk.onTokenRefresh.mock.calls[0][1];
      sdk.getToken.mockRejectedValueOnce(new Error("native fetch failed once"));
      refresh("v2");
      await flush();

      sdk.getToken.mockResolvedValue("v2");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      expect(calls).toEqual([
        { driverId: "driver-a", token: "v1", source: "register" },
        { driverId: "driver-a", token: "v2", source: "register" },
      ]);

      const requestCallsBefore = sdk.requestPermission.mock.calls.length;
      const onTokenRefreshCallsBefore = sdk.onTokenRefresh.mock.calls.length;
      const reportCallsBefore = reportToken.mock.calls.length;
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "already_reported",
      });
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "already_reported",
      });
      expect(sdk.requestPermission).toHaveBeenCalledTimes(requestCallsBefore);
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(
        onTokenRefreshCallsBefore,
      );
      expect(reportToken).toHaveBeenCalledTimes(reportCallsBefore);
    }

    // Control: normal repeated syncSession when healthy does not refetch or re-report.
    {
      const sdk = createFakeSdk();
      const { coordinator } = createCoordinator({ sdk });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      sdk.getToken.mockResolvedValue("v1");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "already_reported",
      });
      expect(sdk.requestPermission).toHaveBeenCalledTimes(1);
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
      expect(reportToken).toHaveBeenCalledTimes(1);
    }
  });

  it("F4: emits a fixed safe error message and omits unconfirmed error codes for real ApiClientError rawBody, array details, and secret codes", async () => {
    const x1 = "synth_push_body_secret_X1_123";
    const x2 = "synth_array_detail_secret_X2_456";
    const x3 = "opaque_secret_code_X3_999";

    const apiErrors = [
      new ApiClientError({
        statusCode: 400,
        code: "PUSH_GATEWAY_TIMEOUT",
        message: `token = ${x1}`,
        details: { token: x1 },
        retryable: false,
        traceId: "mock",
        rawBody: JSON.stringify({
          error: {
            code: "PUSH_GATEWAY_TIMEOUT",
            message: `token = ${x1}`,
            details: { token: x1 },
            retryable: false,
            traceId: "mock",
          },
        }),
      }),
      new ApiClientError({
        statusCode: 400,
        code: "VALIDATION_ERROR",
        message: "bad payload",
        details: { token: [x2] },
        retryable: false,
        traceId: "mock",
        rawBody: JSON.stringify({
          error: {
            code: "VALIDATION_ERROR",
            message: "bad payload",
            details: { token: [x2] },
            retryable: false,
            traceId: "mock",
          },
        }),
      }),
      new ApiClientError({
        statusCode: 400,
        code: x3,
        message: "bad request",
        retryable: false,
        rawBody: JSON.stringify({
          error: {
            code: x3,
            message: "bad request",
            retryable: false,
          },
        }),
      }),
    ];

    for (const apiError of apiErrors) {
      const events: DriverPushSessionErrorEvent[] = [];
      const sdk = createFakeSdk();
      const { coordinator } = createCoordinator({
        sdk,
        onError: (event) => events.push(event),
      });
      const reportToken = vi
        .fn<(input: DriverPushTokenReportInput) => Promise<void>>()
        .mockRejectedValueOnce(apiError)
        .mockRejectedValueOnce(apiError);

      sdk.getToken.mockResolvedValueOnce("active-token-register");
      const registerResult = await coordinator.syncSession({
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      });
      expect(registerResult).toEqual({
        status: "report_failed",
        message: "Driver push token reporting failed",
      });

      const refresh = sdk.onTokenRefresh.mock.calls[0][1];
      sdk.getToken.mockResolvedValueOnce("active-token-refresh");
      refresh("active-token-refresh");
      await flush();

      expect(events).toHaveLength(2);
      expect(events[0]).toEqual({
        driverId: "driver-a",
        source: "register",
        message: "Driver push token reporting failed",
        statusCode: 400,
      });
      expect(events[1]).toEqual({
        driverId: "driver-a",
        source: "refresh",
        message: "Driver push token reporting failed",
        statusCode: 400,
      });
      for (const event of events) {
        expect(event.code).toBeUndefined();
        const serialized = JSON.stringify(event);
        for (const secret of [x1, x2, x3, apiError.rawBody]) {
          expect(serialized).not.toContain(secret);
        }
      }
    }
  });
});

describe("createDriverPushSessionCoordinator: Codex2 review round-3 regressions (R3-1–R3-5)", () => {
  const createDeferredPermission = () =>
    createDeferred<
      Awaited<ReturnType<DriverPushRegistrationSDK["hasPermission"]>>
    >();

  it("R3-1: re-checks effective permission synchronously before reporting when a newer denial settles immediately after an older granted read resolves", async () => {
    for (const platform of ["ios", "android"] as const) {
      if (platform === "android") {
        platformState.Version = 33;
      }

      // Subcase A: Initial v1 paused on runReport's permission check; resolve old granted and immediately call getStatus().
      {
        const sdk = createFakeSdk();
        const { registration, coordinator } = createCoordinator({
          platform,
          sdk,
        });
        const order: string[] = [];
        let newerSettledDenied = false;
        let newerStatusPromise: Promise<string> | undefined;
        const stopHook = promiseHooks.onSettled((promise) => {
          if (promise === newerStatusPromise) {
            newerSettledDenied = true;
            order.push("newerStatus:settled");
          }
        });

        try {
          const reportToken = vi.fn(async () => {
            order.push(
              `reportToken:${newerSettledDenied ? "after-denied" : "before-denied"}`,
            );
          });
          const staleGrantedIos = createDeferredPermission();
          const staleGrantedAndroid = createDeferred<boolean>();

          if (platform === "android") {
            permissionsAndroidCheck.mockClear();
            sdk.hasPermission.mockClear();
            permissionsAndroidCheck.mockReturnValueOnce(
              staleGrantedAndroid.promise,
            );
          } else {
            sdk.hasPermission.mockClear();
            sdk.hasPermission
              .mockResolvedValueOnce(AuthorizationStatus.AUTHORIZED)
              .mockReturnValueOnce(staleGrantedIos.promise);
          }

          sdk.getToken.mockResolvedValueOnce("v1");
          const syncPromise = coordinator.syncSession({
            driverId: "driver-a",
            sessionEpoch: 1,
            reportToken,
          });
          await flush();

          if (platform === "android") {
            expect(permissionsAndroidCheck).toHaveBeenCalledTimes(1);
            expect(sdk.hasPermission).not.toHaveBeenCalled();
            permissionsAndroidCheck.mockResolvedValueOnce(false);
            staleGrantedAndroid.resolve(true);
          } else {
            expect(sdk.hasPermission).toHaveBeenCalledTimes(2);
            sdk.hasPermission.mockResolvedValueOnce(AuthorizationStatus.DENIED);
            staleGrantedIos.resolve(AuthorizationStatus.AUTHORIZED);
          }
          // No await between resolving the old granted read and invoking getStatus().
          newerStatusPromise = registration.permission.getStatus();

          await expect(newerStatusPromise).resolves.toBe("denied");
          await expect(syncPromise).resolves.toEqual({
            status: "permission_denied",
          });
          expect(reportToken).not.toHaveBeenCalled();
          expect(order).not.toContain("reportToken:after-denied");
        } finally {
          stopHook();
        }
      }

      // Subcase B: Post-v1 refresh v2 paused on permission check; resolve old granted and immediately call getStatus().
      {
        const sdk = createFakeSdk();
        const { registration, coordinator } = createCoordinator({
          platform,
          sdk,
        });
        const reportToken = vi.fn(async () => undefined);
        const session = {
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken,
        };

        if (platform === "android") {
          permissionsAndroidCheck.mockResolvedValue(true);
          permissionsAndroidRequest.mockResolvedValue("granted");
        } else {
          sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
          sdk.requestPermission.mockResolvedValue(
            AuthorizationStatus.AUTHORIZED,
          );
        }

        sdk.getToken.mockResolvedValueOnce("v1");
        await expect(coordinator.syncSession(session)).resolves.toEqual({
          status: "reported",
        });
        expect(reportToken).toHaveBeenCalledTimes(1);
        await flush();

        const staleGrantedIos = createDeferredPermission();
        const staleGrantedAndroid = createDeferred<boolean>();
        if (platform === "android") {
          permissionsAndroidCheck.mockClear();
          sdk.hasPermission.mockClear();
          permissionsAndroidCheck.mockReturnValueOnce(
            staleGrantedAndroid.promise,
          );
        } else {
          sdk.hasPermission.mockClear();
          sdk.hasPermission.mockReturnValueOnce(staleGrantedIos.promise);
        }

        const refresh = sdk.onTokenRefresh.mock.calls[0][1];
        sdk.getToken.mockResolvedValueOnce("v2");
        refresh("v2");
        await flush();

        if (platform === "android") {
          expect(permissionsAndroidCheck).toHaveBeenCalledTimes(1);
          expect(sdk.hasPermission).not.toHaveBeenCalled();
          permissionsAndroidCheck.mockResolvedValueOnce(false);
          staleGrantedAndroid.resolve(true);
        } else {
          expect(sdk.hasPermission).toHaveBeenCalledTimes(1);
          sdk.hasPermission.mockResolvedValueOnce(AuthorizationStatus.DENIED);
          staleGrantedIos.resolve(AuthorizationStatus.AUTHORIZED);
        }
        const newerStatus = registration.permission.getStatus();

        await expect(newerStatus).resolves.toBe("denied");
        await flush();
        expect(reportToken).toHaveBeenCalledTimes(1);

        // Control: legal recovery after permission is restored reports v2 once.
        if (platform === "android") {
          permissionsAndroidCheck.mockResolvedValue(true);
          permissionsAndroidRequest.mockResolvedValue("granted");
        } else {
          sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
          sdk.requestPermission.mockResolvedValue(
            AuthorizationStatus.AUTHORIZED,
          );
        }
        sdk.getToken.mockResolvedValueOnce("v2");
        await expect(coordinator.syncSession(session)).resolves.toEqual({
          status: "reported",
        });
        expect(reportToken).toHaveBeenCalledTimes(2);
        expect(reportToken).toHaveBeenLastCalledWith({
          driverId: "driver-a",
          token: "v2",
          source: "register",
        });
      }

      // Subcase C: Foreground same-session syncSession invoked immediately after resolving old granted read.
      {
        const sdk = createFakeSdk();
        const { coordinator } = createCoordinator({ platform, sdk });
        const reportToken = vi.fn(async () => undefined);
        const session = {
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken,
        };
        const staleGrantedIos = createDeferredPermission();
        const staleGrantedAndroid = createDeferred<boolean>();

        if (platform === "android") {
          permissionsAndroidCheck.mockClear();
          sdk.hasPermission.mockClear();
          permissionsAndroidCheck.mockReturnValueOnce(
            staleGrantedAndroid.promise,
          );
        } else {
          sdk.hasPermission.mockClear();
          sdk.hasPermission
            .mockResolvedValueOnce(AuthorizationStatus.AUTHORIZED)
            .mockReturnValueOnce(staleGrantedIos.promise);
        }

        sdk.getToken.mockResolvedValueOnce("v1");
        const initialSync = coordinator.syncSession(session);
        await flush();

        if (platform === "android") {
          expect(permissionsAndroidCheck).toHaveBeenCalledTimes(1);
          expect(sdk.hasPermission).not.toHaveBeenCalled();
          permissionsAndroidCheck.mockResolvedValue(false);
          permissionsAndroidRequest.mockResolvedValue("denied");
          staleGrantedAndroid.resolve(true);
        } else {
          expect(sdk.hasPermission).toHaveBeenCalledTimes(2);
          sdk.hasPermission.mockResolvedValue(AuthorizationStatus.DENIED);
          sdk.requestPermission.mockResolvedValue(AuthorizationStatus.DENIED);
          staleGrantedIos.resolve(AuthorizationStatus.AUTHORIZED);
        }
        const fgSync = coordinator.syncSession(session);

        await expect(fgSync).resolves.toEqual({ status: "permission_denied" });
        await expect(initialSync).resolves.toEqual({
          status: "permission_denied",
        });
        expect(reportToken).not.toHaveBeenCalled();
      }
    }

    // Control: continuous authorization still reports initial v1 and refresh v2.
    {
      const sdk = createFakeSdk();
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reportToken = vi.fn(async () => undefined);
      sdk.getToken.mockResolvedValueOnce("v1");
      await expect(
        coordinator.syncSession({
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken,
        }),
      ).resolves.toEqual({ status: "reported" });
      const refresh = sdk.onTokenRefresh.mock.calls[0][1];
      sdk.getToken.mockResolvedValueOnce("v2");
      refresh("v2");
      await flush();
      expect(reportToken).toHaveBeenCalledTimes(2);
    }
  });

  it("R3-2: checks OS permission read-only before calling sdk.getToken on coordinator-subscribed native refreshes", async () => {
    for (const platform of ["ios", "android"] as const) {
      if (platform === "android") {
        platformState.Version = 33;
        permissionsAndroidCheck.mockResolvedValue(true);
        permissionsAndroidRequest.mockResolvedValue("granted");
      }

      const sdk = createFakeSdk();
      const { coordinator } = createCoordinator({ platform, sdk });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      sdk.getToken.mockResolvedValueOnce("v1");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      await flush();

      sdk.getToken.mockClear();
      sdk.hasPermission.mockClear();
      permissionsAndroidCheck.mockClear();

      if (platform === "android") {
        permissionsAndroidCheck.mockResolvedValue(false);
        permissionsAndroidRequest.mockResolvedValue("denied");
      } else {
        sdk.hasPermission.mockResolvedValue(AuthorizationStatus.DENIED);
        sdk.requestPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      }

      // Trigger native refresh directly without any prior syncSession or permission.getStatus().
      const refresh = sdk.onTokenRefresh.mock.calls[0][1];
      refresh("v2-should-not-fetch");
      await flush();

      if (platform === "android") {
        expect(permissionsAndroidCheck).toHaveBeenCalledTimes(1);
        expect(sdk.hasPermission).not.toHaveBeenCalled();
      } else {
        expect(sdk.hasPermission).toHaveBeenCalledTimes(1);
      }
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(reportToken).toHaveBeenCalledTimes(1);

      // Control: once already known denied, another refresh skips both permission check and getToken.
      sdk.hasPermission.mockClear();
      permissionsAndroidCheck.mockClear();
      sdk.getToken.mockClear();
      refresh("v2-already-denied");
      await flush();
      expect(sdk.hasPermission).not.toHaveBeenCalled();
      expect(permissionsAndroidCheck).not.toHaveBeenCalled();
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(reportToken).toHaveBeenCalledTimes(1);

      // Recovery: restoring permission allows foreground syncSession to fetch and report v2.
      if (platform === "android") {
        permissionsAndroidCheck.mockResolvedValue(true);
        permissionsAndroidRequest.mockResolvedValue("granted");
      } else {
        sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
        sdk.requestPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      }
      sdk.getToken.mockResolvedValueOnce("v2");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      expect(reportToken).toHaveBeenCalledTimes(2);
      expect(reportToken).toHaveBeenLastCalledWith({
        driverId: "driver-a",
        token: "v2",
        source: "register",
      });
    }

    // Standalone registration control: onTokenChanged without coordinator keeps existing behavior (no pre-check).
    {
      const sdk = createFakeSdk();
      const registration = createDriverPushRegistration({
        platform: "ios",
        nativeConfigured: true,
        loadSDK: async () => sdk,
      });
      const listener = vi.fn();
      registration.onTokenChanged(listener);
      await flush();
      sdk.hasPermission.mockClear();
      sdk.getToken.mockResolvedValueOnce("standalone-v2");
      sdk.onTokenRefresh.mock.calls[0][1]("standalone-v2");
      await flush();
      expect(sdk.hasPermission).not.toHaveBeenCalled();
      expect(sdk.getToken).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith("standalone-v2");
    }
  });

  it("R3-3: invalidates unsubscribed in-flight registration on dispose() without deleteToken so successor coordinator B reports cleanly", async () => {
    // Subcase A: iOS A paused on registerDeviceForRemoteMessages, dispose() (default no unregister), B runs on same registration.
    {
      const sdk = createFakeSdk();
      const deviceRegDeferred = createDeferred<void>();
      sdk.isDeviceRegisteredForRemoteMessages
        .mockReturnValueOnce(false)
        .mockReturnValue(true);
      sdk.registerDeviceForRemoteMessages.mockReturnValueOnce(
        deviceRegDeferred.promise,
      );
      const registration = createDriverPushRegistration({
        platform: "ios",
        nativeConfigured: true,
        loadSDK: async () => sdk,
      });
      const coordA = createDriverPushSessionCoordinator({ registration });
      const reportA = vi.fn(async () => undefined);

      const syncA = coordA.syncSession({
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken: reportA,
      });
      await flush();
      expect(sdk.registerDeviceForRemoteMessages).toHaveBeenCalledTimes(1);

      await coordA.dispose();
      expect(sdk.deleteToken).not.toHaveBeenCalled();

      const coordB = createDriverPushSessionCoordinator({ registration });
      const reportB = vi.fn(async () => undefined);
      const tokenB = createDeferred<string>();
      sdk.getToken.mockReturnValueOnce(tokenB.promise);

      const syncB = coordB.syncSession({
        driverId: "driver-b",
        sessionEpoch: 2,
        reportToken: reportB,
      });
      await flush();
      expect(sdk.getToken).toHaveBeenCalledTimes(1);

      // Unblock A after B has started fetching; A must not call getToken or supersede B.
      deviceRegDeferred.resolve(undefined);
      await flush();
      expect(sdk.getToken).toHaveBeenCalledTimes(1);
      await expect(syncA).resolves.toEqual({ status: "superseded" });
      expect(reportA).not.toHaveBeenCalled();

      tokenB.resolve("synth-shared-token");
      await expect(syncB).resolves.toEqual({ status: "reported" });
      expect(reportB).toHaveBeenCalledTimes(1);
      expect(reportB).toHaveBeenCalledWith({
        driverId: "driver-b",
        token: "synth-shared-token",
        source: "register",
      });
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);

      sdk.getToken.mockResolvedValueOnce("synth-shared-token-v2");
      sdk.onTokenRefresh.mock.calls[0][1]("synth-shared-token-v2");
      await flush();
      expect(reportB).toHaveBeenCalledTimes(2);
      expect(reportB).toHaveBeenLastCalledWith({
        driverId: "driver-b",
        token: "synth-shared-token-v2",
        source: "refresh",
      });
    }

    // Subcase B: immediate dispose() right after syncSession() with no await in between.
    {
      const sdk = createFakeSdk();
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reportA = vi.fn(async () => undefined);

      const syncA = coordinator.syncSession({
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken: reportA,
      });
      await coordinator.dispose();

      await expect(syncA).resolves.toEqual({ status: "superseded" });
      expect(sdk.requestPermission).not.toHaveBeenCalled();
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(sdk.deleteToken).not.toHaveBeenCalled();
      expect(reportA).not.toHaveBeenCalled();
    }

    // Subcase C (control): dispose({ unregister: true }) deletes token and successor B succeeds.
    {
      const sdk = createFakeSdk();
      const deviceRegDeferred = createDeferred<void>();
      sdk.isDeviceRegisteredForRemoteMessages
        .mockReturnValueOnce(false)
        .mockReturnValue(true);
      sdk.registerDeviceForRemoteMessages.mockReturnValueOnce(
        deviceRegDeferred.promise,
      );
      const registration = createDriverPushRegistration({
        platform: "ios",
        nativeConfigured: true,
        loadSDK: async () => sdk,
      });
      const coordA = createDriverPushSessionCoordinator({ registration });
      const syncA = coordA.syncSession({
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken: vi.fn(async () => undefined),
      });
      await flush();
      await coordA.dispose({ unregister: true });
      expect(sdk.deleteToken).toHaveBeenCalledTimes(1);

      const coordB = createDriverPushSessionCoordinator({ registration });
      const reportB = vi.fn(async () => undefined);
      sdk.getToken.mockResolvedValueOnce("synth-b-after-unregister");
      const syncB = coordB.syncSession({
        driverId: "driver-b",
        sessionEpoch: 2,
        reportToken: reportB,
      });
      deviceRegDeferred.resolve(undefined);
      await expect(syncA).resolves.toEqual({ status: "superseded" });
      await expect(syncB).resolves.toEqual({ status: "reported" });
      expect(reportB).toHaveBeenCalledWith({
        driverId: "driver-b",
        token: "synth-b-after-unregister",
        source: "register",
      });
    }
  });

  it("R3-4: isolates throwing removeNativeListener errors without leaking tokens while invalidating the old listener across logout, switch, and dispose", async () => {
    const secretV1 = "synth-secret-remove-v1-token";

    // Logout path.
    {
      const sdk = createFakeSdk();
      sdk.removeNativeListener.mockImplementationOnce(() => {
        throw new Error(`remove failed ${secretV1}`);
      });
      const { coordinator } = createCoordinator({ sdk });
      const reportA = vi.fn(async () => undefined);
      const reportB = vi.fn(async () => undefined);

      sdk.getToken.mockResolvedValueOnce(secretV1);
      await expect(
        coordinator.syncSession({
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken: reportA,
        }),
      ).resolves.toEqual({ status: "reported" });

      await expect(coordinator.syncSession(null)).resolves.toEqual({
        status: "signed_out",
      });
      expect(sdk.deleteToken).toHaveBeenCalledTimes(1);

      sdk.getToken.mockResolvedValueOnce("v2");
      await expect(
        coordinator.syncSession({
          driverId: "driver-b",
          sessionEpoch: 2,
          reportToken: reportB,
        }),
      ).resolves.toEqual({ status: "reported" });
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(2);

      sdk.getToken.mockClear();
      sdk.getToken.mockResolvedValueOnce("v3");
      const staleRefreshA = sdk.onTokenRefresh.mock.calls[0][1];
      staleRefreshA("v3");
      await flush();
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(reportB).toHaveBeenCalledTimes(1);

      const refreshB = sdk.onTokenRefresh.mock.calls[1][1];
      refreshB("v3");
      await flush();
      expect(reportB).toHaveBeenCalledTimes(2);
      expect(reportB).toHaveBeenLastCalledWith({
        driverId: "driver-b",
        token: "v3",
        source: "refresh",
      });
    }

    // Direct identity switch path.
    {
      const sdk = createFakeSdk();
      sdk.removeNativeListener.mockImplementationOnce(() => {
        throw new Error(`switch remove failed ${secretV1}`);
      });
      const { coordinator } = createCoordinator({ sdk });
      const reportB = vi.fn(async () => undefined);

      sdk.getToken.mockResolvedValueOnce(secretV1);
      await expect(
        coordinator.syncSession({
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken: vi.fn(async () => undefined),
        }),
      ).resolves.toEqual({ status: "reported" });

      sdk.getToken.mockResolvedValueOnce("v2");
      await expect(
        coordinator.syncSession({
          driverId: "driver-b",
          sessionEpoch: 2,
          reportToken: reportB,
        }),
      ).resolves.toEqual({ status: "reported" });
      expect(sdk.deleteToken).toHaveBeenCalledTimes(1);
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(2);

      sdk.getToken.mockClear();
      sdk.getToken.mockResolvedValueOnce("v3");
      sdk.onTokenRefresh.mock.calls[0][1]("v3");
      await flush();
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(reportB).toHaveBeenCalledTimes(1);
    }

    // Dispose paths (default and unregister: true).
    for (const unregister of [false, true] as const) {
      const sdk = createFakeSdk();
      sdk.removeNativeListener.mockImplementationOnce(() => {
        throw new Error(`dispose remove failed ${secretV1}`);
      });
      const registration = createDriverPushRegistration({
        platform: "ios",
        nativeConfigured: true,
        loadSDK: async () => sdk,
      });
      const coordA = createDriverPushSessionCoordinator({ registration });

      sdk.getToken.mockResolvedValueOnce(secretV1);
      await expect(
        coordA.syncSession({
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken: vi.fn(async () => undefined),
        }),
      ).resolves.toEqual({ status: "reported" });

      await expect(
        coordA.dispose(unregister ? { unregister: true } : undefined),
      ).resolves.toBeUndefined();
      expect(sdk.deleteToken).toHaveBeenCalledTimes(unregister ? 1 : 0);

      const coordB = createDriverPushSessionCoordinator({ registration });
      const reportB = vi.fn(async () => undefined);
      sdk.getToken.mockResolvedValueOnce("v2");
      await expect(
        coordB.syncSession({
          driverId: "driver-b",
          sessionEpoch: 2,
          reportToken: reportB,
        }),
      ).resolves.toEqual({ status: "reported" });
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(2);

      sdk.getToken.mockClear();
      sdk.getToken.mockResolvedValueOnce("v3");
      sdk.onTokenRefresh.mock.calls[0][1]("v3");
      await flush();
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(reportB).toHaveBeenCalledTimes(1);
    }
  });

  it("R3-5: retries token fetch and native refresh subscription on subsequent syncSession when the first sdk.onTokenRefresh throws synchronously", async () => {
    const sdk = createFakeSdk();
    sdk.onTokenRefresh.mockImplementationOnce(() => {
      throw new Error("native refresh bind failed");
    });
    const { coordinator } = createCoordinator({ sdk });
    const calls: DriverPushTokenReportInput[] = [];
    const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
      calls.push(input);
    });
    const session = {
      driverId: "driver-a",
      sessionEpoch: 1,
      reportToken,
    };

    sdk.getToken.mockResolvedValueOnce("v1");
    await expect(coordinator.syncSession(session)).resolves.toEqual({
      status: "reported",
    });
    expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);

    // SDK rotates to v2 while no native listener is installed.
    sdk.getToken.mockResolvedValue("v2");
    await expect(coordinator.syncSession(session)).resolves.toEqual({
      status: "reported",
    });
    expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(2);
    expect(calls).toEqual([
      { driverId: "driver-a", token: "v1", source: "register" },
      { driverId: "driver-a", token: "v2", source: "register" },
    ]);

    // Healthy repeated syncSession deduplicates without re-registering or re-subscribing.
    const requestCallsBefore = sdk.requestPermission.mock.calls.length;
    await expect(coordinator.syncSession(session)).resolves.toEqual({
      status: "already_reported",
    });
    expect(sdk.requestPermission).toHaveBeenCalledTimes(requestCallsBefore);
    expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(2);
    expect(reportToken).toHaveBeenCalledTimes(2);

    // Native listener from the 2nd attempt delivers v3 once.
    sdk.getToken.mockResolvedValueOnce("v3");
    sdk.onTokenRefresh.mock.calls[1][1]("v3");
    await flush();
    expect(calls).toEqual([
      { driverId: "driver-a", token: "v1", source: "register" },
      { driverId: "driver-a", token: "v2", source: "register" },
      { driverId: "driver-a", token: "v3", source: "refresh" },
    ]);
  });
});

describe("createDriverPushSessionCoordinator: Codex2 review round-4 regressions (R4-1–R4-4)", () => {
  const createDeferredPermission = () =>
    createDeferred<
      Awaited<ReturnType<DriverPushRegistrationSDK["hasPermission"]>>
    >();

  it("R4-1: prevents getToken() from overlapping a newly inserted pending deleteToken() on the same native instance", async () => {
    // Subcase A: back-to-back loadA.resolve(sdk) and grantB.resolve(AUTHORIZED).
    {
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      const loadA = createDeferred<DriverPushRegistrationSDK>();
      const grantB = createDeferredPermission();
      const deleteDeferred = createDeferred<void>();
      let loadCount = 0;
      const loadSDK = vi.fn(() => {
        loadCount += 1;
        return loadCount === 1 ? loadA.promise : Promise.resolve(sdk);
      });
      let currentToken = "v1";
      const events: string[] = [];
      sdk.getToken.mockImplementation(async () => {
        events.push("B.getToken");
        return currentToken;
      });
      sdk.deleteToken.mockImplementation(() => {
        events.push("delete-start");
        return deleteDeferred.promise.then(() => {
          currentToken = "v2";
          events.push("delete-end");
        });
      });
      sdk.requestPermission.mockReturnValueOnce(grantB.promise);

      const { coordinator } = createCoordinator({ platform: "ios", loadSDK });
      const reportA = vi.fn(async () => undefined);
      const reportB = vi.fn(async () => undefined);

      const syncA = coordinator.syncSession({
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken: reportA,
      });
      await Promise.resolve();
      await Promise.resolve();

      const logout = coordinator.syncSession(null);

      const syncB = coordinator.syncSession({
        driverId: "driver-b",
        sessionEpoch: 2,
        reportToken: reportB,
      });
      await flush();
      await flush();
      expect(sdk.requestPermission).toHaveBeenCalledTimes(1);

      // No await between resolving loadA and granting B's permission.
      loadA.resolve(sdk);
      grantB.resolve(AuthorizationStatus.AUTHORIZED);
      await flush();

      if (sdk.deleteToken.mock.calls.length > 0) {
        deleteDeferred.resolve(undefined);
      }

      await expect(syncA).resolves.toEqual({ status: "superseded" });
      await expect(logout).resolves.toEqual({ status: "signed_out" });
      await expect(syncB).resolves.toEqual({ status: "reported" });

      expect(reportA).not.toHaveBeenCalled();
      const deleteStartIdx = events.indexOf("delete-start");
      const getTokenIdx = events.indexOf("B.getToken");
      const deleteEndIdx = events.indexOf("delete-end");
      expect(getTokenIdx).toBeGreaterThanOrEqual(0);
      if (deleteStartIdx >= 0) {
        expect(deleteEndIdx).toBeGreaterThan(deleteStartIdx);
        expect(getTokenIdx).toBeGreaterThan(deleteEndIdx);
        expect(currentToken).toBe("v2");
      } else {
        expect(currentToken).toBe("v1");
      }
      expect(reportB).toHaveBeenCalledTimes(1);
      expect(reportB).toHaveBeenCalledWith({
        driverId: "driver-b",
        token: currentToken,
        source: "register",
      });
    }

    // Subcase B: waits for a second deleteToken() inserted while B is awaiting the first one.
    {
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      const loadA1 = createDeferred<DriverPushRegistrationSDK>();
      const loadA2 = createDeferred<DriverPushRegistrationSDK>();
      const grantB = createDeferredPermission();
      const delete1 = createDeferred<void>();
      const delete2 = createDeferred<void>();
      let loadCount = 0;
      const loadSDK = vi.fn(() => {
        loadCount += 1;
        if (loadCount === 1) return loadA1.promise;
        if (loadCount === 2) return loadA2.promise;
        return Promise.resolve(sdk);
      });
      let currentToken = "v1";
      const events: string[] = [];
      sdk.getToken.mockImplementation(async () => {
        events.push("B.getToken");
        return currentToken;
      });
      sdk.deleteToken
        .mockImplementationOnce(() => {
          events.push("delete1-start");
          return delete1.promise.then(() => {
            currentToken = "v1-after-del1";
            events.push("delete1-end");
          });
        })
        .mockImplementationOnce(() => {
          events.push("delete2-start");
          return delete2.promise.then(() => {
            currentToken = "v2";
            events.push("delete2-end");
          });
        });
      sdk.requestPermission.mockReturnValueOnce(grantB.promise);

      const { coordinator } = createCoordinator({ platform: "ios", loadSDK });
      const reportB = vi.fn(async () => undefined);

      const syncA1 = coordinator.syncSession({
        driverId: "driver-a1",
        sessionEpoch: 1,
        reportToken: vi.fn(async () => undefined),
      });
      await Promise.resolve();
      await Promise.resolve();
      const logout1 = coordinator.syncSession(null);

      const syncA2 = coordinator.syncSession({
        driverId: "driver-a2",
        sessionEpoch: 2,
        reportToken: vi.fn(async () => undefined),
      });
      await Promise.resolve();
      await Promise.resolve();
      const logout2 = coordinator.syncSession(null);

      const syncB = coordinator.syncSession({
        driverId: "driver-b",
        sessionEpoch: 3,
        reportToken: reportB,
      });
      await flush();
      await flush();

      loadA1.resolve(sdk);
      await flush();
      expect(events).toEqual(["delete1-start"]);

      grantB.resolve(AuthorizationStatus.AUTHORIZED);
      await flush();
      expect(events).toEqual(["delete1-start"]);

      loadA2.resolve(sdk);
      await flush();
      expect(events).toEqual(["delete1-start", "delete2-start"]);

      delete1.resolve(undefined);
      await flush();
      expect(events).toEqual(["delete1-start", "delete2-start", "delete1-end"]);

      delete2.resolve(undefined);
      await expect(syncA1).resolves.toEqual({ status: "superseded" });
      await expect(syncA2).resolves.toEqual({ status: "superseded" });
      await expect(logout1).resolves.toEqual({ status: "signed_out" });
      await expect(logout2).resolves.toEqual({ status: "signed_out" });
      await expect(syncB).resolves.toEqual({ status: "reported" });

      expect(events).toEqual([
        "delete1-start",
        "delete2-start",
        "delete1-end",
        "delete2-end",
        "B.getToken",
      ]);
      expect(reportB).toHaveBeenCalledWith({
        driverId: "driver-b",
        token: "v2",
        source: "register",
      });
    }

    // Subcase C (control): loadA resolves and flushes before grantB -> B waits and reports v2.
    {
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      const loadA = createDeferred<DriverPushRegistrationSDK>();
      const grantB = createDeferredPermission();
      const deleteDeferred = createDeferred<void>();
      let loadCount = 0;
      const loadSDK = vi.fn(() => {
        loadCount += 1;
        return loadCount === 1 ? loadA.promise : Promise.resolve(sdk);
      });
      let currentToken = "v1";
      const events: string[] = [];
      sdk.getToken.mockImplementation(async () => {
        events.push("B.getToken");
        return currentToken;
      });
      sdk.deleteToken.mockImplementation(() => {
        events.push("delete-start");
        return deleteDeferred.promise.then(() => {
          currentToken = "v2";
          events.push("delete-end");
        });
      });
      sdk.requestPermission.mockReturnValueOnce(grantB.promise);

      const { coordinator } = createCoordinator({ platform: "ios", loadSDK });
      const reportB = vi.fn(async () => undefined);
      const sessionB = {
        driverId: "driver-b",
        sessionEpoch: 2,
        reportToken: reportB,
      };

      const syncA = coordinator.syncSession({
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken: vi.fn(async () => undefined),
      });
      await Promise.resolve();
      await Promise.resolve();
      const logout = coordinator.syncSession(null);
      const syncB = coordinator.syncSession(sessionB);
      await flush();

      loadA.resolve(sdk);
      await flush();
      expect(events).toEqual(["delete-start"]);

      grantB.resolve(AuthorizationStatus.AUTHORIZED);
      await flush();
      expect(events).toEqual(["delete-start"]);

      deleteDeferred.resolve(undefined);
      await expect(syncA).resolves.toEqual({ status: "superseded" });
      await expect(logout).resolves.toEqual({ status: "signed_out" });
      await expect(syncB).resolves.toEqual({ status: "reported" });
      expect(events).toEqual(["delete-start", "delete-end", "B.getToken"]);
      expect(reportB).toHaveBeenCalledWith({
        driverId: "driver-b",
        token: "v2",
        source: "register",
      });
      await expect(coordinator.syncSession(sessionB)).resolves.toEqual({
        status: "already_reported",
      });
    }

    // Subcase D (control): grantB resolves and flushes before loadA -> old cleanup skips deleteToken.
    {
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      const loadA = createDeferred<DriverPushRegistrationSDK>();
      const grantB = createDeferredPermission();
      let loadCount = 0;
      const loadSDK = vi.fn(() => {
        loadCount += 1;
        return loadCount === 1 ? loadA.promise : Promise.resolve(sdk);
      });
      sdk.getToken.mockResolvedValue("v1");
      sdk.requestPermission.mockReturnValueOnce(grantB.promise);

      const { coordinator } = createCoordinator({ platform: "ios", loadSDK });
      const reportB = vi.fn(async () => undefined);

      const syncA = coordinator.syncSession({
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken: vi.fn(async () => undefined),
      });
      await Promise.resolve();
      await Promise.resolve();
      const logout = coordinator.syncSession(null);
      const syncB = coordinator.syncSession({
        driverId: "driver-b",
        sessionEpoch: 2,
        reportToken: reportB,
      });
      await flush();

      grantB.resolve(AuthorizationStatus.AUTHORIZED);
      await flush();
      loadA.resolve(sdk);
      await flush();

      await expect(syncA).resolves.toEqual({ status: "superseded" });
      await expect(logout).resolves.toEqual({ status: "signed_out" });
      await expect(syncB).resolves.toEqual({ status: "reported" });
      expect(sdk.deleteToken).not.toHaveBeenCalled();
      expect(reportB).toHaveBeenCalledWith({
        driverId: "driver-b",
        token: "v1",
        source: "register",
      });
    }

    // Subcase E: native onTokenRefresh waits for every pending deleteToken before calling getToken().
    {
      const sdk = createFakeSdk();
      const loadA1 = createDeferred<DriverPushRegistrationSDK>();
      const loadA2 = createDeferred<DriverPushRegistrationSDK>();
      const delete1 = createDeferred<void>();
      const delete2 = createDeferred<void>();
      let loadCount = 0;
      const loadSDK = vi.fn(() => {
        loadCount += 1;
        if (loadCount === 1) return loadA1.promise;
        if (loadCount === 2) return loadA2.promise;
        return Promise.resolve(sdk);
      });
      const events: string[] = [];
      let currentToken = "v1";
      sdk.getToken.mockImplementation(async () => {
        events.push("refresh.getToken");
        return currentToken;
      });
      sdk.deleteToken
        .mockImplementationOnce(() => {
          events.push("del1-start");
          return delete1.promise.then(() => {
            events.push("del1-end");
          });
        })
        .mockImplementationOnce(() => {
          events.push("del2-start");
          return delete2.promise.then(() => {
            currentToken = "v2";
            events.push("del2-end");
          });
        });

      const registration = createDriverPushRegistration({
        platform: "ios",
        nativeConfigured: true,
        loadSDK,
      });
      const listener = vi.fn();

      registration.onTokenChanged(vi.fn());
      await Promise.resolve();
      const unreg1 = registration.unregister();
      registration.onTokenChanged(vi.fn());
      await Promise.resolve();
      const unreg2 = registration.unregister();

      registration.onTokenChanged(listener);
      await flush();

      loadA1.resolve(sdk);
      await flush();
      expect(events).toEqual(["del1-start"]);

      const refresh =
        sdk.onTokenRefresh.mock.calls[
          sdk.onTokenRefresh.mock.calls.length - 1
        ][1];
      refresh("v2");
      await flush();
      expect(events).toEqual(["del1-start"]);

      loadA2.resolve(sdk);
      await flush();
      expect(events).toEqual(["del1-start", "del2-start"]);

      delete1.resolve(undefined);
      await flush();
      expect(events).toEqual(["del1-start", "del2-start", "del1-end"]);

      delete2.resolve(undefined);
      await unreg1;
      await unreg2;
      await flush();

      expect(events).toEqual([
        "del1-start",
        "del2-start",
        "del1-end",
        "del2-end",
        "refresh.getToken",
      ]);
      expect(listener).toHaveBeenCalledWith("v2");
    }
  });

  it("R4-2: checks effective permission before calling iOS registerDeviceForRemoteMessages", async () => {
    // Subcase A: back-to-back resolve old requestPermission(AUTHORIZED) and call getStatus() -> DENIED.
    {
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(false);
      const reqDeferred = createDeferredPermission();
      sdk.requestPermission.mockReturnValueOnce(reqDeferred.promise);
      sdk.hasPermission
        .mockResolvedValueOnce(AuthorizationStatus.NOT_DETERMINED)
        .mockResolvedValue(AuthorizationStatus.DENIED);

      const { registration, coordinator } = createCoordinator({
        platform: "ios",
        sdk,
      });
      const reportToken = vi.fn(async () => undefined);
      const events: string[] = [];
      let newerStatusPromise: Promise<string> | undefined;
      const stopHook = promiseHooks.onSettled((promise) => {
        if (promise === newerStatusPromise) {
          events.push("getStatus:settled");
        }
      });

      sdk.registerDeviceForRemoteMessages.mockImplementation(async () => {
        events.push("registerDeviceForRemoteMessages");
      });

      try {
        const syncA = coordinator.syncSession({
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken,
        });
        await flush();
        expect(sdk.requestPermission).toHaveBeenCalledTimes(1);
        expect(sdk.registerDeviceForRemoteMessages).not.toHaveBeenCalled();

        // No await between resolving the old requestPermission and invoking getStatus().
        reqDeferred.resolve(AuthorizationStatus.AUTHORIZED);
        newerStatusPromise = registration.permission.getStatus();

        await expect(newerStatusPromise).resolves.toBe("denied");
        await expect(syncA).resolves.toEqual({ status: "registration_failed" });
        expect(sdk.registerDeviceForRemoteMessages).not.toHaveBeenCalled();
        expect(sdk.getToken).not.toHaveBeenCalled();
        expect(reportToken).not.toHaveBeenCalled();
        expect(events).toEqual(["getStatus:settled"]);
      } finally {
        stopHook();
      }
    }

    // Subcase B (control): getStatus() resolves DENIED first, then old requestPermission resolves AUTHORIZED.
    {
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(false);
      const reqDeferred = createDeferredPermission();
      sdk.requestPermission.mockReturnValueOnce(reqDeferred.promise);
      sdk.hasPermission
        .mockResolvedValueOnce(AuthorizationStatus.NOT_DETERMINED)
        .mockResolvedValue(AuthorizationStatus.DENIED);

      const { registration, coordinator } = createCoordinator({
        platform: "ios",
        sdk,
      });
      const reportToken = vi.fn(async () => undefined);

      const syncA = coordinator.syncSession({
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      });
      await flush();

      await expect(registration.permission.getStatus()).resolves.toBe("denied");
      reqDeferred.resolve(AuthorizationStatus.AUTHORIZED);

      await expect(syncA).resolves.toEqual({ status: "registration_failed" });
      expect(sdk.registerDeviceForRemoteMessages).not.toHaveBeenCalled();
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(reportToken).not.toHaveBeenCalled();
    }

    // Subcase C (control): continuous authorization registers device and reports once.
    {
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(false);
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reportToken = vi.fn(async () => undefined);

      sdk.getToken.mockResolvedValueOnce("v1");
      await expect(
        coordinator.syncSession({
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken,
        }),
      ).resolves.toEqual({ status: "reported" });

      expect(sdk.registerDeviceForRemoteMessages).toHaveBeenCalledTimes(1);
      expect(sdk.getToken).toHaveBeenCalledTimes(1);
      expect(reportToken).toHaveBeenCalledTimes(1);
    }
  });

  it("R4-3: updates permission gate on foreground same-session sync even when inFlightSync is active", async () => {
    // Subcase A: iOS initial sync paused at registerDeviceForRemoteMessages, OS flips DENIED, foreground sync runs.
    {
      const sdk = createFakeSdk();
      const deviceRegDeferred = createDeferred<void>();
      sdk.isDeviceRegisteredForRemoteMessages
        .mockReturnValueOnce(false)
        .mockReturnValue(true);
      sdk.registerDeviceForRemoteMessages.mockReturnValueOnce(
        deviceRegDeferred.promise,
      );
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      await flush();
      expect(sdk.registerDeviceForRemoteMessages).toHaveBeenCalledTimes(1);

      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      sdk.requestPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      const sync2 = coordinator.syncSession(session);
      await flush();

      deviceRegDeferred.resolve(undefined);
      await expect(sync2).resolves.toEqual({ status: "permission_denied" });
      await expect(sync1).resolves.toEqual({ status: "permission_denied" });
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(sdk.onTokenRefresh).not.toHaveBeenCalled();
      expect(reportToken).not.toHaveBeenCalled();

      // Recovery: restoring permission allows next syncSession to report v1 once with a single subscription.
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      sdk.requestPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      sdk.getToken.mockResolvedValueOnce("v1");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
      expect(reportToken).toHaveBeenCalledTimes(1);
    }

    // Subcase A control: continuous AUTHORIZED while paused at registerDeviceForRemoteMessages reports once.
    {
      const sdk = createFakeSdk();
      const deviceRegDeferred = createDeferred<void>();
      sdk.isDeviceRegisteredForRemoteMessages
        .mockReturnValueOnce(false)
        .mockReturnValue(true);
      sdk.registerDeviceForRemoteMessages.mockReturnValueOnce(
        deviceRegDeferred.promise,
      );
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      sdk.getToken.mockResolvedValueOnce("v1");
      const sync1 = coordinator.syncSession(session);
      await flush();
      const sync2 = coordinator.syncSession(session);
      await flush();

      deviceRegDeferred.resolve(undefined);
      await expect(sync1).resolves.toEqual({ status: "reported" });
      await expect(sync2).resolves.toEqual({ status: "reported" });
      expect(sdk.registerDeviceForRemoteMessages).toHaveBeenCalledTimes(1);
      expect(sdk.getToken).toHaveBeenCalledTimes(1);
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
      expect(reportToken).toHaveBeenCalledTimes(1);
    }

    // Subcase B: both iOS and Android API 33, sync #1 waits on in-flight refresh permission, OS flips DENIED, sync #2 runs.
    for (const platform of ["ios", "android"] as const) {
      if (platform === "android") {
        platformState.Version = 33;
        permissionsAndroidCheck.mockResolvedValue(true);
        permissionsAndroidRequest.mockResolvedValue("granted");
      }

      const sdk = createFakeSdk();
      const { coordinator } = createCoordinator({ platform, sdk });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      sdk.getToken.mockResolvedValueOnce("v1");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      expect(reportToken).toHaveBeenCalledTimes(1);
      await flush();

      const pausedRefreshIos = createDeferredPermission();
      const pausedRefreshAndroid = createDeferred<boolean>();
      sdk.getToken.mockClear();
      sdk.hasPermission.mockClear();
      permissionsAndroidCheck.mockClear();

      if (platform === "android") {
        permissionsAndroidCheck
          .mockReturnValueOnce(pausedRefreshAndroid.promise)
          .mockResolvedValueOnce(true);
      } else {
        sdk.hasPermission
          .mockReturnValueOnce(pausedRefreshIos.promise)
          .mockResolvedValueOnce(AuthorizationStatus.AUTHORIZED);
      }

      const refresh = sdk.onTokenRefresh.mock.calls[0][1];
      sdk.getToken.mockResolvedValueOnce("v2");
      refresh("v2");
      await flush();

      // Foreground sync #1 reads granted and waits on the in-flight refresh.
      const fgSync1 = coordinator.syncSession(session);
      await flush();

      // Now OS flips to DENIED, and foreground sync #2 runs while sync #1 is still waiting.
      if (platform === "android") {
        permissionsAndroidCheck.mockResolvedValue(false);
        permissionsAndroidRequest.mockResolvedValue("denied");
      } else {
        sdk.hasPermission.mockResolvedValue(AuthorizationStatus.DENIED);
        sdk.requestPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      }
      const fgSync2 = coordinator.syncSession(session);
      await flush();

      if (platform === "android") {
        pausedRefreshAndroid.resolve(true);
      } else {
        pausedRefreshIos.resolve(AuthorizationStatus.AUTHORIZED);
      }

      await expect(fgSync2).resolves.toEqual({ status: "permission_denied" });
      await expect(fgSync1).resolves.toEqual({ status: "permission_denied" });
      if (platform === "android") {
        expect(sdk.hasPermission).not.toHaveBeenCalled();
      }
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
      expect(reportToken).toHaveBeenCalledTimes(1);

      // Recovery: restore permission and confirm v2 is reported once.
      if (platform === "android") {
        permissionsAndroidCheck.mockResolvedValue(true);
        permissionsAndroidRequest.mockResolvedValue("granted");
      } else {
        sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
        sdk.requestPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      }
      sdk.getToken.mockResolvedValueOnce("v2");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
      expect(reportToken).toHaveBeenCalledTimes(2);
    }

    // Subcase B control: continuous authorization with sync #1 and sync #2 while refresh perm paused reports v2 once.
    {
      const sdk = createFakeSdk();
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      sdk.getToken.mockResolvedValueOnce("v1");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      await flush();

      const pausedRefreshPerm = createDeferredPermission();
      sdk.getToken.mockClear();
      sdk.hasPermission.mockClear();
      sdk.hasPermission
        .mockReturnValueOnce(pausedRefreshPerm.promise)
        .mockResolvedValue(AuthorizationStatus.AUTHORIZED);

      sdk.getToken.mockResolvedValueOnce("v2");
      sdk.onTokenRefresh.mock.calls[0][1]("v2");
      await flush();

      const fgSync1 = coordinator.syncSession(session);
      await flush();
      const fgSync2 = coordinator.syncSession(session);
      await flush();

      pausedRefreshPerm.resolve(AuthorizationStatus.AUTHORIZED);
      await expect(fgSync1).resolves.toEqual({ status: "reported" });
      await expect(fgSync2).resolves.toEqual({ status: "reported" });
      expect(sdk.getToken).toHaveBeenCalledTimes(1);
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
      expect(reportToken).toHaveBeenCalledTimes(2);
    }
  });

  it("R4-4: does not call native requestPermission/PermissionsAndroid.request after aborting between register()'s context() awaits", async () => {
    for (const platform of ["ios", "android"] as const) {
      if (platform === "android") {
        platformState.Version = 33;
      }
      const getRequestMock = (sdk: ReturnType<typeof createFakeSdk>) =>
        platform === "android"
          ? permissionsAndroidRequest
          : sdk.requestPermission;

      for (const action of ["dispose", "logout", "switch"] as const) {
        permissionsAndroidCheck.mockResolvedValue(true);
        permissionsAndroidRequest.mockResolvedValue("granted");
        const sdk = createFakeSdk();
        const { registration, coordinator } = createCoordinator({
          platform,
          sdk,
        });
        const reportA = vi.fn(async () => undefined);
        const reportB = vi.fn(async () => undefined);

        // Pre-warm SDK context so context() resolves on a single microtask.
        await registration.permission.getStatus();
        const requestMock = getRequestMock(sdk);
        requestMock.mockClear();

        const syncA = coordinator.syncSession({
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken: reportA,
        });
        // Exactly one microtask: register() has passed its first await context(),
        // but requestPermission() has not yet invoked the native prompt.
        await Promise.resolve();
        expect(requestMock).not.toHaveBeenCalled();

        if (action === "dispose") {
          await coordinator.dispose();
          await expect(syncA).resolves.toEqual({ status: "superseded" });
          expect(requestMock).not.toHaveBeenCalled();
          expect(sdk.deleteToken).not.toHaveBeenCalled();
          expect(reportA).not.toHaveBeenCalled();
        } else if (action === "logout") {
          const logout = coordinator.syncSession(null);
          await expect(logout).resolves.toEqual({ status: "signed_out" });
          await expect(syncA).resolves.toEqual({ status: "superseded" });
          expect(requestMock).not.toHaveBeenCalled();
          expect(reportA).not.toHaveBeenCalled();
        } else {
          sdk.getToken.mockResolvedValueOnce("v-b");
          const syncB = coordinator.syncSession({
            driverId: "driver-b",
            sessionEpoch: 2,
            reportToken: reportB,
          });
          await expect(syncA).resolves.toEqual({ status: "superseded" });
          await expect(syncB).resolves.toEqual({ status: "reported" });
          expect(requestMock).toHaveBeenCalledTimes(1);
          expect(reportA).not.toHaveBeenCalled();
          expect(reportB).toHaveBeenCalledTimes(1);
        }
      }

      // Control: normal login calls request once and reports once.
      {
        permissionsAndroidCheck.mockResolvedValue(true);
        permissionsAndroidRequest.mockResolvedValue("granted");
        const sdk = createFakeSdk();
        const { registration, coordinator } = createCoordinator({
          platform,
          sdk,
        });
        const reportA = vi.fn(async () => undefined);
        await registration.permission.getStatus();
        const requestMock = getRequestMock(sdk);
        requestMock.mockClear();

        await expect(
          coordinator.syncSession({
            driverId: "driver-a",
            sessionEpoch: 1,
            reportToken: reportA,
          }),
        ).resolves.toEqual({ status: "reported" });
        expect(requestMock).toHaveBeenCalledTimes(1);
        expect(reportA).toHaveBeenCalledTimes(1);
      }

      // Control: immediate dispose (0 awaits) calls request 0 times and deleteToken 0 times.
      {
        const sdk = createFakeSdk();
        const { registration, coordinator } = createCoordinator({
          platform,
          sdk,
        });
        await registration.permission.getStatus();
        const requestMock = getRequestMock(sdk);
        requestMock.mockClear();

        const syncA = coordinator.syncSession({
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken: vi.fn(async () => undefined),
        });
        await coordinator.dispose();
        await expect(syncA).resolves.toEqual({ status: "superseded" });
        expect(requestMock).not.toHaveBeenCalled();
        expect(sdk.deleteToken).not.toHaveBeenCalled();
      }
    }
  });
});

describe("createDriverPushSessionCoordinator: Codex2 review round-5 regressions (R5-1–R5-4)", () => {
  const createDeferredPermission = () =>
    createDeferred<
      Awaited<ReturnType<DriverPushRegistrationSDK["hasPermission"]>>
    >();

  it("R5-1: checks actual notification permission via sdk.hasPermission before fetching or subscribing on Android below API 33", async () => {
    for (const apiLevel of [30, 32] as const) {
      platformState.Version = apiLevel;
      const sdk = createFakeSdk();
      // Matches RNFirebase messaging 23.8.8 on Android: requestPermission always resolves AUTHORIZED,
      // while hasPermission reads the actual areNotificationsEnabled() status.
      sdk.requestPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.DENIED);

      const { coordinator } = createCoordinator({ platform: "android", sdk });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "permission_denied",
      });
      expect(sdk.requestPermission).toHaveBeenCalledTimes(1);
      expect(permissionsAndroidRequest).not.toHaveBeenCalled();
      expect(permissionsAndroidCheck).not.toHaveBeenCalled();
      expect(sdk.hasPermission).toHaveBeenCalledTimes(1);
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(sdk.onTokenRefresh).not.toHaveBeenCalled();
      expect(reportToken).not.toHaveBeenCalled();

      // Recovery: OS notification enabled -> reports once with single listener.
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      sdk.getToken.mockResolvedValue(`token-api-${apiLevel}`);
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
      expect(reportToken).toHaveBeenCalledTimes(1);
      expect(reportToken).toHaveBeenCalledWith({
        driverId: "driver-a",
        token: `token-api-${apiLevel}`,
        source: "register",
      });
    }

    // Control: Android API 33 denied and recovery.
    {
      platformState.Version = 33;
      permissionsAndroidRequest.mockResolvedValue("denied");
      permissionsAndroidCheck.mockResolvedValue(false);
      const sdk = createFakeSdk();
      const { coordinator } = createCoordinator({ platform: "android", sdk });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "permission_denied",
      });
      expect(sdk.requestPermission).not.toHaveBeenCalled();
      expect(sdk.hasPermission).not.toHaveBeenCalled();
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(sdk.onTokenRefresh).not.toHaveBeenCalled();
      expect(reportToken).not.toHaveBeenCalled();

      permissionsAndroidRequest.mockResolvedValue("granted");
      permissionsAndroidCheck.mockResolvedValue(true);
      sdk.getToken.mockResolvedValue("token-api-33");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
      expect(reportToken).toHaveBeenCalledTimes(1);
      expect(reportToken).toHaveBeenCalledWith({
        driverId: "driver-a",
        token: "token-api-33",
        source: "register",
      });
    }

    // Control: Android API 30/32 initially granted.
    for (const apiLevel of [30, 32] as const) {
      platformState.Version = apiLevel;
      permissionsAndroidRequest.mockClear();
      permissionsAndroidCheck.mockClear();
      const sdk = createFakeSdk();
      sdk.requestPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      sdk.getToken.mockResolvedValue(`token-granted-${apiLevel}`);

      const { coordinator } = createCoordinator({ platform: "android", sdk });
      const reportToken = vi.fn(async () => undefined);

      await expect(
        coordinator.syncSession({
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken,
        }),
      ).resolves.toEqual({ status: "reported" });
      expect(permissionsAndroidRequest).not.toHaveBeenCalled();
      expect(sdk.requestPermission).toHaveBeenCalledTimes(1);
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
      expect(reportToken).toHaveBeenCalledTimes(1);
    }
  });

  it("R5-2: confirms with latest effective permission when Android 33 initial prompt races a concurrent same-session foreground sync", async () => {
    // Main case: Android API 33, initial check=false, double syncSession without await, user taps Allow.
    {
      platformState.Version = 33;
      let granted = false;
      const requestDeferred = createDeferred<string>();
      permissionsAndroidCheck.mockImplementation(async () => granted);
      permissionsAndroidRequest.mockReturnValueOnce(requestDeferred.promise);

      const sdk = createFakeSdk();
      sdk.getToken.mockResolvedValue("token-api33-allowed");
      const { registration, coordinator } = createCoordinator({
        platform: "android",
        sdk,
      });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      const sync2 = coordinator.syncSession(session);
      await flush();

      expect(permissionsAndroidCheck.mock.calls.length).toBeGreaterThanOrEqual(
        1,
      );
      expect(permissionsAndroidRequest).toHaveBeenCalledTimes(1);

      granted = true;
      requestDeferred.resolve("granted");

      await expect(sync1).resolves.toEqual({ status: "reported" });
      await expect(sync2).resolves.toEqual({ status: "reported" });
      expect(permissionsAndroidRequest).toHaveBeenCalledTimes(1);
      expect(sdk.getToken).toHaveBeenCalledTimes(1);
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
      expect(reportToken).toHaveBeenCalledTimes(1);
      await expect(registration.permission.getStatus()).resolves.toBe(
        "granted",
      );
    }

    // Control A: real denial.
    {
      platformState.Version = 33;
      const granted = false;
      const requestDeferred = createDeferred<string>();
      permissionsAndroidCheck.mockImplementation(async () => granted);
      permissionsAndroidRequest.mockReturnValueOnce(requestDeferred.promise);

      const sdk = createFakeSdk();
      const { coordinator } = createCoordinator({ platform: "android", sdk });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      const sync2 = coordinator.syncSession(session);
      await flush();

      requestDeferred.resolve("denied");

      await expect(sync1).resolves.toEqual({ status: "permission_denied" });
      await expect(sync2).resolves.toEqual({ status: "permission_denied" });
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(sdk.onTokenRefresh).not.toHaveBeenCalled();
      expect(reportToken).not.toHaveBeenCalled();
    }

    // Control B: late granted while OS check is still denied must NOT blindly trust late granted.
    {
      platformState.Version = 33;
      const granted = false;
      const requestDeferred = createDeferred<string>();
      permissionsAndroidCheck.mockImplementation(async () => granted);
      permissionsAndroidRequest.mockReturnValueOnce(requestDeferred.promise);

      const sdk = createFakeSdk();
      const { coordinator } = createCoordinator({ platform: "android", sdk });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      const sync2 = coordinator.syncSession(session);
      await flush();

      requestDeferred.resolve("granted");

      await expect(sync1).resolves.toEqual({ status: "permission_denied" });
      await expect(sync2).resolves.toEqual({ status: "permission_denied" });
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(sdk.onTokenRefresh).not.toHaveBeenCalled();
      expect(reportToken).not.toHaveBeenCalled();
    }

    // Control C: single login & already-granted double sync on API 33.
    {
      platformState.Version = 33;
      permissionsAndroidRequest.mockClear();
      permissionsAndroidCheck.mockResolvedValue(true);
      permissionsAndroidRequest.mockResolvedValue("granted");
      const sdkSingle = createFakeSdk();
      sdkSingle.getToken.mockResolvedValue("token-single");
      const single = createCoordinator({ platform: "android", sdk: sdkSingle });
      const reportSingle = vi.fn(async () => undefined);
      await expect(
        single.coordinator.syncSession({
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken: reportSingle,
        }),
      ).resolves.toEqual({ status: "reported" });
      expect(permissionsAndroidRequest).toHaveBeenCalledTimes(1);
      expect(sdkSingle.getToken).toHaveBeenCalledTimes(1);
      expect(sdkSingle.onTokenRefresh).toHaveBeenCalledTimes(1);
      expect(reportSingle).toHaveBeenCalledTimes(1);

      permissionsAndroidRequest.mockClear();
      const sdkDouble = createFakeSdk();
      sdkDouble.getToken.mockResolvedValue("token-double");
      const dbl = createCoordinator({ platform: "android", sdk: sdkDouble });
      const reportDouble = vi.fn(async () => undefined);
      const sessionDouble = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken: reportDouble,
      };
      const [r1, r2] = await Promise.all([
        dbl.coordinator.syncSession(sessionDouble),
        dbl.coordinator.syncSession(sessionDouble),
      ]);
      expect([r1, r2]).toEqual([
        { status: "reported" },
        { status: "reported" },
      ]);
      expect(permissionsAndroidRequest).toHaveBeenCalledTimes(1);
      expect(sdkDouble.getToken).toHaveBeenCalledTimes(1);
      expect(sdkDouble.onTokenRefresh).toHaveBeenCalledTimes(1);
      expect(reportDouble).toHaveBeenCalledTimes(1);
    }

    // Control D: iOS initial NOT_DETERMINED + double sync + user taps Allow.
    {
      let iosPerm: Awaited<
        ReturnType<DriverPushRegistrationSDK["hasPermission"]>
      > = AuthorizationStatus.NOT_DETERMINED;
      const requestDeferred = createDeferredPermission();
      const sdk = createFakeSdk();
      sdk.hasPermission.mockImplementation(async () => iosPerm);
      sdk.requestPermission.mockReturnValueOnce(requestDeferred.promise);
      sdk.getToken.mockResolvedValue("token-ios-allowed");

      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      const sync2 = coordinator.syncSession(session);
      await flush();
      expect(sdk.requestPermission).toHaveBeenCalledTimes(1);

      iosPerm = AuthorizationStatus.AUTHORIZED;
      requestDeferred.resolve(AuthorizationStatus.AUTHORIZED);

      await expect(sync1).resolves.toEqual({ status: "reported" });
      await expect(sync2).resolves.toEqual({ status: "reported" });
      expect(sdk.requestPermission).toHaveBeenCalledTimes(1);
      expect(sdk.getToken).toHaveBeenCalledTimes(1);
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
      expect(reportToken).toHaveBeenCalledTimes(1);
    }
  });

  it("R5-3: installs native refresh listener before initial getToken and reconciles missed background token updates on foreground sync", async () => {
    // Subcase A: refresh arrives while initial getToken(v1) is in flight (no flush before resolving v1).
    {
      const activeListeners = new Set<(token: string) => void>();
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      sdk.onTokenRefresh.mockImplementation((_messaging, listener) => {
        activeListeners.add(listener);
        return () => {
          activeListeners.delete(listener);
        };
      });
      const deferredV1 = createDeferred<string>();
      let currentToken = "v1";
      let getTokenCalls = 0;
      sdk.getToken.mockImplementation(() => {
        getTokenCalls += 1;
        return getTokenCalls === 1
          ? deferredV1.promise
          : Promise.resolve(currentToken);
      });

      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reported: DriverPushTokenReportInput[] = [];
      const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
        reported.push(input);
      });
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      await flush();

      expect(getTokenCalls).toBe(1);
      expect(activeListeners.size).toBe(1);

      currentToken = "v2";
      for (const listener of activeListeners) {
        listener("v2");
      }
      deferredV1.resolve("v1");

      await sync1;
      await flush();

      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
      expect(reported).toEqual([
        { driverId: "driver-a", token: "v1", source: "register" },
        { driverId: "driver-a", token: "v2", source: "refresh" },
      ]);

      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "already_reported",
      });
      expect(reportToken).toHaveBeenCalledTimes(2);
    }

    // Subcase A2: flush between firing v2 and resolving deferredV1 -> v2 reports, stale v1 is superseded.
    {
      const activeListeners = new Set<(token: string) => void>();
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      sdk.onTokenRefresh.mockImplementation((_messaging, listener) => {
        activeListeners.add(listener);
        return () => {
          activeListeners.delete(listener);
        };
      });
      const deferredV1 = createDeferred<string>();
      let currentToken = "v1";
      let getTokenCalls = 0;
      sdk.getToken.mockImplementation(() => {
        getTokenCalls += 1;
        return getTokenCalls === 1
          ? deferredV1.promise
          : Promise.resolve(currentToken);
      });

      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reported: DriverPushTokenReportInput[] = [];
      const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
        reported.push(input);
      });
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      await flush();
      expect(activeListeners.size).toBe(1);

      currentToken = "v2";
      for (const listener of activeListeners) {
        listener("v2");
      }
      await flush();
      deferredV1.resolve("v1");

      await expect(sync1).resolves.toEqual({ status: "superseded" });
      await flush();

      expect(reported).toEqual([
        { driverId: "driver-a", token: "v2", source: "refresh" },
      ]);
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "already_reported",
      });
      expect(reportToken).toHaveBeenCalledTimes(1);
    }

    // Subcase A3: logout control while initial getToken is paused after listener installation.
    {
      const activeListeners = new Set<(token: string) => void>();
      const captured: Array<(token: string) => void> = [];
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      sdk.onTokenRefresh.mockImplementation((_messaging, listener) => {
        activeListeners.add(listener);
        captured.push(listener);
        return () => {
          activeListeners.delete(listener);
        };
      });
      const deferredV1 = createDeferred<string>();
      sdk.getToken.mockReturnValueOnce(deferredV1.promise);

      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reportToken = vi.fn(async () => undefined);

      const sync1 = coordinator.syncSession({
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      });
      await flush();
      expect(activeListeners.size).toBe(1);

      await expect(coordinator.syncSession(null)).resolves.toEqual({
        status: "signed_out",
      });
      expect(activeListeners.size).toBe(0);

      for (const listener of captured) {
        listener("v2-after-logout");
      }
      deferredV1.resolve("v1-after-logout");
      await expect(sync1).resolves.toEqual({ status: "superseded" });
      await flush();
      expect(reportToken).not.toHaveBeenCalled();
    }

    // Subcase B: background token rotation with NO onTokenRefresh event -> foreground sync reconciles.
    {
      let currentToken = "v1";
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      sdk.getToken.mockImplementation(async () => currentToken);

      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reported: DriverPushTokenReportInput[] = [];
      const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
        reported.push(input);
      });
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });

      currentToken = "v2";
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      expect(reported).toEqual([
        { driverId: "driver-a", token: "v1", source: "register" },
        { driverId: "driver-a", token: "v2", source: "refresh" },
      ]);
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
      expect(sdk.requestPermission).toHaveBeenCalledTimes(1);

      // Healthy repeated syncSession deduplicates.
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "already_reported",
      });
      expect(reportToken).toHaveBeenCalledTimes(2);

      // Denied control: zero getToken and zero report.
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      currentToken = "v3";
      sdk.getToken.mockClear();
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "permission_denied",
      });
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(reportToken).toHaveBeenCalledTimes(2);

      // Restore permission and verify logout/switch during paused foreground getToken.
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      for (const action of ["logout", "switch"] as const) {
        const pausedFg = createDeferred<string>();
        const localSdk = createFakeSdk();
        localSdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
        localSdk.getToken.mockResolvedValueOnce("v1");
        const local = createCoordinator({ platform: "ios", sdk: localSdk });
        const reportA = vi.fn(async () => undefined);
        const reportB = vi.fn(async () => undefined);
        const sessionA = {
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken: reportA,
        };

        await expect(local.coordinator.syncSession(sessionA)).resolves.toEqual({
          status: "reported",
        });

        localSdk.getToken.mockReturnValueOnce(pausedFg.promise);
        const fgSync = local.coordinator.syncSession(sessionA);
        await flush();

        if (action === "logout") {
          await expect(local.coordinator.syncSession(null)).resolves.toEqual({
            status: "signed_out",
          });
        } else {
          localSdk.getToken.mockResolvedValueOnce("v-b");
          await expect(
            local.coordinator.syncSession({
              driverId: "driver-b",
              sessionEpoch: 2,
              reportToken: reportB,
            }),
          ).resolves.toEqual({ status: "reported" });
        }

        pausedFg.resolve("v2-stale");
        await expect(fgSync).resolves.toEqual({ status: "superseded" });
        await flush();
        expect(reportA).toHaveBeenCalledTimes(1);
        if (action === "switch") {
          expect(reportB).toHaveBeenCalledTimes(1);
          expect(reportB).toHaveBeenCalledWith({
            driverId: "driver-b",
            token: "v-b",
            source: "register",
          });
        }
      }
    }
  });

  it("R5-4: preserves read-only getStatus ordering in createDriverPushRegistration so an earlier granted read cannot unblock after a newer undetermined read", async () => {
    // Main case: requestPermission(NOT_DETERMINED) locks out refresh -> 1st getStatus paused -> 2nd getStatus returns undetermined -> 1st resolves AUTHORIZED.
    {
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

      sdk.requestPermission.mockResolvedValueOnce(
        AuthorizationStatus.NOT_DETERMINED,
      );
      await expect(registration.register()).resolves.toEqual({
        status: "permission_denied",
      });

      const deferredEarly = createDeferredPermission();
      sdk.hasPermission
        .mockReturnValueOnce(deferredEarly.promise)
        .mockResolvedValueOnce(AuthorizationStatus.NOT_DETERMINED);

      const earlyRead = registration.permission.getStatus();
      await expect(registration.permission.getStatus()).resolves.toBe(
        "undetermined",
      );

      deferredEarly.resolve(AuthorizationStatus.AUTHORIZED);
      await expect(earlyRead).resolves.toBe("granted");

      sdk.getToken.mockClear();
      refreshCallback("rotated-should-stay-blocked");
      await flush();

      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(listener).not.toHaveBeenCalled();

      // Control C: a brand new granted getStatus() unblocks refresh once.
      sdk.hasPermission.mockResolvedValueOnce(AuthorizationStatus.AUTHORIZED);
      await expect(registration.permission.getStatus()).resolves.toBe(
        "granted",
      );
      sdk.getToken.mockResolvedValueOnce("legit-after-fresh-grant");
      refreshCallback("legit-after-fresh-grant");
      await flush();

      expect(sdk.getToken).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith("legit-after-fresh-grant");
    }

    // Control A: 2nd getStatus() returns DENIED.
    {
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

      sdk.requestPermission.mockResolvedValueOnce(
        AuthorizationStatus.NOT_DETERMINED,
      );
      await expect(registration.register()).resolves.toEqual({
        status: "permission_denied",
      });

      const deferredEarly = createDeferredPermission();
      sdk.hasPermission
        .mockReturnValueOnce(deferredEarly.promise)
        .mockResolvedValueOnce(AuthorizationStatus.DENIED);

      const earlyRead = registration.permission.getStatus();
      await expect(registration.permission.getStatus()).resolves.toBe("denied");

      deferredEarly.resolve(AuthorizationStatus.AUTHORIZED);
      await expect(earlyRead).resolves.toBe("granted");

      sdk.getToken.mockClear();
      refreshCallback("rotated-after-denied");
      await flush();

      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(listener).not.toHaveBeenCalled();
    }

    // Control B: unsubscribe + resubscribe between 1st getStatus() start and resolution.
    {
      const sdk = createFakeSdk();
      const registration = createDriverPushRegistration({
        platform: "ios",
        nativeConfigured: true,
        loadSDK: async () => sdk,
      });
      const off1 = registration.onTokenChanged(vi.fn());
      await flush();

      sdk.requestPermission.mockResolvedValueOnce(
        AuthorizationStatus.NOT_DETERMINED,
      );
      await expect(registration.register()).resolves.toEqual({
        status: "permission_denied",
      });

      const deferredEarly = createDeferredPermission();
      sdk.hasPermission.mockReturnValueOnce(deferredEarly.promise);
      const earlyRead = registration.permission.getStatus();
      await flush();

      off1();
      const listener2 = vi.fn();
      registration.onTokenChanged(listener2);
      await flush();
      const refreshCallback =
        sdk.onTokenRefresh.mock.calls[
          sdk.onTokenRefresh.mock.calls.length - 1
        ][1];

      deferredEarly.resolve(AuthorizationStatus.AUTHORIZED);
      await expect(earlyRead).resolves.toBe("granted");

      sdk.getToken.mockClear();
      refreshCallback("rotated-after-resubscribe");
      await flush();

      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(listener2).not.toHaveBeenCalled();
    }

    // Control D: legitimate initial authorization.
    {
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

      await expect(registration.register()).resolves.toEqual({
        status: "registered",
        token: "token-initial",
      });

      sdk.getToken.mockResolvedValueOnce("legit-initial-refresh");
      refreshCallback("legit-initial-refresh");
      await flush();

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith("legit-initial-refresh");
    }
  });

  it("R6-1: checks foreground readCurrentToken fetchSeq before enqueueing so an interleaved native refresh v2 is never overwritten by stale fg v1", async () => {
    // Main case: fg.resolve("v1") and native.resolve("v2") back-to-back without await.
    {
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      sdk.getToken.mockResolvedValueOnce("v1");
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reported: DriverPushTokenReportInput[] = [];
      const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
        reported.push(input);
      });
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      const refresh = sdk.onTokenRefresh.mock.calls[0][1];

      const fg = createDeferred<string>();
      const native = createDeferred<string>();
      sdk.getToken.mockClear();
      sdk.getToken
        .mockReturnValueOnce(fg.promise)
        .mockReturnValueOnce(native.promise);

      const fgSync = coordinator.syncSession(session);
      await flush();
      await flush();
      expect(sdk.getToken).toHaveBeenCalledTimes(1);

      refresh("v2");
      await flush();
      await flush();
      expect(sdk.getToken).toHaveBeenCalledTimes(2);

      // No await between resolving fg and native.
      fg.resolve("v1");
      native.resolve("v2");

      await expect(fgSync).resolves.toEqual({ status: "reported" });
      await flush();

      expect(reported).toEqual([
        { driverId: "driver-a", token: "v1", source: "register" },
        { driverId: "driver-a", token: "v2", source: "refresh" },
      ]);

      sdk.getToken.mockResolvedValueOnce("v2");
      refresh("v2");
      await flush();
      expect(reportToken).toHaveBeenCalledTimes(2);

      sdk.getToken.mockResolvedValueOnce("v2");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "already_reported",
      });
      expect(reportToken).toHaveBeenCalledTimes(2);
    }

    // Control A: report failure on v2 stays retryable and stale v1 is not re-reported.
    {
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      sdk.getToken.mockResolvedValueOnce("v1");
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reported: DriverPushTokenReportInput[] = [];
      let failV2Once = true;
      const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
        if (input.token === "v2" && failV2Once) {
          failV2Once = false;
          throw new Error("transient report failure");
        }
        reported.push(input);
      });
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      const refresh = sdk.onTokenRefresh.mock.calls[0][1];

      const fg = createDeferred<string>();
      const native = createDeferred<string>();
      sdk.getToken.mockClear();
      sdk.getToken
        .mockReturnValueOnce(fg.promise)
        .mockReturnValueOnce(native.promise);

      const fgSync = coordinator.syncSession(session);
      await flush();
      await flush();

      refresh("v2");
      await flush();
      await flush();

      fg.resolve("v1");
      native.resolve("v2");

      await expect(fgSync).resolves.toEqual({
        status: "report_failed",
        message: "Driver push token reporting failed",
      });
      await flush();
      expect(reported).toEqual([
        { driverId: "driver-a", token: "v1", source: "register" },
      ]);

      sdk.getToken.mockResolvedValueOnce("v2");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      expect(reported).toEqual([
        { driverId: "driver-a", token: "v1", source: "register" },
        { driverId: "driver-a", token: "v2", source: "register" },
      ]);
    }

    // Control B: reverse resolution order and logout while both reads are paused.
    {
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      sdk.getToken.mockResolvedValueOnce("v1");
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reported: DriverPushTokenReportInput[] = [];
      const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
        reported.push(input);
      });
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      const refresh = sdk.onTokenRefresh.mock.calls[0][1];

      const fg = createDeferred<string>();
      const native = createDeferred<string>();
      sdk.getToken
        .mockReturnValueOnce(fg.promise)
        .mockReturnValueOnce(native.promise);

      const fgSync = coordinator.syncSession(session);
      await flush();
      await flush();
      refresh("v2");
      await flush();
      await flush();

      native.resolve("v2");
      fg.resolve("v1");
      await expect(fgSync).resolves.toEqual({ status: "reported" });
      await flush();
      expect(reported).toEqual([
        { driverId: "driver-a", token: "v1", source: "register" },
        { driverId: "driver-a", token: "v2", source: "refresh" },
      ]);

      sdk.getToken.mockResolvedValueOnce("v2");
      refresh("v2");
      await flush();
      expect(reportToken).toHaveBeenCalledTimes(2);

      // Logout while both fg and native reads are paused.
      const fgLogout = createDeferred<string>();
      const nativeLogout = createDeferred<string>();
      sdk.getToken
        .mockReturnValueOnce(fgLogout.promise)
        .mockReturnValueOnce(nativeLogout.promise);
      const fgSyncLogout = coordinator.syncSession(session);
      await flush();
      await flush();
      refresh("v3");
      await flush();
      await flush();

      await expect(coordinator.syncSession(null)).resolves.toEqual({
        status: "signed_out",
      });
      fgLogout.resolve("v2-stale");
      nativeLogout.resolve("v3-stale");
      await expect(fgSyncLogout).resolves.toEqual({ status: "superseded" });
      await flush();
      expect(reportToken).toHaveBeenCalledTimes(2);
    }
  });

  it("R6-2: reconciles missed background token rotation on foreground sync even when an older report or pre-foreground refresh getToken is in flight, coalescing waiting reconciliations", async () => {
    // Subcase A: initial v1 paused in reportToken, SDK rotates to v2 without event, foreground sync runs.
    {
      let currentToken = "v1";
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      sdk.getToken.mockImplementation(async () => currentToken);

      const reportV1 = createDeferred<void>();
      const reported: DriverPushTokenReportInput[] = [];
      const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
        if (input.token === "v1") {
          await reportV1.promise;
        }
        reported.push(input);
      });
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      await flush();
      await flush();
      expect(reportToken).toHaveBeenCalledTimes(1);

      currentToken = "v2";
      const fgSync = coordinator.syncSession(session);
      await flush();
      await flush();

      reportV1.resolve(undefined);

      await expect(sync1).resolves.toEqual({ status: "reported" });
      await expect(fgSync).resolves.toEqual({ status: "reported" });
      expect(reported).toEqual([
        { driverId: "driver-a", token: "v1", source: "register" },
        { driverId: "driver-a", token: "v2", source: "refresh" },
      ]);
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);

      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "already_reported",
      });
      expect(reportToken).toHaveBeenCalledTimes(2);
    }

    // Subcase B: logged in v0, refresh v1 paused in reportToken, two concurrent foreground syncs coalesce reconciliation.
    {
      let currentToken = "v0";
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      sdk.getToken.mockImplementation(async () => currentToken);

      const reportV1 = createDeferred<void>();
      const reported: DriverPushTokenReportInput[] = [];
      const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
        if (input.token === "v1") {
          await reportV1.promise;
        }
        reported.push(input);
      });
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      const refresh = sdk.onTokenRefresh.mock.calls[0][1];

      currentToken = "v1";
      refresh("v1");
      await flush();
      await flush();
      expect(reportToken).toHaveBeenCalledTimes(2);

      currentToken = "v2";
      sdk.getToken.mockClear();
      const fg1 = coordinator.syncSession(session);
      const fg2 = coordinator.syncSession(session);
      await flush();
      await flush();

      reportV1.resolve(undefined);

      await expect(fg1).resolves.toEqual({ status: "reported" });
      await expect(fg2).resolves.toEqual({ status: "reported" });
      expect(reported).toEqual([
        { driverId: "driver-a", token: "v0", source: "register" },
        { driverId: "driver-a", token: "v1", source: "refresh" },
        { driverId: "driver-a", token: "v2", source: "refresh" },
      ]);
      expect(sdk.getToken).toHaveBeenCalledTimes(1);
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
    }

    // Subcase C: logged in v0, native refresh already started getToken(v1) paused on refreshGetV1, SDK rotates to v2.
    {
      let currentToken = "v0";
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      sdk.getToken.mockImplementation(async () => currentToken);

      const reported: DriverPushTokenReportInput[] = [];
      const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
        reported.push(input);
      });
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      const refresh = sdk.onTokenRefresh.mock.calls[0][1];

      const refreshGetV1 = createDeferred<string>();
      sdk.getToken.mockReturnValueOnce(refreshGetV1.promise);
      refresh("v1");
      await flush();
      await flush();
      expect(sdk.getToken).toHaveBeenCalledTimes(2);

      currentToken = "v2";
      const fgSync = coordinator.syncSession(session);
      await flush();
      await flush();

      refreshGetV1.resolve("v1");

      await expect(fgSync).resolves.toEqual({ status: "reported" });
      expect(reported).toEqual([
        { driverId: "driver-a", token: "v0", source: "register" },
        { driverId: "driver-a", token: "v1", source: "refresh" },
        { driverId: "driver-a", token: "v2", source: "refresh" },
      ]);
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
    }

    // Subcase D: controls for no-rotation, logout, and permission denied while waiting on reportV1.
    {
      // No-rotation control.
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      sdk.getToken.mockResolvedValue("v1");
      const reportV1 = createDeferred<void>();
      const reportToken = vi.fn(async () => {
        await reportV1.promise;
      });
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      await flush();
      await flush();
      const fgSync = coordinator.syncSession(session);
      await flush();
      await flush();

      reportV1.resolve(undefined);
      await expect(sync1).resolves.toEqual({ status: "reported" });
      await expect(fgSync).resolves.toEqual({ status: "reported" });
      expect(reportToken).toHaveBeenCalledTimes(1);
    }
    {
      // Logout control.
      let currentToken = "v1";
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      sdk.getToken.mockImplementation(async () => currentToken);
      const reportV1 = createDeferred<void>();
      const reportToken = vi.fn(async () => {
        await reportV1.promise;
      });
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      await flush();
      await flush();
      currentToken = "v2";
      sdk.getToken.mockClear();
      const fgSync = coordinator.syncSession(session);
      await flush();
      await flush();

      await expect(coordinator.syncSession(null)).resolves.toEqual({
        status: "signed_out",
      });
      reportV1.resolve(undefined);
      await expect(sync1).resolves.toEqual({ status: "superseded" });
      await expect(fgSync).resolves.toEqual({ status: "superseded" });
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(reportToken).toHaveBeenCalledTimes(1);
    }
    {
      // Denied control.
      let currentToken = "v1";
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      sdk.getToken.mockImplementation(async () => currentToken);
      const reportV1 = createDeferred<void>();
      const reportToken = vi.fn(async () => {
        await reportV1.promise;
      });
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      await flush();
      await flush();
      currentToken = "v2";
      sdk.getToken.mockClear();
      const fgSync1 = coordinator.syncSession(session);
      await flush();
      await flush();

      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      sdk.requestPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      const fgSync2 = await coordinator.syncSession(session);
      expect(fgSync2).toEqual({ status: "permission_denied" });

      reportV1.resolve(undefined);
      await expect(sync1).resolves.toEqual({ status: "reported" });
      await expect(fgSync1).resolves.toEqual({ status: "permission_denied" });
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(reportToken).toHaveBeenCalledTimes(1);
    }
  });

  it("R6-3: verifies latest Android 33 permission when requestPermission(granted) and an overlapping pre-grant check(false) resolve in request-first order", async () => {
    // Subcase A: sync1 paused on request, sync2 paused on check(false), subsequent check=true, same-tick request("granted") then check(false).
    {
      platformState.Version = 33;
      const requestDeferred = createDeferred<string>();
      const checkDeferred = createDeferred<boolean>();
      permissionsAndroidRequest.mockClear();
      permissionsAndroidCheck.mockClear();
      permissionsAndroidRequest.mockReturnValueOnce(requestDeferred.promise);

      const sdk = createFakeSdk();
      sdk.getToken.mockResolvedValue("token-api33-r6-3a");
      const { registration, coordinator } = createCoordinator({
        platform: "android",
        sdk,
      });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      await flush();
      await flush();
      expect(permissionsAndroidRequest).toHaveBeenCalledTimes(1);

      permissionsAndroidCheck.mockReturnValueOnce(checkDeferred.promise);
      const sync2 = coordinator.syncSession(session);
      await flush();
      await flush();
      expect(permissionsAndroidCheck).toHaveBeenCalledTimes(1);

      permissionsAndroidCheck.mockResolvedValue(true);
      requestDeferred.resolve("granted");
      checkDeferred.resolve(false);

      await expect(sync1).resolves.toEqual({ status: "reported" });
      await expect(sync2).resolves.toEqual({ status: "reported" });
      expect(permissionsAndroidRequest).toHaveBeenCalledTimes(1);
      expect(sdk.getToken).toHaveBeenCalledTimes(1);
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
      expect(reportToken).toHaveBeenCalledTimes(1);
      await expect(registration.permission.getStatus()).resolves.toBe(
        "granted",
      );

      // Subsequent revocation control.
      permissionsAndroidCheck.mockResolvedValue(false);
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "permission_denied",
      });
      expect(sdk.getToken).toHaveBeenCalledTimes(1);
      expect(reportToken).toHaveBeenCalledTimes(1);
    }

    // Subcase B: both sync1 and sync2 fired back-to-back without await; check starts first.
    for (const mode of ["same-tick", "delayed-check"] as const) {
      platformState.Version = 33;
      const requestDeferred = createDeferred<string>();
      const checkDeferred = createDeferred<boolean>();
      permissionsAndroidRequest.mockClear();
      permissionsAndroidCheck.mockClear();
      permissionsAndroidCheck.mockReturnValueOnce(checkDeferred.promise);
      permissionsAndroidRequest.mockReturnValueOnce(requestDeferred.promise);

      const sdk = createFakeSdk();
      sdk.getToken.mockResolvedValue(`token-api33-r6-3b-${mode}`);
      const { coordinator } = createCoordinator({
        platform: "android",
        sdk,
      });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      const sync2 = coordinator.syncSession(session);
      await flush();
      await flush();
      expect(permissionsAndroidCheck).toHaveBeenCalledTimes(1);
      expect(permissionsAndroidRequest).toHaveBeenCalledTimes(1);

      permissionsAndroidCheck.mockResolvedValue(true);
      requestDeferred.resolve("granted");
      if (mode === "delayed-check") {
        await flush();
      }
      checkDeferred.resolve(false);

      await expect(sync1).resolves.toEqual({ status: "reported" });
      await expect(sync2).resolves.toEqual({ status: "reported" });
      expect(sdk.getToken).toHaveBeenCalledTimes(1);
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
      expect(reportToken).toHaveBeenCalledTimes(1);
    }

    // Subcase C: true denial and stale granted while OS check remains false.
    for (const requestResult of ["denied", "granted"] as const) {
      platformState.Version = 33;
      const requestDeferred = createDeferred<string>();
      const checkDeferred = createDeferred<boolean>();
      permissionsAndroidRequest.mockClear();
      permissionsAndroidCheck.mockClear();
      permissionsAndroidRequest.mockReturnValueOnce(requestDeferred.promise);

      const sdk = createFakeSdk();
      const { coordinator } = createCoordinator({
        platform: "android",
        sdk,
      });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      await flush();
      await flush();
      expect(permissionsAndroidRequest).toHaveBeenCalledTimes(1);

      permissionsAndroidCheck.mockReturnValueOnce(checkDeferred.promise);
      const sync2 = coordinator.syncSession(session);
      await flush();
      await flush();
      expect(permissionsAndroidCheck).toHaveBeenCalledTimes(1);

      permissionsAndroidCheck.mockResolvedValue(false);
      requestDeferred.resolve(requestResult);
      checkDeferred.resolve(false);

      await expect(sync1).resolves.toEqual({ status: "permission_denied" });
      await expect(sync2).resolves.toEqual({ status: "permission_denied" });
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(sdk.onTokenRefresh).not.toHaveBeenCalled();
      expect(reportToken).not.toHaveBeenCalled();
    }
  });
});

describe("createDriverPushSessionCoordinator: Codex2 review round-7 regressions (R7-1–R7-4)", () => {
  const createDeferredPermission = () =>
    createDeferred<
      Awaited<ReturnType<DriverPushRegistrationSDK["hasPermission"]>>
    >();

  it("R7-1: skips iOS requestPermission when permission is already denied, while preserving first-time prompt, recovery, standalone register, and Android 33 contracts", async () => {
    // Subcase A: pre-read getStatus() -> denied, initial sync, repeated sync, logout + relogin, then recovery.
    {
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(false);
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      sdk.requestPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      const { registration, coordinator } = createCoordinator({
        platform: "ios",
        sdk,
      });
      const reportToken = vi.fn(async () => undefined);
      const sessionA = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      await expect(registration.permission.getStatus()).resolves.toBe("denied");
      await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
        status: "permission_denied",
      });
      expect(sdk.requestPermission).not.toHaveBeenCalled();
      expect(sdk.registerDeviceForRemoteMessages).not.toHaveBeenCalled();
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(sdk.onTokenRefresh).not.toHaveBeenCalled();
      expect(reportToken).not.toHaveBeenCalled();

      await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
        status: "permission_denied",
      });
      expect(sdk.requestPermission).not.toHaveBeenCalled();

      await expect(coordinator.syncSession(null)).resolves.toEqual({
        status: "signed_out",
      });
      await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
        status: "permission_denied",
      });
      expect(sdk.requestPermission).not.toHaveBeenCalled();
      expect(sdk.registerDeviceForRemoteMessages).not.toHaveBeenCalled();
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(sdk.onTokenRefresh).not.toHaveBeenCalled();
      expect(reportToken).not.toHaveBeenCalled();

      // Recovery after user enables notifications in OS Settings.
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      sdk.requestPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      sdk.getToken.mockResolvedValueOnce("token-r7-1-recovered");
      await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
        status: "reported",
      });
      expect(reportToken).toHaveBeenCalledTimes(1);
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
    }

    // Subcase B: cold-start iOS syncSession with no prior getStatus() call.
    {
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(false);
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      sdk.requestPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reportToken = vi.fn(async () => undefined);

      await expect(
        coordinator.syncSession({
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken,
        }),
      ).resolves.toEqual({ status: "permission_denied" });
      expect(sdk.requestPermission).not.toHaveBeenCalled();
      expect(sdk.registerDeviceForRemoteMessages).not.toHaveBeenCalled();
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(sdk.onTokenRefresh).not.toHaveBeenCalled();
      expect(reportToken).not.toHaveBeenCalled();
    }

    // Control C: iOS NOT_DETERMINED still prompts once (allow and deny outcomes).
    {
      const sdk = createFakeSdk();
      sdk.hasPermission
        .mockResolvedValueOnce(AuthorizationStatus.NOT_DETERMINED)
        .mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      sdk.requestPermission.mockResolvedValueOnce(
        AuthorizationStatus.AUTHORIZED,
      );
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reportToken = vi.fn(async () => undefined);

      await expect(
        coordinator.syncSession({
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken,
        }),
      ).resolves.toEqual({ status: "reported" });
      expect(sdk.requestPermission).toHaveBeenCalledTimes(1);
      expect(reportToken).toHaveBeenCalledTimes(1);
    }
    {
      const sdk = createFakeSdk();
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.NOT_DETERMINED);
      sdk.requestPermission.mockResolvedValueOnce(AuthorizationStatus.DENIED);
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reportToken = vi.fn(async () => undefined);

      await expect(
        coordinator.syncSession({
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken,
        }),
      ).resolves.toEqual({ status: "permission_denied" });
      expect(sdk.requestPermission).toHaveBeenCalledTimes(1);
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(reportToken).not.toHaveBeenCalled();
    }

    // Control D: standalone register() and Android API 33 contracts remain unchanged.
    {
      const sdk = createFakeSdk();
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      sdk.requestPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      const registration = createDriverPushRegistration({
        platform: "ios",
        nativeConfigured: true,
        loadSDK: async () => sdk,
      });

      await expect(registration.register()).resolves.toEqual({
        status: "permission_denied",
      });
      expect(sdk.requestPermission).toHaveBeenCalledTimes(1);
    }
    {
      platformState.Version = 33;
      permissionsAndroidCheck.mockClear();
      permissionsAndroidRequest.mockClear();
      permissionsAndroidRequest.mockResolvedValueOnce("denied");
      const sdk = createFakeSdk();
      const { coordinator } = createCoordinator({ platform: "android", sdk });
      const reportToken = vi.fn(async () => undefined);

      await expect(
        coordinator.syncSession({
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken,
        }),
      ).resolves.toEqual({ status: "permission_denied" });
      expect(permissionsAndroidRequest).toHaveBeenCalledTimes(1);
      expect(sdk.hasPermission).not.toHaveBeenCalled();
      expect(sdk.requestPermission).not.toHaveBeenCalled();
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(reportToken).not.toHaveBeenCalled();
    }
  });

  it("R7-2: confirms effective iOS permission before subscribing or fetching when requestPermission(AUTHORIZED) overlaps a pre-grant NOT_DETERMINED read", async () => {
    // Subcase A (Main case): request.resolve(AUTHORIZED) then check.resolve(NOT_DETERMINED) with no await; subsequent hasPermission is DENIED.
    {
      const requestDeferred = createDeferredPermission();
      const checkDeferred = createDeferredPermission();
      const events: string[] = [];
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(false);
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.NOT_DETERMINED);
      sdk.requestPermission.mockReturnValueOnce(requestDeferred.promise);
      sdk.onTokenRefresh.mockImplementation(() => {
        events.push("subscribe");
        return sdk.removeNativeListener;
      });
      sdk.registerDeviceForRemoteMessages.mockImplementation(async () => {
        events.push("deviceReg");
      });
      sdk.getToken.mockImplementation(async () => {
        events.push("getToken");
        return "token-r7-2-should-not-fetch";
      });

      const { registration, coordinator } = createCoordinator({
        platform: "ios",
        sdk,
      });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      await flush();
      await flush();
      expect(sdk.requestPermission).toHaveBeenCalledTimes(1);

      sdk.hasPermission
        .mockReturnValueOnce(checkDeferred.promise)
        .mockImplementation(async () => {
          events.push("confirm:denied");
          return AuthorizationStatus.DENIED;
        });

      const sync2 = coordinator.syncSession(session);
      await flush();
      await flush();

      requestDeferred.resolve(AuthorizationStatus.AUTHORIZED);
      checkDeferred.resolve(AuthorizationStatus.NOT_DETERMINED);

      const [res1, res2] = await Promise.all([sync1, sync2]);
      expect(res1.status).not.toBe("reported");
      expect(res2.status).not.toBe("reported");
      expect(sdk.onTokenRefresh).not.toHaveBeenCalled();
      expect(sdk.registerDeviceForRemoteMessages).not.toHaveBeenCalled();
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(reportToken).not.toHaveBeenCalled();
      expect(events).toContain("confirm:denied");
      expect(events).not.toContain("subscribe");
      expect(events).not.toContain("deviceReg");
      expect(events).not.toContain("getToken");

      await expect(registration.permission.getStatus()).resolves.toBe("denied");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "permission_denied",
      });
      expect(sdk.requestPermission).toHaveBeenCalledTimes(1);

      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      sdk.requestPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      sdk.getToken.mockResolvedValueOnce("token-r7-2-recovered");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      expect(reportToken).toHaveBeenCalledTimes(1);
    }

    // Control B: reverse resolution order (check then request) and snapshot DENIED.
    for (const scenario of [
      {
        name: "reverse-undetermined",
        snapshot: AuthorizationStatus.NOT_DETERMINED,
        requestFirst: false,
      },
      {
        name: "snapshot-denied",
        snapshot: AuthorizationStatus.DENIED,
        requestFirst: true,
      },
    ] as const) {
      const requestDeferred = createDeferredPermission();
      const checkDeferred = createDeferredPermission();
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(false);
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.NOT_DETERMINED);
      sdk.requestPermission.mockReturnValueOnce(requestDeferred.promise);
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      await flush();
      await flush();
      expect(sdk.requestPermission).toHaveBeenCalledTimes(1);

      sdk.hasPermission
        .mockReturnValueOnce(checkDeferred.promise)
        .mockResolvedValue(AuthorizationStatus.DENIED);

      const sync2 = coordinator.syncSession(session);
      await flush();
      await flush();

      if (scenario.requestFirst) {
        requestDeferred.resolve(AuthorizationStatus.AUTHORIZED);
        checkDeferred.resolve(scenario.snapshot);
      } else {
        checkDeferred.resolve(scenario.snapshot);
        requestDeferred.resolve(AuthorizationStatus.AUTHORIZED);
      }

      const [res1, res2] = await Promise.all([sync1, sync2]);
      expect(res1.status, scenario.name).not.toBe("reported");
      expect(res2.status, scenario.name).not.toBe("reported");
      expect(sdk.onTokenRefresh).not.toHaveBeenCalled();
      expect(sdk.registerDeviceForRemoteMessages).not.toHaveBeenCalled();
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(reportToken).not.toHaveBeenCalled();
    }

    // Control C: subsequent hasPermission stays AUTHORIZED in both resolution orders.
    for (const requestFirst of [true, false] as const) {
      const requestDeferred = createDeferredPermission();
      const checkDeferred = createDeferredPermission();
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(false);
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.NOT_DETERMINED);
      sdk.requestPermission.mockReturnValueOnce(requestDeferred.promise);
      sdk.getToken.mockResolvedValueOnce(
        requestFirst ? "token-r7-2-ok-rf" : "token-r7-2-ok-cf",
      );
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      await flush();
      await flush();

      sdk.hasPermission
        .mockReturnValueOnce(checkDeferred.promise)
        .mockResolvedValue(AuthorizationStatus.AUTHORIZED);

      const sync2 = coordinator.syncSession(session);
      await flush();
      await flush();

      if (requestFirst) {
        requestDeferred.resolve(AuthorizationStatus.AUTHORIZED);
        checkDeferred.resolve(AuthorizationStatus.NOT_DETERMINED);
      } else {
        checkDeferred.resolve(AuthorizationStatus.NOT_DETERMINED);
        requestDeferred.resolve(AuthorizationStatus.AUTHORIZED);
      }

      await expect(sync1).resolves.toEqual({ status: "reported" });
      await expect(sync2).resolves.toEqual({ status: "reported" });
      expect(sdk.onTokenRefresh).toHaveBeenCalledTimes(1);
      expect(sdk.getToken).toHaveBeenCalledTimes(1);
      expect(reportToken).toHaveBeenCalledTimes(1);
    }
  });

  it("R7-3: coalesces foreground reconciliation when an in-flight initial register is superseded by a same-session refresh before foreground completes", async () => {
    // Subcase A: iOS, Android 32, Android 33.
    for (const target of ["ios", "android-32", "android-33"] as const) {
      const platform = target === "ios" ? "ios" : "android";
      if (target === "android-32") {
        platformState.Version = 32;
      } else if (target === "android-33") {
        platformState.Version = 33;
      }
      const activeListeners = new Set<(token: string) => void>();
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      sdk.onTokenRefresh.mockImplementation((_messaging, listener) => {
        activeListeners.add(listener);
        return () => {
          activeListeners.delete(listener);
        };
      });
      const deferredV1 = createDeferred<string>();
      let currentToken = "v1";
      let getTokenCalls = 0;
      sdk.getToken.mockImplementation(() => {
        getTokenCalls += 1;
        return getTokenCalls === 1
          ? deferredV1.promise
          : Promise.resolve(currentToken);
      });

      const { coordinator } = createCoordinator({ platform, sdk });
      const reported: DriverPushTokenReportInput[] = [];
      const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
        reported.push(input);
      });
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      await flush();
      await flush();
      expect(activeListeners.size).toBe(1);

      currentToken = "v2";
      for (const listener of activeListeners) {
        listener("v2");
      }
      await flush();
      await flush();
      expect(reported).toEqual([
        { driverId: "driver-a", token: "v2", source: "refresh" },
      ]);

      // Background rotates to v3 without firing onTokenRefresh while deferredV1 is still unresolved.
      currentToken = "v3";
      sdk.getToken.mockClear();
      const fg1 = coordinator.syncSession(session);
      const fg2 = coordinator.syncSession(session);
      await flush();
      await flush();

      deferredV1.resolve("v1");

      await expect(sync1).resolves.toEqual({ status: "superseded" });
      await expect(fg1).resolves.toEqual({ status: "reported" });
      await expect(fg2).resolves.toEqual({ status: "reported" });
      expect(reported).toEqual([
        { driverId: "driver-a", token: "v2", source: "refresh" },
        { driverId: "driver-a", token: "v3", source: "refresh" },
      ]);
      expect(sdk.getToken).toHaveBeenCalledTimes(1);

      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "already_reported",
      });
      expect(reportToken).toHaveBeenCalledTimes(2);
    }

    // Subcase B: refresh delivers the exact same token value as deferredV1, then background rotates to v3.
    {
      const activeListeners = new Set<(token: string) => void>();
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      sdk.onTokenRefresh.mockImplementation((_messaging, listener) => {
        activeListeners.add(listener);
        return () => {
          activeListeners.delete(listener);
        };
      });
      const deferredV1 = createDeferred<string>();
      let currentToken = "tok-same";
      let getTokenCalls = 0;
      sdk.getToken.mockImplementation(() => {
        getTokenCalls += 1;
        return getTokenCalls === 1
          ? deferredV1.promise
          : Promise.resolve(currentToken);
      });

      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reported: DriverPushTokenReportInput[] = [];
      const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
        reported.push(input);
      });
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      await flush();
      await flush();
      for (const listener of activeListeners) {
        listener("tok-same");
      }
      await flush();
      await flush();
      expect(reported).toEqual([
        { driverId: "driver-a", token: "tok-same", source: "refresh" },
      ]);

      currentToken = "v3";
      const fgSync = coordinator.syncSession(session);
      await flush();
      await flush();

      deferredV1.resolve("tok-same");

      await expect(sync1).resolves.toEqual({ status: "superseded" });
      await expect(fgSync).resolves.toEqual({ status: "reported" });
      expect(reported).toEqual([
        { driverId: "driver-a", token: "tok-same", source: "refresh" },
        { driverId: "driver-a", token: "v3", source: "refresh" },
      ]);
    }

    // Subcase C: logout, switch, and permission denied controls while fgSync waits on stale sync1.
    for (const action of ["logout", "switch", "denied"] as const) {
      const activeListeners = new Set<(token: string) => void>();
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      sdk.onTokenRefresh.mockImplementation((_messaging, listener) => {
        activeListeners.add(listener);
        return () => {
          activeListeners.delete(listener);
        };
      });
      const deferredV1 = createDeferred<string>();
      let currentToken = "v1";
      let getTokenCalls = 0;
      sdk.getToken.mockImplementation(() => {
        getTokenCalls += 1;
        return getTokenCalls === 1
          ? deferredV1.promise
          : Promise.resolve(currentToken);
      });

      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reportA = vi.fn(async () => undefined);
      const reportB = vi.fn(async () => undefined);
      const sessionA = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken: reportA,
      };

      const sync1 = coordinator.syncSession(sessionA);
      await flush();
      await flush();
      currentToken = "v2";
      for (const listener of activeListeners) {
        listener("v2");
      }
      await flush();
      await flush();
      expect(reportA).toHaveBeenCalledTimes(1);

      currentToken = "v3";
      sdk.getToken.mockClear();
      const fgSync = coordinator.syncSession(sessionA);
      await flush();
      await flush();

      if (action === "logout") {
        await expect(coordinator.syncSession(null)).resolves.toEqual({
          status: "signed_out",
        });
        deferredV1.resolve("v1");
        await expect(sync1).resolves.toEqual({ status: "superseded" });
        await expect(fgSync).resolves.toEqual({ status: "superseded" });
        expect(sdk.getToken).not.toHaveBeenCalled();
        expect(reportA).toHaveBeenCalledTimes(1);
      } else if (action === "switch") {
        const switchSync = coordinator.syncSession({
          driverId: "driver-b",
          sessionEpoch: 2,
          reportToken: reportB,
        });
        deferredV1.resolve("v1");
        await expect(switchSync).resolves.toEqual({ status: "reported" });
        await expect(sync1).resolves.toEqual({ status: "superseded" });
        await expect(fgSync).resolves.toEqual({ status: "superseded" });
        expect(reportA).toHaveBeenCalledTimes(1);
        expect(reportB).toHaveBeenCalledTimes(1);
      } else {
        sdk.hasPermission.mockResolvedValue(AuthorizationStatus.DENIED);
        sdk.requestPermission.mockResolvedValue(AuthorizationStatus.DENIED);
        await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
          status: "permission_denied",
        });
        deferredV1.resolve("v1");
        await expect(sync1).resolves.toEqual({ status: "superseded" });
        await expect(fgSync).resolves.toEqual({ status: "permission_denied" });
        expect(sdk.getToken).not.toHaveBeenCalled();
        expect(reportA).toHaveBeenCalledTimes(1);
      }
    }
  });

  it("R7-4: releases closeWaiters when sync, report, refresh, or reconcile waits settle normally and still wakes waiters on logout", async () => {
    const createWaiterTracker = () => {
      const tracked = new WeakSet<Promise<unknown>>();
      let pendingWaiters = 0;
      const stop = promiseHooks.createHook({
        init(promise) {
          const stack = new Error().stack ?? "";
          if (
            /at (?:waitForSessionClose|raceWithSessionClose|waitForRefreshesOrClose)\b/.test(
              stack,
            )
          ) {
            tracked.add(promise);
            pendingWaiters += 1;
          }
        },
        settled(promise) {
          if (tracked.has(promise)) {
            tracked.delete(promise);
            pendingWaiters -= 1;
          }
        },
      });
      return {
        getPendingCount: () => pendingWaiters,
        stop,
      };
    };

    // Subcase A: 24 concurrent already_reported rounds and 24 sequential calls leave 0 pending waiters.
    {
      const sdk = createFakeSdk();
      sdk.getToken.mockResolvedValue("v1");
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reportToken = vi.fn(async () => undefined);
      const sessionA = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };
      await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
        status: "reported",
      });

      const tracker = createWaiterTracker();
      try {
        for (let round = 1; round <= 24; round += 1) {
          const results = await Promise.all([
            coordinator.syncSession(sessionA),
            coordinator.syncSession(sessionA),
          ]);
          expect(results).toEqual([
            { status: "already_reported" },
            { status: "already_reported" },
          ]);
          if (round === 8 || round === 16 || round === 24) {
            expect(tracker.getPendingCount()).toBe(0);
          }
        }
        for (let round = 1; round <= 24; round += 1) {
          await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
            status: "already_reported",
          });
        }
        expect(tracker.getPendingCount()).toBe(0);
      } finally {
        tracker.stop();
      }
    }

    // Subcase B: normal completion releases waiters across sync, report, refresh, and reconcile branches.
    for (const branch of ["sync", "report", "refresh", "reconcile"] as const) {
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      const tracker = createWaiterTracker();
      try {
        const session: {
          driverId: string;
          sessionEpoch: number;
          reportToken: (input: DriverPushTokenReportInput) => Promise<void>;
        } = {
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken: vi.fn(async () => undefined),
        };
        if (branch === "sync") {
          const deferredGet = createDeferred<string>();
          sdk.getToken.mockReturnValueOnce(deferredGet.promise);
          const { coordinator } = createCoordinator({ platform: "ios", sdk });
          const sync1 = coordinator.syncSession(session);
          await flush();
          await flush();
          const fgSync = coordinator.syncSession(session);
          await flush();
          await flush();
          deferredGet.resolve("v1");
          await expect(sync1).resolves.toEqual({ status: "reported" });
          await expect(fgSync).resolves.toEqual({ status: "reported" });
        } else if (branch === "report") {
          const deferredReport = createDeferred<void>();
          session.reportToken = vi.fn(
            async (input: DriverPushTokenReportInput) => {
              if (input.token === "v2") {
                await deferredReport.promise;
              }
            },
          );
          sdk.getToken
            .mockResolvedValueOnce("v1")
            .mockResolvedValueOnce("v2")
            .mockResolvedValue("v2");
          const { coordinator } = createCoordinator({ platform: "ios", sdk });
          await expect(coordinator.syncSession(session)).resolves.toEqual({
            status: "reported",
          });
          sdk.onTokenRefresh.mock.calls[0][1]("v2");
          await flush();
          await flush();
          const fgSync = coordinator.syncSession(session);
          await flush();
          await flush();
          deferredReport.resolve(undefined);
          await expect(fgSync).resolves.toEqual({ status: "reported" });
        } else if (branch === "refresh") {
          const deferredRefresh = createDeferred<string>();
          sdk.getToken
            .mockResolvedValueOnce("v1")
            .mockReturnValueOnce(deferredRefresh.promise)
            .mockResolvedValue("v2");
          const { coordinator } = createCoordinator({ platform: "ios", sdk });
          await expect(coordinator.syncSession(session)).resolves.toEqual({
            status: "reported",
          });
          sdk.onTokenRefresh.mock.calls[0][1]("v2");
          await flush();
          await flush();
          const fgSync = coordinator.syncSession(session);
          await flush();
          await flush();
          deferredRefresh.resolve("v2");
          await expect(fgSync).resolves.toEqual({ status: "reported" });
        } else {
          const deferredReconcile = createDeferred<string>();
          sdk.getToken
            .mockResolvedValueOnce("v1")
            .mockReturnValueOnce(deferredReconcile.promise);
          const { coordinator } = createCoordinator({ platform: "ios", sdk });
          await expect(coordinator.syncSession(session)).resolves.toEqual({
            status: "reported",
          });
          const fg1 = coordinator.syncSession(session);
          await flush();
          await flush();
          const fg2 = coordinator.syncSession(session);
          await flush();
          await flush();
          deferredReconcile.resolve("v2");
          await expect(fg1).resolves.toEqual({ status: "reported" });
          await expect(fg2).resolves.toEqual({ status: "reported" });
        }
        await flush();
        expect(tracker.getPendingCount(), branch).toBe(0);
      } finally {
        tracker.stop();
      }
    }

    // Subcase C: logout immediately wakes waiting callers across all 4 branches while deferred stays unresolved.
    for (const branch of ["sync", "report", "refresh", "reconcile"] as const) {
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      const tracker = createWaiterTracker();
      try {
        const session: {
          driverId: string;
          sessionEpoch: number;
          reportToken: (input: DriverPushTokenReportInput) => Promise<void>;
        } = {
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken: vi.fn(async () => undefined),
        };
        let waiting: Promise<unknown>;
        if (branch === "sync") {
          const deferredGet = createDeferred<string>();
          sdk.getToken.mockReturnValueOnce(deferredGet.promise);
          const { coordinator } = createCoordinator({ platform: "ios", sdk });
          void coordinator.syncSession(session);
          await flush();
          await flush();
          waiting = coordinator.syncSession(session);
          await flush();
          await flush();
          await expect(coordinator.syncSession(null)).resolves.toEqual({
            status: "signed_out",
          });
          await expect(waiting).resolves.toEqual({ status: "superseded" });
          deferredGet.resolve("v1");
        } else if (branch === "report") {
          const deferredReport = createDeferred<void>();
          session.reportToken = vi.fn(
            async (input: DriverPushTokenReportInput) => {
              if (input.token === "v2") {
                await deferredReport.promise;
              }
            },
          );
          sdk.getToken
            .mockResolvedValueOnce("v1")
            .mockResolvedValueOnce("v2")
            .mockResolvedValue("v2");
          const { coordinator } = createCoordinator({ platform: "ios", sdk });
          await expect(coordinator.syncSession(session)).resolves.toEqual({
            status: "reported",
          });
          sdk.onTokenRefresh.mock.calls[0][1]("v2");
          await flush();
          await flush();
          waiting = coordinator.syncSession(session);
          await flush();
          await flush();
          await expect(coordinator.syncSession(null)).resolves.toEqual({
            status: "signed_out",
          });
          await expect(waiting).resolves.toEqual({ status: "superseded" });
          deferredReport.resolve(undefined);
        } else if (branch === "refresh") {
          const deferredRefresh = createDeferred<string>();
          sdk.getToken
            .mockResolvedValueOnce("v1")
            .mockReturnValueOnce(deferredRefresh.promise);
          const { coordinator } = createCoordinator({ platform: "ios", sdk });
          await expect(coordinator.syncSession(session)).resolves.toEqual({
            status: "reported",
          });
          sdk.onTokenRefresh.mock.calls[0][1]("v2");
          await flush();
          await flush();
          waiting = coordinator.syncSession(session);
          await flush();
          await flush();
          await expect(coordinator.syncSession(null)).resolves.toEqual({
            status: "signed_out",
          });
          await expect(waiting).resolves.toEqual({ status: "superseded" });
          deferredRefresh.resolve("v2");
        } else {
          const deferredReconcile = createDeferred<string>();
          sdk.getToken
            .mockResolvedValueOnce("v1")
            .mockReturnValueOnce(deferredReconcile.promise);
          const { coordinator } = createCoordinator({ platform: "ios", sdk });
          await expect(coordinator.syncSession(session)).resolves.toEqual({
            status: "reported",
          });
          const fg1 = coordinator.syncSession(session);
          await flush();
          await flush();
          waiting = coordinator.syncSession(session);
          await flush();
          await flush();
          await expect(coordinator.syncSession(null)).resolves.toEqual({
            status: "signed_out",
          });
          await expect(waiting).resolves.toEqual({ status: "superseded" });
          deferredReconcile.resolve("v2");
          await expect(fg1).resolves.toEqual({ status: "superseded" });
        }
        await flush();
        expect(tracker.getPendingCount(), `logout-${branch}`).toBe(0);
      } finally {
        tracker.stop();
      }
    }
  });
});

describe("createDriverPushSessionCoordinator: Codex2 review round-8 regressions (R8-1–R8-4)", () => {
  const createDeferredPermission = () =>
    createDeferred<
      Awaited<ReturnType<DriverPushRegistrationSDK["hasPermission"]>>
    >();

  it("R8-1: coalesces a later foreground reconcile when an inFlightReconcile started during report is superseded by a same-value refresh", async () => {
    // Subcase A: initial register report paused across iOS, Android 32, and Android 33.
    for (const target of ["ios", "android-32", "android-33"] as const) {
      const platform = target === "ios" ? "ios" : "android";
      if (target === "android-32") {
        platformState.Version = 32;
      } else if (target === "android-33") {
        platformState.Version = 33;
      }
      const activeListeners = new Set<(token: string) => void>();
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      sdk.onTokenRefresh.mockImplementation((_messaging, listener) => {
        activeListeners.add(listener);
        return () => {
          activeListeners.delete(listener);
        };
      });
      const deferredReportV1 = createDeferred<void>();
      const deferredOld = createDeferred<string>();
      let currentToken = "v1";
      let getTokenCalls = 0;
      let pauseNextGetToken = false;
      sdk.getToken.mockImplementation(() => {
        getTokenCalls += 1;
        if (pauseNextGetToken) {
          pauseNextGetToken = false;
          return deferredOld.promise;
        }
        return Promise.resolve(currentToken);
      });

      const { coordinator } = createCoordinator({ platform, sdk });
      const reported: DriverPushTokenReportInput[] = [];
      let pauseV1Report = true;
      const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
        if (pauseV1Report && input.token === "v1") {
          pauseV1Report = false;
          await deferredReportV1.promise;
        }
        reported.push(input);
      });
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      await flush();
      await flush();
      await flush();
      expect(reportToken).toHaveBeenCalledTimes(1);
      expect(getTokenCalls).toBe(1);

      const fg1 = coordinator.syncSession(session);
      await flush();
      await flush();
      await flush();

      pauseNextGetToken = true;
      deferredReportV1.resolve(undefined);
      await expect(sync1).resolves.toEqual({ status: "reported" });
      await flush();
      await flush();
      await flush();
      expect(getTokenCalls).toBe(2);

      // Same-value native refresh completes while fg1's reconcile getToken ("old") is still paused.
      currentToken = "v1";
      for (const listener of activeListeners) {
        listener("v1");
      }
      await flush();
      await flush();
      await flush();
      expect(reportToken).toHaveBeenCalledTimes(1);

      // Background rotates to v3 without firing onTokenRefresh.
      currentToken = "v3";
      const getTokenCallsBeforeFg2 = getTokenCalls;
      const fg2 = coordinator.syncSession(session);
      const fg3 = coordinator.syncSession(session);
      await flush();
      await flush();
      await flush();

      deferredOld.resolve("v1");

      await expect(fg1).resolves.toEqual({ status: "superseded" });
      await expect(fg2).resolves.toEqual({ status: "reported" });
      await expect(fg3).resolves.toEqual({ status: "reported" });
      expect(getTokenCalls - getTokenCallsBeforeFg2, target).toBe(1);
      expect(reported).toEqual([
        { driverId: "driver-a", token: "v1", source: "register" },
        { driverId: "driver-a", token: "v3", source: "refresh" },
      ]);

      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "already_reported",
      });
      expect(reportToken).toHaveBeenCalledTimes(2);
    }

    // Subcase B: refresh report paused instead of initial register report (iOS).
    {
      const activeListeners = new Set<(token: string) => void>();
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      sdk.onTokenRefresh.mockImplementation((_messaging, listener) => {
        activeListeners.add(listener);
        return () => {
          activeListeners.delete(listener);
        };
      });
      const deferredReportV1 = createDeferred<void>();
      const deferredOld = createDeferred<string>();
      let currentToken = "v0";
      let getTokenCalls = 0;
      let pauseNextGetToken = false;
      sdk.getToken.mockImplementation(() => {
        getTokenCalls += 1;
        if (pauseNextGetToken) {
          pauseNextGetToken = false;
          return deferredOld.promise;
        }
        return Promise.resolve(currentToken);
      });

      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reported: DriverPushTokenReportInput[] = [];
      let pauseV1Report = true;
      const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
        if (pauseV1Report && input.token === "v1") {
          pauseV1Report = false;
          await deferredReportV1.promise;
        }
        reported.push(input);
      });
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });

      currentToken = "v1";
      for (const listener of activeListeners) {
        listener("v1");
      }
      await flush();
      await flush();
      await flush();
      expect(reportToken).toHaveBeenCalledTimes(2);

      const fg1 = coordinator.syncSession(session);
      await flush();
      await flush();
      await flush();

      pauseNextGetToken = true;
      deferredReportV1.resolve(undefined);
      await flush();
      await flush();
      await flush();
      expect(getTokenCalls).toBe(3);

      currentToken = "v1";
      for (const listener of activeListeners) {
        listener("v1");
      }
      await flush();
      await flush();
      await flush();
      expect(reportToken).toHaveBeenCalledTimes(2);

      currentToken = "v3";
      const getTokenCallsBeforeFg2 = getTokenCalls;
      const fg2 = coordinator.syncSession(session);
      await flush();
      await flush();
      await flush();

      deferredOld.resolve("v1");

      await expect(fg1).resolves.toEqual({ status: "superseded" });
      await expect(fg2).resolves.toEqual({ status: "reported" });
      expect(getTokenCalls - getTokenCallsBeforeFg2).toBe(1);
      expect(reported).toEqual([
        { driverId: "driver-a", token: "v0", source: "register" },
        { driverId: "driver-a", token: "v1", source: "refresh" },
        { driverId: "driver-a", token: "v3", source: "refresh" },
      ]);
    }

    // Subcase C (control): fg2 started before the same-value refresh does not fetch again.
    {
      const activeListeners = new Set<(token: string) => void>();
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      sdk.onTokenRefresh.mockImplementation((_messaging, listener) => {
        activeListeners.add(listener);
        return () => {
          activeListeners.delete(listener);
        };
      });
      const deferredReportV1 = createDeferred<void>();
      const deferredOld = createDeferred<string>();
      let currentToken = "v1";
      let getTokenCalls = 0;
      let pauseNextGetToken = false;
      sdk.getToken.mockImplementation(() => {
        getTokenCalls += 1;
        if (pauseNextGetToken) {
          pauseNextGetToken = false;
          return deferredOld.promise;
        }
        return Promise.resolve(currentToken);
      });

      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      let pauseV1Report = true;
      const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
        if (pauseV1Report && input.token === "v1") {
          pauseV1Report = false;
          await deferredReportV1.promise;
        }
      });
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      await flush();
      await flush();
      await flush();
      const fg1 = coordinator.syncSession(session);
      await flush();
      await flush();
      await flush();

      pauseNextGetToken = true;
      deferredReportV1.resolve(undefined);
      await expect(sync1).resolves.toEqual({ status: "reported" });
      await flush();
      await flush();
      await flush();

      const fg2 = coordinator.syncSession(session);
      await flush();
      await flush();
      await flush();

      const getTokenCallsBeforeRefresh = getTokenCalls;
      currentToken = "v1";
      for (const listener of activeListeners) {
        listener("v1");
      }
      await flush();
      await flush();
      await flush();

      deferredOld.resolve("v1");

      await expect(fg1).resolves.toEqual({ status: "superseded" });
      await expect(fg2).resolves.toEqual({ status: "already_reported" });
      expect(getTokenCalls - getTokenCallsBeforeRefresh).toBe(1);
      expect(reportToken).toHaveBeenCalledTimes(1);
    }

    // Subcase D (controls): logout, switch, and permission denied while fg2 waits on fg1's old reconcile.
    for (const action of ["logout", "switch", "denied"] as const) {
      const activeListeners = new Set<(token: string) => void>();
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(true);
      sdk.onTokenRefresh.mockImplementation((_messaging, listener) => {
        activeListeners.add(listener);
        return () => {
          activeListeners.delete(listener);
        };
      });
      const deferredReportV1 = createDeferred<void>();
      const deferredOld = createDeferred<string>();
      let currentToken = "v1";
      let getTokenCalls = 0;
      let pauseNextGetToken = false;
      sdk.getToken.mockImplementation(() => {
        getTokenCalls += 1;
        if (pauseNextGetToken) {
          pauseNextGetToken = false;
          return deferredOld.promise;
        }
        return Promise.resolve(currentToken);
      });

      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      let pauseV1Report = true;
      const reportA = vi.fn(async (input: DriverPushTokenReportInput) => {
        if (pauseV1Report && input.token === "v1") {
          pauseV1Report = false;
          await deferredReportV1.promise;
        }
      });
      const reportB = vi.fn(async () => undefined);
      const sessionA = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken: reportA,
      };

      const sync1 = coordinator.syncSession(sessionA);
      await flush();
      await flush();
      await flush();
      const fg1 = coordinator.syncSession(sessionA);
      await flush();
      await flush();
      await flush();

      pauseNextGetToken = true;
      deferredReportV1.resolve(undefined);
      await expect(sync1).resolves.toEqual({ status: "reported" });
      await flush();
      await flush();
      await flush();

      currentToken = "v1";
      for (const listener of activeListeners) {
        listener("v1");
      }
      await flush();
      await flush();
      await flush();

      currentToken = "v3";
      const getTokenCallsBeforeFg2 = getTokenCalls;
      const fg2 = coordinator.syncSession(sessionA);
      await flush();
      await flush();
      await flush();

      if (action === "logout") {
        await expect(coordinator.syncSession(null)).resolves.toEqual({
          status: "signed_out",
        });
        await expect(fg2).resolves.toEqual({ status: "superseded" });
        deferredOld.resolve("v1");
        await expect(fg1).resolves.toEqual({ status: "superseded" });
        expect(getTokenCalls - getTokenCallsBeforeFg2).toBe(0);
        expect(reportA).toHaveBeenCalledTimes(1);
      } else if (action === "switch") {
        await expect(
          coordinator.syncSession({
            driverId: "driver-b",
            sessionEpoch: 2,
            reportToken: reportB,
          }),
        ).resolves.toEqual({ status: "reported" });
        deferredOld.resolve("v1");
        await expect(fg1).resolves.toEqual({ status: "superseded" });
        await expect(fg2).resolves.toEqual({ status: "superseded" });
        expect(reportA).toHaveBeenCalledTimes(1);
        expect(reportB).toHaveBeenCalledTimes(1);
      } else {
        sdk.hasPermission.mockResolvedValue(AuthorizationStatus.DENIED);
        sdk.requestPermission.mockResolvedValue(AuthorizationStatus.DENIED);
        await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
          status: "permission_denied",
        });
        deferredOld.resolve("v1");
        await expect(fg1).resolves.toEqual({ status: "permission_denied" });
        await expect(fg2).resolves.toEqual({ status: "permission_denied" });
        expect(getTokenCalls - getTokenCallsBeforeFg2).toBe(0);
        expect(reportA).toHaveBeenCalledTimes(1);
      }
    }
  });

  it("R8-2: skips sdk.deleteToken on cold-start permission-denied sessions while preserving standalone unregister, authorized/in-flight cleanup, recovery logout, and pendingDeletes protection", async () => {
    // Subcase A: cold-start denied across iOS, Android 32, and Android 33 for logout, switch, and dispose({ unregister: true }).
    for (const target of ["ios", "android-32", "android-33"] as const) {
      for (const exitPath of [
        "logout",
        "switch",
        "dispose-unregister",
      ] as const) {
        permissionsAndroidCheck.mockReset();
        permissionsAndroidRequest.mockReset();
        const platform = target === "ios" ? "ios" : "android";
        const sdk = createFakeSdk();
        sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(false);
        if (target === "ios" || target === "android-32") {
          if (target === "android-32") {
            platformState.Version = 32;
          }
          sdk.hasPermission.mockResolvedValue(AuthorizationStatus.DENIED);
          sdk.requestPermission.mockResolvedValue(AuthorizationStatus.DENIED);
        } else {
          platformState.Version = 33;
          permissionsAndroidCheck.mockResolvedValue(false);
          permissionsAndroidRequest.mockResolvedValue("denied");
        }

        const { coordinator } = createCoordinator({ platform, sdk });
        const reportA = vi.fn(async () => undefined);
        const reportB = vi.fn(async () => undefined);

        await expect(
          coordinator.syncSession({
            driverId: "driver-a",
            sessionEpoch: 1,
            reportToken: reportA,
          }),
        ).resolves.toEqual({ status: "permission_denied" });
        expect(sdk.registerDeviceForRemoteMessages).not.toHaveBeenCalled();
        expect(sdk.onTokenRefresh).not.toHaveBeenCalled();
        expect(sdk.getToken).not.toHaveBeenCalled();
        expect(reportA).not.toHaveBeenCalled();
        expect(sdk.deleteToken).not.toHaveBeenCalled();

        if (exitPath === "logout") {
          await expect(coordinator.syncSession(null)).resolves.toEqual({
            status: "signed_out",
          });
          expect(
            sdk.deleteToken,
            `${target}-${exitPath}`,
          ).not.toHaveBeenCalled();
        } else if (exitPath === "switch") {
          const deferredDelete = createDeferred<void>();
          sdk.deleteToken.mockReturnValueOnce(deferredDelete.promise);
          sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
          sdk.requestPermission.mockResolvedValue(
            AuthorizationStatus.AUTHORIZED,
          );
          permissionsAndroidCheck.mockResolvedValue(true);
          permissionsAndroidRequest.mockResolvedValue("granted");
          sdk.getToken.mockResolvedValueOnce("token-b-after-cold-deny");

          await expect(
            coordinator.syncSession({
              driverId: "driver-b",
              sessionEpoch: 2,
              reportToken: reportB,
            }),
          ).resolves.toEqual({ status: "reported" });
          expect(
            sdk.deleteToken,
            `${target}-${exitPath}`,
          ).not.toHaveBeenCalled();
          expect(reportB).toHaveBeenCalledTimes(1);

          const logoutB = coordinator.syncSession(null);
          await flush();
          expect(sdk.deleteToken, `${target}-logout-b`).toHaveBeenCalledTimes(
            1,
          );
          deferredDelete.resolve(undefined);
          await expect(logoutB).resolves.toEqual({ status: "signed_out" });
        } else {
          await coordinator.dispose({ unregister: true });
          expect(
            sdk.deleteToken,
            `${target}-${exitPath}`,
          ).not.toHaveBeenCalled();
        }
      }
    }

    // Cold-start iOS NOT_DETERMINED -> requestPermission DENIED -> logout skips deleteToken.
    {
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(false);
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.NOT_DETERMINED);
      sdk.requestPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      await expect(
        coordinator.syncSession({
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken: vi.fn(async () => undefined),
        }),
      ).resolves.toEqual({ status: "permission_denied" });
      await expect(coordinator.syncSession(null)).resolves.toEqual({
        status: "signed_out",
      });
      expect(sdk.deleteToken).not.toHaveBeenCalled();
    }

    // Subcase B: recovery after cold-start denial -> logout deletes token and keeps pendingDeletes barrier.
    {
      const sdk = createFakeSdk();
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      sdk.requestPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reportA = vi.fn(async () => undefined);
      const reportB = vi.fn(async () => undefined);
      const sessionA = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken: reportA,
      };

      await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
        status: "permission_denied",
      });
      await expect(coordinator.syncSession(null)).resolves.toEqual({
        status: "signed_out",
      });
      expect(sdk.deleteToken).not.toHaveBeenCalled();

      await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
        status: "permission_denied",
      });
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      sdk.requestPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      sdk.getToken.mockResolvedValueOnce("v1-recovered");
      await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
        status: "reported",
      });

      const events: string[] = [];
      const deferredDelete = createDeferred<void>();
      sdk.deleteToken.mockImplementationOnce(() => {
        events.push("delete-start");
        return deferredDelete.promise.then(() => {
          events.push("delete-end");
        });
      });
      sdk.getToken.mockImplementationOnce(async () => {
        events.push("B.getToken");
        return "v2-for-b";
      });

      const logout = coordinator.syncSession(null);
      await flush();
      expect(events).toEqual(["delete-start"]);

      const syncB = coordinator.syncSession({
        driverId: "driver-b",
        sessionEpoch: 2,
        reportToken: reportB,
      });
      await flush();
      await flush();
      expect(events).toEqual(["delete-start"]);

      deferredDelete.resolve(undefined);
      await expect(logout).resolves.toEqual({ status: "signed_out" });
      await expect(syncB).resolves.toEqual({ status: "reported" });
      expect(events).toEqual(["delete-start", "delete-end", "B.getToken"]);
      expect(sdk.deleteToken).toHaveBeenCalledTimes(1);
    }

    // Subcase C (controls): standalone unregister, authorized-then-revoked logout, and in-flight registration logout.
    {
      const sdk = createFakeSdk();
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      const registration = createDriverPushRegistration({
        platform: "ios",
        nativeConfigured: true,
        loadSDK: async () => sdk,
      });
      await expect(registration.permission.getStatus()).resolves.toBe("denied");
      await registration.unregister();
      expect(sdk.deleteToken).toHaveBeenCalledTimes(1);
    }
    {
      const sdk = createFakeSdk();
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const sessionA = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken: vi.fn(async () => undefined),
      };
      await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
        status: "reported",
      });
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
        status: "permission_denied",
      });
      await expect(coordinator.syncSession(null)).resolves.toEqual({
        status: "signed_out",
      });
      expect(sdk.deleteToken).toHaveBeenCalledTimes(1);
    }
    for (const pausePoint of ["deviceReg", "requestPermission"] as const) {
      const sdk = createFakeSdk();
      const blocker = createDeferred<void>();
      const promptBlocker = createDeferredPermission();
      if (pausePoint === "deviceReg") {
        sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(false);
        sdk.registerDeviceForRemoteMessages.mockReturnValueOnce(
          blocker.promise,
        );
      } else {
        sdk.hasPermission.mockResolvedValue(AuthorizationStatus.NOT_DETERMINED);
        sdk.requestPermission.mockReturnValueOnce(promptBlocker.promise);
      }
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const syncA = coordinator.syncSession({
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken: vi.fn(async () => undefined),
      });
      await flush();
      await flush();
      const logout = coordinator.syncSession(null);
      await expect(logout).resolves.toEqual({ status: "signed_out" });
      expect(sdk.deleteToken, pausePoint).toHaveBeenCalledTimes(1);
      blocker.resolve(undefined);
      promptBlocker.resolve(AuthorizationStatus.DENIED);
      await expect(syncA).resolves.toEqual({ status: "superseded" });
    }
  });

  it("R8-3: wakes prompt-awaiting follower syncSession calls immediately as superseded on logout, switch, or dispose and releases waiters", async () => {
    const createWaiterTracker = () => {
      const tracked = new WeakSet<Promise<unknown>>();
      let pendingWaiters = 0;
      const stop = promiseHooks.createHook({
        init(promise) {
          const stack = new Error().stack ?? "";
          if (
            /at (?:waitForSessionClose|raceWithSessionClose|waitForRefreshesOrClose)\b/.test(
              stack,
            )
          ) {
            tracked.add(promise);
            pendingWaiters += 1;
          }
        },
        settled(promise) {
          if (tracked.has(promise)) {
            tracked.delete(promise);
            pendingWaiters -= 1;
          }
        },
      });
      return {
        getPendingCount: () => pendingWaiters,
        stop,
      };
    };

    // Subcase A: iOS (NOT_DETERMINED or DENIED follower) and Android 33 (check=false) x logout, switch, dispose.
    for (const scenario of [
      "ios-undetermined",
      "ios-denied",
      "android-33",
    ] as const) {
      for (const action of ["logout", "switch", "dispose"] as const) {
        permissionsAndroidCheck.mockReset();
        permissionsAndroidRequest.mockReset();
        const platform = scenario === "android-33" ? "android" : "ios";
        const sdk = createFakeSdk();
        const requestDeferred = createDeferredPermission();
        const androidRequestDeferred = createDeferred<string>();
        if (scenario === "android-33") {
          platformState.Version = 33;
          permissionsAndroidCheck.mockResolvedValue(false);
          permissionsAndroidRequest.mockReturnValueOnce(
            androidRequestDeferred.promise,
          );
        } else {
          sdk.hasPermission.mockResolvedValueOnce(
            AuthorizationStatus.NOT_DETERMINED,
          );
          sdk.hasPermission.mockResolvedValue(
            scenario === "ios-denied"
              ? AuthorizationStatus.DENIED
              : AuthorizationStatus.NOT_DETERMINED,
          );
          sdk.requestPermission.mockReturnValueOnce(requestDeferred.promise);
        }

        const tracker = createWaiterTracker();
        try {
          const { coordinator } = createCoordinator({ platform, sdk });
          const reportA = vi.fn(async () => undefined);
          const reportB = vi.fn(async () => undefined);
          const sessionA = {
            driverId: "driver-a",
            sessionEpoch: 1,
            reportToken: reportA,
          };

          const sync1 = coordinator.syncSession(sessionA);
          await flush();
          await flush();
          await flush();
          if (scenario === "android-33") {
            expect(permissionsAndroidRequest).toHaveBeenCalledTimes(1);
          } else {
            expect(sdk.requestPermission).toHaveBeenCalledTimes(1);
          }

          const sync2 = coordinator.syncSession(sessionA);
          await flush();
          await flush();
          await flush();
          if (scenario === "android-33") {
            expect(permissionsAndroidCheck).toHaveBeenCalledTimes(1);
          } else {
            expect(sdk.hasPermission).toHaveBeenCalledTimes(2);
          }

          let switchPromise: Promise<unknown> | null = null;
          if (action === "logout") {
            await expect(coordinator.syncSession(null)).resolves.toEqual({
              status: "signed_out",
            });
          } else if (action === "switch") {
            permissionsAndroidCheck.mockResolvedValue(true);
            permissionsAndroidRequest.mockResolvedValue("granted");
            sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
            sdk.requestPermission.mockResolvedValue(
              AuthorizationStatus.AUTHORIZED,
            );
            sdk.getToken.mockResolvedValueOnce("token-b-r8-3");
            switchPromise = coordinator.syncSession({
              driverId: "driver-b",
              sessionEpoch: 2,
              reportToken: reportB,
            });
          } else {
            await coordinator.dispose();
          }

          // sync2 must settle immediately BEFORE the paused permission prompt resolves.
          await flush();
          await expect(sync2, `${scenario}-${action}`).resolves.toEqual({
            status: "superseded",
          });

          if (scenario === "android-33") {
            androidRequestDeferred.resolve("denied");
          } else {
            requestDeferred.resolve(AuthorizationStatus.DENIED);
          }
          await expect(sync1).resolves.toEqual({ status: "superseded" });
          if (switchPromise !== null) {
            await expect(switchPromise).resolves.toEqual({
              status: "reported",
            });
            expect(reportB).toHaveBeenCalledTimes(1);
          }
          expect(reportA).not.toHaveBeenCalled();
          await flush();
          expect(tracker.getPendingCount(), `${scenario}-${action}`).toBe(0);
        } finally {
          tracker.stop();
        }
      }
    }

    // Subcase B (control): normal authorization resolves both sync calls as reported and reports once.
    for (const scenario of ["ios-undetermined", "android-33"] as const) {
      permissionsAndroidCheck.mockReset();
      permissionsAndroidRequest.mockReset();
      const platform = scenario === "android-33" ? "android" : "ios";
      const sdk = createFakeSdk();
      const requestDeferred = createDeferredPermission();
      const androidRequestDeferred = createDeferred<string>();
      if (scenario === "android-33") {
        platformState.Version = 33;
        permissionsAndroidCheck.mockResolvedValue(false);
        permissionsAndroidRequest.mockReturnValueOnce(
          androidRequestDeferred.promise,
        );
      } else {
        sdk.hasPermission.mockResolvedValue(AuthorizationStatus.NOT_DETERMINED);
        sdk.requestPermission.mockReturnValueOnce(requestDeferred.promise);
      }

      const tracker = createWaiterTracker();
      try {
        const { coordinator } = createCoordinator({ platform, sdk });
        const reportA = vi.fn(async () => undefined);
        const sessionA = {
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken: reportA,
        };

        const sync1 = coordinator.syncSession(sessionA);
        await flush();
        await flush();
        await flush();

        const sync2 = coordinator.syncSession(sessionA);
        await flush();
        await flush();
        await flush();

        if (scenario === "android-33") {
          permissionsAndroidCheck.mockResolvedValue(true);
          androidRequestDeferred.resolve("granted");
        } else {
          sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
          requestDeferred.resolve(AuthorizationStatus.AUTHORIZED);
        }

        await expect(sync1).resolves.toEqual({ status: "reported" });
        await expect(sync2).resolves.toEqual({ status: "reported" });
        expect(reportA).toHaveBeenCalledTimes(1);
        expect(tracker.getPendingCount(), scenario).toBe(0);
      } finally {
        tracker.stop();
      }
    }
  });

  it("R8-4: returns permission_denied when iOS requestPermission(DENIED) finishes after an overlapping read-only NOT_DETERMINED check without overwriting a newer explicit grant", async () => {
    // Subcase A (main case): overlapping read-only NOT_DETERMINED finishes first, then requestPermission resolves DENIED.
    {
      const requestDeferred = createDeferredPermission();
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(false);
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.NOT_DETERMINED);
      sdk.requestPermission.mockReturnValueOnce(requestDeferred.promise);

      const { registration, coordinator } = createCoordinator({
        platform: "ios",
        sdk,
      });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      await flush();
      await flush();
      await flush();
      expect(sdk.requestPermission).toHaveBeenCalledTimes(1);

      const sync2 = coordinator.syncSession(session);
      await flush();
      await flush();
      await flush();
      expect(sdk.hasPermission).toHaveBeenCalledTimes(2);

      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      requestDeferred.resolve(AuthorizationStatus.DENIED);

      await expect(sync1).resolves.toEqual({ status: "permission_denied" });
      await expect(sync2).resolves.toEqual({ status: "permission_denied" });
      expect(sdk.onTokenRefresh).not.toHaveBeenCalled();
      expect(sdk.registerDeviceForRemoteMessages).not.toHaveBeenCalled();
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(reportToken).not.toHaveBeenCalled();
      await expect(registration.permission.getStatus()).resolves.toBe("denied");

      await expect(coordinator.syncSession(null)).resolves.toEqual({
        status: "signed_out",
      });
      expect(sdk.deleteToken).not.toHaveBeenCalled();

      // Recovery after user enables notifications in OS Settings.
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      sdk.requestPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      sdk.getToken.mockResolvedValueOnce("token-r8-4-recovered");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      expect(reportToken).toHaveBeenCalledTimes(1);
    }

    // Subcase B (main variant): requestPermission resolves NOT_DETERMINED after overlapping read-only NOT_DETERMINED.
    {
      const requestDeferred = createDeferredPermission();
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(false);
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.NOT_DETERMINED);
      sdk.requestPermission.mockReturnValueOnce(requestDeferred.promise);

      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      await flush();
      await flush();
      await flush();

      const sync2 = coordinator.syncSession(session);
      await flush();
      await flush();
      await flush();
      expect(sdk.hasPermission).toHaveBeenCalledTimes(2);

      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      requestDeferred.resolve(AuthorizationStatus.NOT_DETERMINED);

      await expect(sync1).resolves.toEqual({ status: "permission_denied" });
      await expect(sync2).resolves.toEqual({ status: "permission_denied" });
      expect(sdk.onTokenRefresh).not.toHaveBeenCalled();
      expect(sdk.registerDeviceForRemoteMessages).not.toHaveBeenCalled();
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(reportToken).not.toHaveBeenCalled();
    }

    // Subcase C (control): newer explicit AUTHORIZED (with or without a trailing NOT_DETERMINED read) must not be overwritten by late DENIED.
    for (const withTrailingUndetermined of [false, true] as const) {
      const requestDeferred = createDeferredPermission();
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(false);
      sdk.hasPermission.mockResolvedValueOnce(
        AuthorizationStatus.NOT_DETERMINED,
      );
      sdk.requestPermission.mockReturnValueOnce(requestDeferred.promise);

      const { registration, coordinator } = createCoordinator({
        platform: "ios",
        sdk,
      });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      await flush();
      await flush();
      await flush();
      expect(sdk.requestPermission).toHaveBeenCalledTimes(1);

      sdk.hasPermission.mockResolvedValueOnce(AuthorizationStatus.AUTHORIZED);
      await expect(registration.permission.getStatus()).resolves.toBe(
        "granted",
      );
      if (withTrailingUndetermined) {
        sdk.hasPermission.mockResolvedValueOnce(
          AuthorizationStatus.NOT_DETERMINED,
        );
        await expect(registration.permission.getStatus()).resolves.toBe(
          "undetermined",
        );
      }

      requestDeferred.resolve(AuthorizationStatus.DENIED);
      await expect(sync1).resolves.toEqual({ status: "registration_failed" });
      expect(sdk.onTokenRefresh).not.toHaveBeenCalled();
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(reportToken).not.toHaveBeenCalled();

      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      sdk.requestPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      sdk.getToken.mockResolvedValueOnce("token-r8-4-grant-preserved");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      expect(reportToken).toHaveBeenCalledTimes(1);
    }

    // Subcase D (controls): request resolves before overlapping read, and single non-overlapping DENIED.
    {
      const requestDeferred = createDeferredPermission();
      const checkDeferred = createDeferredPermission();
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(false);
      sdk.hasPermission.mockResolvedValueOnce(
        AuthorizationStatus.NOT_DETERMINED,
      );
      sdk.requestPermission.mockReturnValueOnce(requestDeferred.promise);

      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reportToken = vi.fn(async () => undefined);
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      await flush();
      await flush();
      await flush();

      sdk.hasPermission.mockReturnValueOnce(checkDeferred.promise);
      const sync2 = coordinator.syncSession(session);
      await flush();
      await flush();
      await flush();

      requestDeferred.resolve(AuthorizationStatus.DENIED);
      checkDeferred.resolve(AuthorizationStatus.NOT_DETERMINED);

      await expect(sync1).resolves.toEqual({ status: "permission_denied" });
      await expect(sync2).resolves.toEqual({ status: "permission_denied" });
      expect(sdk.onTokenRefresh).not.toHaveBeenCalled();
      expect(sdk.registerDeviceForRemoteMessages).not.toHaveBeenCalled();
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(reportToken).not.toHaveBeenCalled();
    }
    {
      const sdk = createFakeSdk();
      sdk.isDeviceRegisteredForRemoteMessages.mockReturnValue(false);
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.NOT_DETERMINED);
      sdk.requestPermission.mockResolvedValue(AuthorizationStatus.DENIED);
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const reportToken = vi.fn(async () => undefined);

      await expect(
        coordinator.syncSession({
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken,
        }),
      ).resolves.toEqual({ status: "permission_denied" });
      expect(sdk.onTokenRefresh).not.toHaveBeenCalled();
      expect(sdk.registerDeviceForRemoteMessages).not.toHaveBeenCalled();
      expect(sdk.getToken).not.toHaveBeenCalled();
      expect(reportToken).not.toHaveBeenCalled();
    }
  });

  it("R9-1: does not misreport superseded reconcile or follower sync as reported when a later refresh report already failed", async () => {
    const configurePlatform = (target: "ios" | "android-32" | "android-33") => {
      if (target === "ios") {
        platformState.Version = 33;
        return "ios";
      }
      platformState.Version = target === "android-32" ? 32 : 33;
      return "android";
    };

    // Subcase A (Path 1): fg1 is inFlightSync, fg2 waits on existingSync.
    for (const target of ["ios", "android-32", "android-33"] as const) {
      vi.clearAllMocks();
      permissionsAndroidCheck.mockResolvedValue(true);
      permissionsAndroidRequest.mockResolvedValue("granted");
      const platform = configurePlatform(target);
      const old = createDeferred<string>();
      const sdk = createFakeSdk();
      let tokenCall = 0;
      sdk.getToken.mockImplementation(() => {
        tokenCall += 1;
        if (tokenCall === 1) return Promise.resolve("v1");
        if (tokenCall === 2) return old.promise;
        if (tokenCall === 3) return Promise.resolve("v2");
        return Promise.resolve("v3");
      });

      const errors: DriverPushSessionErrorEvent[] = [];
      const succeededTokens: string[] = [];
      let failV3 = true;
      const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
        if (input.token === "v3" && failV3) {
          throw new Error("v3-report-failed");
        }
        succeededTokens.push(input.token);
      });
      const { coordinator } = createCoordinator({
        platform,
        sdk,
        onError: (event) => errors.push(event),
      });
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      expect(succeededTokens).toEqual(["v1"]);

      const fg1 = coordinator.syncSession(session);
      await flush();
      await flush();
      expect(sdk.getToken).toHaveBeenCalledTimes(2);

      const refresh = sdk.onTokenRefresh.mock.calls[0][1];
      refresh("v2");
      await flush();
      await flush();
      expect(reportToken).toHaveBeenCalledTimes(2);
      expect(succeededTokens).toEqual(["v1", "v2"]);

      const successCountBeforeFg2 = succeededTokens.length;
      const fg2 = coordinator.syncSession(session);
      await flush();
      await flush();
      expect(sdk.getToken).toHaveBeenCalledTimes(3);

      refresh("v3");
      await flush();
      await flush();
      expect(reportToken).toHaveBeenCalledTimes(3);
      expect(errors).toHaveLength(1);

      old.resolve("v1");
      await expect(fg1).resolves.toEqual({
        status: "report_failed",
        message: "Driver push token reporting failed",
      });
      await expect(fg2).resolves.toEqual({
        status: "report_failed",
        message: "Driver push token reporting failed",
      });
      expect(succeededTokens.length - successCountBeforeFg2).toBe(0);

      failV3 = false;
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      expect(succeededTokens).toEqual(["v1", "v2", "v3"]);
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "already_reported",
      });
      expect(reportToken).toHaveBeenCalledTimes(4);
    }

    // Subcase B (Path 2): R8-1 entry where initial reportToken(v1) pauses so fg1 is not inFlightSync and fg2 waits on inFlightReconcile.
    for (const target of ["ios", "android-33"] as const) {
      vi.clearAllMocks();
      permissionsAndroidCheck.mockResolvedValue(true);
      permissionsAndroidRequest.mockResolvedValue("granted");
      const platform = configurePlatform(target);
      const firstReport = createDeferred<void>();
      const old = createDeferred<string>();
      const sdk = createFakeSdk();
      let tokenCall = 0;
      sdk.getToken.mockImplementation(() => {
        tokenCall += 1;
        if (tokenCall === 1) return Promise.resolve("v1");
        if (tokenCall === 2) return old.promise;
        if (tokenCall === 3) return Promise.resolve("v2");
        return Promise.resolve("v3");
      });

      const errors: DriverPushSessionErrorEvent[] = [];
      const succeededTokens: string[] = [];
      let failV3 = true;
      const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
        if (input.token === "v1") {
          await firstReport.promise;
        }
        if (input.token === "v3" && failV3) {
          throw new Error("v3-report-failed");
        }
        succeededTokens.push(input.token);
      });
      const { coordinator } = createCoordinator({
        platform,
        sdk,
        onError: (event) => errors.push(event),
      });
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      const sync1 = coordinator.syncSession(session);
      await flush();
      expect(reportToken).toHaveBeenCalledTimes(1);

      const fg1 = coordinator.syncSession(session);
      await flush();

      firstReport.resolve(undefined);
      await expect(sync1).resolves.toEqual({ status: "reported" });
      await flush();
      await flush();
      expect(sdk.getToken).toHaveBeenCalledTimes(2);

      const refresh = sdk.onTokenRefresh.mock.calls[0][1];
      refresh("v2");
      await flush();
      await flush();
      expect(succeededTokens).toEqual(["v1", "v2"]);

      const fg2 = coordinator.syncSession(session);
      await flush();
      await flush();
      expect(sdk.getToken).toHaveBeenCalledTimes(3);

      refresh("v3");
      await flush();
      await flush();
      expect(reportToken).toHaveBeenCalledTimes(3);
      expect(errors).toHaveLength(1);

      old.resolve("v1");
      await expect(fg1).resolves.toEqual({
        status: "report_failed",
        message: "Driver push token reporting failed",
      });
      await expect(fg2).resolves.toEqual({
        status: "report_failed",
        message: "Driver push token reporting failed",
      });

      failV3 = false;
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      expect(succeededTokens).toEqual(["v1", "v2", "v3"]);
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "already_reported",
      });
      expect(reportToken).toHaveBeenCalledTimes(4);
    }

    // Subcase C (Controls): in-flight v3 rejection after old resolves, v3 success, same-value v2 refresh, and logout/switch/permission denial.
    {
      // Control 1: v3 report still in flight when old resolves, rejects afterward.
      const old = createDeferred<string>();
      const v3Report = createDeferred<void>();
      const sdk = createFakeSdk();
      let tokenCall = 0;
      sdk.getToken.mockImplementation(() => {
        tokenCall += 1;
        if (tokenCall === 1) return Promise.resolve("v1");
        if (tokenCall === 2) return old.promise;
        if (tokenCall === 3) return Promise.resolve("v2");
        return Promise.resolve("v3");
      });
      const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
        if (input.token === "v3") await v3Report.promise;
      });
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const session = { driverId: "driver-a", sessionEpoch: 1, reportToken };
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      const fg1 = coordinator.syncSession(session);
      await flush();
      await flush();
      const refresh = sdk.onTokenRefresh.mock.calls[0][1];
      refresh("v2");
      await flush();
      await flush();
      const fg2 = coordinator.syncSession(session);
      await flush();
      await flush();
      refresh("v3");
      await flush();
      await flush();
      expect(reportToken).toHaveBeenCalledTimes(3);
      old.resolve("v1");
      await flush();
      v3Report.reject(new Error("v3-late-reject"));
      await expect(fg1).resolves.toEqual({
        status: "report_failed",
        message: "Driver push token reporting failed",
      });
      await expect(fg2).resolves.toEqual({
        status: "report_failed",
        message: "Driver push token reporting failed",
      });
    }
    {
      // Control 2: v3 succeeds.
      const old = createDeferred<string>();
      const sdk = createFakeSdk();
      let tokenCall = 0;
      sdk.getToken.mockImplementation(() => {
        tokenCall += 1;
        if (tokenCall === 1) return Promise.resolve("v1");
        if (tokenCall === 2) return old.promise;
        if (tokenCall === 3) return Promise.resolve("v2");
        return Promise.resolve("v3");
      });
      const reportToken = vi.fn(async () => undefined);
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const session = { driverId: "driver-a", sessionEpoch: 1, reportToken };
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      const fg1 = coordinator.syncSession(session);
      await flush();
      await flush();
      const refresh = sdk.onTokenRefresh.mock.calls[0][1];
      refresh("v2");
      await flush();
      await flush();
      const fg2 = coordinator.syncSession(session);
      await flush();
      await flush();
      refresh("v3");
      await flush();
      await flush();
      old.resolve("v1");
      await expect(fg1).resolves.toEqual({ status: "reported" });
      await expect(fg2).resolves.toEqual({ status: "reported" });
    }
    {
      // Control 3: v2 succeeds before fg2, same-value v2 refreshes after fg2.
      const old = createDeferred<string>();
      const sdk = createFakeSdk();
      let tokenCall = 0;
      sdk.getToken.mockImplementation(() => {
        tokenCall += 1;
        if (tokenCall === 1) return Promise.resolve("v1");
        if (tokenCall === 2) return old.promise;
        return Promise.resolve("v2");
      });
      const reportToken = vi.fn(async () => undefined);
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const session = { driverId: "driver-a", sessionEpoch: 1, reportToken };
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      const fg1 = coordinator.syncSession(session);
      await flush();
      await flush();
      const refresh = sdk.onTokenRefresh.mock.calls[0][1];
      refresh("v2");
      await flush();
      await flush();
      const fg2 = coordinator.syncSession(session);
      await flush();
      await flush();
      refresh("v2");
      await flush();
      await flush();
      expect(reportToken).toHaveBeenCalledTimes(2);
      old.resolve("v1");
      await expect(fg1).resolves.toEqual({ status: "reported" });
      await expect(fg2).resolves.toEqual({ status: "already_reported" });
    }
    {
      // Control 4: logout, switch, permission denied while old paused.
      for (const action of ["logout", "switch", "denied"] as const) {
        const old = createDeferred<string>();
        const sdk = createFakeSdk();
        let tokenCall = 0;
        sdk.getToken.mockImplementation(() => {
          tokenCall += 1;
          if (tokenCall === 1) return Promise.resolve("v1");
          if (tokenCall === 2) return old.promise;
          return Promise.resolve("v2");
        });
        const reportA = vi.fn(async () => undefined);
        const reportB = vi.fn(async () => undefined);
        const { coordinator } = createCoordinator({ platform: "ios", sdk });
        const sessionA = {
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken: reportA,
        };
        await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
          status: "reported",
        });
        const fg1 = coordinator.syncSession(sessionA);
        await flush();
        await flush();
        if (action === "logout") {
          await expect(coordinator.syncSession(null)).resolves.toEqual({
            status: "signed_out",
          });
          old.resolve("v1");
          await expect(fg1).resolves.toEqual({ status: "superseded" });
          expect(reportA).toHaveBeenCalledTimes(1);
        } else if (action === "switch") {
          await expect(
            coordinator.syncSession({
              driverId: "driver-b",
              sessionEpoch: 2,
              reportToken: reportB,
            }),
          ).resolves.toEqual({ status: "reported" });
          old.resolve("v1");
          await expect(fg1).resolves.toEqual({ status: "superseded" });
          expect(reportA).toHaveBeenCalledTimes(1);
          expect(reportB).toHaveBeenCalledTimes(1);
        } else {
          sdk.hasPermission.mockResolvedValue(AuthorizationStatus.DENIED);
          sdk.requestPermission.mockResolvedValue(AuthorizationStatus.DENIED);
          await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
            status: "permission_denied",
          });
          old.resolve("v1");
          await expect(fg1).resolves.toEqual({ status: "permission_denied" });
          expect(reportA).toHaveBeenCalledTimes(1);
        }
      }
    }
  });

  it("R9-2: reports a refresh queued after permission recovery while an earlier report was in flight and blocks again on re-denial, logout, or switch", async () => {
    const setOsPermission = (
      target: "ios" | "android-32" | "android-33",
      granted: boolean,
      sdk: ReturnType<typeof createFakeSdk>,
    ) => {
      if (target === "ios") {
        platformState.Version = 33;
      } else {
        platformState.Version = target === "android-32" ? 32 : 33;
      }
      sdk.hasPermission.mockResolvedValue(
        granted ? AuthorizationStatus.AUTHORIZED : AuthorizationStatus.DENIED,
      );
      sdk.requestPermission.mockResolvedValue(
        granted ? AuthorizationStatus.AUTHORIZED : AuthorizationStatus.DENIED,
      );
      permissionsAndroidCheck.mockResolvedValue(granted);
      permissionsAndroidRequest.mockResolvedValue(
        granted ? "granted" : "denied",
      );
    };

    // Subcase A: recovery while v1 report is paused across all platforms and modes.
    for (const target of ["ios", "android-32", "android-33"] as const) {
      for (const mode of [
        "v1-resolves",
        "v1-rejects",
        "duplicate-v2",
      ] as const) {
        vi.clearAllMocks();
        const platform = target === "ios" ? "ios" : "android";
        const sdk = createFakeSdk();
        setOsPermission(target, true, sdk);
        const firstReport = createDeferred<void>();
        const calls: DriverPushTokenReportInput[] = [];
        const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
          calls.push(input);
          if (calls.length === 1) {
            await firstReport.promise;
          }
        });
        const { registration, coordinator } = createCoordinator({
          platform,
          sdk,
        });
        const session = {
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken,
        };

        sdk.getToken.mockResolvedValue("v1");
        const sync1 = coordinator.syncSession(session);
        await flush();
        expect(calls).toEqual([
          { driverId: "driver-a", token: "v1", source: "register" },
        ]);

        setOsPermission(target, false, sdk);
        await expect(coordinator.syncSession(session)).resolves.toEqual({
          status: "permission_denied",
        });

        setOsPermission(target, true, sdk);
        await expect(registration.permission.getStatus()).resolves.toBe(
          "granted",
        );

        const refresh = sdk.onTokenRefresh.mock.calls[0][1];
        sdk.getToken.mockResolvedValue("v2");
        refresh("v2");
        if (mode === "duplicate-v2") {
          refresh("v2");
        }
        await flush();
        await flush();
        expect(sdk.getToken.mock.calls.length).toBeGreaterThanOrEqual(2);

        if (mode === "v1-rejects") {
          firstReport.reject(new Error("v1-rejected"));
          await expect(sync1).resolves.toEqual({
            status: "report_failed",
            message: "Driver push token reporting failed",
          });
        } else {
          firstReport.resolve(undefined);
          await expect(sync1).resolves.toEqual({ status: "reported" });
        }
        await flush();
        await flush();

        expect(calls).toEqual([
          { driverId: "driver-a", token: "v1", source: "register" },
          { driverId: "driver-a", token: "v2", source: "refresh" },
        ]);
        await expect(coordinator.syncSession(session)).resolves.toEqual({
          status: "already_reported",
        });
        expect(reportToken).toHaveBeenCalledTimes(2);
      }
    }

    // Subcase B (Controls): re-denied, logout, and switch before v1 resolves must not send queued v2.
    for (const control of ["re-denied", "logout", "switch"] as const) {
      vi.clearAllMocks();
      const sdk = createFakeSdk();
      setOsPermission("ios", true, sdk);
      const firstReport = createDeferred<void>();
      const callsA: DriverPushTokenReportInput[] = [];
      const callsB: DriverPushTokenReportInput[] = [];
      const reportA = vi.fn(async (input: DriverPushTokenReportInput) => {
        callsA.push(input);
        if (callsA.length === 1) await firstReport.promise;
      });
      const reportB = vi.fn(async (input: DriverPushTokenReportInput) => {
        callsB.push(input);
      });
      const { registration, coordinator } = createCoordinator({
        platform: "ios",
        sdk,
      });
      const sessionA = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken: reportA,
      };
      sdk.getToken.mockResolvedValue("v1");
      const sync1 = coordinator.syncSession(sessionA);
      await flush();

      setOsPermission("ios", false, sdk);
      await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
        status: "permission_denied",
      });

      setOsPermission("ios", true, sdk);
      await expect(registration.permission.getStatus()).resolves.toBe(
        "granted",
      );

      const refresh = sdk.onTokenRefresh.mock.calls[0][1];
      sdk.getToken.mockResolvedValue("v2");
      refresh("v2");
      await flush();
      await flush();

      if (control === "re-denied") {
        setOsPermission("ios", false, sdk);
        await expect(registration.permission.getStatus()).resolves.toBe(
          "denied",
        );
        firstReport.resolve(undefined);
        await expect(sync1).resolves.toEqual({ status: "reported" });
        await flush();
        await flush();
        expect(callsA).toEqual([
          { driverId: "driver-a", token: "v1", source: "register" },
        ]);
      } else if (control === "logout") {
        await expect(coordinator.syncSession(null)).resolves.toEqual({
          status: "signed_out",
        });
        firstReport.resolve(undefined);
        await expect(sync1).resolves.toEqual({ status: "superseded" });
        await flush();
        await flush();
        expect(callsA).toEqual([
          { driverId: "driver-a", token: "v1", source: "register" },
        ]);
      } else {
        sdk.getToken.mockResolvedValue("vB");
        await expect(
          coordinator.syncSession({
            driverId: "driver-b",
            sessionEpoch: 2,
            reportToken: reportB,
          }),
        ).resolves.toEqual({ status: "reported" });
        firstReport.resolve(undefined);
        await expect(sync1).resolves.toEqual({ status: "superseded" });
        await flush();
        await flush();
        expect(callsA).toEqual([
          { driverId: "driver-a", token: "v1", source: "register" },
        ]);
        expect(callsB).toEqual([
          { driverId: "driver-b", token: "vB", source: "register" },
        ]);
      }
    }
  });

  it("R9-3: invalidates stale pre-unregister permission waits and queued reports and rebuilds a single native listener after public registration.unregister()", async () => {
    const createTrackedListeners = (sdk: ReturnType<typeof createFakeSdk>) => {
      const activeListeners = new Set<(token: string) => void>();
      sdk.onTokenRefresh.mockImplementation((_messaging, listener) => {
        activeListeners.add(listener);
        return () => {
          activeListeners.delete(listener);
        };
      });
      return activeListeners;
    };

    // Subcase A (Stop point 1): paused runReport pre-send permission check across iOS, Android 32, Android 33.
    for (const target of ["ios", "android-32", "android-33"] as const) {
      vi.clearAllMocks();
      const platform = target === "ios" ? "ios" : "android";
      platformState.Version = target === "android-32" ? 32 : 33;
      permissionsAndroidCheck.mockResolvedValue(true);
      permissionsAndroidRequest.mockResolvedValue("granted");
      const sdk = createFakeSdk();
      const activeListeners = createTrackedListeners(sdk);
      const calls: DriverPushTokenReportInput[] = [];
      const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
        calls.push(input);
      });
      const { registration, coordinator } = createCoordinator({
        platform,
        sdk,
      });
      const session = {
        driverId: "driver-a",
        sessionEpoch: 1,
        reportToken,
      };

      sdk.getToken.mockResolvedValue("v1");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      expect(activeListeners.size).toBe(1);

      const pausedSdkPerm = createDeferredPermission();
      const pausedAndroidPerm = createDeferred<boolean>();
      if (target === "android-33") {
        permissionsAndroidCheck
          .mockResolvedValueOnce(true)
          .mockReturnValueOnce(pausedAndroidPerm.promise);
      } else {
        sdk.hasPermission
          .mockResolvedValueOnce(AuthorizationStatus.AUTHORIZED)
          .mockReturnValueOnce(pausedSdkPerm.promise);
      }
      sdk.getToken.mockResolvedValue("v2");
      const [listener1] = Array.from(activeListeners);
      listener1("v2");
      await flush();
      await flush();
      expect(sdk.getToken).toHaveBeenCalledTimes(2);
      expect(reportToken).toHaveBeenCalledTimes(1);

      await registration.unregister();
      expect(activeListeners.size).toBe(0);
      expect(sdk.deleteToken).toHaveBeenCalledTimes(1);

      if (target === "android-33") {
        pausedAndroidPerm.resolve(true);
      } else {
        pausedSdkPerm.resolve(AuthorizationStatus.AUTHORIZED);
      }
      await flush();
      await flush();
      expect(reportToken).toHaveBeenCalledTimes(1);

      permissionsAndroidCheck.mockResolvedValue(true);
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      sdk.getToken.mockResolvedValue("v3");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      expect(activeListeners.size).toBe(1);
      expect(calls).toEqual([
        { driverId: "driver-a", token: "v1", source: "register" },
        { driverId: "driver-a", token: "v3", source: "register" },
      ]);

      sdk.getToken.mockResolvedValue("v4");
      const [listener2] = Array.from(activeListeners);
      listener2("v4");
      await flush();
      await flush();
      expect(calls).toEqual([
        { driverId: "driver-a", token: "v1", source: "register" },
        { driverId: "driver-a", token: "v3", source: "register" },
        { driverId: "driver-a", token: "v4", source: "refresh" },
      ]);
    }

    // Subcase B (Stop point 2): paused reportToken(v1) with v2 queued in pendingReport.
    {
      vi.clearAllMocks();
      const sdk = createFakeSdk();
      const activeListeners = createTrackedListeners(sdk);
      const firstReport = createDeferred<void>();
      const calls: DriverPushTokenReportInput[] = [];
      const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
        calls.push(input);
        if (calls.length === 1) await firstReport.promise;
      });
      const { registration, coordinator } = createCoordinator({
        platform: "ios",
        sdk,
      });
      const session = { driverId: "driver-a", sessionEpoch: 1, reportToken };
      sdk.getToken.mockResolvedValue("v1");
      const sync1 = coordinator.syncSession(session);
      await flush();
      expect(activeListeners.size).toBe(1);

      sdk.getToken.mockResolvedValue("v2");
      const [listener1] = Array.from(activeListeners);
      listener1("v2");
      await flush();
      await flush();
      expect(sdk.getToken).toHaveBeenCalledTimes(2);

      await registration.unregister();
      expect(activeListeners.size).toBe(0);
      expect(sdk.deleteToken).toHaveBeenCalledTimes(1);

      firstReport.resolve(undefined);
      await expect(sync1).resolves.toEqual({ status: "superseded" });
      await flush();
      await flush();
      expect(calls).toEqual([
        { driverId: "driver-a", token: "v1", source: "register" },
      ]);

      sdk.getToken.mockResolvedValue("v3");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      expect(activeListeners.size).toBe(1);

      sdk.getToken.mockResolvedValue("v4");
      const [listener2] = Array.from(activeListeners);
      listener2("v4");
      await flush();
      await flush();
      expect(calls).toEqual([
        { driverId: "driver-a", token: "v1", source: "register" },
        { driverId: "driver-a", token: "v3", source: "register" },
        { driverId: "driver-a", token: "v4", source: "refresh" },
      ]);
    }

    // Subcase C: no pending work during unregister preserves pendingDeletes barrier and rebuilds unique listener; syncSession(null) control.
    {
      vi.clearAllMocks();
      const sdk = createFakeSdk();
      const activeListeners = createTrackedListeners(sdk);
      const deleteDeferred = createDeferred<void>();
      sdk.deleteToken.mockReturnValueOnce(deleteDeferred.promise);
      const calls: DriverPushTokenReportInput[] = [];
      const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
        calls.push(input);
      });
      const { registration, coordinator } = createCoordinator({
        platform: "ios",
        sdk,
      });
      const session = { driverId: "driver-a", sessionEpoch: 1, reportToken };
      sdk.getToken.mockResolvedValue("v1");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      expect(activeListeners.size).toBe(1);

      const unregPromise = registration.unregister();
      await flush();
      await flush();
      expect(sdk.deleteToken).toHaveBeenCalledTimes(1);
      expect(activeListeners.size).toBe(0);

      sdk.getToken.mockResolvedValue("v3");
      const syncA2 = coordinator.syncSession(session);
      await flush();
      await flush();
      expect(sdk.getToken).toHaveBeenCalledTimes(1);

      deleteDeferred.resolve(undefined);
      await unregPromise;
      await expect(syncA2).resolves.toEqual({ status: "reported" });
      expect(activeListeners.size).toBe(1);

      sdk.getToken.mockResolvedValue("v4");
      const [listener2] = Array.from(activeListeners);
      listener2("v4");
      await flush();
      await flush();
      expect(calls).toEqual([
        { driverId: "driver-a", token: "v1", source: "register" },
        { driverId: "driver-a", token: "v3", source: "register" },
        { driverId: "driver-a", token: "v4", source: "refresh" },
      ]);
    }
    {
      // Control: syncSession(null) during paused v2 permission check.
      vi.clearAllMocks();
      const sdk = createFakeSdk();
      const activeListeners = createTrackedListeners(sdk);
      const calls: DriverPushTokenReportInput[] = [];
      const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
        calls.push(input);
      });
      const { coordinator } = createCoordinator({ platform: "ios", sdk });
      const session = { driverId: "driver-a", sessionEpoch: 1, reportToken };
      sdk.getToken.mockResolvedValue("v1");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      const pausedPerm = createDeferredPermission();
      sdk.hasPermission
        .mockResolvedValueOnce(AuthorizationStatus.AUTHORIZED)
        .mockReturnValueOnce(pausedPerm.promise);
      sdk.getToken.mockResolvedValue("v2");
      const [listener1] = Array.from(activeListeners);
      listener1("v2");
      await flush();
      await flush();
      await expect(coordinator.syncSession(null)).resolves.toEqual({
        status: "signed_out",
      });
      pausedPerm.resolve(AuthorizationStatus.AUTHORIZED);
      await flush();
      await flush();
      expect(calls).toEqual([
        { driverId: "driver-a", token: "v1", source: "register" },
      ]);
      sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
      sdk.getToken.mockResolvedValue("v3");
      await expect(coordinator.syncSession(session)).resolves.toEqual({
        status: "reported",
      });
      expect(activeListeners.size).toBe(1);
    }
  });

  it("R9-4: falls back to fixed safe error message without rejecting or emitting unhandledRejection when error statusCode/status getters throw", async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      for (const prop of ["statusCode", "status"] as const) {
        const makeHostileError = (token: string) => {
          const e = new Error("report rejected");
          Object.defineProperty(e, prop, {
            get() {
              throw new Error(`synth:${token}`);
            },
          });
          return e;
        };

        const sdk = createFakeSdk();
        const errors: DriverPushSessionErrorEvent[] = [];
        let shouldThrowFor: string | null = "synth-init-tok";
        const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
          if (shouldThrowFor && input.token === shouldThrowFor) {
            throw makeHostileError(input.token);
          }
        });
        const { coordinator } = createCoordinator({
          platform: "ios",
          sdk,
          onError: (event) => errors.push(event),
        });
        const session = {
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken,
        };

        // Initial syncSession
        sdk.getToken.mockResolvedValue("synth-init-tok");
        await expect(coordinator.syncSession(session)).resolves.toEqual({
          status: "report_failed",
          message: "Driver push token reporting failed",
        });
        expect(errors).toHaveLength(1);
        expect(errors[0]).toEqual({
          driverId: "driver-a",
          source: "register",
          message: "Driver push token reporting failed",
        });
        expect(JSON.stringify(errors[0])).not.toContain("synth-init-tok");

        shouldThrowFor = null;
        await expect(coordinator.syncSession(session)).resolves.toEqual({
          status: "reported",
        });

        // Native refresh
        const refresh = sdk.onTokenRefresh.mock.calls[0][1];
        shouldThrowFor = "synth-refresh-tok";
        sdk.getToken.mockResolvedValue("synth-refresh-tok");
        refresh("synth-refresh-tok");
        await flush();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(unhandledRejections).toEqual([]);
        expect(errors).toHaveLength(2);
        expect(errors[1]).toEqual({
          driverId: "driver-a",
          source: "refresh",
          message: "Driver push token reporting failed",
        });
        expect(JSON.stringify(errors[1])).not.toContain("synth-refresh-tok");

        shouldThrowFor = null;
        await expect(coordinator.syncSession(session)).resolves.toEqual({
          status: "reported",
        });

        // Queued refresh
        const v2Report = createDeferred<void>();
        reportToken.mockImplementationOnce(async () => {
          await v2Report.promise;
        });
        sdk.getToken.mockResolvedValue("v2");
        refresh("v2");
        await flush();
        await flush();

        shouldThrowFor = "synth-queued-tok";
        sdk.getToken.mockResolvedValue("synth-queued-tok");
        refresh("synth-queued-tok");
        await flush();
        await flush();

        v2Report.resolve(undefined);
        await flush();
        await flush();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(unhandledRejections).toEqual([]);
        expect(errors).toHaveLength(3);
        expect(errors[2]).toEqual({
          driverId: "driver-a",
          source: "refresh",
          message: "Driver push token reporting failed",
        });
        expect(JSON.stringify(errors[2])).not.toContain("synth-queued-tok");

        shouldThrowFor = null;
        await expect(coordinator.syncSession(session)).resolves.toEqual({
          status: "reported",
        });
      }

      // Control: numeric statusCode / status still propagate safely.
      for (const control of [
        { prop: "statusCode" as const, value: 503 },
        { prop: "status" as const, value: 502 },
      ]) {
        const sdk = createFakeSdk();
        const errors: DriverPushSessionErrorEvent[] = [];
        const reportToken = vi.fn(async () => {
          const e = new Error("service unavailable") as Error & {
            statusCode?: number;
            status?: number;
          };
          e[control.prop] = control.value;
          throw e;
        });
        const { coordinator } = createCoordinator({
          platform: "ios",
          sdk,
          onError: (event) => errors.push(event),
        });
        await expect(
          coordinator.syncSession({
            driverId: "driver-a",
            sessionEpoch: 1,
            reportToken,
          }),
        ).resolves.toEqual({
          status: "report_failed",
          message: "Driver push token reporting failed",
        });
        expect(errors).toEqual([
          {
            driverId: "driver-a",
            source: "register",
            message: "Driver push token reporting failed",
            statusCode: control.value,
          },
        ]);
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandledRejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("R10-1: invalidates an in-flight session switch when public registration.unregister() runs during the switch's deleteToken wait", async () => {
    const createTrackedListeners = (sdk: ReturnType<typeof createFakeSdk>) => {
      const activeListeners = new Set<(token: string) => void>();
      sdk.onTokenRefresh.mockImplementation((_messaging, listener) => {
        activeListeners.add(listener);
        return () => {
          activeListeners.delete(listener);
        };
      });
      return activeListeners;
    };
    const configureTarget = (target: "ios" | "android-32" | "android-33") => {
      vi.clearAllMocks();
      const platform = target === "ios" ? "ios" : "android";
      platformState.Version = target === "android-32" ? 32 : 33;
      permissionsAndroidCheck.mockResolvedValue(true);
      permissionsAndroidRequest.mockResolvedValue("granted");
      return platform;
    };
    const getRequestCallCount = (
      target: "ios" | "android-32" | "android-33",
      sdk: ReturnType<typeof createFakeSdk>,
    ) =>
      target === "android-33"
        ? permissionsAndroidRequest.mock.calls.length
        : sdk.requestPermission.mock.calls.length;

    for (const target of ["ios", "android-32", "android-33"] as const) {
      // Subcase A: driver switch A -> B and same-driver epoch switch A(1) -> A(2).
      for (const nextIdentity of [
        { driverId: "driver-b", sessionEpoch: 1 },
        { driverId: "driver-a", sessionEpoch: 2 },
      ]) {
        const platform = configureTarget(target);
        const sdk = createFakeSdk();
        const activeListeners = createTrackedListeners(sdk);
        const reported: DriverPushTokenReportInput[] = [];
        const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
          reported.push(input);
        });
        const { registration, coordinator } = createCoordinator({
          platform,
          sdk,
        });

        sdk.getToken.mockResolvedValue("v1");
        await expect(
          coordinator.syncSession({
            driverId: "driver-a",
            sessionEpoch: 1,
            reportToken,
          }),
        ).resolves.toEqual({ status: "reported" });
        expect(activeListeners.size).toBe(1);

        const reqBefore = getRequestCallCount(target, sdk);
        const subBefore = sdk.onTokenRefresh.mock.calls.length;
        const getTokenBefore = sdk.getToken.mock.calls.length;
        const deferredDelete = createDeferred<void>();
        sdk.deleteToken.mockReturnValueOnce(deferredDelete.promise);

        const syncB = coordinator.syncSession({
          ...nextIdentity,
          reportToken,
        });
        await flush();
        expect(activeListeners.size).toBe(0);
        expect(sdk.deleteToken).toHaveBeenCalledTimes(1);

        await registration.unregister();
        expect(activeListeners.size).toBe(0);

        sdk.getToken.mockResolvedValue("v2");
        deferredDelete.resolve(undefined);
        await expect(syncB).resolves.toEqual({ status: "superseded" });
        await flush();

        expect(getRequestCallCount(target, sdk)).toBe(reqBefore);
        expect(sdk.onTokenRefresh.mock.calls.length).toBe(subBefore);
        expect(sdk.getToken.mock.calls.length).toBe(getTokenBefore);
        expect(reported).toEqual([
          { driverId: "driver-a", token: "v1", source: "register" },
        ]);
        expect(activeListeners.size).toBe(0);
      }

      // Subcase B: new coordinator C registers on the same registration before A's delete resolves.
      {
        const platform = configureTarget(target);
        const sdk = createFakeSdk();
        const activeListeners = createTrackedListeners(sdk);
        const reported: string[] = [];
        const makeReporter = (label: string) =>
          vi.fn(async (input: DriverPushTokenReportInput) => {
            reported.push(`${label}-${input.token}`);
          });
        const reportA = makeReporter("A");
        const reportB = makeReporter("B");
        const reportC = makeReporter("C");
        const { registration, coordinator } = createCoordinator({
          platform,
          sdk,
        });

        sdk.getToken.mockResolvedValue("v1");
        await expect(
          coordinator.syncSession({
            driverId: "driver-a",
            sessionEpoch: 1,
            reportToken: reportA,
          }),
        ).resolves.toEqual({ status: "reported" });

        const deferredDelete = createDeferred<void>();
        sdk.deleteToken.mockReturnValueOnce(deferredDelete.promise);
        const syncB = coordinator.syncSession({
          driverId: "driver-b",
          sessionEpoch: 1,
          reportToken: reportB,
        });
        await flush();
        expect(activeListeners.size).toBe(0);
        expect(sdk.deleteToken).toHaveBeenCalledTimes(1);

        await registration.unregister();
        const coordinatorC = createDriverPushSessionCoordinator({
          registration,
        });
        sdk.getToken.mockResolvedValue("v3");
        const syncC = coordinatorC.syncSession({
          driverId: "driver-c",
          sessionEpoch: 1,
          reportToken: reportC,
        });
        await flush();

        deferredDelete.resolve(undefined);
        await expect(syncB).resolves.toEqual({ status: "superseded" });
        await expect(syncC).resolves.toEqual({ status: "reported" });
        expect(activeListeners.size).toBe(1);
        expect(reported).toEqual(["A-v1", "C-v3"]);

        sdk.getToken.mockResolvedValue("v4");
        const [listener] = Array.from(activeListeners);
        listener("v4");
        await flush();
        await flush();
        expect(reported).toEqual(["A-v1", "C-v3", "C-v4"]);
      }

      // Subcase C: controls (syncSession(null), dispose(), and normal switch without external unregister).
      for (const cancelMode of ["signout", "dispose", "normal"] as const) {
        const platform = configureTarget(target);
        const sdk = createFakeSdk();
        const activeListeners = createTrackedListeners(sdk);
        const reported: DriverPushTokenReportInput[] = [];
        const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
          reported.push(input);
        });
        const { coordinator } = createCoordinator({ platform, sdk });

        sdk.getToken.mockResolvedValue("v1");
        await expect(
          coordinator.syncSession({
            driverId: "driver-a",
            sessionEpoch: 1,
            reportToken,
          }),
        ).resolves.toEqual({ status: "reported" });

        const deferredDelete = createDeferred<void>();
        sdk.deleteToken.mockReturnValueOnce(deferredDelete.promise);
        const syncB = coordinator.syncSession({
          driverId: "driver-b",
          sessionEpoch: 1,
          reportToken,
        });
        await flush();
        expect(activeListeners.size).toBe(0);
        expect(sdk.deleteToken).toHaveBeenCalledTimes(1);

        let cancelPromise: Promise<unknown> | null = null;
        if (cancelMode === "signout") {
          cancelPromise = coordinator.syncSession(null);
        } else if (cancelMode === "dispose") {
          cancelPromise = coordinator.dispose();
        }
        await flush();

        sdk.getToken.mockResolvedValue("v2");
        deferredDelete.resolve(undefined);
        if (cancelPromise) {
          await cancelPromise;
          await expect(syncB).resolves.toEqual({ status: "superseded" });
          expect(activeListeners.size).toBe(0);
          expect(reported).toEqual([
            { driverId: "driver-a", token: "v1", source: "register" },
          ]);
        } else {
          await expect(syncB).resolves.toEqual({ status: "reported" });
          expect(activeListeners.size).toBe(1);
          expect(reported).toEqual([
            { driverId: "driver-a", token: "v1", source: "register" },
            { driverId: "driver-b", token: "v2", source: "register" },
          ]);
        }
      }
    }
  });

  it("R10-2: prevents a revoked coordinator from deleting a newer coordinator's registration on dispose({unregister:true}) or syncSession(null)", async () => {
    const createTrackedListeners = (sdk: ReturnType<typeof createFakeSdk>) => {
      const activeListeners = new Set<(token: string) => void>();
      sdk.onTokenRefresh.mockImplementation((_messaging, listener) => {
        activeListeners.add(listener);
        return () => {
          activeListeners.delete(listener);
        };
      });
      return activeListeners;
    };
    const configureTarget = (target: "ios" | "android-32" | "android-33") => {
      vi.clearAllMocks();
      const platform = target === "ios" ? "ios" : "android";
      platformState.Version = target === "android-32" ? 32 : 33;
      permissionsAndroidCheck.mockResolvedValue(true);
      permissionsAndroidRequest.mockResolvedValue("granted");
      return platform;
    };

    for (const target of ["ios", "android-32", "android-33"] as const) {
      // Subcase A: revoked coordinator A calls dispose({unregister:true}) or syncSession(null) after B takes over.
      for (const cleanupMode of [
        "dispose-unregister",
        "signout",
        "switch-c",
      ] as const) {
        const platform = configureTarget(target);
        const sdk = createFakeSdk();
        const activeListeners = createTrackedListeners(sdk);
        const reported: string[] = [];
        const makeReporter = (label: string) =>
          vi.fn(async (input: DriverPushTokenReportInput) => {
            reported.push(`${label}-${input.token}`);
          });
        const { registration, coordinator: coordinatorA } = createCoordinator({
          platform,
          sdk,
        });

        sdk.getToken.mockResolvedValue("v1");
        await expect(
          coordinatorA.syncSession({
            driverId: "driver-a",
            sessionEpoch: 1,
            reportToken: makeReporter("A"),
          }),
        ).resolves.toEqual({ status: "reported" });
        expect(activeListeners.size).toBe(1);

        await registration.unregister();
        expect(activeListeners.size).toBe(0);
        expect(sdk.deleteToken).toHaveBeenCalledTimes(1);

        const coordinatorB = createDriverPushSessionCoordinator({
          registration,
        });
        sdk.getToken.mockResolvedValue("v2");
        await expect(
          coordinatorB.syncSession({
            driverId: "driver-b",
            sessionEpoch: 1,
            reportToken: makeReporter("B"),
          }),
        ).resolves.toEqual({ status: "reported" });
        expect(activeListeners.size).toBe(1);

        if (cleanupMode === "dispose-unregister") {
          await coordinatorA.dispose({ unregister: true });
        } else if (cleanupMode === "signout") {
          await expect(coordinatorA.syncSession(null)).resolves.toEqual({
            status: "signed_out",
          });
        } else {
          const getTokenCallsBeforeC = sdk.getToken.mock.calls.length;
          const deferredC = createDeferred<string>();
          sdk.getToken.mockReturnValueOnce(deferredC.promise);
          const syncC = coordinatorA.syncSession({
            driverId: "driver-c",
            sessionEpoch: 1,
            reportToken: makeReporter("C"),
          });
          await flush();
          expect(sdk.deleteToken).toHaveBeenCalledTimes(1);
          expect(activeListeners.size).toBe(1);
          if (sdk.getToken.mock.calls.length > getTokenCallsBeforeC) {
            deferredC.resolve("v2");
          }
          await expect(syncC).resolves.toEqual({ status: "superseded" });
          expect(sdk.getToken).toHaveBeenCalledTimes(getTokenCallsBeforeC);
        }

        expect(sdk.deleteToken).toHaveBeenCalledTimes(1);
        expect(activeListeners.size).toBe(1);

        sdk.getToken.mockReset();
        sdk.getToken.mockResolvedValue("v3");
        const [listenerB] = Array.from(activeListeners);
        listenerB("v3");
        await flush();
        await flush();
        expect(reported).toEqual(["A-v1", "B-v2", "B-v3"]);

        if (cleanupMode !== "dispose-unregister") {
          await coordinatorA.dispose({ unregister: true });
          expect(sdk.deleteToken).toHaveBeenCalledTimes(1);
          expect(activeListeners.size).toBe(1);

          sdk.getToken.mockResolvedValue("v4");
          const [listenerBAfterDispose] = Array.from(activeListeners);
          listenerBAfterDispose("v4");
          await flush();
          await flush();
          expect(reported).toEqual(["A-v1", "B-v2", "B-v3", "B-v4"]);
        }
      }

      // Subcase B: controls (dispose without unregister, same-coordinator re-sync + signout/dispose, pendingDeletes).
      {
        const platform = configureTarget(target);
        const sdk = createFakeSdk();
        const activeListeners = createTrackedListeners(sdk);
        const reported: string[] = [];
        const makeReporter = (label: string) =>
          vi.fn(async (input: DriverPushTokenReportInput) => {
            reported.push(`${label}-${input.token}`);
          });
        const { registration, coordinator: coordinatorA } = createCoordinator({
          platform,
          sdk,
        });

        sdk.getToken.mockResolvedValue("v1");
        await expect(
          coordinatorA.syncSession({
            driverId: "driver-a",
            sessionEpoch: 1,
            reportToken: makeReporter("A"),
          }),
        ).resolves.toEqual({ status: "reported" });
        await registration.unregister();
        expect(sdk.deleteToken).toHaveBeenCalledTimes(1);

        const coordinatorB = createDriverPushSessionCoordinator({
          registration,
        });
        sdk.getToken.mockResolvedValue("v2");
        await expect(
          coordinatorB.syncSession({
            driverId: "driver-b",
            sessionEpoch: 1,
            reportToken: makeReporter("B"),
          }),
        ).resolves.toEqual({ status: "reported" });

        await coordinatorA.dispose();
        expect(sdk.deleteToken).toHaveBeenCalledTimes(1);
        expect(activeListeners.size).toBe(1);

        // Same coordinator re-sync after standalone unregister re-subscribes and can legitimately delete.
        await registration.unregister();
        expect(sdk.deleteToken).toHaveBeenCalledTimes(2);
        expect(activeListeners.size).toBe(0);

        const coordinatorD = createDriverPushSessionCoordinator({
          registration,
        });
        sdk.getToken.mockResolvedValue("v3");
        await expect(
          coordinatorD.syncSession({
            driverId: "driver-d",
            sessionEpoch: 1,
            reportToken: makeReporter("D"),
          }),
        ).resolves.toEqual({ status: "reported" });
        expect(activeListeners.size).toBe(1);

        const deferredDelete = createDeferred<void>();
        sdk.deleteToken.mockReturnValueOnce(deferredDelete.promise);
        const signOutD = coordinatorD.syncSession(null);
        await flush();
        expect(sdk.deleteToken).toHaveBeenCalledTimes(3);
        expect(activeListeners.size).toBe(0);

        sdk.getToken.mockResolvedValue("v4");
        const syncE = coordinatorD.syncSession({
          driverId: "driver-e",
          sessionEpoch: 1,
          reportToken: makeReporter("E"),
        });
        await flush();
        expect(sdk.getToken).toHaveBeenCalledTimes(3);
        deferredDelete.resolve(undefined);
        await expect(signOutD).resolves.toEqual({ status: "signed_out" });
        await expect(syncE).resolves.toEqual({ status: "reported" });
        expect(activeListeners.size).toBe(1);
        await coordinatorD.dispose({ unregister: true });
        expect(sdk.deleteToken).toHaveBeenCalledTimes(4);
        expect(activeListeners.size).toBe(0);
      }
    }
  });

  it("R10-3: keeps standalone register() fetches from suppressing refresh delivery or foreground reconcile", async () => {
    const createTrackedListeners = (sdk: ReturnType<typeof createFakeSdk>) => {
      const activeListeners = new Set<(token: string) => void>();
      sdk.onTokenRefresh.mockImplementation((_messaging, listener) => {
        activeListeners.add(listener);
        return () => {
          activeListeners.delete(listener);
        };
      });
      return activeListeners;
    };
    const configureTarget = (target: "ios" | "android-32" | "android-33") => {
      vi.clearAllMocks();
      const platform = target === "ios" ? "ios" : "android";
      platformState.Version = target === "android-32" ? 32 : 33;
      permissionsAndroidCheck.mockResolvedValue(true);
      permissionsAndroidRequest.mockResolvedValue("granted");
      return platform;
    };

    for (const target of ["ios", "android-32", "android-33"] as const) {
      // Subcase A: coordinator A + paused refresh getToken + fg syncSession(A) + standalone register().
      for (const variant of [
        { withFg: true, refreshValue: "v2", registerValue: "v2" },
        { withFg: true, refreshValue: "v1-stale", registerValue: "v2-new" },
        { withFg: false, refreshValue: "v2", registerValue: "v2" },
      ]) {
        const platform = configureTarget(target);
        const sdk = createFakeSdk();
        const activeListeners = createTrackedListeners(sdk);
        const reported: DriverPushTokenReportInput[] = [];
        const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
          reported.push(input);
        });
        const { registration, coordinator } = createCoordinator({
          platform,
          sdk,
        });
        const session = {
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken,
        };

        sdk.getToken.mockResolvedValue("v1");
        await expect(coordinator.syncSession(session)).resolves.toEqual({
          status: "reported",
        });

        const deferredRefresh = createDeferred<string>();
        sdk.getToken.mockReturnValueOnce(deferredRefresh.promise);
        const [listener] = Array.from(activeListeners);
        listener("v2");
        await flush();
        await flush();
        expect(sdk.getToken).toHaveBeenCalledTimes(2);

        let fg: Promise<
          Awaited<ReturnType<typeof coordinator.syncSession>>
        > | null = null;
        if (variant.withFg) {
          const checkCallsBefore =
            target === "android-33"
              ? permissionsAndroidCheck.mock.calls.length
              : sdk.hasPermission.mock.calls.length;
          fg = coordinator.syncSession(session);
          await flush();
          const checkCallsAfter =
            target === "android-33"
              ? permissionsAndroidCheck.mock.calls.length
              : sdk.hasPermission.mock.calls.length;
          expect(checkCallsAfter).toBeGreaterThan(checkCallsBefore);
        }

        sdk.getToken.mockResolvedValue(variant.registerValue);
        await expect(registration.register()).resolves.toEqual({
          status: "registered",
          token: variant.registerValue,
        });

        deferredRefresh.resolve(variant.refreshValue);
        if (fg) {
          await expect(fg).resolves.toEqual({ status: "reported" });
        } else {
          await flush();
          await flush();
        }
        expect(reported).toEqual([
          { driverId: "driver-a", token: "v1", source: "register" },
          {
            driverId: "driver-a",
            token: variant.registerValue,
            source: "refresh",
          },
        ]);
        await expect(coordinator.syncSession(session)).resolves.toEqual({
          status: "already_reported",
        });
      }

      // Subcase B: standalone onTokenChanged listener + controls (no register / failed register).
      for (const mode of [
        "v2",
        "stale-overwrite",
        "no-register",
        "failed-register",
      ] as const) {
        const platform = configureTarget(target);
        const sdk = createFakeSdk();
        const activeListeners = createTrackedListeners(sdk);
        const registration = createDriverPushRegistration({
          platform,
          nativeConfigured: true,
          loadSDK: async () => sdk,
        });
        const received: string[] = [];
        registration.onTokenChanged((token) => received.push(token));
        await flush();

        sdk.getToken.mockResolvedValue("v1");
        await expect(registration.register()).resolves.toEqual({
          status: "registered",
          token: "v1",
        });

        const deferredRefresh = createDeferred<string>();
        sdk.getToken.mockReturnValueOnce(deferredRefresh.promise);
        const [listener] = Array.from(activeListeners);
        listener("v2");
        await flush();

        if (mode === "v2" || mode === "stale-overwrite") {
          const regToken = mode === "v2" ? "v2" : "v2-new";
          sdk.getToken.mockResolvedValueOnce(regToken);
          await expect(registration.register()).resolves.toEqual({
            status: "registered",
            token: regToken,
          });
          deferredRefresh.resolve(mode === "v2" ? "v2" : "v1-stale");
          await flush();
          expect(received).toEqual([regToken]);
        } else if (mode === "failed-register") {
          sdk.getToken.mockRejectedValueOnce(new Error("boom"));
          await expect(registration.register()).resolves.toEqual({
            status: "registration_failed",
          });
          deferredRefresh.resolve("v2");
          await flush();
          expect(received).toEqual(["v2"]);
        } else {
          deferredRefresh.resolve("v2");
          await flush();
          expect(received).toEqual(["v2"]);
        }
      }

      // Subcase C: no native refresh; fg paused on hasPermission / PermissionsAndroid.check during standalone register().
      {
        const platform = configureTarget(target);
        const sdk = createFakeSdk();
        createTrackedListeners(sdk);
        const reported: DriverPushTokenReportInput[] = [];
        const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
          reported.push(input);
        });
        const { registration, coordinator } = createCoordinator({
          platform,
          sdk,
        });
        const session = {
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken,
        };

        sdk.getToken.mockResolvedValue("v1");
        await expect(coordinator.syncSession(session)).resolves.toEqual({
          status: "reported",
        });

        const pausedSdkPerm = createDeferredPermission();
        const pausedAndroidPerm = createDeferred<boolean>();
        if (target === "android-33") {
          permissionsAndroidCheck.mockReturnValueOnce(
            pausedAndroidPerm.promise,
          );
        } else {
          sdk.hasPermission.mockReturnValueOnce(pausedSdkPerm.promise);
        }
        const fg = coordinator.syncSession(session);
        await flush();

        sdk.getToken.mockResolvedValue("v2");
        await expect(registration.register()).resolves.toEqual({
          status: "registered",
          token: "v2",
        });

        if (target === "android-33") {
          pausedAndroidPerm.resolve(true);
        } else {
          pausedSdkPerm.resolve(AuthorizationStatus.AUTHORIZED);
        }
        await expect(fg).resolves.toEqual({ status: "reported" });
        expect(reported).toEqual([
          { driverId: "driver-a", token: "v1", source: "register" },
          { driverId: "driver-a", token: "v2", source: "refresh" },
        ]);
      }
    }
  });

  it("R10-4: coalesces overlapping foreground recovery callers when an earlier reportToken is still in flight", async () => {
    const createTrackedListeners = (sdk: ReturnType<typeof createFakeSdk>) => {
      const activeListeners = new Set<(token: string) => void>();
      sdk.onTokenRefresh.mockImplementation((_messaging, listener) => {
        activeListeners.add(listener);
        return () => {
          activeListeners.delete(listener);
        };
      });
      return activeListeners;
    };
    const configureTarget = (target: "ios" | "android-32" | "android-33") => {
      vi.clearAllMocks();
      const platform = target === "ios" ? "ios" : "android";
      platformState.Version = target === "android-32" ? 32 : 33;
      permissionsAndroidCheck.mockResolvedValue(true);
      permissionsAndroidRequest.mockResolvedValue("granted");
      return platform;
    };
    const getRequestCallCount = (
      target: "ios" | "android-32" | "android-33",
      sdk: ReturnType<typeof createFakeSdk>,
    ) =>
      target === "android-33"
        ? permissionsAndroidRequest.mock.calls.length
        : sdk.requestPermission.mock.calls.length;
    const getCheckCallCount = (
      target: "ios" | "android-32" | "android-33",
      sdk: ReturnType<typeof createFakeSdk>,
    ) =>
      target === "android-33"
        ? permissionsAndroidCheck.mock.calls.length
        : sdk.hasPermission.mock.calls.length;

    for (const target of ["ios", "android-32", "android-33"] as const) {
      // Subcase A (permission denial) & Subcase B (refresh getToken failure) while initial reportToken(v1) is paused.
      for (const trigger of ["permission-denied", "refresh-failed"] as const) {
        const platform = configureTarget(target);
        const sdk = createFakeSdk();
        const activeListeners = createTrackedListeners(sdk);
        const deferredV1 = createDeferred<void>();
        const reported: DriverPushTokenReportInput[] = [];
        const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
          reported.push(input);
          if (input.token === "v1") {
            await deferredV1.promise;
          }
        });
        const { coordinator } = createCoordinator({ platform, sdk });
        const session = {
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken,
        };

        sdk.getToken.mockResolvedValue("v1");
        const sync0 = coordinator.syncSession(session);
        await flush();
        await flush();
        expect(reported).toEqual([
          { driverId: "driver-a", token: "v1", source: "register" },
        ]);

        if (trigger === "permission-denied") {
          if (target === "android-33") {
            permissionsAndroidCheck.mockResolvedValueOnce(false);
          } else {
            sdk.hasPermission.mockResolvedValueOnce(AuthorizationStatus.DENIED);
          }
          await expect(coordinator.syncSession(session)).resolves.toEqual({
            status: "permission_denied",
          });
        } else {
          sdk.getToken.mockRejectedValueOnce(
            new Error("transient refresh error"),
          );
          const [listener] = Array.from(activeListeners);
          listener("refresh-fail");
          await flush();
          await flush();
        }

        const reqBefore = getRequestCallCount(target, sdk);
        const getTokenBefore = sdk.getToken.mock.calls.length;
        const pausedAndroidReq = createDeferred<"granted" | "denied">();
        const pausedSdkReq = createDeferredPermission();
        if (target === "android-33") {
          permissionsAndroidCheck.mockResolvedValue(true);
          permissionsAndroidRequest.mockReturnValueOnce(
            pausedAndroidReq.promise,
          );
        } else {
          sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
          sdk.requestPermission.mockReturnValueOnce(pausedSdkReq.promise);
        }
        sdk.getToken.mockResolvedValue("v2");

        const fg1 = coordinator.syncSession(session);
        await flush();
        await flush();
        expect(getRequestCallCount(target, sdk) - reqBefore).toBe(1);
        expect(sdk.getToken.mock.calls.length - getTokenBefore).toBe(0);

        const checksBeforeFg2 = getCheckCallCount(target, sdk);
        const fg2 = coordinator.syncSession(session);
        await flush();
        await flush();
        expect(getCheckCallCount(target, sdk)).toBeGreaterThan(checksBeforeFg2);
        expect(getRequestCallCount(target, sdk) - reqBefore).toBe(1);
        expect(sdk.getToken.mock.calls.length - getTokenBefore).toBe(0);

        if (target === "android-33") {
          pausedAndroidReq.resolve("granted");
        } else {
          pausedSdkReq.resolve(AuthorizationStatus.AUTHORIZED);
        }
        await flush();
        await flush();
        deferredV1.resolve(undefined);

        await expect(sync0).resolves.toEqual({ status: "reported" });
        await expect(fg1).resolves.toEqual({ status: "reported" });
        await expect(fg2).resolves.toEqual({ status: "reported" });
        expect(getRequestCallCount(target, sdk) - reqBefore).toBe(1);
        expect(sdk.getToken.mock.calls.length - getTokenBefore).toBe(1);
        expect(activeListeners.size).toBe(1);
        expect(reported.filter((item) => item.token === "v2")).toHaveLength(1);
      }

      // Subcase C: controls (complete v1 before recovery; close/unregister cancels both fg1 and fg2).
      for (const closeMode of [
        "complete-first",
        "signout",
        "dispose",
        "unregister",
      ] as const) {
        const platform = configureTarget(target);
        const sdk = createFakeSdk();
        createTrackedListeners(sdk);
        const deferredV1 = createDeferred<void>();
        const reported: DriverPushTokenReportInput[] = [];
        const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
          reported.push(input);
          if (input.token === "v1") {
            await deferredV1.promise;
          }
        });
        const { registration, coordinator } = createCoordinator({
          platform,
          sdk,
        });
        const session = {
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken,
        };

        sdk.getToken.mockResolvedValue("v1");
        const sync0 = coordinator.syncSession(session);
        await flush();
        await flush();

        if (target === "android-33") {
          permissionsAndroidCheck.mockResolvedValueOnce(false);
        } else {
          sdk.hasPermission.mockResolvedValueOnce(AuthorizationStatus.DENIED);
        }
        await expect(coordinator.syncSession(session)).resolves.toEqual({
          status: "permission_denied",
        });

        if (closeMode === "complete-first") {
          deferredV1.resolve(undefined);
          await expect(sync0).resolves.toEqual({ status: "reported" });
        }

        const reqBefore = getRequestCallCount(target, sdk);
        const getTokenBefore = sdk.getToken.mock.calls.length;
        const pausedAndroidReq = createDeferred<"granted" | "denied">();
        const pausedSdkReq = createDeferredPermission();
        if (target === "android-33") {
          permissionsAndroidCheck.mockResolvedValue(true);
          permissionsAndroidRequest.mockReturnValueOnce(
            pausedAndroidReq.promise,
          );
        } else {
          sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
          sdk.requestPermission.mockReturnValueOnce(pausedSdkReq.promise);
        }
        sdk.getToken.mockResolvedValue("v2");

        const fg1 = coordinator.syncSession(session);
        await flush();
        await flush();
        const fg2 = coordinator.syncSession(session);
        await flush();
        await flush();
        expect(getRequestCallCount(target, sdk) - reqBefore).toBe(1);

        if (closeMode === "complete-first") {
          if (target === "android-33") {
            pausedAndroidReq.resolve("granted");
          } else {
            pausedSdkReq.resolve(AuthorizationStatus.AUTHORIZED);
          }
          await expect(fg1).resolves.toEqual({ status: "reported" });
          await expect(fg2).resolves.toEqual({ status: "reported" });
          expect(getRequestCallCount(target, sdk) - reqBefore).toBe(1);
          expect(sdk.getToken.mock.calls.length - getTokenBefore).toBe(1);
          expect(reported.filter((item) => item.token === "v2")).toHaveLength(
            1,
          );
        } else {
          if (closeMode === "signout") {
            await coordinator.syncSession(null);
          } else if (closeMode === "dispose") {
            await coordinator.dispose();
          } else {
            await registration.unregister();
          }
          if (target === "android-33") {
            pausedAndroidReq.resolve("granted");
          } else {
            pausedSdkReq.resolve(AuthorizationStatus.AUTHORIZED);
          }
          deferredV1.resolve(undefined);
          await expect(fg1).resolves.toEqual({ status: "superseded" });
          await expect(fg2).resolves.toEqual({ status: "superseded" });
          expect(sdk.getToken.mock.calls.length - getTokenBefore).toBe(0);
          expect(reported.filter((item) => item.token === "v2")).toHaveLength(
            0,
          );
        }
      }
    }
  });
});

describe("createDriverPushSessionCoordinator: Codex2 review round-11 regressions (R11-1–R11-3)", () => {
  const createDeferredPermission = () =>
    createDeferred<
      Awaited<ReturnType<DriverPushRegistrationSDK["hasPermission"]>>
    >();

  const createTrackedListeners = (sdk: ReturnType<typeof createFakeSdk>) => {
    const activeListeners = new Set<(token: string) => void>();
    sdk.onTokenRefresh.mockImplementation((_messaging, listener) => {
      activeListeners.add(listener);
      return () => {
        activeListeners.delete(listener);
      };
    });
    return activeListeners;
  };

  const configureTarget = (target: "ios" | "android-32" | "android-33") => {
    vi.clearAllMocks();
    const platform = target === "ios" ? "ios" : "android";
    platformState.Version = target === "android-32" ? 32 : 33;
    permissionsAndroidCheck.mockResolvedValue(true);
    permissionsAndroidRequest.mockResolvedValue("granted");
    return platform;
  };

  const getRequestCallCount = (
    target: "ios" | "android-32" | "android-33",
    sdk: ReturnType<typeof createFakeSdk>,
  ) =>
    target === "android-33"
      ? permissionsAndroidRequest.mock.calls.length
      : sdk.requestPermission.mock.calls.length;

  it("R11-1: prevents a superseded coordinator from rejoining, double-reporting, or deleting the new owner's subscription", async () => {
    for (const target of ["ios", "android-32", "android-33"] as const) {
      // Subcase A: after B takes over, old coordinator A cannot re-enter via switch-c, same-session resync, or new epoch.
      for (const rejoinMode of [
        "switch-c",
        "same-session-resync",
        "same-driver-new-epoch",
      ] as const) {
        const platform = configureTarget(target);
        const sdk = createFakeSdk();
        const activeListeners = createTrackedListeners(sdk);
        const reported: string[] = [];
        const makeReporter = (label: string) =>
          vi.fn(async (input: DriverPushTokenReportInput) => {
            reported.push(`${label}-${input.token}`);
          });
        const { registration, coordinator: coordinatorA } = createCoordinator({
          platform,
          sdk,
        });

        sdk.getToken.mockResolvedValue("v1");
        await expect(
          coordinatorA.syncSession({
            driverId: "driver-a",
            sessionEpoch: 1,
            reportToken: makeReporter("A"),
          }),
        ).resolves.toEqual({ status: "reported" });
        expect(activeListeners.size).toBe(1);

        await registration.unregister();
        expect(activeListeners.size).toBe(0);
        expect(sdk.deleteToken).toHaveBeenCalledTimes(1);

        const coordinatorB = createDriverPushSessionCoordinator({
          registration,
        });
        sdk.getToken.mockResolvedValue("v2");
        await expect(
          coordinatorB.syncSession({
            driverId: "driver-b",
            sessionEpoch: 1,
            reportToken: makeReporter("B"),
          }),
        ).resolves.toEqual({ status: "reported" });
        expect(activeListeners.size).toBe(1);

        const getTokenBefore = sdk.getToken.mock.calls.length;
        const deferredRejoin = createDeferred<string>();
        sdk.getToken.mockReturnValueOnce(deferredRejoin.promise);
        const rejoinPromise =
          rejoinMode === "switch-c"
            ? coordinatorA.syncSession({
                driverId: "driver-c",
                sessionEpoch: 1,
                reportToken: makeReporter("C"),
              })
            : rejoinMode === "same-session-resync"
              ? coordinatorA.syncSession({
                  driverId: "driver-a",
                  sessionEpoch: 1,
                  reportToken: makeReporter("A"),
                })
              : coordinatorA.syncSession({
                  driverId: "driver-a",
                  sessionEpoch: 2,
                  reportToken: makeReporter("A2"),
                });
        await flush();
        if (sdk.getToken.mock.calls.length > getTokenBefore) {
          deferredRejoin.resolve("v2");
        }
        await expect(rejoinPromise).resolves.toEqual({ status: "superseded" });
        expect(sdk.getToken).toHaveBeenCalledTimes(getTokenBefore);
        expect(activeListeners.size).toBe(1);
        expect(reported).toEqual(["A-v1", "B-v2"]);

        sdk.getToken.mockReset();
        sdk.getToken.mockResolvedValue("v3");
        const [listenerB] = Array.from(activeListeners);
        listenerB("v3");
        await flush();
        await flush();
        expect(reported).toEqual(["A-v1", "B-v2", "B-v3"]);

        await coordinatorA.dispose({ unregister: true });
        expect(sdk.deleteToken).toHaveBeenCalledTimes(1);
        expect(activeListeners.size).toBe(1);

        sdk.getToken.mockResolvedValue("v4");
        const [listenerBAfterDispose] = Array.from(activeListeners);
        listenerBAfterDispose("v4");
        await flush();
        await flush();
        expect(reported).toEqual(["A-v1", "B-v2", "B-v3", "B-v4"]);
      }

      // Subcase B: controls — no-takeover resync + normal switch + standalone subscriber coexistence.
      {
        const platform = configureTarget(target);
        const sdk = createFakeSdk();
        const activeListeners = createTrackedListeners(sdk);
        const reported: string[] = [];
        const makeReporter = (label: string) =>
          vi.fn(async (input: DriverPushTokenReportInput) => {
            reported.push(`${label}-${input.token}`);
          });
        const { registration, coordinator: coordinatorA } = createCoordinator({
          platform,
          sdk,
        });

        sdk.getToken.mockResolvedValue("v1");
        await expect(
          coordinatorA.syncSession({
            driverId: "driver-a",
            sessionEpoch: 1,
            reportToken: makeReporter("A"),
          }),
        ).resolves.toEqual({ status: "reported" });

        await registration.unregister();
        expect(sdk.deleteToken).toHaveBeenCalledTimes(1);

        // No takeover: coordinatorA can legitimately resync, receive refresh, switch, and unregister on dispose.
        sdk.getToken.mockResolvedValue("v2");
        await expect(
          coordinatorA.syncSession({
            driverId: "driver-a",
            sessionEpoch: 1,
            reportToken: makeReporter("A"),
          }),
        ).resolves.toEqual({ status: "reported" });
        expect(activeListeners.size).toBe(1);

        sdk.getToken.mockResolvedValue("v3");
        const [listenerA] = Array.from(activeListeners);
        listenerA("v3");
        await flush();
        await flush();
        expect(reported).toEqual(["A-v1", "A-v2", "A-v3"]);

        sdk.getToken.mockResolvedValue("v4");
        await expect(
          coordinatorA.syncSession({
            driverId: "driver-c",
            sessionEpoch: 1,
            reportToken: makeReporter("C"),
          }),
        ).resolves.toEqual({ status: "reported" });
        expect(sdk.deleteToken).toHaveBeenCalledTimes(2);
        expect(reported).toEqual(["A-v1", "A-v2", "A-v3", "C-v4"]);

        await coordinatorA.dispose({ unregister: true });
        expect(sdk.deleteToken).toHaveBeenCalledTimes(3);
        expect(activeListeners.size).toBe(0);
      }

      {
        const platform = configureTarget(target);
        const sdk = createFakeSdk();
        const activeListeners = createTrackedListeners(sdk);
        const standaloneSeen: string[] = [];
        const reported: string[] = [];
        const makeReporter = (label: string) =>
          vi.fn(async (input: DriverPushTokenReportInput) => {
            reported.push(`${label}-${input.token}`);
          });
        const { registration, coordinator: coordinatorA } = createCoordinator({
          platform,
          sdk,
        });

        sdk.getToken.mockResolvedValue("v1");
        await expect(
          coordinatorA.syncSession({
            driverId: "driver-a",
            sessionEpoch: 1,
            reportToken: makeReporter("A"),
          }),
        ).resolves.toEqual({ status: "reported" });
        await registration.unregister();

        const offStandalone = registration.onTokenChanged((token) => {
          standaloneSeen.push(token);
        });
        const coordinatorB = createDriverPushSessionCoordinator({
          registration,
        });
        sdk.getToken.mockResolvedValue("v2");
        await expect(
          coordinatorB.syncSession({
            driverId: "driver-b",
            sessionEpoch: 1,
            reportToken: makeReporter("B"),
          }),
        ).resolves.toEqual({ status: "reported" });

        await expect(
          coordinatorA.syncSession({
            driverId: "driver-c",
            sessionEpoch: 1,
            reportToken: makeReporter("C"),
          }),
        ).resolves.toEqual({ status: "superseded" });
        await coordinatorA.dispose({ unregister: true });
        expect(sdk.deleteToken).toHaveBeenCalledTimes(1);
        expect(activeListeners.size).toBe(1);

        sdk.getToken.mockResolvedValue("v3");
        const [listenerB] = Array.from(activeListeners);
        listenerB("v3");
        await flush();
        await flush();
        expect(reported).toEqual(["A-v1", "B-v2", "B-v3"]);
        expect(standaloneSeen).toEqual(["v3"]);

        sdk.getToken.mockResolvedValue("v4");
        listenerB("v4");
        await flush();
        await flush();
        expect(reported).toEqual(["A-v1", "B-v2", "B-v3", "B-v4"]);
        expect(standaloneSeen).toEqual(["v3", "v4"]);
        offStandalone();
      }
    }
  });

  it("R11-2: isolates synchronous errors from earlier subscribers without dropping coordinator refresh delivery", async () => {
    for (const target of ["ios", "android-32", "android-33"] as const) {
      // Subcase A: throwing standalone subscriber registered before coordinator login, with and without paused fg sync.
      for (const withFg of [true, false]) {
        const platform = configureTarget(target);
        const sdk = createFakeSdk();
        const activeListeners = createTrackedListeners(sdk);
        const standaloneSeen: string[] = [];
        const siblingSeen: string[] = [];
        const reported: DriverPushTokenReportInput[] = [];
        const errors: DriverPushSessionErrorEvent[] = [];
        const { registration, coordinator } = createCoordinator({
          platform,
          sdk,
          onError: (event) => errors.push(event),
        });

        const offThrowing = registration.onTokenChanged((token) => {
          standaloneSeen.push(token);
          throw new Error(`raw-subscriber-secret-${token}`);
        });
        const offSibling = registration.onTokenChanged((token) => {
          siblingSeen.push(token);
        });

        const sessionA = {
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken: vi.fn(async (input: DriverPushTokenReportInput) => {
            reported.push(input);
          }),
        };

        sdk.getToken.mockResolvedValue("v1");
        await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
          status: "reported",
        });
        expect(activeListeners.size).toBe(1);

        const pausedAndroidCheck = createDeferred<boolean>();
        const pausedIosCheck = createDeferredPermission();
        let fgPromise: Promise<{ status: string }> | null = null;
        if (withFg) {
          const checkBefore =
            target === "android-33"
              ? permissionsAndroidCheck.mock.calls.length
              : sdk.hasPermission.mock.calls.length;
          if (target === "android-33") {
            permissionsAndroidCheck.mockReturnValueOnce(
              pausedAndroidCheck.promise,
            );
          } else {
            sdk.hasPermission.mockReturnValueOnce(pausedIosCheck.promise);
          }
          fgPromise = coordinator.syncSession(sessionA);
          await flush();
          if (target === "android-33") {
            expect(permissionsAndroidCheck).toHaveBeenCalledTimes(
              checkBefore + 1,
            );
            permissionsAndroidCheck.mockResolvedValue(true);
          } else {
            expect(sdk.hasPermission).toHaveBeenCalledTimes(checkBefore + 1);
            sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
          }
        }

        sdk.getToken.mockResolvedValue("v2");
        const [listener] = Array.from(activeListeners);
        listener("v2");
        await flush();
        await flush();
        expect(standaloneSeen).toContain("v2");
        expect(siblingSeen).toContain("v2");
        expect(JSON.stringify(errors)).not.toContain("raw-subscriber-secret");

        if (withFg) {
          if (target === "android-33") {
            pausedAndroidCheck.resolve(true);
          } else {
            pausedIosCheck.resolve(AuthorizationStatus.AUTHORIZED);
          }
          await expect(fgPromise).resolves.toEqual({ status: "reported" });
        }

        expect(reported).toEqual([
          { driverId: "driver-a", token: "v1", source: "register" },
          { driverId: "driver-a", token: "v2", source: "refresh" },
        ]);
        await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
          status: "already_reported",
        });
        expect(reported).toHaveLength(2);
        offThrowing();
        offSibling();
      }

      // Subcase B: controls — unsubscribe sibling and unregister during delivery preserve guards.
      {
        const platform = configureTarget(target);
        const sdk = createFakeSdk();
        const activeListeners = createTrackedListeners(sdk);
        const siblingSeen: string[] = [];
        const reported: DriverPushTokenReportInput[] = [];
        const { registration, coordinator } = createCoordinator({
          platform,
          sdk,
        });

        let offSibling: () => void = () => {};
        const offFirst = registration.onTokenChanged(() => {
          offSibling();
        });
        offSibling = registration.onTokenChanged((token) => {
          siblingSeen.push(token);
        });

        sdk.getToken.mockResolvedValue("v1");
        await expect(
          coordinator.syncSession({
            driverId: "driver-a",
            sessionEpoch: 1,
            reportToken: vi.fn(async (input: DriverPushTokenReportInput) => {
              reported.push(input);
            }),
          }),
        ).resolves.toEqual({ status: "reported" });

        sdk.getToken.mockResolvedValue("v2");
        const [listener] = Array.from(activeListeners);
        listener("v2");
        await flush();
        await flush();
        expect(siblingSeen).toEqual([]);
        expect(reported).toEqual([
          { driverId: "driver-a", token: "v1", source: "register" },
          { driverId: "driver-a", token: "v2", source: "refresh" },
        ]);
        offFirst();
      }

      {
        const platform = configureTarget(target);
        const sdk = createFakeSdk();
        const activeListeners = createTrackedListeners(sdk);
        const reported: DriverPushTokenReportInput[] = [];
        const { registration, coordinator } = createCoordinator({
          platform,
          sdk,
        });

        registration.onTokenChanged(() => {
          void registration.unregister();
        });

        sdk.getToken.mockResolvedValue("v1");
        await expect(
          coordinator.syncSession({
            driverId: "driver-a",
            sessionEpoch: 1,
            reportToken: vi.fn(async (input: DriverPushTokenReportInput) => {
              reported.push(input);
            }),
          }),
        ).resolves.toEqual({ status: "reported" });

        sdk.getToken.mockResolvedValue("v2");
        const [listener] = Array.from(activeListeners);
        listener("v2");
        await flush();
        await flush();
        expect(reported).toEqual([
          { driverId: "driver-a", token: "v1", source: "register" },
        ]);
      }
    }
  });

  it("R11-3: coalesces recovery registration started after an earlier foreground sync and cancels all owned register calls on dispose", async () => {
    for (const target of ["ios", "android-32", "android-33"] as const) {
      // Subcase A: fg1 starts before recovery is needed; fg2 starts recovery; fg1 resumes granted without duplicate request/getToken.
      for (const trigger of [
        "refresh-getToken-reject",
        "same-session-permission-denied",
      ] as const) {
        const platform = configureTarget(target);
        const sdk = createFakeSdk();
        const activeListeners = createTrackedListeners(sdk);
        const reported: DriverPushTokenReportInput[] = [];
        const deferredV2 = createDeferred<void>();
        const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
          reported.push(input);
          if (input.token === "v2") {
            await deferredV2.promise;
          }
        });
        const { coordinator } = createCoordinator({ platform, sdk });
        const sessionA = {
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken,
        };

        sdk.getToken.mockResolvedValue("v1");
        await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
          status: "reported",
        });
        expect(activeListeners.size).toBe(1);

        const fg1CheckBefore =
          target === "android-33"
            ? permissionsAndroidCheck.mock.calls.length
            : sdk.hasPermission.mock.calls.length;
        const pausedFg1AndroidCheck = createDeferred<boolean>();
        const pausedFg1IosCheck = createDeferredPermission();
        if (target === "android-33") {
          permissionsAndroidCheck.mockReturnValueOnce(
            pausedFg1AndroidCheck.promise,
          );
        } else {
          sdk.hasPermission.mockReturnValueOnce(pausedFg1IosCheck.promise);
        }
        const fg1 = coordinator.syncSession(sessionA);
        await flush();
        if (target === "android-33") {
          expect(permissionsAndroidCheck).toHaveBeenCalledTimes(
            fg1CheckBefore + 1,
          );
          permissionsAndroidCheck.mockResolvedValue(true);
        } else {
          expect(sdk.hasPermission).toHaveBeenCalledTimes(fg1CheckBefore + 1);
          sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
        }

        sdk.getToken.mockResolvedValue("v2");
        const [listener] = Array.from(activeListeners);
        listener("v2");
        await flush();
        await flush();
        expect(reported.filter((item) => item.token === "v2")).toHaveLength(1);

        if (trigger === "refresh-getToken-reject") {
          sdk.getToken.mockRejectedValueOnce(new Error("transient-get-fail"));
          listener("v3");
          await flush();
          await flush();
          sdk.getToken.mockResolvedValue("v3");
        } else {
          if (target === "android-33") {
            permissionsAndroidCheck.mockResolvedValueOnce(false);
          } else {
            sdk.hasPermission.mockResolvedValueOnce(AuthorizationStatus.DENIED);
          }
          await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
            status: "permission_denied",
          });
          if (target === "android-33") {
            permissionsAndroidCheck.mockResolvedValue(true);
          } else {
            sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
          }
          sdk.getToken.mockResolvedValue("v3");
        }

        const reqBefore = getRequestCallCount(target, sdk);
        const getTokenBeforeRecovery = sdk.getToken.mock.calls.length;
        const pausedAndroidReq = createDeferred<"granted" | "denied">();
        const pausedSdkReq = createDeferredPermission();
        if (target === "android-33") {
          permissionsAndroidRequest.mockReturnValue(pausedAndroidReq.promise);
        } else {
          sdk.requestPermission.mockReturnValue(pausedSdkReq.promise);
        }

        const fg2 = coordinator.syncSession(sessionA);
        await flush();
        await flush();
        expect(getRequestCallCount(target, sdk) - reqBefore).toBe(1);

        if (target === "android-33") {
          pausedFg1AndroidCheck.resolve(true);
        } else {
          pausedFg1IosCheck.resolve(AuthorizationStatus.AUTHORIZED);
        }
        await flush();
        await flush();
        expect(getRequestCallCount(target, sdk) - reqBefore).toBe(1);

        if (target === "android-33") {
          pausedAndroidReq.resolve("granted");
        } else {
          pausedSdkReq.resolve(AuthorizationStatus.AUTHORIZED);
        }
        deferredV2.resolve(undefined);
        await expect(fg1).resolves.toEqual({ status: "reported" });
        await expect(fg2).resolves.toEqual({ status: "reported" });
        expect(sdk.getToken.mock.calls.length - getTokenBeforeRecovery).toBe(1);
        expect(reported.filter((item) => item.token === "v3")).toHaveLength(1);
        expect(activeListeners.size).toBe(1);
      }

      // Subcase B: with an independent onTokenChanged subscriber active, dispose() cancels all owned register calls.
      for (const closeMode of [
        "dispose-with-standalone",
        "dispose-no-standalone",
        "signout",
        "unregister",
      ] as const) {
        const platform = configureTarget(target);
        const sdk = createFakeSdk();
        const activeListeners = createTrackedListeners(sdk);
        const reported: DriverPushTokenReportInput[] = [];
        const deferredV2 = createDeferred<void>();
        const reportToken = vi.fn(async (input: DriverPushTokenReportInput) => {
          reported.push(input);
          if (input.token === "v2") {
            await deferredV2.promise;
          }
        });
        const { registration, coordinator } = createCoordinator({
          platform,
          sdk,
        });
        const offStandalone =
          closeMode === "dispose-with-standalone"
            ? registration.onTokenChanged(() => {})
            : null;
        const sessionA = {
          driverId: "driver-a",
          sessionEpoch: 1,
          reportToken,
        };

        sdk.getToken.mockResolvedValue("v1");
        await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
          status: "reported",
        });

        const pausedFg1AndroidCheck = createDeferred<boolean>();
        const pausedFg1IosCheck = createDeferredPermission();
        if (target === "android-33") {
          permissionsAndroidCheck.mockReturnValueOnce(
            pausedFg1AndroidCheck.promise,
          );
        } else {
          sdk.hasPermission.mockReturnValueOnce(pausedFg1IosCheck.promise);
        }
        const fg1 = coordinator.syncSession(sessionA);
        await flush();
        if (target === "android-33") {
          permissionsAndroidCheck.mockResolvedValue(true);
        } else {
          sdk.hasPermission.mockResolvedValue(AuthorizationStatus.AUTHORIZED);
        }

        sdk.getToken.mockResolvedValue("v2");
        const [listener] = Array.from(activeListeners);
        listener("v2");
        await flush();
        await flush();

        sdk.getToken.mockRejectedValueOnce(new Error("transient-get-fail"));
        listener("v3");
        await flush();
        await flush();
        sdk.getToken.mockResolvedValue("v3");

        const pausedAndroidReq = createDeferred<"granted" | "denied">();
        const pausedSdkReq = createDeferredPermission();
        if (target === "android-33") {
          permissionsAndroidRequest.mockReturnValue(pausedAndroidReq.promise);
        } else {
          sdk.requestPermission.mockReturnValue(pausedSdkReq.promise);
        }
        const fg2 = coordinator.syncSession(sessionA);
        await flush();
        await flush();

        if (target === "android-33") {
          pausedFg1AndroidCheck.resolve(true);
        } else {
          pausedFg1IosCheck.resolve(AuthorizationStatus.AUTHORIZED);
        }
        await flush();
        await flush();

        const getTokenBeforeClose = sdk.getToken.mock.calls.length;
        if (
          closeMode === "dispose-with-standalone" ||
          closeMode === "dispose-no-standalone"
        ) {
          await coordinator.dispose();
        } else if (closeMode === "signout") {
          await coordinator.syncSession(null);
        } else {
          await registration.unregister();
        }

        if (target === "android-33") {
          pausedAndroidReq.resolve("granted");
        } else {
          pausedSdkReq.resolve(AuthorizationStatus.AUTHORIZED);
        }
        deferredV2.resolve(undefined);

        await expect(fg1).resolves.toEqual({ status: "superseded" });
        await expect(fg2).resolves.toEqual({ status: "superseded" });
        expect(sdk.getToken.mock.calls.length - getTokenBeforeClose).toBe(0);
        expect(reported.filter((item) => item.token === "v3")).toHaveLength(0);
        if (closeMode === "dispose-with-standalone") {
          expect(activeListeners.size).toBe(1);
          offStandalone?.();
          expect(activeListeners.size).toBe(0);
        } else {
          expect(activeListeners.size).toBe(0);
        }
      }
    }
  });

  it("R12-1 (onTokenChanged): swallows immediate and deferred Promise rejections from async token subscribers without unhandledRejection, blocking sibling/coordinator delivery, or breaking unsubscribe/generation guards", async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    const makeTokenLeakingApiError = (token: string) =>
      new ApiClientError({
        statusCode: 503,
        code: "INVALID",
        message: "service unavailable",
        retryable: true,
        rawBody: JSON.stringify({ error: { details: { token } } }),
      });
    const waitMacrotask = () =>
      new Promise<void>((resolve) => setImmediate(resolve));

    process.on("unhandledRejection", onUnhandled);
    try {
      for (const target of ["ios", "android-32", "android-33"] as const) {
        // Subcase A: immediate Promise.reject from an earlier async subscriber
        {
          const platform = configureTarget(target);
          const sdk = createFakeSdk();
          const activeListeners = createTrackedListeners(sdk);
          const siblingSeen: string[] = [];
          const reported: DriverPushTokenReportInput[] = [];
          const { registration, coordinator } = createCoordinator({
            platform,
            sdk,
          });
          const sessionA = {
            driverId: "driver-a",
            sessionEpoch: 1,
            reportToken: vi.fn(async (input: DriverPushTokenReportInput) => {
              reported.push(input);
            }),
          };

          const offAsync = registration.onTokenChanged((token) =>
            Promise.reject(makeTokenLeakingApiError(token)),
          );
          const offSibling = registration.onTokenChanged((token) => {
            siblingSeen.push(token);
          });

          sdk.getToken.mockResolvedValue("v1");
          await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
            status: "reported",
          });

          sdk.getToken.mockResolvedValue("synth-r12-v2-imm");
          const [listener] = Array.from(activeListeners);
          listener("synth-r12-v2-imm");
          await flush();
          await flush();
          await waitMacrotask();

          expect(unhandledRejections).toEqual([]);
          expect(siblingSeen).toEqual(["synth-r12-v2-imm"]);
          expect(reported).toEqual([
            { driverId: "driver-a", token: "v1", source: "register" },
            {
              driverId: "driver-a",
              token: "synth-r12-v2-imm",
              source: "refresh",
            },
          ]);
          await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
            status: "already_reported",
          });
          offAsync();
          offSibling();
        }

        // Subcase B: deferred rejection after sibling/coordinator delivery, off(), and signout
        {
          const platform = configureTarget(target);
          const sdk = createFakeSdk();
          const activeListeners = createTrackedListeners(sdk);
          const siblingSeen: string[] = [];
          const reported: DriverPushTokenReportInput[] = [];
          const deferred = createDeferred<void>();
          const { registration, coordinator } = createCoordinator({
            platform,
            sdk,
          });
          const sessionA = {
            driverId: "driver-a",
            sessionEpoch: 1,
            reportToken: vi.fn(async (input: DriverPushTokenReportInput) => {
              reported.push(input);
            }),
          };

          const offDeferred = registration.onTokenChanged((token) =>
            deferred.promise.then(() => {
              throw makeTokenLeakingApiError(token);
            }),
          );
          const offSibling = registration.onTokenChanged((token) => {
            siblingSeen.push(token);
          });

          sdk.getToken.mockResolvedValue("v1");
          await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
            status: "reported",
          });

          sdk.getToken.mockResolvedValue("synth-r12-v2-def");
          const [listener] = Array.from(activeListeners);
          listener("synth-r12-v2-def");
          await flush();
          await flush();

          // Non-blocking delivery must already have completed before deferred settles.
          expect(siblingSeen).toEqual(["synth-r12-v2-def"]);
          expect(reported).toEqual([
            { driverId: "driver-a", token: "v1", source: "register" },
            {
              driverId: "driver-a",
              token: "synth-r12-v2-def",
              source: "refresh",
            },
          ]);

          offDeferred();
          offSibling();
          await expect(coordinator.syncSession(null)).resolves.toEqual({
            status: "signed_out",
          });

          deferred.resolve(undefined);
          await flush();
          await waitMacrotask();

          expect(unhandledRejections).toEqual([]);
        }

        // Subcase C1: controls — sync throw and self-caught async rejection do not block delivery
        {
          const platform = configureTarget(target);
          const sdk = createFakeSdk();
          const activeListeners = createTrackedListeners(sdk);
          const siblingSeen: string[] = [];
          const reported: DriverPushTokenReportInput[] = [];
          const { registration, coordinator } = createCoordinator({
            platform,
            sdk,
          });
          const sessionA = {
            driverId: "driver-a",
            sessionEpoch: 1,
            reportToken: vi.fn(async (input: DriverPushTokenReportInput) => {
              reported.push(input);
            }),
          };

          const offSyncThrow = registration.onTokenChanged((token) => {
            throw makeTokenLeakingApiError(token);
          });
          const offSelfCaught = registration.onTokenChanged((token) =>
            Promise.reject(makeTokenLeakingApiError(token)).catch(
              () => undefined,
            ),
          );
          const offSibling = registration.onTokenChanged((token) => {
            siblingSeen.push(token);
          });

          sdk.getToken.mockResolvedValue("v1");
          await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
            status: "reported",
          });

          sdk.getToken.mockResolvedValue("synth-r12-v2-ctrl");
          const [listener] = Array.from(activeListeners);
          listener("synth-r12-v2-ctrl");
          await flush();
          await flush();
          await waitMacrotask();

          expect(unhandledRejections).toEqual([]);
          expect(siblingSeen).toEqual(["synth-r12-v2-ctrl"]);
          expect(reported).toEqual([
            { driverId: "driver-a", token: "v1", source: "register" },
            {
              driverId: "driver-a",
              token: "synth-r12-v2-ctrl",
              source: "refresh",
            },
          ]);
          offSyncThrow();
          offSelfCaught();
          offSibling();
        }

        // Subcase C2: async subscriber unsubscribes sibling synchronously before returning rejected Promise
        {
          const platform = configureTarget(target);
          const sdk = createFakeSdk();
          const activeListeners = createTrackedListeners(sdk);
          const siblingSeen: string[] = [];
          const reported: DriverPushTokenReportInput[] = [];
          const { registration, coordinator } = createCoordinator({
            platform,
            sdk,
          });

          let offSibling: () => void = () => {};
          const offFirst = registration.onTokenChanged((token) => {
            offSibling();
            return Promise.reject(makeTokenLeakingApiError(token));
          });
          offSibling = registration.onTokenChanged((token) => {
            siblingSeen.push(token);
          });

          sdk.getToken.mockResolvedValue("v1");
          await expect(
            coordinator.syncSession({
              driverId: "driver-a",
              sessionEpoch: 1,
              reportToken: vi.fn(async (input: DriverPushTokenReportInput) => {
                reported.push(input);
              }),
            }),
          ).resolves.toEqual({ status: "reported" });

          sdk.getToken.mockResolvedValue("synth-r12-v2-unsub");
          const [listener] = Array.from(activeListeners);
          listener("synth-r12-v2-unsub");
          await flush();
          await flush();
          await waitMacrotask();

          expect(unhandledRejections).toEqual([]);
          expect(siblingSeen).toEqual([]);
          expect(reported).toEqual([
            { driverId: "driver-a", token: "v1", source: "register" },
            {
              driverId: "driver-a",
              token: "synth-r12-v2-unsub",
              source: "refresh",
            },
          ]);
          offFirst();
        }

        // Subcase C3: async subscriber calls registration.unregister() synchronously before returning rejected Promise
        {
          const platform = configureTarget(target);
          const sdk = createFakeSdk();
          const activeListeners = createTrackedListeners(sdk);
          const reported: DriverPushTokenReportInput[] = [];
          const { registration, coordinator } = createCoordinator({
            platform,
            sdk,
          });

          registration.onTokenChanged((token) => {
            void registration.unregister();
            return Promise.reject(makeTokenLeakingApiError(token));
          });

          sdk.getToken.mockResolvedValue("v1");
          await expect(
            coordinator.syncSession({
              driverId: "driver-a",
              sessionEpoch: 1,
              reportToken: vi.fn(async (input: DriverPushTokenReportInput) => {
                reported.push(input);
              }),
            }),
          ).resolves.toEqual({ status: "reported" });

          sdk.getToken.mockResolvedValue("synth-r12-v2-unreg");
          const [listener] = Array.from(activeListeners);
          listener("synth-r12-v2-unreg");
          await flush();
          await flush();
          await waitMacrotask();

          expect(unhandledRejections).toEqual([]);
          expect(reported).toEqual([
            { driverId: "driver-a", token: "v1", source: "register" },
          ]);
        }
      }
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("R12-1 (onError): swallows immediate and deferred Promise rejections from async onError observers on initial and refresh failures without unhandledRejection, token leakage, or broken retry/dedup", async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    const makeTokenLeakingApiError = (token: string) =>
      new ApiClientError({
        statusCode: 503,
        code: "INVALID",
        message: "service unavailable",
        retryable: true,
        rawBody: JSON.stringify({ error: { details: { token } } }),
      });
    const waitMacrotask = () =>
      new Promise<void>((resolve) => setImmediate(resolve));

    process.on("unhandledRejection", onUnhandled);
    try {
      for (const target of ["ios", "android-32", "android-33"] as const) {
        // Subcase A: immediate rejecting onError on initial registration & refresh failures + retry + dedup
        {
          const platform = configureTarget(target);
          const sdk = createFakeSdk();
          const activeListeners = createTrackedListeners(sdk);
          const errors: DriverPushSessionErrorEvent[] = [];
          const initToken = "synth-r12-init-v1";
          const refreshToken = "synth-r12-ref-v2";
          let failOnceFor: string | null = initToken;
          let activeErrorToken = initToken;
          const reportToken = vi.fn(
            async (input: DriverPushTokenReportInput) => {
              if (failOnceFor === input.token) {
                failOnceFor = null;
                throw makeTokenLeakingApiError(input.token);
              }
            },
          );
          const { coordinator } = createCoordinator({
            platform,
            sdk,
            onError: (event) => {
              errors.push(event);
              return Promise.reject(makeTokenLeakingApiError(activeErrorToken));
            },
          });
          const sessionA = {
            driverId: "driver-a",
            sessionEpoch: 1,
            reportToken,
          };

          sdk.getToken.mockResolvedValue(initToken);
          await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
            status: "report_failed",
            message: "Driver push token reporting failed",
          });
          await flush();
          await waitMacrotask();

          expect(unhandledRejections).toEqual([]);
          expect(errors[0]).toEqual({
            driverId: "driver-a",
            source: "register",
            message: "Driver push token reporting failed",
            statusCode: 503,
          });
          expect(JSON.stringify(errors[0])).not.toContain(initToken);

          await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
            status: "reported",
          });
          await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
            status: "already_reported",
          });

          failOnceFor = refreshToken;
          activeErrorToken = refreshToken;
          sdk.getToken.mockResolvedValue(refreshToken);
          const [listener] = Array.from(activeListeners);
          listener(refreshToken);
          await flush();
          await flush();
          await waitMacrotask();

          expect(unhandledRejections).toEqual([]);
          expect(errors[1]).toEqual({
            driverId: "driver-a",
            source: "refresh",
            message: "Driver push token reporting failed",
            statusCode: 503,
          });
          expect(JSON.stringify(errors[1])).not.toContain(refreshToken);

          await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
            status: "reported",
          });
          await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
            status: "already_reported",
          });
          await expect(coordinator.syncSession(null)).resolves.toEqual({
            status: "signed_out",
          });
        }

        // Subcase B: deferred rejecting onError settling after report_failed, retries, and signout
        {
          const platform = configureTarget(target);
          const sdk = createFakeSdk();
          const activeListeners = createTrackedListeners(sdk);
          const errors: DriverPushSessionErrorEvent[] = [];
          const initToken = "synth-r12-def-init-v1";
          const refreshToken = "synth-r12-def-ref-v2";
          const deferredInit = createDeferred<void>();
          const deferredRefresh = createDeferred<void>();
          let failOnceFor: string | null = initToken;
          const reportToken = vi.fn(
            async (input: DriverPushTokenReportInput) => {
              if (failOnceFor === input.token) {
                failOnceFor = null;
                throw makeTokenLeakingApiError(input.token);
              }
            },
          );
          const { coordinator } = createCoordinator({
            platform,
            sdk,
            onError: (event) => {
              errors.push(event);
              if (event.source === "register") {
                return deferredInit.promise.then(() => {
                  throw makeTokenLeakingApiError(initToken);
                });
              }
              return deferredRefresh.promise.then(() => {
                throw makeTokenLeakingApiError(refreshToken);
              });
            },
          });
          const sessionA = {
            driverId: "driver-a",
            sessionEpoch: 1,
            reportToken,
          };

          sdk.getToken.mockResolvedValue(initToken);
          await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
            status: "report_failed",
            message: "Driver push token reporting failed",
          });
          await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
            status: "reported",
          });

          failOnceFor = refreshToken;
          sdk.getToken.mockResolvedValue(refreshToken);
          const [listener] = Array.from(activeListeners);
          listener(refreshToken);
          await flush();
          await flush();

          await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
            status: "reported",
          });
          await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
            status: "already_reported",
          });
          await expect(coordinator.syncSession(null)).resolves.toEqual({
            status: "signed_out",
          });

          deferredInit.resolve(undefined);
          deferredRefresh.resolve(undefined);
          await flush();
          await waitMacrotask();

          expect(unhandledRejections).toEqual([]);
          expect(errors).toHaveLength(2);
          expect(JSON.stringify(errors)).not.toContain(initToken);
          expect(JSON.stringify(errors)).not.toContain(refreshToken);
        }

        // Subcase C: controls — no onError and sync-throwing onError
        for (const mode of ["none", "sync-throw"] as const) {
          const platform = configureTarget(target);
          const sdk = createFakeSdk();
          const initToken = `synth-r12-ctrl-${mode}`;
          let failOnce = true;
          const reportToken = vi.fn(
            async (input: DriverPushTokenReportInput) => {
              if (failOnce) {
                failOnce = false;
                throw makeTokenLeakingApiError(input.token);
              }
            },
          );
          const { coordinator } = createCoordinator({
            platform,
            sdk,
            ...(mode === "sync-throw"
              ? {
                  onError: () => {
                    throw makeTokenLeakingApiError(initToken);
                  },
                }
              : {}),
          });
          const sessionA = {
            driverId: "driver-a",
            sessionEpoch: 1,
            reportToken,
          };

          sdk.getToken.mockResolvedValue(initToken);
          await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
            status: "report_failed",
            message: "Driver push token reporting failed",
          });
          await waitMacrotask();
          expect(unhandledRejections).toEqual([]);
          await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
            status: "reported",
          });
          await expect(coordinator.syncSession(sessionA)).resolves.toEqual({
            status: "already_reported",
          });
        }
      }
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
