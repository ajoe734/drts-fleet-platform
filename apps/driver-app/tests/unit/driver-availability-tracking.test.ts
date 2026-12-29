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
const clockInMock = vi.fn();
const clockOutMock = vi.fn();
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
  getDriverClient: () => {
    if (!nativeState.provisioned) {
      throw new Error("Driver identity is not provisioned.");
    }
    return {
      listDriverTasks: listDriverTasksMock,
      listUnifiedDriverTasksWithMeta: listUnifiedDriverTasksWithMetaMock,
      getDriverTask: getDriverTaskMock,
      getDriverTaskOrder: getOrderMock,
      getOrder: getOrderMock,
      listShifts: listShiftsMock,
      clockIn: clockInMock,
      clockOut: clockOutMock,
      getPlatformPresence: getPlatformPresenceMock,
      isFeatureEnabled: isFeatureEnabledMock,
    };
  },
  getDriverId: () => {
    if (!nativeState.provisioned) {
      throw new Error("Driver identity is not provisioned.");
    }
    return nativeState.driverId;
  },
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
  clockInMock.mockImplementation(async () => {
    const shift = {
      shiftId: "shift-1",
      driverId: nativeState.driverId,
      vehicleId: null,
      status: "active" as const,
      clockedInAt: "2026-12-25T12:00:00.000Z",
      clockedOutAt: null,
      startLocation: null,
      endLocation: null,
      startOdometer: null,
      endOdometer: null,
      notes: null,
      totalHours: null,
    };
    nativeState.shiftsResponse = [shift];
    return shift;
  });
  clockOutMock.mockImplementation(async () => {
    const shift = {
      shiftId: "shift-1",
      driverId: nativeState.driverId,
      vehicleId: null,
      status: "completed" as const,
      clockedInAt: "2026-12-25T12:00:00.000Z",
      clockedOutAt: "2026-12-25T13:00:00.000Z",
      startLocation: null,
      endLocation: null,
      startOdometer: null,
      endOdometer: null,
      notes: null,
      totalHours: 1,
    };
    nativeState.shiftsResponse = [shift];
    return shift;
  });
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

  it("preserves current tracking state on shift or task lookup error and aborts when cancelled", async () => {
    const { reconcileDriverTracking } =
      await import("../../lib/driver-availability-tracking");
    const stopHeartbeat = vi.fn().mockResolvedValue(undefined);
    const syncOnlineAvailableHeartbeat = vi.fn();
    const syncTaskHeartbeat = vi.fn();
    const onShiftLookupError = vi.fn();
    const onTaskLookupError = vi.fn();
    const lookupError = new Error("network down");

    const shiftErrorResult = await reconcileDriverTracking({
      trigger: "foreground",
      listTasks: async () => [],
      listShifts: async () => {
        throw lookupError;
      },
      onShiftLookupError,
      deps: {
        getActiveWorkState: () => "available",
        stopHeartbeat,
        syncOnlineAvailableHeartbeat,
        syncTaskHeartbeat,
      },
    });
    expect(shiftErrorResult.outcome).toBe("preserved_on_shift_error");
    expect(shiftErrorResult.targetWorkState).toBe("available");
    expect(shiftErrorResult.targetTaskId).toBeNull();
    expect(shiftErrorResult.shouldRetry).toBe(true);
    expect(onShiftLookupError).toHaveBeenCalledWith(lookupError);
    expect(stopHeartbeat).not.toHaveBeenCalled();
    expect(syncOnlineAvailableHeartbeat).not.toHaveBeenCalled();

    const taskErrorResult = await reconcileDriverTracking({
      trigger: "trip_end",
      listTasks: async () => {
        throw lookupError;
      },
      listShifts: async () => [{ status: "active" }],
      onTaskLookupError,
      deps: {
        getActiveWorkState: () => "on_trip",
        getActiveTaskId: () => "T1",
        stopHeartbeat,
        syncOnlineAvailableHeartbeat,
        syncTaskHeartbeat,
      },
    });
    expect(taskErrorResult.outcome).toBe("preserved_on_task_error");
    expect(taskErrorResult.targetWorkState).toBe("on_trip");
    expect(taskErrorResult.targetTaskId).toBe("T1");
    expect(taskErrorResult.shouldRetry).toBe(true);
    expect(onTaskLookupError).toHaveBeenCalledWith(lookupError);
    expect(stopHeartbeat).not.toHaveBeenCalled();
    expect(syncOnlineAvailableHeartbeat).not.toHaveBeenCalled();

    const cancelledResult = await reconcileDriverTracking({
      trigger: "foreground",
      listTasks: async () => [],
      listShifts: async () => [{ status: "active" }],
      cancelled: () => true,
      deps: { stopHeartbeat, syncOnlineAvailableHeartbeat, syncTaskHeartbeat },
    });
    expect(cancelledResult.outcome).toBe("cancelled");
    expect(cancelledResult.shouldRetry).toBe(false);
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

describe("R5 tracking decision matrix (6 triggers x 4 task states x 3 shift results + mid-query shift changes)", () => {
  type MatrixTrigger =
    | "startup"
    | "foreground"
    | "periodic"
    | "trip_end"
    | "clock_in"
    | "clock_out";
  type MatrixTaskState =
    | "none"
    | "other_active"
    | "ended_only"
    | "task_list_error";
  type MatrixShiftResult = "active" | "none" | "error";

  type MatrixRow = {
    trigger: MatrixTrigger;
    taskState: MatrixTaskState;
    shiftResult: MatrixShiftResult;
    expectedTarget: string;
    expectedShouldRetry: boolean;
  };

  function makeActiveShiftRecord() {
    return {
      shiftId: "shift-1",
      driverId: nativeState.driverId,
      vehicleId: null,
      status: "active" as const,
      clockedInAt: "2026-12-25T12:00:00.000Z",
      clockedOutAt: null,
      startLocation: null,
      endLocation: null,
      startOdometer: null,
      endOdometer: null,
      notes: null,
      totalHours: null,
    };
  }

  async function mountShiftScreen() {
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const { DriverLocaleProvider } =
      await import("../../lib/driver-locale-context");
    const { default: ShiftScreen } = await import("../../app/shift");
    const el = () =>
      React.createElement(
        DriverLocaleProvider,
        null,
        React.createElement(ShiftScreen),
      );
    let renderer!: MountedRenderer;
    await act(async () => {
      renderer = create(el()) as unknown as MountedRenderer;
      mountedRenderers.push(renderer);
      await flushQueue();
    });
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await flushQueue();
      });
    }
    return { heartbeat, renderer };
  }

  async function pressButton(renderer: MountedRenderer, label: string) {
    const button = findButtonByText(renderer, label);
    expect(button, `button "${label}" must exist`).toBeDefined();
    await act(async () => {
      await (button!.props.onPress as () => unknown)();
      await flushQueue();
    });
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await flushQueue();
      });
    }
  }

  async function advanceTimerMs(ms: number) {
    for (let left = ms; left > 0; left -= 100) {
      const step = Math.min(100, left);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(step);
        await flushQueue();
      });
    }
  }

  const later =
    <T>(ms: number, value: () => T) =>
    () =>
      new Promise<T>((resolve) => {
        setTimeout(() => resolve(value()), ms);
      });

  async function emitForeground() {
    await act(async () => {
      for (const listener of [...nativeState.appStateListeners]) {
        listener("active");
      }
      await flushQueue();
    });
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

  const MATRIX_TRIGGERS: readonly MatrixTrigger[] = [
    "startup",
    "foreground",
    "periodic",
    "trip_end",
    "clock_in",
    "clock_out",
  ];
  const MATRIX_TASK_STATES: readonly MatrixTaskState[] = [
    "none",
    "other_active",
    "ended_only",
    "task_list_error",
  ];
  const MATRIX_SHIFT_RESULTS: readonly MatrixShiftResult[] = [
    "active",
    "none",
    "error",
  ];

  function expectedCell(
    trigger: MatrixTrigger,
    taskState: MatrixTaskState,
    shiftResult: MatrixShiftResult,
  ): MatrixRow {
    if (taskState === "other_active") {
      return {
        trigger,
        taskState,
        shiftResult,
        expectedTarget: "assigned/T2",
        expectedShouldRetry: false,
      };
    }
    if (taskState === "task_list_error") {
      return {
        trigger,
        taskState,
        shiftResult,
        expectedTarget: "on_trip/T1",
        expectedShouldRetry: true,
      };
    }
    if (trigger === "clock_in") {
      return {
        trigger,
        taskState,
        shiftResult,
        expectedTarget: "available/null",
        expectedShouldRetry: false,
      };
    }
    if (trigger === "clock_out") {
      return {
        trigger,
        taskState,
        shiftResult,
        expectedTarget: "null/null",
        expectedShouldRetry: false,
      };
    }
    if (shiftResult === "active") {
      return {
        trigger,
        taskState,
        shiftResult,
        expectedTarget: "available/null",
        expectedShouldRetry: false,
      };
    }
    if (shiftResult === "none") {
      return {
        trigger,
        taskState,
        shiftResult,
        expectedTarget: "null/null",
        expectedShouldRetry: false,
      };
    }
    // shiftResult === "error" with no active task: preserve existing state and retry.
    // `trip_end` starts on `on_trip/T1` before completing T1; startup/foreground/periodic start `available/null` for `none`.
    return {
      trigger,
      taskState,
      shiftResult,
      expectedTarget:
        taskState === "none" && trigger !== "trip_end"
          ? "available/null"
          : "on_trip/T1",
      expectedShouldRetry: true,
    };
  }

  const MATRIX_ROWS: MatrixRow[] = MATRIX_TRIGGERS.flatMap((trigger) =>
    MATRIX_TASK_STATES.flatMap((taskState) =>
      MATRIX_SHIFT_RESULTS.map((shiftResult) =>
        expectedCell(trigger, taskState, shiftResult),
      ),
    ),
  );

  it.each(MATRIX_ROWS)(
    "matrix [$trigger | task=$taskState | shift=$shiftResult] -> $expectedTarget (retry=$expectedShouldRetry)",
    async ({
      trigger,
      taskState,
      shiftResult,
      expectedTarget,
      expectedShouldRetry,
    }) => {
      vi.useFakeTimers();
      const heartbeat = await import("../../lib/driver-location-heartbeat");
      const t1OnTrip = {
        ...makeTask("T1", "on_trip"),
        availableActions: [{ action: "complete", enabled: true }],
      };
      const t1Completed = {
        ...makeTask("T1", "completed"),
        availableActions: [{ action: "complete", enabled: false }],
      };
      const t2Accepted = {
        ...makeTask("T2", "accepted"),
        availableActions: [],
      };
      getOrderMock.mockImplementation(async (id: string) =>
        makeOrder(`order-${id}`),
      );

      const configureShiftMock = (mode: MatrixShiftResult) => {
        if (mode === "active") {
          nativeState.shiftsResponse = [makeActiveShiftRecord()];
          listShiftsMock.mockImplementation(
            async () => nativeState.shiftsResponse,
          );
        } else if (mode === "none") {
          nativeState.shiftsResponse = [];
          listShiftsMock.mockImplementation(
            async () => nativeState.shiftsResponse,
          );
        } else {
          nativeState.shiftsResponse = [];
          listShiftsMock.mockRejectedValue(new Error("503 shift lookup"));
        }
      };

      const configureTaskList = (state: MatrixTaskState) => {
        if (state === "none") {
          nativeState.tasksResponse = [];
          listDriverTasksMock.mockImplementation(
            async () => nativeState.tasksResponse,
          );
        } else if (state === "other_active") {
          nativeState.tasksResponse = [t2Accepted];
          listDriverTasksMock.mockImplementation(
            async () => nativeState.tasksResponse,
          );
        } else if (state === "ended_only") {
          nativeState.tasksResponse = [t1Completed];
          listDriverTasksMock.mockImplementation(
            async () => nativeState.tasksResponse,
          );
        } else {
          listDriverTasksMock.mockRejectedValue(new Error("503 task lookup"));
        }
      };

      if (trigger === "trip_end") {
        // Start on T1 on_trip (opened from job list with taskId=T1), then complete T1.
        nativeState.shiftsResponse = [makeActiveShiftRecord()];
        nativeState.tasksResponse =
          taskState === "other_active" ? [t1OnTrip, t2Accepted] : [t1OnTrip];
        nativeState.params = { taskId: "T1" };
        completeDriverTaskMock.mockImplementation(async () => {
          nativeState.tasksResponse =
            taskState === "other_active"
              ? [t2Accepted, t1Completed]
              : taskState === "ended_only"
                ? [t1Completed]
                : [];
          return {
            status: "completed",
            task: t1Completed,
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

        await mountRootLayout();
        const t = await mountTripScreen();
        await advanceTimerMs(1_000);
        expect(heartbeatState(t.heartbeat)).toBe("on_trip/T1");

        enqueueDriverLocationEvent.mockClear();
        configureShiftMock(shiftResult);
        if (taskState === "task_list_error") {
          listDriverTasksMock.mockRejectedValue(new Error("503 task lookup"));
        }

        await completeCurrentTrip(t);
        await advanceTimerMs(1_500);

        expect(heartbeatState(heartbeat)).toBe(expectedTarget);
        if (taskState === "other_active") {
          await advanceTimerMs(30_000);
          await nativeState.taskHandler?.({
            data: { locations: [createLocation(Date.now(), 25.05, 121.57)] },
          });
          await flushQueue();
          const availableSent = enqueueDriverLocationEvent.mock.calls.filter(
            ([evt]) => evt.workState === "available",
          ).length;
          expect(availableSent).toBe(0);
        }

        if (expectedShouldRetry) {
          // Verify recovery once the failing API recovers.
          configureTaskList("ended_only");
          configureShiftMock("none");
          await advanceTimerMs(4_000);
          expect(heartbeatState(heartbeat)).toBe("null/null");
        }
        return;
      }

      if (trigger === "clock_in" || trigger === "clock_out") {
        // Preload initial shift state so ShiftScreen displays the expected punch button.
        nativeState.shiftsResponse =
          trigger === "clock_out" ? [makeActiveShiftRecord()] : [];
        nativeState.tasksResponse = [];

        const shiftView = await mountShiftScreen();
        await advanceTimerMs(500);

        // Seed heartbeat state matching the scenario BEFORE punching.
        if (taskState === "none") {
          if (trigger === "clock_out") {
            await act(async () => {
              await heartbeat.syncDriverOnlineAvailableHeartbeat();
              await flushQueue();
            });
          } else {
            await act(async () => {
              await heartbeat.stopDriverLocationHeartbeat();
              await flushQueue();
            });
          }
        } else {
          await act(async () => {
            await heartbeat.syncDriverLocationHeartbeat({
              taskId: "T1",
              driverId: nativeState.driverId,
              vehicleId: "veh-1",
              status: "on_trip",
            });
            await flushQueue();
          });
        }

        configureShiftMock(shiftResult);
        configureTaskList(taskState);

        await pressButton(
          shiftView.renderer,
          trigger === "clock_in" ? "上線打卡" : "下線打卡",
        );
        await advanceTimerMs(500);

        expect(heartbeatState(heartbeat)).toBe(expectedTarget);

        if (expectedShouldRetry) {
          configureTaskList("ended_only");
          configureShiftMock("none");
          await advanceTimerMs(4_000);
          expect(heartbeatState(heartbeat)).toBe(
            trigger === "clock_in" ? "available/null" : "null/null",
          );
        }
        return;
      }

      // startup | foreground | periodic
      if (trigger === "startup") {
        // Pre-seed tracking before RootLayout starts (simulates restart/resume state).
        if (taskState === "none") {
          await act(async () => {
            await heartbeat.syncDriverOnlineAvailableHeartbeat();
            await flushQueue();
          });
        } else {
          await act(async () => {
            await heartbeat.syncDriverLocationHeartbeat({
              taskId: "T1",
              driverId: nativeState.driverId,
              vehicleId: "veh-1",
              status: "on_trip",
            });
            await flushQueue();
          });
        }
        configureTaskList(taskState);
        configureShiftMock(shiftResult);
        await mountRootLayout();
        await advanceTimerMs(1_000);
        expect(heartbeatState(heartbeat)).toBe(expectedTarget);
        return;
      }

      // For foreground / periodic: mount cleanly with initial state, then trigger.
      nativeState.shiftsResponse = [makeActiveShiftRecord()];
      nativeState.tasksResponse = taskState === "none" ? [] : [t1OnTrip];
      await mountRootLayout();
      await advanceTimerMs(1_000);
      expect(heartbeatState(heartbeat)).toBe(
        taskState === "none" ? "available/null" : "on_trip/T1",
      );

      configureTaskList(taskState);
      configureShiftMock(shiftResult);
      if (trigger === "foreground") {
        await emitForeground();
        await advanceTimerMs(1_000);
      } else {
        await advanceTimerMs(600_500);
      }
      expect(heartbeatState(heartbeat)).toBe(expectedTarget);
    },
    15_000,
  );

  it("mid-query J2a: foreground waits on slow listShifts after T1 ended elsewhere, clock-out stops immediately", async () => {
    vi.useFakeTimers();
    const t1 = {
      ...makeTask("T1", "on_trip"),
      availableActions: [{ action: "complete", enabled: true }],
    };
    nativeState.shiftsResponse = [makeActiveShiftRecord()];
    nativeState.tasksResponse = [t1];
    await mountRootLayout();
    await advanceTimerMs(1_500);
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    expect(heartbeatState(heartbeat)).toBe("on_trip/T1");

    const shiftGate = deferred<Array<Record<string, unknown>>>();
    nativeState.tasksResponse = [];
    listShiftsMock.mockImplementationOnce(() => shiftGate.promise);
    await emitForeground();
    await advanceTimerMs(1_000);

    const { syncDriverAvailabilityTracking } =
      await import("../../lib/driver-availability-tracking");
    nativeState.shiftsResponse = [];
    await act(async () => {
      await syncDriverAvailabilityTracking(null, { bestEffort: true });
      await flushQueue();
    });
    expect(
      `${heartbeatState(heartbeat)} os=${nativeState.osUpdatesRunning}`,
    ).toBe("null/null os=false");

    // Late old shift response must not restart available tracking.
    shiftGate.resolve([makeActiveShiftRecord()]);
    await advanceTimerMs(5_000);
    expect(
      `${heartbeatState(heartbeat)} os=${nativeState.osUpdatesRunning}`,
    ).toBe("null/null os=false");
  }, 15_000);

  it("mid-query J2b: trip_end with shift lookup continuously failing 503, clock-out stops immediately", async () => {
    vi.useFakeTimers();
    const t1 = {
      ...makeTask("T1", "on_trip"),
      availableActions: [{ action: "complete", enabled: true }],
    };
    const t1Done = {
      ...makeTask("T1", "completed"),
      availableActions: [{ action: "complete", enabled: false }],
    };
    nativeState.shiftsResponse = [makeActiveShiftRecord()];
    nativeState.tasksResponse = [t1];
    nativeState.params = { taskId: "T1" };
    getOrderMock.mockImplementation(async (id: string) =>
      makeOrder(`order-${id}`),
    );
    completeDriverTaskMock.mockImplementation(async () => {
      nativeState.tasksResponse = [t1Done];
      return {
        status: "completed",
        task: t1Done,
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

    await mountRootLayout();
    const t = await mountTripScreen();
    await advanceTimerMs(1_000);
    listShiftsMock.mockRejectedValue(new Error("503"));
    await completeCurrentTrip(t);
    await advanceTimerMs(10_000);

    const { syncDriverAvailabilityTracking } =
      await import("../../lib/driver-availability-tracking");
    nativeState.shiftsResponse = [];
    await act(async () => {
      await syncDriverAvailabilityTracking(null, { bestEffort: true });
      await flushQueue();
    });
    await advanceTimerMs(2_000);
    expect(
      `${heartbeatState(t.heartbeat)} os=${nativeState.osUpdatesRunning}`,
    ).toBe("null/null os=false");
  }, 15_000);

  it("mid-query J2 control: T1 truly in progress, clock-out preserves task tracking", async () => {
    vi.useFakeTimers();
    const t1 = {
      ...makeTask("T1", "on_trip"),
      availableActions: [{ action: "complete", enabled: true }],
    };
    nativeState.shiftsResponse = [makeActiveShiftRecord()];
    nativeState.tasksResponse = [t1];
    nativeState.params = { taskId: "T1" };
    getOrderMock.mockImplementation(async (id: string) =>
      makeOrder(`order-${id}`),
    );
    await mountRootLayout();
    const t = await mountTripScreen();
    await advanceTimerMs(1_500);

    const { syncDriverAvailabilityTracking } =
      await import("../../lib/driver-availability-tracking");
    nativeState.shiftsResponse = [];
    await act(async () => {
      await syncDriverAvailabilityTracking(null, { bestEffort: true });
      await flushQueue();
    });
    await advanceTimerMs(5_000);
    expect(
      `${heartbeatState(t.heartbeat)} os=${nativeState.osUpdatesRunning} ${completeButtonState(t)}`,
    ).toBe("on_trip/T1 os=true complete.disabled=false");
  }, 15_000);

  it.each(["trip_end", "foreground"] as const)(
    "mid-query J3 (%s): off-shift slow listShifts returning [] must not stop tracking after clock-in",
    async (origin) => {
      vi.useFakeTimers();
      const t1 = {
        ...makeTask("T1", "on_trip"),
        availableActions: [{ action: "complete", enabled: true }],
      };
      const t1Done = {
        ...makeTask("T1", "completed"),
        availableActions: [{ action: "complete", enabled: false }],
      };
      nativeState.shiftsResponse = [];
      nativeState.tasksResponse = [t1];
      nativeState.params = { taskId: "T1" };
      getOrderMock.mockImplementation(async (id: string) =>
        makeOrder(`order-${id}`),
      );
      const shiftGate = deferred<Array<Record<string, unknown>>>();

      const heartbeat = await import("../../lib/driver-location-heartbeat");
      if (origin === "trip_end") {
        completeDriverTaskMock.mockImplementation(async () => {
          nativeState.tasksResponse = [t1Done];
          return {
            status: "completed",
            task: t1Done,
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
        await advanceTimerMs(1_000);
        listShiftsMock.mockImplementationOnce(() => shiftGate.promise);
        await completeCurrentTrip(t);
        await advanceTimerMs(1_000);
      } else {
        await mountRootLayout();
        await advanceTimerMs(1_500);
        nativeState.tasksResponse = [];
        listShiftsMock.mockImplementationOnce(() => shiftGate.promise);
        await emitForeground();
        await advanceTimerMs(1_000);
      }

      const { syncDriverAvailabilityTracking } =
        await import("../../lib/driver-availability-tracking");
      nativeState.shiftsResponse = [makeActiveShiftRecord()];
      await act(async () => {
        await syncDriverAvailabilityTracking(makeActiveShiftRecord(), {
          bestEffort: true,
        });
        await flushQueue();
      });
      shiftGate.resolve([]);
      await advanceTimerMs(10_000);
      expect(
        `${heartbeatState(heartbeat)} os=${nativeState.osUpdatesRunning}`,
      ).toBe("available/null os=true");
    },
    15_000,
  );

  it("mid-query U4: stale foreground listDriverTasks must not re-track completed T1 or block clock-out", async () => {
    vi.useFakeTimers();
    const t1 = {
      ...makeTask("T1", "on_trip"),
      availableActions: [{ action: "complete", enabled: true }],
    };
    const t1Done = {
      ...makeTask("T1", "completed"),
      availableActions: [{ action: "complete", enabled: false }],
    };
    nativeState.shiftsResponse = [makeActiveShiftRecord()];
    nativeState.tasksResponse = [t1];
    nativeState.params = { taskId: "T1" };
    getOrderMock.mockImplementation(async (id: string) =>
      makeOrder(`order-${id}`),
    );
    completeDriverTaskMock.mockImplementation(async () => {
      nativeState.tasksResponse = [t1Done];
      return {
        status: "completed",
        task: t1Done,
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

    await mountRootLayout();
    const t = await mountTripScreen();
    await advanceTimerMs(1_500);
    const staleTasks = [t1];
    listShiftsMock.mockImplementation(
      later(5_000, () => nativeState.shiftsResponse),
    );
    listDriverTasksMock.mockImplementationOnce(later(1_500, () => staleTasks));
    await emitForeground();
    await completeCurrentTrip(t);
    await advanceTimerMs(3_000);

    const { syncDriverAvailabilityTracking } =
      await import("../../lib/driver-availability-tracking");
    nativeState.shiftsResponse = [];
    await act(async () => {
      await syncDriverAvailabilityTracking(null, { bestEffort: true });
      await flushQueue();
    });
    await advanceTimerMs(2_000);
    expect(
      `${heartbeatState(t.heartbeat)} os=${nativeState.osUpdatesRunning}`,
    ).toBe("null/null os=false");
  }, 15_000);

  it("mid-query U6: complete T1 -> clock-out -> clock-in while initial shift read is open ends available", async () => {
    vi.useFakeTimers();
    const t1 = {
      ...makeTask("T1", "on_trip"),
      availableActions: [{ action: "complete", enabled: true }],
    };
    const t1Done = {
      ...makeTask("T1", "completed"),
      availableActions: [{ action: "complete", enabled: false }],
    };
    nativeState.shiftsResponse = [makeActiveShiftRecord()];
    nativeState.tasksResponse = [t1];
    nativeState.params = { taskId: "T1" };
    getOrderMock.mockImplementation(async (id: string) =>
      makeOrder(`order-${id}`),
    );
    completeDriverTaskMock.mockImplementation(async () => {
      nativeState.tasksResponse = [t1Done];
      return {
        status: "completed",
        task: t1Done,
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
    await advanceTimerMs(1_000);
    const shiftGate = deferred<Array<Record<string, unknown>>>();
    listShiftsMock.mockImplementationOnce(() => shiftGate.promise);
    await completeCurrentTrip(t);
    await advanceTimerMs(1_000);

    const { syncDriverAvailabilityTracking } =
      await import("../../lib/driver-availability-tracking");
    nativeState.shiftsResponse = [];
    await act(async () => {
      await syncDriverAvailabilityTracking(null, { bestEffort: true });
      await flushQueue();
    });
    expect(heartbeatState(t.heartbeat)).toBe("null/null");

    nativeState.shiftsResponse = [makeActiveShiftRecord()];
    await act(async () => {
      await syncDriverAvailabilityTracking(makeActiveShiftRecord(), {
        bestEffort: true,
      });
      await flushQueue();
    });
    shiftGate.resolve([]);
    await advanceTimerMs(5_000);
    expect(
      `${heartbeatState(t.heartbeat)} os=${nativeState.osUpdatesRunning}`,
    ).toBe("available/null os=true");
  }, 15_000);

  it.each(MATRIX_TRIGGERS)(
    "unprovisioned during %s stops tracking immediately",
    async (trigger) => {
      vi.useFakeTimers();
      const heartbeat = await import("../../lib/driver-location-heartbeat");
      nativeState.shiftsResponse = [makeActiveShiftRecord()];
      nativeState.tasksResponse = [makeTask("T1", "on_trip")];
      nativeState.params = { taskId: "T1" };
      getOrderMock.mockImplementation(async (id: string) =>
        makeOrder(`order-${id}`),
      );

      if (trigger === "clock_in" || trigger === "clock_out") {
        await act(async () => {
          await heartbeat.syncDriverOnlineAvailableHeartbeat();
          await flushQueue();
        });
        nativeState.provisioned = false;
        const { syncDriverAvailabilityTracking } =
          await import("../../lib/driver-availability-tracking");
        await act(async () => {
          await syncDriverAvailabilityTracking(
            trigger === "clock_in" ? makeActiveShiftRecord() : null,
            { bestEffort: true, isProvisioned: () => nativeState.provisioned },
          );
          await flushQueue();
        });
        expect(
          `${heartbeatState(heartbeat)} os=${nativeState.osUpdatesRunning}`,
        ).toBe("null/null os=false");
        return;
      }

      if (trigger === "trip_end") {
        await mountRootLayout();
        await mountTripScreen();
        await advanceTimerMs(1_000);
        expect(heartbeatState(heartbeat)).toBe("on_trip/T1");
        nativeState.provisioned = false;
        nativeState.tasksResponse = [];
        await emitForeground();
        await advanceTimerMs(1_000);
        expect(
          `${heartbeatState(heartbeat)} os=${nativeState.osUpdatesRunning}`,
        ).toBe("null/null os=false");
        return;
      }

      await mountRootLayout();
      await advanceTimerMs(1_000);
      expect(heartbeatState(heartbeat)).toBe("on_trip/T1");
      nativeState.provisioned = false;
      if (trigger === "startup") {
        await mountRootLayout();
        await advanceTimerMs(1_000);
      } else if (trigger === "foreground") {
        await emitForeground();
        await advanceTimerMs(1_000);
      } else {
        await advanceTimerMs(600_500);
      }
      expect(
        `${heartbeatState(heartbeat)} os=${nativeState.osUpdatesRunning}`,
      ).toBe("null/null os=false");
    },
    15_000,
  );

  it.each(MATRIX_ROWS)(
    "reconcileDriverTracking unit matrix [$trigger | task=$taskState | shift=$shiftResult] -> $expectedTarget (retry=$expectedShouldRetry)",
    async ({
      trigger,
      taskState,
      shiftResult,
      expectedTarget,
      expectedShouldRetry,
    }) => {
      const { reconcileDriverTracking } =
        await import("../../lib/driver-availability-tracking");
      const initialWorkState =
        taskState === "none" && trigger !== "trip_end"
          ? ("available" as const)
          : ("on_trip" as const);
      const initialTaskId = initialWorkState === "on_trip" ? "T1" : null;
      let currentWorkState: "available" | "assigned" | "on_trip" | null =
        initialWorkState;
      let currentTaskId: string | null = initialTaskId;
      let mutationEpoch = 1;

      const stopHeartbeat = vi.fn(async () => {
        currentWorkState = null;
        currentTaskId = null;
        mutationEpoch += 1;
      });
      const syncOnlineAvailableHeartbeat = vi.fn(async () => {
        currentWorkState = "available";
        currentTaskId = null;
        mutationEpoch += 1;
        return {
          status: "active" as const,
          message: null,
          latestUpdate: null,
        };
      });
      const syncTaskHeartbeat = vi.fn(
        async (
          task: {
            taskId: string;
            status: string;
          } | null,
        ) => {
          if (!task) {
            await stopHeartbeat();
            return {
              status: "idle" as const,
              message: null,
              latestUpdate: null,
            };
          }
          currentWorkState =
            task.status === "accepted" ? "assigned" : "on_trip";
          currentTaskId = task.taskId;
          mutationEpoch += 1;
          return {
            status: "active" as const,
            message: null,
            latestUpdate: null,
          };
        },
      );

      const listTasks =
        taskState === "task_list_error"
          ? async () => {
              throw new Error("503 task lookup");
            }
          : async () =>
              taskState === "none"
                ? []
                : taskState === "other_active"
                  ? [
                      {
                        taskId: "T2",
                        driverId: nativeState.driverId,
                        vehicleId: "veh-1",
                        status: "accepted",
                      },
                      {
                        taskId: "T1",
                        driverId: nativeState.driverId,
                        vehicleId: "veh-1",
                        status: "completed",
                      },
                    ]
                  : [
                      {
                        taskId: "T1",
                        driverId: nativeState.driverId,
                        vehicleId: "veh-1",
                        status: "completed",
                      },
                    ];

      const listShifts =
        shiftResult === "error"
          ? async () => {
              throw new Error("503 shift lookup");
            }
          : async () =>
              shiftResult === "active" ? [{ status: "active" }] : [];

      const result = await reconcileDriverTracking({
        trigger,
        confirmedEndedTaskId: trigger === "trip_end" ? "T1" : null,
        isProvisioned: () => true,
        listTasks,
        listShifts:
          trigger === "clock_in" || trigger === "clock_out"
            ? undefined
            : listShifts,
        knownShift:
          trigger === "clock_in"
            ? { status: "active" }
            : trigger === "clock_out"
              ? null
              : undefined,
        deps: {
          getActiveWorkState: () => currentWorkState,
          getActiveTaskId: () => currentTaskId,
          getTrackedOrPendingTaskId: () => currentTaskId,
          getMutationEpoch: () => mutationEpoch,
          stopHeartbeat,
          syncOnlineAvailableHeartbeat,
          syncTaskHeartbeat,
        },
      });

      expect(
        `${String(result.targetWorkState)}/${String(result.targetTaskId)}`,
      ).toBe(expectedTarget);
      expect(`${String(currentWorkState)}/${String(currentTaskId)}`).toBe(
        expectedTarget,
      );
      expect(result.shouldRetry).toBe(expectedShouldRetry);
    },
  );

  // R6 matrix extensions: known-shift actions starting from available/idle with task_list_error or late active task.
  it("unit matrix [clock_out | initial=available/null | task=task_list_error | knownShift=null] stops immediately with retry and upgrades on recovery", async () => {
    const { reconcileDriverTracking } =
      await import("../../lib/driver-availability-tracking");
    let currentWorkState: "available" | "assigned" | "on_trip" | null =
      "available";
    let currentTaskId: string | null = null;
    let mutationEpoch = 1;
    const stopHeartbeat = vi.fn(async () => {
      currentWorkState = null;
      currentTaskId = null;
      mutationEpoch += 1;
    });
    const syncOnlineAvailableHeartbeat = vi.fn();
    const syncTaskHeartbeat = vi.fn(
      async (task: { taskId: string; status: string } | null) => {
        if (!task) {
          await stopHeartbeat();
          return { status: "idle" as const, message: null, latestUpdate: null };
        }
        currentWorkState = task.status === "accepted" ? "assigned" : "on_trip";
        currentTaskId = task.taskId;
        mutationEpoch += 1;
        return { status: "active" as const, message: null, latestUpdate: null };
      },
    );

    const errResult = await reconcileDriverTracking({
      trigger: "clock_out",
      knownShift: null,
      isProvisioned: () => true,
      listTasks: async () => {
        throw new Error("503 task lookup");
      },
      deps: {
        getActiveWorkState: () => currentWorkState,
        getActiveTaskId: () => currentTaskId,
        getTrackedOrPendingTaskId: () => currentTaskId,
        getMutationEpoch: () => mutationEpoch,
        stopHeartbeat,
        syncOnlineAvailableHeartbeat,
        syncTaskHeartbeat,
      },
    });
    expect(stopHeartbeat).toHaveBeenCalledTimes(1);
    expect(`${String(currentWorkState)}/${String(currentTaskId)}`).toBe(
      "null/null",
    );
    expect(
      `${String(errResult.targetWorkState)}/${String(errResult.targetTaskId)}`,
    ).toBe("null/null");
    expect(errResult.shouldRetry).toBe(true);

    // Recovery with an active task switches to tracking that task.
    const recoverActive = await reconcileDriverTracking({
      trigger: "shift_refresh",
      knownShift: null,
      isProvisioned: () => true,
      listTasks: async () => [
        {
          taskId: "T2",
          driverId: nativeState.driverId,
          vehicleId: "veh-1",
          status: "accepted",
        },
      ],
      deps: {
        getActiveWorkState: () => currentWorkState,
        getActiveTaskId: () => currentTaskId,
        getTrackedOrPendingTaskId: () => currentTaskId,
        getMutationEpoch: () => mutationEpoch,
        stopHeartbeat,
        syncOnlineAvailableHeartbeat,
        syncTaskHeartbeat,
      },
    });
    expect(`${String(currentWorkState)}/${String(currentTaskId)}`).toBe(
      "assigned/T2",
    );
    expect(recoverActive.outcome).toBe("synced_task");
    expect(recoverActive.shouldRetry).toBe(false);

    // Recovery with empty task list from available/null stays stopped.
    currentWorkState = "available";
    currentTaskId = null;
    const recoverEmpty = await reconcileDriverTracking({
      trigger: "shift_refresh",
      knownShift: null,
      isProvisioned: () => true,
      listTasks: async () => [],
      deps: {
        getActiveWorkState: () => currentWorkState,
        getActiveTaskId: () => currentTaskId,
        getTrackedOrPendingTaskId: () => currentTaskId,
        getMutationEpoch: () => mutationEpoch,
        stopHeartbeat,
        syncOnlineAvailableHeartbeat,
        syncTaskHeartbeat,
      },
    });
    expect(`${String(currentWorkState)}/${String(currentTaskId)}`).toBe(
      "null/null",
    );
    expect(recoverEmpty.outcome).toBe("stopped_off_shift");
    expect(recoverEmpty.shouldRetry).toBe(false);
  });

  it("unit matrix [shift_refresh | initial=available/null | task=task_list_error | knownShift=null] stops immediately with retry", async () => {
    const { reconcileDriverTracking } =
      await import("../../lib/driver-availability-tracking");
    let currentWorkState: "available" | "assigned" | "on_trip" | null =
      "available";
    let currentTaskId: string | null = null;
    let mutationEpoch = 1;
    const stopHeartbeat = vi.fn(async () => {
      currentWorkState = null;
      currentTaskId = null;
      mutationEpoch += 1;
    });

    const result = await reconcileDriverTracking({
      trigger: "shift_refresh",
      knownShift: null,
      isProvisioned: () => true,
      listTasks: async () => {
        throw new Error("503 task lookup");
      },
      deps: {
        getActiveWorkState: () => currentWorkState,
        getActiveTaskId: () => currentTaskId,
        getTrackedOrPendingTaskId: () => currentTaskId,
        getMutationEpoch: () => mutationEpoch,
        stopHeartbeat,
        syncOnlineAvailableHeartbeat: vi.fn(),
        syncTaskHeartbeat: vi.fn(),
      },
    });
    expect(stopHeartbeat).toHaveBeenCalledTimes(1);
    expect(`${String(currentWorkState)}/${String(currentTaskId)}`).toBe(
      "null/null",
    );
    expect(
      `${String(result.targetWorkState)}/${String(result.targetTaskId)}`,
    ).toBe("null/null");
    expect(result.shouldRetry).toBe(true);
  });

  it.each(["clock_in", "shift_refresh"] as const)(
    "unit matrix [%s | initial=null/null | task=task_list_error | knownShift=active] starts available with retry and upgrades on recovery",
    async (trigger) => {
      const { reconcileDriverTracking } =
        await import("../../lib/driver-availability-tracking");
      let currentWorkState: "available" | "assigned" | "on_trip" | null = null;
      let currentTaskId: string | null = null;
      let mutationEpoch = 1;
      const syncOnlineAvailableHeartbeat = vi.fn(async () => {
        currentWorkState = "available";
        currentTaskId = null;
        mutationEpoch += 1;
        return { status: "active" as const, message: null, latestUpdate: null };
      });
      const syncTaskHeartbeat = vi.fn(
        async (task: { taskId: string; status: string } | null) => {
          if (!task) {
            currentWorkState = null;
            currentTaskId = null;
            mutationEpoch += 1;
            return {
              status: "idle" as const,
              message: null,
              latestUpdate: null,
            };
          }
          currentWorkState =
            task.status === "accepted" ? "assigned" : "on_trip";
          currentTaskId = task.taskId;
          mutationEpoch += 1;
          return {
            status: "active" as const,
            message: null,
            latestUpdate: null,
          };
        },
      );

      const errResult = await reconcileDriverTracking({
        trigger,
        knownShift: { status: "active" },
        isProvisioned: () => true,
        listTasks: async () => {
          throw new Error("503 task lookup");
        },
        deps: {
          getActiveWorkState: () => currentWorkState,
          getActiveTaskId: () => currentTaskId,
          getTrackedOrPendingTaskId: () => currentTaskId,
          getMutationEpoch: () => mutationEpoch,
          stopHeartbeat: vi.fn(),
          syncOnlineAvailableHeartbeat,
          syncTaskHeartbeat,
        },
      });
      expect(syncOnlineAvailableHeartbeat).toHaveBeenCalledTimes(1);
      expect(`${String(currentWorkState)}/${String(currentTaskId)}`).toBe(
        "available/null",
      );
      expect(
        `${String(errResult.targetWorkState)}/${String(errResult.targetTaskId)}`,
      ).toBe("available/null");
      expect(errResult.shouldRetry).toBe(true);

      // Recovery with active task upgrades to that task.
      const recoverResult = await reconcileDriverTracking({
        trigger: "shift_refresh",
        knownShift: { status: "active" },
        isProvisioned: () => true,
        listTasks: async () => [
          {
            taskId: "T2",
            driverId: nativeState.driverId,
            vehicleId: "veh-1",
            status: "accepted",
          },
        ],
        deps: {
          getActiveWorkState: () => currentWorkState,
          getActiveTaskId: () => currentTaskId,
          getTrackedOrPendingTaskId: () => currentTaskId,
          getMutationEpoch: () => mutationEpoch,
          stopHeartbeat: vi.fn(),
          syncOnlineAvailableHeartbeat,
          syncTaskHeartbeat,
        },
      });
      expect(`${String(currentWorkState)}/${String(currentTaskId)}`).toBe(
        "assigned/T2",
      );
      expect(recoverResult.outcome).toBe("synced_task");
      expect(recoverResult.shouldRetry).toBe(false);
    },
  );

  it("unit matrix [clock_out | initial=available/null | task=other_active | knownShift=null] stops immediately then tracks T2 once list resolves", async () => {
    const { reconcileDriverTracking } =
      await import("../../lib/driver-availability-tracking");
    let currentWorkState: "available" | "assigned" | "on_trip" | null =
      "available";
    let currentTaskId: string | null = null;
    let mutationEpoch = 1;
    const order: string[] = [];
    const listGate = deferred<
      Array<{
        taskId: string;
        driverId: string;
        vehicleId: string;
        status: string;
      }>
    >();

    const stopHeartbeat = vi.fn(async () => {
      order.push("stop");
      currentWorkState = null;
      currentTaskId = null;
      mutationEpoch += 1;
    });
    const syncTaskHeartbeat = vi.fn(
      async (task: { taskId: string; status: string } | null) => {
        order.push(`track:${task?.taskId ?? "null"}`);
        if (task) {
          currentWorkState =
            task.status === "accepted" ? "assigned" : "on_trip";
          currentTaskId = task.taskId;
          mutationEpoch += 1;
        }
        return { status: "active" as const, message: null, latestUpdate: null };
      },
    );

    const reconciling = reconcileDriverTracking({
      trigger: "clock_out",
      knownShift: null,
      isProvisioned: () => true,
      listTasks: () => listGate.promise,
      deps: {
        getActiveWorkState: () => currentWorkState,
        getActiveTaskId: () => currentTaskId,
        getTrackedOrPendingTaskId: () => currentTaskId,
        getMutationEpoch: () => mutationEpoch,
        stopHeartbeat,
        syncOnlineAvailableHeartbeat: vi.fn(),
        syncTaskHeartbeat,
      },
    });
    await flushQueue();
    expect(order).toEqual(["stop"]);
    expect(`${String(currentWorkState)}/${String(currentTaskId)}`).toBe(
      "null/null",
    );

    listGate.resolve([
      {
        taskId: "T2",
        driverId: nativeState.driverId,
        vehicleId: "veh-1",
        status: "accepted",
      },
    ]);
    const result = await reconciling;
    expect(order).toEqual(["stop", "track:T2"]);
    expect(`${String(currentWorkState)}/${String(currentTaskId)}`).toBe(
      "assigned/T2",
    );
    expect(result.outcome).toBe("synced_task");
  });

  // R6 regressions: K1a, K1b, K1d, K10, K3, K2 (open=true/false + interleaved), L1.
  const clockLaterR6 =
    <T>(ms: number, fail = false, value?: () => T) =>
    () =>
      new Promise<T>((resolve, reject) => {
        setTimeout(() => {
          if (fail) {
            reject(new Error("timeout"));
          } else {
            resolve(value!());
          }
        }, ms);
      });

  const backgroundLiveSent = () =>
    enqueueDriverLocationEvent.mock.calls
      .filter(
        ([evt]: Array<{
          transportMode?: string;
          preserveKeyEvent?: boolean;
        }>) => evt.transportMode === "background" && !evt.preserveKeyEvent,
      )
      .map(
        ([evt]: Array<{ workState?: string; taskId?: string | null }>) =>
          `${String(evt.workState)}/${String(evt.taskId)}`,
      );

  async function driveSecondsR6(
    heartbeat: {
      getActiveDriverHeartbeatWorkState(): unknown;
      getActiveDriverHeartbeatTaskId(): unknown;
    },
    seconds: number,
  ) {
    let stoppedAfter: number | null = null;
    let moveStep = 0;
    for (let s = 1; s <= seconds; s += 1) {
      await advanceTimerMs(1_000);
      if (s % 30 === 0 && nativeState.osUpdatesRunning) {
        moveStep += 1;
        await nativeState.taskHandler?.({
          data: {
            locations: [createLocation(Date.now(), 25.03 + moveStep * 0.002)],
          },
        });
        await flushQueue();
      }
      if (stoppedAfter === null && heartbeatState(heartbeat) === "null/null") {
        stoppedAfter = s;
      }
    }
    return stoppedAfter;
  }

  async function setupWaitingDriverOnShiftPage() {
    vi.useFakeTimers();
    nativeState.shiftsResponse = [makeActiveShiftRecord()];
    nativeState.tasksResponse = [];
    await mountRootLayout();
    const shiftView = await mountShiftScreen();
    await advanceTimerMs(2_000);
    expect(heartbeatState(shiftView.heartbeat)).toBe("available/null");
    enqueueDriverLocationEvent.mockClear();
    alertMock.mockClear();
    return shiftView;
  }

  it("R6 K1a: waiting driver clocks out while task list keeps failing 503 -> stops immediately with 0 background locations", async () => {
    const s = await setupWaitingDriverOnShiftPage();
    listDriverTasksMock.mockRejectedValue(new Error("503"));
    await pressButton(s.renderer, "下線打卡");
    const stoppedAfter = await driveSecondsR6(s.heartbeat, 95);
    expect({
      state: heartbeatState(s.heartbeat),
      os: nativeState.osUpdatesRunning,
      stoppedAfter,
      liveSent: backgroundLiveSent(),
      alerts: alertMock.mock.calls.length,
    }).toEqual({
      state: "null/null",
      os: false,
      stoppedAfter: 1,
      liveSent: [],
      alerts: 1,
    });
  }, 15_000);

  it("R6 K1b: waiting driver clocks out while task list hangs 30s -> stops and alerts within 1s", async () => {
    const s = await setupWaitingDriverOnShiftPage();
    listDriverTasksMock.mockImplementation(clockLaterR6(30_000, true));
    const button = findButtonByText(s.renderer, "下線打卡");
    expect(button).toBeDefined();
    await act(async () => {
      void (button!.props.onPress as () => unknown)();
      await flushQueue();
    });
    await advanceTimerMs(1_000);
    const earlyState = heartbeatState(s.heartbeat);
    const earlyAlerts = alertMock.mock.calls.length;
    const stoppedAfter = await driveSecondsR6(s.heartbeat, 95);
    expect({
      earlyState,
      earlyAlerts,
      state: heartbeatState(s.heartbeat),
      os: nativeState.osUpdatesRunning,
      stoppedAfter,
      liveSent: backgroundLiveSent(),
      alerts: alertMock.mock.calls.length,
    }).toEqual({
      earlyState: "null/null",
      earlyAlerts: 1,
      state: "null/null",
      os: false,
      stoppedAfter: 1,
      liveSent: [],
      alerts: 1,
    });
  }, 15_000);

  it("R6 K1d: T1 confirmed ended while both reads fail -> clock-out stops immediately", async () => {
    vi.useFakeTimers();
    const t1 = {
      ...makeTask("T1", "on_trip"),
      availableActions: [{ action: "complete", enabled: true }],
    };
    const t1Done = {
      ...makeTask("T1", "completed"),
      availableActions: [{ action: "complete", enabled: false }],
    };
    nativeState.shiftsResponse = [makeActiveShiftRecord()];
    nativeState.tasksResponse = [t1];
    nativeState.params = { taskId: "T1" };
    getOrderMock.mockImplementation(async (id: string) =>
      makeOrder(`order-${id}`),
    );
    completeDriverTaskMock.mockImplementation(async () => {
      listDriverTasksMock.mockRejectedValue(new Error("503"));
      listShiftsMock.mockRejectedValue(new Error("503"));
      return {
        status: "completed",
        task: t1Done,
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

    await mountRootLayout();
    const s = await mountShiftScreen();
    const t = await mountTripScreen();
    await advanceTimerMs(2_000);
    await completeCurrentTrip(t);
    await advanceTimerMs(5_000);
    enqueueDriverLocationEvent.mockClear();
    alertMock.mockClear();

    await pressButton(s.renderer, "下線打卡");
    const stoppedAfter = await driveSecondsR6(s.heartbeat, 95);
    expect({
      state: heartbeatState(s.heartbeat),
      os: nativeState.osUpdatesRunning,
      stoppedAfter,
      liveSent: backgroundLiveSent(),
      alerts: alertMock.mock.calls.length,
    }).toEqual({
      state: "null/null",
      os: false,
      stoppedAfter: 1,
      liveSent: [],
      alerts: 1,
    });
  }, 15_000);

  it("R6 K10: shift ended elsewhere and shift_refresh reads no shift while task list fails 503 -> stops immediately", async () => {
    vi.useFakeTimers();
    nativeState.shiftsResponse = [makeActiveShiftRecord()];
    await mountRootLayout();
    await advanceTimerMs(2_000);
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    expect(heartbeatState(heartbeat)).toBe("available/null");

    nativeState.shiftsResponse = [];
    listDriverTasksMock.mockRejectedValue(new Error("503"));
    enqueueDriverLocationEvent.mockClear();
    await mountShiftScreen();
    const stoppedAfter = await driveSecondsR6(heartbeat, 95);
    expect({
      state: heartbeatState(heartbeat),
      os: nativeState.osUpdatesRunning,
      stoppedAfter,
      liveSent: backgroundLiveSent(),
      alerts: alertMock.mock.calls.length,
    }).toEqual({
      state: "null/null",
      os: false,
      stoppedAfter: 1,
      liveSent: [],
      alerts: 0,
    });
  }, 15_000);

  it("R6 K3: clock-in succeeds while task list keeps failing 503 -> starts available tracking and upgrades when task list recovers", async () => {
    vi.useFakeTimers();
    await mountRootLayout();
    const s = await mountShiftScreen();
    await advanceTimerMs(2_000);
    listDriverTasksMock.mockRejectedValue(new Error("503"));
    enqueueDriverLocationEvent.mockClear();
    alertMock.mockClear();

    await pressButton(s.renderer, "上線打卡");
    await driveSecondsR6(s.heartbeat, 95);
    expect({
      state: heartbeatState(s.heartbeat),
      os: nativeState.osUpdatesRunning,
      liveCount: backgroundLiveSent().length,
    }).toEqual({
      state: "available/null",
      os: true,
      liveCount: 3,
    });

    // When task list later recovers with an active task, retry upgrades to tracking it.
    nativeState.tasksResponse = [makeTask("T2", "accepted")];
    listDriverTasksMock.mockImplementation(
      async () => nativeState.tasksResponse,
    );
    await advanceTimerMs(4_000);
    expect(heartbeatState(s.heartbeat)).toBe("assigned/T2");
  }, 15_000);

  it.each([true, false])(
    "R6 K2: stale foreground list (T1 in progress) landing after T1 completed and applied keeps available/null (tripPageOpen=%s)",
    async (tripPageOpen) => {
      vi.useFakeTimers();
      const t1 = {
        ...makeTask("T1", "on_trip"),
        availableActions: [{ action: "complete", enabled: true }],
      };
      const t1Done = {
        ...makeTask("T1", "completed"),
        availableActions: [{ action: "complete", enabled: false }],
      };
      nativeState.shiftsResponse = [makeActiveShiftRecord()];
      nativeState.tasksResponse = [t1];
      nativeState.params = { taskId: "T1" };
      getOrderMock.mockImplementation(async (id: string) =>
        makeOrder(`order-${id}`),
      );
      completeDriverTaskMock.mockImplementation(async () => {
        nativeState.tasksResponse = [t1Done];
        return {
          status: "completed",
          task: t1Done,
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

      await mountRootLayout();
      const t = await mountTripScreen();
      await advanceTimerMs(2_000);

      // Stale foreground task list returns T1 still on_trip after 4s.
      listDriverTasksMock.mockImplementationOnce(
        clockLaterR6(4_000, false, () => [t1]),
      );
      await emitForeground();
      await completeCurrentTrip(t);
      await advanceTimerMs(1_000);
      const applied = heartbeatState(t.heartbeat);
      if (!tripPageOpen) {
        act(() => t.renderer.unmount());
        const idx = mountedRenderers.indexOf(t.renderer);
        if (idx >= 0) {
          mountedRenderers.splice(idx, 1);
        }
      }
      // Interleave a shift_refresh before the stale foreground list resolves.
      await mountShiftScreen();
      const trail: string[] = [];
      for (let i = 0; i < 14; i += 1) {
        await advanceTimerMs(1_000);
        trail.push(heartbeatState(t.heartbeat));
      }
      await driveSecondsR6(t.heartbeat, 60);
      expect({
        applied,
        trail: [...new Set(trail)],
        end: heartbeatState(t.heartbeat),
      }).toEqual({
        applied: "available/null",
        trail: ["available/null"],
        end: "available/null",
      });
    },
    15_000,
  );

  it("R6 L1: signing out while TripScreen remains mounted stops tracking with zero unhandled rejections", async () => {
    const seen: string[] = [];
    const onUnhandled = (error: unknown) => {
      seen.push(
        String(error instanceof Error ? error.message : (error ?? "unknown")),
      );
    };
    const previousListeners = process.listeners("unhandledRejection");
    process.removeAllListeners("unhandledRejection");
    process.on("unhandledRejection", onUnhandled);
    try {
      const t1 = {
        ...makeTask("T1", "on_trip"),
        availableActions: [{ action: "complete", enabled: true }],
      };
      nativeState.shiftsResponse = [makeActiveShiftRecord()];
      nativeState.tasksResponse = [t1];
      nativeState.params = { taskId: "T1" };
      getOrderMock.mockImplementation(async (id: string) =>
        makeOrder(`order-${id}`),
      );
      const t = await mountTripScreen();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
      const before = heartbeatState(t.heartbeat);
      await act(async () => {
        nativeState.provisioned = false;
        for (const handler of [...protectedCacheClearHandlers]) {
          await handler();
        }
        await flushQueue();
      });
      await t.settle();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
      expect({
        before,
        after: heartbeatState(t.heartbeat),
        os: nativeState.osUpdatesRunning,
        unhandled: seen,
      }).toEqual({
        before: "on_trip/T1",
        after: "null/null",
        os: false,
        unhandled: [],
      });
    } finally {
      process.off("unhandledRejection", onUnhandled);
      for (const listener of previousListeners) {
        process.on("unhandledRejection", listener as never);
      }
    }
  });

  it("uses the single formal driver-location-heartbeat dependency directly and supports explicit deps test injection", async () => {
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const availability = await import("../../lib/driver-availability-tracking");
    availability.resetDriverTrackingDecisionState();

    // Formal dependency path (single formal module import, no indirection).
    const formalOnShift = await availability.reconcileDriverTracking({
      trigger: "trip_end",
      confirmedEndedTaskId: "T-formal-on",
      isProvisioned: () => true,
      listTasks: async () => [],
      listShifts: async () => [makeActiveShiftRecord()],
      bestEffort: true,
    });
    expect(formalOnShift.outcome).toBe("synced_available");
    expect(heartbeatState(heartbeat)).toBe("available/null");

    const formalOffShift = await availability.reconcileDriverTracking({
      trigger: "trip_end",
      confirmedEndedTaskId: "T-formal-off",
      isProvisioned: () => true,
      listTasks: async () => [],
      listShifts: async () => [],
      bestEffort: true,
    });
    expect(formalOffShift.outcome).toBe("stopped_off_shift");
    expect(heartbeatState(heartbeat)).toBe("null/null");

    // Explicit deps injection overrides the formal module for isolated tests.
    const injectedStop = vi.fn(async () => undefined);
    const injectedAvailable = vi.fn(async () => ({
      status: "active" as const,
      message: null,
      latestUpdate: null,
    }));
    const injectedResult = await availability.reconcileDriverTracking({
      trigger: "trip_end",
      confirmedEndedTaskId: "T-injected",
      isProvisioned: () => true,
      listTasks: async () => [],
      listShifts: async () => [makeActiveShiftRecord()],
      bestEffort: true,
      deps: {
        getActiveWorkState: () => null,
        getActiveTaskId: () => null,
        getTrackedOrPendingTaskId: () => null,
        getMutationEpoch: () => 0,
        stopHeartbeat: injectedStop,
        syncOnlineAvailableHeartbeat: injectedAvailable,
      },
    });
    expect(injectedResult.outcome).toBe("synced_available");
    expect(injectedAvailable).toHaveBeenCalledTimes(1);
    expect(injectedStop).not.toHaveBeenCalled();
    expect(heartbeatState(heartbeat)).toBe("null/null");
  });

  it("throws MissingDriverLocationDependencyError loudly instead of swallowing missing formal dependencies even with bestEffort: true", async () => {
    vi.resetModules();
    vi.doMock("@/lib/driver-location-heartbeat", () => ({}));
    try {
      const availability =
        await import("../../lib/driver-availability-tracking");
      availability.resetDriverTrackingDecisionState();

      await expect(
        availability.reconcileDriverTracking({
          trigger: "trip_end",
          confirmedEndedTaskId: "T-missing-stop",
          isProvisioned: () => true,
          listTasks: async () => [],
          listShifts: async () => [],
          bestEffort: true,
        }),
      ).rejects.toThrow(availability.MissingDriverLocationDependencyError);

      await expect(
        availability.reconcileDriverTracking({
          trigger: "trip_end",
          confirmedEndedTaskId: "T-missing-avail",
          isProvisioned: () => true,
          listTasks: async () => [],
          listShifts: async () => [makeActiveShiftRecord()],
          bestEffort: true,
        }),
      ).rejects.toThrow("syncDriverOnlineAvailableHeartbeat");

      await expect(
        availability.reconcileDriverTracking({
          trigger: "startup",
          isProvisioned: () => true,
          listTasks: async () => [
            {
              taskId: "T-missing-task",
              driverId: nativeState.driverId,
              vehicleId: "veh-1",
              status: "on_trip",
            },
          ],
          listShifts: async () => [],
          bestEffort: true,
        }),
      ).rejects.toThrow("syncDriverLocationHeartbeat");
    } finally {
      vi.doUnmock("@/lib/driver-location-heartbeat");
      vi.resetModules();
    }
  });

  it("TripScreen completion covers on-shift, off-shift, shift lookup failure, and stale shift response", async () => {
    // 1. On-shift -> transitions to available/null
    nativeState.shiftsResponse = [makeActiveShiftRecord()];
    createCompletedTripFixture(nativeState.driverId);
    const tOn = await mountTripScreen();
    expect(heartbeatState(tOn.heartbeat)).toBe("on_trip/task-1");
    await completeCurrentTrip(tOn);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    expect(heartbeatState(tOn.heartbeat)).toBe("available/null");
    act(() => {
      tOn.renderer.unmount();
    });
    mountedRenderers.splice(mountedRenderers.indexOf(tOn.renderer as never), 1);

    // 2. Off-shift -> stops tracking (null/null)
    nativeState.shiftsResponse = [];
    createCompletedTripFixture(nativeState.driverId);
    const tOff = await mountTripScreen();
    expect(heartbeatState(tOff.heartbeat)).toBe("on_trip/task-1");
    await completeCurrentTrip(tOff);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    expect(heartbeatState(tOff.heartbeat)).toBe("null/null");
    act(() => {
      tOff.renderer.unmount();
    });
    mountedRenderers.splice(
      mountedRenderers.indexOf(tOff.renderer as never),
      1,
    );

    // 3. Shift lookup failure -> preserves prior tracking state (does not stop)
    createCompletedTripFixture(nativeState.driverId);
    const tErr = await mountTripScreen();
    expect(heartbeatState(tErr.heartbeat)).toBe("on_trip/task-1");
    listShiftsMock.mockRejectedValue(new Error("503 shift outage"));
    await completeCurrentTrip(tErr);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    expect(heartbeatState(tErr.heartbeat)).toBe("on_trip/task-1");
    listShiftsMock.mockImplementation(async () => nativeState.shiftsResponse);
    act(() => {
      tErr.renderer.unmount();
    });
    mountedRenderers.splice(
      mountedRenderers.indexOf(tErr.renderer as never),
      1,
    );

    // 4. Stale shift response after clock_out epoch bump -> discarded, does not restart available
    const staleShift = deferred<ReturnType<typeof makeActiveShiftRecord>[]>();
    createCompletedTripFixture(nativeState.driverId);
    const tStale = await mountTripScreen();
    expect(heartbeatState(tStale.heartbeat)).toBe("on_trip/task-1");
    listShiftsMock.mockImplementationOnce(() => staleShift.promise);
    await completeCurrentTrip(tStale);
    const availability = await import("../../lib/driver-availability-tracking");
    await availability.reconcileDriverTracking({
      trigger: "clock_out",
      knownShift: null,
      confirmedEndedTaskId: "task-1",
      isProvisioned: () => true,
      listTasks: async () => [],
    });
    expect(heartbeatState(tStale.heartbeat)).toBe("null/null");
    staleShift.resolve([makeActiveShiftRecord()]);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    expect(heartbeatState(tStale.heartbeat)).toBe("null/null");
  });

  it("TripScreen switching from tracked on_trip task to non-tracked pending_acceptance task covers on-shift, off-shift, shift lookup failure, and stale shift response", async () => {
    const pendingTask = makeTask("T-pending-switch", "pending_acceptance");
    getOrderMock.mockImplementation(async (id: string) =>
      makeOrder(`order-${id}`),
    );
    const switchScenario = async (label: string) => {
      const t = await mountTripScreen();
      await t.heartbeat.syncDriverLocationHeartbeat({
        taskId: `T-prev-${label}`,
        driverId: nativeState.driverId,
        vehicleId: "veh-1",
        status: "on_trip",
      });
      expect(heartbeatState(t.heartbeat)).toBe(`on_trip/T-prev-${label}`);
      act(() => {
        t.renderer.unmount();
      });
      mountedRenderers.splice(mountedRenderers.indexOf(t.renderer as never), 1);
      nativeState.tasksResponse = [pendingTask];
      nativeState.params = { taskId: "T-pending-switch" };
      return mountTripScreen();
    };

    // 1. On-shift -> transitions from T-prev to available/null
    nativeState.shiftsResponse = [makeActiveShiftRecord()];
    nativeState.tasksResponse = [pendingTask];
    nativeState.params = { taskId: "T-pending-switch" };
    const tOn = await switchScenario("on");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(heartbeatState(tOn.heartbeat)).toBe("available/null");
    act(() => {
      tOn.renderer.unmount();
    });
    mountedRenderers.splice(mountedRenderers.indexOf(tOn.renderer as never), 1);

    // 2. Off-shift -> stops tracking (null/null)
    nativeState.shiftsResponse = [];
    const tOff = await switchScenario("off");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(heartbeatState(tOff.heartbeat)).toBe("null/null");
    act(() => {
      tOff.renderer.unmount();
    });
    mountedRenderers.splice(
      mountedRenderers.indexOf(tOff.renderer as never),
      1,
    );

    // 3. Shift lookup failure -> preserves prior task tracking state (does not stop)
    listShiftsMock.mockRejectedValueOnce(new Error("503 shift outage"));
    const tErr = await switchScenario("err");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(heartbeatState(tErr.heartbeat)).toBe("on_trip/T-prev-err");
    act(() => {
      tErr.renderer.unmount();
    });
    mountedRenderers.splice(
      mountedRenderers.indexOf(tErr.renderer as never),
      1,
    );

    // 4. Stale shift response after another active task takes over -> discarded, preserves new task
    const staleShift = deferred<ReturnType<typeof makeActiveShiftRecord>[]>();
    listShiftsMock.mockImplementationOnce(() => staleShift.promise);
    const tStale = await switchScenario("stale");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    await tStale.heartbeat.syncDriverLocationHeartbeat({
      taskId: "T-new-takeover",
      driverId: nativeState.driverId,
      vehicleId: "veh-1",
      status: "on_trip",
    });
    staleShift.resolve([makeActiveShiftRecord()]);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(heartbeatState(tStale.heartbeat)).toBe("on_trip/T-new-takeover");
  });

  it("TripScreen skips redundant listShifts on non-tracked pending_acceptance task when idle or available, but reconciles when task heartbeat active or unprovisioned", async () => {
    const pendingTask = makeTask("T-pending", "pending_acceptance");
    nativeState.shiftsResponse = [makeActiveShiftRecord()];
    nativeState.tasksResponse = [pendingTask];
    nativeState.params = { taskId: "T-pending" };
    getOrderMock.mockImplementation(async (id: string) =>
      makeOrder(`order-${id}`),
    );

    // 1. Idle runtime -> no redundant listShifts
    listShiftsMock.mockClear();
    const tIdle = await mountTripScreen();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    expect(listShiftsMock).not.toHaveBeenCalled();
    act(() => {
      tIdle.renderer.unmount();
    });
    mountedRenderers.splice(
      mountedRenderers.indexOf(tIdle.renderer as never),
      1,
    );

    // 2. online_available runtime -> no redundant listShifts
    const availability = await import("../../lib/driver-availability-tracking");
    await availability.reconcileDriverTracking({
      trigger: "shift_refresh",
      knownShift: makeActiveShiftRecord(),
      isProvisioned: () => true,
      listTasks: async () => [
        pendingTask as unknown as {
          taskId: string;
          driverId: string;
          status: string;
        },
      ],
    });
    expect(heartbeatState(tIdle.heartbeat)).toBe("available/null");
    listShiftsMock.mockClear();
    const tAvail = await mountTripScreen();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    expect(listShiftsMock).not.toHaveBeenCalled();
    act(() => {
      tAvail.renderer.unmount();
    });
    mountedRenderers.splice(
      mountedRenderers.indexOf(tAvail.renderer as never),
      1,
    );

    // 3. Active task heartbeat in runtime -> must reconcile and query listShifts
    await tIdle.heartbeat.syncDriverLocationHeartbeat({
      taskId: "T-prev",
      driverId: nativeState.driverId,
      vehicleId: "veh-1",
      status: "on_trip",
    });
    expect(heartbeatState(tIdle.heartbeat)).toBe("on_trip/T-prev");
    nativeState.tasksResponse = [pendingTask];
    listShiftsMock.mockClear();
    const tPrev = await mountTripScreen();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(listShiftsMock).toHaveBeenCalled();
    act(() => {
      tPrev.renderer.unmount();
    });
    mountedRenderers.splice(
      mountedRenderers.indexOf(tPrev.renderer as never),
      1,
    );

    // 4. Unprovisioned -> must stop tracking without crashing
    await tIdle.heartbeat.syncDriverLocationHeartbeat({
      taskId: "T-unprov",
      driverId: nativeState.driverId,
      vehicleId: "veh-1",
      status: "on_trip",
    });
    nativeState.provisioned = false;
    await mountTripScreen();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(heartbeatState(tIdle.heartbeat)).toBe("null/null");
  });

  it("R8 M4 real race: clock_out during in-flight online_available apply cancels it immediately even when listTasks fails, while live task apply continues", async () => {
    const availability = await import("../../lib/driver-availability-tracking");
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    availability.resetDriverTrackingDecisionState();

    // 1. In-flight available apply held before transportMode leaves "none"
    const availQueueGate = deferred<void>();
    initializeDriverLocationOfflineQueue.mockImplementationOnce(
      () => availQueueGate.promise,
    );
    const pendingAvailable = heartbeat.syncDriverOnlineAvailableHeartbeat();
    await flushQueue();
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBeNull();

    listDriverTasksMock.mockRejectedValueOnce(new Error("503 task lookup"));
    const clockOutResult = await availability.reconcileDriverTracking({
      trigger: "clock_out",
      knownShift: null,
      isProvisioned: () => true,
      listTasks: () => listDriverTasksMock(),
    });
    expect(clockOutResult.targetWorkState).toBeNull();
    expect(clockOutResult.shouldRetry).toBe(true);

    availQueueGate.resolve(undefined);
    const availableSettled = await pendingAvailable;
    await flushQueue();
    expect(availableSettled.status).toBe("idle");
    expect(heartbeatState(heartbeat)).toBe("null/null");
    expect(startLocationUpdatesAsync).not.toHaveBeenCalled();
    expect(enqueueDriverLocationEvent).not.toHaveBeenCalled();

    // 2. Control: in-flight LIVE task apply (on_trip/T1) must NOT be cancelled by clock_out
    const taskQueueGate = deferred<void>();
    initializeDriverLocationOfflineQueue.mockImplementationOnce(
      () => taskQueueGate.promise,
    );
    const pendingTask = heartbeat.syncDriverLocationHeartbeat({
      taskId: "T1-inflight-live",
      driverId: nativeState.driverId,
      vehicleId: "veh-1",
      status: "on_trip",
    });
    await flushQueue();
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBeNull();

    listDriverTasksMock.mockRejectedValueOnce(new Error("503 task lookup"));
    const clockOutDuringTask = await availability.reconcileDriverTracking({
      trigger: "clock_out",
      knownShift: null,
      isProvisioned: () => true,
      listTasks: () => listDriverTasksMock(),
    });
    expect(clockOutDuringTask.outcome).toBe("preserved_on_task_error");
    expect(clockOutDuringTask.targetTaskId).toBe("T1-inflight-live");

    taskQueueGate.resolve(undefined);
    const taskSettled = await pendingTask;
    await flushQueue();
    expect(taskSettled.status).toBe("active");
    expect(heartbeatState(heartbeat)).toBe("on_trip/T1-inflight-live");
    await heartbeat.stopDriverLocationHeartbeat();
  });

  it("R8 M7: ShiftScreen handleClockIn starts available and alerts immediately while listTasks is pending (empty, T2 upgrade, bg denied, live task, clock_out/sign-out)", async () => {
    vi.useFakeTimers();

    // (a) Slow empty task list -> starts available and alerts before listTasks resolves, no duplicate start
    await mountRootLayout();
    const s = await mountShiftScreen();
    await advanceTimerMs(500);
    alertMock.mockClear();
    startLocationUpdatesAsync.mockClear();
    const slowEmptyList = deferred<Array<Record<string, unknown>>>();
    listDriverTasksMock.mockImplementationOnce(() => slowEmptyList.promise);

    const punchInBtn = findButtonByText(s.renderer, "上線打卡");
    expect(punchInBtn).toBeDefined();
    await act(async () => {
      void (punchInBtn!.props.onPress as () => unknown)();
      await flushQueue();
    });
    await advanceTimerMs(200);
    expect(heartbeatState(s.heartbeat)).toBe("available/null");
    expect(nativeState.osUpdatesRunning).toBe(true);
    expect(alertMock).toHaveBeenCalledTimes(1);
    const startCallsBeforeResolve = startLocationUpdatesAsync.mock.calls.length;

    slowEmptyList.resolve([]);
    await advanceTimerMs(500);
    expect(heartbeatState(s.heartbeat)).toBe("available/null");
    expect(startLocationUpdatesAsync.mock.calls.length).toBe(
      startCallsBeforeResolve,
    );

    // Clock out to reset for (b)
    await pressButton(s.renderer, "下線打卡");
    await advanceTimerMs(300);
    expect(heartbeatState(s.heartbeat)).toBe("null/null");

    // (b) Slow task list returning T2 -> available & alert immediately, upgrades to assigned/T2 when resolved
    alertMock.mockClear();
    const slowT2List = deferred<Array<Record<string, unknown>>>();
    listDriverTasksMock.mockImplementationOnce(() => slowT2List.promise);
    const punchInBtnB = findButtonByText(s.renderer, "上線打卡");
    expect(punchInBtnB).toBeDefined();
    await act(async () => {
      void (punchInBtnB!.props.onPress as () => unknown)();
      await flushQueue();
    });
    await advanceTimerMs(200);
    expect(heartbeatState(s.heartbeat)).toBe("available/null");
    expect(alertMock).toHaveBeenCalledTimes(1);

    slowT2List.resolve([
      {
        ...makeTask("T2-after-clockin", "accepted"),
        availableActions: [],
      },
    ]);
    await advanceTimerMs(500);
    expect(heartbeatState(s.heartbeat)).toBe("assigned/T2-after-clockin");

    // (c) Background permission denied -> alerts permission message immediately without hanging on slow list
    await pressButton(s.renderer, "下線打卡");
    await advanceTimerMs(300);
    alertMock.mockClear();
    const slowPermList = deferred<Array<Record<string, unknown>>>();
    listDriverTasksMock.mockImplementationOnce(() => slowPermList.promise);
    const availability = await import("../../lib/driver-availability-tracking");
    const permSpy = vi
      .spyOn(s.heartbeat, "syncDriverOnlineAvailableHeartbeat")
      .mockResolvedValueOnce({
        status: "permission_denied",
        reason: "BACKGROUND_LOCATION_REQUIRED",
        message: "需要背景定位權限",
        latestUpdate: null,
      });
    const punchInBtnC = findButtonByText(s.renderer, "上線打卡");
    expect(punchInBtnC).toBeDefined();
    await act(async () => {
      void (punchInBtnC!.props.onPress as () => unknown)();
      await flushQueue();
    });
    await advanceTimerMs(200);
    expect(alertMock).toHaveBeenCalledTimes(1);
    expect(String(alertMock.mock.calls[0]?.[0] ?? "")).toContain("背景定位");
    permSpy.mockRestore();
    slowPermList.resolve([]);
    await advanceTimerMs(300);

    // (d) Already-tracked live task on_trip/T1 is NOT interrupted by clock_in while listTasks is pending
    nativeState.tasksResponse = [makeTask("T1-live-keep", "on_trip")];
    await s.heartbeat.syncDriverLocationHeartbeat({
      taskId: "T1-live-keep",
      driverId: nativeState.driverId,
      vehicleId: "veh-1",
      status: "on_trip",
    });
    await pressButton(s.renderer, "下線打卡");
    await advanceTimerMs(300);
    expect(heartbeatState(s.heartbeat)).toBe("on_trip/T1-live-keep");
    alertMock.mockClear();
    const slowLiveList = deferred<Array<Record<string, unknown>>>();
    listDriverTasksMock.mockImplementationOnce(() => slowLiveList.promise);
    const punchInBtnD = findButtonByText(s.renderer, "上線打卡");
    expect(punchInBtnD).toBeDefined();
    await act(async () => {
      void (punchInBtnD!.props.onPress as () => unknown)();
      await flushQueue();
    });
    await advanceTimerMs(200);
    expect(heartbeatState(s.heartbeat)).toBe("on_trip/T1-live-keep");
    expect(alertMock).toHaveBeenCalledTimes(1);
    slowLiveList.resolve([makeTask("T1-live-keep", "on_trip")]);
    await advanceTimerMs(300);
    expect(heartbeatState(s.heartbeat)).toBe("on_trip/T1-live-keep");

    // (e) Sign-out while clock_in's slow listTasks is pending -> stops and stays stopped
    nativeState.tasksResponse = [];
    await s.heartbeat.stopDriverLocationHeartbeat();
    await pressButton(s.renderer, "下線打卡");
    await advanceTimerMs(300);
    const slowSignOutList = deferred<Array<Record<string, unknown>>>();
    listDriverTasksMock.mockImplementationOnce(() => slowSignOutList.promise);
    const punchInBtnE = findButtonByText(s.renderer, "上線打卡");
    expect(punchInBtnE).toBeDefined();
    await act(async () => {
      void (punchInBtnE!.props.onPress as () => unknown)();
      await flushQueue();
    });
    await advanceTimerMs(200);
    expect(heartbeatState(s.heartbeat)).toBe("available/null");
    await act(async () => {
      nativeState.provisioned = false;
      for (const handler of [...protectedCacheClearHandlers]) {
        await handler();
      }
      await flushQueue();
    });
    slowSignOutList.resolve([makeTask("T-late-after-signout", "accepted")]);
    await advanceTimerMs(500);
    expect(heartbeatState(s.heartbeat)).toBe("null/null");
    expect(availability.getDriverAvailabilityStateEpoch()).toBeGreaterThan(0);
  });

  it("R8 sign-out guard: ShiftScreen handleClockIn and handleClockOut do not acquire client or throw unhandled rejections after sign-out", async () => {
    const seen: string[] = [];
    const onUnhandled = (error: unknown) => {
      seen.push(String((error as Error)?.message ?? error));
    };
    const prev = process.listeners("unhandledRejection");
    process.removeAllListeners("unhandledRejection");
    process.on("unhandledRejection", onUnhandled);
    try {
      // 1. handleClockIn: sign out while evaluateDriverOnlineGateNow awaits permission check
      nativeState.shiftsResponse = [];
      const sIn = await mountShiftScreen();
      await flushQueue();
      const gatePerm = deferred<{ granted: boolean }>();
      getForegroundPermissionsAsync.mockImplementationOnce(
        () => gatePerm.promise,
      );
      clockInMock.mockClear();
      alertMock.mockClear();
      const punchInBtn = findButtonByText(sIn.renderer, "上線打卡");
      expect(punchInBtn).toBeDefined();
      let clockInPromise!: Promise<unknown>;
      await act(async () => {
        clockInPromise = Promise.resolve(
          (punchInBtn!.props.onPress as () => unknown)(),
        );
        await flushQueue();
      });
      await act(async () => {
        nativeState.provisioned = false;
        for (const handler of [...protectedCacheClearHandlers]) {
          await handler();
        }
        await flushQueue();
      });
      gatePerm.resolve({ granted: true });
      await act(async () => {
        await clockInPromise;
        await flushQueue();
      });
      expect(clockInMock).not.toHaveBeenCalled();
      expect(heartbeatState(sIn.heartbeat)).toBe("null/null");
      expect(seen).toEqual([]);

      act(() => {
        sIn.renderer.unmount();
      });
      mountedRenderers.splice(
        mountedRenderers.indexOf(sIn.renderer as never),
        1,
      );

      // 2. handleClockOut: sign out before invoking captured onPress
      nativeState.provisioned = true;
      nativeState.shiftsResponse = [makeActiveShiftRecord()];
      const sOut = await mountShiftScreen();
      await flushQueue();
      clockOutMock.mockClear();
      const punchOutBtn = findButtonByText(sOut.renderer, "下線打卡");
      expect(punchOutBtn).toBeDefined();
      const onPressOut = punchOutBtn!.props.onPress as () => unknown;
      await act(async () => {
        nativeState.provisioned = false;
        for (const handler of [...protectedCacheClearHandlers]) {
          await handler();
        }
        await flushQueue();
      });
      await act(async () => {
        await onPressOut();
        await flushQueue();
      });
      expect(clockOutMock).not.toHaveBeenCalled();
      expect(heartbeatState(sOut.heartbeat)).toBe("null/null");
      expect(seen).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      for (const listener of prev) {
        process.on("unhandledRejection", listener as never);
      }
    }
  });

  it("R9 N2 boundary (1): automatic triggers pass requestPermissions=false while clock_in/shift_refresh default to true", async () => {
    const { reconcileDriverTracking } =
      await import("../../lib/driver-availability-tracking");
    const recorded: Array<unknown> = [];
    const deps = {
      getActiveWorkState: () => null,
      getActiveTaskId: () => null,
      getMutationEpoch: () => 0,
      stopHeartbeat: vi.fn(async () => undefined),
      syncOnlineAvailableHeartbeat: vi.fn(async (options?: unknown) => {
        recorded.push(options);
        return {
          status: "permission_denied" as const,
          reason: "BACKGROUND_LOCATION_REQUIRED" as const,
          message: "blocked",
          latestUpdate: null,
        };
      }),
      syncTaskHeartbeat: vi.fn(async () => ({
        status: "idle" as const,
        message: null,
        latestUpdate: null,
      })),
    };

    for (const trigger of [
      "startup",
      "foreground",
      "periodic",
      "trip_end",
    ] as const) {
      await reconcileDriverTracking({
        trigger,
        knownShift: { status: "active" },
        listTasks: async () => [],
        deps,
      });
    }
    for (const trigger of ["clock_in", "shift_refresh"] as const) {
      await reconcileDriverTracking({
        trigger,
        knownShift: { status: "active" },
        listTasks: async () => [],
        deps,
      });
    }
    await reconcileDriverTracking({
      trigger: "shift_refresh",
      requestPermissions: false,
      knownShift: { status: "active" },
      listTasks: async () => [],
      deps,
    });

    expect(recorded).toEqual([
      { requestPermissions: false },
      { requestPermissions: false },
      { requestPermissions: false },
      { requestPermissions: false },
      { requestPermissions: true },
      { requestPermissions: true },
      { requestPermissions: false },
    ]);
  });

  it("F3: passes requestPermissions through syncTaskHeartbeat for active tasks", async () => {
    const { reconcileDriverTracking } =
      await import("../../lib/driver-availability-tracking");
    const task = {
      taskId: "task-f3-reconcile",
      driverId: "driver-1",
      vehicleId: "veh-1",
      status: "on_trip",
    };
    const recorded: Array<{ trigger: string; options: unknown }> = [];
    const deps = {
      getActiveWorkState: () => null,
      getActiveTaskId: () => null,
      getMutationEpoch: () => 0,
      stopHeartbeat: vi.fn(async () => undefined),
      syncOnlineAvailableHeartbeat: vi.fn(async () => ({
        status: "idle" as const,
        message: null,
        latestUpdate: null,
      })),
      syncTaskHeartbeat: vi.fn(
        async (_assignment: unknown, options?: unknown) => {
          recorded.push({ trigger: currentTrigger, options });
          return {
            status: "active" as const,
            message: null,
            latestUpdate: null,
          };
        },
      ),
    };
    let currentTrigger = "";

    for (const trigger of [
      "startup",
      "foreground",
      "periodic",
      "trip_end",
      "clock_out",
    ] as const) {
      currentTrigger = trigger;
      await reconcileDriverTracking({
        trigger,
        listTasks: async () => [task],
        deps,
      });
    }
    for (const trigger of ["clock_in", "shift_refresh"] as const) {
      currentTrigger = trigger;
      await reconcileDriverTracking({
        trigger,
        listTasks: async () => [task],
        deps,
      });
    }
    currentTrigger = "shift_refresh_silent";
    await reconcileDriverTracking({
      trigger: "shift_refresh",
      requestPermissions: false,
      listTasks: async () => [task],
      deps,
    });

    expect(recorded).toEqual([
      { trigger: "startup", options: { requestPermissions: false } },
      { trigger: "foreground", options: { requestPermissions: false } },
      { trigger: "periodic", options: { requestPermissions: false } },
      { trigger: "trip_end", options: { requestPermissions: false } },
      { trigger: "clock_out", options: { requestPermissions: false } },
      { trigger: "clock_in", options: { requestPermissions: true } },
      { trigger: "shift_refresh", options: { requestPermissions: true } },
      {
        trigger: "shift_refresh_silent",
        options: { requestPermissions: false },
      },
    ]);
  });

  it("R9 N2 (60s Android permission-screen loop): on shift without task and missing background permission prompts 0 times", async () => {
    vi.useFakeTimers();
    let bgRequests = 0;
    nativeState.shiftsResponse = [makeActiveShiftRecord()];
    nativeState.tasksResponse = [];
    getBackgroundPermissionsAsync.mockResolvedValue({ granted: false });
    requestBackgroundPermissionsAsync.mockImplementation(async () => {
      bgRequests += 1;
      for (const l of [...nativeState.appStateListeners]) l("background");
      await new Promise((r) => setTimeout(r, 1_000));
      setTimeout(() => {
        for (const l of [...nativeState.appStateListeners]) l("active");
      }, 0);
      return { granted: false };
    });
    listDriverTasksMock.mockImplementation(
      later(300, () => nativeState.tasksResponse),
    );
    listShiftsMock.mockImplementation(
      later(300, () => nativeState.shiftsResponse),
    );

    await mountRootLayout();
    for (let left = 60_000; left > 0; left -= 500) {
      await advanceTimerMs(Math.min(500, left));
    }

    const heartbeat = await import("../../lib/driver-location-heartbeat");
    expect(
      `requests=${bgRequests} ${heartbeatState(heartbeat)} os=${nativeState.osUpdatesRunning}`,
    ).toBe("requests=0 null/null os=false");
  }, 20_000);

  it("R9 N7 boundary (4): granting background permission in OS settings resumes available tracking on foreground without prompting", async () => {
    vi.useFakeTimers();
    nativeState.shiftsResponse = [makeActiveShiftRecord()];
    nativeState.tasksResponse = [];
    getBackgroundPermissionsAsync.mockResolvedValue({ granted: false });
    requestBackgroundPermissionsAsync.mockResolvedValue({ granted: false });

    await mountRootLayout();
    await advanceTimerMs(1_000);
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    expect(heartbeatState(heartbeat)).toBe("null/null");
    expect(nativeState.osUpdatesRunning).toBe(false);

    getBackgroundPermissionsAsync.mockResolvedValue({ granted: true });
    requestBackgroundPermissionsAsync.mockClear();
    await emitForeground();
    await advanceTimerMs(1_000);

    expect(
      `${heartbeatState(heartbeat)} os=${nativeState.osUpdatesRunning} asked=${requestBackgroundPermissionsAsync.mock.calls.length}`,
    ).toBe("available/null os=true asked=0");
  });

  it("R9 N2 boundary (2): shift page load and clock_in prompt as baseline, while 3s retry never prompts", async () => {
    vi.useFakeTimers();
    // 1. Shift page load (`shift_refresh`) with active shift and missing bg permission preserves baseline prompt
    nativeState.shiftsResponse = [makeActiveShiftRecord()];
    nativeState.tasksResponse = [];
    getBackgroundPermissionsAsync.mockResolvedValue({ granted: false });
    requestBackgroundPermissionsAsync.mockResolvedValue({ granted: false });
    const sActive = await mountShiftScreen();
    await advanceTimerMs(500);
    expect(requestBackgroundPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(heartbeatState(sActive.heartbeat)).toBe("null/null");
    act(() => {
      sActive.renderer.unmount();
    });
    mountedRenderers.splice(
      mountedRenderers.indexOf(sActive.renderer as never),
      1,
    );

    // 2. Clock-in: gate passes, then OS bg permission is denied when heartbeat starts and listTasks returns 503.
    //    Clock-in prompts once and alerts; subsequent 3s retries do NOT prompt, and granting in OS resumes tracking.
    nativeState.shiftsResponse = [];
    requestBackgroundPermissionsAsync.mockClear();
    alertMock.mockClear();
    let gateReadCount = 0;
    getBackgroundPermissionsAsync.mockImplementation(async () => {
      gateReadCount += 1;
      // First checks (mount refreshGate + handleClockIn evaluateDriverOnlineGateNow) pass,
      // then permission is revoked right before syncDriverOnlineAvailableHeartbeat.
      return { granted: gateReadCount <= 2 };
    });
    listDriverTasksMock.mockRejectedValue(new Error("503"));

    const sClockIn = await mountShiftScreen();
    await advanceTimerMs(300);
    await pressButton(sClockIn.renderer, "上線打卡");
    await advanceTimerMs(300);
    expect(requestBackgroundPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(alertMock).toHaveBeenCalledTimes(1);
    expect(String(alertMock.mock.calls[0]?.[0] ?? "")).toContain("背景定位");
    expect(heartbeatState(sClockIn.heartbeat)).toBe("null/null");

    // Advance past four 3-second retries (both 503 and then empty list): zero extra prompts.
    await advanceTimerMs(6_500);
    listDriverTasksMock.mockResolvedValue([]);
    await advanceTimerMs(6_500);
    expect(requestBackgroundPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(heartbeatState(sClockIn.heartbeat)).toBe("null/null");
    expect(nativeState.osUpdatesRunning).toBe(false);

    // Now force another failing retry + grant in OS settings: resumes available without prompting.
    listDriverTasksMock.mockRejectedValueOnce(new Error("503"));
    // Trigger foreground refresh to verify silent recovery path after OS grant.
    getBackgroundPermissionsAsync.mockResolvedValue({ granted: true });
    await sClockIn.heartbeat.syncDriverOnlineAvailableHeartbeat({
      requestPermissions: false,
    });
    await advanceTimerMs(300);
    expect(requestBackgroundPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(heartbeatState(sClockIn.heartbeat)).toBe("available/null");
    expect(nativeState.osUpdatesRunning).toBe(true);
  });

  it("R9 N2 boundary (3): in-flight silent foreground check does not swallow concurrent clock_in prompt (grant & deny)", async () => {
    vi.useFakeTimers();
    const { reconcileDriverTracking } =
      await import("../../lib/driver-availability-tracking");
    const heartbeat = await import("../../lib/driver-location-heartbeat");

    // Case A: deny -> clock_in still prompts once and returns BACKGROUND_LOCATION_REQUIRED
    getForegroundPermissionsAsync.mockResolvedValue({ granted: true });
    getBackgroundPermissionsAsync.mockResolvedValue({ granted: false });
    requestBackgroundPermissionsAsync.mockResolvedValue({ granted: false });
    const gateDeny = deferred<void>();
    initializeDriverLocationOfflineQueue.mockImplementationOnce(
      () => gateDeny.promise,
    );

    const silentDeny = reconcileDriverTracking({
      trigger: "foreground",
      knownShift: { status: "active" },
      listTasks: async () => [],
    });
    await flushQueue();
    const clockInDeny = reconcileDriverTracking({
      trigger: "clock_in",
      knownShift: { status: "active" },
      listTasks: async () => [],
    });
    await flushQueue();
    gateDeny.resolve(undefined);
    const [silentDenyRes, clockInDenyRes] = await Promise.all([
      silentDeny,
      clockInDeny,
    ]);
    expect(requestBackgroundPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(silentDenyRes.trackingResult?.status).toBe("permission_denied");
    expect(clockInDenyRes.trackingResult).toMatchObject({
      status: "permission_denied",
      reason: "BACKGROUND_LOCATION_REQUIRED",
    });
    expect(heartbeatState(heartbeat)).toBe("null/null");
    expect(nativeState.osUpdatesRunning).toBe(false);

    // Case B: grant -> clock_in prompts once and starts available/null os=true
    requestBackgroundPermissionsAsync.mockClear();
    let granted = false;
    getBackgroundPermissionsAsync.mockImplementation(async () => ({ granted }));
    requestBackgroundPermissionsAsync.mockImplementation(async () => {
      granted = true;
      return { granted: true };
    });
    const gateGrant = deferred<void>();
    initializeDriverLocationOfflineQueue.mockImplementationOnce(
      () => gateGrant.promise,
    );

    const silentGrant = reconcileDriverTracking({
      trigger: "foreground",
      knownShift: { status: "active" },
      listTasks: async () => [],
    });
    await flushQueue();
    const clockInGrant = reconcileDriverTracking({
      trigger: "clock_in",
      knownShift: { status: "active" },
      listTasks: async () => [],
    });
    await flushQueue();
    gateGrant.resolve(undefined);
    const [, clockInGrantRes] = await Promise.all([silentGrant, clockInGrant]);
    expect(requestBackgroundPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(clockInGrantRes.trackingResult?.status).toBe("active");
    expect(heartbeatState(heartbeat)).toBe("available/null");
    expect(nativeState.osUpdatesRunning).toBe(true);
  });
});

/**
 * The real screens and the real API client talk to a stand-in for the driver
 * HTTP API that keeps one status per task, completes a task once and answers a
 * repeated request id with the same result.
 */
describe("trip completion that the server finished but the phone never heard about", () => {
  const PENDING_KEY = "drts.driver.pendingTaskCompletion";
  const QUEUED_ON_TRIP = "完單資料待送出";
  const QUEUED_ON_JOBS = "完單資料等待上傳";
  const FINISHED = "行程已完成";
  // The first case also loads the three screens and the real client.
  const JOURNEY_TIMEOUT_MS = 60_000;
  const NEXT_ACTION: Record<string, string> = {
    pending_acceptance: "accept",
    accepted: "depart",
    enroute_pickup: "arrived_pickup",
    arrived_pickup: "start",
    on_trip: "complete",
  };
  const RESULT: Record<string, string> = {
    accept: "accepted",
    depart: "enroute_pickup",
    arrived_pickup: "arrived_pickup",
    start: "on_trip",
    complete: "completed",
  };

  type ReplyMode = "deliver" | "lose" | "hold";

  function createDriverServer(initial: Record<string, string>) {
    const tasks = new Map(
      Object.entries(initial).map(([taskId, status]) => [
        taskId,
        makeTask(taskId, status),
      ]),
    );
    const answered = new Map<string, Record<string, unknown>>();
    const server = {
      online: true,
      completeReply: "deliver" as ReplyMode,
      heldReplies: [] as Array<{ deliver(): void; lose(): void }>,
      /** Every completion request the phone tried to send. */
      sent: [] as Array<{ taskId: string; requestId: string; body: string }>,
      /** Stored completion at the moment each request left the phone. */
      storedWhenSent: [] as Array<string | null>,
      /** Completions the server actually carried out. */
      completions: [] as string[],
      statusOf: (taskId: string) => tasks.get(taskId)!.status,
    };
    const refresh = () => ({
      generatedAt: new Date().toISOString(),
      staleAfterMs: 5_000,
      dataFreshness: "fresh",
      source: "live",
    });
    const record = (taskId: string): Record<string, unknown> => {
      const task = tasks.get(taskId)!;
      const next = NEXT_ACTION[String(task.status)];
      return {
        ...task,
        availableActions: next
          ? [{ action: next, enabled: true, riskLevel: "low" }]
          : [],
      };
    };
    const view = (taskId: string) => {
      const task = record(taskId);
      return {
        taskId,
        orderId: task.orderId,
        orderDomain: "owned",
        sourcePlatform: "drts",
        platformDisplayName: "DRTS",
        externalOrderId: null,
        nativeStatus: null,
        localStatus: task.status,
        driverActionState:
          task.status === "completed" ? "completed" : "in_progress",
        allowedActions: NEXT_ACTION[String(task.status)]
          ? [NEXT_ACTION[String(task.status)]]
          : [],
        availableActions: task.availableActions,
        routeLocked: false,
        fareAuthority: "drts",
        settlementAuthority: "drts",
        driverPayoutAuthority: "drts",
        requiresManualFallback: false,
        requiresReauth: false,
        syncIssueSummary: null,
        blockingReason: null,
        pickupSummary: "A",
        dropoffSummary: "B",
        orderSummary: null,
        deadlineAt: null,
        updatedAt: task.updatedAt,
      };
    };
    const reply = (data: unknown) =>
      new Response(JSON.stringify({ status: "success", data }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    const refuse = (status: number, code: string) =>
      new Response(JSON.stringify({ error: { code, message: code } }), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    const networkFailure = () => new TypeError("Network request failed");

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init: RequestInit = {}) => {
        const path = new URL(String(input)).pathname;
        const action =
          init.method === "POST"
            ? /^\/api\/driver\/tasks\/([^/]+)\/([^/]+)$/.exec(path)
            : null;
        const requestId = String(
          new Headers(init.headers).get("Idempotency-Key"),
        );
        if (action?.[2] === "complete") {
          server.sent.push({
            taskId: action[1]!,
            requestId,
            body: String(init.body),
          });
          server.storedWhenSent.push(
            nativeState.storage.get(PENDING_KEY) ?? null,
          );
        }
        if (!server.online) throw networkFailure();

        if (action) {
          const [, taskId, verb] = action as unknown as [
            string,
            string,
            string,
          ];
          if (verb !== "complete" || !answered.has(requestId)) {
            const task = tasks.get(taskId)!;
            if (task.status === "completed") {
              return refuse(409, "TASK_ALREADY_COMPLETED");
            }
            if (NEXT_ACTION[String(task.status)] !== verb) {
              return refuse(400, "TASK_NOT_ACTIVE");
            }
            task.status = RESULT[verb]!;
            if (verb !== "complete") return reply(record(taskId));
            task.completedAt = new Date().toISOString();
            server.completions.push(taskId);
            answered.set(requestId, record(taskId));
          }
          if (server.completeReply === "lose") throw networkFailure();
          if (server.completeReply === "hold") {
            return new Promise<Response>((resolve, reject) => {
              server.heldReplies.push({
                deliver: () => resolve(reply(answered.get(requestId))),
                lose: () => reject(networkFailure()),
              });
            });
          }
          return reply(answered.get(requestId));
        }

        if (path.endsWith("/order")) {
          return reply(makeOrder(String(record(path.split("/")[4]!).orderId)));
        }
        if (path === "/api/driver/tasks") {
          return reply({
            items: [...tasks.keys()].map(record),
            refresh: refresh(),
          });
        }
        if (path === "/api/driver/task-views") {
          return reply({
            items: [...tasks.keys()].map(view),
            refresh: refresh(),
          });
        }
        if (path === "/api/shift-attendance/shifts") {
          return reply(nativeState.shiftsResponse);
        }
        if (path === "/api/shift-attendance/clock-in") {
          return reply(await clockInMock());
        }
        if (path === "/api/shift-attendance/clock-out") {
          return reply(await clockOutMock());
        }
        if (path.startsWith("/api/platform-presence")) {
          return reply({ presences: [], matchingSuppressions: [] });
        }
        if (path.startsWith("/api/admin/flags/")) {
          return reply({ key: "driver-app.tasks", enabled: true });
        }
        return reply([]);
      }),
    );
    return server;
  }

  async function advance(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
      await flushQueue();
    });
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await flushQueue();
      });
    }
  }

  async function open(page: "shift" | "trip" | "jobs", taskId?: string) {
    nativeState.params = taskId ? { taskId } : {};
    const { DriverLocaleProvider } =
      await import("../../lib/driver-locale-context");
    const { default: Screen } =
      page === "shift"
        ? await import("../../app/shift")
        : page === "trip"
          ? await import("../../app/trip")
          : await import("../../app/jobs");
    let renderer!: MountedRenderer;
    await act(async () => {
      renderer = create(
        React.createElement(
          DriverLocaleProvider,
          null,
          React.createElement(Screen as React.ComponentType),
        ),
      ) as unknown as MountedRenderer;
      mountedRenderers.push(renderer);
      await flushQueue();
    });
    await advance(0);
    return renderer;
  }

  function close(renderer: MountedRenderer) {
    act(() => renderer.unmount());
    mountedRenderers.splice(mountedRenderers.indexOf(renderer), 1);
  }

  async function switchTrip(renderer: MountedRenderer, taskId: string) {
    nativeState.params = { taskId };
    const { DriverLocaleProvider } =
      await import("../../lib/driver-locale-context");
    const { default: TripScreen } = await import("../../app/trip");
    await act(async () => {
      (renderer as MountedRenderer & { update(e: unknown): void }).update(
        React.createElement(
          DriverLocaleProvider,
          null,
          React.createElement(TripScreen),
        ),
      );
      await flushQueue();
    });
    await advance(0);
  }

  async function tap(renderer: MountedRenderer, label: string) {
    const button = findButtonByText(renderer, label);
    expect(button, `button "${label}" in: ${textOf(renderer)}`).toBeDefined();
    expect(button!.props.disabled, `button "${label}"`).toBeFalsy();
    await act(async () => {
      (button!.props.onPress as () => void)();
      await flushQueue();
    });
    await advance(0);
  }

  async function completeTrip(renderer: MountedRenderer) {
    await tap(renderer, "完成行程");
    await tap(renderer, "確認完成");
  }

  const textOf = (renderer: MountedRenderer) =>
    renderer.root
      .findAll((node) => node.type === "Text")
      .map((node) => node.children?.join("") ?? "")
      .join("|");

  const stored = () => {
    const raw = nativeState.storage.get(PENDING_KEY);
    return raw
      ? (JSON.parse(raw) as { taskId: string; requestId: string })
      : null;
  };

  let fixtureClient: Record<string, unknown>;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-25T12:00:00.000Z"));
    // These screens use the real client. Its replacement above is put back
    // afterwards.
    fixtureClient = { ...(await import("@/lib/api-client")) };
    vi.resetModules();
    vi.doMock("@/lib/api-client", () =>
      vi.importActual<Record<string, unknown>>("@/lib/api-client"),
    );
    nativeState.storage.set(
      "drts.driver.session",
      JSON.stringify({
        accessToken: "access-1",
        refreshToken: "refresh-1",
        driverId: nativeState.driverId,
        deviceId: "device-1",
        bindingId: "binding-1",
      }),
    );
    const { initializeDriverIdentity } = await import("../../lib/api-client");
    await initializeDriverIdentity();
  }, JOURNEY_TIMEOUT_MS);

  afterEach(() => {
    vi.doMock("@/lib/api-client", () => fixtureClient);
    vi.unstubAllGlobals();
  });

  it("ignores a tracking retry when refresh signs out the driver before the trip screen clears", async () => {
    createDriverServer({ T1: "on_trip" });
    const driver = await import("@/lib/api-client");
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    getForegroundPermissionsAsync.mockResolvedValue({ granted: false });
    requestForegroundPermissionsAsync.mockResolvedValue({ granted: false });
    const trip = await open("trip", "T1");
    const retry = findButtonByText(trip, "重試追蹤");
    expect(retry).toBeDefined();
    expect(retry!.props.disabled).toBeFalsy();

    const refreshStarted = deferred<void>();
    const rejectRefresh = deferred<void>();
    const readingSos = deferred<void>();
    const releaseSos = deferred<void>();
    const unauthorized = (code: string) =>
      new Response(JSON.stringify({ error: { code, message: code } }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    const serve = fetch;
    vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
      const path = new URL(input).pathname;
      if (path === "/api/driver/tasks") return unauthorized("JWT_INVALID");
      if (path === "/api/auth/driver/device/refresh") {
        refreshStarted.resolve();
        await rejectRefresh.promise;
        return unauthorized("DRIVER_DEVICE_REFRESH_INVALID");
      }
      return serve(input, init);
    });
    const read = driver.driverStorage.getItemAsync;
    const storage = vi
      .spyOn(driver.driverStorage, "getItemAsync")
      .mockImplementation(async (key) => {
        if (key === "drts.driver.sos.activeCase") {
          readingSos.resolve();
          await releaseSos.promise;
        }
        return read(key);
      });

    const t = Date.now();
    vi.setSystemTime(t + 1_000);
    const tasks = expect(
      driver.getDriverClient().listDriverTasks(),
    ).rejects.toThrow();
    await refreshStarted.promise;
    expect(driver.isDriverIdentityProvisioned()).toBe(true);
    getForegroundPermissionsAsync.mockResolvedValue({ granted: true });
    try {
      vi.setSystemTime(t + 1_010);
      await act(async () => {
        (retry!.props.onPress as () => void)();
        rejectRefresh.resolve();
        await readingSos.promise;
        await flushQueue();
      });
      await advance(0);
      expect(driver.isDriverIdentityProvisioned()).toBe(false);
      expect.soft(heartbeat.getTrackedOrPendingDriverHeartbeatTaskId()).toBeNull();
      expect.soft(nativeState.osUpdatesRunning).toBe(false);
      expect.soft(watchPositionAsync).not.toHaveBeenCalled();
      expect.soft(startLocationUpdatesAsync).not.toHaveBeenCalled();
      expect.soft(getLastKnownPositionAsync).not.toHaveBeenCalled();
    } finally {
      vi.setSystemTime(t + 1_050);
      await act(async () => {
        releaseSos.resolve();
        await tasks;
      });
      storage.mockRestore();
    }
    expect(nativeState.osUpdatesRunning).toBe(false);
    close(trip);
  });

  it.each([
    ["the request never left the phone", "offline", 3],
    ["the reply was lost and the page stays open", "reply-lost", 1],
    ["the page was closed before the reply was lost", "reopened", 1],
  ])(
    "clock-in to clock-out by button when %s",
    async (_case, mode, expectedRequests) => {
      const server = createDriverServer({ T1: "pending_acceptance" });

      const clockIn = await open("shift");
      await tap(clockIn, "上線打卡");
      expect(nativeState.shiftsResponse[0]?.status).toBe("active");
      close(clockIn);

      let trip = await open("trip", "T1");
      for (const [label, status] of [
        ["接受任務", "accepted"],
        ["前往接送點", "enroute_pickup"],
        ["抵達上車點", "arrived_pickup"],
        ["開始行程", "on_trip"],
      ] as const) {
        await tap(trip, label);
        expect(server.statusOf("T1")).toBe(status);
        await advance(500);
      }
      expect(stored()).toBeNull();

      if (mode === "offline") server.online = false;
      else server.completeReply = mode === "reopened" ? "hold" : "lose";
      await completeTrip(trip);

      // Before the send the completion was on the phone under its request id.
      const { requestId, body } = server.sent[0]!;
      for (const saved of server.storedWhenSent) {
        expect(JSON.parse(saved!)).toMatchObject({
          taskId: "T1",
          requestId,
          command: JSON.parse(body),
        });
      }

      if (mode === "offline") {
        expect(server.completions).toEqual([]);
        expect(stored()).toMatchObject({ taskId: "T1", requestId });
        await advance(1_050);
        expect(stored()).toMatchObject({ taskId: "T1", requestId });
        server.online = true;
        await advance(2_200);
      }
      if (mode === "reopened") {
        close(trip);
        server.heldReplies[0]!.lose();
        await advance(0);
        expect(server.completions).toEqual(["T1"]);
        expect(stored()).toMatchObject({ taskId: "T1", requestId });
        trip = await open("trip", "T1");
      }

      // The first read that shows the trip completed settles it. For a lost
      // reply this happens without waiting for the next three-second refresh.
      expect(server.completions).toEqual(["T1"]);
      expect(stored()).toBeNull();
      expect(textOf(trip)).toContain(FINISHED);
      expect(textOf(trip)).not.toContain(QUEUED_ON_TRIP);

      await advance(65_000);
      expect(server.sent).toHaveLength(expectedRequests);
      expect(new Set(server.sent.map((item) => item.requestId)).size).toBe(1);
      expect(new Set(server.sent.map((item) => item.body)).size).toBe(1);
      expect(server.completions).toEqual(["T1"]);
      expect(textOf(trip)).not.toContain(QUEUED_ON_TRIP);
      close(trip);

      const jobs = await open("jobs");
      expect(textOf(jobs)).toContain("T1");
      expect(textOf(jobs)).not.toContain(QUEUED_ON_JOBS);
      close(jobs);

      trip = await open("trip", "T1");
      expect(textOf(trip)).toContain(FINISHED);
      expect(textOf(trip)).not.toContain(QUEUED_ON_TRIP);
      close(trip);

      const clockOut = await open("shift");
      await tap(clockOut, "下線打卡");
      expect(nativeState.shiftsResponse[0]?.status).toBe("completed");
      expect(stored()).toBeNull();
      expect(server.sent).toHaveLength(expectedRequests);
    },
    JOURNEY_TIMEOUT_MS,
  );

  it(
    "the job list settles it when the driver never returns to the trip",
    async () => {
      const server = createDriverServer({ T1: "on_trip" });
      server.completeReply = "hold";
      const trip = await open("trip", "T1");
      await completeTrip(trip);
      close(trip);
      server.heldReplies[0]!.lose();
      await advance(0);
      expect(stored()).toMatchObject({ taskId: "T1" });

      const jobs = await open("jobs");
      expect(stored()).toBeNull();
      expect(textOf(jobs)).not.toContain(QUEUED_ON_JOBS);
      expect(server.sent).toHaveLength(1);
      expect(server.completions).toEqual(["T1"]);
    },
    JOURNEY_TIMEOUT_MS,
  );

  it.each(["deliver", "lose"] as const)(
    "switching to another trip while the first waits: a late reply (%s) leaves the second trip's completion alone",
    async (lateReply) => {
      const server = createDriverServer({ T1: "on_trip", T2: "on_trip" });
      server.completeReply = "hold";
      let trip = await open("trip", "T1");
      await completeTrip(trip);
      expect(stored()).toMatchObject({ taskId: "T1" });

      // T2's page reads the same list, which shows T1 completed.
      await switchTrip(trip, "T2");
      expect(stored()).toBeNull();
      expect(textOf(trip)).not.toContain(QUEUED_ON_TRIP);
      close(trip);

      // T2 is saved without a connection while T1's reply is still open.
      trip = await open("trip", "T2");
      server.online = false;
      await completeTrip(trip);
      const second = stored();
      expect(second).toMatchObject({ taskId: "T2" });

      server.heldReplies[0]![lateReply]();
      await advance(0);
      expect(stored()).toEqual(second);

      // Reading T1 as completed again does not settle T2 either.
      server.completeReply = "deliver";
      close(trip);
      server.online = true;
      trip = await open("trip", "T1");
      expect(textOf(trip)).toContain(FINISHED);
      expect(textOf(trip)).not.toContain(QUEUED_ON_TRIP);
      expect(stored()).toEqual(second);
      expect(server.completions).toEqual(["T1"]);

      // T2 goes out from its own page under the request id it was saved with.
      await switchTrip(trip, "T2");
      await advance(2_200);
      expect(stored()).toBeNull();
      expect(server.completions).toEqual(["T1", "T2"]);
      expect(textOf(trip)).not.toContain(QUEUED_ON_TRIP);
      const requestIdsOf = (taskId: string) =>
        server.sent
          .filter((item) => item.taskId === taskId)
          .map((item) => item.requestId);
      expect(requestIdsOf("T1")).toHaveLength(1);
      expect(new Set(requestIdsOf("T2"))).toEqual(new Set([second!.requestId]));
    },
    JOURNEY_TIMEOUT_MS,
  );
});
