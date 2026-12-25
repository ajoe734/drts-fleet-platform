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
  if (taskDefined) {
    const heartbeatModule = await import("../../lib/driver-location-heartbeat");
    await heartbeatModule.stopDriverLocationHeartbeat();
  }
});

describe("driver location heartbeat transport", () => {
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
  it("stops online_available heartbeat immediately when revokeDriverDeviceBinding runs", async () => {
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
