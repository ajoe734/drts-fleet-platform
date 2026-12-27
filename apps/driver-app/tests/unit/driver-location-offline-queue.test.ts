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
  recoverDriverSessionFromApiError,
  formatDriverError,
} = vi.hoisted(() => ({
  openDatabaseAsync: vi.fn<(name: string) => Promise<unknown>>(),
  recordDriverLocationBatch: vi.fn<
    (request: DriverLocationHeartbeatBatchRequest) => Promise<DriverLocationHeartbeatBatchResponse>
  >(),
  getDriverDeviceId: vi.fn<() => Promise<string>>(),
  getDriverId: vi.fn<() => string>(),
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

  async getReadyBatch(limit: number, nowIso: string): Promise<QueueEventRow[]> {
    return [...this.rows.values()]
      .filter(
        (row) =>
          (row.status === "pending" || row.status === "failed_retryable") &&
          (row.nextAttemptAt == null || row.nextAttemptAt <= nowIso),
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

  async resetSendingToPending(): Promise<void> {
    for (const row of this.rows.values()) {
      if (row.status === "sending") {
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
});
