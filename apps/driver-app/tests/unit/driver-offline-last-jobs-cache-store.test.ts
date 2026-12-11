import { afterEach, describe, expect, it } from "vitest";

import type {
  DriverTaskOrderSummary,
  UnifiedDriverTaskView,
} from "@drts/contracts";

import {
  __resetDriverJobsCacheForTests,
  clearDriverJobsSnapshot,
  DRIVER_JOBS_CACHE_STALE_AFTER_MS,
  getDriverJobsSnapshot,
  isDriverJobsSnapshotStale,
  saveDriverJobsSnapshot,
} from "../../lib/driver-jobs-cache";

function buildTask(taskId: string): UnifiedDriverTaskView {
  return {
    taskId,
    orderId: `order-${taskId}`,
    orderDomain: "owned",
    sourcePlatform: "drts",
    platformDisplayName: "DRTS",
    externalOrderId: null,
    nativeStatus: null,
    localStatus: "pending_acceptance",
    driverActionState: "action_required",
    allowedActions: ["accept"],
    routeLocked: false,
    fareAuthority: "drts",
    settlementAuthority: "drts",
    driverPayoutAuthority: "drts",
    requiresManualFallback: false,
    requiresReauth: false,
    syncIssueSummary: null,
    blockingReason: null,
    pickupSummary: null,
    dropoffSummary: null,
    deadlineAt: null,
    updatedAt: "2026-12-09T00:00:00.000Z",
  } as UnifiedDriverTaskView;
}

afterEach(() => {
  __resetDriverJobsCacheForTests();
});

describe("driver-jobs-cache", () => {
  it("has no snapshot before anything is saved", () => {
    expect(getDriverJobsSnapshot()).toBeNull();
  });

  it("round-trips the last successfully fetched tasks, order map and fetch time", () => {
    const tasks = [buildTask("task-1"), buildTask("task-2")];
    const orderMap: Record<string, DriverTaskOrderSummary> = {
      "order-task-1": { orderId: "order-task-1" } as DriverTaskOrderSummary,
    };

    saveDriverJobsSnapshot(tasks, orderMap, "2026-12-09T08:00:00.000Z");

    const snapshot = getDriverJobsSnapshot();
    expect(snapshot).not.toBeNull();
    expect(snapshot!.tasks).toEqual(tasks);
    expect(snapshot!.orderMap).toEqual(orderMap);
    expect(snapshot!.fetchedAt).toBe("2026-12-09T08:00:00.000Z");
  });

  it("overwrites the previous snapshot with the newest successful fetch", () => {
    saveDriverJobsSnapshot(
      [buildTask("task-1")],
      {},
      "2026-12-09T08:00:00.000Z",
    );
    saveDriverJobsSnapshot(
      [buildTask("task-2")],
      {},
      "2026-12-09T08:05:00.000Z",
    );

    const snapshot = getDriverJobsSnapshot();
    expect(snapshot!.tasks.map((task) => task.taskId)).toEqual(["task-2"]);
    expect(snapshot!.fetchedAt).toBe("2026-12-09T08:05:00.000Z");
  });

  it("clears the snapshot, for example on logout", () => {
    saveDriverJobsSnapshot(
      [buildTask("task-1")],
      {},
      "2026-12-09T08:00:00.000Z",
    );
    expect(getDriverJobsSnapshot()).not.toBeNull();

    clearDriverJobsSnapshot();

    expect(getDriverJobsSnapshot()).toBeNull();
  });

  it("is not stale right after the fetch, and becomes stale once the 5-minute window elapses", () => {
    const fetchedAt = "2026-12-09T08:00:00.000Z";
    const fetchedAtMs = Date.parse(fetchedAt);

    expect(isDriverJobsSnapshotStale(fetchedAt, fetchedAtMs)).toBe(false);
    expect(
      isDriverJobsSnapshotStale(
        fetchedAt,
        fetchedAtMs + DRIVER_JOBS_CACHE_STALE_AFTER_MS,
      ),
    ).toBe(false);
    expect(
      isDriverJobsSnapshotStale(
        fetchedAt,
        fetchedAtMs + DRIVER_JOBS_CACHE_STALE_AFTER_MS + 1,
      ),
    ).toBe(true);
  });

  it("treats an unparsable fetch time as stale rather than trusting it indefinitely", () => {
    expect(isDriverJobsSnapshotStale("not-a-date", Date.now())).toBe(true);
  });
});
