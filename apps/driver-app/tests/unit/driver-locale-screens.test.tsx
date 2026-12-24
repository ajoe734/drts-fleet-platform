import React from "react";
import { act, create } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClientError } from "@drts/api-client";

const ports = vi.hoisted(() => {
  const requests: Array<{ method: string; args: unknown[] }> = [];
  const settings = {
    driverId: "driver-locale-001",
    language: "zh-TW",
    notificationsEnabled: true,
    autoAcceptEnabled: false,
    maxAcceptRadius: null,
  };
  const profile = {
    driverId: settings.driverId,
    name: "林司機",
    driverSurname: "林",
    phone: "0912345678",
    email: null,
    emergencyContact: null,
  };
  const overrides = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  const methods = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  const client = new Proxy(
    {},
    {
      get: (_target, property: string) => {
        if (!methods.has(property))
          methods.set(property, async (...args: unknown[]) => {
            requests.push({ method: property, args });
            const override = overrides.get(property);
            if (override) return override(...args);
            if (property === "getDriverSettings") return { ...settings };
            if (property === "getDriverProfile") return { ...profile };
            if (property === "updateDriverSettings")
              return { ...settings, ...(args[1] as object) };
            if (property === "updateDriverProfile")
              return { ...profile, ...(args[0] as object) };
            if (property === "isFeatureEnabled") return true;
            if (property === "getPlatformPresence")
              return {
                presences: [],
                adapterStatuses: [],
                refreshedAt: "2026-11-14T00:00:00Z",
              };
            if (property === "getPlatformEarningsSummary")
              return {
                totalGross: { currency: "TWD", amountMinor: 0 },
                totalFee: { currency: "TWD", amountMinor: 0 },
                totalNet: { currency: "TWD", amountMinor: 0 },
              };
            if (
              property === "listAcademyCourses" ||
              property === "listDriverTrainingRecords" ||
              property === "listDriverLeaves"
            )
              return { items: [] };
            if (property === "getPlatformEarningsByPlatform")
              return { items: [] };
            if (property.startsWith("list") || property === "getList")
              return [];
            return null;
          });
        return methods.get(property);
      },
    },
  );
  const router = { push: vi.fn(), replace: vi.fn(), canDismiss: () => false };
  const storage = new Map<string, string>();
  const cacheClearHandlers: Array<(event?: { reason?: string }) => void> = [];
  return {
    requests,
    settings,
    profile,
    overrides,
    client,
    router,
    storage,
    cacheClearHandlers,
    alerts: vi.fn(),
    location: vi.fn(),
    params: {} as Record<string, string>,
    provisioned: true,
    forwardedAccept: vi.fn(),
    forwardedReject: vi.fn(),
  };
});

vi.mock("react-native", () => {
  const primitives = Object.fromEntries(
    [
      "ActivityIndicator",
      "Pressable",
      "ScrollView",
      "Text",
      "View",
      "TouchableOpacity",
      "TextInput",
      "Switch",
      "Image",
      "KeyboardAvoidingView",
      "Modal",
      "SafeAreaView",
      "StatusBar",
    ].map((name) => [name, name]),
  );
  return {
    ...primitives,
    NativeModules: {},
    UIManager: {
      hasViewManagerConfig: () => false,
    },
    TurboModuleRegistry: {
      get: () => null,
    },
    Platform: {
      OS: "ios",
      select: (value: Record<string, unknown>) => value.ios ?? value.default,
    },
    StyleSheet: {
      create: <T,>(value: T) => value,
      absoluteFillObject: {},
      hairlineWidth: 1,
    },
    Alert: { alert: ports.alerts },
    Linking: {
      canOpenURL: async () => true,
      openURL: vi.fn(),
      openSettings: vi.fn(),
    },
    AppState: {
      currentState: "active",
      addEventListener: () => ({ remove: vi.fn() }),
    },
    Keyboard: { addListener: () => ({ remove: vi.fn() }), dismiss: vi.fn() },
    PanResponder: { create: () => ({ panHandlers: {} }) },
    Vibration: { vibrate: vi.fn() },
    Animated: {
      Value: class {
        setValue() {}
        interpolate() {
          return 0;
        }
      },
      timing: () => ({ start: vi.fn(), stop: vi.fn() }),
      View: "AnimatedView",
    },
  };
});
vi.mock("@expo/vector-icons", () => ({ Ionicons: "Ionicons" }));
vi.mock("react-native-safe-area-context", async () => ({
  SafeAreaInsetsContext: (await import("react")).createContext(null),
  SafeAreaView: "SafeAreaView",
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("react-native-maps", () => ({
  default: "MapView",
  Marker: "Marker",
  PROVIDER_GOOGLE: "google",
}));
vi.mock("expo-router", async () => {
  const react = await import("react");
  const Tabs = Object.assign(
    (props: { children?: React.ReactNode }) =>
      react.createElement("Tabs", props, props.children),
    { Screen: "TabScreen" },
  );
  return {
    Tabs,
    Redirect: "Redirect",
    Link: "Link",
    useRouter: () => ports.router,
    useSegments: () => ["settings"],
    useLocalSearchParams: () => ports.params,
    useFocusEffect: () => {},
  };
});
vi.mock("react-native-reanimated", () => ({}));
vi.mock("expo-status-bar", () => ({ StatusBar: "StatusBar" }));
vi.mock("@react-navigation/native", async () => {
  const react = await import("react");
  return {
    ThemeProvider: (props: { children?: React.ReactNode }) =>
      react.createElement(react.Fragment, null, props.children),
  };
});
vi.mock("expo-secure-store", () => ({
  getItemAsync: async (key: string) => ports.storage.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    ports.storage.set(key, value);
  },
  deleteItemAsync: async (key: string) => {
    ports.storage.delete(key);
  },
}));
vi.mock("expo-image-picker", () => ({
  requestMediaLibraryPermissionsAsync: async () => ({ status: "granted" }),
  launchImageLibraryAsync: async () => ({ canceled: true, assets: [] }),
}));
vi.mock("expo-location", () => ({
  getForegroundPermissionsAsync: async () => ({ granted: true }),
  getBackgroundPermissionsAsync: async () => ({ granted: true }),
}));
vi.mock("expo-linking", () => ({ openURL: vi.fn() }));
vi.mock("@/lib/driver-location-heartbeat", () => ({
  getLatestDriverLocationUpdate: () => null,
  subscribeToDriverLocationUpdates: () => () => {},
  syncDriverLocationHeartbeat: ports.location,
  stopDriverLocationHeartbeat: ports.location,
  initializeDriverLocationHeartbeat: ports.location,
}));
vi.mock("@/lib/driver-tracking-recovery", () => ({
  subscribeTrackingDiagnostic: () => () => {},
  formatTrackingGapNotice: () => "",
  evaluateTrackingRecovery: async () => null,
}));
vi.mock("@/lib/api-client", () => ({
  getDriverClient: () => ports.client,
  getDriverId: () => ports.settings.driverId,
  isDriverIdentityHydrated: () => true,
  isDriverIdentityProvisioned: () => ports.provisioned,
  initializeDriverIdentity: async () => null,
  getDriverIdentityIssue: () => null,
  getProvisionedSession: () => ({
    driverId: ports.settings.driverId,
    deviceId: "device-locale-001",
  }),
  getDriverAuthState: () => ({ status: "provisioned" }),
  hasDriverDevOverride: () => false,
  hasUndeliveredSosOfSignedInDriver: async () => false,
  getSignedInDriverSosState: async () => "none",
  registerProtectedCacheClearHandler: (
    handler: (event?: { reason?: string }) => void,
  ) => {
    ports.cacheClearHandlers.push(handler);
    return () => {
      const index = ports.cacheClearHandlers.indexOf(handler);
      if (index >= 0) ports.cacheClearHandlers.splice(index, 1);
    };
  },
  recoverDriverSessionFromApiError: async () => false,
  formatDriverError: (error: unknown, fallback: string) =>
    error instanceof Error ? error.message : fallback,
  getPendingDriverTaskCompletion: async () => null,
  replayPendingDriverTaskCompletion: async () => null,
  submitDriverTaskCompletion: vi.fn(),
  acceptForwardedDriverOffer: ports.forwardedAccept,
  rejectForwardedDriverOffer: ports.forwardedReject,
  revokeDriverDeviceBinding: vi.fn(),
  registerDriverDevice: vi.fn(),
}));

import RootLayout from "../../app/_layout";
import Academy from "../../app/academy";
import { ModuleReader } from "../../components/academy/module-reader";
import { PlatformNoticeBanner } from "../../components/platform-notice-banner";
import Earnings from "../../app/earnings";
import Cockpit from "../../app/index";
import Jobs from "../../app/jobs";
import Onboarding from "../../app/onboarding";
import Presence from "../../app/platform-presence";
import Settings from "../../app/settings";
import {
  createDriverSosActiveCase,
  queueDriverSosSupplement,
  markDriverSosFalseAlarm,
} from "../../lib/driver-sos-outbox";
import { formatForwardedDriverActionMessage } from "../../lib/operational-labels";
import Shift from "../../app/shift";
import Sos from "../../app/sos";
import Trip from "../../app/trip";
import { DriverLocaleProvider } from "../../lib/driver-locale-context";
import {
  commitDriverLocale,
  getDriverLocale,
  resetDriverLocale,
  setDriverLocaleOwner,
} from "../../lib/driver-locale";

interface MountedNode {
  type: React.ElementType | string;
  props: Record<string, unknown>;
  children: Array<MountedNode | string | number>;
  findAll(predicate: (node: MountedNode) => boolean): MountedNode[];
  findAllByType(type: React.ElementType): MountedNode[];
}
interface MountedRenderer {
  root: MountedNode;
  toJSON(): unknown;
  unmount(): void;
}
function assertMountedRenderer(
  value: unknown,
): asserts value is MountedRenderer {
  if (
    !value ||
    typeof value !== "object" ||
    !("root" in value) ||
    !("toJSON" in value) ||
    typeof value.toJSON !== "function" ||
    !("unmount" in value) ||
    typeof value.unmount !== "function"
  )
    throw new Error("Expected a real mounted React test renderer");
}
const mounted: MountedRenderer[] = [];
async function flush() {
  await act(async () => {
    for (let index = 0; index < 12; index++) await Promise.resolve();
  });
}
async function mount(Component: React.ComponentType) {
  let renderer!: MountedRenderer;
  await act(async () => {
    const created = create(<Component />);
    assertMountedRenderer(created);
    renderer = created;
  });
  mounted.push(renderer);
  await flush();
  return renderer;
}
function visible(renderer: MountedRenderer) {
  return JSON.stringify(renderer.toJSON());
}
function change(renderer: MountedRenderer, value: string, next: string) {
  const input = renderer.root
    .findAllByType("TextInput" as React.ElementType)
    .find((node) => node.props.value === value);
  expect(input, `editable value ${value}`).toBeDefined();
  act(() => {
    const handler = input!.props.onChangeText;
    if (typeof handler !== "function") throw new Error("Missing input handler");
    handler(next);
  });
}
function save(renderer: MountedRenderer) {
  const button = renderer.root.findAll(
    (node) =>
      node.type === "TouchableOpacity" &&
      typeof node.props.onPress === "function" &&
      node
        .findAllByType("Ionicons" as React.ElementType)
        .some((icon) => icon.props.name === "save-outline"),
  )[0];
  expect(button).toBeDefined();
  act(() => {
    const handler = button!.props.onPress;
    if (typeof handler !== "function")
      throw new Error("Missing action handler");
    void handler();
  });
}
function buttonText(node: MountedNode): string {
  return node
    .findAllByType("Text" as React.ElementType)
    .map((text) =>
      text.children.filter((child) => typeof child === "string").join(""),
    )
    .join(" ");
}
function press(renderer: MountedRenderer, label: string) {
  const button = renderer.root.findAll(
    (node) =>
      (node.type === "Pressable" || node.type === "TouchableOpacity") &&
      typeof node.props.onPress === "function" &&
      buttonText(node).includes(label),
  )[0];
  expect(button, label).toBeDefined();
  expect(button!.props.disabled).not.toBe(true);
  act(() => {
    const handler = button!.props.onPress;
    if (typeof handler !== "function")
      throw new Error("Missing action handler");
    void handler();
  });
}
function routeFixture(status = "on_trip") {
  const points = [
    {
      sequence: 0,
      label: "原上車實名",
      address: "台北舊上車地址",
      lat: 25.01,
      lng: 121.46,
    },
    {
      sequence: 1,
      label: "真實中途站",
      address: "台北真實中途地址",
      lat: 25.02,
      lng: 121.47,
    },
    {
      sequence: 2,
      label: "原下車實名",
      address: "台北真實終點",
      lat: 25.03,
      lng: 121.48,
    },
  ];
  const history = [
    { revision: 1, waypoints: structuredClone(points) },
    {
      revision: 2,
      waypoints: points.map((point, index) =>
        index === 0
          ? { ...point, address: "台北新上車地址", lat: 25.011 }
          : { ...point },
      ),
    },
  ];
  const task = {
    taskId: "same-task-locale-001",
    orderId: "same-order-locale-001",
    driverId: ports.settings.driverId,
    vehicleId: "same-vehicle-001",
    sourcePlatform: null,
    status,
    routeProvided: true,
    routeRevision: 2,
    routeHistory: history,
    acceptedAt: "2026-11-14T00:00:00Z",
    startedAt: status === "on_trip" ? "2026-11-14T00:01:00Z" : null,
    waypoints: history[1]!.waypoints.map((point, index) => ({
      ...point,
      ...(status === "on_trip" && index === 0 ? points[0] : {}),
      routeRevision: status === "on_trip" && index === 0 ? 1 : 2,
      arrivedAt:
        status === "on_trip" && index === 0 ? "2026-11-14T00:00:10Z" : null,
      departedAt:
        status === "on_trip" && index === 0 ? "2026-11-14T00:01:00Z" : null,
    })),
  };
  const current = history[1]!.waypoints;
  const order = {
    orderId: task.orderId,
    orderDomain: "owned",
    routeRevision: 2,
    routeHistory: history,
    businessDispatchSubtype: "travel_agency_transfer",
    pickup: current[0],
    dropoff: current[2],
    partnerBookingDetails: {
      subtype: "travel_agency_transfer",
      routeStops: [current[1]],
    },
    passenger: { name: "乘客原姓名", phone: "0912345678" },
    proofRequirements: {
      minPhotoCount: 0,
      signoffRequired: false,
      expenseProofRequired: false,
    },
  };
  ports.overrides.set("listDriverTasks", async () => [structuredClone(task)]);
  ports.overrides.set("getDriverTaskOrder", async () => structuredClone(order));
  return { task, order };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
    value: true,
    writable: true,
    configurable: true,
  });
  ports.forwardedAccept.mockReset();
  ports.forwardedReject.mockReset();
  ports.requests.length = 0;
  ports.overrides.clear();
  ports.storage.clear();
  ports.alerts.mockClear();
  ports.location.mockReset();
  ports.location.mockResolvedValue({
    status: "tracking",
    latestUpdate: null,
    message: null,
  });
  ports.settings.language = "zh-TW";
  ports.provisioned = true;
  ports.params = {};
  ports.cacheClearHandlers.length = 0;
  resetDriverLocale();
  setDriverLocaleOwner(ports.settings.driverId);
});
afterEach(async () => {
  await act(async () => {
    for (const renderer of mounted.splice(0)) renderer.unmount();
  });
  vi.useRealTimers();
});

describe("normal Driver committed bilingual presentation", () => {
  it.each([
    ["academy", Academy, "學院", "Academy"],
    ["earnings", Earnings, "收入", "Earnings"],
    ["cockpit", Cockpit, "工作台", "Workspace"],
    ["jobs", Jobs, "任務", "Task"],
    ["onboarding", Onboarding, "工作台", "Workspace"],
    ["platform presence", Presence, "平台", "Platform"],
    ["settings", Settings, "設定", "Settings"],
    ["shift", Shift, "班次", "Shift"],
    ["SOS", Sos, "安全", "Safety"],
    ["trip", Trip, "任務", "Trip"],
  ] as const)(
    "updates the mounted %s screen in place without replaying its normal reads",
    async (_name, Component, zh, en) => {
      const renderer = await mount(Component);
      const before = visible(renderer);
      expect(before).toContain(zh);
      const calls = JSON.stringify(ports.requests);
      await act(async () => {
        commitDriverLocale("en", ports.settings.driverId);
      });
      const english = visible(renderer);
      expect(english).toMatch(new RegExp(en, "i"));
      expect(english).not.toEqual(before);
      expect(JSON.stringify(ports.requests)).toBe(calls);
      await act(async () => {
        commitDriverLocale("zh-TW", ports.settings.driverId);
      });
      expect(visible(renderer)).toEqual(before);
      expect(JSON.stringify(ports.requests)).toBe(calls);
    },
  );

  it("hides unavailable auto-accept and sends only explicit owned consent from the real Settings switch", async () => {
    const unavailable = await mount(Settings);
    expect(visible(unavailable)).not.toContain("全平台");
    expect(visible(unavailable)).toContain("5 公里");
    expect(
      unavailable.root.findAllByType("Switch" as React.ElementType),
    ).toHaveLength(1);
    ports.overrides.set("getDriverSettings", async () => ({
      ...ports.settings,
      autoAcceptEnabled: true,
      autoAcceptAllowed: { owned: true },
    }));
    ports.overrides.set("updateDriverSettings", async (_, patch) => ({
      ...ports.settings,
      autoAcceptAllowed: { owned: true },
      ...(patch as object),
    }));
    const renderer = await mount(Settings);
    const control = renderer.root.findAll(
      (node) =>
        node.type === "Switch" && node.props.testID === "auto-accept-owned",
    )[0];
    expect(control?.props.value).toBe(false);
    expect(control?.props.disabled).toBe(false);
    act(() => {
      const toggle = control!.props.onValueChange;
      if (typeof toggle !== "function")
        throw new Error("Missing owned preference handler");
      toggle(true);
    });
    save(renderer);
    await flush();
    const updates = ports.requests.filter(
      (row) => row.method === "updateDriverSettings",
    );
    expect(updates).toHaveLength(1);
    expect(updates[0]!.args[0]).toBe(ports.settings.driverId);
    const command = updates[0]!.args[1];
    expect(command).toMatchObject({ autoAcceptByPlatform: { owned: true } });
    expect(command).not.toHaveProperty("autoAcceptEnabled");
    expect(command).not.toHaveProperty("autoAcceptAllowed");
    act(() => {
      commitDriverLocale("en", ports.settings.driverId);
    });
    expect(visible(renderer)).toContain("DRTS instant rides");
    expect(visible(renderer)).toContain("5 km");
    expect(control!.props.value).toBe(true);
  });

  it("keeps the old language during pending/rejected Settings writes, then applies only the successful canonical ACK", async () => {
    const renderer = await mount(Settings);
    const write = deferred<unknown>();
    ports.overrides.set("updateDriverSettings", () => write.promise);
    press(renderer, "English");
    save(renderer);
    await flush();
    expect(getDriverLocale()).toBe("zh-TW");
    expect(visible(renderer)).toContain("儲存");
    write.reject(new Error("provider raw unknown error 保留"));
    await flush();
    expect(getDriverLocale()).toBe("zh-TW");
    expect(visible(renderer)).toContain("provider raw unknown error 保留");
    ports.overrides.set("updateDriverSettings", async () => ({
      ...ports.settings,
      language: "en",
    }));
    save(renderer);
    await flush();
    expect(getDriverLocale()).toBe("en");
    expect(visible(renderer)).toContain("Settings");
    expect(
      ports.requests.filter((row) => row.method === "updateDriverSettings"),
    ).toHaveLength(2);
  });

  it("commits the successful settings language while a separately rejected profile preserves raw draft and partial ACK semantics", async () => {
    const renderer = await mount(Settings);
    press(renderer, "English");
    change(renderer, "林司機", "陳司機 raw 中文");
    ports.overrides.set("updateDriverSettings", async () => ({
      ...ports.settings,
      language: "en",
    }));
    ports.overrides.set("updateDriverProfile", async () => {
      throw new Error("raw-profile-error");
    });
    save(renderer);
    await flush();
    expect(getDriverLocale()).toBe("en");
    expect(visible(renderer)).toContain("Saved");
    expect(visible(renderer)).not.toContain("Saved 偏好設定");
    expect(visible(renderer)).toContain("raw-profile-error");
    expect(visible(renderer)).toContain("陳司機 raw 中文");
    const writes = ports.requests.filter((row) =>
      row.method.startsWith("update"),
    );
    expect(writes).toHaveLength(2);
    await act(async () => {
      commitDriverLocale("zh-TW", ports.settings.driverId);
    });
    expect(visible(renderer)).toContain("偏好設定");
    expect(visible(renderer)).toContain("raw-profile-error");
    expect(
      ports.requests.filter((row) => row.method.startsWith("update")),
    ).toEqual(writes);
  });

  it("restores the persisted language through one normal startup read and never lets a late read overwrite a newer settings ACK", async () => {
    const read = deferred<unknown>();
    ports.overrides.set("getDriverSettings", () => read.promise);
    const renderer = await mount(() => (
      <DriverLocaleProvider>
        <Settings />
      </DriverLocaleProvider>
    ));
    await act(async () => {
      commitDriverLocale("en", ports.settings.driverId);
    });
    read.resolve({ ...ports.settings, language: "zh-TW" });
    await flush();
    expect(getDriverLocale()).toBe("en");
    expect(visible(renderer)).toContain("Settings");
    const reads = ports.requests.filter(
      (row) => row.method === "getDriverSettings",
    ).length;
    await act(async () => {
      commitDriverLocale("zh-TW", ports.settings.driverId);
      commitDriverLocale("en", ports.settings.driverId);
    });
    expect(
      ports.requests.filter((row) => row.method === "getDriverSettings"),
    ).toHaveLength(reads);
  });

  it("keeps the same canonical task/order, historical visited geometry, current future stops, proof draft and single 3-second refresh when switching locale", async () => {
    vi.useFakeTimers();
    const { task, order } = routeFixture();
    const originals = structuredClone({ task, order });
    const renderer = await mount(Trip);
    const taskReads = ports.requests.filter(
      (row) => row.method === "listDriverTasks",
    ).length;
    expect(visible(renderer)).toContain(task.taskId);
    expect(visible(renderer)).toContain(order.orderId);
    expect(visible(renderer)).toContain("台北舊上車地址");
    expect(visible(renderer)).toContain("台北真實終點");
    const input = renderer.root
      .findAllByType("TextInput" as React.ElementType)
      .find((node) => typeof node.props.onChangeText === "function");
    expect(input).toBeDefined();
    act(() => {
      const handler = input!.props.onChangeText;
      if (typeof handler !== "function")
        throw new Error("Missing draft handler");
      handler("保持原始中文 proof draft");
    });
    const calls = JSON.stringify(ports.requests);
    const heartbeatCalls = ports.location.mock.calls.length;
    const timerCount = vi.getTimerCount();
    await act(async () => {
      commitDriverLocale("en", ports.settings.driverId);
    });
    expect(visible(renderer)).toContain(task.taskId);
    expect(visible(renderer)).toContain(order.orderId);
    expect(visible(renderer)).toContain("台北舊上車地址");
    expect(visible(renderer)).toContain("真實中途站");
    expect(
      renderer.root
        .findAllByType("TextInput" as React.ElementType)
        .some((node) => node.props.value === "保持原始中文 proof draft"),
    ).toBe(true);
    expect(JSON.stringify(ports.requests)).toBe(calls);
    expect(ports.location.mock.calls).toHaveLength(heartbeatCalls);
    expect(vi.getTimerCount()).toBe(timerCount);
    expect({ task, order }).toEqual(originals);
    // Trip polls /trip every 3s (refresh tier T1 Fast per
    // driver-app-design-handoff-packet-20260525.md §3.2); advance exactly
    // one poll interval and expect exactly one additional read.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    await flush();
    expect(
      ports.requests.filter((row) => row.method === "listDriverTasks"),
    ).toHaveLength(taskReads + 1);
    expect(visible(renderer)).toContain(task.taskId);
    expect(visible(renderer)).toContain("台北舊上車地址");
  });

  it("retains a pending normal accept and its exact task ID across locale changes without duplicate actions or clearing pending state", async () => {
    const { task } = routeFixture("pending_acceptance");
    const write = deferred<unknown>();
    ports.overrides.set("acceptTask", () => write.promise);
    const renderer = await mount(Trip);
    press(renderer, "接受任務");
    await flush();
    expect(
      ports.requests.filter((row) => row.method === "acceptTask"),
    ).toHaveLength(1);
    const request = ports.requests.find((row) => row.method === "acceptTask")!;
    expect(request.args[0]).toBe(task.taskId);
    await act(async () => {
      commitDriverLocale("en", ports.settings.driverId);
    });
    expect(
      ports.requests.filter((row) => row.method === "acceptTask"),
    ).toHaveLength(1);
    expect(visible(renderer)).toContain(task.taskId);
    expect(
      renderer.root.findAllByType("ActivityIndicator" as React.ElementType)
        .length,
    ).toBeGreaterThan(0);
    task.status = "accepted";
    write.resolve(structuredClone(task));
    await flush();
    expect(ports.requests.filter((row) => row.method === "acceptTask")).toEqual(
      [request],
    );
    expect(visible(renderer)).toContain(task.taskId);
  });

  it("discards a delayed preference ACK after the normal owner lifetime changes away and back to the same Driver", async () => {
    const renderer = await mount(Settings);
    const write = deferred<unknown>();
    ports.overrides.set("updateDriverSettings", () => write.promise);
    press(renderer, "English");
    save(renderer);
    await flush();
    await act(async () => {
      setDriverLocaleOwner("other-driver");
      setDriverLocaleOwner(ports.settings.driverId);
      commitDriverLocale("zh-TW", ports.settings.driverId);
    });
    write.resolve({ ...ports.settings, language: "en" });
    await flush();
    expect(getDriverLocale()).toBe("zh-TW");
    expect(visible(renderer)).toContain("設定");
    expect(
      ports.requests.filter((row) => row.method === "updateDriverSettings"),
    ).toHaveLength(1);
  });

  it("keeps real course/module and server-notice text unchanged even when it exactly equals a translated UI key", async () => {
    const course = {
      courseId: "same-course-001",
      courseCode: "CODE-001",
      title: "工作台",
      description: "取消",
      category: "safety" as const,
      isRequired: false,
      validityDays: null,
      passingScore: 80,
      version: 1,
      modulesCount: 1,
      modules: [
        {
          moduleId: "same-module-001",
          title: "工作台",
          type: "article" as const,
          contentUrl: "https://example.invalid/material.pdf",
          durationMinutes: 3,
        },
      ],
      questions: [],
    };
    ports.overrides.set("getList", async () => [
      {
        noticeId: "same-notice-001",
        title: "工作台",
        body: "取消",
        severity: "info",
        outcome: {
          outcomeId: "same-outcome-001",
          notificationId: null,
          readAt: null,
        },
      },
    ]);
    const renderer = await mount(() => (
      <>
        <ModuleReader course={course} onStartQuiz={() => {}} />
        <PlatformNoticeBanner />
      </>
    ));
    const requests = JSON.stringify(ports.requests);
    const raw = structuredClone(course);
    await act(async () => {
      commitDriverLocale("en", ports.settings.driverId);
    });
    const text = renderer.root
      .findAllByType("Text" as React.ElementType)
      .map((node) =>
        node.children.filter((child) => typeof child === "string").join(""),
      );
    expect(
      text.filter((value) => value === "工作台").length,
    ).toBeGreaterThanOrEqual(3);
    expect(text).toContain("取消");
    expect(course).toEqual(raw);
    expect(JSON.stringify(ports.requests)).toBe(requests);
  });

  it("preserves an unknown API error which happens to equal a UI label while the surrounding screen changes language", async () => {
    ports.overrides.set("listAcademyCourses", async () => {
      throw new Error("工作台");
    });
    const renderer = await mount(Academy);
    await act(async () => {
      commitDriverLocale("en", ports.settings.driverId);
    });
    expect(
      renderer.root
        .findAllByType("Text" as React.ElementType)
        .some((node) => node.children.join("") === "工作台"),
    ).toBe(true);
    expect(visible(renderer)).toMatch(/academy/i);
    expect(
      ports.requests.filter((row) => row.method === "listAcademyCourses"),
    ).toHaveLength(1);
  });

  it("changes the real activation form copy without resetting its one-time-code draft or replaying registration", async () => {
    ports.provisioned = false;
    const renderer = await mount(Onboarding);
    const code = renderer.root
      .findAllByType("TextInput" as React.ElementType)
      .find((node) => node.props.autoComplete === "one-time-code");
    expect(code).toBeDefined();
    const handler = code!.props.onChangeText;
    if (typeof handler !== "function")
      throw new Error("Missing normal registration input");
    act(() => {
      handler("482913");
    });
    const calls = JSON.stringify(ports.requests);
    await act(async () => {
      commitDriverLocale("en", ports.settings.driverId);
    });
    expect(
      renderer.root
        .findAllByType("TextInput" as React.ElementType)
        .some((node) => node.props.value === "482913"),
    ).toBe(true);
    expect(visible(renderer)).toMatch(/device/i);
    expect(JSON.stringify(ports.requests)).toBe(calls);
  });

  it("reconstructs the canonical English preference after a normal fresh mount without changing its persisted value", async () => {
    ports.settings.language = "en";
    const renderer = await mount(() => (
      <DriverLocaleProvider>
        <Settings />
      </DriverLocaleProvider>
    ));
    expect(getDriverLocale()).toBe("en");
    expect(visible(renderer)).toContain("Settings");
    expect(visible(renderer)).toContain("English");
    expect(ports.requests.some((row) => row.method.startsWith("update"))).toBe(
      false,
    );
    const reads = ports.requests.length;
    await act(async () => {
      commitDriverLocale("zh-TW", ports.settings.driverId);
    });
    expect(ports.requests).toHaveLength(reads);
    expect(ports.settings.language).toBe("en");
  });

  it("retains actual SOS description, supplement, and false-alarm note text through the real saved-case screen", async () => {
    const original = createDriverSosActiveCase({
      description: "工作台",
      offlineAtTrigger: true,
      location: null,
      orderId: null,
      taskId: null,
      driverId: ports.settings.driverId,
    });
    const supplemented = queueDriverSosSupplement(original, {
      note: "工作台",
      attachments: [],
    });
    const active = {
      ...markDriverSosFalseAlarm(supplemented, "取消"),
      syncState: "complete" as const,
    };
    ports.storage.set("drts.driver.sos.activeCase", JSON.stringify(active));
    const renderer = await mount(Sos);
    const requests = JSON.stringify(ports.requests);
    await act(async () => {
      commitDriverLocale("en", ports.settings.driverId);
    });
    const texts = renderer.root
      .findAllByType("Text" as React.ElementType)
      .map((node) => node.children.join(""));
    expect(
      texts.filter((text) => text === "工作台").length,
    ).toBeGreaterThanOrEqual(1);
    expect(texts).toContain("取消");
    expect(
      JSON.parse(ports.storage.get("drts.driver.sos.activeCase")!),
    ).toEqual(active);
    expect(JSON.stringify(ports.requests)).toBe(requests);
  });

  it.each([
    [
      "accept_pending",
      "Waiting for platform confirmation.",
      "等待來源平台確認。",
    ],
    [
      "confirmed_by_platform",
      "Platform confirmed this order.",
      "來源平台已確認此訂單。",
    ],
    [
      "completed_synced",
      "Platform marked this order completed.",
      "來源平台已將此訂單標記為完成。",
    ],
    [
      "lost_race",
      "Another driver was confirmed by the platform.",
      "來源平台已確認由另一位司機承接。",
    ],
    [
      "cancelled_by_platform",
      "The external platform cancelled this order.",
      "來源平台已取消此訂單。",
    ],
    [
      "sync_failed",
      "Dispatch is verifying the platform result before more driver actions.",
      "調度正在確認來源平台結果，請暫候再進行操作。",
    ],
    ["rejected", "Offer declined.", "已婉拒此派單。"],
  ] as const)(
    "projects only the precise canonical %s system message while preserving raw operator reasons",
    (outcome, english, chinese) => {
      const result = { outcome, driverMessage: english };
      expect(formatForwardedDriverActionMessage(result, "zh")).toBe(chinese);
      expect(formatForwardedDriverActionMessage(result, "en")).toBe(english);
      expect(result.driverMessage).toBe(english);
      expect(
        formatForwardedDriverActionMessage(
          { outcome, driverMessage: "取消" },
          "en",
        ),
      ).toBe("取消");
      expect(
        formatForwardedDriverActionMessage(
          { outcome, driverMessage: "取消" },
          "zh",
        ),
      ).toBe("取消");
    },
  );

  it.each([
    [
      "accept_pending",
      "Waiting for platform confirmation.",
      "等待來源平台確認。",
    ],
    [
      "confirmed_by_platform",
      "Platform confirmed this order.",
      "來源平台已確認此訂單。",
    ],
    ["sync_failed", "取消", "取消"],
  ] as const)(
    "uses the normal forwarded accept caller without translating a raw %s result or replaying its action",
    async (outcome, message, chinese) => {
      const { task, order } = routeFixture("pending_acceptance");
      ports.overrides.set("listDriverTasks", async () => [
        { ...task, sourcePlatform: "fixture-platform", waypoints: [] },
      ]);
      ports.overrides.set("listUnifiedDriverTasks", async () => [
        {
          taskId: task.taskId,
          orderId: task.orderId,
          orderDomain: "forwarded",
          sourcePlatform: "fixture-platform",
          localStatus: "broadcasted",
          allowedActions: ["accept", "reject"],
          availableActions: [
            { action: "accept", enabled: true, riskLevel: "low" },
            {
              action: "reject",
              enabled: true,
              riskLevel: "medium",
              requiresReason: false,
            },
          ],
          driverActionState: "action_required",
          routeLocked: false,
        },
      ]);
      ports.overrides.set("getOrder", async () => ({
        ...order,
        orderDomain: "forwarded",
      }));
      const followupRead = deferred<unknown>();
      ports.forwardedAccept.mockImplementation(async () => {
        ports.overrides.set("listDriverTasks", () => followupRead.promise);
        return {
          action: "accept",
          outcome,
          driverMessage: message,
          taskView: null,
          managementCorrelationIds: {
            mirrorOrderId: task.orderId,
            reconciliationJobId: null,
          },
        };
      });
      const renderer = await mount(Trip);
      const actions = renderer.root.findAll(
        (node) =>
          (node.type === "TouchableOpacity" || node.type === "Pressable") &&
          typeof node.props.onPress === "function" &&
          buttonText(node).includes("接受"),
      );
      expect(actions.length).toBeGreaterThan(0);
      const handler = actions[0]!.props.onPress;
      if (typeof handler !== "function")
        throw new Error("Missing forwarded accept action");
      await act(async () => {
        void handler();
      });
      await flush();
      expect(ports.forwardedAccept).toHaveBeenCalledExactlyOnceWith(
        task.taskId,
      );
      expect(ports.alerts.mock.calls.some((call) => call[1] === chinese)).toBe(
        true,
      );
      await act(async () => {
        commitDriverLocale("en", ports.settings.driverId);
      });
      expect(visible(renderer)).toContain(message);
      expect(ports.forwardedAccept).toHaveBeenCalledTimes(1);
      followupRead.resolve([
        { ...task, sourcePlatform: "fixture-platform", waypoints: [] },
      ]);
      await flush();
      expect(ports.forwardedAccept).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["missing availableActions", undefined],
    [
      "disabled accept action descriptor",
      [
        {
          action: "accept",
          enabled: false,
          riskLevel: "low",
          disabledReasonCode: "MATCHING_SUPPRESSED",
        },
        {
          action: "reject",
          enabled: true,
          riskLevel: "medium",
          requiresReason: false,
        },
      ],
    ],
  ] as const)(
    "does not enable or invoke forwarded accept when backend has %s despite legacy allowedActions",
    async (_label, availableActions) => {
      const { task, order } = routeFixture("pending_acceptance");
      ports.overrides.set("listDriverTasks", async () => [
        { ...task, sourcePlatform: "fixture-platform", waypoints: [] },
      ]);
      ports.overrides.set("listUnifiedDriverTasks", async () => [
        {
          taskId: task.taskId,
          orderId: task.orderId,
          orderDomain: "forwarded",
          sourcePlatform: "fixture-platform",
          localStatus: "broadcasted",
          allowedActions: ["accept", "reject"],
          ...(availableActions !== undefined ? { availableActions } : {}),
          driverActionState: "action_required",
          routeLocked: false,
        },
      ]);
      ports.overrides.set("getOrder", async () => ({
        ...order,
        orderDomain: "forwarded",
      }));

      const renderer = await mount(Trip);
      const acceptButtons = renderer.root.findAll(
        (node) =>
          (node.type === "TouchableOpacity" || node.type === "Pressable") &&
          buttonText(node).includes("接受"),
      );
      expect(acceptButtons.length).toBeGreaterThan(0);
      for (const button of acceptButtons) {
        expect(button.props.disabled).toBe(true);
        const handler = button.props.onPress;
        if (typeof handler === "function") {
          await act(async () => {
            void handler();
          });
          await flush();
        }
      }
      expect(ports.forwardedAccept).not.toHaveBeenCalled();
    },
  );

  it("preserves root navigator identities and its existing heartbeat interval while changing tab titles in place", async () => {
    vi.useFakeTimers();
    const renderer = await mount(RootLayout);
    const screens = renderer.root
      .findAllByType("TabScreen" as React.ElementType)
      .map((node) => node.props.name);
    expect(new Set(screens).size).toBe(screens.length);
    expect(screens).toContain("trip");
    expect(screens).toContain("settings");
    const calls = JSON.stringify(ports.requests);
    const heartbeatCalls = ports.location.mock.calls.length;
    const timerCount = vi.getTimerCount();
    await act(async () => {
      commitDriverLocale("en", ports.settings.driverId);
    });
    expect(
      renderer.root
        .findAllByType("TabScreen" as React.ElementType)
        .map((node) => node.props.name),
    ).toEqual(screens);
    expect(visible(renderer)).toContain("Settings");
    expect(JSON.stringify(ports.requests)).toBe(calls);
    expect(ports.location.mock.calls).toHaveLength(heartbeatCalls);
    expect(vi.getTimerCount()).toBe(timerCount);
  });

  it("disables and blocks owned pending_acceptance accept when backend descriptor is disabled or hold is active, while keeping reject enabled (Finding 2)", async () => {
    const { task, order } = routeFixture("pending_acceptance");
    const acceptTaskSpy = vi.fn(async () => ({ ...task, status: "accepted" }));
    const rejectTaskSpy = vi.fn(async () => ({ ...task, status: "rejected" }));
    ports.overrides.set("acceptTask", acceptTaskSpy);
    ports.overrides.set("rejectTask", rejectTaskSpy);
    ports.overrides.set("listDriverTasks", async () => [
      {
        ...task,
        acceptedAt: null,
        availableActions: [
          {
            action: "accept",
            enabled: false,
            riskLevel: "low",
            disabledReasonCode: "MATCHING_SUPPRESSED",
          },
          {
            action: "reject",
            enabled: true,
            riskLevel: "medium",
            requiresReason: true,
          },
        ],
      },
    ]);
    ports.overrides.set("getPlatformPresence", async () => ({
      driverId: ports.settings.driverId,
      presences: [],
      adapterStatuses: [],
      matchingSuppressions: [
        {
          suppressionId: "incident:INC-OWNED-TRIP-1",
          driverId: ports.settings.driverId,
          platformCode: null,
          reason: "incident_hold",
          reasonMessage: "Active incident hold",
          status: "active",
          createdAt: "2026-12-14T00:00:00.000Z",
          releasedAt: null,
          createdByActorId: "ops-1",
          expiresAt: "2026-12-15T00:00:00.000Z",
          releaseAction: null,
          auditId: "aud-owned-hold-1",
        },
      ],
      opsInstructions: [],
      refresh: {
        generatedAt: "2026-12-14T00:00:00.000Z",
        staleAfterMs: 5000,
        dataFreshness: "fresh",
        source: "live",
      },
    }));
    ports.overrides.set("getDriverTaskOrder", async () => order);

    const renderer = await mount(Trip);
    expect(visible(renderer)).toContain("Active incident hold");

    const acceptButtons = renderer.root.findAll(
      (node) =>
        (node.type === "TouchableOpacity" || node.type === "Pressable") &&
        buttonText(node).includes("接受任務"),
    );
    expect(acceptButtons.length).toBeGreaterThan(0);
    for (const btn of acceptButtons) {
      expect(btn.props.disabled).toBe(true);
      if (typeof btn.props.onPress === "function") {
        const handler = btn.props.onPress as () => unknown;
        await act(async () => {
          void handler();
        });
        await flush();
      }
    }
    expect(acceptTaskSpy).not.toHaveBeenCalled();

    const rejectButtons = renderer.root.findAll(
      (node) =>
        (node.type === "TouchableOpacity" || node.type === "Pressable") &&
        buttonText(node).includes("婉拒"),
    );
    expect(rejectButtons.some((btn) => btn.props.disabled !== true)).toBe(true);
  });

  it("opens forwarded-only selectedTaskId on Trip from unified task views and prioritizes task refresh metadata over presence refresh (Finding 5)", async () => {
    ports.params = { taskId: "FWD-only-001" };
    ports.overrides.set("listDriverTasks", async () => []);
    ports.overrides.set("listDriverTasksWithMeta", async () => ({
      items: [],
      refresh: {
        generatedAt: "2026-12-14T00:10:00.000Z",
        staleAfterMs: 5000,
        dataFreshness: "fresh",
        source: "live",
      },
    }));
    ports.overrides.set("listUnifiedDriverTasks", async () => [
      {
        taskId: "FWD-only-001",
        orderId: "FWD-only-001",
        orderDomain: "forwarded",
        sourcePlatform: "forwarder_sandbox",
        platformDisplayName: "Forwarder Sandbox",
        externalOrderId: "SBX-ONLY-1",
        localStatus: "lost_race",
        driverActionState: "blocked",
        allowedActions: [],
        availableActions: [],
        routeLocked: true,
        requiresManualFallback: false,
        requiresReauth: false,
        syncIssueSummary: null,
        blockingReason: null,
        opsInstructions: [
          {
            instructionId: "inst:task:FWD-only-001:lost_race",
            kind: "lost_race",
            severity: "info",
            title: "Forwarded offer assigned elsewhere",
            message: "Offer FWD-only-001 was won by another driver.",
            driverId: ports.settings.driverId,
            taskId: "FWD-only-001",
            effectiveAt: "2026-12-14T01:00:00.000Z",
            availableActions: [],
          },
        ],
      },
    ]);
    ports.overrides.set("listUnifiedDriverTasksWithMeta", async () => ({
      items: [
        {
          taskId: "FWD-only-001",
          orderId: "FWD-only-001",
          orderDomain: "forwarded",
          sourcePlatform: "forwarder_sandbox",
          platformDisplayName: "Forwarder Sandbox",
          externalOrderId: "SBX-ONLY-1",
          localStatus: "lost_race",
          driverActionState: "blocked",
          allowedActions: [],
          availableActions: [],
          routeLocked: true,
          requiresManualFallback: false,
          requiresReauth: false,
          syncIssueSummary: null,
          blockingReason: null,
          opsInstructions: [
            {
              instructionId: "inst:task:FWD-only-001:lost_race",
              kind: "lost_race",
              severity: "info",
              title: "Forwarded offer assigned elsewhere",
              message: "Offer FWD-only-001 was won by another driver.",
              driverId: ports.settings.driverId,
              taskId: "FWD-only-001",
              effectiveAt: "2026-12-14T01:00:00.000Z",
              availableActions: [],
            },
          ],
        },
      ],
      refresh: {
        generatedAt: "2026-12-14T01:00:00.000Z",
        staleAfterMs: 5000,
        dataFreshness: "fresh",
        source: "live",
      },
      opsInstructions: [],
      matchingSuppressions: [],
    }));
    ports.overrides.set("getPlatformPresence", async () => ({
      driverId: ports.settings.driverId,
      presences: [],
      adapterStatuses: [],
      matchingSuppressions: [],
      opsInstructions: [],
      refresh: {
        generatedAt: "2026-12-14T00:05:00.000Z",
        staleAfterMs: 30_000,
        dataFreshness: "fresh",
        source: "live",
      },
    }));
    ports.overrides.set("getOrder", async () => ({
      orderId: "FWD-only-001",
      orderDomain: "forwarded",
      pickup: { address: "台北車站", lat: 25.04, lng: 121.51 },
      dropoff: { address: "松山機場", lat: 25.06, lng: 121.55 },
      serviceBucket: "standard_taxi",
      proofRequirements: {
        minPhotoCount: 0,
        signoffRequired: false,
        expenseProofRequired: false,
      },
    }));

    const renderer = await mount(Trip);
    const text = visible(renderer);
    expect(text).not.toContain("找不到所選任務");
    expect(text).toContain("Offer FWD-only-001 was won by another driver.");
    expect(text).toContain(
      new Date("2026-12-14T01:00:00.000Z").toLocaleString("zh-TW"),
    );
    expect(text).not.toContain(
      new Date("2026-12-14T00:05:00.000Z").toLocaleString("zh-TW"),
    );
  });

  it("polls forwarded-only Trip every 15s using driver task-views without calling admin-only getOrder (403) and preserves platform status updates (R2-C)", async () => {
    vi.useFakeTimers();
    ports.params = { taskId: "FWD-only-001" };
    ports.overrides.set("listDriverTasksWithMeta", async () => ({
      items: [],
      refresh: {
        generatedAt: "2026-12-14T00:10:00.000Z",
        staleAfterMs: 5000,
        dataFreshness: "fresh",
        source: "live",
      },
    }));
    const getOrderSpy = vi.fn(async () => {
      throw new ApiClientError({
        statusCode: 403,
        code: "FORBIDDEN",
        message: "Forbidden",
        retryable: false,
        rawBody: JSON.stringify({
          error: { code: "FORBIDDEN", message: "Forbidden" },
        }),
      });
    });
    ports.overrides.set("getOrder", getOrderSpy);

    let pollCount = 0;
    ports.overrides.set("listUnifiedDriverTasksWithMeta", async () => {
      pollCount += 1;
      const isSecondPoll = pollCount >= 2;
      return {
        items: [
          {
            taskId: "FWD-only-001",
            orderId: "FWD-only-001",
            orderDomain: "forwarded",
            sourcePlatform: "forwarder_sandbox",
            platformDisplayName: "Forwarder Sandbox",
            externalOrderId: "SBX-ONLY-1",
            localStatus: isSecondPoll ? "cancelled_by_platform" : "lost_race",
            driverActionState: "blocked",
            allowedActions: [],
            availableActions: [],
            routeLocked: true,
            requiresManualFallback: false,
            requiresReauth: false,
            syncIssueSummary: null,
            blockingReason: null,
            pickupSummary: "台北車站",
            dropoffSummary: "松山機場",
            opsInstructions: [
              {
                instructionId: isSecondPoll
                  ? "inst:task:FWD-only-001:cancelled"
                  : "inst:task:FWD-only-001:lost_race",
                kind: isSecondPoll ? "cancelled_by_platform" : "lost_race",
                severity: isSecondPoll ? "warning" : "info",
                title: isSecondPoll
                  ? "Cancelled by platform"
                  : "Forwarded offer assigned elsewhere",
                message: isSecondPoll
                  ? "Offer FWD-only-001 was cancelled by platform."
                  : "Offer FWD-only-001 was won by another driver.",
                driverId: ports.settings.driverId,
                taskId: "FWD-only-001",
                effectiveAt: isSecondPoll
                  ? "2026-12-14T01:00:15.000Z"
                  : "2026-12-14T01:00:00.000Z",
                availableActions: [],
              },
            ],
          },
        ],
        refresh: {
          generatedAt: isSecondPoll
            ? "2026-12-14T01:00:15.000Z"
            : "2026-12-14T01:00:00.000Z",
          staleAfterMs: 5000,
          dataFreshness: "fresh",
          source: "live",
        },
        opsInstructions: [],
        matchingSuppressions: [],
      };
    });

    const renderer = await mount(Trip);
    expect(visible(renderer)).toContain(
      "Offer FWD-only-001 was won by another driver.",
    );
    expect(visible(renderer)).not.toContain("Forbidden");
    expect(getOrderSpy).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    await flush();

    const afterPoll = visible(renderer);
    expect(afterPoll).toContain(
      "Offer FWD-only-001 was cancelled by platform.",
    );
    expect(afterPoll).toContain(
      new Date("2026-12-14T01:00:15.000Z").toLocaleString("zh-TW"),
    );
    expect(afterPoll).not.toContain("Forbidden");
    expect(getOrderSpy).not.toHaveBeenCalled();
  });

  it("preserves settled forwarded reject outcome & ActionReceipt scoped by driver/taskId while distinguishing genuine missing tasks and clearing on switch/logout (R2-D)", async () => {
    ports.params = { taskId: "FWD-rej-001" };
    ports.overrides.set("listDriverTasksWithMeta", async () => ({
      items: [],
      refresh: {
        generatedAt: "2026-12-14T02:00:00.000Z",
        staleAfterMs: 5000,
        dataFreshness: "fresh",
        source: "live",
      },
    }));
    let rejectedDone = false;
    ports.overrides.set("listUnifiedDriverTasksWithMeta", async () => ({
      items: rejectedDone
        ? []
        : [
            {
              taskId: "FWD-rej-001",
              orderId: "FWD-rej-001",
              orderDomain: "forwarded",
              sourcePlatform: "forwarder_sandbox",
              platformDisplayName: "Forwarder Sandbox",
              externalOrderId: "SBX-REJ-1",
              localStatus: "broadcasted",
              driverActionState: "action_required",
              allowedActions: ["accept", "reject"],
              availableActions: [
                { action: "accept", enabled: true, riskLevel: "low" },
                {
                  action: "reject",
                  enabled: true,
                  riskLevel: "medium",
                  requiresReason: false,
                },
              ],
              routeLocked: true,
              requiresManualFallback: false,
              requiresReauth: false,
              syncIssueSummary: null,
              blockingReason: null,
              pickupSummary: "台北車站",
              dropoffSummary: "松山機場",
            },
          ],
      refresh: {
        generatedAt: new Date().toISOString(),
        staleAfterMs: 5000,
        dataFreshness: "fresh",
        source: "live",
      },
      opsInstructions: [],
      matchingSuppressions: [],
    }));
    ports.overrides.set("getUnifiedDriverTask", async () => {
      throw new ApiClientError({
        statusCode: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
        message: "Not found",
        retryable: false,
        rawBody: JSON.stringify({
          error: { code: "DRIVER_TASK_VIEW_NOT_FOUND", message: "Not found" },
        }),
      });
    });
    ports.forwardedReject.mockImplementation(async () => {
      rejectedDone = true;
      return {
        action: "reject",
        outcome: "rejected",
        driverMessage: "已婉拒這筆訂單。",
        taskView: null,
        actionReceipt: {
          actionId: "act-fwd-rej-1",
          auditId: "aud-fwd-rej-1",
          resourceType: "forwarded_order",
          resourceId: "FWD-rej-001",
          status: "completed",
          message: "已婉拒這筆訂單。",
        },
        managementCorrelationIds: {
          mirrorOrderId: "FWD-rej-001",
          reconciliationJobId: null,
        },
      };
    });

    const renderer1 = await mount(Trip);
    press(renderer1, "婉拒平台訂單");
    await flush();
    press(renderer1, "確認婉拒");
    await flush();

    const afterReject = visible(renderer1);
    expect(afterReject).not.toContain("找不到所選任務");
    expect(afterReject).toContain("aud-fwd-rej-1");
    expect(afterReject).toContain("已婉拒這筆訂單");
    expect(afterReject).not.toContain("來源平台已取消訂單，請勿繼續接送");
    expect(afterReject).not.toContain("來源平台已取消");
    expect(afterReject).not.toContain("平台已取消");
    const offerButtons = renderer1.root.findAll(
      (node) =>
        (node.type === "TouchableOpacity" || node.type === "Pressable") &&
        (buttonText(node).includes("接受平台訂單") ||
          buttonText(node).includes("婉拒平台訂單")),
    );
    expect(offerButtons).toHaveLength(0);

    // Switching to an actually nonexistent task clears preserved state and shows genuine not-found
    ports.params = { taskId: "FWD-missing-999" };
    await act(async () => {
      (
        renderer1 as unknown as { update: (el: React.ReactElement) => void }
      ).update(<Trip />);
    });
    await flush();
    const afterSwitch = visible(renderer1);
    expect(afterSwitch).not.toContain("aud-fwd-rej-1");
    expect(afterSwitch).toContain("找不到所選任務");

    // Re-reject on a fresh task and verify protected cache clear wipes preserved state & receipt
    rejectedDone = false;
    ports.params = { taskId: "FWD-rej-001" };
    await act(async () => {
      (
        renderer1 as unknown as { update: (el: React.ReactElement) => void }
      ).update(<Trip />);
    });
    await flush();
    press(renderer1, "婉拒平台訂單");
    await flush();
    press(renderer1, "確認婉拒");
    await flush();
    expect(visible(renderer1)).toContain("aud-fwd-rej-1");

    await act(async () => {
      for (const handler of [...ports.cacheClearHandlers]) {
        handler({ reason: "logout" });
      }
    });
    await flush();
    expect(visible(renderer1)).not.toContain("aud-fwd-rej-1");
  });

  it("recovers live broadcasted offer on +15s poll after same-ID re-dispatch and keeps reject receipt during post-reject owned list transient failure (R3-C)", async () => {
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
      ],
    });
    vi.setSystemTime(new Date("2026-12-14T02:00:00.000Z"));
    ports.params = { taskId: "FWD-rej-001" };

    let failOwnedList = false;
    let offerPhase: "initial" | "empty_after_reject" | "redispatched" =
      "initial";
    ports.overrides.set("listDriverTasksWithMeta", async () => {
      if (failOwnedList) {
        throw new TypeError("Network request failed");
      }
      return {
        items: [],
        refresh: {
          generatedAt: "2026-12-14T02:00:00.000Z",
          staleAfterMs: 5000,
          dataFreshness: "fresh",
          source: "live",
        },
      };
    });
    const makeBroadcastItem = (generatedAt: string) => ({
      taskId: "FWD-rej-001",
      orderId: "FWD-rej-001",
      orderDomain: "forwarded",
      sourcePlatform: "forwarder_sandbox",
      platformDisplayName: "Forwarder Sandbox",
      externalOrderId: "SBX-REJ-1",
      localStatus: "broadcasted",
      driverActionState: "action_required",
      allowedActions: ["accept", "reject"],
      availableActions: [
        { action: "accept", enabled: true, riskLevel: "low" },
        {
          action: "reject",
          enabled: true,
          riskLevel: "medium",
          requiresReason: false,
        },
      ],
      routeLocked: true,
      requiresManualFallback: false,
      requiresReauth: false,
      syncIssueSummary: null,
      blockingReason: null,
      pickupSummary: "台北車站",
      dropoffSummary: "松山機場",
      refresh: {
        generatedAt,
        staleAfterMs: 5000,
        dataFreshness: "fresh",
        source: "live",
      },
    });
    ports.overrides.set("listUnifiedDriverTasksWithMeta", async () => ({
      items:
        offerPhase === "initial"
          ? [makeBroadcastItem("2026-12-14T02:00:00.000Z")]
          : offerPhase === "redispatched"
            ? [makeBroadcastItem("2026-12-14T02:00:15.000Z")]
            : [],
      refresh: {
        generatedAt:
          offerPhase === "redispatched"
            ? "2026-12-14T02:00:15.000Z"
            : "2026-12-14T02:00:00.000Z",
        staleAfterMs: 5000,
        dataFreshness: "fresh",
        source: "live",
      },
      opsInstructions: [],
      matchingSuppressions: [],
    }));
    ports.overrides.set("getUnifiedDriverTask", async () => {
      throw new ApiClientError({
        statusCode: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
        message: "Not found",
        retryable: false,
        rawBody: JSON.stringify({
          error: { code: "DRIVER_TASK_VIEW_NOT_FOUND", message: "Not found" },
        }),
      });
    });
    ports.forwardedReject.mockImplementation(async () => {
      offerPhase = "empty_after_reject";
      failOwnedList = true;
      return {
        action: "reject",
        outcome: "rejected",
        driverMessage: "已婉拒這筆訂單。",
        taskView: null,
        actionReceipt: {
          actionId: "act-fwd-rej-1",
          auditId: "aud-fwd-rej-1",
          resourceType: "forwarded_order",
          resourceId: "FWD-rej-001",
          status: "completed",
          message: "已婉拒這筆訂單。",
        },
        managementCorrelationIds: {
          mirrorOrderId: "FWD-rej-001",
          reconciliationJobId: null,
        },
      };
    });
    ports.forwardedAccept.mockResolvedValue({
      action: "accept",
      outcome: "accept_pending",
      driverMessage: "已送出接單請求。",
      taskView: null,
      actionReceipt: {
        actionId: "act-fwd-acc-2",
        auditId: "aud-fwd-acc-2",
        resourceType: "forwarded_order",
        resourceId: "FWD-rej-001",
        status: "accepted",
        message: "已送出接單請求。",
      },
      managementCorrelationIds: {
        mirrorOrderId: "FWD-rej-001",
        reconciliationJobId: null,
      },
    });

    const renderer = await mount(Trip);
    press(renderer, "婉拒平台訂單");
    await flush();
    press(renderer, "確認婉拒");
    await flush();

    // Post-reject load where listDriverTasksWithMeta throws TypeError:
    // must keep details & aud-fwd-rej-1 visible, not report platform cancelled, and keep old offer actions locked/hidden
    const afterRejectWithOwnedError = visible(renderer);
    expect(afterRejectWithOwnedError).toContain("台北車站");
    expect(afterRejectWithOwnedError).toContain("aud-fwd-rej-1");
    expect(afterRejectWithOwnedError).toContain("已婉拒");
    expect(afterRejectWithOwnedError).not.toContain("來源平台已取消");
    expect(afterRejectWithOwnedError).not.toContain("平台已取消");
    expect(
      renderer.root.findAll(
        (node) =>
          (node.type === "TouchableOpacity" || node.type === "Pressable") &&
          buttonText(node).includes("接受平台訂單"),
      ),
    ).toHaveLength(0);

    // Next +15s poll succeeds and backend re-dispatches the same FWD-rej-001 as broadcasted
    failOwnedList = false;
    offerPhase = "redispatched";
    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    await flush();

    const afterRedispatch = visible(renderer);
    expect(afterRedispatch).toContain("接受平台訂單");
    expect(afterRedispatch).toContain("婉拒平台訂單");
    expect(afterRedispatch).not.toContain("aud-fwd-rej-1");
    expect(afterRedispatch).not.toContain("已婉拒這筆訂單");

    press(renderer, "接受平台訂單");
    await flush();
    expect(ports.forwardedAccept).toHaveBeenCalledWith("FWD-rej-001");
    expect(visible(renderer)).toContain("aud-fwd-acc-2");
  });

  it("lets newly active suppression from getPlatformPresence override earlier enabled accept descriptor on Trip while preserving reject and accepted progression (R2-E)", async () => {
    const { task, order } = routeFixture("pending_acceptance");
    const acceptTaskSpy = vi.fn(async () => ({ ...task, status: "accepted" }));
    ports.overrides.set("acceptTask", acceptTaskSpy);
    ports.overrides.set("listDriverTasksWithMeta", async () => ({
      items: [
        {
          ...task,
          acceptedAt: null,
          availableActions: [
            { action: "accept", enabled: true, riskLevel: "low" },
            {
              action: "reject",
              enabled: true,
              riskLevel: "medium",
              requiresReason: true,
            },
          ],
        },
      ],
      refresh: {
        generatedAt: "2026-12-14T03:00:00.000Z",
        staleAfterMs: 5000,
        dataFreshness: "fresh",
        source: "live",
      },
      matchingSuppressions: [],
      opsInstructions: [],
    }));
    ports.overrides.set("listUnifiedDriverTasksWithMeta", async () => ({
      items: [
        {
          taskId: task.taskId,
          orderId: task.orderId,
          orderDomain: "owned",
          sourcePlatform: "drts",
          localStatus: "pending_acceptance",
          driverActionState: "action_required",
          allowedActions: ["accept", "reject"],
          availableActions: [
            { action: "accept", enabled: true, riskLevel: "low" },
            {
              action: "reject",
              enabled: true,
              riskLevel: "medium",
              requiresReason: true,
            },
          ],
          routeLocked: false,
          requiresManualFallback: false,
          requiresReauth: false,
          syncIssueSummary: null,
          blockingReason: null,
        },
      ],
      refresh: {
        generatedAt: "2026-12-14T03:00:00.000Z",
        staleAfterMs: 5000,
        dataFreshness: "fresh",
        source: "live",
      },
      matchingSuppressions: [],
      opsInstructions: [],
    }));
    ports.overrides.set("getPlatformPresence", async () => ({
      driverId: ports.settings.driverId,
      presences: [],
      adapterStatuses: [],
      matchingSuppressions: [
        {
          suppressionId: "incident:INC-LATE-HOLD-1",
          driverId: ports.settings.driverId,
          platformCode: null,
          reason: "incident_hold",
          reasonMessage: "Late incident hold arrived",
          status: "active",
          createdAt: "2026-12-14T03:00:01.000Z",
          releasedAt: null,
          createdByActorId: "ops-1",
          expiresAt: "2099-12-15T00:00:00.000Z",
          releaseAction: null,
          auditId: "aud-late-hold-1",
        },
      ],
      opsInstructions: [],
      refresh: {
        generatedAt: "2026-12-14T03:00:01.000Z",
        staleAfterMs: 5000,
        dataFreshness: "fresh",
        source: "live",
      },
    }));
    ports.overrides.set("getDriverTaskOrder", async () => order);

    const renderer = await mount(Trip);
    expect(visible(renderer)).toContain("Late incident hold arrived");

    const acceptButtons = renderer.root.findAll(
      (node) =>
        (node.type === "TouchableOpacity" || node.type === "Pressable") &&
        buttonText(node).includes("接受任務"),
    );
    expect(acceptButtons.length).toBeGreaterThan(0);
    for (const btn of acceptButtons) {
      expect(btn.props.disabled).toBe(true);
      if (typeof btn.props.onPress === "function") {
        const handler = btn.props.onPress as () => unknown;
        await act(async () => {
          void handler();
        });
        await flush();
      }
    }
    expect(acceptTaskSpy).not.toHaveBeenCalled();

    const rejectButtons = renderer.root.findAll(
      (node) =>
        (node.type === "TouchableOpacity" || node.type === "Pressable") &&
        buttonText(node).includes("婉拒"),
    );
    expect(rejectButtons.some((btn) => btn.props.disabled !== true)).toBe(true);

    // Accepted owned task still allows depart progression under active suppression
    const acceptedFixture = routeFixture("accepted");
    ports.overrides.set("listDriverTasksWithMeta", async () => ({
      items: [acceptedFixture.task],
    }));
    ports.overrides.set("listUnifiedDriverTasksWithMeta", async () => ({
      items: [],
    }));
    const acceptedRenderer = await mount(Trip);
    press(acceptedRenderer, "前往接送點");
    await flush();
    expect(ports.requests.some((req) => req.method === "departTask")).toBe(
      true,
    );
  });

  it("scopes Trip ActionReceipt to selected task & identity, ignores late A responses after switching to B, and clears receipts/refresh on protected cache clear (Finding 6)", async () => {
    const fixtureA = routeFixture("pending_acceptance");
    const taskA = {
      ...fixtureA.task,
      taskId: "task-A",
      orderId: "order-A",
      acceptedAt: null,
    };
    const orderA = { ...fixtureA.order, orderId: "order-A" };
    const taskB = {
      ...fixtureA.task,
      taskId: "task-B",
      orderId: "order-B",
      status: "accepted",
    };
    const orderB = { ...fixtureA.order, orderId: "order-B" };

    ports.params = { taskId: "task-A" };
    ports.overrides.set("listDriverTasks", async () => [taskA, taskB]);
    ports.overrides.set("getDriverTaskOrder", async (id: unknown) =>
      id === "task-B" ? orderB : orderA,
    );
    const acceptDeferred = deferred<unknown>();
    ports.overrides.set("acceptTask", async () => acceptDeferred.promise);

    const renderer = await mount(Trip);
    const acceptBtn = renderer.root.findAll(
      (node) =>
        (node.type === "TouchableOpacity" || node.type === "Pressable") &&
        typeof node.props.onPress === "function" &&
        buttonText(node).includes("接受任務"),
    )[0]!;
    expect(acceptBtn).toBeDefined();

    // Start accepting A, then switch to B before A resolves
    const acceptHandlerA1 = acceptBtn.props.onPress as () => unknown;
    await act(async () => {
      void acceptHandlerA1();
    });
    ports.params = { taskId: "task-B" };
    // Trigger rerender of the SAME mounted Trip instance with new params
    await act(async () => {
      // ReactTestRenderer.update keeps the same component instance mounted
      (
        renderer as unknown as { update: (el: React.ReactElement) => void }
      ).update(<Trip />);
    });
    await flush();

    // Now settle delayed A accept response
    acceptDeferred.resolve({
      ...taskA,
      status: "accepted",
      actionReceipt: {
        actionId: "act-A",
        auditId: "aud-task-A-only",
        resourceType: "driver_task",
        resourceId: "task-A",
        status: "completed",
        message: "Task task-A accepted.",
      },
    });
    await flush();
    expect(visible(renderer)).not.toContain("aud-task-A-only");

    // Verify immediate A accept shows on A, then disappears upon switch to B
    ports.params = { taskId: "task-A" };
    ports.overrides.set("acceptTask", async () => ({
      ...taskA,
      status: "accepted",
      actionReceipt: {
        actionId: "act-A2",
        auditId: "aud-task-A-visible",
        resourceType: "driver_task",
        resourceId: "task-A",
        status: "completed",
        message: "Task task-A accepted.",
      },
    }));
    await act(async () => {
      (
        renderer as unknown as { update: (el: React.ReactElement) => void }
      ).update(<Trip />);
    });
    await flush();
    const acceptBtnA = renderer.root.findAll(
      (node) =>
        (node.type === "TouchableOpacity" || node.type === "Pressable") &&
        typeof node.props.onPress === "function" &&
        buttonText(node).includes("接受任務"),
    )[0]!;
    const acceptHandlerA2 = acceptBtnA.props.onPress as () => unknown;
    await act(async () => {
      void acceptHandlerA2();
    });
    await flush();
    expect(visible(renderer)).toContain("aud-task-A-visible");

    // Switch to B -> receipt for A must disappear
    ports.params = { taskId: "task-B" };
    await act(async () => {
      (
        renderer as unknown as { update: (el: React.ReactElement) => void }
      ).update(<Trip />);
    });
    await flush();
    expect(visible(renderer)).not.toContain("aud-task-A-visible");

    // Protected cache clear clears Presence and Sos receipts/refresh metadata
    ports.overrides.set("getPlatformPresence", async () => ({
      driverId: ports.settings.driverId,
      presences: [
        {
          driverId: ports.settings.driverId,
          platformCode: "uber",
          accountId: "uber-1",
          status: "offline",
          eligibility: "eligible",
          tokenExpiresAt: null,
          reauthRequired: false,
          lastOnlineAt: null,
          lastOfflineAt: null,
          lastHeartbeatAt: null,
          updatedAt: "2026-12-14T00:00:00.000Z",
          bindingState: "bound_offline",
          availableActions: [
            { action: "go_online", enabled: true, riskLevel: "low" },
          ],
        },
      ],
      adapterStatuses: [],
      matchingSuppressions: [],
      opsInstructions: [],
      refresh: {
        generatedAt: "2026-12-14T01:00:00.000Z",
        staleAfterMs: 5000,
        dataFreshness: "fresh",
        source: "live",
      },
    }));
    ports.overrides.set("setPlatformOnline", async () => ({
      driverId: ports.settings.driverId,
      platformCode: "uber",
      accountId: "uber-1",
      status: "online",
      eligibility: "eligible",
      tokenExpiresAt: null,
      reauthRequired: false,
      lastOnlineAt: "2026-12-14T01:01:00.000Z",
      lastOfflineAt: null,
      lastHeartbeatAt: null,
      updatedAt: "2026-12-14T01:01:00.000Z",
      actionReceipt: {
        actionId: "act-pres-1",
        auditId: "aud-pres-clear-1",
        resourceType: "platform_presence",
        resourceId: "uber",
        status: "completed",
        message: "Uber online.",
      },
    }));
    const presenceRenderer = await mount(Presence);
    press(presenceRenderer, "上線");
    await flush();
    press(presenceRenderer, "確認切換平台上線");
    await flush();
    expect(visible(presenceRenderer)).toContain("aud-pres-clear-1");
    await act(async () => {
      for (const handler of [...ports.cacheClearHandlers]) {
        handler({ reason: "session_ended" });
      }
    });
    expect(visible(presenceRenderer)).not.toContain("aud-pres-clear-1");

    // Sos protected cache clear must clear receipt and readbackRefresh even when undelivered SOS exists
    ports.overrides.set("getDriverSosContext", async () => ({
      driverId: ports.settings.driverId,
      activeTask: null,
      activeOrder: null,
      recentEvents: [],
      refresh: {
        generatedAt: "2026-12-14T02:00:00.000Z",
        staleAfterMs: 5000,
        dataFreshness: "fresh",
        source: "live",
      },
    }));
    ports.overrides.set("submitDriverSosEvent", async () => ({
      event: {
        sosEventId: "sos-clear-1",
        incidentId: "INC-SOS-CLR-1",
        driverId: ports.settings.driverId,
        orderId: null,
        taskId: null,
        clientEventId: "client-sos-clear-1",
        eventNo: "SOS-CLEAR-1",
        eventType: "panic_button",
        severity: "critical",
        status: "submitted",
        description: "SOS triggered",
        location: null,
        originalTriggeredAt: "2026-12-14T02:00:00.000Z",
        serverReceivedAt: "2026-12-14T02:00:01.000Z",
        fleetReportConfirmedAt: "2026-12-14T02:00:01.000Z",
        dutyAcknowledgement: {
          acknowledgedByActorId: null,
          acknowledgedAt: null,
          channel: null,
        },
        falseAlarm: {
          dismissed: false,
          dismissedAt: null,
          note: null,
        },
        createdAt: "2026-12-14T02:00:01.000Z",
        updatedAt: "2026-12-14T02:00:01.000Z",
      },
      receipt: {
        sosEventId: "sos-clear-1",
        incidentId: "INC-SOS-CLR-1",
        clientEventId: "client-sos-clear-1",
        eventNo: "SOS-CLEAR-1",
        duplicate: false,
        serverReceivedAt: "2026-12-14T02:00:01.000Z",
        fleetReportConfirmedAt: "2026-12-14T02:00:01.000Z",
      },
      actionReceipt: {
        actionId: "act-sos-1",
        auditId: "aud-sos-clear-1",
        resourceType: "sos_event",
        resourceId: "sos-clear-1",
        status: "completed",
        message: "SOS recorded.",
      },
    }));
    const sosRenderer = await mount(Sos);
    const sosBtn = sosRenderer.root.findAll(
      (node) =>
        (node.type === "TouchableOpacity" || node.type === "Pressable") &&
        typeof node.props.onLongPress === "function" &&
        (node.props.accessibilityLabel === "長按確認求援" ||
          buttonText(node).includes("求援")),
    )[0];
    expect(sosBtn).toBeDefined();
    const longPressSos = sosBtn!.props.onLongPress as () => unknown;
    await act(async () => {
      void longPressSos();
    });
    await flush();
    expect(visible(sosRenderer)).toContain("SOS-CLEAR-1");
    expect(visible(sosRenderer)).toContain("aud-sos-clear-1");
    await act(async () => {
      for (const handler of [...ports.cacheClearHandlers]) {
        handler({ reason: "session_ended" });
      }
    });
    expect(visible(sosRenderer)).not.toContain("aud-sos-clear-1");
    expect(visible(sosRenderer)).not.toContain("SOS-CLEAR-1");
  });

  it("preserves matchingSuppressions, opsInstructions, and refresh on Cockpit when task-views degrades to listDriverTasksWithMeta (R2-F)", async () => {
    ports.overrides.set("listUnifiedDriverTasksWithMeta", async () => {
      throw new Error("task-views unavailable");
    });
    ports.overrides.set("listUnifiedDriverTasks", async () => {
      throw new Error("task-views unavailable");
    });
    ports.overrides.set("listDriverTasksWithMeta", async () => ({
      items: [],
      matchingSuppressions: [
        {
          suppressionId: "incident:INC-COCKPIT-FB-1",
          driverId: ports.settings.driverId,
          platformCode: null,
          reason: "incident_hold",
          reasonMessage: "Cockpit degraded hold active",
          status: "active",
          createdAt: "2026-12-14T00:00:00.000Z",
          releasedAt: null,
          createdByActorId: "ops-1",
          expiresAt: "2026-12-15T00:00:00.000Z",
          releaseAction: null,
          auditId: "aud-cockpit-fb-1",
        },
      ],
      opsInstructions: [
        {
          instructionId: "inst:suppression:incident:INC-COCKPIT-FB-1",
          kind: "incident_hold",
          severity: "critical",
          title: "Incident matching hold active",
          message: "Cockpit degraded instruction visible",
          driverId: ports.settings.driverId,
          platformCode: null,
          effectiveAt: "2026-12-14T00:00:00.000Z",
          expiresAt: "2026-12-15T00:00:00.000Z",
          availableActions: [],
        },
      ],
      refresh: {
        generatedAt: "2026-12-14T04:15:00.000Z",
        staleAfterMs: 5000,
        dataFreshness: "fresh",
        source: "live",
      },
    }));

    const renderer = await mount(Cockpit);
    const text = visible(renderer);
    expect(text).toContain("Cockpit degraded hold active");
    expect(text).toContain("Cockpit degraded instruction visible");
    expect(text).toContain("aud-cockpit-fb-1");
    expect(text).toContain(
      new Date("2026-12-14T04:15:00.000Z").toLocaleString("zh-TW"),
    );
  });

  it("renders task reauth_required on Jobs/Trip, hides unsupported instruction buttons, routes Trip platform actions to /platform-presence confirmation, and opens confirmation on Presence (R3-D)", async () => {
    const taskViewReauth = {
      taskId: "FWD-reauth-001",
      orderId: "FWD-reauth-001",
      orderDomain: "forwarded" as const,
      sourcePlatform: "forwarder_sandbox" as const,
      platformDisplayName: "Forwarder Sandbox",
      externalOrderId: "SBX-REAUTH-1",
      localStatus: "broadcasted",
      driverActionState: "blocked" as const,
      allowedActions: [],
      availableActions: [
        {
          action: "accept",
          enabled: false,
          riskLevel: "low" as const,
          disabledReasonCode: "PLATFORM_REAUTH_REQUIRED",
        },
        {
          action: "reject",
          enabled: false,
          riskLevel: "medium" as const,
          disabledReasonCode: "PLATFORM_REAUTH_REQUIRED",
        },
      ],
      routeLocked: true,
      requiresManualFallback: false,
      requiresReauth: true,
      syncIssueSummary: null,
      blockingReason: "Forwarder sandbox token expired",
      pickupSummary: "台北車站",
      dropoffSummary: "松山機場",
      opsInstructions: [
        {
          instructionId: "inst:task:FWD-reauth-001:reauth_required",
          kind: "reauth_required" as const,
          severity: "warning" as const,
          title: "Re-authentication required (forwarder_sandbox)",
          message: "Forwarder sandbox token expired",
          driverId: ports.settings.driverId,
          platformCode: "forwarder_sandbox",
          taskId: "FWD-reauth-001",
          orderId: "FWD-reauth-001",
          effectiveAt: "2026-12-14T04:20:00.000Z",
          expiresAt: null,
          availableActions: [],
        },
      ],
    };
    const presenceReauthInstructions = [
      {
        instructionId: `inst:platform:${ports.settings.driverId}:forwarder_sandbox:reauth_required`,
        kind: "reauth_required" as const,
        severity: "warning" as const,
        title: "Re-authentication required (forwarder_sandbox)",
        message:
          "Platform forwarder_sandbox requires re-authentication before accepting orders.",
        driverId: ports.settings.driverId,
        platformCode: "forwarder_sandbox",
        effectiveAt: "2026-12-14T04:20:00.000Z",
        expiresAt: null,
        availableActions: [
          {
            action: "go_offline",
            enabled: true,
            riskLevel: "low" as const,
            requiresConfirmation: true,
          },
          {
            action: "unbind",
            enabled: true,
            riskLevel: "high" as const,
            requiresConfirmation: true,
            requiresReason: true,
          },
          {
            action: "unsupported_noop",
            enabled: true,
            riskLevel: "low" as const,
          },
        ],
      },
    ];
    const presenceRecord = {
      platformCode: "forwarder_sandbox",
      driverId: ports.settings.driverId,
      status: "online",
      bindingState: "reauth_required",
      accountId: "acc-sandbox-1",
      bindingEpoch: "ep-1",
      eligibility: "reauth_required",
      reauthRequired: true,
      updatedAt: "2026-12-14T04:20:00.000Z",
      availableActions: [
        {
          action: "go_offline",
          enabled: true,
          riskLevel: "low",
          requiresConfirmation: true,
        },
        {
          action: "unbind",
          enabled: true,
          riskLevel: "high",
          requiresConfirmation: true,
          requiresReason: true,
        },
      ],
    };

    ports.overrides.set("listDriverTasksWithMeta", async () => ({
      items: [],
      refresh: {
        generatedAt: "2026-12-14T04:20:00.000Z",
        staleAfterMs: 5000,
        dataFreshness: "fresh",
        source: "live",
      },
      matchingSuppressions: [],
      opsInstructions: [],
    }));
    ports.overrides.set("listUnifiedDriverTasksWithMeta", async () => ({
      items: [taskViewReauth],
      refresh: {
        generatedAt: "2026-12-14T04:20:00.000Z",
        staleAfterMs: 5000,
        dataFreshness: "fresh",
        source: "live",
      },
      matchingSuppressions: [],
      opsInstructions: taskViewReauth.opsInstructions,
    }));
    ports.overrides.set("getPlatformPresence", async () => ({
      driverId: ports.settings.driverId,
      presences: [presenceRecord],
      adapterStatuses: [],
      matchingSuppressions: [],
      opsInstructions: presenceReauthInstructions,
      refresh: {
        generatedAt: "2026-12-14T04:20:00.000Z",
        staleAfterMs: 5000,
        dataFreshness: "fresh",
        source: "live",
      },
    }));

    // 1. Jobs renders task-level reauth_required instruction
    const jobsRenderer = await mount(Jobs);
    expect(visible(jobsRenderer)).toContain("Forwarder sandbox token expired");

    // 2. Trip renders task + platform reauth_required, filters unsupported_noop, and routes go_offline/unbind to /platform-presence
    ports.params = { taskId: "FWD-reauth-001" };
    const tripRenderer = await mount(Trip);
    const tripText = visible(tripRenderer);
    expect(tripText).toContain("Forwarder sandbox token expired");
    expect(tripText).toContain("go_offline");
    expect(tripText).toContain("unbind");
    expect(tripText).not.toContain("unsupported_noop");

    press(tripRenderer, "go_offline");
    await flush();
    expect(ports.router.push).toHaveBeenCalledWith({
      pathname: "/platform-presence",
      params: { platformCode: "forwarder_sandbox", action: "go_offline" },
    });

    press(tripRenderer, "unbind");
    await flush();
    expect(ports.router.push).toHaveBeenCalledWith({
      pathname: "/platform-presence",
      params: { platformCode: "forwarder_sandbox", action: "unbind" },
    });

    // 3. Opening PlatformPresence with { platformCode, action: "unbind" } opens confirmation dialog without auto-submitting
    const unbindSpy = vi.fn(async () => presenceRecord);
    ports.overrides.set("post", unbindSpy);
    ports.params = { platformCode: "forwarder_sandbox", action: "unbind" };
    const presenceRenderer = await mount(Presence);
    const presenceText = visible(presenceRenderer);
    expect(presenceText).toContain("解除綁定");
    expect(presenceText).toContain("確認");
    expect(unbindSpy).not.toHaveBeenCalled();
  });

  it("never downgrades an owned trip to forwarded when listDriverTasks fails initially or on +15s poll while listUnifiedDriverTasks returns orderDomain=owned, sourcePlatform=drts (R4-D)", async () => {
    vi.useFakeTimers();
    const { task, order } = routeFixture("on_trip");
    const ownedUnifiedView = {
      taskId: task.taskId,
      orderId: order.orderId,
      orderDomain: "owned",
      sourcePlatform: "drts",
      platformDisplayName: "DRTS 自營",
      externalOrderId: null,
      nativeStatus: null,
      localStatus: "on_trip",
      driverActionState: "in_progress",
      allowedActions: ["complete"],
      availableActions: [
        { action: "complete", enabled: true, riskLevel: "medium" },
      ],
      routeLocked: false,
      fareAuthority: "drts",
      settlementAuthority: "drts",
      driverPayoutAuthority: "drts",
      requiresManualFallback: false,
      requiresReauth: false,
      syncIssueSummary: null,
      blockingReason: null,
      pickupSummary: order.pickup.address,
      dropoffSummary: order.dropoff.address,
      updatedAt: "2026-12-14T04:20:00.000Z",
    };

    // 1. Initial load when listDriverTasks throws TypeError("Network request failed")
    ports.overrides.set("listDriverTasksWithMeta", async () => {
      throw new TypeError("Network request failed");
    });
    ports.overrides.set("listUnifiedDriverTasksWithMeta", async () => ({
      items: [ownedUnifiedView],
      refresh: {
        generatedAt: new Date().toISOString(),
        staleAfterMs: 5000,
        dataFreshness: "fresh",
        source: "live",
      },
      opsInstructions: [],
      matchingSuppressions: [],
    }));
    const initialFailRenderer = await mount(Trip);
    expect(visible(initialFailRenderer)).not.toContain("平台已確認");

    // 2. Normal initial load -> fill proof draft -> +15s listDriverTasks fails while unified still returns owned/drts -> recover on next +15s poll
    let failOwnedList = false;
    ports.overrides.set("listDriverTasksWithMeta", async () => {
      if (failOwnedList) {
        throw new TypeError("Network request failed");
      }
      return {
        items: [structuredClone(task)],
        refresh: {
          generatedAt: new Date().toISOString(),
          staleAfterMs: 5000,
          dataFreshness: "fresh",
          source: "live",
        },
        opsInstructions: [],
        matchingSuppressions: [],
      };
    });
    ports.overrides.set("getDriverTaskOrder", async () =>
      structuredClone(order),
    );

    const renderer = await mount(Trip);
    expect(visible(renderer)).toContain("台北舊上車地址");
    expect(visible(renderer)).toContain("真實中途站");
    const input = renderer.root
      .findAllByType("TextInput" as React.ElementType)
      .find((node) => typeof node.props.onChangeText === "function");
    expect(input).toBeDefined();
    act(() => {
      (input!.props.onChangeText as (value: string) => void)(
        "owned-proof-draft-keep",
      );
    });

    // +15s poll: only listDriverTasks fails
    failOwnedList = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    await flush();

    const duringFailText = visible(renderer);
    expect(duringFailText).not.toContain("平台已確認");
    expect(duringFailText).toContain("台北舊上車地址");
    expect(duringFailText).toContain("真實中途站");
    expect(
      renderer.root
        .findAllByType("TextInput" as React.ElementType)
        .some((node) => node.props.value === "owned-proof-draft-keep"),
    ).toBe(true);

    // +15s recovery poll: listDriverTasks + getDriverTaskOrder succeed
    failOwnedList = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    await flush();

    const afterRecoverText = visible(renderer);
    expect(afterRecoverText).not.toContain("平台已確認");
    expect(afterRecoverText).toContain("台北舊上車地址");
    expect(afterRecoverText).toContain("真實中途站");
    expect(
      renderer.root
        .findAllByType("TextInput" as React.ElementType)
        .some((node) => node.props.value === "owned-proof-draft-keep"),
    ).toBe(true);
  });

  it("applies platformCode and serviceBucket suppression scoping on Trip without letting grab_taiwan or charter hold block drts point_to_point accept (R4-G)", async () => {
    const { task, order } = routeFixture("pending_acceptance");
    const ownedOrder = { ...order, serviceBucket: "point_to_point" };
    const acceptTaskSpy = vi.fn(async () => ({ ...task, status: "accepted" }));
    ports.overrides.set("acceptTask", acceptTaskSpy);
    ports.overrides.set("getDriverTaskOrder", async () => ownedOrder);
    ports.overrides.set("listDriverTasksWithMeta", async () => ({
      items: [task],
      refresh: {
        generatedAt: new Date().toISOString(),
        staleAfterMs: 5000,
        dataFreshness: "fresh",
        source: "live",
      },
      opsInstructions: [],
      matchingSuppressions: [],
    }));
    ports.overrides.set("listUnifiedDriverTasksWithMeta", async () => ({
      items: [
        {
          taskId: task.taskId,
          orderId: order.orderId,
          orderDomain: "owned",
          sourcePlatform: "drts",
          localStatus: "pending_acceptance",
          driverActionState: "action_required",
          allowedActions: ["accept", "reject"],
          availableActions: [
            { action: "accept", enabled: true, riskLevel: "low" },
            {
              action: "reject",
              enabled: true,
              riskLevel: "medium",
              requiresReason: true,
            },
          ],
          routeLocked: false,
          requiresManualFallback: false,
          requiresReauth: false,
          syncIssueSummary: null,
          blockingReason: null,
        },
      ],
      refresh: {
        generatedAt: new Date().toISOString(),
        staleAfterMs: 5000,
        dataFreshness: "fresh",
        source: "live",
      },
      opsInstructions: [],
      matchingSuppressions: [],
    }));
    let activeHold: Record<string, unknown> = {
      suppressionId: "suppression:EXT-GRAB-1",
      driverId: ports.settings.driverId,
      platformCode: "grab_taiwan",
      serviceBucket: null,
      reason: "external_platform_suspension",
      reasonMessage: "Grab Taiwan hold",
      status: "active",
      createdAt: "2026-12-14T00:00:00.000Z",
      releasedAt: null,
      createdByActorId: "ops-1",
      expiresAt: "2099-12-15T00:00:00.000Z",
      releaseAction: null,
      auditId: "aud-grab-1",
    };
    ports.overrides.set("getPlatformPresence", async () => ({
      driverId: ports.settings.driverId,
      presences: [],
      adapterStatuses: [],
      matchingSuppressions: [activeHold],
      opsInstructions: [],
      refresh: {
        generatedAt: new Date().toISOString(),
        staleAfterMs: 5000,
        dataFreshness: "fresh",
        source: "live",
      },
    }));

    // 1. grab_taiwan suppression does NOT block drts owned accept
    const renderer1 = await mount(Trip);
    press(renderer1, "接受任務");
    await flush();
    expect(acceptTaskSpy).toHaveBeenCalledTimes(1);

    // 2. charter-scoped suppression does NOT block point_to_point
    activeHold = {
      ...activeHold,
      suppressionId: "ops:CHARTER-1",
      platformCode: null,
      serviceBucket: "charter",
      reason: "manual_ops_hold",
      reasonMessage: "Charter bucket hold",
    };
    const renderer2 = await mount(Trip);
    press(renderer2, "接受任務");
    await flush();
    expect(acceptTaskSpy).toHaveBeenCalledTimes(2);

    // 3. point_to_point-scoped suppression DOES block point_to_point accept
    activeHold = {
      ...activeHold,
      suppressionId: "ops:P2P-1",
      platformCode: null,
      serviceBucket: "point_to_point",
      reason: "manual_ops_hold",
      reasonMessage: "Point to point hold",
    };
    const renderer3 = await mount(Trip);
    const acceptButtons = renderer3.root.findAll(
      (node) =>
        (node.type === "TouchableOpacity" || node.type === "Pressable") &&
        buttonText(node).includes("接受任務"),
    );
    expect(acceptButtons.length).toBeGreaterThan(0);
    for (const btn of acceptButtons) {
      expect(btn.props.disabled).toBe(true);
    }
    expect(acceptTaskSpy).toHaveBeenCalledTimes(2);
  });
});
