import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import React from "react";
import { act, create } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DriverDeviceProvisioningSession } from "@drts/contracts";

type TestNode = {
  type: unknown;
  props: Record<string, any>;
  find(match: (node: TestNode) => boolean): TestNode;
  findAll(match: (node: TestNode) => boolean): TestNode[];
};
type TestRoot = { root: TestNode; toJSON(): unknown; unmount(): void };

// Only native modules and the network are replaced. The app root, identity
// bootstrap, API client, push setup, notice and app config are the real ones.
const native = vi.hoisted(() => {
  (globalThis as { __DEV__?: boolean }).__DEV__ = false;
  return {
    firebase: "available" as "available" | "missing",
    firebaseLoaded: false,
    store: new Map<string, string>(),
    readStore: vi.fn(),
    constants: { expoConfig: null as unknown },
    platform: { OS: "android" as string, Version: 34 as number },
    messageListeners: new Set<(message: unknown) => void>(),
    openedListeners: new Set<(message: unknown) => void>(),
    onMessage: vi.fn(),
    checkLocationPermission: vi.fn(),
    screenMounts: 0,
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
    ["KeyboardAvoidingView", "Pressable", "Text", "View"].map((name) => [
      name,
      name,
    ]),
  ),
  AppState: {
    currentState: "active",
    addEventListener: () => ({ remove: () => undefined }),
  },
  PermissionsAndroid: {
    PERMISSIONS: { POST_NOTIFICATIONS: "POST_NOTIFICATIONS" },
    RESULTS: { GRANTED: "granted", DENIED: "denied" },
    check: async () => true,
    request: async () => "granted",
  },
  Platform: Object.assign(native.platform, {
    select: (values: Record<string, unknown>) => values.default,
  }),
  StyleSheet: { create: <T,>(styles: T) => styles },
}));
vi.mock("expo-constants", () => ({ default: native.constants }));
vi.mock("expo-secure-store", () => ({
  getItemAsync: native.readStore,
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
vi.mock("react-native-safe-area-context", async () => {
  const { createContext, useContext } = await import("react");
  const SafeAreaInsetsContext = createContext({
    top: 47,
    bottom: 34,
    left: 0,
    right: 0,
  });
  return {
    SafeAreaInsetsContext,
    useSafeAreaInsets: () => useContext(SafeAreaInsetsContext),
  };
});
vi.mock("expo-status-bar", () => ({ StatusBar: "StatusBar" }));
vi.mock("@react-navigation/native", () => ({
  ThemeProvider: (props: { children?: React.ReactNode }) => props.children,
}));
vi.mock("expo-router", async () => {
  const react = await import("react");
  const { useSafeAreaInsets } = await import("react-native-safe-area-context");
  /** Stands for the current screen: every screen keeps clear of the insets. */
  function CurrentScreen() {
    const insets = useSafeAreaInsets();
    react.useEffect(() => {
      native.screenMounts += 1;
    }, []);
    return react.createElement("CurrentScreen", { insets });
  }
  return {
    Tabs: Object.assign(CurrentScreen, { Screen: "TabScreen" }),
    useRouter: () => native.router,
    useSegments: () => ["index"],
  };
});

import driverAppConfig from "../../app.config";

/** Loads the app the way a new process does, with no state from earlier runs. */
async function loadApp() {
  vi.resetModules();
  native.firebaseLoaded = false;
  vi.doMock("@react-native-firebase/messaging", () => {
    native.firebaseLoaded = true;
    if (native.firebase === "missing") {
      throw new Error("RNFBMessagingModule is not linked");
    }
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
      getInitialNotification: async () => null,
      onNotificationOpenedApp: (
        _messaging: unknown,
        listener: (message: unknown) => void,
      ) => {
        native.openedListeners.add(listener);
        return () => native.openedListeners.delete(listener);
      },
      onMessage: native.onMessage,
    };
  });
  const [layout, api] = await Promise.all([
    import("../../app/_layout"),
    import("../../lib/api-client"),
  ]);
  return { RootLayout: layout.default, ...api };
}

const SESSION_KEY = "drts.driver.session";
const APP_ID = "com.cctechsupport.drts.driver";
const PUSH_DEVICES_PATH = "/api/driver/profile/push-devices";
const VIEW = "查看詳情";
const CLOSE = "關閉";
const NOTHING: string[] = [];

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
    issuedAt: "2026-12-24T00:00:00.000Z",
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

function startMounting() {
  let root!: TestRoot;
  act(() => {
    root = create(<app.RootLayout />) as unknown as TestRoot;
  });
  return root;
}

async function mountApp() {
  const root = startMounting();
  roots.push(root);
  await settle();
  return root;
}

function signedInAs(name: "a" | "b") {
  native.store.set(SESSION_KEY, JSON.stringify(session(name)));
}

const INSTRUCTION_COPY = {
  critical: {
    title: "緊急營運指示",
    body: "系統已發出緊急營運指示，請立即開啟司機 App 確認",
  },
  warning: {
    title: "重要營運指示",
    body: "您有待處理的營運指示，請開啟司機 App 確認",
  },
  info: {
    title: "即時任務狀態更新",
    body: "您的任務狀態已更新，請開啟司機 App 確認",
  },
};

const minutesFromNow = (minutes: number) =>
  new Date(Date.now() + minutes * 60_000).toISOString();

type Push = {
  messageId?: string;
  notification?: unknown;
  data?: Record<string, unknown>;
};

/** What Firebase delivers for a message built by FcmDriverPushProvider. */
function push(
  notification: { title: string; body: string },
  data: Record<string, string>,
) {
  messageCount += 1;
  return {
    messageId: `message-${messageCount}`,
    notification,
    data: {
      event_id: `evt:${messageCount}`,
      effective_at: minutesFromNow(-1),
      expires_at: minutesFromNow(5),
      ...data,
    },
  };
}

const instruction = (
  severity: "critical" | "warning" | "info" = "critical",
  data: Record<string, string> = {},
) =>
  push(INSTRUCTION_COPY[severity], {
    resource_type: "driver_task",
    resource_id: "task-1",
    instruction_id: "inst:lost_race:task-1",
    event: "driver.ops_instruction.lost_race.v1",
    kind: "lost_race",
    severity,
    platform_code: "grab",
    task_id: "task-1",
    order_id: "order-1",
    ...data,
  });

const platformInstruction = () =>
  push(INSTRUCTION_COPY.warning, {
    resource_type: "driver_platform_presence",
    resource_id: "grab",
    instruction_id: "inst:reauth:grab",
    event: "driver.ops_instruction.reauth_required.v1",
    kind: "reauth_required",
    severity: "warning",
    platform_code: "grab",
  });

const generalInstruction = () =>
  push(INSTRUCTION_COPY.critical, {
    resource_type: "driver_ops_instruction",
    resource_id: "inst:contact",
    instruction_id: "inst:contact",
    event: "driver.ops_instruction.contact_ops.v1",
    kind: "contact_ops",
    severity: "critical",
  });

const taskOffer = () =>
  push(
    { title: "新任務通知", body: "您有一筆新任務待接單，請開啟司機 App 確認" },
    {
      resource_type: "driver_task",
      resource_id: "task-1",
      instruction_id: "task_offer:assignment-1",
      event: "driver.task.offered.v1",
      kind: "task_offered",
      severity: "critical",
      task_id: "task-1",
      order_id: "order-1",
    },
  );

const sosAcknowledged = () =>
  push(
    {
      title: "值班人員已認領 SOS",
      body: "值班人員已認領您的 SOS 通報，請開啟司機 App 查看最新狀態",
    },
    {
      resource_type: "driver_sos_event",
      resource_id: "sos-1",
      instruction_id: "sos_ack:sos-1",
      event: "driver.sos.acknowledged.v1",
      kind: "sos_acknowledged",
      severity: "critical",
    },
  );

/** Firebase delivers `message` while the app is on screen. */
function receive(message: unknown) {
  act(() => {
    for (const listener of native.messageListeners) listener(message);
  });
}

/** The driver taps the system notification of `message`. */
async function tap(message: unknown) {
  for (const listener of native.openedListeners) listener(message);
  await settle();
}

/** All text the app root shows besides the current screen. */
function shown(root: TestRoot): string[] {
  return root.root
    .findAll((node) => node.type === "Text")
    .map((node) => String(node.props.children));
}

const noticeOf = ({ notification }: { notification: unknown }) => {
  const { title, body } = notification as { title: string; body: string };
  return [title, body, VIEW, CLOSE];
};

function button(root: TestRoot, label: string) {
  return root.root.find(
    (node) =>
      node.type === "Pressable" &&
      node.findAll((child) => child.props.children === label).length > 0,
  );
}

function press(root: TestRoot, label: string) {
  act(() => button(root, label).props.onPress());
}

const opened = () => native.router.push.mock.calls.map(([href]) => href);

function useAppConfig(android: string) {
  vi.stubEnv("DRIVER_GOOGLE_SERVICES_ANDROID_FILE", android);
  vi.stubEnv("DRIVER_GOOGLE_SERVICES_IOS_FILE", "");
  native.constants.expoConfig = driverAppConfig();
}

beforeEach(async () => {
  vi.clearAllMocks();
  native.firebase = "available";
  native.store.clear();
  native.messageListeners.clear();
  native.openedListeners.clear();
  native.screenMounts = 0;
  native.platform.OS = "android";
  native.router.push.mockImplementation(() => undefined);
  native.checkLocationPermission.mockImplementation(async () => ({
    granted: false,
  }));
  native.readStore.mockImplementation(
    async (key: string) => native.store.get(key) ?? null,
  );
  native.onMessage.mockImplementation(
    (_messaging: unknown, listener: (message: unknown) => void) => {
      native.messageListeners.add(listener);
      return () => native.messageListeners.delete(listener);
    },
  );

  directory = mkdtempSync(join(tmpdir(), "driver-push-foreground-"));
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
  respondToTasks = () => json(200, { data: [] });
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
    return json(200, { data: [] });
  });
  for (const level of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined);
  }
});

afterEach(async () => {
  vi.useRealTimers();
  act(() => roots.forEach((root) => root.unmount()));
  roots = [];
  await settle();
  rmSync(directory, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function changeDriver() {
  await act(async () => {
    await app.clearDriverProvisioning();
    await app.registerDriverDevice("012345", "0912345678");
  });
  await settle();
  expect(app.getDriverId()).toBe("drv-b");
}

const pushes = [
  ["an instruction for a task", instruction],
  ["an instruction for a platform", platformInstruction],
  ["any other instruction", generalInstruction],
  ["a task offer", taskOffer],
  ["an SOS acknowledgment", sosAcknowledged],
] as const;

describe("a driver push while the app is on screen", () => {
  it.each(pushes)("shows %s once", async (_name, build) => {
    signedInAs("a");
    const root = await mountApp();
    expect(shown(root)).toEqual(NOTHING);

    const message = build();
    receive(message);
    expect(shown(root)).toEqual(noticeOf(message));

    // The server sends the same event again as another Firebase message.
    receive({ ...message, messageId: "resent-while-open" });
    press(root, CLOSE);
    expect(shown(root)).toEqual(NOTHING);
    receive({ ...message, messageId: "resent-after-closing" });
    expect(shown(root)).toEqual(NOTHING);
  });

  it.each(pushes)(
    "opens the same screen for %s as its system notification",
    async (_name, build) => {
      signedInAs("a");
      const root = await mountApp();
      await tap(build());
      receive(build());
      expect(opened()).toHaveLength(1);

      press(root, VIEW);
      expect(opened()).toHaveLength(2);
      expect(opened()[1]).toEqual(opened()[0]);
      expect(shown(root)).toEqual(NOTHING);
    },
  );

  it.each(pushes)("does nothing else with %s", async (_name, build) => {
    signedInAs("a");
    const root = await mountApp();
    requests = [];

    receive(build());
    await settle();
    expect(opened()).toEqual([]);
    press(root, CLOSE);
    await settle();
    expect(opened()).toEqual([]);
    expect(native.router.replace).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  it("never shows task, order or platform identifiers", async () => {
    signedInAs("a");
    const root = await mountApp();
    const message = instruction();
    receive(message);
    expect(shown(root)).toEqual(noticeOf(message));
    expect(JSON.stringify(root.toJSON())).not.toMatch(
      /task-1|order-1|grab|inst:|evt:/,
    );
  });

  it("opens one screen when the driver presses twice", async () => {
    signedInAs("a");
    const root = await mountApp();
    receive(taskOffer());
    const { onPress } = button(root, VIEW).props;
    act(() => {
      onPress();
      onPress();
    });
    expect(opened()).toEqual(["/jobs"]);
  });

  it.each([
    ["critical", "danger"],
    ["warning", "warn"],
    ["info", "info"],
  ] as const)("shows a %s one in the %s color", async (severity, color) => {
    const { driverCanvasTheme } =
      await import("../../components/canvas-primitives");
    signedInAs("a");
    const root = await mountApp();
    const message = instruction(severity);
    receive(message);
    const title = root.root.find(
      ({ type, props }) =>
        type === "Text" && props.children === noticeOf(message)[0],
    );
    expect(Object.assign({}, ...title.props.style).color).toBe(
      driverCanvasTheme[color],
    );
  });

  it("moves the current screen down without reloading it", async () => {
    const screen = (root: TestRoot) =>
      root.root.find((node) => node.type === "CurrentScreen").props.insets.top;
    signedInAs("a");
    const root = await mountApp();
    expect(screen(root)).toBe(47);

    receive(taskOffer());
    // The notice keeps clear of the status bar, so the screen must not again.
    const notice = root.root.find(
      ({ props }) => props.testID === "driver-push-foreground-notice",
    );
    expect(notice.props.accessibilityRole).toBe("alert");
    expect(Object.assign({}, ...notice.props.style).paddingTop).toBe(47);
    expect(screen(root)).toBe(0);

    press(root, CLOSE);
    expect(screen(root)).toBe(47);
    expect(native.screenMounts).toBe(1);
  });

  it.each([
    ["ios", true],
    ["android", false],
  ])("clears the keyboard for a moved screen on %s: %s", async (os, clears) => {
    const clearsKeyboard = (root: TestRoot) =>
      root.root.find((node) => node.type === "KeyboardAvoidingView").props
        .enabled;
    native.platform.OS = os;
    const config = driverAppConfig();
    native.constants.expoConfig = {
      ...config,
      extra: {
        ...config.extra,
        driverNativeNotifications: {
          iosConfigured: true,
          androidConfigured: true,
        },
      },
    };
    signedInAs("a");
    const root = await mountApp();
    // Until the screen moves, each screen handles the keyboard itself.
    expect(clearsKeyboard(root)).toBe(false);
    receive(taskOffer());
    expect(clearsKeyboard(root)).toBe(clears);
    press(root, CLOSE);
    expect(clearsKeyboard(root)).toBe(false);
  });
});

describe("several driver pushes at once", () => {
  it.each(["warning", "info"] as const)(
    "keeps the critical one on screen when a %s one arrives",
    async (severity) => {
      signedInAs("a");
      const root = await mountApp();
      const critical = sosAcknowledged();
      const lower = instruction(severity);
      receive(critical);
      receive(lower);
      expect(shown(root)).toEqual(noticeOf(critical));

      press(root, CLOSE);
      expect(shown(root)).toEqual(noticeOf(lower));
      press(root, CLOSE);
      expect(shown(root)).toEqual(NOTHING);
    },
  );

  it("shows a more severe or newer one first and then returns", async () => {
    signedInAs("a");
    const root = await mountApp();
    const [warning, critical, newest] = [
      platformInstruction(),
      sosAcknowledged(),
      taskOffer(),
    ];
    receive(warning);
    receive(critical);
    expect(shown(root)).toEqual(noticeOf(critical));
    receive(newest);
    expect(shown(root)).toEqual(noticeOf(newest));

    press(root, VIEW);
    expect(opened()).toEqual(["/jobs"]);
    expect(shown(root)).toEqual(noticeOf(critical));
    press(root, CLOSE);
    expect(shown(root)).toEqual(noticeOf(warning));
  });
});

describe("a driver push that expires", () => {
  it("disappears at its expiry and gives way to the next one", async () => {
    signedInAs("a");
    const root = await mountApp();
    vi.useFakeTimers();
    const offer = taskOffer();
    offer.data.expires_at = new Date(Date.now() + 30_000).toISOString();
    const warning = instruction("warning");
    receive(warning);
    receive(offer);
    expect(vi.getTimerCount()).toBe(1);

    act(() => void vi.advanceTimersByTime(29_999));
    expect(shown(root)).toEqual(noticeOf(offer));
    act(() => void vi.advanceTimersByTime(1));
    expect(shown(root)).toEqual(noticeOf(warning));
    act(() => void vi.advanceTimersByTime(5 * 60_000));
    expect(shown(root)).toEqual(NOTHING);
    expect(opened()).toEqual([]);
  });

  it("leaves no timer behind when the app root unmounts", async () => {
    signedInAs("a");
    const root = await mountApp();
    vi.useFakeTimers();
    receive(taskOffer());
    act(() => root.unmount());
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("a driver push the app cannot use", () => {
  const without = (message: Push, field: string): Push => ({
    ...message,
    data: Object.fromEntries(
      Object.entries(message.data ?? {}).filter(([key]) => key !== field),
    ),
  });
  const changed = (message: Push, data: Record<string, unknown>): Push => ({
    ...message,
    data: { ...message.data, ...data },
  });

  const unusable: [string, () => unknown][] = [
    ["no message", () => undefined],
    ["a null message", () => null],
    ["no data", () => ({ ...taskOffer(), data: undefined })],
    ["text data", () => ({ ...taskOffer(), data: "driver.task.offered.v1" })],
    ["no notification", () => ({ ...taskOffer(), notification: undefined })],
    ["a null notification", () => ({ ...taskOffer(), notification: null })],
    ["no title", () => ({ ...taskOffer(), notification: { body: "內文" } })],
    [
      "a blank body",
      () => ({ ...taskOffer(), notification: { title: "標題", body: " " } }),
    ],
    [
      "a structured title",
      () => ({ ...taskOffer(), notification: { title: {}, body: "內文" } }),
    ],
    [
      "an unknown kind",
      () =>
        changed(instruction(), {
          kind: "surge",
          event: "driver.ops_instruction.surge.v1",
        }),
    ],
    [
      "an event of another kind",
      () => changed(taskOffer(), { kind: "sos_acknowledged" }),
    ],
    [
      "an unknown severity",
      () => changed(instruction(), { severity: "constructor" }),
    ],
    ["an offer without its task", () => without(taskOffer(), "task_id")],
    [
      "an expiry that is not a date",
      () => changed(taskOffer(), { expires_at: "soon" }),
    ],
    [
      "an expiry in the past",
      () => changed(taskOffer(), { expires_at: minutesFromNow(-1) }),
    ],
    ...Object.keys(sosAcknowledged().data).map(
      (field): [string, () => unknown] => [
        `no ${field}`,
        () => without(sosAcknowledged(), field),
      ],
    ),
  ];

  it.each(unusable)("is not shown for %s", async (_name, build) => {
    signedInAs("a");
    const root = await mountApp();
    expect(() => receive(build())).not.toThrow();
    expect(shown(root)).toEqual(NOTHING);

    const usable = taskOffer();
    receive(usable);
    expect(shown(root)).toEqual(noticeOf(usable));
  });
});

describe("a driver push and the signed-in driver", () => {
  it("disappears when the driver signs out", async () => {
    signedInAs("a");
    const root = await mountApp();
    receive(sosAcknowledged());
    receive(taskOffer());
    const { onPress } = button(root, VIEW).props;

    await act(() => app.clearDriverProvisioning());
    expect(shown(root)).toEqual(NOTHING);
    // A press that was already on its way when the driver signed out.
    act(() => onPress());
    await settle();
    expect(opened()).toEqual([]);

    receive(taskOffer());
    expect(shown(root)).toEqual(NOTHING);
  });

  it("never reaches the next driver", async () => {
    signedInAs("a");
    const root = await mountApp();
    const [open, waiting, late] = [
      sosAcknowledged(),
      instruction("warning"),
      taskOffer(),
    ];
    receive(open);
    receive(waiting);
    await act(() => app.clearDriverProvisioning());
    receive(late);
    await changeDriver();
    expect(shown(root)).toEqual(NOTHING);

    for (const old of [open, waiting, late]) receive(old);
    expect(shown(root)).toEqual(NOTHING);

    const own = taskOffer();
    receive(own);
    expect(shown(root)).toEqual(noticeOf(own));
    press(root, VIEW);
    expect(opened()).toEqual(["/jobs"]);
  });

  it("disappears when the server ends the session", async () => {
    const firstTasks = deferred<Response>();
    respondToTasks = () => firstTasks.promise;
    signedInAs("a");
    const root = await mountApp();
    const message = taskOffer();
    receive(message);
    expect(shown(root)).toEqual(noticeOf(message));

    firstTasks.resolve(json(401, { error: { code: "UNAUTHORIZED" } }));
    await settle();
    expect(app.isDriverIdentityProvisioned()).toBe(false);
    expect(shown(root)).toEqual(NOTHING);
  });

  it("opens after the first identity sync, like a tap", async () => {
    const firstTasks = deferred<Response>();
    respondToTasks = () => firstTasks.promise;
    signedInAs("a");
    const root = await mountApp();
    receive(taskOffer());
    press(root, VIEW);
    expect(opened()).toEqual([]);

    firstTasks.resolve(json(200, { data: [] }));
    await settle();
    expect(opened()).toEqual(["/jobs"]);
  });

  it.each([
    ["shows for the driver whose stored sign-in is then read", "a"],
    ["is dropped when no sign-in is stored", null],
  ] as const)("%s", async (_name, stored) => {
    const reading = deferred<void>();
    native.readStore.mockImplementation(async (key: string) => {
      await reading.promise;
      return native.store.get(key) ?? null;
    });
    if (stored) signedInAs(stored);
    const root = await mountApp();
    const early = taskOffer();
    receive(early);
    expect(shown(root)).toEqual(NOTHING);

    await act(async () => reading.resolve());
    await settle();
    expect(shown(root)).toEqual(stored ? noticeOf(early) : NOTHING);

    await changeDriver();
    expect(shown(root)).toEqual(NOTHING);
  });
});

describe("an app that cannot receive pushes", () => {
  beforeEach(() => {
    signedInAs("a");
    // Location reporting runs for a task in progress.
    respondToTasks = () =>
      json(200, {
        data: [
          {
            taskId: "task-1",
            driverId: "drv-a",
            vehicleId: "vehicle-1",
            status: "on_trip",
          },
        ],
      });
  });

  function expectSignedInWithLocation(root: TestRoot) {
    expect(app.isDriverIdentityProvisioned()).toBe(true);
    expect(native.checkLocationPermission).toHaveBeenCalled();
    expect(native.router.replace).not.toHaveBeenCalled();
    expect(shown(root)).toEqual(NOTHING);
  }

  it.each([
    ["has no Firebase files", () => useAppConfig("")],
    ["runs on web", () => void (native.platform.OS = "web")],
  ])("never loads Firebase when it %s", async (_name, arrange) => {
    arrange();
    const root = await mountApp();
    expect(native.firebaseLoaded).toBe(false);
    expect(native.onMessage).not.toHaveBeenCalled();
    expectSignedInWithLocation(root);
  });

  it("keeps sign-in and location when Firebase cannot be loaded", async () => {
    native.firebase = "missing";
    const root = await mountApp();
    expect(native.firebaseLoaded).toBe(true);
    expectSignedInWithLocation(root);
  });

  it("keeps token reporting and taps when subscribing fails", async () => {
    native.onMessage.mockImplementation(() => {
      throw new Error("native");
    });
    const root = await mountApp();
    expectSignedInWithLocation(root);
    expect(requests).toContainEqual({
      method: "POST",
      path: PUSH_DEVICES_PATH,
    });
    await tap(taskOffer());
    expect(opened()).toEqual(["/jobs"]);
  });
});

describe("the foreground subscription", () => {
  it("ends with the app root and starts once when it returns", async () => {
    signedInAs("a");
    const first = await mountApp();
    expect(native.messageListeners.size).toBe(1);
    const [closed, open] = [sosAcknowledged(), taskOffer()];
    receive(closed);
    press(first, CLOSE);
    receive(open);
    const { onPress } = button(first, VIEW).props;

    act(() => first.unmount());
    expect(native.messageListeners.size).toBe(0);
    act(() => onPress());
    expect(opened()).toEqual([]);

    // Android recreates the app root while the driver has not answered yet.
    const second = await mountApp();
    expect(native.messageListeners.size).toBe(1);
    expect(shown(second)).toEqual(noticeOf(open));
    receive(closed);
    expect(shown(second)).toEqual(noticeOf(open));
    press(second, CLOSE);
    expect(shown(second)).toEqual(NOTHING);

    const next = instruction();
    receive(next);
    expect(shown(second)).toEqual(noticeOf(next));
  });

  it("never starts when the app root is gone before Firebase loads", async () => {
    signedInAs("a");
    const root = startMounting();
    act(() => root.unmount());
    await settle();
    expect(native.firebaseLoaded).toBe(true);
    expect(native.onMessage).not.toHaveBeenCalled();
  });
});
