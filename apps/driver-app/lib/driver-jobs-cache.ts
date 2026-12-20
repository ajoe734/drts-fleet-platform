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

export type DriverJobsSnapshotScope = {
  ownerDriverId: string | null;
  sessionEpoch: number;
};

export type DriverJobsSnapshot = {
  tasks: UnifiedDriverTaskView[];
  orderMap: Record<string, DriverTaskOrderSummary>;
  fetchedAt: string;
  refresh?: UiRefreshMetadata | null;
  opsInstructions?: DriverOpsInstruction[];
  matchingSuppressions?: DriverMatchingSuppression[];
  ownerDriverId?: string | null;
  sessionEpoch?: number;
};

let snapshot: DriverJobsSnapshot | null = null;
let activeOwnerDriverId: string | null = null;
let activeSessionEpoch = 0;

function normalizeOwnerDriverId(ownerDriverId?: string | null): string | null {
  const trimmed = ownerDriverId?.trim();
  return trimmed ? trimmed : null;
}

export function getDriverJobsCacheScope(): DriverJobsSnapshotScope {
  return {
    ownerDriverId: activeOwnerDriverId,
    sessionEpoch: activeSessionEpoch,
  };
}

export function setDriverJobsCacheSession(
  ownerDriverId: string | null,
  options?: { resetEpoch?: boolean },
): void {
  const normalized = normalizeOwnerDriverId(ownerDriverId);
  if (
    normalized !== activeOwnerDriverId ||
    normalized === null ||
    options?.resetEpoch
  ) {
    activeOwnerDriverId = normalized;
    activeSessionEpoch += 1;
    snapshot = null;
  }
}

export function saveDriverJobsSnapshot(
  tasks: UnifiedDriverTaskView[],
  orderMap: Record<string, DriverTaskOrderSummary>,
  fetchedAt: string,
  meta?: {
    refresh?: UiRefreshMetadata | null;
    opsInstructions?: DriverOpsInstruction[];
    matchingSuppressions?: DriverMatchingSuppression[];
    ownerDriverId?: string | null;
    sessionEpoch?: number;
  },
): void {
  const hasExplicitOwner = meta !== undefined && "ownerDriverId" in meta;
  const writeOwner = hasExplicitOwner
    ? normalizeOwnerDriverId(meta?.ownerDriverId)
    : activeOwnerDriverId;

  if (
    meta?.sessionEpoch !== undefined &&
    meta.sessionEpoch !== activeSessionEpoch
  ) {
    return;
  }
  if (
    hasExplicitOwner &&
    activeOwnerDriverId !== null &&
    writeOwner !== activeOwnerDriverId
  ) {
    return;
  }
  if (hasExplicitOwner && activeOwnerDriverId === null && writeOwner !== null) {
    return;
  }

  snapshot = {
    tasks,
    orderMap,
    fetchedAt,
    ownerDriverId: writeOwner,
    sessionEpoch: meta?.sessionEpoch ?? activeSessionEpoch,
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

export function getDriverJobsSnapshot(
  scope?: Partial<DriverJobsSnapshotScope>,
): DriverJobsSnapshot | null {
  if (!snapshot) {
    return null;
  }
  if (
    snapshot.sessionEpoch !== undefined &&
    snapshot.sessionEpoch !== activeSessionEpoch
  ) {
    return null;
  }
  if (
    activeOwnerDriverId !== null &&
    snapshot.ownerDriverId !== activeOwnerDriverId
  ) {
    return null;
  }
  if (
    scope?.sessionEpoch !== undefined &&
    snapshot.sessionEpoch !== scope.sessionEpoch
  ) {
    return null;
  }
  if (
    scope &&
    "ownerDriverId" in scope &&
    snapshot.ownerDriverId !== normalizeOwnerDriverId(scope.ownerDriverId)
  ) {
    return null;
  }
  return snapshot;
}

export function clearDriverJobsSnapshot(options?: {
  advanceEpoch?: boolean;
}): void {
  snapshot = null;
  if (options?.advanceEpoch) {
    activeSessionEpoch += 1;
  }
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
  activeOwnerDriverId = null;
  activeSessionEpoch = 0;
}
