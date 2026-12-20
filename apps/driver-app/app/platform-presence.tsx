import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Ionicons } from "@expo/vector-icons";
import * as Linking from "expo-linking";
import * as ExpoRouter from "expo-router";
import { Redirect } from "expo-router";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  PLATFORM_CODE_FORWARDER_SANDBOX,
  PLATFORM_CODE_REGISTRY,
  type ActionReceipt,
  type EmptyReason,
  type PlatformCode,
  type PlatformPresenceAdapterStatusRecord,
  type PlatformPresenceRecord,
  type ResourceActionDescriptor,
} from "@drts/contracts";

import {
  Banner,
  Btn,
  Card,
  DL,
  PageHeader,
  Pill,
  Shell,
  driverCanvasTheme,
} from "@/components/canvas-primitives";
import {
  DriverActionReceiptBanner,
  DriverMatchingSuppressionBanner,
  DriverOpsInstructionList,
  DriverRefreshMetadataBar,
} from "@/components/ops-instruction/driver-ops-instruction";
import {
  formatDriverError,
  getDriverClient,
  isDriverIdentityProvisioned,
  registerProtectedCacheClearHandler,
} from "@/lib/api-client";
import {
  canReceiveOrders,
  deriveBlockingReasons,
  findAction,
  getEligibilityLabel,
  getPlatformReauthUrl,
  isRealPlatformPresence,
  resolveEmptyReason,
  type PlatformPresenceViewRecord,
  type PlatformPresenceViewSummary,
  type PresenceFilter,
} from "@/lib/platform-presence-view";
import { getDriverLocale } from "@/lib/driver-locale";
import {
  useDriverLocale,
  useDriverStringResources,
} from "@/lib/driver-locale-context";
import {
  driverMessage,
  formatDriverDate,
  getDriverLocaleTag,
  localizeDriverText,
} from "@/lib/locale-presentation";
import { getDriverStringResources } from "@/lib/strings";

const THEME = driverCanvasTheme;
const REFRESH_INTERVAL_MS = 15_000;
const UNCERTAIN_OUTCOME_MAX_CHECKS = 4;
const UNCERTAIN_OUTCOME_WINDOW_MS = 45_000;
// Filters only help once there are more platforms than fit on one screen.
const FILTER_MIN_PLATFORMS = 4;

type PlatformPresenceSyncEvent = {
  type?:
    | "mutation_started"
    | "mutation_settled"
    | "sync_uncertain"
    | "mutation_rejected";
  driverId: string | null;
  platformCode?: PlatformCode;
  updated?: PlatformPresenceRecord;
  expectedBound?: boolean;
  expectedStatus?: "online" | "offline";
  preserveActionError?: boolean;
  remainingChecks?: number;
  expiresAt?: number;
  sourceId: number;
  mutationToken?: number;
  seq: number;
};

type PendingUncertainOutcome = {
  driverId: string;
  platformCode: PlatformCode;
  expectedBound: boolean;
  expectedStatus?: "online" | "offline";
  preserveActionError?: boolean;
  remainingChecks: number;
  expiresAt: number;
  mutationToken: number;
};

type PendingConfirmationState = {
  action: "bind" | "unbind" | "go_online" | "go_offline";
  platformCode: PlatformCode;
  displayName: string;
  expectedAccountId: string | null;
  expectedBindingEpoch?: string | null;
  maskedAccountId: string | null;
  requiresReason: boolean;
};

function maskPlatformAccountId(
  accountId: string | null | undefined,
): string | null {
  const trimmed = accountId?.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length <= 2) {
    return "••";
  }
  if (trimmed.length <= 6) {
    return `${trimmed.slice(0, 1)}•••${trimmed.slice(-2)}`;
  }
  return `${trimmed.slice(0, 2)}••••${trimmed.slice(-4)}`;
}

function formatMaskedAccountId(
  record: PlatformPresenceViewRecord,
): string | null {
  return record.maskedAccountId?.trim() || maskPlatformAccountId(record.accountId);
}

function getRecordAction(
  record: PlatformPresenceViewRecord,
  actionName: string,
): ResourceActionDescriptor | null {
  if (
    (actionName === "bind" ||
      actionName === "unbind" ||
      actionName === "go_online" ||
      actionName === "go_offline") &&
    record.driverSelfServiceBinding === false
  ) {
    return null;
  }
  if (!Array.isArray(record.availableActions)) {
    return null;
  }
  return findAction(record, [actionName]);
}

function getDisabledActionReason(
  disabledReasonCode?: string,
  actionName?: string,
): string {
  switch (disabledReasonCode) {
    case "INCIDENT_HOLD":
      return driverMessage("m2067");
    case "DRIVER_ON_LEAVE":
      return driverMessage("m2068");
    case "DRIVER_INELIGIBLE":
      return driverMessage("m2069");
    case "REAUTH_REQUIRED":
      return driverMessage("m2070");
    case "ADAPTER_UNAVAILABLE":
      return driverMessage("m2071");
    case "DRIVER_BUSY":
      return actionName === "unbind"
        ? driverMessage("m2074")
        : driverMessage("m2072");
    default:
      return driverMessage("m2073");
  }
}

function readNavigatorOnline(): boolean {
  try {
    if (
      typeof navigator !== "undefined" &&
      typeof navigator.onLine === "boolean"
    ) {
      return navigator.onLine;
    }
  } catch {
    // Ignore environments without navigator.
  }
  return true;
}

type PlatformPresenceSyncBus = {
  nextInstanceId: number;
  nextSeq: number;
  nextMutationToken?: number;
  latestMutationTokenByKey?: Map<string, number>;
  latestCompletedTokenByKey?: Map<string, number>;
  inFlightCountByKey?: Map<string, number>;
  pendingUncertainByKey?: Map<string, PendingUncertainOutcome>;
  cacheClearHandler?: () => void;
  listeners: Set<(event: PlatformPresenceSyncEvent) => void>;
};

const PLATFORM_PRESENCE_SYNC_KEY = Symbol.for(
  "drts.driver.platformPresenceSync",
);

function getPlatformPresenceSyncBus(): PlatformPresenceSyncBus {
  const holder = globalThis as Record<
    symbol,
    PlatformPresenceSyncBus | undefined
  >;
  if (!holder[PLATFORM_PRESENCE_SYNC_KEY]) {
    holder[PLATFORM_PRESENCE_SYNC_KEY] = {
      nextInstanceId: 1,
      nextSeq: 0,
      nextMutationToken: 0,
      latestMutationTokenByKey: new Map(),
      latestCompletedTokenByKey: new Map(),
      inFlightCountByKey: new Map(),
      pendingUncertainByKey: new Map(),
      listeners: new Set(),
    };
  }
  const bus = holder[PLATFORM_PRESENCE_SYNC_KEY]!;
  bus.nextMutationToken ??= 0;
  bus.latestMutationTokenByKey ??= new Map();
  bus.latestCompletedTokenByKey ??= new Map();
  bus.inFlightCountByKey ??= new Map();
  bus.pendingUncertainByKey ??= new Map();
  return bus;
}

function makeSyncMutationKey(
  driverId: string | null,
  platformCode: PlatformCode,
): string | null {
  return driverId ? `${driverId}:${platformCode}` : null;
}

function clearPlatformPresenceSyncBus() {
  const bus = getPlatformPresenceSyncBus();
  bus.pendingUncertainByKey!.clear();
  bus.latestMutationTokenByKey!.clear();
  bus.latestCompletedTokenByKey!.clear();
  bus.inFlightCountByKey!.clear();
}

function ensureBusCacheClearRegistered() {
  const bus = getPlatformPresenceSyncBus();
  bus.cacheClearHandler ??= () => {
    clearPlatformPresenceSyncBus();
  };
  try {
    registerProtectedCacheClearHandler(bus.cacheClearHandler);
  } catch {
    // Partial test mocks of "@/lib/api-client" may omit this export.
  }
}

function subscribePlatformPresenceSync(
  listener: (event: PlatformPresenceSyncEvent) => void,
): () => void {
  const bus = getPlatformPresenceSyncBus();
  bus.listeners.add(listener);
  return () => {
    bus.listeners.delete(listener);
  };
}

function publishPlatformPresenceSync(
  event: Omit<PlatformPresenceSyncEvent, "seq">,
): number {
  const bus = getPlatformPresenceSyncBus();
  const seq = ++bus.nextSeq;
  const fullEvent: PlatformPresenceSyncEvent = { ...event, seq };
  for (const listener of bus.listeners) {
    listener(fullEvent);
  }
  return seq;
}

function beginPlatformPresenceMutation(
  driverId: string | null,
  platformCode: PlatformCode,
  sourceId: number,
): { mutationToken: number; hadOverlap: boolean; trackedKey: string | null } {
  const bus = getPlatformPresenceSyncBus();
  const mutationToken = (bus.nextMutationToken = (bus.nextMutationToken ?? 0) + 1);
  const trackedKey = makeSyncMutationKey(driverId, platformCode);
  let hadOverlap = false;
  if (trackedKey) {
    const prevCount = bus.inFlightCountByKey!.get(trackedKey) ?? 0;
    hadOverlap = prevCount > 0;
    bus.inFlightCountByKey!.set(trackedKey, prevCount + 1);
    bus.latestMutationTokenByKey!.set(trackedKey, mutationToken);
    const existingUncertain = bus.pendingUncertainByKey!.get(trackedKey);
    if (existingUncertain && existingUncertain.mutationToken < mutationToken) {
      bus.pendingUncertainByKey!.delete(trackedKey);
    }
    publishPlatformPresenceSync({
      type: "mutation_started",
      driverId,
      platformCode,
      sourceId,
      mutationToken,
    });
  }
  return { mutationToken, hadOverlap, trackedKey };
}

function endPlatformPresenceMutation(trackedKey: string | null) {
  if (!trackedKey) return;
  const bus = getPlatformPresenceSyncBus();
  const nextCount = (bus.inFlightCountByKey!.get(trackedKey) ?? 0) - 1;
  if (nextCount > 0) {
    bus.inFlightCountByKey!.set(trackedKey, nextCount);
  } else {
    bus.inFlightCountByKey!.delete(trackedKey);
  }
}

function hasInFlightPlatformPresenceMutation(
  driverId: string | null,
): boolean {
  if (!driverId) return false;
  const bus = getPlatformPresenceSyncBus();
  const prefix = `${driverId}:`;
  for (const [trackedKey, count] of bus.inFlightCountByKey!.entries()) {
    if (trackedKey.startsWith(prefix) && count > 0) {
      return true;
    }
  }
  return false;
}

function isPlatformPresenceMutationStale(
  driverId: string | null,
  platformCode: PlatformCode,
  mutationToken: number,
): boolean {
  const trackedKey = makeSyncMutationKey(driverId, platformCode);
  if (!trackedKey) return false;
  const bus = getPlatformPresenceSyncBus();
  const latestKnown = bus.latestMutationTokenByKey!.get(trackedKey) ?? 0;
  const latestCompleted = bus.latestCompletedTokenByKey!.get(trackedKey) ?? 0;
  return mutationToken < latestKnown || mutationToken < latestCompleted;
}

function recordPlatformPresenceMutationCompleted(
  driverId: string | null,
  platformCode: PlatformCode,
  mutationToken: number,
) {
  const trackedKey = makeSyncMutationKey(driverId, platformCode);
  if (!trackedKey) return;
  const bus = getPlatformPresenceSyncBus();
  const prev = bus.latestCompletedTokenByKey!.get(trackedKey) ?? 0;
  if (mutationToken > prev) {
    bus.latestCompletedTokenByKey!.set(trackedKey, mutationToken);
  }
  const existingUncertain = bus.pendingUncertainByKey!.get(trackedKey);
  if (existingUncertain && existingUncertain.mutationToken <= mutationToken) {
    bus.pendingUncertainByKey!.delete(trackedKey);
  }
}

function recordPlatformPresenceUncertainOutcome(entry: PendingUncertainOutcome) {
  ensureBusCacheClearRegistered();
  const trackedKey = makeSyncMutationKey(entry.driverId, entry.platformCode);
  if (!trackedKey) return;
  const bus = getPlatformPresenceSyncBus();
  const latestKnown = bus.latestMutationTokenByKey!.get(trackedKey) ?? 0;
  const latestCompleted = bus.latestCompletedTokenByKey!.get(trackedKey) ?? 0;
  if (
    entry.mutationToken < latestKnown ||
    entry.mutationToken < latestCompleted
  ) {
    return;
  }
  const existing = bus.pendingUncertainByKey!.get(trackedKey);
  if (existing && existing.mutationToken > entry.mutationToken) {
    return;
  }
  bus.pendingUncertainByKey!.set(trackedKey, entry);
}

function clearPlatformPresenceUncertainOutcome(
  driverId: string | null,
  platformCode: PlatformCode,
  maxMutationToken?: number,
) {
  const trackedKey = makeSyncMutationKey(driverId, platformCode);
  if (!trackedKey) return;
  const bus = getPlatformPresenceSyncBus();
  const existing = bus.pendingUncertainByKey!.get(trackedKey);
  if (!existing) return;
  if (
    maxMutationToken === undefined ||
    existing.mutationToken <= maxMutationToken
  ) {
    bus.pendingUncertainByKey!.delete(trackedKey);
  }
}

function getPlatformPresenceUncertainOutcome(
  driverId: string | null,
): PendingUncertainOutcome | null {
  if (!driverId) return null;
  const bus = getPlatformPresenceSyncBus();
  const now = Date.now();
  let best: PendingUncertainOutcome | null = null;
  for (const [trackedKey, entry] of [...bus.pendingUncertainByKey!.entries()]) {
    const latestKnown = bus.latestMutationTokenByKey!.get(trackedKey) ?? 0;
    const latestCompleted =
      bus.latestCompletedTokenByKey!.get(trackedKey) ?? 0;
    if (
      now >= entry.expiresAt ||
      entry.remainingChecks <= 0 ||
      entry.mutationToken < latestKnown ||
      entry.mutationToken <= latestCompleted
    ) {
      bus.pendingUncertainByKey!.delete(trackedKey);
      continue;
    }
    if (entry.driverId !== driverId) {
      continue;
    }
    if (!best || entry.mutationToken > best.mutationToken) {
      best = entry;
    }
  }
  return best;
}

function hasPlatformPresenceUncertainOutcome(
  driverId: string | null,
  platformCode: PlatformCode,
): boolean {
  const active = getPlatformPresenceUncertainOutcome(driverId);
  return Boolean(active && active.platformCode === platformCode);
}

function allocateSyncInstanceId(): number {
  return getPlatformPresenceSyncBus().nextInstanceId++;
}

function isBindingChangedError(error: unknown): boolean {
  if (error && typeof error === "object") {
    const candidate = error as {
      code?: unknown;
      rawBody?: unknown;
    };
    if (candidate.code === "PLATFORM_BINDING_CHANGED") {
      return true;
    }
    if (
      typeof candidate.rawBody === "string" &&
      candidate.rawBody.includes("PLATFORM_BINDING_CHANGED")
    ) {
      return true;
    }
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  return /PLATFORM_BINDING_CHANGED/.test(message);
}

function isBindingConflictError(error: unknown): boolean {
  if (error && typeof error === "object") {
    const candidate = error as {
      status?: unknown;
      statusCode?: unknown;
      code?: unknown;
      rawBody?: unknown;
    };
    if (candidate.status === 409 || candidate.statusCode === 409) {
      return true;
    }
    if (
      candidate.code === "PLATFORM_ACCOUNT_NOT_BOUND" ||
      candidate.code === "PLATFORM_ACCOUNT_ALREADY_BOUND" ||
      candidate.code === "PLATFORM_BINDING_CHANGED" ||
      candidate.code === "PLATFORM_INCIDENT_HOLD" ||
      candidate.code === "PLATFORM_DRIVER_ON_LEAVE" ||
      candidate.code === "PLATFORM_DRIVER_INELIGIBLE" ||
      candidate.code === "PLATFORM_REAUTH_REQUIRED" ||
      candidate.code === "PLATFORM_DRIVER_BUSY"
    ) {
      return true;
    }
    if (
      typeof candidate.rawBody === "string" &&
      (candidate.rawBody.includes("PLATFORM_ACCOUNT_NOT_BOUND") ||
        candidate.rawBody.includes("PLATFORM_ACCOUNT_ALREADY_BOUND") ||
        candidate.rawBody.includes("PLATFORM_BINDING_CHANGED") ||
        candidate.rawBody.includes("PLATFORM_INCIDENT_HOLD") ||
        candidate.rawBody.includes("PLATFORM_DRIVER_ON_LEAVE") ||
        candidate.rawBody.includes("PLATFORM_DRIVER_INELIGIBLE") ||
        candidate.rawBody.includes("PLATFORM_REAUTH_REQUIRED") ||
        candidate.rawBody.includes("PLATFORM_DRIVER_BUSY"))
    ) {
      return true;
    }
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  return /\b409\b|PLATFORM_ACCOUNT_NOT_BOUND|PLATFORM_ACCOUNT_ALREADY_BOUND|PLATFORM_BINDING_CHANGED|PLATFORM_INCIDENT_HOLD|PLATFORM_DRIVER_ON_LEAVE|PLATFORM_DRIVER_INELIGIBLE|PLATFORM_REAUTH_REQUIRED|PLATFORM_DRIVER_BUSY/.test(
    message,
  );
}

function extractMutationErrorStatus(error: unknown): number | null {
  if (error && typeof error === "object") {
    const candidate = error as { status?: unknown; statusCode?: unknown };
    if (typeof candidate.statusCode === "number") return candidate.statusCode;
    if (typeof candidate.status === "number") return candidate.status;
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const match = /\bAPI error (\d{3})\b/.exec(message);
  return match ? Number.parseInt(match[1], 10) : null;
}

function isDefinitePreWriteRejection(error: unknown): boolean {
  if (isBindingConflictError(error)) {
    return false;
  }
  const status = extractMutationErrorStatus(error);
  // Explicit 4xx rejections (except 408 Request Timeout and 409 Conflict)
  // mean the backend definitively rejected the request without mutating
  // binding state or signaling local state drift.
  return (
    status !== null &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 409
  );
}

function getOptionalFocusEffect(): (effect: () => void | (() => void)) => void {
  try {
    const candidate = (ExpoRouter as Record<string, unknown>)["useFocusEffect"];
    return typeof candidate === "function"
      ? (candidate as (effect: () => void | (() => void)) => void)
      : () => {};
  } catch {
    return () => {};
  }
}

const useOptionalFocusEffect = getOptionalFocusEffect();

function useOptionalLocalSearchParams(): {
  platformCode?: string | string[];
  action?: string | string[];
} {
  try {
    const candidate = (ExpoRouter as Record<string, unknown>)[
      "useLocalSearchParams"
    ];
    if (typeof candidate === "function") {
      return (
        (
          candidate as () => {
            platformCode?: string | string[];
            action?: string | string[];
          }
        )() ?? {}
      );
    }
  } catch {
    // Tests that mock expo-router without useLocalSearchParams fall back cleanly.
  }
  return {};
}

function getDataSourceLabel(source: string): string | null {
  switch (source) {
    case "live":
      return driverMessage("m0709");
    case "cache":
      return driverMessage("m0729");
    case "sandbox":
      return driverMessage("m1284");
    case "static":
      return driverMessage("m1619");
    default:
      return null;
  }
}

type EnrichedPresence = {
  record: PlatformPresenceViewRecord;
  adapterStatus?: PlatformPresenceAdapterStatusRecord;
  displayName: string;
  forwarded: boolean;
  canReceive: boolean;
  blockingReasons: string[];
  reauthUrl: string | null;
  attention: boolean;
  statusTone: "success" | "warn" | "danger" | "info" | "neutral";
  statusLabel: string;
};

function toErrorMessage(error: unknown): string {
  return formatDriverError(
    error,
    getDriverStringResources(getDriverLocale()).driverStrings.common
      .requestFailed,
  );
}

function isPermissionDeniedError(error: string | null): boolean {
  if (!error) {
    return false;
  }
  return /403|401|permission|denied|forbidden|unauthorized|權限|拒絕/i.test(
    error,
  );
}

function formatCompactDateTime(value: string | null | undefined): string {
  if (!value) {
    return driverMessage("m0851");
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return value;
  }

  return formatDriverDate(parsed, {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatTokenExpiry(value: string | null | undefined): string {
  if (!value) {
    return "—";
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return value;
  }

  const remainingMs = parsed.getTime() - Date.now();
  if (remainingMs <= 0) {
    return driverMessage("m0183");
  }

  const remainingMinutes = Math.max(1, Math.floor(remainingMs / 60_000));
  if (remainingMinutes < 60) {
    return driverMessage("m0026", [remainingMinutes]);
  }

  const remainingHours = Math.floor(remainingMinutes / 60);
  if (remainingHours < 24) {
    return driverMessage("m0022", [remainingHours]);
  }

  return driverMessage("m0027", [Math.floor(remainingHours / 24)]);
}

function isOwnedPlatform(record: PlatformPresenceRecord): boolean {
  const normalizedCode = String(record.platformCode).toLowerCase();
  const displayName =
    PLATFORM_CODE_REGISTRY[record.platformCode]?.displayName.toLowerCase() ??
    "";

  return (
    normalizedCode === "drts" ||
    normalizedCode === "owned" ||
    normalizedCode.startsWith("drts-") ||
    displayName.includes("drts")
  );
}

function getPlatformDisplayName(record: PlatformPresenceRecord): string {
  if (isOwnedPlatform(record)) {
    return getDriverStringResources(getDriverLocale()).driverStrings
      .platformPresence.managedByDrts;
  }
  return (
    PLATFORM_CODE_REGISTRY[record.platformCode]?.displayName ??
    record.platformCode
  );
}

function filterVisiblePresences(
  records: PlatformPresenceRecord[],
): PlatformPresenceRecord[] {
  return records.filter(
    (record) =>
      isRealPlatformPresence(record) ||
      (record.bindingState === "not_bound" &&
        getRecordAction(record as PlatformPresenceViewRecord, "bind") !== null),
  );
}

function mergeVisiblePresences(
  summary: PlatformPresenceViewSummary,
): PlatformPresenceRecord[] {
  const byCode = new Map<PlatformCode, PlatformPresenceRecord>();
  for (const record of summary.bindablePlatforms ?? []) {
    byCode.set(record.platformCode, record);
  }
  for (const record of summary.presences ?? []) {
    byCode.set(record.platformCode, record);
  }
  return filterVisiblePresences(Array.from(byCode.values()));
}

function canAcceptOrders(
  record: PlatformPresenceViewRecord,
  adapterStatus?: PlatformPresenceAdapterStatusRecord,
): boolean {
  if (
    record.bindingState === "not_bound" ||
    record.bindingState === "bound_offline" ||
    record.bindingState === "incident_hold" ||
    record.bindingState === "suspended" ||
    record.bindingState === "reauth_required" ||
    record.bindingState === "degraded"
  ) {
    return false;
  }
  return canReceiveOrders(record, adapterStatus);
}

function getStatusLabel(item: EnrichedPresence): string {
  if (
    item.record.bindingState === "not_bound" &&
    item.record.status !== "busy"
  ) {
    return driverMessage("m2028");
  }
  if (item.record.bindingState === "incident_hold") {
    return driverMessage("m2032");
  }
  if (item.record.bindingState === "suspended") {
    return driverMessage("m2031");
  }
  if (
    item.record.bindingState === "reauth_required" ||
    item.record.reauthRequired
  ) {
    return driverMessage("m1513");
  }
  if (item.record.bindingState === "degraded") {
    return item.adapterStatus?.status === "down"
      ? driverMessage("m0584")
      : driverMessage("m0586");
  }
  if (item.adapterStatus?.status === "down") {
    return driverMessage("m0584");
  }
  if (item.adapterStatus?.status === "degraded") {
    return driverMessage("m0586");
  }
  if (item.record.eligibility === "ineligible") {
    return driverMessage("m1437");
  }
  if (item.record.eligibility === "pending") {
    return driverMessage("m1444");
  }
  if (item.canReceive) {
    return driverMessage("m0260");
  }
  if (item.record.status === "busy") {
    return driverMessage("m1789");
  }
  if (item.record.status === "online") {
    return driverMessage("m0118");
  }
  return driverMessage("m1640");
}

function getStatusTone(item: EnrichedPresence): EnrichedPresence["statusTone"] {
  if (
    item.record.bindingState === "not_bound" &&
    item.record.status !== "busy"
  ) {
    return "neutral";
  }
  if (
    item.record.bindingState === "incident_hold" ||
    item.record.bindingState === "reauth_required" ||
    item.record.reauthRequired ||
    item.adapterStatus?.status === "down"
  ) {
    return "danger";
  }
  if (
    item.record.bindingState === "suspended" ||
    item.record.bindingState === "degraded" ||
    item.record.eligibility !== "eligible" ||
    item.adapterStatus?.status === "degraded" ||
    item.blockingReasons.length > 0
  ) {
    return "warn";
  }
  if (item.canReceive) {
    return "success";
  }
  if (item.record.status === "online") {
    return "info";
  }
  return "neutral";
}

function toneColor(tone: EnrichedPresence["statusTone"]): string {
  switch (tone) {
    case "success":
      return THEME.success;
    case "warn":
      return THEME.warn;
    case "danger":
      return THEME.danger;
    case "info":
      return THEME.info;
    default:
      return THEME.textMuted;
  }
}

function matchesFilter(
  item: EnrichedPresence,
  filter: PresenceFilter,
): boolean {
  switch (filter) {
    case "attention":
      return item.attention;
    case "ready":
      return item.canReceive;
    case "reauth":
      return (
        !(
          item.record.bindingState === "not_bound" &&
          item.record.status !== "busy"
        ) &&
        (item.record.bindingState === "reauth_required" ||
          item.record.reauthRequired)
      );
    default:
      return true;
  }
}

function emptyStateCopy(
  reason: EmptyReason,
  dispatchSuppressed = false,
): {
  title: string;
  body: string;
  tone: "info" | "warn" | "danger";
} {
  const { driverStrings } = getDriverStringResources(getDriverLocale());
  switch (reason) {
    case "not_provisioned":
      // There is no way to bind a platform in the app.
      return {
        title: driverMessage("m1790"),
        body: dispatchSuppressed
          ? driverMessage("m1891")
          : driverStrings.platformPresence.noInAppBinding,
        tone: "info",
      };
    case "fetch_failed":
      return {
        title: driverMessage("m0362"),
        body: driverMessage("m0512"),
        tone: "danger",
      };
    case "permission_denied":
      return {
        title: driverMessage("m0483"),
        body: driverMessage("m0660"),
        tone: "danger",
      };
    case "external_unavailable":
      return {
        title: driverMessage("m0289"),
        body: driverMessage("m1791"),
        tone: "warn",
      };
    case "driver_not_eligible":
      return {
        title: driverMessage("m0453"),
        body: driverMessage("m0747"),
        tone: "warn",
      };
    case "filtered_empty":
      return {
        title: driverMessage("m1229"),
        body: driverMessage("m1792"),
        tone: "info",
      };
    case "no_data":
    default:
      return {
        title: driverMessage("m0478"),
        body: driverMessage("m1425"),
        tone: "info",
      };
  }
}

function PresenceFilterTabs({
  activeFilter,
  onChange,
}: {
  activeFilter: PresenceFilter;
  onChange: (next: PresenceFilter) => void;
}) {
  useDriverLocale();
  const tabs: Array<{ key: PresenceFilter; label: string }> = [
    { key: "all", label: driverMessage("m0575") },
    { key: "attention", label: driverMessage("m1517") },
    { key: "ready", label: driverMessage("m0260") },
    { key: "reauth", label: driverMessage("m1018") },
  ];

  return (
    <View style={styles.filterRow}>
      {tabs.map((tab) => {
        const selected = tab.key === activeFilter;
        return (
          <Pressable
            key={tab.key}
            accessibilityRole="button"
            onPress={() => onChange(tab.key)}
            style={[
              styles.filterChip,
              {
                backgroundColor: selected ? THEME.accentBg : THEME.surfaceLo,
                borderColor: selected ? THEME.accentBorder : THEME.border,
              },
            ]}
          >
            <Text
              style={[
                styles.filterChipText,
                { color: selected ? THEME.accentHi : THEME.textMuted },
              ]}
            >
              {tab.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function PlatformCard({
  item,
  onReauth,
  onBind,
  onUnbind,
  onGoOnline,
  onGoOffline,
  pendingConfirmation,
  confirmReason,
  confirmValidationError,
  onChangeConfirmReason,
  onCancelConfirm,
  onSubmitConfirm,
  pending,
  disabled = false,
  isOffline = false,
}: {
  item: EnrichedPresence;
  onReauth: (item: EnrichedPresence) => void;
  onBind: (item: EnrichedPresence) => void;
  onUnbind: (item: EnrichedPresence, requiresReason: boolean) => void;
  onGoOnline: (item: EnrichedPresence) => void;
  onGoOffline: (item: EnrichedPresence) => void;
  pendingConfirmation: PendingConfirmationState | null;
  confirmReason: string;
  confirmValidationError: string | null;
  onChangeConfirmReason: (value: string) => void;
  onCancelConfirm: () => void;
  onSubmitConfirm: () => void;
  pending: boolean;
  disabled?: boolean;
  isOffline?: boolean;
}) {
  useDriverLocale();
  const { driverStrings } = useDriverStringResources();
  const lastSync = formatCompactDateTime(
    item.adapterStatus?.lastSyncAt ??
      item.record.lastOnlineAt ??
      item.record.lastOfflineAt ??
      item.record.updatedAt,
  );
  const isNotBound =
    item.record.bindingState === "not_bound" && item.record.status !== "busy";
  const maskedAccount = isNotBound ? null : formatMaskedAccountId(item.record);
  const goOnlineAction = isNotBound
    ? null
    : getRecordAction(item.record, "go_online");
  const goOfflineAction = isNotBound
    ? null
    : getRecordAction(item.record, "go_offline");
  const bindAction = isNotBound ? getRecordAction(item.record, "bind") : null;
  const unbindAction = isNotBound
    ? null
    : getRecordAction(item.record, "unbind");
  const disabledReasons = Array.from(
    new Set(
      [goOnlineAction, goOfflineAction, bindAction, unbindAction]
        .filter((action): action is ResourceActionDescriptor =>
          Boolean(action && !action.enabled),
        )
        .map((action) =>
          getDisabledActionReason(action.disabledReasonCode, action.action),
        ),
    ),
  );
  const hasAnyAction = Boolean(
    goOnlineAction || goOfflineAction || bindAction || unbindAction,
  );
  const confirmingThisCard =
    pendingConfirmation?.platformCode === item.record.platformCode;
  const confirmActionDescriptor =
    confirmingThisCard && pendingConfirmation
      ? getRecordAction(item.record, pendingConfirmation.action)
      : null;
  const confirmActionAllowed = Boolean(
    confirmActionDescriptor && confirmActionDescriptor.enabled && !disabled,
  );

  return (
    <Card
      theme={THEME}
      padding={14}
      style={[
        styles.platformCard,
        {
          borderColor:
            item.statusTone === "danger"
              ? THEME.dangerBorder
              : item.statusTone === "warn"
                ? THEME.warnBorder
                : THEME.border,
        },
      ]}
    >
      <View style={styles.platformHeader}>
        <View style={styles.platformIdentity}>
          <View
            style={[
              styles.platformMark,
              {
                backgroundColor: item.forwarded ? THEME.warnBg : THEME.accentBg,
              },
            ]}
          >
            <Text
              style={[
                styles.platformMarkText,
                { color: item.forwarded ? THEME.warn : THEME.accentHi },
              ]}
            >
              {item.displayName.slice(0, 1)}
            </Text>
          </View>
          <View style={styles.platformNameBlock}>
            <View style={styles.platformNameRow}>
              <Text style={[styles.platformName, { color: THEME.text }]}>
                {item.displayName}
              </Text>
              {/* A fleet row's name already says 車隊派單. */}
              {item.forwarded ? (
                <Pill theme={THEME} tone="warn">
                  {driverStrings.platformPresence.external}
                </Pill>
              ) : null}
              <Pill theme={THEME} tone={item.statusTone} dot>
                {item.statusLabel}
              </Pill>
            </View>
            <Text style={[styles.platformSubline, { color: THEME.textMuted }]}>
              {driverMessage("m1264", [lastSync])}
            </Text>
          </View>
        </View>
      </View>

      <View style={styles.cardSection}>
        <DL
          theme={THEME}
          cols={2}
          items={[
            {
              label: driverMessage("m1174"),
              value: isNotBound
                ? driverMessage("m2028")
                : item.canReceive
                  ? driverMessage("m0247")
                  : driverMessage("m1535"),
            },
            {
              label: driverMessage("m1793"),
              value: isNotBound
                ? "—"
                : formatTokenExpiry(item.record.tokenExpiresAt),
            },
            {
              label: driverMessage("m1433"),
              value: isNotBound
                ? driverMessage("m2028")
                : item.record.bindingState === "incident_hold"
                  ? driverMessage("m2032")
                  : item.record.eligibility === "eligible"
                    ? driverMessage("m1211")
                    : getEligibilityLabel(item.record.eligibility),
            },
            {
              label: driverMessage("m2048"),
              value: maskedAccount ?? "—",
            },
          ]}
        />
      </View>

      {item.blockingReasons.length > 0 ? (
        <View
          style={[
            styles.reasonPanel,
            {
              backgroundColor:
                item.statusTone === "danger" ? THEME.dangerBg : THEME.warnBg,
              borderColor:
                item.statusTone === "danger"
                  ? THEME.dangerBorder
                  : THEME.warnBorder,
            },
          ]}
        >
          <Text
            style={[styles.reasonTitle, { color: toneColor(item.statusTone) }]}
          >
            {driverMessage("m1003")}
          </Text>
          <View style={styles.reasonList}>
            {item.blockingReasons.map((reason) => (
              <Text
                key={reason}
                style={[styles.reasonItem, { color: THEME.text }]}
              >
                • {reason}
              </Text>
            ))}
          </View>
        </View>
      ) : null}

      {!isNotBound &&
      (item.record.bindingState === "reauth_required" ||
        item.record.reauthRequired) ? (
        item.reauthUrl ? (
          <View style={styles.platformActions}>
            <Btn
              theme={THEME}
              variant="primary"
              size="sm"
              onPress={() => onReauth(item)}
            >
              {driverMessage("m1794", [item.displayName])}
            </Btn>
          </View>
        ) : (
          <Text style={[styles.reauthNote, { color: THEME.textMuted }]}>
            {reauthUnavailableMessage(item.displayName)}
          </Text>
        )
      ) : null}

      {disabledReasons.map((reason) => (
        <Text
          key={reason}
          style={[styles.reauthNote, { color: THEME.textMuted }]}
        >
          {reason}
        </Text>
      ))}

      {hasAnyAction ? (
        <View style={styles.platformActions}>
          {goOnlineAction ? (
            <Btn
              theme={THEME}
              variant="primary"
              size="sm"
              disabled={
                !goOnlineAction.enabled || pending || disabled || isOffline
              }
              onPress={() => onGoOnline(item)}
            >
              {pending ? driverMessage("m2025") : driverMessage("m0089")}
            </Btn>
          ) : null}
          {goOfflineAction ? (
            <Btn
              theme={THEME}
              variant="secondary"
              size="sm"
              disabled={
                !goOfflineAction.enabled || pending || disabled || isOffline
              }
              onPress={() => onGoOffline(item)}
            >
              {pending ? driverMessage("m2025") : driverMessage("m0102")}
            </Btn>
          ) : null}
          {bindAction ? (
            <Btn
              theme={THEME}
              variant="primary"
              size="sm"
              disabled={!bindAction.enabled || pending || disabled || isOffline}
              onPress={() => onBind(item)}
            >
              {pending ? driverMessage("m2025") : driverMessage("m2023")}
            </Btn>
          ) : null}
          {unbindAction ? (
            <Btn
              theme={THEME}
              variant="secondary"
              size="sm"
              disabled={
                !unbindAction.enabled || pending || disabled || isOffline
              }
              onPress={() =>
                onUnbind(item, unbindAction.requiresReason ?? true)
              }
            >
              {pending ? driverMessage("m2025") : driverMessage("m2024")}
            </Btn>
          ) : null}
        </View>
      ) : null}

      {confirmingThisCard && pendingConfirmation && confirmActionAllowed ? (
        <View
          style={[
            styles.confirmPanel,
            {
              borderColor: THEME.border,
              backgroundColor: THEME.surfaceLo,
            },
          ]}
        >
          <Text style={[styles.confirmTitle, { color: THEME.text }]}>
            {pendingConfirmation.action === "bind"
              ? driverMessage("m2050")
              : pendingConfirmation.action === "unbind"
                ? driverMessage("m2053")
                : pendingConfirmation.action === "go_online"
                  ? driverMessage("m2058")
                  : driverMessage("m2060")}
          </Text>
          <Text style={[styles.confirmBody, { color: THEME.textMuted }]}>
            {pendingConfirmation.action === "bind"
              ? driverMessage("m2051", [pendingConfirmation.displayName])
              : pendingConfirmation.action === "unbind"
                ? driverMessage("m2054", [
                    pendingConfirmation.displayName,
                    pendingConfirmation.maskedAccountId ?? "—",
                  ])
                : pendingConfirmation.action === "go_online"
                  ? driverMessage("m2059", [
                      pendingConfirmation.displayName,
                      pendingConfirmation.maskedAccountId ?? "—",
                    ])
                  : driverMessage("m2061", [
                      pendingConfirmation.displayName,
                      pendingConfirmation.maskedAccountId ?? "—",
                    ])}
          </Text>
          {pendingConfirmation.action === "unbind" ? (
            <View style={styles.confirmReasonField}>
              <Text style={[styles.confirmReasonLabel, { color: THEME.text }]}>
                {driverMessage("m2055")}
              </Text>
              <TextInput
                accessibilityLabel={driverMessage("m2055")}
                placeholder={driverMessage("m2056")}
                value={confirmReason}
                onChangeText={onChangeConfirmReason}
                editable={!pending}
                style={[
                  styles.confirmReasonInput,
                  {
                    borderColor: THEME.border,
                    color: THEME.text,
                  },
                ]}
              />
            </View>
          ) : null}
          {confirmValidationError ? (
            <Text style={[styles.confirmErrorText, { color: THEME.danger }]}>
              {confirmValidationError}
            </Text>
          ) : null}
          <View style={styles.confirmActions}>
            <Btn
              theme={THEME}
              variant="secondary"
              size="sm"
              disabled={pending}
              onPress={onCancelConfirm}
            >
              {driverMessage("m0839")}
            </Btn>
            <Btn
              theme={THEME}
              variant="primary"
              size="sm"
              disabled={pending || disabled || isOffline || !confirmActionAllowed}
              onPress={onSubmitConfirm}
            >
              {pendingConfirmation.action === "bind"
                ? driverMessage("m2052")
                : pendingConfirmation.action === "unbind"
                  ? driverMessage("m2053")
                  : pendingConfirmation.action === "go_online"
                    ? driverMessage("m2058")
                    : driverMessage("m2060")}
            </Btn>
          </View>
        </View>
      ) : null}
    </Card>
  );
}

function reauthUnavailableMessage(displayName: string): string {
  return driverMessage("m1795", [displayName]);
}

export default function PlatformPresenceScreen() {
  const locale = useDriverLocale();
  const { driverStrings } = useDriverStringResources();
  const [summary, setSummary] = useState<PlatformPresenceViewSummary | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | (() => string) | null>(null);
  const [filter, setFilter] = useState<PresenceFilter>("all");
  const [lastLoadedAt, setLastLoadedAt] = useState<string | null>(null);
  const [pendingPlatformCode, setPendingPlatformCode] =
    useState<PlatformCode | null>(null);
  const [stalePlatformCode, setStalePlatformCode] =
    useState<PlatformCode | null>(null);
  const stalePlatformCodeRef = useRef<PlatformCode | null>(null);
  const [actionError, setActionError] = useState<string | (() => string) | null>(
    null,
  );
  const [actionReceipt, setActionReceipt] = useState<ActionReceipt | null>(
    null,
  );
  const [networkOnline, setNetworkOnline] = useState<boolean>(
    readNavigatorOnline,
  );
  const [pendingConfirmation, setPendingConfirmation] =
    useState<PendingConfirmationState | null>(null);
  const [confirmReason, setConfirmReason] = useState("");
  const [confirmValidationError, setConfirmValidationError] = useState<
    string | (() => string) | null
  >(null);
  const pendingConfirmationRef = useRef<PendingConfirmationState | null>(null);
  pendingConfirmationRef.current = pendingConfirmation;
  const latestPresencesRef = useRef<PlatformPresenceRecord[]>([]);
  latestPresencesRef.current = summary?.presences ?? [];
  const mountedRef = useRef(true);
  const requestEpochRef = useRef(0);
  const sessionEpochRef = useRef(0);
  const mutationSeqRef = useRef(0);
  const getSeqRef = useRef(0);
  const activeGetRef = useRef<{ getToken: number; requestId: number } | null>(
    null,
  );
  const hasActiveValidGet = () =>
    activeGetRef.current !== null &&
    activeGetRef.current.requestId === requestEpochRef.current;
  const pendingInvalidatedGetRef = useRef(false);
  const mountTickRef = useRef(false);
  const manualRefreshRef = useRef(0);
  const instanceIdRef = useRef<number | null>(null);
  if (instanceIdRef.current === null) {
    instanceIdRef.current = allocateSyncInstanceId();
  }
  const currentDriverIdRef = useRef<string | null>(null);
  const lastAppliedSyncSeqRef = useRef(0);
  const lastAdoptedUncertainTokenRef = useRef(0);
  const mutatingRef = useRef(false);
  const activeMutationTokenRef = useRef<number | null>(null);
  const pendingMutationCleanupsRef = useRef<Set<() => void>>(new Set());
  const pendingOutcomeCheckRef = useRef<{
    platformCode: PlatformCode;
    expectedBound: boolean;
    expectedStatus?: "online" | "offline";
    preserveActionError?: boolean;
    remainingChecks: number;
    expiresAt: number;
    mutationToken?: number;
  } | null>(null);

  const isProvisioned = isDriverIdentityProvisioned();

  const updateStalePlatformCode = (next: PlatformCode | null) => {
    stalePlatformCodeRef.current = next;
    setStalePlatformCode(next);
    if (
      next !== null &&
      pendingConfirmationRef.current?.platformCode === next
    ) {
      pendingConfirmationRef.current = null;
      setPendingConfirmation(null);
      setConfirmReason("");
      setConfirmValidationError(null);
    }
  };

  const isPlatformPendingVerification = (platformCode: PlatformCode) =>
    stalePlatformCodeRef.current === platformCode ||
    pendingOutcomeCheckRef.current?.platformCode === platformCode ||
    hasPlatformPresenceUncertainOutcome(
      currentDriverIdRef.current,
      platformCode,
    );

  const reconcileConfirmationForRecord = (
    updated: PlatformPresenceRecord | undefined,
  ) => {
    const open = pendingConfirmationRef.current;
    if (!open || !updated || updated.platformCode !== open.platformCode) {
      return;
    }
    if (isPlatformPendingVerification(open.platformCode)) {
      pendingConfirmationRef.current = null;
      setPendingConfirmation(null);
      setConfirmReason("");
      setConfirmValidationError(null);
      return;
    }
    const nextAccountId = updated.accountId?.trim() || null;
    const nextEpoch = updated.bindingEpoch ?? null;
    const liveAction = getRecordAction(
      updated as PlatformPresenceViewRecord,
      open.action,
    );
    const actionAvailable = Boolean(liveAction && liveAction.enabled);
    if (open.action === "bind") {
      if (nextAccountId !== null || !actionAvailable) {
        pendingConfirmationRef.current = null;
        setPendingConfirmation(null);
        setConfirmReason("");
        setConfirmValidationError(null);
      }
      return;
    }
    if (
      open.action === "unbind" ||
      open.action === "go_online" ||
      open.action === "go_offline"
    ) {
      const bindingChanged =
        nextAccountId !== open.expectedAccountId ||
        (open.expectedBindingEpoch !== undefined &&
          nextEpoch !== open.expectedBindingEpoch);
      const statusInvalid =
        (open.action === "go_online" && updated.status !== "offline") ||
        (open.action === "go_offline" && updated.status !== "online");
      if (bindingChanged || statusInvalid || !actionAvailable) {
        pendingConfirmationRef.current = null;
        setPendingConfirmation(null);
        setConfirmReason("");
        setConfirmValidationError(null);
        if (
          bindingChanged &&
          nextAccountId !== open.expectedAccountId &&
          nextAccountId !== null
        ) {
          setActionError(() => () => driverMessage("m2064"));
        }
      }
    }
  };

  const loadPresence = async ({
    silent = false,
  }: { silent?: boolean } = {}) => {
    const requestSessionEpoch = sessionEpochRef.current;
    const requestId = ++requestEpochRef.current;
    const getToken = ++getSeqRef.current;
    activeGetRef.current = { getToken, requestId };
    pendingInvalidatedGetRef.current = false;
    if (!isDriverIdentityProvisioned()) {
      if (
        mountedRef.current &&
        requestSessionEpoch === sessionEpochRef.current &&
        activeGetRef.current?.getToken === getToken
      ) {
        activeGetRef.current = null;
      }
      if (
        !mountedRef.current ||
        requestId !== requestEpochRef.current ||
        requestSessionEpoch !== sessionEpochRef.current
      ) {
        return;
      }
      currentDriverIdRef.current = null;
      latestPresencesRef.current = [];
      pendingConfirmationRef.current = null;
      setSummary(null);
      setPendingConfirmation(null);
      setLoading(false);
      return;
    }

    const client = getDriverClient();

    try {
      const nextSummary =
        (await client.getPlatformPresence()) as PlatformPresenceViewSummary;
      if (
        !mountedRef.current ||
        requestId !== requestEpochRef.current ||
        requestSessionEpoch !== sessionEpochRef.current
      ) {
        return;
      }
      const resolvedDriverId =
        nextSummary.driverId ??
        nextSummary.presences?.[0]?.driverId ??
        nextSummary.bindablePlatforms?.[0]?.driverId ??
        currentDriverIdRef.current;
      currentDriverIdRef.current = resolvedDriverId;
      const mergedRecords = mergeVisiblePresences(nextSummary);
      latestPresencesRef.current = mergedRecords;
      setSummary({
        ...nextSummary,
        // Unbound leftovers from the old in-app bind form are not bindings,
        // but a backend-synthesized `not_bound` row for a bindable platform
        // is kept so the driver can still be offered the bind action.
        presences: mergedRecords,
        refreshTier: nextSummary.refreshTier ?? "medium",
      });
      setError(null);
      setLastLoadedAt(new Date().toISOString());
      if (pendingConfirmationRef.current) {
        const matchedOpen = mergedRecords.find(
          (entry) =>
            entry.platformCode === pendingConfirmationRef.current!.platformCode,
        );
        if (matchedOpen) {
          reconcileConfirmationForRecord(matchedOpen);
        } else {
          pendingConfirmationRef.current = null;
          setPendingConfirmation(null);
          setConfirmReason("");
          setConfirmValidationError(null);
        }
      }
      if (resolvedDriverId) {
        const busUncertain =
          getPlatformPresenceUncertainOutcome(resolvedDriverId);
        if (
          busUncertain &&
          busUncertain.mutationToken > lastAdoptedUncertainTokenRef.current &&
          (!pendingOutcomeCheckRef.current ||
            (pendingOutcomeCheckRef.current.mutationToken ?? 0) <
              busUncertain.mutationToken)
        ) {
          lastAdoptedUncertainTokenRef.current = busUncertain.mutationToken;
          pendingOutcomeCheckRef.current = {
            platformCode: busUncertain.platformCode,
            expectedBound: busUncertain.expectedBound,
            expectedStatus: busUncertain.expectedStatus,
            preserveActionError: busUncertain.preserveActionError,
            remainingChecks: busUncertain.remainingChecks,
            expiresAt: busUncertain.expiresAt,
            mutationToken: busUncertain.mutationToken,
          };
        }
      }
      let keepStale = false;
      if (pendingOutcomeCheckRef.current) {
        const check = pendingOutcomeCheckRef.current;
        const matched = mergedRecords.find(
          (entry) => entry.platformCode === check.platformCode,
        );
        const isNowBound = Boolean(matched?.accountId?.trim());
        const matchesExpected = check.expectedStatus
          ? isNowBound === check.expectedBound &&
            matched?.status === check.expectedStatus
          : isNowBound === check.expectedBound;
        if (matchesExpected) {
          pendingOutcomeCheckRef.current = null;
          if (!check.preserveActionError) {
            setActionError(null);
          }
          clearPlatformPresenceUncertainOutcome(
            resolvedDriverId,
            check.platformCode,
            check.mutationToken,
          );
          if (
            resolvedDriverId &&
            (check.mutationToken === undefined ||
              !isPlatformPresenceMutationStale(
                resolvedDriverId,
                check.platformCode,
                check.mutationToken,
              ))
          ) {
            if (check.mutationToken !== undefined) {
              recordPlatformPresenceMutationCompleted(
                resolvedDriverId,
                check.platformCode,
                check.mutationToken,
              );
            }
            lastAppliedSyncSeqRef.current = publishPlatformPresenceSync({
              type: "mutation_settled",
              driverId: resolvedDriverId,
              platformCode: check.platformCode,
              updated: matched,
              preserveActionError: check.preserveActionError,
              sourceId: instanceIdRef.current!,
              mutationToken: check.mutationToken,
            });
          }
        } else {
          const nextRemaining = check.remainingChecks - 1;
          if (nextRemaining > 0 && Date.now() < check.expiresAt) {
            pendingOutcomeCheckRef.current = {
              ...check,
              remainingChecks: nextRemaining,
            };
            keepStale = true;
            updateStalePlatformCode(check.platformCode);
          } else {
            pendingOutcomeCheckRef.current = null;
            clearPlatformPresenceUncertainOutcome(
              resolvedDriverId,
              check.platformCode,
              check.mutationToken,
            );
          }
        }
      }
      if (!keepStale) {
        updateStalePlatformCode(null);
      }
    } catch (loadError) {
      if (
        !mountedRef.current ||
        requestId !== requestEpochRef.current ||
        requestSessionEpoch !== sessionEpochRef.current
      ) {
        return;
      }
      setError(() => () =>
        driverMessage("m0355", [toErrorMessage(loadError)]),
      );
      if (!silent) {
        latestPresencesRef.current = [];
        pendingConfirmationRef.current = null;
        setSummary(null);
        setPendingConfirmation(null);
      }
    } finally {
      if (
        mountedRef.current &&
        requestSessionEpoch === sessionEpochRef.current &&
        activeGetRef.current?.getToken === getToken
      ) {
        activeGetRef.current = null;
        setLoading(false);
      }
    }
  };

  const loadPresenceRef = useRef(loadPresence);
  loadPresenceRef.current = loadPresence;
  const reconcileRef = useRef<
    (updated: PlatformPresenceRecord | undefined, platformCode: PlatformCode) => void
  >(() => {});

  useEffect(() => {
    mountedRef.current = true;
    const unregister = registerProtectedCacheClearHandler(() => {
      ++sessionEpochRef.current;
      ++requestEpochRef.current;
      ++mutationSeqRef.current;
      ++manualRefreshRef.current;
      mutatingRef.current = false;
      activeMutationTokenRef.current = null;
      pendingOutcomeCheckRef.current = null;
      for (const cleanup of [...pendingMutationCleanupsRef.current]) {
        cleanup();
      }
      activeGetRef.current = null;
      pendingInvalidatedGetRef.current = false;
      mountTickRef.current = false;
      currentDriverIdRef.current = null;
      lastAdoptedUncertainTokenRef.current = 0;
      lastAppliedSyncSeqRef.current = getPlatformPresenceSyncBus().nextSeq;
      clearPlatformPresenceSyncBus();
      latestPresencesRef.current = [];
      pendingConfirmationRef.current = null;
      setSummary(null);
      setPendingPlatformCode(null);
      updateStalePlatformCode(null);
      setPendingConfirmation(null);
      setConfirmReason("");
      setConfirmValidationError(null);
      setActionError(null);
      setError(null);
      setActionReceipt(null);
      setLoading(false);
      setRefreshing(false);
      setLastLoadedAt(null);
    });
    const onOnline = () => setNetworkOnline(true);
    const onOffline = () => setNetworkOnline(false);
    if (
      typeof window !== "undefined" &&
      typeof window.addEventListener === "function"
    ) {
      window.addEventListener("online", onOnline);
      window.addEventListener("offline", onOffline);
    }
    const unsubscribeSync = subscribePlatformPresenceSync((event) => {
      if (!mountedRef.current || event.sourceId === instanceIdRef.current) {
        return;
      }
      if (event.seq <= lastAppliedSyncSeqRef.current) {
        return;
      }
      if (!event.driverId) {
        return;
      }
      const activeDriverId = currentDriverIdRef.current;
      if (event.type === "mutation_started") {
        if (activeDriverId && event.driverId === activeDriverId) {
          lastAppliedSyncSeqRef.current = event.seq;
          if (!mutatingRef.current) {
            if (hasActiveValidGet()) {
              pendingInvalidatedGetRef.current = true;
            }
            ++requestEpochRef.current;
          }
        }
        return;
      }
      if (event.type === "mutation_rejected") {
        if (activeDriverId && event.driverId === activeDriverId) {
          lastAppliedSyncSeqRef.current = event.seq;
          if (
            pendingInvalidatedGetRef.current &&
            !mutatingRef.current &&
            !hasActiveValidGet() &&
            !hasInFlightPlatformPresenceMutation(activeDriverId) &&
            isDriverIdentityProvisioned()
          ) {
            pendingInvalidatedGetRef.current = false;
            void loadPresenceRef.current({ silent: true });
          }
        }
        return;
      }
      if (!activeDriverId) {
        // Initial GET is still in flight (or post-logout before first load):
        // do not apply event.updated because driver identity is not confirmed
        // yet, but invalidate any in-flight GET and re-fetch live truth.
        lastAppliedSyncSeqRef.current = event.seq;
        if (
          !mutatingRef.current &&
          activeGetRef.current !== null &&
          isDriverIdentityProvisioned()
        ) {
          ++requestEpochRef.current;
          void loadPresenceRef.current({ silent: true });
        }
        return;
      }
      if (event.driverId !== activeDriverId) {
        return;
      }
      if (
        mutatingRef.current &&
        activeMutationTokenRef.current !== null &&
        event.mutationToken !== undefined &&
        activeMutationTokenRef.current > event.mutationToken
      ) {
        return;
      }
      lastAppliedSyncSeqRef.current = event.seq;
      if (
        mutatingRef.current &&
        event.mutationToken !== undefined &&
        activeMutationTokenRef.current !== null &&
        event.mutationToken > activeMutationTokenRef.current
      ) {
        mutatingRef.current = false;
        activeMutationTokenRef.current = null;
        setPendingPlatformCode(null);
      }
      ++requestEpochRef.current;
      if (
        !event.preserveActionError &&
        !pendingOutcomeCheckRef.current?.preserveActionError
      ) {
        setActionError(null);
      }
      if (event.type === "sync_uncertain") {
        if (event.mutationToken !== undefined) {
          lastAdoptedUncertainTokenRef.current = Math.max(
            lastAdoptedUncertainTokenRef.current,
            event.mutationToken,
          );
        }
        if (event.platformCode) {
          updateStalePlatformCode(event.platformCode);
          if (typeof event.expectedBound === "boolean") {
            const existing = pendingOutcomeCheckRef.current;
            if (
              !existing ||
              existing.mutationToken === undefined ||
              event.mutationToken === undefined ||
              event.mutationToken >= existing.mutationToken
            ) {
              pendingOutcomeCheckRef.current = {
                platformCode: event.platformCode,
                expectedBound: event.expectedBound,
                expectedStatus: event.expectedStatus,
                preserveActionError: event.preserveActionError,
                remainingChecks:
                  event.remainingChecks ?? UNCERTAIN_OUTCOME_MAX_CHECKS,
                expiresAt:
                  event.expiresAt ?? Date.now() + UNCERTAIN_OUTCOME_WINDOW_MS,
                mutationToken: event.mutationToken,
              };
            }
          }
        }
        void loadPresenceRef.current({ silent: true });
        return;
      }
      if (
        event.platformCode &&
        event.mutationToken !== undefined &&
        isPlatformPresenceMutationStale(
          activeDriverId,
          event.platformCode,
          event.mutationToken,
        )
      ) {
        return;
      }
      if (event.mutationToken !== undefined) {
        lastAdoptedUncertainTokenRef.current = Math.max(
          lastAdoptedUncertainTokenRef.current,
          event.mutationToken,
        );
      }
      pendingOutcomeCheckRef.current = null;
      if (event.updated) {
        reconcileRef.current(event.updated, event.updated.platformCode);
      }
      void loadPresenceRef.current({ silent: true });
    });
    return () => {
      mountedRef.current = false;
      ++sessionEpochRef.current;
      ++requestEpochRef.current;
      ++mutationSeqRef.current;
      activeMutationTokenRef.current = null;
      pendingOutcomeCheckRef.current = null;
      for (const cleanup of [...pendingMutationCleanupsRef.current]) {
        cleanup();
      }
      activeGetRef.current = null;
      pendingInvalidatedGetRef.current = false;
      if (
        typeof window !== "undefined" &&
        typeof window.removeEventListener === "function"
      ) {
        window.removeEventListener("online", onOnline);
        window.removeEventListener("offline", onOffline);
      }
      unsubscribeSync();
      unregister();
    };
  }, []);

  useEffect(() => {
    if (isProvisioned) {
      mountTickRef.current = true;
      void Promise.resolve().then(() => {
        mountTickRef.current = false;
      });
      void loadPresenceRef.current();
      const timer = setInterval(() => {
        if (
          mountedRef.current &&
          !mutatingRef.current &&
          !hasActiveValidGet()
        ) {
          void loadPresenceRef.current({ silent: true });
        }
      }, REFRESH_INTERVAL_MS);
      return () => clearInterval(timer);
    } else {
      currentDriverIdRef.current = null;
      activeGetRef.current = null;
      pendingInvalidatedGetRef.current = false;
      setLoading(false);
    }
  }, [isProvisioned]);

  useOptionalFocusEffect(
    useCallback(() => {
      if (isProvisioned && mountedRef.current && !mountTickRef.current) {
        if (mutatingRef.current) {
          pendingInvalidatedGetRef.current = true;
        } else {
          void loadPresenceRef.current({ silent: true });
        }
      }
    }, [isProvisioned]),
  );

  const onRefresh = async () => {
    const refreshSessionEpoch = sessionEpochRef.current;
    const refreshId = ++manualRefreshRef.current;
    setRefreshing(true);
    try {
      await loadPresence();
    } finally {
      if (
        mountedRef.current &&
        refreshId === manualRefreshRef.current &&
        refreshSessionEpoch === sessionEpochRef.current
      ) {
        setRefreshing(false);
      }
    }
  };

  const enrichedPresences = useMemo<EnrichedPresence[]>(() => {
    if (!summary) {
      return [];
    }

    const adapterMap = new Map<
      PlatformPresenceAdapterStatusRecord["platformCode"],
      PlatformPresenceAdapterStatusRecord
    >(
      (summary.adapterStatuses ?? []).map(
        (entry: PlatformPresenceAdapterStatusRecord) => [
          entry.platformCode,
          entry,
        ],
      ),
    );

    return [...summary.presences]
      .map<EnrichedPresence>((rawRecord) => {
        const record = rawRecord as PlatformPresenceViewRecord;
        const adapterStatus = adapterMap.get(record.platformCode);
        const isNotBound =
          record.bindingState === "not_bound" && record.status !== "busy";
        const isIncidentHold = record.bindingState === "incident_hold";
        const canReceive = canAcceptOrders(record, adapterStatus);
        const blockingReasons = isNotBound
          ? []
          : isIncidentHold
            ? [
                driverMessage("m2032"),
                ...deriveBlockingReasons(record, adapterStatus).filter(
                  (reason) =>
                    reason !== driverMessage("m0453") &&
                    reason !== driverMessage("m2032"),
                ),
              ]
            : deriveBlockingReasons(record, adapterStatus);
        const displayName = getPlatformDisplayName(record);
        const forwarded = !isOwnedPlatform(record);
        const attention = isNotBound
          ? false
          : isIncidentHold ||
            record.bindingState === "suspended" ||
            record.bindingState === "reauth_required" ||
            record.bindingState === "degraded" ||
            record.reauthRequired ||
            record.eligibility !== "eligible" ||
            adapterStatus?.status === "degraded" ||
            adapterStatus?.status === "down" ||
            !canReceive;

        const baseItem = {
          record,
          adapterStatus,
          displayName,
          forwarded,
          canReceive,
          blockingReasons,
          reauthUrl: getPlatformReauthUrl(record),
          attention,
          statusTone: "neutral" as const,
          statusLabel: "",
        };

        const statusLabel = getStatusLabel(baseItem);
        const statusTone = getStatusTone({ ...baseItem, statusLabel });

        return {
          ...baseItem,
          statusLabel,
          statusTone,
        };
      })
      .sort((left, right) => {
        const attentionDelta = Number(right.attention) - Number(left.attention);
        if (attentionDelta !== 0) {
          return attentionDelta;
        }
        const readyDelta = Number(right.canReceive) - Number(left.canReceive);
        if (readyDelta !== 0) {
          return readyDelta;
        }
        return left.displayName.localeCompare(
          right.displayName,
          getDriverLocaleTag(locale),
        );
      });
  }, [summary, locale]);

  const showFilters = enrichedPresences.length >= FILTER_MIN_PLATFORMS;
  // A filter picked while the tabs were shown must not keep hiding
  // platforms once the tabs disappear.
  const activeFilter: PresenceFilter = showFilters ? filter : "all";
  useEffect(() => {
    if (!showFilters) {
      setFilter("all");
    }
  }, [showFilters]);

  const filteredPresences = useMemo(
    () => enrichedPresences.filter((item) => matchesFilter(item, activeFilter)),
    [enrichedPresences, activeFilter],
  );

  const resolvedError = localizeDriverText(error);
  const rawEmptyReason = resolveEmptyReason({
    isProvisioned,
    summary,
    filteredCount: filteredPresences.length,
    permissionDenied: isPermissionDeniedError(resolvedError),
    fetchFailed: Boolean(error),
  });
  // A driver who has never bound anything only has the synthesized
  // `not_bound` catalog row(s) kept by the filter above; resolveEmptyReason
  // does not know those rows are synthetic and reads "every row
  // ineligible" as "not eligible for dispatch" -- showing that banner
  // alongside the bind card is wrong: the driver simply has not bound a
  // platform yet, which is not an eligibility problem. Similarly, an active
  // incident_hold renders its dedicated "事故暫停中" status and panel.
  const realPresences = (summary?.presences ?? []).filter((record) =>
    isRealPlatformPresence(record),
  );
  const hasRealPresence = realPresences.length > 0;
  const allRealIncidentHeld =
    hasRealPresence &&
    realPresences.every((record) => record.bindingState === "incident_hold");
  const emptyReason =
    (!hasRealPresence &&
      (rawEmptyReason === "driver_not_eligible" ||
        rawEmptyReason === "external_unavailable")) ||
    (allRealIncidentHeld && rawEmptyReason === "driver_not_eligible")
      ? null
      : rawEmptyReason;

  const availableCount = enrichedPresences.filter(
    (item) => item.canReceive,
  ).length;
  const attentionCount = enrichedPresences.filter(
    (item) => item.attention,
  ).length;
  const hasPlatforms = enrichedPresences.length > 0;
  const subtitle = hasPlatforms
    ? driverMessage("m0048", [
        enrichedPresences.length,
        availableCount,
        attentionCount,
      ])
    : undefined;
  const dataSource = summary?.refresh?.source ?? "live";
  const refreshLine = [
    driverMessage("m1796", [
      formatCompactDateTime(summary?.refresh?.generatedAt ?? lastLoadedAt),
    ]),
    driverMessage("m0739"),
    dataSource === "live" ? null : getDataSourceLabel(dataSource),
  ]
    .filter(Boolean)
    .join(" · ");
  // Never keep showing platform data the driver is no longer allowed to read.
  const showPlatformList =
    filteredPresences.length > 0 && emptyReason !== "permission_denied";

  const handleReauth = async (item: EnrichedPresence) => {
    if (!item.reauthUrl) {
      return;
    }
    try {
      await Linking.openURL(item.reauthUrl);
    } catch {
      Alert.alert(
        driverMessage("m1797", [item.displayName]),
        reauthUnavailableMessage(item.displayName),
      );
    }
  };

  const reconcilePresenceRecord = (
    updated: PlatformPresenceRecord | undefined,
    platformCode: PlatformCode,
  ) => {
    if (!updated || typeof updated !== "object" || !updated.platformCode) {
      updateStalePlatformCode(platformCode);
      return;
    }
    if (
      updated.driverId &&
      currentDriverIdRef.current &&
      updated.driverId !== currentDriverIdRef.current
    ) {
      return;
    }
    if (updated.driverId) {
      currentDriverIdRef.current = updated.driverId;
    }
    if (updated.actionReceipt) {
      setActionReceipt(updated.actionReceipt);
    }
    const updatePresences = (existing: PlatformPresenceRecord[]) => {
      const index = existing.findIndex(
        (entry) => entry.platformCode === updated.platformCode,
      );
      const nextPresences =
        index === -1
          ? [...existing, updated]
          : existing.map((entry, idx) => (idx === index ? updated : entry));
      return filterVisiblePresences(nextPresences);
    };
    latestPresencesRef.current = updatePresences(latestPresencesRef.current);
    setSummary((prev) => {
      if (!prev) return prev;
      const nextBindable = prev.bindablePlatforms?.map((entry) =>
        entry.platformCode === updated.platformCode ? updated : entry,
      );
      return {
        ...prev,
        presences: updatePresences(prev.presences ?? []),
        ...(nextBindable ? { bindablePlatforms: nextBindable } : {}),
      };
    });
    reconcileConfirmationForRecord(updated);
    pendingOutcomeCheckRef.current = null;
    updateStalePlatformCode(null);
  };
  reconcileRef.current = reconcilePresenceRecord;

  const isDeviceOffline =
    !readNavigatorOnline() ||
    !networkOnline ||
    summary?.refresh?.source === "cache";

  const runPresenceMutation = async (
    platformCode: PlatformCode,
    endpoint:
      | "/api/platform-presence/bind"
      | "/api/platform-presence/unbind"
      | "/api/platform-presence/online"
      | "/api/platform-presence/offline",
    failureMessageKey: "m2026" | "m2027" | "m2062" | "m2063",
    bodyPayload?: {
      expectedAccountId?: string | null;
      expectedBindingEpoch?: string | null;
      reason?: string;
    },
  ) => {
    if (isDeviceOffline) {
      setActionError(() => () => driverMessage("m2065"));
      return;
    }
    const mutationSessionEpoch = sessionEpochRef.current;
    const mutationId = ++mutationSeqRef.current;
    const targetDriverId = currentDriverIdRef.current;
    const { mutationToken, hadOverlap, trackedKey } =
      beginPlatformPresenceMutation(
        targetDriverId,
        platformCode,
        instanceIdRef.current!,
      );
    let ended = false;
    const endMutation = () => {
      if (ended) return;
      ended = true;
      pendingMutationCleanupsRef.current.delete(endMutation);
      endPlatformPresenceMutation(trackedKey);
    };
    pendingMutationCleanupsRef.current.add(endMutation);

    if (hasActiveValidGet()) {
      pendingInvalidatedGetRef.current = true;
    }
    ++requestEpochRef.current;
    mutatingRef.current = true;
    activeMutationTokenRef.current = mutationToken;
    setPendingPlatformCode(platformCode);
    pendingOutcomeCheckRef.current = null;
    setActionError(null);
    let updated: PlatformPresenceRecord | undefined;
    try {
      const client = getDriverClient() as ReturnType<typeof getDriverClient> & {
        setPlatformOnline?: (cmd: {
          platformCode: PlatformCode;
          expectedAccountId?: string | null;
          expectedBindingEpoch?: string | null;
        }) => Promise<PlatformPresenceRecord>;
        setPlatformOffline?: (cmd: {
          platformCode: PlatformCode;
          expectedAccountId?: string | null;
          expectedBindingEpoch?: string | null;
        }) => Promise<PlatformPresenceRecord>;
      };
      if (endpoint === "/api/platform-presence/online") {
        const onlineCmd = {
          platformCode,
          ...(bodyPayload?.expectedAccountId !== undefined
            ? { expectedAccountId: bodyPayload.expectedAccountId }
            : {}),
          ...(bodyPayload?.expectedBindingEpoch !== undefined
            ? { expectedBindingEpoch: bodyPayload.expectedBindingEpoch }
            : {}),
        };
        updated =
          typeof client.setPlatformOnline === "function"
            ? await client.setPlatformOnline(onlineCmd)
            : await client.post<PlatformPresenceRecord>(endpoint, {
                body: onlineCmd,
              });
      } else if (endpoint === "/api/platform-presence/offline") {
        const offlineCmd = {
          platformCode,
          ...(bodyPayload?.expectedAccountId !== undefined
            ? { expectedAccountId: bodyPayload.expectedAccountId }
            : {}),
          ...(bodyPayload?.expectedBindingEpoch !== undefined
            ? { expectedBindingEpoch: bodyPayload.expectedBindingEpoch }
            : {}),
        };
        updated =
          typeof client.setPlatformOffline === "function"
            ? await client.setPlatformOffline(offlineCmd)
            : await client.post<PlatformPresenceRecord>(endpoint, {
                body: offlineCmd,
              });
      } else if (endpoint === "/api/platform-presence/unbind") {
        updated = await client.post<PlatformPresenceRecord>(endpoint, {
          body: {
            platformCode,
            ...(bodyPayload?.expectedAccountId !== undefined
              ? { expectedAccountId: bodyPayload.expectedAccountId }
              : {}),
            ...(bodyPayload?.expectedBindingEpoch !== undefined
              ? { expectedBindingEpoch: bodyPayload.expectedBindingEpoch }
              : {}),
            ...(bodyPayload?.reason !== undefined
              ? { reason: bodyPayload.reason }
              : {}),
          },
        });
      } else {
        updated = await client.post<PlatformPresenceRecord>(endpoint, {
          body: { platformCode },
        });
      }
    } catch (mutationError) {
      endMutation();
      if (
        !mountedRef.current ||
        mutationSessionEpoch !== sessionEpochRef.current
      ) {
        return;
      }
      const isCurrentLocal =
        mutationId === mutationSeqRef.current &&
        activeMutationTokenRef.current === mutationToken;
      if (isCurrentLocal) {
        mutatingRef.current = false;
        activeMutationTokenRef.current = null;
        setPendingPlatformCode(null);
      }
      if (
        isPlatformPresenceMutationStale(
          targetDriverId,
          platformCode,
          mutationToken,
        )
      ) {
        if (!mutatingRef.current && !isDefinitePreWriteRejection(mutationError)) {
          updateStalePlatformCode(platformCode);
          ++requestEpochRef.current;
          lastAppliedSyncSeqRef.current = publishPlatformPresenceSync({
            type: "sync_uncertain",
            driverId: targetDriverId,
            platformCode,
            sourceId: instanceIdRef.current!,
            mutationToken,
          });
          await loadPresence({ silent: true });
        }
        return;
      }
      const bindingChanged = isBindingChangedError(mutationError);
      if (bindingChanged) {
        setPendingConfirmation(null);
        setConfirmReason("");
        setConfirmValidationError(null);
        setActionError(() => () => driverMessage("m2064"));
      } else {
        setActionError(() => () =>
          driverMessage(failureMessageKey, [toErrorMessage(mutationError)]),
        );
      }
      if (!isDefinitePreWriteRejection(mutationError) || hadOverlap) {
        const expectedBound = endpoint !== "/api/platform-presence/unbind";
        const expectedStatus =
          endpoint === "/api/platform-presence/online"
            ? ("online" as const)
            : endpoint === "/api/platform-presence/offline"
              ? ("offline" as const)
              : undefined;
        const conflictNoOverlap =
          isBindingConflictError(mutationError) && !hadOverlap;
        const preserveActionError = bindingChanged;
        const remainingChecks = conflictNoOverlap
          ? 1
          : UNCERTAIN_OUTCOME_MAX_CHECKS;
        const expiresAt = Date.now() + UNCERTAIN_OUTCOME_WINDOW_MS;
        lastAdoptedUncertainTokenRef.current = Math.max(
          lastAdoptedUncertainTokenRef.current,
          mutationToken,
        );
        pendingOutcomeCheckRef.current = {
          platformCode,
          expectedBound,
          expectedStatus,
          preserveActionError,
          remainingChecks,
          expiresAt,
          mutationToken,
        };
        if (targetDriverId) {
          recordPlatformPresenceUncertainOutcome({
            driverId: targetDriverId,
            platformCode,
            expectedBound,
            expectedStatus,
            preserveActionError,
            remainingChecks,
            expiresAt,
            mutationToken,
          });
        }
        updateStalePlatformCode(platformCode);
        ++requestEpochRef.current;
        lastAppliedSyncSeqRef.current = publishPlatformPresenceSync({
          type: "sync_uncertain",
          driverId: targetDriverId,
          platformCode,
          expectedBound,
          expectedStatus,
          preserveActionError,
          remainingChecks,
          expiresAt,
          sourceId: instanceIdRef.current!,
          mutationToken,
        });
        await loadPresence({ silent: true });
      } else {
        if (targetDriverId) {
          lastAppliedSyncSeqRef.current = publishPlatformPresenceSync({
            type: "mutation_rejected",
            driverId: targetDriverId,
            platformCode,
            sourceId: instanceIdRef.current!,
            mutationToken,
          });
        }
        if (
          pendingInvalidatedGetRef.current &&
          !mutatingRef.current &&
          !hasActiveValidGet() &&
          !hasInFlightPlatformPresenceMutation(targetDriverId) &&
          isDriverIdentityProvisioned()
        ) {
          pendingInvalidatedGetRef.current = false;
          await loadPresence({ silent: true });
        }
      }
      return;
    }

    endMutation();
    if (
      !mountedRef.current ||
      mutationSessionEpoch !== sessionEpochRef.current
    ) {
      return;
    }
    const isCurrentLocal =
      mutationId === mutationSeqRef.current &&
      activeMutationTokenRef.current === mutationToken;
    if (isCurrentLocal) {
      mutatingRef.current = false;
      activeMutationTokenRef.current = null;
      setPendingPlatformCode(null);
    }
    setPendingConfirmation(null);
    setConfirmReason("");
    setConfirmValidationError(null);
    const resolvedDriverId = updated?.driverId ?? targetDriverId;
    if (
      isPlatformPresenceMutationStale(
        resolvedDriverId,
        platformCode,
        mutationToken,
      )
    ) {
      updateStalePlatformCode(platformCode);
      ++requestEpochRef.current;
      lastAppliedSyncSeqRef.current = publishPlatformPresenceSync({
        type: "sync_uncertain",
        driverId: resolvedDriverId,
        platformCode,
        sourceId: instanceIdRef.current!,
        mutationToken,
      });
      await loadPresence({ silent: true });
      return;
    }

    recordPlatformPresenceMutationCompleted(
      resolvedDriverId,
      platformCode,
      mutationToken,
    );
    ++requestEpochRef.current;
    reconcilePresenceRecord(updated, platformCode);
    lastAppliedSyncSeqRef.current = publishPlatformPresenceSync({
      type: "mutation_settled",
      driverId: resolvedDriverId,
      platformCode,
      updated,
      sourceId: instanceIdRef.current!,
      mutationToken,
    });
    await loadPresence({ silent: true });
  };

  const openActionConfirmation = (
    item: EnrichedPresence,
    action: PendingConfirmationState["action"],
    requiresReason = false,
  ) => {
    if (isPlatformPendingVerification(item.record.platformCode)) {
      return;
    }
    setActionError(null);
    setConfirmReason("");
    setConfirmValidationError(null);
    setPendingConfirmation({
      action,
      platformCode: item.record.platformCode,
      displayName: item.displayName,
      expectedAccountId: item.record.accountId?.trim() || null,
      expectedBindingEpoch: item.record.bindingEpoch,
      maskedAccountId: formatMaskedAccountId(item.record),
      requiresReason,
    });
  };

  const cancelConfirmation = () => {
    setPendingConfirmation(null);
    setConfirmReason("");
    setConfirmValidationError(null);
  };

  const submitConfirmedAction = async () => {
    const confirmation = pendingConfirmationRef.current ?? pendingConfirmation;
    if (!confirmation) {
      return;
    }
    if (isDeviceOffline) {
      setActionError(() => () => driverMessage("m2065"));
      return;
    }
    if (isPlatformPendingVerification(confirmation.platformCode)) {
      pendingConfirmationRef.current = null;
      cancelConfirmation();
      return;
    }
    const liveRecord = latestPresencesRef.current.find(
      (entry) => entry.platformCode === confirmation.platformCode,
    ) as PlatformPresenceViewRecord | undefined;
    const liveAction = liveRecord
      ? getRecordAction(liveRecord, confirmation.action)
      : null;
    if (!liveRecord || !liveAction || !liveAction.enabled) {
      pendingConfirmationRef.current = null;
      cancelConfirmation();
      return;
    }
    if (confirmation.action === "bind") {
      if (liveRecord.accountId?.trim()) {
        pendingConfirmationRef.current = null;
        cancelConfirmation();
        return;
      }
      pendingConfirmationRef.current = null;
      setPendingConfirmation(null);
      await runPresenceMutation(
        confirmation.platformCode,
        "/api/platform-presence/bind",
        "m2026",
      );
      return;
    }
    const liveAccountId = liveRecord.accountId?.trim() || null;
    const liveEpoch = liveRecord.bindingEpoch ?? null;
    const bindingChanged =
      liveAccountId !== confirmation.expectedAccountId ||
      (confirmation.expectedBindingEpoch !== undefined &&
        liveEpoch !== confirmation.expectedBindingEpoch);
    const statusInvalid =
      (confirmation.action === "go_online" && liveRecord.status !== "offline") ||
      (confirmation.action === "go_offline" && liveRecord.status !== "online");
    if (bindingChanged || statusInvalid) {
      pendingConfirmationRef.current = null;
      cancelConfirmation();
      if (
        bindingChanged &&
        liveAccountId !== confirmation.expectedAccountId &&
        liveAccountId !== null
      ) {
        setActionError(() => () => driverMessage("m2064"));
      }
      return;
    }
    if (confirmation.action === "go_online") {
      pendingConfirmationRef.current = null;
      setPendingConfirmation(null);
      await runPresenceMutation(
        confirmation.platformCode,
        "/api/platform-presence/online",
        "m2062",
        {
          expectedAccountId: confirmation.expectedAccountId,
          expectedBindingEpoch: confirmation.expectedBindingEpoch,
        },
      );
      return;
    }
    if (confirmation.action === "go_offline") {
      pendingConfirmationRef.current = null;
      setPendingConfirmation(null);
      await runPresenceMutation(
        confirmation.platformCode,
        "/api/platform-presence/offline",
        "m2063",
        {
          expectedAccountId: confirmation.expectedAccountId,
          expectedBindingEpoch: confirmation.expectedBindingEpoch,
        },
      );
      return;
    }
    const trimmedReason = confirmReason.trim();
    const requiresReason =
      liveAction.requiresReason ?? confirmation.requiresReason;
    if (requiresReason && !trimmedReason) {
      setConfirmValidationError(() => () => driverMessage("m2057"));
      return;
    }
    setConfirmValidationError(null);
    pendingConfirmationRef.current = null;
    setPendingConfirmation(null);
    setConfirmReason("");
    await runPresenceMutation(
      confirmation.platformCode,
      "/api/platform-presence/unbind",
      "m2027",
      {
        expectedAccountId: confirmation.expectedAccountId,
        expectedBindingEpoch: confirmation.expectedBindingEpoch,
        ...(trimmedReason ? { reason: trimmedReason } : {}),
      },
    );
  };

  const handleBind = (item: EnrichedPresence) =>
    openActionConfirmation(item, "bind", false);

  const handleUnbind = (item: EnrichedPresence, requiresReason: boolean) =>
    openActionConfirmation(item, "unbind", requiresReason);

  const handleGoOnline = (item: EnrichedPresence) =>
    openActionConfirmation(item, "go_online", false);

  const handleGoOffline = (item: EnrichedPresence) =>
    openActionConfirmation(item, "go_offline", false);

  const routeParams = useOptionalLocalSearchParams();
  const requestedPlatformCode = Array.isArray(routeParams.platformCode)
    ? routeParams.platformCode[0]
    : routeParams.platformCode;
  const requestedPlatformAction = Array.isArray(routeParams.action)
    ? routeParams.action[0]
    : routeParams.action;
  const handledRouteActionRef = useRef<string | null>(null);

  useEffect(() => {
    const normalizedPlatform = requestedPlatformCode?.trim();
    const normalizedAction = requestedPlatformAction?.trim();
    if (!normalizedPlatform || !normalizedAction) {
      handledRouteActionRef.current = null;
      return;
    }
    const routeActionKey = `${normalizedPlatform}:${normalizedAction}`;
    if (handledRouteActionRef.current === routeActionKey) {
      return;
    }
    const targetItem = enrichedPresences.find(
      (item) => item.record.platformCode === normalizedPlatform,
    );
    if (!targetItem) {
      return;
    }
    if (normalizedAction === "reauth") {
      const reauthAction = getRecordAction(targetItem.record, "reauth");
      if (reauthAction?.enabled && targetItem.reauthUrl) {
        handledRouteActionRef.current = routeActionKey;
        void handleReauth(targetItem);
      }
      return;
    }
    if (
      normalizedAction === "bind" ||
      normalizedAction === "unbind" ||
      normalizedAction === "go_online" ||
      normalizedAction === "go_offline"
    ) {
      const liveAction = getRecordAction(targetItem.record, normalizedAction);
      if (liveAction?.enabled) {
        handledRouteActionRef.current = routeActionKey;
        openActionConfirmation(
          targetItem,
          normalizedAction,
          Boolean(liveAction.requiresReason),
        );
      }
    }
  }, [enrichedPresences, requestedPlatformCode, requestedPlatformAction]);

  if (!isProvisioned) {
    return <Redirect href="/onboarding" />;
  }

  const hasDriverDispatchSuppression = Boolean(
    summary?.driverSuppression?.incidentHeld ||
      summary?.driverSuppression?.onLeave ||
      (summary?.ownedDispatchBlock &&
        summary.ownedDispatchBlock.platformCode !==
          PLATFORM_CODE_FORWARDER_SANDBOX),
  );
  const incidentHeld = Boolean(summary?.driverSuppression?.incidentHeld);
  const onLeave = Boolean(summary?.driverSuppression?.onLeave);
  const driverSuppressionBanner =
    emptyReason !== "permission_denied" && (incidentHeld || onLeave)
      ? {
          tone: incidentHeld ? ("danger" as const) : ("warn" as const),
          title: incidentHeld ? driverMessage("m2032") : driverMessage("m2031"),
          body: [
            incidentHeld ? driverMessage("m2037") : null,
            onLeave ? driverMessage("m2045") : null,
          ]
            .filter((part): part is string => Boolean(part))
            .join("\n"),
        }
      : null;
  const emptyState = emptyReason
    ? emptyStateCopy(emptyReason, hasDriverDispatchSuppression)
    : null;

  if (loading && !summary && !emptyState) {
    return (
      <Shell theme={THEME} contentContainerStyle={styles.loadingShellContent}>
        <PageHeader
          theme={THEME}
          title={driverStrings.platformPresence.title}
          subtitle={driverMessage("m1452")}
        />
        <View style={styles.loadingCard}>
          <ActivityIndicator size="large" color={THEME.accent} />
          <Text style={[styles.loadingLabel, { color: THEME.textMuted }]}>
            {driverMessage("m1798")}
          </Text>
        </View>
      </Shell>
    );
  }

  return (
    <Shell theme={THEME} contentContainerStyle={styles.shellContent}>
      <PageHeader
        theme={THEME}
        title={driverStrings.platformPresence.title}
        subtitle={subtitle}
        actions={
          <Btn
            theme={THEME}
            variant="ghost"
            size="xs"
            onPress={() => void onRefresh()}
            disabled={refreshing}
            icon={<Ionicons name="refresh" size={13} color={THEME.textMuted} />}
          >
            {refreshing ? driverMessage("m0583") : driverMessage("m1030")}
          </Btn>
        }
      />

      {/* Still say so when test or cached data shows no platforms. */}
      {hasPlatforms || dataSource !== "live" ? (
        <Text style={[styles.refreshLine, { color: THEME.textMuted }]}>
          {refreshLine}
        </Text>
      ) : null}

      <DriverRefreshMetadataBar
        refresh={summary?.refresh}
        fallbackGeneratedAt={lastLoadedAt}
      />

      <DriverActionReceiptBanner
        receipt={actionReceipt}
        onDismiss={() => setActionReceipt(null)}
      />

      <DriverMatchingSuppressionBanner
        suppressions={summary?.matchingSuppressions}
      />

      <DriverOpsInstructionList instructions={summary?.opsInstructions} />

      {showFilters ? (
        <PresenceFilterTabs activeFilter={activeFilter} onChange={setFilter} />
      ) : null}

      {isDeviceOffline &&
      filteredPresences.some(
        (item) =>
          getRecordAction(item.record, "bind") !== null ||
          getRecordAction(item.record, "unbind") !== null ||
          getRecordAction(item.record, "go_online") !== null ||
          getRecordAction(item.record, "go_offline") !== null,
      ) ? (
        <Banner
          theme={THEME}
          tone="warn"
          title={driverMessage("m1256")}
          body={driverMessage("m2065")}
          icon={<Ionicons name="alert-circle" size={16} color={THEME.warn} />}
        />
      ) : null}

      {resolvedError && summary ? (
        <Banner
          theme={THEME}
          tone="danger"
          title={driverMessage("m1256")}
          body={resolvedError}
          icon={<Ionicons name="alert-circle" size={16} color={THEME.danger} />}
        />
      ) : null}

      {actionError ? (
        <Banner
          theme={THEME}
          tone="danger"
          title={driverMessage("m1256")}
          body={localizeDriverText(actionError)}
          icon={<Ionicons name="alert-circle" size={16} color={THEME.danger} />}
        />
      ) : null}

      {driverSuppressionBanner ? (
        <Banner
          theme={THEME}
          tone={driverSuppressionBanner.tone}
          title={driverSuppressionBanner.title}
          body={driverSuppressionBanner.body}
          icon={
            <Ionicons
              name={
                driverSuppressionBanner.tone === "danger"
                  ? "alert-circle"
                  : "warning"
              }
              size={16}
              color={
                driverSuppressionBanner.tone === "danger"
                  ? THEME.danger
                  : THEME.warn
              }
            />
          }
        />
      ) : null}

      {emptyState ? (
        <Banner
          theme={THEME}
          tone={emptyState.tone}
          title={emptyState.title}
          body={emptyState.body}
          icon={
            <Ionicons
              name={
                emptyState.tone === "danger"
                  ? "alert-circle"
                  : emptyState.tone === "warn"
                    ? "warning"
                    : "information-circle"
              }
              size={16}
              color={
                emptyState.tone === "danger"
                  ? THEME.danger
                  : emptyState.tone === "warn"
                    ? THEME.warn
                    : THEME.info
              }
            />
          }
        />
      ) : null}

      {/* A warning about every platform still lists them, so the driver can
          see which one and why. Summary notes are never shown to drivers. */}
      {showPlatformList ? (
        <View style={styles.platformList}>
          {filteredPresences.map((item) => (
            <PlatformCard
              key={item.record.platformCode}
              item={item}
              onReauth={(next) => void handleReauth(next)}
              onBind={handleBind}
              onUnbind={handleUnbind}
              onGoOnline={handleGoOnline}
              onGoOffline={handleGoOffline}
              pendingConfirmation={pendingConfirmation}
              confirmReason={confirmReason}
              confirmValidationError={localizeDriverText(
                confirmValidationError,
              )}
              onChangeConfirmReason={(text) => {
                setConfirmReason(text);
                if (confirmValidationError && text.trim()) {
                  setConfirmValidationError(null);
                }
              }}
              onCancelConfirm={cancelConfirmation}
              onSubmitConfirm={() => void submitConfirmedAction()}
              pending={pendingPlatformCode === item.record.platformCode}
              disabled={stalePlatformCode === item.record.platformCode}
              isOffline={isDeviceOffline}
            />
          ))}
        </View>
      ) : null}
    </Shell>
  );
}

const styles = StyleSheet.create({
  shellContent: {
    paddingBottom: 28,
    gap: 14,
  },
  loadingShellContent: {
    flexGrow: 1,
    justifyContent: "center",
    gap: 16,
  },
  loadingCard: {
    alignItems: "center",
    justifyContent: "center",
    gap: 12,
    minHeight: 180,
  },
  loadingLabel: {
    fontSize: 14,
  },
  refreshLine: {
    fontSize: 12,
  },
  filterRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  filterChip: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  filterChipText: {
    fontSize: 12.5,
    fontWeight: "700",
  },
  platformList: {
    gap: 10,
  },
  platformCard: {
    borderWidth: 1,
  },
  platformHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
    gap: 10,
  },
  platformIdentity: {
    flexDirection: "row",
    flex: 1,
    gap: 12,
  },
  platformMark: {
    width: 44,
    height: 44,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  platformMarkText: {
    fontSize: 13,
    fontWeight: "800",
    letterSpacing: 0.5,
  },
  platformNameBlock: {
    flex: 1,
    gap: 4,
  },
  platformNameRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexWrap: "wrap",
  },
  platformName: {
    fontSize: 15,
    fontWeight: "700",
  },
  platformSubline: {
    fontSize: 12,
    lineHeight: 17,
  },
  cardSection: {
    marginTop: 12,
  },
  reasonPanel: {
    marginTop: 12,
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    gap: 8,
  },
  reasonTitle: {
    fontSize: 12.5,
    fontWeight: "700",
  },
  reasonList: {
    gap: 4,
  },
  reasonItem: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  reauthNote: {
    marginTop: 12,
    fontSize: 12.5,
    lineHeight: 18,
  },
  platformActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    marginTop: 14,
  },
  confirmPanel: {
    marginTop: 12,
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    gap: 8,
  },
  confirmTitle: {
    fontSize: 13.5,
    fontWeight: "700",
  },
  confirmBody: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  confirmReasonField: {
    gap: 4,
    marginTop: 4,
  },
  confirmReasonLabel: {
    fontSize: 12,
    fontWeight: "600",
  },
  confirmReasonInput: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
  },
  confirmErrorText: {
    fontSize: 12,
    fontWeight: "600",
  },
  confirmActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    marginTop: 4,
  },
});
