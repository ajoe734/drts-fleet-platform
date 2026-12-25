import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DriverDeviceProvisioningSession } from "@drts/contracts";

// Only native modules and the network are replaced. The app root, identity
// bootstrap, API client, push coordinator and app config are the real ones.
const native = vi.hoisted(() => ({
  store: new Map<string, string>(),
  constants: { expoConfig: null as unknown },
  platform: { OS: "android" as string, Version: 34 as number },
  appStateListeners: new Set<(state: string) => void>(),
  permission: { granted: true },
  requestPermission: vi.fn(),
  tokenRefreshListeners: new Set<() => void>(),
  token: "",
  checkLocationPermission: vi.fn(),
  getToken: vi.fn(),
  deleteToken: vi.fn(),
  onTokenRefresh: vi.fn(),
  router: {
    canDismiss: () => false,
    dismissAll: vi.fn(),
    replace: vi.fn(),
    push: vi.fn(),
  },
}));

vi.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: (_type: string, listener: (state: string) => void) => {
      native.appStateListeners.add(listener);
      return { remove: () => native.appStateListeners.delete(listener) };
    },
  },
  Platform: Object.assign(native.platform, {
    select: (values: Record<string, unknown>) => values.default,
  }),
  PermissionsAndroid: {
    PERMISSIONS: { POST_NOTIFICATIONS: "POST_NOTIFICATIONS" },
    RESULTS: { GRANTED: "granted", DENIED: "denied" },
    check: async () => native.permission.granted,
    request: native.requestPermission,
  },
  KeyboardAvoidingView: "KeyboardAvoidingView",
  Pressable: "Pressable",
  StyleSheet: { create: <T>(styles: T) => styles },
  Text: "Text",
  View: "View",
}));

vi.mock("@react-native-firebase/messaging", () => {
  return {
    AuthorizationStatus: {
      NOT_DETERMINED: -1,
      DENIED: 0,
      AUTHORIZED: 1,
      PROVISIONAL: 2,
      EPHEMERAL: 3,
    },
    getMessaging: () => ({}),
    getToken: native.getToken,
    deleteToken: native.deleteToken,
    onTokenRefresh: native.onTokenRefresh,
    hasPermission: async () => (native.permission.granted ? 1 : 0),
    requestPermission: async () => (native.permission.granted ? 1 : 0),
    isDeviceRegisteredForRemoteMessages: () => true,
    registerDeviceForRemoteMessages: async () => undefined,
    getInitialNotification: async () => null,
    onNotificationOpenedApp: () => () => undefined,
    onMessage: () => () => undefined,
  };
});

vi.mock("expo-constants", () => ({ default: native.constants }));
vi.mock("expo-secure-store", () => ({
  getItemAsync: async (key: string) => native.store.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    native.store.set(key, value);
  },
  deleteItemAsync: async (key: string) => {
    native.store.delete(key);
  },
}));
vi.mock("expo-location", () => ({
  Accuracy: { Balanced: 3, High: 4 },
  getForegroundPermissionsAsync: native.checkLocationPermission,
  requestForegroundPermissionsAsync: async () => ({ granted: false }),
  getBackgroundPermissionsAsync: async () => ({ granted: false }),
  hasStartedLocationUpdatesAsync: async () => false,
  stopLocationUpdatesAsync: async () => undefined,
}));
vi.mock("expo-task-manager", () => ({
  isTaskDefined: () => true,
  defineTask: vi.fn(),
}));
vi.mock("expo-sqlite", () => ({
  openDatabaseAsync: async () => ({
    execAsync: async () => undefined,
    runAsync: async () => ({ changes: 0 }),
    getAllAsync: async () => [],
    getFirstAsync: async () => null,
    withTransactionAsync: async (run: () => Promise<void>) => run(),
  }),
}));
vi.mock("react-native-reanimated", () => ({}));
vi.mock("@expo/vector-icons", () => ({ Ionicons: "Ionicons" }));
vi.mock("react-native-safe-area-context", async () => ({
  SafeAreaInsetsContext: (await import("react")).createContext(null),
  useSafeAreaInsets: () => ({ bottom: 0, top: 0, left: 0, right: 0 }),
}));
vi.mock("expo-status-bar", () => ({ StatusBar: "StatusBar" }));
vi.mock("@react-navigation/native", () => ({
  ThemeProvider: (props: { children?: React.ReactNode }) => props.children,
}));
vi.mock("expo-router", () => ({
  Tabs: Object.assign(() => null, { Screen: "TabScreen" }),
  useRouter: () => native.router,
  useSegments: () => ["index"],
}));

import driverAppConfig from "../../app.config";
import RootLayout from "../../app/_layout";
import {
  clearDriverProvisioning,
  getDriverId,
  isDriverIdentityProvisioned,
  registerDriverDevice,
} from "../../lib/api-client";

const PUSH_PATH = "/api/driver/profile/push-devices";
const SESSION_KEY = "drts.driver.session";
const REVALIDATE_MS = 10 * 60 * 1000;
const TOKEN_A = "synthetic-push-token-a";
const TOKEN_B = "synthetic-push-token-b";
const APP_ID = "com.cctechsupport.drts.driver";

type PushRequest = { authorization: string; body: Record<string, string> };

let pushRequests: PushRequest[];
let taskRequests: number;
let respondToPush: (request: PushRequest) => Response | Promise<Response>;
let nextRegisteredSession: DriverDeviceProvisioningSession;
let nextRefreshedSession: DriverDeviceProvisioningSession | null;
let root: ReactTestRenderer | null = null;
let directory: string;
let logs: ReturnType<typeof vi.spyOn>[];

function session(name: "a" | "b"): DriverDeviceProvisioningSession {
  return {
    accessToken: `access-${name}`,
    refreshToken: `refresh-${name}`,
    tokenType: "Bearer",
    expiresIn: "900",
    refreshExpiresIn: "2592000",
    driverId: `drv-${name}`,
    deviceId: "device-shared",
    bindingId: `binding-${name}`,
    issuedAt: "2026-12-22T00:00:00.000Z",
    identity: {
      actorType: "driver_user",
      actorId: `drv-${name}`,
      tenantId: null,
      realm: "driver",
      authMode: "jwt_bearer",
      roleFamilies: ["driver"],
      roles: ["driver"],
      scopes: ["driver:read", "driver:write"],
      supportedExecutionModes: ["supervisor_managed_execution"],
    },
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function settle() {
  await act(async () => {
    for (let n = 0; n < 20; n += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });
}

async function mountApp() {
  act(() => {
    root = create(React.createElement(RootLayout));
  });
  await settle();
}

async function returnToForeground() {
  for (const listener of native.appStateListeners) listener("active");
  await settle();
}

async function rotateToken(token: string) {
  native.token = token;
  for (const listener of native.tokenRefreshListeners) listener();
  await settle();
}

function signedInAs(name: "a" | "b") {
  native.store.set(SESSION_KEY, JSON.stringify(session(name)));
}

function loggedText() {
  return JSON.stringify(
    logs.flatMap((spy) =>
      spy.mock.calls
        .flat()
        .map((value: unknown) =>
          value instanceof Error ? value.stack : value,
        ),
    ),
  );
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  vi.clearAllMocks();
  await clearDriverProvisioning();
  native.store.clear();
  native.appStateListeners.clear();
  native.tokenRefreshListeners.clear();
  native.platform.OS = "android";
  native.platform.Version = 34;
  native.permission.granted = true;
  native.checkLocationPermission.mockResolvedValue({ granted: false });
  native.token = TOKEN_A;
  native.requestPermission.mockImplementation(async () =>
    native.permission.granted ? "granted" : "denied",
  );
  native.getToken.mockImplementation(async () => native.token);
  native.deleteToken.mockResolvedValue(undefined);
  native.onTokenRefresh.mockImplementation(
    (_messaging: unknown, listener: () => void) => {
      native.tokenRefreshListeners.add(listener);
      return () => native.tokenRefreshListeners.delete(listener);
    },
  );

  directory = mkdtempSync(join(tmpdir(), "driver-push-bootstrap-"));
  const services = join(directory, "google-services.json");
  writeFileSync(
    services,
    JSON.stringify({
      project_info: { project_id: "synthetic", project_number: "1" },
      client: [
        {
          client_info: {
            mobilesdk_app_id: "synthetic",
            android_client_info: { package_name: APP_ID },
          },
          api_key: [{ current_key: "synthetic" }],
        },
      ],
    }),
  );
  vi.stubEnv("DRIVER_GOOGLE_SERVICES_ANDROID_FILE", services);
  vi.stubEnv("DRIVER_GOOGLE_SERVICES_IOS_FILE", "");
  native.constants.expoConfig = driverAppConfig();

  pushRequests = [];
  taskRequests = 0;
  respondToPush = () => json(201, { data: {} });
  nextRegisteredSession = session("b");
  nextRefreshedSession = null;
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith(PUSH_PATH)) {
      const request = {
        authorization: new Headers(init?.headers).get("authorization") ?? "",
        body: JSON.parse(String(init?.body)) as Record<string, string>,
      };
      expect(init?.method).toBe("POST");
      pushRequests.push(request);
      return respondToPush(request);
    }
    if (url.endsWith("/api/auth/driver/device/register")) {
      return json(201, { data: nextRegisteredSession });
    }
    if (url.endsWith("/api/auth/driver/device/refresh")) {
      return nextRefreshedSession
        ? json(200, { data: nextRefreshedSession })
        : json(401, { error: { code: "DRIVER_DEVICE_REFRESH_INVALID" } });
    }
    if (url.endsWith("/api/driver/tasks")) {
      taskRequests += 1;
      return json(200, {
        data: [{ taskId: "task-1", driverId: "drv-a", status: "on_trip" }],
      });
    }
    return json(200, { data: [] });
  });
  logs = (["log", "info", "warn", "error"] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(() => undefined),
  );
});

afterEach(async () => {
  act(() => root?.unmount());
  root = null;
  await settle();
  rmSync(directory, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("app root push registration", () => {
  it("reports the signed-in driver's token once with the fields the API accepts", async () => {
    signedInAs("a");
    await mountApp();

    expect(pushRequests).toEqual([
      {
        authorization: "Bearer access-a",
        body: {
          platform: "android",
          provider: "fcm_v1",
          token: TOKEN_A,
          appId: APP_ID,
          appVersion: "0.1.0",
          deviceId: "device-shared",
          bindingId: "binding-a",
        },
      },
    ]);

    await returnToForeground();
    await act(async () => {
      vi.advanceTimersByTime(REVALIDATE_MS);
    });
    await settle();

    expect(taskRequests).toBe(3);
    expect(pushRequests).toHaveLength(1);
    expect(native.onTokenRefresh).toHaveBeenCalledTimes(1);
    expect(native.requestPermission).toHaveBeenCalledTimes(1);
  });

  it("reports a rotated token for the same session", async () => {
    signedInAs("a");
    await mountApp();
    await rotateToken(TOKEN_B);

    expect(pushRequests.map((request) => request.body.token)).toEqual([
      TOKEN_A,
      TOKEN_B,
    ]);
  });

  it("uses the iOS bundle identifier and flag on iOS", async () => {
    native.platform.OS = "ios";
    const config = driverAppConfig();
    native.constants.expoConfig = {
      ...config,
      extra: {
        ...config.extra,
        driverNativeNotifications: {
          iosConfigured: true,
          androidConfigured: false,
        },
      },
    };
    signedInAs("a");
    await mountApp();

    expect(pushRequests).toHaveLength(1);
    expect(pushRequests[0]?.body).toMatchObject({
      platform: "ios",
      appId: config.ios?.bundleIdentifier,
    });
  });

  it("registers right after sign-in, without waiting for the next foreground", async () => {
    await mountApp();
    expect(native.getToken).not.toHaveBeenCalled();
    expect(pushRequests).toEqual([]);

    await registerDriverDevice("012345", "0912345678");
    await settle();

    expect(pushRequests).toHaveLength(1);
    expect(pushRequests[0]).toMatchObject({
      authorization: "Bearer access-b",
      body: { bindingId: "binding-b", token: TOKEN_A },
    });
  });

  it("stops the old session at sign-out and reports only the next driver", async () => {
    signedInAs("a");
    await mountApp();

    await clearDriverProvisioning();
    await settle();
    expect(native.deleteToken).toHaveBeenCalledTimes(1);
    await rotateToken(TOKEN_B);
    expect(pushRequests).toHaveLength(1);

    await registerDriverDevice("012345", "0912345678");
    await settle();
    expect(pushRequests).toHaveLength(2);
    expect(pushRequests[1]).toMatchObject({
      authorization: "Bearer access-b",
      body: { bindingId: "binding-b", token: TOKEN_B },
    });
  });

  it("reports again when the same driver signs in to a new session", async () => {
    signedInAs("a");
    await mountApp();

    nextRegisteredSession = { ...session("a"), bindingId: "binding-a2" };
    await registerDriverDevice("012345", "0912345678");
    await settle();

    expect(pushRequests.map((request) => request.body.bindingId)).toEqual([
      "binding-a",
      "binding-a2",
    ]);
  });

  it("does not resend the old driver's token through the next driver's session", async () => {
    let rejectOldReport: (response: Response) => void = () => {};
    respondToPush = ({ authorization }) =>
      authorization === "Bearer access-a"
        ? new Promise((resolve) => {
            rejectOldReport = resolve;
          })
        : json(201, { data: {} });
    signedInAs("a");
    await mountApp();
    expect(pushRequests).toHaveLength(1);

    await clearDriverProvisioning();
    native.token = TOKEN_B;
    await registerDriverDevice("012345", "0912345678");
    await settle();
    nextRefreshedSession = session("b");
    rejectOldReport(json(401, { error: { code: "UNAUTHORIZED" } }));
    await settle();

    expect(
      pushRequests.map(({ authorization, body }) => [
        authorization,
        body.bindingId,
        body.token,
      ]),
    ).toEqual([
      ["Bearer access-a", "binding-a", TOKEN_A],
      ["Bearer access-b", "binding-b", TOKEN_B],
    ]);
  });

  it("keeps one registration when the access token is refreshed", async () => {
    nextRefreshedSession = { ...session("a"), accessToken: "access-a-new" };
    respondToPush = ({ authorization }) =>
      authorization === "Bearer access-a"
        ? json(401, { error: { code: "UNAUTHORIZED" } })
        : json(201, { data: {} });
    signedInAs("a");
    await mountApp();
    await returnToForeground();

    expect(pushRequests.map((request) => request.authorization)).toEqual([
      "Bearer access-a",
      "Bearer access-a-new",
    ]);
    expect(native.onTokenRefresh).toHaveBeenCalledTimes(1);
  });

  it("stops reporting after the app root unmounts", async () => {
    signedInAs("a");
    await mountApp();
    act(() => root?.unmount());
    root = null;
    await settle();

    expect(native.tokenRefreshListeners.size).toBe(0);
    await registerDriverDevice("012345", "0912345678");
    await settle();
    expect(pushRequests).toHaveLength(1);
  });
});

describe("app root without working push", () => {
  async function expectAppUnaffected() {
    signedInAs("a");
    await mountApp();
    await returnToForeground();

    // Location heartbeat still starts for the active trip on every sync.
    expect(taskRequests).toBe(2);
    expect(native.checkLocationPermission).toHaveBeenCalledTimes(2);
    expect(pushRequests).toEqual([]);
    expect(native.getToken).not.toHaveBeenCalled();
    expect(isDriverIdentityProvisioned()).toBe(true);
    expect(getDriverId()).toBe("drv-a");
    expect(native.router.replace).not.toHaveBeenCalled();
    expect(native.store.has(SESSION_KEY)).toBe(true);
  }

  it("stays off when the build has no native push configuration", async () => {
    vi.stubEnv("DRIVER_GOOGLE_SERVICES_ANDROID_FILE", "");
    native.constants.expoConfig = driverAppConfig();
    await expectAppUnaffected();
    expect(native.requestPermission).not.toHaveBeenCalled();
  });

  it("stays off on web", async () => {
    native.platform.OS = "web";
    await expectAppUnaffected();
    expect(native.requestPermission).not.toHaveBeenCalled();
  });

  it("stays off when the app config cannot be read", async () => {
    native.constants.expoConfig = null;
    await expectAppUnaffected();
  });

  it("continues when notification permission is denied", async () => {
    native.permission.granted = false;
    await expectAppUnaffected();
    expect(native.requestPermission).toHaveBeenCalledTimes(1);
  });

  it("logs a failed report without the token and retries on foreground", async () => {
    respondToPush = ({ body }) =>
      json(500, { error: { code: "X", message: `bad ${body.token}` } });
    signedInAs("a");
    await mountApp();
    expect(pushRequests).toHaveLength(1);
    expect(loggedText()).toContain("Driver push token reporting failed");
    expect(loggedText()).not.toContain(TOKEN_A);
    expect(isDriverIdentityProvisioned()).toBe(true);

    respondToPush = () => json(201, { data: {} });
    await returnToForeground();
    await returnToForeground();
    expect(pushRequests).toHaveLength(2);
  });
});
