import { setDriverLocaleOwner } from "./driver-locale";
import {
  clearDriverJobsSnapshot,
  setDriverJobsCacheSession,
} from "./driver-jobs-cache";
import { driverClientOptions } from "./driver-fetch";
/**
 * Driver App API client factory and token lifecycle authority.
 *
 * Production posture prefers a backend-issued, device-bound Bearer session.
 * Development may still opt into explicit env-var bootstrap identity.
 */

import Constants from "expo-constants";
import * as SecureStore from "expo-secure-store";
import {
  ApiClient,
  createDriverBearerClient,
  createDriverClient,
  createPublicClient,
} from "@drts/api-client";
import type {
  DriverCompleteTaskCommand,
  DriverDeviceProvisioningSession,
  DriverForwardedOrderAcceptCommand,
  DriverForwardedOrderRejectCommand,
  DriverTaskRecord,
  ForwardedDriverActionResponse,
  UiRefreshMetadata,
  UnifiedDriverTaskListResponse,
  UnifiedDriverTaskView,
} from "@drts/contracts";

import {
  clearStoredDriverSosActiveCase,
  clearStoredDriverSosActiveCaseOfOtherDriver,
  hasUndeliveredSosKeptThroughSignOut,
  markStoredDriverSosSessionLost,
  noteDriverSosSessionCleared,
  noteDriverSosSignedIn,
  setDriverSosOutboxSession,
} from "./driver-sos-outbox";

type DriverExpoExtra = {
  apiBaseUrl?: string;
  driverActorId?: string;
};

const DEFAULT_PRODUCTION_API_URL = "https://api.smarttransport.tw";
const LEGACY_DIRECT_API_URL = "https://drts-api-kdhu6wzufa-uc.a.run.app";

const expoExtra = (Constants.expoConfig?.extra ?? {}) as DriverExpoExtra;

export function resolveDriverApiBaseUrl(options?: {
  envApiUrl?: string;
  manifestApiBaseUrl?: string;
}): string {
  const candidates = [
    options ? options.envApiUrl : process.env.EXPO_PUBLIC_API_URL,
    options ? options.manifestApiBaseUrl : expoExtra.apiBaseUrl,
  ];
  for (const candidate of candidates) {
    const trimmed = candidate?.trim().replace(/\/+$/, "");
    if (trimmed && trimmed !== LEGACY_DIRECT_API_URL) {
      return trimmed;
    }
  }
  return DEFAULT_PRODUCTION_API_URL;
}

const API_URL = resolveDriverApiBaseUrl();

const DEV_DRIVER_ID: string | undefined =
  process.env.EXPO_PUBLIC_DRIVER_ID ??
  process.env.EXPO_PUBLIC_DRIVER_ACTOR_ID ??
  expoExtra.driverActorId;

const DRIVER_DEVICE_ID_KEY = "drts.driver.deviceId";
const DRIVER_SESSION_KEY = "drts.driver.session";
const DRIVER_PENDING_TASK_COMPLETION_KEY = "drts.driver.pendingTaskCompletion";
const DRIVER_SOS_ACTIVE_CASE_KEY = "drts.driver.sos.activeCase";

// Expo SecureStore has no web implementation. Keep device-bound credentials
// in this browser tab; native retains its existing secure storage. Orders and
// payment state are always read from the API, never from this storage adapter.
export const driverStorage = {
  async getItemAsync(key: string) {
    return typeof window !== "undefined" && typeof document !== "undefined"
      ? window.sessionStorage.getItem(key)
      : SecureStore.getItemAsync(key);
  },
  async setItemAsync(key: string, value: string) {
    if (typeof window !== "undefined" && typeof document !== "undefined")
      window.sessionStorage.setItem(key, value);
    else await SecureStore.setItemAsync(key, value);
  },
  async deleteItemAsync(key: string) {
    if (typeof window !== "undefined" && typeof document !== "undefined")
      window.sessionStorage.removeItem(key);
    else await SecureStore.deleteItemAsync(key);
  },
};

const publicClient = createPublicClient(API_URL, driverClientOptions);

// Device time belongs to this registration. The server's issuedAt changes
// on token refresh and cannot date a handoff in the phone's location clock.
type StoredDriverSession = DriverDeviceProvisioningSession & {
  localRegisteredAtMs?: number;
};

type DriverSessionScope = {
  epoch: number;
  mutationId: number;
  driverId: string | null;
  bindingId: string | null;
  deviceId: string | null;
};

type ActiveRefreshEntry = {
  scope: DriverSessionScope;
  promise: Promise<DriverDeviceProvisioningSession>;
};

let client: ApiClient | null = null;
let driverClientProxy: ApiClient | null = null;
let hydrated = false;
let hydrationPromise: Promise<void> | null = null;
let activeRefresh: ActiveRefreshEntry | null = null;
let provisionedSession: StoredDriverSession | null = null;
let rotationNeedsSave = false;
let driverIdentityIssue: string | null = null;
let driverSessionEpoch = 0;
let activeSessionMutationId = 0;
let pendingCommitSession: StoredDriverSession | null = null;
let sessionStorageWritesInFlight = 0;
const apiErrorSessionScopes = new WeakMap<object, DriverSessionScope>();
const errorsThatClearedSession = new WeakSet<object>();

function markErrorClearedSession(error: unknown): void {
  if (error && (typeof error === "object" || typeof error === "function")) {
    errorsThatClearedSession.add(error as object);
  }
}

function didErrorClearSession(error: unknown): boolean {
  return Boolean(
    error &&
      (typeof error === "object" || typeof error === "function") &&
      errorsThatClearedSession.has(error as object),
  );
}

function currentSessionDriverId(): string | null {
  return provisionedSession?.driverId ?? DEV_DRIVER_ID ?? null;
}

function captureSessionScope(): DriverSessionScope {
  return {
    epoch: driverSessionEpoch,
    mutationId: activeSessionMutationId,
    driverId: currentSessionDriverId(),
    bindingId: provisionedSession?.bindingId ?? null,
    deviceId: provisionedSession?.deviceId ?? null,
  };
}

function isSameSessionScope(
  left: DriverSessionScope,
  right: DriverSessionScope,
): boolean {
  return (
    left.epoch === right.epoch &&
    left.mutationId === right.mutationId &&
    left.driverId === right.driverId &&
    left.bindingId === right.bindingId &&
    left.deviceId === right.deviceId
  );
}

function matchesSessionScope(expected: DriverSessionScope): boolean {
  if (
    driverSessionEpoch !== expected.epoch ||
    activeSessionMutationId !== expected.mutationId ||
    currentSessionDriverId() !== expected.driverId
  ) {
    return false;
  }
  if (
    expected.bindingId !== null &&
    (provisionedSession?.bindingId ?? null) !== expected.bindingId
  ) {
    return false;
  }
  if (
    expected.deviceId !== null &&
    (provisionedSession?.deviceId ?? null) !== expected.deviceId
  ) {
    return false;
  }
  return true;
}

function tagErrorWithSessionScope(
  error: unknown,
  scope: DriverSessionScope,
): void {
  if (error && (typeof error === "object" || typeof error === "function")) {
    if (!apiErrorSessionScopes.has(error as object)) {
      apiErrorSessionScopes.set(error as object, scope);
    }
  }
}

function getErrorSessionScope(error: unknown): DriverSessionScope | null {
  if (error && (typeof error === "object" || typeof error === "function")) {
    return apiErrorSessionScopes.get(error as object) ?? null;
  }
  return null;
}

function createStaleSessionError(
  message = "Driver session changed while request was in flight.",
): Error {
  return new Error(message);
}

async function reconcileStaleSessionStorage(
  staleValue: string | null,
): Promise<void> {
  try {
    // Repair only our own late result. A sign-in, logout or token rotation can
    // also finish while the native store is processing the repair itself.
    while ((await driverStorage.getItemAsync(DRIVER_SESSION_KEY)) === staleValue) {
      const session = pendingCommitSession ?? provisionedSession;
      const desired = session ? JSON.stringify(session) : null;
      if (desired === staleValue) return;
      if (desired === null) {
        await driverStorage.deleteItemAsync(DRIVER_SESSION_KEY);
      } else {
        await driverStorage.setItemAsync(DRIVER_SESSION_KEY, desired);
      }
      if (session === (pendingCommitSession ?? provisionedSession)) return;
      staleValue = desired;
    }
  } catch {
    // A native storage failure must not apply a stale session in memory.
  }
}

export function getDriverSessionEpoch(): number {
  return driverSessionEpoch;
}

export function getDriverRegistrationTimeMs(driverId: string): number | null {
  if (provisionedSession?.driverId !== driverId) return null;
  const ms = provisionedSession.localRegisteredAtMs;
  return typeof ms === "number" && Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

const driverSessionEpochListeners = new Set<() => void>();

/** Notifies on sign-in, sign-out and driver change, but not on token refresh. */
export function subscribeDriverSessionEpoch(listener: () => void): () => void {
  driverSessionEpochListeners.add(listener);
  return () => {
    driverSessionEpochListeners.delete(listener);
  };
}

/** The app config embedded in this build (app.config.ts). */
export function getDriverAppConfig(): typeof Constants.expoConfig {
  return Constants.expoConfig;
}

/**
 * `session_ended`: the session expired or was revoked (automatic sign-out);
 * an undelivered SOS is kept. `logout`: the driver logged out on purpose.
 */
export type ProtectedCacheClearEvent = { reason: "session_ended" | "logout" };
export type ProtectedCacheClearCallback = (
  event: ProtectedCacheClearEvent,
) => void | Promise<void>;
const protectedCacheClearHandlers = new Set<ProtectedCacheClearCallback>();

export type PendingDriverTaskCompletion = {
  taskId: string;
  requestId: string;
  command: DriverCompleteTaskCommand;
  createdAt: string;
  updatedAt: string;
  /** Who completed the trip. Missing on records saved by older app versions. */
  driverId?: string;
};

export type DriverAuthState =
  | "not_provisioned"
  | "provisioned"
  | "session_expired"
  | "device_revoked"
  | "driver_suspended";

function createLocalId(prefix: string): string {
  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.randomUUID === "function"
  ) {
    return `${prefix}-${globalThis.crypto.randomUUID()}`;
  }

  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function applySession(
  session: StoredDriverSession | null,
  options?: { resetEpoch?: boolean },
) {
  const previousEpoch = driverSessionEpoch;
  const previousDriverId =
    provisionedSession?.driverId ?? DEV_DRIVER_ID ?? null;
  const nextDriverId = session?.driverId ?? DEV_DRIVER_ID ?? null;
  if (options?.resetEpoch || nextDriverId !== previousDriverId) {
    driverSessionEpoch += 1;
  }
  provisionedSession = session;
  rotationNeedsSave = false;
  client = session
    ? createDriverBearerClient(
        API_URL,
        session.accessToken,
        driverClientOptions,
      )
    : DEV_DRIVER_ID
      ? createDriverClient(API_URL, DEV_DRIVER_ID, driverClientOptions)
      : null;
  setDriverLocaleOwner(nextDriverId);
  setDriverJobsCacheSession(nextDriverId, options);
  setDriverSosOutboxSession(nextDriverId, {
    sessionEpoch: driverSessionEpoch,
    resetEpoch: options?.resetEpoch,
  });
  if (activeRefresh && !matchesSessionScope(activeRefresh.scope)) {
    activeRefresh = null;
  }
  if (driverSessionEpoch !== previousEpoch) {
    for (const listener of Array.from(driverSessionEpochListeners)) {
      try {
        listener();
      } catch {
        // A listener must never block sign-in or sign-out.
      }
    }
  }
}

function setDriverIdentityIssue(message: string | null) {
  driverIdentityIssue = message?.trim() ? message.trim() : null;
}

export function sanitizeLogMessage(message: unknown): string | null {
  if (message === null || message === undefined) {
    return null;
  }
  let str: string;
  if (typeof message === "string") {
    str = message;
  } else if (message instanceof Error) {
    str = message.message;
  } else {
    try {
      str =
        typeof message === "object" ? JSON.stringify(message) : String(message);
    } catch {
      str = String(message);
    }
  }

  if (!str.trim()) {
    return null;
  }

  return str
    .replace(/Bearer\s+[^\s"']+/gi, "Bearer [REDACTED]")
    .replace(
      /eyJ[A-Za-z0-9\-_=]+\.[A-Za-z0-9\-_=]+\.?[A-Za-z0-9\-_=]*/g,
      "[REDACTED_JWT]",
    )
    .replace(
      /(["']?(?:accessToken|access_token|refreshToken|refresh_token|idToken|id_token|authToken|auth_token|deviceToken|device_token|activationToken|activation_token|registrationCode|registration_code|registrationContact|registration_contact|secret|clientSecret|client_secret|token)["']?\s*:\s*["'])([^"']+)(["'])/gi,
      "$1[REDACTED]$3",
    )
    .replace(
      /(["']?(?:accessToken|access_token|refreshToken|refresh_token|idToken|id_token|authToken|auth_token|deviceToken|device_token|activationToken|activation_token|registrationCode|registration_code|registrationContact|registration_contact|secret|clientSecret|client_secret|token)["']?\s*:\s*)([^\s,{}'"]+)/gi,
      "$1[REDACTED]",
    )
    .replace(
      /((?:accessToken|access_token|refreshToken|refresh_token|idToken|id_token|authToken|auth_token|deviceToken|device_token|activationToken|activation_token|registrationCode|registration_code|registrationContact|registration_contact|secret|clientSecret|client_secret|token)=)([^&\s"']+)/gi,
      "$1[REDACTED]",
    );
}

function parseApiError(error: unknown): {
  status: number | null;
  code: string | null;
  message: string | null;
} {
  let status: number | null = null;
  let code: string | null = null;
  let message: string | null = null;
  let rawBody: string | null = null;

  if (error && typeof error === "object") {
    if (
      "statusCode" in error &&
      typeof (error as { statusCode: unknown }).statusCode === "number"
    ) {
      status = (error as { statusCode: number }).statusCode;
    } else if (
      "status" in error &&
      typeof (error as { status: unknown }).status === "number"
    ) {
      status = (error as { status: number }).status;
    }

    if (
      "code" in error &&
      typeof (error as { code: unknown }).code === "string"
    ) {
      code = (error as { code: string }).code;
    }

    if (
      "apiMessage" in error &&
      typeof (error as { apiMessage: unknown }).apiMessage === "string"
    ) {
      message = (error as { apiMessage: string }).apiMessage;
    }

    if (
      "rawBody" in error &&
      typeof (error as { rawBody: unknown }).rawBody === "string"
    ) {
      rawBody = (error as { rawBody: string }).rawBody;
    }
  }

  const payloadText =
    rawBody ??
    (error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "");

  const apiMatch = /^API error (\d+):\s*(.*)$/s.exec(payloadText);
  const jsonCandidate = apiMatch ? apiMatch[2] : payloadText;

  if (apiMatch && status === null) {
    status = Number.parseInt(apiMatch[1], 10);
  }

  if (jsonCandidate?.trim()) {
    try {
      const payload = JSON.parse(jsonCandidate.trim()) as {
        error?: { code?: string; message?: string };
        code?: string;
        message?: string;
      };
      if (payload.error?.code) {
        code = payload.error.code;
      } else if (payload.code) {
        code = payload.code;
      }
      if (payload.error?.message) {
        message = sanitizeLogMessage(payload.error.message);
      } else if (payload.message) {
        message = sanitizeLogMessage(payload.message);
      }
    } catch {
      // not json, keep existing code/message
    }
  }

  const rawFallback =
    error instanceof Error && error.message.trim()
      ? error.message.trim()
      : typeof error === "string" && error.trim()
        ? error.trim()
        : null;
  const fallback = sanitizeLogMessage(rawFallback);

  return {
    status,
    code,
    message: message ?? fallback,
  };
}

function isUnauthorized401Error(error: unknown): boolean {
  const parsed = parseApiError(error);
  if (parsed.status === 401) {
    return true;
  }
  if (
    parsed.code === "UNAUTHORIZED" ||
    parsed.code === "JWT_INVALID" ||
    parsed.code === "DRIVER_DEVICE_REFRESH_INVALID" ||
    parsed.code === "DRIVER_DEVICE_SESSION_INVALID" ||
    parsed.code === "DRIVER_DEVICE_REUSE_DETECTED"
  ) {
    return true;
  }
  return false;
}

function isForbidden403Error(error: unknown): boolean {
  const parsed = parseApiError(error);
  if (parsed.status === 403) {
    return true;
  }
  if (
    parsed.code === "DRIVER_AUTH_SUSPENDED" ||
    parsed.code === "DRIVER_AUTH_REVOKED" ||
    parsed.code === "DRIVER_CERT_INVALID" ||
    parsed.code === "DRIVER_DEVICE_BINDING_FORBIDDEN" ||
    parsed.code === "FORBIDDEN"
  ) {
    return true;
  }
  return false;
}

function isDriverSessionAuthFailure(error: unknown): boolean {
  return isUnauthorized401Error(error);
}

function getDriverIdentityIssueMessage(error: unknown): string {
  const parsed = parseApiError(error);
  switch (parsed.code) {
    case "DRIVER_DEVICE_REUSE_DETECTED":
      return "偵測到裝置憑證異常重複使用，系統已自動撤銷憑證並安全登出，請重新註冊。";
    case "DRIVER_DEVICE_REFRESH_INVALID":
    case "DRIVER_DEVICE_SESSION_INVALID":
      return "這支手機的司機綁定已失效或被撤銷。請向車隊索取新的啟用通知，重新綁定這支手機。";
    case "DRIVER_AUTH_SUSPENDED":
      return "此司機帳號已被停權，暫時無法登入系統。";
    case "DRIVER_AUTH_REVOKED":
      return "此司機帳號已退役或撤銷，請聯絡平台管理員。";
    case "DRIVER_CERT_INVALID":
      return "司機證件狀態無效，請聯絡平台管理員重新啟用。";
    case "DRIVER_DEVICE_BINDING_FORBIDDEN":
      return "無權存取或變更此裝置的司機綁定，請重新登入。";
    default:
      return parsed.message && !parsed.message.startsWith("API error ")
        ? sanitizeLogMessage(parsed.message)!
        : "裝置登入已失效，請重新註冊。";
  }
}

export function formatDriverError(
  error: unknown,
  fallback = "操作失敗，請稍後再試。",
): string {
  if (error === null || error === undefined) {
    return fallback;
  }

  const parsed = parseApiError(error);
  if (parsed.code) {
    const knownMessage = getDriverIdentityIssueMessage(error);
    if (knownMessage) {
      return knownMessage;
    }
  }

  if (parsed.message) {
    const sanitized = sanitizeLogMessage(parsed.message);
    if (sanitized && !sanitized.startsWith("API error ")) {
      return sanitized;
    }
  }

  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : null;

  const sanitizedRaw = sanitizeLogMessage(rawMessage);
  if (sanitizedRaw && !sanitizedRaw.startsWith("API error ")) {
    return sanitizedRaw;
  }

  return fallback;
}

function isTerminalDriverCompletionError(error: unknown): boolean {
  const parsed = parseApiError(error);
  return (
    parsed.code === "MIN_PHOTO_COUNT_NOT_MET" ||
    parsed.code === "PROOF_REQUIRED" ||
    parsed.code === "EXPENSE_PROOF_REQUIRED" ||
    parsed.code === "TASK_ALREADY_COMPLETED"
  );
}

function getReplayHeaders(requestId: string): Record<string, string> {
  return {
    "X-Request-Id": requestId,
    "Idempotency-Key": requestId,
  };
}

export function registerProtectedCacheClearHandler(
  handler: ProtectedCacheClearCallback,
): () => void {
  protectedCacheClearHandlers.add(handler);
  return () => {
    protectedCacheClearHandlers.delete(handler);
  };
}

type StoredSosCaseOwnership = {
  delivered: boolean;
  /** Marked 誤觸 or 不用了: it will never be sent, so nothing to keep. */
  dismissed: boolean;
  ownerDriverId: string | null;
  /** The SOS screen noted that the session ended while it was undelivered. */
  sessionLost: boolean;
  /** Has what the SOS screen needs to load and send it again. */
  complete: boolean;
};

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

// Reads only what session handling needs from the stored SOS case
// (lib/driver-sos-outbox owns the format): whether the server has a receipt,
// and which driver raised it.
async function readStoredSosCaseOwnership(): Promise<StoredSosCaseOwnership | null> {
  const raw = await driverStorage.getItemAsync(DRIVER_SOS_ACTIVE_CASE_KEY);
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as {
      clientEventId?: unknown;
      originalTriggeredAt?: unknown;
      receipt?: unknown;
      ownerDriverId?: unknown;
      sessionLostAt?: unknown;
      falseAlarm?: { dismissed?: unknown };
    };
    return {
      delivered: Boolean(parsed?.receipt),
      dismissed: parsed?.falseAlarm?.dismissed === true,
      ownerDriverId:
        typeof parsed?.ownerDriverId === "string" ? parsed.ownerDriverId : null,
      sessionLost: isNonEmptyString(parsed?.sessionLostAt),
      complete:
        isNonEmptyString(parsed?.clientEventId) &&
        isNonEmptyString(parsed?.originalTriggeredAt),
    };
  } catch {
    return {
      delivered: true,
      dismissed: false,
      ownerDriverId: null,
      sessionLost: false,
      complete: false,
    };
  }
}

/** An SOS the SOS screen would still send: no receipt, not 誤觸 / 不用了. */
function isUndeliveredSosCase(
  stored: StoredSosCaseOwnership | null,
): stored is StoredSosCaseOwnership {
  return Boolean(
    stored && stored.complete && !stored.delivered && !stored.dismissed,
  );
}

function signedInDriverId(): string | null {
  return DEV_DRIVER_ID || provisionedSession?.driverId || null;
}

/**
 * `undelivered`: this device holds an SOS raised by the signed-in driver that
 * has not reached the server. `unknown`: the stored SOS could not be read.
 */
export type SignedInDriverSosState = "undelivered" | "none" | "unknown";

/**
 * For screens other than SOS while signed in (home, settings). Never another
 * driver's SOS. One saved without an owner (an older app version) counts,
 * because the SOS screen sends it under this sign-in. Read only and never
 * throws: a storage error is `unknown`.
 */
export async function getSignedInDriverSosState(): Promise<SignedInDriverSosState> {
  try {
    const driverId = isDriverIdentityProvisioned() ? signedInDriverId() : null;
    if (!driverId) {
      return "none";
    }
    const stored = await readStoredSosCaseOwnership();
    return isUndeliveredSosCase(stored) &&
      (stored.ownerDriverId === null || stored.ownerDriverId === driverId)
      ? "undelivered"
      : "none";
  } catch {
    return "unknown";
  }
}

/** Home shows the SOS card only for a known unsent SOS, never for `unknown`. */
export async function hasUndeliveredSosOfSignedInDriver(): Promise<boolean> {
  return (await getSignedInDriverSosState()) === "undelivered";
}

function sosKeptThroughSignOutNoted(): boolean {
  try {
    return hasUndeliveredSosKeptThroughSignOut();
  } catch {
    return false;
  }
}

/**
 * For the sign-in screen while signed out: true when an SOS that has not
 * reached the server was kept through an automatic sign-out (the session
 * expired or was revoked). No one is signed in, so there is no driver to
 * compare with; the next sign-in discards it if another driver signs in.
 * Read only and never throws. If the stored SOS cannot be read, this errs
 * toward warning: it relies on what the sign-out noted, and the sign-out also
 * notes a kept SOS when it could not read the stored one (it keeps it then).
 */
export async function hasUndeliveredSosAfterSessionLost(): Promise<boolean> {
  try {
    if (isDriverIdentityProvisioned()) {
      return false;
    }
    const stored = await readStoredSosCaseOwnership();
    return (
      isUndeliveredSosCase(stored) &&
      (stored.sessionLost || sosKeptThroughSignOutNoted())
    );
  } catch {
    return sosKeptThroughSignOutNoted();
  }
}

async function shouldKeepUndeliveredSosCase(): Promise<boolean> {
  try {
    const stored = await readStoredSosCaseOwnership();
    return stored !== null && !stored.delivered && !stored.dismissed;
  } catch {
    // Cannot tell: never risk deleting an SOS that has not reached the server.
    return true;
  }
}

// After a sign-in: an SOS kept through an automatic sign-out belongs to the
// driver who raised it. Discard it when someone else signs in on this device.
async function discardSosCaseOfOtherDriver(driverId: string): Promise<void> {
  await clearStoredDriverSosActiveCaseOfOtherDriver(driverId);
}

/**
 * `keepUndeliveredSos` is for automatic sign-outs (expired or revoked
 * session): an SOS that has not reached the server stays on the device and
 * is resent when the same driver signs back in. An explicit logout clears it.
 */
async function clearProtectedCachedData(
  options: { keepUndeliveredSos?: boolean } = {},
  expectedEpoch?: number,
): Promise<void> {
  const keepSosCase = options.keepUndeliveredSos
    ? await shouldKeepUndeliveredSosCase()
    : false;
  if (expectedEpoch !== undefined && driverSessionEpoch !== expectedEpoch) {
    return;
  }
  noteDriverSosSessionCleared({
    explicitLogout: !options.keepUndeliveredSos,
    keptUndeliveredSos: keepSosCase,
  });
  clearDriverJobsSnapshot({ advanceEpoch: true });
  const event: ProtectedCacheClearEvent = {
    reason: options.keepUndeliveredSos ? "session_ended" : "logout",
  };
  // Start every subscriber in this signed-out epoch. Waiting on a native
  // location stop first could deliver A's logout to screens now owned by B.
  await Promise.allSettled([
    // A kept SOS is flagged on the device, so the sign-in screen still warns
    // after the app restarts (the in-memory note does not survive that).
    keepSosCase
      ? markStoredDriverSosSessionLost()
      : clearStoredDriverSosActiveCase(),
    driverStorage.deleteItemAsync("drts.safetyOperator.queue"),
    driverStorage.deleteItemAsync("drts.driver.trackingSessionMarker"),
    ...Array.from(protectedCacheClearHandlers, async (handler) => handler(event)),
  ]);
}

export function getDriverAuthState(): DriverAuthState {
  if (!isDriverIdentityProvisioned()) {
    if (!driverIdentityIssue) {
      return "not_provisioned";
    }
    if (
      driverIdentityIssue.includes("停權") ||
      driverIdentityIssue.includes("證件")
    ) {
      return "driver_suspended";
    }
    if (
      driverIdentityIssue.includes("失效") ||
      driverIdentityIssue.includes("過期")
    ) {
      return "session_expired";
    }
    if (
      driverIdentityIssue.includes("撤銷") ||
      driverIdentityIssue.includes("退役") ||
      driverIdentityIssue.includes("重複使用")
    ) {
      return "device_revoked";
    }
    return "session_expired";
  }
  return "provisioned";
}

export function getProvisionedSession(): DriverDeviceProvisioningSession | null {
  return provisionedSession;
}

export function getDriverIdentityIssue(): string | null {
  return driverIdentityIssue;
}

export async function recoverDriverSessionFromApiError(
  error: unknown,
  expectedScope?: DriverSessionScope,
): Promise<boolean> {
  if (!isDriverSessionAuthFailure(error)) {
    return false;
  }

  if (didErrorClearSession(error)) {
    return !isDriverIdentityProvisioned();
  }

  const scope = expectedScope ?? getErrorSessionScope(error);
  if (scope) {
    if (!matchesSessionScope(scope)) {
      return false;
    }
    const cleared = await clearStoredSession({
      keepUndeliveredSos: true,
      expectedScope: scope,
      issueMessage: getDriverIdentityIssueMessage(error),
    });
    if (!cleared) {
      return false;
    }
    hydrated = true;
    return true;
  }

  await clearStoredSession({
    keepUndeliveredSos: true,
    issueMessage: getDriverIdentityIssueMessage(error),
  });
  hydrated = true;
  return true;
}

async function getOrCreateDeviceId(): Promise<string> {
  const existing = await driverStorage.getItemAsync(DRIVER_DEVICE_ID_KEY);
  if (existing?.trim()) {
    return existing;
  }

  const deviceId = createLocalId("device");
  await driverStorage.setItemAsync(DRIVER_DEVICE_ID_KEY, deviceId);
  return deviceId;
}

export async function getDriverDeviceId(): Promise<string> {
  return getOrCreateDeviceId();
}

async function clearStoredSession(
  options: {
    keepUndeliveredSos?: boolean;
    expectedScope?: DriverSessionScope;
    issueMessage?: string | null;
  } = {},
): Promise<boolean> {
  if (options.expectedScope && !matchesSessionScope(options.expectedScope)) {
    return false;
  }

  activeSessionMutationId += 1;
  const myMutationId = activeSessionMutationId;
  pendingCommitSession = null;
  if (options.issueMessage !== undefined) {
    setDriverIdentityIssue(options.issueMessage);
  }
  sessionStorageWritesInFlight += 1;
  try {
    applySession(null, { resetEpoch: true });
    const clearedEpoch = driverSessionEpoch;
    await Promise.all([
      driverStorage.deleteItemAsync(DRIVER_SESSION_KEY),
      clearProtectedCachedData(options, clearedEpoch),
    ]);
    if (
      activeSessionMutationId !== myMutationId ||
      driverSessionEpoch !== clearedEpoch
    ) {
      await reconcileStaleSessionStorage(null);
      return false;
    }
  } finally {
    sessionStorageWritesInFlight -= 1;
  }
  return true;
}

// Storing a completion and removing one run one after the other, so a removal
// never deletes a completion that was stored after it looked.
let pendingCompletionWrite: Promise<unknown> = Promise.resolve();

function runPendingCompletionWrite<T>(write: () => Promise<T>): Promise<T> {
  const result = pendingCompletionWrite.then(write);
  pendingCompletionWrite = result.catch(() => undefined);
  return result;
}

async function persistPendingDriverTaskCompletion(
  pending: PendingDriverTaskCompletion,
): Promise<void> {
  await runPendingCompletionWrite(() =>
    driverStorage.setItemAsync(
      DRIVER_PENDING_TASK_COMPLETION_KEY,
      JSON.stringify(pending),
    ),
  );
}

function parsePendingDriverTaskCompletion(
  raw: string,
): PendingDriverTaskCompletion | null {
  try {
    const pending = JSON.parse(raw) as PendingDriverTaskCompletion | null;
    return pending?.taskId?.trim() &&
      pending.requestId?.trim() &&
      pending.command?.completedAt
      ? pending
      : null;
  } catch {
    return null;
  }
}

async function loadPendingDriverTaskCompletion(): Promise<PendingDriverTaskCompletion | null> {
  const raw = await driverStorage.getItemAsync(
    DRIVER_PENDING_TASK_COMPLETION_KEY,
  );
  if (!raw) {
    return null;
  }

  const pending = parsePendingDriverTaskCompletion(raw);
  if (!pending) {
    await runPendingCompletionWrite(async () => {
      const stored = await driverStorage.getItemAsync(
        DRIVER_PENDING_TASK_COMPLETION_KEY,
      );
      if (stored === raw) {
        await driverStorage.deleteItemAsync(DRIVER_PENDING_TASK_COMPLETION_KEY);
      }
    });
  }
  return pending;
}

/** Removes this completion only. Another task's or a newer one stays stored. */
async function clearPendingDriverTaskCompletion(
  settled: Pick<PendingDriverTaskCompletion, "taskId" | "requestId">,
): Promise<void> {
  await runPendingCompletionWrite(async () => {
    const raw = await driverStorage.getItemAsync(
      DRIVER_PENDING_TASK_COMPLETION_KEY,
    );
    const stored = raw ? parsePendingDriverTaskCompletion(raw) : null;
    if (
      stored?.taskId === settled.taskId &&
      stored.requestId === settled.requestId
    ) {
      await driverStorage.deleteItemAsync(DRIVER_PENDING_TASK_COMPLETION_KEY);
    }
  });
}

async function persistRegisteredSession(
  registration: DriverDeviceProvisioningSession,
): Promise<boolean> {
  // Save this even if the separate location boundary cannot be written,
  // or tracking starts for the first time in a later process.
  const session: StoredDriverSession = {
    ...registration,
    localRegisteredAtMs: Date.now(),
  };
  const serialized = JSON.stringify(session);
  const myMutationId = ++activeSessionMutationId;
  pendingCommitSession = session;
  sessionStorageWritesInFlight += 1;
  try {
    await driverStorage.setItemAsync(DRIVER_SESSION_KEY, serialized);
    if (activeSessionMutationId !== myMutationId) {
      await reconcileStaleSessionStorage(serialized);
      return false;
    }
    applySession(session, { resetEpoch: true });
    return true;
  } finally {
    sessionStorageWritesInFlight -= 1;
    if (pendingCommitSession === session) {
      pendingCommitSession = null;
    }
  }
}

function belongsToBinding(
  session: DriverDeviceProvisioningSession,
  scope: DriverSessionScope,
): boolean {
  return (
    session?.driverId === scope.driverId &&
    session.bindingId === scope.bindingId &&
    session.deviceId === scope.deviceId
  );
}

async function saveRotatedSession(
  session: DriverDeviceProvisioningSession,
  scope: DriverSessionScope,
): Promise<void> {
  const serialized = JSON.stringify(session);
  const isCurrent = () =>
    matchesSessionScope(scope) && provisionedSession === session;
  const write = () =>
    driverStorage.setItemAsync(DRIVER_SESSION_KEY, serialized).then(
      () => true,
      () => false,
    );
  sessionStorageWritesInFlight += 1;
  try {
    // Retry a transient failure once before the OS can stop this process.
    // If the store stays locked, foreground hydration will try again.
    let saved = await write();
    if (!saved && isCurrent()) saved = await write();
    // A foreground retry can finish after another rotation of this binding.
    if (!isCurrent()) {
      await reconcileStaleSessionStorage(serialized);
      return;
    }
    rotationNeedsSave = !saved;
  } finally {
    sessionStorageWritesInFlight -= 1;
  }
}

export function hasDriverDevOverride(): boolean {
  return Boolean(DEV_DRIVER_ID);
}

export function isDriverIdentityHydrated(): boolean {
  return hydrated;
}

export async function initializeDriverIdentity(): Promise<void> {
  // An older native write can briefly expose another driver's session before
  // its completion handler restores the current value. Keep the live identity
  // throughout that window, including the signed-out state during deletion.
  if (sessionStorageWritesInFlight > 0) {
    return;
  }
  if (hydrationPromise) {
    return hydrationPromise;
  }

  const startEpoch = driverSessionEpoch;
  const startMutationId = activeSessionMutationId;
  const startSession = provisionedSession;

  const promise = (async () => {
    if (DEV_DRIVER_ID) {
      setDriverIdentityIssue(null);
      applySession(null);
      hydrated = true;
      return;
    }

    const storedSessionJson =
      await driverStorage.getItemAsync(DRIVER_SESSION_KEY);
    if (
      driverSessionEpoch !== startEpoch ||
      activeSessionMutationId !== startMutationId ||
      provisionedSession !== startSession ||
      sessionStorageWritesInFlight > 0
    ) {
      hydrated = true;
      return;
    }
    if (!storedSessionJson) {
      setDriverIdentityIssue(null);
      applySession(null, { resetEpoch: true });
      hydrated = true;
      return;
    }

    let storedSession: StoredDriverSession;
    try {
      storedSession = JSON.parse(
        storedSessionJson,
      ) as StoredDriverSession;
    } catch {
      if (
        driverSessionEpoch !== startEpoch ||
        activeSessionMutationId !== startMutationId
      ) {
        hydrated = true;
        return;
      }
      await clearStoredSession({
        keepUndeliveredSos: true,
        issueMessage: "裝置登入資料已失效，請重新註冊。",
      });
      hydrated = true;
      return;
    }

    // A locked device may still hold the consumed token. Retry only for this
    // binding, leaving sign-out and replacement sessions authoritative.
    const scope = captureSessionScope();
    if (
      rotationNeedsSave &&
      startSession &&
      belongsToBinding(storedSession, scope)
    ) {
      await saveRotatedSession(startSession, scope);
      return;
    }

    // Restore identity synchronously from stored session without requiring network round trip
    applySession(storedSession);
    setDriverIdentityIssue(null);
    hydrated = true;
  })().finally(() => {
    if (hydrationPromise === promise) {
      hydrationPromise = null;
    }
  });

  hydrationPromise = promise;
  return promise;
}

async function refreshDriverSessionForScope(
  expectedScope: DriverSessionScope,
): Promise<DriverDeviceProvisioningSession> {
  if (!matchesSessionScope(expectedScope)) {
    const staleError = createStaleSessionError();
    tagErrorWithSessionScope(staleError, expectedScope);
    throw staleError;
  }

  if (activeRefresh && isSameSessionScope(activeRefresh.scope, expectedScope)) {
    return activeRefresh.promise;
  }

  if (!provisionedSession) {
    throw new Error(
      "Cannot refresh driver session: no provisioned session found.",
    );
  }

  const sessionToRefresh = provisionedSession;
  const entry: ActiveRefreshEntry = {
    scope: expectedScope,
    promise: undefined as unknown as Promise<DriverDeviceProvisioningSession>,
  };

  entry.promise = (async () => {
    try {
      const replacement = await publicClient.refreshDriverDeviceSession({
        refreshToken: sessionToRefresh.refreshToken,
        deviceId: sessionToRefresh.deviceId,
      });

      if (
        !matchesSessionScope(expectedScope) ||
        !belongsToBinding(replacement, expectedScope)
      ) {
        const staleError = createStaleSessionError();
        tagErrorWithSessionScope(staleError, expectedScope);
        throw staleError;
      }

      // The server has consumed the old token. Keep its replacement even if
      // SecureStore is locked, and await the write before releasing waiters.
      const refreshedSession: StoredDriverSession = {
        ...replacement,
        localRegisteredAtMs: sessionToRefresh.localRegisteredAtMs,
      };
      applySession(refreshedSession);
      await saveRotatedSession(refreshedSession, expectedScope);
      if (!matchesSessionScope(expectedScope)) {
        const staleError = createStaleSessionError();
        tagErrorWithSessionScope(staleError, expectedScope);
        throw staleError;
      }
      setDriverIdentityIssue(null);
      return refreshedSession;
    } catch (error) {
      tagErrorWithSessionScope(error, expectedScope);
      if (isDriverSessionAuthFailure(error) && matchesSessionScope(expectedScope)) {
        const cleared = await clearStoredSession({
          keepUndeliveredSos: true,
          expectedScope,
          issueMessage: getDriverIdentityIssueMessage(error),
        });
        if (cleared) {
          markErrorClearedSession(error);
        }
      }
      throw error;
    }
  })().finally(() => {
    if (activeRefresh === entry) {
      activeRefresh = null;
    }
  });

  activeRefresh = entry;
  return entry.promise;
}

export async function refreshDriverSessionSingleFlight(): Promise<DriverDeviceProvisioningSession> {
  return refreshDriverSessionForScope(captureSessionScope());
}

export function isDriverIdentityProvisioned(): boolean {
  return Boolean(DEV_DRIVER_ID || provisionedSession?.accessToken);
}

async function registerDriverDeviceWithProof(
  proof:
    | { registrationCode: string; registrationContact: string }
    | { activationToken: string },
  deviceLabel?: string,
): Promise<DriverDeviceProvisioningSession> {
  const deviceId = await getOrCreateDeviceId();
  const session = await publicClient.registerDriverDevice({
    ...proof,
    deviceId,
    deviceLabel: deviceLabel?.trim() || null,
  });
  const persisted = await persistRegisteredSession(session);
  if (persisted) {
    setDriverIdentityIssue(null);
    await discardSosCaseOfOtherDriver(session.driverId);
    noteDriverSosSignedIn();
    hydrated = true;
  }
  return session;
}

export async function registerDriverDevice(
  registrationCode: string,
  registrationContact: string,
  deviceLabel?: string,
): Promise<DriverDeviceProvisioningSession> {
  return registerDriverDeviceWithProof(
    { registrationCode, registrationContact },
    deviceLabel,
  );
}

export async function activateDriverDevice(
  activationToken: string,
): Promise<"activated" | "already_signed_in"> {
  await initializeDriverIdentity();
  if (isDriverIdentityProvisioned()) return "already_signed_in";

  await registerDriverDeviceWithProof({ activationToken });
  return "activated";
}

export function formatDriverRegistrationError(error: unknown): string {
  switch (parseApiError(error).code) {
    case "DRIVER_REGISTRATION_INVALID":
      return "無法驗證裝置。手動註冊請核對車隊登記手機和最新的六位數註冊碼。啟用連結或註冊碼若已過期或使用過，請聯絡車隊。";
    case "DRIVER_AUTH_SUSPENDED":
    case "DRIVER_AUTH_REVOKED":
    case "DRIVER_CERT_INVALID":
      return getDriverIdentityIssueMessage(error);
    case "DRIVER_ONBOARDING_UNAVAILABLE":
      return "註冊服務暫時無法使用，請稍後再試。";
    default:
      return "裝置驗證失敗。請稍後再試，或聯絡車隊。";
  }
}

export async function clearDriverProvisioning(): Promise<void> {
  await clearStoredSession({ issueMessage: null });
  hydrated = true;
}

export async function revokeDriverDeviceBinding(): Promise<void> {
  if (DEV_DRIVER_ID || !provisionedSession) {
    await clearStoredSession({ issueMessage: null });
    hydrated = true;
    return;
  }

  const revokeScope = captureSessionScope();
  try {
    const session = provisionedSession;
    const bearerClient = createDriverBearerClient(
      API_URL,
      session.accessToken,
      driverClientOptions,
    );
    await bearerClient.revokeDriverDeviceBinding({
      bindingId: session.bindingId,
      deviceId: session.deviceId,
    });
  } catch {
    // If remote revoke fails (e.g. offline or server error), local credentials
    // are still safely wiped in finally block to ensure local logout posture.
  } finally {
    if (matchesSessionScope(revokeScope)) {
      await clearStoredSession({
        expectedScope: revokeScope,
        issueMessage: null,
      });
      hydrated = true;
    }
  }
}

export async function getPendingDriverTaskCompletion(): Promise<PendingDriverTaskCompletion | null> {
  return loadPendingDriverTaskCompletion();
}

export type DriverTaskCompletionReadback = {
  /** The stored completion as it was before the task read started. */
  pending: PendingDriverTaskCompletion;
  /** The driver the tasks were read for. */
  driverId: string | null;
  /** Tasks from a successful server read, never from the saved list. */
  tasks: ReadonlyArray<DriverTaskRecord | UnifiedDriverTaskView>;
  refresh?: UiRefreshMetadata | null;
};

function isLiveServerRead(refresh: UiRefreshMetadata | null | undefined) {
  return (
    !refresh ||
    (refresh.dataFreshness === "fresh" &&
      refresh.source !== "cache" &&
      refresh.source !== "static")
  );
}

function readbackConfirmsCompletion({
  pending,
  driverId,
  tasks,
  refresh,
}: DriverTaskCompletionReadback): boolean {
  if (
    !driverId ||
    !isDriverIdentityProvisioned() ||
    getDriverId() !== driverId ||
    (pending.driverId && pending.driverId !== driverId) ||
    !isLiveServerRead(refresh)
  ) {
    return false;
  }
  return tasks.some((task) => {
    if (task.taskId !== pending.taskId || !isLiveServerRead(task.refresh)) {
      return false;
    }
    // The unified list carries no driver id: the server returns the signed-in
    // driver's tasks only.
    return "orderDomain" in task
      ? task.orderDomain === "owned" && task.localStatus === "completed"
      : task.driverId === driverId &&
          (!task.sourcePlatform || task.sourcePlatform === "drts") &&
          task.status === "completed";
  });
}

/**
 * The server can complete a trip whose reply never arrives. Once a later read
 * shows that task completed, the stored completion has nothing left to send
 * and is removed without another request. Returns what still waits to be sent.
 */
export async function settlePendingDriverTaskCompletion(
  readback: DriverTaskCompletionReadback,
): Promise<PendingDriverTaskCompletion | null> {
  if (!readbackConfirmsCompletion(readback)) {
    return readback.pending;
  }
  try {
    await clearPendingDriverTaskCompletion(readback.pending);
    return await loadPendingDriverTaskCompletion();
  } catch {
    // Storage is unavailable. The next read tries again.
    return readback.pending;
  }
}

let pendingCompletionInFlight: {
  requestId: string;
  promise: Promise<DriverTaskRecord>;
} | null = null;

async function postPendingDriverTaskCompletion(
  pending: PendingDriverTaskCompletion,
): Promise<DriverTaskRecord> {
  const requestScope = captureSessionScope();
  try {
    const task = await getDriverClient().completeTask(
      pending.taskId,
      pending.command,
      {
        headers: getReplayHeaders(pending.requestId),
      },
    );
    await clearPendingDriverTaskCompletion(pending);
    return task;
  } catch (error) {
    if (await recoverDriverSessionFromApiError(error, requestScope)) {
      throw error;
    }

    if (isTerminalDriverCompletionError(error)) {
      await clearPendingDriverTaskCompletion(pending);
    }

    throw error;
  }
}

/**
 * The driver's own submit and the background replay can reach the same stored
 * completion at the same time. Both share one request instead of sending it
 * twice.
 */
async function sendPendingDriverTaskCompletion(
  pending: PendingDriverTaskCompletion,
): Promise<DriverTaskRecord> {
  if (pendingCompletionInFlight?.requestId === pending.requestId) {
    return pendingCompletionInFlight.promise;
  }

  const promise = postPendingDriverTaskCompletion(pending);
  pendingCompletionInFlight = { requestId: pending.requestId, promise };
  try {
    return await promise;
  } finally {
    if (pendingCompletionInFlight?.promise === promise) {
      pendingCompletionInFlight = null;
    }
  }
}

export async function replayPendingDriverTaskCompletion(options?: {
  canSend?: (pending: PendingDriverTaskCompletion) => boolean;
}): Promise<DriverTaskRecord | null> {
  const pending = await loadPendingDriverTaskCompletion();
  if (!pending) {
    return null;
  }
  if (options?.canSend && !options.canSend(pending)) {
    return null;
  }
  return sendPendingDriverTaskCompletion(pending);
}

export async function listUnifiedDriverTasksWithMeta(filters?: {
  driverId?: string;
}): Promise<UnifiedDriverTaskListResponse> {
  const client = getDriverClient() as ApiClient & {
    listUnifiedDriverTasksWithMeta?: (filters?: {
      driverId?: string;
    }) => Promise<UnifiedDriverTaskListResponse>;
  };
  if (typeof client.listUnifiedDriverTasksWithMeta === "function") {
    return await client.listUnifiedDriverTasksWithMeta(filters);
  }
  const items = await client.listUnifiedDriverTasks(filters);
  return { items };
}

export async function acceptForwardedDriverOffer(
  taskId: string,
  options?: { expectedOfferEpoch?: number | null },
): Promise<ForwardedDriverActionResponse> {
  const command: DriverForwardedOrderAcceptCommand = {};
  if (
    typeof options?.expectedOfferEpoch === "number" &&
    Number.isSafeInteger(options.expectedOfferEpoch) &&
    options.expectedOfferEpoch > 0
  ) {
    command.expectedOfferEpoch = options.expectedOfferEpoch;
  }
  const requestScope = captureSessionScope();
  try {
    return await getDriverClient().acceptForwardedOrder(taskId, command);
  } catch (error) {
    await recoverDriverSessionFromApiError(error, requestScope);
    throw error;
  }
}

export async function rejectForwardedDriverOffer(
  taskId: string,
  reason?: string | null,
  options?: { expectedOfferEpoch?: number | null },
): Promise<ForwardedDriverActionResponse> {
  const trimmedReason = reason?.trim() ? reason.trim() : null;
  const command: DriverForwardedOrderRejectCommand = {
    reason: trimmedReason,
  };
  if (
    typeof options?.expectedOfferEpoch === "number" &&
    Number.isSafeInteger(options.expectedOfferEpoch) &&
    options.expectedOfferEpoch > 0
  ) {
    command.expectedOfferEpoch = options.expectedOfferEpoch;
  }
  const requestScope = captureSessionScope();
  try {
    return await getDriverClient().rejectForwardedOrder(taskId, command);
  } catch (error) {
    await recoverDriverSessionFromApiError(error, requestScope);
    throw error;
  }
}

export async function submitDriverTaskCompletion(
  taskId: string,
  command: DriverCompleteTaskCommand,
): Promise<DriverTaskRecord> {
  const now = new Date().toISOString();
  const pending: PendingDriverTaskCompletion = {
    taskId,
    requestId: createLocalId("driver-task-complete"),
    command,
    createdAt: now,
    updatedAt: now,
    ...(isDriverIdentityProvisioned() ? { driverId: getDriverId() } : {}),
  };
  await persistPendingDriverTaskCompletion(pending);

  // Send what was just stored: a replay may already have sent and cleared it.
  return sendPendingDriverTaskCompletion(pending);
}

function createDriverClientProxy(): ApiClient {
  return new Proxy({} as ApiClient, {
    has(_target, prop) {
      return Boolean(client && prop in client);
    },
    get(_target, prop) {
      if (!client) {
        throw new Error(
          "Driver identity is not provisioned. Complete device registration or " +
            "set EXPO_PUBLIC_DRIVER_ID for explicit development override.",
        );
      }

      const value = (client as any)[prop];
      if (typeof value !== "function") {
        return value;
      }

      return async function (...args: any[]) {
        if (!client) {
          throw new Error(
            "Driver identity is not provisioned. Complete device registration or " +
              "set EXPO_PUBLIC_DRIVER_ID for explicit development override.",
          );
        }
        const requestScope = captureSessionScope();
        let triedNewerToken = false;
        let refreshed = false;
        for (;;) {
          const requestClient = client;
          const requestSession = provisionedSession;
          const method = (requestClient as any)[prop];
          try {
            return await method.apply(requestClient, args);
          } catch (error) {
            tagErrorWithSessionScope(error, requestScope);
            if (
              isForbidden403Error(error) ||
              !isUnauthorized401Error(error) ||
              !provisionedSession ||
              !matchesSessionScope(requestScope)
            ) {
              throw error;
            }

            // A delayed 401 can predate another request's rotation. Try that
            // token once without spending this request's single refresh.
            const rotated =
              requestSession?.accessToken !== provisionedSession.accessToken;
            const refreshing =
              activeRefresh &&
              isSameSessionScope(activeRefresh.scope, requestScope);
            if (rotated && !triedNewerToken && !refreshing) {
              triedNewerToken = true;
              continue;
            }
            if (!refreshed) {
              const result = await refreshDriverSessionForScope(requestScope);
              // A request using the just-issued token can join the tail of
              // its own storage write. That wait supplied no replacement.
              if (result === requestSession && result === provisionedSession) {
                await refreshDriverSessionForScope(requestScope);
              }
              if (!matchesSessionScope(requestScope) || !client) {
                throw error;
              }
              refreshed = true;
              continue;
            }

            // Never invalidate a newer token that this request hasn't used.
            if (rotated || refreshing) {
              throw createStaleSessionError();
            }
            const cleared = await clearStoredSession({
              keepUndeliveredSos: true,
              expectedScope: requestScope,
              issueMessage: getDriverIdentityIssueMessage(error),
            });
            if (cleared) {
              markErrorClearedSession(error);
            }
            throw error;
          }
        }
      };
    },
  });
}

export function getDriverClient(): ApiClient {
  if (!client) {
    throw new Error(
      "Driver identity is not provisioned. Complete device registration or " +
        "set EXPO_PUBLIC_DRIVER_ID for explicit development override.",
    );
  }
  if (!driverClientProxy) {
    driverClientProxy = createDriverClientProxy();
  }
  return driverClientProxy;
}

export function getDriverId(): string {
  if (DEV_DRIVER_ID) {
    return DEV_DRIVER_ID;
  }
  if (provisionedSession?.driverId) {
    return provisionedSession.driverId;
  }

  throw new Error(
    "Driver identity is not provisioned. Complete the device provisioning flow.",
  );
}

export { API_URL };
