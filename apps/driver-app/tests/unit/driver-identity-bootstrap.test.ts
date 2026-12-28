import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api-client", () => ({
  registerProtectedCacheClearHandler: () => () => {},
}));
vi.mock("@/lib/driver-location-heartbeat", () => ({
  getActiveDriverHeartbeatWorkState: () => null,
  getActiveDriverHeartbeatTaskId: () => null,
  getTrackedOrPendingDriverHeartbeatTaskId: () => null,
  getDriverHeartbeatMutationEpoch: () => 0,
  stopDriverLocationHeartbeat: vi.fn(async () => undefined),
  syncDriverOnlineAvailableHeartbeat: vi.fn(async () => ({
    status: "active" as const,
    message: null,
    latestUpdate: null,
  })),
  syncDriverLocationHeartbeat: vi.fn(async () => ({
    status: "active" as const,
    message: null,
    latestUpdate: null,
  })),
}));

import { syncDriverIdentityBootstrap } from "../../lib/driver-identity-bootstrap";

function createRouter() {
  return {
    canDismiss: () => true,
    dismissAll: vi.fn(),
    replace: vi.fn(),
  };
}

describe("syncDriverIdentityBootstrap", () => {
  it("routes fresh unprovisioned deep links back to onboarding before loading tasks", async () => {
    const syncDriverLocationHeartbeat = vi.fn().mockResolvedValue(undefined);
    const resetDriverAppToOnboarding = vi.fn();
    const listDriverTasks = vi.fn();

    const result = await syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => false,
      listDriverTasks,
      resetDriverAppToOnboarding,
      router: createRouter(),
      syncDriverLocationHeartbeat,
    });

    expect(result).toBe("routed");
    expect(syncDriverLocationHeartbeat).toHaveBeenCalledWith(null);
    expect(resetDriverAppToOnboarding).toHaveBeenCalledTimes(1);
    expect(listDriverTasks).not.toHaveBeenCalled();
  });

  it("keeps onboarding mounted while an unprovisioned device waits for registration", async () => {
    const syncDriverLocationHeartbeat = vi.fn().mockResolvedValue(undefined);
    const resetDriverAppToOnboarding = vi.fn();
    const listDriverTasks = vi.fn();

    const result = await syncDriverIdentityBootstrap({
      allowUnprovisionedRoute: true,
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => false,
      listDriverTasks,
      resetDriverAppToOnboarding,
      router: createRouter(),
      syncDriverLocationHeartbeat,
    });

    expect(result).toBe("synced");
    expect(syncDriverLocationHeartbeat).toHaveBeenCalledWith(null);
    expect(resetDriverAppToOnboarding).not.toHaveBeenCalled();
    expect(listDriverTasks).not.toHaveBeenCalled();
  });

  it("asks which screen is open only when it has to route", async () => {
    let openScreen = "unknown";
    const resetDriverAppToOnboarding = vi.fn();

    const result = await syncDriverIdentityBootstrap({
      allowUnprovisionedRoute: () => openScreen === "driver-activate",
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {
        openScreen = "driver-activate";
      },
      isDriverIdentityProvisioned: () => false,
      listDriverTasks: vi.fn(),
      resetDriverAppToOnboarding,
      router: createRouter(),
      syncDriverLocationHeartbeat: vi.fn().mockResolvedValue(undefined),
    });

    expect(result).toBe("synced");
    expect(resetDriverAppToOnboarding).not.toHaveBeenCalled();
  });

  it("does not send a driver back to onboarding who signed in meanwhile", async () => {
    let provisioned = false;
    const resetDriverAppToOnboarding = vi.fn();
    const listDriverTasks = vi.fn().mockResolvedValue([]);

    const result = await syncDriverIdentityBootstrap({
      allowUnprovisionedRoute: () => false,
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => provisioned,
      listDriverTasks,
      resetDriverAppToOnboarding,
      router: createRouter(),
      syncDriverLocationHeartbeat: vi.fn(async () => {
        provisioned = true;
      }),
    });

    expect(result).toBe("synced");
    expect(resetDriverAppToOnboarding).not.toHaveBeenCalled();
    expect(listDriverTasks).toHaveBeenCalledTimes(1);
  });

  it("routes revoked bindings back to onboarding after revalidation clears the session", async () => {
    const syncDriverLocationHeartbeat = vi.fn().mockResolvedValue(undefined);
    const resetDriverAppToOnboarding = vi.fn();
    const listDriverTasks = vi.fn();

    const result = await syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () =>
        "This device binding has been revoked. Re-register this device.",
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => false,
      listDriverTasks,
      resetDriverAppToOnboarding,
      router: createRouter(),
      syncDriverLocationHeartbeat,
    });

    expect(result).toBe("routed");
    expect(syncDriverLocationHeartbeat).toHaveBeenCalledWith(null);
    expect(resetDriverAppToOnboarding).toHaveBeenCalledTimes(1);
    expect(listDriverTasks).not.toHaveBeenCalled();
  });

  it("routes suspended drivers back to onboarding after foreground refresh fails", async () => {
    const syncDriverLocationHeartbeat = vi.fn().mockResolvedValue(undefined);
    const resetDriverAppToOnboarding = vi.fn();
    const listDriverTasks = vi.fn();

    const result = await syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () =>
        "This driver has been suspended and cannot refresh the device login.",
      initializeDriverIdentity: async () => {
        throw new Error("API error 403");
      },
      isDriverIdentityProvisioned: () => false,
      listDriverTasks,
      resetDriverAppToOnboarding,
      router: createRouter(),
      syncDriverLocationHeartbeat,
    });

    expect(result).toBe("routed");
    expect(syncDriverLocationHeartbeat).toHaveBeenCalledWith(null);
    expect(resetDriverAppToOnboarding).toHaveBeenCalledTimes(1);
    expect(listDriverTasks).not.toHaveBeenCalled();
  });

  it("syncs the active trip heartbeat when the driver session remains valid", async () => {
    const syncDriverLocationHeartbeat = vi.fn().mockResolvedValue(undefined);
    const resetDriverAppToOnboarding = vi.fn();
    const listDriverTasks = vi.fn().mockResolvedValue([
      {
        taskId: "task-001",
        driverId: "driver-001",
        status: "on_trip",
      },
      {
        taskId: "task-002",
        driverId: "driver-001",
        status: "queued",
      },
    ]);

    const result = await syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => true,
      listDriverTasks,
      resetDriverAppToOnboarding,
      router: createRouter(),
      syncDriverLocationHeartbeat,
    });

    expect(result).toBe("synced");
    expect(listDriverTasks).toHaveBeenCalledTimes(1);
    expect(syncDriverLocationHeartbeat).toHaveBeenCalledWith(
      {
        taskId: "task-001",
        driverId: "driver-001",
        vehicleId: null,
        status: "on_trip",
      },
      { requestPermissions: false },
    );
    expect(resetDriverAppToOnboarding).not.toHaveBeenCalled();
  });

  it("evaluates tracking recovery for the active task before resuming heartbeats", async () => {
    const callOrder: string[] = [];
    const evaluateTrackingRecovery = vi.fn(async () => {
      callOrder.push("recovery");
    });
    const syncDriverLocationHeartbeat = vi.fn(async () => {
      callOrder.push("sync");
    });
    const listDriverTasks = vi.fn().mockResolvedValue([
      {
        taskId: "task-001",
        driverId: "driver-001",
        status: "enroute_pickup",
      },
    ]);

    const result = await syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => true,
      listDriverTasks,
      resetDriverAppToOnboarding: vi.fn(),
      router: createRouter(),
      syncDriverLocationHeartbeat,
      evaluateTrackingRecovery,
    });

    expect(result).toBe("synced");
    expect(evaluateTrackingRecovery).toHaveBeenCalledWith({
      activeAssignment: { taskId: "task-001", driverId: "driver-001" },
    });
    // Recovery must run before the new fixes re-baseline the marker.
    expect(callOrder).toEqual(["recovery", "sync"]);
  });

  it("evaluates tracking recovery with no active assignment when no trip is active", async () => {
    const evaluateTrackingRecovery = vi.fn().mockResolvedValue(undefined);
    const listDriverTasks = vi
      .fn()
      .mockResolvedValue([
        { taskId: "task-002", driverId: "driver-001", status: "queued" },
      ]);

    await syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => true,
      listDriverTasks,
      resetDriverAppToOnboarding: vi.fn(),
      router: createRouter(),
      syncDriverLocationHeartbeat: vi.fn().mockResolvedValue(undefined),
      evaluateTrackingRecovery,
    });

    expect(evaluateTrackingRecovery).toHaveBeenCalledWith({
      activeAssignment: null,
    });
  });
});

it("forwards the active task's actual vehicle instead of a queued task's vehicle", async () => {
  const syncDriverLocationHeartbeat = vi.fn().mockResolvedValue(undefined);
  await syncDriverIdentityBootstrap({
    getDriverIdentityIssue: () => null,
    initializeDriverIdentity: async () => {},
    isDriverIdentityProvisioned: () => true,
    listDriverTasks: async () => [
      {
        taskId: "queued-context-task",
        driverId: "driver-context",
        vehicleId: "queued-context-vehicle",
        status: "queued",
      },
      {
        taskId: "active-context-task",
        driverId: "driver-context",
        vehicleId: "active-context-vehicle",
        status: "accepted",
      },
    ],
    resetDriverAppToOnboarding: vi.fn(),
    router: createRouter(),
    syncDriverLocationHeartbeat,
  });

  expect(syncDriverLocationHeartbeat).toHaveBeenCalledWith(
    {
      taskId: "active-context-task",
      driverId: "driver-context",
      vehicleId: "active-context-vehicle",
      status: "accepted",
    },
    { requestPermissions: false },
  );
});

it("restores the cold session before reading and forwarding the active vehicle", async () => {
  let provisioned = false;
  const order: string[] = [];
  const syncDriverLocationHeartbeat = vi.fn(async () => {
    order.push("heartbeat");
  });
  const resetDriverAppToOnboarding = vi.fn();
  const result = await syncDriverIdentityBootstrap({
    getDriverIdentityIssue: () => null,
    initializeDriverIdentity: async () => {
      order.push("identity");
      provisioned = true;
    },
    isDriverIdentityProvisioned: () => provisioned,
    listDriverTasks: async () => {
      order.push("tasks");
      return [
        {
          taskId: "restored-context-task",
          driverId: "driver-context",
          vehicleId: "restored-context-vehicle",
          status: "on_trip",
        },
      ];
    },
    resetDriverAppToOnboarding,
    router: createRouter(),
    syncDriverLocationHeartbeat,
  });

  expect(result).toBe("synced");
  expect(order).toEqual(["identity", "tasks", "heartbeat"]);
  expect(resetDriverAppToOnboarding).not.toHaveBeenCalled();
  expect(syncDriverLocationHeartbeat).toHaveBeenCalledWith(
    {
      taskId: "restored-context-task",
      driverId: "driver-context",
      vehicleId: "restored-context-vehicle",
      status: "on_trip",
    },
    { requestPermissions: false },
  );
});

describe("syncDriverIdentityBootstrap shift availability tracking", () => {
  it("syncs online_available tracking when there is no active task but a shift is active", async () => {
    const syncDriverLocationHeartbeat = vi.fn().mockResolvedValue(undefined);
    const syncOnlineAvailableHeartbeat = vi.fn().mockResolvedValue({
      status: "active" as const,
      message: null,
      latestUpdate: null,
    });
    const stopHeartbeat = vi.fn().mockResolvedValue(undefined);
    const listDriverShifts = vi
      .fn()
      .mockResolvedValue([{ status: "completed" }, { status: "active" }]);

    const result = await syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => true,
      listDriverTasks: async () => [],
      listDriverShifts,
      availabilityTrackingDeps: {
        syncOnlineAvailableHeartbeat,
        stopHeartbeat,
      },
      resetDriverAppToOnboarding: vi.fn(),
      router: createRouter(),
      syncDriverLocationHeartbeat,
    });

    expect(result).toBe("synced");
    expect(listDriverShifts).toHaveBeenCalledTimes(1);
    expect(syncOnlineAvailableHeartbeat).toHaveBeenCalledTimes(1);
    expect(stopHeartbeat).not.toHaveBeenCalled();
    expect(syncDriverLocationHeartbeat).not.toHaveBeenCalledWith(null);
  });

  it("stops heartbeat when there is no active task and no active shift", async () => {
    const syncDriverLocationHeartbeat = vi.fn().mockResolvedValue(undefined);
    const syncOnlineAvailableHeartbeat = vi.fn();
    const stopHeartbeat = vi.fn().mockResolvedValue(undefined);

    const result = await syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => true,
      listDriverTasks: async () => [],
      listDriverShifts: async () => [{ status: "completed" }],
      availabilityTrackingDeps: {
        syncOnlineAvailableHeartbeat,
        stopHeartbeat,
      },
      resetDriverAppToOnboarding: vi.fn(),
      router: createRouter(),
      syncDriverLocationHeartbeat,
    });

    expect(result).toBe("synced");
    expect(stopHeartbeat).toHaveBeenCalledTimes(1);
    expect(syncOnlineAvailableHeartbeat).not.toHaveBeenCalled();
  });

  it("warns and preserves tracking state when listDriverShifts fails while provisioned", async () => {
    const lookupError = new Error("shift API timeout");
    const onWarning = vi.fn();
    const syncOnlineAvailableHeartbeat = vi.fn();
    const stopHeartbeat = vi.fn();
    const syncDriverLocationHeartbeat = vi.fn();

    const result = await syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => true,
      listDriverTasks: async () => [],
      listDriverShifts: async () => {
        throw lookupError;
      },
      availabilityTrackingDeps: {
        syncOnlineAvailableHeartbeat,
        stopHeartbeat,
      },
      onWarning,
      resetDriverAppToOnboarding: vi.fn(),
      router: createRouter(),
      syncDriverLocationHeartbeat,
    });

    expect(result).toBe("retry");
    expect(onWarning).toHaveBeenCalledWith(lookupError);
    expect(syncOnlineAvailableHeartbeat).not.toHaveBeenCalled();
    expect(stopHeartbeat).not.toHaveBeenCalled();
    expect(syncDriverLocationHeartbeat).not.toHaveBeenCalled();
  });

  it("returns retry and warns without stopping tracking when listDriverTasks fails while provisioned", async () => {
    const lookupError = new Error("Network request failed");
    const onWarning = vi.fn();
    const stopHeartbeat = vi.fn();
    const syncOnlineAvailableHeartbeat = vi.fn();
    const syncDriverLocationHeartbeat = vi.fn();

    const result = await syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => true,
      listDriverTasks: async () => {
        throw lookupError;
      },
      listDriverShifts: async () => [{ status: "active" }],
      availabilityTrackingDeps: {
        syncOnlineAvailableHeartbeat,
        stopHeartbeat,
      },
      onWarning,
      resetDriverAppToOnboarding: vi.fn(),
      router: createRouter(),
      syncDriverLocationHeartbeat,
    });

    expect(result).toBe("retry");
    expect(onWarning).toHaveBeenCalledWith(lookupError);
    expect(stopHeartbeat).not.toHaveBeenCalled();
    expect(syncOnlineAvailableHeartbeat).not.toHaveBeenCalled();
    expect(syncDriverLocationHeartbeat).not.toHaveBeenCalled();
  });

  it("returns retry on transient initializeDriverIdentity or heartbeat throw while provisioned", async () => {
    const initError = new Error("storage transient error");
    const onWarning = vi.fn();

    const initResult = await syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {
        throw initError;
      },
      isDriverIdentityProvisioned: () => true,
      listDriverTasks: async () => [],
      onWarning,
      resetDriverAppToOnboarding: vi.fn(),
      router: createRouter(),
      syncDriverLocationHeartbeat: vi.fn(),
    });

    expect(initResult).toBe("retry");
    expect(onWarning).toHaveBeenCalledWith(initError);

    const heartbeatError = new Error("location service busy");
    onWarning.mockClear();

    const heartbeatResult = await syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => true,
      listDriverTasks: async () => [
        { taskId: "task-1", driverId: "driver-1", status: "on_trip" },
      ],
      onWarning,
      resetDriverAppToOnboarding: vi.fn(),
      router: createRouter(),
      syncDriverLocationHeartbeat: async () => {
        throw heartbeatError;
      },
    });

    expect(heartbeatResult).toBe("retry");
    expect(onWarning).toHaveBeenCalledWith(heartbeatError);
  });

  it("returns synced without retry when cancelled before listDriverTasks failure settles", async () => {
    let cancelled = false;
    const onWarning = vi.fn();

    const result = await syncDriverIdentityBootstrap({
      cancelled: () => cancelled,
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => true,
      listDriverTasks: async () => {
        cancelled = true;
        throw new Error("Network request failed");
      },
      onWarning,
      resetDriverAppToOnboarding: vi.fn(),
      router: createRouter(),
      syncDriverLocationHeartbeat: vi.fn(),
    });

    expect(result).toBe("synced");
    expect(onWarning).not.toHaveBeenCalled();
  });

  it("returns routed without retry when provisioning clears during listDriverTasks failure", async () => {
    let provisioned = true;
    const resetDriverAppToOnboarding = vi.fn();
    const syncDriverLocationHeartbeat = vi.fn().mockResolvedValue(undefined);

    const result = await syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => "session revoked",
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => provisioned,
      listDriverTasks: async () => {
        provisioned = false;
        throw new Error("401 unauthorized");
      },
      resetDriverAppToOnboarding,
      router: createRouter(),
      syncDriverLocationHeartbeat,
    });

    expect(result).toBe("routed");
    expect(syncDriverLocationHeartbeat).toHaveBeenCalledWith(null);
    expect(resetDriverAppToOnboarding).toHaveBeenCalledTimes(1);
  });

  it("returns synced without retry when background permission is denied for online_available", async () => {
    const result = await syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => true,
      listDriverTasks: async () => [],
      listDriverShifts: async () => [{ status: "active" }],
      availabilityTrackingDeps: {
        syncOnlineAvailableHeartbeat: async () => ({
          status: "permission_denied",
          reason: "BACKGROUND_LOCATION_REQUIRED",
          message: "permission required",
          latestUpdate: null,
        }),
        stopHeartbeat: vi.fn(),
      },
      resetDriverAppToOnboarding: vi.fn(),
      router: createRouter(),
      syncDriverLocationHeartbeat: vi.fn(),
    });

    expect(result).toBe("synced");
  });

  it("returns synced without retry when off shift", async () => {
    const stopHeartbeat = vi.fn().mockResolvedValue(undefined);
    const result = await syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => true,
      listDriverTasks: async () => [],
      listDriverShifts: async () => [],
      availabilityTrackingDeps: {
        syncOnlineAvailableHeartbeat: vi.fn(),
        stopHeartbeat,
      },
      resetDriverAppToOnboarding: vi.fn(),
      router: createRouter(),
      syncDriverLocationHeartbeat: vi.fn(),
    });

    expect(result).toBe("synced");
    expect(stopHeartbeat).toHaveBeenCalledTimes(1);
  });

  it("stops tracking and routes to onboarding if listDriverShifts fails and clears provisioning", async () => {
    let provisioned = true;
    const syncDriverLocationHeartbeat = vi.fn().mockResolvedValue(undefined);
    const resetDriverAppToOnboarding = vi.fn();

    const result = await syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => "session revoked",
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => provisioned,
      listDriverTasks: async () => [],
      listDriverShifts: async () => {
        provisioned = false;
        throw new Error("401 unauthorized");
      },
      resetDriverAppToOnboarding,
      router: createRouter(),
      syncDriverLocationHeartbeat,
    });

    expect(result).toBe("routed");
    expect(syncDriverLocationHeartbeat).toHaveBeenCalledWith(null);
    expect(resetDriverAppToOnboarding).toHaveBeenCalledTimes(1);
  });

  it("does not query shifts when an active task owns tracking", async () => {
    const listDriverShifts = vi.fn();
    const syncDriverLocationHeartbeat = vi.fn().mockResolvedValue(undefined);

    const result = await syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => true,
      listDriverTasks: async () => [
        { taskId: "task-99", driverId: "driver-1", status: "on_trip" },
      ],
      listDriverShifts,
      resetDriverAppToOnboarding: vi.fn(),
      router: createRouter(),
      syncDriverLocationHeartbeat,
    });

    expect(result).toBe("synced");
    expect(listDriverShifts).not.toHaveBeenCalled();
    expect(syncDriverLocationHeartbeat).toHaveBeenCalledWith(
      {
        taskId: "task-99",
        driverId: "driver-1",
        vehicleId: null,
        status: "on_trip",
      },
      { requestPermissions: false },
    );
  });

  it("F2a: does not apply available tracking when a task starts while listDriverShifts is pending", async () => {
    let mutationEpoch = 1;
    let activeWorkState: "available" | "assigned" | null = "available";
    let activeTaskId: string | null = null;
    let markShiftsStarted!: () => void;
    const shiftsStarted = new Promise<void>((resolve) => {
      markShiftsStarted = resolve;
    });
    let resolveShifts!: (value: Array<{ status: string }>) => void;
    const listDriverShifts = vi.fn(() => {
      markShiftsStarted();
      return new Promise<Array<{ status: string }>>((resolve) => {
        resolveShifts = resolve;
      });
    });
    const syncOnlineAvailableHeartbeat = vi.fn();
    const stopHeartbeat = vi.fn();
    const syncDriverLocationHeartbeat = vi.fn().mockResolvedValue(undefined);

    const run = syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => true,
      listDriverTasks: async () => [],
      listDriverShifts,
      availabilityTrackingDeps: {
        getMutationEpoch: () => mutationEpoch,
        getActiveWorkState: () => activeWorkState,
        getActiveTaskId: () => activeTaskId,
        syncOnlineAvailableHeartbeat,
        stopHeartbeat,
      },
      resetDriverAppToOnboarding: vi.fn(),
      router: createRouter(),
      syncDriverLocationHeartbeat,
    });

    await shiftsStarted;

    mutationEpoch += 1;
    activeWorkState = "assigned";
    activeTaskId = "task-new-1";
    resolveShifts([{ status: "active" }]);

    const result = await run;
    expect(result).toBe("synced");
    expect(syncOnlineAvailableHeartbeat).not.toHaveBeenCalled();
    expect(stopHeartbeat).not.toHaveBeenCalled();
    expect(syncDriverLocationHeartbeat).not.toHaveBeenCalled();
  });

  it("F3b: stops heartbeat and routes to onboarding when provisioning clears while listDriverShifts is pending", async () => {
    let provisioned = true;
    let markShiftsStarted!: () => void;
    const shiftsStarted = new Promise<void>((resolve) => {
      markShiftsStarted = resolve;
    });
    let resolveShifts!: (value: Array<{ status: string }>) => void;
    const listDriverShifts = vi.fn(() => {
      markShiftsStarted();
      return new Promise<Array<{ status: string }>>((resolve) => {
        resolveShifts = resolve;
      });
    });
    const syncOnlineAvailableHeartbeat = vi.fn();
    const stopHeartbeat = vi.fn();
    const syncDriverLocationHeartbeat = vi.fn().mockResolvedValue(undefined);
    const resetDriverAppToOnboarding = vi.fn();

    const run = syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => provisioned,
      listDriverTasks: async () => [],
      listDriverShifts,
      availabilityTrackingDeps: {
        syncOnlineAvailableHeartbeat,
        stopHeartbeat,
      },
      resetDriverAppToOnboarding,
      router: createRouter(),
      syncDriverLocationHeartbeat,
    });

    await shiftsStarted;

    provisioned = false;
    resolveShifts([{ status: "active" }]);

    const result = await run;
    expect(result).toBe("routed");
    expect(syncOnlineAvailableHeartbeat).not.toHaveBeenCalled();
    expect(syncDriverLocationHeartbeat).toHaveBeenCalledWith(null);
    expect(resetDriverAppToOnboarding).toHaveBeenCalledTimes(1);
  });

  it("H1: keeps currently tracked active task regardless of list order and passes it to evaluateTrackingRecovery", async () => {
    for (const newerFirst of [true, false]) {
      const t1 = {
        taskId: "T1",
        driverId: "driver-1",
        vehicleId: "veh-1",
        status: "on_trip",
      };
      const t2 = {
        taskId: "T2",
        driverId: "driver-1",
        vehicleId: "veh-1",
        status: "accepted",
      };
      const evaluateTrackingRecovery = vi.fn().mockResolvedValue(null);
      const syncDriverLocationHeartbeat = vi.fn().mockResolvedValue(undefined);

      const result = await syncDriverIdentityBootstrap({
        getDriverIdentityIssue: () => null,
        initializeDriverIdentity: async () => {},
        isDriverIdentityProvisioned: () => true,
        listDriverTasks: async () => (newerFirst ? [t2, t1] : [t1, t2]),
        availabilityTrackingDeps: {
          getActiveWorkState: () => "on_trip",
          getActiveTaskId: () => "T1",
        },
        evaluateTrackingRecovery,
        resetDriverAppToOnboarding: vi.fn(),
        router: createRouter(),
        syncDriverLocationHeartbeat,
      });

      expect(result).toBe("synced");
      expect(evaluateTrackingRecovery).toHaveBeenCalledWith({
        activeAssignment: { taskId: "T1", driverId: "driver-1" },
      });
      expect(syncDriverLocationHeartbeat).toHaveBeenCalledWith(t1, {
        requestPermissions: false,
      });
    }
  });

  it("H1: prefers getTrackedOrPendingTaskId over committed getActiveTaskId", async () => {
    const t1 = {
      taskId: "T1",
      driverId: "driver-1",
      vehicleId: "veh-1",
      status: "on_trip",
    };
    const t2 = {
      taskId: "T2",
      driverId: "driver-1",
      vehicleId: "veh-1",
      status: "accepted",
    };
    const evaluateTrackingRecovery = vi.fn().mockResolvedValue(null);
    const syncDriverLocationHeartbeat = vi.fn().mockResolvedValue(undefined);

    const result = await syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => true,
      listDriverTasks: async () => [t2, t1],
      availabilityTrackingDeps: {
        getActiveWorkState: () => "assigned",
        getActiveTaskId: () => "T2",
        getTrackedOrPendingTaskId: () => "T1",
      },
      evaluateTrackingRecovery,
      resetDriverAppToOnboarding: vi.fn(),
      router: createRouter(),
      syncDriverLocationHeartbeat,
    });

    expect(result).toBe("synced");
    expect(evaluateTrackingRecovery).toHaveBeenCalledWith({
      activeAssignment: { taskId: "T1", driverId: "driver-1" },
    });
    expect(syncDriverLocationHeartbeat).toHaveBeenCalledWith(t1, {
      requestPermissions: false,
    });
  });

  it("H1: falls back to first active task when previously tracked task is no longer active", async () => {
    const t1Ended = {
      taskId: "T1",
      driverId: "driver-1",
      vehicleId: "veh-1",
      status: "completed",
    };
    const t2 = {
      taskId: "T2",
      driverId: "driver-1",
      vehicleId: "veh-1",
      status: "accepted",
    };
    const evaluateTrackingRecovery = vi.fn().mockResolvedValue(null);
    const syncDriverLocationHeartbeat = vi.fn().mockResolvedValue(undefined);

    const result = await syncDriverIdentityBootstrap({
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => true,
      listDriverTasks: async () => [t2, t1Ended],
      availabilityTrackingDeps: {
        getActiveWorkState: () => "on_trip",
        getActiveTaskId: () => "T1",
      },
      evaluateTrackingRecovery,
      resetDriverAppToOnboarding: vi.fn(),
      router: createRouter(),
      syncDriverLocationHeartbeat,
    });

    expect(result).toBe("synced");
    expect(evaluateTrackingRecovery).toHaveBeenCalledWith({
      activeAssignment: { taskId: "T2", driverId: "driver-1" },
    });
    expect(syncDriverLocationHeartbeat).toHaveBeenCalledWith(t2, {
      requestPermissions: false,
    });
  });

  it("exits without routing or querying tasks when cancelled during unprovisioned heartbeat stop", async () => {
    let cancelled = false;
    let provisioned = false;
    const resetDriverAppToOnboarding = vi.fn();
    const listDriverTasks = vi.fn();
    const syncDriverLocationHeartbeat = vi.fn(async () => {
      provisioned = true;
      cancelled = true;
    });

    const result = await syncDriverIdentityBootstrap({
      allowUnprovisionedRoute: () => false,
      cancelled: () => cancelled,
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => provisioned,
      listDriverTasks,
      resetDriverAppToOnboarding,
      router: createRouter(),
      syncDriverLocationHeartbeat,
    });

    expect(result).toBe("synced");
    expect(syncDriverLocationHeartbeat).toHaveBeenCalledWith(null);
    expect(resetDriverAppToOnboarding).not.toHaveBeenCalled();
    expect(listDriverTasks).not.toHaveBeenCalled();
  });

  it("F3: propagates requestPermissions=false by default for startup/foreground/periodic and forwards explicit true", async () => {
    const task = {
      taskId: "task-f3-bootstrap",
      driverId: "driver-1",
      vehicleId: "veh-1",
      status: "on_trip",
    };
    const syncDriverLocationHeartbeat = vi.fn().mockResolvedValue(undefined);

    for (const trigger of ["startup", "foreground", "periodic"] as const) {
      await syncDriverIdentityBootstrap({
        trigger,
        getDriverIdentityIssue: () => null,
        initializeDriverIdentity: async () => {},
        isDriverIdentityProvisioned: () => true,
        listDriverTasks: async () => [task],
        resetDriverAppToOnboarding: vi.fn(),
        router: createRouter(),
        syncDriverLocationHeartbeat,
      });
    }
    await syncDriverIdentityBootstrap({
      trigger: "startup",
      requestPermissions: true,
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity: async () => {},
      isDriverIdentityProvisioned: () => true,
      listDriverTasks: async () => [task],
      resetDriverAppToOnboarding: vi.fn(),
      router: createRouter(),
      syncDriverLocationHeartbeat,
    });

    expect(syncDriverLocationHeartbeat.mock.calls).toEqual([
      [task, { requestPermissions: false }],
      [task, { requestPermissions: false }],
      [task, { requestPermissions: false }],
      [task, { requestPermissions: true }],
    ]);
  });

  it("P1-3: returns synced (no retry) when location settings dialog is unsatisfied or cancelled", async () => {
    const task = {
      taskId: "task-settings-cancel",
      driverId: "driver-1",
      vehicleId: "veh-1",
      status: "on_trip",
    };
    const onWarning = vi.fn();

    for (const error of [
      Object.assign(new Error("Location settings error"), {
        code: "ERR_LOCATION_SETTINGS_UNSATISFIED",
      }),
      Object.assign(new Error("Cancelled"), {
        code: "ERR_LOCATION_CANCELLED",
      }),
      new Error("Location request failed due to unsatisfied device settings"),
      new Error("Location request has been cancelled"),
    ]) {
      const result = await syncDriverIdentityBootstrap({
        trigger: "foreground",
        getDriverIdentityIssue: () => null,
        initializeDriverIdentity: async () => {},
        isDriverIdentityProvisioned: () => true,
        listDriverTasks: async () => [task],
        onWarning,
        resetDriverAppToOnboarding: vi.fn(),
        router: createRouter(),
        syncDriverLocationHeartbeat: async () => {
          throw error;
        },
      });
      expect(result).toBe("synced");
    }
    expect(onWarning).toHaveBeenCalledTimes(4);
  });
});
