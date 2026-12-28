import * as SQLite from "expo-sqlite";
import type {
  DriverLocationHeartbeatAck,
  DriverLocationHeartbeatBatchResponse,
  DriverLocationHeartbeatEnvelope,
} from "@drts/contracts";

import * as driverApiClient from "@/lib/api-client";
import { abortOverdueDriverRequests } from "./driver-fetch";

const DRIVER_LOCATION_QUEUE_DB = "drts-driver-location-queue.db";
const FLUSH_INTERVAL_MS = 10_000;
const FLUSH_BATCH_SIZE = 50;
const MAX_BACKOFF_MS = 5 * 60 * 1000;
const RETENTION_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_QUEUE_DEPTH = 5_000;
const SEQUENCE_METADATA_KEY = "driver_location_sequence";
const SEQUENCE_ORIGIN_METADATA_KEY = "driver_location_sequence_origin";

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
};

type QueueEventDraft = Omit<
  DriverLocationHeartbeatEnvelope,
  "deviceId" | "driverId" | "eventId" | "sequenceNo" | "vehicleId"
> & {
  driverId?: string | null;
  preserveKeyEvent?: boolean;
  vehicleId?: string | null;
};

type QueueSessionIdentity = {
  driverId: string | null;
  sessionEpoch: number | null;
};

type QueueStore = {
  close?: () => Promise<void>;
  countActiveRows(): Promise<number>;
  deleteEventIds(eventIds: string[]): Promise<void>;
  enqueue(event: QueueEventRow): Promise<void>;
  getReadyBatch(
    driverId: string,
    limit: number,
    nowIso: string,
  ): Promise<QueueEventRow[]>;
  getRetentionCandidates(): Promise<QueueEventRow[]>;
  initialize(): Promise<void>;
  markAcked(eventIds: string[]): Promise<void>;
  markPermanentFailures(
    eventIds: string[],
    errorMessage: string,
  ): Promise<void>;
  markRetryableFailures(
    failures: Array<{
      eventId: string;
      nextAttemptAt: string;
      retryCount: number;
      errorMessage: string;
    }>,
  ): Promise<void>;
  markSending(eventIds: string[]): Promise<void>;
  pruneExpired(cutoffIso: string): Promise<void>;
  reserveSequenceNo(): Promise<number>;
  resetSendingToPending(eventIds?: string[]): Promise<void>;
};

type QueueStoreFactory = () => QueueStore | Promise<QueueStore>;

let storeFactory: QueueStoreFactory = () =>
  new SQLiteDriverLocationQueueStore();
let storePromise: Promise<QueueStore> | null = null;
let initializePromise: Promise<void> | null = null;
let flushLoop: Promise<void> = Promise.resolve();
let flushTimer: ReturnType<typeof setInterval> | null = null;
let sessionEpochUnsubscribe: (() => void) | null = null;
let nowProvider = () => new Date();

function readProvisionedDriverId(): string | null {
  try {
    if (
      typeof driverApiClient.isDriverIdentityProvisioned === "function" &&
      !driverApiClient.isDriverIdentityProvisioned()
    ) {
      return null;
    }
    if (typeof driverApiClient.getDriverId !== "function") {
      return null;
    }
    const raw = driverApiClient.getDriverId();
    if (typeof raw !== "string") {
      return null;
    }
    return raw.trim() || null;
  } catch {
    return null;
  }
}

function readSessionEpoch(): number | null {
  try {
    return typeof driverApiClient.getDriverSessionEpoch === "function"
      ? driverApiClient.getDriverSessionEpoch()
      : null;
  } catch {
    return null;
  }
}

function readCurrentQueueIdentity(): QueueSessionIdentity {
  const driverId = readProvisionedDriverId();
  return {
    driverId,
    sessionEpoch: driverId === null ? null : readSessionEpoch(),
  };
}

function isSameQueueIdentity(
  left: QueueSessionIdentity,
  right: QueueSessionIdentity,
): boolean {
  return (
    left.driverId === right.driverId && left.sessionEpoch === right.sessionEpoch
  );
}

function resolveEnqueueDriverId(explicitDriverId?: string | null): string {
  const requested =
    typeof explicitDriverId === "string" ? explicitDriverId.trim() : "";
  if (explicitDriverId !== undefined && !requested) {
    throw new Error(
      "Driver identity is missing. Cannot enqueue location event without a driverId.",
    );
  }

  // Pin ownership before the first await. A task can confirm the signed-in
  // driver, but cannot select a different owner for a new location.
  const currentDriverId = readProvisionedDriverId();
  if (!currentDriverId) {
    throw new Error(
      "Driver identity is not provisioned. Cannot enqueue location event without a driverId.",
    );
  }
  if (requested && requested !== currentDriverId) {
    throw new Error("Location event does not match the signed-in driver identity.");
  }
  return currentDriverId;
}

function toMinuteBucket(isoTimestamp: string): string {
  return isoTimestamp.slice(0, 16);
}

function isRetryableApiError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return true;
  }

  const apiMatch = /^API error (\d+):/s.exec(error.message);
  if (!apiMatch) {
    return true;
  }

  const status = Number.parseInt(apiMatch[1], 10);
  return status < 400 || status >= 500 || status === 401 || status === 403;
}

function formatQueueError(error: unknown): string {
  return driverApiClient.formatDriverError(
    error,
    "Unknown driver location queue error.",
  );
}

function buildBackoffMs(retryCount: number): number {
  return Math.min(
    MAX_BACKOFF_MS,
    FLUSH_INTERVAL_MS * 2 ** Math.max(0, Math.min(retryCount - 1, 5)),
  );
}

function addMs(isoTimestamp: string, deltaMs: number): string {
  return new Date(Date.parse(isoTimestamp) + deltaMs).toISOString();
}

function toQueueRow(
  payload: DriverLocationHeartbeatEnvelope,
  preserveKeyEvent: boolean,
): QueueEventRow {
  return {
    eventId: payload.eventId,
    sequenceNo: payload.sequenceNo,
    status: "pending",
    recordedAt: payload.recordedAt,
    workState: payload.workState,
    minuteBucket: toMinuteBucket(payload.recordedAt),
    retryCount: 0,
    isIncident: payload.workState === "incident",
    isKeyEvent: preserveKeyEvent,
    payload,
  };
}

async function getStore(): Promise<QueueStore> {
  if (!storePromise) {
    storePromise = Promise.resolve(storeFactory());
  }

  return storePromise;
}

async function compressQueueIfNeeded(): Promise<void> {
  const store = await getStore();
  const count = await store.countActiveRows();
  if (count <= MAX_QUEUE_DEPTH) {
    return;
  }

  const rows = await store.getRetentionCandidates();
  const keepIds = new Set<string>();
  const minuteBucketsKept = new Set<string>();
  const previousStateByDriver = new Map<
    string,
    DriverLocationHeartbeatEnvelope["workState"]
  >();

  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row.isKeyEvent || row.isIncident || row.status === "sending") {
      keepIds.add(row.eventId);
      continue;
    }

    const driverBucketKey = `${row.payload.driverId}:${row.minuteBucket}`;
    if (!minuteBucketsKept.has(driverBucketKey)) {
      keepIds.add(row.eventId);
      minuteBucketsKept.add(driverBucketKey);
    }
  }

  for (const row of rows) {
    const rowDriverId = row.payload.driverId;
    if (previousStateByDriver.get(rowDriverId) !== row.workState) {
      keepIds.add(row.eventId);
      previousStateByDriver.set(rowDriverId, row.workState);
    }
  }

  const deleteIds = rows
    .filter((row) => !keepIds.has(row.eventId))
    .map((row) => row.eventId);
  if (deleteIds.length > 0) {
    await store.deleteEventIds(deleteIds);
  }
}

async function ensureInitialized(): Promise<void> {
  if (!initializePromise) {
    initializePromise = (async () => {
      const store = await getStore();
      await store.initialize();
      await store.resetSendingToPending();
      await store.pruneExpired(
        new Date(nowProvider().getTime() - RETENTION_WINDOW_MS).toISOString(),
      );
      await compressQueueIfNeeded();
      if (
        !sessionEpochUnsubscribe &&
        typeof driverApiClient.subscribeDriverSessionEpoch === "function"
      ) {
        sessionEpochUnsubscribe = driverApiClient.subscribeDriverSessionEpoch(
          () => {
            if (readProvisionedDriverId() !== null) {
              startFlush();
            }
          },
        );
      }
      if (!flushTimer) {
        flushTimer = setInterval(() => {
          startFlush();
        }, FLUSH_INTERVAL_MS);
      }
    })();
  }

  await initializePromise;
}

async function applyFlushResponse(
  rows: QueueEventRow[],
  response: DriverLocationHeartbeatBatchResponse,
): Promise<void> {
  const store = await getStore();
  const ackById = new Map<string, DriverLocationHeartbeatAck>();
  for (const ack of response.items) {
    ackById.set(ack.eventId, ack);
  }

  const ackedIds: string[] = [];
  const retryableFailures: Array<{
    eventId: string;
    nextAttemptAt: string;
    retryCount: number;
    errorMessage: string;
  }> = [];

  const nowIso = nowProvider().toISOString();
  for (const row of rows) {
    const ack = ackById.get(row.eventId);
    if (ack?.accepted) {
      ackedIds.push(row.eventId);
      continue;
    }

    const nextRetryCount = row.retryCount + 1;
    retryableFailures.push({
      eventId: row.eventId,
      retryCount: nextRetryCount,
      nextAttemptAt: addMs(nowIso, buildBackoffMs(nextRetryCount)),
      errorMessage: "Heartbeat batch response did not acknowledge this event.",
    });
  }

  if (ackedIds.length > 0) {
    await store.markAcked(ackedIds);
    await store.deleteEventIds(ackedIds);
  }

  if (retryableFailures.length > 0) {
    await store.markRetryableFailures(retryableFailures);
  }
}

async function failBatch(rows: QueueEventRow[], error: unknown): Promise<void> {
  const store = await getStore();
  const nowIso = nowProvider().toISOString();
  const errorMessage = formatQueueError(error);

  if (!isRetryableApiError(error)) {
    await store.markPermanentFailures(
      rows.map((row) => row.eventId),
      errorMessage,
    );
    return;
  }

  await store.markRetryableFailures(
    rows.map((row) => {
      const retryCount = row.retryCount + 1;
      return {
        eventId: row.eventId,
        retryCount,
        nextAttemptAt: addMs(nowIso, buildBackoffMs(retryCount)),
        errorMessage,
      };
    }),
  );
}

export async function initializeDriverLocationOfflineQueue(): Promise<void> {
  await ensureInitialized();
}

/**
 * Sends one batch after the sends already under way. Timers do not run while
 * the App is in the background, so each call also ends requests that have had
 * no answer for too long; their batch then goes back to waiting for a retry.
 */
export function flushDriverLocationQueue(): Promise<void> {
  abortOverdueDriverRequests();
  flushLoop = flushLoop
    .catch(() => undefined)
    .then(async () => {
      await ensureInitialized();

      const store = await getStore();
      await store.pruneExpired(
        new Date(nowProvider().getTime() - RETENTION_WINDOW_MS).toISOString(),
      );

      const selectedIdentity = readCurrentQueueIdentity();
      if (!selectedIdentity.driverId) {
        return;
      }

      const nowIso = nowProvider().toISOString();
      const batch = await store.getReadyBatch(
        selectedIdentity.driverId,
        FLUSH_BATCH_SIZE,
        nowIso,
      );
      const ownedBatch = batch.filter(
        (row) => row.payload.driverId === selectedIdentity.driverId,
      );
      if (ownedBatch.length === 0) {
        return;
      }

      if (!isSameQueueIdentity(selectedIdentity, readCurrentQueueIdentity())) {
        return;
      }

      const batchEventIds = ownedBatch.map((row) => row.eventId);
      await store.markSending(batchEventIds);

      let requestDispatched = false;
      try {
        if (
          !isSameQueueIdentity(selectedIdentity, readCurrentQueueIdentity())
        ) {
          await store.resetSendingToPending(batchEventIds);
          return;
        }
        const driverClient = driverApiClient.getDriverClient();
        if (
          !isSameQueueIdentity(selectedIdentity, readCurrentQueueIdentity())
        ) {
          await store.resetSendingToPending(batchEventIds);
          return;
        }
        requestDispatched = true;
        const response = await driverClient.recordDriverLocationBatch({
          items: ownedBatch.map((row) => row.payload),
        });
        await applyFlushResponse(ownedBatch, response);
      } catch (error) {
        const stillSameIdentity = isSameQueueIdentity(
          selectedIdentity,
          readCurrentQueueIdentity(),
        );
        if (!requestDispatched) {
          await store.resetSendingToPending(batchEventIds).catch(() => undefined);
          if (stillSameIdentity) {
            throw error;
          }
          return;
        }
        if (stillSameIdentity) {
          await driverApiClient
            .recoverDriverSessionFromApiError(error)
            .catch(() => false);
          await failBatch(ownedBatch, error);
        } else if (isRetryableApiError(error)) {
          await store.resetSendingToPending(batchEventIds);
        } else {
          await failBatch(ownedBatch, error);
        }
      }

      await compressQueueIfNeeded();
    });

  return flushLoop;
}

function startFlush(): void {
  flushDriverLocationQueue().catch((error: unknown) => {
    console.error(
      "Driver location queue flush failed",
      formatQueueError(error),
    );
  });
}

/** Resolves once the event is stored on the phone; sending goes on without it. */
export async function enqueueDriverLocationEvent(
  draft: QueueEventDraft,
): Promise<DriverLocationHeartbeatEnvelope> {
  const driverId = resolveEnqueueDriverId(draft.driverId);

  await ensureInitialized();

  const store = await getStore();
  const deviceId = await driverApiClient.getDriverDeviceId();
  const sequenceNo = await store.reserveSequenceNo();
  const eventId = `${deviceId}:${sequenceNo}`;

  const payload: DriverLocationHeartbeatEnvelope = {
    ...draft,
    vehicleId: draft.vehicleId ?? null,
    deviceId,
    driverId,
    eventId,
    sequenceNo,
  };

  await store.enqueue(toQueueRow(payload, draft.preserveKeyEvent === true));
  await compressQueueIfNeeded();
  if (readProvisionedDriverId() === driverId) {
    startFlush();
  }

  return payload;
}

export async function __resetDriverLocationOfflineQueueForTests(): Promise<void> {
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
  if (sessionEpochUnsubscribe) {
    sessionEpochUnsubscribe();
    sessionEpochUnsubscribe = null;
  }

  initializePromise = null;
  storePromise = null;
  flushLoop = Promise.resolve();
  nowProvider = () => new Date();
}

export function __setDriverLocationQueueStoreFactoryForTests(
  factory: QueueStoreFactory,
): void {
  storeFactory = factory;
}

export function __setDriverLocationQueueNowProviderForTests(
  provider: () => Date,
): void {
  nowProvider = provider;
}

class SQLiteDriverLocationQueueStore implements QueueStore {
  private databasePromise: Promise<SQLite.SQLiteDatabase> | null = null;

  async close(): Promise<void> {
    const database = await this.getDatabase();
    await database.closeAsync();
  }

  async countActiveRows(): Promise<number> {
    const database = await this.getDatabase();
    const row = await database.getFirstAsync<{ count: number }>(
      "SELECT COUNT(*) AS count FROM pending_location_events WHERE status != 'acked'",
    );
    return row?.count ?? 0;
  }

  async deleteEventIds(eventIds: string[]): Promise<void> {
    if (eventIds.length === 0) {
      return;
    }

    const database = await this.getDatabase();
    const placeholders = eventIds.map(() => "?").join(", ");
    await database.runAsync(
      `DELETE FROM pending_location_events WHERE event_id IN (${placeholders})`,
      eventIds,
    );
  }

  async enqueue(event: QueueEventRow): Promise<void> {
    const database = await this.getDatabase();
    await database.runAsync(
      `INSERT INTO pending_location_events (
        event_id,
        sequence_no,
        recorded_at,
        work_state,
        status,
        retry_count,
        next_attempt_at,
        last_error,
        is_incident,
        is_key_event,
        minute_bucket,
        payload_json,
        updated_at
      ) VALUES (?, ?, ?, ?, 'pending', 0, NULL, NULL, ?, ?, ?, ?, ?)`,
      [
        event.eventId,
        event.sequenceNo,
        event.recordedAt,
        event.workState,
        event.isIncident ? 1 : 0,
        event.isKeyEvent ? 1 : 0,
        event.minuteBucket,
        JSON.stringify(event.payload),
        nowProvider().toISOString(),
      ],
    );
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

    const database = await this.getDatabase();
    const rows = await database.getAllAsync<{
      event_id: string;
      sequence_no: number;
      recorded_at: string;
      work_state: DriverLocationHeartbeatEnvelope["workState"];
      status: QueueStatus;
      retry_count: number;
      is_incident: number;
      is_key_event: number;
      minute_bucket: string;
      payload_json: string;
    }>(
      `SELECT
        event_id,
        sequence_no,
        recorded_at,
        work_state,
        status,
        retry_count,
        is_incident,
        is_key_event,
        minute_bucket,
        payload_json
      FROM pending_location_events
      WHERE status IN ('pending', 'failed_retryable')
        AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
        AND CASE
              WHEN json_valid(payload_json)
              THEN json_extract(payload_json, '$.driverId')
              ELSE NULL
            END = ?
      ORDER BY sequence_no ASC
      LIMIT ?`,
      [nowIso, normalizedDriverId, limit],
    );

    return rows.map((row) => ({
      eventId: row.event_id,
      sequenceNo: row.sequence_no,
      recordedAt: row.recorded_at,
      workState: row.work_state,
      status: row.status,
      retryCount: row.retry_count,
      isIncident: row.is_incident === 1,
      isKeyEvent: row.is_key_event === 1,
      minuteBucket: row.minute_bucket,
      payload: JSON.parse(row.payload_json) as DriverLocationHeartbeatEnvelope,
    }));
  }

  async getRetentionCandidates(): Promise<QueueEventRow[]> {
    const database = await this.getDatabase();
    const rows = await database.getAllAsync<{
      event_id: string;
      sequence_no: number;
      recorded_at: string;
      work_state: DriverLocationHeartbeatEnvelope["workState"];
      status: QueueStatus;
      retry_count: number;
      is_incident: number;
      is_key_event: number;
      minute_bucket: string;
      payload_json: string;
    }>(
      `SELECT
        event_id,
        sequence_no,
        recorded_at,
        work_state,
        status,
        retry_count,
        is_incident,
        is_key_event,
        minute_bucket,
        payload_json
      FROM pending_location_events
      WHERE status != 'acked'
      ORDER BY sequence_no ASC`,
    );

    return rows.map((row) => ({
      eventId: row.event_id,
      sequenceNo: row.sequence_no,
      recordedAt: row.recorded_at,
      workState: row.work_state,
      status: row.status,
      retryCount: row.retry_count,
      isIncident: row.is_incident === 1,
      isKeyEvent: row.is_key_event === 1,
      minuteBucket: row.minute_bucket,
      payload: JSON.parse(row.payload_json) as DriverLocationHeartbeatEnvelope,
    }));
  }

  async initialize(): Promise<void> {
    const database = await this.getDatabase();
    await database.execAsync(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS pending_location_events (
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
      CREATE INDEX IF NOT EXISTS idx_pending_location_events_ready
      ON pending_location_events (status, next_attempt_at, sequence_no);
      CREATE INDEX IF NOT EXISTS idx_pending_location_events_retention
      ON pending_location_events (recorded_at, sequence_no);
      CREATE TABLE IF NOT EXISTS queue_metadata (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      );
    `);
    await this.ensureSequenceOrigin(database);
  }

  async markAcked(eventIds: string[]): Promise<void> {
    if (eventIds.length === 0) {
      return;
    }

    const database = await this.getDatabase();
    const placeholders = eventIds.map(() => "?").join(", ");
    await database.runAsync(
      `UPDATE pending_location_events
      SET status = 'acked', updated_at = ?
      WHERE event_id IN (${placeholders})`,
      [nowProvider().toISOString(), ...eventIds],
    );
  }

  async markPermanentFailures(
    eventIds: string[],
    errorMessage: string,
  ): Promise<void> {
    if (eventIds.length === 0) {
      return;
    }

    const database = await this.getDatabase();
    const placeholders = eventIds.map(() => "?").join(", ");
    await database.runAsync(
      `UPDATE pending_location_events
      SET status = 'failed_permanent',
          last_error = ?,
          updated_at = ?
      WHERE event_id IN (${placeholders})`,
      [errorMessage, nowProvider().toISOString(), ...eventIds],
    );
  }

  async markRetryableFailures(
    failures: Array<{
      eventId: string;
      nextAttemptAt: string;
      retryCount: number;
      errorMessage: string;
    }>,
  ): Promise<void> {
    const database = await this.getDatabase();
    for (const failure of failures) {
      await database.runAsync(
        `UPDATE pending_location_events
        SET status = 'failed_retryable',
            retry_count = ?,
            next_attempt_at = ?,
            last_error = ?,
            updated_at = ?
        WHERE event_id = ?`,
        [
          failure.retryCount,
          failure.nextAttemptAt,
          failure.errorMessage,
          nowProvider().toISOString(),
          failure.eventId,
        ],
      );
    }
  }

  async markSending(eventIds: string[]): Promise<void> {
    if (eventIds.length === 0) {
      return;
    }

    const database = await this.getDatabase();
    const placeholders = eventIds.map(() => "?").join(", ");
    await database.runAsync(
      `UPDATE pending_location_events
      SET status = 'sending', updated_at = ?
      WHERE event_id IN (${placeholders})`,
      [nowProvider().toISOString(), ...eventIds],
    );
  }

  async pruneExpired(cutoffIso: string): Promise<void> {
    const database = await this.getDatabase();
    await database.runAsync(
      `DELETE FROM pending_location_events
      WHERE recorded_at < ?`,
      [cutoffIso],
    );
  }

  async reserveSequenceNo(): Promise<number> {
    const database = await this.getDatabase();
    await database.execAsync("BEGIN IMMEDIATE");
    try {
      const metadata = await database.getFirstAsync<{ value: string }>(
        "SELECT value FROM queue_metadata WHERE key = ?",
        [SEQUENCE_METADATA_KEY],
      );
      const nextSequenceNo = Number.parseInt(metadata?.value ?? "0", 10) + 1;
      await database.runAsync(
        `INSERT INTO queue_metadata (key, value)
        VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        [SEQUENCE_METADATA_KEY, String(nextSequenceNo)],
      );
      await database.execAsync("COMMIT");
      return nextSequenceNo;
    } catch (error) {
      await database.execAsync("ROLLBACK");
      throw error;
    }
  }

  async resetSendingToPending(eventIds?: string[]): Promise<void> {
    if (eventIds !== undefined && eventIds.length === 0) {
      return;
    }

    const database = await this.getDatabase();
    if (eventIds === undefined) {
      await database.runAsync(
        `UPDATE pending_location_events
        SET status = 'pending', updated_at = ?
        WHERE status = 'sending'`,
        [nowProvider().toISOString()],
      );
      return;
    }

    const placeholders = eventIds.map(() => "?").join(", ");
    await database.runAsync(
      `UPDATE pending_location_events
      SET status = 'pending', updated_at = ?
      WHERE status = 'sending' AND event_id IN (${placeholders})`,
      [nowProvider().toISOString(), ...eventIds],
    );
  }

  /**
   * Removing the App on iOS deletes this database but keeps the device id in the
   * Keychain, so counting from 1 again would reuse sequence numbers the server
   * already stored: it accepts those as duplicates and the new locations are
   * lost. Each database therefore moves its sequence past the current time once.
   */
  private async ensureSequenceOrigin(
    database: SQLite.SQLiteDatabase,
  ): Promise<void> {
    await database.execAsync("BEGIN IMMEDIATE");
    try {
      const origin = await database.getFirstAsync<{ value: string }>(
        "SELECT value FROM queue_metadata WHERE key = ?",
        [SEQUENCE_ORIGIN_METADATA_KEY],
      );
      if (!origin) {
        const metadata = await database.getFirstAsync<{ value: string }>(
          "SELECT value FROM queue_metadata WHERE key = ?",
          [SEQUENCE_METADATA_KEY],
        );
        const sequenceOrigin = String(
          Math.max(
            Number.parseInt(metadata?.value ?? "0", 10),
            nowProvider().getTime(),
          ),
        );
        await database.runAsync(
          `INSERT INTO queue_metadata (key, value)
          VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          [SEQUENCE_METADATA_KEY, sequenceOrigin],
        );
        await database.runAsync(
          "INSERT INTO queue_metadata (key, value) VALUES (?, ?)",
          [SEQUENCE_ORIGIN_METADATA_KEY, sequenceOrigin],
        );
      }
      await database.execAsync("COMMIT");
    } catch (error) {
      await database.execAsync("ROLLBACK");
      throw error;
    }
  }

  private async getDatabase(): Promise<SQLite.SQLiteDatabase> {
    if (!this.databasePromise) {
      this.databasePromise = SQLite.openDatabaseAsync(DRIVER_LOCATION_QUEUE_DB);
    }

    return this.databasePromise;
  }
}
