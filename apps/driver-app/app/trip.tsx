import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Image,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { Redirect, useLocalSearchParams, useRouter } from "expo-router";
import * as ImagePicker from "expo-image-picker";
import { ApiClientError } from "@drts/api-client";
import type {
  DriverTaskRecord,
  ForwardedDriverActionOutcome,
  ForwardedDriverActionResponse,
  OwnedOrderRecord,
  PlatformPresenceSummary,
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
  formatTrackingGapNotice,
  subscribeTrackingDiagnostic,
  type TrackingDiagnosticState,
} from "@/lib/driver-tracking-recovery";
import { resetDriverAppToOnboarding } from "@/lib/driver-identity-routing";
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
  readDriverServiceProductCode,
} from "@/lib/operational-labels";
import {
  getTripExperienceState,
  getPrimaryTripAction,
  shouldShowTripCompletionProof,
  type TripExperienceState,
  type TripPrimaryActionKey,
} from "@/lib/trip-workflow";
import {
  driverStrings,
  driverTaskActionLabels,
  driverTripActionSuccessLabels,
} from "@/lib/strings";
import { usePendingCompletionReplay } from "@/lib/use-pending-completion-replay";
import { buildDriverTripNavigationModel } from "@/lib/driver-navigation";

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
  return (
    <Pill theme={driverCanvasTheme} tone="warn" dot>
      {driverStrings.trip.routeLocked}
    </Pill>
  );
}

function isForwardedTask(task: DriverTaskRecord | null): boolean {
  return task?.sourcePlatform != null;
}

const HEARTBEAT_TRACKED_TASK_STATUSES = new Set([
  "accepted",
  "enroute_pickup",
  "arrived_pickup",
  "on_trip",
  "proof_pending",
]);

function formatTripActionSuccessLabel(action: TripPrimaryActionKey): string {
  return driverTripActionSuccessLabels[action];
}

function getErrorMessage(error: unknown): string {
  return formatDriverError(error, "發生未知錯誤。");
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
const PLATFORM_SYNC_PROBLEM_COPY = "平台同步有問題，請聯絡派車台。";

// Fulfillment facts come from the selected task's existing owned-order read.
// These are booking details, not a claim of external program verification.
function getPartnerFulfillmentRows(
  order: OwnedOrderRecord | null,
): { label: string; value: string }[] | null {
  if (!order || order.serviceBucket !== "business_dispatch") return null;
  const copy = driverStrings.trip.fulfillment;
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
  const copy = driverStrings.trip.fulfillment;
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
  return start ? `預計 ${start}` : "時間待同步";
}

function formatDropoffStopTime(order: OwnedOrderRecord | null): string {
  const end = formatShortTime(order?.reservationWindowEnd);
  if (end) {
    return `預計 ${end}`;
  }
  if (order?.etaSnapshot?.etaMinutes != null) {
    return `約 ${order.etaSnapshot.etaMinutes} 分後`;
  }
  return "時間待同步";
}

function getTrackingDescriptor(
  isForwardedTrip: boolean,
  locationTrackingState: LocationTrackingState,
  locationTrackingMessage: string | null,
  recordingActive: boolean,
  taskStatus: string | null | undefined,
) {
  if (isForwardedTrip) {
    return {
      label: "未啟用",
      tone: "neutral" as const,
      detail: "平台訂單不記錄里程。",
    };
  }

  if (recordingActive) {
    return {
      label: "錄製中",
      tone: "danger" as const,
      detail: locationTrackingMessage ?? "里程與時長正在即時更新。",
    };
  }

  if (taskStatus === "completed") {
    return {
      label: "已結束",
      tone: "neutral" as const,
      detail: "追蹤已結束，不再更新里程與時長。",
    };
  }

  if (taskStatus === "cancelled" || taskStatus === "rejected") {
    return {
      label: "已停止",
      tone: "neutral" as const,
      detail: "此任務已結束，追蹤已停止，不再更新里程與時長。",
    };
  }

  if (locationTrackingState === "requesting_permission") {
    return {
      label: "等待授權",
      tone: "warning" as const,
      detail: "定位權限確認後，才會開始記錄實際里程與時長。",
    };
  }

  if (
    locationTrackingState === "permission_denied" ||
    locationTrackingState === "error"
  ) {
    return {
      label: "需處理",
      tone: "warning" as const,
      detail:
        locationTrackingMessage ??
        "定位追蹤暫時不可用，恢復後才能完整寫入行程資料。",
    };
  }

  return {
    label: "待開始",
    tone: "neutral" as const,
    detail: "開始行程後會開始記錄里程與時長。",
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

function applyForwardedActionExperienceState(
  baseState: TripExperienceState | null,
  forwardedActionResult: ForwardedDriverActionResponse | null,
): TripExperienceState | null {
  if (!forwardedActionResult || baseState === "owned_active" || !baseState) {
    return baseState;
  }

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
      return "forwarded_cancelled";
  }

  return baseState;
}

function describeForwardedActionOutcome(
  outcome: ForwardedDriverActionOutcome,
  action: ForwardedDriverActionResponse["action"],
): { title: string; tone: StatusTone } {
  switch (outcome) {
    case "accept_pending":
      return { title: "已送出接單，等待平台確認", tone: "warning" };
    case "confirmed_by_platform":
      return { title: "平台已確認接單", tone: "success" };
    case "completed_synced":
      return { title: "平台已同步此訂單完成", tone: "neutral" };
    case "lost_race":
      return { title: "其他司機已被平台確認", tone: "neutral" };
    case "cancelled_by_platform":
      return { title: "來源平台已取消此訂單", tone: "neutral" };
    case "sync_failed":
      return { title: "平台同步異常，需派車台處理", tone: "danger" };
    case "rejected":
      return {
        title: action === "reject" ? "已婉拒此平台訂單" : "此訂單已不再可接單",
        tone: "neutral",
      };
  }

  return { title: "平台同步結果已更新", tone: "neutral" };
}

function getTripStatusPresentation(
  state: TripExperienceState | null,
  task: DriverTaskRecord | null,
  locationTrackingState: LocationTrackingState,
  locationTrackingMessage: string | null,
): {
  label: string;
  tone: StatusTone;
  detail: string;
} {
  switch (state) {
    case "forwarded_offered":
      return {
        label: "平台訂單可接單",
        tone: "warning",
        detail: "接受後將送交平台確認，可能被其他司機搶走。",
      };
    case "forwarded_pending":
      return {
        label: "等待平台確認",
        tone: "warning",
        detail: "已送出接單，請暫勿開始行程。",
      };
    case "forwarded_confirmed":
      return {
        label: "平台已確認",
        tone: "success",
        detail: "可以繼續這趟行程，請遵守平台規則。",
      };
    case "forwarded_completed":
      return {
        label: "平台已完成",
        tone: "neutral",
        detail: "這筆平台訂單已完成，不需要再操作。",
      };
    case "forwarded_lost":
      return {
        label: "其他司機已接",
        tone: "neutral",
        detail: "這筆平台訂單已結束，不需要再操作。",
      };
    case "forwarded_cancelled":
      return {
        label: "平台取消",
        tone: "neutral",
        detail: "來源平台已取消訂單，請等待下一筆任務。",
      };
    case "sync_failed":
      return {
        label: "同步異常",
        tone: "danger",
        detail: "需派車台處理，請等待指示。",
      };
    case "owned_active":
    default:
      switch (task?.status) {
        case "pending_acceptance":
          return {
            label: "待確認接單",
            tone: "warning",
            detail: "請先確認任務，接著前往上車點。",
          };
        case "accepted":
        case "enroute_pickup":
          return {
            label: "前往上車點",
            tone: "success",
            detail: "請依路線前往乘客或指定接送地點。",
          };
        case "arrived_pickup":
          return {
            label: "已抵達上車點",
            tone: "success",
            detail: "確認乘客上車後即可開始行程。",
          };
        case "on_trip":
          if (locationTrackingState === "active") {
            return {
              label: "行程錄製中",
              tone: "success",
              detail: locationTrackingMessage ?? "里程與時長正在即時更新。",
            };
          }
          return {
            label: "行程進行中",
            tone: "success",
            detail: "定位追蹤啟用後，會持續寫入里程與時長。",
          };
        case "proof_pending":
          return {
            label: "待補完單佐證",
            tone: "warning",
            detail: "完單前需補齊照片、簽收或費用佐證。",
          };
        case "cancelled":
          return {
            label: "任務已取消",
            tone: "neutral",
            detail: "此任務已取消，請勿繼續接送。原訂單與任務紀錄仍可查閱。",
          };
        case "rejected":
          return {
            label: "已婉拒任務",
            tone: "neutral",
            detail: "已送出婉拒，此任務不再需要接送。請等待新的派遣任務。",
          };
        case "completed":
          return {
            label: "行程已完成",
            tone: "neutral",
            detail: "任務已完成，等待同步最新結果。",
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
            detail: "請依行程步驟完成操作與完單佐證。",
          };
      }
  }
}

function getTripLockBody(state: TripExperienceState | null): {
  icon: keyof typeof Ionicons.glyphMap;
  title: string;
  detail: string;
} | null {
  switch (state) {
    case "forwarded_pending":
      return {
        icon: "time-outline",
        title: "正在等待平台確認…",
        detail: "平台回應前，請勿開始行程或手動變更狀態。",
      };
    case "forwarded_completed":
      return {
        icon: "checkmark-done-outline",
        title: "平台訂單已完成",
        detail: "這筆訂單已完成，不需要再操作。",
      };
    case "forwarded_lost":
      return {
        icon: "close-circle-outline",
        title: "未取得此訂單",
        detail: "平台已把訂單交給其他司機，不需要再操作。",
      };
    case "forwarded_cancelled":
      return {
        icon: "ban-outline",
        title: "平台已取消",
        detail: "此訂單不再有效，若資訊異常請聯繫派車台。",
      };
    case "sync_failed":
      return {
        icon: "alert-circle-outline",
        title: "同步異常",
        detail: "派車台正在處理平台同步，請等待進一步指示。",
      };
    default:
      return null;
  }
}

function getIdleBottomActionLabel(state: TripExperienceState | null) {
  switch (state) {
    case "forwarded_pending":
      return "等待平台確認";
    case "forwarded_confirmed":
      return "來源平台已確認";
    case "forwarded_completed":
      return "來源平台已完成";
    case "forwarded_lost":
      return "平台已交給其他司機";
    case "forwarded_cancelled":
      return "來源平台已取消";
    case "sync_failed":
      return "等待派車台處理";
    default:
      return "目前沒有可執行動作";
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
  state: TripExperienceState | null,
): TripAuthorityBannerDescriptor {
  if (!task || !isForwardedTask(task)) {
    if (task && ["cancelled", "rejected", "completed"].includes(task.status)) {
      const completed = task.status === "completed";
      // The header and status card already state the result.
      return {
        title: "車隊派單",
        authorityLabel: null,
        description: completed
          ? "行程已結束，保留原訂單與任務紀錄供查閱。"
          : "此任務已結束，請勿繼續接送。原訂單與任務紀錄保留；後續派車請等候新任務。",
        tone: "info",
        icon: completed ? "checkmark-done-outline" : "close-circle-outline",
      };
    }
    return {
      title: "車隊派單",
      authorityLabel: null,
      description: "請依步驟完成接單、接送與完單。",
      tone: "accent",
      icon: "shield-checkmark",
    };
  }

  switch (state) {
    case "forwarded_offered":
      return {
        title: "來源平台派單",
        authorityLabel: `平台 ${getPlatformDisplayLabel(task.sourcePlatform)}`,
        description:
          "此訂單由來源平台主導。接受後只會送出平台請求，仍可能被其他司機搶先確認。",
        tone: "info",
        icon: "swap-horizontal-outline",
      };
    case "forwarded_pending":
      return {
        title: "等待來源平台確認",
        authorityLabel: `平台 ${getPlatformDisplayLabel(task.sourcePlatform)}`,
        description: "已送出接單要求。平台回覆前，暫時不能操作。",
        tone: "warn",
        icon: "time-outline",
      };
    case "forwarded_confirmed":
      return {
        title: "來源平台已確認",
        authorityLabel: `平台 ${getPlatformDisplayLabel(task.sourcePlatform)}`,
        description: "平台已確認此單，可以繼續行程，請遵守平台規則。",
        tone: "success",
        icon: "checkmark-circle-outline",
      };
    case "forwarded_completed":
      return {
        title: "來源平台已完成",
        authorityLabel: `平台 ${getPlatformDisplayLabel(task.sourcePlatform)}`,
        description: "來源平台已完成此訂單，不需要再操作。",
        tone: "info",
        icon: "checkmark-done-outline",
      };
    case "forwarded_lost":
      return {
        title: "平台已分配給其他司機",
        authorityLabel: `平台 ${getPlatformDisplayLabel(task.sourcePlatform)}`,
        description: "這筆平台訂單已結束，不需要再操作。",
        tone: "warn",
        icon: "close-circle-outline",
      };
    case "forwarded_cancelled":
      return {
        title: "來源平台已取消",
        authorityLabel: `平台 ${getPlatformDisplayLabel(task.sourcePlatform)}`,
        description: "來源平台已取消訂單，請勿繼續接送。",
        tone: "warn",
        icon: "ban-outline",
      };
    case "sync_failed":
      return {
        title: "平台同步異常",
        authorityLabel: `平台 ${getPlatformDisplayLabel(task.sourcePlatform)}`,
        description: "暫時不能操作，請等派車台處理。",
        tone: "danger",
        icon: "alert-circle-outline",
      };
    default:
      return {
        title: "平台訂單",
        authorityLabel: `平台 ${getPlatformDisplayLabel(task.sourcePlatform)}`,
        description: "這是平台派來的訂單，請依平台規則操作。",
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

export default function TripScreen() {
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
  const [error, setError] = useState<string | null>(null);
  const [submittingAction, setSubmittingActionState] = useState<string | null>(
    null,
  );
  const submittingActionRef = useRef(submittingAction);
  function setSubmittingAction(action: string | null) {
    submittingActionRef.current = action;
    setSubmittingActionState(action);
  }
  const waypointActionInFlightRef = useRef<string | null>(null);
  const [ownedRejectionOpen, setOwnedRejectionOpen] = useState(false);
  const [ownedRejectionError, setOwnedRejectionError] = useState<string | null>(
    null,
  );
  const ownedRejectionInFlight = useRef(false);
  const [forwardedActionResult, setForwardedActionResult] =
    useState<ForwardedDriverActionResponse | null>(null);
  const [taskViewDetail, setTaskViewDetail] =
    useState<UnifiedDriverTaskView | null>(null);
  const [platformPresenceSummary, setPlatformPresenceSummary] =
    useState<PlatformPresenceSummary | null>(null);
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
    ? "本行程完單需填齊四項車資與實際總額；未發生的項目請填 0。"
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
  const proofRequirements = getCompletionProofRequirements(completionOrder);
  const proofRequirementsUnavailable = Boolean(
    taskDetail?.orderId && !completionOrder,
  );
  const remainingSlots = MAX_COMPLETION_PROOF_PHOTOS - proofPhotos.length;
  const missingRequiredPhotos = Math.max(
    proofRequirements.minPhotoCount - proofPhotos.length,
    0,
  );
  const isForwardedTrip = isForwardedTask(taskDetail);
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
    forwardedActionResult,
  );
  const basePrimaryTripAction = getPrimaryTripAction(
    taskDetail,
    tripExperienceState,
  );
  const nextWaypointVisit = waypointProgress.next;
  const primaryTripAction =
    basePrimaryTripAction?.action === "complete" && nextWaypointVisit
      ? {
          action: nextWaypointVisit.action,
          label:
            (nextWaypointVisit.action === "arrived"
              ? driverStrings.trip.waypointVisits.arrive
              : driverStrings.trip.waypointVisits.depart) +
            nextWaypointVisit.stop.label,
          title: driverStrings.trip.waypointVisits.title,
          helperText: driverStrings.trip.waypointVisits.hint,
        }
      : basePrimaryTripAction;
  const tripStatusPresentation = getTripStatusPresentation(
    tripExperienceState,
    taskDetail,
    locationTrackingState,
    locationTrackingMessage,
  );
  const tripLockBody = getTripLockBody(tripExperienceState);
  const showCompletionProofCard = shouldShowTripCompletionProof(
    taskDetail,
    tripExperienceState,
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
  const forwardedOutcomeSummary = forwardedActionResult
    ? describeForwardedActionOutcome(
        forwardedActionResult.outcome,
        forwardedActionResult.action,
      )
    : null;
  const forwardedOutcomeTone = forwardedOutcomeSummary
    ? toBannerTone(forwardedOutcomeSummary.tone)
    : null;
  // The source platform's own order number, which drivers can quote to the
  // platform. DRTS mirror/reconciliation IDs are internal and never shown.
  const externalPlatformOrderNo =
    (
      forwardedActionResult?.taskView?.externalOrderId ??
      taskViewDetail?.externalOrderId
    )?.trim() || null;
  const pickupAddress = orderDetail?.pickup.address ?? "待確認上車點";
  const dropoffAddress = orderDetail?.dropoff.address ?? "待確認下車點";
  const pickupTimeLabel = formatPickupStopTime(orderDetail);
  const dropoffTimeLabel = formatDropoffStopTime(orderDetail);
  const platformLabel = getPlatformDisplayLabel(taskDetail?.sourcePlatform);
  const activePresenceRecord =
    taskDetail?.sourcePlatform && platformPresenceSummary
      ? (platformPresenceSummary.presences.find(
          (record) => record.platformCode === taskDetail.sourcePlatform,
        ) ?? null)
      : null;
  const sourcePlatformOffline = activePresenceRecord?.status === "offline";
  const queuedCompletionForActiveTask =
    queuedCompletionTaskId === taskDetail?.taskId;
  const isForwardedOffer = tripExperienceState === "forwarded_offered";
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
  const forwardedAcceptAllowed =
    isForwardedOffer &&
    (taskViewDetail?.allowedActions.includes("accept") ?? true);
  const forwardedRejectAllowed =
    isForwardedOffer &&
    (taskViewDetail?.allowedActions.includes("reject") ?? true);
  const ownedRejectAllowed =
    !isForwardedTrip &&
    taskDetail?.status === "pending_acceptance" &&
    (taskViewDetail?.allowedActions.includes("reject") ?? true);
  const forwardedOfferOfflineBlocked =
    isForwardedOffer && sourcePlatformOffline;
  // These explain a blocked platform offer only. Other trips (including every
  // owned trip) must fall through to their own next-step helper text.
  const disabledForwardedAcceptReason = !isForwardedOffer
    ? null
    : forwardedOfferOfflineBlocked
      ? "平台目前離線，暫時不能接這筆訂單。"
      : !forwardedAcceptAllowed
        ? platformSyncIssue
          ? PLATFORM_SYNC_PROBLEM_COPY
          : "這個平台不能在 App 接單。"
        : null;
  const disabledForwardedRejectReason = !isForwardedOffer
    ? null
    : forwardedOfferOfflineBlocked
      ? "平台目前離線，暫時不能婉拒這筆訂單。"
      : !forwardedRejectAllowed
        ? platformSyncIssue
          ? PLATFORM_SYNC_PROBLEM_COPY
          : "這個平台不能在 App 婉拒。"
        : null;
  const queuedCompletionSavedAt = formatTimestamp(queuedCompletionUpdatedAt);
  const offlineBannerBody = queuedCompletionForActiveTask
    ? `完單資料已存在手機，連線後自動送出。${queuedCompletionSavedAt ? `（${queuedCompletionSavedAt} 存入）` : ""}`
    : sourcePlatformOffline
      ? `${platformLabel} 目前離線，暫時不能接或婉拒這個平台的訂單。請先到平台頁重新上線。`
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
      ? formatTrackingGapNotice(trackingDiagnostic.gap)
      : null;
  const routeMetricDistance = showTripMetrics
    ? formatTripDistance(liveDistanceKm)
    : taskDetail?.actualDistanceKm != null
      ? formatTripDistance(taskDetail.actualDistanceKm)
      : "待同步";
  const routeMetricDuration = showTripMetrics
    ? formatTripDuration(liveDurationSec)
    : orderDetail?.etaSnapshot?.etaMinutes != null
      ? `${orderDetail.etaSnapshot.etaMinutes} 分`
      : isForwardedTrip
        ? "平台決定"
        : "開始行程後更新";
  const routeMetricFare = taskDetail?.fare
    ? formatMoney(taskDetail.fare)
    : orderDetail?.quotedFare
      ? formatMoney(orderDetail.quotedFare)
      : orderDetail?.fixedPrice
        ? "固定車資"
        : "金額待確認";
  const serviceProductLabel = formatDriverServiceProductLabel({
    serviceProductCode: readDriverServiceProductCode(orderDetail),
    serviceBucket: orderDetail?.serviceBucket ?? null,
    businessDispatchSubtype: orderDetail?.businessDispatchSubtype ?? null,
    dispatchSemantics: orderDetail?.dispatchSemantics ?? null,
  });
  const footerNotice =
    (waypointProgress.unavailable && isTripInProgress
      ? driverStrings.trip.waypointVisits.unavailable
      : null) ??
    actualFareError ??
    (completionSubmitBlocker === "proof_requirements_unavailable"
      ? "完單前需先載入訂單佐證需求，請重新整理後再送出。"
      : completionSubmitBlocker === "expense_amount_invalid"
        ? "費用金額格式無效，請輸入有效的正數後再完成行程。"
        : completionSubmitBlocker === "tracking_unavailable"
          ? (locationTrackingMessage ??
            "請先恢復定位追蹤，再完成行程並寫入距離與時長。")
          : proofRequirements.minPhotoCount > 0 && missingRequiredPhotos > 0
            ? `完單前仍需補上 ${missingRequiredPhotos} 張佐證照片。`
            : signoffRequirementMissing
              ? "此行程仍缺少簽收識別資料。"
              : expenseRequirementMissing
                ? "此行程仍缺少完整費用佐證。"
                : disabledForwardedAcceptReason
                  ? disabledForwardedAcceptReason
                  : disabledForwardedRejectReason
                    ? disabledForwardedRejectReason
                    : forwardedOutcomeSummary
                      ? (forwardedActionResult?.driverMessage ??
                        forwardedOutcomeSummary.title)
                      : tripExperienceState === "forwarded_offered"
                        ? tripAuthorityBanner.description
                        : primaryTripAction
                          ? primaryTripAction.helperText
                          : tripStatusPresentation.detail);
  const completeActionDisabled =
    primaryTripAction?.action === "complete"
      ? (waypointProgress.required && !waypointProgress.complete) ||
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
  const bottomPrimaryAction = primaryTripAction
    ? {
        title:
          submittingAction === primaryTripAction.action &&
          primaryTripAction.action === "complete"
            ? "完成中…"
            : primaryTripAction.label,
        onPress: () => void handleAction(primaryTripAction.action),
        loading:
          submittingAction === primaryTripAction.action &&
          primaryTripAction.action !== "complete",
        disabled:
          primaryTripAction.action === "complete"
            ? completeActionDisabled
            : submittingAction !== null || ownedRejectionOpen,
      }
    : tripExperienceState === "forwarded_offered" &&
        forwardedActionResult === null
      ? {
          title: "接受平台訂單",
          onPress: () => void handleForwardedAccept(),
          loading: submittingAction === "forwarded_accept",
          disabled:
            submittingAction !== null ||
            forwardedOfferOfflineBlocked ||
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
        forwardedActionResult === null &&
        forwardedRejectAllowed
      ? {
          title: "婉拒平台訂單",
          onPress: () => void handleForwardedReject(),
          variant: "secondary" as const,
          loading: submittingAction === "forwarded_reject",
          disabled:
            submittingAction !== null ||
            forwardedOfferOfflineBlocked ||
            !forwardedRejectAllowed,
        }
      : undefined;
  const trackingPillTone = toCanvasTone(trackingDescriptor.tone);
  const trackingLabel = isForwardedTrip
    ? "追蹤 · 未啟用"
    : recordingActive
      ? "追蹤 · 開啟"
      : `追蹤 · ${trackingDescriptor.label}`;
  const proofSummaryItems = [
    {
      label: "照片需求",
      // The minimum comes from the order; until it loads it is unknown.
      value: proofRequirementsUnavailable
        ? "待載入"
        : proofRequirements.minPhotoCount > 0
          ? `${proofPhotos.length}/${proofRequirements.minPhotoCount} 張`
          : "免附",
      mono:
        !proofRequirementsUnavailable && proofRequirements.minPhotoCount > 0,
    },
    {
      label: "簽收識別",
      value: proofRequirements.signoffRequired ? "需要" : "免附",
    },
    {
      label: "費用佐證",
      value: proofRequirements.expenseProofRequired ? "需要" : "免附",
    },
    {
      label: "送出狀態",
      value:
        completionSubmitBlocker || actualFareError ? "仍有缺口" : "可完成行程",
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

  async function routeToOnboardingAfterSessionFailure() {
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
        if (!cancelled) setError(getErrorMessage(identityError));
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
    return () => {
      tripMountedRef.current = false;
      tripLoadGenerationRef.current += 1;
      tripLoadPendingRef.current = false;
      clearTripRefreshTimer();
    };
  }, []);

  useEffect(() => {
    const unregister = registerProtectedCacheClearHandler(() => {
      tripLoadGenerationRef.current += 1;
      tripLoadPendingRef.current = false;
      clearTripRefreshTimer();
      setTaskDetail(null);
      setTaskViewDetail(null);
      setOrderDetail(null);
      setPlatformPresenceSummary(null);
    });
    return () => unregister();
  }, []);

  async function loadTrip(showSpinner: boolean, background = false) {
    if (
      !tripMountedRef.current ||
      selectedTaskIdRef.current !== selectedTaskId ||
      (background &&
        (tripLoadPendingRef.current ||
          submittingActionRef.current !== null ||
          waypointActionInFlightRef.current ||
          ownedRejectionInFlight.current))
    )
      return;
    const generation = ++tripLoadGenerationRef.current;
    const driverId = isDriverIdentityProvisioned() ? getDriverId() : null;
    const isCurrentRequest = () =>
      tripMountedRef.current &&
      tripLoadGenerationRef.current === generation &&
      selectedTaskIdRef.current === selectedTaskId;
    const isCurrentSelection = () =>
      isCurrentRequest() &&
      isDriverIdentityProvisioned() &&
      getDriverId() === driverId &&
      (!background ||
        (submittingActionRef.current === null &&
          !waypointActionInFlightRef.current &&
          !ownedRejectionInFlight.current));
    if (!isDriverIdentityProvisioned()) {
      tripLoadPendingRef.current = false;
      setTaskDetail(null);
      setTaskViewDetail(null);
      setOrderDetail(null);
      setPlatformPresenceSummary(null);
      if (showSpinner) setLoading(false);
      return;
    }
    tripLoadPendingRef.current = true;
    if (showSpinner) setLoading(true);
    const client = getDriverClient();
    try {
      if (!background) setError(null);
      const tasks = await client.listDriverTasks();
      if (!isCurrentSelection()) return;
      const firstTask = selectedTaskId
        ? (tasks.find((task) => task.taskId === selectedTaskId) ?? null)
        : (tasks[0] ?? null);
      if (selectedTaskId && !firstTask) {
        throw new Error("找不到所選任務，請返回任務清單重新整理。");
      }
      const [pendingCompletion, unifiedTasks, presenceSummary] =
        await Promise.all([
          getPendingDriverTaskCompletion(),
          client.listUnifiedDriverTasks().catch(() => null),
          firstTask?.driverId
            ? client
                .getPlatformPresence({ driverId: firstTask.driverId })
                .catch(() => null)
            : Promise.resolve(null),
        ]);
      if (!isCurrentSelection()) return;
      const commitTask = () => {
        setTaskDetail(firstTask);
        setForwardedActionResult(null);
        setQueuedCompletionTaskId(pendingCompletion?.taskId ?? null);
        setQueuedCompletionUpdatedAt(pendingCompletion?.updatedAt ?? null);
        setPlatformPresenceSummary(presenceSummary);
        setTaskViewDetail(
          unifiedTasks?.find((task) => task.taskId === firstTask?.taskId) ??
            null,
        );
      };
      if (!firstTask?.orderId) {
        commitTask();
        setOrderDetail(null);
        setError(null);
        return;
      }
      const forwarded = isForwardedTask(firstTask);
      const previousTask = taskDetailRef.current;
      const previousOrder = orderDetailRef.current;
      const hasPreviousPair =
        previousTask?.taskId === firstTask.taskId &&
        previousTask.orderId === firstTask.orderId &&
        previousOrder?.orderId === firstTask.orderId;
      const previousRevision = hasPreviousPair
        ? previousTask.routeRevision
        : undefined;
      const clearTripPair = () => {
        setTaskDetail(null);
        setTaskViewDetail(null);
        setPlatformPresenceSummary(null);
        setOrderDetail(null);
      };
      const waitForTripPair = () => {
        if (!hasPreviousPair) clearTripPair();
        setError("行程資料暫時無法更新，請稍後重新整理。");
      };
      try {
        const order = forwarded
          ? await client.getOrder(firstTask.orderId)
          : await client.getDriverTaskOrder(firstTask.taskId);
        if (!isCurrentSelection()) return;
        if (
          !forwarded &&
          !acceptsOwnedTripRoutePair(firstTask, order, previousRevision)
        ) {
          waitForTripPair();
          return;
        }
        commitTask();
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
              ? "行程資料暫時無法更新，請稍後重新整理。"
              : getErrorMessage(orderError),
          );
          return;
        }
        if (
          !forwarded &&
          (hasTripRouteVersion(firstTask) || previousRevision !== undefined)
        ) {
          if (isTemporaryTripRefreshError(orderError)) {
            waitForTripPair();
          } else {
            clearTripPair();
            setError(getErrorMessage(orderError));
          }
          return;
        }
        commitTask();
        setOrderDetail((current) =>
          temporaryFailure && current?.orderId === firstTask.orderId
            ? current
            : null,
        );
        if (temporaryFailure) {
          setError("行程資料暫時無法更新，請稍後重新整理。");
        }
      }
    } catch (loadError) {
      if (!isCurrentSelection()) return;
      setError(getErrorMessage(loadError));
      if (!background || !isTemporaryTripRefreshError(loadError)) {
        setTaskDetail(null);
        setTaskViewDetail(null);
        setPlatformPresenceSummary(null);
        setOrderDetail(null);
      }
    } finally {
      if (isCurrentRequest()) {
        tripLoadPendingRef.current = false;
        setLoading(false);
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
      if (waypointActionInFlightRef.current || ownedRejectionInFlight.current)
        return;
      void loadTrip(false, true);
    }, 15_000);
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

  useEffect(() => {
    resetCompletionDraft();
    setForwardedActionResult(null);
    setSubmittingAction(null);
  }, [taskDetail?.taskId]);

  useEffect(() => {
    setOwnedRejectionOpen(false);
    setOwnedRejectionError(null);
  }, [taskDetail?.taskId, taskDetail?.status]);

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
    if (!shouldTrackTripHeartbeat) {
      lastTrackedCoordinateRef.current = null;
      setDriverMapLocation(null);
      setLocationTrackingState("idle");
      setLocationTrackingMessage(null);
      void stopDriverLocationHeartbeat();
      return;
    }

    let cancelled = false;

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
    shouldTrackTripHeartbeat,
    taskDetail?.driverId,
    taskDetail?.status,
    taskDetail?.taskId,
    taskDetail?.vehicleId,
    trackingRetryKey,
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

  usePendingCompletionReplay({
    activeTaskId: taskDetail?.taskId ?? null,
    submittingAction,
    setSubmittingAction,
    getPendingCompletion: getPendingDriverTaskCompletion,
    replayPendingCompletion: replayPendingDriverTaskCompletion,
    getIdentityIssue: getDriverIdentityIssue,
    onReplayCompleted: async (replayedTask) => {
      if (replayedTask.status === "completed") {
        await stopDriverLocationHeartbeat();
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
    onReplayError: (error) => {
      setError(getErrorMessage(error));
    },
  });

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
      "需要權限",
      source === "camera"
        ? "需要相機權限才能拍攝行程佐證照片。"
        : "需要相簿權限才能附加行程佐證照片。",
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
        "已達照片上限",
        `最多只能附加 ${MAX_COMPLETION_PROOF_PHOTOS} 張佐證照片。`,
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
      Alert.alert("部分照片已略過", rejected.join("\n"));
    }
  }

  function removeProofPhoto(index: number) {
    setProofPhotos((current) =>
      current.filter((_, currentIndex) => currentIndex !== index),
    );
  }

  async function handleAction(action: TripPrimaryActionKey) {
    if (
      !taskDetail?.taskId ||
      submittingAction !== null ||
      waypointActionInFlightRef.current === taskDetail.taskId
    ) {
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
    const isCurrentTask = () =>
      tripMountedRef.current &&
      selectedTaskIdRef.current === selectedTaskId &&
      taskDetailRef.current?.taskId === actionTaskId;

    if (!isCurrentTask()) return;

    try {
      waypointActionInFlightRef.current = actionTaskId;
      setSubmittingAction(action);

      switch (action) {
        case "accept":
          await client.acceptTask(taskDetail.taskId, { acceptedAt: now });
          break;
        case "depart":
          await client.departTask(taskDetail.taskId, {
            departedAt: now,
            ...(waypointVisit
              ? { waypointSequence: waypointVisit.sequence }
              : {}),
          });
          break;
        case "arrived":
          await client.arrivedPickupTask(taskDetail.taskId, {
            arrivedAt: now,
            ...(waypointVisit
              ? { waypointSequence: waypointVisit.sequence }
              : {}),
          });
          break;
        case "start":
          await client.startTask(taskDetail.taskId, { startedAt: now });
          break;
        case "complete":
          if (completionSubmitBlocker === "proof_requirements_unavailable") {
            Alert.alert(
              "行程資料暫時無法使用",
              "目前無法載入行程佐證需求，請先重新整理行程，再完成任務。",
            );
            return;
          }

          if (completionSubmitBlocker === "expense_amount_invalid") {
            Alert.alert(
              "費用金額無效",
              "請先輸入有效的正數費用金額，再完成此行程。",
            );
            return;
          }

          if (completionSubmitBlocker === "tracking_unavailable") {
            Alert.alert(
              "暫時無法記錄里程",
              locationTrackingMessage ??
                (locationTrackingState === "requesting_permission"
                  ? "定位追蹤仍在啟動中，請稍候再試。"
                  : "請先啟用定位追蹤，再完成行程，才能記錄距離與時長。"),
            );
            return;
          }

          if (actualFareInput.issue) {
            Alert.alert(
              driverStrings.trip.actualFare.invalidTitle,
              actualFareError ?? "",
            );
            return;
          }

          await submitDriverTaskCompletion(taskDetail.taskId, {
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
                    normalizeCompletionProofText(signoffReference) ?? undefined,
                  expenseItems: expenseItem ? [expenseItem] : undefined,
                }
              : undefined,
          });
          break;
        default:
          return;
      }

      if (!isCurrentTask()) return;

      if (action === "complete") {
        await stopDriverLocationHeartbeat();
        if (!isCurrentTask()) return;
        clearDurationTicker();
        setLocationTrackingState("idle");
        setLocationTrackingMessage(null);
        resetCompletionDraft();
        setDriverMapLocation(null);
        lastTrackedCoordinateRef.current = null;
      }

      Alert.alert(
        "成功",
        `已完成操作：${waypointVisit ? primaryTripAction?.label : formatTripActionSuccessLabel(action)}`,
      );
      await loadTrip(false);
    } catch (actionError) {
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
            formatDriverError(reloadError, "重新載入行程失敗"),
          );
        }
      }

      if (!isCurrentTask()) return;
      Alert.alert("錯誤", actionErrorMessage);
    } finally {
      if (waypointActionInFlightRef.current === actionTaskId)
        waypointActionInFlightRef.current = null;
      if (isCurrentTask()) setSubmittingAction(null);
    }
  }

  async function handleOwnedReject(reasonNote?: string) {
    if (
      !taskDetail?.taskId ||
      !ownedRejectAllowed ||
      submittingAction !== null ||
      ownedRejectionInFlight.current
    ) {
      return;
    }
    ownedRejectionInFlight.current = true;
    setSubmittingAction("owned_reject");
    setOwnedRejectionError(null);
    try {
      await getDriverClient().rejectTask(taskDetail.taskId, {
        reasonCode: "driver_rejected",
        ...(reasonNote ? { reasonNote } : {}),
      });
      setOwnedRejectionOpen(false);
      await loadTrip(false);
      Alert.alert("婉拒已送出", "任務結果已儲存，可由調度重新派遣。");
    } catch (actionError) {
      if (getDriverIdentityIssue()) {
        await routeToOnboardingAfterSessionFailure();
        return;
      }
      setOwnedRejectionError(getErrorMessage(actionError));
      await loadTrip(false);
    } finally {
      ownedRejectionInFlight.current = false;
      setSubmittingAction(null);
    }
  }

  async function handleForwardedAccept() {
    if (
      !taskDetail?.taskId ||
      forwardedOfferOfflineBlocked ||
      !forwardedAcceptAllowed
    ) {
      return;
    }

    try {
      setSubmittingAction("forwarded_accept");
      const result = await acceptForwardedDriverOffer(taskDetail.taskId);
      setForwardedActionResult(result);
      const summary = describeForwardedActionOutcome(result.outcome, "accept");
      Alert.alert(summary.title, result.driverMessage);
      await loadTrip(false);
    } catch (acceptError) {
      if (getDriverIdentityIssue()) {
        await routeToOnboardingAfterSessionFailure();
        return;
      }

      Alert.alert("錯誤", getErrorMessage(acceptError));
    } finally {
      setSubmittingAction(null);
    }
  }

  async function handleForwardedReject() {
    if (
      !taskDetail?.taskId ||
      forwardedOfferOfflineBlocked ||
      !forwardedRejectAllowed
    ) {
      return;
    }

    try {
      setSubmittingAction("forwarded_reject");
      const result = await rejectForwardedDriverOffer(
        taskDetail.taskId,
        "driver_declined_forwarded_offer",
      );
      setForwardedActionResult(result);
      const summary = describeForwardedActionOutcome(result.outcome, "reject");
      Alert.alert(summary.title, result.driverMessage);
      await loadTrip(false);
    } catch (rejectError) {
      if (getDriverIdentityIssue()) {
        await routeToOnboardingAfterSessionFailure();
        return;
      }

      Alert.alert("錯誤", getErrorMessage(rejectError));
    } finally {
      setSubmittingAction(null);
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
        <PageHeader title="進行中行程" subtitle="載入目前任務與路線狀態" />
        <Card theme={driverCanvasTheme}>
          <View style={styles.loadingState}>
            <ActivityIndicator size="large" color={driverCanvasTheme.accent} />
            <Text style={styles.loadingLabel}>載入行程中…</Text>
          </View>
        </Card>
      </Shell>
    );
  }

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
      <OwnedTaskRejectionDialog
        taskId={taskDetail?.taskId ?? null}
        visible={ownedRejectionOpen && ownedRejectAllowed}
        busy={submittingAction === "owned_reject"}
        error={ownedRejectionError}
        onCancel={() => setOwnedRejectionOpen(false)}
        onConfirm={(reasonNote) => void handleOwnedReject(reasonNote)}
      />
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
              onPress={() => void loadTrip(true)}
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
                Alert.alert(
                  "SOS 保護入口",
                  "進入後仍需長按 2 秒才會送出 SOS。請只在緊急情況下開啟。",
                  [
                    { text: "取消", style: "cancel" },
                    {
                      text: "前往 SOS",
                      style: "destructive",
                      onPress: () => router.push("/sos"),
                    },
                  ],
                )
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

      {error ? (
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
          title="資料同步異常"
          body={error}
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
            queuedCompletionForActiveTask ? "完單資料待送出" : "平台目前離線"
          }
          body={offlineBannerBody}
        />
      ) : null}

      {taskDetail ? (
        <>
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
                {(taskDetail.serviceSelection ?? orderDetail?.serviceSelection)
                  ?.accessible ? (
                  <Pill theme={driverCanvasTheme} tone="info">
                    輪椅需求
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
              title={PLATFORM_SYNC_PROBLEM_COPY}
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
                  label="上車點"
                  address={pickupAddress}
                  time={pickupTimeLabel}
                  tone="pickup"
                />
                <RouteStop
                  label="下車點"
                  address={dropoffAddress}
                  time={dropoffTimeLabel}
                  tone="dropoff"
                  last
                />
              </View>

              <View style={styles.routeMetricRow}>
                <RouteMetricChip label="距離" value={routeMetricDistance} />
                <RouteMetricChip label="時長" value={routeMetricDuration} />
                <RouteMetricChip label="車資" value={routeMetricFare} mono />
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
                {isForwardedTrip ? `平台 ${platformLabel}` : "車隊派單"}
              </Pill>
              <Pill theme={driverCanvasTheme} tone="neutral">
                {serviceProductLabel}
              </Pill>
              {isForwardedTrip ? <RouteLockedBadge /> : null}
              {recordingActive ? (
                <Pill theme={driverCanvasTheme} tone="danger" dot>
                  錄製中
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
                  label="重試追蹤"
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
                    {forwardedActionResult?.driverMessage}
                  </Text>
                  {externalPlatformOrderNo ? (
                    <Text selectable style={styles.bannerMetaText}>
                      平台訂單編號：{externalPlatformOrderNo}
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
              subtitle="照片、簽收與費用佐證"
            >
              {proofRequirementsUnavailable ? (
                <Banner
                  theme={driverCanvasTheme}
                  tone="danger"
                  title="需先載入訂單詳情"
                  body="確認完單所需資料前，請先重新整理行程。"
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
                  title={`至少需要 ${proofRequirements.minPhotoCount} 張照片`}
                  body={
                    missingRequiredPhotos > 0
                      ? `完成前仍需補上 ${missingRequiredPhotos} 張佐證照片。`
                      : "已達照片需求。"
                  }
                />
              ) : null}

              {proofRequirements.signoffRequired ? (
                <View style={styles.fieldStack}>
                  <Field
                    theme={driverCanvasTheme}
                    label="簽收識別"
                    hint="乘客簽收或簽收單號"
                    required
                  >
                    <Input
                      theme={driverCanvasTheme}
                      value={signoffReference}
                      onChangeText={setSignoffReference}
                      editable={submittingAction === null}
                      ph="乘客簽收或簽收單號"
                      mono
                      autoCapitalize="characters"
                      autoCorrect={false}
                    />
                  </Field>
                  <Text style={styles.fieldFeedbackText}>
                    {signoffRequirementMissing
                      ? "尚未填寫簽收識別資料。"
                      : "簽收需求已完成。"}
                  </Text>
                </View>
              ) : null}

              {proofRequirements.expenseProofRequired ? (
                <View style={styles.fieldStack}>
                  <Field
                    theme={driverCanvasTheme}
                    label="費用類型"
                    hint="例如過路費或停車費"
                    required
                  >
                    <Input
                      theme={driverCanvasTheme}
                      value={expenseType}
                      onChangeText={setExpenseType}
                      editable={submittingAction === null}
                      ph="例如過路費或停車費"
                      autoCapitalize="none"
                      autoCorrect={false}
                    />
                  </Field>
                  <Field
                    theme={driverCanvasTheme}
                    label="金額"
                    hint="例如 40 或 40.50"
                    required
                  >
                    <Input
                      theme={driverCanvasTheme}
                      value={expenseAmount}
                      onChangeText={setExpenseAmount}
                      editable={submittingAction === null}
                      ph="例如 40 或 40.50"
                      mono
                      autoCapitalize="none"
                      autoCorrect={false}
                    />
                  </Field>
                  <Field
                    theme={driverCanvasTheme}
                    label="單據識別"
                    hint="單據或附件識別"
                    required
                  >
                    <Input
                      theme={driverCanvasTheme}
                      value={expenseAttachmentRef}
                      onChangeText={setExpenseAttachmentRef}
                      editable={submittingAction === null}
                      ph="單據或附件識別"
                      mono
                      autoCapitalize="characters"
                      autoCorrect={false}
                    />
                  </Field>
                  <Text style={styles.fieldFeedbackText}>
                    {expenseAmountInvalid
                      ? "請輸入有效的正數金額。"
                      : expenseRequirementMissing
                        ? "費用佐證資料尚未填完整。"
                        : expenseAttachmentId
                          ? `費用佐證已完成：${expenseAttachmentId}`
                          : "費用佐證已完成。"}
                  </Text>
                </View>
              ) : null}

              <View style={styles.inlineActionRow}>
                <ActionButton
                  label="拍照上傳"
                  onPress={() => void pickProofPhotos("camera")}
                  disabled={
                    submittingAction !== null ||
                    remainingSlots <= 0 ||
                    proofRequirementsUnavailable
                  }
                  variant="secondary"
                />
                <ActionButton
                  label="從相簿選取"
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
                        label="移除"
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
                  <Text style={styles.emptyPhotoTitle}>尚未選取佐證照片</Text>
                  <Text style={styles.emptyPhotoBody}>
                    可從相機或相簿新增完單照片。
                  </Text>
                </View>
              )}
            </Card>
          ) : null}
        </>
      ) : (
        <Card theme={driverCanvasTheme} padding={18}>
          <Text style={styles.emptyTitle}>目前沒有進行中的行程</Text>
          <Text style={styles.emptyBody}>接了任務後，行程會顯示在這裡。</Text>
          <View style={styles.inlineActionRow}>
            {/* Refresh already sits in the header; offer the next step instead. */}
            <ActionButton
              label="查看任務"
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
});
