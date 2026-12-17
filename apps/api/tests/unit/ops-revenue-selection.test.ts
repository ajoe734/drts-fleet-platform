import type { DriverTaskRecord, OwnedOrderRecord } from "@drts/contracts";
import { describe, expect, it } from "vitest";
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

const order = {
  orderId: "first",
  serviceBucket: "standard_taxi",
  businessDispatchSubtype: null,
  partnerId: null,
  orderSource: "app",
  quotedFare: { amountMinor: 900, currency: "TWD" },
  quotedFareSource: "ops_manual_override",
} satisfies Partial<OwnedOrderRecord>;

const task = {
  taskId: "one",
  orderId: order.orderId,
  vehicleId: "A",
  status: "completed",
  completedAt: "2026-10-15T00:00:00+08:00",
  fare: null,
} satisfies Partial<DriverTaskRecord>;

describe("selectOpsRevenueRows", () => {
  it("keeps the chosen amount, currency and source per task, including actual zero", () => {
    const orders = [
      order,
      { ...order, orderId: "second" },
      { ...order, orderId: "third", quotedFare: null, quotedFareSource: null },
    ];
    const zero = Object.freeze({ amountMinor: 0, currency: "USD" });
    const tasks = [
      { ...task, fare: zero },
      { ...task, taskId: "two", orderId: "second" },
      { ...task, taskId: "three", orderId: "third" },
    ];
    const rows = selectOpsRevenueRows(
      Object.freeze(orders),
      Object.freeze(tasks),
      selection,
    );

    expect(rows).toMatchObject([
      {
        taskId: "one",
        orderId: "first",
        fare: { amountMinor: 0, currency: "USD" },
        fareSource: "task.fare",
        quotedFareSource: null,
      },
      {
        taskId: "two",
        orderId: "second",
        fare: { amountMinor: 900, currency: "TWD" },
        fareSource: "order.quotedFare",
        quotedFareSource: "ops_manual_override",
      },
      {
        taskId: "three",
        orderId: "third",
        fare: null,
        fareSource: null,
        quotedFareSource: null,
      },
    ]);
    expect(rows[0]?.fare).not.toBe(zero);
    expect(rows[1]?.fare).not.toBe(order.quotedFare);
  });

  it("reserves both IDs before filtering, but reserves neither for rejected duplicates", () => {
    const tasks = [
      { ...task, status: "cancelled" as const },
      { ...task, taskId: "" },
      { ...task, completedAt: "invalid" },
      { ...task, taskId: "two" },
      { ...task, orderId: "second" },
      { ...task, taskId: "two", orderId: "second" },
    ];
    expect(selectOpsRevenueRows([order], tasks, selection)).toMatchObject([
      { taskId: "two", orderId: "second" },
    ]);
  });

  it("does not invent a join or deduplicate missing order IDs", () => {
    const tasks = [
      { ...task, orderId: "" },
      { ...task, taskId: "two", orderId: "" },
    ];
    const orders = [{ ...order, orderId: "" }];
    expect(selectOpsRevenueRows(orders, tasks, selection)).toMatchObject([
      {
        taskId: "one",
        channelKey: "platform",
        serviceBucket: null,
        fare: null,
      },
      {
        taskId: "two",
        channelKey: "platform",
        serviceBucket: null,
        fare: null,
      },
    ]);
    expect(
      selectOpsRevenueRows(orders, tasks, {
        ...selection,
        serviceBucket: "standard_taxi",
      }),
    ).toEqual([]);
  });

  it("uses the supplied half-open instants even when the host day differs", () => {
    const tasks = [
      {
        ...task,
        taskId: "before",
        orderId: "before",
        completedAt: "2026-10-14T15:59:59.999Z",
      },
      task,
      {
        ...task,
        taskId: "last",
        orderId: "last",
        completedAt: "2026-10-15T15:59:59.999Z",
      },
      {
        ...task,
        taskId: "end",
        orderId: "end",
        completedAt: "2026-10-15T16:00:00Z",
      },
    ];
    expect(
      selectOpsRevenueRows([], tasks, selection).map((row) => row.taskId),
    ).toEqual(["one", "last"]);
  });

  it.each([null, "", "invalid", "2026-10-15T12:00:00", "2026-10-15T29:00:00Z"])(
    "does not infer a completion instant from %s",
    (completedAt) => {
      expect(
        selectOpsRevenueRows([order], [{ ...task, completedAt }], selection),
      ).toEqual([]);
    },
  );

  it.each([
    { referenceMs: NaN },
    { startMs: -Infinity },
    { endMs: Infinity },
    { endMs: selection.startMs },
  ])("does not fall back to the server clock for %o", (invalid) => {
    expect(
      selectOpsRevenueRows([order], [task], { ...selection, ...invalid }),
    ).toEqual([]);
  });
});
