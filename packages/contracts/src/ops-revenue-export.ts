import {
  isIso8601InstantWithTimezone,
  type DriverTaskRecord,
  type MoneyAmount,
  type OwnedOrderRecord,
} from "./index";

type RevenueOrder = Pick<
  OwnedOrderRecord,
  | "orderId"
  | "serviceBucket"
  | "businessDispatchSubtype"
  | "partnerId"
  | "orderSource"
  | "quotedFare"
  | "quotedFareSource"
> &
  Partial<Pick<OwnedOrderRecord, "tenantId">>;
type RevenueTask = Pick<
  DriverTaskRecord,
  "taskId" | "orderId" | "status" | "vehicleId" | "completedAt" | "fare"
>;

export interface OpsRevenueSelection {
  referenceMs: number;
  startMs: number;
  endMs: number;
  serviceBucket: RevenueOrder["serviceBucket"] | "all";
  vehicleId: RevenueTask["vehicleId"];
}

export interface OpsRevenueRow {
  tenantId?: string | null;
  taskId: string;
  orderId: string;
  vehicleId: string;
  completedAt: string;
  serviceBucket: RevenueOrder["serviceBucket"] | null;
  channelKey: "tenant" | "partner" | "phone" | "platform";
  isPartner: boolean;
  fare: MoneyAmount | null;
  fareSource: "task.fare" | "order.quotedFare" | null;
  quotedFareSource: RevenueOrder["quotedFareSource"];
}

function channelFor(
  order: RevenueOrder | undefined,
): OpsRevenueRow["channelKey"] {
  if (order?.businessDispatchSubtype === "enterprise_dispatch") return "tenant";
  if (order?.partnerId) return "partner";
  if (order?.orderSource === "phone") return "phone";
  return "platform";
}

/**
 * Both input lists must already be scoped by the caller. Supply the dashboard's
 * [startMs, endMs) for referenceMs explicitly. The range can include completions
 * after the reference, and yesterday can end before it. Completion timestamps
 * must identify instants without relying on the API host's local time zone.
 */
export function selectOpsRevenueRows(
  orders: readonly RevenueOrder[],
  tasks: readonly RevenueTask[],
  selection: OpsRevenueSelection,
): OpsRevenueRow[] {
  const { referenceMs, startMs, endMs, serviceBucket, vehicleId } = selection;
  if (
    ![referenceMs, startMs, endMs].every(Number.isFinite) ||
    startMs >= endMs
  ) {
    return [];
  }

  const ordersById = new Map<string, RevenueOrder>();
  for (const order of orders) {
    if (order?.orderId && !ordersById.has(order.orderId)) {
      ordersById.set(order.orderId, order);
    }
  }

  const rows: OpsRevenueRow[] = [];
  const seenTaskIds = new Set<string>();
  const seenOrderIds = new Set<string>();
  for (const task of tasks) {
    if (!task?.taskId || task.status !== "completed") continue;
    if (seenTaskIds.has(task.taskId)) continue;
    if (task.orderId && seenOrderIds.has(task.orderId)) continue;

    // As in buildRevenueInsights, only a winning pair consumes either ID,
    // even when that pair subsequently fails a filter.
    seenTaskIds.add(task.taskId);
    if (task.orderId) seenOrderIds.add(task.orderId);

    const { completedAt } = task;
    if (!completedAt || !isIso8601InstantWithTimezone(completedAt)) continue;
    const timestamp = Date.parse(completedAt);
    if (
      !Number.isFinite(timestamp) ||
      timestamp < startMs ||
      timestamp >= endMs
    ) {
      continue;
    }
    if (vehicleId !== "all" && task.vehicleId !== vehicleId) continue;

    const order = ordersById.get(task.orderId);
    if (serviceBucket !== "all" && order?.serviceBucket !== serviceBucket) {
      continue;
    }

    const fare = task.fare ?? order?.quotedFare ?? null;
    const fareSource =
      task.fare != null ? "task.fare" : fare ? "order.quotedFare" : null;
    rows.push({
      tenantId: order?.tenantId ?? null,
      taskId: task.taskId,
      orderId: task.orderId,
      vehicleId: task.vehicleId,
      completedAt,
      serviceBucket: order?.serviceBucket ?? null,
      channelKey: channelFor(order),
      isPartner: Boolean(order?.partnerId),
      fare: fare && { ...fare },
      fareSource,
      quotedFareSource:
        fareSource === "order.quotedFare"
          ? (order?.quotedFareSource ?? null)
          : null,
    });
  }
  return rows;
}

export interface OpsRevenueCurrencyIntegrity {
  rowCount: number;
  validFareCount: number;
  missingFareCount: number;
  currencies: readonly string[];
  isMixedCurrency: boolean;
  singleCurrency: string | null;
}

// A blank/whitespace-only currency or a non-safe-integer/negative
// amountMinor (NaN, fractional, negative) is a malformed fare, not a 0
// actual-revenue fare, which is legitimate and must stay valid.
function hasValidFare(
  fare: OpsRevenueRow["fare"],
): fare is OpsRevenueRow["fare"] & { currency: string; amountMinor: number } {
  return (
    fare != null &&
    typeof fare.currency === "string" &&
    fare.currency.trim().length > 0 &&
    Number.isSafeInteger(fare.amountMinor) &&
    fare.amountMinor >= 0
  );
}

/**
 * Reads only rows already produced by `selectOpsRevenueRows` /
 * `selectScopedOpsRevenueRows` — it does not re-run tenant scoping,
 * period/service filtering, or fare-source resolution, and it never
 * converts or sums `fare.amountMinor`. `singleCurrency` is populated only
 * when every row carries a valid fare in the same currency; it is null for
 * an empty row set, for mixed currencies, and whenever any row lacks a
 * valid fare/currency, so callers can never read it as a total safe to use
 * as-is.
 */
export function checkOpsRevenueCurrencyIntegrity(
  rows: readonly OpsRevenueRow[],
): OpsRevenueCurrencyIntegrity {
  const currencySet = new Set<string>();
  let validFareCount = 0;
  let missingFareCount = 0;

  for (const row of rows) {
    const fare = row?.fare;
    if (hasValidFare(fare)) {
      validFareCount++;
      currencySet.add(fare.currency);
    } else {
      missingFareCount++;
    }
  }

  const currencies = Array.from(currencySet).sort();
  const isMixedCurrency = currencies.length > 1;
  const singleCurrency =
    currencies.length === 1 && missingFareCount === 0
      ? (currencies[0] ?? null)
      : null;

  return {
    rowCount: rows.length,
    validFareCount,
    missingFareCount,
    currencies,
    isMixedCurrency,
    singleCurrency,
  };
}

export type OpsRevenueExportDescriptor = {
  action: "export";
  riskLevel: "medium";
} & (
  | { enabled: true }
  | { enabled: false; disabledReasonCode: "ops_revenue_role_required" }
);

export interface OpsRevenueExportQuery extends OpsRevenueSelection {
  period: "today" | "yesterday" | "7d" | "30d";
  /** SHA-256 of the dashboard rows. A consistency check only, never a grant. */
  snapshot: string;
}

/** Fixed field order avoids relying on the property order of API money objects. */
export function opsRevenueExportFields(row: OpsRevenueRow) {
  const fare = hasValidFare(row.fare) ? row.fare : null;
  // The dashboard displays hundredths. Split the integer as text to avoid
  // rounding the last digit when converting large amounts to display units.
  const digits = fare && String(fare.amountMinor).padStart(3, "0");
  return [
    row.completedAt,
    row.tenantId ?? null,
    row.orderId,
    row.taskId,
    row.vehicleId,
    row.serviceBucket,
    row.channelKey,
    digits && `${digits.slice(0, -2)}.${digits.slice(-2)}`,
    fare?.currency ?? null,
    !fare ? null : row.fareSource === "task.fare" ? "actual" : "quoted",
  ] as const;
}

export function opsRevenueSnapshotPayload(
  rows: readonly OpsRevenueRow[],
): string {
  return JSON.stringify(rows.map(opsRevenueExportFields));
}
