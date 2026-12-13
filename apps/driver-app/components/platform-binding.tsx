import React, { useCallback, useEffect, useRef, useState } from "react";
import * as ExpoRouter from "expo-router";
import {
  ActivityIndicator,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from "react-native";
import {
  PLATFORM_CODE_FORWARDER_SANDBOX,
  PLATFORM_CODE_REGISTRY,
  type PlatformBindingState,
  type PlatformCode,
  type PlatformPresenceRecord,
  type PlatformPresenceSummary,
  type ResourceActionDescriptor,
} from "@drts/contracts";
import { ErrorBanner } from "@/components/ui/ErrorBanner";
import { StatusChip } from "@/components/ui/StatusChip";
import { Tokens } from "@/components/ui/tokens";
import * as DriverApiClient from "@/lib/api-client";
import { formatDriverError, getDriverClient } from "@/lib/api-client";
import {
  useDriverLocale,
  useDriverStringResources,
} from "@/lib/driver-locale-context";
import {
  driverMessage,
  getDriverLocaleTag,
  localizeDriverText,
} from "@/lib/locale-presentation";
import {
  canReceiveOrders,
  deriveBlockingReasons,
  findAction,
  isRealPlatformPresence,
  type PlatformPresenceViewRecord,
} from "@/lib/platform-presence-view";

interface PlatformBindingProps {
  showSectionTitle?: boolean;
}

type PendingConfirmationState = {
  action: "bind" | "unbind";
  platformCode: PlatformCode;
  displayName: string;
  expectedAccountId: string | null;
  expectedBindingEpoch?: string | null;
  maskedAccountId: string | null;
  requiresReason: boolean;
};

function getPlatformDisplayName(record: PlatformPresenceRecord): string {
  return (
    PLATFORM_CODE_REGISTRY[record.platformCode]?.displayName ??
    record.platformCode
  );
}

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
    (actionName === "bind" || actionName === "unbind") &&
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

function mergeSummaryPresences(
  summary: PlatformPresenceSummary,
): PlatformPresenceRecord[] {
  const byCode = new Map<PlatformCode, PlatformPresenceRecord>();
  for (const record of summary.bindablePlatforms ?? []) {
    byCode.set(record.platformCode, record);
  }
  for (const record of summary.presences ?? []) {
    byCode.set(record.platformCode, record);
  }
  return Array.from(byCode.values());
}

function getBindingStateLabel(
  bindingState: PlatformBindingState | undefined,
): string | null {
  switch (bindingState) {
    case "not_bound":
      return driverMessage("m2028");
    case "bound_offline":
      return driverMessage("m2029");
    case "bound_online":
      return driverMessage("m2030");
    case "reauth_required":
      return driverMessage("m1507");
    case "suspended":
      return driverMessage("m2031");
    case "incident_hold":
      return driverMessage("m2032");
    case "degraded":
      return driverMessage("m2033");
    default:
      return null;
  }
}

function canAcceptOrders(
  record: PlatformPresenceViewRecord,
  adapterStatus?: { status?: string },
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
  return canReceiveOrders(
    record,
    adapterStatus as Parameters<typeof canReceiveOrders>[1],
  );
}

const UNCERTAIN_OUTCOME_MAX_CHECKS = 4;
const UNCERTAIN_OUTCOME_WINDOW_MS = 45_000;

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
  registerOptionalCacheClearHandler(bus.cacheClearHandler);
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

function registerOptionalCacheClearHandler(handler: () => void): () => void {
  try {
    const register = (DriverApiClient as Record<string, unknown>)[
      "registerProtectedCacheClearHandler"
    ];
    if (typeof register === "function") {
      return (register as (cb: () => void) => () => void)(handler);
    }
  } catch {
    // Partial test mocks of "@/lib/api-client" may omit this export.
  }
  return () => {};
}

const useOptionalFocusEffect = getOptionalFocusEffect();

// Backend-owned binding: the app only asks to bind/unbind and displays the
// resulting state (docs/02-architecture/driver-platform-binding-and-offline-
// contract-20260524.md §1). Platforms with nothing bound and no busy report
// used to be unconditionally hidden here -- a leftover of the old in-app
// bind form that only ever toggled online/offline without an account. A
// backend-synthesized `not_bound` row is kept so a bindable platform can
// still be offered.
export function PlatformBinding({
  showSectionTitle = true,
}: PlatformBindingProps) {
  const locale = useDriverLocale();
  const { driverStrings } = useDriverStringResources();
  const [presences, setPresences] = useState<PlatformPresenceRecord[]>([]);
  const [adapterStatuses, setAdapterStatuses] = useState<
    PlatformPresenceSummary["adapterStatuses"]
  >([]);
  const [driverSuppression, setDriverSuppression] = useState<
    PlatformPresenceSummary["driverSuppression"] | null
  >(null);
  const [ownedDispatchBlock, setOwnedDispatchBlock] = useState<
    PlatformPresenceSummary["ownedDispatchBlock"]
  >(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | (() => string) | null>(
    null,
  );
  const [pendingPlatformCode, setPendingPlatformCode] =
    useState<PlatformCode | null>(null);
  const [stalePlatformCode, setStalePlatformCode] =
    useState<PlatformCode | null>(null);
  const stalePlatformCodeRef = useRef<PlatformCode | null>(null);
  const [actionError, setActionError] = useState<
    string | (() => string) | null
  >(null);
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
  latestPresencesRef.current = presences;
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
    if (open.action === "unbind") {
      const bindingChanged =
        nextAccountId !== open.expectedAccountId ||
        (open.expectedBindingEpoch !== undefined &&
          nextEpoch !== open.expectedBindingEpoch);
      if (bindingChanged || !actionAvailable) {
        pendingConfirmationRef.current = null;
        setPendingConfirmation(null);
        setConfirmReason("");
        setConfirmValidationError(null);
        if (bindingChanged && nextAccountId !== null) {
          setActionError(() => () => driverMessage("m2064"));
        }
      }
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
    const updateList = (prev: PlatformPresenceRecord[]) => {
      const index = prev.findIndex(
        (item) => item.platformCode === updated.platformCode,
      );
      if (index === -1) {
        return [...prev, updated];
      }
      const next = [...prev];
      next[index] = updated;
      return next;
    };
    latestPresencesRef.current = updateList(latestPresencesRef.current);
    setPresences(updateList);
    reconcileConfirmationForRecord(updated);
    pendingOutcomeCheckRef.current = null;
    updateStalePlatformCode(null);
  };

  const refreshSummary = async () => {
    const requestSessionEpoch = sessionEpochRef.current;
    const requestId = ++requestEpochRef.current;
    const getToken = ++getSeqRef.current;
    activeGetRef.current = { getToken, requestId };
    pendingInvalidatedGetRef.current = false;
    try {
      const summary = await getDriverClient().getPlatformPresence();
      if (
        !mountedRef.current ||
        requestId !== requestEpochRef.current ||
        requestSessionEpoch !== sessionEpochRef.current
      ) {
        return;
      }
      const resolvedDriverId =
        summary.driverId ??
        summary.presences?.[0]?.driverId ??
        summary.bindablePlatforms?.[0]?.driverId ??
        currentDriverIdRef.current;
      currentDriverIdRef.current = resolvedDriverId;
      const mergedRecords = mergeSummaryPresences(summary);
      latestPresencesRef.current = mergedRecords;
      setPresences(mergedRecords);
      setAdapterStatuses(summary.adapterStatuses ?? []);
      setDriverSuppression(summary.driverSuppression ?? null);
      setOwnedDispatchBlock(summary.ownedDispatchBlock ?? null);
      setLoadError(null);
      if (pendingConfirmationRef.current) {
        const matchedOpen = mergedRecords.find(
          (entry) => entry.platformCode === pendingConfirmationRef.current!.platformCode,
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
    } catch (error) {
      if (
        !mountedRef.current ||
        requestId !== requestEpochRef.current ||
        requestSessionEpoch !== sessionEpochRef.current
      ) {
        return;
      }
      setLoadError(() => () =>
        driverMessage("m1736", [
          formatDriverError(error, driverMessage("m1010")),
        ]),
      );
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

  const refreshSummaryRef = useRef(refreshSummary);
  refreshSummaryRef.current = refreshSummary;
  const reconcileRef = useRef(reconcilePresenceRecord);
  reconcileRef.current = reconcilePresenceRecord;

  useEffect(() => {
    mountedRef.current = true;
    const unregisterCacheClear = registerOptionalCacheClearHandler(() => {
      ++sessionEpochRef.current;
      ++requestEpochRef.current;
      ++mutationSeqRef.current;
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
      setPresences([]);
      setAdapterStatuses([]);
      setDriverSuppression(null);
      setOwnedDispatchBlock(null);
      setPendingPlatformCode(null);
      updateStalePlatformCode(null);
      setPendingConfirmation(null);
      setConfirmReason("");
      setConfirmValidationError(null);
      setActionError(null);
      setLoadError(null);
      setLoading(false);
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
            !hasInFlightPlatformPresenceMutation(activeDriverId)
          ) {
            pendingInvalidatedGetRef.current = false;
            void refreshSummaryRef.current();
          }
        }
        return;
      }
      if (!activeDriverId) {
        // Initial GET is still in flight (or post-logout before first load):
        // do not apply event.updated because driver identity is not confirmed
        // yet, but invalidate any in-flight GET and re-fetch live truth.
        lastAppliedSyncSeqRef.current = event.seq;
        if (!mutatingRef.current && activeGetRef.current !== null) {
          ++requestEpochRef.current;
          void refreshSummaryRef.current();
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
        void refreshSummaryRef.current();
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
      void refreshSummaryRef.current();
    });
    mountTickRef.current = true;
    void Promise.resolve().then(() => {
      mountTickRef.current = false;
    });
    void refreshSummaryRef.current();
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
      unregisterCacheClear();
    };
  }, []);

  useEffect(() => {
    if (!stalePlatformCode) {
      return;
    }
    const timer = setInterval(() => {
      if (mountedRef.current && !mutatingRef.current && !hasActiveValidGet()) {
        void refreshSummaryRef.current();
      }
    }, 15_000);
    return () => clearInterval(timer);
  }, [stalePlatformCode]);

  useOptionalFocusEffect(
    useCallback(() => {
      if (mountedRef.current && !mountTickRef.current) {
        if (mutatingRef.current) {
          pendingInvalidatedGetRef.current = true;
        } else {
          void refreshSummaryRef.current();
        }
      }
    }, []),
  );

  const runPresenceMutation = async (
    platformCode: PlatformCode,
    endpoint: "/api/platform-presence/bind" | "/api/platform-presence/unbind",
    failureMessageKey: "m2026" | "m2027",
    bodyPayload?: {
      expectedAccountId?: string | null;
      expectedBindingEpoch?: string | null;
      reason?: string;
    },
  ) => {
    if (!readNavigatorOnline() || !networkOnline) {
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
      const requestBody =
        endpoint === "/api/platform-presence/unbind"
          ? {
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
            }
          : { platformCode };
      updated = await getDriverClient().post<PlatformPresenceRecord>(
        endpoint,
        { body: requestBody },
      );
    } catch (error) {
      endMutation();
      if (!mountedRef.current || mutationSessionEpoch !== sessionEpochRef.current) {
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
        if (!mutatingRef.current && !isDefinitePreWriteRejection(error)) {
          updateStalePlatformCode(platformCode);
          ++requestEpochRef.current;
          lastAppliedSyncSeqRef.current = publishPlatformPresenceSync({
            type: "sync_uncertain",
            driverId: targetDriverId,
            platformCode,
            sourceId: instanceIdRef.current!,
            mutationToken,
          });
          await refreshSummary();
        }
        return;
      }
      const bindingChanged = isBindingChangedError(error);
      if (bindingChanged) {
        setPendingConfirmation(null);
        setConfirmReason("");
        setConfirmValidationError(null);
        setActionError(() => () => driverMessage("m2064"));
      } else {
        setActionError(() => () =>
          driverMessage(failureMessageKey, [
            formatDriverError(error, driverMessage("m1010")),
          ]),
        );
      }
      if (!isDefinitePreWriteRejection(error) || hadOverlap) {
        const expectedBound = endpoint === "/api/platform-presence/bind";
        const conflictNoOverlap = isBindingConflictError(error) && !hadOverlap;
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
          preserveActionError,
          remainingChecks,
          expiresAt,
          sourceId: instanceIdRef.current!,
          mutationToken,
        });
        await refreshSummary();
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
          !hasInFlightPlatformPresenceMutation(targetDriverId)
        ) {
          pendingInvalidatedGetRef.current = false;
          await refreshSummary();
        }
      }
      return;
    }

    endMutation();
    if (!mountedRef.current || mutationSessionEpoch !== sessionEpochRef.current) {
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
      await refreshSummary();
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
    await refreshSummary();
  };

  const openBindConfirmation = (
    record: PlatformPresenceViewRecord,
    displayName: string,
  ) => {
    if (isPlatformPendingVerification(record.platformCode)) {
      return;
    }
    setActionError(null);
    setConfirmReason("");
    setConfirmValidationError(null);
    setPendingConfirmation({
      action: "bind",
      platformCode: record.platformCode,
      displayName,
      expectedAccountId: null,
      expectedBindingEpoch: null,
      maskedAccountId: null,
      requiresReason: false,
    });
  };

  const openUnbindConfirmation = (
    record: PlatformPresenceViewRecord,
    displayName: string,
    requiresReason: boolean,
  ) => {
    if (isPlatformPendingVerification(record.platformCode)) {
      return;
    }
    setActionError(null);
    setConfirmReason("");
    setConfirmValidationError(null);
    setPendingConfirmation({
      action: "unbind",
      platformCode: record.platformCode,
      displayName,
      expectedAccountId: record.accountId?.trim() || null,
      expectedBindingEpoch: record.bindingEpoch,
      maskedAccountId: formatMaskedAccountId(record),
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
    if (!readNavigatorOnline() || !networkOnline) {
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
    if (
      liveAccountId !== confirmation.expectedAccountId ||
      (confirmation.expectedBindingEpoch !== undefined &&
        liveEpoch !== confirmation.expectedBindingEpoch)
    ) {
      pendingConfirmationRef.current = null;
      cancelConfirmation();
      if (liveAccountId !== null) {
        setActionError(() => () => driverMessage("m2064"));
      }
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

  if (loading) {
    return (
      <View style={styles.loadingRow}>
        <ActivityIndicator size="small" />
        <Text style={styles.loadingText}>{driverMessage("m1455")}</Text>
      </View>
    );
  }

  const isDeviceOffline = !readNavigatorOnline() || !networkOnline;
  const adapterStatusMap = new Map(
    (adapterStatuses ?? []).map((item) => [item.platformCode, item]),
  );
  const rows = [...presences]
    .filter(
      (record) =>
        isRealPlatformPresence(record) ||
        (record.bindingState === "not_bound" &&
          getRecordAction(record as PlatformPresenceViewRecord, "bind") !== null),
    )
    .map((rawRecord) => {
      const record = rawRecord as PlatformPresenceViewRecord;
      const adapterStatus = adapterStatusMap.get(record.platformCode);
      const isBusy = record.status === "busy";
      const isNotBound = record.bindingState === "not_bound" && !isBusy;
      const isIncidentHold = record.bindingState === "incident_hold";
      const canReceive = canAcceptOrders(record, adapterStatus);
      const bound = Boolean(record.accountId?.trim());
      const bindAction = isNotBound ? getRecordAction(record, "bind") : null;
      const unbindAction = bound ? getRecordAction(record, "unbind") : null;
      const activeAction = bound ? unbindAction : bindAction;
      const maskedAccount = bound ? formatMaskedAccountId(record) : null;
      const reasons =
        canReceive || isNotBound
          ? []
          : isIncidentHold
            ? deriveBlockingReasons(record, adapterStatus).filter(
                (reason) => reason !== driverMessage("m0453"),
              )
            : deriveBlockingReasons(record, adapterStatus);
      return {
        record,
        displayName: getPlatformDisplayName(record),
        canReceive,
        isNotBound,
        reasons,
        bindingLabel:
          isBusy && record.bindingState === "not_bound"
            ? driverMessage("m1789")
            : getBindingStateLabel(record.bindingState),
        bindable: activeAction !== null,
        activeAction,
        maskedAccount,
        bound,
      };
    })
    .sort((left, right) =>
      left.displayName.localeCompare(
        right.displayName,
        getDriverLocaleTag(locale),
      ),
    );
  const hasBindablePlatform = rows.some((row) => row.bindable);
  const hasNonBindablePlatform = rows.some((row) => !row.bindable);
  const hasRealBusyPresence = presences.some(
    (record) =>
      record.platformCode !== PLATFORM_CODE_FORWARDER_SANDBOX &&
      record.status === "busy",
  );
  const hasLegacyIncidentHold =
    driverSuppression === null &&
    presences.some((record) => record.bindingState === "incident_hold");
  const hasDriverDispatchSuppression = Boolean(
    driverSuppression?.incidentHeld ||
      driverSuppression?.onLeave ||
      (ownedDispatchBlock &&
        ownedDispatchBlock.platformCode !== PLATFORM_CODE_FORWARDER_SANDBOX) ||
      hasRealBusyPresence ||
      hasLegacyIncidentHold,
  );

  return (
    <View>
      {showSectionTitle ? (
        <Text style={styles.sectionTitle}>{driverMessage("m0351")}</Text>
      ) : null}

      {isDeviceOffline ? (
        <ErrorBanner
          message={driverMessage("m2065")}
          style={styles.errorBanner}
        />
      ) : null}

      {loadError ? (
        <ErrorBanner
          message={localizeDriverText(loadError)}
          style={styles.errorBanner}
        />
      ) : null}

      {actionError ? (
        <ErrorBanner
          message={localizeDriverText(actionError)}
          style={styles.errorBanner}
        />
      ) : null}

      {rows.length === 0 && !loadError ? (
        <Text style={styles.emptyText}>{driverMessage("m1737")}</Text>
      ) : null}

      {rows.map(
        ({
          record,
          displayName,
          canReceive,
          isNotBound,
          reasons,
          bindingLabel,
          activeAction,
          maskedAccount,
          bound,
        }) => {
          const pending = pendingPlatformCode === record.platformCode;
          const isStale = stalePlatformCode === record.platformCode;
          const actionDisabledByBackend = activeAction
            ? !activeAction.enabled
            : false;
          const buttonDisabled =
            pending ||
            isStale ||
            isDeviceOffline ||
            actionDisabledByBackend;
          const confirmingThisRow =
            pendingConfirmation?.platformCode === record.platformCode;
          const confirmActionDescriptor =
            confirmingThisRow && pendingConfirmation
              ? getRecordAction(record, pendingConfirmation.action)
              : null;
          const confirmActionAllowed = Boolean(
            confirmActionDescriptor && confirmActionDescriptor.enabled && !isStale,
          );
          return (
            <View key={record.platformCode} style={styles.bindingRow}>
              <View style={styles.bindingHeader}>
                <Text style={styles.bindingName}>{displayName}</Text>
                <StatusChip
                  label={
                    isNotBound
                      ? driverMessage("m2028")
                      : canReceive
                        ? driverMessage("m0260")
                        : driverMessage("m1535")
                  }
                  variant={
                    isNotBound
                      ? "default"
                      : canReceive
                        ? "success"
                        : "warning"
                  }
                />
              </View>
              {bindingLabel && !isNotBound ? (
                <Text style={styles.bindingStateLabel}>{bindingLabel}</Text>
              ) : null}
              {maskedAccount ? (
                <Text style={styles.bindingStateLabel}>
                  {driverMessage("m2049", [maskedAccount])}
                </Text>
              ) : null}
              {reasons.length > 0 ? (
                <Text style={styles.bindingReasons}>
                  {reasons.join(driverMessage("m1739"))}
                </Text>
              ) : null}
              {activeAction && actionDisabledByBackend ? (
                <Text style={styles.bindingReasons}>
                  {getDisabledActionReason(
                    activeAction.disabledReasonCode,
                    activeAction.action,
                  )}
                </Text>
              ) : null}
              {activeAction ? (
                <TouchableOpacity
                  accessibilityRole="button"
                  disabled={buttonDisabled}
                  onPress={() =>
                    bound
                      ? openUnbindConfirmation(
                          record,
                          displayName,
                          activeAction.requiresReason ?? true,
                        )
                      : openBindConfirmation(record, displayName)
                  }
                  style={[
                    styles.bindButton,
                    buttonDisabled && styles.bindButtonDisabled,
                  ]}
                >
                  {pending ? (
                    <ActivityIndicator size="small" />
                  ) : (
                    <Text style={styles.bindButtonText}>
                      {bound ? driverMessage("m2024") : driverMessage("m2023")}
                    </Text>
                  )}
                </TouchableOpacity>
              ) : null}
              {confirmingThisRow &&
              pendingConfirmation &&
              confirmActionAllowed ? (
                <View style={styles.confirmBox}>
                  <Text style={styles.confirmTitle}>
                    {pendingConfirmation.action === "bind"
                      ? driverMessage("m2050")
                      : driverMessage("m2053")}
                  </Text>
                  <Text style={styles.confirmBody}>
                    {pendingConfirmation.action === "bind"
                      ? driverMessage("m2051", [pendingConfirmation.displayName])
                      : driverMessage("m2054", [
                          pendingConfirmation.displayName,
                          pendingConfirmation.maskedAccountId ?? "—",
                        ])}
                  </Text>
                  {pendingConfirmation.action === "unbind" ? (
                    <View style={styles.confirmReasonField}>
                      <Text style={styles.confirmReasonLabel}>
                        {driverMessage("m2055")}
                      </Text>
                      <TextInput
                        accessibilityLabel={driverMessage("m2055")}
                        placeholder={driverMessage("m2056")}
                        value={confirmReason}
                        onChangeText={(text) => {
                          setConfirmReason(text);
                          if (confirmValidationError && text.trim()) {
                            setConfirmValidationError(null);
                          }
                        }}
                        editable={!pending}
                        style={styles.confirmReasonInput}
                      />
                    </View>
                  ) : null}
                  {confirmValidationError ? (
                    <Text style={styles.confirmErrorText}>
                      {localizeDriverText(confirmValidationError)}
                    </Text>
                  ) : null}
                  <View style={styles.confirmActions}>
                    <TouchableOpacity
                      accessibilityRole="button"
                      disabled={pending}
                      onPress={cancelConfirmation}
                      style={[
                        styles.confirmSecondaryButton,
                        pending && styles.bindButtonDisabled,
                      ]}
                    >
                      <Text style={styles.confirmSecondaryButtonText}>
                        {driverMessage("m0839")}
                      </Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      accessibilityRole="button"
                      disabled={
                        pending || isStale || isDeviceOffline || !confirmActionAllowed
                      }
                      onPress={() => void submitConfirmedAction()}
                      style={[
                        styles.bindButton,
                        (pending || isStale || isDeviceOffline || !confirmActionAllowed) &&
                          styles.bindButtonDisabled,
                      ]}
                    >
                      <Text style={styles.bindButtonText}>
                        {pendingConfirmation.action === "bind"
                          ? driverMessage("m2052")
                          : driverMessage("m2053")}
                      </Text>
                    </TouchableOpacity>
                  </View>
                </View>
              ) : null}
            </View>
          );
        },
      )}

      {hasNonBindablePlatform ? (
        <Text style={styles.contactNote}>
          {hasDriverDispatchSuppression
            ? hasBindablePlatform
              ? driverMessage("m2047")
              : driverMessage("m1891")
            : hasBindablePlatform
              ? driverMessage("m2036")
              : driverStrings.platformPresence.noInAppBinding}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  sectionTitle: {
    ...Tokens.type.sectionTitle,
    color: Tokens.colors.textStrong,
    marginBottom: Tokens.spacing.xs,
  },
  loadingRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: Tokens.spacing.sm,
  },
  loadingText: {
    ...Tokens.type.body,
    color: Tokens.colors.textMuted,
    marginLeft: Tokens.spacing.sm,
  },
  errorBanner: {
    marginBottom: Tokens.spacing.md,
  },
  emptyText: {
    ...Tokens.type.body,
    color: Tokens.colors.textMuted,
    marginBottom: Tokens.spacing.sm,
  },
  bindingRow: {
    paddingVertical: Tokens.spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: Tokens.colors.border,
    gap: Tokens.spacing.xs,
  },
  bindingHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: Tokens.spacing.sm,
  },
  bindingName: {
    ...Tokens.type.label,
    color: Tokens.colors.textStrong,
    fontWeight: "600",
    flex: 1,
  },
  bindingReasons: {
    ...Tokens.type.small,
    color: Tokens.colors.textMuted,
  },
  bindingStateLabel: {
    ...Tokens.type.small,
    color: Tokens.colors.textMuted,
  },
  bindButton: {
    alignSelf: "flex-start",
    marginTop: Tokens.spacing.xs,
    paddingHorizontal: Tokens.spacing.md,
    paddingVertical: Tokens.spacing.sm,
    borderRadius: Tokens.radius.md,
    borderWidth: 1,
    borderColor: Tokens.colors.brand,
  },
  bindButtonDisabled: {
    opacity: 0.6,
  },
  bindButtonText: {
    ...Tokens.type.label,
    color: Tokens.colors.brand,
    fontWeight: "600",
  },
  contactNote: {
    ...Tokens.type.small,
    color: Tokens.colors.textMuted,
    marginTop: Tokens.spacing.sm,
  },
  confirmBox: {
    marginTop: Tokens.spacing.sm,
    padding: Tokens.spacing.sm,
    borderRadius: Tokens.radius.md,
    borderWidth: 1,
    borderColor: Tokens.colors.border,
    gap: Tokens.spacing.xs,
  },
  confirmTitle: {
    ...Tokens.type.label,
    color: Tokens.colors.textStrong,
    fontWeight: "600",
  },
  confirmBody: {
    ...Tokens.type.small,
    color: Tokens.colors.textMuted,
  },
  confirmReasonField: {
    gap: Tokens.spacing.xs,
    marginTop: Tokens.spacing.xs,
  },
  confirmReasonLabel: {
    ...Tokens.type.small,
    color: Tokens.colors.textStrong,
    fontWeight: "600",
  },
  confirmReasonInput: {
    borderWidth: 1,
    borderColor: Tokens.colors.border,
    borderRadius: Tokens.radius.sm,
    paddingHorizontal: Tokens.spacing.sm,
    paddingVertical: Tokens.spacing.xs,
    color: Tokens.colors.textStrong,
  },
  confirmErrorText: {
    ...Tokens.type.small,
    color: Tokens.colors.danger ?? Tokens.colors.textStrong,
  },
  confirmActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: Tokens.spacing.sm,
    marginTop: Tokens.spacing.xs,
  },
  confirmSecondaryButton: {
    alignSelf: "flex-start",
    marginTop: Tokens.spacing.xs,
    paddingHorizontal: Tokens.spacing.md,
    paddingVertical: Tokens.spacing.sm,
    borderRadius: Tokens.radius.md,
    borderWidth: 1,
    borderColor: Tokens.colors.border,
  },
  confirmSecondaryButtonText: {
    ...Tokens.type.label,
    color: Tokens.colors.textMuted,
    fontWeight: "600",
  },
});
