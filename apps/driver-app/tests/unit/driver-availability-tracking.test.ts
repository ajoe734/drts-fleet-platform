import React from "react";
import { act, create } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface MountedNode {
  type: React.ElementType | string;
  props: Record<string, unknown>;
  children: Array<MountedNode | string | number> | null;
  findAll(predicate: (node: MountedNode) => boolean): MountedNode[];
}

interface MountedRenderer {
  root: MountedNode;
  unmount(): void;
}

type MockLocationObject = {
  coords: {
    latitude: number;
    longitude: number;
    accuracy: number | null;
  };
  timestamp: number;
};

type TaskHandler = (body: {
  data?: { locations?: MockLocationObject[] };
  error?: { message: string };
}) => Promise<void> | void;

const protectedCacheClearHandlers = vi.hoisted(
  () => new Set<() => Promise<void> | void>(),
);
const nativeState = vi.hoisted(() => ({
  osUpdatesRunning: false,
  taskDefined: false,
  taskHandler: null as TaskHandler | null,
  watchCallback: null as ((location: MockLocationObject) => void) | null,
  storage: new Map<string, string>(),
  params: {} as Record<string, string>,
  tasksResponse: [] as Array<Record<string, unknown>>,
  shiftsResponse: [] as Array<Record<string, unknown>>,
  activeTaskDetail: null as Record<string, unknown> | null,
  provisioned: true,
  driverId: "driver-avail-001",
  appStateListeners: new Set<(state: string) => void>(),
}));

const watchPositionAsync = vi.fn();
const removeSubscription = vi.fn();
const getForegroundPermissionsAsync = vi.fn();
const requestForegroundPermissionsAsync = vi.fn();
const getBackgroundPermissionsAsync = vi.fn();
const requestBackgroundPermissionsAsync = vi.fn();
const hasStartedLocationUpdatesAsync = vi.fn();
const startLocationUpdatesAsync = vi.fn();
const stopLocationUpdatesAsync = vi.fn();
const getLastKnownPositionAsync = vi.fn();
const getCurrentPositionAsync = vi.fn();
const enqueueDriverLocationEvent = vi.fn();
const flushDriverLocationQueue = vi.fn();
const initializeDriverLocationOfflineQueue = vi.fn();
const listShiftsMock = vi.fn();
const listDriverTasksMock = vi.fn();
const listUnifiedDriverTasksWithMetaMock = vi.fn();
const getDriverTaskMock = vi.fn();
const completeDriverTaskMock = vi.fn();
const getOrderMock = vi.fn();
const getPlatformPresenceMock = vi.fn();
const isFeatureEnabledMock = vi.fn();
const routerReplace = vi.fn();
const routerPush = vi.fn();
const alertMock = vi.fn();

vi.mock("@/lib/driver-location-offline-queue", () => ({
  enqueueDriverLocationEvent,
  flushDriverLocationQueue,
  initializeDriverLocationOfflineQueue,
}));

vi.mock("expo-secure-store", () => ({
  getItemAsync: async (key: string) => nativeState.storage.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    nativeState.storage.set(key, value);
  },
  deleteItemAsync: async (key: string) => {
    nativeState.storage.delete(key);
  },
}));

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: { apiBaseUrl: "https://example.test" },
    },
  },
}));

vi.mock("expo-linking", () => ({ openURL: vi.fn() }));
vi.mock("expo-image-picker", () => ({
  launchImageLibraryAsync: vi.fn(),
  requestCameraPermissionsAsync: vi.fn(),
  requestMediaLibraryPermissionsAsync: vi.fn(),
  MediaTypeOptions: { Images: "Images" },
}));

vi.mock("expo-location", () => ({
  Accuracy: { Balanced: "balanced" },
  ActivityType: { AutomotiveNavigation: "automotive-navigation" },
  getForegroundPermissionsAsync,
  requestForegroundPermissionsAsync,
  getBackgroundPermissionsAsync,
  requestBackgroundPermissionsAsync,
  hasStartedLocationUpdatesAsync,
  startLocationUpdatesAsync,
  stopLocationUpdatesAsync,
  getLastKnownPositionAsync,
  getCurrentPositionAsync,
  watchPositionAsync,
}));

vi.mock("expo-task-manager", () => ({
  isTaskDefined: vi.fn(() => nativeState.taskDefined),
  defineTask: vi.fn((_name: string, handler: TaskHandler) => {
    nativeState.taskDefined = true;
    nativeState.taskHandler = handler;
  }),
}));

vi.mock("react-native-maps", () => ({
  default: "MapView",
  Marker: "Marker",
  PROVIDER_GOOGLE: "google",
}));

vi.mock("@expo/vector-icons", () => ({ Ionicons: "Ionicons" }));
vi.mock("react-native-reanimated", () => ({}));
vi.mock("expo-status-bar", () => ({ StatusBar: "StatusBar" }));
vi.mock("@react-navigation/native", () => ({
  ThemeProvider: (props: { children?: React.ReactNode }) =>
    React.createElement("ThemeProvider", props, props.children),
}));
vi.mock("react-native-safe-area-context", async () => ({
  SafeAreaInsetsContext: (await import("react")).createContext(null),
  SafeAreaView: "SafeAreaView",
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

vi.mock("expo-router", () => {
  const MockScreen = (props: { name: string }) =>
    React.createElement("Tabs.Screen", props);
  const MockTabs = (props: { children?: React.ReactNode }) =>
    React.createElement("Tabs", props, props.children);
  MockTabs.Screen = MockScreen;

  return {
    Tabs: MockTabs,
    Redirect: "Redirect",
    useRouter: () => ({
      push: routerPush,
      replace: routerReplace,
      back: vi.fn(),
      canDismiss: () => false,
      dismissAll: vi.fn(),
    }),
    useLocalSearchParams: () => nativeState.params,
    useSegments: () => ["index"],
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
    UIManager: { hasViewManagerConfig: () => false },
    TurboModuleRegistry: { get: () => null },
    Platform: {
      OS: "android",
      select: (value: Record<string, unknown>) =>
        value.android ?? value.default,
    },
    StyleSheet: {
      create: <T>(value: T) => value,
      absoluteFillObject: {},
      hairlineWidth: 1,
    },
    Alert: { alert: alertMock },
    Linking: {
      canOpenURL: async () => true,
      openURL: vi.fn(),
      openSettings: vi.fn(),
    },
    AppState: {
      currentState: "active",
      addEventListener: (_type: string, listener: (state: string) => void) => {
        nativeState.appStateListeners.add(listener);
        return {
          remove: () => nativeState.appStateListeners.delete(listener),
        };
      },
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

vi.mock("@/lib/api-client", () => ({
  getDriverClient: () => ({
    listDriverTasks: listDriverTasksMock,
    listUnifiedDriverTasksWithMeta: listUnifiedDriverTasksWithMetaMock,
    getDriverTask: getDriverTaskMock,
    getDriverTaskOrder: getOrderMock,
    getOrder: getOrderMock,
    listShifts: listShiftsMock,
    getPlatformPresence: getPlatformPresenceMock,
    isFeatureEnabled: isFeatureEnabledMock,
  }),
  getDriverId: () => nativeState.driverId,
  getDriverIdentityIssue: () => null,
  isDriverIdentityHydrated: () => true,
  isDriverIdentityProvisioned: () => nativeState.provisioned,
  initializeDriverIdentity: async () => {},
  registerProtectedCacheClearHandler: (handler: () => Promise<void> | void) => {
    protectedCacheClearHandlers.add(handler);
    return () => {
      protectedCacheClearHandlers.delete(handler);
    };
  },
  formatDriverError: (error: unknown, fallback: string) =>
    error instanceof Error ? error.message : fallback,
  sanitizeLogMessage: (message: string | undefined) => message ?? null,
  getPendingDriverTaskCompletion: async () => null,
  replayPendingDriverTaskCompletion: async () => null,
  submitDriverTaskCompletion: completeDriverTaskMock,
  acceptForwardedDriverOffer: vi.fn(),
  rejectForwardedDriverOffer: vi.fn(),
}));

vi.mock("@/lib/driver-tracking-recovery", () => ({
  subscribeTrackingDiagnostic: () => () => {},
  formatTrackingGapNotice: () => "",
  evaluateTrackingRecovery: async () => null,
}));

function createLocation(
  timestamp: number,
  latitude = 25.033,
  longitude = 121.5654,
): MockLocationObject {
  return {
    coords: { latitude, longitude, accuracy: 8 },
    timestamp,
  };
}

function createRouter() {
  return {
    canDismiss: () => true,
    dismissAll: vi.fn(),
    replace: routerReplace,
  };
}

async function flushQueue() {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

function findButtonByText(
  renderer: MountedRenderer,
  label: string,
): MountedNode | undefined {
  return renderer.root.findAll(
    (node) =>
      typeof node.props.onPress === "function" &&
      node.findAll(
        (child) =>
          child.type === "Text" &&
          Array.isArray(child.children) &&
          child.children.join("").includes(label),
      ).length > 0,
  )[0];
}

function createCompletedTripFixture(driverId: string) {
  const nowIso = "2026-12-25T12:00:00.000Z";
  const taskRecord: Record<string, unknown> = {
    taskId: "task-1",
    orderId: "order-1",
    dispatchJobId: "task-1",
    assignmentId: "task-1",
    driverId,
    vehicleId: "veh-1",
    sourcePlatform: null,
    routeProvided: false,
    waypoints: [],
    status: "on_trip",
    acceptedAt: nowIso,
    departedAt: nowIso,
    arrivedPickupAt: nowIso,
    startedAt: nowIso,
    completedAt: null,
    actualDistanceKm: 1.2,
    actualDurationSec: 120,
    fare: null,
    proof: null,
    updatedAt: nowIso,
  };
  nativeState.params = { taskId: "task-1" };
  nativeState.tasksResponse = [taskRecord];
  nativeState.activeTaskDetail = { ...taskRecord };
  getOrderMock.mockResolvedValue({
    orderId: "order-1",
    serviceBucket: "business_dispatch",
    pickup: { address: "A" },
    dropoff: { address: "B" },
    proofRequirements: {
      minPhotoCount: 0,
      signoffRequired: false,
      expenseProofRequired: false,
    },
  });
  completeDriverTaskMock.mockImplementation(async () => {
    taskRecord.status = "completed";
    taskRecord.completedAt = nowIso;
    nativeState.activeTaskDetail = { ...taskRecord };
    nativeState.tasksResponse = [];
    return {
      status: "completed",
      task: {
        ...taskRecord,
        actionReceipt: {
          actionId: "req-complete-1",
          auditId: "aud-complete-1",
          resourceType: "driver_task",
          resourceId: "task-1",
          status: "completed",
          message: "Completed",
        },
      },
    };
  });
}

const mountedRenderers: MountedRenderer[] = [];

beforeEach(() => {
  nativeState.osUpdatesRunning = false;
  nativeState.taskDefined = false;
  nativeState.taskHandler = null;
  nativeState.watchCallback = null;
  nativeState.storage.clear();
  nativeState.params = {};
  nativeState.tasksResponse = [];
  nativeState.shiftsResponse = [];
  nativeState.activeTaskDetail = null;
  nativeState.provisioned = true;
  nativeState.appStateListeners.clear();
  protectedCacheClearHandlers.clear();

  vi.resetModules();
  vi.clearAllMocks();

  watchPositionAsync.mockImplementation(async (_options, callback) => {
    nativeState.watchCallback = callback;
    return { remove: removeSubscription };
  });
  hasStartedLocationUpdatesAsync.mockImplementation(
    async () => nativeState.osUpdatesRunning,
  );
  startLocationUpdatesAsync.mockImplementation(async () => {
    nativeState.osUpdatesRunning = true;
  });
  stopLocationUpdatesAsync.mockImplementation(async () => {
    nativeState.osUpdatesRunning = false;
  });
  enqueueDriverLocationEvent.mockResolvedValue(undefined);
  flushDriverLocationQueue.mockResolvedValue(undefined);
  initializeDriverLocationOfflineQueue.mockResolvedValue(undefined);
  getForegroundPermissionsAsync.mockResolvedValue({ granted: true });
  requestForegroundPermissionsAsync.mockResolvedValue({ granted: true });
  getBackgroundPermissionsAsync.mockResolvedValue({ granted: true });
  requestBackgroundPermissionsAsync.mockResolvedValue({ granted: true });
  getLastKnownPositionAsync.mockResolvedValue(null);
  getCurrentPositionAsync.mockResolvedValue(null);
  listShiftsMock.mockImplementation(async () => nativeState.shiftsResponse);
  listDriverTasksMock.mockImplementation(async () => nativeState.tasksResponse);
  listUnifiedDriverTasksWithMetaMock.mockResolvedValue({ items: [] });
  getDriverTaskMock.mockImplementation(
    async () => nativeState.activeTaskDetail,
  );
  getOrderMock.mockResolvedValue(null);
  getPlatformPresenceMock.mockResolvedValue({
    presences: [],
    matchingSuppressions: [],
    opsInstructions: [],
  });
  isFeatureEnabledMock.mockResolvedValue(true);
});

afterEach(async () => {
  while (mountedRenderers.length > 0) {
    const renderer = mountedRenderers.pop()!;
    act(() => renderer.unmount());
  }
  vi.useRealTimers();
  await flushQueue();
  if (nativeState.taskDefined) {
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    await heartbeat.stopDriverLocationHeartbeat();
  }
});

describe("shared driver availability tracking helpers", () => {
  it("selects the active shift or returns null", async () => {
    const { findActiveDriverShift } =
      await import("../../lib/driver-availability-tracking");

    expect(
      findActiveDriverShift([
        { shiftId: "s-1", status: "completed" },
        { shiftId: "s-2", status: "active" },
      ]),
    ).toEqual({ shiftId: "s-2", status: "active" });
    expect(
      findActiveDriverShift([{ shiftId: "s-1", status: "completed" }]),
    ).toBeNull();
    expect(findActiveDriverShift([])).toBeNull();
  });

  it("preserves active trip tracking when allowTransitionFromTask is false (shift screen mode)", async () => {
    const { syncDriverAvailabilityTracking } =
      await import("../../lib/driver-availability-tracking");

    for (const activeState of [
      "on_trip",
      "enroute",
      "assigned",
      "arrived",
    ] as const) {
      const stopHeartbeat = vi.fn().mockResolvedValue(undefined);
      const syncOnlineAvailableHeartbeat = vi.fn().mockResolvedValue({
        status: "active",
        message: null,
        latestUpdate: null,
      });

      const onShiftResult = await syncDriverAvailabilityTracking(
        { status: "active" },
        {
          allowTransitionFromTask: false,
          deps: {
            getActiveWorkState: () => activeState,
            stopHeartbeat,
            syncOnlineAvailableHeartbeat,
          },
        },
      );
      expect(onShiftResult).toBeNull();
      expect(syncOnlineAvailableHeartbeat).not.toHaveBeenCalled();
      expect(stopHeartbeat).not.toHaveBeenCalled();

      const offShiftResult = await syncDriverAvailabilityTracking(null, {
        allowTransitionFromTask: false,
        deps: {
          getActiveWorkState: () => activeState,
          stopHeartbeat,
          syncOnlineAvailableHeartbeat,
        },
      });
      expect(offShiftResult).toBeNull();
      expect(syncOnlineAvailableHeartbeat).not.toHaveBeenCalled();
      expect(stopHeartbeat).not.toHaveBeenCalled();
    }
  });

  it("starts available when on shift and idle/available, and stops only available when off shift", async () => {
    const { syncDriverAvailabilityTracking } =
      await import("../../lib/driver-availability-tracking");
    const stopHeartbeat = vi.fn().mockResolvedValue(undefined);
    const syncOnlineAvailableHeartbeat = vi.fn().mockResolvedValue({
      status: "active" as const,
      message: null,
      latestUpdate: null,
    });

    await syncDriverAvailabilityTracking(
      { status: "active" },
      {
        deps: {
          getActiveWorkState: () => null,
          stopHeartbeat,
          syncOnlineAvailableHeartbeat,
        },
      },
    );
    expect(syncOnlineAvailableHeartbeat).toHaveBeenCalledTimes(1);
    expect(stopHeartbeat).not.toHaveBeenCalled();

    await syncDriverAvailabilityTracking(null, {
      deps: {
        getActiveWorkState: () => "available",
        stopHeartbeat,
        syncOnlineAvailableHeartbeat,
      },
    });
    expect(stopHeartbeat).toHaveBeenCalledTimes(1);

    stopHeartbeat.mockClear();
    await syncDriverAvailabilityTracking(null, {
      deps: {
        getActiveWorkState: () => null,
        stopHeartbeat,
        syncOnlineAvailableHeartbeat,
      },
    });
    expect(stopHeartbeat).not.toHaveBeenCalled();
  });

  it("transitions from stale task tracking when allowTransitionFromTask is true", async () => {
    const { syncDriverAvailabilityTracking } =
      await import("../../lib/driver-availability-tracking");
    const stopHeartbeat = vi.fn().mockResolvedValue(undefined);
    const syncOnlineAvailableHeartbeat = vi.fn().mockResolvedValue({
      status: "active" as const,
      message: null,
      latestUpdate: null,
    });

    await syncDriverAvailabilityTracking(
      { status: "active" },
      {
        allowTransitionFromTask: true,
        deps: {
          getActiveWorkState: () => "on_trip",
          stopHeartbeat,
          syncOnlineAvailableHeartbeat,
        },
      },
    );
    expect(syncOnlineAvailableHeartbeat).toHaveBeenCalledTimes(1);
    expect(stopHeartbeat).not.toHaveBeenCalled();

    syncOnlineAvailableHeartbeat.mockClear();
    await syncDriverAvailabilityTracking(null, {
      allowTransitionFromTask: true,
      deps: {
        getActiveWorkState: () => "on_trip",
        stopHeartbeat,
        syncOnlineAvailableHeartbeat,
      },
    });
    expect(stopHeartbeat).toHaveBeenCalledTimes(1);
    expect(syncOnlineAvailableHeartbeat).not.toHaveBeenCalled();
  });

  it("preserves current tracking state on shift lookup error and aborts when cancelled", async () => {
    const { syncDriverAvailabilityTrackingFromShifts } =
      await import("../../lib/driver-availability-tracking");
    const stopHeartbeat = vi.fn().mockResolvedValue(undefined);
    const syncOnlineAvailableHeartbeat = vi.fn();
    const onShiftLookupError = vi.fn();
    const lookupError = new Error("network down");

    const errorResult = await syncDriverAvailabilityTrackingFromShifts({
      listShifts: async () => {
        throw lookupError;
      },
      allowTransitionFromTask: true,
      onShiftLookupError,
      deps: { stopHeartbeat, syncOnlineAvailableHeartbeat },
    });
    expect(errorResult.outcome).toBe("preserved_on_shift_error");
    expect(onShiftLookupError).toHaveBeenCalledWith(lookupError);
    expect(stopHeartbeat).not.toHaveBeenCalled();
    expect(syncOnlineAvailableHeartbeat).not.toHaveBeenCalled();

    const cancelledResult = await syncDriverAvailabilityTrackingFromShifts({
      listShifts: async () => [{ status: "active" }],
      cancelled: () => true,
      deps: { stopHeartbeat, syncOnlineAvailableHeartbeat },
    });
    expect(cancelledResult.outcome).toBe("cancelled");
    expect(stopHeartbeat).not.toHaveBeenCalled();
    expect(syncOnlineAvailableHeartbeat).not.toHaveBeenCalled();
  });
});

describe("driver online_available tracking across lifecycle events", () => {
  it("keeps online_available tracking running across foreground return and 10-minute revalidation", async () => {
    vi.useFakeTimers();
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const { default: RootLayout } = await import("../../app/_layout");

    nativeState.shiftsResponse = [
      { shiftId: "shift-1", driverId: nativeState.driverId, status: "active" },
    ];
    nativeState.tasksResponse = [];

    await act(async () => {
      mountedRenderers.push(
        create(React.createElement(RootLayout)) as unknown as MountedRenderer,
      );
      await flushQueue();
    });

    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("available");
    expect(nativeState.osUpdatesRunning).toBe(true);
    expect(startLocationUpdatesAsync).toHaveBeenCalledTimes(1);
    expect(startLocationUpdatesAsync).toHaveBeenCalledWith(
      "drts-driver-location-heartbeat",
      expect.objectContaining({
        timeInterval: 30_000,
        distanceInterval: 100,
      }),
    );

    stopLocationUpdatesAsync.mockClear();
    enqueueDriverLocationEvent.mockClear();

    // Foreground return
    await act(async () => {
      for (const listener of nativeState.appStateListeners) {
        listener("active");
      }
      await flushQueue();
    });

    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("available");
    expect(stopLocationUpdatesAsync).not.toHaveBeenCalled();
    expect(startLocationUpdatesAsync).toHaveBeenCalledTimes(1);

    // 10-minute periodic revalidation
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      await flushQueue();
    });

    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("available");
    expect(stopLocationUpdatesAsync).not.toHaveBeenCalled();
    expect(startLocationUpdatesAsync).toHaveBeenCalledTimes(1);

    await nativeState.taskHandler?.({
      data: { locations: [createLocation(31_000)] },
    });
    await flushQueue();

    expect(enqueueDriverLocationEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: null,
        workState: "available",
        recordedAt: new Date(31_000).toISOString(),
      }),
    );
  }, 15_000);

  it("recovers online_available tracking on cold start without opening ShiftScreen", async () => {
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const { syncDriverIdentityBootstrap } =
      await import("../../lib/driver-identity-bootstrap");

    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBeNull();
    nativeState.shiftsResponse = [
      { shiftId: "shift-1", driverId: nativeState.driverId, status: "active" },
    ];
    nativeState.tasksResponse = [];

    const result = await syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => true,
      listDriverTasks: listDriverTasksMock,
      listDriverShifts: listShiftsMock,
      resetDriverAppToOnboarding: vi.fn(),
      router: createRouter(),
      syncDriverLocationHeartbeat: heartbeat.syncDriverLocationHeartbeat,
    });

    expect(result).toBe("synced");
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("available");
    expect(nativeState.osUpdatesRunning).toBe(true);
  });

  it("stops tracking when there is no active shift, or when logged out / binding revoked", async () => {
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const { syncDriverIdentityBootstrap } =
      await import("../../lib/driver-identity-bootstrap");

    await heartbeat.syncDriverOnlineAvailableHeartbeat();
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("available");

    // No active shift
    nativeState.shiftsResponse = [];
    nativeState.tasksResponse = [];
    await syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => true,
      listDriverTasks: listDriverTasksMock,
      listDriverShifts: listShiftsMock,
      resetDriverAppToOnboarding: vi.fn(),
      router: createRouter(),
      syncDriverLocationHeartbeat: heartbeat.syncDriverLocationHeartbeat,
    });
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBeNull();
    expect(stopLocationUpdatesAsync).toHaveBeenCalledTimes(1);

    // Restart tracking, then revoke binding / logout
    await heartbeat.syncDriverOnlineAvailableHeartbeat();
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("available");
    stopLocationUpdatesAsync.mockClear();
    listShiftsMock.mockClear();
    const resetToOnboarding = vi.fn();

    const result = await syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => "binding revoked",
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => false,
      listDriverTasks: listDriverTasksMock,
      listDriverShifts: listShiftsMock,
      resetDriverAppToOnboarding: resetToOnboarding,
      router: createRouter(),
      syncDriverLocationHeartbeat: heartbeat.syncDriverLocationHeartbeat,
    });
    expect(result).toBe("routed");
    expect(resetToOnboarding).toHaveBeenCalledTimes(1);
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBeNull();
    expect(stopLocationUpdatesAsync).toHaveBeenCalledTimes(1);
    expect(listShiftsMock).not.toHaveBeenCalled();
  });

  it("keeps existing tracking when shift lookup fails and does not start tracking for off-duty drivers", async () => {
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const { syncDriverIdentityBootstrap } =
      await import("../../lib/driver-identity-bootstrap");
    const onWarning = vi.fn();
    const lookupError = new Error("503 unavailable");

    // 1) Already on-duty -> lookup failure must NOT stop tracking
    await heartbeat.syncDriverOnlineAvailableHeartbeat();
    stopLocationUpdatesAsync.mockClear();
    enqueueDriverLocationEvent.mockClear();
    listShiftsMock.mockRejectedValueOnce(lookupError);

    await syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => true,
      listDriverTasks: async () => [],
      listDriverShifts: listShiftsMock,
      onWarning,
      resetDriverAppToOnboarding: vi.fn(),
      router: createRouter(),
      syncDriverLocationHeartbeat: heartbeat.syncDriverLocationHeartbeat,
    });

    expect(onWarning).toHaveBeenCalledWith(lookupError);
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("available");
    expect(stopLocationUpdatesAsync).not.toHaveBeenCalled();

    await nativeState.taskHandler?.({
      data: { locations: [createLocation(31_000)] },
    });
    await flushQueue();
    expect(enqueueDriverLocationEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: null,
        workState: "available",
      }),
    );

    // 2) Off-duty -> lookup failure must NOT start tracking
    await heartbeat.stopDriverLocationHeartbeat();
    startLocationUpdatesAsync.mockClear();
    listShiftsMock.mockRejectedValueOnce(lookupError);

    await syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => true,
      listDriverTasks: async () => [],
      listDriverShifts: listShiftsMock,
      onWarning,
      resetDriverAppToOnboarding: vi.fn(),
      router: createRouter(),
      syncDriverLocationHeartbeat: heartbeat.syncDriverLocationHeartbeat,
    });

    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBeNull();
    expect(startLocationUpdatesAsync).not.toHaveBeenCalled();
  });

  it("lets active task tracking own the heartbeat and never lets availability override it", async () => {
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const { syncDriverIdentityBootstrap } =
      await import("../../lib/driver-identity-bootstrap");
    const { syncDriverAvailabilityTracking } =
      await import("../../lib/driver-availability-tracking");

    await syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => true,
      listDriverTasks: async () => [
        {
          taskId: "task-active-1",
          driverId: nativeState.driverId,
          status: "on_trip",
        },
      ],
      listDriverShifts: listShiftsMock,
      resetDriverAppToOnboarding: vi.fn(),
      router: createRouter(),
      syncDriverLocationHeartbeat: heartbeat.syncDriverLocationHeartbeat,
    });

    expect(listShiftsMock).not.toHaveBeenCalled();
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");
    expect(heartbeat.getActiveDriverHeartbeatTaskId()).toBe("task-active-1");

    await syncDriverAvailabilityTracking({ status: "active" });
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");
    expect(heartbeat.getActiveDriverHeartbeatTaskId()).toBe("task-active-1");
  });

  it("blocks online_available tracking when background permission is denied", async () => {
    getBackgroundPermissionsAsync.mockResolvedValue({ granted: false });
    requestBackgroundPermissionsAsync.mockResolvedValue({ granted: false });

    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const { syncDriverAvailabilityTracking } =
      await import("../../lib/driver-availability-tracking");

    const result = await syncDriverAvailabilityTracking({ status: "active" });
    expect(result).toMatchObject({
      status: "permission_denied",
      reason: "BACKGROUND_LOCATION_REQUIRED",
    });
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBeNull();
    expect(startLocationUpdatesAsync).not.toHaveBeenCalled();
  });

  it("transitions TripScreen completion back to online_available when shift is active", async () => {
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const { DriverLocaleProvider } =
      await import("../../lib/driver-locale-context");
    const { default: TripScreen } = await import("../../app/trip");

    nativeState.shiftsResponse = [
      { shiftId: "shift-1", driverId: nativeState.driverId, status: "active" },
    ];
    createCompletedTripFixture(nativeState.driverId);

    let renderer!: MountedRenderer;
    await act(async () => {
      renderer = create(
        React.createElement(
          DriverLocaleProvider,
          null,
          React.createElement(TripScreen),
        ),
      ) as unknown as MountedRenderer;
      mountedRenderers.push(renderer);
      await flushQueue();
    });
    await act(async () => {
      await flushQueue();
    });

    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");
    enqueueDriverLocationEvent.mockClear();

    const completeBtn = findButtonByText(renderer, "完成行程");
    expect(completeBtn).toBeDefined();
    expect(completeBtn!.props.disabled).toBeFalsy();
    await act(async () => {
      (completeBtn!.props.onPress as () => void)();
      await flushQueue();
    });
    const confirmBtn = findButtonByText(renderer, "確認完成");
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      (confirmBtn!.props.onPress as () => void)();
      await flushQueue();
    });
    await act(async () => {
      await flushQueue();
    });

    expect(completeDriverTaskMock).toHaveBeenCalledTimes(1);
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("available");
    expect(heartbeat.getActiveDriverHeartbeatTaskId()).toBeNull();

    await nativeState.taskHandler?.({
      data: { locations: [createLocation(61_000)] },
    });
    await flushQueue();

    expect(enqueueDriverLocationEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: null,
        workState: "available",
        recordedAt: new Date(61_000).toISOString(),
      }),
    );
  }, 15_000);

  it("stops tracking after TripScreen completion when no shift is active", async () => {
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const { DriverLocaleProvider } =
      await import("../../lib/driver-locale-context");
    const { default: TripScreen } = await import("../../app/trip");

    nativeState.shiftsResponse = [];
    createCompletedTripFixture(nativeState.driverId);

    let renderer!: MountedRenderer;
    await act(async () => {
      renderer = create(
        React.createElement(
          DriverLocaleProvider,
          null,
          React.createElement(TripScreen),
        ),
      ) as unknown as MountedRenderer;
      mountedRenderers.push(renderer);
      await flushQueue();
    });
    await act(async () => {
      await flushQueue();
    });

    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");
    stopLocationUpdatesAsync.mockClear();

    const completeBtn = findButtonByText(renderer, "完成行程");
    expect(completeBtn).toBeDefined();
    await act(async () => {
      (completeBtn!.props.onPress as () => void)();
      await flushQueue();
    });
    const confirmBtn = findButtonByText(renderer, "確認完成");
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      (confirmBtn!.props.onPress as () => void)();
      await flushQueue();
    });
    await act(async () => {
      await flushQueue();
    });

    expect(completeDriverTaskMock).toHaveBeenCalledTimes(1);
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBeNull();
    expect(stopLocationUpdatesAsync).toHaveBeenCalledTimes(1);
  }, 15_000);

  it("does not stop online_available tracking when opening TripScreen with no active task", async () => {
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const { DriverLocaleProvider } =
      await import("../../lib/driver-locale-context");
    const { default: TripScreen } = await import("../../app/trip");

    await heartbeat.syncDriverOnlineAvailableHeartbeat();
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("available");
    stopLocationUpdatesAsync.mockClear();

    nativeState.shiftsResponse = [
      { shiftId: "shift-1", driverId: nativeState.driverId, status: "active" },
    ];
    nativeState.tasksResponse = [];
    nativeState.params = {};

    let renderer!: MountedRenderer;
    await act(async () => {
      renderer = create(
        React.createElement(
          DriverLocaleProvider,
          null,
          React.createElement(TripScreen),
        ),
      ) as unknown as MountedRenderer;
      mountedRenderers.push(renderer);
      await flushQueue();
    });
    await act(async () => {
      await flushQueue();
    });

    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("available");
    expect(stopLocationUpdatesAsync).not.toHaveBeenCalled();
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeOrder(orderId: string) {
  return {
    orderId,
    serviceBucket: "business_dispatch",
    pickup: { address: "A" },
    dropoff: { address: "B" },
    proofRequirements: {
      minPhotoCount: 0,
      signoffRequired: false,
      expenseProofRequired: false,
    },
  };
}

function makeTask(taskId: string, status: string) {
  const now = "2026-12-25T12:00:00.000Z";
  return {
    taskId,
    orderId: `order-${taskId}`,
    dispatchJobId: taskId,
    assignmentId: taskId,
    driverId: nativeState.driverId,
    vehicleId: "veh-1",
    sourcePlatform: null,
    routeProvided: false,
    waypoints: [],
    status,
    acceptedAt: now,
    departedAt: now,
    arrivedPickupAt: now,
    startedAt: status === "on_trip" ? now : null,
    completedAt: null,
    actualDistanceKm: null,
    actualDurationSec: null,
    fare: null,
    proof: null,
    updatedAt: now,
  } as Record<string, unknown>;
}

const activeShiftList = () => [
  { shiftId: "shift-1", driverId: nativeState.driverId, status: "active" },
];

async function mountTripScreen() {
  const heartbeat = await import("../../lib/driver-location-heartbeat");
  const { DriverLocaleProvider } =
    await import("../../lib/driver-locale-context");
  const { default: TripScreen } = await import("../../app/trip");
  const el = () =>
    React.createElement(
      DriverLocaleProvider,
      null,
      React.createElement(TripScreen),
    );
  let renderer!: MountedRenderer & { update(e: unknown): void };
  await act(async () => {
    renderer = create(el()) as unknown as MountedRenderer & {
      update(e: unknown): void;
    };
    mountedRenderers.push(renderer);
    await flushQueue();
  });
  const settle = async () => {
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await flushQueue();
      });
    }
  };
  await settle();
  return {
    heartbeat,
    renderer,
    settle,
    rerender: async () => {
      await act(async () => {
        renderer.update(el());
        await flushQueue();
      });
      await settle();
    },
  };
}

function heartbeatState(h: {
  getActiveDriverHeartbeatWorkState(): unknown;
  getActiveDriverHeartbeatTaskId(): unknown;
}) {
  return `${String(h.getActiveDriverHeartbeatWorkState())}/${String(h.getActiveDriverHeartbeatTaskId())}`;
}

async function completeCurrentTrip(
  t: Awaited<ReturnType<typeof mountTripScreen>>,
) {
  await act(async () => {
    (findButtonByText(t.renderer, "完成行程")!.props.onPress as () => void)();
    await flushQueue();
  });
  await act(async () => {
    (findButtonByText(t.renderer, "確認完成")!.props.onPress as () => void)();
    await flushQueue();
  });
  await t.settle();
}

describe("R1 review regressions (F1, F2, F3, P4)", () => {
  it("F1 (on shift, P8): retries shift lookup after transient 503 failure(s) following trip completion", async () => {
    nativeState.shiftsResponse = activeShiftList();
    createCompletedTripFixture(nativeState.driverId);
    vi.useFakeTimers();

    const t = await mountTripScreen();
    expect(heartbeatState(t.heartbeat)).toBe("on_trip/task-1");

    listShiftsMock.mockClear();
    listShiftsMock
      .mockRejectedValueOnce(new Error("503 unavailable"))
      .mockRejectedValueOnce(new Error("503 unavailable"));
    await completeCurrentTrip(t);
    expect(completeDriverTaskMock).toHaveBeenCalledTimes(1);

    nativeState.tasksResponse = [
      { ...(nativeState.activeTaskDetail as object) },
    ];
    enqueueDriverLocationEvent.mockClear();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
      await flushQueue();
    });
    await t.settle();

    expect(heartbeatState(t.heartbeat)).toBe("available/null");
    expect(listShiftsMock.mock.calls.length).toBeGreaterThanOrEqual(3);

    await nativeState.taskHandler?.({
      data: { locations: [createLocation(Date.now() + 60_000)] },
    });
    await flushQueue();

    expect(enqueueDriverLocationEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: null,
        workState: "available",
      }),
    );
  }, 15_000);

  it("F1 (off shift, P9): retries shift lookup after transient 503 failure and stops tracking", async () => {
    nativeState.shiftsResponse = [];
    createCompletedTripFixture(nativeState.driverId);
    vi.useFakeTimers();

    const t = await mountTripScreen();
    expect(heartbeatState(t.heartbeat)).toBe("on_trip/task-1");

    listShiftsMock.mockClear();
    listShiftsMock.mockRejectedValueOnce(new Error("503 unavailable"));
    await completeCurrentTrip(t);
    expect(completeDriverTaskMock).toHaveBeenCalledTimes(1);

    nativeState.tasksResponse = [
      { ...(nativeState.activeTaskDetail as object) },
    ];
    enqueueDriverLocationEvent.mockClear();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
      await flushQueue();
    });
    await t.settle();

    expect(heartbeatState(t.heartbeat)).toBe("null/null");
    expect(nativeState.osUpdatesRunning).toBe(false);

    await nativeState.taskHandler?.({
      data: { locations: [createLocation(Date.now() + 60_000)] },
    });
    await flushQueue();
    expect(enqueueDriverLocationEvent).not.toHaveBeenCalled();
  }, 15_000);

  it("F1 (P1 control): keeps tracking T1 on_trip when opening a second pending_acceptance task T2", async () => {
    nativeState.shiftsResponse = activeShiftList();
    nativeState.tasksResponse = [
      makeTask("T1", "on_trip"),
      makeTask("T2", "pending_acceptance"),
    ];
    nativeState.params = { taskId: "T1" };
    getOrderMock.mockImplementation(async (id: string) =>
      makeOrder(`order-${id}`),
    );

    const t = await mountTripScreen();
    expect(heartbeatState(t.heartbeat)).toBe("on_trip/T1");
    enqueueDriverLocationEvent.mockClear();

    nativeState.params = { taskId: "T2" };
    await t.rerender();

    expect(heartbeatState(t.heartbeat)).toBe("on_trip/T1");
    await nativeState.taskHandler?.({
      data: { locations: [createLocation(Date.now() + 60_000)] },
    });
    await flushQueue();
    expect(enqueueDriverLocationEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "T1",
        workState: "on_trip",
      }),
    );
  });

  it("F1 (P6): completes transition after T1 is cancelled even if driver opens T2 while shift read is pending", async () => {
    nativeState.shiftsResponse = activeShiftList();
    nativeState.tasksResponse = [
      makeTask("T1", "on_trip"),
      makeTask("T2", "pending_acceptance"),
    ];
    nativeState.params = { taskId: "T1" };
    getOrderMock.mockImplementation(async (id: string) =>
      makeOrder(`order-${id}`),
    );
    vi.useFakeTimers();

    const t = await mountTripScreen();
    expect(heartbeatState(t.heartbeat)).toBe("on_trip/T1");

    const gate = deferred<Array<Record<string, unknown>>>();
    listShiftsMock.mockImplementationOnce(() => gate.promise);
    nativeState.tasksResponse = [
      makeTask("T1", "cancelled"),
      makeTask("T2", "pending_acceptance"),
    ];

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
      await flushQueue();
    });
    await t.settle();

    nativeState.params = { taskId: "T2" };
    await t.rerender();

    gate.resolve(activeShiftList());
    await t.settle();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
      await flushQueue();
    });
    await t.settle();

    expect(heartbeatState(t.heartbeat)).toBe("available/null");
  }, 15_000);

  it("F2a (P3): does not overwrite an accepted task started while bootstrap waits for listShifts", async () => {
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const { syncDriverIdentityBootstrap } =
      await import("../../lib/driver-identity-bootstrap");
    const gate =
      deferred<Array<{ shiftId: string; driverId: string; status: string }>>();

    const run = syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => true,
      listDriverTasks: async () => [],
      listDriverShifts: () => gate.promise,
      resetDriverAppToOnboarding: vi.fn(),
      router: createRouter(),
      syncDriverLocationHeartbeat: heartbeat.syncDriverLocationHeartbeat,
    });

    await flushQueue();
    await heartbeat.syncDriverLocationHeartbeat({
      taskId: "T1",
      driverId: nativeState.driverId,
      vehicleId: "veh-1",
      status: "accepted",
    });
    gate.resolve(activeShiftList());
    await run;

    expect(heartbeatState(heartbeat)).toBe("assigned/T1");
  });

  it("P4: does not restart available tracking after clock-out while an older shift read resolves", async () => {
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const { syncDriverIdentityBootstrap } =
      await import("../../lib/driver-identity-bootstrap");
    await heartbeat.syncDriverOnlineAvailableHeartbeat();
    const gate =
      deferred<Array<{ shiftId: string; driverId: string; status: string }>>();

    const run = syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => true,
      listDriverTasks: async () => [],
      listDriverShifts: () => gate.promise,
      resetDriverAppToOnboarding: vi.fn(),
      router: createRouter(),
      syncDriverLocationHeartbeat: heartbeat.syncDriverLocationHeartbeat,
    });

    await flushQueue();
    await heartbeat.stopDriverLocationHeartbeat();
    gate.resolve(activeShiftList());
    await run;

    expect(heartbeatState(heartbeat)).toBe("null/null");
  });

  it("F2b (P2): keeps on_trip tracking when TripScreen loses taskDetail to a non-temporary read error", async () => {
    nativeState.shiftsResponse = activeShiftList();
    nativeState.tasksResponse = [makeTask("T1", "on_trip")];
    nativeState.params = { taskId: "T1" };
    getOrderMock.mockImplementation(async (id: string) =>
      makeOrder(`order-${id}`),
    );
    vi.useFakeTimers();

    const t = await mountTripScreen();
    expect(heartbeatState(t.heartbeat)).toBe("on_trip/T1");

    listDriverTasksMock.mockRejectedValue(new Error("unexpected response"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
      await flushQueue();
    });
    await t.settle();

    expect(heartbeatState(t.heartbeat)).toBe("on_trip/T1");
  }, 15_000);

  it("F3a (P10): stops on-duty tracking immediately when protected cache clear runs on logout/invalidation", async () => {
    vi.useFakeTimers();
    nativeState.shiftsResponse = activeShiftList();
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const { default: RootLayout } = await import("../../app/_layout");

    await act(async () => {
      mountedRenderers.push(
        create(React.createElement(RootLayout)) as unknown as MountedRenderer,
      );
      await flushQueue();
    });
    const t = await mountTripScreen();
    await act(async () => {
      await heartbeat.syncDriverOnlineAvailableHeartbeat();
      await flushQueue();
    });
    expect(heartbeatState(heartbeat)).toBe("available/null");
    expect(nativeState.osUpdatesRunning).toBe(true);

    await act(async () => {
      nativeState.provisioned = false;
      for (const fn of [...protectedCacheClearHandlers]) {
        await fn();
      }
      await flushQueue();
    });
    await t.settle();

    expect(heartbeatState(heartbeat)).toBe("null/null");
    expect(nativeState.osUpdatesRunning).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(9 * 60_000);
      await flushQueue();
    });

    expect(heartbeatState(heartbeat)).toBe("null/null");
    expect(nativeState.osUpdatesRunning).toBe(false);
  }, 15_000);

  it("F3b (P5): stops tracking and routes to onboarding if signed out while bootstrap waits for listShifts", async () => {
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const { syncDriverIdentityBootstrap } =
      await import("../../lib/driver-identity-bootstrap");
    await heartbeat.syncDriverOnlineAvailableHeartbeat();
    let provisioned = true;
    const resetDriverAppToOnboarding = vi.fn();
    const gate =
      deferred<Array<{ shiftId: string; driverId: string; status: string }>>();

    const run = syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => provisioned,
      listDriverTasks: async () => [],
      listDriverShifts: () => gate.promise,
      resetDriverAppToOnboarding,
      router: createRouter(),
      syncDriverLocationHeartbeat: heartbeat.syncDriverLocationHeartbeat,
    });

    await flushQueue();
    provisioned = false;
    gate.resolve(activeShiftList());
    const result = await run;

    expect(result).toBe("routed");
    expect(resetDriverAppToOnboarding).toHaveBeenCalledTimes(1);
    expect(heartbeatState(heartbeat)).toBe("null/null");
    expect(nativeState.osUpdatesRunning).toBe(false);
  });
});

describe("R2 review regressions (G1/Q0-Q3, G2/Q4, G3/Q5, Q6, shift.tsx)", () => {
  const later =
    <T>(ms: number, value: () => T) =>
    () =>
      new Promise<T>((resolve) => {
        setTimeout(() => resolve(value()), ms);
      });

  async function advanceMs(ms: number) {
    for (let left = ms; left > 0; left -= 100) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
        await flushQueue();
      });
    }
  }

  function setupOnTripT1() {
    nativeState.shiftsResponse = activeShiftList();
    nativeState.tasksResponse = [
      {
        ...makeTask("T1", "on_trip"),
        availableActions: [{ action: "complete", enabled: true }],
      },
    ];
    nativeState.params = { taskId: "T1" };
    getOrderMock.mockImplementation(async (id: string) =>
      makeOrder(`order-${id}`),
    );
  }

  function completeButtonState(t: Awaited<ReturnType<typeof mountTripScreen>>) {
    const button = findButtonByText(t.renderer, "完成行程");
    return button
      ? `complete.disabled=${String(Boolean(button.props.disabled))}`
      : "complete.missing";
  }

  async function mountRootLayout() {
    const { default: RootLayout } = await import("../../app/_layout");
    await act(async () => {
      mountedRenderers.push(
        create(React.createElement(RootLayout)) as unknown as MountedRenderer,
      );
      await flushQueue();
    });
  }

  it("Q0 control: trip page alone keeps complete enabled when GPS fix takes 3s", async () => {
    vi.useFakeTimers();
    setupOnTripT1();
    getCurrentPositionAsync.mockImplementation(
      later(3_000, () => createLocation(Date.now())),
    );

    const t = await mountTripScreen();
    await advanceMs(30_000);

    expect(`${heartbeatState(t.heartbeat)} ${completeButtonState(t)}`).toBe(
      "on_trip/T1 complete.disabled=false",
    );
  }, 15_000);

  it("G1 (Q1): app returns to foreground while trip page waits for first GPS fix", async () => {
    vi.useFakeTimers();
    setupOnTripT1();
    getCurrentPositionAsync.mockImplementation(
      later(3_000, () => createLocation(Date.now())),
    );

    await mountRootLayout();
    await advanceMs(5_000);
    const t = await mountTripScreen();
    await advanceMs(1_000);
    await act(async () => {
      for (const listener of [...nativeState.appStateListeners]) {
        listener("active");
      }
      await flushQueue();
    });
    await advanceMs(60_000);

    expect(`${heartbeatState(t.heartbeat)} ${completeButtonState(t)}`).toBe(
      "on_trip/T1 complete.disabled=false",
    );
  }, 15_000);

  it("G1 (Q2): first location permission prompt closes and returns app to active", async () => {
    vi.useFakeTimers();
    setupOnTripT1();
    let granted = false;
    getForegroundPermissionsAsync.mockImplementation(async () => ({ granted }));
    getBackgroundPermissionsAsync.mockImplementation(async () => ({ granted }));
    requestBackgroundPermissionsAsync.mockImplementation(async () => ({
      granted: true,
    }));
    requestForegroundPermissionsAsync.mockImplementation(
      later(2_000, () => {
        granted = true;
        for (const listener of [...nativeState.appStateListeners]) {
          listener("active");
        }
        return { granted: true };
      }),
    );
    getCurrentPositionAsync.mockImplementation(
      later(3_000, () => createLocation(Date.now())),
    );
    listDriverTasksMock.mockImplementation(
      later(200, () => nativeState.tasksResponse),
    );
    nativeState.tasksResponse = [];

    await mountRootLayout();
    await advanceMs(1_000);
    setupOnTripT1();
    const t = await mountTripScreen();
    await advanceMs(60_000);

    expect(`${heartbeatState(t.heartbeat)} ${completeButtonState(t)}`).toBe(
      "on_trip/T1 complete.disabled=false",
    );
  }, 15_000);

  it("G1 (Q3): cold start straight into trip page keeps complete enabled", async () => {
    vi.useFakeTimers();
    setupOnTripT1();
    getCurrentPositionAsync.mockImplementation(
      later(3_000, () => createLocation(Date.now())),
    );
    let callCount = 0;
    listDriverTasksMock.mockImplementation(() =>
      later(callCount++ === 0 ? 400 : 200, () => nativeState.tasksResponse)(),
    );

    await mountRootLayout();
    const t = await mountTripScreen();
    await advanceMs(60_000);

    expect(`${heartbeatState(t.heartbeat)} ${completeButtonState(t)}`).toBe(
      "on_trip/T1 complete.disabled=false",
    );
  }, 15_000);

  it("G1 (shift.tsx clock-in): concurrent availability sync still returns BACKGROUND_LOCATION_REQUIRED", async () => {
    vi.useFakeTimers();
    await import("../../lib/driver-location-heartbeat");
    const { syncDriverAvailabilityTracking } =
      await import("../../lib/driver-availability-tracking");
    getBackgroundPermissionsAsync.mockResolvedValue({ granted: false });
    requestBackgroundPermissionsAsync.mockImplementation(
      later(2_000, () => ({ granted: false })),
    );

    const activeShift = { status: "active" };
    const first = syncDriverAvailabilityTracking(activeShift, {
      bestEffort: true,
      isProvisioned: () => true,
    });
    await act(async () => {
      await flushQueue();
    });
    const second = syncDriverAvailabilityTracking(activeShift, {
      bestEffort: true,
      isProvisioned: () => true,
    });
    await advanceMs(2_100);
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult?.status).toBe("permission_denied");
    expect(firstResult?.reason).toBe("BACKGROUND_LOCATION_REQUIRED");
    expect(secondResult?.status).toBe("permission_denied");
    expect(secondResult?.reason).toBe("BACKGROUND_LOCATION_REQUIRED");
  }, 15_000);

  it("G2 (Q4): late task list poll does not mark newly started assigned/T1 as ended", async () => {
    vi.useFakeTimers();
    nativeState.shiftsResponse = activeShiftList();
    nativeState.tasksResponse = [makeTask("T0", "completed")];
    nativeState.params = { taskId: "T0" };
    getOrderMock.mockImplementation(async (id: string) =>
      makeOrder(`order-${id}`),
    );

    const t = await mountTripScreen();
    await advanceMs(1_000);
    const gate = deferred<Array<Record<string, unknown>>>();
    listDriverTasksMock.mockImplementationOnce(() => gate.promise);
    await advanceMs(2_500);
    nativeState.tasksResponse = [
      makeTask("T0", "completed"),
      makeTask("T1", "accepted"),
    ];
    await act(async () => {
      await t.heartbeat.syncDriverLocationHeartbeat({
        taskId: "T1",
        driverId: nativeState.driverId,
        vehicleId: "veh-1",
        status: "accepted",
      });
      await flushQueue();
    });
    expect(heartbeatState(t.heartbeat)).toBe("assigned/T1");

    await act(async () => {
      gate.resolve([makeTask("T0", "completed")]);
      await flushQueue();
    });
    await advanceMs(60_000);

    expect(heartbeatState(t.heartbeat)).toBe("assigned/T1");
  }, 15_000);

  it("G3 (Q5): clears pending ended marker when the same task recovers to on_trip", async () => {
    vi.useFakeTimers();
    setupOnTripT1();
    const t = await mountTripScreen();
    await advanceMs(1_000);

    listShiftsMock.mockRejectedValue(new Error("503 unavailable"));
    nativeState.tasksResponse = [makeTask("T1", "cancelled")];
    await advanceMs(4_000);

    setupOnTripT1();
    await advanceMs(4_000);
    listShiftsMock.mockImplementation(async () => nativeState.shiftsResponse);
    watchPositionAsync.mockClear();
    await advanceMs(30_000);

    expect(
      `${heartbeatState(t.heartbeat)} restarts=${watchPositionAsync.mock.calls.length} ${completeButtonState(t)}`,
    ).toBe("on_trip/T1 restarts=0 complete.disabled=false");
  }, 15_000);

  it("Q6: shows completion success immediately while 20s shift lookup runs in background", async () => {
    vi.useFakeTimers();
    nativeState.shiftsResponse = activeShiftList();
    createCompletedTripFixture(nativeState.driverId);

    const t = await mountTripScreen();
    await advanceMs(1_000);
    listShiftsMock.mockImplementation(
      later(20_000, () => nativeState.shiftsResponse),
    );

    await completeCurrentTrip(t);
    let waitedMs = 0;
    while (alertMock.mock.calls.length === 0 && waitedMs < 60_000) {
      await advanceMs(1_000);
      waitedMs += 1_000;
    }

    expect(`success message after ${waitedMs} ms`).toBe(
      "success message after 0 ms",
    );

    await advanceMs(25_000);
    expect(heartbeatState(t.heartbeat)).toBe("available/null");
  }, 15_000);
});

describe("R3 review regressions (H1/S1-S3, H2/S5, S7)", () => {
  const later =
    <T>(ms: number, value: () => T) =>
    () =>
      new Promise<T>((resolve) => {
        setTimeout(() => resolve(value()), ms);
      });

  async function advanceMs(ms: number) {
    for (let left = ms; left > 0; left -= 100) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
        await flushQueue();
      });
    }
  }

  async function emitForeground() {
    await act(async () => {
      for (const listener of [...nativeState.appStateListeners]) {
        listener("active");
      }
      await flushQueue();
    });
  }

  function setupOnTripT1() {
    nativeState.shiftsResponse = activeShiftList();
    nativeState.tasksResponse = [
      {
        ...makeTask("T1", "on_trip"),
        availableActions: [{ action: "complete", enabled: true }],
      },
    ];
    nativeState.params = { taskId: "T1" };
    getOrderMock.mockImplementation(async (id: string) =>
      makeOrder(`order-${id}`),
    );
  }

  function setupTwoActiveTasks(newerFirst: boolean) {
    nativeState.shiftsResponse = activeShiftList();
    const t1 = {
      ...makeTask("T1", "on_trip"),
      availableActions: [{ action: "complete", enabled: true }],
    };
    const t2 = {
      ...makeTask("T2", "accepted"),
      availableActions: [],
    };
    nativeState.tasksResponse = newerFirst ? [t2, t1] : [t1, t2];
    nativeState.params = { taskId: "T1" };
    getOrderMock.mockImplementation(async (id: string) =>
      makeOrder(`order-${id}`),
    );
  }

  function completeButtonState(t: Awaited<ReturnType<typeof mountTripScreen>>) {
    const button = findButtonByText(t.renderer, "完成行程");
    return button
      ? `complete.disabled=${String(Boolean(button.props.disabled))}`
      : "complete.missing";
  }

  async function mountRootLayout() {
    const { default: RootLayout } = await import("../../app/_layout");
    await act(async () => {
      mountedRenderers.push(
        create(React.createElement(RootLayout)) as unknown as MountedRenderer,
      );
      await flushQueue();
    });
  }

  for (const newerFirst of [true, false]) {
    it(`H1 (S1 newerFirst=${newerFirst}): foreground during first GPS wait keeps T1 tracked and complete enabled`, async () => {
      vi.useFakeTimers();
      setupTwoActiveTasks(newerFirst);
      getCurrentPositionAsync.mockImplementation(
        later(3_000, () => createLocation(Date.now())),
      );

      await mountRootLayout();
      await advanceMs(5_000);
      const t = await mountTripScreen();
      await advanceMs(1_000);
      await emitForeground();
      await advanceMs(60_000);

      expect(`${heartbeatState(t.heartbeat)} ${completeButtonState(t)}`).toBe(
        "on_trip/T1 complete.disabled=false",
      );
    }, 15_000);

    it(`H1 (S2 newerFirst=${newerFirst}): cold start straight into T1 keeps T1 tracked and complete enabled`, async () => {
      vi.useFakeTimers();
      setupTwoActiveTasks(newerFirst);
      getCurrentPositionAsync.mockImplementation(
        later(3_000, () => createLocation(Date.now())),
      );
      let callCount = 0;
      listDriverTasksMock.mockImplementation(() =>
        later(callCount++ === 0 ? 400 : 200, () => nativeState.tasksResponse)(),
      );

      await mountRootLayout();
      const t = await mountTripScreen();
      await advanceMs(60_000);

      expect(`${heartbeatState(t.heartbeat)} ${completeButtonState(t)}`).toBe(
        "on_trip/T1 complete.disabled=false",
      );
    }, 15_000);

    it(`H1 (S3 newerFirst=${newerFirst}): foreground after T1 is already active keeps T1 tracked`, async () => {
      vi.useFakeTimers();
      setupTwoActiveTasks(newerFirst);

      await mountRootLayout();
      await advanceMs(5_000);
      const t = await mountTripScreen();
      await advanceMs(5_000);
      await emitForeground();
      await advanceMs(60_000);

      expect(`${heartbeatState(t.heartbeat)} ${completeButtonState(t)}`).toBe(
        "on_trip/T1 complete.disabled=false",
      );
    }, 15_000);
  }

  it("H1 (permission prompt): foreground while T1 waits for location permission keeps T1 tracked even when T2 is first", async () => {
    vi.useFakeTimers();
    setupTwoActiveTasks(true);
    let granted = false;
    getForegroundPermissionsAsync.mockImplementation(async () => ({ granted }));
    getBackgroundPermissionsAsync.mockImplementation(async () => ({ granted }));
    requestBackgroundPermissionsAsync.mockImplementation(async () => ({
      granted: true,
    }));
    requestForegroundPermissionsAsync.mockImplementation(
      later(2_000, () => {
        granted = true;
        for (const listener of [...nativeState.appStateListeners]) {
          listener("active");
        }
        return { granted: true };
      }),
    );
    getCurrentPositionAsync.mockImplementation(
      later(3_000, () => createLocation(Date.now())),
    );
    listDriverTasksMock.mockImplementation(
      later(200, () => nativeState.tasksResponse),
    );
    const savedTasks = nativeState.tasksResponse;
    nativeState.tasksResponse = [];

    await mountRootLayout();
    await advanceMs(1_000);
    nativeState.tasksResponse = savedTasks;
    const t = await mountTripScreen();
    await advanceMs(60_000);

    expect(`${heartbeatState(t.heartbeat)} ${completeButtonState(t)}`).toBe(
      "on_trip/T1 complete.disabled=false",
    );
  }, 15_000);

  for (const [label, answer] of [
    ["old answer", "old"],
    ["fresh answer", "fresh"],
    ["503 then fresh", "503"],
  ] as const) {
    it(`H2 (S5 ${label}): clock-out while post-trip shift read is open stops tracking and keeps immediate alert`, async () => {
      vi.useFakeTimers();
      setupOnTripT1();
      completeDriverTaskMock.mockImplementation(async () => {
        nativeState.tasksResponse = [
          {
            ...makeTask("T1", "completed"),
            availableActions: [{ action: "complete", enabled: false }],
          },
        ];
        return {
          status: "completed",
          task: makeTask("T1", "completed"),
          actionReceipt: {
            actionId: "a",
            auditId: "b",
            resourceType: "driver_task",
            resourceId: "T1",
            status: "completed",
            message: "ok",
          },
        };
      });

      const t = await mountTripScreen();
      await advanceMs(1_000);
      const oldShiftResponse = nativeState.shiftsResponse;
      if (answer === "old") {
        listShiftsMock.mockImplementationOnce(
          later(15_000, () => oldShiftResponse),
        );
      }
      if (answer === "fresh") {
        listShiftsMock.mockImplementation(
          later(15_000, () => nativeState.shiftsResponse),
        );
      }
      if (answer === "503") {
        listShiftsMock.mockRejectedValueOnce(new Error("503"));
      }

      alertMock.mockClear();
      await completeCurrentTrip(t);
      expect(alertMock).toHaveBeenCalledTimes(1);

      await advanceMs(answer === "503" ? 1_000 : 10_000);
      nativeState.shiftsResponse = [
        { ...oldShiftResponse[0], status: "completed" },
      ];
      const { syncDriverAvailabilityTracking } =
        await import("../../lib/driver-availability-tracking");
      await act(async () => {
        await syncDriverAvailabilityTracking(null, { bestEffort: true });
        await flushQueue();
      });

      if (answer !== "503") {
        expect(heartbeatState(t.heartbeat)).toBe("null/null");
        expect(nativeState.osUpdatesRunning).toBe(false);
        enqueueDriverLocationEvent.mockClear();
        await advanceMs(6_000);
        await nativeState.taskHandler?.({
          data: { locations: [createLocation(Date.now(), 25.04, 121.57)] },
        });
        await advanceMs(10_000);
        expect(enqueueDriverLocationEvent).not.toHaveBeenCalled();
      }

      await advanceMs(60_000);
      expect(
        `${heartbeatState(t.heartbeat)} os=${nativeState.osUpdatesRunning}`,
      ).toBe("null/null os=false");
    }, 15_000);
  }

  it("H2 boundary: clock-out while T1 is actively on_trip (and while GPS apply is in flight) keeps task tracking running", async () => {
    vi.useFakeTimers();
    setupOnTripT1();
    const gpsGate = deferred<MockLocationObject | null>();
    getCurrentPositionAsync.mockImplementationOnce(() => gpsGate.promise);

    const t = await mountTripScreen();
    await advanceMs(1_000);
    const { syncDriverAvailabilityTracking } =
      await import("../../lib/driver-availability-tracking");

    // Clock out while T1's initial GPS wait is still in flight.
    nativeState.shiftsResponse = [
      { ...activeShiftList()[0], status: "completed" },
    ];
    await act(async () => {
      await syncDriverAvailabilityTracking(null, { bestEffort: true });
      await flushQueue();
    });

    gpsGate.resolve(createLocation(Date.now()));
    await advanceMs(5_000);
    expect(
      `${heartbeatState(t.heartbeat)} os=${nativeState.osUpdatesRunning} ${completeButtonState(t)}`,
    ).toBe("on_trip/T1 os=true complete.disabled=false");

    // Clock out again once T1 is fully active — task tracking must continue.
    await act(async () => {
      await syncDriverAvailabilityTracking(null, { bestEffort: true });
      await flushQueue();
    });
    await advanceMs(5_000);
    expect(
      `${heartbeatState(t.heartbeat)} os=${nativeState.osUpdatesRunning} ${completeButtonState(t)}`,
    ).toBe("on_trip/T1 os=true complete.disabled=false");
  }, 15_000);

  it("S7: permission granted while first apply waits for GPS activates background updates on foreground return", async () => {
    vi.useFakeTimers();
    setupOnTripT1();
    let backgroundGranted = false;
    getBackgroundPermissionsAsync.mockImplementation(async () => ({
      granted: backgroundGranted,
    }));
    requestBackgroundPermissionsAsync.mockImplementation(async () => ({
      granted: backgroundGranted,
    }));
    getCurrentPositionAsync.mockImplementation(
      later(8_000, () => createLocation(Date.now())),
    );

    await mountRootLayout();
    await advanceMs(1_000);
    backgroundGranted = true;
    await emitForeground();
    await advanceMs(60_000);

    const heartbeat = await import("../../lib/driver-location-heartbeat");
    expect(
      `${heartbeatState(heartbeat)} os=${nativeState.osUpdatesRunning}`,
    ).toBe("on_trip/T1 os=true");
  }, 15_000);
});
