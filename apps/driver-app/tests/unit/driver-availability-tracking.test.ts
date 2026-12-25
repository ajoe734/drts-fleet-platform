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
  registerProtectedCacheClearHandler: () => () => {},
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
