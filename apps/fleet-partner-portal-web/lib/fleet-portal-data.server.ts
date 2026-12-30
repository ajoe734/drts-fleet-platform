// Server data loaders for the Fleet Partner Portal.
//
// This module is the single seam between the portal pages and the live
// `/api/fleet-partner/*` endpoints exposed by `@drts/api-client`. Each page
// calls one `load*()` accessor here; the accessor fetches partner-scoped data
// through `getServerFleetPartnerClient()` and maps the contract records into
// the display shapes the pages already render. A reachable endpoint that
// returns an empty list is legitimate zero data and is rendered live
// (empty), not replaced with demo rows. When the endpoint is unavailable or
// errors, a loader reports `source: "fallback"` with an explicit `error`
// message. Failed statement reads return an empty row set.
//
// Endpoint coverage (DH-FLP-BE-CLIENT): dashboard, drivers, vehicles, trips,
// quality-metrics, statements (+ revenue, derived from the latest statement),
// documents (pending supply-submission documents), and cases (+ detail and
// timeline). Dashboard and driver training metrics use the same Academy
// summary and required-course roster as the training page.
//
// Field gaps: the portal contracts intentionally do not yet surface every
// decorative column the design fixtures carry (e.g. per-driver document /
// 30-day-trip / rating metrics, vehicle model / year / inspection,
// per-trip fleet commission). Those fields are mapped to neutral defaults and
// noted inline; they are follow-up work for the backend, not fabricated here.

import "server-only";
import { isFleetSessionRedirect } from "./fleet-session-redirect";

import type {
  ApiListData,
  DriverWorkState,
  FleetDriverRosterItem,
  FleetTrainingSummaryRow,
  FleetPartnerPortalDashboardRecord,
  FleetPartnerPortalDriverRecord,
  FleetPartnerPortalQualityMetricsRecord,
  FleetPartnerPortalTripRecord,
  FleetPartnerPortalVehicleRecord,
  FleetPartnerStatementLineRecord,
  FleetPartnerStatementRecord,
  MoneyAmount,
  Phase1ServiceBucket,
} from "@drts/contracts";

import type { FleetStatement } from "./fleet-portal-fixtures";
import {
  mapStatementDecision,
  statementDisplayStatus,
} from "./fleet-portal-statement-actions";
export type { FleetStatement } from "./fleet-portal-fixtures";

import {
  getServerFleetPartnerClient,
  type ServerFleetPartnerClient,
} from "./api-client.server";
export type ServiceKey =
  | "realtime"
  | "business"
  | "airport"
  | "insurance"
  | "travel";

export type FleetDriver = {
  id: string;
  name: string;
  plate: string;
  status: "available" | "on_trip" | "break" | "offline";
  license: "valid" | "expires_30d";
  docs: "complete" | "missing_1" | "missing_2" | "unavailable";
  training: "complete" | "pending" | "unavailable";
  trips30: number | null;
  rating: number | null;
  svc: ServiceKey[];
  dispatchEligible?: boolean;
  docsAvailable?: boolean;
  trainingAvailable?: boolean;
};

export type FleetVehicle = {
  plate: string;
  model: string;
  year: number;
  driver: string;
  svc: ServiceKey[];
  insurance: string;
  inspection: "ok" | "due_30d" | null;
  status: "active" | "maintenance";
};

export type FleetTrip = {
  id: string;
  svc: ServiceKey;
  driver: string;
  tenant: string;
  sponsorFunded?: boolean;
  benefitReference?: string | null;
  pickup: string;
  fare: string;
  commission: string;
  reimbursement?: string | null;
  status: "completed" | "in_progress" | "cancelled";
  date: string;
  grossAmountMinor?: number;
  shareAmountMinor?: number;
  currency?: string;
};

export type StatementLine = {
  key: string;
  v: string;
  sign: "+" | "−";
  reimbursement?: string | null;
};

export type FleetCase = {
  id: string;
  type: "complaint" | "incident";
  cat: string;
  driver: string;
  severity: "high" | "medium" | "low";
  responsibility: "fleet" | "shared" | "platform" | "unattributed";
  status: string;
  actionDescriptor?: FleetCaseItem["actionDescriptor"];
  sla: "breached" | "on_track" | "unknown";
  date: string;
};

export type FleetQuality = {
  key: string;
  v: string;
  tone: "success" | "warn" | "neutral";
  delta: string;
};

export type FleetDashboardSupplemental = {
  missingDocsDrivers: string;
  openCases: string;
  trainingCompletion: string;
};

export type FleetAttentionBanner = {
  tone: "warn" | "danger" | "info";
  titleKey: string;
  bodyKey: string;
};

export function getCurrentPeriodMonth(): string {
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

export type DataSource = "live" | "fallback";

// --- shared formatters / enum maps -----------------------------------------

function formatMoney(amount: MoneyAmount | null | undefined): string {
  if (!amount) {
    return "—";
  }
  const major = Math.round(amount.amountMinor / 100);
  const grouped = major.toLocaleString("en-US");
  return amount.currency === "TWD"
    ? `NT$ ${grouped}`
    : `${amount.currency} ${grouped}`;
}

function formatOptionalMoney(amount: MoneyAmount | null | undefined) {
  if (!amount || amount.amountMinor <= 0) {
    return null;
  }
  return formatMoney(amount);
}

function parseMoneyToMinor(str?: string | null): number {
  if (!str || str === "—") return 0;
  const match = str.replace(/[^0-9.-]+/g, "");
  const val = parseFloat(match);
  return isNaN(val) ? 0 : Math.round(val * 100);
}

// completedAt is an ISO timestamp; the trip table shows "MM-DD HH:mm".
function formatTripTimestamp(iso: string): string {
  const match = iso.match(/^\d{4}-(\d{2}-\d{2})T(\d{2}:\d{2})/);
  return match ? `${match[1]} ${match[2]}` : iso;
}

const SERVICE_BUCKET_TO_KEY: Record<Phase1ServiceBucket, ServiceKey> = {
  standard_taxi: "realtime",
  business_dispatch: "business",
};

function mapServiceBuckets(buckets: Phase1ServiceBucket[]): ServiceKey[] {
  return [
    ...new Set(
      buckets
        .map((bucket) => SERVICE_BUCKET_TO_KEY[bucket])
        .filter((key): key is ServiceKey => Boolean(key)),
    ),
  ];
}

function mapDriverStatus(state: DriverWorkState): FleetDriver["status"] {
  switch (state) {
    case "available":
      return "available";
    case "reserved":
    case "enroute":
    case "arrived":
    case "on_trip":
      return "on_trip";
    case "paused":
      return "break";
    default:
      // offline, suspended, incident_hold
      return "offline";
  }
}

// --- drivers ----------------------------------------------------------------

export interface DriversView {
  rows: FleetDriver[];
  source: DataSource;
  error?: string | null;
  docsAvailable?: boolean;
  trainingAvailable?: boolean;
}

async function readAcademyMetrics(
  portal: ServerFleetPartnerClient,
  includeRoster: boolean,
) {
  try {
    // Keep the shared shell and unrelated loaders independent of Academy.
    const [
      { getServerFleetTrainingClient },
      { CONTROL_PLANE_REQUEST_AUTH_HEADER },
    ] = await Promise.all([
      import("./academy-api.server"),
      import("@drts/control-plane-auth"),
    ]);
    const academy = await getServerFleetTrainingClient();
    // The adapters have different cookie precedence. Never combine two sessions,
    // even when both have access to the same fleet.
    const headers = academy.client.defaultHeaders;
    const authorization =
      headers[CONTROL_PLANE_REQUEST_AUTH_HEADER] ?? headers.authorization;
    if (
      !authorization ||
      authorization !== portal.client.defaultHeaders.authorization ||
      !portal.fleetPartnerId ||
      academy.fleetPartnerId !== portal.fleetPartnerId ||
      academy.queryFleetPartnerId !== portal.fleetPartnerId
    )
      return null;

    const [summary, roster] = await Promise.all([
      academy.getFleetTrainingSummary(),
      includeRoster ? academy.listFleetDriverRoster() : null,
    ]);
    if (
      summary.source !== "authoritative" ||
      summary.fleetPartnerId !== portal.fleetPartnerId
    ) {
      return null;
    }

    return {
      completionPct: summary.summary.completionPct,
      byDriver: roster ? projectDriverTraining(summary.rows, roster) : null,
    };
  } catch (err) {
    if (isFleetSessionRedirect(err) || isConfigError(err)) throw err;
    // A denied or unavailable Academy read leaves ordinary Fleet data usable.
    return null;
  }
}

function projectDriverTraining(
  rows: FleetTrainingSummaryRow[],
  roster: ApiListData<FleetDriverRosterItem>,
) {
  const byDriver = new Map<string, FleetDriver["training"]>();
  // Academy's fleetTraining() puts the required course code in rows[].en.
  // A partial or ambiguous record cannot establish completion.
  const required = new Set(rows.map((row) => row.en));
  if (
    !required.size ||
    required.size !== rows.length ||
    roster.pageInfo.totalItems !== roster.items.length
  )
    return byDriver;

  const courses = new Map<string, Map<string, boolean>>();
  for (const item of roster.items) {
    const results = courses.get(item.driverId) ?? new Map<string, boolean>();
    if (!required.has(item.courseCode) || results.has(item.courseCode)) {
      byDriver.set(item.driverId, "unavailable");
    }
    results.set(
      item.courseCode,
      item.status === "passed" && item.isOverdue === false,
    );
    courses.set(item.driverId, results);
  }
  for (const [driverId, results] of courses) {
    if (byDriver.has(driverId) || results.size !== required.size) continue;
    byDriver.set(
      driverId,
      [...results.values()].every(Boolean) ? "complete" : "pending",
    );
  }
  return byDriver;
}

function mapDriver(
  record: FleetPartnerPortalDriverRecord,
  training: FleetDriver["training"],
): FleetDriver {
  return {
    id: record.driverId,
    name: record.name,
    plate: record.currentVehiclePlateNo ?? "—",
    status: mapDriverStatus(record.workState),
    license: record.licensesValid ? "valid" : "expires_30d",
    // Not surfaced by /api/fleet-partner/drivers — mark unavailable explicitly.
    docs: "unavailable",
    training,
    // The roster has neither a rolling 30-day count nor a driver rating.
    trips30: null,
    rating: null,
    svc: mapServiceBuckets(record.supportedServiceBuckets),
    dispatchEligible: Boolean(record.dispatchEligible),
    docsAvailable: false,
    trainingAvailable: training !== "unavailable",
  };
}

function isConfigError(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.message.includes("Missing fleet scope configuration")
  );
}

export async function loadDrivers(): Promise<DriversView> {
  return loadDriverRows(true);
}

async function loadDriverRows(includeTraining: boolean): Promise<DriversView> {
  try {
    const portal = await getServerFleetPartnerClient();
    const records = await portal.client.listFleetPortalDrivers();
    const metrics =
      includeTraining && records.length
        ? await readAcademyMetrics(portal, true)
        : null;
    const rows = records.map((record) =>
      mapDriver(
        record,
        record.fleetPartnerId === portal.fleetPartnerId
          ? (metrics?.byDriver?.get(record.driverId) ?? "unavailable")
          : "unavailable",
      ),
    );
    // An empty list from a reachable endpoint is legitimate zero data, not a
    // failure — render the live (empty) result rather than demo fixtures.
    return {
      rows,
      source: "live",
      error: null,
      docsAvailable: false,
      trainingAvailable:
        rows.length > 0 && rows.every((row) => row.trainingAvailable),
    };
  } catch (err) {
    if (isFleetSessionRedirect(err)) throw err;
    if (isConfigError(err)) {
      throw err;
    }
    const message = err instanceof Error ? err.message : "READ_FAILED";
    return {
      rows: [],
      source: "fallback",
      error: message,
      docsAvailable: false,
      trainingAvailable: false,
    };
  }
}

export interface DriverTabCounts {
  all: number | string;
  available: number | string;
  missingDocs: number | string;
  trainingIncomplete: number | string;
}

export function scopeDriverRows(
  rows: FleetDriver[],
  params: { q?: string | undefined },
): FleetDriver[] {
  if (!params.q) return rows;
  const q = params.q.toLowerCase();
  return rows.filter(
    (r) =>
      r.name.toLowerCase().includes(q) ||
      r.plate.toLowerCase().includes(q) ||
      r.id.toLowerCase().includes(q),
  );
}

function canAcceptDispatch(driver: FleetDriver): boolean {
  return driver.dispatchEligible ?? driver.status === "available";
}

export function computeDriverTabCounts(
  scopedRows: FleetDriver[],
  flags?: {
    docsAvailable?: boolean | undefined;
    trainingAvailable?: boolean | undefined;
  },
): DriverTabCounts {
  const docsAvailable = flags?.docsAvailable ?? false;
  const trainingAvailable = flags?.trainingAvailable ?? false;

  return {
    all: scopedRows.length,
    available: scopedRows.filter(canAcceptDispatch).length,
    missingDocs: docsAvailable
      ? scopedRows.filter(
          (r) =>
            r.license !== "valid" ||
            (r.docs !== "complete" && r.docs !== "unavailable"),
        ).length
      : "—",
    trainingIncomplete: trainingAvailable
      ? scopedRows.filter(
          (r) => r.training !== "complete" && r.training !== "unavailable",
        ).length
      : "—",
  };
}

export function filterDriversForTab(
  scopedRows: FleetDriver[],
  activeTabKey: string,
  flags?: {
    docsAvailable?: boolean | undefined;
    trainingAvailable?: boolean | undefined;
  },
): FleetDriver[] {
  const docsAvailable = flags?.docsAvailable ?? false;
  const trainingAvailable = flags?.trainingAvailable ?? false;

  return scopedRows.filter((r) => {
    if (activeTabKey === "available" && !canAcceptDispatch(r)) {
      return false;
    }
    if (activeTabKey === "missingDocs") {
      if (docsAvailable) {
        if (r.docs === "complete" && r.license === "valid") {
          return false;
        }
      } else {
        // Unknown document review data is not filtered as complete.
      }
    }
    if (
      activeTabKey === "trainingIncomplete" &&
      (trainingAvailable || r.trainingAvailable)
    ) {
      return r.training !== "complete";
    }
    return true;
  });
}

export function getDriverNoticeBody(
  key: "trainingIncomplete" | "missingDocs",
  locale: string,
): string {
  if (locale === "zh") {
    if (key === "trainingIncomplete") {
      return "部分或全部駕駛的教育訓練資料暫時無法取得，清單保留訓練狀態不明的駕駛。";
    }
    return "駕駛文件審查資料尚未串接後端 API，目前欄位標記為未串接，不以假資料篩選排除人員。";
  }
  if (key === "trainingIncomplete") {
    return "Some or all training records are unavailable. Drivers with unknown training status remain in the list.";
  }
  return "Driver document review is not yet integrated with the fleet API. Showing drivers without assuming complete documents.";
}

// --- vehicles ---------------------------------------------------------------

export interface VehiclesView {
  rows: FleetVehicle[];
  source: DataSource;
  error?: string | null;
}

function mapVehicle(record: FleetPartnerPortalVehicleRecord): FleetVehicle {
  return {
    plate: record.plateNo,
    // model / year / inspection are not surfaced by the vehicles endpoint yet.
    model: "—",
    year: 0,
    driver: record.activeDriverNames[0] ?? "—",
    svc: mapServiceBuckets(record.supportedServiceBuckets),
    insurance: record.insuranceStatus === "valid" ? "valid" : "expired",
    inspection: null,
    status: record.dispatchableFlag ? "active" : "maintenance",
  };
}

export async function loadVehicles(): Promise<VehiclesView> {
  try {
    const { client } = await getServerFleetPartnerClient();
    const records = await client.listFleetPortalVehicles();
    // Empty but reachable === legitimate zero data; keep it live.
    return { rows: records.map(mapVehicle), source: "live", error: null };
  } catch (err) {
    if (isFleetSessionRedirect(err)) throw err;
    if (isConfigError(err)) {
      throw err;
    }
    const message = err instanceof Error ? err.message : "READ_FAILED";
    return { rows: [], source: "fallback", error: message };
  }
}

// --- trips ------------------------------------------------------------------

export interface TripsView {
  rows: FleetTrip[];
  source: DataSource;
  error?: string | null;
}

function mapTripStatus(
  status: FleetPartnerPortalTripRecord["status"],
): FleetTrip["status"] {
  if (status === "completed") {
    return "completed";
  }
  if (status === "cancelled" || status === "dispatch_failed") {
    return "cancelled";
  }
  return "in_progress";
}

function mapTripService(record: FleetPartnerPortalTripRecord): ServiceKey {
  if (record.businessDispatchSubtype === "credit_card_airport_transfer") {
    return "airport";
  }
  if (record.businessDispatchSubtype === "enterprise_dispatch") {
    return "business";
  }
  if (record.businessDispatchSubtype === "insurance_replacement_vehicle") {
    return "insurance";
  }
  if (record.businessDispatchSubtype === "travel_agency_transfer") {
    return "travel";
  }
  return "realtime";
}

function mapTrip(record: FleetPartnerPortalTripRecord): FleetTrip {
  return {
    id: record.orderId,
    svc: mapTripService(record),
    driver: record.driverName ?? "—",
    tenant:
      record.partnerProgramId ??
      record.partnerId ??
      record.tenantServiceProgramId ??
      "—",
    sponsorFunded: record.sponsorFunded,
    benefitReference: record.benefitReference,
    pickup: record.pickupAddress ?? "—",
    fare: formatMoney(record.grossEarning),
    commission: formatMoney(record.fleetShareAmount),
    reimbursement: formatOptionalMoney(record.reimbursementAmount),
    status: mapTripStatus(record.status),
    date: formatTripTimestamp(record.completedAt),
    grossAmountMinor: record.grossEarning?.amountMinor ?? 0,
    shareAmountMinor: record.fleetShareAmount?.amountMinor ?? 0,
    currency:
      record.grossEarning?.currency ??
      record.fleetShareAmount?.currency ??
      "TWD",
  };
}

export async function loadTrips(periodMonth?: string): Promise<TripsView> {
  const currentPeriod = periodMonth ?? getCurrentPeriodMonth();
  try {
    const { client } = await getServerFleetPartnerClient();
    const records = await client.listFleetPortalTrips(currentPeriod);
    // Empty but reachable === legitimate zero data; keep it live.
    return { rows: records.map(mapTrip), source: "live", error: null };
  } catch (err) {
    if (isFleetSessionRedirect(err)) throw err;
    if (isConfigError(err)) {
      throw err;
    }
    const message = err instanceof Error ? err.message : "READ_FAILED";
    return { rows: [], source: "fallback", error: message };
  }
}

// --- quality ----------------------------------------------------------------

export interface QualityView {
  metrics: FleetQuality[];
  source: DataSource;
  error?: string | null;
}

function mapQualityMetrics(
  record: FleetPartnerPortalQualityMetricsRecord,
): FleetQuality[] {
  const totalTrips = record.totalCompletedTrips + record.cancelledTripCount;
  const cancelRate =
    totalTrips > 0 ? (record.cancelledTripCount / totalTrips) * 100 : 0;
  // "在線司機" is the online subset, derived from the active roster minus the
  // offline count — activeDriverCount alone is the full roster and overstates
  // who is online.
  const onlineDriverCount = Math.max(
    record.activeDriverCount - record.offlineDriverCount,
    0,
  );
  return [
    {
      key: "completed_trips",
      v: record.totalCompletedTrips.toLocaleString("en-US"),
      tone: "success",
      delta: "—",
    },
    {
      key: "cancel_rate",
      v: `${cancelRate.toFixed(1)}%`,
      tone: cancelRate > 5 ? "warn" : "neutral",
      delta: "—",
    },
    {
      key: "proof_pending",
      v: record.proofPendingTripCount.toLocaleString("en-US"),
      tone: record.proofPendingTripCount > 0 ? "warn" : "success",
      delta: "—",
    },
    {
      key: "online_drivers",
      v: onlineDriverCount.toLocaleString("en-US"),
      tone: "neutral",
      delta: "—",
    },
    {
      key: "license_invalid_drivers",
      v: record.licenseInvalidDriverCount.toLocaleString("en-US"),
      tone: record.licenseInvalidDriverCount > 0 ? "warn" : "success",
      delta: "—",
    },
    {
      key: "share_amount",
      v: formatMoney(record.shareAmount),
      tone: "neutral",
      delta: "—",
    },
  ];
}

export async function loadQuality(periodMonth?: string): Promise<QualityView> {
  const currentPeriod = periodMonth ?? getCurrentPeriodMonth();
  try {
    const { client } = await getServerFleetPartnerClient();
    const record = await client.getFleetPortalQualityMetrics(currentPeriod);
    return { metrics: mapQualityMetrics(record), source: "live", error: null };
  } catch (err) {
    if (isFleetSessionRedirect(err)) throw err;
    if (isConfigError(err)) {
      throw err;
    }
    const message = err instanceof Error ? err.message : "READ_FAILED";
    return { metrics: [], source: "fallback", error: message || "READ_FAILED" };
  }
}

// --- statements -------------------------------------------------------------

export interface StatementsView {
  rows: FleetStatement[];
  source: DataSource;
  error?: string | null;
}

function mapStatement(record: FleetPartnerStatementRecord): FleetStatement {
  const tripLineCount = record.lines.filter((line) => line.orderId).length;
  return {
    id: record.statementId,
    period: record.periodMonth,
    trips: tripLineCount,
    sponsorFundedTrips: record.sponsorFundedTripCount,
    payable: formatMoney(record.shareAmount),
    reimbursement: formatOptionalMoney(record.reimbursementAmount),
    status: record.payoutStatus === "paid" ? "paid" : "pending_confirm",
    issued: record.createdAt.slice(0, 10),
    ...mapStatementDecision(record),
  };
}

function isStatementAuthorityError(err: unknown) {
  const status =
    err && typeof err === "object" && "statusCode" in err
      ? (err as { statusCode: unknown }).statusCode
      : null;
  return status === 401 || status === 403;
}

export async function loadStatements(): Promise<StatementsView> {
  try {
    const { client } = await getServerFleetPartnerClient();
    const records = await client.listFleetPortalStatements();
    // Empty but reachable === legitimate zero data; keep it live.
    return { rows: records.map(mapStatement), source: "live", error: null };
  } catch (err) {
    if (isFleetSessionRedirect(err)) throw err;
    if (isConfigError(err) || isStatementAuthorityError(err)) {
      throw err;
    }
    const message = err instanceof Error ? err.message : "READ_FAILED";
    return { rows: [], source: "fallback", error: message || "READ_FAILED" };
  }
}

// --- statement detail (line-level, single statement) ------------------------
//
// The list endpoint (`listFleetPortalStatements`) already returns every
// line for every statement it's authoritative for one fleet partner (the
// backend scopes the query by the caller's `x-fleet-partner-id`). Detail is
// therefore derived from the same live call as the list/revenue views
// instead of a second endpoint, which is what keeps period/list/detail
// downloads in agreement (SR-FLEET-SETTLE-001 acceptance: "同一statement
// period/list/detail/download一致"). A statement id that isn't present in
// the caller's scoped list — whether it belongs to another fleet partner or
// simply doesn't exist — resolves to `statement: null`, which callers must
// render as "not found", never as an empty-but-generated statement.

export type StatementDetailLine = {
  lineId: string;
  formula: string;
  orderId: string | null;
  driverId: string | null;
  grossEarning: string | null;
  driverNetAmount: string | null;
  shareAmount: string;
  sponsorFunded: boolean;
  completedAt: string | null;
};

export type FleetStatementDetail = FleetStatement & {
  lines: StatementDetailLine[];
};

export interface StatementDetailView {
  statement: FleetStatementDetail | null;
  source: DataSource;
  error?: string | null;
}

function mapStatementDetailLine(
  line: FleetPartnerStatementLineRecord,
): StatementDetailLine {
  return {
    lineId: line.lineId,
    formula: line.formula,
    orderId: line.orderId,
    driverId: line.driverId,
    grossEarning: formatOptionalMoney(line.grossEarning),
    driverNetAmount: formatOptionalMoney(line.driverNetAmount),
    shareAmount: formatMoney(line.shareAmount),
    sponsorFunded: line.metadata.sponsorFunded,
    completedAt: line.completedAt,
  };
}

function mapStatementDetail(
  record: FleetPartnerStatementRecord,
): FleetStatementDetail {
  return {
    ...mapStatement(record),
    lines: record.lines.map(mapStatementDetailLine),
  };
}

export async function loadStatementDetail(
  statementId: string,
): Promise<StatementDetailView> {
  try {
    const { client } = await getServerFleetPartnerClient();
    const records = await client.listFleetPortalStatements();
    const match = records.find((record) => record.statementId === statementId);
    return {
      statement: match ? mapStatementDetail(match) : null,
      source: "live",
      error: null,
    };
  } catch (err) {
    if (isFleetSessionRedirect(err)) throw err;
    if (isConfigError(err) || isStatementAuthorityError(err)) {
      throw err;
    }
    // Like the list view, detail reports read failures without fixture data —
    // a requested id that cannot be read must never resolve to someone
    // else's (or an unrelated historical) statement.
    const message = err instanceof Error ? err.message : "READ_FAILED";
    return {
      statement: null,
      source: "fallback",
      error: message || "READ_FAILED",
    };
  }
}

// --- revenue (derived from the latest statement) ----------------------------

// Maps a backend formula bucket to its central `revenue.line.<key>` translation
// key; display copy lives in translations.ts, not here.
const REVENUE_FORMULA_KEYS: Record<string, string> = {
  percent_of_gross: "per_trip",
  fixed_per_trip: "per_trip_fixed",
  monthly_fixed: "mgmt_fee",
  tiered_bonus: "performance",
  sponsor_funded_airport: "sponsor_airport",
};

export interface RevenueView {
  period: string;
  status: string;
  payable: string;
  lines: StatementLine[];
  source: DataSource;
  statement: FleetStatement | null;
  availablePeriods: string[];
  fleetPartnerId: string | null;
  error: string | null;
}

function mapStatementLines(
  record: FleetPartnerStatementRecord,
): StatementLine[] {
  // Aggregate statement lines into the canvas breakdown buckets. Sponsor-funded
  // airport trips are called out separately so fleet finance can reconcile the
  // later reimbursement batch without changing the card layout.
  const buckets = new Map<string, number>();
  for (const line of record.lines) {
    const bucketKey = line.metadata.sponsorFunded
      ? "sponsor_funded_airport"
      : line.formula;
    const current = buckets.get(bucketKey) ?? 0;
    buckets.set(bucketKey, current + line.shareAmount.amountMinor);
  }
  const currency = record.shareAmount.currency;
  return [...buckets.entries()].map(([formula, amountMinor]) => {
    const key = REVENUE_FORMULA_KEYS[formula] ?? formula;
    return {
      key,
      v: formatMoney({ currency, amountMinor: Math.abs(amountMinor) }),
      sign: amountMinor < 0 ? "−" : "+",
      reimbursement:
        formula === "sponsor_funded_airport" &&
        record.reimbursementAmount.amountMinor > 0
          ? formatOptionalMoney(record.reimbursementAmount)
          : null,
    };
  });
}

export interface TripTabCounts {
  all: number;
  realtime: number;
  business: number;
  airport: number;
  insurance: number;
  travel: number;
}

export function scopeTripRows(
  rows: FleetTrip[],
  params: { q?: string | undefined; status?: string | undefined },
): FleetTrip[] {
  return rows.filter((r) => {
    if (
      params.status &&
      params.status !== "all" &&
      r.status !== params.status
    ) {
      return false;
    }
    if (params.q) {
      const q = params.q.toLowerCase();
      const match =
        r.id.toLowerCase().includes(q) ||
        r.driver.toLowerCase().includes(q) ||
        r.pickup.toLowerCase().includes(q);
      if (!match) {
        return false;
      }
    }
    return true;
  });
}

export function computeTripTabCounts(scopedRows: FleetTrip[]): TripTabCounts {
  return {
    all: scopedRows.length,
    realtime: scopedRows.filter((r) => r.svc === "realtime").length,
    business: scopedRows.filter((r) => r.svc === "business").length,
    airport: scopedRows.filter((r) => r.svc === "airport").length,
    insurance: scopedRows.filter((r) => r.svc === "insurance").length,
    travel: scopedRows.filter((r) => r.svc === "travel").length,
  };
}

export function filterTripsForService(
  scopedRows: FleetTrip[],
  currentSvc: string,
): FleetTrip[] {
  if (currentSvc !== "all") {
    return scopedRows.filter((r) => r.svc === currentSvc);
  }
  return scopedRows;
}

export async function loadRevenue(periodMonth?: string): Promise<RevenueView> {
  const empty: RevenueView = {
    period: periodMonth ?? getCurrentPeriodMonth(),
    status: "—",
    payable: "—",
    lines: [],
    source: "live",
    statement: null,
    availablePeriods: [],
    fleetPartnerId: null,
    error: null,
  };
  try {
    const { client, fleetPartnerId } = await getServerFleetPartnerClient();
    empty.fleetPartnerId = fleetPartnerId;
    // One scoped read supplies the month choices, total, lines and decision.
    // A requested missing month must never fall through to another statement.
    const records = await client.listFleetPortalStatements();
    const availablePeriods = [
      ...new Set(records.map((record) => record.periodMonth)),
    ].sort((a, b) => b.localeCompare(a));
    const period = periodMonth ?? availablePeriods[0] ?? empty.period;
    const selected = records.find((record) => record.periodMonth === period);
    if (!selected) {
      return { ...empty, period, availablePeriods };
    }
    const statement = mapStatement(selected);
    return {
      period,
      status: statementDisplayStatus(statement),
      payable: statement.payable,
      lines: mapStatementLines(selected),
      source: "live",
      statement,
      availablePeriods,
      fleetPartnerId,
      error: null,
    };
  } catch (err) {
    if (isFleetSessionRedirect(err)) throw err;
    if (isConfigError(err)) {
      throw err;
    }
    return {
      ...empty,
      source: "fallback",
      error: err instanceof Error ? err.message : "READ_FAILED",
    };
  }
}

// --- dashboard --------------------------------------------------------------

export interface DashboardView {
  fleetPartnerId: string | null;
  driverCount: string;
  driverStatusSummary: {
    online: string;
    offline: string;
  };
  dispatchable: string;
  completedTrips: string;
  share: string;
  grossRevenue: string;
  supply: { svc: ServiceKey; pct: number; n: string }[];
  recentTrips: FleetTrip[];
  recentTripsSource: DataSource;
  source: DataSource;
  supplemental: FleetDashboardSupplemental;
  attention: FleetAttentionBanner[];
  supplementalSource: DataSource;
  periodMonth: string;
  dataTimestamp: string;
  error?: string | null;
  driversError?: string | null;
  tripsError?: string | null;
  aggregateError?: string | null;
}

export async function loadDashboard(
  periodMonth?: string,
): Promise<DashboardView> {
  const currentPeriod = periodMonth ?? getCurrentPeriodMonth();
  const dataTimestamp = new Date().toISOString();

  // Load client to ensure configuration is valid
  let portal: ServerFleetPartnerClient | null = null;
  try {
    portal = await getServerFleetPartnerClient();
  } catch (err) {
    if (isFleetSessionRedirect(err)) throw err;
    if (isConfigError(err)) {
      throw err;
    }
  }

  // Load authoritative lists concurrently to keep dashboard and lists strictly in sync
  const [driversView, tripsView, training] = await Promise.all([
    loadDriverRows(false),
    loadTrips(currentPeriod),
    portal ? readAcademyMetrics(portal, false) : null,
  ]);

  const activeDriverCount = driversView.rows.length;
  const onlineDriverCount = driversView.rows.filter(
    (d) =>
      d.status === "available" ||
      d.status === "on_trip" ||
      d.status === "break",
  ).length;
  const offlineDriverCount = driversView.rows.filter(
    (d) => d.status === "offline",
  ).length;
  const dispatchableDrivers = driversView.rows.filter(canAcceptDispatch);
  const completedTripsCount = tripsView.rows.filter(
    (t) => t.status === "completed",
  ).length;

  let dashboardRecord: FleetPartnerPortalDashboardRecord | null = null;
  let aggregateError: string | null = null;
  if (portal) {
    try {
      dashboardRecord =
        await portal.client.listFleetPortalDashboard(currentPeriod);
    } catch (err) {
      aggregateError =
        err instanceof Error ? err.message : "AGGREGATE_READ_FAILED";
    }
  }

  const driversError = driversView.error ?? null;
  const tripsError = tripsView.error ?? null;

  // Preserve per-source errors: if any primary source fails, report it
  // rather than masking failures behind other reachable sources.
  const errors: string[] = [];
  if (driversError) {
    errors.push(driversError);
  }
  if (tripsError) {
    errors.push(tripsError);
  }
  if (aggregateError && (tripsError || !dashboardRecord)) {
    // If aggregate failed and we could not derive revenue from trips, include aggregate error
    if (tripsError) {
      errors.push(aggregateError);
    }
  }
  const readError = errors.length > 0 ? [...new Set(errors)].join("; ") : null;

  const isLive =
    (driversView.source === "live" ||
      tripsView.source === "live" ||
      Boolean(dashboardRecord)) &&
    !readError;

  const services: ServiceKey[] = [
    "realtime",
    "business",
    "airport",
    "insurance",
    "travel",
  ];
  // If drivers API failed, supply cannot be calculated; distinguish from legitimate zero
  const supply =
    driversError === null
      ? services.map((svc) => {
          const count = dispatchableDrivers.filter((d) =>
            d.svc.includes(svc),
          ).length;
          const pct =
            activeDriverCount > 0
              ? Math.round((count / activeDriverCount) * 100)
              : 0;
          return { svc, pct, n: String(count) };
        })
      : [];

  const docsAvailable = driversView.docsAvailable ?? false;
  const missingDocsDrivers =
    driversError === null && docsAvailable
      ? driversView.rows.filter(
          (d) =>
            d.license !== "valid" ||
            (d.docs !== "complete" && d.docs !== "unavailable"),
        ).length
      : null;

  const supplemental: FleetDashboardSupplemental = {
    missingDocsDrivers:
      missingDocsDrivers !== null ? String(missingDocsDrivers) : "—",
    openCases: "—", // cases endpoint not yet integrated
    trainingCompletion: training?.completionPct ?? "—",
  };

  const attention: FleetAttentionBanner[] = [];
  if (driversError === null) {
    for (const d of driversView.rows) {
      if (d.license === "expires_30d") {
        attention.push({
          tone: "warn",
          titleKey: "dashboard.attention.licenseExpiring",
          bodyKey: "dashboard.attention.licenseExpiringBody",
        });
        break;
      }
    }
  }

  // Revenue derivation:
  // 1. If dashboard aggregate endpoint succeeded, format its authoritative amounts.
  // 2. If aggregate endpoint failed/unavailable, but tripsView succeeded:
  //    Derive from authoritative numeric records (completed trips earnings).
  // 3. If both aggregate and tripsView failed: mark as unavailable ("—") rather than "NT$ 0".
  let shareMoney: string;
  let grossMoney: string;

  if (dashboardRecord) {
    shareMoney = dashboardRecord.shareAmount
      ? formatMoney(dashboardRecord.shareAmount)
      : "NT$ 0";
    grossMoney = dashboardRecord.grossEarningAmount
      ? formatMoney(dashboardRecord.grossEarningAmount)
      : "NT$ 0";
  } else if (tripsError === null) {
    const completedTrips = tripsView.rows.filter(
      (t) => t.status === "completed",
    );
    const totalGrossMinor = completedTrips.reduce(
      (sum, t) => sum + (t.grossAmountMinor ?? parseMoneyToMinor(t.fare)),
      0,
    );
    const totalShareMinor = completedTrips.reduce(
      (sum, t) => sum + (t.shareAmountMinor ?? parseMoneyToMinor(t.commission)),
      0,
    );
    const currency = completedTrips.find((t) => t.currency)?.currency ?? "TWD";

    shareMoney = formatMoney({
      amountMinor: totalShareMinor,
      currency,
    });
    grossMoney = formatMoney({
      amountMinor: totalGrossMinor,
      currency,
    });
  } else {
    shareMoney = "—";
    grossMoney = "—";
  }

  // Driver metrics:
  // When drivers list API fails and no aggregate is available, mark as "—" (unavailable)
  // rather than "0" (which indicates legitimate zero drivers).
  let driverCount: string;
  let driverStatusSummary: { online: string; offline: string };
  let dispatchable: string;

  if (driversError === null) {
    // Use the same mapDriverStatus projection as the list, over the complete
    // partner-scoped affiliation roster, before any page-local q/tab filters.
    // The aggregate's workState !== offline count includes held drivers; it is
    // only a fallback when the authoritative list cannot be read.
    driverCount = activeDriverCount.toLocaleString("en-US");
    driverStatusSummary = {
      online: onlineDriverCount.toLocaleString("en-US"),
      offline: offlineDriverCount.toLocaleString("en-US"),
    };

    dispatchable = dispatchableDrivers.length.toLocaleString("en-US");
  } else if (dashboardRecord) {
    driverCount = dashboardRecord.activeDriverCount.toLocaleString("en-US");
    driverStatusSummary = {
      online: dashboardRecord.onlineDriverCount.toLocaleString("en-US"),
      offline: Math.max(
        dashboardRecord.activeDriverCount - dashboardRecord.onlineDriverCount,
        0,
      ).toLocaleString("en-US"),
    };
    dispatchable =
      dashboardRecord.dispatchEligibleDriverCount.toLocaleString("en-US");
  } else {
    driverCount = "—";
    driverStatusSummary = { online: "—", offline: "—" };
    dispatchable = "—";
  }

  // Completed trips:
  let completedTrips: string;
  if (tripsError === null) {
    completedTrips = (
      dashboardRecord ? dashboardRecord.completedTripCount : completedTripsCount
    ).toLocaleString("en-US");
  } else if (dashboardRecord) {
    completedTrips = dashboardRecord.completedTripCount.toLocaleString("en-US");
  } else {
    completedTrips = "—";
  }

  return {
    fleetPartnerId: portal?.fleetPartnerId ?? null,
    driverCount,
    driverStatusSummary,
    dispatchable,
    completedTrips,
    share: shareMoney,
    grossRevenue: grossMoney,
    supply,
    recentTrips: tripsView.rows.slice(0, 5),
    recentTripsSource: tripsView.source,
    source: isLive ? "live" : "fallback",
    supplemental,
    attention,
    supplementalSource: "fallback",
    periodMonth: currentPeriod,
    dataTimestamp,
    error: readError,
    driversError,
    tripsError,
    aggregateError,
  };
}

// --- views without a portal endpoint yet (fixtures through the seam) --------

export interface FleetCaseItem {
  id: string;
  caseNo: string;
  type: "complaint" | "incident";
  cat: string;
  desc: string;
  driver: string;
  driverId: string;
  severity: "high" | "normal" | "medium" | "low" | "critical";
  responsibility: "fleet" | "shared" | "platform" | "unattributed";
  fleetPartnerId: string;
  status: string;
  slaDueAt: string | null;
  slaBreachedAt: string | null;
  slaBreach: boolean | null;
  slaTone: "danger" | "success" | "neutral";
  slaLabel: string;
  reopenCount: number | null;
  relatedOrder: string | null;
  relatedCall: string | null;
  assignee: string;
  openedAt: string;
  updatedAt: string;
  closedAt?: string | null;
  actionDescriptor: {
    action: string;
    enabled: boolean;
    disabledReasonCode?: string;
    riskLevel?: string;
  };
}

export interface FleetCaseTimelineAttachment {
  attachmentId?: string;
  name: string;
  size: string;
  fileSize?: number;
  downloadUrl?: string;
}

export interface FleetCaseTimelineEvent {
  entryId: string;
  caseId: string;
  at: string;
  tone: "accent" | "warn" | "danger" | "success";
  t: string;
  actor: string;
  actorRealm: "ops" | "tenant" | "system" | "unknown";
  body: string;
  attachments?: FleetCaseTimelineAttachment[];
  presentation?:
    | { kind: "fleet_reply"; body: string; actorLabel?: "fleet_manager" }
    | { kind: "complaint_note" }
    | { kind: "complaint_escalation"; caseNo: string; reason: string }
    | {
        kind: "settlement_dispute_created";
        fleetId: string;
        statementId: string;
        actorId: string;
        reason: string;
      };
}

export interface FleetCaseAttachmentRecord {
  attachmentId: string;
  caseId: string;
  fleetPartnerId: string;
  name: string;
  size: string;
  fileSize: number;
  contentType: string;
  state: "done" | "uploading" | "fail";
  pct?: number;
  uploadedAt: string;
  uploadedBy: string;
  objectKey: string;
}

export interface CaseDetailView {
  caseDetail: FleetCaseItem | null;
  timeline: FleetCaseTimelineEvent[];
  attachments: FleetCaseAttachmentRecord[];
  source: DataSource;
  error?: string | null;
}

export interface CasesView {
  rows: FleetCase[];
  source: DataSource;
  connected?: boolean;
  error?: string | null;
}

export async function loadCases(): Promise<CasesView> {
  try {
    const { client } = await getServerFleetPartnerClient();
    const records = await client.getList<FleetCaseItem>(
      "/api/fleet-partner/cases",
    );
    const rows: FleetCase[] = records.map((r) => ({
      id: r.id,
      type: r.type,
      cat: r.cat,
      driver: r.driver,
      severity:
        r.severity === "high"
          ? "high"
          : r.severity === "normal" || r.severity === "medium"
            ? "medium"
            : "low",
      responsibility: r.responsibility,
      status: r.status,
      ...(r.actionDescriptor ? { actionDescriptor: r.actionDescriptor } : {}),
      sla:
        r.slaBreach === null
          ? "unknown"
          : r.slaBreach
            ? "breached"
            : "on_track",
      date: r.openedAt ? r.openedAt.slice(0, 10) : "",
    }));
    return { rows, source: "live", connected: true, error: null };
  } catch (err) {
    if (isFleetSessionRedirect(err)) throw err;
    if (isConfigError(err)) {
      throw err;
    }
    const message = err instanceof Error ? err.message : "READ_FAILED";
    return {
      rows: [],
      source: "fallback",
      connected: false,
      error: message || "READ_FAILED",
    };
  }
}

export async function loadCaseDetail(caseId: string): Promise<CaseDetailView> {
  try {
    const { client } = await getServerFleetPartnerClient();
    const [detailRes, timelineRes] = await Promise.all([
      client.get<{
        caseDetail: FleetCaseItem;
        attachments: FleetCaseAttachmentRecord[];
      }>(`/api/fleet-partner/cases/${caseId}`),
      client.getList<FleetCaseTimelineEvent>(
        `/api/fleet-partner/cases/${caseId}/timeline`,
      ),
    ]);
    return {
      caseDetail: detailRes.caseDetail,
      attachments: detailRes.attachments || [],
      timeline: timelineRes || [],
      source: "live",
      error: null,
    };
  } catch (err) {
    if (isFleetSessionRedirect(err)) throw err;
    if (isConfigError(err)) {
      throw err;
    }
    // A read failure must never resolve to another case's data regardless
    // of the requested caseId — report the explicit failure instead.
    const message = err instanceof Error ? err.message : "READ_FAILED";
    return {
      caseDetail: null,
      timeline: [],
      attachments: [],
      source: "fallback",
      error: message || "READ_FAILED",
    };
  }
}

export async function submitCaseReply(
  caseId: string,
  content: string,
  idempotencyKey?: string,
  attachmentIds?: string[],
) {
  const { client } = await getServerFleetPartnerClient();
  return client.post(`/api/fleet-partner/cases/${caseId}/reply`, {
    body: { content, idempotencyKey, attachmentIds },
  });
}

export async function createCaseAttachmentUploadUrl(
  caseId: string,
  fileName: string,
  fileSize: number,
  contentType: string,
) {
  const { client } = await getServerFleetPartnerClient();
  return client.post<{
    attachmentId: string;
    objectKey: string;
    uploadUrl: string;
    expiresAt: string;
    method: string;
  }>(`/api/fleet-partner/cases/${caseId}/attachments/upload-url`, {
    body: { fileName, fileSize, contentType },
  });
}

export async function confirmCaseAttachmentUpload(
  caseId: string,
  command: {
    attachmentId: string;
    objectKey: string;
    fileName: string;
    fileSize: number;
    contentType: string;
  },
) {
  const { client } = await getServerFleetPartnerClient();
  return client.post<FleetCaseAttachmentRecord>(
    `/api/fleet-partner/cases/${caseId}/attachments/confirm`,
    {
      body: command,
    },
  );
}

export async function getCaseAttachmentReadUrl(
  caseId: string,
  attachmentId: string,
) {
  const { client } = await getServerFleetPartnerClient();
  return client.get<{
    attachmentId: string;
    name: string;
    downloadUrl: string;
    expiresAt: string;
    authorized: boolean;
  }>(`/api/fleet-partner/cases/${caseId}/attachments/${attachmentId}/read-url`);
}

// A document pending fleet review, surfaced from the supply-submission
// documents the fleet-partner endpoint already exposes (there is no
// dedicated /api/fleet-partner/documents endpoint yet).
export interface PendingSupplyDocument {
  documentId: string;
  submissionId: string;
  documentType: string;
}

export interface DocumentsView {
  rows: PendingSupplyDocument[];
  source: DataSource;
  error?: string | null;
}

export async function loadDocuments(): Promise<DocumentsView> {
  try {
    const { client } = await getServerFleetPartnerClient();
    const submissions = await client.listFleetPortalSupplySubmissions();
    const rows: PendingSupplyDocument[] = submissions.flatMap((entry) =>
      entry.documents
        .filter((doc) => doc.reviewStatus === "pending")
        .map((doc) => ({
          documentId: doc.documentId,
          submissionId: doc.submissionId,
          documentType: doc.documentType,
        })),
    );
    return { rows, source: "live", error: null };
  } catch (err) {
    if (isFleetSessionRedirect(err)) throw err;
    if (isConfigError(err)) {
      throw err;
    }
    const message = err instanceof Error ? err.message : "READ_FAILED";
    return { rows: [], source: "fallback", error: message || "READ_FAILED" };
  }
}

// --- shell nav badges -------------------------------------------------------

// Counts shown as nav badges in the global shell. Each is derived from the
// same live endpoint seam the corresponding page renders from — drivers,
// pending supply documents, and cases. The shell never hardcodes a count. A read
// failure yields 0 (no badge), never a stale or invented count.
export interface NavBadges {
  drivers: number;
  documents: number;
  cases: number;
}

export async function loadNavBadges(): Promise<NavBadges> {
  const [drivers, documents, cases] = await Promise.all([
    loadDriverRows(false),
    loadDocuments(),
    loadCases(),
  ]);
  return {
    drivers: drivers.rows.length,
    documents: documents.rows.length,
    cases: cases.rows.length,
  };
}
