import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type MockLocationObject = {
  coords: {
    latitude: number;
    longitude: number;
    accuracy: number | null;
  };
  timestamp: number;
};

type LocationCallback = (location: MockLocationObject) => void;
type TaskHandler = (body: {
  data?: { locations?: MockLocationObject[] };
  error?: { message: string };
}) => Promise<void> | void;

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

let watchCallback: LocationCallback | null = null;
let taskHandler: TaskHandler | null = null;
let taskDefined = false;

vi.mock("@/lib/driver-location-offline-queue", () => ({
  enqueueDriverLocationEvent,
  flushDriverLocationQueue,
  initializeDriverLocationOfflineQueue,
}));

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => {}),
  deleteItemAsync: vi.fn(async () => {}),
}));

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: {},
    },
  },
}));

vi.mock("expo-location", () => ({
  Accuracy: {
    Balanced: "balanced",
  },
  ActivityType: {
    AutomotiveNavigation: "automotive-navigation",
  },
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
  isTaskDefined: vi.fn(() => taskDefined),
  defineTask: vi.fn((name: string, handler: TaskHandler) => {
    taskDefined = true;
    taskHandler = handler;
  }),
}));

function createLocation(
  timestamp: number,
  latitude = 25.033,
  longitude = 121.5654,
): MockLocationObject {
  return {
    coords: {
      latitude,
      longitude,
      accuracy: 8,
    },
    timestamp,
  };
}

async function flushHeartbeatQueue() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

async function restoreSession(driverId: string) {
  const store = await import("expo-secure-store");
  const driver = await import("@/lib/api-client");
  vi.mocked(store.getItemAsync).mockResolvedValueOnce(
    JSON.stringify({
      driverId,
      deviceId: "device-1",
      bindingId: "binding-1",
      accessToken: "access-1",
      refreshToken: "refresh-1",
    }),
  );
  await driver.initializeDriverIdentity();
}

beforeEach(() => {
  taskDefined = false;
  taskHandler = null;
  watchCallback = null;

  vi.resetModules();
  vi.clearAllMocks();

  watchPositionAsync.mockImplementation(async (_options, callback) => {
    watchCallback = callback;
    return {
      remove: removeSubscription,
    };
  });
  enqueueDriverLocationEvent.mockResolvedValue(undefined);
  flushDriverLocationQueue.mockResolvedValue(undefined);
  initializeDriverLocationOfflineQueue.mockResolvedValue(undefined);
  getForegroundPermissionsAsync.mockResolvedValue({ granted: true });
  requestForegroundPermissionsAsync.mockResolvedValue({ granted: true });
  getBackgroundPermissionsAsync.mockResolvedValue({ granted: true });
  requestBackgroundPermissionsAsync.mockResolvedValue({ granted: true });
  hasStartedLocationUpdatesAsync.mockResolvedValue(false);
  startLocationUpdatesAsync.mockResolvedValue(undefined);
  stopLocationUpdatesAsync.mockResolvedValue(undefined);
  getLastKnownPositionAsync.mockResolvedValue(null);
  getCurrentPositionAsync.mockResolvedValue(null);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  if (taskDefined) {
    const heartbeatModule = await import("../../lib/driver-location-heartbeat");
    await heartbeatModule.stopDriverLocationHeartbeat();
  }
});

it.each([null, "", "  "])(
  "leaves native tracking idle without a usable session driver (%s)",
  async (driverId) => {
    if (driverId !== null) await restoreSession(driverId);
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const task = { driverId: "driver-001", taskId: "task-001" };
    const epoch = heartbeat.getDriverHeartbeatMutationEpoch();
    const trip = await heartbeat.syncDriverLocationHeartbeat(task);
    const available = await heartbeat.syncDriverOnlineAvailableHeartbeat();
    expect.soft(trip.status).toBe("idle");
    expect.soft(available.status).toBe("idle");
    expect(heartbeat.getDriverHeartbeatMutationEpoch()).toBe(epoch);
    expect(getForegroundPermissionsAsync).not.toHaveBeenCalled();
    expect(watchPositionAsync).not.toHaveBeenCalled();
    expect(startLocationUpdatesAsync).not.toHaveBeenCalled();
    expect(getLastKnownPositionAsync).not.toHaveBeenCalled();
    expect(enqueueDriverLocationEvent).not.toHaveBeenCalled();
  },
);

describe("driver location heartbeat transport", () => {
  beforeEach(() => restoreSession("driver-001"));

  it("keeps foreground updates for trip metrics while background transport owns heartbeats", async () => {
    const heartbeatModule = await import("../../lib/driver-location-heartbeat");

    const listener = vi.fn();
    heartbeatModule.subscribeToDriverLocationUpdates(listener);

    await heartbeatModule.syncDriverLocationHeartbeat({
      taskId: "task-001",
      driverId: "driver-001",
    });

    expect(taskHandler).not.toBeNull();
    expect(watchCallback).not.toBeNull();

    watchCallback?.(createLocation(1_000));
    await flushHeartbeatQueue();

    expect(listener).toHaveBeenCalledWith({
      latitude: 25.033,
      longitude: 121.5654,
      accuracyM: 8,
      recordedAt: new Date(1_000).toISOString(),
    });
    expect(enqueueDriverLocationEvent).not.toHaveBeenCalled();

    await taskHandler?.({
      data: {
        locations: [createLocation(16_000)],
      },
    });
    await flushHeartbeatQueue();

    expect(enqueueDriverLocationEvent).toHaveBeenCalledTimes(1);
    expect(enqueueDriverLocationEvent).toHaveBeenCalledWith({
      driverId: "driver-001",
      taskId: "task-001",
      vehicleId: null,
      lat: 25.033,
      lng: 121.5654,
      recordedAt: new Date(16_000).toISOString(),
      accuracyM: 8,
      workState: "on_trip",
      appState: "background",
      transportMode: "background",
      networkType: "unknown",
      preserveKeyEvent: false,
    });
  });

  it("keeps active trip heartbeat running after external navigation handoff", async () => {
    const heartbeatModule = await import("../../lib/driver-location-heartbeat");
    const navigationModule = await import("../../lib/driver-navigation");
    const openURL = vi.fn().mockResolvedValue(undefined);

    await heartbeatModule.syncDriverLocationHeartbeat({
      taskId: "task-001",
      driverId: "driver-001",
      status: "on_trip",
    });

    const navigationResult = await navigationModule.openDriverNavigation({
      stop: {
        label: "上車點",
        coordinate: {
          latitude: 25.0478,
          longitude: 121.517,
        },
      },
      provider: "system",
      platform: "android",
      linking: {
        canOpenURL: vi.fn().mockResolvedValue(true),
        openURL,
      },
    });

    expect(navigationResult).toMatchObject({
      status: "opened",
      provider: "system",
    });
    expect(openURL).toHaveBeenCalledWith(
      "google.navigation:q=25.0478,121.517&mode=d",
    );
    expect(heartbeatModule.getActiveDriverHeartbeatTaskId()).toBe("task-001");
    expect(heartbeatModule.getActiveDriverHeartbeatWorkState()).toBe("on_trip");

    await taskHandler?.({
      data: {
        locations: [createLocation(16_000)],
      },
    });
    await flushHeartbeatQueue();

    expect(enqueueDriverLocationEvent).toHaveBeenCalledWith({
      driverId: "driver-001",
      taskId: "task-001",
      vehicleId: null,
      lat: 25.033,
      lng: 121.5654,
      recordedAt: new Date(16_000).toISOString(),
      accuracyM: 8,
      workState: "on_trip",
      appState: "background",
      transportMode: "background",
      networkType: "unknown",
      preserveKeyEvent: false,
    });
  });

  it("saves the next position and stops while the queue is still sending", async () => {
    flushDriverLocationQueue.mockReturnValue(new Promise(() => {}));
    const heartbeatModule = await import("../../lib/driver-location-heartbeat");
    await heartbeatModule.syncDriverLocationHeartbeat({
      taskId: "task-001",
      driverId: "driver-001",
    });

    await taskHandler?.({ data: { locations: [createLocation(1_000)] } });
    await flushHeartbeatQueue();
    await taskHandler?.({ data: { locations: [createLocation(16_000)] } });
    await flushHeartbeatQueue();

    expect(
      enqueueDriverLocationEvent.mock.calls.map(([event]) => event.recordedAt),
    ).toEqual([new Date(1_000).toISOString(), new Date(16_000).toISOString()]);
    await heartbeatModule.stopDriverLocationHeartbeat();
    expect(heartbeatModule.getActiveDriverHeartbeatTaskId()).toBeNull();
  });

  it("finishes stopping only after the last position is saved", async () => {
    const heartbeatModule = await import("../../lib/driver-location-heartbeat");
    await heartbeatModule.syncDriverLocationHeartbeat({
      taskId: "task-001",
      driverId: "driver-001",
    });
    let saved: () => void = () => undefined;
    enqueueDriverLocationEvent.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        saved = resolve;
      }),
    );
    await taskHandler?.({ data: { locations: [createLocation(1_000)] } });

    let stopped = false;
    const stopping = heartbeatModule.stopDriverLocationHeartbeat().then(() => {
      stopped = true;
    });
    for (let turn = 0; turn < 8; turn += 1) await flushHeartbeatQueue();
    expect(stopped).toBe(false);

    saved();
    await stopping;
    // The position, then the same place again as the end of the trip.
    expect(
      enqueueDriverLocationEvent.mock.calls.map(([event]) => event.workState),
    ).toEqual(["on_trip", "available"]);
  });

  it("uses a throttled foreground fallback when background permission is unavailable", async () => {
    getBackgroundPermissionsAsync.mockResolvedValue({ granted: false });
    requestBackgroundPermissionsAsync.mockResolvedValue({ granted: false });

    const heartbeatModule = await import("../../lib/driver-location-heartbeat");

    const result = await heartbeatModule.syncDriverLocationHeartbeat({
      taskId: "task-001",
      driverId: "driver-001",
    });

    expect(result).toMatchObject({
      status: "active",
      message:
        "Foreground trip tracking is active. Allow background location if you want heartbeats to continue while the app is backgrounded.",
    });
    expect(startLocationUpdatesAsync).not.toHaveBeenCalled();
    expect(watchCallback).not.toBeNull();

    // Stationary coordinates isolate the on_trip time throttle (15s): the
    // second fire is dropped, the third clears the interval. (A moving driver
    // would also emit on the 25m distance trigger — see the cadence tests.)
    watchCallback?.(createLocation(1_000));
    await flushHeartbeatQueue();
    watchCallback?.(createLocation(11_000));
    await flushHeartbeatQueue();
    watchCallback?.(createLocation(16_500));
    await flushHeartbeatQueue();

    expect(enqueueDriverLocationEvent).toHaveBeenCalledTimes(2);
    expect(enqueueDriverLocationEvent).toHaveBeenNthCalledWith(1, {
      driverId: "driver-001",
      taskId: "task-001",
      vehicleId: null,
      lat: 25.033,
      lng: 121.5654,
      recordedAt: new Date(1_000).toISOString(),
      accuracyM: 8,
      workState: "on_trip",
      appState: "foreground",
      transportMode: "foreground",
      networkType: "unknown",
      preserveKeyEvent: false,
    });
    expect(enqueueDriverLocationEvent).toHaveBeenNthCalledWith(2, {
      driverId: "driver-001",
      taskId: "task-001",
      vehicleId: null,
      lat: 25.033,
      lng: 121.5654,
      recordedAt: new Date(16_500).toISOString(),
      accuracyM: 8,
      workState: "on_trip",
      appState: "foreground",
      transportMode: "foreground",
      networkType: "unknown",
      preserveKeyEvent: false,
    });
  });
});

describe("driver online_available continuous tracking", () => {
  beforeEach(() => restoreSession("driver-001"));

  it("emits background heartbeats at the 30s / 100m online_available cadence", async () => {
    const heartbeatModule = await import("../../lib/driver-location-heartbeat");

    const result = await heartbeatModule.syncDriverOnlineAvailableHeartbeat();

    expect(result.status).toBe("active");
    expect(heartbeatModule.getActiveDriverHeartbeatWorkState()).toBe(
      "available",
    );
    expect(heartbeatModule.getActiveDriverHeartbeatTaskId()).toBeNull();
    expect(startLocationUpdatesAsync).toHaveBeenCalledTimes(1);
    expect(taskHandler).not.toBeNull();

    // t=1s emits immediately.
    await taskHandler?.({ data: { locations: [createLocation(1_000)] } });
    await flushHeartbeatQueue();
    // t=21s dropped (< 30s later, no 100m move).
    await taskHandler?.({ data: { locations: [createLocation(21_000)] } });
    await flushHeartbeatQueue();
    // t=31s clears the 30s interval.
    await taskHandler?.({ data: { locations: [createLocation(31_000)] } });
    await flushHeartbeatQueue();
    // t=36s is only 5s later but moved ~167m (> 100m): distance trigger emits.
    await taskHandler?.({
      data: { locations: [createLocation(36_000, 25.0345, 121.5654)] },
    });
    await flushHeartbeatQueue();

    const availabilityCalls = enqueueDriverLocationEvent.mock.calls.filter(
      ([event]) => !event.preserveKeyEvent,
    );
    expect(availabilityCalls).toHaveLength(3);
    expect(availabilityCalls[0][0]).toMatchObject({
      taskId: null,
      lat: 25.033,
      lng: 121.5654,
      recordedAt: new Date(1_000).toISOString(),
      workState: "available",
      appState: "background",
      transportMode: "background",
    });
    expect(availabilityCalls[1][0]).toMatchObject({
      recordedAt: new Date(31_000).toISOString(),
      workState: "available",
    });
    expect(availabilityCalls[2][0]).toMatchObject({
      lat: 25.0345,
      recordedAt: new Date(36_000).toISOString(),
      workState: "available",
    });
  });

  it("blocks online_available when background permission is denied", async () => {
    getBackgroundPermissionsAsync.mockResolvedValue({ granted: false });
    requestBackgroundPermissionsAsync.mockResolvedValue({ granted: false });

    const heartbeatModule = await import("../../lib/driver-location-heartbeat");

    const result = await heartbeatModule.syncDriverOnlineAvailableHeartbeat();

    expect(result.status).toBe("permission_denied");
    expect(result.reason).toBe("BACKGROUND_LOCATION_REQUIRED");
    expect(heartbeatModule.getActiveDriverHeartbeatWorkState()).toBeNull();
    expect(startLocationUpdatesAsync).not.toHaveBeenCalled();
  });

  it("keeps existing background updates running on idempotent online_available re-sync", async () => {
    let osUpdatesRunning = false;
    hasStartedLocationUpdatesAsync.mockImplementation(
      async () => osUpdatesRunning,
    );
    startLocationUpdatesAsync.mockImplementation(async () => {
      osUpdatesRunning = true;
    });
    stopLocationUpdatesAsync.mockImplementation(async () => {
      osUpdatesRunning = false;
    });

    const heartbeatModule = await import("../../lib/driver-location-heartbeat");
    const first = await heartbeatModule.syncDriverOnlineAvailableHeartbeat();
    expect(first.status).toBe("active");
    expect(startLocationUpdatesAsync).toHaveBeenCalledTimes(1);
    expect(stopLocationUpdatesAsync).not.toHaveBeenCalled();

    const second = await heartbeatModule.syncDriverOnlineAvailableHeartbeat();
    expect(second.status).toBe("active");
    expect(heartbeatModule.getActiveDriverHeartbeatWorkState()).toBe(
      "available",
    );
    expect(startLocationUpdatesAsync).toHaveBeenCalledTimes(1);
    expect(stopLocationUpdatesAsync).not.toHaveBeenCalled();

    await taskHandler?.({ data: { locations: [createLocation(31_000)] } });
    await flushHeartbeatQueue();

    expect(enqueueDriverLocationEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: null,
        workState: "available",
        recordedAt: new Date(31_000).toISOString(),
        transportMode: "background",
      }),
    );
  });
});

describe("driver heartbeat task and vehicle context", () => {
  beforeEach(() => restoreSession("driver-context"));

  it.each([
    ["foreground", false],
    ["background", true],
  ] as const)(
    "carries the actual task vehicle through the %s producer",
    async (source, backgroundGranted) => {
      getBackgroundPermissionsAsync.mockResolvedValue({
        granted: backgroundGranted,
      });
      requestBackgroundPermissionsAsync.mockResolvedValue({
        granted: backgroundGranted,
      });
      const heartbeat = await import("../../lib/driver-location-heartbeat");

      await heartbeat.syncDriverLocationHeartbeat({
        taskId: "task-context-a",
        driverId: "driver-context",
        vehicleId: "vehicle-context-a",
        status: "on_trip",
      });
      if (source === "foreground") {
        expect(watchCallback).not.toBeNull();
        watchCallback?.(createLocation(16_000));
      } else {
        expect(taskHandler).not.toBeNull();
        await taskHandler?.({ data: { locations: [createLocation(16_000)] } });
      }
      await flushHeartbeatQueue();

      expect(enqueueDriverLocationEvent).toHaveBeenCalledTimes(1);
      expect(enqueueDriverLocationEvent).toHaveBeenCalledWith({
        driverId: "driver-context",
        taskId: "task-context-a",
        vehicleId: "vehicle-context-a",
        lat: 25.033,
        lng: 121.5654,
        recordedAt: new Date(16_000).toISOString(),
        accuracyM: 8,
        workState: "on_trip",
        appState: source,
        transportMode: source,
        networkType: "unknown",
        preserveKeyEvent: false,
      });
    },
  );

  it.each([
    {
      change: "another task",
      nextTaskId: "task-context-b",
      nextStatus: "enroute_pickup",
      nextWorkState: "enroute",
    },
    {
      change: "another vehicle on the same task",
      nextTaskId: "task-context-a",
      nextStatus: "on_trip",
      nextWorkState: "on_trip",
    },
  ])(
    "snapshots queued context before switching to $change",
    async ({ nextTaskId, nextStatus, nextWorkState }) => {
      const heartbeat = await import("../../lib/driver-location-heartbeat");
      let releaseEnqueue: () => void = () => undefined;
      const pendingEnqueue = new Promise<void>((resolve) => {
        releaseEnqueue = resolve;
      });
      enqueueDriverLocationEvent.mockImplementationOnce(() => pendingEnqueue);

      try {
        await heartbeat.syncDriverLocationHeartbeat({
          taskId: "task-context-a",
          driverId: "driver-context",
          vehicleId: "vehicle-context-a",
          status: "on_trip",
        });
        await taskHandler?.({ data: { locations: [createLocation(1_000)] } });
        await flushHeartbeatQueue();
        expect(enqueueDriverLocationEvent).toHaveBeenCalledTimes(1);

        // This second A fix waits behind the unresolved first enqueue. Its
        // context must not be read from mutable tracking state after the switch.
        await taskHandler?.({ data: { locations: [createLocation(17_000)] } });
        await heartbeat.syncDriverLocationHeartbeat({
          taskId: nextTaskId,
          driverId: "driver-context",
          vehicleId: "vehicle-context-b",
          status: nextStatus,
        });
        await taskHandler?.({ data: { locations: [createLocation(32_000)] } });
      } finally {
        releaseEnqueue();
      }
      for (let turn = 0; turn < 8; turn += 1) {
        await flushHeartbeatQueue();
      }

      const drafts = enqueueDriverLocationEvent.mock.calls.map(
        ([draft]) => draft,
      );
      expect(
        drafts.find(
          (draft) =>
            draft.recordedAt === new Date(17_000).toISOString() &&
            !draft.preserveKeyEvent,
        ),
      ).toMatchObject({
        taskId: "task-context-a",
        vehicleId: "vehicle-context-a",
        workState: "on_trip",
      });
      expect(
        drafts.some(
          (draft) =>
            draft.preserveKeyEvent &&
            draft.taskId === nextTaskId &&
            draft.vehicleId === "vehicle-context-b" &&
            draft.workState === nextWorkState,
        ),
      ).toBe(true);
      expect(
        drafts.find(
          (draft) => draft.recordedAt === new Date(32_000).toISOString(),
        ),
      ).toMatchObject({
        taskId: nextTaskId,
        vehicleId: "vehicle-context-b",
        workState: nextWorkState,
      });
    },
  );

  it("clears task and vehicle for stop and subsequent online availability", async () => {
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    await heartbeat.syncDriverLocationHeartbeat({
      taskId: "task-context-a",
      driverId: "driver-context",
      vehicleId: "vehicle-context-a",
      status: "on_trip",
    });
    await taskHandler?.({ data: { locations: [createLocation(1_000)] } });
    await flushHeartbeatQueue();
    enqueueDriverLocationEvent.mockClear();

    await heartbeat.stopDriverLocationHeartbeat();
    for (let turn = 0; turn < 4; turn += 1) {
      await flushHeartbeatQueue();
    }
    expect(heartbeat.getActiveDriverHeartbeatTaskId()).toBeNull();
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBeNull();
    expect(enqueueDriverLocationEvent).toHaveBeenCalledTimes(1);
    expect(enqueueDriverLocationEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        taskId: null,
        vehicleId: null,
        workState: "available",
        preserveKeyEvent: true,
      }),
    );
    await taskHandler?.({ data: { locations: [createLocation(16_000)] } });
    await flushHeartbeatQueue();
    expect(enqueueDriverLocationEvent).toHaveBeenCalledTimes(1);

    await heartbeat.syncDriverOnlineAvailableHeartbeat();
    await taskHandler?.({ data: { locations: [createLocation(32_000)] } });
    for (let turn = 0; turn < 4; turn += 1) {
      await flushHeartbeatQueue();
    }
    expect(enqueueDriverLocationEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        taskId: null,
        vehicleId: null,
        workState: "available",
        recordedAt: new Date(32_000).toISOString(),
        preserveKeyEvent: false,
      }),
    );
  });
});

describe("normal foreground-service notification language", () => {
  beforeEach(() => restoreSession("driver-notification-001"));

  it.each([
    {
      workState: "available",
      locale: "zh-TW",
      title: "值勤中，可接受派遣",
      body: "DRTS 正在分享你的位置，以便調度提供附近任務。",
      interval: 30000,
      distance: 100,
    },
    {
      workState: "available",
      locale: "en",
      title: "On duty — available for dispatch",
      body: "DRTS is sharing your location so dispatch can offer you nearby jobs.",
      interval: 30000,
      distance: 100,
    },
    {
      workState: "on_trip",
      locale: "zh-TW",
      title: "行程位置追蹤中",
      body: "DRTS 正在回報目前行程的司機位置。",
      interval: 15000,
      distance: 25,
    },
    {
      workState: "on_trip",
      locale: "en",
      title: "Trip tracking active",
      body: "DRTS is sending driver location heartbeats for the active trip.",
      interval: 15000,
      distance: 25,
    },
  ] as const)(
    "uses the committed $locale preference for a normal $workState start without restarting on a later preference change",
    async ({ workState, locale, title, body, interval, distance }) => {
      const preference = await import("../../lib/driver-locale");
      preference.commitDriverLocale(locale, "driver-notification-001");
      const heartbeat = await import("../../lib/driver-location-heartbeat");
      if (workState === "available")
        await heartbeat.syncDriverOnlineAvailableHeartbeat();
      else
        await heartbeat.syncDriverLocationHeartbeat({
          taskId: "same-notification-task-001",
          driverId: "driver-notification-001",
          status: "on_trip",
        });
      expect(startLocationUpdatesAsync).toHaveBeenCalledExactlyOnceWith(
        "drts-driver-location-heartbeat",
        expect.objectContaining({
          accuracy: "balanced",
          activityType: "automotive-navigation",
          deferredUpdatesInterval: interval,
          distanceInterval: distance,
          pausesUpdatesAutomatically: false,
          showsBackgroundLocationIndicator: true,
          timeInterval: interval,
          foregroundService: {
            notificationTitle: title,
            notificationBody: body,
            killServiceOnDestroy: false,
          },
        }),
      );
      const originalStart = startLocationUpdatesAsync.mock.calls[0];
      const starts = startLocationUpdatesAsync.mock.calls.length;
      const stops = stopLocationUpdatesAsync.mock.calls.length;
      const watches = watchPositionAsync.mock.calls.length;
      const queue = enqueueDriverLocationEvent.mock.calls.length;
      preference.commitDriverLocale(
        locale === "en" ? "zh-TW" : "en",
        "driver-notification-001",
      );
      await flushHeartbeatQueue();
      expect(startLocationUpdatesAsync).toHaveBeenCalledTimes(starts);
      expect(stopLocationUpdatesAsync).toHaveBeenCalledTimes(stops);
      expect(watchPositionAsync).toHaveBeenCalledTimes(watches);
      expect(enqueueDriverLocationEvent).toHaveBeenCalledTimes(queue);
      expect(startLocationUpdatesAsync.mock.calls[0]).toEqual(originalStart);
      expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe(workState);
      expect(heartbeat.getActiveDriverHeartbeatTaskId()).toBe(
        workState === "available" ? null : "same-notification-task-001",
      );
    },
  );
});

describe("F3a logout and session clear integration", () => {
  beforeEach(() => restoreSession("driver-001"));

  it("stops online_available heartbeat immediately when revokeDriverDeviceBinding runs", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
    let osUpdatesRunning = false;
    hasStartedLocationUpdatesAsync.mockImplementation(
      async () => osUpdatesRunning,
    );
    startLocationUpdatesAsync.mockImplementation(async () => {
      osUpdatesRunning = true;
    });
    stopLocationUpdatesAsync.mockImplementation(async () => {
      osUpdatesRunning = false;
    });

    const apiClient = await import("@/lib/api-client");
    const heartbeat = await import("../../lib/driver-location-heartbeat");

    const started = await heartbeat.syncDriverOnlineAvailableHeartbeat();
    expect(started.status).toBe("active");
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("available");
    expect(osUpdatesRunning).toBe(true);

    stopLocationUpdatesAsync.mockClear();
    await apiClient.revokeDriverDeviceBinding();

    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBeNull();
    expect(heartbeat.getActiveDriverHeartbeatTaskId()).toBeNull();
    expect(stopLocationUpdatesAsync).toHaveBeenCalledTimes(1);
    expect(osUpdatesRunning).toBe(false);
  });

  it("stops online_available heartbeat immediately when clearDriverProvisioning runs", async () => {
    let osUpdatesRunning = false;
    hasStartedLocationUpdatesAsync.mockImplementation(
      async () => osUpdatesRunning,
    );
    startLocationUpdatesAsync.mockImplementation(async () => {
      osUpdatesRunning = true;
    });
    stopLocationUpdatesAsync.mockImplementation(async () => {
      osUpdatesRunning = false;
    });

    const apiClient = await import("@/lib/api-client");
    const heartbeat = await import("../../lib/driver-location-heartbeat");

    const started = await heartbeat.syncDriverOnlineAvailableHeartbeat();
    expect(started.status).toBe("active");
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("available");
    expect(osUpdatesRunning).toBe(true);

    stopLocationUpdatesAsync.mockClear();
    await apiClient.clearDriverProvisioning();

    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBeNull();
    expect(heartbeat.getActiveDriverHeartbeatTaskId()).toBeNull();
    expect(stopLocationUpdatesAsync).toHaveBeenCalledTimes(1);
    expect(osUpdatesRunning).toBe(false);
  });
});

describe("G1 concurrent applyHeartbeatTracking coalescing and safety boundaries", () => {
  beforeEach(() => restoreSession("driver-1"));

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  it.each([
    ["driver-1", "on_trip"],
    ["driver-2", "on_trip"],
    ["driver-2", "completed"],
  ] as const)(
    "keeps the next login's position out of a pending tracking request (%s, %s)",
    async (nextDriverId, status) => {
      const driver = await import("@/lib/api-client");
      const heartbeat = await import("../../lib/driver-location-heartbeat");
      const checking = deferred<void>();
      const release = deferred<void>();
      const check =
        status === "completed"
          ? hasStartedLocationUpdatesAsync
          : getForegroundPermissionsAsync;
      check.mockImplementationOnce(async () => {
        checking.resolve();
        await release.promise;
        return status === "completed" ? false : { granted: true };
      });
      const retry = heartbeat.syncDriverLocationHeartbeat({
        driverId: "driver-1",
        taskId: "task-1",
        status,
      });
      await checking.promise;
      await driver.clearDriverProvisioning();
      await restoreSession(nextDriverId);
      const fresh = createLocation(Date.now());
      getLastKnownPositionAsync.mockResolvedValueOnce(fresh);
      const current = await heartbeat.syncDriverLocationHeartbeat({
        driverId: nextDriverId,
        taskId: nextDriverId === "driver-1" ? "task-1" : "task-2",
      });
      expect(current.status).toBe("active");
      expect(current.latestUpdate?.longitude).toBe(fresh.coords.longitude);

      release.resolve();
      expect(await retry).toEqual({
        status: "idle",
        message: null,
        latestUpdate: null,
      });
      expect(heartbeat.getLatestDriverLocationUpdate()).toEqual(
        current.latestUpdate,
      );
      expect(startLocationUpdatesAsync).toHaveBeenCalledTimes(1);
    },
  );

  it("coalesces concurrent calls for the exact same task while waiting on GPS fix", async () => {
    const gpsGate = deferred<MockLocationObject | null>();
    getCurrentPositionAsync.mockImplementationOnce(() => gpsGate.promise);

    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const task = {
      taskId: "task-g1-same",
      driverId: "driver-1",
      vehicleId: "veh-1",
      status: "on_trip",
    };

    const firstPromise = heartbeat.syncDriverLocationHeartbeat(task);
    await flushHeartbeatQueue();
    const secondPromise = heartbeat.syncDriverLocationHeartbeat(task);
    await flushHeartbeatQueue();

    gpsGate.resolve(createLocation(1_000));
    const [firstResult, secondResult] = await Promise.all([
      firstPromise,
      secondPromise,
    ]);

    expect(firstResult.status).toBe("active");
    expect(secondResult.status).toBe("active");
    expect(watchPositionAsync).toHaveBeenCalledTimes(1);
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");
    expect(heartbeat.getActiveDriverHeartbeatTaskId()).toBe("task-g1-same");
  });

  it("resolves earlier call to superseding result when the same task updates status", async () => {
    const firstPermGate = deferred<{ granted: boolean }>();
    requestForegroundPermissionsAsync.mockImplementationOnce(
      () => firstPermGate.promise,
    );
    getForegroundPermissionsAsync
      .mockResolvedValueOnce({ granted: false })
      .mockResolvedValue({ granted: true });

    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const accepted = heartbeat.syncDriverLocationHeartbeat({
      taskId: "task-g1-status",
      driverId: "driver-1",
      vehicleId: "veh-1",
      status: "accepted",
    });
    await flushHeartbeatQueue();

    const onTrip = heartbeat.syncDriverLocationHeartbeat({
      taskId: "task-g1-status",
      driverId: "driver-1",
      vehicleId: "veh-1",
      status: "on_trip",
    });
    await flushHeartbeatQueue();
    firstPermGate.resolve({ granted: true });

    const [acceptedResult, onTripResult] = await Promise.all([
      accepted,
      onTrip,
    ]);

    expect(onTripResult.status).toBe("active");
    expect(acceptedResult.status).toBe("active");
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");
    expect(heartbeat.getActiveDriverHeartbeatTaskId()).toBe("task-g1-status");
  });

  it("returns BACKGROUND_LOCATION_REQUIRED to both concurrent online_available callers", async () => {
    const bgPermGate = deferred<{ granted: boolean }>();
    getBackgroundPermissionsAsync.mockResolvedValue({ granted: false });
    requestBackgroundPermissionsAsync.mockImplementationOnce(
      () => bgPermGate.promise,
    );

    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const first = heartbeat.syncDriverOnlineAvailableHeartbeat();
    await flushHeartbeatQueue();
    const second = heartbeat.syncDriverOnlineAvailableHeartbeat();
    await flushHeartbeatQueue();

    bgPermGate.resolve({ granted: false });
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult.status).toBe("permission_denied");
    expect(firstResult.reason).toBe("BACKGROUND_LOCATION_REQUIRED");
    expect(secondResult.status).toBe("permission_denied");
    expect(secondResult.reason).toBe("BACKGROUND_LOCATION_REQUIRED");
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBeNull();
  });

  it("keeps earlier call idle and does not mutate new state when superseded by stop, another task, or online_available", async () => {
    const heartbeat = await import("../../lib/driver-location-heartbeat");

    // 1. Superseded by stopDriverLocationHeartbeat()
    const gpsGate1 = deferred<MockLocationObject | null>();
    getCurrentPositionAsync.mockImplementationOnce(() => gpsGate1.promise);
    const t1BeforeStop = heartbeat.syncDriverLocationHeartbeat({
      taskId: "T1",
      driverId: "driver-1",
      vehicleId: "veh-1",
      status: "on_trip",
    });
    await flushHeartbeatQueue();
    await heartbeat.stopDriverLocationHeartbeat();
    gpsGate1.resolve(createLocation(1_000));
    expect((await t1BeforeStop).status).toBe("idle");
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBeNull();
    expect(heartbeat.getActiveDriverHeartbeatTaskId()).toBeNull();

    // 2. Superseded by a different task T2
    const gpsGate2 = deferred<MockLocationObject | null>();
    getCurrentPositionAsync.mockImplementationOnce(() => gpsGate2.promise);
    const t1BeforeT2 = heartbeat.syncDriverLocationHeartbeat({
      taskId: "T1",
      driverId: "driver-1",
      vehicleId: "veh-1",
      status: "on_trip",
    });
    await flushHeartbeatQueue();
    const t2Result = await heartbeat.syncDriverLocationHeartbeat({
      taskId: "T2",
      driverId: "driver-1",
      vehicleId: "veh-1",
      status: "accepted",
    });
    gpsGate2.resolve(createLocation(2_000));
    expect(t2Result.status).toBe("active");
    expect((await t1BeforeT2).status).toBe("idle");
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("assigned");
    expect(heartbeat.getActiveDriverHeartbeatTaskId()).toBe("T2");

    // 3. Superseded by syncDriverOnlineAvailableHeartbeat()
    const gpsGate3 = deferred<MockLocationObject | null>();
    getCurrentPositionAsync.mockImplementationOnce(() => gpsGate3.promise);
    const t2BeforeAvail = heartbeat.syncDriverLocationHeartbeat({
      taskId: "T2",
      driverId: "driver-1",
      vehicleId: "veh-1",
      status: "on_trip",
    });
    await flushHeartbeatQueue();
    const availResult = await heartbeat.syncDriverOnlineAvailableHeartbeat();
    gpsGate3.resolve(createLocation(3_000));
    expect(availResult.status).toBe("active");
    expect((await t2BeforeAvail).status).toBe("idle");
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("available");
    expect(heartbeat.getActiveDriverHeartbeatTaskId()).toBeNull();
  });

  it("H1: getTrackedOrPendingDriverHeartbeatTaskId tracks in-flight target before activeTaskId commits", async () => {
    const heartbeat = await import("../../lib/driver-location-heartbeat");

    await heartbeat.syncDriverLocationHeartbeat({
      taskId: "T2",
      driverId: "driver-1",
      vehicleId: "veh-1",
      status: "accepted",
    });
    expect(heartbeat.getActiveDriverHeartbeatTaskId()).toBe("T2");
    expect(heartbeat.getTrackedOrPendingDriverHeartbeatTaskId()).toBe("T2");

    const fgGate = deferred<{ granted: boolean }>();
    getForegroundPermissionsAsync.mockResolvedValueOnce({ granted: false });
    requestForegroundPermissionsAsync.mockImplementationOnce(
      () => fgGate.promise,
    );

    const t1Promise = heartbeat.syncDriverLocationHeartbeat({
      taskId: "T1",
      driverId: "driver-1",
      vehicleId: "veh-1",
      status: "on_trip",
    });
    await flushHeartbeatQueue();

    // Before T1 finishes requesting permission, activeTaskId is still T2 while
    // tracked-or-pending already reports T1.
    expect(heartbeat.getActiveDriverHeartbeatTaskId()).toBe("T2");
    expect(heartbeat.getTrackedOrPendingDriverHeartbeatTaskId()).toBe("T1");

    fgGate.resolve({ granted: true });
    await t1Promise;
    expect(heartbeat.getActiveDriverHeartbeatTaskId()).toBe("T1");
    expect(heartbeat.getTrackedOrPendingDriverHeartbeatTaskId()).toBe("T1");

    // In-flight online_available reports null as the pending target.
    const availGate = deferred<MockLocationObject | null>();
    getCurrentPositionAsync.mockImplementationOnce(() => availGate.promise);
    const availPromise = heartbeat.syncDriverOnlineAvailableHeartbeat();
    await flushHeartbeatQueue();
    expect(heartbeat.getTrackedOrPendingDriverHeartbeatTaskId()).toBeNull();

    availGate.resolve(createLocation(1_000));
    await availPromise;
    expect(heartbeat.getTrackedOrPendingDriverHeartbeatTaskId()).toBeNull();

    await heartbeat.stopDriverLocationHeartbeat();
    expect(heartbeat.getTrackedOrPendingDriverHeartbeatTaskId()).toBeNull();
  });

  it("S7: coalesced same-target call re-applies when background permission is granted during GPS wait", async () => {
    let backgroundGranted = false;
    let osUpdatesRunning = false;
    getBackgroundPermissionsAsync.mockImplementation(async () => ({
      granted: backgroundGranted,
    }));
    requestBackgroundPermissionsAsync.mockImplementation(async () => ({
      granted: backgroundGranted,
    }));
    hasStartedLocationUpdatesAsync.mockImplementation(
      async () => osUpdatesRunning,
    );
    startLocationUpdatesAsync.mockImplementation(async () => {
      osUpdatesRunning = true;
    });
    stopLocationUpdatesAsync.mockImplementation(async () => {
      osUpdatesRunning = false;
    });

    const gpsGate = deferred<MockLocationObject | null>();
    const gpsStarted = deferred<void>();
    getCurrentPositionAsync.mockImplementationOnce(() => {
      gpsStarted.resolve(undefined);
      return gpsGate.promise;
    });

    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const target = {
      taskId: "T1",
      driverId: "driver-1",
      vehicleId: "veh-1",
      status: "on_trip",
    };

    const first = heartbeat.syncDriverLocationHeartbeat(target);
    await gpsStarted.promise;

    backgroundGranted = true;
    requestBackgroundPermissionsAsync.mockClear();
    const second = heartbeat.syncDriverLocationHeartbeat(target);
    await flushHeartbeatQueue();

    gpsGate.resolve(createLocation(2_000));
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult.status).toBe("active");
    expect(firstResult.message).toBeNull();
    expect(secondResult.status).toBe("active");
    expect(secondResult.message).toBeNull();
    expect(requestBackgroundPermissionsAsync).not.toHaveBeenCalled();
    expect(osUpdatesRunning).toBe(true);
    expect(startLocationUpdatesAsync).toHaveBeenCalledTimes(1);
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");
    expect(heartbeat.getActiveDriverHeartbeatTaskId()).toBe("T1");
  });

  it("S7 boundary: coalesced same-target call does not restart tracking when permissions are unchanged", async () => {
    const gpsGate = deferred<MockLocationObject | null>();
    getCurrentPositionAsync.mockImplementationOnce(() => gpsGate.promise);

    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const target = {
      taskId: "T1-unchanged",
      driverId: "driver-1",
      vehicleId: "veh-1",
      status: "on_trip",
    };

    const first = heartbeat.syncDriverLocationHeartbeat(target);
    await flushHeartbeatQueue();
    const second = heartbeat.syncDriverLocationHeartbeat(target);
    await flushHeartbeatQueue();

    gpsGate.resolve(createLocation(3_000));
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult.status).toBe("active");
    expect(secondResult.status).toBe("active");
    expect(watchPositionAsync).toHaveBeenCalledTimes(1);
    expect(startLocationUpdatesAsync).toHaveBeenCalledTimes(1);
  });

  it("tolerates partial @/lib/api-client mocks that omit registerProtectedCacheClearHandler", async () => {
    vi.resetModules();
    vi.doMock("@/lib/api-client", () => ({
      formatDriverError: () => "location port error",
      sanitizeLogMessage: (value: string) => value,
      isDriverIdentityProvisioned: () => true,
      getDriverId: () => "driver-1",
    }));
    try {
      const heartbeat = await import("../../lib/driver-location-heartbeat");
      heartbeat.initializeDriverLocationHeartbeat();
      const result = await heartbeat.syncDriverLocationHeartbeat({
        taskId: "T-partial-mock",
        driverId: "driver-1",
        vehicleId: "veh-1",
        status: "on_trip",
      });
      expect(result.status).toBe("active");
      expect(heartbeat.getActiveDriverHeartbeatTaskId()).toBe("T-partial-mock");
      await heartbeat.stopDriverLocationHeartbeat();
    } finally {
      vi.doUnmock("@/lib/api-client");
      vi.resetModules();
    }
  });

  it("reports in-flight pending workState via getTrackedOrPendingDriverHeartbeatWorkState and clears immediately on stop", async () => {
    const heartbeat = await import("../../lib/driver-location-heartbeat");

    // 1. In-flight online_available apply
    const availQueueGate = deferred<void>();
    initializeDriverLocationOfflineQueue.mockImplementationOnce(
      () => availQueueGate.promise,
    );
    const pendingAvail = heartbeat.syncDriverOnlineAvailableHeartbeat();
    await flushHeartbeatQueue();
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBeNull();
    expect(heartbeat.getTrackedOrPendingDriverHeartbeatWorkState()).toBe(
      "available",
    );

    await heartbeat.stopDriverLocationHeartbeat();
    expect(heartbeat.getTrackedOrPendingDriverHeartbeatWorkState()).toBeNull();
    availQueueGate.resolve(undefined);
    expect((await pendingAvail).status).toBe("idle");

    // 2. In-flight active task apply
    const taskQueueGate = deferred<void>();
    initializeDriverLocationOfflineQueue.mockImplementationOnce(
      () => taskQueueGate.promise,
    );
    const pendingTask = heartbeat.syncDriverLocationHeartbeat({
      taskId: "T-pending-ws",
      driverId: "driver-1",
      vehicleId: "veh-1",
      status: "on_trip",
    });
    await flushHeartbeatQueue();
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBeNull();
    expect(heartbeat.getTrackedOrPendingDriverHeartbeatWorkState()).toBe(
      "on_trip",
    );

    await heartbeat.stopDriverLocationHeartbeat();
    expect(heartbeat.getTrackedOrPendingDriverHeartbeatWorkState()).toBeNull();
    taskQueueGate.resolve(undefined);
    expect((await pendingTask).status).toBe("idle");
  });

  it("R9 N2: reads without prompting when requestPermissions is false, and preserves default prompting", async () => {
    const heartbeat = await import("../../lib/driver-location-heartbeat");

    // 1. Missing foreground permission with requestPermissions: false -> blocked, 0 prompts
    getForegroundPermissionsAsync.mockResolvedValueOnce({ granted: false });
    const fgDenied = await heartbeat.syncDriverOnlineAvailableHeartbeat({
      requestPermissions: false,
    });
    expect(fgDenied).toMatchObject({
      status: "permission_denied",
      reason: "LOCATION_PERMISSION_DENIED",
    });
    expect(requestForegroundPermissionsAsync).not.toHaveBeenCalled();
    expect(requestBackgroundPermissionsAsync).not.toHaveBeenCalled();
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBeNull();
    expect(startLocationUpdatesAsync).not.toHaveBeenCalled();

    // 2. Foreground granted, background missing with requestPermissions: false -> blocked, 0 prompts
    getForegroundPermissionsAsync.mockResolvedValueOnce({ granted: true });
    getBackgroundPermissionsAsync.mockResolvedValueOnce({ granted: false });
    const bgDenied = await heartbeat.syncDriverOnlineAvailableHeartbeat({
      requestPermissions: false,
    });
    expect(bgDenied).toMatchObject({
      status: "permission_denied",
      reason: "BACKGROUND_LOCATION_REQUIRED",
    });
    expect(requestForegroundPermissionsAsync).not.toHaveBeenCalled();
    expect(requestBackgroundPermissionsAsync).not.toHaveBeenCalled();
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBeNull();
    expect(startLocationUpdatesAsync).not.toHaveBeenCalled();

    // 3. Default call (omitted options) still prompts for background permission
    getForegroundPermissionsAsync.mockResolvedValueOnce({ granted: true });
    getBackgroundPermissionsAsync.mockResolvedValueOnce({ granted: false });
    requestBackgroundPermissionsAsync.mockResolvedValueOnce({ granted: false });
    const defaultDenied = await heartbeat.syncDriverOnlineAvailableHeartbeat();
    expect(defaultDenied).toMatchObject({
      status: "permission_denied",
      reason: "BACKGROUND_LOCATION_REQUIRED",
    });
    expect(requestBackgroundPermissionsAsync).toHaveBeenCalledTimes(1);
  });

  it("R9 N2 boundary (3): in-flight silent check does not swallow concurrent prompting clock-in request", async () => {
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const queueGate = deferred<void>();
    initializeDriverLocationOfflineQueue.mockImplementationOnce(
      () => queueGate.promise,
    );
    getForegroundPermissionsAsync.mockResolvedValue({ granted: true });
    let bgGranted = false;
    getBackgroundPermissionsAsync.mockImplementation(async () => ({
      granted: bgGranted,
    }));
    requestBackgroundPermissionsAsync.mockImplementation(async () => {
      bgGranted = true;
      return { granted: true };
    });

    const silentPromise = heartbeat.syncDriverOnlineAvailableHeartbeat({
      requestPermissions: false,
    });
    await flushHeartbeatQueue();

    const promptingPromise = heartbeat.syncDriverOnlineAvailableHeartbeat({
      requestPermissions: true,
    });
    await flushHeartbeatQueue();

    queueGate.resolve(undefined);
    const [silentResult, promptingResult] = await Promise.all([
      silentPromise,
      promptingPromise,
    ]);

    expect(requestBackgroundPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(silentResult.status).toBe("active");
    expect(promptingResult.status).toBe("active");
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("available");
    expect(startLocationUpdatesAsync).toHaveBeenCalledTimes(1);
  });

  it("R9 N2 boundary (3): silent recheck after permission revocation does not prompt again", async () => {
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    let osStarted = false;
    hasStartedLocationUpdatesAsync.mockImplementation(async () => osStarted);
    startLocationUpdatesAsync.mockImplementation(async () => {
      osStarted = true;
    });
    stopLocationUpdatesAsync.mockImplementation(async () => {
      osStarted = false;
    });
    let bgGranted = false;
    getForegroundPermissionsAsync.mockResolvedValue({ granted: true });
    getBackgroundPermissionsAsync.mockImplementation(async () => ({
      granted: bgGranted,
    }));
    requestBackgroundPermissionsAsync.mockImplementation(async () => {
      bgGranted = true;
      return { granted: true };
    });

    const gpsGate = deferred<MockLocationObject | null>();
    const gpsStarted = deferred<void>();
    getLastKnownPositionAsync.mockImplementationOnce(() => {
      gpsStarted.resolve(undefined);
      return gpsGate.promise;
    });

    const promptingPromise = heartbeat.syncDriverOnlineAvailableHeartbeat({
      requestPermissions: true,
    });
    await gpsStarted.promise;
    expect(requestBackgroundPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(osStarted).toBe(true);

    // OS revokes background permission while GPS seed is in flight; silent check coalesces.
    bgGranted = false;
    const silentRecheck = heartbeat.syncDriverOnlineAvailableHeartbeat({
      requestPermissions: false,
    });
    await flushHeartbeatQueue();

    gpsGate.resolve(null);
    const [promptResult, recheckResult] = await Promise.all([
      promptingPromise,
      silentRecheck,
    ]);

    expect(requestBackgroundPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(promptResult).toMatchObject({
      status: "permission_denied",
      reason: "BACKGROUND_LOCATION_REQUIRED",
    });
    expect(recheckResult).toMatchObject({
      status: "permission_denied",
      reason: "BACKGROUND_LOCATION_REQUIRED",
    });
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBeNull();
    expect(stopLocationUpdatesAsync).toHaveBeenCalled();
    expect(osStarted).toBe(false);
  });

  it("F3: syncDriverLocationHeartbeat reads without prompting when requestPermissions is false and preserves default prompting", async () => {
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const task = {
      taskId: "task-f3-1",
      driverId: "driver-1",
      vehicleId: "veh-f3-1",
      status: "on_trip",
    };

    // 1. Foreground granted, background denied with requestPermissions: false -> foreground tracking active, 0 prompts
    getForegroundPermissionsAsync.mockResolvedValueOnce({ granted: true });
    getBackgroundPermissionsAsync.mockResolvedValueOnce({ granted: false });
    const fgOnly = await heartbeat.syncDriverLocationHeartbeat(task, {
      requestPermissions: false,
    });
    expect(fgOnly.status).toBe("active");
    expect(fgOnly.message).toContain("Foreground trip tracking is active");
    expect(requestForegroundPermissionsAsync).not.toHaveBeenCalled();
    expect(requestBackgroundPermissionsAsync).not.toHaveBeenCalled();
    expect(watchPositionAsync).toHaveBeenCalledTimes(1);
    expect(startLocationUpdatesAsync).not.toHaveBeenCalled();
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");

    // 2. Foreground denied with requestPermissions: false -> blocked, 0 prompts
    getForegroundPermissionsAsync.mockResolvedValueOnce({ granted: false });
    const fgDenied = await heartbeat.syncDriverLocationHeartbeat(task, {
      requestPermissions: false,
    });
    expect(fgDenied).toMatchObject({
      status: "permission_denied",
      reason: "LOCATION_PERMISSION_DENIED",
    });
    expect(requestForegroundPermissionsAsync).not.toHaveBeenCalled();
    expect(requestBackgroundPermissionsAsync).not.toHaveBeenCalled();
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBeNull();
    expect(startLocationUpdatesAsync).not.toHaveBeenCalled();

    // 3. Foreground + background granted with requestPermissions: false -> background tracking active, 0 prompts
    getForegroundPermissionsAsync.mockResolvedValueOnce({ granted: true });
    getBackgroundPermissionsAsync.mockResolvedValueOnce({ granted: true });
    const bgActive = await heartbeat.syncDriverLocationHeartbeat(task, {
      requestPermissions: false,
    });
    expect(bgActive).toMatchObject({
      status: "active",
      message: null,
    });
    expect(requestForegroundPermissionsAsync).not.toHaveBeenCalled();
    expect(requestBackgroundPermissionsAsync).not.toHaveBeenCalled();
    expect(startLocationUpdatesAsync).toHaveBeenCalledTimes(1);
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");

    // 4. Default (omitted options) preserves prompting when background or foreground is missing
    getForegroundPermissionsAsync.mockResolvedValueOnce({ granted: true });
    getBackgroundPermissionsAsync.mockResolvedValueOnce({ granted: false });
    requestBackgroundPermissionsAsync.mockResolvedValueOnce({ granted: false });
    const defaultBgPrompt = await heartbeat.syncDriverLocationHeartbeat(task);
    expect(defaultBgPrompt.status).toBe("active");
    expect(requestBackgroundPermissionsAsync).toHaveBeenCalledTimes(1);

    getForegroundPermissionsAsync.mockResolvedValueOnce({ granted: false });
    requestForegroundPermissionsAsync.mockResolvedValueOnce({ granted: false });
    const defaultFgPrompt = await heartbeat.syncDriverLocationHeartbeat(task);
    expect(defaultFgPrompt).toMatchObject({
      status: "permission_denied",
      reason: "LOCATION_PERMISSION_DENIED",
    });
    expect(requestForegroundPermissionsAsync).toHaveBeenCalledTimes(1);
  });

  it("F3 boundary: in-flight silent active-task sync does not swallow concurrent prompting request", async () => {
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const task = {
      taskId: "task-f3-concurrent-1",
      driverId: "driver-1",
      vehicleId: "veh-f3-1",
      status: "on_trip",
    };
    const queueGate = deferred<void>();
    initializeDriverLocationOfflineQueue.mockImplementationOnce(
      () => queueGate.promise,
    );
    getForegroundPermissionsAsync.mockResolvedValue({ granted: true });
    let bgGranted = false;
    getBackgroundPermissionsAsync.mockImplementation(async () => ({
      granted: bgGranted,
    }));
    requestBackgroundPermissionsAsync.mockImplementation(async () => {
      bgGranted = true;
      return { granted: true };
    });

    const silentPromise = heartbeat.syncDriverLocationHeartbeat(task, {
      requestPermissions: false,
    });
    await flushHeartbeatQueue();

    const promptingPromise = heartbeat.syncDriverLocationHeartbeat(task, {
      requestPermissions: true,
    });
    await flushHeartbeatQueue();

    queueGate.resolve(undefined);
    const [silentResult, promptingResult] = await Promise.all([
      silentPromise,
      promptingPromise,
    ]);

    expect(requestBackgroundPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(silentResult).toMatchObject({ status: "active", message: null });
    expect(promptingResult).toMatchObject({ status: "active", message: null });
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");
    expect(startLocationUpdatesAsync).toHaveBeenCalledTimes(1);
  });

  it("F3 boundary: concurrent silent recheck on in-flight prompting active-task sync does not escalate permissions", async () => {
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const task = {
      taskId: "task-f3-concurrent-2",
      driverId: "driver-1",
      vehicleId: "veh-f3-2",
      status: "on_trip",
    };
    let osStarted = false;
    hasStartedLocationUpdatesAsync.mockImplementation(async () => osStarted);
    startLocationUpdatesAsync.mockImplementation(async () => {
      osStarted = true;
    });
    stopLocationUpdatesAsync.mockImplementation(async () => {
      osStarted = false;
    });
    let bgGranted = false;
    getForegroundPermissionsAsync.mockResolvedValue({ granted: true });
    getBackgroundPermissionsAsync.mockImplementation(async () => ({
      granted: bgGranted,
    }));
    requestBackgroundPermissionsAsync.mockImplementation(async () => {
      bgGranted = true;
      return { granted: true };
    });

    const gpsGate = deferred<MockLocationObject | null>();
    const gpsStarted = deferred<void>();
    getLastKnownPositionAsync.mockImplementationOnce(() => {
      gpsStarted.resolve(undefined);
      return gpsGate.promise;
    });

    const promptingPromise = heartbeat.syncDriverLocationHeartbeat(task, {
      requestPermissions: true,
    });
    await gpsStarted.promise;
    expect(requestBackgroundPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(osStarted).toBe(true);

    // Background permission revoked mid-flight while silent recheck coalesces.
    bgGranted = false;
    const silentRecheck = heartbeat.syncDriverLocationHeartbeat(task, {
      requestPermissions: false,
    });
    await flushHeartbeatQueue();

    gpsGate.resolve(null);
    const [promptResult, recheckResult] = await Promise.all([
      promptingPromise,
      silentRecheck,
    ]);

    // Must not call requestBackgroundPermissionsAsync a second time.
    expect(requestBackgroundPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(requestForegroundPermissionsAsync).not.toHaveBeenCalled();
    expect(promptResult.status).toBe("active");
    expect(promptResult.message).toContain(
      "Foreground trip tracking is active",
    );
    expect(recheckResult.status).toBe("active");
    expect(recheckResult.message).toContain(
      "Foreground trip tracking is active",
    );
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");
    expect(stopLocationUpdatesAsync).toHaveBeenCalled();
    expect(osStarted).toBe(false);
  });

  it("P1-1: clears latestUpdate on session change and ignores late watch, task, seed, and queued callbacks from prior driver", async () => {
    vi.resetModules();
    let provisioned = true;
    let driverId = "drv-a";
    let sessionEpoch = 1;
    const epochListeners = new Set<() => void>();
    const cacheClearHandlers = new Set<() => void | Promise<void>>();
    vi.doMock("@/lib/api-client", () => ({
      formatDriverError: (error: unknown, fallback: string) =>
        error instanceof Error ? error.message : fallback,
      sanitizeLogMessage: (value: string | undefined) => value ?? null,
      isDriverIdentityProvisioned: () => provisioned,
      getDriverId: () => driverId,
      getDriverSessionEpoch: () => sessionEpoch,
      subscribeDriverSessionEpoch: (listener: () => void) => {
        epochListeners.add(listener);
        return () => epochListeners.delete(listener);
      },
      registerProtectedCacheClearHandler: (
        handler: () => void | Promise<void>,
      ) => {
        cacheClearHandlers.add(handler);
        return () => cacheClearHandlers.delete(handler);
      },
    }));

    try {
      const heartbeat = await import("../../lib/driver-location-heartbeat");
      const enqueueBlocker = deferred<void>();
      enqueueDriverLocationEvent.mockImplementationOnce(
        () => enqueueBlocker.promise,
      );

      getLastKnownPositionAsync.mockResolvedValueOnce(null);
      getCurrentPositionAsync.mockResolvedValueOnce(
        createLocation(1_000, 25.033, 121.56),
      );
      await heartbeat.syncDriverLocationHeartbeat({
        taskId: "task-a",
        driverId: "drv-a",
        vehicleId: "VEH-a",
        status: "on_trip",
      });
      const staleWatchCallback = watchCallback;
      const staleTaskHandler = taskHandler;
      expect(heartbeat.getLatestDriverLocationUpdate()).toMatchObject({
        latitude: 25.033,
        longitude: 121.56,
      });

      // Queue a second A fix behind the unresolved first enqueue.
      staleWatchCallback?.(createLocation(16_000, 25.034, 121.561));
      await flushHeartbeatQueue();
      expect(enqueueDriverLocationEvent).toHaveBeenCalledTimes(1);

      // Logout A -> fires session epoch listener.
      provisioned = false;
      sessionEpoch = 2;
      for (const listener of [...epochListeners]) {
        listener();
      }
      expect(heartbeat.getLatestDriverLocationUpdate()).toBeNull();

      // Late watch & background task callbacks from A must be ignored.
      staleWatchCallback?.(createLocation(32_000, 25.035, 121.562));
      await staleTaskHandler?.({
        data: { locations: [createLocation(33_000, 25.036, 121.563)] },
      });
      expect(heartbeat.getLatestDriverLocationUpdate()).toBeNull();

      // Sign in B with no GPS fix -> latestUpdate stays null and B enqueues nothing.
      provisioned = true;
      driverId = "drv-b";
      sessionEpoch = 3;
      for (const listener of [...epochListeners]) {
        listener();
      }

      const staleSeedGate = deferred<MockLocationObject | null>();
      getLastKnownPositionAsync.mockResolvedValueOnce(null);
      getCurrentPositionAsync.mockImplementationOnce(
        () => staleSeedGate.promise,
      );
      const bSync = heartbeat.syncDriverLocationHeartbeat(
        {
          taskId: "task-b",
          driverId: "drv-b",
          vehicleId: "VEH-b",
          status: "on_trip",
        },
        { requestPermissions: false },
      );
      await flushHeartbeatQueue();

      // Unblock A's queued write -> the queued second A fix must not enqueue under B.
      enqueueBlocker.resolve(undefined);
      await flushHeartbeatQueue();
      expect(enqueueDriverLocationEvent).toHaveBeenCalledTimes(1);

      // Resolve B's seed with null -> still null, nothing enqueued for B.
      staleSeedGate.resolve(null);
      await bSync;
      expect(heartbeat.getLatestDriverLocationUpdate()).toBeNull();
      expect(enqueueDriverLocationEvent).toHaveBeenCalledTimes(1);

      // A's delayed cache clear handler must not stop B's active tracking.
      for (const handler of [...cacheClearHandlers]) {
        await handler();
      }
      expect(heartbeat.getActiveDriverHeartbeatTaskId()).toBe("task-b");
    } finally {
      vi.doUnmock("@/lib/api-client");
      vi.resetModules();
    }
  });

  it("P1-3: passes mayShowUserSettingsDialog: false when requestPermissions is false and preserves true for explicit calls", async () => {
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const task = {
      taskId: "task-settings-opt",
      driverId: "driver-1",
      vehicleId: "veh-settings",
      status: "on_trip",
    };

    await heartbeat.syncDriverLocationHeartbeat(task, {
      requestPermissions: false,
    });
    expect(watchPositionAsync).toHaveBeenLastCalledWith(
      expect.objectContaining({ mayShowUserSettingsDialog: false }),
      expect.any(Function),
    );
    expect(getCurrentPositionAsync).toHaveBeenLastCalledWith(
      expect.objectContaining({ mayShowUserSettingsDialog: false }),
    );

    watchPositionAsync.mockClear();
    getCurrentPositionAsync.mockClear();

    await heartbeat.syncDriverLocationHeartbeat(task, {
      requestPermissions: true,
    });
    expect(watchPositionAsync).toHaveBeenLastCalledWith(
      expect.objectContaining({ mayShowUserSettingsDialog: true }),
      expect.any(Function),
    );
    expect(getCurrentPositionAsync).toHaveBeenLastCalledWith(
      expect.objectContaining({ mayShowUserSettingsDialog: true }),
    );

    watchPositionAsync.mockClear();
    getCurrentPositionAsync.mockClear();

    await heartbeat.syncDriverLocationHeartbeat(task);
    expect(watchPositionAsync).toHaveBeenLastCalledWith(
      expect.objectContaining({ mayShowUserSettingsDialog: true }),
      expect.any(Function),
    );
    expect(getCurrentPositionAsync).toHaveBeenLastCalledWith(
      expect.objectContaining({ mayShowUserSettingsDialog: true }),
    );
  });

  it("P1-1a: enforces cross-driver sample boundary across task, watch, and seed while preserving same-driver fixes", async () => {
    vi.useFakeTimers();
    const startTime = Date.parse("2026-12-28T01:44:21.255Z");
    vi.setSystemTime(startTime);

    vi.resetModules();
    let provisioned = true;
    let driverId = "drv-a";
    let sessionEpoch = 1;
    const epochListeners = new Set<() => void>();
    vi.doMock("@/lib/api-client", () => ({
      formatDriverError: (error: unknown, fallback: string) =>
        error instanceof Error ? error.message : fallback,
      sanitizeLogMessage: (value: string | undefined) => value ?? null,
      isDriverIdentityProvisioned: () => provisioned,
      getDriverId: () => driverId,
      getDriverSessionEpoch: () => sessionEpoch,
      subscribeDriverSessionEpoch: (listener: () => void) => {
        epochListeners.add(listener);
        return () => epochListeners.delete(listener);
      },
      registerProtectedCacheClearHandler: () => () => undefined,
    }));

    try {
      const heartbeat = await import("../../lib/driver-location-heartbeat");

      // Driver A starts and emits an initial cold-start last-known position (same-driver allowed).
      getLastKnownPositionAsync.mockResolvedValueOnce(
        createLocation(startTime - 5_000, 25.033, 121.559),
      );
      await heartbeat.syncDriverLocationHeartbeat({
        taskId: "task-a",
        driverId: "drv-a",
        vehicleId: "VEH-a",
        status: "on_trip",
      });
      expect(heartbeat.getLatestDriverLocationUpdate()).toMatchObject({
        longitude: 121.559,
      });

      // Same driver A receives a delayed 30s background fix -> accepted.
      vi.setSystemTime(startTime + 30_000);
      await taskHandler?.({
        data: {
          locations: [createLocation(startTime, 25.033, 121.56)],
        },
      });
      await flushHeartbeatQueue();
      expect(enqueueDriverLocationEvent).toHaveBeenCalledTimes(2);

      // Logout A at +31s, login B at +40s.
      vi.setSystemTime(startTime + 31_000);
      provisioned = false;
      sessionEpoch = 2;
      for (const listener of [...epochListeners]) listener();

      vi.setSystemTime(startTime + 40_000);
      provisioned = true;
      driverId = "drv-b";
      sessionEpoch = 3;
      for (const listener of [...epochListeners]) listener();

      // B's seed receives A's cached last-known fix -> rejected and falls through to getCurrentPositionAsync.
      getLastKnownPositionAsync.mockResolvedValueOnce(
        createLocation(startTime, 25.033, 121.56),
      );
      getCurrentPositionAsync.mockResolvedValueOnce(
        createLocation(startTime + 40_000, 25.033, 121.563),
      );
      await heartbeat.syncDriverLocationHeartbeat(
        {
          taskId: "task-b",
          driverId: "drv-b",
          vehicleId: "VEH-b",
          status: "on_trip",
        },
        { requestPermissions: false },
      );
      await flushHeartbeatQueue();
      expect(heartbeat.getLatestDriverLocationUpdate()).toMatchObject({
        longitude: 121.563,
        recordedAt: new Date(startTime + 40_000).toISOString(),
      });
      expect(enqueueDriverLocationEvent).toHaveBeenCalledTimes(3);

      // B's watch & task callbacks receive pre-switch A locations -> rejected.
      watchCallback?.(createLocation(startTime + 10_000, 25.033, 121.561));
      await taskHandler?.({
        data: {
          locations: [createLocation(startTime + 20_000, 25.033, 121.562)],
        },
      });
      await flushHeartbeatQueue();
      expect(heartbeat.getLatestDriverLocationUpdate()).toMatchObject({
        longitude: 121.563,
      });
      expect(enqueueDriverLocationEvent).toHaveBeenCalledTimes(3);

      // Post-switch batch containing [old A, fresh B] picks only fresh B.
      await taskHandler?.({
        data: {
          locations: [
            createLocation(startTime + 10_000, 25.033, 121.561),
            createLocation(startTime + 60_000, 25.033, 121.565),
          ],
        },
      });
      await flushHeartbeatQueue();
      expect(heartbeat.getLatestDriverLocationUpdate()).toMatchObject({
        longitude: 121.565,
      });
      expect(enqueueDriverLocationEvent).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
      vi.doUnmock("@/lib/api-client");
      vi.resetModules();
    }
  });

  it("P1-1a cross-process: persists driver switch boundary across resetModules for seed, watch, and task while allowing same-driver restarts", async () => {
    vi.useFakeTimers();
    const startTime = Date.parse("2026-12-28T01:44:21.255Z");
    vi.setSystemTime(startTime);

    const sharedStore = new Map<string, string>();
    const driverStorage = {
      getItemAsync: async (key: string) => sharedStore.get(key) ?? null,
      setItemAsync: async (key: string, value: string) => {
        sharedStore.set(key, value);
      },
      deleteItemAsync: async (key: string) => {
        sharedStore.delete(key);
      },
    };

    const loadProcess = async (initial: {
      provisioned: boolean;
      driverId: string;
      sessionEpoch: number;
    }) => {
      vi.resetModules();
      taskDefined = false;
      taskHandler = null;
      watchCallback = null;
      let provisioned = initial.provisioned;
      let driverId = initial.driverId;
      let sessionEpoch = initial.sessionEpoch;
      const epochListeners = new Set<() => void>();
      const clearHandlers = new Set<() => Promise<void> | void>();

      vi.doMock("@/lib/api-client", () => ({
        driverStorage,
        formatDriverError: (error: unknown, fallback: string) =>
          error instanceof Error ? error.message : fallback,
        sanitizeLogMessage: (value: string | undefined) => value ?? null,
        isDriverIdentityProvisioned: () => provisioned,
        getDriverId: () => driverId,
        getDriverSessionEpoch: () => sessionEpoch,
        subscribeDriverSessionEpoch: (listener: () => void) => {
          epochListeners.add(listener);
          return () => epochListeners.delete(listener);
        },
        registerProtectedCacheClearHandler: (
          handler: () => Promise<void> | void,
        ) => {
          clearHandlers.add(handler);
          return () => clearHandlers.delete(handler);
        },
      }));

      const heartbeat = await import("@/lib/driver-location-heartbeat");
      return {
        heartbeat,
        logout: async () => {
          provisioned = false;
          sessionEpoch += 1;
          for (const listener of [...epochListeners]) listener();
          for (const handler of [...clearHandlers]) await handler();
        },
        signIn: (nextDriverId: string) => {
          provisioned = true;
          driverId = nextDriverId;
          sessionEpoch += 1;
          for (const listener of [...epochListeners]) listener();
        },
      };
    };

    try {
      // Process 1: Driver A records a fix at t, then logs out at t + 1s.
      const proc1 = await loadProcess({
        provisioned: true,
        driverId: "drv-a",
        sessionEpoch: 1,
      });
      getLastKnownPositionAsync.mockResolvedValueOnce(
        createLocation(startTime, 25.033, 121.56),
      );
      await proc1.heartbeat.syncDriverLocationHeartbeat(
        {
          taskId: "task-a",
          driverId: "drv-a",
          vehicleId: "VEH-a",
          status: "on_trip",
        },
        { requestPermissions: false },
      );
      await flushHeartbeatQueue();
      expect(enqueueDriverLocationEvent).toHaveBeenCalledTimes(1);

      vi.setSystemTime(startTime + 1_000);
      await proc1.logout();
      expect(sharedStore.has("drts.driver.locationSampleBoundary")).toBe(true);

      // Process 2: same driver A signs back in after restart -> cached point still allowed.
      vi.setSystemTime(startTime + 4_000);
      const proc2 = await loadProcess({
        provisioned: false,
        driverId: "drv-a",
        sessionEpoch: 2,
      });
      proc2.signIn("drv-a");
      getLastKnownPositionAsync.mockResolvedValueOnce(
        createLocation(startTime, 25.033, 121.56),
      );
      await proc2.heartbeat.syncDriverLocationHeartbeat(
        {
          taskId: "task-a",
          driverId: "drv-a",
          vehicleId: "VEH-a",
          status: "on_trip",
        },
        { requestPermissions: false },
      );
      await flushHeartbeatQueue();
      expect(proc2.heartbeat.getLatestDriverLocationUpdate()).toMatchObject({
        longitude: 121.56,
      });
      expect(enqueueDriverLocationEvent).toHaveBeenCalledTimes(2);

      // Logout A again, restart into Process 3, activate B -> seed, watch, and task all reject A's old fix.
      vi.setSystemTime(startTime + 5_000);
      await proc2.logout();

      vi.setSystemTime(startTime + 10_000);
      const proc3 = await loadProcess({
        provisioned: false,
        driverId: "drv-a",
        sessionEpoch: 3,
      });
      proc3.signIn("drv-b");
      getLastKnownPositionAsync.mockResolvedValueOnce(
        createLocation(startTime, 25.033, 121.56),
      );
      getCurrentPositionAsync.mockResolvedValueOnce(null);
      await proc3.heartbeat.syncDriverLocationHeartbeat(
        {
          taskId: "task-b",
          driverId: "drv-b",
          vehicleId: "VEH-b",
          status: "on_trip",
        },
        { requestPermissions: false },
      );
      await flushHeartbeatQueue();
      expect(proc3.heartbeat.getLatestDriverLocationUpdate()).toBeNull();
      expect(enqueueDriverLocationEvent).toHaveBeenCalledTimes(2);

      watchCallback?.(createLocation(startTime + 2_000, 25.033, 121.561));
      await taskHandler?.({
        data: {
          locations: [createLocation(startTime + 3_000, 25.033, 121.562)],
        },
      });
      await flushHeartbeatQueue();
      expect(proc3.heartbeat.getLatestDriverLocationUpdate()).toBeNull();
      expect(enqueueDriverLocationEvent).toHaveBeenCalledTimes(2);

      await taskHandler?.({
        data: {
          locations: [createLocation(startTime + 10_000, 25.033, 121.563)],
        },
      });
      await flushHeartbeatQueue();
      expect(proc3.heartbeat.getLatestDriverLocationUpdate()).toMatchObject({
        longitude: 121.563,
      });
      expect(enqueueDriverLocationEvent).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
      vi.doUnmock("@/lib/api-client");
      vi.resetModules();
    }
  });
});
