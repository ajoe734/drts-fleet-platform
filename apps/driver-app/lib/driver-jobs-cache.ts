import type {
  DriverTaskOrderSummary,
  UnifiedDriverTaskView,
} from "@drts/contracts";

// How long a cached job list may back the screen before actions that need a
// live platform confirmation (accepting/rejecting a forwarded offer) are
// blocked. Past this, the data is too old to trust without a fresh read.
export const DRIVER_JOBS_CACHE_STALE_AFTER_MS = 5 * 60 * 1000;

export type DriverJobsSnapshot = {
  tasks: UnifiedDriverTaskView[];
  orderMap: Record<string, DriverTaskOrderSummary>;
  fetchedAt: string;
};

let snapshot: DriverJobsSnapshot | null = null;

export function saveDriverJobsSnapshot(
  tasks: UnifiedDriverTaskView[],
  orderMap: Record<string, DriverTaskOrderSummary>,
  fetchedAt: string,
): void {
  snapshot = { tasks, orderMap, fetchedAt };
}

export function getDriverJobsSnapshot(): DriverJobsSnapshot | null {
  return snapshot;
}

export function clearDriverJobsSnapshot(): void {
  snapshot = null;
}

export function isDriverJobsSnapshotStale(
  fetchedAt: string,
  now: number = Date.now(),
): boolean {
  const fetchedAtMs = Date.parse(fetchedAt);
  if (Number.isNaN(fetchedAtMs)) {
    return true;
  }

  return now - fetchedAtMs > DRIVER_JOBS_CACHE_STALE_AFTER_MS;
}

export function __resetDriverJobsCacheForTests(): void {
  snapshot = null;
}
