import { describe, expect, it, vi } from "vitest";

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
    expect(syncDriverLocationHeartbeat).toHaveBeenCalledWith({
      taskId: "task-001",
      driverId: "driver-001",
      vehicleId: null,
      status: "on_trip",
    });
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

  expect(syncDriverLocationHeartbeat).toHaveBeenCalledWith({
    taskId: "active-context-task",
    driverId: "driver-context",
    vehicleId: "active-context-vehicle",
    status: "accepted",
  });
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
  expect(syncDriverLocationHeartbeat).toHaveBeenCalledWith({
    taskId: "restored-context-task",
    driverId: "driver-context",
    vehicleId: "restored-context-vehicle",
    status: "on_trip",
  });
});
