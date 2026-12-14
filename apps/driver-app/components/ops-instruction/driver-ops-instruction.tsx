import { useEffect, useState } from "react";
import type {
  ActionReceipt,
  DriverMatchingSuppression,
  DriverOpsInstruction,
  ResourceActionDescriptor,
  UiRefreshMetadata,
  UnifiedDriverTaskView,
} from "@drts/contracts";
import { StyleSheet, Text, View } from "react-native";

import {
  Banner,
  Btn,
  Card,
  Pill,
  driverCanvasTheme,
} from "@/components/canvas-primitives";
import { useDriverLocale } from "../../lib/driver-locale-context";
import {
  driverMessage,
  formatDriverDate,
} from "../../lib/locale-presentation";

export function getAuthorizedTaskActionDescriptor(
  task:
    | Pick<UnifiedDriverTaskView, "orderDomain" | "availableActions">
    | null
    | undefined,
  action: string,
): ResourceActionDescriptor | null {
  if (!task || !Array.isArray(task.availableActions)) {
    return null;
  }
  const normalized = action.trim().toLowerCase();
  return (
    task.availableActions.find(
      (item) => item.action.trim().toLowerCase() === normalized,
    ) ?? null
  );
}

/**
 * Authorizes a forwarded-task action ONLY when the backend explicitly
 * attaches an enabled `ResourceActionDescriptor`. Missing or disabled
 * descriptors always reject the action.
 */
export function isForwardedTaskActionAuthorized(
  task:
    | Pick<UnifiedDriverTaskView, "orderDomain" | "availableActions">
    | null
    | undefined,
  action: string,
): boolean {
  if (!task || task.orderDomain !== "forwarded") {
    return false;
  }
  const descriptor = getAuthorizedTaskActionDescriptor(task, action);
  return Boolean(descriptor && descriptor.enabled);
}

export function resolveEffectiveRefreshMetadata(
  refresh: UiRefreshMetadata | null | undefined,
  fallbackGeneratedAt?: string | null,
  nowMs: number = Date.now(),
): UiRefreshMetadata {
  const generatedAt =
    refresh?.generatedAt?.trim() ||
    fallbackGeneratedAt?.trim() ||
    new Date(nowMs).toISOString();
  const staleAfterMs =
    typeof refresh?.staleAfterMs === "number" &&
    Number.isFinite(refresh.staleAfterMs) &&
    refresh.staleAfterMs > 0
      ? refresh.staleAfterMs
      : 15_000;
  const generatedMs = Date.parse(generatedAt);
  const expired = Number.isFinite(generatedMs)
    ? nowMs - generatedMs > staleAfterMs
    : false;
  const rawFreshness = refresh?.dataFreshness ?? "unknown";
  const dataFreshness: UiRefreshMetadata["dataFreshness"] =
    rawFreshness === "fresh" && expired ? "stale" : rawFreshness;

  return {
    generatedAt,
    staleAfterMs,
    dataFreshness,
    source: refresh?.source ?? "live",
    ...(refresh?.lastSuccessfulRefreshAt !== undefined
      ? { lastSuccessfulRefreshAt: refresh.lastSuccessfulRefreshAt }
      : {}),
    ...(refresh?.nextSuggestedRefreshAt !== undefined
      ? { nextSuggestedRefreshAt: refresh.nextSuggestedRefreshAt }
      : {}),
    ...(refresh?.refreshReason !== undefined
      ? { refreshReason: refresh.refreshReason }
      : {}),
  };
}

export function isUiRefreshStaleOrCached(
  refresh: UiRefreshMetadata | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!refresh) {
    return false;
  }
  if (refresh.source === "cache" || refresh.source === "static") {
    return true;
  }
  const effective = resolveEffectiveRefreshMetadata(refresh, null, nowMs);
  return (
    effective.dataFreshness === "stale" ||
    effective.dataFreshness === "degraded" ||
    effective.dataFreshness === "unknown"
  );
}

export function isUiRefreshConfirmedFresh(
  refresh: UiRefreshMetadata | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!refresh) {
    return false;
  }
  if (refresh.source === "cache" || refresh.source === "static") {
    return false;
  }
  const generatedAt = refresh.generatedAt?.trim();
  if (!generatedAt || !Number.isFinite(Date.parse(generatedAt))) {
    return false;
  }
  const effective = resolveEffectiveRefreshMetadata(refresh, null, nowMs);
  return effective.dataFreshness === "fresh";
}

export function getUiRefreshRemainingFreshMs(
  refresh: UiRefreshMetadata | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  if (!refresh || refresh.source === "cache") {
    return null;
  }
  const freshness = refresh.dataFreshness ?? "unknown";
  if (freshness !== "fresh") {
    return null;
  }
  const staleAfterMs = refresh.staleAfterMs;
  const generatedMs = Date.parse(refresh.generatedAt);
  if (
    typeof staleAfterMs !== "number" ||
    !Number.isFinite(staleAfterMs) ||
    staleAfterMs <= 0 ||
    !Number.isFinite(generatedMs)
  ) {
    return null;
  }
  const remaining = generatedMs + staleAfterMs - nowMs + 1;
  return remaining > 0 ? remaining : 0;
}

function getFreshnessLabel(
  freshness: UiRefreshMetadata["dataFreshness"],
): string {
  switch (freshness) {
    case "fresh":
      return driverMessage("m2079");
    case "stale":
      return driverMessage("m2080");
    case "degraded":
      return driverMessage("m2081");
    default:
      return driverMessage("m2082");
  }
}

function getSourceLabel(source: UiRefreshMetadata["source"]): string {
  switch (source) {
    case "cache":
      return driverMessage("m2100");
    case "sandbox":
      return driverMessage("m2101");
    case "static":
      return driverMessage("m2102");
    case "live":
    default:
      return driverMessage("m2099");
  }
}

export function DriverRefreshMetadataBar({
  refresh,
  fallbackGeneratedAt,
  testID = "driver-refresh-metadata-bar",
}: {
  refresh: UiRefreshMetadata | null | undefined;
  fallbackGeneratedAt?: string | null;
  testID?: string;
}) {
  useDriverLocale();
  const [, setExpiryTick] = useState(0);
  useEffect(() => {
    const remaining = getUiRefreshRemainingFreshMs(refresh, Date.now());
    if (remaining === null || remaining <= 0) {
      return;
    }
    const timer = setTimeout(() => {
      setExpiryTick((tick) => tick + 1);
    }, remaining);
    return () => clearTimeout(timer);
  }, [
    refresh?.generatedAt,
    refresh?.staleAfterMs,
    refresh?.dataFreshness,
    refresh?.source,
  ]);
  if (!refresh && !fallbackGeneratedAt) {
    return null;
  }
  const resolved = resolveEffectiveRefreshMetadata(refresh, fallbackGeneratedAt);
  const tone =
    resolved.dataFreshness === "fresh"
      ? "success"
      : resolved.dataFreshness === "degraded"
        ? "danger"
        : "warn";

  return (
    <View testID={testID} style={styles.refreshBar}>
      <Pill theme={driverCanvasTheme} tone={tone} dot>
        {getFreshnessLabel(resolved.dataFreshness)}
      </Pill>
      <Text style={styles.refreshText}>
        {driverMessage("m2078", [
          formatDriverDate(resolved.generatedAt) || resolved.generatedAt,
          getFreshnessLabel(resolved.dataFreshness),
          getSourceLabel(resolved.source),
        ])}
      </Text>
    </View>
  );
}

export function DriverMatchingSuppressionBanner({
  suppressions,
  testID = "driver-matching-suppression-banner",
}: {
  suppressions: readonly DriverMatchingSuppression[] | null | undefined;
  testID?: string;
}) {
  useDriverLocale();
  const active = (suppressions ?? []).filter(
    (item) => item.status === "active",
  );
  if (active.length === 0) {
    return null;
  }

  return (
    <View testID={testID} style={styles.stack}>
      {active.map((item) => (
        <Banner
          key={item.suppressionId}
          theme={driverCanvasTheme}
          tone={item.reason === "incident_hold" ? "danger" : "warn"}
          title={`${driverMessage("m2076")} · ${item.reason}`}
          body={
            <View style={styles.metaStack}>
              <Text style={styles.bodyText}>{item.reasonMessage}</Text>
              {item.expiresAt ? (
                <Text style={styles.metaText}>
                  {driverMessage("m2087", [
                    formatDriverDate(item.expiresAt) || item.expiresAt,
                  ])}
                </Text>
              ) : null}
              {item.auditId ? (
                <Text style={styles.metaText}>
                  {driverMessage("m2088", [item.auditId])}
                </Text>
              ) : null}
              <Text style={styles.metaText}>{driverMessage("m2089")}</Text>
            </View>
          }
        />
      ))}
    </View>
  );
}

export function DriverOpsInstructionList({
  instructions,
  onActionPress,
  canHandleAction,
  testID = "driver-ops-instruction-list",
}: {
  instructions: readonly DriverOpsInstruction[] | null | undefined;
  onActionPress?: (
    instruction: DriverOpsInstruction,
    action: ResourceActionDescriptor,
  ) => void;
  canHandleAction?: (
    instruction: DriverOpsInstruction,
    action: ResourceActionDescriptor,
  ) => boolean;
  testID?: string;
}) {
  useDriverLocale();
  const visible = (instructions ?? []).filter((item) => item.kind !== "none");
  if (visible.length === 0) {
    return null;
  }

  return (
    <Card
      theme={driverCanvasTheme}
      title={driverMessage("m2075")}
      padding={12}
      style={styles.card}
    >
      <View testID={testID} style={styles.stack}>
        {visible.map((item) => {
          const tone =
            item.severity === "critical"
              ? "danger"
              : item.severity === "warning"
                ? "warn"
                : "info";
          const renderedActions = onActionPress
            ? item.availableActions.filter((descriptor) =>
                canHandleAction ? canHandleAction(item, descriptor) : true,
              )
            : [];
          return (
            <Banner
              key={item.instructionId}
              theme={driverCanvasTheme}
              tone={tone}
              title={item.title}
              body={
                <View style={styles.metaStack}>
                  <Text style={styles.bodyText}>{item.message}</Text>
                  <View style={styles.pillRow}>
                    <Pill theme={driverCanvasTheme} tone={tone}>
                      {item.kind}
                    </Pill>
                    {item.platformCode ? (
                      <Pill theme={driverCanvasTheme} tone="neutral">
                        {driverMessage("m2091", [item.platformCode])}
                      </Pill>
                    ) : null}
                  </View>
                  {item.expiresAt ? (
                    <Text style={styles.metaText}>
                      {driverMessage("m2087", [
                        formatDriverDate(item.expiresAt) || item.expiresAt,
                      ])}
                    </Text>
                  ) : null}
                </View>
              }
              actions={
                renderedActions.length > 0 && onActionPress ? (
                  <View style={styles.actionRow}>
                    {renderedActions.map((descriptor) => (
                      <Btn
                        key={`${item.instructionId}-${descriptor.action}`}
                        theme={driverCanvasTheme}
                        variant="secondary"
                        size="xs"
                        disabled={!descriptor.enabled}
                        onPress={() => {
                          if (!descriptor.enabled) return;
                          onActionPress(item, descriptor);
                        }}
                      >
                        {descriptor.action}
                      </Btn>
                    ))}
                  </View>
                ) : undefined
              }
            />
          );
        })}
      </View>
    </Card>
  );
}

export function DriverActionReceiptBanner({
  receipt,
  onDismiss,
  testID = "driver-action-receipt-banner",
}: {
  receipt: ActionReceipt | null | undefined;
  onDismiss?: () => void;
  testID?: string;
}) {
  useDriverLocale();
  if (!receipt) {
    return null;
  }

  const tone =
    receipt.status === "completed"
      ? "success"
      : receipt.status === "accepted"
        ? "info"
        : "danger";
  const statusLabel =
    receipt.status === "completed"
      ? driverMessage("m2084")
      : receipt.status === "accepted"
        ? driverMessage("m2085")
        : driverMessage("m2086");

  return (
    <View testID={testID}>
      <Banner
        theme={driverCanvasTheme}
        tone={tone}
        title={`${driverMessage("m2077")} · ${statusLabel}`}
        body={
          <View style={styles.metaStack}>
            <Text style={styles.bodyText}>{receipt.message}</Text>
            <Text style={styles.metaText}>
              {driverMessage("m2083", [receipt.actionId, receipt.auditId])}
            </Text>
          </View>
        }
        actions={
          onDismiss ? (
            <Btn
              theme={driverCanvasTheme}
              variant="ghost"
              size="xs"
              onPress={onDismiss}
            >
              {driverMessage("m2092")}
            </Btn>
          ) : undefined
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    marginVertical: 4,
  },
  stack: {
    gap: 8,
  },
  metaStack: {
    gap: 4,
  },
  pillRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    marginTop: 2,
  },
  actionRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  refreshBar: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  refreshText: {
    fontSize: 11.5,
    color: driverCanvasTheme.textMuted,
    fontFamily: driverCanvasTheme.fontFamily,
  },
  bodyText: {
    fontSize: 12.5,
    color: driverCanvasTheme.text,
    fontFamily: driverCanvasTheme.fontFamily,
  },
  metaText: {
    fontSize: 11,
    color: driverCanvasTheme.textMuted,
    fontFamily: driverCanvasTheme.monoFamily,
  },
});
