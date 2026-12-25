import type { DriverOnboardingRouter } from "@/lib/driver-identity-routing";
import {
  readActiveDriverHeartbeatSnapshotSync,
  syncDriverAvailabilityTrackingFromShifts,
  type DriverAvailabilityTrackingDeps,
  type DriverShiftStatusLike,
} from "@/lib/driver-availability-tracking";

type DriverTaskLike = {
  taskId: string;
  driverId: string;
  vehicleId?: string | null;
  status: string;
};

type DriverHeartbeatAssignment = {
  taskId: string;
  driverId: string;
  vehicleId?: string | null;
  status: string;
} | null;

type DriverIdentityBootstrapDeps = {
  /**
   * Whether the open screen may stay without a sign-in. As a function it is
   * asked at the moment of routing: the router does not know yet which screen
   * a link opened while the first effects of the root layout run.
   */
  allowUnprovisionedRoute?: boolean | (() => boolean);
  cancelled?: () => boolean;
  getDriverIdentityIssue: () => string | null;
  initializeDriverIdentity: () => Promise<void>;
  isDriverIdentityProvisioned: () => boolean;
  listDriverTasks: () => Promise<DriverTaskLike[]>;
  listDriverShifts?: () => Promise<readonly DriverShiftStatusLike[]>;
  availabilityTrackingDeps?: DriverAvailabilityTrackingDeps;
  onWarning?: (error: unknown) => void;
  resetDriverAppToOnboarding: (router: DriverOnboardingRouter) => void;
  router: DriverOnboardingRouter;
  syncDriverLocationHeartbeat: (
    assignment: DriverHeartbeatAssignment,
  ) => Promise<unknown>;
  /**
   * Restart-recovery hook (MOB-APP-004). Runs after the active task is resolved
   * but before tracking resumes, so any tracking gap is detected against the
   * persisted marker before fresh fixes re-baseline it.
   */
  evaluateTrackingRecovery?: (input: {
    activeAssignment: { taskId: string; driverId: string } | null;
  }) => Promise<unknown>;
};

const ACTIVE_HEARTBEAT_TASK_STATUSES = new Set([
  "accepted",
  "enroute_pickup",
  "arrived_pickup",
  "on_trip",
  "proof_pending",
]);

function selectBootstrapActiveTask(
  tasks: readonly DriverTaskLike[],
  availabilityTrackingDeps?: DriverAvailabilityTrackingDeps,
): DriverTaskLike | null {
  const activeTasks = tasks.filter((task) =>
    ACTIVE_HEARTBEAT_TASK_STATUSES.has(task.status),
  );
  if (activeTasks.length === 0) {
    return null;
  }
  const currentTrackedTaskId = readActiveDriverHeartbeatSnapshotSync(
    availabilityTrackingDeps,
  ).trackedOrPendingTaskId;
  if (currentTrackedTaskId) {
    const matchingTask = activeTasks.find(
      (task) => task.taskId === currentTrackedTaskId,
    );
    if (matchingTask) {
      return matchingTask;
    }
  }
  return activeTasks[0] ?? null;
}

export async function syncDriverIdentityBootstrap(
  deps: DriverIdentityBootstrapDeps,
): Promise<"synced" | "routed"> {
  const handleUnprovisionedIdentity = async (): Promise<
    "continue" | "hold" | "routed"
  > => {
    if (deps.cancelled?.() || deps.isDriverIdentityProvisioned()) {
      return "continue";
    }

    await deps.syncDriverLocationHeartbeat(null);

    // An activation link can finish signing in during the call above.
    if (deps.isDriverIdentityProvisioned()) {
      return "continue";
    }

    const allowUnprovisionedRoute =
      typeof deps.allowUnprovisionedRoute === "function"
        ? deps.allowUnprovisionedRoute()
        : deps.allowUnprovisionedRoute;
    if (allowUnprovisionedRoute) {
      return "hold";
    }

    deps.resetDriverAppToOnboarding(deps.router);
    return "routed";
  };

  try {
    await deps.initializeDriverIdentity();

    const unprovisionedIdentityResult = await handleUnprovisionedIdentity();
    if (unprovisionedIdentityResult === "routed") {
      return "routed";
    }
    if (unprovisionedIdentityResult === "hold") {
      return "synced";
    }

    const initialMutationEpoch = deps.listDriverShifts
      ? readActiveDriverHeartbeatSnapshotSync(deps.availabilityTrackingDeps)
          .mutationEpoch
      : null;

    const tasks = await deps.listDriverTasks();
    if (deps.cancelled?.()) {
      return "synced";
    }
    if (!deps.isDriverIdentityProvisioned()) {
      const identityResult = await handleUnprovisionedIdentity();
      return identityResult === "routed" ? "routed" : "synced";
    }

    const activeTask = selectBootstrapActiveTask(
      tasks,
      deps.availabilityTrackingDeps,
    );

    await deps.evaluateTrackingRecovery?.({
      activeAssignment: activeTask
        ? { taskId: activeTask.taskId, driverId: activeTask.driverId }
        : null,
    });
    if (deps.cancelled?.()) {
      return "synced";
    }
    if (!deps.isDriverIdentityProvisioned()) {
      const identityResult = await handleUnprovisionedIdentity();
      return identityResult === "routed" ? "routed" : "synced";
    }

    if (activeTask) {
      const taskToSync =
        selectBootstrapActiveTask(tasks, deps.availabilityTrackingDeps) ??
        activeTask;
      await deps.syncDriverLocationHeartbeat({
        taskId: taskToSync.taskId,
        driverId: taskToSync.driverId,
        vehicleId: taskToSync.vehicleId ?? null,
        status: taskToSync.status,
      });
      return "synced";
    }

    if (deps.listDriverShifts) {
      let shiftLookupFailed = false;
      let shiftLookupError: unknown = null;
      const shiftSyncResult = await syncDriverAvailabilityTrackingFromShifts({
        listShifts: deps.listDriverShifts,
        allowTransitionFromTask: true,
        expectedMutationEpoch: initialMutationEpoch,
        isProvisioned: deps.isDriverIdentityProvisioned,
        cancelled: deps.cancelled,
        deps: deps.availabilityTrackingDeps,
        onShiftLookupError: (error) => {
          shiftLookupFailed = true;
          shiftLookupError = error;
        },
      });

      if (shiftSyncResult.outcome === "unprovisioned") {
        const unprovisionedIdentityResult = await handleUnprovisionedIdentity();
        return unprovisionedIdentityResult === "routed" ? "routed" : "synced";
      }

      if (shiftLookupFailed) {
        const unprovisionedIdentityResult = await handleUnprovisionedIdentity();
        if (unprovisionedIdentityResult === "routed") {
          return "routed";
        }
        if (unprovisionedIdentityResult === "hold") {
          return "synced";
        }

        deps.onWarning?.(shiftLookupError);
      }
      return "synced";
    }

    await deps.syncDriverLocationHeartbeat(null);
    return "synced";
  } catch (error) {
    const unprovisionedIdentityResult = await handleUnprovisionedIdentity();
    if (unprovisionedIdentityResult === "routed") {
      return "routed";
    }
    if (unprovisionedIdentityResult === "hold") {
      return "synced";
    }

    deps.onWarning?.(error);
    return "synced";
  }
}
