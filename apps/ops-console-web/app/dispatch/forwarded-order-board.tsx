"use client";

import Link from "next/link";
import {
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
} from "react";
import type {
  AdapterHealthRecord,
  ForwardedOrderRecord,
  ForwarderReconciliationIssue,
  ForwardedOrderStatus,
} from "@drts/contracts";
import { PLATFORM_CODE_REGISTRY } from "@drts/contracts";
import { getOpsClient } from "@/lib/api-client";
import { useTranslation } from "@/lib/i18n";
import { t as translate } from "@/lib/translations";
import { formatOpsCodeLabel } from "@/lib/localized-labels";
import { Badge, Card, CardBody, CardHeader } from "@drts/ui-web";

type ForwardedFilter =
  | "all"
  | "attention"
  | "broadcasted"
  | "accept_pending"
  | "sync_failed"
  | "terminal";
type ActionMode = "sync" | "fallback" | "error" | "reconcile";
type SubmittingAction = { mode: ActionMode; requestSeq: number };
type BadgeVariant = "green" | "red" | "yellow" | "blue" | "gray" | "orange";

type ForwardedOrderBoardProps = {
  initialOrders: ForwardedOrderRecord[];
  initialAdapterHealth: AdapterHealthRecord[];
  initialReconciliationIssues: ForwarderReconciliationIssue[];
  focusOrderId?: string;
};

type SyncDraft = {
  nativeStatus: string;
  payloadJson: string;
};

type ManualFallbackDraft = {
  reason: string;
  requestedBy: string;
  notes: string;
};

type SyncErrorDraft = {
  errorCode: string;
  errorMessage: string;
  retryable: boolean;
  nativeStatus: string;
  manualFallbackReason: string;
};

type ReconciliationDraft = {
  nativeStatus: string;
  mismatchCount: string;
  notes: string;
  payloadJson: string;
};

const FILTER_ORDER: ForwardedFilter[] = [
  "all",
  "attention",
  "broadcasted",
  "accept_pending",
  "sync_failed",
  "terminal",
];
const COMMON_NATIVE_STATUS_OPTIONS = [
  "confirmed_by_platform",
  "completed",
  "lost_race",
  "cancelled_by_platform",
];

const EMPTY_SYNC_DRAFT: SyncDraft = { nativeStatus: "", payloadJson: "" };
const EMPTY_MANUAL_FALLBACK_DRAFT: ManualFallbackDraft = {
  reason: "",
  requestedBy: "ops-console",
  notes: "",
};
const EMPTY_SYNC_ERROR_DRAFT: SyncErrorDraft = {
  errorCode: "",
  errorMessage: "",
  retryable: true,
  nativeStatus: "",
  manualFallbackReason: "",
};
const EMPTY_RECONCILIATION_DRAFT: ReconciliationDraft = {
  nativeStatus: "",
  mismatchCount: "0",
  notes: "",
  payloadJson: "",
};

function sortOrders(orders: ForwardedOrderRecord[]) {
  return [...orders].sort((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt),
  );
}

function sortAdapterHealth(adapterHealth: AdapterHealthRecord[]) {
  return [...adapterHealth].sort((left, right) =>
    left.platformCode.localeCompare(right.platformCode),
  );
}

function sortReconciliationIssues(issues: ForwarderReconciliationIssue[]) {
  return [...issues].sort((left, right) =>
    right.reconciliationJob.createdAt.localeCompare(
      left.reconciliationJob.createdAt,
    ),
  );
}

function resolveOrderOfferEpoch(order: ForwardedOrderRecord): number {
  const persistedEpoch =
    typeof order.offerEpoch === "number" &&
    Number.isFinite(order.offerEpoch) &&
    order.offerEpoch > 0
      ? order.offerEpoch
      : 0;
  const maxAuditEpoch = (order.driverActionAudits ?? []).reduce(
    (max, entry) =>
      typeof entry.offerEpoch === "number" && entry.offerEpoch > max
        ? entry.offerEpoch
        : max,
    0,
  );
  return Math.max(
    persistedEpoch,
    maxAuditEpoch,
    order.status !== "received" ? 1 : 0,
  );
}

const NATIVE_TO_MIRROR_STATUS: Record<string, ForwardedOrderStatus> = {
  confirmed_by_platform: "confirmed_by_platform",
  completed: "completed_synced",
  lost_race: "lost_race",
  cancelled_by_platform: "cancelled_by_platform",
};

function resolveEffectiveOrderNativeStatus(
  order: ForwardedOrderRecord,
): string | null {
  if (order.status === "broadcasted" || order.status === "received") {
    return null;
  }
  const raw = order.lastNativeStatus?.trim() || null;
  if (order.status !== "sync_failed") {
    return raw;
  }
  const recordedOutcome =
    typeof order.lastSyncError?.payload?.recordedPlatformOutcome === "string"
      ? (order.lastSyncError.payload
          .recordedPlatformOutcome as ForwardedOrderStatus)
      : null;
  if (!recordedOutcome) {
    return null;
  }
  if (raw && NATIVE_TO_MIRROR_STATUS[raw] === recordedOutcome) {
    return raw;
  }
  return recordedOutcome === "completed_synced" ? "completed" : recordedOutcome;
}

function orderRevisionKey(order: ForwardedOrderRecord): string {
  return JSON.stringify([
    order.mirrorOrderId,
    resolveOrderOfferEpoch(order),
    order.updatedAt,
    order.status,
    resolveEffectiveOrderNativeStatus(order),
    order.lastSyncError?.nativeStatus ?? null,
    order.acceptedDriverId ?? null,
    order.manualFallback.required,
    order.reconciliationJob?.reconciliationJobId ?? null,
    order.reconciliationJob?.status ?? null,
    order.lastSyncError?.failedAt ?? null,
  ]);
}

function compareOrderRevision(
  left: ForwardedOrderRecord,
  right: ForwardedOrderRecord,
): number {
  const epochDiff =
    resolveOrderOfferEpoch(left) - resolveOrderOfferEpoch(right);
  if (epochDiff !== 0) {
    return epochDiff;
  }
  return left.updatedAt.localeCompare(right.updatedAt);
}

type BoardSnapshot = {
  orders: ForwardedOrderRecord[];
  adapterHealth: AdapterHealthRecord[];
  reconciliationIssues: ForwarderReconciliationIssue[];
};

function mergeBoardSnapshot(
  current: BoardSnapshot,
  incoming: BoardSnapshot,
): BoardSnapshot {
  const currentOrdersById = new Map(
    current.orders.map((order) => [order.mirrorOrderId, order]),
  );
  const incomingOrderIds = new Set<string>();
  const mergedOrders: ForwardedOrderRecord[] = [];
  let hasOlderOrder = false;
  let incomingMaxUpdatedAt = "";

  for (const inc of incoming.orders) {
    incomingOrderIds.add(inc.mirrorOrderId);
    if (inc.updatedAt > incomingMaxUpdatedAt) {
      incomingMaxUpdatedAt = inc.updatedAt;
    }
    const cur = currentOrdersById.get(inc.mirrorOrderId);
    if (cur) {
      const cmp = compareOrderRevision(inc, cur);
      if (cmp < 0) {
        mergedOrders.push(cur);
        hasOlderOrder = true;
        continue;
      }
      if (cmp === 0 && orderRevisionKey(inc) === orderRevisionKey(cur)) {
        mergedOrders.push(cur);
        continue;
      }
    }
    mergedOrders.push(inc);
  }

  for (const cur of current.orders) {
    if (
      !incomingOrderIds.has(cur.mirrorOrderId) &&
      (hasOlderOrder ||
        (incoming.orders.length > 0 && cur.updatedAt > incomingMaxUpdatedAt))
    ) {
      mergedOrders.push(cur);
    }
  }

  const sortedOrders = sortOrders(mergedOrders);
  const mergedOrdersById = new Map(
    sortedOrders.map((order) => [order.mirrorOrderId, order]),
  );

  const currentHealthByPlatform = new Map(
    current.adapterHealth.map((item) => [item.platformCode, item]),
  );
  const mergedHealth: AdapterHealthRecord[] = [];
  const incomingPlatforms = new Set<string>();
  for (const inc of incoming.adapterHealth) {
    incomingPlatforms.add(inc.platformCode);
    const cur = currentHealthByPlatform.get(inc.platformCode);
    if (
      cur?.lastCheckedAt &&
      inc.lastCheckedAt &&
      inc.lastCheckedAt < cur.lastCheckedAt
    ) {
      mergedHealth.push(cur);
    } else {
      mergedHealth.push(inc);
    }
  }
  for (const cur of current.adapterHealth) {
    if (!incomingPlatforms.has(cur.platformCode) && hasOlderOrder) {
      mergedHealth.push(cur);
    }
  }

  const isQueuedIssue = (issue: ForwarderReconciliationIssue) => {
    const order = mergedOrdersById.get(issue.mirrorOrderId);
    if (!order) return true;
    return (
      order.reconciliationJob?.status === "queued" &&
      order.reconciliationJob.reconciliationJobId ===
        issue.reconciliationJob.reconciliationJobId
    );
  };

  const mergedIssuesById = new Map<string, ForwarderReconciliationIssue>();
  const primaryIssues = hasOlderOrder
    ? current.reconciliationIssues
    : incoming.reconciliationIssues;
  const secondaryIssues = hasOlderOrder
    ? incoming.reconciliationIssues
    : current.reconciliationIssues;

  for (const issue of primaryIssues) {
    if (isQueuedIssue(issue)) {
      mergedIssuesById.set(issue.mirrorOrderId, issue);
    }
  }
  for (const issue of secondaryIssues) {
    if (!mergedIssuesById.has(issue.mirrorOrderId) && isQueuedIssue(issue)) {
      if (hasOlderOrder || mergedOrdersById.has(issue.mirrorOrderId)) {
        mergedIssuesById.set(issue.mirrorOrderId, issue);
      }
    }
  }

  return {
    orders: sortedOrders,
    adapterHealth: sortAdapterHealth(mergedHealth),
    reconciliationIssues: sortReconciliationIssues([
      ...mergedIssuesById.values(),
    ]),
  };
}

function isTerminalStatus(status: ForwardedOrderStatus) {
  return (
    status === "confirmed_by_platform" ||
    status === "completed_synced" ||
    status === "lost_race" ||
    status === "cancelled_by_platform"
  );
}

function needsAttention(order: ForwardedOrderRecord) {
  return (
    order.status === "accept_pending" ||
    order.status === "sync_failed" ||
    order.manualFallback.required ||
    order.reconciliationJob?.status === "queued"
  );
}

function pickInitialOrderId(
  orders: ForwardedOrderRecord[],
  preferredOrderId?: string,
) {
  if (
    preferredOrderId &&
    orders.some((order) => order.mirrorOrderId === preferredOrderId)
  ) {
    return preferredOrderId;
  }
  const attentionOrder = orders.find(needsAttention);
  return attentionOrder?.mirrorOrderId ?? orders[0]?.mirrorOrderId ?? null;
}

function parseJsonRecord(
  value: string,
): { ok: true; value?: Record<string, unknown> } | { ok: false } {
  if (!value.trim()) {
    return { ok: true };
  }

  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
      return { ok: false };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false };
  }
}

function getPlatformDisplayName(platformCode: string) {
  return PLATFORM_CODE_REGISTRY[
    platformCode as keyof typeof PLATFORM_CODE_REGISTRY
  ]?.displayName;
}

function getPlatformShortCode(platformCode: string) {
  const compact = platformCode.replace(/[^a-z0-9]/gi, "").toUpperCase();
  return compact.slice(0, 4) || platformCode.slice(0, 4).toUpperCase();
}

function getPlatformSwatch(platformCode: string): {
  background: string;
  color: string;
} {
  switch (platformCode) {
    case "grab_taiwan":
      return { background: "#dcfce7", color: "#15803d" };
    case "uber":
      return { background: "#e2e8f0", color: "#0f172a" };
    case "grab":
      return { background: "#ecfccb", color: "#3f6212" };
    case "line-taxi":
      return { background: "#dbeafe", color: "#1d4ed8" };
    default:
      return { background: "#f1f5f9", color: "#334155" };
  }
}

function getForwardedStatusVariant(status: ForwardedOrderStatus): BadgeVariant {
  switch (status) {
    case "received":
      return "gray";
    case "broadcasted":
      return "blue";
    case "accept_pending":
      return "yellow";
    case "confirmed_by_platform":
      return "green";
    case "completed_synced":
      return "green";
    case "lost_race":
      return "gray";
    case "cancelled_by_platform":
      return "gray";
    case "sync_failed":
      return "red";
    default:
      return "gray";
  }
}

function getAdapterHealthVariant(
  status: AdapterHealthRecord["status"],
): BadgeVariant {
  switch (status) {
    case "healthy":
      return "green";
    case "degraded":
      return "yellow";
    case "down":
      return "red";
    default:
      return "gray";
  }
}

function matchesFilter(order: ForwardedOrderRecord, filter: ForwardedFilter) {
  switch (filter) {
    case "all":
      return true;
    case "attention":
      return needsAttention(order);
    case "broadcasted":
      return order.status === "broadcasted";
    case "accept_pending":
      return order.status === "accept_pending";
    case "sync_failed":
      return order.status === "sync_failed";
    case "terminal":
      return isTerminalStatus(order.status);
  }
}

function formatRelativeTime(locale: "en" | "zh", iso: string | null) {
  if (!iso) {
    return translate("common.unknown", locale);
  }

  const millis = Date.parse(iso);
  if (!Number.isFinite(millis)) {
    return iso;
  }

  const diffSeconds = Math.round((millis - Date.now()) / 1000);
  const absSeconds = Math.abs(diffSeconds);
  const formatter = new Intl.RelativeTimeFormat(
    locale === "zh" ? "zh-TW" : "en-US",
    { numeric: "auto" },
  );

  if (absSeconds < 60) {
    return formatter.format(diffSeconds, "second");
  }
  if (absSeconds < 3600) {
    return formatter.format(Math.round(diffSeconds / 60), "minute");
  }
  if (absSeconds < 86400) {
    return formatter.format(Math.round(diffSeconds / 3600), "hour");
  }
  return formatter.format(Math.round(diffSeconds / 86400), "day");
}

function formatDateTime(locale: "en" | "zh", iso: string | null) {
  if (!iso) {
    return translate("common.dash", locale);
  }

  return new Date(iso).toLocaleString(locale === "zh" ? "zh-TW" : "en-US", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
  });
}

function buildFilterCount(
  orders: ForwardedOrderRecord[],
  filter: ForwardedFilter,
) {
  return orders.filter((order) => matchesFilter(order, filter)).length;
}

function buttonStyle({
  primary = false,
  warning = false,
  danger = false,
  disabled = false,
  full = false,
}: {
  primary?: boolean;
  warning?: boolean;
  danger?: boolean;
  disabled?: boolean;
  full?: boolean;
}): CSSProperties {
  let background = "#ffffff";
  let border = "#cbd5e1";
  let color = "#334155";

  if (primary) {
    background = "#0f172a";
    border = "#0f172a";
    color = "#ffffff";
  } else if (warning) {
    background = "#fff7ed";
    border = "#fdba74";
    color = "#9a3412";
  } else if (danger) {
    background = "#fff1f2";
    border = "#fda4af";
    color = "#be123c";
  }

  if (disabled) {
    background = "#e2e8f0";
    border = "#e2e8f0";
    color = "#94a3b8";
  }

  return {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "6px",
    width: full ? "100%" : undefined,
    borderRadius: "10px",
    border: `1px solid ${border}`,
    background,
    color,
    padding: "10px 12px",
    fontSize: "13px",
    fontWeight: 600,
    cursor: disabled ? "not-allowed" : "pointer",
  };
}

function fieldStyle(): CSSProperties {
  return {
    width: "100%",
    borderRadius: "10px",
    border: "1px solid #cbd5e1",
    padding: "10px 12px",
    fontSize: "13px",
    color: "#0f172a",
    boxSizing: "border-box",
    background: "#ffffff",
  };
}

function PanelField({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <label
      style={{
        display: "grid",
        gap: "6px",
        fontSize: "12px",
        color: "#475569",
      }}
    >
      <span>{label}</span>
      {children}
    </label>
  );
}

function SectionTitle({
  title,
  subtitle,
}: {
  title: string;
  subtitle?: string;
}) {
  return (
    <div style={{ display: "grid", gap: "4px" }}>
      <div style={{ fontSize: "13px", fontWeight: 700, color: "#0f172a" }}>
        {title}
      </div>
      {subtitle && (
        <div style={{ fontSize: "12px", color: "#64748b" }}>{subtitle}</div>
      )}
    </div>
  );
}

function DetailRow({
  label,
  value,
  accent = false,
}: {
  label: string;
  value: React.ReactNode;
  accent?: boolean;
}) {
  return (
    <div
      style={{
        display: "flex",
        justifyContent: "space-between",
        gap: "12px",
        alignItems: "flex-start",
        fontSize: "12.5px",
      }}
    >
      <span style={{ color: "#64748b" }}>{label}</span>
      <span
        style={{
          color: accent ? "#1d4ed8" : "#0f172a",
          fontWeight: 600,
          textAlign: "right",
          lineHeight: 1.45,
        }}
      >
        {value}
      </span>
    </div>
  );
}

function PlatformBadge({ platformCode }: { platformCode: string }) {
  const swatch = getPlatformSwatch(platformCode);
  const displayName = getPlatformDisplayName(platformCode) ?? platformCode;

  return (
    <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
      <div
        style={{
          width: "34px",
          height: "34px",
          borderRadius: "10px",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: swatch.background,
          color: swatch.color,
          fontSize: "11px",
          fontWeight: 800,
          letterSpacing: "0.06em",
        }}
      >
        {getPlatformShortCode(platformCode)}
      </div>
      <div style={{ display: "grid", gap: "2px" }}>
        <span style={{ fontSize: "13px", fontWeight: 700, color: "#0f172a" }}>
          {displayName}
        </span>
        <span
          style={{
            fontSize: "11px",
            color: "#64748b",
            fontFamily:
              "ui-monospace, SFMono-Regular, SFMono-Regular, Menlo, monospace",
          }}
        >
          {platformCode}
        </span>
      </div>
    </div>
  );
}

export function ForwardedOrderBoard({
  initialOrders,
  initialAdapterHealth,
  initialReconciliationIssues,
  focusOrderId,
}: ForwardedOrderBoardProps) {
  const client = getOpsClient();
  const { locale, t } = useTranslation();
  const [orders, setOrders] = useState(() => sortOrders(initialOrders));
  const [adapterHealth, setAdapterHealth] = useState(() =>
    sortAdapterHealth(initialAdapterHealth),
  );
  const [reconciliationIssues, setReconciliationIssues] = useState(() =>
    sortReconciliationIssues(initialReconciliationIssues),
  );
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(() =>
    pickInitialOrderId(sortOrders(initialOrders), focusOrderId),
  );
  const [filter, setFilter] = useState<ForwardedFilter>("all");
  const [searchValue, setSearchValue] = useState("");
  const deferredSearch = useDeferredValue(searchValue.trim().toLowerCase());
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [draftTarget, setDraftTarget] = useState<{
    mode: ActionMode;
    mirrorOrderId: string;
    revisionKey: string;
  } | null>(null);
  const [submittingByOrderId, setSubmittingByOrderId] = useState<
    Record<string, SubmittingAction>
  >({});
  const [refreshing, setRefreshing] = useState(false);
  const ordersRef = useRef<ForwardedOrderRecord[]>(orders);
  const adapterHealthRef = useRef<AdapterHealthRecord[]>(adapterHealth);
  const reconciliationIssuesRef =
    useRef<ForwarderReconciliationIssue[]>(reconciliationIssues);
  const didSyncInitialPropsRef = useRef(false);
  const prevFocusOrderIdRef = useRef<string | undefined>(focusOrderId);
  const selectedOrderIdRef = useRef<string | null>(selectedOrderId);
  const selectionVersionRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const foregroundRefreshCountRef = useRef(0);
  const submitSeqRef = useRef(0);
  const submittingByOrderIdRef = useRef<Record<string, SubmittingAction>>({});
  const [syncDraft, setSyncDraft] = useState<SyncDraft>(EMPTY_SYNC_DRAFT);
  const [manualFallbackDraft, setManualFallbackDraft] =
    useState<ManualFallbackDraft>(EMPTY_MANUAL_FALLBACK_DRAFT);
  const [syncErrorDraft, setSyncErrorDraft] = useState<SyncErrorDraft>(
    EMPTY_SYNC_ERROR_DRAFT,
  );
  const [reconciliationDraft, setReconciliationDraft] =
    useState<ReconciliationDraft>(EMPTY_RECONCILIATION_DRAFT);

  function beginOrderSubmit(mirrorOrderId: string, mode: ActionMode): number {
    const requestSeq = ++submitSeqRef.current;
    const nextEntry: SubmittingAction = { mode, requestSeq };
    submittingByOrderIdRef.current = {
      ...submittingByOrderIdRef.current,
      [mirrorOrderId]: nextEntry,
    };
    setSubmittingByOrderId((current) => ({
      ...current,
      [mirrorOrderId]: nextEntry,
    }));
    return requestSeq;
  }

  function endOrderSubmit(mirrorOrderId: string, requestSeq: number) {
    if (
      submittingByOrderIdRef.current[mirrorOrderId]?.requestSeq === requestSeq
    ) {
      const next = { ...submittingByOrderIdRef.current };
      delete next[mirrorOrderId];
      submittingByOrderIdRef.current = next;
    }
    setSubmittingByOrderId((current) => {
      if (current[mirrorOrderId]?.requestSeq !== requestSeq) {
        return current;
      }
      const next = { ...current };
      delete next[mirrorOrderId];
      return next;
    });
  }

  function resetDrafts() {
    setSyncDraft(EMPTY_SYNC_DRAFT);
    setManualFallbackDraft(EMPTY_MANUAL_FALLBACK_DRAFT);
    setSyncErrorDraft(EMPTY_SYNC_ERROR_DRAFT);
    setReconciliationDraft(EMPTY_RECONCILIATION_DRAFT);
  }

  function closeActionForm() {
    setDraftTarget(null);
    resetDrafts();
  }

  function selectOrder(nextOrderId: string | null) {
    if (nextOrderId === selectedOrderIdRef.current) {
      return;
    }
    selectionVersionRef.current += 1;
    selectedOrderIdRef.current = nextOrderId;
    setSelectedOrderId(nextOrderId);
    setDraftTarget(null);
    resetDrafts();
    setError(null);
    setNotice(null);
  }

  const metrics = useMemo(() => {
    const active = orders.filter(
      (order) => !isTerminalStatus(order.status),
    ).length;
    const broadcasted = orders.filter(
      (order) => order.status === "broadcasted",
    ).length;
    const waitingPlatform = orders.filter(
      (order) => order.status === "accept_pending",
    ).length;
    const syncFailed = orders.filter(
      (order) => order.status === "sync_failed",
    ).length;
    const openReconciliation = reconciliationIssues.length;
    const manualFallback = orders.filter(
      (order) => order.manualFallback.required,
    ).length;
    return {
      active,
      broadcasted,
      waitingPlatform,
      syncFailed,
      openReconciliation,
      manualFallback,
    };
  }, [orders, reconciliationIssues]);

  const visibleOrders = useMemo(() => {
    return orders.filter((order) => {
      if (!matchesFilter(order, filter)) {
        return false;
      }

      if (!deferredSearch) {
        return true;
      }

      const haystack = [
        order.mirrorOrderId,
        order.externalOrderId,
        order.platformCode,
        getPlatformDisplayName(order.platformCode) ?? "",
        order.acceptedDriverId ?? "",
        resolveEffectiveOrderNativeStatus(order) ?? "",
        ...order.candidateDriverIds,
      ]
        .join(" ")
        .toLowerCase();

      return haystack.includes(deferredSearch);
    });
  }, [deferredSearch, filter, orders]);

  const selectedOrder = useMemo(
    () =>
      orders.find((order) => order.mirrorOrderId === selectedOrderId) ?? null,
    [orders, selectedOrderId],
  );

  // A row change or a newer server revision must not inherit a pending form.
  const actionMode =
    draftTarget &&
    selectedOrder?.mirrorOrderId === draftTarget.mirrorOrderId &&
    orderRevisionKey(selectedOrder) === draftTarget.revisionKey
      ? draftTarget.mode
      : null;

  const selectedOrderSubmitting = selectedOrder
    ? (submittingByOrderId[selectedOrder.mirrorOrderId] ?? null)
    : null;
  const isSelectedOrderSubmitting = Boolean(selectedOrderSubmitting);
  const actionsDisabled = refreshing || isSelectedOrderSubmitting;

  const statusLabel = (status: ForwardedOrderStatus) =>
    status === "completed_synced"
      ? formatOpsCodeLabel(locale, status)
      : t(`dispatch.forwarded.status.${status}`);

  useEffect(() => {
    selectedOrderIdRef.current = selectedOrderId;
  }, [selectedOrderId]);

  useEffect(() => {
    if (!didSyncInitialPropsRef.current) {
      didSyncInitialPropsRef.current = true;
      return;
    }
    const merged = mergeBoardSnapshot(
      {
        orders: ordersRef.current,
        adapterHealth: adapterHealthRef.current,
        reconciliationIssues: reconciliationIssuesRef.current,
      },
      {
        orders: initialOrders,
        adapterHealth: initialAdapterHealth,
        reconciliationIssues: initialReconciliationIssues,
      },
    );
    ordersRef.current = merged.orders;
    adapterHealthRef.current = merged.adapterHealth;
    reconciliationIssuesRef.current = merged.reconciliationIssues;
    setOrders(merged.orders);
    setAdapterHealth(merged.adapterHealth);
    setReconciliationIssues(merged.reconciliationIssues);

    if (focusOrderId !== prevFocusOrderIdRef.current) {
      prevFocusOrderIdRef.current = focusOrderId;
      if (
        focusOrderId &&
        focusOrderId !== selectedOrderIdRef.current &&
        merged.orders.some((order) => order.mirrorOrderId === focusOrderId)
      ) {
        selectionVersionRef.current += 1;
        selectedOrderIdRef.current = focusOrderId;
        setSelectedOrderId(focusOrderId);
        setDraftTarget(null);
        setSyncDraft(EMPTY_SYNC_DRAFT);
        setManualFallbackDraft(EMPTY_MANUAL_FALLBACK_DRAFT);
        setSyncErrorDraft(EMPTY_SYNC_ERROR_DRAFT);
        setReconciliationDraft(EMPTY_RECONCILIATION_DRAFT);
        setError(null);
        setNotice(null);
      }
    }
  }, [
    focusOrderId,
    initialAdapterHealth,
    initialOrders,
    initialReconciliationIssues,
  ]);

  useEffect(() => {
    if (
      draftTarget &&
      (!selectedOrder ||
        selectedOrder.mirrorOrderId !== draftTarget.mirrorOrderId ||
        orderRevisionKey(selectedOrder) !== draftTarget.revisionKey)
    ) {
      setDraftTarget(null);
      resetDrafts();
    }
  }, [draftTarget, selectedOrder]);

  useEffect(() => {
    if (selectedOrderId && selectedOrder) {
      return;
    }

    const nextOrderId = pickInitialOrderId(
      visibleOrders,
      selectedOrderId ?? undefined,
    );
    if (nextOrderId) {
      selectOrder(nextOrderId);
      return;
    }

    if (!visibleOrders.length) {
      selectOrder(pickInitialOrderId(orders));
    }
  }, [orders, selectedOrder, selectedOrderId, visibleOrders]);

  async function listAdapterHealth() {
    const response = await client.get<{ items: AdapterHealthRecord[] }>(
      "/api/forwarder/adapters/health",
    );
    return response.items ?? [];
  }

  async function refreshBoard(options?: { background?: boolean }) {
    const background = options?.background ?? false;
    const refreshSeq = ++refreshSeqRef.current;
    const refreshSelectionVersion = selectionVersionRef.current;
    if (!background) {
      foregroundRefreshCountRef.current += 1;
      setRefreshing(true);
      setError(null);
    }

    try {
      const [nextOrders, nextAdapterHealth, nextReconciliationIssues] =
        await Promise.all([
          client.listForwarderOrders(),
          listAdapterHealth(),
          client.listForwarderReconciliationIssues(),
        ]);

      if (refreshSeq !== refreshSeqRef.current) {
        return;
      }

      const merged = mergeBoardSnapshot(
        {
          orders: ordersRef.current,
          adapterHealth: adapterHealthRef.current,
          reconciliationIssues: reconciliationIssuesRef.current,
        },
        {
          orders: nextOrders,
          adapterHealth: nextAdapterHealth,
          reconciliationIssues: nextReconciliationIssues,
        },
      );
      ordersRef.current = merged.orders;
      adapterHealthRef.current = merged.adapterHealth;
      reconciliationIssuesRef.current = merged.reconciliationIssues;
      const currentOrderId = selectedOrderIdRef.current;
      const nextOrderId = pickInitialOrderId(
        merged.orders,
        currentOrderId ?? undefined,
      );

      setOrders(merged.orders);
      setAdapterHealth(merged.adapterHealth);
      setReconciliationIssues(merged.reconciliationIssues);
      if (nextOrderId !== currentOrderId) {
        selectionVersionRef.current += 1;
        selectedOrderIdRef.current = nextOrderId;
        setSelectedOrderId(nextOrderId);
        setDraftTarget(null);
        resetDrafts();
        if (!background) {
          setError(null);
          setNotice(null);
        }
      }
    } catch (refreshError) {
      if (
        !background &&
        refreshSeq === refreshSeqRef.current &&
        selectionVersionRef.current === refreshSelectionVersion
      ) {
        setError(
          refreshError instanceof Error
            ? refreshError.message
            : t("dispatch.forwarded.message.refreshFailed"),
        );
      }
    } finally {
      if (!background) {
        foregroundRefreshCountRef.current = Math.max(
          0,
          foregroundRefreshCountRef.current - 1,
        );
        if (foregroundRefreshCountRef.current === 0) {
          setRefreshing(false);
        }
      }
    }
  }

  function getActiveDraftOrder(expectedMode: ActionMode) {
    if (
      !selectedOrder ||
      !draftTarget ||
      draftTarget.mode !== expectedMode ||
      draftTarget.mirrorOrderId !== selectedOrder.mirrorOrderId ||
      draftTarget.revisionKey !== orderRevisionKey(selectedOrder) ||
      Boolean(submittingByOrderId[selectedOrder.mirrorOrderId]) ||
      Boolean(submittingByOrderIdRef.current[selectedOrder.mirrorOrderId])
    ) {
      return null;
    }
    return selectedOrder;
  }

  function openAction(mode: ActionMode) {
    if (
      !selectedOrder ||
      actionsDisabled ||
      Boolean(submittingByOrderIdRef.current[selectedOrder.mirrorOrderId])
    ) {
      return;
    }

    setError(null);
    setNotice(null);
    resetDrafts();
    setDraftTarget({
      mode,
      mirrorOrderId: selectedOrder.mirrorOrderId,
      revisionKey: orderRevisionKey(selectedOrder),
    });

    if (mode === "sync") {
      setSyncDraft({
        nativeStatus:
          selectedOrder.status === "sync_failed"
            ? ""
            : (resolveEffectiveOrderNativeStatus(selectedOrder) ?? ""),
        payloadJson: "",
      });
      return;
    }

    if (mode === "fallback") {
      const hasActiveFallback = selectedOrder.manualFallback.required;
      setManualFallbackDraft({
        reason: hasActiveFallback
          ? (selectedOrder.manualFallback.reason ??
            selectedOrder.lastSyncError?.message ??
            "")
          : (selectedOrder.lastSyncError?.message ?? ""),
        requestedBy: hasActiveFallback
          ? selectedOrder.manualFallback.requestedBy?.trim() || "ops-console"
          : "ops-console",
        notes: hasActiveFallback
          ? (selectedOrder.manualFallback.notes ?? "")
          : "",
      });
      return;
    }

    if (mode === "error") {
      setSyncErrorDraft({
        errorCode: selectedOrder.lastSyncError?.code ?? "",
        errorMessage: selectedOrder.lastSyncError?.message ?? "",
        retryable: selectedOrder.lastSyncError?.retryable ?? true,
        nativeStatus: selectedOrder.lastSyncError?.nativeStatus ?? "",
        manualFallbackReason: selectedOrder.manualFallback.required
          ? (selectedOrder.manualFallback.reason ?? "")
          : "",
      });
      return;
    }

    const hasQueuedReconciliation =
      selectedOrder.reconciliationJob?.status === "queued";
    setReconciliationDraft({
      nativeStatus:
        selectedOrder.status === "sync_failed"
          ? ""
          : (resolveEffectiveOrderNativeStatus(selectedOrder) ?? ""),
      mismatchCount: String(
        hasQueuedReconciliation
          ? (selectedOrder.reconciliationJob?.mismatchCount ?? 0)
          : 0,
      ),
      notes: hasQueuedReconciliation
        ? (selectedOrder.reconciliationJob?.notes ??
          (selectedOrder.manualFallback.required
            ? (selectedOrder.manualFallback.notes ?? "")
            : ""))
        : "",
      payloadJson: "",
    });
  }

  async function handleSyncSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const targetOrder = getActiveDraftOrder("sync");
    if (!targetOrder) {
      return;
    }

    const nativeStatus = syncDraft.nativeStatus.trim();
    if (!nativeStatus) {
      setError(t("dispatch.forwarded.form.nativeStatusRequired"));
      return;
    }

    const payload = parseJsonRecord(syncDraft.payloadJson);
    if (!payload.ok) {
      setError(t("dispatch.forwarded.form.jsonInvalid"));
      return;
    }

    const targetOrderId = targetOrder.mirrorOrderId;
    const expectedOfferEpoch = resolveOrderOfferEpoch(targetOrder);
    const expectedUpdatedAt = targetOrder.updatedAt;
    const submitSelectionVersion = selectionVersionRef.current;
    const requestSeq = beginOrderSubmit(targetOrderId, "sync");
    setError(null);
    setNotice(null);

    try {
      await client.post(
        `/api/forwarder/orders/${encodeURIComponent(targetOrderId)}/sync-status`,
        {
          body: {
            nativeStatus,
            expectedOfferEpoch,
            expectedUpdatedAt,
            ...(payload.value ? { payload: payload.value } : {}),
          },
        },
      );
      const stillViewing =
        selectedOrderIdRef.current === targetOrderId &&
        selectionVersionRef.current === submitSelectionVersion;
      if (stillViewing) {
        setNotice(t("dispatch.forwarded.message.syncSuccess"));
        closeActionForm();
        await refreshBoard();
      } else {
        await refreshBoard({ background: true });
      }
    } catch (actionError) {
      if (
        selectedOrderIdRef.current === targetOrderId &&
        selectionVersionRef.current === submitSelectionVersion
      ) {
        setError(
          actionError instanceof Error
            ? actionError.message
            : t("dispatch.forwarded.message.actionFailed"),
        );
      }
    } finally {
      endOrderSubmit(targetOrderId, requestSeq);
    }
  }

  async function handleManualFallbackSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const targetOrder = getActiveDraftOrder("fallback");
    if (!targetOrder) {
      return;
    }

    const reason = manualFallbackDraft.reason.trim();
    if (!reason) {
      setError(t("dispatch.forwarded.form.reasonRequired"));
      return;
    }

    const targetOrderId = targetOrder.mirrorOrderId;
    const expectedOfferEpoch = resolveOrderOfferEpoch(targetOrder);
    const expectedUpdatedAt = targetOrder.updatedAt;
    const submitSelectionVersion = selectionVersionRef.current;
    const requestSeq = beginOrderSubmit(targetOrderId, "fallback");
    setError(null);
    setNotice(null);

    try {
      await client.post(
        `/api/forwarder/orders/${encodeURIComponent(targetOrderId)}/manual-fallback`,
        {
          body: {
            reason,
            expectedOfferEpoch,
            expectedUpdatedAt,
            requestedBy: manualFallbackDraft.requestedBy.trim() || null,
            notes: manualFallbackDraft.notes.trim() || null,
          },
        },
      );
      const stillViewing =
        selectedOrderIdRef.current === targetOrderId &&
        selectionVersionRef.current === submitSelectionVersion;
      if (stillViewing) {
        setNotice(t("dispatch.forwarded.message.fallbackSuccess"));
        closeActionForm();
        await refreshBoard();
      } else {
        await refreshBoard({ background: true });
      }
    } catch (actionError) {
      if (
        selectedOrderIdRef.current === targetOrderId &&
        selectionVersionRef.current === submitSelectionVersion
      ) {
        setError(
          actionError instanceof Error
            ? actionError.message
            : t("dispatch.forwarded.message.actionFailed"),
        );
      }
    } finally {
      endOrderSubmit(targetOrderId, requestSeq);
    }
  }

  async function handleSyncFailedSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const targetOrder = getActiveDraftOrder("error");
    if (!targetOrder) {
      return;
    }

    const errorCode = syncErrorDraft.errorCode.trim();
    const errorMessage = syncErrorDraft.errorMessage.trim();
    if (!errorCode || !errorMessage) {
      setError(t("dispatch.forwarded.form.syncFailureRequired"));
      return;
    }

    const targetOrderId = targetOrder.mirrorOrderId;
    const expectedOfferEpoch = resolveOrderOfferEpoch(targetOrder);
    const expectedUpdatedAt = targetOrder.updatedAt;
    const submitSelectionVersion = selectionVersionRef.current;
    const requestSeq = beginOrderSubmit(targetOrderId, "error");
    setError(null);
    setNotice(null);

    try {
      await client.post(
        `/api/forwarder/orders/${encodeURIComponent(targetOrderId)}/sync-failed`,
        {
          body: {
            errorCode,
            errorMessage,
            expectedOfferEpoch,
            expectedUpdatedAt,
            retryable: syncErrorDraft.retryable,
            nativeStatus: syncErrorDraft.nativeStatus.trim() || undefined,
            manualFallbackReason:
              syncErrorDraft.manualFallbackReason.trim() || undefined,
          },
        },
      );
      const stillViewing =
        selectedOrderIdRef.current === targetOrderId &&
        selectionVersionRef.current === submitSelectionVersion;
      if (stillViewing) {
        setNotice(t("dispatch.forwarded.message.syncFailedSuccess"));
        closeActionForm();
        await refreshBoard();
      } else {
        await refreshBoard({ background: true });
      }
    } catch (actionError) {
      if (
        selectedOrderIdRef.current === targetOrderId &&
        selectionVersionRef.current === submitSelectionVersion
      ) {
        setError(
          actionError instanceof Error
            ? actionError.message
            : t("dispatch.forwarded.message.actionFailed"),
        );
      }
    } finally {
      endOrderSubmit(targetOrderId, requestSeq);
    }
  }

  async function handleReconciliationSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const targetOrder = getActiveDraftOrder("reconcile");
    if (!targetOrder) {
      return;
    }

    const nativeStatus = reconciliationDraft.nativeStatus.trim();
    const mismatchCount = Number(reconciliationDraft.mismatchCount);
    if (!nativeStatus) {
      setError(t("dispatch.forwarded.form.nativeStatusRequired"));
      return;
    }
    if (!Number.isFinite(mismatchCount) || mismatchCount < 0) {
      setError(t("dispatch.forwarded.form.mismatchCountRequired"));
      return;
    }

    const payload = parseJsonRecord(reconciliationDraft.payloadJson);
    if (!payload.ok) {
      setError(t("dispatch.forwarded.form.jsonInvalid"));
      return;
    }

    const targetOrderId = targetOrder.mirrorOrderId;
    const expectedOfferEpoch = resolveOrderOfferEpoch(targetOrder);
    const expectedUpdatedAt = targetOrder.updatedAt;
    const expectedReconciliationJobId =
      targetOrder.reconciliationJob?.reconciliationJobId;
    const submitSelectionVersion = selectionVersionRef.current;
    const requestSeq = beginOrderSubmit(targetOrderId, "reconcile");
    setError(null);
    setNotice(null);

    try {
      await client.post(
        `/api/forwarder/orders/${encodeURIComponent(targetOrderId)}/reconciliation/complete`,
        {
          body: {
            nativeStatus,
            mismatchCount,
            expectedOfferEpoch,
            expectedUpdatedAt,
            ...(expectedReconciliationJobId
              ? { expectedReconciliationJobId }
              : {}),
            notes: reconciliationDraft.notes.trim() || undefined,
            ...(payload.value ? { payload: payload.value } : {}),
          },
        },
      );
      const stillViewing =
        selectedOrderIdRef.current === targetOrderId &&
        selectionVersionRef.current === submitSelectionVersion;
      if (stillViewing) {
        setNotice(t("dispatch.forwarded.message.reconciliationSuccess"));
        closeActionForm();
        await refreshBoard();
      } else {
        await refreshBoard({ background: true });
      }
    } catch (actionError) {
      if (
        selectedOrderIdRef.current === targetOrderId &&
        selectionVersionRef.current === submitSelectionVersion
      ) {
        setError(
          actionError instanceof Error
            ? actionError.message
            : t("dispatch.forwarded.message.actionFailed"),
        );
      }
    } finally {
      endOrderSubmit(targetOrderId, requestSeq);
    }
  }

  return (
    <div style={{ display: "grid", gap: "20px" }}>
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: "8px",
        }}
      >
        <Link href="/dispatch" style={buttonStyle({ primary: true })}>
          {t("dispatch.view.forwarded")}
        </Link>
        <Link href="/dispatch?view=owned" style={buttonStyle({})}>
          {t("dispatch.view.owned")}
        </Link>
        <Link href="/revenue" style={buttonStyle({})}>
          {t("dispatch.view.revenue")}
        </Link>
        <Link href="/contracts" style={buttonStyle({})}>
          {t("dispatch.view.contracts")}
        </Link>
      </div>

      <div
        style={{
          background: "#eff6ff",
          border: "1px solid #bfdbfe",
          borderRadius: "12px",
          padding: "14px 16px",
          color: "#1d4ed8",
          fontSize: "13.5px",
        }}
      >
        <strong>{t("dispatch.roleBoundary")}:</strong>{" "}
        {t("dispatch.forwarded.roleBoundaryText")}
      </div>

      {error && (
        <div
          style={{
            background: "#fef2f2",
            border: "1px solid #fecaca",
            borderRadius: "12px",
            padding: "12px 16px",
            color: "#b91c1c",
            fontSize: "13px",
          }}
        >
          {error}
        </div>
      )}

      {notice && (
        <div
          style={{
            background: "#f0fdf4",
            border: "1px solid #bbf7d0",
            borderRadius: "12px",
            padding: "12px 16px",
            color: "#15803d",
            fontSize: "13px",
          }}
        >
          {notice}
        </div>
      )}

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
          gap: "16px",
        }}
      >
        <MetricCard
          label={t("dispatch.forwarded.kpi.active")}
          value={String(metrics.active)}
          accent="#0f172a"
        />
        <MetricCard
          label={t("dispatch.forwarded.kpi.broadcasted")}
          value={String(metrics.broadcasted)}
          accent="#1d4ed8"
        />
        <MetricCard
          label={t("dispatch.forwarded.kpi.awaitingPlatform")}
          value={String(metrics.waitingPlatform)}
          accent="#b45309"
        />
        <MetricCard
          label={t("dispatch.forwarded.kpi.syncFailed")}
          value={String(metrics.syncFailed)}
          accent="#b91c1c"
        />
        <MetricCard
          label={t("dispatch.forwarded.kpi.reconciliation")}
          value={String(metrics.openReconciliation)}
          accent="#9333ea"
        />
        <MetricCard
          label={t("dispatch.forwarded.kpi.manualFallback")}
          value={String(metrics.manualFallback)}
          accent="#ea580c"
        />
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "minmax(0, 1fr) minmax(320px, 380px)",
          gap: "16px",
          alignItems: "start",
        }}
      >
        <Card>
          <CardHeader
            style={{
              display: "grid",
              gap: "12px",
              background: "#fcfcfd",
            }}
          >
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: "10px",
                alignItems: "center",
                justifyContent: "space-between",
              }}
            >
              <SectionTitle
                title={t("dispatch.forwarded.table.title")}
                subtitle={t("dispatch.forwarded.showing", {
                  visible: visibleOrders.length,
                  total: orders.length,
                })}
              />
              <button
                type="button"
                disabled={refreshing}
                onClick={() => void refreshBoard()}
                style={buttonStyle({
                  primary: true,
                  disabled: refreshing,
                })}
              >
                {refreshing
                  ? t("dispatch.forwarded.action.refreshing")
                  : t("dispatch.forwarded.action.refresh")}
              </button>
            </div>

            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: "8px",
              }}
            >
              {FILTER_ORDER.map((value) => {
                const active = filter === value;
                return (
                  <button
                    key={value}
                    type="button"
                    onClick={() => setFilter(value)}
                    style={{
                      ...buttonStyle({ primary: active }),
                      padding: "8px 10px",
                    }}
                  >
                    {t(`dispatch.forwarded.filter.${value}`)}{" "}
                    <span style={{ opacity: 0.8 }}>
                      {buildFilterCount(orders, value)}
                    </span>
                  </button>
                );
              })}
            </div>

            <input
              value={searchValue}
              onChange={(event) => setSearchValue(event.target.value)}
              placeholder={t("dispatch.forwarded.search")}
              style={fieldStyle()}
            />
          </CardHeader>

          <div style={{ overflowX: "auto" }}>
            <table
              style={{
                width: "100%",
                borderCollapse: "collapse",
                fontSize: "12.5px",
              }}
            >
              <thead>
                <tr
                  style={{
                    background: "#f8fafc",
                    color: "#64748b",
                    textTransform: "uppercase",
                    letterSpacing: "0.04em",
                    fontSize: "10.5px",
                  }}
                >
                  {[
                    t("dispatch.forwarded.table.col.mirror"),
                    t("dispatch.forwarded.table.col.platform"),
                    t("dispatch.forwarded.table.col.external"),
                    t("dispatch.forwarded.table.col.status"),
                    t("dispatch.forwarded.table.col.nativeStatus"),
                    t("dispatch.forwarded.table.col.candidates"),
                    t("dispatch.forwarded.table.col.error"),
                    t("dispatch.forwarded.table.col.updated"),
                  ].map((heading) => (
                    <th
                      key={heading}
                      style={{
                        padding: "10px 12px",
                        textAlign: "left",
                        borderBottom: "1px solid #e2e8f0",
                        fontWeight: 700,
                        whiteSpace: "nowrap",
                      }}
                    >
                      {heading}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {visibleOrders.length > 0 ? (
                  visibleOrders.map((order) => {
                    const active = order.mirrorOrderId === selectedOrderId;
                    const warning = needsAttention(order);
                    return (
                      <tr
                        key={order.mirrorOrderId}
                        onClick={() => selectOrder(order.mirrorOrderId)}
                        style={{
                          cursor: "pointer",
                          background: active
                            ? "#eff6ff"
                            : warning
                              ? "#fff7ed"
                              : "#ffffff",
                          borderBottom: "1px solid #f1f5f9",
                        }}
                      >
                        <td
                          style={{
                            padding: "12px",
                            fontFamily:
                              "ui-monospace, SFMono-Regular, Menlo, monospace",
                            fontWeight: 700,
                            color: "#0f172a",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {order.mirrorOrderId}
                        </td>
                        <td style={{ padding: "12px" }}>
                          <PlatformBadge platformCode={order.platformCode} />
                        </td>
                        <td
                          style={{
                            padding: "12px",
                            fontFamily:
                              "ui-monospace, SFMono-Regular, Menlo, monospace",
                            color: "#475569",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {order.externalOrderId}
                        </td>
                        <td style={{ padding: "12px" }}>
                          <Badge
                            variant={getForwardedStatusVariant(order.status)}
                          >
                            {statusLabel(order.status)}
                          </Badge>
                        </td>
                        <td
                          style={{
                            padding: "12px",
                            color: "#475569",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {(() => {
                            const effectiveNativeStatus =
                              resolveEffectiveOrderNativeStatus(order);
                            return effectiveNativeStatus
                              ? formatOpsCodeLabel(
                                  locale,
                                  effectiveNativeStatus,
                                )
                              : t("common.dash");
                          })()}
                        </td>
                        <td style={{ padding: "12px", color: "#0f172a" }}>
                          <div style={{ display: "grid", gap: "4px" }}>
                            <span>
                              {t("dispatch.forwarded.table.candidateSummary", {
                                count: order.candidateDriverIds.length,
                              })}
                            </span>
                            <span
                              style={{
                                color: order.acceptedDriverId
                                  ? "#15803d"
                                  : "#64748b",
                                fontFamily:
                                  "ui-monospace, SFMono-Regular, Menlo, monospace",
                              }}
                            >
                              {order.acceptedDriverId ?? t("common.dash")}
                            </span>
                          </div>
                        </td>
                        <td
                          style={{
                            padding: "12px",
                            color: order.lastSyncError ? "#b91c1c" : "#94a3b8",
                          }}
                        >
                          {order.lastSyncError
                            ? `${order.lastSyncError.code}: ${order.lastSyncError.message}`
                            : t("common.dash")}
                        </td>
                        <td style={{ padding: "12px", color: "#475569" }}>
                          {formatRelativeTime(locale, order.updatedAt)}
                        </td>
                      </tr>
                    );
                  })
                ) : (
                  <tr>
                    <td
                      colSpan={8}
                      style={{
                        padding: "24px 16px",
                        textAlign: "center",
                        color: "#64748b",
                      }}
                    >
                      {t("dispatch.forwarded.empty")}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </Card>

        <Card>
          <CardHeader
            style={{
              display: "grid",
              gap: "10px",
              background: "#fcfcfd",
            }}
          >
            {selectedOrder ? (
              <>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "10px",
                  }}
                >
                  <PlatformBadge platformCode={selectedOrder.platformCode} />
                  <Badge
                    variant={getForwardedStatusVariant(selectedOrder.status)}
                  >
                    {statusLabel(selectedOrder.status)}
                  </Badge>
                </div>
                <div style={{ display: "grid", gap: "4px" }}>
                  <div
                    style={{
                      fontSize: "18px",
                      fontWeight: 800,
                      color: "#0f172a",
                      fontFamily:
                        "ui-monospace, SFMono-Regular, Menlo, monospace",
                    }}
                  >
                    {selectedOrder.mirrorOrderId}
                  </div>
                  <div style={{ fontSize: "12px", color: "#64748b" }}>
                    {selectedOrder.externalOrderId} ·{" "}
                    {formatRelativeTime(locale, selectedOrder.updatedAt)}
                  </div>
                </div>
              </>
            ) : (
              <SectionTitle
                title={t("dispatch.forwarded.detail.title")}
                subtitle={t("dispatch.forwarded.detail.selectHint")}
              />
            )}
          </CardHeader>

          <CardBody style={{ display: "grid", gap: "16px" }}>
            {selectedOrder ? (
              <>
                {selectedOrder.manualFallback.required && (
                  <div
                    style={{
                      background: "#fff7ed",
                      border: "1px solid #fdba74",
                      borderRadius: "12px",
                      padding: "12px 14px",
                      color: "#9a3412",
                      display: "grid",
                      gap: "4px",
                      fontSize: "13px",
                    }}
                  >
                    <strong>
                      {t("dispatch.forwarded.detail.manualFallbackTitle")}
                    </strong>
                    <span>
                      {selectedOrder.manualFallback.reason ??
                        t("dispatch.forwarded.detail.manualFallbackRequested")}
                    </span>
                  </div>
                )}

                <div style={{ display: "grid", gap: "10px" }}>
                  <SectionTitle
                    title={t("dispatch.forwarded.detail.summary")}
                  />
                  <DetailRow
                    label={t("dispatch.forwarded.detail.localStatus")}
                    value={statusLabel(selectedOrder.status)}
                  />
                  <DetailRow
                    label={t("dispatch.forwarded.detail.nativeStatus")}
                    value={(() => {
                      const effectiveNativeStatus =
                        resolveEffectiveOrderNativeStatus(selectedOrder);
                      return effectiveNativeStatus
                        ? formatOpsCodeLabel(locale, effectiveNativeStatus)
                        : t("common.dash");
                    })()}
                  />
                  <DetailRow
                    label={t("dispatch.forwarded.detail.candidates")}
                    value={
                      selectedOrder.candidateDriverIds.length > 0
                        ? selectedOrder.candidateDriverIds.join(", ")
                        : t("common.dash")
                    }
                    accent={selectedOrder.candidateDriverIds.length > 0}
                  />
                  <DetailRow
                    label={t("dispatch.forwarded.detail.acceptedDriver")}
                    value={selectedOrder.acceptedDriverId ?? t("common.dash")}
                    accent={Boolean(selectedOrder.acceptedDriverId)}
                  />
                  <DetailRow
                    label={t("dispatch.forwarded.detail.fareAuthority")}
                    value={t("dispatch.forwarded.detail.externalPlatform")}
                  />
                  <DetailRow
                    label={t("dispatch.forwarded.detail.settlementAuthority")}
                    value={t("dispatch.forwarded.detail.externalPlatform")}
                  />
                  <DetailRow
                    label={t("dispatch.forwarded.detail.ledgerMode")}
                    value={t("dispatch.forwarded.detail.shadowOnly")}
                  />
                  <DetailRow
                    label={t("dispatch.forwarded.detail.reconciliation")}
                    value={
                      selectedOrder.reconciliationJob
                        ? `${formatOpsCodeLabel(locale, selectedOrder.reconciliationJob.reason)} · ${formatOpsCodeLabel(locale, selectedOrder.reconciliationJob.status)}`
                        : t("dispatch.forwarded.detail.none")
                    }
                  />
                  <DetailRow
                    label={t("dispatch.forwarded.detail.updatedAt")}
                    value={formatDateTime(locale, selectedOrder.updatedAt)}
                  />
                </div>

                {selectedOrder.lastSyncError && (
                  <div
                    style={{
                      display: "grid",
                      gap: "8px",
                      background: "#fff1f2",
                      border: "1px solid #fecdd3",
                      borderRadius: "12px",
                      padding: "12px 14px",
                    }}
                  >
                    <SectionTitle
                      title={t("dispatch.forwarded.detail.lastSyncError")}
                      subtitle={`${selectedOrder.lastSyncError.code} · ${formatDateTime(locale, selectedOrder.lastSyncError.failedAt)}`}
                    />
                    <div style={{ fontSize: "13px", color: "#881337" }}>
                      {selectedOrder.lastSyncError.message}
                    </div>
                    <div style={{ fontSize: "12px", color: "#9f1239" }}>
                      {selectedOrder.lastSyncError.retryable
                        ? t("dispatch.forwarded.detail.retryable")
                        : t("dispatch.forwarded.detail.notRetryable")}
                    </div>
                  </div>
                )}

                <div style={{ display: "grid", gap: "10px" }}>
                  <SectionTitle
                    title={t("dispatch.forwarded.action.title")}
                    subtitle={t("dispatch.forwarded.action.subtitle")}
                  />
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "1fr",
                      gap: "8px",
                    }}
                  >
                    <button
                      type="button"
                      disabled={actionsDisabled}
                      onClick={() => openAction("sync")}
                      style={buttonStyle({
                        primary: true,
                        disabled: actionsDisabled,
                        full: true,
                      })}
                    >
                      {t("dispatch.forwarded.action.syncStatus")}
                    </button>
                    <div style={{ display: "flex", gap: "8px" }}>
                      <button
                        type="button"
                        disabled={actionsDisabled}
                        onClick={() => openAction("fallback")}
                        style={buttonStyle({
                          warning: true,
                          disabled: actionsDisabled,
                          full: true,
                        })}
                      >
                        {t("dispatch.forwarded.action.manualFallback")}
                      </button>
                      <button
                        type="button"
                        disabled={actionsDisabled}
                        onClick={() => openAction("error")}
                        style={buttonStyle({
                          danger: true,
                          disabled: actionsDisabled,
                          full: true,
                        })}
                      >
                        {t("dispatch.forwarded.action.markSyncFailed")}
                      </button>
                    </div>
                    {selectedOrder.reconciliationJob?.status === "queued" && (
                      <button
                        type="button"
                        disabled={actionsDisabled}
                        onClick={() => openAction("reconcile")}
                        style={buttonStyle({
                          disabled: actionsDisabled,
                          full: true,
                        })}
                      >
                        {t("dispatch.forwarded.action.completeReconciliation")}
                      </button>
                    )}
                  </div>
                </div>

                {actionMode === "sync" && (
                  <form
                    onSubmit={handleSyncSubmit}
                    style={{ display: "grid", gap: "10px" }}
                  >
                    <SectionTitle
                      title={t("dispatch.forwarded.action.syncStatus")}
                    />
                    <PanelField
                      label={t("dispatch.forwarded.form.nativeStatus")}
                    >
                      <input
                        list="forwarded-native-status-options"
                        value={syncDraft.nativeStatus}
                        onChange={(event) =>
                          setSyncDraft((current) => ({
                            ...current,
                            nativeStatus: event.target.value,
                          }))
                        }
                        style={fieldStyle()}
                      />
                    </PanelField>
                    <PanelField
                      label={t("dispatch.forwarded.form.payloadJson")}
                    >
                      <textarea
                        value={syncDraft.payloadJson}
                        onChange={(event) =>
                          setSyncDraft((current) => ({
                            ...current,
                            payloadJson: event.target.value,
                          }))
                        }
                        style={{
                          ...fieldStyle(),
                          minHeight: "96px",
                          resize: "vertical",
                        }}
                      />
                    </PanelField>
                    <FormButtons
                      busy={selectedOrderSubmitting?.mode === "sync"}
                      busyLabel={t("dispatch.forwarded.action.submitting")}
                      submitLabel={t("dispatch.forwarded.form.submit")}
                      cancelLabel={t("dispatch.forwarded.form.cancel")}
                      onCancel={closeActionForm}
                    />
                  </form>
                )}

                {actionMode === "fallback" && (
                  <form
                    onSubmit={handleManualFallbackSubmit}
                    style={{ display: "grid", gap: "10px" }}
                  >
                    <SectionTitle
                      title={t("dispatch.forwarded.action.manualFallback")}
                    />
                    <PanelField label={t("dispatch.forwarded.form.reason")}>
                      <input
                        value={manualFallbackDraft.reason}
                        onChange={(event) =>
                          setManualFallbackDraft((current) => ({
                            ...current,
                            reason: event.target.value,
                          }))
                        }
                        style={fieldStyle()}
                      />
                    </PanelField>
                    <PanelField
                      label={t("dispatch.forwarded.form.requestedBy")}
                    >
                      <input
                        value={manualFallbackDraft.requestedBy}
                        onChange={(event) =>
                          setManualFallbackDraft((current) => ({
                            ...current,
                            requestedBy: event.target.value,
                          }))
                        }
                        style={fieldStyle()}
                      />
                    </PanelField>
                    <PanelField label={t("dispatch.forwarded.form.notes")}>
                      <textarea
                        value={manualFallbackDraft.notes}
                        onChange={(event) =>
                          setManualFallbackDraft((current) => ({
                            ...current,
                            notes: event.target.value,
                          }))
                        }
                        style={{
                          ...fieldStyle(),
                          minHeight: "96px",
                          resize: "vertical",
                        }}
                      />
                    </PanelField>
                    <FormButtons
                      busy={selectedOrderSubmitting?.mode === "fallback"}
                      busyLabel={t("dispatch.forwarded.action.submitting")}
                      submitLabel={t("dispatch.forwarded.form.submit")}
                      cancelLabel={t("dispatch.forwarded.form.cancel")}
                      onCancel={closeActionForm}
                    />
                  </form>
                )}

                {actionMode === "error" && (
                  <form
                    onSubmit={handleSyncFailedSubmit}
                    style={{ display: "grid", gap: "10px" }}
                  >
                    <SectionTitle
                      title={t("dispatch.forwarded.action.markSyncFailed")}
                    />
                    <PanelField label={t("dispatch.forwarded.form.errorCode")}>
                      <input
                        value={syncErrorDraft.errorCode}
                        onChange={(event) =>
                          setSyncErrorDraft((current) => ({
                            ...current,
                            errorCode: event.target.value,
                          }))
                        }
                        style={fieldStyle()}
                      />
                    </PanelField>
                    <PanelField
                      label={t("dispatch.forwarded.form.errorMessage")}
                    >
                      <textarea
                        value={syncErrorDraft.errorMessage}
                        onChange={(event) =>
                          setSyncErrorDraft((current) => ({
                            ...current,
                            errorMessage: event.target.value,
                          }))
                        }
                        style={{
                          ...fieldStyle(),
                          minHeight: "84px",
                          resize: "vertical",
                        }}
                      />
                    </PanelField>
                    <PanelField
                      label={t("dispatch.forwarded.form.nativeStatus")}
                    >
                      <input
                        list="forwarded-native-status-options"
                        value={syncErrorDraft.nativeStatus}
                        onChange={(event) =>
                          setSyncErrorDraft((current) => ({
                            ...current,
                            nativeStatus: event.target.value,
                          }))
                        }
                        style={fieldStyle()}
                      />
                    </PanelField>
                    <PanelField
                      label={t("dispatch.forwarded.form.manualFallbackReason")}
                    >
                      <input
                        value={syncErrorDraft.manualFallbackReason}
                        onChange={(event) =>
                          setSyncErrorDraft((current) => ({
                            ...current,
                            manualFallbackReason: event.target.value,
                          }))
                        }
                        style={fieldStyle()}
                      />
                    </PanelField>
                    <label
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "8px",
                        fontSize: "12px",
                        color: "#475569",
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={syncErrorDraft.retryable}
                        onChange={(event) =>
                          setSyncErrorDraft((current) => ({
                            ...current,
                            retryable: event.target.checked,
                          }))
                        }
                      />
                      {t("dispatch.forwarded.form.retryable")}
                    </label>
                    <FormButtons
                      busy={selectedOrderSubmitting?.mode === "error"}
                      busyLabel={t("dispatch.forwarded.action.submitting")}
                      submitLabel={t("dispatch.forwarded.form.submit")}
                      cancelLabel={t("dispatch.forwarded.form.cancel")}
                      onCancel={closeActionForm}
                    />
                  </form>
                )}

                {actionMode === "reconcile" && (
                  <form
                    onSubmit={handleReconciliationSubmit}
                    style={{ display: "grid", gap: "10px" }}
                  >
                    <SectionTitle
                      title={t(
                        "dispatch.forwarded.action.completeReconciliation",
                      )}
                    />
                    <PanelField
                      label={t("dispatch.forwarded.form.nativeStatus")}
                    >
                      <input
                        list="forwarded-native-status-options"
                        value={reconciliationDraft.nativeStatus}
                        onChange={(event) =>
                          setReconciliationDraft((current) => ({
                            ...current,
                            nativeStatus: event.target.value,
                          }))
                        }
                        style={fieldStyle()}
                      />
                    </PanelField>
                    <PanelField
                      label={t("dispatch.forwarded.form.mismatchCount")}
                    >
                      <input
                        type="number"
                        min="0"
                        value={reconciliationDraft.mismatchCount}
                        onChange={(event) =>
                          setReconciliationDraft((current) => ({
                            ...current,
                            mismatchCount: event.target.value,
                          }))
                        }
                        style={fieldStyle()}
                      />
                    </PanelField>
                    <PanelField label={t("dispatch.forwarded.form.notes")}>
                      <textarea
                        value={reconciliationDraft.notes}
                        onChange={(event) =>
                          setReconciliationDraft((current) => ({
                            ...current,
                            notes: event.target.value,
                          }))
                        }
                        style={{
                          ...fieldStyle(),
                          minHeight: "84px",
                          resize: "vertical",
                        }}
                      />
                    </PanelField>
                    <PanelField
                      label={t("dispatch.forwarded.form.payloadJson")}
                    >
                      <textarea
                        value={reconciliationDraft.payloadJson}
                        onChange={(event) =>
                          setReconciliationDraft((current) => ({
                            ...current,
                            payloadJson: event.target.value,
                          }))
                        }
                        style={{
                          ...fieldStyle(),
                          minHeight: "96px",
                          resize: "vertical",
                        }}
                      />
                    </PanelField>
                    <FormButtons
                      busy={selectedOrderSubmitting?.mode === "reconcile"}
                      busyLabel={t("dispatch.forwarded.action.submitting")}
                      submitLabel={t("dispatch.forwarded.form.submit")}
                      cancelLabel={t("dispatch.forwarded.form.cancel")}
                      onCancel={closeActionForm}
                    />
                  </form>
                )}
              </>
            ) : (
              <div style={{ color: "#64748b", fontSize: "13px" }}>
                {t("dispatch.forwarded.detail.selectHint")}
              </div>
            )}
          </CardBody>
        </Card>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))",
          gap: "16px",
        }}
      >
        <Card>
          <CardHeader>
            <SectionTitle
              title={t("dispatch.forwarded.health.title")}
              subtitle={t("dispatch.forwarded.health.subtitle")}
            />
          </CardHeader>
          <CardBody style={{ padding: 0 }}>
            <table
              style={{
                width: "100%",
                borderCollapse: "collapse",
                fontSize: "12.5px",
              }}
            >
              <thead>
                <tr
                  style={{
                    background: "#f8fafc",
                    color: "#64748b",
                    fontSize: "10.5px",
                    textTransform: "uppercase",
                  }}
                >
                  {[
                    t("dispatch.forwarded.health.col.platform"),
                    t("dispatch.forwarded.health.col.status"),
                    t("dispatch.forwarded.health.col.checkedAt"),
                    t("dispatch.forwarded.health.col.error"),
                  ].map((heading) => (
                    <th
                      key={heading}
                      style={{
                        padding: "10px 12px",
                        textAlign: "left",
                        borderBottom: "1px solid #e2e8f0",
                      }}
                    >
                      {heading}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {adapterHealth.length > 0 ? (
                  adapterHealth.map((item) => (
                    <tr
                      key={item.platformCode}
                      style={{ borderBottom: "1px solid #f1f5f9" }}
                    >
                      <td style={{ padding: "12px" }}>
                        <PlatformBadge platformCode={item.platformCode} />
                      </td>
                      <td style={{ padding: "12px" }}>
                        <Badge variant={getAdapterHealthVariant(item.status)}>
                          {t(`dispatch.forwarded.health.status.${item.status}`)}
                        </Badge>
                      </td>
                      <td style={{ padding: "12px", color: "#475569" }}>
                        {formatDateTime(locale, item.lastCheckedAt)}
                      </td>
                      <td style={{ padding: "12px", color: "#475569" }}>
                        {item.lastError ?? t("common.dash")}
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td
                      colSpan={4}
                      style={{
                        padding: "20px 16px",
                        textAlign: "center",
                        color: "#64748b",
                      }}
                    >
                      {t("dispatch.forwarded.health.empty")}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </CardBody>
        </Card>

        <Card>
          <CardHeader>
            <SectionTitle
              title={t("dispatch.forwarded.reconciliation.title")}
              subtitle={t("dispatch.forwarded.reconciliation.subtitle")}
            />
          </CardHeader>
          <CardBody style={{ padding: 0 }}>
            <table
              style={{
                width: "100%",
                borderCollapse: "collapse",
                fontSize: "12.5px",
              }}
            >
              <thead>
                <tr
                  style={{
                    background: "#f8fafc",
                    color: "#64748b",
                    fontSize: "10.5px",
                    textTransform: "uppercase",
                  }}
                >
                  {[
                    t("dispatch.forwarded.reconciliation.col.mirror"),
                    t("dispatch.forwarded.reconciliation.col.reason"),
                    t("dispatch.forwarded.reconciliation.col.status"),
                    t("dispatch.forwarded.reconciliation.col.fallback"),
                  ].map((heading) => (
                    <th
                      key={heading}
                      style={{
                        padding: "10px 12px",
                        textAlign: "left",
                        borderBottom: "1px solid #e2e8f0",
                      }}
                    >
                      {heading}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {reconciliationIssues.length > 0 ? (
                  reconciliationIssues.map((issue) => (
                    <tr
                      key={issue.reconciliationJob.reconciliationJobId}
                      style={{ borderBottom: "1px solid #f1f5f9" }}
                    >
                      <td
                        style={{
                          padding: "12px",
                          fontFamily:
                            "ui-monospace, SFMono-Regular, Menlo, monospace",
                          color: "#0f172a",
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => selectOrder(issue.mirrorOrderId)}
                          style={{
                            padding: 0,
                            border: "none",
                            background: "transparent",
                            color: "#1d4ed8",
                            cursor: "pointer",
                            fontFamily: "inherit",
                          }}
                        >
                          {issue.mirrorOrderId}
                        </button>
                      </td>
                      <td style={{ padding: "12px", color: "#475569" }}>
                        {formatOpsCodeLabel(
                          locale,
                          issue.reconciliationJob.reason,
                        )}
                      </td>
                      <td style={{ padding: "12px" }}>
                        <Badge variant="yellow">
                          {formatOpsCodeLabel(
                            locale,
                            issue.reconciliationJob.status,
                          )}
                        </Badge>
                      </td>
                      <td style={{ padding: "12px", color: "#475569" }}>
                        {issue.manualFallback.reason ?? t("common.dash")}
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td
                      colSpan={4}
                      style={{
                        padding: "20px 16px",
                        textAlign: "center",
                        color: "#64748b",
                      }}
                    >
                      {t("dispatch.forwarded.reconciliation.empty")}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </CardBody>
        </Card>
      </div>

      <datalist id="forwarded-native-status-options">
        {COMMON_NATIVE_STATUS_OPTIONS.map((option) => (
          <option key={option} value={option} />
        ))}
      </datalist>
    </div>
  );
}

function MetricCard({
  label,
  value,
  accent,
}: {
  label: string;
  value: string;
  accent: string;
}) {
  return (
    <div
      style={{
        background: "#ffffff",
        border: "1px solid #e2e8f0",
        borderRadius: "12px",
        padding: "16px",
        boxShadow: "0 1px 3px rgba(15, 23, 42, 0.05)",
        display: "grid",
        gap: "6px",
      }}
    >
      <div style={{ fontSize: "12px", color: "#64748b", fontWeight: 600 }}>
        {label}
      </div>
      <div style={{ fontSize: "28px", color: accent, fontWeight: 800 }}>
        {value}
      </div>
    </div>
  );
}

function FormButtons({
  busy,
  busyLabel,
  submitLabel,
  cancelLabel,
  onCancel,
}: {
  busy: boolean;
  busyLabel: string;
  submitLabel: string;
  cancelLabel: string;
  onCancel: () => void;
}) {
  return (
    <div style={{ display: "flex", gap: "8px" }}>
      <button
        type="submit"
        disabled={busy}
        style={buttonStyle({ primary: true, disabled: busy, full: true })}
      >
        {busy ? busyLabel : submitLabel}
      </button>
      <button
        type="button"
        onClick={onCancel}
        style={buttonStyle({ full: true })}
      >
        {cancelLabel}
      </button>
    </div>
  );
}
