import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  AppState,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useRouter } from "expo-router";
import * as Location from "expo-location";
import type { PlatformPresenceSummary, ShiftRecord } from "@drts/contracts";
import {
  assessPlatformHealth,
  getPlatformHealthSeverity,
} from "@/components/platform-status-card";
import type { HeartbeatSyncResult } from "@/lib/driver-location-heartbeat";
import {
  formatDriverError,
  getDriverClient,
  getDriverId,
  isDriverIdentityProvisioned,
  registerProtectedCacheClearHandler,
} from "@/lib/api-client";
import {
  findActiveDriverShift,
  getDriverAvailabilityStateEpoch,
  readActiveDriverHeartbeatSnapshotSync,
  reconcileDriverTracking,
  type DriverTrackingTaskLike,
} from "@/lib/driver-availability-tracking";
import {
  evaluateDriverOnlineGateNow,
  openDriverPermissionSettings,
  type DriverOnlineGateReason,
  type DriverOnlineGateResult,
} from "@/lib/driver-online-gate";
import {
  ActionButton,
  AppScreen,
  BottomActionBar,
  EmptyState,
  ErrorBanner,
  FormField,
  IconButton,
  PageHeader,
  StatusChip,
  Tokens,
} from "@/components/ui";
import { getDriverPlatformName } from "@/lib/platform-display-name";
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

const ODOMETER_PATTERN = /^\d+$/;
const TAIPEI_TIME_ZONE = "Asia/Taipei";

function getOdometerValidationMessage(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  if (!ODOMETER_PATTERN.test(trimmed)) {
    return driverMessage("m0768");
  }

  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    return driverMessage("m0770");
  }

  return null;
}

function formatShiftDateTime(value: string) {
  return formatDriverDate(value, {
    timeZone: TAIPEI_TIME_ZONE,
  });
}

function formatCompactDateTime(value: string | null) {
  if (!value) {
    return driverMessage("m0881");
  }

  return formatDriverDate(value, {
    timeZone: TAIPEI_TIME_ZONE,
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatClockLabel(value: string) {
  return new Date(value).toLocaleTimeString(getDriverLocaleTag(), {
    timeZone: TAIPEI_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatOdometer(value: number) {
  return `${value.toLocaleString(getDriverLocaleTag())} km`;
}

function getErrorMessage(error: unknown, fallback: string): string {
  return formatDriverError(error, fallback);
}

function getElapsedMinutes(shift: ShiftRecord, now: number) {
  if (shift.totalHours != null) {
    return Math.max(0, Math.round(shift.totalHours * 60));
  }

  const start = new Date(shift.clockedInAt).getTime();
  const end = shift.clockedOutAt ? new Date(shift.clockedOutAt).getTime() : now;

  return Math.max(0, Math.floor((end - start) / 60000));
}

function formatElapsedDuration(shift: ShiftRecord, now: number) {
  const totalMinutes = getElapsedMinutes(shift, now);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;

  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

function formatElapsedSentence(shift: ShiftRecord, now: number) {
  const totalMinutes = getElapsedMinutes(shift, now);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  const parts = [];

  if (hours > 0) {
    parts.push(driverMessage("m0019", [hours]));
  }
  parts.push(driverMessage("m0023", [minutes]));

  return parts.join(" ");
}

function getReadinessText(assessment: ReturnType<typeof assessPlatformHealth>) {
  if (assessment.canReceiveOrders) {
    return assessment.readinessLabel;
  }
  const degradedLabel = driverMessage("m0372");
  const downLabel = driverMessage("m0371");
  const blockers = (assessment.blockers ?? []).map((blocker) => {
    if (blocker === degradedLabel) return driverMessage("m1783");
    if (blocker === downLabel) return driverMessage("m1784");
    return blocker;
  });
  return driverMessage("m0515", [blockers.join(driverMessage("m1739"))]);
}

function getConnectionLabel(status: string | undefined) {
  switch (status) {
    case "healthy":
      return driverMessage("m1245");
    case "degraded":
      return driverMessage("m1783");
    case "down":
      return driverMessage("m1784");
    default:
      return driverMessage("m0851");
  }
}

function getAvailabilityVariant(
  assessment: ReturnType<typeof assessPlatformHealth>,
): "success" | "warning" | "danger" | "default" {
  switch (assessment.statusTone) {
    case "healthy":
      return "success";
    case "warning":
      return "warning";
    case "danger":
      return "danger";
    default:
      return "default";
  }
}

function HeroField({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.heroField}>
      <Text style={styles.heroFieldLabel}>{label}</Text>
      <Text style={styles.heroFieldValue}>{value}</Text>
    </View>
  );
}

function SectionCard({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
}) {
  return (
    <View style={styles.sectionCard}>
      <View style={styles.sectionHeader}>
        <Text style={styles.sectionTitle}>{title}</Text>
        {subtitle ? (
          <Text style={styles.sectionSubtitle}>{subtitle}</Text>
        ) : null}
      </View>
      {children}
    </View>
  );
}

type DeviceLocationCaptureResult =
  | { status: "captured"; text: string }
  | { status: "denied" }
  | { status: "unavailable" };

function formatDeviceLocationText(latitude: number, longitude: number): string {
  return `${latitude.toFixed(6)}, ${longitude.toFixed(6)}`;
}

// Clock-in/out location (MOB-APP: DRIVER-SHIFT-GPS-LOCATION-20261209): reuses
// the same foreground-permission flow as driver-online-gate/driver-location-
// heartbeat instead of asking the driver to type the location by hand. A
// denied or unavailable reading falls back to the existing free-text field.
async function captureDeviceLocationText(): Promise<DeviceLocationCaptureResult> {
  try {
    const existing = await Location.getForegroundPermissionsAsync();
    const granted = existing.granted
      ? true
      : (await Location.requestForegroundPermissionsAsync()).granted;
    if (!granted) {
      return { status: "denied" };
    }

    const position = await Location.getCurrentPositionAsync({
      accuracy: Location.Accuracy.Balanced,
    });
    return {
      status: "captured",
      text: formatDeviceLocationText(
        position.coords.latitude,
        position.coords.longitude,
      ),
    };
  } catch {
    return { status: "unavailable" };
  }
}

export default function ShiftScreen() {
  useDriverLocale();
  const { driverStrings } = useDriverStringResources();
  const router = useRouter();
  const isProvisioned = isDriverIdentityProvisioned();

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [activeShift, setActiveShift] = useState<ShiftRecord | null>(null);
  const [vehicleId, setVehicleId] = useState("");
  const [location, setLocation] = useState("");
  const [locationCapturePending, setLocationCapturePending] = useState(true);
  const [locationPermissionDenied, setLocationPermissionDenied] =
    useState(false);
  // Tracks whether the driver has typed over the device-captured location, so
  // a later capture (e.g. the app returning to the foreground) never clobbers
  // a manual edit. A ref, not state, so the AppState listener (registered
  // once) always reads the latest value.
  const locationIsManualRef = useRef(false);
  const shiftMountedRef = useRef(true);
  const shiftTrackingRetryTimerRef = useRef<ReturnType<
    typeof setTimeout
  > | null>(null);
  const [odometer, setOdometer] = useState("");
  const [shiftEnabled, setShiftEnabled] = useState<boolean | null>(null);
  const [screenError, setScreenError] = useState<
    string | (() => string) | null
  >(null);
  const [submissionError, setSubmissionError] = useState<
    string | (() => string) | null
  >(null);
  const [presenceSummary, setPresenceSummary] =
    useState<PlatformPresenceSummary | null>(null);
  const [presenceError, setPresenceError] = useState<
    string | (() => string) | null
  >(null);
  const [now, setNow] = useState(() => Date.now());
  const [gate, setGate] = useState<DriverOnlineGateResult | null>(null);

  const odometerError = getOdometerValidationMessage(odometer);
  const hasValidationError = Boolean(odometerError);
  const gateBlocked = gate?.canGoOnline === false;

  useEffect(() => {
    if (!activeShift) {
      return;
    }

    const timer = setInterval(() => {
      setNow(Date.now());
    }, 60_000);

    return () => clearInterval(timer);
  }, [activeShift]);

  useEffect(() => {
    if (!isProvisioned) {
      setLoading(false);
      return;
    }

    const client = getDriverClient();

    client
      .isFeatureEnabled("driver-app.shift")
      .then((enabled) => {
        setShiftEnabled(enabled);
        if (enabled) {
          void loadShifts();
        } else {
          setLoading(false);
        }
      })
      .catch(() => {
        void loadShifts();
      });
  }, [isProvisioned]);

  // Pre-online permission gate (MOB-APP-003 / SD §6.4 + SA §6.3): keep the gate
  // snapshot fresh on mount and whenever the app returns to the foreground, so a
  // driver who toggles location permission in OS settings sees the update.
  const refreshGate = async () => {
    try {
      setGate(await evaluateDriverOnlineGateNow());
    } catch {
      setGate(null);
    }
  };

  useEffect(() => {
    void refreshGate();

    const subscription = AppState.addEventListener("change", (nextState) => {
      if (nextState === "active") {
        void refreshGate();
      }
    });

    return () => subscription.remove();
  }, []);

  const hasActiveShift = Boolean(activeShift);
  const canCaptureLocation =
    isProvisioned && shiftEnabled === true && !loading && !screenError;
  const waitingForLocation =
    canCaptureLocation && locationCapturePending && !location.trim();

  // Capture for the displayed punch, and retry if the driver returns from OS
  // settings. A reading can finish after the driver types or changes punches.
  useEffect(() => {
    if (!canCaptureLocation) {
      return;
    }

    let currentPunch = true;
    let capturePending = false;
    locationIsManualRef.current = false;
    setLocationPermissionDenied(false);

    const captureLocation = async () => {
      if (capturePending || locationIsManualRef.current) {
        return;
      }
      capturePending = true;
      setLocationCapturePending(true);
      const result = await captureDeviceLocationText();
      capturePending = false;
      if (!currentPunch) {
        return;
      }
      setLocationCapturePending(false);
      if (locationIsManualRef.current) {
        return;
      }
      if (result.status === "captured") {
        setLocationPermissionDenied(false);
        setLocation(result.text);
      } else if (result.status === "denied") {
        setLocationPermissionDenied(true);
      }
    };

    void captureLocation();
    const subscription = AppState.addEventListener("change", (nextState) => {
      if (nextState === "active") {
        void captureLocation();
      }
    });

    return () => {
      currentPunch = false;
      subscription.remove();
    };
  }, [canCaptureLocation, hasActiveShift]);

  const handleGateResolution = async (reason: DriverOnlineGateReason) => {
    if (reason.resolution === "onboarding") {
      router.push("/onboarding");
      return;
    }

    try {
      await openDriverPermissionSettings();
    } catch {
      Alert.alert(driverMessage("m1299"), driverMessage("m1561"));
    }
  };

  const clearShiftTrackingRetry = () => {
    if (shiftTrackingRetryTimerRef.current) {
      clearTimeout(shiftTrackingRetryTimerRef.current);
      shiftTrackingRetryTimerRef.current = null;
    }
  };

  const resolveShiftListTasks = (
    client: ReturnType<typeof getDriverClient>,
  ): (() => Promise<readonly DriverTrackingTaskLike[]>) | undefined => {
    const clientWithTasks = client as typeof client & {
      listDriverTasks?: () => Promise<readonly DriverTrackingTaskLike[]>;
    };
    return typeof clientWithTasks.listDriverTasks === "function"
      ? () => clientWithTasks.listDriverTasks!()
      : undefined;
  };

  const scheduleShiftTrackingRetry = (
    knownShift: ShiftRecord | null,
    expectedAvailabilityEpoch: number,
  ) => {
    clearShiftTrackingRetry();
    if (!shiftMountedRef.current || !isDriverIdentityProvisioned()) {
      return;
    }
    shiftTrackingRetryTimerRef.current = setTimeout(() => {
      shiftTrackingRetryTimerRef.current = null;
      if (
        !shiftMountedRef.current ||
        !isDriverIdentityProvisioned() ||
        getDriverAvailabilityStateEpoch() !== expectedAvailabilityEpoch
      ) {
        return;
      }
      const client = getDriverClient();
      void reconcileDriverTracking({
        trigger: "shift_refresh",
        requestPermissions: false,
        knownShift,
        listTasks: resolveShiftListTasks(client),
        expectedAvailabilityEpoch,
        isProvisioned: isDriverIdentityProvisioned,
        bestEffort: true,
      }).then((retryResult) => {
        if (
          retryResult.shouldRetry &&
          shiftMountedRef.current &&
          getDriverAvailabilityStateEpoch() === expectedAvailabilityEpoch
        ) {
          scheduleShiftTrackingRetry(knownShift, expectedAvailabilityEpoch);
        }
      });
    }, 3_000);
  };

  useEffect(() => {
    shiftMountedRef.current = true;
    const unregister = registerProtectedCacheClearHandler(() => {
      clearShiftTrackingRetry();
      setActiveShift(null);
      setPresenceSummary(null);
      setPresenceError(null);
    });
    return () => {
      shiftMountedRef.current = false;
      clearShiftTrackingRetry();
      unregister();
    };
  }, []);

  const loadShifts = async ({ manual = false }: { manual?: boolean } = {}) => {
    if (!isDriverIdentityProvisioned()) {
      setActiveShift(null);
      setPresenceSummary(null);
      setLoading(false);
      setRefreshing(false);
      return;
    }

    if (manual) {
      setRefreshing(true);
    }

    const client = getDriverClient();
    const driverId = getDriverId();
    const snapshotBeforeLoad = readActiveDriverHeartbeatSnapshotSync();
    try {
      const [shifts, platformPresenceResult] = await Promise.all([
        client.listShifts(driverId),
        client
          .getPlatformPresence()
          .then((summary) => ({
            summary,
            error: null as string | (() => string) | null,
          }))
          .catch((error: unknown) => ({
            summary: null,
            error: () => getErrorMessage(error, driverMessage("m0326")),
          })),
      ]);
      if (!isDriverIdentityProvisioned()) {
        return;
      }
      const active = findActiveDriverShift(shifts);
      setActiveShift(active);
      void reconcileDriverTracking({
        trigger: "shift_refresh",
        knownShift: active,
        listTasks: resolveShiftListTasks(client),
        bestEffort: true,
        expectedMutationEpoch: snapshotBeforeLoad.mutationEpoch,
        expectedAvailabilityEpoch: snapshotBeforeLoad.availabilityEpoch,
        isProvisioned: isDriverIdentityProvisioned,
      });
      setPresenceSummary(platformPresenceResult.summary);
      setPresenceError(() => platformPresenceResult.error);
      setScreenError(null);
      setNow(Date.now());
    } catch (error: unknown) {
      setActiveShift(null);
      setPresenceSummary(null);
      setScreenError(
        () => () => getErrorMessage(error, driverMessage("m1090")),
      );
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  if (!isProvisioned) {
    // Both DEVICE_NOT_BOUND and IDENTITY_INVALID clear provisioning, so an
    // unprovisioned session can mean either an unbound device or an
    // invalidated/suspended identity. Surface the specific gate reason — its
    // copy and resolution action (e.g. "重新綁定裝置" for a revoked identity vs
    // "前往配置裝置" for an unbound device) — instead of a single generic
    // "device not configured" message, per SD §6.4 / SA §6.3. (MOB-APP-003.)
    const gateReason =
      gate?.reasons.find(
        (reason) => reason.check === "identity" || reason.check === "device",
      ) ?? null;

    return (
      <AppScreen scrollable={false}>
        <PageHeader
          title={driverStrings.shift.title}
          subtitle={
            localizeDriverText(gateReason?.title) ?? driverMessage("m1502")
          }
        />
        <EmptyState
          title={
            localizeDriverText(gateReason?.title) ?? driverMessage("m0853")
          }
          description={
            localizeDriverText(gateReason?.description) ??
            driverMessage("m0719")
          }
          icon={
            gateReason?.check === "identity"
              ? "alert-circle-outline"
              : "lock-closed-outline"
          }
          actionTitle={
            localizeDriverText(gateReason?.actionLabel) ??
            driverMessage("m0940")
          }
          onAction={() =>
            gateReason
              ? void handleGateResolution(gateReason)
              : router.push("/onboarding")
          }
          style={styles.fillState}
        />
      </AppScreen>
    );
  }

  const handleLocationChange = (text: string) => {
    locationIsManualRef.current = true;
    setLocation(text);
  };

  const handleClockIn = async () => {
    if (odometerError) {
      Alert.alert(driverMessage("m1612"), odometerError);
      return;
    }

    // SD §6.4 / SA §6.3 pre-online gate: re-evaluate against the live snapshot
    // and block going online when any pre-condition (permission/device/identity)
    // is unmet. A background-denied driver cannot enter online_available.
    const currentGate = await evaluateDriverOnlineGateNow();
    setGate(currentGate);
    if (!currentGate.canGoOnline && currentGate.blockingReason) {
      Alert.alert(
        localizeDriverText(currentGate.blockingReason.title),
        localizeDriverText(currentGate.blockingReason.description),
      );
      return;
    }

    if (!isDriverIdentityProvisioned()) {
      return;
    }

    const trimmedOdometer = odometer.trim();
    setSubmitting(true);
    setSubmissionError(null);
    const client = getDriverClient();
    const driverId = getDriverId();
    try {
      const result = await client.clockIn({
        driverId,
        vehicleId: vehicleId.trim() || undefined,
        location: location.trim() || undefined,
        odometer: trimmedOdometer ? Number(trimmedOdometer) : undefined,
      });
      setVehicleId("");
      setLocation("");
      setLocationCapturePending(true);
      setOdometer("");
      setActiveShift(result);
      setScreenError(null);
      setNow(Date.now());
      clearShiftTrackingRetry();
      let initialResolved = false;
      let resolveInitial!: (trackingResult: HeartbeatSyncResult | null) => void;
      const initialTrackingReady = new Promise<HeartbeatSyncResult | null>(
        (resolve) => {
          resolveInitial = (trackingResult) => {
            if (initialResolved) {
              return;
            }
            initialResolved = true;
            resolve(trackingResult);
          };
        },
      );
      const reconciling = reconcileDriverTracking({
        trigger: "clock_in",
        knownShift: result,
        listTasks: resolveShiftListTasks(client),
        bestEffort: true,
        isProvisioned: isDriverIdentityProvisioned,
        onInitialTrackingSettled: resolveInitial,
      });
      const clockInEpoch = getDriverAvailabilityStateEpoch();
      void reconciling
        .then((reconciliation) => {
          resolveInitial(reconciliation.trackingResult);
          if (
            reconciliation.shouldRetry &&
            getDriverAvailabilityStateEpoch() === clockInEpoch
          ) {
            scheduleShiftTrackingRetry(result, clockInEpoch);
          }
        })
        .finally(() => {
          resolveInitial(null);
        });
      const tracking = await initialTrackingReady;
      if (!isDriverIdentityProvisioned()) {
        return;
      }
      if (
        tracking?.status === "permission_denied" &&
        tracking.reason === "BACKGROUND_LOCATION_REQUIRED"
      ) {
        Alert.alert(driverMessage("m1506"), driverMessage("m0130"));
      } else {
        Alert.alert(driverMessage("m0615"), driverMessage("m0131"));
      }
    } catch (error: unknown) {
      setSubmissionError(
        () => () => getErrorMessage(error, driverMessage("m0090")),
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleClockOut = async () => {
    if (odometerError) {
      Alert.alert(driverMessage("m1612"), odometerError);
      return;
    }

    if (!isDriverIdentityProvisioned()) {
      return;
    }

    const trimmedOdometer = odometer.trim();
    setSubmitting(true);
    setSubmissionError(null);
    const client = getDriverClient();
    const driverId = getDriverId();
    try {
      await client.clockOut({
        driverId,
        location: location.trim() || undefined,
        odometer: trimmedOdometer ? Number(trimmedOdometer) : undefined,
      });
      setLocation("");
      setLocationCapturePending(true);
      setOdometer("");
      setActiveShift(null);
      setScreenError(null);
      clearShiftTrackingRetry();
      const reconciling = reconcileDriverTracking({
        trigger: "clock_out",
        knownShift: null,
        listTasks: resolveShiftListTasks(client),
        bestEffort: true,
        isProvisioned: isDriverIdentityProvisioned,
      });
      const clockOutEpoch = getDriverAvailabilityStateEpoch();
      void reconciling.then((reconciliation) => {
        if (
          reconciliation.shouldRetry &&
          getDriverAvailabilityStateEpoch() === clockOutEpoch
        ) {
          scheduleShiftTrackingRetry(null, clockOutEpoch);
        }
      });
      if (!isDriverIdentityProvisioned()) {
        return;
      }
      Alert.alert(driverMessage("m0615"), driverMessage("m0132"));
    } catch (error: unknown) {
      setSubmissionError(
        () => () => getErrorMessage(error, driverMessage("m0103")),
      );
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <AppScreen scrollable={false}>
        <PageHeader
          title={driverStrings.shift.title}
          subtitle={driverMessage("m1453")}
        />
        <View style={styles.center}>
          <ActivityIndicator size="large" color={Tokens.colors.primary} />
          <Text style={styles.loadingLabel}>{driverMessage("m1460")}</Text>
        </View>
      </AppScreen>
    );
  }

  if (shiftEnabled === false) {
    return (
      <AppScreen scrollable={false}>
        <PageHeader
          title={driverStrings.shift.title}
          subtitle={driverMessage("m1081")}
        />
        <EmptyState
          title={driverMessage("m1094")}
          description={driverMessage("m0628")}
          icon="calendar-outline"
          actionTitle={driverMessage("m0907")}
          onAction={() => router.replace("/")}
          style={styles.fillState}
        />
      </AppScreen>
    );
  }

  if (screenError && !activeShift && !refreshing) {
    return (
      <AppScreen scrollable={false}>
        <PageHeader
          title={driverStrings.shift.title}
          subtitle={driverMessage("m1091")}
          rightElement={
            <IconButton
              icon="refresh"
              onPress={() => {
                setLoading(true);
                void loadShifts();
              }}
              accessibilityLabel={driverMessage("m1032")}
            />
          }
        />
        <EmptyState
          title={driverMessage("m1091")}
          description={localizeDriverText(screenError)}
          icon="alert-circle-outline"
          actionTitle={driverMessage("m1030")}
          onAction={() => {
            setLoading(true);
            void loadShifts();
          }}
          style={styles.fillState}
        />
      </AppScreen>
    );
  }

  const availabilityItems = [...(presenceSummary?.presences ?? [])]
    .map((record) => {
      const adapterStatus =
        presenceSummary?.adapterStatuses?.find(
          (item) => item.platformCode === record.platformCode,
        ) ?? null;
      const assessment = assessPlatformHealth(record, adapterStatus);
      return {
        record,
        assessment,
        adapterStatus,
      };
    })
    .sort(
      (left, right) =>
        getPlatformHealthSeverity(right.assessment) -
          getPlatformHealthSeverity(left.assessment) ||
        left.record.platformCode.localeCompare(right.record.platformCode),
    );
  const readyPlatforms = availabilityItems.filter(
    (item) => item.assessment.canReceiveOrders,
  ).length;
  const onlinePlatforms = availabilityItems.filter(
    (item) => item.record.status === "online",
  ).length;

  return (
    <View style={styles.screen}>
      <AppScreen
        contentContainerStyle={styles.screenContent}
        footer={
          <BottomActionBar
            notice={
              activeShift
                ? driverMessage("m0713")
                : gateBlocked
                  ? (localizeDriverText(gate?.blockingReason?.title) ??
                    driverMessage("m0858"))
                  : driverMessage("m0091")
            }
          >
            {activeShift ? (
              <ActionButton
                title={driverStrings.shift.punchOut}
                onPress={handleClockOut}
                variant="secondary"
                loading={submitting || waitingForLocation}
                disabled={hasValidationError}
                style={[styles.bottomAction, styles.bottomDangerAction]}
                textStyle={styles.bottomDangerText}
              />
            ) : (
              <ActionButton
                title={driverStrings.shift.punchIn}
                onPress={handleClockIn}
                variant="primary"
                loading={submitting || waitingForLocation}
                disabled={hasValidationError || gateBlocked}
                style={styles.bottomAction}
              />
            )}
          </BottomActionBar>
        }
      >
        <PageHeader
          title={driverStrings.shift.title}
          subtitle={
            activeShift ? driverMessage("m0205") : driverMessage("m1386")
          }
          rightElement={
            <IconButton
              icon="refresh"
              onPress={() => void loadShifts({ manual: true })}
              disabled={loading || submitting || refreshing}
              accessibilityLabel={driverMessage("m1032")}
            />
          }
        />

        {screenError ? (
          <ErrorBanner
            message={driverMessage("m1428", [localizeDriverText(screenError)])}
          />
        ) : null}
        {submissionError ? (
          <ErrorBanner message={localizeDriverText(submissionError)} />
        ) : null}

        {activeShift ? (
          <View style={styles.heroCard}>
            <View style={styles.heroStatusRow}>
              <StatusChip
                label={driverMessage("m0083")}
                variant="success"
                dot
              />
            </View>

            <Text style={styles.heroValue}>
              {formatElapsedDuration(activeShift, now)}
            </Text>
            <Text style={styles.heroSubtitle}>
              {driverMessage("m0120", [
                formatElapsedSentence(activeShift, now),
                formatClockLabel(activeShift.clockedInAt),
              ])}
            </Text>

            <View style={styles.heroGrid}>
              {activeShift.vehicleId ? (
                <HeroField
                  label={driverMessage("m0762")}
                  value={activeShift.vehicleId}
                />
              ) : null}
              {activeShift.startOdometer != null ? (
                <HeroField
                  label={driverMessage("m1104")}
                  value={formatOdometer(activeShift.startOdometer)}
                />
              ) : null}
              {activeShift.startLocation ? (
                <HeroField
                  label={driverMessage("m1103")}
                  value={activeShift.startLocation}
                />
              ) : null}
              <HeroField
                label={driverMessage("m1357")}
                value={formatShiftDateTime(activeShift.clockedInAt)}
              />
            </View>
          </View>
        ) : (
          <SectionCard
            title={driverMessage("m0093")}
            subtitle={
              gate?.canGoOnline
                ? driverMessage("m0171")
                : driverMessage("m0096")
            }
          >
            {gate ? (
              <View style={styles.gateBody}>
                <View style={styles.gateChecklist}>
                  {gate.checks.map((check) => (
                    <View key={check.key} style={styles.gateCheckRow}>
                      <StatusChip
                        label={
                          check.satisfied
                            ? driverMessage("m1243")
                            : driverMessage("m0395")
                        }
                        variant={check.satisfied ? "success" : "danger"}
                      />
                      <Text style={styles.gateCheckLabel}>
                        {localizeDriverText(check.label)}
                      </Text>
                      <Text style={styles.gateCheckDetail}>
                        {localizeDriverText(check.detail)}
                      </Text>
                    </View>
                  ))}
                </View>

                {gate.blockingReason ? (
                  <View style={styles.gateReason}>
                    <Text style={styles.gateReasonTitle}>
                      {localizeDriverText(gate.blockingReason.title)}
                    </Text>
                    <Text style={styles.gateReasonDescription}>
                      {localizeDriverText(gate.blockingReason.description)}
                    </Text>
                    <ActionButton
                      title={localizeDriverText(
                        gate.blockingReason.actionLabel,
                      )}
                      onPress={() =>
                        void handleGateResolution(gate.blockingReason!)
                      }
                      variant="secondary"
                      style={styles.gateAction}
                    />
                  </View>
                ) : null}
              </View>
            ) : (
              <Text style={styles.gateChecking}>{driverMessage("m1625")}</Text>
            )}
          </SectionCard>
        )}

        <SectionCard
          title={activeShift ? driverMessage("m1084") : driverMessage("m0094")}
          subtitle={
            activeShift ? driverMessage("m0104") : driverMessage("m1785")
          }
        >
          {activeShift ? (
            <View>
              <FormField
                label={driverMessage("m0492")}
                value={odometer}
                onChangeText={setOdometer}
                placeholder={driverMessage("m0822")}
                keyboardType="numeric"
                helpText={driverMessage("m1009")}
                error={odometerError ?? undefined}
              />

              <FormField
                label={driverMessage("m0469")}
                value={location}
                onChangeText={handleLocationChange}
                placeholder={driverMessage("m0824")}
                helpText={
                  locationPermissionDenied ? driverMessage("m2022") : undefined
                }
              />
            </View>
          ) : (
            <View>
              <FormField
                label={driverMessage("m0766")}
                value={vehicleId}
                onChangeText={setVehicleId}
                placeholder={driverMessage("m0825")}
              />

              <FormField
                label={driverMessage("m0703")}
                value={location}
                onChangeText={handleLocationChange}
                placeholder={driverMessage("m0823")}
                helpText={
                  locationPermissionDenied ? driverMessage("m2022") : undefined
                }
              />

              <FormField
                label={driverMessage("m0767")}
                value={odometer}
                onChangeText={setOdometer}
                placeholder={driverMessage("m0822")}
                keyboardType="numeric"
                helpText={driverMessage("m1378")}
                error={odometerError ?? undefined}
              />
            </View>
          )}
        </SectionCard>

        {activeShift ? (
          <SectionCard
            title={driverMessage("m0325")}
            subtitle={
              availabilityItems.length > 0
                ? driverMessage("m0049", [onlinePlatforms, readyPlatforms])
                : driverMessage("m1786")
            }
          >
            {presenceError ? (
              <ErrorBanner message={localizeDriverText(presenceError)} />
            ) : null}

            {availabilityItems.length > 0 ? (
              <View style={styles.availabilityList}>
                {availabilityItems.map(
                  ({ record, assessment, adapterStatus }) => (
                    <View
                      key={record.platformCode}
                      style={styles.availabilityCard}
                    >
                      <View style={styles.availabilityTopRow}>
                        <Text style={styles.availabilityTitle}>
                          {localizeDriverText(
                            getDriverPlatformName(record.platformCode),
                          )}
                        </Text>
                        <StatusChip
                          label={assessment.statusLabel}
                          variant={getAvailabilityVariant(assessment)}
                        />
                      </View>

                      <View style={styles.availabilityChipRow}>
                        <StatusChip
                          label={
                            record.status === "online"
                              ? driverMessage("m0118")
                              : driverMessage("m1640")
                          }
                          variant={
                            record.status === "online" ? "success" : "default"
                          }
                        />
                        <StatusChip
                          label={
                            record.eligibility === "eligible"
                              ? driverMessage("m1436")
                              : record.eligibility === "pending"
                                ? driverMessage("m1444")
                                : driverMessage("m1437")
                          }
                          variant={
                            record.eligibility === "eligible"
                              ? "success"
                              : record.eligibility === "pending"
                                ? "warning"
                                : "danger"
                          }
                        />
                        <StatusChip
                          label={getConnectionLabel(adapterStatus?.status)}
                          variant={
                            adapterStatus?.status === "healthy"
                              ? "success"
                              : adapterStatus?.status === "degraded"
                                ? "warning"
                                : adapterStatus?.status === "down"
                                  ? "danger"
                                  : "default"
                          }
                        />
                      </View>

                      <Text style={styles.availabilitySummary}>
                        {getReadinessText(assessment)}
                      </Text>

                      <View style={styles.availabilityMetaRow}>
                        <Text style={styles.availabilityMetaText}>
                          {driverMessage("m1259", [
                            formatCompactDateTime(
                              adapterStatus?.lastSyncAt ?? record.updatedAt,
                            ),
                          ])}
                        </Text>
                      </View>
                    </View>
                  ),
                )}
              </View>
            ) : (
              // Platform accounts are bound by the fleet, not in the app, so
              // the only next step a driver has is to contact dispatch.
              <Text style={styles.availabilitySummary}>
                {driverMessage("m1787")}
              </Text>
            )}
          </SectionCard>
        ) : null}
      </AppScreen>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: Tokens.colors.appBg,
  },
  screenContent: {
    paddingBottom: Tokens.spacing.xl,
  },
  center: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    padding: Tokens.spacing.xl,
  },
  loadingLabel: {
    marginTop: Tokens.spacing.sm,
    color: Tokens.colors.textMuted,
  },
  fillState: {
    flex: 1,
  },
  gateBody: {
    gap: Tokens.spacing.md,
  },
  gateChecklist: {
    gap: Tokens.spacing.sm,
  },
  gateCheckRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: Tokens.spacing.sm,
  },
  gateCheckLabel: {
    ...Tokens.type.bodyStrong,
    color: Tokens.colors.textStrong,
    flex: 1,
  },
  gateCheckDetail: {
    ...Tokens.type.small,
    color: Tokens.colors.textMuted,
  },
  gateReason: {
    backgroundColor: Tokens.colors.dangerBg,
    borderRadius: Tokens.radius.lg,
    borderWidth: 1,
    borderColor: `${Tokens.colors.danger}22`,
    padding: Tokens.spacing.md,
    gap: Tokens.spacing.sm,
  },
  gateReasonTitle: {
    ...Tokens.type.bodyStrong,
    color: Tokens.colors.textStrong,
  },
  gateReasonDescription: {
    ...Tokens.type.small,
    color: Tokens.colors.textMuted,
  },
  gateAction: {
    alignSelf: "flex-start",
  },
  gateChecking: {
    ...Tokens.type.small,
    color: Tokens.colors.textMuted,
  },
  heroCard: {
    backgroundColor: Tokens.colors.surface,
    borderRadius: Tokens.radius.xl,
    borderWidth: 1,
    borderColor: Tokens.colors.border,
    padding: Tokens.spacing.xl,
    gap: Tokens.spacing.sm,
    ...Tokens.shadows.md,
  },
  heroStatusRow: {
    flexDirection: "row",
    alignItems: "center",
  },
  heroValue: {
    fontSize: 32,
    lineHeight: 36,
    fontWeight: "700",
    color: Tokens.colors.textStrong,
    letterSpacing: -1,
    fontFamily: Tokens.fonts.mono,
  },
  heroSubtitle: {
    ...Tokens.type.small,
    color: Tokens.colors.textMuted,
  },
  heroGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: Tokens.spacing.md,
    paddingTop: Tokens.spacing.md,
    marginTop: Tokens.spacing.xs,
    borderTopWidth: 1,
    borderTopColor: Tokens.colors.border,
  },
  heroField: {
    width: "47%",
    gap: 2,
  },
  heroFieldLabel: {
    ...Tokens.type.micro,
    color: Tokens.colors.textMuted,
  },
  heroFieldValue: {
    ...Tokens.type.bodyStrong,
    color: Tokens.colors.textStrong,
  },
  sectionCard: {
    backgroundColor: Tokens.colors.bgRaised,
    borderRadius: Tokens.radius.xl,
    borderWidth: 1,
    borderColor: Tokens.colors.border,
    padding: Tokens.spacing.lg,
    gap: Tokens.spacing.md,
  },
  sectionHeader: {
    gap: 2,
  },
  sectionTitle: {
    ...Tokens.type.sectionTitle,
    color: Tokens.colors.textStrong,
  },
  sectionSubtitle: {
    ...Tokens.type.small,
    color: Tokens.colors.textMuted,
  },
  availabilityList: {
    gap: Tokens.spacing.sm,
  },
  availabilityCard: {
    backgroundColor: Tokens.colors.surface,
    borderRadius: Tokens.radius.lg,
    borderWidth: 1,
    borderColor: Tokens.colors.border,
    padding: Tokens.spacing.md,
    gap: Tokens.spacing.sm,
  },
  availabilityTopRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: Tokens.spacing.sm,
  },
  availabilityTitle: {
    ...Tokens.type.bodyStrong,
    color: Tokens.colors.textStrong,
    flexShrink: 1,
  },
  availabilityChipRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: Tokens.spacing.xs,
  },
  availabilitySummary: {
    ...Tokens.type.small,
    color: Tokens.colors.textMuted,
  },
  availabilityMetaRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: Tokens.spacing.xs,
  },
  availabilityMetaText: {
    ...Tokens.type.micro,
    color: Tokens.colors.textDim,
  },
  bottomAction: {
    flex: 1,
  },
  bottomDangerAction: {
    backgroundColor: Tokens.colors.surfaceDanger,
    borderColor: Tokens.colors.danger,
  },
  bottomDangerText: {
    color: Tokens.colors.danger,
  },
});
