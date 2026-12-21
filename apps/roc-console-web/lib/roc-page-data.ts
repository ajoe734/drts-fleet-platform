import type {
  CorrelatedTakeoverCase,
  CrossAppResourceLink,
  EvidenceDiscrepancyCase,
  EmptyStateEnvelope,
  ResourceActionDescriptor,
  RocAlertReadModel,
  RocOverviewReadModel,
  RocProviderHealthReadModel,
  RocProviderHealthSnapshot,
  RocTripReadModel,
  RocTripStatus,
  RocVehicleReadModel,
  UiRefreshMetadata,
} from "@drts/contracts";
import { t, type Locale } from "./translations";
import {
  rocEvidenceScope,
  type RocEvidenceScope,
} from "./roc-evidence-boundary";
import { getServerRocClient } from "./api-client.server";
import {
  FALLBACK_ALERTS,
  FALLBACK_EVIDENCE_DISCREPANCIES,
  FALLBACK_EVIDENCE_FILES,
  FALLBACK_HANDOVER_NOTE,
  FALLBACK_OVERVIEW,
  FALLBACK_PROVIDER_HEALTH,
  FALLBACK_REFRESH,
  FALLBACK_TAKEOVERS,
  FALLBACK_TRIPS,
  FALLBACK_VEHICLES,
  ROC_ALERT_CANVAS_META,
  ROC_TRIP_CANVAS_META,
  ROC_VEHICLE_CANVAS_META,
  type RocEvidenceFile,
  type RocEvidenceSource,
} from "./roc-fixtures";

type RuntimeListEnvelope<T> = {
  items: T[];
  refresh: UiRefreshMetadata;
  emptyState?: EmptyStateEnvelope;
};

type RuntimeResourceEnvelope<T> = {
  item: T;
  refresh: UiRefreshMetadata;
};

export interface RocVehicleViewModel extends RocVehicleReadModel {
  model: string;
  areaLabel: string;
  safetyOperatorLabel: string;
  speedKmh: number;
  approvedRouteLabel: string;
  mapLeft: string;
  mapTop: string;
}

export interface RocTripViewModel extends RocTripReadModel {
  routeLabel: string;
  startLabel: string;
  distanceLabel: string;
  takeoverCount: number;
  safetyOperatorLabel: string;
}

export interface RocAlertViewModel extends RocAlertReadModel {
  source: RocEvidenceSource;
}

export interface RocOverviewPageData {
  overview: RocOverviewReadModel;
  vehicles: RocVehicleViewModel[];
  alerts: RocAlertViewModel[];
  refresh: UiRefreshMetadata;
  usingFallback: boolean;
}

export interface RocLiveBoardPageData {
  vehicles: RocVehicleViewModel[];
  refresh: UiRefreshMetadata;
  usingFallback: boolean;
}

export interface RocTripsPageData {
  trips: RocTripViewModel[];
  refresh: UiRefreshMetadata;
  usingFallback: boolean;
}

export interface RocVehiclesPageData {
  vehicles: RocVehicleViewModel[];
  alerts: RocAlertViewModel[];
  refresh: UiRefreshMetadata;
  usingFallback: boolean;
}

export interface RocVehicleDetailPageData {
  vehicle: RocVehicleViewModel | null;
  alerts: RocAlertViewModel[];
  providerHealth: RocProviderHealthSnapshot;
  evidenceFiles: (RocEvidenceFile & { evidenceScope: "simulation" })[];
  refresh: UiRefreshMetadata;
  usingFallback: boolean;
}

export interface RocProviderPageData {
  snapshot: RocProviderHealthSnapshot;
  refresh: UiRefreshMetadata;
  usingFallback: boolean;
}

export interface RocAlertsPageData {
  alerts: RocAlertViewModel[];
  refresh: UiRefreshMetadata;
  usingFallback: boolean;
}

export interface RocTakeoverPageData {
  takeovers: CorrelatedTakeoverCase[];
  vehicles: RocVehicleViewModel[];
  alerts: RocAlertViewModel[];
  refresh: UiRefreshMetadata;
  usingFallback: boolean;
}

export interface RocIncidentsPageItem {
  incidentId: string;
  vehicleId: string;
  severity: "warning" | "critical";
  status: "needs_triage" | "open" | "contained";
  title: string;
  summary: string;
  source: "takeover_discrepancy" | "alert";
  linkedAlertId: string | null;
  investigationLink: CrossAppResourceLink | null;
}

export interface RocIncidentsPageData {
  incidents: RocIncidentsPageItem[];
  refresh: UiRefreshMetadata;
  usingFallback: boolean;
}

export interface RocPageActionItem {
  descriptor: ResourceActionDescriptor;
  label: string;
  path: string;
  resourceType: string;
  resourceId: string;
  reason?: string;
}

export interface RocEvidencePageItem {
  evidenceScope: RocEvidenceScope;
  evidenceId: string;
  vehicleId: string;
  summary: string;
  freezeStatus: "active" | "clear";
  sources: RocEvidenceSource[];
  investigationLink: CrossAppResourceLink | null;
  availableActions: RocPageActionItem[];
}

export interface RocEvidencePageData {
  evidence: RocEvidencePageItem[];
  refresh: UiRefreshMetadata;
  usingFallback: boolean;
}

export interface RocReportPageItem {
  evidenceScope: RocEvidenceScope;
  reportId: string;
  reportKind: string;
  subject: string;
  windowLabel: string;
  status: "ready" | "pending_review";
  evidenceCount: number;
  investigationLink: CrossAppResourceLink | null;
}

export interface RocReportsPageData {
  reports: RocReportPageItem[];
  refresh: UiRefreshMetadata;
  usingFallback: boolean;
}

export interface RocHandoverOpenItem {
  title: string;
  vehicleId: string;
  status: string;
  tone: "warn" | "danger" | "info" | "success" | "neutral";
}

export interface RocHandoverPageData {
  overview: RocOverviewReadModel;
  openItems: RocHandoverOpenItem[];
  refresh: UiRefreshMetadata;
  usingFallback: boolean;
  nextOperatorLabel: string;
  currentOperatorLabel: string;
  note: string;
}

function resolveVehicleViewModel(
  vehicle: RocVehicleReadModel,
): RocVehicleViewModel {
  const meta = ROC_VEHICLE_CANVAS_META[vehicle.vehicleId];
  return {
    ...vehicle,
    model: meta?.model ?? "Tesla",
    areaLabel: meta?.areaLabel ?? vehicle.sandboxProgramId ?? "Sandbox",
    safetyOperatorLabel:
      meta?.safetyOperatorLabel ?? vehicle.safetyOperatorId ?? "—",
    speedKmh: meta?.speedKmh ?? 0,
    approvedRouteLabel: meta?.approvedRouteLabel ?? "—",
    mapLeft: meta?.mapLeft ?? "50%",
    mapTop: meta?.mapTop ?? "50%",
  };
}

function resolveTripViewModel(trip: RocTripReadModel): RocTripViewModel {
  const meta = ROC_TRIP_CANVAS_META[trip.tripId];
  const vehicleMeta = ROC_VEHICLE_CANVAS_META[trip.vehicleId];
  return {
    ...trip,
    routeLabel: meta?.routeLabel ?? trip.orderId ?? trip.tripId,
    startLabel: meta?.startLabel ?? "—",
    distanceLabel: meta?.distanceLabel ?? "—",
    takeoverCount:
      meta?.takeoverCount ?? (trip.latestTakeoverOccurredAt ? 1 : 0),
    safetyOperatorLabel:
      vehicleMeta?.safetyOperatorLabel ?? trip.safetyOperatorId ?? "—",
  };
}

function resolveAlerts(
  result: {
    payload: RuntimeListEnvelope<RocAlertReadModel>;
    usingFallback: boolean;
  },
  subjectIsFallback = false,
): RocAlertViewModel[] {
  // A sample alert or a matching fixture vehicle ID cannot authorize a write.
  return result.payload.items.map((alert) => ({
    ...alert,
    availableActions:
      result.usingFallback || subjectIsFallback ? [] : alert.availableActions,
    source: ROC_ALERT_CANVAS_META[alert.alertId]?.source ?? "roc_assessed",
  }));
}

function buildFallbackList<T>(items: T[]): RuntimeListEnvelope<T> {
  return {
    items,
    refresh: FALLBACK_REFRESH,
  };
}

async function loadList<T>(
  path: string,
  fallback: RuntimeListEnvelope<T>,
): Promise<{ payload: RuntimeListEnvelope<T>; usingFallback: boolean }> {
  try {
    const client = await getServerRocClient();
    const payload = await client.get<RuntimeListEnvelope<T>>(path);
    return { payload, usingFallback: false };
  } catch {
    return { payload: fallback, usingFallback: true };
  }
}

async function loadResource<T>(
  path: string,
  fallback: RuntimeResourceEnvelope<T>,
): Promise<{ payload: RuntimeResourceEnvelope<T>; usingFallback: boolean }> {
  try {
    const client = await getServerRocClient();
    const payload = await client.get<RuntimeResourceEnvelope<T>>(path);
    return { payload, usingFallback: false };
  } catch {
    return { payload: fallback, usingFallback: true };
  }
}

export async function getRocOverviewPageData(): Promise<RocOverviewPageData> {
  const [overviewResult, vehiclesResult, alertsResult] = await Promise.all([
    loadResource("/api/roc/overview", {
      item: FALLBACK_OVERVIEW,
      refresh: FALLBACK_REFRESH,
    }),
    loadList("/api/roc/vehicles", buildFallbackList(FALLBACK_VEHICLES)),
    loadList("/api/roc/alerts", buildFallbackList(FALLBACK_ALERTS)),
  ]);

  return {
    overview: overviewResult.payload.item,
    vehicles: vehiclesResult.payload.items.map(resolveVehicleViewModel),
    alerts: resolveAlerts(alertsResult, vehiclesResult.usingFallback),
    refresh: overviewResult.payload.refresh,
    usingFallback:
      overviewResult.usingFallback ||
      vehiclesResult.usingFallback ||
      alertsResult.usingFallback,
  };
}

export async function getRocLiveBoardPageData(): Promise<RocLiveBoardPageData> {
  const vehiclesResult = await loadList(
    "/api/roc/vehicles",
    buildFallbackList(FALLBACK_VEHICLES),
  );

  return {
    vehicles: vehiclesResult.payload.items.map(resolveVehicleViewModel),
    refresh: vehiclesResult.payload.refresh,
    usingFallback: vehiclesResult.usingFallback,
  };
}

export async function getRocTripsPageData(): Promise<RocTripsPageData> {
  const tripsResult = await loadList(
    "/api/roc/trips",
    buildFallbackList(FALLBACK_TRIPS),
  );

  return {
    trips: tripsResult.payload.items.map(resolveTripViewModel),
    refresh: tripsResult.payload.refresh,
    usingFallback: tripsResult.usingFallback,
  };
}

export async function getRocVehiclesPageData(): Promise<RocVehiclesPageData> {
  const [vehiclesResult, alertsResult] = await Promise.all([
    loadList("/api/roc/vehicles", buildFallbackList(FALLBACK_VEHICLES)),
    loadList("/api/roc/alerts", buildFallbackList(FALLBACK_ALERTS)),
  ]);

  return {
    vehicles: vehiclesResult.payload.items.map(resolveVehicleViewModel),
    alerts: resolveAlerts(alertsResult, vehiclesResult.usingFallback),
    refresh: vehiclesResult.payload.refresh,
    usingFallback: vehiclesResult.usingFallback || alertsResult.usingFallback,
  };
}

export async function getRocVehicleDetailPageData(
  vehicleId: string,
): Promise<RocVehicleDetailPageData> {
  const [vehiclesResult, alertsResult, providerResult] = await Promise.all([
    loadList("/api/roc/vehicles", buildFallbackList(FALLBACK_VEHICLES)),
    loadList("/api/roc/alerts", buildFallbackList(FALLBACK_ALERTS)),
    loadResource("/api/roc/provider-health", {
      item: FALLBACK_PROVIDER_HEALTH,
      refresh: {
        ...FALLBACK_REFRESH,
        staleAfterMs: 15_000,
      },
    }),
  ]);

  const vehicles = vehiclesResult.payload.items.map(resolveVehicleViewModel);
  const alerts = resolveAlerts(
    alertsResult,
    vehiclesResult.usingFallback,
  ).filter((alert) => alert.vehicleId === vehicleId);

  return {
    vehicle: vehicles.find((item) => item.vehicleId === vehicleId) ?? null,
    alerts,
    providerHealth: providerResult.payload.item,
    evidenceFiles: FALLBACK_EVIDENCE_FILES.filter(
      (file) => file.vehicleId === vehicleId,
    ).map((file) => ({ ...file, evidenceScope: "simulation" as const })),
    refresh: vehiclesResult.payload.refresh,
    usingFallback:
      vehiclesResult.usingFallback ||
      alertsResult.usingFallback ||
      providerResult.usingFallback,
  };
}

export async function getRocProviderPageData(): Promise<RocProviderPageData> {
  const providerResult = await loadResource("/api/roc/provider-health", {
    item: FALLBACK_PROVIDER_HEALTH,
    refresh: {
      ...FALLBACK_REFRESH,
      staleAfterMs: 15_000,
    },
  });

  return {
    snapshot: providerResult.payload.item,
    refresh: providerResult.payload.refresh,
    usingFallback: providerResult.usingFallback,
  };
}

export async function getRocAlertsPageData(): Promise<RocAlertsPageData> {
  const alertsResult = await loadList(
    "/api/roc/alerts",
    buildFallbackList(FALLBACK_ALERTS),
  );

  return {
    alerts: resolveAlerts(alertsResult),
    refresh: alertsResult.payload.refresh,
    usingFallback: alertsResult.usingFallback,
  };
}

export async function getRocTakeoverPageData(): Promise<RocTakeoverPageData> {
  const [takeoversResult, alertsResult, vehiclesResult] = await Promise.all([
    loadList("/api/roc/takeovers", buildFallbackList(FALLBACK_TAKEOVERS)),
    loadList("/api/roc/alerts", buildFallbackList(FALLBACK_ALERTS)),
    loadList("/api/roc/vehicles", buildFallbackList(FALLBACK_VEHICLES)),
  ]);

  return {
    takeovers: takeoversResult.payload.items,
    vehicles: vehiclesResult.payload.items.map(resolveVehicleViewModel),
    alerts: resolveAlerts(
      alertsResult,
      takeoversResult.usingFallback || vehiclesResult.usingFallback,
    ),
    refresh: takeoversResult.payload.refresh,
    usingFallback:
      takeoversResult.usingFallback ||
      alertsResult.usingFallback ||
      vehiclesResult.usingFallback,
  };
}

function buildIncidentItems(
  takeovers: CorrelatedTakeoverCase[],
  discrepancies: EvidenceDiscrepancyCase[],
  alerts: RocAlertViewModel[],
): RocIncidentsPageItem[] {
  const discrepancyItems = discrepancies.map((item) => ({
    incidentId: item.discrepancyCaseId,
    vehicleId: item.vehicleId,
    severity: "critical" as const,
    status: "needs_triage" as const,
    title: "Takeover discrepancy case",
    summary: item.summary,
    source: "takeover_discrepancy" as const,
    linkedAlertId:
      alerts.find((alert) => alert.vehicleId === item.vehicleId)?.alertId ??
      null,
    investigationLink: item.investigationLink ?? null,
  }));

  const escalationItems = takeovers
    .filter((item) => item.safetyOperatorTakeoverReport.incidentId != null)
    .map((item) => ({
      incidentId: item.safetyOperatorTakeoverReport.incidentId as string,
      vehicleId: item.vehicleId,
      severity: item.rocTakeoverResponse?.resolvedAt
        ? ("warning" as const)
        : ("critical" as const),
      status: item.rocTakeoverResponse?.resolvedAt
        ? ("contained" as const)
        : ("open" as const),
      title: "ROC takeover escalation",
      summary:
        item.rocTakeoverResponse?.outcomeNote ??
        item.safetyOperatorTakeoverReport.notes ??
        "Takeover escalation opened from ROC response flow.",
      source: "alert" as const,
      linkedAlertId:
        alerts.find((alert) => alert.vehicleId === item.vehicleId)?.alertId ??
        null,
      investigationLink: item.investigationLink ?? null,
    }));

  return [...discrepancyItems, ...escalationItems];
}

export async function getRocIncidentsPageData(): Promise<RocIncidentsPageData> {
  const [takeoversResult, alertsResult] = await Promise.all([
    loadList("/api/roc/takeovers", buildFallbackList(FALLBACK_TAKEOVERS)),
    loadList("/api/roc/alerts", buildFallbackList(FALLBACK_ALERTS)),
  ]);

  const alerts = resolveAlerts(alertsResult);
  const discrepancies = takeoversResult.usingFallback
    ? FALLBACK_EVIDENCE_DISCREPANCIES
    : takeoversResult.payload.items.flatMap((item) =>
        item.discrepancyCaseIds.map((discrepancyCaseId) => ({
          discrepancyCaseId,
          correlatedTakeoverCaseId: item.correlatedTakeoverCaseId,
          vehicleId: item.vehicleId,
          discrepancyTypes: [],
          openedAt: item.sourceTimestamps.safetyServerReceivedAt,
          summary: `Discrepancy detected for ${item.correlatedTakeoverCaseId}.`,
          investigationLink: item.investigationLink ?? null,
          sourceFacts: {
            teslaOccurredAt: item.sourceTimestamps.teslaOccurredAt,
            safetyOccurredAt: item.sourceTimestamps.safetyOccurredAt,
            rocRequestedAt: item.sourceTimestamps.rocRequestedAt,
            rocRespondedAt: item.sourceTimestamps.rocRespondedAt,
            teslaOrderId: item.teslaEvent?.orderId ?? null,
            safetyOrderId: item.safetyOperatorTakeoverReport.orderId,
            rocOrderId: item.rocTakeoverResponse?.orderId ?? null,
            teslaTakeoverCorrelationId:
              item.teslaEvent?.takeoverCorrelationId ?? null,
            safetyTakeoverCorrelationId:
              item.safetyOperatorTakeoverReport.correlationId,
            rocTakeoverCorrelationId:
              item.rocTakeoverResponse?.takeoverCorrelationId ?? null,
          },
        })),
      );

  return {
    incidents: buildIncidentItems(
      takeoversResult.payload.items,
      discrepancies,
      alerts,
    ),
    refresh: takeoversResult.payload.refresh,
    usingFallback: takeoversResult.usingFallback || alertsResult.usingFallback,
  };
}

function buildEvidenceItems(
  takeovers: CorrelatedTakeoverCase[],
  vehicles: RocVehicleViewModel[],
  discrepancies: EvidenceDiscrepancyCase[],
  alerts: RocAlertViewModel[],
  locale: Locale,
  evidenceScope: RocEvidenceScope,
): RocEvidencePageItem[] {
  return takeovers.map((item) => {
    const vehicle = vehicles.find(
      (candidate) => candidate.vehicleId === item.vehicleId,
    );
    const discrepancy = discrepancies.find(
      (candidate) =>
        candidate.correlatedTakeoverCaseId === item.correlatedTakeoverCaseId,
    );

    const sources: RocEvidenceSource[] = [
      item.teslaEvent ? "tesla_provided" : "not_exposed_by_provider",
      "operator_reported",
    ];
    if (item.rocTakeoverResponse) sources.push("roc_assessed");

    return {
      evidenceScope,
      evidenceId:
        discrepancy?.discrepancyCaseId ?? item.correlatedTakeoverCaseId,
      vehicleId: item.vehicleId,
      summary:
        discrepancy?.summary ??
        item.safetyOperatorTakeoverReport.notes ??
        "Evidence package awaiting regulatory review.",
      freezeStatus: vehicle?.evidenceFreezeActive ? "active" : "clear",
      sources,
      investigationLink:
        discrepancy?.investigationLink ?? item.investigationLink ?? null,
      availableActions: buildSupportedEvidenceActionItems(
        alerts.filter((alert) => alert.vehicleId === item.vehicleId),
        locale,
      ),
    };
  });
}

export async function getRocEvidencePageData(
  locale: Locale = "en",
): Promise<RocEvidencePageData> {
  const [takeoversResult, vehiclesResult, alertsResult] = await Promise.all([
    loadList("/api/roc/takeovers", buildFallbackList(FALLBACK_TAKEOVERS)),
    loadList("/api/roc/vehicles", buildFallbackList(FALLBACK_VEHICLES)),
    loadList("/api/roc/alerts", buildFallbackList(FALLBACK_ALERTS)),
  ]);
  const vehicles = vehiclesResult.payload.items.map(resolveVehicleViewModel);
  const alerts = resolveAlerts(
    alertsResult,
    takeoversResult.usingFallback || vehiclesResult.usingFallback,
  );
  const discrepancies = takeoversResult.usingFallback
    ? FALLBACK_EVIDENCE_DISCREPANCIES
    : [];

  return {
    evidence: buildEvidenceItems(
      takeoversResult.payload.items,
      vehicles,
      discrepancies,
      alerts,
      locale,
      rocEvidenceScope(takeoversResult, vehiclesResult, alertsResult),
    ),
    refresh: takeoversResult.payload.refresh,
    usingFallback:
      takeoversResult.usingFallback ||
      vehiclesResult.usingFallback ||
      alertsResult.usingFallback,
  };
}

export async function getRocReportsPageData(
  locale: Locale = "en",
): Promise<RocReportsPageData> {
  const [takeoversResult, alertsResult] = await Promise.all([
    loadList("/api/roc/takeovers", buildFallbackList(FALLBACK_TAKEOVERS)),
    loadList("/api/roc/alerts", buildFallbackList(FALLBACK_ALERTS)),
  ]);

  const evidenceScope = rocEvidenceScope(takeoversResult, alertsResult);
  const reports = takeoversResult.payload.items.map((item, index) => ({
    evidenceScope,
    reportId: `roc-report-${String(index + 1).padStart(3, "0")}`,
    reportKind:
      item.discrepancyCaseIds.length > 0
        ? "takeover_discrepancy_package"
        : "takeover_case_summary",
    subject: `${item.vehicleId} · ${item.correlatedTakeoverCaseId}`,
    windowLabel: formatShortTime(
      item.sourceTimestamps.safetyOccurredAt,
      locale,
    ),
    status:
      item.discrepancyCaseIds.length > 0
        ? ("pending_review" as const)
        : ("ready" as const),
    evidenceCount: item.safetyOperatorTakeoverReport.evidenceArtifactIds.length,
    investigationLink: item.investigationLink ?? null,
  }));

  return {
    reports,
    refresh: takeoversResult.payload.refresh,
    usingFallback: takeoversResult.usingFallback || alertsResult.usingFallback,
  };
}

function buildHandoverOpenItems(
  alerts: RocAlertViewModel[],
  providers: RocProviderHealthReadModel[],
): RocHandoverOpenItem[] {
  const alertItems: RocHandoverOpenItem[] = alerts
    .filter((alert) => alert.status !== "resolved")
    .slice(0, 3)
    .map((alert) => ({
      title: alert.title,
      vehicleId: alert.vehicleId ?? "—",
      status: alert.status,
      tone:
        alert.severity === "critical"
          ? "danger"
          : alert.severity === "warning"
            ? "warn"
            : "info",
    }));
  const providerItem = providers.find(
    (item) => item.status === "degraded" || item.status === "down",
  );

  if (!providerItem) {
    return alertItems;
  }

  return [
    ...alertItems,
    {
      title: providerItem.displayName,
      vehicleId: providerItem.affectedVehicleIds[0] ?? "—",
      status: providerItem.status,
      tone:
        providerItem.status === "down"
          ? ("danger" as const)
          : ("warn" as const),
    },
  ].slice(0, 4);
}

export async function getRocHandoverPageData(): Promise<RocHandoverPageData> {
  const [overviewResult, alertsResult, providerResult] = await Promise.all([
    loadResource("/api/roc/overview", {
      item: FALLBACK_OVERVIEW,
      refresh: FALLBACK_REFRESH,
    }),
    loadList("/api/roc/alerts", buildFallbackList(FALLBACK_ALERTS)),
    loadResource("/api/roc/provider-health", {
      item: FALLBACK_PROVIDER_HEALTH,
      refresh: {
        ...FALLBACK_REFRESH,
        staleAfterMs: 15_000,
      },
    }),
  ]);

  const alerts = resolveAlerts(alertsResult);

  return {
    overview: overviewResult.payload.item,
    openItems: buildHandoverOpenItems(
      alerts,
      providerResult.payload.item.items,
    ),
    refresh: overviewResult.payload.refresh,
    usingFallback:
      overviewResult.usingFallback ||
      alertsResult.usingFallback ||
      providerResult.usingFallback,
    currentOperatorLabel: "徐文凱 · roc_operator",
    nextOperatorLabel: "葉俊賢 · roc_operator",
    note: FALLBACK_HANDOVER_NOTE,
  };
}

export function formatRelativeAge(
  observedAt: string | null | undefined,
  now = Date.now(),
): string {
  if (!observedAt) {
    return "—";
  }

  const diffMs = Math.max(0, now - new Date(observedAt).getTime());
  const diffSeconds = Math.floor(diffMs / 1_000);
  if (diffSeconds < 60) {
    return `${diffSeconds}s`;
  }
  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffMinutes < 60) {
    return `${diffMinutes}m`;
  }
  const diffHours = Math.floor(diffMinutes / 60);
  return `${diffHours}h`;
}

export function formatShortTime(
  value: string | null | undefined,
  locale: "en" | "zh",
): string {
  if (!value) {
    return "—";
  }

  return new Intl.DateTimeFormat(locale === "zh" ? "zh-TW" : "en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "UTC",
  })
    .format(new Date(value))
    .replace(",", "");
}

export function resolveVehicleStateTone(vehicle: RocVehicleReadModel) {
  if (vehicle.humanFallbackActive) {
    return "danger";
  }
  if (vehicle.operationalHoldActive || vehicle.stopNewDispatchActive) {
    return "warn";
  }
  if (vehicle.autonomyState === "fsd_engaged") {
    return "success";
  }
  if (vehicle.currentOrderId) {
    return "warn";
  }
  return "neutral";
}

export function resolveVehicleStateKey(vehicle: RocVehicleReadModel) {
  if (vehicle.humanFallbackActive) {
    return "fallback";
  }
  if (vehicle.operationalHoldActive || vehicle.currentOrderId) {
    return vehicle.autonomyState === "fsd_engaged" ? "autonomous" : "takeover";
  }
  if (vehicle.autonomyState === "fsd_engaged") {
    return "autonomous";
  }
  return "idle";
}

export function resolveTripStateKey(trip: RocTripReadModel): RocTripStatus {
  return trip.status;
}

export function buildSupportedAlertActionItems(
  alerts: RocAlertViewModel[],
  locale: Locale,
): RocPageActionItem[] {
  const supportedActions = new Set([
    "ack",
    "stop-new-dispatch",
    "operational-hold",
    "open-incident",
    "start-evidence-freeze",
    "fallback-to-human",
    "notify",
    "resolve",
  ]);

  return alerts.flatMap((alert) =>
    alert.availableActions
      .filter((action) => supportedActions.has(action.action))
      .map((descriptor) => ({
        descriptor,
        label: `${t(`actionLabel.${descriptor.action}`, locale)} · ${
          alert.vehicleId ?? alert.alertId
        }`,
        path: `/api/roc/alerts/${alert.alertId}/${descriptor.action}`,
        resourceType: "roc_alert",
        resourceId: alert.alertId,
        ...(descriptor.requiresReason
          ? {
              reason:
                locale === "zh"
                  ? `ROC 車輛詳情動作：${alert.alertId}`
                  : `ROC vehicle detail action: ${alert.alertId}`,
            }
          : {}),
      })),
  );
}

export function buildSupportedEvidenceActionItems(
  alerts: RocAlertViewModel[],
  locale: Locale,
) {
  return buildSupportedAlertActionItems(alerts, locale).filter(
    (item) => item.descriptor.action === "start-evidence-freeze",
  );
}
