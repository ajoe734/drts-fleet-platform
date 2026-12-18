import { useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  AppState,
  PanResponder,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  Vibration,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { Redirect, useRouter } from "expo-router";
import * as ImagePicker from "expo-image-picker";
import {
  type ActionReceipt,
  type ConfirmDriverSosAttachmentUploadResult,
  type CreateDriverSosAttachmentUploadIntentResult,
  type DriverSosAttachmentRecord,
  type DriverSosEventRecord,
  PLATFORM_CODE_REGISTRY,
  type DriverTaskRecord,
  type DriverSosLocationSnapshot,
  type UiRefreshMetadata,
  type UnifiedDriverTaskView,
} from "@drts/contracts";

import {
  Banner,
  Btn,
  Card,
  DL,
  Field,
  PageHeader,
  Pill,
  Shell,
  driverCanvasTheme,
} from "@/components/canvas-primitives";
import {
  DriverActionReceiptBanner,
  DriverRefreshMetadataBar,
} from "@/components/ops-instruction/driver-ops-instruction";
import * as driverApiClient from "@/lib/api-client";
import {
  formatDriverError,
  getDriverClient,
  getDriverId,
  isDriverIdentityProvisioned,
  recoverDriverSessionFromApiError,
  registerProtectedCacheClearHandler,
} from "@/lib/api-client";
import { resetDriverAppToOnboarding } from "@/lib/driver-identity-routing";
import { getDriverLocale } from "@/lib/driver-locale";
import {
  useDriverLocale,
  useDriverStringResources,
} from "@/lib/driver-locale-context";
import {
  applyDriverSosAttachmentSyncResult,
  applyDriverSosDutyReadback,
  buildDriverSosSubmitCommand,
  clearStoredDriverSosActiveCase,
  clearStoredDriverSosActiveCaseOfOtherDriver,
  createDriverSosActiveCase,
  createDriverSosAttachmentDraft,
  formatSosDescription,
  getDriverSosLogoutGeneration,
  hasPendingSosAttachments,
  hasUndeliveredSosKeptThroughSignOut,
  isSosAttachmentPending,
  noteDriverSosDelivered,
  noteDriverSosSessionCleared,
  sosSavedHereLabel,
  getSituationLabel,
  isDriverSosStatusTerminal,
  loadDriverSosActiveCase,
  mapSituationToDriverSosEventType,
  markDriverSosCaseFailed,
  markDriverSosCaseSending,
  markDriverSosCaseSubmitted,
  markDriverSosFalseAlarm,
  mergeSameDriverSosCases,
  queueDriverSosSupplement,
  saveDriverSosActiveCase,
  type DriverSosActiveCase,
  type DriverSosAttachmentDraft,
  type SosSituationId,
} from "@/lib/driver-sos-outbox";
import { syncDriverSosAttachments } from "@/lib/driver-sos-attachment-upload";
import { getLatestDriverLocationUpdate } from "@/lib/driver-location-heartbeat";
import { isDriverCapabilityForbidden } from "@/lib/driver-runtime-profile";
import {
  buildFallbackUnifiedDriverTaskView,
  isUnifiedTaskPlatformClosed,
  summarizeWorkspaceTasks,
} from "@/lib/driver-workspace-cockpit";
import {
  driverMessage,
  getDriverLocaleTag,
  localizeDriverText,
} from "@/lib/locale-presentation";
import { formatDriverTaskStatusLabel } from "@/lib/operational-labels";
import { getDriverStringResources } from "@/lib/strings";

const THEME = driverCanvasTheme;
const HOLD_DURATION_MS = 2_000;
const HOLD_PROGRESS_INTERVAL_MS = 50;
const MAX_ATTACHMENTS = 4;
// A stalled photo read or upload must not hold the single SOS send slot.
const ATTACHMENT_READ_TIMEOUT_MS = 30_000;
const ATTACHMENT_UPLOAD_TIMEOUT_MS = 60_000;
function getCallNowAdvice() {
  return driverMessage("m1904");
}
// The SOS tab stays mounted: resends continue after the driver switches to
// the phone app and resume when the app is back in the foreground.
function getResumeAfterCallAdvice() {
  return driverMessage("m1905");
}
// Loading the stored SOS is local and quick; never hold the SOS button longer.
const STORED_CASE_LOAD_LIMIT_MS = 2_000;
function getSessionLostSosTitle() {
  return driverMessage("m1774");
}
function getSessionLostSosBody() {
  return driverMessage("m1906", [getCallNowAdvice()]);
}
// An undelivered SOS older than this is not sent automatically: the driver
// is asked first (送出 / 不用了).
const STALE_SOS_AGE_MS = 30 * 60_000;
// S3-FIX-DRIVER-SOS-VOCAB-001: the cross-platform fields live in their own
// optional group rather than inline on the context, so the multi_taxi_direct
// gate can drop them as a unit. When `crossPlatform` is null there is nothing
// for the card to render from — the rows cannot be reintroduced by accident.
type SosCrossPlatformContext = {
  platformCode: string | null;
  platformLabel: string;
  externalOrderId: string | null;
  platformStatus: string | null;
  aggregated: boolean;
};
type SosTaskContext = {
  taskId: string | null;
  orderId: string | null;
  localStatus: string | null;
  crossPlatform: SosCrossPlatformContext | null;
};
type SyncChipModel = {
  tone: "danger" | "warn" | "info" | "success";
  label: string;
  detail: string;
};

function humanizeCode(value: string) {
  return value
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (character) => character.toUpperCase());
}

function isOwnedPlatformCode(platformCode: string | null | undefined) {
  const normalized = platformCode?.trim().toLowerCase() ?? "drts";
  return (
    normalized === "drts" || normalized === "owned" || normalized === "direct"
  );
}

function getPlatformDisplayLabel(platformCode: string | null | undefined) {
  const normalized = platformCode?.trim().toLowerCase();
  if (!normalized || isOwnedPlatformCode(normalized)) {
    return "DRTS";
  }

  if (normalized in PLATFORM_CODE_REGISTRY) {
    return PLATFORM_CODE_REGISTRY[
      normalized as keyof typeof PLATFORM_CODE_REGISTRY
    ].displayName;
  }

  return humanizeCode(normalized);
}

function formatPlatformStatusLabel(status: string | null) {
  if (!status) {
    return null;
  }

  const normalized = status.trim().toLowerCase();
  const labels =
    getDriverStringResources(getDriverLocale()).driverForwardedTaskStatusLabels;
  return (
    labels[normalized as keyof typeof labels] ??
    formatDriverTaskStatusLabel(status)
  );
}

function isOwnedDomainTask(task: UnifiedDriverTaskView) {
  return (
    task.orderDomain === "owned" || isOwnedPlatformCode(task.sourcePlatform)
  );
}

function pickSosTaskContext(
  tasks: ReadonlyArray<UnifiedDriverTaskView>,
): SosTaskContext | null {
  if (tasks.length === 0) {
    return null;
  }

  const aggregationForbidden =
    isDriverCapabilityForbidden("forwarded_order_ui");
  const summary = summarizeWorkspaceTasks(tasks);
  const prioritizedTasks = [
    summary.activeTripTask,
    summary.actionRequiredTask,
    summary.awaitingPlatformTask,
    ...summary.orderedTasks,
  ].filter(
    (task, index, list): task is UnifiedDriverTaskView =>
      task != null && list.indexOf(task) === index,
  );

  // S3-FIX-DRIVER-SOS-VOCAB-001: the selection itself is realm-conditional, not
  // just the labels. multi_taxi_direct declares orderDomains: ["owned"], so a
  // cross-platform task is not part of that realm and must never become the SOS
  // context — previously the screen actively PREFERRED one, which is what put
  // cross-platform identifiers in front of a multi_taxi_direct driver.
  const candidates = aggregationForbidden
    ? prioritizedTasks.filter(isOwnedDomainTask)
    : prioritizedTasks;

  const selectedTask = aggregationForbidden
    ? (candidates[0] ?? null)
    : (candidates.find(
        (task) =>
          !isOwnedDomainTask(task) && !isUnifiedTaskPlatformClosed(task),
      ) ??
      candidates[0] ??
      null);

  if (!selectedTask) {
    return null;
  }

  return {
    taskId: selectedTask.taskId,
    orderId: selectedTask.orderId,
    localStatus: selectedTask.localStatus,
    crossPlatform:
      aggregationForbidden || isOwnedDomainTask(selectedTask)
        ? null
        : {
            platformCode: selectedTask.sourcePlatform,
            platformLabel:
              selectedTask.platformDisplayName ||
              getPlatformDisplayLabel(selectedTask.sourcePlatform),
            externalOrderId: selectedTask.externalOrderId,
            platformStatus: selectedTask.nativeStatus,
            aggregated: true,
          },
  };
}

async function resolveSosTaskContext(): Promise<SosTaskContext | null> {
  if (!isDriverIdentityProvisioned()) {
    return null;
  }

  const client = getDriverClient();

  try {
    const unifiedTasks = await client.listUnifiedDriverTasks();
    return pickSosTaskContext(unifiedTasks);
  } catch {
    try {
      const legacyTasks = await client.listDriverTasks();
      return pickSosTaskContext(
        legacyTasks.map((task: DriverTaskRecord) =>
          buildFallbackUnifiedDriverTaskView(task),
        ),
      );
    } catch {
      return null;
    }
  }
}

function getDriverSosLocationSnapshot(): DriverSosLocationSnapshot | null {
  const latestUpdate = getLatestDriverLocationUpdate();
  if (!latestUpdate) {
    return null;
  }

  return {
    lat: latestUpdate.latitude,
    lng: latestUpdate.longitude,
    accuracyM: latestUpdate.accuracyM,
    recordedAt: latestUpdate.recordedAt,
    reverseGeocodedAddress: null,
    geocodeProvider: null,
  };
}

function formatAt(value: string | null) {
  if (!value) {
    return "—";
  }

  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    return "—";
  }

  return new Date(parsed).toLocaleString(getDriverLocaleTag(), {
    timeZone: "Asia/Taipei",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Runs `run` with an abort signal and rejects after `timeoutMs` even if the
 * underlying fetch ignores the signal, so the send slot is always released.
 */
async function withTimeout<T>(
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(driverMessage("m1907")));
    }, timeoutMs);
  });
  try {
    return await Promise.race([run(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** The HTTP status of a failed request, or null (network error, timeout). */
function httpStatusOf(error: unknown): number | null {
  if (error && typeof error === "object") {
    const { statusCode, status } = error as {
      statusCode?: unknown;
      status?: unknown;
    };
    if (typeof statusCode === "number") return statusCode;
    if (typeof status === "number") return status;
  }
  const match =
    error instanceof Error ? /API error (\d{3})/.exec(error.message) : null;
  return match ? Number(match[1]) : null;
}

/**
 * Whether resending can help. A 4xx means the server refused this request
 * as sent, except 401 (handled as a sign-out), 408, 409 and 429.
 */
function isRetryableSendFailure(status: number | null): boolean {
  if (status === null || status < 400 || status >= 500) {
    return true;
  }
  return status === 401 || status === 408 || status === 409 || status === 429;
}

/**
 * A failed send. An SOS the server has already received (it has a receipt)
 * never goes back to "not delivered": only its attachments or supplements are
 * still owed, so it stays `attachment_pending` and 重新送出 stays available.
 * `blocked`: the server refused it for good; no automatic resend.
 */
function markSendFailed(
  baseCase: DriverSosActiveCase,
  message: string,
  options: { blocked?: boolean; timelineDetail?: string } = {},
): DriverSosActiveCase {
  if (baseCase.receipt) {
    return { ...baseCase, syncState: "attachment_pending", lastError: message };
  }
  const failed = markDriverSosCaseFailed(baseCase, message);
  // The default progress text promises an automatic resend; say otherwise
  // when none will happen.
  const detail =
    options.timelineDetail ??
    (options.blocked
      ? driverMessage("m1908", [message])
      : isStaleUndelivered(failed)
        ? driverMessage("m1909", [message])
        : null);
  const [newestEntry, ...olderEntries] = failed.timeline;
  return {
    ...failed,
    autoResendBlocked: Boolean(options.blocked),
    timeline:
      detail && newestEntry
        ? [{ ...newestEntry, detail }, ...olderEntries]
        : failed.timeline,
  };
}

function isUndelivered(activeCase: DriverSosActiveCase): boolean {
  return !activeCase.receipt && !activeCase.falseAlarm.dismissed;
}

function isStaleUndelivered(activeCase: DriverSosActiveCase): boolean {
  const triggeredAt = Date.parse(activeCase.originalTriggeredAt);
  return (
    isUndelivered(activeCase) &&
    !Number.isNaN(triggeredAt) &&
    Date.now() - triggeredAt > STALE_SOS_AGE_MS
  );
}

/** Never for a delivered, dismissed (誤觸), refused or 30-minute-old SOS. */
function canAutoResend(activeCase: DriverSosActiveCase): boolean {
  return (
    isUndelivered(activeCase) &&
    !activeCase.autoResendBlocked &&
    (activeCase.syncState === "pending" ||
      activeCase.syncState === "failed_retryable") &&
    !isStaleUndelivered(activeCase)
  );
}

/**
 * A case belongs to the driver who raised it. Cases saved before the owner
 * was recorded predate this check; old versions deleted them at every
 * sign-out, so they can only belong to the current driver.
 */
function isOwnedBy(
  activeCase: DriverSosActiveCase,
  driverId: string | null,
): boolean {
  return activeCase.ownerDriverId
    ? activeCase.ownerDriverId === driverId
    : true;
}

/** Supplements that still have photos waiting to upload or scan. */
function hasPendingSupplementPhotos(activeCase: DriverSosActiveCase): boolean {
  return (activeCase.supplements ?? []).some(
    (supplement) =>
      supplement.attachments.length > 0 &&
      (supplement.state !== "complete" ||
        supplement.attachments.some(isSosAttachmentPending)),
  );
}

/** Primary or supplement attachments still waiting on scan completion. */
function hasPendingAttachmentScan(activeCase: DriverSosActiveCase): boolean {
  const isScanPending = (attachment: {
    scanStatus?: string | null;
  }) =>
    attachment.scanStatus === "pending" ||
    attachment.scanStatus === "unavailable" ||
    attachment.scanStatus === "error";
  if (activeCase.attachments.some(isScanPending)) {
    return true;
  }
  return (activeCase.supplements ?? []).some((supplement) =>
    supplement.attachments.some(isScanPending),
  );
}

/** A primary or supplement photo still needs upload or scan completion. */
function keepPendingSupplementsVisible(
  activeCase: DriverSosActiveCase,
): DriverSosActiveCase {
  return activeCase.syncState === "complete" &&
    hasPendingSosAttachments(activeCase)
    ? { ...activeCase, syncState: "attachment_pending" }
    : activeCase;
}

function currentDriverId(): string | null {
  try {
    return getDriverId();
  } catch {
    return null;
  }
}

function currentSessionEpoch(): number {
  try {
    const fn = (driverApiClient as { getDriverSessionEpoch?: () => number })
      .getDriverSessionEpoch;
    return typeof fn === "function" ? fn() : 0;
  } catch {
    return 0;
  }
}

class StaleSosContextError extends Error {
  constructor(message = "SOS session or driver context changed") {
    super(message);
    this.name = "StaleSosContextError";
  }
}

type SosSessionGuard = {
  logoutGeneration?: number;
  sessionEpoch?: number;
  driverId?: string | null;
  allowSessionEndedKeep?: boolean;
};

type SosScopedReceipt = {
  clientEventId: string;
  driverId: string | null;
  sessionEpoch: number;
  receipt: ActionReceipt;
};

type SosScopedRefresh = {
  clientEventId: string;
  driverId: string | null;
  sessionEpoch: number;
  refresh: UiRefreshMetadata;
};

type SosInFlightSend = {
  token: number;
  clientEventId: string;
  driverId: string;
  sessionEpoch: number;
  logoutGeneration: number;
};

// Module-level coordinator so SOS submission, 201 receipt persistence, failure
// outbox persistence, and logout cancellation outlive Sos screen unmount/remount
// without duplicating in-flight POSTs.
let sosCoordinatorCase: DriverSosActiveCase | null = null;
let sosCoordinatorScope: {
  driverId: string | null;
  sessionEpoch: number;
  logoutGeneration: number;
} | null = null;
let sosSendTokenSeq = 0;
let sosInFlightSend: SosInFlightSend | null = null;
let sosSubmitting = false;
let sosSyncQueued = false;
let sosUiNotice: string | (() => string) | null = null;
let sosScreenError: string | (() => string) | null = null;
let sosScopedActionReceipt: SosScopedReceipt | null = null;
let sosScopedReadbackRefresh: SosScopedRefresh | null = null;
let sosSessionLostWithSos = false;
let sosCurrentSessionLoss: {
  clientEventId: string;
  sessionLostAt: string;
} | null = null;
const sosProtectedClearUnregisters: Array<() => void> = [];

let sosScreenInstanceSeq = 0;
let activeSosScreenInstanceId: number | null = null;
const sosMountedSubscribers = new Set<() => void>();
const sosLogoutResetSubscribers = new Set<() => void>();

function notifySosSubscribers() {
  for (const listener of Array.from(sosMountedSubscribers)) {
    listener();
  }
}

function clearCoordinatorSessionLoss() {
  sosCurrentSessionLoss = null;
  sosSessionLostWithSos = false;
}

function latestCoordinatorCopyOf(
  fallback: DriverSosActiveCase,
): DriverSosActiveCase {
  return sosCoordinatorCase &&
    sosCoordinatorCase.clientEventId === fallback.clientEventId
    ? sosCoordinatorCase
    : fallback;
}

function cleanupIdleSosCoordinator() {
  if (sosInFlightSend !== null) {
    return;
  }
  while (sosProtectedClearUnregisters.length > 0) {
    const fn = sosProtectedClearUnregisters.pop();
    fn?.();
  }
  if (sosMountedSubscribers.size > 0) {
    return;
  }
  sosCoordinatorCase = null;
  sosCoordinatorScope = null;
  sosSubmitting = false;
  sosSyncQueued = false;
  sosUiNotice = null;
  sosScreenError = null;
  sosScopedActionReceipt = null;
  sosScopedReadbackRefresh = null;
  clearCoordinatorSessionLoss();
}

function resetSosCoordinatorForFreshMount() {
  if (sosInFlightSend !== null) {
    return;
  }
  sosCoordinatorCase = null;
  sosCoordinatorScope = null;
  sosSubmitting = false;
  sosSyncQueued = false;
  sosUiNotice = null;
  sosScreenError = null;
  sosScopedActionReceipt = null;
  sosScopedReadbackRefresh = null;
  clearCoordinatorSessionLoss();
}

async function persistCoordinatorCase(
  nextCase: DriverSosActiveCase | null,
  guard?: SosSessionGuard | number,
): Promise<boolean> {
  const resolvedGuard: SosSessionGuard =
    typeof guard === "number" ? { logoutGeneration: guard } : (guard ?? {});
  if (
    resolvedGuard.logoutGeneration !== undefined &&
    resolvedGuard.logoutGeneration !== getDriverSosLogoutGeneration()
  ) {
    return false;
  }
  if (
    !resolvedGuard.allowSessionEndedKeep &&
    resolvedGuard.sessionEpoch !== undefined &&
    resolvedGuard.sessionEpoch !== currentSessionEpoch()
  ) {
    return false;
  }
  if (resolvedGuard.driverId !== undefined) {
    if (resolvedGuard.allowSessionEndedKeep) {
      if (
        isDriverIdentityProvisioned() &&
        currentDriverId() !== resolvedGuard.driverId
      ) {
        return false;
      }
    } else if (
      !isDriverIdentityProvisioned() ||
      currentDriverId() !== resolvedGuard.driverId
    ) {
      return false;
    }
  }
  if (
    !resolvedGuard.allowSessionEndedKeep &&
    nextCase !== null &&
    !isOwnedBy(nextCase, resolvedGuard.driverId ?? currentDriverId())
  ) {
    return false;
  }
  const effectiveCase =
    nextCase !== null &&
    sosCoordinatorCase !== null &&
    sosCoordinatorCase.clientEventId === nextCase.clientEventId
      ? mergeSameDriverSosCases(sosCoordinatorCase, nextCase)
      : nextCase;
  sosCoordinatorCase = effectiveCase;
  if (effectiveCase === null) {
    sosCoordinatorScope = null;
    sosScopedActionReceipt = null;
    sosScopedReadbackRefresh = null;
  } else {
    sosCoordinatorScope = {
      driverId:
        resolvedGuard.driverId ??
        effectiveCase.ownerDriverId ??
        currentDriverId(),
      sessionEpoch: resolvedGuard.sessionEpoch ?? currentSessionEpoch(),
      logoutGeneration:
        resolvedGuard.logoutGeneration ?? getDriverSosLogoutGeneration(),
    };
  }
  notifySosSubscribers();
  try {
    const committed = await saveDriverSosActiveCase(effectiveCase, {
      ownerDriverId:
        resolvedGuard.driverId ??
        effectiveCase?.ownerDriverId ??
        currentDriverId(),
      sessionEpoch: resolvedGuard.sessionEpoch ?? currentSessionEpoch(),
      logoutGeneration:
        resolvedGuard.logoutGeneration ?? getDriverSosLogoutGeneration(),
      allowSessionEndedKeep: resolvedGuard.allowSessionEndedKeep,
    });
    if (!committed) {
      return false;
    }
  } catch (error) {
    console.warn(
      "Driver SOS case could not be saved on this device",
      formatDriverError(error, driverMessage("m1622")),
    );
  }
  return true;
}

function keepCoordinatorThroughSignOut(
  baseCase: DriverSosActiveCase,
  guard?: SosSessionGuard | number,
) {
  const sameLoss =
    sosCurrentSessionLoss?.clientEventId === baseCase.clientEventId;
  const sessionLostAt = sameLoss
    ? sosCurrentSessionLoss!.sessionLostAt
    : new Date().toISOString();
  const kept: DriverSosActiveCase = { ...baseCase, sessionLostAt };
  const resolvedGuard: SosSessionGuard =
    typeof guard === "number"
      ? { logoutGeneration: guard, allowSessionEndedKeep: true }
      : { ...(guard ?? {}), allowSessionEndedKeep: true };
  void persistCoordinatorCase(kept, resolvedGuard);
  noteDriverSosSessionCleared({
    explicitLogout: false,
    keptUndeliveredSos: true,
  });
  sosSessionLostWithSos = true;
  if (!sameLoss) {
    sosCurrentSessionLoss = {
      clientEventId: baseCase.clientEventId,
      sessionLostAt,
    };
    if (sosMountedSubscribers.size > 0) {
      Alert.alert(getSessionLostSosTitle(), getSessionLostSosBody());
    }
  }
  notifySosSubscribers();
}

function handleSosProtectedCacheClear(event?: { reason?: string }) {
  sosUiNotice = null;
  sosScreenError = null;
  sosScopedActionReceipt = null;
  sosScopedReadbackRefresh = null;
  sosSubmitting = false;
  sosInFlightSend = null;
  sosSyncQueued = false;

  const latest = sosCoordinatorCase;
  if (event?.reason === "session_ended" && latest && isUndelivered(latest)) {
    keepCoordinatorThroughSignOut(latest, {
      logoutGeneration: getDriverSosLogoutGeneration(),
      driverId: latest.ownerDriverId ?? currentDriverId(),
      allowSessionEndedKeep: true,
    });
    for (const reset of Array.from(sosLogoutResetSubscribers)) {
      reset();
    }
    return;
  }

  clearCoordinatorSessionLoss();
  sosCoordinatorCase = null;
  sosCoordinatorScope = null;
  for (const reset of Array.from(sosLogoutResetSubscribers)) {
    reset();
  }
  notifySosSubscribers();
}

async function syncCoordinatorCase(
  targetCase: DriverSosActiveCase,
  manualRetry: boolean,
  options: { queueIfBusy?: boolean; claimedSendToken?: number } = {},
) {
  const claimedToken = options.claimedSendToken;
  const releaseClaimedIfEarlyReturn = () => {
    if (claimedToken !== undefined && sosInFlightSend?.token === claimedToken) {
      sosInFlightSend = null;
      sosSubmitting = false;
      notifySosSubscribers();
      cleanupIdleSosCoordinator();
    }
  };

  if (
    targetCase.falseAlarm.dismissed ||
    isDriverSosStatusTerminal(targetCase.status)
  ) {
    releaseClaimedIfEarlyReturn();
    return;
  }
  const requestDriverId = currentDriverId();
  if (!isDriverIdentityProvisioned() || !isOwnedBy(targetCase, requestDriverId)) {
    if (sosCoordinatorCase?.clientEventId === targetCase.clientEventId) {
      sosCoordinatorCase = null;
      sosCoordinatorScope = null;
      notifySosSubscribers();
    }
    releaseClaimedIfEarlyReturn();
    return;
  }
  if (
    sosInFlightSend !== null &&
    (claimedToken === undefined || sosInFlightSend.token !== claimedToken)
  ) {
    if (options.queueIfBusy) {
      sosSyncQueued = true;
    }
    return;
  }

  const logoutGeneration = getDriverSosLogoutGeneration();
  const requestSessionEpoch = currentSessionEpoch();
  const sendToken = claimedToken ?? ++sosSendTokenSeq;
  sosInFlightSend = {
    token: sendToken,
    clientEventId: targetCase.clientEventId,
    driverId: requestDriverId!,
    sessionEpoch: requestSessionEpoch,
    logoutGeneration,
  };
  const targetClientEventId = targetCase.clientEventId;
  const sessionGuard: SosSessionGuard = {
    logoutGeneration,
    sessionEpoch: requestSessionEpoch,
    driverId: requestDriverId,
  };
  const isCurrentSendContext = (requireLatestMatch = true) =>
    logoutGeneration === getDriverSosLogoutGeneration() &&
    requestSessionEpoch === currentSessionEpoch() &&
    isDriverIdentityProvisioned() &&
    currentDriverId() === requestDriverId &&
    isOwnedBy(targetCase, requestDriverId) &&
    (!requireLatestMatch ||
      sosCoordinatorCase?.clientEventId === targetClientEventId);
  const canFinishAfterAutomaticSignOut = () =>
    logoutGeneration === getDriverSosLogoutGeneration() &&
    !isDriverIdentityProvisioned() &&
    isOwnedBy(targetCase, requestDriverId) &&
    sosCoordinatorCase?.clientEventId === targetClientEventId;
  const save = (
    nextCase: DriverSosActiveCase,
    allowAfterAutomaticSignOut = false,
  ) =>
    persistCoordinatorCase(
      nextCase,
      allowAfterAutomaticSignOut
        ? {
            logoutGeneration,
            driverId: requestDriverId,
            allowSessionEndedKeep: true,
          }
        : sessionGuard,
    );
  let sendingCase = targetCase;

  try {
    sendingCase = markDriverSosCaseSending(
      manualRetry ? { ...targetCase, autoResendBlocked: false } : targetCase,
    );
    sosSubmitting = true;
    sosScreenError = null;
    sosUiNotice = () =>
      manualRetry ? driverMessage("m1930") : driverMessage("m1931");
    notifySosSubscribers();

    const savedSending = await save(sendingCase);
    if (!savedSending || !isCurrentSendContext()) {
      return;
    }

    const hasExistingReceipt = Boolean(sendingCase.receipt?.sosEventId);

    let submittedCase: DriverSosActiveCase;
    let sosEventId: string;
    let eventNo: string;

    if (hasExistingReceipt) {
      const latestCopy = latestCoordinatorCopyOf(sendingCase);
      submittedCase = {
        ...latestCopy,
        syncState: hasPendingSosAttachments(latestCopy)
          ? "attachment_pending"
          : "submitted",
        sessionLostAt: null,
        autoResendBlocked: false,
      };
      const savedSubmitted = await save(submittedCase);
      if (!savedSubmitted) {
        return;
      }
      noteDriverSosDelivered();
      clearCoordinatorSessionLoss();
      if (!isCurrentSendContext()) {
        notifySosSubscribers();
        return;
      }
      sosEventId = submittedCase.receipt!.sosEventId;
      eventNo =
        submittedCase.receipt!.eventNo ?? submittedCase.eventNo ?? sosEventId;
    } else {
      const result = await getDriverClient().submitDriverSosEvent(
        buildDriverSosSubmitCommand(sendingCase),
        {
          headers: {
            "Idempotency-Key": sendingCase.clientEventId,
            "X-Request-Id": sendingCase.clientEventId,
          },
        },
      );
      const stillSignedIn = isCurrentSendContext();
      const landedAfterAutoSignOut =
        !stillSignedIn && canFinishAfterAutomaticSignOut();
      if (
        (!stillSignedIn && !landedAfterAutoSignOut) ||
        (result.event?.driverId && result.event.driverId !== requestDriverId)
      ) {
        return;
      }
      submittedCase = {
        ...markDriverSosCaseSubmitted(
          latestCoordinatorCopyOf(sendingCase),
          result,
        ),
        sessionLostAt: null,
        autoResendBlocked: false,
      };
      const savedSubmitted = await save(submittedCase, landedAfterAutoSignOut);
      if (!savedSubmitted) {
        return;
      }
      noteDriverSosDelivered();
      clearCoordinatorSessionLoss();
      if (!isCurrentSendContext()) {
        notifySosSubscribers();
        return;
      }
      if (result.actionReceipt) {
        sosScopedActionReceipt = {
          clientEventId: submittedCase.clientEventId,
          driverId: requestDriverId,
          sessionEpoch: requestSessionEpoch,
          receipt: result.actionReceipt,
        };
      }
      sosEventId = result.receipt.sosEventId;
      eventNo = result.receipt.eventNo;
    }
    const attachments = [
      ...submittedCase.attachments,
      ...submittedCase.supplements.flatMap(
        (supplement) => supplement.attachments,
      ),
    ];
    if (attachments.length === 0) {
      sosUiNotice = () => driverMessage("m1701", [eventNo]);
      notifySosSubscribers();
      return;
    }

    const client = getDriverClient();
    const assertSendStillValid = () => {
      if (!isCurrentSendContext()) {
        throw new StaleSosContextError();
      }
    };
    const attachmentSync = await syncDriverSosAttachments({
      sosEventId,
      attachments,
      transport: {
        async prepare(attachment) {
          assertSendStillValid();
          return withTimeout(ATTACHMENT_READ_TIMEOUT_MS, async (signal) => {
            const response = await fetch(attachment.uri, { signal });
            const body = await response.blob();
            const contentType =
              attachment.mimeType?.trim().toLowerCase() ||
              body.type?.trim().toLowerCase() ||
              "image/jpeg";
            const fileSize = attachment.fileSize ?? body.size;
            if (!Number.isSafeInteger(fileSize) || fileSize <= 0) {
              throw new Error(driverMessage("m1304"));
            }
            return { body, contentType, fileSize };
          });
        },
        createUploadIntent(sosEventId, command) {
          assertSendStillValid();
          return client.post<CreateDriverSosAttachmentUploadIntentResult>(
            `/api/driver/sos-events/${encodeURIComponent(sosEventId)}/attachments/upload-intents`,
            { body: command },
          );
        },
        async upload(intent, prepared) {
          assertSendStillValid();
          await withTimeout(ATTACHMENT_UPLOAD_TIMEOUT_MS, async (signal) => {
            const response = await fetch(intent.uploadUrl, {
              method: intent.method,
              headers: intent.headers,
              body: prepared.body,
              signal,
            });
            if (!response.ok) {
              throw new Error(driverMessage("m0924", [response.status]));
            }
          });
        },
        async confirm(sosEventId, objectKey) {
          assertSendStillValid();
          const confirmed = await client.post<
            ConfirmDriverSosAttachmentUploadResult & {
              actionReceipt?: ActionReceipt;
            }
          >(
            `/api/driver/sos-events/${encodeURIComponent(sosEventId)}/attachments/confirm`,
            { body: { objectKey } },
          );
          assertSendStillValid();
          if ("actionReceipt" in confirmed && confirmed.actionReceipt) {
            sosScopedActionReceipt = {
              clientEventId: submittedCase.clientEventId,
              driverId: requestDriverId,
              sessionEpoch: requestSessionEpoch,
              receipt: confirmed.actionReceipt,
            };
            notifySosSubscribers();
          }
          return confirmed;
        },
        retryScan(sosEventId, attachmentId) {
          assertSendStillValid();
          return client.post<DriverSosAttachmentRecord>(
            `/api/driver/sos-events/${encodeURIComponent(sosEventId)}/attachments/${encodeURIComponent(attachmentId)}/retry-scan`,
          );
        },
      },
    });
    if (!isCurrentSendContext()) {
      return;
    }
    const completedCase = keepPendingSupplementsVisible(
      applyDriverSosAttachmentSyncResult(
        latestCoordinatorCopyOf(submittedCase),
        attachmentSync.attachments,
      ),
    );
    const savedCompleted = await save(completedCase);
    if (!savedCompleted || !isCurrentSendContext()) {
      return;
    }
    const savedHere = sosSavedHereLabel();
    sosUiNotice = () =>
      completedCase.syncState === "attachment_pending" ||
      attachmentSync.unavailableCount + attachmentSync.failedCount > 0
        ? driverMessage("m1932", [
            eventNo,
            localizeDriverText(savedHere),
          ])
        : driverMessage("m1933", [eventNo]);
    notifySosSubscribers();
  } catch (error) {
    if (error instanceof StaleSosContextError) {
      return;
    }
    if (
      logoutGeneration !== getDriverSosLogoutGeneration() ||
      (isDriverIdentityProvisioned() &&
        (currentDriverId() !== requestDriverId ||
          requestSessionEpoch !== currentSessionEpoch()))
    ) {
      return;
    }
    let sessionEnded = false;
    try {
      sessionEnded = await recoverDriverSessionFromApiError(error);
    } catch {
      // Clearing the session failed; treat it as an ordinary failed send.
    }
    if (
      logoutGeneration !== getDriverSosLogoutGeneration() ||
      (isDriverIdentityProvisioned() && currentDriverId() !== requestDriverId)
    ) {
      return;
    }
    if (sessionEnded) {
      const keptCase: DriverSosActiveCase = {
        ...markSendFailed(
          latestCoordinatorCopyOf(sendingCase),
          driverMessage("m1934"),
          {
            timelineDetail: driverMessage("m1935"),
          },
        ),
        nextAttemptAt: new Date().toISOString(),
      };
      if (keptCase.receipt) {
        if (isDriverIdentityProvisioned()) {
          await save(keptCase);
        }
      } else if (!isDriverIdentityProvisioned()) {
        keepCoordinatorThroughSignOut(keptCase, {
          logoutGeneration,
          driverId: requestDriverId,
          allowSessionEndedKeep: true,
        });
      }
      sosUiNotice = null;
      notifySosSubscribers();
      return;
    }
    if (!isCurrentSendContext()) {
      return;
    }
    const sanitizedError = formatDriverError(error, driverMessage("m1708"));
    const failedCase = markSendFailed(
      latestCoordinatorCopyOf(sendingCase),
      sanitizedError,
      { blocked: !isRetryableSendFailure(httpStatusOf(error)) },
    );
    const savedFailed = await save(failedCase);
    if (!savedFailed || !isCurrentSendContext()) {
      return;
    }
    const savedHere = sosSavedHereLabel();
    sosUiNotice = failedCase.receipt
      ? () => driverMessage("m1936", [localizeDriverText(savedHere)])
      : null;
    notifySosSubscribers();
  } finally {
    if (sosInFlightSend?.token === sendToken) {
      sosInFlightSend = null;
      sosSubmitting = false;
      notifySosSubscribers();
    }
    if (sosSyncQueued) {
      sosSyncQueued = false;
      const latest = sosCoordinatorCase;
      if (
        latest?.receipt &&
        logoutGeneration === getDriverSosLogoutGeneration() &&
        requestSessionEpoch === currentSessionEpoch() &&
        isDriverIdentityProvisioned() &&
        currentDriverId() === requestDriverId &&
        isOwnedBy(latest, requestDriverId)
      ) {
        void syncCoordinatorCase(latest, false);
      }
    }
    cleanupIdleSosCoordinator();
  }
}

/** Taiwan local clock time, e.g. "14:32:05", for the next automatic resend. */
function formatClock(value: string | null) {
  const parsed = value ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(parsed)) {
    return null;
  }

  return new Date(parsed).toLocaleTimeString(getDriverLocaleTag(), {
    timeZone: "Asia/Taipei",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

/** When the next automatic resend will run, or null if it is due now. */
function describeNextResend(activeCase: DriverSosActiveCase): string | null {
  const dueAt = Date.parse(activeCase.nextAttemptAt);
  if (Number.isNaN(dueAt) || dueAt <= Date.now()) {
    return null;
  }
  const clock = formatClock(activeCase.nextAttemptAt);
  return clock ? driverMessage("m1910", [clock]) : null;
}

// A case stored as "sending" means the app stopped mid-send (closed, killed or
// crashed). Nothing is in flight on a fresh screen, so offer it for resend;
// the server dedupes on the case's idempotency key. A delivered case that was
// mid-photo-upload stays delivered with its photos pending.
function normalizeLoadedCase(
  storedCase: DriverSosActiveCase,
): DriverSosActiveCase {
  let loaded = storedCase;
  if (loaded.syncState === "sending") {
    loaded = {
      ...loaded,
      syncState: loaded.receipt ? "attachment_pending" : "pending",
    };
  }
  if (
    loaded.receipt &&
    !loaded.falseAlarm.dismissed &&
    !isDriverSosStatusTerminal(loaded.status) &&
    ((loaded.syncState === "submitted" && hasPendingSosAttachments(loaded)) ||
      (loaded.syncState === "complete" &&
        (hasPendingSupplementPhotos(loaded) || hasPendingAttachmentScan(loaded))))
  ) {
    loaded = { ...loaded, syncState: "attachment_pending" };
  }
  return loaded;
}

function getSyncChipModel(
  activeCase: DriverSosActiveCase | null,
  browserOnline: boolean | null,
): SyncChipModel {
  if (!activeCase) {
    if (browserOnline === false) {
      return {
        tone: "warn",
        label: driverMessage("m1640"),
        detail: driverMessage("m1911"),
      };
    }

    if (browserOnline === true) {
      return {
        tone: "info",
        label: driverMessage("m1245"),
        detail: driverMessage("m1912"),
      };
    }

    // Connectivity unknown (the phone app has no online flag): do not claim a
    // connection, say what happens either way.
    return {
      tone: "info",
      label: driverMessage("m1913"),
      detail: driverMessage("m1914"),
    };
  }

  if (activeCase.falseAlarm.dismissed && activeCase.cancelledByDriver) {
    return {
      tone: "info",
      label: driverMessage("m0139"),
      detail: driverMessage("m1915"),
    };
  }

  if (activeCase.falseAlarm.dismissed) {
    return {
      tone: "info",
      label: driverMessage("m0191"),
      detail: activeCase.receipt
        ? driverMessage("m1916")
        : driverMessage("m1915"),
    };
  }

  if (activeCase.syncState === "sending") {
    return {
      tone: "info",
      label: driverMessage("m1110"),
      detail: driverMessage("m1917"),
    };
  }

  if (
    activeCase.syncState === "submitted" ||
    activeCase.syncState === "complete"
  ) {
    return {
      tone: "success",
      label: driverMessage("m0159"),
      detail: driverMessage("m1918"),
    };
  }

  if (activeCase.syncState === "attachment_pending") {
    return {
      tone: "warn",
      label: driverMessage("m1919"),
      detail: driverMessage("m1920"),
    };
  }

  if (activeCase.autoResendBlocked) {
    return {
      tone: "danger",
      label: driverMessage("m1921"),
      detail: driverMessage("m1922"),
    };
  }

  if (isStaleUndelivered(activeCase)) {
    return {
      tone: "warn",
      label: driverMessage("m1923"),
      detail: driverMessage("m1924"),
    };
  }

  const savedHere = localizeDriverText(sosSavedHereLabel());
  if (browserOnline === false) {
    return {
      tone: "warn",
      label: driverMessage("m1923"),
      detail: driverMessage("m1925", [savedHere]),
    };
  }

  const nextResend = describeNextResend(activeCase);
  return {
    tone: "warn",
    label: driverMessage("m1923"),
    detail: nextResend
      ? driverMessage("m1926", [nextResend])
      : driverMessage("m1927", [savedHere]),
  };
}

function StatusChip({
  activeCase,
  browserOnline,
}: {
  activeCase: DriverSosActiveCase | null;
  browserOnline: boolean | null;
}) {
  useDriverLocale();
  const chip = getSyncChipModel(activeCase, browserOnline);
  return (
    <View style={styles.statusChipRow}>
      <Pill theme={THEME} tone={chip.tone} dot>
        {chip.label}
      </Pill>
      <Text style={styles.statusChipDetail}>{chip.detail}</Text>
    </View>
  );
}

function formatUploadStateLabel(state: string): string {
  switch (state) {
    case "confirmed":
      return driverMessage("m0192");
    case "uploading":
      return driverMessage("m0087");
    case "unavailable":
      return driverMessage("m1928");
    case "failed_retryable":
      return driverMessage("m0955");
    default:
      return driverMessage("m0422");
  }
}

function formatScanStatusLabel(status: string | null): string {
  if (!status) return "";
  switch (status) {
    case "clean":
      return driverMessage("m0002");
    case "pending":
      return driverMessage("m0001");
    case "infected":
      return driverMessage("m0003");
    default:
      return "";
  }
}

function AttachmentList({
  attachments,
  emptyLabel,
  onRemove,
}: {
  attachments: DriverSosAttachmentDraft[];
  emptyLabel: string;
  onRemove?: (attachmentId: string) => void;
}) {
  useDriverLocale();
  if (attachments.length === 0) {
    return (
      <Text style={styles.emptyCopy}>{localizeDriverText(emptyLabel)}</Text>
    );
  }

  return (
    <View style={styles.attachmentList}>
      {attachments.map((attachment) => (
        <View key={attachment.id} style={styles.attachmentRow}>
          <View style={styles.attachmentCopy}>
            <Text style={styles.attachmentName}>{attachment.fileName}</Text>
            <Text style={styles.attachmentMeta}>
              {formatAt(attachment.addedAt)}
            </Text>
            {attachment.uploadState !== "local" ? (
              <Text style={styles.attachmentMeta}>
                {driverMessage("m0088")}
                {formatUploadStateLabel(attachment.uploadState)}
                {formatScanStatusLabel(attachment.scanStatus)}
              </Text>
            ) : null}
          </View>
          {onRemove ? (
            <Btn
              theme={THEME}
              variant="ghost"
              size="sm"
              onPress={() => onRemove(attachment.id)}
            >
              {driverMessage("m1208")}
            </Btn>
          ) : null}
        </View>
      ))}
    </View>
  );
}

function SosHoldButton({
  disabled,
  holdProgress,
  submitting,
  onPress,
  onPressIn,
  onPressOut,
}: {
  disabled: boolean;
  holdProgress: number;
  submitting: boolean;
  onPress: () => void;
  onPressIn: () => void;
  onPressOut: () => void;
}) {
  useDriverLocale();
  return (
    <Pressable
      accessibilityLabel={driverMessage("m0922")}
      accessibilityHint={driverMessage("m1497")}
      accessibilityRole="button"
      delayLongPress={HOLD_DURATION_MS}
      disabled={disabled}
      onLongPress={onPress}
      onPressIn={onPressIn}
      onPressOut={onPressOut}
      style={({ pressed }) => [
        styles.holdButton,
        disabled ? styles.holdButtonDisabled : null,
        pressed && !disabled ? styles.holdButtonPressed : null,
      ]}
    >
      <View
        style={[
          styles.holdButtonProgress,
          { width: `${Math.round(holdProgress * 100)}%` },
        ]}
      />
      <View style={styles.holdButtonContent}>
        <Text style={styles.holdButtonLabel}>
          {submitting ? driverMessage("m1111") : driverMessage("m0921")}
        </Text>
        <Text style={styles.holdButtonHint}>
          {submitting
            ? driverMessage("m0431")
            : driverMessage("m0523", [Math.round(holdProgress * 100)])}
        </Text>
      </View>
    </Pressable>
  );
}

function FalseAlarmSlider({
  disabled,
  onComplete,
}: {
  disabled: boolean;
  onComplete: () => Promise<void> | void;
}) {
  useDriverLocale();
  const [trackWidth, setTrackWidth] = useState(0);
  const [offsetX, setOffsetX] = useState(0);
  const maxOffset = Math.max(0, trackWidth - 52);

  const responder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_, gestureState) =>
          !disabled &&
          Math.abs(gestureState.dx) > Math.abs(gestureState.dy) &&
          Math.abs(gestureState.dx) > 4,
        onPanResponderMove: (_, gestureState) => {
          if (disabled || maxOffset <= 0) {
            return;
          }
          setOffsetX(Math.max(0, Math.min(maxOffset, gestureState.dx)));
        },
        onPanResponderRelease: () => {
          if (disabled || maxOffset <= 0) {
            setOffsetX(0);
            return;
          }

          if (offsetX / maxOffset >= 0.84) {
            setOffsetX(maxOffset);
            void Promise.resolve(onComplete()).finally(() => setOffsetX(0));
            return;
          }

          setOffsetX(0);
        },
        onPanResponderTerminate: () => setOffsetX(0),
      }),
    [disabled, maxOffset, offsetX, onComplete],
  );

  return (
    <View
      onLayout={(event) => setTrackWidth(event.nativeEvent.layout.width)}
      style={[styles.falseAlarmTrack, disabled ? styles.sliderDisabled : null]}
    >
      <View
        style={[
          styles.falseAlarmFill,
          {
            width: maxOffset > 0 ? 52 + offsetX : 52,
          },
        ]}
      />
      <Text style={styles.falseAlarmText}>{driverMessage("m1929")}</Text>
      <View
        {...responder.panHandlers}
        style={[
          styles.falseAlarmThumb,
          {
            transform: [{ translateX: offsetX }],
          },
        ]}
      >
        <Ionicons name="chevron-forward" size={22} color="#FFFFFF" />
      </View>
    </View>
  );
}

export default function DriverSosScreen() {
  const locale = useDriverLocale();
  const { driverIncidentSituations, driverRouteTitles } =
    useDriverStringResources();
  const router = useRouter();
  const progressIntervalRef = useRef<ReturnType<typeof setInterval> | null>(
    null,
  );
  const holdStartedAtRef = useRef<number | null>(null);
  const holdTriggeredRef = useRef(false);
  // At most one SOS send per active session may be in flight. A ref token
  // ensures a stale request from a prior session/driver cannot block or clear
  // a newer session's active send.
  const hasLiveInFlightForCurrentDriver =
    sosInFlightSend !== null &&
    sosInFlightSend.driverId === currentDriverId() &&
    sosInFlightSend.sessionEpoch === currentSessionEpoch() &&
    sosInFlightSend.logoutGeneration === getDriverSosLogoutGeneration();
  const sosMountedRef = useRef(true);
  const screenInstanceIdRef = useRef<number | null>(null);
  if (screenInstanceIdRef.current === null) {
    screenInstanceIdRef.current = ++sosScreenInstanceSeq;
  }
  // Snapshot of the coordinator case for local component callbacks/effects.
  const latestCaseRef = useRef<DriverSosActiveCase | null>(
    hasLiveInFlightForCurrentDriver ? sosCoordinatorCase : null,
  );
  const [sessionLostWithSos, setSessionLostWithSos] = useState(() =>
    hasLiveInFlightForCurrentDriver ? sosSessionLostWithSos : false,
  );
  // Re-renders when a waiting resend turns out to be too old to send.
  const [, setStaleCheckTick] = useState(0);
  // Bumped when the app returns to the foreground so a resend that came due
  // while JS timers were paused is attempted straight away.
  const [foregroundTick, setForegroundTick] = useState(0);

  // `true`/`false` only where the platform reports connectivity (the web
  // build's navigator.onLine and online/offline events). React Native has no
  // navigator.onLine, so on the phone this stays `null` ("unknown"): the send
  // itself is the connectivity test, and a failure is retried with backoff.
  // Only an explicit `false` blocks a send.
  const [browserOnline, setBrowserOnline] = useState<boolean | null>(() => {
    if (
      typeof navigator !== "undefined" &&
      typeof navigator.onLine === "boolean"
    ) {
      return navigator.onLine;
    }

    return null;
  });
  const [context, setContext] = useState<SosTaskContext | null>(null);
  const [loadingContext, setLoadingContext] = useState(true);
  const [activeCase, setActiveCase] = useState<DriverSosActiveCase | null>(() =>
    hasLiveInFlightForCurrentDriver &&
    sosCoordinatorCase &&
    isOwnedBy(sosCoordinatorCase, currentDriverId())
      ? sosCoordinatorCase
      : null,
  );
  const [loadingCase, setLoadingCase] = useState(true);
  const [selectedSituation, setSelectedSituation] =
    useState<SosSituationId | null>("passenger_conflict");
  const [details, setDetails] = useState("");
  const [draftAttachments, setDraftAttachments] = useState<
    DriverSosAttachmentDraft[]
  >([]);
  const [supplementAttachments, setSupplementAttachments] = useState<
    DriverSosAttachmentDraft[]
  >([]);
  const [falseAlarmNote, setFalseAlarmNote] = useState("");
  const [holdProgress, setHoldProgress] = useState(0);
  const [submitting, setSubmitting] = useState(() =>
    Boolean(sosSubmitting && hasLiveInFlightForCurrentDriver),
  );
  const [screenError, setScreenError] = useState<
    string | (() => string) | null
  >(() => (hasLiveInFlightForCurrentDriver ? sosScreenError : null));
  const [uiNotice, setUiNotice] = useState<string | (() => string) | null>(
    () => (hasLiveInFlightForCurrentDriver ? sosUiNotice : null),
  );
  const [scopedActionReceipt, setScopedActionReceipt] =
    useState<SosScopedReceipt | null>(() =>
      hasLiveInFlightForCurrentDriver ? sosScopedActionReceipt : null,
    );
  const [scopedReadbackRefresh, setScopedReadbackRefresh] =
    useState<SosScopedRefresh | null>(() =>
      hasLiveInFlightForCurrentDriver ? sosScopedReadbackRefresh : null,
    );

  const isProvisioned = isDriverIdentityProvisioned();
  const activeDriverId = isProvisioned ? currentDriverId() : null;
  const activeSessionEpoch = currentSessionEpoch();
  const lastIdentityKeyRef = useRef<string>(
    `${activeDriverId ?? ""}:${activeSessionEpoch}`,
  );

  useEffect(() => {
    const instanceId = screenInstanceIdRef.current!;
    activeSosScreenInstanceId = instanceId;
    sosMountedRef.current = true;
    resetSosCoordinatorForFreshMount();
    const syncFromCoordinator = () => {
      if (!sosMountedRef.current || activeSosScreenInstanceId !== instanceId) {
        return;
      }
      const driverId = currentDriverId();
      const epoch = currentSessionEpoch();
      const logoutGen = getDriverSosLogoutGeneration();
      const matchesScope =
        sosCoordinatorScope === null ||
        ((sosCoordinatorScope.driverId === driverId ||
          sosSessionLostWithSos) &&
          (sosCoordinatorScope.sessionEpoch === epoch || sosSessionLostWithSos) &&
          sosCoordinatorScope.logoutGeneration === logoutGen);
      const nextCase =
        matchesScope &&
        sosCoordinatorCase &&
        isOwnedBy(sosCoordinatorCase, driverId)
          ? sosCoordinatorCase
          : null;
      latestCaseRef.current = nextCase;
      setActiveCase(nextCase);
      const sendMatchesScope =
        sosInFlightSend !== null &&
        sosInFlightSend.driverId === driverId &&
        sosInFlightSend.sessionEpoch === epoch &&
        sosInFlightSend.logoutGeneration === logoutGen;
      setSubmitting(sosSubmitting && sendMatchesScope);
      if (!sosSubmitting || !sendMatchesScope) {
        resetHoldProgress();
      }
      setUiNotice(() => (matchesScope ? sosUiNotice : null));
      setScreenError(() => (matchesScope ? sosScreenError : null));
      setScopedActionReceipt(
        matchesScope &&
          sosScopedActionReceipt &&
          sosScopedActionReceipt.driverId === driverId &&
          sosScopedActionReceipt.sessionEpoch === epoch
          ? sosScopedActionReceipt
          : null,
      );
      setScopedReadbackRefresh(
        matchesScope &&
          sosScopedReadbackRefresh &&
          sosScopedReadbackRefresh.driverId === driverId &&
          sosScopedReadbackRefresh.sessionEpoch === epoch
          ? sosScopedReadbackRefresh
          : null,
      );
      setSessionLostWithSos(sosSessionLostWithSos);
    };
    const resetLocalDrafts = () => {
      if (!sosMountedRef.current || activeSosScreenInstanceId !== instanceId) {
        return;
      }
      setContext(null);
      setSelectedSituation("passenger_conflict");
      setDetails("");
      setFalseAlarmNote("");
      setDraftAttachments([]);
      setSupplementAttachments([]);
      setScopedActionReceipt(null);
      setScopedReadbackRefresh(null);
      setUiNotice(null);
      setScreenError(null);
      setSubmitting(false);
      resetHoldProgress();
    };
    sosMountedSubscribers.add(syncFromCoordinator);
    sosLogoutResetSubscribers.add(resetLocalDrafts);
    const unregister =
      typeof registerProtectedCacheClearHandler === "function"
        ? registerProtectedCacheClearHandler(handleSosProtectedCacheClear)
        : () => {};
    if (sosInFlightSend !== null) {
      syncFromCoordinator();
    }
    return () => {
      sosMountedRef.current = false;
      if (activeSosScreenInstanceId === instanceId) {
        activeSosScreenInstanceId = null;
      }
      sosMountedSubscribers.delete(syncFromCoordinator);
      sosLogoutResetSubscribers.delete(resetLocalDrafts);
      if (sosInFlightSend !== null) {
        sosProtectedClearUnregisters.push(unregister);
      } else {
        unregister();
      }
      cleanupIdleSosCoordinator();
    };
  }, []);

  useEffect(() => {
    const identityKey = `${activeDriverId ?? ""}:${activeSessionEpoch}`;
    if (lastIdentityKeyRef.current !== identityKey) {
      lastIdentityKeyRef.current = identityKey;
      setSelectedSituation("passenger_conflict");
      setDetails("");
      setFalseAlarmNote("");
      setDraftAttachments([]);
      setSupplementAttachments([]);
      setScopedActionReceipt(null);
      setScopedReadbackRefresh(null);
      setUiNotice(null);
      setScreenError(null);
      setContext(null);
    }

    if (!isProvisioned) {
      setLoadingCase(false);
      setLoadingContext(false);
      return;
    }

    const requestDriverId = currentDriverId();
    const requestSessionEpoch = currentSessionEpoch();
    const logoutGeneration = getDriverSosLogoutGeneration();
    const isCurrentLoadContext = () =>
      !cancelled &&
      sosMountedRef.current &&
      logoutGeneration === getDriverSosLogoutGeneration() &&
      requestSessionEpoch === currentSessionEpoch() &&
      isDriverIdentityProvisioned() &&
      currentDriverId() === requestDriverId;

    if (
      sosCoordinatorCase &&
      (!isOwnedBy(sosCoordinatorCase, requestDriverId) ||
        (sosCoordinatorScope &&
          (sosCoordinatorScope.logoutGeneration !== logoutGeneration ||
            (sosCoordinatorScope.sessionEpoch !== requestSessionEpoch &&
              !sosCoordinatorCase.sessionLostAt))))
    ) {
      sosCoordinatorCase = null;
      sosCoordinatorScope = null;
      sosScopedActionReceipt = null;
      sosScopedReadbackRefresh = null;
      sosUiNotice = null;
      sosScreenError = null;
      latestCaseRef.current = null;
      setActiveCase(null);
      setScopedActionReceipt(null);
      setScopedReadbackRefresh(null);
      setUiNotice(null);
    }

    // Signed in (again): a previous session loss is over; a later one is new.
    clearSessionLoss();
    let cancelled = false;
    setLoadingCase(true);
    setLoadingContext(true);
    // The stored SOS loads on its own: it is local and quick, and it must not
    // wait for the task list (up to about a minute with the fallback), nor be
    // replaced by it. The SOS button waits for it, so a new SOS cannot
    // silently replace a stored undelivered one, but never for long.
    const loadLimit = setTimeout(() => {
      if (isCurrentLoadContext()) {
        setLoadingCase(false);
      }
    }, STORED_CASE_LOAD_LIMIT_MS);
    void (async () => {
      // A storage failure must not leave the screen loading forever.
      const storedCase = await loadDriverSosActiveCase().catch(() => null);
      clearTimeout(loadLimit);
      if (!isCurrentLoadContext()) {
        return;
      }
      adoptStoredCase(storedCase);
      setLoadingCase(false);
    })();
    void (async () => {
      const taskContext = await resolveSosTaskContext();
      if (!isCurrentLoadContext()) {
        return;
      }
      setContext(taskContext);
      setLoadingContext(false);
    })();

    return () => {
      cancelled = true;
      clearTimeout(loadLimit);
      if (progressIntervalRef.current) {
        clearInterval(progressIntervalRef.current);
      }
    };
  }, [isProvisioned, activeDriverId, activeSessionEpoch]);

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.addEventListener !== "function" ||
      typeof window.removeEventListener !== "function"
    ) {
      return;
    }

    const handleOnline = () => setBrowserOnline(true);
    const handleOffline = () => setBrowserOnline(false);

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (nextState) => {
      if (nextState === "active") {
        setForegroundTick((tick) => tick + 1);
      }
    });
    return () => subscription.remove();
  }, []);

  // Automatic resend of a stored SOS that has not reached the server. It runs
  // once the case's backoff (`nextAttemptAt`, set by markDriverSosCaseFailed)
  // is due; before that it waits on a single timer. 重新送出 skips the wait.
  useEffect(() => {
    if (
      activeSosScreenInstanceId !== screenInstanceIdRef.current ||
      !activeCase ||
      !isProvisioned
    ) {
      return;
    }
    if (browserOnline === false) {
      return;
    }
    if (!canAutoResend(activeCase)) {
      return;
    }

    const dueAt = activeCase.nextAttemptAt
      ? Date.parse(activeCase.nextAttemptAt)
      : Number.NaN;
    const waitMs = Number.isNaN(dueAt) ? 0 : dueAt - Date.now();
    if (waitMs <= 0) {
      void syncActiveCase(activeCase, false);
      return;
    }

    const timer = setTimeout(() => {
      // It may have become too old (or been dismissed) while waiting.
      if (canAutoResend(latestCopyOf(activeCase))) {
        void syncActiveCase(latestCopyOf(activeCase), false);
      } else {
        setStaleCheckTick((tick) => tick + 1);
      }
    }, waitMs);
    return () => clearTimeout(timer);
  }, [
    activeCase,
    browserOnline,
    foregroundTick,
    isProvisioned,
    activeDriverId,
    activeSessionEpoch,
  ]);

  // Honest duty-ack readback: poll the canonical server state rather than
  // ever inferring that a duty person has been assigned from submission
  // alone. Keeps polling past acknowledgment so later investigating /
  // resolved / closed transitions are still observed; only stops once the
  // server reports a terminal S-3 status.
  const sosEventIdForReadback = activeCase?.receipt?.sosEventId ?? null;
  const sosReadbackIsTerminal = isDriverSosStatusTerminal(
    activeCase?.status ?? null,
  );
  useEffect(() => {
    if (!sosEventIdForReadback || sosReadbackIsTerminal || !isProvisioned) {
      return;
    }

    let cancelled = false;
    const logoutGeneration = getDriverSosLogoutGeneration();
    const requestSessionEpoch = currentSessionEpoch();
    const requestDriverId = currentDriverId();
    const expectedClientEventId = activeCase?.clientEventId ?? null;

    async function pollDutyReadback() {
      try {
        const readback = await getDriverClient().get<{
          event: Pick<DriverSosEventRecord, "status" | "dutyAcknowledgement">;
          refresh?: UiRefreshMetadata;
        }>(
          `/api/driver/sos-events/${encodeURIComponent(sosEventIdForReadback!)}`,
        );
        if (
          cancelled ||
          !sosMountedRef.current ||
          logoutGeneration !== getDriverSosLogoutGeneration() ||
          requestSessionEpoch !== currentSessionEpoch() ||
          !isDriverIdentityProvisioned() ||
          currentDriverId() !== requestDriverId
        ) {
          return;
        }
        const current = latestCaseRef.current;
        if (
          !current ||
          current.receipt?.sosEventId !== sosEventIdForReadback ||
          (expectedClientEventId &&
            current.clientEventId !== expectedClientEventId) ||
          !isOwnedBy(current, requestDriverId)
        ) {
          return;
        }
        if (readback.refresh) {
          const nextRefresh: SosScopedRefresh = {
            clientEventId: current.clientEventId,
            driverId: requestDriverId,
            sessionEpoch: requestSessionEpoch,
            refresh: readback.refresh,
          };
          sosScopedReadbackRefresh = nextRefresh;
          setScopedReadbackRefresh(nextRefresh);
        }
        await persistActiveCase(
          applyDriverSosDutyReadback(current, readback.event),
          {
            logoutGeneration,
            sessionEpoch: requestSessionEpoch,
            driverId: requestDriverId,
          },
        );
      } catch {
        // Best-effort background readback; local outbox state is unaffected
        // and the next poll (or manual retry) will try again.
      }
    }

    void pollDutyReadback();
    const timer = setInterval(() => {
      void pollDutyReadback();
    }, 20_000);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [
    sosEventIdForReadback,
    sosReadbackIsTerminal,
    isProvisioned,
    activeDriverId,
    activeSessionEpoch,
  ]);

  // Not memoised: it depends on the clock (next resend, 30-minute limit).
  const syncChip = getSyncChipModel(activeCase, browserOnline);

  function resetHoldProgress() {
    if (progressIntervalRef.current) {
      clearInterval(progressIntervalRef.current);
      progressIntervalRef.current = null;
    }
    holdStartedAtRef.current = null;
    holdTriggeredRef.current = false;
    setHoldProgress(0);
  }

  // Local storage is best effort. A failed write (iOS can refuse keychain
  // writes just after the phone locks; Android Keystore errors; the web
  // build's storage) must never stop or skip sending the SOS: the case stays
  // in memory and the send goes ahead.
  // `logoutGeneration`: from when an async step started. If the driver has
  // logged out since, nothing is written back, so a late result cannot bring
  // the SOS back for the next driver.
  async function persistActiveCase(
    nextCase: DriverSosActiveCase | null,
    guard?: SosSessionGuard | number,
  ): Promise<boolean> {
    return persistCoordinatorCase(nextCase, guard);
  }

  /**
   * Adopts the SOS stored on this device, unless a case was created or
   * changed on this screen after it opened (that one is newer), and never one
   * raised by a different driver.
   */
  function adoptStoredCase(storedCase: DriverSosActiveCase | null) {
    const driverId = currentDriverId();
    const latest = sosCoordinatorCase ?? latestCaseRef.current;
    if (latest) {
      if (!isOwnedBy(latest, driverId)) {
        sosCoordinatorCase = null;
        sosCoordinatorScope = null;
        latestCaseRef.current = null;
        setActiveCase(null);
      } else {
        latestCaseRef.current = latest;
        setActiveCase(latest);
      }
      return;
    }
    if (!storedCase) {
      return;
    }
    if (!isOwnedBy(storedCase, driverId)) {
      // Another driver's SOS (a late save after logout, a failed delete):
      // never send it with this driver's sign-in.
      if (driverId) {
        void clearStoredDriverSosActiveCaseOfOtherDriver(driverId).catch(
          () => undefined,
        );
      } else {
        void clearStoredDriverSosActiveCase().catch(() => undefined);
      }
      return;
    }
    const restored = normalizeLoadedCase({
      ...storedCase,
      ownerDriverId: storedCase.ownerDriverId ?? driverId,
    });
    sosCoordinatorCase = restored;
    sosCoordinatorScope = {
      driverId,
      sessionEpoch: currentSessionEpoch(),
      logoutGeneration: getDriverSosLogoutGeneration(),
    };
    latestCaseRef.current = restored;
    setActiveCase(restored);
  }

  /** The screen no longer stands for a lost session (see the ref above). */
  function clearSessionLoss() {
    clearCoordinatorSessionLoss();
    setSessionLostWithSos(false);
  }

  /** The newest in-memory copy of this same SOS, or `fallback`. */
  function latestCopyOf(fallback: DriverSosActiveCase): DriverSosActiveCase {
    const latest = sosCoordinatorCase ?? latestCaseRef.current;
    return latest && latest.clientEventId === fallback.clientEventId
      ? latest
      : fallback;
  }

  async function syncActiveCase(
    targetCase: DriverSosActiveCase,
    manualRetry: boolean,
    options: { queueIfBusy?: boolean } = {},
  ) {
    await syncCoordinatorCase(targetCase, manualRetry, options);
  }

  const isActiveCaseTerminalOrDismissed = Boolean(
    activeCase &&
      (activeCase.falseAlarm.dismissed ||
        isDriverSosStatusTerminal(activeCase.status)),
  );

  useEffect(() => {
    if (isActiveCaseTerminalOrDismissed) {
      setSupplementAttachments([]);
    }
  }, [isActiveCaseTerminalOrDismissed]);

  async function pickAttachments(
    target: "initial" | "supplement",
    existing: DriverSosAttachmentDraft[],
  ) {
    const pickDriverId = currentDriverId();
    const pickSessionEpoch = currentSessionEpoch();
    const pickLogoutGeneration = getDriverSosLogoutGeneration();
    const activeBeforePick =
      sosCoordinatorCase ?? latestCaseRef.current ?? activeCase;
    const pickCaseClientEventId =
      target === "supplement" ? activeBeforePick?.clientEventId ?? null : null;
    if (!isDriverIdentityProvisioned() || !pickDriverId) {
      return;
    }
    if (
      target === "supplement" &&
      (!activeBeforePick ||
        activeBeforePick.falseAlarm.dismissed ||
        isDriverSosStatusTerminal(activeBeforePick.status) ||
        !isOwnedBy(activeBeforePick, pickDriverId))
    ) {
      return;
    }

    const committedAttachmentCount =
      target === "supplement" && activeCase
        ? activeCase.attachments.length +
          activeCase.supplements.reduce(
            (count, supplement) => count + supplement.attachments.length,
            0,
          )
        : 0;
    const remaining =
      MAX_ATTACHMENTS - committedAttachmentCount - existing.length;
    if (remaining <= 0) {
      Alert.alert(
        driverMessage("m0185"),
        driverMessage("m0745", [MAX_ATTACHMENTS]),
      );
      return;
    }

    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ImagePicker.MediaTypeOptions.Images,
      allowsMultipleSelection: true,
      quality: 0.7,
      selectionLimit: remaining,
    });

    if (
      result.canceled ||
      !sosMountedRef.current ||
      !isDriverIdentityProvisioned() ||
      currentDriverId() !== pickDriverId ||
      currentSessionEpoch() !== pickSessionEpoch ||
      getDriverSosLogoutGeneration() !== pickLogoutGeneration
    ) {
      return;
    }
    if (target === "supplement") {
      const currentCase = sosCoordinatorCase ?? latestCaseRef.current;
      if (
        !currentCase ||
        currentCase.clientEventId !== pickCaseClientEventId ||
        currentCase.falseAlarm.dismissed ||
        isDriverSosStatusTerminal(currentCase.status) ||
        !isOwnedBy(currentCase, pickDriverId)
      ) {
        return;
      }
    }

    const nextAttachments = result.assets
      .slice(0, remaining)
      .map((asset) => createDriverSosAttachmentDraft(asset));

    if (target === "initial") {
      setDraftAttachments((current) => [...current, ...nextAttachments]);
      return;
    }

    setSupplementAttachments((current) => [...current, ...nextAttachments]);
  }

  async function handleSubmitSos() {
    if (submitting || sosInFlightSend !== null) {
      return;
    }

    const existingCase = sosCoordinatorCase ?? latestCaseRef.current ?? activeCase;
    if (existingCase && !existingCase.falseAlarm.dismissed) {
      setScreenError(() => driverMessage("m0450"));
      resetHoldProgress();
      return;
    }

    const description = formatSosDescription({
      situationLabel: selectedSituationLabel,
      details,
      platformContext: context?.crossPlatform
        ? {
            platformCode: context.crossPlatform.platformCode,
            platformLabel: context.crossPlatform.platformLabel,
            externalOrderId: context.crossPlatform.externalOrderId,
            nativeStatusLabel: formatPlatformStatusLabel(
              context.crossPlatform.platformStatus,
            ),
          }
        : null,
    });
    const location = getDriverSosLocationSnapshot();
    const isOffline = browserOnline === false;
    const requestDriverId = currentDriverId();
    const requestSessionEpoch = currentSessionEpoch();
    const logoutGeneration = getDriverSosLogoutGeneration();
    if (!isDriverIdentityProvisioned() || !requestDriverId) {
      resetHoldProgress();
      return;
    }
    const nextCase = createDriverSosActiveCase({
      eventType: mapSituationToDriverSosEventType(selectedSituation),
      situation: selectedSituation,
      description,
      attachments: draftAttachments,
      originalTriggeredAt: new Date().toISOString(),
      offlineAtTrigger: isOffline,
      location,
      orderId: context?.orderId ?? null,
      taskId: context?.taskId ?? null,
      ownerDriverId: requestDriverId,
    });
    const claimedToken = !isOffline ? ++sosSendTokenSeq : undefined;
    if (claimedToken !== undefined) {
      sosInFlightSend = {
        token: claimedToken,
        clientEventId: nextCase.clientEventId,
        driverId: requestDriverId,
        sessionEpoch: requestSessionEpoch,
        logoutGeneration,
      };
    }
    clearCoordinatorSessionLoss();
    setSessionLostWithSos(false);
    // Clear previous event receipt & refresh immediately when starting a new SOS.
    sosScopedActionReceipt = null;
    sosScopedReadbackRefresh = null;
    sosScreenError = null;
    const savedHere = sosSavedHereLabel();
    sosUiNotice = isOffline
      ? () => driverMessage("m1937", [localizeDriverText(savedHere)])
      : () => driverMessage("m1931");
    sosSubmitting = Boolean(!isOffline);
    setScopedActionReceipt(null);
    setScopedReadbackRefresh(null);
    setUiNotice(() =>
      isOffline
        ? driverMessage("m1937", [localizeDriverText(savedHere)])
        : driverMessage("m1931"),
    );
    setDraftAttachments([]);
    setDetails("");
    setFalseAlarmNote("");
    setScreenError(null);
    const saved = await persistCoordinatorCase(nextCase, {
      logoutGeneration,
      sessionEpoch: requestSessionEpoch,
      driverId: requestDriverId,
    });

    if (
      !saved ||
      isOffline ||
      logoutGeneration !== getDriverSosLogoutGeneration() ||
      requestSessionEpoch !== currentSessionEpoch() ||
      !isDriverIdentityProvisioned() ||
      currentDriverId() !== requestDriverId
    ) {
      if (claimedToken !== undefined && sosInFlightSend?.token === claimedToken) {
        sosInFlightSend = null;
        sosSubmitting = false;
        notifySosSubscribers();
        cleanupIdleSosCoordinator();
      }
      if (sosMountedRef.current) {
        resetHoldProgress();
      }
      return;
    }

    await syncCoordinatorCase(nextCase, false, {
      claimedSendToken: claimedToken,
    });
  }

  async function handleRetry() {
    const latest = latestCaseRef.current ?? activeCase;
    if (
      !latest ||
      latest.falseAlarm.dismissed ||
      isDriverSosStatusTerminal(latest.status) ||
      browserOnline === false ||
      submitting
    ) {
      return;
    }

    await syncActiveCase(latest, true);
  }

  /** 不用了: an old undelivered SOS the driver no longer wants sent. */
  async function handleDismissStaleSos() {
    const latest = latestCaseRef.current ?? activeCase;
    if (!latest) {
      return;
    }
    const guard: SosSessionGuard = {
      logoutGeneration: getDriverSosLogoutGeneration(),
      sessionEpoch: currentSessionEpoch(),
      driverId: currentDriverId(),
    };
    clearSessionLoss();
    const saved = await persistActiveCase(
      {
        ...latest,
        cancelledByDriver: true,
        falseAlarm: {
          dismissed: true,
          dismissedAt: new Date().toISOString(),
          note: driverMessage("m1938"),
        },
      },
      guard,
    );
    if (!saved || guard.sessionEpoch !== currentSessionEpoch()) {
      return;
    }
    setUiNotice(() => driverMessage("m1915"));
  }

  // Supplements are photos only. The server has no endpoint for supplement
  // notes, so a typed note would never reach ops; drivers are told to phone
  // the dispatcher instead.
  async function handleQueueSupplement() {
    if (!activeCase) {
      setScreenError(() => driverMessage("m1939"));
      return;
    }
    const latest = latestCopyOf(activeCase);
    if (
      latest.falseAlarm.dismissed ||
      isDriverSosStatusTerminal(latest.status)
    ) {
      return;
    }
    if (supplementAttachments.length === 0) {
      setScreenError(() => driverMessage("m1940"));
      return;
    }

    const guard: SosSessionGuard = {
      logoutGeneration: getDriverSosLogoutGeneration(),
      sessionEpoch: currentSessionEpoch(),
      driverId: currentDriverId(),
    };
    const queuedCase = queueDriverSosSupplement(latest, {
      note: "",
      attachments: supplementAttachments,
    });
    // On a delivered SOS the new photos are owed: show 重新送出 for them.
    const nextCase =
      queuedCase.receipt &&
      (queuedCase.syncState === "submitted" ||
        queuedCase.syncState === "complete")
        ? { ...queuedCase, syncState: "attachment_pending" as const }
        : queuedCase;
    const saved = await persistActiveCase(nextCase, guard);
    if (
      !saved ||
      !sosMountedRef.current ||
      guard.logoutGeneration !== getDriverSosLogoutGeneration() ||
      guard.sessionEpoch !== currentSessionEpoch() ||
      !isDriverIdentityProvisioned() ||
      currentDriverId() !== guard.driverId
    ) {
      return;
    }
    setSupplementAttachments([]);
    const savedHere = sosSavedHereLabel();
    setUiNotice(() =>
      !nextCase.receipt
        ? driverMessage("m1941", [localizeDriverText(savedHere)])
        : browserOnline !== false
          ? driverMessage("m1942")
          : driverMessage("m1943", [localizeDriverText(savedHere)]),
    );
    setScreenError(null);
    if (browserOnline !== false && nextCase.receipt) {
      await syncActiveCase(nextCase, false, { queueIfBusy: true });
    }
  }

  async function handleFalseAlarmConfirm() {
    if (!activeCase) {
      return;
    }
    const guard = {
      logoutGeneration: getDriverSosLogoutGeneration(),
      sessionEpoch: currentSessionEpoch(),
      driverId: currentDriverId(),
      clientEventId: activeCase.clientEventId,
    };

    Alert.alert(driverMessage("m0079"), driverMessage("m1944"), [
      { text: driverMessage("m0839"), style: "cancel" },
      {
        text: driverMessage("m1551"),
        style: "destructive",
        onPress: () => {
          void (async () => {
            const currentCase = sosCoordinatorCase ?? latestCaseRef.current;
            if (
              !currentCase ||
              currentCase.clientEventId !== guard.clientEventId ||
              guard.logoutGeneration !== getDriverSosLogoutGeneration() ||
              guard.sessionEpoch !== currentSessionEpoch() ||
              !isDriverIdentityProvisioned() ||
              currentDriverId() !== guard.driverId
            ) {
              return;
            }
            const nextCase = markDriverSosFalseAlarm(
              latestCopyOf(currentCase),
              falseAlarmNote,
            );
            clearSessionLoss();
            const saved = await persistActiveCase(nextCase, guard);
            if (!saved || guard.sessionEpoch !== currentSessionEpoch()) {
              return;
            }
            setFalseAlarmNote("");
            setUiNotice(() =>
              nextCase.receipt
                ? driverMessage("m1945")
                : driverMessage("m1946"),
            );
          })();
        },
      },
    ]);
  }

  function startHoldProgress() {
    if (submitting) {
      return;
    }

    holdTriggeredRef.current = false;
    Vibration.vibrate(10);
    resetHoldProgress();
    holdStartedAtRef.current = Date.now();
    progressIntervalRef.current = setInterval(() => {
      if (!holdStartedAtRef.current) {
        return;
      }

      const elapsed = Date.now() - holdStartedAtRef.current;
      setHoldProgress(Math.min(1, elapsed / HOLD_DURATION_MS));
    }, HOLD_PROGRESS_INTERVAL_MS);
  }

  function stopHoldProgress() {
    if (holdTriggeredRef.current) {
      return;
    }

    resetHoldProgress();
  }

  function handleHoldLongPress() {
    holdTriggeredRef.current = true;
    Vibration.vibrate([0, 24, 36, 24]);
    void handleSubmitSos();
  }

  const loading = loadingCase || loadingContext;
  const selectedSituationLabel = localizeDriverText(
    getSituationLabel(selectedSituation),
    locale,
  );
  const currentLocation = getDriverSosLocationSnapshot();
  const undeliveredCase =
    activeCase && isUndelivered(activeCase) ? activeCase : null;
  const staleCase =
    undeliveredCase && isStaleUndelivered(undeliveredCase)
      ? undeliveredCase
      : null;
  const callNowAdvice = getCallNowAdvice();
  const resumeAfterCallAdvice = getResumeAfterCallAdvice();
  // From the first failed send on, the driver is told to phone as well.
  let undeliveredAdvice: string | null = null;
  if (undeliveredCase && !staleCase) {
    if (undeliveredCase.autoResendBlocked) {
      undeliveredAdvice = driverMessage("m1947", [callNowAdvice]);
    } else if (undeliveredCase.sessionLostAt) {
      undeliveredAdvice = driverMessage("m1948", [
        callNowAdvice,
        resumeAfterCallAdvice,
      ]);
    } else if (undeliveredCase.attemptCount > 0 || browserOnline === false) {
      undeliveredAdvice =
        locale === "en"
          ? `${callNowAdvice} ${resumeAfterCallAdvice}`
          : `${callNowAdvice}${resumeAfterCallAdvice}`;
    }
  }
  const showResendButton = Boolean(
    activeCase &&
    !submitting &&
    !activeCase.falseAlarm.dismissed &&
    !isDriverSosStatusTerminal(activeCase.status) &&
    !staleCase &&
    (activeCase.syncState === "pending" ||
      activeCase.syncState === "failed_retryable" ||
      activeCase.syncState === "attachment_pending" ||
      (Boolean(activeCase.receipt) &&
        activeCase.syncState === "submitted" &&
        hasPendingSosAttachments(activeCase))),
  );
  const resolvedUiNotice = localizeDriverText(uiNotice, locale);
  const resolvedScreenError = localizeDriverText(screenError, locale);
  const visibleReadbackRefresh =
    activeCase &&
    activeCase.receipt &&
    scopedReadbackRefresh &&
    scopedReadbackRefresh.clientEventId === activeCase.clientEventId &&
    scopedReadbackRefresh.driverId === activeDriverId &&
    scopedReadbackRefresh.sessionEpoch === activeSessionEpoch
      ? scopedReadbackRefresh.refresh
      : null;
  const visibleActionReceipt =
    activeCase &&
    scopedActionReceipt &&
    scopedActionReceipt.clientEventId === activeCase.clientEventId &&
    scopedActionReceipt.driverId === activeDriverId &&
    scopedActionReceipt.sessionEpoch === activeSessionEpoch
      ? scopedActionReceipt.receipt
      : null;

  if (!isProvisioned) {
    if (sessionLostWithSos || hasUndeliveredSosKeptThroughSignOut()) {
      return (
        <Shell
          theme={THEME}
          footer={
            <View style={styles.footerBar}>
              <Btn
                theme={THEME}
                variant="primary"
                size="md"
                onPress={() => resetDriverAppToOnboarding(router)}
              >
                {driverMessage("m1949")}
              </Btn>
            </View>
          }
        >
          <PageHeader theme={THEME} title={driverRouteTitles.sos} />
          <Banner
            theme={THEME}
            tone="danger"
            title={getSessionLostSosTitle()}
            body={getSessionLostSosBody()}
          />
        </Shell>
      );
    }
    return <Redirect href="/onboarding" />;
  }

  return (
    <Shell
      theme={THEME}
      footer={
        <View style={styles.footerBar}>
          <Btn
            theme={THEME}
            variant="secondary"
            size="md"
            onPress={() => router.back()}
          >
            {driverMessage("m0906")}
          </Btn>
          {showResendButton ? (
            <Btn
              theme={THEME}
              variant="primary"
              size="md"
              danger
              disabled={browserOnline === false || submitting}
              onPress={() => void handleRetry()}
            >
              {driverMessage("m1017")}
            </Btn>
          ) : (
            <SosHoldButton
              disabled={
                loadingCase ||
                Boolean(activeCase && !activeCase.falseAlarm.dismissed)
              }
              holdProgress={holdProgress}
              submitting={submitting}
              onPress={handleHoldLongPress}
              onPressIn={startHoldProgress}
              onPressOut={stopHoldProgress}
            />
          )}
        </View>
      }
    >
      <PageHeader
        theme={THEME}
        title={driverRouteTitles.sos}
        subtitle={driverMessage("m1484")}
        actions={
          activeCase?.falseAlarm.dismissed ? (
            <Btn
              theme={THEME}
              variant="ghost"
              size="sm"
              onPress={() => void persistActiveCase(null)}
            >
              {driverMessage("m1950")}
            </Btn>
          ) : null
        }
      />

      <StatusChip activeCase={activeCase} browserOnline={browserOnline} />

      <DriverRefreshMetadataBar refresh={visibleReadbackRefresh} />

      <DriverActionReceiptBanner
        receipt={visibleActionReceipt}
        onDismiss={() => {
          sosScopedActionReceipt = null;
          setScopedActionReceipt(null);
        }}
      />

      {undeliveredAdvice ? (
        <Banner
          theme={THEME}
          tone="danger"
          title={getSessionLostSosTitle()}
          body={undeliveredAdvice}
        />
      ) : null}

      {resolvedUiNotice ? (
        <Banner
          theme={THEME}
          tone={syncChip.tone}
          title={driverMessage("m0902")}
          body={resolvedUiNotice}
        />
      ) : null}

      {staleCase ? (
        <Card theme={THEME} title={driverMessage("m1951")}>
          <Text style={styles.staleCopy}>
            {driverMessage("m1952", [formatAt(staleCase.originalTriggeredAt)])}
          </Text>
          <Text style={styles.callDispatchCopy}>{callNowAdvice}</Text>
          <View style={styles.sectionActions}>
            <Btn
              theme={THEME}
              variant="primary"
              size="sm"
              danger
              disabled={browserOnline === false || submitting}
              onPress={() => void handleRetry()}
            >
              {driverMessage("m1953")}
            </Btn>
            <Btn
              theme={THEME}
              variant="secondary"
              size="sm"
              disabled={submitting}
              onPress={() => void handleDismissStaleSos()}
            >
              {driverMessage("m1954")}
            </Btn>
          </View>
        </Card>
      ) : null}

      {resolvedScreenError ? (
        <Banner
          theme={THEME}
          tone="danger"
          title={driverMessage("m1711")}
          body={resolvedScreenError}
        />
      ) : null}

      <Card theme={THEME} padding={16}>
        <View style={styles.heroRow}>
          <View style={styles.heroIcon}>
            <Ionicons name="warning-outline" size={22} color="#FFFFFF" />
          </View>
          <View style={styles.heroCopy}>
            <Text style={styles.heroTitle}>{driverMessage("m1483")}</Text>
            <Text style={styles.heroSubtitle}>{driverMessage("m1123")}</Text>
          </View>
        </View>
      </Card>

      {loading ? (
        <Card theme={THEME} title={driverMessage("m1451")}>
          <Text style={styles.emptyCopy}>{driverMessage("m1955")}</Text>
        </Card>
      ) : null}

      {!activeCase ? (
        <>
          <Card
            theme={THEME}
            title={driverMessage("m1163")}
            subtitle={driverMessage("m1956")}
          >
            <View style={styles.situationGrid}>
              {driverIncidentSituations.map((situation) => {
                const selected = selectedSituation === situation.id;
                return (
                  <Pressable
                    key={situation.id}
                    accessibilityRole="button"
                    onPress={() => setSelectedSituation(situation.id)}
                    style={[
                      styles.situationTile,
                      selected ? styles.situationTileSelected : null,
                    ]}
                  >
                    <Text
                      style={[
                        styles.situationTitle,
                        selected ? styles.situationTitleSelected : null,
                      ]}
                    >
                      {situation.label}
                    </Text>
                    {selected ? (
                      <Text
                        style={[
                          styles.situationMeta,
                          styles.situationMetaSelected,
                        ]}
                      >
                        {driverMessage("m0529")}
                      </Text>
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          </Card>

          <Card theme={THEME} title={driverMessage("m1390")}>
            {context ? (
              <View style={styles.contextStack}>
                <View style={styles.contextPills}>
                  <Pill
                    theme={THEME}
                    tone={context.crossPlatform ? "warn" : "info"}
                    dot
                  >
                    {context.crossPlatform
                      ? driverMessage("m1489")
                      : driverMessage("m0407")}
                  </Pill>
                  {selectedSituationLabel ? (
                    <Pill theme={THEME} tone="danger">
                      {selectedSituationLabel}
                    </Pill>
                  ) : null}
                </View>
                <DL
                  theme={THEME}
                  cols={2}
                  items={[
                    // Owned-domain rows, per the S3-03 canvas
                    // (docs/05-ui/drts-design-canvas/driver-sos.jsx SosCtx).
                    {
                      label: driverMessage("m0696"),
                      value: context.orderId ?? "—",
                      mono: true,
                    },
                    {
                      label: driverMessage("m0566"),
                      value: context.taskId ?? "—",
                      mono: true,
                    },
                    {
                      label: driverMessage("m0501"),
                      value: formatDriverTaskStatusLabel(context.localStatus),
                    },
                    {
                      label: driverMessage("m0468"),
                      value: currentLocation
                        ? `${currentLocation.lat.toFixed(5)}, ${currentLocation.lng.toFixed(5)}`
                        : "—",
                      mono: true,
                    },
                    // S3-FIX-DRIVER-SOS-VOCAB-001: aggregation rows are SPREAD IN
                    // only for profiles that permit forwarded_order_ui. Under
                    // multi_taxi_direct `crossPlatform` is null, so these rows are
                    // never constructed — §1.3 forbids shipping them hidden
                    // ("不得以 CSS 隱藏既有多平台元件後交稿").
                    ...(context.crossPlatform
                      ? [
                          {
                            label: driverMessage("m0789"),
                            value: localizeDriverText(
                              context.crossPlatform.platformLabel,
                              locale,
                            ),
                          },
                          {
                            label: driverMessage("m0339"),
                            value:
                              formatPlatformStatusLabel(
                                context.crossPlatform.platformStatus,
                              ) ?? driverMessage("m0396"),
                          },
                          {
                            label: driverMessage("m0345"),
                            value:
                              context.crossPlatform.externalOrderId ??
                              driverMessage("m0396"),
                            mono: Boolean(
                              context.crossPlatform.externalOrderId,
                            ),
                          },
                        ]
                      : []),
                  ]}
                />
              </View>
            ) : (
              <Text style={styles.emptyCopy}>{driverMessage("m1957")}</Text>
            )}
          </Card>

          <Card theme={THEME} title={driverMessage("m1401")}>
            <Field
              theme={THEME}
              label={driverMessage("m1398")}
              hint={driverMessage("m0270")}
            >
              <TextInput
                multiline
                onChangeText={setDetails}
                placeholder={driverMessage("m1636")}
                placeholderTextColor={THEME.textDim}
                style={styles.multilineInput}
                value={details}
              />
            </Field>

            <View style={styles.sectionActions}>
              <Btn
                theme={THEME}
                variant="secondary"
                size="sm"
                onPress={() =>
                  void pickAttachments("initial", draftAttachments)
                }
              >
                {driverMessage("m0241")}
              </Btn>
              <Text style={styles.supportingCopy}>
                {driverMessage("m1958", [MAX_ATTACHMENTS])}
              </Text>
            </View>

            <AttachmentList
              attachments={draftAttachments}
              emptyLabel={driverMessage("m0855")}
              onRemove={(attachmentId) =>
                setDraftAttachments((current) =>
                  current.filter(
                    (attachment) => attachment.id !== attachmentId,
                  ),
                )
              }
            />
          </Card>
        </>
      ) : (
        <>
          <Card
            theme={THEME}
            title={driverMessage("m1959")}
            actions={
              activeCase.receipt ? (
                <>
                  <Pill theme={THEME} tone="success" dot>
                    {driverMessage("m0778")} {activeCase.receipt.eventNo}
                  </Pill>
                  <Pill
                    theme={THEME}
                    tone={
                      activeCase.dutyAcknowledgement.acknowledgedByActorId
                        ? "success"
                        : "warn"
                    }
                    dot
                  >
                    {activeCase.dutyAcknowledgement.acknowledgedByActorId
                      ? driverMessage("m1961")
                      : driverMessage("m1962")}
                  </Pill>
                </>
              ) : null
            }
          >
            <DL
              theme={THEME}
              cols={2}
              items={[
                {
                  label: driverMessage("m1667"),
                  value: formatAt(activeCase.originalTriggeredAt),
                  mono: true,
                },
                {
                  label: driverMessage("m0566"),
                  value: activeCase.taskId ?? context?.taskId ?? "—",
                  mono: Boolean(activeCase.taskId ?? context?.taskId),
                },
                {
                  label: driverMessage("m0696"),
                  value: activeCase.orderId ?? context?.orderId ?? "—",
                  mono: Boolean(activeCase.orderId ?? context?.orderId),
                },
              ]}
            />
            {activeCase.description ? (
              <Text style={styles.caseDescription}>
                {activeCase.description}
              </Text>
            ) : null}
            <AttachmentList
              attachments={activeCase.attachments}
              emptyLabel={driverMessage("m0708")}
            />
          </Card>

          <Card
            theme={THEME}
            title={driverMessage("m1963")}
            subtitle={driverMessage("m1964")}
          >
            <Text style={styles.callDispatchCopy}>
              {driverMessage("m1965")}
            </Text>
            {!isActiveCaseTerminalOrDismissed ? (
              <>
                <View style={styles.sectionActions}>
                  <Btn
                    theme={THEME}
                    variant="secondary"
                    size="sm"
                    onPress={() =>
                      void pickAttachments("supplement", supplementAttachments)
                    }
                  >
                    {driverMessage("m1966")}
                  </Btn>
                  <Btn
                    theme={THEME}
                    variant="primary"
                    size="sm"
                    disabled={supplementAttachments.length === 0}
                    onPress={() => void handleQueueSupplement()}
                  >
                    {driverMessage("m1967")}
                  </Btn>
                </View>
                <AttachmentList
                  attachments={supplementAttachments}
                  emptyLabel={driverMessage("m1968")}
                  onRemove={(attachmentId) =>
                    setSupplementAttachments((current) =>
                      current.filter(
                        (attachment) => attachment.id !== attachmentId,
                      ),
                    )
                  }
                />
              </>
            ) : null}
            {activeCase.supplements.some(
              (supplement) => supplement.attachments.length > 0,
            ) ? (
              <View style={styles.supplementHistory}>
                {activeCase.supplements
                  .filter((supplement) => supplement.attachments.length > 0)
                  .map((supplement) => (
                    <View key={supplement.id} style={styles.supplementRow}>
                      <Text style={styles.supplementTitle}>
                        {driverMessage("m1969", [
                          supplement.attachments.length,
                        ])}
                      </Text>
                      <Text style={styles.supplementMeta}>
                        {formatAt(supplement.createdAt)} ·{" "}
                        {supplement.state === "complete"
                          ? driverMessage("m1970")
                          : driverMessage("m1971")}
                      </Text>
                    </View>
                  ))}
              </View>
            ) : null}
          </Card>

          <Card
            theme={THEME}
            title={driverMessage("m1491")}
            subtitle={driverMessage("m1972")}
          >
            <Field
              theme={THEME}
              label={driverMessage("m1492")}
              hint={driverMessage("m0827")}
            >
              <TextInput
                onChangeText={setFalseAlarmNote}
                placeholder={driverMessage("m1397")}
                placeholderTextColor={THEME.textDim}
                style={styles.singleLineInput}
                value={falseAlarmNote}
              />
            </Field>
            <FalseAlarmSlider
              disabled={submitting}
              onComplete={() => handleFalseAlarmConfirm()}
            />
            {activeCase.falseAlarm.dismissed ? (
              <Text style={styles.supportingCopy}>
                {driverMessage("m1973", [
                  formatAt(activeCase.falseAlarm.dismissedAt),
                ])}
              </Text>
            ) : null}
          </Card>

          <Card theme={THEME} title={driverMessage("m0746")}>
            {activeCase.timeline.length === 0 ? (
              <Text style={styles.emptyCopy}>{driverMessage("m1974")}</Text>
            ) : (
              <View style={styles.timelineList}>
                {activeCase.timeline.map((entry) => (
                  <View key={entry.id} style={styles.timelineRow}>
                    <View style={styles.timelineRail}>
                      <View
                        style={[
                          styles.timelineDot,
                          entry.tone === "danger"
                            ? styles.timelineDotDanger
                            : entry.tone === "warn"
                              ? styles.timelineDotWarn
                              : entry.tone === "success"
                                ? styles.timelineDotSuccess
                                : styles.timelineDotInfo,
                        ]}
                      />
                    </View>
                    <View style={styles.timelineCopy}>
                      <Text style={styles.timelineTitle}>
                        {localizeDriverText(entry.title, locale)}
                      </Text>
                      <Text style={styles.timelineDetail}>
                        {entry.kind === "false_alarm_dismissed" &&
                        activeCase.falseAlarm.note?.trim()
                          ? entry.detail
                          : entry.kind === "supplement_added"
                            ? entry.detail
                                .split("，")
                                .map((part) => localizeDriverText(part, locale))
                                .join(locale === "en" ? ", " : "，")
                            : localizeDriverText(entry.detail, locale)}
                      </Text>
                      <Text style={styles.timelineMeta}>
                        {formatAt(entry.occurredAt)}
                      </Text>
                    </View>
                  </View>
                ))}
              </View>
            )}
          </Card>
        </>
      )}
    </Shell>
  );
}

const styles = StyleSheet.create({
  statusChipRow: {
    gap: 10,
    marginBottom: 12,
  },
  statusChipDetail: {
    color: THEME.textMuted,
    fontFamily: THEME.fontFamily,
    fontSize: 12,
    lineHeight: 18,
  },
  heroRow: {
    alignItems: "center",
    flexDirection: "row",
    gap: 12,
  },
  heroIcon: {
    alignItems: "center",
    backgroundColor: THEME.danger,
    borderRadius: 14,
    height: 44,
    justifyContent: "center",
    width: 44,
  },
  heroCopy: {
    flex: 1,
    gap: 4,
  },
  heroTitle: {
    color: THEME.danger,
    fontFamily: THEME.fontFamily,
    fontSize: 17,
    fontWeight: "700",
  },
  heroSubtitle: {
    color: THEME.textMuted,
    fontFamily: THEME.fontFamily,
    fontSize: 12,
    lineHeight: 18,
  },
  staleCopy: {
    color: THEME.text,
    fontFamily: THEME.fontFamily,
    fontSize: 14,
    lineHeight: 20,
  },
  callDispatchCopy: {
    color: THEME.text,
    fontFamily: THEME.fontFamily,
    fontSize: 13,
    fontWeight: "600",
    lineHeight: 19,
    marginBottom: 4,
  },
  supportingCopy: {
    color: THEME.textMuted,
    fontFamily: THEME.fontFamily,
    fontSize: 12,
    lineHeight: 18,
    marginTop: 10,
  },
  situationGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 10,
  },
  situationTile: {
    backgroundColor: THEME.surfaceLo,
    borderColor: THEME.border,
    borderRadius: 14,
    borderWidth: 1,
    gap: 6,
    minWidth: "47%",
    paddingHorizontal: 14,
    paddingVertical: 14,
  },
  situationTileSelected: {
    backgroundColor: THEME.dangerBg,
    borderColor: THEME.danger,
  },
  situationTitle: {
    color: THEME.text,
    fontFamily: THEME.fontFamily,
    fontSize: 14,
    fontWeight: "600",
  },
  situationTitleSelected: {
    color: THEME.danger,
  },
  situationMeta: {
    color: THEME.textDim,
    fontFamily: THEME.monoFamily,
    fontSize: 11,
  },
  situationMetaSelected: {
    color: THEME.danger,
  },
  contextStack: {
    gap: 12,
  },
  contextPills: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  multilineInput: {
    backgroundColor: THEME.bgRaised,
    borderColor: THEME.border,
    borderRadius: 12,
    borderWidth: 1,
    color: THEME.text,
    fontFamily: THEME.fontFamily,
    fontSize: 14,
    lineHeight: 20,
    minHeight: 104,
    paddingHorizontal: 14,
    paddingVertical: 12,
    textAlignVertical: "top",
  },
  singleLineInput: {
    backgroundColor: THEME.bgRaised,
    borderColor: THEME.border,
    borderRadius: 12,
    borderWidth: 1,
    color: THEME.text,
    fontFamily: THEME.fontFamily,
    fontSize: 14,
    lineHeight: 20,
    minHeight: 48,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  sectionActions: {
    alignItems: "center",
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 10,
    marginTop: 8,
  },
  attachmentList: {
    gap: 10,
    marginTop: 12,
  },
  attachmentRow: {
    alignItems: "center",
    backgroundColor: THEME.surfaceLo,
    borderColor: THEME.border,
    borderRadius: 12,
    borderWidth: 1,
    flexDirection: "row",
    gap: 12,
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  attachmentCopy: {
    flex: 1,
    gap: 4,
  },
  attachmentName: {
    color: THEME.text,
    fontFamily: THEME.fontFamily,
    fontSize: 13,
    fontWeight: "600",
  },
  attachmentMeta: {
    color: THEME.textDim,
    fontFamily: THEME.monoFamily,
    fontSize: 11,
  },
  emptyCopy: {
    color: THEME.textMuted,
    fontFamily: THEME.fontFamily,
    fontSize: 12,
    lineHeight: 18,
  },
  footerBar: {
    alignItems: "center",
    flexDirection: "row",
    gap: 10,
  },
  holdButton: {
    backgroundColor: THEME.danger,
    borderColor: THEME.danger,
    borderRadius: 16,
    borderWidth: 1,
    flex: 1,
    minHeight: 62,
    overflow: "hidden",
    position: "relative",
  },
  holdButtonPressed: {
    opacity: 0.92,
  },
  holdButtonDisabled: {
    opacity: 0.55,
  },
  holdButtonProgress: {
    backgroundColor: "rgba(255,255,255,0.18)",
    bottom: 0,
    left: 0,
    position: "absolute",
    top: 0,
  },
  holdButtonContent: {
    alignItems: "center",
    justifyContent: "center",
    minHeight: 62,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  holdButtonLabel: {
    color: "#FFFFFF",
    fontFamily: THEME.fontFamily,
    fontSize: 15,
    fontWeight: "700",
  },
  holdButtonHint: {
    color: "rgba(255,255,255,0.82)",
    fontFamily: THEME.fontFamily,
    fontSize: 11,
    marginTop: 4,
  },
  caseDescription: {
    color: THEME.text,
    fontFamily: THEME.fontFamily,
    fontSize: 14,
    lineHeight: 20,
    marginTop: 12,
  },
  supplementHistory: {
    gap: 10,
    marginTop: 14,
  },
  supplementRow: {
    backgroundColor: THEME.surfaceLo,
    borderColor: THEME.border,
    borderRadius: 12,
    borderWidth: 1,
    gap: 4,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  supplementTitle: {
    color: THEME.text,
    fontFamily: THEME.fontFamily,
    fontSize: 13,
    fontWeight: "600",
  },
  supplementMeta: {
    color: THEME.textDim,
    fontFamily: THEME.monoFamily,
    fontSize: 11,
  },
  falseAlarmTrack: {
    alignItems: "center",
    backgroundColor: THEME.surfaceLo,
    borderColor: THEME.border,
    borderRadius: 999,
    borderWidth: 1,
    height: 56,
    justifyContent: "center",
    marginTop: 8,
    overflow: "hidden",
    position: "relative",
  },
  falseAlarmFill: {
    backgroundColor: THEME.warnBg,
    bottom: 0,
    left: 0,
    position: "absolute",
    top: 0,
  },
  falseAlarmThumb: {
    alignItems: "center",
    backgroundColor: THEME.warn,
    borderRadius: 22,
    height: 44,
    justifyContent: "center",
    left: 4,
    position: "absolute",
    width: 44,
  },
  falseAlarmText: {
    color: THEME.text,
    fontFamily: THEME.fontFamily,
    fontSize: 13,
    fontWeight: "600",
    paddingHorizontal: 62,
    textAlign: "center",
  },
  sliderDisabled: {
    opacity: 0.55,
  },
  timelineList: {
    gap: 12,
  },
  timelineRow: {
    flexDirection: "row",
    gap: 12,
  },
  timelineRail: {
    alignItems: "center",
    width: 16,
  },
  timelineDot: {
    borderRadius: 5,
    height: 10,
    marginTop: 6,
    width: 10,
  },
  timelineDotDanger: {
    backgroundColor: THEME.danger,
  },
  timelineDotWarn: {
    backgroundColor: THEME.warn,
  },
  timelineDotSuccess: {
    backgroundColor: THEME.success,
  },
  timelineDotInfo: {
    backgroundColor: THEME.info,
  },
  timelineCopy: {
    borderBottomColor: THEME.border,
    borderBottomWidth: 1,
    flex: 1,
    gap: 4,
    paddingBottom: 12,
  },
  timelineTitle: {
    color: THEME.text,
    fontFamily: THEME.fontFamily,
    fontSize: 14,
    fontWeight: "700",
  },
  timelineDetail: {
    color: THEME.textMuted,
    fontFamily: THEME.fontFamily,
    fontSize: 12,
    lineHeight: 18,
  },
  timelineMeta: {
    color: THEME.textDim,
    fontFamily: THEME.monoFamily,
    fontSize: 11,
  },
});
