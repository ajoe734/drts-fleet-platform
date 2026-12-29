import type { DriverOnboardingRouter } from "@/lib/driver-identity-routing";
import {
  reconcileDriverTracking,
  type DriverAvailabilityTrackingDeps,
  type DriverShiftStatusLike,
  type DriverTrackingTaskLike,
} from "@/lib/driver-availability-tracking";

type DriverHeartbeatAssignment = DriverTrackingTaskLike | null;

export type DriverIdentityBootstrapResult = "synced" | "routed" | "retry";

function isNonRetryableLocationSettingsError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const code =
    "code" in error && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : "";
  if (
    code === "ERR_LOCATION_SETTINGS_UNSATISFIED" ||
    code === "ERR_LOCATION_CANCELLED"
  ) {
    return true;
  }
  const message =
    error instanceof Error
      ? error.message
      : "message" in error &&
          typeof (error as { message?: unknown }).message === "string"
        ? (error as { message: string }).message
        : "";
  return /unsatisfied device settings|location request has been cancelled|locationsettingsunsatisfied/i.test(
    message,
  );
}

type DriverIdentityBootstrapDeps = {
  /**
   * Which lifecycle trigger invoked this bootstrap check.
   */
  trigger?: "startup" | "foreground" | "periodic";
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
  listDriverTasks: () => Promise<DriverTrackingTaskLike[]>;
  listDriverShifts?: () => Promise<readonly DriverShiftStatusLike[]>;
  availabilityTrackingDeps?: DriverAvailabilityTrackingDeps;
  onWarning?: (error: unknown) => void;
  /**
   * Controls whether tracking reconciliation may display an OS permission prompt.
   * Defaults to read-only (`false`) for automatic startup/foreground/periodic
   * triggers inside `reconcileDriverTracking`.
   */
  requestPermissions?: boolean;
  resetDriverAppToOnboarding: (router: DriverOnboardingRouter) => void;
  router: DriverOnboardingRouter;
  syncDriverLocationHeartbeat: (
    assignment: DriverHeartbeatAssignment,
    options?: { requestPermissions?: boolean },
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

export async function syncDriverIdentityBootstrap(
  deps: DriverIdentityBootstrapDeps,
): Promise<DriverIdentityBootstrapResult> {
  const handleUnprovisionedIdentity = async (): Promise<
    "continue" | "hold" | "routed"
  > => {
    if (deps.cancelled?.()) {
      return "hold";
    }
    if (deps.isDriverIdentityProvisioned()) {
      return "continue";
    }

    await deps.syncDriverLocationHeartbeat(null);

    if (deps.cancelled?.()) {
      return "hold";
    }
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

    let lookupFailed = false;
    let lookupError: unknown = null;

    const result = await reconcileDriverTracking({
      trigger: deps.trigger ?? "startup",
      requestPermissions: deps.requestPermissions,
      isProvisioned: deps.isDriverIdentityProvisioned,
      cancelled: deps.cancelled,
      listTasks: deps.listDriverTasks,
      listShifts: deps.listDriverShifts,
      evaluateTrackingRecovery: deps.evaluateTrackingRecovery,
      onTaskLookupError: (error) => {
        lookupFailed = true;
        lookupError = error;
      },
      onShiftLookupError: (error) => {
        lookupFailed = true;
        lookupError = error;
      },
      deps: {
        ...deps.availabilityTrackingDeps,
        syncTaskHeartbeat: (task, options) =>
          deps.syncDriverLocationHeartbeat(task, options),
        stopHeartbeat:
          deps.availabilityTrackingDeps?.stopHeartbeat ??
          (deps.listDriverShifts
            ? undefined
            : async () => {
                await deps.syncDriverLocationHeartbeat(null);
              }),
      },
    });

    if (result.outcome === "stopped_unprovisioned") {
      const unprovisionedResult = await handleUnprovisionedIdentity();
      return unprovisionedResult === "routed" ? "routed" : "synced";
    }

    if (lookupFailed || result.shouldRetry) {
      const unprovisionedResult = await handleUnprovisionedIdentity();
      if (unprovisionedResult === "routed") {
        return "routed";
      }
      if (unprovisionedResult === "hold") {
        return "synced";
      }
      if (lookupFailed) {
        deps.onWarning?.(lookupError);
      }
      if (
        result.shouldRetry &&
        !deps.cancelled?.() &&
        deps.isDriverIdentityProvisioned()
      ) {
        return "retry";
      }
    }

    return "synced";
  } catch (error) {
    const unprovisionedIdentityResult = await handleUnprovisionedIdentity();
    if (unprovisionedIdentityResult === "routed") {
      return "routed";
    }
    if (unprovisionedIdentityResult === "hold") {
      return "synced";
    }
    if (deps.cancelled?.()) {
      return "synced";
    }

    deps.onWarning?.(error);
    if (isNonRetryableLocationSettingsError(error)) {
      return "synced";
    }
    return deps.isDriverIdentityProvisioned() ? "retry" : "synced";
  }
}
