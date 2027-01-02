import {
  isTaskReadRateLimited,
  loadDriverOrderSummaries,
} from "@/lib/task-order-summaries";
import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Animated,
  Modal,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { Redirect, useRouter } from "expo-router";
import {
  PLATFORM_CODE_REGISTRY,
  type ActionReceipt,
  type DriverMatchingSuppression,
  type DriverOpsInstruction,
  type DriverTaskAction,
  type DriverTaskListResponse,
  type DriverTaskRecord,
  type DriverTaskOrderSummary,
  type ForwardedDriverActionResponse,
  type PlatformCode,
  type UiRefreshMetadata,
  type UnifiedDriverTaskListResponse,
  type UnifiedDriverTaskView,
} from "@drts/contracts";

import { getPlatformDisplayLabel } from "@/components/platform-task-badge";
import {
  Banner,
  Btn,
  Card,
  KPI,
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
  getUiRefreshRemainingFreshMs,
  isForwardedTaskActionAuthorized,
  isUiRefreshConfirmedFresh,
  isUiRefreshStaleOrCached,
} from "@/components/ops-instruction/driver-ops-instruction";
import { AuthorityBanner, PlatformBadge } from "@/components/ui";
import {
  acceptForwardedDriverOffer,
  formatDriverError,
  getDriverClient,
  getDriverIdentityIssue,
  getPendingDriverTaskCompletion,
  initializeDriverIdentity,
  isDriverIdentityHydrated,
  isDriverIdentityProvisioned,
  registerProtectedCacheClearHandler,
  rejectForwardedDriverOffer,
  settlePendingDriverTaskCompletion,
} from "@/lib/api-client";
import { formatMoney } from "@/lib/money";
import {
  formatDriverServiceProductLabel,
  formatDriverTaskStatusLabel,
  formatForwardedDriverActionMessage,
  readDriverServiceProductCode,
} from "@/lib/operational-labels";
import { getDriverLocale } from "@/lib/driver-locale";
import {
  buildCachedJobsRefreshMetadata,
  clearDriverJobsSnapshot,
  getDriverJobsCacheScope,
  getDriverJobsSnapshot,
  isDriverJobsSnapshotStale,
  saveDriverJobsSnapshot,
} from "@/lib/driver-jobs-cache";
import {
  useDriverLocale,
  useDriverStringResources,
} from "@/lib/driver-locale-context";
import { driverMessage, localizeDriverText } from "@/lib/locale-presentation";
import { getDriverStringResources } from "@/lib/strings";

type TaskFilterValue =
  | "all"
  | "needs_action"
  | "in_progress"
  | "platform_closed"
  | "sync_issue";

type LayoutVariant = "A" | "B";

type NoticeTone = "success" | "warn" | "danger" | "info";

type InlineNotice = {
  tone: NoticeTone;
  title: string;
  body?: string | (() => string);
  taskId?: string;
  offerEpoch?: number | null;
  observedNonBroadcasted?: boolean;
  forwardedResult?: Pick<
    ForwardedDriverActionResponse,
    "outcome" | "driverMessage"
  >;
};

const JOBS_T0_URGENT_POLL_MS = 5_000;
const JOBS_T3_MEDIUM_POLL_MS = 15_000;

type SwipeActionDirection = "accept" | "reject";

type TaskVisualState =
  | "needs_action"
  | "in_progress"
  | "offered"
  | "accept_pending"
  | "confirmed"
  | "completed"
  | "lost_race"
  | "cancelled"
  | "read_only"
  | "sync_failed";

type TaskAuthorityDescriptor = {
  title: string;
  authorityLabel: string;
  description: string;
  tone: "owned" | "platform" | "warning" | "danger";
  icon: keyof typeof Ionicons.glyphMap;
};

const THEME = driverCanvasTheme;

function getOwnedTaskLabel() {
  return driverMessage("m1740");
}

// One display name per platform, from the shared registry ("LINE Taxi").
function platformDisplayName(platformCode: string | null | undefined) {
  const registered = platformCode
    ? PLATFORM_CODE_REGISTRY[platformCode as PlatformCode]?.displayName
    : undefined;
  return registered ?? getPlatformDisplayLabel(platformCode);
}
const SWIPE_LIMIT = 124;
const SWIPE_TRIGGER = 78;

function humanizeCode(value: string) {
  return value
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function formatStatusLabel(status: string | null) {
  if (!status) {
    return driverMessage("m0949");
  }

  const { driverForwardedTaskStatusLabels } =
    getDriverStringResources(getDriverLocale());
  return (
    driverForwardedTaskStatusLabels[
      status as keyof typeof driverForwardedTaskStatusLabels
    ] ?? formatDriverTaskStatusLabel(status)
  );
}

function formatActionStateLabel(
  actionState: UnifiedDriverTaskView["driverActionState"],
) {
  const { driverStrings } = getDriverStringResources(getDriverLocale());
  switch (actionState) {
    case "action_required":
      return driverStrings.jobs.actionStateLabels.action_required;
    case "awaiting_platform":
      return driverStrings.jobs.actionStateLabels.awaiting_platform;
    case "in_progress":
      return driverStrings.jobs.actionStateLabels.in_progress;
    case "blocked":
      return driverStrings.jobs.actionStateLabels.blocked;
    case "completed":
      return driverStrings.jobs.actionStateLabels.completed;
    case "read_only":
      return driverStrings.jobs.actionStateLabels.read_only;
    default:
      return humanizeCode(actionState);
  }
}

function normalizeStateCode(value: string | null | undefined) {
  return value?.trim().toLowerCase() ?? null;
}

function isOwnedTask(task: UnifiedDriverTaskView) {
  return task.sourcePlatform === "drts";
}

function hasSyncIssue(task: UnifiedDriverTaskView) {
  return (
    task.requiresManualFallback ||
    task.requiresReauth ||
    Boolean(task.syncIssueSummary) ||
    normalizeStateCode(task.nativeStatus) === "sync_failed"
  );
}

function isPlatformClosed(task: UnifiedDriverTaskView) {
  if (isOwnedTask(task) || hasSyncIssue(task)) {
    return false;
  }

  const nativeStatus = normalizeStateCode(task.nativeStatus);
  const localStatus = normalizeStateCode(String(task.localStatus));
  return (
    nativeStatus === "lost_race" ||
    nativeStatus === "taken" ||
    nativeStatus === "cancelled" ||
    nativeStatus === "cancelled_by_platform" ||
    localStatus === "cancelled" ||
    localStatus === "rejected" ||
    task.driverActionState === "read_only"
  );
}

function matchesFilter(task: UnifiedDriverTaskView, filter: TaskFilterValue) {
  if (filter === "all") {
    return true;
  }

  if (filter === "sync_issue") {
    return hasSyncIssue(task);
  }

  if (filter === "platform_closed") {
    return isPlatformClosed(task);
  }

  if (filter === "needs_action") {
    return isNeedsActionTask(task);
  }

  return task.driverActionState === "in_progress";
}

function isNeedsActionTask(task: UnifiedDriverTaskView) {
  return (
    hasSyncIssue(task) ||
    task.driverActionState === "action_required" ||
    task.driverActionState === "awaiting_platform"
  );
}

function getActionPriority(task: UnifiedDriverTaskView) {
  switch (task.driverActionState) {
    case "in_progress":
      return 0;
    case "action_required":
      return 1;
    case "awaiting_platform":
      return 2;
    case "completed":
      return 3;
    case "read_only":
      return 4;
    case "blocked":
      return hasSyncIssue(task) ? 5 : 4;
    default:
      return 6;
  }
}

function compareTasks(a: UnifiedDriverTaskView, b: UnifiedDriverTaskView) {
  const priorityDelta = getActionPriority(a) - getActionPriority(b);
  if (priorityDelta !== 0) {
    return priorityDelta;
  }

  const deadlineA = a.deadlineAt
    ? Date.parse(a.deadlineAt)
    : Number.POSITIVE_INFINITY;
  const deadlineB = b.deadlineAt
    ? Date.parse(b.deadlineAt)
    : Number.POSITIVE_INFINITY;
  if (deadlineA !== deadlineB) {
    return deadlineA - deadlineB;
  }

  return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
}

function formatTimestamp(value: string | null) {
  if (!value) {
    return null;
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return value;
  }

  return parsed.toISOString().replace("T", " ").slice(0, 16);
}

function formatRelativeDeadline(value: string | null) {
  if (!value) {
    return null;
  }

  const deadlineAt = Date.parse(value);
  if (Number.isNaN(deadlineAt)) {
    return formatTimestamp(value);
  }

  const deltaMs = deadlineAt - Date.now();
  if (deltaMs <= 0) {
    return driverMessage("m0182");
  }

  const seconds = Math.ceil(deltaMs / 1000);
  if (seconds < 60) {
    return driverMessage("m0047", [seconds]);
  }

  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) {
    return driverMessage("m0025", [minutes]);
  }

  const hours = Math.ceil(minutes / 60);
  return driverMessage("m0021", [hours]);
}

function buildAllowedActionSummary(task: UnifiedDriverTaskView) {
  if (hasSyncIssue(task)) {
    return task.requiresReauth
      ? driverMessage("m1514")
      : driverMessage("m1498");
  }

  if (task.allowedActions.length > 0) {
    const { driverTaskActionLabels } =
      getDriverStringResources(getDriverLocale());
    return task.allowedActions
      .map((action) => driverTaskActionLabels[action])
      .join(" / ");
  }

  if (isPlatformClosed(task)) {
    return driverMessage("m0799");
  }

  if (task.driverActionState === "awaiting_platform") {
    return driverMessage("m1320");
  }

  if (task.driverActionState === "in_progress") {
    return driverMessage("m1579");
  }

  if (task.driverActionState === "completed") {
    return driverMessage("m0548");
  }

  return task.blockingReason?.trim() || driverMessage("m0511");
}

function buildFallbackUnifiedTaskView(
  task: DriverTaskRecord,
): UnifiedDriverTaskView {
  const forwarded = task.sourcePlatform != null;
  return {
    taskId: task.taskId,
    orderId: task.orderId,
    ...(task.serviceSelection
      ? { serviceSelection: task.serviceSelection }
      : {}),
    orderDomain: forwarded ? "forwarded" : "owned",
    sourcePlatform: forwarded
      ? (task.sourcePlatform as UnifiedDriverTaskView["sourcePlatform"])
      : "drts",
    platformDisplayName: forwarded
      ? platformDisplayName(task.sourcePlatform)
      : "DRTS",
    externalOrderId: null,
    nativeStatus: null,
    localStatus: task.status,
    driverActionState:
      task.status === "pending_acceptance"
        ? "action_required"
        : task.status === "accepted" ||
            task.status === "enroute_pickup" ||
            task.status === "arrived_pickup" ||
            task.status === "on_trip" ||
            task.status === "proof_pending"
          ? "in_progress"
          : task.status === "completed"
            ? "completed"
            : forwarded
              ? "read_only"
              : "blocked",
    allowedActions: forwarded ? [] : getAllowedActionsFromTask(task, false),
    ...(forwarded
      ? { availableActions: [] }
      : task.availableActions
        ? { availableActions: task.availableActions }
        : {}),
    ...(task.opsInstructions ? { opsInstructions: task.opsInstructions } : {}),
    ...(task.matchingSuppressions
      ? { matchingSuppressions: task.matchingSuppressions }
      : {}),
    ...(task.refresh ? { refresh: task.refresh } : {}),
    routeLocked: forwarded || !task.routeProvided,
    fareAuthority: forwarded ? "external_platform" : "drts",
    settlementAuthority: forwarded ? "external_platform" : "drts",
    driverPayoutAuthority: forwarded ? "external_platform" : "drts",
    requiresManualFallback: forwarded,
    requiresReauth: false,
    syncIssueSummary: forwarded ? driverMessage("m1799") : null,
    blockingReason: null,
    pickupSummary: null,
    dropoffSummary: null,
    deadlineAt: null,
    updatedAt:
      task.completedAt ||
      task.startedAt ||
      task.arrivedPickupAt ||
      task.departedAt ||
      task.acceptedAt ||
      new Date().toISOString(),
  };
}

function getAllowedActionsFromTask(
  task: DriverTaskRecord,
  forwarded: boolean,
): DriverTaskAction[] {
  if (forwarded) {
    if (task.status === "pending_acceptance") {
      return ["accept", "reject"];
    }
    return [];
  }

  switch (task.status) {
    case "pending_acceptance":
      return ["accept"];
    case "accepted":
      return ["depart"];
    case "enroute_pickup":
      return ["arrived_pickup"];
    case "arrived_pickup":
      return ["start"];
    case "on_trip":
    case "proof_pending":
      return ["complete"];
    default:
      return [];
  }
}

function getErrorMessage(error: unknown) {
  return formatDriverError(
    error,
    getDriverStringResources(getDriverLocale()).driverStrings.common
      .requestFailed,
  );
}

function getTaskPillTone(task: UnifiedDriverTaskView) {
  if (hasSyncIssue(task)) {
    return "danger" as const;
  }

  if (isPlatformClosed(task)) {
    return "neutral" as const;
  }

  switch (task.driverActionState) {
    case "action_required":
      return isOwnedTask(task) ? "warn" : "accent";
    case "awaiting_platform":
      return "warn" as const;
    case "in_progress":
      return "success" as const;
    case "completed":
      return "neutral" as const;
    default:
      return "danger" as const;
  }
}

function isEmphasizedStatus(task: UnifiedDriverTaskView) {
  return (
    !hasSyncIssue(task) &&
    !isPlatformClosed(task) &&
    task.driverActionState !== "completed"
  );
}

function canSwipeForwardedTask(
  task: UnifiedDriverTaskView,
  offlineLocked: boolean,
) {
  return (
    canAcceptForwardedTask(task, offlineLocked) &&
    canRejectForwardedTask(task, offlineLocked) &&
    task.allowedActions.includes("accept") &&
    task.allowedActions.includes("reject")
  );
}

function canAcceptForwardedTask(
  task: UnifiedDriverTaskView,
  offlineLocked: boolean,
) {
  return (
    !offlineLocked &&
    !isOwnedTask(task) &&
    !hasSyncIssue(task) &&
    task.driverActionState === "action_required" &&
    task.allowedActions.includes("accept") &&
    isForwardedTaskActionAuthorized(task, "accept")
  );
}

function canRejectForwardedTask(
  task: UnifiedDriverTaskView,
  offlineLocked: boolean,
) {
  return (
    !offlineLocked &&
    !isOwnedTask(task) &&
    !hasSyncIssue(task) &&
    task.driverActionState === "action_required" &&
    task.allowedActions.includes("reject") &&
    isForwardedTaskActionAuthorized(task, "reject")
  );
}

function buildTaskTitle(task: UnifiedDriverTaskView) {
  const routeSummary = [task.pickupSummary, task.dropoffSummary]
    .filter((value): value is string => Boolean(value))
    .join(" → ");

  if (routeSummary) {
    return routeSummary;
  }

  if (!isOwnedTask(task)) {
    return driverMessage("m0029", [task.platformDisplayName]);
  }

  return driverMessage("m1800");
}

// Tests find a row by its full task ID; drivers never see it as text.
function jobRowTestId(task: UnifiedDriverTaskView): string {
  return `driver-job-task-${task.taskId}`;
}

// A short visual reference to tell cards apart; the full identifier is noise
// on a phone screen. It is not a lookup key: the ops console has no suffix
// search.
function formatShortReference(id: string | null | undefined): string | null {
  const trimmed = id?.trim();
  return trimmed ? `#${trimmed.slice(-6)}` : null;
}

function buildTaskSubtitle(task: UnifiedDriverTaskView) {
  if (hasSyncIssue(task)) {
    return task.syncIssueSummary ?? driverMessage("m0809");
  }

  if (!isOwnedTask(task) && task.driverActionState === "awaiting_platform") {
    return driverMessage("m1318");
  }

  if (isPlatformClosed(task)) {
    return driverMessage("m0358", [formatStatusLabel(task.nativeStatus)]);
  }

  if (task.pickupSummary || task.dropoffSummary) {
    const points = [task.pickupSummary, task.dropoffSummary].filter(
      (value): value is string => Boolean(value),
    );
    if (points.length > 1) {
      return `${points[0]} · ${points[1]}`;
    }
    if (points.length === 1) {
      const singlePoint = points[0];
      return singlePoint === buildTaskTitle(task)
        ? buildAllowedActionSummary(task)
        : singlePoint;
    }
  }

  return buildAllowedActionSummary(task);
}

function buildCardMeta(task: UnifiedDriverTaskView) {
  return formatTimestamp(task.updatedAt);
}

function buildDenseStatusText(task: UnifiedDriverTaskView) {
  if (hasSyncIssue(task)) {
    return driverMessage("m0588");
  }

  if (isPlatformClosed(task)) {
    const nativeStatus = normalizeStateCode(task.nativeStatus);
    if (nativeStatus === "lost_race" || nativeStatus === "taken") {
      return driverMessage("m0124");
    }
    if (
      nativeStatus === "cancelled" ||
      nativeStatus === "cancelled_by_platform"
    ) {
      return driverMessage("m0338");
    }
    return driverMessage("m0357");
  }

  const { driverStrings } = getDriverStringResources(getDriverLocale());
  switch (task.driverActionState) {
    case "action_required": {
      const deadlineLabel = formatRelativeDeadline(task.deadlineAt);
      if (!isOwnedTask(task)) {
        return deadlineLabel
          ? driverMessage("m0257", [deadlineLabel])
          : driverMessage("m0260");
      }
      return driverMessage("m0946");
    }
    case "awaiting_platform":
      return driverMessage("m1327");
    case "in_progress":
      return driverMessage("m1349");
    case "completed":
      return driverMessage("m0128");
    case "blocked":
      return driverMessage("m1499");
    case "read_only":
      return driverStrings.jobs.actionStateLabels.read_only;
    default:
      return formatActionStateLabel(task.driverActionState);
  }
}

function buildCardStatusLabel(task: UnifiedDriverTaskView) {
  if (hasSyncIssue(task)) {
    return driverMessage("m0588");
  }

  if (isPlatformClosed(task)) {
    return formatStatusLabel(task.nativeStatus);
  }

  if (!isOwnedTask(task) && task.nativeStatus) {
    return formatStatusLabel(task.nativeStatus);
  }

  const { driverStrings } = getDriverStringResources(getDriverLocale());
  switch (task.driverActionState) {
    case "action_required":
      return isOwnedTask(task)
        ? driverMessage("m0946")
        : driverMessage("m0260");
    case "awaiting_platform":
      return driverMessage("m1317");
    case "in_progress":
      return driverMessage("m1349");
    case "completed":
      return driverMessage("m0128");
    case "blocked":
      return driverMessage("m1499");
    case "read_only":
      return driverStrings.jobs.actionStateLabels.read_only;
    default:
      return formatActionStateLabel(task.driverActionState);
  }
}

function getDenseStatusColor(task: UnifiedDriverTaskView) {
  if (hasSyncIssue(task)) {
    return THEME.danger;
  }
  if (isPlatformClosed(task)) {
    return THEME.textDim;
  }
  switch (task.driverActionState) {
    case "action_required":
      return isOwnedTask(task) ? THEME.warn : THEME.accent;
    case "awaiting_platform":
      return THEME.warn;
    case "in_progress":
      return THEME.success;
    case "completed":
      return THEME.textDim;
    default:
      return THEME.textMuted;
  }
}

function buildTypeLabel(order: DriverTaskOrderSummary | null) {
  return formatDriverServiceProductLabel({
    serviceProductCode: readDriverServiceProductCode(order),
    serviceBucket: order?.serviceBucket ?? null,
    businessDispatchSubtype: order?.businessDispatchSubtype ?? null,
    dispatchSemantics: order?.dispatchSemantics ?? null,
  });
}

function getTaskPlatformCode(task: UnifiedDriverTaskView) {
  if (isOwnedTask(task)) {
    return driverMessage("m1801");
  }

  switch (task.sourcePlatform) {
    case "uber":
      return "UB";
    case "grab":
      return "GR";
    case "line-taxi":
      return "LT";
    case "grab_taiwan":
      return "GT";
    case "indriver":
      return "IN";
    default:
      return task.sourcePlatform
        .replace(/[^a-z0-9]/gi, "")
        .slice(0, 2)
        .toUpperCase();
  }
}

function getTaskPlatformName(task: UnifiedDriverTaskView) {
  return isOwnedTask(task)
    ? getOwnedTaskLabel()
    : task.platformDisplayName || platformDisplayName(task.sourcePlatform);
}

function getTaskVisualState(task: UnifiedDriverTaskView): TaskVisualState {
  if (hasSyncIssue(task)) {
    return "sync_failed";
  }

  const nativeStatus = normalizeStateCode(task.nativeStatus);
  if (nativeStatus === "lost_race" || nativeStatus === "taken") {
    return "lost_race";
  }

  if (
    nativeStatus === "cancelled" ||
    nativeStatus === "cancelled_by_platform"
  ) {
    return "cancelled";
  }

  if (
    nativeStatus === "confirmed" ||
    nativeStatus === "confirmed_by_platform"
  ) {
    return "confirmed";
  }

  switch (task.driverActionState) {
    case "action_required":
      return isOwnedTask(task) ? "needs_action" : "offered";
    case "awaiting_platform":
      return "accept_pending";
    case "completed":
      return "completed";
    case "read_only":
      return "read_only";
    case "in_progress":
    case "blocked":
    default:
      return "in_progress";
  }
}

function buildTaskAuthorityDescriptor(
  task: UnifiedDriverTaskView,
): TaskAuthorityDescriptor {
  const { driverStrings } = getDriverStringResources(getDriverLocale());
  const visualState = getTaskVisualState(task);

  // Fleet jobs never get platform wording: rejected and cancelled fleet jobs
  // arrive as read_only, and "drts" is not a platform the driver runs.
  if (isOwnedTask(task)) {
    const authorityLabel = getOwnedTaskLabel();
    switch (visualState) {
      case "sync_failed":
        return {
          title: driverMessage("m0588"),
          authorityLabel,
          description: driverMessage("m1802"),
          tone: "danger",
          icon: "alert-circle-outline",
        };
      case "completed":
        return {
          title: driverMessage("m0548"),
          authorityLabel,
          description: driverMessage("m1803"),
          tone: "owned",
          icon: "checkmark-done-outline",
        };
      case "needs_action":
        return {
          title: driverMessage("m0946"),
          authorityLabel,
          description: driverMessage("m1804"),
          tone: "owned",
          icon: "alert-circle-outline",
        };
      case "in_progress":
        return {
          title: driverMessage("m1349"),
          authorityLabel,
          description: driverMessage("m1805"),
          tone: "owned",
          icon: "shield-checkmark",
        };
      default:
        return {
          title: driverStrings.jobs.actionStateLabels.read_only,
          authorityLabel,
          description: driverMessage("m1806"),
          tone: "owned",
          icon: "eye-outline",
        };
    }
  }

  const platformLabel = getTaskPlatformName(task);
  const authorityLabel = platformLabel;
  const managedByPlatform = driverMessage("m1807", [platformLabel]);

  switch (visualState) {
    case "sync_failed":
      return {
        title: driverMessage("m0588"),
        authorityLabel,
        description: driverMessage("m1802"),
        tone: "danger",
        icon: "alert-circle-outline",
      };
    case "offered":
      return {
        title: driverMessage("m0341"),
        authorityLabel,
        description: driverMessage("m1808", [platformLabel]),
        tone: "platform",
        icon: "swap-horizontal-outline",
      };
    case "accept_pending":
      return {
        title: driverMessage("m1317"),
        authorityLabel,
        description: driverMessage("m1809", [platformLabel]),
        tone: "warning",
        icon: "time-outline",
      };
    case "confirmed":
      return {
        title: driverMessage("m0313"),
        authorityLabel,
        description: managedByPlatform,
        tone: "platform",
        icon: "checkmark-circle-outline",
      };
    case "completed":
      return {
        title: driverMessage("m0310"),
        authorityLabel,
        description: driverMessage("m1810", [platformLabel]),
        tone: "platform",
        icon: "checkmark-done-outline",
      };
    case "lost_race":
      return {
        title: driverMessage("m1811"),
        authorityLabel,
        description: driverMessage("m1812", [platformLabel]),
        tone: "warning",
        icon: "close-circle-outline",
      };
    case "cancelled":
      return {
        title: driverMessage("m0311"),
        authorityLabel,
        description: driverMessage("m1813", [platformLabel]),
        tone: "warning",
        icon: "ban-outline",
      };
    case "read_only":
      return {
        title: driverStrings.jobs.actionStateLabels.read_only,
        authorityLabel,
        description: managedByPlatform,
        tone: "platform",
        icon: "eye-outline",
      };
    default:
      return {
        title: driverMessage("m1814"),
        authorityLabel,
        description: managedByPlatform,
        tone: "platform",
        icon: "navigate-outline",
      };
  }
}

function describeForwardedActionOutcome(
  outcome: string,
  action: SwipeActionDirection,
): InlineNotice {
  switch (outcome) {
    case "accept_pending":
      return {
        tone: "warn",
        title: driverMessage("m0155"),
      };
    case "confirmed_by_platform":
      return {
        tone: "success",
        title: driverMessage("m0316"),
      };
    case "lost_race":
      return {
        tone: "info",
        title: driverMessage("m0834"),
      };
    case "cancelled_by_platform":
      return {
        tone: "info",
        title: driverMessage("m0795"),
      };
    case "sync_failed":
      return {
        tone: "danger",
        title: driverMessage("m0331"),
      };
    case "rejected":
      return {
        tone: "info",
        title:
          action === "reject" ? driverMessage("m0165") : driverMessage("m0645"),
      };
    default:
      return {
        tone: "info",
        title: driverMessage("m0334"),
      };
  }
}

function noticeToneToBannerTone(tone: NoticeTone) {
  switch (tone) {
    case "success":
      return "success" as const;
    case "warn":
      return "warn" as const;
    case "danger":
      return "danger" as const;
    default:
      return "info" as const;
  }
}

function noticeToneToIcon(tone: NoticeTone) {
  switch (tone) {
    case "success":
      return "checkmark-circle-outline" as const;
    case "warn":
      return "time-outline" as const;
    case "danger":
      return "alert-circle-outline" as const;
    default:
      return "information-circle-outline" as const;
  }
}

function LayoutToggle({
  layout,
  onRefresh,
  refreshing,
  onToggle,
  showToggle,
}: {
  layout: LayoutVariant;
  onRefresh: () => void;
  refreshing: boolean;
  onToggle: () => void;
  showToggle: boolean;
}) {
  useDriverLocale();
  return (
    <View style={styles.headerActions}>
      <Btn
        variant="ghost"
        size="sm"
        icon={
          <Ionicons name="refresh-outline" size={14} color={THEME.textMuted} />
        }
        onPress={onRefresh}
        disabled={refreshing}
      >
        {driverMessage("m0581")}
      </Btn>
      {showToggle ? (
        <Btn
          variant="secondary"
          size="sm"
          icon={
            <Ionicons
              name={layout === "A" ? "reorder-three-outline" : "grid-outline"}
              size={14}
              color={THEME.text}
            />
          }
          onPress={onToggle}
        >
          {layout === "A" ? driverMessage("m1815") : driverMessage("m1816")}
        </Btn>
      ) : null}
    </View>
  );
}

function TaskCard({
  task,
  order,
  onOpen,
  onAccept,
  accepting,
  offlineLocked,
}: {
  task: UnifiedDriverTaskView;
  order: DriverTaskOrderSummary | null;
  onOpen: () => void;
  onAccept: () => void;
  accepting: boolean;
  offlineLocked: boolean;
}) {
  useDriverLocale();
  const { driverStrings } = useDriverStringResources();
  const forwarded = !isOwnedTask(task);
  const platformClosed = isPlatformClosed(task);
  const syncIssue = hasSyncIssue(task);
  const visualState = getTaskVisualState(task);
  const authority = buildTaskAuthorityDescriptor(task);
  const dimmed = visualState === "completed" || platformClosed;
  const fareLabel = order?.quotedFare ? formatMoney(order.quotedFare) : null;
  const deadlineLabel = formatRelativeDeadline(task.deadlineAt);
  const typeLabel = buildTypeLabel(order);
  const showPrimaryAction = canAcceptForwardedTask(task, offlineLocked);
  const offlineActionLocked =
    offlineLocked && canAcceptForwardedTask(task, false);
  const showOpenAction =
    !showPrimaryAction &&
    !syncIssue &&
    !platformClosed &&
    (visualState === "needs_action" ||
      visualState === "in_progress" ||
      visualState === "confirmed");
  const actionLabel = showPrimaryAction
    ? driverMessage("m1170")
    : showOpenAction
      ? driverStrings.jobs.openCurrentTrip
      : null;
  const nextStepText = buildAllowedActionSummary(task);
  const showFooter = Boolean(
    fareLabel || deadlineLabel || actionLabel || offlineActionLocked,
  );
  const shortReference = formatShortReference(task.orderId);

  return (
    <Card
      style={[
        styles.taskCard,
        forwarded && !dimmed ? styles.taskCardForwarded : null,
        dimmed ? styles.taskCardDimmed : null,
        syncIssue ? styles.taskCardSync : null,
      ]}
      padding={14}
    >
      <View>
        <Pressable
          accessibilityRole="button"
          onPress={onOpen}
          testID={jobRowTestId(task)}
        >
          <View style={styles.cardTopRow}>
            <View style={styles.cardTopLead}>
              <PlatformBadge
                code={getTaskPlatformCode(task)}
                name={getTaskPlatformName(task)}
                forwarded={forwarded}
                size="sm"
              />
              {isEmphasizedStatus(task) ? (
                <Pill tone={getTaskPillTone(task)} dot>
                  {buildCardStatusLabel(task)}
                </Pill>
              ) : (
                <Text style={styles.cardInlineStatus}>
                  {buildCardStatusLabel(task)}
                </Text>
              )}
            </View>
            {shortReference ? (
              <Text style={styles.cardTaskCode}>{shortReference}</Text>
            ) : null}
          </View>

          <View style={styles.cardCopy}>
            <Text style={styles.cardTitle} numberOfLines={2}>
              {buildTaskTitle(task)}
            </Text>
            <Text style={styles.cardSubtitle} numberOfLines={2}>
              {buildTaskSubtitle(task)}
            </Text>
            <Text style={styles.cardMeta} numberOfLines={1}>
              {buildCardMeta(task)}
            </Text>
          </View>

          <View style={styles.cardPillRow}>
            <Pill tone="neutral">{typeLabel}</Pill>
            {task.serviceSelection?.accessible ? (
              <Pill tone="info">{driverMessage("m1600")}</Pill>
            ) : null}
            {task.routeLocked ? (
              <Pill tone="warn">{driverStrings.jobs.routeLocked}</Pill>
            ) : null}
            {order?.fixedPrice ? (
              <Pill tone="info">{driverStrings.jobs.fixedFare}</Pill>
            ) : null}
          </View>

          <View style={styles.cardAuthorityWrap}>
            <AuthorityBanner
              title={authority.title}
              authorityLabel={authority.authorityLabel}
              description={authority.description}
              tone={authority.tone}
              icon={authority.icon}
            />
          </View>

          <Text
            style={[styles.cardHint, syncIssue ? styles.cardHintDanger : null]}
            numberOfLines={2}
          >
            {driverMessage("m1817", [nextStepText])}
          </Text>
        </Pressable>

        {showFooter ? (
          <View style={styles.cardFooterRow}>
            <View style={styles.cardFooterStats}>
              {fareLabel ? (
                <Text style={styles.cardFare}>{fareLabel}</Text>
              ) : null}
              {deadlineLabel ? (
                <View style={styles.deadlineRow}>
                  <Ionicons
                    name="time-outline"
                    size={12}
                    color={syncIssue ? THEME.danger : THEME.warn}
                  />
                  <Text
                    style={[
                      styles.deadlineText,
                      syncIssue ? styles.deadlineDanger : null,
                    ]}
                  >
                    {deadlineLabel}
                  </Text>
                </View>
              ) : null}
            </View>
            {offlineActionLocked ? (
              <Pill tone="warn">{driverMessage("m2021")}</Pill>
            ) : actionLabel ? (
              <Btn
                variant="primary"
                size="sm"
                disabled={accepting}
                onPress={showPrimaryAction ? onAccept : onOpen}
              >
                {accepting ? driverMessage("m1280") : actionLabel}
              </Btn>
            ) : null}
          </View>
        ) : null}
      </View>
    </Card>
  );
}

type SwipeGestureSnapshot = {
  taskId: string;
  offerEpoch: number | null;
  ownerDriverId: string | null;
  sessionEpoch: number;
};

function captureSwipeGestureSnapshot(
  task: UnifiedDriverTaskView,
): SwipeGestureSnapshot {
  const scope = getDriverJobsCacheScope();
  return {
    taskId: task.taskId,
    offerEpoch: task.offerEpoch ?? null,
    ownerDriverId: scope.ownerDriverId,
    sessionEpoch: scope.sessionEpoch,
  };
}

function DenseTaskRow({
  task,
  order,
  busy,
  onOpen,
  onAccept,
  onReject,
  offlineLocked,
}: {
  task: UnifiedDriverTaskView;
  order: DriverTaskOrderSummary | null;
  busy: boolean;
  onOpen: () => void;
  onAccept: (snapshot: SwipeGestureSnapshot) => void;
  onReject: (snapshot: SwipeGestureSnapshot) => void;
  offlineLocked: boolean;
}) {
  useDriverLocale();
  const actionable = canSwipeForwardedTask(task, offlineLocked);
  const offlineActionLocked =
    offlineLocked && canSwipeForwardedTask(task, false);
  const translateX = useRef(new Animated.Value(0)).current;
  const dimmed =
    task.driverActionState === "completed" || isPlatformClosed(task);
  const forwarded = !isOwnedTask(task);
  const fareLabel = order?.quotedFare ? formatMoney(order.quotedFare) : null;
  const deadlineLabel = formatRelativeDeadline(task.deadlineAt);
  const shortReference = formatShortReference(task.orderId);

  const mountedRef = useRef(true);
  const activeAnimationRef = useRef<Animated.CompositeAnimation | null>(null);
  const taskRef = useRef(task);
  taskRef.current = task;
  const activeGestureSnapshotRef = useRef<SwipeGestureSnapshot | null>(null);
  const actionableRef = useRef(actionable);
  actionableRef.current = actionable;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const onAcceptRef = useRef(onAccept);
  onAcceptRef.current = onAccept;
  const onRejectRef = useRef(onReject);
  onRejectRef.current = onReject;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeGestureSnapshotRef.current = null;
      activeAnimationRef.current?.stop();
      activeAnimationRef.current = null;
    };
  }, []);

  const isGestureSnapshotValid = (
    snapshot: SwipeGestureSnapshot | null,
  ): snapshot is SwipeGestureSnapshot => {
    if (
      !snapshot ||
      !mountedRef.current ||
      !actionableRef.current ||
      busyRef.current ||
      !isDriverIdentityProvisioned()
    ) {
      return false;
    }
    const latestTask = taskRef.current;
    const latestScope = getDriverJobsCacheScope();
    return (
      latestTask.taskId === snapshot.taskId &&
      (latestTask.offerEpoch ?? null) === snapshot.offerEpoch &&
      latestScope.ownerDriverId === snapshot.ownerDriverId &&
      latestScope.sessionEpoch === snapshot.sessionEpoch
    );
  };

  const resetSwipe = () => {
    Animated.spring(translateX, {
      toValue: 0,
      useNativeDriver: true,
      tension: 140,
      friction: 14,
    }).start();
  };

  const triggerAction = (
    direction: SwipeActionDirection,
    snapshot: SwipeGestureSnapshot,
  ) => {
    activeAnimationRef.current?.stop();
    const anim = Animated.sequence([
      Animated.timing(translateX, {
        toValue: direction === "accept" ? SWIPE_LIMIT : -SWIPE_LIMIT,
        duration: 110,
        useNativeDriver: true,
      }),
      Animated.timing(translateX, {
        toValue: 0,
        duration: 130,
        useNativeDriver: true,
      }),
    ]);
    activeAnimationRef.current = anim;
    anim.start(({ finished }) => {
      if (activeAnimationRef.current === anim) {
        activeAnimationRef.current = null;
      }
      if (!finished || !isGestureSnapshotValid(snapshot)) {
        return;
      }
      if (direction === "accept") {
        onAcceptRef.current(snapshot);
      } else {
        onRejectRef.current(snapshot);
      }
    });
  };

  const panResponder = useRef(
    PanResponder.create({
      onMoveShouldSetPanResponder: (_, gestureState) =>
        actionableRef.current &&
        !busyRef.current &&
        Math.abs(gestureState.dx) > 6 &&
        Math.abs(gestureState.dx) > Math.abs(gestureState.dy),
      onPanResponderGrant: () => {
        activeAnimationRef.current?.stop();
        activeAnimationRef.current = null;
        translateX.stopAnimation();
        activeGestureSnapshotRef.current = captureSwipeGestureSnapshot(
          taskRef.current,
        );
      },
      onPanResponderMove: (_, gestureState) => {
        if (!activeGestureSnapshotRef.current) {
          activeGestureSnapshotRef.current = captureSwipeGestureSnapshot(
            taskRef.current,
          );
        }
        const clamped = Math.max(
          -SWIPE_LIMIT,
          Math.min(SWIPE_LIMIT, gestureState.dx),
        );
        translateX.setValue(clamped);
      },
      onPanResponderRelease: (_, gestureState) => {
        const snapshot =
          activeGestureSnapshotRef.current ??
          captureSwipeGestureSnapshot(taskRef.current);
        activeGestureSnapshotRef.current = null;
        if (!isGestureSnapshotValid(snapshot)) {
          resetSwipe();
          return;
        }
        if (gestureState.dx >= SWIPE_TRIGGER) {
          triggerAction("accept", snapshot);
          return;
        }
        if (gestureState.dx <= -SWIPE_TRIGGER) {
          triggerAction("reject", snapshot);
          return;
        }
        resetSwipe();
      },
      onPanResponderTerminate: () => {
        activeGestureSnapshotRef.current = null;
        resetSwipe();
      },
      onPanResponderTerminationRequest: () => true,
    }),
  ).current;

  return (
    <View style={[styles.denseRowWrap, dimmed ? styles.taskCardDimmed : null]}>
      {actionable ? (
        <View style={styles.swipeActionLayer}>
          <View style={[styles.swipeActionPanel, styles.swipeActionAccept]}>
            <Ionicons name="checkmark" size={18} color="#FFFFFF" />
            <Text style={styles.swipeActionLabel}>
              {driverMessage("m1169")}
            </Text>
          </View>
          <View style={[styles.swipeActionPanel, styles.swipeActionReject]}>
            <Ionicons name="close" size={18} color="#FFFFFF" />
            <Text style={styles.swipeActionLabel}>
              {driverMessage("m1143")}
            </Text>
          </View>
        </View>
      ) : null}

      <Animated.View
        style={[
          styles.denseRowSurface,
          { transform: [{ translateX }] },
          forwarded ? styles.denseRowForwarded : null,
          hasSyncIssue(task) ? styles.taskCardSync : null,
        ]}
        {...(actionable ? panResponder.panHandlers : {})}
      >
        <Pressable
          accessibilityRole="button"
          disabled={busy}
          onPress={onOpen}
          testID={jobRowTestId(task)}
          style={({ pressed }) => [
            styles.denseRowPressable,
            pressed && !busy ? styles.denseRowPressed : null,
          ]}
        >
          <View
            style={[
              styles.denseAccentBar,
              forwarded ? styles.denseAccentForwarded : styles.denseAccentOwned,
            ]}
          />
          <View style={styles.denseCopy}>
            <View style={styles.denseMetaRow}>
              <Text
                style={[
                  styles.densePlatformCode,
                  forwarded
                    ? styles.densePlatformCodeForwarded
                    : styles.densePlatformCodeOwned,
                ]}
              >
                {getTaskPlatformCode(task)}
              </Text>
              {shortReference ? (
                <>
                  <View style={styles.denseMetaDot} />
                  <Text style={styles.denseTaskCode}>{shortReference}</Text>
                </>
              ) : null}
            </View>
            <Text style={styles.denseTitle} numberOfLines={1}>
              {buildTaskTitle(task)}
            </Text>
            <Text
              style={[
                styles.denseStatusText,
                { color: getDenseStatusColor(task) },
              ]}
              numberOfLines={1}
            >
              {busy ? driverMessage("m0432") : buildDenseStatusText(task)}
            </Text>
            {task.serviceSelection?.accessible ? (
              <Text style={styles.denseStatusText}>
                {driverMessage("m1600")}
              </Text>
            ) : null}
            {offlineActionLocked ? (
              <Text style={styles.denseSwipeHint}>
                {driverMessage("m2021")}
              </Text>
            ) : actionable && !busy ? (
              <Text style={styles.denseSwipeHint}>
                {driverMessage("m0271")}
              </Text>
            ) : null}
          </View>
          <View style={styles.denseAside}>
            {fareLabel ? (
              <Text style={styles.denseFare}>{fareLabel}</Text>
            ) : null}
            {deadlineLabel ? (
              <Text
                style={[
                  styles.denseDeadline,
                  hasSyncIssue(task) ? styles.deadlineDanger : null,
                ]}
              >
                {deadlineLabel}
              </Text>
            ) : null}
          </View>
        </Pressable>
      </Animated.View>
    </View>
  );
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

export default function JobsScreen() {
  useDriverLocale();
  const { driverJobFilterOptions, driverStrings } = useDriverStringResources();
  const [tasks, setTasks] = useState<UnifiedDriverTaskView[]>([]);
  const [orderMap, setOrderMap] = useState<
    Record<string, DriverTaskOrderSummary>
  >({});
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | (() => string) | null>(null);
  const [tasksEnabled, setTasksEnabled] = useState(true);
  const [tasksFlagResolved, setTasksFlagResolved] = useState(false);
  const [fallbackMode, setFallbackMode] = useState(false);
  const [selectedFilter, setSelectedFilter] = useState<TaskFilterValue>("all");
  const [layoutVariant, setLayoutVariant] = useState<LayoutVariant>("A");
  const [activeNotice, setActiveNotice] = useState<InlineNotice | null>(null);
  const [submittingTaskId, setSubmittingTaskIdState] = useState<string | null>(
    null,
  );
  const submittingTaskIdRef = useRef<string | null>(null);
  function setSubmittingTaskId(next: string | null) {
    submittingTaskIdRef.current = next;
    setSubmittingTaskIdState(next);
  }
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [refreshMetadata, setRefreshMetadataState] =
    useState<UiRefreshMetadata | null>(null);
  const refreshMetadataRef = useRef<UiRefreshMetadata | null>(null);
  function setRefreshMetadata(
    next:
      | UiRefreshMetadata
      | null
      | ((current: UiRefreshMetadata | null) => UiRefreshMetadata | null),
  ) {
    const resolved =
      typeof next === "function" ? next(refreshMetadataRef.current) : next;
    refreshMetadataRef.current = resolved;
    setRefreshMetadataState(resolved);
  }
  const [opsInstructions, setOpsInstructions] = useState<
    DriverOpsInstruction[]
  >([]);
  const [matchingSuppressions, setMatchingSuppressions] = useState<
    DriverMatchingSuppression[]
  >([]);
  const [scopedActionReceipt, setScopedActionReceipt] = useState<{
    taskId: string;
    offerEpoch: number | null;
    receipt: ActionReceipt;
    observedNonBroadcasted: boolean;
  } | null>(null);
  const actionReceipt = scopedActionReceipt?.receipt ?? null;
  const [usingCachedSnapshot, setUsingCachedSnapshotState] = useState(false);
  const usingCachedSnapshotRef = useRef(false);
  function setUsingCachedSnapshot(next: boolean) {
    usingCachedSnapshotRef.current = next;
    setUsingCachedSnapshotState(next);
  }
  const [jobsRefreshOfflineLocked, setJobsRefreshOfflineLockedState] =
    useState(false);
  const jobsRefreshOfflineLockedRef = useRef(false);
  const requiresConfirmedFreshTaskUnlockRef = useRef(false);
  function setJobsRefreshOfflineLocked(locked: boolean) {
    jobsRefreshOfflineLockedRef.current = locked;
    setJobsRefreshOfflineLockedState(locked);
  }
  const [networkOffline, setNetworkOfflineState] = useState(
    () => !readNavigatorOnline(),
  );
  const networkOfflineRef = useRef(!readNavigatorOnline());
  const networkEpochRef = useRef(0);
  function setNetworkOffline(offline: boolean) {
    networkOfflineRef.current = offline;
    setNetworkOfflineState(offline);
  }
  const [refreshFreshnessTick, setRefreshFreshnessTick] = useState(0);
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  type PendingForwardedRejectTarget = {
    taskId: string;
    offerEpoch: number | null;
    ownerDriverId: string | null;
    sessionEpoch: number;
    platformLabel: string;
    externalOrderId: string | null;
  };
  const [pendingForwardedReject, setPendingForwardedRejectState] =
    useState<PendingForwardedRejectTarget | null>(null);
  const pendingForwardedRejectRef = useRef<PendingForwardedRejectTarget | null>(
    null,
  );
  function setPendingForwardedReject(
    next: PendingForwardedRejectTarget | null,
  ) {
    pendingForwardedRejectRef.current = next;
    setPendingForwardedRejectState(next);
  }
  const [queuedCompletionTaskId, setQueuedCompletionTaskId] = useState<
    string | null
  >(null);
  const router = useRouter();
  const jobsMountedRef = useRef(true);
  const jobsLoadGenerationRef = useRef(0);
  const jobsLoadInFlightRef = useRef(false);
  const jobsRefreshSeqRef = useRef(0);

  const [identityReady, setIdentityReady] = useState(isDriverIdentityHydrated);
  const isProvisioned = identityReady && isDriverIdentityProvisioned();

  useEffect(() => {
    jobsMountedRef.current = true;
    const offlineInit = !readNavigatorOnline();
    setNetworkOffline(offlineInit);
    if (offlineInit) {
      networkEpochRef.current += 1;
      setJobsRefreshOfflineLocked(true);
    }
    const onOffline = () => {
      networkEpochRef.current += 1;
      setNetworkOffline(true);
      setJobsRefreshOfflineLocked(true);
      setPendingForwardedReject(null);
    };
    const onOnline = () => {
      setNetworkOffline(!readNavigatorOnline());
    };
    if (
      typeof window !== "undefined" &&
      typeof window.addEventListener === "function"
    ) {
      window.addEventListener("offline", onOffline);
      window.addEventListener("online", onOnline);
    }
    return () => {
      jobsMountedRef.current = false;
      jobsLoadGenerationRef.current += 1;
      jobsLoadInFlightRef.current = false;
      if (
        typeof window !== "undefined" &&
        typeof window.removeEventListener === "function"
      ) {
        window.removeEventListener("offline", onOffline);
        window.removeEventListener("online", onOnline);
      }
    };
  }, []);

  useEffect(() => {
    if (identityReady) return;
    let cancelled = false;
    // A document reload starts with empty module state even when this device
    // has a stored session. Wait for the existing single-flight restore before
    // deciding whether to redirect or loading protected tasks.
    initializeDriverIdentity()
      .catch((identityError: unknown) => {
        if (!cancelled) setError(() => () => getErrorMessage(identityError));
      })
      .finally(() => {
        if (!cancelled) setIdentityReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, [identityReady]);

  useEffect(() => {
    const unregister = registerProtectedCacheClearHandler(() => {
      jobsLoadGenerationRef.current += 1;
      jobsLoadInFlightRef.current = false;
      jobsRefreshSeqRef.current += 1;
      setRefreshing(false);
      setTasks([]);
      setOrderMap({});
      setRefreshMetadata(null);
      setOpsInstructions([]);
      setMatchingSuppressions([]);
      setScopedActionReceipt(null);
      setActiveNotice(null);
      setLastSyncedAt(null);
      setUsingCachedSnapshot(false);
      requiresConfirmedFreshTaskUnlockRef.current = false;
      setJobsRefreshOfflineLocked(!readNavigatorOnline());
      setPendingForwardedReject(null);
      setQueuedCompletionTaskId(null);
      setSubmittingTaskId(null);
      clearDriverJobsSnapshot({ advanceEpoch: true });
    });
    return () => unregister();
  }, []);

  const loadTasks = async () => {
    const generation = ++jobsLoadGenerationRef.current;
    jobsLoadInFlightRef.current = true;
    const startNetworkEpoch = networkEpochRef.current;
    const startedOnline = readNavigatorOnline() && !networkOfflineRef.current;
    try {
      if (!isDriverIdentityProvisioned()) {
        setTasks([]);
        setOrderMap({});
        setRefreshMetadata(null);
        setOpsInstructions([]);
        setMatchingSuppressions([]);
        setScopedActionReceipt(null);
        setLastSyncedAt(null);
        setUsingCachedSnapshot(false);
        return;
      }

      const requestScope = getDriverJobsCacheScope();
      const isCurrentLoad = () => {
        if (
          !jobsMountedRef.current ||
          jobsLoadGenerationRef.current !== generation ||
          !isDriverIdentityProvisioned()
        ) {
          return false;
        }
        const currentScope = getDriverJobsCacheScope();
        return (
          currentScope.sessionEpoch === requestScope.sessionEpoch &&
          currentScope.ownerDriverId === requestScope.ownerDriverId
        );
      };

      const client = getDriverClient();

      try {
        let fetchedTasks: UnifiedDriverTaskView[] = [];
        let nextRefresh: UiRefreshMetadata | null = null;
        let nextInstructions: DriverOpsInstruction[] = [];
        let nextSuppressions: DriverMatchingSuppression[] = [];
        let degraded = false;
        let confirmedTasks: Array<DriverTaskRecord | UnifiedDriverTaskView> =
          [];
        // Read before the tasks: a completion stored after this point is newer
        // than what the server is about to report.
        const storedCompletion = await getPendingDriverTaskCompletion().catch(
          () => null,
        );
        if (!isCurrentLoad()) return;

        try {
          const clientWithMeta = client as typeof client & {
            listUnifiedDriverTasksWithMeta?: () => Promise<UnifiedDriverTaskListResponse>;
            listDriverTasksWithMeta?: () => Promise<DriverTaskListResponse>;
          };
          if (
            typeof clientWithMeta.listUnifiedDriverTasksWithMeta === "function"
          ) {
            const metaResponse =
              await clientWithMeta.listUnifiedDriverTasksWithMeta();
            if (!isCurrentLoad()) return;
            if (
              metaResponse &&
              typeof metaResponse === "object" &&
              !Array.isArray(metaResponse) &&
              Array.isArray(metaResponse.items)
            ) {
              fetchedTasks = metaResponse.items;
              nextRefresh = metaResponse.refresh ?? null;
              nextInstructions = metaResponse.opsInstructions ?? [];
              nextSuppressions = metaResponse.matchingSuppressions ?? [];
            } else {
              fetchedTasks = await client.listUnifiedDriverTasks();
              if (!isCurrentLoad()) return;
            }
          } else {
            fetchedTasks = await client.listUnifiedDriverTasks();
            if (!isCurrentLoad()) return;
          }
          confirmedTasks = fetchedTasks;
        } catch (unifiedError) {
          if (!isCurrentLoad()) return;
          if (isTaskReadRateLimited(unifiedError)) throw unifiedError;
          const clientWithLegacyMeta = client as typeof client & {
            listDriverTasksWithMeta?: () => Promise<DriverTaskListResponse>;
          };
          let legacyTasks: DriverTaskRecord[];
          if (
            typeof clientWithLegacyMeta.listDriverTasksWithMeta === "function"
          ) {
            const legacyResponse =
              await clientWithLegacyMeta.listDriverTasksWithMeta();
            if (!isCurrentLoad()) return;
            if (
              legacyResponse &&
              typeof legacyResponse === "object" &&
              !Array.isArray(legacyResponse) &&
              Array.isArray(legacyResponse.items)
            ) {
              legacyTasks = legacyResponse.items;
              nextRefresh = legacyResponse.refresh ?? null;
              nextInstructions = legacyResponse.opsInstructions ?? [];
              nextSuppressions = legacyResponse.matchingSuppressions ?? [];
            } else {
              legacyTasks = await client.listDriverTasks();
              if (!isCurrentLoad()) return;
            }
          } else {
            legacyTasks = await client.listDriverTasks();
            if (!isCurrentLoad()) return;
          }
          fetchedTasks = legacyTasks.map(buildFallbackUnifiedTaskView);
          confirmedTasks = legacyTasks;
          degraded = true;
        }

        if (!isCurrentLoad()) return;
        const readWithoutDisconnect = () =>
          startedOnline &&
          networkEpochRef.current === startNetworkEpoch &&
          readNavigatorOnline() &&
          !networkOfflineRef.current;
        let pendingCompletion = storedCompletion;
        if (storedCompletion && readWithoutDisconnect()) {
          pendingCompletion = await settlePendingDriverTaskCompletion({
            pending: storedCompletion,
            driverId: requestScope.ownerDriverId,
            tasks: confirmedTasks,
            refresh: nextRefresh,
          });
          if (!isCurrentLoad()) return;
        }

        const nextOrderMap = await loadDriverOrderSummaries(
          client,
          fetchedTasks,
          requestScope,
        );
        if (!isCurrentLoad()) return;

        const completedWithoutDisconnect = readWithoutDisconnect();
        const effectiveRefresh =
          !completedWithoutDisconnect && nextRefresh
            ? { ...nextRefresh, dataFreshness: "stale" as const }
            : nextRefresh;

        setTasks(fetchedTasks);
        const nextTaskById = new Map(
          fetchedTasks.map((item) => [item.taskId, item]),
        );
        setScopedActionReceipt((current) => {
          if (!current) return null;
          const nextTask = nextTaskById.get(current.taskId);
          if (
            current.offerEpoch != null &&
            nextTask?.offerEpoch != null &&
            nextTask.offerEpoch !== current.offerEpoch
          ) {
            return null;
          }
          if (!nextTask || nextTask.localStatus !== "broadcasted") {
            return current.observedNonBroadcasted
              ? current
              : { ...current, observedNonBroadcasted: true };
          }
          return current.observedNonBroadcasted ? null : current;
        });
        setActiveNotice((current) => {
          if (!current?.taskId) return current;
          const nextTask = nextTaskById.get(current.taskId);
          if (
            current.offerEpoch != null &&
            nextTask?.offerEpoch != null &&
            nextTask.offerEpoch !== current.offerEpoch
          ) {
            return null;
          }
          if (!nextTask || nextTask.localStatus !== "broadcasted") {
            return current.observedNonBroadcasted
              ? current
              : { ...current, observedNonBroadcasted: true };
          }
          return current.observedNonBroadcasted ? null : current;
        });
        setRefreshMetadata(effectiveRefresh);
        setOpsInstructions(nextInstructions);
        setMatchingSuppressions(nextSuppressions);
        setFallbackMode(degraded);
        setQueuedCompletionTaskId(pendingCompletion?.taskId ?? null);
        setOrderMap(nextOrderMap);
        setError(null);
        const fetchedAt = new Date().toISOString();
        setLastSyncedAt(fetchedAt);
        setUsingCachedSnapshot(false);
        const nowForLockMs = Date.now();
        const anyTaskRefreshStale = fetchedTasks.some((item) =>
          isUiRefreshStaleOrCached(item.refresh, nowForLockMs),
        );
        const listRefreshConfirmedFresh = isUiRefreshConfirmedFresh(
          effectiveRefresh,
          nowForLockMs,
        );
        const allTasksRefreshConfirmedFresh =
          fetchedTasks.length > 0 &&
          fetchedTasks.every((item) =>
            isUiRefreshConfirmedFresh(item.refresh, nowForLockMs),
          );
        const taskRefreshConfirmedFresh =
          !anyTaskRefreshStale &&
          (listRefreshConfirmedFresh || allTasksRefreshConfirmedFresh);
        const shouldLock =
          !completedWithoutDisconnect ||
          degraded ||
          isUiRefreshStaleOrCached(effectiveRefresh, nowForLockMs) ||
          (requiresConfirmedFreshTaskUnlockRef.current &&
            !taskRefreshConfirmedFresh);
        if (!shouldLock) {
          requiresConfirmedFreshTaskUnlockRef.current = false;
        }
        setJobsRefreshOfflineLocked(shouldLock);
        saveDriverJobsSnapshot(fetchedTasks, nextOrderMap, fetchedAt, {
          refresh: effectiveRefresh,
          opsInstructions: nextInstructions,
          matchingSuppressions: nextSuppressions,
          ownerDriverId: requestScope.ownerDriverId,
          sessionEpoch: requestScope.sessionEpoch,
        });
      } catch (nextError: unknown) {
        if (!isCurrentLoad()) return;
        const cached = getDriverJobsSnapshot(requestScope);
        if (cached) {
          setTasks(cached.tasks);
          setOrderMap(cached.orderMap);
          setRefreshMetadata(buildCachedJobsRefreshMetadata(cached));
          setOpsInstructions(cached.opsInstructions ?? []);
          setMatchingSuppressions(cached.matchingSuppressions ?? []);
          setFallbackMode(false);
          setError(null);
          setLastSyncedAt(cached.fetchedAt);
          setUsingCachedSnapshot(true);
          setJobsRefreshOfflineLocked(true);
          return;
        }

        setTasks([]);
        setOrderMap({});
        setRefreshMetadata(null);
        setOpsInstructions([]);
        setMatchingSuppressions([]);
        setFallbackMode(false);
        setUsingCachedSnapshot(false);
        setJobsRefreshOfflineLocked(false);
        setError(
          () => () => getErrorMessage(nextError) || driverMessage("m0563"),
        );
      }
    } finally {
      if (jobsLoadGenerationRef.current === generation) {
        jobsLoadInFlightRef.current = false;
      }
    }
  };

  useEffect(() => {
    if (!identityReady) return;
    if (!isProvisioned) {
      setTasksFlagResolved(false);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setTasksFlagResolved(false);
    const effectScope = getDriverJobsCacheScope();
    const isCurrentEffect = () => {
      if (
        cancelled ||
        !jobsMountedRef.current ||
        !isDriverIdentityProvisioned()
      ) {
        return false;
      }
      const currentScope = getDriverJobsCacheScope();
      return (
        currentScope.sessionEpoch === effectScope.sessionEpoch &&
        currentScope.ownerDriverId === effectScope.ownerDriverId
      );
    };

    const client = getDriverClient();

    client
      .isFeatureEnabled("driver-app.tasks")
      .then((enabled) => {
        if (!isCurrentEffect()) return undefined;
        setTasksEnabled(enabled);
        setTasksFlagResolved(true);
        if (enabled) {
          return loadTasks();
        }
        return undefined;
      })
      .catch(() => {
        if (!isCurrentEffect()) return undefined;
        setTasksEnabled(true);
        setTasksFlagResolved(true);
        return loadTasks();
      })
      .finally(() => {
        if (!cancelled && jobsMountedRef.current) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [identityReady, isProvisioned]);

  const hasUrgentOfferOrAlert = tasks.some(
    (task) =>
      task.localStatus === "broadcasted" ||
      task.localStatus === "sync_failed" ||
      Boolean(task.requiresReauth),
  );
  const jobsPollIntervalMs = hasUrgentOfferOrAlert
    ? JOBS_T0_URGENT_POLL_MS
    : JOBS_T3_MEDIUM_POLL_MS;

  useEffect(() => {
    if (
      !identityReady ||
      !isProvisioned ||
      !tasksFlagResolved ||
      !tasksEnabled
    ) {
      return;
    }
    // Per driver-app-design-handoff-packet-20260525.md §3.2:
    // - T0 Urgent (5s): active task offers (`broadcasted`), `sync_failed`, or
    //   `requiresReauth` alerts so 5s-stale offer CTAs stay live while online.
    // - T3 Medium (15s): general `/jobs` task inbox when no urgent offer/alert
    //   is active.
    // Polling stops completely when `driver-app.tasks` is disabled.
    const timer = setInterval(() => {
      if (submittingTaskIdRef.current !== null || jobsLoadInFlightRef.current) {
        return;
      }
      void loadTasks();
    }, jobsPollIntervalMs);
    return () => clearInterval(timer);
  }, [
    identityReady,
    isProvisioned,
    tasksFlagResolved,
    tasksEnabled,
    jobsPollIntervalMs,
  ]);

  const onRefresh = async () => {
    const refreshSeq = ++jobsRefreshSeqRef.current;
    setRefreshing(true);
    try {
      await loadTasks();
    } finally {
      if (jobsMountedRef.current && jobsRefreshSeqRef.current === refreshSeq) {
        setRefreshing(false);
      }
    }
  };

  const assignedCount = tasks.length;
  const forwardedCount = tasks.filter((task) => !isOwnedTask(task)).length;
  const needsActionCount = tasks.filter(isNeedsActionTask).length;
  const syncIssueCount = tasks.filter(hasSyncIssue).length;
  const filteredTasks = [
    ...tasks.filter((task) => matchesFilter(task, selectedFilter)),
  ].sort(compareTasks);
  const cacheStale =
    usingCachedSnapshot && lastSyncedAt
      ? isDriverJobsSnapshotStale(lastSyncedAt)
      : false;
  function isJobsActionLocked(
    task?: UnifiedDriverTaskView | null,
    nowMs: number = Date.now(),
  ): boolean {
    return (
      !readNavigatorOnline() ||
      networkOfflineRef.current ||
      usingCachedSnapshotRef.current ||
      jobsRefreshOfflineLockedRef.current ||
      isUiRefreshStaleOrCached(refreshMetadataRef.current, nowMs) ||
      isUiRefreshStaleOrCached(task?.refresh, nowMs)
    );
  }
  const nowForRenderMs = Date.now();
  const baseRefreshLocked =
    networkOffline ||
    !readNavigatorOnline() ||
    usingCachedSnapshot ||
    jobsRefreshOfflineLocked ||
    isUiRefreshStaleOrCached(refreshMetadata, nowForRenderMs);
  const isTaskActionLocked = (task: UnifiedDriverTaskView) =>
    baseRefreshLocked || isUiRefreshStaleOrCached(task.refresh, nowForRenderMs);

  useEffect(() => {
    const candidates: Array<UiRefreshMetadata | null | undefined> = [
      refreshMetadata,
      ...tasks.map((task) => task.refresh),
    ];
    let soonestMs: number | null = null;
    const nowMs = Date.now();
    for (const candidate of candidates) {
      const remaining = getUiRefreshRemainingFreshMs(candidate, nowMs);
      if (remaining !== null && (soonestMs === null || remaining < soonestMs)) {
        soonestMs = remaining;
      }
    }
    if (soonestMs === null) {
      return;
    }
    const timer = setTimeout(() => {
      setPendingForwardedReject(null);
      setRefreshFreshnessTick((tick) => tick + 1);
    }, soonestMs);
    return () => clearTimeout(timer);
  }, [refreshMetadata, tasks]);

  useEffect(() => {
    if (!pendingForwardedReject) {
      return;
    }
    const target = tasks.find(
      (task) => task.taskId === pendingForwardedReject.taskId,
    );
    const scope = getDriverJobsCacheScope();
    if (
      !target ||
      scope.ownerDriverId !== pendingForwardedReject.ownerDriverId ||
      scope.sessionEpoch !== pendingForwardedReject.sessionEpoch ||
      (target.offerEpoch ?? null) !== pendingForwardedReject.offerEpoch ||
      isTaskActionLocked(target) ||
      !isForwardedTaskActionAuthorized(target, "reject")
    ) {
      setPendingForwardedReject(null);
    }
  }, [
    pendingForwardedReject,
    tasks,
    usingCachedSnapshot,
    jobsRefreshOfflineLocked,
    refreshMetadata,
    refreshFreshnessTick,
    networkOffline,
  ]);

  function resolveSwipeActionTarget(
    task: UnifiedDriverTaskView,
    expectedSnapshot?: SwipeGestureSnapshot,
  ): UnifiedDriverTaskView | null {
    if (!jobsMountedRef.current || !isDriverIdentityProvisioned()) {
      return null;
    }
    const latestScope = getDriverJobsCacheScope();
    if (
      expectedSnapshot &&
      (task.taskId !== expectedSnapshot.taskId ||
        latestScope.ownerDriverId !== expectedSnapshot.ownerDriverId ||
        latestScope.sessionEpoch !== expectedSnapshot.sessionEpoch)
    ) {
      return null;
    }
    const latestTask =
      tasksRef.current.find((candidate) => candidate.taskId === task.taskId) ??
      null;
    if (!latestTask) {
      return expectedSnapshot ? null : task;
    }
    const targetEpoch = expectedSnapshot
      ? expectedSnapshot.offerEpoch
      : (task.offerEpoch ?? null);
    if ((latestTask.offerEpoch ?? null) !== targetEpoch) {
      return null;
    }
    return latestTask;
  }

  function requestForwardedReject(
    task: UnifiedDriverTaskView,
    expectedSnapshot?: SwipeGestureSnapshot,
  ) {
    const targetTask = resolveSwipeActionTarget(task, expectedSnapshot);
    if (
      !targetTask ||
      pendingForwardedRejectRef.current !== null ||
      submittingTaskIdRef.current !== null ||
      isJobsActionLocked(targetTask, Date.now()) ||
      !isForwardedTaskActionAuthorized(targetTask, "reject")
    ) {
      return;
    }
    const scope = getDriverJobsCacheScope();
    setPendingForwardedReject({
      taskId: targetTask.taskId,
      offerEpoch: targetTask.offerEpoch ?? null,
      ownerDriverId: scope.ownerDriverId,
      sessionEpoch: scope.sessionEpoch,
      platformLabel: getTaskPlatformName(targetTask),
      externalOrderId: targetTask.externalOrderId ?? null,
    });
  }

  async function confirmForwardedReject() {
    const target = pendingForwardedRejectRef.current;
    if (!target || submittingTaskIdRef.current !== null) {
      return;
    }
    const currentScope = getDriverJobsCacheScope();
    const latestTask = tasksRef.current.find(
      (item) => item.taskId === target.taskId,
    );
    if (
      !latestTask ||
      currentScope.ownerDriverId !== target.ownerDriverId ||
      currentScope.sessionEpoch !== target.sessionEpoch ||
      (latestTask.offerEpoch ?? null) !== target.offerEpoch ||
      isJobsActionLocked(latestTask, Date.now()) ||
      !isForwardedTaskActionAuthorized(latestTask, "reject")
    ) {
      setPendingForwardedReject(null);
      return;
    }
    setPendingForwardedReject(null);
    await handleSwipeAction(latestTask, "reject");
  }

  async function handleSwipeAction(
    task: UnifiedDriverTaskView,
    action: SwipeActionDirection,
    expectedSnapshot?: SwipeGestureSnapshot,
  ) {
    if (submittingTaskIdRef.current !== null) {
      return;
    }
    const targetTask = resolveSwipeActionTarget(task, expectedSnapshot);
    if (!targetTask) {
      return;
    }

    if (isJobsActionLocked(targetTask, Date.now())) {
      setActiveNotice({
        tone: "warn",
        title: cacheStale ? driverMessage("m2020") : driverMessage("m2017"),
      });
      return;
    }

    if (!isForwardedTaskActionAuthorized(targetTask, action)) {
      setActiveNotice({
        tone: "warn",
        title: driverMessage("m2090"),
      });
      return;
    }

    const actionScope = getDriverJobsCacheScope();
    const isCurrentAction = () => {
      if (!jobsMountedRef.current || !isDriverIdentityProvisioned()) {
        return false;
      }
      const currentScope = getDriverJobsCacheScope();
      return (
        currentScope.sessionEpoch === actionScope.sessionEpoch &&
        currentScope.ownerDriverId === actionScope.ownerDriverId
      );
    };

    try {
      setSubmittingTaskId(targetTask.taskId);
      setActiveNotice(null);
      const actionOfferEpoch = targetTask.offerEpoch ?? null;
      const offerEpochOption =
        typeof actionOfferEpoch === "number"
          ? { expectedOfferEpoch: actionOfferEpoch }
          : undefined;
      const result =
        action === "accept"
          ? offerEpochOption
            ? await acceptForwardedDriverOffer(
                targetTask.taskId,
                offerEpochOption,
              )
            : await acceptForwardedDriverOffer(targetTask.taskId)
          : offerEpochOption
            ? await rejectForwardedDriverOffer(
                targetTask.taskId,
                "driver_declined_forwarded_offer",
                offerEpochOption,
              )
            : await rejectForwardedDriverOffer(
                targetTask.taskId,
                "driver_declined_forwarded_offer",
              );
      if (!isCurrentAction()) return;
      const resultOfferEpoch = result.taskView?.offerEpoch ?? actionOfferEpoch;
      if (result.actionReceipt) {
        setScopedActionReceipt({
          taskId: targetTask.taskId,
          offerEpoch: resultOfferEpoch,
          receipt: result.actionReceipt,
          observedNonBroadcasted: false,
        });
      }
      const summary = describeForwardedActionOutcome(result.outcome, action);
      setActiveNotice({
        tone: summary.tone,
        title: summary.title,
        body: result.driverMessage?.trim() || undefined,
        taskId: task.taskId,
        offerEpoch: resultOfferEpoch,
        observedNonBroadcasted: false,
        forwardedResult: result,
      });
      await loadTasks();
    } catch (actionError) {
      if (getDriverIdentityIssue()) {
        if (jobsMountedRef.current) {
          router.replace("/onboarding");
        }
        return;
      }
      if (!isCurrentAction()) return;

      jobsLoadGenerationRef.current += 1;
      jobsLoadInFlightRef.current = false;
      jobsRefreshSeqRef.current += 1;
      requiresConfirmedFreshTaskUnlockRef.current = true;
      setRefreshing(false);
      setPendingForwardedReject(null);
      setJobsRefreshOfflineLocked(true);
      setRefreshMetadata((current) =>
        current ? { ...current, dataFreshness: "stale" } : current,
      );
      setTasks((current) =>
        current.map((item) =>
          item.taskId === task.taskId && item.refresh
            ? {
                ...item,
                refresh: { ...item.refresh, dataFreshness: "stale" },
              }
            : item,
        ),
      );
      setActiveNotice({
        tone: "danger",
        title: driverMessage("m0335"),
        body: () => getErrorMessage(actionError),
      });
    } finally {
      if (jobsMountedRef.current) {
        setSubmittingTaskId(null);
      } else {
        submittingTaskIdRef.current = null;
      }
    }
  }

  function openTripWorkspace(taskId?: string) {
    router.push(taskId ? { pathname: "/trip", params: { taskId } } : "/trip");
  }

  function renderNoticeBanner() {
    if (error) {
      return (
        <Banner
          tone="danger"
          icon={
            <Ionicons
              name="alert-circle-outline"
              size={15}
              color={THEME.danger}
            />
          }
          title={driverMessage("m0558")}
          body={localizeDriverText(error)}
          actions={
            <Btn variant="secondary" size="xs" onPress={() => void onRefresh()}>
              {driverMessage("m1030")}
            </Btn>
          }
        />
      );
    }

    if (activeNotice) {
      const noticeBody = activeNotice.forwardedResult
        ? formatForwardedDriverActionMessage(activeNotice.forwardedResult)
        : localizeDriverText(activeNotice.body);
      return (
        <Banner
          tone={noticeToneToBannerTone(activeNotice.tone)}
          icon={
            <Ionicons
              name={noticeToneToIcon(activeNotice.tone)}
              size={15}
              color={
                activeNotice.tone === "success"
                  ? THEME.success
                  : activeNotice.tone === "warn"
                    ? THEME.warn
                    : activeNotice.tone === "danger"
                      ? THEME.danger
                      : THEME.info
              }
            />
          }
          title={localizeDriverText(activeNotice.title)}
          body={noticeBody ?? undefined}
        />
      );
    }

    if (usingCachedSnapshot && lastSyncedAt) {
      const dataTimeLabel = formatTimestamp(lastSyncedAt) ?? lastSyncedAt;
      if (cacheStale) {
        return (
          <Banner
            tone="danger"
            icon={
              <Ionicons
                name="cloud-offline-outline"
                size={15}
                color={THEME.danger}
              />
            }
            title={driverMessage("m2018", [dataTimeLabel])}
            body={driverMessage("m2019")}
          />
        );
      }

      return (
        <Banner
          tone="warn"
          icon={
            <Ionicons
              name="cloud-offline-outline"
              size={15}
              color={THEME.warn}
            />
          }
          title={driverMessage("m2016", [dataTimeLabel])}
          body={driverMessage("m2017")}
        />
      );
    }

    if (fallbackMode) {
      return (
        <Banner
          tone="warn"
          icon={
            <Ionicons
              name="cloud-offline-outline"
              size={15}
              color={THEME.warn}
            />
          }
          title={driverMessage("m1818")}
        />
      );
    }

    if (queuedCompletionTaskId) {
      return (
        <Banner
          tone="info"
          icon={
            <Ionicons
              name="cloud-upload-outline"
              size={15}
              color={THEME.info}
            />
          }
          title={driverMessage("m1819")}
          body={driverMessage("m1820")}
        />
      );
    }

    return null;
  }

  function renderContent() {
    if (!identityReady || loading) {
      return (
        <View style={styles.loadingState}>
          <ActivityIndicator size="large" color={THEME.accent} />
          <Text style={styles.loadingLabel}>{driverMessage("m1457")}</Text>
        </View>
      );
    }

    if (!tasksEnabled) {
      return (
        <Card style={styles.emptyCard}>
          <Text style={styles.emptyTitle}>{driverMessage("m0564")}</Text>
          <Text style={styles.emptyBody}>{driverMessage("m0629")}</Text>
          <View style={styles.emptyActionRow}>
            <Btn
              variant="primary"
              size="sm"
              onPress={() => openTripWorkspace()}
            >
              {driverStrings.jobs.openTripWorkspace}
            </Btn>
          </View>
        </Card>
      );
    }

    if (tasks.length === 0) {
      // A failed load is already explained by the error banner above.
      return error ? null : (
        <Card style={styles.emptyCard}>
          <Text style={styles.emptyTitle}>{driverMessage("m1821")}</Text>
          <Text style={styles.emptyBody}>{driverMessage("m1822")}</Text>
        </Card>
      );
    }

    if (layoutVariant === "A") {
      return (
        <>
          <View style={styles.kpiRow}>
            <KPI label={driverStrings.jobs.kpis.total} value={assignedCount} />
            <KPI
              label={driverStrings.jobs.kpis.needsAction}
              value={needsActionCount}
              deltaTone="neutral"
            />
            <KPI
              label={driverStrings.jobs.kpis.external}
              value={forwardedCount}
            />
          </View>

          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.filterRow}
            contentContainerStyle={styles.filterRowContent}
          >
            {driverJobFilterOptions.map((option) => {
              const selected = option.value === selectedFilter;

              return (
                <Pressable
                  key={option.value}
                  onPress={() => setSelectedFilter(option.value)}
                  style={[
                    styles.filterPillWrap,
                    selected ? styles.filterPillWrapSelected : null,
                  ]}
                >
                  <Pill tone={selected ? "accent" : "neutral"}>
                    {option.label}
                  </Pill>
                </Pressable>
              );
            })}
          </ScrollView>

          <View style={styles.taskStack}>
            {filteredTasks.length === 0 ? (
              <Card style={styles.emptyCard}>
                <Text style={styles.emptyTitle}>{driverMessage("m0663")}</Text>
                <Text style={styles.emptyBody}>{driverMessage("m1823")}</Text>
              </Card>
            ) : (
              filteredTasks.map((task) => (
                <TaskCard
                  key={task.taskId}
                  task={task}
                  order={orderMap[task.orderId] ?? null}
                  accepting={submittingTaskId === task.taskId}
                  offlineLocked={isTaskActionLocked(task)}
                  onAccept={() => void handleSwipeAction(task, "accept")}
                  onOpen={() => openTripWorkspace(task.taskId)}
                />
              ))
            )}
          </View>
        </>
      );
    }

    return (
      <>
        <View style={styles.variantSummaryRow}>
          <Text style={styles.variantSummaryText}>
            {driverMessage("m1824", [filteredTasks.length])}
          </Text>
          <Text style={styles.variantSummaryWarn}>
            {driverMessage("m1825", [needsActionCount])}
          </Text>
          <View style={styles.variantSummarySpacer} />
          <Text style={styles.variantSummaryMeta}>
            {driverMessage("m1826")}
          </Text>
        </View>

        <Card style={styles.denseListCard} padding={0}>
          {filteredTasks.length === 0 ? (
            <View style={styles.emptyDenseState}>
              <Text style={styles.emptyTitle}>{driverMessage("m0663")}</Text>
              <Text style={styles.emptyBody}>{driverMessage("m1823")}</Text>
            </View>
          ) : (
            filteredTasks.map((task) => (
              <DenseTaskRow
                key={task.taskId}
                task={task}
                order={orderMap[task.orderId] ?? null}
                busy={submittingTaskId === task.taskId}
                offlineLocked={isTaskActionLocked(task)}
                onOpen={() => openTripWorkspace(task.taskId)}
                onAccept={(snapshot) =>
                  void handleSwipeAction(task, "accept", snapshot)
                }
                onReject={(snapshot) => requestForwardedReject(task, snapshot)}
              />
            ))
          )}
        </Card>
      </>
    );
  }

  if (identityReady && !isProvisioned) {
    return <Redirect href="/onboarding" />;
  }

  return (
    <Shell contentContainerStyle={styles.shellContent}>
      <PageHeader
        title={driverStrings.jobs.title}
        subtitle={
          lastSyncedAt
            ? driverMessage("m1259", [formatTimestamp(lastSyncedAt)])
            : undefined
        }
        actions={
          <LayoutToggle
            layout={layoutVariant}
            onRefresh={() => void onRefresh()}
            refreshing={refreshing}
            onToggle={() =>
              setLayoutVariant((current) => (current === "A" ? "B" : "A"))
            }
            showToggle={tasksEnabled && tasks.length > 0}
          />
        }
      />

      {renderNoticeBanner()}
      <DriverRefreshMetadataBar
        refresh={refreshMetadata}
        fallbackGeneratedAt={usingCachedSnapshot ? lastSyncedAt : undefined}
      />
      <DriverActionReceiptBanner
        receipt={actionReceipt}
        onDismiss={() => setScopedActionReceipt(null)}
      />
      {pendingForwardedReject ? (
        <Modal
          transparent
          animationType="fade"
          visible
          onRequestClose={() => {
            if (submittingTaskId === null) setPendingForwardedReject(null);
          }}
        >
          <View style={styles.modalOverlay}>
            <View style={styles.modalDialog} accessibilityViewIsModal>
              <Card title={driverMessage("m2093")}>
                <Text style={styles.emptyBody}>
                  {driverMessage("m2098", [
                    pendingForwardedReject.platformLabel,
                    pendingForwardedReject.externalOrderId ??
                      pendingForwardedReject.taskId,
                  ])}
                </Text>
                <View style={[styles.emptyActionRow, { gap: 8 }]}>
                  <Btn
                    variant="secondary"
                    size="sm"
                    disabled={submittingTaskId !== null}
                    onPress={() => setPendingForwardedReject(null)}
                  >
                    {driverMessage("m0839")}
                  </Btn>
                  <Btn
                    variant="primary"
                    size="sm"
                    danger
                    disabled={submittingTaskId !== null}
                    onPress={() => void confirmForwardedReject()}
                  >
                    {driverMessage("m2095")}
                  </Btn>
                </View>
              </Card>
            </View>
          </View>
        </Modal>
      ) : null}
      <DriverMatchingSuppressionBanner suppressions={matchingSuppressions} />
      <DriverOpsInstructionList
        instructions={opsInstructions}
        canHandleAction={(instruction, descriptor) =>
          (Boolean(instruction.platformCode) &&
            (descriptor.action === "reauth" ||
              descriptor.action === "go_offline" ||
              descriptor.action === "go_online" ||
              descriptor.action === "bind" ||
              descriptor.action === "unbind")) ||
          Boolean(instruction.taskId || instruction.platformCode)
        }
        onActionPress={(instruction, descriptor) => {
          if (
            instruction.platformCode &&
            (descriptor.action === "reauth" ||
              descriptor.action === "go_offline" ||
              descriptor.action === "go_online" ||
              descriptor.action === "bind" ||
              descriptor.action === "unbind")
          ) {
            router.push({
              pathname: "/platform-presence",
              params: {
                platformCode: instruction.platformCode,
                action: descriptor.action,
              },
            });
          } else if (instruction.taskId) {
            openTripWorkspace(instruction.taskId);
          } else if (instruction.platformCode) {
            router.push("/platform-presence");
          }
        }}
      />
      {renderContent()}

      {layoutVariant === "B" && selectedFilter !== "all" && tasks.length > 0 ? (
        <Text style={styles.activeFilterHint}>
          {driverMessage("m1827", [
            driverJobFilterOptions.find((item) => item.value === selectedFilter)
              ?.label ?? "",
          ])}
        </Text>
      ) : null}

      {syncIssueCount > 0 && !error ? (
        <Text style={styles.footerHint}>
          {driverMessage("m1828", [syncIssueCount])}
        </Text>
      ) : null}
    </Shell>
  );
}

const styles = StyleSheet.create({
  shellContent: {
    gap: 12,
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  loadingState: {
    minHeight: 360,
    alignItems: "center",
    justifyContent: "center",
    gap: 12,
  },
  loadingLabel: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "500",
    color: THEME.textMuted,
  },
  kpiRow: {
    flexDirection: "row",
    gap: 8,
  },
  filterRow: {
    marginHorizontal: -2,
  },
  filterRowContent: {
    flexDirection: "row",
    gap: 6,
    paddingBottom: 4,
  },
  filterPillWrap: {
    borderRadius: 999,
  },
  filterPillWrapSelected: {
    shadowColor: "#000000",
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.18,
    shadowRadius: 6,
    elevation: 2,
  },
  taskStack: {
    gap: 10,
  },
  taskCard: {
    borderRadius: 14,
  },
  taskCardForwarded: {
    borderLeftWidth: 3,
    borderLeftColor: THEME.accent,
  },
  taskCardDimmed: {
    opacity: 0.72,
  },
  taskCardSync: {
    borderColor: THEME.warnBorder,
  },
  cardTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  cardTopLead: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    flex: 1,
  },
  cardInlineStatus: {
    fontSize: 11,
    lineHeight: 14,
    fontWeight: "500",
    color: THEME.textMuted,
  },
  cardTaskCode: {
    fontSize: 11,
    lineHeight: 14,
    fontWeight: "600",
    fontFamily: THEME.monoFamily,
    color: THEME.textDim,
  },
  cardCopy: {
    marginTop: 8,
    gap: 3,
  },
  cardTitle: {
    fontSize: 16,
    lineHeight: 21,
    fontWeight: "600",
    color: THEME.text,
  },
  cardSubtitle: {
    fontSize: 12.5,
    lineHeight: 18,
    color: THEME.textMuted,
  },
  cardMeta: {
    fontSize: 11,
    lineHeight: 14,
    color: THEME.textDim,
    fontFamily: THEME.monoFamily,
  },
  cardPillRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    marginTop: 10,
  },
  cardAuthorityWrap: {
    marginTop: 10,
  },
  cardFooterRow: {
    marginTop: 12,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: THEME.border,
    borderStyle: "dashed",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  cardFooterStats: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    flexWrap: "wrap",
    flex: 1,
  },
  cardFare: {
    fontSize: 13,
    lineHeight: 16,
    fontWeight: "700",
    color: THEME.text,
    fontFamily: THEME.monoFamily,
  },
  deadlineRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  deadlineText: {
    fontSize: 11.5,
    lineHeight: 16,
    fontWeight: "500",
    color: THEME.warn,
  },
  deadlineDanger: {
    color: THEME.danger,
  },
  cardHint: {
    marginTop: 10,
    fontSize: 12,
    lineHeight: 17,
    color: THEME.textMuted,
  },
  cardHintDanger: {
    color: THEME.danger,
  },
  variantSummaryRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 2,
  },
  variantSummaryText: {
    fontSize: 12,
    lineHeight: 16,
    color: THEME.textMuted,
  },
  variantSummaryWarn: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: "600",
    color: THEME.warn,
  },
  variantSummarySpacer: {
    flex: 1,
  },
  variantSummaryMeta: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: "600",
    color: THEME.accent,
  },
  denseListCard: {
    overflow: "hidden",
  },
  denseRowWrap: {
    overflow: "hidden",
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: THEME.border,
  },
  swipeActionLayer: {
    ...StyleSheet.absoluteFillObject,
    flexDirection: "row",
  },
  swipeActionPanel: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  swipeActionAccept: {
    backgroundColor: THEME.success,
  },
  swipeActionReject: {
    backgroundColor: THEME.danger,
  },
  swipeActionLabel: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: "700",
    color: "#FFFFFF",
  },
  denseRowSurface: {
    backgroundColor: THEME.surface,
  },
  denseRowForwarded: {
    borderLeftWidth: 2,
    borderLeftColor: THEME.accent,
  },
  denseRowPressable: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  denseRowPressed: {
    backgroundColor: THEME.rowHover,
  },
  denseAccentBar: {
    width: 4,
    alignSelf: "stretch",
    borderRadius: 3,
  },
  denseAccentOwned: {
    backgroundColor: THEME.info,
  },
  denseAccentForwarded: {
    backgroundColor: THEME.accent,
  },
  denseCopy: {
    flex: 1,
    minWidth: 0,
  },
  denseMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginBottom: 3,
  },
  densePlatformCode: {
    fontSize: 10,
    lineHeight: 12,
    fontWeight: "700",
    fontFamily: THEME.monoFamily,
    letterSpacing: 0.4,
  },
  densePlatformCodeOwned: {
    color: THEME.info,
  },
  densePlatformCodeForwarded: {
    color: THEME.accent,
  },
  denseMetaDot: {
    width: 3,
    height: 3,
    borderRadius: 2,
    backgroundColor: THEME.borderStrong,
  },
  denseTaskCode: {
    fontSize: 10,
    lineHeight: 12,
    color: THEME.textDim,
    fontFamily: THEME.monoFamily,
  },
  denseTitle: {
    fontSize: 14,
    lineHeight: 18,
    fontWeight: "600",
    color: THEME.text,
  },
  denseStatusText: {
    marginTop: 2,
    fontSize: 11.5,
    lineHeight: 15,
    fontWeight: "500",
  },
  denseSwipeHint: {
    marginTop: 3,
    fontSize: 10.5,
    lineHeight: 14,
    color: THEME.textDim,
  },
  denseAside: {
    alignItems: "flex-end",
    minWidth: 72,
    gap: 3,
  },
  denseFare: {
    fontSize: 13,
    lineHeight: 16,
    fontWeight: "700",
    color: THEME.text,
    fontFamily: THEME.monoFamily,
  },
  denseDeadline: {
    fontSize: 10.5,
    lineHeight: 14,
    fontWeight: "600",
    color: THEME.warn,
    textAlign: "right",
  },
  emptyCard: {
    paddingVertical: 18,
  },
  emptyTitle: {
    fontSize: 15,
    lineHeight: 20,
    fontWeight: "700",
    color: THEME.text,
  },
  emptyBody: {
    marginTop: 6,
    fontSize: 12.5,
    lineHeight: 18,
    color: THEME.textMuted,
  },
  emptyActionRow: {
    marginTop: 14,
    flexDirection: "row",
  },
  emptyDenseState: {
    paddingHorizontal: 14,
    paddingVertical: 18,
  },
  activeFilterHint: {
    fontSize: 11.5,
    lineHeight: 16,
    color: THEME.textDim,
  },
  footerHint: {
    fontSize: 11.5,
    lineHeight: 16,
    color: THEME.textDim,
  },
  modalOverlay: {
    flex: 1,
    padding: 20,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(0,0,0,0.5)",
  },
  modalDialog: {
    width: "100%",
    maxWidth: 480,
  },
});
