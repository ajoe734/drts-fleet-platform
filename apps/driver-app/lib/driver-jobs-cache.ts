import type {
  DriverMatchingSuppression,
  DriverOpsInstruction,
  DriverTaskOrderSummary,
  UiRefreshMetadata,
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
  refresh?: UiRefreshMetadata | null;
  opsInstructions?: DriverOpsInstruction[];
  matchingSuppressions?: DriverMatchingSuppression[];
};

let snapshot: DriverJobsSnapshot | null = null;

export function saveDriverJobsSnapshot(
  tasks: UnifiedDriverTaskView[],
  orderMap: Record<string, DriverTaskOrderSummary>,
  fetchedAt: string,
  meta?: {
    refresh?: UiRefreshMetadata | null;
    opsInstructions?: DriverOpsInstruction[];
    matchingSuppressions?: DriverMatchingSuppression[];
  },
): void {
  snapshot = {
    tasks,
    orderMap,
    fetchedAt,
    ...(meta?.refresh !== undefined ? { refresh: meta.refresh } : {}),
    ...(meta?.opsInstructions ? { opsInstructions: meta.opsInstructions } : {}),
    ...(meta?.matchingSuppressions
      ? { matchingSuppressions: meta.matchingSuppressions }
      : {}),
  };
}

export function buildCachedJobsRefreshMetadata(
  cached: Pick<DriverJobsSnapshot, "fetchedAt" | "refresh">,
  nowMs: number = Date.now(),
): UiRefreshMetadata {
  const stale = isDriverJobsSnapshotStale(cached.fetchedAt, nowMs);
  return {
    generatedAt: cached.refresh?.generatedAt ?? cached.fetchedAt,
    staleAfterMs:
      cached.refresh?.staleAfterMs ?? DRIVER_JOBS_CACHE_STALE_AFTER_MS,
    dataFreshness: stale ? "stale" : "fresh",
    source: "cache",
    lastSuccessfulRefreshAt: cached.fetchedAt,
  };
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
