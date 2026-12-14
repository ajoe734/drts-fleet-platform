import type {
  DriverTaskRecord,
  MoneyAmount,
  OwnedOrderRecord,
} from "@drts/contracts";
import { describe, expect, it } from "vitest";
import {
  selectOpsRevenueRows,
  type OpsRevenueRow,
} from "../../../apps/api/src/modules/reporting-filing/ops-revenue-selection";
import { buildOrderFixture } from "../../../apps/api/tests/integration/voice-order-fixture";
import {
  buildRevenueInsights,
  resolveRevenueFilters,
  type RevenueBreakdownRow,
  type RevenuePeriod,
} from "../../../apps/ops-console-web/lib/ops-analytics";

// Fixed calendar expectations for the dashboard's local reference, as in #3892.
// Only the test converts these local midnights to instants for the API.
const reference = new Date("2026-10-15T12:00:00");
const today = reference.toISOString();
const yesterday = new Date("2026-10-14T12:00:00").toISOString();
const dates = {
  today: ["2026-10-15", "2026-10-16"],
  yesterday: ["2026-10-14", "2026-10-15"],
  "7d": ["2026-10-09", "2026-10-16"],
  "30d": ["2026-09-16", "2026-10-16"],
} satisfies Record<RevenuePeriod, [string, string]>;

function twd(amountMinor: number): MoneyAmount {
  return { amountMinor, currency: "TWD" };
}

function order(orderId: string, overrides: Partial<OwnedOrderRecord> = {}) {
  return buildOrderFixture({
    orderId,
    orderSource: "app",
    dispatchSemantics: "realtime",
    status: "completed",
    createdAt: yesterday,
    updatedAt: yesterday,
    ...overrides,
  });
}

function task(
  orderId: string,
  overrides: Partial<DriverTaskRecord> = {},
): DriverTaskRecord {
  return {
    taskId: `task-${orderId}`,
    orderId,
    dispatchJobId: `job-${orderId}`,
    assignmentId: `assignment-${orderId}`,
    driverId: "driver",
    vehicleId: "A",
    sourcePlatform: null,
    routeProvided: false,
    waypoints: [],
    status: "completed",
    acceptedAt: null,
    departedAt: null,
    arrivedPickupAt: null,
    startedAt: null,
    completedAt: today,
    actualDistanceKm: null,
    actualDurationSec: null,
    fare: null,
    proof: null,
    ...overrides,
  };
}

function checkParity(
  orders: OwnedOrderRecord[],
  tasks: DriverTaskRecord[],
  query: Record<string, string | string[]>,
) {
  const filters = resolveRevenueFilters(query);
  const insights = buildRevenueInsights(orders, tasks, [], filters, reference);
  const [start, end] = dates[filters.period];
  const rows = selectOpsRevenueRows(orders, tasks, {
    referenceMs: reference.getTime(),
    startMs: Date.parse(`${start}T00:00:00`),
    endMs: Date.parse(`${end}T00:00:00`),
    serviceBucket: filters.serviceBucket,
    vehicleId: filters.vehicleId,
  });

  function totals(group: OpsRevenueRow[]) {
    const revenueMinor = group.reduce((sum, { fare }) => {
      if (!fare) return sum;
      expect(fare.currency).toBe("TWD");
      return sum + fare.amountMinor;
    }, 0);
    return {
      trips: group.length,
      revenueMinor,
      averageMinor: group.length ? Math.round(revenueMinor / group.length) : 0,
    };
  }

  function checkGroups(
    groups: RevenueBreakdownRow[],
    keyOf: (row: OpsRevenueRow) => string,
  ) {
    expect(groups.map((group) => group.key).sort()).toEqual(
      [...new Set(rows.map(keyOf))].sort(),
    );
    for (const group of groups) {
      const members = rows.filter((row) => keyOf(row) === group.key);
      expect(group).toMatchObject(totals(members));
    }
  }

  const total = totals(rows);
  expect(insights.completedTrips).toBe(total.trips);
  expect(insights.totalRevenueMinor).toBe(total.revenueMinor);
  expect(insights.averageRevenueMinor).toBe(total.averageMinor);
  expect(insights.partnerTrips).toBe(
    rows.filter((row) => row.isPartner).length,
  );
  expect(insights.ownedTrips).toBe(rows.filter((row) => !row.isPartner).length);
  checkGroups(
    insights.serviceBuckets,
    (row) => row.serviceBucket ?? "unmapped",
  );
  checkGroups(insights.vehicles, (row) => row.vehicleId);
  checkGroups(insights.channels, (row) => row.channelKey);
  return rows;
}

describe("Ops completed revenue selection against buildRevenueInsights", () => {
  it("resolves repeated task IDs before vehicle filtering in either input order", () => {
    const orders = [order("first"), order("second", { partnerId: "partner" })];
    const first = task("first", { taskId: "shared", fare: twd(1200) });
    const second = task("second", {
      taskId: "shared",
      vehicleId: "B",
      fare: twd(3400),
    });
    const query = { period: "today", vehicleId: "B" };
    expect(checkParity(orders, [first, second], query)).toEqual([]);
    expect(checkParity(orders, [second, first], query)).toMatchObject([
      { taskId: "shared", orderId: "second", fare: twd(3400) },
    ]);
  });

  it("takes the first completed task per order before checking its time", () => {
    const orders = [order("shared")];
    const cancelled = task("shared", { taskId: "first", status: "cancelled" });
    const first = task("shared", {
      taskId: "first",
      completedAt: yesterday,
      fare: twd(5600),
    });
    const second = task("shared", { taskId: "second", fare: twd(7800) });
    const tasks = [cancelled, first, second];
    expect(checkParity(orders, tasks, { period: "today" })).toEqual([]);
    expect(checkParity(orders, tasks, { period: "yesterday" })).toMatchObject([
      { taskId: "first", orderId: "shared", fare: twd(5600) },
    ]);
    expect(
      checkParity(orders, [second, first], { period: "today" }),
    ).toMatchObject([{ taskId: "second", orderId: "shared", fare: twd(7800) }]);
    expect(
      checkParity(orders, [{ ...first, completedAt: "invalid" }, second], {
        period: "today",
      }),
    ).toEqual([]);
  });

  it("joins the first order before applying the service filter or falling back to its quote", () => {
    const orders = [
      order("shared", {
        serviceBucket: "business_dispatch",
        quotedFare: twd(9100),
      }),
      order("shared", { quotedFare: twd(2300) }),
    ];
    const tasks = [task("shared")];
    expect(
      checkParity(orders, tasks, { serviceBucket: "standard_taxi" }),
    ).toEqual([]);
    expect(
      checkParity(orders, tasks, { serviceBucket: "business_dispatch" }),
    ).toMatchObject([
      {
        taskId: "task-shared",
        orderId: "shared",
        fareSource: "order.quotedFare",
        fare: twd(9100),
      },
    ]);
  });

  it.each(Object.entries(dates))(
    "selects exactly [start, end) for %s",
    (period, [start, end]) => {
      const startMs = Date.parse(`${start}T00:00:00`);
      const endMs = Date.parse(`${end}T00:00:00`);
      const tasks = [
        task("before", { completedAt: new Date(startMs - 1).toISOString() }),
        task("start", {
          completedAt: new Date(startMs).toISOString(),
          fare: twd(200),
        }),
        task("last", {
          completedAt: new Date(endMs - 1).toISOString(),
          fare: twd(400),
        }),
        task("end", { completedAt: new Date(endMs).toISOString() }),
        task("invalid", { completedAt: "invalid-time" }),
        task("missing", { completedAt: null }),
      ];
      const orders = tasks.map(({ orderId }) => order(orderId));
      expect(
        checkParity(orders, tasks, { period }).map((row) => row.taskId),
      ).toEqual(["task-start", "task-last"]);
    },
  );

  it("matches all groups, then intersects period, service and vehicle with zero and quoted fares", () => {
    const orders = [
      order("zero", { quotedFare: twd(9900) }),
      order("quote", { orderSource: "phone", quotedFare: twd(3400) }),
      order("actual", {
        partnerId: "partner",
        orderSource: "api",
        quotedFare: twd(8700),
      }),
      order("other-vehicle"),
      order("other-service", {
        serviceBucket: "business_dispatch",
        businessDispatchSubtype: "enterprise_dispatch",
        partnerId: "partner",
      }),
      order("other-day"),
    ];
    const tasks = [
      task("zero", { fare: twd(0) }),
      task("quote"),
      task("actual", { fare: twd(12500) }),
      task("other-vehicle", { vehicleId: "B", fare: twd(21000) }),
      task("other-service", { fare: twd(32000) }),
      task("other-day", { completedAt: yesterday, fare: twd(43000) }),
      task("unmapped"),
    ];
    const all = checkParity(orders, tasks, { period: "today" });
    expect(all).toHaveLength(6);
    expect(all.find((row) => row.orderId === "other-service")).toMatchObject({
      channelKey: "tenant",
      isPartner: true,
    });
    expect(all.find((row) => row.orderId === "unmapped")).toMatchObject({
      channelKey: "platform",
      serviceBucket: null,
      fare: null,
      fareSource: null,
    });
    expect(
      checkParity(orders, tasks, {
        period: " today ",
        serviceBucket: " standard_taxi ",
        vehicleId: [" A ", "B"],
      }),
    ).toMatchObject([
      {
        taskId: "task-zero",
        orderId: "zero",
        fareSource: "task.fare",
        fare: twd(0),
      },
      {
        taskId: "task-quote",
        orderId: "quote",
        fareSource: "order.quotedFare",
        fare: twd(3400),
      },
      {
        taskId: "task-actual",
        orderId: "actual",
        fareSource: "task.fare",
        fare: twd(12500),
      },
    ]);
  });

  it("requires completedAt to carry an explicit timezone like the formal selection path", () => {
    const orders = [
      order("no-tz"),
      order("explicit-z"),
      order("explicit-offset"),
    ];
    const tasks = [
      task("no-tz", { completedAt: "2026-10-15T12:00:00", fare: twd(1000) }),
      task("explicit-z", {
        completedAt: "2026-10-15T12:00:00Z",
        fare: twd(2000),
      }),
      task("explicit-offset", {
        completedAt: "2026-10-15T20:00:00+08:00",
        fare: twd(3000),
      }),
    ];
    expect(
      checkParity(orders, tasks, { period: "today" }).map((row) => row.taskId),
    ).toEqual(["task-explicit-z", "task-explicit-offset"]);
  });
});
