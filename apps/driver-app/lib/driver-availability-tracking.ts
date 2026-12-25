import type {
  EnvelopeWorkState,
  HeartbeatSyncResult,
} from "@/lib/driver-location-heartbeat";

export type DriverShiftStatusLike = {
  status: string;
};

export type DriverAvailabilityTrackingDeps = {
  getActiveWorkState?: () => EnvelopeWorkState | null;
  stopHeartbeat?: () => Promise<void>;
  syncOnlineAvailableHeartbeat?: () => Promise<HeartbeatSyncResult>;
};

export type SyncDriverAvailabilityTrackingOptions = {
  /**
   * Set to true only when the caller has already verified there is no active
   * task (identity bootstrap after `listDriverTasks()`, or after a tracked trip
   * ends). Stale task tracking will transition to `available` (on shift) or
   * stop (off shift).
   *
   * When false (default, e.g. `shift.tsx`), an active task owns tracking and
   * must not be overridden or stopped.
   */
  allowTransitionFromTask?: boolean;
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
  outcome: "synced" | "preserved_on_shift_error" | "cancelled";
  activeShift: DriverShiftStatusLike | null;
  trackingResult: HeartbeatSyncResult | null;
};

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
    bestEffort = false,
    deps = {},
  } = options;

  const run = async (): Promise<HeartbeatSyncResult | null> => {
    if (allowTransitionFromTask) {
      if (!activeShift) {
        const stopHeartbeat =
          deps.stopHeartbeat ??
          (await import("@/lib/driver-location-heartbeat"))
            .stopDriverLocationHeartbeat;
        await stopHeartbeat();
        return null;
      }

      const syncOnlineAvailable =
        deps.syncOnlineAvailableHeartbeat ??
        (await import("@/lib/driver-location-heartbeat"))
          .syncDriverOnlineAvailableHeartbeat;
      return await syncOnlineAvailable();
    }

    const getWorkState =
      deps.getActiveWorkState ??
      (await import("@/lib/driver-location-heartbeat"))
        .getActiveDriverHeartbeatWorkState;
    const workState = getWorkState();

    if (!activeShift) {
      if (workState === "available") {
        const stopHeartbeat =
          deps.stopHeartbeat ??
          (await import("@/lib/driver-location-heartbeat"))
            .stopDriverLocationHeartbeat;
        await stopHeartbeat();
      }
      return null;
    }

    if (workState && workState !== "available") {
      return null;
    }

    const syncOnlineAvailable =
      deps.syncOnlineAvailableHeartbeat ??
      (await import("@/lib/driver-location-heartbeat"))
        .syncDriverOnlineAvailableHeartbeat;
    return await syncOnlineAvailable();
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
  }

  if (options.cancelled?.()) {
    return {
      outcome: "cancelled",
      activeShift: null,
      trackingResult: null,
    };
  }

  const activeShift = findActiveDriverShift(shifts);
  const trackingResult = await syncDriverAvailabilityTracking(activeShift, {
    allowTransitionFromTask: options.allowTransitionFromTask,
    bestEffort: options.bestEffort,
    deps: options.deps,
  });

  return {
    outcome: "synced",
    activeShift,
    trackingResult,
  };
}
