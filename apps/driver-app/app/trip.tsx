import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Image,
  Modal,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { Redirect, useLocalSearchParams, useRouter } from "expo-router";
import * as ImagePicker from "expo-image-picker";
import { ApiClientError } from "@drts/api-client";
import type {
  ActionReceipt,
  DriverMatchingSuppression,
  DriverOpsInstruction,
  DriverTaskAction,
  DriverTaskListResponse,
  DriverTaskRecord,
  ForwardedDriverActionOutcome,
  ForwardedDriverActionResponse,
  OwnedOrderRecord,
  PlatformPresenceSummary,
  UiRefreshMetadata,
  UnifiedDriverTaskListResponse,
  UnifiedDriverTaskView,
} from "@drts/contracts";
import type { CanvasTone } from "@drts/ui-web/canvas-tokens";

import {
  Banner,
  Btn,
  Card,
  DL,
  Field,
  Input,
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
import DriverTripMap, {
  type DriverTripMapLocation,
} from "@/components/driver-trip-map";
import { getPlatformDisplayLabel } from "@/components/platform-task-badge";
import { OwnedTaskRejectionDialog } from "@/components/owned-task-rejection-dialog";
import {
  appendProofPhotos,
  buildCompletionExpenseItem,
  getCompletionProofRequirements,
  getCompletionSubmitBlocker,
  MAX_COMPLETION_PROOF_PHOTOS,
  normalizeCompletionProofText,
  parseCompletionExpenseAmountMinor,
  shouldDisableCompleteTripAction,
  shouldReloadTripAfterFailedAction,
  type ProofPhoto,
} from "@/lib/completion-proof";
import {
  acceptForwardedDriverOffer,
  formatDriverError,
  getDriverClient,
  getDriverId,
  getDriverIdentityIssue,
  getPendingDriverTaskCompletion,
  initializeDriverIdentity,
  isDriverIdentityHydrated,
  isDriverIdentityProvisioned,
  registerProtectedCacheClearHandler,
  rejectForwardedDriverOffer,
  replayPendingDriverTaskCompletion,
  settlePendingDriverTaskCompletion,
  submitDriverTaskCompletion,
} from "@/lib/api-client";
import {
  accumulateTripDistanceKm,
  calculateTripDurationSec,
  formatTripDistance,
  formatTripDuration,
  roundTripDistanceKm,
  type TripCoordinate,
} from "@/lib/trip-metrics";
import {
  getLatestDriverLocationUpdate,
  stopDriverLocationHeartbeat,
  subscribeToDriverLocationUpdates,
  syncDriverLocationHeartbeat,
} from "@/lib/driver-location-heartbeat";
import {
  getDriverAvailabilityStateEpoch,
  observeDriverTaskListForTracking,
  readActiveDriverHeartbeatSnapshotSync,
  readDriverTrackingObservationBaseline,
  reconcileDriverTracking,
} from "@/lib/driver-availability-tracking";
import {
  formatTrackingGapNotice,
  subscribeTrackingDiagnostic,
  type TrackingDiagnosticState,
} from "@/lib/driver-tracking-recovery";
import { getDriverLocale } from "@/lib/driver-locale";
import {
  useDriverLocale,
  useDriverStringResources,
} from "@/lib/driver-locale-context";
import { resetDriverAppToOnboarding } from "@/lib/driver-identity-routing";
import { driverMessage, localizeDriverText } from "@/lib/locale-presentation";
import { formatMoney } from "@/lib/money";
import {
  actualFareFields,
  emptyActualFareDraft,
  readActualFareInput,
  type ActualFareDraft,
} from "@/lib/actual-fare-input";
import {
  formatDriverServiceProductLabel,
  formatDriverTaskStatusLabel,
  formatForwardedDriverActionMessage,
  readDriverServiceProductCode,
} from "@/lib/operational-labels";
import {
  getTripExperienceState,
  getPrimaryTripAction,
  shouldShowTripCompletionProof,
  type TripExperienceState,
  type TripPrimaryActionKey,
} from "@/lib/trip-workflow";
import { getDriverStringResources } from "@/lib/strings";
import { usePendingCompletionReplay } from "@/lib/use-pending-completion-replay";
import {
  buildDriverTripNavigationModel,
  formatDriverNavigationStopLabel,
} from "@/lib/driver-navigation";

function ActionButton({
  label,
  onPress,
  disabled = false,
  variant = "primary",
  loading = false,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  variant?: "primary" | "secondary" | "danger";
  loading?: boolean;
}) {
  const isDanger = variant === "danger";

  return (
    <Btn
      theme={driverCanvasTheme}
      onPress={onPress}
      disabled={disabled}
      variant={variant === "primary" ? "primary" : "secondary"}
      danger={isDanger}
      size="md"
      icon={
        loading ? (
          <ActivityIndicator
            size="small"
            color={
              isDanger || variant === "primary"
                ? "#FFFFFF"
                : driverCanvasTheme.text
            }
          />
        ) : null
      }
      style={styles.actionButton}
    >
      {label}
    </Btn>
  );
}

function RouteMetricChip({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <View style={styles.routeMetricChip}>
      <Text style={styles.routeMetricLabel}>{label}</Text>
      <Text
        style={[
          styles.routeMetricValue,
          mono ? styles.routeMetricValueMono : null,
        ]}
      >
        {value}
      </Text>
    </View>
  );
}

function RouteStop({
  label,
  address,
  time,
  tone,
  last = false,
}: {
  label: string;
  address: string;
  time: string;
  tone: "pickup" | "dropoff";
  last?: boolean;
}) {
  const dotColor =
    tone === "pickup" ? driverCanvasTheme.success : driverCanvasTheme.danger;

  return (
    <View style={styles.routeStopRow}>
      <View style={styles.routeStopRail}>
        <View
          style={[
            styles.routeStopDot,
            {
              backgroundColor: dotColor,
              shadowColor: dotColor,
            },
          ]}
        />
        {last ? null : <View style={styles.routeStopConnector} />}
      </View>
      <View style={styles.routeStopCopy}>
        <Text style={styles.routeStopLabel}>{label}</Text>
        <Text style={styles.routeStopAddress}>{address}</Text>
        <Text style={styles.routeStopTime}>{time}</Text>
      </View>
    </View>
  );
}

function StatusDot({
  tone,
}: {
  tone: "success" | "warning" | "danger" | "neutral";
}) {
  const colorSet = getCanvasToneSet(toCanvasTone(tone));

  return (
    <View
      style={[
        styles.statusDot,
        {
          backgroundColor: colorSet.fg,
          shadowColor: colorSet.fg,
        },
      ]}
    />
  );
}

function RouteLockedBadge() {
  const { driverStrings } = useDriverStringResources();
  return (
    <Pill theme={driverCanvasTheme} tone="warn" dot>
      {driverStrings.trip.routeLocked}
    </Pill>
  );
}

const TRIP_PLATFORM_INSTRUCTION_ACTIONS = new Set([
  "reauth",
  "go_offline",
  "go_online",
  "bind",
  "unbind",
]);

function isForwardedTask(
  task: DriverTaskRecord | null,
  view?: UnifiedDriverTaskView | null,
): boolean {
  if (view) {
    return view.orderDomain === "forwarded";
  }
  return Boolean(task?.sourcePlatform && task.sourcePlatform !== "drts");
}

function normalizeSuppressionScope(
  value: string | null | undefined,
): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed ? trimmed : null;
}

function hasApplicableActiveSuppression(
  suppressions: readonly DriverMatchingSuppression[],
  options?: {
    platformCode?: string | null;
    serviceBucket?: string | null;
    nowMs?: number;
  },
): boolean {
  const nowMs = options?.nowMs ?? Date.now();
  const taskPlatformCode = normalizeSuppressionScope(options?.platformCode);
  const taskServiceBucket = normalizeSuppressionScope(options?.serviceBucket);
  return suppressions.some((item) => {
    if (item.status !== "active") {
      return false;
    }
    if (item.expiresAt) {
      const expiresMs = Date.parse(item.expiresAt);
      if (!Number.isNaN(expiresMs) && expiresMs <= nowMs) {
        return false;
      }
    }
    const suppressionPlatform = normalizeSuppressionScope(item.platformCode);
    if (
      suppressionPlatform !== null &&
      (taskPlatformCode === null || suppressionPlatform !== taskPlatformCode)
    ) {
      return false;
    }
    const suppressionBucket = normalizeSuppressionScope(item.serviceBucket);
    if (
      suppressionBucket !== null &&
      (taskServiceBucket === null || suppressionBucket !== taskServiceBucket)
    ) {
      return false;
    }
    return true;
  });
}

function isOwnedTaskActionAuthorized(
  task: DriverTaskRecord | null,
  taskView: UnifiedDriverTaskView | null,
  action: DriverTaskAction,
  suppressions: readonly DriverMatchingSuppression[],
  serviceBucket?: string | null,
): boolean {
  if (
    action === "accept" &&
    hasApplicableActiveSuppression(suppressions, {
      platformCode: task?.sourcePlatform ?? taskView?.sourcePlatform ?? "drts",
      serviceBucket:
        serviceBucket ?? taskView?.orderSummary?.serviceBucket ?? null,
    })
  ) {
    return false;
  }
  if (Array.isArray(task?.availableActions)) {
    const taskDescriptor = task.availableActions.find(
      (item) => item.action === action,
    );
    if (!taskDescriptor || !taskDescriptor.enabled) {
      return false;
    }
  }
  if (taskView) {
    if (Array.isArray(taskView.availableActions)) {
      const viewDescriptor = taskView.availableActions.find(
        (item) => item.action === action,
      );
      if (!viewDescriptor || !viewDescriptor.enabled) {
        return false;
      }
    }
    if (
      Array.isArray(taskView.allowedActions) &&
      (action === "reject" || taskView.allowedActions.length === 0) &&
      !taskView.allowedActions.includes(action)
    ) {
      return false;
    }
  }
  return true;
}

function mapOwnedPrimaryActionToTaskAction(
  action: TripPrimaryActionKey,
  taskStatus: DriverTaskRecord["status"] | undefined,
): DriverTaskAction {
  if (
    taskStatus === "on_trip" &&
    (action === "arrived" || action === "depart")
  ) {
    return "complete";
  }
  if (action === "arrived") {
    return "arrived_pickup";
  }
  return action;
}

function mapUnifiedStatusToTaskRecordStatus(
  localStatus: string,
): DriverTaskRecord["status"] {
  switch (localStatus) {
    case "accepted":
    case "confirmed_by_platform":
    case "accept_pending":
      return "accepted";
    case "enroute_pickup":
      return "enroute_pickup";
    case "arrived_pickup":
      return "arrived_pickup";
    case "on_trip":
      return "on_trip";
    case "proof_pending":
      return "proof_pending";
    case "completed":
    case "completed_synced":
      return "completed";
    case "rejected":
      return "rejected";
    case "cancelled":
    case "cancelled_by_platform":
    case "lost_race":
      return "cancelled";
    case "broadcasted":
    case "pending_acceptance":
    default:
      return "pending_acceptance";
  }
}

function buildTaskRecordFromUnifiedView(
  view: UnifiedDriverTaskView,
  fallbackDriverId: string | null,
): DriverTaskRecord {
  const timestamp = view.updatedAt ?? new Date().toISOString();
  return {
    taskId: view.taskId,
    orderId: view.orderId,
    dispatchJobId: view.taskId,
    assignmentId: view.taskId,
    driverId: fallbackDriverId ?? "",
    vehicleId: "",
    sourcePlatform:
      view.orderDomain === "forwarded"
        ? (view.sourcePlatform ?? "external")
        : null,
    routeProvided: false,
    waypoints: [],
    status: mapUnifiedStatusToTaskRecordStatus(view.localStatus),
    acceptedAt: null,
    departedAt: null,
    arrivedPickupAt: null,
    startedAt: null,
    completedAt: null,
    actualDistanceKm: null,
    actualDurationSec: null,
    fare: null,
    proof: null,
    ...(view.availableActions
      ? { availableActions: view.availableActions }
      : {}),
    ...(view.opsInstructions ? { opsInstructions: view.opsInstructions } : {}),
    ...(view.matchingSuppressions
      ? { matchingSuppressions: view.matchingSuppressions }
      : {}),
    ...(view.refresh ? { refresh: view.refresh } : {}),
    updatedAt: timestamp,
  } as DriverTaskRecord;
}

const HEARTBEAT_TRACKED_TASK_STATUSES = new Set([
  "accepted",
  "enroute_pickup",
  "arrived_pickup",
  "on_trip",
  "proof_pending",
]);

function formatTripActionSuccessLabel(action: TripPrimaryActionKey): string {
  return getDriverStringResources(getDriverLocale())
    .driverTripActionSuccessLabels[action];
}

function getErrorMessage(error: unknown): string {
  return formatDriverError(error, driverMessage("m1311"));
}

function getCanvasToneSet(tone: CanvasTone) {
  switch (tone) {
    case "success":
      return {
        fg: driverCanvasTheme.success,
        bg: driverCanvasTheme.successBg,
        bd: driverCanvasTheme.successBorder,
      };
    case "warn":
      return {
        fg: driverCanvasTheme.warn,
        bg: driverCanvasTheme.warnBg,
        bd: driverCanvasTheme.warnBorder,
      };
    case "danger":
      return {
        fg: driverCanvasTheme.danger,
        bg: driverCanvasTheme.dangerBg,
        bd: driverCanvasTheme.dangerBorder,
      };
    case "info":
      return {
        fg: driverCanvasTheme.info,
        bg: driverCanvasTheme.infoBg,
        bd: driverCanvasTheme.infoBorder,
      };
    case "accent":
      return {
        fg: driverCanvasTheme.accent,
        bg: driverCanvasTheme.accentBg,
        bd: driverCanvasTheme.accentBorder,
      };
    case "neutral":
    default:
      return {
        fg: driverCanvasTheme.textMuted,
        bg: driverCanvasTheme.neutralBg,
        bd: driverCanvasTheme.neutralBorder,
      };
  }
}

function toCanvasTone(tone: StatusTone): CanvasTone {
  switch (tone) {
    case "warning":
      return "warn";
    case "danger":
      return "danger";
    case "neutral":
      return "neutral";
    case "success":
    default:
      return "success";
  }
}

function toBannerTone(
  tone: StatusTone | CanvasTone,
): Exclude<CanvasTone, "neutral"> {
  if (tone === "warning" || tone === "warn") {
    return "warn";
  }
  if (tone === "danger") {
    return "danger";
  }
  if (tone === "success") {
    return "success";
  }
  if (tone === "accent") {
    return "accent";
  }
  return "info";
}

// Taiwan has used UTC+8 without daylight saving since 1979, so a fixed offset
// gives Taiwan local time on any device clock or time-zone setting.
const TAIWAN_UTC_OFFSET_MS = 8 * 60 * 60 * 1000;

/** "YYYY-MM-DDTHH:mm…" in Taiwan local time, or null for a missing value. */
function toTaiwanLocalIso(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }

  return new Date(parsed.getTime() + TAIWAN_UTC_OFFSET_MS).toISOString();
}

/** "HH:mm" in Taiwan local time. */
function formatShortTime(value: string | null | undefined): string | null {
  return toTaiwanLocalIso(value)?.slice(11, 16) ?? null;
}

/** "YYYY-MM-DD HH:mm" in Taiwan local time. */
function formatTimestamp(value: string | null | undefined): string | null {
  return toTaiwanLocalIso(value)?.replace("T", " ").slice(0, 16) ?? null;
}

/** One fixed line; raw platform sync text is ops wording, not driver copy. */
function getPlatformSyncProblemCopy(): string {
  return driverMessage("m1982");
}

// Fulfillment facts come from the selected task's existing owned-order read.
// These are booking details, not a claim of external program verification.
function getPartnerFulfillmentRows(
  order: OwnedOrderRecord | null,
): { label: string; value: string }[] | null {
  if (!order || order.serviceBucket !== "business_dispatch") return null;
  const copy =
    getDriverStringResources(getDriverLocale()).driverStrings.trip.fulfillment;
  const text = (value: string | null | undefined) =>
    typeof value === "string" && value.trim() ? value.trim() : copy.notProvided;
  const count = (value: number | null | undefined) =>
    value == null ? copy.notProvided : String(value);
  const row = (label: string, value: string) => ({ label, value });
  switch (order.businessDispatchSubtype) {
    case "credit_card_airport_transfer":
      return [
        row(
          copy.direction,
          order.direction === "pickup"
            ? copy.pickup
            : order.direction === "dropoff"
              ? copy.dropoff
              : copy.notProvided,
        ),
        row(copy.flightNo, text(order.flightNo)),
        row(copy.terminal, text(order.terminal)),
        row(copy.luggageCount, count(order.luggageCount)),
      ];
    case "travel_agency_transfer": {
      const details =
        order.partnerBookingDetails?.subtype === "travel_agency_transfer"
          ? order.partnerBookingDetails
          : null;
      return [
        row(copy.groupCode, text(details?.groupCode)),
        row(copy.groupSize, count(details?.groupSize)),
        row(copy.meetingPoint, text(details?.meetingPoint)),
        row(copy.itineraryLink, text(details?.itineraryLink)),
        row(copy.guideName, text(order.onsiteContact?.name)),
        row(copy.guidePhone, text(order.onsiteContact?.phone)),
        row(copy.plannedStops, text((details?.viaStops ?? []).join(" → "))),
        row(copy.signage, text(details?.signage)),
        row(
          copy.rosterPassengers,
          text((details?.rosterPassengers ?? []).join("、")),
        ),
      ];
    }
    case "insurance_replacement_vehicle": {
      const details =
        order.partnerBookingDetails?.subtype === "insurance_replacement_vehicle"
          ? order.partnerBookingDetails
          : null;
      return [
        row(copy.claimNumber, text(details?.claimNumber)),
        row(copy.claimantName, text(details?.claimantName)),
        row(
          copy.replacementVehicleClass,
          text(details?.replacementVehicleClass),
        ),
        row(
          copy.replacementStart,
          formatTimestamp(details?.replacementStart) ?? copy.notProvided,
        ),
        row(
          copy.replacementEnd,
          formatTimestamp(details?.replacementEnd) ?? copy.notProvided,
        ),
        row(copy.caseHandler, text(details?.caseHandler)),
      ];
    }
    default:
      return null;
  }
}

// Ordinary phone fulfillment uses the selected task's canonical requirements.
// Never substitute the passenger profile for a missing selected contact.
function getPhoneFulfillmentRows(
  order: OwnedOrderRecord | null,
  task: DriverTaskRecord | null,
): { label: string; value: string }[] | null {
  if (!order || order.orderSource !== "phone") return null;
  const requirements =
    task?.orderId === order.orderId
      ? (task.bookingRequirements ?? order.bookingRequirements)
      : order.bookingRequirements;
  const copy =
    getDriverStringResources(getDriverLocale()).driverStrings.trip.fulfillment;
  const text = (value: string | null | undefined) =>
    typeof value === "string" && value.trim() ? value.trim() : copy.notProvided;
  const count = (value: number | null | undefined) =>
    value == null ? copy.notProvided : String(value);
  const role = requirements?.driverContactRole;
  const contact =
    role === "booker"
      ? requirements?.bookerContact
      : role === "passenger"
        ? requirements?.passengerContact
        : undefined;
  return [
    {
      label: copy.contactRole,
      value:
        role === "booker"
          ? copy.bookerContact
          : role === "passenger"
            ? copy.passengerContact
            : copy.notProvided,
    },
    { label: copy.contactName, value: text(contact?.name) },
    { label: copy.contactPhone, value: text(contact?.phone) },
    { label: copy.passengerCount, value: count(requirements?.passengerCount) },
    { label: copy.luggageCount, value: count(requirements?.luggageCount) },
    {
      label: copy.luggageSize,
      value:
        requirements?.luggageSize === "standard"
          ? copy.standardLuggage
          : requirements?.luggageSize === "oversized"
            ? copy.oversizedLuggage
            : copy.notProvided,
    },
  ];
}

function formatPickupStopTime(order: OwnedOrderRecord | null): string {
  const start = formatShortTime(order?.reservationWindowStart);
  return start ? driverMessage("m1467", [start]) : driverMessage("m1073");
}

function formatDropoffStopTime(order: OwnedOrderRecord | null): string {
  const end = formatShortTime(order?.reservationWindowEnd);
  if (end) {
    return driverMessage("m1467", [end]);
  }
  if (order?.etaSnapshot?.etaMinutes != null) {
    return driverMessage("m1004", [order.etaSnapshot.etaMinutes]);
  }
  return driverMessage("m1073");
}

function getTrackingDescriptor(
  isForwardedTrip: boolean,
  locationTrackingState: LocationTrackingState,
  locationTrackingMessage: string | null,
  recordingActive: boolean,
  taskStatus: string | null | undefined,
) {
  const localizedTrackingMessage = localizeDriverText(locationTrackingMessage);
  if (isForwardedTrip) {
    return {
      label: driverMessage("m0392"),
      tone: "neutral" as const,
      detail: driverMessage("m1983"),
    };
  }

  if (recordingActive) {
    return {
      label: driverMessage("m1617"),
      tone: "danger" as const,
      detail: localizedTrackingMessage ?? driverMessage("m0769"),
    };
  }

  if (taskStatus === "completed") {
    return {
      label: driverMessage("m0175"),
      tone: "neutral" as const,
      detail: driverMessage("m1984"),
    };
  }

  if (taskStatus === "cancelled" || taskStatus === "rejected") {
    return {
      label: driverMessage("m0163"),
      tone: "neutral" as const,
      detail: driverMessage("m0637"),
    };
  }

  if (locationTrackingState === "requesting_permission") {
    return {
      label: driverMessage("m1323"),
      tone: "warning" as const,
      detail: driverMessage("m0848"),
    };
  }

  if (
    locationTrackingState === "permission_denied" ||
    locationTrackingState === "error"
  ) {
    return {
      label: driverMessage("m1517"),
      tone: "warning" as const,
      detail: localizedTrackingMessage ?? driverMessage("m0846"),
    };
  }

  return {
    label: driverMessage("m0960"),
    tone: "neutral" as const,
    detail: driverMessage("m1985"),
  };
}

type LocationTrackingState =
  | "idle"
  | "requesting_permission"
  | "active"
  | "permission_denied"
  | "error";

function parseStartedAtMs(task: DriverTaskRecord | null): number | null {
  if (!task?.startedAt) {
    return null;
  }

  const parsed = Date.parse(task.startedAt);
  return Number.isNaN(parsed) ? null : parsed;
}

function shouldShowTripMetrics(task: DriverTaskRecord | null): boolean {
  return Boolean(
    task?.status === "on_trip" ||
    task?.startedAt ||
    task?.actualDistanceKm != null ||
    task?.actualDurationSec != null,
  );
}

type StatusTone = "success" | "warning" | "danger" | "neutral";
type TripScreenExperienceState = TripExperienceState | "forwarded_rejected";

function applyForwardedActionExperienceState(
  baseState: TripExperienceState | null,
  forwardedActionResult: ForwardedDriverActionResponse | null,
  task?: DriverTaskRecord | null,
  taskView?: UnifiedDriverTaskView | null,
): TripScreenExperienceState | null {
  if (!baseState) {
    return baseState;
  }
  if (baseState === "owned_active") {
    return baseState;
  }
  if (forwardedActionResult) {
    switch (forwardedActionResult.outcome) {
      case "accept_pending":
        return "forwarded_pending";
      case "confirmed_by_platform":
        return "forwarded_confirmed";
      case "completed_synced":
        return "forwarded_completed";
      case "lost_race":
        return "forwarded_lost";
      case "cancelled_by_platform":
        return "forwarded_cancelled";
      case "sync_failed":
        return "sync_failed";
      case "rejected":
        return "forwarded_rejected";
    }
  }
  if (
    baseState === "forwarded_cancelled" &&
    (taskView?.localStatus === "rejected" || task?.status === "rejected") &&
    taskView?.nativeStatus !== "cancelled_by_platform"
  ) {
    return "forwarded_rejected";
  }

  return baseState;
}

function describeForwardedActionOutcome(
  outcome: ForwardedDriverActionOutcome,
  action: ForwardedDriverActionResponse["action"],
): { title: string; tone: StatusTone } {
  switch (outcome) {
    case "accept_pending":
      return { title: driverMessage("m0155"), tone: "warning" };
    case "confirmed_by_platform":
      return { title: driverMessage("m0316"), tone: "success" };
    case "completed_synced":
      return { title: driverMessage("m0309"), tone: "neutral" };
    case "lost_race":
      return { title: driverMessage("m0834"), tone: "neutral" };
    case "cancelled_by_platform":
      return { title: driverMessage("m0795"), tone: "neutral" };
    case "sync_failed":
      return { title: driverMessage("m0331"), tone: "danger" };
    case "rejected":
      return {
        title:
          action === "reject" ? driverMessage("m0165") : driverMessage("m0645"),
        tone: "neutral",
      };
  }

  return { title: driverMessage("m0332"), tone: "neutral" };
}

function getTripStatusPresentation(
  state: TripScreenExperienceState | null,
  task: DriverTaskRecord | null,
  locationTrackingState: LocationTrackingState,
  locationTrackingMessage: string | null,
): {
  label: string;
  tone: StatusTone;
  detail: string;
} {
  const localizedTrackingMessage = localizeDriverText(locationTrackingMessage);
  switch (state) {
    case "forwarded_offered":
      return {
        label: driverMessage("m0344"),
        tone: "warning",
        detail: driverMessage("m1172"),
      };
    case "forwarded_pending":
      return {
        label: driverMessage("m1317"),
        tone: "warning",
        detail: driverMessage("m0156"),
      };
    case "forwarded_confirmed":
      return {
        label: driverMessage("m0313"),
        tone: "success",
        detail: driverMessage("m1986"),
      };
    case "forwarded_completed":
      return {
        label: driverMessage("m0310"),
        tone: "neutral",
        detail: driverMessage("m1987"),
      };
    case "forwarded_lost":
      return {
        label: driverMessage("m0833"),
        tone: "neutral",
        detail: driverMessage("m1988"),
      };
    case "forwarded_rejected":
      return {
        label: driverMessage("m0165"),
        tone: "neutral",
        detail: driverMessage("m0154"),
      };
    case "forwarded_cancelled":
      return {
        label: driverMessage("m0338"),
        tone: "neutral",
        detail: driverMessage("m0797"),
      };
    case "sync_failed":
      return {
        label: driverMessage("m0588"),
        tone: "danger",
        detail: driverMessage("m1500"),
      };
    case "owned_active":
    default:
      switch (task?.status) {
        case "pending_acceptance":
          return {
            label: driverMessage("m0971"),
            tone: "warning",
            detail: driverMessage("m1989"),
          };
        case "accepted":
        case "enroute_pickup":
          return {
            label: driverMessage("m0933"),
            tone: "success",
            detail: driverMessage("m1577"),
          };
        case "arrived_pickup":
          return {
            label: driverMessage("m0140"),
            tone: "success",
            detail: driverMessage("m1548"),
          };
        case "on_trip":
          if (locationTrackingState === "active") {
            return {
              label: driverMessage("m0697"),
              tone: "success",
              detail: localizedTrackingMessage ?? driverMessage("m0769"),
            };
          }
          return {
            label: driverMessage("m0690"),
            tone: "success",
            detail: driverMessage("m0845"),
          };
        case "proof_pending":
          return {
            label: driverMessage("m0961"),
            tone: "warning",
            detail: driverMessage("m0725"),
          };
        case "cancelled":
          return {
            label: driverMessage("m0550"),
            tone: "neutral",
            detail: driverMessage("m0636"),
          };
        case "rejected":
          return {
            label: driverMessage("m0164"),
            tone: "neutral",
            detail: driverMessage("m0154"),
          };
        case "completed":
          return {
            label: driverMessage("m0682"),
            tone: "neutral",
            detail: driverMessage("m0549"),
          };
        default:
          return {
            label: formatDriverTaskStatusLabel(
              task?.status ?? "pending_acceptance",
            ),
            tone:
              String(task?.status ?? "") === "pending_acceptance"
                ? "warning"
                : "success",
            detail: driverMessage("m1990"),
          };
      }
  }
}

function getTripLockBody(state: TripScreenExperienceState | null): {
  icon: keyof typeof Ionicons.glyphMap;
  title: string;
  detail: string;
} | null {
  switch (state) {
    case "forwarded_pending":
      return {
        icon: "time-outline",
        title: driverMessage("m0433"),
        detail: driverMessage("m0333"),
      };
    case "forwarded_completed":
      return {
        icon: "checkmark-done-outline",
        title: driverMessage("m0343"),
        detail: driverMessage("m1991"),
      };
    case "forwarded_lost":
      return {
        icon: "close-circle-outline",
        title: driverMessage("m0388"),
        detail: driverMessage("m1992"),
      };
    case "forwarded_rejected":
      return {
        icon: "close-circle-outline",
        title: driverMessage("m0165"),
        detail: driverMessage("m0154"),
      };
    case "forwarded_cancelled":
      return {
        icon: "ban-outline",
        title: driverMessage("m0311"),
        detail: driverMessage("m0646"),
      };
    case "sync_failed":
      return {
        icon: "alert-circle-outline",
        title: driverMessage("m0588"),
        detail: driverMessage("m0997"),
      };
    default:
      return null;
  }
}

function getIdleBottomActionLabel(state: TripScreenExperienceState | null) {
  switch (state) {
    case "forwarded_pending":
      return driverMessage("m1317");
    case "forwarded_confirmed":
      return driverMessage("m0800");
    case "forwarded_completed":
      return driverMessage("m0791");
    case "forwarded_lost":
      return driverMessage("m0308");
    case "forwarded_rejected":
      return driverMessage("m0165");
    case "forwarded_cancelled":
      return driverMessage("m0794");
    case "sync_failed":
      return driverMessage("m1321");
    default:
      return driverMessage("m0473");
  }
}

type TripAuthorityBannerDescriptor = {
  title: string;
  /** Platform name pill for forwarded trips; owned trips show no pill. */
  authorityLabel: string | null;
  description: string;
  tone: Exclude<CanvasTone, "neutral">;
  icon: keyof typeof Ionicons.glyphMap;
};

function getTripAuthorityBannerProps(
  task: DriverTaskRecord | null,
  state: TripScreenExperienceState | null,
): TripAuthorityBannerDescriptor {
  if (!task || !isForwardedTask(task)) {
    if (task && ["cancelled", "rejected", "completed"].includes(task.status)) {
      const completed = task.status === "completed";
      // The header and status card already state the result.
      return {
        title: driverMessage("m1740"),
        authorityLabel: null,
        description: completed
          ? driverMessage("m0684")
          : driverMessage("m0638"),
        tone: "info",
        icon: completed ? "checkmark-done-outline" : "close-circle-outline",
      };
    }
    return {
      title: driverMessage("m1740"),
      authorityLabel: null,
      description: driverMessage("m1993"),
      tone: "accent",
      icon: "shield-checkmark",
    };
  }

  const platformAuthorityLabel = driverMessage("m0305", [
    getPlatformDisplayLabel(task.sourcePlatform),
  ]);
  switch (state) {
    case "forwarded_offered":
      return {
        title: driverMessage("m0812"),
        authorityLabel: platformAuthorityLabel,
        description: driverMessage("m0647"),
        tone: "info",
        icon: "swap-horizontal-outline",
      };
    case "forwarded_pending":
      return {
        title: driverMessage("m1319"),
        authorityLabel: platformAuthorityLabel,
        description: driverMessage("m1994"),
        tone: "warn",
        icon: "time-outline",
      };
    case "forwarded_confirmed":
      return {
        title: driverMessage("m0800"),
        authorityLabel: platformAuthorityLabel,
        description: driverMessage("m1995"),
        tone: "success",
        icon: "checkmark-circle-outline",
      };
    case "forwarded_completed":
      return {
        title: driverMessage("m0791"),
        authorityLabel: platformAuthorityLabel,
        description: driverMessage("m1996"),
        tone: "info",
        icon: "checkmark-done-outline",
      };
    case "forwarded_lost":
      return {
        title: driverMessage("m0307"),
        authorityLabel: platformAuthorityLabel,
        description: driverMessage("m1988"),
        tone: "warn",
        icon: "close-circle-outline",
      };
    case "forwarded_rejected":
      return {
        title: driverMessage("m0165"),
        authorityLabel: platformAuthorityLabel,
        description: driverMessage("m0154"),
        tone: "info",
        icon: "close-circle-outline",
      };
    case "forwarded_cancelled":
      return {
        title: driverMessage("m0794"),
        authorityLabel: platformAuthorityLabel,
        description: driverMessage("m1997"),
        tone: "warn",
        icon: "ban-outline",
      };
    case "sync_failed":
      return {
        title: driverMessage("m0330"),
        authorityLabel: platformAuthorityLabel,
        description: driverMessage("m1998"),
        tone: "danger",
        icon: "alert-circle-outline",
      };
    default:
      return {
        title: driverMessage("m1999"),
        authorityLabel: platformAuthorityLabel,
        description: driverMessage("m2000"),
        tone: "info",
        icon: "swap-horizontal-outline",
      };
  }
}

function isTemporaryTripRefreshError(error: unknown): boolean {
  if (error instanceof ApiClientError) {
    return error.statusCode === 429 || error.statusCode >= 500;
  }
  return (
    error instanceof TypeError ||
    (error instanceof Error &&
      ["AbortError", "TimeoutError"].includes(error.name))
  );
}

function pickEarliestExpiringRefresh(
  candidates: ReadonlyArray<UiRefreshMetadata | null | undefined>,
  nowMs: number,
): UiRefreshMetadata | null {
  const valid = candidates.filter((c): c is UiRefreshMetadata => Boolean(c));
  if (valid.length === 0) {
    return null;
  }
  const alreadyStale = valid.find((c) => isUiRefreshStaleOrCached(c, nowMs));
  if (alreadyStale) {
    return alreadyStale;
  }
  let earliest = valid[0]!;
  let earliestRemaining = getUiRefreshRemainingFreshMs(earliest, nowMs);
  for (let i = 1; i < valid.length; i += 1) {
    const candidate = valid[i]!;
    const remaining = getUiRefreshRemainingFreshMs(candidate, nowMs);
    if (
      remaining !== null &&
      (earliestRemaining === null || remaining < earliestRemaining)
    ) {
      earliest = candidate;
      earliestRemaining = remaining;
    }
  }
  return earliest;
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

function hasTripRouteVersion(
  record: Pick<DriverTaskRecord, "routeRevision" | "routeHistory"> | null,
): boolean {
  return (
    record?.routeRevision !== undefined || record?.routeHistory !== undefined
  );
}

function acceptsOwnedTripRoutePair(
  task: DriverTaskRecord,
  order: OwnedOrderRecord,
  previousRevision?: number,
): boolean {
  if (!hasTripRouteVersion(task) && !hasTripRouteVersion(order)) {
    return previousRevision === undefined;
  }

  const revision = task.routeRevision;
  return (
    revision !== undefined &&
    Number.isSafeInteger(revision) &&
    revision >= (previousRevision ?? 1) &&
    order.orderId === task.orderId &&
    order.routeRevision === revision &&
    task.routeHistory?.length === revision &&
    order.routeHistory?.length === revision &&
    !buildDriverTripNavigationModel({ task, order }).waypointProgress
      .unavailable
  );
}

type TripSubmission = {
  action: string;
  driverId: string;
  isCurrent: () => boolean;
  endWrite: () => void;
  finish: () => void;
};

// The replay hook releases through its latest setter. Key this component by
// task so a late replay cannot call the next task's setter, even on A → B → A.
function TripCompletionReplay({
  beginSubmission,
  ...params
}: Omit<
  Parameters<typeof usePendingCompletionReplay>[0],
  "setSubmittingAction"
> & {
  beginSubmission: (action: string) => TripSubmission | null;
}) {
  const replay = useRef<TripSubmission | null>(null);
  usePendingCompletionReplay({
    ...params,
    setSubmittingAction(action) {
      if (action) {
        replay.current = beginSubmission(action);
      } else {
        replay.current?.finish();
        replay.current = null;
      }
    },
    replayPendingCompletion: async () =>
      replay.current?.isCurrent() ? params.replayPendingCompletion() : null,
  });
  return null;
}

export default function TripScreen() {
  const locale = useDriverLocale();
  const { driverStrings, driverTaskActionLabels } = useDriverStringResources();
  const { taskId } = useLocalSearchParams<{ taskId?: string | string[] }>();
  const selectedTaskId = Array.isArray(taskId) ? taskId[0] : taskId;
  const selectedTaskIdRef = useRef(selectedTaskId);
  selectedTaskIdRef.current = selectedTaskId;
  const [loadedTaskDetail, setTaskDetail] = useState<DriverTaskRecord | null>(
    null,
  );
  const taskDetail =
    selectedTaskId && loadedTaskDetail?.taskId !== selectedTaskId
      ? null
      : loadedTaskDetail;
  const taskDetailRef = useRef(taskDetail);
  taskDetailRef.current = taskDetail;
  const tripMountedRef = useRef(true);
  const tripLoadGenerationRef = useRef(0);
  const tripLoadPendingRef = useRef(false);
  const tripRefreshTimerRef = useRef<ReturnType<typeof setInterval> | null>(
    null,
  );
  const [orderDetail, setOrderDetail] = useState<OwnedOrderRecord | null>(null);
  const orderDetailRef = useRef(orderDetail);
  orderDetailRef.current = orderDetail;
  const [actualFareState, setActualFareState] = useState<{
    taskId: string | null;
    draft: ActualFareDraft;
  }>({ taskId: null, draft: emptyActualFareDraft() });
  const [proofPhotos, setProofPhotos] = useState<ProofPhoto[]>([]);
  const completionDraftGenerationRef = useRef(0);
  const [signoffReference, setSignoffReference] = useState("");
  const [expenseType, setExpenseType] = useState("");
  const [expenseAmount, setExpenseAmount] = useState("");
  const [expenseAttachmentRef, setExpenseAttachmentRef] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | (() => string) | null>(null);
  const [submittingAction, setSubmittingAction] = useState<string | null>(null);
  const submissionRef = useRef<TripSubmission | null>(null);
  // A pending write follows its task across navigation. Once it settles,
  // only the current screen stays locked for the subsequent readback.
  const pendingWritesRef = useRef(new Map<string, TripSubmission>());

  // All actions acquire synchronously, before React updates the buttons.
  // Object identity distinguishes successive submissions of the same task.
  function beginSubmission(
    action: string,
    source: "press" | "replay" = "press",
  ): TripSubmission | null {
    const taskId = taskDetail?.taskId;
    if (!taskId || submissionRef.current || !isDriverIdentityProvisioned())
      return null;
    const driverId = getDriverId();
    const isCurrentTask = () =>
      tripMountedRef.current &&
      selectedTaskIdRef.current === selectedTaskId &&
      taskDetailRef.current?.taskId === taskId &&
      isDriverIdentityProvisioned() &&
      getDriverId() === driverId;
    if (!isCurrentTask()) return null;
    const submission: TripSubmission = {
      action,
      driverId,
      isCurrent: () => submissionRef.current === submission && isCurrentTask(),
      endWrite() {
        if (pendingWritesRef.current.get(taskId) === submission)
          pendingWritesRef.current.delete(taskId);
      },
      finish() {
        submission.endWrite();
        if (submissionRef.current !== submission) return;
        submissionRef.current = null;
        if (tripMountedRef.current) setSubmittingAction(null);
      },
    };
    submissionRef.current = submission;
    if (source === "press") pendingWritesRef.current.set(taskId, submission);
    setSubmittingAction(action);
    return submission;
  }

  const [ownedRejectionOpen, setOwnedRejectionOpen] = useState(false);
  const [ownedRejectionError, setOwnedRejectionError] = useState<
    string | (() => string) | null
  >(null);
  type PendingForwardedRejectTarget = {
    taskId: string;
    offerEpoch: number | null;
    driverId: string | null;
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
  type PendingOwnedCompleteTarget = {
    taskId: string;
    driverId: string | null;
  };
  const [pendingOwnedComplete, setPendingOwnedCompleteState] =
    useState<PendingOwnedCompleteTarget | null>(null);
  const pendingOwnedCompleteRef = useRef<PendingOwnedCompleteTarget | null>(
    null,
  );
  function setPendingOwnedComplete(next: PendingOwnedCompleteTarget | null) {
    pendingOwnedCompleteRef.current = next;
    setPendingOwnedCompleteState(next);
  }
  const [forwardedActionResult, setForwardedActionResult] =
    useState<ForwardedDriverActionResponse | null>(null);
  type CompletedForwardedRejectState = {
    driverId: string | null;
    taskId: string;
    taskSnapshot: DriverTaskRecord;
    taskViewSnapshot: UnifiedDriverTaskView | null;
    result: ForwardedDriverActionResponse;
  };
  const [completedForwardedReject, setCompletedForwardedReject] =
    useState<CompletedForwardedRejectState | null>(null);
  const completedForwardedRejectRef = useRef(completedForwardedReject);
  completedForwardedRejectRef.current = completedForwardedReject;
  const [taskViewDetail, setTaskViewDetail] =
    useState<UnifiedDriverTaskView | null>(null);
  const taskViewDetailRef = useRef(taskViewDetail);
  taskViewDetailRef.current = taskViewDetail;
  const claimedPendingCompletionRef = useRef<{
    taskId: string;
    requestId: string;
    driverId: string | null;
  } | null>(null);
  const [platformPresenceSummary, setPlatformPresenceSummary] =
    useState<PlatformPresenceSummary | null>(null);
  const [tripRefresh, setTripRefresh] = useState<UiRefreshMetadata | null>(
    null,
  );
  const tripRefreshRef = useRef(tripRefresh);
  tripRefreshRef.current = tripRefresh;
  const [, setRefreshFreshnessTick] = useState(0);
  const [tripOpsInstructions, setTripOpsInstructions] = useState<
    DriverOpsInstruction[]
  >([]);
  const [tripSuppressions, setTripSuppressions] = useState<
    DriverMatchingSuppression[]
  >([]);
  const tripSuppressionsRef = useRef(tripSuppressions);
  tripSuppressionsRef.current = tripSuppressions;
  const [tripRefreshOfflineLocked, setTripRefreshOfflineLockedState] =
    useState(false);
  const tripRefreshOfflineLockedRef = useRef(false);
  const requiresConfirmedFreshTaskUnlockRef = useRef(false);
  function setTripRefreshOfflineLocked(locked: boolean) {
    tripRefreshOfflineLockedRef.current = locked;
    setTripRefreshOfflineLockedState(locked);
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
  const [scopedActionReceipt, setScopedActionReceipt] = useState<{
    driverId: string | null;
    taskId: string;
    offerEpoch: number | null;
    receipt: ActionReceipt;
  } | null>(null);
  const currentDriverId = isDriverIdentityProvisioned() ? getDriverId() : null;
  const matchingCompletedForwardedReject =
    completedForwardedReject &&
    taskDetail &&
    completedForwardedReject.taskId === taskDetail.taskId &&
    completedForwardedReject.driverId === currentDriverId
      ? completedForwardedReject
      : null;
  const visibleForwardedActionResult =
    matchingCompletedForwardedReject?.result ?? forwardedActionResult;
  const visibleActionReceipt =
    scopedActionReceipt &&
    taskDetail &&
    scopedActionReceipt.taskId === taskDetail.taskId &&
    scopedActionReceipt.driverId === currentDriverId &&
    (scopedActionReceipt.offerEpoch == null ||
      taskViewDetail?.offerEpoch == null ||
      scopedActionReceipt.offerEpoch === taskViewDetail.offerEpoch)
      ? scopedActionReceipt.receipt
      : null;
  const [queuedCompletionTaskId, setQueuedCompletionTaskId] = useState<
    string | null
  >(null);
  const [queuedCompletionUpdatedAt, setQueuedCompletionUpdatedAt] = useState<
    string | null
  >(null);
  const [liveDistanceKm, setLiveDistanceKm] = useState(0);
  const [liveDurationSec, setLiveDurationSec] = useState(0);
  const [locationTrackingState, setLocationTrackingState] =
    useState<LocationTrackingState>("idle");
  const [locationTrackingMessage, setLocationTrackingMessage] = useState<
    string | null
  >(null);
  const [driverMapLocation, setDriverMapLocation] =
    useState<DriverTripMapLocation | null>(null);
  const [trackingRetryKey, setTrackingRetryKey] = useState(0);
  const [trackingDiagnostic, setTrackingDiagnostic] =
    useState<TrackingDiagnosticState | null>(null);
  const lastTrackedCoordinateRef = useRef<TripCoordinate | null>(null);
  const trackedTripTaskIdRef = useRef<string | null>(null);
  const pendingTrackingRetryRef = useRef(false);
  const pendingTrackingRetryEpochRef = useRef<number | null>(null);
  const activeTripEndSyncRef = useRef<{
    cancelled: () => boolean;
  } | null>(null);
  const [tripEndSyncRetryTick, setTripEndSyncRetryTick] = useState(0);
  const hasActiveTripEndSync = () =>
    activeTripEndSyncRef.current !== null &&
    !activeTripEndSyncRef.current.cancelled();
  const tripStartTimeRef = useRef<number | null>(null);
  const durationIntervalRef = useRef<ReturnType<typeof setInterval> | null>(
    null,
  );
  const router = useRouter();

  const completionOrder =
    orderDetail?.orderId === taskDetail?.orderId ? orderDetail : null;
  const waypointProgress = buildDriverTripNavigationModel({
    task: taskDetail,
    order: completionOrder,
  }).waypointProgress;
  const fulfillmentRows = isForwardedTask(taskDetail)
    ? null
    : (getPhoneFulfillmentRows(completionOrder, taskDetail) ??
      getPartnerFulfillmentRows(completionOrder));
  const actualFareDraft =
    actualFareState.taskId === taskDetail?.taskId
      ? actualFareState.draft
      : emptyActualFareDraft();
  const requiresCompletionFare =
    !isForwardedTask(taskDetail) &&
    completionOrder?.runtimeProfileCode === "multi_taxi_direct" &&
    !completionOrder.fixedPrice &&
    ["on_trip", "proof_pending"].includes(taskDetail?.status ?? "");
  const actualFareHint = requiresCompletionFare
    ? driverMessage("m0415")
    : driverStrings.trip.actualFare.hint;
  const actualFareInput = readActualFareInput(
    actualFareDraft,
    Boolean(completionOrder?.fixedPrice),
    completionOrder?.quotedFare,
  );
  const actualFareError = actualFareInput.issue
    ? driverStrings.trip.actualFare.errors[actualFareInput.issue]
    : requiresCompletionFare && !actualFareInput.command.fare
      ? actualFareHint
      : null;
  const isForwardedTrip = isForwardedTask(taskDetail, taskViewDetail);
  const proofRequirements = getCompletionProofRequirements(completionOrder);
  const proofRequirementsUnavailable =
    !isForwardedTrip && Boolean(taskDetail?.orderId && !completionOrder);
  const remainingSlots = MAX_COMPLETION_PROOF_PHOTOS - proofPhotos.length;
  const missingRequiredPhotos = Math.max(
    proofRequirements.minPhotoCount - proofPhotos.length,
    0,
  );
  const shouldTrackTripHeartbeat =
    !isForwardedTrip &&
    HEARTBEAT_TRACKED_TASK_STATUSES.has(taskDetail?.status ?? "");
  const isTripInProgress = !isForwardedTrip && taskDetail?.status === "on_trip";
  const showTripMetrics = !isForwardedTrip && shouldShowTripMetrics(taskDetail);
  const completionBlockedByTracking =
    isTripInProgress && locationTrackingState !== "active";
  const signoffRequirementMissing =
    proofRequirements.signoffRequired &&
    !normalizeCompletionProofText(signoffReference);
  const parsedExpenseAmountMinor =
    parseCompletionExpenseAmountMinor(expenseAmount);
  const expenseAttachmentId =
    normalizeCompletionProofText(expenseAttachmentRef);
  const expenseItem = buildCompletionExpenseItem({
    type: expenseType,
    amountText: expenseAmount,
    attachmentId: expenseAttachmentRef,
  });
  const expenseAmountInvalid =
    proofRequirements.expenseProofRequired &&
    expenseAmount.trim().length > 0 &&
    parsedExpenseAmountMinor == null;
  const expenseRequirementMissing =
    proofRequirements.expenseProofRequired && expenseItem == null;
  const proofBundleHasEvidence =
    proofPhotos.length > 0 ||
    Boolean(normalizeCompletionProofText(signoffReference)) ||
    Boolean(expenseItem);
  const baseTripExperienceState = getTripExperienceState(
    taskDetail,
    taskViewDetail,
  );
  const tripExperienceState = applyForwardedActionExperienceState(
    baseTripExperienceState,
    visibleForwardedActionResult,
    taskDetail,
    taskViewDetail,
  );
  const workflowTripExperienceState: TripExperienceState | null =
    tripExperienceState === "forwarded_rejected"
      ? "forwarded_cancelled"
      : tripExperienceState;
  const basePrimaryTripAction = getPrimaryTripAction(
    taskDetail,
    workflowTripExperienceState,
  );
  const nextWaypointVisit = waypointProgress.next;
  const primaryTripAction =
    basePrimaryTripAction?.action === "complete" && nextWaypointVisit
      ? {
          action: nextWaypointVisit.action,
          label: `${
            nextWaypointVisit.action === "arrived"
              ? driverStrings.trip.waypointVisits.arrive
              : driverStrings.trip.waypointVisits.depart
          }${locale === "en" ? " " : ""}${formatDriverNavigationStopLabel(
            nextWaypointVisit.stop,
          )}`,
          title: driverStrings.trip.waypointVisits.title,
          helperText: driverStrings.trip.waypointVisits.hint,
        }
      : basePrimaryTripAction
        ? {
            ...basePrimaryTripAction,
            label: localizeDriverText(basePrimaryTripAction.label, locale),
            title: localizeDriverText(basePrimaryTripAction.title, locale),
            helperText: localizeDriverText(
              basePrimaryTripAction.helperText,
              locale,
            ),
          }
        : null;
  const tripStatusPresentation = getTripStatusPresentation(
    tripExperienceState,
    taskDetail,
    locationTrackingState,
    locationTrackingMessage,
  );
  const tripLockBody = getTripLockBody(tripExperienceState);
  const showCompletionProofCard = shouldShowTripCompletionProof(
    taskDetail,
    workflowTripExperienceState,
  );
  const completionSubmitBlocker = getCompletionSubmitBlocker({
    proofRequirementsUnavailable,
    missingRequiredPhotos,
    signoffRequirementMissing,
    expenseRequirementMissing,
    expenseAmountInvalid,
    completionBlockedByTracking,
  });
  const tripAuthorityBanner = getTripAuthorityBannerProps(
    taskDetail,
    tripExperienceState,
  );
  // Task and order IDs are internal; tests find the trip by testID instead.
  const headerSubtitle = taskDetail ? undefined : driverStrings.trip.subtitle;
  const forwardedOutcomeSummary = visibleForwardedActionResult
    ? describeForwardedActionOutcome(
        visibleForwardedActionResult.outcome,
        visibleForwardedActionResult.action,
      )
    : null;
  const forwardedOutcomeTone = forwardedOutcomeSummary
    ? toBannerTone(forwardedOutcomeSummary.tone)
    : null;
  // The source platform's own order number, which drivers can quote to the
  // platform. DRTS mirror/reconciliation IDs are internal and never shown.
  const externalPlatformOrderNo =
    (
      visibleForwardedActionResult?.taskView?.externalOrderId ??
      taskViewDetail?.externalOrderId
    )?.trim() || null;
  const forwardedOrderSummary = isForwardedTrip
    ? (taskViewDetail?.orderSummary ?? null)
    : null;
  const pickupAddress =
    orderDetail?.pickup.address ??
    taskViewDetail?.pickupSummary ??
    driverMessage("m0968");
  const dropoffAddress =
    orderDetail?.dropoff.address ??
    taskViewDetail?.dropoffSummary ??
    driverMessage("m0969");
  const pickupTimeLabel = formatPickupStopTime(orderDetail);
  const dropoffTimeLabel = formatDropoffStopTime(orderDetail);
  const platformLabel = getPlatformDisplayLabel(taskDetail?.sourcePlatform);
  const activePresenceRecord =
    taskDetail?.sourcePlatform && platformPresenceSummary
      ? (platformPresenceSummary.presences?.find(
          (record) => record.platformCode === taskDetail.sourcePlatform,
        ) ?? null)
      : null;
  const sourcePlatformOffline = activePresenceRecord?.status === "offline";
  const queuedCompletionForActiveTask =
    queuedCompletionTaskId === taskDetail?.taskId;
  const isForwardedOffer = tripExperienceState === "forwarded_offered";
  const forwardedOfferRefreshLocked =
    isForwardedOffer &&
    (networkOffline ||
      !readNavigatorOnline() ||
      tripRefreshOfflineLocked ||
      isUiRefreshStaleOrCached(tripRefresh, Date.now()) ||
      isUiRefreshStaleOrCached(taskViewDetail?.refresh, Date.now()));
  // The platform reported a sync problem or handed the order to dispatch.
  const platformSyncIssue = Boolean(
    taskViewDetail?.blockingReason?.trim() ||
    taskViewDetail?.syncIssueSummary?.trim() ||
    taskViewDetail?.requiresManualFallback,
  );
  // Live forwarded trips keep a visible warning; terminal and sync_failed
  // states already explain themselves.
  const showPlatformSyncWarning =
    platformSyncIssue &&
    (tripExperienceState === "forwarded_confirmed" ||
      tripExperienceState === "forwarded_pending");
  const taskServiceBucket =
    orderDetail?.serviceBucket ??
    taskViewDetail?.orderSummary?.serviceBucket ??
    null;
  const forwardedAcceptAllowed =
    isForwardedOffer &&
    !forwardedOfferRefreshLocked &&
    !hasApplicableActiveSuppression(tripSuppressions, {
      platformCode:
        taskDetail?.sourcePlatform ?? taskViewDetail?.sourcePlatform ?? null,
      serviceBucket: taskServiceBucket,
    }) &&
    isForwardedTaskActionAuthorized(taskViewDetail, "accept");
  const forwardedRejectAllowed =
    isForwardedOffer &&
    !forwardedOfferRefreshLocked &&
    isForwardedTaskActionAuthorized(taskViewDetail, "reject");
  const ownedAcceptAllowed =
    !isForwardedTrip &&
    taskDetail?.status === "pending_acceptance" &&
    isOwnedTaskActionAuthorized(
      taskDetail,
      taskViewDetail,
      "accept",
      tripSuppressions,
      taskServiceBucket,
    );
  const ownedRejectAllowed =
    !isForwardedTrip &&
    taskDetail?.status === "pending_acceptance" &&
    isOwnedTaskActionAuthorized(
      taskDetail,
      taskViewDetail,
      "reject",
      tripSuppressions,
      taskServiceBucket,
    );
  const ownedDepartAllowed =
    !isForwardedTrip &&
    taskDetail?.status === "accepted" &&
    isOwnedTaskActionAuthorized(
      taskDetail,
      taskViewDetail,
      "depart",
      tripSuppressions,
      taskServiceBucket,
    );
  const ownedArrivedPickupAllowed =
    !isForwardedTrip &&
    taskDetail?.status === "enroute_pickup" &&
    isOwnedTaskActionAuthorized(
      taskDetail,
      taskViewDetail,
      "arrived_pickup",
      tripSuppressions,
      taskServiceBucket,
    );
  const ownedStartAllowed =
    !isForwardedTrip &&
    taskDetail?.status === "arrived_pickup" &&
    isOwnedTaskActionAuthorized(
      taskDetail,
      taskViewDetail,
      "start",
      tripSuppressions,
      taskServiceBucket,
    );
  const ownedCompleteAllowed =
    !isForwardedTrip &&
    (taskDetail?.status === "on_trip" ||
      taskDetail?.status === "proof_pending") &&
    isOwnedTaskActionAuthorized(
      taskDetail,
      taskViewDetail,
      "complete",
      tripSuppressions,
      taskServiceBucket,
    );
  const forwardedOfferOfflineBlocked =
    isForwardedOffer && sourcePlatformOffline;
  // These explain a blocked platform offer only. Other trips (including every
  // owned trip) must fall through to their own next-step helper text.
  const disabledForwardedAcceptReason = !isForwardedOffer
    ? null
    : forwardedOfferOfflineBlocked
      ? driverMessage("m2001")
      : forwardedOfferRefreshLocked
        ? driverMessage("m0692")
        : !forwardedAcceptAllowed
          ? platformSyncIssue
            ? getPlatformSyncProblemCopy()
            : driverMessage("m2002")
          : null;
  const disabledForwardedRejectReason = !isForwardedOffer
    ? null
    : forwardedOfferOfflineBlocked
      ? driverMessage("m2003")
      : forwardedOfferRefreshLocked
        ? driverMessage("m0692")
        : !forwardedRejectAllowed
          ? platformSyncIssue
            ? getPlatformSyncProblemCopy()
            : driverMessage("m2004")
          : null;
  const queuedCompletionSavedAt = formatTimestamp(queuedCompletionUpdatedAt);
  const offlineBannerBody = queuedCompletionForActiveTask
    ? driverMessage("m2005", [
        queuedCompletionSavedAt
          ? driverMessage("m2006", [queuedCompletionSavedAt])
          : "",
      ])
    : sourcePlatformOffline
      ? driverMessage("m2007", [platformLabel])
      : null;
  const isOwnedTaskTerminal =
    !isForwardedTrip &&
    Boolean(
      taskDetail &&
      ["completed", "cancelled", "rejected"].includes(taskDetail.status),
    );
  const recordingActive =
    !isOwnedTaskTerminal &&
    (Boolean(orderDetail?.recordingId) ||
      (!isForwardedTrip && locationTrackingState === "active"));
  const trackingDescriptor = getTrackingDescriptor(
    isForwardedTrip,
    locationTrackingState,
    locationTrackingMessage,
    recordingActive,
    taskDetail?.status,
  );
  const trackingGapNotice =
    !isForwardedTrip &&
    trackingDiagnostic?.gap &&
    (trackingDiagnostic.gap.lastTaskId == null ||
      trackingDiagnostic.gap.lastTaskId === taskDetail?.taskId)
      ? localizeDriverText(
          formatTrackingGapNotice(trackingDiagnostic.gap),
          locale,
        )
      : null;
  const routeMetricDistance = showTripMetrics
    ? formatTripDistance(liveDistanceKm)
    : taskDetail?.actualDistanceKm != null
      ? formatTripDistance(taskDetail.actualDistanceKm)
      : driverMessage("m0949");
  const routeMetricDuration = showTripMetrics
    ? formatTripDuration(liveDurationSec)
    : orderDetail?.etaSnapshot?.etaMinutes != null
      ? driverMessage("m0023", [orderDetail.etaSnapshot.etaMinutes])
      : isForwardedTrip
        ? driverMessage("m0337")
        : driverMessage("m1353");
  const routeMetricFare = taskDetail?.fare
    ? formatMoney(taskDetail.fare)
    : (orderDetail?.quotedFare ?? forwardedOrderSummary?.quotedFare)
      ? formatMoney(
          (orderDetail?.quotedFare ?? forwardedOrderSummary?.quotedFare)!,
        )
      : (orderDetail?.fixedPrice ?? forwardedOrderSummary?.fixedPrice)
        ? driverMessage("m0841")
        : driverMessage("m0919");
  const serviceProductLabel = formatDriverServiceProductLabel({
    serviceProductCode:
      readDriverServiceProductCode(orderDetail) ??
      forwardedOrderSummary?.serviceProductCode ??
      null,
    serviceBucket:
      orderDetail?.serviceBucket ??
      forwardedOrderSummary?.serviceBucket ??
      null,
    businessDispatchSubtype:
      orderDetail?.businessDispatchSubtype ??
      forwardedOrderSummary?.businessDispatchSubtype ??
      null,
    dispatchSemantics:
      orderDetail?.dispatchSemantics ??
      forwardedOrderSummary?.dispatchSemantics ??
      null,
  });
  const localizedTrackingMessage = localizeDriverText(
    locationTrackingMessage,
    locale,
  );
  const footerNotice =
    (waypointProgress.unavailable && isTripInProgress
      ? driverStrings.trip.waypointVisits.unavailable
      : null) ??
    actualFareError ??
    (completionSubmitBlocker === "proof_requirements_unavailable"
      ? driverMessage("m0724")
      : completionSubmitBlocker === "expense_amount_invalid"
        ? driverMessage("m1342")
        : completionSubmitBlocker === "tracking_unavailable"
          ? (localizedTrackingMessage ?? driverMessage("m1564"))
          : proofRequirements.minPhotoCount > 0 && missingRequiredPhotos > 0
            ? driverMessage("m0723", [missingRequiredPhotos])
            : signoffRequirementMissing
              ? driverMessage("m0643")
              : expenseRequirementMissing
                ? driverMessage("m0642")
                : disabledForwardedAcceptReason
                  ? disabledForwardedAcceptReason
                  : disabledForwardedRejectReason
                    ? disabledForwardedRejectReason
                    : !isForwardedTrip &&
                        primaryTripAction?.action === "accept" &&
                        !ownedAcceptAllowed
                      ? driverMessage("m2090")
                      : forwardedOutcomeSummary
                        ? (formatForwardedDriverActionMessage(
                            visibleForwardedActionResult,
                          ) ?? forwardedOutcomeSummary.title)
                        : tripExperienceState === "forwarded_offered"
                          ? tripAuthorityBanner.description
                          : primaryTripAction
                            ? primaryTripAction.helperText
                            : tripStatusPresentation.detail);
  const completeActionDisabled =
    primaryTripAction?.action === "complete"
      ? !ownedCompleteAllowed ||
        (waypointProgress.required && !waypointProgress.complete) ||
        Boolean(actualFareError) ||
        shouldDisableCompleteTripAction({
          submittingAction,
          proofRequirementsUnavailable,
          missingRequiredPhotos,
          signoffRequirementMissing,
          expenseRequirementMissing,
          expenseAmountInvalid,
          completionBlockedByTracking,
        })
      : false;
  const primaryOwnedActionAuthorized =
    !isForwardedTrip && primaryTripAction
      ? isOwnedTaskActionAuthorized(
          taskDetail,
          taskViewDetail,
          mapOwnedPrimaryActionToTaskAction(
            primaryTripAction.action,
            taskDetail?.status,
          ),
          tripSuppressions,
          taskServiceBucket,
        )
      : true;
  const bottomPrimaryAction = primaryTripAction
    ? {
        title:
          submittingAction === primaryTripAction.action &&
          primaryTripAction.action === "complete"
            ? driverMessage("m0714")
            : primaryTripAction.label,
        onPress: () =>
          primaryTripAction.action === "complete"
            ? requestOwnedComplete()
            : void handleAction(primaryTripAction.action),
        loading:
          submittingAction === primaryTripAction.action &&
          primaryTripAction.action !== "complete",
        disabled:
          primaryTripAction.action === "complete"
            ? completeActionDisabled
            : submittingAction !== null ||
              ownedRejectionOpen ||
              (!isForwardedTrip && !primaryOwnedActionAuthorized),
      }
    : tripExperienceState === "forwarded_offered" &&
        visibleForwardedActionResult === null
      ? {
          title: driverMessage("m1170"),
          onPress: () => void handleForwardedAccept(),
          loading: submittingAction === "forwarded_accept",
          disabled:
            submittingAction !== null ||
            forwardedOfferOfflineBlocked ||
            forwardedOfferRefreshLocked ||
            !forwardedAcceptAllowed,
        }
      : undefined;
  const bottomSecondaryAction = ownedRejectAllowed
    ? {
        title: driverTaskActionLabels.reject,
        onPress: () => {
          setOwnedRejectionError(null);
          setOwnedRejectionOpen(true);
        },
        loading: submittingAction === "owned_reject",
        disabled: submittingAction !== null,
      }
    : tripExperienceState === "forwarded_offered" &&
        visibleForwardedActionResult === null &&
        isForwardedTaskActionAuthorized(taskViewDetail, "reject")
      ? {
          title: driverMessage("m1145"),
          onPress: () => requestForwardedReject(),
          variant: "secondary" as const,
          loading: submittingAction === "forwarded_reject",
          disabled:
            submittingAction !== null ||
            forwardedOfferOfflineBlocked ||
            forwardedOfferRefreshLocked ||
            !forwardedRejectAllowed,
        }
      : undefined;
  const trackingPillTone = toCanvasTone(trackingDescriptor.tone);
  const trackingLabel = isForwardedTrip
    ? driverMessage("m1106")
    : recordingActive
      ? driverMessage("m1107")
      : driverMessage("m1105", [trackingDescriptor.label]);
  const proofSummaryItems = [
    {
      label: driverMessage("m1389"),
      // The minimum comes from the order; until it loads it is unknown.
      value: proofRequirementsUnavailable
        ? driverMessage("m2008")
        : proofRequirements.minPhotoCount > 0
          ? driverMessage("m0066", [
              proofPhotos.length,
              proofRequirements.minPhotoCount,
            ])
          : driverMessage("m0707"),
      mono:
        !proofRequirementsUnavailable && proofRequirements.minPhotoCount > 0,
    },
    {
      label: driverMessage("m1655"),
      value: proofRequirements.signoffRequired
        ? driverMessage("m1501")
        : driverMessage("m0707"),
    },
    {
      label: driverMessage("m1338"),
      value: proofRequirements.expenseProofRequired
        ? driverMessage("m1501")
        : driverMessage("m0707"),
    },
    {
      label: driverMessage("m1119"),
      value:
        completionSubmitBlocker || actualFareError
          ? driverMessage("m0211")
          : driverMessage("m0251"),
    },
  ];

  function clearTripRefreshTimer() {
    if (tripRefreshTimerRef.current) {
      clearInterval(tripRefreshTimerRef.current);
      tripRefreshTimerRef.current = null;
    }
  }

  function clearDurationTicker() {
    if (durationIntervalRef.current) {
      clearInterval(durationIntervalRef.current);
      durationIntervalRef.current = null;
    }
  }

  function syncTripMetricsFromTask(task: DriverTaskRecord | null) {
    tripStartTimeRef.current = parseStartedAtMs(task);
    setLiveDistanceKm(task?.actualDistanceKm ?? 0);
    setLiveDurationSec(
      task?.actualDurationSec ??
        calculateTripDurationSec(tripStartTimeRef.current),
    );
  }

  function updateActualFareDraft(field: keyof ActualFareDraft, value: string) {
    setActualFareState((current) => ({
      taskId: taskDetail?.taskId ?? null,
      draft: {
        ...(current.taskId === taskDetail?.taskId
          ? current.draft
          : emptyActualFareDraft()),
        [field]: value,
      },
    }));
  }

  function resetCompletionDraft() {
    completionDraftGenerationRef.current += 1;
    setActualFareState({ taskId: null, draft: emptyActualFareDraft() });
    setProofPhotos([]);
    setSignoffReference("");
    setExpenseType("");
    setExpenseAmount("");
    setExpenseAttachmentRef("");
  }

  async function syncTrackingAfterTripEnd(options?: {
    confirmedEndedTaskId?: string | null;
    cancelled?: () => boolean;
  }) {
    const confirmedEndedTaskId = options?.confirmedEndedTaskId ?? null;
    if (!isDriverIdentityProvisioned()) {
      pendingTrackingRetryRef.current = false;
      pendingTrackingRetryEpochRef.current = null;
      trackedTripTaskIdRef.current = null;
      await stopDriverLocationHeartbeat();
      return;
    }
    const token = {
      cancelled: options?.cancelled ?? (() => false),
    };
    activeTripEndSyncRef.current = token;
    try {
      const client = getDriverClient();
      const driverId = getDriverId();
      const result = await reconcileDriverTracking({
        trigger: "trip_end",
        confirmedEndedTaskId,
        listTasks: () => client.listDriverTasks(),
        listShifts: () => client.listShifts(driverId),
        isProvisioned: isDriverIdentityProvisioned,
        cancelled: options?.cancelled,
        bestEffort: true,
      });

      if (result.outcome === "stopped_unprovisioned") {
        pendingTrackingRetryRef.current = false;
        pendingTrackingRetryEpochRef.current = null;
        trackedTripTaskIdRef.current = null;
        return;
      }

      if (result.shouldRetry) {
        pendingTrackingRetryRef.current = true;
        pendingTrackingRetryEpochRef.current =
          getDriverAvailabilityStateEpoch();
        return;
      }

      if (result.outcome !== "cancelled") {
        pendingTrackingRetryRef.current = false;
        pendingTrackingRetryEpochRef.current = null;
        if (
          confirmedEndedTaskId &&
          trackedTripTaskIdRef.current === confirmedEndedTaskId
        ) {
          trackedTripTaskIdRef.current = null;
        }
      }
    } finally {
      if (activeTripEndSyncRef.current === token) {
        activeTripEndSyncRef.current = null;
      }
    }
  }

  async function routeToOnboardingAfterSessionFailure() {
    trackedTripTaskIdRef.current = null;
    pendingTrackingRetryRef.current = false;
    pendingTrackingRetryEpochRef.current = null;
    await stopDriverLocationHeartbeat();
    clearDurationTicker();
    setLocationTrackingState("idle");
    setLocationTrackingMessage(null);
    setDriverMapLocation(null);
    lastTrackedCoordinateRef.current = null;
    resetDriverAppToOnboarding(router);
  }

  const [identityReady, setIdentityReady] = useState(isDriverIdentityHydrated);
  const isProvisioned = identityReady && isDriverIdentityProvisioned();

  useEffect(() => {
    if (identityReady) return;
    let cancelled = false;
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
    tripMountedRef.current = true;
    const syncNetworkSignal = () => {
      const offline = !readNavigatorOnline();
      setNetworkOffline(offline);
      if (offline) {
        networkEpochRef.current += 1;
        setTripRefreshOfflineLocked(true);
        setPendingForwardedReject(null);
      }
    };
    const onOffline = () => {
      networkEpochRef.current += 1;
      setNetworkOffline(true);
      setTripRefreshOfflineLocked(true);
      setPendingForwardedReject(null);
    };
    const onOnline = () => {
      setNetworkOffline(!readNavigatorOnline());
    };
    syncNetworkSignal();
    if (
      typeof window !== "undefined" &&
      typeof window.addEventListener === "function"
    ) {
      window.addEventListener("offline", onOffline);
      window.addEventListener("online", onOnline);
    }
    return () => {
      tripMountedRef.current = false;
      tripLoadGenerationRef.current += 1;
      tripLoadPendingRef.current = false;
      trackedTripTaskIdRef.current = null;
      pendingTrackingRetryRef.current = false;
      pendingTrackingRetryEpochRef.current = null;
      clearTripRefreshTimer();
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
    setTripRefreshOfflineLocked(!readNavigatorOnline());
    setPendingForwardedReject(null);
    setPendingOwnedComplete(null);
    setScopedActionReceipt((current) =>
      current && selectedTaskId && current.taskId === selectedTaskId
        ? current
        : null,
    );
    setCompletedForwardedReject((current) => {
      const next =
        current && selectedTaskId && current.taskId === selectedTaskId
          ? current
          : null;
      completedForwardedRejectRef.current = next;
      return next;
    });
  }, [selectedTaskId]);

  useEffect(() => {
    const unregister = registerProtectedCacheClearHandler(() => {
      pendingWritesRef.current.clear();
      tripLoadGenerationRef.current += 1;
      tripLoadPendingRef.current = false;
      trackedTripTaskIdRef.current = null;
      pendingTrackingRetryRef.current = false;
      pendingTrackingRetryEpochRef.current = null;
      clearTripRefreshTimer();
      setTripRefreshOfflineLocked(!readNavigatorOnline());
      requiresConfirmedFreshTaskUnlockRef.current = false;
      claimedPendingCompletionRef.current = null;
      setPendingForwardedReject(null);
      setPendingOwnedComplete(null);
      completedForwardedRejectRef.current = null;
      setCompletedForwardedReject(null);
      setTaskDetail(null);
      setTaskViewDetail(null);
      setOrderDetail(null);
      setPlatformPresenceSummary(null);
      setTripRefresh(null);
      setTripOpsInstructions([]);
      setTripSuppressions([]);
      setScopedActionReceipt(null);
      setForwardedActionResult(null);
    });
    return () => unregister();
  }, []);

  async function loadTrip(showSpinner: boolean, background = false) {
    if (
      !tripMountedRef.current ||
      selectedTaskIdRef.current !== selectedTaskId ||
      (background &&
        (tripLoadPendingRef.current || submissionRef.current !== null))
    )
      return;
    const generation = ++tripLoadGenerationRef.current;
    const startNetworkEpoch = networkEpochRef.current;
    const startedOnline = readNavigatorOnline() && !networkOfflineRef.current;
    const driverId = isDriverIdentityProvisioned() ? getDriverId() : null;
    const isCurrentRequest = () =>
      tripMountedRef.current &&
      tripLoadGenerationRef.current === generation &&
      selectedTaskIdRef.current === selectedTaskId;
    const isCurrentSelection = () =>
      isCurrentRequest() &&
      isDriverIdentityProvisioned() &&
      getDriverId() === driverId &&
      (!background || submissionRef.current === null);
    if (!isDriverIdentityProvisioned()) {
      tripLoadPendingRef.current = false;
      setTaskDetail(null);
      setTaskViewDetail(null);
      setOrderDetail(null);
      setPlatformPresenceSummary(null);
      setTripRefresh(null);
      setTripOpsInstructions([]);
      setTripSuppressions([]);
      setScopedActionReceipt(null);
      if (showSpinner) setLoading(false);
      return;
    }
    tripLoadPendingRef.current = true;
    if (showSpinner) setLoading(true);
    const client = getDriverClient();
    const clientWithMeta = client as typeof client & {
      listDriverTasksWithMeta?: () => Promise<DriverTaskListResponse>;
      getDriverTask?: (id: string) => Promise<DriverTaskRecord>;
      listUnifiedDriverTasksWithMeta?: () => Promise<UnifiedDriverTaskListResponse>;
      getUnifiedDriverTask?: (id: string) => Promise<UnifiedDriverTaskView>;
    };
    try {
      if (!background) setError(null);
      let ownedMeta: DriverTaskListResponse | null = null;
      let tasks: DriverTaskRecord[] = [];
      let ownedReadError: unknown = null;
      // Read before the tasks: a completion stored after this point is newer
      // than what the server is about to report. A storage error surfaces
      // below, where the value is used.
      const storedCompletionRead = getPendingDriverTaskCompletion();
      await storedCompletionRead.catch(() => undefined);
      if (!isCurrentSelection()) return;
      const trackingBaseline = readDriverTrackingObservationBaseline();
      try {
        if (typeof clientWithMeta.listDriverTasksWithMeta === "function") {
          const res = await clientWithMeta.listDriverTasksWithMeta();
          if (
            res &&
            typeof res === "object" &&
            !Array.isArray(res) &&
            Array.isArray(res.items)
          ) {
            ownedMeta = res;
            tasks = res.items;
          } else {
            tasks = await client.listDriverTasks();
          }
        } else {
          tasks = await client.listDriverTasks();
        }
      } catch (ownedErr) {
        if (!isTemporaryTripRefreshError(ownedErr)) {
          throw ownedErr;
        }
        ownedReadError = ownedErr;
      }
      if (!isCurrentSelection()) return;

      if (ownedReadError === null) {
        const observation = observeDriverTaskListForTracking(
          tasks,
          trackingBaseline,
        );
        if (observation.trackedTaskEnded) {
          pendingTrackingRetryRef.current = true;
          pendingTrackingRetryEpochRef.current =
            getDriverAvailabilityStateEpoch();
        } else if (observation.confirmedEndedCleared) {
          pendingTrackingRetryRef.current = false;
          pendingTrackingRetryEpochRef.current = null;
        }
      }

      let unifiedMeta: UnifiedDriverTaskListResponse | null = null;
      const readUnifiedTasks = async (): Promise<UnifiedDriverTaskView[]> => {
        if (
          typeof clientWithMeta.listUnifiedDriverTasksWithMeta === "function"
        ) {
          const res = await clientWithMeta.listUnifiedDriverTasksWithMeta();
          if (
            res &&
            typeof res === "object" &&
            !Array.isArray(res) &&
            Array.isArray(res.items)
          ) {
            unifiedMeta = res;
            return res.items;
          }
        }
        return await client.listUnifiedDriverTasks();
      };

      const selectedOwnedTask = selectedTaskId
        ? (tasks.find((task) => task.taskId === selectedTaskId) ?? null)
        : (tasks[0] ?? null);

      let unifiedReadError: unknown = null;
      const [storedCompletion, unifiedTasks] = await Promise.all([
        storedCompletionRead,
        readUnifiedTasks().catch((err) => {
          unifiedReadError = err;
          return null;
        }),
      ]);
      if (!isCurrentSelection()) return;

      let matchedView: UnifiedDriverTaskView | null = null;
      if (selectedTaskId) {
        matchedView =
          unifiedTasks?.find((task) => task.taskId === selectedTaskId) ?? null;
        if (
          !selectedOwnedTask &&
          !matchedView &&
          typeof clientWithMeta.getUnifiedDriverTask === "function"
        ) {
          const singleView = await clientWithMeta
            .getUnifiedDriverTask(selectedTaskId)
            .catch((err) => {
              if (!unifiedReadError) unifiedReadError = err;
              return null;
            });
          if (!isCurrentSelection()) return;
          if (
            singleView &&
            typeof singleView === "object" &&
            "taskId" in singleView
          ) {
            matchedView = singleView;
            unifiedReadError = null;
          }
        }
      } else if (selectedOwnedTask) {
        matchedView =
          unifiedTasks?.find(
            (task) => task.taskId === selectedOwnedTask.taskId,
          ) ?? null;
      } else {
        matchedView = unifiedTasks?.[0] ?? null;
      }

      let resolvedOwnedTask = selectedOwnedTask;
      if (
        resolvedOwnedTask &&
        (!matchedView || unifiedReadError !== null) &&
        !Array.isArray(resolvedOwnedTask.availableActions) &&
        !Array.isArray(matchedView?.availableActions)
      ) {
        let detailedTask: DriverTaskRecord | null = null;
        if (typeof clientWithMeta.getDriverTask === "function") {
          detailedTask = await clientWithMeta
            .getDriverTask(resolvedOwnedTask.taskId)
            .catch(() => null);
          if (!isCurrentSelection()) return;
        }
        if (
          detailedTask &&
          typeof detailedTask === "object" &&
          detailedTask.taskId === resolvedOwnedTask.taskId &&
          Array.isArray(detailedTask.availableActions)
        ) {
          resolvedOwnedTask = { ...resolvedOwnedTask, ...detailedTask };
        } else if (unifiedReadError !== null) {
          resolvedOwnedTask = { ...resolvedOwnedTask, availableActions: [] };
        }
      }

      const readWithoutDisconnect = () =>
        startedOnline &&
        networkEpochRef.current === startNetworkEpoch &&
        readNavigatorOnline() &&
        !networkOfflineRef.current;
      let pendingCompletion = storedCompletion;
      if (
        storedCompletion &&
        ownedReadError === null &&
        readWithoutDisconnect()
      ) {
        pendingCompletion = await settlePendingDriverTaskCompletion({
          pending: storedCompletion,
          driverId,
          tasks: resolvedOwnedTask ? [...tasks, resolvedOwnedTask] : tasks,
          refresh: ownedMeta?.refresh,
        });
        if (!isCurrentSelection()) return;
      }

      const firstTask =
        resolvedOwnedTask ??
        (matchedView && matchedView.orderDomain === "forwarded"
          ? buildTaskRecordFromUnifiedView(matchedView, driverId)
          : null);
      const activeCompletedReject = completedForwardedRejectRef.current;
      const matchingCompletedReject =
        activeCompletedReject &&
        activeCompletedReject.driverId === driverId &&
        (selectedTaskId
          ? activeCompletedReject.taskId === selectedTaskId
          : taskDetailRef.current?.taskId === activeCompletedReject.taskId)
          ? activeCompletedReject
          : null;
      const transientReadFailure =
        unifiedReadError ?? (firstTask ? null : ownedReadError);
      if (
        !firstTask &&
        !matchingCompletedReject &&
        transientReadFailure &&
        isTemporaryTripRefreshError(transientReadFailure)
      ) {
        throw transientReadFailure;
      }
      if (selectedTaskId && !firstTask && !matchingCompletedReject) {
        throw new Error(driverMessage("m0735"));
      }
      const resolvedTask =
        firstTask ?? matchingCompletedReject?.taskSnapshot ?? null;
      const resolvedView = firstTask
        ? matchedView
        : (matchingCompletedReject?.taskViewSnapshot ?? null);
      const preservingCompletedReject =
        !firstTask && Boolean(matchingCompletedReject);
      const presenceDriverId = resolvedTask?.driverId || driverId;
      let presenceReadError: unknown = null;
      const presenceSummary = presenceDriverId
        ? await client
            .getPlatformPresence({ driverId: presenceDriverId })
            .catch((err) => {
              presenceReadError = err;
              return null;
            })
        : null;
      if (!isCurrentSelection()) return;
      const presenceTransientFailure =
        presenceReadError !== null &&
        isTemporaryTripRefreshError(presenceReadError);

      const commitTask = () => {
        const previousView = taskViewDetailRef.current;
        taskDetailRef.current = resolvedTask;
        taskViewDetailRef.current = resolvedView;
        setTaskDetail(resolvedTask);
        if (preservingCompletedReject && matchingCompletedReject) {
          setForwardedActionResult(matchingCompletedReject.result);
        } else {
          const isAuthoritativeNonRejectUpdate =
            !resolvedTask ||
            (resolvedView?.localStatus !== "rejected" &&
              resolvedTask.status !== "rejected");
          if (
            isAuthoritativeNonRejectUpdate ||
            resolvedTask?.taskId !== completedForwardedRejectRef.current?.taskId
          ) {
            const prevRejectActionId =
              completedForwardedRejectRef.current?.result.actionReceipt
                ?.actionId ?? null;
            const prevRejectTaskId =
              completedForwardedRejectRef.current?.taskId ?? null;
            completedForwardedRejectRef.current = null;
            setCompletedForwardedReject(null);
            if (
              prevRejectActionId &&
              resolvedTask &&
              resolvedTask.taskId === prevRejectTaskId
            ) {
              setScopedActionReceipt((current) =>
                current &&
                current.taskId === resolvedTask.taskId &&
                current.receipt.actionId === prevRejectActionId
                  ? null
                  : current,
              );
            }
          }
          setForwardedActionResult(null);
          // A forwarded order returning to `broadcasted` for the SAME taskId
          // means a brand-new round started (re-dispatch after a prior
          // accept/reject round ended, e.g. via `cancelled_by_platform`):
          // the accept/reject buttons become actionable again, so any
          // cached receipt from the earlier round (accept OR reject) is now
          // stale and must not keep showing against the new round's button.
          // Require an observed transition INTO `broadcasted` (previous
          // commit for this same task was NOT already `broadcasted`) --
          // otherwise an action's own immediate post-success reload, which
          // may still read back `broadcasted` before the backend reflects
          // the action, would wipe the receipt it just set.
          if (
            resolvedTask &&
            resolvedView?.localStatus === "broadcasted" &&
            previousView?.taskId === resolvedTask.taskId &&
            (previousView?.localStatus !== "broadcasted" ||
              (previousView?.offerEpoch != null &&
                resolvedView.offerEpoch != null &&
                previousView.offerEpoch !== resolvedView.offerEpoch))
          ) {
            setScopedActionReceipt((current) =>
              current && current.taskId === resolvedTask.taskId
                ? null
                : current,
            );
          } else if (resolvedTask && resolvedView?.offerEpoch != null) {
            setScopedActionReceipt((current) =>
              current &&
              current.taskId === resolvedTask.taskId &&
              current.offerEpoch != null &&
              current.offerEpoch !== resolvedView.offerEpoch
                ? null
                : current,
            );
          }
        }
        setQueuedCompletionTaskId(pendingCompletion?.taskId ?? null);
        setQueuedCompletionUpdatedAt(pendingCompletion?.updatedAt ?? null);
        setPlatformPresenceSummary(presenceSummary);
        taskViewDetailRef.current = resolvedView;
        setTaskViewDetail(resolvedView);
        const nowForCommitMs = Date.now();
        const forwardedTask = isForwardedTask(resolvedTask, resolvedView);
        const unifiedListCoversTask = Boolean(
          resolvedTask &&
          unifiedTasks?.some((item) => item.taskId === resolvedTask.taskId),
        );
        const ownedListCoversTask = Boolean(
          resolvedOwnedTask &&
          resolvedTask &&
          resolvedOwnedTask.taskId === resolvedTask.taskId,
        );
        const relevantRefreshes = forwardedTask
          ? [
              ...(unifiedListCoversTask ? [unifiedMeta?.refresh] : []),
              resolvedView?.refresh,
            ]
          : [
              ...(ownedListCoversTask ? [ownedMeta?.refresh] : []),
              resolvedTask?.refresh,
              resolvedView?.refresh,
              ...(unifiedListCoversTask ? [unifiedMeta?.refresh] : []),
            ];
        const taskEffectiveRefresh = pickEarliestExpiringRefresh(
          relevantRefreshes,
          nowForCommitMs,
        );
        const baseEffectiveRefresh =
          taskEffectiveRefresh ?? presenceSummary?.refresh ?? null;
        const completedWithoutDisconnect = readWithoutDisconnect();
        const effectiveRefresh =
          !completedWithoutDisconnect && baseEffectiveRefresh
            ? { ...baseEffectiveRefresh, dataFreshness: "stale" as const }
            : baseEffectiveRefresh;
        setTripRefresh(effectiveRefresh);
        const effectiveTaskRefresh =
          !completedWithoutDisconnect && taskEffectiveRefresh
            ? { ...taskEffectiveRefresh, dataFreshness: "stale" as const }
            : taskEffectiveRefresh;
        const taskRefreshConfirmedFresh =
          isUiRefreshConfirmedFresh(effectiveTaskRefresh, nowForCommitMs) &&
          !isUiRefreshStaleOrCached(resolvedView?.refresh, nowForCommitMs) &&
          !isUiRefreshStaleOrCached(resolvedTask?.refresh, nowForCommitMs) &&
          !(
            unifiedListCoversTask &&
            isUiRefreshStaleOrCached(unifiedMeta?.refresh, nowForCommitMs)
          );
        const authoritativeLiveRead =
          Boolean(firstTask) &&
          !transientReadFailure &&
          !presenceTransientFailure &&
          completedWithoutDisconnect &&
          !isUiRefreshStaleOrCached(effectiveRefresh, nowForCommitMs) &&
          !isUiRefreshStaleOrCached(resolvedView?.refresh, nowForCommitMs) &&
          !isUiRefreshStaleOrCached(resolvedTask?.refresh, nowForCommitMs) &&
          (!requiresConfirmedFreshTaskUnlockRef.current ||
            taskRefreshConfirmedFresh);
        if (authoritativeLiveRead) {
          requiresConfirmedFreshTaskUnlockRef.current = false;
        }
        setTripRefreshOfflineLocked(!authoritativeLiveRead);
        const mergedSuppressions = Array.from(
          new Map(
            [
              ...(ownedMeta?.matchingSuppressions ?? []),
              ...(resolvedTask?.matchingSuppressions ?? []),
              ...(unifiedMeta?.matchingSuppressions ?? []),
              ...(resolvedView?.matchingSuppressions ?? []),
              ...(presenceSummary?.matchingSuppressions ?? []),
            ].map((item) => [item.suppressionId, item]),
          ).values(),
        );
        const mergedInstructions = Array.from(
          new Map(
            [
              ...(ownedMeta?.opsInstructions ?? []),
              ...(resolvedTask?.opsInstructions ?? []),
              ...(unifiedMeta?.opsInstructions ?? []),
              ...(resolvedView?.opsInstructions ?? []),
              ...(presenceSummary?.opsInstructions ?? []),
            ]
              .filter(
                (item) => !item.taskId || item.taskId === resolvedTask?.taskId,
              )
              .map((item) => [item.instructionId, item]),
          ).values(),
        );
        tripSuppressionsRef.current = mergedSuppressions;
        setTripSuppressions(mergedSuppressions);
        setTripOpsInstructions(mergedInstructions);
      };
      const forwarded = isForwardedTask(resolvedTask, resolvedView);
      if (!resolvedTask?.orderId || forwarded) {
        commitTask();
        orderDetailRef.current = null;
        setOrderDetail(null);
        setError(
          preservingCompletedReject && transientReadFailure
            ? () => () => getErrorMessage(transientReadFailure)
            : null,
        );
        return;
      }
      const previousTask = taskDetailRef.current;
      const previousOrder = orderDetailRef.current;
      const hasPreviousPair =
        previousTask?.taskId === resolvedTask.taskId &&
        previousTask.orderId === resolvedTask.orderId &&
        previousOrder?.orderId === resolvedTask.orderId;
      const previousRevision = hasPreviousPair
        ? previousTask.routeRevision
        : undefined;
      const clearTripPair = () => {
        taskDetailRef.current = null;
        taskViewDetailRef.current = null;
        orderDetailRef.current = null;
        setTaskDetail(null);
        setTaskViewDetail(null);
        setPlatformPresenceSummary(null);
        setOrderDetail(null);
      };
      const waitForTripPair = () => {
        if (!hasPreviousPair) clearTripPair();
        setError(() => () => driverMessage("m0692"));
      };
      try {
        const order = await client.getDriverTaskOrder(resolvedTask.taskId);
        if (!isCurrentSelection()) return;
        if (!acceptsOwnedTripRoutePair(resolvedTask, order, previousRevision)) {
          waitForTripPair();
          return;
        }
        commitTask();
        orderDetailRef.current = order;
        setOrderDetail(order);
        setError(null);
      } catch (orderError) {
        if (!isCurrentSelection()) return;
        const temporaryFailure =
          orderError instanceof ApiClientError &&
          (orderError.statusCode === 429 || orderError.statusCode >= 500);
        if (background) {
          if (!isTemporaryTripRefreshError(orderError)) clearTripPair();
          setError(
            isTemporaryTripRefreshError(orderError)
              ? () => driverMessage("m0692")
              : () => getErrorMessage(orderError),
          );
          return;
        }
        if (
          hasTripRouteVersion(resolvedTask) ||
          previousRevision !== undefined
        ) {
          if (isTemporaryTripRefreshError(orderError)) {
            waitForTripPair();
          } else {
            clearTripPair();
            setError(() => () => getErrorMessage(orderError));
          }
          return;
        }
        commitTask();
        setOrderDetail((current) =>
          temporaryFailure && current?.orderId === resolvedTask.orderId
            ? current
            : null,
        );
        if (temporaryFailure) {
          setError(() => () => driverMessage("m0692"));
        }
      }
    } catch (loadError) {
      if (!isCurrentSelection()) return;
      setError(() => () => getErrorMessage(loadError));
      if (
        isTemporaryTripRefreshError(loadError) &&
        (background ||
          (taskDetailRef.current &&
            (!selectedTaskId ||
              taskDetailRef.current.taskId === selectedTaskId)))
      ) {
        setTripRefreshOfflineLocked(true);
        setTripRefresh((current) =>
          current ? { ...current, dataFreshness: "stale" } : current,
        );
      } else {
        setTripRefreshOfflineLocked(false);
        setTaskDetail(null);
        setTaskViewDetail(null);
        setPlatformPresenceSummary(null);
        setOrderDetail(null);
      }
    } finally {
      if (isCurrentRequest()) {
        tripLoadPendingRef.current = false;
        setLoading(false);
        if (pendingTrackingRetryRef.current) {
          if (
            pendingTrackingRetryEpochRef.current !== null &&
            pendingTrackingRetryEpochRef.current !==
              getDriverAvailabilityStateEpoch()
          ) {
            pendingTrackingRetryRef.current = false;
            pendingTrackingRetryEpochRef.current = null;
          } else if (isDriverIdentityProvisioned() && !hasActiveTripEndSync()) {
            setTripEndSyncRetryTick((tick) => tick + 1);
          }
        }
      }
    }
  }

  useEffect(() => {
    if (!identityReady) return;
    if (isProvisioned) {
      void loadTrip(true);
    } else {
      setLoading(false);
    }
  }, [identityReady, isProvisioned, selectedTaskId]);

  useEffect(() => {
    if (!identityReady || !isProvisioned || submittingAction !== null) return;
    const timer = setInterval(() => {
      void loadTrip(false, true);
      // `/trip` is refresh tier T1 Fast (3s) per
      // driver-app-design-handoff-packet-20260525.md §3.2 / §5.3; polling
      // slower than that leaves the action buttons disabled (per the
      // backend's matching `staleAfterMs`) for most of each interval.
    }, 3_000);
    tripRefreshTimerRef.current = timer;
    return () => {
      clearInterval(timer);
      if (tripRefreshTimerRef.current === timer)
        tripRefreshTimerRef.current = null;
    };
  }, [identityReady, isProvisioned, selectedTaskId, submittingAction]);

  useEffect(() => {
    return subscribeTrackingDiagnostic(setTrackingDiagnostic);
  }, []);

  // Reset before the first actionable commit can receive a press. A passive
  // reset here can erase an acceptance that is already reading back its task.
  useLayoutEffect(() => {
    const pending = taskDetail?.taskId
      ? pendingWritesRef.current.get(taskDetail.taskId)
      : null;
    submissionRef.current = pending ?? null;
    setSubmittingAction(pending?.action ?? null);
    resetCompletionDraft();
    setForwardedActionResult(null);
  }, [taskDetail?.taskId]);

  useLayoutEffect(() => {
    setOwnedRejectionOpen(false);
    setOwnedRejectionError(null);
    setPendingForwardedReject(null);
    setPendingOwnedComplete(null);
  }, [taskDetail?.taskId, taskDetail?.status]);

  useEffect(() => {
    if (
      pendingForwardedReject &&
      (!isForwardedOffer ||
        visibleForwardedActionResult !== null ||
        (taskViewDetail?.offerEpoch ?? null) !==
          pendingForwardedReject.offerEpoch ||
        !forwardedRejectAllowed ||
        forwardedOfferRefreshLocked ||
        forwardedOfferOfflineBlocked)
    ) {
      setPendingForwardedReject(null);
    }
  }, [
    pendingForwardedReject,
    isForwardedOffer,
    visibleForwardedActionResult,
    taskViewDetail?.offerEpoch,
    forwardedRejectAllowed,
    forwardedOfferRefreshLocked,
    forwardedOfferOfflineBlocked,
  ]);

  useEffect(() => {
    if (
      pendingOwnedComplete &&
      (isForwardedTrip || !ownedCompleteAllowed || completeActionDisabled)
    ) {
      setPendingOwnedComplete(null);
    }
  }, [
    pendingOwnedComplete,
    isForwardedTrip,
    ownedCompleteAllowed,
    completeActionDisabled,
  ]);

  useEffect(() => {
    if (ownedRejectionOpen && !ownedRejectAllowed) {
      setOwnedRejectionOpen(false);
    }
  }, [ownedRejectionOpen, ownedRejectAllowed]);

  useEffect(() => {
    const candidates = [
      tripRefresh,
      taskViewDetail?.refresh,
      taskDetail?.refresh,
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
  }, [tripRefresh, taskViewDetail?.refresh, taskDetail?.refresh]);

  useEffect(() => {
    syncTripMetricsFromTask(taskDetail);
  }, [
    taskDetail?.taskId,
    taskDetail?.actualDistanceKm,
    taskDetail?.actualDurationSec,
    taskDetail?.startedAt,
  ]);

  useEffect(() => {
    clearDurationTicker();

    if (!isTripInProgress) {
      return;
    }

    setLiveDurationSec(calculateTripDurationSec(tripStartTimeRef.current));
    durationIntervalRef.current = setInterval(() => {
      setLiveDurationSec(calculateTripDurationSec(tripStartTimeRef.current));
    }, 1000);

    return () => {
      clearDurationTicker();
    };
  }, [isTripInProgress, taskDetail?.taskId, taskDetail?.startedAt]);

  useEffect(() => {
    let cancelled = false;

    if (!shouldTrackTripHeartbeat) {
      lastTrackedCoordinateRef.current = null;
      setDriverMapLocation(null);
      setLocationTrackingState("idle");
      setLocationTrackingMessage(null);
      const hasRuntimeTrackedTask =
        readActiveDriverHeartbeatSnapshotSync().trackedOrPendingTaskId !== null;
      if (
        (pendingTrackingRetryRef.current ||
          trackedTripTaskIdRef.current !== null ||
          (identityReady &&
            !loading &&
            (!isDriverIdentityProvisioned() || hasRuntimeTrackedTask))) &&
        !hasActiveTripEndSync()
      ) {
        void syncTrackingAfterTripEnd({
          cancelled: () => cancelled,
        });
      }
      return () => {
        cancelled = true;
      };
    }

    const currentTaskId = taskDetail?.taskId ?? null;
    trackedTripTaskIdRef.current = currentTaskId;
    if (currentTaskId && pendingTrackingRetryRef.current) {
      pendingTrackingRetryRef.current = false;
      pendingTrackingRetryEpochRef.current = null;
    }

    const beginLocationTracking = async () => {
      setLocationTrackingState("requesting_permission");
      setLocationTrackingMessage(null);

      try {
        const result = await syncDriverLocationHeartbeat(
          taskDetail
            ? {
                taskId: taskDetail.taskId,
                driverId: taskDetail.driverId,
                vehicleId: taskDetail.vehicleId,
                status: taskDetail.status,
              }
            : null,
        );

        if (cancelled) {
          return;
        }

        if (result.latestUpdate) {
          setDriverMapLocation({
            latitude: result.latestUpdate.latitude,
            longitude: result.latestUpdate.longitude,
            accuracyM: result.latestUpdate.accuracyM,
            recordedAt: result.latestUpdate.recordedAt,
          });
          lastTrackedCoordinateRef.current = {
            latitude: result.latestUpdate.latitude,
            longitude: result.latestUpdate.longitude,
          };
        }

        setLocationTrackingState(result.status);
        setLocationTrackingMessage(result.message);
      } catch (trackingError) {
        if (cancelled) {
          return;
        }

        setLocationTrackingState("error");
        setLocationTrackingMessage(getErrorMessage(trackingError));
      }
    };

    void beginLocationTracking();

    return () => {
      cancelled = true;
    };
  }, [
    identityReady,
    loading,
    shouldTrackTripHeartbeat,
    taskDetail?.driverId,
    taskDetail?.status,
    taskDetail?.taskId,
    taskDetail?.vehicleId,
    trackingRetryKey,
    tripEndSyncRetryTick,
  ]);

  useEffect(() => {
    const seededUpdate = getLatestDriverLocationUpdate();
    if (seededUpdate) {
      setDriverMapLocation({
        latitude: seededUpdate.latitude,
        longitude: seededUpdate.longitude,
        accuracyM: seededUpdate.accuracyM,
        recordedAt: seededUpdate.recordedAt,
      });
    }

    if (!shouldTrackTripHeartbeat) {
      return;
    }

    return subscribeToDriverLocationUpdates((update) => {
      setDriverMapLocation({
        latitude: update.latitude,
        longitude: update.longitude,
        accuracyM: update.accuracyM,
        recordedAt: update.recordedAt,
      });
    });
  }, [shouldTrackTripHeartbeat, taskDetail?.taskId]);

  useEffect(() => {
    if (!isTripInProgress) {
      lastTrackedCoordinateRef.current = null;
      return;
    }

    const seededUpdate = getLatestDriverLocationUpdate();
    if (seededUpdate) {
      lastTrackedCoordinateRef.current = {
        latitude: seededUpdate.latitude,
        longitude: seededUpdate.longitude,
      };
    }

    return subscribeToDriverLocationUpdates((update) => {
      const nextCoordinate = {
        latitude: update.latitude,
        longitude: update.longitude,
      };

      setLiveDistanceKm((currentDistanceKm) => {
        const updatedDistanceKm = accumulateTripDistanceKm(
          currentDistanceKm,
          lastTrackedCoordinateRef.current,
          nextCoordinate,
        );
        lastTrackedCoordinateRef.current = nextCoordinate;
        return updatedDistanceKm;
      });
    });
  }, [isTripInProgress, taskDetail?.taskId]);

  const currentReplayDriverId = isDriverIdentityProvisioned()
    ? getDriverId()
    : null;
  const replayEligibleTaskId =
    taskDetail?.taskId &&
    ownedCompleteAllowed &&
    Boolean(currentReplayDriverId) &&
    (!taskDetail.driverId || taskDetail.driverId === currentReplayDriverId)
      ? taskDetail.taskId
      : null;

  function isCurrentTaskEligibleForCompletionReplay(
    targetTaskId: string | null,
  ): boolean {
    if (!targetTaskId || !isDriverIdentityProvisioned()) {
      return false;
    }
    const activeDriver = getDriverId();
    const currentTask = taskDetailRef.current;
    const currentView = taskViewDetailRef.current;
    if (
      !currentTask ||
      currentTask.taskId !== targetTaskId ||
      (currentTask.driverId && currentTask.driverId !== activeDriver) ||
      isForwardedTask(currentTask, currentView) ||
      (currentTask.status !== "on_trip" &&
        currentTask.status !== "proof_pending")
    ) {
      return false;
    }
    const currentBucket =
      orderDetailRef.current?.serviceBucket ??
      currentView?.orderSummary?.serviceBucket ??
      null;
    return isOwnedTaskActionAuthorized(
      currentTask,
      currentView,
      "complete",
      tripSuppressionsRef.current,
      currentBucket,
    );
  }

  const replayProps: Parameters<typeof TripCompletionReplay>[0] = {
    activeTaskId: replayEligibleTaskId,
    submittingAction,
    // The keyed replay hook unmounts on navigation. The API client already
    // shares the pending request with the next instance by requestId.
    beginSubmission: (action) => beginSubmission(action, "replay"),
    getPendingCompletion: async () => {
      const pending = await getPendingDriverTaskCompletion();
      claimedPendingCompletionRef.current = pending
        ? {
            taskId: pending.taskId,
            requestId: pending.requestId,
            driverId: isDriverIdentityProvisioned() ? getDriverId() : null,
          }
        : null;
      return pending;
    },
    replayPendingCompletion: async () => {
      const expectedTaskId = replayEligibleTaskId;
      const expectedDriverId = isDriverIdentityProvisioned()
        ? getDriverId()
        : null;
      const expectedPending = claimedPendingCompletionRef.current;
      if (!isCurrentTaskEligibleForCompletionReplay(expectedTaskId)) {
        return null;
      }
      return replayPendingDriverTaskCompletion({
        canSend: (pending) => {
          if (!tripMountedRef.current) {
            return false;
          }
          if (!expectedDriverId || !isDriverIdentityProvisioned()) {
            return false;
          }
          const currentDriverId = getDriverId();
          if (currentDriverId !== expectedDriverId) {
            return false;
          }
          if (
            !expectedTaskId ||
            pending.taskId !== expectedTaskId ||
            (selectedTaskIdRef.current &&
              selectedTaskIdRef.current !== pending.taskId)
          ) {
            return false;
          }
          if (
            expectedPending &&
            (pending.requestId !== expectedPending.requestId ||
              pending.taskId !== expectedPending.taskId ||
              (expectedPending.driverId &&
                expectedPending.driverId !== currentDriverId))
          ) {
            return false;
          }
          return isCurrentTaskEligibleForCompletionReplay(pending.taskId);
        },
      });
    },
    getIdentityIssue: getDriverIdentityIssue,
    onReplayCompleted: async (replayedTask) => {
      if (
        !tripMountedRef.current ||
        taskDetailRef.current?.taskId !== replayedTask.taskId
      ) {
        return;
      }
      const replayDriverId = isDriverIdentityProvisioned()
        ? getDriverId()
        : null;
      if (
        replayedTask.actionReceipt &&
        (!replayedTask.driverId ||
          !replayDriverId ||
          replayedTask.driverId === replayDriverId)
      ) {
        setScopedActionReceipt({
          driverId: replayDriverId,
          taskId: replayedTask.taskId,
          offerEpoch: null,
          receipt: replayedTask.actionReceipt,
        });
      }
      if (replayedTask.status === "completed") {
        pendingTrackingRetryRef.current = true;
        pendingTrackingRetryEpochRef.current =
          getDriverAvailabilityStateEpoch();
        void syncTrackingAfterTripEnd({
          confirmedEndedTaskId: replayedTask.taskId,
        });
        clearDurationTicker();
        setLocationTrackingState("idle");
        setLocationTrackingMessage(null);
        resetCompletionDraft();
        setDriverMapLocation(null);
        lastTrackedCoordinateRef.current = null;
      }
      await loadTrip(false);
    },
    onIdentityFailure: routeToOnboardingAfterSessionFailure,
    onReplayError: (replayError) => {
      setError(() => () => getErrorMessage(replayError));
    },
  };
  const completionReplay = (
    <TripCompletionReplay key={taskDetail?.taskId} {...replayProps} />
  );

  async function requestPhotoPermission(
    source: "camera" | "library",
    isCurrentDraft: () => boolean,
  ): Promise<boolean> {
    const response =
      source === "camera"
        ? await ImagePicker.requestCameraPermissionsAsync()
        : await ImagePicker.requestMediaLibraryPermissionsAsync();

    if (!isCurrentDraft()) return false;

    if (response.granted) {
      return true;
    }

    Alert.alert(
      driverMessage("m1510"),
      source === "camera" ? driverMessage("m1504") : driverMessage("m1505"),
    );
    return false;
  }

  async function pickProofPhotos(source: "camera" | "library") {
    const currentTaskId = taskDetail?.taskId;
    if (!currentTaskId) return;
    const draftGeneration = completionDraftGenerationRef.current;
    const isCurrentDraft = () =>
      tripMountedRef.current &&
      selectedTaskIdRef.current === selectedTaskId &&
      taskDetailRef.current?.taskId === currentTaskId &&
      completionDraftGenerationRef.current === draftGeneration;
    if (remainingSlots <= 0) {
      Alert.alert(
        driverMessage("m0186"),
        driverMessage("m1255", [MAX_COMPLETION_PROOF_PHOTOS]),
      );
      return;
    }

    const hasPermission = await requestPhotoPermission(source, isCurrentDraft);
    if (!hasPermission || !isCurrentDraft()) {
      return;
    }

    const result =
      source === "camera"
        ? await ImagePicker.launchCameraAsync({
            mediaTypes: ["images"],
            quality: 0.4,
            base64: true,
          })
        : await ImagePicker.launchImageLibraryAsync({
            mediaTypes: ["images"],
            quality: 0.4,
            base64: true,
            allowsMultipleSelection: true,
            selectionLimit: remainingSlots,
          });

    if (!isCurrentDraft() || result.canceled || result.assets.length === 0) {
      return;
    }

    const { photos, rejected } = appendProofPhotos(proofPhotos, result.assets);
    setProofPhotos(photos);

    if (rejected.length > 0) {
      Alert.alert(driverMessage("m1249"), rejected.join("\n"));
    }
  }

  function removeProofPhoto(index: number) {
    setProofPhotos((current) =>
      current.filter((_, currentIndex) => currentIndex !== index),
    );
  }

  function alertCompleteValidationBlockerIfAny(): boolean {
    if (waypointProgress.required && !waypointProgress.complete) {
      Alert.alert(
        driverStrings.trip.waypointVisits.title,
        driverStrings.trip.waypointVisits.completionBlocked,
      );
      return true;
    }
    if (completionSubmitBlocker === "proof_requirements_unavailable") {
      Alert.alert(driverMessage("m0693"), driverMessage("m0516"));
      return true;
    }
    if (completionSubmitBlocker === "expense_amount_invalid") {
      Alert.alert(driverMessage("m1343"), driverMessage("m1572"));
      return true;
    }
    if (completionSubmitBlocker === "tracking_unavailable") {
      Alert.alert(
        driverMessage("m2009"),
        localizedTrackingMessage ??
          (locationTrackingState === "requesting_permission"
            ? driverMessage("m0844")
            : driverMessage("m1567")),
      );
      return true;
    }
    if (actualFareInput.issue) {
      Alert.alert(
        driverStrings.trip.actualFare.invalidTitle,
        actualFareError ?? "",
      );
      return true;
    }
    return false;
  }

  function requestOwnedComplete() {
    if (
      pendingOwnedCompleteRef.current !== null ||
      submissionRef.current !== null
    ) {
      return;
    }
    const currentTask = taskDetailRef.current ?? taskDetail;
    const currentView = taskViewDetailRef.current ?? taskViewDetail;
    const currentOrderBucket =
      orderDetailRef.current?.serviceBucket ??
      currentView?.orderSummary?.serviceBucket ??
      null;
    if (
      !currentTask?.taskId ||
      isForwardedTask(currentTask, currentView) ||
      (currentTask.status !== "on_trip" &&
        currentTask.status !== "proof_pending") ||
      completeActionDisabled ||
      !isOwnedTaskActionAuthorized(
        currentTask,
        currentView,
        "complete",
        tripSuppressionsRef.current,
        currentOrderBucket,
      )
    ) {
      return;
    }
    if (alertCompleteValidationBlockerIfAny()) {
      return;
    }
    setPendingOwnedComplete({
      taskId: currentTask.taskId,
      driverId: isDriverIdentityProvisioned() ? getDriverId() : null,
    });
  }

  async function confirmOwnedComplete() {
    const target = pendingOwnedCompleteRef.current;
    if (!target || submissionRef.current !== null) {
      return;
    }
    const currentTask = taskDetailRef.current ?? taskDetail;
    const currentView = taskViewDetailRef.current ?? taskViewDetail;
    const activeDriver = isDriverIdentityProvisioned() ? getDriverId() : null;
    const currentOrderBucket =
      orderDetailRef.current?.serviceBucket ??
      currentView?.orderSummary?.serviceBucket ??
      null;
    if (
      !currentTask?.taskId ||
      currentTask.taskId !== target.taskId ||
      activeDriver !== target.driverId ||
      isForwardedTask(currentTask, currentView) ||
      (currentTask.status !== "on_trip" &&
        currentTask.status !== "proof_pending") ||
      completeActionDisabled ||
      !isOwnedTaskActionAuthorized(
        currentTask,
        currentView,
        "complete",
        tripSuppressionsRef.current,
        currentOrderBucket,
      )
    ) {
      setPendingOwnedComplete(null);
      return;
    }
    setPendingOwnedComplete(null);
    await handleAction("complete");
  }

  async function handleAction(action: TripPrimaryActionKey) {
    if (!taskDetail?.taskId || submissionRef.current !== null) {
      return;
    }

    const waypointVisit =
      !isForwardedTrip &&
      taskDetail.status === "on_trip" &&
      (action === "arrived" || action === "depart")
        ? nextWaypointVisit
        : null;
    if (
      (action === "complete" &&
        waypointProgress.required &&
        !waypointProgress.complete) ||
      (!isForwardedTrip &&
        taskDetail.status === "on_trip" &&
        (action === "arrived" || action === "depart") &&
        (!waypointVisit || waypointVisit.action !== action))
    ) {
      Alert.alert(
        driverStrings.trip.waypointVisits.title,
        driverStrings.trip.waypointVisits.completionBlocked,
      );
      return;
    }

    const client = getDriverClient();
    const now = new Date().toISOString();
    const actionTaskId = taskDetail.taskId;

    if (isForwardedTrip) {
      const descriptorAction = action === "arrived" ? "arrived_pickup" : action;
      if (
        (descriptorAction === "accept" &&
          hasApplicableActiveSuppression(tripSuppressions, {
            platformCode:
              taskDetail.sourcePlatform ??
              taskViewDetail?.sourcePlatform ??
              null,
            serviceBucket:
              orderDetail?.serviceBucket ??
              taskViewDetail?.orderSummary?.serviceBucket ??
              null,
          })) ||
        !isForwardedTaskActionAuthorized(taskViewDetail, descriptorAction)
      ) {
        Alert.alert(driverMessage("m1618"), driverMessage("m2090"));
        return;
      }
    } else if (
      !isOwnedTaskActionAuthorized(
        taskDetail,
        taskViewDetail,
        mapOwnedPrimaryActionToTaskAction(action, taskDetail.status),
        tripSuppressions,
        orderDetail?.serviceBucket ??
          taskViewDetail?.orderSummary?.serviceBucket ??
          null,
      )
    ) {
      Alert.alert(driverMessage("m1618"), driverMessage("m2090"));
      return;
    }

    const submission = beginSubmission(action);
    if (!submission) return;
    const { driverId: actionDriverId, isCurrent: isCurrentTask } = submission;
    try {
      let updatedTaskReceipt: ActionReceipt | undefined;
      let completedTaskResultStatus: DriverTaskRecord["status"] | undefined;
      switch (action) {
        case "accept": {
          const accepted = await client.acceptTask(taskDetail.taskId, {
            acceptedAt: now,
          });
          updatedTaskReceipt = accepted.actionReceipt;
          break;
        }
        case "depart": {
          const departed = await client.departTask(taskDetail.taskId, {
            departedAt: now,
            ...(waypointVisit
              ? { waypointSequence: waypointVisit.sequence }
              : {}),
          });
          updatedTaskReceipt = departed.actionReceipt;
          break;
        }
        case "arrived": {
          const arrived = await client.arrivedPickupTask(taskDetail.taskId, {
            arrivedAt: now,
            ...(waypointVisit
              ? { waypointSequence: waypointVisit.sequence }
              : {}),
          });
          updatedTaskReceipt = arrived.actionReceipt;
          break;
        }
        case "start": {
          const started = await client.startTask(taskDetail.taskId, {
            startedAt: now,
          });
          updatedTaskReceipt = started.actionReceipt;
          break;
        }
        case "complete":
          if (alertCompleteValidationBlockerIfAny() || actualFareInput.issue) {
            return;
          }

          {
            const completed = await submitDriverTaskCompletion(
              taskDetail.taskId,
              {
                ...actualFareInput.command,
                completedAt: now,
                actualDistanceKm: roundTripDistanceKm(liveDistanceKm),
                actualDurationSec: calculateTripDurationSec(
                  tripStartTimeRef.current,
                ),
                proof: proofBundleHasEvidence
                  ? {
                      photos: proofPhotos.map((photo) => photo.base64),
                      signatureId:
                        normalizeCompletionProofText(signoffReference) ??
                        undefined,
                      expenseItems: expenseItem ? [expenseItem] : undefined,
                    }
                  : undefined,
              },
            );
            updatedTaskReceipt = completed.actionReceipt;
            completedTaskResultStatus = completed.status;
          }
          break;
        default:
          return;
      }

      submission.endWrite();
      if (!isCurrentTask()) return;
      if (updatedTaskReceipt) {
        setScopedActionReceipt({
          driverId: actionDriverId,
          taskId: actionTaskId,
          offerEpoch: null,
          receipt: updatedTaskReceipt,
        });
      }

      const completionProofPending =
        action === "complete" &&
        (completedTaskResultStatus === "proof_pending" ||
          (updatedTaskReceipt !== undefined &&
            updatedTaskReceipt.status !== "completed"));

      if (action === "complete" && !completionProofPending) {
        pendingTrackingRetryRef.current = true;
        pendingTrackingRetryEpochRef.current =
          getDriverAvailabilityStateEpoch();
        void syncTrackingAfterTripEnd({
          confirmedEndedTaskId: actionTaskId,
        });
        clearDurationTicker();
        setLocationTrackingState("idle");
        setLocationTrackingMessage(null);
        resetCompletionDraft();
        setDriverMapLocation(null);
        lastTrackedCoordinateRef.current = null;
      }

      if (completionProofPending) {
        Alert.alert(
          driverMessage("m2096"),
          updatedTaskReceipt?.message || driverMessage("m2097"),
        );
      } else {
        Alert.alert(
          driverMessage("m0615"),
          driverMessage("m0134", [
            waypointVisit
              ? primaryTripAction?.label
              : formatTripActionSuccessLabel(action),
          ]),
        );
      }
      await loadTrip(false);
    } catch (actionError) {
      submission.endWrite();
      const actionErrorMessage = getErrorMessage(actionError);

      if (getDriverIdentityIssue()) {
        await routeToOnboardingAfterSessionFailure();
        return;
      }

      if (!isCurrentTask()) return;

      if (waypointVisit || shouldReloadTripAfterFailedAction(action)) {
        try {
          await loadTrip(false);
        } catch (reloadError) {
          console.warn(
            "Failed to refresh trip after a completion error.",
            formatDriverError(reloadError, driverMessage("m1026")),
          );
        }
      }

      if (!isCurrentTask()) return;
      Alert.alert(driverMessage("m1618"), actionErrorMessage);
    } finally {
      submission.finish();
    }
  }

  async function handleOwnedReject(reasonNote?: string) {
    if (
      !taskDetail?.taskId ||
      !ownedRejectAllowed ||
      submissionRef.current !== null
    ) {
      return;
    }
    const actionTaskId = taskDetail.taskId;
    const submission = beginSubmission("owned_reject");
    if (!submission) return;
    const { driverId: actionDriverId, isCurrent: isCurrentAction } = submission;
    setOwnedRejectionError(null);
    try {
      const rejected = await getDriverClient().rejectTask(actionTaskId, {
        reasonCode: "driver_rejected",
        ...(reasonNote ? { reasonNote } : {}),
      });
      submission.endWrite();
      if (!isCurrentAction()) return;
      if (rejected.actionReceipt) {
        setScopedActionReceipt({
          driverId: actionDriverId,
          taskId: actionTaskId,
          offerEpoch: null,
          receipt: rejected.actionReceipt,
        });
      }
      setOwnedRejectionOpen(false);
      await loadTrip(false);
      if (isCurrentAction())
        Alert.alert(driverMessage("m1144"), driverMessage("m0565"));
    } catch (actionError) {
      submission.endWrite();
      if (getDriverIdentityIssue()) {
        await routeToOnboardingAfterSessionFailure();
        return;
      }
      if (!isCurrentAction()) return;
      setOwnedRejectionError(() => () => getErrorMessage(actionError));
      await loadTrip(false);
    } finally {
      submission.finish();
    }
  }

  async function handleForwardedAccept() {
    if (submissionRef.current !== null) {
      return;
    }
    const currentView = taskViewDetailRef.current ?? taskViewDetail;
    const currentRefresh = tripRefreshRef.current ?? tripRefresh;
    const nowMs = Date.now();
    const offlineNow = !readNavigatorOnline() || networkOfflineRef.current;
    const refreshStale =
      offlineNow ||
      isUiRefreshStaleOrCached(currentRefresh, nowMs) ||
      isUiRefreshStaleOrCached(currentView?.refresh, nowMs);
    if (
      !taskDetail?.taskId ||
      offlineNow ||
      forwardedOfferOfflineBlocked ||
      forwardedOfferRefreshLocked ||
      tripRefreshOfflineLockedRef.current ||
      refreshStale ||
      !forwardedAcceptAllowed ||
      !isForwardedTaskActionAuthorized(currentView, "accept")
    ) {
      if (offlineNow) {
        setNetworkOffline(true);
      }
      if (refreshStale) {
        setTripRefreshOfflineLocked(true);
      }
      return;
    }
    const actionTaskId = taskDetail.taskId;
    const submission = beginSubmission("forwarded_accept");
    if (!submission) return;
    const { driverId: actionDriverId, isCurrent: isCurrentAction } = submission;

    try {
      const actionOfferEpoch =
        (taskViewDetailRef.current ?? taskViewDetail)?.offerEpoch ?? null;
      const result =
        typeof actionOfferEpoch === "number"
          ? await acceptForwardedDriverOffer(actionTaskId, {
              expectedOfferEpoch: actionOfferEpoch,
            })
          : await acceptForwardedDriverOffer(actionTaskId);
      submission.endWrite();
      if (!isCurrentAction()) return;
      setForwardedActionResult(result);
      if (result.actionReceipt) {
        setScopedActionReceipt({
          driverId: actionDriverId,
          taskId: actionTaskId,
          offerEpoch: result.taskView?.offerEpoch ?? actionOfferEpoch,
          receipt: result.actionReceipt,
        });
      }
      const summary = describeForwardedActionOutcome(result.outcome, "accept");
      Alert.alert(
        summary.title,
        formatForwardedDriverActionMessage(result) ?? result.driverMessage,
      );
      await loadTrip(false);
    } catch (acceptError) {
      submission.endWrite();
      if (getDriverIdentityIssue()) {
        await routeToOnboardingAfterSessionFailure();
        return;
      }
      if (!isCurrentAction()) return;

      invalidateTripReadAndLockRefresh();
      Alert.alert(driverMessage("m1618"), getErrorMessage(acceptError));
    } finally {
      submission.finish();
    }
  }

  function invalidateTripReadAndLockRefresh() {
    tripLoadGenerationRef.current += 1;
    tripLoadPendingRef.current = false;
    requiresConfirmedFreshTaskUnlockRef.current = true;
    setPendingForwardedReject(null);
    setTripRefreshOfflineLocked(true);
    setTripRefresh((current) =>
      current ? { ...current, dataFreshness: "stale" } : current,
    );
    setTaskViewDetail((current) =>
      current?.refresh
        ? {
            ...current,
            refresh: { ...current.refresh, dataFreshness: "stale" },
          }
        : current,
    );
  }

  function requestForwardedReject() {
    if (
      pendingForwardedRejectRef.current !== null ||
      submissionRef.current !== null
    ) {
      return;
    }
    const currentTask = taskDetailRef.current ?? taskDetail;
    const currentView = taskViewDetailRef.current ?? taskViewDetail;
    const currentRefresh = tripRefreshRef.current ?? tripRefresh;
    const nowMs = Date.now();
    const offlineNow = !readNavigatorOnline() || networkOfflineRef.current;
    const refreshStale =
      offlineNow ||
      isUiRefreshStaleOrCached(currentRefresh, nowMs) ||
      isUiRefreshStaleOrCached(currentView?.refresh, nowMs);
    if (
      !currentTask?.taskId ||
      offlineNow ||
      forwardedOfferOfflineBlocked ||
      forwardedOfferRefreshLocked ||
      tripRefreshOfflineLockedRef.current ||
      refreshStale ||
      !forwardedRejectAllowed ||
      !isForwardedTaskActionAuthorized(currentView, "reject")
    ) {
      if (offlineNow) setNetworkOffline(true);
      if (refreshStale) setTripRefreshOfflineLocked(true);
      return;
    }
    setPendingForwardedReject({
      taskId: currentTask.taskId,
      offerEpoch: currentView?.offerEpoch ?? null,
      driverId: isDriverIdentityProvisioned() ? getDriverId() : null,
      platformLabel: getPlatformDisplayLabel(
        currentView?.sourcePlatform ?? currentTask.sourcePlatform,
      ),
      externalOrderId: currentView?.externalOrderId ?? null,
    });
  }

  async function confirmForwardedReject() {
    const target = pendingForwardedRejectRef.current;
    if (!target || submissionRef.current !== null) {
      return;
    }
    const currentTask = taskDetailRef.current ?? taskDetail;
    const currentView = taskViewDetailRef.current ?? taskViewDetail;
    const currentRefresh = tripRefreshRef.current ?? tripRefresh;
    const nowMs = Date.now();
    const offlineNow = !readNavigatorOnline() || networkOfflineRef.current;
    const refreshStale =
      offlineNow ||
      isUiRefreshStaleOrCached(currentRefresh, nowMs) ||
      isUiRefreshStaleOrCached(currentView?.refresh, nowMs);
    const activeDriver = isDriverIdentityProvisioned() ? getDriverId() : null;
    if (
      !currentTask?.taskId ||
      currentTask.taskId !== target.taskId ||
      activeDriver !== target.driverId ||
      (currentView?.offerEpoch ?? null) !== target.offerEpoch ||
      offlineNow ||
      forwardedOfferOfflineBlocked ||
      forwardedOfferRefreshLocked ||
      tripRefreshOfflineLockedRef.current ||
      refreshStale ||
      !forwardedRejectAllowed ||
      !isForwardedTaskActionAuthorized(currentView, "reject")
    ) {
      setPendingForwardedReject(null);
      if (offlineNow) setNetworkOffline(true);
      if (refreshStale) setTripRefreshOfflineLocked(true);
      return;
    }
    setPendingForwardedReject(null);
    await handleForwardedReject();
  }

  async function handleForwardedReject() {
    if (submissionRef.current !== null) {
      return;
    }
    const currentView = taskViewDetailRef.current ?? taskViewDetail;
    const currentRefresh = tripRefreshRef.current ?? tripRefresh;
    const nowMs = Date.now();
    const offlineNow = !readNavigatorOnline() || networkOfflineRef.current;
    const refreshStale =
      offlineNow ||
      isUiRefreshStaleOrCached(currentRefresh, nowMs) ||
      isUiRefreshStaleOrCached(currentView?.refresh, nowMs);
    if (
      !taskDetail?.taskId ||
      offlineNow ||
      forwardedOfferOfflineBlocked ||
      forwardedOfferRefreshLocked ||
      tripRefreshOfflineLockedRef.current ||
      refreshStale ||
      !forwardedRejectAllowed ||
      !isForwardedTaskActionAuthorized(currentView, "reject")
    ) {
      setPendingForwardedReject(null);
      if (offlineNow) {
        setNetworkOffline(true);
      }
      if (refreshStale) {
        setTripRefreshOfflineLocked(true);
      }
      return;
    }
    const actionTaskId = taskDetail.taskId;
    const actionTaskSnapshot = taskDetail;
    const actionTaskViewSnapshot = currentView;
    const submission = beginSubmission("forwarded_reject");
    if (!submission) return;
    const { driverId: actionDriverId, isCurrent: isCurrentAction } = submission;

    try {
      const actionOfferEpoch = actionTaskViewSnapshot?.offerEpoch ?? null;
      const result =
        typeof actionOfferEpoch === "number"
          ? await rejectForwardedDriverOffer(
              actionTaskId,
              "driver_declined_forwarded_offer",
              { expectedOfferEpoch: actionOfferEpoch },
            )
          : await rejectForwardedDriverOffer(
              actionTaskId,
              "driver_declined_forwarded_offer",
            );
      submission.endWrite();
      if (!isCurrentAction()) return;
      setPendingForwardedReject(null);
      if (result.outcome === "rejected") {
        const preservedState: CompletedForwardedRejectState = {
          driverId: actionDriverId,
          taskId: actionTaskId,
          taskSnapshot: {
            ...actionTaskSnapshot,
            status: "rejected",
            availableActions: [],
          },
          taskViewSnapshot:
            result.taskView ??
            (actionTaskViewSnapshot
              ? {
                  ...actionTaskViewSnapshot,
                  localStatus: "rejected",
                  driverActionState: "blocked",
                  allowedActions: [],
                  availableActions: [],
                }
              : null),
          result,
        };
        completedForwardedRejectRef.current = preservedState;
        setCompletedForwardedReject(preservedState);
        setTaskDetail(preservedState.taskSnapshot);
        setTaskViewDetail(preservedState.taskViewSnapshot);
      }
      setForwardedActionResult(result);
      if (result.actionReceipt) {
        setScopedActionReceipt({
          driverId: actionDriverId,
          taskId: actionTaskId,
          offerEpoch: result.taskView?.offerEpoch ?? actionOfferEpoch,
          receipt: result.actionReceipt,
        });
      }
      const summary = describeForwardedActionOutcome(result.outcome, "reject");
      Alert.alert(
        summary.title,
        formatForwardedDriverActionMessage(result) ?? result.driverMessage,
      );
      await loadTrip(false);
    } catch (rejectError) {
      submission.endWrite();
      if (getDriverIdentityIssue()) {
        await routeToOnboardingAfterSessionFailure();
        return;
      }
      if (!isCurrentAction()) return;

      invalidateTripReadAndLockRefresh();
      Alert.alert(driverMessage("m1618"), getErrorMessage(rejectError));
    } finally {
      submission.finish();
    }
  }

  if (identityReady && !isProvisioned) {
    return <Redirect href="/onboarding" />;
  }

  if (!identityReady || loading) {
    return (
      <Shell
        theme={driverCanvasTheme}
        contentContainerStyle={styles.shellContent}
      >
        {completionReplay}
        <PageHeader
          title={driverMessage("m1350")}
          subtitle={driverMessage("m1456")}
        />
        <Card theme={driverCanvasTheme}>
          <View style={styles.loadingState}>
            <ActivityIndicator size="large" color={driverCanvasTheme.accent} />
            <Text style={styles.loadingLabel}>{driverMessage("m1459")}</Text>
          </View>
        </Card>
      </Shell>
    );
  }

  const resolvedError = localizeDriverText(error, locale);
  const resolvedOwnedRejectionError = localizeDriverText(
    ownedRejectionError,
    locale,
  );

  return (
    <Shell
      theme={driverCanvasTheme}
      contentContainerStyle={styles.shellContent}
      footer={
        taskDetail &&
        !(
          isOwnedTaskTerminal &&
          !bottomPrimaryAction &&
          !bottomSecondaryAction
        ) ? (
          <View style={styles.footerBar}>
            <Text style={styles.footerNotice}>
              {bottomPrimaryAction || bottomSecondaryAction
                ? footerNotice
                : getIdleBottomActionLabel(tripExperienceState)}
            </Text>
            {bottomPrimaryAction || bottomSecondaryAction ? (
              <View style={styles.footerButtons}>
                {bottomSecondaryAction ? (
                  <ActionButton
                    label={bottomSecondaryAction.title}
                    onPress={bottomSecondaryAction.onPress}
                    disabled={bottomSecondaryAction.disabled}
                    loading={bottomSecondaryAction.loading}
                    variant="secondary"
                  />
                ) : null}
                {bottomPrimaryAction ? (
                  <ActionButton
                    label={bottomPrimaryAction.title}
                    onPress={bottomPrimaryAction.onPress}
                    disabled={bottomPrimaryAction.disabled}
                    loading={bottomPrimaryAction.loading}
                    variant="primary"
                  />
                ) : null}
              </View>
            ) : null}
          </View>
        ) : undefined
      }
    >
      {completionReplay}
      <OwnedTaskRejectionDialog
        taskId={taskDetail?.taskId ?? null}
        visible={ownedRejectionOpen && ownedRejectAllowed}
        busy={submittingAction === "owned_reject"}
        error={resolvedOwnedRejectionError}
        onCancel={() => setOwnedRejectionOpen(false)}
        onConfirm={(reasonNote) => void handleOwnedReject(reasonNote)}
      />
      {pendingForwardedReject &&
      isForwardedOffer &&
      visibleForwardedActionResult === null &&
      forwardedRejectAllowed &&
      !forwardedOfferRefreshLocked &&
      !forwardedOfferOfflineBlocked ? (
        <Modal
          transparent
          animationType="fade"
          visible
          onRequestClose={() => {
            if (submittingAction === null) setPendingForwardedReject(null);
          }}
        >
          <View style={styles.modalOverlay}>
            <View style={styles.modalDialog} accessibilityViewIsModal>
              <Card theme={driverCanvasTheme} title={driverMessage("m2093")}>
                <Text style={styles.emptyBody}>
                  {driverMessage("m2098", [
                    pendingForwardedReject.platformLabel,
                    pendingForwardedReject.externalOrderId ??
                      pendingForwardedReject.taskId,
                  ])}
                </Text>
                <View style={styles.inlineActionRow}>
                  <Btn
                    theme={driverCanvasTheme}
                    variant="secondary"
                    size="sm"
                    disabled={submittingAction !== null}
                    onPress={() => setPendingForwardedReject(null)}
                  >
                    {driverMessage("m0839")}
                  </Btn>
                  <Btn
                    theme={driverCanvasTheme}
                    variant="primary"
                    size="sm"
                    danger
                    disabled={submittingAction !== null}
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
      {pendingOwnedComplete &&
      !isForwardedTrip &&
      (taskDetail?.status === "on_trip" ||
        taskDetail?.status === "proof_pending") &&
      !completeActionDisabled ? (
        <Modal
          transparent
          animationType="fade"
          visible
          onRequestClose={() => {
            if (submittingAction === null) setPendingOwnedComplete(null);
          }}
        >
          <View style={styles.modalOverlay}>
            <View style={styles.modalDialog} accessibilityViewIsModal>
              <Card theme={driverCanvasTheme} title={driverMessage("m2103")}>
                <Text style={styles.emptyBody}>{driverMessage("m2104")}</Text>
                <View style={styles.inlineActionRow}>
                  <Btn
                    theme={driverCanvasTheme}
                    variant="secondary"
                    size="sm"
                    disabled={submittingAction !== null}
                    onPress={() => setPendingOwnedComplete(null)}
                  >
                    {driverMessage("m0839")}
                  </Btn>
                  <Btn
                    theme={driverCanvasTheme}
                    variant="primary"
                    size="sm"
                    disabled={submittingAction !== null}
                    onPress={() => void confirmOwnedComplete()}
                  >
                    {driverMessage("m2105")}
                  </Btn>
                </View>
              </Card>
            </View>
          </View>
        </Modal>
      ) : null}
      <PageHeader
        title={
          !isForwardedTrip &&
          taskDetail &&
          ["cancelled", "rejected", "completed"].includes(taskDetail.status)
            ? tripStatusPresentation.label
            : driverStrings.trip.title
        }
        subtitle={headerSubtitle}
        actions={
          <View style={styles.headerActionRow}>
            <Btn
              theme={driverCanvasTheme}
              variant="ghost"
              size="sm"
              onPress={() => {
                if (!submissionRef.current) void loadTrip(true);
              }}
              disabled={submittingAction !== null}
              icon={
                <Ionicons
                  name="refresh-outline"
                  size={14}
                  color={driverCanvasTheme.textMuted}
                />
              }
            >
              {driverStrings.common.refresh}
            </Btn>
            <Btn
              theme={driverCanvasTheme}
              variant="primary"
              size="sm"
              danger
              onPress={() =>
                Alert.alert(driverMessage("m1707"), driverMessage("m1347"), [
                  { text: driverMessage("m0839"), style: "cancel" },
                  {
                    text: driverMessage("m0932"),
                    style: "destructive",
                    onPress: () => router.push("/sos"),
                  },
                ])
              }
              icon={
                <Ionicons name="warning-outline" size={14} color="#FFFFFF" />
              }
            >
              SOS
            </Btn>
          </View>
        }
      />

      {resolvedError ? (
        <Banner
          theme={driverCanvasTheme}
          tone="danger"
          icon={
            <Ionicons
              name="alert-circle-outline"
              size={16}
              color={driverCanvasTheme.danger}
            />
          }
          title={driverMessage("m1427")}
          body={resolvedError}
        />
      ) : null}

      {offlineBannerBody ? (
        <Banner
          theme={driverCanvasTheme}
          tone={queuedCompletionForActiveTask ? "info" : "warn"}
          icon={
            <Ionicons
              name={
                queuedCompletionForActiveTask
                  ? "cloud-upload-outline"
                  : "cloud-offline-outline"
              }
              size={16}
              color={
                queuedCompletionForActiveTask
                  ? driverCanvasTheme.info
                  : driverCanvasTheme.warn
              }
            />
          }
          title={
            queuedCompletionForActiveTask
              ? driverMessage("m2010")
              : driverMessage("m2011")
          }
          body={offlineBannerBody}
        />
      ) : null}

      {taskDetail ? (
        <>
          <DriverRefreshMetadataBar refresh={tripRefresh} />

          <DriverActionReceiptBanner
            receipt={visibleActionReceipt}
            onDismiss={() => setScopedActionReceipt(null)}
          />

          <DriverMatchingSuppressionBanner suppressions={tripSuppressions} />

          <DriverOpsInstructionList
            instructions={tripOpsInstructions}
            canHandleAction={(instruction, descriptor) => {
              if (
                TRIP_PLATFORM_INSTRUCTION_ACTIONS.has(descriptor.action) &&
                Boolean(instruction.platformCode)
              ) {
                return true;
              }
              if (!descriptor.enabled) {
                return false;
              }
              if (descriptor.action === "accept") {
                return isForwardedOffer
                  ? forwardedAcceptAllowed
                  : !isForwardedTrip && ownedAcceptAllowed;
              }
              if (descriptor.action === "reject") {
                return isForwardedOffer ? forwardedRejectAllowed : false;
              }
              if (isForwardedTrip) {
                return false;
              }
              if (descriptor.action === "depart") {
                return ownedDepartAllowed;
              }
              if (descriptor.action === "arrived_pickup") {
                return ownedArrivedPickupAllowed;
              }
              if (descriptor.action === "start") {
                return ownedStartAllowed;
              }
              if (descriptor.action === "complete") {
                return ownedCompleteAllowed && !completeActionDisabled;
              }
              return false;
            }}
            onActionPress={(instruction, descriptor) => {
              if (!descriptor.enabled) {
                return;
              }
              if (
                TRIP_PLATFORM_INSTRUCTION_ACTIONS.has(descriptor.action) &&
                instruction.platformCode
              ) {
                router.push({
                  pathname: "/platform-presence",
                  params: {
                    platformCode: instruction.platformCode,
                    action: descriptor.action,
                  },
                });
              } else if (descriptor.action === "accept" && isForwardedOffer) {
                void handleForwardedAccept();
              } else if (descriptor.action === "reject" && isForwardedOffer) {
                requestForwardedReject();
              } else if (!isForwardedTrip && descriptor.action === "complete") {
                requestOwnedComplete();
              } else if (
                !isForwardedTrip &&
                (descriptor.action === "accept" ||
                  descriptor.action === "depart" ||
                  descriptor.action === "start")
              ) {
                void handleAction(descriptor.action);
              } else if (
                !isForwardedTrip &&
                descriptor.action === "arrived_pickup"
              ) {
                void handleAction("arrived");
              }
            }}
          />

          <Banner
            theme={driverCanvasTheme}
            tone={tripAuthorityBanner.tone}
            icon={
              <Ionicons
                name={tripAuthorityBanner.icon}
                size={16}
                color={getCanvasToneSet(tripAuthorityBanner.tone).fg}
              />
            }
            title={
              <View
                testID="driver-trip-authority"
                style={styles.bannerTitleRow}
              >
                <Text style={styles.bannerTitleText}>
                  {tripAuthorityBanner.title}
                </Text>
                {tripAuthorityBanner.authorityLabel ? (
                  <Pill theme={driverCanvasTheme} tone="neutral">
                    {tripAuthorityBanner.authorityLabel}
                  </Pill>
                ) : null}
                {(
                  taskDetail.serviceSelection ??
                  orderDetail?.serviceSelection ??
                  forwardedOrderSummary?.serviceSelection
                )?.accessible ? (
                  <Pill theme={driverCanvasTheme} tone="info">
                    {driverMessage("m1600")}
                  </Pill>
                ) : null}
              </View>
            }
            body={tripAuthorityBanner.description}
          />

          {showPlatformSyncWarning ? (
            <Banner
              theme={driverCanvasTheme}
              tone="warn"
              icon={
                <Ionicons
                  name="alert-circle-outline"
                  size={16}
                  color={driverCanvasTheme.warn}
                />
              }
              title={getPlatformSyncProblemCopy()}
            />
          ) : null}

          <DriverTripMap
            task={taskDetail}
            order={orderDetail}
            driverLocation={driverMapLocation}
            sourcePlatformOffline={sourcePlatformOffline}
          />

          <Card theme={driverCanvasTheme} padding={14} style={styles.routeCard}>
            {/* Non-visible hooks: tests identify the selected task and order
                here now that the internal IDs are no longer shown. */}
            <View testID={`driver-trip-task-${taskDetail.taskId}`}>
              <View
                testID={
                  taskDetail.orderId
                    ? `driver-trip-order-${taskDetail.orderId}`
                    : undefined
                }
              >
                <RouteStop
                  label={driverMessage("m0082")}
                  address={pickupAddress}
                  time={pickupTimeLabel}
                  tone="pickup"
                />
                <RouteStop
                  label={driverMessage("m0101")}
                  address={dropoffAddress}
                  time={dropoffTimeLabel}
                  tone="dropoff"
                  last
                />
              </View>

              <View style={styles.routeMetricRow}>
                <RouteMetricChip
                  label={driverMessage("m1345")}
                  value={routeMetricDistance}
                />
                <RouteMetricChip
                  label={driverMessage("m1072")}
                  value={routeMetricDuration}
                />
                <RouteMetricChip
                  label={driverMessage("m0760")}
                  value={routeMetricFare}
                  mono
                />
              </View>
            </View>
          </Card>

          {fulfillmentRows ? (
            <Card theme={driverCanvasTheme} padding={14}>
              <View
                testID="driver-partner-fulfillment"
                style={styles.bannerBodyStack}
              >
                <Text style={styles.bannerTitleText}>
                  {driverStrings.trip.fulfillment.title}
                </Text>
                {fulfillmentRows.map((item) => (
                  <View key={item.label} style={styles.routeStopCopy}>
                    <Text style={styles.routeStopLabel}>{item.label}</Text>
                    <Text selectable style={styles.bannerBodyText}>
                      {item.value}
                    </Text>
                  </View>
                ))}
              </View>
            </Card>
          ) : null}

          <Card
            theme={driverCanvasTheme}
            padding={14}
            style={styles.statusCard}
          >
            <View style={styles.statusHeaderRow}>
              <View style={styles.statusHeaderLead}>
                <StatusDot tone={tripStatusPresentation.tone} />
                <Text style={styles.statusHeaderText}>
                  {tripStatusPresentation.label}
                </Text>
              </View>
              <Text
                style={[
                  styles.statusHeaderMeta,
                  {
                    color: getCanvasToneSet(trackingPillTone).fg,
                  },
                ]}
              >
                {trackingLabel}
              </Text>
            </View>
            <View style={styles.statusPillRow}>
              <Pill
                theme={driverCanvasTheme}
                tone={isForwardedTrip ? "info" : "accent"}
              >
                {isForwardedTrip
                  ? driverMessage("m0305", [platformLabel])
                  : driverMessage("m1740")}
              </Pill>
              <Pill theme={driverCanvasTheme} tone="neutral">
                {serviceProductLabel}
              </Pill>
              {isForwardedTrip ? <RouteLockedBadge /> : null}
              {recordingActive ? (
                <Pill theme={driverCanvasTheme} tone="danger" dot>
                  {driverMessage("m1617")}
                </Pill>
              ) : null}
            </View>
            <Text style={styles.statusDetailText}>
              {tripStatusPresentation.detail}
            </Text>
            <Text style={styles.statusMetaText}>
              {trackingDescriptor.detail}
            </Text>
            {trackingGapNotice ? (
              <Text style={styles.statusMetaText}>{trackingGapNotice}</Text>
            ) : null}
            {!isForwardedTrip &&
            isTripInProgress &&
            (locationTrackingState === "permission_denied" ||
              locationTrackingState === "error") ? (
              <View style={styles.inlineActionRow}>
                <ActionButton
                  label={driverMessage("m1040")}
                  onPress={() => setTrackingRetryKey((current) => current + 1)}
                  disabled={submittingAction !== null}
                  variant="secondary"
                />
              </View>
            ) : null}
          </Card>

          {tripLockBody ? (
            <Card
              theme={driverCanvasTheme}
              padding={18}
              style={styles.lockCard}
            >
              <Ionicons
                name={tripLockBody.icon}
                size={28}
                color={getCanvasToneSet(tripAuthorityBanner.tone).fg}
              />
              <Text style={styles.lockCardTitle}>{tripLockBody.title}</Text>
              <Text style={styles.lockCardDetail}>{tripLockBody.detail}</Text>
            </Card>
          ) : null}

          {forwardedOutcomeSummary && forwardedOutcomeTone ? (
            <Banner
              theme={driverCanvasTheme}
              tone={forwardedOutcomeTone}
              icon={
                <Ionicons
                  name="checkmark-done-outline"
                  size={16}
                  color={getCanvasToneSet(forwardedOutcomeTone).fg}
                />
              }
              title={forwardedOutcomeSummary.title}
              body={
                <View style={styles.bannerBodyStack}>
                  <Text style={styles.bannerBodyText}>
                    {formatForwardedDriverActionMessage(
                      visibleForwardedActionResult,
                    ) ?? visibleForwardedActionResult?.driverMessage}
                  </Text>
                  {externalPlatformOrderNo ? (
                    <Text selectable style={styles.bannerMetaText}>
                      {driverMessage("m2012", [externalPlatformOrderNo])}
                    </Text>
                  ) : null}
                </View>
              }
            />
          ) : null}

          {!isForwardedTrip && showCompletionProofCard ? (
            <Card
              theme={driverCanvasTheme}
              title={driverStrings.trip.actualFare.title}
              subtitle={actualFareHint}
            >
              <View style={styles.fieldStack}>
                {actualFareFields.map((field) => (
                  <Field
                    key={field}
                    theme={driverCanvasTheme}
                    label={driverStrings.trip.actualFare.fields[field]}
                    required={requiresCompletionFare}
                  >
                    <Input
                      theme={driverCanvasTheme}
                      value={actualFareDraft[field]}
                      onChangeText={(value) =>
                        updateActualFareDraft(field, value)
                      }
                      editable={
                        submittingAction === null &&
                        !proofRequirementsUnavailable &&
                        !queuedCompletionForActiveTask
                      }
                      ph={driverStrings.trip.actualFare.placeholder}
                      mono
                      autoCapitalize="none"
                      autoCorrect={false}
                    />
                  </Field>
                ))}
                {completionOrder?.fixedPrice ? (
                  <Text style={styles.fieldFeedbackText}>
                    {driverStrings.trip.actualFare.fixedPriceHint}
                  </Text>
                ) : (
                  <Field
                    theme={driverCanvasTheme}
                    label={driverStrings.trip.actualFare.fields.aggregate}
                    required={requiresCompletionFare}
                    hint={driverStrings.trip.actualFare.aggregateHint}
                  >
                    <Input
                      theme={driverCanvasTheme}
                      value={actualFareDraft.aggregate}
                      onChangeText={(value) =>
                        updateActualFareDraft("aggregate", value)
                      }
                      editable={
                        submittingAction === null &&
                        !proofRequirementsUnavailable &&
                        !queuedCompletionForActiveTask
                      }
                      ph={driverStrings.trip.actualFare.placeholder}
                      mono
                      autoCapitalize="none"
                      autoCorrect={false}
                    />
                  </Field>
                )}
                {actualFareError ? (
                  <Text style={styles.fieldFeedbackText}>
                    {actualFareError}
                  </Text>
                ) : null}
              </View>
            </Card>
          ) : null}

          {!isForwardedTrip && showCompletionProofCard ? (
            <Card
              theme={driverCanvasTheme}
              title={driverStrings.trip.sections.completionProof}
              subtitle={driverMessage("m1388")}
            >
              {proofRequirementsUnavailable ? (
                <Banner
                  theme={driverCanvasTheme}
                  tone="danger"
                  title={driverMessage("m1494")}
                  body={driverMessage("m1545")}
                />
              ) : null}

              <DL
                theme={driverCanvasTheme}
                cols={2}
                items={proofSummaryItems}
              />

              {proofRequirements.minPhotoCount > 0 ? (
                <Banner
                  theme={driverCanvasTheme}
                  tone={missingRequiredPhotos > 0 ? "warn" : "success"}
                  title={driverMessage("m0670", [
                    proofRequirements.minPhotoCount,
                  ])}
                  body={
                    missingRequiredPhotos > 0
                      ? driverMessage("m0717", [missingRequiredPhotos])
                      : driverMessage("m0187")
                  }
                />
              ) : null}

              {proofRequirements.signoffRequired ? (
                <View style={styles.fieldStack}>
                  <Field
                    theme={driverCanvasTheme}
                    label={driverMessage("m1655")}
                    hint={driverMessage("m1046")}
                    required
                  >
                    <Input
                      theme={driverCanvasTheme}
                      value={signoffReference}
                      onChangeText={setSignoffReference}
                      editable={submittingAction === null}
                      ph={driverMessage("m1046")}
                      mono
                      autoCapitalize="characters"
                      autoCorrect={false}
                    />
                  </Field>
                  <Text style={styles.fieldFeedbackText}>
                    {signoffRequirementMissing
                      ? driverMessage("m0867")
                      : driverMessage("m1654")}
                  </Text>
                </View>
              ) : null}

              {proofRequirements.expenseProofRequired ? (
                <View style={styles.fieldStack}>
                  <Field
                    theme={driverCanvasTheme}
                    label={driverMessage("m1344")}
                    hint={driverMessage("m0829")}
                    required
                  >
                    <Input
                      theme={driverCanvasTheme}
                      value={expenseType}
                      onChangeText={setExpenseType}
                      editable={submittingAction === null}
                      ph={driverMessage("m0829")}
                      autoCapitalize="none"
                      autoCorrect={false}
                    />
                  </Field>
                  <Field
                    theme={driverCanvasTheme}
                    label={driverMessage("m0918")}
                    hint={driverMessage("m0821")}
                    required
                  >
                    <Input
                      theme={driverCanvasTheme}
                      value={expenseAmount}
                      onChangeText={setExpenseAmount}
                      editable={submittingAction === null}
                      ph={driverMessage("m0821")}
                      mono
                      autoCapitalize="none"
                      autoCorrect={false}
                    />
                  </Field>
                  <Field
                    theme={driverCanvasTheme}
                    label={driverMessage("m1276")}
                    hint={driverMessage("m1275")}
                    required
                  >
                    <Input
                      theme={driverCanvasTheme}
                      value={expenseAttachmentRef}
                      onChangeText={setExpenseAttachmentRef}
                      editable={submittingAction === null}
                      ph={driverMessage("m1275")}
                      mono
                      autoCapitalize="characters"
                      autoCorrect={false}
                    />
                  </Field>
                  <Text style={styles.fieldFeedbackText}>
                    {expenseAmountInvalid
                      ? driverMessage("m1588")
                      : expenseRequirementMissing
                        ? driverMessage("m1341")
                        : expenseAttachmentId
                          ? driverMessage("m1339", [expenseAttachmentId])
                          : driverMessage("m1340")}
                  </Text>
                </View>
              ) : null}

              <View style={styles.inlineActionRow}>
                <ActionButton
                  label={driverMessage("m0893")}
                  onPress={() => void pickProofPhotos("camera")}
                  disabled={
                    submittingAction !== null ||
                    remainingSlots <= 0 ||
                    proofRequirementsUnavailable
                  }
                  variant="secondary"
                />
                <ActionButton
                  label={driverMessage("m1158")}
                  onPress={() => void pickProofPhotos("library")}
                  disabled={
                    submittingAction !== null ||
                    remainingSlots <= 0 ||
                    proofRequirementsUnavailable
                  }
                  variant="secondary"
                />
              </View>

              {proofPhotos.length > 0 ? (
                <View style={styles.photoGrid}>
                  {proofPhotos.map((photo, index) => (
                    <View
                      key={`${photo.uri}-${index}`}
                      style={styles.photoCard}
                    >
                      <Image
                        source={{ uri: photo.uri }}
                        style={styles.photoPreview}
                      />
                      <Text numberOfLines={1} style={styles.photoMeta}>
                        {Math.round(photo.estimatedBytes / 1024)} KB
                      </Text>
                      <ActionButton
                        label={driverMessage("m1208")}
                        onPress={() => removeProofPhoto(index)}
                        disabled={submittingAction !== null}
                        variant="secondary"
                      />
                    </View>
                  ))}
                </View>
              ) : (
                <View style={styles.emptyPhotoState}>
                  <Ionicons
                    name="images-outline"
                    size={20}
                    color={driverCanvasTheme.textDim}
                  />
                  <Text style={styles.emptyPhotoTitle}>
                    {driverMessage("m0874")}
                  </Text>
                  <Text style={styles.emptyPhotoBody}>
                    {driverMessage("m0256")}
                  </Text>
                </View>
              )}
            </Card>
          ) : null}
        </>
      ) : (
        <Card theme={driverCanvasTheme} padding={18}>
          <Text style={styles.emptyTitle}>{driverMessage("m0486")}</Text>
          <Text style={styles.emptyBody}>{driverMessage("m2013")}</Text>
          <View style={styles.inlineActionRow}>
            {/* Refresh already sits in the header; offer the next step instead. */}
            <ActionButton
              label={driverMessage("m0983")}
              onPress={() => router.push("/jobs")}
              disabled={submittingAction !== null}
            />
          </View>
        </Card>
      )}
    </Shell>
  );
}

const styles = StyleSheet.create({
  shellContent: {
    gap: 14,
    paddingBottom: 20,
  },
  actionButton: {
    flex: 1,
  },
  loadingState: {
    alignItems: "center",
    justifyContent: "center",
    minHeight: 220,
    gap: 12,
  },
  loadingLabel: {
    fontSize: 13,
    lineHeight: 18,
    color: driverCanvasTheme.textMuted,
    fontFamily: driverCanvasTheme.fontFamily,
  },
  headerActionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  bannerTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexWrap: "wrap",
  },
  bannerTitleText: {
    fontSize: 13,
    lineHeight: 17,
    fontWeight: "700",
    color: driverCanvasTheme.text,
    fontFamily: driverCanvasTheme.fontFamily,
  },
  bannerBodyStack: {
    gap: 4,
  },
  bannerBodyText: {
    fontSize: 12.5,
    lineHeight: 18,
    color: driverCanvasTheme.text,
    fontFamily: driverCanvasTheme.fontFamily,
  },
  bannerMetaText: {
    fontSize: 11,
    lineHeight: 16,
    color: driverCanvasTheme.textMuted,
    fontFamily: driverCanvasTheme.monoFamily,
  },
  routeCard: {
    borderRadius: 14,
  },
  routeStopRow: {
    flexDirection: "row",
    gap: 10,
    alignItems: "flex-start",
  },
  routeStopRail: {
    width: 12,
    alignItems: "center",
    paddingTop: 4,
  },
  routeStopDot: {
    width: 12,
    height: 12,
    borderRadius: 6,
    shadowOpacity: 0.28,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 0 },
    elevation: 2,
  },
  routeStopConnector: {
    width: 1.5,
    minHeight: 26,
    marginVertical: 6,
    backgroundColor: driverCanvasTheme.border,
  },
  routeStopCopy: {
    flex: 1,
    minWidth: 0,
    marginBottom: 12,
  },
  routeStopLabel: {
    fontSize: 10.5,
    lineHeight: 14,
    fontWeight: "700",
    color: driverCanvasTheme.textMuted,
    letterSpacing: 0.4,
    textTransform: "uppercase",
    fontFamily: driverCanvasTheme.fontFamily,
  },
  routeStopAddress: {
    fontSize: 14,
    lineHeight: 18,
    fontWeight: "700",
    color: driverCanvasTheme.text,
    fontFamily: driverCanvasTheme.fontFamily,
  },
  routeStopTime: {
    fontSize: 11.5,
    lineHeight: 15,
    color: driverCanvasTheme.textDim,
    fontFamily: driverCanvasTheme.fontFamily,
  },
  routeMetricRow: {
    flexDirection: "row",
    gap: 10,
    marginTop: 6,
    paddingTop: 14,
    borderTopWidth: 1,
    borderTopColor: driverCanvasTheme.border,
  },
  routeMetricChip: {
    flex: 1,
    gap: 2,
  },
  routeMetricLabel: {
    fontSize: 10.5,
    lineHeight: 14,
    fontWeight: "700",
    color: driverCanvasTheme.textMuted,
    letterSpacing: 0.4,
    textTransform: "uppercase",
    fontFamily: driverCanvasTheme.fontFamily,
  },
  routeMetricValue: {
    fontSize: 13.5,
    lineHeight: 18,
    fontWeight: "700",
    color: driverCanvasTheme.text,
    fontFamily: driverCanvasTheme.fontFamily,
  },
  routeMetricValueMono: {
    fontFamily: driverCanvasTheme.monoFamily,
  },
  statusCard: {
    borderRadius: 14,
  },
  statusHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    marginBottom: 10,
  },
  statusHeaderLead: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    flex: 1,
  },
  statusHeaderText: {
    fontSize: 13.5,
    lineHeight: 18,
    fontWeight: "700",
    color: driverCanvasTheme.text,
    fontFamily: driverCanvasTheme.fontFamily,
  },
  statusHeaderMeta: {
    fontSize: 11,
    lineHeight: 15,
    fontFamily: driverCanvasTheme.monoFamily,
  },
  statusDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    shadowOpacity: 0.3,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 0 },
    elevation: 2,
  },
  statusPillRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexWrap: "wrap",
  },
  statusDetailText: {
    fontSize: 13,
    lineHeight: 18,
    color: driverCanvasTheme.text,
    fontFamily: driverCanvasTheme.fontFamily,
    marginTop: 10,
  },
  statusMetaText: {
    fontSize: 12.5,
    lineHeight: 18,
    color: driverCanvasTheme.textMuted,
    fontFamily: driverCanvasTheme.fontFamily,
    marginTop: 10,
  },
  lockCard: {
    borderRadius: 14,
    alignItems: "center",
    borderStyle: "dashed",
    borderWidth: 1,
    borderColor: driverCanvasTheme.borderStrong,
    backgroundColor: driverCanvasTheme.surface,
  },
  lockCardTitle: {
    fontSize: 15,
    lineHeight: 19,
    fontWeight: "700",
    color: driverCanvasTheme.text,
    textAlign: "center",
    fontFamily: driverCanvasTheme.fontFamily,
    marginTop: 10,
  },
  lockCardDetail: {
    fontSize: 12.5,
    lineHeight: 18,
    color: driverCanvasTheme.textMuted,
    textAlign: "center",
    fontFamily: driverCanvasTheme.fontFamily,
    marginTop: 4,
  },
  footerBar: {
    padding: 12,
    borderTopWidth: 1,
    borderTopColor: driverCanvasTheme.border,
    backgroundColor: driverCanvasTheme.bgRaised,
    gap: 10,
  },
  footerNotice: {
    fontSize: 12,
    lineHeight: 17,
    color: driverCanvasTheme.textMuted,
    fontFamily: driverCanvasTheme.fontFamily,
  },
  footerButtons: {
    flexDirection: "row",
    gap: 8,
    alignItems: "stretch",
  },
  inlineActionRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 10,
    marginTop: 12,
  },
  fieldStack: {
    gap: 10,
    marginTop: 12,
  },
  fieldFeedbackText: {
    fontSize: 11.5,
    lineHeight: 16,
    color: driverCanvasTheme.textMuted,
    fontFamily: driverCanvasTheme.fontFamily,
  },
  photoGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 12,
    marginTop: 12,
  },
  photoCard: {
    width: "47%",
    backgroundColor: driverCanvasTheme.surfaceLo,
    borderRadius: 10,
    padding: 10,
    borderWidth: 1,
    borderColor: driverCanvasTheme.border,
    gap: 10,
  },
  photoPreview: {
    width: "100%",
    aspectRatio: 1.2,
    borderRadius: 8,
    backgroundColor: driverCanvasTheme.bgRaised,
  },
  photoMeta: {
    fontSize: 11.5,
    lineHeight: 16,
    color: driverCanvasTheme.textMuted,
    textAlign: "center",
    fontFamily: driverCanvasTheme.monoFamily,
  },
  emptyPhotoState: {
    marginTop: 12,
    paddingVertical: 18,
    paddingHorizontal: 16,
    borderRadius: 10,
    borderWidth: 1,
    borderStyle: "dashed",
    borderColor: driverCanvasTheme.border,
    alignItems: "center",
    gap: 8,
  },
  emptyPhotoTitle: {
    fontSize: 13,
    lineHeight: 17,
    fontWeight: "700",
    color: driverCanvasTheme.text,
    fontFamily: driverCanvasTheme.fontFamily,
  },
  emptyPhotoBody: {
    fontSize: 12,
    lineHeight: 17,
    color: driverCanvasTheme.textMuted,
    textAlign: "center",
    fontFamily: driverCanvasTheme.fontFamily,
  },
  emptyTitle: {
    fontSize: 16,
    lineHeight: 20,
    fontWeight: "700",
    color: driverCanvasTheme.text,
    fontFamily: driverCanvasTheme.fontFamily,
  },
  emptyBody: {
    marginTop: 6,
    fontSize: 12.5,
    lineHeight: 18,
    color: driverCanvasTheme.textMuted,
    fontFamily: driverCanvasTheme.fontFamily,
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
