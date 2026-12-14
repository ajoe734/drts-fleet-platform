import type { DriverTaskRecord, OwnedOrderRecord } from "@drts/contracts";
import { describe, expect, it } from "vitest";
import {
  scopeOpsRevenueOrdersAndTasks,
  selectScopedOpsRevenueRows,
  type ConfirmedTenantScope,
} from "../../src/modules/reporting-filing/ops-revenue-scoped-selection";
import {
  selectOpsRevenueRows,
  type OpsRevenueSelection,
} from "../../src/modules/reporting-filing/ops-revenue-selection";

const selection: OpsRevenueSelection = {
  referenceMs: Date.parse("2026-10-15T12:00:00+08:00"),
  startMs: Date.parse("2026-10-15T00:00:00+08:00"),
  endMs: Date.parse("2026-10-16T00:00:00+08:00"),
  serviceBucket: "all",
  vehicleId: "all",
};

const tenantA: ConfirmedTenantScope = { tenantId: "tenant-a" };
const tenantB: ConfirmedTenantScope = { tenantId: "tenant-b" };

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

describe("scopeOpsRevenueOrdersAndTasks", () => {
  it("keeps only the confirmed tenant's orders and the tasks that join to them, including a legitimate zero fare", () => {
    const zero = Object.freeze({ amountMinor: 0, currency: "USD" });
    const orders = [order("own", "tenant-a"), order("other", "tenant-b")];
    const tasks = [
      task("own-task", "own", { fare: zero }),
      task("other-task", "other"),
    ];

    const scoped = scopeOpsRevenueOrdersAndTasks(orders, tasks, tenantA);

    expect(scoped.orders).toMatchObject([{ orderId: "own" }]);
    expect(scoped.tasks).toMatchObject([{ taskId: "own-task" }]);
  });

  it("excludes a task whose order belongs to a different tenant, even when the task array lists it first", () => {
    const orders = [order("own", "tenant-a"), order("foreign", "tenant-b")];
    const tasks = [task("foreign-task", "foreign"), task("own-task", "own")];

    const scoped = scopeOpsRevenueOrdersAndTasks(orders, tasks, tenantA);

    expect(scoped.tasks.map((t) => t.taskId)).toEqual(["own-task"]);
  });

  it("excludes an orphan task that cannot be joined to any order", () => {
    const orders = [order("own", "tenant-a")];
    const tasks = [
      task("orphan-task", "missing-order"),
      task("own-task", "own"),
    ];

    const scoped = scopeOpsRevenueOrdersAndTasks(orders, tasks, tenantA);

    expect(scoped.tasks.map((t) => t.taskId)).toEqual(["own-task"]);
  });

  it("excludes both sides of a contradictory order attribution rather than guessing", () => {
    const orders = [
      order("disputed", "tenant-a"),
      order("disputed", "tenant-b"),
      order("own", "tenant-a"),
    ];
    const tasks = [task("disputed-task", "disputed"), task("own-task", "own")];

    const scoped = scopeOpsRevenueOrdersAndTasks(orders, tasks, tenantA);

    expect(scoped.orders.map((o) => o.orderId)).toEqual(["own"]);
    expect(scoped.tasks.map((t) => t.taskId)).toEqual(["own-task"]);
  });

  it("does not let a shared vehicleId attribute a different tenant's task to the confirmed tenant", () => {
    const orders = [order("own", "tenant-a"), order("foreign", "tenant-b")];
    const tasks = [
      task("own-task", "own", { vehicleId: "shared" }),
      task("foreign-task", "foreign", { vehicleId: "shared" }),
    ];

    const scoped = scopeOpsRevenueOrdersAndTasks(orders, tasks, tenantA);

    expect(scoped.tasks.map((t) => t.taskId)).toEqual(["own-task"]);
  });

  it.each([null, undefined, ""] as const)(
    "produces no scoped data when the confirmed tenant is %p",
    (tenantId) => {
      const orders = [order("own", "tenant-a")];
      const tasks = [task("own-task", "own")];

      const scoped = scopeOpsRevenueOrdersAndTasks(orders, tasks, {
        tenantId: tenantId as string | null,
      });

      expect(scoped).toEqual({ orders: [], tasks: [] });
    },
  );
});

describe("selectScopedOpsRevenueRows", () => {
  it("matches calling the formal selector directly on an already-scoped, legitimate subset", () => {
    const orders = [
      order("own-1", "tenant-a"),
      order("own-2", "tenant-a", { partnerId: "partner" }),
      order("foreign", "tenant-b"),
    ];
    const tasks = [
      task("foreign-task", "foreign", { vehicleId: "B" }),
      task("own-task-1", "own-1"),
      task("own-task-2", "own-2", { vehicleId: "B" }),
    ];

    const scopedRows = selectScopedOpsRevenueRows(
      orders,
      tasks,
      tenantA,
      selection,
    );
    const ownOrders = orders.filter((o) => o.tenantId === "tenant-a");
    const ownTasks = tasks.filter((t) => t.orderId !== "foreign");
    const directRows = selectOpsRevenueRows(ownOrders, ownTasks, selection);

    expect(scopedRows).toEqual(directRows);
    expect(scopedRows.map((row) => row.taskId)).toEqual([
      "own-task-1",
      "own-task-2",
    ]);
  });

  it("applies the formal vehicle filter only after scoping, so a foreign tenant's task on the filtered vehicle never appears", () => {
    const orders = [order("own", "tenant-a"), order("foreign", "tenant-b")];
    const tasks = [
      task("own-task", "own", { vehicleId: "shared" }),
      task("foreign-task", "foreign", { vehicleId: "shared" }),
    ];

    const rows = selectScopedOpsRevenueRows(orders, tasks, tenantA, {
      ...selection,
      vehicleId: "shared",
    });

    expect(rows.map((row) => row.taskId)).toEqual(["own-task"]);
  });

  it("produces no downloadable rows when the caller has no confirmed tenant, even with otherwise-legitimate data", () => {
    const orders = [order("own", "tenant-a")];
    const tasks = [
      task("own-task", "own", { fare: { amountMinor: 1500, currency: "TWD" } }),
    ];

    expect(
      selectScopedOpsRevenueRows(orders, tasks, { tenantId: null }, selection),
    ).toEqual([]);
  });

  it("still rejects a task bearing the caller's own tenant in another field once its order is cross-tenant", () => {
    const orders = [order("foreign", "tenant-b")];
    const tasks = [task("foreign-task", "foreign")];

    expect(
      selectScopedOpsRevenueRows(orders, tasks, tenantA, selection),
    ).toEqual([]);
    expect(
      selectScopedOpsRevenueRows(orders, tasks, tenantB, selection),
    ).toMatchObject([{ taskId: "foreign-task", orderId: "foreign" }]);
  });
});
