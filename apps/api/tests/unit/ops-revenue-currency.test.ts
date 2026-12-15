import type { DriverTaskRecord, OwnedOrderRecord } from "@drts/contracts";
import { describe, expect, it } from "vitest";
import { checkOpsRevenueCurrencyIntegrity } from "../../src/modules/reporting-filing/ops-revenue-currency";
import {
  selectScopedOpsRevenueRows,
  type ConfirmedTenantScope,
} from "../../src/modules/reporting-filing/ops-revenue-scoped-selection";
import type { OpsRevenueSelection } from "../../src/modules/reporting-filing/ops-revenue-selection";

const selection: OpsRevenueSelection = {
  referenceMs: Date.parse("2026-10-15T12:00:00+08:00"),
  startMs: Date.parse("2026-10-15T00:00:00+08:00"),
  endMs: Date.parse("2026-10-16T00:00:00+08:00"),
  serviceBucket: "all",
  vehicleId: "all",
};

const tenantA: ConfirmedTenantScope = { tenantId: "tenant-a" };

function order(
  orderId: string,
  tenantId: string | null,
  overrides: Partial<OwnedOrderRecord> = {},
) {
  return {
    orderId,
    tenantId,
    serviceBucket: "standard_taxi",
    businessDispatchSubtype: null,
    partnerId: null,
    orderSource: "app",
    quotedFare: { amountMinor: 900, currency: "TWD" },
    quotedFareSource: null,
    ...overrides,
  } satisfies Partial<OwnedOrderRecord>;
}

function task(
  taskId: string,
  orderId: string,
  overrides: Partial<DriverTaskRecord> = {},
) {
  return {
    taskId,
    orderId,
    vehicleId: "A",
    status: "completed",
    completedAt: "2026-10-15T00:00:00+08:00",
    fare: null,
    ...overrides,
  } satisfies Partial<DriverTaskRecord>;
}

describe("checkOpsRevenueCurrencyIntegrity", () => {
  it("reports an empty set explicitly when there are no rows", () => {
    const result = checkOpsRevenueCurrencyIntegrity([]);

    expect(result).toEqual({
      rowCount: 0,
      validFareCount: 0,
      missingFareCount: 0,
      currencies: [],
      isMixedCurrency: false,
      singleCurrency: null,
    });
  });

  it("reports a single, usable currency when every selected row shares it", () => {
    const orders = [
      order("own-1", "tenant-a"),
      order("own-2", "tenant-a"),
    ];
    const tasks = [task("task-1", "own-1"), task("task-2", "own-2")];

    const rows = selectScopedOpsRevenueRows(orders, tasks, tenantA, selection);
    const result = checkOpsRevenueCurrencyIntegrity(rows);

    expect(result.rowCount).toBe(2);
    expect(result.validFareCount).toBe(2);
    expect(result.missingFareCount).toBe(0);
    expect(result.currencies).toEqual(["TWD"]);
    expect(result.isMixedCurrency).toBe(false);
    expect(result.singleCurrency).toBe("TWD");
  });

  it("reproduces a same-tenant TWD quote alongside a USD zero-actual-revenue task and flags the mix", () => {
    const orders = [
      order("quoted", "tenant-a", {
        quotedFare: { amountMinor: 900, currency: "TWD" },
      }),
      order("zero-actual", "tenant-a", {
        quotedFare: { amountMinor: 1200, currency: "TWD" },
      }),
    ];
    const tasks = [
      // No task.fare: falls back to the TWD quote.
      task("quoted-task", "quoted"),
      // Zero actual revenue, but in USD: task.fare must win over the TWD quote.
      task("zero-actual-task", "zero-actual", {
        fare: { amountMinor: 0, currency: "USD" },
      }),
    ];

    const rows = selectScopedOpsRevenueRows(orders, tasks, tenantA, selection);
    expect(rows).toHaveLength(2);
    const zeroActualRow = rows.find((row) => row.orderId === "zero-actual");
    expect(zeroActualRow?.fareSource).toBe("task.fare");
    expect(zeroActualRow?.fare).toEqual({ amountMinor: 0, currency: "USD" });

    const result = checkOpsRevenueCurrencyIntegrity(rows);

    expect(result.rowCount).toBe(2);
    expect(result.validFareCount).toBe(2);
    expect(result.missingFareCount).toBe(0);
    expect(result.currencies).toEqual(["TWD", "USD"]);
    expect(result.isMixedCurrency).toBe(true);
    expect(result.singleCurrency).toBeNull();
  });

  it("is unaffected by a foreign tenant's different currency or by data filtered out of the window/service bucket", () => {
    const orders = [
      order("own", "tenant-a", {
        quotedFare: { amountMinor: 900, currency: "TWD" },
      }),
      // Different tenant, different currency: must be scoped out entirely.
      order("foreign", "tenant-b", {
        quotedFare: { amountMinor: 500, currency: "EUR" },
      }),
      // Same tenant, but wrong serviceBucket for this selection.
      order("filtered-bucket", "tenant-a", {
        serviceBucket: "business_dispatch",
        quotedFare: { amountMinor: 700, currency: "JPY" },
      }),
      // Same tenant and service bucket as "own", but its only task is
      // outside the selection window. A distinct order (not shared with
      // "own") so the window exclusion below is proven by the date check
      // in `selectOpsRevenueRows`, not by its task/order dedup.
      order("own-window", "tenant-a", {
        quotedFare: { amountMinor: 300, currency: "GBP" },
      }),
    ];
    const tasks = [
      task("own-task", "own"),
      task("foreign-task", "foreign", {
        fare: { amountMinor: 500, currency: "EUR" },
      }),
      task("filtered-bucket-task", "filtered-bucket", {
        fare: { amountMinor: 700, currency: "JPY" },
      }),
      // Outside the selection window entirely, same tenant/service, different currency.
      task("filtered-window-task", "own-window", {
        completedAt: "2026-10-20T00:00:00+08:00",
        fare: { amountMinor: 300, currency: "GBP" },
      }),
    ];

    const rows = selectScopedOpsRevenueRows(orders, tasks, tenantA, {
      ...selection,
      serviceBucket: "standard_taxi",
    });

    const result = checkOpsRevenueCurrencyIntegrity(rows);

    expect(result.rowCount).toBe(1);
    expect(result.currencies).toEqual(["TWD"]);
    expect(result.isMixedCurrency).toBe(false);
    expect(result.singleCurrency).toBe("TWD");

    // Widening the window to include 2026-10-20 must bring the
    // previously-excluded GBP task in, proving the exclusion above was the
    // date check and not an accidental order/task dedup against "own".
    const widenedRows = selectScopedOpsRevenueRows(orders, tasks, tenantA, {
      ...selection,
      serviceBucket: "standard_taxi",
      endMs: Date.parse("2026-10-21T00:00:00+08:00"),
    });
    const widenedResult = checkOpsRevenueCurrencyIntegrity(widenedRows);

    expect(widenedResult.rowCount).toBe(2);
    expect(widenedResult.currencies).toEqual(["GBP", "TWD"]);
    expect(widenedResult.isMixedCurrency).toBe(true);
    expect(widenedResult.singleCurrency).toBeNull();
  });

  it("counts rows with no valid fare/currency separately and refuses a single-currency total while any are missing", () => {
    const orders = [
      order("own-1", "tenant-a", {
        quotedFare: { amountMinor: 900, currency: "TWD" },
      }),
      // No quotedFare and no task.fare: this row's fare resolves to null.
      order("own-2", "tenant-a", { quotedFare: null }),
    ];
    const tasks = [task("task-1", "own-1"), task("task-2", "own-2")];

    const rows = selectScopedOpsRevenueRows(orders, tasks, tenantA, selection);
    const result = checkOpsRevenueCurrencyIntegrity(rows);

    expect(result.rowCount).toBe(2);
    expect(result.validFareCount).toBe(1);
    expect(result.missingFareCount).toBe(1);
    // Only one currency was actually observed, but completeness is not met,
    // so no single currency may be treated as directly usable.
    expect(result.currencies).toEqual(["TWD"]);
    expect(result.isMixedCurrency).toBe(false);
    expect(result.singleCurrency).toBeNull();
  });

  it("treats a row with a fare object but an empty currency as missing, not as a silent default", () => {
    const rows = [
      {
        taskId: "t1",
        orderId: "o1",
        vehicleId: "A",
        completedAt: "2026-10-15T00:00:00+08:00",
        serviceBucket: "standard_taxi",
        channelKey: "platform",
        isPartner: false,
        fare: { amountMinor: 900, currency: "" },
        fareSource: "task.fare",
        quotedFareSource: null,
      },
    ] as const;

    const result = checkOpsRevenueCurrencyIntegrity(rows);

    expect(result.rowCount).toBe(1);
    expect(result.validFareCount).toBe(0);
    expect(result.missingFareCount).toBe(1);
    expect(result.currencies).toEqual([]);
    expect(result.singleCurrency).toBeNull();
  });

  it("treats a blank currency or a non-safe-integer/negative amountMinor from the formal selector as a missing fare, not its literal value", () => {
    const orders = [
      order("own-1", "tenant-a", {
        quotedFare: { amountMinor: 900, currency: "TWD" },
      }),
      order("own-blank", "tenant-a"),
      order("own-nan", "tenant-a"),
      order("own-negative", "tenant-a"),
      order("own-fractional", "tenant-a"),
    ];
    const tasks = [
      // No task.fare: falls back to the valid TWD quote above.
      task("task-1", "own-1"),
      task("task-blank", "own-blank", {
        fare: { amountMinor: 100, currency: "   " },
      }),
      task("task-nan", "own-nan", {
        fare: { amountMinor: NaN, currency: "TWD" },
      }),
      task("task-negative", "own-negative", {
        fare: { amountMinor: -1, currency: "TWD" },
      }),
      task("task-fractional", "own-fractional", {
        fare: { amountMinor: 2.5, currency: "TWD" },
      }),
    ];

    const rows = selectScopedOpsRevenueRows(orders, tasks, tenantA, selection);
    expect(rows).toHaveLength(5);
    // The selector itself does not re-select the quote or drop the row: the
    // malformed fare is preserved as-is for the caller to see.
    expect(rows.find((row) => row.orderId === "own-nan")?.fare).toEqual({
      amountMinor: NaN,
      currency: "TWD",
    });

    const result = checkOpsRevenueCurrencyIntegrity(rows);

    expect(result.rowCount).toBe(5);
    expect(result.validFareCount).toBe(1);
    expect(result.missingFareCount).toBe(4);
    // A single valid currency was observed, but four rows lack a valid
    // fare, so it must not be surfaced as a usable single currency.
    expect(result.currencies).toEqual(["TWD"]);
    expect(result.isMixedCurrency).toBe(false);
    expect(result.singleCurrency).toBeNull();
  });

  it("treats a zero actual fare as valid, not as missing", () => {
    const rows = [
      {
        taskId: "t1",
        orderId: "o1",
        vehicleId: "A",
        completedAt: "2026-10-15T00:00:00+08:00",
        serviceBucket: "standard_taxi",
        channelKey: "platform",
        isPartner: false,
        fare: { amountMinor: 0, currency: "TWD" },
        fareSource: "task.fare",
        quotedFareSource: null,
      },
    ] as const;

    const result = checkOpsRevenueCurrencyIntegrity(rows);

    expect(result.rowCount).toBe(1);
    expect(result.validFareCount).toBe(1);
    expect(result.missingFareCount).toBe(0);
    expect(result.currencies).toEqual(["TWD"]);
    expect(result.singleCurrency).toBe("TWD");
  });
});
