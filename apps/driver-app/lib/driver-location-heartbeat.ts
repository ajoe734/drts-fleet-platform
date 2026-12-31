import { getDriverLocale } from "./driver-locale";
import type {
  DriverLocationHeartbeatEnvelope,
  DriverTaskRecord,
} from "@drts/contracts";
import * as Location from "expo-location";
import * as TaskManager from "expo-task-manager";
import type { TaskManagerTaskBody } from "expo-task-manager";
import { PAX_REVIEW_TRACK } from "@drts/api-client";

import * as driverApiClient from "@/lib/api-client";
import {
  formatDriverError,
  sanitizeLogMessage,
} from "@/lib/api-client";
import {
  enqueueDriverLocationEvent,
  initializeDriverLocationOfflineQueue,
} from "@/lib/driver-location-offline-queue";

const DRIVER_LOCATION_TASK_NAME = "drts-driver-location-heartbeat";
const LOCATION_SAMPLE_BOUNDARY_KEY = "drts.driver.locationSampleBoundary";
// Keep both sides of a handoff small enough for a single SecureStore value.
const RECENT_SAMPLE_LIMIT = 16;
const PREVIOUS_SESSION_LIMIT = 8;
const HEARTBEAT_INTERVAL_MS = 15_000;
const TRACKED_TASK_STATUSES = new Set([
  "accepted",
  "enroute_pickup",
  "arrived_pickup",
  "on_trip",
  "proof_pending",
]);

type HeartbeatLocationUpdate = {
  latitude: number;
  longitude: number;
  accuracyM: number | null;
  recordedAt: string;
};

type HeartbeatListener = (update: HeartbeatLocationUpdate) => void;

export type HeartbeatBlockReason =
  | "LOCATION_PERMISSION_DENIED"
  | "BACKGROUND_LOCATION_REQUIRED";

export type HeartbeatSyncResult = {
  status: "idle" | "active" | "permission_denied" | "error";
  message: string | null;
  latestUpdate: HeartbeatLocationUpdate | null;
  /**
   * Set when `status` is `permission_denied` to distinguish a missing
   * foreground permission (`LOCATION_PERMISSION_DENIED`) from a missing
   * background permission that blocks `online_available` per SA §6.3
   * (`BACKGROUND_LOCATION_REQUIRED`).
   */
  reason?: HeartbeatBlockReason;
};

type HeartbeatTransportMode = "none" | "foreground" | "background";
type HeartbeatAssignment = Pick<DriverTaskRecord, "taskId" | "driverId"> & {
  status?: string | null;
  vehicleId?: string | null;
};

type HeartbeatTrackingContext = {
  taskId: string | null;
  vehicleId: string | null;
  taskStatus: string | null;
};

type TrackingTarget = HeartbeatTrackingContext & {
  session: DriverSessionIdentity;
  requireBackground: boolean;
  /** False for automatic checks: they read the permission but never ask. */
  mayRequestPermissions: boolean;
};

type DriverSessionIdentity = {
  sessionEpoch: number | null;
  driverId: string;
};

type PermissionSnapshot = {
  foregroundGranted: boolean;
  backgroundGranted: boolean;
};

type InFlightApply = {
  epoch: number;
  target: TrackingTarget;
  promise: Promise<HeartbeatSyncResult>;
  recheckPermissionsAfterSettle: boolean;
  recheckMayRequestPermissions: boolean;
};

type SettledApply =
  | {
      epoch: number;
      target: TrackingTarget;
      outcome: "result";
      result: HeartbeatSyncResult;
    }
  | {
      epoch: number;
      target: TrackingTarget;
      outcome: "error";
      error: unknown;
    };

const listeners = new Set<HeartbeatListener>();

let activeTaskId: string | null = null;
let activeVehicleId: string | null = null;
let activeTaskStatus: string | null = null;
let latestUpdate: HeartbeatLocationUpdate | null = null;
let latestUpdateOwnerDriverId: string | null = null;
let heartbeatQueue = Promise.resolve();
let foregroundLocationSubscription: Location.LocationSubscription | null = null;
let transportMode: HeartbeatTransportMode = "none";
let lastHeartbeatQueuedAtMs: number | null = null;
let lastHeartbeatQueuedCoord: { latitude: number; longitude: number } | null =
  null;
let appliedBackgroundCadenceKey: string | null = null;
let trackingMutationEpoch = 0;
let sessionLocationGeneration = 0;
let activeTrackingSession: DriverSessionIdentity | null = null;
let activeTrackingSessionGeneration = 0;
let inFlightApply: InFlightApply | null = null;
let lastSettledApply: SettledApply | null = null;
let protectedCacheClearUnregister: (() => void) | null = null;
let sessionEpochUnsubscribe: (() => void) | null = null;

type SampleKey = [timestampMs: number, coordinateTag: number];
type SampleWindow = [fromMs: number, untilMs: number];

type PersistedLocationSampleBoundary = {
  lastObservedDriverId: string | null;
  lastObservedSampleTimestampMs: number | null;
  priorDriverIdBeforeLogout: string | null;
  priorDriverEndedAtMs: number | null;
  priorDriverLastSampleTimestampMs: number | null;
  driverSwitchMinSampleTimestampMs: number | null;
  driverSwitchPriorSampleMaxTimestampMs: number | null;
  driverSwitchClockCorrected?: boolean;
  registrationTimeMs?: number | null;
  previousSessions?: SampleWindow[];
  observedSamples?: SampleKey[];
  priorSamples?: SampleKey[];
};

type PreHydrationBoundaryEvent =
  | {
      type: "transition";
      driverId: string | null;
      atMs: number;
      registeredAtMs: number | null;
    }
  | { type: "sample"; driverId: string; sample: SampleKey };

type LocationSampleBoundaryStorage = {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
};

let lastObservedDriverId: string | null = null;
let lastObservedSampleTimestampMs: number | null = null;
let priorDriverIdBeforeLogout: string | null = null;
let priorDriverEndedAtMs: number | null = null;
let priorDriverLastSampleTimestampMs: number | null = null;
let driverSwitchMinSampleTimestampMs: number | null = null;
let driverSwitchPriorSampleMaxTimestampMs: number | null = null;
let driverSwitchClockCorrected = false;
let registrationTimeMs: number | null = null;
let previousSessions: SampleWindow[] = [];
let sessionConfirmedInProcess = false;
let observedSamples: SampleKey[] = [];
let priorSamples: SampleKey[] = [];
let boundaryHydrated = false;
let requireFreshSampleOnSignIn = false;
let boundaryHydrationPromise: Promise<void> | null = null;
let preHydrationBoundaryEvents: PreHydrationBoundaryEvent[] = [];
let boundaryPersistPromise: Promise<void> | null = null;
let boundaryPersistDirty = false;
let lastPersistedBoundaryJson: string | null = null;

function resolveDriverStorage(): LocationSampleBoundaryStorage | null {
  try {
    const storage = driverApiClient.driverStorage;
    if (
      storage &&
      typeof storage.getItemAsync === "function" &&
      typeof storage.setItemAsync === "function"
    ) {
      return storage;
    }
    return null;
  } catch {
    return null;
  }
}

function snapshotLocationSampleBoundary(): PersistedLocationSampleBoundary {
  return {
    lastObservedDriverId,
    lastObservedSampleTimestampMs,
    priorDriverIdBeforeLogout,
    priorDriverEndedAtMs,
    priorDriverLastSampleTimestampMs,
    driverSwitchMinSampleTimestampMs,
    driverSwitchPriorSampleMaxTimestampMs,
    driverSwitchClockCorrected,
    registrationTimeMs,
    previousSessions,
    observedSamples,
    priorSamples,
  };
}

// After a clock reset two different fixes can share a millisecond. Use a
// short FNV-1a tag to break that tie without saving a second track of raw
// coordinates. Native callbacks can report different accuracy for one fix.
function coordinateTag(
  point: Pick<HeartbeatLocationUpdate, "latitude" | "longitude">,
): number {
  const coords = `${point.latitude.toFixed(6)},${point.longitude.toFixed(6)}`;
  let tag = 0x811c9dc5;
  for (let i = 0; i < coords.length; i++) {
    tag = Math.imul(tag ^ coords.charCodeAt(i), 0x01000193);
  }
  return tag;
}

function validSampleKeys(keys: unknown): boolean {
  return (
    keys === undefined ||
    (Array.isArray(keys) &&
      keys.length <= RECENT_SAMPLE_LIMIT &&
      keys.every(
        (key) =>
          Array.isArray(key) &&
          key.length === 2 &&
          Number.isSafeInteger(key[0]) &&
          key[0] > 0 &&
          Number.isInteger(key[1]) &&
          key[1] >= -0x80000000 &&
          key[1] <= 0x7fffffff,
      ))
  );
}

function validPreviousSessions(
  sessions: unknown,
  latestEndMs: number | null | undefined,
): boolean {
  if (sessions === undefined) return true;
  if (!Array.isArray(sessions) || sessions.length > PREVIOUS_SESSION_LIMIT) {
    return false;
  }
  // Newest first. A malformed window must never extend past logout or
  // overlap the next session and silently authorize the intervening gap.
  let limit = latestEndMs ?? 0;
  for (const session of sessions) {
    if (!Array.isArray(session) || session.length !== 2) return false;
    const [from, until] = session;
    if (
      !Number.isSafeInteger(from) ||
      !Number.isSafeInteger(until) ||
      from < 0 ||
      from >= until ||
      until > limit
    ) {
      return false;
    }
    limit = from;
  }
  return true;
}

function isValidSampleBoundary(
  value: unknown,
): value is PersistedLocationSampleBoundary {
  if (!value || typeof value !== "object") return false;
  const saved = value as Partial<PersistedLocationSampleBoundary>;
  const validId = (id: unknown) =>
    typeof id === "string" && id.length > 0 && id.trim() === id;
  const signedIn =
    validId(saved.lastObservedDriverId) &&
    saved.priorDriverIdBeforeLogout === null &&
    saved.priorDriverEndedAtMs === null &&
    saved.priorDriverLastSampleTimestampMs === null;
  const signedOut =
    saved.lastObservedDriverId === null &&
    saved.lastObservedSampleTimestampMs === null &&
    validId(saved.priorDriverIdBeforeLogout) &&
    saved.priorDriverEndedAtMs !== null;
  return (
    (signedIn || signedOut) &&
    validPreviousSessions(
      saved.previousSessions,
      saved.priorDriverEndedAtMs ?? saved.driverSwitchMinSampleTimestampMs,
    ) &&
    validSampleKeys(saved.observedSamples) &&
    validSampleKeys(saved.priorSamples) &&
    (saved.driverSwitchClockCorrected === undefined ||
      typeof saved.driverSwitchClockCorrected === "boolean") &&
    (saved.driverSwitchPriorSampleMaxTimestampMs === null ||
      saved.driverSwitchMinSampleTimestampMs !== null) &&
    [
      saved.registrationTimeMs ?? null,
      saved.lastObservedSampleTimestampMs,
      saved.priorDriverEndedAtMs,
      saved.priorDriverLastSampleTimestampMs,
      saved.driverSwitchMinSampleTimestampMs,
      saved.driverSwitchPriorSampleMaxTimestampMs,
    ].every(
      (ms) =>
        ms === null || (typeof ms === "number" && Number.isFinite(ms) && ms > 0),
    )
  );
}

function correctFutureDriverSwitch(now: number): boolean {
  if (
    (driverSwitchMinSampleTimestampMs === null ||
      driverSwitchMinSampleTimestampMs <= now) &&
    (driverSwitchClockCorrected ||
      driverSwitchPriorSampleMaxTimestampMs === null ||
      driverSwitchPriorSampleMaxTimestampMs <= now)
  ) {
    return false;
  }
  // After correction the previous maximum identifies a fix, but can no
  // longer order the two drivers' samples. Never advance the floor again
  // just because the old maximum is still in the future.
  driverSwitchMinSampleTimestampMs = now;
  driverSwitchClockCorrected = true;
  previousSessions = [];
  return true;
}

function rememberCompletedSession(endedAtMs: number) {
  const fromMs = driverSwitchMinSampleTimestampMs ?? 0;
  if (fromMs >= endedAtMs) return;
  previousSessions.unshift([fromMs, endedAtMs]);
  // Evict entire windows, never join two sessions across a signed-out gap.
  if (previousSessions.length > PREVIOUS_SESSION_LIMIT) previousSessions.pop();
}

function beginDriverSwitch(activatedAtMs: number, previousMax: number | null) {
  driverSwitchPriorSampleMaxTimestampMs = previousMax;
  driverSwitchClockCorrected =
    (priorDriverEndedAtMs ?? 0) > activatedAtMs ||
    (previousMax ?? 0) > activatedAtMs;
  previousSessions = [];
  priorSamples = [...observedSamples, ...priorSamples].slice(
    0,
    RECENT_SAMPLE_LIMIT,
  );
  observedSamples = [];
}

function applySessionDriverTransitionInMemory(
  rawNextDriverId: string | null,
  atMs: number,
  registeredAtMs: number | null,
): boolean {
  const nextDriverId = rawNextDriverId?.trim() || null;
  if (nextDriverId === null) {
    if (lastObservedDriverId !== null) {
      // A stale signed-in record and an empty session on startup do not
      // establish that the driver owned the phone until this process began.
      if (sessionConfirmedInProcess) rememberCompletedSession(atMs);
      sessionConfirmedInProcess = false;
      priorDriverIdBeforeLogout = lastObservedDriverId;
      priorDriverEndedAtMs = atMs;
      priorDriverLastSampleTimestampMs = lastObservedSampleTimestampMs;
      lastObservedDriverId = null;
      lastObservedSampleTimestampMs = null;
      return true;
    }
    // An explicit signed-out session differs from the initial, unhydrated
    // state. A missing boundary gives no owner for pre-activation OS fixes.
    if (priorDriverIdBeforeLogout === null) requireFreshSampleOnSignIn = true;
    return false;
  }

  sessionConfirmedInProcess = true;
  // The old logout may never have reached storage. Only a matching
  // registration is a continuation of a persisted signed-in session.
  if (
    lastObservedDriverId === nextDriverId &&
    (registeredAtMs === null || registeredAtMs === registrationTimeMs)
  ) {
    return false;
  }

  const previousDriverId = lastObservedDriverId ?? priorDriverIdBeforeLogout;
  const previousMax =
    lastObservedSampleTimestampMs ?? priorDriverLastSampleTimestampMs;
  const activatedAtMs = registeredAtMs ?? atMs;
  if (previousDriverId !== null && previousDriverId !== nextDriverId) {
    beginDriverSwitch(activatedAtMs, previousMax);
    lastObservedSampleTimestampMs = null;
  } else {
    lastObservedSampleTimestampMs = previousMax;
    if (
      (priorDriverEndedAtMs ?? 0) > activatedAtMs ||
      previousSessions.some(([, until]) => until > activatedAtMs)
    ) {
      // A clock rollback makes the old ranges ambiguous. Exact observations
      // of this driver are still available in observedSamples.
      previousSessions = [];
      driverSwitchClockCorrected = true;
    }
  }

  // A fresh activation starts a new window even for the same driver. A
  // restored legacy session without a registration time can predate startup.
  driverSwitchMinSampleTimestampMs =
    previousDriverId !== null || requireFreshSampleOnSignIn
      ? activatedAtMs
      : registeredAtMs;
  registrationTimeMs = registeredAtMs;
  requireFreshSampleOnSignIn = false;
  priorDriverIdBeforeLogout = null;
  priorDriverEndedAtMs = null;
  priorDriverLastSampleTimestampMs = null;
  lastObservedDriverId = nextDriverId;
  return true;
}

function applyObservedSampleInMemory(
  ownerDriverId: string | null,
  sample: SampleKey,
): boolean {
  const [recordedAtMs, tag] = sample;
  if (
    ownerDriverId === null ||
    ownerDriverId !== lastObservedDriverId ||
    !Number.isFinite(recordedAtMs) ||
    recordedAtMs <= 0
  ) {
    return false;
  }
  if (
    observedSamples.some(([ms, value]) => ms === recordedAtMs && value === tag)
  ) {
    return false;
  }
  observedSamples.unshift(sample);
  if (observedSamples.length > RECENT_SAMPLE_LIMIT) observedSamples.pop();
  lastObservedSampleTimestampMs = Math.max(
    lastObservedSampleTimestampMs ?? 0,
    recordedAtMs,
  );
  return true;
}

function persistLocationSampleBoundaryNow(): void {
  if (!boundaryHydrated) {
    return;
  }
  const storage = resolveDriverStorage();
  if (!storage) {
    return;
  }
  const initialPayload = JSON.stringify(snapshotLocationSampleBoundary());
  if (initialPayload === lastPersistedBoundaryJson) {
    return;
  }
  if (boundaryPersistPromise) {
    boundaryPersistDirty = true;
    return;
  }
  const runPersist = async () => {
    try {
      while (true) {
        boundaryPersistDirty = false;
        const payload = JSON.stringify(snapshotLocationSampleBoundary());
        if (payload === lastPersistedBoundaryJson) {
          break;
        }
        try {
          await storage.setItemAsync(LOCATION_SAMPLE_BOUNDARY_KEY, payload);
          lastPersistedBoundaryJson = payload;
        } catch {
          break;
        }
        if (!boundaryPersistDirty) {
          break;
        }
      }
    } finally {
      boundaryPersistPromise = null;
    }
  };
  boundaryPersistPromise = runPersist();
}

function ensureLocationSampleBoundaryLoaded(): Promise<void> {
  if (boundaryHydrated) {
    return Promise.resolve();
  }
  if (boundaryHydrationPromise) {
    return boundaryHydrationPromise;
  }
  const storage = resolveDriverStorage();
  boundaryHydrationPromise = (async () => {
    try {
      const raw = storage
        ? await storage.getItemAsync(LOCATION_SAMPLE_BOUNDARY_KEY)
        : null;
      if (raw !== null) {
        const saved: unknown = JSON.parse(raw);
        if (!isValidSampleBoundary(saved)) {
          throw new Error("Invalid driver location sample boundary");
        }
        ({
          lastObservedDriverId,
          lastObservedSampleTimestampMs,
          priorDriverIdBeforeLogout,
          priorDriverEndedAtMs,
          priorDriverLastSampleTimestampMs,
          driverSwitchMinSampleTimestampMs,
          driverSwitchPriorSampleMaxTimestampMs,
          driverSwitchClockCorrected = false,
          registrationTimeMs = null,
          previousSessions = [],
          observedSamples = [],
          priorSamples = [],
        } = saved);
        // Older signed-out records already have both ends of the last
        // session, but no list of completed windows.
        if (
          saved.previousSessions === undefined &&
          priorDriverEndedAtMs !== null
        ) {
          rememberCompletedSession(priorDriverEndedAtMs);
        }
        lastPersistedBoundaryJson = JSON.stringify(
          snapshotLocationSampleBoundary(),
        );
      }
    } catch {
      // Ownership is unknown. Sign-in can occur well after process startup.
      // Discard older OS samples while keeping the driver's queued events.
      requireFreshSampleOnSignIn = true;
    }

    const queuedEvents = preHydrationBoundaryEvents;
    preHydrationBoundaryEvents = [];
    let changedAfterLoad = false;
    for (const event of queuedEvents) {
      if (event.type === "transition") {
        const changed = applySessionDriverTransitionInMemory(
          event.driverId,
          event.atMs,
          event.registeredAtMs,
        );
        if (correctFutureDriverSwitch(event.atMs) || changed) {
          changedAfterLoad = true;
        }
      } else if (
        applyObservedSampleInMemory(event.driverId, event.sample)
      ) {
        changedAfterLoad = true;
      }
    }

    boundaryHydrated = true;
    if (correctFutureDriverSwitch(Date.now()) || changedAfterLoad) {
      persistLocationSampleBoundaryNow();
    }
  })().finally(() => {
    boundaryHydrationPromise = null;
  });
  return boundaryHydrationPromise;
}

async function flushLocationSampleBoundaryPersistence(): Promise<void> {
  await ensureLocationSampleBoundaryLoaded();
  while (boundaryPersistPromise) {
    await boundaryPersistPromise;
  }
}

function noteSessionDriverTransition(rawNextDriverId: string | null) {
  const nextDriverId = rawNextDriverId?.trim() || null;
  const atMs = Date.now();
  const registeredAtMs =
    nextDriverId && "getDriverRegistrationTimeMs" in driverApiClient
      ? driverApiClient.getDriverRegistrationTimeMs(nextDriverId)
      : null;
  if (!boundaryHydrated) {
    preHydrationBoundaryEvents.push({
      type: "transition",
      driverId: nextDriverId,
      atMs,
      registeredAtMs,
    });
    void ensureLocationSampleBoundaryLoaded();
    return;
  }
  const changed = applySessionDriverTransitionInMemory(
    nextDriverId,
    atMs,
    registeredAtMs,
  );
  if (correctFutureDriverSwitch(atMs) || changed) {
    persistLocationSampleBoundaryNow();
  }
}

function noteObservedDriverSample(
  ownerDriverId: string | null,
  update: HeartbeatLocationUpdate,
) {
  const recordedAtMs = Date.parse(update.recordedAt);
  const normalizedOwner = ownerDriverId?.trim() || null;
  if (!normalizedOwner || !Number.isFinite(recordedAtMs) || recordedAtMs <= 0) {
    return;
  }
  const sample: SampleKey = [recordedAtMs, coordinateTag(update)];
  if (!boundaryHydrated) {
    preHydrationBoundaryEvents.push({
      type: "sample",
      driverId: normalizedOwner,
      sample,
    });
    void ensureLocationSampleBoundaryLoaded();
    return;
  }
  if (applyObservedSampleInMemory(normalizedOwner, sample)) {
    persistLocationSampleBoundaryNow();
  }
}

function isLocationObjectAllowedForCurrentDriver(
  location: Location.LocationObject,
): boolean {
  if (
    driverSwitchMinSampleTimestampMs === null &&
    driverSwitchPriorSampleMaxTimestampMs === null
  ) {
    return true;
  }

  const now = Date.now();
  if (correctFutureDriverSwitch(now)) {
    persistLocationSampleBoundaryNow();
  }
  if (!Number.isFinite(location.timestamp) || location.timestamp <= 0) {
    return false;
  }
  // Match the millisecond precision used by recordedAt in the offline queue.
  const ts = Math.trunc(location.timestamp);

  // A cached fix from the previous driver can still carry the old clock.
  if (driverSwitchClockCorrected && ts > now) {
    return false;
  }

  if (
    driverSwitchMinSampleTimestampMs !== null &&
    ts < driverSwitchMinSampleTimestampMs &&
    !previousSessions.some(([from, until]) => from <= ts && ts < until) &&
    !observedSamples.some(
      ([ms, tag]) => ms === ts && tag === coordinateTag(location.coords),
    )
  ) {
    return false;
  }

  if (
    !driverSwitchClockCorrected &&
    driverSwitchPriorSampleMaxTimestampMs !== null &&
    ts <= driverSwitchPriorSampleMaxTimestampMs
  ) {
    return false;
  }

  // The OS cache and delayed watch/task callbacks can replay a prior fix
  // even after the corrected clock has caught up to its timestamp.
  let knownTime = false;
  for (const [ms, tag] of priorSamples) {
    if (ms !== ts) continue;
    knownTime = true;
    if (coordinateTag(location.coords) === tag) return false;
  }
  // Older versions recorded only the previous driver's maximum timestamp.
  return knownTime || ts !== driverSwitchPriorSampleMaxTimestampMs;
}

function safeIsDriverIdentityProvisioned(): boolean {
  try {
    return typeof driverApiClient.isDriverIdentityProvisioned === "function"
      ? driverApiClient.isDriverIdentityProvisioned()
      : false;
  } catch {
    return false;
  }
}

function safeGetDriverSessionEpoch(): number | null {
  try {
    return typeof driverApiClient.getDriverSessionEpoch === "function"
      ? driverApiClient.getDriverSessionEpoch()
      : null;
  } catch {
    return null;
  }
}

function safeGetDriverId(): string | null {
  try {
    if (!safeIsDriverIdentityProvisioned()) {
      return null;
    }
    const driverId = driverApiClient.getDriverId();
    return driverId.trim() || null;
  } catch {
    return null;
  }
}

function readCurrentSessionIdentity(): DriverSessionIdentity | null {
  const driverId = safeGetDriverId();
  return driverId
    ? { driverId, sessionEpoch: safeGetDriverSessionEpoch() }
    : null;
}

function isSameSessionIdentity(
  a: DriverSessionIdentity,
  b: DriverSessionIdentity | null,
): boolean {
  return (
    b !== null &&
    a.sessionEpoch === b.sessionEpoch &&
    a.driverId === b.driverId
  );
}

function idleHeartbeatResult(
  session: DriverSessionIdentity | null = null,
): HeartbeatSyncResult {
  // A permission check or native stop can finish after another sign-in.
  // The trip screen also reads latestUpdate on an idle result.
  return {
    status: "idle",
    message: null,
    latestUpdate:
      session && isSameSessionIdentity(session, readCurrentSessionIdentity())
        ? latestUpdate
        : null,
  };
}

function resolveProtectedCacheClearRegistrar():
  | typeof driverApiClient.registerProtectedCacheClearHandler
  | null {
  try {
    return typeof driverApiClient.registerProtectedCacheClearHandler ===
      "function"
      ? driverApiClient.registerProtectedCacheClearHandler
      : null;
  } catch {
    return null;
  }
}

function resolveSessionEpochSubscriber():
  | typeof driverApiClient.subscribeDriverSessionEpoch
  | null {
  try {
    return typeof driverApiClient.subscribeDriverSessionEpoch === "function"
      ? driverApiClient.subscribeDriverSessionEpoch
      : null;
  } catch {
    return null;
  }
}

function resetLocationStateForSessionChange() {
  noteSessionDriverTransition(safeGetDriverId());
  sessionLocationGeneration += 1;
  latestUpdate = null;
  latestUpdateOwnerDriverId = null;
  trackingMutationEpoch += 1;
  inFlightApply = null;
  lastSettledApply = null;
  resetHeartbeatContext({ clearLatestUpdate: true });
}

function ensureProtectedCacheClearRegistration() {
  const initialDriverId = safeGetDriverId();
  if (initialDriverId) {
    noteSessionDriverTransition(initialDriverId);
  }
  void ensureLocationSampleBoundaryLoaded();
  if (!sessionEpochUnsubscribe) {
    const subscribe = resolveSessionEpochSubscriber();
    if (subscribe) {
      sessionEpochUnsubscribe = subscribe(() => {
        resetLocationStateForSessionChange();
      });
    }
  }
  if (protectedCacheClearUnregister) {
    return;
  }
  const registerHandler = resolveProtectedCacheClearRegistrar();
  if (!registerHandler) {
    return;
  }
  protectedCacheClearUnregister = registerHandler(async () => {
    await flushLocationSampleBoundaryPersistence();
    if (
      sessionEpochUnsubscribe !== null &&
      safeIsDriverIdentityProvisioned() &&
      (transportMode !== "none" || inFlightApply !== null)
    ) {
      return;
    }
    await stopDriverLocationHeartbeat({
      skipStateSnapshot: true,
      clearLatestUpdate: !safeIsDriverIdentityProvisioned(),
    });
  });
}

ensureProtectedCacheClearRegistration();

const reviewLocation = () =>
  typeof document !== "undefined" &&
  process.env.EXPO_PUBLIC_REVIEW_DEMO === "true";
let reviewPosition = 0;
let reviewPaused = false;
let reviewSupplySentAt = 0;

/** External position producer only: samples go through the very same listeners,
 * trip tracker, cadence, offline queue and heartbeat ingestion as Expo GPS.
 * Clock and completion facts remain the actual tracker clock and measurements.
 */
function installReviewLocationProducer() {
  if (
    !reviewLocation() ||
    typeof document === "undefined" ||
    document.getElementById("review-gps")
  )
    return;
  const panel = document.createElement("aside");
  panel.id = "review-gps";
  panel.setAttribute("aria-label", "演練模擬 GPS");
  Object.assign(panel.style, {
    background: "#fff3cd",
    padding: "12px",
    maxWidth: "100%",
    color: "#17202a",
    fontSize: "13px",
  });
  const title = document.createElement("strong");
  title.textContent = "新北同單演練・模擬 GPS（非實車）";
  const state = document.createElement("p");
  const toggle = document.createElement("button");
  toggle.textContent = "暫停模擬定位";
  toggle.onclick = () => {
    reviewPaused = !reviewPaused;
    toggle.textContent = reviewPaused ? "恢復模擬定位" : "暫停模擬定位";
  };
  panel.append(title, state, toggle);
  document.body.append(panel);
  const tick = () => {
    state.textContent = `同單任務：${activeTaskId ?? "目前沒有活動任務"}；座標 ${reviewPosition + 1}/${PAX_REVIEW_TRACK.length}${reviewPaused ? "（已停止；等待真 freshness 過期）" : ""}`;
    if (reviewPaused) return;
    if (!activeTaskId) {
      // Foreground simulated supply position, using the registered driver's
      // normal device-bound heartbeat. This does not mark the driver online or
      // grant the OS/background capability required by the online UI.
      if (
        !safeIsDriverIdentityProvisioned() ||
        Date.now() - reviewSupplySentAt < 30_000
      )
        return;
      reviewSupplySentAt = Date.now();
      const point = PAX_REVIEW_TRACK[0]!;
      const update = {
        latitude: point.lat,
        longitude: point.lng,
        accuracyM: 5,
        recordedAt: new Date().toISOString(),
      };
      emitLocationUpdate(update);
      queueHeartbeat(update, "foreground", {
        preserveKeyEvent: true,
        workStateOverride: "available",
      });
      return;
    }
    if (transportMode !== "foreground") return;
    if (activeTaskStatus === "on_trip")
      reviewPosition = Math.min(
        reviewPosition + 1,
        PAX_REVIEW_TRACK.length - 1,
      );
    const point = PAX_REVIEW_TRACK[reviewPosition]!;
    const update = {
      latitude: point.lat,
      longitude: point.lng,
      accuracyM: 5,
      recordedAt: new Date().toISOString(),
    };
    emitLocationUpdate(update);
    queueHeartbeat(update, "foreground");
  };
  tick();
  setInterval(tick, 3000);
}

export type EnvelopeWorkState = DriverLocationHeartbeatEnvelope["workState"];

type CadenceConfig = {
  /**
   * Minimum spacing between emitted heartbeats and the OS update interval, set
   * to the spec's least-frequent acceptable cadence (upper bound of a range) so
   * heartbeats never exceed the maximum allowed staleness — except `incident`,
   * which uses the high-frequency floor because incident prioritizes freshness.
   */
  intervalMs: number;
  /**
   * Distance trigger in metres; a move of at least this far emits a heartbeat
   * before `intervalMs` elapses ("30 秒或 100 公尺"). `0` disables it.
   */
  distanceM: number;
};

/**
 * Per-state location cadence from SA §6.2 目標狀態模型
 * (phase1_delta_sa_supply_eligibility_mobile_reporting_20260619.md), keyed by
 * the heartbeat envelope work state:
 *
 * | 狀態 (envelope)  | SA 狀態            | 建議節奏           |
 * | available         | online_available   | 30 秒或 100 公尺   |
 * | assigned          | assigned           | 15 秒或 25 公尺    |
 * | enroute           | enroute_to_pickup  | 10–15 秒或 25 公尺 |
 * | arrived           | arrived_pickup     | 15 秒              |
 * | on_trip           | on_trip            | 10–15 秒或 25 公尺 |
 * | incident          | incident           | 5–10 秒            |
 *
 * `offline` does not track.
 */
function getCadenceForWorkState(workState: EnvelopeWorkState): CadenceConfig {
  switch (workState) {
    case "available":
      return { intervalMs: 30_000, distanceM: 100 };
    case "assigned":
      return { intervalMs: 15_000, distanceM: 25 };
    case "enroute":
      return { intervalMs: 15_000, distanceM: 25 };
    case "arrived":
      return { intervalMs: 15_000, distanceM: 0 };
    case "on_trip":
      return { intervalMs: 15_000, distanceM: 25 };
    case "incident":
      return { intervalMs: 5_000, distanceM: 0 };
    default:
      return { intervalMs: HEARTBEAT_INTERVAL_MS, distanceM: 25 };
  }
}

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

/**
 * Equirectangular approximation of the distance in metres between two
 * coordinates — accurate enough for the small intra-heartbeat distances (tens
 * to hundreds of metres) used by the cadence distance trigger.
 */
function distanceMeters(
  from: { latitude: number; longitude: number },
  to: { latitude: number; longitude: number },
): number {
  const earthRadiusM = 6_371_000;
  const deltaLat = toRadians(to.latitude - from.latitude);
  const deltaLng = toRadians(to.longitude - from.longitude);
  const meanLat = toRadians((from.latitude + to.latitude) / 2);
  const x = deltaLng * Math.cos(meanLat);
  const y = deltaLat;
  return Math.sqrt(x * x + y * y) * earthRadiusM;
}

function shouldQueueHeartbeat(
  update: HeartbeatLocationUpdate,
  recordedAtMs: number,
  cadence: CadenceConfig,
): boolean {
  if (lastHeartbeatQueuedAtMs === null) {
    return true;
  }

  if (recordedAtMs - lastHeartbeatQueuedAtMs >= cadence.intervalMs) {
    return true;
  }

  if (cadence.distanceM > 0 && lastHeartbeatQueuedCoord) {
    const movedM = distanceMeters(lastHeartbeatQueuedCoord, update);
    if (movedM >= cadence.distanceM) {
      return true;
    }
  }

  return false;
}

function emitLocationUpdate(
  update: HeartbeatLocationUpdate,
  ownerDriverId: string | null = activeTrackingSession?.driverId ??
    safeGetDriverId(),
) {
  if (!ownerDriverId) return;
  latestUpdate = update;
  latestUpdateOwnerDriverId = ownerDriverId;
  noteObservedDriverSample(ownerDriverId, update);

  for (const listener of listeners) {
    listener(update);
  }
}

function toHeartbeatLocationUpdate(
  location: Location.LocationObject,
): HeartbeatLocationUpdate {
  return {
    latitude: location.coords.latitude,
    longitude: location.coords.longitude,
    accuracyM:
      typeof location.coords.accuracy === "number"
        ? location.coords.accuracy
        : null,
    recordedAt: location.timestamp
      ? new Date(location.timestamp).toISOString()
      : new Date().toISOString(),
  };
}

function getHeartbeatRecordedAtMs(update: HeartbeatLocationUpdate): number {
  const parsed = Date.parse(update.recordedAt);
  return Number.isNaN(parsed) ? Date.now() : parsed;
}

function resolveHeartbeatWorkState(
  taskStatus: string | null,
): DriverLocationHeartbeatEnvelope["workState"] {
  switch (taskStatus) {
    case "accepted":
      return "assigned";
    case "enroute_pickup":
      return "enroute";
    case "arrived_pickup":
      return "arrived";
    case "on_trip":
    case "proof_pending":
      return "on_trip";
    default:
      return "available";
  }
}

function shouldTrackTask(taskStatus: string | null | undefined): boolean {
  return taskStatus != null && TRACKED_TASK_STATUSES.has(taskStatus);
}

function queueHeartbeat(
  update: HeartbeatLocationUpdate,
  source: Exclude<HeartbeatTransportMode, "none">,
  options?: {
    preserveKeyEvent?: boolean;
    workStateOverride?: DriverLocationHeartbeatEnvelope["workState"];
    context?: HeartbeatTrackingContext;
  },
) {
  if (!options?.preserveKeyEvent && transportMode !== source) {
    return;
  }

  const context = options?.context ?? {
    taskId: activeTaskId,
    vehicleId: activeVehicleId,
    taskStatus: activeTaskStatus,
  };
  const taskId = context.taskId;
  const vehicleId = context.vehicleId;
  const workState =
    options?.workStateOverride ?? resolveHeartbeatWorkState(context.taskStatus);
  const recordedAtMs = getHeartbeatRecordedAtMs(update);
  if (!options?.preserveKeyEvent) {
    const cadence = getCadenceForWorkState(workState);
    if (!shouldQueueHeartbeat(update, recordedAtMs, cadence)) {
      return;
    }
  }

  const expectedSessionGeneration = sessionLocationGeneration;
  const expectedSession = activeTrackingSession ?? readCurrentSessionIdentity();
  if (!expectedSession) return;
  lastHeartbeatQueuedAtMs = recordedAtMs;
  lastHeartbeatQueuedCoord = {
    latitude: update.latitude,
    longitude: update.longitude,
  };
  // Only saves on the phone, one position after another. The queue sends them on
  // its own: a send may take long, and the next position must not wait for it.
  heartbeatQueue = heartbeatQueue
    .catch(() => undefined)
    .then(async () => {
      if (
        expectedSessionGeneration !== sessionLocationGeneration ||
        !isSameSessionIdentity(expectedSession, readCurrentSessionIdentity())
      ) {
        return;
      }
      await enqueueDriverLocationEvent({
        driverId: expectedSession.driverId,
        taskId,
        vehicleId,
        recordedAt: update.recordedAt,
        lat: update.latitude,
        lng: update.longitude,
        accuracyM: update.accuracyM,
        workState,
        appState: source === "background" ? "background" : "foreground",
        transportMode: source,
        networkType: "unknown",
        preserveKeyEvent: options?.preserveKeyEvent ?? false,
      });
    })
    .catch((error: unknown) => {
      console.error(
        "Driver location heartbeat queueing failed",
        formatDriverError(error, "Queueing failed"),
      );
    });
}

function queueStateSnapshot(
  nextContext: HeartbeatTrackingContext,
  source: Exclude<HeartbeatTransportMode, "none">,
) {
  if (!latestUpdate) {
    return;
  }

  const previousWorkState = resolveHeartbeatWorkState(activeTaskStatus);
  const nextWorkState = resolveHeartbeatWorkState(nextContext.taskStatus);
  if (previousWorkState === nextWorkState) {
    return;
  }

  queueHeartbeat(latestUpdate, source, {
    preserveKeyEvent: true,
    context: nextContext,
  });
}

function getTransportMode(): HeartbeatTransportMode {
  return transportMode;
}

function stopForegroundLocationSubscription() {
  foregroundLocationSubscription?.remove();
  foregroundLocationSubscription = null;
}

function resetHeartbeatContext(options?: { clearLatestUpdate?: boolean }) {
  activeTaskId = null;
  activeVehicleId = null;
  activeTaskStatus = null;
  activeTrackingSession = null;
  activeTrackingSessionGeneration = 0;
  transportMode = "none";
  lastHeartbeatQueuedAtMs = null;
  lastHeartbeatQueuedCoord = null;
  appliedBackgroundCadenceKey = null;
  if (options?.clearLatestUpdate) {
    latestUpdate = null;
    latestUpdateOwnerDriverId = null;
  }
  stopForegroundLocationSubscription();
}

if (!TaskManager.isTaskDefined(DRIVER_LOCATION_TASK_NAME)) {
  TaskManager.defineTask<{
    locations?: Location.LocationObject[];
  }>(
    DRIVER_LOCATION_TASK_NAME,
    async ({
      data,
      error,
    }: TaskManagerTaskBody<{
      locations?: Location.LocationObject[];
    }>) => {
      if (error) {
        console.error(
          "Driver location task error",
          sanitizeLogMessage(error.message) ??
            formatDriverError(error, "Task error"),
        );
        return;
      }

      const taskLocations = data?.locations;
      if (!taskLocations || taskLocations.length === 0) {
        return;
      }

      if (!boundaryHydrated) {
        await ensureLocationSampleBoundaryLoaded();
      }

      if (
        transportMode !== "background" ||
        !activeTrackingSession ||
        activeTrackingSessionGeneration !== sessionLocationGeneration ||
        !isSameSessionIdentity(
          activeTrackingSession,
          readCurrentSessionIdentity(),
        )
      ) {
        return;
      }

      let selectedLocation: Location.LocationObject | null = null;
      for (let index = taskLocations.length - 1; index >= 0; index -= 1) {
        const candidate = taskLocations[index];
        if (candidate && isLocationObjectAllowedForCurrentDriver(candidate)) {
          selectedLocation = candidate;
          break;
        }
      }
      if (!selectedLocation) {
        return;
      }

      const update = toHeartbeatLocationUpdate(selectedLocation);
      emitLocationUpdate(update, activeTrackingSession.driverId);
      queueHeartbeat(update, "background");
    },
  );
}

export function initializeDriverLocationHeartbeat() {
  ensureProtectedCacheClearRegistration();
  void ensureLocationSampleBoundaryLoaded();
  void initializeDriverLocationOfflineQueue();
  installReviewLocationProducer();
  return DRIVER_LOCATION_TASK_NAME;
}

export function getLatestDriverLocationUpdate(): HeartbeatLocationUpdate | null {
  return latestUpdate;
}

export function subscribeToDriverLocationUpdates(
  listener: HeartbeatListener,
): () => void {
  listeners.add(listener);

  if (latestUpdate) {
    listener(latestUpdate);
  }

  return () => {
    listeners.delete(listener);
  };
}

async function ensureLocationPermissions(
  requireBackground: boolean,
  mayRequest: boolean,
): Promise<{ result: HeartbeatSyncResult; permissions: PermissionSnapshot }> {
  const foregroundPermission =
    await Location.getForegroundPermissionsAsync().catch(() => null);

  const foregroundGranted = foregroundPermission?.granted
    ? true
    : mayRequest &&
      (await Location.requestForegroundPermissionsAsync()).granted;

  if (!foregroundGranted) {
    return {
      result: {
        status: "permission_denied",
        reason: "LOCATION_PERMISSION_DENIED",
        message:
          "Foreground location access is required to start trip tracking and driver heartbeat updates.",
        latestUpdate,
      },
      permissions: {
        foregroundGranted: false,
        backgroundGranted: false,
      },
    };
  }

  const backgroundPermission =
    await Location.getBackgroundPermissionsAsync().catch(() => null);

  const backgroundGranted = backgroundPermission?.granted
    ? true
    : mayRequest &&
      (await Location.requestBackgroundPermissionsAsync()).granted;

  if (!backgroundGranted) {
    if (requireBackground) {
      // SA §6.3: background permission missing → the driver may not enter
      // online_available and may not accept tasks needing background tracking.
      return {
        result: {
          status: "permission_denied",
          reason: "BACKGROUND_LOCATION_REQUIRED",
          message:
            "Background location access is required to stay online and available for dispatch.",
          latestUpdate,
        },
        permissions: {
          foregroundGranted: true,
          backgroundGranted: false,
        },
      };
    }

    return {
      result: {
        status: "active",
        message:
          "Foreground trip tracking is active. Allow background location if you want heartbeats to continue while the app is backgrounded.",
        latestUpdate,
      },
      permissions: {
        foregroundGranted: true,
        backgroundGranted: false,
      },
    };
  }

  return {
    result: {
      status: "active",
      message: null,
      latestUpdate,
    },
    permissions: {
      foregroundGranted: true,
      backgroundGranted: true,
    },
  };
}

async function readCurrentPermissionsSnapshot(
  fallback: PermissionSnapshot,
): Promise<PermissionSnapshot> {
  const foregroundPermission =
    await Location.getForegroundPermissionsAsync().catch(() => null);
  const foregroundGranted =
    foregroundPermission !== null
      ? Boolean(foregroundPermission.granted)
      : fallback.foregroundGranted;
  if (!foregroundGranted) {
    return {
      foregroundGranted: false,
      backgroundGranted: false,
    };
  }
  const backgroundPermission =
    await Location.getBackgroundPermissionsAsync().catch(() => null);
  const backgroundGranted =
    backgroundPermission !== null
      ? Boolean(backgroundPermission.granted)
      : fallback.backgroundGranted;
  return {
    foregroundGranted,
    backgroundGranted,
  };
}

async function reapplyIfPermissionsChanged(
  target: TrackingTarget,
  entry: InFlightApply,
  resolvedPermissions: PermissionSnapshot,
  isStaleApply: () => boolean,
): Promise<HeartbeatSyncResult | null> {
  while (entry.recheckPermissionsAfterSettle && !isStaleApply()) {
    entry.recheckPermissionsAfterSettle = false;
    const mayRequestOnRecheck = entry.recheckMayRequestPermissions;
    entry.recheckMayRequestPermissions = false;
    const currentPermissions =
      await readCurrentPermissionsSnapshot(resolvedPermissions);
    if (isStaleApply()) {
      return resolveSupersededApplyResult(target);
    }
    if (
      currentPermissions.foregroundGranted !==
        resolvedPermissions.foregroundGranted ||
      currentPermissions.backgroundGranted !==
        resolvedPermissions.backgroundGranted
    ) {
      if (inFlightApply === entry) {
        inFlightApply = null;
      }
      return applyHeartbeatTracking({
        ...target,
        mayRequestPermissions: mayRequestOnRecheck,
      });
    }
  }
  return null;
}

async function seedLatestLocation(
  isStale?: () => boolean,
  options?: {
    mayShowUserSettingsDialog?: boolean;
    ownerDriverId?: string | null;
  },
) {
  const knownLocation = await Location.getLastKnownPositionAsync({
    maxAge: HEARTBEAT_INTERVAL_MS,
    requiredAccuracy: 100,
  }).catch(() => null);

  if (isStale?.()) {
    return;
  }

  if (
    knownLocation &&
    isLocationObjectAllowedForCurrentDriver(knownLocation)
  ) {
    emitLocationUpdate(
      toHeartbeatLocationUpdate(knownLocation),
      options?.ownerDriverId,
    );
    return;
  }

  const currentLocation = await Location.getCurrentPositionAsync({
    accuracy: Location.Accuracy.Balanced,
    mayShowUserSettingsDialog: options?.mayShowUserSettingsDialog ?? false,
  }).catch(() => null);

  if (isStale?.()) {
    return;
  }

  if (
    currentLocation &&
    isLocationObjectAllowedForCurrentDriver(currentLocation)
  ) {
    emitLocationUpdate(
      toHeartbeatLocationUpdate(currentLocation),
      options?.ownerDriverId,
    );
  }
}

export async function stopDriverLocationHeartbeat(options?: {
  skipStateSnapshot?: boolean;
  clearLatestUpdate?: boolean;
}): Promise<void> {
  const stopEpoch = ++trackingMutationEpoch;
  inFlightApply = null;
  lastSettledApply = null;
  if (!options?.skipStateSnapshot && transportMode !== "none") {
    queueStateSnapshot(
      { taskId: null, vehicleId: null, taskStatus: null },
      transportMode === "background" ? "background" : "foreground",
    );
  }

  resetHeartbeatContext({ clearLatestUpdate: options?.clearLatestUpdate });

  const started = await Location.hasStartedLocationUpdatesAsync(
    DRIVER_LOCATION_TASK_NAME,
  ).catch(() => false);

  if (started && stopEpoch === trackingMutationEpoch) {
    await Location.stopLocationUpdatesAsync(DRIVER_LOCATION_TASK_NAME);
  }

  // Until the last position is saved, not until it is sent.
  await Promise.all([heartbeatQueue, flushLocationSampleBoundaryPersistence()]);
}

function isSameTrackingTarget(a: TrackingTarget, b: TrackingTarget): boolean {
  return (
    isSameSessionIdentity(a.session, b.session) &&
    a.taskId === b.taskId &&
    a.vehicleId === b.vehicleId &&
    a.taskStatus === b.taskStatus &&
    a.requireBackground === b.requireBackground
  );
}

function isCompatibleReplacementTarget(
  previous: TrackingTarget,
  replacement: TrackingTarget,
): boolean {
  return (
    isSameSessionIdentity(previous.session, replacement.session) &&
    previous.taskId === replacement.taskId &&
    previous.requireBackground === replacement.requireBackground
  );
}

async function resolveSupersededApplyResult(
  target: TrackingTarget,
): Promise<HeartbeatSyncResult> {
  if (
    inFlightApply &&
    inFlightApply.epoch === trackingMutationEpoch &&
    isCompatibleReplacementTarget(target, inFlightApply.target)
  ) {
    return inFlightApply.promise;
  }
  if (
    lastSettledApply &&
    lastSettledApply.epoch === trackingMutationEpoch &&
    isCompatibleReplacementTarget(target, lastSettledApply.target)
  ) {
    if (lastSettledApply.outcome === "error") {
      throw lastSettledApply.error;
    }
    return {
      ...lastSettledApply.result,
      latestUpdate,
    };
  }
  return idleHeartbeatResult(target.session);
}

/**
 * Shared tracking core. Drives the device location module from a desired
 * target work state (derived from `taskStatus`; `null` → `available` for
 * online_available). Used by both active-task tracking and online_available
 * continuous tracking.
 */
async function applyHeartbeatTracking(
  target: TrackingTarget,
): Promise<HeartbeatSyncResult> {
  if (
    inFlightApply &&
    inFlightApply.epoch === trackingMutationEpoch &&
    isSameTrackingTarget(inFlightApply.target, target) &&
    (inFlightApply.target.mayRequestPermissions ||
      !target.mayRequestPermissions)
  ) {
    inFlightApply.recheckPermissionsAfterSettle = true;
    inFlightApply.recheckMayRequestPermissions =
      inFlightApply.recheckMayRequestPermissions ||
      target.mayRequestPermissions;
    return inFlightApply.promise;
  }

  const applyEpoch = ++trackingMutationEpoch;
  lastSettledApply = null;
  const entry: InFlightApply = {
    epoch: applyEpoch,
    target,
    promise: null as unknown as Promise<HeartbeatSyncResult>,
    recheckPermissionsAfterSettle: false,
    recheckMayRequestPermissions: false,
  };
  const promise = runApplyHeartbeatTracking(target, applyEpoch, entry).finally(
    () => {
      if (inFlightApply === entry) {
        inFlightApply = null;
      }
    },
  );
  entry.promise = promise;
  inFlightApply = entry;
  return promise;
}

async function runApplyHeartbeatTracking(
  target: TrackingTarget,
  applyEpoch: number,
  entry: InFlightApply,
): Promise<HeartbeatSyncResult> {
  const applySession = target.session;
  const applySessionGeneration = sessionLocationGeneration;
  const isStaleApply = () =>
    applyEpoch !== trackingMutationEpoch ||
    applySessionGeneration !== sessionLocationGeneration ||
    !isSameSessionIdentity(applySession, readCurrentSessionIdentity());
  try {
    await initializeDriverLocationOfflineQueue();
    if (!boundaryHydrated) {
      await ensureLocationSampleBoundaryLoaded();
    }
    if (isStaleApply()) {
      return resolveSupersededApplyResult(target);
    }

    if (reviewLocation() && !target.requireBackground) {
      if (
        activeTaskId !== target.taskId ||
        activeVehicleId !== target.vehicleId
      )
        reviewPosition = 0;
      if (
        activeTaskId !== target.taskId ||
        activeVehicleId !== target.vehicleId ||
        activeTaskStatus !== target.taskStatus
      ) {
        lastHeartbeatQueuedAtMs = null;
        lastHeartbeatQueuedCoord = null;
      }
      activeTaskId = target.taskId;
      activeVehicleId = target.vehicleId;
      activeTaskStatus = target.taskStatus;
      activeTrackingSession = applySession;
      activeTrackingSessionGeneration = applySessionGeneration;
      transportMode = "foreground";
      stopForegroundLocationSubscription();
      installReviewLocationProducer();
      const point = PAX_REVIEW_TRACK[reviewPosition]!;
      const update = {
        latitude: point.lat,
        longitude: point.lng,
        accuracyM: 5,
        recordedAt: new Date().toISOString(),
      };
      emitLocationUpdate(update);
      queueHeartbeat(update, "foreground", { preserveKeyEvent: true });
      const result: HeartbeatSyncResult = {
        status: "active",
        message: "演練模擬 GPS；非實車定位。",
        latestUpdate,
      };
      lastSettledApply = {
        epoch: applyEpoch,
        target,
        outcome: "result",
        result,
      };
      return result;
    }

    const { result: permissionResult, permissions: resolvedPermissions } =
      await ensureLocationPermissions(
        target.requireBackground,
        target.mayRequestPermissions,
      );
    if (isStaleApply()) {
      return resolveSupersededApplyResult(target);
    }
    if (permissionResult.status === "permission_denied") {
      resetHeartbeatContext();
      const wasStarted = await Location.hasStartedLocationUpdatesAsync(
        DRIVER_LOCATION_TASK_NAME,
      ).catch(() => false);
      if (wasStarted && !isStaleApply()) {
        await Location.stopLocationUpdatesAsync(
          DRIVER_LOCATION_TASK_NAME,
        ).catch(() => undefined);
      }
      if (isStaleApply()) {
        return resolveSupersededApplyResult(target);
      }
      const reapplied = await reapplyIfPermissionsChanged(
        target,
        entry,
        resolvedPermissions,
        isStaleApply,
      );
      if (reapplied) {
        return reapplied;
      }
      console.warn(
        "[driver-location-heartbeat] tracking blocked",
        sanitizeLogMessage(permissionResult.reason) ?? permissionResult.reason,
      );
      lastSettledApply = {
        epoch: applyEpoch,
        target,
        outcome: "result",
        result: permissionResult,
      };
      return permissionResult;
    }

    const workState = resolveHeartbeatWorkState(target.taskStatus);
    const cadence = getCadenceForWorkState(workState);
    const cadenceKey = `${cadence.intervalMs}:${cadence.distanceM}`;
    const nextTransportMode =
      permissionResult.message === null ? "background" : "foreground";
    if (
      latestUpdateOwnerDriverId !== null &&
      latestUpdateOwnerDriverId !== applySession.driverId
    ) {
      latestUpdate = null;
      latestUpdateOwnerDriverId = null;
    }
    const targetChanged =
      activeTaskId !== target.taskId ||
      activeVehicleId !== target.vehicleId ||
      activeTaskStatus !== target.taskStatus;
    if (targetChanged || transportMode !== nextTransportMode) {
      lastHeartbeatQueuedAtMs = null;
      lastHeartbeatQueuedCoord = null;
    }
    if (targetChanged && transportMode !== "none") {
      queueStateSnapshot(target, transportMode);
    }
    activeTaskId = target.taskId;
    activeVehicleId = target.vehicleId;
    activeTaskStatus = target.taskStatus;
    activeTrackingSession = applySession;
    activeTrackingSessionGeneration = applySessionGeneration;
    transportMode = nextTransportMode;
    stopForegroundLocationSubscription();

    const nextSubscription = await Location.watchPositionAsync(
      {
        accuracy: Location.Accuracy.Balanced,
        distanceInterval: cadence.distanceM,
        timeInterval: cadence.intervalMs,
        mayShowUserSettingsDialog: target.mayRequestPermissions,
      },
      (position) => {
        if (isStaleApply() || !isLocationObjectAllowedForCurrentDriver(position)) {
          return;
        }
        const update = toHeartbeatLocationUpdate(position);
        emitLocationUpdate(update, applySession.driverId);
        queueHeartbeat(update, "foreground");
      },
    );
    if (isStaleApply()) {
      nextSubscription.remove();
      return resolveSupersededApplyResult(target);
    }
    foregroundLocationSubscription = nextSubscription;

    const started = await Location.hasStartedLocationUpdatesAsync(
      DRIVER_LOCATION_TASK_NAME,
    ).catch(() => false);
    if (isStaleApply()) {
      return resolveSupersededApplyResult(target);
    }

    if (permissionResult.message === null) {
      // Restart background updates when the cadence changes so the OS picks up the
      // new interval / distance filter (e.g. available 30s → on_trip 15s).
      const cadenceChanged = appliedBackgroundCadenceKey !== cadenceKey;
      if (!started || cadenceChanged) {
        if (started) {
          await Location.stopLocationUpdatesAsync(
            DRIVER_LOCATION_TASK_NAME,
          ).catch(() => undefined);
          if (isStaleApply()) {
            return resolveSupersededApplyResult(target);
          }
        }

        const isAvailability = workState === "available";
        await Location.startLocationUpdatesAsync(DRIVER_LOCATION_TASK_NAME, {
          accuracy: Location.Accuracy.Balanced,
          activityType: Location.ActivityType.AutomotiveNavigation,
          deferredUpdatesInterval: cadence.intervalMs,
          distanceInterval: cadence.distanceM,
          pausesUpdatesAutomatically: false,
          showsBackgroundLocationIndicator: true,
          timeInterval: cadence.intervalMs,
          foregroundService: {
            notificationTitle:
              getDriverLocale() === "en"
                ? isAvailability
                  ? "On duty — available for dispatch"
                  : "Trip tracking active"
                : isAvailability
                  ? "值勤中，可接受派遣"
                  : "行程位置追蹤中",
            notificationBody:
              getDriverLocale() === "en"
                ? isAvailability
                  ? "DRTS is sharing your location so dispatch can offer you nearby jobs."
                  : "DRTS is sending driver location heartbeats for the active trip."
                : isAvailability
                  ? "DRTS 正在分享你的位置，以便調度提供附近任務。"
                  : "DRTS 正在回報目前行程的司機位置。",
            killServiceOnDestroy: false,
          },
        });
        if (isStaleApply()) {
          if (getTransportMode() === "none") {
            await Location.stopLocationUpdatesAsync(
              DRIVER_LOCATION_TASK_NAME,
            ).catch(() => undefined);
          }
          return resolveSupersededApplyResult(target);
        }
        appliedBackgroundCadenceKey = cadenceKey;
      }
    } else if (started) {
      await Location.stopLocationUpdatesAsync(DRIVER_LOCATION_TASK_NAME).catch(
        () => undefined,
      );
      if (isStaleApply()) {
        return resolveSupersededApplyResult(target);
      }
      appliedBackgroundCadenceKey = null;
    }

    await seedLatestLocation(isStaleApply, {
      mayShowUserSettingsDialog: target.mayRequestPermissions,
      ownerDriverId: applySession.driverId,
    });
    if (isStaleApply()) {
      return resolveSupersededApplyResult(target);
    }
    if (targetChanged && latestUpdate) {
      queueHeartbeat(latestUpdate, nextTransportMode, {
        preserveKeyEvent: true,
      });
    }

    const reapplied = await reapplyIfPermissionsChanged(
      target,
      entry,
      resolvedPermissions,
      isStaleApply,
    );
    if (reapplied) {
      return reapplied;
    }

    console.info("[driver-location-heartbeat] tracking active", {
      workState,
      transportMode: nextTransportMode,
      taskId: target.taskId,
      intervalMs: cadence.intervalMs,
      distanceM: cadence.distanceM,
    });

    const result: HeartbeatSyncResult = {
      status: "active",
      message: permissionResult.message,
      latestUpdate,
    };
    lastSettledApply = {
      epoch: applyEpoch,
      target,
      outcome: "result",
      result,
    };
    return result;
  } catch (error) {
    if (isStaleApply()) {
      return resolveSupersededApplyResult(target);
    }
    resetHeartbeatContext();
    const started = await Location.hasStartedLocationUpdatesAsync(
      DRIVER_LOCATION_TASK_NAME,
    ).catch(() => false);
    if (started && !isStaleApply()) {
      await Location.stopLocationUpdatesAsync(DRIVER_LOCATION_TASK_NAME).catch(
        () => undefined,
      );
    }
    if (!isStaleApply()) {
      lastSettledApply = {
        epoch: applyEpoch,
        target,
        outcome: "error",
        error,
      };
    }
    throw error;
  }
}

/**
 * Active-task tracking. A bare task (no status) maps to `on_trip`. Stops
 * tracking when there is no trackable task.
 */
export async function syncDriverLocationHeartbeat(
  task: HeartbeatAssignment | null,
  options?: {
    requestPermissions?: boolean;
  },
): Promise<HeartbeatSyncResult> {
  const session = readCurrentSessionIdentity();
  if (task) {
    // A trip screen can retry after sign-out or a driver switch. Check the
    // live session before starting a trip or stopping one for a completed task.
    if (!session || task.driverId?.trim() !== session.driverId) {
      return idleHeartbeatResult();
    }
    const taskStatus = task.status?.trim() || "on_trip";
    if (shouldTrackTask(taskStatus)) {
      return applyHeartbeatTracking({
        session,
        taskId: task.taskId,
        vehicleId: task.vehicleId ?? null,
        taskStatus,
        requireBackground: false,
        mayRequestPermissions: options?.requestPermissions ?? true,
      });
    }
  }

  await stopDriverLocationHeartbeat();
  return idleHeartbeatResult(session);
}

/**
 * online_available continuous background tracking (MOB-APP-001 / SA §6.2).
 * Emits background heartbeats with no active task at the `available` cadence
 * (30 秒或 100 公尺) so dispatch can find available drivers by position.
 * Requires background permission (SA §6.3); returns a
 * `BACKGROUND_LOCATION_REQUIRED` block otherwise.
 */
export async function syncDriverOnlineAvailableHeartbeat(options?: {
  requestPermissions?: boolean;
}): Promise<HeartbeatSyncResult> {
  const session = readCurrentSessionIdentity();
  if (!session) return idleHeartbeatResult();
  return applyHeartbeatTracking({
    session,
    taskId: null,
    vehicleId: null,
    taskStatus: null,
    requireBackground: true,
    mayRequestPermissions: options?.requestPermissions ?? true,
  });
}

export function getDriverHeartbeatMutationEpoch(): number {
  return trackingMutationEpoch;
}

export function getActiveDriverHeartbeatTaskId(): string | null {
  return activeTaskId;
}

export function getTrackedOrPendingDriverHeartbeatTaskId(): string | null {
  if (inFlightApply && inFlightApply.epoch === trackingMutationEpoch) {
    return inFlightApply.target.taskId;
  }
  return activeTaskId;
}

/**
 * The work state the heartbeat module is currently emitting, or `null` when
 * tracking is stopped. `available` indicates online_available continuous
 * tracking; any non-null active-task state means a trip owns tracking.
 */
export function getActiveDriverHeartbeatWorkState(): EnvelopeWorkState | null {
  return transportMode === "none"
    ? null
    : resolveHeartbeatWorkState(activeTaskStatus);
}

export function getTrackedOrPendingDriverHeartbeatWorkState(): EnvelopeWorkState | null {
  if (inFlightApply && inFlightApply.epoch === trackingMutationEpoch) {
    return resolveHeartbeatWorkState(inFlightApply.target.taskStatus);
  }
  return getActiveDriverHeartbeatWorkState();
}
