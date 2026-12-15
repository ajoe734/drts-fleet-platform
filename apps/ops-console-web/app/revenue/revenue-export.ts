import { createHash } from "node:crypto";
import {
  checkOpsRevenueCurrencyIntegrity,
  opsRevenueSnapshotPayload,
  selectOpsRevenueRows,
  type DriverTaskRecord,
  type OwnedOrderRecord,
} from "@drts/contracts";
import type { RevenueFilters } from "../../lib/ops-analytics";

export function buildRevenueExport(
  orders: OwnedOrderRecord[],
  tasks: DriverTaskRecord[],
  filters: RevenueFilters,
  reference: Date,
) {
  // Mirror buildRevenueInsights' local calendar, including its fixed 24h
  // today/yesterday and calendar-day subtraction for longer periods.
  const midnight = new Date(reference);
  const today = midnight.setHours(0, 0, 0, 0);
  const day = 86_400_000;
  const { period } = filters;
  const startMs =
    period === "yesterday"
      ? today - day
      : midnight.setDate(
          midnight.getDate() -
            (period === "30d" ? 29 : period === "7d" ? 6 : 0),
        );
  const selection = {
    ...filters,
    referenceMs: reference.getTime(),
    startMs,
    endMs: period === "yesterday" ? today : today + day,
  };
  const rows = selectOpsRevenueRows(orders, tasks, selection);
  const integrity = checkOpsRevenueCurrencyIntegrity(rows);
  const totalMinor =
    integrity.singleCurrency === null
      ? null
      : rows.reduce((sum, row) => sum + row.fare!.amountMinor, 0);
  const snapshot = createHash("sha256")
    .update(opsRevenueSnapshotPayload(rows))
    .digest("hex");
  return { query: { ...selection, snapshot }, integrity, totalMinor };
}
