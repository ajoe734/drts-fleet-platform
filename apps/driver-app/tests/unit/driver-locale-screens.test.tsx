import React from "react";
import { act, create } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  return {
    requests,
    settings,
    profile,
    overrides,
    client,
    router,
    storage,
    alerts: vi.fn(),
    location: vi.fn(),
    params: {} as Record<string, string>,
    provisioned: true,
    forwardedAccept: vi.fn(),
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
vi.mock("react-native-safe-area-context", () => ({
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
  registerProtectedCacheClearHandler: () => () => {},
  recoverDriverSessionFromApiError: async () => false,
  formatDriverError: (error: unknown, fallback: string) =>
    error instanceof Error ? error.message : fallback,
  getPendingDriverTaskCompletion: async () => null,
  replayPendingDriverTaskCompletion: async () => null,
  submitDriverTaskCompletion: vi.fn(),
  acceptForwardedDriverOffer: ports.forwardedAccept,
  rejectForwardedDriverOffer: vi.fn(),
  revokeDriverDeviceBinding: vi.fn(),
  registerDriverDevice: vi.fn(),
}));

import RootLayout from "../../app/_layout";
import Academy from "../../app/academy";
import { ModuleReader } from "../../components/academy/module-reader";
import { PlatformNoticeBanner } from "../../components/platform-notice-banner";
import Earnings from "../../app/earnings";
import Incident from "../../app/incident";
import Cockpit from "../../app/index";
import Jobs from "../../app/jobs";
import Leave from "../../app/leave";
import Onboarding from "../../app/onboarding";
import Presence from "../../app/platform-presence";
import SafetyOperator from "../../app/safety-operator";
import Settings from "../../app/settings";
import { DriverLeaveList } from "../../components/leave/driver-leave-list";
import {
  createDriverSosActiveCase,
  queueDriverSosSupplement,
  markDriverSosFalseAlarm,
} from "../../lib/driver-sos-outbox";
import { formatForwardedDriverActionMessage } from "../../lib/operational-labels";
import { DriverLeaveForm } from "../../components/leave/driver-leave-form";
import { DriverLeaveConflict } from "../../components/leave/driver-leave-conflict";
import {
  LeaveTypeChip,
  LeaveStatusChip,
} from "../../components/leave/leave-chips";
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
    ["incident", Incident, "緊急", "SOS"],
    ["cockpit", Cockpit, "工作台", "Workspace"],
    ["jobs", Jobs, "任務", "Task"],
    ["leave", Leave, "請假", "Leave"],
    ["onboarding", Onboarding, "工作台", "Workspace"],
    ["platform presence", Presence, "平台", "Platform"],
    ["safety operator", SafetyOperator, "安全", "Safety"],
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

  it("keeps the old language during pending/rejected Settings writes, then applies only the successful canonical ACK", async () => {
    const renderer = await mount(Settings);
    expect(
      renderer.root
        .findAllByType("Text" as React.ElementType)
        .some(
          (node) =>
            node.props.selectable === true &&
            node.children.join("") === ports.settings.driverId,
        ),
    ).toBe(true);
    const write = deferred<unknown>();
    ports.overrides.set("updateDriverSettings", () => write.promise);
    change(renderer, "zh-TW", "en");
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
    change(renderer, "zh-TW", "en");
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

  it("keeps the same canonical task/order, historical visited geometry, current future stops, proof draft and single 15-second refresh when switching locale", async () => {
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
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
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

  it("keeps leave draft reason/type/time raw while the real form, conflict panel and both canonical chips change language", async () => {
    const submitted = vi.fn();
    const renderer = await mount(() => (
      <>
        <DriverLeaveForm
          onSubmit={submitted}
          onCancel={() => {}}
          initialValues={{ leaveType: "personal", reason: "原始請假事由 中文" }}
        />
        <DriverLeaveConflict />
        <LeaveTypeChip type="personal" />
        <LeaveStatusChip status="pending" />
      </>
    ));
    const before = renderer.root
      .findAllByType("TextInput" as React.ElementType)
      .map((node) => node.props.value);
    expect(before).toContain("原始請假事由 中文");
    expect(visible(renderer)).toContain("事假");
    expect(visible(renderer)).toContain("待審核");
    await act(async () => {
      commitDriverLocale("en", ports.settings.driverId);
    });
    expect(
      renderer.root
        .findAllByType("TextInput" as React.ElementType)
        .map((node) => node.props.value),
    ).toEqual(before);
    expect(visible(renderer)).toContain("Personal");
    expect(visible(renderer)).toContain("Pending");
    expect(visible(renderer)).not.toContain("主管已完成審核決策");
    expect(submitted).not.toHaveBeenCalled();
  });

  it("does not translate the safety-operator canonical notes or write offline work when first mounted in English", async () => {
    commitDriverLocale("en", ports.settings.driverId);
    const renderer = await mount(SafetyOperator);
    const before = JSON.stringify(ports.requests);
    const raw = "前方施工車臨停，安全員人工接管通過施工窄口。";
    press(renderer, "Takeover");
    await flush();
    expect(
      renderer.root
        .findAllByType("TextInput" as React.ElementType)
        .some((node) => node.props.value === raw),
    ).toBe(true);
    await act(async () => {
      commitDriverLocale("zh-TW", ports.settings.driverId);
    });
    expect(
      renderer.root
        .findAllByType("TextInput" as React.ElementType)
        .some((node) => node.props.value === raw),
    ).toBe(true);
    expect(JSON.stringify(ports.requests)).toBe(before);
  });

  it("discards a delayed preference ACK after the normal owner lifetime changes away and back to the same Driver", async () => {
    const renderer = await mount(Settings);
    const write = deferred<unknown>();
    ports.overrides.set("updateDriverSettings", () => write.promise);
    change(renderer, "zh-TW", "en");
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
        <ModuleReader
          course={course}
          onStartQuiz={() => {}}
          onBack={() => {}}
        />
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
      handler("original-one-time-code");
    });
    const calls = JSON.stringify(ports.requests);
    await act(async () => {
      commitDriverLocale("en", ports.settings.driverId);
    });
    expect(
      renderer.root
        .findAllByType("TextInput" as React.ElementType)
        .some((node) => node.props.value === "original-one-time-code"),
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
    expect(
      renderer.root
        .findAllByType("TextInput" as React.ElementType)
        .some((node) => node.props.value === "en"),
    ).toBe(true);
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

  it("does not apply a second translation to raw errors passed into the actual nested leave list and form", async () => {
    ports.overrides.set("listDriverLeaves", async () => {
      throw new Error("取消");
    });
    const renderer = await mount(Leave);
    await act(async () => {
      commitDriverLocale("en", ports.settings.driverId);
    });
    expect(
      renderer.root
        .findAllByType("Text" as React.ElementType)
        .some((node) => node.children.join("") === "取消"),
    ).toBe(true);
    const nested = await mount(() => (
      <>
        <DriverLeaveList leaves={[]} error="取消" />
        <DriverLeaveForm
          onSubmit={async () => {}}
          onCancel={() => {}}
          serverError="工作台"
        />
      </>
    ));
    expect(
      nested.root
        .findAllByType("Text" as React.ElementType)
        .some((node) => node.children.join("") === "取消"),
    ).toBe(true);
    expect(
      nested.root
        .findAllByType("Text" as React.ElementType)
        .some((node) => node.children.join("") === "工作台"),
    ).toBe(true);
    expect(
      ports.requests.filter((row) => row.method === "listDriverLeaves"),
    ).toHaveLength(1);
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
    ).toBeGreaterThanOrEqual(2);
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
});
