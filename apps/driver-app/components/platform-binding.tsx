import React, { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  StyleSheet,
  Text,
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
} from "@drts/contracts";
import { ErrorBanner } from "@/components/ui/ErrorBanner";
import { StatusChip } from "@/components/ui/StatusChip";
import { Tokens } from "@/components/ui/tokens";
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
  isRealPlatformPresence,
  type PlatformPresenceViewRecord,
} from "@/lib/platform-presence-view";

interface PlatformBindingProps {
  showSectionTitle?: boolean;
}

function getPlatformDisplayName(record: PlatformPresenceRecord): string {
  return (
    PLATFORM_CODE_REGISTRY[record.platformCode]?.displayName ??
    record.platformCode
  );
}

// Only the forwarder sandbox has a backend-confirmed bind/unbind flow today;
// other platform codes have no adapter wired to confirm an account, so they
// stay read-only here.
function isBindablePlatform(platformCode: PlatformCode): boolean {
  return platformCode === PLATFORM_CODE_FORWARDER_SANDBOX;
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
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | (() => string) | null>(
    null,
  );
  const [pendingPlatformCode, setPendingPlatformCode] =
    useState<PlatformCode | null>(null);
  const [stalePlatformCode, setStalePlatformCode] =
    useState<PlatformCode | null>(null);
  const [actionError, setActionError] = useState<
    string | (() => string) | null
  >(null);
  const mountedRef = useRef(true);
  const requestEpochRef = useRef(0);

  const refreshSummary = async () => {
    const requestId = ++requestEpochRef.current;
    try {
      const summary = await getDriverClient().getPlatformPresence();
      if (!mountedRef.current || requestId !== requestEpochRef.current) {
        return;
      }
      setPresences(mergeSummaryPresences(summary));
      setAdapterStatuses(summary.adapterStatuses ?? []);
      setStalePlatformCode(null);
      setLoadError(null);
    } catch (error) {
      if (!mountedRef.current || requestId !== requestEpochRef.current) {
        return;
      }
      setLoadError(() => () =>
        driverMessage("m1736", [
          formatDriverError(error, driverMessage("m1010")),
        ]),
      );
    } finally {
      if (mountedRef.current && requestId === requestEpochRef.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    void refreshSummary();
    return () => {
      mountedRef.current = false;
      ++requestEpochRef.current;
    };
  }, []);

  const reconcilePresenceRecord = (
    updated: PlatformPresenceRecord | undefined,
    platformCode: PlatformCode,
  ) => {
    if (!updated || typeof updated !== "object" || !updated.platformCode) {
      setStalePlatformCode(platformCode);
      return;
    }
    setPresences((prev) => {
      const index = prev.findIndex(
        (item) => item.platformCode === updated.platformCode,
      );
      if (index === -1) {
        return [...prev, updated];
      }
      const next = [...prev];
      next[index] = updated;
      return next;
    });
    setStalePlatformCode(null);
  };

  const runPresenceMutation = async (
    platformCode: PlatformCode,
    endpoint: "/api/platform-presence/bind" | "/api/platform-presence/unbind",
    failureMessageKey: "m2026" | "m2027",
  ) => {
    ++requestEpochRef.current;
    setPendingPlatformCode(platformCode);
    setActionError(null);
    let updated: PlatformPresenceRecord | undefined;
    try {
      updated = await getDriverClient().post<PlatformPresenceRecord>(
        endpoint,
        { body: { platformCode } },
      );
    } catch (error) {
      if (!mountedRef.current) return;
      setActionError(() => () =>
        driverMessage(failureMessageKey, [
          formatDriverError(error, driverMessage("m1010")),
        ]),
      );
      setPendingPlatformCode(null);
      return;
    }

    if (!mountedRef.current) return;
    ++requestEpochRef.current;
    reconcilePresenceRecord(updated, platformCode);
    setPendingPlatformCode(null);
    await refreshSummary();
  };

  const handleBind = (platformCode: PlatformCode) =>
    runPresenceMutation(platformCode, "/api/platform-presence/bind", "m2026");

  const handleUnbind = (platformCode: PlatformCode) =>
    runPresenceMutation(platformCode, "/api/platform-presence/unbind", "m2027");

  if (loading) {
    return (
      <View style={styles.loadingRow}>
        <ActivityIndicator size="small" />
        <Text style={styles.loadingText}>{driverMessage("m1455")}</Text>
      </View>
    );
  }

  const adapterStatusMap = new Map(
    (adapterStatuses ?? []).map((item) => [item.platformCode, item]),
  );
  const rows = [...presences]
    .filter(
      (record) =>
        isRealPlatformPresence(record) ||
        (record.bindingState === "not_bound" &&
          isBindablePlatform(record.platformCode)),
    )
    .map((record) => {
      const adapterStatus = adapterStatusMap.get(record.platformCode);
      const isBusy = record.status === "busy";
      const isNotBound = record.bindingState === "not_bound" && !isBusy;
      const isIncidentHold = record.bindingState === "incident_hold";
      const canReceive = canAcceptOrders(record, adapterStatus);
      const bound = Boolean(record.accountId?.trim());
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
        bindable: isBindablePlatform(record.platformCode),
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

  return (
    <View>
      {showSectionTitle ? (
        <Text style={styles.sectionTitle}>{driverMessage("m0351")}</Text>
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
          bindable,
          bound,
        }) => {
          const pending = pendingPlatformCode === record.platformCode;
          const buttonDisabled =
            pending || stalePlatformCode === record.platformCode;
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
              {reasons.length > 0 ? (
                <Text style={styles.bindingReasons}>
                  {reasons.join(driverMessage("m1739"))}
                </Text>
              ) : null}
              {bindable ? (
                <TouchableOpacity
                  accessibilityRole="button"
                  disabled={buttonDisabled}
                  onPress={() =>
                    void (bound
                      ? handleUnbind(record.platformCode)
                      : handleBind(record.platformCode))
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
            </View>
          );
        },
      )}

      {hasNonBindablePlatform ? (
        <Text style={styles.contactNote}>
          {hasBindablePlatform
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
});
