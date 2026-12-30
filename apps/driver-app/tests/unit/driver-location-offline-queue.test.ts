import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  DriverLocationHeartbeatAck,
  DriverLocationHeartbeatBatchRequest,
  DriverLocationHeartbeatBatchResponse,
  DriverLocationHeartbeatEnvelope,
} from "@drts/contracts";

const {
  openDatabaseAsync,
  recordDriverLocationBatch,
  getDriverDeviceId,
  getDriverId,
  isDriverIdentityProvisioned,
  getDriverSessionEpoch,
  subscribeDriverSessionEpoch,
  recoverDriverSessionFromApiError,
  formatDriverError,
} = vi.hoisted(() => ({
  openDatabaseAsync: vi.fn<(name: string) => Promise<unknown>>(),
  recordDriverLocationBatch: vi.fn<
    (request: DriverLocationHeartbeatBatchRequest) => Promise<DriverLocationHeartbeatBatchResponse>
  >(),
  getDriverDeviceId: vi.fn<() => Promise<string>>(),
  getDriverId: vi.fn<() => string>(),
  isDriverIdentityProvisioned: vi.fn<() => boolean>(),
  getDriverSessionEpoch: vi.fn<() => number>(),
  subscribeDriverSessionEpoch: vi.fn<(listener: () => void) => () => void>(),
  recoverDriverSessionFromApiError: vi.fn<
    (error: unknown) => Promise<boolean>
  >(),
  formatDriverError: vi.fn((err: unknown, fallback: string) => {
    if (err instanceof Error && err.message) {
      return err.message
        .replace(/Bearer\s+[^\s"']+/gi, "Bearer [REDACTED]")
        .replace(/eyJ[A-Za-z0-9\-_=]+\.[A-Za-z0-9\-_=]+\.?[A-Za-z0-9\-_=]*/g, "[REDACTED_JWT]")
        .replace(/(["']?accessToken["']?\s*:\s*["'])([^"']+)(["'])/gi, "$1[REDACTED]$3")
        .replace(/(accessToken=)([^&\s"']+)/gi, "$1[REDACTED]");
    }
    return fallback;
  }),
}));

vi.mock("@/lib/api-client", () => ({
  getDriverClient: () => ({
    recordDriverLocationBatch,
  }),
  getDriverDeviceId,
  getDriverId,
  isDriverIdentityProvisioned,
  getDriverSessionEpoch,
  subscribeDriverSessionEpoch,
  recoverDriverSessionFromApiError,
  formatDriverError,
  registerProtectedCacheClearHandler: vi.fn().mockReturnValue(() => {}),
}));

vi.mock("expo-sqlite", () => ({ openDatabaseAsync }));

type QueueStatus =
  | "pending"
  | "sending"
  | "acked"
  | "failed_retryable"
  | "failed_permanent";

type QueueEventRow = {
  eventId: string;
  sequenceNo: number;
  status: QueueStatus;
  recordedAt: string;
  workState: DriverLocationHeartbeatEnvelope["workState"];
  minuteBucket: string;
  retryCount: number;
  isIncident: boolean;
  isKeyEvent: boolean;
  payload: DriverLocationHeartbeatEnvelope;
  nextAttemptAt: string | null;
  lastError: string | null;
};

class MemoryQueueStore {
  private sequenceNo = 0;
  private rows = new Map<string, QueueEventRow>();

  async countActiveRows(): Promise<number> {
    return [...this.rows.values()].filter((row) => row.status !== "acked")
      .length;
  }

  async deleteEventIds(eventIds: string[]): Promise<void> {
    for (const eventId of eventIds) {
      this.rows.delete(eventId);
    }
  }

  async enqueue(event: QueueEventRow): Promise<void> {
    this.rows.set(event.eventId, {
      ...event,
      nextAttemptAt: null,
      lastError: null,
    });
  }

  async getReadyBatch(
    driverId: string,
    limit: number,
    nowIso: string,
  ): Promise<QueueEventRow[]> {
    const normalizedDriverId = driverId.trim();
    if (!normalizedDriverId || limit <= 0) {
      return [];
    }
    return [...this.rows.values()]
      .filter(
        (row) =>
          (row.status === "pending" || row.status === "failed_retryable") &&
          (row.nextAttemptAt == null || row.nextAttemptAt <= nowIso) &&
          row.payload.driverId === normalizedDriverId,
      )
      .sort((left, right) => left.sequenceNo - right.sequenceNo)
      .slice(0, limit);
  }

  async getRetentionCandidates(): Promise<QueueEventRow[]> {
    return [...this.rows.values()]
      .filter((row) => row.status !== "acked")
      .sort((left, right) => left.sequenceNo - right.sequenceNo);
  }

  async initialize(): Promise<void> {}

  async markAcked(eventIds: string[]): Promise<void> {
    for (const eventId of eventIds) {
      const row = this.rows.get(eventId);
      if (row) {
        row.status = "acked";
      }
    }
  }

  async markPermanentFailures(
    eventIds: string[],
    errorMessage: string,
  ): Promise<void> {
    for (const eventId of eventIds) {
      const row = this.rows.get(eventId);
      if (row) {
        row.status = "failed_permanent";
        row.lastError = errorMessage;
      }
    }
  }

  async markRetryableFailures(
    failures: Array<{
      eventId: string;
      nextAttemptAt: string;
      retryCount: number;
      errorMessage: string;
    }>,
  ): Promise<void> {
    for (const failure of failures) {
      const row = this.rows.get(failure.eventId);
      if (row) {
        row.status = "failed_retryable";
        row.retryCount = failure.retryCount;
        row.nextAttemptAt = failure.nextAttemptAt;
        row.lastError = failure.errorMessage;
      }
    }
  }

  async markSending(eventIds: string[]): Promise<void> {
    for (const eventId of eventIds) {
      const row = this.rows.get(eventId);
      if (row) {
        row.status = "sending";
      }
    }
  }

  async pruneExpired(cutoffIso: string): Promise<void> {
    for (const [eventId, row] of this.rows.entries()) {
      if (row.recordedAt < cutoffIso) {
        this.rows.delete(eventId);
      }
    }
  }

  async reserveSequenceNo(): Promise<number> {
    this.sequenceNo += 1;
    return this.sequenceNo;
  }

  async resetSendingToPending(eventIds?: string[]): Promise<void> {
    if (eventIds !== undefined && eventIds.length === 0) {
      return;
    }
    const targetIds = eventIds ? new Set(eventIds) : null;
    for (const row of this.rows.values()) {
      if (row.status === "sending" && (!targetIds || targetIds.has(row.eventId))) {
        row.status = "pending";
      }
    }
  }

  snapshot(): QueueEventRow[] {
    return [...this.rows.values()].sort(
      (left, right) => left.sequenceNo - right.sequenceNo,
    );
  }
}

function createStoredRow(
  sequenceNo: number,
  overrides?: Partial<QueueEventRow>,
): QueueEventRow {
  const payload: DriverLocationHeartbeatEnvelope = {
    eventId: `device-001:${sequenceNo}`,
    deviceId: "device-001",
    driverId: "driver-001",
    vehicleId: null,
    taskId: "task-001",
    sequenceNo,
    recordedAt: "2026-06-20T08:00:00.000Z",
    lat: 25.03,
    lng: 121.56,
    accuracyM: 8,
    workState: "on_trip",
    appState: "foreground",
    transportMode: "foreground",
    networkType: "unknown",
  };

  return {
    eventId: payload.eventId,
    sequenceNo,
    status: "pending",
    recordedAt: payload.recordedAt,
    workState: payload.workState,
    minuteBucket: "2026-06-20T08:00",
    retryCount: 0,
    isIncident: false,
    isKeyEvent: false,
    payload,
    nextAttemptAt: null,
    lastError: null,
    ...overrides,
  };
}

describe("driver location offline queue", () => {
  let now = new Date("2026-06-20T08:00:00.000Z");
  let store: MemoryQueueStore;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();

    store = new MemoryQueueStore();
    getDriverDeviceId.mockResolvedValue("device-001");
    getDriverId.mockReturnValue("driver-001");
    isDriverIdentityProvisioned.mockReturnValue(true);
    getDriverSessionEpoch.mockReturnValue(1);
    subscribeDriverSessionEpoch.mockReturnValue(() => {});
    recoverDriverSessionFromApiError.mockResolvedValue(false);
    recordDriverLocationBatch.mockImplementation(async (request) => ({
      items: request.items.map((item) => ({
        eventId: item.eventId,
        accepted: true,
        duplicate: false,
        currentLocationUpdated: true,
        serverReceivedAt: now.toISOString(),
      })),
    }));

    const queueModule = await import("../../lib/driver-location-offline-queue");
    await queueModule.__resetDriverLocationOfflineQueueForTests();
    queueModule.__setDriverLocationQueueStoreFactoryForTests(() => store);
    queueModule.__setDriverLocationQueueNowProviderForTests(() => now);
  });

  afterEach(async () => {
    const queueModule = await import("../../lib/driver-location-offline-queue");
    await queueModule.__resetDriverLocationOfflineQueueForTests();
  });

  it("replays persisted rows in sequence order after a restart reset", async () => {
    const queueModule = await import("../../lib/driver-location-offline-queue");
    await store.enqueue(
      createStoredRow(1, {
        status: "sending",
        workState: "assigned",
        recordedAt: "2026-06-20T08:00:05.000Z",
        payload: {
          ...createStoredRow(1).payload,
          recordedAt: "2026-06-20T08:00:05.000Z",
          workState: "assigned",
        },
      }),
    );
    await store.enqueue(
      createStoredRow(2, {
        recordedAt: "2026-06-20T08:00:04.000Z",
        payload: {
          ...createStoredRow(2).payload,
          recordedAt: "2026-06-20T08:00:04.000Z",
        },
      }),
    );

    await queueModule.__resetDriverLocationOfflineQueueForTests();
    queueModule.__setDriverLocationQueueStoreFactoryForTests(() => store);
    queueModule.__setDriverLocationQueueNowProviderForTests(() => now);
    recordDriverLocationBatch.mockClear();
    recordDriverLocationBatch.mockImplementation(async (request) => ({
      items: request.items.map((item) => ({
        eventId: item.eventId,
        accepted: true,
        duplicate: false,
        currentLocationUpdated: true,
        serverReceivedAt: now.toISOString(),
      })),
    }));

    await queueModule.flushDriverLocationQueue();

    expect(recordDriverLocationBatch).toHaveBeenCalledTimes(1);
    expect(recordDriverLocationBatch.mock.calls[0][0].items.map((item) => item.sequenceNo)).toEqual([1, 2]);
    expect(store.snapshot()).toHaveLength(0);
  });

  it("applies exponential backoff to retryable failures before replaying", async () => {
    const queueModule = await import("../../lib/driver-location-offline-queue");
    await store.enqueue(
      createStoredRow(1, {
        recordedAt: "2026-06-20T08:00:10.000Z",
        payload: {
          ...createStoredRow(1).payload,
          recordedAt: "2026-06-20T08:00:10.000Z",
          appState: "background",
          transportMode: "background",
        },
      }),
    );

    await queueModule.__resetDriverLocationOfflineQueueForTests();
    queueModule.__setDriverLocationQueueStoreFactoryForTests(() => store);
    queueModule.__setDriverLocationQueueNowProviderForTests(() => now);
    recordDriverLocationBatch.mockClear();
    recordDriverLocationBatch
      .mockRejectedValueOnce(new Error("API error 503: unavailable"))
      .mockImplementation(async (request) => ({
        items: request.items.map((item) => ({
          eventId: item.eventId,
          accepted: true,
          duplicate: false,
          currentLocationUpdated: true,
          serverReceivedAt: now.toISOString(),
        })),
      }));
    await queueModule.flushDriverLocationQueue();

    expect(store.snapshot()[0]).toMatchObject({
      status: "failed_retryable",
      retryCount: 1,
      nextAttemptAt: "2026-06-20T08:00:10.000Z",
    });

    await queueModule.flushDriverLocationQueue();
    expect(recordDriverLocationBatch).toHaveBeenCalledTimes(1);

    now = new Date("2026-06-20T08:00:10.000Z");
    await queueModule.flushDriverLocationQueue();
    expect(recordDriverLocationBatch).toHaveBeenCalledTimes(2);
    expect(store.snapshot()).toHaveLength(0);
  });

  it("sanitizes sensitive tokens in last_error when location batch fails", async () => {
    const queueModule = await import("../../lib/driver-location-offline-queue");
    getDriverDeviceId.mockResolvedValue("device-001");
    getDriverId.mockReturnValue("DRV-001");

    const store = new MemoryQueueStore();
    const now = new Date("2026-06-20T08:00:00.000Z");

    await queueModule.__resetDriverLocationOfflineQueueForTests();
    queueModule.__setDriverLocationQueueStoreFactoryForTests(() => store);
    queueModule.__setDriverLocationQueueNowProviderForTests(() => now);

    await queueModule.enqueueDriverLocationEvent({
      taskId: "task-001",
      recordedAt: now.toISOString(),
      lat: 25.03,
      lng: 121.56,
      accuracyM: 5,
      workState: "on_trip",
      appState: "foreground",
      transportMode: "foreground",
      networkType: "cellular",
    });

    recordDriverLocationBatch.mockRejectedValueOnce(
      new Error("Batch failed Bearer eyJhbGciOiJIUzI1NiJ9.test and accessToken=secret-token-123"),
    );

    await queueModule.flushDriverLocationQueue();
    const lastErr = store.snapshot()[0]?.lastError;
    expect(lastErr).toBeTypeOf("string");
    expect(lastErr ?? "").not.toContain("secret-token-123");
    expect(lastErr ?? "").not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(lastErr ?? "").toContain("[REDACTED]");
  });

  it("P1-1b: pins source driverId before async awaits during enqueue and rejects missing identity", async () => {
    const queueModule = await import("../../lib/driver-location-offline-queue");
    let currentDriver = "drv-a";
    let provisioned = true;
    let epoch = 1;
    getDriverId.mockImplementation(() => {
      if (!provisioned) throw new Error("not provisioned");
      return currentDriver;
    });
    isDriverIdentityProvisioned.mockImplementation(() => provisioned);
    getDriverSessionEpoch.mockImplementation(() => epoch);

    // 1) Missing identity (unprovisioned) rejects before sequence reservation or enqueue.
    provisioned = false;
    const reserveSpy = vi.spyOn(store, "reserveSequenceNo");
    await expect(
      queueModule.enqueueDriverLocationEvent({
        taskId: "task-orphan",
        recordedAt: now.toISOString(),
        lat: 25.033,
        lng: 121.56,
        accuracyM: 5,
        workState: "on_trip",
        appState: "background",
        transportMode: "background",
        networkType: "unknown",
      }),
    ).rejects.toThrow(/not provisioned/i);
    await expect(
      queueModule.enqueueDriverLocationEvent({
        driverId: "   ",
        taskId: "task-blank",
        recordedAt: now.toISOString(),
        lat: 25.033,
        lng: 121.56,
        accuracyM: 5,
        workState: "on_trip",
        appState: "background",
        transportMode: "background",
        networkType: "unknown",
      }),
    ).rejects.toThrow(/missing/i);
    await expect(
      queueModule.enqueueDriverLocationEvent({
        driverId: null,
        taskId: "task-null",
        recordedAt: now.toISOString(),
        lat: 25.033,
        lng: 121.56,
        accuracyM: 5,
        workState: "on_trip",
        appState: "background",
        transportMode: "background",
        networkType: "unknown",
      }),
    ).rejects.toThrow(/missing/i);
    expect(reserveSpy).not.toHaveBeenCalled();
    expect(store.snapshot()).toHaveLength(0);

    // 2) Implicit enqueue under Driver A switched to Driver B mid-deviceId lookup stays pinned to A.
    provisioned = true;
    currentDriver = "drv-a";
    let releaseDeviceId!: (value: string) => void;
    let enteredDeviceId!: () => void;
    const deviceIdReady = new Promise<void>((resolve) => {
      enteredDeviceId = resolve;
    });
    getDriverDeviceId.mockImplementationOnce(() => {
      enteredDeviceId();
      return new Promise<string>((resolve) => {
        releaseDeviceId = resolve;
      });
    });

    const enqueuePromise = queueModule.enqueueDriverLocationEvent({
      taskId: "task-a",
      vehicleId: "VEH-a",
      recordedAt: now.toISOString(),
      lat: 25.033,
      lng: 121.56,
      accuracyM: 5,
      workState: "on_trip",
      appState: "background",
      transportMode: "background",
      networkType: "unknown",
    });
    await deviceIdReady;

    // Logout A and sign in B before deviceId resolves.
    provisioned = false;
    epoch += 1;
    currentDriver = "drv-b";
    provisioned = true;
    epoch += 1;
    releaseDeviceId("device-shared");

    const saved = await enqueuePromise;
    expect(saved.driverId).toBe("drv-a");
    expect(store.snapshot()).toHaveLength(1);
    expect(store.snapshot()[0]?.payload.driverId).toBe("drv-a");

    // Flushing as B sends 0 rows and keeps A's row intact.
    await queueModule.flushDriverLocationQueue();
    expect(recordDriverLocationBatch).not.toHaveBeenCalled();
    expect(store.snapshot()).toHaveLength(1);

    // Switching back to A replays A's row cleanly.
    currentDriver = "drv-a";
    epoch += 1;
    await queueModule.flushDriverLocationQueue();
    expect(recordDriverLocationBatch).toHaveBeenCalledTimes(1);
    expect(recordDriverLocationBatch.mock.calls[0][0].items).toEqual([
      expect.objectContaining({
        driverId: "drv-a",
        taskId: "task-a",
        vehicleId: "VEH-a",
      }),
    ]);
    expect(store.snapshot()).toHaveLength(0);
  });

  it.each([false, true])(
    "P1-1b: rejects a draft for A before reserving a sequence if the device is signed out or belongs to B (provisioned: %s)",
    async (provisioned) => {
      const queue = await import("../../lib/driver-location-offline-queue");
      const reserve = vi.spyOn(store, "reserveSequenceNo");
      isDriverIdentityProvisioned.mockReturnValue(provisioned);
      getDriverId.mockReturnValue("drv-b");
      await expect(
        queue.enqueueDriverLocationEvent({
          driverId: "drv-a",
          taskId: "task-a",
          recordedAt: now.toISOString(),
          lat: 25.033,
          lng: 121.563,
          accuracyM: 5,
          workState: "on_trip",
          appState: "background",
          transportMode: "background",
          networkType: "unknown",
        }),
      ).rejects.toThrow(/identity/i);
      expect(reserve).not.toHaveBeenCalled();
      expect(store.snapshot()).toHaveLength(0);
      expect(recordDriverLocationBatch).not.toHaveBeenCalled();
    },
  );

  it("P1-1c: isolates flush batches across session switch, markSending, stale 401, and late 200", async () => {
    const queueModule = await import("../../lib/driver-location-offline-queue");
    let currentDriver = "drv-a";
    let provisioned = true;
    let epoch = 1;
    getDriverId.mockImplementation(() => {
      if (!provisioned) throw new Error("not provisioned");
      return currentDriver;
    });
    isDriverIdentityProvisioned.mockImplementation(() => provisioned);
    getDriverSessionEpoch.mockImplementation(() => epoch);

    // Signed-out flush is a safe no-op.
    provisioned = false;
    const readySpy = vi.spyOn(store, "getReadyBatch");
    await queueModule.flushDriverLocationQueue();
    expect(readySpy).not.toHaveBeenCalled();
    expect(recordDriverLocationBatch).not.toHaveBeenCalled();

    // Seed one row for A and one row for B.
    provisioned = true;
    currentDriver = "drv-a";
    await store.enqueue(
      createStoredRow(1, {
        payload: { ...createStoredRow(1).payload, driverId: "drv-a", taskId: "task-a" },
      }),
    );
    await store.enqueue(
      createStoredRow(2, {
        payload: { ...createStoredRow(2).payload, driverId: "drv-b", taskId: "task-b" },
      }),
    );

    // Switch after getReadyBatch (before markSending): no markSending, no HTTP.
    const markSendingSpy = vi.spyOn(store, "markSending");
    const origGetReady = store.getReadyBatch.bind(store);
    readySpy.mockImplementationOnce(async (driverId, limit, nowIso) => {
      const rows = await origGetReady(driverId, limit, nowIso);
      currentDriver = "drv-b";
      epoch += 1;
      return rows;
    });
    await queueModule.flushDriverLocationQueue();
    expect(markSendingSpy).not.toHaveBeenCalled();
    expect(recordDriverLocationBatch).not.toHaveBeenCalled();
    expect(store.snapshot().map((r) => [r.payload.driverId, r.status])).toEqual([
      ["drv-a", "pending"],
      ["drv-b", "pending"],
    ]);

    // Switch after markSending (before HTTP send): A row reset to pending, no HTTP.
    currentDriver = "drv-a";
    epoch += 1;
    const origMarkSending = store.markSending.bind(store);
    markSendingSpy.mockImplementationOnce(async (ids) => {
      await origMarkSending(ids);
      currentDriver = "drv-b";
      epoch += 1;
    });
    await queueModule.flushDriverLocationQueue();
    expect(recordDriverLocationBatch).not.toHaveBeenCalled();
    expect(store.snapshot().map((r) => [r.payload.driverId, r.status])).toEqual([
      ["drv-a", "pending"],
      ["drv-b", "pending"],
    ]);

    // In-flight HTTP 401 for A finishes after switch to B: must NOT call recoverDriverSessionFromApiError; A returns to pending.
    currentDriver = "drv-a";
    epoch += 1;
    let rejectInFlight401!: (error: Error) => void;
    let httpEntered!: () => void;
    const httpReady = new Promise<void>((resolve) => {
      httpEntered = resolve;
    });
    recordDriverLocationBatch.mockImplementationOnce(() => {
      httpEntered();
      return new Promise((_, reject) => {
        rejectInFlight401 = reject;
      });
    });
    const flushA401 = queueModule.flushDriverLocationQueue();
    await httpReady;
    currentDriver = "drv-b";
    epoch += 1;
    rejectInFlight401(new Error("API error 401: expired token for A"));
    await flushA401;
    expect(recoverDriverSessionFromApiError).not.toHaveBeenCalled();
    expect(store.snapshot().map((r) => [r.payload.driverId, r.status])).toEqual([
      ["drv-a", "pending"],
      ["drv-b", "pending"],
    ]);

    // Late HTTP 200 for A finishes after switch to B: deletes ONLY A's row, never B's.
    currentDriver = "drv-a";
    epoch += 1;
    let resolveInFlight200!: (response: DriverLocationHeartbeatBatchResponse) => void;
    let http200Entered!: () => void;
    const http200Ready = new Promise<void>((resolve) => {
      http200Entered = resolve;
    });
    recordDriverLocationBatch.mockImplementationOnce(() => {
      http200Entered();
      return new Promise((resolve) => {
        resolveInFlight200 = resolve;
      });
    });
    const flushA200 = queueModule.flushDriverLocationQueue();
    await http200Ready;
    currentDriver = "drv-b";
    epoch += 1;
    resolveInFlight200({
      items: [
        {
          eventId: "device-001:1",
          accepted: true,
          duplicate: false,
          currentLocationUpdated: true,
          serverReceivedAt: now.toISOString(),
        },
      ],
    });
    await flushA200;
    expect(store.snapshot().map((r) => [r.payload.driverId, r.status])).toEqual([
      ["drv-b", "pending"],
    ]);

    // Now B flushes its own row cleanly.
    await queueModule.flushDriverLocationQueue();
    expect(store.snapshot()).toHaveLength(0);
    expect(recordDriverLocationBatch).toHaveBeenLastCalledWith({
      items: [expect.objectContaining({ driverId: "drv-b", taskId: "task-b" })],
    });
  });

  it("reports a send the phone database refused and sends with the next event", async () => {
    const queueModule = await import("../../lib/driver-location-offline-queue");
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const enqueue = (second: number) =>
      queueModule.enqueueDriverLocationEvent({
        taskId: "task-001",
        recordedAt: `2026-06-20T08:00:0${second}.000Z`,
        lat: 25.03,
        lng: 121.56,
        accuracyM: 8,
        workState: "on_trip",
        appState: "background",
        transportMode: "background",
        networkType: "unknown",
      });

    vi.spyOn(store, "getReadyBatch").mockRejectedValueOnce(
      new Error("database is locked"),
    );
    await enqueue(1);
    await vi.waitFor(() =>
      expect(consoleError).toHaveBeenCalledExactlyOnceWith(
        "Driver location queue flush failed",
        "database is locked",
      ),
    );
    expect(store.snapshot().map((row) => row.status)).toEqual(["pending"]);

    await enqueue(2);
    await vi.waitFor(() => expect(store.snapshot()).toHaveLength(0));
    expect(
      recordDriverLocationBatch.mock.calls.map(([request]) =>
        request.items.map((item) => item.sequenceNo),
      ),
    ).toEqual([[1, 2]]);
    consoleError.mockRestore();
  });

  it("compresses oversized queues while preserving key state changes and minute samples", async () => {
    const queueModule = await import("../../lib/driver-location-offline-queue");
    recordDriverLocationBatch.mockImplementation(() => new Promise(() => {}));

    for (let index = 0; index < 5_002; index += 1) {
      const minute = String(index % 3).padStart(2, "0");
      await queueModule.enqueueDriverLocationEvent({
        taskId: "task-001",
        recordedAt: `2026-06-20T08:${minute}:00.000Z`,
        lat: 25.03 + index / 10_000,
        lng: 121.56 + index / 10_000,
        accuracyM: 8,
        workState: index === 0 ? "assigned" : index === 1 ? "arrived" : "on_trip",
        appState: "foreground",
        transportMode: "foreground",
        networkType: "unknown",
        preserveKeyEvent: index <= 1,
      });
    }

    const snapshot = store.snapshot();
    expect(snapshot.length).toBeLessThan(5_002);
    expect(snapshot.some((row) => row.workState === "assigned")).toBe(true);
    expect(snapshot.some((row) => row.workState === "arrived")).toBe(true);
    expect(
      new Set(snapshot.map((row) => row.minuteBucket)).size,
    ).toBeGreaterThanOrEqual(3);
  });
});

// Tables of the App version already on drivers' phones, before the sequence
// origin existed. The fresh-install case below also passes on that version,
// which is what keeps this copy honest.
const INSTALLED_VERSION_SCHEMA = `
  CREATE TABLE pending_location_events (
    event_id TEXT PRIMARY KEY NOT NULL,
    sequence_no INTEGER NOT NULL UNIQUE,
    recorded_at TEXT NOT NULL,
    work_state TEXT NOT NULL,
    status TEXT NOT NULL,
    retry_count INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT,
    last_error TEXT,
    is_incident INTEGER NOT NULL DEFAULT 0,
    is_key_event INTEGER NOT NULL DEFAULT 0,
    minute_bucket TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX idx_pending_location_events_ready
  ON pending_location_events (status, next_attempt_at, sequence_no);
  CREATE INDEX idx_pending_location_events_retention
  ON pending_location_events (recorded_at, sequence_no);
  CREATE TABLE queue_metadata (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
  );
`;

/**
 * Stand-in for POST driver-location/batch. Follows recordDriverLocationEvent and
 * recordBatchHeartbeatItem in apps/api: a repeated event id or a repeated
 * (device, sequence) stores nothing and moves no location, yet is still accepted.
 */
class HeartbeatServer {
  readonly stored: DriverLocationHeartbeatEnvelope[] = [];
  readonly acks: DriverLocationHeartbeatAck[] = [];
  currentLocationRecordedAt: string | null = null;
  loseNextResponse = false;

  async recordBatch(
    request: DriverLocationHeartbeatBatchRequest,
  ): Promise<DriverLocationHeartbeatBatchResponse> {
    const items = request.items.map((item): DriverLocationHeartbeatAck => {
      const duplicate = this.stored.some(
        (event) =>
          event.eventId === item.eventId ||
          (event.deviceId === item.deviceId &&
            event.sequenceNo === item.sequenceNo),
      );
      const currentLocationUpdated =
        !duplicate && item.recordedAt > (this.currentLocationRecordedAt ?? "");
      if (!duplicate) {
        this.stored.push(item);
      }
      if (currentLocationUpdated) {
        this.currentLocationRecordedAt = item.recordedAt;
      }
      return {
        eventId: item.eventId,
        accepted: true,
        duplicate,
        currentLocationUpdated,
        serverReceivedAt: item.recordedAt,
      };
    });
    this.acks.push(...items);

    if (this.loseNextResponse) {
      this.loseNextResponse = false;
      throw new Error("Network request failed");
    }
    return { items };
  }
}

describe("driver location sequence numbers in the SQLite store", () => {
  const INSTALL_TIME = Date.parse("2026-12-24T08:00:00.000Z");
  let now: number;
  let documentsDir: string;
  let connections: DatabaseSync[];
  let server: HeartbeatServer;
  let queue: typeof import("../../lib/driver-location-offline-queue");

  const databaseFile = () =>
    path.join(documentsDir, "drts-driver-location-queue.db");

  // Runs the store's own SQL on a real SQLite file through the expo-sqlite calls.
  function connect(name: string) {
    const database = new DatabaseSync(path.join(documentsDir, name));
    connections.push(database);
    return {
      closeAsync: async () => database.close(),
      execAsync: async (sql: string) => database.exec(sql),
      getAllAsync: async (sql: string, params: SQLInputValue[] = []) =>
        database.prepare(sql).all(...params),
      getFirstAsync: async (sql: string, params: SQLInputValue[] = []) =>
        database.prepare(sql).get(...params) ?? null,
      runAsync: async (sql: string, params: SQLInputValue[] = []) =>
        database.prepare(sql).run(...params),
    };
  }

  function inspect<T>(read: (database: DatabaseSync) => T): T {
    const database = new DatabaseSync(databaseFile());
    try {
      return read(database);
    } finally {
      database.close();
    }
  }

  const schema = () =>
    inspect((database) =>
      database
        .prepare("SELECT type, name, sql FROM sqlite_master ORDER BY name")
        .all()
        .map((row) => ({
          ...row,
          sql: String(row.sql ?? "")
            .replace(/\s+/g, " ")
            .replace("IF NOT EXISTS ", ""),
        })),
    );

  const queuedRows = () =>
    inspect((database) =>
      database
        .prepare(
          "SELECT event_id, sequence_no, status FROM pending_location_events ORDER BY sequence_no",
        )
        .all()
        .map((row) => ({ ...row })),
    );

  async function openApp(): Promise<void> {
    vi.resetModules();
    queue = await import("../../lib/driver-location-offline-queue");
    queue.__setDriverLocationQueueNowProviderForTests(() => new Date(now));
  }

  async function closeApp(): Promise<void> {
    await queue.__resetDriverLocationOfflineQueueForTests();
    for (const database of connections.splice(0)) {
      database.close();
    }
  }

  // iOS: the database goes with the App, the Keychain device id stays.
  function removeApp(): void {
    rmSync(documentsDir, { recursive: true, force: true });
    documentsDir = mkdtempSync(path.join(tmpdir(), "drts-driver-queue-"));
  }

  function installOldVersion(
    lastSequenceNo: number,
    pending: QueueEventRow[] = [],
  ): void {
    inspect((database) => {
      database.exec(INSTALLED_VERSION_SCHEMA);
      database
        .prepare("INSERT INTO queue_metadata (key, value) VALUES (?, ?)")
        .run("driver_location_sequence", String(lastSequenceNo));
      for (const row of pending) {
        database
          .prepare(
            `INSERT INTO pending_location_events (
              event_id, sequence_no, recorded_at, work_state, status,
              minute_bucket, payload_json, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            row.eventId,
            row.sequenceNo,
            row.recordedAt,
            row.workState,
            row.status,
            row.minuteBucket,
            JSON.stringify(row.payload),
            row.recordedAt,
          );
      }
    });
  }

  function oldVersionRow(
    sequenceNo: number,
    recordedAtMs: number,
    status: QueueStatus = "pending",
  ): QueueEventRow {
    const recordedAt = new Date(recordedAtMs).toISOString();
    return createStoredRow(sequenceNo, {
      status,
      recordedAt,
      minuteBucket: recordedAt.slice(0, 16),
      payload: { ...createStoredRow(sequenceNo).payload, recordedAt },
    });
  }

  async function recordLocation(): Promise<DriverLocationHeartbeatEnvelope> {
    now += 10_000;
    const event = await queue.enqueueDriverLocationEvent({
      taskId: "task-001",
      recordedAt: new Date(now).toISOString(),
      lat: 25.03,
      lng: 121.56,
      accuracyM: 8,
      workState: "on_trip",
      appState: "foreground",
      transportMode: "foreground",
      networkType: "unknown",
    });
    await queue.flushDriverLocationQueue();
    return event;
  }

  async function recordLocations(
    count: number,
  ): Promise<DriverLocationHeartbeatEnvelope[]> {
    const events: DriverLocationHeartbeatEnvelope[] = [];
    for (let index = 0; index < count; index += 1) {
      events.push(await recordLocation());
    }
    return events;
  }

  function expectAllStoredAsNew(
    events: DriverLocationHeartbeatEnvelope[],
  ): void {
    const ids = events.map((event) => event.eventId);
    expect(
      server.acks
        .filter((ack) => ids.includes(ack.eventId))
        .map((ack) => [ack.eventId, ack.duplicate, ack.currentLocationUpdated]),
    ).toEqual(ids.map((id) => [id, false, true]));
    expect(server.stored).toEqual(expect.arrayContaining(events));
    expect(server.currentLocationRecordedAt).toBe(events.at(-1)?.recordedAt);
    expect(queuedRows()).toEqual([]);
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    now = INSTALL_TIME;
    documentsDir = mkdtempSync(path.join(tmpdir(), "drts-driver-queue-"));
    connections = [];
    server = new HeartbeatServer();
    openDatabaseAsync.mockImplementation(async (name) => connect(name));
    getDriverDeviceId.mockResolvedValue("device-001");
    getDriverId.mockReturnValue("driver-001");
    isDriverIdentityProvisioned.mockReturnValue(true);
    getDriverSessionEpoch.mockReturnValue(1);
    subscribeDriverSessionEpoch.mockReturnValue(() => {});
    recoverDriverSessionFromApiError.mockResolvedValue(false);
    recordDriverLocationBatch.mockImplementation((request) =>
      server.recordBatch(request),
    );
  });

  afterEach(async () => {
    await closeApp();
    rmSync(documentsDir, { recursive: true, force: true });
  });

  it("creates the same tables as the installed version on a fresh install", async () => {
    await openApp();
    await queue.initializeDriverLocationOfflineQueue();
    const freshSchema = schema();
    await closeApp();

    removeApp();
    installOldVersion(0);
    expect(freshSchema).toEqual(schema());
  });

  it("starts a fresh install above the install time and counts up by one", async () => {
    await openApp();
    const events = await recordLocations(3);

    // The first location is recorded 10 s after the test installs the App.
    const firstSequenceNo = INSTALL_TIME + 10_000 + 1;
    expect(events.map((event) => event.sequenceNo)).toEqual([
      firstSequenceNo,
      firstSequenceNo + 1,
      firstSequenceNo + 2,
    ]);
    expect(
      events.every((event) => Number.isSafeInteger(event.sequenceNo)),
    ).toBe(true);
    expect(events[0].eventId).toBe(`device-001:${firstSequenceNo}`);
    expectAllStoredAsNew(events);
  });

  it("stores new locations after a reinstall that kept the device id", async () => {
    // What the version on drivers' phones sent before the App was removed.
    await server.recordBatch({
      items: [1, 2, 3].map(
        (sequenceNo) =>
          oldVersionRow(sequenceNo, INSTALL_TIME - 60_000 + sequenceNo).payload,
      ),
    });

    await openApp();
    const firstInstall = await recordLocations(3);
    expectAllStoredAsNew(firstInstall);

    await closeApp();
    removeApp();
    now += 60_000;
    await openApp();
    const secondInstall = await recordLocations(3);
    expectAllStoredAsNew(secondInstall);
    expect(server.stored).toHaveLength(9);
  });

  it("upgrades with unsent locations, moves the sequence once and never again", async () => {
    const unsent = [
      oldVersionRow(6, INSTALL_TIME - 20_000, "sending"),
      oldVersionRow(7, INSTALL_TIME - 10_000),
    ];
    installOldVersion(7, unsent);
    const installedSchema = schema();

    await openApp();
    await queue.initializeDriverLocationOfflineQueue();
    expect(queuedRows()).toEqual([
      { event_id: "device-001:6", sequence_no: 6, status: "pending" },
      { event_id: "device-001:7", sequence_no: 7, status: "pending" },
    ]);
    expect(schema()).toEqual(installedSchema);

    const [afterUpgrade] = await recordLocations(1);
    expect(afterUpgrade.sequenceNo).toBe(INSTALL_TIME + 1);
    expect(server.stored).toEqual([
      unsent[0].payload,
      unsent[1].payload,
      afterUpgrade,
    ]);
    expect(server.acks.map((ack) => ack.duplicate)).toEqual([
      false,
      false,
      false,
    ]);

    for (const reopen of [1, 2]) {
      await closeApp();
      now += 60 * 60 * 1000;
      await openApp();
      const [event] = await recordLocations(1);
      expect(event.sequenceNo).toBe(afterUpgrade.sequenceNo + reopen);
    }
  });

  it("resends the same event id when the response was lost and the App restarted", async () => {
    await openApp();
    server.loseNextResponse = true;
    const event = await recordLocation();
    expect(queuedRows()).toEqual([
      {
        event_id: event.eventId,
        sequence_no: event.sequenceNo,
        status: "failed_retryable",
      },
    ]);

    await closeApp();
    now += 60_000;
    await openApp();
    await queue.flushDriverLocationQueue();

    expect(server.acks.map((ack) => [ack.eventId, ack.duplicate])).toEqual([
      [event.eventId, false],
      [event.eventId, true],
    ]);
    expect(server.stored).toEqual([event]);
    expect(queuedRows()).toEqual([]);
  });

  it("keeps counting from the stored sequence when the phone clock is behind it", async () => {
    installOldVersion(41);
    now = 0;
    await openApp();
    await queue.initializeDriverLocationOfflineQueue();

    now = INSTALL_TIME;
    const events = await recordLocations(2);
    expect(events.map((event) => event.sequenceNo)).toEqual([42, 43]);
  });

  it("moves neither the sequence nor the marker when the marker cannot be written", async () => {
    installOldVersion(7);
    inspect((database) =>
      database.exec(`
        CREATE TRIGGER refuse_new_metadata BEFORE INSERT ON queue_metadata
        WHEN NEW.key != 'driver_location_sequence'
        BEGIN SELECT RAISE(ABORT, 'disk full'); END;
      `),
    );

    await openApp();
    await expect(queue.initializeDriverLocationOfflineQueue()).rejects.toThrow(
      "disk full",
    );
    await closeApp();
    expect(
      inspect((database) =>
        database
          .prepare("SELECT key, value FROM queue_metadata")
          .all()
          .map((row) => ({ ...row })),
      ),
    ).toEqual([{ key: "driver_location_sequence", value: "7" }]);

    inspect((database) => database.exec("DROP TRIGGER refuse_new_metadata"));
    now += 60_000;
    await openApp();
    const [event] = await recordLocations(1);
    expect(event.sequenceNo).toBeGreaterThan(INSTALL_TIME + 60_000);
  });

  it("filters SQLite ready batches by driver before LIMIT when residual A rows exceed 50", async () => {
    let currentDriver = "drv-a";
    let sessionEpoch = 1;
    const epochListeners = new Set<() => void>();
    getDriverId.mockImplementation(() => currentDriver);
    isDriverIdentityProvisioned.mockReturnValue(true);
    getDriverSessionEpoch.mockImplementation(() => sessionEpoch);
    subscribeDriverSessionEpoch.mockImplementation((listener) => {
      epochListeners.add(listener);
      return () => epochListeners.delete(listener);
    });

    const delivered: Array<{ actor: string; items: DriverLocationHeartbeatEnvelope[] }> = [];
    let failAll = true;
    recordDriverLocationBatch.mockImplementation(async (request) => {
      if (failAll) {
        throw new Error("API error 503: offline");
      }
      if (request.items.some((item) => item.driverId !== currentDriver)) {
        throw new Error("API error 403: DRIVER_IDENTITY_MISMATCH");
      }
      delivered.push({ actor: currentDriver, items: request.items });
      return server.recordBatch(request);
    });

    await openApp();
    await queue.initializeDriverLocationOfflineQueue();

    // Enqueue 55 rows for Driver A while offline.
    const aEvents: DriverLocationHeartbeatEnvelope[] = [];
    for (let i = 0; i < 55; i += 1) {
      now += 1_000;
      aEvents.push(
        await queue.enqueueDriverLocationEvent({
          taskId: "task-a",
          recordedAt: new Date(now).toISOString(),
          lat: 25.033,
          lng: 121.5 + i * 0.0001,
          accuracyM: 5,
          workState: "on_trip",
          appState: "background",
          transportMode: "background",
          networkType: "unknown",
        }),
      );
    }
    await queue.flushDriverLocationQueue();
    expect(queuedRows()).toHaveLength(55);

    // Switch to Driver B after backoff expires; B gets 3 rows.
    now += 120_000;
    failAll = false;
    currentDriver = "drv-b";
    sessionEpoch += 1;
    for (const listener of [...epochListeners]) listener();

    const bEvents: DriverLocationHeartbeatEnvelope[] = [];
    for (let i = 0; i < 3; i += 1) {
      now += 1_000;
      bEvents.push(
        await queue.enqueueDriverLocationEvent({
          taskId: "task-b",
          recordedAt: new Date(now).toISOString(),
          lat: 25.033,
          lng: 121.563 + i * 0.0001,
          accuracyM: 5,
          workState: "on_trip",
          appState: "background",
          transportMode: "background",
          networkType: "unknown",
        }),
      );
    }
    await queue.flushDriverLocationQueue();

    // B must deliver ONLY B's 3 rows despite 55 older ready rows for A.
    const bDelivered = delivered
      .filter((batch) => batch.actor === "drv-b")
      .flatMap((batch) => batch.items);
    expect(bDelivered.map((item) => item.eventId)).toEqual(
      bEvents.map((event) => event.eventId),
    );
    expect(queuedRows()).toHaveLength(55);

    // Switch back to A: two flushes deliver 50 then 5 in strict sequence order.
    currentDriver = "drv-a";
    sessionEpoch += 1;
    for (const listener of [...epochListeners]) listener();
    await queue.flushDriverLocationQueue();
    await queue.flushDriverLocationQueue();

    const aDelivered = delivered
      .filter((batch) => batch.actor === "drv-a")
      .flatMap((batch) => batch.items);
    expect(aDelivered.map((item) => item.eventId)).toEqual(
      aEvents.map((event) => event.eventId),
    );
    expect(
      delivered.every((batch) =>
        batch.items.every((item) => item.driverId === batch.actor),
      ),
    ).toBe(true);
    expect(queuedRows()).toEqual([]);
  });
});
