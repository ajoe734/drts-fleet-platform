import { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useRouter } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import {
  PLATFORM_CODE_FORWARDER_SANDBOX,
  PLATFORM_CODE_REGISTRY,
  PlatformPresenceAdapterStatusRecord,
  PlatformPresenceRecord,
  PlatformPresenceSummary,
  ShiftRecord,
  UnifiedDriverTaskView,
} from "@drts/contracts";

import {
  ActionButton,
  AuthorityBanner,
  AppScreen,
  ErrorBanner,
  FormField,
  PlatformBadge,
  StatusChip,
  tokens,
} from "@/components/ui";
import { assessPlatformHealth } from "@/components/platform-status-card";
import { isRealPlatformPresence } from "@/lib/platform-presence-view";
import {
  formatDriverError,
  formatDriverRegistrationError,
  getDriverAuthState,
  getDriverClient,
  getDriverId,
  getDriverIdentityIssue,
  hasDriverDevOverride,
  hasUndeliveredSosAfterSessionLost,
  initializeDriverIdentity,
  isDriverIdentityProvisioned,
  registerDriverDevice,
} from "@/lib/api-client";
import {
  buildFallbackUnifiedDriverTaskView,
  hasUnifiedTaskSyncIssue,
  isOwnedUnifiedTask,
  summarizeWorkspaceTasks,
} from "@/lib/driver-workspace-cockpit";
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
import { getTaipeiGreeting } from "@/lib/strings";

type WorkspaceRoute =
  | "/jobs"
  | "/trip"
  | "/platform-presence"
  | "/earnings"
  | "/shift"
  | "/sos"
  | "/settings";

type StepState = "active" | "pending" | "done";

type ActivationStep = {
  title: string;
  description: string;
  state: StepState;
};

// Test builds may supply a device label. Real registration starts empty.
const DEFAULT_TEST_DEVICE_LABEL =
  process.env.EXPO_PUBLIC_DRIVER_TEST_DEVICE_LABEL ?? "";

/**
 * Read only. The check itself errs toward warning when the stored SOS cannot
 * be read (see lib/api-client); this only guards against it failing outright.
 */
async function checkSessionLostSos(): Promise<boolean> {
  try {
    return await hasUndeliveredSosAfterSessionLost();
  } catch {
    return false;
  }
}

function LoadingState({ label }: { label: string }) {
  return (
    <AppScreen scrollable={false}>
      <View style={styles.loadingState}>
        <BrandTile />
        <View style={styles.loadingPanel}>
          <ActivityIndicator color={tokens.colors.primary} size="large" />
          <Text style={styles.loadingLabel}>{label}</Text>
        </View>
      </View>
    </AppScreen>
  );
}

function BrandTile() {
  return (
    <View style={styles.brandTile}>
      <Text style={styles.brandTileLabel}>D</Text>
    </View>
  );
}

function StepTimeline({ steps }: { steps: ReadonlyArray<ActivationStep> }) {
  return (
    <View style={styles.stepList}>
      {steps.map((step, index) => {
        const isLast = index === steps.length - 1;
        const indicatorActive = step.state === "active";
        return (
          <View key={step.title} style={styles.stepRow}>
            <View style={styles.stepIndicatorColumn}>
              <View
                style={[
                  styles.stepIndicator,
                  indicatorActive
                    ? styles.stepIndicatorActive
                    : styles.stepIndicatorPending,
                ]}
              >
                <Text
                  style={
                    indicatorActive
                      ? styles.stepIndicatorTextActive
                      : styles.stepIndicatorTextPending
                  }
                >
                  {index + 1}
                </Text>
              </View>
              {isLast ? null : <View style={styles.stepConnector} />}
            </View>
            <View style={styles.stepBody}>
              <Text
                style={[
                  styles.stepTitle,
                  indicatorActive ? null : styles.stepTitlePending,
                ]}
              >
                {step.title}
              </Text>
              <Text style={styles.stepDescription}>{step.description}</Text>
            </View>
          </View>
        );
      })}
    </View>
  );
}

type CalloutTone = "warning" | "danger" | "info";

function WarningCallout({
  message,
  tone = "warning",
  iconName = "alert-circle",
}: {
  message: string;
  tone?: CalloutTone;
  iconName?: keyof typeof Ionicons.glyphMap;
}) {
  const palette =
    tone === "danger"
      ? {
          background: tokens.colors.dangerBg,
          border: `${tokens.colors.danger}40`,
          icon: tokens.colors.danger,
        }
      : tone === "info"
        ? {
            background: tokens.colors.brandBg,
            border: `${tokens.colors.brand}30`,
            icon: tokens.colors.brand,
          }
        : {
            background: tokens.colors.warningBg,
            border: `${tokens.colors.warning}40`,
            icon: tokens.colors.warning,
          };

  return (
    <View
      style={[
        styles.warningCallout,
        {
          backgroundColor: palette.background,
          borderColor: palette.border,
        },
      ]}
    >
      <Ionicons
        name={iconName}
        size={16}
        color={palette.icon}
        style={styles.warningCalloutIcon}
      />
      <Text style={[styles.warningCalloutText, { color: palette.icon }]}>
        {message}
      </Text>
    </View>
  );
}

function HeroCard({
  title,
  meta,
  primaryLabel,
  secondaryLabel,
  onPrimaryPress,
  onSecondaryPress,
}: {
  title: string;
  meta: string;
  primaryLabel: string;
  secondaryLabel: string;
  onPrimaryPress: () => void;
  onSecondaryPress: () => void;
}) {
  const { driverStrings } = useDriverStringResources();
  return (
    <View style={styles.heroCard}>
      <View pointerEvents="none" style={styles.heroGlow} />
      <View style={styles.heroEyebrowRow}>
        <View style={styles.heroEyebrowDot} />
        <Text style={styles.heroEyebrowText}>
          {driverStrings.onboarding.heroEyebrow}
        </Text>
      </View>
      <Text style={styles.heroTitle}>{title}</Text>
      <Text style={styles.heroMeta}>{meta}</Text>
      <View style={styles.heroActionRow}>
        <Pressable
          accessibilityRole="button"
          onPress={onPrimaryPress}
          style={({ pressed }) => [
            styles.heroPrimaryButton,
            pressed ? styles.heroPrimaryButtonPressed : null,
          ]}
        >
          <Ionicons
            name="navigate"
            size={16}
            color={tokens.colors.brand}
            style={styles.heroButtonIcon}
          />
          <Text style={styles.heroPrimaryLabel}>{primaryLabel}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          onPress={onSecondaryPress}
          style={({ pressed }) => [
            styles.heroSecondaryButton,
            pressed ? styles.heroSecondaryButtonPressed : null,
          ]}
        >
          <Text style={styles.heroSecondaryLabel}>{secondaryLabel}</Text>
        </Pressable>
      </View>
    </View>
  );
}

type KpiTone = "brand" | "success" | "warning" | "neutral";

function KpiTile({
  label,
  value,
  unit,
  tone,
  iconName,
}: {
  label: string;
  value: string;
  unit?: string;
  tone: KpiTone;
  iconName: keyof typeof Ionicons.glyphMap;
}) {
  const accent =
    tone === "brand"
      ? { color: tokens.colors.brand, bg: tokens.colors.brandBg }
      : tone === "success"
        ? { color: tokens.colors.success, bg: tokens.colors.successBg }
        : tone === "warning"
          ? { color: tokens.colors.warning, bg: tokens.colors.warningBg }
          : { color: tokens.colors.textBody, bg: tokens.colors.surfaceLo };

  return (
    <View style={styles.kpiTile}>
      <View style={[styles.kpiIcon, { backgroundColor: accent.bg }]}>
        <Ionicons name={iconName} size={16} color={accent.color} />
      </View>
      <Text style={styles.kpiLabel}>{label}</Text>
      <View style={styles.kpiValueRow}>
        <Text style={styles.kpiValue}>{value}</Text>
        {unit ? <Text style={styles.kpiUnit}>{unit}</Text> : null}
      </View>
    </View>
  );
}

function ReauthAlert({
  title,
  description,
  actionLabel,
  onPress,
}: {
  title: string;
  description: string;
  actionLabel: string;
  onPress: () => void;
}) {
  return (
    <View style={styles.reauthCard}>
      <View style={styles.reauthIcon}>
        <Ionicons name="lock-open" size={16} color={tokens.colors.warning} />
      </View>
      <View style={styles.reauthBody}>
        <Text style={styles.reauthTitle}>{title}</Text>
        <Text style={styles.reauthDescription}>{description}</Text>
      </View>
      <Pressable
        accessibilityRole="button"
        onPress={onPress}
        style={({ pressed }) => [
          styles.reauthAction,
          pressed ? styles.reauthActionPressed : null,
        ]}
      >
        <Text style={styles.reauthActionLabel}>{actionLabel}</Text>
      </Pressable>
    </View>
  );
}

function PlatformRow({
  record,
  displayName,
  subtitle,
  statusLabel,
  statusVariant,
  isLast,
  onPress,
}: {
  record: PlatformPresenceRecord;
  displayName: string;
  subtitle: string;
  statusLabel: string;
  statusVariant: "success" | "warning" | "danger" | "default";
  isLast: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={driverMessage("m1833", [displayName])}
      onPress={onPress}
      style={[styles.platformRow, isLast ? null : styles.platformRowDivider]}
    >
      <View style={styles.platformBody}>
        <View style={styles.platformNameRow}>
          <PlatformBadge
            code={record.platformCode}
            name={displayName}
            forwarded
            size="sm"
          />
        </View>
        <Text style={styles.platformSub}>{subtitle}</Text>
      </View>
      <View style={styles.platformControls}>
        <StatusChip label={statusLabel} variant={statusVariant} />
        <Ionicons
          name="chevron-forward"
          size={16}
          color={tokens.colors.textMuted}
        />
      </View>
    </Pressable>
  );
}

function QuickTile({
  label,
  helper,
  iconName,
  tone,
  onPress,
}: {
  label: string;
  helper: string;
  iconName: keyof typeof Ionicons.glyphMap;
  tone: "brand" | "danger";
  onPress: () => void;
}) {
  const accent =
    tone === "danger"
      ? { color: tokens.colors.danger, bg: tokens.colors.dangerBg }
      : { color: tokens.colors.brand, bg: tokens.colors.brandBg };

  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [
        styles.quickTile,
        pressed ? styles.quickTilePressed : null,
      ]}
    >
      <View style={[styles.quickTileIcon, { backgroundColor: accent.bg }]}>
        <Ionicons name={iconName} size={18} color={accent.color} />
      </View>
      <View style={styles.quickTileBody}>
        <Text style={styles.quickTileLabel}>{label}</Text>
        <Text style={styles.quickTileHelper}>{helper}</Text>
      </View>
    </Pressable>
  );
}

type StatusTone = "success" | "warning" | "danger" | "neutral";

function taskSourceLabel(task: UnifiedDriverTaskView): string {
  return isOwnedUnifiedTask(task)
    ? driverMessage("m1740")
    : task.platformDisplayName;
}

function toErrorMessage(error: unknown, fallback: string) {
  return formatDriverError(error, fallback);
}

function formatCompactDateTime(value: string | null) {
  if (!value) {
    return driverMessage("m0881");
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

function toneToStatusVariant(tone: StatusTone) {
  switch (tone) {
    case "success":
      return "success" as const;
    case "warning":
      return "warning" as const;
    case "danger":
      return "danger" as const;
    default:
      return "default" as const;
  }
}

// The degraded screen's title already says the connection is unstable; only
// an identity problem needs its own explanation.
function resolveWorkspaceIssue(identityOk: boolean): string | null {
  if (!identityOk) {
    return localizeDriverText(
      getDriverIdentityIssue() ?? driverMessage("m1834"),
    );
  }

  return null;
}

function isPlatformReauthRequired(record: PlatformPresenceRecord): boolean {
  if (
    record.bindingState === "incident_hold" ||
    record.bindingState === "suspended"
  ) {
    return false;
  }
  return record.bindingState === "reauth_required" || record.reauthRequired;
}

function canOnboardingPlatformReceiveOrders(
  record: PlatformPresenceRecord,
  assessment: ReturnType<typeof assessPlatformHealth>,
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
  if (typeof record.canReceiveOrders === "boolean") {
    return record.canReceiveOrders && assessment.canReceiveOrders;
  }
  return assessment.canReceiveOrders;
}

export default function OnboardingScreen() {
  const locale = useDriverLocale();
  const { driverActivationSteps, driverAuthStrings, driverStrings } =
    useDriverStringResources();
  const [ready, setReady] = useState(false);
  const [flagsOk, setFlagsOk] = useState<boolean | null>(null);
  const [identityOk, setIdentityOk] = useState<boolean | null>(null);
  const [registrationCode, setRegistrationCode] = useState("");
  const [registrationContact, setRegistrationContact] = useState("");
  const [deviceLabel, setDeviceLabel] = useState(DEFAULT_TEST_DEVICE_LABEL);
  const [provisioningError, setProvisioningError] = useState<
    string | (() => string) | null
  >(null);
  const [workspaceIssue, setWorkspaceIssue] = useState<
    string | (() => string) | null
  >(null);
  const [submitting, setSubmitting] = useState(false);
  const [refreshSeed, setRefreshSeed] = useState(0);
  const [taskViews, setTaskViews] = useState<UnifiedDriverTaskView[]>([]);
  const [taskFallbackMode, setTaskFallbackMode] = useState(false);
  const [taskLoadError, setTaskLoadError] = useState<
    string | (() => string) | null
  >(null);
  const [platformSummary, setPlatformSummary] =
    useState<PlatformPresenceSummary | null>(null);
  const [platformLoadError, setPlatformLoadError] = useState<
    string | (() => string) | null
  >(null);
  const [activeShift, setActiveShift] = useState<ShiftRecord | null>(null);
  const [shiftFeatureEnabled, setShiftFeatureEnabled] = useState<
    boolean | null
  >(null);
  const [loadingShiftData, setLoadingShiftData] = useState(false);
  const [shiftLoadError, setShiftLoadError] = useState(false);

  const router = useRouter();

  useEffect(() => {
    let cancelled = false;

    initializeDriverIdentity()
      .catch((error: unknown) => {
        if (cancelled) {
          return;
        }

        setProvisioningError(() => () =>
          formatDriverError(error, driverMessage("m1410")),
        );
      })
      .finally(() => {
        if (cancelled) {
          return;
        }

        const identityIssue = getDriverIdentityIssue();
        if (identityIssue) {
          setProvisioningError(identityIssue);
        }
        setReady(true);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const provisioned = ready && isDriverIdentityProvisioned();
  const [sessionLostSos, setSessionLostSos] = useState(false);

  useEffect(() => {
    if (!ready || provisioned) {
      setSessionLostSos(false);
      return;
    }

    let cancelled = false;
    void checkSessionLostSos().then((kept) => {
      if (!cancelled) {
        setSessionLostSos(kept);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [provisioned, ready]);

  useEffect(() => {
    if (!provisioned) {
      return;
    }

    let cancelled = false;
    const client = getDriverClient();
    const driverId = getDriverId();

    const loadTaskViews = async () => {
      try {
        return {
          tasks: await client.listUnifiedDriverTasks(),
          fallbackMode: false,
        };
      } catch (unifiedError) {
        try {
          const legacyTasks = await client.listDriverTasks();
          return {
            tasks: legacyTasks.map(buildFallbackUnifiedDriverTaskView),
            fallbackMode: true,
          };
        } catch {
          throw unifiedError;
        }
      }
    };

    setFlagsOk(null);
    setIdentityOk(null);
    setWorkspaceIssue(null);
    setTaskViews([]);
    setTaskFallbackMode(false);
    setTaskLoadError(null);
    setPlatformSummary(null);
    setPlatformLoadError(null);
    setActiveShift(null);
    setShiftFeatureEnabled(null);
    setShiftLoadError(false);
    setLoadingShiftData(false);

    void Promise.allSettled([
      client.getFeatureFlags(),
      client.getIdentityContext(),
      loadTaskViews(),
      client.getPlatformPresence(),
      client.isFeatureEnabled("driver-app.shift"),
    ])
      .then(
        async ([
          flagsResult,
          identityResult,
          tasksResult,
          platformResult,
          shiftFlagResult,
        ]) => {
          if (cancelled) {
            return;
          }

          const nextFlagsOk = flagsResult.status === "fulfilled";
          const nextIdentityOk = identityResult.status === "fulfilled";

          setFlagsOk(nextFlagsOk);
          setIdentityOk(nextIdentityOk);

          if (!nextFlagsOk || !nextIdentityOk) {
            setWorkspaceIssue(() => () =>
              resolveWorkspaceIssue(nextIdentityOk) ?? "",
            );
          }

          if (tasksResult.status === "fulfilled") {
            setTaskViews(tasksResult.value.tasks);
            setTaskFallbackMode(tasksResult.value.fallbackMode);
          } else {
            const reason = tasksResult.reason;
            setTaskViews([]);
            setTaskFallbackMode(false);
            setTaskLoadError(() => () =>
              toErrorMessage(reason, driverMessage("m0560")),
            );
          }

          if (platformResult.status === "fulfilled") {
            setPlatformSummary(platformResult.value);
          } else {
            const reason = platformResult.reason;
            setPlatformSummary(null);
            setPlatformLoadError(() => () =>
              toErrorMessage(reason, driverMessage("m0356")),
            );
          }

          const nextShiftFeatureEnabled =
            shiftFlagResult.status === "fulfilled"
              ? shiftFlagResult.value
              : true;
          setShiftFeatureEnabled(nextShiftFeatureEnabled);

          if (!nextShiftFeatureEnabled) {
            return;
          }

          setLoadingShiftData(true);
          try {
            const shifts = await client.listShifts(driverId);
            if (cancelled) {
              return;
            }

            const active = shifts.find((shift) => shift.status === "active");
            setActiveShift(active ?? null);
          } catch (error: unknown) {
            if (cancelled) {
              return;
            }

            setShiftLoadError(true);
            console.error(
              "Failed to load shifts:",
              formatDriverError(error, "Failed to load shifts"),
            );
          } finally {
            if (!cancelled) {
              setLoadingShiftData(false);
            }
          }
        },
      )
      .catch((error: unknown) => {
        if (cancelled) {
          return;
        }

        setFlagsOk(false);
        setIdentityOk(false);
        setWorkspaceIssue(() => () => resolveWorkspaceIssue(false) ?? "");
        setShiftFeatureEnabled(false);
        setLoadingShiftData(false);
        console.error(
          "Error during onboarding data fetch:",
          formatDriverError(error, "Error during onboarding data fetch"),
        );
      });

    return () => {
      cancelled = true;
    };
  }, [provisioned, refreshSeed]);

  const isDriverOnShift = useMemo(() => activeShift !== null, [activeShift]);
  const taskSummary = useMemo(
    () => summarizeWorkspaceTasks(taskViews),
    [taskViews],
  );
  // Unbound leftovers from the old in-app bind form are not platforms.
  const externalPresences = useMemo(
    () =>
      (platformSummary?.presences ?? []).filter(
        (record) =>
          isRealPlatformPresence(record) &&
          (record.bindingState !== "not_bound" || record.status === "busy"),
      ),
    [platformSummary],
  );
  const hasBindablePlatforms = useMemo(() => {
    const catalog = platformSummary?.bindablePlatforms ?? [];
    if (catalog.length > 0) {
      return true;
    }
    return (platformSummary?.presences ?? []).some(
      (record) => record.platformCode === PLATFORM_CODE_FORWARDER_SANDBOX,
    );
  }, [platformSummary]);
  const adapterStatusByCode = useMemo(() => {
    const statuses = platformSummary?.adapterStatuses ?? [];
    return statuses.reduce<
      Partial<Record<string, PlatformPresenceAdapterStatusRecord>>
    >((map, status) => {
      map[status.platformCode] = status;
      return map;
    }, {});
  }, [platformSummary]);
  const reauthPlatforms = useMemo(
    () => externalPresences.filter(isPlatformReauthRequired),
    [externalPresences],
  );

  const platformRows = useMemo(() => {
    return externalPresences
      .map((record) => {
        const adapterStatus = adapterStatusByCode[record.platformCode];
        const assessment = assessPlatformHealth(record, adapterStatus);
        const canAcceptOrders = canOnboardingPlatformReceiveOrders(
          record,
          assessment,
        );
        const isReauth = isPlatformReauthRequired(record);
        const displayName =
          PLATFORM_CODE_REGISTRY[record.platformCode]?.displayName ??
          record.platformCode;
        const relatedTasks = taskViews.filter(
          (task) =>
            !isOwnedUnifiedTask(task) &&
            task.sourcePlatform === record.platformCode,
        );
        const syncIssueCount = relatedTasks.filter(
          hasUnifiedTaskSyncIssue,
        ).length;
        const pendingPlatformCount = relatedTasks.filter(
          (task) => task.driverActionState === "awaiting_platform",
        ).length;

        let tone: StatusTone = "neutral";
        let statusLabel =
          record.status === "online"
            ? driverMessage("m0953")
            : record.status === "busy"
              ? driverMessage("m1789")
              : driverMessage("m1640");

        if (record.bindingState === "incident_hold") {
          tone = "danger";
          statusLabel = driverMessage("m2032");
        } else if (record.bindingState === "suspended") {
          tone = "warning";
          statusLabel = driverMessage("m2031");
        } else if (isReauth) {
          tone = "warning";
          statusLabel = driverMessage("m1513");
        } else if (syncIssueCount > 0) {
          tone = "danger";
          statusLabel =
            syncIssueCount > 1
              ? driverMessage("m0057", [syncIssueCount])
              : driverMessage("m0588");
        } else if (pendingPlatformCount > 0) {
          tone = "warning";
          statusLabel =
            pendingPlatformCount > 1
              ? driverMessage("m0058", [pendingPlatformCount])
              : driverMessage("m0947");
        } else if (
          adapterStatus?.status === "down" ||
          adapterStatus?.status === "degraded" ||
          record.bindingState === "degraded"
        ) {
          tone = adapterStatus?.status === "down" ? "danger" : "warning";
          statusLabel =
            adapterStatus?.status === "down"
              ? driverMessage("m0584")
              : driverMessage("m2033");
        } else if (canAcceptOrders) {
          tone = "success";
          statusLabel = driverMessage("m0258");
        } else if (record.eligibility === "ineligible") {
          tone = "danger";
          statusLabel = driverMessage("m1437");
        } else if (record.eligibility === "pending") {
          tone = "warning";
          statusLabel = driverMessage("m1444");
        } else if (record.status === "online") {
          tone = assessment.statusTone === "danger" ? "danger" : "warning";
          statusLabel = assessment.canReceiveOrders
            ? driverMessage("m0198")
            : assessment.statusLabel;
        }

        const latestAt =
          record.status === "online"
            ? record.lastOnlineAt
            : record.lastOfflineAt;
        const subtitle = isReauth
          ? driverMessage("m1605", [formatCompactDateTime(record.updatedAt)])
          : record.status === "online"
            ? driverMessage("m1835", [
                formatCompactDateTime(latestAt ?? record.updatedAt),
              ])
            : driverMessage("m1836", [
                formatCompactDateTime(latestAt ?? record.updatedAt),
              ]);

        return {
          record,
          displayName,
          subtitle,
          statusLabel,
          tone,
          isReady:
            record.status === "online" &&
            canAcceptOrders &&
            !isReauth &&
            syncIssueCount === 0,
          hasShiftMismatch:
            shiftFeatureEnabled === true &&
            !shiftLoadError &&
            !isDriverOnShift &&
            record.status === "online" &&
            !isReauth &&
            record.bindingState !== "incident_hold" &&
            record.bindingState !== "suspended",
        };
      })
      .sort((left, right) => {
        const weight = (tone: StatusTone) => {
          switch (tone) {
            case "danger":
              return 3;
            case "warning":
              return 2;
            case "success":
              return 1;
            default:
              return 0;
          }
        };

        const delta = weight(right.tone) - weight(left.tone);
        if (delta !== 0) {
          return delta;
        }

        return left.displayName.localeCompare(
          right.displayName,
          getDriverLocaleTag(locale),
        );
      });
  }, [
    adapterStatusByCode,
    externalPresences,
    isDriverOnShift,
    locale,
    shiftFeatureEnabled,
    shiftLoadError,
    taskViews,
  ]);

  const readyExternalCount = useMemo(
    () => platformRows.filter((row) => row.isReady).length,
    [platformRows],
  );
  const mismatchedPlatforms = useMemo(
    () => platformRows.filter((row) => row.hasShiftMismatch),
    [platformRows],
  );

  // Respect backend-owned fleet dispatch authority (contract §1):
  // driver-level suppression (incident_hold / onLeave) or cross-platform
  // ownedDispatchBlock (real-platform busy / offline / heartbeat_expired)
  // blocks owned-fleet dispatch independently of the 7 per-platform binding
  // states. Non-production forwarder_sandbox never blocks owned-fleet dispatch.
  // When backend suppression/block signals or platform presence data are
  // missing/failed, stay neutral instead of claiming ready for fleet dispatch.
  const ownedDispatchBlock = useMemo<
    | "incident_hold"
    | "busy_real_platform"
    | "presence_blocked"
    | "uncertain"
    | null
  >(() => {
    const allKnownPresences = [
      ...(platformSummary?.presences ?? []),
      ...(platformSummary?.bindablePlatforms ?? []),
    ];
    if (
      platformSummary?.driverSuppression?.incidentHeld === true ||
      allKnownPresences.some(
        (record) => record.bindingState === "incident_hold",
      )
    ) {
      return "incident_hold";
    }
    const realExternalPresences = externalPresences.filter(
      (record) => record.platformCode !== PLATFORM_CODE_FORWARDER_SANDBOX,
    );
    if (
      platformSummary?.ownedDispatchBlock?.reason === "busy" ||
      realExternalPresences.some((record) => record.status === "busy")
    ) {
      return "busy_real_platform";
    }
    const boundRealPresences = realExternalPresences.filter((record) =>
      Boolean(record.accountId?.trim()),
    );
    if (
      platformSummary?.driverSuppression?.onLeave === true ||
      platformSummary?.ownedDispatchBlock?.reason === "heartbeat_expired" ||
      platformSummary?.ownedDispatchBlock?.reason === "offline" ||
      (boundRealPresences.length > 0 &&
        boundRealPresences.every((record) => record.status !== "online")) ||
      allKnownPresences.some((record) => record.bindingState === "suspended")
    ) {
      return "presence_blocked";
    }
    if (
      Boolean(platformLoadError) ||
      platformSummary === null ||
      platformSummary.driverSuppression === undefined ||
      platformSummary.ownedDispatchBlock === undefined
    ) {
      return "uncertain";
    }
    return null;
  }, [externalPresences, platformLoadError, platformSummary]);

  const ownedReadiness = useMemo(() => {
    if (shiftFeatureEnabled === null || loadingShiftData) {
      return {
        tone: "warning" as StatusTone,
        label: driverMessage("m1082"),
        description: driverMessage("m1837"),
      };
    }

    if (shiftFeatureEnabled === false) {
      return {
        tone: "neutral" as StatusTone,
        label: driverMessage("m1081"),
        description: driverMessage("m0525"),
      };
    }

    if (shiftLoadError) {
      return {
        tone: "warning" as StatusTone,
        label: driverMessage("m1085"),
        description: driverMessage("m1092"),
      };
    }

    if (isDriverOnShift) {
      if (ownedDispatchBlock === "incident_hold") {
        return {
          tone: "danger" as StatusTone,
          label: driverMessage("m2032"),
          description: driverMessage("m2037"),
        };
      }
      if (ownedDispatchBlock === "busy_real_platform") {
        return {
          tone: "warning" as StatusTone,
          label: driverMessage("m2031"),
          description: driverMessage("m2039"),
        };
      }
      if (
        ownedDispatchBlock === "presence_blocked" ||
        ownedDispatchBlock === "uncertain"
      ) {
        return {
          tone: "warning" as StatusTone,
          label: driverMessage("m0083"),
          description: driverMessage("m2041"),
        };
      }
      return {
        tone: "success" as StatusTone,
        label: driverMessage("m1838"),
        description: activeShift?.clockedInAt
          ? driverMessage("m0413", [
              formatCompactDateTime(activeShift.clockedInAt),
            ])
          : driverMessage("m1839"),
      };
    }

    if (ownedDispatchBlock === "incident_hold") {
      return {
        tone: "danger" as StatusTone,
        label: driverMessage("m2032"),
        description: driverMessage("m2037"),
      };
    }

    if (platformSummary?.driverSuppression?.onLeave === true) {
      return {
        tone: "warning" as StatusTone,
        label: driverMessage("m2031"),
        description: driverMessage("m2045"),
      };
    }

    if (ownedDispatchBlock === "busy_real_platform") {
      return {
        tone: "warning" as StatusTone,
        label: driverMessage("m2031"),
        description: driverMessage("m2039"),
      };
    }

    if (
      ownedDispatchBlock === "presence_blocked" ||
      ownedDispatchBlock === "uncertain"
    ) {
      return {
        tone: "warning" as StatusTone,
        label: driverMessage("m0850"),
        description: driverMessage("m2046"),
      };
    }

    return {
      tone: "warning" as StatusTone,
      label: driverMessage("m0850"),
      description: driverMessage("m1840"),
    };
  }, [
    activeShift,
    isDriverOnShift,
    loadingShiftData,
    locale,
    ownedDispatchBlock,
    platformSummary?.driverSuppression?.onLeave,
    shiftFeatureEnabled,
    shiftLoadError,
  ]);

  const emptyExternalPlatformMessage =
    ownedDispatchBlock === "incident_hold" ||
    ownedDispatchBlock === "busy_real_platform" ||
    ownedDispatchBlock === "presence_blocked"
      ? hasBindablePlatforms
        ? driverMessage("m2035")
        : driverMessage("m1891")
      : ownedDispatchBlock === "uncertain"
        ? hasBindablePlatforms
          ? driverMessage("m2043")
          : driverMessage("m2044")
        : hasBindablePlatforms
          ? driverMessage("m2034")
          : driverStrings.platformPresence.noInAppBinding;

  const externalReadiness = useMemo(() => {
    if (platformLoadError && externalPresences.length === 0) {
      return {
        tone: "warning" as StatusTone,
        label: driverMessage("m0340"),
        description: localizeDriverText(platformLoadError),
      };
    }

    if (externalPresences.length === 0) {
      return {
        tone: "neutral" as StatusTone,
        label: driverMessage("m1841"),
        description: emptyExternalPlatformMessage,
      };
    }

    if (reauthPlatforms.length > 0) {
      return {
        tone: "warning" as StatusTone,
        label:
          reauthPlatforms.length > 1
            ? driverMessage("m0051", [reauthPlatforms.length])
            : driverMessage("m0063", [
                platformRows.find((row) => isPlatformReauthRequired(row.record))
                  ?.displayName ?? driverMessage("m0304"),
              ]),
        description: driverMessage("m1165"),
      };
    }

    const hasDangerPlatform = platformRows.some((row) => row.tone === "danger");
    const hasWarningPlatform = platformRows.some(
      (row) => row.tone === "warning",
    );

    if (readyExternalCount === externalPresences.length) {
      return {
        tone: "success" as StatusTone,
        label: driverMessage("m0064", [
          readyExternalCount,
          externalPresences.length,
        ]),
        description: driverMessage("m0886"),
      };
    }

    if (readyExternalCount > 0) {
      return {
        tone: (hasDangerPlatform ? "danger" : "warning") as StatusTone,
        label: driverMessage("m0064", [
          readyExternalCount,
          externalPresences.length,
        ]),
        description: driverMessage("m1248"),
      };
    }

    if (hasDangerPlatform || hasWarningPlatform) {
      return {
        tone: (hasDangerPlatform ? "danger" : "warning") as StatusTone,
        label: driverMessage("m0064", [
          readyExternalCount,
          externalPresences.length,
        ]),
        description: driverMessage("m0475"),
      };
    }

    return {
      tone: "neutral" as StatusTone,
      label: driverMessage("m0291"),
      description: driverMessage("m0475"),
    };
  }, [
    emptyExternalPlatformMessage,
    externalPresences.length,
    locale,
    platformLoadError,
    platformRows,
    readyExternalCount,
    reauthPlatforms.length,
  ]);

  const cockpitStatus = useMemo(() => {
    if (shiftFeatureEnabled === null || loadingShiftData) {
      return {
        dotColor: tokens.colors.warning,
        text: driverMessage("m0423"),
      };
    }

    if (taskSummary.activeTripTask) {
      return {
        dotColor: tokens.colors.success,
        text: driverMessage("m1351"),
      };
    }

    if (isDriverOnShift && ownedDispatchBlock === "incident_hold") {
      return {
        dotColor: tokens.colors.danger,
        text: driverMessage("m2038"),
      };
    }

    if (taskSummary.syncIssueCount > 0 || reauthPlatforms.length > 0) {
      return {
        dotColor: tokens.colors.warning,
        text: driverMessage("m1519"),
      };
    }

    if (taskSummary.pendingPlatformCount > 0) {
      return {
        dotColor: tokens.colors.warning,
        text: driverMessage("m1319"),
      };
    }

    if (taskSummary.actionRequiredTask) {
      return {
        dotColor: tokens.colors.brand,
        text: driverMessage("m0623"),
      };
    }

    if (isDriverOnShift) {
      if (ownedDispatchBlock === "busy_real_platform") {
        return {
          dotColor: tokens.colors.warning,
          text: driverMessage("m2040"),
        };
      }
      if (
        ownedDispatchBlock === "presence_blocked" ||
        ownedDispatchBlock === "uncertain"
      ) {
        return {
          dotColor: tokens.colors.warning,
          text: driverMessage("m2042"),
        };
      }
      return {
        dotColor: tokens.colors.success,
        text:
          readyExternalCount > 0
            ? driverMessage("m1842")
            : driverMessage("m1843"),
      };
    }

    if (mismatchedPlatforms.length > 0) {
      return {
        dotColor: tokens.colors.warning,
        text: driverMessage("m0382"),
      };
    }

    return {
      dotColor: tokens.colors.textMuted,
      text: driverMessage("m0111"),
    };
  }, [
    isDriverOnShift,
    loadingShiftData,
    locale,
    mismatchedPlatforms.length,
    ownedDispatchBlock,
    readyExternalCount,
    reauthPlatforms.length,
    shiftFeatureEnabled,
    taskSummary,
  ]);

  const handleRegister = async () => {
    const normalizedCode = registrationCode.trim();
    const normalizedContact = registrationContact.replace(/[\s()-]/g, "");
    if (!/^[0-9]{6}$/.test(normalizedCode)) {
      setProvisioningError(() => () => driverMessage("m1844"));
      return;
    }
    if (!/^(?:09|\+8869)[0-9]{8}$/.test(normalizedContact)) {
      setProvisioningError(() => () => driverMessage("m1845"));
      return;
    }

    setSubmitting(true);
    setProvisioningError(null);

    try {
      await registerDriverDevice(normalizedCode, normalizedContact, deviceLabel);
      setRegistrationCode("");
      setRegistrationContact("");
      setFlagsOk(null);
      setIdentityOk(null);
      setWorkspaceIssue(null);
    } catch (error) {
      setProvisioningError(() => () =>
        localizeDriverText(formatDriverRegistrationError(error)),
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleReinitializeIdentity = () => {
    setReady(false);
    setProvisioningError(null);

    setTimeout(() => {
      void initializeDriverIdentity()
        .catch((error: unknown) => {
          setProvisioningError(() => () =>
            formatDriverError(error, driverMessage("m1295")),
          );
        })
        .finally(() => setReady(true));
    }, 0);
  };

  const navigate = (route: WorkspaceRoute) => () => router.push(route);
  const notificationCount = taskSummary.urgentCount + reauthPlatforms.length;
  const pendingValue = String(taskSummary.pendingCount);
  const shiftKpiValue =
    shiftFeatureEnabled === null || loadingShiftData
      ? driverMessage("m0583")
      : shiftFeatureEnabled === false
        ? driverMessage("m0392")
        : shiftLoadError
          ? driverMessage("m0967")
          : isDriverOnShift
            ? driverMessage("m0083")
            : driverMessage("m0381");

  const nextAction = useMemo(() => {
    if (taskSummary.activeTripTask) {
      const task = taskSummary.activeTripTask;
      const routeSummary =
        task.pickupSummary && task.dropoffSummary
          ? `${task.pickupSummary} → ${task.dropoffSummary}`
          : task.pickupSummary ||
            task.dropoffSummary ||
            driverMessage("m0379");

      return {
        title: driverMessage("m1846"),
        meta: `${taskSourceLabel(task)} · ${routeSummary}`,
        primaryLabel: driverMessage("m0937"),
        primaryRoute: "/trip" as WorkspaceRoute,
        secondaryLabel: driverMessage("m0983"),
        secondaryRoute: "/jobs" as WorkspaceRoute,
      };
    }

    if (taskSummary.syncIssueTask) {
      const task = taskSummary.syncIssueTask;
      const primaryRoute =
        task.requiresReauth || reauthPlatforms.length > 0
          ? "/platform-presence"
          : "/jobs";
      return {
        title: driverMessage("m1218"),
        meta:
          task.syncIssueSummary?.trim() ||
          driverMessage("m0039", [task.platformDisplayName]),
        primaryLabel:
          primaryRoute === "/platform-presence"
            ? driverMessage("m0980")
            : driverMessage("m0990"),
        primaryRoute: primaryRoute as WorkspaceRoute,
        secondaryLabel:
          primaryRoute === "/platform-presence"
            ? driverMessage("m0983")
            : driverMessage("m1626"),
        secondaryRoute:
          primaryRoute === "/platform-presence"
            ? ("/jobs" as WorkspaceRoute)
            : ("/platform-presence" as WorkspaceRoute),
      };
    }

    if (taskSummary.actionRequiredTask) {
      const task = taskSummary.actionRequiredTask;
      return {
        title: driverMessage("m1621"),
        meta: driverMessage("m1847", [taskSourceLabel(task)]),
        primaryLabel: driverMessage("m0378"),
        primaryRoute: "/jobs" as WorkspaceRoute,
        secondaryLabel: driverMessage("m0979"),
        secondaryRoute: "/platform-presence" as WorkspaceRoute,
      };
    }

    if (taskSummary.awaitingPlatformTask) {
      return {
        title: driverMessage("m0982"),
        meta: driverMessage("m0465", [taskSummary.pendingPlatformCount]),
        primaryLabel: driverMessage("m0985"),
        primaryRoute: "/jobs" as WorkspaceRoute,
        secondaryLabel: driverMessage("m0318"),
        secondaryRoute: "/platform-presence" as WorkspaceRoute,
      };
    }

    if (
      shiftFeatureEnabled === true &&
      !loadingShiftData &&
      !shiftLoadError &&
      !isDriverOnShift
    ) {
      if (platformSummary?.driverSuppression?.onLeave === true) {
        return {
          title: driverMessage("m1583"),
          meta:
            ownedDispatchBlock === "incident_hold"
              ? driverMessage("m2037")
              : driverMessage("m2045"),
          primaryLabel: driverMessage("m0989"),
          primaryRoute: "/shift" as WorkspaceRoute,
          secondaryLabel: driverMessage("m0979"),
          secondaryRoute: "/platform-presence" as WorkspaceRoute,
        };
      }
      return {
        title: driverMessage("m1359"),
        meta:
          ownedDispatchBlock === "incident_hold"
            ? driverMessage("m2037")
            : ownedDispatchBlock === "busy_real_platform"
              ? driverMessage("m2039")
              : ownedDispatchBlock === "presence_blocked" ||
                  ownedDispatchBlock === "uncertain"
                ? driverMessage("m2046")
                : driverMessage("m1848"),
        primaryLabel: driverMessage("m0939"),
        primaryRoute: "/shift" as WorkspaceRoute,
        secondaryLabel: driverMessage("m0979"),
        secondaryRoute: "/platform-presence" as WorkspaceRoute,
      };
    }

    // Without bound platforms there is nothing to check here: fleet
    // dispatch needs no binding.
    if (externalPresences.length > 0 && readyExternalCount === 0) {
      return {
        title: driverMessage("m1849"),
        meta: driverMessage("m1850"),
        primaryLabel: driverMessage("m0979"),
        primaryRoute: "/platform-presence" as WorkspaceRoute,
        secondaryLabel: driverMessage("m0983"),
        secondaryRoute: "/jobs" as WorkspaceRoute,
      };
    }

    if (taskSummary.pendingCount > 0) {
      return {
        title: driverMessage("m0984"),
        meta: driverMessage("m0462", [taskSummary.pendingCount]),
        primaryLabel: driverMessage("m0377"),
        primaryRoute: "/jobs" as WorkspaceRoute,
        secondaryLabel: driverMessage("m0318"),
        secondaryRoute: "/platform-presence" as WorkspaceRoute,
      };
    }

    if (ownedDispatchBlock === "incident_hold") {
      return {
        title: driverMessage("m2032"),
        meta: driverMessage("m2037"),
        primaryLabel: driverMessage("m0983"),
        primaryRoute: "/jobs" as WorkspaceRoute,
        secondaryLabel: driverMessage("m0989"),
        secondaryRoute: "/shift" as WorkspaceRoute,
      };
    }

    if (platformSummary?.driverSuppression?.onLeave === true) {
      return {
        title: driverMessage("m2031"),
        meta: driverMessage("m2045"),
        primaryLabel: driverMessage("m0983"),
        primaryRoute: "/jobs" as WorkspaceRoute,
        secondaryLabel: driverMessage("m0989"),
        secondaryRoute: "/shift" as WorkspaceRoute,
      };
    }

    if (ownedDispatchBlock === "busy_real_platform") {
      return {
        title: driverMessage("m2031"),
        meta: driverMessage("m2039"),
        primaryLabel: driverMessage("m0983"),
        primaryRoute: "/jobs" as WorkspaceRoute,
        secondaryLabel: driverMessage("m0989"),
        secondaryRoute: "/shift" as WorkspaceRoute,
      };
    }

    if (
      ownedDispatchBlock === "presence_blocked" ||
      ownedDispatchBlock === "uncertain"
    ) {
      return {
        title: driverMessage("m1851"),
        meta: isDriverOnShift ? driverMessage("m2041") : driverMessage("m2046"),
        primaryLabel: driverMessage("m0983"),
        primaryRoute: "/jobs" as WorkspaceRoute,
        secondaryLabel: driverMessage("m0989"),
        secondaryRoute: "/shift" as WorkspaceRoute,
      };
    }

    return {
      title: driverMessage("m1851"),
      meta: driverMessage("m1852"),
      primaryLabel: driverMessage("m0983"),
      primaryRoute: "/jobs" as WorkspaceRoute,
      secondaryLabel: driverMessage("m0989"),
      secondaryRoute: "/shift" as WorkspaceRoute,
    };
  }, [
    externalPresences.length,
    isDriverOnShift,
    loadingShiftData,
    locale,
    ownedDispatchBlock,
    platformSummary?.driverSuppression?.onLeave,
    readyExternalCount,
    reauthPlatforms.length,
    shiftFeatureEnabled,
    shiftLoadError,
    taskSummary,
  ]);

  if (!ready) {
    return <LoadingState label={driverMessage("m0441")} />;
  }

  if (!provisioned) {
    const currentAuthState = getDriverAuthState();
    const isExpired = currentAuthState === "session_expired";
    const isRevoked = currentAuthState === "device_revoked";
    const isSuspended = currentAuthState === "driver_suspended";

    const badgeLabel =
      currentAuthState === "session_expired"
        ? driverAuthStrings.states.session_expired.badge
        : currentAuthState === "device_revoked"
          ? driverAuthStrings.states.device_revoked.badge
          : currentAuthState === "driver_suspended"
            ? driverAuthStrings.states.driver_suspended.badge
            : driverAuthStrings.states.not_provisioned.badge;

    const badgeVariant = isExpired
      ? "warning"
      : isRevoked || isSuspended
        ? "danger"
        : "info";

    const displayTitle =
      currentAuthState === "session_expired"
        ? driverAuthStrings.states.session_expired.title
        : currentAuthState === "device_revoked"
          ? driverAuthStrings.states.device_revoked.title
          : currentAuthState === "driver_suspended"
            ? driverAuthStrings.states.driver_suspended.title
            : driverAuthStrings.states.not_provisioned.title;

    const displayLead =
      currentAuthState === "session_expired"
        ? driverAuthStrings.states.session_expired.description
        : currentAuthState === "device_revoked"
          ? driverAuthStrings.states.device_revoked.description
          : currentAuthState === "driver_suspended"
            ? driverAuthStrings.states.driver_suspended.description
            : driverAuthStrings.states.not_provisioned.description;

    return (
      <AppScreen contentContainerStyle={styles.provisionContent}>
        {sessionLostSos ? (
          <WarningCallout
            tone="danger"
            iconName="warning"
            message={driverMessage("m1832")}
          />
        ) : null}
        <View style={styles.provisionHero}>
          <View style={styles.provisionHeroGlow} />
          <View style={styles.provisionHeader}>
            <BrandTile />
            <Text style={styles.provisionTitle} accessibilityRole="header">
              {displayTitle}
            </Text>
            <Text style={styles.provisionLead}>{displayLead}</Text>
            <View style={styles.devOverrideTag}>
              <StatusChip label={badgeLabel} variant={badgeVariant} />
              {hasDriverDevOverride() ? (
                <StatusChip label={driverMessage("m1375")} variant="info" />
              ) : null}
            </View>
          </View>
        </View>

        {/* The lead above already says what happened and what to do. */}
        <View style={styles.stepPanel}>
          <StepTimeline steps={driverActivationSteps} />
        </View>

        <View style={styles.formCard}>
          {provisioningError ? (
            <ErrorBanner message={localizeDriverText(provisioningError)} />
          ) : null}
          <FormField
            accessibilityLabel={driverMessage("m1853")}
            autoComplete="tel"
            editable={!submitting}
            helpText={driverMessage("m1854")}
            keyboardType="phone-pad"
            label={driverMessage("m1853")}
            onChangeText={setRegistrationContact}
            placeholder="0912 345 678"
            value={registrationContact}
          />
          <FormField
            accessibilityLabel={driverMessage("m1418")}
            autoComplete="one-time-code"
            autoCapitalize="none"
            autoCorrect={false}
            editable={!submitting}
            keyboardType="number-pad"
            label={driverMessage("m1855")}
            maxLength={6}
            onChangeText={(value) =>
              setRegistrationCode(value.replace(/[^0-9]/g, ""))
            }
            placeholder={driverMessage("m1856")}
            secureTextEntry
            style={styles.monoInput}
            value={registrationCode}
          />
          <FormField
            accessibilityHint={driverMessage("m0227")}
            accessibilityLabel={driverMessage("m1409")}
            editable={!submitting}
            helpText={driverMessage("m1615")}
            label={driverMessage("m1409")}
            onChangeText={setDeviceLabel}
            placeholder={driverStrings.onboarding.deviceNamePlaceholder}
            value={deviceLabel}
          />
          <ActionButton
            accessibilityHint={driverMessage("m1112")}
            accessibilityLabel={
              isExpired || isRevoked
                ? driverMessage("m1023")
                : driverMessage("m1336")
            }
            icon="shield-checkmark-outline"
            loading={submitting}
            onPress={() => {
              void handleRegister();
            }}
            title={
              submitting
                ? driverMessage("m1129")
                : isExpired || isRevoked
                  ? driverMessage("m1023")
                  : driverMessage("m1336")
            }
          />
        </View>

        {isRevoked ? null : (
          <WarningCallout
            message={
              isExpired ? driverMessage("m1857") : driverMessage("m1858")
            }
            tone={isExpired ? "warning" : "info"}
          />
        )}
      </AppScreen>
    );
  }

  if (flagsOk === null || identityOk === null) {
    return <LoadingState label={driverMessage("m0425")} />;
  }

  if (!flagsOk || !identityOk) {
    const resolvedWorkspaceIssue = localizeDriverText(workspaceIssue);
    return (
      <AppScreen contentContainerStyle={styles.degradeContent}>
        <View style={styles.degradeHero}>
          <View style={styles.degradeHeroIcon}>
            <Ionicons
              name="cloud-offline-outline"
              size={18}
              color={tokens.colors.warning}
            />
          </View>
          <View style={styles.degradeHeader}>
            <Text style={styles.degradeTitle}>{driverMessage("m1859")}</Text>
            <Text style={styles.degradeSubtitle}>{driverMessage("m1860")}</Text>
          </View>
        </View>

        <View style={styles.degradePanel}>
          {resolvedWorkspaceIssue ? (
            <ErrorBanner message={resolvedWorkspaceIssue} />
          ) : null}
          <ActionButton
            icon="refresh-outline"
            onPress={() => setRefreshSeed((current) => current + 1)}
            title={driverMessage("m1861")}
          />
          <ActionButton
            icon={identityOk ? "list-outline" : "person-circle-outline"}
            onPress={() => {
              if (identityOk) {
                router.push("/jobs");
                return;
              }

              handleReinitializeIdentity();
            }}
            style={styles.degradeSecondaryAction}
            title={
              identityOk ? driverMessage("m1862") : driverMessage("m1863")
            }
            variant="secondary"
          />
        </View>
      </AppScreen>
    );
  }

  const reauthPlatform =
    platformRows.find((row) => isPlatformReauthRequired(row.record)) ?? null;

  return (
    <AppScreen contentContainerStyle={styles.cockpitContent}>
      <View style={styles.cockpitHeader}>
        <View style={styles.cockpitGreetingBlock}>
          <Text style={styles.cockpitGreetingEyebrow}>
            {getTaipeiGreeting(undefined, locale)}
          </Text>
          <Text style={styles.cockpitGreetingLabel}>
            {driverMessage("m0105")}
          </Text>
          <View style={styles.cockpitStatusRow}>
            <View
              style={[
                styles.cockpitStatusDot,
                { backgroundColor: cockpitStatus.dotColor },
              ]}
            />
            <Text style={styles.cockpitStatusText}>{cockpitStatus.text}</Text>
          </View>
        </View>
        {/* No bell: it only opened SOS, which the footer link already does. */}
      </View>

      <HeroCard
        title={nextAction.title}
        meta={nextAction.meta}
        primaryLabel={nextAction.primaryLabel}
        secondaryLabel={nextAction.secondaryLabel}
        onPrimaryPress={navigate(nextAction.primaryRoute)}
        onSecondaryPress={navigate(nextAction.secondaryRoute)}
      />

      <View style={styles.kpiRow}>
        <KpiTile
          iconName="alert-circle-outline"
          label={driverMessage("m0958")}
          tone={notificationCount > 0 ? "warning" : "brand"}
          value={String(notificationCount)}
        />
        <KpiTile
          iconName="time-outline"
          label={driverMessage("m1077")}
          tone={isDriverOnShift ? "success" : "neutral"}
          value={shiftKpiValue}
        />
        <KpiTile
          iconName="swap-horizontal-outline"
          label={driverMessage("m0118")}
          tone={readyExternalCount > 0 ? "success" : "neutral"}
          unit={
            externalPresences.length > 0
              ? `/ ${externalPresences.length}`
              : undefined
          }
          value={String(readyExternalCount)}
        />
      </View>

      <View style={styles.readinessStack}>
        <AuthorityBanner
          authorityLabel={ownedReadiness.label}
          description={ownedReadiness.description}
          icon="shield-checkmark-outline"
          title={driverMessage("m1740")}
          tone={
            ownedReadiness.tone === "danger"
              ? "danger"
              : ownedReadiness.tone === "success"
                ? "owned"
                : "warning"
          }
        />
        <AuthorityBanner
          authorityLabel={externalReadiness.label}
          description={externalReadiness.description}
          icon="swap-horizontal-outline"
          title={driverMessage("m0294")}
          tone={
            externalReadiness.tone === "danger"
              ? "danger"
              : externalReadiness.tone === "warning"
                ? "warning"
                : "platform"
          }
        />
      </View>

      {reauthPlatform ? (
        <ReauthAlert
          actionLabel={driverMessage("m1216")}
          description={driverMessage("m1166")}
          onPress={navigate("/platform-presence")}
          title={driverMessage("m0063", [reauthPlatform.displayName])}
        />
      ) : null}

      {taskSummary.syncIssueCount > 0 ? (
        <WarningCallout
          iconName="warning-outline"
          message={driverMessage("m0464", [taskSummary.syncIssueCount])}
          tone="danger"
        />
      ) : null}

      {taskSummary.pendingPlatformCount > 0 ? (
        <WarningCallout
          iconName="time-outline"
          message={driverMessage("m0622", [taskSummary.pendingPlatformCount])}
          tone="info"
        />
      ) : null}

      {taskFallbackMode ? (
        <WarningCallout
          iconName="cloud-offline-outline"
          message={driverMessage("m1818")}
          tone="info"
        />
      ) : null}

      {taskLoadError ? (
        <WarningCallout
          iconName="list-outline"
          message={localizeDriverText(taskLoadError)}
          tone="warning"
        />
      ) : null}

      {platformLoadError ? (
        <WarningCallout
          iconName="cloud-offline-outline"
          message={localizeDriverText(platformLoadError)}
          tone="warning"
        />
      ) : null}

      {mismatchedPlatforms.length > 0 &&
      !isDriverOnShift &&
      !shiftLoadError &&
      !loadingShiftData ? (
        <WarningCallout
          iconName="power-outline"
          message={driverMessage("m1138", [mismatchedPlatforms.length])}
        />
      ) : null}

      <View style={styles.section}>
        <View style={styles.sectionHeader}>
          <View>
            <Text style={styles.sectionEyebrow}>
              {driverStrings.onboarding.platformSectionEyebrow}
            </Text>
            <Text style={styles.sectionTitle}>
              {driverStrings.onboarding.platformSectionTitle}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            onPress={navigate("/platform-presence")}
          >
            <Text style={styles.sectionAction}>
              {driverStrings.onboarding.seeAll}
            </Text>
          </Pressable>
        </View>

        {platformRows.length > 0 ? (
          <View style={styles.platformList}>
            {platformRows.map((platformRow, index) => (
              <PlatformRow
                key={platformRow.record.platformCode}
                displayName={platformRow.displayName}
                isLast={index === platformRows.length - 1}
                onPress={navigate("/platform-presence")}
                record={platformRow.record}
                statusLabel={platformRow.statusLabel}
                statusVariant={toneToStatusVariant(platformRow.tone)}
                subtitle={platformRow.subtitle}
              />
            ))}
          </View>
        ) : (
          <WarningCallout
            iconName="swap-horizontal-outline"
            message={emptyExternalPlatformMessage}
            tone="info"
          />
        )}
      </View>

      <View style={styles.quickSection}>
        <View style={styles.sectionHeader}>
          <View>
            <Text style={styles.sectionEyebrow}>
              {driverStrings.onboarding.quickLinksEyebrow}
            </Text>
            <Text style={styles.sectionTitle}>
              {driverStrings.onboarding.quickLinksTitle}
            </Text>
          </View>
        </View>
        <View style={styles.quickGrid}>
          <QuickTile
            helper={driverMessage("m0054", [pendingValue])}
            iconName="briefcase-outline"
            label={driverStrings.onboarding.quickLinkLabels.jobs}
            tone="brand"
            onPress={navigate("/jobs")}
          />
          <QuickTile
            helper={driverStrings.onboarding.quickLinkHelpers.trip}
            iconName="navigate-outline"
            label={driverStrings.onboarding.quickLinkLabels.trip}
            tone="brand"
            onPress={navigate("/trip")}
          />
          <QuickTile
            helper={driverStrings.onboarding.quickLinkHelpers.platform}
            iconName="swap-horizontal-outline"
            label={driverStrings.onboarding.quickLinkLabels.platform}
            tone="brand"
            onPress={navigate("/platform-presence")}
          />
          <QuickTile
            helper={driverStrings.onboarding.quickLinkHelpers.shift}
            iconName="time-outline"
            label={driverStrings.onboarding.quickLinkLabels.shift}
            tone="brand"
            onPress={navigate("/shift")}
          />
          <QuickTile
            helper={driverStrings.onboarding.quickLinkHelpers.earnings}
            iconName="cash-outline"
            label={driverStrings.onboarding.quickLinkLabels.earnings}
            tone="brand"
            onPress={navigate("/earnings")}
          />
          <QuickTile
            helper={driverStrings.onboarding.quickLinkHelpers.settings}
            iconName="settings-outline"
            label={driverStrings.onboarding.quickLinkLabels.settings}
            tone="brand"
            onPress={navigate("/settings")}
          />
        </View>
      </View>

      <View style={styles.footerLinks}>
        <Pressable
          accessibilityRole="button"
          onPress={navigate("/sos")}
          style={({ pressed }) => [
            styles.footerLink,
            pressed ? styles.footerLinkPressed : null,
          ]}
        >
          <Ionicons
            name="alert-circle-outline"
            size={14}
            color={tokens.colors.textMuted}
          />
          <Text style={styles.footerLinkText}>
            {driverStrings.onboarding.footerActions.sos}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          onPress={() => setRefreshSeed((current) => current + 1)}
          style={({ pressed }) => [
            styles.footerLink,
            pressed ? styles.footerLinkPressed : null,
          ]}
        >
          <Ionicons
            name="refresh-outline"
            size={14}
            color={tokens.colors.textMuted}
          />
          <Text style={styles.footerLinkText}>
            {driverStrings.onboarding.footerActions.refresh}
          </Text>
        </Pressable>
      </View>
    </AppScreen>
  );
}

const styles = StyleSheet.create({
  loadingState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: tokens.spacing[24],
    gap: tokens.spacing[16],
  },
  loadingPanel: {
    minWidth: 220,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: tokens.spacing[20],
    paddingVertical: tokens.spacing[24],
    gap: tokens.spacing[12],
    backgroundColor: tokens.colors.surface,
    borderWidth: 1,
    borderColor: tokens.colors.border,
    borderRadius: tokens.radius.xl,
    ...tokens.shadows.sm,
  },
  loadingLabel: {
    ...tokens.type.body,
    color: tokens.colors.textBody,
    textAlign: "center",
  },

  // Provisioning screen
  provisionContent: {
    paddingTop: tokens.spacing[12],
    gap: tokens.spacing[20],
  },
  provisionHero: {
    position: "relative",
    overflow: "hidden",
    borderRadius: 24,
    backgroundColor: tokens.colors.surface,
    borderWidth: 1,
    borderColor: tokens.colors.border,
    ...tokens.shadows.sm,
  },
  provisionHeroGlow: {
    position: "absolute",
    top: -48,
    right: -40,
    width: 180,
    height: 180,
    borderRadius: 90,
    backgroundColor: tokens.colors.brandBg,
  },
  provisionHeader: {
    paddingHorizontal: tokens.spacing[20],
    paddingVertical: tokens.spacing[20],
    gap: tokens.spacing[8],
  },
  provisionTitle: {
    ...tokens.type.screenTitle,
    color: tokens.colors.textStrong,
    marginTop: tokens.spacing[12],
  },
  provisionLead: {
    ...tokens.type.body,
    color: tokens.colors.textMuted,
    marginTop: tokens.spacing[4],
    lineHeight: 22,
  },
  devOverrideTag: {
    marginTop: tokens.spacing[4],
    flexDirection: "row",
  },
  stepPanel: {
    backgroundColor: tokens.colors.surface,
    borderWidth: 1,
    borderColor: tokens.colors.border,
    borderRadius: tokens.radius.xl,
    paddingHorizontal: tokens.spacing[16],
    paddingVertical: tokens.spacing[16],
    ...tokens.shadows.sm,
  },
  brandTile: {
    width: 44,
    height: 44,
    borderRadius: 12,
    backgroundColor: tokens.colors.brand,
    alignItems: "center",
    justifyContent: "center",
    ...tokens.shadows.sm,
  },
  brandTileLabel: {
    color: tokens.colors.textInverse,
    fontWeight: "800",
    fontSize: 18,
    letterSpacing: 0.5,
  },

  stepList: {
    paddingHorizontal: tokens.spacing[4],
  },
  stepRow: {
    flexDirection: "row",
    gap: tokens.spacing[12],
  },
  stepIndicatorColumn: {
    alignItems: "center",
    width: 28,
  },
  stepIndicator: {
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  stepIndicatorActive: {
    backgroundColor: tokens.colors.brand,
    borderColor: tokens.colors.brand,
  },
  stepIndicatorPending: {
    backgroundColor: tokens.colors.surfaceLo,
    borderColor: tokens.colors.border,
  },
  stepIndicatorTextActive: {
    color: tokens.colors.textInverse,
    fontWeight: "700",
    fontSize: 11,
  },
  stepIndicatorTextPending: {
    color: tokens.colors.textDim,
    fontWeight: "700",
    fontSize: 11,
  },
  stepConnector: {
    flex: 1,
    width: 1.5,
    backgroundColor: tokens.colors.border,
    marginTop: 4,
    minHeight: 20,
  },
  stepBody: {
    flex: 1,
    paddingTop: 2,
    paddingBottom: tokens.spacing[16],
  },
  stepTitle: {
    ...tokens.type.bodyStrong,
    color: tokens.colors.textStrong,
  },
  stepTitlePending: {
    color: tokens.colors.textMuted,
  },
  stepDescription: {
    ...tokens.type.small,
    color: tokens.colors.textDim,
    marginTop: 2,
  },

  formCard: {
    backgroundColor: tokens.colors.surface,
    borderWidth: 1,
    borderColor: tokens.colors.border,
    borderRadius: tokens.radius.lg,
    padding: tokens.spacing[16],
    gap: tokens.spacing[12],
    ...tokens.shadows.sm,
  },
  monoInput: {
    fontVariant: ["tabular-nums"],
  },

  warningCallout: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: tokens.spacing[8],
    padding: tokens.spacing[12],
    backgroundColor: tokens.colors.warningBg,
    borderColor: `${tokens.colors.warning}40`,
    borderWidth: 1,
    borderRadius: tokens.radius.md,
  },
  warningCalloutIcon: {
    marginTop: 2,
  },
  warningCalloutText: {
    ...tokens.type.small,
    color: tokens.colors.warning,
    flex: 1,
    lineHeight: 18,
  },

  // Workspace cockpit
  cockpitContent: {
    paddingTop: tokens.spacing[12],
    gap: tokens.spacing[16],
  },
  cockpitHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  cockpitGreetingBlock: {
    flex: 1,
  },
  cockpitGreetingEyebrow: {
    ...tokens.type.label,
    color: tokens.colors.textMuted,
  },
  cockpitGreetingLabel: {
    ...tokens.type.display,
    fontSize: 26,
    color: tokens.colors.textStrong,
    marginTop: 2,
  },
  cockpitStatusRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing[8],
    marginTop: 4,
  },
  cockpitStatusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: tokens.colors.success,
  },
  cockpitStatusText: {
    ...tokens.type.small,
    color: tokens.colors.textMuted,
  },

  heroCard: {
    backgroundColor: tokens.colors.brand,
    borderRadius: 18,
    padding: tokens.spacing[16],
    overflow: "hidden",
    ...tokens.shadows.md,
  },
  heroGlow: {
    position: "absolute",
    top: -30,
    right: -20,
    width: 160,
    height: 160,
    borderRadius: 80,
    backgroundColor: "rgba(255,255,255,0.07)",
  },
  heroEyebrowRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  heroEyebrowDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: tokens.colors.textInverse,
  },
  heroEyebrowText: {
    ...tokens.type.micro,
    color: tokens.colors.textInverse,
    opacity: 0.9,
  },
  heroTitle: {
    fontSize: 22,
    lineHeight: 28,
    fontWeight: "700",
    letterSpacing: -0.3,
    color: tokens.colors.textInverse,
    marginTop: 6,
  },
  heroMeta: {
    ...tokens.type.small,
    color: tokens.colors.textInverse,
    opacity: 0.85,
    marginTop: 4,
  },
  heroActionRow: {
    flexDirection: "row",
    gap: tokens.spacing[8],
    marginTop: tokens.spacing[16],
  },
  heroPrimaryButton: {
    backgroundColor: tokens.colors.surface,
    borderRadius: 12,
    paddingHorizontal: tokens.spacing[16],
    paddingVertical: tokens.spacing[8],
    flexDirection: "row",
    alignItems: "center",
  },
  heroPrimaryButtonPressed: {
    opacity: 0.85,
  },
  heroPrimaryLabel: {
    ...tokens.type.label,
    color: tokens.colors.brand,
    fontWeight: "700",
  },
  heroButtonIcon: {
    marginRight: 6,
  },
  heroSecondaryButton: {
    borderRadius: 12,
    paddingHorizontal: tokens.spacing[16],
    paddingVertical: tokens.spacing[8],
    backgroundColor: "rgba(255,255,255,0.15)",
    flexDirection: "row",
    alignItems: "center",
  },
  heroSecondaryButtonPressed: {
    opacity: 0.7,
  },
  heroSecondaryLabel: {
    ...tokens.type.label,
    color: tokens.colors.textInverse,
    fontWeight: "600",
  },

  kpiRow: {
    flexDirection: "row",
    gap: tokens.spacing[8],
  },
  kpiTile: {
    flex: 1,
    backgroundColor: tokens.colors.surface,
    borderWidth: 1,
    borderColor: tokens.colors.border,
    borderRadius: 14,
    padding: tokens.spacing[12],
    gap: 6,
  },
  kpiIcon: {
    width: 28,
    height: 28,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  kpiLabel: {
    ...tokens.type.micro,
    color: tokens.colors.textMuted,
    marginTop: 2,
  },
  kpiValueRow: {
    flexDirection: "row",
    alignItems: "baseline",
    gap: 2,
  },
  kpiValue: {
    ...tokens.type.sectionTitle,
    color: tokens.colors.textStrong,
  },
  kpiUnit: {
    ...tokens.type.micro,
    color: tokens.colors.textMuted,
  },
  readinessStack: {
    gap: tokens.spacing[8],
  },

  reauthCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing[12],
    padding: tokens.spacing[12],
    backgroundColor: tokens.colors.warningBg,
    borderColor: `${tokens.colors.warning}40`,
    borderWidth: 1,
    borderRadius: 14,
  },
  reauthIcon: {
    width: 32,
    height: 32,
    borderRadius: 10,
    backgroundColor: `${tokens.colors.warning}25`,
    alignItems: "center",
    justifyContent: "center",
  },
  reauthBody: {
    flex: 1,
  },
  reauthTitle: {
    ...tokens.type.bodyStrong,
    color: tokens.colors.warning,
    fontSize: 13,
  },
  reauthDescription: {
    ...tokens.type.small,
    color: tokens.colors.textMuted,
    marginTop: 1,
  },
  reauthAction: {
    backgroundColor: tokens.colors.warning,
    paddingHorizontal: tokens.spacing[12],
    paddingVertical: 8,
    borderRadius: 999,
  },
  reauthActionPressed: {
    opacity: 0.85,
  },
  reauthActionLabel: {
    ...tokens.type.label,
    color: tokens.colors.textInverse,
    fontWeight: "700",
    fontSize: 12,
  },

  section: {
    backgroundColor: tokens.colors.surface,
    borderWidth: 1,
    borderColor: tokens.colors.border,
    borderRadius: 14,
    padding: tokens.spacing[16],
    ...tokens.shadows.sm,
  },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: tokens.spacing[12],
  },
  sectionEyebrow: {
    ...tokens.type.micro,
    color: tokens.colors.textMuted,
    marginBottom: 4,
  },
  sectionTitle: {
    ...tokens.type.sectionTitle,
    color: tokens.colors.textStrong,
  },
  sectionAction: {
    ...tokens.type.label,
    color: tokens.colors.brand,
    fontWeight: "600",
  },

  platformList: {
    gap: 0,
  },
  platformRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: tokens.spacing[12],
    gap: tokens.spacing[12],
  },
  platformRowDivider: {
    borderBottomWidth: 1,
    borderBottomColor: tokens.colors.border,
  },
  platformBody: {
    flex: 1,
  },
  platformNameRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing[8],
  },
  platformSub: {
    ...tokens.type.small,
    color: tokens.colors.textMuted,
    marginTop: 2,
  },
  platformControls: {
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing[8],
    flexWrap: "wrap",
    justifyContent: "flex-end",
  },

  quickGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: tokens.spacing[8],
  },
  quickSection: {
    backgroundColor: tokens.colors.surface,
    borderWidth: 1,
    borderColor: tokens.colors.border,
    borderRadius: 14,
    padding: tokens.spacing[16],
    ...tokens.shadows.sm,
  },
  quickTile: {
    flexBasis: "48%",
    flexGrow: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing[12],
    padding: tokens.spacing[12],
    backgroundColor: tokens.colors.surface,
    borderWidth: 1,
    borderColor: tokens.colors.border,
    borderRadius: 12,
  },
  quickTilePressed: {
    backgroundColor: tokens.colors.surfaceLo,
  },
  quickTileIcon: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  quickTileBody: {
    flex: 1,
    minWidth: 0,
  },
  quickTileLabel: {
    ...tokens.type.bodyStrong,
    color: tokens.colors.textStrong,
    fontSize: 13,
  },
  quickTileHelper: {
    ...tokens.type.micro,
    color: tokens.colors.textMuted,
    marginTop: 2,
    textTransform: "none",
    letterSpacing: 0,
  },

  footerLinks: {
    flexDirection: "row",
    justifyContent: "center",
    gap: tokens.spacing[16],
    paddingVertical: tokens.spacing[8],
  },
  footerLink: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: tokens.spacing[8],
    paddingVertical: 4,
  },
  footerLinkPressed: {
    opacity: 0.6,
  },
  footerLinkText: {
    ...tokens.type.small,
    color: tokens.colors.textMuted,
  },

  // Degraded view
  degradeContent: {
    paddingTop: tokens.spacing[16],
    gap: tokens.spacing[16],
  },
  degradeHero: {
    backgroundColor: tokens.colors.surface,
    borderWidth: 1,
    borderColor: tokens.colors.border,
    borderRadius: 20,
    padding: tokens.spacing[16],
    gap: tokens.spacing[12],
    ...tokens.shadows.sm,
  },
  degradeHeroIcon: {
    width: 36,
    height: 36,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: tokens.colors.warningBg,
  },
  degradeHeader: {
    gap: tokens.spacing[8],
  },
  degradeTitle: {
    ...tokens.type.screenTitle,
    color: tokens.colors.textStrong,
  },
  degradeSubtitle: {
    ...tokens.type.body,
    color: tokens.colors.textMuted,
  },
  degradePanel: {
    backgroundColor: tokens.colors.surface,
    borderWidth: 1,
    borderColor: tokens.colors.border,
    borderRadius: 20,
    padding: tokens.spacing[16],
    gap: tokens.spacing[12],
    ...tokens.shadows.sm,
  },
  degradeSecondaryAction: {
    marginTop: 0,
  },
});
