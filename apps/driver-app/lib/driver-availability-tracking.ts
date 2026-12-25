import type {
  EnvelopeWorkState,
  HeartbeatSyncResult,
} from "@/lib/driver-location-heartbeat";

export type DriverShiftStatusLike = {
  status: string;
};

export type DriverHeartbeatSnapshot = {
  workState: EnvelopeWorkState | null;
  taskId: string | null;
  trackedOrPendingTaskId: string | null;
  mutationEpoch: number | null;
  availabilityEpoch: number;
};

export type DriverAvailabilityTrackingDeps = {
  getActiveWorkState?: () => EnvelopeWorkState | null;
  getActiveTaskId?: () => string | null;
  getTrackedOrPendingTaskId?: () => string | null;
  getMutationEpoch?: () => number;
  stopHeartbeat?: () => Promise<void>;
  syncOnlineAvailableHeartbeat?: () => Promise<HeartbeatSyncResult>;
};

export type SyncDriverAvailabilityTrackingOptions = {
  /**
   * Set to true only when the caller has already verified there is no active
   * task (identity bootstrap after `listDriverTasks()`, or after a tracked trip
   * is confirmed ended). Stale task tracking will transition to `available`
   * (on shift) or stop (off shift).
   *
   * When false (default, e.g. `shift.tsx`), an active task owns tracking and
   * must not be overridden or stopped.
   */
  allowTransitionFromTask?: boolean;
  /**
   * When transitioning from an ended task, only override tracking if the
   * currently tracked task still matches this ID (or is already idle /
   * `available`). Protects a newly started task from being clobbered.
   */
  expectedEndedTaskId?: string | null;
  /**
   * If provided, aborts before mutating tracking when the heartbeat mutation
   * epoch has advanced since the caller started its check.
   */
  expectedMutationEpoch?: number | null;
  /**
   * If provided, aborts before mutating tracking when the availability state
   * epoch has advanced (e.g. a clock-out occurred) since the caller started.
   */
  expectedAvailabilityEpoch?: number | null;
  /**
   * If provided, checked before mutating tracking so signed-out or revoked
   * sessions never start or preserve availability tracking.
   */
  isProvisioned?: () => boolean;
  /**
   * Swallow unexpected runtime/mock errors and return null (used by UI screens
   * so best-effort tracking sync never blocks shift/trip UI).
   */
  bestEffort?: boolean;
  deps?: DriverAvailabilityTrackingDeps;
};

export type SyncDriverAvailabilityTrackingFromShiftsOptions =
  SyncDriverAvailabilityTrackingOptions & {
    listShifts: () => Promise<readonly DriverShiftStatusLike[]>;
    cancelled?: () => boolean;
    onShiftLookupError?: (error: unknown) => void | Promise<void>;
  };

export type SyncDriverAvailabilityTrackingFromShiftsResult = {
  outcome:
    | "synced"
    | "preserved_on_shift_error"
    | "preserved_on_concurrent_change"
    | "unprovisioned"
    | "cancelled";
  activeShift: DriverShiftStatusLike | null;
  trackingResult: HeartbeatSyncResult | null;
};

type HeartbeatModuleLike = {
  getActiveDriverHeartbeatWorkState?: () => EnvelopeWorkState | null;
  getActiveDriverHeartbeatTaskId?: () => string | null;
  getTrackedOrPendingDriverHeartbeatTaskId?: () => string | null;
  getDriverHeartbeatMutationEpoch?: () => number;
  stopDriverLocationHeartbeat?: () => Promise<void>;
  syncDriverOnlineAvailableHeartbeat?: () => Promise<HeartbeatSyncResult>;
};

type EndedTaskTransitionEntry = {
  taskId: string;
  mutationEpoch: number | null;
};

let registeredHeartbeatAdapter: HeartbeatModuleLike | null = null;
let availabilityStateEpoch = 0;
const inFlightEndedTaskTransitions = new Set<EndedTaskTransitionEntry>();

export function getDriverAvailabilityStateEpoch(): number {
  return availabilityStateEpoch;
}

export function registerDriverAvailabilityHeartbeatAdapter(
  adapter: HeartbeatModuleLike | null,
): void {
  registeredHeartbeatAdapter = adapter;
}

function hasMatchingInFlightEndedTaskTransition(
  resolvedDeps: DriverAvailabilityTrackingDeps,
): boolean {
  if (inFlightEndedTaskTransitions.size === 0) {
    return false;
  }
  const currentTaskId =
    resolvedDeps.getTrackedOrPendingTaskId?.() ??
    resolvedDeps.getActiveTaskId?.() ??
    null;
  if (currentTaskId === null) {
    return false;
  }
  const currentEpoch = resolvedDeps.getMutationEpoch?.() ?? null;
  for (const entry of inFlightEndedTaskTransitions) {
    if (
      entry.taskId === currentTaskId &&
      (entry.mutationEpoch === null ||
        currentEpoch === null ||
        entry.mutationEpoch === currentEpoch)
    ) {
      return true;
    }
  }
  return false;
}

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

async function loadHeartbeatModuleSafe(): Promise<HeartbeatModuleLike | null> {
  if (registeredHeartbeatAdapter) {
    return registeredHeartbeatAdapter;
  }
  try {
    return (await import("@/lib/driver-location-heartbeat")) as HeartbeatModuleLike;
  } catch {
    return null;
  }
}

async function resolveAvailabilityDeps(
  deps: DriverAvailabilityTrackingDeps = {},
): Promise<DriverAvailabilityTrackingDeps> {
  if (hasInjectedTransportDeps(deps)) {
    return deps;
  }
  if (registeredHeartbeatAdapter) {
    return resolveFromAdapter(registeredHeartbeatAdapter, deps);
  }
  const mod = await loadHeartbeatModuleSafe();
  return resolveFromAdapter(mod, deps);
}

export function readActiveDriverHeartbeatSnapshotSync(
  deps: DriverAvailabilityTrackingDeps = {},
): DriverHeartbeatSnapshot {
  const resolved = hasInjectedTransportDeps(deps)
    ? deps
    : resolveFromAdapter(registeredHeartbeatAdapter, deps);
  const activeTaskId = resolved.getActiveTaskId?.() ?? null;
  const trackedOrPendingTaskId = resolved.getTrackedOrPendingTaskId
    ? resolved.getTrackedOrPendingTaskId()
    : activeTaskId;
  return {
    workState: resolved.getActiveWorkState?.() ?? null,
    taskId: activeTaskId,
    trackedOrPendingTaskId,
    mutationEpoch: resolved.getMutationEpoch?.() ?? null,
    availabilityEpoch: availabilityStateEpoch,
  };
}

export async function readActiveDriverHeartbeatSnapshot(
  deps?: DriverAvailabilityTrackingDeps,
): Promise<DriverHeartbeatSnapshot> {
  const resolved = await resolveAvailabilityDeps(deps);
  const activeTaskId = resolved.getActiveTaskId?.() ?? null;
  const trackedOrPendingTaskId = resolved.getTrackedOrPendingTaskId
    ? resolved.getTrackedOrPendingTaskId()
    : activeTaskId;
  return {
    workState: resolved.getActiveWorkState?.() ?? null,
    taskId: activeTaskId,
    trackedOrPendingTaskId,
    mutationEpoch: resolved.getMutationEpoch?.() ?? null,
    availabilityEpoch: availabilityStateEpoch,
  };
}

export function findActiveDriverShift<T extends DriverShiftStatusLike>(
  shifts: readonly T[],
): T | null {
  return shifts.find((shift) => shift.status === "active") ?? null;
}

export async function syncDriverAvailabilityTracking(
  activeShift: DriverShiftStatusLike | null,
  options: SyncDriverAvailabilityTrackingOptions = {},
): Promise<HeartbeatSyncResult | null> {
  const {
    allowTransitionFromTask = false,
    expectedEndedTaskId = null,
    expectedMutationEpoch = null,
    expectedAvailabilityEpoch = null,
    isProvisioned,
    bestEffort = false,
    deps = {},
  } = options;

  const run = async (): Promise<HeartbeatSyncResult | null> => {
    if (isProvisioned && !isProvisioned()) {
      return null;
    }

    const resolvedDeps = await resolveAvailabilityDeps(deps);
    if (expectedMutationEpoch != null) {
      const currentEpoch = resolvedDeps.getMutationEpoch?.() ?? null;
      if (currentEpoch !== null && currentEpoch !== expectedMutationEpoch) {
        return null;
      }
    }
    if (
      expectedAvailabilityEpoch != null &&
      availabilityStateEpoch !== expectedAvailabilityEpoch
    ) {
      return null;
    }

    if (allowTransitionFromTask) {
      if (expectedEndedTaskId != null) {
        const workState = resolvedDeps.getActiveWorkState?.() ?? null;
        const taskId = resolvedDeps.getActiveTaskId?.() ?? null;
        if (
          workState &&
          workState !== "available" &&
          taskId !== null &&
          taskId !== expectedEndedTaskId
        ) {
          return null;
        }
      }

      if (!activeShift) {
        availabilityStateEpoch += 1;
        await resolvedDeps.stopHeartbeat?.();
        return null;
      }

      return (await resolvedDeps.syncOnlineAvailableHeartbeat?.()) ?? null;
    }

    const workState = resolvedDeps.getActiveWorkState?.() ?? null;

    if (!activeShift) {
      availabilityStateEpoch += 1;
      if (workState === "available") {
        await resolvedDeps.stopHeartbeat?.();
      } else if (
        workState !== null &&
        !hasInjectedTransportDeps(deps) &&
        hasMatchingInFlightEndedTaskTransition(resolvedDeps)
      ) {
        await resolvedDeps.stopHeartbeat?.();
      }
      return null;
    }

    if (workState && workState !== "available") {
      return null;
    }

    return (await resolvedDeps.syncOnlineAvailableHeartbeat?.()) ?? null;
  };

  if (!bestEffort) {
    return run();
  }

  try {
    return await run();
  } catch {
    return null;
  }
}

export async function syncDriverAvailabilityTrackingFromShifts(
  options: SyncDriverAvailabilityTrackingFromShiftsOptions,
): Promise<SyncDriverAvailabilityTrackingFromShiftsResult> {
  if (options.isProvisioned && !options.isProvisioned()) {
    return {
      outcome: "unprovisioned",
      activeShift: null,
      trackingResult: null,
    };
  }

  const resolvedDeps = hasInjectedTransportDeps(options.deps)
    ? (options.deps ?? {})
    : registeredHeartbeatAdapter
      ? resolveFromAdapter(registeredHeartbeatAdapter, options.deps ?? {})
      : await resolveAvailabilityDeps(options.deps);
  const beforeWorkState = resolvedDeps.getActiveWorkState?.() ?? null;
  const beforeTaskId = resolvedDeps.getActiveTaskId?.() ?? null;
  const beforeEpoch =
    options.expectedMutationEpoch ?? resolvedDeps.getMutationEpoch?.() ?? null;
  const beforeAvailabilityEpoch =
    options.expectedAvailabilityEpoch ?? availabilityStateEpoch;

  let endedTaskEntry: EndedTaskTransitionEntry | null = null;
  if (
    options.allowTransitionFromTask &&
    options.expectedEndedTaskId != null &&
    !hasInjectedTransportDeps(options.deps)
  ) {
    endedTaskEntry = {
      taskId: options.expectedEndedTaskId,
      mutationEpoch: beforeEpoch,
    };
    inFlightEndedTaskTransitions.add(endedTaskEntry);
  }

  let shifts: readonly DriverShiftStatusLike[];
  try {
    shifts = await options.listShifts();
  } catch (error) {
    await options.onShiftLookupError?.(error);
    return {
      outcome: "preserved_on_shift_error",
      activeShift: null,
      trackingResult: null,
    };
  } finally {
    if (endedTaskEntry) {
      inFlightEndedTaskTransitions.delete(endedTaskEntry);
    }
  }

  if (options.cancelled?.()) {
    return {
      outcome: "cancelled",
      activeShift: null,
      trackingResult: null,
    };
  }

  if (options.isProvisioned && !options.isProvisioned()) {
    return {
      outcome: "unprovisioned",
      activeShift: null,
      trackingResult: null,
    };
  }

  const afterWorkState = resolvedDeps.getActiveWorkState?.() ?? null;
  const afterTaskId = resolvedDeps.getActiveTaskId?.() ?? null;
  const afterEpoch = resolvedDeps.getMutationEpoch?.() ?? null;

  const epochChanged =
    beforeEpoch !== null && afterEpoch !== null && afterEpoch !== beforeEpoch;
  const availabilityEpochChanged =
    availabilityStateEpoch !== beforeAvailabilityEpoch;
  const taskTookOver =
    afterWorkState !== null &&
    afterWorkState !== "available" &&
    (afterTaskId !== beforeTaskId ||
      beforeWorkState === null ||
      beforeWorkState === "available");

  if (epochChanged || availabilityEpochChanged || taskTookOver) {
    return {
      outcome: "preserved_on_concurrent_change",
      activeShift: null,
      trackingResult: null,
    };
  }

  const activeShift = findActiveDriverShift(shifts);
  const trackingResult = await syncDriverAvailabilityTracking(activeShift, {
    allowTransitionFromTask: options.allowTransitionFromTask,
    expectedEndedTaskId: options.expectedEndedTaskId,
    isProvisioned: options.isProvisioned,
    bestEffort: options.bestEffort,
    deps: resolvedDeps,
  });

  return {
    outcome: "synced",
    activeShift,
    trackingResult,
  };
}
