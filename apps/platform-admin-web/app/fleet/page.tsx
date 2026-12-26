"use client";

import type { CSSProperties, ReactNode } from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { formatDateTime, usePlatformAdminClient } from "@/lib/admin-client";
import { useTranslation } from "@/lib/i18n";
import { formatPlatformCodeLabel } from "@/lib/localized-labels";
import { usePlatformAdminAuthority } from "@/lib/platform-admin-authority";
import { getRuntimeOpsConsoleOrigin } from "@/lib/runtime-config";
import { t as translateKey } from "@/lib/translations";
import type { Locale } from "@/lib/translations";
import type {
  CreateDriverMasterCommand,
  CreateVehicleContractCommand,
  DispatchExclusivityRecord,
  DriverDeviceBindingSummary,
  EmptyStateEnvelope,
  EmptyReason,
  RefreshTier,
  ResourceActionDescriptor,
  UiRefreshMetadata,
  UpdateDriverMasterLifecycleCommand,
  VehicleContractRecord,
  VehicleRegistryRecord,
} from "@drts/contracts";
import {
  CanvasBanner,
  CanvasBtn,
  CanvasCard,
  CanvasIcon,
  CanvasPageHeader,
  CanvasPill,
  CanvasTable,
  buildCanvasTheme,
  type CanvasTableColumn,
  type CanvasTone,
} from "@drts/ui-web";
import {
  DEFAULT_FLEET_FILTER,
  OPS_LINK_ACTIONS,
  actionLabel,
  buildBlockedDriversCsv,
  describeActionFailure,
  describeExclusivityOperatorBinding,
  dispatchFlagForAction,
  filterFleetContracts,
  filterFleetDeviceBindings,
  filterFleetDrivers,
  filterFleetExclusivities,
  filterFleetOffboardingVehicles,
  filterFleetVehicles,
  isSupportedAction,
  makeAction,
  resolveCrossAppHref,
  resolveEmptyReason,
  vehicleDispatchAction,
  type ActionFailure,
  type FleetFilterState,
  type GovernedDriverRecord,
  type GovernedVehicleRecord,
} from "./fleet-governance";

const REFRESH_TIER: RefreshTier = "medium_slow";
const REFRESH_INTERVAL_MS = 30_000;
const theme = buildCanvasTheme({
  surface: "platform",
  density: "compact",
});

type TabKey =
  | "vehicles"
  | "drivers"
  | "contracts"
  | "device_binding"
  | "exclusivity"
  | "offboarding";

type ActionContext =
  | { kind: "page"; tab: TabKey }
  | { kind: "vehicle"; vehicle: GovernedVehicleRecord }
  | { kind: "driver"; driver: GovernedDriverRecord }
  | { kind: "contract"; contract: GovernedContractRecord }
  | {
      kind: "binding";
      driver: GovernedDriverRecord;
      binding: DriverDeviceBindingSummary;
    }
  | { kind: "exclusivity"; exclusivity: GovernedExclusivityRecord }
  | { kind: "offboarding"; vehicle: GovernedVehicleRecord };

type GovernedContractRecord = VehicleContractRecord &
  Record<string, unknown> & {
    availableActions?: ResourceActionDescriptor[];
  };

type GovernedExclusivityRecord = DispatchExclusivityRecord &
  Record<string, unknown> & {
    availableActions?: ResourceActionDescriptor[];
  };

type DeviceBindingRow = Record<string, unknown> & {
  driver: GovernedDriverRecord;
  binding: DriverDeviceBindingSummary;
};

type EmptyConfig = {
  tone: CanvasTone;
  title: string;
  description: string;
};

type FleetListEnvelope<T> = {
  items?: T[];
  emptyState?: EmptyStateEnvelope;
  refreshMetadata?: UiRefreshMetadata;
};

type FleetTabState<T> = {
  items: T[];
  emptyState: EmptyStateEnvelope | null;
  refreshMetadata: UiRefreshMetadata | null;
};

const TAB_ORDER: TabKey[] = [
  "vehicles",
  "drivers",
  "contracts",
  "device_binding",
  "exclusivity",
  "offboarding",
];

const TAB_QUERY_ALIAS: Record<string, TabKey> = {
  vehicles: "vehicles",
  drivers: "drivers",
  contracts: "contracts",
  device: "device_binding",
  device_binding: "device_binding",
  exclusivity: "exclusivity",
  offboard: "offboarding",
  offboarding: "offboarding",
};

const pageBodyStyle: CSSProperties = {
  padding: 24,
  display: "grid",
  gap: 16,
};

const stackedCellStyle: CSSProperties = {
  display: "grid",
  gap: 4,
  minWidth: 0,
};

const primaryCellTextStyle: CSSProperties = {
  color: theme.text,
  fontWeight: 600,
};

const secondaryCellTextStyle: CSSProperties = {
  color: theme.textMuted,
  fontSize: 11.5,
  lineHeight: 1.4,
  whiteSpace: "normal",
};

const mutedMonoTextStyle: CSSProperties = {
  ...secondaryCellTextStyle,
  fontFamily: theme.monoFamily,
};

const actionRowStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 6,
};

const tabButtonStyle = (selected: boolean): CSSProperties => ({
  appearance: "none",
  border: `1px solid ${selected ? theme.accentBorder : theme.border}`,
  background: selected ? theme.accentBg : theme.surface,
  color: selected ? theme.accent : theme.text,
  borderRadius: 999,
  padding: "8px 12px",
  cursor: "pointer",
  fontSize: 12,
  fontWeight: selected ? 700 : 500,
  display: "inline-flex",
  alignItems: "center",
  gap: 8,
});

const emptyPanelStyle = (tone: CanvasTone): CSSProperties => {
  const map: Record<CanvasTone, { bg: string; border: string; fg: string }> = {
    accent: {
      bg: theme.accentBg,
      border: theme.accentBorder,
      fg: theme.accent,
    },
    danger: {
      bg: theme.dangerBg,
      border: theme.dangerBorder,
      fg: theme.danger,
    },
    info: { bg: theme.infoBg, border: theme.infoBorder, fg: theme.info },
    neutral: {
      bg: theme.neutralBg,
      border: theme.neutralBorder,
      fg: theme.textMuted,
    },
    success: {
      bg: theme.successBg,
      border: theme.successBorder,
      fg: theme.success,
    },
    warn: { bg: theme.warnBg, border: theme.warnBorder, fg: theme.warn },
  };
  const resolved = map[tone];
  return {
    borderRadius: 10,
    padding: 18,
    background: resolved.bg,
    border: `1px dashed ${resolved.border}`,
    display: "grid",
    gap: 10,
    color: resolved.fg,
  };
};

const stepperRowStyle: CSSProperties = {
  display: "flex",
  gap: 0,
  alignItems: "center",
  padding: "6px 0",
};

const filterBarStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 8,
  alignItems: "center",
  padding: "10px 12px",
  marginBottom: 12,
  borderRadius: 8,
  border: `1px solid ${theme.border}`,
  background: theme.surfaceLo,
};

const filterInputStyle: CSSProperties = {
  flex: "1 1 220px",
  minWidth: 180,
  padding: "6px 10px",
  borderRadius: 6,
  border: `1px solid ${theme.border}`,
  background: theme.surface,
  color: theme.text,
  fontSize: 12.5,
  fontFamily: "inherit",
};

const filterSelectStyle: CSSProperties = {
  padding: "6px 10px",
  borderRadius: 6,
  border: `1px solid ${theme.border}`,
  background: theme.surface,
  color: theme.text,
  fontSize: 12.5,
  fontFamily: "inherit",
};

function formatFreshness(
  locale: Locale,
  lastFetchedAt: string | null,
  loading: boolean,
  refreshMetadata?: UiRefreshMetadata | null,
) {
  if (loading) {
    return translateKey("fleetUi.refreshing", locale);
  }
  if (refreshMetadata) {
    const prefix = translateKey("fleetUi.snapshotAt", locale, {
      value: formatDateTime(refreshMetadata.generatedAt),
    });
    const suffix =
      refreshMetadata.source === "live"
        ? translateKey("fleetUi.sourceLive", locale)
        : formatPlatformCodeLabel(locale, refreshMetadata.source);
    return `${prefix} · ${suffix} · ${formatPlatformCodeLabel(
      locale,
      refreshMetadata.dataFreshness,
    )}`;
  }
  if (!lastFetchedAt) {
    return translateKey("fleetUi.awaitingFirstSnapshot", locale);
  }
  return translateKey("fleetUi.snapshotAt", locale, {
    value: formatDateTime(lastFetchedAt),
  });
}

function normalizeFleetListEnvelope<T>(
  payload: T[] | FleetListEnvelope<T>,
): FleetTabState<T> {
  if (Array.isArray(payload)) {
    return {
      items: payload,
      emptyState: null,
      refreshMetadata: null,
    };
  }
  return {
    items: payload.items ?? [],
    emptyState: payload.emptyState ?? null,
    refreshMetadata: payload.refreshMetadata ?? null,
  };
}

function refreshTone(
  refreshMetadata: UiRefreshMetadata | null | undefined,
  loading: boolean,
): CanvasTone {
  if (loading) {
    return "warn";
  }
  switch (refreshMetadata?.dataFreshness) {
    case "degraded":
      return "warn";
    case "stale":
    case "unknown":
      return "neutral";
    case "fresh":
    default:
      return "success";
  }
}

function emptyStateConfig(locale: string, reason: EmptyReason): EmptyConfig {
  if (locale === "en") {
    switch (reason) {
      case "not_provisioned":
        return {
          tone: "warn",
          title: "Governance lane not provisioned",
          description:
            "The tab exists in the sitemap, but the backing lane is not provisioned yet.",
        };
      case "fetch_failed":
        return {
          tone: "danger",
          title: "Unable to load this tab",
          description:
            "The read failed. Refresh or inspect the upstream dependency.",
        };
      case "permission_denied":
        return {
          tone: "danger",
          title: "Permission denied",
          description:
            "The current actor can see the shell but is not allowed to read this tab.",
        };
      case "external_unavailable":
        return {
          tone: "warn",
          title: "External dependency unavailable",
          description:
            "This tab depends on a companion service that is currently unavailable.",
        };
      case "filtered_empty":
        return {
          tone: "info",
          title: "No rows match the current focus",
          description:
            "Underlying data exists, but the current tab or focus narrows the result to zero rows.",
        };
      case "no_data":
      default:
        return {
          tone: "info",
          title: "Nothing has been recorded yet",
          description:
            "This governance lane is ready, but there are no rows to review.",
        };
    }
  }

  switch (reason) {
    case "not_provisioned":
      return {
        tone: "warn",
        title: "治理資料線尚未配置",
        description: "網站地圖已保留此分頁，但背後資料線目前尚未配置完成。",
      };
    case "fetch_failed":
      return {
        tone: "danger",
        title: "此分頁載入失敗",
        description: "讀取失敗，請重新整理或先檢查上游依賴。",
      };
    case "permission_denied":
      return {
        tone: "danger",
        title: "目前身分沒有權限",
        description: "可看頁殼，但沒有這個分頁的資料讀取權限。",
      };
    case "external_unavailable":
      return {
        tone: "warn",
        title: "外部依賴暫時不可用",
        description: "這個分頁依賴協作服務或外部系統，目前不可用。",
      };
    case "filtered_empty":
      return {
        tone: "info",
        title: "目前焦點下沒有符合資料",
        description: "底層資料存在，但目前分頁或篩選條件將結果收斂成 0 筆。",
      };
    case "no_data":
    default:
      return {
        tone: "info",
        title: "目前尚無資料",
        description: "治理工作面已就緒，但此刻還沒有需要處理的列。",
      };
  }
}

function deriveOffboardingWorkflowState(vehicle: VehicleRegistryRecord) {
  const offboarding = vehicle.supplyLifecycle.offboarding;
  if (offboarding.status === "none") {
    return "none";
  }
  if (offboarding.status === "completed") {
    return "completed";
  }
  if (offboarding.debrandingStatus === "completed") {
    return "debranding_verified";
  }
  if (offboarding.debrandingStatus === "pending") {
    return "debranding_pending";
  }
  if (!vehicle.dispatchableFlag) {
    return "dispatch_disabled";
  }
  return "initiated";
}

function workflowLabel(locale: string, state: string) {
  const en: Record<string, string> = {
    initiated: "Initiated",
    dispatch_disabled: "Dispatch disabled",
    debranding_pending: "Debranding pending",
    debranding_verified: "Debranding verified",
    completed: "Completed",
    none: "Not started",
  };
  const zh: Record<string, string> = {
    initiated: "已啟動",
    dispatch_disabled: "已停用派遣",
    debranding_pending: "等待除標識",
    debranding_verified: "除標識已驗證",
    completed: "已完成",
    none: "未開始",
  };
  return (locale === "en" ? en : zh)[state] ?? state;
}

function actionTone(descriptor: ResourceActionDescriptor): {
  variant: "primary" | "secondary" | "ghost";
  danger?: boolean;
} {
  if (
    descriptor.action.startsWith("reject") ||
    descriptor.action === "suspend_driver"
  ) {
    return { variant: "secondary", danger: true };
  }
  if (
    descriptor.riskLevel === "high" &&
    descriptor.enabled &&
    !descriptor.action.startsWith("open_ops")
  ) {
    return { variant: "primary" };
  }
  return { variant: "secondary" };
}

function renderStackedCell(
  primary: ReactNode,
  secondary?: ReactNode,
  tertiary?: ReactNode,
) {
  return (
    <div style={stackedCellStyle}>
      <div style={primaryCellTextStyle}>{primary}</div>
      {secondary ? <div style={secondaryCellTextStyle}>{secondary}</div> : null}
      {tertiary ? <div style={mutedMonoTextStyle}>{tertiary}</div> : null}
    </div>
  );
}

function openExternal(href: string) {
  window.open(href, "_blank", "noopener,noreferrer");
}

function computeDefaultContractPeriod(now: Date): {
  startAt: string;
  endAt: string;
} {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const day = now.getUTCDate();
  const nextYear = year + 1;
  const maxDayInNextYearMonth = new Date(
    Date.UTC(nextYear, month + 1, 0),
  ).getUTCDate();
  const endDay = Math.min(day, maxDayInNextYearMonth);
  return {
    startAt: new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10),
    endAt: new Date(Date.UTC(nextYear, month, endDay))
      .toISOString()
      .slice(0, 10),
  };
}

export default function FleetPage() {
  const { locale, t } = useTranslation();
  const client = usePlatformAdminClient();
  const authority = usePlatformAdminAuthority();
  const actorId = authority.actorId?.trim() || "platform-admin-web";
  const searchParams = useSearchParams();
  const queryTab = TAB_QUERY_ALIAS[searchParams.get("tab") ?? ""] ?? "vehicles";
  const previewEmptyReason = searchParams.get(
    "emptyReason",
  ) as EmptyReason | null;

  const [activeTab, setActiveTab] = useState<TabKey>(queryTab);
  const [filtersExpanded, setFiltersExpanded] = useState(false);
  const [filterQuery, setFilterQuery] = useState(DEFAULT_FLEET_FILTER.query);
  const [filterStatus, setFilterStatus] = useState(DEFAULT_FLEET_FILTER.status);
  const [vehicles, setVehicles] = useState<GovernedVehicleRecord[]>([]);
  const [drivers, setDrivers] = useState<GovernedDriverRecord[]>([]);
  const [contracts, setContracts] = useState<GovernedContractRecord[]>([]);
  const [exclusivities, setExclusivities] = useState<
    GovernedExclusivityRecord[]
  >([]);
  const [loading, setLoading] = useState(true);
  /**
   * Load failures and action failures are kept apart. They are different
   * events with different recovery: a load failure means the tab has no data
   * to show, an action failure means one command was refused while the loaded
   * data is still valid. Sharing one slot made a rejected row action blank the
   * whole table as if the fetch had failed.
   */
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionFailure, setActionFailure] = useState<ActionFailure | null>(
    null,
  );
  const [lastFetchedAt, setLastFetchedAt] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [vehiclesEmptyState, setVehiclesEmptyState] =
    useState<EmptyStateEnvelope | null>(null);
  const [driversEmptyState, setDriversEmptyState] =
    useState<EmptyStateEnvelope | null>(null);
  const [contractsEmptyState, setContractsEmptyState] =
    useState<EmptyStateEnvelope | null>(null);
  const [exclusivitiesEmptyState, setExclusivitiesEmptyState] =
    useState<EmptyStateEnvelope | null>(null);
  const [vehiclesRefreshMetadata, setVehiclesRefreshMetadata] =
    useState<UiRefreshMetadata | null>(null);
  const [driversRefreshMetadata, setDriversRefreshMetadata] =
    useState<UiRefreshMetadata | null>(null);
  const [contractsRefreshMetadata, setContractsRefreshMetadata] =
    useState<UiRefreshMetadata | null>(null);
  const [exclusivitiesRefreshMetadata, setExclusivitiesRefreshMetadata] =
    useState<UiRefreshMetadata | null>(null);

  useEffect(() => {
    setActiveTab(queryTab);
  }, [queryTab]);

  const opsConsoleOrigin = useMemo(() => getRuntimeOpsConsoleOrigin(), []);

  const loadFleet = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [nextVehicles, nextDrivers, nextContracts, nextExclusivities] =
        await Promise.all([
          client.get<
            GovernedVehicleRecord[] | FleetListEnvelope<GovernedVehicleRecord>
          >("/api/regulatory-registry/vehicles"),
          client.get<
            GovernedDriverRecord[] | FleetListEnvelope<GovernedDriverRecord>
          >("/api/regulatory-registry/drivers"),
          client.get<
            GovernedContractRecord[] | FleetListEnvelope<GovernedContractRecord>
          >("/api/regulatory-registry/contracts"),
          client.get<
            | GovernedExclusivityRecord[]
            | FleetListEnvelope<GovernedExclusivityRecord>
          >("/api/regulatory-registry/exclusivities"),
        ]);
      const vehicleState = normalizeFleetListEnvelope(nextVehicles);
      const driverState = normalizeFleetListEnvelope(nextDrivers);
      const contractState = normalizeFleetListEnvelope(nextContracts);
      const exclusivityState = normalizeFleetListEnvelope(nextExclusivities);
      setVehicles(vehicleState.items);
      setDrivers(driverState.items);
      setContracts(contractState.items);
      setExclusivities(exclusivityState.items);
      setVehiclesEmptyState(vehicleState.emptyState);
      setDriversEmptyState(driverState.emptyState);
      setContractsEmptyState(contractState.emptyState);
      setExclusivitiesEmptyState(exclusivityState.emptyState);
      setVehiclesRefreshMetadata(vehicleState.refreshMetadata);
      setDriversRefreshMetadata(driverState.refreshMetadata);
      setContractsRefreshMetadata(contractState.refreshMetadata);
      setExclusivitiesRefreshMetadata(exclusivityState.refreshMetadata);
      setLastFetchedAt(new Date().toISOString());
    } catch (nextError) {
      setLoadError(
        nextError instanceof Error ? nextError.message : String(nextError),
      );
    } finally {
      setLoading(false);
    }
  }, [client]);

  const resolveOpsHref = useCallback(
    (context: ActionContext): string | null => {
      if (context.kind === "vehicle" || context.kind === "offboarding") {
        return resolveCrossAppHref(
          context.vehicle.opsLink,
          `/vehicles/${context.vehicle.vehicleId}`,
          opsConsoleOrigin,
        );
      }
      if (context.kind === "driver" || context.kind === "binding") {
        return resolveCrossAppHref(
          context.driver.opsLink,
          `/drivers/${context.driver.driverId}`,
          opsConsoleOrigin,
        );
      }
      return null;
    },
    [opsConsoleOrigin],
  );

  useEffect(() => {
    void loadFleet();
    const timer = window.setInterval(() => {
      void loadFleet();
    }, REFRESH_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [loadFleet]);

  const updateUrlForTab = useCallback((tab: TabKey) => {
    const params = new URLSearchParams(window.location.search);
    params.set(
      "tab",
      tab === "device_binding"
        ? "device"
        : tab === "offboarding"
          ? "offboard"
          : tab,
    );
    const url = `${window.location.pathname}?${params.toString()}`;
    window.history.replaceState(null, "", url);
  }, []);

  const runAction = useCallback(
    async (descriptor: ResourceActionDescriptor, context: ActionContext) => {
      if (!descriptor.enabled || !isSupportedAction(descriptor.action)) {
        return;
      }

      let reason: string | null = null;
      if (descriptor.riskLevel !== "low") {
        const confirmed = window.confirm(
          t("fleetUi.confirmAction", {
            action: actionLabel(locale, descriptor.action),
          }),
        );
        if (!confirmed) {
          return;
        }
      }
      if (descriptor.requiresReason) {
        reason = window.prompt(t("fleetUi.reasonRequired"));
        if (!reason?.trim()) {
          return;
        }
      }

      const key =
        context.kind === "page"
          ? `${descriptor.action}:${context.tab}`
          : context.kind === "vehicle"
            ? `${descriptor.action}:${context.vehicle.vehicleId}`
            : context.kind === "driver"
              ? `${descriptor.action}:${context.driver.driverId}`
              : context.kind === "contract"
                ? `${descriptor.action}:${context.contract.contractId}`
                : context.kind === "binding"
                  ? `${descriptor.action}:${context.binding.bindingId}`
                  : context.kind === "exclusivity"
                    ? `${descriptor.action}:${context.exclusivity.vehicleId}`
                    : `${descriptor.action}:${context.vehicle.vehicleId}`;
      setBusyAction(key);
      setActionFailure(null);

      try {
        switch (descriptor.action) {
          case "refresh_tab":
            await loadFleet();
            break;
          case "create_driver": {
            const name = window.prompt(t("fleetUi.driverNamePrompt"));
            if (!name?.trim()) {
              return;
            }
            const command: CreateDriverMasterCommand = {
              name: name.trim(),
              supportedServiceBuckets: ["standard_taxi"],
              licensesValid: true,
            };
            await client.createDriverMaster(command);
            await loadFleet();
            break;
          }
          case "create_contract": {
            const defaultVehicleId = vehicles[0]?.vehicleId ?? "";
            const vehicleId = window.prompt(
              t("fleetUi.vehicleIdPrompt"),
              defaultVehicleId,
            );
            if (!vehicleId?.trim()) {
              return;
            }
            const partnerId = window.prompt(
              t("fleetUi.partnerIdPrompt"),
              "partner_demo",
            );
            if (!partnerId?.trim()) {
              return;
            }
            const { startAt, endAt } = computeDefaultContractPeriod(new Date());
            const command: CreateVehicleContractCommand = {
              vehicleId: vehicleId.trim(),
              partnerId: partnerId.trim(),
              partnerType: "fleet_partner",
              contractType: "standard",
              serviceScope: "standard_taxi",
              startAt,
              endAt,
            };
            await client.createContract(command);
            await loadFleet();
            break;
          }
          case "update_vehicle_compliance":
          case "hold_vehicle_dispatch":
          case "release_vehicle_dispatch": {
            if (context.kind !== "vehicle") {
              return;
            }
            const dispatchableFlag = dispatchFlagForAction(
              descriptor.action,
              context.vehicle,
            );
            await client.updateVehicleCompliance(context.vehicle.vehicleId, {
              dispatchableFlag,
            });
            await loadFleet();
            break;
          }
          case "activate_driver":
          case "suspend_driver":
          case "retire_driver":
            if (context.kind !== "driver") {
              return;
            }
            await client.updateDriverMasterLifecycle(context.driver.driverId, {
              lifecycleStatus:
                descriptor.action === "activate_driver"
                  ? "active"
                  : descriptor.action === "suspend_driver"
                    ? "suspended"
                    : "retired",
              reason,
            } satisfies UpdateDriverMasterLifecycleCommand);
            await loadFleet();
            break;
          case "revoke_device_binding":
            if (context.kind !== "binding") {
              return;
            }
            await client.revokeDriverDeviceBinding({
              bindingId: context.binding.bindingId,
              deviceId: context.binding.deviceId,
            });
            await loadFleet();
            break;
          case "approve_exclusivity":
            if (context.kind !== "exclusivity") {
              return;
            }
            await client.approveExclusivity(context.exclusivity.vehicleId, {
              reviewerId: actorId,
              ...(context.exclusivity.exclusiveOperatorId
                ? {
                    exclusiveOperatorId:
                      context.exclusivity.exclusiveOperatorId,
                  }
                : {}),
            });
            await loadFleet();
            break;
          case "reject_exclusivity":
            if (context.kind !== "exclusivity") {
              return;
            }
            await client.rejectExclusivity(context.exclusivity.vehicleId, {
              reviewerId: actorId,
              reason,
            });
            await loadFleet();
            break;
          case "initiate_offboarding": {
            let targetVehicleId: string | null = null;
            if (context.kind === "offboarding") {
              targetVehicleId = context.vehicle.vehicleId;
            } else if (context.kind === "page") {
              const candidateVehicle =
                vehicles.find(
                  (vehicle) =>
                    vehicle.supplyLifecycle.offboarding.status === "none",
                ) ?? vehicles[0];
              const promptedVehicleId = window.prompt(
                t("fleetUi.vehicleIdPrompt"),
                candidateVehicle?.vehicleId ?? "",
              );
              if (!promptedVehicleId?.trim()) {
                return;
              }
              targetVehicleId = promptedVehicleId.trim();
            } else {
              return;
            }
            await client.initiateVehicleOffboarding(targetVehicleId, {
              reason: reason ?? "governance_offboarding",
              requestedBy: actorId,
              debrandingRequired: true,
              debrandingDueAt: new Date(Date.now() + 7 * 86400_000)
                .toISOString()
                .slice(0, 10),
            });
            await loadFleet();
            break;
          }
          case "complete_debranding":
            if (context.kind !== "offboarding") {
              return;
            }
            await client.completeVehicleDebranding(context.vehicle.vehicleId, {
              debrandingTicketId:
                context.vehicle.supplyLifecycle.offboarding
                  .debrandingTicketId ?? "ticket-confirmed",
              notes: reason ?? null,
            });
            await loadFleet();
            break;
          case "open_ops_vehicle":
          case "open_ops_driver": {
            const href = resolveOpsHref(context);
            if (!href) {
              setActionFailure({
                title: translateKey("fleetUi.actionFailedTitle", locale, {
                  action: actionLabel(locale, descriptor.action),
                }),
                message: t("fleetUi.opsConsoleNotConfigured"),
                reasons: [],
                traceId: null,
              });
              return;
            }
            openExternal(href);
            break;
          }
          default:
            setActionFailure({
              title: translateKey("fleetUi.actionFailedTitle", locale, {
                action: actionLabel(locale, descriptor.action),
              }),
              message: t("fleetUi.actionNotWired"),
              reasons: [],
              traceId: null,
            });
        }
      } catch (nextError) {
        setActionFailure(
          describeActionFailure(
            locale,
            actionLabel(locale, descriptor.action),
            nextError,
          ),
        );
      } finally {
        setBusyAction(null);
      }
    },
    [actorId, client, loadFleet, locale, resolveOpsHref, t, vehicles],
  );

  const tabLabels: Record<TabKey, string> =
    locale === "en"
      ? {
          vehicles: "Vehicles",
          drivers: "Drivers",
          contracts: "Contracts",
          device_binding: "Device Binding",
          exclusivity: "Exclusivity Reviews",
          offboarding: "Offboarding",
        }
      : {
          vehicles: "車輛",
          drivers: "司機",
          contracts: "合約",
          device_binding: "裝置綁定",
          exclusivity: "排他審核",
          offboarding: "退場流程",
        };

  const activeBindings = useMemo<DeviceBindingRow[]>(
    () =>
      drivers.flatMap((driver) =>
        driver.deviceBindings.map((binding: DriverDeviceBindingSummary) => ({
          driver,
          binding,
        })),
      ),
    [drivers],
  );

  const offboardingVehicles = useMemo(
    () =>
      vehicles.filter(
        (vehicle) => vehicle.supplyLifecycle.offboarding.status !== "none",
      ),
    [vehicles],
  );

  const blockedDrivers = useMemo(
    () =>
      drivers.filter(
        (driver) =>
          !driver.dispatchEligible ||
          driver.eligibilityBlockedReasons.length > 0,
      ),
    [drivers],
  );

  const tabCounts: Record<TabKey, number> = {
    vehicles: vehicles.length,
    drivers: drivers.length,
    contracts: contracts.length,
    device_binding: activeBindings.length,
    exclusivity: exclusivities.length,
    offboarding: offboardingVehicles.length,
  };

  const activeFilter: FleetFilterState = useMemo(
    () => ({ query: filterQuery, status: filterStatus }),
    [filterQuery, filterStatus],
  );
  const hasActiveFilter =
    filterQuery.trim().length > 0 || filterStatus !== "all";

  const filteredVehicles = useMemo(
    () => filterFleetVehicles(vehicles, activeFilter),
    [vehicles, activeFilter],
  );
  const filteredDrivers = useMemo(
    () => filterFleetDrivers(drivers, activeFilter),
    [drivers, activeFilter],
  );
  const filteredContracts = useMemo(
    () => filterFleetContracts(contracts, activeFilter),
    [contracts, activeFilter],
  );
  const filteredBindings = useMemo(
    () => filterFleetDeviceBindings(activeBindings, activeFilter),
    [activeBindings, activeFilter],
  );
  const filteredExclusivities = useMemo(
    () => filterFleetExclusivities(exclusivities, activeFilter),
    [exclusivities, activeFilter],
  );
  const filteredOffboardingVehicles = useMemo(
    () => filterFleetOffboardingVehicles(offboardingVehicles, activeFilter),
    [offboardingVehicles, activeFilter],
  );

  const filteredTabCounts: Record<TabKey, number> = {
    vehicles: filteredVehicles.length,
    drivers: filteredDrivers.length,
    contracts: filteredContracts.length,
    device_binding: filteredBindings.length,
    exclusivity: filteredExclusivities.length,
    offboarding: filteredOffboardingVehicles.length,
  };

  const clearFilters = useCallback(() => {
    setFilterQuery(DEFAULT_FLEET_FILTER.query);
    setFilterStatus(DEFAULT_FLEET_FILTER.status);
  }, []);

  const handleExportBlockedDrivers = useCallback(() => {
    if (blockedDrivers.length === 0) {
      return;
    }
    const csv = buildBlockedDriversCsv(blockedDrivers);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `fleet-blocked-drivers-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }, [blockedDrivers]);

  const statusFilterOptions = useMemo<
    Array<{ value: string; label: string }>
  >(() => {
    const base = [{ value: "all", label: t("fleetUi.filterStatusAll") }];
    switch (activeTab) {
      case "vehicles":
        return [
          ...base,
          {
            value: "dispatchable",
            label: t("fleetUi.filterStatus.dispatchable"),
          },
          { value: "blocked", label: t("fleetUi.filterStatus.blocked") },
          {
            value: "insurance_expired",
            label: t("fleetUi.filterStatus.insuranceExpired"),
          },
          {
            value: "exclusivity_pending",
            label: t("fleetUi.filterStatus.exclusivityPending"),
          },
        ];
      case "drivers":
        return [
          ...base,
          { value: "active", label: t("fleetUi.filterStatus.active") },
          { value: "suspended", label: t("fleetUi.filterStatus.suspended") },
          { value: "retired", label: t("fleetUi.filterStatus.retired") },
          { value: "blocked", label: t("fleetUi.filterStatus.blocked") },
        ];
      case "contracts":
        return [
          ...base,
          { value: "active", label: t("fleetUi.filterStatus.active") },
          { value: "pending", label: t("fleetUi.filterStatus.pending") },
          { value: "expired", label: t("fleetUi.filterStatus.expired") },
          {
            value: "terminated",
            label: t("fleetUi.filterStatus.terminated"),
          },
        ];
      case "device_binding":
        return [
          ...base,
          { value: "active", label: t("fleetUi.filterStatus.active") },
          { value: "revoked", label: t("fleetUi.filterStatus.revoked") },
        ];
      case "exclusivity":
        return [
          ...base,
          { value: "draft", label: t("fleetUi.filterStatus.draft") },
          { value: "pending", label: t("fleetUi.filterStatus.pending") },
          { value: "approved", label: t("fleetUi.filterStatus.approved") },
          { value: "rejected", label: t("fleetUi.filterStatus.rejected") },
        ];
      case "offboarding":
        return [
          ...base,
          {
            value: "debranding_pending",
            label: t("fleetUi.filterStatus.debrandingPending"),
          },
          { value: "completed", label: t("fleetUi.filterStatus.completed") },
        ];
    }
  }, [activeTab, t]);

  const pageActions = useMemo<Record<TabKey, ResourceActionDescriptor[]>>(
    () => ({
      vehicles: [makeAction("refresh_tab", "low")],
      drivers: [
        makeAction("create_driver", "medium"),
        makeAction("refresh_tab", "low"),
      ],
      contracts: [
        makeAction("create_contract", "medium"),
        makeAction("refresh_tab", "low"),
      ],
      device_binding: [makeAction("refresh_tab", "low")],
      exclusivity: [makeAction("refresh_tab", "low")],
      offboarding: [
        makeAction("initiate_offboarding", "high", true, true),
        makeAction(
          "advance_offboarding_step",
          "medium",
          false,
          false,
          "not_provisioned",
        ),
        makeAction("refresh_tab", "low"),
      ],
    }),
    [],
  );

  const activeRefreshMetadata = useMemo(() => {
    switch (activeTab) {
      case "vehicles":
      case "offboarding":
        return vehiclesRefreshMetadata;
      case "drivers":
      case "device_binding":
        return driversRefreshMetadata;
      case "contracts":
        return contractsRefreshMetadata;
      case "exclusivity":
        return exclusivitiesRefreshMetadata;
      default:
        return null;
    }
  }, [
    activeTab,
    contractsRefreshMetadata,
    driversRefreshMetadata,
    exclusivitiesRefreshMetadata,
    vehiclesRefreshMetadata,
  ]);

  const envelopeEmptyReason = useMemo<EmptyReason | null>(() => {
    switch (activeTab) {
      case "vehicles":
      case "offboarding":
        return vehiclesEmptyState?.reason ?? null;
      case "drivers":
      case "device_binding":
        return driversEmptyState?.reason ?? null;
      case "contracts":
        return contractsEmptyState?.reason ?? null;
      case "exclusivity":
        return exclusivitiesEmptyState?.reason ?? null;
      default:
        return null;
    }
  }, [
    activeTab,
    contractsEmptyState,
    driversEmptyState,
    exclusivitiesEmptyState,
    vehiclesEmptyState,
  ]);

  const activeEmptyReason = resolveEmptyReason({
    previewEmptyReason,
    envelopeEmptyReason,
    loadError,
    itemCount: filteredTabCounts[activeTab],
    totalItemCount: tabCounts[activeTab],
  });

  const activePageActions = pageActions[activeTab];
  const emptyConfig = activeEmptyReason
    ? emptyStateConfig(locale, activeEmptyReason)
    : null;

  const renderActionButtons = useCallback(
    (actions: ResourceActionDescriptor[], context: ActionContext) => {
      if (actions.length === 0) {
        return (
          <CanvasPill theme={theme} tone="neutral">
            {t("fleetUi.readOnly")}
          </CanvasPill>
        );
      }
      return (
        <div style={actionRowStyle}>
          {actions.map((descriptor, index) => {
            const supported = isSupportedAction(descriptor.action);
            const resolved = actionTone(descriptor);
            const keyBase =
              context.kind === "page"
                ? context.tab
                : context.kind === "vehicle"
                  ? context.vehicle.vehicleId
                  : context.kind === "driver"
                    ? context.driver.driverId
                    : context.kind === "contract"
                      ? context.contract.contractId
                      : context.kind === "binding"
                        ? context.binding.bindingId
                        : context.kind === "exclusivity"
                          ? context.exclusivity.vehicleId
                          : context.vehicle.vehicleId;
            const opsLinkUnavailable =
              OPS_LINK_ACTIONS.has(descriptor.action) &&
              !resolveOpsHref(context);
            const enabled =
              descriptor.enabled && supported && !opsLinkUnavailable;
            const busy =
              enabled && busyAction === `${descriptor.action}:${keyBase}`;
            const title = enabled
              ? undefined
              : descriptor.action === "advance_offboarding_step"
                ? t("fleetUi.offboardingAdvanceNotProvisioned")
                : !supported
                  ? t("fleetUi.actionNotWired")
                  : opsLinkUnavailable
                    ? t("fleetUi.opsConsoleNotConfigured")
                    : descriptor.disabledReasonCode
                      ? t("fleetUi.actionBlockedBy", {
                          reason: formatPlatformCodeLabel(
                            locale,
                            descriptor.disabledReasonCode,
                          ),
                        })
                      : t("fleetUi.unavailable");
            return (
              <span key={`${descriptor.action}-${index}`} title={title}>
                <CanvasBtn
                  theme={theme}
                  size="xs"
                  variant={resolved.variant}
                  {...(resolved.danger !== undefined
                    ? { danger: resolved.danger }
                    : {})}
                  disabled={!enabled || busy}
                  onClick={() => void runAction(descriptor, context)}
                >
                  {busy
                    ? t("fleetUi.working")
                    : actionLabel(locale, descriptor.action)}
                </CanvasBtn>
              </span>
            );
          })}
        </div>
      );
    },
    [busyAction, locale, resolveOpsHref, runAction, t],
  );

  const vehicleColumns = useMemo<CanvasTableColumn<GovernedVehicleRecord>[]>(
    () => [
      {
        h: t("fleetUi.colPlate"),
        w: 124,
        r: (row) =>
          renderStackedCell(
            row.plateNo,
            row.vehicleId,
            row.supplyLifecycle.lastTrace?.occurredAt
              ? formatDateTime(row.supplyLifecycle.lastTrace.occurredAt)
              : row.updatedAt,
          ),
      },
      {
        h: t("fleetUi.colCoverage"),
        w: 210,
        r: (row) =>
          renderStackedCell(
            row.operatingArea,
            row.supportedServiceBuckets.join(" · "),
            row.supplyLifecycle.contract.contractId ?? "—",
          ),
      },
      {
        h: t("fleetUi.colCompliance"),
        w: 180,
        r: (row) => (
          <div style={stackedCellStyle}>
            <CanvasPill
              theme={theme}
              tone={row.insuranceStatus === "valid" ? "success" : "danger"}
              dot
            >
              {formatPlatformCodeLabel(locale, row.insuranceStatus)}
            </CanvasPill>
            <CanvasPill
              theme={theme}
              tone={row.exclusivityApproved ? "success" : "warn"}
              dot
            >
              {row.exclusivityApproved
                ? t("fleetUi.exclusivityApproved")
                : t("fleetUi.exclusivityPending")}
            </CanvasPill>
          </div>
        ),
      },
      {
        h: t("fleetUi.colDispatchable"),
        w: 220,
        r: (row) =>
          renderStackedCell(
            <CanvasPill
              theme={theme}
              tone={row.dispatchableFlag ? "success" : "danger"}
              dot
            >
              {row.dispatchableFlag
                ? t("fleetUi.dispatchable")
                : t("fleetUi.blocked")}
            </CanvasPill>,
            row.supplyLifecycle.dispatch.blockedReasons.length
              ? row.supplyLifecycle.dispatch.blockedReasons
                  .map((item: string) => formatPlatformCodeLabel(locale, item))
                  .join(" · ")
              : t("fleetUi.noActiveDispatchBlocks"),
            row.supplyLifecycle.insurance.endAt ?? "—",
          ),
      },
      {
        h: t("common.actions"),
        w: 210,
        r: (row) =>
          renderActionButtons(
            row.availableActions ?? [
              vehicleDispatchAction(row),
              makeAction("open_ops_vehicle", "low"),
            ],
            { kind: "vehicle", vehicle: row },
          ),
      },
    ],
    [locale, renderActionButtons, t],
  );

  const driverColumns = useMemo<CanvasTableColumn<GovernedDriverRecord>[]>(
    () => [
      {
        h: t("fleetUi.colDriver"),
        w: 210,
        r: (row) =>
          renderStackedCell(
            row.name,
            row.driverId,
            row.deviceBindings[0]?.deviceId ?? "—",
          ),
      },
      {
        h: t("fleetUi.colLicense"),
        w: 140,
        r: (row) => (
          <CanvasPill
            theme={theme}
            tone={row.licensesValid ? "success" : "warn"}
            dot
          >
            {row.licensesValid
              ? t("fleetUi.licenseValid")
              : t("fleetUi.licenseWarning")}
          </CanvasPill>
        ),
      },
      {
        h: t("fleetUi.colDispatchReadiness"),
        w: 220,
        r: (row) =>
          renderStackedCell(
            <CanvasPill
              theme={theme}
              tone={row.dispatchEligible ? "success" : "warn"}
              dot
            >
              {formatPlatformCodeLabel(locale, row.lifecycleStatus)}
            </CanvasPill>,
            row.supportedServiceBuckets.join(" · "),
            row.eligibilityBlockedReasons.length
              ? row.eligibilityBlockedReasons
                  .map((item: string) => formatPlatformCodeLabel(locale, item))
                  .join(" · ")
              : t("fleetUi.readyForDispatch"),
          ),
      },
      {
        h: t("fleetUi.colBinding"),
        w: 180,
        r: (row) =>
          renderStackedCell(
            row.deviceBindings[0]?.deviceLabel ??
              row.deviceBindings[0]?.deviceId ??
              "—",
            row.deviceBindings[0]
              ? formatPlatformCodeLabel(locale, row.deviceBindings[0].status)
              : t("fleetUi.noActiveDevice"),
            row.updatedAt,
          ),
      },
      {
        h: t("common.actions"),
        w: 280,
        r: (row) =>
          renderActionButtons(
            row.availableActions ?? [
              makeAction(
                "activate_driver",
                "medium",
                row.lifecycleStatus !== "active",
              ),
              makeAction(
                "suspend_driver",
                "high",
                row.lifecycleStatus === "active",
                true,
              ),
              makeAction(
                "retire_driver",
                "high",
                row.lifecycleStatus !== "retired",
                true,
              ),
              makeAction("open_ops_driver", "low"),
            ],
            { kind: "driver", driver: row },
          ),
      },
    ],
    [locale, renderActionButtons, t],
  );

  const contractColumns = useMemo<CanvasTableColumn<GovernedContractRecord>[]>(
    () => [
      {
        h: t("fleetUi.colContract"),
        w: 140,
        r: (row) =>
          renderStackedCell(row.contractId, row.contractType, row.status),
      },
      {
        h: t("fleetUi.colCounterparty"),
        w: 220,
        r: (row) =>
          renderStackedCell(row.partnerId, row.partnerType, row.serviceScope),
      },
      {
        h: t("fleetUi.colVehicle"),
        w: 120,
        k: "vehicleId",
        mono: true,
      },
      {
        h: t("fleetUi.colTerm"),
        w: 220,
        r: (row) =>
          renderStackedCell(
            `${row.startAt} → ${row.endAt}`,
            row.lifecycleStatus,
          ),
      },
      {
        h: t("common.actions"),
        w: 140,
        r: (row) =>
          renderActionButtons(
            row.availableActions ?? [makeAction("refresh_tab", "low")],
            { kind: "contract", contract: row },
          ),
      },
    ],
    [locale, renderActionButtons, t],
  );

  const bindingColumns = useMemo<CanvasTableColumn<DeviceBindingRow>[]>(
    () => [
      {
        h: t("fleetUi.colDriver"),
        w: 220,
        r: (row) =>
          renderStackedCell(
            row.driver.name,
            row.driver.driverId,
            row.driver.lifecycleStatus,
          ),
      },
      {
        h: t("fleetUi.colDevice"),
        w: 240,
        r: (row) =>
          renderStackedCell(
            row.binding.deviceId,
            row.binding.deviceLabel ?? "—",
            row.binding.issuedAt,
          ),
      },
      {
        h: t("fleetUi.colState"),
        w: 120,
        r: (row) => (
          <CanvasPill
            theme={theme}
            tone={row.binding.status === "active" ? "success" : "neutral"}
            dot
          >
            {formatPlatformCodeLabel(locale, row.binding.status)}
          </CanvasPill>
        ),
      },
      {
        h: t("fleetUi.colLastSeen"),
        w: 150,
        r: (row) => formatDateTime(row.binding.refreshedAt),
      },
      {
        h: t("common.actions"),
        w: 140,
        r: (row) =>
          renderActionButtons(
            [
              makeAction(
                "revoke_device_binding",
                "high",
                row.binding.status === "active",
                true,
              ),
            ],
            { kind: "binding", driver: row.driver, binding: row.binding },
          ),
      },
    ],
    [locale, renderActionButtons, t],
  );

  const exclusivityColumns = useMemo<
    CanvasTableColumn<GovernedExclusivityRecord>[]
  >(
    () => [
      {
        h: t("fleetUi.colReview"),
        w: 130,
        r: (row) =>
          renderStackedCell(
            row.vehicleId,
            row.declarationStatus,
            row.updatedAt,
          ),
      },
      {
        h: t("fleetUi.colProvider"),
        w: 220,
        r: (row) => {
          const operatorBinding = describeExclusivityOperatorBinding(row);
          return renderStackedCell(
            row.exclusiveProviderName ?? "—",
            `${t("multiTaxiAuth.field.operatorId")}: ${
              operatorBinding.operatorId ?? "exclusivity_operator_unbound"
            }`,
            `${row.effectiveStart ?? "—"} → ${row.effectiveEnd ?? "—"}`,
          );
        },
      },
      {
        h: t("multiTaxiAuth.column.operator"),
        w: 170,
        r: (row) => {
          const operatorBinding = describeExclusivityOperatorBinding(row);
          return renderStackedCell(
            <CanvasPill
              theme={theme}
              tone={operatorBinding.bound ? "success" : "warn"}
              dot
            >
              {operatorBinding.operatorId ?? "exclusivity_operator_unbound"}
            </CanvasPill>,
            row.reviewerId ?? "—",
          );
        },
      },
      {
        h: t("fleetUi.colState"),
        w: 160,
        r: (row) => (
          <CanvasPill
            theme={theme}
            tone={
              row.reviewStatus === "approved"
                ? "success"
                : row.reviewStatus === "rejected"
                  ? "danger"
                  : row.reviewStatus === "pending"
                    ? "warn"
                    : "info"
            }
            dot
          >
            {formatPlatformCodeLabel(locale, row.reviewStatus)}
          </CanvasPill>
        ),
      },
      {
        h: t("common.actions"),
        w: 220,
        r: (row) =>
          renderActionButtons(
            row.availableActions ?? [
              makeAction(
                "approve_exclusivity",
                "high",
                ["draft", "pending"].includes(row.reviewStatus),
                true,
              ),
              makeAction(
                "reject_exclusivity",
                "high",
                ["draft", "pending"].includes(row.reviewStatus),
                true,
              ),
            ],
            { kind: "exclusivity", exclusivity: row },
          ),
      },
    ],
    [locale, renderActionButtons, t],
  );

  const offboardingColumns = useMemo<
    CanvasTableColumn<GovernedVehicleRecord>[]
  >(
    () => [
      {
        h: t("fleetUi.colVehicle"),
        w: 140,
        r: (row) =>
          renderStackedCell(row.plateNo, row.vehicleId, row.operatingArea),
      },
      {
        h: t("fleetUi.colCurrentState"),
        w: 180,
        r: (row) => {
          const state = deriveOffboardingWorkflowState(row);
          return (
            <CanvasPill
              theme={theme}
              tone={
                state === "completed"
                  ? "success"
                  : state === "debranding_pending"
                    ? "warn"
                    : "info"
              }
              dot
            >
              {workflowLabel(locale, state)}
            </CanvasPill>
          );
        },
      },
      {
        h: t("fleetUi.colEvidence"),
        w: 220,
        r: (row) =>
          renderStackedCell(
            row.supplyLifecycle.offboarding.debrandingTicketId ?? "—",
            row.supplyLifecycle.offboarding.reason ?? "—",
            row.supplyLifecycle.offboarding.debrandingDueAt ?? "—",
          ),
      },
      {
        h: t("fleetUi.colTimeline"),
        w: 220,
        r: (row) => {
          const offboarding = row.supplyLifecycle.offboarding;
          return renderStackedCell(
            offboarding.requestedAt ?? "—",
            offboarding.effectiveAt ?? "—",
            offboarding.completedAt ?? offboarding.debrandingCompletedAt ?? "—",
          );
        },
      },
      {
        h: t("common.actions"),
        w: 240,
        r: (row) =>
          renderActionButtons(
            row.offboardingAvailableActions ??
              row.availableActions ?? [
                makeAction(
                  "initiate_offboarding",
                  "high",
                  row.supplyLifecycle.offboarding.status === "none",
                  true,
                ),
                makeAction(
                  "advance_offboarding_step",
                  "medium",
                  false,
                  false,
                  "not_provisioned",
                ),
                makeAction(
                  "complete_debranding",
                  "medium",
                  row.supplyLifecycle.offboarding.debrandingStatus ===
                    "pending",
                  true,
                ),
              ],
            { kind: "offboarding", vehicle: row },
          ),
      },
    ],
    [locale, renderActionButtons, t],
  );

  const renderActiveTable = () => {
    switch (activeTab) {
      case "vehicles":
        return (
          <CanvasTable
            theme={theme}
            columns={vehicleColumns}
            rows={filteredVehicles}
          />
        );
      case "drivers":
        return (
          <CanvasTable
            theme={theme}
            columns={driverColumns}
            rows={filteredDrivers}
          />
        );
      case "contracts":
        return (
          <CanvasTable
            theme={theme}
            columns={contractColumns}
            rows={filteredContracts}
          />
        );
      case "device_binding":
        return (
          <CanvasTable
            theme={theme}
            columns={bindingColumns}
            rows={filteredBindings}
          />
        );
      case "exclusivity":
        return (
          <CanvasTable
            theme={theme}
            columns={exclusivityColumns}
            rows={filteredExclusivities}
          />
        );
      case "offboarding":
        return (
          <CanvasTable
            theme={theme}
            columns={offboardingColumns}
            rows={filteredOffboardingVehicles}
          />
        );
      default:
        return null;
    }
  };

  const tabs = TAB_ORDER.map((tab) => (
    <button
      key={tab}
      type="button"
      style={tabButtonStyle(activeTab === tab)}
      onClick={() => {
        setActiveTab(tab);
        setFilterStatus(DEFAULT_FLEET_FILTER.status);
        updateUrlForTab(tab);
      }}
    >
      <span>{tabLabels[tab]}</span>
      <CanvasPill
        theme={theme}
        tone={
          tab === "exclusivity" && tabCounts[tab] > 0
            ? "warn"
            : tab === "offboarding" && tabCounts[tab] > 0
              ? "accent"
              : "neutral"
        }
      >
        {tabCounts[tab]}
      </CanvasPill>
    </button>
  ));

  const activeTabLabel = tabLabels[activeTab];
  const activeHeaderActions = activePageActions.filter(
    (descriptor) => descriptor.action !== "refresh_tab",
  );
  const activeFreshnessLabel = formatFreshness(
    locale,
    lastFetchedAt,
    loading,
    activeRefreshMetadata,
  );

  return (
    <>
      <CanvasPageHeader
        theme={theme}
        title={t("fleetUi.pageTitle")}
        subtitle={t("fleetUi.pageSubtitle")}
        tabs={tabs}
        activeTab={tabs[TAB_ORDER.indexOf(activeTab)]}
        actions={
          <>
            <CanvasBtn
              theme={theme}
              icon="filter"
              variant={
                filtersExpanded || hasActiveFilter ? "primary" : "secondary"
              }
              onClick={() => setFiltersExpanded((prev) => !prev)}
            >
              {filtersExpanded ? t("fleetUi.filterHide") : t("fleetUi.filter")}
            </CanvasBtn>
            {activeHeaderActions.length > 0
              ? renderActionButtons(activeHeaderActions, {
                  kind: "page",
                  tab: activeTab,
                })
              : null}
            <CanvasBtn theme={theme} onClick={() => void loadFleet()}>
              {t("common.refresh")}
            </CanvasBtn>
          </>
        }
      />

      <div style={pageBodyStyle}>
        {loadError ? (
          <CanvasBanner
            theme={theme}
            tone="danger"
            icon="warn"
            title={t("fleetUi.refreshFailedTitle")}
            body={loadError}
            actions={
              <CanvasBtn theme={theme} onClick={() => void loadFleet()}>
                {t("fleetUi.retry")}
              </CanvasBtn>
            }
          />
        ) : null}

        {actionFailure ? (
          <CanvasBanner
            theme={theme}
            tone="warn"
            icon="warn"
            title={actionFailure.title}
            body={
              <div style={{ display: "grid", gap: 4 }}>
                <span>{actionFailure.message}</span>
                {actionFailure.reasons.length > 0 ? (
                  <span>
                    {t("fleetUi.blockedReasonsLabel")}:{" "}
                    {actionFailure.reasons.join(" · ")}
                  </span>
                ) : null}
                {actionFailure.traceId ? (
                  <span
                    style={{
                      fontFamily: theme.monoFamily,
                      fontSize: 11,
                      color: theme.textMuted,
                    }}
                  >
                    {t("fleetUi.traceLabel")}: {actionFailure.traceId}
                  </span>
                ) : null}
              </div>
            }
            actions={
              <CanvasBtn
                theme={theme}
                variant="secondary"
                onClick={() => setActionFailure(null)}
              >
                {t("fleetUi.dismiss")}
              </CanvasBtn>
            }
          />
        ) : null}

        {!loadError &&
        activeRefreshMetadata &&
        activeRefreshMetadata.dataFreshness !== "fresh" ? (
          <CanvasBanner
            theme={theme}
            tone={
              activeRefreshMetadata.dataFreshness === "degraded"
                ? "warn"
                : "info"
            }
            icon="info"
            title={t("fleetUi.snapshotNotFresh")}
            body={activeFreshnessLabel}
          />
        ) : null}

        {activeTab === "drivers" && blockedDrivers.length > 0 ? (
          <CanvasBanner
            theme={theme}
            tone="warn"
            icon="warn"
            title={t("fleetUi.blockedDriversTitle", {
              count: blockedDrivers.length,
            })}
            body={t("fleetUi.blockedDriversBody")}
            actions={
              <CanvasBtn
                theme={theme}
                variant="secondary"
                onClick={handleExportBlockedDrivers}
              >
                {t("fleetUi.exportList")}
              </CanvasBtn>
            }
          />
        ) : null}

        {activeTab === "exclusivity" ? (
          <CanvasBanner
            theme={theme}
            tone="info"
            icon="info"
            title={t("fleetUi.exclusivityGovernanceTitle")}
            body={t("fleetUi.exclusivityGovernanceBody")}
          />
        ) : null}

        {activeTab === "offboarding" ? (
          <CanvasCard
            theme={theme}
            title={t("fleetUi.offboardingMachineTitle")}
            subtitle={t("fleetUi.offboardingMachineSubtitle")}
          >
            <div style={stepperRowStyle}>
              {[
                "initiated",
                "dispatch_disabled",
                "debranding_pending",
                "debranding_verified",
                "completed",
              ].map((step, index, all) => (
                <div
                  key={step}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    flex: index === all.length - 1 ? "0 0 auto" : 1,
                  }}
                >
                  <div
                    style={{
                      padding: "6px 12px",
                      borderRadius: 999,
                      border: `1px solid ${
                        index < 2
                          ? theme.successBorder
                          : index === 2
                            ? theme.warnBorder
                            : theme.border
                      }`,
                      background:
                        index < 2
                          ? theme.successBg
                          : index === 2
                            ? theme.warnBg
                            : theme.surfaceLo,
                      color: index < 3 ? theme.text : theme.textMuted,
                      fontFamily: theme.monoFamily,
                      fontSize: 11.5,
                      fontWeight: 700,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {index + 1}. {workflowLabel(locale, step)}
                  </div>
                  {index < all.length - 1 ? (
                    <div
                      style={{
                        flex: 1,
                        height: 2,
                        margin: "0 4px",
                        background: index < 2 ? theme.success : theme.border,
                      }}
                    />
                  ) : null}
                </div>
              ))}
            </div>
          </CanvasCard>
        ) : null}

        <CanvasCard
          theme={theme}
          title={activeTabLabel}
          subtitle={t("fleetUi.refreshTierSubtitle", {
            tier: REFRESH_TIER,
            freshness: activeFreshnessLabel,
          })}
        >
          {filtersExpanded ? (
            <div
              style={filterBarStyle}
              role="search"
              aria-label={t("fleetUi.filter")}
            >
              <input
                type="text"
                style={filterInputStyle}
                value={filterQuery}
                onChange={(event) => setFilterQuery(event.target.value)}
                placeholder={t("fleetUi.filterSearchPlaceholder")}
                aria-label={t("fleetUi.filterSearchPlaceholder")}
              />
              <select
                style={filterSelectStyle}
                value={filterStatus}
                onChange={(event) => setFilterStatus(event.target.value)}
                aria-label={t("fleetUi.filterStatusAll")}
              >
                {statusFilterOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
              {hasActiveFilter ? (
                <CanvasBtn
                  theme={theme}
                  size="xs"
                  variant="secondary"
                  onClick={clearFilters}
                >
                  {t("fleetUi.filterClear")}
                </CanvasBtn>
              ) : null}
              <span style={secondaryCellTextStyle}>
                {t("fleetUi.filterSummary", {
                  shown: filteredTabCounts[activeTab],
                  total: tabCounts[activeTab],
                })}
              </span>
            </div>
          ) : null}
          {activeEmptyReason && emptyConfig ? (
            <div style={emptyPanelStyle(emptyConfig.tone)}>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <CanvasIcon name="warn" />
                <strong>{emptyConfig.title}</strong>
              </div>
              <div style={{ color: theme.text, lineHeight: 1.5 }}>
                {emptyConfig.description}
              </div>
              <div style={actionRowStyle}>
                <CanvasPill theme={theme} tone={emptyConfig.tone}>
                  {activeEmptyReason}
                </CanvasPill>
                <CanvasPill
                  theme={theme}
                  tone={refreshTone(activeRefreshMetadata, loading)}
                  dot
                >
                  {activeRefreshMetadata?.dataFreshness ?? "fresh"}
                </CanvasPill>
                {activeEmptyReason === "filtered_empty" && hasActiveFilter ? (
                  <CanvasBtn
                    theme={theme}
                    variant="secondary"
                    onClick={clearFilters}
                  >
                    {t("fleetUi.filterClear")}
                  </CanvasBtn>
                ) : null}
                <CanvasBtn theme={theme} onClick={() => void loadFleet()}>
                  {t("fleetUi.refreshTab")}
                </CanvasBtn>
              </div>
            </div>
          ) : (
            renderActiveTable()
          )}
        </CanvasCard>
      </div>
    </>
  );
}
