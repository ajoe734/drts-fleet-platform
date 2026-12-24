import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import React from "react";
import { act, create } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DriverDeviceProvisioningSession } from "@drts/contracts";

type TestRoot = { toJSON(): unknown; unmount(): void };
type RemoteMessage = { messageId?: string; data?: unknown };

// Only native modules and the network are replaced. The app root, identity
// bootstrap, API client, push setup, app config and trip screen are real.
const native = vi.hoisted(() => {
  (globalThis as { __DEV__?: boolean }).__DEV__ = false;
  return {
    firebaseLoaded: false,
    store: new Map<string, string>(),
    constants: { expoConfig: null as unknown },
    platform: { OS: "android" as string, Version: 34 as number },
    openedListeners: new Set<(message: unknown) => void>(),
    getInitialNotification: vi.fn(),
    onNotificationOpenedApp: vi.fn(),
    routeParams: {} as Record<string, string>,
    router: {
      canDismiss: () => false,
      dismissAll: vi.fn(),
      replace: vi.fn(),
      push: vi.fn(),
      back: vi.fn(),
    },
  };
});

vi.mock("react-native", () => ({
  ...Object.fromEntries(
    [
      "ActivityIndicator",
      "Image",
      "KeyboardAvoidingView",
      "Modal",
      "Pressable",
      "SafeAreaView",
      "ScrollView",
      "Switch",
      "Text",
      "TextInput",
      "TouchableOpacity",
      "View",
    ].map((name) => [name, name]),
  ),
  Alert: { alert: vi.fn() },
  AppState: {
    currentState: "active",
    addEventListener: () => ({ remove: () => undefined }),
  },
  Linking: { canOpenURL: async () => true, openURL: vi.fn() },
  NativeModules: {},
  PanResponder: { create: () => ({ panHandlers: {} }) },
  PermissionsAndroid: {
    PERMISSIONS: { POST_NOTIFICATIONS: "POST_NOTIFICATIONS" },
    RESULTS: { GRANTED: "granted", DENIED: "denied" },
    check: async () => true,
    request: async () => "granted",
  },
  Platform: Object.assign(native.platform, {
    select: (values: Record<string, unknown>) => values.default,
  }),
  StyleSheet: { create: <T,>(styles: T) => styles, absoluteFillObject: {} },
  TurboModuleRegistry: { get: () => null },
  UIManager: { hasViewManagerConfig: () => false },
  Vibration: { vibrate: vi.fn() },
}));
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
vi.mock("expo-image-picker", () => ({}));
vi.mock("expo-linking", () => ({ openURL: vi.fn() }));
vi.mock("expo-location", () => ({
  Accuracy: { Balanced: 3, High: 4 },
  getForegroundPermissionsAsync: async () => ({ granted: false }),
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
vi.mock("react-native-maps", () => ({
  default: "MapView",
  Marker: "Marker",
  PROVIDER_GOOGLE: "google",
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
  Redirect: "Redirect",
  Tabs: Object.assign(() => null, { Screen: "TabScreen" }),
  useFocusEffect: () => undefined,
  useLocalSearchParams: () => native.routeParams,
  useRouter: () => native.router,
  useSegments: () => ["index"],
}));

import driverAppConfig from "../../app.config";

/** Loads the app the way a new process does, with no state from earlier runs. */
async function loadApp() {
  vi.resetModules();
  native.firebaseLoaded = false;
  // Registered per load, so the flag tells whether this app loaded Firebase.
  vi.doMock("@react-native-firebase/messaging", () => {
    native.firebaseLoaded = true;
    return {
      AuthorizationStatus: { NOT_DETERMINED: -1, DENIED: 0, AUTHORIZED: 1 },
      getMessaging: () => ({}),
      getToken: async () => "synthetic-push-token",
      deleteToken: async () => undefined,
      onTokenRefresh: () => () => undefined,
      hasPermission: async () => 1,
      requestPermission: async () => 1,
      isDeviceRegisteredForRemoteMessages: () => true,
      registerDeviceForRemoteMessages: async () => undefined,
      getInitialNotification: native.getInitialNotification,
      onNotificationOpenedApp: native.onNotificationOpenedApp,
      onMessage: () => () => undefined,
    };
  });
  const [layout, trip, api] = await Promise.all([
    import("../../app/_layout"),
    import("../../app/trip"),
    import("../../lib/api-client"),
  ]);
  return { RootLayout: layout.default, TripScreen: trip.default, ...api };
}

const SESSION_KEY = "drts.driver.session";
const APP_ID = "com.cctechsupport.drts.driver";

let app: Awaited<ReturnType<typeof loadApp>>;
let requests: { method: string; path: string }[];
let respondToTasks: () => Response | Promise<Response>;
let messageCount = 0;
let roots: TestRoot[] = [];
let directory: string;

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

function task(taskId: string) {
  return {
    taskId,
    orderId: `order-of-${taskId}`,
    dispatchJobId: `job-of-${taskId}`,
    assignmentId: `assignment-of-${taskId}`,
    driverId: "drv-a",
    vehicleId: "vehicle-1",
    sourcePlatform: null,
    routeProvided: false,
    waypoints: [],
    status: "pending_acceptance",
    acceptedAt: null,
    departedAt: null,
    arrivedPickupAt: null,
    startedAt: null,
    completedAt: null,
    actualDistanceKm: null,
    actualDurationSec: null,
    fare: null,
    proof: null,
  };
}

const tasks = () => json(200, { data: [task("task-0"), task("task-1")] });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function settle() {
  await act(async () => {
    for (let n = 0; n < 20; n += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });
}

async function mount(element: React.ReactElement) {
  let root!: TestRoot;
  act(() => {
    root = create(element) as TestRoot;
  });
  roots.push(root);
  await settle();
  return root;
}

const mountApp = () => mount(<app.RootLayout />);

function signedInAs(name: "a" | "b") {
  native.store.set(SESSION_KEY, JSON.stringify(session(name)));
}

/** The `data` block FcmDriverPushProvider sends for each event. */
const PUSH_DATA = {
  instruction: {
    event_id: "evt:1",
    resource_type: "driver_task",
    resource_id: "task-1",
    instruction_id: "inst:proof_required:task-1",
    event: "driver.ops_instruction.proof_required.v1",
    kind: "proof_required",
    severity: "critical",
    effective_at: "2026-12-24T08:00:00.000Z",
    expires_at: "2026-12-24T08:15:00.000Z",
    platform_code: "grab",
    task_id: "task-1",
    order_id: "order-1",
  },
  platformInstruction: {
    event_id: "evt:2",
    resource_type: "driver_platform_presence",
    resource_id: "grab",
    instruction_id: "inst:reauth:grab",
    event: "driver.ops_instruction.reauth_required.v1",
    kind: "reauth_required",
    severity: "warning",
    effective_at: "2026-12-24T08:00:00.000Z",
    expires_at: "2026-12-24T08:15:00.000Z",
    platform_code: "grab",
  },
  generalInstruction: {
    event_id: "evt:3",
    resource_type: "driver_ops_instruction",
    resource_id: "inst:contact",
    instruction_id: "inst:contact",
    event: "driver.ops_instruction.contact_ops.v1",
    kind: "contact_ops",
    severity: "critical",
    effective_at: "2026-12-24T08:00:00.000Z",
    expires_at: "2026-12-24T08:15:00.000Z",
  },
  taskOffer: {
    event_id: "evt:4",
    resource_type: "driver_task",
    resource_id: "task-1",
    instruction_id: "task_offer:assignment-1",
    event: "driver.task.offered.v1",
    kind: "task_offered",
    severity: "critical",
    effective_at: "2026-12-24T08:00:00.000Z",
    expires_at: "2026-12-24T08:15:00.000Z",
    task_id: "task-1",
    order_id: "order-1",
  },
  sosAcknowledged: {
    event_id: "evt:5",
    resource_type: "driver_sos_event",
    resource_id: "sos-1",
    instruction_id: "sos_ack:sos-1",
    event: "driver.sos.acknowledged.v1",
    kind: "sos_acknowledged",
    severity: "critical",
    effective_at: "2026-12-24T08:00:00.000Z",
    expires_at: "2026-12-24T08:15:00.000Z",
  },
};

const TRIP = { pathname: "/trip", params: { taskId: "task-1" } };

function message(data: unknown): RemoteMessage {
  messageCount += 1;
  return { messageId: `message-${messageCount}`, data };
}

/** The app is in the background when the driver taps `opened`. */
async function tap(opened: unknown) {
  for (const listener of native.openedListeners) listener(opened);
  await settle();
}

/** The app is not running; tapping `opened` starts it. */
function launchedBy(opened: unknown) {
  native.getInitialNotification.mockResolvedValueOnce(opened);
}

const opened = () => native.router.push.mock.calls.map(([href]) => href);

function useAppConfig(android: string, ios = "") {
  vi.stubEnv("DRIVER_GOOGLE_SERVICES_ANDROID_FILE", android);
  vi.stubEnv("DRIVER_GOOGLE_SERVICES_IOS_FILE", ios);
  native.constants.expoConfig = driverAppConfig();
}

beforeEach(async () => {
  vi.clearAllMocks();
  native.store.clear();
  native.openedListeners.clear();
  native.platform.OS = "android";
  native.routeParams = {};
  native.router.push.mockImplementation(() => undefined);
  native.getInitialNotification.mockReset().mockResolvedValue(null);
  native.onNotificationOpenedApp.mockImplementation(
    (_messaging: unknown, listener: (message: unknown) => void) => {
      native.openedListeners.add(listener);
      return () => native.openedListeners.delete(listener);
    },
  );

  directory = mkdtempSync(join(tmpdir(), "driver-push-open-"));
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
  useAppConfig(services);
  app = await loadApp();

  requests = [];
  respondToTasks = tasks;
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    requests.push({ method: init?.method ?? "GET", path: pathname });
    if (pathname === "/api/auth/driver/device/register") {
      return json(201, { data: session("b") });
    }
    if (pathname === "/api/auth/driver/device/refresh") {
      return json(401, { error: { code: "DRIVER_DEVICE_REFRESH_INVALID" } });
    }
    if (pathname === "/api/driver/tasks") {
      return respondToTasks();
    }
    if (pathname === "/api/driver/tasks/task-1/order") {
      return json(200, {
        data: {
          orderId: "order-of-task-1",
          pickup: { address: "Pickup 1" },
          dropoff: { address: "Dropoff 1" },
          proofRequirements: {
            minPhotoCount: 0,
            signoffRequired: false,
            expenseProofRequired: false,
          },
        },
      });
    }
    return json(200, { data: [] });
  });
  for (const level of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined);
  }
});

afterEach(async () => {
  act(() => roots.forEach((root) => root.unmount()));
  roots = [];
  await settle();
  rmSync(directory, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("a build without native push", () => {
  it.each([
    ["has no Firebase files", () => useAppConfig("")],
    ["runs on web", () => void (native.platform.OS = "web")],
    [
      "cannot read its app config",
      () => void (native.constants.expoConfig = null),
    ],
  ])("never loads Firebase when it %s", async (_case, arrange) => {
    arrange();
    signedInAs("a");
    await mountApp();

    expect(native.firebaseLoaded).toBe(false);
    expect(native.getInitialNotification).not.toHaveBeenCalled();
    expect(native.onNotificationOpenedApp).not.toHaveBeenCalled();
    expect(app.isDriverIdentityProvisioned()).toBe(true);
  });
});

describe("tapping a driver push", () => {
  const routes = [
    ["an instruction for a task", PUSH_DATA.instruction, TRIP],
    [
      "an instruction for a platform",
      PUSH_DATA.platformInstruction,
      "/platform-presence",
    ],
    ["any other instruction", PUSH_DATA.generalInstruction, "/"],
    ["a task offer", PUSH_DATA.taskOffer, "/jobs"],
    ["an SOS acknowledgment", PUSH_DATA.sosAcknowledged, "/sos"],
  ] as const;

  it.each(routes)("opens the screen for %s", async (_name, data, href) => {
    signedInAs("a");
    await mountApp();
    expect(native.firebaseLoaded).toBe(true);
    expect(opened()).toEqual([]);

    await tap(message(data));
    expect(opened()).toEqual([href]);
  });

  it.each(routes)(
    "opens the screen for %s that started the app",
    async (_name, data, href) => {
      signedInAs("a");
      launchedBy(message(data));
      await mountApp();
      expect(opened()).toEqual([href]);
    },
  );

  it("shows the task of an instruction without acting on it", async () => {
    signedInAs("a");
    await mountApp();
    requests = [];
    await tap(message(PUSH_DATA.instruction));

    native.routeParams = opened()[0].params;
    const trip = await mount(<app.TripScreen />);

    const screen = JSON.stringify(trip.toJSON());
    expect(screen).toContain('"driver-trip-task-task-1"');
    expect(screen).not.toContain('"driver-trip-task-task-0"');
    expect(requests.filter(({ method }) => method !== "GET")).toEqual([]);
  });

  it("opens a notification once when both native paths deliver it", async () => {
    // iOS reports the launching tap as an event and as the initial notification.
    const launch = message(PUSH_DATA.taskOffer);
    signedInAs("a");
    launchedBy(launch);
    const root = await mountApp();
    await tap(launch);
    expect(opened()).toEqual(["/jobs"]);

    // Android keeps the last tap and hands it out again to a recreated activity.
    act(() => root.unmount());
    launchedBy(launch);
    await mountApp();
    expect(opened()).toEqual(["/jobs"]);

    // A later notification about the same event is a new tap.
    await tap(message(PUSH_DATA.taskOffer));
    expect(opened()).toEqual(["/jobs", "/jobs"]);
  });

  it("recognizes a repeated notification that has no message id", async () => {
    const unnamed = {
      data: { ...PUSH_DATA.sosAcknowledged, event_id: "evt:unnamed" },
    };
    signedInAs("a");
    await mountApp();
    await tap(unnamed);
    await tap(unnamed);
    expect(opened()).toEqual(["/sos"]);
  });
});

describe("tapping a driver push before the driver is known", () => {
  it("waits for the first identity sync", async () => {
    const pendingTasks = deferred<Response>();
    respondToTasks = () => pendingTasks.promise;
    signedInAs("a");
    launchedBy(message(PUSH_DATA.instruction));
    await mountApp();
    await tap(message(PUSH_DATA.taskOffer));
    expect(opened()).toEqual([]);

    pendingTasks.resolve(tasks());
    await settle();
    // Two taps before the app was ready: only the latest one opens.
    expect(opened()).toEqual(["/jobs"]);
  });

  it("opens the screen when the first sync finishes offline", async () => {
    respondToTasks = () => Promise.reject(new TypeError("Network failed"));
    signedInAs("a");
    launchedBy(message(PUSH_DATA.instruction));
    await mountApp();
    expect(opened()).toEqual([TRIP]);
  });

  it("drops the tap when nobody is signed in and leaves sign-in alone", async () => {
    launchedBy(message(PUSH_DATA.instruction));
    await mountApp();
    await tap(message(PUSH_DATA.taskOffer));
    expect(native.router.replace.mock.calls).toEqual([["/onboarding"]]);

    await app.registerDriverDevice("012345", "0912345678");
    await settle();
    expect(app.getDriverId()).toBe("drv-b");
    expect(opened()).toEqual([]);

    await tap(message(PUSH_DATA.taskOffer));
    expect(opened()).toEqual(["/jobs"]);
  });

  it("drops the tap when the first sync ends the session", async () => {
    respondToTasks = () => json(401, { error: { code: "UNAUTHORIZED" } });
    signedInAs("a");
    launchedBy(message(PUSH_DATA.instruction));
    await mountApp();

    expect(app.isDriverIdentityProvisioned()).toBe(false);
    expect(native.router.replace).toHaveBeenCalledWith("/onboarding");
    expect(opened()).toEqual([]);
  });
});

describe("tapping a driver push and then changing driver", () => {
  async function changeDriver() {
    await app.clearDriverProvisioning();
    await app.registerDriverDevice("012345", "0912345678");
    await settle();
    expect(app.getDriverId()).toBe("drv-b");
  }

  it.each(["launching", "background"])(
    "drops a waiting %s tap",
    async (source) => {
      const firstTasks = deferred<Response>();
      respondToTasks = () => firstTasks.promise;
      signedInAs("a");
      const instruction = message(PUSH_DATA.instruction);
      if (source === "launching") launchedBy(instruction);
      await mountApp();
      if (source === "background") await tap(instruction);

      await changeDriver();
      firstTasks.resolve(tasks());
      await settle();
      expect(opened()).toEqual([]);

      await tap(message(PUSH_DATA.sosAcknowledged));
      expect(opened()).toEqual(["/sos"]);
    },
  );

  it("drops a launching tap that native reports only after the change", async () => {
    const launch = deferred<RemoteMessage>();
    native.getInitialNotification.mockReturnValueOnce(launch.promise);
    signedInAs("a");
    await mountApp();

    await changeDriver();
    launch.resolve(message(PUSH_DATA.instruction));
    await settle();
    expect(opened()).toEqual([]);
  });

  it("drops a waiting tap after signing out", async () => {
    const firstTasks = deferred<Response>();
    respondToTasks = () => firstTasks.promise;
    signedInAs("a");
    launchedBy(message(PUSH_DATA.instruction));
    await mountApp();

    await app.clearDriverProvisioning();
    firstTasks.resolve(tasks());
    await settle();
    expect(opened()).toEqual([]);
  });
});

describe("a push the app cannot use", () => {
  const { instruction, taskOffer, sosAcknowledged } = PUSH_DATA;
  const without = (data: Record<string, string>, field: string) =>
    Object.fromEntries(Object.entries(data).filter(([key]) => key !== field));

  const unusable: [string, unknown][] = [
    ["no data", undefined],
    ["null data", null],
    ["text data", "driver.task.offered.v1"],
    ["empty data", {}],
    ["an unknown event", { ...taskOffer, event: "driver.task.offered.v2" }],
    [
      "an instruction kind that is never pushed",
      {
        ...instruction,
        event: "driver.ops_instruction.sync_failed.v1",
        kind: "sync_failed",
      },
    ],
    ["an event of another kind", { ...taskOffer, kind: "sos_acknowledged" }],
    ["an instruction of another kind", { ...instruction, kind: "lost_race" }],
    ["a structured event", { ...taskOffer, event: { name: "x" } }],
    ["a blank task id", { ...instruction, task_id: " " }],
    ["a structured task id", { ...instruction, task_id: { id: "task-1" } }],
    ["a task id that is a path", { ...instruction, task_id: "../profile" }],
    [
      "a numeric platform",
      { ...PUSH_DATA.platformInstruction, platform_code: 1 },
    ],
    ["an offer without its task", without(taskOffer, "task_id")],
    ...Object.keys(sosAcknowledged).map((field): [string, unknown] => [
      `no ${field}`,
      without(sosAcknowledged, field),
    ]),
  ];

  it.each(unusable)(
    "stays on the current screen for %s",
    async (_name, data) => {
      signedInAs("a");
      launchedBy(message(data));
      await mountApp();
      await tap(message(data));
      expect(opened()).toEqual([]);
      expect(native.router.replace).not.toHaveBeenCalled();

      await tap(message(taskOffer));
      expect(opened()).toEqual(["/jobs"]);
    },
  );
});

describe("notification handling that fails", () => {
  it.each([
    [
      "reading the launching notification",
      () =>
        native.getInitialNotification.mockRejectedValueOnce(
          new Error("native"),
        ),
    ],
    [
      "subscribing to taps",
      () =>
        native.onNotificationOpenedApp.mockImplementationOnce(() => {
          throw new Error("native");
        }),
    ],
    [
      "navigating",
      () => {
        launchedBy(message(PUSH_DATA.instruction));
        native.router.push.mockImplementationOnce(() => {
          throw new Error("not mounted");
        });
      },
    ],
  ])("leaves the app signed in after %s fails", async (_name, arrange) => {
    arrange();
    signedInAs("a");
    await mountApp();

    expect(app.isDriverIdentityProvisioned()).toBe(true);
    expect(requests.map(({ path }) => path)).toContain(
      "/api/driver/profile/push-devices",
    );
    expect(native.router.replace).not.toHaveBeenCalled();
  });

  it("stops listening when the app root unmounts", async () => {
    const launch = deferred<RemoteMessage>();
    native.getInitialNotification.mockReturnValueOnce(launch.promise);
    signedInAs("a");
    const root = await mountApp();
    expect(native.openedListeners.size).toBe(1);

    act(() => root.unmount());
    launch.resolve(message(PUSH_DATA.instruction));
    await settle();
    expect(native.openedListeners.size).toBe(0);
    expect(opened()).toEqual([]);
  });
});
