import { beforeEach, describe, expect, it, vi } from "vitest";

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

    expect(sdk.getToken).toHaveBeenCalledTimes(1);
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
    expect(sdk.onTokenRefresh).not.toHaveBeenCalled();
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
    expect(first).toEqual({ status: "report_failed", message: "network down" });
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
