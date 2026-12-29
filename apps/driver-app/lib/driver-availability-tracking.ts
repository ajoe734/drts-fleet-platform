import * as driverApiClient from "@/lib/api-client";
import * as driverLocationHeartbeat from "@/lib/driver-location-heartbeat";
import type {
  EnvelopeWorkState,
  HeartbeatSyncResult,
} from "@/lib/driver-location-heartbeat";

export const ACTIVE_TRACKED_TASK_STATUSES = new Set([
  "accepted",
  "enroute_pickup",
  "arrived_pickup",
  "on_trip",
  "proof_pending",
]);

export type DriverShiftStatusLike = {
  status: string;
};

export type DriverTrackingTrigger =
  | "startup"
  | "foreground"
  | "periodic"
  | "trip_end"
  | "clock_in"
  | "clock_out"
  | "shift_refresh";

export type DriverTrackingTaskLike = {
  taskId: string;
  driverId: string;
  vehicleId?: string | null;
  status: string;
};

export type DriverHeartbeatSnapshot = {
  workState: EnvelopeWorkState | null;
  trackedOrPendingWorkState: EnvelopeWorkState | null;
  taskId: string | null;
  trackedOrPendingTaskId: string | null;
  mutationEpoch: number | null;
  availabilityEpoch: number;
};

export type DriverTrackingObservationBaseline = {
  decisionSeq: number;
  snapshot: DriverHeartbeatSnapshot;
};

export type DriverTrackingObservationResult = {
  trackedTaskEnded: boolean;
  confirmedEndedCleared: boolean;
};

export type DriverAvailabilityTrackingDeps = {
  getActiveWorkState?: () => EnvelopeWorkState | null;
  getTrackedOrPendingWorkState?: () => EnvelopeWorkState | null;
  getActiveTaskId?: () => string | null;
  getTrackedOrPendingTaskId?: () => string | null;
  getMutationEpoch?: () => number;
  stopHeartbeat?: () => Promise<void>;
  syncOnlineAvailableHeartbeat?: (options?: {
    requestPermissions?: boolean;
  }) => Promise<HeartbeatSyncResult>;
  syncTaskHeartbeat?: (
    assignment: DriverTrackingTaskLike | null,
    options?: { requestPermissions?: boolean },
  ) => Promise<HeartbeatSyncResult | unknown>;
};

export type ReconcileDriverTrackingOptions = {
  trigger: DriverTrackingTrigger;
  isProvisioned?: () => boolean;
  cancelled?: () => boolean;
  listTasks?: () => Promise<readonly DriverTrackingTaskLike[]>;
  listShifts?: () => Promise<readonly DriverShiftStatusLike[]>;
  /**
   * Explicit shift outcome when already known authoritatively by the caller
   * (e.g. `clock_in` returns the active shift, `clock_out` sets null, or
   * `shift_refresh` passes the fetched active shift). Omit (`undefined`) when
   * `reconcileDriverTracking` should query `listShifts`.
   */
  knownShift?: DriverShiftStatusLike | null;
  /**
   * Set only on an authoritative trip completion / cancellation event where
   * the backend just confirmed this task ended, even if a subsequent task list
   * read momentarily lags behind.
   */
  confirmedEndedTaskId?: string | null;
  /**
   * Used only by thin compatibility calls where `listTasks` is omitted and the
   * caller already knows no active task owns tracking.
   */
  allowTransitionFromTask?: boolean;
  /**
   * Controls whether `online_available` and active-task tracking startup may
   * display an OS permission prompt. Defaults to `true` only for `"clock_in"`
   * and `"shift_refresh"`; automatic checks (`"startup"`, `"foreground"`,
   * `"periodic"`, `"trip_end"`, `"clock_out"`) default to `false` (read-only).
   * Pass `false` explicitly for background retries so Android's dialog
   * pause/resume cannot loop.
   */
  requestPermissions?: boolean;
  expectedMutationEpoch?: number | null;
  expectedAvailabilityEpoch?: number | null;
  evaluateTrackingRecovery?: (input: {
    activeAssignment: { taskId: string; driverId: string } | null;
  }) => Promise<unknown>;
  onInitialTrackingSettled?: (result: HeartbeatSyncResult | null) => void;
  onTaskLookupError?: (error: unknown) => void | Promise<void>;
  onShiftLookupError?: (error: unknown) => void | Promise<void>;
  bestEffort?: boolean;
  deps?: DriverAvailabilityTrackingDeps;
};

export type ReconcileDriverTrackingOutcome =
  | "stopped_unprovisioned"
  | "synced_task"
  | "preserved_active_task"
  | "preserved_on_task_error"
  | "synced_available"
  | "stopped_off_shift"
  | "preserved_on_shift_error"
  | "preserved_on_concurrent_change"
  | "discarded_stale"
  | "cancelled";

export type ReconcileDriverTrackingResult = {
  outcome: ReconcileDriverTrackingOutcome;
  targetWorkState: EnvelopeWorkState | null;
  targetTaskId: string | null;
  shouldRetry: boolean;
  activeShift: DriverShiftStatusLike | null;
  trackingResult: HeartbeatSyncResult | null;
};

export type SyncDriverAvailabilityTrackingOptions = {
  allowTransitionFromTask?: boolean;
  expectedEndedTaskId?: string | null;
  expectedMutationEpoch?: number | null;
  expectedAvailabilityEpoch?: number | null;
  isProvisioned?: () => boolean;
  bestEffort?: boolean;
  deps?: DriverAvailabilityTrackingDeps;
};

type HeartbeatModuleLike = {
  getActiveDriverHeartbeatWorkState?: () => EnvelopeWorkState | null;
  getTrackedOrPendingDriverHeartbeatWorkState?: () => EnvelopeWorkState | null;
  getActiveDriverHeartbeatTaskId?: () => string | null;
  getTrackedOrPendingDriverHeartbeatTaskId?: () => string | null;
  getDriverHeartbeatMutationEpoch?: () => number;
  stopDriverLocationHeartbeat?: () => Promise<void>;
  syncDriverOnlineAvailableHeartbeat?: (options?: {
    requestPermissions?: boolean;
  }) => Promise<HeartbeatSyncResult>;
  syncDriverLocationHeartbeat?: (
    assignment: DriverTrackingTaskLike | null,
    options?: { requestPermissions?: boolean },
  ) => Promise<HeartbeatSyncResult | unknown>;
};

type ConfirmedEndedTaskEntry = {
  endedAtDecisionSeq: number;
  observedMutationEpoch: number | null;
};

export class MissingDriverLocationDependencyError extends Error {
  constructor(exportName: string) {
    super(
      `Missing required driver-location-heartbeat dependency: ${exportName}`,
    );
    this.name = "MissingDriverLocationDependencyError";
  }
}

let availabilityStateEpoch = 0;
let trackingDecisionSeq = 0;
const confirmedEndedTasks = new Map<string, ConfirmedEndedTaskEntry>();

export function getDriverAvailabilityStateEpoch(): number {
  return availabilityStateEpoch;
}

export function resetDriverTrackingDecisionState(): void {
  availabilityStateEpoch += 1;
  confirmedEndedTasks.clear();
}

let availabilityEpochSubscribed = false;

function ensureAvailabilityCacheClearRegistration(): void {
  try {
    if (
      !availabilityEpochSubscribed &&
      typeof driverApiClient.subscribeDriverSessionEpoch === "function"
    ) {
      driverApiClient.subscribeDriverSessionEpoch(() => {
        resetDriverTrackingDecisionState();
      });
      availabilityEpochSubscribed = true;
    }
  } catch {
    // Partial test mocks of @/lib/api-client may omit subscribeDriverSessionEpoch.
  }
  try {
    if (typeof driverApiClient.registerProtectedCacheClearHandler === "function") {
      driverApiClient.registerProtectedCacheClearHandler(() => {
        if (
          availabilityEpochSubscribed &&
          typeof driverApiClient.isDriverIdentityProvisioned === "function" &&
          driverApiClient.isDriverIdentityProvisioned()
        ) {
          return;
        }
        resetDriverTrackingDecisionState();
      });
    }
  } catch {
    // Partial test mocks of @/lib/api-client may omit registerProtectedCacheClearHandler.
  }
}

ensureAvailabilityCacheClearRegistration();

function readOptionalFn<K extends keyof HeartbeatModuleLike>(
  adapter: HeartbeatModuleLike | null,
  key: K,
): HeartbeatModuleLike[K] | undefined {
  if (!adapter) {
    return undefined;
  }
  try {
    const value = adapter[key];
    return typeof value === "function" ? value : undefined;
  } catch {
    return undefined;
  }
}

function resolveFromAdapter(
  adapter: HeartbeatModuleLike | null,
  deps: DriverAvailabilityTrackingDeps,
): DriverAvailabilityTrackingDeps {
  return {
    getActiveWorkState:
      deps.getActiveWorkState ??
      readOptionalFn(adapter, "getActiveDriverHeartbeatWorkState"),
    getTrackedOrPendingWorkState:
      deps.getTrackedOrPendingWorkState ??
      (deps.getActiveWorkState !== undefined
        ? deps.getActiveWorkState
        : readOptionalFn(
            adapter,
            "getTrackedOrPendingDriverHeartbeatWorkState",
          )),
    getActiveTaskId:
      deps.getActiveTaskId ??
      readOptionalFn(adapter, "getActiveDriverHeartbeatTaskId"),
    getTrackedOrPendingTaskId:
      deps.getTrackedOrPendingTaskId ??
      (deps.getActiveTaskId !== undefined
        ? deps.getActiveTaskId
        : readOptionalFn(adapter, "getTrackedOrPendingDriverHeartbeatTaskId")),
    getMutationEpoch:
      deps.getMutationEpoch ??
      readOptionalFn(adapter, "getDriverHeartbeatMutationEpoch"),
    stopHeartbeat:
      deps.stopHeartbeat ??
      readOptionalFn(adapter, "stopDriverLocationHeartbeat"),
    syncOnlineAvailableHeartbeat:
      deps.syncOnlineAvailableHeartbeat ??
      readOptionalFn(adapter, "syncDriverOnlineAvailableHeartbeat"),
    syncTaskHeartbeat:
      deps.syncTaskHeartbeat ??
      readOptionalFn(adapter, "syncDriverLocationHeartbeat"),
  };
}

function hasInjectedTransportDeps(
  deps: DriverAvailabilityTrackingDeps = {},
): boolean {
  return (
    deps.stopHeartbeat !== undefined ||
    deps.syncOnlineAvailableHeartbeat !== undefined
  );
}

function requireTransportFn<
  K extends
    | "stopHeartbeat"
    | "syncOnlineAvailableHeartbeat"
    | "syncTaskHeartbeat",
>(
  resolved: DriverAvailabilityTrackingDeps,
  key: K,
  exportName: string,
): NonNullable<DriverAvailabilityTrackingDeps[K]> {
  const fn = resolved[key];
  if (typeof fn !== "function") {
    throw new MissingDriverLocationDependencyError(exportName);
  }
  return fn as NonNullable<DriverAvailabilityTrackingDeps[K]>;
}

function resolveAvailabilityDeps(
  deps: DriverAvailabilityTrackingDeps = {},
): DriverAvailabilityTrackingDeps {
  if (hasInjectedTransportDeps(deps)) {
    return deps;
  }
  return resolveFromAdapter(
    driverLocationHeartbeat as HeartbeatModuleLike,
    deps,
  );
}

function readSnapshotFromDeps(
  resolved: DriverAvailabilityTrackingDeps,
): DriverHeartbeatSnapshot {
  const workState = resolved.getActiveWorkState?.() ?? null;
  const trackedOrPendingWorkState = resolved.getTrackedOrPendingWorkState
    ? resolved.getTrackedOrPendingWorkState()
    : workState;
  const activeTaskId = resolved.getActiveTaskId?.() ?? null;
  const trackedOrPendingTaskId = resolved.getTrackedOrPendingTaskId
    ? resolved.getTrackedOrPendingTaskId()
    : activeTaskId;
  return {
    workState,
    trackedOrPendingWorkState,
    taskId: activeTaskId,
    trackedOrPendingTaskId,
    mutationEpoch: resolved.getMutationEpoch?.() ?? null,
    availabilityEpoch: availabilityStateEpoch,
  };
}

export function readActiveDriverHeartbeatSnapshotSync(
  deps: DriverAvailabilityTrackingDeps = {},
): DriverHeartbeatSnapshot {
  return readSnapshotFromDeps(resolveAvailabilityDeps(deps));
}

export async function readActiveDriverHeartbeatSnapshot(
  deps?: DriverAvailabilityTrackingDeps,
): Promise<DriverHeartbeatSnapshot> {
  return readSnapshotFromDeps(resolveAvailabilityDeps(deps));
}

export function findActiveDriverShift<T extends DriverShiftStatusLike>(
  shifts: readonly T[],
): T | null {
  return shifts.find((shift) => shift.status === "active") ?? null;
}

function mapTaskStatusToWorkState(status: string): EnvelopeWorkState {
  switch (status) {
    case "accepted":
      return "assigned";
    case "enroute_pickup":
      return "enroute";
    case "arrived_pickup":
      return "arrived";
    case "on_trip":
    case "proof_pending":
      return "on_trip";
    default:
      return "on_trip";
  }
}

function isHeartbeatSyncResult(value: unknown): value is HeartbeatSyncResult {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    candidate.status === "idle" ||
    candidate.status === "active" ||
    candidate.status === "permission_denied" ||
    candidate.status === "error"
  );
}

function hasMatchingConfirmedEndedTask(
  taskId: string | null,
  currentMutationEpoch: number | null,
): boolean {
  if (!taskId) {
    return false;
  }
  const entry = confirmedEndedTasks.get(taskId);
  if (!entry) {
    return false;
  }
  return (
    entry.observedMutationEpoch === null ||
    currentMutationEpoch === null ||
    entry.observedMutationEpoch === currentMutationEpoch
  );
}

function recordConfirmedEndedTask(
  taskId: string,
  observedMutationEpoch: number | null,
): void {
  confirmedEndedTasks.delete(taskId);
  confirmedEndedTasks.set(taskId, {
    endedAtDecisionSeq: ++trackingDecisionSeq,
    observedMutationEpoch,
  });
  if (confirmedEndedTasks.size > 64) {
    const oldestKey = confirmedEndedTasks.keys().next().value;
    if (oldestKey !== undefined) {
      confirmedEndedTasks.delete(oldestKey);
    }
  }
}

function selectPreferredActiveTask(
  activeTasks: readonly DriverTrackingTaskLike[],
  resolvedDeps: DriverAvailabilityTrackingDeps,
): DriverTrackingTaskLike | null {
  if (activeTasks.length === 0) {
    return null;
  }
  const currentTrackedTaskId =
    readSnapshotFromDeps(resolvedDeps).trackedOrPendingTaskId;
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

export function readDriverTrackingObservationBaseline(
  deps: DriverAvailabilityTrackingDeps = {},
): DriverTrackingObservationBaseline {
  return {
    decisionSeq: trackingDecisionSeq,
    snapshot: readActiveDriverHeartbeatSnapshotSync(deps),
  };
}

export function observeDriverTaskListForTracking(
  tasks: readonly DriverTrackingTaskLike[],
  baseline: DriverTrackingObservationBaseline,
  options?: {
    confirmedEndedTaskId?: string | null;
    deps?: DriverAvailabilityTrackingDeps;
  },
): DriverTrackingObservationResult {
  const deps = options?.deps ?? {};
  const confirmedEndedTaskId = options?.confirmedEndedTaskId ?? null;
  let confirmedEndedCleared = false;
  let trackedTaskEnded = false;

  for (const [taskId, entry] of Array.from(confirmedEndedTasks.entries())) {
    if (
      taskId !== confirmedEndedTaskId &&
      baseline.decisionSeq >= entry.endedAtDecisionSeq &&
      tasks.some(
        (task) =>
          task.taskId === taskId &&
          ACTIVE_TRACKED_TASK_STATUSES.has(task.status),
      )
    ) {
      confirmedEndedTasks.delete(taskId);
      confirmedEndedCleared = true;
    }
  }

  const afterSnapshot = readSnapshotFromDeps(resolveAvailabilityDeps(deps));
  const trackedBefore = baseline.snapshot.trackedOrPendingTaskId;
  const heartbeatUnchangedDuringList =
    trackedBefore !== null &&
    afterSnapshot.trackedOrPendingTaskId === trackedBefore &&
    (baseline.snapshot.mutationEpoch === null ||
      afterSnapshot.mutationEpoch === null ||
      baseline.snapshot.mutationEpoch === afterSnapshot.mutationEpoch);

  if (heartbeatUnchangedDuringList) {
    const stillActive =
      trackedBefore !== confirmedEndedTaskId &&
      tasks.some(
        (task) =>
          task.taskId === trackedBefore &&
          ACTIVE_TRACKED_TASK_STATUSES.has(task.status),
      );
    if (!stillActive) {
      const existing = confirmedEndedTasks.get(trackedBefore);
      if (
        !existing ||
        existing.observedMutationEpoch !== afterSnapshot.mutationEpoch
      ) {
        recordConfirmedEndedTask(trackedBefore, afterSnapshot.mutationEpoch);
      }
      trackedTaskEnded = true;
    }
  }

  return { trackedTaskEnded, confirmedEndedCleared };
}

/**
 * Single unified tracking decision function used by all six triggers:
 * startup, foreground, periodic, trip_end, clock_in, and clock_out
 * (plus shift_refresh and the thin `syncDriverAvailabilityTracking` shim).
 *
 * Fixed decision order:
 * 1. Signed-out / unprovisioned / invalid device binding -> stop immediately.
 * 2. Active tasks (minus confirmed-ended tasks) -> track the active task
 *    (preserving the currently tracked/pending task if still active).
 * 3. Task list lookup failure -> if shift is known and no live task owns
 *    tracking, apply the known shift immediately (stop when off-shift; start
 *    `available` when on-shift unless already `available` on `shift_refresh`),
 *    keeping `shouldRetry: true`; otherwise preserve current tracking state
 *    and ended markers with `shouldRetry: true`.
 * 4. Confirmed no active task -> apply shift status: active -> `available`,
 *    none -> stop, lookup failure -> preserve current state and retry.
 */
export async function reconcileDriverTracking(
  options: ReconcileDriverTrackingOptions,
): Promise<ReconcileDriverTrackingResult> {
  const {
    trigger,
    isProvisioned,
    cancelled,
    listTasks,
    listShifts,
    knownShift,
    confirmedEndedTaskId = null,
    allowTransitionFromTask = false,
    expectedAvailabilityEpoch = null,
    evaluateTrackingRecovery,
    onInitialTrackingSettled,
    onTaskLookupError,
    onShiftLookupError,
    bestEffort = false,
    deps = {},
  } = options;
  let expectedMutationEpoch = options.expectedMutationEpoch ?? null;
  // Only explicit shift actions/loads may show a permission screen; automatic
  // checks and background retries only read permission status so Android's
  // AppState pause/resume on dialog dismissal cannot loop.
  const mayRequestPermissions =
    options.requestPermissions ??
    (trigger === "clock_in" || trigger === "shift_refresh");

  const isShiftAction = trigger === "clock_in" || trigger === "clock_out";
  if (isShiftAction) {
    availabilityStateEpoch += 1;
  }
  const myAvailabilityEpoch =
    expectedAvailabilityEpoch ?? availabilityStateEpoch;

  const run = async (): Promise<ReconcileDriverTrackingResult> => {
    const resolvedDeps = resolveAvailabilityDeps(deps);
    const useSharedEndedState = !hasInjectedTransportDeps(deps);

    const stopForUnprovisioned =
      async (): Promise<ReconcileDriverTrackingResult> => {
        if (useSharedEndedState) {
          confirmedEndedTasks.clear();
        }
        await requireTransportFn(
          resolvedDeps,
          "stopHeartbeat",
          "stopDriverLocationHeartbeat",
        )();
        return {
          outcome: "stopped_unprovisioned",
          targetWorkState: null,
          targetTaskId: null,
          shouldRetry: false,
          activeShift: null,
          trackingResult: null,
        };
      };

    const discardedStale = (): ReconcileDriverTrackingResult => ({
      outcome: "discarded_stale",
      targetWorkState: null,
      targetTaskId: null,
      shouldRetry: false,
      activeShift: null,
      trackingResult: null,
    });

    const cancelledResult = (): ReconcileDriverTrackingResult => ({
      outcome: "cancelled",
      targetWorkState: null,
      targetTaskId: null,
      shouldRetry: false,
      activeShift: null,
      trackingResult: null,
    });

    const concurrentChangeResult = (): ReconcileDriverTrackingResult => {
      const snap = readSnapshotFromDeps(resolvedDeps);
      return {
        outcome: "preserved_on_concurrent_change",
        targetWorkState: snap.workState,
        targetTaskId: snap.trackedOrPendingTaskId,
        shouldRetry: false,
        activeShift: null,
        trackingResult: null,
      };
    };

    if (!isShiftAction && availabilityStateEpoch !== myAvailabilityEpoch) {
      return discardedStale();
    }

    // Order 1: Signed-out / device binding revoked -> always stop immediately.
    if (isProvisioned && !isProvisioned()) {
      return stopForUnprovisioned();
    }

    if (cancelled?.()) {
      return cancelledResult();
    }

    const initialSnapshot = readSnapshotFromDeps(resolvedDeps);
    const initialMutationEpoch =
      expectedMutationEpoch ?? initialSnapshot.mutationEpoch;

    if (useSharedEndedState && confirmedEndedTaskId != null) {
      recordConfirmedEndedTask(
        confirmedEndedTaskId,
        initialSnapshot.mutationEpoch,
      );
    }

    // A known shift answer does not have to wait for the task list unless a task
    // that may still be in progress owns tracking.
    const noLiveTaskTracked = () => {
      const snap = readSnapshotFromDeps(resolvedDeps);
      return (
        ((snap.trackedOrPendingWorkState === null ||
          snap.trackedOrPendingWorkState === "available") &&
          snap.trackedOrPendingTaskId === null) ||
        (useSharedEndedState &&
          hasMatchingConfirmedEndedTask(
            snap.trackedOrPendingTaskId,
            snap.mutationEpoch,
          ))
      );
    };
    const mutationEpochMatches = () => {
      const { mutationEpoch } = readSnapshotFromDeps(resolvedDeps);
      return (
        expectedMutationEpoch === null ||
        mutationEpoch === null ||
        mutationEpoch === expectedMutationEpoch
      );
    };
    let stoppedBeforeTaskList = false;
    let startedAvailableBeforeTaskList = false;
    let preTaskListTrackingResult: HeartbeatSyncResult | null = null;
    if (
      listTasks &&
      knownShift === null &&
      initialSnapshot.trackedOrPendingWorkState !== null &&
      noLiveTaskTracked() &&
      mutationEpochMatches()
    ) {
      const stopping = requireTransportFn(
        resolvedDeps,
        "stopHeartbeat",
        "stopDriverLocationHeartbeat",
      )();
      stoppedBeforeTaskList = true;
      if (expectedMutationEpoch !== null) {
        expectedMutationEpoch =
          readSnapshotFromDeps(resolvedDeps).mutationEpoch;
      }
      await stopping;
      if (availabilityStateEpoch !== myAvailabilityEpoch) {
        return discardedStale();
      }
    }
    if (
      listTasks &&
      knownShift &&
      trigger === "clock_in" &&
      noLiveTaskTracked() &&
      mutationEpochMatches()
    ) {
      const starting = requireTransportFn(
        resolvedDeps,
        "syncOnlineAvailableHeartbeat",
        "syncDriverOnlineAvailableHeartbeat",
      )({ requestPermissions: mayRequestPermissions });
      startedAvailableBeforeTaskList = true;
      if (expectedMutationEpoch !== null) {
        expectedMutationEpoch =
          readSnapshotFromDeps(resolvedDeps).mutationEpoch;
      }
      preTaskListTrackingResult = (await starting) ?? null;
      if (isProvisioned && !isProvisioned()) {
        return stopForUnprovisioned();
      }
      if (availabilityStateEpoch !== myAvailabilityEpoch) {
        return discardedStale();
      }
      if (cancelled?.()) {
        return cancelledResult();
      }
    }
    if (listTasks) {
      onInitialTrackingSettled?.(preTaskListTrackingResult);
    }

    let taskBaselineSnapshot = initialSnapshot;

    // Order 2 & 3: Task list check.
    if (listTasks) {
      const baseline: DriverTrackingObservationBaseline = {
        decisionSeq: trackingDecisionSeq,
        snapshot: readSnapshotFromDeps(resolvedDeps),
      };
      taskBaselineSnapshot = baseline.snapshot;

      let tasks: readonly DriverTrackingTaskLike[];
      try {
        tasks = await listTasks();
      } catch (error) {
        if (isProvisioned && !isProvisioned()) {
          return stopForUnprovisioned();
        }
        if (cancelled?.()) {
          return cancelledResult();
        }
        if (availabilityStateEpoch !== myAvailabilityEpoch) {
          return discardedStale();
        }
        await onTaskLookupError?.(error);
        if (knownShift && noLiveTaskTracked() && mutationEpochMatches()) {
          if (startedAvailableBeforeTaskList) {
            return {
              outcome: "synced_available",
              targetWorkState:
                preTaskListTrackingResult?.status === "permission_denied"
                  ? null
                  : "available",
              targetTaskId: null,
              shouldRetry: true,
              activeShift: knownShift,
              trackingResult: preTaskListTrackingResult,
            };
          }
          const currentSnap = readSnapshotFromDeps(resolvedDeps);
          if (
            trigger !== "shift_refresh" ||
            currentSnap.trackedOrPendingWorkState !== "available"
          ) {
            const trackingResult =
              (await requireTransportFn(
                resolvedDeps,
                "syncOnlineAvailableHeartbeat",
                "syncDriverOnlineAvailableHeartbeat",
              )({ requestPermissions: mayRequestPermissions })) ?? null;
            return {
              outcome: "synced_available",
              targetWorkState:
                trackingResult?.status === "permission_denied"
                  ? null
                  : "available",
              targetTaskId: null,
              shouldRetry: true,
              activeShift: knownShift,
              trackingResult,
            };
          }
        }
        const snap = readSnapshotFromDeps(resolvedDeps);
        return {
          outcome: "preserved_on_task_error",
          targetWorkState: snap.workState,
          targetTaskId: snap.trackedOrPendingTaskId,
          shouldRetry: true,
          activeShift: knownShift ?? null,
          trackingResult: null,
        };
      }

      if (cancelled?.()) {
        return cancelledResult();
      }
      if (isProvisioned && !isProvisioned()) {
        return stopForUnprovisioned();
      }
      if (availabilityStateEpoch !== myAvailabilityEpoch) {
        return discardedStale();
      }

      if (useSharedEndedState) {
        observeDriverTaskListForTracking(tasks, baseline, {
          confirmedEndedTaskId,
          deps: resolvedDeps,
        });
      }

      const activeTasks = tasks.filter((task) => {
        if (!ACTIVE_TRACKED_TASK_STATUSES.has(task.status)) {
          return false;
        }
        if (
          confirmedEndedTaskId !== null &&
          task.taskId === confirmedEndedTaskId
        ) {
          return false;
        }
        if (useSharedEndedState) {
          const endedEntry = confirmedEndedTasks.get(task.taskId);
          if (
            endedEntry &&
            baseline.decisionSeq < endedEntry.endedAtDecisionSeq
          ) {
            return false;
          }
        }
        return true;
      });

      let selectedTask = selectPreferredActiveTask(activeTasks, resolvedDeps);

      if (evaluateTrackingRecovery) {
        await evaluateTrackingRecovery({
          activeAssignment: selectedTask
            ? { taskId: selectedTask.taskId, driverId: selectedTask.driverId }
            : null,
        });
        if (cancelled?.()) {
          return cancelledResult();
        }
        if (isProvisioned && !isProvisioned()) {
          return stopForUnprovisioned();
        }
        if (availabilityStateEpoch !== myAvailabilityEpoch) {
          return discardedStale();
        }
        if (selectedTask) {
          selectedTask =
            selectPreferredActiveTask(activeTasks, resolvedDeps) ??
            selectedTask;
        }
      }

      if (selectedTask !== null) {
        const afterSnap = readSnapshotFromDeps(resolvedDeps);
        if (
          expectedMutationEpoch != null &&
          afterSnap.mutationEpoch !== null &&
          afterSnap.mutationEpoch !== expectedMutationEpoch
        ) {
          return concurrentChangeResult();
        }
        const anotherTaskTookOver =
          baseline.snapshot.mutationEpoch !== null &&
          afterSnap.mutationEpoch !== null &&
          afterSnap.mutationEpoch !== baseline.snapshot.mutationEpoch &&
          afterSnap.trackedOrPendingTaskId !== null &&
          afterSnap.trackedOrPendingTaskId !== selectedTask.taskId &&
          (!useSharedEndedState ||
            !hasMatchingConfirmedEndedTask(
              afterSnap.trackedOrPendingTaskId,
              afterSnap.mutationEpoch,
            ));
        if (anotherTaskTookOver) {
          return concurrentChangeResult();
        }

        if (useSharedEndedState) {
          confirmedEndedTasks.delete(selectedTask.taskId);
        }

        const rawResult = await requireTransportFn(
          resolvedDeps,
          "syncTaskHeartbeat",
          "syncDriverLocationHeartbeat",
        )(
          {
            taskId: selectedTask.taskId,
            driverId: selectedTask.driverId,
            vehicleId: selectedTask.vehicleId ?? null,
            status: selectedTask.status,
          },
          { requestPermissions: mayRequestPermissions },
        );
        return {
          outcome: "synced_task",
          targetWorkState: mapTaskStatusToWorkState(selectedTask.status),
          targetTaskId: selectedTask.taskId,
          shouldRetry: false,
          activeShift: null,
          trackingResult: isHeartbeatSyncResult(rawResult) ? rawResult : null,
        };
      }
    } else {
      // Branch B: `listTasks` omitted (compatibility shim / legacy callers).
      if (
        !allowTransitionFromTask &&
        initialSnapshot.trackedOrPendingWorkState !== null &&
        initialSnapshot.trackedOrPendingWorkState !== "available"
      ) {
        const isConfirmedEnded =
          useSharedEndedState &&
          hasMatchingConfirmedEndedTask(
            initialSnapshot.trackedOrPendingTaskId,
            initialSnapshot.mutationEpoch,
          );
        if (!isConfirmedEnded) {
          return {
            outcome: "preserved_active_task",
            targetWorkState: initialSnapshot.workState,
            targetTaskId: initialSnapshot.trackedOrPendingTaskId,
            shouldRetry: false,
            activeShift: knownShift ?? null,
            trackingResult: null,
          };
        }
      }
    }

    // Order 4: Confirmed no active task -> consult shift state.
    let activeShift: DriverShiftStatusLike | null;
    if (knownShift !== undefined) {
      const snap = readSnapshotFromDeps(resolvedDeps);
      if (
        expectedMutationEpoch != null &&
        snap.mutationEpoch !== null &&
        snap.mutationEpoch !== expectedMutationEpoch
      ) {
        return concurrentChangeResult();
      }
      if (availabilityStateEpoch !== myAvailabilityEpoch) {
        return discardedStale();
      }
      activeShift = knownShift;
    } else if (listShifts) {
      const beforeShiftSnap = readSnapshotFromDeps(resolvedDeps);
      let shifts: readonly DriverShiftStatusLike[];
      try {
        shifts = await listShifts();
      } catch (error) {
        if (isProvisioned && !isProvisioned()) {
          return stopForUnprovisioned();
        }
        if (cancelled?.()) {
          return cancelledResult();
        }
        if (availabilityStateEpoch !== myAvailabilityEpoch) {
          return discardedStale();
        }
        await onShiftLookupError?.(error);
        const snap = readSnapshotFromDeps(resolvedDeps);
        return {
          outcome: "preserved_on_shift_error",
          targetWorkState: snap.workState,
          targetTaskId: snap.trackedOrPendingTaskId,
          shouldRetry: true,
          activeShift: null,
          trackingResult: null,
        };
      }

      if (cancelled?.()) {
        return cancelledResult();
      }
      if (isProvisioned && !isProvisioned()) {
        return stopForUnprovisioned();
      }
      if (availabilityStateEpoch !== myAvailabilityEpoch) {
        return discardedStale();
      }

      const afterShiftSnap = readSnapshotFromDeps(resolvedDeps);
      const epochChanged =
        initialMutationEpoch !== null &&
        afterShiftSnap.mutationEpoch !== null &&
        afterShiftSnap.mutationEpoch !== initialMutationEpoch;
      const taskTookOver =
        afterShiftSnap.trackedOrPendingWorkState !== null &&
        afterShiftSnap.trackedOrPendingWorkState !== "available" &&
        (afterShiftSnap.trackedOrPendingTaskId !==
          beforeShiftSnap.trackedOrPendingTaskId ||
          beforeShiftSnap.trackedOrPendingWorkState === null ||
          beforeShiftSnap.trackedOrPendingWorkState === "available");
      if (epochChanged || taskTookOver) {
        return concurrentChangeResult();
      }

      activeShift = findActiveDriverShift(shifts);
    } else {
      activeShift = null;
    }

    // Final pre-mutation guards.
    if (isProvisioned && !isProvisioned()) {
      return stopForUnprovisioned();
    }
    if (availabilityStateEpoch !== myAvailabilityEpoch) {
      return discardedStale();
    }

    const finalSnap = readSnapshotFromDeps(resolvedDeps);
    const taskTookOverDuringShift =
      finalSnap.trackedOrPendingWorkState !== null &&
      finalSnap.trackedOrPendingWorkState !== "available" &&
      finalSnap.trackedOrPendingTaskId !== null &&
      finalSnap.trackedOrPendingTaskId !== confirmedEndedTaskId &&
      (!useSharedEndedState ||
        !hasMatchingConfirmedEndedTask(
          finalSnap.trackedOrPendingTaskId,
          finalSnap.mutationEpoch,
        )) &&
      (finalSnap.trackedOrPendingTaskId !==
        taskBaselineSnapshot.trackedOrPendingTaskId ||
        taskBaselineSnapshot.trackedOrPendingWorkState === null ||
        taskBaselineSnapshot.trackedOrPendingWorkState === "available");
    if (taskTookOverDuringShift) {
      return concurrentChangeResult();
    }

    if (activeShift) {
      if (
        startedAvailableBeforeTaskList &&
        (finalSnap.trackedOrPendingWorkState === "available" ||
          preTaskListTrackingResult?.status === "permission_denied")
      ) {
        return {
          outcome: "synced_available",
          targetWorkState:
            preTaskListTrackingResult?.status === "permission_denied"
              ? null
              : "available",
          targetTaskId: null,
          shouldRetry: false,
          activeShift,
          trackingResult: preTaskListTrackingResult,
        };
      }
      const trackingResult =
        (await requireTransportFn(
          resolvedDeps,
          "syncOnlineAvailableHeartbeat",
          "syncDriverOnlineAvailableHeartbeat",
        )({ requestPermissions: mayRequestPermissions })) ?? null;
      return {
        outcome: "synced_available",
        targetWorkState:
          trackingResult?.status === "permission_denied" ? null : "available",
        targetTaskId: null,
        shouldRetry: false,
        activeShift,
        trackingResult,
      };
    }

    if (
      (!stoppedBeforeTaskList ||
        finalSnap.trackedOrPendingWorkState !== null) &&
      (listTasks !== undefined ||
        allowTransitionFromTask ||
        finalSnap.trackedOrPendingWorkState !== null)
    ) {
      await requireTransportFn(
        resolvedDeps,
        "stopHeartbeat",
        "stopDriverLocationHeartbeat",
      )();
    }
    return {
      outcome: "stopped_off_shift",
      targetWorkState: null,
      targetTaskId: null,
      shouldRetry: false,
      activeShift: null,
      trackingResult: null,
    };
  };

  if (!bestEffort) {
    return run();
  }

  try {
    return await run();
  } catch (error) {
    if (error instanceof MissingDriverLocationDependencyError) {
      throw error;
    }
    const snap = readActiveDriverHeartbeatSnapshotSync(deps);
    return {
      outcome: "preserved_on_concurrent_change",
      targetWorkState: snap.workState,
      targetTaskId: snap.trackedOrPendingTaskId,
      shouldRetry: false,
      activeShift: null,
      trackingResult: null,
    };
  }
}

/**
 * Thin compatibility wrapper delegating directly into `reconcileDriverTracking`.
 * Keeps existing callers/probes on one single decision path with zero duplicated logic.
 */
export async function syncDriverAvailabilityTracking(
  activeShift: DriverShiftStatusLike | null,
  options: SyncDriverAvailabilityTrackingOptions = {},
): Promise<HeartbeatSyncResult | null> {
  const trigger: DriverTrackingTrigger =
    options.expectedAvailabilityEpoch != null ||
    options.expectedMutationEpoch != null
      ? "shift_refresh"
      : activeShift
        ? "clock_in"
        : "clock_out";
  const result = await reconcileDriverTracking({
    trigger,
    knownShift: activeShift,
    confirmedEndedTaskId: options.expectedEndedTaskId ?? null,
    allowTransitionFromTask: options.allowTransitionFromTask,
    expectedMutationEpoch: options.expectedMutationEpoch,
    expectedAvailabilityEpoch: options.expectedAvailabilityEpoch,
    isProvisioned: options.isProvisioned,
    bestEffort: options.bestEffort,
    deps: options.deps,
  });
  return result.trackingResult;
}
